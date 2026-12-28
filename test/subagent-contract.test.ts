import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, type AutocompleteProvider } from "@earendil-works/pi-tui";
import { getModel } from "@earendil-works/pi-ai/compat";
import subagents, { createGrokSubagents } from "../integrations/subagents.ts";
import grok from "../extensions/index.ts";
import { createGrokStyleExtension } from "../src/extension.ts";
import { defaultFeatures } from "../src/extension/features.ts";
import { SubagentAdapter } from "../src/subagents/adapter.ts";
import { runInChildScope } from "../packages/subagent-engine/src/child-context.ts";
import type { AgentDefaults, Engine } from "../packages/subagent-engine/src/engine.ts";
import type { Activity } from "../src/activity/ui.ts";
import { scripted, until, type Script } from "../packages/subagent-engine/test/fixtures/harness.ts";
import { FakeEngine } from "./fixtures/engine-activity.ts";

async function fixture(t: TestContext, parent: Script, child: Script, autonomy = true, options: { ui?: Partial<import("@earendil-works/pi-coding-agent").ExtensionUIContext>; subagents?: AgentDefaults; env?: Record<string, string>; delegation?: { maxSubagentDepth: number; workflowsEnabled: boolean } } = {}) {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	mkdirSync(resolve("captures"), { recursive: true });
	const root = mkdtempSync(join(resolve("captures"), "grok-engine-"));
	const agentDir = join(root, "agent"); mkdirSync(agentDir);
	const settingsPath = join(agentDir, "grok-style.json");
	const delegationPath = join(agentDir, "subagents.json");
	if (options.delegation) writeFileSync(delegationPath, JSON.stringify(options.delegation));
	let events!: ExtensionAPI["events"];
	if (options.subagents) writeFileSync(settingsPath, JSON.stringify({ subagents: options.subagents }));
	// Real child discovery loads the actual file entrypoint alongside the engine's child installer.
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: [fileURLToPath(new URL("../integrations/subagents.ts", import.meta.url))] }));
	const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "models"), refreshOnCreate: false });
	await runtime.setRuntimeApiKey("anthropic", "offline-test");
	const settings = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
	let engine!: Engine;
	const children: AgentSession[] = [];
	const activity: Activity[] = [];
	let adapter!: SubagentAdapter;
	const features = { ...Object.fromEntries(Object.keys(defaultFeatures).map((key) => [key, false])), toolStyling: true, autonomy } as typeof defaultFeatures;
	const loader = new DefaultResourceLoader({
		cwd: root, agentDir, settingsManager: settings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [createGrokSubagents({ env: options.env ?? {}, style: { features }, engine: {
			env: options.env ?? {}, agentDir, homeDir: root, modelRuntime: async () => runtime,
			onEngine(created) { engine = created; adapter?.dispose(); adapter = new SubagentAdapter(created, (entry) => { if (!activity.includes(entry)) activity.push(entry); }); },
			onSessionCreated(session) { children.push(session); session.agent.streamFunction = scripted(child, () => {}) as never; },
		} }), (pi) => { events = pi.events; }],
	});
	const oldSteer = process.env.GROK_STEER_DIR; process.env.GROK_STEER_DIR = join(root, "steer");
	await loader.reload();
	const { session } = await createAgentSession({ cwd: root, agentDir, modelRuntime: runtime, model: getModel("anthropic", "claude-sonnet-4-6"), settingsManager: settings, sessionManager: SessionManager.inMemory(root), resourceLoader: loader });
	let modelInput: unknown;
	const transport = scripted(parent, () => {});
	session.agent.streamFunction = ((model: any, context: any, options: any) => {
		modelInput = context;
		return transport(model, context, options);
	}) as never;
	const extensionErrors: unknown[] = [];
	const uiContext = options.ui && { ...session.extensionRunner.getUIContext(), ...options.ui };
	await session.bindExtensions({ mode: "json", uiContext, onError: (error) => { extensionErrors.push(error); } });
	t.after(async () => {
		adapter.dispose();
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		if (oldSteer === undefined) delete process.env.GROK_STEER_DIR; else process.env.GROK_STEER_DIR = oldSteer;
		rmSync(root, { recursive: true, force: true });
	});
	return { session, get engine() { return engine; }, get adapter() { return adapter; }, activity, children, features, settingsPath, delegationPath,
		queryLimits() { let value: unknown; events.emit("grok:runtime-limits:query", { reply: (limits: unknown) => { value = limits; } }); return value; }, extensionErrors, modelInput: () => modelInput };
}

