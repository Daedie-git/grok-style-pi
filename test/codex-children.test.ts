import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { getModel } from "@earendil-works/pi-ai/compat";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createGrokSubagents } from "../integrations/subagents.ts";
import { createHarness, toolResultText, type Script } from "../packages/subagent-engine/test/fixtures/harness.ts";
import { defaultFeatures } from "../src/extension/features.ts";

const model = { ...getModel("openai-codex", "gpt-6-astra"), provider: "openai-codex-2", id: "gpt-6.3-astra" };
const payload = { model: model.id, input: [{ role: "user", content: "Task" }], reasoning: { effort: "medium" } };
const request = (session: AgentSession) => session.extensionRunner.emitBeforeProviderRequest(payload) as Promise<typeof payload>;
const agent = (overrides = {}) => ({ name: "Agent", args: { description: "Test", prompt: "Check", run_in_background: false, ...overrides } });

async function setup(t: TestContext, parent: Script, child: Parameters<typeof createHarness>[0]["child"] = () => () => ({ text: "Done" }), afterBoundary?: () => void) {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const old = process.env.GROK_STEER_DIR;
	const features = { ...defaultFeatures, activity: false, toolStyling: false, claudeMemory: false };
	const h = await createHarness({
		parent, child, agentDefaults: { plan: { effort: "high" } },
		install: engine => async pi => {
			process.env.GROK_STEER_DIR = join(engine.agentDir!, "steer");
			pi.registerProvider(model.provider, { apiKey: "offline-test", baseUrl: "https://offline.invalid", models: [model] });
			await createGrokSubagents({ engine, env: {}, style: { features } })(pi);
			if (afterBoundary) pi.on("turn_end", afterBoundary);
		},
	});
	t.after(async () => {
		await h.close();
		if (old === undefined) delete process.env.GROK_STEER_DIR; else process.env.GROK_STEER_DIR = old;
	});
	h.parent.agent.state.model = model;
	return h;
}

test("the real tool loop exposes the clock only in mode, validates waits and settles after a final", async t => {
	const calls = [
		{ name: "clock__curr_time", args: {} },
		{ name: "update_up_next", args: { up_next: "I'll check the result" } },
		...[0, 0.5, 43_200_001, 1].map(duration_ms => ({ name: "clock__sleep", args: { duration_ms } })),
	];
	const h = await setup(t, ({ index }) => index < calls.length ? { tools: [calls[index]] } : { text: "Complete" });
	const initial = h.parent.getActiveToolNames();
	await h.parent.prompt("/codex-mode persistent");
	await h.parent.prompt("Test clock");
	assert.match(toolResultText(h.parent, "clock__curr_time")[0], /It is .+ UTC\./);
	const results = h.parent.messages.filter(m => m.role === "toolResult" && m.toolName === "clock__sleep");
	assert.deepEqual(results.map(m => m.role === "toolResult" && m.isError), [true, true, true, false]);
	assert.match(toolResultText(h.parent, "clock__sleep")[3], /Wall time: \d+\.\d{4} seconds.*Sleep completed\./);
	assert.equal(h.requests.parent, calls.length + 1);
	await h.parent.prompt("/codex-mode off");
	assert.deepEqual(h.parent.getActiveToolNames(), initial);
});

for (const cancel of [true, false]) test(`clock sleep handles ${cancel ? "abort without a continuation" : "steering in the same turn"}`, { timeout: 5000 }, async t => {
	const h = await setup(t, ({ index }) => index === 0 ? { tools: [{ name: "clock__sleep", args: { duration_ms: 43_200_000 } }] } : { text: "Done" });
	await h.parent.prompt("/codex-mode persistent");
	let interrupt!: Promise<void>;
	h.parent.subscribe(event => {
		if (event.type === "tool_execution_start" && event.toolName === "clock__sleep") {
			interrupt = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
				if (cancel) await h.parent.abort();
				else await h.parent.steer("wake up");
			});
		}
	});
	await h.parent.prompt("Wait");
	await interrupt;
	if (cancel) {
		// Pi 1.1 calls the transport with an already-aborted signal to finalize the turn.
		assert.doesNotMatch(JSON.stringify(h.parent.messages), /Sleep completed|interrupted by new input|"text":"Done"/);
		assert.ok(h.parent.messages.some(m => m.role === "toolResult" && m.toolName === "clock__sleep" && m.isError));
	} else {
		assert.equal(h.requests.parent, 2);
		assert.match(toolResultText(h.parent, "clock__sleep")[0], /Sleep interrupted by new input/);
		assert.match(JSON.stringify(h.parent.messages), /wake up/);
	}
});

