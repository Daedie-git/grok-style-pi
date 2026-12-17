import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { getModel } from "@earendil-works/pi-ai/compat";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createGrokSubagents } from "../integrations/subagents.ts";
import { createHarness, toolResultText } from "../packages/subagent-engine/test/fixtures/harness.ts";
import { defaultFeatures } from "../src/extension/features.ts";

const model = { ...getModel("openai-codex", "gpt-6-astra"), provider: "openai-codex-2", id: "gpt-6.3-astra" };
const launch = (subagent_type: string) => ({ tools: [{ name: "Agent", args: { description: "Test", prompt: "Check", run_in_background: false, subagent_type } }] });
const update = (effort: string) => ({ type: "configuration_update", reasoning: { effort } });
const tools = [{ type: "function_call", name: "read", call_id: "r", arguments: "{}" }, { type: "function_call_output", call_id: "r", output: "ok" }];

async function project(session: AgentSession, input: unknown[]) {
	const payload = { model: model.id, input, reasoning: { effort: "low" } };
	const result = await session.extensionRunner.emitBeforeProviderRequest(payload) as typeof payload;
	assert.deepEqual(result.reasoning, { effort: "low" });
	assert.doesNotMatch(JSON.stringify(result.input), /<current_time_reminder>|This replaces the previous task deadline/);
	return result.input;
}

test("persistent workers pin inherited effort per session across retries, tool calls and history resets", async t => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const old = process.env.GROK_STEER_DIR;
	t.after(() => {
		if (old === undefined) delete process.env.GROK_STEER_DIR; else process.env.GROK_STEER_DIR = old;
	});
	let count = 0;
	const h = await createHarness({
		parent: ({ index }) => index === 0 ? launch("fork") : index === 1 ? launch("general-purpose") : { text: "Done" },
		child: () => {
			const fresh = ++count === 2;
			return ({ index }) => fresh && index === 0 ? launch("fork") : { text: "Done" };
		},
		install: engine => async pi => {
			process.env.GROK_STEER_DIR = join(engine.agentDir!, "steer");
			pi.registerProvider(model.provider, { apiKey: "offline-test", baseUrl: "https://offline.invalid", models: [model] });
			const features = { ...defaultFeatures, activity: false, toolStyling: false, claudeMemory: false };
			await createGrokSubagents({ engine, env: {}, style: { features } })(pi);
		},
	});
	t.after(() => h.close());
	h.parent.agent.state.model = model;
	await h.parent.prompt("/codex-mode persistent");
	await h.parent.prompt("Delegate");
	await h.parent.prompt("/codex-mode off");
	assert.equal(h.children.size, 3, toolResultText(h.parent, "Agent").join("\n"));
	const sessions = [...h.children.values()];
	const inputs = sessions.map((_, i) => [update("high"), { role: "user", content: `Assignment ${i}` }]);
	const prefixes = await Promise.all(sessions.map((session, i) => project(session, inputs[i])));
	const later = Date.now() + 13 * 3600_000;
	t.mock.method(Date, "now", () => later);
	for (const [i, session] of sessions.entries()) {
		const prefix = prefixes[i];
		assert.deepEqual(prefix.slice(0, inputs[i].length), inputs[i]);
		assert.deepEqual(prefix.at(-1), update("disabled"));
		assert.match(JSON.stringify(prefix), /sleep and Up Next tools are unavailable/);
		assert.ok(!session.getActiveToolNames().some(name => name.startsWith("clock__") || name === "update_up_next"));
		assert.ok(!prefix.some(item => typeof item === "object" && item !== null && "type" in item && item.type === "additional_tools"));
		assert.equal(JSON.stringify(prefix).match(/The task deadline is/g)?.length ?? 0, i === 0 ? 1 : 0);
		const next = [...inputs[i], ...tools];
		assert.deepEqual(await project(session, next), [...prefix, ...tools]);
		assert.deepEqual(await project(session, next), [...prefix, ...tools]);
		assert.deepEqual(await project(session, [...next, update("medium")]), [...prefix, ...tools, update("medium"), update("disabled")]);
		const replacement = [update("high"), { role: "user", content: "Replacement" }, ...tools, update("medium")];
		assert.deepEqual(await project(session, replacement), [...replacement, ...prefix.slice(inputs[i].length)]);
	}
});
