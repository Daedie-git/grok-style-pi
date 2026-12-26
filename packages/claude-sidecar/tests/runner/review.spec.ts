import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT, SidecarCli } from "../../src/cli.ts";
import { handleClaudeHook } from "../../herdr-runner/src/claude.ts";
import { bashQuote } from "../../herdr-runner/src/review-git.ts";
import { Rejections } from "../../src/rejections.ts";
import { captureDiff } from "../../src/review.ts";
import { readReview, recordOutcome, reviewOutcomes, reviewRepo, reviews } from "../../herdr-runner/src/review-record.ts";
import { fixture } from "./fixture.ts";

function repoIn(root: string) {
	const repo = join(root, "repo");
	mkdirSync(repo);
	const git = (...args: string[]) => { const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
	git("init", "-q");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	writeFileSync(join(repo, "a.txt"), "one\n");
	git("add", ".");
	git("commit", "-qm", "Initial");
	writeFileSync(join(repo, "a.txt"), "two\n");
	return { repo, git };
}

const ship = () => ({ type: "completed", result: "Verdict: ship\n\n## Verdict\nship" }) as const;
const hook = (command: string, cwd: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd });

test("plan sends the plan prompt with its context", async (t) => {
	const f = fixture(t, ship);
	writeFileSync(join(f.root, "plan.md"), "# Plan\n");
	const result = await f.run("plan", "plan.md", "Ship by Friday");
	assert.equal(result.code, EXIT.report, result.stderr);
	assert.match(f.prompts[0], /# Plan review\n\nReview the plan in `.*plan\.md` before implementation starts\./);
	assert.match(f.prompts[0], /cites no measurement/);
	assert.match(f.prompts[0], /## Context from Claude\nShip by Friday$/);
	assert.match((await f.run("plan", "missing.md")).stderr, /usage: sidecar plan FILE/);
});

test("diff reviews the working tree and records what it covered; unreviewed and the push gate read it", async (t) => {
	const f = fixture(t, ship);
	const { repo, git } = repoIn(f.root);
	writeFileSync(join(repo, "new.txt"), "untracked content\n");
	writeFileSync(join(repo, "café.txt"), "unicode content\n");
	const before = await f.runWith({ cwd: repo }, "unreviewed");
	assert.equal(before.code, 1);
	assert.match(before.stdout, /no diff review recorded for this repository; changed: a\.txt .*new\.txt/);
	assert.equal((await f.runWith({ cwd: repo, stdin: hook("git push", repo) }, "push-gate")).stdout, "", "no review recorded: no gate");

	const result = await f.runWith({ cwd: repo }, "--slot", "3", "diff", "HEAD", "Intent here");
	assert.equal(result.code, EXIT.report, result.stderr);
	const prompt = f.prompts[0];
	assert.match(prompt, /# Adversarial implementation review/);
	assert.match(prompt, /Give each finding an evidence status/);
	assert.match(prompt, /## Intent and context from Claude\nIntent here$/);
	const diffPath = /change in `(.*\.diff)`/.exec(prompt)![1];
	const diff = readFileSync(diffPath, "utf8");
	assert.match(diff, /^# Commits since HEAD\n/);
	for (const content of ["+two", "+untracked content", "+unicode content"]) assert.ok(diff.includes(content), content);
	assert.equal(f.starts.length, 1);

	const clean = await f.runWith({ cwd: repo }, "unreviewed");
	assert.deepEqual([clean.code, clean.stdout], [0, "nothing changed since the last diff review\n"]);
	assert.equal((await f.runWith({ cwd: repo, stdin: hook("git push", repo) }, "push-gate")).stdout, "");

	writeFileSync(join(repo, "a.txt"), "three\n");
	writeFileSync(join(repo, "late.txt"), "late\n");
	const changed = await f.runWith({ cwd: repo }, "unreviewed");
	assert.equal(changed.code, 1);
	assert.equal(changed.stdout, "changed since the last diff review: a.txt late.txt\n");
	// Any slot's review counts for the gate, and the newest record wins.
	for (const command of ["git push", `git -C ${repo} push -u origin b`, `cd "${repo}" && git push`, "git -c push.autoSetupRemote=true push", "gh pr create --fill", "glab mr create", "glab-bot mr create", "SIDECAR_REVIEW_SKIP=x git status; git push", "git \\\n push", "cd /nonexistent; git push"]) {
		const gate = await f.runWith({ cwd: command.includes(repo) ? f.root : repo, stdin: hook(command, command.includes(repo) ? f.root : repo) }, "push-gate");
		const decision = JSON.parse(gate.stdout).hookSpecificOutput;
		assert.equal(decision.permissionDecision, "deny", command);
		assert.match(decision.permissionDecisionReason, /late\.txt/);
	}
	for (const command of ["git status", "git log --grep push", "SIDECAR_REVIEW_SKIP=tickets git push", "SIDECAR_REVIEW_SKIP= git push", 'SIDECAR_REVIEW_SKIP="$WHY" git push', "timeout 60 git push", 'echo "Use git push after review"', `git -C ${f.root} push`, `(cd "${f.root}" && git push)`]) {
		assert.equal((await f.runWith({ cwd: repo, stdin: hook(command, repo) }, "push-gate")).stdout, "", command);
	}
	const outside = await f.runWith({ cwd: repo, stdin: hook("git push", repo), env: { HERDR_ENV: undefined, HERDR_PANE_ID: undefined } }, "push-gate");
	assert.equal(outside.stdout, "");

	// Committing reviewed content is not a change.
	writeFileSync(join(repo, "a.txt"), "two\n");
	rmSync(join(repo, "late.txt"));
	git("add", ".");
	git("commit", "-qm", "Reviewed work");
	assert.equal((await f.runWith({ cwd: repo }, "unreviewed")).code, 0);
});

test("review captures a single exact tree before the reviewer starts, with no index changes or refs", async (t) => {
	const f = fixture(t, () => {
		writeFileSync(join(repo, "a.txt"), "late edit\n");
		return ship();
	});
	const { repo, git } = repoIn(f.root);
	git("add", "a.txt");
	writeFileSync(join(repo, "a.txt"), "unstaged\n");
	writeFileSync(join(repo, "b.bin"), Buffer.from([0, 1, 2]));
	chmodSync(join(repo, "a.txt"), 0o755);
	const refs = git("show-ref"), index = readFileSync(join(repo, ".git", "index"));
	assert.equal((await f.runWith({ cwd: repo }, "diff")).code, EXIT.report);
	const [{ record }] = reviews(f.env.SIDECAR_STATE_DIR, reviewRepo(repo)!);
	assert.equal(git("show", `${record.tree}:a.txt`), "unstaged");
	assert.match(git("ls-tree", record.tree, "a.txt"), /^100755 blob/);
	assert.match(readFileSync(record.diff, "utf8"), /\+unstaged[\s\S]*GIT binary patch/);
	assert.equal(git("show-ref"), refs);
	assert.deepEqual(readFileSync(join(repo, ".git", "index")), index);
	assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "late edit\n");
});

test("answer and wait record the same review, including after a saved report loses its outcome", async (t) => {
	const f = fixture(t, (_prompt, n) => n === 1 ? { type: "needs-answer", result: "Which behavior?" } : ship());
	const { repo } = repoIn(f.root);
	assert.equal((await f.runWith({ cwd: repo }, "diff")).code, EXIT.question);
	const [{ file, record }] = reviews(f.env.SIDECAR_STATE_DIR, reviewRepo(repo)!);
	assert.equal(reviewOutcomes(file, record).size, 0);
	assert.equal((await f.runWith({ cwd: repo }, "answer", "The new behavior")).code, EXIT.report);
	const get = () => [...reviewOutcomes(file, readReview(file)).values()];
	assert.equal(get()[0].verdict, "ship");
	const outcomes = file.slice(0, -5);
	for (const name of readdirSync(outcomes)) rmSync(join(outcomes, name));
	assert.deepEqual(get(), []);
	assert.equal((await f.runWith({ cwd: repo }, "wait")).code, EXIT.report);
	assert.equal((await f.runWith({ cwd: repo }, "wait")).code, EXIT.report);
	assert.equal(get()[0].verdict, "ship");
	assert.equal(readdirSync(outcomes).length, 1);
});

test("explicit paired reruns still share one artifact and collect both verdicts", async (t) => {
	const f = fixture(t, ship);
	f.client.split = ({ cwd }) => f.client.createTab({ cwd });
	const { repo } = repoIn(f.root);
	const dir = f.env.SIDECAR_STATE_DIR, slots = ["sc-w1-p1-98", "sc-w1-p1-99"];
	const capture = (parent?: string) => captureDiff({ cwd: repo, base: "HEAD", slots, dir, parent, warn: assert.fail });
	const first = capture();
	const worker = async (slot: string, file: string) => {
		const result = await f.runWith({ cwd: repo, env: { SIDECAR_COOP_RECORD: file } }, "--slot", slot, "diff", "HEAD");
		assert.equal(result.code, EXIT.report, result.stderr);
	};
	await worker("98", first);
	assert.deepEqual(f.starts[0].slice(2), ["--model", "openai-codex/gpt-6.3-astra", "--thinking", "high"]);
	writeFileSync(join(repo, "a.txt"), "fixed\n");
	await worker("99", first);
	const prompt = (i: number) => f.prompts[i].split("# Adversarial implementation review\n")[1];
	assert.ok(prompt(0));
	assert.equal(prompt(0), prompt(1));
	assert.equal(reviewOutcomes(first, readReview(first)).size, 2);
	const next = capture(first), followup = readReview(next);
	assert.equal(followup.parent, first);
	assert.equal(followup.round, 1);
	assert.match(readFileSync(followup.diff, "utf8"), /# Follow-up delta:[\s\S]*-two\n\+fixed/);
	await worker("98", next);
	assert.deepEqual([...reviewOutcomes(next, followup).keys()], [slots[0]]);
	await worker("99", next);
	assert.ok(prompt(2));
	assert.equal(prompt(2), prompt(3));
	assert.equal(reviewOutcomes(next, followup).size, 2);
});

test("either paired slot checks just the fixes with Pi; the push hook verifies the pair, findings and exact change", async (t) => {
	let reply = "Verdict: ship";
	const f = fixture(t, () => ({ type: "completed", result: reply }));
	f.client.split = ({ cwd }) => f.client.createTab({ cwd });
	const getAgent = f.client.getAgent;
	f.client.getAgent = async (name) => [...f.panes.values()].find((pane) => pane.name === name) ?? getAgent(name);
	f.client.startClaude = async ({ name, paneId, args }) => { f.panes.set(paneId, { name, paneId, session: args[1], focused: false }); };
	f.client.promptAgent = async (_name, prompt) => {
		f.prompts.push(prompt);
		const store = f.store()!, agent = (await store.listAgents()).find((a) => a.runtime === "claude-code")!;
		await handleClaudeHook(store, agent.id, { session_id: agent.sessionId!, hook_event_name: "UserPromptSubmit", prompt });
		await handleClaudeHook(store, agent.id, { session_id: agent.sessionId!, hook_event_name: "Stop", last_assistant_message: reply });
	};
	const { repo, git } = repoIn(f.root);
	git("branch", "target");
	git("switch", "-qc", "work");
	git("config", "sidecar.reviewGate", "true");
	git("config", "branch.work.sidecarReviewBase", "target");
	git("commit", "-qam", "change");
	const gate = () => {
		const result = spawnSync(fileURLToPath(new URL("../../scripts/push-gate", import.meta.url)), {
			cwd: repo, env: f.env, input: hook("git push", repo), encoding: "utf8",
		});
		assert.equal(result.status, 0, result.stderr);
		return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason : "";
	};
	const run = (slot: string, ...args: string[]) => f.runWith({ cwd: repo }, "--slot", slot, ...args);
	const check = (slot: string) => run(slot, "diff", "target", "fixed both");
	let errors = "";
	const pair = new SidecarCli({ stdout() {}, stderr(text) { errors += text; }, stdin: async () => "" }, { env: f.env, cwd: repo, parent: { client: f.client } });
	// Use the real coop command and both worker CLIs, serializing only the fake pane transport.
	let worker = Promise.resolve();
	Object.assign(pair, { launchSelf: (args: string[], _stdin: string, _stderr: unknown, file: string) => {
		const result = worker.then(() => {
			reply = args[1] === "7" ? "Verdict: ship" : "Verdict: fix-first\n### 1. leak\n2. race";
			return f.runWith({ cwd: repo, env: { SIDECAR_COOP_RECORD: file } }, ...args);
		});
		worker = result.then(({ stderr }) => { errors += stderr; });
		return result;
	} });
	assert.equal(await pair.run(["coop-review", "--pi-slot", "7", "--claude-slot", "8", "target"]), EXIT.report, errors);
	const dir = f.env.SIDECAR_STATE_DIR, key = reviewRepo(repo)!;
	const [first] = reviews(dir, key);
	assert.match(gate(), /fix-first/);
	const votes = first.file.slice(0, -5);
	const claude = join(votes, readdirSync(votes).find((name) => name.startsWith(first.record.slots[1]))!);
	const vote = readFileSync(claude, "utf8");
	writeFileSync(join(repo, "a.txt"), "fixed\n");
	git("commit", "-qam", "fix");
	for (const missing of [true, false]) {
		if (missing) rmSync(claude);
		else writeFileSync(claude, JSON.stringify({ ...JSON.parse(vote), verdict: null }));
		for (const slot of ["7", "8"]) assert.match((await check(slot)).stderr, /claude reviewer .*8 .*verdict.*coop-review/);
		assert.match(gate(), /stale review/);
	}
	writeFileSync(claude, vote);
	reply = "Verdict: fix-first\nThe race still stands";
	const partial = await check("8");
	assert.equal(partial.code, EXIT.report, partial.stderr);
	assert.equal(f.prompts.length, 3);
	for (const { report } of reviewOutcomes(first.file, first.record).values()) assert.ok(f.prompts[2].includes(report));
	assert.match(f.prompts[2], /each open finding of either reviewer.*Never ship while one stands/);
	assert.match(gate(), /fix-first/);
	const [fix] = reviews(dir, key);
	assert.deepEqual(fix.record.slots, [first.record.slots[0]]);
	assert.match(readFileSync(fix.record.diff, "utf8"), /# Follow-up delta:[\s\S]*-two\n\+fixed/);
	const report = reviewOutcomes(fix.file, fix.record).get(first.record.slots[0])!.report;
	writeFileSync(report, "Verdict: ship");
	assert.match(gate(), /fix-first/, "editing report prose does not replace a vote");
	reply = "Verdict: ship  \nR1: withdrawn\n```\nR1: stands\n```";
	assert.equal((await check("7")).code, EXIT.report);
	assert.ok(f.prompts.at(-1)!.includes(report));
	assert.equal(gate(), "");
	rmSync(claude);
	assert.match(gate(), /claude reviewer .*verdict/);
	writeFileSync(claude, JSON.stringify({ ...JSON.parse(vote), verdict: null }));
	assert.match(gate(), /claude reviewer .*verdict/);
	writeFileSync(claude, vote);
	recordOutcome({ file: first.file, started: Date.now() }, first.record.slots[1], "reply", "claude", report, "No verdict", "");
	assert.equal(gate(), "", "a later reply without a verdict does not undo the initial review");
	git("switch", "-q", "target");
	writeFileSync(join(repo, "other"), "upstream");
	git("add", "."); git("commit", "-qm", "independent");
	git("switch", "-q", "work"); git("rebase", "-q", "target");
	assert.equal(gate(), "");
	assert.equal((await f.runWith({ cwd: repo }, "unreviewed")).code, 0);
	writeFileSync(join(repo, "a.txt"), "integration edit\n");
	git("commit", "-qam", "integration");
	assert.match(gate(), /stale review/);
	assert.equal((await f.runWith({ cwd: repo }, "unreviewed")).code, 1);
	reply = "Verdict: ship";
	const integrated = await check("8");
	assert.equal(integrated.code, EXIT.report, integrated.stderr);
	assert.equal(gate(), "");
	assert.equal(reviews(dir, key)[0].record.parent, reviews(dir, key)[1].file);
	reply = "Verdict: fix-first\nR1: stands\nStill leaks";
	assert.equal((await run("8", "reject", "not a leak")).code, EXIT.report);
	assert.equal((await run("7", "reject", "not a race")).code, EXIT.report);
	assert.match(gate(), /fix-first/);
	reply = "Verdict: ship";
	assert.equal((await check("7")).code, EXIT.report);
	assert.match(f.prompts.at(-1)!, /R1 \(stands\): not a leak/);
	assert.match(f.prompts.at(-1)!, /R1 \(stands\): not a race/);
	assert.equal(gate(), "");
	// A failed new pairing must not redirect through Claude's stale slot binding.
	const newer = captureDiff({ cwd: repo, dir, base: "target", slots: ["sc-w1-p1-6", first.record.slots[1]], warn: assert.fail });
	recordOutcome({ file: newer, started: Date.now() }, "sc-w1-p1-6", "run", "pi", report, reply, "");
	for (const slot of ["6", "8"]) assert.match((await check(slot)).stderr, /claude reviewer .*8 .*coop-review/);
});

function pairedCapture(cwd: string, dir: string, base: string) {
	const slots = ["sc-w1-p1-98", "sc-w1-p1-99"];
	const file = captureDiff({ cwd, dir, base, slots, warn: assert.fail });
	for (const [i, slot] of slots.entries()) {
		const report = `${file}.${slot}.md`;
		writeFileSync(report, ship().result);
		recordOutcome({ file, started: Date.now() }, slot, slot, i ? "claude" : "pi", report, ship().result, "");
	}
	return file;
}

test("same slots in linked worktrees recover from failed, verdictless and forgotten checks without skipping edits", async (t) => {
	let mode = "ship";
	const f = fixture(t, () => mode === "fail" ? { type: "failed", error: "rate limited" } : mode === "none" ? { type: "completed", result: "incomplete" } : ship());
	f.client.split = ({ cwd }) => f.client.createTab({ cwd });
	const { repo, git } = repoIn(f.root), dir = f.env.SIDECAR_STATE_DIR, other = join(f.root, "other");
	git("branch", "target");
	git("worktree", "add", "-qb", "other", other, "target");
	const a = pairedCapture(repo, dir, "target");
	const check = (cwd: string, slot: string) => f.runWith({ cwd }, "--slot", slot, "diff", "target");
	const latest = () => reviews(dir, reviewRepo(repo)!)[0].record;
	assert.equal((await check(repo, "98")).code, EXIT.report);
	const baseline = reviews(dir, reviewRepo(repo)!)[0].file;
	const b = pairedCapture(other, dir, "target");
	assert.equal((await check(other, "99")).code, EXIT.report);
	assert.equal(latest().fix?.pair, b);
	writeFileSync(join(repo, "a.txt"), "three\n");
	mode = "fail";
	assert.equal((await check(repo, "98")).code, EXIT.noReport);
	mode = "none";
	assert.equal((await check(repo, "99")).code, EXIT.report);
	assert.equal(latest().parent, baseline);
	writeFileSync(join(repo, "a.txt"), "four\n");
	mode = "ship";
	assert.equal((await check(repo, "98")).code, EXIT.report);
	assert.equal(latest().fix?.pair, a);
	assert.equal(latest().parent, baseline);
	assert.match(readFileSync(latest().diff, "utf8"), /# Follow-up delta:[\s\S]*-two\n\+four/);
	assert.equal((await f.runWith({ cwd: repo }, "--slot", "98", "stop", "--fresh")).code, 0);
	const fresh = await check(repo, "99");
	assert.equal(fresh.code, EXIT.report, fresh.stderr);
	assert.equal(latest().fix?.pair, a);
	assert.equal((await check(other, "98")).code, EXIT.report);
	assert.equal(latest().fix?.pair, b);
});

test("a squash-merged target and a narrower intermediate base allow checks, but a new branch needs its own pair", async (t) => {
	const f = fixture(t, ship);
	const { repo, git } = repoIn(f.root), dir = f.env.SIDECAR_STATE_DIR;
	git("branch", "target");
	git("switch", "-qc", "lower");
	git("commit", "-qam", "lower");
	git("switch", "-qc", "top");
	git("config", "sidecar.reviewGate", "true");
	git("config", "branch.top.sidecarReviewBase", "target");
	writeFileSync(join(repo, "top"), "change");
	git("add", "."); git("commit", "-qm", "top");
	const pair = pairedCapture(repo, dir, "lower");
	const gate = async () => (await f.runWith({ cwd: repo, stdin: hook("git push", repo) }, "push-gate")).stdout;
	const check = (base: string, slot = "98") => f.runWith({ cwd: repo }, "--slot", slot, "diff", base);
	assert.match(await gate(), /covered less.*sidecar coop-review/);
	assert.match((await check("target")).stderr, /may have covered less.*sidecar coop-review target/);
	// The whole stack on a newer target still brings `lower`, which the pair never saw.
	git("switch", "-q", "target"); writeFileSync(join(repo, "upstream"), "unrelated"); git("add", "."); git("commit", "-qm", "upstream");
	git("switch", "-q", "top"); git("rebase", "-q", "target");
	assert.match((await check("target")).stderr, /may have covered less.*sidecar coop-review target/);
	assert.match(await gate(), /coop-review/);
	git("reset", "-q", "--hard", "ORIG_HEAD");
	git("switch", "-q", "target"); git("merge", "--squash", "lower"); git("commit", "-qm", "squash");
	git("switch", "-q", "top"); git("rebase", "--onto", "target", "lower");
	assert.equal(await gate(), "");
	writeFileSync(join(repo, "top"), "fixed"); git("commit", "-qam", "fix");
	assert.equal((await check("target")).code, EXIT.report);
	assert.match(f.prompts.at(-1)!, /leaves the new base's tree unchanged/);
	assert.equal(await gate(), "");
	writeFileSync(join(repo, "top"), "again"); git("commit", "-qam", "another");
	assert.equal((await check("HEAD")).code, EXIT.report);
	assert.match(await gate(), /stale review/);
	assert.equal((await check("target", "99")).code, EXIT.report);
	assert.match(f.prompts.at(-1)!, /anything in the full change not covered/);
	assert.equal(await gate(), "");
	git("switch", "-qc", "unrelated", "target");
	for (const slot of ["98", "99"]) assert.match((await check("target", slot)).stderr, /another branch.*coop-review/);
	git("switch", "-q", "top");
	writeFileSync(pair, JSON.stringify({ ...readReview(pair), branch: undefined }));
	assert.equal(await gate(), "", "existing approvals survive a branchless pair");
	writeFileSync(join(repo, "top"), "new fix");
	assert.match((await check("target")).stderr, /no recorded branch.*coop-review/);
});

test("an old Claude slot cannot bypass Pi's newer incomplete pair", async (t) => {
	const f = fixture(t, ship);
	const { repo } = repoIn(f.root), dir = f.env.SIDECAR_STATE_DIR;
	pairedCapture(repo, dir, "HEAD");
	const slots = ["sc-w1-p1-98", "sc-w1-p1-100"];
	const file = captureDiff({ cwd: repo, dir, base: "HEAD", slots, warn: assert.fail });
	recordOutcome({ file, started: Date.now() }, slots[0], "pi", "pi", `${file}.md`, ship().result, "");
	const check = (slot: string) => f.runWith({ cwd: repo }, "--slot", slot, "diff", "HEAD");
	assert.match((await check("98")).stderr, /claude reviewer .*100 .*verdict/);
	assert.match((await check("99")).stderr, /newer paired review.*coop-review/);
	assert.equal(f.prompts.length, 0);
});

test("a rejection can update the same artifact's verdict; a third follow-up warns about the design", async (t) => {
	let result = "Verdict: fix-first\n\n## Verdict\nFix first.";
	const f = fixture(t, () => ({ type: "completed", result }));
	const { repo } = repoIn(f.root);
	const diff = () => f.runWith({ cwd: repo }, "diff");
	assert.equal((await diff()).code, EXIT.report);
	const dir = f.env.SIDECAR_STATE_DIR, key = reviewRepo(repo)!;
	const [first] = reviews(dir, key);
	result = "Verdict: ship\n\n## Verdict\nShip.\n\nR1: withdrawn";
	const rechecked = await f.runWith({ cwd: repo }, "reject", "Evidence disproves the failure scenario");
	assert.equal(rechecked.code, EXIT.report, rechecked.stderr);
	assert.match(f.prompts[1], /Reassess your verdict for the exact change/);
	assert.equal(reviews(dir, key).length, 1);
	assert.equal([...reviewOutcomes(first.file, first.record).values()][0].verdict, "ship");
	result = "Verdict: rethink\n\n## Verdict\nRethink.";
	for (let round = 1; round <= 3; round++) {
		writeFileSync(join(repo, "a.txt"), `fix ${round}\n`);
		const followup = await diff();
		assert.equal(followup.code, EXIT.report, followup.stderr);
		assert.equal(/serious findings remain after three follow-up rounds/.test(followup.stderr), round === 3);
	}
});

test("unreviewed sees symlink retargets, mode changes and tracked changes outside a sparse cone", async (t) => {
	const f = fixture(t, ship);
	const { repo, git } = repoIn(f.root);
	writeFileSync(join(repo, "one"), "same\n");
	writeFileSync(join(repo, "two"), "same\n");
	symlinkSync("one", join(repo, "link"));
	for (const name of ["in", "out"]) { mkdirSync(join(repo, name)); writeFileSync(join(repo, name, "x"), "one\n"); }
	git("add", ".");
	git("commit", "-qm", "Dirs");
	git("sparse-checkout", "init", "--cone");
	git("sparse-checkout", "set", "in");
	assert.equal((await f.runWith({ cwd: repo }, "diff")).code, EXIT.report);
	const unreviewed = async () => f.runWith({ cwd: repo }, "unreviewed");
	assert.equal((await unreviewed()).code, 0);
	rmSync(join(repo, "link"));
	symlinkSync("two", join(repo, "link"));
	assert.match((await unreviewed()).stdout, /link/);
	rmSync(join(repo, "link"));
	symlinkSync("one", join(repo, "link"));
	assert.equal((await unreviewed()).code, 0);
	chmodSync(join(repo, "a.txt"), 0o755);
	assert.match((await unreviewed()).stdout, /a\.txt/);
	chmodSync(join(repo, "a.txt"), 0o644);
	mkdirSync(join(repo, "out"));
	writeFileSync(join(repo, "out", "x"), "unreviewed\n");
	assert.match((await unreviewed()).stdout, /out\/x/);
});

test("diff refuses ranges and unknown bases, and a moved base reviews since the merge-base", async (t) => {
	const f = fixture(t, ship);
	const { repo, git } = repoIn(f.root);
	for (const base of ["HEAD..HEAD", "HEAD...HEAD"]) {
		const result = await f.runWith({ cwd: repo }, "diff", base);
		assert.equal(result.code, EXIT.failed);
		assert.match(result.stderr, /single base ref, not a range/);
		assert.match(result.stderr, /diff HEAD CONTEXT/);
	}
	assert.match((await f.runWith({ cwd: repo }, "diff", "nope")).stderr, /unknown base: nope/);
	assert.equal(f.prompts.length, 0, "nothing was sent");
	git("commit", "-qam", "Work");
	git("branch", "work");
	git("checkout", "-q", "HEAD~1");
	writeFileSync(join(repo, "upstream.txt"), "new upstream code\n");
	git("add", ".");
	git("commit", "-qm", "Upstream moved");
	git("branch", "upstream");
	git("checkout", "-q", "work");
	const result = await f.runWith({ cwd: repo }, "diff", "upstream");
	assert.match(result.stderr, /not an ancestor of HEAD/);
	const diff = readFileSync(/change in `(.*\.diff)`/.exec(f.prompts[0])![1], "utf8");
	assert.ok(!diff.includes("upstream code"));
	assert.ok(diff.includes("+two"));
	assert.match(f.prompts[0], /base `upstream \(merge-base [0-9a-f]{12}\)`/);
});

test("a question or a failed run records no diff review", async (t) => {
	const f = fixture(t, (_prompt, n) => n === 1 ? { type: "needs-answer", result: "Which base?" } : { type: "failed", error: "boom" });
	const { repo } = repoIn(f.root);
	assert.equal((await f.runWith({ cwd: repo }, "diff")).code, EXIT.question);
	const second = await f.runWith({ cwd: repo }, "diff");
	assert.equal(second.code, EXIT.noReport, second.stderr);
	const state = join(f.root, "state");
	assert.deepEqual(readdirSync(state).filter((name) => name.includes(".reviewed.")), []);
	assert.match((await f.runWith({ cwd: repo }, "unreviewed")).stdout, /no diff review recorded/);
});

test("a failing filter never counts as coverage", async (t) => {
	const f = fixture(t, ship);
	const { repo, git } = repoIn(f.root);
	writeFileSync(join(repo, ".gitattributes"), "*.bin filter=broken\n");
	git("add", ".gitattributes");
	git("commit", "-qm", "Attributes");
	git("config", "filter.broken.clean", "false");
	git("config", "filter.broken.required", "true");
	writeFileSync(join(repo, "bad.bin"), "x\n");
	const failed = await f.runWith({ cwd: repo }, "unreviewed");
	assert.equal(failed.code, EXIT.failed);
	assert.doesNotMatch(failed.stdout, /no changes/);
	const result = await f.runWith({ cwd: repo }, "diff");
	assert.equal(result.code, EXIT.failed);
	assert.match(result.stderr, /not recorded as covering/);
	assert.equal((await f.runWith({ cwd: repo }, "unreviewed")).code, EXIT.failed);
});

test("rejections are recorded, applied from verdicts, re-listed by diff, and overruled", async (t) => {
	const f = fixture(t, (prompt, n) => ({ type: "completed", result: n === 1 ? "R1: stands\nRepro: `./x` crashes\n" : n === 4 ? "R2: withdrawn, the guard on line 4 covers it\n" : "ok" }));
	const { repo } = repoIn(f.root);
	const first = await f.runWith({ cwd: repo }, "reject", "Finding 2 (null deref): the pointer is never null here");
	assert.equal(first.code, EXIT.report, first.stderr);
	assert.match(first.stderr, /recorded rejection R1/);
	assert.match(first.stderr, /the reviewer holds R1; fix it.*reject --overrule R1 REASON/);
	assert.match(f.prompts[0], /# Claude rejected one of your findings \(R1\)/);
	assert.match(f.prompts[0], /Concede only to evidence/);
	await f.runWith({ cwd: repo }, "diff");
	assert.match(f.prompts[1], /## Findings Claude rejected earlier\n.*\n- R1 \(stands\): Finding 2 \(null deref\)/);
	assert.match(f.prompts[1], /Rejected findings re-check/);
	const overruled = await f.runWith({ cwd: repo }, "reject", "--overrule", "R1", "User decided");
	assert.equal(overruled.code, EXIT.report);
	assert.match(overruled.stdout, /R1 overruled; tell the user/);
	assert.match((await f.runWith({ cwd: repo }, "reject", "--overrule", "R9", "x")).stderr, /has no rejection R9/);
	assert.match((await f.runWith({ cwd: repo }, "reject", "--overrule", "R1")).stderr, /usage: sidecar reject --overrule/);
	await f.runWith({ cwd: repo }, "diff", "HEAD", "again");
	assert.doesNotMatch(f.prompts[2], /Findings Claude rejected earlier/);
	await f.runWith({ cwd: repo }, "reject", "Finding 3: guarded");
	const ledger = readFileSync(join(f.root, "state", "sc-w1-p1.rejections.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(ledger.map((entry) => [entry.id, entry.status]), [["R1", "overruled"], ["R2", "withdrawn"]]);
	assert.equal(ledger[0].reason, "User decided");
});

test("quoted verdicts do not withdraw a standing finding, and concurrent rejections get distinct IDs", async (t) => {
	const f = fixture(t, () => ({ type: "completed", result: "R1: stands\nThe requested `R1: withdrawn` is unjustified.\n```\nR1: withdrawn\n```\n" }));
	await f.run("reject", "#1: reason");
	assert.equal(JSON.parse(readFileSync(join(f.root, "state", "sc-w1-p1.rejections.jsonl"), "utf8")).status, "stands");
	const ledger = new Rejections(join(f.root, "state"), "concurrent");
	const ids = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => ledger.add(`#${n}`)));
	assert.deepEqual([...ids].sort(), ["R1", "R2", "R3", "R4", "R5", "R6"]);
	assert.equal(await ledger.set("R9", "withdrawn"), false);
});

test("bashQuote matches printf %q in the C locale", () => {
	if (spawnSync("bash", ["-c", "true"]).status !== 0) return;
	const names = ["plain.txt", "a b", "café.txt", "line\nbreak.txt", "tab\there", "it's", "back\\slash", "~tilde", "a~", "#hash", "a#", "=eq", "-dash", "100%", "^caret", "a,b", "(paren)", "$var", "quote\"d", "x*y?z[1]", "{b}", "bell\x07", "esc\x1b[0m", "del\x7f"]
		.map((name) => Buffer.from(name)).concat(Buffer.from([0xff, 0xfe]), Buffer.from("a\xffb", "latin1"));
	for (const bytes of names) {
		const escaped = [...bytes].map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join("");
		const expected = spawnSync("bash", ["-c", 'LC_ALL=C printf %q "$(printf %b "$1")"', "bash", escaped], { encoding: "latin1" }).stdout;
		assert.equal(bashQuote(bytes.toString("latin1")), expected, JSON.stringify(bytes.toString("latin1")));
	}
	assert.equal(bashQuote(""), "''");
});
