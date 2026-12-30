import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { HerdrBackendHandle, HerdrBackendMessage, HerdrBackendNotice, HerdrBackendRequest } from "herdr-runner/backend.ts";
import { HerdrBackendAdapter } from "../src/backends/herdr.ts";
import { createHarness, toolResultText, until, type Harness, type Script } from "./fixtures/harness.ts";
import { createSubagentEngine } from "../src/extension.ts";
import { ROOT_CALLER, type AgentDefaults } from "../src/engine.ts";
import { runWorkflowAgent } from "../src/workflow-host.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SubagentAdapter } from "../../../src/subagents/adapter.ts";

type Status = "running" | "blocked" | "completed" | "failed" | "stopped" | "needs-answer";
interface PaneRun { agentId: string; runId: string; status: Status; text: string; runtime: "pi" | "claude-code" }
interface Ack { noticeId: string; rootHasNotice: boolean }

/** Fake transport only. Engine, adapter, tool dispatch, outbox and parent session are real. */
class FakeHerdr implements HerdrBackendHandle {
	readonly spawns: HerdrBackendRequest[] = [];
	readonly reads: { agentId: string; runId?: string; wait?: boolean }[] = [];
	readonly steering: { agentId: string; message: string }[] = [];
	readonly resumes: { agentId: string; prompt: string; runId: string }[] = [];
	readonly cancellations: string[] = [];
	readonly acknowledgements: Ack[] = [];
	readonly agents = new Map<string, PaneRun>();
	readonly runs = new Map<string, PaneRun>();
	private readonly listeners = new Set<(notice: HerdrBackendNotice) => void>();
	foreground: "completed" | "blocked" = "completed";
	selectedModel?: string;
	readGate?: Promise<void>;
	spawnGate?: Promise<void>;
	autoCancel = true;
	completeBeforeSpawnReturns = false;
	warning?: string;
	resumeWarning?: string;
	blockedText = "Approve this action in the Herdr pane";
	child = false;
	rootHasNotice: () => boolean = () => false;
	private sequence = 0;

	async spawn(request: HerdrBackendRequest) {
		this.spawns.push(request);
		const agentId = `pane-${this.spawns.length}${request.machine ? `@${request.machine}` : ""}`;
		const run = this.begin(agentId, request.runtime ?? "pi");
		if (this.completeBeforeSpawnReturns) this.notice(agentId, "completed", "Early pane result");
		if (this.spawnGate) await this.spawnGate;
		return { agentId, runId: run.runId, text: "Herdr pane launched", warning: this.warning };
	}
	async read(agentId: string, options: { runId?: string; wait?: boolean; signal?: AbortSignal }) {
		this.reads.push({ agentId, runId: options.runId, wait: options.wait });
		const run = options.runId ? this.runs.get(options.runId)! : this.agents.get(agentId)!;
		if (options.wait && run.status === "running") {
			await this.readGate;
			run.status = this.foreground;
			run.text = this.foreground === "blocked" ? this.blockedText : "Pane report: inspected src/panes.ts";
		}
		return { warning: this.warning, selectedModel: this.selectedModel, thinking: "medium", status: run.status, phase: run.status, resultText: run.text, text: run.text, runId: run.runId };
	}
	async steer(agentId: string, message: string) {
		this.steering.push({ agentId, message });
		return { ok: true, message: "Queued by Herdr" };
	}
	async resume(agentId: string, prompt: string) {
		const run = this.begin(agentId, this.agents.get(agentId)!.runtime);
		this.resumes.push({ agentId, prompt, runId: run.runId });
		return { runId: run.runId, text: "Herdr pane resumed" , warning: this.resumeWarning };
	}
	async cancel(agentId: string) {
		this.cancellations.push(agentId);
		if (this.autoCancel) queueMicrotask(() => this.notice(agentId, "stopped", "Cancelled pane task"));
		return { acknowledged: false, message: "Cancellation requested" };
	}
	capabilities(agentId: string) {
		const pi = this.agents.get(agentId)?.runtime === "pi";
		return { liveDelivery: pi, maxTurns: pi, fork: false as const, sharedTasks: pi && !agentId.includes("@") };
	}
	onNotice(listener: (notice: HerdrBackendNotice) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
	paneChild() { return this.child; }
	readonly parentMessages: string[][] = [];
	parentRefuses?: string;
	async messageParent(id: string, text: string) {
		if (!this.child) return undefined;
		if (this.parentRefuses) return { ok: false, message: this.parentRefuses };
		this.parentMessages.push([id, text]);
		return { ok: true, message: "Stored for your parent." };
	}
	private messageListener?: (message: HerdrBackendMessage) => boolean;
	onMessage(listener: (message: HerdrBackendMessage) => boolean) { this.messageListener = listener; return () => { this.messageListener = undefined; }; }
	/** Whether the engine stored it. */
	message(agentId: string, messageId: string, text: string) { return this.messageListener?.({ messageId, agentId, runId: this.agents.get(agentId)!.runId, text }) ?? false; }
	async acknowledge(noticeId: string) { this.acknowledgements.push({ noticeId, rootHasNotice: this.rootHasNotice() }); }
	notice(agentId: string, status: "completed" | "failed" | "stopped" | "needs-answer" = "completed", text = "Pane notice: found src/panes.ts") {
		const run = this.agents.get(agentId)!;
		run.status = status;
		run.text = text;
		const notice = { noticeId: `notice-${run.runId}`, agentId, runId: run.runId, phase: status, content: status === "needs-answer" ? text : `Background agent ${status}: pane assignment\n\n${text}` };
		for (const listener of this.listeners) listener(notice);
		return notice;
	}
	private begin(agentId: string, runtime: PaneRun["runtime"]): PaneRun {
		const run: PaneRun = { agentId, runId: `herdr-run-${++this.sequence}`, status: "running", text: "Pane is running", runtime };
		this.agents.set(agentId, run);
		this.runs.set(run.runId, run);
		return run;
	}
}

function rootNotices(harness: Harness) {
	return harness.parent.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "subagent-notification");
}
function firstProxy(harness: Harness) {
	const proxy = [...harness.engine.control.conversations.values()][0];
	assert(proxy, "Agent must create an engine proxy");
	return proxy;
}
async function setup(t: TestContext, parent: Script, options: { attach?: boolean; env?: Record<string, string>; paneDefault?: boolean; paneChild?: boolean; agentFiles?: Record<string, string>; agentDefaults?: AgentDefaults; claudeModels?: string[]; install?: Parameters<typeof createHarness>[0]["install"] } = {}) {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const harness = await createHarness({ parent, install: options.install, panes: true, paneDefault: options.paneDefault, agentFiles: options.agentFiles, env: options.env, agentDefaults: options.agentDefaults, claudeModels: options.claudeModels, child: () => () => ({ text: "Unexpected in-process child" }) });
	const fake = new FakeHerdr();
	fake.child = options.paneChild === true;
	fake.rootHasNotice = () => rootNotices(harness).length > 0;
	const detach = options.attach === false ? () => {} : harness.engine.attachHerdr(new HerdrBackendAdapter(fake));
	t.after(async () => {
		fake.autoCancel = true;
		await harness.close();
		detach();
	});
	return { harness, fake };
}
const assignment = { backend: "pane", description: "Inspect pane code", prompt: "Inspect pane routing", name: "worker" };
const launchScript: Script = ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: assignment }] } : { text: "Parent useful work" };

test("a background launch tells its caller what the pane backend warns about", { timeout: 20_000 }, async (t) => {
	const requests: string[] = [];
	const { harness, fake } = await setup(t, ({ index, messages }) => {
		requests.push(JSON.stringify(messages));
		return index === 0 ? { tools: [{ name: "Agent", args: assignment }] } : { text: "Done" };
	});
	fake.warning = "Agent worker did not start in auto mode";
	await harness.parent.prompt("Launch one pane", { source: "extension" });
	assert.ok(requests.some((request) => request.includes(fake.warning!)));
});

