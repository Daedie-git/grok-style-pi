import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { parentPort, threadId, workerData } from "node:worker_threads";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { basename, isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { START_TIMEOUT_MS, expireUnaccepted, isTerminal, transition, type RunRef, type RunSnapshot, type ExecutionEvent, type ActivePane } from "./state.ts";
import { HERDR_REMOTE_PROTOCOL, agentNamePrefix, agentNumbers, herdrSubagentRoot, type MaintenanceObservation } from "./store.ts";
import { CLAUDE_MARKER, CLAUDE_START_TIMEOUT_MS, claudeActorPrefix, claudeAutoModeProblem, claudePermissionKey, localClaudeHook, type ClaudeHookCommand, type ClaudeHookInput } from "./claude.ts";
import type { AgentRecord, AgentOwnership, HerdrTask, LaunchFacts, LaunchRecord, LaunchStage, Command, ChildBinding, ChildMessage, CompletionNotice } from "./store.ts";
import { loadPiSessionApi, piSessionReady } from "./session-ready.ts";

// A worker thread receives its root; a remote stdio process takes an optional root argument.
const root = (workerData as { root?: string } | null)?.root ?? process.argv[2] ?? herdrSubagentRoot();
mkdirSync(root, { recursive: true });
/** Without Pi, no saved Pi session counts as loadable, so nothing that needs one closes or cold-resumes. */
const piSession = await loadPiSessionApi();
const BUSY_MS = 5000;
const MAINTENANCE_BUSY_MS = 250;

function database(name: string): DatabaseSync {
	const db = new DatabaseSync(join(root, name));
	db.exec(`PRAGMA busy_timeout=${BUSY_MS}`);
	const deadline = Date.now() + BUSY_MS;
	const sleeper = new Int32Array(new SharedArrayBuffer(4));
	for (;;) {
		try {
			// WAL with NORMAL survives process crashes; only a power loss can drop the latest commits.
			db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;");
			return db;
		} catch (error) {
			// Simultaneous first opens can report BUSY while enabling WAL despite busy_timeout.
			if (!isBusy(error) || Date.now() >= deadline) { db.close(); throw error; }
			Atomics.wait(sleeper, 0, 0, 25);
		}
	}
}

// Diagnostics name the operation and process, never its arguments, prompts, or stored task data.
function databaseDiagnostics<T>(operation: string, body: () => T): T {
	try { return body(); }
	catch (error) {
		const sqlite = error as { code?: string; errcode?: number } | null;
		if (sqlite?.code !== "ERR_SQLITE_ERROR" && typeof sqlite?.errcode !== "number") throw error;
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`[herdr-db] operation=${operation} code=${sqlite.code ?? "unknown"} errcode=${sqlite.errcode ?? "unknown"} node=${process.version} pid=${process.pid} thread=${threadId}: ${message}`, { cause: error });
	}
}

const db = databaseDiagnostics("initialize control.sqlite", () => database("control.sqlite"));
const placement = databaseDiagnostics("initialize placement.sqlite", () => database("placement.sqlite"));
// The placement lock is retried asynchronously by the caller. Control operations use another connection.
placement.exec("PRAGMA busy_timeout=0");
let placementOwner: string | undefined;
let protocolContextReady = false;

function isBusy(error: unknown): boolean {
	return (error as { errcode?: number } | null)?.errcode === 5;
}

function settleMaintenance(token: string, observations: MaintenanceObservation[], now: number): boolean {
	return transaction(() => {
		const lease = db.prepare("SELECT token,expires FROM maintenance WHERE id=1").get()!;
		if (lease.token !== token || Number(lease.expires) <= now) return false;
		for (const { ref, alive, seen } of observations) {
			if (!current(ref) || agent(ref.agentId)?.paneClose) continue;
			const value = run(ref);
			if (isTerminal(value.phase)) continue;
			// A pass can span many slow calls. A run that advanced since its listing proves the child is alive.
			if (!alive && seen && !isDeepStrictEqual(seen, value)) continue;
			const next = alive ? expireUnaccepted(value, now) : transition(value, { type: "failed", error: departureError(value, ref) }, now);
			if (next !== value) saveRun(next);
		}
		db.prepare("UPDATE maintenance SET expires=0,next_at=? WHERE id=1 AND token=?").run(now + 1000, token);
		return true;
	});
}

function transaction<T>(body: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		if (protocolContextReady) db.exec("INSERT OR IGNORE INTO lifecycle_writer(id) VALUES(1)");
		const result = body();
		if (protocolContextReady) db.exec("DELETE FROM lifecycle_writer WHERE id=1");
		db.exec("COMMIT");
		return result;
	} catch (error) {
		// SQLite can end the transaction itself (for example on SQLITE_FULL).
		// Cleanup is best-effort and must not replace the original error.
		try { if (db.isTransaction) db.exec("ROLLBACK"); } catch {}
		throw error;
	}
}

