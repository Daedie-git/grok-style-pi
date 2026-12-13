import assert from "node:assert/strict";
import test from "node:test";
import { codexWeeklyRemaining } from "../src/extension/subscription.ts";
import { createGrokStyleExtension } from "../src/extension.ts";
import { BUILTIN_TOOL_NAMES } from "../src/tools/renderer.ts";

test("Codex footer shows weekly quota remaining and respects reset expiry", () => {
	const quota = [{ label: "5h", usedPercent: 23.4, resetsAt: 2000000000 }, { label: "7d", usedPercent: 12, resetsAt: 2000600000 }];
	assert.equal(codexWeeklyRemaining(quota, 0), 88);
	assert.equal(codexWeeklyRemaining(quota, 2000000000001), 88);
	assert.equal(codexWeeklyRemaining(quota, 2000600000001), undefined);
	assert.equal(codexWeeklyRemaining([{ label: "7d", usedPercent: 0 }]), 100);
	assert.equal(codexWeeklyRemaining([{ label: "7d", usedPercent: 105 }]), 0);
	assert.equal(codexWeeklyRemaining([]), undefined);
	assert.equal(codexWeeklyRemaining([{ label: "1d", usedPercent: 0 }]), undefined);
});

test("footer shows an unknown quota without a login and clears it on a non-Codex model", () => {
	const handlers: Record<string, Function> = {};
	let footer: { render(width: number): string[] };
	const ctx = { cwd: "/tmp/project", hasUI: true, model: { name: "Codex", provider: "openai-codex" }, ui: {
		setFooter(factory: Function) { footer = factory({}, { fg: (_: string, s: string) => s }); },
	} };
	createGrokStyleExtension({
		on(event, handler) { handlers[event] = handler; }, registerTool() {}, getThinkingLevel: () => "high",
	}, {
		CustomEditor: class { render() { return []; } },
		tools: Object.fromEntries(BUILTIN_TOOL_NAMES.map((name) => [name, () => ({ name, description: name, parameters: {}, execute() {} })])) as any,
	});
	handlers.session_start({}, ctx);
	assert.match(footer!.render(160)[0], /Context \?\/\? used/);
	assert.match(footer!.render(160)[0], /Codex 1 \(weekly \?% left\)/);
	assert.doesNotMatch(footer!.render(160)[0], /Codex 2/);
	ctx.model.provider = "anthropic";
	handlers.model_select({}, ctx);
	assert.doesNotMatch(footer!.render(160)[0], /weekly/);
	assert.match(footer!.render(160)[0], /Context \?\/\? used/);
});

const token = `test.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } })).toString("base64url")}.signature`;
const usage = { rate_limit: { primary_window: { used_percent: 54, limit_window_seconds: 604800, reset_at: 2000600000 } } };
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("usage endpoint supports a weekly primary window and sends only scoped authentication", async () => {
	const { fetchCodexUsage, parseCodexUsage } = await import("../src/extension/subscription.ts");
	const windows = await fetchCodexUsage(token, new AbortController().signal, (async (url, options) => {
		assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
		assert.equal(new Headers(options?.headers).get("Authorization"), `Bearer ${token}`);
		assert.equal(new Headers(options?.headers).get("ChatGPT-Account-Id"), "test-account");
		assert.equal(options?.redirect, "error");
		return Response.json(usage);
	}) as typeof fetch);
	assert.equal(codexWeeklyRemaining(windows, 0), 46);
	assert.deepEqual(parseCodexUsage({ rate_limit: { primary_window: { used_percent: "54", limit_window_seconds: 604800 } } }), []);
	await assert.rejects(fetchCodexUsage("not-oauth", new AbortController().signal, async () => { throw new Error("should not fetch"); }), /login required/);
});

test("memory admission requires an allowed account and every reported limit window", async () => {
	const { fetchMemoryQuota } = await import("../src/extension/subscription.ts");
	const window = { ...usage.rate_limit.primary_window, reset_at: Date.now() / 1000 + 300 };
	const check = (patch: Record<string, unknown>) => fetchMemoryQuota(token, new AbortController().signal,
		async () => Response.json({ rate_limit: { allowed: true, limit_reached: false, primary_window: window, ...patch } }));
	await assert.rejects(fetchMemoryQuota(token, new AbortController().signal, async () => Response.json({
		rate_limit_reached_type: { type: "usage_limit_reached" }, rate_limit: { allowed: true, limit_reached: false, primary_window: window },
	})), /exhausted/);
	assert.equal((await check({ secondary_window: null })).length, 1);
	assert.deepEqual((await check({ secondary_window: { ...window, used_percent: 97 } })).map(w => w.usedPercent), [54, 97]);
	for (const patch of [{ allowed: false }, { limit_reached: true }, { primary_window: null }, { secondary_window: {} },
		{ primary_window: { ...window, reset_at: 1 } }, { secondary_window: { ...window, reset_at: null } }]) {
		await assert.rejects(check(patch), /Codex/);
	}
});