test("a warned pane that blocks says both, at launch and when resumed", { timeout: 20_000 }, async (t) => {
	const requests: string[] = [];
	const { harness, fake } = await setup(t, ({ index, messages }) => {
		requests.push(JSON.stringify(messages));
		if (index === 0) return { tools: [{ name: "Agent", args: { ...assignment, name: "worker", run_in_background: false } }] };
		if (index === 2) return { tools: [{ name: "SendMessage", args: { to: "worker", message: "Go on" } }] };
		return { text: "Done" };
	});
	fake.warning = "Agent worker did not start in auto mode";
	fake.foreground = "blocked";
	// A real blocked pane has no result yet, and its resume warns before any run of it can be read.
	fake.blockedText = "";
	await harness.parent.prompt("Launch one pane", { source: "extension" });
	assert.ok(requests.some((request) => request.includes("needs attention") && request.includes(fake.warning!)));
	fake.foreground = "completed";
	fake.warning = undefined;
	fake.resumeWarning = "Resumed worker did not start in auto mode";
	fake.notice("pane-1", "completed", "First report");
	await until(() => requests.some((request) => request.includes("First report")));
	await until(() => !harness.parent.isStreaming);
	await harness.parent.prompt("Follow up", { source: "extension" });
	await until(() => requests.some((request) => request.includes(fake.resumeWarning!)));
	assert.equal(fake.resumes.length, 1);
});

test("busy root answers questions and receives direct messages without collecting other pane reports until yield", { timeout: 20_000 }, async t => {
	let finishWork!: () => void, yieldNow!: () => void;
	const working = new Promise<void>(resolve => { finishWork = resolve; });
	const collect = new Promise<void>(resolve => { yieldNow = resolve; });
	t.after(() => { finishWork(); yieldNow(); });
	const requests: string[] = [];
	const { harness, fake } = await setup(t, ({ index, messages }) => {
		requests.push(JSON.stringify(messages));
		if (index === 0) return { tools: ["first", "second", "third"].map(name => ({ name: "Agent", args: { ...assignment, name } })) };
		if (index === 1) return { wait: working, then: { tools: [{ name: "TaskList", args: {} }] } };
		if (index === 2) return { tools: [{ name: "TaskList", args: {} }] };
		if (index === 3) return { wait: collect, then: { tools: [{ name: "YieldToAgents", args: {} }] } };
		return { text: "Done" };
	});
	const prompt = harness.parent.prompt("Work in parallel", { source: "extension" });
	await until(() => requests.length === 2);
	fake.notice("pane-1", "completed", "alpha-report");
	fake.notice("pane-2", "failed", "beta-report");
	const question = fake.notice("pane-3", "needs-answer", "Which dataset?");
	await harness.engine.sendMessage({ to: "main", message: "Check the manifest" }, { ...ROOT_CALLER, agentId: firstProxy(harness).meta.agentId, depth: 1 }, "note");
	await until(() => harness.engine.agentSnapshots().every(agent => !agent.running));
	finishWork();
	await until(() => requests.length === 4 && fake.acknowledgements.length > 0);
	assert.match(requests[2], /Which dataset/);
	assert.match(requests[2], /Check the manifest/);
	assert.doesNotMatch(requests[3], /alpha-report|beta-report/);
	assert.deepEqual(fake.acknowledgements, [{ noticeId: question.noticeId, rootHasNotice: true }]);
	yieldNow();
	await prompt;
	await until(() => fake.acknowledgements.length === 3);
	assert.equal(requests.length, 5);
	assert.match(requests[4], /alpha-report/);
	assert.match(requests[4], /beta-report/);
	assert.equal(rootNotices(harness).length, 2, "one question and one batch of reports");
	assert.equal(harness.engine.hasPendingRootInput(), false);
});

test("the next parent request can answer two panes while a third keeps running", { timeout: 20_000 }, async (t) => {
	const names = ["build", "lane", "mesh"];
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const { harness, fake } = await setup(t, ({ index, messages }) => {
		if (index === 0) return { tools: names.map((name) => ({ name: "Agent", args: { ...assignment, name, description: name } })) };
		if (index === 1) return { wait: gate, then: { text: "No independent work left." } };
		if (index === 2) return { tools: names.slice(1).filter((name) => JSON.stringify(messages).includes(`Which ${name} option?`))
			.map((name) => ({ name: "SendMessage", args: { to: name, message: `Use ${name} option B.` } })) };
		return { text: "Done" };
	});
	const prompt = harness.parent.prompt("Launch three panes", { source: "extension" });
	await until(() => harness.requests.parent === 2);
	assert.equal(harness.parent.getActiveToolNames().includes("get_subagent_result"), false);
	const pane = (name: string) => `pane-${fake.spawns.findIndex((request) => request.description === name) + 1}`;
	for (const name of names.slice(1)) fake.notice(pane(name), "needs-answer", `Which ${name} option?`);
	await until(() => [...harness.engine.control.conversations.values()].filter((agent) => !agent.active).length === 2);
	assert.equal(fake.acknowledgements.length, 0);
	release();
	await prompt;
	await until(() => fake.resumes.length === 2 && fake.acknowledgements.length === 2);
	for (const name of names.slice(1)) {
		assert.ok(fake.resumes.some((resume) => resume.agentId === pane(name) && resume.prompt.includes(`Use ${name} option B.`)));
	}
	assert.equal(fake.agents.get(pane("build"))?.status, "running");
	assert.ok(fake.acknowledgements.every((ack) => ack.rootHasNotice));
	assert.deepEqual(fake.cancellations, []);
	assert.equal(harness.requests.parent, 4, "one continuation for both questions and one for the answers' tool results");
});

test("a question during a nonretryable provider failure wakes the parent once before settlement", { timeout: 20_000 }, async (t) => {
	const requests: string[] = [];
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const { harness, fake } = await setup(t, ({ index, messages }) => {
		requests.push(JSON.stringify(messages));
		if (index === 0) return { tools: [{ name: "Agent", args: assignment }] };
		if (index === 1) return { wait: gate, then: { error: "Provider failed" } };
		return { text: "Done" };
	});
	const prompt = harness.parent.prompt("Launch", { source: "extension" });
	await until(() => requests.length === 2);
	fake.notice("pane-1", "needs-answer", "Which failure policy?");
	await until(() => !firstProxy(harness).active);
	release();
	await prompt;
	assert.equal(requests.length, 3);
	assert.match(requests[2], /Which failure policy/);
	assert.equal(rootNotices(harness).length, 1);
});

test("clearing steering and aborting preserves a pane question and direct message without restarting the parent", { timeout: 20_000 }, async (t) => {
	const requests: string[] = [];
	const { harness, fake } = await setup(t, ({ index, messages }) => {
		requests.push(JSON.stringify(messages));
		if (index === 0) return { tools: [{ name: "Agent", args: assignment }] };
		if (index === 1) return { wait: new Promise<void>(() => {}), then: { text: "Interrupted" } };
		return { text: "Done" };
	});
	const prompt = harness.parent.prompt("Launch", { source: "extension" });
	await until(() => harness.requests.parent === 2);
	const worker = firstProxy(harness);
	await harness.engine.sendMessage({ to: "main", message: "The fixture changed" }, { ...ROOT_CALLER, agentId: worker.meta.agentId, depth: 1 }, "update");
	const notice = fake.notice("pane-1", "needs-answer", "Which fixture should I use?");
	await until(() => !worker.active);
	harness.parent.clearQueue();
	await harness.parent.abort();
	await prompt;
	assert.equal(requests.length, 2, "Escape must not start another request");
	await harness.parent.prompt("Continue", { source: "extension" });
	assert.match(requests[2], /Which fixture should I use/);
	assert.match(requests[2], /The fixture changed/);
	assert.equal(rootNotices(harness).length, 1);
	assert.equal(harness.parent.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "subagent-message").length, 1);
	assert.deepEqual(fake.acknowledgements, [{ noticeId: notice.noticeId, rootHasNotice: true }]);
	assert.deepEqual(fake.cancellations, []);
});

