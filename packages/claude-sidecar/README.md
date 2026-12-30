# Claude Sidecar

A Claude Code plugin that runs persistent [pi](https://github.com/badlogic/pi-mono) or Claude Code sidecar agents on demand in Herdr: panes of the herdr TUI, or terminals of the Herdr app. Sidecars remember notes and earlier reviews, review plans and diffs, implement tasks, and return Markdown reports to Claude.

Sidecars run on [herdr-runner](../herdr-runner/README.md), the core that Grok's Pi subagents use: one coordination database, pane placement, close-on-completion, owner-gone cleanup, cold resume and saved machines. A sidecar is a runner agent owned by the Claude conversation in its pane.

Fresh `implementer`, `explorer` and `researcher` slots use the model and effort chosen for subagents in FuryBot (`FURYBOT_HELPER_MODEL` and `FURYBOT_HELPER_EFFORT`). Otherwise they inherit the starter: FuryBot's `FURYBOT_STARTER_MODEL` and `FURYBOT_STARTER_EFFORT`, Pi's `PI_PROVIDER`, `PI_MODEL` and `PI_REASONING_LEVEL`, or the latest main-thread assistant turn in the owning Claude transcript. The MCP tool and CLI use the same selection. A task-specific `--model` uses the starter's effort unless you pass `--thinking`: `provider/model` runs Pi, `claude-*` runs Claude Code. `--thinking` alone overrides effort without changing the model. An explicit `--agent` or Pi profile pins the backend. A conflict with Models is refused unless you specify a task model. With no selection or compatible starter, standalone defaults apply (Pi unless specified otherwise).

Reviewers never inherit helper settings: `reviewer` runs Claude Code and `adversarial-reviewer` (the default) runs Pi. Standalone Pi defaults, including the Pi half of `coop-review`, use `defaultProvider` and `defaultModel` from the launcher's Pi `settings.json` (`~/.pi/agent` or `PI_CODING_AGENT_DIR`). Set both or supply a qualified model. To override Pi, set `piModel` in the sidecar config to one model or a role map. Unlisted roles use the map's `default` if present, otherwise Pi's settings; `SIDECAR_MODEL` overrides the config. Claude Code defaults to `claude-opus-5-6` (`SIDECAR_CLAUDE_MODEL`). Claude models are limited to `claudeModels` in `~/.config/claude-sidecar/config.json`, default `["claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-5-5"]`; the first is Claude Code's default. The allowlist also applies to inherited and FuryBot choices.

With `{"local": "furycrew"}` in `~/.config/subagents.json`, new local tasks for implementers, explorers and researchers are refused in favour of [furycrew](../herdr-runner/src/local-agents.ts); reviews, tasks that already run and sidecars on another machine go on. Standalone effort defaults to `high` for reviewers and researchers and `medium` for implementers and explorers (`SIDECAR_THINKING`). `--model M` and `--thinking T` before the command override both for a fresh slot; the slot keeps its model, and a follow-up naming another model is refused. For Pi, set `piModel` to `provider/model`. Use that form for `--model` and `SIDECAR_MODEL` to choose a provider explicitly; a bare ID is shorthand only if it matches the configured role model. A follow-up can instead name its slot’s saved model by full name or matching bare ID. Other bare IDs are refused before a pane starts. If an older config used a bare ID, add its provider before starting a new slot.

## Requirements

- Linux, macOS or Windows with Node 22.18+ (22.x) or 24+, Git, and Bash for the hook scripts.
- Claude Code with plugin support, inside a herdr pane (`HERDR_ENV=1`) or a Herdr app terminal (`HC_TERMINAL_ID`), with `herdr` or `hc` on `PATH`.
- The selected agent CLI on `PATH`, authenticated: pi or Claude Code.
- Pi sidecars report their runs through herdr-subagents, so pi must load it or Grok's subagent integration (`integrations/subagents.ts`).

## Install

The marketplace is this repository's root:

```text
/plugin marketplace add /path/to/grok-style-pi
/plugin install claude-sidecar@daedie-sidecar
```

Run `npm install` in the checkout first, and restart Claude inside Herdr after installing. `herdr-runner` in this directory is a symlink to the shared package; Claude Code copies its target into the plugin cache. On Windows, the checkout needs `git config core.symlinks true` (Developer Mode) before that file is checked out.

## Develop

```bash
npm test                          # repo gate: includes this plugin's typecheck and tests/runner/*.spec.ts
claude plugin test packages/claude-sidecar   # the band's tests in tests/band
```

Runtime state stays in `~/.cache/claude-sidecar`: slots under `runner/`, reports under `reports/`, and the role, agent, machine, request and pending files the band reads.

## How it works

`scripts/sidecar` runs `src/cli.ts`. The plugin's `sidecar` tool runs request commands as detached jobs (`scripts/sidecar-job`) whose output and exit code reach Claude as a message by default; `status`, `report`, `keep`, `unkeep`, `stop` and `unreviewed` answer inline. The skill (`skills/sidecar-review/SKILL.md`) documents every command for Claude.

By default, the plugin labels a busy `steer` acknowledgement as a queue receipt and still delivers it. For an opt-in trial, start Claude with `SIDECAR_QUIET_QUEUED=1` and pass `quietQueued: true` on an individual `steer` only when acceptance needs no action. With the trial enabled at launch and delivery, an exact successful queue receipt with empty stderr is recorded in the job’s `.delivered` file without prompting Claude. Queue acceptance does not prove the sidecar acted. Idle-steer reports, questions, failures, ambiguous output and the original job’s result still arrive.

A request starts the slot's agent, or resumes its conversation, and waits for the run to end. The sidecar's final reply is its report. Pi asks a blocking question with `needs_answer`; Claude Code ends its report with `NEEDS_ANSWER: <question>`. A Pi sidecar on this machine with the `SendMessage` tool can also message Claude without stopping (`to: "main"`): the launcher takes each message from the runner's store while it waits, and the plugin hands it over like a job result, with the next tool result or as a prompt when Claude is idle. A launcher outside such a job prints it to stderr. The first stdout line is `# Sidecar report (<path>)`, and the report is saved there.

| Exit | Meaning |
|---|---|
| 0 | report delivered; launcher checks passed or none ran |
| 1 | failure or refusal |
| 2 | the run ended without a report |
| 3 | the sidecar asks a question; reply with `answer` |
| 4 | an identical request is already in flight |
| 5 | the sidecar is blocked on an approval in its pane |
| 6 | report delivered but launcher checks failed; see the report for the reasons |
| 7 | `stop` refused while a request runs |

A request on another machine survives a dropped SSH control channel: the launcher reconnects every 10 seconds while the run continues there, and fails only after `SIDECAR_RECONNECT_S` (default 3600) without a connection.

If a run fails before accepting its task, the job tells Claude to check the startup failure before retrying. A slot that never started a conversation should not be resumed.

When a Pi sidecar ends with a recognized provider safety block, the job exits 2 and tells Claude the run was blocked by the provider's safety policy. The notice does not include the raw provider error, and the launcher does not retry the request.

Role prompts are `sidecar/<role>.md` after a shared protocol (`src/prompts.ts`). Local pi sidecars also load the repository's `.claude/skills`.

## Pane lifecycle

On the Herdr desktop app, the Agents pane follows Claude's sidecar list: a request that ends disappears from both lists, except when it is still waiting for an answer. This does not close the terminal.

A pane closes once its run completes, unless pinned (`ask --keep`, `keep`) or focused; failed, blocked and questioning panes stay open. The next request resumes the same conversation in a new pane. When the owning Claude pane ends, its pi sidecars are stopped and their panes closed; a running Claude Code sidecar stays open, since stopping it would lose its conversation. Clearing Claude hands the slots to the new conversation (SessionStart transfers ownership).

A session's slots and jobs are named after its own pane or terminal, never after an inherited variable. A conversation that continues in another terminal starts with empty slots there. When Claude starts with it there (`claude --resume`), or the plugin reloads, the reports it has not received are still delivered, including those of jobs still running: the transcript records which jobs it started. A `/resume` inside a running Claude does not look for them. Messages that a sidecar sends during such a job are not delivered.

Closing needs a process that maintains coordination. Each request runs a detached `maintain` pass afterwards, at most one per Claude pane, for three minutes; `session-end` and the Bash hook's once-a-minute sweep start one too. In the Herdr app, requests label Claude's terminal with its process and session so a departed owner can be recognized.

A launcher that dies during its request (killed, or the machine restarted) cannot mark it finished. While the list shows a request over a minute old, the plugin runs `finish-orphans` every minute: it ends each request whose slot lock is free and whose run is over, so the row leaves both lists. A run that still works stays listed, and gets a `maintain` pass that settles it if its pane is gone; one that ended in a question stays listed until answered. Each run of the command ends within 30 seconds.

## Cooperative review

`coop-review [--pi-slot N] [--claude-slot M] [BASE] [CONTEXT]` has a pi adversarial reviewer and a Claude Code reviewer (slots 98 and 99) review the same diff independently and in parallel. `--thinking T` before the command applies to both reviewers; `--model` is refused, since each side runs its own model (`SIDECAR_MODEL`, `SIDECAR_CLAUDE_MODEL`). Both slots are reserved for the run; a busy slot fails at once. The report lists both reviews with their report paths; Claude cross-references them.

## Implementer checks

Implementer asks append a completion contract (`Status:` line, a try the way a user would, a brief report; for Claude Code, how to ask). Every sidecar except reviewers summarises its conversation at about 100,000 tokens (`childContextLimit` in the runner); reviewers keep the user's own limit. `ask --accept CMD` (repeatable) runs each CMD with `bash -c` in the ask's directory after the report (`SIDECAR_ACCEPT_TIMEOUT_S`, default 1800). An invalid timeout value warns and falls back to 1800 seconds. On timeout, the launcher terminates the check's own process group and force-kills it after a 30-second grace period on POSIX; on Windows it force-kills the process tree. A descendant that starts its own group (for example, GNU `timeout` in a compound command) is bounded only by its own limits. The force-kill targets the group ID after the grace period without pinning it, so in theory a recycled ID could be hit; with Linux's default `pid_max` (4,194,304) that would take millions of new processes within the grace period. `--scope GLOB` lists files changed outside the globs and leaves them untouched for the coordinator to assess. Results lead the report under `## Launcher checks: PASS` or `## Launcher checks: FAIL`. `wait` returns the run's saved validation result without waiting for or rerunning checks. If the run was recorded as unchecked, it exits 0; if validation is unavailable, it prints `## Launcher checks: UNKNOWN` and exits 1. Questions still exit 3; runs without a report exit 2. Checks persist on the slot until replaced, cleared with `--no-checks`, or dropped by `stop --fresh`. Local slots only.

## Rejected findings

`reject TEXT` records `R<n>` and sends it to the reviewer, which answers `R<n>: withdrawn` or `R<n>: stands`. Later `diff` requests list rejections still open or standing. `reject --overrule R<n> REASON` closes one against the reviewer. The ledger is `~/.cache/claude-sidecar/<slot>.rejections.jsonl`.

## Review coverage and the push gate

`diff` captures tracked and non-ignored untracked content in a Git tree without changing the index, worktree or refs. It reviews that tree against the requested base's merge-base with HEAD. `coop-review` shares one capture. A subsequent `diff` on either slot continues the latest pair for that worktree and branch. Both reviewers must have issued verdicts. Only Pi checks fixes, starting from the last capture with a verdict, even after an interrupted run. It gets both bases, every report and both reviewers' outstanding disputes. It checks uncovered changes and affected callers; `Verdict: ship` certifies that no open finding stands. Start a new branch with `coop-review`. Standalone `diff` reviews remain independent. Reviews are kept in `~/.cache/claude-sidecar/reviews` (`SIDECAR_STATE_DIR` changes the state directory) and shared across linked worktrees. `unreviewed` lists files changed since the latest review in this pane and worktree; it does not check verdicts. `plan` and `diff` run on local slots only.

With `git config sidecar.reviewGate true`, a best-effort Bash guard follows literal `cd` and `git -C` and accepts `git push`, `gh pr create`, `glab mr create` and `az repos pr create` only when they select the current branch; it refuses other sources, multiple refspecs, bulk pushes, and Git repository overrides. It checks committed HEAD, not working-tree edits or the destination, against its merge-base with `branch.<name>.sidecarReviewBase` (set this for non-default targets) or the upstream remote's default branch (`origin` if there is no upstream remote); the integration tip must differ from HEAD. A review matches when it covered that merge-base and tree, or the same change on another base: identical paths, old and new modes, old and new blobs. A rebase or merge therefore keeps its verdict unless the new base touched a changed file. A matching review needs `ship` from all its reviewers or a passing linked fix check. A newer matching non-ship verdict still blocks.

The check runs in Claude Code and the full Pi extension; without opt-in, only Claude inside Herdr retains the legacy freshness check. PR/MR creation also requires the local remote-tracking ref for the current branch to match HEAD; this does not query live remote refs. The guard does not cover dynamic `cd "$R"` or `git -C "$R"` paths from outside a Git repo, aliases, script files, in-process Pi children, Windows, humans or intermediate commits. `SIDECAR_REVIEW_SKIP='<non-empty reason>'` is a trust-based override, logged against the review or repository. Follow the shared review rule for authorization and tell the user.

## Fleet role profiles

`--slot N --profile-file FILE ask TEXT` binds a resolved Fleet profile to a fresh local pi slot:

```json
{"version":1,"role":"implementer","prompt":"Implement only the assigned change.","allow":null,"deny":[],"skills":[],"mcp":false}
```

The prompt follows the shared protocol in place of the role file. `allow`/`deny` become a closed tool list (`allow: null` starts from `read`, `bash`, `edit` and `write`; `read` is always kept); `skills` are passed as `--skill`. Refused: `mcp: true`, `*` in `allow`, `--machine` and `--agent claude`. `mcp: false` hides MCP tools but does not stop servers from connecting, and profiled sidecars still load ambient extensions. Follow-ups may omit the file; a different profile needs `stop --fresh`.

## Sidecars on another machine

`--machine NAME` runs a slot on a saved Herdr machine, which needs an up-to-date grok-style-pi checkout (`npm install` run) that its pi loads. `--remote-cwd DIR` sets the directory there, else this directory mapped through the machine's `paths` in `~/.config/claude-sidecar/machines.json`, else the per-machine `cwd` in `~/.pi/agent/herdr-subagents.json`, else this directory. Remote setup and protocol rules are in the [herdr-subagents README](../herdr-subagents/README.md#remote-machines).

`sync-machine NAME` fast-forwards the machine's grok-style-pi checkout from `origin` by running `scripts/sync-machine.cjs` there over SSH. It refuses local changes, local-only or diverged commits, ambiguous checkouts and detached HEADs. `~/.config/claude-sidecar/machines.json` may set, per machine label or ID, `tooling.grok-style-pi` (the checkout), `home`, and `paths` (local-to-remote prefixes).

Set `tooling.nix` to the absolute path of an existing nix checkout to fast-forward it under the same checks. Afterward the command links its `dotfiles/shared/agents/skills` into `$CLAUDE_CONFIG_DIR/skills` (or `~/.claude/skills`), reports collisions without overwriting them, and removes only dangling links to that shared skills directory. Links are recognised by their target, so after moving the checkout, delete the old links by hand; the next sync creates new ones.

## Safety

Sidecars inspect by default but can edit, commit, push and write to GitLab/GitHub when asked. Pi runs with all its tools; Claude Code starts and resumes in auto permission mode (`--permission-mode auto`), with its configured rules and hooks; where the machine's CLI does not offer that mode, it starts as configured and the report says so. Claude remains responsible for verifying findings.
