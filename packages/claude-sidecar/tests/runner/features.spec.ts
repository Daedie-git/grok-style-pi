import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EXIT } from "../../src/cli.ts";
import { ownerName, SlotState } from "../../src/state.ts";
import { identity } from "../../hooks/owner.ts";
import { launchReceipt } from "../../hooks/receipt.ts";
import { hostPaneId, terminalHost } from "../../herdr-runner/src/host.ts";
import { globMatch } from "../../src/checks.ts";
import { fixture } from "./fixture.ts";

function repoIn(root: string) {
	const repo = join(root, "repo");
	mkdirSync(repo);
	const git = (...args: string[]) => { const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" }); assert.equal(result.status, 0, result.stderr); };
	git("init", "-q");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	writeFileSync(join(repo, "a.txt"), "one\n");
	git("add", ".");
	git("commit", "-qm", "Initial");
	writeFileSync(join(repo, "a.txt"), "two\n");
	return repo;
}

const reportPath = (stdout: string) => /^# Sidecar report \((.+)\)$/m.exec(stdout)![1];

test("an implementer ask carries the completion contract, and the launcher runs its checks after the report", async (t) => {
	let repo = "";
	const f = fixture(t, () => {
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "in.txt"), "x\n");
		return { type: "completed", result: "## Verdict\nship" };
	});
	repo = repoIn(f.root);
	const result = await f.runWith({ cwd: repo }, "--role", "implementer", "ask", "--accept", "echo accepted-output; exit 3", "--accept", "true", "--scope", "src/*", "Implement it");
	assert.equal(result.code, 6, result.stderr);
	assert.match(result.stderr, /running launcher checks/);
	assert.match(f.prompts[0], /## Completion contract/);
	assert.match(f.prompts[0], /After your report, the launcher runs `echo accepted-output; exit 3` in `.*repo` \(timeout 1800 s\)/);
	assert.match(f.prompts[0], /Scope: change only files matching `src\/\*`/);
	const [checks, verdict] = result.stdout.split("## Verdict");
	assert.match(checks, /^## Launcher checks: FAIL$/m);
	assert.match(checks, /Scope: every changed file is within src\/\*/);
	assert.ok(!checks.includes("a.txt"), "files dirty before the task are not flagged");
	assert.ok(!checks.includes("in.txt"));
	assert.match(checks, /- Acceptance `echo accepted-output; exit 3`: \*\*FAIL, exit 3\*\* \(log: .*\.accept-1\.log\)\n\n```\naccepted-output\n```/);
	assert.match(checks, /- Acceptance `true`: \*\*PASS\*\*/);
	assert.match(verdict, /ship/);
	const saved = readFileSync(reportPath(result.stdout), "utf8");
	assert.ok(saved.startsWith("## Launcher checks: FAIL\n"));
	assert.ok(saved.includes("## Verdict"));
	// Checks persist for follow-ups, answers and idle steers until cleared.
	const again = await f.runWith({ cwd: repo }, "ask", "Fix the failure");
	assert.equal(again.code, EXIT.validationFailed);
	assert.match(again.stdout, /^## Launcher checks: FAIL$/m);
	assert.match(f.prompts[1], /launcher runs `true` in/);
	const steered = await f.runWith({ cwd: repo }, "steer", "Tidy up");
	assert.equal(steered.code, EXIT.validationFailed);
	assert.match(steered.stdout, /^## Launcher checks: FAIL$/m);
	const cleared = await f.runWith({ cwd: repo }, "ask", "--no-checks", "Something else");
	assert.equal(cleared.code, EXIT.report);
	assert.doesNotMatch(cleared.stdout, /Launcher checks/);
	assert.doesNotMatch(f.prompts[3], /the launcher runs/);
	assert.match(f.prompts[3], /## Completion contract/);
});

test("scope sees a dirty file the task reverted, real names, and a multi-line acceptance command", async (t) => {
	let repo = "";
	const f = fixture(t, () => {
		writeFileSync(join(repo, "a.txt"), "rewritten\n");
		mkdirSync(join(repo, "my dir"), { recursive: true });
		writeFileSync(join(repo, "my dir", "new.txt"), "x\n");
		return { type: "completed", result: "## Verdict\nship" };
	});
	repo = repoIn(f.root);
	mkdirSync(join(repo, "sub"));
	writeFileSync(join(repo, "sub", "expected"), "x");
	const result = await f.runWith({ cwd: repo }, "--role", "implementer", "ask", "--scope", "my dir/*", "--accept", "cd sub\ntest -f expected", "Task");
	assert.equal(result.code, EXIT.validationFailed, result.stderr);
	assert.match(result.stdout, /^## Launcher checks: FAIL$/m);
	assert.match(result.stdout, /\*\*Outside the stated scope:\*\* a\.txt\n/);
	assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "rewritten\n", "scope violations are not reverted");
	assert.doesNotMatch(result.stdout.split("## Verdict")[0], /new\.txt/);
	assert.equal(result.stdout.split("Acceptance `").length - 1, 1);
	assert.match(result.stdout, /\*\*PASS\*\*/);
});

test("a scope fingerprint error fails validation without dropping the report", async (t) => {
	let repo = "";
	const f = fixture(t, () => {
		rmSync(join(repo, ".git"), { recursive: true });
		return { type: "completed", result: "Still delivered" };
	});
	repo = repoIn(f.root);
	const result = await f.runWith({ cwd: repo }, "--role", "implementer", "ask", "--scope", "*", "Task");
	assert.equal(result.code, EXIT.validationFailed, result.stderr);
	assert.match(result.stdout, /^## Launcher checks: FAIL$/m);
	assert.match(result.stdout, /Scope: could not fingerprint/);
	assert.match(result.stdout, /Still delivered/);
});

test("a passing acceptance command runs once and a reviewer ask has no contract", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "ok" }));
	const repo = repoIn(f.root);
	const result = await f.runWith({ cwd: repo }, "ask", "--accept", "echo ran >> runs.txt", "Look");
	assert.equal(result.code, EXIT.report, result.stderr);
	assert.match(result.stdout, /^## Launcher checks: PASS$/m);
	assert.equal(readFileSync(join(repo, "runs.txt"), "utf8"), "ran\n");
	assert.doesNotMatch(f.prompts[0], /Completion contract/);
	assert.match((await f.run("ask", "--accept")).stderr, /--accept requires a command/);
	assert.match((await f.run("ask", "--scope", "")).stderr, /--scope requires a path glob/);
	const outside = mkdtempSync(join(tmpdir(), "sidecar-nogit-"));
	t.after(() => rmSync(outside, { recursive: true, force: true }));
	assert.match((await f.runWith({ cwd: outside }, "ask", "--accept", "true", "Look")).stderr, /need a git checkout/);
});

test("a timed-out acceptance kills a TERM-resistant descendant after the leader exits", { skip: process.platform === "win32" }, async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "ok" }));
	const repo = repoIn(f.root);
	const pidFile = join(repo, "child.pid");
	let pid: string | undefined;
	t.after(() => {
		if (pid) { try { process.kill(Number(pid), "SIGKILL"); } catch {} }
	});
	const command = `trap 'echo leader-exiting; exit 0' TERM; sh -c 'trap "" TERM; echo $$ > child.pid; exec sleep 600' & wait`;
	const result = await f.runWith({ cwd: repo, env: { SIDECAR_ACCEPT_TIMEOUT_S: "1" }, acceptGraceMs: 100 }, "--role", "implementer", "ask", "--accept", command, "Task");
	pid = existsSync(pidFile) ? readFileSync(pidFile, "utf8").trim() : undefined;
	assert.equal(result.code, EXIT.validationFailed, result.stderr);
	assert.match(f.prompts[0], /timeout 1 s/);
	assert.match(result.stdout, /^## Launcher checks: FAIL$/m);
	assert.match(result.stdout, /FAIL, timed out after 1 s/);
	assert.match(result.stdout, /leader-exiting/);
	assert.ok(pid, "the descendant started");
	const state = (pid: string) => {
		const ps = spawnSync("ps", ["-o", "stat=", "-p", pid], { encoding: "utf8" });
		assert.ifError(ps.error);
		return ps.stdout.trim();
	};
	// The orphan may still have a PID as a zombie, but it must no longer be running.
	let remaining = state(pid);
	for (let i = 0; i < 50 && remaining && !remaining.startsWith("Z"); i++) {
		await delay(20);
		remaining = state(pid);
	}
	assert.match(remaining, /^$|^Z/, `descendant ${pid} still running (${remaining})`);
	pid = undefined;
});