test("Codex picker, slash suggestions and Alt+M follow the current model", async t => {
	let provider: AutocompleteProvider = new CombinedAutocompleteProvider([{ name: "codex-mode" }, { name: "model" }], process.cwd());
	let status: string | undefined, pick: number | undefined;
	let labels: string[] = [];
	const { session, extensionErrors } = await fixture(t, () => ({ text: "OK" }), () => ({ text: "unused" }), true, { ui: {
		addAutocompleteProvider(factory) { provider = factory(provider); },
		setStatus(key, value) { if (key === "grok-codex-mode") status = value; },
		async select(_title, options) { labels = options; return pick === undefined ? undefined : options[pick]; },
	} });
	const runner = session.extensionRunner;
	const cycle = () => runner.getShortcuts({}).get("alt+m")!.handler(runner.createContext());
	const menu = async (prefix = "/") => (await provider.getSuggestions([prefix], 0, prefix.length, { signal: new AbortController().signal }))?.items.map(i => i.value);
	assert.deepEqual(await menu(), ["model"]);
	assert.equal(await menu("/codex-mode"), undefined);
	await cycle();
	await session.prompt("/codex-mode");
	assert.deepEqual(labels, []);
	assert.equal(status, undefined);
	const model = { ...getModel("openai-codex", "gpt-6-astra"), id: "gpt-6.3-astra" };
	session.agent.state.model = model;
	assert.deepEqual(await menu("/codex-mode"), ["codex-mode"]);
	await cycle();
	assert.equal(status, `ultra (${session.thinkingLevel})`);
	await session.prompt("/codex-mode");
	assert.match(labels[1], /Ultra.*current/);
	assert.equal(status, `ultra (${session.thinkingLevel})`);
	pick = 2;
	await session.prompt("/codex-mode");
	assert.equal(status, "persistent (disabled)");
	await cycle();
	assert.equal(status, undefined);
	session.agent.state.model = { ...model, id: "gpt-5.6-sol" };
	await cycle();
	await cycle();
	assert.equal(status, undefined);
	pick = undefined;
	await session.prompt("/codex-mode");
	assert.equal(labels.length, 2);
	assert.deepEqual(extensionErrors, []);
});

