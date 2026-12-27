// The user's switch between this repository's own local subagents and furycrew (~/git/furycrew), for the Pi extension and
// the Claude sidecar alike. Reviews and agents on another machine always stay here: furycrew has neither.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Read for each new task, so that open conversations follow the switch. Without the file nothing changes. */
export function furycrewRunsLocalAgents(env: NodeJS.ProcessEnv = process.env): boolean {
	const folder = env.XDG_CONFIG_HOME || (env.HOME && join(env.HOME, ".config"));
	if (!folder) return false;
	const file = join(folder, "subagents.json");
	let text: string;
	try { text = readFileSync(file, "utf8"); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	let local: unknown;
	try { local = JSON.parse(text)?.local; } catch {}
	if (local !== "own" && local !== "furycrew") throw new Error(`${file} must say {"local": "own"} or {"local": "furycrew"}`);
	return local === "furycrew";
}

/** For texts at startup, which a broken file must not stop. The next task that is refused or started reports it. */
export function announcesFurycrew(env?: NodeJS.ProcessEnv): boolean {
	try { return furycrewRunsLocalAgents(env); } catch { return false; }
}

export const FURYCREW_INSTEAD = "The user switched local agents to furycrew. Use its tools `mcp__furycrew__start`, `send`, `wait`, `stop` and `list`, or run `furycrew guide` if you do not have them.";

/** Counted by furycrew's scripts/trial.py: how often an agent still reached for these. */
export function countRefusal(harness: "claude" | "pi", tool: string, env: NodeJS.ProcessEnv = process.env): void {
	const state = env.XDG_STATE_HOME || join(env.HOME ?? "", ".local", "state");
	try { appendFileSync(join(state, "furycrew-refused.jsonl"), JSON.stringify({ at: Math.floor(Date.now() / 1000), harness, tool }) + "\n"); }
	catch {} // Only a count.
}
