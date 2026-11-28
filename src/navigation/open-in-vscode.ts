import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";

export type OpenTarget = { path: string; line: number; column?: number; cwd: string };

type SpawnLike = (
	command: string,
	args: string[],
	options: { cwd: string; detached: true; stdio: "ignore"; env: NodeJS.ProcessEnv },
) => { once(event: "error" | "spawn", listener: (...args: any[]) => void): void; unref(): void };

const MAX_RECENT = 30;

export function findGitRoot(start: string): string | undefined {
	let dir = resolve(start);
	while (true) {
		if (existsSync(join(dir, ".git"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

export function workspaceFor(file: string, cwd: string): string {
	const absolute = absPath(file, cwd);
	return findGitRoot(dirname(absolute)) ?? findGitRoot(cwd) ?? cwd;
}

export function absPath(path: string, cwd: string): string {
	// Match built-in tool arguments: strip one @ before expanding the home prefix.
	path = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
	if (path === "~") path = homedir();
	else if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) path = join(homedir(), path.slice(2));
	return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

/** Owned by an extension instance, never by the cached module or launcher. */
export function createOpenHistory() {
	const recent: OpenTarget[] = [];
	return {
		rememberOpen(target: OpenTarget): OpenTarget {
			const next = { path: absPath(target.path, target.cwd), line: Math.max(1, target.line), cwd: target.cwd };
			const existing = recent.findIndex((item) => item.path === next.path);
			if (existing >= 0) recent.splice(existing, 1);
			recent.unshift(next);
			if (recent.length > MAX_RECENT) recent.pop();
			return { ...next };
		},
		lastOpen(): OpenTarget | undefined { return recent[0] ? { ...recent[0] } : undefined; },
		recentOpens(): OpenTarget[] { return recent.map((target) => ({ ...target })); },
		clear() { recent.length = 0; },
	};
}

export function resolveVSCodeInvocation(args: string[], {
	platform = process.platform, env = process.env, home = homedir(), exists = existsSync,
	readLauncher = (path: string) => readFileSync(path, "utf8"),
}: {
	platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string; exists?: (path: string) => boolean;
	readLauncher?: (path: string) => string;
} = {}): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
	if (platform !== "win32") return { command: "code", args, env };

	const roots = [
		env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "Programs", "Microsoft VS Code"),
		win32.join(home, "AppData", "Local", "Programs", "Microsoft VS Code"),
		env.ProgramFiles && win32.join(env.ProgramFiles, "Microsoft VS Code"),
		env["ProgramFiles(x86)"] && win32.join(env["ProgramFiles(x86)"]!, "Microsoft VS Code"),
	];
	for (const entry of (env.Path ?? env.PATH ?? "").split(";")) {
		const dir = entry.replace(/^"(.*)"$/, "$1");
		if (!win32.isAbsolute(dir)) continue;
		roots.push(dir);
		if (win32.basename(dir).toLowerCase() === "bin") roots.push(win32.dirname(dir));
	}
	for (const root of new Set(roots)) {
		if (!root) continue;
		const exe = win32.join(root, "Code.exe");
		if (!exists(exe)) continue;
		// Windows updates may leave several versions installed. Read the active CLI path from
		// the shipped shim, but only accept its known layouts and never execute the batch file.
		let version = "";
		try {
			const launcher = readLauncher(win32.join(root, "bin", "code.cmd"));
			version = /^"%~dp0\.\.\\Code\.exe"[ \t]+"%~dp0\.\.\\(?:([a-f0-9]{10})\\)?resources\\app\\out\\cli\.js"[ \t]+%\*\r?$/im.exec(launcher)?.[1] ?? "";
		} catch { /* Older layouts can be discovered without the shim. */ }
		const cli = win32.join(root, version, "resources", "app", "out", "cli.js");
		if (exists(cli)) return { command: exe, args: [cli, ...args], env: { ...env, VSCODE_DEV: undefined, ELECTRON_RUN_AS_NODE: "1" } };
	}
	throw new Error("Code.exe and its CLI (resources/app/out/cli.js) were not found. Install VS Code or add its bin directory to PATH.");
}

export async function openInVSCode(target: OpenTarget, spawnImpl: SpawnLike = spawn): Promise<void> {
	const file = absPath(target.path, target.cwd);
	const workspace = workspaceFor(file, target.cwd);
	const position = `${file}:${Math.max(1, target.line)}${target.column === undefined ? "" : `:${Math.max(1, target.column)}`}`;
	const isDirectory = (() => { try { return statSync(file).isDirectory(); } catch { return false; } })();
	// Give VS Code the folder and file together so it can reuse the matching workspace window.
	const args = isDirectory ? [file] : ["--goto", position, workspace];
	const invocation = resolveVSCodeInvocation(args);
	await new Promise<void>((resolveOpen, reject) => {
		const child = spawnImpl(invocation.command, invocation.args, {
			cwd: workspace,
			detached: true,
			stdio: "ignore",
			env: invocation.env,
		});
		child.once("error", reject);
		child.once("spawn", () => {
			child.unref();
			resolveOpen();
		});
	});
}
