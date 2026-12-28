import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fixture } from "../packages/claude-sidecar/tests/runner/fixture.ts";
import { captureDiff } from "../packages/claude-sidecar/src/review.ts";
import { gateCheck } from "../packages/herdr-runner/src/publish-gate.ts";
import { recordOutcome, reviewOutcomes, reviewRepo, reviews } from "../packages/herdr-runner/src/review-record.ts";
import { installToolGuard } from "../src/extension/tool-guard.ts";

const hook = fileURLToPath(new URL("../packages/claude-sidecar/scripts/push-gate", import.meta.url));
const records = new URL("../packages/herdr-runner/src/review-record.ts", import.meta.url).href;

function pushFixture(root: string) {
	const remote = join(root, "remote.git"), repo = join(root, "repo");
	const git = (...args: string[]) => {
		const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	};
	git("init", "-qb", "main", "--bare", remote);
	git("clone", "-q", remote, repo);
	const local = (...args: string[]) => git("-C", repo, ...args);
	local("config", "user.name", "Review fixture");
	local("config", "user.email", "review@example.test");
	writeFileSync(join(repo, "code.txt"), "base\n");
	local("add", ".");
	local("commit", "-qm", "Base");
	local("branch", "release");
	local("push", "-q", "origin", "release");
	writeFileSync(join(repo, "main.txt"), "main\n");
	local("add", ".");
	local("commit", "-qm", "Main advances past release");
	local("push", "-qu", "origin", "main");
	local("remote", "set-head", "origin", "main");
	local("switch", "-q", "-c", "work", "origin/main");
	local("config", "sidecar.reviewGate", "true");
	writeFileSync(join(repo, "code.txt"), "change\n");
	local("commit", "-qam", "Change");
	return { repo, local };
}

