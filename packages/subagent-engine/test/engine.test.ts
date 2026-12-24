import assert from "node:assert/strict";
import test from "node:test";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { createSubagentEngine } from "../src/extension.ts";
import { createHarness, toolResultText, until } from "./fixtures/harness.ts";

for (const background of [false, true]) test(`needs_answer ends a ${background ? "background" : "foreground"} run and SendMessage resumes the same child`, { timeout: 20_000 }, async (t) => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const question = "I inspected the files and changed nothing. Should I use option A or option B?";
	let answered = false;
	const seen: string[] = [];
	const harness = await createHarness({
		parent: ({ index, messages }) => {
			if (index === 0) return { tools: [{ name: "Agent", args: { description: "Choose an option", prompt: "Inspect and ask", name: "worker", run_in_background: background, subagent_type: "restricted" } }] };
			if (!answered && JSON.stringify(messages).includes(question)) {
				answered = true;
				return { tools: [{ name: "SendMessage", args: { to: "worker", message: "Use option B." } }] };
			}
			return { text: "Parent waiting" };
		},
		child: () => ({ index, messages }) => {
			seen.push(JSON.stringify(messages));
			return index === 0 ? { tools: [{ name: "needs_answer", args: { question } }] } : { text: "Used option B." };
		},
		agentFiles: { "restricted.md": "---\nname: restricted\ndescription: read only\ntools: [Read]\n---\nInspect only." },
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Go", { source: "extension" });
	await until(() => [...harness.children.keys()].some((id) => {
		const runs = harness.engine.control.get(id)!.meta.runs;
		return runs.length === 2 && runs[1].status === "completed";
	}));
	const [agentId] = harness.children.keys();
	assert.equal(harness.children.size, 1);
	assert.equal(harness.requests.children.get(agentId), 2, "no extra model request after needs_answer");
	assert.deepEqual(harness.engine.control.get(agentId)!.meta.runs.map((run) => run.status), ["needs-answer", "completed"]);
	assert.match(seen[1], /Use option B/);
	assert.doesNotMatch(seen.join(""), /<delegation>/, "read-only children cannot delegate");
	const result = background
		? String((harness.parent.messages.find((message) => (message as { customType?: string }).customType === "subagent-notification") as { content: string }).content)
		: JSON.parse(toolResultText(harness.parent, "Agent")[0])[0].text;
	assert.ok(result.startsWith(question));
	assert.match(result, /Reply with SendMessage.*resume the same child/);
});

test("forks inherit parent model and effort despite configured defaults and do not register needs_answer", { timeout: 20_000 }, async (t) => {
	const harness = await createHarness({
		env: { PI_SUBAGENT_FORK: "1" },
		agentDefaults: { fork: { model: "not-a-real-provider/not-a-model", effort: "low" } },
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Fork check", prompt: "Report once", subagent_type: "fork", run_in_background: false } }] } : { text: "Done" },
		child: () => () => ({ text: "Fork report" }),
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Go", { source: "extension" });
	assert.equal(harness.children.size, 1);
	for (const child of harness.children.values()) {
		assert.ok(!child.getAllTools().some((tool) => tool.name === "needs_answer"));
		assert.equal(child.model?.id, harness.parent.model?.id);
		assert.equal(child.model?.provider, harness.parent.model?.provider);
		assert.equal(child.thinkingLevel, harness.parent.thinkingLevel);
	}
});

test("compatibility aliases are opt-in for the parent and its foreground child", { timeout: 20_000 }, async (t) => {
	const harness = await createHarness({
		env: { PI_SUBAGENT_ALIASES: "1" },
		parent: ({ index }) => {
			if (index === 0) return { tools: [{ name: "Agent", args: { name: "worker", description: "Check", prompt: "Check", run_in_background: false } }] };
			if (index === 1) return { tools: [{ name: "get_subagent_result", args: { agent_id: "worker", wait: true } }] };
			return { text: "Done" };
		},
		child: () => () => ({ text: "Retained report" }),
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Check", { source: "extension" });
	assert.match(toolResultText(harness.parent, "get_subagent_result")[0], /Retained report/);
	for (const session of [harness.parent, ...harness.children.values()]) {
		for (const name of ["get_subagent_result", "steer_subagent"]) assert.ok(session.getActiveToolNames().includes(name));
	}
});

test("foreground Agent returns the child's report to the parent tool call", { timeout: 20_000 }, async (t) => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const harness = await createHarness({
		parent: ({ index }) => index === 0
			? { tools: [{ name: "Agent", args: { description: "Find the thing", prompt: "Look for X", run_in_background: false } }] }
			: { text: "Parent done" },
		child: () => () => ({ text: "Child found X in src/x.ts" }),
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Delegate", { source: "extension" });
	const results = toolResultText(harness.parent, "Agent");
	assert.equal(results.length, 1);
	assert.match(results[0], /Child found X in src\/x\.ts/);
	assert.equal(harness.children.size, 1);
});

test("background Agent returns at once and its completion wakes the idle parent", { timeout: 20_000 }, async (t) => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const harness = await createHarness({
		parent: ({ index }) => index === 0
			? { tools: [{ name: "Agent", args: { description: "Background research", prompt: "Research Y" } }] }
			: { text: `Parent turn ${index}` },
		child: () => () => ({ wait: gate, then: { text: "Y is in lib/y.ts" } }),
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Delegate in background", { source: "extension" });
	const launch = toolResultText(harness.parent, "Agent");
	assert.match(launch[0], /SendMessage|notif/i);
	assert.equal(harness.requests.parent, 2);
	release();
	await until(() => harness.parent.messages.some((message) => (message as { customType?: string }).customType === "subagent-notification"));
	await until(() => harness.requests.parent >= 3);
	const notice = harness.parent.messages.find((message) => (message as { customType?: string }).customType === "subagent-notification") as { content: string };
	assert.match(String(notice.content), /Y is in lib\/y\.ts/);
});

test("yield with no ready report leaves Pi idle, accepts a user prompt, and wakes on completion", { timeout: 20_000 }, async t => {
	let release!: () => void;
	const worker = new Promise<void>(resolve => { release = resolve; });
	const requests: string[] = [];
	const h = await createHarness({
		parent: ({ index, messages }) => {
			requests.push(JSON.stringify(messages));
			if (index === 0) return { tools: [{ name: "Agent", args: { description: "Research", prompt: "Check" } }] };
			if (index === 1) return { tools: [{ name: "YieldToAgents", args: {} }] };
			return { text: "Done" };
		},
		child: () => () => ({ wait: worker, then: { text: "late-report" } }),
	});
	t.after(() => { release(); return h.close(); });
	await h.parent.prompt("Delegate", { source: "extension" });
	assert.equal(requests.length, 2);
	assert.equal(h.parent.isStreaming, false);
	await h.parent.prompt("Separate user question");
	assert.match(requests[2], /Separate user question/);
	release();
	await until(() => requests.length === 4 && !h.parent.isStreaming);
	assert.match(requests[3], /late-report/);
	assert.equal(h.engine.hasPendingRootInput(), false);
});

for (const enabled of [true, false]) test(`uncollected reports reach the root ${enabled ? "at settlement" : "after a tool round without YieldToAgents"}`, async t => {
	const requests: string[] = [];
	const h = await createHarness({
		parent: ({ index, messages }) => {
			requests.push(JSON.stringify(messages));
			if (index === 0) {
				h.engine.recordWorkflowCompletion({ taskId: "task", runId: "run", name: "check", status: "completed", journalFile: "journal",
					result: { status: "completed", result: "workflow-verdict", agentCount: 1, failures: [], logs: [], durationMs: 1 } });
				return { tools: [{ name: "TaskList", args: {} }] };
			}
			return { text: "Done" };
		},
		child: () => () => ({ text: "unused" }),
	});
	t.after(() => h.close());
	if (!enabled) h.parent.setActiveToolsByName(h.parent.getActiveToolNames().filter(name => name !== "YieldToAgents"));
	await h.parent.prompt("Work", { source: "extension" });
	assert.equal(requests.length, enabled ? 3 : 2);
	assert.equal(requests.filter(request => request.includes("workflow-verdict")).length, 1);
	assert.match(requests.at(-1)!, /workflow-verdict/);
});

test("a yield batched with another tool collects reports without ending the turn", async t => {
	const requests: string[] = [];
	const h = await createHarness({
		parent: ({ index, messages }) => {
			requests.push(JSON.stringify(messages));
			if (index === 0) {
				h.engine.recordWorkflowCompletion({ taskId: "task", runId: "run", name: "check", status: "completed", journalFile: "journal",
					result: { status: "completed", result: "mixed-verdict", agentCount: 1, failures: [], logs: [], durationMs: 1 } });
				return { tools: [{ name: "YieldToAgents", args: {} }, { name: "TaskList", args: {} }] };
			}
			return { text: "Done" };
		},
		child: () => () => ({ text: "unused" }),
	});
	t.after(() => h.close());
	await h.parent.prompt("Collect", { source: "extension" });
	assert.equal(requests.length, 2);
	assert.match(requests[1], /mixed-verdict/);
	assert.equal(toolResultText(h.parent, "TaskList").length, 1);
});

test("an empty yield without outstanding work does not strand the coordinator", async t => {
	const h = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "YieldToAgents", args: {} }] } : { text: "Nothing left" },
		child: () => () => ({ text: "unused" }),
	});
	t.after(() => h.close());
	await h.parent.prompt("Check", { source: "extension" });
	assert.equal(h.requests.parent, 2);
	assert.equal(h.parent.getLastAssistantText(), "Nothing left");
});

test("maxTurns ends a tool loop after the last allowed batch without another model request", { timeout: 20_000 }, async (t) => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const harness = await createHarness({
		parent: ({ index }) => index === 0
			? { tools: [{ name: "Agent", args: { description: "Loop forever", prompt: "Keep listing", subagent_type: "looper", run_in_background: false } }] }
			: { text: "ok" },
		child: () => () => ({ tools: [{ name: "ls", args: { path: "." } }] }),
		agentFiles: { "looper.md": "---\nname: looper\ndescription: loops\nmaxTurns: 2\n---\nLoop." },
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Go", { source: "extension" });
	const [childId] = [...harness.children.keys()];
	assert.equal(harness.requests.children.get(childId), 2);
	assert.match(toolResultText(harness.parent, "Agent")[0], /turn/i);
});

test("SendMessage steers a running agent and resumes a finished one with the same identity", { timeout: 20_000 }, async (t) => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
	const seen: string[] = [];
	const harness = await createHarness({
		parent: ({ index }) => {
			if (index === 0) return { tools: [{ name: "Agent", args: { description: "Worker", prompt: "Start", name: "worker" } }] };
			if (index === 1) return { tools: [{ name: "SendMessage", args: { to: "worker", message: "Also check Z" } }] };
			return { text: `parent ${index}` };
		},
		child: () => ({ index, messages }) => {
			seen.push(JSON.stringify(messages.at(-1)));
			if (index === 0) return { tools: [{ name: "ls", args: { path: "." } }] };
			if (index === 1) return { wait: firstGate, then: { text: "first report" } };
			return { text: `report ${index}` };
		},
	});
	t.after(() => harness.close());
	const prompt = harness.parent.prompt("Go", { source: "extension" });
	await until(() => toolResultText(harness.parent, "SendMessage").length === 1);
	assert.match(toolResultText(harness.parent, "SendMessage")[0], /Queued for the agent's next tool round/);
	releaseFirst();
	await prompt;
	const agentId = [...harness.children.keys()][0];
	await until(() => harness.engine.control.get(agentId)?.active === undefined);
	assert.equal(harness.children.size, 1, "same agent identity, no replacement child");
	assert.ok(seen.some((entry) => entry.includes("Also check Z")), "the steering message reached a child request");
	assert.deepEqual(harness.engine.inbox(agentId).all().map((envelope) => envelope.state), ["included"]);
});

test("SendMessage to a finished agent resumes the same conversation in a new run", { timeout: 20_000 }, async (t) => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const childSeen: string[] = [];
	const childPrompts: string[] = [];
	let agentId = "";
	const harness = await createHarness({
		parent: ({ index, messages }) => {
			if (index === 0) return { tools: [{ name: "Agent", args: { description: "Worker", prompt: "Count files", run_in_background: false } }] };
			if (index === 1) {
				agentId = /agentId: (a[a-f0-9]+)/.exec(JSON.stringify(messages))?.[1] ?? "";
				return { tools: [{ name: "SendMessage", args: { to: agentId, message: "Now count directories" } }] };
			}
			return { text: `parent ${index}` };
		},
		child: () => ({ index, messages }) => {
			childSeen.push(JSON.stringify(messages));
			childPrompts.push(getCurrentSystemPrompt(messages as { role: string }[]));
			return { text: index === 0 ? "3 files" : "2 directories" };
		},
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Go", { source: "extension" });
	assert.match(toolResultText(harness.parent, "SendMessage")[0], /resuming/);
	await until(() => harness.parent.messages.some((message) => /2 directories/.test(JSON.stringify(message))), 10_000);
	assert.equal(harness.children.size, 1);
	assert.match(childSeen[1], /3 files/, "the resumed run keeps the earlier conversation");
	assert.equal(childPrompts[1].match(/Delegation policy/g)?.length, 1);
	assert.equal(childSeen[1].match(/Available agent types/g)?.length, 1);
	const runs = harness.engine.control.get(agentId)!.meta.runs;
	assert.deepEqual(runs.map((run) => [run.invocation, run.status]), [["spawn", "completed"], ["continue", "completed"]]);
});

test("TaskStop from the main conversation stops a running background agent", { timeout: 20_000 }, async (t) => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const never = new Promise<void>(() => {});
	let agentId = "";
	const harness = await createHarness({
		parent: ({ index, messages }) => {
			if (index === 0) return { tools: [{ name: "Agent", args: { description: "Slow", prompt: "Wait" } }] };
			if (index === 1) {
				agentId = /agentId=\\?"(a[a-f0-9]+)/.exec(JSON.stringify(messages))?.[1] ?? "";
				return { tools: [{ name: "TaskStop", args: { task_id: agentId } }] };
			}
			return { text: "stopped" };
		},
		child: () => () => ({ wait: never, then: { text: "never" } }),
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Go", { source: "extension" });
	assert.match(toolResultText(harness.parent, "TaskStop")[0], /Stopping/);
	await until(() => harness.engine.control.get(agentId)?.active === undefined);
	const summary = harness.engine.control.get(agentId)!.meta.runs[0];
	assert.equal(summary.status, "killed");
	assert.equal(summary.killedBy, "parent");
});

test("admission refuses rather than queues at the concurrency limit, and depth is capped", { timeout: 20_000 }, async (t) => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const never = new Promise<void>(() => {});
	const harness = await createHarness({
		env: { PI_MAX_CONCURRENT_SUBAGENTS: "1" },
		parent: ({ index }) => index === 0
			? { tools: [
				{ name: "Agent", args: { description: "One", prompt: "a" } },
				{ name: "Agent", args: { description: "Two", prompt: "b" } },
			] }
			: { text: "done" },
		child: () => () => ({ wait: never, then: { text: "x" } }),
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Go", { source: "extension" });
	const results = toolResultText(harness.parent, "Agent");
	assert.equal(results.length, 2);
	assert.equal(results.filter((text) => /Too many subagents/.test(text)).length, 1);
	assert.equal(harness.engine.control.activeRuns(), 1);
});

test("an earlier forced system prompt retains explicit-only delegation guidance", async (t) => {
	let head: unknown;
	const harness = await createHarness({
		env: { PI_SUBAGENT_AUTONOMY: "explicit" },
		install: (options) => (pi) => {
			pi.on("before_agent_start", () => ({ systemPrompt: "Prior instructions" }));
			return createSubagentEngine(options)(pi);
		},
		parent: ({ messages }) => { head = messages[0]; return { text: "ok" }; },
		child: () => () => ({ text: "unused" }),
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Check guidance", { source: "extension" });
	assert.match((head as { content: string }).content, /^Prior instructions\n\nDelegation policy[\s\S]*Delegate only when the user explicitly requests/);
});

for (const start of ["idle notification", "early enable", "late enable", "late forced prompt"] as const) {
	test(`explicit-only guard follows the callable Agent declaration: ${start}`, async (t) => {
		let notify!: () => void;
		let active: string[] = [];
		const requests: { role: string }[][] = [];
		const harness = await createHarness({
			env: { PI_SUBAGENT_AUTONOMY: "explicit" },
			install: options => async pi => {
				notify = () => pi.sendMessage({ customType: "notify", content: "hi", display: false }, { triggerTurn: true });
				const enable = () => { if (active.length) pi.setActiveTools(active); };
				if (start === "early enable") pi.on("before_agent_start", enable);
				await createSubagentEngine(options)(pi);
				if (start === "late enable") pi.on("before_agent_start", enable);
				if (start === "late forced prompt") pi.on("before_agent_start", () => ({ systemPrompt: "Replacement" }));
			},
			parent: ({ messages }) => { requests.push(messages as { role: string }[]); return { text: "ok" }; },
			child: () => () => ({ text: "unused" }),
		});
		t.after(() => harness.close());
		if (start === "idle notification") {
			notify();
			await until(() => requests.length > 0 && !harness.parent.isStreaming);
		} else {
			if (start !== "late forced prompt") {
				const all = harness.parent.getActiveToolNames();
				harness.parent.setActiveToolsByName(["ls"]);
				await harness.parent.prompt("Restricted");
				assert.doesNotMatch(JSON.stringify(requests[0]), /Delegate only when|Delegation policy|Available agent types/);
				active = all;
			}
			await harness.parent.prompt("Now enabled");
		}
		const request = requests.at(-1)!;
		const agent = getCurrentTools(request).find(tool => tool.name === "Agent");
		assert.ok(agent);
		assert.match(agent.description, /Delegate only when the user explicitly requests agents or names an offered agent type/);
		assert.doesNotMatch(agent.description, /Delegation heuristics|known-file or known-symbol/);
		assert.match(JSON.stringify(request), /Available agent types/);
	});
}

test("a delegating child gets structured guidance and only its granted agent types", async (t) => {
	let request: unknown[] = [];
	const harness = await createHarness({
		agentFiles: { "limited.md": "---\nname: limited\ndescription: Explore only\ntools: [Agent(Explore)]\n---\nInspect only." },
		env: { PI_SUBAGENT_AUTONOMY: "explicit" },
		parent: ({ index }) => index === 0
			? { tools: [{ name: "Agent", args: { description: "Inspect", prompt: "Check", subagent_type: "limited", run_in_background: false } }] }
			: { text: "done" },
		child: () => ({ messages }) => { request = messages; return { text: "ok" }; },
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Launch limited", { source: "extension" });
	const head = request[0] as { sections?: { delegation?: string } };
	assert.match(head.sections?.delegation ?? "", /Delegate only when the user explicitly requests/);
	assert.doesNotMatch(JSON.stringify(request), /A fork inherits|prefer an offered fork|more than 3 queries/);
	assert.match(JSON.stringify(request[1]), /explore:/);
	assert.doesNotMatch(JSON.stringify(request[1]), /general-purpose:|review:/);
});

test("a live tool restriction suppresses delegation until enabled and retracts earlier offers", async (t) => {
	const requests: { role: string }[][] = [];
	let restricted = true;
	const harness = await createHarness({
		install: options => pi => {
			// Herdr pane restrictions are applied before the engine's handler, not at registration.
			pi.on("before_agent_start", () => {
				if (restricted) pi.setActiveTools(pi.getActiveTools().filter(name => name !== "Agent"));
			});
			return createSubagentEngine(options)(pi);
		},
		parent: ({ messages }) => { requests.push(messages as { role: string }[]); return { text: "ok" }; },
		child: () => () => ({ text: "unused" }),
	});
	t.after(() => harness.close());
	const active = harness.parent.getActiveToolNames();
	await harness.parent.prompt("Restricted");
	assert.doesNotMatch(JSON.stringify(requests[0]), /Delegation policy|Available agent types|Agent type changes/);
	restricted = false;
	harness.parent.setActiveToolsByName(active);
	await harness.parent.prompt("Enabled");
	assert.match(getCurrentSystemPrompt(requests[1]), /Delegation policy/);
	assert.match(JSON.stringify(requests[1]), /Available agent types/);
	const agent = getCurrentTools(requests[1]).find(tool => tool.name === "Agent")!;
	assert.doesNotMatch(agent.description, /Delegation heuristics|prefer an offered fork/);
	assert.match(agent.description, /batch Agent calls/);
	const { prompt, run_in_background } = (agent.parameters as { properties: Record<string, { description: string }> }).properties;
	assert.match(prompt.description, /no parent conversation.*what you ruled out/);
	assert.match(run_in_background.description, /no useful independent work remains/);
	restricted = true;
	await harness.parent.prompt("Restricted again");
	assert.doesNotMatch(getCurrentSystemPrompt(requests[2]), /Delegation policy/);
	assert.match(JSON.stringify(requests[2]), /Removed; no longer executable:/);
});

test("committing a listing and changing tools preserve the first request's prompt and input order", async (t) => {
	type Message = { role: string; sections?: { delegation?: string }; content: unknown; toolsRemoved?: { name: string }[] };
	const requests: Message[][] = [];
	const harness = await createHarness({
		parent: ({ messages }) => {
			requests.push(messages as Message[]);
			return { text: "ok" };
		},
		child: () => () => ({ text: "unused" }),
	});
	t.after(() => harness.close());
	await harness.parent.prompt("First request", { source: "extension" });
	harness.parent.setActiveToolsByName(harness.parent.getActiveToolNames().filter((name) => name !== "read"));
	await harness.parent.prompt("Second request", { source: "extension" });
	const [first, second] = requests;
	assert.match(first[0].sections?.delegation ?? "", /Delegation policy/);
	assert.match(JSON.stringify(first[1].content), /Available agent types/);
	assert.match(JSON.stringify(first[2].content), /First request/);
	assert.deepEqual(second[0], first[0]);
	// Pi stamps the persisted custom message at commit, not at projection.
	const inputs = (messages: Message[]) => messages.slice(1, 3).map(({ role, content }) => ({ role, content }));
	assert.deepEqual(inputs(second), inputs(first));
	assert.ok(second.slice(first.length).some((message) => message.toolsRemoved?.some((tool) => tool.name === "read")));
});

test("the listing is committed with the prompt, so the reply or its error stays the last message", async (t) => {
	const harness = await createHarness({ parent: () => ({ text: "The answer" }), child: () => () => ({ text: "unused" }) });
	t.after(() => harness.close());
	await harness.parent.prompt("Question", { source: "extension" });
	const roles = harness.parent.messages.filter((message) => message.role !== "system").map((message) => (message as { customType?: string }).customType ?? message.role);
	assert.deepEqual(roles, ["user", "agent-listing", "assistant"]);
});

test("agent listing reaches each request once, persists, and later definitions arrive as deltas", { timeout: 20_000 }, async (t) => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const seen: string[] = [];
	const harness = await createHarness({
		parent: ({ messages }) => {
			seen.push(JSON.stringify(messages));
			return { text: "ok" };
		},
		child: () => () => ({ text: "unused" }),
	});
	t.after(() => harness.close());
	await harness.parent.prompt("First", { source: "extension" });
	assert.match(seen[0], /Available agent types/);
	assert.match(seen[0], /explore/);
	assert.equal((seen[0].match(/Available agent types/g) ?? []).length, 1);
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	mkdirSync(join(harness.root, "agent", "agents"), { recursive: true });
	writeFileSync(join(harness.root, "agent", "agents", "auditor.md"), "---\nname: auditor\ndescription: Audits configs\n---\nAudit.");
	await new Promise((resolve) => setTimeout(resolve, 2100));
	await harness.parent.prompt("Second", { source: "extension" });
	const second = seen.at(-1)!;
	assert.equal((second.match(/Available agent types/g) ?? []).length, 1, "the initial listing is not repeated");
	assert.match(second, /Agent type changes/);
	assert.match(second, /auditor: Audits configs/);
	const persisted = harness.parent.sessionManager.getEntries().filter((entry) => (entry as { customType?: string }).customType === "agent-listing");
	assert.equal(persisted.length, 2);
});

test("an explicitly requested model that is unavailable refuses the launch instead of running another model", { timeout: 20_000 }, async (t) => {
	const harness = await createHarness({
		parent: ({ index }) => index === 0
			? { tools: [{ name: "Agent", args: { description: "Review", prompt: "Review X", subagent_type: "review", model: "openai/gpt-9-9", run_in_background: false } }] }
			: { text: "Parent done" },
		child: () => () => ({ text: "should not run" }),
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Delegate", { source: "extension" });
	const [result] = toolResultText(harness.parent, "Agent");
	assert.match(result, /Model openai\/gpt-9-9 is not available here\. Available: .*anthropic\/claude-(opus|sonnet)-5-5/);
	assert.doesNotMatch(result, /claude-sonnet-4-5/);
	assert.equal(harness.children.size, 0);
});

test("in-process agents refuse Claude models outside the default list", { timeout: 20_000 }, async (t) => {
	const harness = await createHarness({
		parent: ({ index }) => index === 0
			? { tools: [{ name: "Agent", args: { description: "Review", prompt: "Review X", model: "anthropic/claude-sonnet-4-5", run_in_background: false } }] }
			: { text: "Parent done" },
		child: () => () => ({ text: "should not run" }),
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Delegate", { source: "extension" });
	assert.match(toolResultText(harness.parent, "Agent")[0], /not allowed; Claude subagents run claude-opus-5-6 or claude-opus-5-5 or claude-sonnet-5-5/);
	assert.equal(harness.children.size, 0);
});

test("model policy checks the winning source: an allowed override beats a refused default, and forced aliases follow claudeModels", { timeout: 20_000 }, async (t) => {
	const harness = await createHarness({
		agentDefaults: { review: { model: "anthropic/claude-opus-4-5" } },
		parent: ({ index }) => index === 0
			? { tools: [{ name: "Agent", args: { description: "Review", prompt: "Review X", subagent_type: "review", model: "anthropic/claude-sonnet-5-5", run_in_background: false } }] }
			: { text: "Parent done" },
		child: () => () => ({ text: "reviewed" }),
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Delegate", { source: "extension" });
	assert.equal([...harness.children.values()][0].model?.id, "claude-sonnet-5-5");

	const forced = await createHarness({
		env: { PI_SUBAGENT_MODEL_FORCE: "opus" }, claudeModels: ["claude-opus-4-5"],
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Work", prompt: "Do X", run_in_background: false } }] } : { text: "Parent done" },
		child: () => () => ({ text: "done" }),
	});
	t.after(() => forced.close());
	await forced.parent.prompt("Delegate", { source: "extension" });
	assert.equal([...forced.children.values()][0].model?.id, "claude-opus-4-5");
});

test("an unavailable forced model refuses the launch", { timeout: 20_000 }, async (t) => {
	const harness = await createHarness({
		env: { PI_SUBAGENT_MODEL_FORCE: "openai/gpt-9-9" },
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Work", prompt: "Do X", run_in_background: false } }] } : { text: "Parent done" },
		child: () => () => ({ text: "should not run" }),
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Delegate", { source: "extension" });
	assert.match(toolResultText(harness.parent, "Agent")[0], /Model openai\/gpt-9-9 is not available here/);
	assert.equal(harness.children.size, 0);
});

test("SendMessage refuses to resume an agent whose model was removed from claudeModels", { timeout: 20_000 }, async (t) => {
	let agentId = "";
	const harness = await createHarness({
		parent: ({ index, messages }) => {
			if (index === 0) return { tools: [{ name: "Agent", args: { description: "Worker", prompt: "Count files", model: "anthropic/claude-sonnet-5-5", run_in_background: false } }] };
			if (index === 1) {
				agentId = /agentId: (a[a-f0-9]+)/.exec(JSON.stringify(messages))?.[1] ?? "";
				(harness.engine as unknown as { deps: { claudeModels?: string[] } }).deps.claudeModels = ["claude-opus-5-5"];
				return { tools: [{ name: "SendMessage", args: { to: agentId, message: "Now count directories" } }] };
			}
			return { text: `parent ${index}` };
		},
		child: () => () => ({ text: "3 files" }),
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Go", { source: "extension" });
	assert.match(toolResultText(harness.parent, "SendMessage")[0], /claude-sonnet-5-5 is not allowed.*Start a new agent/);
	assert.equal(harness.engine.control.get(agentId)!.meta.runs.length, 1);
});

for (const [type, summaries] of [["general-purpose", 1], ["review", 0]] as const) test(`an in-process ${type} child ${summaries ? "summarises at the child limit and finishes its task" : "keeps the user's own limit"}`, { timeout: 20_000 }, async (t) => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const compactions: unknown[] = [];
	const harness = await createHarness({
		parent: ({ index }) => index === 0
			? { tools: [{ name: "Agent", args: { description: "Work", prompt: "Work", subagent_type: type, run_in_background: false } }] }
			: { text: "Done" },
		child: (_id, session) => {
			session.subscribe((event) => { if (event.type === "compaction_end") compactions.push(event.result?.summary); });
			const step = (tokens: number, text: string) => ({ tools: [{ name: "ls", args: {} }], tokens, text });
			return ({ index, messages }) => index === 0 ? step(60_000, "x".repeat(120_000))
				: index === 1 ? step(101_000, "Nearly there")
				: index === 2 && summaries ? { text: "Summary of the work" }
				: { text: `Finished; summary present: ${JSON.stringify(messages).includes("Summary of the work")}` };
		},
	});
	t.after(() => harness.close());
	await harness.parent.prompt("Go", { source: "extension" });
	assert.equal(compactions.length, summaries);
	for (const summary of compactions) assert.match(String(summary), /Summary of the work/);
	assert.match(toolResultText(harness.parent, "Agent")[0], new RegExp(`Finished; summary present: ${summaries === 1}`));
});

test("a resumed in-process child that summarises still returns its report and tool counts", { timeout: 20_000 }, async (t) => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const step = (tokens: number, text: string) => ({ tools: [{ name: "ls", args: {} }], tokens, text });
	const script = [step(10, "a"), step(10, "b"), step(10, "c"), { text: "FIRST REPORT" },
		step(60_000, "x".repeat(120_000)), step(101_000, "Nearly there"), { text: "SECOND REPORT" }];
	let summaries = 0;
	let next = 0;
	const harness = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Work", prompt: "Work", name: "worker", run_in_background: false } }] }
			: index === 1 ? { tools: [{ name: "SendMessage", args: { to: "worker", message: "Go on." } }] }
			: { text: "Done" },
		child: (_id, session) => {
			session.subscribe((event) => { if (event.type === "compaction_end" && event.result) summaries++; });
			// Pi may write one summary with two requests.
			return ({ messages }) => /<conversation>|# Conversation/.test(JSON.stringify(messages)) ? { text: "Summary of the work" } : script[next++];
		},
	});
	t.after(() => harness.close());
	const outcomes: { status: string; resultText: string; toolUses: number }[] = [];
	t.after(harness.engine.subscribe((event) => {
		if (event.type === "settled") outcomes.push({ status: event.outcome.status, resultText: event.outcome.resultText, toolUses: event.outcome.toolStats.toolUses });
	}));
	await harness.parent.prompt("Go", { source: "extension" });
	await until(() => outcomes.length === 2);
	assert.equal(summaries, 1);
	assert.deepEqual(outcomes, [
		{ status: "completed", resultText: "FIRST REPORT", toolUses: 3 },
		{ status: "completed", resultText: "SECOND REPORT", toolUses: 2 },
	]);
});

test("an attempt that Pi repeats is not counted in the run's result", { timeout: 20_000 }, async (t) => {
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Network access forbidden"); });
	const harness = await createHarness({
		parent: ({ index }) => index === 0 ? { tools: [{ name: "Agent", args: { description: "Work", prompt: "Work", run_in_background: false } }] } : { text: "Done" },
		child: (_id, session) => {
			session.settingsManager.applyOverrides({ retry: { enabled: true, baseDelayMs: 1 } });
			return ({ index }) => index === 0 ? { error: "overloaded_error", tools: [{ name: "ls", args: {} }] } : { text: "Report" };
		},
	});
	t.after(() => harness.close());
	const outcomes: unknown[] = [];
	t.after(harness.engine.subscribe((event) => { if (event.type === "settled") outcomes.push([event.outcome.status, event.outcome.resultText, event.outcome.toolStats.toolUses]); }));
	await harness.parent.prompt("Go", { source: "extension" });
	assert.deepEqual(outcomes, [["completed", "Report", 0]]);
});
