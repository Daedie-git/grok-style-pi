import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import fs, { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HerdrCliError, type HerdrAgentRef, type HerdrClient } from "herdr-runner/client.ts";
import { createHerdrSubagents } from "../src/herdr/extension.ts";
import { createHcCli, HC_ACTIVE_PANES_LABEL, HC_AGENT_LABEL, HC_SESSION_LABEL, HcError, hcConnect, hcCoreId, hcRef, hcSession, hcSessionTag, hcTerminalName, listHcMachines, type HcCall, type HcFocus } from "herdr-runner/hc.ts";
import { hostPaneId, terminalHost } from "herdr-runner/host.ts";
import { HerdrRunner } from "herdr-runner/runner.ts";
import type { ChildBinding } from "herdr-runner/store.ts";

interface Terminal {
	address: string;
	state: "live" | "finished";
	name: string | null;
	pid: number;
	argv: string[];
	cwd: string;
	labels: Record<string, string>;
	foreground: { pid: number; name: string; argv: string[]; cwd: string } | null;
	status: { app: string; state: string } | null;
}

/** An hc core: terminals on this machine and others, answering the API calls the client makes. */
function fakeHc(options: { onRun?: (terminal: Terminal) => Promise<void> } = {}) {
	const terminals = new Map<string, Terminal>();
	const calls: { method: string; params: Record<string, any>; anonymous?: boolean }[] = [];
	const machines = new Map([["hermes", "connected"]]);
	let sequence = 1;
	let pid = 1000;
	const find = (address: string) => {
		const terminal = terminals.get(address);
		if (!terminal) throw new HcError(`no terminal "${address}"`, "not_found");
		return terminal;
	};
	const add = (address: string, extra: Partial<Terminal> = {}): Terminal => {
		const terminal: Terminal = { address, state: "live", name: null, pid: ++pid, argv: ["bash"], cwd: "/", labels: {}, foreground: null, status: null, ...extra };
		terminal.foreground ??= { pid: terminal.pid, name: terminal.argv[0], argv: terminal.argv, cwd: terminal.cwd };
		terminals.set(address, terminal);
		return terminal;
	};
	const call: HcCall = async (method, raw, callOptions) => {
		const params = raw as Record<string, any>;
		calls.push({ method, params: structuredClone(params), anonymous: callOptions?.anonymous });
		switch (method) {
			case "terminal.run": {
				const name = params.name as string | undefined;
				if (name && [...terminals.values()].some((item) => item.state === "live" && item.name === name)) throw new HcError(`a live terminal is already named "${name}"`, "name_taken");
				const argv = params.argv as string[];
				const terminal = add(`${params.on ? `${params.on}/` : ""}t${++sequence}`, {
					name: name ?? null, argv, cwd: params.cwd as string, labels: { ...params.labels as Record<string, string> },
					status: { app: basename(argv[0]) === "claude" ? "claude-code" : "pi", state: "idle" },
				});
				await options.onRun?.(terminal);
				return structuredClone(terminal);
			}
			case "terminal.list": {
				const labels = Object.entries((params.labels ?? {}) as Record<string, string>);
				return { terminals: structuredClone([...terminals.values()].filter((item) => (params.all || item.state === "live")
					// An unreachable machine's terminals are left out of the listing.
					&& !(item.address.includes("/") && machines.get(item.address.split("/")[0]) !== "connected")
					&& labels.every(([key, value]) => item.labels[key] === value))), machines: [...machines].map(([name, state]) => ({ name, state })), hidden_finished: 0 };
			}
			case "terminal.get": return structuredClone(find(params.terminal));
			case "terminal.kill": {
				const terminal = find(params.terminal);
				Object.assign(terminal, { state: "finished", foreground: null, status: null });
				return structuredClone(terminal);
			}
			case "terminal.rm": {
				if (find(params.terminal).state !== "finished") throw new HcError("still live", "live");
				terminals.delete(params.terminal);
				return { removed: params.terminal };
			}
			case "terminal.send": find(params.terminal); return { started: null, status: null, turn: 0 };
			case "terminal.label": {
				const terminal = find(params.terminal);
				for (const [key, value] of Object.entries(params.labels as Record<string, string>)) {
					if (value) terminal.labels[key] = value;
					else delete terminal.labels[key];
				}
				return structuredClone(terminal);
			}
			case "server.status": return { core: { id: "core-a", name: "desk" }, version: "0.1.19" };
			case "machine.list": return { machines: [{ id: "8b8d", name: "hermes", target: "hermes-cloud", state: "connected", session: "work" }] };
			default: throw new Error(`Unexpected hc call ${method}`);
		}
	};
	return { call, calls, terminals, machines, add, runs: () => calls.filter((item) => item.method === "terminal.run") };
}

