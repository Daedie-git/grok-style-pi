// Slot state. The band reads the role, agent, machine, request and pending files.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ROLES } from "../hooks/global-options.ts";
import type { ReviewRequest } from "../herdr-runner/src/review-record.ts";
export { reviewStateDir as stateDir } from "../herdr-runner/src/review-record.ts";

export type Role = typeof ROLES[number];
export type Backend = "pi" | "claude";

/** Reviewers run on Claude's own model family; adversarial reviewers on the other. */
export const REVIEW_AGENTS: Partial<Record<Role, Backend>> = { reviewer: "claude", "adversarial-reviewer": "pi" };

export interface SlotRecord {
	/** Qualified runner agent ID: `<id>` or `<id>@<machine>`. */
	agentId: string;
	role: Role;
	agent: Backend;
	machine?: string;
	/** sha256 of the canonical role profile the conversation was started with. */
	profile?: string;
	/** sha256 of the request text in flight, for duplicate detection. */
	inflight?: string;
	/** Latest diff review in this conversation. */
	review?: string;
}

/**
 * Sidecars belong to the Claude pane, so slots survive /clear; numbered slots keep independent context. The name comes
 * from the pane alone: an inherited variable would give every session started from that environment the same slots.
 */
export function ownerName(env: NodeJS.ProcessEnv, host: "herdr" | "hc"): string {
	const id = host === "hc" ? `hc-${env.HC_TERMINAL_ID ?? ""}` : env.HERDR_PANE_ID ?? "";
	return `sc-${id.toLowerCase().replaceAll(":", "-")}`;
}

export function slotName(owner: string, slot: string): string {
	return slot === "1" ? owner : `${owner}-${slot}`;
}

function writeAtomic(path: string, text: string, retryReplacement = false): void {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, text);
		// Windows can transiently deny replacement while another process has the destination open.
		for (let attempt = 0; ; attempt++) {
			try {
				renameSync(temporary, path);
				return;
			} catch (error) {
				if (!retryReplacement || attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
			}
		}
	} catch (error) {
		try { rmSync(temporary, { force: true }); } catch {} // Keep the original write error.
		throw error;
	}
}

function readText(path: string): string | undefined {
	try { return readFileSync(path, "utf8").trim(); } catch { return undefined; }
}

interface RunReport {
	id: string;
	review?: ReviewRequest;
	/** Pending until the checked report is saved and final. Omitted for unchecked requests. */
	validation?: "pending" | "pass" | "fail";
}

export class SlotState {
	readonly dir: string;
	readonly name: string;
	constructor(dir: string, name: string) {
		this.dir = dir;
		this.name = name;
		mkdirSync(join(dir, "runner"), { recursive: true });
		mkdirSync(join(dir, "reports"), { recursive: true });
	}

	/** Its runs address their messages to Claude here. Unlike Claude's conversation, it survives /clear, and Pi never reads it. */
	get inbox(): string { return join(this.dir, this.name); }

	private path(suffix: string): string { return join(this.dir, `${this.name}${suffix}`); }

	read(): SlotRecord | undefined {
		const text = readText(join(this.dir, "runner", `${this.name}.json`));
		if (!text) return undefined;
		let record: SlotRecord;
		try { record = JSON.parse(text) as SlotRecord; } catch { return undefined; }
		// Slots recorded before the split: a pi reviewer is the adversarial one.
		if (record.role === "reviewer" && record.agent === "pi") record.role = "adversarial-reviewer";
		return record;
	}

	write(record: SlotRecord): void {
		writeAtomic(join(this.dir, "runner", `${this.name}.json`), JSON.stringify(record) + "\n");
		// The band shows role and backend from the launcher's files.
		writeAtomic(this.path(".role"), record.role + "\n");
		writeAtomic(this.path(".agent"), record.agent + "\n");
		if (record.machine) writeAtomic(this.path(".machine"), record.machine + "\n");
		else rmSync(this.path(".machine"), { force: true });
	}

	forget(): void {
		for (const suffix of [".role", ".agent", ".machine", ".pending", ".request.json"]) rmSync(this.path(suffix), { force: true });
		rmSync(join(this.dir, "runner", `${this.name}.json`), { force: true });
	}

	/** The band's busy row: present without `finished` while a request runs. */
	beginRequest(id: string, started: number, machine?: string): void {
		writeAtomic(this.path(".request.json"), JSON.stringify({ id, started, ...(machine ? { machine } : {}) }) + "\n");
	}

	/** The request still marked as running, whether or not its launcher survives. */
	unfinishedRequest(): string | undefined {
		try {
			const request = JSON.parse(readText(this.path(".request.json")) ?? "{}") as { id?: string; finished?: number };
			return request.finished === undefined ? request.id : undefined;
		} catch { return undefined; }
	}