test("wait returns the original checked report and exit code without running checks again", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "Status: done" }));
	const repo = repoIn(f.root);
	const marker = join(repo, "checking");
	const release = join(repo, "release");
	const env = { SIDECAR_ACCEPT_TIMEOUT_S: "8" };
	const asked = f.runWith({ cwd: repo, env, acceptGraceMs: 50 }, "--role", "implementer", "ask", "--accept",
		`echo once >> checking; while [ ! -e release ]; do sleep 0.02; done; exit 42`, "Task");
	try {
		for (let i = 0; i < 250 && !existsSync(marker); i++) await delay(20);
		assert.ok(existsSync(marker), "the acceptance command has started");
		// The check cannot finish before `release` exists, so losing to it means that wait blocked on it.
		const running = await Promise.race([f.run("wait"), asked.then(() => undefined)]);
		assert.ok(running, "wait returns while validation still runs");
		assert.equal(running.code, EXIT.failed, running.stderr);
		assert.match(running.stdout, /## Launcher checks: UNKNOWN[\s\S]*Status: done/);
	} finally { writeFileSync(release, ""); }
	const original = await asked;
	assert.equal(original.code, 6, original.stderr);
	assert.match(original.stdout, /^## Launcher checks: FAIL$/m);
	const failed = await f.run("wait");
	assert.equal(failed.code, EXIT.validationFailed, failed.stderr);
	assert.equal(failed.stdout, original.stdout);
	assert.equal((await f.run("report")).stdout, original.stdout);
	assert.equal(readFileSync(marker, "utf8"), "once\n");
	const passed = await f.runWith({ cwd: repo }, "ask", "--accept", "true", "New task");
	const recovered = await f.run("wait");
	assert.equal(recovered.code, EXIT.report, recovered.stderr);
	assert.equal(recovered.stdout, passed.stdout);
	assert.match(recovered.stdout, /^## Launcher checks: PASS$/m);
});

test("stop --fresh clears checks on an unprofiled slot", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "ok" }));
	const repo = repoIn(f.root);
	assert.equal((await f.runWith({ cwd: repo }, "--role", "implementer", "ask", "--accept", "false", "First task")).code, EXIT.validationFailed);
	const checks = join(f.root, "state", "sc-w1-p1.checks.json");
	assert.ok(existsSync(checks));
	assert.equal((await f.run("stop", "--fresh")).code, EXIT.report);
	assert.ok(!existsSync(checks));
});

