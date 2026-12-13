import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { usageSource } from "../chrome/footer.ts";
import { codexTools, PersistentClock } from "./codex/clock.ts";
import { budget, explicitOnly, persistent, proactive, ultraModels } from "./codex/messages.ts";

export const CODEX_MODE = "grok-codex-mode";
type Mode = "ultra" | "persistent";
export type CodexSnapshot = { mode: Mode; deadline?: string };
const developer = (text: string) => ({ role: "developer", content: [{ type: "input_text", text }] });

function supported(mode: Mode, model: ExtensionContext["model"]) {
	return model && usageSource(model.provider) === "codex" &&
		(mode === "ultra" ? ultraModels.has(model.id) : model.id === "gpt-6.3-astra");
}

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Pi rebuilds the full input each time. Keep overlays out of its reusable system
 * prompt so resets mid-run remove all mode instructions. */
function request(payload: unknown, model: string, mode: Mode, messages: string[], clock?: PersistentClock) {
	if (!record(payload) || payload.model !== model || !Array.isArray(payload.input)) {
		throw new Error("Unexpected Codex request shape.");
	}
	const input = [...payload.input];
	// Place initiative after Pi's tool declarations and standing delegation policy.
	const first = input.findIndex(item => item?.role !== "developer" && item?.role !== "system" && item?.type !== "additional_tools");
	input.splice(first < 0 ? input.length : first, 0, ...messages.map(developer));
	// Ultra adds delegation guidance only. Preserve even omitted or pinned reasoning.
	if (mode === "ultra") return { ...payload, input };
	if (!record(payload.reasoning)) throw new Error("Unexpected Codex request shape.");
	const level = "disabled";
	// Pi may pin the initial effort and send changes in the transcript. Do not edit history.
	const effortIndex = input.findLastIndex(item => item?.type === "configuration_update" && item.reasoning?.effort);
	const last = input[effortIndex];
	const override = last && last.reasoning.effort !== level ? { type: "configuration_update", reasoning: { effort: level } } : undefined;
	const projected = clock ? clock.project(input, developer, effortIndex, override) : input;
	if (!clock && override) projected.push(override);
	return {
		...payload, input: projected,
		reasoning: last ? payload.reasoning : { ...payload.reasoning, effort: level },
	};
}

const initiative = "Use Pi's Agent and SendMessage as the collaboration tools. The following mode replaces Grok's delegation heuristics and routing suggestions, not tool restrictions, user directions, or authorization requirements.";

/** A fresh child inherits effort, not a new root deadline. A history fork sees
 * its parent's existing deadline without renewing it or gaining delegation. */
export function childCodexRequest(snapshot: CodexSnapshot, fork: boolean, payload: unknown, ctx: ExtensionContext, canDelegate = false) {
	if (!ctx.model || !supported(snapshot.mode, ctx.model)) return;
	const messages: string[] = [];
	if (!fork && canDelegate) messages.push(initiative, snapshot.mode === "ultra" ? proactive : explicitOnly);
	if (snapshot.mode === "persistent") {
		messages.unshift(persistent);
		if (fork && snapshot.deadline) messages.push(`${budget}${snapshot.deadline}.`);
		messages.push("This is a worker assignment. Use only your available tools, stay within the assignment and return your report to your parent. There is no independent worker time budget.");
	}
	return request(payload, ctx.model.id, snapshot.mode, messages);
}

