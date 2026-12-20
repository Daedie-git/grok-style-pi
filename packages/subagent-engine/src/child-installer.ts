// Installed into each child session instead of the root engine (plan §0): the engine's tools bound to the child's identity,
// plus enforcement that keeps nested tool calls inside the child's active tool surface.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Caller, Engine } from "./engine.ts";
import { registerCompatAliases, registerEngineTools } from "./tools.ts";
import { registerTaskTools } from "./tasks/tools.ts";
import { installStopHooks } from "./hook-integration.ts";
import { sessionGuidance, type PolicyInput } from "./policy/text.ts";
import { installListingBridge } from "./listing.ts";
import { canonicalAgentType } from "./definitions/names.ts";

export function installDelegationGuidance(pi: ExtensionAPI, policy: () => PolicyInput, offered: () => Promise<PolicyInput["offered"] | undefined>): void {
	// Herdr narrows the live tools before this handler; Pi reconciles selectedTools only after all handlers run.
	const available = () => pi.getActiveTools().includes("Agent") ? offered() : undefined;
	pi.on("before_agent_start", async ({ systemPromptOptions: options }) => {
		if (!options.selectedTools.includes("Agent")) return;
		const types = await available();
		if (!types) return;
		const guidance = sessionGuidance({ ...policy(), offered: types });
		if (!guidance) return;
		// Pi ignores sections when an earlier extension has already forced the prompt.
		if (options.forceSystemPrompt !== undefined) options.forceSystemPrompt += `\n\n${guidance}`;
		else options.sections.delegation = guidance;
	});
	installListingBridge(pi, available);
}

export function childInstaller(policy: () => PolicyInput, aliases = false) {
	return (engine: Engine, caller: Caller) => (pi: ExtensionAPI) => {
		registerEngineTools(pi, engine, caller, { policy });
		if (aliases) registerCompatAliases(pi, engine, caller);
		registerTaskTools(pi, { store: () => engine.taskStore(), caller: { agentId: caller.agentId } });
		// Late registrations or loadout changes never widen the compiled policy (plan §2.3).
		pi.on("turn_end", () => {
			if (!caller.allowedTools) return undefined;
			const active = pi.getActiveTools();
			const narrowed = active.filter((name) => caller.allowedTools!.has(name));
			if (narrowed.length !== active.length) pi.setActiveTools(narrowed);
			return undefined;
		});
		// Children that may delegate get the same guidance and listing, narrowed to the types they may launch.
		installDelegationGuidance(pi, policy, async () => {
			if (!caller.allowedTools?.has("Agent") || caller.depth >= engine.control.limits.maxDepth) return undefined;
			const list = (await engine.definitions()).list
				.filter((definition) => !caller.allowedAgentTypes || caller.allowedAgentTypes.some((type) => canonicalAgentType(type) === canonicalAgentType(definition.agentType)));
			return list.map((definition) => ({ agentType: definition.agentType, description: definition.description, tools: definition.tools }));
		});
		const agentId = caller.agentId!;
		installStopHooks(pi, engine.hookEnvironment(), {
			meta: () => engine.control.get(agentId)?.meta,
			currentRunId: () => engine.control.get(agentId)?.active?.runId,
			turnAllowed: () => engine.turnAllowed(agentId),
			prevent: () => engine.preventContinuation(agentId),
			markAttempted: (runId) => engine.noteStopHookAttempted(runId),
			runSignal: (runId) => engine.runSignal(runId),
			diagnostics: (messages) => engine.reportDiagnostics(agentId, messages),
		});
		pi.on("tool_call", async (event) => {
			if (caller.allowedTools && !caller.allowedTools.has(event.toolName)) {
				return { block: true, reason: "This agent is not allowed to use that tool." };
			}
			const revoked = await engine.toolRevocation(caller.agentId!, event.toolName);
			if (revoked) return { block: true, reason: revoked };
			const memory = await engine.memoryWriteBlock(caller.agentId!, event.toolName, event.input);
			if (memory) return { block: true, reason: memory };
			return undefined;
		});
	};
}
