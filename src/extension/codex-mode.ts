import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { usageSource } from "../chrome/footer.ts";
import { codexTools, PersistentClock } from "./codex/clock.ts";
import { budget, explicitOnly, persistent, proactive, ultraModels } from "./codex/messages.ts";

export const CODEX_MODE = "grok-codex-mode";
type Mode = "ultra" | "persistent";
export type CodexSnapshot = { mode: Mode; deadline?: string };
const developer = (text: string) => ({ role: "developer", content: [{ type: "input_text", text }] });

export function supported(mode: Mode, model: ExtensionContext["model"]) {
	return model && usageSource(model.provider) === "codex" &&
		(mode === "ultra" ? ultraModels.has(model.id) : model.id === "gpt-6.3-astra");
}

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Project mode changes onto Pi's rebuilt transcript without editing prior wire items. */
export function request(payload: unknown, model: string, mode: Mode | undefined, messages: string[], clock: PersistentClock, worker = false) {
	if (!record(payload) || payload.model !== model || !Array.isArray(payload.input)) {
		throw new Error("Unexpected Codex request shape.");
	}
	// A preceding hook can block a request by aborting and returning empty input.
	// Never repopulate it or let it replace the last valid history boundary.
	if (payload.input.length === 0) return payload;
	const initial = record(payload.reasoning) ? payload.reasoning.effort : undefined;
	if (mode === "persistent" && typeof initial !== "string") throw new Error("Missing Codex reasoning effort.");
	const index = payload.input.findLastIndex(item => item?.type === "configuration_update" && item.reasoning?.effort);
	const { input, baseline } = clock.project(payload.input, { developer, mode, messages, worker,
		initial: typeof initial === "string" ? initial : undefined, effortIndex: index, updated: payload.input[index]?.reasoning?.effort });
	if (!mode && !clock.hasHistory) return payload;
	if (!baseline || baseline === initial || !record(payload.reasoning)) return { ...payload, input };
	return { ...payload, input, reasoning: { ...payload.reasoning, effort: baseline } };
}

export const initiative = "Use Pi's Agent and SendMessage as the collaboration tools. The following mode replaces Grok's delegation heuristics and routing suggestions, not tool restrictions, user directions, or authorization requirements.";

function instructions(mode: Mode | undefined) {
	if (!mode) return [];
	return mode === "ultra" ? [initiative, proactive] : [persistent, explicitOnly,
		"In Pi, clock.curr_time and clock.sleep are clock__curr_time and clock__sleep. Use only active tools. Existing user, permission and delegation restrictions still apply."];
}

// Native compaction serializes a separate transcript, bypassing before_provider_request.
// A read-only snapshot must not advance the sampling clock, even on failed attempts.
export function exposeCompactionMode(events: ExtensionAPI["events"], clock: PersistentClock,
	current: () => { mode: Mode; messages: string[] } | undefined, worker = false) {
	events.on("codex-compaction:mode", query => {
		const state = current();
		if ((state || clock.hasHistory) && record(query) && typeof query.accept === "function") {
			const messages = state?.messages ?? [];
			const persistent = state?.mode === "persistent";
			query.accept({
				messages: persistent && !worker ? [...messages, `${budget}${clock.deadline}.`] : messages,
				baseline: clock.requestEffort, persistent,
				replay(payload: { model: string; input: unknown[] }) {
					const copy = clock.copyFor(payload.input);
					if (copy) return request(payload, payload.model, state?.mode, messages, copy, worker);
				},
			});
		}
	});
}

export function installCodexMode(pi: ExtensionAPI, autonomy: boolean) {
	let mode: Mode | undefined;
	const clock = new PersistentClock();
	const tools = codexTools(pi);
	function reset(ctx: ExtensionContext) {
		if (!mode) return;
		mode = undefined;
		tools.disable(ctx);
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
	pi.on("model_select", (_, ctx) => { reset(ctx); clock.newWindow(); });
	pi.on("thinking_level_select", ({ level }, ctx) => {
		if (mode === "ultra") ctx.ui.setStatus(CODEX_MODE, `ultra (${level})`);
		else reset(ctx);
	});
	pi.on("session_shutdown", (_, ctx) => { reset(ctx); clock.newWindow(); });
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
	exposeCompactionMode(pi.events, clock, () => {
		if (!mode) return;
		return { mode, messages: instructions(mode) };
	});
	pi.on("before_provider_request", ({ payload }, ctx) => {
		if (!mode && !clock.hasHistory) return;
		const problem = mode && unavailable(mode, ctx);
		if (problem) {
			reset(ctx);
			ctx.ui.notify(`Codex mode off. ${problem}`, "warning");
			if (!clock.hasHistory) return;
		}
		try {
			return request(payload, ctx.model!.id, mode, instructions(mode), clock);
		} catch (error) {
			// Pi reports hook exceptions but otherwise sends the original request.
			ctx.abort();
			reset(ctx);
			throw error;
		}
	});
	function codexMode(): CodexSnapshot | undefined {
		if (mode) return mode === "persistent" ? { mode, deadline: clock.deadline } : { mode };
	}
	return { codexMode, wakeCodexSleep: tools.wake };
}
