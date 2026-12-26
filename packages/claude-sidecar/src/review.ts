// Plan and diff reviews, and the record of what a diff review covered (read by `unreviewed` and the push gate).
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { changeManifest, git, gitText, toplevel, treeManifest, workingTree, type Manifest } from "../herdr-runner/src/review-git.ts";
import { createReview, readReview, requirePair, reviewOutcomes, reviewRepo, reviewRuns, reviews, type ReviewRecord } from "../herdr-runner/src/review-record.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
// Bash hashed the path with its newline; the digest names the record, so it stays.
const repoKey = (root: string) => sha256(`${root}\n`).slice(0, 12);
const byBytes = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function planPrompt(file: string, context: string | undefined): string {
	return `# Plan review

Review the plan in \`${file}\` before implementation starts.


Look for: wrong assumptions about the existing code, missing steps or cases, ownership/lifecycle/concurrency problems, conflicts with ADRs and documented contracts, ordering mistakes, and simpler alternatives that would clearly be better. Verify claims against the repository.

Flag every claim about performance, cost or frequency (a speedup, frame time, memory, "hot path", "rarely happens") that cites no measurement, profile or capture, and name the measurement that would settle it.

## Context from Claude
${context || "(none)"}`;
}

interface DiffOptions {
	cwd: string;
	base: string;
	slots: string[];
	dir: string;
	parent?: string;
	warn(text: string): void;
}

/** Capture once, then use the same tree for the report, record and legacy freshness check. */
export function captureDiff({ cwd, base: ref, slots, dir, parent, warn }: DiffOptions): string {
	if (ref.includes("..")) throw new Error(`diff takes a single base ref, not a range (${ref}). Use: sidecar diff ${ref.split("..")[0]} CONTEXT; it reviews that base through the working tree`);
	const worktree = toplevel(cwd), repo = reviewRepo(cwd);
	if (!worktree || !repo) throw new Error("not a git repository");
	const commit = (name: string) => gitText(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`]);
	const requested = commit(ref), head = commit("HEAD");
	if (!requested) throw new Error(`unknown base: ${ref}`);
	if (!head) throw new Error("HEAD has no commit");
	const base = gitText(cwd, ["merge-base", "--all", requested, head]);
	if (!base || base.includes("\n")) throw new Error(`${ref} and HEAD do not have a unique merge-base`);
	const label = base === requested ? ref : `${ref} (merge-base ${base.slice(0, 12)})`;
	if (base !== requested) warn(`sidecar: ${ref} is not an ancestor of HEAD; reviewing changes since their merge-base ${base.slice(0, 12)}\n`);
	const tree = workingTree(worktree, dir);
	const manifest = tree && treeManifest(worktree, base, tree);
	if (!tree || !manifest) throw new Error("could not capture the working tree; not recorded as covering it");

	const branch = gitText(cwd, ["symbolic-ref", "--quiet", "HEAD"]) ?? "";
	let fix: ReviewRecord["fix"];
	if (slots.length === 1) {
		const all = reviews(dir, repo).filter(({ record }) => record.worktree === worktree);
		const pairs = all.filter(({ record }) => record.slots.length === 2);
		const latest = (slot: string) => pairs.find(({ record }) => record.branch === branch && record.slots.includes(slot));
		const pair = latest(slots[0]);
		if (!pair && pairs.some(({ record }) => record.slots.includes(slots[0]))) throw new Error(`this slot reviewed another branch or has no recorded branch; run sidecar coop-review ${ref} here`);
		if (pair) {
			const pi = pair.record.slots[0];
			if (latest(pi) !== pair) throw new Error(`Pi slot ${pi} has a newer paired review; use that slot or run sidecar coop-review ${ref}`);
			requirePair(pair.file, pair.record);
			if (!contains(worktree, base, pair.record.base)) throw new Error(`the paired review may have covered less than this base; run sidecar coop-review ${ref}`);
			slots = [pi];
			fix = { pair: pair.file };
			parent = all.find(({ file, record }) => record.fix?.pair === pair.file && reviewOutcomes(file, record).get(slots[0])?.verdict)?.file ?? pair.file;
		}
	}
	const previous = parent && readReview(parent);
	const followup = previous && previous.worktree === worktree && (fix || previous.base === base) ? previous : undefined;
	const diffTrees = (before: string) => git(worktree, ["-c", "diff.relative=false", "diff", "--patch", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--submodule=short", before, tree]);
	const full = diffTrees(base);
	if (!full.ok) throw new Error(`could not diff the captured tree: ${full.stderr}`);
	const delta = followup && diffTrees(followup.tree);
	if (fix && !delta?.ok) throw new Error("cannot capture the exact fix delta from the previous review");
	mkdirSync(join(dir, "requests"), { recursive: true });
	const diff = join(dir, "requests", `${randomUUID()}.diff`);
	writeFileSync(diff, Buffer.concat([
		Buffer.from(`# Commits since ${ref}\n`), git(cwd, ["log", "--oneline", `${base}..${head}`]).stdout,
		Buffer.from(`\n# Full diff: ${base}..${tree}\n`), full.stdout,
		...(delta?.ok ? [Buffer.from(`\n# Follow-up delta: ${followup!.tree}..${tree}\n`), delta.stdout] : []),
	]));
	return createReview(dir, { repo, worktree, base, tree, label, diff, manifest: manifest.lines, change: manifest.change, slots, created: Date.now(), parent: followup ? parent : undefined, round: followup ? followup.round + 1 : 0, branch, fix });
}

