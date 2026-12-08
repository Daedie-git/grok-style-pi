import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createChildSession } from "../src/child.ts";
import { HerdrStore, type HerdrTask } from "../src/store.ts";

async function fixture(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "herdr-lifecycle-store-"));
	const store = new HerdrStore(root);
	t.after(async () => { await store.close(); rmSync(root, { recursive: true, force: true }); });
	const sessionFile = await store.createSession({ type: "session", version: 3, id: "conversation", cwd: root });
	const task: HerdrTask = { id: "child", herdrName: "child", paneId: "w1:p2", type: "test", description: "test", prompt: "first", depth: 1, createdAt: new Date().toISOString(), cwd: root };
	const ref = (await store.reserveAgent(task, sessionFile, "owner", 1))!;
	await store.publish(ref, "first", true, 2);
	const binding = (await store.attach(task.paneId, sessionFile, "conversation"))!;
	return { root, store, sessionFile, task, ref, binding };
}

test("parking preserves the completed run and acknowledgement and fences the old child", async (t) => {
	const { store, ref, binding, task } = await fixture(t);
	await store.claimNextCommand(task.id, binding.token, false);
	await store.recordExecutionEvent(ref, binding.token, { type: "live" }, 3);
	await store.recordExecutionEvent(ref, binding.token, { type: "completed", result: "remember me" }, 3);
	await store.acknowledgeNotice(ref.runId);
	assert.equal((await store.lifecycleCandidates())[0].run.phase, "completed");
	assert.equal(await store.parkAgent(ref, task.paneId, 4), true);
	assert.equal((await store.findAgent(task.id))?.paneState, "parked");
	assert.equal(await store.attach(task.paneId, binding.agent.sessionFile, "conversation"), undefined);
	assert.equal((await store.read(ref)).result, "remember me");
	assert.equal(await store.claimNextCommand(task.id, binding.token, false), undefined);
	await store.rebindPane(task.id, ref.runId, "w1:p3", "child");
	const next = await store.beginRun(task.id, ref.runId, "second", true, 5);
	assert.notEqual(next.runId, ref.runId);
	assert.equal((await store.findAgent(task.id))?.paneState, undefined);
	assert.equal(await store.parkAgent(ref, "w1:p3", 6), false);
});

test("the child failure path records a diagnostic without including assistant text", async (t) => {
	const { root, store, sessionFile, task, ref } = await fixture(t);
	const stateEnv = process.platform === "win32" ? "LOCALAPPDATA" : "XDG_STATE_HOME";
	const previous = process.env[stateEnv];
	process.env[stateEnv] = root;
	t.after(() => { if (previous === undefined) delete process.env[stateEnv]; else process.env[stateEnv] = previous; });
	const child = await createChildSession(store, task.paneId, { sessionFile, sessionId: "conversation" }, {
		sendUserMessage() {}, abort() {}, assistantText: () => "raw transcript that must not be copied", streaming: () => false, clearAssistant() {},
	});
	assert.ok(child);
	await child.poll();
	await child.noteLive();
	await child.noteSettled("error");
	await child.noteSettled("error");
	await child.dispose();
	assert.equal((await store.read(ref)).error, "The agent failed.");
	const path = join(root, "agent-issues");
	const lines = readFileSync(join(path, readdirSync(path)[0]), "utf8").trim().split("\n");
	assert.equal(lines.length, 1);
	const issue = JSON.parse(lines[0]);
	assert.equal(issue.category, "harness-bug");
	assert.equal(issue.source, "herdr-runner");
	assert.equal(issue.session, "conversation");
	assert.match(issue.details, new RegExp(ref.runId));
	assert.doesNotMatch(lines[0], /raw transcript/);
});

test("cold resume readiness fails closed for missing or corrupt sessions", async (t) => {
	const { store, root, task, sessionFile } = await fixture(t);
	assert.equal(await store.coldResumeReady(task.id), true);
	writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 999, id: "conversation", cwd: root }) + "\n");
	assert.equal(await store.coldResumeReady(task.id), false);
	writeFileSync(sessionFile, "{bad json}");
	assert.equal(await store.coldResumeReady(task.id), false);
	rmSync(sessionFile);
	assert.equal(await store.coldResumeReady(task.id), false);
});

test("a parseable but unloadable Pi conversation cannot authorize a destructive close", async (t) => {
	const { store, ref, binding, task, sessionFile } = await fixture(t);
	await store.claimNextCommand(task.id, binding.token, false);
	await store.recordExecutionEvent(ref, binding.token, { type: "live" }, 3);
	await store.recordExecutionEvent(ref, binding.token, { type: "completed", result: "saved" }, 4);
	await store.acknowledgeNotice(ref.runId);
	const original = readFileSync(sessionFile, "utf8");
	const damaged = original + JSON.stringify({ type: "message", id: "broken", parentId: null, timestamp: new Date().toISOString() }) + "\n";
	writeFileSync(sessionFile, damaged);
	assert.equal(await store.coldResumeReady(task.id), false);
	assert.equal(await store.preparePaneClose(ref, task.paneId, false, 1_000_000), false);
	assert.equal((await store.findAgent(task.id))?.paneClose, undefined);
	assert.equal((await store.findAgent(task.id))?.paneState, undefined);
	assert.equal(readFileSync(sessionFile, "utf8"), damaged, "readiness must never rewrite the child's session");
});

