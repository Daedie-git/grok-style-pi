import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { claudeAutoModeProblem, handleClaudeHook } from "../src/claude.ts";
import type { HerdrClient } from "../src/client.ts";
import { HerdrRunner, type SpawnRequest } from "../src/runner.ts";
import { sshChannel, workerChannel, type StoreChannelFactory } from "../src/store.ts";

const posix = { skip: process.platform === "win32" && "the fake claude is a shell script" };

// `claude --help` as Claude Code 2.1.358 prints it around the option, and as a CLI from before auto mode would.
const help = (modes: string) => `Usage: claude [options] [command] [prompt]

Options:
  --output-format <format>              Output format (only works with --print):
                                        "text" (default), "json" (single
                                        result), or "stream-json" (realtime
                                        streaming) (choices: "text", "json",
                                        "stream-json")
  --permission-mode <mode>              Permission mode to use for the session
                                        (choices: ${modes})
  --permission-prompts <target>         Who answers permission prompts with
                                        --print: "host" (the SDK host or
                                        --permission-prompt-tool) or "none"
`;
const CURRENT = help(`"acceptEdits", "auto",
                                        "bypassPermissions", "manual",
                                        "dontAsk", "plan"`);
const OLD = help(`"acceptEdits", "bypassPermissions", "default",
                                        "plan"`);

function script(path: string, body: string) {
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
}

