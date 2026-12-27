import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { installGrokStyle, type InstallDeps } from "../extensions/install.ts";
import { childCodexRequest } from "../src/extension/codex/child.ts";
import { registerToolExtension, type ToolTransform } from "../src/tools/register-extension.ts";
import { createHerdrSubagents, type HerdrSubagentOptions } from "../packages/herdr-subagents/src/herdr/extension.ts";
import type { HerdrBackendHandle } from "../packages/herdr-runner/src/backend.ts";
import { installSkillPrompt } from "../packages/subagent-engine/src/skill-prompt.ts";
import { HerdrBackendAdapter } from "../packages/subagent-engine/src/backends/herdr.ts";
import { canonicalAgentType } from "../packages/subagent-engine/src/definitions/names.ts";
import type { Engine } from "../packages/subagent-engine/src/engine.ts";
import { createSubagentEngine, inChildContext, type SubagentEngineOptions } from "../packages/subagent-engine/src/extension.ts";
import { selectSubagentRuntime, withoutTerminalHost } from "../src/subagents/runtime.ts";
import { announcesFurycrew, countRefusal, FURYCREW_INSTEAD, furycrewRunsLocalAgents } from "../packages/herdr-runner/src/local-agents.ts";
import { registerStyledSubagents } from "../src/subagents/result-style.ts";
import { createHerdrNotificationRenderer } from "../src/subagents/notification-style.ts";
import { loadClaudeModels, loadSubagentSettings } from "../src/subagents/settings.ts";

/** What stays with Pi's own agents while furycrew runs the local ones. */
const REVIEWS = ["review", "adversarial-reviewer"];
const ONLY = `Only for reviews (subagent_type ${REVIEWS.join(" or ")}) and, with machine, for work on other machines. ${FURYCREW_INSTEAD}`;

/** Why a new agent, or a workflow of them (no type), is refused while the user's switch says furycrew. */
export function refusedLaunch({ agentType, machine }: { agentType?: string; machine?: string }, env: NodeJS.ProcessEnv): string | undefined {
	if (machine || (agentType && REVIEWS.includes(agentType)) || !furycrewRunsLocalAgents(env)) return undefined;
	countRefusal("pi", agentType ? "Agent" : "Workflow", env);
	return ONLY;
}

export async function loadSubagentExtension(
	pi: ExtensionAPI,
	env: NodeJS.ProcessEnv,
	load: { herdr: ExtensionFactory; current: ExtensionFactory },
	styling: boolean,
	styleTool?: ToolTransform,
) {
	const herdr = selectSubagentRuntime(env) !== "engine";
	if (styling) {
		for (const type of herdr ? ["herdr-subagent-notification"] : ["subagent-notification", "subagent-message", "agent-message", "subagent-stop-feedback"]) {
			pi.registerMessageRenderer(type, createHerdrNotificationRenderer());
		}
	}
	// The model reads this before its first launch; `refusedLaunch` decides at each one.
	const described: ExtensionFactory = announcesFurycrew(env)
		? (target) => registerToolExtension(target, herdr ? load.herdr : load.current, tool => {
			const notice = tool.name === "Agent" ? ONLY : ["Workflow", "RunWorkflow"].includes(tool.name) ? `Off. ${FURYCREW_INSTEAD}` : undefined;
			return notice ? { ...tool, description: `${notice}\n\n${tool.description}` } : tool;
		})
		: herdr ? load.herdr : load.current;
	await registerStyledSubagents(pi, described, styling, styleTool, herdr);
}

/** Preserve the implicit remote worker path of existing combined installations. */
export function herdrIntegrationEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return {
		...env,
		GROK_HERDR_REMOTE_PACKAGE: env.GROK_HERDR_REMOTE_PACKAGE || fileURLToPath(new URL("..", import.meta.url)),
	};
}

