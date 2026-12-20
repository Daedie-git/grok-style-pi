import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { test } from "node:test";
import { getModel } from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InProcessBackend } from "../src/backends/in-process.ts";
import { Control } from "../src/control.ts";
import { agentFiles } from "../src/store/paths.ts";
import { builtInDefinitions } from "../src/definitions/builtins.ts";
import { Engine, ROOT_CALLER } from "../src/engine.ts";
import type { AgentMeta, NoticeRecord, RunOutcome, SendReceipt } from "../src/types.ts";
import { createHarness, scripted, until, type Harness } from "./fixtures/harness.ts";

function noNetwork(t: { mock: { method: Function } }): void {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network forbidden in regression tests"); });
}
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}
function outbox(harness: Harness): NoticeRecord[] {
	const file = join(harness.root, "agent", "subagents", harness.parent.sessionId, "outbox.jsonl");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as NoticeRecord);
}
function gatedHook(harness: Harness, event: "SubagentStart" | "SubagentStop", output: object = {}) {
	const ready = join(harness.root, `${event}-ready`);
	const release = join(harness.root, `${event}-release`);
	const after = join(harness.root, `${event}-after`);
	mkdirSync(join(harness.root, "agent"), { recursive: true });
	writeFileSync(join(harness.root, "agent", "hooks.json"), JSON.stringify({
		[event]: [{ hooks: [{ type: "command", command: process.execPath, args: [
			fileURLToPath(new URL("./fixtures/hooks/gated.cjs", import.meta.url)), ready, release, after, JSON.stringify(output),
		] }] }],
	}));
	return { ready, after, release: () => writeFileSync(release, "go") };
}
function foregroundParent({ index }: { index: number }) {
	return index === 0
		? { tools: [{ name: "Agent", args: { description: "Find thing", prompt: "Look", run_in_background: false } }] }
		: { text: "Parent done" };
}
function meta(id: string, parent?: string): AgentMeta {
	return {
		agentId: id, agentType: "general-purpose", description: id, rootSessionId: "root",
		...(parent ? { parentAgentId: parent, ownerAgentId: parent } : {}), spawnDepth: parent ? 2 : 1,
		cwd: ".", sessionFile: `${id}.jsonl`, taskListId: "root", backend: "in-process",
		definition: builtInDefinitions({ forkEnabled: false })[0], stopGeneration: 0, runs: [],
	};
}
function failure(): RunOutcome {
	return {
		status: "failed", classification: "failed", resultText: "", error: "intermediate failed while its child is live",
		usage: { billable: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 }, latestFootprint: 0, liveMetric: 0, modelTransitions: [] },
		toolStats: { toolUses: 0, byTool: {} }, durationMs: 1,
	};
}

test("cancellation while child initialization is suspended never requests a provider or writes a file", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const root = mkdtempSync(join(tmpdir(), "engine-cancel-regression-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "models"), refreshOnCreate: false });
	await runtime.setRuntimeApiKey("anthropic", "local-test-only");
	let requests = 0;
	const forbidden = join(root, "AFTER_CANCEL.txt");
	const entered = deferred(), release = deferred();
	const backend = new InProcessBackend({ modelRuntime: runtime, onSessionCreated(session) {
		session.agent.streamFunction = scripted(({ index }) => index === 0
			? { tools: [{ name: "write", args: { path: forbidden, content: "must not execute" } }] }
			: { text: "done" }, count => { requests = count; }) as never;
	} });
	t.after(async () => { release.resolve(); await backend.disposeAll(); });
	const handle = backend.run({
		agentId: "atest", cwd: root, agentDir: join(root, "agent"), sessionFile: join(root, "session.jsonl"),
		model: getModel("anthropic", "claude-sonnet-4-5"), thinkingLevel: "off", projectTrusted: false,
		systemPrompt: { mode: "preamble", text: "Cancellation regression" }, noContextFiles: true,
		installers: [async () => { entered.resolve(); await release.promise; }], selectTools: () => ["write"], depth: 1,
	}, { runId: "rtest", prompt: "Write a file", background: true, stallTimeoutMs: 0 });
	await entered.promise;
	handle.cancel("user");
	release.resolve();
	const outcome = await handle.execution;
	await handle.started;
	assert.equal(outcome.status, "killed");
	assert.equal(outcome.killedBy, "user");
	assert.equal(requests, 0);
	assert.equal(existsSync(forbidden), false);
});

test("dynamically activating a denied tool does not authorize its execution", { timeout: 10_000 }, async t => {
	noNetwork(t);
	let activated = false;
	const harness = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Reader", prompt: "Read", subagent_type: "reader", run_in_background: false } }] } : { text: "done" },
		agentFiles: { "reader.md": "---\nname: reader\ndescription: read only\ntools: [read]\ndisallowedTools: [write]\n---\nRead only." },
		child: (_id, session) => {
			session.subscribe(event => {
				if (event.type === "turn_end" && !activated) {
					session.setActiveToolsByName(["write"]);
					activated = session.getActiveToolNames().includes("write");
				}
			});
			return ({ index }) => index === 0
				? { tools: [{ name: "read", args: { path: join(harness.root, "data.txt") } }] }
				: index === 1 ? { tools: [{ name: "write", args: { path: join(harness.root, "FORBIDDEN.txt"), content: "must not execute" } }] }
				: { text: "done" };
		},
	});
	t.after(() => harness.close());
	writeFileSync(join(harness.root, "data.txt"), "ok");
	await harness.parent.prompt("Delegate", { source: "extension" });
	assert.equal(activated, true);
	const child = [...harness.children.values()][0];
	const denied = child.messages.find(message => message.role === "toolResult" && message.toolName === "write");
	assert.ok(denied && denied.role === "toolResult");
	assert.equal(denied.isError, true);
	assert.equal(existsSync(join(harness.root, "FORBIDDEN.txt")), false);
});

test("a budget-one child emitting unknown tools makes only one provider request", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const harness = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Budget test", prompt: "Loop", subagent_type: "looper", run_in_background: false } }] } : { text: "done" },
		agentFiles: { "looper.md": "---\nname: looper\ndescription: loop\nmaxTurns: 1\ntools: [read]\n---\nRead only." },
		// The finite fallback keeps a broken budget implementation from hanging this test.
		child: () => ({ index }) => index < 3 ? { tools: [{ name: "nonexistent", args: {} }] } : { text: "should never request this" },
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Delegate", { source: "extension" });
	const id = [...harness.children.keys()][0];
	assert.equal(harness.requests.children.get(id), 1);
	assert.equal(harness.engine.control.get(id)!.meta.runs[0].classification, "partial-max-turns");
	assert.equal(harness.engine.control.get(id)!.meta.runs[0].status, "completed");
});

