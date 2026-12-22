import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { HerdrClient } from "../../herdr-runner/src/client.ts";
import type { ExecutionEvent } from "../../herdr-runner/src/state.ts";
import { EXIT, SidecarCli } from "../../src/cli.ts";
import { recordTranscript } from "../../src/session.ts";
import { acquireLock, SlotState } from "../../src/state.ts";
import { fixture } from "./fixture.ts";

// Child mode: hammer the lock and report any overlap through the exit code.
if (process.argv[2] === "lock-child") {
	const dir = process.argv[3];
	for (let i = 0; i < 40; i++) {
		const release = await acquireLock(join(dir, "slot.lock"), undefined, 1);
		try {
			try { mkdirSync(join(dir, "inside")); } catch { process.exit(7); }
			await new Promise((resolve) => setTimeout(resolve, 1));
			rmSync(join(dir, "inside"), { recursive: true });
		} finally { release(); }
	}
	process.exit(0);
}

test("the slot lock admits one holder across processes", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "sidecar-lock-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const children = Array.from({ length: 8 }, () => fork(fileURLToPath(import.meta.url), ["lock-child", dir], {
		execArgv: ["--disable-warning=ExperimentalWarning"], stdio: "ignore",
	}));
	const codes = await Promise.all(children.map((child) => new Promise<number | null>((resolve) => child.on("exit", resolve))));
	assert.deepEqual(codes, Array(8).fill(0));
});

test("a live earlier launcher's lock, PID file or SQLite, still holds its slot", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "sidecar-lock-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const now = new AbortController();
	now.abort();
	writeFileSync(join(dir, "slot.lock"), `${process.pid}\n`);
	await assert.rejects(acquireLock(join(dir, "slot.lock"), now.signal), /aborted/);
	writeFileSync(join(dir, "slot.lock"), "2147483646\n");
	(await acquireLock(join(dir, "slot.lock"), now.signal))();
	// A SQLite lock on the path itself.
	rmSync(join(dir, "slot.lock"));
	const { DatabaseSync } = await import("node:sqlite");
	const held = new DatabaseSync(join(dir, "slot.lock"));
	held.exec("BEGIN EXCLUSIVE");
	await assert.rejects(acquireLock(join(dir, "slot.lock"), now.signal), /aborted/);
	held.close();
	(await acquireLock(join(dir, "slot.lock"), now.signal))();
});

test("a request takes its owner from the transcript SessionStart recorded", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "done" }));
	const transcript = join(f.root, "claude", "projects", "p", `${"0b0c0d0e-0000-4000-8000-00000000000a"}.jsonl`);
	recordTranscript(join(f.root, "state"), "sc-w1-p1", transcript);
	const result = await f.runWith({ env: { CLAUDE_CODE_SESSION_ID: undefined } }, "ask", "task");
	assert.equal(result.code, EXIT.report, result.stderr);
	assert.equal((await f.store()!.listAgents())[0].parentSessionFile, transcript);
});

for (const transient of [true, false]) {
	test(`a ${transient ? "transient" : "permanent"} slot rename failure does not leave the sidecar band busy`, async (t) => {
		const f = fixture(t, () => ({ type: "completed", result: "done" }));
		const dir = join(f.root, "state");
		const record = join(dir, "runner", "sc-w1-p1.json");
		const request = join(dir, "sc-w1-p1.request.json");
		const failures = new Set<fs.PathLike>();
		const rename = fs.renameSync;
		const mocked = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
			if ((to === record || (transient && to === request)) && existsSync(request) && !failures.has(to)) {
				failures.add(to);
				throw Object.assign(new Error("rename denied"), { code: transient ? "EPERM" : "EISDIR" });
			}
			rename(from, to);
		});
		syncBuiltinESMExports();
		try {
			const result = await f.run("ask", "task");
			assert.equal(typeof JSON.parse(readFileSync(request, "utf8")).finished, "number", "band still shows the finished request as busy");
			assert.deepEqual([...failures], transient ? [record, request] : [record]);
			assert.equal(result.code, transient ? EXIT.report : EXIT.failed, result.stderr);
			if (transient) assert.equal(JSON.parse(readFileSync(record, "utf8")).inflight, undefined);
			assert.equal(readdirSync(join(dir, "runner")).some((name) => name.endsWith(".tmp")), false);
		} finally {
			mocked.mock.restore();
			syncBuiltinESMExports();
		}
	});
}