for (const delivery of ["one-at-a-time", "all", "withdrawn"] as const) test(`steering wakes only the intended waits: ${delivery}`, async t => {
	const h = await setup(t, async ({ index }) => {
		if (index === 0) {
			await h.parent.steer("first");
			if (delivery === "withdrawn") assert.deepEqual(h.parent.clearQueue().steering, ["first"]);
			else await h.parent.steer("second");
			await h.parent.followUp("later");
		}
		return index < 3 ? { tools: [{ name: "clock__sleep", args: { duration_ms: 30 } }] } : { text: "Done" };
	});
	if (delivery !== "withdrawn") h.parent.setSteeringMode(delivery);
	await h.parent.prompt("/codex-mode persistent");
	await h.parent.prompt("Monitor");
	const waits = toolResultText(h.parent, "clock__sleep");
	assert.deepEqual(waits.map(text => text.includes("interrupted")), [true, delivery === "one-at-a-time", false]);
	assert.match(JSON.stringify(h.parent.messages), /later/);
	assert.match(waits[2], /Sleep completed/);
});

test("a deferred follow-up does not interrupt monitoring waits", async t => {
	const h = await setup(t, ({ index }) => index < 2 ? { tools: [{ name: "clock__sleep", args: { duration_ms: 20 } }] } : { text: "Done" });
	await h.parent.prompt("/codex-mode persistent");
	let queued = false;
	h.parent.subscribe(event => {
		if (!queued && event.type === "tool_execution_start") {
			queued = true;
			setImmediate(() => void h.parent.followUp("After monitoring"));
		}
	});
	await h.parent.prompt("Monitor");
	assert.equal(toolResultText(h.parent, "clock__sleep").filter(text => text.includes("Sleep completed")).length, 2);
	assert.match(JSON.stringify(h.parent.messages), /After monitoring/);
});

test("Persistent appends budgets across runs and renewals without invalidating the previous prefix", async t => {
	const { parent } = await setup(t, () => ({ text: "Done" }));
	let now = Date.UTC(2026, 0, 1);
	t.mock.method(Date, "now", () => now);
	await parent.prompt("/codex-mode persistent");
	const input: unknown[] = [{ type: "configuration_update", reasoning: { effort: "high" } }, { role: "user", content: "First" }];
	const send = async () => (await parent.extensionRunner.emitBeforeProviderRequest({ ...payload, input }) as { input: unknown[] }).input;
	await parent.prompt("First");
	const first = await send();
	now += 5_000;
	assert.deepEqual(await send(), first, "retry after backoff must not add another reminder");
	now += 3600_000 - 5_000;
	await parent.prompt("Second");
	input.push({ role: "assistant", content: "Done" }, { role: "user", content: "Second" });
	const second = await send();
	assert.deepEqual(second.slice(0, first.length), first);
	assert.deepEqual(second.at(-3), input.at(-1));
	assert.match(JSON.stringify(second.at(-2)), /current_time_reminder/);
	assert.match(JSON.stringify(second.at(-1)), /deadline is 2026-01-02 01:00/);
	assert.equal(JSON.stringify(second).match(/"disabled"/g)?.length, 1);
	assert.equal(JSON.stringify(second).match(/<persistent_mode>/g)?.length, 1);
	now += 12 * 3600_000;
	input.push({ type: "function_call" }, { type: "function_call_output" });
	const renewed = await send();
	assert.deepEqual(renewed.slice(0, second.length), second);
	assert.deepEqual(renewed.slice(second.length, second.length + 2), input.slice(-2));
	assert.match(JSON.stringify(renewed.at(-1)), /deadline is 2026-01-02 13:00:00 UTC. This replaces/);
	// Same-length replacement is not a continuation, even without a tree event.
	input[1] = { role: "user", content: "Replacement" };
	const replaced = JSON.stringify(await send());
	assert.doesNotMatch(replaced, /2026-01-02 0[01]:00|This replaces/);
	assert.match(replaced, /deadline is 2026-01-02 13:00/);
	const beforeOff = await send();
	await parent.prompt("/codex-mode off");
	const disabled = await send();
	assert.deepEqual(disabled.slice(0, beforeOff.length), beforeOff);
	assert.match(JSON.stringify(disabled.slice(beforeOff.length)), /previously provided persistent-mode instructions no longer apply/);
	assert.deepEqual(disabled.at(-1), input[0]);
	assert.deepEqual(await send(), disabled);
});

