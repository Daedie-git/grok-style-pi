import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, getModel, type AssistantMessage } from "@earendil-works/pi-ai/compat";
import { createHerdrSubagents, type HerdrBackendHandle, type HerdrBackendNotice, type HerdrSubagentOptions } from "../src/herdr/extension.ts";
import { HerdrStore, workerChannel } from "herdr-runner/store.ts";
import type { HerdrClient } from "herdr-runner/client.ts";
import { createChildSession } from "herdr-runner/child.ts";
import { handleClaudeHook } from "herdr-runner/claude.ts";
import { HerdrRunner } from "herdr-runner/runner.ts";
import { createBackendController, type HerdrBackendMessage } from "herdr-runner/backend.ts";

async function until(check: () => boolean | Promise<boolean>) {
	for (let i = 0; i < 300; i++) { if (await check()) return; await new Promise((done) => setTimeout(done, 10)); }
	assert.fail("Backend condition timed out");
}
function fixture(t: TestContext) {
	const captures = resolve("captures");
	mkdirSync(captures, { recursive: true });
	const root = mkdtempSync(join(captures, "herdr-backend-"));
	const live = new Map<string, string>();
	const prompts: string[] = [];
	let sequence = 0;
	const client: HerdrClient = {
		async createTab() { return { paneId: `child-${++sequence}`, tabId: `tab-${sequence}` }; },
		async split() { return { paneId: `child-${++sequence}` }; },
		async startPi(value) { live.set(value.name, value.paneId); },
		async startClaude(value) { live.set(value.name, value.paneId); },
		async promptAgent(_name, text) { prompts.push(text); },
		async closePane(pane) { for (const [id, value] of live) if (value === pane) live.delete(id); },
		async isAlive(id) { return live.has(id); },
		async getAgent(id) { const paneId = live.get(id); return paneId ? { name: id, paneId } : undefined; },
		async listAgents() { return [...live].map(([name, paneId]) => ({ name, paneId })); },
		async listPanes() { return []; }, async showLabel() {},
	};
	const observer = new HerdrRunner({ root, client });
	const cleanups: (() => Promise<void>)[] = [];
	t.after(async () => {
		for (const close of cleanups) await close();
		await observer.close();
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	});
	return { root, client, observer, cleanups, prompts };
}
async function install(f: ReturnType<typeof fixture>, paneId = "parent", sessionFile = "/parent/session.jsonl", sessionId = "parent", options: Partial<HerdrSubagentOptions> = {}) {
	const handlers = new Map<string, (...args: any[]) => any>();
	const tools: unknown[] = [], sent: string[] = [], notices: unknown[] = [], saved: any[] = [];
	let active = ["read", "write", "Agent"];
	let backend!: HerdrBackendHandle;
	const pi = {
		registerTool(tool: unknown) { tools.push(tool); },
		on(event: string, handler: (...args: any[]) => any) { handlers.set(event, handler); },
		sendMessage(message: unknown) { notices.push(message); }, sendUserMessage(text: string) { sent.push(text); }, appendEntry() {},
		getActiveTools() { return active; }, setActiveTools(names: string[]) { active = names; },
	} as unknown as ExtensionAPI;
	await createHerdrSubagents({ mode: "backend", onBackend(handle) { backend = handle; }, root: f.root, client: f.client,
		env: { HERDR_PANE_ID: paneId }, agentDir: f.root, listMachines: async () => [], ...options })(pi);
	const ctx = { cwd: f.root, isProjectTrusted: () => true, isIdle: () => true, abort() {}, ui: { notify() {} },
		sessionManager: { getEntries: () => saved, getBranch: () => [], getSessionFile: () => sessionFile, getSessionId: () => sessionId } } as unknown as ExtensionContext;
	let closed = false;
	const close = async (reason = "reload") => {
		if (closed) return;
		closed = true;
		await handlers.get("session_shutdown")!({ reason });
	};
	f.cleanups.push(close);
	return { backend, handlers, tools, sent, notices, saved, ctx, active: () => active,
		async start() { await handlers.get("session_start")!({}, ctx); }, close,
	};
}
async function execute(f: ReturnType<typeof fixture>, agentId: string, text = "Backend child result") {
	const record = await f.observer.resolve(agentId);
	const sessionId = JSON.parse(readFileSync(record.sessionFile, "utf8").split("\n")[0]).id;
	let sent = "";
	const child = await createChildSession(f.observer.store, record.paneId, { sessionFile: record.sessionFile, sessionId }, {
		sendUserMessage(value) { sent = value; }, abort() {}, assistantText: () => text, streaming: () => false, clearAssistant() {},
	});
	assert(child);
	await child.poll();
	assert.equal((await child.input(sent))?.action, "transform");
	await child.noteLive();
	await child.noteSettled("completed");
	await child.dispose();
}
const request = (cwd: string) => ({ prompt: "Inspect the code", description: "Inspect code", subagentType: "Explore", runInBackground: true, cwd });

