import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import {
	createAgentSession, createEventBus, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager,
	VIRTUAL_MODEL_STATE_ENTRY, type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import installAccounts, { accountPool, cloneProvider, VIRTUAL_SEARCH_FAILED, type VirtualSearchFailure } from "../../codex-accounts/codex-accounts.ts";
import { herdrSubagentRoot } from "../../herdr-runner/src/store.ts";
import { runInChildScope } from "../../subagent-engine/src/child-context.ts";
import { isCodexSelection, resolveCodexModel } from "../accounts.ts";
import { registerCodexCompactionExtension } from "../index.ts";
import { modelKey, NATIVE_COMPACTION_KIND, NATIVE_COMPACTION_VERSION, usableNativeCheckpoint } from "../native-compaction.ts";

async function checkSelection(t: TestContext, kind: "resume" | "pane" | "in-process" | "top-level") {
	const root = mkdtempSync(join(tmpdir(), "codex-restore-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null,
		modelsStorePath: join(root, "models"), refreshOnCreate: false });
	const first = new ModelRegistry(runtime).getAll().find(m => m.provider === "openai-codex" && m.reasoning)!;
	const model = kind === "in-process" ? { ...first, provider: "openai-codex-2" } : first;
	const settings = SettingsManager.inMemory({ defaultThinkingLevel: "medium" });
	const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings, noExtensions: true,
		noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true, extensionFactories: [installAccounts] });
	await loader.reload();
	const previousState = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = root;
	t.after(() => {
		if (previousState === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = previousState;
	});
	const manager = kind === "pane" ? SessionManager.create(root, join(herdrSubagentRoot(), "sessions")) : SessionManager.inMemory(root);
	manager.appendModelChange(model.provider, model.id);
	if (kind === "resume") manager.appendMessage({ role: "user", content: "previous turn", timestamp: 1 });
	const { session } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime: runtime, model, thinkingLevel: "high",
		settingsManager: settings, sessionManager: manager, resourceLoader: loader });
	t.after(() => session.dispose());
	const bind = () => session.bindExtensions({ mode: "json" });
	if (kind === "in-process") await runInChildScope({ agentId: "explicit-pin", depth: 1 }, bind);
	else await bind();
	assert.equal(session.model?.provider, kind === "top-level" ? model.provider : "codex-auto");
	assert.equal(session.model?.id, model.id);
	assert.equal(session.thinkingLevel, "high");
}

for (const kind of ["resume", "pane", "in-process", "top-level"] as const) {
	test(`Pi Codex selection for ${kind} preserves the model and effort`, t => checkSelection(t, kind));
}