test("Persistent resets on navigation and compaction but appends mode changes", async t => {
	const { parent } = await setup(t, () => ({ text: "Done" }));
	const runner = parent.extensionRunner;
	let now = Date.UTC(2026, 0, 1);
	t.mock.method(Date, "now", () => now);
	const input: unknown[] = [];
	await parent.prompt("/codex-mode persistent");
	let reminders = 0;
	for (const reset of ["tree", "compact", "ultra", "off"]) {
		await parent.prompt("Monitor");
		input.push({ role: "user", content: reset });
		const send = async () => JSON.stringify(await runner.emitBeforeProviderRequest({ ...payload, input }));
		const before = await send();
		assert.match(before, /<current_time_reminder>/);
		reminders = (before.match(/<current_time_reminder>/g) ?? []).length;
		if (reset === "tree") await runner.emit({ type: "session_tree", newLeafId: "new", oldLeafId: "old" });
		else if (reset === "compact") await runner.emit({ type: "session_compact", fromExtension: false, reason: "manual", willRetry: false,
			compactionEntry: { type: "compaction", id: "compact", parentId: null, timestamp: new Date(now).toISOString(), summary: "Summary", firstKeptEntryId: "first", tokensBefore: 100 } });
		else {
			await parent.prompt(`/codex-mode ${reset}`);
			const switched = await send();
			assert.match(switched, /previously provided persistent-mode instructions no longer apply/);
			assert.equal(switched.match(/<current_time_reminder>/g)?.length, reminders);
			await parent.prompt("/codex-mode persistent");
		}
		now += 3600_000;
		input.push({ role: "assistant", content: "Done" });
		assert.equal((await send()).match(/<current_time_reminder>/g)?.length, reset === "tree" || reset === "compact" ? 1 : reminders + 1, reset);
	}
});

test("a late compact renews once; switching on and off preserves earlier history and restores effort", async t => {
	const { parent } = await setup(t, () => ({ text: "Done" }));
	let now = Date.UTC(2026, 0, 1);
	t.mock.method(Date, "now", () => now);
	const runner = parent.extensionRunner;
	const input = [{ role: "user", content: "Task" }, { role: "assistant", content: "Working" }];
	const send = () => runner.emitBeforeProviderRequest({ ...payload, input }) as Promise<{ input: unknown[]; reasoning: unknown }>;
	const ordinary = await send();
	await parent.prompt("/codex-mode persistent");
	await parent.prompt("Continue");
	const active = await send();
	assert.deepEqual(active.input.slice(0, ordinary.input.length), ordinary.input);
	assert.deepEqual(active.reasoning, ordinary.reasoning);
	const blocked = { ...payload, input: [] };
	assert.deepEqual(await runner.emitBeforeProviderRequest(blocked), blocked);
	assert.deepEqual(await send(), active);
	assert.deepEqual(active.input.at(-1), { type: "configuration_update", reasoning: { effort: "disabled" } });
	await parent.prompt("/codex-mode off");
	const off = await send();
	assert.deepEqual(off.input.slice(0, active.input.length), active.input);
	assert.deepEqual(off.input.at(-1), { type: "configuration_update", reasoning: payload.reasoning });
	await parent.prompt("/codex-mode persistent");
	await parent.prompt("Resume");
	now += 13 * 3600_000;
	await runner.emit({ type: "session_compact", fromExtension: false, reason: "manual", willRetry: false,
		compactionEntry: { type: "compaction", id: "compact", parentId: null, timestamp: new Date(now).toISOString(), summary: "Summary", firstKeptEntryId: "first", tokensBefore: 100 } });
	const renewed = JSON.stringify(await send());
	assert.match(renewed, /deadline is 2026-01-02 13:00/);
	assert.doesNotMatch(renewed, /deadline is 2026-01-02 00:00|This replaces/);
});