test("Codex work modes compose with the real Pi agent loop without changing its thinking preference", async t => {
	const h = await fixture(t, () => ({ text: "OK" }), () => ({ text: "unused" }));
	const { session } = h;
	const model = { ...getModel("openai-codex", "gpt-6-astra"), id: "gpt-6.3-astra" };
	// The pinned offline catalog predates Astra. No live Codex login in tests.
	session.agent.state.model = model;
	const original = session.thinkingLevel;
	const payload = { model: model.id, reasoning: { effort: "medium", summary: "auto" }, input: [{ role: "user", content: "task" }], service_tier: "priority" };
	const request = (body: unknown = payload) => session.extensionRunner.emitBeforeProviderRequest(body) as Promise<typeof payload>;
	await session.prompt("/codex-mode ultra");
	const start = async () => {
		const runner = session.extensionRunner;
		const options = { cwd: process.cwd(), sections: {} };
		// Pi 1.10 combines prompt and images into a trigger.
		return runner.emitBeforeAgentStart.length === 2
			? Reflect.apply(runner.emitBeforeAgentStart, runner, [{ messageType: "user", prompt: "task" }, options])
			: runner.emitBeforeAgentStart("task", undefined, options);
	};
	const run = await start();
	const ultra = await request();
	assert.match(JSON.stringify(ultra.input), /Proactive multi-agent delegation is active/);
	assert.deepEqual(ultra, { ...payload, input: ultra.input });
	const max = { type: "configuration_update", reasoning: { effort: "max" } };
	const changed = await request({ ...payload, input: [...payload.input, max] });
	assert.deepEqual(changed.input, [...ultra.input, max]);
	assert.deepEqual(changed.reasoning, payload.reasoning);
	const off = await request({ model: model.id, input: payload.input });
	assert.deepEqual(off, { model: model.id, input: ultra.input });
	// Pi reuses this prompt after a thinking change within the same run.
	assert.doesNotMatch(JSON.stringify(run), /Proactive multi-agent delegation is active/);
	await session.extensionRunner.emit({ type: "agent_settled", aborted: false });
	await session.prompt("/codex-mode persistent");
	const clock = t.mock.method(Date, "now", () => Date.UTC(2026, 0, 1));
	assert.doesNotMatch(JSON.stringify(await start()), /<persistent_mode>/);
	const persistent = await request();
	assert.match(JSON.stringify(persistent.input), /<persistent_mode>/);
	assert.match(JSON.stringify(persistent.input), /Do not spawn sub-agents unless/);
	assert.equal(persistent.reasoning.effort, "medium");
	assert.deepEqual(persistent.input.slice(0, ultra.input.length), ultra.input);
	assert.deepEqual(persistent.input.at(-1), { type: "configuration_update", reasoning: { effort: "disabled" } });
	assert.match(JSON.stringify(persistent.input), /deadline is 2026-01-02 00:00:00 UTC/);
	clock.mock.mockImplementation(() => Date.UTC(2026, 0, 1) + 999);
	assert.deepEqual(await request(), persistent);
	clock.mock.mockImplementation(() => Date.UTC(2026, 0, 1, 12));
	assert.match(JSON.stringify((await request()).input), /deadline is 2026-01-02 12:00:00 UTC. This replaces/);
	clock.mock.restore();
	const update = { type: "configuration_update", reasoning: { effort: "high" } };
	const pinned = await request({ ...payload, input: [...payload.input, update] });
	assert.equal(pinned.reasoning.effort, "medium");
	assert.deepEqual(pinned.input.filter((item: any) => item.type === "configuration_update"), [
		persistent.input.at(-1), update, { ...update, reasoning: { effort: "disabled" } },
	]);
	assert.equal(session.thinkingLevel, original);
	await session.prompt("/codex-mode off");
	assert.equal(await request(), payload);
	await session.prompt("/codex-mode ultra");
	await start();
	assert.match(JSON.stringify((await request()).input), /Proactive multi-agent delegation is active/);
	session.setThinkingLevel(original === "medium" ? "high" : "medium");
	assert.deepEqual(await request(), ultra);
	await session.prompt("/codex-mode persistent");
	session.setThinkingLevel(original);
	assert.match(JSON.stringify(await request()), /delegation overrides no longer apply/);
	assert.deepEqual(h.extensionErrors, []);
});

test("lost Ultra tools cancel in place and malformed Persistent requests abort before transport", async t => {
	const { session, extensionErrors } = await fixture(t, () => ({ text: "OK" }), () => ({ text: "unused" }));
	const model = { ...getModel("openai-codex", "gpt-6-astra"), id: "gpt-6.3-astra" };
	session.agent.state.model = model;
	const payload = { model: model.id, input: [{ role: "user", content: "task" }], reasoning: { effort: "high" } };
	const send = () => session.extensionRunner.emitBeforeProviderRequest(payload) as Promise<typeof payload>;
	await session.prompt("/codex-mode ultra");
	const active = await send();
	await session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== "Agent"));
	const cancelled = await send();
	assert.deepEqual(cancelled.input.slice(0, active.input.length), active.input);
	assert.match(JSON.stringify(cancelled.input.slice(active.input.length)), /delegation overrides no longer apply/);
	await session.prompt("/codex-mode persistent");
	await send();
	const abort = t.mock.method(session.agent, "abort");
	await session.extensionRunner.emitBeforeProviderRequest({ ...payload, reasoning: {} });
	assert.equal(abort.mock.callCount(), 1);
	assert.match(JSON.stringify(extensionErrors), /Missing Codex reasoning effort/);
});

test("Ultra preserves low effort and resets after changing models", async t => {
	const { session, extensionErrors } = await fixture(t, () => ({ text: "OK" }), () => ({ text: "unused" }));
	const model = getModel("openai-codex", "gpt-5.6-sol");
	session.agent.state.model = model;
	const payload = { model: model.id, input: [{ role: "user", content: "task" }], reasoning: { effort: "low" } };
	await session.prompt("/codex-mode ultra");
	const sent = await session.extensionRunner.emitBeforeProviderRequest(payload) as typeof payload;
	assert.equal(sent.reasoning.effort, "low");
	assert.match(JSON.stringify(sent.input), /Proactive multi-agent delegation/);
	assert.ok(!session.getActiveToolNames().includes("clock__sleep"));
	await session.extensionRunner.emit({ type: "model_select", previousModel: model, model: { ...model, id: "gpt-6.3-astra" }, source: "cycle" });
	assert.equal(await session.extensionRunner.emitBeforeProviderRequest(payload), payload);
	assert.deepEqual(extensionErrors, []);
});

