import { createHash } from "node:crypto";
import { Type } from "typebox";
import { budget } from "./messages.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const HOUR = 3_600_000;
const MAX_SLEEP = 12 * HOUR;
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ") + " UTC";
const reminder = (ms: number) => `<current_time_reminder>It is ${utc(ms)}.</current_time_reminder>`;

// Check the previous boundary in one pass without retaining conversation text or attachments.
function fingerprint(items: unknown[], boundary?: number) {
	const hash = createHash("sha256");
	let prefix: string | undefined;
	for (const [index, item] of items.entries()) {
		hash.update(JSON.stringify(item)).update("\n");
		if (index + 1 === boundary) prefix = hash.copy().digest("hex");
	}
	return { prefix, digest: hash.digest("hex") };
}

// Codex core/src/session/time_reminder.rs: renew from the actual reading, not the
// previous deadline. The reminder interval and the budget are independent.
export class PersistentClock {
	private start = Date.now();
	private lastReminder?: number;
	private sampling = true;
	private events: { offset: number; item: unknown }[] = [];
	private previous?: { length: number; digest: string };
	private needsBudget = true;
	private mode?: "persistent" | "ultra";
	private baseline?: string;
	private effort?: string;
	get hasHistory() { return this.events.length > 0; }
	get requestEffort() { return this.baseline; }
	// Compaction may see either the checkpoint placeholder or the expanded history,
	// depending on hook order. Project only on the matching copy, never the live clock.
	copyFor(input: unknown[]) {
		const prev = this.previous;
		if (!prev || fingerprint(input.slice(0, prev.length)).digest !== prev.digest) return;
		const copy = Object.assign(new PersistentClock(), this);
		copy.events = [...this.events];
		copy.sampling = false;
		return copy;
	}
	get deadline() { return utc(this.start + 24 * HOUR); }
	begin() {
		this.start = Date.now();
		this.needsBudget = true;
	}
	newWindow() {
		this.previous = undefined;
		this.mode = undefined;
		this.baseline = this.effort = undefined;
		this.needsBudget = true;
		this.events = [];
		this.lastReminder = undefined;
	}
	// Pi rebuilds the input on every request. Offsets refer to its original items,
	// never to injected messages. Only replay across an unchanged history prefix.
	project(input: unknown[], options: {
		developer: (text: string) => unknown; mode: "persistent" | "ultra" | undefined; messages: string[];
		worker: boolean; initial?: string; effortIndex: number; updated?: string;
	}) {
		const { developer, mode, messages, worker, initial, effortIndex, updated } = options;
		const now = Date.now();
		const offset = input.length;
		const prev = this.previous;
		const { prefix, digest } = fingerprint(input, prev?.length);
		if (prev && (prefix !== prev.digest || offset < prev.length)) this.newWindow();
		const boundary = this.previous?.length ?? 0;
		const append = (text: string) => this.events.push({ offset, item: developer(text) });
		if (mode !== this.mode) {
			if (this.mode === "persistent") append("The previously provided persistent-mode instructions no longer apply. The previous reasoning budget and deadline no longer apply.");
			if (!mode) append("<multi_agent_mode>The previous work mode, tool guidance and delegation overrides no longer apply. Follow the original session instructions.</multi_agent_mode>");
			messages.forEach(append);
			this.mode = mode;
			this.needsBudget = true;
			this.lastReminder = undefined;
		}
		if (mode === "persistent" && !worker) {
			// Codex records clock readings at sampling steps, not when compacting a reply.
			const renew = this.sampling && now - this.start >= 12 * HOUR;
			if (renew) this.start = now;
			const newStep = offset > boundary || this.needsBudget || renew;
			if (this.sampling && (this.lastReminder === undefined || (newStep && now - this.lastReminder >= 1000))) {
				this.lastReminder = now;
				append(reminder(now));
			}
			if (this.needsBudget) append(`${budget}${this.deadline}.`);
			else if (renew) append(`<developer_instructions>The task deadline is ${this.deadline}. This replaces the previous task deadline.</developer_instructions>`);
			this.needsBudget = false;
		}
		// Pin the first wire effort. Later changes are transcript items, never edits to that baseline.
		if (!this.previous) {
			const existing = input.some(item => typeof item === "object" && item !== null && "role" in item && item.role === "assistant");
			this.baseline = this.effort = mode === "persistent" && !existing && !updated ? "disabled" : initial;
		}
		if (effortIndex >= boundary) this.effort = updated;
		const target = mode === "persistent" ? "disabled" : updated ?? initial;
		if (target && this.effort !== target) {
			this.events.push({ offset, item: { type: "configuration_update", reasoning: { effort: target } } });
			this.effort = target;
		}
		this.previous = { length: offset, digest };
		const projected: unknown[] = [];
		let cursor = 0;
		for (const event of this.events) {
			projected.push(...input.slice(cursor, event.offset), event.item);
			cursor = event.offset;
		}
		return { input: projected.concat(input.slice(cursor)), baseline: this.baseline };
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
	let wakeTurns = 0;
	function wake() {
		pending = true;
		for (const finish of sleepers) finish();
	}
	// Each steering batch can interrupt at most one turn. Expire its wake even
	// if the user withdrew the message: Pi owns the queue, not this extension.
	pi.on("turn_start", (_, ctx) => {
		wakeTurns = ctx.hasPendingMessages() ? Math.max(0, wakeTurns - 1) : 0;
		pending = wakeTurns > 0;
	});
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
		if (!activeNames.length || event.streamingBehavior !== "steer") return;
		wakeTurns = pi.getSettings().steeringMode === "all" ? 1 : wakeTurns + 1;
		wake();
	});
	pi.on("agent_settled", (_, ctx) => { wakeTurns = 0; wake(); clear(ctx); });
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
					if (signal?.aborted || pending) interrupt();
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
