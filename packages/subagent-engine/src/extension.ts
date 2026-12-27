// Root wiring: one engine per Pi extension runtime. Inside a child session this factory does nothing; children get the
// child installer from their parent's engine instead (plan §0).
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir, ModelRuntime, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inChildContext } from "./child-context.ts";
import { installDelegationGuidance, childInstaller } from "./child-installer.ts";
import { delegationLimits } from "./delegation-limits.ts";
import { Engine, forkEnabledByEnv, ROOT_CALLER, type EngineDeps } from "./engine.ts";
import { builtInDefinitions } from "./definitions/builtins.ts";
import type { PolicyInput } from "./policy/text.ts";
import { installSpawnApi } from "./spawn-api.ts";
import { registerWorkflowTool } from "./workflow-tool.ts";
import type { AgentDefinition } from "./types.ts";
import { registerCompatAliases, registerEngineTools } from "./tools.ts";
import { registerTaskTools } from "./tasks/tools.ts";
import { canonicalAgentType } from "./definitions/names.ts";
import { taskHooks } from "./hook-integration.ts";
import { installClaudeMemory, type ClaudeMemoryOptions } from "./claude-memory/recall.ts";

export interface SubagentEngineOptions extends Partial<EngineDeps> {
	autonomy?: "positive" | "explicit";
	/** A Herdr pane backend will be attached (engine.attachHerdr); exposes pane parameters on Agent. */
	panes?: boolean;
	/** Host-supplied discovery and launch guidance appended to the root Agent tool. */
	paneGuidance?: string;
	/** Called with the engine once created (integrations, tests). */
	onEngine?: (engine: Engine) => void;
	/** Recall from Claude Code's memory (read-only); `false` turns recall off. The write guard is always installed. */
	claudeMemory?: ClaudeMemoryOptions | false;
}

/**
 * An engine kept from a version before `refuseLaunch` has the reason in its deps by now, but never asks for it. Every launch
 * (root, child, workflow, skill, extension) calls `spawn` on this object, so the question goes in front of it, once.
 */
function judgeLaunches(engine: Engine): void {
	if (engine.judgesLaunches) return;
	const spawn = engine.spawn.bind(engine);
	engine.spawn = async (params, caller, invocation) => {
		const refused = invocation.internal || invocation.origin === "user" ? undefined
			: engine["deps"].refuseLaunch?.({ agentType: canonicalAgentType(params.subagent_type?.trim() || "general-purpose"), machine: params.machine?.trim() || undefined });
		return refused ? { text: refused, isError: true } : spawn(params, caller, invocation);
	};
	engine.judgesLaunches = true;
}

export { inChildContext } from "./child-context.ts";
export { Engine } from "./engine.ts";

// ---- Live-session broker (plan §17.11) ----
// Extensions reload with a fresh module cache, so the broker lives on globalThis under a versioned key. A runtime that
// does not adopt a parked engine within the grace period shuts it down, so children never leak.

const BROKER_KEY = Symbol.for("subagent-engine.broker.v1");
const ADOPTION_GRACE_MS = 30_000;

interface BrokerEntry {
	engine: Engine;
	timer: ReturnType<typeof setTimeout>;
}

function broker(): Map<string, BrokerEntry> {
	const host = globalThis as Record<symbol, unknown>;
	host[BROKER_KEY] ??= new Map<string, BrokerEntry>();
	return host[BROKER_KEY] as Map<string, BrokerEntry>;
}

function parkInBroker(sessionId: string, engine: Engine): void {
	const entries = broker();
	const previous = entries.get(sessionId);
	if (previous && previous.engine !== engine) {
		clearTimeout(previous.timer);
		void previous.engine.shutdownRoot("quit");
	}
	const timer = setTimeout(() => {
		if (entries.get(sessionId)?.engine !== engine) return;
		entries.delete(sessionId);
		void engine.shutdownRoot("quit");
	}, ADOPTION_GRACE_MS);
	timer.unref?.();
	entries.set(sessionId, { engine, timer });
}

function adoptFromBroker(sessionId: string): Engine | undefined {
	const entries = broker();
	const entry = entries.get(sessionId);
	if (!entry) return undefined;
	entries.delete(sessionId);
	clearTimeout(entry.timer);
	return entry.engine;
}