test("an idle custom wake starts a fresh budget and pinned effort keeps clock messages outside tool pairs", async t => {
	const h = await setup(t, () => ({ text: "Done" }));
	let now = Date.UTC(2026, 0, 1);
	t.mock.method(Date, "now", () => now);
	await h.parent.prompt("/codex-mode persistent");
	await h.parent.prompt("Monitor");
	const input: { type: string; reasoning?: { effort: string } }[] = [{ type: "configuration_update", reasoning: { effort: "high" } }];
	const send = () => h.parent.extensionRunner.emitBeforeProviderRequest({ ...payload, input }) as Promise<{ input: { type?: string }[] }>;
	assert.match(JSON.stringify(await send()), /deadline is 2026-01-02 00:00/);
	input.push({ type: "function_call" }, { type: "function_call_output" });
	const projected = (await send()).input;
	assert.equal(projected[projected.findIndex(item => item.type === "function_call") + 1].type, "function_call_output");
	now += 3_600_000;
	await h.parent.sendCustomMessage({ customType: "report", content: "Result", display: true }, { triggerTurn: true });
	const next = JSON.stringify(await send());
	assert.match(next, /deadline is 2026-01-02 01:00/);
	assert.equal(next.match(/<current_time_reminder>/g)?.length, 2);
	assert.match(next, /2026-01-01 00:00.*2026-01-01 01:00/);
});

test("a report arriving after the engine's turn boundary interrupts the next sleep only", async t => {
	let posted = false;
	const h = await setup(t, ({ index }) => index === 0 ? { tools: [{ name: "clock__curr_time", args: {} }] }
		: index < 3 ? { tools: [{ name: "clock__sleep", args: { duration_ms: 50 } }] } : { text: "Done" }, undefined, () => {
		if (posted) return;
		posted = true;
		h.engine.recordWorkflowCompletion({ taskId: "task", runId: "run", name: "probe", status: "completed", result: { status: "completed", result: "REPORT", agentCount: 1, failures: [], logs: [], durationMs: 1 }, journalFile: "test" });
	});
	await h.parent.prompt("/codex-mode persistent");
	await h.parent.prompt("Monitor");
	const [first, second] = toolResultText(h.parent, "clock__sleep");
	assert.match(first, /interrupted/);
	assert.match(second, /Sleep completed/);
	assert.match(JSON.stringify(h.parent.messages), /REPORT/);
});

test("Ultra follows inherited settings, not explicit model, effort or configured role effort", async t => {
	const launches = [{}, { subagent_type: "explore" }, { subagent_type: "fork" }, { effort: "low" }, { subagent_type: "plan" }, { model: model.id }];
	const h = await setup(t, ({ index }) => index < launches.length ? { tools: [agent(launches[index])] } : { text: "Done" });
	await h.parent.prompt("/codex-mode ultra");
	await h.parent.prompt("Delegate");
	assert.equal(h.children.size, launches.length, toolResultText(h.parent, "Agent").join("\n"));
	await h.parent.prompt("/codex-mode off");
	const [fresh, restricted, fork, ...overrides] = await Promise.all([...h.children.values()].map(request));
	for (const child of [fresh, restricted, fork]) assert.deepEqual(child.reasoning, payload.reasoning);
	assert.match(JSON.stringify(fresh.input), /Proactive multi-agent delegation/);
	for (const child of [restricted, fork]) assert.doesNotMatch(JSON.stringify(child.input), /Proactive multi-agent delegation/);
	for (const child of overrides) assert.equal(child, payload);
});