test("deleting a custom definition refuses continuation without another child request", { timeout: 10_000 }, async t => {
	noNetwork(t);
	let now = 10_000;
	const harness = await createHarness({
		now: () => now,
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Custom", prompt: "First", subagent_type: "custom", run_in_background: false } }] } : { text: "done" },
		child: () => () => ({ text: "report" }),
		agentFiles: { "custom.md": "---\nname: custom\ndescription: custom definition\n---\nDo work." },
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Delegate", { source: "extension" });
	const id = [...harness.children.keys()][0];
	const requests = harness.requests.children.get(id);
	rmSync(join(harness.root, "agent", "agents", "custom.md"));
	now += 2_001; // Expire discovery's cache without a wall-clock sleep.
	assert.equal((await harness.engine.definitions()).active.has("custom"), false);
	const receipt = await harness.engine.sendMessage({ to: id, message: "Continue after revocation" }, ROOT_CALLER, "revocation-check");
	assert.equal(receipt.success, false);
	assert.match(receipt.message, /no longer available/i);
	await nextTick();
	assert.equal(harness.requests.children.get(id), requests);
	assert.equal(harness.engine.control.get(id)!.meta.runs.length, 1);
	assert.equal(harness.engine.inbox(id).all()[0].state, "refused");
});

test("a permanently failing continuation stays pending instead of relaunching itself", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const harness = await createHarness({ parent: foregroundParent, child: () => () => ({ text: "initial report" }) });
	t.after(() => harness.close());
	await harness.parent.prompt("Delegate", { source: "extension" });
	const id = [...harness.children.keys()][0];
	const child = harness.children.get(id)!;
	let attempts = 0;
	t.mock.method(child, "prompt", async () => { attempts++; throw new Error("permanent prompt setup failure"); });
	// Safety fence only for a regression: let the assertion fail rather than spin forever.
	const unsubscribe = harness.engine.subscribe(event => {
		if (event.type === "settled" && event.agentId === id && attempts >= 3) void harness.engine.userStop(id);
	});
	t.after(unsubscribe);
	const receipt = await harness.engine.sendMessage({ to: id, message: "Retry this message" }, ROOT_CALLER, "poison");
	assert.equal(receipt.success, true);
	await until(() => outbox(harness).some(record => record.agentId === id && record.kind === "terminal_failure"));
	await nextTick();
	await nextTick();
	assert.equal(attempts, 1);
	assert.equal(harness.engine.control.get(id)!.meta.runs.length, 2);
	assert.equal(harness.engine.control.get(id)!.active, undefined);
	assert.equal(harness.engine.control.get(id)!.meta.runs.at(-1)!.status, "failed");
	assert.equal(harness.requests.children.get(id), 1, "failed continuation never contacts the provider");
	assert.equal(harness.engine.inbox(id).undelivered().length, 1, "accepted input remains durable for a later explicit retry");
});

test("user-stop traverses a finished intermediate and tombstones the running grandchild", () => {
	let sequence = 0;
	const persisted = new Map<string, AgentMeta>();
	const control = new Control({ maxConcurrent: 20, maxDepth: 3 }, {
		persist: value => { persisted.set(value.agentId, structuredClone(value)); }, inboxOf: () => ({ undelivered: () => [] }), newRunId: () => `r${++sequence}`,
	});
	const a = control.reserveSpawn({ meta: meta("A"), background: true });
	const b = control.reserveSpawn({ meta: meta("B", "A"), background: true });
	const c = control.reserveSpawn({ meta: { ...meta("C", "B"), spawnDepth: 3 }, background: true });
	assert.ok("runId" in a && "runId" in b && "runId" in c);
	control.finalize("B", b.runId, failure(), { text: "", truncated: false });
	assert.equal(control.get("B")!.active, undefined);
	assert.equal(control.get("B")!.disposition, "evictable");
	assert.ok(control.get("C")!.active);
	assert.deepEqual(control.requestStop("A", "user"), ["C", "A"]);
	assert.equal(control.get("C")!.active!.cancelRequested, "user");
	for (const id of ["A", "B", "C"]) {
		assert.equal(control.get(id)!.meta.stoppedByUser, true);
		assert.equal(control.get(id)!.meta.stopGeneration, 1);
		assert.equal(persisted.get(id)!.stoppedByUser, true);
	}
});

test("reserveSpawn persistence failure leaves no ghost record, binding or admission slot", () => {
	let sequence = 0;
	let fail = true;
	const control = new Control({ maxConcurrent: 1, maxDepth: 3 }, {
		persist: () => { if (fail) throw new Error("ENOSPC simulated"); }, inboxOf: () => ({ undelivered: () => [] }), newRunId: () => `r${++sequence}`,
	});
	const result = control.reserveSpawn({ meta: { ...meta("failed"), name: "worker" }, background: true });
	assert.ok("error" in result);
	assert.match(result.error, /ENOSPC/);
	assert.equal(control.activeRuns(), 0);
	assert.equal(control.conversations.size, 0);
	assert.equal(control.get("failed"), undefined);
	assert.equal(control.nameTaken("worker"), false);
	assert.equal(control.admissionError({ spawnDepth: 1 }), undefined);
	fail = false;
	assert.ok("runId" in control.reserveSpawn({ meta: { ...meta("replacement"), name: "worker" }, background: true }));
	assert.equal(control.activeRuns(), 1);
});

test("foreground Agent tool result attributes child usage to the parent's session totals", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const harness = await createHarness({ parent: foregroundParent, child: () => () => ({ text: "child report" }) });
	t.after(() => harness.close());
	await harness.parent.prompt("Delegate", { source: "extension" });
	const result = harness.parent.messages.find(message => message.role === "toolResult" && message.toolName === "Agent");
	assert.ok(result && result.role === "toolResult");
	const id = [...harness.children.keys()][0];
	const childTokens = harness.engine.control.get(id)!.meta.runs[0].usage!.billable.totalTokens;
	assert.equal(childTokens, 11);
	assert.equal(result.usage?.totalTokens, childTokens);
	assert.equal(harness.parent.getSessionStats().tokens.total, harness.requests.parent * 11 + childTokens);
});

test("foreground completion creates only passive notices and never wakes another parent turn", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const harness = await createHarness({ parent: foregroundParent, child: () => () => ({ text: "child report" }) });
	t.after(() => harness.close());
	await harness.parent.prompt("Delegate", { source: "extension" });
	await until(() => outbox(harness).length > 0);
	await nextTick();
	const notices = outbox(harness);
	assert.ok(notices.length > 0, "foreground completion still records its passive report");
	assert.ok(notices.every(notice => notice.passive), "no transition ever creates an active foreground notice");
	assert.equal(harness.requests.parent, 2, "only the initial call and normal tool-result continuation query the parent");
});

function seedRepository(root: string): void {
	const git = (...args: string[]) => {
		const result = spawnSync("git", args, { cwd: root, encoding: "utf8", shell: false });
		assert.equal(result.status, 0, result.stderr);
	};
	git("init", "-q");
	git("config", "user.name", "Regression Test");
	git("config", "user.email", "regression@example.invalid");
	git("config", "commit.gpgsign", "false");
	writeFileSync(join(root, "seed.txt"), "seed");
	git("add", "seed.txt");
	git("commit", "-qm", "seed");
}

