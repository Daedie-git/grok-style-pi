// The engine: one per root Pi session runtime. It owns the registry, stores and backend, and implements the Agent,
// SendMessage and TaskStop behaviors shared by the root tools and every child's installer.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentBeforeSettleEvent, BoundaryResult, CustomMessageEntryDraft, ExtensionAPI, ExtensionContext, ModelRuntime, ToolInfo, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { InProcessBackend, type SessionSpec } from "./backends/in-process.ts";
import { Control, type Conversation } from "./control.ts";
import { delegationLimits, type DelegationLimits } from "./delegation-limits.ts";
import { compileToolSurface, type ToolLite } from "./context/capabilities.ts";
import { resolveEffort, resolveModel, roleDefaultEffort, type ModelLite } from "./context/model.ts";
import { childContextLimit, claudeEffort } from "herdr-runner/child-policy.ts";
import { isReviewer } from "herdr-runner/agent-file.ts";
import { childSystemPrompt, contextFilePolicy, taskMessage } from "./context/prompt.ts";
import { allowedListing, allowedModel, bare, DEFAULT_CLAUDE_MODELS, isClaude, notAllowed } from "./context/claude-models.ts";
import { claudeMemoryGuard } from "./claude-memory/recall.ts";
import { canonicalAgentType, discoverDefinitions, selectDefinition, type DefinitionSet } from "./definitions/discovery.ts";
import { launchResultText, noticeText } from "./policy/text.ts";
import { truncateResult } from "./results.ts";
import { buildForkEntries, writeForkSession } from "./context/fork.ts";
import { WorkflowTasks, type WorkflowSnapshot } from "./workflow-tool.ts";
import type { WorkflowProgress } from "./workflow/host.ts";
import type { WorkflowRunResult } from "./workflow/runtime.ts";
import { HerdrRuns, type HerdrCapturedSummary, type HerdrRunsPort, type PaneMessage, type PaneRequest } from "./backends/herdr-runs.ts";
import { FORK_DIRECTIVE } from "./definitions/builtins.ts";
import { runInterruptedStopHooks, runStartHooks, type HookEnvironment } from "./hook-integration.ts";
import { cleanupWorktree, createWorktree, restoreWorktree, translationNote } from "./worktree.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { forkContextSkills, loadSkills, preloadSkills, skillAgentType, type SkillInfo } from "./skills.ts";
import { InboxStore, nextRunInput } from "./store/inbox.ts";
import { TaskStore, type TaskHooks } from "./tasks/store.ts";
import { listMetas, writeMeta } from "./store/meta.ts";
import { Outbox } from "./store/outbox.ts";
import { agentFiles, newAgentId, newRunId, sessionDir } from "./store/paths.ts";
import type { AgentDefinition, AgentId, AgentMeta, Envelope, KilledBy, NoticePayload, NoticeRecord, RunHandle, RunId, RunOutcome, SendReceipt, UsageAccounting } from "./types.ts";

export const NOTICE_TYPE = "subagent-notification";
export const AUTO_BACKGROUND_MS = 120_000;
export const MAIN_MESSAGE_TYPE = "subagent-message";

/** Who is calling a tool: the root conversation, or a child agent through its installer. */
export interface Caller {
	agentId?: AgentId;
	depth: number;
	background: boolean;
	isFork: boolean;
	/** Agent(a,b) restriction from the caller's definition. */
	allowedAgentTypes?: string[];
	/** The compiled tool policy for this child; every call is checked against it, not the mutable active loadout. */
	allowedTools?: ReadonlySet<string>;
}

export const ROOT_CALLER: Caller = { depth: 0, background: false, isFork: false };

export interface AgentParams {
	description: string;
	prompt: string;
	/** Herdr panes only (plan §13): a pane, a saved machine, or the Claude Code runtime; see EngineDeps.paneDefault. */
	backend?: "in-process" | "pane";
	runtime?: "pi" | "claude-code";
	machine?: string;
	machine_cwd?: string;
	/** Herdr pane idle-cleanup exemption; ignored for in-process agents. */
	keep?: boolean;
	subagent_type?: string;
	model?: string;
	effort?: string;
	run_in_background?: boolean;
	name?: string;
	isolation?: string;
}

export interface ToolText {
	text: string;
	isError?: boolean;
	details?: Record<string, unknown>;
	/** Pi-shaped usage, attributed to the calling session once (foreground runs, plan §17.13). */
	usage?: PiUsage;
}

export interface PiUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

function piUsage(totals: import("./types.ts").UsageTotals): PiUsage {
	return {
		input: totals.input, output: totals.output, cacheRead: totals.cacheRead, cacheWrite: totals.cacheWrite, totalTokens: totals.totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: totals.cost },
	};
}

/** Host-configured model and reasoning defaults, keyed by canonical agent type. */
export type AgentDefaults = Readonly<Record<string, { model?: string; effort?: ThinkingLevel }>>;

type ChildRequest = {
	effortLabel: string;
	apply(child: { isFork: boolean; nested: boolean; canDelegate: boolean }, payload: unknown, ctx: ExtensionContext, events: ExtensionAPI["events"]): unknown;
};

export interface EngineDeps {
	/** Capture the root's request policy for children inheriting its model and effort. */
	snapshotChildRequest?: () => ChildRequest | undefined;
	env: Record<string, string | undefined>;
	limits?: DelegationLimits;
	agentDir: string;
	modelRuntime: () => Promise<ModelRuntime>;
	/** Overrides definition model/effort defaults, but not explicit launch settings or forced environment settings. */
	agentDefaults?: AgentDefaults;
	/** The Claude models subagents may run, first as Claude Code's default; defaults to DEFAULT_CLAUDE_MODELS. */
	claudeModels?: string[];
	now?: () => number;
	/** The host's reason to refuse a new agent, asked for every launch, nested ones included, but not for agents of a workflow that runs. */
	refuseLaunch?: (launch: { agentType: string; machine?: string }) => string | undefined;
	/** Installs the child-side tools and policy handlers into a child session. Supplied by the extension wiring. */
	childInstaller: (engine: Engine, caller: Caller) => (pi: ExtensionAPI) => void;
	/** Test hook forwarded to the backend. */
	onSessionCreated?: (session: import("@earendil-works/pi-coding-agent").AgentSession, agentId: AgentId) => void;
	homeDir?: string;
	/** TaskCreated/TaskCompleted hook adapters (plan §9). */
	taskHooks?: (engine: Engine) => TaskHooks;
	/** Root launches that name no backend run in a Herdr pane while one is attached, when the pane can apply their definition. */
	paneDefault?: boolean;
}

interface RootBinding {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	sessionId: string;
	generation: number;
	ready: boolean;
	uiPromptOpen: number;
}

/** Engine-internal launches (Workflow agent() calls): extra denies and installers, never a model-visible tool call. */
export interface InternalSpawn {
	extraDenied: string[];
	workflow?: AgentMeta["workflow"];
	installers: import("@earendil-works/pi-coding-agent").ExtensionFactory[];
	/** Tools the installers register that must stay in the child's policy regardless of its definition's tool list. */
	extraTools?: string[];
	/** Ends the child at the next turn boundary when true, whatever its sibling tools decided (re-review RR05). */
	shouldEndTurn?: () => boolean;
}

interface ParentContext {
	branch: SessionEntry[];
	systemPrompt: string;
	tools: string[];
	sessionFile?: string;
	leafId?: string;
}

interface RunRecord {
	handle: RunHandle;
	agentId: AgentId;
	/** A foreground caller received the result directly; its notice is passive. */
	deliveredSynchronously: boolean;
	background: boolean;
}

/** Forks are on unless `PI_SUBAGENT_FORK` is 0, false, no or off. */
export function forkEnabledByEnv(env: Record<string, string | undefined>): boolean {
	return !/^(?:0|false|no|off)$/i.test(env.PI_SUBAGENT_FORK?.trim() ?? "");
}

export class Engine {
	readonly control: Control;
	private backend?: InProcessBackend;
	private root?: RootBinding;
	private generation = 0;
	private outbox?: Outbox;
	private readonly inboxes = new Map<AgentId, InboxStore>();
	private readonly runs = new Map<RunId, RunRecord>();
	private definitionCache?: { at: number; set: DefinitionSet };
	private readonly now: () => number;
	private sweepTimer?: ReturnType<typeof setInterval>;
	private readonly listeners = new Set<(event: EngineEvent) => void>();

	// Live conversation state, including resumes after session eviction; never serialize host callbacks.
	private readonly childRequests = new WeakMap<AgentMeta, ChildRequest>();
	private deps: EngineDeps;

	/**
	 * Rebind runtime-scoped dependencies after a reload handover: children created from now on must use the new runtime's
	 * policy (autonomy) and installers, not closures captured by the runtime that created this engine.
	 */
	rebindRuntime(deps: Pick<EngineDeps, "childInstaller"> & Partial<Pick<EngineDeps, "limits" | "taskHooks" | "paneDefault" | "agentDefaults" | "claudeModels" | "snapshotChildRequest" | "refuseLaunch">>): void {
		this.deps = { ...this.deps, ...deps };
		this.tasks = undefined;
	}

	constructor(deps: EngineDeps) {
		this.deps = deps;
		this.now = deps.now ?? Date.now;
		this.resetBound();
		const { maxConcurrent, maxDepth } = deps.limits ?? delegationLimits(deps.env);
		this.control = new Control({ maxConcurrent, maxDepth }, {
			persist: (meta) => this.persistMeta(meta),
			inboxOf: (agentId) => this.inbox(agentId),
			newRunId,
			now: this.now,
		});
	}

	// ---- Root lifecycle ----

	/** The root session this engine serves. It outlives individual bindings (a reload rebinds the same session). */
	sessionId?: string;
	private projectTrusted = false;
	private bound!: Promise<void>;
	private markBound!: () => void;

	private resetBound(): void {
		this.bound = new Promise((resolve) => { this.markBound = resolve; });
	}

	async bindRoot(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
		this.generation++;
		const sessionId = ctx.sessionManager.getSessionId();
		if (this.sessionId && this.sessionId !== sessionId) throw new Error("An engine serves one root session; create a new engine for another session.");
		const first = this.sessionId === undefined;
		this.sessionId = sessionId;
		this.projectTrusted = ctx.isProjectTrusted();
		this.root = { pi, ctx, sessionId, generation: this.generation, ready: false, uiPromptOpen: 0 };
		if (first) {
			mkdirSync(sessionDir(this.deps.agentDir, sessionId), { recursive: true });
			this.outbox = new Outbox(join(sessionDir(this.deps.agentDir, sessionId), "outbox.jsonl"));
			this.restorePersisted(sessionId);
			this.reconcileReceipts();
		}
		this.outbox!.recover();
		this.receiptCursor = 0;
		this.recoverMainInbox();
		this.backend ??= new InProcessBackend({
			modelRuntime: await this.deps.modelRuntime(), now: this.now, onSessionCreated: this.deps.onSessionCreated,
			onBudgetExhausted: (agentId) => this.preventContinuation(agentId, "budget"),
			onHostEnded: (agentId) => this.refuseQueuedInput(agentId, "The agent ended its work before it could use this message."),
		});
		this.sweepTimer ??= setInterval(() => void this.sweep(), 5000);
		this.sweepTimer.unref?.();
		this.root.ready = true;
		this.markBound();
		this.observeReceipts();
		void this.deliverRoot();
	}

	/** Reload handover (plan §17.11): keep children running; a new extension runtime adopts this engine and rebinds. */
	detachRoot(): void {
		this.root = undefined;
		this.resetBound();
	}

	/**
	 * Rebuild the registry from disk for a root session this process has not served yet (process restart, /resume).
	 * Runs recorded as running belonged to a process that no longer exists, so they are marked failed.
	 */
	private restorePersisted(sessionId: string): void {
		for (const meta of listMetas(sessionDir(this.deps.agentDir, sessionId))) {
			if (this.control.get(meta.agentId)) continue;
			// Finished pane runs keep only their receipt routing, so a replayed notice can still release its source (re-review RR06).
			if (meta.backend === "herdr") {
				for (const summary of meta.runs) {
					if (summary.status === "running") continue;
					try {
						this.paneRuns.restoreTerminal(meta, summary.runId);
						// A destination commitment whose metadata write failed is still durable in the outbox (RR06 follow-up).
						if (this.outbox?.acknowledgedRun(meta.agentId, summary.runId)) this.paneRuns.acknowledgeDestination(meta.agentId, summary.runId);
					} catch (receiptError) {
						this.reportDiagnostics(meta.agentId, [`Could not restore the receipt of pane run ${summary.runId}: ${(receiptError as Error).message}`]);
					}
				}
			}
			// A Herdr pane outlives this process: re-attach its still-running run instead of failing it (pre-push review #3).
			const paneRun = meta.backend === "herdr" && meta.herdr ? meta.runs.findLast((run) => run.status === "running") : undefined;
			if (paneRun) {
				const restored = this.control.restoreActive(meta, paneRun.runId);
				// A durable user stop whose cancellation never reached the pane is carried over and re-sent on attach.
				if (meta.stoppedByUser && restored.active) restored.active.cancelRequested = "user";
				try {
					this.paneRuns.restore(meta, paneRun.runId);
					// The pane accepted this input before the process ended; mark it delivered so completion does not run it again.
					const accepted = (paneRun as HerdrCapturedSummary).herdr?.envelopeIds ?? [];
					if (restored.active) restored.active.envelopeIds = accepted;
					// A reconciliation failure must not undo the reattachment: the live pane stays reachable for stops.
					if (accepted.length) try {
						const inbox = this.inbox(meta.agentId);
						for (const envelope of inbox.undelivered()) if (accepted.includes(envelope.id)) inbox.setState(envelope.id, "included", { runId: paneRun.runId });
					} catch (inboxError) {
						this.reportDiagnostics(meta.agentId, [`Could not mark the reattached pane's input delivered: ${(inboxError as Error).message}`]);
					}
					if (restored.active?.cancelRequested) this.cancelRun(meta.agentId, restored.active.cancelRequested);
					continue;
				} catch (restoreError) {
					this.control.rollbackSpawn(meta.agentId, paneRun.runId);
					this.reportDiagnostics(meta.agentId, [`Could not reattach the pane run: ${(restoreError as Error).message}`]);
				}
			}
			let changed = false;
			for (const run of meta.runs) {
				if (run.status !== "running") continue;
				Object.assign(run, { status: "failed", classification: "failed", endedAt: this.now(), resultText: run.resultText ?? "Interrupted: the session that ran this agent ended." });
				changed = true;
			}
			this.control.restore(meta);
			if (changed) this.persistMeta(meta);
		}
	}

