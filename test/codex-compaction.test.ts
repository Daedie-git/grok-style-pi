import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	buildCodexHeaders, buildCompactionRequestBody, buildReplacementHistory, effectiveInputForBranch, isOpenAICodexModel,
	modelKey, NATIVE_COMPACTION_KIND, NATIVE_COMPACTION_VERSION, parseNativeCompactionDetails, retainRecentUserMessages,
	callRemoteCompaction, findNativeCheckpoint, serializeCodexBranch, spliceCheckpointHistory, usableNativeCheckpoint,
} from "../packages/codex-compaction/native-compaction.ts";

const model: Model<"openai-codex-responses"> = {
	id: "gpt-test", name: "GPT Test", api: "openai-codex-responses", provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api", reasoning: true, input: ["text"],
	contextWindow: 500_000, maxTokens: 128_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const marker = "checkpoint marker";

test("native compaction accepts both concrete Codex accounts but not the virtual provider", () => {
	assert.equal(isOpenAICodexModel(model), true);
	assert.equal(isOpenAICodexModel({ ...model, provider: "openai-codex-2" }), true);
	assert.equal(isOpenAICodexModel({ ...model, provider: "codex-auto" }), false);
	assert.equal(isOpenAICodexModel({ ...model, provider: "openai-codex-2", api: "openai-responses" }), false);
});
const placeholder = { role: "user", content: [{ type: "input_text", text: marker }] };
const typedPlaceholder = { ...placeholder, type: "message" };
const checkpoint = { type: "compaction", encrypted_content: "opaque" };
const prompt = { role: "user", content: [{ type: "input_text", text: "continue" }] };

function user(...parts: string[]) {
	return { role: "user", content: parts.map(text => ({ type: "input_text", text })) };
}

function answer(manager: SessionManager, stopReason: "stop" | "error" | "aborted" | "toolUse") {
	manager.appendMessage({
		role: "assistant", model: model.id, provider: model.provider, api: model.api, timestamp: 2,
		content: [{ type: "text", text: "answer" }], stopReason,
		usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0, cost: { ...model.cost, total: 0 } },
	});
}

const header = { kind: NATIVE_COMPACTION_KIND, version: NATIVE_COMPACTION_VERSION, modelKey: modelKey(model) };
function compact(manager: SessionManager) {
	const branch = manager.getBranch();
	const input = effectiveInputForBranch({ branch, model, tools: [] });
	const previous = findNativeCheckpoint(branch);
	const history = previous.status === "valid" ? previous.checkpoint.details.replacementHistory : [];
	const serialized = !history.length ? input : spliceCheckpointHistory([
		{ role: "developer", content: "instructions" }, { type: "tool_search_output", tools: [] },
		placeholder, ...input.slice(history.length),
	], marker, history);
	const details = { ...header, ...buildReplacementHistory(serialized, checkpoint, branch) };
	manager.appendCompaction("marker", null, 1, details);
	return details;
}

test("account handoff preserves user history and pending reports through the next native checkpoint", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "original task", timestamp: 1 });
	answer(manager, "stop");
	manager.appendCustomMessageEntry("subagent-notification", "still pending", true);
	const saved = compact(manager);
	manager.appendMessage({ role: "user", content: "continue", timestamp: 3 });
	const branch = manager.getBranch();
	const other = { ...model, provider: "openai-codex-2" };
	const handoff = usableNativeCheckpoint(branch, other)!;
	const input = effectiveInputForBranch({ branch, model: other, tools: [] });
	assert.deepEqual(input[0], user("original task"));
	assert.match(JSON.stringify(input[1]), /recent replies.*answer/);
	assert.deepEqual(input.slice(2), [user("still pending"), prompt]);
	assert.doesNotMatch(JSON.stringify(input), /opaque|encrypted_content/);
	assert.deepEqual(usableNativeCheckpoint(branch, model)!.replayHistory, saved.replacementHistory);
	const fresh = { type: "compaction", encrypted_content: "new login" };
	const next = buildReplacementHistory(input, fresh, branch, handoff.replayHistory);
	assert.deepEqual(next.replacementHistory, [user("original task"), fresh, user("still pending"), prompt]);
	assert.deepEqual(next.pendingNoticeIndexes, [2]);
	manager.appendCompaction("fresh", null, 1, { ...header, modelKey: modelKey(other), ...next });
	assert.deepEqual(usableNativeCheckpoint(manager.getBranch(), other)!.replayHistory, next.replacementHistory);
	assert.doesNotMatch(JSON.stringify(usableNativeCheckpoint(manager.getBranch(), model)!.replayHistory), /new login/);
});

