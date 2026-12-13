import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { usageSource } from "../chrome/footer.ts";

export const CODEX_MODE = "grok-codex-mode";
// Codex 0.177.4 maps Ultra to multi_agent_reasoning_effort on these models.
// Neither mode name is a Responses API reasoning effort.
const ultraModels = new Set(["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-astra"]);
const effort = { ultra: "xhigh", persistent: "disabled" } as const;
type Mode = keyof typeof effort;
const guidance = {
	ultra: "Proactively use Agent for independent work whenever parallel execution can save time or improve quality. Keep the critical path moving yourself, verify results and integrate them. Respect the user's directions and all delegation limits; do not manufacture work for agents.",
	persistent: "Work through all active requests to their verified outcomes. Follow long-running operations to completion, investigate failures and try alternatives. Answer questions and report milestones while continuing unfinished work unless redirected. Before finishing, consider what you would do if asked to keep going. Take meaningful in-scope steps to improve or verify the result and reassess. For requested monitoring, wait between checks until the stopping condition. Do not create automations, expand permissions or invent unrelated work. Stop on cancellation, a real blocker requiring user input, or verified completion. Respect user time limits.",
};

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

export function installCodexMode(pi: ExtensionAPI, autonomy: boolean) {
	let mode: Mode | undefined;
	let windowStart = 0;
	const reset = (ctx: ExtensionContext) => {
		if (!mode) return;
		mode = undefined;
		ctx.ui.setStatus(CODEX_MODE, undefined);
	};
	function unavailable(choice: Mode, ctx: ExtensionContext) {
		const model = ctx.model;
		if (!model || usageSource(model.provider) !== "codex" || !ultraModels.has(model.id)) return "Select a supported Codex model first.";
		if (choice === "persistent" && model.id !== "gpt-6.3-astra") return "Persistent requires Codex GPT-6.3 Astra.";
		if (choice === "ultra" && (!autonomy || !pi.getActiveTools().includes("Agent"))) return "Ultra requires an active Agent tool and Grok autonomy enabled.";
	}
	pi.registerCommand("codex-mode", {
		description: "Codex work mode for this session: ultra, persistent, off or status",
		getArgumentCompletions: prefix => ["ultra", "persistent", "off", "status"].filter(value => value.startsWith(prefix)).map(value => ({ value, label: value })),
		async handler(args, ctx) {
			const choice = args.trim().toLowerCase();
			if (choice && choice !== "status") {
				if (!ctx.isIdle()) return ctx.ui.notify("Change Codex mode while idle.", "warning");
				if (choice === "off") reset(ctx);
				else if (choice === "ultra" || choice === "persistent") {
					const problem = unavailable(choice, ctx);
					if (problem) return ctx.ui.notify(problem, "error");
					mode = choice;
					ctx.ui.setStatus(CODEX_MODE, `${mode} (${effort[mode]})`);
				} else return ctx.ui.notify("Usage: /codex-mode ultra|persistent|off|status", "warning");
			}
			ctx.ui.notify(mode ? `Codex mode: ${mode} (effort: ${effort[mode]}). May increase usage.` : "Codex mode off. Using Pi's thinking level.", "info");
		},
	});
	pi.on("model_select", (_, ctx) => reset(ctx));
	pi.on("thinking_level_select", (_, ctx) => reset(ctx));
	pi.on("session_shutdown", (_, ctx) => reset(ctx));
	pi.on("before_agent_start", () => { windowStart = Date.now(); });
	pi.on("before_provider_request", ({ payload }, ctx) => {
		if (!mode) return;
		const problem = unavailable(mode, ctx);
		if (problem) {
			reset(ctx);
			return ctx.ui.notify(`Codex mode off. ${problem}`, "warning");
		}
		if (!record(payload) || payload.model !== ctx.model?.id || !record(payload.reasoning) || !Array.isArray(payload.input)) {
			reset(ctx);
			throw new Error("Codex mode disabled: unexpected Codex request shape.");
		}
		// Pi reuses the run's system prompt across tool calls. Keep the guidance
		// request-local so a mid-run model or thinking change clears it with the effort.
		let text = guidance[mode];
		if (mode === "persistent") {
			// Keep the clock stable between renewals so tool calls can reuse the prefix.
			const now = Date.now();
			const hour = 3_600_000;
			if (now - windowStart >= 12 * hour) windowStart = now;
			text += `\nPersistent work window starts at ${new Date(windowStart).toISOString()}. The task deadline is ${new Date(windowStart + 24 * hour).toISOString()}. This guidance renews after 12 hours of active work; it is not a runtime guarantee or a minimum duration. Check system time as needed.`;
		}
		let input = [{ role: "developer", content: [{ type: "input_text", text }] }, ...payload.input];
		const reasoning = { effort: effort[mode] };
		// Newer Pi can pin the initial effort and send changes in the transcript.
		// Leave historical updates alone and override only the current request.
		const last = input.findLast(item => item?.type === "configuration_update" && item.reasoning?.effort);
		if (!last) return { ...payload, input, reasoning: { ...payload.reasoning, ...reasoning } };
		if (last.reasoning.effort !== reasoning.effort) input = [...input, { type: "configuration_update", reasoning }];
		return { ...payload, input };
	});
}