test("Codex modes reject incompatible models and explicit-only delegation", async t => {
	const { session, extensionErrors } = await fixture(t, () => ({ text: "OK" }), () => ({ text: "unused" }), false);
	const codex = getModel("openai-codex", "gpt-6-astra");
	for (const [model, mode] of [
		[{ ...codex, provider: "openai", id: "gpt-6.3-astra" }, "persistent"],
		[{ ...codex, id: "gpt-6.2-sol" }, "persistent"],
		[{ ...codex, id: "gpt-6.3-astra" }, "ultra"],
	] as const) {
		session.agent.state.model = model;
		const payload = { model: model.id, input: [], reasoning: { effort: "high" } };
		await session.prompt(`/codex-mode ${mode}`);
		assert.equal(await session.extensionRunner.emitBeforeProviderRequest(payload), payload);
	}
	assert.deepEqual(extensionErrors, []);
});

test("real Grok integration dispatches Agent in a Pi tool loop and records completion", { timeout: 15000 }, async (t) => {
	const h = await fixture(t, ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { subagent_type: "general-purpose", description: "contract work", prompt: "finish this assignment", run_in_background: false } }] } : { text: "Parent handback" }, () => ({ text: "Child report" }));
	await h.session.prompt("Perform the contract assignment");
	assert.match(JSON.stringify(h.session.messages), /Child report/);
	assert.equal(h.children.length, 1);
	assert.equal(h.activity[0].status, "completed");
	assert.equal(h.activity[0].title, "general-purpose: contract work");
	assert.match(h.activity[0].output, /Child report/);
	assert.match(h.activity[0].model!, /claude-sonnet/);
	assert.equal(h.activity[0].stop, undefined);
	assert.ok(h.session.getActiveToolNames().includes("YieldToAgents"));
	assert.ok(!h.children[0].getAllTools().some(tool => tool.name === "YieldToAgents"));
	for (const name of ["Agent", "SendMessage", "TaskStop", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate"]) assert.ok(h.session.getAllTools().some((tool) => tool.name === name));
	for (const session of [h.session, h.children[0]]) {
		assert.ok(!session.getAllTools().some((tool) => ["get_subagent_result", "steer_subagent"].includes(tool.name)));
	}
	assert.equal(h.children[0].getAllTools().some((tool) => tool.name === "show_image"), false, "Grok media tools stay out of a real engine child");
});

test("grok-style.json configures each canonical agent type without changing explicit launch overrides", { timeout: 15000 }, async (t) => {
	const types = ["explore", "plan", "review", "general-purpose", "researcher"];
	const subagents = Object.fromEntries(types.map((type) => [type, { model: "anthropic/claude-opus-5-5", effort: "low" as const }]));
	const h = await fixture(t, ({ index }) => index === 0 ? { tools: [
		...types.map((type) => ({ name: "Agent", args: { subagent_type: type, description: type, prompt: "Complete the assignment", run_in_background: false } })),
		{ name: "Agent", args: { subagent_type: "explore", description: "explicit override", prompt: "Find code", model: "anthropic/claude-sonnet-5-5", effort: "high", run_in_background: false } },
	] } : { text: "Done" }, () => ({ text: "Agent report" }), true, { subagents });
	await h.session.prompt("Launch the configured agents");
	assert.deepEqual(h.extensionErrors, []);
	assert.equal(h.children.length, 6);
	const snapshots = h.engine.agentSnapshots();
	for (const type of types) {
		const snapshot = snapshots.find((agent) => agent.description === type)!;
		assert.equal(snapshot.agentType, type);
		assert.equal(snapshot.model, "anthropic/claude-opus-5-5");
		assert.equal(snapshot.effort, "low");
	}
	const explicit = snapshots.find((agent) => agent.description === "explicit override")!;
	assert.equal(explicit.model, "anthropic/claude-sonnet-5-5");
	assert.equal(explicit.effort, "high");
	assert.equal(h.children.filter((child) => child.model?.id === "claude-opus-5-5" && child.thinkingLevel === "low").length, 5);
});

