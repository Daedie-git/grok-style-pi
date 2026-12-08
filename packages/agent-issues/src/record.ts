import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join, win32 } from "node:path";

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
	// Node's test runner marks workers and their inherited child environments. Do not
	// trust inherited XDG_STATE_HOME or LOCALAPPDATA in those processes.
	if (env.NODE_TEST_CONTEXT) {
		if (env.AGENT_ISSUES_TEST_STATE_HOME) return join(env.AGENT_ISSUES_TEST_STATE_HOME, "agent-issues");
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

function boundedText(value: string, limit: number): string {
	// Redact before truncating so a value that crosses the limit cannot leak its prefix.
	return value
		.replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/@?#<>"']+@/gi, "$1[redacted]@")
		.replace(/(\b(?:proxy-)?authorization["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]*)/gi, "$1[redacted]")
		.replace(/(\bbearer[ \t]+)[^\s,;"'<>]+/gi, "$1[redacted]")
		.replace(/((?<![a-z\d])(?:token|secret|password|api[_-]?key)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;"'<>}&]+)/gi, "$1[redacted]")
		.replace(/[a-z\d+/_-]{32,}={0,2}/gi, value => /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value) ? value : "[redacted]")
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
		.trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

function git(cwd: string, ...args: string[]): string | undefined {
	try {
		return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 750, killSignal: "SIGKILL", windowsHide: true }).trim() || undefined;
	} catch { return undefined; }
}

/** Best-effort logging. Failure is returned to the CLI but never interrupts a caller's failure handling. */
export function recordIssue(input: IssueInput, context: IssueContext = {}): RecordResult {
	try {
		if (!isCategory(input.category)) return { ok: false, message: "Invalid issue category" };
		const summary = boundedText(input.summary, 200);
		const details = input.details === undefined ? undefined : boundedText(input.details, 2000);
		if (!summary || !input.source.trim()) return { ok: false, message: "An issue needs a summary and source" };
		const { env } = process;
		const cwd = context.cwd ?? process.cwd();
		const repoRoot = git(cwd, "rev-parse", "--show-toplevel");
		const agent = context.agent ?? env.AGENT_NAME ?? (env.PI_CODING_AGENT || env.PI_SESSION_ID ? "pi"
			: env.CODEX_THREAD_ID ? "codex" : env.CLAUDE_CODE_ENTRYPOINT || env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID ? "claude-code" : undefined);
		const issue: IssueRecord = {
			id: randomUUID(), time: new Date().toISOString(), host: hostname(), cwd, repoRoot,
			branch: repoRoot ? git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD") : undefined,
			agent,
			model: context.model ?? env.AGENT_MODEL ?? (agent === "pi" ? env.PI_MODEL : agent === "codex" ? env.CODEX_MODEL : agent === "claude-code" ? env.CLAUDE_CODE_MODEL ?? env.CLAUDE_MODEL : undefined),
			session: context.session ?? env.AGENT_SESSION_ID ?? (agent === "pi" ? env.PI_SESSION_ID : agent === "codex" ? env.CODEX_THREAD_ID : agent === "claude-code" ? env.CLAUDE_CODE_SESSION_ID ?? env.CLAUDE_SESSION_ID : undefined),
			sidecarSlot: env.SIDECAR_SLOT ?? env.CLAUDE_SIDECAR_SLOT,
			sidecarRole: env.SIDECAR_ROLE ?? env.CLAUDE_SIDECAR_ROLE,
			category: input.category, summary, details, source: input.source,
		};
		const directory = stateDirectory();
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const row = Buffer.from(`${JSON.stringify(issue)}\n`);
		const file = openSync(join(directory, `${issue.time.slice(0, 7)}.jsonl`), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
		try {
			if (writeSync(file, row) !== row.length) return { ok: false, message: "Incomplete issue write" };
		} finally { closeSync(file); }
		return { ok: true, issue };
	} catch (error) {
		return { ok: false, message: `Could not write issue: ${error instanceof Error ? error.message : "unknown error"}` };
	}
}