/** A home whose installed launcher is a `claude` that prints this help. */
function home(t: TestContext, text: string): string {
	const dir = mkdtempSync(join(tmpdir(), "claude-home-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, ".local", "agent-bin"), { recursive: true });
	writeFileSync(join(dir, "help.txt"), text);
	script(join(dir, ".local", "agent-bin", "claude"), `[ "$1" = --help ] && exec cat '${join(dir, "help.txt")}'; exit 1`);
	return dir;
}

function setEnv(t: TestContext, values: Record<string, string>) {
	const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
	Object.assign(process.env, values);
	t.after(() => {
		for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
	});
}

function fixture(t: TestContext, options: { machine?: string; channel?: StoreChannelFactory } = {}) {
	const root = mkdtempSync(join(tmpdir(), "herdr-claude-mode-"));
	const live = new Map<string, string>();
	const prompts: string[] = [];
	const starts: string[][] = [];
	const open = async ({ name, paneId, args }: { name: string; paneId: string; args: string[] }) => { live.set(name, paneId); starts.push(args); };
	const client = {
		split: async () => ({ paneId: "w1:p2" }),
		createTab: async () => ({ paneId: "w1:p2", tabId: "w1:t2" }),
		startClaude: open,
		promptAgent: async (_name: string, text: string) => { prompts.push(text); },
		closePane: async () => { live.clear(); },
		isAlive: async (name: string) => live.has(name),
		getAgent: async (name: string) => live.has(name) ? { name, paneId: live.get(name) } : undefined,
		listAgents: async () => [...live].map(([name, paneId]) => ({ name, paneId })),
		listPanes: async () => [],
		// A lost pane is an empty shell again, which proves the conversation left it.
		getPane: async (paneId: string) => ({ paneId, plainShell: true }),
		showLabel: async () => {},
	} as unknown as HerdrClient;
	const runner = new HerdrRunner({ root, client, machine: options.machine, channel: options.channel });
	t.after(async () => { await runner.close(); rmSync(root, { recursive: true, force: true }); });
	const request = (subagentType: string): SpawnRequest => ({ runtime: "claude-code", prompt: "Task", description: "Task", subagentType, cwd: root, paneId: "w1:p1", runInBackground: true });
	/** Ends the first run with a saved conversation, loses its pane and reopens it. */
	const reopen = async (agentId: string) => {
		const record = await runner.resolve(agentId);
		const transcript = join(root, `${record.sessionId}.jsonl`);
		writeFileSync(transcript, JSON.stringify({ sessionId: record.sessionId, cwd: root, uuid: "u1", type: "assistant", message: { role: "assistant", content: "done" } }) + "\n");
		const hook = (event: string, data: Record<string, unknown>) => handleClaudeHook(runner.store, record.id, { session_id: record.sessionId!, hook_event_name: event, ...data });
		await hook("UserPromptSubmit", { prompt: prompts.at(-1), transcript_path: transcript });
		await hook("Stop", { last_assistant_message: "done" });
		live.clear();
		return runner.resume(record.id, "Follow up");
	};
	return { root, runner, request, starts, reopen };
}

const mode = (args: string[]) => args.includes("--permission-mode") ? args.slice(args.indexOf("--permission-mode"), args.indexOf("--permission-mode") + 2) : [];

test("Claude children start and reopen in auto mode, limited and unlimited roles alike, and never with a bypass", posix, async (t) => {
	setEnv(t, { HOME: home(t, CURRENT) });
	for (const [role, resolved] of [["reviewer", { allowedTools: ["read"] }], ["implementer", undefined]] as [string, SpawnRequest["resolved"]][]) {
		await t.test(role, async (t) => {
			const f = fixture(t);
			const first = await f.runner.spawn({ ...f.request(role), resolved });
			assert.equal(first.warning, undefined);
			const second = await f.reopen(first.agentId);
			assert.equal(second.warning, undefined);
			assert.equal(f.starts.length, 2);
			assert.deepEqual(f.starts.map((args) => args[0]), ["--session-id", "--resume"]);
			for (const args of f.starts) {
				assert.deepEqual(args.slice(2, 4), ["--permission-mode", "auto"]);
				assert.ok(!args.join(" ").includes("bypass") && !args.join(" ").includes("skip-permissions"));
				assert.equal(args.includes("--tools"), !!resolved, "the role's tool limit is unchanged");
			}
		});
	}
});

test("a Claude CLI without auto mode starts and reopens as before, with a warning", posix, async (t) => {
	setEnv(t, { HOME: home(t, OLD) });
	const f = fixture(t);
	const first = await f.runner.spawn(f.request("reviewer"));
	const second = await f.reopen(first.agentId);
	for (const ref of [first, second]) assert.match(ref.warning!, /did not start in auto mode.*does not offer --permission-mode auto/);
	assert.deepEqual(f.starts.map(mode), [[], []]);
});

test("the CLI that cannot be asked is not given the option", posix, async (t) => {
	const broken = home(t, CURRENT);
	script(join(broken, ".local", "agent-bin", "claude"), "echo nope >&2; exit 2");
	assert.match((await claudeAutoModeProblem({ HOME: broken }))!, /`claude --help` failed: .*nope/s);
	const empty = mkdtempSync(join(tmpdir(), "claude-none-"));
	t.after(() => rmSync(empty, { recursive: true, force: true }));
	assert.match((await claudeAutoModeProblem({ HOME: empty, PATH: empty }))!, /no claude program was found/);
	// Without the launcher, `claude` on PATH is the program a pane starts.
	script(join(empty, "claude"), `cat '${join(broken, "help.txt")}'`);
	assert.equal(await claudeAutoModeProblem({ HOME: empty, PATH: [empty, process.env.PATH].join(delimiter) }), undefined);
});

test("a machine's own CLI decides, not the starter's", posix, async (t) => {
	for (const [label, starter, machine, expected] of [["old machine", CURRENT, OLD, []], ["current machine", OLD, CURRENT, ["--permission-mode", "auto"]]] as const) {
		await t.test(label, async (t) => {
			const remote = home(t, machine);
			const bin = mkdtempSync(join(tmpdir(), "fake-ssh-"));
			t.after(() => rmSync(bin, { recursive: true, force: true }));
			// Runs the command line it is given, as that machine's account would.
			script(join(bin, "ssh"), `for command; do :; done\nHOME='${remote}' exec sh -c "$command"`);
			setEnv(t, { HOME: home(t, starter), PATH: [bin, process.env.PATH].join(delimiter) });
			const root = mkdtempSync(join(tmpdir(), "machine-store-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			const channel = sshChannel({ target: "laptop", node: process.execPath, entry: fileURLToPath(new URL("../src/worker-entry.mjs", import.meta.url)), root });
			const f = fixture(t, { machine: "laptop", channel });
			const ref = await f.runner.spawn(f.request("implementer"));
			assert.deepEqual(f.starts.map(mode), [expected]);
			assert.equal(!!ref.warning, !expected.length);
		});
	}
});

test("a machine whose runner cannot check is named in the warning", posix, async (t) => {
	setEnv(t, { HOME: home(t, CURRENT) });
	const root = mkdtempSync(join(tmpdir(), "old-worker-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const older: StoreChannelFactory = (events) => {
		const channel = workerChannel(root)(events);
		return { ...channel, post: (request) => request.operation === "claudeAutoModeProblem"
			? events.reply({ id: request.id, error: "Unknown Herdr control operation" }) : channel.post(request) };
	};
	const f = fixture(t, { machine: "laptop", channel: older });
	const ref = await f.runner.spawn(f.request("reviewer"));
	assert.match(ref.warning!, /laptop runs a Herdr runner too old to check for it\. Update it there/);
	assert.deepEqual(f.starts.map(mode), [[]]);
});