test("consumed reports free the user budget without deleting identical user text or pending notices", () => {
	const manager = SessionManager.inMemory();
	const report = "Agent completed: a\nWorker report:\nidentical";
	manager.appendMessage({ role: "user", content: report, timestamp: 1 });
	manager.appendCustomMessageEntry("subagent-notification", report, true);
	manager.appendCustomMessageEntry("herdr-subagent-notification", "x".repeat(256_000), true);
	answer(manager, "toolUse");
	manager.appendCustomMessageEntry("other", report, false);
	manager.appendCustomMessageEntry("subagent-notification", "pending", true);
	answer(manager, "error");
	answer(manager, "aborted");
	const first = compact(manager);
	assert.deepEqual(first.replacementHistory, [user(report), user(report), checkpoint, user("pending")]);
	assert.deepEqual(first.pendingNoticeIndexes, [3]);
	assert.deepEqual(compact(manager), first);
	answer(manager, "stop");
	assert.deepEqual(compact(manager).replacementHistory, [user(report), user(report), checkpoint]);
	assert.equal(parseNativeCompactionDetails({ ...first, pendingNoticeIndexes: [2] }), undefined);
});

test("root-directed progress expires after sampling, but child task messages and user quotes remain", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomMessageEntry("agent-message", "task", true);
	manager.appendCustomMessageEntry("subagent-message", "progress", true);
	manager.appendMessage({ role: "user", content: "progress", timestamp: 1 });
	const first = compact(manager);
	assert.deepEqual(first.replacementHistory, [user("task"), checkpoint, user("progress"), user("progress")]);
	assert.deepEqual(compact(manager), first);
	answer(manager, "stop");
	assert.deepEqual(compact(manager).replacementHistory, [user("task"), user("progress"), checkpoint]);
});

test("Pi's dropped lone surrogate matches worker text in current and legacy windows", () => {
	const report = ("a".repeat(11_999) + "😀").slice(0, 12_000) + " still 😀";
	const serialized = user("a".repeat(11_999) + " still 😀");
	const manager = SessionManager.inMemory();
	manager.appendCustomMessageEntry("subagent-notification", report, true);
	const current = buildReplacementHistory([serialized], checkpoint, manager.getBranch());
	assert.deepEqual(current.replacementHistory, [checkpoint, serialized]);
	assert.deepEqual(current.pendingNoticeIndexes, [1]);
	manager.appendCompaction("old", null, 1, { ...header, replacementHistory: [serialized, checkpoint] });
	answer(manager, "stop");
	assert.deepEqual(compact(manager).replacementHistory, [checkpoint]);
});

test("corrupt notice indexes cannot delete a user even when they quote a report exactly", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "same", timestamp: 1 });
	manager.appendCustomMessageEntry("subagent-notification", "same", true);
	manager.appendCompaction("corrupt", null, 1, {
		...header, replacementHistory: [user("same"), user("same"), checkpoint], pendingNoticeIndexes: [0],
	});
	answer(manager, "stop");
	assert.throws(() => compact(manager), /Could not verify pending worker notices/);
});

test("a budget-truncated pending notice still verifies after repeated compaction", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomMessageEntry("subagent-notification", "report", true);
	manager.appendMessage({ role: "user", content: "x".repeat(255_996), timestamp: 1 });
	const first = compact(manager);
	assert.deepEqual(first.pendingNoticeIndexes, [1]);
	assert.deepEqual(first.replacementHistory[1], user("re…1 tokens truncated…rt"));
	assert.deepEqual(compact(manager).pendingNoticeIndexes, [1]);
	answer(manager, "stop");
	assert.deepEqual(compact(manager).replacementHistory, [user("x".repeat(255_996)), checkpoint]);
});

test("repeated compaction verifies each successive multipart cut", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomMessageEntry("subagent-notification", ["abcde", "fghijklmnop"].map(text => ({ type: "text" as const, text })), true);
	manager.appendMessage({ role: "user", content: "x".repeat(255_992), timestamp: 1 });
	compact(manager);
	manager.appendMessage({ role: "user", content: "more", timestamp: 2 });
	const twice = compact(manager);
	assert.deepEqual(twice.pendingNoticeIndexes, [1]);
	assert.deepEqual(compact(manager).pendingNoticeIndexes, [1]);
	answer(manager, "stop");
	assert.deepEqual(compact(manager).pendingNoticeIndexes, []);
});