databaseDiagnostics("initialize control.sqlite schema", () => transaction(() => {
	const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
	if (version !== 0 && version !== 2) throw new Error(`Unsupported Herdr protocol version ${version}`);
	const inherited = version !== 0 || !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agents'").get();
	if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='lifecycle_writer'").get()) {
		protocolContextReady = true;
		db.exec("INSERT OR IGNORE INTO lifecycle_writer(id) VALUES(1)");
	}
	db.exec(`
		CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, pane TEXT, session_file TEXT NOT NULL, binding TEXT, data TEXT NOT NULL);
		CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, agent TEXT NOT NULL REFERENCES agents(id), data TEXT NOT NULL);
		CREATE TABLE IF NOT EXISTS commands (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, run TEXT NOT NULL REFERENCES runs(id), data TEXT NOT NULL);
		CREATE INDEX IF NOT EXISTS commands_run ON commands(run);
		CREATE TABLE IF NOT EXISTS launches (run TEXT PRIMARY KEY REFERENCES runs(id), data TEXT NOT NULL);
		CREATE TABLE IF NOT EXISTS notices (run TEXT PRIMARY KEY REFERENCES runs(id), acknowledged INTEGER NOT NULL DEFAULT 0);
		CREATE TABLE IF NOT EXISTS parent_messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, run TEXT NOT NULL REFERENCES runs(id), owner TEXT NOT NULL, text TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0);
		CREATE INDEX IF NOT EXISTS pending_parent_messages ON parent_messages(owner) WHERE acknowledged=0;
		CREATE TABLE IF NOT EXISTS retired_owners (id TEXT PRIMARY KEY);
		CREATE TABLE IF NOT EXISTS claude_turns (agent TEXT PRIMARY KEY REFERENCES agents(id), run TEXT NOT NULL REFERENCES runs(id));
		CREATE TABLE IF NOT EXISTS claude_approvals (run TEXT NOT NULL REFERENCES runs(id), key TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(run,key));
		CREATE TABLE IF NOT EXISTS maintenance (id INTEGER PRIMARY KEY CHECK(id=1), token TEXT, expires INTEGER NOT NULL, next_at INTEGER NOT NULL);
		INSERT OR IGNORE INTO maintenance(id,expires,next_at) VALUES(1,0,0);
		CREATE INDEX IF NOT EXISTS active_runs ON runs(agent) WHERE json_extract(data,'$.phase') IN ('queued','starting','running','blocked');
		CREATE INDEX IF NOT EXISTS recoverable_launches ON launches(run) WHERE json_extract(data,'$.stage') NOT IN ('published','closed','ambiguous');
		CREATE INDEX IF NOT EXISTS pending_notices ON notices(run) WHERE acknowledged=0;
		PRAGMA user_version=2;
		CREATE TABLE IF NOT EXISTS lifecycle_guard (id INTEGER PRIMARY KEY CHECK(id=1), allowed INTEGER NOT NULL, reason TEXT NOT NULL);
		CREATE TABLE IF NOT EXISTS lifecycle_writer (id INTEGER PRIMARY KEY CHECK(id=1));
	`);
	db.prepare("INSERT OR IGNORE INTO lifecycle_guard(id,allowed,reason) VALUES(1,?,?)").run(inherited ? 0 : 1,
		inherited ? "Upgrade paused: confirm all old workers have stopped or reloaded" : "Fresh database");
	protocolContextReady = true;
	db.exec("INSERT OR IGNORE INTO lifecycle_writer(id) VALUES(1)");
	// Connection-local transactions publish this marker only until commit. Unmodified workers never set it.
	// Old SQL keeps working; any observed old write permanently pauses lifecycle again, never just for a TTL.
	for (const table of ["agents", "runs", "commands", "launches", "notices", "retired_owners", "claude_turns", "claude_approvals", "maintenance"]) {
		for (const action of ["INSERT", "UPDATE", "DELETE"]) db.exec(`
			CREATE TRIGGER IF NOT EXISTS lifecycle_legacy_${table}_${action.toLowerCase()} BEFORE ${action} ON ${table}
			WHEN NOT EXISTS (SELECT 1 FROM lifecycle_writer WHERE id=1)
			BEGIN UPDATE lifecycle_guard SET allowed=0,reason='Legacy worker activity: lifecycle paused until old workers drain' WHERE id=1; END;
		`);
	}
	// An old maintainer must not overwrite a pending intentional close with its generic pane-death failure.
	// IGNORE is deliberately non-throwing: old command polling, results and coordination remain usable.
	db.exec(`CREATE TRIGGER IF NOT EXISTS lifecycle_preserve_close_intent BEFORE UPDATE ON runs
		WHEN NOT EXISTS (SELECT 1 FROM lifecycle_writer WHERE id=1)
		AND json_extract(OLD.data,'$.phase') NOT IN ('completed','failed','stopped')
		AND json_extract(NEW.data,'$.error')='The Herdr pane closed before the agent finished.'
		AND EXISTS (SELECT 1 FROM agents WHERE id=OLD.agent AND json_extract(data,'$.paneClose') IS NOT NULL)
		BEGIN
			UPDATE lifecycle_guard SET allowed=0,reason='Legacy worker activity: lifecycle paused until old workers drain' WHERE id=1;
			SELECT RAISE(IGNORE);
		END;`);
}));

function decode<T>(row: Record<string, unknown> | undefined): T | undefined {
	return row ? JSON.parse(String(row.data)) as T : undefined;
}
function agent(id: string): AgentRecord | undefined {
	return decode<AgentRecord>(db.prepare("SELECT data FROM agents WHERE id=?").get(id));
}
function run(ref: RunRef): RunSnapshot {
	const value = decode<RunSnapshot>(db.prepare("SELECT data FROM runs WHERE id=? AND agent=?").get(ref.runId, ref.agentId));
	if (!value) throw new Error(`Run not found: ${ref.agentId}/${ref.runId}`);
	return value;
}
function saveRun(value: RunSnapshot): RunSnapshot {
	db.prepare("UPDATE runs SET data=? WHERE id=? AND agent=?").run(JSON.stringify(value), value.runId, value.agentId);
	return value;
}
function saveAgent(value: AgentRecord) {
	db.prepare("UPDATE agents SET pane=?, session_file=?, data=? WHERE id=?").run(value.paneId, resolve(value.sessionFile), JSON.stringify(value), value.id);
}
function withOwnership(record: AgentRecord, ownership: AgentOwnership): AgentRecord {
	return { ...record,
		parentPaneId: ownership.parentPaneId, parentSessionFile: ownership.parentSessionFile,
		parentTabId: ownership.parentTabId, parentWorkspaceId: ownership.parentWorkspaceId,
		parentMachine: ownership.parentMachine, parentAgentId: ownership.parentAgentId,
	};
}
function current(ref: RunRef): boolean {
	return agent(ref.agentId)?.currentRunId === ref.runId;
}
function owns(agentId: string, token: string): boolean {
	return db.prepare("SELECT binding FROM agents WHERE id=?").get(agentId)?.binding === token;
}
function childMessage(row: Record<string, unknown>): ChildMessage {
	const agent = JSON.parse(String(row.agent_data)) as AgentRecord;
	return { seq: Number(row.seq), id: String(row.id), agentId: agent.id, runId: String(row.run), text: String(row.text), agent };
}
function addCommand(ref: RunRef, type: Command["type"], text = "") {
	const command: Command = { ...ref, id: randomUUID(), type, text, state: "queued" };
	db.prepare("INSERT INTO commands(id,run,data) VALUES(?,?,?)").run(command.id, ref.runId, JSON.stringify(command));
}
function commands(ref: RunRef): Command[] {
	return db.prepare("SELECT data FROM commands WHERE run=? ORDER BY seq").all(ref.runId).map((row) => decode<Command>(row)!);
}
function newRun(agentId: string, now: number): RunSnapshot {
	return { agentId, runId: randomUUID(), phase: "queued", accepted: false, cancelRequested: false, deadline: 0, turns: 0, updatedAt: now };
}
function insertRun(value: RunSnapshot) {
	db.prepare("INSERT INTO runs(id,agent,data) VALUES(?,?,?)").run(value.runId, value.agentId, JSON.stringify(value));
}
function launch(ref: RunRef): LaunchRecord {
	const value = decode<LaunchRecord>(db.prepare("SELECT data FROM launches WHERE run=?").get(ref.runId));
	if (!value || value.agentId !== ref.agentId) throw new Error("Launch not found");
	return value;
}
/** The agent record carries the session, including for launches written by older workers. */
function launchesWhere(condition = "1"): LaunchRecord[] {
	return db.prepare(`SELECT l.data,json_extract(a.data,'$.herdrSession') AS session FROM launches l
		LEFT JOIN agents a ON a.id=json_extract(l.data,'$.agentId') WHERE ${condition}`).all().map((row) => ({
		...decode<LaunchRecord>(row)!, ...(typeof row.session === "string" ? { herdrSession: row.session } : {}),
	}));
}
function saveLaunch(value: LaunchRecord) {
	db.prepare("UPDATE launches SET data=? WHERE run=?").run(JSON.stringify(value), value.runId);
}
function closeLaunches(agentId: string, paneId: string, now: number) {
	for (const row of db.prepare("SELECT data FROM launches WHERE json_extract(data,'$.agentId')=? AND json_extract(data,'$.paneId')=?").all(agentId, paneId)) {
		saveLaunch({ ...decode<LaunchRecord>(row)!, stage: "closed", updatedAt: now });
	}
}
function publish(ref: RunRef, prompt: string, notify: boolean, now: number, startTimeoutMs?: number, warning?: string): RunSnapshot {
	const value = run(ref);
	if (!current(ref) || value.phase !== "queued" || value.cancelRequested) throw new Error("Run cannot be published");
	if (commands(ref).some((command) => command.type === "prompt")) throw new Error("Run already published");
	addCommand(ref, "prompt", prompt);
	if (notify) db.prepare("INSERT INTO notices(run) VALUES(?)").run(ref.runId);
	return saveRun({ ...value, deadline: now + (startTimeoutMs ?? START_TIMEOUT_MS), ...(startTimeoutMs ? { startTimeoutMs } : {}), ...(warning ? { warning } : {}), updatedAt: now });
}

