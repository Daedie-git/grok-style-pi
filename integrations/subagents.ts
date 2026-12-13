import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { installGrokStyle, type InstallDeps } from "../extensions/install.ts";
import { childCodexRequest } from "../src/extension/codex-mode.ts";
import type { ToolTransform } from "../src/tools/register-extension.ts";
import { createHerdrSubagents, type HerdrSubagentOptions } from "../packages/herdr-subagents/src/herdr/extension.ts";
import type { HerdrBackendHandle } from "../packages/herdr-runner/src/backend.ts";
import { HerdrBackendAdapter } from "../packages/subagent-engine/src/backends/herdr.ts";
import type { Engine } from "../packages/subagent-engine/src/engine.ts";
import { createSubagentEngine, inChildContext, type SubagentEngineOptions } from "../packages/subagent-engine/src/extension.ts";
import { selectSubagentRuntime, withoutTerminalHost } from "../src/subagents/runtime.ts";
import { registerStyledSubagents } from "../src/subagents/result-style.ts";
import { createHerdrNotificationRenderer } from "../src/subagents/notification-style.ts";
import { loadClaudeModels, loadSubagentSettings } from "../src/subagents/settings.ts";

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
	await registerStyledSubagents(pi, herdr ? load.herdr : load.current, styling, styleTool, herdr);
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
			snapshotChildRequest() {
				const snapshot = codexMode?.();
				if (!snapshot) return options.engine?.snapshotChildRequest?.();
				return {
					effortLabel: snapshot.mode,
					// Fresh conversations have no root budget to pass on to their own forks.
					apply: ({ isFork, nested, canDelegate }, payload, ctx) =>
						childCodexRequest(nested ? { mode: snapshot.mode } : snapshot, isFork, payload, ctx, canDelegate),
				};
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
		if (inHerdr && features.toolStyling) pi.registerMessageRenderer("herdr-subagent-notification", createHerdrNotificationRenderer());
	};
}

/** Load instead of the default Grok extension, never alongside it. */
export default createGrokSubagents();

const unavailable: ExtensionFactory = () => {
	throw new Error("Subagent runtime was selected without its factory");
};
