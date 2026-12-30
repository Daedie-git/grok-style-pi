// The sidecar launcher's runner front-end: Claude Code owns persistent Pi or Claude Code sidecars that herdr-runner
// launches, supervises and resumes. scripts/sidecar runs it.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readGlobalOption, ROLES } from "../hooks/global-options.ts";
import { QUEUED_STEER } from "../hooks/receipt.ts";
import { claudeEffort, DEFAULT_CLAUDE_MODELS } from "../herdr-runner/src/child-policy.ts";
import { HerdrParent, RemoteProtocolError, type ParentOptions } from "../herdr-runner/src/parent.ts";
import { MachineSelectionError } from "../herdr-runner/src/client.ts";
import { qualifiedAgentId, type HerdrRunner, type SpawnRequest } from "../herdr-runner/src/runner.ts";
import { isTerminal, type RunRef, type RunSnapshot } from "../herdr-runner/src/state.ts";
import { acceptTimeoutSeconds, Checks } from "./checks.ts";
import { machineConfig, mapPath, syncMachine } from "./sync.ts";
import { claudeAncestry, onPath, sessionContext } from "./hook.ts";
import { announcesFurycrew, countRefusal, FURYCREW_INSTEAD, furycrewRunsLocalAgents } from "../herdr-runner/src/local-agents.ts";
import { coopReview } from "./coop.ts";
import { toplevel } from "../herdr-runner/src/review-git.ts";
import { answerPrompt, claudeQuestion, notePrompt, profileInstructions, roleInstructions } from "./prompts.ts";
import { loadProfile, profileSkills, profileTools, type Profile } from "./profile.ts";
import { gateCheck } from "../herdr-runner/src/publish-gate.ts";
import { Rejections, rejectionPrompt } from "./rejections.ts";
import { captureDiff, diffPrompt, freshnessBaseline, planPrompt, unreviewedSince } from "./review.ts";
import { readReview, recordOutcome, reviewOutcomes, reviewRepo } from "../herdr-runner/src/review-record.ts";
import { claudeStarter, parseSessionStart, recordTranscript, recordedTranscript } from "./session.ts";
import { REVIEW_AGENTS, SlotState, acquireLock, ownerName, requestId, slotName, stateDir, type Backend, type Role, type SlotRecord } from "./state.ts";

/** Exit codes the plugin's job messages and the skill rely on. */
export const EXIT = { report: 0, failed: 1, noReport: 2, question: 3, duplicate: 4, blocked: 5, validationFailed: 6, busy: 7 } as const;

/** The launcher commands. */
// The band refuses commands outside INLINE, JOB_COMMANDS and INTERNAL in hooks/jobs.ts; add a new command there too.
export const RUNNER_COMMANDS = new Set([
	"ask", "answer", "note", "steer", "status", "report", "stop", "wait", "maintain", "finish-orphans",
	"plan", "diff", "unreviewed", "push-gate", "reject", "keep", "unkeep", "session-start", "coop-review", "sync-machine",
]);

export interface Io {
	stdout(text: string): void;
	stderr(text: string): void;
	stdin(): Promise<string>;
}

export interface CliOptions {
	env?: NodeJS.ProcessEnv;
	cwd?: string;
	parent?: ParentOptions;
	/** Starts the detached pass that closes finished panes after a request returns. */
	maintainLater?: () => void;
	/** Interval of "still working" lines on stderr. */
	progressMs?: number;
	pollMs?: number;
	/** Grace period before SIGKILL for an acceptance command that timed out. */
	acceptGraceMs?: number;
	/** Delay between attempts to reopen a dropped machine channel. */
	reconnectMs?: number;
	/** How long `maintain` keeps panes under supervision. */
	maintainMs?: number;
	/** How long `finish-orphans` waits for its checks. */
	orphansMs?: number;
}

interface Globals { slot: string; slotNamed?: boolean; role?: Role; agent?: Backend; machine?: string; remoteCwd?: string; profileFile?: string; model?: string; thinking?: string }

/** Requests whose report the launcher checks after delivery. */
const CHECKED = new Set(["ask", "answer", "steer"]);

class UsageError extends Error {}

/** Slot locks use node:sqlite, whose experimental notice would otherwise lead every report. */
const NODE_FLAGS = ["--disable-warning=ExperimentalWarning"];

interface RequestOptions {
	keep?: boolean;
	/** Identifies the request for duplicate detection; defaults to the text's digest. */
	key?: string;
	/** The question this request answers; it must still be unanswered once the slot lock is held. */
	answers?: string;
	/** Review header shared by all requests about this artifact. */
	review?: string;
	/** Updates the slot's checks under its lock, once its machine is known. */
	prepare?: (machine?: string) => void;
}

function parse(argv: string[]): { globals: Globals; command: string; rest: string[] } {
	const globals: Globals = { slot: "1" };
	let i = 0;
	for (; i < argv.length && argv[i].startsWith("--"); i += 2) {
		const { deny, key, value } = readGlobalOption(argv[i], argv[i + 1]);
		if (deny !== undefined) throw new UsageError(deny);
		switch (key) {
			case "role": globals.role = value; break;
			case "agent": globals.agent = value; break;
			case "slot": globals.slotNamed = true; globals.slot = value; break;
			default: globals[key] = value;
		}
	}
	return { globals, command: argv[i] ?? "", rest: argv.slice(i + 1) };
}

/** The Claude conversation that owns sidecars: its transcript, matched by Herdr against the session ID it reports. */
export function claudeTranscript(env: NodeJS.ProcessEnv, id = env.CLAUDE_CODE_SESSION_ID): string | undefined {
	if (!id || !/^[A-Za-z0-9-]+$/.test(id)) return undefined;
	const projects = join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
	try {
		for (const project of readdirSync(projects)) {
			const file = join(projects, project, `${id}.jsonl`);
			if (existsSync(file)) return file;
		}
	} catch {}
	// Only the name identifies the owner; a session that has not written its transcript yet still has this one.
	return join(projects, `${id}.jsonl`);
}

function repoSkills(cwd: string): string[] {
	const root = toplevel(cwd);
	const path = root ? join(root, ".claude", "skills") : undefined;
	return path && existsSync(path) && statSync(path).isDirectory() ? [path] : [];
}

const RECONNECT_MS = 10_000;
const RELAY_MS = 1000;
const ORPHANS_MS = 25_000;
interface Outage { limit: number; deadline: number; retrying: boolean }
class Stalled extends Error {}

/** SIDECAR_RECONNECT_S in ms: how long a request on another machine waits for its dropped channel to reopen. */
function reconnectLimit(env: NodeJS.ProcessEnv): number {
	const seconds = Number(env.SIDECAR_RECONNECT_S ?? 3600);
	if (!Number.isFinite(seconds) || seconds < 0 || seconds * 1000 > 2 ** 31 - 1) throw new Error("SIDECAR_RECONNECT_S must be a number of seconds from 0 to 2147483");
	return seconds * 1000;
}

/** Rejects with Stalled when WORK takes longer than MS. */
async function within<T>(work: Promise<T>, ms: number, machine: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Stalled(`no reply from ${machine}`)), Math.max(0, ms)); })]);
	} finally { clearTimeout(timer); }
}
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

function reportQuestion(snapshot: RunSnapshot, backend: Backend): { report: string; question?: string } {
	const report = snapshot.result ?? "";
	if (snapshot.phase === "needs-answer") return { report, question: report.trim() };
	return snapshot.phase === "completed" && backend === "claude" ? claudeQuestion(report) : { report };
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function piDefaultModel(agentDir: string): string {
	const file = join(agentDir, "settings.json");
	let settings;
	try { settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) : undefined; }
	catch { throw new Error(`invalid Pi settings: ${file}`); }
	const { defaultProvider, defaultModel } = settings ?? {};
	if (typeof defaultProvider !== "string" || !defaultProvider.trim() || typeof defaultModel !== "string" || !defaultModel.trim()) {
		throw new Error(`Set defaultProvider and defaultModel in ${file} or pass --model provider/model`);
	}
	return `${defaultProvider.trim()}/${defaultModel.trim()}`;
}

