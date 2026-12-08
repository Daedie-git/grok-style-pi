import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isCategory, stateDirectory, type IssueRecord } from "./record.ts";

export const monthName = /^\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/;

export function entries(directory: string) {
	try { return readdirSync(directory, { withFileTypes: true }); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

export function parseRows(text: string): IssueRecord[] {
	const lines = text.split("\n");
	lines.pop(); // An append in progress is not a complete record yet.
	return lines.flatMap(line => {
		try {
			const row = JSON.parse(line) as IssueRecord;
			if (row && isCategory(row.category) && typeof row.time === "string" && Number.isFinite(Date.parse(row.time))
				&& [row.id, row.host, row.cwd, row.source].every(value => typeof value === "string" && value)
				&& typeof row.summary === "string" && row.summary.length <= 200
				&& (row.details === undefined || (typeof row.details === "string" && row.details.length <= 2000))
				&& [row.repoRoot, row.branch, row.agent, row.model, row.session, row.sidecarSlot, row.sidecarRole].every(value => value === undefined || typeof value === "string")) {
				const { id, time, host, cwd, repoRoot, branch, agent, model, session, sidecarSlot, sidecarRole, category, summary, details, source } = row;
				return [{ id, time, host, cwd, repoRoot, branch, agent, model, session, sidecarSlot, sidecarRole, category, summary, details, source }];
			}
		} catch { /* Ignore damaged records without hiding intact ones. */ }
		return [];
	});
}

export function listIssues(allMachines = false, directory = stateDirectory()): IssueRecord[] {
	const cache = join(directory, "machines");
	const directories = allMachines ? [directory, ...entries(cache).filter(entry => entry.isDirectory()).map(entry => join(cache, entry.name))] : [directory];
	const byId = new Map<string, IssueRecord>();
	for (const path of directories) {
		for (const file of entries(path)) {
			if (!file.isFile() || !monthName.test(file.name)) continue;
			for (const issue of parseRows(readFileSync(join(path, file.name), "utf8"))) {
				if (!byId.has(issue.id)) byId.set(issue.id, issue);
			}
		}
	}
	return [...byId.values()].sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
}
