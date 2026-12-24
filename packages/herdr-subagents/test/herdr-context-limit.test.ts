import assert from "node:assert/strict";
import test from "node:test";
import { MODELS, paneChild, selectModel, type Kind, type PaneChild, type Reply, type Request } from "./fixtures/pane-child.ts";

const until = async (done: () => boolean | Promise<boolean>) => {
	for (const end = Date.now() + 5_000; !(await done());) {
		if (Date.now() > end) throw new Error("Timed out waiting for condition.");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
};
/** One tool call that takes the conversation to TOKENS, then the answer. */
const crossing = (tokens: number) => (request: Request, index: number): Reply =>
	request.summary ? { text: "Work so far" } : index === 0 ? { tool: "work", tokens } : { text: "Finished" };
const summaries = (requests: Request[]) => requests.filter((request) => request.summary).length;

for (const kind of Object.keys(MODELS) as Kind[]) test(`a pane child on a ${kind} model summarises at the child limit within one run and leaves the model as it was`, { timeout: 30_000 }, async (t) => {
	const { child, ref } = await paneChild(t, { type: "implementer", kind, reply: crossing(101_000) });
	const before = structuredClone(child.runtime.getModels());
	const result = await child.runner.wait(ref);
	assert.deepEqual([result.phase, result.result], ["completed", "Finished"]);
	assert.deepEqual(child.requests.map((request) => request.summary), [false, true, false]);
	assert.match(child.requests[2].text, /Work so far/);
	assert.deepEqual(child.runtime.getModels(), before);
	assert.deepEqual(new Set(child.requests.map((request) => request.header)), new Set([kind === "extension" || kind === "virtual" ? "needed" : null]), "every request keeps the model's own headers");
	// Pi 1.1 gives a summary that splits a turn half of the user's reserve; later versions give it the model's own limit.
	assert.ok(child.requests[1].maxTokens >= 8_192, `the summary keeps its output budget, not ${child.requests[1].maxTokens}`);
	assert.deepEqual(child.errors, []);
});

test("a pane child below the limit does not summarise, and a reviewer keeps the user's own limit", { timeout: 30_000 }, async (t) => {
	for (const [type, tokens] of [["implementer", 95_000], ["adversarial-reviewer", 150_000]] as const) {
		const { child, ref } = await paneChild(t, { type, kind: "built-in", reply: crossing(tokens) });
		assert.equal((await child.runner.wait(ref)).result, "Finished");
		assert.equal(summaries(child.requests), 0, type);
	}
});

test("the limit follows a switch to another model", { timeout: 30_000 }, async (t) => {
	const { child, ref } = await paneChild(t, { type: "implementer", kind: "built-in", reply: crossing(101_000), work: (child) => selectModel(child, "models.json") });
	assert.equal((await child.runner.wait(ref)).result, "Finished");
	assert.deepEqual(child.requests.map((request) => [request.model, request.summary]), [["claude-haiku-4-5", false], ["own", true], ["own", false]]);
	assert.equal(child.session.model?.contextWindow, 400_000);
	assert.ok(child.requests[1].maxTokens >= 8_192);
});

test("messages sent just before and during the summary reach the child once", { timeout: 30_000 }, async (t) => {
	const { child, ref } = await paneChild(t, {
		type: "implementer", kind: "built-in",
		work: async (child) => {
			await child.runner.steer(ref, "Before the summary");
			await until(() => child.session.pendingMessageCount > 0);
		},
		reply: async (request, index, child) => {
			if (!request.summary) return index === 0 ? { tool: "work", tokens: 101_000 } : { text: "Finished" };
			await child.runner.steer(ref, "During the summary");
			await new Promise((resolve) => setTimeout(resolve, 600));
			return { text: "Work so far" };
		},
	});
	assert.equal((await child.runner.wait(ref)).result, "Finished");
	// Later Pi versions send only what is new, so look at the conversation and at what was sent at all.
	const conversation = JSON.stringify(child.session.sessionManager.getEntries());
	for (const text of ["Before the summary", "During the summary"]) {
		assert.equal(conversation.split(text).length, 2, `${text}: ${conversation}`);
		assert.ok(child.requests.some((request) => !request.summary && request.text.includes(text)), text);
	}
	assert.equal(summaries(child.requests), 1);
	assert.deepEqual(child.errors, []);
});

test("a summary that fails does not end the run", { timeout: 30_000 }, async (t) => {
	const { child, ref } = await paneChild(t, { type: "implementer", kind: "built-in", reply: (request, index) => request.summary ? { status: 400 } : crossing(101_000)(request, index) });
	const result = await child.runner.wait(ref);
	assert.deepEqual([result.phase, result.result, summaries(child.requests)], ["completed", "Finished", 1]);
});

test("a pane child whose user turned automatic compaction off does not summarise", { timeout: 30_000 }, async (t) => {
	const { child, ref } = await paneChild(t, { type: "implementer", kind: "built-in", compaction: false, reply: crossing(150_000) });
	assert.equal((await child.runner.wait(ref)).result, "Finished");
	assert.equal(summaries(child.requests), 0);
});

for (const stop of ["the parent cancels", "the user stops"]) for (const hook of ["Pi", "an earlier extension"]) {
	test(`a summary that ${hook} never finishes ends with the run when ${stop} it`, { timeout: 30_000 }, async (t) => {
		const end = (child: Pick<PaneChild, "runner" | "session">) => { void (stop === "the parent cancels" ? child.runner.cancel(ref) : child.session.abort()).catch(() => undefined); };
		const { child, ref } = await paneChild(t, {
			type: "implementer", kind: "built-in",
			// As codex-compaction does, which cancels Pi's summary when its own is stopped.
			earlier: (child) => hook === "Pi" ? [] : [(pi) => { pi.on("session_before_compact", async (event) => {
				end(child);
				await until(() => event.signal.aborted);
				return { cancel: true };
			}); }],
			reply: (request, index, child) => {
				if (!request.summary) return crossing(101_000)(request, index);
				end(child);
				return new Promise(() => undefined);
			},
		});
		const { phase } = await child.runner.wait(ref);
		// Pi records a stop between two requests as a failed one.
		if (stop === "the parent cancels") assert.equal(phase, "stopped"); else assert.match(phase, /stopped|failed/);
		await child.session.waitForIdle();
		assert.equal(child.requests.length, hook === "Pi" ? 2 : 1, "no work after the stop");
	});
}

test("a resumed pane child that summarises again reports once for each run", { timeout: 30_000 }, async (t) => {
	const { child, ref } = await paneChild(t, { type: "implementer", kind: "built-in", reply: (request, _index, child) => {
		const turn = child.requests.filter((item) => !item.summary).length;
		return request.summary ? { text: "Work so far" } : turn % 2 ? { tool: "work", tokens: 101_000 } : { text: `Report ${turn / 2}` };
	} });
	let compactions = 0;
	child.session.subscribe((event) => { if (event.type === "compaction_end" && event.result) compactions++; });
	assert.equal((await child.runner.wait(ref)).result, "Report 1");
	const again = await child.runner.resume(ref.agentId, "More work");
	assert.equal((await child.runner.wait(again)).result, "Report 2");
	assert.equal((await child.runner.read(ref)).result, "Report 1");
	assert.equal(compactions, 2);
});
