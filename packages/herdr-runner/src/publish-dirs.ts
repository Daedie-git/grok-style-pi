// Tokenize simple shell commands and resolve literal working directories without running the shell.
import { statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";

interface Word { text: string; plain: boolean }
export interface Publication {
	dir: string;
	kind: "git" | "gh" | "glab" | "az";
	args: Word[];
	skip?: Word;
	problem?: string;
	legacy: boolean;
}

const WRAPPERS: Record<string, RegExp> = {
	env: /^(?:-[uCS]|--unset|--chdir|--split-string)$/,
	sudo: /^(?:-[uUgCDrtRTph]|--(?:user|other-user|group|close-from|chdir|role|type|chroot|command-timeout|prompt|host))$/,
	timeout: /^(?:-[ks]|--kill-after|--signal)$/,
	nice: /^(?:-n|--adjustment)$/,
	ionice: /^(?:-[cnptP]|--class|--classdata|--pid|--pgid|--uid)$/,
	nohup: /^$/,
	exec: /^-a$/,
	stdbuf: /^(?:-[ioe]|--input|--output|--error)$/,
	time: /^(?:-[fo]|--format|--output)$/,
	xargs: /^(?:-[aEILnPs]|--arg-file|--eof|--replace|--max-lines|--max-args|--max-procs|--max-chars|--delimiter|-d)$/,
};
const GIT_VALUES = /^(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix)$/;

/**
 * The directory each publishing command in a shell command line runs in: `git [global options] push`, `gh pr create`,
 * `glab mr create`. Quotes, escapes, line continuations, `( ... )` subshell scope, `cd DIR` and `git -C DIR` are
 * followed. A directory it cannot resolve (an expansion, `cd -`, a missing path) leaves the previous one, so an
 * unknown `cd` never moves the check away from a repository. Heredocs are not followed.
 */
export function publishDirs(command: string, start: string, home: string, depth = 0): Publication[] {
	if (depth > 8) return [];
	const items: Array<Word[] | "(" | ")"> = [];
	let words: Word[] = [];
	let word = "", has = false, raw = false, quote = "", redirect = false;
	const endWord = () => { if (has) { if (!redirect) words.push({ text: word, plain: !raw }); redirect = false; } word = ""; has = false; raw = false; };
	const endSegment = () => { endWord(); if (words.length) items.push(words); words = []; redirect = false; };
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (c === "\\" && command[i + 1] === "\n" && quote !== "'") { i++; continue; }
		if (quote) {
			if (c === quote) quote = "";
			else if (c === "\\" && quote === "\"" && i + 1 < command.length) word += command[++i];
			else { if (quote === "\"" && (c === "$" || c === "`")) raw = true; word += c; }
		} else if (c === "'" || c === "\"") { quote = c; has = true; }
		else if (c === "#" && !has) { while (i + 1 < command.length && command[i + 1] !== "\n") i++; }
		else if (c === "\\" && i + 1 < command.length) { word += command[++i]; has = true; }
		else if (/\s/.test(c) && c !== "\n") endWord();
		else if (c === "<" || c === ">" || (c === "&" && command[i + 1] === ">")) {
			if (/^\d+$/.test(word)) { word = ""; has = false; }
			endWord();
			while (i + 1 < command.length && /[<>&|]/.test(command[i + 1])) i++;
			redirect = true;
		}
		else if (c === "(" || c === ")") { endSegment(); items.push(c); }
		else if (";&|\n".includes(c)) endSegment();
		else { if ("$`*?[{".includes(c) || (c === "~" && has)) raw = true; word += c; has = true; }
	}
	endSegment();
	const move = (dir: string, to: Word | undefined) => {
		if (!to?.plain || to.text === "-") return undefined;
		const next = resolve(dir, to.text.replace(/^~(?=\/|$)/, home));
		try { return statSync(next).isDirectory() ? next : undefined; } catch { return undefined; }
	};
	const found: Publication[] = [];
	const stack: Array<{ dir: string; uncertain: boolean }> = [];
	let dir = start, uncertain = false;
	for (const item of items) {
		if (item === "(") { stack.push({ dir, uncertain }); continue; }
		if (item === ")") { if (stack.length) ({ dir, uncertain } = stack.pop()!); continue; }
		let i = 0, target = dir, skip: Word | undefined, problem: string | undefined, legacy = true, unknownDir = uncertain;
		const changeDir = (word: Word | undefined) => {
			const next = move(target, word);
			unknownDir = !next || (unknownDir && !isAbsolute(word!.text) && !word!.text.startsWith("~/"));
			target = next ?? target;
		};
		const nested = (word: Word, why?: string) => {
			for (const publish of publishDirs(word.text, target, home, depth + 1)) found.push({
				...publish, legacy: false, skip: publish.skip ?? skip,
				problem: publish.problem ?? problem ?? why ?? (unknownDir ? "the publication directory is not literal" : undefined),
			});
		};
		for (; i < item.length; i++) {
			const { text, plain } = item[i], name = basename(text);
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) {
				if (text.startsWith("SIDECAR_REVIEW_SKIP=")) skip = { text: text.slice("SIDECAR_REVIEW_SKIP=".length), plain };
				if (/^(?:GIT_DIR|GIT_WORK_TREE|GIT_NAMESPACE|GIT_CONFIG(?:_\w+)?)=/.test(text)) problem ??= `${text.split("=")[0]} overrides the Git repository or configuration`;
				continue;
			}
			if (["command", "builtin"].includes(name)) { if (item[i + 1]?.text === "--") i++; continue; }
			const takesValue = Object.hasOwn(WRAPPERS, name) && WRAPPERS[name];
			if (!takesValue) break;
			legacy &&= text === "env";
			while (item[i + 1]?.text.startsWith("-")) {
				const option = item[++i];
				legacy = false;
				if (option.text === "--") break;
				const value = takesValue.test(option.text) ? item[++i] : undefined;
				if ((name === "env" && /^(-C|--chdir(?:=|$))/.test(option.text)) || (name === "sudo" && /^(-D|--chdir(?:=|$))/.test(option.text))) {
					changeDir(value ?? { ...option, text: option.text.replace(/^(?:-[CD]|--chdir=)/, "") });
				}
				if (name === "env" && /^(-S|--split-string(?:=|$))/.test(option.text)) {
					const script = value ?? { ...option, text: option.text.replace(/^(?:-S|--split-string=)/, "") };
					const tail = item.slice(i + 1);
					const text = [script.text, ...tail.map((word) => `'${word.text.replaceAll("'", "'\\''")}'`)].join(" ");
					nested({ ...script, text }, !script.plain || tail.some((word) => !word.plain) ? "env split-string may change the publication arguments" : undefined);
					i = item.length;
				}
			}
			if (name === "timeout") i++;
			if (name === "xargs") problem ??= "xargs supplies publication arguments dynamically";
		}
		const executable = item[i];
		const name = basename(executable?.text ?? ""), rest = item.slice(i + 1);
		legacy &&= name === executable?.text;
		if (name === "sh" || name === "bash") {
			for (let n = 0; /^[+-]/.test(rest[n]?.text ?? "") && rest[n].text !== "--"; n++) {
				const { text } = rest[n];
				if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(text)) {
					const script = rest[n + 1];
					if (script) nested(script, script.plain ? undefined : "shell script expands publication arguments dynamically");
					break;
				}
				if (/^[+-][oO]$|^--(?:init-file|rcfile)$/.test(text)) n++;
			}
			continue;
		}
		if (name === "eval" || (executable && !executable.plain && /[$`]/.test(executable.text))) {
			const why = "dynamic command does not prove that it publishes HEAD";
			for (const word of rest) if (/push|create/.test(word.text)) nested(word, why);
			const literal = rest.findIndex(({ text }) => /^(?:git|gh|glab(?:-bot)?|az)$/.test(basename(text)));
			if (literal >= 0) nested({ text: rest.slice(literal).map(({ text }) => text).join(" "), plain: true }, why);
			continue;
		}
		if (name === "cd" || name === "pushd") {
			let n = 0;
			while (/^-(?:-|[LPe@]+)$/.test(rest[n]?.text ?? "")) if (rest[n++].text === "--") break;
			changeDir(rest[n] ?? { text: home, plain: true });
			dir = target;
			uncertain = unknownDir;
			continue;
		}
		const emit = (kind: Publication["kind"], args: Word[]) => found.push({
			dir: target, kind, args,
			skip, legacy, problem: problem ?? (unknownDir ? "the publication directory is not literal" : undefined),
		});
		if (name === "git") {
			let n = 0;
			while (rest[n]?.text.startsWith("-")) {
				const option = rest[n++], value = GIT_VALUES.test(option.text) ? rest[n++] : undefined;
				if (option.text === "-C") changeDir(value);
				else if (option.text === "-c" && value?.plain && /^(?:(?:color|advice)\.[^=]+|push\.autoSetupRemote)=/i.test(value.text)) continue;
				else if (!/^(?:--no-pager|--paginate|-P|-p|--no-optional-locks)$/.test(option.text)) problem ??= `${option.text.split("=")[0]} changes Git invocation; use an ordinary HEAD push`;
			}
			if (rest[n]?.text === "push") emit("git", rest.slice(n + 1));
		} else if (name === "gh" && rest[0]?.text === "pr" && rest[1]?.text === "create") emit("gh", rest.slice(2));
		else if (/^glab(-bot)?$/.test(name) && rest[0]?.text === "mr" && rest[1]?.text === "create") emit("glab", rest.slice(2));
		else if (name === "az" && rest[0]?.text === "repos" && rest[1]?.text === "pr" && rest[2]?.text === "create") { legacy = false; emit("az", rest.slice(3)); }
	}
	return found;
}
