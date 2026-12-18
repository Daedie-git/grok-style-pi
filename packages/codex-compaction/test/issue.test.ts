import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Type } from "typebox";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Model } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, VERSION } from "@earendil-works/pi-coding-agent";

import { installCodexMode } from "../../../src/extension/codex-mode.ts";

async function compactionSession(t: TestContext, withModes = false, auto = false) {
	const root = mkdtempSync(join(tmpdir(), "codex-compaction-issues-"));
	for (const key of ["AGENT_ISSUES_TEST_STATE_HOME", "XDG_STATE_HOME", "LOCALAPPDATA"]) {
		const previous = process.env[key];
		process.env[key] = root;
		t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
	}
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const agentDir = join(root, "agent");
	const settings = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 10 } });
	const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "models"), refreshOnCreate: false });
	const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } })).toString("base64url");
	t.mock.method(runtime, "getAuth", async () => ({ auth: { apiKey: `test.${claims}.test`, headers: {} } }));
	const loader = new DefaultResourceLoader({
		cwd: root, agentDir, settingsManager: settings, noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
		additionalExtensionPaths: [fileURLToPath(new URL("../index.ts", import.meta.url))],
		extensionFactories: [pi => {
			if (withModes) installCodexMode(pi, false);
			if (auto) pi.events.on("codex-accounts:branch-compaction", data => {
				(data as { resolve: () => typeof model }).resolve = () => model;
			});
		}],
	});
	await loader.reload();
	const manager = SessionManager.inMemory(root);
	manager.appendMessage({
		role: "system", content: "Base instructions", timestamp: 1,
		toolsAdded: [{
			name: "label", description: "Choose a label", parameters: Type.Object({ input: Type.String() }),
			constrainedSampling: { type: "grammar", variants: { openai_regex: "[a-z]+" } },
		}],
	});
	manager.appendMessage({ role: "user", content: "Before. ".repeat(50), timestamp: 2 });
	manager.appendMessage({ role: "system", content: "Revised instructions", timestamp: 3 });
	manager.appendMessage({ role: "user", content: "After. ".repeat(50), timestamp: 4 });
	const compat = { supportsMidConvoSystemMessages: true, supportsOpenAIGrammarTools: true, supportsMidConvoEffort: true };
	const model: Model<"openai-codex-responses"> = {
		id: withModes ? "gpt-6.3-astra" : "gpt-test", name: "GPT Test", api: "openai-codex-responses", provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api", reasoning: true, input: ["text"], compat,
		contextWindow: 500_000, maxTokens: 128_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const assistant = {
		role: "assistant" as const, model: model.id, provider: model.provider, api: model.api,
		providerThinkingLevel: "low", stopReason: "toolUse" as const, timestamp: 5,
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { ...model.cost, total: 0 } },
		content: [{ type: "toolCall" as const, id: "call_test|ctc_test", name: "label", arguments: { input: "blue" } }],
	};
	manager.appendMessage(assistant);
	manager.appendMessage({ role: "toolResult", toolName: "label", toolCallId: "call_test|ctc_test", content: [{ type: "text", text: "done" }], isError: false, timestamp: 6 });
	manager.appendMessage({ role: "user", content: "Continue. ".repeat(50), timestamp: 7 });
	if (auto) runtime.registerVirtualModel({ provider: "codex-auto", id: model.id, name: "Auto", thinkingLevels: ["high"],
		route: () => ({ model, thinkingLevel: "high" }) });
	const selected = auto ? runtime.getModel("codex-auto", model.id)! : model;
	const { session } = await createAgentSession({ cwd: root, agentDir, modelRuntime: runtime, model: selected, thinkingLevel: "high", settingsManager: settings, sessionManager: manager, resourceLoader: loader });
	t.after(() => session.dispose());
	await session.bindExtensions({ mode: "json" });
	return { session, manager, runtime, root, assistant };
}

