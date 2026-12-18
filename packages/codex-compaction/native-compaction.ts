import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	buildContextEntries,
	buildSessionContext,
	convertToLlm,
	type ExtensionContext,
	type SessionEntry,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { calculateCost, normalizeContext, type Message, type Model, type Usage } from "@earendil-works/pi-ai";

export const NATIVE_COMPACTION_KIND = "openai-codex-native-compaction";
export const NATIVE_COMPACTION_VERSION = 1;
export const REMOTE_COMPACTION_FEATURE = "remote_compaction_v2";
export const RETAINED_USER_TOKEN_BUDGET = 64_000;
const MAX_RETAINED_AGENT_MESSAGE_TOKENS = 10_000;

const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const MAX_REMOTE_RETRIES = 2;

export type JsonObject = Record<string, unknown>;
export type ResponseItem = JsonObject & { type?: string };

export interface NativeCompactionDetails {
	kind: typeof NATIVE_COMPACTION_KIND;
	version: typeof NATIVE_COMPACTION_VERSION;
	modelKey: string;
	replacementHistory: ResponseItem[];
	/** Local provenance only. Absent on checkpoints written before notice tracking. */
	pendingNoticeIndexes?: number[];
}

export type NativeCheckpoint = {
	entryIndex: number;
	entryId: string;
	details: NativeCompactionDetails;
};

export type CheckpointLookup =
	| { status: "none" }
	| { status: "invalid"; entryIndex: number; entryId: string }
	| { status: "valid"; checkpoint: NativeCheckpoint };

export type RemoteCompactionResult = {
	compactionItem: ResponseItem;
	usage?: Usage;
};

export function isJsonObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isOpenAICodexModel(model: unknown): model is Model<"openai-codex-responses"> {
	if (!isJsonObject(model)) return false;
	return (model.provider === "openai-codex" || model.provider === "openai-codex-2") && model.api === "openai-codex-responses";
}

export function modelKey(model: Pick<Model<any>, "provider" | "api" | "id">): string {
	return `${model.provider}:${model.api}:${model.id}`;
}

function cloneItem<T>(value: T): T {
	return structuredClone(value);
}

function isResponseItem(value: unknown): value is ResponseItem {
	if (!isJsonObject(value)) return false;
	return typeof value.type === "string" || (
		typeof value.role === "string" && (typeof value.content === "string" || Array.isArray(value.content))
	);
}

export function parseNativeCompactionDetails(value: unknown): NativeCompactionDetails | undefined {
	if (!isJsonObject(value)) return undefined;
	if (value.kind !== NATIVE_COMPACTION_KIND || value.version !== NATIVE_COMPACTION_VERSION) return undefined;
	if (typeof value.modelKey !== "string" || !Array.isArray(value.replacementHistory)) return undefined;

	const replacementHistory = value.replacementHistory.filter(isResponseItem);
	if (replacementHistory.length !== value.replacementHistory.length || replacementHistory.length === 0) return undefined;
	const compactionItems = replacementHistory.filter((item) => item.type === "compaction");
	if (
		compactionItems.length !== 1 ||
		typeof compactionItems[0]?.encrypted_content !== "string"
	) {
		return undefined;
	}

	const pending = value.pendingNoticeIndexes;
	if (pending !== undefined && (!Array.isArray(pending) || !pending.every((index, i) =>
		Number.isInteger(index) && replacementHistory[index]?.role === "user" && (i === 0 || index > pending[i - 1])))) return undefined;
	// Older checkpoints always ended with the summary. In the new layout only
	// pending mail and subsequent user input may follow it. Oversized mail
	// can be omitted even when older and newer user input both survive.
	const summary = replacementHistory.indexOf(compactionItems[0]);
	if (summary < replacementHistory.length - 1 && (
		!pending || pending.some(index => index <= summary) ||
		replacementHistory.slice(summary + 1).some(item => item.role !== "user" || !hasUserContent(item))
	)) return undefined;
	return {
		kind: NATIVE_COMPACTION_KIND,
		version: NATIVE_COMPACTION_VERSION,
		modelKey: value.modelKey,
		replacementHistory: replacementHistory.map(cloneItem),
		...(pending === undefined ? {} : { pendingNoticeIndexes: [...pending] }),
	};
}

export function findNativeCheckpoint(branch: SessionEntry[]): CheckpointLookup {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (!entry) continue;

		let rawDetails: unknown;
		if (entry.type === "compaction") {
			if (!isJsonObject(entry.details) || entry.details.kind !== NATIVE_COMPACTION_KIND) {
				return { status: "none" };
			}
			rawDetails = entry.details;
		} else if (entry.type === "custom" && entry.customType === NATIVE_COMPACTION_KIND) {
			rawDetails = entry.data;
		} else {
			continue;
		}

		const details = parseNativeCompactionDetails(rawDetails);
		if (!details) return { status: "invalid", entryIndex: index, entryId: entry.id };
		return {
			status: "valid",
			checkpoint: { entryIndex: index, entryId: entry.id, details },
		};
	}
	return { status: "none" };
}

function shortHash(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function normalizedItemId(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const sanitized = value.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64).replace(/_+$/, "");
	return sanitized.startsWith("fc_") ? sanitized : `fc_${sanitized}`.slice(0, 64);
}

// The Responses API rejects call_ids longer than 64 characters. Hashing avoids
// the deterministic prefix collisions caused by truncation, and the stable
// mapping keeps function_call/function_call_output pairs matched since both
// sides derive from the same source id.
function normalizedCallId(value: string): string {
	return value.length <= 64 ? value : `call_${shortHash(value)}`;
}

// Pi truncates foreign call IDs and leaves same-model IDs untouched. Shorten the
// call part before either path, preserving the provider's separate item ID.
function shortenCompositeId(id: string): string {
	const [callId] = id.split("|", 1);
	return normalizedCallId(callId) + id.slice(callId.length);
}