test("a slot record read denial does not leave a completed request busy", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "done" }));
	const dir = join(f.root, "state");
	const record = join(dir, "runner", "sc-w1-p1.json");
	const request = join(dir, "sc-w1-p1.request.json");
	const read = fs.readFileSync;
	let reads = 0;
	const mocked = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
		// The first read after beginRequest is deliver's ownership check; the second is completion's.
		if (args[0] === record && existsSync(request) && ++reads === 2) {
			throw Object.assign(new Error("read denied"), { code: "EACCES" });
		}
		return read(...args);
	});
	syncBuiltinESMExports();
	try {
		const result = await f.run("ask", "task");
		assert.equal(result.code, EXIT.report, result.stderr);
		assert.equal(reads, 2);
		assert.equal(typeof JSON.parse(readFileSync(request, "utf8")).finished, "number");
	} finally {
		mocked.mock.restore();
		syncBuiltinESMExports();
	}
});

test("slot record retries are serialized with forced forgetting", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "done" }));
	const dir = join(f.root, "state");
	const record = join(dir, "runner", "sc-w1-p1.json");
	mkdirSync(join(dir, "runner"), { recursive: true });
	const { DatabaseSync } = await import("node:sqlite");
	const contender = new DatabaseSync(join(dir, "runner", "sc-w1-p1.state.lock.sqlite"));
	const rename = fs.renameSync;
	let stop: ReturnType<typeof f.run> | undefined;
	const mocked = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (to === record && !stop && existsSync(join(dir, "sc-w1-p1.request.json"))) {
			assert.throws(() => contender.exec("BEGIN EXCLUSIVE"), { errcode: 5 });
			stop = f.run("stop", "--fresh", "--force");
			throw Object.assign(new Error("rename denied"), { code: "EPERM" });
		}
		rename(from, to);
	});
	syncBuiltinESMExports();
	try {
		const result = await f.run("ask", "task");
		assert.equal(result.code, EXIT.report, result.stderr);
		assert.ok(stop);
		assert.match((await stop).stdout, /forgotten/);
		assert.equal(existsSync(record), false);
	} finally {
		mocked.mock.restore();
		syncBuiltinESMExports();
		contender.close();
	}
});