test("pane needs-answer notice shows the question and SendMessage resumes the same proxy", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, launchScript);
	const activities: { status: string }[] = [];
	const adapter = new SubagentAdapter(harness.engine, (entry) => activities.push({ status: entry.status }));
	t.after(() => adapter.dispose());
	await harness.parent.prompt("Launch", { source: "extension" });
	const proxy = firstProxy(harness);
	const question = "Inspection complete, no edits. Choose A or B?";
	fake.notice("pane-1", "needs-answer", question);
	await until(() => rootNotices(harness).length === 1 && !proxy.active);
	assert.equal(proxy.meta.runs[0].status, "needs-answer");
	assert.equal(harness.engine.canYield(), false, "the root owes the next answer");
	const notice = rootNotices(harness)[0];
	assert.ok(notice.type === "custom_message" && String(notice.content).startsWith(question));
	assert.match(JSON.stringify(notice), /Reply with SendMessage/);
	assert.ok(activities.some((entry) => entry.status === "needs answer"));
	await harness.engine.sendMessage({ to: "worker", message: "Choose B" }, ROOT_CALLER, "answer");
	await until(() => fake.resumes.length === 1);
	assert.equal(fake.resumes[0].agentId, "pane-1");
	assert.match(fake.resumes[0].prompt, /Choose B/);
	assert.equal(harness.engine.canYield(), true, "the reply opened a new assignment");
	fake.notice("pane-1", "completed", "Used B");
	await until(() => fake.acknowledgements.length === 2);
	assert.equal(harness.engine.canYield(), false);
	assert.equal(proxy.meta.runs.length, 2);
});

test("background pane Agent settles from a Herdr notice, persists a root notice, then acknowledges Herdr", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, launchScript);
	await harness.parent.prompt("Use a pane agent", { source: "extension" });
	assert.equal(fake.spawns.length, 1);
	assert.equal(harness.children.size, 0);
	assert.equal(fake.spawns[0].runInBackground, true);
	assert.match(toolResultText(harness.parent, "Agent")[0], /Agent launched in the background/);
	const proxy = firstProxy(harness);
	assert.equal(proxy.meta.backend, "herdr");
	assert.equal(proxy.meta.herdr?.agentId, "pane-1");
	assert.equal(proxy.meta.herdr?.runId, "herdr-run-1");
	assert.deepEqual(fake.acknowledgements, []);
	const notice = fake.notice("pane-1");
	await until(() => !proxy.active && rootNotices(harness).length === 1 && fake.acknowledgements.length === 1);
	assert.equal(proxy.meta.runs[0].status, "completed");
	assert.match(proxy.meta.runs[0].resultText!, /found src\/panes.ts/);
	assert.match(JSON.stringify(rootNotices(harness)), /found src\/panes.ts/);
	assert.deepEqual(fake.acknowledgements, [{ noticeId: notice.noticeId, rootHasNotice: true }]);
	await until(() => harness.requests.parent >= 3);
});

for (const scenario of [
	{ name: "absent", explicit: undefined, file: undefined, expected: undefined },
	{ name: "explicit true", explicit: true, file: undefined, expected: true },
	{ name: "explicit false", explicit: false, file: undefined, expected: false },
	{ name: "agent-file true", explicit: undefined, file: true, expected: true },
	{ name: "agent-file false", explicit: undefined, file: false, expected: false },
	{ name: "explicit false overrides file true", explicit: false, file: true, expected: false },
	{ name: "explicit true overrides file false", explicit: true, file: false, expected: true },
]) test(`public Agent tool forwards pane keep: ${scenario.name}`, { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, subagent_type: "pinned-worker", ...(scenario.explicit === undefined ? {} : { keep: scenario.explicit }) } }] }
		: { text: "Parent continues" }, {
		agentFiles: { "pinned-worker.md": `---\nname: pinned-worker\ndescription: Inspect panes\n${scenario.file === undefined ? "" : `keep: ${scenario.file}\n`}---\nInspect the pane code.` },
	});
	await harness.parent.prompt("Launch the configured pane agent", { source: "extension" });
	assert.equal(fake.spawns.length, 1, toolResultText(harness.parent, "Agent").join("\n"));
	assert.equal(fake.spawns[0].keep, scenario.expected);
	assert.equal(harness.children.size, 0);
});

test("keep does not select the pane backend for an in-process Agent", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { description: "Local task", prompt: "Inspect locally", keep: true, run_in_background: false } }] }
		: { text: "Parent continues" }, { paneDefault: false });
	await harness.parent.prompt("Launch an in-process agent", { source: "extension" });
	assert.equal(fake.spawns.length, 0);
	assert.equal(harness.children.size, 1);
});

test("foreground pane Agent waits on the captured Herdr run and returns its report", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, run_in_background: false } }] } : { text: "Parent consumed report" });
	let release!: () => void;
	fake.readGate = new Promise<void>((resolve) => { release = resolve; });
	const prompt = harness.parent.prompt("Use a foreground pane", { source: "extension" });
	await until(() => fake.reads.length === 1);
	assert.equal(toolResultText(harness.parent, "Agent").length, 0, "the tool result cannot precede the awaited pane report");
	assert.deepEqual(fake.reads[0], { agentId: "pane-1", runId: "herdr-run-1", wait: true });
	release();
	await prompt;
	assert.match(toolResultText(harness.parent, "Agent")[0], /inspected src\/panes.ts/);
	assert.equal(firstProxy(harness).meta.runs[0].status, "completed");
	assert.equal(harness.children.size, 0);
});

test("a blocked foreground pane returns promptly while retaining its active run", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, run_in_background: false } }] } : { text: "Parent continues while pane is blocked" });
	fake.foreground = "blocked";
	await harness.parent.prompt("Use a pane that requires approval", { source: "extension" });
	assert.match(toolResultText(harness.parent, "Agent")[0], /Approve this action in the Herdr pane/);
	assert(firstProxy(harness).active, "blocked is not a terminal outcome");
	assert.equal(firstProxy(harness).meta.runs[0].status, "running");
	assert.deepEqual(fake.cancellations, []);
});

test("SendMessage delivers work to a running Pi pane through the real adapter", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => {
		if (index === 0) return { tools: [{ name: "Agent", args: assignment }] };
		if (index === 1) return { tools: [{ name: "SendMessage", args: { to: "worker", message: "Also inspect pane tests" } }] };
		return { text: "Parent continues" };
	});
	await harness.parent.prompt("Launch and steer a Pi pane", { source: "extension" });
	assert.deepEqual(fake.steering, [{ agentId: "pane-1", message: "Also inspect pane tests" }]);
	assert.match(toolResultText(harness.parent, "SendMessage")[0], /Queued for the agent's next tool round/);
	assert.deepEqual(harness.engine.inbox(firstProxy(harness).meta.agentId).all().map((envelope) => envelope.state), ["included"]);
	assert.equal(fake.resumes.length, 0);
});

test("SendMessage refuses live delivery to a Claude Code pane without calling steer or resume", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => {
		if (index === 0) return { tools: [{ name: "Agent", args: { ...assignment, runtime: "claude-code" } }] };
		if (index === 1) return { tools: [{ name: "SendMessage", args: { to: "worker", message: "Change direction" } }] };
		return { text: "Live delivery is unavailable" };
	});
	await harness.parent.prompt("Launch and try to steer Claude Code", { source: "extension" });
	assert.equal(fake.spawns[0].runtime, "claude-code");
	assert.match(toolResultText(harness.parent, "SendMessage")[0], /does not support live delivery/);
	const result = harness.parent.messages.find((message) => message.role === "toolResult" && message.toolName === "SendMessage");
	assert(result?.role === "toolResult" && result.isError);
	assert.deepEqual(fake.steering, []);
	assert.deepEqual(fake.resumes, []);
	assert.deepEqual(harness.engine.inbox(firstProxy(harness).meta.agentId).all().map((envelope) => envelope.state), ["refused"]);
});

test("adversarial-reviewer launches a Claude Code pane on Opus 5.6 at high effort", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, backend: undefined, subagent_type: "adversarial-reviewer" } }] } : { text: "Parent useful work" });
	await harness.parent.prompt("Review it adversarially", { source: "extension" });
	assert.equal(fake.spawns.length, 1);
	assert.equal(fake.spawns[0].runtime, "claude-code");
	assert.equal(fake.spawns[0].model, "claude-opus-5-6");
	assert.equal(fake.spawns[0].thinking, "high");
	assert.equal(firstProxy(harness).meta.model?.effective, "claude-opus-5-6");
});

