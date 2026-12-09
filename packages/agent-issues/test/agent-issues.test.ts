import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, win32 } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stateDirectory } from "../src/record.ts";

const bin = fileURLToPath(new URL("../agent-issue.mjs", import.meta.url));
const month = `${new Date().toISOString().slice(0, 7)}.jsonl`;

function fixture(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "agent-issues-"));
	writeFileSync(join(root, "package.json"), '{"type":"commonjs"}');
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const env: NodeJS.ProcessEnv = { ...process.env, XDG_STATE_HOME: root, LOCALAPPDATA: root, AGENT_ISSUES_TEST_STATE_HOME: root };
	return {
		root, env, dir: join(root, "agent-issues"),
		run: (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env, timeout: 5000 }),
	};
}

function fakeCli(path: string, program: string) {
	writeFileSync(path, `#!${process.execPath}\n${program}`, { mode: 0o700 });
}

test("the CLI appends one line per issue and lists, filters and counts them", t => {
	const f = fixture(t);
	Object.assign(f.env, { AGENT_NAME: "codex", AGENT_MODEL: "a-model", AGENT_SESSION_ID: "a-session", SIDECAR_SLOT: "13", SIDECAR_ROLE: "implementer" });
	const add = f.run("add", "--category", "missing-file", "--summary", "The build config is missing", "--details", "Expected tools/build.json");
	assert.equal(add.status, 0, add.stderr);
	const second = f.run("add", "--category", "other", "--summary", "Second issue");
	assert.equal(second.status, 0, second.stderr);
	assert.deepEqual(readdirSync(f.dir), [month]);
	const [first, next, end] = readFileSync(join(f.dir, month), "utf8").split("\n");
	assert.equal(end, "");
	const issue = JSON.parse(first);
	assert.equal(issue.id, add.stdout.trim());
	assert.equal(JSON.parse(next).id, second.stdout.trim());
	assert.equal(issue.source, "agent");
	assert.equal(issue.cwd, process.cwd());
	assert.ok(issue.repoRoot, "running inside the repository records its root");
	assert.ok(issue.host);
	assert.ok(Number.isFinite(Date.parse(issue.time)));
	assert.deepEqual([issue.agent, issue.model, issue.session, issue.sidecarSlot, issue.sidecarRole], ["codex", "a-model", "a-session", "13", "implementer"]);
	assert.equal(f.run("list", "--category", "missing-file", "--since", "2000-01-01").stdout.trim(), first);
	assert.equal(f.run("list", "--since", "2999-01-01").stdout, "");
	const stats = JSON.parse(f.run("stats").stdout);
	assert.equal(stats.total, 2);
	assert.equal(stats.byCategory["missing-file"], 1);
	assert.equal(stats.byCategory.credential, 0);
	assert.equal(f.run("list", "--since", "invalid").status, 1);
});

test("redacts headers, assignments, URL credentials and long tokens before applying bounds", t => {
	const f = fixture(t);
	const raw = 'Bearer bare-value\nAuthorization: Basic header-value\n{"authorization":"Digest private-value"}\naccess_token=auth-value\nsecret = "quoted value"\npassword:p4ss\nOPENAI_API_KEY=short-key\nhttps://al:my-pass@example.org/a?token=url-token&ok=1\n0123456789abcdef0123456789abcdef\nZXhhbXBsZS10b2tlbi13aXRoLXBsdXMvMTI=\n' + "word ".repeat(500);
	const added = f.run("add", "--category", "credential", "--summary", `${"word ".repeat(38)}api_key=summary-key`, "--details", raw);
	assert.equal(added.status, 0, added.stderr);
	const contents = readFileSync(join(f.dir, month), "utf8");
	for (const secret of ["bare-value", "header-value", "private-value", "auth-value", "quoted value", "p4ss", "short-key", "al:my-pass", "url-token", "0123456789abcdef", "ZXhhbXBsZS", "summary-key"]) {
		assert.ok(!contents.includes(secret), `${secret} must not be stored`);
	}
	const { summary, details } = JSON.parse(contents);
	assert.equal(summary.length, 200);
	assert.equal(details.length, 2000);
	assert.match(details, /https:\/\/\[redacted\]@example.org\/a\?token=\[redacted\]&ok=1/);
});

