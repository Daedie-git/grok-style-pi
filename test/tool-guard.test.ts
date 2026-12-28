import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBashTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installToolGuard, needsTestTimeout, scratchTmpdir, writesToTmp } from "../src/extension/tool-guard.ts";

test("only explicit shell writes warrant advice, not reads, program arguments or cleanup", () => {
	for (const command of [
		"echo hi > /tmp/x.txt",
		"git diff main >/tmp/review.diff",
		"cp build.log /tmp/",
		"mkdir -p /tmp/cloth-forces-review && cd /tmp/cloth-forces-review",
		"TMPDIR=/tmp make",
		"curl -o /tmp/file https://example.com",
		"wget -O /tmp/file https://example.com",
		"sort --output=/tmp/file input",
		"cmake --build build 2>&1 | tee /tmp/build.log",
		"find . -type f -fprint /tmp/results",
		"find . -exec cp '{}' /tmp/ ';'",
		"cp -t /tmp/dest input",
		"git worktree add /tmp/review main",
		"dd if=input of=/tmp/out",
		"env TMP=/tmp TEMP=/tmp tool",
		"cat <<< \"hello\"\ncp build.log /tmp/log",
		"echo '<<EOF'\ncp build.log /tmp/log",
		"echo \"$(mktemp /tmp/report.XXXXXX)\"",
		"cat <<EOF\n$(touch /tmp/example)\nEOF",
		"ls `touch /tmp/x`",
		"diff <(sort a) b > /tmp/d",
		"export TMPDIR=/tmp",
		"cp build.log /t\"\"mp/log",
		"echo hello > /t\\\nmp/log",
	]) assert.ok(writesToTmp(command), command);
	for (const command of [
		"cp /tmp/source captures/out",
		"mv -t captures /tmp/source",
		"cd /tmp && ls",
		"python3 /tmp/tool.py /tmp/input",
		"gcc -O /tmp/source.c -o captures/program",
		"/tmp/bin/program /tmp/input",
		"find /tmp -exec cat '{}' ';'",
		"find /tmp -fprint captures/list",
		"touch -r /tmp/reference captures/out",
		"dd if=/tmp/input of=captures/out",
		"ls -la /tmp",
		"du -sh /tmp/* | sort -h",
		"rm -rf /tmp/old-review",
		"cat /tmp/claude-1000/notes.md",
		"echo done > captures/out.txt",
		"grep -r tmp src/",
		"ls ./tmp/cache",
		"grep 'one|/tmp/claude-1000' README.md",
		"cat <<'EOF'\n/tmp/example is a path\nEOF",
		"echo 'see /tmp/x' && ls",
		"find /tmp/old -delete",
		"grep 'x > /tmp/file' README.md",
		"echo 'example > /tmp/file'",
		"cat <<'EOF'\n$(touch /tmp/example)\nEOF",
		"git commit -m \"stop writing /tmp files\"",
		"cmd 2>&1 | tee captures/log",
		"sort < /tmp/input > captures/out",
	]) assert.equal(writesToTmp(command), false, command);
});

test("test runners need a timeout unless one is given", () => {
	for (const command of ["ctest -j2 -LE gpu", "cd build && ./renderer_tests", "npm test", "just test-gpu", "pytest -x", "timeout 60 npm test && pytest", "echo --timeout; ctest", "cat <<< \"hello\"\nctest", "echo \"$(ctest)\"", "ct\"\"est", "npm te\\\nst"])
		assert.ok(needsTestTimeout(command), command);
	for (const command of ["timeout 600 ctest -j2", "ctest --timeout 300", "cmake --build build", "git log -- tests/", "echo 'ctest'", "cat <<'EOF'\nctest\nEOF"])
		assert.ok(!needsTestTimeout(command), command);
});