test("adversarial-reviewer refuses in-process and workflow launches instead of misrouting them", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, backend: "in-process", subagent_type: "adversarial-reviewer" } }] } : { text: "Parent useful work" });
	await harness.parent.prompt("Review it in-process", { source: "extension" });
	assert.match(toolResultText(harness.parent, "Agent")[0], /Claude Code runs only in a Herdr pane; use review/);
	const ctx = (harness.engine as unknown as { requireRoot(): { ctx: ExtensionContext } }).requireRoot().ctx;
	const workflow = await runWorkflowAgent(harness.engine, ctx, { runId: "wf1", logicalIndex: 0, attempt: 0, prompt: "review it", agentType: "adversarial-reviewer", taskId: "t", label: "verify" } as Parameters<typeof runWorkflowAgent>[2]);
	assert.match(JSON.stringify(workflow), /workflow agents run in-process; use review/);
	assert.equal(fake.spawns.length, 0);
});

test("Claude Code panes resolve each family alias to its first listed model", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "opus", runtime: "claude-code", model: "opus" } },
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "sonnet", runtime: "claude-code", model: "sonnet" } },
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "haiku", runtime: "claude-code", model: "haiku" } },
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "fable", runtime: "claude-code", model: "fable" } },
		] } : { text: "Parent useful work" });
	await harness.parent.prompt("Run Claude", { source: "extension" });
	assert.deepEqual(fake.spawns.map((spawn) => spawn.model).sort(), ["claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5-6", "claude-sonnet-5-6"]);
});

test("Claude Code panes accept versioned spellings of allowed models, and the Agent tool lists them", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "dotted", runtime: "claude-code", model: "opus-5.5" } },
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "spaced", runtime: "claude-code", model: "Claude Sonnet 5.5" } },
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "prefixed", runtime: "claude-code", model: "claude-opus-5.5" } },
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "provider", runtime: "claude-code", model: "anthropic/claude-sonnet-5-5" } },
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "unknown", runtime: "claude-code", model: "opus-6" } },
		] } : { text: "Parent useful work" });
	const agent = harness.parent.getAllTools().find((tool) => tool.name === "Agent");
	const schema = JSON.stringify(agent?.parameters);
	for (const id of ["claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-5-5"]) assert.ok(schema.includes(id));
	assert.match(schema, /first listed of that family/);
	await harness.parent.prompt("Run Claude", { source: "extension" });
	assert.ok(toolResultText(harness.parent, "Agent").some((text) => /Model opus-6 is not allowed/.test(text)));
	// Claude Code receives native ids, never Pi's anthropic/ provider prefix.
	assert.deepEqual(fake.spawns.map((spawn) => spawn.model).sort(), ["claude-opus-5-5", "claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-5-5"]);
});

test("a Claude model Pi cannot run launches Claude Code without runtime; one Pi can run stays on Pi", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "unlisted", model: "opus" } },
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "listed", model: "claude-sonnet-5-5" } },
			{ name: "Agent", args: { ...assignment, backend: "in-process", name: "inproc", model: "opus" } },
		] } : { text: "Parent useful work" }, { claudeModels: ["claude-opus-9", "claude-sonnet-5-5"] });
	await harness.parent.prompt("Run Opus researchers", { source: "extension" });
	// Only the Claude model Pi lacks reaches a pane; Sonnet 5.5 stays an in-process Pi child, and in-process opus is refused.
	assert.deepEqual(fake.spawns.map((spawn) => [spawn.runtime, spawn.model]), [["claude-code", "claude-opus-9"]]);
	assert.ok(toolResultText(harness.parent, "Agent").some((text) => /Model claude-opus-9 is not available here/.test(text)));
});

test("Claude Code panes refuse other Claude models and default to Opus 5.6", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [
			{ name: "Agent", args: { ...assignment, backend: undefined, runtime: "claude-code", model: "claude-haiku-4-5" } },
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "plain", runtime: "claude-code" } },
		] } : { text: "Parent useful work" });
	await harness.parent.prompt("Run Claude", { source: "extension" });
	assert.match(toolResultText(harness.parent, "Agent")[0], /Model claude-haiku-4-5 is not allowed/);
	assert.deepEqual(fake.spawns.map((spawn) => spawn.model), ["claude-opus-5-6"]);
});

test("configured claudeModels replace the allowlist, and the first is Claude Code's default", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [
			{ name: "Agent", args: { ...assignment, backend: undefined, runtime: "claude-code", model: "claude-opus-5-5" } },
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "plain", runtime: "claude-code" } },
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "adversary", subagent_type: "adversarial-reviewer" } },
		] } : { text: "Parent useful work" }, { claudeModels: ["claude-sonnet-6", "claude-opus-6"] });
	const agent = harness.parent.getAllTools().find((tool) => tool.name === "Agent");
	assert.match(JSON.stringify(agent?.parameters), /Claude models: claude-sonnet-6, claude-opus-6 \(/);
	await harness.parent.prompt("Run Claude", { source: "extension" });
	assert.match(toolResultText(harness.parent, "Agent")[0], /Model claude-opus-5-5 is not allowed; Claude subagents run claude-sonnet-6 or claude-opus-6/);
	assert.deepEqual(fake.spawns.map((spawn) => spawn.model).sort(), ["claude-opus-6", "claude-sonnet-6"]);
});

test("an empty claudeModels refuses Claude Code panes instead of running Claude Code's default", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, backend: undefined, runtime: "claude-code" } }] } : { text: "Parent useful work" }, { claudeModels: [] });
	await harness.parent.prompt("Run Claude", { source: "extension" });
	assert.match(toolResultText(harness.parent, "Agent")[0], /no Claude model/);
	assert.equal(fake.spawns.length, 0);
});

test("Claude Code's own default model is refused like any unlisted name", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, backend: undefined, runtime: "claude-code", model: "default" } }] } : { text: "Parent useful work" });
	await harness.parent.prompt("Run Claude", { source: "extension" });
	assert.match(toolResultText(harness.parent, "Agent")[0], /Model default is not allowed/);
	assert.equal(fake.spawns.length, 0);
});

test("a deferred pane continuation refuses a model removed from claudeModels before it resumes", { timeout: 20_000 }, async (t) => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const listeners = new Set<(notice: HerdrBackendNotice) => void>();
	const resumes: string[] = [];
	const phases = new Map([["r1", "running"]]);
	const notice = (phase: string, runId: string) => {
		phases.set(runId, phase);
		for (const listener of listeners) listener({ noticeId: `notice-${runId}`, agentId: "p1", runId, phase, content: "finished" } as unknown as HerdrBackendNotice);
	};
	const fake = {
		spawn: async () => ({ agentId: "p1", runId: "r1", text: "launched" }),
		read: async (_id: string, options: { runId: string }) => ({ status: phases.get(options.runId), phase: phases.get(options.runId), resultText: "report", text: "report", runId: options.runId }),
		onNotice(listener: (notice: HerdrBackendNotice) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
		paneChild: () => false,
		capabilities: () => ({ liveDelivery: true, maxTurns: true, fork: false, sharedTasks: true }),
		steer: async () => ({ ok: false, message: "Captured run is finishing" }),
		resume: async (_id: string, prompt: string) => { resumes.push(prompt); phases.set("r2", "running"); return { runId: "r2", text: "resumed" }; },
		cancel: async () => ({ acknowledged: true, message: "stopped" }),
		acknowledge: async () => {},
	};
	const harness = await createHarness({ panes: true, parent: ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { backend: "pane", model: "anthropic/claude-sonnet-5-5", description: "Review", prompt: "Review", run_in_background: true } }] }
		: { text: "Parent continues" }, child: () => () => ({ text: "unused" }) });
	const detach = harness.engine.attachHerdr(new HerdrBackendAdapter(fake as unknown as HerdrBackendHandle));
	t.after(async () => { await harness.close(); detach(); });
	await harness.parent.prompt("Launch", { source: "extension" });
	const conversation = [...harness.engine.control.conversations.values()][0];
	const receipt = await harness.engine.sendMessage({ to: conversation.meta.agentId, message: "Follow up" }, ROOT_CALLER, "followup");
	assert.equal(receipt.delivery, "pending-continuation");
	(harness.engine as unknown as { deps: { claudeModels?: string[] } }).deps.claudeModels = [];
	notice("completed", "r1");
	await until(() => conversation.meta.runs.length > 1 && conversation.meta.runs.at(-1)!.status !== "running" && !conversation.active);
	assert.equal(resumes.length, 0);
	assert.equal(conversation.meta.runs.at(-1)!.status, "failed");
	assert.match(JSON.stringify(harness.engine.inbox(conversation.meta.agentId).all()), /claude-sonnet-5-5 is not allowed/);
});

