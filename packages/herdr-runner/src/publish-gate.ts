// Best-effort publish preflight: accept only the reviewed HEAD of the resolved checkout.
import { homedir } from "node:os";
import { publishDirs, type Publication } from "./publish-dirs.ts";
import { gitText, treeManifest } from "./review-git.ts";
import { logOverride, readReview, requirePair, reviewOutcomes, reviewRepo, reviews, type ReviewRecord } from "./review-record.ts";

export interface GateContext {
	dir: string;
	cwd: string;
	home?: string;
	/** Compatibility check for clients that previously kept per-session freshness records. */
	freshness?(cwd: string, repo: string): string | undefined;
}

const HEADS = "refs/heads/";
const PUSH_OPTIONS = /^(?:-[uvfq]+|--(?:set-upstream|force|force-with-lease(?:=.*)?|force-if-includes|follow-tags|quiet|verbose|porcelain|atomic|no-atomic|no-verify|dry-run|progress))$/;
const PR_SOURCE = /^--(?:head|source-branch)(?:=|$)/;
const PR_VALUES = /^(?:--(?:base|target-branch|title|body|body-file|description|assignee|label|milestone|project|reviewer|output)|-[BtbFalmpro]|-d)$/;

function assertHeadOnly({ kind, args, dir }: Publication, branch: string): void {
	const name = branch.slice(HEADS.length);
	const refuse = (why: string): never => { throw new Error(`${why}; the review gate covers only HEAD (${name})`); };
	if (kind === "git") {
		const positional: string[] = [];
		let options = true;
		for (let i = 0; i < args.length; i++) {
			const { text, plain } = args[i];
			if (!plain) refuse("dynamic Git push arguments are refused");
			if (options && text === "--") { options = false; continue; }
			if (options && (text === "-o" || text === "--push-option")) {
				if (!args[++i]?.plain) refuse(`${text} requires a literal push-option value`);
			} else if (options && text.startsWith("--push-option=")) continue;
			else if (options && text.startsWith("-")) {
				if (!PUSH_OPTIONS.test(text)) refuse(`Git push option ${text.split("=")[0]} is refused`);
			} else positional.push(text);
		}
		if (positional.length > 2) refuse("more than one Git push refspec is refused");
		const refspec = positional[1];
		if (refspec !== undefined) {
			const [source, destination, ...extra] = refspec.replace(/^\+/, "").split(":");
			if (!["HEAD", name, branch].includes(source) || destination === "" || extra.length) refuse(`Git push refspec ${refspec || "(empty)"} is not a single HEAD refspec`);
		}
		const configured = gitText(dir, ["config", "--get-regexp", "^(push\\.default|remote\\..*\\.(mirror|push))$"]) ?? "";
		if (configured.split("\n").some((line) => /^remote\..*\.mirror(?:\s|$)/.test(line) && !/\s(?:false|no|off|0)$/i.test(line))) refuse("Git remote mirror configuration is refused");
		if (refspec === undefined && /^(?:push\.default[ \t]+matching|remote\..*\.push(?:[ \t]|$))/m.test(configured)) refuse("configured push refspecs or push.default=matching need an explicit HEAD refspec");
		return;
	}
	let seen = false;
	for (let i = 0; i < args.length; i++) {
		const { text, plain } = args[i];
		if (!plain) refuse("dynamic PR/MR options are refused");
		if (PR_SOURCE.test(text) || text.startsWith(kind === "gh" ? "-H" : "-s")) {
			const equal = text.indexOf("=");
			const source = equal >= 0 ? text.slice(equal + 1) : text.startsWith("--") || text.length === 2 ? args[++i]?.text : text.slice(2);
			if (seen) refuse("more than one PR/MR source option is refused");
			if (!source || ![name, branch].includes(source) || !args[i]?.plain) refuse(`PR/MR source ${source || "(missing)"} is not the current branch`);
			seen = true;
		} else if (PR_VALUES.test(text) && (text !== "-d" || kind !== "gh")) i++;
		else if (/^-[^-].+/.test(text)) refuse(`combined PR/MR option ${text} is refused`);
	}
	// The PR opens from where the branch is pushed (pushRemote / remote.pushDefault), not where it was forked from.
	const pushed = gitText(dir, ["for-each-ref", "--format=%(push:remotename)", branch]);
	const upstream = gitText(dir, ["for-each-ref", "--format=%(upstream:remotename)", branch]);
	const remote = pushed && pushed !== "." ? pushed : upstream && upstream !== "." ? upstream : gitText(dir, ["remote"]);
	const head = gitText(dir, ["rev-parse", "--verify", "HEAD^{commit}"]);
	if (!head || !remote || remote.includes("\n") || gitText(dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${name}^{commit}`]) !== head) {
		refuse("the PR/MR source does not match local HEAD; push the reviewed HEAD first");
	}
}

function comparison(cwd: string, branch: string) {
	const text = (...args: string[]) => gitText(cwd, args);
	const key = `branch.${branch.slice(HEADS.length)}.sidecarReviewBase`;
	const configured = text("config", "--get", key);
	const upstream = configured === undefined ? text("for-each-ref", "--format=%(upstream:remotename)", branch) : undefined;
	const integration = configured ?? `refs/remotes/${upstream && upstream !== "." ? upstream : "origin"}/HEAD`;
	const ref = configured === undefined ? integration : configured && text("rev-parse", "--symbolic-full-name", "--verify", "--quiet", "--end-of-options", configured);
	const head = text("rev-parse", "--verify", "HEAD^{commit}");
	const tip = ref ? text("rev-parse", "--verify", "--quiet", `${ref}^{commit}`) : undefined;
	if (!head || !tip || ref === branch || tip === head) throw new Error(`cannot review HEAD against ${integration || "an empty integration ref"}; set ${key} to the intended integration branch (not HEAD or the current branch)`);
	const base = text("merge-base", "--all", tip, head);
	if (!base || base.includes("\n")) throw new Error(`no unique merge-base with ${integration}; set ${key} to the intended integration branch`);
	const tree = text("rev-parse", "--verify", `${head}^{tree}`);
	if (!tree) throw new Error("cannot resolve the tree for HEAD");
	return { integration, base, tree };
}

const sameTree = ({ base, tree }: { base: string; tree: string }) => (record: ReviewRecord) => record.base === base && record.tree === tree;

/** Selects reviews of the same base and tree, or of the same change on another base, as after a rebase or merge. */
function coversChange(cwd: string, outgoing: { base: string; tree: string }): (record: ReviewRecord) => boolean {
	const manifest = treeManifest(cwd, outgoing.base, outgoing.tree);
	if (!manifest) throw new Error("Git cannot compare HEAD with its base, so earlier reviews of this change cannot be found");
	const { change } = manifest, exact = sameTree(outgoing);
	return (record) => exact(record) || (change !== undefined && record.change === change);
}

/** Why a supported publish should be denied, or undefined when preflight passes. */
export function gateCheck(command: string, env: GateContext): string | undefined {
	if (!/push|create|["'\\]/.test(command)) return undefined;
	const deny = (why: string) => `Sidecar review gate: ${why}. Review the full HEAD delta against the integration branch. If the pair covered less, run \`sidecar coop-review <base>\`; otherwise use \`sidecar diff <base>\` for fixes. Get a ship verdict from every required reviewer. If a review override is authorized, set SIDECAR_REVIEW_SKIP=<reason> and tell the user.`;
	const publications = publishDirs(command, env.cwd, env.home ?? homedir());
	if (!publications.length) return undefined;
	const gitEnvironment = Object.fromEntries(Object.keys(process.env).filter((key) => /^(?:GIT_DIR|GIT_WORK_TREE|GIT_NAMESPACE|GIT_CONFIG(?:_\w+)?)$/.test(key)).map((key) => [key, undefined]));
	for (const publish of publications) {
		const { dir: cwd, skip } = publish;
		try {
			if (gitText(cwd, ["config", "--type=bool", "--get", "sidecar.reviewGate"], gitEnvironment) !== "true") {
				if (publish.legacy && !skip && env.freshness) {
					const repo = reviewRepo(cwd), stale = repo && env.freshness(cwd, repo);
					if (stale) return deny(stale);
				}
				continue;
			}
			const repo = reviewRepo(cwd, gitEnvironment);
			if (!repo) continue;
			if (publish.problem) return deny(`${cwd}: ${publish.problem}; the publication must resolve to HEAD`);
			if (Object.keys(gitEnvironment).length) return deny(`${cwd}: ${Object.keys(gitEnvironment).join(", ")} overrides Git's repository or configuration`);
			const branch = gitText(cwd, ["symbolic-ref", "--quiet", "HEAD"]);
			if (!branch?.startsWith(HEADS)) return deny(`${cwd}: switch to a branch before publishing`);
			assertHeadOnly(publish, branch);
			const reason = skip?.text.trim();
			if (skip && (!skip.plain || !reason)) return deny("SIDECAR_REVIEW_SKIP needs a literal, non-empty reason");
			let outgoing: ReturnType<typeof comparison>;
			try { outgoing = comparison(cwd, branch); }
			catch (error) {
				if (!reason) throw error;
				logOverride(env.dir, repo, undefined, { cwd, reason, unresolved: String(error) });
				continue;
			}
			const all = reviews(env.dir, repo);
			if (reason) {
				const exact = sameTree(outgoing);
				logOverride(env.dir, repo, all.find(({ record }) => exact(record))?.file, { cwd, reason, ...outgoing });
				continue;
			}
			const covers = coversChange(cwd, outgoing);
			const matches = all.filter(({ record }) => covers(record));
			const base = `base ${outgoing.base} from ${outgoing.integration}, tree ${outgoing.tree}`;
			const outcomes = matches.map(({ file, record }) => ({ record, bySlot: reviewOutcomes(file, record) }));
			const approved = outcomes.findIndex(({ record, bySlot }) => {
				if (!record.slots.length || !record.slots.every((slot) => bySlot.get(slot)?.verdict === "ship")) return false;
				if (record.fix) {
					const pair = readReview(record.fix.pair);
					if (pair.repo !== repo || pair.worktree !== record.worktree || pair.slots[0] !== record.slots[0] || bySlot.get(pair.slots[0])?.agent !== "pi") return false;
					requirePair(record.fix.pair, pair);
				}
				return true;
			});
			// An older capture can still get a verdict, such as an answered question. It counts unless every approval was requested later.
			const since = Math.min(...[...outcomes[approved]?.bySlot.values() ?? []].map(({ started }) => started));
			const blockers = outcomes.flatMap(({ bySlot }, index) => [...bySlot.values()]
				.filter(({ verdict, started }) => verdict !== "ship" && (approved < 0 || index < approved || started >= since))
				.map(({ slot, verdict, report }) => `${slot} reported ${verdict ?? "no valid Verdict line"}; see ${report}`));
			if (blockers.length) return deny(`${blockers.join("; ")} (${base})`);
			if (approved < 0) {
				const why = matches.length ? "review pending" : all.length ? "stale review: no review matches the outgoing change" : "no review recorded";
				return deny(`${why} (${base})`);
			}
		} catch (error) { return deny(`${cwd}: ${error instanceof Error ? error.message : String(error)}`); }
	}
	return undefined;
}