test("redacts prefixed keys, cookies, signatures and obfuscated passwords but preserves paths and SHAs", t => {
	const f = fixture(t);
	const paths = ["/home/aim/.herdr/worktrees/grok-style-pi/agent-issues/config/agent.json", "packages/herdr-runner/src/child-session-handlers.ts", "C:\\work\\project\\packages\\subagent-engine\\worker.ts"];
	const shas = ["commit 458b9ae4f1c2d3e4a5b6c7d8e9f0a1b2c3d4e5f6", `sha ${"ab01".repeat(16)}`];
	const secrets = ["short-access", "short-client", "short-db", "mysql-short", "pg-short", "passwd-short", "pwd-short", "cookie-short", "cookie-csrf", "set-cookie-short", "abc%2Bdef%2Fghi%3D", "aws-short", "gcp-short", "control-short", "ansi-short", "credential-short", "private-key-short"];
	const details = [
		'{"accessToken":"short-access","clientSecret":"short-client","dbPassword":"short-db"}',
		"MYSQL_PWD=mysql-short PGPASSWORD=pg-short passwd=passwd-short pwd=pwd-short",
		"Cookie: session=cookie-short; csrftoken=cookie-csrf",
		"Set-Cookie: id=set-cookie-short; HttpOnly",
		"https://host/file?sv=2020&sig=abc%2Bdef%2Fghi%3D&X-Amz-Signature=aws-short&X-Goog-Signature=gcp-short&se=1",
		"pass\u0001word=control-short \x1b[33mPASSWORD\x1b[0m=ansi-short",
		"credential=credential-short private_key='private-key-short'", ...paths, ...shas,
	].join("\n");
	Object.assign(f.env, { AGENT_NAME: "credential=agent-short", AGENT_MODEL: "api_key=synthetic-model-s3cret", AGENT_SESSION_ID: "clientSecret=session-short", SIDECAR_SLOT: "password=slot-short", SIDECAR_ROLE: `accessToken=role-short ${"role ".repeat(60)}` });
	const added = f.run("add", "--category", "credential", "--summary", "Cookie: sid=abc123; session=short-private", "--details", details);
	assert.equal(added.status, 0, added.stderr);
	const contents = readFileSync(join(f.dir, month), "utf8");
	for (const secret of [...secrets, "abc123", "short-private", "agent-short", "synthetic-model-s3cret", "session-short", "slot-short", "role-short"]) assert.ok(!contents.includes(secret), secret);
	const issue = JSON.parse(contents);
	for (const text of [...paths, ...shas]) assert.ok(issue.details.includes(text), text);
	assert.equal(issue.summary, "Cookie: [redacted]");
	assert.equal(issue.model, "api_key=[redacted]");
	assert.equal(issue.sidecarRole.length, 200);
	assert.equal(f.run("list").stdout, contents);
});

test("redacts known credential shapes and bare hex without hiding ordinary paths or Git IDs", t => {
	const f = fixture(t);
	const hex40 = "0123456789abcdef0123456789abcdef01234567", hex64 = "9f".repeat(32);
	const secrets = [
		"eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiYXVkIjoiaHR0cHM6Ly9hcGkub3BlbmFpLmNvbSJ9.NHVaYe26MbtOYhSKkoKYdFVomg4i8ZJd8_-RU8VNbftc4TSMb4bXP3l3YlNWACwyXPGffz5aXHc6lty1Y2t4SWRqGteragsVdZufDn5BlnJl9pdR_kdVFUsra2rWKEofkZeIC4yWytE58sMIihvo9H1ScmmVwBcQP6XETqYd0aSHp1gOa9RdUPDvoXQ5oqygTqVtxaDr6wUFKrKItgBMzWIdNZ6y7O9E0DhEPTbE9rfBo6KTFsHAZnMg4k68CDp2woYIaXbmYTWcvbzIuHO7_37GT79XdIwkm95QJ7hYC9RiwrV7mesbY4PAahERJawntho0my942XheVLmGwLMBkQ",
		"AKIAIOSFODNN7EXAMPLE",
		...["ghp_", "gho_", "ghs_", "github_pat_", "glpat-", "sk-", "xoxb-", "xoxa-", "xoxp-", "xoxs-", "AIza", "npm_"].map(prefix => `${prefix}syntheticKey123`),
		"-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic-private-content\n-----END OPENSSH PRIVATE KEY-----",
		"sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD.extra",
		hex40, hex64,
	];
	const preserved = [
		`commit ${hex40}`, `sha: ${hex64}`, `HEAD ${hex40}`, `rev=${hex64}`, `@${hex40}`, `${hex40}..${hex64}`,
		"/home/u/git/c++-tools/build/output/missing.json", "PWD=/home/aim/git/grok-style-pi missing config.json",
		'PWD="/home/u/git/c++-tools/build/h9Ac67dRzVq2Lj0qK=profile with spaces"',
		"Missing src/components/UserProfileCardComponent.tsx",
		"Missing packages/herdr-runner/src/HerdrLifecycleStore.ts",
		"Missing app/src/main/java/com/example/NativeCompactionService.java",
		"wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", // Unknown slash-containing values are not guessed to be secrets.
	];
	const result = f.run("add", "--category", "credential", "--summary", "Redaction regression", "--details", [...secrets, ...preserved].join("\n"));
	assert.equal(result.status, 0, result.stderr);
	const details = JSON.parse(readFileSync(join(f.dir, month), "utf8")).details;
	assert.equal(details, [...secrets.map(() => "[redacted]"), ...preserved].join("\n"));
	assert.equal(JSON.parse(f.run("list").stdout).details, details);
});