test("a prefix-only claudeModels entry refuses Claude Code instead of running its default", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, backend: undefined, runtime: "claude-code" } }] } : { text: "Parent useful work" }, { claudeModels: ["anthropic/"] });
	await harness.parent.prompt("Run Claude", { source: "extension" });
	assert.match(toolResultText(harness.parent, "Agent")[0], /claudeModels entry anthropic\/ names no model/);
	assert.equal(fake.spawns.length, 0);
});

test("a provider-qualified claudeModels entry launches and resumes Claude Code with the native id", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "plain", runtime: "claude-code", run_in_background: false } },
			{ name: "Agent", args: { ...assignment, backend: undefined, name: "named", runtime: "claude-code", model: "anthropic/opus-5.5", run_in_background: false } },
		] } : { text: "Parent useful work" }, { claudeModels: ["anthropic/claude-opus-5-5"] });
	await harness.parent.prompt("Run Claude", { source: "extension" });
	assert.deepEqual(fake.spawns.map((spawn) => spawn.model), ["claude-opus-5-5", "claude-opus-5-5"]);
	const proxies = [...harness.engine.control.conversations.values()];
	await until(() => proxies.every((proxy) => !proxy.active));
	for (const proxy of proxies) await harness.engine.sendMessage({ to: proxy.meta.agentId, message: "Continue" }, ROOT_CALLER, `resume-${proxy.meta.agentId}`);
	await until(() => fake.resumes.length === 2);
});

test("pre-allowlist Claude Code panes with no model or Claude Code's own default or an alias refuse to resume", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, backend: undefined, runtime: "claude-code", run_in_background: false } }] } : { text: "Parent useful work" });
	await harness.parent.prompt("Run Claude", { source: "extension" });
	const proxy = firstProxy(harness);
	await until(() => !proxy.active);
	delete proxy.meta.model;
	const receipt = await harness.engine.sendMessage({ to: proxy.meta.agentId, message: "Continue" }, ROOT_CALLER, "legacy");
	assert.match(JSON.stringify(receipt), /model was not recorded/);
	proxy.meta.model = { requested: "default", effective: "default" };
	const named = await harness.engine.sendMessage({ to: proxy.meta.agentId, message: "Continue" }, ROOT_CALLER, "legacy-default");
	assert.match(JSON.stringify(named), /Model default is not allowed/);
	proxy.meta.model = { requested: "opus", effective: "opus" };
	const alias = await harness.engine.sendMessage({ to: proxy.meta.agentId, message: "Continue" }, ROOT_CALLER, "legacy-alias");
	assert.match(JSON.stringify(alias), /Model opus is not allowed/);
	assert.deepEqual(fake.resumes, []);
});

test("SendMessage resumes a finished pane with the same identity and a fresh Herdr/engine run", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => {
		if (index === 0) return { tools: [{ name: "Agent", args: { ...assignment, run_in_background: false } }] };
		if (index === 1) return { tools: [{ name: "SendMessage", args: { to: "worker", message: "Now inspect pane cleanup" } }] };
		return { text: "Parent waits for the resumed work" };
	});
	await harness.parent.prompt("Finish and continue the same pane", { source: "extension" });
	await until(() => fake.resumes.length === 1 && firstProxy(harness).meta.herdr?.runId === "herdr-run-2");
	assert.deepEqual(fake.resumes[0], { agentId: "pane-1", prompt: "Now inspect pane cleanup", runId: "herdr-run-2" });
	assert.equal(fake.spawns.length, 1);
	assert.equal(harness.engine.control.conversations.size, 1);
	const proxy = firstProxy(harness);
	assert.equal(proxy.meta.runs.length, 2);
	assert.notEqual(proxy.meta.runs[0].runId, proxy.meta.runs[1].runId);
	assert.equal(proxy.meta.runs[0].status, "completed");
	assert.equal(proxy.meta.runs[1].status, "running");
	fake.notice("pane-1", "completed", "Resumed pane report");
	await until(() => proxy.meta.runs[1].status === "completed");
	assert.match(proxy.meta.runs[1].resultText!, /Resumed pane report/);
});

test("repeated missing-pane failures retain input without alternating automatic retries", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, launchScript);
	await harness.parent.prompt("Launch a pane", { source: "extension" });
	const proxy = firstProxy(harness);
	fake.notice("pane-1");
	await until(() => !proxy.active && !proxy.exiting);
	const resume = fake.resume.bind(fake);
	let attempts = 0;
	t.mock.method(fake, "resume", async (agentId: string, prompt: string) => {
		// Bound a broken implementation: a third attempt launches instead of spinning forever.
		if (++attempts <= 2) throw new Error("Agent worker is no longer running in Herdr pane missing.");
		return resume(agentId, prompt);
	});
	await harness.engine.sendMessage({ to: "worker", message: "Continue the investigation" }, ROOT_CALLER, "missing-pane");
	await until(() => !proxy.active && !proxy.exiting && proxy.meta.runs.at(-1)?.status === "failed");
	await harness.engine.sendMessage({ to: "worker", message: "Retry if the pane is available" }, ROOT_CALLER, "missing-pane-retry");
	await until(() => proxy.meta.runs.filter((run) => run.status === "failed").length === 2);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(attempts, 2, "older unread input must not retry a failed pane resume");
	assert.equal(proxy.meta.runs.length, 3);
	assert.equal(proxy.active, undefined);
	const [envelope] = harness.engine.inbox(proxy.meta.agentId).all();
	assert.notEqual(envelope.state, "included", "failed transport did not deliver the message");
	assert.equal(harness.engine.inbox(proxy.meta.agentId).undelivered().length, 2, "retain input for an explicit retry");
	await until(() => !proxy.exiting);
	await harness.engine.sendMessage({ to: "worker", message: "Try again now" }, ROOT_CALLER, "pane-restored");
	await until(() => fake.resumes.length === 1 && harness.engine.inbox(proxy.meta.agentId).undelivered().length === 0);
	assert.equal(attempts, 3, "a new explicit message may retry the failed conversation");
	assert.equal(fake.resumes[0].prompt, "Continue the investigation\n\n---\n\nRetry if the pane is available\n\n---\n\nTry again now");
	assert.equal(harness.engine.inbox(proxy.meta.agentId).undelivered().length, 0);
});

test("TaskStop cancels the active pane, without pretending the cancellation request settled it", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => {
		if (index === 0) return { tools: [{ name: "Agent", args: assignment }] };
		if (index === 1) return { tools: [{ name: "TaskStop", args: { task_id: "worker" } }] };
		return { text: "Stop requested" };
	});
	fake.autoCancel = false;
	await harness.parent.prompt("Launch then stop the pane", { source: "extension" });
	assert.deepEqual(fake.cancellations, ["pane-1"]);
	assert.match(toolResultText(harness.parent, "TaskStop")[0], /Stopping/);
	const proxy = firstProxy(harness);
	assert(proxy.active?.cancelRequested);
	assert.equal(proxy.meta.runs[0].status, "running");
	fake.notice("pane-1", "stopped", "Pane acknowledged cancellation");
	await until(() => !proxy.active);
	assert.equal(proxy.meta.runs[0].status, "killed");
});