	async completeRequest(agentId: string, id: string, finished: number): Promise<void> {
		await this.withStateLock(() => {
			try {
				// A forced stop may have forgotten the conversation while it was running.
				const record = this.read();
				if (record?.agentId === agentId) {
					writeAtomic(join(this.dir, "runner", `${this.name}.json`), JSON.stringify({ ...record, inflight: undefined }) + "\n", true);
				}
			} finally {
				// Even if reading or saving the slot record fails, tell the band and Herdr this request ended.
				const path = this.path(".request.json");
				const text = readText(path);
				if (text) {
					try {
						const request = JSON.parse(text);
						if (request?.id === id) writeAtomic(path, JSON.stringify({ ...request, finished }) + "\n", true);
					} catch {}
				}
			}
		});
	}

	pending(id: string | undefined, answered?: string, review?: string): void {
		if (!id) { rmSync(this.path(".pending"), { force: true }); return; }
		writeAtomic(this.path(".pending"), JSON.stringify({ id, answered, review }) + "\n");
	}

	pendingQuestion(): { id: string; review?: string } | undefined {
		const text = readText(this.path(".pending"));
		if (!text) return undefined;
		try {
			const value = JSON.parse(text) as { id?: string; answered?: string; review?: string };
			return !value.answered && value.id ? { id: value.id, review: value.review } : undefined;
		} catch { return undefined; }
	}

	pendingId(): string | undefined { return this.pendingQuestion()?.id; }

	reportPath(id: string): string { return join(this.dir, "reports", `${id}.md`); }

	saveReport(id: string, text: string): string {
		const path = this.reportPath(id);
		writeAtomic(path, text.endsWith("\n") ? text : text + "\n");
		writeAtomic(this.path(".report"), path + "\n");
		return path;
	}

	runReport(runId: string): RunReport | undefined {
		const text = readText(join(this.dir, "reports", `${runId}.json`));
		try { return text ? JSON.parse(text) as RunReport : undefined; } catch { return undefined; }
	}

	saveRunReport(runId: string, report: RunReport): void {
		writeAtomic(join(this.dir, "reports", `${runId}.json`), JSON.stringify(report) + "\n");
	}

	latestReport(): string | undefined { return readText(this.path(".report")); }

	/** One launcher per slot at a time. */
	lock(signal?: AbortSignal): Promise<() => void> {
		return acquireLock(join(this.dir, "runner", `${this.name}.lock`), signal);
	}

	/** Serialize completion retries with forced forgetting, without waiting for the run to end. */
	async withStateLock<T>(action: () => T): Promise<T> {
		const release = await acquireLock(join(this.dir, "runner", `${this.name}.state.lock`), undefined, 10);
		try { return action(); } finally { release(); }
	}

	/** Slots of this owner that the runner front-end manages. */
	static slots(dir: string, owner: string): string[] {
		const pattern = new RegExp(`^${owner.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:-(\\d+))?\\.json$`);
		if (!existsSync(join(dir, "runner"))) return [];
		return readdirSync(join(dir, "runner")).flatMap((name) => {
			const match = pattern.exec(name);
			return match ? [match[1] ?? "1"] : [];
		}).sort((a, b) => Number(a) - Number(b));
	}
}

/**
 * An exclusive lock held as a SQLite write lock on `PATH.sqlite`: the OS releases it when the holder exits, so a crashed
 * holder never leaves a lock to reclaim. An aborted SIGNAL makes a held lock fail at once.
 */
export async function acquireLock(path: string, signal?: AbortSignal, pollMs = 500): Promise<() => void> {
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(`${path}.sqlite`);
	for (;;) {
		try {
			db.exec("BEGIN EXCLUSIVE");
			// Earlier launchers locked PATH itself; one still running keeps its slot.
			if (!legacyHolder(path, DatabaseSync)) return () => { try { db.close(); } catch {} };
			db.exec("ROLLBACK");
		} catch (error) {
			if ((error as { errcode?: number }).errcode !== 5) { db.close(); throw error; }
		}
		if (signal?.aborted) { db.close(); throw new Error("aborted"); }
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
}

/** A lock at PATH from an earlier launcher: a PID file, or a SQLite lock on PATH itself. */
function legacyHolder(path: string, Database: typeof import("node:sqlite").DatabaseSync): boolean {
	const text = readText(path);
	if (text === undefined) return false;
	if (/^\d+$/.test(text)) {
		try { process.kill(Number(text), 0); return true; }
		catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
	}
	try {
		const db = new Database(path);
		try { db.exec("BEGIN EXCLUSIVE"); db.exec("ROLLBACK"); return false; } finally { db.close(); }
	} catch (error) { return (error as { errcode?: number }).errcode === 5; }
}

/** The band labels a request by the third dash-separated word of its id. */
export function requestId(kind: string, slotName: string, now = new Date()): string {
	const stamp = now.toISOString().replace(/\D/g, "").slice(0, 14);
	return `${stamp.slice(0, 8)}-${stamp.slice(8)}-${kind}-${slotName}.${randomUUID().slice(0, 6)}`;
}