for (const scenario of ["foreground", "foreground with withdrawn task", "background"]) test(`yield during cleanup: ${scenario}`, { timeout: 15_000 }, async t => {
	noNetwork(t);
	const background = scenario === "background";
	const cleaning = deferred(), yieldNow = deferred(), release = deferred();
	const h = await createHarness({
		parent: ({ index }) => {
			if (index === 0) return { tools: [{ name: "Agent", args: { description: "Isolated", prompt: "Check", isolation: "worktree", run_in_background: background } }] };
			if (index === 1) return { wait: yieldNow.promise, then: { tools: [{ name: "YieldToAgents", args: {} }] } };
			return { text: "Final answer" };
		},
		child: () => () => ({ text: "Finished" }),
	});
	t.after(() => { yieldNow.resolve(); release.resolve(); return h.close(); });
	seedRepository(h.root);
	const engine = h.engine as unknown as { releaseWorktree(meta: AgentMeta): Promise<boolean> };
	const cleanup = engine.releaseWorktree.bind(engine);
	engine.releaseWorktree = async meta => {
		cleaning.resolve();
		await release.promise;
		return cleanup(meta);
	};
	const prompt = h.parent.prompt("Delegate", { source: "extension" });
	await cleaning.promise;
	const [to] = h.children.keys();
	if (scenario === "foreground with withdrawn task") {
		const queued = await h.engine.sendMessage({ to, message: "Follow up", queue: true }, ROOT_CALLER, "queue");
		assert.ok(queued.envelopeId);
		assert.ok(!h.engine.editQueue({ to, action: "withdraw", id: queued.envelopeId }, ROOT_CALLER).isError);
	}
	yieldNow.resolve();
	await prompt;
	assert.equal(h.requests.parent, background ? 2 : 3);
	release.resolve();
	await h.engine.teardown(to);
	await until(() => h.requests.parent === 3 && !h.parent.isStreaming);
	assert.equal(h.parent.getLastAssistantText(), "Final answer");
});

test("a continuation requested at settlement cannot lose its active worktree to prior-run cleanup", { timeout: 15_000 }, async t => {
	noNetwork(t);
	const holdContinuation = deferred(), continuationStarted = deferred();
	let receipt: Promise<SendReceipt> | undefined;
	const harness = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Isolated", prompt: "Answer", isolation: "worktree", run_in_background: false } }] } : { text: "done" },
		child: () => ({ index }) => {
			if (index === 0) return { text: "initial report" };
			continuationStarted.resolve();
			return { wait: holdContinuation.promise, then: { text: "continued report" } };
		},
	});
	seedRepository(harness.root);
	const off = harness.engine.subscribe(event => {
		if (event.type === "settled" && event.outcome.status === "completed" && !receipt) {
			receipt = harness.engine.sendMessage({ to: event.agentId, message: "Continue immediately" }, ROOT_CALLER, "worktree-cleanup-race");
		}
	});
	t.after(async () => { off(); holdContinuation.resolve(); await harness.close(); });
	await harness.parent.prompt("Delegate", { source: "extension" });
	await continuationStarted.promise;
	assert.ok(receipt);
	assert.equal((await receipt).success, true);
	const id = [...harness.children.keys()][0];
	// The first notice is emitted only after that run's worktree cleanup finishes.
	await until(() => outbox(harness).some(notice => notice.agentId === id));
	const conversation = harness.engine.control.get(id)!;
	assert.equal(conversation.meta.runs.length, 2);
	assert.ok(conversation.active);
	assert.equal(conversation.active.runId, conversation.meta.runs[1].runId);
	assert.equal(conversation.meta.worktreeCleanlyRemoved, false);
	assert.equal(existsSync(conversation.meta.cwd), true);
	assert.equal(readFileSync(join(conversation.meta.cwd, "seed.txt"), "utf8"), "seed");
	await harness.engine.userStop(id);
	await until(() => !conversation.active);
	await conversation.exiting;
});

test("user-stop during SubagentStart survives setup and prevents session creation and model writes", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const harness = await createHarness({
		parent: foregroundParent,
		child: () => ({ index }) => index === 0 ? { tools: [{ name: "write", args: { path: join(harness.root, "MODEL_AFTER_STOP"), content: "forbidden" } }] } : { text: "done" },
	});
	const hook = gatedHook(harness, "SubagentStart");
	t.after(async () => { hook.release(); await harness.close(); });
	const prompt = harness.parent.prompt("Delegate", { source: "extension" });
	await until(() => existsSync(hook.ready));
	const id = [...harness.engine.control.conversations.keys()][0];
	assert.equal(harness.children.size, 0, "start hook still holds setup before child creation");
	await harness.engine.userStop(id);
	hook.release();
	await prompt;
	const conversation = harness.engine.control.get(id)!;
	await until(() => !conversation.active);
	await conversation.exiting;
	assert.equal(harness.requests.children.get(id) ?? 0, 0);
	assert.equal(harness.children.has(id), false);
	assert.equal(existsSync(join(harness.root, "MODEL_AFTER_STOP")), false);
	assert.equal(conversation.meta.runs[0].status, "killed");
	assert.equal(conversation.meta.runs[0].killedBy, "user");
});

test("shutdown after root detachment still cancels and drains its streaming child", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const hold = deferred();
	const harness = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Running", prompt: "Wait" } }] } : { text: "done" },
		child: () => () => ({ wait: hold.promise, then: { text: "released" } }),
	});
	t.after(async () => { hold.resolve(); await harness.close(); });
	await harness.parent.prompt("Delegate", { source: "extension" });
	const id = [...harness.children.keys()][0];
	await until(() => harness.requests.children.get(id) === 1);
	assert.equal(harness.children.get(id)!.isStreaming, true);
	harness.engine.detachRoot();
	await harness.engine.shutdownRoot("quit");
	assert.equal(harness.engine.control.activeRuns(), 0);
	assert.equal(harness.engine.control.get(id)!.active, undefined);
	assert.equal(harness.children.get(id)!.isStreaming, false);
	assert.equal(harness.engine.control.get(id)!.meta.runs[0].status, "killed");
	assert.equal(harness.engine.control.get(id)!.meta.runs[0].killedBy, "session-end");
});

test("queued steering at a one-turn final answer continues in a new run, never an extra turn", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const firstAnswer = deferred();
	const requestRuns: (string | undefined)[] = [];
	const harness = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "One turn", prompt: "Wait", subagent_type: "one" } }] } : { text: "done" },
		agentFiles: { "one.md": "---\nname: one\ndescription: one turn\nmaxTurns: 1\n---\nWork." },
		child: id => ({ index }) => {
			requestRuns.push(harness.engine.control.get(id)?.active?.runId);
			return index === 0 ? { wait: firstAnswer.promise, then: { text: "first final answer" } } : { text: "second final answer" };
		},
	});
	t.after(async () => { firstAnswer.resolve(); await harness.close(); });
	await harness.parent.prompt("Delegate", { source: "extension" });
	const id = [...harness.children.keys()][0];
	await until(() => requestRuns.length === 1);
	const receipt = await harness.engine.sendMessage({ to: id, message: "Also do another thing" }, ROOT_CALLER, "queued-at-turn-limit");
	assert.equal(receipt.success, true);
	firstAnswer.resolve();
	const conversation = harness.engine.control.get(id)!;
	await until(() => conversation.meta.runs.length >= 2 && !conversation.active);
	await conversation.exiting;
	assert.equal(harness.requests.children.get(id), 2);
	assert.equal(conversation.meta.runs.length, 2);
	assert.deepEqual(conversation.meta.runs.map(run => run.classification), ["partial-max-turns", "completed"]);
	assert.deepEqual(requestRuns, conversation.meta.runs.map(run => run.runId));
	assert.equal(conversation.meta.runs[0].resultText, "first final answer");
	assert.equal(conversation.meta.runs[1].resultText, "second final answer");
	assert.equal(harness.engine.inbox(id).undelivered().length, 0);
});