test("FuryBot routes only helpers to its chosen runtime, preserving task overrides", { timeout: 20_000 }, async t => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0 ? { tools: [
		{ name: "Agent", args: assignment },
		{ name: "Agent", args: { ...assignment, name: "named", model: "anthropic/claude-sonnet-4-5", effort: "low" } },
		{ name: "Agent", args: { ...assignment, name: "check", subagent_type: "review" } },
	] } : { text: "done" }, {
		env: { FURYBOT_HELPER_MODEL: "claude-opus-5-6", FURYBOT_HELPER_EFFORT: "xhigh" },
		agentDefaults: { "general-purpose": { effort: "medium" } }, claudeModels: ["claude-sonnet-4-5", "claude-opus-5-6"],
	});
	await harness.parent.prompt("Delegate", { source: "extension" });
	const byName = (name: string) => fake.spawns.find(spawn => spawn.name === name)!;
	assert.equal(byName("worker").runtime, "claude-code");
	assert.deepEqual([byName("worker").model, byName("worker").thinking], ["claude-opus-5-6", "xhigh"]);
	assert.deepEqual([byName("named").model, byName("named").thinking], ["anthropic/claude-sonnet-4-5", "low"]);
	assert.deepEqual([byName("check").model, byName("check").thinking], ["anthropic/claude-sonnet-4-5", "high"]);
});

test("an unset FuryBot choice inherits even with old per-role settings", { timeout: 20_000 }, async t => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0 ? { tools: [
		{ name: "Agent", args: assignment },
		{ name: "Agent", args: { ...assignment, name: "custom", subagent_type: "worker" } },
	] } : { text: "done" }, {
		env: { FURYBOT_SEAT: "work" }, agentDefaults: { "general-purpose": { effort: "medium", model: "opus" } },
		agentFiles: { "worker.md": "---\nname: worker\ndescription: worker\nmodel: opus\neffort: high\n---\nWork." },
	});
	harness.parent.setThinkingLevel("low");
	await harness.parent.prompt("Delegate", { source: "extension" });
	assert.equal(fake.spawns.length, 2);
	for (const s of fake.spawns) assert.deepEqual([s.model, s.thinking], ["anthropic/claude-sonnet-4-5", "low"]);
});

test("an incompatible Claude choice explains the constraint without launching a different model", async t => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0 ? { tools: [
		{ name: "Agent", args: { ...assignment, backend: "in-process" } },
		{ name: "Agent", args: { ...assignment, backend: "in-process", runtime: "pi" } },
		{ name: "Agent", args: { ...assignment, isolation: "worktree", backend: undefined } },
		{ name: "Agent", args: { ...assignment, subagent_type: "skilled" } },
	] } : { text: "done" }, {
		env: { FURYBOT_HELPER_MODEL: "claude-opus-5-6", FURYBOT_HELPER_EFFORT: "low" },
		agentFiles: { "skilled.md": "---\nname: skilled\ndescription: worker\nskills: [inspect]\n---\nWork." },
	});
	await harness.parent.prompt("Delegate", { source: "extension" });
	const results = toolResultText(harness.parent, "Agent");
	assert.equal(results.length, 4);
	for (const text of results) assert.match(text, /claude-opus-5-6.*pane.*in-process/i);
	assert.equal(fake.spawns.length + harness.children.size, 0);
});

test("a model-only Claude override inherits at least Claude's lowest effort", async t => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0 ? { tools: [
		{ name: "Agent", args: { ...assignment, runtime: "claude-code", model: "opus" } },
	] } : { text: "done" });
	harness.parent.setThinkingLevel("off");
	await harness.parent.prompt("Delegate", { source: "extension" });
	assert.equal(fake.spawns[0].thinking, "low");
	assert.equal(firstProxy(harness).meta.effort?.effective, "low");
});

test("paneDefault runs a general-purpose Agent in a pane with the resolved model and effort", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { description: "Default pane", prompt: "Inspect pane routing" } }] } : { text: "Parent useful work" }, { paneDefault: true });
	await harness.parent.prompt("Delegate by default", { source: "extension" });
	assert.equal(fake.spawns.length, 1);
	assert.equal(harness.children.size, 0);
	const proxy = firstProxy(harness);
	assert.equal(proxy.meta.backend, "herdr");
	assert.equal(fake.spawns[0].model, proxy.meta.model?.effective);
	assert.equal(fake.spawns[0].thinking, proxy.meta.effort?.effective);
	assert.equal(fake.spawns[0].subagentType, "general-purpose");
	assert.match(fake.spawns[0].resolved?.instructions ?? "", /Do what the assignment asks/);
	assert.equal(fake.spawns[0].resolved?.allowedTools, undefined, "an unrestricted definition keeps every pane tool");
});

test("an inherited request policy takes precedence only over implicit pane routing", { timeout: 20_000 }, async (t) => {
	const launches = [{}, { backend: "pane" }, { machine: "laptop" }, { runtime: "claude-code" }, { effort: "low" }, { subagent_type: "plan" }];
	const { harness, fake } = await setup(t, ({ index }) => index < launches.length
		? { tools: [{ name: "Agent", args: { description: `Task ${index}`, prompt: "Check", run_in_background: false, ...launches[index] } }] }
		: { text: "Done" }, {
		// The remote helper now receives the fixture's actual parent model, not the laptop default.
		claudeModels: ["claude-opus-5-6", "claude-sonnet-4-5"],
		paneDefault: true, agentDefaults: { plan: { effort: "high" } },
		install: options => createSubagentEngine({ ...options, snapshotChildRequest: () => ({ effortLabel: "custom", apply: () => ({ inherited: true }) }) }),
	});
	await harness.parent.prompt("Delegate", { source: "extension" });
	assert.equal(harness.children.size, 1);
	assert.deepEqual(fake.spawns.map(request => request.description), ["Task 1", "Task 2", "Task 3", "Task 4", "Task 5"]);
	assert.equal(fake.spawns[1].machine, "laptop");
	assert.equal(fake.spawns[1].model, "anthropic/claude-sonnet-4-5");
	assert.equal(fake.spawns[1].thinking, harness.parent.thinkingLevel);
	assert.equal(fake.spawns[2].runtime, "claude-code");
});

test("remote inheritance never bypasses the Claude allowlist", async t => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, machine: "laptop" } }] } : { text: "done" }, { claudeModels: [] });
	await harness.parent.prompt("Delegate", { source: "extension" });
	assert.match(toolResultText(harness.parent, "Agent")[0], /claude-sonnet-4-5 is not allowed/);
	assert.equal(fake.spawns.length, 0);
});

test("a last-depth pane gets an allowlist without any delegation tool", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, launchScript, { env: { PI_MAX_SUBAGENT_SPAWN_DEPTH: "1" } });
	await harness.parent.prompt("Launch a bounded pane", { source: "extension" });
	const tools = fake.spawns[0].resolved?.allowedTools;
	assert.ok(tools && tools.includes("read"));
	for (const tool of ["Agent", "Workflow", "RunWorkflow"]) assert.ok(!tools.includes(tool));
});

test("pane-child sessions cannot reset their depth by starting an in-process agent", { timeout: 20_000 }, async (t) => {
	let request = "";
	const { harness, fake } = await setup(t, ({ index, messages }) => {
		if (index !== 0) return { text: "done" };
		request = JSON.stringify(messages);
		return { tools: [{ name: "Agent", args: { description: "nested", prompt: "work" } }] };
	}, { paneChild: true, env: { PI_MAX_SUBAGENT_SPAWN_DEPTH: "1" } });
	await harness.parent.prompt("Try another launch", { source: "extension" });
	assert.ok(harness.parent.getActiveToolNames().includes("Agent"));
	assert.doesNotMatch(request, /Delegation policy|Available agent types/);
	assert.match(toolResultText(harness.parent, "Agent")[0], /depth limit/);
	assert.equal(harness.children.size, 0);
	assert.equal(fake.spawns.length, 0);
});

test("paneDefault sends Explore's prompt and read-only tool surface to its pane", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { description: "Find code", prompt: "Locate pane routing", subagent_type: "Explore" } }] } : { text: "Parent useful work" }, { paneDefault: true });
	await harness.parent.prompt("Explore by default", { source: "extension" });
	assert.equal(fake.spawns.length, 1);
	const resolved = fake.spawns[0].resolved;
	assert.match(resolved?.instructions ?? "", /You find and explain code; you do not review or audit it/);
	assert.ok(resolved?.allowedTools?.includes("read"));
	for (const denied of ["edit", "write", "Agent"]) assert.ok(!resolved?.allowedTools?.includes(denied), `${denied} must stay denied in the pane`);
});

