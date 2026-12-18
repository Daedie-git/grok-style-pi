/**
 * Two ChatGPT accounts for OpenAI Codex, with automatic failover.
 *
 * - `openai-codex` is account 1 (Pi's built-in login).
 * - `openai-codex-2` is account 2: the same provider under its own id, so
 *   `/login` keeps a separate credential for it in auth.json.
 * - `codex-auto/<model>` is a virtual model per Codex model. It stays on the
 *   account that answered last (prompt cache), and moves to the other account
 *   when a subscription window is exhausted. Credits are a last resort.
 *
 * A spent account is recorded under `<agent dir>/codex-accounts/`, shared by
 * every Pi process, until its reset time. A quota error is held until the
 * reset time it reports, or 15 minutes; a bare 429 is held for 2 minutes.
 *
 * Not covered: compaction summaries bypass the agent loop, so a usage limit
 * hit by one neither fails over nor marks the account. A later agent turn that
 * hits the limit does both.
 *
 * `/codex-accounts` shows the state; `/codex-accounts reset` clears it.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { VIRTUAL_MODEL_STATE_ENTRY, type ExtensionAPI, type ExtensionContext, type VirtualModelStateData } from "@earendil-works/pi-coding-agent";
import type { Api, AssistantMessage, Model, Provider } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { checkCodexAllowance } from "../../src/extension/subscription.ts";
import { herdrSubagentRoot } from "../herdr-runner/src/store.ts";
import { inChildContext } from "../subagent-engine/src/child-context.ts";

export interface AccountPoolOptions {
	/** Provider ids, in preference order. Each one is one account. */
	accounts: readonly string[];
	/** Provider whose models the virtual models mirror. */
	sourceProvider: string;
	/** Provider id the virtual models are listed under. */
	virtualProvider: string;
	/** Directory of per-account spent-until files. */
	stateDir: string;
	/** Display names for messages, keyed by provider id. */
	labels?: Record<string, string>;
	now?: () => number;
	requestUsage?: typeof fetch;
}

/** Codex errors that may mean the account is out of quota. */
const LIMIT_TEXT = /usage.?limit|usage_not_included|rate_limit_exceeded|(?<![a-z0-9])429(?![a-z0-9])|too many requests/i;
/** Codes that positively mean quota, not throttling. */
const QUOTA_CODE = /usage_limit_reached|usage_not_included|subscription_sharing(?:_workplace_individual)?_usage_limit_exceeded/i;
const SWITCH_MARK = "[codex-accounts]";
const QUOTA_COOLDOWN_MS = 15 * 60_000;
const THROTTLE_COOLDOWN_MS = 2 * 60_000;

/** pi-web-search's report of a failed virtual-model search, on `pi.events`. */
export const VIRTUAL_SEARCH_FAILED = "web_search:virtual_failed";
type AccountRegistry = Pick<ExtensionContext["modelRegistry"], "find" | "hasConfiguredAuth" | "getProvider">;

export interface VirtualSearchFailure {
	model: { provider: string; id: string };
	target: { provider: string; id: string; api: string };
	errorMessage?: string;
	httpStatus?: number;
	errorEvent?: unknown;
	/** Select the physical model for this search's retry, or return undefined to skip it. */
	retryWith?(selectModel: (registry: AccountRegistry) => Model<Api> | undefined): void;
}

interface StreamQuota {
	code?: string;
	resetsAt?: number;
	at: number;
}

/** Quota code and reset time from a raw Codex `error` or `response.failed` event. */
export function streamQuota(data: unknown, at: number): StreamQuota | undefined {
	if (!data || typeof data !== "object") return undefined;
	const event = data as Record<string, any>;
	if (event.type !== "error" && event.type !== "response.failed") return undefined;
	// Same precedence as Pi: response.error.code for response.failed; top-level, then nested code for error.
	const error = event.type === "response.failed" ? event.response?.error : event.error;
	const codes = event.type === "response.failed" ? [error?.code, error?.type] : [event.code, error?.code, event.type === "error" ? error?.type : undefined];
	const code = codes.find((c) => typeof c === "string") as string | undefined;
	const resets = Number(error?.resets_at ?? event.resets_at);
	if (!code || !(QUOTA_CODE.test(code) || LIMIT_TEXT.test(code))) return undefined;
	return { code, resetsAt: Number.isFinite(resets) && resets > 0 ? resets * 1000 : undefined, at };
}

/**
 * When the account can be used again, or undefined if this is not a limit error.
 * `reported` says whether ChatGPT gave the time, or it is this extension's cooldown.
 */
