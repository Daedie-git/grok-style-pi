import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { exposeCompactionMode, initiative, request, supported, type CodexSnapshot } from "../codex-mode.ts";
import { PersistentClock } from "./clock.ts";
import { budget, explicitOnly, persistent, proactive } from "./messages.ts";

type Child = { isFork: boolean; nested: boolean; canDelegate: boolean };

/** Descendants share their launch snapshot, but each Pi session rebuilds its own history. */
export function childCodexRequest(snapshot: CodexSnapshot) {
	const clocks = new WeakMap<ExtensionContext["sessionManager"], PersistentClock>();
	return ({ isFork, nested, canDelegate }: Child, payload: unknown, ctx: ExtensionContext, events: ExtensionAPI["events"]) => {
		if (!ctx.model || !supported(snapshot.mode, ctx.model)) return;
		const messages: string[] = [];
		if (!isFork && canDelegate) messages.push(initiative, snapshot.mode === "ultra" ? proactive : explicitOnly);
		if (snapshot.mode === "persistent") {
			messages.unshift(persistent);
			// Fresh conversations have no root budget to pass on to their own forks.
			if (isFork && !nested && snapshot.deadline) messages.push(`${budget}${snapshot.deadline}.`);
			messages.push("This is a worker assignment. Use only your available tools, stay within the assignment and return your report to your parent. There is no independent worker time budget. The clock, sleep and Up Next tools are unavailable.");
		}
		let clock = clocks.get(ctx.sessionManager);
		if (!clock) {
			clock = new PersistentClock();
			clocks.set(ctx.sessionManager, clock);
			exposeCompactionMode(events, clock, () => ({ mode: snapshot.mode, messages }), true);
		}
		try {
			return request(payload, ctx.model.id, snapshot.mode, messages, clock, true);
		} catch (error) {
			ctx.abort();
			throw error;
		}
	};
}