function shortenToolCallIds(message: Message): Message {
	if (message.role === "toolResult") {
		return { ...message, toolCallId: shortenCompositeId(message.toolCallId) };
	}
	if (message.role !== "assistant") return message;
	return {
		...message,
		content: message.content.map(block => block.type === "toolCall"
			? { ...block, id: shortenCompositeId(block.id) }
			: block),
	};
}

function textSignature(value: unknown): { id?: string; phase?: "commentary" | "final_answer" } {
	if (typeof value !== "string" || !value) return {};
	try {
		const parsed = JSON.parse(value) as JsonObject;
		return {
			id: typeof parsed.id === "string" ? parsed.id : undefined,
			phase: parsed.phase === "commentary" || parsed.phase === "final_answer" ? parsed.phase : undefined,
		};
	} catch {
		return { id: value };
	}
}

// Match Pi's Responses encoder: a UTF-16 notice limit can split a pair.
function responseText(text: string): string {
	return text.replace(/[\uD800-\uDFFF]/gu, "");
}

function contentToUserParts(content: unknown): unknown[] {
	if (typeof content === "string") return content ? [{ type: "input_text", text: responseText(content) }] : [];
	if (!Array.isArray(content)) return [];
	const parts: unknown[] = [];
	for (const part of content) {
		if (!isJsonObject(part)) continue;
		if (part.type === "text" && typeof part.text === "string") {
			parts.push({ type: "input_text", text: responseText(part.text) });
		} else if (part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
			parts.push({ type: "input_image", detail: "auto", image_url: `data:${part.mimeType};base64,${part.data}` });
		}
	}
	return parts;
}

function toolResultOutput(message: JsonObject, model: Model<any>): unknown {
	const content = Array.isArray(message.content) ? message.content : [];
	const text = content
		.flatMap((part) => isJsonObject(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [])
		.join("\n");
	const images = content.filter((part) => isJsonObject(part) && part.type === "image");
	if (images.length === 0 || !model.input.includes("image")) {
		return text || (images.length > 0 ? "(see attached image)" : "(no tool output)");
	}
	return [
		...(text ? [{ type: "input_text", text }] : []),
		...images.flatMap((part) =>
			typeof part.data === "string" && typeof part.mimeType === "string"
				? [{ type: "input_image", detail: "auto", image_url: `data:${part.mimeType};base64,${part.data}` }]
				: [],
		),
	];
}

function responseTool(tool: ToolInfo, deferLoading = false): JsonObject {
	return {
		type: "function",
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters as unknown,
		strict: null,
		...(deferLoading ? { defer_loading: true } : {}),
	};
}

function messagesToResponseItems(model: Model<any>, messages: Message[], tools: ToolInfo[]): ResponseItem[] {
	const items: ResponseItem[] = [];
	const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
	const pendingToolCalls = new Map<string, string>();
	const flushOrphanedToolCalls = () => {
		for (const callId of pendingToolCalls.values()) {
			items.push({ type: "function_call_output", call_id: callId, output: "No result provided" });
		}
		pendingToolCalls.clear();
	};
	let messageIndex = 0;

	for (const message of messages as unknown as JsonObject[]) {
		if (message.role === "user") {
			flushOrphanedToolCalls();
			const content = contentToUserParts(message.content);
			if (content.length > 0) items.push({ role: "user", content });
		} else if (message.role === "assistant" && Array.isArray(message.content)) {
			flushOrphanedToolCalls();
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				messageIndex++;
				continue;
			}
			const isSameProviderAndApi = message.provider === model.provider && message.api === model.api;
			let textIndex = 0;
			for (const block of message.content) {
				if (!isJsonObject(block)) continue;
				if (block.type === "thinking" && typeof block.thinkingSignature === "string") {
					if (isSameProviderAndApi) {
						try {
							const reasoning = JSON.parse(block.thinkingSignature);
							if (isJsonObject(reasoning) && reasoning.type === "reasoning") {
								const item = cloneItem(reasoning);
								delete item.status;
								items.push(item);
							}
						} catch {}
					}
					continue;
				}
				if (block.type === "text" && typeof block.text === "string") {
					const signature = isSameProviderAndApi ? textSignature(block.textSignature) : {};
					const fallbackId = textIndex === 0 ? `msg_pi_${messageIndex}` : `msg_pi_${messageIndex}_${textIndex}`;
					textIndex++;
					const rawId = signature.id || fallbackId;
					const id = rawId.length <= 64 ? rawId : `msg_${shortHash(rawId)}`;
					items.push({
						type: "message",
						role: "assistant",
						id,
						content: [{ type: "output_text", text: block.text, annotations: [] }],
						...(signature.phase ? { phase: signature.phase } : {}),
					});
					continue;
				}
				if (block.type === "toolCall" && typeof block.id === "string") {
					const [rawCallId, rawItemId] = block.id.split("|");
					const callId = normalizedCallId(rawCallId);
					const itemId = isSameProviderAndApi ? normalizedItemId(rawItemId) : undefined;
					pendingToolCalls.set(block.id, callId);
					items.push({
						type: "function_call",
						call_id: callId,
						...(itemId ? { id: itemId } : {}),
						name: String(block.name ?? ""),
						arguments: JSON.stringify(block.arguments ?? {}),
					});
				}
			}
		} else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
			const [rawCallId] = message.toolCallId.split("|");
			const callId = normalizedCallId(rawCallId);
			pendingToolCalls.delete(message.toolCallId);
			items.push({ type: "function_call_output", call_id: callId, output: toolResultOutput(message, model) });

			const addedTools = Array.isArray(message.addedToolNames)
				? message.addedToolNames.flatMap((name) => typeof name === "string" && toolsByName.has(name) ? [toolsByName.get(name)!] : [])
				: [];
			if (addedTools.length > 0) {
				const searchCallId = `pi_tool_load_${shortHash(`${message.toolCallId}:${addedTools.map((tool) => tool.name).join(",")}`)}`;
				items.push({
					type: "tool_search_call",
					call_id: searchCallId,
					execution: "client",
					status: "completed",
					arguments: { query: addedTools.map((tool) => tool.name).join(" "), limit: addedTools.length },
				});
				items.push({
					type: "tool_search_output",
					call_id: searchCallId,
					execution: "client",
					status: "completed",
					tools: addedTools.map((tool) => responseTool(tool, true)),
				});
			}
		}
		messageIndex++;
	}
	flushOrphanedToolCalls();

	return items;
}