test("while furycrew runs local agents every launch is judged as the engine resolves it, also from a child that ran before", { timeout: 15000 }, async (t) => {
	mkdirSync(resolve("captures"), { recursive: true });
	const config = mkdtempSync(join(resolve("captures"), "local-agents-"));
	t.after(() => rmSync(config, { recursive: true, force: true }));
	const launch = (subagent_type: string, more: object = {}) => ({ name: "Agent", args: { subagent_type, description: subagent_type, prompt: "work", run_in_background: false, ...more } });
	const h = await fixture(t, ({ index }) => index === 0 ? { tools: [launch("general-purpose")] }
		: index === 1 ? { tools: [launch("Review"), launch("explore"), launch("explore", { machine: "  " })] } : { text: "done" }, ({ index, messages }) => {
		if (index > 0 || !JSON.stringify(messages).includes("work")) return { text: "child" };
		if (h.children.length > 1) return { text: "reviewed" };
		writeFileSync(join(config, "subagents.json"), JSON.stringify({ local: "furycrew" }));
		return { tools: [launch("plan")] };
	}, true, { env: { XDG_CONFIG_HOME: config, XDG_STATE_HOME: config }, delegation: { maxSubagentDepth: 3, workflowsEnabled: false } });
	await h.session.prompt("Launch them");
	assert.deepEqual(h.extensionErrors, []);
	assert.deepEqual(h.engine.agentSnapshots().map((agent) => agent.agentType), ["general-purpose", "review"]);
	assert.match(JSON.stringify(h.children[0].messages), /mcp__furycrew__start/);
});

test("a workflow that runs when furycrew takes over still finishes, a new one is refused, and the user's own launch is not", { timeout: 15000 }, async (t) => {
	mkdirSync(resolve("captures"), { recursive: true });
	const config = mkdtempSync(join(resolve("captures"), "local-agents-"));
	t.after(() => rmSync(config, { recursive: true, force: true }));
	const script = "export const meta = { name: 'two', description: 'two agents' };\nawait agent('first'); return await agent('second');";
	const workflow = { name: "Workflow", args: { script } };
	let again = false;
	const h = await fixture(t, ({ index }) => index === 0 || (again && !(again = false)) ? { tools: [workflow] } : { text: "done" }, () => {
		writeFileSync(join(config, "subagents.json"), JSON.stringify({ local: "furycrew" }));
		return { text: "child" };
	}, true, { env: { XDG_CONFIG_HOME: config, XDG_STATE_HOME: config, PI_WORKFLOW_APPROVE: "1" }, delegation: { maxSubagentDepth: 1, workflowsEnabled: true } });
	await h.session.prompt("Run it");
	await until(() => h.children.length === 2 && h.engine.agentSnapshots().every((agent) => !agent.running));
	again = true;
	await h.session.prompt("Run it again");
	assert.match(JSON.stringify(h.session.messages), /Only for reviews.*mcp__furycrew__start/);
	assert.equal(h.children.length, 2);
	const own = { toolCallId: "own", ctx: h.session.extensionRunner.createContext(), origin: "user" as const };
	await h.engine.spawn({ subagent_type: "explore", description: "own", prompt: "work", run_in_background: false }, { isFork: false } as never, own);
	assert.equal(h.children.length, 3);
	assert.deepEqual(h.extensionErrors, []);
});

test("host delegation limits govern tools, child admission and diagnostics across reload", { timeout: 15000 }, async (t) => {
	let childRequest = "";
	const h = await fixture(t, ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "child", prompt: "work", run_in_background: false } }] } : { text: "done" }, ({ messages }) => {
		childRequest = JSON.stringify(messages);
		return { text: "child" };
	}, true, { delegation: { maxSubagentDepth: 1, workflowsEnabled: false } });
	const check = (depth: number, workflows: boolean) => {
		assert.deepEqual(h.queryLimits(), { maxConcurrent: 20, maxDepth: depth, workflowsEnabled: workflows });
		for (const name of ["Workflow", "RunWorkflow"]) assert.equal(h.session.getAllTools().some((tool) => tool.name === name), workflows);
	};
	check(1, false);
	await h.session.prompt("Launch one child");
	assert.equal(h.children.length, 1);
	assert.ok(!h.children[0].getActiveToolNames().includes("Agent"));
	assert.doesNotMatch(childRequest, /Delegation policy|Available agent types/);
	assert.match(h.engine.control.admissionError({ spawnDepth: 2 })!, /depth limit/);
	const initial = h.engine;
	writeFileSync(h.delegationPath, JSON.stringify({ workflowsEnabled: true, maxSubagentDepth: 2 }));
	await h.session.reload();
	assert.equal(h.engine, initial);
	check(2, true);
	assert.equal(h.engine.control.admissionError({ spawnDepth: 2 }), undefined);
	assert.deepEqual(h.extensionErrors, []);
});