function modelConfig(env: NodeJS.ProcessEnv, role: Role) {
	const file = env.SIDECAR_CONFIG_FILE || join(env.HOME || homedir(), ".config", "claude-sidecar", "config.json");
	let config: { claudeModels?: unknown; piModel?: unknown } = {};
	try { if (existsSync(file)) config = JSON.parse(readFileSync(file, "utf8")); }
	catch { throw new Error(`invalid sidecar configuration: ${file}`); }
	if (!config) throw new Error(`invalid sidecar configuration: ${file}`);
	const { claudeModels = DEFAULT_CLAUDE_MODELS, piModel } = config;
	if (!Array.isArray(claudeModels) || claudeModels.some((model) => typeof model !== "string" || !model.trim())) throw new Error(`claudeModels in ${file} must be a list of model ids`);
	let selected: string | undefined;
	if (piModel !== undefined) {
		const invalid = `piModel in ${file} must be a model id or a role map of model ids`;
		if (typeof piModel === "string" && piModel.trim()) selected = piModel.trim();
		else if (piModel && typeof piModel === "object" && !Array.isArray(piModel)) {
			const models = new Map<string, string>();
			for (const [key, value] of Object.entries(piModel)) {
				// `reviewer` always runs Claude Code; pi reviews run as `adversarial-reviewer`.
				if (key === "reviewer") throw new Error(`piModel role reviewer in ${file} runs Claude Code; use adversarial-reviewer for pi reviews`);
				if (key !== "default" && !(ROLES as readonly string[]).includes(key)) throw new Error(`unknown piModel role ${key} in ${file}`);
				if (typeof value !== "string" || !value.trim()) throw new Error(invalid);
				models.set(key, value.trim());
			}
			selected = models.get(role) ?? models.get("default");
		} else throw new Error(invalid);
	}
	return { claudeModels: claudeModels.map((model: string) => model.trim()), piModel: selected };
}