test("pending notice positions follow the retained suffix when the budget drops earlier messages", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "older", timestamp: 1 });
	manager.appendMessage({ role: "user", content: "x".repeat(255_996), timestamp: 2 });
	manager.appendCustomMessageEntry("subagent-notification", "done", true);
	assert.deepEqual(compact(manager).pendingNoticeIndexes, [2]);
	answer(manager, "stop");
	assert.deepEqual(compact(manager).replacementHistory, [user("x".repeat(255_996)), checkpoint]);
});

test("legacy migration requires an exact ordered branch suffix across earlier windows", () => {
	const manager = SessionManager.inMemory();
	const report = "Worker report: result";
	manager.appendMessage({ role: "user", content: report, timestamp: 1 });
	manager.appendCustomMessageEntry("subagent-notification", report, true);
	const old = [user(report), user(report)];
	manager.appendCompaction("old", null, 1, { ...header, replacementHistory: [...old, checkpoint] });
	answer(manager, "stop");
	manager.appendCustomMessageEntry("herdr-subagent-notification", "waiting", true);
	manager.appendCompaction("old", null, 1, { ...header, replacementHistory: [...old, user("waiting"), checkpoint] });
	assert.deepEqual(compact(manager).replacementHistory, [user(report), checkpoint, user("waiting")]);
	answer(manager, "stop");
	assert.deepEqual(compact(manager).replacementHistory, [user(report), checkpoint]);

	const imported = SessionManager.inMemory();
	imported.appendCustomMessageEntry("subagent-notification", report, true);
	answer(imported, "stop");
	const unknown = [user(report), user("not aligned"), checkpoint];
	imported.appendCompaction("old", null, 1, { ...header, replacementHistory: unknown });
	assert.deepEqual(compact(imported).replacementHistory, unknown);
});

test("a tracked summary-last checkpoint migrates before pending mail and later input", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
	manager.appendCustomMessageEntry("subagent-notification", "same", true);
	manager.appendMessage({ role: "user", content: "same", timestamp: 2 });
	// The old writer excluded image-only input from both retention and provenance.
	manager.appendMessage({ role: "user", content: [{ type: "image", mimeType: "image/png", data: "AAAA" }], timestamp: 3 });
	manager.appendCompaction("old", null, 1, {
		...header, version: 1, replacementHistory: [user("before"), user("same"), user("same"), checkpoint], pendingNoticeIndexes: [1],
	});
	manager.appendCustomMessageEntry("herdr-subagent-notification", "two", true);
	const migrated = compact(manager);
	assert.deepEqual(migrated.replacementHistory, [user("before"), checkpoint, user("same"), user("same"), user("two")]);
	assert.deepEqual(migrated.pendingNoticeIndexes, [2, 4]);
	assert.deepEqual(parseNativeCompactionDetails(JSON.parse(JSON.stringify(migrated))), migrated);
	assert.deepEqual(compact(manager), migrated);
	answer(manager, "stop");
	assert.deepEqual(compact(manager).replacementHistory, [user("before"), user("same"), checkpoint]);
});

test("old proportional UTF-16 cuts still verify after a new UTF-8 cut", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomMessageEntry("subagent-notification", ["abcde", "fghijklmnop"].map(text => ({ type: "text" as const, text })), true);
	const recent = "x".repeat(255_992);
	manager.appendMessage({ role: "user", content: recent, timestamp: 1 });
	manager.appendCompaction("old", null, 1, {
		...header, version: 1, replacementHistory: [user("a…", "fgh…op"), user(recent), checkpoint], pendingNoticeIndexes: [0],
	});
	assert.deepEqual(compact(manager).replacementHistory, [checkpoint, user("a…", "fg…1 tokens truncated…op"), user(recent)]);
	answer(manager, "stop");
	assert.deepEqual(compact(manager).replacementHistory, [user(recent), checkpoint]);
});

test("the summary stays before later input even when the original pending mail ages out", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomMessageEntry("subagent-notification", "old", true);
	const recent = "x".repeat(256_000);
	manager.appendMessage({ role: "user", content: recent, timestamp: 1 });
	const first = compact(manager);
	assert.deepEqual(first.replacementHistory, [checkpoint, user(recent)]);
	assert.deepEqual(compact(manager), first);
	manager.appendCustomMessageEntry("subagent-notification", "new", true);
	assert.deepEqual(compact(manager).pendingNoticeIndexes, [2]);
	answer(manager, "stop");
	assert.deepEqual(compact(manager).pendingNoticeIndexes, []);
});

