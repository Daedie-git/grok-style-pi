import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { installListingBridge, LISTING_TYPE } from "../src/listing.ts";

type Message = { role: string; customType?: string; content?: unknown };

function bridge(mode = "tui") {
	type Project = (messages: Message[]) => Message[];
	const events = createEventBus();
	let handler!: (event: { messages: Message[] }, ctx: unknown) => Promise<{ messages: Message[] } | undefined>;
	const sent: unknown[] = [];
	const pi = {
		events,
		on(name: string, fn: typeof handler) { if (name === "context_with_system") handler = fn; },
		sendMessage(message: unknown) { sent.push(message); },
	};
	installListingBridge(pi as never, () => [{ agentType: "Explore", description: "Locate code." }]);
	// No committed listing in the branch, as after compaction removed it.
	const ctx = { mode, sessionManager: { getBranch: () => [] } };
	let project!: Project;
	events.emit("codex-compaction:context", { accept: (fn: Project) => { project = fn; } });
	return { run: (messages: Message[]) => handler({ messages }, ctx), sent, project };
}

test("a pending listing goes before the input that started the turn, never after it", async () => {
	const { run } = bridge();
	const result = await run([
		{ role: "user", content: "earlier" },
		{ role: "assistant", content: [] },
		{ role: "custom", customType: "sidecar-control", content: "Do the review." },
	]);
	const roles = result!.messages.map((message) => message.customType ?? message.role);
	assert.deepEqual(roles, ["user", "assistant", LISTING_TYPE, "sidecar-control"]);
});

test("print mode projects a mid-run listing without appending it behind the reply", async () => {
	const { run, sent } = bridge("print");
	const result = await run([{ role: "user", content: "Investigate." }]);
	assert.deepEqual(result!.messages.map((message) => message.customType ?? message.role), [LISTING_TYPE, "user"]);
	assert.equal(sent.length, 0);
});

test("a listing that never reached history does not count as advertised", async () => {
	type Result = { messages?: Message[]; message?: Message } | undefined;
	const start = (mode: string) => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<Result>>();
		const offered = [{ agentType: "Explore", description: "Locate code." }];
		const branch: unknown[] = [];
		const pi = { events: createEventBus(), on(name: string, fn: never) { handlers.set(name, fn); }, sendMessage() {} };
		installListingBridge(pi as never, () => [...offered]);
		const ctx = { mode, sessionManager: { getBranch: () => branch } };
		return { offered, branch,
			prepare: async () => (await handlers.get("before_agent_start")!({}, ctx))?.message,
			request: async () => String((await handlers.get("context_with_system")!({ messages: [{ role: "user", content: "Go." }] }, ctx))?.messages?.[0].content) };
	};
	// The first start fails before its message is stored, and the offer changes before the retry.
	const retried = start("tui");
	await retried.prepare();
	retried.offered.push({ agentType: "added", description: "New." });
	const message = await retried.prepare();
	assert.match(String(message?.content), /Available agent types[\s\S]*Explore[\s\S]*added/);
	// Print mode only projects changes made during the run, so each projection repeats the earlier ones.
	const printed = start("print");
	printed.branch.push({ type: "custom_message", ...await printed.prepare() });
	printed.offered.push({ agentType: "first", description: "New." });
	assert.match(await printed.request(), /first/);
	printed.offered.push({ agentType: "second", description: "New." });
	assert.match(await printed.request(), /first[\s\S]*second/);
	assert.match(String((await printed.prepare())?.content), /first[\s\S]*second/);
});

test("compaction replays only persisted listings, preserving grouped notices, tools and subsequent inputs", async () => {
	const { run, project, sent } = bridge();
	const head = { role: "system" };
	const first = { role: "user", content: "First" };
	const answer = { role: "assistant" };
	const listing = { role: "custom", customType: LISTING_TYPE, content: "Initial" };
	const patch = { role: "system", content: "Tool update" };
	const notice = { role: "custom", customType: "subagent-notification", content: "Done" };
	const next = { role: "user", content: "Second" };
	const delta = { ...listing, content: "Delta" };
	const tail = { ...notice, content: "Another report" };
	const raw = [head, first, answer, listing, patch, notice, next, answer, delta, tail];
	await run([head, first]);
	assert.equal(sent.length, 1);
	assert.equal(project([head, first]).length, 2, "pending listings belong only to sampling");
	const placed = project(raw);
	assert.deepEqual(placed, [head, listing, first, answer, patch, delta, notice, next, answer, tail]);
	assert.equal(project(placed), placed);
	assert.deepEqual(raw, [head, first, answer, listing, patch, notice, next, answer, delta, tail]);
	assert.equal(sent.length, 1);
});

test("a listing follows the native checkpoint but precedes the whole new input group", async () => {
	const { run, project } = bridge();
	const marker = "OpenAI Codex native compaction history (01234567-89ab-4cde-8123-456789abcdef).";
	const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
	const checkpoint = user(marker);
	const quoted = user(`${marker} What does this mean?`);
	const prompt = user("Next");
	const pending = await run([checkpoint, quoted, prompt]);
	assert.equal(pending!.messages[1].customType, LISTING_TYPE);
	const delta = { role: "custom", customType: LISTING_TYPE, content: "Delta" };
	const reply = { role: "assistant" };
	assert.deepEqual(project([checkpoint, quoted, prompt, reply, delta]), [checkpoint, delta, quoted, prompt, reply]);
});

test("during a tool loop the listing still precedes the turn's prompt", async () => {
	const { run } = bridge();
	const result = await run([
		{ role: "user", content: "Investigate." },
		{ role: "assistant", content: [] },
		{ role: "toolResult", content: [] },
	]);
	const roles = result!.messages.map((message) => message.customType ?? message.role);
	assert.deepEqual(roles, [LISTING_TYPE, "user", "assistant", "toolResult"]);
});

test("a delta keeps its place after the same turn's committed listing, both ahead of the prompt", async () => {
	let handler!: (event: { messages: Message[] }, ctx: unknown) => Promise<{ messages: Message[] } | undefined>;
	const pi = { events: createEventBus(), on(name: string, fn: typeof handler) { if (name === "context_with_system") handler = fn; }, sendMessage() {} };
	installListingBridge(pi as never, () => []);
	// The initial listing (offering auditor) was committed during this tool turn; auditor has since been removed.
	const committed = { type: "custom_message", customType: LISTING_TYPE, details: { listingId: "listing-1", offered: [{ agentType: "auditor", description: "Audit." }] } };
	const ctx = { sessionManager: { getBranch: () => [committed] } };
	const result = await handler({ messages: [
		{ role: "user", content: "Investigate." },
		{ role: "assistant", content: [] },
		{ role: "toolResult", content: [] },
		{ role: "custom", customType: LISTING_TYPE, content: "Available agent types: auditor" },
	] }, ctx);
	const sequence = result!.messages.map((message) => message.role === "custom" ? String(message.content) : message.role);
	assert.equal(sequence[0], "Available agent types: auditor");
	assert.match(sequence[1], /auditor/);
	assert.notEqual(sequence[1], sequence[0], "the removal delta follows the listing it supersedes");
	assert.deepEqual(sequence.slice(2), ["user", "assistant", "toolResult"]);
});