function initRepo(path: string): void {
	assert.equal(spawnSync("git", ["init", "-q", path]).status, 0);
	assert.equal(spawnSync("git", ["-C", path, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", "base"]).status, 0);
}

for (const oldValidation of ["unchecked", "pending", "failed"] as const) {
	test(`wait replays a superseded ${oldValidation} run without changing the new question or latest report`, async (t) => {
		let finishOld!: () => void;
		const oldMayFinish = new Promise<void>((resolve) => { finishOld = resolve; });
		const f = fixture(t, async (_, n) => {
			if (n === 1) await oldMayFinish;
			return n === 2 ? { type: "needs-answer", result: "Proceed?" } : { type: "completed", result: `Done ${n}` };
		});
		initRepo(f.root);
		const accept = oldValidation === "unchecked" ? [] : ["--accept", oldValidation === "failed" ? "false" : "true"];
		const asking = f.run("ask", ...accept, "Old task");
		const slot = new SlotState(join(f.root, "state"), "sc-w1-p1");
		let captured!: () => void;
		let resume!: () => void;
		const capturedRun = new Promise<void>((resolve) => { captured = resolve; });
		const resumeWait = new Promise<void>((resolve) => { resume = resolve; });
		let waiting: ReturnType<typeof f.run>;
		let asked: Awaited<typeof asking>;
		let latest: string;
		try {
			for (let i = 0; i < 250 && !slot.read(); i++) await delay(20);
			assert.ok(slot.read(), "the first request has bound the slot");
			waiting = f.runWith({ parent: { sleep: () => { captured(); return resumeWait; } } }, "wait");
			await Promise.race([capturedRun, waiting.then((result) => assert.fail(`wait did not capture the live run: ${result.stderr}`))]);
			finishOld();
			asked = await asking;
			assert.equal(asked.code, oldValidation === "failed" ? EXIT.validationFailed : EXIT.report, asked.stderr);
			const [{ currentRunId }] = await f.store()!.listAgents();
			if (oldValidation === "pending") slot.saveRunReport(currentRunId, { ...slot.runReport(currentRunId)!, validation: "pending" });
			const next = await f.run("ask", "--no-checks", "New task");
			assert.equal(next.code, EXIT.question, next.stderr);
			latest = (await f.run("report")).stdout;
			assert.match(latest, /Proceed\?/);
		} finally { finishOld(); resume(); }
		const waited = await waiting;
		if (oldValidation === "pending") {
			assert.equal(waited.code, EXIT.failed, waited.stderr);
			assert.match(waited.stdout, /## Launcher checks: UNKNOWN[\s\S]*Done 1/);
		} else {
			assert.equal(waited.code, asked.code, waited.stderr);
			assert.equal(waited.stdout, asked.stdout);
		}
		assert.equal((await f.run("report")).stdout, latest);
		const answer = await f.run("answer", "Yes");
		assert.equal(answer.code, EXIT.report, answer.stderr);
	});
}

function gate() {
	let open!: () => void;
	const ready = new Promise<void>((resolve) => { open = resolve; });
	return { open, ready };
}

for (const missing of [true, false]) {
	test(missing ? "clearing slot checks cannot turn missing run metadata into success" : "wait returns an old question while its answer is still running", async (t) => {
		const old = gate(), next = gate(), captured = gate(), resume = gate();
		const f = fixture(t, async (_, n) => {
			await (n === 1 ? old : next).ready;
			if (n === 1 && !missing) return { type: "needs-answer", result: "Proceed?" };
			return { type: "completed", result: n === 1 ? "First report" : "Second report" };
		});
		initRepo(f.root);
		const dir = join(f.root, "state");
		const slot = new SlotState(dir, "sc-w1-p1");
		const rename = fs.renameSync;
		const mocked = missing ? t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
			if (String(to).startsWith(join(dir, "reports")) && String(to).endsWith(".json")) throw new Error("report metadata rename denied");
			rename(from, to);
		}) : undefined;
		syncBuiltinESMExports();
		const asking = f.run("ask", "--accept", "true", "Old task");
		let waiting: ReturnType<typeof f.run> | undefined;
		let followUp: ReturnType<typeof f.run> | undefined;
		try {
			for (let i = 0; i < 1500 && !slot.read(); i++) await delay(20);
			assert.ok(slot.read());
			waiting = f.runWith({ parent: { sleep: () => { captured.open(); return resume.ready; } } }, "wait");
			assert.equal(await Promise.race([captured.ready, waiting, delay(30_000, "wait did not capture the run", { ref: false })]), undefined);
			old.open();
			const asked = await asking;
			assert.equal(asked.code, missing ? EXIT.failed : EXIT.question, asked.stderr);
			if (missing) assert.match(asked.stderr, /report metadata rename denied/);
			mocked?.mock.restore();
			syncBuiltinESMExports();
			followUp = missing ? f.run("ask", "--no-checks", "New task") : f.run("answer", "Yes");
			for (let i = 0; i < 1500 && f.prompts.length < 2; i++) await delay(20);
			assert.equal(f.prompts.length, 2, "the follow-up has started but cannot finish yet");
			resume.open();
			const waited = await Promise.race([waiting, delay(30_000, undefined, { ref: false })]);
			assert.ok(waited, "wait does not block behind the follow-up");
			assert.equal(waited.code, missing ? EXIT.failed : EXIT.question, waited.stderr);
			if (missing) assert.match(waited.stdout, /## Launcher checks: UNKNOWN[\s\S]*First report/);
			else assert.equal(waited.stdout, asked.stdout);
		} finally {
			mocked?.mock.restore();
			syncBuiltinESMExports();
			old.open(); next.open(); resume.open();
			await Promise.all([asking, waiting, followUp]);
		}
	});
}

test("metadata write failure after spawn leaves a recoverable slot", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "Work complete" }));
	initRepo(f.root);
	const dir = join(f.root, "state");
	const reports = join(dir, "reports");
	const rename = fs.renameSync;
	const mocked = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (String(to).startsWith(reports) && String(to).endsWith(".json")) {
			throw Object.assign(new Error("report metadata rename denied"), { code: "EACCES" });
		}
		rename(from, to);
	});
	syncBuiltinESMExports();
	try {
		const asked = await f.run("ask", "--accept", "echo ran > invocations", "Task");
		assert.equal(asked.code, EXIT.failed);
		assert.match(asked.stderr, /report metadata rename denied/);
	} finally {
		mocked.mock.restore();
		syncBuiltinESMExports();
	}
	const slot = new SlotState(dir, "sc-w1-p1");
	assert.ok(slot.read()?.agentId);
	assert.equal(slot.read()?.inflight, undefined);
	assert.equal(typeof JSON.parse(readFileSync(join(dir, "sc-w1-p1.request.json"), "utf8")).finished, "number");
	const waited = await f.run("wait");
	assert.equal(waited.code, EXIT.failed, waited.stderr);
	assert.match(waited.stdout, /## Launcher checks: UNKNOWN[\s\S]*Work complete/);
	assert.ok(!existsSync(join(f.root, "invocations")));
});