test("quota polling does not overlap, discards disposed responses and sanitizes failures", async (t) => {
	const { startCodexUsagePolling } = await import("../src/extension/subscription.ts");
	let calls = 0, updates = 0;
	let finish: (response: Response) => void;
	let signal: AbortSignal;
	const polling = startCodexUsagePolling(async () => token, () => { updates++; }, (async (_url, options) => {
		calls++; signal = options!.signal!;
		return new Promise<Response>((resolve) => { finish = resolve; });
	}) as typeof fetch);
	t.after(() => polling.dispose());
	await flush();
	await polling.refresh();
	assert.equal(calls, 1);
	polling.dispose();
	assert.equal(signal!.aborted, true);
	finish!(Response.json(usage));
	await flush();
	assert.equal(updates, 0);
	let error: string | undefined;
	const failed = startCodexUsagePolling(async () => token, (_windows, reason) => { error = reason; }, async () => { throw new Error(`secret ${token}`); });
	t.after(() => failed.dispose());
	await flush();
	assert.equal(error, "unavailable");
});

test("a transient response keeps unexpired quota only for unchanged credentials", async (t) => {
	const { startCodexUsagePolling } = await import("../src/extension/subscription.ts");
	const clock = t.mock.method(Date, "now", () => (usage.rate_limit.primary_window.reset_at - 60) * 1000);
	let credential = token;
	let status = 200;
	const remaining: (number | undefined)[] = [];
	const poll = startCodexUsagePolling(async () => credential, (windows) => {
		remaining.push(codexWeeklyRemaining(windows ?? []));
	}, async () => status === 200 ? Response.json(usage) : new Response(null, { status }));
	t.after(() => poll.dispose());
	await flush();
	status = 503;
	await poll.refresh();
	clock.mock.mockImplementation(() => usage.rate_limit.primary_window.reset_at * 1000);
	await poll.refresh();
	clock.mock.mockImplementation(() => 0);
	status = 200;
	await poll.refresh();
	credential = token.replace(/signature$/, "next-login");
	status = 503;
	await poll.refresh();
	status = 200;
	await poll.refresh();
	status = 401;
	await poll.refresh();
	assert.deepEqual(remaining, [46, 46, undefined, 46, undefined, 46, undefined]);
});

test("virtual Codex footer polls the two account logins separately and stops on model switch", async (t) => {
	const handlers: Record<string, Function> = {};
	let footer: { render(width: number): string[] };
	const tokens = new Map(["openai-codex", "openai-codex-2"].map((id, index) => [id, `test.${Buffer.from(JSON.stringify({
		email: `${id}@example.com`, "https://api.openai.com/auth": { chatgpt_account_id: `account-${index}` },
	})).toString("base64url")}.signature`]));
	const calls: string[] = [];
	let rejectSecond = false;
	t.mock.method(globalThis, "fetch", async (_: string, options: RequestInit) => {
		const request = new Headers(options.headers);
		const id = request.get("ChatGPT-Account-Id") === "account-0" ? "openai-codex" : "openai-codex-2";
		assert.equal(request.get("Authorization"), `Bearer ${tokens.get(id)}`);
		calls.push(id);
		if (rejectSecond && id === "openai-codex-2") return new Response(null, { status: 401 });
		return Response.json({ rate_limit: { primary_window: { ...usage.rate_limit.primary_window,
			used_percent: id === "openai-codex" ? 54 : 10 } } });
	});
	const ctx = { cwd: "/tmp/project", hasUI: true, mode: "tui", model: { name: "Codex", provider: "codex-auto" },
		modelRegistry: { getApiKeyForProvider: async (id: string) => tokens.get(id) }, ui: {
			setFooter(factory: Function) { footer = factory({ requestRender() {} }, { fg: (_: string, s: string) => s }); },
		} };
	createGrokStyleExtension({ on(name, handler) { handlers[name] = handler; }, registerTool() {} }, {
		CustomEditor: class { render() { return []; } },
		tools: Object.fromEntries(BUILTIN_TOOL_NAMES.map((name) => [name, () => ({ name, description: name, parameters: {}, execute() {} })])) as any,
	});
	t.after(() => handlers.session_shutdown());
	handlers.session_start({}, ctx);
	await flush();
	assert.deepEqual(calls, ["openai-codex", "openai-codex-2"]);
	const row = footer!.render(160)[0];
	assert.match(row, /openai-codex@example.com \(weekly 46% left\) │ openai-codex-2@example.com \(weekly 90% left\)/);
	// Response events don't identify their request's account; only scoped polls affect quota.
	assert.equal(handlers.after_provider_response, undefined);
	rejectSecond = true;
	ctx.model.provider = "openai-codex-2";
	handlers.model_select({}, ctx);
	await flush();
	assert.match(footer!.render(160)[0], /openai-codex@example.com \(weekly 46% left\) │ openai-codex-2@example.com \(login required\)/);
	ctx.model.provider = "anthropic";
	handlers.model_select({}, ctx);
	await flush();
	assert.equal(calls.length, 4);
	assert.doesNotMatch(footer!.render(160)[0], /weekly/);
});
