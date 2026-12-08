import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stateDirectory } from "./record.ts";
import { monthName, parseRows } from "./read.ts";

// hc exec takes an argv, not a shell command. The reader needs only Node on the remote;
// it does not install agents, start panes, or write to the remote filesystem.
const remoteReader = `
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { homedir } = require('node:os');
const dir = join(process.platform === 'win32'
	? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
	: process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'agent-issues');
const month = process.argv[1];
const valid = ${monthName};
if (month && !valid.test(month)) throw new Error('Invalid month');
let result;
try {
	result = month ? readFileSync(join(dir, month), 'utf8')
		: readdirSync(dir, { withFileTypes: true }).filter(file => file.isFile() && valid.test(file.name)).map(file => file.name);
} catch (error) {
	if (month || error.code !== 'ENOENT') throw error;
	result = [];
}
process.stdout.write(JSON.stringify(result));
`;

function hcJson(args: string[]): unknown {
	const run = spawnSync(process.env.HC_BIN_PATH || "hc", args, {
		encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, windowsHide: true,
	});
	if (run.error) throw run.error;
	if (run.status !== 0) throw new Error(`hc exited with ${run.status ?? run.signal}`);
	return JSON.parse(run.stdout);
}

export function collectIssues(): { machines: number; issues: number; errors: string[] } {
	const listing = hcJson(["machine", "ls", "--json"]) as { machines?: { name: string; id: string; temporary?: boolean }[] };
	if (!Array.isArray(listing?.machines)) throw new Error("hc did not return a saved machine list");
	const result = { machines: 0, issues: 0, errors: [] as string[] };
	for (const machine of listing.machines) {
		if (machine.temporary) continue;
		if (typeof machine.name !== "string" || !machine.name || typeof machine.id !== "string" || !machine.id) {
			result.errors.push("Invalid saved machine in hc listing");
			continue;
		}
		try {
			const args = ["exec", "--on", machine.name, "--timeout", "20", "--", "node", "-e", remoteReader, "--"];
			const months = hcJson(args);
			if (!Array.isArray(months) || !months.every(month => typeof month === "string" && monthName.test(month))) {
				throw new Error("Invalid remote month list");
			}
			const cache = join(stateDirectory(), "machines", `machine-${encodeURIComponent(machine.id)}`);
			for (const month of months) {
				const contents = hcJson([...args, month]);
				if (typeof contents !== "string") throw new Error(`Invalid remote snapshot for ${month}`);
				const rows = parseRows(contents);
				mkdirSync(cache, { recursive: true, mode: 0o700 });
				const temp = join(cache, `${randomUUID()}.tmp`);
				try {
					writeFileSync(temp, rows.map(row => `${JSON.stringify(row)}\n`).join(""), { mode: 0o600, flag: "wx" });
					renameSync(temp, join(cache, month));
				} finally { rmSync(temp, { force: true }); }
				result.issues += rows.length;
			}
			result.machines++;
		} catch (error) {
			result.errors.push(`${machine.name}: ${error instanceof Error ? error.message : "collection failed"}`);
		}
	}
	return result;
}
