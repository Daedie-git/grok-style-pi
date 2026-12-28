import { SettingsManager, type ExtensionAPI, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { inChildContext } from "../packages/subagent-engine/src/child-context.ts";
import { defaultFeatures, loadFeatures, installFeatureSettings, type Features } from "../src/extension/features.ts";
import { loadStyleColors, useStyleColors } from "../src/chrome/style-colors.ts";
import { createGrokStyleExtension } from "../src/extension.ts";
import { bashOptions, loadToolOptions } from "../src/tools/settings.ts";
import { installActivityPanel } from "../src/activity/panel.ts";
import { registerStyledCodemode } from "../src/tools/codemode.ts";
import { installSteeringInbox } from "../src/steering/inbox.ts";
import { installCodexMode } from "../src/extension/codex-mode.ts";
import { restoreHostLibraryPath } from "../src/extension/host-library-path.ts";
import { installFastMode } from "../src/extension/fast-mode.ts";
import { installScratchAdvice, installToolGuard } from "../src/extension/tool-guard.ts";

type PiObjects = Pick<typeof import("@earendil-works/pi-coding-agent"), "CustomEditor" | "createReadToolDefinition" | "createBashToolDefinition" | "createPowerShellToolDefinition" | "createEditToolDefinition" | "createWriteToolDefinition" | "createGrepToolDefinition" | "createFindToolDefinition" | "createLsToolDefinition"> & { createCodemodeExtension?: () => ExtensionFactory };
export type InstallDeps = { loadAgent?: () => Promise<PiObjects>; features?: Features };

/** Each alternative entrypoint installs one core runtime and shares its rendering hooks. */
export async function installGrokStyle(pi: ExtensionAPI, deps: InstallDeps = {}) {
	const loadAgent = deps.loadAgent ?? (() => import("@earendil-works/pi-coding-agent"));
	if (inChildContext()) {
		if (process.platform !== "win32") {
			installScratchAdvice(pi);
			// In-process children inherit the live parent's environment, not its Bash spawn hook.
			pi.on("session_start", async (_event, ctx) => {
				if (!pi.getAllTools().some(tool => tool.name === "bash" && tool.sourceInfo.source === "builtin")) return;
				const agent = await loadAgent();
				pi.registerTool(agent.createBashToolDefinition(ctx.cwd, bashOptions(SettingsManager.inMemory(pi.getSettings()))));
			});
		}
		return { runtime: { styleTool: <T>(tool: T): T => tool }, features: { ...defaultFeatures }, activity: undefined, codexMode: undefined, wakeCodexSleep: undefined };
	}
	restoreHostLibraryPath();
	const agent = await loadAgent();
	const features = deps.features ?? loadFeatures();
	useStyleColors(loadStyleColors());
	installFeatureSettings(pi);
	installFastMode(pi);
	const modes = installCodexMode(pi, features.autonomy);
	installToolGuard(pi);
	installSteeringInbox(pi);
	const activity = features.activity ? installActivityPanel(pi) : undefined;
	const runtime = createGrokStyleExtension(pi, {
		features,
		wrapTool: activity?.wrapTool,
		CustomEditor: agent.CustomEditor,
		getToolOptions: loadToolOptions,
		tools: {
			read: agent.createReadToolDefinition,
			bash: agent.createBashToolDefinition,
			powershell: agent.createPowerShellToolDefinition,
			edit: agent.createEditToolDefinition,
			write: agent.createWriteToolDefinition,
			grep: agent.createGrepToolDefinition,
			find: agent.createFindToolDefinition,
			ls: agent.createLsToolDefinition,
		},
	});
	// Older Pi releases have no codemode factory. Do not construct it when styling is off.
	const codemode = (agent as PiObjects).createCodemodeExtension;
	if (features.toolStyling && codemode) await registerStyledCodemode(pi, codemode(), true, runtime.styleTool);
	return { runtime, features, activity, ...modes };
}