test("forced environment settings still override Grok agent defaults", { timeout: 15000 }, async (t) => {
	const h = await fixture(t, ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: {
		subagent_type: "explore", description: "forced settings", prompt: "Find code", run_in_background: false,
	} }] } : { text: "Done" }, () => ({ text: "Report" }), true, {
		subagents: { explore: { model: "anthropic/claude-opus-5-5", effort: "low" } },
		env: { PI_SUBAGENT_MODEL_FORCE: "anthropic/claude-sonnet-5-5", PI_SUBAGENT_EFFORT: "high" },
	});
	await h.session.prompt("Launch the agent");
	assert.equal(h.children.length, 1);
	assert.equal(h.children[0].model?.id, "claude-sonnet-5-5");
	assert.equal(h.children[0].thinkingLevel, "high");
});

test("reload applies edited agent defaults to new children and removing them restores role defaults", { timeout: 15000 }, async (t) => {
	const h = await fixture(t, ({ index }) => index % 2 === 0 ? { tools: [{ name: "Agent", args: {
		subagent_type: "explore", description: "configured child", prompt: "Find code", run_in_background: false,
	} }] } : { text: "Done" }, () => ({ text: "Report" }), true, { subagents: { explore: { effort: "low" } } });
	await h.session.prompt("Launch before reload");
	const engine = h.engine;
	assert.equal(h.children[0].thinkingLevel, "low");
	writeFileSync(h.settingsPath, JSON.stringify({ subagents: { explore: { model: "anthropic/claude-opus-5-5", effort: "high" } } }));
	await h.session.reload();
	await h.session.prompt("Launch after reload");
	assert.equal(h.engine, engine);
	assert.equal(h.children[0].thinkingLevel, "low", "existing conversations keep their launch preferences");
	assert.equal(h.children[1].model?.id, "claude-opus-5-5");
	assert.equal(h.children[1].thinkingLevel, "high");
	writeFileSync(h.settingsPath, "{}");
	await h.session.reload();
	await h.session.prompt("Launch with defaults restored");
	assert.equal(h.children[2].model?.id, "claude-sonnet-4-6");
	assert.equal(h.children[2].thinkingLevel, "medium");
	assert.deepEqual(h.extensionErrors, []);
});

test("autonomy feature controls the engine's actual system guidance", { timeout: 15000 }, async (t) => {
	for (const autonomy of [true, false]) {
		await t.test(String(autonomy), async (inner) => {
			const h = await fixture(inner, () => ({ text: "done" }), () => ({ text: "unused" }), autonomy);
			await h.session.prompt("Inspect guidance");
			const system = JSON.stringify((h.modelInput() as { messages: { role: string }[] }).messages.filter(message => message.role === "system"));
			if (autonomy) { assert.match(system, /When in doubt, do not spawn/); assert.doesNotMatch(system, /Delegate only when the user explicitly requests/); }
			else { assert.match(system, /Delegate only when the user explicitly requests/); assert.doesNotMatch(system, /When in doubt, do not spawn/); }
		});
	}
});

test("real background activity Stop uses engine user cancellation without aborting the parent", { timeout: 15000 }, async (t) => {
	let entered!: () => void; const ready = new Promise<void>((resolve) => { entered = resolve; });
	const h = await fixture(t, ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { subagent_type: "general-purpose", description: "wait", prompt: "wait", run_in_background: true } }] } : { text: "Parent remains usable" }, () => { entered(); return { wait: new Promise<void>(() => {}), then: { text: "unused" } }; });
	await h.session.prompt("Start an independent assignment"); await ready;
	const stop = h.activity[0].stop!;
	await stop();
	await until(() => h.activity[0].status === "stopped");
	assert.equal(h.session.isStreaming, false);
	assert.match(JSON.stringify(h.session.messages), /Parent remains usable/);
	assert.equal(h.engine.control.get(h.activity[0].id.slice(6))?.meta.stoppedByUser, true);
	await assert.rejects(async () => { await stop(); }, /run has ended/);
});