export function limitUntil(
	message: Pick<AssistantMessage, "stopReason" | "errorMessage">,
	stream: StreamQuota | undefined,
	now: number,
	httpStatus?: number,
): { until: number; reported: boolean } | undefined {
	if (message.stopReason !== "error") return undefined;
	const text = message.errorMessage ?? "";
	if (!stream && httpStatus !== 429 && !LIMIT_TEXT.test(text)) return undefined;
	if (stream?.resetsAt) return { until: Math.max(now + 60_000, stream.resetsAt), reported: true };
	const minutes = /try again in ~?\s*(\d+)\s*min/i.exec(text);
	if (minutes) return { until: now + Math.max(1, Number(minutes[1])) * 60_000, reported: true };
	const quota = (stream?.code && QUOTA_CODE.test(stream.code)) || QUOTA_CODE.test(text);
	return { until: now + (quota ? QUOTA_COOLDOWN_MS : THROTTLE_COOLDOWN_MS), reported: false };
}

/**
 * Each mark is its own file, `<account>~<until>.json`, and an account's deadline is
 * the latest one. Writers never read-modify-write, so concurrent processes cannot
 * shorten or drop each other's deadlines.
 */
class LimitStore {
	private readonly dir: string;
	private readonly now: () => number;

	constructor(dir: string, now: () => number) {
		this.dir = dir;
		this.now = now;
	}

	private entries(): { name: string; id: string; until: number }[] {
		let names: string[] = [];
		try {
			names = readdirSync(this.dir);
		} catch {
			return [];
		}
		return names.flatMap((name) => {
			const match = /^(.+)~(\d+)\.json$/.exec(name);
			return match ? [{ name, id: decodeURIComponent(match[1]), until: Number(match[2]) }] : [];
		});
	}

	until(id: string): number {
		let latest = 0;
		const now = this.now();
		for (const entry of this.entries()) {
			if (entry.id === id) latest = Math.max(latest, entry.until);
			// Expired marks are no longer needed by anyone.
			if (entry.until < now - 60_000) rmSync(join(this.dir, entry.name), { force: true });
		}
		return latest;
	}

	mark(id: string, until: number): void {
		mkdirSync(this.dir, { recursive: true });
		writeFileSync(join(this.dir, `${encodeURIComponent(id)}~${Math.round(until)}.json`), "{}\n");
	}

	clear(): void {
		for (const entry of this.entries()) rmSync(join(this.dir, entry.name), { force: true });
	}
}

// The runtime's providers are shared by sibling registries, even when the
// router and search event listener belong to different sessions. Never share
// approvals by provider name alone.
const searchChecks = new WeakMap<Provider, { until: number }>();

