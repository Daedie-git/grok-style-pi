import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { childContextLimit } from "./child-policy.ts";
import type { HerdrStore, HerdrTask, Command } from "./store.ts";

export interface ClaudeHookInput {
	session_id: string;
	transcript_path?: string;
	/** Native Claude subagents share the session but have their own tool batches. */
	agent_id?: string;
	hook_event_name: string;
	prompt?: string;
	last_assistant_message?: string;
	error?: string;
	error_details?: string;
	notification_type?: string;
	tool_name?: string;
	tool_input?: unknown;
	/** Stop: this turn is already continuing because a stop hook blocked. */
	stop_hook_active?: boolean;
}

// Claude can wrap large bracketed pastes in <pasted_content>; marker position is not stable.
export const CLAUDE_MARKER = /<!-- grok-claude:([a-f0-9-]+):([a-f0-9-]+) -->\r?\n/;
export const CLAUDE_START_TIMEOUT_MS = 300_000;
/** Claude Code compacts this many tokens before its auto-compact window is full. */
const COMPACT_BUFFER = 33_000;

/** PermissionRequest has no tool_use_id, so correlate on canonical tool name/input instead. */
export function claudeActorPrefix(input: ClaudeHookInput): string {
	return `${createHash("sha256").update(input.agent_id ?? "").digest("hex")}:`;
}

export function claudePermissionKey(input: ClaudeHookInput): string {
	const canonical = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(canonical);
		if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, canonical(child)]));
		return value;
	};
	return createHash("sha256").update(JSON.stringify([input.tool_name ?? "", canonical(input.tool_input ?? null)])).digest("hex");
}

export function claudePrompt(command: Command): string {
	return `<!-- grok-claude:${command.runId}:${command.id} -->\n${command.text}`;
}

const TOOL_NAMES: Record<string, string> = {
	read: "Read", bash: "Bash", edit: "Edit", write: "Write", grep: "Grep", find: "Glob", ls: "Glob",
};

export function claudeEnforceable(tool: string): boolean { return Object.hasOwn(TOOL_NAMES, tool); }

export function claudeTools(tools: string[]): string[] {
	return [...new Set(tools.map((tool) => {
		const mapped = TOOL_NAMES[tool];
		if (!mapped) throw new Error(`Claude Code cannot enforce the Pi tool allow-list entry '${tool}'. Use read, bash, edit, write, grep, find, or ls.`);
		return mapped;
	}))];
}

/** Where a Claude child's hooks run: on the machine whose store holds the agent. */
export interface ClaudeHookCommand { node: string; entry: string; root: string; exitPlugin?: string }

export function localClaudeHook(root: string): ClaudeHookCommand {
	const exitPlugin = fileURLToPath(new URL("./exit-plugin", import.meta.url));
	return { node: process.execPath, entry: fileURLToPath(new URL("./claude-hook-entry.mjs", import.meta.url)), root, exitPlugin };
}

/** Runs `--help` on the program a terminal of this machine starts for `claude`; undefined when none is found. */
async function claudeHelp(env: NodeJS.ProcessEnv): Promise<string | undefined> {
	const home = env.HOME || homedir();
	const launcher = join(home, ".local", "agent-bin", "claude");
	// The launcher as in createHcCli; a worker reached over SSH may lack the PATH entry of the official installer.
	const programs = process.platform !== "win32" && existsSync(launcher)
		? [launcher] : ["claude", join(home, ".local", "bin", process.platform === "win32" ? "claude.exe" : "claude")];
	for (const program of programs) {
		try {
			return await new Promise<string>((resolve, reject) => {
				const child = execFile(program, ["--help"], { env, timeout: 15_000, killSignal: "SIGKILL", windowsHide: true },
					(error, stdout) => error ? reject(error) : resolve(stdout));
				child.stdin?.end();
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return undefined;
}

/**
 * Why the Claude CLI of this machine cannot be started in auto mode, or undefined when it can. An unknown option or mode
 * ends Claude at startup, so it is passed only to a CLI that lists it.
 */
export async function claudeAutoModeProblem(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
	let help: string | undefined;
	try { help = await claudeHelp(env); }
	catch (error) { return `\`claude --help\` failed: ${error instanceof Error ? error.message.trim() : String(error)}`; }
	if (help === undefined) return "no claude program was found to check for --permission-mode";
	// The option's own entry, up to the next option: other entries may name it or the word "auto".
	const entry = help.split(/\n(?=\s*-)/).find((part) => /^\s*--permission-mode\s/.test(part));
	return entry?.includes('"auto"') ? undefined : "this Claude Code does not offer --permission-mode auto";
}

/** Native interactive Claude; auto permission mode, never a bypass, print-mode subprocess, or transcript scraping. */
export function claudeArgs(task: HerdrTask, sessionId: string, hook: ClaudeHookCommand, autoMode: boolean): string[] {
	// Exec-form hooks bypass Bash/PowerShell and preserve native paths, spaces, and shell metacharacters.
	const hookArgs = [hook.entry, hook.root, task.id];
	const hooks = Object.fromEntries([
		"UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure", "PostToolBatch", "Stop", "StopFailure", "SessionEnd", "Notification",
	].map((event) => [event, [{ hooks: [{ type: "command", command: hook.node, args: hookArgs, timeout: 10 }] }]]));
	// Here the top-level key also overrides the per-model windows in the user's own settings file.
	const limit = childContextLimit(task.type);
	const settings = { hooks, ...(limit && { autoCompactWindow: limit + COMPACT_BUFFER }) };
	const args = ["--session-id", sessionId, ...(autoMode ? ["--permission-mode", "auto"] : []), "--settings", JSON.stringify(settings), "--name", task.id];
	// Older remote runners have no plugin. Never send them a path on the starter's machine.
	if (hook.exitPlugin) args.push("--plugin-dir", hook.exitPlugin);
	if (task.model) args.push("--model", task.model);
	if (task.thinking) args.push("--effort", task.thinking);
	// Herdr rejects newlines in launch arguments. Agent Markdown is already carried in taskMessage.
	if (task.allowedTools) args.push("--tools", claudeTools(task.allowedTools).join(","), "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands");
	return args;
}

/** Input hooks fail closed. Other hook errors stay visible and never fabricate a successful result. */
export async function handleClaudeHook(store: HerdrStore, agentId: string, input: ClaudeHookInput): Promise<Record<string, unknown> | undefined> {
	const accepted = await store.claudeHook(agentId, input, Date.now());
	if (typeof accepted === "object") {
		const context = accepted.steers.map((text) => `[Steering message from the agent that started this task]\n${text}`).join("\n\n");
		// Stop: a block keeps the turn going with the reason as its next input. PostToolBatch: context reaches the next model call.
		return input.hook_event_name === "Stop" ? { decision: "block", reason: context } : { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: context } };
	}
	if (!accepted && input.hook_event_name === "UserPromptSubmit" && input.prompt?.includes("<!-- grok-claude:")) {
		return { decision: "block", reason: "This Herdr subagent command is expired, cancelled, or belongs to a different Claude session." };
	}
	return undefined;
}