test("shared runtime keeps Codex compaction and replay on the requesting session's account", async t => {
	const root = mkdtempSync(join(tmpdir(), "codex-checkpoint-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const accounts = ["openai-codex", "openai-codex-2"];
	const authPath = join(root, "auth.json");
	const token = (id: string) => `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: id } })).toString("base64url")}.s`;
	let firstUsed = 5;
	let secondUsed = 5;
	const requestUsage: typeof fetch = async (_, init) => {
		const used = new Headers(init?.headers).get("ChatGPT-Account-Id") === accounts[1] ? secondUsed : firstUsed;
		return Response.json({ rate_limit: { allowed: true, limit_reached: false,
			primary_window: { used_percent: used, limit_window_seconds: 604800, reset_at: Date.now() / 1000 + 3600 } } });
	};
	writeFileSync(authPath, JSON.stringify(Object.fromEntries(accounts.map(id => [id, {
		type: "oauth", access: token(id), refresh: "unused", expires: Date.now() + 3600000, accountId: id,
	}]))));
	const runtime = await ModelRuntime.create({ authPath, modelsPath: null, modelsStorePath: join(root, "models"), refreshOnCreate: false });
	const registry = new ModelRegistry(runtime);
	const codex = builtinProviders().find(p => p.id === "openai-codex")!;
	const first = registry.getAll().find(m => m.provider === codex.id)!;
	registry.registerProvider(cloneProvider(codex, "openai-codex-2", "Account 2", () => [first]));
	await registry.refresh({ allowNetwork: false });
	const second = registry.find("openai-codex-2", first.id)!;
	const assistant = {
		role: "assistant" as const, model: first.id, api: second.api, content: [{ type: "text" as const, text: "ok" }],
		stopReason: "stop" as const, timestamp: 1,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...second.cost, total: 0 } },
	};
	const openSession = async (provider: string) => {
		const manager = SessionManager.inMemory(root);
		manager.appendMessage({ ...assistant, provider });
		const settings = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 } });
		let pi!: ExtensionAPI;
		let ctx!: ExtensionContext;
		const loader = new DefaultResourceLoader({
			cwd: root, agentDir: root, settingsManager: settings, noExtensions: true, noSkills: true, noThemes: true,
			noPromptTemplates: true, noContextFiles: true,
			extensionFactories: [api => {
				pi = api;
				registerCodexCompactionExtension(pi);
				accountPool(pi, { accounts, sourceProvider: codex.id, virtualProvider: "codex-auto", stateDir: root, requestUsage })([first]);
				pi.on("session_start", (_event, context) => { ctx = context; });
			}],
		});
		await loader.reload();
		const { session } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime: runtime, model: first,
			settingsManager: settings, sessionManager: manager, resourceLoader: loader });
		t.after(() => session.dispose());
		await session.bindExtensions({ mode: "json" });
		const model = registry.find("codex-auto", first.id)!;
		await session.setModel(model);
		const dispatched: string[] = [];
		session.agent.streamFunction = physical => {
			dispatched.push(physical.provider, resolveCodexModel(pi, ctx, "replay").provider);
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: { ...assistant, provider: physical.provider } });
			stream.end();
			return stream;
		};
		return { session, pi, ctx, manager, model, dispatched };
	};
	// Select auto on an existing account-2 branch, then compact before its first virtual request.
	const manual = await openSession(second.provider);
	const manualTarget = resolveCodexModel(manual.pi, manual.ctx, "compact");
	assert.equal(manualTarget.provider, second.provider);
	const entryId = manual.manager.appendCompaction("manual", null, 2, {
		kind: NATIVE_COMPACTION_KIND, version: NATIVE_COMPACTION_VERSION, modelKey: modelKey(manualTarget),
		replacementHistory: [{ type: "compaction", encrypted_content: "opaque" }],
	}, true);
	const compactionEntry = manual.manager.getEntry(entryId);
	assert.ok(compactionEntry?.type === "compaction");
	await manual.session.extensionRunner.emit({ type: "session_compact", fromExtension: true, reason: "manual", willRetry: false, compactionEntry });
	assert.equal(resolveCodexModel(manual.pi, manual.ctx, "replay").provider, second.provider);
	const manualState = manual.manager.getBranch().at(-1);
	assert.ok(manualState?.type === "custom" && manualState.customType === VIRTUAL_MODEL_STATE_ENTRY);
	assert.ok(manualState.data && typeof manualState.data === "object" && "state" in manualState.data);
	const after = await runtime.resolveModel(manual.model, [], { reason: "user", thinkingLevel: "off", state: manualState.data.state });
	assert.equal(after.model.provider, second.provider);
	const a = await openSession(second.provider);
	const b = await openSession(first.provider);
	const { pi, ctx, manager, model } = a;
	assert.ok(isCodexSelection(second) && isCodexSelection(model));
	assert.ok(!isCodexSelection({ ...second, provider: "other" }));
	assert.ok(!isCodexSelection({ ...model, api: second.api }));
	assert.equal(resolveCodexModel(pi, { ...ctx, model: second }, "compact"), second);
	assert.throws(() => resolveCodexModel(pi, ctx, "replay"), /Cannot verify/);
	const target = resolveCodexModel(pi, ctx, "compact");
	assert.equal(target.provider, second.provider);
	const auth = await registry.getApiKeyAndHeaders(target);
	assert.ok(auth.ok && auth.apiKey === token(second.provider));
	await a.session.prompt("First session");
	await b.session.prompt("Sibling");
	assert.deepEqual(a.dispatched, [second.provider, second.provider]);
	assert.deepEqual(b.dispatched, [first.provider, first.provider]);
	manager.appendCompaction("marker", null, 2, {
		kind: NATIVE_COMPACTION_KIND, version: NATIVE_COMPACTION_VERSION, modelKey: modelKey(target),
		replacementHistory: [{ type: "compaction", encrypted_content: "opaque" }],
	}, true);
	const search = await runtime.resolveModel(model, [], { reason: "direct", thinkingLevel: "off" });
	assert.equal(search.model.provider, first.provider);
	await a.session.prompt("After compaction");
	assert.deepEqual(a.dispatched.slice(2), [second.provider, second.provider]);
	assert.ok(usableNativeCheckpoint(manager.getBranch(), resolveCodexModel(pi, ctx, "replay")));
	assert.throws(() => resolveCodexModel({ events: createEventBus() }, ctx, "replay"), /Update codex-accounts/);
	const retry = await runtime.resolveModel(model, [], { reason: "retry", thinkingLevel: "off",
		failed: { ...assistant, provider: second.provider, stopReason: "error", errorMessage: "[codex-accounts] rate limit" } });
	assert.equal(retry.state, first.provider);
	const selection = { provider: model.provider, modelId: model.id };
	manager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, { ...selection, state: retry.state });
	manager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, { ...selection, modelId: "unrelated", state: second.provider });
	for (const operation of ["replay", "compact"] as const) {
		const switched = resolveCodexModel(pi, ctx, operation);
		assert.equal(switched.provider, first.provider);
		const handoff = usableNativeCheckpoint(manager.getBranch(), switched)!;
		assert.match(JSON.stringify(handoff.replayHistory), /recent replies.*ok/);
		assert.doesNotMatch(JSON.stringify(handoff.replayHistory), /opaque/);
		assert.throws(() => usableNativeCheckpoint(manager.getBranch(), { ...switched, id: "another-model" }), /different model/);
	}
	manager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, { ...selection, state: "unknown" });
	assert.throws(() => resolveCodexModel(pi, ctx, "replay"), /Cannot verify/);
	// The newest sibling owns routing, but search failures reach the original session's bus.
	await runtime.resolveModel(model, [], { reason: "direct", thinkingLevel: "off" });
	await openSession(first.provider);
	secondUsed = 100;
	await runtime.resolveModel(model, [], { reason: "direct", thinkingLevel: "off" });
	let select: Parameters<NonNullable<VirtualSearchFailure["retryWith"]>>[0] | undefined;
	b.pi.events.emit(VIRTUAL_SEARCH_FAILED, { model, target: first, httpStatus: 429,
		retryWith: selector => { select = selector; } } satisfies VirtualSearchFailure);
	assert.ok(select);
	assert.equal(select(registry), undefined);
	// Compaction also needs fresh selection; the last sampled login can be exhausted.
	const remote: string[] = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
		remote.push(String(init.body));
		return new Response([
			{ type: "response.output_item.done", item: { type: "compaction", encrypted_content: "fresh" } },
			{ type: "response.completed" },
		].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
	});
	// Session B last sampled on account 1. Its search cooldown must not pin compaction there.
	b.manager.appendCompaction("previous", null, 2, {
		kind: NATIVE_COMPACTION_KIND, version: NATIVE_COMPACTION_VERSION, modelKey: modelKey(first),
		replacementHistory: [{ type: "compaction", encrypted_content: "old-ciphertext" }],
	}, true);
	b.manager.appendMessage({ role: "user", content: "Before compaction. ".repeat(50), timestamp: 10 });
	b.manager.appendMessage({ ...assistant, provider: first.provider });
	b.manager.appendMessage({ role: "user", content: "Continue. ".repeat(50), timestamp: 11 });
	firstUsed = 100;
	const issueHome = process.env.AGENT_ISSUES_TEST_STATE_HOME;
	process.env.AGENT_ISSUES_TEST_STATE_HOME = root;
	t.after(() => {
		if (issueHome === undefined) delete process.env.AGENT_ISSUES_TEST_STATE_HOME;
		else process.env.AGENT_ISSUES_TEST_STATE_HOME = issueHome;
	});
	await assert.rejects(b.session.compact(), /Compaction cancelled/);
	assert.equal(remote.length, 0);
	secondUsed = 10;
	await b.session.compact();
	assert.equal(remote.length, 1);
	assert.match(remote[0]!, /Account switch:/);
	assert.doesNotMatch(remote[0]!, /old-ciphertext/);
	assert.equal(resolveCodexModel(b.pi, b.ctx, "replay").provider, second.provider);
	registry.unregisterVirtualModel(model.provider, model.id);
	assert.throws(() => resolveCodexModel(b.pi, b.ctx, "replay"), /Cannot verify/);
});