test("an automatically reserved continuation revalidates a definition revoked during settlement", { timeout: 10_000 }, async t => {
	noNetwork(t);
	let now = 10_000;
	const harness = await createHarness({
		now: () => now,
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Custom", prompt: "Answer", subagent_type: "custom" } }] } : { text: "done" },
		agentFiles: { "custom.md": "---\nname: custom\ndescription: custom\n---\nWork." },
		child: () => ({ index }) => ({ text: `answer ${index}` }),
	});
	const hook = gatedHook(harness, "SubagentStop", { continue: false });
	t.after(async () => { hook.release(); await harness.close(); });
	await harness.parent.prompt("Delegate", { source: "extension" });
	await until(() => existsSync(hook.ready));
	const id = [...harness.children.keys()][0];
	const receipt = await harness.engine.sendMessage({ to: id, message: "Continue after settlement" }, ROOT_CALLER, "automatic-revocation");
	assert.equal(receipt.success, true, "input was accepted while the original run was still live");
	rmSync(join(harness.root, "agent", "agents", "custom.md"));
	now += 2_001;
	assert.equal((await harness.engine.definitions()).active.has("custom"), false);
	hook.release();
	const conversation = harness.engine.control.get(id)!;
	await until(() => conversation.meta.runs.length >= 2 && !conversation.active);
	await conversation.exiting;
	assert.equal(conversation.meta.runs.length, 2);
	assert.equal(conversation.meta.runs[1].status, "failed");
	assert.ok(outbox(harness).some(notice => notice.runId === conversation.meta.runs[1].runId && /no longer available/i.test(notice.payload.failure ?? "")));
	assert.equal(harness.requests.children.get(id), 1, "the refused automatic run never contacts its model");
	assert.equal(harness.engine.inbox(id).all().length, 1);
	assert.equal(harness.engine.inbox(id).all()[0].state, "refused");
});

test("user-stop cancels a live SubagentStop process even after Pi's stream signal ends", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const harness = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Stop hook", prompt: "Answer" } }] } : { text: "done" },
		child: () => () => ({ text: "answer" }),
	});
	const hook = gatedHook(harness, "SubagentStop");
	t.after(async () => { hook.release(); await harness.close(); });
	await harness.parent.prompt("Delegate", { source: "extension" });
	await until(() => existsSync(hook.ready));
	const id = [...harness.children.keys()][0];
	assert.equal(harness.children.get(id)!.agent.signal, undefined, "the hook runs after the model signal's lifetime");
	await harness.engine.userStop(id);
	const conversation = harness.engine.control.get(id)!;
	await until(() => !conversation.active);
	await conversation.exiting;
	// Release only after cancellation has drained: a surviving hook would now write its marker.
	hook.release();
	await nextTick();
	assert.equal(existsSync(hook.after), false);
	assert.equal(harness.requests.children.get(id), 1);
	assert.equal(conversation.meta.runs[0].status, "killed");
	assert.equal(conversation.meta.runs[0].killedBy, "user");
});

test("failed foreground Agent results still bill all child usage exactly once", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const harness = await createHarness({
		parent: foregroundParent,
		child: (_id, session) => {
			session.settingsManager.applyOverrides({ retry: { enabled: false } });
			return ({ index }) => index === 0 ? { tools: [{ name: "read", args: { path: join(harness.root, "seed.txt") } }] } : { error: "invalid_request_error: request failed" };
		},
	});
	t.after(() => harness.close());
	writeFileSync(join(harness.root, "seed.txt"), "seed");
	await harness.parent.prompt("Delegate", { source: "extension" });
	const id = [...harness.children.keys()][0];
	const result = harness.parent.messages.find(message => message.role === "toolResult" && message.toolName === "Agent");
	assert.ok(result && result.role === "toolResult");
	assert.equal(result.isError, true);
	assert.equal(harness.requests.children.get(id), 2);
	const summary = harness.engine.control.get(id)!.meta.runs[0];
	assert.equal(summary.status, "failed");
	assert.equal(summary.usage!.billable.totalTokens, 22);
	assert.equal(result.usage?.totalTokens, 22);
	assert.equal(harness.parent.getSessionStats().tokens.total, harness.requests.parent * 11 + 22);
	const before = harness.parent.getSessionStats().tokens.total;
	await harness.engine.readResult(id, ROOT_CALLER, {});
	await harness.engine.readResult(id, ROOT_CALLER, {});
	assert.equal(harness.parent.getSessionStats().tokens.total, before, "result reads do not charge child usage again");
});

for (const revoke of [false, true]) test(`yield during a parked owner's eligibility check (revoked: ${revoke})`, { timeout: 15_000 }, async t => {
	noNetwork(t);
	const child = deferred(), checking = deferred(), resume = deferred();
	const requests: string[] = [];
	let owner = "";
	const h = await createHarness({
		agentFiles: { "owner.md": "---\nname: owner\ndescription: owner\n---\nDelegate." },
		parent: ({ index, messages }) => {
			requests.push(JSON.stringify(messages));
			if (index === 0) return { tools: [{ name: "Agent", args: { description: "Owner", prompt: "Delegate", subagent_type: "owner" } }] };
			if (index === 1) return { wait: checking.promise, then: { tools: [{ name: "YieldToAgents", args: {} }] } };
			return { text: "Done" };
		},
		child: id => {
			owner ||= id;
			return ({ index }) => id !== owner ? { wait: child.promise, then: { text: "child report" } }
				: index === 0 ? { tools: [{ name: "Agent", args: { description: "Child", prompt: "Check" } }] }
				: { text: index === 1 ? "parking" : "owner verdict" };
		},
	});
	t.after(() => { child.resolve(); checking.resolve(); resume.resolve(); return h.close(); });
	const prompt = h.parent.prompt("Delegate", { source: "extension" });
	await until(() => h.engine.control.get(owner)?.disposition === "parked");
	await h.engine.teardown(owner);
	const definitions = await h.engine.definitions();
	t.mock.method(h.engine, "definitions", async () => {
		checking.resolve();
		await resume.promise;
		return revoke ? { ...definitions, active: new Map() } : definitions;
	}, { times: 1 });
	child.resolve();
	await prompt;
	assert.equal(requests.length, 2, "yield must not issue another request while the owner resumes");
	resume.resolve();
	await until(() => requests.length === 3 && !h.parent.isStreaming);
	assert.match(requests[2], revoke ? /no longer available/ : /owner verdict/);
	assert.equal(h.engine.canYield(), false);
});

for (const asking of [false, true]) test(`stopping a parked nested worker releases its owner's assignment (awaiting answer: ${asking})`, { timeout: 15_000 }, async t => {
	noNetwork(t);
	const gate = deferred(), ids: string[] = [];
	const delegate = () => ({ tools: [{ name: "Agent", args: { description: "Nested", prompt: "Check" } }] });
	const h = await createHarness({
		parent: ({ index }) => index === 0 ? delegate() : { text: "Done" },
		child: id => {
			const depth = ids.push(id);
			return ({ index }) => {
				if (depth === 3) return { wait: gate.promise, then: { text: "unused" } };
				if (index === 0) return delegate();
				if (depth === 1 && index === 1 && asking) return { tools: [{ name: "needs_answer", args: { question: "Proceed?" } }] };
				return { text: index === 1 ? "parking" : "owner finished" };
			};
		},
	});
	t.after(() => { gate.resolve(); return h.close(); });
	await h.parent.prompt("Delegate", { source: "extension" });
	await until(() => ids.length === 3 && h.engine.control.get(ids[1])?.disposition === "parked"
		&& h.engine.control.get(ids[0])?.disposition === (asking ? "evictable" : "parked"));
	await h.engine.userStop(ids[1]);
	if (asking) {
		assert.equal(h.requests.children.get(ids[0]), 2, "a stop must not answer the question");
		await h.engine.sendMessage({ to: ids[0], message: "Proceed" }, ROOT_CALLER, "reply");
	}
	await until(() => h.engine.control.activeRuns() === 0 && !h.parent.isStreaming);
	assert.equal(h.requests.children.get(ids[1]), 2, "the stopped worker never resumes");
	assert.match(JSON.stringify(h.parent.messages), /owner finished/);
	assert.equal(h.engine.canYield(), false);
});

