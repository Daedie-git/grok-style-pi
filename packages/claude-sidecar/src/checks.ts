// Launcher-run checks of an implementer's work. They persist on the slot, so answers and idle steers rerun them,
// until another ask replaces them or `--no-checks` clears them.
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { changeManifest, toplevel, gitText } from "../herdr-runner/src/review-git.ts";

interface SavedChecks {
	cwd: string;
	root: string;
	start: string;
	/** The manifest of the tree when the ask was sent. */
	before: string[];
	/** Escaped name to real path, recorded before the task. */
	names: Record<string, string>;
	accept: string[];
	scope: string[];
}

/** Bash glob matching, where `*` crosses directories. */
export function globMatch(path: string, glob: string): boolean {
	let source = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*") source += ".*";
		else if (c === "?") source += ".";
		else if (c === "\\" && i + 1 < glob.length) source += glob[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		else if (c === "[") {
			const end = glob.indexOf("]", i + 2);
			if (end < 0) source += "\\[";
			else {
				const body = glob.slice(i + 1, end).replace(/^[!^]/, "^").replace(/\\/g, "\\\\");
				source += `[${body}]`;
				i = end;
			}
		} else source += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
	try { return new RegExp(`^${source}$`, "s").test(path); } catch { return false; }
}

const byBytes = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export function acceptTimeoutSeconds(env: NodeJS.ProcessEnv, warn: (message: string) => void): number {
	const value = env.SIDECAR_ACCEPT_TIMEOUT_S;
	const seconds = Number(value ?? 1800);
	if (Number.isFinite(seconds) && seconds > 0 && seconds * 1000 <= 2 ** 31 - 1) return seconds;
	warn(`sidecar: invalid SIDECAR_ACCEPT_TIMEOUT_S ${JSON.stringify(value)}; using 1800 s\n`);
	return 1800;
}

export class Checks {
	private readonly file: string;
	private readonly dir: string;
	private readonly saved: SavedChecks | undefined;
	constructor(dir: string, slotName: string) {
		this.dir = dir;
		this.file = join(dir, `${slotName}.checks.json`);
		this.saved = this.read();
	}

	private read(): SavedChecks | undefined {
		if (!existsSync(this.file)) return undefined;
		try { return JSON.parse(readFileSync(this.file, "utf8")) as SavedChecks; } catch { return undefined; }
	}

	active(): boolean { return !!this.saved; }
	clear(): void { rmSync(this.file, { force: true }); }

	/** Records the commands and scope with the tree as it is now. Throws Error with the launcher's message. */
	save(cwd: string, accept: string[], scope: string[]): void {
		const root = toplevel(cwd);
		if (!root) throw new Error("--accept and --scope need a git checkout; run the ask from the implementer's checkout");
		const start = gitText(cwd, ["rev-parse", "HEAD"])!;
		// Files already dirty before the task are not the implementer's unless they change again.
		const before = changeManifest(cwd, start, this.dir);
		if (!before) throw new Error("could not fingerprint the working tree");
		writeFileSync(this.file, JSON.stringify({ cwd, root, start, before: before.lines, names: Object.fromEntries(before.names), accept, scope } satisfies SavedChecks) + "\n");
	}

	/** The implementer's completion contract, with what the launcher will check. */
	contract(seconds: number | undefined): string {
		const checks = this.saved;
		const lines = [
			"## Completion contract",
			"",
			"- First line of your report: `Status: done`, `Status: partial` or `Status: blocked`. Partial work is never done.",
			"- Exercise the change through the real entry point a user or caller uses (the CLI command, editor action, app or service run), not only tests that call internals directly. A section `## Verified` quotes each command you ran and its result.",
			"- A section `## Not verified` lists what you did not run (GPU, other platforms, slow suites) and why.",
			"- Change only what the task needs, as the smallest diff that follows the repository's rules. List anything else you think should change under `## Suggested follow-ups` instead of doing it. A section `## Files changed` lists every file you touched.",
			"- A section `## Additions` names each new function, type, option, flag, fallback, file or dependency you added and the part of the task that required it, or says `none`. Remove any addition the task does not require before reporting.",
		];
		if (checks) {
			for (const command of checks.accept) lines.push(`- After your report, the launcher runs \`${command}\` itself in \`${checks.cwd}\` with a timeout of ${seconds} s (SIDECAR_ACCEPT_TIMEOUT_S) and shows its result to Claude. Running it while iterating is optional.`);
			if (checks.scope.length) lines.push(`- Scope: change only files matching ${checks.scope.map((glob) => `\`${glob}\``).join(", ")}. The launcher flags any other file you change.`);
		}
		return lines.join("\n");
	}

	/** Prepends the launcher's own scope and acceptance results to REPORT, whose log files go next to REPORT_PATH. */
	async run(report: string, reportPath: string, seconds: number, graceMs = 30_000): Promise<{ body: string; failed: boolean }> {
		const checks = this.saved;
		if (!checks) return { body: report, failed: false };
		let failed = false;
		const out = ["", `Run by the launcher after the sidecar reported, in \`${checks.cwd}\`.`, ""];
		if (checks.scope.length) {
			try {
				const now = changeManifest(checks.root, checks.start, this.dir);
				if (!now) throw new Error("Git could not read the tree");
				// Both sides: a file the task created or edited, and a dirty file it reverted or deleted.
				const before = new Set(checks.before);
				const after = new Set(now.lines);
				const keys = new Set<string>();
				for (const line of before) if (!after.has(line)) keys.add(line.split("\t")[0]);
				for (const line of after) if (!before.has(line)) keys.add(line.split("\t")[0]);
				const outside = [...keys].filter(Boolean).sort(byBytes).filter((key) => {
					const path = now.names.get(key) ?? checks.names[key] ?? key;
					return !checks.scope.some((glob) => globMatch(path, glob));
				});
				failed = outside.length > 0;
				out.push(failed ? `- **Outside the stated scope:** ${outside.join(" ")}` : `- Scope: every changed file is within ${checks.scope.join(", ")}.`);
			} catch (error) {
				failed = true;
				out.push(`- Scope: could not fingerprint \`${checks.root}\`: ${error instanceof Error ? error.message : String(error)}.`);
			}
		}
		let n = 0;
		for (const command of checks.accept) {
			const log = `${reportPath.replace(/\.md$/, "")}.accept-${++n}.log`;
			const reason = await runCommand(command, checks.cwd, log, seconds, graceMs);
			if (reason) failed = true;
			const tail = readFileSync(log, "utf8").replace(/\n$/, "").split("\n").slice(-20).join("\n");
			out.push(`- Acceptance \`${command}\`: ${reason ? `**FAIL, ${reason}**` : "**PASS**"} (log: ${log})`, "", "```", ...(tail ? [tail] : []), "```");
		}
		return { body: [`## Launcher checks: ${failed ? "FAIL" : "PASS"}`, ...out, "", report].join("\n"), failed };
	}
}