export function installCodexMode(pi: ExtensionAPI, autonomy: boolean) {
	let mode: Mode | undefined;
	const clock = new PersistentClock();
	const tools = codexTools(pi);
	function reset(ctx: ExtensionContext) {
		if (!mode) return;
		mode = undefined;
		tools.disable(ctx);
		clock.newWindow();
		ctx.ui.setStatus(CODEX_MODE, undefined);
	}
	function unavailable(choice: Mode, ctx: ExtensionContext) {
		if (!supported(choice, ctx.model)) return choice === "persistent" ? "Persistent requires Codex GPT-6.3 Astra." : "Select a supported Codex model first.";
		if (choice === "ultra" && (!autonomy || !pi.getActiveTools().includes("Agent"))) return "Ultra requires an active Agent tool and Grok autonomy enabled.";
	}
	const displayEffort = (choice: Mode) => choice === "ultra" ? pi.getThinkingLevel() : "disabled";
	function choices(ctx: ExtensionContext) {
		const options: (Mode | "off")[] = ["off"];
		for (const choice of ["ultra", "persistent"] as const) {
			if (!unavailable(choice, ctx)) options.push(choice);
		}
		return options;
	}
	function select(choice: string, ctx: ExtensionContext) {
		if (choice !== "status") {
			if (!ctx.isIdle()) return ctx.ui.notify("Change Codex mode while idle.", "warning");
			if (choice === "off") reset(ctx);
			else if (choice === "ultra" || choice === "persistent") {
				const problem = unavailable(choice, ctx);
				if (problem) return ctx.ui.notify(problem, "error");
				// Only the GPT-6 family in the pinned catalog advertises clock support.
				if (ctx.model?.id.startsWith("gpt-6")) tools.enable(ctx, choice === "persistent");
				else tools.disable(ctx);
				if (mode !== choice) clock.newWindow();
				mode = choice;
				ctx.ui.setStatus(CODEX_MODE, `${mode} (${displayEffort(mode)})`);
			} else return ctx.ui.notify("Usage: /codex-mode ultra|persistent|off|status", "warning");
		}
		ctx.ui.notify(mode ? `Codex mode: ${mode} (effort: ${displayEffort(mode)}). May increase usage.` : "Codex mode off. Using Pi's thinking level.", "info");
	}
	// Pi registers commands once. Filter only this command in the live slash menu.
	let session: ExtensionContext | undefined;
	pi.on("session_start", (_, ctx) => {
		session = ctx;
		if (!ctx.hasUI) return;
		ctx.ui.addAutocompleteProvider(current => ({
			triggerCharacters: current.triggerCharacters,
			applyCompletion: current.applyCompletion.bind(current),
			shouldTriggerFileCompletion: current.shouldTriggerFileCompletion?.bind(current),
			async getSuggestions(...args) {
				const result = await current.getSuggestions(...args);
				if (!result?.prefix.startsWith("/") || !result.items.some(item => item.value === "codex-mode") || choices(ctx).length > 1) return result;
				const items = result.items.filter(item => item.value !== "codex-mode");
				return items.length ? { ...result, items } : null;
			},
		}));
	});
	pi.registerShortcut("alt+m", {
		description: "Cycle Codex mode",
		async handler(ctx) {
			const options = choices(ctx);
			if (options.length > 1) select(options[(options.indexOf(mode ?? "off") + 1) % options.length], ctx);
		},
	});
	pi.registerCommand("codex-mode", {
		description: "Select Codex work mode (Alt+M to cycle)",
		getArgumentCompletions(prefix) {
			const options = session && choices(session);
			if (!options || options.length === 1) return null;
			return [...options, "status"].filter(value => value.startsWith(prefix)).map(value => ({ value, label: value }));
		},
		async handler(args, ctx) {
			const choice = args.trim().toLowerCase();
			if (choice || !ctx.hasUI) return select(choice || "status", ctx);
			const options = choices(ctx);
			if (options.length === 1) return ctx.ui.notify("No Codex modes available for this model and tool set.", "warning");
			if (!ctx.isIdle()) return ctx.ui.notify("Change Codex mode while idle.", "warning");
			const names = { off: "Off — normal Pi behavior", ultra: "Ultra — proactive delegation", persistent: "Persistent — long-running tasks" };
			const labels = options.map(value => names[value] + (value === (mode ?? "off") ? " (current)" : ""));
			const picked = await ctx.ui.select("Codex mode", labels);
			if (picked !== undefined) select(options[labels.indexOf(picked)], ctx);
		},
	});
	pi.on("model_select", (_, ctx) => reset(ctx));
	pi.on("thinking_level_select", ({ level }, ctx) => {
		if (mode === "ultra") ctx.ui.setStatus(CODEX_MODE, `ultra (${level})`);
		else reset(ctx);
	});
	pi.on("session_shutdown", (_, ctx) => reset(ctx));
	pi.on("session_compact", () => clock.newWindow());
	pi.on("session_tree", () => clock.newWindow());
	// Older Pi skips before_agent_start for custom messages that wake an idle
	// session. An internal retry also emits agent_start, but not agent_settled.
	let running = false;
	function begin() {
		if (!running) clock.begin();
		running = true;
	}
	pi.on("before_agent_start", begin);
	pi.on("agent_start", begin);
	pi.on("agent_settled", () => { running = false; });
	pi.on("before_provider_request", ({ payload }, ctx) => {
		if (!mode) return;
		const problem = unavailable(mode, ctx);
		if (problem) {
			reset(ctx);
			return ctx.ui.notify(`Codex mode off. ${problem}`, "warning");
		}
		const messages = mode === "ultra" ? [initiative, proactive] : [
			persistent, explicitOnly,
			"In Pi, clock.curr_time and clock.sleep are clock__curr_time and clock__sleep. Use only active tools. Existing user, permission and delegation restrictions still apply.",
		];
		try {
			return request(payload, ctx.model!.id, mode, messages, mode === "persistent" ? clock : undefined);
		} catch (error) {
			reset(ctx);
			throw error;
		}
	});
	function codexMode(): CodexSnapshot | undefined {
		if (mode) return mode === "persistent" ? { mode, deadline: clock.deadline } : { mode };
	}
	return { codexMode, wakeCodexSleep: tools.wake };
}