test("a nested foreground report cannot park its owner behind worktree cleanup", { timeout: 15_000 }, async t => {
	noNetwork(t);
	const cleaning = deferred(), release = deferred(), collect = deferred();
	let owner = "", child = "";
	const requests: string[] = [];
	const h = await createHarness({
		parent: ({ index, messages }) => {
			requests.push(JSON.stringify(messages));
			if (index === 0) return { tools: [{ name: "Agent", args: { description: "Owner", prompt: "Delegate" } }] };
			if (index === 1) return { wait: collect.promise, then: { tools: [{ name: "YieldToAgents", args: {} }] } };
			return { text: "Done" };
		},
		child: id => {
			if (!owner) owner = id;
			else child = id;
			return ({ index }) => id === owner && index === 0
				? { tools: [{ name: "Agent", args: { description: "Child", prompt: "Check", run_in_background: false, isolation: "worktree" } }] }
				: { text: id === owner ? "owner verdict" : "nested result" };
		},
	});
	t.after(() => { release.resolve(); collect.resolve(); return h.close(); });
	seedRepository(h.root);
	const engine = h.engine as unknown as { releaseWorktree(meta: AgentMeta): Promise<boolean> };
	const cleanup = engine.releaseWorktree.bind(engine);
	engine.releaseWorktree = async meta => { cleaning.resolve(); await release.promise; return cleanup(meta); };
	const prompt = h.parent.prompt("Delegate", { source: "extension" });
	await cleaning.promise;
	await until(() => !h.engine.control.get(owner)?.active);
	release.resolve();
	await h.engine.teardown(child);
	collect.resolve();
	await prompt;
	assert.equal(requests.length, 3);
	assert.match(requests[2], /owner verdict/);
	assert.equal(h.engine.canYield(), false);
});

test("a nested foreground child's passive notice never queues input or relaunches its owner", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const ids: string[] = [];
	const harness = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Owner", prompt: "Call child", subagent_type: "owner", run_in_background: false } }] } : { text: "done" },
		agentFiles: { "owner.md": "---\nname: owner\ndescription: owner\nmaxTurns: 1\n---\nWork." },
		child: id => {
			ids.push(id);
			return ({ index }) => id === ids[0] && index === 0 ? { tools: [{ name: "Agent", args: { description: "Nested", prompt: "Answer", run_in_background: false } }] } : { text: "done" };
		},
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Delegate", { source: "extension" });
	assert.equal(ids.length, 2);
	const owner = harness.engine.control.get(ids[0])!;
	await until(() => !owner.active && outbox(harness).some(notice => notice.agentId === ids[1]));
	await owner.exiting;
	await nextTick();
	const childNotices = outbox(harness).filter(notice => notice.agentId === ids[1]);
	assert.ok(childNotices.length > 0);
	assert.ok(childNotices.every(notice => notice.passive));
	assert.equal(harness.engine.inbox(ids[0]).all().length, 0);
	assert.equal(harness.requests.children.get(ids[0]), 1);
	assert.equal(owner.meta.runs.length, 1);
	assert.equal(owner.meta.runs[0].classification, "partial-max-turns");
	assert.equal(owner.active, undefined);
});

test("a nested conversation fork inherits its immediate owner's effort rather than the root's", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const ids: string[] = [];
	const harness = await createHarness({
		env: { PI_SUBAGENT_FORK: "1" },
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Owner", prompt: "Fork", subagent_type: "owner", run_in_background: false } }] } : { text: "done" },
		agentFiles: { "owner.md": "---\nname: owner\ndescription: owner\neffort: low\n---\nWork." },
		child: id => {
			ids.push(id);
			return ({ index }) => id === ids[0] && index === 0 ? { tools: [{ name: "Agent", args: { description: "Fork", prompt: "Answer", subagent_type: "fork", run_in_background: false } }] } : { text: "done" };
		},
	});
	t.after(() => harness.close());
	harness.parent.setThinkingLevel("high");
	await harness.parent.prompt("Delegate", { source: "extension" });
	assert.equal(ids.length, 2);
	assert.equal(harness.parent.thinkingLevel, "high");
	assert.equal(harness.children.get(ids[0])!.thinkingLevel, "low");
	assert.equal(harness.children.get(ids[1])!.thinkingLevel, "low");
	assert.equal(harness.engine.control.get(ids[1])!.meta.isFork, true);
	assert.equal(harness.engine.control.get(ids[1])!.meta.effort!.effective, "low");
});

test("root shutdown waits for a settled run's teardown fence before returning", { timeout: 15_000 }, async t => {
	noNetwork(t);
	const harness = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Isolated", prompt: "Fail", isolation: "worktree", run_in_background: false } }] } : { text: "done" },
		child: (_id, session) => {
			session.settingsManager.applyOverrides({ retry: { enabled: false } });
			return () => ({ error: "invalid_request_error: request failed" });
		},
	});
	seedRepository(harness.root);
	// Hold genuine post-settlement teardown in its interrupted-stop fallback.
	// Unlike relying on Git's speed, this guarantees shutdown encounters a live fence.
	const hook = gatedHook(harness, "SubagentStop");
	t.after(async () => { hook.release(); await harness.close(); });
	await harness.parent.prompt("Delegate", { source: "extension" });
	await until(() => existsSync(hook.ready));
	const id = [...harness.children.keys()][0];
	const conversation = harness.engine.control.get(id)!;
	assert.equal(conversation.active, undefined);
	assert.ok(conversation.exiting);
	assert.equal(existsSync(conversation.meta.cwd), true);
	let teardownFinished = false, shutdownReturned = false;
	void conversation.exiting.then(() => { teardownFinished = true; });
	const shuttingDown = harness.engine.shutdownRoot("quit").then(() => { shutdownReturned = true; });
	await nextTick();
	assert.equal(shutdownReturned, false, "shutdown must wait even though the provider run has already settled");
	assert.equal(teardownFinished, false);
	hook.release();
	await shuttingDown;
	assert.equal(teardownFinished, true);
	assert.equal(existsSync(hook.after), true);
	assert.equal(conversation.meta.worktreeCleanlyRemoved, true);
	assert.equal(existsSync(conversation.meta.cwd), false);
	assert.equal(harness.engine.control.activeRuns(), 0);
});

test("caller abort during session initialization is not lost before the foreground abort listener attaches", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const controller = new AbortController();
	let initialized = false;
	const harness = await createHarness({
		parent: () => ({ text: "unused" }),
		child: () => {
			initialized = true;
			controller.abort();
			return ({ index }) => index === 0 ? { tools: [{ name: "write", args: { path: join(harness.root, "AFTER_INIT_ABORT.txt"), content: "forbidden" } }] } : { text: "done" };
		},
	});
	t.after(() => harness.close());
	const result = await harness.engine.spawn({ description: "Abort initialization", prompt: "Write", run_in_background: false }, ROOT_CALLER, {
		toolCallId: "abort-during-init", ctx: harness.parent.extensionRunner.createContext(), signal: controller.signal,
	});
	assert.equal(initialized, true);
	assert.equal(controller.signal.aborted, true);
	assert.equal((result.details as { status: string }).status, "killed");
	const conversation = [...harness.engine.control.conversations.values()][0];
	await harness.engine.teardown(conversation.meta.agentId);
	assert.equal(conversation.active, undefined);
	assert.equal(conversation.meta.runs[0].status, "killed");
	assert.equal(existsSync(join(harness.root, "AFTER_INIT_ABORT.txt")), false);
});

