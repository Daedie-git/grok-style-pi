import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

// Exercise the real prompt, listing, provider encoder and compaction hooks together.
// A synthetic emitBeforeProviderRequest cannot detect Pi folding tool changes into item zero.
for (const reverse of [false, true]) test(`Codex wire prefixes across mode changes and two checkpoints (compaction ${reverse ? "first" : "last"})`, async t => {
	const root = mkdtempSync(join(tmpdir(), "codex-wire-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const authPath = join(root, "auth.json");
	const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } })).toString("base64url");
	writeFileSync(authPath, JSON.stringify({ "openai-codex": { type: "oauth", access: `test.${claims}.test`, refresh: "unused", expires: Date.now() + 48 * 3600000, accountId: "test" } }));
	const runtime = await ModelRuntime.create({ authPath, modelsPath: null, modelsStorePath: join(root, "models"), refreshOnCreate: false });
	const registry = new ModelRegistry(runtime);
	const astra = registry.find("openai-codex", "gpt-6.3-astra");
	const base = astra ?? registry.getAll().find(m => m.provider === "openai-codex")!;
	const model = { ...base, id: "gpt-6.3-astra", baseUrl: "http://127.0.0.1:1/backend-api", compat: { ...base.compat, supportsMidConvoSystemMessages: true, supportsMidConvoEffort: true } };
	const settings = SettingsManager.inMemory({ transport: "sse", retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } });
	const paths = ["../integrations/subagents.ts", "../packages/codex-compaction/index.ts"].map(path => fileURLToPath(new URL(path, import.meta.url)));
	const recall = { role: "developer", content: "Ephemeral memory fixture" };
	const loader = new DefaultResourceLoader({
		cwd: root, agentDir: root, settingsManager: settings, noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
		additionalExtensionPaths: reverse ? paths.reverse() : paths,
		extensionFactories: [pi => {
			pi.events.on("codex-compaction:recall", query => query.accept(recall.content));
			pi.on("before_provider_request", ({ payload }) => ({ ...payload, input: [recall, ...payload.input] }));
		}],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const requests = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		assert.match(String(url), /\/responses$/);
		const body = JSON.parse(typeof init.body === "string" ? init.body : zstdDecompressSync(init.body).toString());
		requests.push(body);
		const id = requests.length;
		const compact = body.input.at(-1)?.type === "compaction_trigger";
		const item = compact ? { type: "compaction", encrypted_content: `opaque-${id}` } : {
			id: `msg_${id}`, type: "message", role: "assistant", content: [{ type: "output_text", text: "OK", annotations: [] }], status: "completed",
		};
		const response = { id: `resp_${id}`, model: model.id, status: "completed", output: [item], usage: { input_tokens: 1000, output_tokens: 2, total_tokens: 1002 } };
		const events = compact ? [] : [
			{ type: "response.created", response: { ...response, output: [] } },
			{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
			{ type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
			{ type: "response.output_text.delta", delta: "OK", content_index: 0, output_index: 0 },
		];
		events.push({ type: "response.output_item.done", item, output_index: 0 }, { type: "response.completed", response });
		return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
	});
	const manager = SessionManager.inMemory(root);
	const { session } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime: runtime, model, thinkingLevel: "high", settingsManager: settings, sessionManager: manager, resourceLoader: loader });
	t.after(async () => {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	});
	await session.bindExtensions({ mode: "json", onError: e => assert.fail(e.error) });
	async function step(name: string) {
		const before = requests.length;
		const previous = requests.at(-1);
		if (name === "compact") await session.compact();
		else await session.prompt(name);
		assert.equal(requests.length, before + 1, name);
		const current = requests.at(-1);
		assert.deepEqual(current.input[0], recall);
		assert.doesNotMatch(JSON.stringify(current.input), /native compaction history/);
		if (previous && previous.input.at(-1).type !== "compaction_trigger") {
			assert.equal(current.reasoning.effort, previous.reasoning.effort, name);
			assert.deepEqual(current.input.slice(0, previous.input.length), previous.input, name);
		}
	}
	if (!reverse) await step("normal");
	await session.prompt("/codex-mode persistent");
	await step("enter");
	await step("continue");
	assert.match(JSON.stringify(requests.at(-1).input), /<persistent_mode>/);
	const sampled = requests.at(-1).input.length;
	const later = Date.now() + 13 * 3600000;
	const time = t.mock.method(Date, "now", () => later);
	await step("compact");
	time.mock.restore();
	assert.doesNotMatch(JSON.stringify(requests.at(-1).input.slice(sampled)), /current_time_reminder|task deadline/i);
	await step("resume");
	await session.prompt("/codex-mode off");
	await step("ordinary");
	assert.match(JSON.stringify(requests.at(-1).input), /no longer apply/);
	await step("compact");
	assert.doesNotMatch(JSON.stringify(manager.getBranch()), /Ephemeral memory fixture|<persistent_mode>/);
});