/** A process that exits during startup usually leaves its error in the pane. */
function departureError(value: RunSnapshot, ref: RunRef): string {
	if (value.accepted) return "The Herdr pane closed before the agent finished.";
	return `The agent exited or its pane closed before accepting the task (Herdr pane ${agent(ref.agentId)?.paneId ?? "unknown"}).`;
}

function nextCommand(agentId: string, token: string, streaming: boolean): { value: RunSnapshot; command: Command } | undefined {
	if (!owns(agentId, token)) return undefined;
	const record = agent(agentId)!;
	const value = run({ agentId, runId: record.currentRunId });
	if (isTerminal(value.phase)) return undefined;
	const pending = commands(value).filter((command) => command.state === "queued");
	const command = pending.find((item) => item.type === "abort") ?? pending.find((item) => {
		if (value.cancelRequested) return false;
		return item.type === "prompt" ? !streaming && value.phase === "queued" : value.accepted && streaming;
	});
	return command && { value, command };
}

function lifecycleStatus(): { allowed: boolean; reason: string } {
	const value = db.prepare("SELECT allowed,reason FROM lifecycle_guard WHERE id=1").get()!;
	return { allowed: Number(value.allowed) === 1, reason: String(value.reason) };
}
function lifecycleAllowed(): boolean { return lifecycleStatus().allowed; }