test("auto compaction checks its pinned login and cancels before a paid checkpoint", async t => {
	const { session } = await compactionSession(t, false, true);
	const requests: string[] = [];
	t.mock.method(globalThis, "fetch", async (url: unknown) => {
		requests.push(String(url));
		return Response.json({ rate_limit: { allowed: true, limit_reached: false,
			primary_window: { used_percent: 100, limit_window_seconds: 604800, reset_at: Date.now() / 1000 + 3600 } } });
	});
	await assert.rejects(session.compact(), /Compaction cancelled/);
	assert.deepEqual(requests, ["https://chatgpt.com/backend-api/wham/usage"]);
});

test("Pi encodes system updates, grammar calls and effort changes for native and repeated compaction", async t => {
	const { session, manager } = await compactionSession(t);
	const bodies: string[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		bodies.push(String(init.body));
		return new Response([
			{ type: "response.output_item.done", item: { type: "compaction", encrypted_content: "opaque" } },
			{ type: "response.completed" },
		].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
	});
	await session.compact();
	assert.equal(bodies.length, 1);
	const body = JSON.parse(bodies[0]!);
	assert.match(JSON.stringify(body.input), /Before\..*Revised instructions.*After\./);
	assert.equal(body.tools[0].type, "custom");
	assert.equal(body.input.find((item: { type?: string }) => item.type === "custom_tool_call").input, "blue");
	assert.equal(body.input.find((item: { type?: string }) => item.type === "custom_tool_call_output").call_id, "call_test");
	assert.equal(body.input.at(-1).type, "compaction_trigger");
	const [major, minor] = VERSION.split(".").map(Number);
	if (major > 1 || (major === 1 && minor >= 10)) {
		assert.equal(body.instructions, undefined);
		assert.deepEqual(body.input[0], { role: "developer", content: "Base instructions" });
		assert.equal(body.reasoning.effort, "low");
		assert.deepEqual(body.input.at(-2), { type: "configuration_update", reasoning: { effort: "high" } });
	}
	// Earlier request hooks (notably Persistent's clock) fingerprint the context
	// before the provider hook replaces the placeholder with the checkpoint.
	const runner = session.extensionRunner;
	const prefix = await runner.emitContext([]);
	assert.ok(prefix[0]?.role === "user");
	assert.match(JSON.stringify(prefix[0].content), /native compaction history/);
	const notice = { role: "custom" as const, customType: "subagent-notification", content: "Worker done", display: true, timestamp: Date.now() };
	assert.deepEqual(await runner.emitContext([notice]), [...prefix, notice]);
	manager.appendMessage({ role: "user", content: "Next. ".repeat(50), timestamp: Date.now() });
	manager.appendMessage({ role: "system", content: "New guidance", timestamp: Date.now() });
	manager.appendMessage({ role: "user", content: "Last. ".repeat(50), timestamp: Date.now() });
	await session.compact();
	assert.equal(bodies.length, 2);
	const [next] = await runner.emitContext([]);
	assert.ok(next?.role === "user");
	assert.notDeepEqual(next.content, prefix[0].content);
	assert.match(bodies[1]!, /opaque.*Next\..*New guidance.*Last\./);
	assert.doesNotMatch(bodies[1]!, /native compaction (history|checkpoint)|custom_tool_call/);
});

test("native compaction uses the active persistent effort and budget without advancing the sampling clock", async t => {
	const { session, manager } = await compactionSession(t, true);
	const bodies: string[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		bodies.push(String(init.body));
		return new Response('data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"opaque"}}\n\ndata: {"type":"response.completed"}\n\n');
	});
	await session.prompt("/codex-mode persistent");
	const runner = session.extensionRunner;
	const request = { model: "gpt-6.3-astra", input: [{ role: "user", content: "Keep working" }], reasoning: { effort: "high" } };
	const sent = await runner.emitBeforeProviderRequest(request) as typeof request;
	assert.equal(sent.reasoning.effort, "disabled");
	await session.compact();
	const body = JSON.parse(bodies[0]!);
	assert.equal(body.reasoning.effort, sent.reasoning.effort);
	assert.match(bodies[0]!, /<persistent_mode>/);
	assert.match(bodies[0]!, /The task deadline is/);
	assert.equal(body.input.at(-1).type, "compaction_trigger");
	const update = body.input.findLast((item: { type?: string }) => item.type === "configuration_update");
	assert.equal(update?.reasoning.effort ?? body.reasoning.effort, "disabled");
	assert.doesNotMatch(JSON.stringify(manager.getBranch()), /<persistent_mode>/);
	await session.prompt("/codex-mode off");
	manager.appendMessage({ role: "user", content: "Next. ".repeat(50), timestamp: Date.now() });
	await session.compact();
	assert.doesNotMatch(bodies[1]!, /<persistent_mode>|The task deadline is/);
});

