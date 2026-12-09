import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { stripVTControlCharacters } from "node:util";

export const categories = ["missing-file", "credential", "tool-failure", "instruction-conflict", "harness-bug", "other"] as const;
export type IssueCategory = typeof categories[number];

export interface IssueInput {
	category: IssueCategory;
	summary: string;
	details?: string;
	source: string;
}

interface IssueContext {
	cwd?: string;
	agent?: string;
	model?: string;
	session?: string;
}

export interface IssueRecord extends IssueInput {
	id: string;
	time: string;
	host: string;
	cwd: string;
	repoRoot?: string;
	mainCheckoutRoot?: string;
	branch?: string;
	agent?: string;
	model?: string;
	session?: string;
	sidecarSlot?: string;
	sidecarRole?: string;
}

type RecordResult = { ok: true; issue: IssueRecord } | { ok: false; message: string };

export function isCategory(value: unknown): value is IssueCategory {
	return categories.some(category => category === value);
}

let testStateHome: string | undefined;

export function stateDirectory(platform = process.platform, env = process.env, home = homedir()): string {
	if (env.AGENT_ISSUES_TEST_STATE_HOME) return join(env.AGENT_ISSUES_TEST_STATE_HOME, "agent-issues");
	// Node's test runner marks workers and their inherited child environments. Do not
	// trust inherited XDG_STATE_HOME or LOCALAPPDATA in those processes.
	if (env.NODE_TEST_CONTEXT) {
		if (!testStateHome) {
			const home = mkdtempSync(join(tmpdir(), "agent-issues-test-"));
			process.once("exit", () => { try { rmSync(home, { recursive: true, force: true }); } catch {} });
			testStateHome = home;
		}
		return join(testStateHome, "agent-issues");
	}
	return platform === "win32"
		? win32.join(env.LOCALAPPDATA || win32.join(home, "AppData", "Local"), "agent-issues")
		: join(env.XDG_STATE_HOME || join(home, ".local", "state"), "agent-issues");
}

function looksRandom(segment: string): boolean {
	return segment.length >= 16 && /[a-z]/.test(segment) && /[A-Z]/.test(segment)
		&& (/\d/.test(segment) || (segment.match(/[a-z](?=[A-Z])|[A-Z](?=[a-z])/g)?.length ?? 0) >= 4);
}