test("concurrent resumes of one workflow run admit exactly one new task", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const hold = deferred(), childStarted = deferred();
	const harness = await createHarness({
		env: { PI_WORKFLOW_APPROVE: "1" }, parent: () => ({ text: "done" }),
		child: () => () => { childStarted.resolve(); return { wait: hold.promise, then: { text: "continued" } }; },
	});
	t.after(async () => { hold.resolve(); await harness.close(); });
	const manager = harness.engine.workflows(), ctx = harness.parent.extensionRunner.createContext();
	const script = (body: string) => `export const meta={name:'resume-race',description:'Regression'}; ${body}`;
	const first = await manager.launch({ script: script("return 1;") }, ctx);
	assert.notEqual(first.isError, true, first.text);
	const receipt = first.details as { runId: string; taskId: string };
	await until(() => outbox(harness).some(notice => notice.agentId === receipt.taskId));
	const input = { script: script("return await agent('Hold the accepted resume');"), resumeFromRunId: receipt.runId };
	const resumed = await Promise.all([manager.launch(input, ctx), manager.launch(input, ctx)]);
	const accepted = resumed.filter(result => !result.isError), refused = resumed.filter(result => result.isError);
	assert.equal(accepted.length, 1);
	assert.equal(refused.length, 1);
	assert.match(refused[0].text, /already being resumed|still running|still active/i);
	const next = accepted[0].details as { runId: string; taskId: string };
	assert.equal(next.runId, receipt.runId);
	assert.notEqual(next.taskId, receipt.taskId);
	assert.equal(manager.has(next.taskId), true);
	await childStarted.promise;
	assert.equal(harness.children.size, 1);
	assert.equal(harness.engine.control.activeRuns(), 1);
});

test("workflow Bash clamp decodes exact and prefix rules before authorizing real shell calls", { timeout: 15_000 }, async t => {
	noNetwork(t);
	const commands = ["pwd", "git status --short", "git log --oneline", "pwd -P", "printf forbidden > CLAMP_FORBIDDEN.txt"];
	const script = "export const meta={name:'clamp',description:'Clamp regression'}; return await agent('Exercise shell rules',{bashCommandClamp:['Bash(pwd)','Bash(git status:*)']});";
	const harness = await createHarness({
		env: { PI_WORKFLOW_APPROVE: "1" },
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Workflow", args: { script } }] } : { text: "done" },
		child: () => ({ index }) => index === 0 ? { tools: commands.map(command => ({ name: "bash", args: { command } })) } : { text: "shell checks finished" },
	});
	t.after(() => harness.close());
	seedRepository(harness.root);
	await harness.parent.prompt("Run the clamped shell workflow", { source: "extension" });
	await until(() => [...harness.children.values()].some(child => child.messages.filter(message => message.role === "toolResult" && message.toolName === "bash").length === commands.length));
	const child = [...harness.children.values()][0];
	const results = child.messages.filter(message => message.role === "toolResult" && message.toolName === "bash");
	assert.equal(results.length, commands.length);
	for (const [index, result] of results.entries()) {
		assert.ok(result.role === "toolResult");
		assert.equal(result.isError, index >= 2, `${commands[index]}: ${JSON.stringify(result.content)}`);
		if (index >= 2) assert.match(JSON.stringify(result.content), /Only these commands are allowed/);
	}
	assert.equal(existsSync(join(harness.root, "CLAMP_FORBIDDEN.txt")), false);
	await until(() => harness.engine.control.activeRuns() === 0);
});

test("interactive /skill:name without arguments launches the fresh skill agent instead of rejecting its empty invocation prompt", { timeout: 10_000 }, async t => {
	noNetwork(t);
	const hold = deferred();
	const harness = await createHarness({ parent: () => ({ text: "done" }), child: () => () => ({ wait: hold.promise, then: { text: "skill completed" } }) });
	t.after(async () => { hold.resolve(); await harness.close(); });
	const dir = join(harness.root, "agent", "skills", "reviewskill");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "SKILL.md"), "---\nname: reviewskill\ndescription: Skill regression\ncontext: fork\ndisable-model-invocation: true\n---\nPerform the no-argument skill task.\n");
	assert.ok(harness.engine.userForkSkill("reviewskill"));
	const result = await harness.parent.extensionRunner.emitInput("/skill:reviewskill", undefined, "interactive");
	assert.equal(result.action, "handled");
	await until(() => harness.children.size === 1 && [...harness.requests.children.values()][0] === 1);
	const conversation = [...harness.engine.control.conversations.values()][0];
	assert.equal(conversation.meta.skill?.name, "reviewskill");
	assert.equal(conversation.meta.isFork, undefined, "a skill-scoped child is not a conversation-history fork");
	assert.equal(conversation.meta.runs[0].status, "running");
	assert.match(JSON.stringify([...harness.children.values()][0].messages), /Perform the no-argument skill task/);
	assert.equal(harness.requests.parent, 0, "the handled command launches the child without querying the root model");
	hold.resolve();
	await until(() => !conversation.active);
	assert.equal(conversation.meta.runs[0].status, "completed");
});

for (const stop of ["session end", "parent TaskStop"] as const) test(`a ${stop} cancels a foreground grandchild without user-stopping it`, { timeout: 20_000 }, async t => {
	noNetwork(t);
	const never = deferred();
	let owner = "";
	let child = "";
	const harness = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "owner", prompt: "start" } }] } : { text: "ok" },
		child: id => {
			if (!owner) owner = id;
			else child = id;
			return ({ index }) => id === owner
				? (index === 0 ? { tools: [{ name: "Agent", args: { description: "fg", prompt: "work", run_in_background: false } }] } : { text: "owner done" })
				: { wait: never.promise, then: { text: "late" } };
		},
	});
	t.after(async () => { never.resolve(); await harness.close(); });
	await harness.parent.prompt("go", { source: "extension" });
	await until(() => Boolean(child) && Boolean(harness.engine.control.get(child)?.active));
	if (stop === "session end") await harness.engine.shutdownRoot("quit");
	else await harness.engine.stop(owner, ROOT_CALLER);
	const conversation = harness.engine.control.get(child)!;
	await until(() => !conversation.active);
	assert.equal(conversation.meta.stoppedByUser, undefined, "the child stays resumable");
	assert.equal(conversation.meta.runs.at(-1)?.killedBy, stop === "session end" ? "session-end" : "parent");
});

