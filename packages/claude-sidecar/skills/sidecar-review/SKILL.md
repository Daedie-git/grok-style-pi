---
name: sidecar-review
description: Second-opinion review by a persistent pi or Claude Code agent in Herdr, and the way to run agents on GPT models (Sol, Astra) such as implementers, since the Agent tool runs only Claude models. Use for implementation reviews, requested plan or sidecar reviews, and agents or implementers on a GPT model. A plain user request to review code is not a sidecar request; do that review yourself. Requires a herdr pane (HERDR_ENV=1) or a Herdr app terminal (HC_TERMINAL_ID).
---

# Sidecar review

Persistent pi or Claude Code agents in Herdr panes review or implement work and remember their own history: notes you sent, past reviews, findings you rejected. No agent starts at Claude startup; the first `note`, `plan`, `diff`, or `ask` starts the selected sidecar. You drive it with the `mcp__claude-sidecar__sidecar` tool: `args` holds the words after `sidecar` in the command lines below, one string each, and `cwd` the checkout the request concerns. It can edit files and commit anywhere, including your checkout, when you or the user ask it to change code (`sidecar ask`, naming the checkout or worktree). When you or the user ask, it can also push and comment on, approve or merge GitLab/GitHub merge requests; it does not do so on its own initiative. Reviewers follow the repository's code-review skill when it has one; local pi slots also load the repository's `.claude/skills`.

For who reviews what and when, follow “Reviewing changes” in the shared agent instructions or the repository's `review-workflow` where present.

## Notification safety

Every command but `status`, `report`, `keep`, `unkeep`, `stop` and `unreviewed` starts a job and returns its id at once. By default, the job’s output and exit code reach you beside a tool result mid-turn or as a new turn otherwise. Handle every message, including exit 3 questions. Only for `steer`, set the tool field `quietQueued: true` if queue acceptance requires no decision, tool call or follow-up. In sessions started with `SIDECAR_QUIET_QUEUED=1`, that skips only a successful queue acknowledgement. It does not confirm the sidecar acted. Reports, questions, failures and ambiguous results still arrive. Bash runs of request commands are refused.

## Parallel sidecars

Use `--slot N` before the command to select an independent persistent sidecar (default `1`). Assign a different slot to each concurrent task and keep that slot for its notes, follow-ups, status checks and answers. Each slot has separate context, reports, pending questions and request locks; requests to the same slot serialize. Reuse existing slots after their work finishes.

Each line is a separate tool call:

```bash
sidecar --slot 2 ask "Inspect the parser for edge cases; report without editing."
sidecar --slot 3 ask "Inspect the lifecycle code; report without editing."
sidecar --slot 2 answer "Yes, preserve backward compatibility."
```

For long text, give `-` in place of TEXT to `ask`, `answer`, `steer`, `note` or `reject` and pass the text as the tool's `input`.

If the user switched local agents to furycrew, use its tools for implementers, explorers and researchers on this machine, and sidecars only for reviews and with `--machine`; a refusal says so. Pick the role by the work, on a fresh slot: a reviewer for reviews, audits, bug or security scans and anything that writes findings files; `--role implementer` for code changes; `--role explorer` only to find code and explain how it connects; `--role researcher` only to answer a question from primary sources (docs, specs, release notes). Explorers and researchers report inline and write nothing, so they refuse audits and file output. Reviewers come in two roles: `adversarial-reviewer` (the default) runs pi; `--role reviewer` runs Claude Code, by default on Opus 5.6 (`SIDECAR_CLAUDE_MODEL`). On a fresh slot, `--model` and `--thinking` before the command set the reviewer's model and effort, for example `--thinking medium`; the shared instructions say which to use. The role fixes the agent: the Pi reviewer needs `--model provider/model`, and `claude-*` needs `--role reviewer`. `coop-review` accepts `--thinking` for both reviewers but refuses `--model`. Without `--thinking`, `SIDECAR_THINKING` applies, else `high`. Without `--model`, the Pi reviewer uses `SIDECAR_MODEL`, else `piModel` in `~/.config/claude-sidecar/config.json`, else Pi's `settings.json`. Follow-ups keep the slot's model and effort: a request naming another `--model` is refused, and `--thinking` has no effect.