test("a pane keeps an isolated agent file's built-in restriction", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, subagent_type: "sealed" } }] } : { text: "Parent useful work" },
	{ agentFiles: { "sealed.md": "---\nname: sealed\ndescription: sealed\ntools: [read, Agent]\nisolated: true\n---\nStay sealed." } });
	await harness.parent.prompt("Pane for an isolated agent", { source: "extension" });
	assert.deepEqual(fake.spawns[0].resolved?.allowedTools, ["read"]);
});

test("a Claude Code pane falls back to the definition's native model and effort", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, backend: undefined, runtime: "claude-code", subagent_type: "native" } }] } : { text: "Parent useful work" },
	{ agentFiles: { "native.md": "---\nname: native\ndescription: native\nmodel: opus\neffort: high\n---\nReview." } });
	await harness.parent.prompt("Claude pane", { source: "extension" });
	assert.equal(fake.spawns[0].model, "claude-opus-5-6");
	assert.equal(fake.spawns[0].thinking, "high");
});

test("a remote review updates the live activity row and snapshot when Pi reports its default", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, machine: "laptop", subagent_type: "review" } }] } : { text: "Working" });
	const labels: (string | undefined)[] = [];
	const adapter = new SubagentAdapter(harness.engine, (entry) => labels.push(entry.model));
	t.after(() => adapter.dispose());
	await harness.parent.prompt("Review remotely", { source: "extension" });
	assert.equal(fake.spawns[0].model, undefined);
	assert.equal(fake.spawns[0].thinking, undefined);
	await until(() => fake.reads.length > 0);
	fake.selectedModel = "openai-codex/gpt-6.3-astra";
	await until(() => labels.includes("openai-codex/gpt-6.3-astra · medium"));
	assert.equal(harness.engine.agentSnapshots()[0].model, fake.selectedModel);
	assert.equal(harness.engine.agentSnapshots()[0].effort, "medium");
});

test("remote Astra reviews ignore the local forced effort and honor explicit effort", async (t) => {
	const args = { ...assignment, machine: "laptop", subagent_type: "review", model: "openai-codex/gpt-6.3-astra" };
	const { harness, fake } = await setup(t, ({ index }) => index === 0 ? { tools: [
		{ name: "Agent", args }, { name: "Agent", args: { ...args, name: "explicit", effort: "low" } },
	] } : { text: "Working" }, { env: { PI_SUBAGENT_EFFORT: "medium" } });
	await harness.parent.prompt("Review remotely", { source: "extension" });
	assert.deepEqual(fake.spawns.map((spawn) => spawn.thinking).sort(), ["high", "low"]);
});

test("configured review defaults reach both local and machine pane requests", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [
			{ name: "Agent", args: { ...assignment, name: "local", subagent_type: "review" } },
			{ name: "Agent", args: { ...assignment, name: "remote", machine: "laptop", subagent_type: "adversarial-review" } },
		] } : { text: "Parent useful work" },
	{ agentDefaults: { review: { model: "anthropic/claude-sonnet-5-5", effort: "low" } } });
	await harness.parent.prompt("Review in local and remote panes", { source: "extension" });
	assert.equal(fake.spawns.length, 2);
	for (const request of fake.spawns) {
		assert.equal(request.model, "anthropic/claude-sonnet-5-5");
		assert.equal(request.thinking, "low");
		assert.equal(request.subagentType, "review");
		assert.deepEqual(request.resolved?.allowedTools, ["read", "grep", "find", "ls", "bash"]);
	}
	assert.equal(fake.spawns[1].machine, "laptop");
});

test("a machine pane uses the definition's model unless the caller overrides it", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [
			{ name: "Agent", args: { ...assignment, name: "default", machine: "laptop", subagent_type: "local-model" } },
			{ name: "Agent", args: { ...assignment, name: "named", machine: "laptop", subagent_type: "local-model", model: "openai-codex/gpt-6.1-sol" } },
		] } : { text: "Parent useful work" },
	{ agentFiles: { "local-model.md": "---\nname: local-model\ndescription: local\nmodel: claude-sonnet-5-5\neffort: high\n---\nWork." } });
	await harness.parent.prompt("Machine panes", { source: "extension" });
	assert.equal(fake.spawns.length, 2);
	assert.equal(fake.spawns[0].model, "claude-sonnet-5-5");
	assert.equal(fake.spawns[0].thinking, "high");
	assert.equal(fake.spawns[1].model, "openai-codex/gpt-6.1-sol");
	const shown = [...harness.engine.control.conversations.values()].map((proxy) => proxy.meta.model?.effective);
	assert.deepEqual(shown, ["claude-sonnet-5-5", "openai-codex/gpt-6.1-sol"], "the panel shows only what the machine was told to run");
});

test("a definition's turn limit reaches a Claude Code pane request, for the runner to refuse", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, backend: undefined, runtime: "claude-code", subagent_type: "bounded" } }] } : { text: "Parent useful work" },
	{ agentFiles: { "bounded.md": "---\nname: bounded\ndescription: bounded\nmax_turns: 2\n---\nReview." } });
	await harness.parent.prompt("Bounded Claude pane", { source: "extension" });
	assert.equal(fake.spawns[0].maxTurns, 2);
});

const keeper = { "keeper.md": "---\nname: keeper\ndescription: hooked\nhooks:\n  SubagentStop:\n    - hooks:\n        - type: command\n          command: \"true\"\n---\nKeep notes." };

test("an explicit pane is refused for a definition only an in-process child can apply", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, subagent_type: "keeper" } }] } : { text: "Refused" }, { agentFiles: keeper });
	await harness.parent.prompt("Pane with hooks", { source: "extension" });
	assert.match(toolResultText(harness.parent, "Agent")[0], /cannot apply keeper's hooks/);
	assert.equal(fake.spawns.length, 0);
	assert.equal(harness.engine.control.conversations.size, 0);
});

for (const [label, args, options] of [
	["hooks", { subagent_type: "keeper" }, { agentFiles: keeper }],
	["backend: in-process", { backend: "in-process" }, {}],
	["no attached backend", {}, { attach: false }],
	["paneDefault off", {}, { paneDefault: false }],
	["a pane child's own launch", {}, { paneChild: true }],
] as const) test(`paneDefault keeps an Agent in-process for ${label}`, { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { description: "Stay in-process", prompt: "Look around", run_in_background: false, ...args } }] } : { text: "Parent done" },
	{ paneDefault: true, ...options });
	await harness.parent.prompt(`Delegate with ${label}`, { source: "extension" });
	assert.equal(fake.spawns.length, 0);
	assert.equal(harness.children.size, 1);
	assert.equal(firstProxy(harness).meta.backend, "in-process");
});

test("pane Agent is refused without an attached Herdr backend", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, launchScript, { attach: false });
	await harness.parent.prompt("Request an unavailable pane", { source: "extension" });
	assert.match(toolResultText(harness.parent, "Agent")[0], /Herdr panes are only available/);
	assert.equal(fake.spawns.length, 0);
	assert.equal(harness.engine.control.conversations.size, 0);
	assert.equal(harness.children.size, 0);
});

for (const [label, extra] of [
	["worktree isolation", { isolation: "worktree" }],
	["fork", { subagent_type: "fork" }],
] as const) test(`pane plus ${label} is refused before any launch or reservation`, { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, ({ index }) => index === 0
		? { tools: [{ name: "Agent", args: { ...assignment, ...extra } }] } : { text: "Combination refused" }, { env: { PI_SUBAGENT_FORK: "1" } });
	await harness.parent.prompt(`Request pane plus ${label}`, { source: "extension" });
	assert.match(toolResultText(harness.parent, "Agent")[0], /run in-process; omit backend\/machine\/runtime/);
	assert.equal(fake.spawns.length, 0);
	assert.equal(harness.engine.control.conversations.size, 0);
	assert.equal(harness.children.size, 0);
});

test("a completion arriving before spawn returns is retained until the engine proxy is associated", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, launchScript);
	fake.completeBeforeSpawnReturns = true;
	await harness.parent.prompt("Launch a fast pane", { source: "extension" });
	await until(() => fake.acknowledgements.length === 1);
	const proxy = firstProxy(harness);
	assert.equal(fake.agents.get("pane-1")?.status, "completed");
	assert.equal(proxy.meta.runs[0].status, "completed", "an early terminal notice must settle the engine run, not be acknowledged as an unrelated result");
	assert.equal(proxy.active, undefined);
	assert.match(proxy.meta.runs[0].resultText!, /Early pane result/);
});

