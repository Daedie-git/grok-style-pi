// Tool definitions shared by the root conversation and every child installer. The caller decides whose identity a call carries.
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { allowedModelsHint, DEFAULT_CLAUDE_MODELS } from "./context/claude-models.ts";
import type { AgentParams, Caller, Engine, ToolText } from "./engine.ts";
import { agentToolDescription, MESSAGE_QUEUE_DESCRIPTION, SEND_MESSAGE_DESCRIPTION, TASK_STOP_DESCRIPTION, type PolicyInput } from "./policy/text.ts";

export const ENGINE_TOOL_NAMES = ["Agent", "YieldToAgents", "SendMessage", "MessageQueue", "TaskStop"] as const;

export interface ToolOptions {
	policy: () => PolicyInput;
	/** Expose Herdr pane parameters (only inside Herdr, where a pane backend is attached). */
	panes?: boolean;
	/** General-purpose launches default to a pane (EngineDeps.paneDefault). */
	paneDefault?: boolean;
	/** Host-supplied saved-machine selectors and remote-launch guidance, for the root Agent tool only. */
	paneGuidance?: string;
}

/** `engine` is resolved per call: after a reload the root's tools route to the adopted engine (plan §17.11). */
export function registerEngineTools(pi: ExtensionAPI, engine: Engine | (() => Engine), caller: Caller, options: ToolOptions): void {
	const current = typeof engine === "function" ? engine : () => engine;
	if (!caller.agentId) pi.registerTool(defineTool({
		name: "YieldToAgents",
		label: "Yield to agents",
		exposure: "model-only",
		description: "Collect all ready background agent and workflow reports. If none are ready and work is confirmed outstanding, end this turn without blocking; a report, question or user input wakes you. Call alone, not alongside other tools.",
		promptGuidelines: ["In the root conversation, routine background reports stay silent while you work. Continue independent work, then call YieldToAgents alone when you need results, before giving a final answer. Questions and direct messages arrive automatically."],
		parameters: Type.Object({}, { additionalProperties: false }),
		async execute() {
			const owner = current();
			if (!owner.canYield) throw new Error("This session retained an older agent engine on reload. Start a new session to use YieldToAgents.");
			const pending = owner.canYield();
			// The boundary appends reports through the normal receipt path and continues if any are ready.
			const text = pending ? "Collecting background reports." : "No confirmed outstanding background reports. Continue without waiting.";
			return { content: [{ type: "text" as const, text }], details: {}, terminate: pending };
		},
	}));
	if (caller.agentId && !caller.isFork && !current().control.get(caller.agentId)?.meta.workflow) pi.registerTool(defineTool({
		name: "needs_answer",
		label: "Needs Answer",
		description: "End this run when a decision beyond the assignment is needed. Ask one concrete question and include the current work state in its text. The parent replies with SendMessage, resuming this same conversation. Call needs_answer alone, not alongside other tools.",
		parameters: Type.Object({ question: Type.String({ minLength: 1, description: "One concrete question, including the work state and blocker." }) }),
		execute: async (_toolCallId, { question }) => {
			current().needsAnswer(caller.agentId!, question);
			return { content: [{ type: "text" as const, text: question.trim() }], details: { question: question.trim() }, terminate: true };
		},
	}));
	const policy = options.policy();
	pi.registerTool(defineTool({
		name: "Agent",
		label: "Agent",
		description: agentToolDescription(policy.autonomy) + (options.panes && options.paneGuidance ? `\n\n${options.paneGuidance}` : ""),
		parameters: Type.Object({
			description: Type.String({ description: "A short (3-5 word) description of the task." }),
			prompt: Type.String({ description: "A short brief; a fresh agent has no parent conversation. Give the goal, why, what done looks like, hard limits and where to look, including what you ruled out. Leave out steps, and any design you have not verified." }),
			subagent_type: Type.Optional(Type.String({ description: "A currently listed type. Omit only if general-purpose is offered and intended." })),
			model: Type.Optional(Type.String({ description: `Optional model override, such as sonnet or provider/model-id. An unavailable model refuses the launch, except that inside Herdr a Claude model Pi cannot run launches Claude Code. ${caller.agentId
				// Children can outlive a /reload that changes the allowlist, so only the root, re-registered by it, names ids.
				? "Only allowed Claude models run."
				: allowedModelsHint(policy.claudeModels ?? DEFAULT_CLAUDE_MODELS)}` })),
			effort: Type.Optional(Type.Union(["low", "medium", "high", "xhigh", "max"].map((level) => Type.Literal(level)), { description: "Reasoning effort." })),
			run_in_background: Type.Optional(Type.Boolean({ description: "Defaults to true. Set false only when your next step depends on the result and no useful independent work remains." })),
			name: Type.Optional(Type.String({ description: "Optional name, so SendMessage can address this agent by name." })),
			isolation: Type.Optional(Type.Literal("worktree", { description: "Run in an isolated git worktree." })),
			...(options.panes ? {
				keep: Type.Optional(Type.Boolean({ description: "Keep a Herdr pane open after the agent finishes. Overrides agent-file keep and persists across resumes. Does not select the pane backend or prevent owner-gone cleanup." })),
				backend: Type.Optional(Type.Union([Type.Literal("in-process"), Type.Literal("pane")], { description: options.paneDefault
					? "In a top-level Herdr session, agents default to a pane; forks, worktree, nested agents and definitions with skills, hooks or MCP servers run in-process. Use in-process only when the user asks to keep the agent out of a pane."
					: "Default in-process. Use pane only when the user asks for a visible Herdr pane." })),
				runtime: Type.Optional(Type.Union([Type.Literal("pi"), Type.Literal("claude-code")], { description: "Use claude-code when the user asks for Claude Code; runs in a pane. A Claude model (opus, sonnet, haiku) that Pi cannot run selects it automatically." })),
				machine: Type.Optional(Type.String({ description: "A saved Herdr SSH machine to run on, only when the user asks; runs in a pane there." })),
				machine_cwd: Type.Optional(Type.String({ description: "Absolute working directory on that machine." })),
			} : {}),
		}),
		execute: async (toolCallId, params, signal, _onUpdate, ctx) => toolResult(await current().spawn(params as AgentParams, caller, { toolCallId, signal, ctx })),
	}));

	pi.registerTool(defineTool({
		name: "SendMessage",
		label: "Send Message",
		description: SEND_MESSAGE_DESCRIPTION,
		parameters: Type.Object({
			to: Type.String({ description: "The agent's name or id, or \"main\" for the main conversation." }),
			message: Type.String({ description: "The message text." }),
			summary: Type.Optional(Type.String({ description: "A 5-10 word summary for display." })),
			queue: Type.Optional(Type.Boolean({ description: "Queue this as the agent's next task instead of steering its current work. It starts in its own run after the current run completes and stays editable with MessageQueue until then." })),
		}),
		execute: async (toolCallId, params) => {
			const receipt = await current().sendMessage(params, caller, toolCallId);
			return toolResult({ text: receipt.message, isError: !receipt.success, details: { ...receipt } });
		},
	}));

	pi.registerTool(defineTool({
		name: "MessageQueue",
		label: "Message Queue",
		description: MESSAGE_QUEUE_DESCRIPTION,
		parameters: Type.Object({
			to: Type.String({ description: "The agent's name or id." }),
			action: Type.Union([Type.Literal("list"), Type.Literal("replace"), Type.Literal("withdraw")]),
			id: Type.Optional(Type.String({ description: "The queued task's id, for replace and withdraw." })),
			message: Type.Optional(Type.String({ description: "The replacement text, for replace." })),
			summary: Type.Optional(Type.String({ description: "A 5-10 word summary for display, for replace." })),
		}),
		execute: async (_toolCallId, params) => toolResult(current().editQueue(params, caller)),
	}));

	pi.registerTool(defineTool({
		name: "TaskStop",
		label: "Stop Agent",
		description: TASK_STOP_DESCRIPTION,
		parameters: Type.Object({
			task_id: Type.Optional(Type.String({ description: "The agent id (or name) to stop." })),
			shell_id: Type.Optional(Type.String({ description: "Deprecated alias of task_id." })),
		}),
		execute: async (_toolCallId, params) => toolResult(await current().stop(params.task_id ?? params.shell_id ?? "", caller)),
	}));
}