test("Bash inherits managed scratch even in an old session, or keeps unconfigured defaults", { skip: process.platform === "win32" }, async () => {
	const dir = mkdtempSync(join(process.cwd(), ".guard-test-"));
	const saved = { tmp: process.env.TMPDIR, cache: process.env.XDG_CACHE_HOME, home: process.env.HOME };
	try {
		process.env.HOME = dir;
		process.env.TMPDIR = "/tmp";
		process.env.XDG_CACHE_HOME = dir;
		const pi = { on() {} } as unknown as ExtensionAPI;
		installToolGuard(pi, { platform: "linux" });
		assert.equal(process.env.TMPDIR, "/tmp");
		assert.equal(scratchTmpdir({ command: "x", cwd: "/", env: { TMPDIR: "/tmp" } }).env.TMPDIR, join(dir, "pi-tmp"));
		assert.equal(scratchTmpdir({ command: "x", cwd: "/", env: {} }).env.TMPDIR, join(dir, "pi-tmp"));
		assert.equal(scratchTmpdir({ command: "x", cwd: "/", env: { TMPDIR: "/data/t" } }).env.TMPDIR, "/data/t");
		const legacy = process.env.TMPDIR = join(dir, "pi-tmp");
		const managed = join(dir, "managed scratch");
		mkdirSync(join(dir, ".config"));
		const file = join(dir, ".config", "agent-tmpdir");
		writeFileSync(file, `${managed}\n`);
		const bash = createBashTool(dir, { spawnHook: scratchTmpdir });
		const result = await bash.execute("scratch", { command: `printf '%s|%s|%s' "$TMPDIR" "$TMP" "$TEMP"` });
		assert.deepEqual(result.content, [{ type: "text", text: [managed, managed, managed].join("|") }]);
		assert.equal(process.env.TMPDIR, legacy);
		for (const invalid of ["relative", "", "/disk\n/second", "/data/../tmp/x"]) {
			writeFileSync(file, invalid);
			assert.throws(() => scratchTmpdir({ command: "x", cwd: "/", env: {} }), /agent-tmpdir/);
		}
	} finally {
		for (const [key, value] of [["TMPDIR", saved.tmp], ["XDG_CACHE_HOME", saved.cache], ["HOME", saved.home]] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test("scratch guidance augments results without blocking writes or interfering with test timeouts", () => {
	const hooks: Record<string, (event: any, ctx: any) => any> = {};
	const pi = { on(name: string, h: typeof hooks[string]) { hooks[name] = h; } } as unknown as ExtensionAPI;
	installToolGuard(pi, { testTimeoutS: 60, platform: "linux" });
	const { tool_call: handler, tool_result: result } = hooks;
	const ctx = { cwd: "/tmp" };
	const content = [{ type: "text", text: "original" }];
	for (const event of [
		{ toolName: "write", input: { path: "notes.md" } },
		{ toolName: "edit", input: { path: "@/tmp/a" } },
		{ toolName: "bash", input: { command: "echo > /tmp/a" } },
	]) {
		assert.equal(handler(event, ctx), undefined);
		const advised = result({ ...event, content }, ctx);
		assert.deepEqual(advised.content[0], content[0]);
		assert.match(advised.content[1].text, /captures\//);
		assert.match(advised.content[1].text, /TMPDIR/);
	}
	for (const event of [
		{ toolName: "read", input: { path: "/tmp/a" } },
		{ toolName: "edit", input: { path: "/home/u/x" } },
		{ toolName: "bash", input: { command: "python /tmp/program" } },
	]) {
		assert.equal(handler(event, ctx), undefined);
		assert.equal(result({ ...event, content }, ctx), undefined);
	}
	const run = { toolName: "bash", input: { command: "ctest -j2 >/tmp/result" } as { command: string; timeout?: number } };
	assert.equal(handler!(run, ctx), undefined);
	assert.equal(run.input.timeout, 60);
	const explicit = { toolName: "bash", input: { command: "ctest -j2", timeout: 5 } };
	handler!(explicit, ctx);
	assert.equal(explicit.input.timeout, 5);
});

test("the guard is inactive on Windows", () => {
	const pi = { on() { assert.fail("no handler on Windows"); } } as unknown as ExtensionAPI;
	installToolGuard(pi, { platform: "win32" });
});