test("a failed answer-marker write preserves duplicate protection", async (t) => {
	const f = fixture(t, (_prompt, n) => n === 1 ? { type: "needs-answer", result: "Continue?" } : { type: "completed", result: "done" });
	assert.equal((await f.run("ask", "task")).code, EXIT.question);
	const pending = join(f.root, "state", "sc-w1-p1.pending");
	const rename = fs.renameSync;
	const mocked = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (to === pending) throw Object.assign(new Error("rename denied"), { code: "EISDIR" });
		rename(from, to);
	});
	syncBuiltinESMExports();
	try {
		const result = await f.run("answer", "yes");
		assert.equal(result.code, EXIT.failed);
		assert.match(result.stderr, /rename denied/);
	} finally {
		mocked.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal((await f.run("answer", "yes")).code, EXIT.duplicate);
	const waited = await f.run("wait");
	assert.equal(waited.code, EXIT.failed, waited.stderr);
	assert.match(waited.stdout, /## Launcher checks: UNKNOWN[\s\S]*done/);
	assert.equal(f.prompts.length, 2);
});

test("two answers to one question deliver only the first", async (t) => {
	const f = fixture(t, (_prompt, n) => n === 1 ? { type: "needs-answer", result: "Apply the migration?" } : { type: "completed", result: "done" });
	assert.equal((await f.run("ask", "task")).code, EXIT.question);
	const codes = (await Promise.all([f.run("answer", "yes"), f.run("answer", "no")])).map((result) => result.code).sort();
	assert.deepEqual(codes, [EXIT.report, EXIT.failed]);
	assert.equal(f.prompts.length, 2);
});

test("stop --fresh waits for a finishing request, and a forced one stays forgotten", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "Status: done" }));
	spawnSync("git", ["init", "-q", f.root]);
	spawnSync("git", ["-C", f.root, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", "base"]);
	const marker = join(f.root, "checking");
	const asked = f.run("--role", "implementer", "ask", "--accept", `touch '${marker}'; while [ ! -e '${marker}.go' ]; do sleep 0.02; done`, "task");
	while (!existsSync(marker)) await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal((await f.run("stop", "--fresh")).code, EXIT.busy);
	assert.equal((await f.run("stop", "--fresh", "--force")).code, EXIT.report);
	writeFileSync(`${marker}.go`, "");
	assert.equal((await asked).code, EXIT.report);
	assert.equal((await f.run("status")).stdout, "no runner sidecars for this pane\n");
});

test("wait reports unknown validation if the launcher never records a final result", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "Status: done" }));
	spawnSync("git", ["init", "-q", f.root]);
	spawnSync("git", ["-C", f.root, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", "base"]);
	const rename = fs.renameSync;
	const mocked = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (String(to).endsWith(".json") && readFileSync(from, "utf8").includes('"validation":"pass"')) throw new Error("final validation write failed");
		rename(from, to);
	});
	syncBuiltinESMExports();
	try {
		const asked = await f.run("--role", "implementer", "ask", "--accept", "echo once >> invocations", "Task");
		assert.equal(asked.code, EXIT.failed);
		assert.match(asked.stderr, /final validation write failed/);
	} finally {
		mocked.mock.restore();
		syncBuiltinESMExports();
	}
	const latest = await f.run("report");
	const waited = await f.run("wait");
	assert.equal(waited.code, EXIT.failed, waited.stderr);
	assert.match(waited.stdout, /^## Launcher checks: UNKNOWN$/m);
	assert.match(waited.stdout, /^Status: done$/m);
	assert.equal((await f.run("report")).stdout, latest.stdout);
	assert.equal(readFileSync(join(f.root, "invocations"), "utf8"), "once\n");
});

test("maintenance reopens the machines of the owner's remote slots", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "sidecar-maintain-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	new SlotState(join(root, "state"), "sc-w1-p1-2").write({ agentId: "a1@lappy", role: "reviewer", agent: "claude", machine: "lappy" });
	let opened = 0;
	const client = { listAgents: async () => [], listPanes: async () => [] } as unknown as HerdrClient;
	const cli = new SidecarCli({ stdout: () => {}, stderr: () => {}, stdin: async () => "" }, {
		env: { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", SIDECAR_STATE_DIR: join(root, "state") }, maintainMs: 200, pollMs: 20,
		parent: {
			client, root: join(root, "store"), agentDir: join(root, "agent"),
			listMachines: async () => [{ id: "m1", label: "lappy", target: "lappy", enabled: true }],
			machineChannel: async () => { opened++; throw new Error("offline"); },
		},
	});
	assert.equal(await cli.run(["maintain"]), EXIT.report);
	assert.ok(opened > 0);
});

