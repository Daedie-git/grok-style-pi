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
	local("push", "-qu", "origin", "main");
	local("remote", "set-head", "origin", "main");
	local("checkout", "-qb", "release");
	local("commit", "--allow-empty", "-qm", "Different base, same tree");
	local("push", "-qu", "origin", "release");
	local("checkout", "-qb", "work");
	local("branch", "--set-upstream-to", "origin/release");
	local("config", "push.default", "upstream");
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
	const review = async (base = "origin/release") => {
		const result = await f.runWith({ cwd: repo }, "diff", base);
		assert.equal(result.code, 0, result.stderr);
	};
	const recordDir = () => join(f.env.SIDECAR_STATE_DIR, "reviews", readdirSync(join(f.env.SIDECAR_STATE_DIR, "reviews"))[0]);
	check("git status");
	check("git push", /no review recorded/);
	check("git push --mirror", /ambiguous.*--mirror/);
	check("SIDECAR_REVIEW_SKIP= git push", /non-empty reason/);
	check("SIDECAR_REVIEW_SKIP='  ' git push", /non-empty reason/);
	check("SIDECAR_REVIEW_SKIP='user approved version bump' git push");
	assert.equal(readFileSync(join(recordDir(), "overrides.jsonl"), "utf8").trim().split("\n").length, 2);
	await review();
	check("git push", /reported fix-first/);
	check("SIDECAR_REVIEW_SKIP='user accepts this finding' git push");
	const repoKey = reviewRepo(repo)!;
	const [blocked] = reviews(f.env.SIDECAR_STATE_DIR, repoKey);
	assert.match(readFileSync(join(blocked.file.slice(0, -5), "overrides.jsonl"), "utf8"), /user accepts this finding/);
	verdict = "ship";
	await review();
	check("git push");
	check("git push origin work:release");
	const linked = join(f.root, "linked");
	local("worktree", "add", "--detach", linked, "work");
	check("git push origin work:release", undefined, linked);
	check("git push origin work:main", /stale review/);
	check("git push origin work:untracked", /no unique merge-base/);
	// The fixture simulates a pushed source branch, leaving both proposed target branches unchanged.
	check("git push origin work"); // push.default=upstream also maps a branch-only refspec to release.
	local("push", "-q", "origin", "work:work");
	check("gh pr create", /stale review/);
	check("gh pr create --base release --title 'Change' --body 'Reason'");
	check("glab mr create --target-branch=release");
	check("az repos pr create --source-branch work --target-branch refs/heads/release");
	local("commit", "--allow-empty", "-qm", "Different commit, identical tree");
	check("git push");
	check("az repos pr create --target-branch release", /does not match origin\/work/);
	// Whitespace alone changes the exact tree even when stable patch IDs agree.
	writeFileSync(join(repo, "code.txt"), "  change\n");
	local("commit", "-qam", "Changed exact tree");
	check("git push", /stale review/);

	// The same tree/base had approval, but a newer completed co-op review has a blocker.
	local("reset", "--hard", "origin/work");
	const state = f.env.SIDECAR_STATE_DIR;
	const { file, record } = reviews(state, repoKey)[0];
	const coop = join(recordDir(), "coop.json");
	writeFileSync(coop, JSON.stringify({ ...record, slots: ["p", "c"], created: Date.now() }));
	check("git push"); // An unfinished review does not supersede a completed one.
	const outcome = (slot: string, agent: string, text: string) => new Promise<void>((resolve, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", `import { recordOutcome } from ${JSON.stringify(records)};
			const [file, slot, agent, text] = process.argv.slice(1);
			recordOutcome({ file, started: Date.now() }, slot, slot + "-run", agent, slot + ".md", text, slot + ".rejections.jsonl");`, coop, slot, agent, text], { stdio: "inherit" });
		child.on("error", reject);
		child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`outcome writer exited ${code}`)));
	});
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
});
