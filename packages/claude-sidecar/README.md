# Claude Sidecar

A Claude Code plugin that runs persistent [pi](https://github.com/badlogic/pi-mono) or Claude Code sidecar agents on demand in Herdr: panes of the herdr TUI, or terminals of the Herdr app. Sidecars remember notes and earlier reviews, review plans and diffs, implement tasks, and return Markdown reports to Claude.

Sidecars run on [herdr-runner](../herdr-runner/README.md), the core that Grok's Pi subagents use: one coordination database, pane placement, close-on-completion, owner-gone cleanup, cold resume and saved machines. A sidecar is a runner agent owned by the Claude conversation in its pane.

Roles pick the backend: `reviewer` runs Claude Code and `adversarial-reviewer` (the default) runs pi; other roles default to pi. Pi defaults to `openai-codex/gpt-6.2-sol` for every Pi role. Set `piModel` in the config file to one model for all pi roles or a role map, e.g. `{"default":"openai-codex/gpt-6.2-sol","adversarial-reviewer":"openai-codex/gpt-6.2-astra"}`. Unlisted roles use `default` if present, otherwise Sol; `SIDECAR_MODEL` overrides the config. Claude Code defaults to `claude-opus-5-5` (`SIDECAR_CLAUDE_MODEL`). Claude models are limited to `claudeModels` in `~/.config/claude-sidecar/config.json`, default `["claude-opus-5-5", "claude-sonnet-5-5"]`; the first is Claude Code's default. Reviewers and researchers think at `high`, implementers and explorers at `medium` (`SIDECAR_THINKING`). `--model M` and `--thinking T` before the command override both for a fresh slot; the slot keeps its model, and a follow-up naming another model is refused. For Pi, set `piModel` to `provider/model`. Use that form for `--model` and `SIDECAR_MODEL` to choose a provider explicitly; a bare ID is shorthand only if it matches the configured role model. A follow-up can instead name its slot’s saved model by full name or matching bare ID. Other bare IDs are refused before a pane starts. If an older config used a bare ID, add its provider before starting a new slot.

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

`scripts/sidecar` runs `src/cli.ts`. The plugin's `sidecar` tool runs request commands as detached jobs (`scripts/sidecar-job`) whose output and exit code reach Claude as a message; `status`, `report`, `keep`, `unkeep`, `stop` and `unreviewed` answer inline. The skill (`skills/sidecar-review/SKILL.md`) documents every command for Claude.

A request starts the slot's agent, or resumes its conversation, and waits for the run to end. The sidecar's final reply is its report. Pi asks a blocking question with `needs_answer`; Claude Code ends its report with `NEEDS_ANSWER: <question>`. The first stdout line is `# Sidecar report (<path>)`, and the report is saved there.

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

Closing needs a process that maintains coordination. Each request runs a detached `maintain` pass afterwards, at most one per Claude pane, for three minutes; `session-end` and the Bash hook's once-a-minute sweep start one too. In the Herdr app, requests label Claude's terminal with its process and session so a departed owner can be recognized.

## Cooperative review

`coop-review [--pi-slot N] [--claude-slot M] [BASE] [CONTEXT]` has a pi adversarial reviewer and a Claude Code reviewer (slots 98 and 99) review the same diff independently and in parallel. Both slots are reserved for the run; a busy slot fails at once. The report lists both reviews with their report paths; Claude cross-references them.

## Implementer checks

Implementer asks append a completion contract. `ask --accept CMD` (repeatable) runs each CMD with `bash -c` in the ask's directory after the report (`SIDECAR_ACCEPT_TIMEOUT_S`, default 1800). An invalid timeout value warns and falls back to 1800 seconds. On timeout, the launcher terminates the check's own process group and force-kills it after a 30-second grace period on POSIX; on Windows it force-kills the process tree. A descendant that starts its own group (for example, GNU `timeout` in a compound command) is bounded only by its own limits. The force-kill targets the group ID after the grace period without pinning it, so in theory a recycled ID could be hit; with Linux's default `pid_max` (4,194,304) that would take millions of new processes within the grace period. `--scope GLOB` lists files changed outside the globs and leaves them untouched for the coordinator to assess. Results lead the report under `## Launcher checks: PASS` or `## Launcher checks: FAIL`. `wait` returns the run's saved validation result without waiting for or rerunning checks. If the run was recorded as unchecked, it exits 0; if validation is unavailable, it prints `## Launcher checks: UNKNOWN` and exits 1. Questions still exit 3; runs without a report exit 2. Checks persist on the slot until replaced, cleared with `--no-checks`, or dropped by `stop --fresh`. Local slots only.

## Rejected findings

`reject TEXT` records `R<n>` and sends it to the reviewer, which answers `R<n>: withdrawn` or `R<n>: stands`. Later `diff` requests list rejections still open or standing. `reject --overrule R<n> REASON` closes one against the reviewer. The ledger is `~/.cache/claude-sidecar/<slot>.rejections.jsonl`.

## Review coverage and the push gate

`diff` captures tracked and non-ignored untracked content in a Git tree without changing the index, worktree or refs. It reviews that tree against the requested base's merge-base with HEAD. `coop-review` shares one capture; all its reviewers must reissue a verdict after fixes. Reviews are kept in `~/.cache/claude-sidecar/reviews` (`SIDECAR_STATE_DIR` changes the state directory) and shared across linked worktrees. `unreviewed` lists files changed since the latest review in this pane and worktree; it does not check verdicts. Review the full branch delta against the destination before publishing, not a series of smaller slices. `plan` and `diff` run on local slots only.

Set `git config sidecar.reviewGate true` in a repository to require `Verdict: ship` from every required reviewer in the newest completed review matching the exact base commit and outgoing final tree. The review base is the merge-base of the source and its integration ref. A push to a differently named branch or a PR/MR with an explicit target uses that destination ref. For a same-name push or a PR/MR with no explicit target, the gate uses `branch.<name>.sidecarReviewBase`, then the configured upstream unless it is the same-named branch on the publish remote, then the remote's recorded default (`refs/remotes/<remote>/HEAD`). The review base must equal or precede the merge-base with the actual landing branch. For a first push to a same-name branch without a tracking ref, the integration merge-base serves as the landing base. Fetch first. The guard refuses ambiguous targets, including mirror or multi-branch pushes. A blocking outcome in a newer matching review overrides an older approval even if other reviewers are still pending. For PR/MR creation it requires a single remote and a local source matching its tracking ref. Without opt-in, Claude inside Herdr retains the earlier freshness-only check; Pi and Claude outside Herdr do not gate.

This is a best-effort preflight for direct Bash calls to `git push`, `gh pr create`, `glab mr create` and `az repos pr create`, in Claude Code (including outside Herdr) and the full Pi extension. It follows common command wrappers and literal `sh -c` / `bash -c` commands. In opted-in repos, it refuses dynamic commands or `xargs` when it sees a publishing signal but cannot resolve the target. It does not cover aliases, script files, live remote ref changes, in-process Pi children, Windows, humans, or intermediate commits. `SIDECAR_REVIEW_SKIP='<non-empty reason>'` is a trust-based override, logged against the review or repository. Use it with the user's go-ahead or for version-only or docs-only pushes, and tell the user.

## Fleet role profiles

`--slot N --profile-file FILE ask TEXT` binds a resolved Fleet profile to a fresh local pi slot:

```json
{"version":1,"role":"implementer","prompt":"Implement only the assigned change.","allow":null,"deny":[],"skills":[],"mcp":false}
```

The prompt follows the shared protocol in place of the role file. `allow`/`deny` become a closed tool list (`allow: null` starts from `read`, `bash`, `edit` and `write`; `read` is always kept); `skills` are passed as `--skill`. Refused: `mcp: true`, `*` in `allow`, `--machine` and `--agent claude`. `mcp: false` hides MCP tools but does not stop servers from connecting, and profiled sidecars still load ambient extensions. Follow-ups may omit the file; a different profile needs `stop --fresh`.

## Sidecars on another machine

`--machine NAME` runs a slot on a saved Herdr machine, which needs an up-to-date grok-style-pi checkout (`npm install` run) that its pi loads. `--remote-cwd DIR` sets the directory there, else this directory mapped through the machine's `paths` in `~/.config/claude-sidecar/machines.json`, else the per-machine `cwd` in `~/.pi/agent/herdr-subagents.json`, else this directory. Remote setup and protocol rules are in the [herdr-subagents README](../herdr-subagents/README.md#remote-machines).

`sync-machine NAME` fast-forwards the machine's grok-style-pi checkout from `origin` by running `scripts/sync-machine.cjs` there over SSH. It refuses local changes, local-only or diverged commits, ambiguous checkouts and detached HEADs. `~/.config/claude-sidecar/machines.json` may set, per machine label or ID, `tooling.grok-style-pi` (the checkout), `home`, and `paths` (local-to-remote prefixes).

## Safety

Sidecars inspect by default but can edit, commit, push and write to GitLab/GitHub when asked. Pi runs with all its tools; Claude Code uses its configured permissions. Claude remains responsible for verifying findings.
