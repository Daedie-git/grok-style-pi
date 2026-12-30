export const START_TIMEOUT_MS = 15_000;

export type ActivePane = [paneId: string, blocked: boolean];
/** An empty machine name means the coordinating Pi's own host. Empty rows are authoritative. */
export type ActivePaneScope = [machine: string, rows: ActivePane[]];

export interface RunRef {
	agentId: string;
	runId: string;
	/** What the starter should tell the user about this start. Only the call that started a terminal returns it. */
	warning?: string;
}

export type RunPhase = "queued" | "starting" | "running" | "blocked" | "completed" | "failed" | "stopped" | "needs-answer";

export interface RunSnapshot extends RunRef {
	phase: RunPhase;
	result?: string;
	error?: string;
	accepted: boolean;
	/** The prompt was claimed for dispatch, not necessarily delivered. */
	dispatched?: true;
	/** Claude input-hook receipt is durable dispatch evidence, not execution acceptance. */
	inputReceived?: boolean;
	/** This run's prompt reached hooks that hand over steers; hooks from an older install never set it. */
	steerHooks?: true;
	/** Why this run's terminal did not start as asked, shown with the run wherever it is read. */
	warning?: string;
	/** A stop hook already held this run open for a steer. Claude Code may not continue a second time, so later steers are refused. */
	stopHeld?: true;
	cancelRequested: boolean;
	deadline: number;
	/** Set when this run's start window differs from START_TIMEOUT_MS. */
	startTimeoutMs?: number;
	/** Where this run's messages to its parent go, when that is not the parent's conversation. Fixed when the run starts. */
	parentInbox?: string;
	/** A pane seen running another session while this run's prompt waited; the prompt is not claimed while it is set. */
	paneConflict?: string;
	turns: number;
	updatedAt: number;
}

export type ExecutionEvent =
	| { type: "live" }
	| { type: "blocked" | "unblocked" }
	| { type: "turn"; maxTurns?: number }
	| { type: "completed" | "failed" | "stopped" | "needs-answer"; result?: string; error?: string };

export function isTerminal(phase: RunPhase): boolean {
	return phase === "completed" || phase === "failed" || phase === "stopped" || phase === "needs-answer";
}

export function expireUnaccepted(run: RunSnapshot, now: number): RunSnapshot {
	if (isTerminal(run.phase) || run.phase === "blocked" || run.accepted || !run.deadline || run.deadline > now) return run;
	return {
		...run, phase: "failed", updatedAt: now,
		error: run.cancelRequested
			? "The child did not acknowledge cancellation. The pane may still be live."
			: run.paneConflict
				? `Herdr reported another session in pane ${run.paneConflict}${run.dispatched ? "" : ", so nothing was sent"}; resume to continue in a fresh run.`
				: "The agent started, but the pane did not confirm task execution.",
	};
}

/** Execution transitions run inside the control database transaction. Terminal results are immutable. */
export function transition(run: RunSnapshot, event: ExecutionEvent, now: number): RunSnapshot {
	if (isTerminal(run.phase)) return run;
	const next = { ...run, updatedAt: now };
	switch (event.type) {
		case "live":
			if (run.phase !== "starting" && run.phase !== "blocked" && !run.accepted) return run;
			next.accepted = true;
			next.phase = run.phase === "blocked" ? "blocked" : "running";
			break;
		case "blocked":
		case "unblocked":
			if (!run.accepted && run.phase !== "starting" && run.phase !== "blocked") return run;
			next.phase = event.type === "blocked" ? "blocked" : run.accepted ? "running" : "starting";
			if (event.type === "unblocked" && !run.accepted) next.deadline = now + (run.startTimeoutMs ?? START_TIMEOUT_MS);
			break;
		case "turn":
			if (!run.accepted) return run;
			next.turns++;
			if (event.maxTurns != null && next.turns >= event.maxTurns) {
				next.cancelRequested = true;
				next.error = `Turn limit of ${event.maxTurns} reached`;
			}
			break;
		default:
			if (event.type === "completed" && !run.accepted) return run;
			next.phase = run.cancelRequested ? "stopped" : event.type;
			next.result = event.result;
			next.error = run.cancelRequested ? run.error ?? "Stopped" : event.error;
	}
	return next;
}
