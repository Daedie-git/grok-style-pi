import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizeIssue, stateDirectory, type IssueRecord } from "./record.ts";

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
			const row = sanitizeIssue(JSON.parse(line));
			if (row) return [row];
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