test("the Claude hook and Pi Bash tool guard require the same exact approval", { skip: process.platform === "win32" }, async (t) => {
	let verdict = "fix-first";
	const f = fixture(t, () => ({ type: "completed", result: `Verdict: ${verdict}\n\n## Verdict\n${verdict}` }));
	// Keep runner state in its short temp path, but never pass a /tmp repo path to Pi's Bash guard.
	const captures = fileURLToPath(new URL("../captures/", import.meta.url));
	mkdirSync(captures, { recursive: true });
	const repoRoot = mkdtempSync(join(captures, "rg-"));
	t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
	const { repo, local } = pushFixture(repoRoot);
	let piGuard!: (event: { toolName: "bash"; input: { command: string } }, context: { cwd: string }) => { block: boolean; reason: string } | undefined;
	const old = process.env.SIDECAR_STATE_DIR;
	process.env.SIDECAR_STATE_DIR = f.env.SIDECAR_STATE_DIR;
	try { installToolGuard({ on(name: string, handler: typeof piGuard) { if (name === "tool_call") piGuard = handler; } } as unknown as ExtensionAPI); }
	finally { if (old === undefined) delete process.env.SIDECAR_STATE_DIR; else process.env.SIDECAR_STATE_DIR = old; }
	const check = (command: string, expected?: RegExp, cwd = repo) => {
		const env = { ...process.env, SIDECAR_STATE_DIR: f.env.SIDECAR_STATE_DIR };
		for (const key of ["HERDR_ENV", "HERDR_PANE_ID", "HC_TERMINAL_ID", "SIDECAR_MUX"]) delete env[key];
		const result = spawnSync(hook, { cwd, env, input: JSON.stringify({ cwd, tool_name: "Bash", tool_input: { command } }), encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		const claude = result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : undefined;
		const pi = piGuard({ toolName: "bash", input: { command } }, { cwd });
		if (expected) {
			assert.equal(claude?.permissionDecision, "deny", command);
			assert.equal(pi?.block, true, command);
			assert.match(claude.permissionDecisionReason, expected);
			assert.equal(claude.permissionDecisionReason, pi.reason);
		} else {
			assert.equal(claude, undefined, command);
			assert.equal(pi, undefined, command);
		}
	};
	const review = async (base = "origin/main") => {
		const result = await f.runWith({ cwd: repo }, "diff", base);
		assert.equal(result.code, 0, result.stderr);
	};
	const recordDir = () => join(f.env.SIDECAR_STATE_DIR, "reviews", readdirSync(join(f.env.SIDECAR_STATE_DIR, "reviews"))[0]);
	check("git status");
	check("SIDECAR_REVIEW_SKIP= git push", undefined, f.root);
	local("config", "sidecar.reviewGate", "false");
	check("SIDECAR_REVIEW_SKIP= git push -u origin work");
	check('SIDECAR_REVIEW_SKIP="$WHY" git push -u origin work');
	check('eval "$COMMAND"');
	check("timeout 60 git push -u origin work");
	check("git push --mirror");
	check("git push origin evil:main");
	local("config", "sidecar.reviewGate", "true");
	const first = "git push -u origin work";
	const base = local("rev-parse", "origin/main");
	check(first, new RegExp(`no review recorded.*base ${base} from refs/remotes/origin/HEAD`));
	for (const command of [`timeout 60 ${first}`, `env -S "${first}"`, `env -S 'git' push`, `env -u GIT_DIR ${first}`, `sudo -E ${first}`, `bash -lc 'sh -c "${first}"'`, 'git pu""sh',
	]) check(command, /no review recorded/);
	check(`git -C "${repo}" push`, /no review recorded/, f.root);
	check(`cd "${repo}" && timeout 60 git push`, /no review recorded/, f.root);
	check('git -C "$UNKNOWN" push', /publication directory is not literal/);
	check('git -C "$UNKNOWN" push', undefined, f.root);
	for (const command of ['xargs -n1 git -C sub push origin < branches', 'xargs glab mr create']) check(command, /xargs supplies publication arguments/);
	check('eval "git push"', /dynamic command/);
	for (const command of ['"$PWD/scripts/test.sh" --fast', 'bash -c "echo $HOME"', '$(npm bin)/tsc --noEmit', 'npm test 2>&1 | "$PAGER"',
		'eval "$COMMAND"', 'git stash push', 'bash -c "git stash push -m $MSG"', 'git status; echo push',
		'git commit --amend -m "Fix the push gate"', 'grep -rn "git push" src', 'git log --oneline --grep=push', 'rg "gh pr create" README.md',
	]) check(command);
	check("git push --mirror", /--mirror is refused/);
	check("SIDECAR_REVIEW_SKIP=authorized git push --mirror", /--mirror is refused/);
	check("SIDECAR_REVIEW_SKIP= git push", /non-empty reason/);
	check("SIDECAR_REVIEW_SKIP='  ' git push", /non-empty reason/);
	check(`SIDECAR_REVIEW_SKIP='user approved version bump' ${first}`);
	assert.equal(readFileSync(join(recordDir(), "overrides.jsonl"), "utf8").trim().split("\n").length, 2);
	await review();
	check(first, new RegExp(`reported fix-first.*base ${base}`));
	check(`SIDECAR_REVIEW_SKIP='user accepts this finding; proceed' ${first}`);
	const repoKey = reviewRepo(repo)!;
	const [blocked] = reviews(f.env.SIDECAR_STATE_DIR, repoKey);
	assert.match(readFileSync(join(blocked.file.slice(0, -5), "overrides.jsonl"), "utf8"), /user accepts this finding/);
	verdict = "ship";
	await review();
	check(first);
	check(`timeout 60 bash -c '${first}'`);
	local("branch", "evil", "origin/release");
	check("git push --follow-tags origin +HEAD:release");
	check("git -c color.ui=never push origin HEAD:main");
	check("git push origin refs/heads/work:release");
	for (const option of ["-o ci.skip", "--push-option ci.skip", "--push-option=ci.skip"]) check(`git push ${option} origin HEAD:main`);
	check("git push -o", /requires a literal push-option value/);
	const proposals = ["gh pr create", "gh pr create --head work --base main --title '--head evil'", "glab mr create --source-branch=work", "az repos pr create --source-branch refs/heads/work"];
	for (const command of proposals) check(command, /push the reviewed HEAD first/);
	for (const command of ["git push origin evil:main", "git push origin evil", "git push origin :main", "git push origin work evil", "git push origin >log evil", "git push origin 2>&1 evil"]) check(command, /refspec.*refused|not a single HEAD refspec/);
	for (const command of ["gh pr create --head evil --base main", "gh pr create -Hevil", "glab mr create --source-branch=evil", "az repos pr create -s evil"]) check(command, /source evil is not the current branch/);
	for (const flag of ["--all", "--branches", "--tags", "--delete", "-d"]) check(`git push ${flag} origin work`, /option.*is refused/);
	for (const command of ["git --git-dir=.git push", "git --work-tree . push", "GIT_DIR=.git git push", "GIT_WORK_TREE=. git push"]) check(command, /changes Git invocation|overrides the Git repository/);
	check(`git -C "${repo}" push origin evil:main`, /not a single HEAD refspec/, f.root);
	check(`cd "${repo}" && git push origin HEAD:main`, undefined, f.root);
	local("config", "remote.origin.push", "evil:main");
	check("git push", /configured push refspecs/);
	check("git push origin HEAD:main");
	local("config", "--unset", "remote.origin.push");
	const linked = join(repoRoot, "linked");
	local("worktree", "add", "-b", "linked-work", linked, "work");
	check("git push origin HEAD:work", undefined, linked);
	// The first push changes the upstream to origin/work, not the integration base.
	local("push", "-qu", "origin", "work");
	check("git push");
	for (const command of proposals) check(command);
	local("branch", "--unset-upstream");
	check("gh pr create --base main --title 'Change' --body 'Reason'");
	local("branch", "--set-upstream-to=origin/work");
	check("glab mr create --target-branch=main");
	check("az repos pr create --source-branch work --target-branch refs/heads/main");
	check("gh pr create --base release"); // The target does not select the integration base.
	local("config", "branch.work.sidecarReviewBase", "origin/release");
	check("git push", /stale review.*origin\/release/);
	await review("origin/release");
	check("git push");
	local("config", "--unset", "branch.work.sidecarReviewBase");
	local("commit", "--allow-empty", "-qm", "Different commit, identical tree");
	check("git push");
	writeFileSync(join(repo, "untracked.txt"), "untracked\n");
	check("git push");
	rmSync(join(repo, "untracked.txt"));
	writeFileSync(join(repo, "code.txt"), "  change\n");
	check("git push");
	local("add", "code.txt");
	check("git push");
	local("commit", "-qm", "Changed exact tree");
	check("git push", /stale review/);
	await review();
	check("git push");
	for (const command of proposals) check(command, /push the reviewed HEAD first/);
	local("push", "-q");
	for (const command of proposals) check(command);

	// A blocking outcome in a newer co-op review counts even before the other reviewer finishes.
	local("reset", "--hard", "origin/work");
	const state = f.env.SIDECAR_STATE_DIR;
	const { file, record } = reviews(state, repoKey)[0];
	const coop = join(recordDir(), "coop.json");
	writeFileSync(coop, JSON.stringify({ ...record, slots: ["p", "c"], created: Date.now() }));
	check("git push"); // An unfinished review with no blockers does not supersede a completed one.
	const outcome = (slot: string, agent: string, text: string) => new Promise<void>((resolve, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", `import { recordOutcome } from ${JSON.stringify(records)};
			const [file, slot, agent, text] = process.argv.slice(1);
			recordOutcome({ file, started: Date.now() }, slot, slot + "-run", agent, slot + ".md", text, slot + ".rejections.jsonl");`, coop, slot, agent, text], { stdio: "inherit" });
		child.on("error", reject);
		child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`outcome writer exited ${code}`)));
	});
	await outcome("p", "pi", "Verdict: rethink");
	check("git push", /p reported rethink/);
	await outcome("p", "pi", "Missing verdict line");
	check("git push", /p reported no valid Verdict line/);
	await Promise.all([outcome("p", "pi", "Verdict: fix-first"), outcome("c", "claude", "Verdict: ship")]);
	assert.equal(reviewOutcomes(coop, { ...record, slots: ["p", "c"] }).size, 2);
	assert.equal(reviewOutcomes(file, record).size, 1);
	check("git push", /p reported fix-first/);
	verdict = "ship";
	await review();
	check("git push");
	verdict = "SHIP";
	await review();
	check("git push", /no valid Verdict line/);

	// A review of only the top commit on a stacked branch cannot publish to main.
	local("switch", "-q", "-c", "feat1", "origin/main");
	writeFileSync(join(repo, "code.txt"), "unreviewed lower commit\n");
	local("commit", "-qam", "Lower commit");
	local("push", "-qu", "origin", "feat1");
	local("switch", "-q", "-c", "feat2", "origin/feat1");
	writeFileSync(join(repo, "code.txt"), "unreviewed lower commit\nreviewed upper commit\n");
	local("commit", "-qam", "Upper commit");
	verdict = "ship";
	await review("origin/feat1");
	const main = new RegExp(`stale review.*base ${base} from refs/remotes/origin/HEAD`);
	check("git push origin feat2:main", main);
	check("git push origin HEAD:main", main);
	local("push", "-q", "origin", "feat2"); // Seed the remote so the PR tests review coverage, not source freshness.
	check("gh pr create --base main", main);
	await review();
	check("git push origin feat2:main");
	check("gh pr create --base main");
	local("config", "branch.feat2.sidecarReviewBase", "feat2");
	await review("HEAD");
	check("git push origin feat2", /set branch\.feat2\.sidecarReviewBase/);

	// Advancing main must not tie coverage to the old feature tip after either update strategy.
	local("switch", "-q", "-c", "merged", "origin/work");
	local("push", "-qu", "origin", "merged");
	local("switch", "-q", "main");
	check("git push", /set branch\.main\.sidecarReviewBase/); // HEAD equals the integration tip.
	writeFileSync(join(repo, "main.txt"), "main advanced\n");
	local("add", "main.txt");
	local("commit", "-qm", "Advance main");
	local("push", "-q", "origin", "main");
	local("switch", "-q", "work");
	local("rebase", "-q", "origin/main");
	check("git push --force-with-lease", /no valid Verdict line/); // The rebase kept the change, so its newest outcome still counts.
	await review();
	check("git push --force-with-lease");
	local("push", "-q", "--force-with-lease");
	local("switch", "-q", "merged");
	local("merge", "-q", "--no-edit", "origin/main");
	await review();
	check("git push");
	local("push", "-q");
});

test("a verdict survives a rebase only while the new base leaves every changed file alone", { skip: process.platform === "win32" }, async (t) => {
	let verdict = "ship";
	const f = fixture(t, () => ({ type: "completed", result: `Verdict: ${verdict}\n\n## Verdict\n${verdict}` }));
	const captures = fileURLToPath(new URL("../captures/", import.meta.url));
	mkdirSync(captures, { recursive: true });
	const root = mkdtempSync(join(captures, "rb-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const { repo, local } = pushFixture(root);
	const env: NodeJS.ProcessEnv = { ...process.env, SIDECAR_STATE_DIR: f.env.SIDECAR_STATE_DIR };
	for (const key of ["HERDR_ENV", "HERDR_PANE_ID", "HC_TERMINAL_ID", "SIDECAR_MUX"]) delete env[key];
	const denial = () => {
		const result = spawnSync(hook, { cwd: repo, env, input: JSON.stringify({ cwd: repo, tool_name: "Bash", tool_input: { command: "git push -u origin work" } }), encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason as string : undefined;
	};
	const review = async () => {
		const result = await f.runWith({ cwd: repo }, "diff", "origin/main");
		assert.equal(result.code, 0, result.stderr);
	};
	const advanceMain = (file: string, text: string) => {
		local("switch", "-q", "main");
		writeFileSync(join(repo, file), text);
		local("add", ".");
		local("commit", "-qm", `Main changes ${file}`);
		local("push", "-q", "origin", "main");
		local("switch", "-q", "work");
	};
	const lines = (first: string, last: string) => [first, ...Array.from({ length: 12 }, (_, i) => `line ${i}`), last, ""].join("\n");
	advanceMain("shared.txt", lines("first", "last"));
	local("rebase", "-q", "origin/main");
	writeFileSync(join(repo, "shared.txt"), lines("work", "last"));
	local("commit", "-qam", "Work edits the shared file");
	await review();
	assert.equal(denial(), undefined);

	advanceMain("unrelated.txt", "main\n");
	local("rebase", "-q", "origin/main");
	assert.equal(denial(), undefined, "a rebase over unrelated files keeps the verdict");
	advanceMain("unrelated.txt", "main again\n");
	local("merge", "-q", "--no-edit", "origin/main");
	assert.equal(denial(), undefined, "so does a merge");
	verdict = "fix-first";
	await review();
	assert.match(denial() ?? "", /reported fix-first/, "a newer blocking verdict on the same change wins");
	advanceMain("unrelated.txt", "main once more\n");
	local("merge", "-q", "--no-edit", "origin/main");
	assert.match(denial() ?? "", /reported fix-first/, "and a merge does not shed it");
	verdict = "ship";
	await review();
	assert.equal(denial(), undefined);

	advanceMain("shared.txt", lines("first", "main"));
	local("merge", "-q", "--no-edit", "origin/main");
	assert.match(denial() ?? "", /stale review/, "a clean merge inside a changed file needs a fresh verdict");
});

test("a carried verdict needs the same old modes, ignores path order, and yields to a later answer on an older capture", { skip: process.platform === "win32" }, (t) => {
	const captures = fileURLToPath(new URL("../captures/", import.meta.url));
	mkdirSync(captures, { recursive: true });
	const root = mkdtempSync(join(captures, "rc-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const start = (name: string) => {
		const cwd = join(root, name), dir = join(root, `${name}-state`);
		mkdirSync(cwd);
		const git = (...args: string[]) => { const run = spawnSync("git", args, { cwd, encoding: "utf8" }); assert.equal(run.status, 0, run.stderr); };
		const commit = (file: string, text: string) => { writeFileSync(join(cwd, file), text); git("add", "."); git("commit", "-qm", file); };
		git("init", "-qb", "main");
		for (const [key, value] of [["user.name", "T"], ["user.email", "t@example.test"], ["sidecar.reviewGate", "true"], ["branch.work.sidecarReviewBase", "main"], ["branch.old.sidecarReviewBase", "main"]]) git("config", key, value);
		commit("f", "base\n");
		git("switch", "-qc", "work");
		commit("f", "changed\n");
		commit("z", "added\n");
		return {
			git, commit,
			capture: (...slots: string[]) => captureDiff({ cwd, dir, base: "main", slots, warn() {} }),
			vote: (file: string, slot: string, verdict: string, started = Date.now()) => recordOutcome({ file, started }, slot, `${slot}-${verdict}-${started}`, "pi", "report", `Verdict: ${verdict}\n`, ""),
			gate: () => gateCheck("git push", { cwd, dir }),
			advance(change: () => void) { git("switch", "-q", "main"); change(); git("switch", "-q", "work"); git("rebase", "-q", "main"); },
		};
	};

	const mode = start("mode");
	mode.vote(mode.capture("p"), "p", "ship");
	mode.advance(() => { mode.git("update-index", "--chmod=+x", "f"); mode.git("commit", "-qm", "Executable"); mode.git("reset", "-q", "--hard"); });
	mode.git("update-index", "--chmod=-x", "f");
	mode.git("commit", "-qm", "Drop the new mode");
	mode.git("reset", "-q", "--hard");
	assert.match(mode.gate() ?? "", /stale review/, "the branch now also reverts a mode the reviewer never saw");

	const order = start("order");
	order.vote(order.capture("p"), "p", "ship");
	order.advance(() => order.commit("u", "1\n"));
	assert.equal(order.gate(), undefined);
	writeFileSync(join(root, "order-file"), "z\n");
	order.git("config", "diff.orderFile", join(root, "order-file"));
	order.vote(order.capture("p"), "p", "fix-first");
	order.advance(() => order.commit("u", "2\n"));
	order.git("config", "--unset", "diff.orderFile");
	assert.match(order.gate() ?? "", /reported fix-first/, "Git's display order does not hide a newer blocker");
	order.git("config", "diff.orderFile", join(root, "missing"));
	assert.match(order.gate() ?? "", /reported fix-first/, "nor does an order file Git cannot read");

	const answer = start("answer");
	const coop = answer.capture("p", "c");
	answer.vote(coop, "p", "ship");
	answer.git("branch", "old");
	answer.advance(() => answer.commit("u", "1\n"));
	answer.vote(answer.capture("independent"), "independent", "ship");
	assert.equal(answer.gate(), undefined, "an unfinished review without a blocker stays out of the way");
	answer.vote(coop, "c", "fix-first");
	assert.match(answer.gate() ?? "", /c reported fix-first/, "on the approved base");
	answer.git("switch", "-q", "old");
	assert.match(answer.gate() ?? "", /c reported fix-first/, "and on its own");

	const again = start("again");
	const older = again.capture("p");
	const newer = again.capture("p", "c"), at = Date.now();
	again.vote(newer, "p", "ship", at + 5);
	again.vote(newer, "c", "ship", at + 5);
	again.vote(older, "p", "fix-first", at + 10);
	assert.match(again.gate() ?? "", /p reported fix-first/);
	again.vote(newer, "p", "ship", at + 20);
	assert.match(again.gate() ?? "", /p reported fix-first/, "one approval still predates the blocker");
	again.vote(newer, "c", "ship", at + 20);
	assert.equal(again.gate(), undefined, "fresh approvals on the newest capture need no further capture");
});