/** Compatibility tools from the previous runners (Pi Subagents, herdr-subagents). New work should use SendMessage. */
export function registerCompatAliases(pi: ExtensionAPI, engine: Engine | (() => Engine), caller: Caller): void {
	const current = typeof engine === "function" ? engine : () => engine;
	pi.registerTool(defineTool({
		name: "get_subagent_result",
		label: "Get Agent Result",
		description: "Read an agent's latest (or a specific) run outcome. Completion notices arrive automatically; use this only to re-read a retained result. wait: true blocks until a running agent finishes.",
		parameters: Type.Object({
			agent_id: Type.String({ description: "The agent id or name." }),
			run_id: Type.Optional(Type.String({ description: "A specific run id. Omit for the latest run." })),
			wait: Type.Optional(Type.Boolean({ description: "Wait for a running agent to finish. Default false." })),
		}),
		execute: async (_toolCallId, params, signal) => toolResult(await current().readResult(params.agent_id, caller, { runId: params.run_id, wait: params.wait, signal })),
	}));
	pi.registerTool(defineTool({
		name: "steer_subagent",
		label: "Steer Agent",
		description: "Send a steering message to a running agent; it arrives after the agent's current tool round. Prefer SendMessage, which also resumes finished agents.",
		parameters: Type.Object({
			agent_id: Type.String({ description: "The agent id or name." }),
			message: Type.String({ description: "The steering message." }),
		}),
		execute: async (toolCallId, params) => {
			const engineNow = current();
			const resolved = engineNow.control.resolveTarget(caller.agentId ?? "main", params.agent_id);
			if ("agentId" in resolved && !engineNow.control.get(resolved.agentId)?.active) {
				throw new Error(`Agent ${resolved.agentId} is not running. Use SendMessage to continue it.`);
			}
			const receipt = await engineNow.sendMessage({ to: params.agent_id, message: params.message }, caller, toolCallId);
			return toolResult({ text: receipt.message, isError: !receipt.success, details: { ...receipt } });
		},
	}));
}

export function toolResult(result: ToolText) {
	// Errors are returned, not thrown, so a failed foreground run still attributes its usage (plan §17.13).
	if (result.isError && !result.usage) throw new Error(result.text);
	return {
		...(result.isError ? { isError: true } : {}), content: [{ type: "text" as const, text: result.text }], details: result.details ?? {}, ...(result.usage ? { usage: result.usage } : {}) };
}
