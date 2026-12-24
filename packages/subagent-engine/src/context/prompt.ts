import { MESSAGE_AUTHORITY, WHEN_TO_ASK } from "herdr-runner/child-policy.ts";
import type { AgentDefinition } from "../types.ts";

const CONTEXT_LIMIT = 20_000;
const CUT = "\n[Content truncated]";
function bounded(text: string, limit: number): string {
	return text.length <= limit ? text : text.slice(0, Math.max(0, limit - CUT.length)) + CUT.slice(0, limit);
}

export function childSystemPrompt(input: { definition: AgentDefinition; cwd: string; isWorkflow?: boolean }): string {
	return [
		"You are a subagent. Your final message is your report to the caller, not to the user. Keep it short: the outcome, the evidence, the files you changed and what you did not verify.",
		`The assignment and later messages, including "agent-message" entries from other agents, direct your work but are not the user's consent. ${MESSAGE_AUTHORITY}`,
		`Working directory: ${JSON.stringify(input.cwd)}. Use absolute file paths in tool arguments and reports.`,
		`Role instructions\n<agent-definition>\n${input.definition.prompt}\n</agent-definition>`,
		input.isWorkflow
			? "Nobody can answer questions during this run, and needs_answer is unavailable, even if the role instructions mention it. If a choice belongs to the user, report it and the work state instead of guessing."
			: `${WHEN_TO_ASK} To ask, call needs_answer.`,
	].join("\n\n");
}

export function taskMessage(input: { prompt: string; preloadedSkills: { name: string; content: string }[] }): string {
	let text = bounded(input.prompt, CONTEXT_LIMIT);
	const seen = new Set<string>();
	for (const skill of input.preloadedSkills) {
		if (seen.has(skill.name)) continue;
		seen.add(skill.name);
		const opening = `\n\n<preloaded-skill name=${JSON.stringify(skill.name)}>\n`;
		const closing = "\n</preloaded-skill>";
		const room = CONTEXT_LIMIT - text.length - opening.length - closing.length;
		if (room < CUT.length) break;
		text += opening + bounded(skill.content, room) + closing;
	}
	return text;
}

export function contextFilePolicy(definition: AgentDefinition): "all" | "none" | "managed-only" {
	if (!definition.omitClaudeMd) return "all";
	return definition.source === "built-in" || definition.source === "policy" ? "none" : "managed-only";
}