test("invalid acceptance timeout values warn and use the same default in the prompt and timer", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "ok" }));
	const repo = repoIn(f.root);
	for (const [i, value] of ["bad", "-1", "0", "2147483.648"].entries()) {
		const result = await f.runWith({ cwd: repo, env: { SIDECAR_ACCEPT_TIMEOUT_S: value }, acceptGraceMs: 50 },
			"--role", "implementer", "ask", "--accept", "sleep 0.02", `Task ${i}`);
		assert.equal(result.code, EXIT.report, result.stderr);
		assert.equal(result.stderr.match(/invalid SIDECAR_ACCEPT_TIMEOUT_S .*; using 1800 s/g)?.length, 1);
		assert.match(f.prompts[i], /timeout 1800 s/);
	}
});

test("scope globs follow Bash: * crosses directories", () => {
	assert.ok(globMatch("src/a/b.ts", "src/*"));
	assert.ok(globMatch("my dir/new.txt", "my dir/*"));
	assert.ok(!globMatch("other/a.ts", "src/*"));
	assert.ok(globMatch("a.c", "?.[ch]"));
	assert.ok(!globMatch("a.x", "?.[ch]"));
	assert.ok(globMatch("a.x", "?.[!ch]"));
	assert.ok(globMatch("a+b", "a+b"));
});