test("long call IDs stay distinct and paired before and after a model switch", async t => {
	const { session, manager, assistant } = await compactionSession(t);
	for (const model of [assistant.model, "other"]) {
		const calls = ["a", "b"].map(suffix => ({
			type: "toolCall" as const, name: "read", arguments: { suffix },
			id: `${model.repeat(15)}${suffix}|fc_${model}_${suffix}`,
		}));
		manager.appendMessage({ ...assistant, model, content: calls });
		for (const call of calls) {
			manager.appendMessage({
				role: "toolResult", toolName: call.name, toolCallId: call.id, isError: false,
				content: [{ type: "text", text: call.arguments.suffix }], timestamp: Date.now(),
			});
		}
	}
	let input: { type: string; call_id: string; id?: string }[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		input = JSON.parse(String(init.body)).input;
		return new Response(null, { status: 400 });
	});
	await assert.rejects(session.compact(), /Compaction cancelled/);
	const calls = input.filter(item => item.type === "function_call");
	const ids = calls.map(item => item.call_id);
	assert.equal(new Set(ids).size, 4);
	assert.ok(ids.every(id => id.length <= 64));
	assert.equal(calls[0].id, "fc_gpt-test_a");
	assert.deepEqual(input.filter(item => item.type === "function_call_output").map(item => item.call_id), ids);
});

test("a provider that cannot encode the transcript cancels before the remote request", async t => {
	const { session, manager, runtime } = await compactionSession(t);
	const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 400 }));
	t.mock.method(runtime, "getProvider", () => undefined);
	await assert.rejects(session.compact(), /Compaction cancelled/);
	assert.equal(fetch.mock.callCount(), 0);
	assert.equal(manager.getEntries().some(entry => entry.type === "compaction"), false);
});

test("Pi manual compaction records only typed diagnostics for HTTP, SSE, and thrown failures", async t => {
	const { session, manager, runtime, root } = await compactionSession(t);
	const responses = [
		new Response("full private provider response", { status: 400 }),
		new Response(`data: ${JSON.stringify({ type: "error", message: "Request rejected for private customer: Quinn-Example" })}\n\n`),
	];
	const fetch = t.mock.method(globalThis, "fetch", async () => responses.shift()!);
	const path = join(root, "agent-issues");
	let text = "";
	for (let expected = 1; expected <= 3; expected++) {
		if (expected === 3) t.mock.method(runtime, "getAuth", async () => { throw new Error("private tool error on first line\nmore private tool output"); });
		await assert.rejects(session.compact(), /Compaction cancelled/);
		// The hook returns before its optional recorder import finishes.
		for (let attempt = 0; attempt < 100; attempt++) {
			try { text = readFileSync(join(path, readdirSync(path)[0]), "utf8"); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
			if (text.trim().split("\n").filter(Boolean).length === expected) break;
			await delay(10);
		}
		assert.equal(text.trim().split("\n").filter(Boolean).length, expected);
	}
	assert.equal(manager.getEntries().some(entry => entry.type === "compaction"), false);
	const issues = text.trim().split("\n").map(line => JSON.parse(line));
	assert.equal(fetch.mock.callCount(), 2);
	for (const issue of issues) {
		assert.equal(issue.category, "tool-failure");
		assert.equal(issue.source, "codex-compaction");
		assert.equal(issue.session, manager.getSessionId());
	}
	assert.deepEqual(issues.map(issue => issue.details), [
		"Error class: CompactionHttpError. HTTP status: 400.",
		"Error class: NonRetryableCompactionError.",
		"Error class: Error.",
	]);
	assert.doesNotMatch(text, /full private provider response|Quinn-Example|private tool/);
});
