// SessionStart: sidecars belong to the Claude pane, so a conversation that continues under a new transcript
// (/clear) hands them over. The pane's last transcript is recorded under the state dir to know the previous one.
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SessionStartInput { sessionId?: string; transcript?: string; source?: string }

export function parseSessionStart(text: string): SessionStartInput {
	try {
		const value = JSON.parse(text) as Record<string, unknown>;
		const string = (key: string) => typeof value[key] === "string" && value[key] ? value[key] as string : undefined;
		return { sessionId: string("session_id"), transcript: string("transcript_path"), source: string("source") };
	} catch { return {}; }
}

/** Claude writes the current model and effort on main-thread assistant entries. Read from the end:
 * a long session can contain hundreds of megabytes of request data. Ignore an append still in progress. */
export function claudeStarter(transcript?: string) {
	if (!transcript) return;
	let fd: number;
	try { fd = openSync(transcript, "r"); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	try {
		const suffix: string[] = [];
		let last = true;
		const chunk = Buffer.alloc(65536);
		for (let end = fstatSync(fd).size; end > 0;) {
			const size = Math.min(end, chunk.length);
			end -= size;
			if (readSync(fd, chunk, 0, size, end) !== size) throw new Error(`Could not read ${transcript}`);
			// Only model and effort are needed (ASCII). Join a large split row just once.
			const lines = chunk.toString("latin1", 0, size).split("\n");
			for (let i = lines.length - 1; i >= 0; i--) {
				suffix.push(lines[i]);
				if (i === 0 && end) break;
				const line = suffix.reverse().join("");
				suffix.length = 0;
				const incomplete = last;
				last = false;
				if (!line.includes('"assistant"')) continue;
				let entry;
				try { entry = JSON.parse(line); }
				catch {
					if (incomplete) continue;
					throw new Error(`Invalid Claude transcript entry in ${transcript}`);
				}
				const model = entry?.message?.model;
				if (entry?.type === "assistant" && !entry.isSidechain && typeof model === "string" && model.startsWith("claude-")) {
					return { model, thinking: entry.effort ?? entry.perTurnEffort };
				}
			}
		}
	} finally { closeSync(fd); }
}

const transcriptFile = (dir: string, owner: string) => join(dir, "runner", `${owner}.transcript`);

/** The transcript recorded for the pane, if any. */
export function recordedTranscript(dir: string, owner: string): string | undefined {
	try { return readFileSync(transcriptFile(dir, owner), "utf8").trim() || undefined; } catch { return undefined; }
}

export function recordTranscript(dir: string, owner: string, transcript: string): void {
	const file = transcriptFile(dir, owner);
	mkdirSync(join(dir, "runner"), { recursive: true });
	writeFileSync(`${file}.tmp`, `${transcript}\n`);
	renameSync(`${file}.tmp`, file);
}