test("oversized mail is omitted without moving the summary or losing surrounding user text", () => {
	const manager = SessionManager.inMemory();
	const large = "大".repeat(13_334);
	manager.appendMessage({ role: "user", content: large, timestamp: 1 });
	manager.appendCustomMessageEntry("subagent-notification", large, true);
	manager.appendMessage({ role: "user", content: "later", timestamp: 2 });
	const first = compact(manager);
	assert.deepEqual(first.replacementHistory, [user(large), checkpoint, user("later")]);
	assert.deepEqual(compact(manager), first);
	const limit = "x".repeat(40_000);
	manager.appendCustomMessageEntry("subagent-message", limit, true);
	manager.appendCustomMessageEntry("subagent-notification", large, true);
	const second = compact(manager);
	assert.deepEqual(second.replacementHistory, [...first.replacementHistory, user(limit)]);
	assert.deepEqual(compact(manager), second);
	answer(manager, "stop");
	assert.deepEqual(compact(manager).replacementHistory, [user(large), user("later"), checkpoint]);
});

test("a nonfinal checkpoint rejects untracked, misplaced, duplicate or non-user tails", () => {
	for (const details of [
		{ replacementHistory: [checkpoint, prompt] },
		{ replacementHistory: [prompt, checkpoint, prompt], pendingNoticeIndexes: [0] },
		{ replacementHistory: [checkpoint, prompt, checkpoint], pendingNoticeIndexes: [1] },
		{ replacementHistory: [checkpoint, prompt, { role: "assistant", content: "answer" }], pendingNoticeIndexes: [1] },
	]) assert.equal(parseNativeCompactionDetails({ ...header, ...details }), undefined);
});

test("retention counts UTF-8 bytes per part and cuts only at complete scalar boundaries", () => {
	const side = "中".repeat(42_666);
	assert.deepEqual(retainRecentUserMessages([user("中".repeat(100_000))]), [user(`${side}…11000 tokens truncated…${side}`)]);
	assert.deepEqual(retainRecentUserMessages([user("a😀bc")], 1), [user("a…1 tokens truncated…bc")]);
	assert.deepEqual(retainRecentUserMessages([{ role: "user", content: "😀a😀" }], 1), [{ role: "user", content: "…2 tokens truncated…" }]);
	assert.deepEqual(retainRecentUserMessages([user("a", "b")], 1), [user("a")]);
});

const image = { type: "input_image", detail: "auto", image_url: "data:image/png;base64,AAAA" };
const picture = { role: "user", content: [image] };

test("Pi serializes the whole pending tail, including image-only input, across compactions", async () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomMessageEntry("subagent-notification", "waiting", true);
	manager.appendMessage({ role: "user", content: [{ type: "image", mimeType: "image/png", data: "AAAA" }], timestamp: 1 });
	const provider = builtinProviders().find(p => p.id === model.provider)!;
	const ctx = { modelRegistry: { getProvider: () => provider }, getSystemPrompt: () => "test", thinkingLevel: "off" } as unknown as ExtensionContext;
	const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } })).toString("base64url");
	for (let i = 0; i < 2; i++) {
		const branch = manager.getBranch();
		const { input } = await serializeCodexBranch({ ctx, model: { ...model, input: ["text", "image"] }, branch, apiKey: `test.${claims}.test`, tools: [] });
		if (i) {
			const start = input.findIndex(item => item.type === "compaction");
			assert.deepEqual(input.slice(start, start + 3), [checkpoint, user("waiting"), picture]);
		}
		const details = { ...header, ...buildReplacementHistory(input, checkpoint, branch) };
		assert.deepEqual(details.replacementHistory, [checkpoint, user("waiting"), picture]);
		manager.appendCompaction("marker", null, 1, details);
	}
});

test("image-only messages count against the budget without shifting worker provenance", () => {
	const manager = SessionManager.inMemory();
	manager.appendCustomMessageEntry("subagent-notification", "waiting", true);
	manager.appendMessage({ role: "user", content: [{ type: "image", mimeType: "image/png", data: "AAAA" }], timestamp: 1 });
	const first = compact(manager);
	assert.deepEqual(first.replacementHistory, [checkpoint, user("waiting"), picture]);
	assert.deepEqual(compact(manager), first);
	answer(manager, "stop");
	assert.deepEqual(compact(manager).replacementHistory, [picture, checkpoint]);
	assert.deepEqual(retainRecentUserMessages([user("old"), picture], 1843), []);
	assert.deepEqual(retainRecentUserMessages([user("old"), picture], 1844), [picture]);
});