test("real session reload adopts the live engine and restores cancellable activity", { timeout: 15000 }, async (t) => {
	let entered!: () => void; const ready = new Promise<void>((resolve) => { entered = resolve; });
	const h = await fixture(t, ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { subagent_type: "general-purpose", description: "survive reload", prompt: "wait", run_in_background: true } }] } : { text: "Parent ready" }, () => { entered(); return { wait: new Promise<void>(() => {}), then: { text: "unused" } }; });
	await h.session.prompt("Start work that survives reload"); await ready;
	const engine = h.engine;
	const adapter = h.adapter;
	const original = h.activity[0];
	const snapshot = engine.agentSnapshots().find((agent) => agent.agentId === original.id.slice(6))!;
	assert.equal(snapshot.running, true);
	assert.equal(snapshot.runId, adapter.identity(snapshot.agentId)?.runId);
	assert.equal(snapshot.backend, "in-process");
	assert.equal(snapshot.startedAt, original.startedAt);
	snapshot.description = "Detached UI copy";
	assert.equal(engine.agentSnapshots().find((agent) => agent.agentId === snapshot.agentId)?.description, "survive reload");
	const oldStop = original.stop!;
	await h.session.reload();
	assert.ok(h.engine === engine, "the broker's original engine is adopted");
	assert.ok(h.adapter !== adapter, "onEngine rebinds observation after adoption");
	assert.deepEqual(h.extensionErrors, []);
	assert.equal(h.children.length, 1, "reload does not recreate the child");
	assert.equal(h.children[0].isStreaming, true);
	const restored = h.activity.at(-1)!;
	assert.notEqual(restored, original);
	assert.equal(restored.id, original.id);
	assert.equal(restored.title, "general-purpose: survive reload");
	assert.equal(restored.status, "running");
	await assert.rejects(async () => { await oldStop(); }, /run has ended/);
	await restored.stop!();
	await until(() => restored.status === "stopped");
	assert.equal(engine.control.get(restored.id.slice(6))?.meta.stoppedByUser, true);
});

test("an engine that a reload keeps from before the switch asks for every launch too, once", { timeout: 15000 }, async (t) => {
	mkdirSync(resolve("captures"), { recursive: true });
	const config = mkdtempSync(join(resolve("captures"), "local-agents-"));
	t.after(() => rmSync(config, { recursive: true, force: true }));
	const h = await fixture(t, () => ({ text: "done" }), () => ({ text: "child" }), true, { env: { XDG_CONFIG_HOME: config, XDG_STATE_HOME: config } });
	const engine = h.engine, launched: unknown[] = [];
	engine.judgesLaunches = undefined;
	engine.spawn = async (params) => { launched.push(params.subagent_type); return { text: "launched" }; };
	writeFileSync(join(config, "subagents.json"), JSON.stringify({ local: "furycrew" }));
	for (let reload = 0; reload < 2; reload++) {
		await h.session.reload();
		assert.ok(h.engine === engine);
		const launch = async (subagent_type: string | undefined, more: object = {}, how: object = {}) =>
			(await engine.spawn({ subagent_type, description: "x", prompt: "x", ...more }, {} as never, { toolCallId: "x", ctx: {} as never, ...how })).text;
		for (const type of [undefined, "explore"]) assert.match(await launch(type), /mcp__furycrew__start/);
		for (const [type, more, how] of [["Review", {}, {}], ["explore", { machine: "lappy" }, {}], ["explore", {}, { origin: "user" }], ["explore", {}, { internal: {} }]] as const) {
			assert.equal(await launch(type, more, how), "launched");
		}
	}
	assert.equal(launched.length, 8);
	assert.equal(readFileSync(join(config, "furycrew-refused.jsonl"), "utf8").trim().split("\n").length, 4);
});