test("redacts a token that ends a sentence and a private key without its END line", t => {
	const f = fixture(t);
	const token = "Zq81vT0pXk2mN7rB4sW9yL3cH6jD1fGi3o";
	const details = `The deploy key is ${token}.\nunlabelled ${"0123456789abcdef".repeat(2)}01234567.\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow/IBAAKCAQEA+synthetic\nsecond/line+synthetic`;
	const result = f.run("add", "--category", "credential", "--summary", "Sentence-final token", "--details", details);
	assert.equal(result.status, 0, result.stderr);
	const stored = JSON.parse(readFileSync(join(f.dir, month), "utf8")).details;
	assert.equal(stored, "The deploy key is [redacted].\nunlabelled [redacted].\n[redacted]");
});

test("write failure does not throw in the library and is reported as a CLI error", t => {
	const f = fixture(t);
	writeFileSync(f.dir, "blocking file");
	const entry = new URL("../src/index.ts", import.meta.url).href;
	const library = spawnSync(process.execPath, ["--input-type=module", "-e", `
import { recordIssue } from ${JSON.stringify(entry)};
console.log(recordIssue({ source: 'test', category: 'harness-bug', summary: 'Could not write' }).ok);
`], { encoding: "utf8", env: f.env });
	assert.equal(library.status, 0, library.stderr);
	assert.equal(library.stdout.trim(), "false");
	const added = f.run("add", "--category", "other", "--summary", "write failure");
	assert.equal(added.status, 1);
	assert.match(added.stderr, /Could not write issue/);
});

test("a FIFO at the monthly path never hangs the CLI", { skip: process.platform === "win32" }, t => {
	const f = fixture(t);
	mkdirSync(f.dir);
	const file = join(f.dir, month);
	const fifo = spawnSync("mkfifo", [file], { encoding: "utf8" });
	assert.equal(fifo.status, 0, fifo.stderr);
	const added = f.run("add", "--category", "other", "--summary", "Never write to a FIFO");
	assert.ifError(added.error);
	assert.equal(added.status, 1);
	assert.match(added.stderr, /Could not write issue|not a regular file/);
	// With a reader, open succeeds; fstat must still refuse to write to the pipe.
	const reader = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const connected = f.run("add", "--category", "other", "--summary", "Still not a regular file");
		assert.ifError(connected.error);
		assert.equal(connected.status, 1);
		assert.match(connected.stderr, /not a regular file/);
	} finally { closeSync(reader); }
});

test("CLI subprocesses in the test gate never write to inherited platform state", t => {
	const f = fixture(t);
	f.env.NODE_TEST_CONTEXT = "child-v8";
	delete f.env.AGENT_ISSUES_TEST_STATE_HOME;
	const result = f.run("add", "--category", "harness-bug", "--summary", "Synthetic test-gate failure");
	assert.equal(result.status, 0, result.stderr);
	assert.throws(() => readdirSync(f.dir), { code: "ENOENT" });
});

