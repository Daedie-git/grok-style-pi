import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { collectIssues } from "./collect.ts";
import { categories, isCategory, mainWorktree, recordIssue, type IssueRecord } from "./record.ts";
import { listIssues } from "./read.ts";

const usage = `Usage:
  agent-issue add --category C --summary S [--details D]
  agent-issue list [--since DATE] [--category C] [--all-machines]
  agent-issue stats
  agent-issue collect
  agent-issue promote <id> [--yes]

Categories: ${categories.join(", ")}`;

function issueRequest(request: object): Record<string, unknown> {
	const run = spawnSync("herdr-issues", ["request", "--json", JSON.stringify(request)], {
		encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", windowsHide: true,
	});
	if (run.error) throw run.error;
	const reply = JSON.parse(run.stdout) as { ok?: boolean; result?: Record<string, unknown>; error?: { message?: string } };
	if (run.status !== 0 || !reply.ok || !reply.result) throw new Error(reply.error?.message ?? "herdr-issues request failed");
	return reply.result;
}

async function promote(issue: IssueRecord, local: boolean, yes: boolean): Promise<number> {
	let repoId;
	let unavailable;
	const checkout = issue.repoRoot;
	if (local && checkout) {
		try {
			let path = checkout;
			let repo = issueRequest({ type: "repo.resolve", path });
			if (repo.state === "unregistered" || repo.state === "ambiguous") {
				const main = mainWorktree(checkout);
				if (main !== checkout && (!issue.mainCheckoutRoot || issue.mainCheckoutRoot === main)) {
					path = main;
					repo = issueRequest({ type: "repo.resolve", path });
				}
			}
			if (repo.state === "registered" && typeof repo.repoId === "string") repoId = repo.repoId;
			else unavailable = `Checkout is not registered: ${path}`;
		} catch (error) { unavailable = `Could not resolve repository: ${error instanceof Error ? error.message : "unknown error"}`; }
	} else unavailable = "No local registered checkout is associated with this issue";
	const request = {
		type: "issue.create", repoId: repoId ?? "<registered repoId>", title: issue.summary,
		body: [issue.details, `Agent issue ${issue.id}\nCategory: ${issue.category}\nSource: ${issue.source}\nHost: ${issue.host}\nRecorded: ${issue.time}\nWorking directory: ${issue.cwd}`].filter(Boolean).join("\n\n"),
		idempotencyKey: `agent-issue-${issue.id}`,
	};
	console.log(JSON.stringify(request, null, 2));
	if (!repoId) {
		console.error(`${unavailable}. Replace the repoId placeholder and pass this JSON to herdr-issues request --json to file it manually.`);
		return 1;
	}
	if (!yes) {
		if (!process.stdin.isTTY) {
			console.error("Preview only. Use --yes to file from a non-interactive shell.");
			return 0;
		}
		const prompt = createInterface({ input: process.stdin, output: process.stdout });
		try { if (!/^y(?:es)?$/i.test((await prompt.question("File this issue? [y/N] ")).trim())) return 0; }
		finally { prompt.close(); }
	}
	const filed = issueRequest(request);
	if (typeof filed.issueId !== "string") throw new Error("herdr-issues did not return an issue ID");
	console.log(`Filed ${filed.issueId}`);
	return 0;
}

export async function runCli([command, ...args]: string[]): Promise<number> {
	try {
		switch (command) {
			case undefined: case "--help": case "-h": console.log(usage); return 0;
			case "add": {
				const { values } = parseArgs({ args, options: { category: { type: "string" }, summary: { type: "string" }, details: { type: "string" } } });
				if (!isCategory(values.category) || !values.summary?.trim()) throw new Error("add requires --category C and --summary S");
				const result = recordIssue({ category: values.category, summary: values.summary, details: values.details, source: "agent" });
				if (!result.ok) throw new Error(result.message);
				console.log(result.issue.id);
				return 0;
			}
			case "list": {
				const { values } = parseArgs({ args, options: { since: { type: "string" }, category: { type: "string" }, "all-machines": { type: "boolean" } } });
				const since = values.since === undefined ? -Infinity : Date.parse(values.since);
				if (Number.isNaN(since)) throw new Error("Invalid --since date");
				if (values.category !== undefined && !isCategory(values.category)) throw new Error("Invalid --category");
				for (const issue of listIssues(values["all-machines"])) {
					if (Date.parse(issue.time) >= since && (!values.category || issue.category === values.category)) console.log(JSON.stringify(issue));
				}
				return 0;
			}
			case "stats": {
				parseArgs({ args, options: {} });
				const issues = listIssues();
				const byCategory = Object.fromEntries(categories.map(category => [category, 0]));
				for (const issue of issues) byCategory[issue.category]++;
				console.log(JSON.stringify({ total: issues.length, byCategory }));
				return 0;
			}
			case "collect": {
				parseArgs({ args, options: {} });
				const result = collectIssues();
				console.log(`Collected ${result.issues} records from ${result.machines} machine(s).`);
				for (const error of result.errors) console.error(error);
				return result.errors.length ? 1 : 0;
			}
			case "promote": {
				const { values, positionals } = parseArgs({ args, options: { yes: { type: "boolean" } }, allowPositionals: true });
				if (positionals.length !== 1) throw new Error("promote requires one issue ID");
				const local = listIssues().find(issue => issue.id === positionals[0]);
				const issue = local ?? listIssues(true).find(issue => issue.id === positionals[0]);
				if (!issue) throw new Error(`Unknown issue: ${positionals[0]}`);
				return await promote(issue, !!local, !!values.yes);
			}
			default: throw new Error(`Unknown command: ${command}. Run agent-issue --help for usage.`);
		}
	} catch (error) {
		console.error(`agent-issue: ${error instanceof Error ? error.message : "unexpected failure"}`);
		return 1;
	}
}