const operations = {
	lifecycleAllowed,
	lifecycleStatus,
	confirmLifecycleUpgrade(confirmation: string): { allowed: boolean; reason: string } {
		if (confirmation !== "all-old-workers-stopped") throw new Error("Confirm all old workers have stopped or reloaded before enabling lifecycle maintenance");
		return transaction(() => {
			db.prepare("UPDATE lifecycle_guard SET allowed=1,reason=? WHERE id=1").run("All old workers confirmed stopped or reloaded");
			// An old warm resume can carry an earlier run's unknown paneClose field into a new run.
			// After the asserted drain, discard only that obsolete metadata; never settle the newer execution.
			db.exec(`UPDATE agents SET data=json_remove(data,'$.paneClose')
				WHERE json_type(data,'$.paneClose.runId')='text' AND json_type(data,'$.currentRunId')='text'
				AND json_extract(data,'$.paneClose.runId')<>json_extract(data,'$.currentRunId')`);
			return lifecycleStatus();
		});
	},
	assertProtocolReady(): void {
		// Never silently mix the shared-status protocol with run-scoped control. Legacy files remain untouched.
		for (const entry of readdirSync(root, { withFileTypes: true })) {
			if (!entry.isDirectory() || entry.name === "sessions" || entry.name === "panes" || entry.name === "locks") continue;
			let task: unknown;
			try { task = JSON.parse(readFileSync(join(root, entry.name, "task.json"), "utf8")); }
			catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
			if (!task) continue;
			let status: { status?: string } = {};
			try { status = JSON.parse(readFileSync(join(root, entry.name, "status.json"), "utf8")); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
			if (!status.status || !["completed", "failed", "stopped"].includes(status.status)) {
				throw new Error(`Legacy Herdr agent ${entry.name} is still active. Finish or stop legacy runs before switching to protocol 2.`);
			}
		}
	},
	/** A parent checks this before using a remote store, so a package mismatch fails once, with its fix. */
	remoteProtocol(): number { return HERDR_REMOTE_PROTOCOL; },
	/** Answered where the store runs, so a remote launch checks a directory by that machine's path rules. */
	directoryStatus(path: string): "directory" | "missing" | "relative" {
		// A relative path would resolve against this worker's directory, not the pane's.
		if (!fullyQualified(path)) return "relative";
		try { return statSync(path).isDirectory() ? "directory" : "missing"; }
		catch { return "missing"; }
	},
	/** Session files live beside the store, so a remote store creates them on its own machine. */
	createSession(header: Record<string, unknown>, copyFrom?: string): string {
		mkdirSync(join(root, "sessions"), { recursive: true });
		const path = join(root, "sessions", `${randomUUID()}.jsonl`);
		if (copyFrom) copyFileSync(copyFrom, path);
		else writeFileSync(path, JSON.stringify(header) + "\n", { flag: "wx" });
		return path;
	},
	reserveAgent(task: HerdrTask, sessionFile: string, owner: string, now: number, parentInbox?: string): RunRef | undefined {
		return transaction(() => {
			if (agent(task.id)) return undefined;
			const first = { ...newRun(task.id, now), parentInbox };
			const record: AgentRecord = { ...task, currentRunId: first.runId, sessionFile: resolve(sessionFile) };
			db.prepare("INSERT INTO agents(id,pane,session_file,data) VALUES(?,?,?,?)").run(task.id, task.paneId, record.sessionFile, JSON.stringify(record));
			insertRun(first);
			const value: LaunchRecord = { agentId: task.id, runId: first.runId, stage: "reserved", owner, updatedAt: now };
			db.prepare("INSERT INTO launches(run,data) VALUES(?,?)").run(first.runId, JSON.stringify(value));
			return { agentId: task.id, runId: first.runId };
		});
	},
	findAgent: agent,
	agentNumbers(base: string): number[] {
		const prefix = agentNamePrefix(base);
		const ids = db.prepare("SELECT id FROM agents WHERE substr(id,1,?)=?").all(prefix.length, prefix).map((row) => String(row.id));
		return agentNumbers(base, ids);
	},
	agentForSession(paneId: string, sessionFile: string): AgentRecord | undefined {
		return decode<AgentRecord>(db.prepare("SELECT data FROM agents WHERE pane=? AND session_file=?").get(paneId, resolve(sessionFile)));
	},
	claimMaintenance(token: string, now: number, leaseMs = 5000): boolean {
		// An early read avoids taking the write lock on every 200 ms tick in every pane.
		const lease = db.prepare("SELECT expires,next_at FROM maintenance WHERE id=1").get()!;
		if (Number(lease.expires) > now || Number(lease.next_at) > now) return false;
		// Maintenance is best-effort and retried every tick, so a busy database only means another pane is writing.
		db.exec(`PRAGMA busy_timeout=${MAINTENANCE_BUSY_MS}`);
		try { return transaction(() => Number(db.prepare("UPDATE maintenance SET token=?,expires=? WHERE id=1 AND expires<=? AND next_at<=?").run(token, now + leaseMs, now, now).changes) === 1); }
		catch (error) { if (isBusy(error)) return false; throw error; }
		finally { db.exec(`PRAGMA busy_timeout=${BUSY_MS}`); }
	},
	activeRuns(): Array<{ agent: AgentRecord; run: RunSnapshot }> {
		return db.prepare(`SELECT a.data AS agent_data,r.data AS run_data FROM runs r JOIN agents a ON a.id=r.agent
			WHERE json_extract(r.data,'$.phase') IN ('queued','starting','running','blocked')
			AND json_extract(r.data,'$.deadline')>0 AND json_extract(a.data,'$.currentRunId')=r.id`).all()
			.map((row) => ({ agent: JSON.parse(String(row.agent_data)), run: JSON.parse(String(row.run_data)) }));
	},
	finishMaintenance(token: string, observations: MaintenanceObservation[], now: number): boolean {
		// Best-effort like the claim: on a busy database the lease lapses and a later tick redoes the pass.
		try { return settleMaintenance(token, observations, now); }
		catch (error) { if (isBusy(error)) return false; throw error; }
	},
	/** `extendMs` renews a valid lease, so a pass may outlast one lease while it keeps making progress. */
	maintenanceValid(token: string, now: number, extendMs?: number): boolean {
		const held = () => {
			const lease = db.prepare("SELECT token,expires FROM maintenance WHERE id=1").get()!;
			return lease.token === token && Number(lease.expires) > now;
		};
		if (!extendMs) return lifecycleAllowed() && held();
		// Renewal keeps liveness settling while lifecycle effects are quarantined; those check the guard themselves.
		return transaction(() => {
			if (!held()) return false;
			db.prepare("UPDATE maintenance SET expires=? WHERE id=1 AND token=?").run(now + extendMs, token);
			return true;
		});
	},
	lifecycleCandidates(): Array<{ agent: AgentRecord; run: RunSnapshot }> {
		return db.prepare(`SELECT a.data AS agent_data,r.data AS run_data FROM agents a
			JOIN runs r ON r.id=json_extract(a.data,'$.currentRunId')
			WHERE json_extract(r.data,'$.deadline')>0 AND (json_extract(a.data,'$.paneClose') IS NOT NULL
				OR (json_extract(a.data,'$.paneState') IS NULL AND json_extract(a.data,'$.cwd') IS NOT NULL))`).all().map((row) => ({
			agent: JSON.parse(String(row.agent_data)), run: JSON.parse(String(row.run_data)),
		}));
	},
	coldResumeReady(agentId: string): boolean {
		const record = agent(agentId);
		if (!record?.cwd || record.nonResumable) return false;
		try {
			if (!statSync(record.cwd).isDirectory()) return false;
			if (record.runtime === "claude-code") {
				if (!record.sessionId || !record.claudeTranscript || run({ agentId, runId: record.currentRunId }).phase === "stopped") return false;
				if (basename(record.claudeTranscript) !== `${record.sessionId}.jsonl` || !statSync(record.claudeTranscript).isFile()) return false;
				const entries = readFileSync(record.claudeTranscript, "utf8").trim().split("\n").map((line) => JSON.parse(line));
				return entries.some((entry) => entry && entry.sessionId === record.sessionId && entry.cwd === record.cwd
					&& entry.isSidechain !== true && typeof entry.uuid === "string"
					&& ["user", "assistant"].includes(entry.type) && entry.message?.role === entry.type
					&& (typeof entry.message.content === "string" || Array.isArray(entry.message.content)));
			}
			return piSessionReady(readFileSync(record.sessionFile, "utf8"), { sessionId: record.sessionId, cwd: record.cwd }, piSession);
		} catch { return false; }
	},
	rebindPane(agentId: string, previousRunId: string, paneId: string, herdrName: string): void {
		transaction(() => {
			const record = agent(agentId);
			if (!record || record.paneClose || record.currentRunId !== previousRunId || !isTerminal(run({ agentId, runId: previousRunId }).phase)) throw new Error("Agent changed while reopening its pane");
			saveAgent({ ...record, paneId, herdrName, paneState: undefined });
			// Notice destinations follow the parent's conversation, not the disposable pane it used before.
			for (const child of operations.listAgents()) {
				if (!child.parentMachine && !child.parentPaneId?.includes("/")
					&& (child.parentAgentId === record.id || child.parentSessionFile === record.sessionFile)) {
					saveAgent({ ...child, parentAgentId: record.id, parentPaneId: paneId });
				}
			}
			db.prepare("UPDATE agents SET binding=NULL WHERE id=?").run(agentId);
		});
	},
	/** This machine's hook command for Claude children, whose hooks must reach this store. */
	claudeHookCommand(): ClaudeHookCommand { return localClaudeHook(root); },
	/** Asked of the machine whose terminals start Claude, which may have another CLI version than the starter's. */
	claudeAutoModeProblem(): Promise<string | undefined> { return claudeAutoModeProblem(); },
	/** Pins or unpins a pane against completion closing; owner-gone cleanup still applies. */
	setKeep(agentId: string, keep: boolean): boolean {
		return transaction(() => {
			const record = agent(agentId);
			if (!record) return false;
			saveAgent({ ...record, keep });
			return true;
		});
	},
	/**
	 * A front-end whose conversation continues under a new session (Claude's /clear) moves its children and their
	 * pending notices to it, so owner-gone cleanup does not take them for orphans.
	 */
	transferOwnership(parentPaneId: string, fromSessionFile: string, toSessionFile: string): string[] {
		return transaction(() => (db.prepare("SELECT data FROM agents").all().map((row) => decode<AgentRecord>(row)!)).filter((record) => record.parentPaneId === parentPaneId && record.parentSessionFile === fromSessionFile)
			.map((record) => { saveAgent({ ...record, parentSessionFile: toSessionFile }); return record.id; }));
	},
	adoptAgent(agentId: string, previousRunId: string, ownership: AgentOwnership, _now: number): boolean {
		return transaction(() => {
			const record = agent(agentId);
			if (!record || record.paneClose || record.currentRunId !== previousRunId || !isTerminal(run({ agentId, runId: previousRunId }).phase)) return false;
			saveAgent(withOwnership(record, ownership));
			return true;
		});
	},
	preparePaneClose(ref: RunRef, paneId: string, ownerGone: boolean, _now: number): boolean {
		return transaction(() => {
			if (!lifecycleAllowed()) return false;
			const record = agent(ref.agentId);
			if (!record || !current(ref) || record.paneId !== paneId || record.paneState === "parked" || record.paneClose) return false;
			const value = run(ref);
			if ((!ownerGone && !isTerminal(value.phase)) || (record.runtime === "claude-code" && !isTerminal(value.phase))
				|| !operations.coldResumeReady(record.id)) return false;
			// Keep the binding and execution state intact until closure is proved. The process may survive a failed close.
			saveAgent({ ...record, paneClose: { runId: ref.runId, paneId, ownerGone } });
			return true;
		});
	},
	abortPaneClose(ref: RunRef, paneId: string): void {
		transaction(() => {
			if (!lifecycleAllowed()) return;
			const record = agent(ref.agentId);
			if (record && current(ref) && record.paneId === paneId && record.paneClose?.runId === ref.runId && record.paneClose.paneId === paneId) {
				saveAgent({ ...record, paneClose: undefined });
			}
		});
	},
	notePaneActivity(ref: RunRef, now: number): void {
		transaction(() => {
			const record = agent(ref.agentId);
			if (record && current(ref) && record.paneState !== "parked") saveAgent({ ...record, lastActivityAt: Math.max(record.lastActivityAt ?? 0, now) });
		});
	},
	parkAgent(ref: RunRef, paneId: string, now: number): boolean {
		return transaction(() => {
			const record = agent(ref.agentId);
			if (!record || !current(ref) || record.paneId !== paneId || !isTerminal(run(ref).phase)
				|| (record.paneClose && !lifecycleAllowed())) return false;
			saveAgent({ ...record, paneState: "parked", paneClose: undefined });
			db.prepare("UPDATE agents SET binding=NULL WHERE id=?").run(ref.agentId);
			closeLaunches(ref.agentId, paneId, now);
			return true;
		});
	},
	/** Evidence of absence, unlike parking: the binding stays and the child may attach again. */
	markPaneMissing(ref: RunRef, paneId: string, now: number): void {
		transaction(() => {
			const record = agent(ref.agentId);
			if (!record || !current(ref) || record.paneId !== paneId || record.paneState || record.paneClose || !isTerminal(run(ref).phase)) return;
			saveAgent({ ...record, paneState: "missing" });
			closeLaunches(ref.agentId, paneId, now);
		});
	},
	closeOwnedAgent(ref: RunRef, paneId: string, now: number): void {
		transaction(() => {
			if (!lifecycleAllowed()) return;
			const record = agent(ref.agentId);
			if (!record || !current(ref) || record.paneId !== paneId) return;
			const value = run(ref);
			if (!isTerminal(value.phase)) saveRun({ ...value, phase: "stopped", cancelRequested: true, error: "Owner session ended", updatedAt: now });
			saveAgent({ ...record, paneState: "parked", paneClose: undefined, nonResumable: record.nonResumable || (record.runtime === "claude-code" && !isTerminal(value.phase)) });
			db.prepare("UPDATE agents SET binding=NULL WHERE id=?").run(ref.agentId);
			closeLaunches(ref.agentId, paneId, now);
		});
	},
	listAgents(): AgentRecord[] {
		return db.prepare("SELECT data FROM agents").all().map((row) => decode<AgentRecord>(row)!);
	},
	read: run,
	beginRun(agentId: string, previousRunId: string, prompt: string, notify: boolean, now: number, ownership?: AgentOwnership, startTimeoutMs?: number, parentInbox?: string, warning?: string): RunRef {
		return transaction(() => {
			const record = agent(agentId);
			if (!record || record.paneClose || record.currentRunId !== previousRunId || !isTerminal(run({ agentId, runId: previousRunId }).phase)) {
				throw new Error(`Agent ${agentId} is still running or already being resumed. Use steer_subagent or get_subagent_result.`);
			}
			const next = { ...newRun(agentId, now), parentInbox };
			insertRun(next);
			// Ownership and publication share the run CAS: a losing caller cannot retarget another run's notice.
			saveAgent({ ...(ownership ? withOwnership(record, ownership) : record), currentRunId: next.runId, paneState: undefined });
			publish(next, prompt, notify, now, startTimeoutMs, warning);
			return { agentId, runId: next.runId };
		});
	},
	publish(ref: RunRef, prompt: string, notify: boolean, now: number, startTimeoutMs?: number, warning?: string): RunSnapshot {
		return transaction(() => {
			const value = publish(ref, prompt, notify, now, startTimeoutMs, warning);
			const pending = launch(ref);
			saveLaunch({ ...pending, stage: "published", updatedAt: now });
			return value;
		});
	},
	steer(ref: RunRef, text: string): void {
		transaction(() => {
			const value = run(ref);
			if (!current(ref) || isTerminal(value.phase) || value.cancelRequested) throw new Error(`Run ${ref.runId} is not running`);
			addCommand(ref, "steer", text);
		});
	},
	/** Claude Code takes steers through its hooks. A machine whose worker predates them lacks this operation, so the steer is refused, not stranded. */
	steerClaude(ref: RunRef, text: string): void {
		transaction(() => {
			// A pane keeps the hook entry it was launched with, so the worker taking the steer proves nothing about the reader.
			const value = run(ref);
			if (!current(ref) || isTerminal(value.phase) || value.cancelRequested) throw new Error(`Run ${ref.runId} is not running`);
			if (!value.steerHooks) throw new Error(`Claude Code has not received run ${ref.runId} yet, or its pane runs hooks too old for steering. Wait for the report, then ask.`);
			if (value.stopHeld) throw new Error(`Claude Code is finishing run ${ref.runId} after an earlier steer and may not read another. Wait for the report, then ask.`);
			addCommand(ref, "steer", text);
		});
	},
	requestCancellation(ref: RunRef, now: number): RunSnapshot {
		return transaction(() => {
			const value = run(ref);
			if (isTerminal(value.phase) || value.cancelRequested) return value;
			// An unpublished or unclaimed prompt can be cancelled without invoking Pi at all.
			const dispatched = commands(ref).some((command) => command.type === "prompt" && command.state !== "queued");
			if (!dispatched) return saveRun({ ...value, cancelRequested: true, phase: "stopped", error: "Stopped", updatedAt: now });
			addCommand(ref, "abort");
			return saveRun({ ...value, cancelRequested: true, updatedAt: now });
		});
	},
	expireUnacceptedRun(ref: RunRef, now: number): RunSnapshot {
		return transaction(() => agent(ref.agentId)?.paneClose ? run(ref) : saveRun(expireUnaccepted(run(ref), now)));
	},
	recordPaneClosed(ref: RunRef, now: number): RunSnapshot {
		return transaction(() => agent(ref.agentId)?.paneClose ? run(ref) : saveRun(transition(run(ref), { type: "failed", error: departureError(run(ref), ref) }, now)));
	},
	attach(paneId: string, sessionFile: string, sessionId: string, model?: string): ChildBinding | undefined {
		return transaction(() => {
			const record = operations.agentForSession(paneId, sessionFile);
			if (!record || record.paneState === "parked" || (record.sessionId && record.sessionId !== sessionId)) return undefined;
			const token = randomUUID();
			const attached = { ...record, sessionId, paneState: undefined };
			if (model && record.runtime !== "claude-code") attached.selectedModel = model;
			saveAgent(attached);
			db.prepare("UPDATE agents SET binding=? WHERE id=?").run(token, record.id);
			const value = run({ agentId: record.id, runId: record.currentRunId });
			const ambiguous = commands(value).some((command) => command.state === "dispatching");
			return { agent: attached, token, run: value, ambiguous };
		});
	},
	claudeBinding(agentId: string): ChildBinding | undefined {
		const record = agent(agentId);
		const token = db.prepare("SELECT binding FROM agents WHERE id=?").get(agentId)?.binding;
		if (record?.runtime !== "claude-code" || !record.sessionId || typeof token !== "string") return undefined;
		const value = run({ agentId, runId: record.currentRunId });
		return { agent: record, token, run: value, ambiguous: commands(value).some((command) => command.state === "dispatching") };
	},
	/** True when the hook was this session's; `steers` are queued steering messages for Claude to read now, marked delivered (at most once). */
	claudeHook(agentId: string, input: ClaudeHookInput, now: number): boolean | { steers: string[] } {
		return transaction(() => {
			const binding = operations.claudeBinding(agentId);
			if (!binding || binding.agent.sessionId !== input.session_id) return false;
			if (input.transcript_path) saveAgent({ ...binding.agent, claudeTranscript: input.transcript_path });
			if (input.hook_event_name === "UserPromptSubmit") {
				const marker = CLAUDE_MARKER.exec(input.prompt ?? "");
				if (!marker) return false; // Human follow-ups never create or retarget managed runs.
				const ref = { agentId, runId: marker[1] };
				if (!operations.authorizeInput(ref, marker[2], binding.token)) return false;
				db.prepare("INSERT INTO claude_turns(agent,run) VALUES(?,?) ON CONFLICT(agent) DO UPDATE SET run=excluded.run").run(agentId, ref.runId);
				// Submission hooks run concurrently: another hook may still reject this input.
				// Execution is confirmed by PreToolUse/PermissionRequest or the final Stop, not receipt.
				saveRun({ ...run(ref), inputReceived: true, steerHooks: true, deadline: now + CLAUDE_START_TIMEOUT_MS, updatedAt: now });
				return true;
			}
			const active = db.prepare("SELECT run FROM claude_turns WHERE agent=?").get(agentId)?.run;
			if (typeof active !== "string") return false;
			const ref = { agentId, runId: active };
			if (!current(ref)) return false;
			let event: ExecutionEvent | undefined;
			const actor = claudeActorPrefix(input);
			const key = actor + claudePermissionKey(input);
			const pendingApprovals = () => !!db.prepare("SELECT 1 FROM claude_approvals WHERE run=? AND count>0").get(ref.runId);
			// Native children share session_id, but only the main conversation may settle the run.
			if (input.agent_id && ["Stop", "StopFailure", "SessionEnd"].includes(input.hook_event_name)) return true;
			const confirmExecution = () => saveRun(transition(run(ref), { type: "live" }, now));
			// Only the main conversation reads steers: a native child's tool batch or stop would hand them to that child.
			const takeSteers = (): string[] => {
				const value = run(ref);
				if (input.agent_id || isTerminal(value.phase) || value.cancelRequested) return [];
				const queued = commands(ref).filter((command) => command.type === "steer" && command.state === "queued");
				for (const command of queued) db.prepare("UPDATE commands SET data=? WHERE id=?").run(JSON.stringify({ ...command, state: "delivered" }), command.id);
				return queued.map((command) => command.text);
			};
			let steers: string[] = [];
			const approval = () => {
				confirmExecution();
				db.prepare("INSERT INTO claude_approvals(run,key,count) VALUES(?,?,1) ON CONFLICT(run,key) DO UPDATE SET count=count+1").run(ref.runId, key);
				event = { type: "blocked" };
			};
			switch (input.hook_event_name) {
				case "PreToolUse":
					if (input.tool_name === "AskUserQuestion") approval();
					else confirmExecution();
					break;
				case "PermissionRequest": approval(); break;
				case "Notification":
					if (input.notification_type === "permission_prompt" || input.notification_type === "elicitation_dialog") {
						// Notifications lack a tool identity. Do not duplicate a known outstanding approval.
						if (!db.prepare("SELECT 1 FROM claude_approvals WHERE run=? AND key LIKE ? AND count>0").get(ref.runId, `${actor}%`)) {
							db.prepare("INSERT OR IGNORE INTO claude_approvals(run,key,count) VALUES(?,?,1)").run(ref.runId, `${actor}notification`);
						}
						event = { type: "blocked" };
					}
					break;
				case "PostToolUse": case "PostToolUseFailure":
					db.prepare("UPDATE claude_approvals SET count=count-1 WHERE run=? AND key=? AND count>0").run(ref.runId, key);
					if (!pendingApprovals()) event = { type: "unblocked" };
					break;
				case "PostToolBatch":
					// Every tool has resolved, including manually denied tools (which emit no
					// PostToolUseFailure) and identity-free network permission notifications.
					db.prepare("DELETE FROM claude_approvals WHERE run=? AND key LIKE ?").run(ref.runId, `${actor}%`);
					confirmExecution();
					event = { type: pendingApprovals() ? "blocked" : "unblocked" };
					steers = takeSteers();
					break;
				case "Stop":
					confirmExecution();
					// A steer that arrived during the final answer keeps the turn going instead of settling the run.
					// Only from a stop no hook has continued yet: Claude Code caps consecutive blocks, and an
					// ignored block would leave the run open forever. Later steers stay queued and unread.
					if (!input.stop_hook_active) steers = takeSteers();
					if (steers.length) saveRun({ ...run(ref), stopHeld: true });
					else event = { type: "completed", result: input.last_assistant_message ?? "" };
					break;
				case "StopFailure": event = { type: "failed", error: input.error_details || input.error || "Claude Code turn failed" }; break;
				case "SessionEnd": event = { type: "failed", error: "Claude Code session ended before the task completed" }; break;
			}
			if (event) saveRun(transition(run(ref), event, now));
			return steers.length ? { steers } : true;
		});
	},
	claimNextCommand(agentId: string, token: string, streaming: boolean): Command | undefined {
		// Children poll every 200 ms; only take the write lock when a command is claimable.
		if (!nextCommand(agentId, token, streaming)) return undefined;
		return transaction(() => {
			const next = nextCommand(agentId, token, streaming);
			if (!next) return undefined;
			const { value, command } = next;
			command.state = "dispatching";
			db.prepare("UPDATE commands SET data=? WHERE id=?").run(JSON.stringify(command), command.id);
			if (command.type === "prompt") saveRun({ ...value, phase: "starting", dispatched: true, updatedAt: Date.now() });
			return command;
		});
	},
	/** Claim the queued prompt of exactly this run, only while it is current, queued and not cancelled. */
	claimPrompt(agentId: string, runId: string, token: string): Command | undefined {
		return transaction(() => {
			if (!owns(agentId, token) || agent(agentId)?.currentRunId !== runId) return undefined;
			const value = run({ agentId, runId });
			if (value.phase !== "queued" || value.cancelRequested || value.paneConflict) return undefined;
			const command = commands(value).find((item) => item.state === "queued" && item.type === "prompt");
			if (!command) return undefined;
			command.state = "dispatching";
			db.prepare("UPDATE commands SET data=? WHERE id=?").run(JSON.stringify(command), command.id);
			saveRun({ ...value, phase: "starting", dispatched: true, updatedAt: Date.now() });
			return command;
		});
	},
	/** Every runner honors the first ownership conflict for the rest of this run. */
	notePaneConflict(ref: RunRef, paneId: string): void {
		transaction(() => {
			if (!current(ref)) return;
			const value = run(ref);
			if (!isTerminal(value.phase) && !value.paneConflict) saveRun({ ...value, paneConflict: paneId });
		});
	},
	commandDelivered(command: Command, token: string): void {
		transaction(() => {
			if (!owns(command.agentId, token)) return;
			const stored = commands(command).find((item) => item.id === command.id);
			if (!stored || stored.state !== "dispatching") return;
			db.prepare("UPDATE commands SET data=? WHERE id=?").run(JSON.stringify({ ...stored, state: "delivered" }), command.id);
		});
	},
	authorizeInput(ref: RunRef, commandId: string, token: string): boolean {
		if (!owns(ref.agentId, token) || !current(ref)) return false;
		const value = run(ref);
		return !isTerminal(value.phase) && !value.cancelRequested && commands(ref).some((command) => command.id === commandId && command.type !== "abort" && command.state !== "queued");
	},
	recordExecutionEvent(ref: RunRef, token: string, event: ExecutionEvent, now: number): RunSnapshot {
		return transaction(() => {
			const value = run(ref);
			if (!owns(ref.agentId, token) || !current(ref)) return value;
			const next = transition(value, event, now);
			if (next.cancelRequested && !value.cancelRequested) addCommand(ref, "abort");
			return saveRun(next);
		});
	},
	recoverableLaunches(): LaunchRecord[] {
		return launchesWhere("json_extract(l.data,'$.stage') NOT IN ('published','closed','ambiguous')");
	},
	launches(): LaunchRecord[] { return launchesWhere(); },
	recordLaunch(ref: RunRef, owner: string, stage: LaunchStage, facts: LaunchFacts, now: number): void {
		transaction(() => {
			const value = launch(ref);
			if (value.owner !== owner) throw new Error("Launch ownership changed");
			saveLaunch({ ...value, ...facts, stage, updatedAt: now });
			if (facts.paneId) saveAgent({ ...agent(ref.agentId)!, paneId: facts.paneId });
		});
	},
	claimLaunchRecovery(ref: RunRef, previousOwner: string, owner: string, now: number): boolean {
		return transaction(() => {
			const value = launch(ref);
			if (value.owner !== previousOwner || value.stage === "published" || value.stage === "closed") return false;
			saveLaunch({ ...value, owner, updatedAt: now });
			return true;
		});
	},
	failLaunch(ref: RunRef, owner: string, error: string, stopped: boolean, now: number): RunSnapshot {
		return transaction(() => {
			if (launch(ref).owner !== owner) throw new Error("Launch ownership changed");
			return saveRun(transition(run(ref), { type: stopped ? "stopped" : "failed", error }, now));
		});
	},
	activePanes(herdrSession: string, parentPaneId: string, parentSessionFile?: string, parentMachine?: string): ActivePane[] {
		const rows = db.prepare(`SELECT a.pane, json_extract(r.data,'$.phase') AS phase FROM agents a
			JOIN runs r ON r.id=json_extract(a.data,'$.currentRunId')
			WHERE a.pane IS NOT NULL AND a.pane<>'' AND json_extract(a.data,'$.paneState') IS NULL
			AND json_extract(a.data,'$.herdrSession') = ?
			AND json_extract(a.data,'$.parentPaneId') = ?
			AND (json_extract(a.data,'$.parentSessionFile') IS NULL OR json_extract(a.data,'$.parentSessionFile') IS ?)
			AND (json_extract(a.data,'$.parentMachine') IS NULL OR json_extract(a.data,'$.parentMachine') IS ?)
			AND json_extract(r.data,'$.phase') IN ('queued','starting','running','blocked','needs-answer')
			ORDER BY a.pane`).all(herdrSession, parentPaneId, parentSessionFile ?? null, parentMachine ?? null);
		return rows.map(({ pane, phase }) => [String(pane), phase === "blocked" || phase === "needs-answer"]);
	},
	notices(parentPaneId: string, parentSessionFile?: string, parentMachine?: string): CompletionNotice[] {
		return db.prepare(`SELECT r.data,a.data AS agent_data FROM notices n JOIN runs r ON r.id=n.run JOIN agents a ON a.id=r.agent
			WHERE n.acknowledged=0 AND (json_extract(a.data,'$.parentPaneId')=? OR json_extract(a.data,'$.parentSessionFile')=?)
			AND json_extract(r.data,'$.phase') IN ('completed','failed','stopped','needs-answer')`).all(parentPaneId, parentSessionFile ?? null).flatMap((row) => {
			const value = decode<RunSnapshot>(row)!;
			const record = JSON.parse(String(row.agent_data)) as AgentRecord;
			if (parentSessionFile && record.parentSessionFile && parentSessionFile !== record.parentSessionFile) return [];
			if (parentMachine && record.parentMachine && parentMachine !== record.parentMachine) return [];
			if (record.parentPaneId !== parentPaneId) {
				if (!parentSessionFile || record.parentSessionFile !== parentSessionFile) return [];
				if (record.parentMachine) {
					if (record.parentMachine !== parentMachine) return [];
				} else {
					// Legacy remote keys are host/pane; never match a local or another host's same-named session.
					const host = (pane: string) => pane.includes("/") ? pane.slice(0, pane.lastIndexOf("/")) : undefined;
					if (host(record.parentPaneId ?? "") !== host(parentPaneId)) return [];
				}
			}
			return [{ agentId: value.agentId, runId: value.runId, id: value.runId, agent: record, run: value }];
		});
	},
	/** A running child's message to its run's inbox, or else to the conversation that owns it now; later owners never see it. Repeating an id changes nothing. */
	postMessage(ref: RunRef, token: string, id: string, text: string): void {
		transaction(() => {
			const value = run(ref);
			if (!owns(ref.agentId, token) || !current(ref) || isTerminal(value.phase) || value.cancelRequested) throw new Error("This run is over; its parent takes no more messages from it.");
			const { parentSessionFile, parentMachine, parentPaneId } = agent(ref.agentId)!;
			const owner = value.parentInbox ?? parentSessionFile;
			// A remote parent's pane key is host/pane.
			if (parentMachine || parentPaneId?.includes("/")) throw new Error("Your parent is on another machine, which messages do not reach.");
			if (!owner) throw new Error("Your parent's conversation is not saved, so it has no inbox.");
			const stored = db.prepare("SELECT text FROM parent_messages WHERE id=?").get(id);
			if (stored && stored.text !== text) throw new Error("This tool call was already used for a different message.");
			if (!stored) db.prepare("INSERT INTO parent_messages(id,run,owner,text) VALUES(?,?,?,?)").run(id, ref.runId, owner, text);
		});
	},
	/** Unacknowledged messages to this conversation or inbox, oldest first, also from runs that have ended since. */
	messages(owner: string): ChildMessage[] {
		return db.prepare(`SELECT m.seq,m.id,m.run,m.text,a.data AS agent_data FROM parent_messages m JOIN runs r ON r.id=m.run JOIN agents a ON a.id=r.agent
			WHERE m.acknowledged=0 AND m.owner=? ORDER BY m.seq`).all(owner).map(childMessage);
	},
	acknowledgeMessage(id: string): void {
		transaction(() => { db.prepare("UPDATE parent_messages SET acknowledged=1 WHERE id=?").run(id); });
	},
	acknowledgeNotice(runId: string): void {
		transaction(() => { db.prepare("UPDATE notices SET acknowledged=1 WHERE run=?").run(runId); });
	},
	retireOwner(owner: string): void {
		transaction(() => { db.prepare("INSERT OR IGNORE INTO retired_owners(id) VALUES(?)").run(owner); });
	},
	ownerRetired(owner: string): boolean {
		return !!db.prepare("SELECT id FROM retired_owners WHERE id=?").get(owner);
	},
	releasePlacement(ref: RunRef): void {
		transaction(() => {
			const value = launch(ref);
			if (value.stage === "published") saveLaunch({ ...value, stage: "closed" });
		});
	},
	tryPlacementLock(owner: string): boolean {
		if (placementOwner) return false;
		try { placement.exec("BEGIN IMMEDIATE"); }
		catch (error) {
			if (isBusy(error) || /database is locked/.test(String(error))) return false;
			throw error;
		}
		placementOwner = owner;
		return true;
	},
	releasePlacementLock(owner: string): void {
		if (placementOwner !== owner) throw new Error("Placement ownership changed");
		placement.exec("ROLLBACK");
		placementOwner = undefined;
	},
};

/** On Windows, a path without a drive or UNC share resolves against each process's current drive, which may differ. */
function fullyQualified(path: string): boolean {
	if (process.platform !== "win32") return isAbsolute(path);
	return /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(path);
}

export type StoreOperations = typeof operations;

/** A slow operation replies when it is done, without holding the store calls behind it. */
function serve(request: { id: number; operation: keyof StoreOperations; args: unknown[] }, reply: (value: object) => void) {
	const failed = (error: unknown) => reply({ id: request.id, error: error instanceof Error ? error.message : String(error) });
	try {
		if (!Array.isArray(request.args)) throw new Error("Malformed Herdr control request");
		const operation = operations[request.operation] as (...args: unknown[]) => unknown;
		if (typeof operation !== "function") throw new Error("Unknown Herdr control operation");
		const value = databaseDiagnostics(request.operation, () => operation(...request.args));
		if (value instanceof Promise) value.then((settled) => reply({ id: request.id, value: settled }), failed);
		else reply({ id: request.id, value });
	} catch (error) {
		failed(error);
	}
}

/** Runs alongside store calls, because a slow Herdr command must not hold their serial queue. */
function runHerdr(request: { id: number; args: unknown[] }, children: Set<ChildProcess>, reply: (value: object) => void) {
	const [args, timeout] = request.args;
	if (!Array.isArray(args) || !args.every((item) => typeof item === "string") || typeof timeout !== "number") {
		reply({ id: request.id, error: "Malformed Herdr control request" });
		return;
	}
	const child = spawn(process.env.HERDR_BIN_PATH || "herdr", args, { timeout, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
	children.add(child);
	let stdout = "";
	let stderr = "";
	child.stdout!.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
	child.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
	child.on("error", (error: NodeJS.ErrnoException) => {
		children.delete(child);
		// No value tells the parent this machine's PATH lacks Herdr, so its own route must do.
		reply(error.code === "ENOENT" ? { id: request.id } : { id: request.id, error: error.message });
	});
	child.on("close", (code) => {
		if (children.delete(child)) reply({ id: request.id, value: { code, stdout, stderr } });
	});
}

if (parentPort) parentPort.on("message", (request) => serve(request, (reply) => parentPort!.postMessage(reply)));
else {
	// A remote parent's PID cannot be probed here, so this channel's lifetime stands in for the parent's.
	// Ending the channel, including by a parent crash, retires every launch owner seen on it.
	const owners = new Set<string>();
	const children = new Set<ChildProcess>();
	const ownerArgument: Partial<Record<keyof StoreOperations, number>> = { reserveAgent: 2, recordLaunch: 1, claimLaunchRecovery: 2 };
	let finished = false;
	const finish = () => {
		if (finished) return;
		finished = true;
		for (const owner of owners) {
			try { operations.retireOwner(owner); } catch {}
		}
		for (const child of children) child.kill("SIGKILL");
		process.exit(0);
	};
	// Requests are serial, matching the worker's single message queue.
	createInterface({ input: process.stdin }).on("line", (line) => {
		let request: Parameters<typeof serve>[0] | undefined;
		try { request = JSON.parse(line); }
		catch { return; } // A stray line must not end the process and drop the placement lock it holds.
		if (typeof request?.id !== "number") return;
		if ((request.operation as string) === "herdr" && Array.isArray(request.args)) {
			runHerdr(request, children, (reply) => process.stdout.write(JSON.stringify(reply) + "\n"));
			return;
		}
		const index = ownerArgument[request.operation];
		const owner = index === undefined || !Array.isArray(request.args) ? undefined : request.args[index];
		if (typeof owner === "string") owners.add(owner);
		serve(request, (reply) => process.stdout.write(JSON.stringify(reply) + "\n"));
	}).on("close", finish);
	// A reply written after the connection closed fails with EPIPE; that is the end of the channel too.
	process.stdout.on("error", finish);
	process.on("SIGHUP", finish);
	process.on("SIGTERM", finish);
}