function boundedText(value: string, limit: number, multiline: boolean, path: boolean): string {
	// Clean before matching and redact before truncating, including across the length boundary.
	let redacted = stripVTControlCharacters(value).replace(/\r\n/g, "\n")
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
		.replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/@?#<>"']+@/gi, "$1[redacted]@")
		.replace(/(\b(?:authorization["']?[ \t]*[:=]|cookie["']?[ \t]*:)[ \t]*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\n]*)/gi,
			(_match, prefix, value) => /^["']/.test(value) ? `${prefix}${value[0]}[redacted]${value[0]}` : `${prefix}[redacted]`)
		.replace(/(\bbearer[ \t]+)[^\s,;"'<>]+/gi, "$1[redacted]")
		.replace(/((?<![a-z\d_.-])[a-z\d_.-]*(?:token|secret|passw(?:or)?d|pwd|api[_-]?key|credentials?|private[_-]?key|signature|sig)["']?[ \t]*[:=][ \t]*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;"'<>}&]+)/gi,
			(match, prefix, assigned) => /^PWD[ \t]*=/.test(prefix) && /^["']?(?:[a-zA-Z]:)?[/\\]/.test(assigned) ? match : `${prefix}[redacted]`)
		.replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, "[redacted]");
	if (!path) {
		// Preserve an explicit working-directory assignment, not password keys such as MYSQL_PWD.
		const hex = String.raw`(?:[a-f\d]{40}|[a-f\d]{64})`;
		const gitObject = String.raw`(?:\b(?:commit|sha|HEAD|rev)\b[ \t:=]+|@)${hex}\b|\b${hex}\.\.${hex}\b`;
		const pwdPath = String.raw`(?<![\w.-])PWD[ \t]*=[ \t]*(?:"(?:[a-z]:)?[/\\][^"\n]*"|'(?:[a-z]:)?[/\\][^'\n]*'|(?:[a-z]:)?[/\\][^\s,;"'<>]*)`;
		const token = String.raw`[a-z\d+/_\\-]+(?:\.[a-z\d+/_\\-]+)*={0,2}`;
		redacted = redacted.replace(new RegExp(`(${gitObject})|(${pwdPath})|${token}`, "gi"), (candidate, gitId, pwd) => {
			if (gitId || (pwd && /^PWD[ \t]*=/.test(pwd)) || candidate.length < 32 || /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(candidate)) return candidate;
			if (!candidate.endsWith("=") && /[./\\]/.test(candidate) && !candidate.split(/[./\\]/).some(looksRandom)) return candidate;
			return "[redacted]";
		});
	}
	return (multiline ? redacted : redacted.replace(/[\n\t]/g, " "))
		.trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

/** Validate and sanitize the same fields on local append and when importing existing records. */
export function sanitizeIssue(row: Partial<Record<keyof IssueRecord, unknown>>): IssueRecord | undefined {
	const { id, time, category } = row;
	if (typeof id !== "string" || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)
		|| typeof time !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(time) || !Number.isFinite(Date.parse(time))
		|| !isCategory(category)) return undefined;
	const field = (key: keyof IssueRecord, limit = 200, multiline = false) => {
		const value = row[key];
		if (value !== undefined && typeof value !== "string") throw new Error(`Invalid issue field: ${key}`);
		const path = key === "cwd" || key === "repoRoot" || key === "mainCheckoutRoot";
		return value === undefined ? undefined : boundedText(value, limit, multiline, path) || undefined;
	};
	const host = field("host"), cwd = field("cwd", 4096), source = field("source"), summary = field("summary");
	if (!host || !cwd || !source || !summary) return undefined;
	return {
		id, time, host, cwd, repoRoot: field("repoRoot", 4096), mainCheckoutRoot: field("mainCheckoutRoot", 4096),
		branch: field("branch"), agent: field("agent"), model: field("model"), session: field("session"),
		sidecarSlot: field("sidecarSlot"), sidecarRole: field("sidecarRole"), category, summary, details: field("details", 2000, true), source,
	};
}

function git(cwd: string, ...args: string[]): string | undefined {
	try {
		return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 750, killSignal: "SIGKILL", windowsHide: true }).trim() || undefined;
	} catch { return undefined; }
}

/** Verify linked worktrees as the Herdr Issues panel does, not merely a separate Git directory. */
export function mainWorktree(repoRoot: string): string {
	if (!isAbsolute(repoRoot)) return repoRoot;
	const [top, gitDir, common, extra] = git(repoRoot, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir")?.split(/\r?\n/) ?? [];
	if (!top || resolve(top) !== resolve(repoRoot) || !gitDir || !common || extra !== undefined
		|| dirname(resolve(gitDir)) !== join(resolve(common), "worktrees")) return repoRoot;
	const first = git(repoRoot, "worktree", "list", "--porcelain", "-z")?.split("\0\0", 1)[0];
	const [location, ...attributes] = first?.split("\0") ?? [];
	const main = location?.startsWith("worktree ") ? location.slice("worktree ".length) : "";
	if (!isAbsolute(main) || attributes.includes("bare")) return repoRoot;
	const [mainTop, mainCommon, mainExtra] = git(main, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir")?.split(/\r?\n/) ?? [];
	return mainTop && mainCommon && mainExtra === undefined && resolve(mainTop) === resolve(main) && resolve(mainCommon) === resolve(common) ? main : repoRoot;
}

/** Best-effort logging. Failure is returned to the CLI but never interrupts a caller's failure handling. */
export function recordIssue(input: IssueInput, context: IssueContext = {}): RecordResult {
	try {
		const { env } = process;
		const cwd = context.cwd ?? process.cwd();
		const repoRoot = git(cwd, "rev-parse", "--show-toplevel");
		const agent = context.agent ?? env.AGENT_NAME ?? (env.PI_CODING_AGENT || env.PI_SESSION_ID ? "pi"
			: env.CODEX_THREAD_ID ? "codex" : env.CLAUDE_CODE_ENTRYPOINT || env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID ? "claude-code" : undefined);
		const issue = sanitizeIssue({
			id: randomUUID(), time: new Date().toISOString(), host: hostname(), cwd, repoRoot,
			mainCheckoutRoot: repoRoot ? mainWorktree(repoRoot) : undefined,
			branch: repoRoot ? git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD") : undefined,
			agent,
			model: context.model ?? env.AGENT_MODEL ?? (agent === "pi" ? env.PI_MODEL : agent === "codex" ? env.CODEX_MODEL : agent === "claude-code" ? env.CLAUDE_CODE_MODEL ?? env.CLAUDE_MODEL : undefined),
			session: context.session ?? env.AGENT_SESSION_ID ?? (agent === "pi" ? env.PI_SESSION_ID : agent === "codex" ? env.CODEX_THREAD_ID : agent === "claude-code" ? env.CLAUDE_CODE_SESSION_ID ?? env.CLAUDE_SESSION_ID : undefined),
			sidecarSlot: env.SIDECAR_SLOT ?? env.CLAUDE_SIDECAR_SLOT,
			sidecarRole: env.SIDECAR_ROLE ?? env.CLAUDE_SIDECAR_ROLE,
			category: input.category, summary: input.summary, details: input.details, source: input.source,
		});
		if (!issue) return { ok: false, message: "An issue needs a valid category, summary, and source" };
		const directory = stateDirectory();
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const row = Buffer.from(`${JSON.stringify(issue)}\n`);
		const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);
		const file = openSync(join(directory, `${issue.time.slice(0, 7)}.jsonl`), flags, 0o600);
		try {
			if (!fstatSync(file).isFile()) return { ok: false, message: "Issue log is not a regular file" };
			if (writeSync(file, row) !== row.length) return { ok: false, message: "Incomplete issue write" };
		} finally { closeSync(file); }
		return { ok: true, issue };
	} catch (error) {
		return { ok: false, message: `Could not write issue: ${error instanceof Error ? error.message : "unknown error"}` };
	}
}