test("owner closure stops an active run while an unexpected pane death fails it", async (t) => {
	const { store, ref, task } = await fixture(t);
	await store.closeOwnedAgent(ref, task.paneId, 3);
	assert.equal((await store.read(ref)).phase, "stopped");
	assert.equal((await store.findAgent(task.id))?.paneState, "parked");
	await store.rebindPane(task.id, ref.runId, "w1:p3", task.id);
	const next = await store.beginRun(task.id, ref.runId, "second", true, 4);
	await store.recordPaneClosed(next, 5);
	assert.equal((await store.read(next)).phase, "failed");
});

test("Claude readiness requires an intact transcript containing its own saved conversation", async (t) => {
	const { store, root, task, sessionFile } = await fixture(t);
	const claude = { ...task, id: "claude", herdrName: "claude", paneId: "w1:p4", runtime: "claude-code" as const };
	const ref = (await store.reserveAgent(claude, sessionFile, "owner", 1))!;
	await store.publish(ref, "first", true, 2);
	await store.attach(claude.paneId, sessionFile, "claude-conversation");
	const transcript = join(root, "claude-conversation.jsonl");
	await store.claudeHook(claude.id, { session_id: "claude-conversation", hook_event_name: "SessionEnd", transcript_path: transcript }, 3);
	const message = { sessionId: "claude-conversation", cwd: root, uuid: "message", type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "saved response" }] } };
	for (const invalid of ["NOT JSON; damaged transcript", "{}\n", JSON.stringify({ ...message, sessionId: "someone-else" }), JSON.stringify({ ...message, isSidechain: true }), JSON.stringify(message) + "\n{truncated"]) {
		writeFileSync(transcript, invalid);
		assert.equal(await store.coldResumeReady(claude.id), false);
	}
	writeFileSync(transcript, JSON.stringify(message) + "\n");
	assert.equal(await store.coldResumeReady(claude.id), true);
	await store.requestCancellation(ref, 4);
	assert.equal(await store.coldResumeReady(claude.id), false);
});

for (const action of ["ABORT", "ROLLBACK"]) test(`execution reports the original SQLite error after ${action}`, async (t) => {
	const { root, store, ref, binding, task } = await fixture(t);
	await store.claimNextCommand(task.id, binding.token, false);
	await store.recordExecutionEvent(ref, binding.token, { type: "live" }, 3);
	const db = new DatabaseSync(join(root, "control.sqlite"));
	t.after(() => db.close());
	// ROLLBACK ends the transaction in SQLite before the exception reaches the worker (also true of SQLITE_FULL).
	// ABORT rolls back only the statement; the worker still needs to roll back its transaction.
	db.exec(`CREATE TRIGGER fail_run_update BEFORE UPDATE ON runs BEGIN SELECT RAISE(${action}, 'test write failure'); END;`);
	const finish = () => store.recordExecutionEvent(ref, binding.token, { type: "completed", result: "saved" }, 4);
	await assert.rejects(finish, /operation=recordExecutionEvent .*test write failure/);
	assert.equal((await store.read(ref)).phase, "running");
	db.exec("DROP TRIGGER fail_run_update");
	await finish();
	assert.equal((await store.read(ref)).phase, "completed");
});

test("a busy database ends a maintenance pass quietly; the lease lapses and a later pass settles", { timeout: 30_000 }, async (t) => {
	const { root, store, ref } = await fixture(t);
	assert.equal(await store.claimMaintenance("first", 10, 1000), true);
	// Another pane holds the write lock for longer than the store waits.
	const other = new DatabaseSync(join(root, "control.sqlite"));
	other.exec("BEGIN IMMEDIATE");
	try {
		assert.equal(await store.finishMaintenance("first", [{ ref, alive: false }], 20), false);
	} finally {
		other.exec("ROLLBACK");
		other.close();
	}
	assert.notEqual((await store.read(ref)).phase, "failed", "the busy pass changed nothing");
	assert.equal(await store.claimMaintenance("second", 20, 1000), false, "the unfinished lease still holds");
	assert.equal(await store.claimMaintenance("second", 1011, 1000), true, "it lapses");
	assert.equal(await store.finishMaintenance("second", [{ ref, alive: false }], 1020), true);
	assert.equal((await store.read(ref)).phase, "failed");
});