For implementers, explorers and researchers, omit `--agent`, `--model` and `--thinking` unless the task calls for an override. The launcher uses the user's FuryBot subagent choice or inherits the starter's model and effort. With no starter information it defaults to Pi, with medium reasoning for implementers and explorers and high for researchers. On a fresh slot, `--model provider/model` selects Pi and `--model claude-*` selects Claude Code. Either model override inherits the starter's effort unless you pass `--thinking`. A slot remembers its role for follow-ups; use a separate review slot to review an implementer's work.

Write an implementer a short brief: the goal, why, what done looks like, hard limits, and where to look. Leave out steps, and any design you have not verified: the implementer owns how it gets there, asks when the request can be read in ways that lead to different results or the choice is the user's, and mentions the other choices in its report. The launcher adds a completion contract: a first line `Status: done|partial|blocked`, a try the way a user would, and a brief report of what changed, what ran and what was not verified. Run the ask with `cwd` set to the implementer's checkout (`../fury-wt` here) and give it launcher checks:

```bash
sidecar --slot 4 --role implementer ask \
  --accept "timeout 600 ./build/bin/furyctl cloth list" --scope 'features/cloth/*' --scope 'tests/cloth/*' "Task..."
```

After the report, the launcher runs each `--accept` command itself (`SIDECAR_ACCEPT_TIMEOUT_S`, default 1800 seconds). Running it during implementation is optional. The launcher flags files changed outside the `--scope` globs (`*` crosses directories). Results lead the report under `## Launcher checks: PASS` or `## Launcher checks: FAIL`. Exit 6 means the report was delivered but checks failed; read the listed reasons. Scope violations are for you to assess; the launcher never reverts them, and they may be another agent's edits. An unresolved violation keeps returning exit 6 on later answers and idle steers until you re-record the baseline with a new `ask --scope …` or clear the checks with `ask --no-checks`. Make an accept command exercise the real user path, not the unit tests the implementer already ran. Checks persist on the slot through answers, steers and follow-up asks until another ask sets new ones, an ask passes `--no-checks`, or `stop --fresh` drops them. They run only for local slots. On POSIX, timeout cleanup kills only the check's process group; a descendant that starts its own group (for example, GNU `timeout` in a compound command) is bounded only by its own limits.

`--agent claude` (on a fresh slot) pins a helper to Claude Code; `--agent pi` pins it to Pi. The slot keeps its agent. It also runs on another machine with `--machine` (Claude Code must be logged in there, with an up-to-date grok-style-pi). It starts no sidecars of its own.

Give each editing sidecar disjoint files or its own worktree and state the checkout path in the request. Sidecars on this machine share the filesystem, not conversation history; brief each on its own task. In the herdr TUI, sidecars fill Claude's current tab to four total panes, counting every pane open in it. With Claude alone, the first sidecar splits left/right, and the next two split top/bottom in each column. Further sidecars fill new tabs with the same four-pane layout without changing focus. In the Herdr app, sidecars are listed under Claude's terminal.

## Sidecars on another machine

Use `--machine NAME` only when the user asks to run a sidecar on another machine, for example "on the laptop". `NAME` is a saved Herdr machine label or ID; the session-start context lists the enabled ones when Herdr can name them. Pick a slot, then keep it: the slot stays on that machine, so later `note`, `ask`, `answer` and `status` with that slot need no `--machine`. Using the flag with another machine, or on a slot that runs locally, fails; use a new slot.

```bash
sidecar --slot 2 --machine laptop ask "Run the integration tests there and report."
```

The sidecar works in the machine's own checkout of the repository, at the same path unless `--remote-cwd DIR` says where. It does not see your uncommitted changes, and the checkout may lack your commits; `diff` and `plan` run on local slots only, so send a remote sidecar what to review in an `ask`. **Anything a remote sidecar edits or commits lands in the machine's checkout, not yours**; ask it to push or report the patch, and say so in the request. Reports come back as usual. If the command says the machine is unreachable or runs an older grok-style-pi, tell the user; do not retry with another machine.

## Brief it