function entriesToResponseItems(model: Model<any>, entries: SessionEntry[], tools: ToolInfo[]): ResponseItem[] {
	const messages = buildSessionContext(entries).messages;
	return messagesToResponseItems(model, convertToLlm(messages), tools);
}

function assertCheckpointNotInvalidated(branch: SessionEntry[], checkpoint: NativeCheckpoint): void {
	const entryIndexById = new Map(branch.map((entry, index) => [entry.id, index]));
	const retainedBeforeCheckpoint = new Set(
		buildContextEntries(branch)
			.filter((entry) => (entryIndexById.get(entry.id) ?? Number.POSITIVE_INFINITY) < checkpoint.entryIndex)
			.map((entry) => entry.id),
	);
	const conflictingEdit = branch.slice(checkpoint.entryIndex + 1).find(
		(entry) => entry.type === "context_edit" && retainedBeforeCheckpoint.has(entry.targetId),
	);
	if (conflictingEdit) {
		throw new Error("A context edit targets retained history before the latest OpenAI Codex native checkpoint.");
	}
}

/**
 * Replaces the conversation messages the checkpoint covers with one placeholder.
 * Covered messages are matched exactly, not by timestamp: a message queued during compaction
 * keeps its earlier timestamp but belongs after the checkpoint. System messages always stay,
 * so Pi still serializes its own prompt and tool declarations.
 */
export function replaceCheckpointedMessages<T extends { role: string }>(
	messages: T[],
	covered: unknown[],
	placeholder: T,
): T[] {
	const remaining = [...covered];
	const result: T[] = [];
	let placed = false;
	for (const message of messages) {
		const coveredIndex = message.role === "system"
			? -1
			: remaining.findIndex((candidate) => isDeepStrictEqual(candidate, message));
		if (coveredIndex < 0) {
			result.push(message);
			continue;
		}
		remaining.splice(coveredIndex, 1);
		if (!placed) {
			result.push(placeholder);
			placed = true;
		}
	}
	if (!placed) {
		const firstConversation = result.findIndex((message) => message.role !== "system");
		result.splice(firstConversation < 0 ? result.length : firstConversation, 0, placeholder);
	}
	return result;
}

/** Swaps the serialized placeholder for the checkpoint history, leaving Pi's other items untouched. */
export function spliceCheckpointHistory(input: unknown, marker: string, history: ResponseItem[]): ResponseItem[] {
	const items = Array.isArray(input) ? input as ResponseItem[] : [];
	const matches = items.flatMap((item, index) => {
		if (!isJsonObject(item) || item.role !== "user") return [];
		if (item.content === marker) return [index];
		if (!Array.isArray(item.content)) return [];
		return item.content.flatMap((part: unknown) =>
			isJsonObject(part) && part.type === "input_text" && part.text === marker ? [index] : [],
		);
	});
	const index = matches[0];
	const item = index === undefined ? undefined : items[index];
	if (index === undefined || matches.length !== 1 || !item ||
		(item.type !== undefined && item.type !== "message") || !Array.isArray(item.content) || item.content.length !== 1) {
		throw new Error("Could not place the OpenAI Codex native compaction checkpoint in Pi's request.");
	}
	return [...items.slice(0, index), ...history.map(cloneItem), ...items.slice(index + 1)];
}

/** Keep the saved user items (including pending reports) in place. Never hand
 * an encrypted summary to another login. Pi's projection applies context edits
 * and limits the visible replies to the window preceding this checkpoint. */
function accountHandoff(branch: SessionEntry[], checkpoint: NativeCheckpoint): ResponseItem[] {
	const messages = buildSessionContext(branch.slice(0, checkpoint.entryIndex)).messages;
	const replies: string[] = [];
	let remaining = 16_000;
	for (let i = messages.length - 1; i >= 0 && remaining > 0; i--) {
		const message = messages[i]!;
		if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") continue;
		const text = message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
		if (!text.trim()) continue;
		replies.unshift(text.slice(-remaining));
		remaining -= text.length + 2;
	}
	const text = ["Account switch: the encrypted summary is unavailable. These are excerpts of my recent replies before compaction; verify older tool results if needed.", ...replies].join("\n\n");
	return checkpoint.details.replacementHistory.map(item => {
		if (item.type === "compaction") return {
			type: "message", role: "assistant", id: `msg_${shortHash(checkpoint.entryId)}`,
			content: [{ type: "output_text", text, annotations: [] }],
		};
		if (item.role !== "user" || !hasUserContent(item)) throw new Error("Unexpected native checkpoint item in account handoff.");
		return item;
	});
}