test("keep and unkeep pin the runner agent; ask --keep pins an existing slot", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "ok" }));
	assert.match((await f.run("keep")).stderr, /no sidecar in slot 1/);
	assert.equal((await f.run("ask", "first")).code, EXIT.report);
	const kept = async () => (await f.store()!.listAgents())[0].keep;
	assert.notEqual(await kept(), true);
	assert.match((await f.run("keep")).stdout, /^pinned: sidecar-1-adversarial-reviewer/);
	assert.equal(await kept(), true);
	assert.match((await f.run("unkeep")).stdout, /^unpinned/);
	assert.equal(await kept(), false);
	assert.equal((await f.run("ask", "--keep", "second")).code, EXIT.report);
	assert.equal(await kept(), true);
	assert.match((await f.run("keep", "extra")).stderr, /usage: sidecar \[--slot N\] keep\|unkeep/);
});

test("session-start moves the pane's sidecars to the cleared conversation", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "ok" }));
	const owner = async () => (await f.store()!.listAgents())[0].parentSessionFile;
	assert.equal((await f.run("session-start")).code, EXIT.report);
	assert.equal((await f.run("ask", "first")).code, EXIT.report);
	const first = await owner();
	assert.match(first!, /0b0c0d0e-0000-4000-8000-00000000000a\.jsonl$/);
	// The hook needs the host CLI and an agent CLI on PATH.
	const bin = join(f.root, "bin");
	mkdirSync(bin);
	for (const name of ["herdr", "pi"]) writeFileSync(join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
	const hook = (input: object, env?: Record<string, string | undefined>) => f.runWith({ stdin: JSON.stringify(input), env: { PATH: bin, ...env } }, "session-start");
	// Resuming the same conversation changes nothing.
	assert.match((await hook({ session_id: "s1", transcript_path: first, source: "resume" })).stdout, /"hookEventName":"SessionStart".*Persistent pi and Claude Code sidecars/);
	assert.equal(await owner(), first);
	const cleared = await hook({ session_id: "s2", transcript_path: "/claude/projects/p/s2.jsonl", source: "clear" });
	assert.deepEqual([cleared.code, cleared.stderr], [0, ""]);
	assert.equal(await owner(), "/claude/projects/p/s2.jsonl");
	// Without transcript_path the session ID names the transcript; a session that changed for the pane counts too.
	await hook({ session_id: "s3", source: "startup" });
	assert.match((await owner())!, /projects\/s3\.jsonl$/);
	// Outside a pane the hook does nothing.
	const outside = await hook({ session_id: "s4", transcript_path: "/x/s4.jsonl", source: "clear" }, { HERDR_ENV: undefined, HERDR_PANE_ID: undefined });
	assert.deepEqual([outside.code, outside.stdout], [EXIT.report, ""]);
	assert.match((await hook({ session_id: "s5" }, { PATH: join(f.root, "none") })).stderr, /missing dependency herdr/);
	assert.match((await owner())!, /projects\/s3\.jsonl$/);
});

