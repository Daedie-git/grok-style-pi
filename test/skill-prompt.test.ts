import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { getModel } from "@earendil-works/pi-ai/compat";
import { createAgentSession, createReadToolDefinition, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createGrokSubagents } from "../integrations/subagents.ts";
import { createHarness, scripted, until } from "../packages/subagent-engine/test/fixtures/harness.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
function skill(dir: string, name: string, description: string, manual = false) {
	const path = join(dir, name);
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "SKILL.md"), `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\ndisable-model-invocation: ${manual}\n---\nBody of ${name}.`);
}

test("Pi renders compact skills across roots, with direct-only commands and per-run tool selection intact", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "skill-list-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const other = join(cwd, "other & skills");
	skill(other, "sample", `A & B <tag> "quoted" 'text'\nnext`);
	skill(other, "direct", "Manual only", true);
	const settingsManager = SettingsManager.inMemory({ packages: [root] });
	let late: string[] | undefined;
	const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noSkills: true,
		extensionFactories: [pi => {
			pi.registerTool({ ...createReadToolDefinition(cwd), name: "RunWorkflow", defaultActive: false });
			pi.registerTool({ ...createReadToolDefinition(cwd), name: "indirect", defaultActive: false, prepareLoadout: () => ({ hiddenDeclarations: ["read"] }) });
			pi.on("before_agent_start", () => { if (late) pi.setActiveTools(late); });
		}],
		additionalSkillPaths: [other, join(root, "packages/subagent-engine/skills")], noContextFiles: true, noThemes: true, noPromptTemplates: true });
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, modelsStorePath: join(cwd, "models"), refreshOnCreate: false });
	await modelRuntime.setRuntimeApiKey("anthropic", "local-test-only");
	const { session } = await createAgentSession({ cwd, agentDir: cwd, settingsManager, resourceLoader: loader, modelRuntime,
		sessionManager: SessionManager.inMemory(cwd), model: getModel("anthropic", "claude-sonnet-4-5") });
	t.after(() => session.dispose());
	const requests: string[] = [];
	let prompt = "";
	session.agent.streamFunction = scripted(({ messages }) => {
		requests.push(JSON.stringify(messages));
		prompt = session.systemPrompt;
		return { text: "done" };
	}, () => {}) as never;
	await session.bindExtensions({ mode: "json" });
	await session.prompt("/skill:direct");
	assert.match(requests[0]!, /Body of direct/);
	assert.doesNotMatch(prompt, /Manual only|available_skills|workflow-authoring/);
	assert.ok(prompt.includes(join(cwd, "other &amp; skills", "sample", "SKILL.md")));
	assert.ok(prompt.includes("A &amp; B &lt;tag&gt; &quot;quoted&quot; &apos;text&apos;&#10;next"));
	session.setActiveToolsByName(["bash", "RunWorkflow"]);
	await session.prompt("Workflow enabled");
	assert.match(prompt, /workflow-authoring/);
	session.setActiveToolsByName(["read", "ls"]);
	for (const tools of [["bash"], ["read", "indirect"], ["ls"]]) {
		late = tools;
		await session.prompt("change tools after skill discovery");
		assert.deepEqual(session.getActiveToolNames().sort(), [...tools].sort());
		assert.doesNotMatch(prompt, /Use (?:the )?(?:read|bash)(?: tool)? to load|workflow-authoring/);
		assert.match(prompt, /When file access is available/);
	}
	late = undefined;
	await session.prompt("still no reader");
	assert.doesNotMatch(prompt, /sample\/SKILL.md|<skills>/);
	session.setActiveToolsByName(["read"]);
	await session.prompt("restored");
	assert.match(prompt, /sample\/SKILL.md/);
	const runner = session.extensionRunner;
	const skills = loader.getSkills().skills.filter(skill => skill.name !== "sample");
	const options = { cwd, skills, selectedTools: ["read"] };
	const result = runner.emitBeforeAgentStart.length === 2
		? await Reflect.apply(runner.emitBeforeAgentStart, runner, [{ messageType: "user", prompt: "task" }, options])
		: await runner.emitBeforeAgentStart("task", undefined, options);
	assert.deepEqual(result.systemPromptOptions.skills, [], "no default listing when only manual and unavailable skills remain");
	assert.equal(result.systemPromptOptions.sections.skills, undefined);
});

function skillPatches(messages: unknown[]) {
	return messages.flatMap(message => {
		const { role, sections } = message as { role: string; sections?: Record<string, string | null> };
		return role === "system" && sections && Object.hasOwn(sections, "skills") ? [sections.skills] : [];
	});
}