/** Separate wire history from the original checkpoint used to track pending notices. */
export function usableNativeCheckpoint(branch: SessionEntry[], model: Model<any>): (NativeCheckpoint & { replayHistory: ResponseItem[] }) | undefined {
	const checkpoint = findNativeCheckpoint(branch);
	if (checkpoint.status === "none") return undefined;
	if (checkpoint.status === "invalid") {
		throw new Error("The latest OpenAI Codex native compaction checkpoint is malformed.");
	}
	const saved = checkpoint.checkpoint;
	assertCheckpointNotInvalidated(branch, saved);
	if (saved.details.modelKey === modelKey(model)) return { ...saved, replayHistory: saved.details.replacementHistory };
	const other = model.provider === "openai-codex" ? "openai-codex-2" : "openai-codex";
	if (!isOpenAICodexModel(model) || saved.details.modelKey !== modelKey({ ...model, provider: other })) {
		throw new Error("The latest OpenAI Codex native compaction checkpoint belongs to a different model.");
	}
	return { ...saved, replayHistory: accountHandoff(branch, saved) };
}

export function withoutOverflowResponse(branch: SessionEntry[]): SessionEntry[] {
	const lastAssistantIndex = branch.findLastIndex(
		(entry) => entry.type === "message" && entry.message.role === "assistant",
	);
	// Keep the node so later context edits can still traverse its parent chain.
	return branch.map((entry, index) =>
		index === lastAssistantIndex && entry.type === "message" && entry.message.role === "assistant"
			? { ...entry, message: { ...entry.message, stopReason: "error" } }
			: entry,
	);
}

/** Let the host encode its own system updates, tool dialect and reasoning transitions. */
export async function serializeCodexBranch(params: {
	ctx: ExtensionContext;
	model: Model<"openai-codex-responses">;
	branch: SessionEntry[];
	apiKey: string;
	tools: ToolInfo[];
	marker?: string;
	project?: (messages: ReturnType<typeof buildSessionContext>["messages"]) => ReturnType<typeof buildSessionContext>["messages"];
}): Promise<{ payload: JsonObject; input: ResponseItem[]; retention?: ResponseItem[] }> {
	const { ctx, model, branch } = params;
	const provider = ctx.modelRegistry.getProvider(model.provider);
	if (!provider) throw new Error("OpenAI Codex provider is unavailable for compaction.");
	const checkpoint = usableNativeCheckpoint(branch, model);
	const marker = params.marker ?? `OpenAI Codex native compaction history (${crypto.randomUUID()}).`;
	const tail = checkpoint ? branch.slice(checkpoint.entryIndex + 1) : branch;
	const original = buildSessionContext(tail).messages;
	const projected = params.project ? params.project(original) : original;
	const messages = convertToLlm(projected).map(shortenToolCallIds);
	if (checkpoint) {
		const entry = branch[checkpoint.entryIndex]!;
		messages.unshift({ role: "user", content: marker, timestamp: Date.parse(entry.timestamp) });
		if (entry.type === "compaction" && entry.systemMessage) messages.unshift(entry.systemMessage);
	}
	if (messages[0]?.role !== "system") {
		// Imported sessions can predate Pi's persisted prompt and tool declarations.
		messages.unshift({ role: "system", content: ctx.getSystemPrompt(), toolsAdded: params.tools, timestamp: 0 });
	}

	// Pi has no separate encode API. An already-cancelled SSE stream reaches onPayload
	// before transport; throw there too so this can never become a second model turn.
	let payload: unknown;
	const result = await provider.streamSimple(model, normalizeContext({ messages }), {
		apiKey: params.apiKey,
		reasoning: ctx.thinkingLevel === "off" ? undefined : ctx.thinkingLevel,
		transport: "sse",
		signal: AbortSignal.abort(),
		onPayload(body) {
			payload = body;
			throw new Error("Captured Codex compaction payload.");
		},
	}).result();
	if (!isJsonObject(payload) || !Array.isArray(payload.input) || !payload.input.every(isResponseItem)) {
		throw new Error(result.errorMessage || "Pi did not serialize a Codex compaction payload.");
	}
	const input = checkpoint
		? spliceCheckpointHistory(payload.input, marker, checkpoint.replayHistory)
		: payload.input;
	// The engine can move agent listings for sampling. Notice provenance, however,
	// is positional in the saved branch. Encode that order only when it differs.
	if (projected !== original) {
		const raw = await serializeCodexBranch({ ...params, project: undefined });
		return { payload, input, retention: raw.input };
	}
	return { payload, input };
}

export function effectiveInputForBranch(params: {
	branch: SessionEntry[];
	model: Model<any>;
	tools: ToolInfo[];
}): ResponseItem[] {
	const { branch } = params;
	const checkpoint = usableNativeCheckpoint(branch, params.model);
	if (checkpoint) {
		const tail = branch.slice(checkpoint.entryIndex + 1);
		return [
			...checkpoint.replayHistory.map(cloneItem),
			...entriesToResponseItems(params.model, tail, params.tools),
		];
	}

	const context = buildSessionContext(branch);
	return messagesToResponseItems(params.model, convertToLlm(context.messages), params.tools);
}

function responseItemText(item: ResponseItem): string {
	if (item.type !== "message" && item.type !== undefined) return "";
	if (typeof item.content === "string") return item.content;
	if (!Array.isArray(item.content)) return "";
	return item.content
		.flatMap((part) =>
			isJsonObject(part) && typeof part.text === "string" ? [part.text] : [],
		)
		.join("");
}

// A tracked checkpoint ending in a summary used UTF-16 proportional cuts.
// Reproduce those cuts only to authenticate previously persisted notices.
function legacyTokens(item: ResponseItem): number {
	return Math.max(1, Math.ceil(responseItemText(item).length / 4));
}