test("the explicit state override applies without a Node test context", t => {
	const f = fixture(t);
	const ambient = fixture(t);
	delete f.env.NODE_TEST_CONTEXT;
	f.env.XDG_STATE_HOME = f.env.LOCALAPPDATA = ambient.root;
	const result = f.run("add", "--category", "other", "--summary", "Use the explicit test directory");
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(readdirSync(f.dir), [month]);
	assert.throws(() => readdirSync(ambient.dir), { code: "ENOENT" });
});

test("Windows state paths use LOCALAPPDATA rather than XDG_STATE_HOME", () => {
	assert.equal(stateDirectory("win32", { LOCALAPPDATA: "D:\\State", XDG_STATE_HOME: "/wrong" }, "C:\\Users\\A"), "D:\\State\\agent-issues");
	assert.equal(stateDirectory("win32", {}, "C:\\Users\\A"), win32.join("C:\\Users\\A", "AppData", "Local", "agent-issues"));
});

test("collect invokes terminal-free hc for each machine, keeps reachable results, and skips damaged tails", { skip: process.platform === "win32" }, t => {
	const f = fixture(t);
	const remote = fixture(t);
	assert.equal(remote.run("add", "--category", "other", "--summary", "remote only").status, 0);
	const file = join(remote.dir, month);
	const original = JSON.parse(readFileSync(file, "utf8"));
	const dirty = { ...original, host: "token=host-short", cwd: "/checkout/dbPassword=cwd-short", repoRoot: "/checkout/credential=root-short",
		mainCheckoutRoot: "/checkout/private_key=main-short", branch: "accessToken=branch-short", agent: "PGPASSWORD=agent-short", model: `apiKey=model-short ${"word ".repeat(50)}`,
		session: "Cookie: session=session-short", sidecarSlot: "pwd=slot-short", sidecarRole: "clientSecret=role-short", source: "passwd=source-short",
		details: `sig=details-short ${"word ".repeat(550)}` };
	writeFileSync(file, `${JSON.stringify(dirty)}\n${JSON.stringify({ ...original, id: "malicious id", branch: {} })}\n{"incomplete":`);
	const hc = join(f.root, "hc");
	fakeCli(hc, `
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'machine') {
	assert.deepEqual(args, ['machine','ls','--json']);
	console.log(JSON.stringify({ machines: [{ id: 'one', name: 'one' }, { id: 'offline', name: 'offline' }] }));
} else {
	const name = args[2];
	assert.deepEqual(args.slice(0, 8), ['exec', '--on', name, '--timeout', '20', '--', 'node', '-e']);
	if (name === 'offline') process.exit(1);
	const run = spawnSync(process.execPath, args.slice(7), { stdio: 'inherit', env: { ...process.env, XDG_STATE_HOME: ${JSON.stringify(remote.root)} } });
	process.exit(run.status ?? 1);
}
`);
	f.env.HC_BIN_PATH = hc;
	const collected = f.run("collect");
	assert.equal(collected.status, 1);
	assert.match(collected.stdout, /1 records from 1 machine/);
	assert.match(collected.stderr, /offline: hc exited with 1/);
	assert.equal(f.run("list").stdout, "");
	assert.equal(JSON.parse(f.run("list", "--all-machines").stdout).summary, "remote only");
	const cache = readFileSync(join(f.dir, "machines", "machine-one", month), "utf8");
	assert.doesNotMatch(cache, /-short|malicious id|incomplete/);
	const saved = JSON.parse(cache);
	assert.equal(saved.source, "passwd=[redacted]");
	assert.equal(saved.model.length, 200);
	assert.equal(saved.details.length, 2000);
});

