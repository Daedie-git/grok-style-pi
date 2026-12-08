import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Model } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

test("Pi manual compaction records failures without storing raw provider response bodies", async t => {
	const root = mkdtempSync(join(tmpdir(), "codex-compaction-issues-"));
	const stateEnv = process.platform === "win32" ? "LOCALAPPDATA" : "XDG_STATE_HOME";
	const previous = process.env[stateEnv];
	process.env[stateEnv] = root;
	t.after(() => {
		if (previous === undefined) delete process.env[stateEnv]; else process.env[stateEnv] = previous;
		rmSync(root, { force: true, recursive: true });
	});
	const agentDir = join(root, "agent");
	const settings = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 10 } });
	const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "models"), refreshOnCreate: false });
	const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } })).toString("base64url");
	t.mock.method(runtime, "getAuth", async () => ({ auth: { apiKey: `test.${claims}.test`, headers: {} } }));
	const loader = new DefaultResourceLoader({
		cwd: root, agentDir, settingsManager: settings, noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
		additionalExtensionPaths: [fileURLToPath(new URL("../index.ts", import.meta.url))],
	});
	await loader.reload();
	const manager = SessionManager.inMemory(root);
	for (let index = 0; index < 3; index++) manager.appendMessage({ role: "user", content: "Question. ".repeat(50), timestamp: Date.now() });
	const model: Model<"openai-codex-responses"> = {
		id: "gpt-test", name: "GPT Test", api: "openai-codex-responses", provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api", reasoning: true, input: ["text"],
		contextWindow: 500_000, maxTokens: 128_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const { session } = await createAgentSession({ cwd: root, agentDir, modelRuntime: runtime, model, settingsManager: settings, sessionManager: manager, resourceLoader: loader });
	t.after(() => session.dispose());
	await session.bindExtensions({ mode: "json" });
	const responses = [
		new Response("full private provider response", { status: 400 }),
		new Response(`data: ${JSON.stringify({ type: "error", message: "password=short-value\nprivate provider trace" })}\n\n`),
	];
	const fetch = t.mock.method(globalThis, "fetch", async () => responses.shift()!);
	await assert.rejects(session.compact(), /Compaction cancelled/);
	await assert.rejects(session.compact(), /Compaction cancelled/);
	assert.equal(manager.getEntries().some(entry => entry.type === "compaction"), false);
	const path = join(root, "agent-issues");
	const text = readFileSync(join(path, readdirSync(path)[0]), "utf8");
	const issues = text.trim().split("\n").map(line => JSON.parse(line));
	assert.equal(fetch.mock.callCount(), 2, issues.map(issue => issue.details).join("\n"));
	assert.equal(issues.length, 2);
	for (const issue of issues) {
		assert.equal(issue.category, "tool-failure");
		assert.equal(issue.source, "codex-compaction");
		assert.equal(issue.session, manager.getSessionId());
	}
	assert.match(issues[0].details, /failed \(400\)$/);
	assert.equal(issues[1].details, "password=[redacted]");
	assert.doesNotMatch(text, /full private provider response|short-value|private provider trace/);
});