/** Registers the router, failover and command; returns a function that syncs the virtual models. */
export function accountPool(pi: ExtensionAPI, options: AccountPoolOptions): (models: readonly Model<Api>[]) => void {
	const now = options.now ?? Date.now;
	const label = (id: string) => options.labels?.[id] ?? id;
	const store = new LimitStore(options.stateDir, now);
	const registered = new Map<string, string>();
	const streamErrors = new Map<string, StreamQuota>();

	const usable = (id: string, t: number) => !(store.until(id) > t);

	/** Accounts that are logged in and have this model, with their physical model. */
	const candidates = (registry: AccountRegistry, modelId: string) =>
		options.accounts.flatMap((id) => {
			const model = registry.find(id, modelId);
			return model && registry.hasConfiguredAuth(model) ? [{ id, model }] : [];
		});

	/** A logged-in account other than `failed` that has this model and is not on cooldown. */
	const alternative = (registry: AccountRegistry, modelId: string, failed: string, t: number) =>
		candidates(registry, modelId).find((c) => c.id !== failed && usable(c.id, t));

	const check = async (registry: ExtensionContext["modelRegistry"], id: string, signal: AbortSignal) => {
		const token = await registry.getApiKeyForProvider(id);
		if (!token) throw new Error("login required");
		return checkCodexAllowance(token, signal, options.requestUsage);
	};

	const ordered = (registry: AccountRegistry, modelId: string, prefer?: string, avoid?: string) => {
		const all = candidates(registry, modelId);
		if (all.length === 0) {
			throw new Error(`No logged-in account has ${modelId}. Run /login for ${options.accounts.map(label).join(" or ")}.`);
		}
		const t = now();
		const open = all.filter((c) => usable(c.id, t));
		if (!open.length) throw new Error("All Codex accounts are on cooldown. Check /codex-accounts.");
		const rank = (id: string) => id === avoid ? 2 : id === prefer ? 0 : 1;
		return open.sort((a, b) => rank(a.id) - rank(b.id));
	};

	const select = async (registry: ExtensionContext["modelRegistry"], modelId: string, signal: AbortSignal,
		prefer?: string, avoid?: string, direct = false) => {
		// A reset during a slower sibling lookup invalidates the entire decision.
		for (let attempt = 0; attempt < 2; attempt++) {
			const open = ordered(registry, modelId, prefer, avoid);
			const errors: string[] = [];
			let model: Model<Api> | undefined;
			let paid: Model<Api> | undefined;
			let validUntil = Infinity;
			const exhausted = new Set<string>();
			for (const candidate of open) {
				signal.throwIfAborted();
				const approval = { until: 0 };
				const provider = registry.getProvider(candidate.id);
				if (provider) searchChecks.set(provider, approval);
				try {
					const allowance = await check(registry, candidate.id, signal);
					validUntil = Math.min(validUntil, allowance.validUntil);
					if (allowance.kind !== "subscription") {
						exhausted.add(candidate.id);
						if (allowance.kind === "credits") paid ??= candidate.model;
						continue;
					}
					if (!usable(candidate.id, now())) continue;
					model ??= candidate.model;
					if (!direct) break;
					// Search retries must select synchronously. Check the spare too.
					approval.until = Math.min(now() + 30_000, allowance.validUntil);
				} catch (error) {
					signal.throwIfAborted();
					errors.push(`${label(candidate.id)}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			signal.throwIfAborted();
			if (!model && paid && !errors.length) {
				// A cooldown or missing model does not prove a signed-in account is empty.
				for (const id of options.accounts) {
					if (exhausted.has(id) || !registry.getProviderAuthStatus(id).configured) continue;
					const other = await check(registry, id, signal);
					validUntil = Math.min(validUntil, other.validUntil);
					if (other.kind === "subscription") throw new Error(`${label(id)} still has subscription allowance but is unavailable. Refusing credits.`);
				}
				signal.throwIfAborted();
				model = paid;
			}
			if (validUntil <= now()) continue;
			if (!model || !usable(model.provider, now())) {
				const reason = errors.length ? errors.join("; ") : "No usable account has subscription allowance or credits.";
				throw new Error(`No verified Codex allowance. ${reason} Check /codex-accounts.`);
			}
			return { model, credits: model === paid, validUntil };
		}
		throw new Error("Codex quota changed during account selection. Retry the request.");
	};

	const account = (state: unknown) => typeof state === "string" ? state :
		state && typeof state === "object" && "credits" in state && typeof state.credits === "string" ? state.credits : undefined;

	// The event bus is session-local but the registered router can belong to a sibling.
	pi.events.on("codex-accounts:branch-compaction", (data) => {
		const request = data as {
			model: Model<Api>;
			select?: typeof select;
			resolve?: (ctx: Pick<ExtensionContext, "modelRegistry" | "sessionManager">, operation: "compact" | "replay") => Model<Api> | undefined;
		};
		if (request?.model?.provider !== options.virtualProvider) return;
		request.select = select;
		request.resolve = ({ modelRegistry, sessionManager }, operation) => {
			const { provider, id } = request.model;
			if (modelRegistry.find(provider, id)?.api !== "pi-virtual") return undefined;
			// Match Pi's getVirtualModelState: only the newest entry for this selection counts.
			const branch = sessionManager.getBranch();
			let previous: string | undefined;
			for (let i = branch.length - 1; i >= 0; i--) {
				const entry = branch[i]!;
				if (entry.type === "custom" && entry.customType === VIRTUAL_MODEL_STATE_ENTRY) {
					const route = entry.data as VirtualModelStateData | undefined;
					if (route?.provider !== provider || route.modelId !== id) continue;
					const owner = account(route.state);
					if (!owner || !options.accounts.includes(owner)) return undefined;
					return modelRegistry.find(owner, id);
				}
				if (!previous && entry.type === "message" && entry.message.role === "assistant"
					&& entry.message.stopReason !== "error" && entry.message.stopReason !== "aborted") previous = entry.message.provider;
			}
			return operation === "compact" ? ordered(modelRegistry, id, previous)[0].model : undefined;
		};
	});

	const registerVirtual = (source: Model<Api>) => {
		pi.registerVirtualModel({
			provider: options.virtualProvider,
			id: source.id,
			name: `${source.name} (auto account)`,
			thinkingLevels: getSupportedThinkingLevels(source),
			contextWindow: source.contextWindow,
			maxTokens: source.maxTokens,
			input: source.input,
			async route(request, ctx) {
				const failed = request.failed?.model.provider;
				const moved = request.failed?.message.errorMessage?.includes(SWITCH_MARK);
				const previous = request.previous?.model.provider ?? account(request.state);
				const { model, credits, validUntil } = await select(ctx.modelRegistry, request.model.id, request.signal ?? new AbortController().signal,
					failed ?? previous, moved ? failed : undefined, request.reason === "direct");
				const prior = request.state;
				const unchanged = prior && typeof prior === "object" && "validUntil" in prior && prior.validUntil === validUntil && account(prior) === model.provider;
				const state = !credits ? model.provider : unchanged ? prior : { credits: model.provider, validUntil };
				return { model, thinkingLevel: request.thinkingLevel, state };
			},
		});
	};

	const syncVirtualModels = (models: readonly Model<Api>[]) => {
		const live = new Map(models.filter((m) => m.provider === options.sourceProvider).map((m) => [m.id, m]));
		for (const id of registered.keys()) {
			if (live.has(id)) continue;
			pi.unregisterVirtualModel(options.virtualProvider, id);
			registered.delete(id);
		}
		for (const [id, model] of live) {
			const key = JSON.stringify([model.name, getSupportedThinkingLevels(model), model.contextWindow, model.maxTokens, model.input]);
			if (registered.get(id) === key) continue;
			registerVirtual(model);
			registered.set(id, key);
		}
	};

	// Searches through a virtual model (pi-web-search) run outside the agent loop, so
	// message_end never sees their limit errors. The search reports the failure instead.
	pi.events.on(VIRTUAL_SEARCH_FAILED, (data) => {
		const failure = data as VirtualSearchFailure;
		const failed = failure?.target?.provider;
		if (failure?.model?.provider !== options.virtualProvider || !options.accounts.includes(failed)) return;
		const t = now();
		const limit = limitUntil({ stopReason: "error", errorMessage: failure.errorMessage }, streamQuota(failure.errorEvent, t), t, failure.httpStatus);
		if (limit === undefined) return;
		store.mark(failed, limit.until);
		// The search invokes this selector after all listeners return and only when it can retry.
		failure.retryWith?.((registry) => {
			const next = alternative(registry, failure.model.id, failed, now());
			const provider = next && registry.getProvider(next.id);
			return provider && (searchChecks.get(provider)?.until ?? 0) > now() ? next?.model : undefined;
		});
	});

	// Pi persists the route on the requesting branch, not necessarily the registering session.
	let warnedCredits: string | undefined;
	pi.on("before_provider_request", (_event, ctx) => {
		if (ctx.model?.provider !== options.virtualProvider) return;
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i]!;
			if (entry.type !== "custom" || entry.customType !== VIRTUAL_MODEL_STATE_ENTRY) continue;
			const route = entry.data as VirtualModelStateData | undefined;
			if (route?.provider !== options.virtualProvider || route.modelId !== ctx.model.id) continue;
			const id = account(route.state);
			if (!id || typeof route.state === "string") {
				warnedCredits = undefined;
				return;
			}
			const expiry = (route.state as { validUntil?: number }).validUntil;
			if (!expiry || expiry <= now()) {
				ctx.abort();
				ctx.ui.notify("Codex quota reset before dispatch. Retry to use the renewed subscription.", "warning");
				return;
			}
			if (warnedCredits !== id) ctx.ui.notify(`All Codex subscriptions exhausted. Using credits on ${label(id)}.`, "warning");
			warnedCredits = id;
			return;
		}
	});

	pi.on("provider_stream_event", (event) => {
		if (!options.accounts.includes(event.provider)) return;
		const quota = streamQuota(event.data, now());
		if (quota) streamErrors.set(event.provider, quota);
	});

	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant" || !options.accounts.includes(message.provider)) return;
		const t = now();
		let stream = streamErrors.get(message.provider);
		streamErrors.delete(message.provider);
		if (stream && t - stream.at > 60_000) stream = undefined;
		if (message.errorMessage?.includes(SWITCH_MARK)) return;
		const limit = limitUntil(message, stream, t);
		if (limit === undefined) return;
		store.mark(message.provider, limit.until);
		// Only the virtual models can move to another account.
		if (ctx.model?.provider !== options.virtualProvider) return;
		const next = alternative(ctx.modelRegistry, message.model, message.provider, t);
		if (!next) return;
		const minutes = Math.max(1, Math.round((limit.until - t) / 60_000));
		const when = limit.reported ? `resets in ~${minutes} min` : `will be tried again in ~${minutes} min`;
		// The text must read as a retryable rate limit to Pi; the router then sends the retry to `next`.
		return {
			message: {
				...message,
				errorMessage: `${SWITCH_MARK} ${label(message.provider)} hit its ChatGPT usage limit (rate limit; ${when}); ${label(next.id)} is available for a retry.`,
			},
		};
	});

	pi.on("session_start", (_event, ctx) => {
		syncVirtualModels(ctx.modelRegistry.getAll());
	});

	pi.registerCommand("codex-accounts", {
		description: "Show ChatGPT account usage-limit state (`reset` clears it)",
		handler: async (args, ctx) => {
			if (args.trim() === "reset") {
				store.clear();
				ctx.ui.notify("Cleared usage-limit state for all accounts.", "info");
				return;
			}
			const t = now();
			const lines = await Promise.all(options.accounts.map(async (id) => {
				const probe = ctx.modelRegistry.getAll().find((m) => m.provider === id);
				const loggedIn = probe ? ctx.modelRegistry.hasConfiguredAuth(probe) : false;
				const until = store.until(id);
				let state = "not logged in";
				if (loggedIn && until > t) state = `on cooldown until ~${new Date(until).toLocaleTimeString()}`;
				else if (loggedIn) {
					try {
						const { kind: allowance } = await check(ctx.modelRegistry, id, new AbortController().signal);
						state = allowance === "subscription" ? "subscription available" : allowance === "credits" ? "subscription exhausted, credits available" : "exhausted";
					} catch (error) {
						state = error instanceof Error ? error.message : String(error);
					}
				}
				return `${label(id)} (${id}): ${state}`;
			}));
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	return syncVirtualModels;
}

/** Pi's built-in Codex provider under another id, so it keeps its own login. */
export function cloneProvider(base: Provider, id: string, name: string, source: () => readonly Model<Api>[]): Provider {
	const models = () => source().map((m) => ({ ...m, provider: id }));
	const oauth = base.auth.oauth;
	return {
		...base,
		id,
		name,
		auth: { ...base.auth, ...(oauth ? { oauth: { ...oauth, name: `${oauth.name} — ${name}` } } : {}) },
		getModels: models,
		getAllModels: models,
		refreshModels: undefined,
	};
}

export default function (pi: ExtensionAPI) {
	const codex = builtinProviders().find((p) => p.id === "openai-codex");
	if (!codex) return;
	// Account 2 mirrors account 1's catalog, including models.json and refreshed entries.
	let catalog: readonly Model<Api>[] = codex.getModels();
	const account2 = cloneProvider(codex, "openai-codex-2", "OpenAI Codex (account 2)", () => catalog);
	pi.registerProvider(account2);
	const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	const syncVirtualModels = accountPool(pi, {
		accounts: ["openai-codex", "openai-codex-2"],
		sourceProvider: "openai-codex",
		virtualProvider: "codex-auto",
		stateDir: join(agentDir, "codex-accounts"),
		labels: { "openai-codex": "ChatGPT account 1", "openai-codex-2": "ChatGPT account 2" },
	});
	// Registered now so `codex-auto/...` works for startup model selection.
	syncVirtualModels(catalog);
	pi.on("session_start", async (event, ctx) => {
		const live = ctx.modelRegistry.getAll().filter((m) => m.provider === "openai-codex");
		if (JSON.stringify(live) !== JSON.stringify(catalog)) {
			catalog = live;
			pi.registerProvider(account2);
		}
		// Pi restores the recorded physical selection instead of the new default.
		const current = ctx.model;
		if (!current || (current.provider !== codex.id && current.provider !== account2.id)) return;
		// A worker's explicit --model selects the model, not the billing account.
		// Herdr reserves a session file before the pane starts, even on its first turn.
		const file = ctx.sessionManager.getSessionFile();
		const worker = inChildContext() || (file && dirname(resolve(file)) === resolve(herdrSubagentRoot(), "sessions"));
		if (!worker && event.reason !== "reload" && !ctx.sessionManager.getBranch().some(entry => entry.type === "message")) return;
		const auto = ctx.modelRegistry.find("codex-auto", current.id);
		const thinking = pi.getThinkingLevel();
		if (!auto || !await pi.setModel(auto)) throw new Error(`Cannot restore codex-auto/${current.id}`);
		if (pi.getThinkingLevel() !== thinking) pi.setThinkingLevel(thinking);
		ctx.ui.notify(`Using ${current.id} with automatic Codex account selection.`, "info");
	});
}