test("an overridden parent cannot pass the root mode on to a fresh descendant", async t => {
	let first = true;
	const h = await setup(t, ({ index }) => index === 0 ? { tools: [agent({ effort: "low" })] } : { text: "Done" }, () => () => {
		if (!first) return { text: "Done" };
		first = false;
		return { tools: [agent()] };
	});
	await h.parent.prompt("/codex-mode ultra");
	await h.parent.prompt("Delegate");
	assert.equal(h.children.size, 2);
	for (const child of h.children.values()) assert.equal(await request(child), payload);
});

test("persistent forks inherit only their immediate parent's existing budget; fresh children get no clock tools", async t => {
	let count = 0;
	const h = await setup(t, ({ index }) => index === 0 ? { tools: [agent({ subagent_type: "fork" })] }
		: index === 1 ? { tools: [agent()] } : { text: "Done" }, () => {
		const nested = ++count === 2;
		return ({ index }) => nested && index === 0 ? { tools: [agent({ subagent_type: "fork" })] } : { text: "Done" };
	});
	await h.parent.prompt("/codex-mode persistent");
	assert.ok(h.parent.getActiveToolNames().includes("clock__sleep"));
	await h.parent.prompt("Delegate");
	assert.equal(h.children.size, 3, toolResultText(h.parent, "Agent").join("\n"));
	const children = [...h.children.values()];
	assert.ok(h.engine.agentSnapshots().every(snapshot => snapshot.effort === "persistent"));
	for (const child of children) assert.ok(!child.getActiveToolNames().some(name => name.startsWith("clock__")));
	const [fork, fresh, nestedFork] = await Promise.all(children.map(request));
	for (const child of [fork, fresh, nestedFork]) assert.equal(child.reasoning.effort, "disabled");
	assert.match(JSON.stringify(fork.input), /The task deadline is/);
	for (const child of [fresh, nestedFork]) assert.doesNotMatch(JSON.stringify(child.input), /The task deadline is/);
});

for (const message of [false, true]) test(`persistent sleep wakes for a background ${message ? "message" : "report"}`, async t => {
	let release!: () => void, finish!: () => void;
	const awake = new Promise<void>(resolve => { finish = resolve; });
	const sleeping = new Promise<void>(resolve => { release = resolve; });
	let afterSleep = "";
	const h = await setup(t, ({ index, messages }) => {
		if (index === 0) return { tools: [agent({ run_in_background: true })] };
		if (index === 1) return { tools: [{ name: "clock__sleep", args: { duration_ms: 3000 } }] };
		if (index === 2) afterSleep = JSON.stringify(messages);
		return { text: "Done" };
	}, () => async ({ index }) => {
		await sleeping;
		if (message && index === 0) return { tools: [{ name: "SendMessage", args: { to: "main", message: "Progress" } }] };
		if (message) await awake; // Only the message, not the terminal report, can wake the parent.
		return { text: "Final report" };
	});
	h.parent.subscribe(event => {
		if (event.type === "tool_execution_start" && event.toolName === "clock__sleep") setImmediate(release);
		if (event.type === "tool_execution_end" && event.toolName === "clock__sleep") finish();
	});
	await h.parent.prompt("/codex-mode persistent");
	await h.parent.prompt("Delegate and sleep");
	assert.match(toolResultText(h.parent, "clock__sleep")[0], /interrupted/);
	assert.match(afterSleep, message ? /Progress/ : /Final report/);
});
