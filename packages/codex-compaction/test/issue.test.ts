import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Model } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

test("Pi manual compaction records only typed diagnostics for HTTP, SSE, and thrown failures", async t => {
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
