// Git views the launcher records and compares: the change manifest and the untracked-file diff.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";

const MAX_BUFFER = 1 << 30;

export interface GitResult { ok: boolean; stdout: Buffer; stderr: string }

export function git(cwd: string, args: string[], options: { env?: NodeJS.ProcessEnv; input?: Buffer } = {}): GitResult {
	const result = spawnSync("git", args, { cwd, env: { ...process.env, ...options.env }, input: options.input, maxBuffer: MAX_BUFFER });
	return { ok: result.status === 0, stdout: result.stdout ?? Buffer.alloc(0), stderr: result.stderr?.toString() ?? String(result.error ?? "") };
}

/** Trimmed stdout of a git command that must succeed, else undefined. */
export function gitText(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string | undefined {
	const result = git(cwd, args, { env });
	return result.ok ? result.stdout.toString().trim() : undefined;
}

export const toplevel = (cwd: string) => gitText(cwd, ["rev-parse", "--show-toplevel"]);

/** A scratch copy of the repository's index, so staging never touches the real one. */
function scratchIndex(root: string, tmp: string): { index: string; dispose(): void } {
	mkdirSync(tmp, { recursive: true });
	const dir = mkdtempSync(join(tmp, "index-"));
	const index = join(dir, "index");
	const real = gitText(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
	try {
		if (real) {
			copyFileSync(real, index);
			// The index timestamp lets Git notice same-size edits made right after a commit.
			const stat = statSync(real);
			utimesSync(index, stat.atime, stat.mtime);
		}
	} catch {}
	return { index, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Bash's `printf %q` in the C locale, so manifests match the Bash launcher's. Takes a latin1 string of the path's bytes. */
export function bashQuote(bytes: string): string {
	if (!bytes) return "''";
	if (/[\x00-\x1f\x7f-\xff]/.test(bytes)) {
		const named: Record<string, string> = { "\x07": "\\a", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\v": "\\v", "\f": "\\f", "\r": "\\r", "\x1b": "\\E", "'": "\\'", "\\": "\\\\" };
		return `$'${[...bytes].map((c) => named[c] ?? (c < " " || c >= "\x7f" ? `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}` : c)).join("")}'`;
	}
	return bytes.replace(/[ !"$&'()*,;<>?[\\\]^`{|}]/g, "\\$&").replace(/^[~#]/, "\\$&");
}

export interface Manifest {
	/** `<escaped name>\t<mode> <old id> <new id> <status>` per differing path, in path order. */
	lines: string[];
	/** Escaped name to the real path. */
	names: Map<string, string>;
	/** Digest of every path with both modes, both ids and status, in any order; missing when nothing differs. */
	change?: string;
}

/**
 * Every path that differs from BASE: its escaped name, mode, object ids and status. Everything is staged into a scratch
 * index first, so untracked files, deletions, symlinks (by link text), executable bits and submodule commits are
 * compared as Git sees them. Undefined when Git cannot fingerprint the tree.
 */
export function changeManifest(cwd: string, base: string, tmp: string): Manifest | undefined {
	const root = toplevel(cwd);
	const tree = root && workingTree(root, tmp);
	return root && tree ? treeManifest(root, base, tree) : undefined;
}

/** Stage tracked and untracked content without touching the actual index, worktree or refs. */
export function workingTree(root: string, tmp: string): string | undefined {
	const scratch = scratchIndex(root, tmp);
	try {
		const env = { GIT_INDEX_FILE: scratch.index };
		// --sparse: a tracked path outside the sparse cone can reappear and change.
		if (!git(root, ["add", "-A", "--sparse"], { env }).ok) return undefined;
		const tree = git(root, ["write-tree"], { env });
		return tree.ok ? tree.stdout.toString().trim() : undefined;
	} finally { scratch.dispose(); }
}

export function treeManifest(root: string, base: string, tree: string): Manifest | undefined {
	const raw = git(root, ["-c", "diff.relative=false", "diff", "--raw", "-z", "--no-renames", "--no-ext-diff", "--no-abbrev", "--ignore-submodules=none", "-O/dev/null", base, tree]); // -O/dev/null cancels diff.orderFile.
	if (!raw.ok) return undefined;
	const fields = raw.stdout.toString("latin1").split("\0");
	const manifest: Manifest = { lines: [], names: new Map() };
	const entries: string[] = [];
	for (let i = 0; i + 1 < fields.length; i += 2) {
		const key = bashQuote(fields[i + 1]);
		manifest.lines.push(`${key}\t${fields[i].replace(/^:\S+ /, "")}`);
		manifest.names.set(key, Buffer.from(fields[i + 1], "latin1").toString("utf8"));
		entries.push(`${key}\t${fields[i]}`);
	}
	if (entries.length) manifest.change = createHash("sha256").update(entries.sort().join("\n")).digest("hex");
	return manifest;
}
