import assert from "node:assert/strict";
import test from "node:test";
import { paneChild } from "../packages/herdr-subagents/test/fixtures/pane-child.ts";
import { createSubagentEngine } from "../packages/subagent-engine/src/extension.ts";

test("a reviewer that a pane child starts keeps the user's own limit and the full model, and the pane child keeps its limit", { timeout: 30_000 }, async (t) => {
	const nested = { turns: 0, summaries: 0, window: 0 };
	let next = 0;
	const { child, ref } = await paneChild(t, {
		type: "implementer", kind: "built-in",
		extensions: (child) => [createSubagentEngine({ env: {}, agentDir: child.root, homeDir: child.root, modelRuntime: async () => child.runtime,
			onSessionCreated: (session) => {
				nested.window = session.model!.contextWindow;
				session.subscribe((event) => {
					if (event.type === "compaction_start") nested.summaries++;
					if (event.type === "turn_end") nested.turns++;
				});
			} })],
		reply: (request) => {
			if (request.summary) return { text: "Work so far" };
			// The reviewer is the first in this process to ask Pi for its compaction settings.
			return [
				{ tool: "Agent", tokens: 101_000, args: { description: "Review", prompt: "Review it", subagent_type: "review", run_in_background: false } },
				{ tool: "ls", tokens: 150_000 }, { text: "Reviewed" },
				{ text: "Finished" },
			][next++];
		},
	});
	const result = await child.runner.wait(ref);
	assert.deepEqual([result.phase, result.result, child.session.sessionManager.getEntries().filter((entry) => entry.type === "compaction").length], ["completed", "Finished", 1]);
	assert.deepEqual(nested, { turns: 2, summaries: 0, window: child.session.model!.contextWindow });
});