The sidecar only knows what you tell it. Send a `note` when something changes what the reviewer should check: the user's goal, an approved plan and where it lives, a decision and its reason, a direction change. One or two sentences each; routine progress belongs in the final handoff.

```bash
sidecar note "User approved plan docs/plans/x.md; ownership of FrameGraph stays with Renderer (ADR-0042)."
```

Notes return in seconds and cost little; the reviews they inform are sharper for them.

## Sync remote tooling

When asked to update a saved machine's sidecar tooling, run `sidecar sync-machine NAME`. This does not select or move a slot. It finds the machine's `grok-style-pi` checkout (which holds the plugin and the runner) through Pi settings/known locations, or the machine configuration's `tooling.grok-style-pi` path, and fast-forwards its current branch from `origin`. It must be clean and have no local-only/diverged commits; a refusal preserves that work. Exit 0 means synchronized; exit 1 means refusal/failure. It cannot transfer unpublished commits or install dependencies (run `npm install` there after a dependency change). A sidecar's pane closes after each report, so its next request starts a fresh Pi with the new resources.

If the machine has `tooling.nix` set to an absolute checkout path, the same command fast-forwards it and maintains links from Claude's skills directory to its shared skills. It reports created, removed, and skipped links; collisions don't fail the sync.

## Pane lifecycle

A pane closes once its request delivers a report, and when this Claude pane ends; the next request to the slot resumes the same conversation in a new pane, so keep using the slot for follow-ups. Panes with a pending question, a request that ended without a report, or user focus stay open. Pass `ask --keep` only when the user watches the pane; `sidecar [--slot N] keep|unkeep` changes the pin later. Clearing Claude keeps the slots: the new conversation takes them over.

To end a running request, use `sidecar [--slot N] stop --force`; without `--force` it refuses with exit 7 while a request runs. `--fresh` forgets the slot so its next request begins a new conversation.

## Steer a sidecar

If the slot is idle, `steer TEXT` runs as an `ask` and waits for its report. Handle its result like any request: exit 0 report with checks passed or none run, 2 no report, 3 question, 4 duplicate, 5 approval blocked, 6 report with failed checks, or 1 failure.

`ask`, `diff` and `plan` hold their slot until the report arrives, and a `note` queues behind them. To redirect a sidecar that is mid-task, use `steer`: it queues the message for the sidecar's next tool round and never waits for the in-flight request. The sidecar adjusts its current task; its report for that request still comes back as usual. Use it for a changed decision or a wrong turn, not for routine context (that is a `note`).

```bash
sidecar --slot 3 steer "Stop refactoring; the user wants only the failing test fixed."
```

For a busy slot, it exits 0 once queued and 1 when refused (a run that just ended, or a Claude Code sidecar that has not received its request yet, runs hooks too old to steer, or is already finishing after an earlier steer; wait for its report, then `ask`). A steer is applied after the sidecar's current tool call finishes, not mid-command; a Claude Code sidecar that is writing its final answer reads one steer before the turn ends.

## Review commands

```bash
sidecar coop-review [--pi-slot N] [--claude-slot M] <base> "Intent and constraints"
sidecar --slot 98 diff <base> "Fixed #1 and #3; explain any disagreements here"
sidecar plan path/to/plan.md "User's goal and constraints"
```

Create the branch first. `coop-review` reserves Pi (default 98) and Claude Code (99) for independent reviews of one capture. It fails if either slot is busy. Exit 3 names the slot to `answer`; cancellation leaves workers running. Compare both reports and verify the findings.

`diff` on either paired slot sends GPT the delta since the last verdict in this worktree and branch, both reviewers’ reports and outstanding disputes. Check affected callers and any newly exposed scope if the base changed. `ship` settles both reviewers’ open findings. Retry interrupted checks with `diff`; missing initial verdicts need completing. On a new branch run `coop-review`. Independent slots still support standalone `diff`.

`<base>` is one ref. The launcher compares its merge-base with HEAD to a snapshot including non-ignored untracked files. `unreviewed` checks working-tree freshness, not verdicts. With `sidecar.reviewGate` enabled, publish only the reviewed committed HEAD, pushing before PR creation. Set `branch.<name>.sidecarReviewBase` for a non-default target. See the plugin README, “Review coverage and the push gate”, for exact matching, limits and overrides.

