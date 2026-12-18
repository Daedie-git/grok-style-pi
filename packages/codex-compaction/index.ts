import { randomUUID } from "node:crypto";
import { VERSION, VIRTUAL_MODEL_STATE_ENTRY, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { loadLegacyConfig } from "./config.ts";
import { isCodexSelection, resolveCodexModel } from "./accounts.ts";
import { checkCodexAllowance } from "../../src/extension/subscription.ts";
import {
	buildCodexHeaders,
	buildCompactionRequestBody,
	buildReplacementHistory,
	buildToolPayload,
	callRemoteCompaction,
	compactionFailureDiagnostic,
	effectiveInputForBranch,
	findNativeCheckpoint,
	isJsonObject,
	mergeFeatureHeader,
	modelKey,
	NATIVE_COMPACTION_KIND,
	NATIVE_COMPACTION_VERSION,
	replaceCheckpointedMessages,
	resolveCodexResponsesUrl,
	serializeCodexBranch,
	spliceCheckpointHistory,
	withoutOverflowResponse,
	stripInputFromPayload,
	usableNativeCheckpoint,
	type JsonObject,
	type NativeCompactionDetails,
	type ResponseItem,
} from "./native-compaction.ts";

type CachedPayloadShape = {
	modelKey: string;
	payload: JsonObject;
};

type CompactionStatus = {
	state: "running" | "complete" | "failed";
	error?: string;
};

type PendingCheckpoint = {
	sessionId: string;
	entryId: string;
	marker: string;
};

type LegacyCompactionState = {
	sessionId: string;
	phase: "armed" | "compacting" | "compacted";
	interrupted: boolean;
};

const COMPACTION_STATUS_KIND = "openai-codex-compaction-status";
const PI_MID_RUN_COMPACTION_MIN_VERSION = "0.84.4";
// First Pi with context_with_system, which lets Pi serialize tools and instructions around the checkpoint.
const PI_FULL_CONTEXT_MIN_VERSION = "0.87.0";
const CONTINUATION_PROMPT = "Compaction completed. Continue.";

function parseVersion(version: string): [number, number, number] | undefined {
	const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
	if (!match) return undefined;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionBefore(hostVersion: string, minVersion: string): boolean {
	const host = parseVersion(hostVersion);
	const min = parseVersion(minVersion);
	if (!host || !min) return false;
	for (let index = 0; index < host.length; index++) {
		if (host[index]! !== min[index]!) return host[index]! < min[index]!;
	}
	return false;
}

export function needsLegacyCompactionFallback(hostVersion: string): boolean {
	return isVersionBefore(hostVersion, PI_MID_RUN_COMPACTION_MIN_VERSION);
}

function localMarker(): string {
	return `OpenAI Codex native compaction checkpoint (${randomUUID()}).`;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function recordCompactionFailure(ctx: ExtensionContext, summary: string, error: unknown): Promise<void> {
	try {
		const details = compactionFailureDiagnostic(error);
		const context = { cwd: ctx.cwd, agent: "pi", model: ctx.model?.id, session: ctx.sessionManager.getSessionId() };
		const { recordIssue } = await import("grok-style-pi-agent-issues");
		recordIssue({ category: "tool-failure", source: "codex-compaction", summary, details }, context);
	} catch { /* Recorder may not be installed; logging must not change compaction's outcome. */ }
}

function effectiveBaseUrl(model: Model<any>): string | undefined {
	return model.baseUrl;
}

function setFeatureHeader(headers: Record<string, string | null>): void {
	const existing = Object.entries(headers).find(([name]) => name.toLowerCase() === "x-codex-beta-features");
	if (existing) {
		headers[existing[0]] = mergeFeatureHeader(existing[1]);
	} else {
		headers["x-codex-beta-features"] = mergeFeatureHeader(undefined);
	}
}

export function registerCodexCompactionExtension(pi: ExtensionAPI, hostVersion = VERSION): void {
	const payloadShapeBySession = new Map<string, CachedPayloadShape>();
	const useLegacyFallback = needsLegacyCompactionFallback(hostVersion);
	const useHostSerializer = !isVersionBefore(hostVersion, "1.1.0");
	const hasFullContextHook = !isVersionBefore(hostVersion, PI_FULL_CONTEXT_MIN_VERSION);
	let legacyCompaction: LegacyCompactionState | undefined;
	let pendingCheckpoint: PendingCheckpoint | undefined;

	pi.registerEntryRenderer<CompactionStatus>(COMPACTION_STATUS_KIND, (entry, _options, theme) => {
		const data = entry.data;
		if (data?.state === "running") {
			return new Text(theme.fg("accent", "◐ OpenAI compaction running…"), 0, 0);
		}
		if (data?.state === "complete") {
			return new Text(theme.fg("success", "✓ OpenAI compaction complete"), 0, 0);
		}
		const suffix = data?.error ? `: ${data.error}` : "";
		return new Text(theme.fg("error", `✗ OpenAI compaction failed${suffix}`), 0, 0);
	});

	const appendCompactionStatus = (ctx: ExtensionContext, status: CompactionStatus): void => {
		if (ctx.mode === "tui") pi.appendEntry(COMPACTION_STATUS_KIND, status);
	};

	const withCompactionStatus = async <T>(
		ctx: ExtensionContext,
		operation: () => Promise<T>,
	): Promise<T> => {
		appendCompactionStatus(ctx, { state: "running" });
		try {
			const result = await operation();
			appendCompactionStatus(ctx, { state: "complete" });
			return result;
		} catch (error) {
			appendCompactionStatus(ctx, { state: "failed", error: errorMessage(error) });
			throw error;
		}
	};

	const createNativeCheckpoint = async (params: {
		ctx: ExtensionContext;
		model: Model<"openai-codex-responses">;
		branch: SessionEntry[];
		basePayload?: JsonObject;
		signal?: AbortSignal;
	}): Promise<{ details: NativeCompactionDetails; usage?: Awaited<ReturnType<typeof callRemoteCompaction>>["usage"] }> => {
		const auth = await params.ctx.modelRegistry.getApiKeyAndHeaders(params.model);
		if (!auth.ok || !auth.apiKey) {
			throw new Error(auth.ok ? "OpenAI Codex authentication is unavailable." : auth.error);
		}
		const sessionId = params.ctx.sessionManager.getSessionId();
		const allTools = pi.getAllTools();
		const activeTools = pi.getActiveTools();
		const { model, branch, ctx } = params;
		const checkpoint = usableNativeCheckpoint(branch, model);
		const marker = pendingCheckpoint?.sessionId === sessionId && pendingCheckpoint.entryId === checkpoint?.entryId
			? pendingCheckpoint.marker : undefined;
		let project: Parameters<typeof serializeCodexBranch>[0]["project"];
		pi.events.emit("codex-compaction:context", { accept: (fn: typeof project) => { project = fn; } });
		const { input, payload, retention } = useHostSerializer
			? await serializeCodexBranch({
				ctx, model, branch, marker, project, apiKey: auth.apiKey, tools: allTools.filter(tool => activeTools.includes(tool.name)),
			})
			: {
				retention: undefined,
				input: effectiveInputForBranch({ branch, model, tools: allTools }),
				payload: {
					...params.basePayload,
					instructions: ctx.getSystemPrompt(),
					tools: buildToolPayload(allTools, activeTools),
				},
			};
		// Ask the optional work-mode extension for a read-only snapshot. Keep the
		// overlay out of replacementHistory, which is rebuilt for the next window.
		let mode: {
			messages: string[]; baseline?: string; persistent: boolean;
			replay?: (body: JsonObject) => { input: ResponseItem[]; reasoning?: unknown } | undefined;
		} | undefined;
		pi.events.emit("codex-compaction:mode", { accept: (snapshot: typeof mode) => { mode = snapshot; } });
		let recall: ResponseItem | undefined;
		pi.events.emit("codex-compaction:recall", { accept(text: string) { recall = { role: "developer", content: text }; } });
		// Memory, checkpoint and mode hooks may load in either order. The clock
		// authenticates the exact prefix it saw before projecting any offsets.
		const replay = (items: ResponseItem[]) => {
			const body = { ...payload, model: model.id, input: items };
			const projected = mode?.replay?.(body);
			if (!recall) return projected;
			if (projected) return { ...projected, input: [recall, ...projected.input] };
			return mode?.replay?.({ ...body, input: [recall, ...items] });
		};
		let result = replay(input);
		if (!result && marker && checkpoint && Array.isArray(payload.input)) {
			result = replay(payload.input);
			if (result) result.input = spliceCheckpointHistory(result.input, marker, checkpoint.replayHistory);
		}
		let requestInput = recall ? [recall, ...input] : [...input];
		if (result) {
			requestInput = result.input;
			payload.reasoning = result.reasoning;
		} else if (mode) {
			// Imported histories and manual compaction before sampling have no matching clock prefix.
			for (const text of mode.messages) requestInput.push({ role: "developer", content: [{ type: "input_text", text }] });
			if (mode.persistent) {
				const last = input.findLast(item => item.type === "configuration_update" && isJsonObject(item.reasoning));
				const effort = mode.baseline ?? (last && isJsonObject(payload.reasoning) ? payload.reasoning.effort : "disabled");
				payload.reasoning = { ...isJsonObject(payload.reasoning) ? payload.reasoning : {}, effort };
				const active = last && isJsonObject(last.reasoning) ? last.reasoning.effort : effort;
				if (active !== "disabled") requestInput.push({ type: "configuration_update", reasoning: { effort: "disabled" } });
			}
		}
		const body = buildCompactionRequestBody({ basePayload: payload, model, input: requestInput, sessionId });
		// Native checkpoints use a physical login directly, bypassing virtual routing.
		if (ctx.model?.provider === "codex-auto") {
			const signal = params.signal ?? new AbortController().signal;
			const allowance = await checkCodexAllowance(auth.apiKey, signal);
			if (allowance === "empty") throw new Error("Checkpoint account has no remaining Codex allowance or credits.");
			if (allowance === "credits") {
				const other = model.provider === "openai-codex" ? "openai-codex-2" : "openai-codex";
				if (ctx.modelRegistry.getProviderAuthStatus(other).configured) {
					const token = await ctx.modelRegistry.getApiKeyForProvider(other);
					if (!token || await checkCodexAllowance(token, signal) === "subscription") {
						throw new Error("Cannot use checkpoint credits while another subscription may have allowance.");
					}
				}
				ctx.ui.notify("All Codex subscriptions exhausted. Using credits for compaction.", "warning");
			}
		}
		const remote = await callRemoteCompaction({
			url: resolveCodexResponsesUrl(effectiveBaseUrl(params.model)),
			headers: buildCodexHeaders({ apiKey: auth.apiKey, headers: auth.headers, sessionId }),
			body,
			model: params.model,
			signal: params.signal,
		});
		return {
			details: {
				kind: NATIVE_COMPACTION_KIND,
				version: NATIVE_COMPACTION_VERSION,
				modelKey: modelKey(params.model),
				...buildReplacementHistory(retention ?? input, remote.compactionItem, branch, checkpoint?.replayHistory),
			},
			usage: remote.usage,
		};
	};

	let announcedHandoff: string | undefined;
	pi.on("session_start", () => {
		announcedHandoff = undefined;
		payloadShapeBySession.clear();
		legacyCompaction = undefined;
		pendingCheckpoint = undefined;
	});
	pi.on("session_shutdown", () => {
		payloadShapeBySession.clear();
		legacyCompaction = undefined;
		pendingCheckpoint = undefined;
	});
	pi.on("model_select", (_event, ctx) => {
		payloadShapeBySession.delete(ctx.sessionManager.getSessionId());
		legacyCompaction = undefined;
		pendingCheckpoint = undefined;
	});

	// Pi serializes the request around a placeholder; before_provider_request swaps in the checkpoint.
	pi.on("context_with_system", (event, ctx) => {
		const previous = pendingCheckpoint;
		pendingCheckpoint = undefined;
		if (!isCodexSelection(ctx.model)) return undefined;
		const branch = ctx.sessionManager.getBranch() as SessionEntry[];
		const checkpoint = findNativeCheckpoint(branch);
		if (checkpoint.status !== "valid") return undefined;

		const checkpointIndex = checkpoint.checkpoint.entryIndex;
		const entryIndex = new Map(branch.map((entry, index) => [entry.id, index]));
		const covered = ctx.sessionManager.buildSessionProjection().entries
			.filter((projected) => (entryIndex.get(projected.sourceEntry.id) ?? Infinity) <= checkpointIndex)
			.flatMap((projected) => projected.messages);
		// Earlier provider hooks fingerprint the prefix before we splice in the history.
		const sessionId = ctx.sessionManager.getSessionId();
		const { entryId } = checkpoint.checkpoint;
		const marker = previous?.sessionId === sessionId && previous.entryId === entryId
			? previous.marker
			: `OpenAI Codex native compaction history (${randomUUID()}).`;
		pendingCheckpoint = { sessionId, entryId, marker };
		const placeholder = {
			role: "user" as const,
			content: [{ type: "text" as const, text: marker }],
			timestamp: Date.parse(branch[checkpointIndex]!.timestamp),
		};
		return { messages: replaceCheckpointedMessages(event.messages, covered, placeholder) };
	});

	pi.on("before_provider_headers", (event, ctx) => {
		if (!isCodexSelection(ctx.model)) return;
		setFeatureHeader(event.headers);
	});

	pi.on("before_provider_request", async (event, ctx) => {
		if (!isCodexSelection(ctx.model) || !isJsonObject(event.payload)) return undefined;

		const sessionId = ctx.sessionManager.getSessionId();
		const legacyState = legacyCompaction;
		if (useLegacyFallback && legacyState?.phase === "armed" && legacyState.sessionId === sessionId) {
			if (!legacyState.interrupted) {
				legacyCompaction = { ...legacyState, interrupted: true };
				if (ctx.hasUI) {
					ctx.ui.notify("Stopping before the next OpenAI Codex request to compact context.", "warning");
				}
			}
			ctx.abort();
		}

		const branch = ctx.sessionManager.getBranch() as SessionEntry[];
		try {
			if (useHostSerializer && findNativeCheckpoint(branch).status === "none") return undefined;
			const model = resolveCodexModel(pi, ctx, "replay");
			if (!useHostSerializer) {
				const basePayload = stripInputFromPayload(event.payload);
				payloadShapeBySession.set(sessionId, { modelKey: modelKey(model), payload: basePayload });
			}
			const checkpoint = usableNativeCheckpoint(branch, model);
			if (!checkpoint) return undefined;
			if (checkpoint.details.modelKey !== modelKey(model) && announcedHandoff !== checkpoint.entryId) {
				ctx.ui.notify("Codex account switched. Using retained messages and recent replies instead of the previous login’s encrypted summary.", "info");
				announcedHandoff = checkpoint.entryId;
			}
			let input;
			if (hasFullContextHook) {
				const pending = pendingCheckpoint;
				if (pending?.sessionId !== sessionId || pending.entryId !== checkpoint.entryId) {
					throw new Error("Pi's context for this request does not include the native compaction checkpoint.");
				}
				input = spliceCheckpointHistory(event.payload.input, pending.marker, checkpoint.replayHistory);
			} else {
				input = effectiveInputForBranch({ branch, model, tools: pi.getAllTools() });
			}
			const payload: JsonObject = { ...event.payload, input };
			delete payload.messages;
			delete payload.previous_response_id;
			return payload;
		} catch (error) {
			ctx.abort();
			if (ctx.hasUI) {
				ctx.ui.notify(`OpenAI Codex request blocked: ${errorMessage(error)}`, "error");
			}
			const payload: JsonObject = { ...event.payload, input: [] };
			delete payload.messages;
			delete payload.previous_response_id;
			return payload;
		}
	});

	pi.on("session_before_compact", async (event, ctx) => {
		if (!isCodexSelection(ctx.model)) return undefined;

		try {
			const model = resolveCodexModel(pi, ctx, "compact");
			const sessionId = ctx.sessionManager.getSessionId();
			const branch = event.branchEntries as SessionEntry[];
			const cached = payloadShapeBySession.get(sessionId);
			const native = await withCompactionStatus(ctx, () => createNativeCheckpoint({
				ctx,
				model,
				branch: event.reason === "overflow" && event.willRetry ? withoutOverflowResponse(branch) : branch,
				basePayload: cached?.modelKey === modelKey(model) ? cached.payload : undefined,
				signal: event.signal,
			}));

			return {
				compaction: {
					summary: localMarker(),
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					usage: native.usage,
					details: native.details,
				},
			};
		} catch (error) {
			if (legacyCompaction?.sessionId === ctx.sessionManager.getSessionId()) {
				legacyCompaction = undefined;
			}
			if (!event.signal.aborted) {
				void recordCompactionFailure(ctx, "OpenAI Codex native compaction failed.", error);
				if (ctx.hasUI) ctx.ui.notify(`OpenAI Codex native compaction failed: ${errorMessage(error)}`, "error");
			}
			return { cancel: true };
		}
	});

	// Manual compaction can be the first operation after selecting codex-auto.
	// Once Pi hides the prior responses, the router needs the checkpoint's owner.
	pi.on("session_compact", (event, ctx) => {
		const details = event.compactionEntry.details;
		if (ctx.model?.provider !== "codex-auto" || !event.fromExtension || !isJsonObject(details)
			|| details.kind !== NATIVE_COMPACTION_KIND || typeof details.modelKey !== "string") return;
		const owner = ctx.modelRegistry.find(details.modelKey.split(":")[0], ctx.model.id);
		if (!owner || modelKey(owner) !== details.modelKey) throw new Error("Missing physical model for Codex checkpoint.");
		pi.appendEntry(VIRTUAL_MODEL_STATE_ENTRY, { provider: ctx.model.provider, modelId: ctx.model.id, state: owner.provider });
	});

	if (!useLegacyFallback) return;

	const continueAfterCompaction = (ctx: ExtensionContext, expected: LegacyCompactionState): void => {
		if (legacyCompaction !== expected) return;
		legacyCompaction = undefined;
		if (!expected.interrupted || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		pi.sendUserMessage(CONTINUATION_PROMPT);
	};

	pi.on("turn_end", (_event, ctx) => {
		if (legacyCompaction || !isCodexSelection(ctx.model)) return;
		const config = loadLegacyConfig(ctx.cwd, ctx.isProjectTrusted());
		if (!config.autoCompact) return;

		const usage = ctx.getContextUsage();
		if (usage?.percent === null || usage?.percent === undefined) return;
		if (usage.percent < config.thresholdRatio * 100) return;

		legacyCompaction = {
			sessionId: ctx.sessionManager.getSessionId(),
			phase: "armed",
			interrupted: false,
		};
	});

	pi.on("session_compact", (event, ctx) => {
		const state = legacyCompaction;
		const details = event.compactionEntry.details;
		if (
			!state
			|| state.phase !== "armed"
			|| state.sessionId !== ctx.sessionManager.getSessionId()
			|| event.reason === "manual"
			|| !event.fromExtension
			|| !isCodexSelection(ctx.model)
			|| !isJsonObject(details)
			|| details.kind !== NATIVE_COMPACTION_KIND
		) {
			return;
		}
		if (event.willRetry) {
			legacyCompaction = undefined;
			return;
		}
		legacyCompaction = { ...state, phase: "compacted" };
	});

	pi.on("agent_settled", (_event, ctx) => {
		const state = legacyCompaction;
		if (
			!state
			|| state.sessionId !== ctx.sessionManager.getSessionId()
			|| !isCodexSelection(ctx.model)
		) {
			return;
		}
		if (state.phase === "compacted") {
			continueAfterCompaction(ctx, state);
			return;
		}
		if (state.phase !== "armed") return;

		const compacting: LegacyCompactionState = { ...state, phase: "compacting" };
		legacyCompaction = compacting;
		ctx.compact({
			onComplete: () => continueAfterCompaction(ctx, compacting),
			onError: (error) => {
				if (legacyCompaction !== compacting) return;
				legacyCompaction = undefined;
				void recordCompactionFailure(ctx, "OpenAI Codex compaction failed.", error);
				if (ctx.hasUI) {
					ctx.ui.notify(`OpenAI Codex compaction failed: ${error.message}`, "error");
				}
			},
		});
	});
}

export default function codexCompactionExtension(pi: ExtensionAPI): void {
	registerCodexCompactionExtension(pi);
}