/** A pane transport whose resumed runs complete only when told to. */
class CrashPort {
	phase: "running" | "completed" = "completed";
	private sequence = 0;
	readonly prompts: string[] = [];
	private readonly listeners = new Set<(notice: never) => void>();
	proxy(meta: AgentMeta, ref: { agentId: string; runId: string }): AgentMeta { return { ...structuredClone(meta), backend: "herdr", herdr: ref } as AgentMeta; }
	async spawn(_request: unknown, _ctx: unknown, meta: AgentMeta) { const runId = `p${++this.sequence}`; return { agentId: "pane", runId, text: "ok", meta: this.proxy(meta, { agentId: "pane", runId }) }; }
	async resume(meta: AgentMeta, prompt: string) { this.prompts.push(prompt); const runId = `p${++this.sequence}`; return { runId, text: "ok", meta: this.proxy(meta, { agentId: "pane", runId }) }; }
	async read(meta: AgentMeta) { return { phase: this.phase, status: this.phase, resultText: "done", text: "done", runId: meta.herdr!.runId! }; }
	async deliver() { return { ok: true as const, state: "submitted" as const }; }
	async cancel() { return { acknowledged: false, message: "ok" }; }
	onNotice(listener: (notice: never) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
	async acknowledge() {}
	complete(meta: AgentMeta) {
		this.phase = "completed";
		for (const listener of this.listeners) listener({ noticeId: `n${this.sequence}`, agentId: meta.agentId, herdrAgentId: "pane", runId: meta.herdr!.runId!, phase: "completed", text: "done" } as never);
	}
}

test("a restart after a pane accepted a continuation does not run its input again", { timeout: 30_000 }, async t => {
	noNetwork(t);
	const harness = await createHarness({
		panes: true,
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "pane", prompt: "start", backend: "pane", run_in_background: false } }] } : { text: "ok" },
		child: () => () => ({ text: "unused" }),
	});
	const port = new CrashPort();
	type Internals = { deps: ConstructorParameters<typeof Engine>[0]; root: { pi: never; ctx: never }; paneRuns: { host: { includeEnvelopes(...args: unknown[]): void } } };
	const internals = harness.engine as unknown as Internals;
	const detach = harness.engine.attachHerdr(port as never);
	let recovered: Engine | undefined;
	t.after(async () => { await recovered?.shutdownRoot("quit"); await harness.close(); });
	await harness.parent.prompt("go", { source: "extension" });
	const id = [...harness.engine.control.conversations.keys()][0];
	await until(() => !harness.engine.control.get(id)?.exiting);
	// The crash point: durable state copied just before the inclusion write.
	const snapshot = join(harness.root, "crash-snapshot");
	const include = internals.paneRuns.host.includeEnvelopes.bind(internals.paneRuns.host);
	t.mock.method(internals.paneRuns.host, "includeEnvelopes", (...args: unknown[]) => { cpSync(join(harness.root, "agent"), snapshot, { recursive: true }); include(...args); });
	port.phase = "running";
	await harness.engine.sendMessage({ to: id, message: "execute exactly once" }, ROOT_CALLER, "steer");
	await until(() => port.prompts.length === 1 && existsSync(snapshot));
	const root = internals.root;
	detach();
	harness.engine.detachRoot();
	recovered = new Engine({ ...internals.deps, agentDir: snapshot });
	await recovered.bindRoot(root.pi, root.ctx);
	assert.equal(recovered.canYield(), false, "a detached pane cannot wake the coordinator");
	recovered.attachHerdr(port as never);
	assert.equal(recovered.canYield(), true, "the restored pane owns its outstanding report");
	assert.equal(recovered.inbox(id).undelivered().length, 0);
	port.complete(recovered.control.get(id)!.meta);
	const conversation = recovered.control.get(id)!;
	await until(() => !conversation.active);
	await new Promise(resolve => setTimeout(resolve, 200));
	assert.deepEqual(port.prompts, ["execute exactly once"]);
	assert.equal(recovered.canYield(), false);
});

test("withdrawing the task a finished worktree agent was parked for still removes its unchanged worktree", { timeout: 20_000 }, async t => {
	noNetwork(t);
	const finish = deferred();
	const harness = await createHarness({
		env: { PI_MAX_CONCURRENT_SUBAGENTS: "1" },
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Isolated", prompt: "Answer", isolation: "worktree", name: "w" } }] } : { text: "done" },
		child: () => () => ({ wait: finish.promise, then: { text: "report" } }),
	});
	seedRepository(harness.root);
	t.after(async () => { finish.resolve(); await harness.close(); });
	await harness.parent.prompt("Delegate", { source: "extension" });
	await until(() => harness.children.size === 1);
	const id = [...harness.children.keys()][0];
	const conversation = harness.engine.control.get(id)!;
	const receipt = await harness.engine.sendMessage({ to: id, message: "queued", queue: true }, ROOT_CALLER, "q");
	// Another agent holds the only slot when this run completes, so the queued task parks for admission.
	const control = harness.engine.control as unknown as { running: number };
	control.running++;
	finish.resolve();
	await until(() => conversation.disposition === "parked" && Boolean(conversation.queueParked));
	harness.engine.editQueue({ to: id, action: "withdraw", id: receipt.envelopeId }, ROOT_CALLER);
	control.running--;
	(harness.engine as unknown as { wake(agentId: string): void }).wake(id);
	await until(() => conversation.meta.worktreeCleanlyRemoved === true && !conversation.exiting);
	assert.equal(conversation.disposition, "evictable");
	assert.equal(conversation.meta.worktreeCleanlyRemoved, true);
	assert.equal(existsSync(conversation.meta.worktree!.path), false);
	assert.equal(conversation.meta.runs.length, 1);
});

test("a reattached pane stays stoppable when its inbox is unreadable", { timeout: 30_000 }, async t => {
	noNetwork(t);
	const harness = await createHarness({
		panes: true,
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "pane", prompt: "start", backend: "pane" } }] } : { text: "ok" },
		child: () => () => ({ text: "unused" }),
	});
	const port = new CrashPort();
	port.phase = "running";
	const internals = harness.engine as unknown as { deps: ConstructorParameters<typeof Engine>[0]; root: { pi: never; ctx: never } };
	const detach = harness.engine.attachHerdr(port as never);
	let recovered: Engine | undefined;
	t.after(async () => { await recovered?.shutdownRoot("quit"); await harness.close(); });
	await harness.parent.prompt("go", { source: "extension" });
	const id = [...harness.engine.control.conversations.keys()][0];
	await until(() => harness.engine.control.get(id)?.active?.phase === "running");
	const root = internals.root;
	detach();
	harness.engine.detachRoot();
	const dir = join(harness.root, "recovered");
	cpSync(join(harness.root, "agent"), dir, { recursive: true });
	writeFileSync(agentFiles(dir, harness.engine.sessionId!, id).inboxFile, "invalid committed journal record\n");
	recovered = new Engine({ ...internals.deps, agentDir: dir });
	await recovered.bindRoot(root.pi, root.ctx);
	recovered.attachHerdr(port as never);
	assert.ok(recovered.control.get(id)?.active);
	assert.match((await recovered.stop(id, ROOT_CALLER)).text, /^Stopping/);
});

test("an owner ending its run with needs_answer does not user-stop its foreground child", { timeout: 20_000 }, async t => {
	noNetwork(t);
	const never = deferred();
	let owner = "";
	const harness = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "owner", prompt: "start" } }] } : { text: "ok" },
		child: id => {
			if (!owner) owner = id;
			return ({ index }) => id === owner
				? (index === 0 ? { tools: [{ name: "Agent", args: { description: "fg", prompt: "work", run_in_background: false } }] } : { text: "owner done" })
				: { wait: never.promise, then: { text: "late" } };
		},
	});
	t.after(async () => { never.resolve(); await harness.close(); });
	await harness.parent.prompt("go", { source: "extension" });
	const grandchild = () => [...harness.engine.control.conversations.values()].find(conversation => conversation.meta.parentAgentId === owner);
	await until(() => grandchild()?.active?.phase === "running");
	harness.engine.needsAnswer(owner, "which option?");
	await until(() => !grandchild()!.active);
	assert.equal(grandchild()!.meta.stoppedByUser, undefined);
	assert.equal(grandchild()!.meta.runs.at(-1)?.killedBy, "parent");
});