## Reviewing a merge request

When the review targets a GitLab/GitHub merge request, post each confirmed finding as an **inline discussion on the diff line** it concerns. Never post a summary note, and never post without the user's go-ahead. Review a worktree at the MR head so the user's checkout stays untouched, and run the sidecar from inside it.

## Handle the report

The command's first stdout line is `# Sidecar report (<local path>)`, printed before the wait; the full Markdown report is saved there and prints on completion. If output was truncated, run `sidecar --slot N report` to recover the latest saved report in full. This exits 0 after printing; it does not answer or clear a pending question. Every finding is a claim to verify, not an instruction:

1. Check each finding against the code. Mark it **confirmed** or **rejected** with the reason.
2. Follow the shared review instructions for what to fix, what to re-check and what to tell the user.
3. To dispute a finding on its original slot, use `sidecar --slot N reject "#2 (title): <reason with evidence>"`. The reviewer re-checks and answers `R<n>: withdrawn` with what convinced it, or `R<n>: stands` with its evidence: a reproduction, or the code and reasoning that establish it. A standing finding is a defect until you fix it or disprove it with new evidence. The reviewer also reissues its verdict for that exact change. Later diff reviews on that slot re-check every rejection not yet withdrawn. `reject --overrule R<n> REASON` settles one against the reviewer but does not change the recorded verdict; tell the user with the reviewer's failure scenario, or the quoted rule and how the changed line breaks it.

## Long-running requests

`plan`, `diff`, `ask`, `answer` and idle `steer` wait without a deadline until the sidecar finishes, so an implementation task that takes hours is one job. If a request's job was lost, run `sidecar --slot N wait`: it waits for the slot's current run, but does not wait for or rerun launcher checks. It returns the saved validation result, or exits 0 if the run was recorded as unchecked. If validation is unavailable, `wait` prints `## Launcher checks: UNKNOWN` and exits 1. Questions still exit 3; runs without a report exit 2.

`sidecar status` shows each slot's role, agent, machine, run state and pane. If a run fails without a report, the command exits 2 with the reason. Check the failure before deciding whether to retry.

## Questions from the sidecar

When the sidecar is blocked on a decision only you or the user can make, the command prints its report, then a `NEEDS_ANSWER: <question>` line, and exits with code 3 (the job's message shows this exit code). Decide, or ask the user, then reply with `sidecar --slot N answer "<decision and constraints>"` using the requesting sidecar's slot; the sidecar resumes the same task. Do not start a new `ask` for it. Exit code 4 means an identical request is already in flight; wait for it instead of resending. Exit code 5 means the sidecar is blocked on an approval in its own pane; ask the user to handle it there.

A message that starts with `Message from sidecar <name>, sent while it works` needs no answer: the sidecar carries on, and its job result still follows. If it changes what the sidecar should do, `steer` that slot.

## When it misbehaves

- Outside Herdr (`HERDR_ENV` is not `1` and `HC_TERMINAL_ID` is unset): explain that the sidecar requires an interactive Claude session inside Herdr, and follow the shared instructions for an unavailable reviewer.
- `blocked`: the sidecar is waiting on a question in its pane. Ask the user to answer it there; do not send keys to it yourself.
- `no report` before the sidecar accepted the task: inspect the named Herdr pane if available and fix the startup error before retrying. If the slot never started a conversation, use a fresh slot. For a Pi model error, omit `--model` to use the configured default, or use the requested `provider/model`; do not guess a provider or retry the same failed launch.
- `no report` after the sidecar accepted the task: retry once with `sidecar ask` only for a transient failure, not for a provider safety block. If it still fails, report the failure; for a review, follow the shared instructions for an unavailable reviewer.
- Every sidecar except reviewers summarises its conversation at about 100,000 tokens and carries on. One whose turns keep ending without a report right after it summarised cannot finish in that conversation. Run `sidecar --slot N stop --fresh`, then resend the task with a complete briefing: the new conversation remembers nothing.
- `sidecar status` shows its state.
