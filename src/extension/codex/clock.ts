import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const HOUR = 3_600_000;
const MAX_SLEEP = 12 * HOUR;
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ") + " UTC";
const reminder = (ms: number) => `<current_time_reminder>It is ${utc(ms)}.</current_time_reminder>`;

// Codex core/src/session/time_reminder.rs: renew from the actual reading, not the
// previous deadline. The reminder interval and the budget are independent.
export class PersistentClock {
	private start = Date.now();
	private lastReminder?: number;
	private events: { offset: number; text: string }[] = [];
	get deadline() { return utc(this.start + 24 * HOUR); }
	initialDeadline = this.deadline;
	begin() {
		this.start = Date.now();
		this.initialDeadline = this.deadline;
		this.events = [];
	}
	newWindow() {
		this.initialDeadline = this.deadline;
		this.events = [];
		this.lastReminder = undefined;
	}
	// Pi supplies a fresh full input on each sampling step. Replay clock items at
	// their original boundaries, never into the user's persisted conversation.
	project(input: unknown[], developer: (text: string) => unknown) {
		const now = Date.now();
		if ((this.events.at(-1)?.offset ?? 0) > input.length) this.newWindow();
		const offset = input.length;
		if (this.lastReminder === undefined || now - this.lastReminder >= 1000) {
			this.lastReminder = now;
			this.events.push({ offset, text: reminder(now) });
		} else if (!this.events.length) this.events.push({ offset, text: reminder(this.lastReminder) });
		if (now - this.start >= 12 * HOUR) {
			this.start = now;
			this.events.push({ offset, text: `<developer_instructions>The task deadline is ${this.deadline}. This replaces the previous task deadline.</developer_instructions>` });
		}
		const projected: unknown[] = [];
		let cursor = 0;
		for (const event of this.events) {
			projected.push(...input.slice(cursor, event.offset), developer(event.text));
			cursor = event.offset;
		}
		return projected.concat(input.slice(cursor));
	}
}

const names = ["clock__curr_time", "clock__sleep", "update_up_next", "send_message_to_user_async"];
const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