function legacyMiddle(text: string, maxCharacters: number): string {
	if (text.length <= maxCharacters) return text;
	if (maxCharacters <= 0) return "";
	if (maxCharacters === 1) return text.slice(-1);
	const marker = "…";
	const available = Math.max(0, maxCharacters - marker.length);
	const head = Math.ceil(available / 2);
	const tail = Math.floor(available / 2);
	return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(-tail) : ""}`;
}

function legacyCut(item: ResponseItem, maxTokens: number): ResponseItem | undefined {
	if (!Array.isArray(item.content) || maxTokens <= 0) return undefined;
	let remainingCharacters = maxTokens * 4;
	const content = item.content;
	const textParts = content.filter((part) => isJsonObject(part) && typeof part.text === "string");
	const totalText = textParts.reduce((sum, part) => sum + String(part.text).length, 0);
	let consumed = 0;
	const truncatedContent = content.flatMap((part) => {
		if (!isJsonObject(part) || typeof part.text !== "string") return [part];
		const remainingText = totalText - consumed;
		const partBudget = remainingText === 0 ? 0 : Math.floor((part.text.length / remainingText) * remainingCharacters);
		const text = legacyMiddle(part.text, partBudget);
		consumed += part.text.length;
		remainingCharacters -= partBudget;
		return text ? [{ ...part, text }] : [];
	});
	return truncatedContent.length > 0 ? { ...item, content: truncatedContent } : undefined;
}

function hasImage(item: ResponseItem): boolean {
	return Array.isArray(item.content) && item.content.some(part => part?.type === "input_image");
}

function hasUserContent(item: ResponseItem): boolean {
	return (item.type === undefined || item.type === "message") && (hasImage(item) || !!responseItemText(item).trim());
}

// Pi sends detail:auto. Codex estimates a resized image at 7,373 bytes,
// and rounds each content part separately, not the concatenated message.
function partTokens(part: JsonObject): number {
	if (part.type === "input_image") return Math.ceil(7373 / 4);
	return typeof part.text === "string" ? Math.ceil(Buffer.byteLength(part.text) / 4) : 0;
}

function approximateTokens(item: ResponseItem): number {
	return Array.isArray(item.content)
		? item.content.reduce((sum, part) => sum + partTokens(part), 0)
		: partTokens({ text: item.content });
}

function truncateText(text: string, tokens: number): string {
	const bytes = Buffer.from(text);
	if (bytes.length <= tokens * 4) return text;
	let head = tokens * 2;
	let tail = bytes.length - head;
	while ((bytes[head]! & 0xc0) === 0x80) head--;
	while ((bytes[tail]! & 0xc0) === 0x80) tail++;
	// Codex's truncation notice is outside the retained-text budget.
	const removed = Math.ceil(bytes.length / 4) - tokens;
	return `${bytes.toString("utf8", 0, head)}…${removed} tokens truncated…${bytes.toString("utf8", tail)}`;
}

function truncateMessage(item: ResponseItem, remaining: number): ResponseItem | undefined {
	if (remaining <= 0) return undefined;
	if (typeof item.content === "string") return { ...item, content: truncateText(item.content, remaining) };
	if (!Array.isArray(item.content)) return undefined;
	// Codex fills plain text in source order but keeps a suffix for media.
	// An image and its adjacent harness labels must fit as a single unit.
	const media = hasImage(item);
	const parts = media ? [...item.content].reverse() : item.content;
	const kept: JsonObject[] = [];
	for (let i = 0; i < parts.length && remaining > 0; i++) {
		const part = parts[i];
		const image = part.text === "</image>" ? i + 1 : i;
		if (parts[image]?.type === "input_image") {
			const label = parts[image + 1]?.text;
			const group = parts.slice(i, image + (typeof label === "string" && /^<image(?: name=.*)?>$/s.test(label) ? 2 : 1));
			const cost = group.reduce((sum, member) => sum + partTokens(member), 0);
			if (cost > remaining) break;
			remaining -= cost;
			kept.push(...group);
			i += group.length - 1;
		} else if (typeof part.text === "string" && part.text) {
			kept.push({ ...part, text: truncateText(part.text, remaining) });
			remaining -= partTokens(part);
		}
	}
	return kept.length ? cloneItem({ ...item, content: media ? kept.reverse() : kept }) : undefined;
}

export function retainRecentUserMessages(items: ResponseItem[], maxTokens = RETAINED_USER_TOKEN_BUDGET): ResponseItem[] {
	let remaining = maxTokens;
	const retained: ResponseItem[] = [];
	for (const item of [...items].reverse()) {
		if (remaining <= 0) break;
		if (item.role !== "user" || !hasUserContent(item)) continue;
		const tokens = approximateTokens(item);
		if (tokens <= remaining) {
			retained.push(cloneItem(item));
			remaining -= tokens;
			continue;
		}
		const truncated = truncateMessage(item, remaining);
		if (truncated && hasUserContent(truncated)) retained.push(truncated);
		remaining = 0;
	}
	return retained.reverse();
}

// Pi turns custom messages into user messages. Pair them by position before
// selection, never by searching for report text (which the user may quote).
function projectedUsers(entries: SessionEntry[], legacy = false) {
	const users: { content: unknown[]; notice: boolean }[] = [];
	// Zero means the assistant sampled a prior checkpoint before any new user input.
	let sampledThrough = -1;
	for (const message of buildSessionContext(entries).messages) {
		if (message.role === "assistant") {
			if (["stop", "length", "toolUse"].includes(message.stopReason)) sampledThrough = users.length;
			continue;
		}
		const [converted] = convertToLlm([message]);
		if (converted?.role !== "user") continue;
		const content = contentToUserParts(converted.content);
		if (legacy ? !responseItemText({ content }).trim() : !hasUserContent({ content })) continue;
		// Root-directed SendMessage progress is descendant mail too. In contrast,
		// an agent-message in a child can be a task from its parent: keep it.
		const notice = message.role === "custom" && (message.customType === "subagent-notification" ||
			message.customType === "herdr-subagent-notification" || (!legacy && message.customType === "subagent-message"));
		users.push({ content, notice });
	}
	return { users, sampledThrough };
}

// Legacy windows retained all user-role messages. Tracked windows retained
// the same suffix only after the last successful sample. Verify that suffix
// against structured sources before trusting any index to delete a message.
function checkpointNotices(branch: SessionEntry[], checkpoint: NativeCheckpoint) {
	const notices = new Map<number, "sampled" | "pending" | "oversized">();
	const pending = checkpoint.details.pendingNoticeIndexes;
	if (pending?.length === 0) return notices;
	const history = checkpoint.details.replacementHistory;
	let index = history.length - 1;
	let end = checkpoint.entryIndex;
	let sampled = false;
	// The oldest pending item can be trimmed again at each later checkpoint.
	// Replay those cuts in order: multipart allocations depend on the previous cut.
	const cuts: { budget: number; legacy: boolean }[] = [];
	let window = checkpoint;
	while (index >= 0 && end > 0) {
		const items = window.details.replacementHistory;
		const legacy = items.at(-1)?.type === "compaction";
		const oldest = items[0]?.type === "compaction" ? 1 : 0;
		if (window.details.pendingNoticeIndexes?.[0] === oldest) {
			const count = legacy ? legacyTokens : approximateTokens;
			const later = items.slice(oldest + 1, legacy ? -1 : undefined);
			cuts.push({ legacy, budget: later.reduce((budget, item) => budget - count(item), RETAINED_USER_TOKEN_BUDGET) });
		}
		const previous = findNativeCheckpoint(branch.slice(0, end));
		const start = previous.status === "valid" ? previous.checkpoint.entryIndex + 1 : 0;
		const { users, sampledThrough } = projectedUsers(branch.slice(start, end), legacy);
		for (let i = users.length - 1; i >= 0 && index >= 0; i--) {
			if (pending && i < sampledThrough) return notices;
			const user = users[i]!;
			// An oversized report is absent from the retained suffix, not a
			// reason to move the provenance cursor past a real user item.
			const oversized = user.notice && approximateTokens({ content: user.content }) > MAX_RETAINED_AGENT_MESSAGE_TOKENS;
			if (oversized && history.at(-1)?.type !== "compaction") continue;
			if (history[index]?.type === "compaction") index--;
			const item = history[index];
			if (item?.role !== "user") return notices;
			if (!isDeepStrictEqual(item.content, user.content)) {
				// Only the oldest item can have been cut by the retention budget.
				if (index !== (history[0]?.type === "compaction" ? 1 : 0) || !pending) return notices;
				let cut: ResponseItem = { role: "user", content: user.content };
				for (const { budget, legacy } of cuts.reverse()) {
					if ((legacy ? legacyTokens(cut) : approximateTokens(cut)) <= budget) continue;
					const trimmed = legacy ? legacyCut(cut, budget) : truncateMessage(cut, budget);
					if (!trimmed) return notices;
					cut = trimmed;
				}
				if (!isDeepStrictEqual(item.content, cut.content)) return notices;
			}
			if (user.notice) notices.set(index, sampled || i < sampledThrough ? "sampled" : oversized ? "oversized" : "pending");
			if (pending && index === pending[0]) return notices;
			index--;
		}
		if (previous.status !== "valid") break;
		if (pending ? sampledThrough >= 0 : previous.checkpoint.details.pendingNoticeIndexes !== undefined) break;
		sampled ||= sampledThrough >= 0;
		window = previous.checkpoint;
		end = window.entryIndex;
	}
	return notices;
}

export function buildReplacementHistory(
	preCompactionInput: ResponseItem[],
	compactionItem: ResponseItem,
	branch: SessionEntry[],
	replayHistory?: ResponseItem[],
): Pick<NativeCompactionDetails, "replacementHistory" | "pendingNoticeIndexes"> {
	if (compactionItem.type !== "compaction" || typeof compactionItem.encrypted_content !== "string") {
		throw new Error("OpenAI Codex did not return a valid compaction item.");
	}
	const lookup = findNativeCheckpoint(branch);
	const checkpoint = lookup.status === "valid" ? lookup.checkpoint : undefined;
	const { users, sampledThrough } = projectedUsers(checkpoint ? branch.slice(checkpoint.entryIndex + 1) : branch);
	// Pi can put developer instructions and tool declarations before the checkpoint.
	const history = replayHistory ?? checkpoint?.details.replacementHistory ?? [];
	const summary = checkpoint?.details.replacementHistory.findIndex(item => item.type === "compaction") ?? -1;
	const start = checkpoint ? preCompactionInput.findIndex(item => isDeepStrictEqual(item, history[summary])) - summary : 0;
	const end = start + history.length - 1;
	if (checkpoint && (start < 0 || !isDeepStrictEqual(preCompactionInput.slice(start, end + 1), history))) {
		throw new Error("Could not locate prior native checkpoint in Codex input.");
	}
	const notices = checkpoint ? checkpointNotices(branch, checkpoint) : new Map<number, never>();
	const previous = checkpoint?.details.pendingNoticeIndexes;
	if (previous && (previous.length !== notices.size || !previous.every(index => notices.has(index) && notices.get(index) !== "sampled"))) {
		throw new Error("Could not verify pending worker notices against the session branch.");
	}
	const candidates: ResponseItem[] = [];
	const pending: number[] = [];
	let position = 0;
	const unsampledTail = sampledThrough < 0 && summary < history.length - 1;
	let boundary: number | undefined;
	for (const [index, item] of preCompactionInput.entries()) {
		if (unsampledTail && index === start + summary) boundary = candidates.length;
		if (item.role !== "user" || !hasUserContent(item)) continue;
		let isPending = false;
		if (index <= end) {
			const status = notices.get(index - start);
			if (status !== undefined) {
				if (status === "sampled" || sampledThrough >= 0) continue;
				boundary ??= candidates.length;
				if (status === "oversized") continue;
				isPending = true;
			}
		} else {
			const source = users[position++];
			if (source?.notice) {
				if (!isDeepStrictEqual(item.content, source.content)) throw new Error("Could not locate worker notice in Codex input.");
				if (position <= sampledThrough) continue;
				isPending = true;
			}
		}
		if (isPending) {
			boundary ??= candidates.length;
			if (index > end && approximateTokens(item) > MAX_RETAINED_AGENT_MESSAGE_TOKENS) continue;
			pending.push(candidates.length);
		}
		candidates.push(item);
	}
	if (position !== users.length && users.some(user => user.notice)) throw new Error("Could not align worker notices with Codex input.");
	const retained = retainRecentUserMessages(candidates);
	const dropped = candidates.length - retained.length;
	// The first pending report may itself have fallen outside the budget.
	// Subsequent unsampled input still belongs after the checkpoint.
	const insertion = Math.max(0, (boundary ?? candidates.length) - dropped);
	retained.splice(insertion, 0, cloneItem(compactionItem));
	return {
		replacementHistory: retained,
		pendingNoticeIndexes: pending.filter(index => index >= dropped).map(index => index - dropped + 1),
	};
}

export function buildToolPayload(allTools: ToolInfo[], activeToolNames: string[]): unknown[] | undefined {
	const active = new Set(activeToolNames);
	const tools = allTools.filter((tool) => active.has(tool.name));
	return tools.length > 0 ? tools.map((tool) => responseTool(tool)) : undefined;
}

export function buildCompactionRequestBody(params: {
	basePayload: JsonObject;
	model: Model<any>;
	input: ResponseItem[];
	sessionId: string;
}): JsonObject {
	const base = params.basePayload;
	const previousText = isJsonObject(base.text) ? base.text : undefined;
	const include = Array.isArray(base.include)
		? [...new Set([...base.include.filter((value): value is string => typeof value === "string"), "reasoning.encrypted_content"])]
		: ["reasoning.encrypted_content"];

	const body: JsonObject = {
		...base,
		model: params.model.id,
		store: false,
		stream: true,
		input: [...params.input.map(cloneItem), { type: "compaction_trigger" }],
		tool_choice: "auto",
		parallel_tool_calls: true,
		include,
		prompt_cache_key: params.sessionId,
		text: previousText && typeof previousText.verbosity === "string"
			? { verbosity: previousText.verbosity }
			: { verbosity: "low" },
	};
	delete body.messages;
	delete body.previous_response_id;
	// The cached turn budget may be below Codex's minimum for a compaction trigger.
	delete body.max_output_tokens;
	return body;
}

export function resolveCodexResponsesUrl(baseUrl?: string): string {
	const normalized = (baseUrl?.trim() || DEFAULT_CODEX_BASE_URL).replace(/\/+$/, "");
	if (normalized.endsWith("/codex/responses")) return normalized;
	if (normalized.endsWith("/codex")) return `${normalized}/responses`;
	return `${normalized}/codex/responses`;
}

export function extractCodexAccountId(token: string): string {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) throw new Error("Invalid token");
		const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as JsonObject;
		const auth = payload["https://api.openai.com/auth"];
		if (!isJsonObject(auth) || typeof auth.chatgpt_account_id !== "string") throw new Error("Missing account ID");
		return auth.chatgpt_account_id;
	} catch {
		throw new Error("Failed to extract the ChatGPT account ID from the OpenAI Codex token.");
	}
}

export function mergeFeatureHeader(existing: string | null | undefined): string {
	const features = (existing ?? "")
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean);
	return [...new Set([...features, REMOTE_COMPACTION_FEATURE])].join(",");
}

export function buildCodexHeaders(params: {
	apiKey: string;
	headers?: Record<string, string | null>;
	sessionId: string;
}): Headers {
	const headers = new Headers();
	for (const [name, value] of Object.entries(params.headers ?? {})) {
		if (value !== null) headers.append(name, value);
	}
	headers.set("authorization", `Bearer ${params.apiKey}`);
	headers.set("chatgpt-account-id", extractCodexAccountId(params.apiKey));
	headers.set("originator", "pi");
	headers.set("user-agent", "pi-codex-compaction");
	headers.set("OpenAI-Beta", "responses=experimental");
	headers.set("accept", "text/event-stream");
	headers.set("content-type", "application/json");
	headers.set("session-id", params.sessionId);
	headers.set("x-client-request-id", params.sessionId);
	headers.set("x-codex-beta-features", mergeFeatureHeader(headers.get("x-codex-beta-features")));
	return headers;
}

function parseRetryDelay(response: Response): number | undefined {
	const milliseconds = Number(response.headers.get("retry-after-ms")?.trim() || NaN);
	if (Number.isFinite(milliseconds) && milliseconds >= 0) return milliseconds;
	const retryAfter = response.headers.get("retry-after");
	if (!retryAfter) return undefined;
	const seconds = Number(retryAfter);
	if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
	const date = Date.parse(retryAfter);
	return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function isRetryableStatus(status: number): boolean {
	return status === 408 || status === 409 || status === 429 || status >= 500;
}

class NonRetryableCompactionError extends Error {}
class RetryableCompactionStreamError extends Error {}
class CompactionHttpError extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.status = status;
	}
}

export function compactionFailureDiagnostic(error: unknown): string {
	if (error instanceof CompactionHttpError && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) {
		return `Error class: CompactionHttpError. HTTP status: ${error.status}.`;
	}
	const name = error instanceof NonRetryableCompactionError ? "NonRetryableCompactionError"
		: error instanceof RetryableCompactionStreamError ? "RetryableCompactionStreamError"
		: error instanceof TypeError ? "TypeError" : error instanceof Error ? "Error" : "Unknown";
	return `Error class: ${name}.`;
}

async function delay(ms: number, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	if (ms <= 0) return;
	// Node converts an overflowing timeout to 1 ms. Never retry earlier than advised.
	if (!Number.isFinite(ms) || ms > 2_147_483_647) throw new NonRetryableCompactionError("Compaction retry delay exceeds the supported timer range.");
	await new Promise<void>((resolve, reject) => {
		const cleanup = () => signal?.removeEventListener("abort", onAbort);
		const timer = setTimeout(() => {
			cleanup();
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			cleanup();
			reject(signal?.reason instanceof Error ? signal.reason : new Error("Compaction aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function parseSseResponse(response: Response): Promise<{ item: ResponseItem; usage?: unknown }> {
	if (!response.body) throw new Error("OpenAI Codex returned an empty compaction stream.");
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let completed = false;
	let usage: unknown;
	const compactionItems: ResponseItem[] = [];

	const processBlock = (block: string) => {
		const data = block
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n")
			.trim();
		if (!data || data === "[DONE]") return;
		let event: unknown;
		try {
			event = JSON.parse(data);
		} catch {
			throw new NonRetryableCompactionError("OpenAI Codex returned malformed compaction SSE data.");
		}
		if (!isJsonObject(event)) return;
		if (event.type === "error") {
			if (typeof event.message !== "string" || !event.message.trim()) {
				throw new RetryableCompactionStreamError("OpenAI Codex compaction failed.");
			}
			throw new NonRetryableCompactionError(event.message);
		}
		if (event.type === "response.failed") {
			throw new NonRetryableCompactionError("OpenAI Codex compaction ended with response.failed.");
		}
		if (event.type === "response.incomplete") {
			throw new RetryableCompactionStreamError("OpenAI Codex compaction ended with response.incomplete.");
		}
		if (event.type === "response.output_item.done" && isResponseItem(event.item) && event.item.type === "compaction") {
			compactionItems.push(event.item);
		}
		if (event.type === "response.completed" || event.type === "response.done") {
			completed = true;
			usage = isJsonObject(event.response) ? event.response.usage : undefined;
		}
	};

	while (true) {
		const { done, value } = await reader.read();
		buffer += decoder.decode(value, { stream: !done });
		buffer = buffer.replace(/\r\n/g, "\n");
		let boundary = buffer.indexOf("\n\n");
		while (boundary >= 0) {
			processBlock(buffer.slice(0, boundary));
			buffer = buffer.slice(boundary + 2);
			boundary = buffer.indexOf("\n\n");
		}
		if (done) break;
	}
	if (buffer.trim()) processBlock(buffer);
	if (!completed) {
		throw new RetryableCompactionStreamError(
			"OpenAI Codex compaction stream closed before response.completed.",
		);
	}
	if (compactionItems.length !== 1) {
		throw new NonRetryableCompactionError(
			`OpenAI Codex returned ${compactionItems.length} compaction items; expected exactly one.`,
		);
	}
	const item = compactionItems[0]!;
	if (typeof item.encrypted_content !== "string") {
		throw new NonRetryableCompactionError(
			"OpenAI Codex returned a compaction item without encrypted_content.",
		);
	}
	return { item, usage };
}

function usageFromResponse(model: Model<any>, value: unknown): Usage | undefined {
	if (!isJsonObject(value)) return undefined;
	const inputTokens = typeof value.input_tokens === "number" ? value.input_tokens : 0;
	const outputTokens = typeof value.output_tokens === "number" ? value.output_tokens : 0;
	const details = isJsonObject(value.input_tokens_details) ? value.input_tokens_details : undefined;
	const cacheRead = typeof details?.cached_tokens === "number" ? details.cached_tokens : 0;
	const cacheWrite = typeof details?.cache_write_tokens === "number" ? details.cache_write_tokens : 0;
	const usage: Usage = {
		input: Math.max(0, inputTokens - cacheRead - cacheWrite),
		output: outputTokens,
		cacheRead,
		cacheWrite,
		totalTokens: typeof value.total_tokens === "number" ? value.total_tokens : inputTokens + outputTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	return usage;
}

export async function callRemoteCompaction(params: {
	url: string;
	headers: Headers;
	body: JsonObject;
	model: Model<any>;
	signal?: AbortSignal;
	fetchImpl?: typeof fetch;
}): Promise<RemoteCompactionResult> {
	const fetchImpl = params.fetchImpl ?? fetch;
	let lastError: unknown;
	for (let attempt = 0; attempt <= MAX_REMOTE_RETRIES; attempt++) {
		try {
			const response = await fetchImpl(params.url, {
				method: "POST",
				headers: params.headers,
				body: JSON.stringify(params.body),
				signal: params.signal,
			});
			if (!response.ok) {
				const body = await response.text().catch(() => "");
				const message = `OpenAI Codex compaction failed (${response.status}): ${body || response.statusText}`;
				const error = new CompactionHttpError(message, response.status);
				if (!isRetryableStatus(error.status) || attempt === MAX_REMOTE_RETRIES) throw error;
				lastError = error;
				await delay(parseRetryDelay(response) ?? 1000 * 2 ** attempt, params.signal);
				continue;
			}
			const parsed = await parseSseResponse(response);
			return { compactionItem: parsed.item, usage: usageFromResponse(params.model, parsed.usage) };
		} catch (error) {
			if (params.signal?.aborted || error instanceof NonRetryableCompactionError || (error instanceof CompactionHttpError && !isRetryableStatus(error.status))) throw error;
			lastError = error;
			if (attempt === MAX_REMOTE_RETRIES) throw error;
			await delay(1000 * 2 ** attempt, params.signal);
		}
	}
	throw lastError instanceof Error ? lastError : new Error("OpenAI Codex compaction failed.");
}

export function stripInputFromPayload(payload: JsonObject): JsonObject {
	const shape = cloneItem(payload);
	delete shape.input;
	delete shape.messages;
	delete shape.previous_response_id;
	return shape;
}