test("Herdr notice remains unacknowledged while root delivery is paused by an open UI prompt", { timeout: 20_000 }, async (t) => {
	const { harness, fake } = await setup(t, launchScript);
	await harness.parent.prompt("Launch a pane before opening a dialog", { source: "extension" });
	harness.engine.notePrompt(true);
	fake.notice("pane-1");
	await until(() => !firstProxy(harness).active);
	// Let the async settlement/acknowledgement path finish before checking its
	// ordering; the root guard must keep both delivery and Herdr receipt pending.
	await new Promise<void>((resolve) => setTimeout(resolve, 50));
	assert.equal(rootNotices(harness).length, 0);
	const acknowledgedBeforeDelivery = [...fake.acknowledgements];
	harness.engine.notePrompt(false);
	await until(() => rootNotices(harness).length === 1 && fake.acknowledgements.length === 1);
	assert.deepEqual(acknowledgedBeforeDelivery, [], "Herdr must retain its notice until the root receives the result");
	assert.equal(fake.acknowledgements[0].rootHasNotice, true);
});

test("userStop during a pending pane spawn forwards cancellation as soon as the authoritative pane id arrives", { timeout: 20_000 }, async t => {
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	// Release before setup's teardown hook, including assertion-failure paths.
	t.after(() => release());
	const { harness, fake } = await setup(t, launchScript);
	fake.spawnGate = gate;
	const prompt = harness.parent.prompt("Launch a pane that is stopped during startup", { source: "extension" });
	await until(() => fake.spawns.length === 1);
	const proxy = firstProxy(harness);
	assert.ok(proxy.active);
	await harness.engine.userStop(proxy.meta.agentId);
	assert.equal(proxy.active?.cancelRequested, "user");
	assert.equal(proxy.meta.stoppedByUser, true);
	assert.deepEqual(fake.cancellations, [], "there is no authoritative pane id to cancel before spawn returns");
	release();
	await prompt;
	await until(() => fake.cancellations.length === 1 && !proxy.active);
	await harness.engine.teardown(proxy.meta.agentId);
	assert.deepEqual(fake.cancellations, ["pane-1"]);
	assert.equal(proxy.meta.herdr?.agentId, "pane-1");
	assert.equal(proxy.meta.runs[0].status, "killed");
	assert.equal(harness.engine.control.activeRuns(), 0);
	assert.equal(harness.children.size, 0);
});

test("a resumed pane emits the new run start and the real activity adapter follows that identity and result", { timeout: 20_000 }, async t => {
	const { harness, fake } = await setup(t, launchScript);
	const changes: { status: string; output: string; newRun: boolean }[] = [];
	const starts: { agentId: string; runId: string }[] = [];
	const adapter = new SubagentAdapter(harness.engine, (entry, newRun) => { changes.push({ status: entry.status, output: entry.output, newRun }); });
	const off = harness.engine.subscribe(event => {
		if (event.type === "run-event" && event.event.type === "started") starts.push({ agentId: event.agentId, runId: event.runId });
	});
	t.after(() => { off(); adapter.dispose(); });
	await harness.parent.prompt("Launch a pane for an activity regression", { source: "extension" });
	const proxy = firstProxy(harness), firstRun = proxy.active!.runId;
	assert.equal(adapter.identity(proxy.meta.agentId)?.runId, firstRun);
	fake.notice("pane-1", "completed", "First pane report");
	await until(() => !proxy.active && changes.at(-1)?.status === "completed");
	await harness.engine.teardown(proxy.meta.agentId);
	assert.match(changes.at(-1)!.output, /First pane report/);
	const beforeResume = changes.length;
	// A reattached activity bar has no row for a pane that was idle when it attached.
	const reattachedRows: { title: string; status: string; output: string; startedAt: number; newRun: boolean }[] = [];
	const reattached = new SubagentAdapter(harness.engine, (entry, newRun) => {
		const { title, status, output, startedAt } = entry;
		reattachedRows.push({ title, status, output, startedAt, newRun });
	});
	t.after(() => reattached.dispose());
	assert.equal(reattached.identity(proxy.meta.agentId), undefined);
	const receipt = await harness.engine.sendMessage({ to: proxy.meta.agentId, message: "Continue in the same pane" }, ROOT_CALLER, "activity-pane-resume");
	assert.equal(receipt.success, true);
	await until(() => fake.resumes.length === 1 && proxy.meta.herdr?.runId === "herdr-run-2" && adapter.identity(proxy.meta.agentId)?.runId === proxy.active?.runId);
	const secondRun = proxy.active!.runId;
	assert.notEqual(secondRun, firstRun);
	assert.ok(starts.some(event => event.agentId === proxy.meta.agentId && event.runId === secondRun), "the adapter receives a started event for the resumed engine run");
	assert.ok(changes.slice(beforeResume).some(entry => entry.newRun && entry.status === "running"));
	assert.equal(changes.at(-1)!.status, "running");
	assert.equal(changes.at(-1)!.output, "", "the old run's output is reset on new-run start");
	assert.equal(reattached.identity(proxy.meta.agentId)?.runId, secondRun, "a resumed pane reappears even without its previous activity row");
	assert.deepEqual(reattachedRows, [{
		title: `${proxy.meta.agentType}: ${proxy.meta.description}`,
		status: "running", output: "", startedAt: proxy.active!.startedAt, newRun: true,
	}]);
	fake.notice("pane-1", "completed", "Second pane report");
	await until(() => !proxy.active && changes.at(-1)?.status === "completed" && reattachedRows.at(-1)?.status === "completed");
	assert.match(reattachedRows.at(-1)!.output, /Second pane report/);
	await harness.engine.teardown(proxy.meta.agentId);
	assert.equal(adapter.identity(proxy.meta.agentId)?.runId, secondRun);
	assert.match(changes.at(-1)!.output, /Second pane report/);
	assert.doesNotMatch(changes.at(-1)!.output, /First pane report/);
	assert.match(proxy.meta.runs[1].resultText!, /Second pane report/);
	assert.equal(fake.spawns.length, 1);
	assert.equal(fake.resumes.length, 1);
});

test("SendMessage to main goes to the launching agent only from a pane child's own conversation", async (t) => {
	const child = await setup(t, () => ({ text: "done" }), { paneChild: true });
	const send = (from: typeof child, queue?: boolean) => from.harness.engine.sendMessage({ to: "main", message: "Contract is ready", queue }, ROOT_CALLER, "call-1");
	assert.deepEqual(await send(child), { success: true, message: "Stored for your parent.", delivery: "main" });
	assert.deepEqual(child.fake.parentMessages, [["call-1", "Contract is ready"]]);
	child.fake.parentRefuses = "This run is over.";
	assert.deepEqual(await send(child), { success: false, message: "This run is over." });
	assert.equal((await send(child, true)).success, false);
	const root = await setup(t, () => ({ text: "done" }));
	assert.match((await send(root)).message, /You are the main conversation/);
	assert.deepEqual(root.fake.parentMessages, []);
});

test("a running pane's message wakes the idle root once, while the pane keeps running", { timeout: 20_000 }, async (t) => {
	const requests: string[] = [];
	const { harness, fake } = await setup(t, ({ index, messages }) => {
		requests.push(JSON.stringify(messages));
		return index === 0 ? { tools: [{ name: "Agent", args: assignment }] } : { text: "Noted" };
	});
	await harness.parent.prompt("Launch it", { source: "extension" });
	const before = requests.length;
	assert.equal(fake.message("pane-1", "run:t1", "Contract is ready"), true);
	assert.equal(fake.message("pane-1", "run:t1", "Contract is ready"), true, "a repeat is stored already");
	await until(() => requests.length === before + 1);
	const from = firstProxy(harness).meta.agentId;
	assert.ok(requests.at(-1)!.includes(`Message from agent ${from}:`), "named by the id SendMessage takes");
	assert.equal(requests.at(-1)!.split("Contract is ready").length, 2);
	assert.ok(firstProxy(harness).active, "the pane still runs");
	await new Promise((done) => setTimeout(done, 200));
	assert.equal(requests.length, before + 1);
});
