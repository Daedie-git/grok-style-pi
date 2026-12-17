import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	buildCodexHeaders, buildCompactionRequestBody, buildReplacementHistory, effectiveInputForBranch, isOpenAICodexModel,
	modelKey, NATIVE_COMPACTION_KIND, NATIVE_COMPACTION_VERSION, parseNativeCompactionDetails, retainRecentUserMessages,
	spliceCheckpointHistory,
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
	const end = input.findIndex(item => item.type === "compaction");
	const serialized = end < 0 ? input : spliceCheckpointHistory([
		{ role: "developer", content: "instructions" }, { type: "tool_search_output", tools: [] },
		placeholder, ...input.slice(end + 1),
	], marker, input.slice(0, end + 1));
	const details = { ...header, ...buildReplacementHistory(serialized, checkpoint, branch) };
	manager.appendCompaction("marker", null, 1, details);
	return details;
}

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
	assert.deepEqual(first.replacementHistory, [user(report), user(report), user("pending"), checkpoint]);
	assert.deepEqual(first.pendingNoticeIndexes, [2]);
	assert.deepEqual(compact(manager), first);
	answer(manager, "stop");
	assert.deepEqual(compact(manager).replacementHistory, [user(report), user(report), checkpoint]);
	assert.equal(parseNativeCompactionDetails({ ...first, pendingNoticeIndexes: [3] }), undefined);
});

test("Pi's dropped lone surrogate matches worker text in current and legacy windows", () => {
	const report = ("a".repeat(11_999) + "😀").slice(0, 12_000) + " still 😀";
	const serialized = user("a".repeat(11_999) + " still 😀");
	const manager = SessionManager.inMemory();
	manager.appendCustomMessageEntry("subagent-notification", report, true);
	const current = buildReplacementHistory([serialized], checkpoint, manager.getBranch());
	assert.deepEqual(current.replacementHistory, [serialized, checkpoint]);
	assert.deepEqual(current.pendingNoticeIndexes, [0]);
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
	assert.deepEqual(first.pendingNoticeIndexes, [0]);
	assert.deepEqual(compact(manager), first);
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
	assert.deepEqual(twice.pendingNoticeIndexes, [0]);
	assert.deepEqual(compact(manager), twice);
	answer(manager, "stop");
	assert.deepEqual(compact(manager).pendingNoticeIndexes, []);
});

test("pending notice positions follow the retained suffix when the budget drops earlier messages", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "older", timestamp: 1 });
	manager.appendMessage({ role: "user", content: "x".repeat(255_996), timestamp: 2 });
	manager.appendCustomMessageEntry("subagent-notification", "done", true);
	assert.deepEqual(compact(manager).pendingNoticeIndexes, [1]);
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
	assert.deepEqual(compact(manager).replacementHistory, [user(report), user("waiting"), checkpoint]);
	answer(manager, "stop");
	assert.deepEqual(compact(manager).replacementHistory, [user(report), checkpoint]);

	const imported = SessionManager.inMemory();
	imported.appendCustomMessageEntry("subagent-notification", report, true);
	answer(imported, "stop");
	const unknown = [user(report), user("not aligned"), checkpoint];
	imported.appendCompaction("old", null, 1, { ...header, replacementHistory: unknown });
	assert.deepEqual(compact(imported).replacementHistory, unknown);
});

test("multipart truncation never restores a part with zero allocation", () => {
	const recent = user("r".repeat(255_996));
	const old = user("a".repeat(30_000), "b".repeat(150_000));
	assert.deepEqual(retainRecentUserMessages([old, recent]), [user("bb…b"), recent]);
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