test("mixed media retains the newest suffix, keeping image labels together", () => {
	const mixed = { role: "user", content: [...user("old", "<image>").content, image, ...user("</image>", "new").content] };
	assert.deepEqual(retainRecentUserMessages([mixed], 1848), [user("new")]);
	assert.deepEqual(retainRecentUserMessages([mixed], 1849), [{ ...mixed, content: mixed.content.slice(1) }]);
	assert.deepEqual(retainRecentUserMessages([{ ...mixed, content: [image, ...user("abcdef").content] }], 1), [user("ab…1 tokens truncated…ef")]);
});

test("multipart truncation never restores a part with zero allocation", () => {
	const recent = user("r".repeat(255_996));
	const old = user("a".repeat(30_000), "b".repeat(150_000));
	assert.deepEqual(retainRecentUserMessages([old, recent]), [user("aa…7499 tokens truncated…aa"), recent]);
});

test("abort during a 429 body read never enters the retry delay", async t => {
	const controller = new AbortController();
	t.mock.method(globalThis, "setTimeout", () => assert.fail("unexpected retry timer"));
	await assert.rejects(callRemoteCompaction({
		url: "https://example.invalid", headers: new Headers(), body: {}, model, signal: controller.signal,
		fetchImpl: async () => {
			const response = new Response("limited", { status: 429, headers: { "Retry-After": "3" } });
			response.text = async () => { controller.abort(); return "limited"; };
			return response;
		},
	}), { name: "AbortError" });
});

test("429 honors Retry-After when retry-after-ms is absent and prefers an explicit zero", async t => {
	const delays: number[] = [];
	t.mock.method(globalThis, "setTimeout", (callback: () => void, ms: number) => {
		delays.push(ms);
		queueMicrotask(callback);
	});
	let attempts = 0;
	await assert.rejects(callRemoteCompaction({
		url: "https://example.invalid", headers: new Headers(), body: {}, model,
		fetchImpl: async () => {
			const headers = new Headers({ "Retry-After": "3" });
			if (++attempts === 2) headers.set("retry-after-ms", "0");
			return new Response("limited", { status: 429, headers });
		},
	}), /429/);
	assert.equal(attempts, 3);
	assert.deepEqual(delays, [3000]);
});

test("native trigger does not reuse a 16,000-token turn budget", () => {
	const basePayload = { max_output_tokens: 16_000 };
	const body = buildCompactionRequestBody({
		basePayload,
		model,
		input: [prompt],
		sessionId: "test-session",
	});
	assert.deepEqual(body.input, [prompt, { type: "compaction_trigger" }]);
	assert.equal(Object.hasOwn(body, "max_output_tokens"), false);
	assert.equal(basePayload.max_output_tokens, 16_000);
});

test("replays a unique standalone checkpoint marker with or without the optional message type", () => {
	const developer = { role: "developer", content: "instructions" };
	for (const item of [placeholder, typedPlaceholder]) {
		assert.deepEqual(spliceCheckpointHistory([developer, item, prompt], marker, [checkpoint]), [developer, checkpoint, prompt]);
	}
});

test("rejects missing, duplicate, and mixed-content checkpoint markers", () => {
	const mixed = { ...placeholder, content: [...placeholder.content, ...prompt.content] };
	const repeated = { ...placeholder, content: [...placeholder.content, ...placeholder.content] };
	const stringMarker = { role: "user", content: marker };
	for (const input of [[prompt], [placeholder, typedPlaceholder], [mixed], [placeholder, mixed], [repeated], [placeholder, stringMarker], [stringMarker]]) {
		assert.throws(() => spliceCheckpointHistory(input, marker, [checkpoint]), /Could not place the OpenAI Codex native compaction checkpoint/);
	}
});

test("preserves both case variants of the beta-features header and omits null headers", () => {
	const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } })).toString("base64url");
	const headers = buildCodexHeaders({
		apiKey: `test.${claims}.test`,
		sessionId: "test-session",
		headers: { "x-codex-beta-features": "first", "X-Codex-Beta-Features": "second", "x-omitted": null },
	});
	assert.equal(headers.get("x-codex-beta-features"), "first,second,remote_compaction_v2");
	assert.equal(headers.has("x-omitted"), false);
});