test("local Pi sidecars load the repository's .claude/skills", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "ok" }));
	const repo = repoIn(f.root);
	mkdirSync(join(repo, ".claude", "skills"), { recursive: true });
	assert.equal((await f.runWith({ cwd: join(repo) }, "ask", "x")).code, EXIT.report);
	const skills = join(repo, ".claude", "skills");
	assert.deepEqual((await f.store()!.listAgents())[0].skills, [skills]);
	assert.ok(f.starts[0].join(" ").includes(`--skill ${skills}`));
});

test("a Fleet profile maps its prompt, tools and skills onto the sidecar, and binds the slot", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "ok" }));
	const skill = join(f.root, "skills", "x");
	mkdirSync(skill, { recursive: true });
	writeFileSync(join(skill, "SKILL.md"), "# x\n");
	const write = (name: string, overrides: object = {}) => {
		const path = join(f.root, name);
		writeFileSync(path, JSON.stringify({ version: 1, role: "implementer", prompt: "Implement only the assigned change.", allow: ["grep", "bash"], deny: ["bash"], skills: ["~/skills/x"], mcp: false, ...overrides }));
		return path;
	};
	const ask = (profile: string | undefined, ...rest: string[]) => f.runWith({ env: { HOME: f.root } }, ...(profile ? ["--profile-file", profile] : []), ...rest);
	const profile = write("profile.json");
	assert.equal((await ask(profile, "ask", "Build it")).code, EXIT.report);
	const agent = (await f.store()!.listAgents())[0];
	assert.equal(agent.type, "implementer");
	assert.deepEqual(agent.allowedTools, ["grep", "read"], "denied tools drop out; read is always allowed");
	assert.deepEqual(agent.skills, [skill]);
	assert.match(agent.instructions!, /Sidecar protocol[\s\S]*Implement only the assigned change\.$/);
	assert.doesNotMatch(agent.instructions!, /Be adversarial/);
	// The slot keeps its conversation: follow-ups may omit the profile, never change it.
	assert.equal((await ask(undefined, "ask", "More")).code, EXIT.report);
	assert.equal((await ask(profile, "ask", "Again")).code, EXIT.report);
	assert.match((await ask(write("other.json", { prompt: "Different." }), "ask", "x")).stderr, /slot profile differs; use stop --fresh/);
	assert.match((await ask(profile, "--role", "reviewer", "ask", "x")).stderr, /--role conflicts with profile role implementer/);
	assert.equal((await ask(undefined, "stop", "--fresh")).code, EXIT.report);
	assert.match((await ask(undefined, "status")).stdout, /no runner sidecars/, "a fresh reset frees the slot for another profile");
});

test("a profile cannot attach to an unprofiled conversation, and anything the runner cannot enforce is refused", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "ok" }));
	const write = (overrides: object) => {
		const path = join(f.root, "p.json");
		writeFileSync(path, JSON.stringify({ version: 1, role: "reviewer", prompt: "p", allow: null, deny: [], skills: [], mcp: false, ...overrides }));
		return path;
	};
	const refuse = async (overrides: object, pattern: RegExp, ...rest: string[]) => {
		const result = await f.run("--profile-file", write(overrides), ...rest, "ask", "x");
		assert.equal(result.code, EXIT.failed);
		assert.match(result.stderr, pattern);
	};
	await refuse({ mcp: true }, /mcp: true cannot be honored/);
	await refuse({ allow: ["mcp__*"] }, /allow pattern mcp__\* cannot be honored/);
	await refuse({ deny: ["re*"] }, /cannot deny mandatory tool read/);
	await refuse({ deny: ["submit_review"] }, /cannot deny mandatory tool submit_review/);
	await refuse({ extra: 1 }, /invalid version 1 role profile/);
	await refuse({ skills: ["relative/skill"] }, /invalid version 1 role profile/);
	await refuse({ allow: ["a b"] }, /invalid version 1 role profile/);
	await refuse({ skills: ["/nonexistent/skill"] }, /profile skill must be a Markdown file or a directory with regular SKILL\.md: \/nonexistent\/skill/);
	await refuse({ role: "implementer" }, /--role conflicts with profile role implementer/, "--role", "reviewer");
	await refuse({}, /role profiles support --agent pi only/, "--agent", "claude");
	assert.match((await f.run("--profile-file", join(f.root, "none.json"), "ask", "x")).stderr, /profile file does not exist/);
	assert.equal(f.starts.length, 0, "nothing was started");
	// An allow-less profile starts from Pi's default tools.
	assert.equal((await f.run("--profile-file", write({ deny: ["edit", "wr*"] }), "ask", "x")).code, EXIT.report);
	assert.deepEqual((await f.store()!.listAgents())[0].allowedTools, ["read", "bash"]);
	assert.match((await f.run("--profile-file", write({ prompt: "q" }), "ask", "x")).stderr, /slot profile differs/);
});

