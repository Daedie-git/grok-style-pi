import type { BashSpawnContext, ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { mkdirSync } from "node:fs";
import { toolPath } from "../../packages/subagent-engine/src/claude-memory/location.ts";
import { configuredScratchDir, legacyScratchDir } from "../scratch.ts";
import { gateCheck } from "../../packages/herdr-runner/src/publish-gate.ts";
import { reviewStateDir } from "../../packages/herdr-runner/src/review-record.ts";

const TMP = /^\/tmp(\/|$)/;
const PREFIXES = new Set(["sudo", "env", "nice", "ionice", "command", "exec", "time", "nohup"]);
const TEST_RUNNER = /^(ctest|pytest|(?:npm|pnpm|yarn) (?:run )?test\S*|cargo test|go test|node --test|just test\S*|\S*[_-]tests?)( |$)/;

export type ToolGuardOptions = { testTimeoutS?: number; platform?: NodeJS.Platform };

/** One simple command: its words without quotes, and the targets of its output redirections. */
export type Segment = { words: string[]; outputs: string[] };

/** Only change the child environment. A reloaded session may still have the old Pi TMPDIR. */
export function scratchTmpdir(context: BashSpawnContext): BashSpawnContext {
	if (process.platform === "win32") return context;
	const configured = configuredScratchDir();
	if (!configured && context.env.TMPDIR && !TMP.test(context.env.TMPDIR)) return context;
	const dir = configured ?? legacyScratchDir();
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return { ...context, env: { ...context.env, TMPDIR: dir, ...(configured && { TMP: dir, TEMP: dir }) } };
}

/** Index just past the `)` closing a substitution whose body starts at `start`, honouring quotes and nesting. */
function closingParen(text: string, start: number): number {
	let depth = 1;
	let quote = "";
	for (let i = start; i < text.length; i++) {
		const c = text[i];
		if (quote) {
			if (c === "\\" && quote === '"') i++;
			else if (c === quote) quote = "";
		} else if (c === "\\") i++;
		else if (c === "'" || c === '"') quote = c;
		else if (c === "(") depth++;
		else if (c === ")" && --depth === 0) return i + 1;
	}
	return text.length;
}

/**
 * Splits a Bash command line into simple commands. Quotes and escapes are honoured; command and process substitutions
 * (also inside double quotes and expanding heredocs) become commands of their own; heredoc bodies are data.
 */
export function parseShell(text: string): Segment[] {
	const out: Segment[] = [];
	let segment: Segment = { words: [], outputs: [] };
	let word = "";
	let has = false;
	let quotedWord = false;
	let pending: "output" | "input" | "heredoc" | undefined;
	const heredocs: { delimiter: string; expand: boolean }[] = [];
	const nested = (body: string) => out.push(...parseShell(body));
	const substitution = (i: number): number => {
		const end = closingParen(text, i);
		nested(text.slice(i, end - 1));
		return end;
	};
	const endWord = () => {
		if (has) {
			if (pending === "output") segment.outputs.push(word);
			else if (pending === "heredoc") heredocs.push({ delimiter: word, expand: !quotedWord });
			else if (pending !== "input") segment.words.push(word);
			pending = undefined;
		}
		word = "";
		has = false;
		quotedWord = false;
	};
	const endSegment = () => {
		endWord();
		if (segment.words.length || segment.outputs.length) out.push(segment);
		segment = { words: [], outputs: [] };
	};
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === "\\") {
			if (text[i + 1] !== "\n") { word += text[i + 1] ?? ""; has = true; }
			i++;
		} else if (c === "'" || (c === "$" && text[i + 1] === "'")) {
			const ansi = c === "$";
			let j = i + (ansi ? 2 : 1);
			while (j < text.length && text[j] !== "'") { if (ansi && text[j] === "\\") j++; j++; }
			word += text.slice(i + (ansi ? 2 : 1), j);
			has = quotedWord = true;
			i = j;
		} else if (c === '"') {
			let j = i + 1;
			for (; j < text.length && text[j] !== '"'; j++) {
				if (text[j] === "\\") { word += text[++j] ?? ""; continue; }
				if (text[j] === "$" && text[j + 1] === "(") { j = substitution(j + 2) - 1; continue; }
				if (text[j] === "`") { const end = text.indexOf("`", j + 1); nested(text.slice(j + 1, end < 0 ? text.length : end)); j = end < 0 ? text.length : end; continue; }
				word += text[j];
			}
			has = quotedWord = true;
			i = j;
		} else if ((c === "$" || c === "<" || c === ">") && text[i + 1] === "(" && (c === "$" || !has)) {
			i = substitution(i + 2) - 1;
			has = true;
		} else if (c === "`") {
			const end = text.indexOf("`", i + 1);
			nested(text.slice(i + 1, end < 0 ? text.length : end));
			i = end < 0 ? text.length : end;
			has = true;
		} else if (c === "#" && !has) {
			while (i + 1 < text.length && text[i + 1] !== "\n") i++;
		} else if (c === "\n") {
			endSegment();
			// Heredoc bodies start on the next line. Expanding ones still run their substitutions.
			for (const { delimiter, expand } of heredocs.splice(0)) {
				const start = i + 1;
				let end = start;
				while (end < text.length) {
					const next = text.indexOf("\n", end);
					const line = text.slice(end, next < 0 ? text.length : next);
					if (line.replace(/^\t+/, "") === delimiter) { i = next < 0 ? text.length : next; break; }
					end = next < 0 ? text.length : next + 1;
					i = end - 1;
				}
				if (expand) for (const match of text.slice(start, end).matchAll(/\$\(|`/g)) {
					const at = start + match.index!;
					if (match[0] === "`") { const close = text.indexOf("`", at + 1); nested(text.slice(at + 1, close < 0 ? end : close)); }
					else nested(text.slice(at + 2, closingParen(text, at + 2) - 1));
				}
			}
		} else if (c === ">" || c === "<" || (c === "&" && text[i + 1] === ">")) {
			if (/^\d+$/.test(word) && !quotedWord) { word = ""; has = false; }
			endWord();
			let op = c;
			while (i + 1 < text.length && "<>&|-".includes(text[i + 1]) && op.length < 3) op += text[++i];
			if (op.startsWith("<<<")) pending = "input";
			else if (op.startsWith("<<")) pending = "heredoc";
			else if (op === "<" || op === "<&" || op === "<>") pending = "input";
			else if (/^(>&|<&)$/.test(op) && /\d/.test(text[i + 1] ?? "")) pending = "input";
			else pending = "output";
		} else if (";&|()".includes(c)) {
			endSegment();
		} else if (/\s/.test(c)) {
			endWord();
		} else {
			word += c;
			has = true;
		}
	}
	endSegment();
	return out;
}

/** The command a segment runs, after environment assignments and wrappers such as `sudo` or `nice`. */
function command(words: string[]): { name: string; args: string[]; assignments: string[] } {
	let i = 0;
	const assignments: string[] = [];
	while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || PREFIXES.has(words[i]))) {
		if (words[i].includes("=")) assignments.push(words[i]);
		i++;
	}
	if (words[i] === "export") { assignments.push(...words.slice(i + 1)); i = words.length; }
	return { name: (words[i] ?? "").replace(/^.*\//, ""), args: words.slice(i + 1), assignments };
}

/**
 * False only when no parse can find WORD: quotes, escapes and line continuations can assemble it, as in `ct""est`.
 */
function mayContain(text: string, word: string): boolean {
	return text.includes(word) || /["'\\]/.test(text);
}

/** Recognize explicit destinations, not arbitrary arguments, scripts or executable paths. */
function writesTmp(words: string[]): boolean {
	const { name, args, assignments } = command(words);
	if (assignments.some(word => /^(TMPDIR|TEMP|TMP)=\/tmp(\/|$)/.test(word))) return true;
	if (name === "find") return args.some((word, i) => {
		if (/^-(fprint0?|fprintf|fls)$/.test(word)) return TMP.test(args[i + 1] ?? "");
		if (!/^-exec(dir)?$/.test(word)) return false;
		const end = args.findIndex((arg, j) => j > i && (arg === ";" || arg === "+"));
		return writesTmp(args.slice(i + 1, end < 0 ? undefined : end));
	});
	if (/^(cp|mv|install|ln|rsync)$/.test(name)) {
		const target = args.findIndex(arg => arg === "-t" || arg === "--target-directory");
		if (target >= 0) return TMP.test(args[target + 1] ?? "");
		const option = args.find(arg => arg.startsWith("--target-directory="));
		return TMP.test(option?.slice("--target-directory=".length) ?? (args.length > 1 ? args.at(-1)! : ""));
	}
	if (/^(mkdir|tee|mktemp|touch|truncate)$/.test(name)) return args.some((arg, i) => args[i - 1] !== "-r" && args[i - 1] !== "--reference" && TMP.test(arg));
	if (name === "dd") return args.some(arg => /^of=\/tmp(\/|$)/.test(arg));
	if (/^(curl|wget|sort|gcc|g\+\+|clang|clang\+\+)$/.test(name)) {
		const flags = name === "wget" ? ["-O", "--output-document", "-o", "--output-file"] : ["-o", "--output"];
		return args.some((arg, i) => flags.some(flag => {
			if (arg === flag) return TMP.test(args[i + 1] ?? "");
			const prefix = flag.startsWith("--") ? `${flag}=` : flag;
			return arg.startsWith(prefix) && TMP.test(arg.slice(prefix.length));
		}));
	}
	if (name === "git" && args[0] === "worktree" && args[1] === "add") return TMP.test(args.slice(2).find(arg => !arg.startsWith("-")) ?? "");
	return false;
}

export function writesToTmp(text: string): boolean {
	return mayContain(text, "/tmp") && parseShell(text).some(segment => segment.outputs.some(target => TMP.test(target)) || writesTmp(segment.words));
}

/** True when some test-runner invocation in the command has no timeout of its own. */
export function needsTestTimeout(text: string): boolean {
	// Every runner name contains "test".
	if (!mayContain(text, "test")) return false;
	return parseShell(text).some((segment) => {
		const { name, args } = command(segment.words);
		if (name === "timeout") return false;
		return TEST_RUNNER.test([name, ...args].join(" ")) && !args.some((word) => /^--(?:test-)?timeout(=|$)/.test(word));
	});
}

/**
 * Scratch guidance belongs in the model-facing result, never in the blocking publish gate.
 */
export function installScratchAdvice(pi: ExtensionAPI) {
	pi.on("tool_result", (event, ctx) => {
		const { path, command } = event.input;
		const writes = event.toolName === "bash" ? typeof command === "string" && writesToTmp(command)
			: (event.toolName === "write" || event.toolName === "edit") && typeof path === "string" && TMP.test(toolPath(path, ctx.cwd));
		if (!writes) return;
		const text = "Scratch advice: put files in the project's captures/ directory and let programs use $TMPDIR, not /tmp.";
		return { content: [...event.content, { type: "text", text }], structuredContent: event.structuredContent };
	});
}

export function installToolGuard(pi: ExtensionAPI, options: ToolGuardOptions = {}) {
	if ((options.platform ?? process.platform) === "win32") return;
	installScratchAdvice(pi);
	const testTimeoutS = options.testTimeoutS ?? (Number(process.env.PI_TEST_TIMEOUT_S) || 1800);
	const state = reviewStateDir();
	pi.on("tool_call", (event: ToolCallEvent, ctx): ToolCallEventResult | undefined => {
		if (event.toolName !== "bash") return undefined;
		const input = event.input as { command: string; timeout?: number };
		const review = gateCheck(input.command, { cwd: ctx.cwd, dir: state });
		if (review) return { block: true, reason: review };
		if (input.timeout === undefined && needsTestTimeout(input.command)) input.timeout = testTimeoutS;
		return undefined;
	});
}