/** A Claude model normalized against the allowlist (`opus` names the first listed Opus); for Claude Code every name must be listed. */
function allowedClaudeModel(model: string, allowed: string[], claudeCode = false): string {
	if (!claudeCode && !/claude|opus|sonnet|haiku|fable|^anthropic\//i.test(model)) return model;
	const prefix = /^anthropic\//i.test(model) ? "anthropic/" : "";
	const id = model.slice(prefix.length).toLowerCase();
	const found = ["opus", "sonnet", "haiku", "fable"].includes(id) ? allowed.find((item) => item.toLowerCase().includes(id)) : allowed.find((item) => item.toLowerCase() === id);
	if (!found) throw new Error(`model ${model} is not allowed; Claude sidecars run ${allowed.join(" or ") || "no Claude model"}`);
	return prefix + found;
}

/** Resolve only shorthand whose provider is already known; Pi can have the same model ID under several providers. */
function qualifyPiModel(model: string, reference?: string): string {
	if (/^[^/]+\/.+$/.test(model)) return model;
	const slash = reference?.indexOf("/") ?? -1;
	if (reference && slash > 0 && reference.slice(slash + 1) === model) return reference;
	throw new UsageError(`Pi model ${JSON.stringify(model)} needs a provider; use provider/model or omit the override to use the slot or role default. Set piModel and SIDECAR_MODEL to provider/model.`);
}

function furyChoice(env: NodeJS.ProcessEnv, prefix: "FURYBOT_HELPER" | "FURYBOT_STARTER") {
	const model = env[`${prefix}_MODEL`];
	const thinking = env[`${prefix}_EFFORT`];
	if (model === undefined && thinking === undefined) return;
	if (!model || !/^(?:claude-[\w.-]+|[^/\s]+\/\S+)$/.test(model) || !thinking || !["low", "medium", "high", "xhigh", "max"].includes(thinking)) {
		throw new UsageError(`Set ${prefix}_MODEL (claude-* or provider/model) and ${prefix}_EFFORT (low, medium, high, xhigh or max) together`);
	}
	return { model, thinking };
}

/** Resolve only a new helper. Neither a reviewer nor a follow-up consults the starter's current settings. */
function helperOptions(globals: Globals, env: NodeJS.ProcessEnv, transcript?: string): Globals {
	const agent = globals.agent ?? (globals.profileFile ? "pi" : undefined);
	const starter = () => {
		const launch = furyChoice(env, "FURYBOT_STARTER");
		if (!launch && env.PI_PROVIDER && env.PI_MODEL) return { model: `${env.PI_PROVIDER}/${env.PI_MODEL}`, thinking: env.PI_REASONING_LEVEL };
		// /model and /effort can change after launch. A new transcript may not have a turn yet.
		return claudeStarter(transcript) ?? launch;
	};
	if (globals.model) {
		const backend = agent ?? (/^(claude-[^/]+|opus|sonnet|haiku|fable)$/.test(globals.model) ? "claude" : "pi");
		const level = globals.thinking || starter()?.thinking;
		return { ...globals, agent: backend, thinking: globals.thinking || (backend === "claude" ? claudeEffort(level) : level) };
	}
	const selected = furyChoice(env, "FURYBOT_HELPER");
	const choice = selected ?? starter();
	if (!choice) return globals;
	const backend = choice.model.includes("/") ? "pi" : "claude";
	if (agent && agent !== backend) {
		if (selected) throw new UsageError(`Models selects ${choice.model}, incompatible with ${agent}; omit the backend or specify a task model`);
		return globals;
	}
	return { ...globals, agent: backend, model: choice.model, thinking: globals.thinking || choice.thinking };
}

export class SidecarCli {
	private readonly env: NodeJS.ProcessEnv;
	private readonly cwd: string;
	private readonly parent: HerdrParent;
	private readonly owner: string;
	private readonly dir: string;
	private readonly options: CliOptions;
	private readonly io: Io;
	private readonly ownerSession: string | undefined;

	constructor(io: Io, options: CliOptions = {}) {
		this.io = io;
		this.options = options;
		this.env = options.env ?? process.env;
		this.cwd = options.cwd ?? process.cwd();
		this.parent = new HerdrParent({ env: this.env, remoteCwdOption: "--remote-cwd", ...options.parent });
		this.owner = ownerName(this.env, this.parent.hc ? "hc" : "herdr");
		this.dir = stateDir(this.env);
		// SessionStart records the transcript for Claude versions that do not export their session ID.
		this.ownerSession = claudeTranscript(this.env) ?? recordedTranscript(this.dir, this.owner);
	}

	private profile: Profile | undefined;

	async run(argv: string[]): Promise<number> {
		try {
			const { globals, command, rest } = parse(argv);
			if (!RUNNER_COMMANDS.has(command)) throw new UsageError(`${command || "no command"} is not a sidecar command`);
			if (command === "unreviewed") return this.unreviewed();
			if (command === "push-gate") return await this.pushGate();
			if (command === "session-start") { await this.parent.load(); return await this.sessionStart(); }
			if (command === "reject" && rest[0] === "--overrule") return await this.overrule(globals, rest);
			if (!this.parent.paneId) {
				// Hook entries start maintenance outside Herdr too; there is no owner to maintain.
				if (command === "maintain") return EXIT.report;
				throw new UsageError("run inside a herdr pane or a Herdr app terminal");
			}
			await this.parent.load();
			if (globals.profileFile) this.profile = this.bindProfile(globals);
			const slot = new SlotState(this.dir, slotName(this.owner, globals.slot));
			switch (command) {
				case "ask": return await this.ask(slot, globals, rest);
				case "answer": return await this.answer(slot, globals, rest);
				case "note": return await this.request(slot, globals, "note", notePrompt(await this.text(rest)));
				case "steer": return await this.steer(slot, globals, rest);
				case "plan": return await this.plan(slot, globals, rest);
				case "diff": return await this.diff(slot, globals, rest);
				case "reject": return await this.reject(slot, globals, rest);
				case "keep": return await this.keep(slot, globals, rest, true);
				case "unkeep": return await this.keep(slot, globals, rest, false);
				case "coop-review": return await this.coop(globals, rest);
				case "sync-machine": {
					if (rest.length !== 1) throw new UsageError("usage: sidecar sync-machine NAME");
					const machine = await this.parent.findMachine(rest[0]);
					if (!machine.target) throw new UsageError(`machine '${machine.label}' has no SSH target`);
					return syncMachine(machine, this.cwd, this.env, (text) => this.io.stdout(text));
				}
				case "status": return await this.status();
				case "report": return this.report(slot);
				case "stop": return await this.stop(slot, globals, rest);
				case "wait": return await this.waitCurrent(slot);
				case "maintain": return await this.maintain();
				case "finish-orphans": return await this.finishOrphans();
			}
			return EXIT.failed;
		} catch (error) {
			this.io.stderr(`sidecar: ${error instanceof Error ? error.message : String(error)}\n`);
			return EXIT.failed;
		} finally {
			await this.parent.close().catch(() => undefined);
		}
	}

	private bindProfile(globals: Globals): Profile {
		const profile = loadProfile(resolve(this.cwd, globals.profileFile!));
		// Profiles run pi, so their reviewer is Claude's adversarial reviewer.
		const role = profile.role === "reviewer" ? "adversarial-reviewer" : profile.role;
		if (globals.role && globals.role !== role) throw new UsageError(`--role conflicts with profile role ${profile.role}`);
		globals.role = role;
		return profile;
	}

	private async text(rest: string[]): Promise<string> {
		if (rest.length === 1 && rest[0] === "-") return (await this.io.stdin()).trim();
		const text = rest.join(" ").trim();
		if (!text) throw new UsageError("missing TEXT");
		return text;
	}

	private async ask(slot: SlotState, globals: Globals, rest: string[]): Promise<number> {
		let keep: boolean | undefined;
		let clear = false;
		const accept: string[] = [];
		const scope: string[] = [];
		const words = [...rest];
		for (;;) {
			const flag = words[0];
			if (flag === "--keep") keep = true;
			else if (flag === "--no-checks") clear = true;
			else if (flag === "--accept" || flag === "--scope") {
				if (!words[1]) throw new UsageError(flag === "--accept" ? "--accept requires a command" : "--scope requires a path glob");
				(flag === "--accept" ? accept : scope).push(words[1]);
				words.shift();
			} else break;
			words.shift();
		}
		const text = await this.text(words);
		const checked = accept.length + scope.length > 0 || clear;
		const checks = new Checks(this.dir, slot.name);
		// An ask that changes checks identifies itself by its arguments, since its prompt depends on the checks.
		const key = checked ? sha256([text, ...accept, "--", ...scope, clear ? "clear" : ""].join("\0")) : undefined;
		return this.request(slot, globals, "ask", text, {
			keep, key,
			prepare: checked ? (machine) => {
				if (machine && !clear) throw new UsageError("--accept and --scope run in this checkout; they are not supported for a slot on another machine");
				if (clear) checks.clear(); else checks.save(this.cwd, accept, scope);
			} : undefined,
		});
	}

	private async answer(slot: SlotState, globals: Globals, rest: string[]): Promise<number> {
		const pending = slot.pendingQuestion();
		if (!pending) throw new UsageError(`no pending question in slot ${globals.slot}; use: sidecar --slot ${globals.slot} ask TEXT for a new request`);
		return this.request(slot, globals, "answer", answerPrompt(await this.text(rest)), { answers: pending.id, review: pending.review });
	}

	private async steer(slot: SlotState, globals: Globals, rest: string[]): Promise<number> {
		const text = await this.text(rest);
		const record = slot.read();
		if (record) {
			const { id, runner } = await this.parent.routeLive(record.agentId);
			const agent = await runner.resolve(id);
			const snapshot = await runner.read({ agentId: id, runId: agent.currentRunId });
			if (!isTerminal(snapshot.phase)) {
				await runner.steer({ agentId: id, runId: agent.currentRunId }, text);
				this.io.stdout(QUEUED_STEER);
				return EXIT.report;
			}
		}
		return this.request(slot, globals, "steer", text);
	}

	/** Starts or resumes the slot's agent with TEXT, waits for its report and prints it. */
	private async request(slot: SlotState, globals: Globals, kind: string, text: string, options: RequestOptions = {}): Promise<number> {
		const hash = options.key ?? sha256(text);
		const existing = slot.read();
		if (existing?.inflight === hash) {
			this.io.stderr("sidecar: an identical request is already in flight on this slot; wait for it\n");
			return EXIT.duplicate;
		}
		const release = await slot.lock();
		try {
			if (options.answers && slot.pendingId() !== options.answers) throw new UsageError(`slot ${globals.slot}'s question was already answered; check its report before sending another request`);
			let record = slot.read();
			if (record) this.assertBinding(record, globals);
			this.assertProfile(record, globals);
			const role = record?.role ?? globals.role ?? "adversarial-reviewer";
			if (options.review && !REVIEW_AGENTS[role]) throw new UsageError(`slot ${globals.slot} is not a reviewer; use another slot`);
			// A slot that exists still gets answers and notes, so that its task can finish. All else would be a new one.
			if (!(record && ["answer", "note"].includes(kind)) && !REVIEW_AGENTS[role] && !(record ? record.machine : globals.machine) && furycrewRunsLocalAgents(this.env)) {
				countRefusal("claude", `${role} sidecar`, this.env);
				throw new UsageError(`no local ${role} sidecars now. ${FURYCREW_INSTEAD} Sidecars stay for reviews and, with --machine, for work on other machines`);
			}
			if (kind === "reject" && options.review && options.review !== record?.review) throw new UsageError("the slot's review changed while launching the rejection; check its latest report");
			options.prepare?.(record ? record.machine : globals.machine);
			const checks = new Checks(this.dir, slot.name);
			const validation = !options.review && CHECKED.has(kind) && checks.active()
				? { checks, seconds: acceptTimeoutSeconds(this.env, (message) => this.io.stderr(message)) } : undefined;
			if (!record && !REVIEW_AGENTS[role]) globals = helperOptions(globals, this.env, this.ownerSession);
			const backend = record?.agent ?? REVIEW_AGENTS[role] ?? globals.agent ?? "pi";
			const prompt = kind === "ask" && role === "implementer" ? `${text}\n\n${checks.contract(validation?.seconds, backend)}` : text;
			const local = await this.parent.local();
			await this.publishOwner();
			await this.adoptTranscript(local).catch(() => undefined);
			let ref: RunRef;
			let runner: HerdrRunner;
			let reviewStarted = Date.now();
			if (record) {
				const routed = await this.parent.routeLive(record.agentId);
				runner = routed.runner;
				const agent = await runner.resolve(routed.id);
				// An existing slot may have saved a bare model before fresh launches required a provider.
				if (globals.model && globals.model !== agent.model) {
					const requested = record.agent === "pi" ? qualifyPiModel(globals.model, agent.model) : globals.model;
					if (requested !== agent.model) throw new UsageError(`slot ${globals.slot} runs ${agent.model}; use stop --fresh or a new slot for ${requested}`);
				}
				// A model removed from claudeModels ends its slot's conversation. The recorded name must be listed as is: an alias
				// such as `opus` may have meant another model when the slot started.
				const { claudeModels: allowed } = modelConfig(this.env, record.role);
				if (agent.model && allowedClaudeModel(agent.model, allowed, agent.runtime === "claude-code") !== agent.model) {
					throw new Error(`model ${agent.model} is not allowed; Claude sidecars run ${allowed.join(" or ") || "no Claude model"}`);
				}
				// A run left by a killed launcher finishes before this one starts.
				const previous = await this.settle(slot, local, runner, { agentId: routed.id, runId: agent.currentRunId });
				runner = previous.runner;
				if (previous.snapshot.phase === "blocked") return this.blocked(agent.herdrName);
				if (options.keep) await runner.store.setKeep(routed.id, true);
				const caller = { ...await this.parent.caller(runner, agent.cwd ?? this.cwd, this.ownerSession), inbox: slot.inbox };
				reviewStarted = Date.now();
				ref = await runner.resume(routed.id, prompt, undefined, true, caller);
			} else {
				if (globals.agent && globals.agent !== backend) throw new UsageError(`--role ${role} runs ${backend}; --role ${role === "reviewer" ? "adversarial-reviewer" : "reviewer"} runs ${globals.agent}`);
				const machine = globals.machine;
				runner = machine ? await this.parent.machine(machine) : local;
				if (machine) this.parent.remember(machine);
				ref = await runner.spawn({ ...await this.spawnRequest(runner, role, backend, prompt, globals, options.keep), inbox: slot.inbox });
				record = { agentId: qualifiedAgentId(ref.agentId, runner.machine), role, agent: backend, ...(machine ? { machine } : {}), ...(this.profile ? { profile: this.profile.hash } : {}) };
			}
			const id = requestId(kind, slot.name);
			slot.write({ ...record, inflight: hash, ...(kind === "diff" ? { review: options.review } : {}) });
			const path = slot.reportPath(id);
			this.io.stdout(`# Sidecar report (${path})\n`);
			// Shown at once too: a run that blocks on a prompt never gets as far as its report.
			if (ref.warning) this.io.stderr(`sidecar: ${ref.warning}\n`);
			slot.beginRequest(id, Math.floor(Date.now() / 1000), record.machine);
			if (kind === "answer") slot.pending(slot.pendingId(), id, options.review);
			try {
				slot.saveRunReport(ref.runId, { id, validation: validation ? "pending" : undefined, review: options.review ? { file: options.review, started: reviewStarted } : undefined });
				const settled = await this.settle(slot, local, runner, ref, id);
				return await this.deliver(slot, record, settled.runner, ref, settled.snapshot, id, kind, globals.slot, validation);
			} finally {
				await slot.completeRequest(record.agentId, id, Math.floor(Date.now() / 1000));
			}
		} finally {
			release();
			this.options.maintainLater?.();
		}
	}

	/** A profile binds a fresh local Pi conversation; later requests must carry the same profile or none. */
	private assertProfile(record: SlotRecord | undefined, globals: Globals): void {
		const profile = this.profile;
		if (!profile) return;
		if ((record ? record.agent : globals.agent ?? REVIEW_AGENTS[globals.role!] ?? "pi") !== "pi") throw new UsageError("role profiles support --agent pi only");
		if (record ? record.machine : globals.machine) throw new UsageError("role profiles run on this machine only");
		if (record && !record.profile) throw new UsageError("cannot attach a profile to an unprofiled conversation; use stop --fresh first");
		if (record && record.profile !== profile.hash) throw new UsageError("slot profile differs; use stop --fresh before attaching a different profile");
	}

	private assertBinding(record: SlotRecord, globals: Globals): void {
		if (globals.role && globals.role !== record.role) throw new UsageError(`slot ${globals.slot} is already a ${record.role}; use a new slot for ${globals.role}`);
		if (globals.agent && globals.agent !== record.agent) throw new UsageError(`slot ${globals.slot} already runs ${record.agent}; use a new slot for ${globals.agent}`);
		if (globals.machine && globals.machine !== record.machine) throw new UsageError(`slot ${globals.slot} runs ${record.machine ? `on ${record.machine}` : "locally"}; use a new slot for ${globals.machine}`);
	}

	private async spawnRequest(runner: HerdrRunner, role: Role, agent: Backend, prompt: string, globals: Globals, keep?: boolean): Promise<SpawnRequest> {
		const machine = runner.machine;
		// --remote-cwd, then this directory mapped through machines.json `paths`, then the machine's configured cwd.
		const cwd = !machine ? this.cwd : globals.remoteCwd?.trim()
			|| mapPath(machineConfig(await this.parent.findMachine(machine), this.env), this.cwd)
			|| this.parent.machineCwd(machine) || this.cwd;
		const reviewer = role in REVIEW_AGENTS;
		const profile = this.profile;
		// Pi finds .pi/skills itself; Claude Code repositories keep theirs in .claude/skills. A profile names its own.
		const skills = profile ? profileSkills(profile, this.env.HOME || homedir()) : !machine && agent === "pi" ? repoSkills(this.cwd) : [];
		const { claudeModels: allowed, piModel } = modelConfig(this.env, role);
		let selected: string;
		if (agent === "claude") {
			selected = globals.model || this.env.SIDECAR_CLAUDE_MODEL || allowed[0];
			if (!selected) throw new Error("claudeModels is empty; no Claude model is allowed");
		} else {
			const override = globals.model || this.env.SIDECAR_MODEL;
			const reference = piModel ?? (override?.includes("/") ? override : piDefaultModel(this.parent.deps.agentDir));
			selected = qualifyPiModel(override || reference, reference);
		}
		const checked = allowedClaudeModel(selected, allowed, agent === "claude");
		const thinking = reviewer || role === "researcher" ? "high" : "medium";
		return {
			runtime: agent === "claude" ? "claude-code" : "pi",
			prompt,
			description: `${role} sidecar, slot ${globals.slot}`,
			name: `sidecar-${globals.slot}-${role}`,
			subagentType: role,
			model: checked,
			thinking: globals.thinking || this.env.SIDECAR_THINKING || thinking,
			runInBackground: true,
			keep,
			cwd,
			definitionsCwd: this.cwd,
			resolved: profile
				? { instructions: profileInstructions(profile.prompt), allowedTools: profileTools(profile) }
				: { instructions: roleInstructions(role, agent) },
			...(skills.length ? { skills } : {}),
			agentDir: this.parent.deps.agentDir,
			...(await this.parent.caller(runner, cwd, this.ownerSession)),
		};
	}

	/** In the Herdr app, Claude's terminal carries no session; label it so owner-gone cleanup can judge it. */
	private async publishOwner(): Promise<void> {
		const pid = Number(this.env.CLAUDE_PID);
		if (!this.parent.hc || !this.ownerSession || !Number.isSafeInteger(pid) || pid <= 0) return;
		await this.parent.deps.client.publishSession?.(this.parent.paneId, this.ownerSession, pid).catch(() => undefined);
	}

	/**
	 * Maintains coordination until RUN ends or blocks; prints a progress line while it works. A dropped machine channel
	 * is reopened while the run continues there; returns the runner that read the final snapshot.
	 */
	private async settle(slot: SlotState, local: HerdrRunner, runner: HerdrRunner, ref: RunRef, label?: string): Promise<{ snapshot: RunSnapshot; runner: HerdrRunner }> {
		const poll = this.options.pollMs ?? 200;
		const progress = this.options.progressMs ?? Number(this.env.SIDECAR_PROGRESS_S ?? 60) * 1000;
		const started = this.parent.deps.now();
		let next = started + progress;
		// Lasts until a replacement channel reads the run, so a flapping machine cannot reset the budget.
		let outage: Outage | undefined;
		let relayAt = started;
		for (;;) {
			let snapshot: RunSnapshot;
			try { snapshot = await (outage ? within(runner.read(ref), outage.deadline - this.parent.deps.now(), runner.machine!) : runner.read(ref)); }
			catch (error) {
				if (!runner.machine || !(runner.store.failed || error instanceof Stalled)) throw error;
				if (!outage) {
					const limit = reconnectLimit(this.env);
					outage = { limit, deadline: this.parent.deps.now() + limit, retrying: false };
					this.io.stderr(`sidecar: lost the connection to ${runner.machine}; the run continues there, reconnecting (${messageOf(error)})\n`);
				}
				runner = await this.reconnect(runner, outage, error);
				continue;
			}
			if (outage) {
				this.io.stderr(`sidecar: reconnected to ${runner.machine}\n`);
				outage = undefined;
			}
			const settled = isTerminal(snapshot.phase) || snapshot.phase === "blocked";
			// After the snapshot: a run stores its messages before it ends, so none can follow its report.
			if (!runner.machine && (settled || this.parent.deps.now() >= relayAt)) {
				relayAt = this.parent.deps.now() + RELAY_MS;
				await this.relayMessages(slot, runner, settled);
			}
			if (settled) return { snapshot, runner };
			await this.parent.tick(local, { service: async () => undefined, reportError: (error) => { if (error) this.io.stderr(`sidecar: ${messageOf(error)}\n`); } });
			const now = this.parent.deps.now();
			if (label && progress > 0 && now >= next) {
				const seconds = Math.floor((now - started) / 1000);
				this.io.stderr(`sidecar: ${label} still working (${Math.floor(seconds / 60)}m${seconds % 60}s)\n`);
				next = now + progress;
			}
			await this.parent.deps.sleep(poll);
		}
	}

	/**
	 * Hands on what the slot's runs on this machine told Claude, also a run whose launcher died. A job leaves each message as a file that the
	 * plugin delivers at once; without such a job it goes to stderr. Acknowledged only after that. The file is named after
	 * the message, so another launcher on this slot, or a repeat, writes the same one.
	 */
	private async relayMessages(slot: SlotState, runner: HerdrRunner, last: boolean): Promise<void> {
		try {
			for (const message of await runner.store.messages(slot.inbox)) {
				const text = `Message from sidecar ${message.agent.herdrName}, sent while it works:\n\n${message.text.trimEnd()}\n`;
				const dir = this.messageDir();
				if (dir) {
					const path = join(dir, `message-${String(message.seq).padStart(10, "0")}-${message.runId.slice(0, 8)}.txt`);
					const temporary = `${path}.${process.pid}.tmp`;
					writeFileSync(temporary, text);
					renameSync(temporary, path);
				} else this.io.stderr(`sidecar: ${text}`);
				await runner.store.acknowledgeMessage(message.id);
			}
		} catch (error) {
			// They stay stored, and the next pass or request on this slot tries again.
			if (last) this.io.stderr(`sidecar: could not relay every message from the sidecar; run wait on its slot to retry: ${messageOf(error)}\n`);
		}
	}

	/** Where the plugin that started this launcher's job looks for messages, if it does (the job's record says so). */
	private messageDir(): string | undefined {
		const job = this.env.SIDECAR_JOB;
		if (!job) return undefined;
		try { return JSON.parse(readFileSync(`${job}.json`, "utf8")).messages === true ? dirname(job) : undefined; }
		catch { return undefined; }
	}

	/** Reopens a failed machine channel every RECONNECT_MS, each attempt bounded by the outage's remaining budget. */
	private async reconnect(failed: HerdrRunner, outage: Outage, last: unknown): Promise<HerdrRunner> {
		const machine = failed.machine!;
		const { now, sleep } = this.parent.deps;
		// Dropping forgets the machine at once; closing a stalled channel or setup must not hold this request.
		const drop = (expected?: HerdrRunner) => { this.parent.dropMachine(machine, expected).catch(() => undefined); };
		drop(failed);
		for (;;) {
			if (outage.retrying) await sleep(Math.max(0, Math.min(this.options.reconnectMs ?? RECONNECT_MS, outage.deadline - now())));
			outage.retrying = true;
			const remaining = outage.deadline - now();
			if (remaining <= 0) throw new Error(`${machine} unreachable for ${Math.round(outage.limit / 1000)}s; the run may still be working there: ${messageOf(last)}`);
			try { return await within(this.parent.machine(machine), remaining, machine); }
			catch (reason) {
				// A mismatched runner, or a machine no longer saved or enabled, will not come back by retrying.
				if (reason instanceof RemoteProtocolError || reason instanceof MachineSelectionError || (reason as { code?: string }).code === "machine_unknown") throw reason;
				last = reason;
				drop();
			}
		}
	}

	private blocked(name: string): number {
		this.io.stderr(`sidecar: ${name} is blocked on a question or approval in its pane; ask the user to handle it\n`);
		return EXIT.blocked;
	}

	private async deliver(slot: SlotState, record: SlotRecord, runner: HerdrRunner, ref: RunRef, snapshot: RunSnapshot, id: string, kind: string, slotNumber: string,
		validation?: { checks: Checks; seconds: number } | "unknown", readOnly = false): Promise<number> {
		if (snapshot.phase === "blocked") return this.blocked((await runner.resolve(ref.agentId)).herdrName);
		const { report, question } = reportQuestion(snapshot, record.agent);
		if (snapshot.phase !== "completed" && snapshot.phase !== "needs-answer") {
			this.io.stderr(`sidecar: no report for ${id}: the run ${snapshot.phase}${snapshot.error ? `: ${snapshot.error}` : ""}\n`);
			if (snapshot.phase === "failed" && !snapshot.accepted && !snapshot.cancelRequested && !snapshot.paneConflict) {
				this.io.stderr("sidecar: Do not retry on the same slot without checking the startup failure. Inspect the Herdr pane if available; fix the cause before retrying, and use a fresh slot if the failed slot never started a conversation.\n");
			}
			if (!readOnly) await runner.store.acknowledgeNotice(ref.runId).catch(() => undefined);
			return snapshot.phase === "stopped" && kind !== "wait" ? EXIT.failed : EXIT.noReport;
		}
		let body = question && snapshot.phase === "needs-answer" ? `## Question\n\n${question}\n` : report;
		let validationFailed = false;
		if (kind !== "wait") {
			for (const held of await new Rejections(this.dir, slot.name).apply(body)) {
				this.io.stderr(`sidecar: the reviewer holds ${held}; fix it, or reject again with new evidence, or overrule it with: sidecar --slot ${slotNumber} reject --overrule ${held} REASON (then tell the user)\n`);
			}
		}
		const validationUnknown = !question && validation === "unknown";
		if (validationUnknown) body = `## Launcher checks: UNKNOWN\n\nNo saved validation result is available for this run. Checks were not rerun.\n\n${body}`;
		if (!question && validation && validation !== "unknown") {
			this.io.stderr("sidecar: running launcher checks\n");
			({ body, failed: validationFailed } = await validation.checks.run(body, slot.reportPath(id), validation.seconds, this.options.acceptGraceMs));
		}
		// Last, so the report keeps its first line, which carries the verdict. An older machine's store saves no warning.
		const warning = snapshot.warning ?? ref.warning;
		if (warning) body = `${body.trimEnd()}\n\n${warning}\n`;
		const saved = slot.runReport(ref.runId);
		if (!readOnly) {
			slot.saveReport(id, body);
			if (!question && snapshot.phase === "completed") this.recordReview(slot, record.agent, ref.runId, id);
		}
		if (!question && validation && validation !== "unknown") {
			slot.saveRunReport(ref.runId, { id, validation: validationFailed ? "fail" : "pass" });
		}
		this.io.stdout(kind === "note" && !question ? "noted\n" : `${body.trimEnd()}\n`);
		if (!readOnly) {
			// The job's output file is the notice's destination; it is written before the outbox entry is acknowledged.
			await runner.store.acknowledgeNotice(ref.runId).catch(() => undefined);
			if (slot.read()?.agentId === record.agentId) slot.pending(question ? id : undefined, undefined, saved?.review?.file);
		}
		if (question) {
			this.io.stdout(`NEEDS_ANSWER: ${question}\n`);
			return EXIT.question;
		}
		return validationUnknown ? EXIT.failed : validationFailed ? EXIT.validationFailed : EXIT.report;
	}

	private recordReview(slot: SlotState, agent: Backend, run: string, id: string): void {
		const request = slot.runReport(run)?.review;
		if (!request) return;
		const report = slot.reportPath(id);
		recordOutcome(request, slot.name, run, agent, report, readFileSync(report, "utf8"), new Rejections(this.dir, slot.name).file);
		const record = readReview(request.file);
		if (record.round >= 3) {
			const outcomes = reviewOutcomes(request.file, record);
			if (outcomes.size === record.slots.length && [...outcomes.values()].some(({ verdict }) => verdict === "fix-first" || verdict === "rethink")) {
				this.io.stderr("sidecar: serious findings remain after three follow-up rounds. Step back and bring the user a simpler design instead of another patch round.\n");
			}
		}
	}

	/**
	 * Cooperative diff review by a Pi and a Claude Code reviewer on dedicated slots. Each slot is reserved for the whole
	 * run; a slot busy with another request is refused rather than queued behind.
	 */
	private async coop(globals: Globals, rest: string[]): Promise<number> {
		const slots = { pi: "98", claude: "99" };
		const words = [...rest];
		while (words[0] === "--pi-slot" || words[0] === "--claude-slot") {
			const [flag, value] = words.splice(0, 2);
			if (!/^[1-9][0-9]{0,3}$/.test(value ?? "")) throw new UsageError(`${flag} requires an integer from 1 to 9999`);
			slots[flag === "--pi-slot" ? "pi" : "claude"] = value;
		}
		if (words[0]?.startsWith("--")) throw new UsageError(`unknown coop-review option ${words[0]}`);
		if (words.length > 2) throw new UsageError("usage: sidecar coop-review [--pi-slot N] [--claude-slot M] [BASE] [CONTEXT]");
		if (globals.slotNamed || globals.role || globals.agent || globals.profileFile) throw new UsageError("coop-review chooses its own slots, agents and roles; use --pi-slot and --claude-slot");
		if (slots.pi === slots.claude) throw new UsageError("--pi-slot and --claude-slot must differ");
		if (globals.machine || globals.remoteCwd) throw new UsageError("coop-review runs on this machine; diff reviews need the local checkout");
		if (globals.model !== undefined) throw new UsageError("coop-review runs one pi and one Claude model, so --model is ambiguous; set SIDECAR_MODEL for pi or SIDECAR_CLAUDE_MODEL for Claude");
		return this.runCoop(slots, words[0] || "HEAD", words[1] ?? "", globals.thinking);
	}

	private async runCoop(slots: { pi: string; claude: string }, base: string, context: string, thinking?: string): Promise<number> {
		const releases: Array<() => void> = [];
		const now = new AbortController();
		now.abort();
		try {
			for (const [flag, slot] of [["--pi-slot", slots.pi], ["--claude-slot", slots.claude]] as const) {
				const name = slotName(this.owner, slot);
				try { releases.push(await acquireLock(join(this.dir, "runner", `${name}.coop.lock`), now.signal)); }
				catch { throw new UsageError(`slot ${slot} is in use by another coop-review; choose another slot with ${flag}`); }
				try { (await acquireLock(join(this.dir, "runner", `${name}.lock`), now.signal))(); }
				catch { throw new UsageError(`slot ${slot} is busy with another request; wait for it or choose another slot with ${flag}`); }
			}
			const names = [slots.pi, slots.claude].map((number) => slotName(this.owner, number));
			const prior = names.map((name) => new SlotState(this.dir, name).read()?.review);
			const review = captureDiff({ cwd: this.cwd, base, slots: names, dir: this.dir, parent: prior[0] === prior[1] ? prior[0] : undefined, warn: (text) => this.io.stderr(text) });
			const report = join(this.dir, "reports", `${requestId("coop", this.owner)}.md`);
			return await coopReview({
				launch: (args, stdin, onStderr) => this.launchSelf(args, stdin, onStderr, review),
				base, context, piSlot: slots.pi, claudeSlot: slots.claude, reportPath: report,
				extra: () => thinking ? ["--thinking", thinking] : [],
				save: (text) => writeFileSync(report, text.endsWith("\n") ? text : text + "\n"),
				readReport: (path) => readFileSync(path, "utf8"),
				stdout: (text) => this.io.stdout(text), stderr: (text) => this.io.stderr(text),
			});
		} finally {
			for (const release of releases) release();
		}
	}

	/** Runs this front-end for one reviewer, so each request keeps its own slot lock, progress and exit code. */
	private launchSelf(args: string[], stdin: string, onStderr: (line: string) => void, review: string): Promise<{ code: number; stdout: string }> {
		return new Promise((done, fail) => {
			const child = spawn(process.execPath, [...NODE_FLAGS, fileURLToPath(import.meta.url), ...args], { cwd: this.cwd, env: { ...this.env, SIDECAR_COOP_RECORD: review }, stdio: ["pipe", "pipe", "pipe"] });
			let stdout = "", pending = "";
			child.stdout.on("data", (chunk: Buffer) => { stdout += chunk; });
			child.stderr.on("data", (chunk: Buffer) => {
				const lines = (pending + chunk).split("\n");
				pending = lines.pop()!;
				for (const line of lines) onStderr(line);
			});
			child.on("error", fail);
			child.on("close", (code) => { if (pending) onStderr(pending); done({ code: code ?? 1, stdout }); });
			child.stdin.end(stdin);
		});
	}

	/** Plans and diffs are copied to files the sidecar reads here; another machine could not read them. */
	private assertLocal(slot: SlotState, globals: Globals, command: string): void {
		const record = slot.read();
		if (record ? record.machine : globals.machine) throw new UsageError(`${command} on another machine is not supported: its file cannot be copied there`);
	}

	private async plan(slot: SlotState, globals: Globals, rest: string[]): Promise<number> {
		const file = rest[0] ? resolve(this.cwd, rest[0]) : "";
		if (!file || !existsSync(file) || !statSync(file).isFile()) throw new UsageError("usage: sidecar plan FILE [CONTEXT]");
		this.assertLocal(slot, globals, "plan");
		return this.request(slot, globals, "plan", planPrompt(realpathSync(file), rest[1]));
	}

	private async diff(slot: SlotState, globals: Globals, rest: string[]): Promise<number> {
		this.assertLocal(slot, globals, "diff");
		const base = rest[0] || "HEAD", record = slot.read(), parent = record?.review;
		const review = this.env.SIDECAR_COOP_RECORD || captureDiff({ cwd: this.cwd, base, slots: [slot.name], dir: this.dir, parent, warn: (text) => this.io.stderr(text) });
		const captured = readReview(review);
		if (captured.fix && captured.slots[0] !== slot.name) {
			if (record) this.assertBinding(record, globals);
			this.assertProfile(record, globals);
			if (globals.model) throw new UsageError("fix checks run on the Pi slot; specify its model there");
			slot = new SlotState(this.dir, captured.slots[0]);
			const number = slot.name === this.owner ? "1" : slot.name.slice(this.owner.length + 1);
			globals = { ...globals, slot: number, agent: "pi", role: "adversarial-reviewer" };
			this.assertLocal(slot, globals, "diff");
			this.io.stderr(`sidecar: checking fixes on Pi slot ${number}\n`);
		}
		if (!captured.slots.includes(slot.name) || captured.worktree !== toplevel(this.cwd)) throw new UsageError("review does not match this slot and working tree");
		let prompt = diffPrompt(this.dir, captured, rest[1], new Rejections(this.dir, slot.name).unsettled());
		if (captured.fix) {
			const other = readReview(captured.fix.pair).slots[1];
			const open = new Rejections(this.dir, other).unsettled();
			if (open) prompt += `\n\nClaude reviewer's outstanding disputes (separate IDs; explain each disposition without updating your own R numbers):\n${open}`;
		}
		return this.request(slot, globals, "diff", prompt, { review });
	}

	private async reject(slot: SlotState, globals: Globals, rest: string[]): Promise<number> {
		const text = await this.text(rest);
		const id = await new Rejections(this.dir, slot.name).add(text);
		this.io.stderr(`sidecar: recorded rejection ${id}\n`);
		const review = slot.read()?.review;
		const record = review ? readReview(review) : undefined;
		const attached = record && review && record.worktree === toplevel(this.cwd) && reviewOutcomes(review, record).has(slot.name) ? review : undefined;
		const context = attached ? `\n\nReassess your verdict for the exact change in \`${record!.diff}\` (base \`${record!.base}\`, tree \`${record!.tree}\`).` : "";
		return this.request(slot, globals, "reject", rejectionPrompt(id, text) + context, { review: attached });
	}

	/** `reject --overrule R<n> REASON`: settles a rejection without the reviewer's agreement. */
	private async overrule(globals: Globals, rest: string[]): Promise<number> {
		const [, id, ...reason] = rest;
		if (!/^R\d+$/.test(id ?? "") || !reason.length) throw new UsageError("usage: sidecar reject --overrule R<n> REASON");
		if (!await new Rejections(this.dir, slotName(this.owner, globals.slot)).set(id, "overruled", reason.join(" "))) throw new UsageError(`slot ${globals.slot} has no rejection ${id}`);
		this.io.stdout(`sidecar: ${id} overruled; tell the user, with the reviewer's failure scenario or quoted rule, and your reason\n`);
		return EXIT.report;
	}

	private async keep(slot: SlotState, globals: Globals, rest: string[], on: boolean): Promise<number> {
		if (rest.length) throw new UsageError("usage: sidecar [--slot N] keep|unkeep");
		const record = slot.read();
		if (!record) throw new UsageError(`no sidecar in slot ${globals.slot}; start it pinned with ask --keep`);
		const { id, runner } = await this.parent.routeLive(record.agentId);
		if (!await runner.store.setKeep(id, on)) throw new Error(`${record.agentId} is no longer known to the runner`);
		this.io.stdout(`${on ? "pinned" : "unpinned"}: ${record.agentId}\n`);
		// Unpinning after a delivered report closes the pane as that completion would have.
		if (!on) this.options.maintainLater?.();
		return EXIT.report;
	}

	private unreviewed(): number {
		const root = toplevel(this.cwd);
		const repo = root && reviewRepo(root);
		if (!root || !repo) throw new UsageError("not a git repository");
		const result = unreviewedSince(root, freshnessBaseline(this.dir, this.owner, root, repo), this.dir);
		this.io.stdout(`${result.text}\n`);
		return result.code;
	}

	/** PreToolUse hook: reads the hook JSON on stdin and prints a deny decision, or nothing. */
	private async pushGate(): Promise<number> {
		if (process.platform === "win32") return EXIT.report;
		let input: { tool_input?: { command?: unknown }; cwd?: unknown };
		try { input = JSON.parse(await this.io.stdin()); } catch { return EXIT.report; }
		if (typeof input?.tool_input?.command !== "string") return EXIT.report;
		const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : this.cwd;
		const reason = gateCheck(input.tool_input.command, {
			dir: this.dir, cwd, home: this.env.HOME || homedir(),
			freshness: this.parent.paneId ? (target, repo) => {
				const root = toplevel(target), latest = root && freshnessBaseline(this.dir, this.owner, root, repo);
				if (!root || !latest) return undefined;
				const result = unreviewedSince(root, latest, this.dir);
				return result.code ? `${root}: ${result.text}` : undefined;
			} : undefined,
		});
		if (reason) this.io.stdout(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }) + "\n");
		return EXIT.report;
	}

	/**
	 * SessionStart hook: hands the pane's sidecars to a continued conversation
	 * and tells Claude how to use sidecars. Headless and sidecar-owned Claudes get nothing.
	 */
	private async sessionStart(): Promise<number> {
		const stdin = await this.io.stdin();
		if (!this.parent.paneId) return EXIT.report;
		const cli = this.parent.hc ? "hc" : "herdr";
		for (const command of [cli]) if (!onPath(command, this.env)) { this.io.stderr(`sidecar: missing dependency ${command}; skipping startup\n`); return EXIT.report; }
		if (!onPath("pi", this.env) && !onPath("claude", this.env)) { this.io.stderr("sidecar: missing agent CLI (pi or claude); skipping startup\n"); return EXIT.report; }
		const pid = Number(this.env.SIDECAR_TEST_ANCESTRY_PID ?? process.ppid);
		if (claudeAncestry(pid) === 1) return EXIT.report;
		const input = parseSessionStart(stdin);
		if (!input.sessionId) return EXIT.report;
		const transcript = input.transcript ?? claudeTranscript(this.env, input.sessionId);
		if (transcript) await this.adoptTranscript(await this.parent.local(), transcript).catch((error) => this.io.stderr(`sidecar: ${error instanceof Error ? error.message : String(error)}\n`));
		this.io.stdout(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: sessionContext(this.parent.profiles, cli, announcesFurycrew(this.env)) } }) + "\n");
		return EXIT.report;
	}

	/** Hands the pane's sidecars to TRANSCRIPT when the conversation continues under a new one (/clear). */
	private async adoptTranscript(local: HerdrRunner, transcript = this.ownerSession): Promise<void> {
		if (!transcript) return;
		const previous = recordedTranscript(this.dir, this.owner);
		if (previous === transcript) return;
		if (previous) {
			const machines = new Set<string>();
			for (const number of SlotState.slots(this.dir, this.owner)) {
				const machine = new SlotState(this.dir, slotName(this.owner, number)).read()?.machine;
				if (machine) machines.add(machine);
			}
			await local.store.transferOwnership(this.parent.parentKey(), previous, transcript);
			// A machine that cannot be reached keeps its agents for the next request there to claim.
			for (const machine of machines) {
				try { await (await this.parent.machine(machine)).store.transferOwnership(this.parent.parentKey(machine), previous, transcript); } catch {}
			}
		}
		recordTranscript(this.dir, this.owner, transcript);
	}

	/**
	 * The slot's lock if it is idle. While request ID is unfinished, finish-orphans may hold it briefly, so retry; never
	 * wait behind a later request.
	 */
	private settledLock(slot: SlotState, id?: string): Promise<(() => void) | undefined> {
		return slot.lock(id && slot.unfinishedRequest() === id ? AbortSignal.timeout(2000) : AbortSignal.abort()).catch(() => undefined);
	}

	private async waitCurrent(slot: SlotState): Promise<number> {
		const record = slot.read();
		if (!record) throw new UsageError("no sidecar in this slot");
		const local = await this.parent.local();
		const { id, runner } = await this.parent.routeLive(record.agentId);
		const agent = await runner.resolve(id);
		const ref = { agentId: id, runId: agent.currentRunId };
		const { snapshot, runner: settledRunner } = await this.settle(slot, local, runner, ref);
		if (snapshot.phase === "blocked") return this.blocked(agent.herdrName);
		const saved = slot.runReport(ref.runId);
		const path = saved && slot.reportPath(saved.id);
		const { question } = reportQuestion(snapshot, record.agent);
		if (saved && path && existsSync(path) && (question || saved.validation !== "pending")) {
			if (!question && snapshot.phase === "completed") this.recordReview(slot, record.agent, ref.runId, saved.id);
			// A launcher that died after saving the report may not have acknowledged the notice or marked the question.
			// Restore both only when the slot is idle and this run is still its current one.
			const release = await this.settledLock(slot, saved?.id);
			try {
				if (release && slot.read()?.agentId === record.agentId && (await settledRunner.resolve(ref.agentId)).currentRunId === ref.runId) {
					await settledRunner.store.acknowledgeNotice(ref.runId).catch(() => undefined);
					// The slot may have been forgotten while the acknowledgement was pending.
					if (question && slot.read()?.agentId === record.agentId) slot.pending(saved.id, undefined, saved.review?.file);
				}
			} finally { release?.(); }
			this.io.stdout(`# Sidecar report (${path})\n${readFileSync(path, "utf8")}`);
			if (question) { this.io.stdout(`NEEDS_ANSWER: ${question}\n`); return EXIT.question; }
			return saved.validation === "fail" ? EXIT.validationFailed : EXIT.report;
		}
		const reqId = saved?.id ?? requestId("wait", slot.name);
		if (snapshot.phase === "completed" && !question && (!saved || saved.validation)) {
			return this.deliver(slot, record, settledRunner, ref, snapshot, reqId, "wait", "", "unknown", true);
		}
		// Recover undelivered slot state only if the slot is idle and the run is still current.
		const release = await this.settledLock(slot, saved?.id);
		try {
			const current = !!release && slot.read()?.agentId === record.agentId
				&& (await settledRunner.resolve(ref.agentId)).currentRunId === ref.runId && slot.read()?.agentId === record.agentId;
			if (current) this.io.stdout(`# Sidecar report (${slot.reportPath(reqId)})\n`);
			return await this.deliver(slot, record, settledRunner, ref, snapshot, reqId, "wait", "", undefined, !current);
		} finally { release?.(); }
	}

	private report(slot: SlotState): number {
		const path = slot.latestReport();
		if (!path || !existsSync(path)) throw new UsageError("no saved report for this slot");
		this.io.stdout(`# Sidecar report (${path})\n${readFileSync(path, "utf8")}`);
		const pending = slot.pendingId();
		if (pending) this.io.stdout("This slot is waiting for an answer.\n");
		return EXIT.report;
	}

	private async status(): Promise<number> {
		const slots = SlotState.slots(join(this.dir), this.owner);
		if (!slots.length) { this.io.stdout("no runner sidecars for this pane\n"); return EXIT.report; }
		for (const number of slots) {
			const slot = new SlotState(this.dir, slotName(this.owner, number));
			const record = slot.read();
			if (!record) continue;
			let line = `slot ${number}: ${record.role} · ${record.agent}${record.machine ? ` @ ${record.machine}` : ""} · ${record.agentId}`;
			try {
				const { id, runner } = await this.parent.routeLive(record.agentId);
				const agent = await runner.resolve(id);
				const snapshot = await runner.read({ agentId: id, runId: agent.currentRunId });
				line += ` · ${snapshot.phase}${agent.paneState ? ` (pane ${agent.paneState})` : ` (pane ${agent.paneId})`}`;
			} catch (error) { line += ` · unknown: ${error instanceof Error ? error.message : String(error)}`; }
			if (slot.pendingId()) line += " · needs an answer";
			this.io.stdout(line + "\n");
		}
		return EXIT.report;
	}

	private async stop(slot: SlotState, globals: Globals, rest: string[]): Promise<number> {
		const force = rest.includes("--force");
		const fresh = rest.includes("--fresh");
		for (const flag of rest) if (!["--force", "--fresh"].includes(flag)) throw new UsageError(`stop ${flag} is not supported`);
		const record = slot.read();
		if (!record) this.io.stdout(`slot ${globals.slot} has no sidecar\n`);
		else {
			const { id, runner } = await this.parent.routeLive(record.agentId);
			const agent = await runner.resolve(id);
			const ref = { agentId: id, runId: agent.currentRunId };
			if (!isTerminal((await runner.read(ref)).phase)) {
				if (!force) { this.io.stderr("sidecar: a request is running; pass --force to stop it\n"); return EXIT.busy; }
				const snapshot = await runner.cancel(ref);
				this.io.stdout(`${snapshot.phase === "stopped" ? "stopped" : "stop requested"}: ${agent.herdrName}\n`);
			} else this.io.stdout(agent.paneState ? `${agent.herdrName} is idle and its pane is closed\n` : `${agent.herdrName} is idle; its pane closes once it settles\n`);
		}
		if (fresh) {
			// A request still finishing (launcher checks) would write its slot back; wait for it unless forced.
			let release: (() => void) | undefined;
			if (!force || !record) {
				const now = new AbortController();
				now.abort();
				release = await slot.lock(now.signal).catch(() => undefined);
				if (!release) { this.io.stderr("sidecar: a request is finishing on this slot; retry, or pass --force\n"); return EXIT.busy; }
			}
			try {
				await slot.withStateLock(() => {
					if (slot.read()?.agentId !== record?.agentId) return;
					new Checks(this.dir, slot.name).clear();
					slot.forget();
					if (record) this.io.stdout(`slot ${globals.slot} forgotten; the next request starts a new conversation\n`);
				});
			} finally { release?.(); }
		}
		return EXIT.report;
	}

	/**
	 * Ends requests whose launcher died (killed, or the machine restarted) once their runs are over. The band runs it
	 * every minute while it shows a running request, so a check that fails or takes too long is left to the next one.
	 */
	private async finishOrphans(): Promise<number> {
		const checks = Promise.allSettled(SlotState.slots(this.dir, this.owner).map((number) => this.finishOrphan(new SlotState(this.dir, slotName(this.owner, number)))));
		let timer: ReturnType<typeof setTimeout> | undefined;
		// Closing the parent afterwards ends the checks still waiting for a machine.
		await Promise.race([checks, new Promise<void>((done) => { timer = setTimeout(done, this.options.orphansMs ?? ORPHANS_MS); })]);
		clearTimeout(timer);
		return EXIT.report;
	}

	private async finishOrphan(slot: SlotState): Promise<void> {
		const record = slot.read();
		if (!record || !slot.unfinishedRequest()) return;
		// A launcher holds the slot lock until its request ends; the OS releases a dead one's.
		const idle = () => slot.lock(AbortSignal.abort()).catch(() => undefined);
		const probe = await idle();
		if (!probe) return;
		probe();
		// Connecting to another machine can take seconds, so the lock is held only from here on: everything the decision
		// rests on is read under it, and no new request starts meanwhile.
		const { id: agentId, runner } = await this.parent.routeLive(record.agentId);
		const release = await idle();
		if (!release) return;
		try {
			const id = slot.unfinishedRequest();
			if (!id || slot.read()?.agentId !== record.agentId) return;
			const agent = await runner.store.findAgent(agentId);
			const snapshot = agent && await runner.read({ agentId, runId: agent.currentRunId });
			if (snapshot && !isTerminal(snapshot.phase) && snapshot.phase !== "blocked") {
				// Whether its pane still exists takes a maintenance pass to settle; a later check reads the outcome.
				this.options.maintainLater?.();
				return;
			}
			if (snapshot?.phase === "completed" || snapshot?.phase === "needs-answer") {
				const { question } = reportQuestion(snapshot, record.agent);
				// A forced stop skips the slot lock and may have forgotten the request.
				await slot.withStateLock(() => {
					if (slot.unfinishedRequest() === id) slot.pending(question ? id : undefined, undefined, slot.runReport(snapshot.runId)?.review?.file);
				});
			}
			await slot.completeRequest(record.agentId, id, Math.floor(Date.now() / 1000));
		} finally { release(); }
	}

	/**
	 * Keeps coordination running so finished panes close and departed owners' panes are cleaned up. One pass runs per
	 * owner; a later request extends it through the deadline file instead of starting another.
	 */
	private async maintain(): Promise<number> {
		const base = join(this.dir, "runner", `${this.owner}.maintain`);
		const extend = () => writeFileSync(`${base}.until`, String(this.parent.deps.now() + (this.options.maintainMs ?? 180_000)));
		extend();
		const now = new AbortController();
		now.abort();
		let release: () => void;
		try { release = await acquireLock(`${base}.lock`, now.signal); } catch { return EXIT.report; }
		try {
			const local = await this.parent.local();
			while (this.parent.deps.now() < Number(readFileSync(`${base}.until`, "utf8"))) {
				// Remote slots' panes close only while their machines' channels are serviced; slots appear during the pass.
				for (const number of SlotState.slots(this.dir, this.owner)) {
					const machine = new SlotState(this.dir, slotName(this.owner, number)).read()?.machine;
					if (machine) this.parent.remember(machine);
				}
				await this.parent.tick(local, { service: async () => undefined, reportError: () => undefined });
				await this.parent.deps.sleep(this.options.pollMs ?? 1000);
			}
		} finally {
			release();
		}
		return EXIT.report;
	}
}

/** One detached maintenance pass per owner; a newer one replaces nothing while the first still runs. */
export function maintainDetached(env: NodeJS.ProcessEnv = process.env): void {
	const child = spawn(process.execPath, [...NODE_FLAGS, fileURLToPath(import.meta.url), "maintain"], { detached: true, stdio: "ignore", env });
	child.unref();
}

async function readStdin(): Promise<string> {
	let text = "";
	for await (const chunk of process.stdin) text += chunk;
	return text;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const cli = new SidecarCli({
		stdout: (text) => process.stdout.write(text),
		stderr: (text) => process.stderr.write(text),
		stdin: readStdin,
	}, { maintainLater: process.argv[2] === "maintain" ? undefined : () => maintainDetached() });
	// finish-orphans holds slot locks: it must end even if closing its connections stalls.
	if (process.argv[2] === "finish-orphans") setTimeout(() => process.exit(EXIT.failed), ORPHANS_MS + 5000).unref();
	process.exitCode = await cli.run(process.argv.slice(2));
}