/** The same entrypoint with injectable engine services for embedding and offline SDK tests. */
export function createGrokSubagents(options: {
	engine?: SubagentEngineOptions; style?: InstallDeps; env?: NodeJS.ProcessEnv;
	herdr?: Omit<HerdrSubagentOptions, "env" | "mode" | "onBackend">;
} = {}): ExtensionFactory {
	return async (pi) => {
		if (inChildContext()) return;
		const { runtime, features, activity, codexMode, wakeCodexSleep } = await installGrokStyle(pi, options.style);
		const env = options.env ?? process.env;
		const inHerdr = selectSubagentRuntime(env) !== "engine";
		// Inside Herdr, the TUI or the app, the engine stays the runner; Herdr becomes its pane backend for general-purpose
		// agents (the `panes` feature) and for calls that ask for a pane, a saved machine or the Claude Code runtime. Its
		// headless mode also keeps this Pi working as a pane child (child lifecycle, tool scope) for parents that launch it.
		let current: Engine | undefined;
		let unsubscribe: (() => void) | undefined;
		pi.on("tool_call", event => {
			if (event.toolName === "clock__sleep" && codexMode?.() && current?.hasPendingRootInput()) wakeCodexSleep?.();
		});
		pi.on("tool_call", event => {
			const { machine, subagent_type } = event.input as { machine?: string; subagent_type?: string };
			// The engine judges agents itself. One that a /reload kept from an older version cannot, so what the model asks for
			// is judged here; only its children that already run can still start agents, until they finish.
			const reason = ["Workflow", "RunWorkflow"].includes(event.toolName) ? refusedLaunch({}, env)
				: event.toolName === "Agent" && current && !current.judgesLaunches
					? refusedLaunch({ agentType: canonicalAgentType(subagent_type?.trim() || "general-purpose"), machine: machine?.trim() }, env) : undefined;
			return reason ? { block: true, reason } : undefined;
		});
		pi.on("session_shutdown", () => { unsubscribe?.(); unsubscribe = undefined; });
		let handle: HerdrBackendHandle | undefined;
		let detach: (() => void) | undefined;
		const connect = () => {
			if (!current || !handle) return;
			detach?.();
			detach = current.attachHerdr(new HerdrBackendAdapter(handle));
		};
		if (inHerdr) {
			await createHerdrSubagents({ ...options.herdr, env: herdrIntegrationEnvironment(env), mode: "backend", onBackend(created) { handle = created; connect(); } })(pi);
		}
		const claudeMemory = options.engine?.claudeMemory;
		const settingsPath = options.engine?.agentDir ? join(options.engine.agentDir, "grok-style.json") : undefined;
		const engine = createSubagentEngine({
			...options.engine,
			refuseLaunch: launch => refusedLaunch(launch, env),
			snapshotChildRequest() {
				const snapshot = codexMode?.();
				if (!snapshot) return options.engine?.snapshotChildRequest?.();
				return { effortLabel: snapshot.mode, apply: childCodexRequest(snapshot) };
			},
			agentDefaults: options.engine?.agentDefaults ?? loadSubagentSettings(settingsPath),
			claudeModels: options.engine?.claudeModels ?? loadClaudeModels(settingsPath),
			// The Grok `claudeMemory` switch turns Claude memory recall on or off; Pi never writes memory either way.
			claudeMemory: claudeMemory === false ? false : { ...claudeMemory, enabled: () => features.claudeMemory && (claudeMemory?.enabled?.() ?? true) },
			panes: inHerdr || options.engine?.panes,
			paneGuidance: inHerdr ? handle?.machineGuidance : options.engine?.paneGuidance,
			paneDefault: options.engine?.paneDefault ?? (inHerdr && features.panes),
			autonomy: features.autonomy ? "positive" : "explicit",
			onEngine(created) {
				unsubscribe?.();
				unsubscribe = created.subscribe(event => { if (event.type === "root-message") wakeCodexSleep?.(); });
				activity?.attachEngine(created);
				current = created;
				connect();
				options.engine?.onEngine?.(created);
			},
		});
		await loadSubagentExtension(pi, withoutTerminalHost(env), { herdr: unavailable, current: engine }, features.toolStyling, runtime.styleTool);
		// Run after Herdr's pane child has narrowed its active tools.
		installSkillPrompt(pi);
		if (inHerdr && features.toolStyling) pi.registerMessageRenderer("herdr-subagent-notification", createHerdrNotificationRenderer());
	};
}

/** Load instead of the default Grok extension, never alongside it. */
export default createGrokSubagents();

const unavailable: ExtensionFactory = () => {
	throw new Error("Subagent runtime was selected without its factory");
};