test("Pi attach reports its full model, and reviews think at high without an override", async (t) => {
	const f = fixture(t);
	const parent = await install(f);
	await parent.start();
	const labels: string[] = [];
	f.client.showLabel = async (_pane, label) => { labels.push(label); };
	for (const [id, thinking, expected] of [["gpt-6.3-astra", undefined, "high"], ["gpt-6.3-astra", "medium", "medium"], ["gpt-6.1-sol", undefined, "high"]] as const) {
		const launched = await parent.backend.spawn({ ...request(f.root), subagentType: "review", thinking }, parent.ctx);
		const record = await f.observer.resolve(launched.agentId);
		const sessionId = JSON.parse(readFileSync(record.sessionFile, "utf8").split("\n")[0]).id;
		const child = await install(f, record.paneId, record.sessionFile, sessionId);
		Object.assign(child.ctx, { model: { provider: "openai-codex", id } });
		await child.start();
		const read = await parent.backend.read(launched.agentId, { runId: launched.runId });
		assert.equal(read.selectedModel, `openai-codex/${id}`);
		assert.equal(read.thinking, expected);
		assert.equal(labels.at(-1), `${record.id} · ${id}-${expected}`);
		await child.close();
	}
});

test("a pane label keeps the model Pi selected while the parent was labelling the pane", async (t) => {
	const f = fixture(t);
	const parent = await install(f);
	await parent.start();
	const labels: string[] = [];
	f.client.showLabel = async (paneId, label) => {
		// Pi attaches and labels the pane before the parent's first, model-less write lands.
		if (!labels.length) {
			const record = (await f.observer.store.listAgents()).find((agent) => agent.paneId === paneId)!;
			labels.push("pending");
			const sessionId = JSON.parse(readFileSync(record.sessionFile, "utf8").split("\n")[0]).id;
			const child = await install(f, record.paneId, record.sessionFile, sessionId);
			Object.assign(child.ctx, { model: { provider: "openai-codex", id: "gpt-6.3-astra" } });
			await child.start();
		}
		labels.push(label);
	};
	const launched = await parent.backend.spawn(request(f.root), parent.ctx);
	assert.deepEqual(labels.slice(1), [`${launched.agentId} · gpt-6.3-astra-medium`, `${launched.agentId} · medium`, `${launched.agentId} · gpt-6.3-astra-medium`]);
});

test("backend factory registers no tools and sends no Pi notices; only explicit acknowledgement clears the outbox", { timeout: 15_000 }, async (t) => {
	const f = fixture(t);
	const parent = await install(f);
	t.after(() => parent.close());
	const received: HerdrBackendNotice[] = [];
	parent.backend.onNotice((notice) => received.push(notice));
	await parent.start();
	assert.deepEqual(parent.tools, []);
	const launched = await parent.backend.spawn(request(f.root), parent.ctx);
	assert.match(launched.agentId, /explore/);
	assert.equal(parent.backend.capabilities(launched.agentId).sharedTasks, true);
	assert.equal(parent.backend.capabilities(launched.agentId).fork, false);
	await execute(f, launched.agentId);
	await until(() => received.length === 1);
	assert.equal(received[0].runId, launched.runId);
	assert.match(received[0].content, /Backend child result/);
	assert.deepEqual(parent.notices, []);
	const status = await parent.backend.read(launched.agentId, { wait: true });
	assert.equal(status.status, "completed");
	assert.equal(status.phase, "completed");
	assert.equal(status.resultText, "Backend child result");
	assert.equal(received[0].phase, "completed");
	assert.equal((await f.observer.store.notices("parent")).length, 1, "reading a terminal run cannot acknowledge backend notices");
	parent.saved.push({ type: "custom_message", customType: "herdr-subagent-notification", details: { noticeId: received[0].noticeId } });
	await new Promise((done) => setTimeout(done, 450));
	assert.equal((await f.observer.store.notices("parent")).length, 1, "backend mode does not infer receipts from Pi history");
	await parent.backend.acknowledge(received[0].noticeId);
	await parent.backend.acknowledge(received[0].noticeId);
	assert.equal((await f.observer.store.notices("parent")).length, 0);
	await assert.rejects(parent.backend.acknowledge("unknown-notice"), /Unknown Herdr notice/);
});