/** Whether `base` already holds what `old` brought, also after a squash merge. Otherwise a change since `base` can include commits that a review since `old` never saw. */
function contains(cwd: string, base: string, old: string): boolean {
	const merged = gitText(cwd, ["merge-tree", "--write-tree", base, old]);
	return merged !== undefined && merged === gitText(cwd, ["rev-parse", `${base}^{tree}`]);
}

export function diffPrompt(dir: string, record: ReviewRecord, context: string | undefined, rejections: string): string {
	const { diff, worktree: root, label, base: sha, tree } = record;
	const rejected = rejections
		? `\n## Findings Claude rejected earlier\nRe-check each against the captured change. Report one that still holds as a finding again. Add a section \`## Rejected findings re-check\` with one line per entry: \`R<n>: withdrawn\` or \`R<n>: stands\`, and the reason.\n${rejections}\n`
		: "";
	let scope = "The full diff is the change you are reviewing.";
	if (record.fix) {
		const prior = readReview(record.parent!), { pair } = record.fix;
		const reports = reviews(dir, record.repo).reverse().filter(({ file, record }) => file === pair || record.fix?.pair === pair)
			.flatMap(({ file, record }) => reviewRuns(file, record).map((vote) => `${vote.agent}: ${vote.report}`));
		const absorbed = prior.base !== sha && contains(root, sha, prior.base) ? " Merging the old base into the new base leaves the new base's tree unchanged." : "";
		scope = `Fix check: review the Follow-up delta (${prior.tree}..${tree}), affected callers and anything in the full change not covered by the last review (old base ${prior.base}, new base ${sha}).${absorbed} Read every report:\n${reports.join("\n")}\nGive each open finding of either reviewer a disposition with evidence. Never ship while one stands.`;
	}
	return `# Adversarial implementation review

Find bugs in the change in \`${diff}\` (repository: \`${root}\`, base \`${label}\`, commit \`${sha}\`, target tree \`${tree}\`).

${scope} Inspect captured file contents with \`git show ${tree}:<path>\` rather than trusting a mutable working tree. Inspect binary changes and submodule pointer changes explicitly; use the object IDs in the diff and say when you could not verify them.

Start the report with exactly one of \`Verdict: ship\`, \`Verdict: fix-first\`, or \`Verdict: rethink\`, then keep the usual human-readable verdict heading.

Read the assigned changes, surrounding code and affected callers. Hunt for real defects: logic errors, broken invariants, lifecycle and ownership mistakes, races, missed error paths, edge inputs, stale callers, and behaviour that contradicts the intent below or earlier agreed decisions. When the repository has rules for code (its agent instructions, the documents they route to, a code-review skill), check every file in scope against them thoroughly; a broken rule needs no failure scenario, so quote the rule and the line. Give every other finding a concrete failure scenario. Skip formatting the repository's rules do not require.

Give each finding an evidence status: \`reproduced\` (quote the command and its output; run the existing tests or a short script when that is the cheapest proof), \`statically supported\` (cite the code and the reasoning that establishes the defect), or \`inconclusive\` (the concern, the evidence, and the missing check).

Give each finding an origin: \`introduced\` when the change adds or exposes it, \`pre-existing\` when the same defect exists at the base (check with \`git show ${sha}:<path>\`). Put pre-existing findings last, under \`## Pre-existing (not blocking)\`, and only when the change makes them more reachable or they defeat its intent.
${rejected}

## Intent and context from Claude
${context || "(none)"}`;
}