test("a user stop of a worktree agent parked for a queued-task slot removes its unchanged worktree", { timeout: 20_000 }, async t => {
	noNetwork(t);
	const finish = deferred();
	const harness = await createHarness({
		env: { PI_MAX_CONCURRENT_SUBAGENTS: "1" },
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Isolated", prompt: "Answer", isolation: "worktree", name: "w" } }] } : { text: "done" },
		child: () => () => ({ wait: finish.promise, then: { text: "report" } }),
	});
	seedRepository(harness.root);
	t.after(async () => { finish.resolve(); await harness.close(); });
	await harness.parent.prompt("Delegate", { source: "extension" });
	await until(() => harness.children.size === 1);
	const id = [...harness.children.keys()][0];
	const conversation = harness.engine.control.get(id)!;
	await harness.engine.sendMessage({ to: id, message: "queued", queue: true }, ROOT_CALLER, "q");
	const control = harness.engine.control as unknown as { running: number };
	control.running++;
	finish.resolve();
	await until(() => conversation.disposition === "parked" && Boolean(conversation.queueParked));
	await harness.engine.userStop(id);
	control.running--;
	await until(() => conversation.meta.worktreeCleanlyRemoved === true && !conversation.exiting);
	assert.equal(conversation.disposition, "stopped");
	assert.equal(conversation.meta.worktreeCleanlyRemoved, true);
	assert.equal(existsSync(conversation.meta.worktree!.path), false);
});

test("a user stop of an owner parked on its running child removes the owner's worktree only after the child settles", { timeout: 20_000 }, async t => {
	noNetwork(t);
	let owner = "";
	const harness = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Isolated", prompt: "Answer", isolation: "worktree", name: "w" } }] } : { text: "done" },
		child: id => {
			if (!owner) owner = id;
			return ({ index }) => id === owner
				? (index === 0 ? { tools: [{ name: "Agent", args: { description: "bg", prompt: "work", run_in_background: true } }] } : { text: "owner done" })
				: { tools: [{ name: "bash", args: { command: "sleep 1; echo wrote" } }] };
		},
	});
	seedRepository(harness.root);
	t.after(() => harness.close());
	await harness.parent.prompt("Delegate", { source: "extension" });
	await until(() => Boolean(owner) && harness.engine.control.get(owner)?.disposition === "parked", 8000);
	const ownerConversation = harness.engine.control.get(owner)!;
	const child = [...harness.engine.control.conversations.values()].find(conversation => conversation.meta.parentAgentId === owner)!;
	const engine = harness.engine as unknown as { releaseWorktree(meta: unknown): Promise<boolean> };
	const original = engine.releaseWorktree.bind(engine);
	let childActiveAtRelease: boolean | undefined;
	engine.releaseWorktree = async (meta: unknown) => { if (meta === ownerConversation.meta) childActiveAtRelease = Boolean(child.active); return original(meta); };
	assert.equal(harness.engine.canYield(), true);
	await harness.engine.userStop(owner);
	assert.equal(harness.engine.canYield(), false, "the stopped owner no longer owes a report");
	await until(() => ownerConversation.meta.worktreeCleanlyRemoved === true && !ownerConversation.exiting && !child.active, 8000);
	assert.equal(childActiveAtRelease, false);
	assert.equal(ownerConversation.meta.worktreeCleanlyRemoved, true);
});

test("an idle owner still takes a steer while its worktree cleanup waits on a running grandchild", { timeout: 30_000 }, async t => {
	noNetwork(t);
	const never = deferred();
	const gate = deferred();
	const ids: string[] = [];
	const harness = await createHarness({
		env: { PI_MAX_CONCURRENT_SUBAGENTS: "3" },
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Isolated", prompt: "Answer", isolation: "worktree", name: "w" } }] } : { text: "done" },
		child: id => {
			ids.push(id);
			const role = ids.length;
			return ({ index }) => {
				if (role === 1) return index === 0 ? { tools: [{ name: "Agent", args: { description: "c", prompt: "c", run_in_background: true } }] } : index === 1 ? { wait: gate.promise, then: { text: "owner done" } } : { text: "steered" };
				if (role === 2) return index === 0 ? { tools: [{ name: "Agent", args: { description: "g", prompt: "g", run_in_background: true } }] } : { error: "invalid request: permanent" };
				return { wait: never.promise, then: { text: "late" } };
			};
		},
	});
	seedRepository(harness.root);
	t.after(async () => { never.resolve(); gate.resolve(); await harness.close(); });
	await harness.parent.prompt("Delegate", { source: "extension" });
	await until(() => ids.length === 3, 8000);
	const [owner, child, grandchild] = ids.map(id => harness.engine.control.get(id)!);
	// The child fails, so the owner holds no edge on the grandchild, which keeps running.
	await until(() => child.meta.runs.at(-1)?.status === "failed" && Boolean(owner.active), 8000);
	const receipt = await harness.engine.sendMessage({ to: owner.meta.agentId, message: "queued", queue: true }, ROOT_CALLER, "q");
	const control = harness.engine.control as unknown as { running: number };
	control.running += 3;
	gate.resolve();
	await until(() => owner.disposition === "parked" && Boolean(owner.queueParked), 8000);
	harness.engine.editQueue({ to: owner.meta.agentId, action: "withdraw", id: receipt.envelopeId }, ROOT_CALLER);
	control.running -= 3;
	(harness.engine as unknown as { wake(agentId: string): void }).wake(owner.meta.agentId);
	assert.equal((await harness.engine.sendMessage({ to: owner.meta.agentId, message: "follow-up" }, ROOT_CALLER, "s")).delivery, "resumed");
	await until(() => owner.meta.runs.length === 2 && !owner.active, 8000);
	assert.ok(grandchild.active, "the grandchild is still running");
});

test("shutdown waits for a parked owner's worktree cleanup that was waiting on a cancelling child", { timeout: 20_000 }, async t => {
	noNetwork(t);
	const childGate = deferred();
	let owner = "";
	let child = "";
	const harness = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Owner", prompt: "start", isolation: "worktree" } }] } : { text: "ok" },
		child: id => {
			if (!owner) owner = id;
			else child = id;
			return ({ index }) => id === owner
				? (index === 0 ? { tools: [{ name: "Agent", args: { description: "Child", prompt: "work" } }] } : { text: "owner parked" })
				: { wait: childGate.promise, then: { text: "child done" } };
		},
	});
	seedRepository(harness.root);
	t.after(async () => { childGate.resolve(); await harness.close(); });
	await harness.parent.prompt("go", { source: "extension" });
	await until(() => Boolean(child) && harness.engine.control.get(owner)?.disposition === "parked");
	const ownerConversation = harness.engine.control.get(owner)!;
	await ownerConversation.exiting;
	await until(() => harness.children.get(child)!.isStreaming);
	// The child's cancellation has not landed when the user quits.
	t.mock.method(harness.children.get(child)!, "abort", async () => {});
	await harness.engine.userStop(owner);
	const stopping = harness.engine.shutdownRoot("quit");
	await new Promise(resolve => setImmediate(resolve));
	childGate.resolve();
	await stopping;
	assert.equal(ownerConversation.meta.worktreeCleanlyRemoved, true);
});
