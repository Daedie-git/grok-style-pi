import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { mapPath, syncOptions } from "../../src/sync.ts";

const SIDECAR = fileURLToPath(new URL("../../scripts/sidecar", import.meta.url));
const SHARED_SKILLS = "dotfiles/shared/agents/skills";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}

/** Local Git origins and a saved machine whose SSH transport runs the command in a POSIX shell. */
function machine(t: test.TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "sidecar-sync-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home"), bin = join(root, "bin"), config = join(root, "machines.json");
	mkdirSync(join(home, "git"), { recursive: true });
	mkdirSync(bin);
	writeFileSync(join(bin, "herdr"), `#!/bin/sh\n[ "$*" = 'machine list --json' ] || exit 98\necho '[{"id":"fake","label":"Fixture","target":"test.invalid"}]'\n`, { mode: 0o755 });
	writeFileSync(join(bin, "ssh"), '#!/bin/sh\n[ "$6" = test.invalid ] && [ "$#" -eq 7 ] || exit 99\nexec sh -c "$7"\n', { mode: 0o755 });
	const repo = (name: string) => {
		const origin = join(root, `${name}.git`), seed = join(root, `${name}-seed`), checkout = join(home, "git", name);
		git(root, "init", "--bare", "--initial-branch=main", origin);
		mkdirSync(seed);
		git(seed, "init", "--initial-branch=main");
		writeFileSync(join(seed, "package.json"), JSON.stringify({ name }));
		git(seed, "add", ".");
		git(seed, "commit", "-m", "initial");
		git(seed, "remote", "add", "origin", origin);
		git(seed, "push", "-q", "-u", "origin", "main");
		git(root, "clone", "-q", origin, checkout);
		const advance = (change = (dir: string) => writeFileSync(join(dir, "new.txt"), "new\n")) => {
			change(seed);
			git(seed, "add", ".");
			git(seed, "commit", "-m", "advance");
			git(seed, "push", "-q");
			return git(seed, "rev-parse", "HEAD");
		};
		return { checkout, advance };
	};
	const sync = (tooling: Record<string, string> = {}, claudeConfig?: string) => {
		writeFileSync(config, JSON.stringify({ fake: { tooling } }));
		return spawnSync(SIDECAR, ["sync-machine", "Fixture"], { cwd: root, encoding: "utf8", env: {
			...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, "agent"), CLAUDE_CONFIG_DIR: claudeConfig,
			HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", SIDECAR_MUX: "herdr", HERDR_BIN_PATH: join(bin, "herdr"),
			SIDECAR_MACHINES_FILE: config, SIDECAR_STATE_DIR: join(root, "state"), SIDECAR_SYNC_TIMEOUT_S: "30",
			PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: "1",
		} });
	};
	return { ...repo("grok-style-pi"), home, repo, sync };
}

function skill(seed: string, name: string) {
	const file = join(seed, SHARED_SKILLS, name, "SKILL.md");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "skill\n");
}

test("sync-machine fast-forwards grok-style-pi and ignores an unconfigured nix checkout", (t) => {
	const m = machine(t);
	const target = m.advance();
	const nix = m.repo("nix");
	const old = git(nix.checkout, "rev-parse", "HEAD");
	nix.advance((seed) => skill(seed, "shared"));
	const result = m.sync();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /^grok-style-pi: \w+ -> \w+/);
	assert.doesNotMatch(result.stdout, /^nix:/m);
	assert.equal(git(m.checkout, "rev-parse", "HEAD"), target);
	assert.equal(git(nix.checkout, "rev-parse", "HEAD"), old);
	assert.equal(existsSync(join(m.home, ".claude")), false);
});

test("sync-machine refuses local changes and local commits without updating", (t) => {
	const m = machine(t);
	m.advance();
	writeFileSync(join(m.checkout, "dirty.txt"), "x");
	assert.match(m.sync().stderr, /has local changes .* nothing was updated/);
	rmSync(join(m.checkout, "dirty.txt"));
	writeFileSync(join(m.checkout, "mine.txt"), "x");
	git(m.checkout, "add", ".");
	git(m.checkout, "commit", "-m", "local");
	const before = git(m.checkout, "rev-parse", "HEAD");
	assert.match(m.sync().stderr, /has diverged from origin\/main/);
	assert.equal(git(m.checkout, "rev-parse", "HEAD"), before);
});