test("unacknowledged notices survive extension reload and listeners can unsubscribe", { timeout: 15_000 }, async (t) => {
	const f = fixture(t);
	const first = await install(f);
	const firstNotices: HerdrBackendNotice[] = [];
	const unsubscribe = first.backend.onNotice((notice) => firstNotices.push(notice));
	await first.start();
	const launched = await first.backend.spawn(request(f.root), first.ctx);
	await execute(f, launched.agentId);
	await until(() => firstNotices.length === 1);
	unsubscribe();
	await first.close();
	const second = await install(f);
	t.after(() => second.close());
	await second.start();
	await new Promise((done) => setTimeout(done, 250));
	assert.equal((await f.observer.store.notices("parent")).length, 1, "no listener means no delivery or acknowledgement");
	const received: HerdrBackendNotice[] = [];
	second.backend.onNotice((notice) => received.push(notice));
	await until(() => received.length === 1);
	assert.equal(received[0].noticeId, firstNotices[0].noticeId);
	assert.equal(received[0].agentId, launched.agentId);
	await second.backend.acknowledge(received[0].noticeId);
	assert.deepEqual(second.notices, []);
});

test("only a runner child with complete Bash output asks the classifier", { skip: process.platform === "win32" }, async (t) => {
	const f = fixture(t);
	const parent = await install(f);
	await parent.start();
	const ref = await f.observer.spawn({ ...request(f.root), paneId: "parent" });
	const record = await f.observer.resolve(ref.agentId);
	const id = JSON.parse(readFileSync(record.sessionFile, "utf8").split("\n")[0]).id;
	const child = await install(f, record.paneId, record.sessionFile, id);
	await child.start();
	const previous = process.env.FURYBOT_EXE;
	t.after(() => { if (previous === undefined) delete process.env.FURYBOT_EXE; else process.env.FURYBOT_EXE = previous; });
	process.env.FURYBOT_EXE = "echo"; // Always answers the `exit` argument.
	const result = (session: typeof child, truncated: boolean) => session.handlers.get("tool_result")!({
		toolName: "bash", isError: true, input: { command: "example" }, structuredContent: { exit_code: 7, output: "", truncated },
	});
	assert.equal(await result(parent, false), undefined);
	assert.equal(await result(child, true), undefined);
	assert.deepEqual(await result(child, false), { isError: false });
});

test("backend mode retains child input authorization, tool filtering and settled lifecycle", { timeout: 15_000 }, async (t) => {
	const f = fixture(t);
	mkdirSync(join(f.root, ".pi", "agents"), { recursive: true });
	writeFileSync(join(f.root, ".pi", "agents", "scoped.md"), "---\ntools: read\n---\nRead only.");
	const ref = await f.observer.spawn({ ...request(f.root), subagentType: "scoped", paneId: "parent" });
	const record = await f.observer.resolve(ref.agentId);
	const sessionId = JSON.parse(readFileSync(record.sessionFile, "utf8").split("\n")[0]).id;
	const child = await install(f, record.paneId, record.sessionFile, sessionId);
	t.after(() => child.close());
	await child.start();
	await until(() => child.sent.length === 1);
	const input = await child.handlers.get("input")!({ text: child.sent[0] });
	assert.equal(input.action, "transform");
	assert.match(input.text, /Inspect the code/);
	assert.equal((await child.handlers.get("input")!({ text: "<!-- herdr-command:aaaaaaaa-bbbb:cccccccc-dddd -->\nExpired" })).action, "handled");
	await child.handlers.get("before_agent_start")!();
	assert.deepEqual(child.active(), ["read"]);
	assert.equal((await child.handlers.get("tool_call")!({ toolName: "write" })).block, true);
	assert.equal(await child.handlers.get("tool_call")!({ toolName: "read" }), undefined);
	await child.handlers.get("agent_start")!();
	await child.handlers.get("ui_prompt_start")!();
	assert.equal((await f.observer.read(ref)).phase, "blocked");
	await child.handlers.get("ui_prompt_end")!();
	await child.handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: "Scoped child finished" }] } });
	await child.handlers.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "stop" }] });
	await child.handlers.get("agent_settled")!();
	assert.equal((await f.observer.read(ref)).result, "Scoped child finished");
	assert.equal((await f.observer.read(ref)).phase, "completed");
	assert.deepEqual(child.tools.map((tool: any) => tool.name), ["needs_answer"]);
});