	async shutdownRoot(reason: string): Promise<void> {
		const binding = this.root;
		this.root = undefined;
		this.resetBound();
		if (this.sweepTimer) clearInterval(this.sweepTimer);
		this.sweepTimer = undefined;
		void binding; // a detached engine (reload handover that was never adopted) still owns and must stop its children
		await Promise.race([this.workflowTasks?.stopAll(), new Promise((resolve) => setTimeout(resolve, 5000).unref?.())]);
		for (const conversation of this.control.conversations.values()) {
			if (!conversation.active) continue;
			for (const agentId of this.control.requestStop(conversation.meta.agentId, "session-end")) this.cancelRun(agentId, "session-end");
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.allSettled([
				...[...this.runs.values()].map((run) => run.handle.execution),
				// Teardown after settlement (stop hooks, worktree cleanup) is part of shutting down.
				...[...this.control.conversations.values()].flatMap((conversation) => conversation.exiting ? [conversation.exiting] : []),
				...this.idleCleanups,
			]),
			new Promise((resolve) => { timer = setTimeout(resolve, 5000); }),
		]);
		clearTimeout(timer);
		await this.backend?.disposeAll(reason === "reload" ? "reload" : "quit");
		this.paneRuns.dispose();
	}

	notePrompt(open: boolean): void {
		if (!this.root) return;
		this.root.uiPromptOpen = Math.max(0, this.root.uiPromptOpen + (open ? 1 : -1));
		if (!open) void this.deliverRoot();
	}

	/** Called after the root persists entries; acknowledges notices whose custom_message entry is now in history. */
	observeReceipts(): void {
		const root = this.root;
		if (!root || !this.outbox) return;
		// Only entries appended since the last check are scanned; the cursor resets on every root binding (reload, resume).
		const all = root.ctx.sessionManager.getEntries() as { type: string; customType?: string; details?: unknown }[];
		if (this.receiptCursor > all.length) this.receiptCursor = 0;
		const entries = all.slice(this.receiptCursor);
		this.receiptCursor = all.length;
		const keys = this.outbox.observePersisted(entries);
		if (keys.length > 0) this.ackNotices(keys);
		this.observeMainReceipts(entries);
	}

	private receiptCursor = 0;

	subscribe(listener: (event: EngineEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	// ---- Definitions ----

	async definitions(): Promise<DefinitionSet> {
		const cached = this.definitionCache;
		if (cached && this.now() - cached.at < 2000) return cached.set;
		const ctx = this.requireRoot().ctx;
		const set = await discoverDefinitions({
			cwd: ctx.cwd, agentDir: this.deps.agentDir, projectTrusted: ctx.isProjectTrusted(),
			forkEnabled: this.forkEnabled(), claudeCode: this.paneRuns.available(), flagJson: this.deps.env.PI_AGENTS_JSON, policyDir: this.deps.env.PI_AGENTS_POLICY_DIR,
			homeDir: this.deps.homeDir,
		});
		this.definitionCache = { at: this.now(), set };
		return set;
	}

	forkEnabled(): boolean {
		return forkEnabledByEnv(this.deps.env);
	}

	// ---- Agent ----

	/**
	 * Why a foreground caller's tool call was aborted. Only the user interrupting it is a user stop, which ends the child for good;
	 * a session end or a stop of the calling agent cancels the child the same way it cancelled the caller.
	 */
	private callerAbortSource(caller: Caller, invocation: { internal?: InternalSpawn }): KilledBy {
		if (invocation.internal) return "parent";
		if (!this.root) return "session-end";
		const callerStop = caller.agentId ? this.control.get(caller.agentId)?.active?.cancelRequested : undefined;
		// A subagent caller is only ever user-stopped through a recorded stop; any other abort (say, it ended with needs_answer) is not the user.
		if (!callerStop) return caller.agentId ? "parent" : "user";
		return callerStop === "user" || callerStop === "session-end" ? callerStop : "parent";
	}

	/** Whether `spawn` asks `refuseLaunch`. An engine that a /reload adopts from an older version does not have this. */
	judgesLaunches?: boolean = true;

	get inPaneChild(): boolean {
		return this.paneRuns.available() && !this.paneRuns.defaultsHere();
	}

	async spawn(params: AgentParams, caller: Caller, invocation: { toolCallId: string; signal?: AbortSignal; ctx: ExtensionContext; origin?: "user" | "model"; internal?: InternalSpawn }): Promise<ToolText> {
		const root = this.requireRoot();
		const owner = caller.agentId ? this.control.get(caller.agentId) : undefined;
		const inherited = caller.agentId ? owner && this.childRequests.get(owner.meta) : this.deps.snapshotChildRequest?.();
		const skillRequest = params.subagent_type?.trim().startsWith("skill:") ?? false;
		if (!params.description?.trim() || (!params.prompt?.trim() && !skillRequest)) return error("Agent needs a description and a prompt.");
		const set = await this.definitions();
		const requestedType = params.subagent_type?.trim() || "general-purpose";
		// Skill-scoped children are fresh agents built from a context:fork skill, not conversation forks (plan §16.9).
		const skill = requestedType.startsWith("skill:") ? this.skillDefinition(set, requestedType.slice("skill:".length), invocation.origin ?? "model") : undefined;
		if (skill && "error" in skill) return error(skill.error);
		const selected = skill ? { definition: skill.definition } : selectDefinition(set, requestedType);
		if (!selected.definition) return error(("error" in selected && selected.error) || `Unknown agent type "${requestedType}".`);
		const refused = invocation.internal || invocation.origin === "user" ? undefined
			: this.deps.refuseLaunch?.({ agentType: canonicalAgentType(selected.definition.agentType), machine: params.machine?.trim() || undefined });
		if (refused) return error(refused);
		const helper = !invocation.internal && !skill && selected.definition.builtIn !== "fork" && !isReviewer(selected.definition.agentType);
		const env = this.deps.env;
		const managed = helper && Boolean(env.FURYBOT_SEAT || env.FURYBOT_HELPER_MODEL || env.FURYBOT_HELPER_EFFORT);
		// FuryBot owns the default, not a second per-role preference. Apply it as a
		// request so an unavailable model fails instead of resolving to a relative.
		if (managed && !params.model?.trim()) {
			const model = env.FURYBOT_HELPER_MODEL;
			const effort = env.FURYBOT_HELPER_EFFORT;
			if (model !== undefined || effort !== undefined) {
				if (!model || !/^(?:claude-[\w.-]+|[^/\s]+\/\S+)$/.test(model) || !effort || !["low", "medium", "high", "xhigh", "max"].includes(effort)) return error("Invalid FuryBot helper model or effort.");
				const runtime = model.startsWith("claude-") ? "claude-code" : "pi";
				if (runtime === "claude-code" && (params.backend === "in-process" || caller.agentId || this.inPaneChild || params.isolation === "worktree"
					|| selected.definition.isolation === "worktree" || selected.definition.maxTurns || paneUnenforceable(selected.definition))) {
					return error(`Models selects ${model}, which requires a Claude Code pane. This helper requires in-process Pi.`);
				}
				if (params.runtime && params.runtime !== runtime) return error(`Models selects ${model}; omit runtime or specify a task model.`);
				params = { ...params, model, effort: params.effort ?? effort, runtime };
			}
		}
		const defaults = managed ? undefined : this.deps.agentDefaults?.[selected.definition.agentType];
		const definition = {
			...selected.definition,
			...(managed ? { model: "inherit", effort: undefined } : {}),
			...(defaults?.model !== undefined ? { model: defaults.model } : {}),
			...(defaults?.effort !== undefined ? { effort: defaults.effort } : {}),
			...(invocation.internal ? { disallowedTools: [...selected.definition.disallowedTools, ...invocation.internal.extraDenied] } : {}),
		};
		// A remote Pi cannot infer the local starter's model. External runtimes
		// likewise need the effort explicitly, unlike local Pi sessions.
		if (helper && params.machine?.trim() && !params.model && params.runtime !== "claude-code" && (!definition.model || definition.model === "inherit") && invocation.ctx.model) {
			params = { ...params, model: `${invocation.ctx.model.provider}/${invocation.ctx.model.id}` };
		}
		if (params.backend === "in-process" && (params.runtime ?? definition.runtime) === "claude-code") {
			return error(`Claude Code runs only in a Herdr pane${definition.runtime ? `; use review for an in-process ${definition.agentType}` : ""}.`);
		}
		if (definition.runtime && params.runtime === undefined) {
			if (invocation.internal) return error(`${definition.agentType} runs in a Claude Code pane, and workflow agents run in-process; use review.`);
			params = { ...params, runtime: definition.runtime };
		}
		const claudeModels = this.deps.claudeModels ?? DEFAULT_CLAUDE_MODELS;
		// A Claude model that Pi cannot run means Claude Code: route a top-level pane launch there instead of refusing it.
		const requestedModel = params.model?.trim() || definition.model?.trim();
		if (requestedModel && isClaude(requestedModel) && params.runtime === undefined && !params.machine?.trim() && params.backend !== "in-process"
			&& (managed || !env.PI_SUBAGENT_MODEL_FORCE?.trim()) && definition.builtIn !== "fork" && !caller.agentId && !invocation.internal && !skill
			&& params.isolation !== "worktree" && definition.isolation !== "worktree" && !definition.maxTurns && !paneUnenforceable(definition)
			&& this.paneRuns.available() && this.paneRuns.defaultsHere()) {
			const native = allowedModel(requestedModel, claudeModels, true).model;
			if (native && !invocation.ctx.modelRegistry.getAvailable().some((model) => bare(model.id) === native)) params = { ...params, runtime: "claude-code" };
		}
		// Only the model that wins precedence is checked and alias-normalized. Remote and Claude Code panes take no local
		// environment overrides; Claude Code runs the first allowed model unless one is named, never its own default.
		let modelEnv: EngineDeps["env"] = managed ? {} : env;
		if (definition.builtIn !== "fork") {
			const claudeCode = params.runtime === "claude-code";
			const remote = claudeCode || Boolean(params.machine?.trim());
			const slots = [
				...(remote ? [] : [["force", modelEnv.PI_SUBAGENT_MODEL_FORCE] as const]),
				["invocation", params.model] as const, ["definition", definition.model] as const,
				...(remote ? [] : [["env", modelEnv.PI_SUBAGENT_MODEL] as const]),
			];
			const winner = slots.find(([, value]) => value?.trim());
			const checked = allowedModel(winner?.[1], claudeModels, claudeCode);
			if (checked.error) return error(checked.error);
			if (winner?.[0] === "force") modelEnv = { ...modelEnv, PI_SUBAGENT_MODEL_FORCE: checked.model };
			if (winner?.[0] === "env") modelEnv = { ...modelEnv, PI_SUBAGENT_MODEL: checked.model };
			if (winner?.[0] === "invocation") params = { ...params, model: checked.model };
			if (winner?.[0] === "definition") definition.model = checked.model;
			if (claudeCode && (!winner || checked.model?.toLowerCase() === "inherit")) {
				if (!claudeModels[0]) return error("claudeModels is empty, so no Claude model is allowed for Claude Code.");
				// A prefix-only entry would omit --model, and Claude Code would run its own unlisted default.
				if (!bare(claudeModels[0])) return error(`claudeModels entry ${claudeModels[0]} names no model.`);
				params = { ...params, model: bare(claudeModels[0]) };
			}
		}
		if (skill) params = { ...params, prompt: [skill.skill.content, params.prompt ?? ""].filter((part) => part.trim()).join("\n\n") };
		if (!params.prompt?.trim()) return error("Agent needs a prompt.");
		if (caller.allowedAgentTypes && !caller.allowedAgentTypes.some((type) => canonicalAgentType(type) === canonicalAgentType(definition.agentType))) {
			return error(`This agent may only launch: ${caller.allowedAgentTypes.join(", ")}.`);
		}
		// The caller's current definition can only narrow the subtypes it launched with (re-review RR02).
		if (caller.agentId) {
			const decision = await this.currentCapability(caller.agentId, "Agent");
			if (decision && "error" in decision) return error(decision.error);
			if (decision && !decision.surface.active.includes("Agent")) return error(`The current definition of "${decision.agentType}" no longer allows Agent.`);
			const current = decision?.surface.allowedAgentTypes;
			if (current && !current.some((type) => canonicalAgentType(type) === canonicalAgentType(definition.agentType))) return error(`This agent may only launch: ${current.join(", ") || "no agent types"}.`);
		}
		const isFork = definition.builtIn === "fork";
		if (isFork && caller.isFork) return error("A fork cannot start another fork.");
		if (params.isolation && params.isolation !== "worktree") return error(`Isolation "${params.isolation}" is not supported. Use "worktree" or omit it.`);
		const isolate = params.isolation === "worktree" || definition.isolation === "worktree";
		// A fork inherits the caller's own conversation: the root's, or the calling agent's (plan §2.2).
		const parent = isFork ? this.parentContext(caller, invocation.ctx) : undefined;
		if (isFork && !parent) return error("The calling conversation is not available to fork.");
		const explicitPane = params.backend === "pane" || Boolean(params.machine?.trim()) || params.runtime === "claude-code";
		const inPaneChild = this.inPaneChild;
		if (explicitPane && (caller.agentId || inPaneChild)) return error("Nested agents run in-process; omit backend/machine/runtime.");
		if (explicitPane && !this.paneRuns.available()) return error("Herdr panes are only available when running inside Herdr.");
		if (explicitPane && (isFork || isolate || invocation.internal || skill)) return error("Forks, worktree isolation, workflow agents and skill agents run in-process; omit backend/machine/runtime.");
		const unenforceable = paneUnenforceable(definition);
		if (explicitPane && unenforceable) return error(`A Herdr pane cannot apply ${definition.agentType}'s ${unenforceable}; omit backend/machine/runtime.`);
		const name = params.name?.trim();
		if (name && !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) return error("Agent names use letters, digits, underscores and hyphens, starting with a letter.");
		if (name === "main") return error(`"main" is reserved for the main conversation.`);
		const background = definition.background === true || params.run_in_background !== false;

		const parentModel = invocation.ctx.model;
		if (!parentModel) return error("No model is selected for this session.");
		const available = invocation.ctx.modelRegistry.getAvailable();
		const modelChoice = resolveModel({
			invocation: params.model, definition: definition.model, env: modelEnv, isFork,
			parent: liteModel(parentModel), available: available.map(liteModel),
		});
		// A machine's Pi or Claude Code resolves its own model; locally, an explicit request runs that model or nothing.
		if (!(params.machine?.trim() || params.runtime === "claude-code")) {
			if (modelChoice.note && (modelChoice.source === "invocation" || modelChoice.source === "force")) {
				const asked = modelChoice.requested ?? "";
				const claude = /claude|opus|sonnet|haiku|fable/i.test(asked);
				const hint = !claude ? "" : set.active.has("adversarial-reviewer") ? " For a Claude review, use adversarial-reviewer." : " Claude Code reviews run in Herdr panes; outside Herdr, none is available.";
				return error(`Model ${asked} is not available here. Available: ${available.map((item) => `${item.provider}/${item.id}`).filter((id) => allowedListing(id, claudeModels)).join(", ") || "none"}.${hint}`);
			}
			// The session's own model is the user's choice; any other Claude model must be on the allowlist.
			const resolved = `${modelChoice.model.provider}/${modelChoice.model.id}`;
			if (resolved !== `${parentModel.provider}/${parentModel.id}` && !allowedListing(resolved, claudeModels)) {
				return error(notAllowed(resolved, claudeModels));
			}
		}
		const model = invocation.ctx.modelRegistry.find(modelChoice.model.provider, modelChoice.model.id) ?? parentModel;
		const parentThinking = (caller.agentId ? this.backend?.session(caller.agentId)?.thinkingLevel : undefined) ?? root.pi.getThinkingLevel();
		const externalReview = definition.agentType === "review" && (params.machine?.trim() || params.runtime === "claude-code");
		const externalHelper = helper && (params.machine?.trim() || params.runtime === "claude-code");
		const effortChoice = resolveEffort({
			invocation: params.effort, definition: definition.effort,
			roleDefault: roleDefaultEffort(definition.agentType),
			parent: helper && params.runtime === "claude-code" ? claudeEffort(parentThinking) : parentThinking,
			env: externalReview || externalHelper ? {} : modelEnv, isFork,
		});
		if (externalHelper) params = { ...params, effort: effortChoice.effort };
		const inheritsModel = !modelChoice.requested || modelChoice.requested.toLowerCase() === "inherit";
		const inheritsEffort = effortChoice.source === "parent" || effortChoice.source === "role";
		const request = isFork || (inheritsModel && inheritsEffort) ? inherited : undefined;
		const pane = explicitPane || (!request && params.backend === undefined && this.deps.paneDefault === true && !caller.agentId
			&& !isFork && !unenforceable && !isolate && !invocation.internal && !skill && this.paneRuns.defaultsHere());

		const agentId = newAgentId();
		const files = agentFiles(this.deps.agentDir, root.sessionId, agentId);
		const meta: AgentMeta = {
			agentId, agentType: definition.agentType, description: params.description.trim(), rootSessionId: root.sessionId,
			spawnDepth: (inPaneChild && !caller.agentId ? 1 : caller.depth) + 1, cwd: invocation.ctx.cwd, sessionFile: files.sessionFile, taskListId: this.taskListId(),
			backend: "in-process", definition, stopGeneration: 0, runs: [], toolUseId: invocation.toolCallId,
			model: { requested: params.model, effective: `${model.provider}/${model.id}` },
			effort: { requested: params.effort, effective: effortChoice.effort ?? parentThinking },
		};
		if (name) meta.name = name;
		if (caller.agentId) { meta.parentAgentId = caller.agentId; meta.ownerAgentId = caller.agentId; }
		if (definition.builtIn) meta.isBuiltIn = true;
		if (isFork) meta.isFork = true;
		if (invocation.internal?.workflow) meta.workflow = invocation.internal.workflow;
		if (skill) meta.skill = { name: skill.skill.name, path: skill.skill.path, scope: skill.skill.allowedTools ?? [] };
		if (pane) meta.backend = "herdr";
		// The local resolution says nothing about a machine's Pi or Claude Code, which run the named model or their own default.
		if (pane && (params.machine?.trim() || params.runtime === "claude-code")) {
			const requestedModel = params.model ?? (definition.model === "inherit" ? undefined : definition.model);
			if (requestedModel) meta.model = { requested: requestedModel, effective: requestedModel };
			else delete meta.model;
		}
		const reserved = this.control.reserveSpawn({ meta, background, uncapped: Boolean(invocation.internal) });
		if ("error" in reserved) return error(reserved.error);
		if (pane) return this.spawnHerdr(meta, reserved.runId, params, definition, background, invocation);
		if (request) this.childRequests.set(meta, request);

		let handle: RunHandle;
		// An abort while the child session initializes is recorded on the reservation and forwarded once a handle exists.
		const earlyAbort = () => { const source = this.callerAbortSource(caller, invocation); for (const id of this.control.requestStop(agentId, source)) this.cancelRun(id, source); };
		try {
			const notes: string[] = [];
			if (isolate) {
				const worktree = await createWorktree({ cwd: invocation.ctx.cwd, stateRoot: join(this.deps.agentDir, "subagents"), agentId });
				meta.worktree = { path: worktree.path, branch: worktree.branch, baseCommit: worktree.baseCommit };
				meta.originCwd = invocation.ctx.cwd;
				meta.cwd = worktree.path;
				const note = translationNote(invocation.ctx.cwd, worktree.path);
				if (note) notes.push(note);
				this.persistMeta(meta);
			}
			const thinking = (effortChoice.effort ?? parentThinking) as ThinkingLevel;
			let prompt: string;
			if (parent) {
				const built = buildForkEntries({
					branch: parent.branch, spawningToolCallId: invocation.toolCallId, directive: FORK_DIRECTIVE(params.prompt),
					childSessionId: agentId, cwd: meta.cwd, parentSessionFile: parent.sessionFile, now: () => new Date(this.now()).toISOString(),
				});
				// The directive is delivered as the run's prompt, not as a stored entry.
				built.entries.pop();
				writeForkSession(meta.sessionFile, built);
				meta.forkParent = { sessionFile: parent.sessionFile ?? "", leafId: parent.leafId ?? "" };
				prompt = [FORK_DIRECTIVE(params.prompt), ...notes].join("\n\n");
			} else {
				const skills = definition.skills.length > 0 ? preloadSkills(definition.skills, loadSkills({ agentDir: this.deps.agentDir, cwd: meta.cwd, projectTrusted: this.projectTrusted })) : [];
				const start = await runStartHooks(this.hookEnvironment(), meta);
				prompt = [taskMessage({ prompt: params.prompt, preloadedSkills: skills }), ...notes, ...start.contextMessages.map((text) => `Additional context from a start hook:\n${text}`)].join("\n\n");
			}
			const sessionSpec = this.sessionSpec(meta, definition, model, thinking, background, parent, invocation.internal?.extraTools);
			if (invocation.internal) {
				sessionSpec.installers.push(...invocation.internal.installers);
				sessionSpec.shouldEndTurn = invocation.internal.shouldEndTurn;
			}
			// A stop that arrived during setup (start hooks, worktree) must not be lost before a handle exists.
			const pendingStop = this.control.get(agentId)?.active?.cancelRequested;
			if (pendingStop || invocation.signal?.aborted) {
				this.settle(agentId, reserved.runId, killedOutcome(pendingStop ?? this.callerAbortSource(caller, invocation)));
				return error("The agent was stopped before it started.");
			}
			handle = this.launch(meta.agentId, reserved.runId, sessionSpec, prompt, background, definition.maxTurns);
			if (!background) invocation.signal?.addEventListener("abort", earlyAbort, { once: true });
			this.forwardPendingStop(agentId, reserved.runId, handle);
			await handle.started;
			if (!background) invocation.signal?.removeEventListener("abort", earlyAbort);
			this.forwardPendingStop(agentId, reserved.runId, handle);
		} catch (launchError) {
			this.control.rollbackSpawn(agentId, reserved.runId);
			if (meta.worktree) await cleanupWorktree({ ...meta.worktree, repoRoot: meta.originCwd ?? invocation.ctx.cwd }).catch(() => undefined);
			return error(`Could not start the agent: ${(launchError as Error).message}`);
		}
		this.emit({ type: "spawned", agentId, runId: reserved.runId, meta, effortLabel: request?.effortLabel });
		if (background) {
			return { text: launchResultText({ agentId, name, description: meta.description, background: true }), details: { agentId, runId: reserved.runId, status: "running", background: true } };
		}
		// Foreground: the caller waits; its abort cancels the child.
		const record = this.runs.get(reserved.runId)!;
		const onAbort = () => { const source = this.callerAbortSource(caller, invocation); for (const id of this.control.requestStop(agentId, source)) this.cancelRun(id, source); };
		invocation.signal?.addEventListener("abort", onAbort, { once: true });
		if (invocation.signal?.aborted) onAbort();
		try {
			const handoff = this.autoBackgroundMs(invocation.ctx, invocation.toolCallId);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const raced = await Promise.race([
				handle.execution.then((outcome) => ({ kind: "done" as const, outcome })),
				...(handoff ? [new Promise<{ kind: "background" }>((resolve) => { timer = setTimeout(() => resolve({ kind: "background" }), handoff); })] : []),
			]);
			clearTimeout(timer);
			// Recheck after winning the race: a run that finished on the timer tick returns its real result (plan §4.2, L7).
			if (raced.kind === "background" && this.control.get(agentId)?.active?.runId === reserved.runId && this.control.setBackground(agentId, reserved.runId)) {
				record.deliveredSynchronously = false;
				record.background = true;
				invocation.signal?.removeEventListener("abort", onAbort);
				return { text: launchResultText({ agentId, name, description: meta.description, background: true }), details: { agentId, runId: reserved.runId, status: "running", background: true, autoBackgrounded: true } };
			}
			let outcome = raced.kind === "done" ? raced.outcome : await handle.execution;
			void record;
			// A foreground caller waits for the conversation's report, not one run: an agent parked on its own children (or
			// continuing with late messages) reports when it is finally done (review R07). Billing still sums every run.
			const settledRuns = [outcome];
			outcome = await this.awaitConversationReport(agentId, outcome, (extra) => settledRuns.push(extra));
			if (settledRuns.length > 1) outcome = { ...outcome, usage: { ...outcome.usage, billable: sumUsage(settledRuns.map((run) => run.usage.billable)) } };
			const result = truncateResult(outcome.resultText);
			const failed = outcome.status !== "completed" && outcome.status !== "needs-answer" && !(outcome as { foregroundRecovered?: boolean }).foregroundRecovered;
			const body = [result.text || "(The agent returned no text.)", outcome.note ? `\n[${outcome.note}]` : ""].join("");
			return {
				text: `${body}\n\n${outcome.status === "needs-answer" ? "Agent needs answer. Reply with SendMessage to this agent to resume the same child with your answer.\n" : ""}agentId: ${agentId} (use SendMessage to continue this agent)`, isError: failed && outcome.status !== "killed" ? true : undefined,
				details: { agentId, runId: reserved.runId, status: outcome.status, classification: outcome.classification, usage: outcome.usage, background: false, resultText: result.text, error: outcome.error },
				usage: piUsage(outcome.usage.billable),
			};
		} finally {
			invocation.signal?.removeEventListener("abort", onAbort);
		}
	}

	// ---- SendMessage ----

	async sendMessage(params: { to: string; message: string; summary?: string; queue?: boolean }, caller: Caller, toolCallId: string): Promise<SendReceipt> {
		const to = params.to?.trim() ?? "";
		const text = params.message ?? "";
		if (!to || /[\r\n]/.test(to) || to.length > 128) return { success: false, message: "`to` must be a single agent name or id." };
		if (to === "*") return { success: false, message: "Broadcast is not supported. Send to one agent." };
		if (!text.trim()) return { success: false, message: "The message is empty." };
		if (looksLikeProtocolFrame(text)) return { success: false, message: "Structured protocol messages are not supported. Send plain text." };
		const callerConversation = caller.agentId ? this.control.get(caller.agentId) : undefined;
		if (callerConversation?.active?.cancelRequested || callerConversation?.meta.stoppedByUser) return { success: false, message: "You are being stopped; messages cannot be sent." };
		const summary = params.summary?.trim().slice(0, 200) || undefined;
		if (to === "main") {
			if (params.queue) return { success: false, message: "Only agents have a task queue; send to main without queue." };
			if (!caller.agentId) {
				// In a pane child this conversation is the root, and "main" means the agent that launched the pane.
				const sent = await this.paneRuns.messageParent(toolCallId, text);
				if (!sent) return { success: false, message: "You are the main conversation; there is no one to send to as main." };
				return { success: sent.ok, message: sent.message, ...(sent.ok ? { delivery: "main" as const } : {}) };
			}
			// Durable, deduplicated acceptance; delivery goes through the guarded root drain like notices (review R08).
			const accepted = this.mainInbox().accept({ acceptanceKey: `main:${caller.agentId}:${toolCallId}`, from: caller.agentId, to: "main", text, summary });
			if ("conflict" in accepted) return { success: false, message: "This tool call was already used for a different message." };
			if (!accepted.duplicate) this.emit({ type: "root-message", agentId: caller.agentId, runId: callerConversation?.active?.runId });
			void this.deliverRoot();
			return { success: true, delivery: "main", envelopeId: accepted.envelope.id, message: accepted.duplicate ? "Already queued for the main conversation." : "Queued for the main conversation." };
		}
		const resolved = this.control.resolveTarget(caller.agentId ?? "main", to);
		if ("error" in resolved) return { success: false, message: resolved.error };
		const agentId = resolved.agentId;
		if (agentId === caller.agentId) return { success: false, message: "An agent cannot message itself." };
		const accepted = this.inbox(agentId).accept({ acceptanceKey: `send:${toolCallId}`, from: caller.agentId ?? "main", to: agentId, text, summary, ...(params.queue ? { queued: true } : {}) });
		if ("conflict" in accepted) return { success: false, message: "This tool call was already used for a different message." };
		const envelope = accepted.envelope;
		if (accepted.duplicate && envelope.state !== "pending") return { success: true, delivery: "queued", envelopeId: envelope.id, agentId, message: "Already accepted." };
		return this.dispatchEnvelope(agentId, envelope);
	}

	/** List, replace or withdraw the caller's queued tasks for one agent while they have not started. */
	editQueue(params: { to: string; action: string; id?: string; message?: string; summary?: string }, caller: Caller): ToolText {
		const resolved = this.control.resolveTarget(caller.agentId ?? "main", params.to?.trim() ?? "");
		if ("error" in resolved) return error(resolved.error);
		const agentId = resolved.agentId;
		const inbox = this.inbox(agentId);
		const from = caller.agentId ?? "main";
		const started = new Set(this.control.get(agentId)?.active?.envelopeIds ?? []);
		const queue = inbox.undelivered().filter((envelope) => envelope.queued && envelope.from === from);
		if (params.action === "list") {
			if (queue.length === 0) return { text: `No queued tasks from you for ${agentId}.` };
			return { text: queue.map((envelope, index) => `${index + 1}. ${envelope.id}${envelope.state !== "pending" || started.has(envelope.id) ? " (started)" : ""}: ${envelope.summary ?? envelope.text.slice(0, 120)}`).join("\n"), details: { agentId, queue: queue.map((envelope) => envelope.id) } };
		}
		const envelope = queue.find((candidate) => candidate.id === params.id?.trim());
		if (!envelope) return error(`No queued task ${JSON.stringify(params.id ?? "")} from you for ${agentId}. List the queue first.`);
		if (envelope.state !== "pending" || started.has(envelope.id)) return error("That task has already started; send a SendMessage steer instead.");
		if (params.action === "withdraw") {
			inbox.setState(envelope.id, "refused", { refusedReason: "Withdrawn by the sender." });
			return { text: `Withdrew ${envelope.id}.` };
		}
		if (params.action !== "replace") return error("`action` must be list, replace or withdraw.");
		const text = params.message ?? "";
		if (!text.trim()) return error("The replacement message is empty.");
		if (looksLikeProtocolFrame(text)) return error("Structured protocol messages are not supported. Send plain text.");
		inbox.revise(envelope.id, text, params.summary?.trim().slice(0, 200) || undefined);
		return { text: `Replaced ${envelope.id}.` };
	}

	// ---- TaskStop ----

	async stop(target: string, caller: Caller, source: KilledBy = "parent"): Promise<ToolText> {
		const id = target?.trim();
		if (!id) return error("Give the agent id to stop.");
		if (!caller.agentId && this.workflowTasks?.has(id)) return this.workflowTasks.stop(id)!;
		const resolved = this.control.resolveTarget(caller.agentId ?? "main", id);
		if ("error" in resolved) return error(resolved.error);
		const conversation = this.control.get(resolved.agentId)!;
		// Authorization matches the original: the main conversation may stop any agent; an agent may stop only its own record.
		if (caller.agentId && caller.agentId !== conversation.meta.agentId) return error("Only the main conversation can stop other agents.");
		if (!conversation.active) {
			if (conversation.exiting) {
				const record = [...this.runs.values()].find((run) => run.agentId === resolved.agentId);
				record?.handle.cancel(source);
				return { text: `Re-sent the stop signal to ${resolved.agentId}; it is still shutting down.` };
			}
			return error(`Agent ${resolved.agentId} is not running.${this.heldQueueNote(resolved.agentId)}`);
		}
		const affected = [...this.control.descendants(resolved.agentId), resolved.agentId];
		const parked = source === "user" ? affected.filter((id) => this.control.get(id)?.disposition === "parked") : [];
		const cancelled = this.control.requestStop(resolved.agentId, source);
		if (source === "user") for (const id of affected) this.dropQueue(id);
		for (const id of parked) this.releaseIdleWorktree(id);
		for (const agentId of cancelled) this.cancelRun(agentId, agentId === resolved.agentId ? source : source === "user" ? "user" : "parent");
		this.resendFailedStops(resolved.agentId, cancelled);
		return { text: `Stopping ${resolved.agentId}${cancelled.length > 1 ? ` and ${cancelled.length - 1} of its subagents` : ""}.${source === "user" ? "" : this.heldQueueNote(resolved.agentId)}`, details: { agentId: resolved.agentId, stopped: cancelled } };
	}

	/** Compatibility read of a run's outcome (get_subagent_result). Earlier runs stay readable from their persisted summaries. */
	async readResult(target: string, caller: Caller, options: { runId?: string; wait?: boolean; signal?: AbortSignal }): Promise<ToolText> {
		const resolved = this.control.resolveTarget(caller.agentId ?? "main", target?.trim() ?? "");
		if ("error" in resolved) return error(resolved.error);
		const conversation = this.control.get(resolved.agentId)!;
		const runs = conversation.meta.runs;
		const run = options.runId ? runs.find((candidate) => candidate.runId === options.runId) : runs.at(-1);
		if (!run) return error(options.runId ? `No run ${options.runId} for ${resolved.agentId}.` : `Agent ${resolved.agentId} has no runs.`);
		if (run.status === "running" && options.wait) {
			const record = this.runs.get(run.runId);
			if (record) {
				await Promise.race([
					record.handle.execution.catch(() => undefined),
					new Promise((resolve) => options.signal?.addEventListener("abort", resolve, { once: true })),
				]);
			}
		}
		const status = run.status === "running" ? "running" : `${run.status}${run.classification ? ` (${run.classification})` : ""}`;
		const body = run.status === "running" ? "Still running; you will be notified when it finishes." : run.resultText || "(No report text.)";
		return { text: `Agent ${resolved.agentId}, run ${run.runId}: ${status}\n\n${body}`, details: { agentId: resolved.agentId, runId: run.runId, status: run.status } };
	}

	private tasks?: TaskStore;

	/** The shared task list for this root session; children reach the same list (plan §10, M4). */
	taskStore(): TaskStore {
		if (!this.sessionId) throw new Error("The subagent engine is not bound to a session.");
		this.tasks ??= new TaskStore({ root: join(this.deps.agentDir, "tasks"), listId: this.taskListId(), hooks: this.deps.taskHooks?.(this), now: this.now });
		return this.tasks;
	}

	// ---- Workflow (plan §18) ----

	private workflowTasks?: WorkflowTasks;
	private outputTokens = 0;

	private workflowsEnabled(): boolean { return this.deps.limits?.workflowsEnabled ?? this.deps.env.PI_SUBAGENT_WORKFLOW !== "0"; }

	workflows(): WorkflowTasks {
		if (!this.workflowsEnabled()) throw new Error("Workflows are disabled for this session.");
		this.workflowTasks ??= new WorkflowTasks({ engine: this, agentDir: this.deps.agentDir, env: this.deps.env });
		return this.workflowTasks;
	}

	/** Authoritative workflow state for UI hydration, without creating a workflow manager. */
	workflowSnapshots(): WorkflowSnapshot[] {
		return this.workflowTasks?.snapshots() ?? [];
	}

	/** The session output-token ledger read by a workflow's budget.spent() (root turns plus every child run). */
	sessionOutputTokens(): number {
		return this.outputTokens;
	}

	noteRootOutputTokens(tokens: number): void {
		if (Number.isFinite(tokens) && tokens > 0) this.outputTokens += tokens;
	}

	emitWorkflowProgress(taskId: string, runId: string, event: WorkflowProgress): void {
		this.emit({ type: "workflow-progress", taskId, runId, event });
	}

	/** A finished workflow reports to the root through the same durable outbox as agents (run-aware notice identity). */
	recordWorkflowCompletion(input: { taskId: string; runId: string; name: string; status: "running" | "completed" | "failed" | "killed"; result: WorkflowRunResult; journalFile: string }): void {
		this.emit({ type: "workflow-settled", taskId: input.taskId, runId: input.runId, status: input.status });
		const outbox = this.outbox;
		const sessionId = this.sessionId;
		if (!outbox || !sessionId) return;
		const summary = JSON.stringify({ result: input.result.result, agentCount: input.result.agentCount, failures: input.result.failures, logs: input.result.logs.slice(-20), error: input.result.error, durationMs: Math.round(input.result.durationMs) }, null, 2);
		const report = truncateResult(summary, 12_000);
		const status = input.status === "killed" ? "killed" : input.status === "failed" ? "failed" : "completed";
		outbox.create({
			rootSessionId: sessionId, agentId: input.taskId, runId: input.runId, kind: status === "killed" ? "stopped" : status === "failed" ? "terminal_failure" : "terminal_result",
			destination: "root", passive: false,
			payload: {
				agentId: input.taskId, description: input.name, status, resultText: report.text,
				resultTruncated: report.truncated, transcriptPath: input.journalFile, resumable: true, failure: input.result.error,
				workflow: { name: input.name, runId: input.runId, taskId: input.taskId, agentCount: input.result.agentCount, failures: input.result.failures.length },
			},
		});
		this.emit({ type: "root-message", agentId: input.taskId, runId: input.runId });
		void this.deliverRoot();
	}

	/** Forward a stop that was requested before this run had a handle (setup, session creation, pane spawn). */
	private forwardPendingStop(agentId: AgentId, runId: RunId, handle: RunHandle): void {
		const active = this.control.get(agentId)?.active;
		if (active?.runId === runId && active.cancelRequested) {
			this.runAborts.get(runId)?.abort();
			handle.cancel(active.cancelRequested);
		}
	}

	/** Resolves once a conversation's post-settlement teardown (stop hooks, worktree cleanup) has finished. */
	async teardown(agentId: AgentId): Promise<void> {
		await this.control.get(agentId)?.exiting;
	}

	/** Read-only view of every known agent for UI projections; never exposes the mutable registry (review arch #5). */
	agentSnapshots(): AgentSnapshot[] {
		return [...this.control.conversations.values()].map((conversation) => {
			const meta = conversation.meta;
			const run = meta.runs.at(-1);
			const snapshot: AgentSnapshot = {
				agentId: meta.agentId, agentType: meta.agentType, description: meta.description, backend: meta.backend,
				disposition: conversation.disposition, running: Boolean(conversation.active), runId: conversation.active?.runId ?? run?.runId,
				status: run?.status, startedAt: conversation.active?.startedAt ?? run?.startedAt, endedAt: run?.endedAt,
				model: meta.model?.effective ?? meta.selectedModel, effort: this.childRequests.get(meta)?.effortLabel ?? meta.effort?.effective, depth: meta.spawnDepth,
			};
			if (meta.name) snapshot.name = meta.name;
			if (meta.ownerAgentId) snapshot.ownerAgentId = meta.ownerAgentId;
			if (meta.workflow) snapshot.workflow = { ...meta.workflow };
			if (run?.usage) snapshot.usage = structuredClone(run.usage);
			return snapshot;
		});
	}

	private readonly extensionSlots = new Map<string, Set<string>>();
	private readonly cancelFailed = new Set<RunId>();

	/** Live-launch accounting for one declared extension id, shared across registrations and reload adoption. */
	extensionAccounting(extensionId: string): Set<string> {
		let slots = this.extensionSlots.get(extensionId);
		if (!slots) { slots = new Set(); this.extensionSlots.set(extensionId, slots); }
		return slots;
	}

	/** User-source stop of a whole workflow (activity panel). */
	userStopWorkflow(taskId: string): boolean {
		const result = this.workflowTasks?.stop(taskId);
		return Boolean(result && !result.isError);
	}

	/** Queued tasks waiting outside any active run. Stops and reports must work with an unreadable inbox, so this never throws. */
	private queuedCount(agentId: AgentId): number {
		try {
			const owned = this.control.get(agentId)?.active?.envelopeIds ?? [];
			return this.inbox(agentId).undelivered().filter((envelope) => envelope.queued && !owned.includes(envelope.id)).length;
		} catch {
			return 0;
		}
	}

	private heldQueueNote(agentId: AgentId): string {
		const count = this.queuedCount(agentId);
		return count ? ` It still has ${count} queued task(s); withdraw unwanted ones with MessageQueue.` : "";
	}

	/** Refuse queued tasks, except one an active run owns; that run's settlement drops it. */
	private dropQueue(agentId: AgentId): void {
		try {
			const inbox = this.inbox(agentId);
			const owned = new Set(this.control.get(agentId)?.active?.envelopeIds ?? []);
			for (const envelope of inbox.undelivered()) {
				if (envelope.queued && !owned.has(envelope.id)) inbox.setState(envelope.id, "refused", { refusedReason: "The agent was stopped; its queued tasks were dropped." });
			}
		} catch (inboxError) {
			this.reportDiagnostics(agentId, [`Could not drop the stopped agent's queued tasks: ${(inboxError as Error).message}`]);
		}
	}

	/** User-source stop (activity panel, commands). */
	async userStop(agentId: AgentId): Promise<void> {
		const affected = [...this.control.descendants(agentId), agentId];
		const parked = affected.filter((id) => this.control.get(id)?.disposition === "parked");
		// Snapshot the recipient before requestStop releases the parked child's dependency.
		const target = parked.includes(agentId) ? this.control.get(agentId) : undefined;
		const owner = target && this.control.reportOwner(target.meta);
		const runId = target?.meta.runs.at(-1)?.runId;
		const notifyOwner = owner && this.control.heldEdges(owner).some(edge => edge.childAgentId === agentId && edge.childRunId === runId);
		const fresh = this.control.requestStop(agentId, "user");
		// Idle agents never settle again, so their queues are dropped and parked checkouts released here.
		for (const id of affected) this.dropQueue(id);
		for (const id of parked) this.releaseIdleWorktree(id);
		for (const id of fresh) this.cancelRun(id, "user");
		this.resendFailedStops(agentId, fresh);
		// A parked child has no active run to report this stop. Its surviving owner still needs
		// that handback, just as when the user stops a running child.
		if (target && runId && notifyOwner) {
			const { meta } = target;
			this.route(target, runId, "stopped", {
				agentId, name: meta.name, description: meta.description, status: "killed", classification: "killed", killedBy: "user",
				resultText: "Stopped by the user while waiting for children.", resultTruncated: false, transcriptPath: meta.sessionFile, resumable: false,
			}, this.foregroundWaiters.has(agentId));
		}
		this.emit({ type: "stopped", agentId });
	}

	/**
	 * Fail closed when a stopped conversation's definition is no longer offered or trusted (plan §17.7, §16.5).
	 * Built-ins and forks always remain available; a stored snapshot is a record of what ran, not a grant.
	 */
	/** A model removed from claudeModels stops its conversations; the session's own model stays the user's choice. */
	private modelRefusal(conversation: Conversation): string | undefined {
		const effective = conversation.meta.model?.effective;
		if (conversation.meta.isFork || !this.root) return undefined;
		const claudeModels = this.deps.claudeModels ?? DEFAULT_CLAUDE_MODELS;
		// Only machine and Claude Code panes launch without a recorded model; a local one is Claude Code on its own default.
		if (!effective && conversation.meta.backend === "herdr" && !conversation.meta.herdr?.machine) {
			return `This Claude Code agent's model was not recorded, so it cannot be checked against ${claudeModels.join(", ") || "an empty claudeModels"}. Start a new agent instead.`;
		}
		if (!effective) return undefined;
		// A local Pi pane records provider/id; a local Claude Code pane records the name it ran, which must be listed as is:
		// an alias such as `opus` may have meant another model when it launched. Both sides compare as native ids.
		if (conversation.meta.backend === "herdr" && !conversation.meta.herdr?.machine && !effective.includes("/")) {
			return claudeModels.some((model) => bare(model) === bare(effective)) ? undefined : `${notAllowed(effective, claudeModels)} Start a new agent instead.`;
		}
		const sessionModel = this.root.ctx.model;
		if (allowedListing(effective, claudeModels)) return undefined;
		if (effective === (sessionModel && `${sessionModel.provider}/${sessionModel.id}`)) return undefined;
		return `${notAllowed(effective, claudeModels)} Start a new agent instead.`;
	}

	private async continuationRefusal(conversation: Conversation, reserved = false): Promise<string | undefined> {
		// Durable, so it holds after the live session is evicted too (co-op review).
		if (conversation.meta.hostEnded) return "The agent ended its work and cannot take more messages.";
		const definition = conversation.meta.definition;
		if (conversation.meta.isFork) return undefined;
		if (!this.root) return undefined;
		const modelRefusal = this.modelRefusal(conversation);
		if (modelRefusal) return modelRefusal;
		if (conversation.meta.skill) {
			const skill = forkContextSkills(loadSkills({ agentDir: this.deps.agentDir, cwd: this.root.ctx.cwd, projectTrusted: this.projectTrusted }), "user").find((candidate) => candidate.name === conversation.meta.skill!.name);
			if (!skill) return `The skill "${conversation.meta.skill.name}" is no longer available, so this agent cannot continue.`;
			if (JSON.stringify(skill.allowedTools ?? []) !== JSON.stringify(conversation.meta.skill.scope)) return `The skill "${conversation.meta.skill.name}" changed its tool scope; start a new agent instead.`;
			return undefined;
		}
		if (definition.source === "built-in") return undefined;
		const set = await this.definitions();
		const current = set.active.get(canonicalAgentType(definition.agentType));
		if (!current) return `The agent type "${definition.agentType}" is no longer available, so this agent cannot continue.`;
		if (current.source !== definition.source) return `The agent type "${definition.agentType}" now comes from a different source; start a new agent instead.`;
		return undefined;
	}

	/**
	 * Opt-in automatic foreground→background handoff (PI_AUTO_BACKGROUND_TASKS, 120 s). Suppressed while the calling assistant
	 * message has any tool call after this Agent call: releasing the Agent call would let that later call run while the child
	 * still works (plan §17.12). Pi's public tool info has no executionMode, so every later sibling counts.
	 */
	private autoBackgroundMs(ctx: ExtensionContext, toolCallId: string): number | undefined {
		const value = this.deps.env.PI_AUTO_BACKGROUND_TASKS;
		if (value !== "1" && value !== "true") return undefined;
		const branch = ctx.sessionManager.getBranch() as { type: string; message?: { role?: string; content?: { type?: string; id?: string }[] } }[];
		for (let index = branch.length - 1; index >= 0; index--) {
			const message = branch[index].type === "message" ? branch[index].message : undefined;
			if (message?.role !== "assistant") continue;
			const calls = (message.content ?? []).filter((block) => block.type === "toolCall");
			const position = calls.findIndex((call) => call.id === toolCallId);
			if (position >= 0) return position === calls.length - 1 ? AUTO_BACKGROUND_MS : undefined;
		}
		return AUTO_BACKGROUND_MS;
	}

	/** A context:fork skill the user may run directly. */
	userForkSkill(name: string): SkillInfo | undefined {
		const cwd = this.root?.ctx.cwd;
		if (!cwd) return undefined;
		return forkContextSkills(loadSkills({ agentDir: this.deps.agentDir, cwd, projectTrusted: this.projectTrusted }), "user").find((skill) => skill.name === name);
	}

	/** Fork-context skills offered to the model as `skill:<name>` agent types (never disable-model-invocation skills). */
	modelSkills(): SkillInfo[] {
		const cwd = this.root?.ctx.cwd;
		if (!cwd) return [];
		return forkContextSkills(loadSkills({ agentDir: this.deps.agentDir, cwd, projectTrusted: this.projectTrusted }), "model");
	}

	private skillDefinition(set: DefinitionSet, name: string, origin: "user" | "model"): { definition: AgentDefinition; skill: SkillInfo } | { error: string } {
		const cwd = this.root?.ctx.cwd ?? process.cwd();
		const skill = forkContextSkills(loadSkills({ agentDir: this.deps.agentDir, cwd, projectTrusted: this.projectTrusted }), origin).find((candidate) => candidate.name === name);
		if (!skill) return { error: origin === "model" ? `No skill "${name}" can be run as an agent by the model.` : `No context:fork skill named "${name}".` };
		const base = selectDefinition(set, skill.agent ?? "general-purpose");
		if (!base.definition) return { error: base.error ?? `The skill's agent type "${skill.agent}" is not available.` };
		const definition: AgentDefinition = {
			...base.definition, agentType: skillAgentType(skill.name), description: skill.description,
			tools: skill.allowedTools ?? base.definition.tools, model: skill.model ?? base.definition.model, effort: skill.effort ?? base.definition.effort,
			skills: [], builtIn: undefined,
		};
		return { definition, skill };
	}

	// ---- Herdr panes (plan §13, §17.6; review R04 R06 R15–R17): HerdrRuns owns the pane lifecycle ----

	private readonly paneRuns: HerdrRuns = new HerdrRuns({
		trackRun: (agentId, runId, handle, background) => {
			// Engine run handles cancel synchronously; pane cancellation failures surface as diagnostics instead of vanishing.
			// A failed send keeps the stop intent and marks the run so the next public Stop re-sends it (re-review RR07).
			const tracked: RunHandle = { ...handle, cancel: (source) => {
				void handle.cancel(source).then(() => { this.cancelFailed.delete(runId); }, (cancelError: unknown) => {
					this.cancelFailed.add(runId);
					this.reportDiagnostics(agentId, [`Pane cancellation failed: ${(cancelError as Error).message}`]);
					this.emit({ type: "stop-failed", agentId, runId });
				});
			} };
			this.trackRun(agentId, runId, tracked, background);
		},
		settle: (agentId, runId, outcome) => this.settle(agentId, runId, outcome),
		persist: (meta) => this.persistMeta(meta),
		forwardPendingStop: async (agentId, runId, handle) => {
			const active = this.control.get(agentId)?.active;
			if (active?.runId !== runId || !active.cancelRequested) return;
			this.runAborts.get(runId)?.abort();
			await handle.cancel(active.cancelRequested);
		},
		backgroundRun: (agentId, runId) => {
			this.control.setBackground(agentId, runId);
			const record = this.runs.get(runId);
			if (record) { record.background = true; record.deliveredSynchronously = false; }
		},
		includeEnvelopes: (agentId, runId, ids) => { for (const id of ids) this.inbox(agentId).setState(id, "included", { runId }); },
		emit: (event) => this.emit(event),
		diagnostic: (message) => this.emit({ type: "diagnostics", agentId: "herdr", messages: [message] }),
		warn: (agentId, runId, text) => { this.acceptPaneMessage({ messageId: `warning:${runId}`, agentId, runId, text }); },
	});

	/** Attach (or, after a reload, re-attach) the Herdr transport; identity routing is restored before notices flow. */
	attachHerdr(port: HerdrRunsPort): () => void {
		const detachRuns = this.paneRuns.rebind(port);
		const detachMessages = port.onMessage?.((message) => this.acceptPaneMessage(message));
		const detach = () => { detachMessages?.(); detachRuns(); };
		this.definitionCache = undefined;
		// Re-send stops that were requested while no transport could carry them (restore, reload handover).
		for (const conversation of this.control.conversations.values()) {
			if (conversation.meta.backend === "herdr" && conversation.active?.cancelRequested) this.cancelRun(conversation.meta.agentId, conversation.active.cancelRequested);
		}
		return detach;
	}

	/** The pane's store holds a message until it is in the main inbox, whose key drops a repeat. */
	private acceptPaneMessage({ messageId, agentId, text }: PaneMessage): boolean {
		if (!this.sessionId) return false;
		const accepted = this.mainInbox().accept({ acceptanceKey: `pane:${messageId}`, from: agentId, to: "main", text });
		if (!("conflict" in accepted) && !accepted.duplicate) {
			this.emit({ type: "root-message", agentId, runId: this.control.get(agentId)?.active?.runId });
			void this.deliverRoot();
		}
		return true;
	}

	herdrAvailable(): boolean {
		return this.paneRuns.available();
	}

	private async spawnHerdr(meta: AgentMeta, runId: RunId, params: AgentParams, definition: AgentDefinition, background: boolean,
		invocation: { toolCallId: string; signal?: AbortSignal; ctx: ExtensionContext }): Promise<ToolText> {
		const result = await this.paneRuns.spawn(meta, runId, {
			prompt: params.prompt, description: meta.description, subagentType: definition.agentType, cwd: invocation.ctx.cwd, runInBackground: background,
			runtime: params.runtime, name: meta.name, projectTrusted: this.projectTrusted, resolved: this.paneDefinition(definition, meta),
			maxTurns: definition.maxTurns, keep: params.keep ?? definition.keep,
			// A local Pi pane runs the engine's resolved model and effort, as an in-process child would.
			// Remote helpers already have a model; remote reviews can still use the machine's default.
			...(params.runtime === "claude-code"
				? { model: params.model ?? (definition.model === "inherit" ? undefined : definition.model), thinking: params.effort ?? definition.effort }
				: params.machine?.trim()
					? { model: meta.model?.effective, thinking: definition.agentType === "review" && meta.model ? meta.effort?.effective : params.effort ?? definition.effort }
					: { model: meta.model?.effective, thinking: meta.effort?.effective }),
			definitionsCwd: invocation.ctx.cwd, machine: params.machine?.trim() || undefined, machineCwd: params.machine_cwd,
		}, invocation.ctx, { background, signal: invocation.signal });
		return { text: result.text, isError: result.isError, details: result.details };
	}

	/** The definition as a pane applies it: its prompt and, when restricted, the tool surface compiled against the root's tools. */
	private paneDefinition(definition: AgentDefinition, meta: AgentMeta): PaneRequest["resolved"] {
		const instructions = definition.prompt || undefined;
		// A pane starts a separate runtime with its own profile; never let it regain delegation at the parent's ceiling.
		const atLimit = meta.spawnDepth >= this.control.limits.maxDepth;
		const denyWorkflows = atLimit || !this.workflowsEnabled();
		const unrestricted = (definition.tools === undefined || definition.tools.includes("*")) && definition.disallowedTools.length === 0 && !definition.isolated;
		if (!denyWorkflows && unrestricted) return { instructions };
		const surface = compileToolSurface({
			definition, available: this.requireRoot().pi.getAllTools().map(toolLite), depth: meta.spawnDepth,
			maxDepth: this.control.limits.maxDepth, background: false, isFork: false,
		});
		// A pane cannot limit which agent types its Agent tool launches.
		const allowedTools = surface.active.filter((name) => {
			if (name === "Agent" && surface.allowedAgentTypes) return false;
			if (denyWorkflows && (name === "Workflow" || name === "RunWorkflow")) return false;
			return true;
		});
		return { instructions, allowedTools };
	}

	private async continueHerdr(conversation: Conversation, runId: RunId): Promise<void> {
		const ids = new Set(conversation.active!.envelopeIds);
		const envelopes = this.inbox(conversation.meta.agentId).undelivered().filter((envelope) => ids.has(envelope.id) || (ids.size === 0 && !envelope.queued));
		const prompt = envelopes.map((envelope) => envelope.text).join("\n\n---\n\n") || "Continue.";
		if (!this.paneRuns.available()) {
			this.settle(conversation.meta.agentId, runId, failedOutcome("Herdr panes are not available in this session."));
			return;
		}
		await this.paneRuns.resume(conversation.meta, runId, prompt, this.requireRoot().ctx, envelopes.map((envelope) => envelope.id));
	}

	/**
	 * Finish destination handoffs a restart interrupted (re-review 3): a persisted root notice is already in root history, and an
	 * owner notice whose envelope the owner's inbox accepted is durably queued for the owner (dispatched on its next wake). Both complete their acknowledgement, which
	 * also releases a pane source. Unconfirmed records stay as they are; nothing is acknowledged speculatively.
	 */
	private reconcileReceipts(): void {
		const keys: string[] = [];
		for (const record of this.outbox?.unfinished() ?? []) {
			// One unreadable owner inbox must not fail the bind; that record stays unfinished (co-op review).
			try {
				if (record.destination === "root" ? record.state === "persisted" : this.inbox(record.destination).hasAcceptance(`notice:${record.key}`)) keys.push(record.key);
			} catch (inboxError) {
				this.reportDiagnostics(record.destination as AgentId, [`Could not reconcile a notice receipt: ${(inboxError as Error).message}`]);
			}
		}
		if (keys.length > 0) this.ackNotices(keys);
	}

	/** Mark engine notices acknowledged and release any Herdr notice that was waiting on them (plan §17.6). */
	private ackNotices(keys: string[]): void {
		this.outbox?.mark(keys, "acknowledged");
		for (const key of keys) {
			const notice = this.outbox?.identity(key);
			if (!notice) continue;
			// Every successful destination acknowledgement (root history or an owner's inbox) makes the run evictable.
			const conversation = this.control.get(notice.agentId);
			if (conversation) {
				conversation.notified = true;
				this.control.finishReport(conversation, notice.runId);
			}
			this.paneRuns.acknowledgeDestination(notice.agentId, notice.runId);
		}
	}


	// ---- Internals: fork parents, hooks and prevention ----

	private parentContext(caller: Caller, ctx: ExtensionContext): ParentContext | undefined {
		if (caller.agentId) {
			const session = this.backend?.session(caller.agentId);
			if (!session) return undefined;
			return {
				branch: session.sessionManager.getBranch(), systemPrompt: session.systemPrompt, tools: session.getActiveToolNames(),
				sessionFile: session.sessionManager.getSessionFile(), leafId: session.sessionManager.getLeafId() ?? undefined,
			};
		}
		const root = this.requireRoot();
		return {
			branch: ctx.sessionManager.getBranch(), systemPrompt: ctx.getSystemPrompt(), tools: root.pi.getActiveTools(),
			sessionFile: ctx.sessionManager.getSessionFile(), leafId: ctx.sessionManager.getLeafId() ?? undefined,
		};
	}

	/** Common hook fields for root-level events (task hooks). */
	rootHookContext(): { rootSessionId: string; cwd: string; sessionFile: string } {
		const root = this.root;
		return { rootSessionId: this.sessionId ?? "", cwd: root?.ctx.cwd ?? process.cwd(), sessionFile: root?.ctx.sessionManager.getSessionFile() ?? "" };
	}

	hookEnvironment(): HookEnvironment {
		return { agentDir: this.deps.agentDir, projectTrusted: this.projectTrusted, env: this.deps.env };
	}

	private readonly stopHookAttempted = new Set<RunId>();
	private readonly prevented = new Set<RunId>();

	reportDiagnostics(agentId: AgentId, messages: string[]): void {
		this.emit({ type: "diagnostics", agentId, messages });
	}

	private readonly runAborts = new Map<RunId, AbortController>();

	/** A per-run signal that outlives Pi's low-level run, aborted by any cancellation of that run (stop hooks use it). */
	runSignal(runId: RunId): AbortSignal | undefined {
		return this.runAborts.get(runId)?.signal;
	}

	noteStopHookAttempted(runId: RunId): void {
		this.stopHookAttempted.add(runId);
	}

	/** Whether the child's active run may take another model turn (checked before a stop-hook retry). */
	turnAllowed(agentId: AgentId): boolean {
		const budget = this.backend?.budget(agentId);
		// A host-ended run (exhausted workflow handbacks) admits no stop-hook retry either (rereview follow-up, RR05).
		if (budget?.ended) return false;
		return !budget?.maxTurns || budget.turns < budget.maxTurns;
	}

	/**
	 * Stop-hook prevention (plan §17.2, §17.2a): clear the child's queue, return every envelope that was submitted but not yet
	 * included in a request to pending, and fence the run. Finalization then reserves a later continuation for them.
	 */
	/** A host-ended run: drop its queue and refuse, explicitly, the input it can no longer use (no continuation). */
	private refuseQueuedInput(agentId: AgentId, reason: string): void {
		const meta = this.control.get(agentId)?.meta;
		if (meta && !meta.hostEnded) {
			meta.hostEnded = true;
			this.persistMeta(meta);
		}
		this.backend?.clearQueue(agentId);
		const inbox = this.inbox(agentId);
		for (const envelope of inbox.undelivered()) {
			if (envelope.state === "submitted" || envelope.state === "persisted" || envelope.state === "prepared") inbox.setState(envelope.id, "refused", { refusedReason: reason });
		}
	}

	preventContinuation(agentId: AgentId, cause: "stop-hook" | "budget" = "stop-hook"): void {
		const runId = this.control.get(agentId)?.active?.runId;
		// Only a stop hook's continue:false classifies the run as prevented; a budget stop stays partial-max-turns.
		if (runId && cause === "stop-hook") this.prevented.add(runId);
		this.backend?.clearQueue(agentId);
		const inbox = this.inbox(agentId);
		for (const envelope of inbox.undelivered()) {
			if (envelope.state === "submitted" || envelope.state === "persisted" || envelope.state === "prepared") inbox.setState(envelope.id, "pending");
		}
	}

	/** A child hands a decision back without failing or completing its assignment. */
	needsAnswer(agentId: AgentId, question: string): void {
		if (!question.trim()) throw new Error("needs_answer requires one concrete question.");
		const meta = this.control.get(agentId)?.meta;
		if (meta?.isFork || meta?.workflow) throw new Error("Forks and workflow agents cannot ask follow-up questions.");
		this.requireBackend().needsAnswer(agentId, question.trim());
	}

	// ---- Internals: launching and settling ----

	private sessionSpec(meta: AgentMeta, definition: AgentDefinition, model: Model<any>, thinking: ThinkingLevel, background: boolean, parent?: ParentContext, extraTools: string[] = []): SessionSpec {
		if (parent) { meta.forkSystemPrompt = parent.systemPrompt; meta.forkParentTools = parent.tools; }
		const forkPrompt = meta.isFork ? meta.forkSystemPrompt : undefined;
		const caller: Caller = { agentId: meta.agentId, depth: meta.spawnDepth, background, isFork: Boolean(meta.isFork) };
		const policy = contextFilePolicy(definition);
		const request = this.childRequests.get(meta);
		const installers: SessionSpec["installers"] = [this.deps.childInstaller(this, caller)];
		if (request) installers.push(pi => {
			pi.on("before_provider_request", ({ payload }, ctx) => request.apply({
				isFork: caller.isFork, nested: !!meta.parentAgentId, canDelegate: !caller.isFork && pi.getActiveTools().includes("Agent"),
			}, payload, ctx, pi.events));
		});
		return {
			agentId: meta.agentId, cwd: meta.cwd, agentDir: this.deps.agentDir, sessionFile: meta.sessionFile, model, thinkingLevel: thinking,
			projectTrusted: this.projectTrusted, depth: meta.spawnDepth, contextLimit: childContextLimit(definition.agentType),
			systemPrompt: forkPrompt !== undefined
				? { mode: "exact", text: forkPrompt }
				: { mode: "preamble", text: childSystemPrompt({ definition, cwd: meta.cwd, isWorkflow: Boolean(meta.workflow) }) },
			builtIn: definition.builtIn,
			noContextFiles: policy === "none",
			installers,
			selectTools: (tools: ToolInfo[]) => {
				const surface = compileToolSurface({
					definition, available: tools.map(toolLite), depth: meta.spawnDepth, maxDepth: this.control.limits.maxDepth,
					background, isFork: Boolean(meta.isFork), parentTools: meta.forkParentTools,
				});
				caller.allowedAgentTypes = surface.allowedAgentTypes;
				// Host-installed handback tools (StructuredOutput) are always part of an internal child's policy.
				for (const name of extraTools) if (tools.some((tool) => tool.name === name) && !surface.active.includes(name)) surface.active.push(name);
				caller.allowedTools = new Set(surface.active);
				if (surface.unavailable.length > 0) meta.missingTools = surface.unavailable;
				return surface.active;
			},
		};
	}

	private launch(agentId: AgentId, runId: RunId, spec: SessionSpec, prompt: string, background: boolean, maxTurns?: number): RunHandle {
		const handle = this.requireBackend().run(spec, { runId, prompt, background, maxTurns, stallTimeoutMs: stallTimeout(this.deps.env) });
		return this.trackRun(agentId, runId, handle, background);
	}

	/** Register a run handle from any backend: settlement, events and cancellation all flow through the same paths. */
	private trackRun(agentId: AgentId, runId: RunId, handle: RunHandle, background: boolean): RunHandle {
		// A foreground caller receives the result in its tool call, so its notice is passive from the start (no race with settle).
		this.runs.set(runId, { handle, agentId, deliveredSynchronously: !background, background });
		this.control.markRunning(agentId, runId, handle);
		this.runAborts.set(runId, new AbortController());
		handle.subscribe((event) => {
			if (event.type === "usage") {
				const conversation = this.control.get(agentId);
				const run = conversation?.meta.runs.at(-1);
				if (conversation?.active?.runId === runId && run?.runId === runId && run.status === "running") {
					run.usage = structuredClone(event.usage);
				}
			}
			if (event.type === "envelope") this.inbox(agentId).setState(event.envelopeId, event.state);
			this.emit({ type: "run-event", agentId, runId, event });
		});
		handle.execution.then(
			(outcome) => this.settle(agentId, runId, outcome),
			(launchError) => this.settle(agentId, runId, failedOutcome(String((launchError as Error)?.message ?? launchError))),
		);
		return handle;
	}

	private settle(agentId: AgentId, runId: RunId, outcome: RunOutcome): void {
		this.cancelFailed.delete(runId);
		try {
			this.settleRun(agentId, runId, outcome);
		} catch (settleError) {
			// Settling after the root unbinds (shutdown) must not surface as an unhandled rejection.
			if (this.root) throw settleError;
		}
	}

	private settleRun(agentId: AgentId, runId: RunId, outcome: RunOutcome): void {
		const record = this.runs.get(runId);
		const conversation = this.control.get(agentId);
		if (!conversation) return;
		const queuedTask = conversation.active?.runId === runId && conversation.active.queuedTask;
		if (this.prevented.delete(runId) && outcome.status === "completed") outcome.classification = "prevented";
		this.noteRootOutputTokens(outcome.usage.billable.output);
		this.runAborts.delete(runId);
		const result = truncateResult(outcome.resultText);
		const finalized = this.control.finalize(agentId, runId, outcome, result);
		this.runs.delete(runId);
		if (!finalized) return;
		// A user stop ends the agent for good, so its queue goes too; after any other kill the queue waits for a steer.
		if (conversation.meta.stoppedByUser) this.dropQueue(agentId);
		this.emit({ type: "settled", agentId, runId, outcome, ...(queuedTask ? { queuedTask: true } : {}) });
		const attempted = this.stopHookAttempted.delete(runId);
		// While a foreground caller is still waiting for this conversation, its reports stay passive (the caller receives them).
		const passive = Boolean(record?.deliveredSynchronously) || (this.foregroundWaiters.has(agentId) && !queuedTask);
		if (passive && finalized.report) this.control.finishReport(conversation, runId);
		const exiting = this.afterSettle(conversation, runId, outcome, result, finalized, passive, attempted).catch(error => {
			this.control.finishReport(conversation, runId);
			this.reportDiagnostics(agentId, [`Could not finish reporting run ${runId}: ${String(error)}`]);
		});
		if (!finalized.continuation) {
			// reserveContinuation defers while this is set, so a new run never starts against a checkout being cleaned up.
			const fence = exiting.then(() => {
				if (conversation.exiting !== fence) return;
				if (this.control.exited(agentId)) this.wake(agentId);
			});
			conversation.exiting = fence;
		}
	}

	/** Work after the settlement transaction: interrupted stop hooks, worktree cleanup, then reporting and wakes. */
	private async afterSettle(conversation: Conversation, runId: RunId, outcome: RunOutcome, result: { text: string; truncated: boolean },
		finalized: NonNullable<ReturnType<Control["finalize"]>>, deliveredSynchronously: boolean, stopHookAttempted: boolean): Promise<void> {
		const meta = conversation.meta;
		if (!stopHookAttempted && outcome.status !== "completed" && outcome.status !== "needs-answer") await runInterruptedStopHooks(this.hookEnvironment(), meta, result.text);
		let worktree: NoticePayload["worktree"];
		const final = finalized.disposition === "evictable" || finalized.disposition === "stopped";
		if (meta.worktree && final && outcome.status !== "needs-answer" && !meta.worktreeCleanlyRemoved) {
			// Never while parked or continuing: the conversation may still need its checkout (plan §12).
			worktree = { ...meta.worktree, kept: await this.releaseWorktree(meta) };
		}
		if (finalized.report) {
			const payload: NoticePayload = {
				agentId: meta.agentId, description: meta.description, status: outcome.status, classification: outcome.classification,
				resultText: result.text, resultTruncated: result.truncated, transcriptPath: meta.sessionFile, usage: outcome.usage,
				killedBy: outcome.killedBy, resumable: !meta.stoppedByUser, resumePending: Boolean(finalized.continuation),
				queueWaitsForSlot: finalized.disposition === "parked" && conversation.queueParked || undefined,
				queuedRemaining: this.queuedCount(meta.agentId) || undefined,
				failure: outcome.error,
			};
			if (meta.name) payload.name = meta.name;
			if (worktree) payload.worktree = worktree;
			this.route(conversation, runId, finalized.report, payload, deliveredSynchronously);
		}
		if (finalized.continuation) void this.startContinuation(meta.agentId, finalized.continuation);
		for (const waiting of finalized.wakes) this.wake(waiting);
	}

	/**
	 * A park skips the final worktree cleanup. When a parked agent becomes finished without settling again (its wake dropped, or a
	 * user stop), clean up once its descendants, which may work inside its checkout, have settled. The wait holds no fence, so
	 * steers are not deferred meanwhile; only the removal itself is fenced, and it is skipped if the agent has moved on.
	 */
	private releaseIdleWorktree(agentId: AgentId): void {
		const conversation = this.control.get(agentId);
		const meta = conversation?.meta;
		const finished = () => Boolean(conversation && !conversation.active && !conversation.exiting && !conversation.wakePending
			&& ["evictable", "stopped"].includes(conversation.disposition) && meta?.worktree && !meta.worktreeCleanlyRemoved);
		if (!conversation || !meta?.worktree || meta.worktreeCleanlyRemoved) return;
		const descendants = this.control.descendants(agentId);
		const pending: Promise<void> = (async () => {
			await Promise.allSettled([...this.runs.values()].filter((run) => descendants.includes(run.agentId)).map((run) => run.handle.execution));
			await Promise.allSettled(descendants.map((id) => this.control.get(id)?.exiting).filter((exiting) => exiting !== undefined));
			await conversation.exiting?.catch(() => undefined);
			if (!finished()) return;
			const fence: Promise<void> = this.releaseWorktree(meta).catch(() => undefined).then(() => {
				if (conversation.exiting !== fence) return;
				if (this.control.exited(agentId)) this.wake(agentId);
			});
			conversation.exiting = fence;
			await fence;
		})().finally(() => this.idleCleanups.delete(pending));
		// Shutdown waits on these too: the fence above does not exist yet when it takes its snapshot.
		this.idleCleanups.add(pending);
	}

	private readonly idleCleanups = new Set<Promise<void>>();

	/** Remove a finished agent's worktree if it is unchanged; returns whether it was kept. */
	private async releaseWorktree(meta: AgentMeta): Promise<boolean> {
		const cleaned = await cleanupWorktree({ ...meta.worktree!, repoRoot: meta.originCwd ?? meta.cwd }).catch((cleanupError) => ({ removed: false, kept: true, reason: String(cleanupError), commits: [] as string[] }));
		if (cleaned.removed) meta.worktreeCleanlyRemoved = true;
		this.persistMeta(meta);
		return cleaned.kept;
	}

	/** Route a run's report to its owner agent when one is eligible, else to the root (plan §4.3, §16.2). */
	private route(conversation: Conversation, runId: RunId, kind: NonNullable<ReturnType<Control["finalize"]>>["report"] & string, payload: NoticePayload, passive: boolean): void {
		const outbox = this.outbox;
		const sessionId = this.sessionId;
		if (!outbox || !sessionId) return;
		const { owner, edge } = this.control.beginRouting(conversation.meta.agentId, runId);
		if (owner && passive) {
			// The owner already received this result through its own Agent tool call: record it, never wake or queue input.
			const notice = outbox.create({ rootSessionId: sessionId, agentId: conversation.meta.agentId, runId, kind, destination: owner.meta.agentId, passive, payload });
			this.ackNotices([notice.key]);
			if (edge) this.control.releaseEdge(edge);
			return;
		}
		if (owner) {
			const notice = outbox.create({ rootSessionId: sessionId, agentId: conversation.meta.agentId, runId, kind, destination: owner.meta.agentId, passive, payload });
			const accepted = this.inbox(owner.meta.agentId).accept({
				acceptanceKey: `notice:${notice.key}`, from: conversation.meta.agentId, to: owner.meta.agentId, text: noticeText(payload), noticeKey: notice.key,
			});
			if (!("conflict" in accepted)) {
				this.ackNotices([notice.key]);
				if (edge) this.control.releaseEdge(edge);
				if (!accepted.duplicate) void this.dispatchEnvelope(owner.meta.agentId, accepted.envelope);
				return;
			}
		}
		if (edge) this.control.releaseEdge(edge);
		outbox.create({ rootSessionId: sessionId, agentId: conversation.meta.agentId, runId, kind, destination: "root", passive, payload });
		if (!passive) this.emit({ type: "root-message", agentId: conversation.meta.agentId, runId });
		void this.deliverRoot();
	}

	/** Deliver an accepted envelope: into the live run, or by reserving a continuation (plan §8, §16.1). */
	private async dispatchEnvelope(agentId: AgentId, envelope: Envelope): Promise<SendReceipt> {
		const conversation = this.control.get(agentId);
		// An internal child report has no sender to handle a refusal. Reserve its owner's wake first:
		// startContinuation revalidates it before launch and reports any refusal as a failed run.
		if (conversation && !conversation.active && !envelope.noticeKey) {
			const refusal = await this.continuationRefusal(conversation);
			if (refusal) {
				this.inbox(agentId).setState(envelope.id, "refused", { refusedReason: refusal });
				return { success: false, agentId, message: refusal };
			}
		}
		// Checked after the await above: a steer may have started a run meanwhile, and a queued task never enters a live one.
		const stored = envelope.queued ? this.inbox(agentId).all().find((current) => current.id === envelope.id) : undefined;
		if (stored && stored.state !== "pending") {
			// Another dispatch already ran or refused it while this one waited; never reserve it twice.
			if (stored.state === "refused") return { success: false, envelopeId: envelope.id, agentId, message: `The queued task did not run: ${stored.refusedReason ?? "refused"}` };
			return { success: true, delivery: "task-queued", envelopeId: envelope.id, agentId, message: "The queued task has already started in its own run. You will be notified when it finishes." };
		}
		if (envelope.queued && conversation?.meta.stoppedByUser) {
			const refusal = "This agent was stopped by the user, so it takes no queued tasks.";
			this.inbox(agentId).setState(envelope.id, "refused", { refusedReason: refusal });
			return { success: false, agentId, message: refusal };
		}
		if (envelope.queued && conversation && !this.control.queueOpen(conversation)) {
			const position = this.inbox(agentId).undelivered().filter((queued) => queued.queued).findIndex((queued) => queued.id === envelope.id) + 1;
			const when = conversation.active || conversation.meta.runs.at(-1)?.status === "completed" ? "after the agent's current work completes" : "once a SendMessage steer resumes the agent and that run completes (its last run did not complete)";
			return { success: true, delivery: "task-queued", envelopeId: envelope.id, agentId, message: `Queued as task ${position} (id ${envelope.id}); it starts ${when}. Edit or withdraw it with MessageQueue until then.` };
		}
		const reservation = this.control.reserveContinuation(agentId, envelope.noticeKey ? "wake" : "continue", [envelope.id]);
		switch (reservation.kind) {
			case "live": {
				const record = this.runs.get(reservation.runId);
				const delivered = record ? await record.handle.deliver(envelope) : { ok: false as const, reason: "not-running" as const, message: "" };
				if (delivered.ok) {
					if (this.control.get(agentId)?.meta.backend !== "herdr") this.inbox(agentId).setState(envelope.id, "submitted");
					return { success: true, delivery: "queued", envelopeId: envelope.id, agentId, message: "Queued for the agent's next tool round. This confirms delivery, not that the agent has acted on it." };
				}
				if (delivered.reason === "unsupported") {
					this.inbox(agentId).setState(envelope.id, "refused", { refusedReason: delivered.message });
					return { success: false, agentId, message: delivered.message };
				}
				// The run is settling; finalization re-reads the inbox and continues with this message.
				return { success: true, delivery: "pending-continuation", envelopeId: envelope.id, agentId, message: "The agent is finishing; it will continue with this message." };
			}
			case "reserved":
				this.startContinuation(agentId, reservation.runId);
				return { success: true, delivery: "resumed", envelopeId: envelope.id, agentId, message: "The agent was idle; it is resuming with this message. You will be notified when it finishes." };
			case "deferred":
				return { success: true, delivery: "pending-continuation", envelopeId: envelope.id, agentId, message: reservation.reason };
			case "refused":
				this.inbox(agentId).setState(envelope.id, "refused", { refusedReason: reservation.reason });
				return { success: false, agentId, message: reservation.reason };
		}
	}

	private async startContinuation(agentId: AgentId, runId: RunId): Promise<void> {
		// A continuation needs the live root context (model registry); during a reload handover it waits for the rebind.
		await this.bound;
		const conversation = this.control.get(agentId);
		if (!conversation?.active || conversation.active.runId !== runId) return;
		// A stop that arrived while waiting for the root fences every backend before anything launches (re-review RR01).
		if (this.stopFenced(agentId, runId)) return;
		if (conversation.meta.backend === "herdr") {
			const refusal = this.modelRefusal(conversation);
			if (refusal) {
				const inbox = this.inbox(agentId);
				for (const envelope of inbox.undelivered()) inbox.setState(envelope.id, "refused", { refusedReason: refusal });
				this.settle(agentId, runId, failedOutcome(refusal));
				return;
			}
			await this.continueHerdr(conversation, runId);
			return;
		}
		// Every reserved run (explicit message, finalization continuation, owner wake, admission retry) is revalidated here.
		const refusal = await this.continuationRefusal(conversation, true);
		if (this.stopFenced(agentId, runId)) return;
		if (refusal) {
			const inbox = this.inbox(agentId);
			for (const envelope of inbox.undelivered()) inbox.setState(envelope.id, "refused", { refusedReason: refusal });
			this.settle(agentId, runId, failedOutcome(refusal));
			return;
		}
		const ids = new Set(conversation.active!.envelopeIds);
		const envelopes = this.inbox(agentId).undelivered().filter((envelope) => ids.has(envelope.id) || (ids.size === 0 && !envelope.queued));
		const prompt = envelopes.map((envelope) => envelope.text).join("\n\n---\n\n") || "Continue.";
		// The stored definition is provenance, not authority: the current definition can only narrow it (review R03).
		const definition = await this.currentDefinition(conversation.meta);
		if (this.stopFenced(agentId, runId)) return;
		const root = this.requireRoot();
		const model = this.modelFor(conversation, root.ctx);
		if (!model) {
			this.settle(agentId, runId, failedOutcome("The agent's model is no longer available."));
			return;
		}
		if (conversation.meta.worktree && conversation.meta.worktreeCleanlyRemoved) {
			const restored = await restoreWorktree({ worktree: { ...conversation.meta.worktree, repoRoot: conversation.meta.originCwd ?? conversation.meta.cwd }, worktreeCleanlyRemoved: true });
			if ("error" in restored) {
				// Removal only happens for verified-unchanged worktrees, so a fresh checkout loses no work.
				try {
					const fresh = await createWorktree({ cwd: conversation.meta.originCwd ?? conversation.meta.cwd, stateRoot: join(this.deps.agentDir, "subagents"), agentId });
					conversation.meta.worktree = { path: fresh.path, branch: fresh.branch, baseCommit: fresh.baseCommit };
					conversation.meta.cwd = fresh.path;
				} catch (createError) {
					this.settle(agentId, runId, failedOutcome(`The agent's worktree was removed and could not be recreated: ${(createError as Error).message}`));
					return;
				}
			}
			conversation.meta.worktreeCleanlyRemoved = false;
			this.persistMeta(conversation.meta);
			if (this.stopFenced(agentId, runId)) return;
		}
		const spec = this.sessionSpec(conversation.meta, definition, model, (conversation.meta.effort?.effective ?? "medium") as ThinkingLevel, true);
		const handle = this.launch(agentId, runId, spec, prompt, true, definition.maxTurns);
		this.forwardPendingStop(agentId, runId, handle);
		for (const envelope of envelopes) this.inbox(agentId).setState(envelope.id, "submitted", { runId });
		// Inclusion is acknowledged only once a provider request carrying the prompt was dispatched (review R05, plan §17.3).
		handle.subscribe((event) => {
			if (event.type !== "dispatched") return;
			// A context transform that removed the input is an explicit refusal, never a silent inclusion and never a retry loop.
			if (event.promptIncluded === false) {
				for (const envelope of envelopes) this.inbox(agentId).setState(envelope.id, "refused", { runId, refusedReason: "The message could not be confirmed in the agent's request (a context transform removed or rewrote it); send it again if it is still needed." });
				this.reportDiagnostics(agentId, ["The continuation message could not be confirmed in the agent's request after context transforms; it was not marked delivered."]);
				return;
			}
			for (const envelope of envelopes) this.inbox(agentId).setState(envelope.id, "included", { runId });
		});
		handle.started.catch((startError) => this.settle(agentId, runId, failedOutcome(String((startError as Error).message))));
	}

	private readonly foregroundWaiters = new Set<AgentId>();

	/**
	 * Wait until a conversation has a final report: not parked, no continuation running or reserved. Returns the last run's
	 * outcome; `onRun` receives every additional settled run (for usage). Resolves immediately when the first run was final.
	 */
	private async awaitConversationReport(agentId: AgentId, first: RunOutcome, onRun: (outcome: RunOutcome) => void): Promise<RunOutcome> {
		const pending = () => {
			const conversation = this.control.get(agentId);
			// Queued tasks are separate assignments that report through notices, so the caller does not wait for them.
			return Boolean(conversation && ((conversation.active && !conversation.active.queuedTask) || (conversation.disposition === "parked" && !conversation.queueParked)));
		};
		if (!pending()) return first;
		this.foregroundWaiters.add(agentId);
		try {
			let last = first;
			await new Promise<void>((resolve) => {
				let done = false;
				const finish = () => { if (done) return; done = true; unsubscribe(); clearInterval(watch); resolve(); };
				const check = () => {
					const conversation = this.control.get(agentId);
					// A parked owner that is stopped never settles again; its stop ends the wait (pre-push review #2).
					if (conversation && !conversation.active && (conversation.meta.stoppedByUser || conversation.disposition === "stopped")) {
						// Keep the usage the conversation already incurred (recheck #3).
						if (last.status !== "killed") last = { ...killedOutcome(conversation.meta.stoppedByUser ? "user" : "parent"), usage: last.usage };
						finish();
						return;
					}
					if (!pending()) finish();
				};
				const unsubscribe = this.subscribe((event) => {
					if (event.type === "settled" && event.agentId === agentId) {
						// A queued task's run belongs to no foreground caller; once one starts, the wait ends before it can settle.
						if (event.queuedTask) return;
						last = event.outcome;
						onRun(event.outcome);
						if (this.control.get(agentId)?.active?.queuedTask) return check();
					}
					if ((event.type === "settled" || event.type === "stopped") && (event.agentId === agentId || event.type === "settled")) setImmediate(check);
				});
				const watch = setInterval(check, 1000);
				watch.unref?.();
				check();
			});
			return last;
		} finally {
			this.foregroundWaiters.delete(agentId);
		}
	}

	/** A stop that arrived while a reserved continuation was being set up ends it before it can dispatch (review R02). */
	private stopFenced(agentId: AgentId, runId: RunId): boolean {
		const conversation = this.control.get(agentId);
		const active = conversation?.active;
		if (!active || active.runId !== runId) return true;
		const stoppedBy = active.cancelRequested ?? (conversation!.meta.stoppedByUser ? "user" : undefined);
		if (!stoppedBy) return false;
		this.settle(agentId, runId, killedOutcome(stoppedBy));
		return true;
	}

	/** The current same-source definition narrows the historical one: tool grants intersect, denies accumulate. */
	private async currentDefinition(meta: AgentMeta): Promise<AgentDefinition> {
		const historical = meta.definition;
		if (historical.source === "built-in" || meta.isFork || meta.skill) return historical;
		const current = (await this.definitions()).active.get(canonicalAgentType(historical.agentType));
		if (!current || current.source !== historical.source) return historical;
		const tools = historical.tools === undefined ? current.tools
			: current.tools === undefined ? historical.tools
			: historical.tools.filter((tool) => current.tools!.includes(tool));
		return { ...historical, tools, disallowedTools: [...new Set([...historical.disallowedTools, ...current.disallowedTools])] };
	}

	/**
	 * Live authorization (plan §16.4, review R03): a tool call is checked against the agent's *current* definition, so
	 * narrowing a definition revokes the grant even for a retained session. Fails closed when the definition disappeared.
	 */
	/** Pi agents never change Claude Code memory; children are held to the same guard as the root session. */
	memoryWriteBlock(agentId: AgentId, toolName: string, input: unknown): Promise<string | undefined> {
		this.memoryGuard ??= claudeMemoryGuard(this.deps.env, this.deps.homeDir);
		return this.memoryGuard.check(toolName, input, this.control.get(agentId)?.meta.cwd ?? process.cwd());
	}
	private memoryGuard?: ReturnType<typeof claudeMemoryGuard>;

	async toolRevocation(agentId: AgentId, toolName: string): Promise<string | undefined> {
		if (toolName === "StructuredOutput") return undefined;
		const decision = await this.currentCapability(agentId, toolName);
		if (!decision) return undefined;
		if ("error" in decision) return decision.error;
		return decision.surface.active.includes(toolName) ? undefined : `The current definition of "${decision.agentType}" no longer allows ${toolName}.`;
	}

	/**
	 * The current capability decision for one tool of a user-defined agent, compiled from the same inputs as its launch, so live admission and spawn-time grants agree (re-review RR02, RR08). Undefined when the
	 * agent's capabilities are fixed for its lifetime (built-in, fork, skill, pane).
	 */
	private async currentCapability(agentId: AgentId, toolName: string): Promise<{ surface: ReturnType<typeof compileToolSurface>; agentType: string } | { error: string } | undefined> {
		const meta = this.control.get(agentId)?.meta;
		if (!meta) return undefined;
		const historical = meta.definition;
		if (historical.source === "built-in" || meta.isFork || meta.skill || meta.backend !== "in-process") return undefined;
		// An expired snapshot is refreshed before admission, never evaluated stale (pre-push review #1).
		let set: DefinitionSet;
		try {
			set = await this.definitions();
		} catch {
			return { error: "The agent's current definition could not be verified, so the tool call was blocked." };
		}
		const current = set.active.get(canonicalAgentType(historical.agentType));
		if (!current || current.source !== historical.source) return { error: "This agent's definition is no longer available, so it can no longer use tools." };
		const mcp = /^mcp__([^_]+(?:_[^_]+)*)__/.exec(toolName)?.[1];
		const surface = compileToolSurface({
			definition: current, available: [{ name: toolName, mcpServer: mcp }], depth: meta.spawnDepth, maxDepth: this.control.limits.maxDepth, background: false, isFork: false,
		});
		return { surface, agentType: historical.agentType };
	}

	private wake(agentId: AgentId): void {
		const conversation = this.control.get(agentId);
		const undelivered = this.inbox(agentId).undelivered();
		if (conversation && nextRunInput(undelivered, this.control.queueOpen(conversation)).length === 0) {
			const parked = conversation.disposition === "parked";
			this.control.dropWake(agentId);
			if (parked) this.releaseIdleWorktree(agentId);
			return;
		}
		const pending = undelivered.filter((envelope) => !envelope.queued);
		const reservation = this.control.reserveContinuation(agentId, "wake", pending.map((envelope) => envelope.id));
		if (reservation.kind === "reserved") this.startContinuation(agentId, reservation.runId);
	}

	/** Re-signal runs under agentId whose earlier cancellation never reached them; the stop intent is already durable (re-review RR07). */
	private resendFailedStops(agentId: AgentId, fresh: readonly AgentId[]): void {
		for (const id of [...this.control.descendants(agentId), agentId]) {
			const active = this.control.get(id)?.active;
			if (!active || fresh.includes(id) || !this.cancelFailed.delete(active.runId)) continue;
			this.cancelRun(id, active.cancelRequested ?? "user");
		}
	}

	private cancelRun(agentId: AgentId, source: KilledBy): void {
		const active = this.control.get(agentId)?.active;
		if (!active) return;
		this.runAborts.get(active.runId)?.abort();
		this.runs.get(active.runId)?.handle.cancel(source);
	}

	// ---- Root delivery (plan §7, §16.10) ----

	private pendingRoot(deferReports = false) {
		const root = this.root;
		if (!root?.ready || root.generation !== this.generation || root.uiPromptOpen > 0 || !this.outbox) return;
		const notices = this.outbox.pending("root").filter(notice =>
			!deferReports || notice.passive || notice.payload.status === "needs-answer");
		const messages = this.mainInbox().undelivered().filter((envelope) => envelope.state === "pending");
		if (!notices.length && !messages.length) return;
		const entries: CustomMessageEntryDraft[] = messages.map((envelope) => ({
			type: "custom_message", customType: MAIN_MESSAGE_TYPE, display: true,
			content: `Message from agent ${envelope.from}${envelope.summary ? ` (${envelope.summary})` : ""}:\n\n${envelope.text}`,
			details: { from: envelope.from, envelopeId: envelope.id },
		}));
		for (const passive of [true, false]) {
			const group = notices.filter((notice) => notice.passive === passive);
			if (group.length) entries.push({
				type: "custom_message", customType: NOTICE_TYPE, display: true,
				content: group.map((notice) => noticeText(notice.payload)).join("\n\n"),
				details: { noticeKeys: group.map((notice) => notice.key) },
			});
		}
		return { entries, messages, notices, wake: messages.length > 0 || notices.some((notice) => !notice.passive) };
	}

	/** Recheck the journal before waiting: a wake may have arrived after the last turn's delivery batch. */
	hasPendingRootInput(): boolean {
		this.observeReceipts();
		return this.pendingRoot()?.wake === true;
	}

	/** Do not end the conversation on an empty yield with nothing left to wake it. */
	canYield(): boolean {
		if (!this.root?.ready || this.root.uiPromptOpen) return false;
		if (this.hasPendingRootInput()) return true;
		for (const agent of this.control.conversations.values()) {
			if (agent.meta.backend === "herdr" && !this.herdrAvailable()) continue;
			if (this.control.hasRootAssignment(agent)) return true;
		}
		return this.workflowSnapshots().some(task => task.status === "running");
	}

	/** Keep busy-root deliveries in the journal, not Pi's discardable steering queue. A draft isn't a receipt. */
	rootBoundary(event: TurnEndEvent | AgentBeforeSettleEvent): BoundaryResult | undefined {
		this.observeReceipts();
		// An error ends the low-level loop. Let Pi retry first, then deliver at the next successful turn or before settlement.
		if (event.type === "turn_end" && event.outcome === "error") return;
		// A tool round is independent work unless the coordinator explicitly yielded or went to sleep.
		// With a restricted tool loadout, don't withhold reports the model has no way to collect.
		const deferReports = event.type === "turn_end" && event.outcome === "completed" && event.toolResults.length > 0
			&& !event.toolResults.some(result => !result.isError && (result.toolName === "YieldToAgents" || result.toolName === "clock__sleep"))
			&& this.root?.pi.getActiveTools().includes("YieldToAgents");
		const batch = this.pendingRoot(deferReports);
		if (!batch) return;
		return {
			entries: [...event.entries, ...batch.entries],
			...(batch.wake && event.outcome !== "aborted" ? { continue: true } : {}),
		};
	}

	rootSettled(aborted: boolean): void {
		this.observeReceipts();
		// A notice can arrive after the final boundary, or the abort can skip that boundary entirely.
		void this.deliverRoot(!aborted);
	}

	private async deliverRoot(wake = true): Promise<void> {
		const root = this.root;
		if (!root?.ctx.isIdle()) return;
		const batch = this.pendingRoot();
		if (!batch) return;
		// Append the whole batch before starting at most one turn, including when Pi defers the wake until settled.
		for (const entry of batch.entries) {
			root.pi.sendMessage(entry, { triggerTurn: wake && batch.wake && entry === batch.entries.at(-1) });
		}
		for (const message of batch.messages) this.mainInbox().setState(message.id, "submitted");
		this.outbox!.mark(batch.notices.map((notice) => notice.key), "submitted");
		this.observeReceipts();
	}

	private mainMessages?: InboxStore;

	/** Durable inbox for agent → main messages in this root session. */
	private mainInbox(): InboxStore {
		if (!this.sessionId) throw new Error("The subagent engine is not bound to a session.");
		this.mainMessages ??= new InboxStore(join(sessionDir(this.deps.agentDir, this.sessionId), "main-inbox.jsonl"));
		return this.mainMessages;
	}

	/** A main-directed message is delivered once its custom_message entry is in root history. */
	private observeMainReceipts(entries: readonly { type: string; customType?: string; details?: unknown }[]): void {
		for (const entry of entries) {
			if (entry.type !== "custom_message" || entry.customType !== MAIN_MESSAGE_TYPE) continue;
			const id = (entry.details as { envelopeId?: unknown } | undefined)?.envelopeId;
			// Receipts inherited from another root (a branched or forked session) belong to that root's inbox (re-review RR09).
			if (typeof id === "string" && this.mainInbox().has(id)) this.mainInbox().setState(id, "included");
		}
	}

	/** On (re)binding: main messages submitted but never persisted go back to pending. */
	private recoverMainInbox(): void {
		for (const envelope of this.mainInbox().undelivered()) if (envelope.state === "submitted") this.mainInbox().setState(envelope.id, "pending");
	}

	// ---- Maintenance ----

	private async sweep(): Promise<void> {
		for (const conversation of this.control.evictable()) {
			// A stopped conversation stays stopped; only its live resources go.
			if (conversation.disposition !== "stopped") conversation.disposition = "evictable";
			conversation.evictAt = undefined;
			await this.backend?.dispose(conversation.meta.agentId);
			this.paneRuns.evict(conversation.meta.agentId);
		}
		void this.deliverRoot();
	}

	// ---- Helpers ----

	inbox(agentId: AgentId): InboxStore {
		let inbox = this.inboxes.get(agentId);
		if (!inbox) {
			const sessionId = this.sessionId;
			if (!sessionId) throw new Error("The subagent engine is not bound to a session.");
			inbox = new InboxStore(agentFiles(this.deps.agentDir, sessionId, agentId).inboxFile);
			this.inboxes.set(agentId, inbox);
		}
		return inbox;
	}

	private persistMeta(meta: AgentMeta): void {
		const files = agentFiles(this.deps.agentDir, meta.rootSessionId, meta.agentId);
		writeMeta(files.metaFile, meta);
	}

	private taskListId(): string {
		return this.deps.env.PI_TASK_LIST_ID?.trim() || this.sessionId!;
	}

	private modelFor(conversation: Conversation, ctx: ExtensionContext): Model<any> | undefined {
		const effective = conversation.meta.model?.effective;
		if (!effective) return ctx.model;
		const slash = effective.indexOf("/");
		return ctx.modelRegistry.find(effective.slice(0, slash), effective.slice(slash + 1)) ?? undefined;
	}

	private requireRoot(): RootBinding {
		if (!this.root) throw new Error("The subagent engine is not bound to a session.");
		return this.root;
	}

	private requireBackend(): InProcessBackend {
		if (!this.backend) throw new Error("The subagent engine backend is not ready.");
		return this.backend;
	}

	private emit(event: EngineEvent): void {
		for (const listener of this.listeners) {
			try { listener(event); } catch {}
		}
	}
}

export interface AgentSnapshot {
	agentId: AgentId;
	agentType: string;
	description: string;
	name?: string;
	backend: AgentMeta["backend"];
	disposition: string;
	running: boolean;
	runId?: RunId;
	status?: string;
	startedAt?: number;
	endedAt?: number;
	model?: string;
	effort?: string;
	depth: number;
	ownerAgentId?: AgentId;
	workflow?: NonNullable<AgentMeta["workflow"]>;
	/** Latest metered accounting for runId, detached from engine state. */
	usage?: UsageAccounting;
}

export type EngineEvent =
	/** A message or non-passive report is ready; wake a sleeping root. */
	| { type: "root-message"; agentId: AgentId; runId?: RunId }
	| { type: "spawned"; agentId: AgentId; runId: RunId; meta: AgentMeta; effortLabel?: string }
	| { type: "run-event"; agentId: AgentId; runId: RunId; event: import("./types.ts").BackendEvent }
	| { type: "settled"; agentId: AgentId; runId: RunId; outcome: RunOutcome; queuedTask?: boolean }
	| { type: "diagnostics"; agentId: AgentId; messages: string[] }
	| { type: "stopped"; agentId: AgentId }
	| { type: "stop-failed"; agentId: AgentId; runId: RunId }
	| { type: "workflow-progress"; taskId: string; runId: string; event: WorkflowProgress }
	| { type: "workflow-settled"; taskId: string; runId: string; status: string };

function error(text: string): ToolText {
	return { text, isError: true };
}

function liteModel(model: Model<any>): ModelLite {
	return { provider: model.provider, id: model.id, name: model.name };
}

/** Definition features that only an in-process child applies. */
function paneUnenforceable(definition: AgentDefinition): string | undefined {
	if (definition.skills.length > 0) return "preloaded skills";
	if (definition.hooks && Object.keys(definition.hooks).length > 0) return "hooks";
	if (definition.mcpServers?.length) return "MCP servers";
	return undefined;
}

function toolLite(tool: ToolInfo): ToolLite {
	const source = (tool as { sourceInfo?: { source?: string } }).sourceInfo?.source;
	const match = /^mcp__([^_]+(?:_[^_]+)*)__/.exec(tool.name);
	return { name: tool.name, source, mcpServer: match?.[1] };
}

function stallTimeout(env: Record<string, string | undefined>): number {
	const value = Number(env.PI_SUBAGENT_STALL_TIMEOUT_MS);
	return Number.isFinite(value) && value > 0 ? value : 600_000;
}

function looksLikeProtocolFrame(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{")) return false;
	try {
		const parsed = JSON.parse(trimmed) as { type?: unknown };
		return typeof parsed?.type === "string" && /shutdown|plan_approval|permission|mode_set/.test(parsed.type);
	} catch {
		return false;
	}
}

function sumUsage(totals: import("./types.ts").UsageTotals[]): import("./types.ts").UsageTotals {
	return totals.reduce((sum, item) => ({
		input: sum.input + item.input, output: sum.output + item.output, cacheRead: sum.cacheRead + item.cacheRead,
		cacheWrite: sum.cacheWrite + item.cacheWrite, totalTokens: sum.totalTokens + item.totalTokens, cost: sum.cost + item.cost,
	}), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 });
}

function killedOutcome(killedBy: KilledBy): RunOutcome {
	return { ...failedOutcome("Stopped before it started."), status: "killed", classification: "killed", killedBy };
}

function failedOutcome(message: string): RunOutcome {
	return {
		status: "failed", classification: "failed", resultText: "", error: message, durationMs: 0,
		usage: { billable: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 }, latestFootprint: 0, liveMetric: 0, modelTransitions: [] },
		toolStats: { toolUses: 0, byTool: {} },
	};
}

export type { NoticeRecord };