export function createSubagentEngine(options: SubagentEngineOptions = {}) {
	return async (pi: ExtensionAPI): Promise<void> => {
		if (inChildContext()) return;
		const env = options.env ?? process.env;
		const agentDir = options.agentDir ?? getAgentDir();
		const limits = options.limits ?? delegationLimits(env, agentDir);
		const offer = (definitions: AgentDefinition[]): PolicyInput["offered"] =>
			definitions.map((definition) => ({ agentType: definition.agentType, description: definition.description, tools: definition.tools }));
		// Seed the offered set until the first successful definition refresh.
		let offered = offer(builtInDefinitions({ forkEnabled: forkEnabledByEnv(env), claudeCode: Boolean(options.panes) }));
		const policy = (): PolicyInput => ({
			autonomy: options.autonomy ?? (env.PI_SUBAGENT_AUTONOMY === "explicit" ? "explicit" : "positive"),
			forkEnabled: engine.forkEnabled(),
			offered,
			exploreAvailable: offered.some((agent) => agent.agentType === "explore"),
			claudeModels: options.claudeModels,
		});
		const aliases = env.PI_SUBAGENT_ALIASES === "1";
		const installChild = options.childInstaller ?? childInstaller(policy, aliases);
		const create = (): Engine => {
			const created = new Engine({
				env, agentDir, limits, homeDir: options.homeDir ?? homedir(), now: options.now, onSessionCreated: options.onSessionCreated, paneDefault: options.paneDefault,
				agentDefaults: options.agentDefaults, claudeModels: options.claudeModels,
				modelRuntime: options.modelRuntime ?? (() => ModelRuntime.create({
					authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), modelsStorePath: join(agentDir, "models-store.json"),
				})),
				childInstaller: installChild, snapshotChildRequest: options.snapshotChildRequest, refuseLaunch: options.refuseLaunch,
				taskHooks: options.taskHooks ?? ((owner) => taskHooks(owner.hookEnvironment(), () => owner.rootHookContext())),
			});
			options.onEngine?.(created);
			return created;
		};
		let engine = create();
		registerEngineTools(pi, () => engine, ROOT_CALLER, { policy, panes: options.panes, paneDefault: options.paneDefault, paneGuidance: options.paneGuidance });
		if (aliases) registerCompatAliases(pi, () => engine, ROOT_CALLER);
		if (env.PI_SUBAGENT_TASKS !== "0") registerTaskTools(pi, { store: () => engine.taskStore(), caller: {} });
		if (limits.workflowsEnabled) registerWorkflowTool(pi, () => engine.workflows());
		installClaudeMemory(pi, { env, home: options.homeDir ?? homedir(), ...(options.claudeMemory === false ? { guardOnly: true } : options.claudeMemory) });
		pi.events.on("grok:runtime-limits:query", (data) => {
			const request = data as { reply?: unknown } | undefined;
			if (typeof request?.reply === "function") request.reply({ ...engine.control.limits, workflowsEnabled: limits.workflowsEnabled });
		});

		const refreshOffered = async (): Promise<PolicyInput["offered"]> => {
			try {
				const skills = engine.modelSkills().map((skill) => ({ agentType: `skill:${skill.name}`, description: skill.description, tools: skill.allowedTools }));
				offered = [...offer((await engine.definitions()).list), ...skills];
			} catch {}
			return offered;
		};

		pi.on("session_start", async (event, ctx) => {
			const sessionId = ctx.sessionManager.getSessionId();
			// Reload handover: adopt the engine (and its live children) the previous runtime parked in the broker.
			const adopted = adoptFromBroker(sessionId);
			if (adopted) {
				engine = adopted;
				// Admission reads this object for every spawn, including in children preserved across /reload.
				Object.assign(adopted.control.limits, { maxDepth: limits.maxDepth, maxConcurrent: limits.maxConcurrent });
				adopted.rebindRuntime({
					limits,
					childInstaller: installChild, snapshotChildRequest: options.snapshotChildRequest, refuseLaunch: options.refuseLaunch,
					taskHooks: options.taskHooks ?? ((owner) => taskHooks(owner.hookEnvironment(), () => owner.rootHookContext())),
					paneDefault: options.paneDefault,
					agentDefaults: options.agentDefaults, claudeModels: options.claudeModels,
				});
				judgeLaunches(adopted);
				// Integrations (activity panel) must follow the adopted engine, not the fresh one this runtime created.
				options.onEngine?.(adopted);
			}
			else if (engine.sessionId && engine.sessionId !== sessionId) engine = create();
			await engine.bindRoot(pi, ctx);
			await refreshOffered();
			void event;
		});
		pi.on("session_shutdown", async (event) => {
			if (event.reason === "reload" && engine.sessionId) {
				engine.detachRoot();
				parkInBroker(engine.sessionId, engine);
				return;
			}
			await engine.shutdownRoot(event.reason);
		});
		installDelegationGuidance(pi, policy, async () => {
			// A pane has its own profile and starts at depth one, even when its parent allowed Agent.
			if (engine.inPaneChild && engine.control.limits.maxDepth <= 1) return undefined;
			return refreshOffered();
		});
		// The user runs a context:fork skill as an agent with /skill:<name> [arguments] (plan §16.9). Only genuine user input
		// counts; prompts from extensions or the engine never reach this route.
		pi.on("input", async (event, ctx) => {
			if (event.source !== "interactive") return { action: "continue" as const };
			const match = /^\/skill:([A-Za-z0-9._-]+)(?:\s+([\s\S]*))?$/.exec(event.text.trim());
			if (!match) return { action: "continue" as const };
			const known = engine.userForkSkill(match[1]);
			if (!known) return { action: "continue" as const };
			const result = await engine.spawn({ description: `Skill ${match[1]}`, prompt: match[2] ?? "", subagent_type: `skill:${match[1]}`, run_in_background: true },
				ROOT_CALLER, { toolCallId: `user-skill-${Date.now()}`, ctx, origin: "user" });
			if (ctx.hasUI) ctx.ui.notify(result.isError ? result.text : `Started skill agent: ${match[1]}`, result.isError ? "error" : "info");
			return { action: "handled" as const };
		});
		installSpawnApi(pi, () => engine);
		pi.on("ui_prompt_start", () => engine.notePrompt(true));
		pi.on("ui_prompt_end", () => engine.notePrompt(false));
		pi.on("message_end", (event) => {
			const message = event.message as { role?: string; usage?: { output?: number } };
			if (message.role === "assistant") engine.noteRootOutputTokens(message.usage?.output ?? 0);
			engine.observeReceipts();
		});
		// A /reload can adopt a live engine from before boundary delivery was installed.
		pi.on("turn_end", (event) => engine.rootBoundary ? engine.rootBoundary(event) : engine.observeReceipts());
		pi.on("agent_before_settle", (event) => engine.rootBoundary?.(event));
		pi.on("agent_settled", (event) => engine.rootSettled ? engine.rootSettled(event.aborted) : engine.observeReceipts());
	};
}