test("an unprofiled conversation cannot adopt a profile", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "ok" }));
	assert.equal((await f.run("ask", "x")).code, EXIT.report);
	const path = join(f.root, "p.json");
	writeFileSync(path, JSON.stringify({ version: 1, role: "reviewer", prompt: "p", allow: [], deny: [], skills: [], mcp: false }));
	assert.match((await f.run("--profile-file", path, "ask", "y")).stderr, /cannot attach a profile to an unprofiled conversation; use stop --fresh first/);
	assert.equal(f.prompts.length, 1);
});

test("only an interactive Claude ancestor owns sidecars", async () => {
	const { claudeAncestry } = await import("../../src/hook.ts");
	const proc = mkdtempSync(join(tmpdir(), "sidecar-proc-"));
	try {
		const process = (pid: number, parent: number, ...argv: string[]) => {
			mkdirSync(join(proc, String(pid)));
			writeFileSync(join(proc, String(pid), "cmdline"), argv.join("\0") + "\0");
			writeFileSync(join(proc, String(pid), "stat"), `${pid} (x y) S ${parent} 0`);
		};
		process(10, 1, "/usr/bin/claude", "--dangerously-skip-permissions");
		process(11, 10, "bash", "-c", "hook");
		process(20, 1, "node", "/opt/claude-code/cli.js", "-p", "hi");
		process(21, 20, "bash");
		process(30, 1, "claude", "--name", "claude-sidecar");
		process(40, 1, "bash");
		assert.equal(claudeAncestry(11, proc), 0);
		assert.equal(claudeAncestry(21, proc), 1);
		assert.equal(claudeAncestry(30, proc), 1);
		assert.equal(claudeAncestry(40, proc), 2);
		assert.equal(claudeAncestry(99, proc), 2);
	} finally { rmSync(proc, { recursive: true, force: true }); }
});

test("an inherited SIDECAR_AGENT does not name the slots, and SessionStart exports none", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "ok" }));
	const bin = join(f.root, "bin"), envFile = join(f.root, "env.sh");
	mkdirSync(bin);
	for (const name of ["herdr", "pi"]) writeFileSync(join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
	const env = { SIDECAR_AGENT: "sc-hc-t15", CLAUDE_ENV_FILE: envFile };
	assert.equal((await f.runWith({ env: { ...env, PATH: bin }, stdin: JSON.stringify({ session_id: "s1" }) }, "session-start")).code, EXIT.report);
	assert.equal(existsSync(envFile), false);
	assert.equal((await f.runWith({ env }, "ask", "first")).code, EXIT.report);
	assert.deepEqual(SlotState.slots(join(f.root, "state"), "sc-w1-p1"), ["1"]);
	assert.deepEqual(SlotState.slots(join(f.root, "state"), "sc-hc-t15"), []);
});