test("autonomy changes on reload update the root and new child Agent guards", { timeout: 15000 }, async (t) => {
	let childRequest = "";
	const h = await fixture(t, ({ index }) => index === 1 ? { tools: [{ name: "Agent", args: { subagent_type: "general-purpose", description: "after reload", prompt: "finish", run_in_background: false } }] } : { text: "done" }, ({ messages }) => {
		childRequest = JSON.stringify(messages);
		return { text: "child done" };
	});
	const description = (session: AgentSession) => session.getAllTools().find(tool => tool.name === "Agent")!.description;
	await h.session.prompt("Prepare reload");
	assert.doesNotMatch(description(h.session), /Delegate only when/);
	h.features.autonomy = false;
	await h.session.reload();
	await h.session.prompt("Explicitly launch an agent after the setting change");
	assert.equal(h.children.length, 1);
	for (const session of [h.session, h.children[0]]) {
		assert.match(description(session), /Delegate only when the user explicitly requests/);
		assert.doesNotMatch(description(session), /When in doubt, do not spawn|thoroughness or several subtasks/);
	}
	assert.match(childRequest, /thoroughness or several subtasks/);
	assert.doesNotMatch(childRequest, /When in doubt, do not spawn/);
	h.features.autonomy = true;
	await h.session.reload();
	assert.doesNotMatch(description(h.session), /Delegate only when/);
});

test("adapter run identity fences late events and old Stop closures across continuations", async () => {
	const engine = new FakeEngine(); let activity!: Activity;
	const adapter = new SubagentAdapter(engine, (entry) => { activity = entry; });
	engine.spawn(); const original = adapter.identity("one"); const oldStop = activity.stop!;
	engine.settle(); engine.emit({ type: "run-event", agentId: "one", runId: "r2", event: { type: "started" } });
	assert.notEqual(adapter.identity("one"), original);
	await assert.rejects(async () => { await oldStop(); }, /run has ended/);
	engine.text("stale", "one", "r1"); engine.settle("failed", "one", "r1");
	engine.emit({ type: "run-event", agentId: "one", runId: "r1", event: { type: "started" } });
	assert.equal(activity.status, "running"); assert.doesNotMatch(activity.output, /stale/);
	const currentStop = activity.stop!; adapter.dispose();
	await assert.rejects(async () => { await currentStop(); }, /run has ended/);
	assert.equal(engine.listeners.size, 0);
});

test("real child Bash receives managed scratch variables and exactly one nonblocking advisory", { skip: process.platform === "win32", timeout: 15000 }, async t => {
	const h = await fixture(t, ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "scratch", prompt: "check scratch", run_in_background: false } }] } : { text: "done" },
		({ index }) => index === 0 ? { tools: [{ name: "bash", args: { command: 'TMPDIR=/tmp true; printf "%s|%s|%s" "$TMPDIR" "$TMP" "$TEMP"' } }] } : { text: "checked" });
	const home = h.session.sessionManager.getCwd();
	const scratch = join(home, "scratch");
	mkdirSync(join(home, ".config"), { recursive: true });
	writeFileSync(join(home, ".config", "agent-tmpdir"), `${scratch}\n`);
	const oldHome = process.env.HOME;
	process.env.HOME = home;
	try { await h.session.prompt("Check scratch"); }
	finally { if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome; }
	const result = h.children[0].messages.find(message => message.role === "toolResult" && message.toolName === "bash");
	assert.ok(result?.role === "toolResult" && !result.isError, JSON.stringify(result));
	assert.equal(result.content.length, 2);
	assert.deepEqual(result.content[0], { type: "text", text: [scratch, scratch, scratch].join("|") });
	assert.match(JSON.stringify(result.content[1]), /captures\//);
});

test("full Grok entrypoints install only scratch hooks in child context", async () => {
	const hooks: string[] = [];
	const pi = new Proxy({}, { get(_target, name) {
		if (name === "on") return (event: string) => hooks.push(event);
		throw new Error(`Unexpected child registration: ${String(name)}`);
	} }) as ExtensionAPI;
	await runInChildScope({ agentId: "child", depth: 1 }, async () => {
		for (const entrypoint of [subagents, grok]) {
			await entrypoint(pi);
			assert.deepEqual(hooks.splice(0).sort(), process.platform === "win32" ? [] : ["session_start", "tool_result"]);
		}
		const runtime = createGrokStyleExtension(pi, {} as never);
		const tool = { name: "custom" };
		assert.equal(runtime.styleTool(tool as never), tool);
	});
});