for (const [label, diagnostic, expected] of [
	["cybersecurity flag", "Codex backend error: This content was flagged for possible cybersecurity risk. Private provider detail.", "The run was blocked by the provider's safety policy."],
	["content filter", "Provider finish_reason: content_filter", "The run was blocked by the provider's safety policy."],
	["unrelated error", "Could not load cybersecurity settings. Private provider detail.", "The agent failed."],
] as const) {
	test(`backend reports ${label} at settlement without forwarding the raw provider error`, { timeout: 15_000 }, async (t) => {
		const f = fixture(t);
		const parent = await install(f);
		const notices: HerdrBackendNotice[] = [];
		parent.backend.onNotice((notice) => notices.push(notice));
		await parent.start();
		const ref = await parent.backend.spawn(request(f.root), parent.ctx);
		const record = await f.observer.resolve(ref.agentId);
		const child = await install(f, record.paneId, record.sessionFile, record.sessionId);
		await child.start();
		await until(() => child.sent.length === 1);
		assert.equal((await child.handlers.get("input")!({ text: child.sent[0] })).action, "transform");
		await child.handlers.get("agent_start")!();
		await child.handlers.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "error", errorMessage: diagnostic }] });
		assert.equal((await f.observer.read(ref)).phase, "running", "Pi can still continue before settlement");
		await child.handlers.get("agent_settled")!({ aborted: false });
		const settled = await f.observer.read(ref);
		assert.equal(settled.phase, "failed");
		assert.equal(settled.error, expected);
		await until(() => notices.length === 1);
		assert.equal(notices[0].phase, "failed");
		assert.ok(notices[0].content.includes(expected));
		assert.ok(!notices[0].content.includes(diagnostic));
		assert.equal(child.sent.length, 1, "Herdr does not retry a failed run");
	});
}

test("backend cancellation reports a request before child acknowledgement and Claude takes steers", { timeout: 15_000 }, async (t) => {
	const f = fixture(t);
	const parent = await install(f);
	t.after(() => parent.close());
	await parent.start();
	const launched = await parent.backend.spawn(request(f.root), parent.ctx);
	assert.equal((await parent.backend.cancel(launched.agentId)).acknowledged, true, "queued undispatched runs can be cancelled authoritatively");
	const running = await parent.backend.spawn({ ...request(f.root), subagentType: "running" }, parent.ctx);
	const record = await f.observer.resolve(running.agentId);
	const sessionId = JSON.parse(readFileSync(record.sessionFile, "utf8").split("\n")[0]).id;
	let streaming = false, command = "";
	const child = await createChildSession(f.observer.store, record.paneId, { sessionFile: record.sessionFile, sessionId }, {
		sendUserMessage(text) { command = text; }, abort() { streaming = false; }, assistantText: () => "", streaming: () => streaming, clearAssistant() {},
	});
	assert(child);
	await child.poll();
	await child.input(command);
	streaming = true;
	await child.noteLive();
	assert.equal((await parent.backend.steer(running.agentId, "More detail")).ok, true);
	assert.equal((await parent.backend.cancel(running.agentId)).acknowledged, false, "a running child's stop request is not acknowledgement");
	await child.poll();
	assert.equal((await parent.backend.cancel(running.agentId)).acknowledged, true);
	await child.dispose();
	const claude = await parent.backend.spawn({ ...request(f.root), runtime: "claude-code", subagentType: "general" }, parent.ctx);
	await until(() => f.prompts.length > 0);
	const claudeRecord = await f.observer.resolve(claude.agentId);
	await handleClaudeHook(f.observer.store, claudeRecord.id, { session_id: claudeRecord.sessionId!, hook_event_name: "UserPromptSubmit", prompt: f.prompts.at(-1) });
	const steered = await parent.backend.steer(claude.agentId, "Change course");
	assert.equal(steered.ok, true, steered.message);
	assert.deepEqual(parent.backend.capabilities(claude.agentId), { liveDelivery: true, maxTurns: false, fork: false, sharedTasks: false });
	assert.equal((await parent.backend.cancel(claude.agentId)).acknowledged, true);
	await assert.rejects(parent.backend.spawn({ ...request(f.root), runtime: "claude-code", machine: "remote" }, parent.ctx), /local Herdr panes only/);
});