/** A sleep belongs to a single active turn. No timers survive abort or mode changes. */
export function codexTools(pi: ExtensionAPI) {
	let registered = false;
	let activeNames: string[] = [];
	let upNext = false;
	const sleepers = new Set<() => void>();
	let pending = false;
	let steering = 0;
	function wake() {
		pending = true;
		for (const finish of sleepers) finish();
	}
	pi.on("turn_start", () => { pending = false; });
	function clear(ctx: ExtensionContext) {
		if (upNext) ctx.ui.setWorkingMessage();
		upNext = false;
	}
	function requireMode(name: string) {
		if (!activeNames.includes(name)) throw new Error(`${name} requires an active Codex mode with this tool.`);
	}
	// Follow-ups are not delivered until the model stops calling tools. They
	// count as pending in Pi, but must never short-circuit a monitoring loop.
	pi.on("input", event => {
		if (event.streamingBehavior !== "steer") return;
		steering++;
		wake();
	});
	// Pi can deliver one steer per inference or the entire batch. Count user
	// messages as Pi delivers them rather than clearing all on turn_start.
	pi.on("message_start", ({ message }, ctx) => {
		if (message.role === "user" && steering) steering = ctx.hasPendingMessages() ? steering - 1 : 0;
	});
	pi.on("agent_settled", (_, ctx) => { steering = 0; wake(); clear(ctx); });
	function register() {
		const conflict = pi.getAllTools().find(tool => names.includes(tool.name));
		if (conflict) throw new Error(`Codex mode cannot replace an existing ${conflict.name} tool.`);
		const common = { defaultActive: false, exposure: "model-only" as const };
		pi.registerTool({
			...common, exposure: "direct", name: "clock__curr_time", label: "Current time", description: "Return the current time in UTC.",
			parameters: Type.Object({}, { additionalProperties: false }),
			outputSchema: Type.Object({ current_time: Type.String() }),
			async execute() {
				requireMode("clock__curr_time");
				const current_time = utc(Date.now());
				return { ...result(`It is ${current_time}.`), structuredContent: { current_time } };
			},
		});
		pi.registerTool({
			...common, name: "clock__sleep", label: "Sleep", executionMode: "sequential",
			description: "Pause execution for a specified duration. The sleep ends early when new input arrives for the active turn. Returns the elapsed wall-clock time.",
			parameters: Type.Object({ duration_ms: Type.Integer({ minimum: 1, maximum: MAX_SLEEP }) }, { additionalProperties: false }),
			async execute(_id, { duration_ms }, signal, _update, ctx) {
				requireMode("clock__sleep");
				if (!Number.isInteger(duration_ms) || duration_ms < 1 || duration_ms > MAX_SLEEP) throw new Error(`duration_ms must be between 1 and ${MAX_SLEEP}`);
				const start = performance.now();
				const interrupted = await new Promise<boolean>(resolve => {
					const finish = (early: boolean) => {
						clearTimeout(timer);
						sleepers.delete(interrupt);
						signal?.removeEventListener("abort", interrupt);
						resolve(early);
					};
					const interrupt = () => finish(true);
					const timer = setTimeout(() => finish(false), duration_ms);
					sleepers.add(interrupt);
					signal?.addEventListener("abort", interrupt, { once: true });
					if (signal?.aborted || pending || (steering > 0 && ctx.hasPendingMessages())) interrupt();
				});
				clear(ctx);
				signal?.throwIfAborted();
				return result(`Wall time: ${((performance.now() - start) / 1000).toFixed(4)} seconds\n${interrupted ? "Sleep interrupted by new input." : "Sleep completed."}`);
			},
		});
		pi.registerTool({
			...common, name: "update_up_next", label: "Up next", executionMode: "sequential",
			description: "Show what you will do after waking. Omit up_next to clear the notice when work resumes.",
			parameters: Type.Object({ up_next: Type.Optional(Type.String()), history_summary: Type.Optional(Type.String()) }, { additionalProperties: false }),
			async execute(_id, params, _signal, _update, ctx) {
				requireMode("update_up_next");
				if (params.history_summary) ctx.ui.notify(params.history_summary, "info");
				if (params.up_next) { ctx.ui.setWorkingMessage(`Up next: ${params.up_next}`); upNext = true; }
				else clear(ctx);
				return result("Updated.");
			},
		});
		pi.registerTool({
			...common, name: "send_message_to_user_async", label: "Message to user",
			description: "Send an important update, answer or blocker to the user immediately without ending the turn or waiting for a reply. Use commentary for routine progress.",
			parameters: Type.Object({ message: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
			async execute(_id, { message }, _signal, _update, ctx) {
				requireMode("send_message_to_user_async");
				if (!ctx.hasUI) throw new Error("No interactive user interface; use commentary instead.");
				ctx.ui.notify(message, "info");
				return result("Message sent.");
			},
		});
		registered = true;
	}
	function disable(ctx: ExtensionContext) {
		if (!activeNames.length) return;
		activeNames = [];
		wake();
		clear(ctx);
		pi.setActiveTools(pi.getActiveTools().filter(name => !names.includes(name)));
	}
	function enable(ctx: ExtensionContext, persistent: boolean) {
		if (!registered) register();
		const other = pi.getActiveTools().filter(name => !names.includes(name));
		const next = names.filter(name => (persistent || name !== "update_up_next") && (ctx.hasUI || name !== "send_message_to_user_async"));
		pi.setActiveTools([...other, ...next]);
		const active = pi.getActiveTools();
		if (!next.every(name => active.includes(name))) {
			pi.setActiveTools([...other, ...activeNames]);
			throw new Error("Codex mode requires its clock and communication tools in the active tool set.");
		}
		activeNames = next;
	}
	return { enable, disable, wake };
}