/** For repos that did not opt in, keep the old per-pane, per-worktree freshness rule. */
export function freshnessBaseline(dir: string, owner: string, root: string, repo: string): ReviewRecord | string | undefined {
	for (const { file, record } of reviews(dir, repo)) {
		if (record.worktree !== root || !record.slots.some((slot) => slot === owner || slot.startsWith(`${owner}-`))) continue;
		if (reviewOutcomes(file, record).size) return record;
	}
	return latestReviewedFile(dir, owner, root);
}

/** The newest diff review of a repository from any slot of this Claude pane. */
function latestReviewedFile(dir: string, owner: string, root: string): string | undefined {
	const pattern = new RegExp(`^${owner.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:-.*)?\\.reviewed\\.${repoKey(root)}$`);
	let latest: { file: string; time: number } | undefined;
	let names: string[] = [];
	try { names = readdirSync(dir); } catch {}
	for (const name of names) {
		if (!pattern.test(name)) continue;
		const file = join(dir, name);
		const stat = statSync(file);
		if (stat.size > 0 && (!latest || stat.mtimeMs > latest.time)) latest = { file, time: stat.mtimeMs };
	}
	return latest?.file;
}

export interface Unreviewed { text: string; code: 0 | 1 }

/** Compares the working tree with a review record; throws Error with the launcher's message when it cannot. */
export function unreviewedSince(cwd: string, baseline: ReviewRecord | string | undefined, tmp: string): Unreviewed {
	const manifest = (base: string): Manifest => {
		const result = changeManifest(cwd, base, tmp);
		if (!result) throw new Error("could not fingerprint the working tree");
		return result;
	};
	const recorded = typeof baseline === "string" && existsSync(baseline) ? readFileSync(baseline, "utf8") : baseline && typeof baseline !== "string" ? `base=${baseline.base}\n${baseline.manifest.join("\n")}` : "";
	if (!recorded) {
		const now = manifest("HEAD");
		if (!now.lines.length) return { text: "no changes, and no diff review recorded", code: 0 };
		return { text: `no diff review recorded for this repository; changed: ${now.lines.map((line) => line.split("\t")[0]).join(" ")}`, code: 1 };
	}
	const lines = recorded.split("\n");
	const base = lines[0].replace(/^base=/, "");
	if (!git(cwd, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).ok) throw new Error(`reviewed base ${base} no longer exists`);
	if (typeof baseline === "object" && baseline.change && baseline.label !== "HEAD") {
		// Git refs cannot contain spaces; label may append a merge-base annotation.
		const ref = baseline.label.split(" ")[0];
		const target = gitText(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
		const synced = target && gitText(cwd, ["merge-base", "--all", target, "HEAD"]);
		if (synced && synced !== base && !synced.includes("\n") && manifest(synced).change === baseline.change) {
			return { text: "nothing changed since the last diff review", code: 0 };
		}
	}
	const before = new Set(lines.slice(1).filter(Boolean));
	const now = new Set(manifest(base).lines);
	const changed = new Set<string>();
	for (const line of before) if (!now.has(line)) changed.add(line.split("\t")[0]);
	for (const line of now) if (!before.has(line)) changed.add(line.split("\t")[0]);
	if (!changed.size) return { text: "nothing changed since the last diff review", code: 0 };
	return { text: `changed since the last diff review: ${[...changed].sort(byBytes).join(" ")}`, code: 1 };
}
