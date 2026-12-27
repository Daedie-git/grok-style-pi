import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { loadSubagentExtension, refusedLaunch } from "../integrations/subagents.ts";
import { sessionContext } from "../packages/claude-sidecar/src/hook.ts";

test("the switch leaves Pi's own agents only reviews and other machines, and follows its file at each launch", async (t) => {
	mkdirSync(resolve("captures"), { recursive: true });
	const root = mkdtempSync(join(resolve("captures"), "local-agents-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const env = { XDG_CONFIG_HOME: root, XDG_STATE_HOME: root };
	const say = (text: string) => writeFileSync(join(root, "subagents.json"), text);
	const described = async () => {
		let description = "";
		const agent = (pi: ExtensionAPI) => pi.registerTool({ name: "Agent", description: "Original" } as ToolDefinition);
		await loadSubagentExtension({ registerTool: (tool: ToolDefinition) => { description = tool.description; } } as unknown as ExtensionAPI, env, { herdr: agent, current: agent }, false);
		return description;
	};
	for (const own of [undefined, JSON.stringify({ local: "own" })]) {
		if (own) say(own);
		assert.equal(refusedLaunch({ agentType: "explore" }, env), undefined);
		assert.equal(await described(), "Original");
	}
	say(JSON.stringify({ local: "furycrew" }));
	for (const [launch, refused] of [
		[{ agentType: "general-purpose" }, true], [{ agentType: "explore" }, true], [{}, true],
		[{ agentType: "review" }, false], [{ agentType: "adversarial-reviewer" }, false], [{ agentType: "explore", machine: "lappy" }, false],
	] as const) {
		assert.equal(/mcp__furycrew__start/.test(refusedLaunch(launch, env) ?? ""), refused, JSON.stringify(launch));
	}
	assert.match(await described(), /^Only for reviews[\s\S]*Original$/);
	assert.equal(readFileSync(join(root, "furycrew-refused.jsonl"), "utf8").trim().split("\n").length, 3);
	// A broken file stops a launch with its name, and never the start of Pi.
	say("{");
	assert.equal(refusedLaunch({ agentType: "review" }, env), undefined);
	assert.throws(() => refusedLaunch({ agentType: "explore" }, env), /subagents\.json must say/);
	assert.equal(await described(), "Original");
	assert.match(sessionContext([], "hc", true), /only for reviews.*furycrew/);
	assert.doesNotMatch(sessionContext([], "hc"), /furycrew/);
});
