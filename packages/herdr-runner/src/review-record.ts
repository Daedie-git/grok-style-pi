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

export function reviewOutcomes(file: string, record: ReviewRecord): Map<string, Outcome> {
	const dir = file.slice(0, -5);
	const outcomes = new Map<string, Outcome>();
	for (const name of entries(dir)) {
		const outcome: Outcome = JSON.parse(readFileSync(join(dir, name), "utf8"));
		if (!record.slots.includes(outcome.slot)) continue;
		const prior = outcomes.get(outcome.slot);
		if (!prior || outcome.started > prior.started || (outcome.started === prior.started && outcome.report > prior.report)) outcomes.set(outcome.slot, outcome);
	}
	return outcomes;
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
