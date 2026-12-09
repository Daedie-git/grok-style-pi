// Best-effort publish preflight: check the current branch in the tool's working directory, not shell refspecs.
import { gitText } from "./review-git.ts";
import { logOverride, reviewOutcomes, reviewRepo, reviews } from "./review-record.ts";

export interface GateContext {
	dir: string;
	cwd: string;
	/** Compatibility check for clients that previously kept per-session freshness records. */
	freshness?(command: string): string | undefined;
}

// Keep a quoted skip reason together, even if it contains a shell separator. The rest is just keyword matching.
const SEGMENT = /(?:SIDECAR_REVIEW_SKIP=(?:'[^']*'|"[^"]*")|[^;\n&|])+/g;
const SKIP = /^\s*(?:env\s+)?SIDECAR_REVIEW_SKIP=(?:'([^']*)'|"([^"]*)"|([^\s'"]*))(?=\s|$)/;

function comparison(cwd: string) {
	const text = (...args: string[]) => gitText(cwd, args);
	const branch = text("symbolic-ref", "--quiet", "HEAD");
	if (!branch?.startsWith("refs/heads/")) throw new Error("switch to a branch before publishing");
	const key = `branch.${branch.slice("refs/heads/".length)}.sidecarReviewBase`;
	const configured = text("config", "--get", key);
	const upstream = configured === undefined ? text("for-each-ref", "--format=%(upstream:remotename)", branch) : undefined;
	const integration = configured ?? `refs/remotes/${upstream && upstream !== "." ? upstream : "origin"}/HEAD`;
	const ref = configured === undefined ? integration : configured && text("rev-parse", "--symbolic-full-name", "--verify", "--quiet", "--end-of-options", configured);
	const head = text("rev-parse", "--verify", "HEAD^{commit}");
	const tip = ref ? text("rev-parse", "--verify", "--quiet", `${ref}^{commit}`) : undefined;
	if (!head || !tip || ref === branch || tip === head) throw new Error(`cannot review HEAD against ${integration || "an empty integration ref"}; set ${key} to the intended integration branch (not HEAD or the current branch)`);
	const base = text("merge-base", "--all", tip, head);
	if (!base || base.includes("\n")) throw new Error(`no unique merge-base with ${integration}; set ${key} to the intended integration branch`);
	const status = text("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none");
	if (status === undefined) throw new Error("could not check working tree cleanliness");
	if (status) throw new Error("working tree is not clean; commit or stash first");
	const tree = text("rev-parse", "--verify", `${head}^{tree}`);
	if (!tree) throw new Error("cannot resolve the tree for HEAD");
	return { integration, base, tree };
}

/** Why a supported publish should be denied, or undefined when preflight passes. */
export function gateCheck(command: string, env: GateContext): string | undefined {
	if (!/push|create|\\/.test(command)) return undefined;
	const publications = (command.replace(/\\\r?\n/g, "").match(SEGMENT) ?? []).flatMap((segment) => {
		const skip = SKIP.exec(segment);
		const words: string[] = segment.slice(skip?.[0].length ?? 0).match(/[\w-]+/g) ?? [];
		const git = words.indexOf("git");
		const push = git >= 0 && words.some((word, i) => i > git && word === "push" && words[i - 1] !== "stash");
		if (!push && !/(?:^| )(?:gh pr create|glab mr create|az repos pr create)(?= |$)/.test(words.join(" "))) return [];
		return [{ mirror: push && words.includes("--mirror"), skip }];
	});
	if (!publications.length && !(env.freshness && /\bglab-bot\s+mr\s+create\b/.test(command))) return undefined;
	const { cwd, dir } = env;
	const repo = reviewRepo(cwd);
	if (!repo || gitText(cwd, ["config", "--type=bool", "--get", "sidecar.reviewGate"]) !== "true") return env.freshness?.(command);
	if (!publications.length) return undefined;

	const deny = (why: string) => `Sidecar review gate: ${why}. Review the full HEAD delta against the integration branch with \`sidecar diff <base>\` (or \`sidecar coop-review <base>\`) and get a ship verdict from every required reviewer. If an override is authorized, set SIDECAR_REVIEW_SKIP=<reason> and tell the user.`;
	if (publications.some(({ mirror }) => mirror)) return "Sidecar review gate: --mirror pushes every ref; publish the reviewed branch instead.";
	const reasons: string[] = [];
	for (const { skip } of publications) {
		if (!skip) continue;
		const reason = skip[1] ?? skip[2] ?? skip[3];
		if (!reason?.trim() || (skip[1] === undefined && /[$`]/.test(reason))) return deny("SIDECAR_REVIEW_SKIP needs a literal, non-empty reason");
		reasons.push(reason);
	}
	const requireReview = reasons.length !== publications.length;
	try {
		let outgoing: ReturnType<typeof comparison>;
		try { outgoing = comparison(cwd); }
		catch (error) {
			for (const reason of reasons) logOverride(dir, repo, undefined, { cwd, reason, unresolved: String(error) });
			if (requireReview) throw error;
			return undefined;
		}
		const all = reviews(dir, repo);
		const matches = all.filter(({ record }) => record.base === outgoing.base && record.tree === outgoing.tree);
		for (const reason of reasons) logOverride(dir, repo, matches[0]?.file, { cwd, reason, ...outgoing });
		if (!requireReview) return undefined;
		const base = `base ${outgoing.base} from ${outgoing.integration}, tree ${outgoing.tree}`;
		for (const { file, record } of matches) {
			const outcomes = reviewOutcomes(file, record);
			const blockers = [...outcomes.values()].flatMap(({ slot, verdict, report }) => verdict === "ship" ? [] : [`${slot} reported ${verdict ?? "no valid Verdict line"}; see ${report}`]);
			if (blockers.length) return deny(`${blockers.join("; ")} (${base})`);
			if (record.slots.every((slot) => outcomes.has(slot))) return undefined;
		}
		const why = matches.length ? "review pending" : all.length ? "stale review: no review matches the exact base and target tree" : "no review recorded";
		return deny(`${why} (${base})`);
	} catch (error) { return deny(error instanceof Error ? error.message : String(error)); }
}
