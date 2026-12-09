// Shared preflight for supported direct Bash publish commands. It checks local refs, not the live remote.
import { statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { git, gitText } from "./review-git.ts";
import { logOverride, reviewOutcomes, reviewRepo, reviews } from "./review-record.ts";

interface Word { text: string; plain: boolean }
interface Publish {
	dir: string;
	kind: "git" | "gh" | "glab" | "az";
	args: Word[];
	skip?: Word;
	ambiguous: boolean;
}

/**
 * The directory each publishing command in a shell command line runs in: `git [global options] push`, `gh pr create`,
 * `glab mr create`, `az repos pr create`. Quotes, escapes, line continuations, `( ... )` subshell scope and literal
 * `cd DIR`/`git -C DIR` are followed. An unresolved directory retains the previous repo but marks the target ambiguous.
 * This is a command scanner, not a Bash interpreter; heredocs and shell state are not modeled.
 */
export function publications(command: string, start: string, home: string): Publish[] {
	const items: Array<Word[] | "(" | ")"> = [];
	let words: Word[] = [];
	let word = "", has = false, raw = false, quote = "";
	const endWord = () => { if (has) words.push({ text: word, plain: !raw }); word = ""; has = false; raw = false; };
	const endSegment = () => { endWord(); if (words.length) items.push(words); words = []; };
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
		else if (c === "(" || c === ")") { endSegment(); items.push(c); }
		else if (";&|\n".includes(c)) endSegment();
		else { if (c === "$" || c === "`" || (c === "~" && has)) raw = true; word += c; has = true; }
	}
	endSegment();
	const move = (dir: string, to: Word | undefined) => {
		if (to === undefined) return home;
		if (!to.plain || to.text === "-") return undefined;
		const next = resolve(dir, to.text.replace(/^~(?=\/|$)/, home));
		try { return statSync(next).isDirectory() ? next : undefined; } catch { return undefined; }
	};
	const found: Publish[] = [];
	const stack: Array<{ dir: string; uncertain: boolean }> = [];
	let dir = start, uncertain = false;
	for (const item of items) {
		if (item === "(") { stack.push({ dir, uncertain }); continue; }
		if (item === ")") { if (stack.length) ({ dir, uncertain } = stack.pop()!); continue; }
		let words = item, skip: Word | undefined, ambiguous = uncertain;
		while (words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0].text) || ["env", "command", "builtin"].includes(words[0].text))) {
			const { text, plain } = words[0];
			if (text.startsWith("SIDECAR_REVIEW_SKIP=")) skip = { text: text.slice("SIDECAR_REVIEW_SKIP=".length), plain };
			if (/^(GIT_|GH_REPO=|GLAB_|AZURE_DEVOPS_)/.test(text)) ambiguous = true;
			words = words.slice(1);
		}
		const name = basename(words[0]?.text ?? ""), rest = words.slice(1);
		if (name === "cd" || name === "pushd") {
			let i = 0;
			while (i < rest.length && /^-(?:-|[LPe@]+)$/.test(rest[i].text)) { if (rest[i++].text === "--") break; }
			const next = move(dir, rest[i]);
			uncertain = !next || (uncertain && !!rest[i] && !/^[/~]/.test(rest[i].text));
			dir = next ?? dir;
			continue;
		}
		if (name === "git") {
			let target = dir, i = 0;
			while (i < rest.length && rest[i].text.startsWith("-")) {
				const flag = rest[i++].text;
				if (flag === "-C") { const next = move(target, rest[i++]); ambiguous ||= !next; target = next ?? target; }
				else if (flag !== "--no-pager" && flag !== "-P") {
					ambiguous = true;
					if (["-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(flag)) i++;
				}
			}
			if (rest[i]?.text === "push") found.push({ dir: target, kind: "git", args: rest.slice(i + 1), skip, ambiguous });
		} else if (name === "gh" && rest[0]?.text === "pr" && rest[1]?.text === "create") {
			found.push({ dir, kind: "gh", args: rest.slice(2), skip, ambiguous });
		} else if (/^glab(-bot)?$/.test(name) && rest[0]?.text === "mr" && rest[1]?.text === "create") {
			found.push({ dir, kind: "glab", args: rest.slice(2), skip, ambiguous });
		} else if (name === "az" && rest[0]?.text === "repos" && rest[1]?.text === "pr" && rest[2]?.text === "create") {
			found.push({ dir, kind: "az", args: rest.slice(3), skip, ambiguous });
		}
	}
	return found;
}

