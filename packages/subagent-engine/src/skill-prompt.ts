import { fileURLToPath } from "node:url";
import type { BeforeAgentStartEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BuiltInKind } from "./types.ts";

const workflowSkill = fileURLToPath(new URL("../skills/workflow-authoring/SKILL.md", import.meta.url));
const specialists = new Set<BuiltInKind>(["explore", "plan", "researcher", "review"]);

function escape(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;").replaceAll("'", "&apos;").replaceAll("\n", "&#10;").replaceAll("\r", "&#13;");
}

export function installSkillPrompt(pi: ExtensionAPI, role?: BuiltInKind): void {
	// Each live specialist session keeps only skill names, not assignment text or history.
	const requested = role && specialists.has(role) ? new Set<string>() : undefined;
	pi.on("before_agent_start", event => compactSkillPrompt(event, pi, requested));
}

/** Override only Pi's rendered section. Keep the loader (including /skill commands) intact. */
function compactSkillPrompt(event: BeforeAgentStartEvent, pi: ExtensionAPI, requested?: Set<string>): void {
	const options = event.systemPromptOptions;
	if (!options.skills?.length || options.sections.skills || options.forceSystemPrompt !== undefined) return;
	// Pi reconciles setActiveTools with selectedTools after all handlers. Leave native
	// visibility to Pi if either view lacks a reader. Hidden readers still work indirectly.
	const active = pi.getActiveTools();
	const hasReader = (tools: string[]) => tools.includes("read") || tools.includes("bash");
	if (!hasReader(options.selectedTools) || !hasReader(active)) return;
	const words = requested && "prompt" in event ? new Set(event.prompt.toLowerCase().split(/[^a-z0-9-]+/)) : undefined;
	const instructions = requested ? [options.customPrompt, options.appendSystemPrompt,
		...options.contextFiles.map(file => file.content), ...Object.values(options.sections), ...options.promptGuidelines,
		...options.selectedTools.flatMap(tool => options.toolGuidelines[tool] ?? [])].join("\n").toLowerCase() : "";
	const rows: string[] = [];
	for (const skill of options.skills) {
		if (skill.disableModelInvocation) continue;
		const { name, filePath, description } = skill;
		if (filePath === workflowSkill && !(options.selectedTools.some(isWorkflow) && active.some(isWorkflow)) && !pi.getAllTools().some(tool =>
			isWorkflow(tool.name) && (tool.exposure === "deferred" || tool.exposure === "codemode"))) continue;
		if (words?.has(name)) requested?.add(name);
		const brief = requested && skill.sourceInfo?.scope === "user" && name !== "review-method" && filePath !== workflowSkill
			&& /^[a-z0-9-]+$/.test(name) && !requested.has(name) && !instructions.includes(name);
		rows.push(`${escape(name)} [${escape(filePath)}]${brief ? "" : `: ${escape(description)}`}`);
	}
	if (!rows.length) {
		// An empty custom section would leave Pi's default listing in place.
		options.skills = [];
		return;
	}
	options.sections.skills = [
		"When file access is available, load a skill's file when requested by name or relevant to the task, including when its description matches.",
		"Resolve relative paths against the skill file's directory and use absolute paths in tools.",
		...rows,
	].join("\n");
}

function isWorkflow(name: string): boolean {
	return name === "Workflow" || name === "RunWorkflow";
}
