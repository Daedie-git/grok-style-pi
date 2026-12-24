// A real Pi pane child: a run started by a real runner, Pi's own session, compaction and provider code, and a scripted model
// behind fetch.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { Type } from "typebox";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession, type ExtensionAPI, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createHerdrSubagents } from "../../src/herdr/extension.ts";
import { HerdrRunner } from "herdr-runner/runner.ts";
import type { HerdrClient } from "herdr-runner/client.ts";

const own = { id: "own", name: "Own", api: "anthropic-messages", baseUrl: "http://127.0.0.1:1", reasoning: false, input: ["text"] as ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 400_000, maxTokens: 9_000 };

/** Each kind of model Pi can run: its own, one from models.json, an extension's provider, and a virtual model in front of that. */
export const MODELS = { "built-in": ["anthropic", "claude-haiku-4-5"], "models.json": ["custom", "own"], extension: ["native", "own"], virtual: ["auto", "own"] } as const;
export type Kind = keyof typeof MODELS;

export interface Request { summary: boolean; model: string; maxTokens: number; header: string | null; text: string }
/** TOKENS is the size the provider reports for the conversation. */
export type Reply = { text: string; tokens?: number } | { tool: string; args?: Record<string, unknown>; tokens?: number } | { status: number };

export interface PaneChild { session: AgentSession; runtime: ModelRuntime; runner: HerdrRunner; root: string; requests: Request[]; errors: string[] }

export async function paneChild(t: TestContext, input: {
	type: string; kind: Kind; work?: (child: PaneChild) => unknown;
	/** EARLIER extensions load before the pane's own. */
	extensions?: (child: PaneChild) => ExtensionFactory[]; earlier?: (child: PaneChild) => ExtensionFactory[]; compaction?: boolean;
	reply: (request: Request, index: number, child: PaneChild) => Reply | Promise<Reply>;
}) {
	const root = mkdtempSync(join(tmpdir(), "herdr-pane-child-"));
	const client = {
		isAlive: async () => false, listAgents: async () => [], listPanes: async () => [],
		getAgent: async (name: string) => ({ name, paneId: "child", session: record.sessionFile, status: "idle" }),
		createTab: async () => ({ paneId: "child", tabId: "tab" }), startPi: async () => {}, showLabel: async () => {},
	} as unknown as HerdrClient;
	const runner = new HerdrRunner({ root, client });
	t.after(async () => { await runner.close(); rmSync(root, { recursive: true, force: true }); });
	const ref = await runner.spawn({ resolved: {}, prompt: "The task", description: "Limit test", subagentType: input.type, cwd: root, paneId: "parent", runInBackground: true });
	const record = await runner.resolve(ref.agentId);
	const modelsPath = join(root, "models.json");
	writeFileSync(modelsPath, JSON.stringify({ providers: { custom: { baseUrl: own.baseUrl, api: own.api, apiKey: "local-test-only", models: [own] } } }));
	const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath, modelsStorePath: join(root, "models"), refreshOnCreate: false });
	const child = { runtime, runner, root, requests: [], errors: [] } as unknown as PaneChild;
	t.mock.method(globalThis, "fetch", async (_url: unknown, init: { body: string; headers: HeadersInit; signal?: AbortSignal }) => {
		const body = JSON.parse(init.body);
		const request = { summary: /summariz/i.test(JSON.stringify(body.system ?? "")), model: body.model, maxTokens: body.max_tokens, header: new Headers(init.headers).get("x-route"), text: JSON.stringify(body.messages) };
		child.requests.push(request);
		const aborted = new Promise<never>((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }));
		return respond(await Promise.race([input.reply(request, child.requests.length - 1, child), aborted]), body.model);
	});
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: input.compaction ?? true, keepRecentTokens: 40 } });
	const loader = new DefaultResourceLoader({
		cwd: root, agentDir: root, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [
			(pi: ExtensionAPI) => {
				pi.registerProvider("native", { baseUrl: own.baseUrl, api: "anthropic-messages", apiKey: "local-test-only", models: [{ ...own, headers: { "x-route": "needed" } }] as never });
				pi.registerVirtualModel({ ...own, provider: "auto", contextWindow: 1_000_000, route: () => ({ model: runtime.getModel("native", "own")! }) } as never);
				pi.registerTool({ name: "work", label: "Work", description: "Work", parameters: Type.Object({}), execute: async () => {
					await input.work?.(child);
					return { content: [{ type: "text", text: "worked ".repeat(40) }], details: undefined };
				} });
			},
			...input.earlier?.(child) ?? [],
			createHerdrSubagents({ mode: "backend", root, client, agentDir: root, env: { HERDR_PANE_ID: "child" }, listMachines: async () => [] }),
			...input.extensions?.(child) ?? [],
		],
	});
	await loader.reload();
	const { session, extensionsResult } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime: runtime, settingsManager,
		sessionManager: SessionManager.open(record.sessionFile), resourceLoader: loader });
	child.session = session;
	t.after(async () => { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); });
	assert.deepEqual(extensionsResult.errors, []);
	await runtime.setRuntimeApiKey("anthropic", "local-test-only");
	// The extension's models exist only once the session has loaded it.
	await selectModel(child, input.kind);
	await session.bindExtensions({ mode: "json", onError: (error) => { child.errors.push(error.error); } });
	return { child, ref };
}

export async function selectModel(child: PaneChild, kind: Kind): Promise<void> {
	await child.session.setModel(child.runtime.getModel(MODELS[kind][0], MODELS[kind][1])!);
}

function respond(reply: Reply, model: string): Response {
	if ("status" in reply) return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "refused" } }), { status: reply.status, headers: { "content-type": "application/json" } });
	const usage = { input_tokens: reply.tokens ?? 1_000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
	const block = "tool" in reply ? [{ type: "tool_use", id: `call_${Math.random().toString(36).slice(2)}`, name: reply.tool, input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(reply.args ?? {}) }]
		: [{ type: "text", text: "" }, { type: "text_delta", text: reply.text }];
	const events = [
		{ type: "message_start", message: { id: "msg", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } },
		{ type: "content_block_start", index: 0, content_block: block[0] },
		{ type: "content_block_delta", index: 0, delta: block[1] },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "tool" in reply ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