for (const layout of ["linked worktree", "linked worktree with its own board", "removed linked worktree", "submodule", "separate Git directory", "worktree of a bare repo"]) test(`promote resolves the right checkout for a ${layout} and creates only after --yes`, { skip: process.platform === "win32" }, t => {
	const f = fixture(t);
	const main = join(f.root, "c++-tools-A9bz6cZqMd4Xn2JL=checkout");
	const linked = join(layout === "removed linked worktree" ? main : f.root, "linked-worktree");
	mkdirSync(main);
	const git = (cwd: string, ...args: string[]) => {
		const run = spawnSync("git", args, { cwd, encoding: "utf8" });
		assert.equal(run.status, 0, run.stderr);
	};
	const hostRepo = join(f.root, "metadata-host-repo");
	if (layout === "separate Git directory") git(f.root, "init", hostRepo);
	git(main, "init", ...(layout === "separate Git directory" ? ["--separate-git-dir", join(hostRepo, "metadata.git")] : []));
	git(main, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "test");
	let cwd = main, checkout = main;
	if (layout.includes("linked worktree")) {
		git(main, "worktree", "add", "--detach", linked);
		cwd = linked;
	} else if (layout === "submodule") {
		const superproject = join(f.root, "superproject");
		git(f.root, "init", superproject);
		git(superproject, "-c", "protocol.file.allow=always", "submodule", "add", "--", main, "lib");
		cwd = checkout = join(superproject, "lib");
	} else if (layout === "worktree of a bare repo") {
		const bare = join(f.root, "bare.git");
		git(f.root, "clone", "--bare", main, bare);
		git(bare, "worktree", "add", "--detach", linked);
		cwd = checkout = linked;
	}
	const registered = layout === "linked worktree with its own board" ? cwd : checkout;
	const tools = join(f.root, "tools");
	const filed = join(f.root, "filed.json");
	const lookups = join(f.root, "lookups");
	mkdirSync(tools);
	fakeCli(join(tools, "herdr-issues"), `
const assert = require('node:assert/strict');
const fs = require('node:fs');
assert.deepEqual(process.argv.slice(2, 4), ['request', '--json']);
const request = JSON.parse(process.argv[4]);
if (request.type === 'repo.resolve') {
	fs.appendFileSync(${JSON.stringify(lookups)}, request.path + '\\n');
	const found = request.path === ${JSON.stringify(registered)} ? { state: 'registered', repoId: 'repo-one' }
		: request.path === ${JSON.stringify(hostRepo)} ? { state: 'registered', repoId: 'wrong-board' } : { state: ${JSON.stringify(layout === "removed linked worktree" ? "ambiguous" : "unregistered")} };
	console.log(JSON.stringify({ ok: true, result: found }));
} else {
	assert.equal(request.type, 'issue.create');
	assert.equal(request.repoId, 'repo-one');
	fs.writeFileSync(${JSON.stringify(filed)}, JSON.stringify(request));
	console.log(JSON.stringify({ ok: true, result: { issueId: 'iss-one' } }));
}
`);
	f.env.PATH = `${tools}${delimiter}${f.env.PATH}`;
	const added = spawnSync(process.execPath, [bin, "add", "--category", "tool-failure", "--summary", "A tool failed"], { cwd, encoding: "utf8", env: f.env });
	assert.equal(added.status, 0, added.stderr);
	const row = JSON.parse(readFileSync(join(f.dir, month), "utf8"));
	assert.equal(row.cwd, cwd);
	assert.equal(row.repoRoot, cwd);
	assert.equal(row.mainCheckoutRoot, cwd === checkout ? undefined : checkout);
	if (layout === "removed linked worktree") {
		git(main, "worktree", "remove", linked);
		assert.throws(() => readdirSync(linked), { code: "ENOENT" });
	}
	const id = added.stdout.trim();
	const preview = f.run("promote", id);
	assert.equal(preview.status, 0, preview.stderr);
	assert.equal(JSON.parse(preview.stdout).title, "A tool failed");
	assert.deepEqual(readFileSync(lookups, "utf8").trim().split("\n"), cwd === registered ? [cwd] : [cwd, registered]);
	assert.throws(() => readFileSync(filed), { code: "ENOENT" });
	const confirmed = f.run("promote", id, "--yes");
	assert.equal(confirmed.status, 0, confirmed.stderr);
	assert.match(confirmed.stdout, /Filed iss-one/);
	assert.equal(JSON.parse(readFileSync(filed, "utf8")).idempotencyKey, `agent-issue-${id}`);
	if (layout === "separate Git directory") {
		// Simulate older or stale metadata pointing to a different registered board.
		writeFileSync(join(f.dir, month), `${JSON.stringify({ ...row, mainCheckoutRoot: hostRepo })}\n`);
		writeFileSync(lookups, "");
		const stale = f.run("promote", id);
		assert.equal(stale.status, 0, stale.stderr);
		assert.deepEqual(readFileSync(lookups, "utf8").trim().split("\n"), [cwd]);
	}
});