test("a Herdr-style active-tool filter before the combined skill hook suppresses discovery without rewriting history", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "skill-filter-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	skill(cwd, "sample", "Project guidance");
	const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, modelsStorePath: join(cwd, "models"), refreshOnCreate: false });
	await modelRuntime.setRuntimeApiKey("anthropic", "local-test-only");
	const settingsManager = SettingsManager.inMemory();
	let narrow = false;
	const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noSkills: true, additionalSkillPaths: [join(cwd, "sample")],
		noExtensions: true, noContextFiles: true, noThemes: true, noPromptTemplates: true, extensionFactories: [pi => {
			pi.on("before_agent_start", () => { if (narrow) pi.setActiveTools(["ls"]); });
		}, createGrokSubagents({ env: {}, engine: { env: {}, agentDir: cwd, homeDir: cwd, modelRuntime: async () => modelRuntime } })] });
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, settingsManager, resourceLoader: loader, modelRuntime,
		sessionManager: SessionManager.inMemory(cwd), model: getModel("anthropic", "claude-sonnet-4-5") });
	t.after(async () => { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); });
	const history: (string | null)[][] = [];
	session.agent.streamFunction = scripted(({ messages }) => {
		history.push(skillPatches(messages));
		return { text: "done" };
	}, () => {}) as never;
	await session.bindExtensions({ mode: "json" });
	await session.prompt("reader available");
	narrow = true;
	await session.prompt("restricted");
	narrow = false;
	session.setActiveToolsByName(["read"]);
	await session.prompt("restored");
	const initial = history[0]![0]!;
	assert.match(initial, /Project guidance/);
	assert.deepEqual(history, [[initial], [initial, null], [initial, null, initial]]);
});

test("a built-in reviewer keeps named triggers across SendMessage without changing another reviewer's listing", async t => {
	const requests = new Map<string, unknown[][]>();
	const harness = await createHarness({
		parent: ({ index }) => {
			if (index < 2) return { tools: [{ name: "Agent", args: { name: `reviewer-${index}`, description: "Check", subagent_type: "review",
				prompt: index ? "Inspect the code" : "Use named-skill", run_in_background: false } }] };
			if (index === 2) return { tools: [{ name: "SendMessage", args: { to: "reviewer-0", message: "Check again" } }] };
			return { text: "done" };
		},
		child: id => ({ messages }) => {
			const seen = requests.get(id) ?? [];
			seen.push(messages);
			requests.set(id, seen);
			return { text: "checked" };
		},
	});
	t.after(() => harness.close());
	const dir = join(harness.root, "agent/skills");
	skill(dir, "named-skill", "Explicit review trigger");
	skill(dir, "named", "Partial name trigger");
	await harness.parent.prompt("launch");
	const [first, second] = [...requests.values()];
	await until(() => first.length === 2);
	assert.equal(requests.size, 2);
	const initial = skillPatches(first[0]);
	assert.match(initial[0]!, /Explicit review trigger/);
	assert.doesNotMatch(initial[0]!, /Partial name trigger/);
	assert.doesNotMatch(skillPatches(second[0])[0]!, /Explicit review trigger/);
	assert.match(JSON.stringify(first[1]), /Check again/);
	assert.deepEqual(skillPatches(first[1]), initial, "no new skill patch on resume");
});

test("only built-in specialists abbreviate unrelated user skills; project, named and review triggers survive", async t => {
	const types = ["general-purpose", "explore", "plan", "researcher", "review", "fork"];
	let parentPrompt = "";
	const prompts: string[] = [];
	const harness = await createHarness({
		agentFiles: { "adversarial-review.md": "---\nname: adversarial-review\ndescription: Custom override\ntools: read, bash\nextensions: false\n---\nInspect the request." },
		parent: ({ index }) => {
			if (index >= types.length) return { text: "done" };
			if (types[index] === "fork") parentPrompt = harness.parent.systemPrompt;
			return { tools: [{ name: "Agent", args: { description: "Check", prompt: "Use named-skill", subagent_type: types[index], run_in_background: false } }] };
		},
		child: (_, session) => () => { prompts.push(session.systemPrompt); return { text: "done" }; },
	});
	t.after(() => harness.close());
	const home = process.env.HOME;
	process.env.HOME = harness.root;
	t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
	mkdirSync(join(harness.root, ".git"));
	const dir = join(harness.root, "agent/skills");
	skill(dir, "unrelated", "Optional personal service");
	skill(dir, "manual-only", "Never advertise", true);
	skill(dir, "named-skill", "Explicit trigger");
	skill(dir, "review-method", "Review trigger");
	skill(join(harness.root, ".pi/skills"), "workflow-authoring", "Project trigger");
	await harness.parent.prompt("launch");
	assert.equal(prompts.length, types.length);
	const fork = prompts.pop()!;
	assert.equal(fork, parentPrompt);
	for (const [index, prompt] of prompts.entries()) {
		assert.doesNotMatch(prompt, /manual-only|Never advertise/);
		assert.ok(prompt.includes(join(dir, "unrelated/SKILL.md")));
		assert.equal(prompt.includes("Optional personal service"), index === 0 || index === 4, types[index]);
		for (const trigger of ["Explicit trigger", "Review trigger", "Project trigger"]) assert.ok(prompt.includes(trigger), `${types[index]}: ${trigger}`);
	}
});