test("backend resume retains identity and explicit historical reads never consume a newer notice", { timeout: 15_000 }, async (t) => {
	const f = fixture(t);
	const parent = await install(f);
	await parent.start();
	const received: HerdrBackendNotice[] = [];
	parent.backend.onNotice((notice) => received.push(notice));
	const first = await parent.backend.spawn(request(f.root), parent.ctx);
	await execute(f, first.agentId, "First result");
	const next = await parent.backend.resume(first.agentId, "Follow-up", parent.ctx);
	assert.notEqual(next.runId, first.runId);
	await parent.backend.cancel(first.agentId, { runId: first.runId });
	assert.equal((await f.observer.read({ agentId: first.agentId, runId: next.runId })).cancelRequested, false, "captured cancellation cannot target the resumed run");
	assert.equal((await parent.backend.steer(first.agentId, "Expired steering", { runId: first.runId })).ok, false);
	await execute(f, first.agentId, "Second result");
	await until(() => received.length === 2);
	const old = await parent.backend.read(first.agentId, { runId: first.runId, wait: true });
	assert.match(old.text, /First result/);
	assert.equal(old.runId, first.runId);
	assert.equal((await f.observer.store.notices("parent")).length, 2);
	for (const notice of received) await parent.backend.acknowledge(notice.noticeId);
});

test("aborting a backend waiter does not cancel the captured run", { timeout: 15_000 }, async (t) => {
	const f = fixture(t);
	const parent = await install(f);
	await parent.start();
	const launched = await parent.backend.spawn(request(f.root), parent.ctx);
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(parent.backend.read(launched.agentId, { wait: true, signal: controller.signal }), /Stopped/);
	assert.equal((await f.observer.read(launched)).cancelRequested, false);
	await parent.backend.cancel(launched.agentId);
});

test("real Pi child processes a backend command through its public session entrypoint", { timeout: 15_000 }, async (t) => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const f = fixture(t);
	const ref = await f.observer.spawn({ ...request(f.root), paneId: "parent" });
	const record = await f.observer.resolve(ref.agentId);
	const runtime = await ModelRuntime.create({ authPath: join(f.root, "auth.json"), modelsPath: null, modelsStorePath: join(f.root, "models"), refreshOnCreate: false });
	await runtime.setRuntimeApiKey("anthropic", "local-test-only");
	const settings = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
	const loader = new DefaultResourceLoader({ cwd: f.root, agentDir: f.root, settingsManager: settings,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [createHerdrSubagents({ mode: "backend", root: f.root, client: f.client, agentDir: f.root, env: { HERDR_PANE_ID: record.paneId }, listMachines: async () => [] })],
	});
	await loader.reload();
	const { session } = await createAgentSession({ cwd: f.root, agentDir: f.root, modelRuntime: runtime, settingsManager: settings,
		model: getModel("anthropic", "claude-sonnet-4-5"), sessionManager: SessionManager.open(record.sessionFile), resourceLoader: loader });
	f.cleanups.unshift(async () => { await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" }); session.dispose(); });
	let requests = 0;
	session.agent.streamFunction = (model, context) => {
		requests++;
		assert.match(JSON.stringify(context.messages), /Inspect the code/);
		const stream = createAssistantMessageEventStream();
		const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
			content: [{ type: "text", text: "Real headless child report" }], stopReason: "stop", timestamp: Date.now(),
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
		queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(); });
		return stream;
	};
	await session.bindExtensions({ mode: "json" });
	assert(!session.getAllTools().some((tool) => ["Agent", "get_subagent_result", "steer_subagent"].includes(tool.name)));
	await until(async () => (await f.observer.read(ref)).phase === "completed");
	assert.equal(requests, 1);
	assert.equal((await f.observer.read(ref)).result, "Real headless child report");
});

test("backend remote notices keep qualified IDs and acknowledge only the machine's authoritative store", { timeout: 15_000 }, async (t) => {
	const f = fixture(t);
	const remoteRoot = join(f.root, "remote-store");
	const remote = new HerdrRunner({ root: remoteRoot, client: f.client, machine: "laptop" });
	f.cleanups.push(() => remote.close());
	let disconnect = () => {}, opens = 0;
	const parent = await install(f, "parent", "/parent/session.jsonl", "parent", {
		hostname: "test-host", machineClient: () => f.client, machineChannel: async () => (events) => {
			opens++;
			disconnect = () => events.fail(new Error("Injected backend transport loss"));
			return workerChannel(remoteRoot)(events);
		},
	});
	await parent.start();
	const received: HerdrBackendNotice[] = [];
	parent.backend.onNotice((notice) => received.push(notice));
	const launched = await parent.backend.spawn({ ...request(f.root), machine: "laptop", machineCwd: f.root }, parent.ctx);
	assert.match(launched.agentId, /@laptop$/);
	assert.deepEqual(parent.backend.capabilities(launched.agentId), { liveDelivery: true, maxTurns: true, fork: false, sharedTasks: false });
	const id = launched.agentId.split("@")[0];
	await execute({ ...f, observer: remote }, id, "Remote result");
	await until(() => received.length === 1);
	assert.equal(received[0].agentId, launched.agentId);
	assert.equal(received[0].machine, "laptop");
	assert.equal((await remote.store.notices("test-host/parent")).length, 1);
	assert.equal((await f.observer.store.notices("parent")).length, 0);
	disconnect();
	await parent.backend.acknowledge(received[0].noticeId);
	assert.equal(opens, 2, "acknowledgement reconnects instead of retaining a dead runner");
	assert.equal((await remote.store.notices("test-host/parent")).length, 0);
});

