import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fixture } from "../packages/claude-sidecar/tests/runner/fixture.ts";
import { reviewOutcomes, reviewRepo, reviews } from "../packages/herdr-runner/src/review-record.ts";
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
	local("commit", "--allow-empty", "-qm", "Main advances past release");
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
	const { repo, local } = pushFixture(f.root);
	let piGuard!: (event: { toolName: "bash"; input: { command: string } }, context: { cwd: string }) => { block: boolean; reason: string } | undefined;
	const old = process.env.SIDECAR_STATE_DIR;
	process.env.SIDECAR_STATE_DIR = f.env.SIDECAR_STATE_DIR;
	try { installToolGuard({ on(_name: string, handler: typeof piGuard) { piGuard = handler; } } as unknown as ExtensionAPI); }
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
	local("config", "sidecar.reviewGate", "true");
	const first = "git push -u origin work";
	const base = local("rev-parse", "origin/main");
	check(first, new RegExp(`no review recorded.*base ${base} from refs/remotes/origin/main`));
	for (const command of [
		`timeout --signal TERM -k 2s 60s ${first}`, `nice -n 8 ionice -c2 -n 4 ${first}`, `nohup ${first}`,
		`exec -a argv0 ${first}`, `stdbuf -o L --error=L ${first}`, `time ${first}`, `bash -lc 'sh -c "${first}"'`,
	]) check(command, /no review recorded/);
	for (const command of ['"$PWD/scripts/test.sh" --fast', 'bash -c "echo $HOME"', '$(npm bin)/tsc --noEmit', 'npm test 2>&1 | "$PAGER"', 'eval "$COMMAND"']) check(command);
	for (const command of ['eval "$COMMAND push"', '"$COMMAND" push', 'sh -c "$COMMAND pr create"', 'timeout 5 "$COMMAND" mr create',
		`env -C . ${first}`, `env --chdir=. ${first}`, 'xargs -I{} git push origin {} < branches', 'xargs glab mr create',
	]) check(command, /ambiguous publish target/);
	for (const command of [`env -i -0 -u GIT_DIR ${first}`, `env --unset=GIT_DIR ${first}`, `sudo -H -u bot ${first}`, `sudo --group staff ${first}`]) check(command, /no review recorded/);
	check("git push --mirror", /ambiguous.*--mirror/);
	check("SIDECAR_REVIEW_SKIP= git push", /non-empty reason/);
	check("SIDECAR_REVIEW_SKIP='  ' git push", /non-empty reason/);
	check(`SIDECAR_REVIEW_SKIP='user approved version bump' ${first}`);
	assert.equal(readFileSync(join(recordDir(), "overrides.jsonl"), "utf8").trim().split("\n").length, 2);
	await review();
	check(first, new RegExp(`reported fix-first.*base ${base}`));
	check(`SIDECAR_REVIEW_SKIP='user accepts this finding' ${first}`);
	const repoKey = reviewRepo(repo)!;
	const [blocked] = reviews(f.env.SIDECAR_STATE_DIR, repoKey);
	assert.match(readFileSync(join(blocked.file.slice(0, -5), "overrides.jsonl"), "utf8"), /user accepts this finding/);
	verdict = "ship";
	await review();
	check(first);
	check(`timeout 60 bash -c '${first}'`);
	const linked = join(f.root, "linked");
	local("worktree", "add", "--detach", linked, "work");
	check("git push origin work:work", undefined, linked);
	// The first push changes the upstream to origin/work, not the integration base.
	local("push", "-qu", "origin", "work");
	check("git push");
	check("gh pr create");
	check("gh pr create --base main --title 'Change' --body 'Reason'");
	check("glab mr create --target-branch=main");
	check("az repos pr create --source-branch work --target-branch refs/heads/main");
	check("gh pr create --base release", /stale review.*refs\/remotes\/origin\/release/);
	local("remote", "set-head", "origin", "--delete");
	check("git push", /unknown integration branch/);
	local("config", "branch.work.sidecarReviewBase", "origin/release");
	check("git push", /stale review.*origin\/release/);
	await review("origin/release");
	check("git push");
	check("gh pr create --base release");
	check("git push origin work:release");
	local("config", "--unset", "branch.work.sidecarReviewBase");
	local("branch", "--set-upstream-to=origin/release");
	check("git push origin work");
	check("gh pr create --base main");
	local("branch", "--set-upstream-to=origin/work");
	local("remote", "set-head", "origin", "main");
	local("commit", "--allow-empty", "-qm", "Different commit, identical tree");
	check("git push");
	check("az repos pr create --target-branch main", /does not match origin\/work/);
	// Whitespace alone changes the exact tree even when stable patch IDs agree.
	writeFileSync(join(repo, "code.txt"), "  change\n");
	local("commit", "-qam", "Changed exact tree");
	check("git push", /stale review/);
	await review();
	check("git push");
	local("push", "-q");
	check("gh pr create --base main");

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
	const main = new RegExp(`stale review.*base ${base} from refs/remotes/origin/main`);
	check("git push origin feat2:main", main);
	check("git push origin HEAD:main", main);
	check("git push origin feat2"); // New same-name branch: no destination tracking ref yet.
	local("config", "branch.feat2.sidecarReviewBase", "HEAD");
	await review("HEAD");
	check("git push origin feat2", /does not cover landing base/);
	local("config", "--unset", "branch.feat2.sidecarReviewBase");
	local("push", "-q", "origin", "feat2");
	check("gh pr create --base main", main);
	check("gh pr create --base feat1");
	check("gh pr create", new RegExp(`does not cover landing base ${base}`));
	await review();
	check("git push origin feat2:main");
	check("gh pr create --base main");

	// A configured self-base and an empty ship review cannot cover a push or PR.
	const tip = local("rev-parse", "origin/feat2");
	local("config", "branch.feat2.sidecarReviewBase", "feat2");
	check("gh pr create", new RegExp(`does not cover landing base ${base}`));
	writeFileSync(join(repo, "code.txt"), "another unreviewed fix\n");
	local("commit", "-qam", "Unreviewed fix");
	await review("HEAD");
	check("git push origin feat2", new RegExp(`does not cover landing base ${tip}`));
});
