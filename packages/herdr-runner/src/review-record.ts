// One immutable review header and one atomic outcome per reviewer run. No Git refs point at the snapshot.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { gitText } from "./review-git.ts";

export interface ReviewRecord {
	repo: string;
	worktree: string;
	base: string;
	tree: string;
	label: string;
	diff: string;
	manifest: string[];
	/** Identifies the change on any base; missing for an empty change and on records from before it was stored. */
	change?: string;
	slots: string[];
	created: number;
	parent?: string;
	/** A Pi-only fix check, bound to the exact reports it received from the paired review and subsequent checks. */
	fix?: { pair: string; history: string; open: string[] };
	round: number;
}

export interface ReviewRequest {
	/** Absolute path to the review header (its filename is the review ID). */
	file: string;
	started: number;
}

type Verdict = "ship" | "fix-first" | "rethink";
interface Outcome {
	slot: string;
	agent: string;
	started: number;
	verdict: Verdict | null;
	report: string;
	rejections: string;
}

/** The common Git directory identifies a repository across linked worktrees. */
export function reviewRepo(cwd: string, env?: NodeJS.ProcessEnv): string | undefined {
	return gitText(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], env);
}

export function reviewStateDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.SIDECAR_STATE_DIR || join(homedir(), ".cache", "claude-sidecar");
}

function writeAtomic(path: string, data: object): void {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, JSON.stringify(data) + "\n");
		renameSync(temporary, path);
	} finally { rmSync(temporary, { force: true }); }
}

function reviewDir(state: string, repo: string): string {
	return join(state, "reviews", createHash("sha256").update(repo).digest("hex"));
}

export function createReview(state: string, record: ReviewRecord): string {
	const dir = reviewDir(state, record.repo);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${randomUUID()}.json`);
	writeAtomic(file, record);
	return file;
}

export const readReview = (file: string): ReviewRecord => JSON.parse(readFileSync(file, "utf8"));

function entries(dir: string): string[] {
	try { return readdirSync(dir).filter((entry) => entry.endsWith(".json")); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

function runs(file: string, record: ReviewRecord): Outcome[] {
	const dir = file.slice(0, -5);
	return entries(dir).map((name): Outcome => JSON.parse(readFileSync(join(dir, name), "utf8")))
		.filter(({ slot }) => record.slots.includes(slot))
		.sort((a, b) => a.started - b.started || (a.report < b.report ? -1 : a.report > b.report ? 1 : 0));
}

export function reviewOutcomes(file: string, record: ReviewRecord): Map<string, Outcome> {
	const outcomes = new Map<string, Outcome>();
	for (const outcome of runs(file, record)) outcomes.set(outcome.slot, outcome);
	return outcomes;
}

function standing(text: string): string[] {
	return [...text.matchAll(/^\s*(?:[-*]\s+)?`?(R\d+): *stands\b/gm)].map((match) => match[1]);
}

function settled(text: string, open: string[]): boolean {
	const [verdict, disposition] = text.split(/\r?\n/, 2);
	return verdict.trimEnd() === "Verdict: ship" && (!open.length || disposition === `Settled: ${open.join(" ")}`)
		&& !standing(text).length;
}

/** Include original reports even after a rejection changes a vote. Recompute at publication so a late answer cannot be lost. */
export function fixContext(parent: string, repo: string, worktree: string, pi: string) {
	const chain: Array<{ file: string; record: ReviewRecord }> = [];
	const seen = new Set<string>();
	const reports: string[] = [], open: string[] = [];
	const hash = createHash("sha256");
	let pair = parent;
	for (;;) {
		if (seen.has(pair)) throw new Error("cyclic fix review history");
		seen.add(pair);
		const record = readReview(pair);
		if (record.repo !== repo || record.worktree !== worktree || record.slots[0] !== pi || record.slots.length !== (record.fix ? 1 : 2)) throw new Error("fix check needs its original paired review");
		chain.unshift({ file: pair, record });
		if (!record.fix) break;
		if (!record.parent) throw new Error("missing fix review parent");
		pair = record.parent;
	}
	for (const [index, { file, record }] of chain.entries()) {
		const outcomes = runs(file, record);
		for (const [i, slot] of record.slots.entries()) {
			const votes = outcomes.filter((vote) => vote.slot === slot);
			if (!votes.length || votes.some((vote) => vote.agent !== (i ? "claude" : "pi")) || (!index && (!votes[0].verdict || !votes.at(-1)?.verdict))) {
				throw new Error(`missing reviewer or verdict for ${slot}; complete the paired review before checking fixes`);
			}
		}
		const checked = record.fix?.history === hash.copy().digest("hex");
		for (const vote of outcomes) {
			const text = readFileSync(vote.report, "utf8");
			if (checked && vote === outcomes.at(-1) && vote.verdict === "ship" && settled(text, record.fix!.open)) open.length = 0;
			hash.update(JSON.stringify([file, vote, text]));
			const id = `F${reports.length + 1}`;
			reports.push(`${id} (${vote.agent}, ${vote.verdict ?? "no verdict"}): ${vote.report}`);
			// A standing rejection remains open even if the reviewer also wrote ship.
			const findings = standing(text);
			if (vote.verdict !== "ship") {
				findings.push(...[...text.matchAll(/^### (\d+)\.\s/gm)].map((match) => match[1]));
				if (!findings.length) open.push(id); // Free-form reports need a whole-report disposition.
			}
			open.push(...findings.map((finding) => `${id}.${finding}`));
		}
	}
	return { fix: { pair, history: hash.digest("hex"), open: [...new Set(open)] }, reports };
}

export function checkFix(record: ReviewRecord, vote: Outcome): void {
	if (!record.parent || record.slots.length !== 1 || vote.agent !== "pi") throw new Error("invalid fix reviewer or parent");
	const { fix } = fixContext(record.parent, record.repo, record.worktree, vote.slot);
	if (fix.pair !== record.fix?.pair || fix.history !== record.fix.history) throw new Error("prior review reports changed; check fixes again");
	const body = readFileSync(vote.report, "utf8");
	if (!settled(body, fix.open)) throw new Error(`unsettled findings; see ${vote.report}`);
}

/** Replay uses the original run ID and start time, so it cannot supersede a newer response. */
export function recordOutcome(request: ReviewRequest, slot: string, run: string, agent: string, report: string, body: string, rejections: string): void {
	const record = readReview(request.file);
	if (!record.slots.includes(slot)) throw new Error(`slot ${slot} is not a reviewer for ${request.file}`);
	const path = join(request.file.slice(0, -5), `${slot}-${run}.json`);
	const verdict = /^Verdict: (ship|fix-first|rethink)[ \t]*\r?(?:\n|$)/.exec(body)?.[1] as Verdict | undefined;
	mkdirSync(dirname(path), { recursive: true });
	const outcome: Outcome = { slot, agent, started: request.started, verdict: verdict ?? null, report, rejections };
	writeAtomic(path, outcome);
}

export function reviews(state: string, repo: string): Array<{ file: string; record: ReviewRecord }> {
	const dir = reviewDir(state, repo);
	return entries(dir).map((name) => {
		const file = join(dir, name);
		return { file, record: readReview(file) };
	}).sort((a, b) => b.record.created - a.record.created || b.file.localeCompare(a.file));
}

export function logOverride(state: string, repo: string, file: string | undefined, entry: object): void {
	const dir = file ? file.slice(0, -5) : reviewDir(state, repo);
	mkdirSync(dir, { recursive: true });
	appendFileSync(join(dir, "overrides.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
}
