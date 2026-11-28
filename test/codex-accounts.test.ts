import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { createEventBus, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { accountPool, cloneProvider, VIRTUAL_SEARCH_FAILED, type VirtualSearchFailure } from "../packages/codex-accounts/codex-accounts.ts";

const ACCOUNTS = ["openai-codex", "openai-codex-2"];
const physical = (provider: string) => ({
	id: "gpt-test", name: "GPT Test", api: "openai-codex-responses", provider,
	baseUrl: "https://chatgpt.com/backend-api", reasoning: true, input: ["text"],
	contextWindow: 500_000, maxTokens: 128_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

function setup(loggedIn = ACCOUNTS, options: { now?: () => number } = {}) {
	const stateDir = mkdtempSync(join(tmpdir(), "codex-accounts-"));
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const routes = new Map<string, any>();
	const events = createEventBus();
	const pi: any = {
		events,
		on: (name: string, handler: any) => handlers.set(name, handler),
		registerVirtualModel: (definition: any) => routes.set(definition.id, definition.route),
		unregisterVirtualModel: () => {},
		registerCommand: () => {},
	};
	const models = ACCOUNTS.map(physical);
	const virtual = { id: "gpt-test", provider: "codex-auto", api: "pi-virtual" };
	const ctx: any = {
		model: virtual,
		sessionManager: { getSessionId: () => "session" },
		modelRegistry: {
			getAll: () => models,
			find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
			hasConfiguredAuth: (model: { provider: string }) => loggedIn.includes(model.provider),
		},
	};
	accountPool(pi, { now: options.now, accounts: ACCOUNTS, sourceProvider: "openai-codex", virtualProvider: "codex-auto", stateDir });
	handlers.get("session_start")!({}, ctx);
	const route = () => routes.get("gpt-test")({ reason: "direct", model: { id: "gpt-test" } }, ctx).model.provider;
	const fail = (failure: Partial<VirtualSearchFailure>) => {
		let select: Parameters<NonNullable<VirtualSearchFailure["retryWith"]>>[0] | undefined;
		const event: VirtualSearchFailure = {
			model: { provider: "codex-auto", id: "gpt-test" },
			target: { provider: "openai-codex", id: "gpt-test", api: "openai-codex-responses" },
			retryWith: (selector) => { select = selector; },
			...failure,
		};
		events.emit(VIRTUAL_SEARCH_FAILED, event);
		return select?.(ctx.modelRegistry)?.provider;
	};
	const marks = () => readdirSync(stateDir).map((name) => name.split("~")[0]);
	const untils = () => readdirSync(stateDir).map((name) => Number(/~(\d+)\.json$/.exec(name)![1]));
	return { route, fail, marks, untils, cleanup: () => rmSync(stateDir, { recursive: true, force: true }) };
}

const quotaEvent = { type: "response.failed", response: { error: { code: "usage_limit_reached", resets_at: Math.floor(Date.now() / 1000) + 3600 } } };

test("a search limit marks the account and retries on the other account", (t) => {
	const pool = setup();
	t.after(pool.cleanup);
	assert.equal(pool.route(), "openai-codex");
	assert.equal(pool.fail({ errorMessage: "Codex response failed", errorEvent: quotaEvent }), "openai-codex-2");
	assert.deepEqual(pool.marks(), ["openai-codex"]);
	// The next normal search also avoids the spent account.
	assert.equal(pool.route(), "openai-codex-2");
});

test("a limit reported only in the error text also fails over", (t) => {
	const pool = setup();
	t.after(pool.cleanup);
	assert.equal(pool.fail({ errorMessage: "You have hit your ChatGPT usage limit. Try again in ~20 min." }), "openai-codex-2");
	assert.equal(pool.route(), "openai-codex-2");
});

test("a final search failure marks the account without changing later routing", (t) => {
	const pool = setup();
	t.after(pool.cleanup);
	assert.equal(pool.fail({ target: { provider: "openai-codex-2", id: "gpt-test", api: "openai-codex-responses" }, errorEvent: quotaEvent, retryWith: undefined }), undefined);
	assert.deepEqual(pool.marks(), ["openai-codex-2"]);
	assert.equal(pool.route(), "openai-codex");
});

test("other search failures neither mark nor retry", (t) => {
	const pool = setup();
	t.after(pool.cleanup);
	assert.equal(pool.fail({ errorMessage: "Request failed: socket hang up" }), undefined);
	assert.equal(pool.fail({ model: { provider: "other-virtual", id: "gpt-test" }, errorEvent: quotaEvent }), undefined);
	assert.equal(pool.fail({ target: { provider: "openai", id: "gpt-test", api: "openai-responses" }, errorEvent: quotaEvent }), undefined);
	assert.deepEqual(pool.marks(), []);
});

test("a limit with no other usable account marks without retrying", (t) => {
	const single = setup(["openai-codex"]);
	t.after(single.cleanup);
	assert.equal(single.fail({ errorEvent: quotaEvent }), undefined);
	assert.deepEqual(single.marks(), ["openai-codex"]);

	const both = setup();
	t.after(both.cleanup);
	assert.equal(both.fail({ errorEvent: quotaEvent }), "openai-codex-2");
	assert.equal(both.fail({ target: { provider: "openai-codex-2", id: "gpt-test", api: "openai-codex-responses" }, errorEvent: quotaEvent }), undefined);
	assert.deepEqual(both.marks().sort(), ACCOUNTS);
});

test("Pi's usage-limit text without a reset time is held as throttling", (t) => {
	// Pi rewrites Codex 429s with a parsed error object, rate_limit_exceeded included, to this text and
	// adds "Try again in ~N min" only when ChatGPT reports a reset. Without one it is likely throttling.
	const at = 1_000_000;
	const pool = setup(ACCOUNTS, { now: () => at });
	t.after(pool.cleanup);
	assert.equal(pool.fail({ errorMessage: "You have hit your ChatGPT usage limit." }), "openai-codex-2");
	assert.deepEqual(pool.untils(), [at + 2 * 60_000]);
});

/** A ChatGPT account id token, as Pi's Codex provider decodes it. */
const token = (account: string) =>
	`h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64")}.s`;

// Opt-in: needs a pi-web-search checkout with the web_search:virtual_failed patch.
const webSearchDir = process.env.PI_WEB_SEARCH_DIR;

test("web_search on codex-auto fails over through pi-web-search and Pi's Codex provider", {
	skip: !webSearchDir && "set PI_WEB_SEARCH_DIR to a patched pi-web-search checkout",
}, async (t) => {
	const { default: registerWebSearch } = await import(join(webSearchDir!, "src/index.ts"));
	const virtualSearch = await import(join(webSearchDir!, "src/providers/virtual.ts"));
	assert.equal(virtualSearch.VIRTUAL_SEARCH_FAILED, VIRTUAL_SEARCH_FAILED, "pi-web-search lacks the web_search:virtual_failed patch");

	// A fake Codex endpoint: account 1 is out of quota, account 2 answers.
	const requests: string[] = [];
	let useHttpLimit = false;
	const server = createServer((req, res) => {
		const account = String(req.headers["chatgpt-account-id"]);
		requests.push(account);
		if (account === "acct-1" && useHttpLimit) {
			// Neither the status text nor the body identifies a limit to the account pool.
			res.writeHead(429, "Limited").end();
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		const send = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`);
		if (account === "acct-1") {
			send({ type: "response.failed", response: { error: { code: "usage_limit_reached", message: "The usage limit has been reached", resets_at: Math.floor(Date.now() / 1000) + 3600 } } });
		} else {
			send({ type: "response.output_text.delta", delta: "Answer from account 2" });
			send({ type: "response.completed", response: { id: "resp", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
		}
		res.end();
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const root = mkdtempSync(join(tmpdir(), "codex-accounts-search-"));
	const previousConfig = process.env.PI_WEB_SEARCH_CONFIG;
	process.env.PI_WEB_SEARCH_CONFIG = join(root, "web-search.json");
	t.after(() => {
		if (previousConfig === undefined) delete process.env.PI_WEB_SEARCH_CONFIG;
		else process.env.PI_WEB_SEARCH_CONFIG = previousConfig;
		server.close();
		rmSync(root, { recursive: true, force: true });
	});
	const { port } = server.address() as { port: number };
	writeFileSync(join(root, "models.json"), JSON.stringify({ providers: { "openai-codex": { baseUrl: `http://127.0.0.1:${port}` } } }));

	// Pi's real model runtime, event bus and Codex provider; account 2 is registered as codex-accounts does.
	// Codex accepts only ChatGPT logins, so store each account as a non-expiring OAuth credential.
	const login = (account: string) => ({ type: "oauth", access: token(account), refresh: "unused", expires: Date.now() + 3_600_000, accountId: account });
	writeFileSync(join(root, "auth.json"), JSON.stringify({ "openai-codex": login("acct-1"), "openai-codex-2": login("acct-2") }));
	const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: join(root, "models.json"), modelsStorePath: join(root, "models"), refreshOnCreate: false });
	const registry = new ModelRegistry(runtime);
	const codex = builtinProviders().find((p) => p.id === "openai-codex")!;
	// As the extension does: account 2 mirrors a snapshot of account 1's catalog.
	const catalog = registry.getAll().filter((m) => m.provider === "openai-codex");
	registry.registerProvider(cloneProvider(codex, "openai-codex-2", "OpenAI Codex (account 2)", () => catalog));
	await registry.refresh({ allowNetwork: false });
	const ctx: any = { modelRegistry: registry, sessionManager: { getSessionId: () => "session" } };
	const events = createEventBus();
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi: any = {
		events,
		on: (name: string, handler: any) => handlers.set(name, handler),
		// As Pi's extension loader does: the runtime routes without a context, so the loader supplies one.
		registerVirtualModel: (definition: any) => registry.registerVirtualModel({ ...definition, route: (request: any) => definition.route(request, ctx) }),
		unregisterVirtualModel: (provider: string, id: string) => registry.unregisterVirtualModel(provider, id),
		registerCommand: () => {},
	};
	const stateDir = join(root, "state");
	const now = Date.now();
	accountPool(pi, { now: () => now, accounts: ACCOUNTS, sourceProvider: "openai-codex", virtualProvider: "codex-auto", stateDir });
	let executeSearch: any;
	registerWebSearch({
		events,
		on() {},
		registerTool(tool: { name: string; execute: unknown }) {
			if (tool.name === "web_search") executeSearch = tool.execute;
		},
	});
	// Pi can reuse the extension factory for a child runtime with its own bus.
	const childEvents = createEventBus();
	let childFailures = 0;
	childEvents.on(VIRTUAL_SEARCH_FAILED, () => { childFailures++; });
	registerWebSearch({ events: childEvents, on() {}, registerTool() {} });
	handlers.get("session_start")!({}, ctx);
	const source = registry.getAll().find((m) => m.provider === "openai-codex")!;
	assert.equal(source.baseUrl, `http://127.0.0.1:${port}`);
	ctx.model = registry.find("codex-auto", source.id);
	assert.ok(ctx.model, "codex-auto model is registered");

	assert.equal(typeof executeSearch, "function");
	const search = () => executeSearch("call", { query: "query" }, new AbortController().signal, undefined, ctx);
	let canSelectRetry = false;
	const concurrentMark = events.on(VIRTUAL_SEARCH_FAILED, (event) => {
		canSelectRetry = typeof (event as VirtualSearchFailure).retryWith === "function";
		// Another Pi process cools account 2 after the pool's listener but before search selects the retry.
		writeFileSync(join(stateDir, `openai-codex-2~${Date.now() + 7_200_000}.json`), "{}\n");
	});
	assert.equal((await search()).details.error, true);
	assert.ok(canSelectRetry, "pi-web-search lacks request-scoped retries");
	assert.deepEqual(requests, ["acct-1"], "do not send a retry when both accounts are on cooldown");
	assert.deepEqual(readdirSync(stateDir).map((name) => name.split("~")[0]).sort(), ACCOUNTS);
	concurrentMark();
	rmSync(stateDir, { recursive: true });
	requests.length = 0;

	const result = await search();
	assert.equal(result.details.error, undefined, result.content[0].text);
	assert.match(result.content[0].text, /Answer from account 2/);
	assert.deepEqual(requests, ["acct-1", "acct-2"]);
	assert.deepEqual(readdirSync(stateDir).map((name) => name.split("~")[0]), ["openai-codex"]);
	requests.length = 0;
	await search();
	assert.deepEqual(requests, ["acct-2"]);

	useHttpLimit = true;
	rmSync(stateDir, { recursive: true });
	requests.length = 0;
	assert.equal((await search()).details.error, undefined);
	assert.deepEqual(requests, ["acct-1", "acct-2"]);
	assert.deepEqual(readdirSync(stateDir), [`openai-codex~${now + 120_000}.json`]);
	assert.equal(childFailures, 0, "the parent tool never emits on the child bus");
});