test("sync-machine fast-forwards configured nix and maintains Claude skill links idempotently", (t) => {
	const m = machine(t), nix = m.repo("nix"), config = { nix: nix.checkout };
	const target = nix.advance((seed) => {
		skill(seed, "shared");
		skill(seed, ".system");
		symlinkSync("shared", join(seed, SHARED_SKILLS, "alias"));
		writeFileSync(join(seed, SHARED_SKILLS, "not-a-directory"), "file\n");
	});
	const shared = join(nix.checkout, SHARED_SKILLS), skills = join(m.home, ".claude", "skills"), link = join(skills, "shared");
	const first = m.sync(config);
	assert.equal(first.status, 0, first.stderr);
	assert.match(first.stdout, /^nix: \w+ -> \w+/m);
	assert.equal(git(nix.checkout, "rev-parse", "HEAD"), target);
	assert.equal(readlinkSync(link), join(shared, "shared"));
	assert.ok(first.stdout.includes(`created ${link}\n`));
	assert.equal(readlinkSync(join(skills, "alias")), join(shared, "alias"));
	assert.equal(existsSync(join(skills, ".system")), false);
	assert.equal(existsSync(join(skills, "not-a-directory")), false);

	const second = m.sync(config);
	assert.equal(second.status, 0, second.stderr);
	assert.doesNotMatch(second.stdout, /^(created|removed|skipped) /m);
	assert.equal(readlinkSync(link), join(shared, "shared"));

	nix.advance((seed) => rmSync(join(seed, SHARED_SKILLS), { recursive: true }));
	// A link targeting a sibling with the same path prefix is foreign even if it is dangling.
	const foreign = join(skills, "foreign"), sibling = `${shared}-other`;
	symlinkSync(sibling, foreign);
	const third = m.sync(config);
	assert.equal(third.status, 0, third.stderr);
	assert.ok(third.stdout.includes(`removed ${link}\n`));
	assert.throws(() => lstatSync(link), { code: "ENOENT" });
	assert.equal(readlinkSync(foreign), sibling);
});

test("sync-machine leaves foreign Claude entries alone and honors CLAUDE_CONFIG_DIR", (t) => {
	const m = machine(t), nix = m.repo("nix");
	nix.advance((seed) => {
		for (const name of ["foreign-dir", "foreign-link", "shared"]) skill(seed, name);
	});
	const claude = join(m.home, "custom claude"), skills = join(claude, "skills");
	const foreignDir = join(skills, "foreign-dir"), foreignLink = join(skills, "foreign-link");
	mkdirSync(foreignDir, { recursive: true });
	symlinkSync(relative(skills, foreignDir), foreignLink);
	const result = m.sync({ nix: nix.checkout }, claude);
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.stdout.includes(`skipped ${foreignDir}: not a link to the shared skills\n`));
	assert.ok(lstatSync(foreignDir).isDirectory());
	assert.equal(readlinkSync(foreignLink), relative(skills, foreignDir));
	assert.equal(readlinkSync(join(skills, "shared")), join(nix.checkout, SHARED_SKILLS, "shared"));
	assert.equal(existsSync(join(m.home, ".claude")), false);
});

test("sync-machine refuses a dirty nix checkout before advancing either repo", (t) => {
	const m = machine(t), nix = m.repo("nix");
	const oldGrok = git(m.checkout, "rev-parse", "HEAD"), oldNix = git(nix.checkout, "rev-parse", "HEAD");
	m.advance();
	nix.advance((seed) => skill(seed, "shared"));
	writeFileSync(join(nix.checkout, "dirty.txt"), "x");
	const result = m.sync({ nix: nix.checkout });
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /nix has local changes .* nothing was updated/);
	assert.equal(git(m.checkout, "rev-parse", "HEAD"), oldGrok);
	assert.equal(git(nix.checkout, "rev-parse", "HEAD"), oldNix);
	assert.equal(existsSync(join(m.home, ".claude")), false);
});

test("sync options map this checkout's path onto the machine and validate the timeout", () => {
	const options = syncOptions({ home: "C:/Users/me", paths: { "/home/me/git/": "C:/git", "/home/me": "C:/Users/me" } }, "/home/me/git/repo", {});
	assert.deepEqual(options, { tooling: {}, runtimeHome: "C:/Users/me", workDir: "C:/git/repo", timeoutMs: 60_000 });
	assert.throws(() => syncOptions({}, "/x", { SIDECAR_SYNC_TIMEOUT_S: "0" }), /positive integer/);
});

test("path mappings match native Windows directories", () => {
	assert.equal(mapPath({ paths: { "C:\\work\\": "D:/repos" } }, "C:\\work\\project"), "D:/repos/project");
	assert.equal(mapPath({ paths: { "/home/me/git": "C:/git" } }, "/home/me/gitx"), undefined);
	assert.equal(mapPath({ paths: { "/home/me/git": "/srv" } }, "/home/me/git/a\\b"), "/srv/a\\b");
});