test("the innermost terminal host wins and HERDR_SUBAGENTS_HOST picks a present one", () => {
	assert.equal(terminalHost({}), undefined);
	assert.equal(terminalHost({ HERDR_ENV: "1" }), "herdr");
	assert.equal(terminalHost({ HC_TERMINAL_ID: "t7" }), "hc");
	// A herdr TUI started inside an app terminal.
	assert.equal(terminalHost({ HC_TERMINAL_ID: "t7", HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" }), "herdr");
	assert.equal(terminalHost({ HC_TERMINAL_ID: "t7", HERDR_ENV: "1" }), "hc");
	assert.equal(terminalHost({ HC_TERMINAL_ID: "t7", HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SUBAGENTS_HOST: "hc" }), "hc");
	assert.equal(terminalHost({ HC_TERMINAL_ID: "t7", HERDR_SUBAGENTS_HOST: "herdr" }), undefined);
	assert.equal(terminalHost({ HERDR_ENV: "1", HERDR_SUBAGENTS_HOST: "hc" }), undefined);
	assert.equal(hostPaneId({ HC_TERMINAL_ID: "t7", HERDR_PANE_ID: "w1:p1" }, "hc"), "t7");
	assert.equal(hostPaneId({ HC_TERMINAL_ID: "t7", HERDR_PANE_ID: "w1:p1" }, "herdr"), "w1:p1");
});

test("app rows name the machine, then the role, within hc's name rules", () => {
	assert.equal(hcTerminalName("reviewer", "hermes"), "hermes-reviewer");
	assert.equal(hcTerminalName("Explore"), "explore");
	assert.equal(hcTerminalName("Code Review!", "Windows.Station"), "windows-station-code-review");
	assert.equal(hcTerminalName("x".repeat(40)).length, 28);
	assert.equal(hcTerminalName("???"), "agent");
});

test("a terminal's conversation is proven only by its program", () => {
	const base = { address: "t3", state: "live", pid: 50, argv: ["pi", "--session", "/s/launched.jsonl"], foreground: { pid: 50, name: "pi" }, status: { app: "pi", state: "idle" } };
	// A Pi's own label, tied to its PID, wins over the launch argv after /new.
	assert.equal(hcSession({ ...base, labels: { [HC_SESSION_LABEL]: "50:current.jsonl", [HC_AGENT_LABEL]: "a" } }), "current.jsonl");
	// A Pi that exited left its label behind; the shell now in the foreground proves nothing.
	assert.equal(hcSession({ ...base, foreground: { pid: 60, name: "bash" }, labels: { [HC_SESSION_LABEL]: "50:current.jsonl" } }), undefined);
	assert.equal(hcSession({ ...base, labels: { [HC_SESSION_LABEL]: "garbage" } }), undefined);
	// A subagent's launched program runs the session it was started with until it publishes one.
	assert.equal(hcSession({ ...base, labels: { [HC_AGENT_LABEL]: "a" } }), "/s/launched.jsonl");
	assert.equal(hcSession({ ...base, argv: ["claude", "--resume", "uuid-1"], labels: { [HC_AGENT_LABEL]: "a" } }), "uuid-1");
	assert.equal(hcSession({ ...base, labels: {} }), undefined, "an unlabelled terminal is not a subagent");
	assert.equal(hcSession({ ...base, state: "finished", labels: { [HC_AGENT_LABEL]: "a" } }), undefined);

	assert.deepEqual(hcRef({ ...base, address: "hermes/t3", labels: { [HC_AGENT_LABEL]: "a" } }, "t3", "hermes/t3"),
		{ name: "a", paneId: "t3", focused: true, status: "idle", session: "/s/launched.jsonl" });
	assert.equal(hcRef({ ...base, labels: {} }, "t3", null).focused, false, "without a window nothing is focused");
	assert.equal(hcRef({ ...base, labels: {} }, "t3").focused, undefined);
	assert.equal(hcRef({ ...base, state: "finished", foreground: null, status: null, labels: { [HC_AGENT_LABEL]: "a" } }, "t3").plainShell, true);
	assert.equal(hcRef({ ...base, foreground: { pid: 9, name: "bash" }, status: null, labels: {} }, "t3").plainShell, true);
	for (const uncertain of [{ foreground: { pid: 9, name: "node" }, status: null }, { foreground: { pid: 9, name: "bash" }, status: { app: "claude-code", state: "idle" } }, { foreground: null, status: null }]) {
		assert.equal(hcRef({ ...base, ...uncertain, labels: {} }, "t3").plainShell, undefined, JSON.stringify(uncertain));
	}
	assert.equal(hcRef({ ...base, status: null, labels: {} }, "t3").status, "unknown");
});

test("a Windows Pi launcher proves its original session without confusing a shell or another conversation", () => {
	const session = "C:\\sessions\\child.jsonl";
	const terminal = {
		address: "t3", state: "live", pid: 50, argv: ["pi", "--session", session],
		foreground: { pid: 50, name: "cmd.exe", argv: ["cmd.exe", "/e:ON", "/v:OFF", "/d", "/c", `C:\\bin\\pi.CMD --session ${session}`] },
		labels: { [HC_AGENT_LABEL]: "a", [HC_SESSION_LABEL]: "60:child.jsonl" }, status: { app: "pi", state: "done" },
	};
	assert.equal(hcSession(terminal), "child.jsonl");
	assert.equal(hcSession({ ...terminal, foreground: { ...terminal.foreground, argv: ["cmd.exe", "/c", `"C:\\Program Files\\Pi\\pi.cmd" --session "${session}"`] } }), "child.jsonl");
	for (const uncertain of [
		{ labels: { ...terminal.labels, [HC_SESSION_LABEL]: "60:another.jsonl" } },
		{ labels: { ...terminal.labels, [HC_SESSION_LABEL]: "bad:child.jsonl" } },
		{ labels: { ...terminal.labels, [HC_AGENT_LABEL]: "" } },
		{ status: null },
		{ foreground: { ...terminal.foreground, pid: 70 } },
		{ foreground: { ...terminal.foreground, name: "powershell.exe" } },
		{ foreground: { ...terminal.foreground, argv: ["cmd.exe", "/k", "pi.cmd"] } },
		{ foreground: { ...terminal.foreground, argv: ["cmd.exe", "/c", "other.cmd"] } },
		{ foreground: { ...terminal.foreground, argv: ["cmd.exe", "/c", "pi.cmd --session C:\\sessions\\another.jsonl"] } },
		{ foreground: { ...terminal.foreground, argv: ["cmd.exe", "/c", `pi.cmd --session ${session} & other.cmd`] } },
		{ argv: ["cmd.exe", "/c", `pi.cmd --session ${session}`] },
		{ state: "finished" },
	]) assert.equal(hcSession({ ...terminal, ...uncertain }), undefined, JSON.stringify(uncertain));
});

test("Windows launcher session checks ignore quoted flag text and reject duplicate session selectors", () => {
	const session = "C:\\sessions\\child.jsonl";
	const identity = (command: string, args = ["--session", session]) => hcSession({
		address: "t3", state: "live", pid: 50, argv: ["pi", ...args],
		foreground: { pid: 50, name: "cmd.exe", argv: ["cmd.exe", "/c", command] },
		labels: { [HC_AGENT_LABEL]: "a", [HC_SESSION_LABEL]: "60:child.jsonl" }, status: { app: "pi", state: "done" },
	});
	assert.equal(identity(`pi.cmd --session C:\\sessions\\other.jsonl --append-system-prompt "keep --session ${session} "`), undefined);
	for (const flag of ["--session", "--session-id", "--resume"]) {
		assert.equal(identity(`pi.cmd --session ${session} ${flag} ${session}`, ["--session", session, flag, session]), undefined, flag);
		assert.equal(identity(`pi.cmd --session ${session} ${flag}=${session}`, ["--session", session, `${flag}=${session}`]), undefined, `${flag}=`);
	}
	const prompt = `keep --session C:\\sessions\\other.jsonl `;
	assert.equal(identity(`pi.cmd --session ${session} --append-system-prompt "${prompt}"`, ["--session", session, "--append-system-prompt", prompt]), "child.jsonl");
	assert.equal(identity(`pi.cmd --session ${session} --append-system-prompt ""`, ["--session", session, "--append-system-prompt", ""]), "child.jsonl");
	assert.equal(identity(`pi.cmd --session ${session} --model other`), undefined, "the entire launcher argument list must match");
	for (const command of [
		`pi.cmd --session "${session}`,
		`pi.cmd --session C:\\sessions\\"child.jsonl"`,
		`pi.cmd --session ${session} ^& other.cmd`,
		`pi.cmd --session ${session} | other.cmd`,
		`pi.cmd --session ${session} > other.txt`,
		`pi.cmd --session ${session} (other.cmd)`,
	]) assert.equal(identity(command), undefined, command);
});

test("Windows launcher arguments preserve quoted literal path characters without accepting shell expansion", () => {
	for (const directory of ["A&B", "A B", "A(B)", "A^B", "A%B", "A!B"]) {
		const session = `C:\\Users\\${directory}\\sessions\\child.jsonl`;
		const terminal = {
			address: "t3", state: "live", pid: 50, argv: ["pi", "--session", session],
			foreground: { pid: 50, name: "cmd.exe", argv: ["cmd.exe", "/c", `"C:\\Program Files\\Pi\\pi.cmd" --session "${session}"`] },
			labels: { [HC_AGENT_LABEL]: "a", [HC_SESSION_LABEL]: "60:child.jsonl" }, status: { app: "pi", state: "done" },
		};
		assert.equal(hcSession(terminal), /[%!]/.test(directory) ? undefined : "child.jsonl", directory);
	}
});

test("hc picks the scoped Claude launcher at launch time only on its own Linux host", { skip: process.platform !== "linux" }, async (t) => {
	const home = mkdtempSync(join(tmpdir(), "hc home "));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const hc = fakeHc();
	const local = createHcCli({ HOME: home }, { call: hc.call });
	const request = { name: "reviewer", kind: "claude" as const, args: ["--session-id", "one"], cwd: home, role: "reviewer" };
	await local.launch!(request);
	const launcher = join(home, ".local/agent-bin/claude");
	fs.mkdirSync(join(home, ".local/agent-bin"), { recursive: true });
	writeFileSync(launcher, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	const resumed = await local.launch!({ ...request, role: "resume", args: ["--resume", "one"] });
	assert.equal(hcSession(hc.terminals.get(resumed.paneId)!), "one");
	await local.launch!({ ...request, kind: "pi", role: "explore", args: [] });
	await createHcCli({ HOME: home }, { machine: "hermes", call: hc.call }).launch!(request);
	assert.deepEqual(hc.runs().map(run => run.params.argv), [
		["claude", ...request.args], [launcher, "--resume", "one"], ["pi"], ["claude", ...request.args],
	]);
});

test("hc launches a nested, labelled terminal and retries only a taken name", async () => {
	const hc = fakeHc();
	hc.add("t9", { name: "hermes-reviewer" });
	const client = createHcCli({ HC_TERMINAL_ID: "t1" }, { machine: "hermes", call: hc.call, focus: async () => null });
	assert.deepEqual(await client.launch!({ name: "reviewer", kind: "pi", args: ["--session", "/s.jsonl"], cwd: "/work", role: "reviewer" }), { paneId: "t2" });
	assert.deepEqual(hc.runs().map((item) => item.params), [
		{ argv: ["pi", "--session", "/s.jsonl"], cwd: "/work", labels: { [HC_AGENT_LABEL]: "reviewer" }, caller: "t1", on: "hermes", name: "hermes-reviewer", outlive_parent: true, no_notify: true },
		{ argv: ["pi", "--session", "/s.jsonl"], cwd: "/work", labels: { [HC_AGENT_LABEL]: "reviewer" }, caller: "t1", on: "hermes", name: "hermes-reviewer-2", outlive_parent: true, no_notify: true },
	]);
	assert.ok(hc.terminals.has("hermes/t2"));
	// Any other refusal may hide a started terminal and is never retried.
	const failing = createHcCli({}, { call: async () => { throw new HcError("spawn failed", "spawn_failed"); } });
	await assert.rejects(failing.launch!({ name: "a", kind: "pi", args: [], cwd: "/", role: "a" }), { message: "spawn failed" });
	const rejected = createHcCli({}, { call: async () => { throw new HcError("no machine", "machine_unknown"); } });
	await assert.rejects(rejected.launch!({ name: "a", kind: "pi", args: [], cwd: "/", role: "a" }), (error) => error instanceof HerdrCliError && error.code === "machine_unknown");
	// Ten clashes leave the terminal unnamed rather than failing.
	const crowded = fakeHc();
	for (const name of ["explore", ...Array.from({ length: 8 }, (_, index) => `explore-${index + 2}`)]) crowded.add(`t${100 + name.length}${name}`, { name });
	await createHcCli({}, { call: crowded.call }).launch!({ name: "explore", kind: "pi", args: [], cwd: "/", role: "explore" });
	assert.equal(crowded.runs().length, 10);
	assert.equal(crowded.runs().at(-1)!.params.name, undefined);
});

test("hc lookups stay on the client's machine and find agents by label", async () => {
	const hc = fakeHc();
	hc.add("t2", { argv: ["pi", "--session", "/s/a.jsonl"], labels: { [HC_AGENT_LABEL]: "explore" }, status: { app: "pi", state: "working" } });
	hc.add("hermes/t2", { argv: ["pi", "--session", "/s/b.jsonl"], labels: { [HC_AGENT_LABEL]: "explore" }, status: { app: "pi", state: "idle" } });
	hc.add("t3", { labels: { [HC_SESSION_LABEL]: "1010:owner.jsonl" } });
	hc.add("t4", { argv: ["claude"], status: { app: "claude-code", state: "working" } });
	hc.add("t5", { state: "finished", foreground: null, labels: { [HC_AGENT_LABEL]: "gone" } });
	const local = createHcCli({}, { call: hc.call, focus: async () => "t2" });
	const hermes = createHcCli({}, { machine: "hermes", call: hc.call, focus: async () => "t2" });
	assert.deepEqual(await local.getAgent("explore"), { name: "explore", paneId: "t2", cwd: "/", status: "working", session: "/s/a.jsonl" });
	assert.deepEqual(await hermes.getAgent("explore"), { name: "explore", paneId: "t2", cwd: "/", status: "idle", session: "/s/b.jsonl" });
	assert.equal(await local.isAlive("gone"), false);
	assert.equal(await local.getAgent("missing"), undefined);
	// Untracked terminals, such as another Claude, cannot hold a conversation of this package and are left out.
	assert.deepEqual((await local.listAgents()).map((item) => item.paneId), ["t2", "t3"]);
	const panes = await local.listPanes();
	assert.deepEqual(panes.map((item) => [item.paneId, item.focused, item.plainShell]), [["t2", true, undefined], ["t3", false, true], ["t5", false, true]]);
	assert.equal(panes[1].session, undefined, "t3's Pi exited: its label names a PID that is not its shell");
	assert.equal((await hermes.getPane!("t2"))?.focused, false);
	assert.equal(await local.getPane!("t99"), undefined);
	await hermes.promptAgent!("t2", "/compact");
	assert.deepEqual(hc.calls.at(-1), { method: "terminal.send", params: { terminal: "hermes/t2", text: "/compact" }, anonymous: true });
	await local.closePane("t2");
	assert.equal(hc.terminals.has("t2"), false);
	await local.closePane("t2");
	await local.publishSession!("t3", "/home/me/.pi/sessions/x_1.jsonl");
	assert.equal(hc.terminals.get("t3")!.labels[HC_SESSION_LABEL], `${process.pid}:x_1.jsonl`);
	// A Claude Code owner's helper labels the terminal for Claude's process, not its own.
	await local.publishSession!("t3", "/home/me/.claude/projects/-repo/abc.jsonl", 4242);
	assert.equal(hc.terminals.get("t3")!.labels[HC_SESSION_LABEL], "4242:abc.jsonl");
	await local.publishSession!("t3", undefined);
	assert.equal(hc.terminals.get("t3")!.labels[HC_SESSION_LABEL], undefined);
	await assert.rejects(local.split({ paneId: "t3", direction: "right", cwd: "/" }), /Use launch/);
});

test("hc connect sends one request and drops the terminal identity for anonymous calls", {
	skip: process.platform === "win32" ? "Fixture requires executable shebang scripts" : false,
}, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "herdr-hc-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bin = join(dir, "hc");
	const trace = join(dir, "trace.json");
	writeFileSync(bin, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const request = await new Promise((resolve) => createInterface({ input: process.stdin }).once('line', (line) => resolve(JSON.parse(line))));
writeFileSync(process.env.HC_TEST_TRACE, JSON.stringify({ args: process.argv.slice(2), request, terminal: process.env.HC_TERMINAL_ID ?? null, scope: process.env.HC_SCOPE ?? null }));
process.stdout.write(request.method === 'terminal.get'
	? JSON.stringify({ id: 1, jsonrpc: '2.0', error: { code: -32000, message: 'no terminal', data: { kind: 'not_found' } } }) + '\\n'
	: JSON.stringify({ id: 1, jsonrpc: '2.0', result: { ok: request.params } }) + '\\n');
`);
	chmodSync(bin, 0o755);
	const call = hcConnect({ ...process.env, HC_BIN_PATH: bin, HC_TEST_TRACE: trace, HC_TERMINAL_ID: "t7", HC_SCOPE: "scope" });
	assert.deepEqual(await call("terminal.list", { all: true }), { ok: { all: true } });
	assert.deepEqual(JSON.parse(readFileSync(trace, "utf8")), { args: ["connect"], request: { jsonrpc: "2.0", id: 1, method: "terminal.list", params: { all: true } }, terminal: "t7", scope: "scope" });
	await call("terminal.send", { terminal: "t2", text: "hi" }, { anonymous: true });
	assert.deepEqual(JSON.parse(readFileSync(trace, "utf8")).terminal, null);
	assert.deepEqual(JSON.parse(readFileSync(trace, "utf8")).scope, null);
	await assert.rejects(call("terminal.get", { terminal: "t9" }), (error) => error instanceof HcError && error.code === "not_found");
	await assert.rejects(hcConnect({ HC_BIN_PATH: join(dir, "missing") })("terminal.list", {}), { code: "ENOENT" });
});

test("hc connect distinguishes unanswered request timeouts from external signal termination", {
	skip: process.platform === "win32" ? "Fixture requires executable shebang scripts" : false,
}, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "hc-connect-timeout-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bin = join(dir, "hc.mjs");
	writeFileSync(bin, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).once('line', line => {
 if (JSON.parse(line).method === 'terminal.label') process.kill(process.pid, 'SIGTERM');
});
`);
	chmodSync(bin, 0o755);
	const call = hcConnect({ ...process.env, HC_BIN_PATH: bin });
	await assert.rejects(call("terminal.list", {}, { timeout: 50 }), /hc terminal.list timed out after 50ms/);
	await assert.rejects(call("terminal.label", {}, { timeout: 5000 }), /hc connect terminated by SIGTERM without answering terminal.label/);
});

test("hc connect keeps its input open until a slow reply arrives, as Windows hc exits when input closes", {
	skip: process.platform === "win32" ? "Fixture requires executable shebang scripts" : false,
}, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "herdr-hc-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bin = join(dir, "hc");
	writeFileSync(bin, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
process.stdin.on('end', () => process.exit(0));
createInterface({ input: process.stdin }).once('line', (line) => {
	const request = JSON.parse(line);
	setTimeout(() => process.stdout.write(JSON.stringify({ id: 1, jsonrpc: '2.0', result: { method: request.method } }) + '\\n'), 200);
});
`);
	chmodSync(bin, 0o755);
	assert.deepEqual(await hcConnect({ ...process.env, HC_BIN_PATH: bin })("terminal.label", { terminal: "t7", labels: {} }), { method: "terminal.label" });
});

/** An hc runner whose parent Pi runs in t1 and whose subagents attach when their program starts. */
async function fixture(t: test.TestContext, tag = hcSessionTag("core-a"), windows = false, focus: HcFocus = async () => null) {
	const root = mkdtempSync(join(tmpdir(), "herdr-hc-"));
	let now = 1_000_000;
	let runner!: HerdrRunner;
	let binding: ChildBinding | undefined;
	const hc = fakeHc({
		async onRun(terminal) {
			if (windows) {
				terminal.foreground = { pid: terminal.pid, name: "cmd.exe", argv: ["cmd.exe", "/d", "/c", `C:\\bin\\pi.CMD ${terminal.argv.slice(1).join(" ")}`], cwd: terminal.cwd };
				const session = terminal.argv[terminal.argv.indexOf("--session") + 1];
				terminal.labels[HC_SESSION_LABEL] = `${terminal.pid + 100}:${session.split(/[\\/]/).pop()}`;
			} else terminal.foreground = { pid: terminal.pid, name: "pi", argv: ["pi"], cwd: terminal.cwd };
		},
	});
	const parent = hc.add("t1", { argv: ["pi"], status: { app: "pi", state: "working" } });
	parent.labels[HC_SESSION_LABEL] = `${parent.pid}:owner.jsonl`;
	const client = createHcCli({ HC_TERMINAL_ID: "t1" }, { call: hc.call, focus });
	runner = new HerdrRunner({ root, client, herdrSession: tag, now: () => now, sleep: async (ms) => { now += ms; } });
	t.after(async () => { await runner.close(); rmSync(root, { recursive: true, force: true }); });
	const ref = await runner.spawn({
		prompt: "remember this", description: "test", subagentType: "Explore", cwd: root, paneId: "t1", sessionFile: "/sessions/owner.jsonl",
		runInBackground: true, model: "test-model", resolved: { instructions: "test instructions", allowedTools: ["read"] },
	});
	const record = await runner.resolve(ref.agentId);
	binding = await runner.store.attach(record.paneId, record.sessionFile, JSON.parse(readFileSync(record.sessionFile, "utf8").split("\n")[0]).id);
	const start = async () => {
		assert.ok(binding);
		await runner.store.claimNextCommand(ref.agentId, binding.token, false);
		await runner.store.recordExecutionEvent(ref, binding.token, { type: "live" }, now);
	};
	const complete = async () => {
		await start();
		assert.ok(binding);
		await runner.store.recordExecutionEvent(ref, binding.token, { type: "completed", result: "remembered" }, now);
		await runner.store.acknowledgeNotice(ref.runId);
	};
	return { root, runner, hc, ref, parent, binding, start, complete, advance: (ms = 901_000) => { now += ms; } };
}

test("an hc subagent runs in a child terminal, closes when done and reopens cold", async (t) => {
	const f = await fixture(t);
	const record = await f.runner.resolve(f.ref.agentId);
	assert.equal(record.paneId, "t2");
	assert.equal(record.herdrSession, hcSessionTag("core-a"));
	assert.deepEqual(f.hc.runs()[0].params, {
		argv: ["pi", "--session", record.sessionFile, "--model", "test-model", "--thinking", "medium"], cwd: record.cwd,
		labels: { [HC_AGENT_LABEL]: "explore" }, caller: "t1", name: "explore", outlive_parent: true, no_notify: true,
	});
	const launch = (await f.runner.store.launches())[0];
	assert.equal(launch.stage, "published");
	assert.equal(launch.paneId, "t2");
	await f.complete();
	f.advance();
	await f.runner.maintain();
	assert.equal(f.hc.terminals.has("t2"), false, "a finished, idle, unfocused subagent closes");
	assert.equal((await f.runner.resolve(record.id)).paneState, "parked");
	const next = await f.runner.resume(record.id, "what did I say?");
	assert.notEqual(next.runId, f.ref.runId);
	const reopened = await f.runner.resolve(record.id);
	assert.equal(reopened.paneId, "t3");
	assert.equal(reopened.sessionFile, record.sessionFile);
	assert.deepEqual(f.hc.runs()[1].params.argv, ["pi", "--session", record.sessionFile, "--model", "test-model", "--thinking", "medium"]);
	assert.equal((await f.runner.store.launches()).find((item) => item.agentId === record.id)?.stage, "published");
});

/** Run two Pi-titled processes in a private foreground group, with the child publishing B over A. */
async function nestedPi(t: test.TestContext, root: string, terminal: Terminal) {
	const file = join(root, "nested.cjs");
	writeFileSync(file, `
		process.title = 'pi';
		if (process.argv[2]) {
			console.log(process.ppid + ' ' + process.pid);
			process.stdin.once('data', () => process.exit());
			setTimeout(() => process.exit(1), 15000);
		} else {
			require('node:child_process').spawn(process.execPath, [__filename, 'child'], { stdio: 'inherit' });
		}
	`);
	const pty = spawn("script", ["-qec", 'exec "$NODE" "$FILE"', "/dev/null"], {
		env: { ...process.env, SHELL: "/bin/sh", NODE: process.execPath, FILE: file },
	});
	const closed = once(pty, "close");
	t.after(async () => { pty.stdin.end("\n"); await closed; });
	const lines = createInterface({ input: pty.stdout });
	const [line] = await Promise.race([once(lines, "line"), closed.then(() => { throw new Error("nested Pi exited before ready"); })]);
	const [parent, child] = line.split(" ").map(Number);
	terminal.pid = parent;
	terminal.foreground = { pid: parent, name: "pi", argv: ["pi"], cwd: root };
	terminal.labels[HC_SESSION_LABEL] = `${child}:B.jsonl`;
	// A FuryBot launch alone cannot make a nested Pi a direct child of FuryBot.
	terminal.argv = ["/bin/furybot", "open", "other", "--here"];
	assert.equal(hcSession({ ...terminal, foreground: { ...terminal.foreground, name: "furybot" } }), "B.jsonl");
}

test("a nested Pi cannot hide a live parent session from cold resume", { skip: process.platform !== "linux" }, async (t) => {
	const f = await fixture(t);
	await f.complete();
	f.advance();
	await f.runner.maintain();
	const record = await f.runner.resolve(f.ref.agentId);
	assert.equal(record.paneState, "parked");
	await nestedPi(t, f.root, f.hc.add("manual", { argv: ["pi", "--session", record.sessionFile], status: { app: "pi", state: "working" } }));
	await assert.rejects(f.runner.resume(record.id, "continue"), /does not prove departure/);
	assert.equal(f.hc.runs().length, 1);
});

test("a nested Pi cannot make reconciliation fail its running parent", { skip: process.platform !== "linux" }, async (t) => {
	const f = await fixture(t);
	await f.start();
	const record = await f.runner.resolve(f.ref.agentId);
	await nestedPi(t, f.root, f.hc.terminals.get(record.paneId)!);
	await f.runner.reconcile(f.ref);
	assert.equal((await f.runner.read(f.ref)).phase, "running");
});

test("a manual FuryBot join cannot hide a suspended Pi from maintenance or cold resume", { skip: process.platform !== "linux" }, async (t) => {
	const owner = await fixture(t);
	await owner.start();
	const parked = await fixture(t);
	await parked.complete();
	parked.advance();
	await parked.runner.maintain();
	const record = await parked.runner.resolve(parked.ref.agentId);
	assert.equal(record.paneState, "parked");

	// Bash resumes the suspended job with fg after the manually started supervisor exits.
	const file = join(owner.root, "jobs.cjs");
	writeFileSync(file, `
		process.title = 'pi';
		if (process.argv[2] === 'first') {
			console.log('first ' + process.pid);
			process.kill(0, 'SIGTSTP');
		} else if (process.argv[2] === 'join') {
			process.title = 'furybot';
			require('node:child_process').spawnSync(process.execPath, [__filename, process.ppid], { stdio: 'inherit' });
		} else {
			console.log('second ' + process.argv[2] + ' ' + process.ppid + ' ' + process.pid);
			process.stdin.once('data', () => process.exit());
			setTimeout(() => process.exit(1), 15000);
		}
	`);
	const command = `exec bash -m -c '"$NODE" "$FILE" first; "$NODE" "$FILE" join; fg'`;
	const pty = spawn("script", ["-qec", command, "/dev/null"], {
		env: { ...process.env, SHELL: "/bin/sh", NODE: process.execPath, FILE: file },
	});
	const closed = once(pty, "close");
	t.after(async () => { pty.stdin.end("\n"); await closed; });
	let first: number | undefined;
	for await (const line of createInterface({ input: pty.stdout })) {
		if (line.startsWith("first ")) first = Number(line.slice(6));
		if (!line.startsWith("second ")) continue;
		const [shell, supervisor, child] = line.slice(7).split(" ").map(Number);
		assert.match(readFileSync(`/proc/${first}/stat`, "utf8"), /^\d+ \(pi\) T /);
		const manual = parked.hc.add("manual");
		for (const terminal of [owner.parent, manual]) {
			terminal.pid = shell;
			terminal.argv = ["bash"];
			terminal.foreground = { pid: supervisor, name: "furybot", argv: ["furybot", "join", "other", "--here"], cwd: "/" };
			terminal.status = { app: "pi", state: "working" };
			terminal.labels[HC_SESSION_LABEL] = `${child}:other.jsonl`;
		}
		assert.equal(hcSession({ ...manual, argv: ["bash", "-ic", '"$@"; exec "$0" -i', "bash", "furybot", "join"] }), undefined);
		assert.equal(hcSession(manual), undefined);
		await owner.runner.maintain();
		assert.equal((await owner.runner.read(owner.ref)).phase, "running");
		assert.ok(owner.hc.terminals.has("t2"));
		await assert.rejects(parked.runner.resume(record.id, "continue"), /does not prove departure/);
		assert.equal(parked.hc.runs().length, 1);
		return;
	}
	assert.fail("the second Pi failed to start");
});

test("a parked session reopens only when FuryBot's Pi provably runs another conversation", { skip: process.platform !== "linux" }, async (t) => {
	const f = await fixture(t);
	await f.complete();
	f.advance();
	await f.runner.maintain();
	const record = await f.runner.resolve(f.ref.agentId);
	assert.equal(record.paneState, "parked");
	const supervisor = f.hc.add("t127r", {
		argv: ["bash", "-ic", '"$@"; exec "$0" -i', "bash", "/bin/furybot", "join", "other"],
		pid: 140245, foreground: { pid: 140298, name: "furybot", argv: ["furybot", "join", "other", "--here"], cwd: "/" },
		status: { app: "pi", state: "working" }, labels: { [HC_SESSION_LABEL]: "140433:other.jsonl" },
	});
	const live = "140433 (pi) S 140298 140298 140245 34847 140298 4194304";
	let stat = live;
	t.mock.method(fs, "readFileSync", (path: string, encoding: BufferEncoding) => {
		if (path === "/proc/140245/cmdline") return `${supervisor.argv.join("\0")}\0`;
		if (path !== "/proc/140433/stat") return readFileSync(path, encoding);
		return stat;
	});
	const refuse = async () => {
		await assert.rejects(f.runner.resume(record.id, "continue"), /does not prove departure/);
		assert.equal(f.hc.runs().length, 1);
	};
	const client = createHcCli({}, { call: f.hc.call, focus: async () => null });
	assert.equal((await client.getPane!(supervisor.address))?.session, "other.jsonl");
	const furybot = supervisor.foreground!;
	for (const name of ["bash", "node"]) {
		supervisor.foreground = { ...furybot, name, argv: [name] };
		await refuse();
	}
	supervisor.foreground = furybot;
	supervisor.status = { app: "claude-code", state: "working" };
	await refuse(); // Even a live Pi needs matching app status.
	stat = live.replace("(pi)", "(claude)");
	await refuse(); // A supervised Claude can retain its previous conversation's label after /clear.
	supervisor.status = { app: "pi", state: "working" };
	stat = live;
	const remote = { ...supervisor, address: "hermes/t127r" };
	assert.equal(hcSession(remote), undefined, "a remote PID must never consult local procfs");
	supervisor.labels[HC_SESSION_LABEL] = `140433:${record.sessionFile.split(/[\\/]/).pop()}`;
	await refuse();
	supervisor.labels[HC_SESSION_LABEL] = "140433:other.jsonl";
	for (const stale of [live.replace("140298", "123"), live.replace("140245", "123"), live.replace("34847 140298", "34847 123"), live.replace("(pi)", "(bash)")]) {
		stat = stale;
		assert.equal(hcSession(supervisor), undefined);
	}
	stat = live.replace(" S ", " Z ");
	await refuse(); // Stale label, no live publisher.
	stat = live;
	f.hc.add("unknown", { argv: ["pi"], labels: { [HC_AGENT_LABEL]: "unknown" } });
	await refuse();
	f.hc.terminals.delete("unknown");
	f.hc.add("t695", { argv: ["claude"], status: { app: "claude-code", state: "working" } });
	await f.runner.resume(record.id, "continue");
	assert.equal(f.hc.runs().length, 2);
	assert.equal((await f.runner.resolve(record.id)).sessionFile, record.sessionFile);
});

test("a FuryBot Claude caller needs a current, process-bound conversation before reopening", { skip: process.platform !== "linux" }, async (t) => {
	const f = await fixture(t);
	await f.complete();
	f.advance();
	await f.runner.maintain();
	const record = await f.runner.resolve(f.ref.agentId);
	assert.equal(record.paneState, "parked");
	const caller = f.parent;
	caller.argv = ["bash", "-ic", '"$@"; exec "$0" -i', "bash", "/bin/furybot", "join", "work"];
	caller.pid = 1896297;
	caller.foreground = { pid: 1896378, name: "furybot", argv: ["furybot", "join", "work", "--here"], cwd: "/" };
	caller.status = { app: "claude-code", state: "working" };
	const current = { pid: 1896409, procStart: "567918", kind: "interactive", sessionId: "47560538-8829-4373-9f83-5d7a7af921cb" };
	const label = `${current.pid}:${current.sessionId}.jsonl`;
	caller.labels[HC_SESSION_LABEL] = label;
	const live = "1896409 (claude) S 1896378 1896378 1896297 34878 1896378 4194304 0 0 0 0 0 0 0 0 20 0 12 0 567918 4096";
	let stat = live;
	const wrapper = `${caller.argv.join("\0")}\0`;
	let cmdline = wrapper;
	const config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
	let registry = JSON.stringify(current);
	t.mock.method(fs, "readFileSync", (path: string, encoding: BufferEncoding) => {
		if (path === "/proc/1896297/cmdline") return cmdline;
		if (path === "/proc/1896409/stat") return stat;
		if (path === join(config, "sessions", "1896409.json")) return registry;
		return readFileSync(path, encoding);
	});
	assert.equal(hcSession(caller), `${current.sessionId}.jsonl`);
	const direct = { ...caller, foreground: { name: "claude", pid: current.pid } };
	assert.equal(hcSession(direct), `${current.sessionId}.jsonl`);
	cmdline = "bash\0-i\0"; // A later manual join in the same terminal cannot account for suspended jobs.
	await assert.rejects(f.runner.resume(record.id, "continue"), /does not prove departure/);
	cmdline = wrapper;
	stat = live.replace("1896297", "1896378");
	assert.equal(hcSession({ ...caller, pid: 1896378, argv: ["/bin/furybot", "open", "work"] }), `${current.sessionId}.jsonl`);
	assert.equal(hcSession({ ...caller, address: "hermes/t1" }), undefined);
	for (stat of [live.replace(" S ", " Z "), live.replace("1896378", "2"), live.replace("(claude)", "(pi)"), live.replace("1896297", "2"), live.replace("34878 1896378", "34878 2")]) {
		assert.equal(hcSession(caller), undefined);
	}
	stat = live;
	for (const stale of [{ pid: 42 }, { procStart: "567917" }, { kind: "background" }, { sessionId: "after-clear" }]) {
		registry = JSON.stringify({ ...current, ...stale });
		assert.equal(hcSession(caller), undefined);
		assert.equal(hcSession(direct), undefined);
	}
	registry = "{";
	await assert.rejects(f.runner.resume(record.id, "continue"), new RegExp(`Terminal ${caller.address}: .*FuryBot.*claude-code`));
	assert.equal(hcRef({ ...caller, status: null }, caller.address).plainShell, undefined);
	const original = basename(record.sessionFile).replace(/\.jsonl$/, "");
	caller.labels[HC_SESSION_LABEL] = `${current.pid}:${original}.jsonl`;
	registry = JSON.stringify({ ...current, sessionId: original });
	await assert.rejects(f.runner.resume(record.id, "continue"), new RegExp(`Terminal ${caller.address} .*original session`));
	assert.equal(f.hc.runs().length, 1);
	caller.labels[HC_SESSION_LABEL] = label;
	registry = JSON.stringify(current);
	await f.runner.resume(record.id, "continue");
	assert.equal(f.hc.runs().length, 2);
	assert.equal((await f.runner.resolve(record.id)).sessionFile, record.sessionFile);
});

test("completed Windows Pi child terminals close without losing their result or cold-resume conversation", async (t) => {
	const f = await fixture(t, hcSessionTag("core-a"), true);
	const original = await f.runner.resolve(f.ref.agentId);
	await f.complete();
	f.advance();
	await f.runner.maintain();
	assert.equal(f.hc.terminals.has(original.paneId), false, "the cmd.exe launcher must not keep a completed child alive");
	assert.equal((await f.runner.resolve(f.ref.agentId)).paneState, "parked");
	assert.equal((await f.runner.read(f.ref)).result, "remembered");
	const followUp = await f.runner.resume(f.ref.agentId, "continue");
	const reopened = await f.runner.resolve(f.ref.agentId);
	assert.notEqual(followUp.runId, f.ref.runId);
	assert.notEqual(reopened.paneId, original.paneId);
	assert.equal(reopened.sessionFile, original.sessionFile);
});

test("Windows launcher recognition still preserves focused, unknown-focus and working children", async (t) => {
	let focused: string | null | undefined = "t2";
	const f = await fixture(t, hcSessionTag("core-a"), true, async () => focused);
	await f.complete();
	for (const state of ["focused", "unknown", "working"] as const) {
		focused = state === "focused" ? "t2" : state === "unknown" ? undefined : null;
		f.hc.terminals.get("t2")!.status = { app: "pi", state: state === "working" ? "working" : "done" };
		f.advance(2000);
		await f.runner.maintain();
		assert.equal(f.hc.terminals.get("t2")?.state, "live", state);
		assert.equal((await f.runner.resolve(f.ref.agentId)).paneState, undefined, state);
	}
	f.hc.terminals.get("t2")!.status = { app: "pi", state: "done" };
	f.advance(2000);
	await f.runner.maintain();
	assert.equal((await f.runner.resolve(f.ref.agentId)).paneState, "parked");
});

test("an hc subagent whose owner's terminal finished is stopped and closed", async (t) => {
	const f = await fixture(t);
	Object.assign(f.parent, { state: "finished", foreground: null, status: null });
	await f.runner.maintain();
	assert.equal(f.hc.terminals.has("t2"), false);
	assert.equal((await f.runner.read(f.ref)).phase, "stopped");
});

test("an hc subagent stays open while its owner's conversation lives or is uncertain", async (t) => {
	const f = await fixture(t);
	// The owner's Pi is starting again in its terminal and has not published its session yet.
	f.parent.labels[HC_SESSION_LABEL] = "1:old.jsonl";
	await f.runner.maintain();
	assert.ok(f.hc.terminals.has("t2"));
	assert.equal((await f.runner.read(f.ref)).phase, "queued");
});

test("a herdr runner leaves the app's records to the app", async (t) => {
	const f = await fixture(t);
	const sessions: string[] = [];
	const down = async () => { throw new HerdrCliError("no herdr server is running", "server_not_running"); };
	let now = 2_000_000;
	const herdr = new HerdrRunner({
		root: f.root, now: () => now, herdrSession: "default",
		client: {
			listAgents: async () => [], listPanes: async () => [], getAgent: async () => undefined, getPane: async () => undefined,
			forSession: (name: string) => { sessions.push(name); return { listAgents: down, listPanes: down, getAgent: down, getPane: down } as unknown as HerdrClient; },
		} as unknown as HerdrClient,
	});
	t.after(() => herdr.close());
	await herdr.maintain();
	now += 60_000;
	await herdr.maintain();
	assert.deepEqual(sessions, []);
	assert.equal((await f.runner.read(f.ref)).phase, "queued");
});

test("an app child attaches once its runner records the terminal, and publishes its conversation", { timeout: 15_000 }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "herdr-hc-"));
	const tools: string[] = [];
	const handlers = new Map<string, (...args: any[]) => any>();
	const pi = {
		registerTool(tool: { name: string }) { tools.push(tool.name); },
		on(event: string, handler: (...args: any[]) => any) { handlers.set(event, handler); },
		sendUserMessage() {}, sendMessage() {}, appendEntry() {}, setActiveTools() {}, getActiveTools: () => [],
	} as unknown as ExtensionAPI;
	let started: Promise<unknown> | undefined;
	const hc = fakeHc({
		async onRun(terminal) {
			// The child's Pi starts before hc answers, so before the parent's runner records this terminal.
			const sessionFile = terminal.argv[terminal.argv.indexOf("--session") + 1];
			const sessionId = JSON.parse(readFileSync(sessionFile, "utf8").split("\n")[0]).id;
			const ctx = {
				cwd: root, isProjectTrusted: () => true, isIdle: () => true, abort() {}, ui: { notify() {} },
				sessionManager: { getEntries: () => [], getBranch: () => [], getSessionFile: () => sessionFile, getSessionId: () => sessionId },
			} as unknown as ExtensionContext;
			started = handlers.get("session_start")!({}, ctx);
			await started;
		},
	});
	hc.add("t1", { argv: ["pi"], status: { app: "pi", state: "working" } });
	const client = createHcCli({ HC_TERMINAL_ID: "t2" }, { call: hc.call, focus: async () => null });
	await createHerdrSubagents({ root, agentDir: root, client, env: { HC_TERMINAL_ID: "t2" }, listMachines: async () => [] })(pi);
	const parent = new HerdrRunner({ root, client: createHcCli({ HC_TERMINAL_ID: "t1" }, { call: hc.call, focus: async () => null }), herdrSession: hcSessionTag("core-a") });
	t.after(async () => {
		await handlers.get("session_shutdown")?.({ reason: "quit" });
		await parent.close();
		rmSync(root, { recursive: true, force: true });
	});
	await parent.spawn({ prompt: "Task", description: "Task", subagentType: "Explore", cwd: root, paneId: "t1", runInBackground: true, resolved: {} });
	await started;
	assert.equal(tools.includes("needs_answer"), false, "the first attach came too early");
	for (let count = 0; count < 100 && !tools.includes("needs_answer"); count++) await new Promise((resolve) => setTimeout(resolve, 50));
	assert.ok(tools.includes("needs_answer"), "the child attached on a later poll");
	assert.match(hc.terminals.get("t2")!.labels[HC_SESSION_LABEL] ?? "", new RegExp(`^${process.pid}:.+\\.jsonl$`));
	await handlers.get("session_shutdown")!({ reason: "quit" });
	handlers.delete("session_shutdown");
	assert.equal(hc.terminals.get("t2")!.labels[HC_SESSION_LABEL], undefined);
});

test("a coordinating Pi publishes current runs and questions, not surviving terminals", { timeout: 12_000 }, async (t) => {
	const f = await fixture(t);
	assert.ok(f.binding);
	const handlers = new Map<string, (...args: any[]) => any>();
	const pi = {
		on(event: string, handler: (...args: any[]) => any) { handlers.set(event, handler); },
		registerTool() {}, appendEntry() {}, sendMessage() {}, sendUserMessage() {},
	} as unknown as ExtensionAPI;
	const client = createHcCli({ HC_TERMINAL_ID: "t1" }, { call: f.hc.call, focus: async () => "t2" });
	const file = "/sessions/owner.jsonl";
	let now = 1_001_000;
	const start = async (sessionFile: string) => {
		const ctx = {
			isIdle: () => true, abort() {}, ui: { notify() {} },
			sessionManager: { getEntries: () => [], getBranch: () => [], getSessionFile: () => sessionFile, getSessionId: () => sessionFile },
		} as unknown as ExtensionContext;
		await handlers.get("session_start")!({}, ctx);
	};
	const waitFor = async (expected: string) => {
		now += 1000;
		for (let i = 0; i < 100 && f.parent.labels[HC_ACTIVE_PANES_LABEL] !== expected; i++) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(f.parent.labels[HC_ACTIVE_PANES_LABEL], expected);
	};
	await createHerdrSubagents({ root: f.root, agentDir: f.root, client, env: { HC_TERMINAL_ID: "t1" }, now: () => now, listMachines: async () => [] })(pi);
	t.after(() => handlers.get("session_shutdown")?.({ reason: "quit" }));
	await start(file);
	await waitFor('[["",[["t2",false]]]]');
	await f.runner.store.claimNextCommand(f.ref.agentId, f.binding.token, false);
	await f.runner.store.recordExecutionEvent(f.ref, f.binding.token, { type: "live" }, now);
	await f.runner.store.recordExecutionEvent(f.ref, f.binding.token, { type: "needs-answer", result: "Which file?" }, now);
	await waitFor('[["",[["t2",true]]]]');
	const resumed = await f.runner.resume(f.ref.agentId, "Use the test file");
	await waitFor('[["",[["t2",false]]]]');
	await f.runner.store.claimNextCommand(resumed.agentId, f.binding.token, false);
	await f.runner.store.recordExecutionEvent(resumed, f.binding.token, { type: "live" }, now);
	await f.runner.store.recordExecutionEvent(resumed, f.binding.token, { type: "failed", error: "Run failed" }, now);
	await waitFor('[["",[]]]');
	assert.equal(f.hc.terminals.get("t2")?.state, "live");
	await handlers.get("session_shutdown")!({ reason: "new" });
	assert.equal(f.parent.labels[HC_ACTIVE_PANES_LABEL], undefined);
	await start("/sessions/another.jsonl");
	await waitFor('[["",[]]]');
});

test("each hc core session keeps its own records; another core's runner leaves them alone", async (t) => {
	assert.equal(await hcCoreId(fakeHc().call), "core-a");
	await assert.rejects(hcCoreId(async () => ({ core: {} })), /did not name its core/);
	assert.deepEqual(await listHcMachines(fakeHc().call), [{ id: "8b8d", label: "hermes", target: "hermes-cloud", enabled: true }]);
	assert.equal(await createHcCli({}, { call: fakeHc().call }).hostId!(), "core-a");
	assert.equal(await createHcCli({}, { machine: "hermes", call: fakeHc().call }).hostId!(), "8b8d", "a machine's core id");
	await assert.rejects(createHcCli({}, { machine: "gone", call: fakeHc().call }).hostId!(), /not listed/);
	const f = await fixture(t);
	// Another core on this machine has its own `t2`, and none of this core's terminals.
	const other = fakeHc();
	const runner = new HerdrRunner({ root: f.root, client: createHcCli({ HC_TERMINAL_ID: "t1" }, { call: other.call, focus: async () => null }), herdrSession: hcSessionTag("other") });
	t.after(() => runner.close());
	await runner.maintain();
	await runner.reconcile();
	assert.equal((await f.runner.read(f.ref)).phase, "queued");
	await assert.rejects(runner.resume(f.ref.agentId, "more"), /belongs to another Herdr app session/);
	assert.deepEqual(other.calls, []);
});

test("an app Pi's session label is withdrawn only after its publication lands", { timeout: 15_000 }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "herdr-hc-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	let label: string | undefined;
	const client = {
		listAgents: async () => [], listPanes: async () => [],
		hostId: async () => "core-a",
		async publishSession(_pane: string, session: string | undefined) {
			// The first publication is slow to land.
			if (session?.endsWith("old.jsonl")) await new Promise((resolve) => setTimeout(resolve, 100));
			label = session?.split("/").pop();
		},
	} as unknown as HerdrClient;
	// A reload loads a fresh extension instance in the same process.
	const start = async (file: string) => {
		const handlers = new Map<string, (...args: any[]) => any>();
		const pi = { on(event: string, handler: (...args: any[]) => any) { handlers.set(event, handler); }, registerTool() {}, appendEntry() {}, sendMessage() {}, sendUserMessage() {} } as unknown as ExtensionAPI;
		await createHerdrSubagents({ env: { HC_TERMINAL_ID: "t1" }, root, client, agentDir: root, listMachines: async () => [] })(pi);
		const ctx = { isIdle: () => true, abort() {}, ui: { notify() {} }, sessionManager: { getEntries: () => [], getBranch: () => [], getSessionFile: () => file, getSessionId: () => file } } as unknown as ExtensionContext;
		await handlers.get("session_start")!({}, ctx);
		return handlers;
	};
	const old = await start("/sessions/old.jsonl");
	await old.get("session_shutdown")!({ reason: "reload" });
	assert.equal(label, undefined);
	const current = await start("/sessions/new.jsonl");
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(label, "new.jsonl");
	await current.get("session_shutdown")!({ reason: "quit" });
});

test("a machine hc cannot reach is unknown, and its completed agent closes once it reconnects", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "herdr-hc-"));
	let now = 1_000_000;
	const hc = fakeHc({ async onRun(terminal) { terminal.foreground = { pid: terminal.pid, name: "pi", argv: ["pi"], cwd: terminal.cwd }; } });
	const client = createHcCli({ HC_TERMINAL_ID: "t1" }, { machine: "hermes", call: hc.call, focus: async () => null });
	const runner = new HerdrRunner({ root, client, machine: "hermes", herdrSession: hcSessionTag("8b8d"), now: () => now });
	t.after(async () => { await runner.close(); rmSync(root, { recursive: true, force: true }); });
	const ref = await runner.spawn({ prompt: "task", description: "task", subagentType: "Explore", cwd: root, paneId: "t1", runInBackground: true, resolved: {} });
	const record = await runner.resolve(ref.agentId);
	const binding = (await runner.store.attach(record.paneId, record.sessionFile, JSON.parse(readFileSync(record.sessionFile, "utf8").split("\n")[0]).id))!;
	await runner.store.claimNextCommand(ref.agentId, binding.token, false);
	await runner.store.recordExecutionEvent(ref, binding.token, { type: "live" }, now);
	await runner.store.recordExecutionEvent(ref, binding.token, { type: "completed", result: "done" }, now);
	for (const state of ["unreachable", undefined]) {
		if (state) hc.machines.set("hermes", state);
		else hc.machines.delete("hermes");
		await assert.rejects(client.listAgents(), (error) => error instanceof HcError && error.code === "unavailable");
		now += 121_000;
		await runner.maintain().catch(() => undefined);
		assert.equal((await runner.resolve(ref.agentId)).paneState, undefined, `machine ${state ?? "missing"}`);
		assert.equal(hc.terminals.get("hermes/t2")?.state, "live");
	}
	hc.machines.set("hermes", "connected");
	now += 121_000;
	await runner.maintain();
	assert.equal((await runner.resolve(ref.agentId)).paneState, "parked");
	assert.equal(hc.terminals.has("hermes/t2"), false);
});

/** An `hc` that routes like hc 0.1.19: HC_SOCKET, then HC_SESSION, then the terminal's inherited socket. */
function routingHc(dir: string) {
	const bin = join(dir, "hc");
	writeFileSync(bin, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const request = await new Promise((resolve) => createInterface({ input: process.stdin }).once('line', (line) => resolve(JSON.parse(line))));
const socket = (path) => path && path.split('/').pop().replace(/\\.sock$/, '');
const core = socket(process.env.HC_SOCKET) || process.env.HC_SESSION || socket(process.env.HC_TERMINAL_SOCKET) || 'default';
const reply = (result) => process.stdout.write(JSON.stringify({ id: 1, jsonrpc: '2.0', result }) + '\\n');
if (process.env.HC_TEST_NO_ID) reply({ core: {} });
else if (request.method === 'server.status') reply({ core: { id: 'id-' + core, name: core } });
else if (request.method === 'terminal.list') reply({ terminals: [], machines: [] });
else if (request.method === 'machine.list') reply({ machines: [] });
else process.stdout.write(JSON.stringify({ id: 1, jsonrpc: '2.0', error: { message: 'no terminal', data: { kind: 'not_found' } } }) + '\\n');
`);
	chmodSync(bin, 0o755);
	return bin;
}

test("app runners tag records with the core hc actually reaches, and leave another core's live agent alone", {
	skip: process.platform === "win32" ? "Fixture requires executable shebang scripts" : false, timeout: 20_000,
}, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "herdr-hc-route-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bin = routingHc(dir);
	const inside = { HC_BIN_PATH: bin, HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/run/hc/a.sock" };
	for (const [env, core] of [
		[inside, "id-a"],
		[{ ...inside, HC_SESSION: "b" }, "id-b"],
		[{ ...inside, HC_SESSION: "b", HC_SOCKET: "/run/hc/c.sock" }, "id-c"],
	] as const) assert.equal(await createHcCli(env).hostId!(), core, JSON.stringify(env));
	// A live agent of the core the inherited socket names; inferring the core from the environment would claim it.
	const f = await fixture(t, hcSessionTag("a"));
	const record = await f.runner.resolve(f.ref.agentId);
	const handlers = new Map<string, (...args: any[]) => any>();
	const notices: string[] = [];
	const pi = { on(event: string, handler: (...args: any[]) => any) { handlers.set(event, handler); }, registerTool() {}, appendEntry() {}, sendMessage() {}, sendUserMessage() {} } as unknown as ExtensionAPI;
	const ctx = { isIdle: () => true, abort() {}, ui: { notify(text: string) { notices.push(text); } }, sessionManager: { getEntries: () => [], getBranch: () => [], getSessionFile: () => undefined, getSessionId: () => "s" } } as unknown as ExtensionContext;
	for (const env of [{ ...inside, HC_SOCKET: "/run/hc/b.sock" }, { ...inside, HC_TEST_NO_ID: "1" }]) {
		await createHerdrSubagents({ root: f.root, agentDir: f.root, env, listMachines: async () => [] })(pi);
		await handlers.get("session_start")!({}, ctx);
		await new Promise((resolve) => setTimeout(resolve, 1500));
		await handlers.get("session_shutdown")!({ reason: "quit" });
		assert.equal((await f.runner.read(f.ref)).phase, "queued", JSON.stringify(env));
	}
	assert.equal(record.herdrSession, hcSessionTag("a"));
	assert.match(notices.join("\n"), /did not name its core/, "without a core id nothing is maintained");
});

/** An app Pi whose core identification fails `failures` times, counting what its session does. */
async function identifying(t: test.TestContext, failures: number, options: { locked?: boolean } = {}) {
	const root = mkdtempSync(join(tmpdir(), "herdr-hc-id-"));
	const counts = { id: 0, published: 0, listed: 0, prompts: 0 };
	let live: HerdrAgentRef | undefined;
	const client = {
		async hostId() { if (++counts.id <= failures) throw new Error("status timed out"); return "core-a"; },
		async isAlive() { return !!live; },
		async launch(task: { name: string; args: string[] }) { live = { paneId: "t2", name: task.name, session: task.args[1], status: "idle", focused: false }; return { paneId: "t2" }; },
		async getAgent() { return live; }, async getPane() { return live; },
		async listAgents() { counts.listed++; return live ? [live] : []; }, async listPanes() { counts.listed++; return live ? [live] : []; },
		async showLabel() {}, async publishSession(_pane: string, session?: string) { if (session) counts.published++; }, async closePane() { live = undefined; },
	} as unknown as HerdrClient;
	const parent = new HerdrRunner({ root, client, herdrSession: hcSessionTag("core-a") });
	const ref = await parent.spawn({ prompt: "task", description: "task", subagentType: "Explore", cwd: root, paneId: "t1", runInBackground: true, resolved: {} });
	const record = await parent.resolve(ref.agentId);
	const sessionId = JSON.parse(readFileSync(record.sessionFile, "utf8").split("\n")[0]).id;
	const handlers = new Map<string, (...args: any[]) => any>();
	const notices: string[] = [];
	const tools: string[] = [];
	const pi = {
		on(event: string, handler: (...args: any[]) => any) { handlers.set(event, handler); }, registerTool(tool: { name: string }) { tools.push(tool.name); },
		appendEntry() {}, sendMessage() {}, sendUserMessage() { counts.prompts++; }, setActiveTools() {}, getActiveTools: () => [],
	} as unknown as ExtensionAPI;
	await createHerdrSubagents({ root, agentDir: root, env: { HC_TERMINAL_ID: "t2" }, client, listMachines: async () => [] })(pi);
	const ctx = { isProjectTrusted: () => true, isIdle: () => true, abort() {}, ui: { notify(text: string) { notices.push(text); } },
		sessionManager: { getEntries: () => [], getBranch: () => [], getSessionFile: () => record.sessionFile, getSessionId: () => sessionId } } as unknown as ExtensionContext;
	let shut = false;
	const shutdown = async () => { if (!shut) { shut = true; await handlers.get("session_shutdown")!({ reason: "quit" }); } };
	// Another pane holds the write lock past the store's busy timeout, so the session's store cannot open.
	let lock: DatabaseSync | undefined;
	if (options.locked) {
		lock = new DatabaseSync(join(root, "control.sqlite"));
		lock.exec("BEGIN IMMEDIATE");
	}
	const unlock = () => { lock?.exec("ROLLBACK"); lock?.close(); lock = undefined; };
	t.after(async () => { unlock(); await shutdown(); await parent.close(); rmSync(root, { recursive: true, force: true }); });
	return { counts, notices, tools, shutdown, unlock, start: () => handlers.get("session_start")!({}, ctx) };
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("an app session whose core identification fails once begins, once, when a retry identifies it", { timeout: 15_000 }, async (t) => {
	const f = await identifying(t, 1);
	await f.start();
	assert.deepEqual(f.counts, { id: 1, published: 0, listed: 0, prompts: 0 }, "nothing runs before identification");
	assert.deepEqual(f.notices, ["Herdr coordination: status timed out"]);
	for (let count = 0; count < 100 && !f.tools.includes("needs_answer"); count++) await settle(20);
	await settle(600);
	assert.ok(f.tools.includes("needs_answer"), "the child attached");
	assert.equal(f.counts.id, 2);
	assert.equal(f.counts.published, 1);
	assert.equal(f.counts.prompts, 1, "it took its pending task");
	assert.ok(f.counts.listed > 0, "polling and maintenance run");
	assert.equal(f.tools.filter((name) => name === "needs_answer").length, 1);
});

test("an app session that cannot identify its core maintains nothing and stops retrying at shutdown", { timeout: 15_000 }, async (t) => {
	const f = await identifying(t, Infinity);
	await f.start();
	await settle(1000);
	assert.ok(f.counts.id >= 3, "it keeps retrying while the session lasts");
	assert.deepEqual(f.notices, ["Herdr coordination: status timed out"], "one notice for a repeated failure");
	assert.deepEqual({ published: f.counts.published, listed: f.counts.listed, prompts: f.counts.prompts }, { published: 0, listed: 0, prompts: 0 });
	await f.shutdown();
	const after = f.counts.id;
	await settle(1500);
	assert.equal(f.counts.id, after, "no retry outlives the session");
	assert.equal(f.tools.includes("needs_answer"), false);
});

test("an app session whose store cannot open yet retries without crashing, then begins exactly once", { timeout: 40_000 }, async (t) => {
	const unhandled: unknown[] = [];
	const record = (reason: unknown) => { unhandled.push(reason); };
	process.on("unhandledRejection", record);
	t.after(() => { process.off("unhandledRejection", record); });
	// Identification fails once, so the store's failure comes from a timer-launched retry.
	const f = await identifying(t, 1, { locked: true });
	await f.start();
	for (let count = 0; count < 600 && !/database is locked/.test(f.notices.join("\n")); count++) await settle(20);
	assert.match(f.notices.join("\n"), /database is locked/);
	assert.deepEqual({ published: f.counts.published, listed: f.counts.listed, prompts: f.counts.prompts }, { published: 0, listed: 0, prompts: 0 }, "nothing half-started");
	f.unlock();
	for (let count = 0; count < 300 && !f.tools.includes("needs_answer"); count++) await settle(20);
	await settle(600);
	assert.equal(f.tools.filter((name) => name === "needs_answer").length, 1, "attached once");
	assert.equal(f.counts.published, 1);
	// Its task may have expired while the store stayed locked past the start window; it is never delivered twice.
	assert.ok(f.counts.prompts <= 1, "never took its task twice");
	assert.ok(f.counts.listed > 0, "polling runs");
	await f.shutdown();
	const listed = f.counts.listed;
	await settle(600);
	assert.equal(f.counts.listed, listed, "polling stopped at shutdown");
	assert.deepEqual(unhandled, []);
});

test("an app session shut down while its store cannot open cleans up and stops retrying", { timeout: 40_000 }, async (t) => {
	const unhandled: unknown[] = [];
	const record = (reason: unknown) => { unhandled.push(reason); };
	process.on("unhandledRejection", record);
	t.after(() => { process.off("unhandledRejection", record); });
	const f = await identifying(t, 0, { locked: true });
	await f.start();
	assert.match(f.notices.join("\n"), /database is locked/);
	await f.shutdown();
	const attempts = f.counts.id;
	f.unlock();
	await settle(1500);
	assert.equal(f.counts.id, attempts, "no retry outlives the session");
	assert.deepEqual({ published: f.counts.published, listed: f.counts.listed, prompts: f.counts.prompts }, { published: 0, listed: 0, prompts: 0 });
	assert.equal(f.tools.includes("needs_answer"), false);
	assert.deepEqual(unhandled, []);
});