test("sidecar-strays names only this conversation's unreported jobs in other owners' directories", async (t) => {
	const { spawnSync } = await import("node:child_process");
	const script = new URL("../../scripts/sidecar-strays", import.meta.url).pathname;
	const root = mkdtempSync(join(tmpdir(), "sidecar-strays-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const id = (n: number) => `2026122917010${n}-42-${n >= 8 ? "steer" : "ask"}-a991dc2${n}`;
	const jobs = join(root, "jobs"), own = join(jobs, "sc-hc-t2"), shared = join(jobs, "sc-hc-t1");
	mkdirSync(own, { recursive: true });
	mkdirSync(shared);
	const record = (dir: string, n: number) => { writeFileSync(join(dir, `${id(n)}.json`), "{}"); return join(dir, `${id(n)}.json`); };
	const started = (n: number) => launchReceipt(id(n), n >= 8);
	const report = (n: number) => `Sidecar job ${id(n)} exited 0: report delivered.`;
	// As Claude Code writes them: a tool call and its result, and the two ways a finished job reaches the conversation.
	const call = (n: number, name = "mcp__claude-sidecar__sidecar") => [
		{ type: "assistant", message: { content: [{ type: "tool_use", id: `toolu_${n}`, name, input: {} }] } },
		{ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `toolu_${n}`, content: started(n) }] } },
	].map((line) => JSON.stringify(line));
	const prompt = (n: number) => JSON.stringify({ type: "user", origin: { kind: "plugin", name: "claude-sidecar" }, message: { content: `The claude-sidecar plugin sent a message:\n${report(n)}` } });
	const context = (n: number) => JSON.stringify({ type: "attachment", attachment: { type: "hook_additional_context", content: [report(n)] } });
	const transcript = join(root, "session.jsonl");
	writeFileSync(transcript, [
		...call(1), ...call(2), ...call(3), ...call(7), prompt(2), context(7),
		// A quiet steer still owes a result unless this transcript already received one.
		...call(8), ...call(9), prompt(9),
		// Another session's receipt, printed by a command or pasted by the user.
		...call(4, "Bash"),
		JSON.stringify({ type: "user", message: { content: started(6) } }),
		// This conversation's report only asked about or quoted.
		JSON.stringify({ type: "user", message: { content: report(1) } }),
		JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: report(1) }] } }),
		JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_4", content: report(1) }] } }),
	].join("\n") + "\n");
	mkdirSync(join(root, "session", "subagents", "workflows", "w1"), { recursive: true });
	writeFileSync(join(root, "session", "subagents", "workflows", "w1", "agent-1.jsonl"), call(5).join("\n") + "\n");
	const moved = record(shared, 1);
	record(shared, 2);
	record(own, 3);
	record(shared, 4);
	record(shared, 6);
	record(shared, 7);
	const quietSteer = record(shared, 8);
	record(shared, 9);
	const fromSubagent = record(shared, 5);
	// A delivery marker there may be another session's.
	writeFileSync(join(shared, `${id(1)}.delivered`), "1\n");
	const found = spawnSync(script, [transcript, own], { encoding: "utf8" });
	assert.deepEqual([found.status, found.stderr, found.stdout.split("\n")], [0, "", [moved, quietSteer, fromSubagent, ""]]);
	assert.deepEqual(spawnSync(script, [join(root, "none.jsonl"), own], { encoding: "utf8" }).stdout, "");
});

test("the band names the same owner as the launcher in every inherited environment", () => {
	for (const HERDR_ENV of [undefined, "1"]) for (const HERDR_PANE_ID of [undefined, "w1:P1"]) for (const HC_TERMINAL_ID of [undefined, "t1"]) for (const HERDR_SUBAGENTS_HOST of [undefined, "herdr", "hc"]) {
		const env = { HOME: "/h", HERDR_ENV, HERDR_PANE_ID, HC_TERMINAL_ID, HERDR_SUBAGENTS_HOST, SIDECAR_AGENT: "sc-other" };
		const host = terminalHost(env) ?? "herdr";
		assert.equal(identity(env)?.owner, hostPaneId(env, host) ? ownerName(env, host) : undefined, JSON.stringify(env));
	}
});
