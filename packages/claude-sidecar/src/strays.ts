// Prints the record of each job this conversation started whose report it has not received, from another owner's job
// directory: the session moved to another terminal, or started the job under a name it shared with other sessions.
// Only the transcript says whose a job is; a directory or its .delivered markers may be another session's.
//   node src/strays.ts TRANSCRIPT JOB_DIR
import { createReadStream, existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const TOOL = "mcp__claude-sidecar__sidecar";
const ID = "(\\d{14}-[a-z0-9-]+-[0-9a-f]{8})";
// Quiet applies only if the eventual result is a bare receipt. Recover the job before deciding.
const STARTED = new RegExp(`^Started job ${ID}; (?:its result arrives as a message|a queue receipt alone will be recorded without a message)`);
const REPORT = new RegExp(`^(?:The claude-sidecar plugin sent a message:\\n)?Sidecar job ${ID} exited `);

/** A record's text blocks: a content string, or the text of each block or entry. */
const texts = (content: unknown): string[] => typeof content === "string" ? [content]
	: Array.isArray(content) ? content.flatMap((part) => typeof part === "string" ? [part] : typeof part?.text === "string" ? [part.text] : []) : [];

async function read(transcript: string, started: Set<string>, reported: Set<string>): Promise<void> {
	const calls = new Set<string>();
	const match = (into: Set<string>, pattern: RegExp, content: unknown) => {
		for (const text of texts(content)) {
			const id = pattern.exec(text)?.[1];
			if (id) into.add(id);
		}
	};
	for await (const line of createInterface({ input: createReadStream(transcript), crlfDelay: Infinity })) {
		// Most records concern neither, and transcripts run to hundreds of megabytes.
		if (!line.includes(TOOL) && !line.includes("Started job ") && !line.includes("Sidecar job ")) continue;
		let record;
		try { record = JSON.parse(line); } catch { continue; }
		const content = record?.message?.content;
		if (record?.type === "assistant" && Array.isArray(content)) {
			for (const part of content) if (part?.type === "tool_use" && part.name === TOOL) calls.add(part.id);
		} else if (record?.type === "user") {
			// A report arrives as the plugin's own prompt; what the user or a tool says about one does not count.
			if (record.origin?.kind === "plugin" && record.origin.name === "claude-sidecar") match(reported, REPORT, content);
			else if (Array.isArray(content)) for (const part of content) if (part?.type === "tool_result" && calls.has(part.tool_use_id)) match(started, STARTED, part.content);
		} else if (record?.type === "attachment" && record.attachment?.type === "hook_additional_context") {
			match(reported, REPORT, record.attachment.content);
		}
	}
}

const [transcript, own] = process.argv.slice(2);
if (transcript && own && existsSync(transcript)) {
	const started = new Set<string>(), reported = new Set<string>();
	await read(transcript, started, reported);
	// Subagents start jobs too, and record them in their own transcripts; a workflow's lie further down.
	const subagents = join(transcript.replace(/\.jsonl$/, ""), "subagents");
	if (existsSync(subagents)) {
		for (const file of readdirSync(subagents, { recursive: true, encoding: "utf8" })) {
			if (file.endsWith(".jsonl")) await read(join(subagents, file), started, reported);
		}
	}
	const wanted = [...started].filter((id) => !reported.has(id));
	if (wanted.length) {
		// The band passes its directory with `/` before the owner also on Windows; print paths in that shape.
		const root = dirname(own), owners = readdirSync(root);
		for (const id of wanted) {
			for (const owner of owners) {
				const directory = `${root}/${owner}`, record = `${directory}/${id}.json`;
				if (directory !== own && existsSync(record)) console.log(record);
			}
		}
	}
}
