// Role instructions for sidecars: the shared protocol, then the role file. The runner's task message says when and how to ask.
import { readFileSync } from "node:fs";
import type { Backend, Role } from "./state.ts";

const SIDECAR_HOME = new URL("../sidecar/", import.meta.url);

const PROTOCOL = `# Sidecar protocol

You are a persistent sidecar of a Claude Code agent that works for the same user. Your final reply to each request is the report, in Markdown.

- \`[note]\` messages only share context: reply \`noted\`.
- A message that arrives while you work changes the current task. The user may write to you here too.
- Follow the repository's own instructions. Leave changes you did not make. Put scratch files under the project's \`captures/\` and let programs use the inherited \`TMPDIR\` rather than hardcoding \`/tmp\`.`;

/** The launcher recognises a Claude Code sidecar's question by this line; a pi sidecar has needs_answer. */
export const CLAUDE_QUESTION = "When you need to ask, make the last line `NEEDS_ANSWER: <one concrete question>`; otherwise leave it out.";

export function roleInstructions(role: Role, backend: Backend): string {
	const file = readFileSync(new URL(`${role === "adversarial-reviewer" ? "reviewer" : role}.md`, SIDECAR_HOME), "utf8");
	return [PROTOCOL, ...(backend === "claude" ? [CLAUDE_QUESTION] : []), file.trim()].join("\n\n");
}

/** A Fleet profile's prompt replaces the role guidance and is always last. */
export function profileInstructions(prompt: string): string {
	return [PROTOCOL, prompt].join("\n\n");
}

export function answerPrompt(text: string): string {
	return `# Answer from Claude\n\nYou were blocked and asked a question. Answer: ${text}\n\nContinue that original task to completion with this answer; do not restart finished work.`;
}

export function notePrompt(text: string): string {
	return `[note] ${text}`;
}

/** Claude Code children cannot call needs_answer, so a question is the final line of their report. */
export function claudeQuestion(report: string): { report: string; question?: string } {
	const match = /\n?^NEEDS_ANSWER:[ \t]*(.+)\s*$/m.exec(report.trimEnd());
	if (!match || match.index + match[0].length < report.trimEnd().length) return { report };
	return { report: report.slice(0, match.index).trimEnd(), question: match[1].trim() };
}