interface Comparison { base: string; tree: string; destination: string }
export interface GateContext {
	dir: string;
	home: string;
	cwd: string;
	/** Compatibility check for clients that previously kept per-session freshness records. */
	freshness?(cwd: string, repo: string): string | undefined;
}
type Config = Map<string, Array<string | null>>;

const CONFIG_KEYS = "^(sidecar\\.reviewgate|remote\\..*\\.(url|pushurl|fetch|push|mirror)|remote\\.pushdefault|push\\.(default|followtags)|branch\\..*\\.(remote|pushremote|merge|gh-merge-base)|url\\..*\\.pushinsteadof)$";
const gitBool = (value: string | null | undefined) => value === null || /^(true|yes|on|[+-]?0*[1-9][0-9]*)$/i.test(value ?? "");
const last = (config: Config, key: string) => config.get(key)?.at(-1);
const branchName = (name: string) => name.replace(/^refs\/heads\//, "");
const branchRef = (name: string) => /^(?!-|refs\/|.*(?:\.\.|@\{|\/$))[^~^:?*\[\]\\\s]+$/.test(branchName(name));

function publishConfig(cwd: string): Config {
	const result = git(cwd, ["config", "--null", "--get-regexp", CONFIG_KEYS]);
	if (!result.ok && result.stderr) throw new Error(`cannot read Git configuration: ${result.stderr.trim()}`);
	const config: Config = new Map();
	for (const line of result.stdout.toString().split("\0").filter(Boolean)) {
		const n = line.indexOf("\n"), key = n < 0 ? line : line.slice(0, n);
		const values = config.get(key) ?? [];
		values.push(n < 0 ? null : line.slice(n + 1));
		config.set(key, values);
	}
	return config;
}

const PR_FLAGS: Record<Exclude<Publish["kind"], "git">, { base: string[]; source: string[]; switches: string[]; values: string[] }> = {
	gh: { base: ["--base", "-B"], source: ["--head", "-H"], switches: ["--draft", "-d", "--fill", "-f", "--fill-first", "--fill-verbose", "--no-maintainer-edit"], values: ["--title", "-t", "--body", "-b", "--body-file", "-F", "--assignee", "-a", "--label", "-l", "--milestone", "-m", "--project", "-p", "--reviewer", "-r"] },
	glab: { base: ["--target-branch", "-b"], source: ["--source-branch", "-s"], switches: ["--draft", "--fill", "--yes", "-y", "--remove-source-branch", "--squash-before-merge"], values: ["--title", "-t", "--description", "-d", "--assignee", "-a", "--label", "-l", "--milestone", "-m", "--reviewer"] },
	az: { base: ["--target-branch", "-t"], source: ["--source-branch", "-s"], switches: [], values: ["--title", "--description", "-d", "--draft", "--delete-source-branch", "--squash", "--auto-complete", "--output", "-o"] },
};

function comparison(publish: Publish, config: Config): Comparison {
	const { dir, kind } = publish;
	const refuse = (why: string): never => { throw new Error(`ambiguous publish target: ${why}`); };
	if (publish.ambiguous) refuse("use a literal directory and no repository-changing shell or Git options");
	const args = publish.args.map(({ text }) => text);
	const current = () => gitText(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]) || refuse("HEAD is detached; name the source branch");
	let source: string | undefined, target: string | undefined, remote: string | undefined;
	if (kind === "git") {
		const positional: string[] = [];
		let options = true;
		for (const [i, arg] of args.entries()) {
			if (!publish.args[i].plain) refuse("use a literal remote and refspec");
			if (options && arg === "--") { options = false; continue; }
			if (!options || !arg.startsWith("-")) positional.push(arg);
			else if (!/^(?:-u|-f|-q|-v|--set-upstream|--force|--force-with-lease(?:=.*)?|--quiet|--verbose|--porcelain|--no-verify|--dry-run)$/.test(arg)) refuse(`unsupported push option ${arg}; only a single branch update can be reviewed`);
		}
		if (positional.length > 2) refuse("only a single branch refspec can be reviewed");
		const [namedRemote, refspec] = positional;
		remote = namedRemote;
		const pushDefault = last(config, "push.default") ?? "simple";
		if (refspec) {
			const refs = refspec.replace(/^\+/, "").split(":");
			if (refs.length > 2 || !refs.every(branchRef) || (refs[0] === "HEAD" && !refs[1])) refuse("use a branch or HEAD:<destination-branch> refspec");
			if (!refs[1] && config.has(`remote.${remote}.push`)) refuse("the remote has push refspecs; state the destination explicitly");
			[source, target = source] = refs;
			if (!refs[1] && ["upstream", "tracking"].includes(pushDefault)) {
				const merges = config.get(`branch.${branchName(source)}.merge`);
				if (merges && (merges.length !== 1 || !merges[0]?.startsWith("refs/heads/"))) refuse("no unique branch destination; state it explicitly");
				target = merges?.[0] ?? target;
			}
		} else {
			const branch = current(), prefix = `branch.${branch}.`;
			const upstream = last(config, `${prefix}remote`);
			const merges = config.get(`${prefix}merge`);
			remote ??= last(config, `${prefix}pushremote`) ?? last(config, "remote.pushdefault") ?? upstream ?? undefined;
			if (!remote || remote !== upstream || merges?.length !== 1 || !merges[0]?.startsWith("refs/heads/")) refuse("no unique push upstream; name the remote and branch explicitly");
			source = branch;
			target = branchName(merges![0]!);
			if (config.has(`remote.${remote}.push`) || !["simple", "current", "upstream", "tracking"].includes(pushDefault) || (["simple", "current"].includes(pushDefault) && source !== target)) refuse("push configuration does not select exactly the upstream branch; name the refspec explicitly");
		}
		if (gitBool(last(config, `remote.${remote}.mirror`)) || gitBool(last(config, "push.followtags"))) refuse("configured mirror pushes or automatic tag updates are not reviewed");
	} else {
		if (kind === "gh" && process.env.GH_REPO) refuse("GH_REPO can select another repository; unset it and use the checkout");
		const flags = PR_FLAGS[kind];
		for (let i = 0; i < args.length; i++) {
			const arg = args[i], eq = arg.indexOf("="), flag = eq < 0 ? arg : arg.slice(0, eq);
			if (flags.switches.includes(arg)) continue;
			const isBase = flags.base.includes(flag), isSource = flags.source.includes(flag);
			if (!isBase && !isSource && !flags.values.includes(flag)) refuse(`unsupported ${kind} option ${flag}; run it from the repository with a literal source and target branch`);
			const value = eq < 0 ? args[++i] : arg.slice(eq + 1);
			if (!value) refuse(`missing value for ${flag}`);
			if (isBase || isSource) {
				if (!publish.args[i].plain || !branchRef(value) || (isBase ? target : source)) refuse(`use exactly one literal branch for ${flag}`);
				if (isBase) target = value; else source = value;
			}
		}
		source ??= current();
		const remotes = [...config.keys()].flatMap((key) => /^remote\.(.*)\.url$/.exec(key)?.[1] ?? []);
		if (remotes.length !== 1) refuse("the PR/MR repository is not unambiguous (the checkout must have one remote)");
		remote = remotes[0];
		if (!target) {
			if (kind === "gh" && last(config, `branch.${branchName(source)}.gh-merge-base`)) refuse("pass --base explicitly instead of using gh-merge-base configuration");
			const ref = gitText(dir, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
			const prefix = `refs/remotes/${remote}/`;
			target = ref?.startsWith(prefix) ? ref.slice(prefix.length) : refuse(`unknown default branch for ${remote}; pass the target branch explicitly`);
		}
	}
	const url = config.get(`remote.${remote}.url`), pushUrl = config.get(`remote.${remote}.pushurl`);
	if (url?.length !== 1 || (kind === "git" && pushUrl && (pushUrl.length !== 1 || pushUrl[0] !== url[0]))) refuse("use one named remote whose tracking refs describe the publish destination");
	if (kind === "git" && !pushUrl && [...config].some(([key, prefixes]) => key.startsWith("url.") && key.endsWith(".pushinsteadof") && prefixes.some((prefix) => prefix !== null && url?.[0]?.startsWith(prefix)))) refuse("pushInsteadOf redirects this remote; its tracking refs do not identify the push destination");
	if (!source || !target || !branchRef(source) || !branchRef(target)) return refuse("invalid source or target branch");
	const name = branchName(target);
	const destination = `${remote}/${name}`, tracking = `refs/remotes/${destination}`;
	const fetch = config.get(`remote.${remote}.fetch`) ?? [];
	const wildcard = `refs/heads/*:refs/remotes/${remote}/*`, mapping = fetch[0]?.replace(/^\+/, "");
	if (fetch.length !== 1 || (mapping !== wildcard && mapping !== `refs/heads/${name}:${tracking}`)) refuse(`cannot map ${destination} to a unique remote-tracking ref`);
	const local = kind === "git" && source === "HEAD" ? "HEAD" : `refs/heads/${branchName(source)}`;
	const sourceCommit = gitText(dir, ["rev-parse", "--verify", "--quiet", `${local}^{commit}`]) || refuse(`local source ${source} does not exist`);
	if (kind !== "git") {
		const head = branchName(source), remoteHead = `refs/remotes/${remote}/${head}`;
		if ((mapping !== wildcard && mapping !== `refs/heads/${head}:${remoteHead}`)
			|| gitText(dir, ["rev-parse", "--verify", "--quiet", `${remoteHead}^{commit}`]) !== sourceCommit) {
			refuse(`the local source does not match ${remote}/${head}; push or fetch the reviewed source first`);
		}
	}
	const base = gitText(dir, ["merge-base", "--all", tracking, sourceCommit]);
	if (!base || base.includes("\n")) return refuse(`${destination} has no unique merge-base with ${source}; fetch the destination or name the intended branch`);
	const tree = gitText(dir, ["rev-parse", "--verify", `${sourceCommit}^{tree}`]) || refuse(`cannot resolve the tree for ${source}`);
	return { base, tree, destination };
}

/** Why a supported publish should be denied, or undefined when preflight passes. */
export function gateCheck(command: string, env: GateContext): string | undefined {
	// No processes or filesystem reads for ordinary commands.
	if (!command.includes("push") && !command.includes("create") && !/["'\\]/.test(command)) return undefined;
	const reasons: string[] = [];
	for (const publish of publications(command, env.cwd, env.home)) {
		const { dir, skip } = publish;
		if (skip && (!skip.plain || !skip.text.trim())) { reasons.push("SIDECAR_REVIEW_SKIP needs a literal, non-empty reason"); continue; }
		const repo = reviewRepo(dir);
		if (!repo) continue;
		try {
			const config = publishConfig(dir);
			const optedIn = gitBool(last(config, "sidecar.reviewgate"));
			if (!optedIn && !skip) {
				const stale = env.freshness?.(dir, repo);
				if (stale) reasons.push(stale);
				continue;
			}
			let outgoing: Comparison;
			try { outgoing = comparison(publish, config); }
			catch (error) {
				if (!skip) throw error;
				logOverride(env.dir, repo, undefined, { kind: publish.kind, dir, reason: skip.text, unresolved: String(error) });
				continue;
			}
			const all = reviews(env.dir, repo);
			const matches = all.filter(({ record }) => record.base === outgoing.base && record.tree === outgoing.tree);
			if (skip) { logOverride(env.dir, repo, matches[0]?.file, { kind: publish.kind, dir, reason: skip.text, ...outgoing }); continue; }
			let completed: ReturnType<typeof reviewOutcomes> | undefined;
			for (const { file, record } of matches) {
				const outcomes = reviewOutcomes(file, record);
				if (record.slots.every((slot) => outcomes.has(slot))) { completed = outcomes; break; }
			}
			if (!completed) {
				const why = matches.length ? "review pending" : all.length ? "stale review: no review matches the exact base and target tree" : "no review recorded";
				reasons.push(`${outgoing.destination}: ${why} (base ${outgoing.base}, tree ${outgoing.tree})`);
				continue;
			}
			for (const { slot, verdict, report } of completed.values()) {
				if (verdict !== "ship") reasons.push(`${outgoing.destination}: ${slot} reported ${verdict ?? "no valid Verdict line"}; see ${report}`);
			}
		} catch (error) { reasons.push(`${dir}: ${error instanceof Error ? error.message : String(error)}`); }
	}
	if (!reasons.length) return undefined;
	return `Sidecar review gate: ${reasons.join("; ")}. Review the full branch delta with \`sidecar diff <base>\` (or \`sidecar coop-review <base>\`) and get a ship verdict from every required reviewer. If an override is authorized, set SIDECAR_REVIEW_SKIP=<reason> and tell the user.`;
}
