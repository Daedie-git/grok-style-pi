import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test from "node:test";
import { openInVSCode, resolveVSCodeInvocation, workspaceFor } from "../src/navigation/open-in-vscode.ts";

test("the launcher runs code with the workspace root and a single file:line:column argument", { skip: process.platform === "win32" }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "grok-vscode-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const cwd = join(root, "src");
	await mkdir(join(root, ".git"));
	await mkdir(cwd);
	const output = join(root, "invocation");
	await writeFile(join(root, "code"), `#!/bin/sh\nprintf '%s\\n' "$PWD" "$@" > "$GROK_TEST_CODE_OUTPUT"\n`, { mode: 0o700 });
	const file = join(cwd, "main & test.ts");
	await writeFile(file, "export {}\n");
	assert.equal(workspaceFor(file, cwd), root);
	assert.equal(workspaceFor("src/main & test.ts", root), root);

	async function run(path: string, line: number, column?: number) {
		let exited: Promise<unknown[]> | undefined;
		await openInVSCode({ path, line, column, cwd }, (command, args, options) => {
			assert.equal(command, "code");
			const child = spawn(command, args, { ...options, env: { ...options.env, PATH: root, GROK_TEST_CODE_OUTPUT: output } });
			exited = once(child, "exit");
			return { once: child.once.bind(child), unref() {} };
		});
		assert.deepEqual(await exited, [0, null]);
		return (await readFile(output, "utf8")).trimEnd().split("\n");
	}

	const actualRoot = await realpath(root);
	assert.deepEqual(await run(file, 42, 3), [actualRoot, "--goto", `${file}:42:3`, root]);
	assert.deepEqual(await run(file, 0), [actualRoot, "--goto", `${file}:1`, root]);
	const folder = join(root, "linked folder");
	await symlink(cwd, folder);
	assert.deepEqual(await run(folder, 9), [actualRoot, folder]);
});

test("Windows discovery invokes Code.exe and its CLI directly, including PATH installs", () => {
	const root = `C:\\Programs & % Custom\\VS Code`;
	const bin = win32.join(root, "bin");
	const exe = win32.join(root, "Code.exe");
	const cli = win32.join(root, "resources", "app", "out", "cli.js");
	const env = { Path: `"${bin}"`, VSCODE_DEV: "1" };
	const args = ["--goto", String.raw`C:\repo & % project\src\file.ts:12:3`, String.raw`C:\repo & % project`];
	assert.deepEqual(resolveVSCodeInvocation(args, {
		platform: "win32", env, home: "C:\\User", exists: (path) => path === exe || path === cli,
	}), { command: exe, args: [cli, ...args], env: { ...env, VSCODE_DEV: undefined, ELECTRON_RUN_AS_NODE: "1" } });
});

test("Windows discovery uses the version selected by the shipped code.cmd, not a stale CLI", () => {
	const root = "C:\\User\\AppData\\Local\\Programs\\Microsoft VS Code";
	const exe = win32.join(root, "Code.exe");
	const cli = win32.join(root, "661626d0e7", "resources", "app", "out", "cli.js");
	const staleCli = win32.join(root, "resources", "app", "out", "cli.js");
	const options = {
		platform: "win32" as const, env: { LOCALAPPDATA: "C:\\User\\AppData\\Local" }, home: "C:\\User",
		readLauncher(path: string) {
			assert.equal(path, win32.join(root, "bin", "code.cmd"));
			// From Microsoft's VS Code 1.148.0 Windows ZIP; preserve the batch file's CRLF.
			return ["@echo off", "setlocal", "set VSCODE_DEV=", "set ELECTRON_RUN_AS_NODE=1",
				String.raw`"%~dp0..\Code.exe" "%~dp0..\661626d0e7\resources\app\out\cli.js" %*`,
				"IF %ERRORLEVEL% NEQ 0 EXIT /b %ERRORLEVEL%", "endlocal", ""].join("\r\n");
		},
	};
	const args = ["--goto", String.raw`C:\repo\file.ts:12:3`, String.raw`C:\repo`];
	assert.deepEqual(resolveVSCodeInvocation(args, {
		...options, exists: path => path === exe || path === cli || path === staleCli,
	}).args, [cli, ...args]);
	assert.throws(() => resolveVSCodeInvocation(args, {
		...options, exists: path => path === exe || path === staleCli,
	}), /CLI.*not found/);
});

test("Windows discovery finds standard installs and rejects a standalone command shim", () => {
	const env = { LOCALAPPDATA: "C:\\User\\AppData\\Local", PATH: "D:\\shims" };
	const root = win32.join(env.LOCALAPPDATA, "Programs", "Microsoft VS Code");
	const exe = win32.join(root, "Code.exe");
	const options = { platform: "win32" as const, env, home: "C:\\User" };
	assert.equal(resolveVSCodeInvocation([], {
		...options, exists: (path) => path === exe || path === win32.join(root, "resources", "app", "out", "cli.js"),
	}).command, exe);
	assert.throws(() => resolveVSCodeInvocation([], {
		...options, exists: (path) => path === win32.join(env.PATH, "code.cmd"),
	}), /Code\.exe.*cli\.js.*PATH/);
});