/** Runs `bash -c COMMAND` with output to LOG and returns the failure reason, if any. */
function runCommand(command: string, cwd: string, log: string, seconds: number, graceMs: number): Promise<string | undefined> {
	const fd = openSync(log, "w");
	return new Promise((resolve) => {
		const windows = process.platform === "win32";
		const child = spawn("bash", ["-c", command], { cwd, stdio: ["ignore", fd, fd], detached: !windows, windowsHide: true });
		closeSync(fd);
		let timedOut = false;
		const timer = setTimeout(async () => {
			timedOut = true;
			let killError: string | undefined;
			if (child.pid !== undefined) {
				if (windows) {
					const killed = spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true, encoding: "utf8", timeout: graceMs });
					if (killed.status !== 0) killError = killed.error?.message ?? (killed.stderr?.trim() || `taskkill exited ${killed.status}`);
				} else {
					const group = -child.pid;
					try { process.kill(group, "SIGTERM"); } catch {}
					// The group's descendants may survive SIGTERM even if bash exits during the grace period.
					await delay(graceMs);
					try { process.kill(group, "SIGKILL"); }
					catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ESRCH") killError = (error as Error).message;
					}
				}
			}
			// A failed kill must not keep the launcher alive indefinitely.
			if (killError) child.unref();
			resolve(`timed out after ${seconds} s${killError ? `; could not kill the process tree: ${killError}` : ""}`);
		}, seconds * 1000);
		const finish = (reason?: string) => {
			if (timedOut) return;
			clearTimeout(timer);
			resolve(reason);
		};
		child.once("error", (error) => finish(`could not start: ${error.message}`));
		child.once("exit", (code, signal) => finish(code === 0 ? undefined : signal ? `signal ${signal}` : `exit ${code}`));
	});
}