/** A slot whose launcher hangs while its run works until `work` opens; `die` releases its lock as its death would. */
async function hungLauncher(t: test.TestContext, reply: ExecutionEvent = { type: "completed", result: "done" }) {
	const work = gate();
	t.after(work.open);
	const f = fixture(t, async (_, n) => {
		if (n > 1) return { type: "completed", result: "done" };
		await work.ready;
		return reply;
	});
	const dir = join(f.root, "state");
	const slot = new SlotState(dir, "sc-w1-p1");
	// Kept reachable until the test ends, or garbage collection would close its lock.
	const hung: Array<() => void> = [];
	t.after(() => { hung.length = 0; });
	void f.runWith({ parent: { sleep: () => f.prompts.length ? new Promise((resolve) => { hung.push(resolve); }) : delay(5) } }, "ask", "task");
	while (!f.prompts.length || !slot.unfinishedRequest()) await delay(5);
	return {
		f, slot, work,
		die: () => rmSync(join(dir, "runner", "sc-w1-p1.lock.sqlite")),
		finishOrphans: (maintainLater?: () => void) => f.runWith({ maintainLater }, "finish-orphans"),
	};
}

test("finish-orphans ends a dead launcher's request once its run is over, and leaves a live launcher's alone", async (t) => {
	const { f, slot, work, die, finishOrphans } = await hungLauncher(t);
	const id = slot.unfinishedRequest();
	assert.equal((await finishOrphans()).code, EXIT.report);
	assert.equal(slot.unfinishedRequest(), id, "a live launcher's request was ended");

	die();
	let passes = 0;
	assert.equal((await finishOrphans(() => { passes++; })).code, EXIT.report);
	assert.equal(passes, 1, "no maintenance pass checks whether the run's pane is gone");
	assert.equal(slot.unfinishedRequest(), id, "a working run's request was ended");

	work.open();
	assert.equal((await finishOrphans()).code, EXIT.report);
	assert.equal(typeof JSON.parse(readFileSync(join(f.root, "state", "sc-w1-p1.request.json"), "utf8")).finished, "number");
	// The same task can be sent again instead of being refused as in flight.
	assert.equal((await f.run("ask", "task")).code, EXIT.report);
});

test("a question from a dead launcher's run can be answered after finish-orphans", async (t) => {
	const { f, slot, work, die, finishOrphans } = await hungLauncher(t, { type: "needs-answer", result: "Keep the old API?" });
	const id = slot.unfinishedRequest();
	die();
	work.open();
	assert.equal((await finishOrphans()).code, EXIT.report);
	assert.equal(slot.unfinishedRequest(), undefined);
	assert.equal(slot.pendingId(), id);
	const answered = await f.run("answer", "yes");
	assert.equal(answered.code, EXIT.report, answered.stderr);
});

test("finish-orphans gives up on a machine that stops answering and releases the slot", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "sidecar-stalled-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const slot = new SlotState(join(root, "state"), "sc-w1-p1-2");
	slot.write({ agentId: "a1@lappy", role: "reviewer", agent: "claude", machine: "lappy" });
	slot.beginRequest("20261209-135408-ask-x", 1, "lappy");
	let opened = 0, closed = 0;
	const client = { listAgents: async () => [], listPanes: async () => [] } as unknown as HerdrClient;
	const cli = new SidecarCli({ stdout: () => {}, stderr: () => {}, stdin: async () => "" }, {
		env: { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", SIDECAR_STATE_DIR: join(root, "state") }, orphansMs: 200,
		parent: {
			client, root: join(root, "store"), agentDir: join(root, "agent"),
			listMachines: async () => [{ id: "m1", label: "lappy", target: "lappy", enabled: true }],
			machineClient: () => client,
			machineChannel: async () => { opened++; return () => ({ post() {}, hold() {}, async close() { closed++; } }); },
		},
	});
	assert.equal(await cli.run(["finish-orphans"]), EXIT.report);
	assert.deepEqual([opened, closed], [1, 1]);
	assert.ok(slot.unfinishedRequest(), "an unreachable run's request was ended");
	(await slot.lock(AbortSignal.timeout(1000)))();
});

test("wait outlasts a brief orphan check, so its question can be answered", async (t) => {
	const { f, slot, work, die } = await hungLauncher(t, { type: "needs-answer", result: "Keep the old API?" });
	die();
	const release = await slot.lock();
	work.open();
	const waiting = f.run("wait");
	await delay(1000);
	release();
	assert.equal((await waiting).code, EXIT.question);
	assert.ok(slot.pendingId());
	const answered = await f.run("answer", "yes");
	assert.equal(answered.code, EXIT.report, answered.stderr);
});