for (const surface of ["resume", "spawn"] as const) {
	test(`backend ${surface} forwards current caller ownership and placement on follow-up`, { timeout: 15_000 }, async (t) => {
		const f = fixture(t);
		const original = await install(f);
		await original.start();
		const launched = await original.backend.spawn(request(f.root), original.ctx);
		await execute(f, launched.agentId);
		const current = await install(f, "new-parent", "/new-parent/session.jsonl", "new-parent", {
			env: { HERDR_PANE_ID: "new-parent", HERDR_TAB_ID: "current-tab", HERDR_WORKSPACE_ID: "current-workspace" },
		});
		await current.start();
		if (surface === "resume") await current.backend.resume(launched.agentId, "Continue here", current.ctx);
		else await current.backend.spawn({ ...request(f.root), resume: launched.agentId }, current.ctx);
		const record = await f.observer.resolve(launched.agentId);
		assert.equal(record.parentPaneId, "new-parent");
		assert.equal(record.parentSessionFile, "/new-parent/session.jsonl");
		assert.equal(record.parentTabId, "current-tab");
		assert.equal(record.parentWorkspaceId, "current-workspace");
	});
}


test("backend needs-answer carries the question and a typed notice, and resumes with the answer", { timeout: 15_000 }, async (t) => {
	const f = fixture(t);
	const parent = await install(f);
	const notices: HerdrBackendNotice[] = [];
	parent.backend.onNotice((notice) => notices.push(notice));
	await parent.start();
	const ref = await parent.backend.spawn({ ...request(f.root), resolved: { allowedTools: [] }, isolated: true }, parent.ctx);
	const record = await f.observer.resolve(ref.agentId);
	const sessionId = JSON.parse(readFileSync(record.sessionFile, "utf8").split("\n")[0]).id;
	const child = await install(f, record.paneId, record.sessionFile, sessionId);
	await child.start();
	await until(() => child.sent.length === 1);
	await child.handlers.get("agent_start")!();
	const tool = child.tools.find((tool: any) => tool.name === "needs_answer") as any;
	const question = "Changes saved. Which configuration should I use?";
	assert.equal((await tool.execute("question", { question })).terminate, true);
	await child.handlers.get("agent_settled")!();
	const result = await parent.backend.read(ref.agentId, { wait: true });
	assert.equal(result.phase, "needs-answer");
	assert.equal(result.resultText, question);
	assert.ok(result.text.startsWith(question));
	await until(() => notices.length === 1);
	assert.equal(notices[0].phase, "needs-answer");
	assert.ok(notices[0].content.startsWith(question));
	assert.match(notices[0].content, /Reply with SendMessage/);
	const next = await parent.backend.resume(ref.agentId, "Use the project configuration.", parent.ctx);
	assert.notEqual(next.runId, ref.runId);
	await until(() => child.sent.length === 2);
	assert.match(child.sent[1], /Use the project configuration/);
});

for (const mode of ["backend", undefined] as const) test(`a running child's message reaches its owner's conversation once, ${mode ?? "standalone"} mode`, { timeout: 15_000 }, async (t) => {
	const f = fixture(t);
	const ref = await f.observer.spawn({ ...request(f.root), paneId: "parent", sessionFile: "/parent/session.jsonl" });
	const record = await f.observer.resolve(ref.agentId);
	const sessionId = JSON.parse(readFileSync(record.sessionFile, "utf8").split("\n")[0]).id;
	const child = await install(f, record.paneId, record.sessionFile, sessionId);
	const stranger = await install(f, "parent", "/other/session.jsonl", "other");
	const strangers: HerdrBackendMessage[] = [];
	stranger.backend.onMessage!((message) => { strangers.push(message); return true; });
	await stranger.start();
	const unsaved = await install(f, "parent", undefined as unknown as string, "unsaved");
	Object.assign(unsaved.ctx.sessionManager, { getSessionFile: () => undefined });
	unsaved.backend.onMessage!((message) => { strangers.push(message); return true; });
	await unsaved.start();
	assert.equal(await stranger.backend.messageParent!("t0", "hello"), undefined, "an ordinary root has no parent");
	await child.start();
	await until(() => child.sent.length === 1);
	assert.equal((await child.backend.messageParent!("t0", "too early"))!.ok, false, "the run has not started");
	await child.handlers.get("agent_start")!();
	const sent = await child.backend.messageParent!("t1", "Contract ready");
	assert.equal(sent!.ok, true);
	assert.match(sent!.message, /keep working.*needs_answer/);
	await child.backend.messageParent!("t1", "Contract ready");
	assert.match((await child.backend.messageParent!("t1", "Something else"))!.message, /already used for a different message/);
	assert.equal((await f.observer.read(ref)).phase, "running", "the child keeps working");

	// The owner starts afterwards, as after a restart: the message waited for it.
	const owner = await install(f, "parent", "/parent/session.jsonl", "parent", { mode });
	const received: HerdrBackendMessage[] = [];
	let stored = false;
	if (mode) owner.backend.onMessage!((message) => { received.push(message); return stored; });
	await owner.start();
	const pending = async () => (await f.observer.store.messages("/parent/session.jsonl")).length;
	if (mode) {
		await until(() => received.length >= 2);
		assert.equal(await pending(), 1, "offered again until the owner has stored it");
		stored = true;
		await until(async () => await pending() === 0);
		assert.deepEqual(received.at(-1), { messageId: `${ref.runId}:t1`, agentId: ref.agentId, runId: ref.runId, text: "Contract ready" });
	} else {
		await until(() => owner.notices.length === 1);
		const notice = owner.notices[0] as { content: string; details: unknown };
		assert.match(notice.content, /Message from subagent .*sent while it works:\n\nContract ready$/);
		assert.equal(await pending(), 1, "queued in Pi is not yet in its conversation");
		owner.saved.push({ type: "custom_message", customType: "herdr-subagent-notification", details: notice.details });
		await until(async () => await pending() === 0);
		assert.equal(owner.notices.length, 1);
	}
	assert.deepEqual(strangers, [], "another conversation in the same terminal gets nothing");
	await child.handlers.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "stop" }] });
	await child.handlers.get("agent_settled")!();
	const late = await child.backend.messageParent!("t2", "too late");
	assert.deepEqual([late!.ok, await pending()], [false, 0]);
});

test("a run's last message precedes its report even when both are stored during one delivery", async () => {
	let ended = false;
	const agent = { id: "a", runtime: "pi" };
	const step = <T>(rows: T[]) => { const seen = ended ? rows : []; ended = true; return seen; };
	const store = {
		async messages() { return step([{ seq: 1, id: "m", agentId: "a", runId: "r", text: "last", agent }]); },
		async notices() { return step([{ id: "r", agentId: "a", runId: "r", agent, run: { phase: "completed" } }]); },
		async acknowledgeMessage() {},
	};
	const controller = createBackendController({ assertActive() {}, content: () => "report", paneChild: () => false } as unknown as Parameters<typeof createBackendController>[0]);
	const order: string[] = [];
	controller.handle.onMessage!((message) => { order.push(message.text); return true; });
	controller.handle.onNotice((notice) => order.push(notice.content));
	await controller.deliver({ store } as unknown as HerdrRunner, "parent", "/parent/session.jsonl");
	await controller.deliver({ store } as unknown as HerdrRunner, "parent", "/parent/session.jsonl");
	assert.equal(order.indexOf("last") < order.indexOf("report"), true, order.join());
});

test("a parent without a saved conversation has no inbox, and the child is told so", { timeout: 15_000 }, async (t) => {
	const f = fixture(t);
	const ref = await f.observer.spawn({ ...request(f.root), paneId: "parent" });
	const record = await f.observer.resolve(ref.agentId);
	const child = await install(f, record.paneId, record.sessionFile, JSON.parse(readFileSync(record.sessionFile, "utf8").split("\n")[0]).id);
	await child.start();
	await until(() => child.sent.length === 1);
	await child.handlers.get("agent_start")!();
	const refused = await child.backend.messageParent!("t1", "Contract ready");
	assert.equal(refused!.ok, false);
	assert.match(refused!.message, /not saved, so it has no inbox\. Nothing was sent: put it in your final reply, or call needs_answer/);
	assert.deepEqual(await f.observer.store.messages(""), []);
});

test("a notice acknowledged while messages are read is not offered again", async () => {
	const agent = { id: "a", runtime: "pi" };
	let during = async () => {};
	const store = {
		async notices() { return [{ id: "r", agentId: "a", runId: "r", agent, run: { phase: "completed" } }]; },
		async messages() { await during(); return []; }, async acknowledgeNotice() {},
	};
	const runner = { store } as unknown as HerdrRunner;
	const controller = createBackendController({ assertActive() {}, content: () => "report", paneChild: () => false, route: async () => ({ id: "a", runner }) } as unknown as Parameters<typeof createBackendController>[0]);
	let offered = 0;
	controller.handle.onMessage!(() => true);
	controller.handle.onNotice(() => { offered++; });
	await controller.deliver(runner, "parent", "/parent/session.jsonl");
	during = () => controller.handle.acknowledge("r");
	await controller.deliver(runner, "parent", "/parent/session.jsonl");
	assert.equal(offered, 1);
});

test("a message stays with the conversation it was sent to when another one resumes the child", { timeout: 15_000 }, async (t) => {
	const f = fixture(t);
	const ref = await f.observer.spawn({ ...request(f.root), paneId: "parent", sessionFile: "/parent/session.jsonl" });
	const record = await f.observer.resolve(ref.agentId);
	const child = await install(f, record.paneId, record.sessionFile, JSON.parse(readFileSync(record.sessionFile, "utf8").split("\n")[0]).id);
	await child.start();
	await until(() => child.sent.length === 1);
	await child.handlers.get("agent_start")!();
	assert.equal((await child.backend.messageParent!("t1", "Contract ready"))!.ok, true);
	await child.handlers.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "stop" }] });
	await child.handlers.get("agent_settled")!();
	const { store } = f.observer;
	await store.beginRun(ref.agentId, ref.runId, "next", true, Date.now(), { parentPaneId: "parent", parentSessionFile: "/other/session.jsonl" });
	assert.deepEqual(await store.messages("/other/session.jsonl"), []);
	assert.deepEqual((await store.messages("/parent/session.jsonl")).map(({ text }) => text), ["Contract ready"]);
});

for (const owner of [{ paneId: "desk/parent" }, { paneId: "parent", parentMachine: "desk" }]) test(`a child on another machine is told its messages do not reach (${JSON.stringify(owner)})`, async (t) => {
	const { store } = fixture(t).observer;
	const { paneId: parentPaneId, parentMachine } = owner as { paneId: string; parentMachine?: string };
	const ref = (await store.reserveAgent({ id: "c", herdrName: "c", paneId: "c", parentPaneId, parentMachine, parentSessionFile: "/parent/session.jsonl" } as Parameters<typeof store.reserveAgent>[0], "/c", "launcher", 1))!;
	await store.publish(ref, "task", true, 1);
	const { token } = (await store.attach("c", "/c", "c"))!;
	await store.claimNextCommand("c", token, false);
	await store.recordExecutionEvent(ref, token, { type: "live" }, 2);
	await assert.rejects(store.postMessage(ref, token, "t1", "Contract ready"), /on another machine, which messages do not reach/);
});

test("a store opened by a build with an older messages table still delivers notices and messages", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "herdr-old-messages-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const old = new DatabaseSync(join(root, "control.sqlite"));
	old.exec("CREATE TABLE messages (seq INTEGER PRIMARY KEY, id TEXT, run TEXT, text TEXT, acknowledged INTEGER); CREATE INDEX pending_messages ON messages(run) WHERE acknowledged=0");
	old.close();
	const store = new HerdrStore(root);
	t.after(() => store.close());
	const parentSessionFile = "/parent/session.jsonl";
	const ref = (await store.reserveAgent({ id: "c", herdrName: "c", paneId: "c", parentPaneId: "parent", parentSessionFile } as Parameters<typeof store.reserveAgent>[0], "/c", "launcher", 1))!;
	await store.publish(ref, "task", true, 1);
	const { token } = (await store.attach("c", "/c", "c"))!;
	await store.claimNextCommand("c", token, false);
	await store.recordExecutionEvent(ref, token, { type: "live" }, 2);
	await store.postMessage(ref, token, "t1", "Contract ready");
	await store.recordExecutionEvent(ref, token, { type: "completed" }, 3);
	const controller = createBackendController({ assertActive() {}, content: () => "report", paneChild: () => false } as unknown as Parameters<typeof createBackendController>[0]);
	const order: string[] = [];
	controller.handle.onMessage!((message) => { order.push(message.text); return true; });
	controller.handle.onNotice((notice) => order.push(notice.content));
	await controller.deliver({ store } as unknown as HerdrRunner, "parent", parentSessionFile);
	assert.deepEqual(order, ["Contract ready", "report"]);
});
