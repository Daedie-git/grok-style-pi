# herdr-subagents

A standalone [Pi](https://pi.dev) plugin for running Pi and Claude Code subagents in [Herdr](https://herdr.dev) panes. It does not install a theme, change the composer or footer, or require Grok styling or Pi Subagents.

## Install

From this checkout:

```bash
pi install /path/to/grok-style-pi/packages/herdr-subagents
```

Install it in Pi's user settings on every machine where children run, so new Pi processes load it too. Run `/reload` in existing sessions. The standalone entrypoint activates only inside Herdr, a herdr pane (`HERDR_ENV=1`) or a Herdr app terminal (`HC_TERMINAL_ID`); outside Herdr it registers nothing. See [Herdr app](#herdr-app).

The directory is a complete Pi package with its own manifest, entrypoint, and license. It depends on [herdr-runner](../herdr-runner/README.md), the core it shares with the Claude Code sidecar plugin; outside this repository, install that package alongside it. Neither is published to npm yet.

Requirements: Herdr, Pi **1.1.0+** with model credentials, and Node **22.18+ on the 22.x line, or Node 24+**. Local clone users run `npm install` before loading the package, and again after pulling a change that adds a workspace package.

### With Grok styling

Grok's `integrations/subagents.ts` always installs the bundled subagent engine, with in-process Pi sessions by default. Inside Herdr it embeds this runner in **headless backend mode**, without registering a second set of tools. The engine's `Agent` selects panes only for `backend: "pane"`, a saved `machine`, or `runtime: "claude-code"`; a top-level Claude model that Pi cannot run selects `runtime: "claude-code"` itself. The combined setup uses the engine's tool schema and `/grok-style autonomy` guidance; it does not use the standalone runner's tool policy.

Load exactly one top-level subagent entrypoint. Do not also enable this package's standalone extension while the Grok integration is enabled. If keeping this package installed alongside the integration, disable its automatic extension with `{"source":"/path/to/herdr-subagents","extensions":[]}`. Alternatively, use this plugin with Grok's direct `extensions/index.ts` entrypoint for Grok chrome but native subagent tool rendering.

The combined activity panel observes engine-managed in-process and pane agents through public engine snapshots/events. Herdr still owns pane execution, identities and its outbox. The engine routes backend notices to the owner/root and acknowledges Herdr after the destination receipt; queueing, reading or rendering is not acknowledgement. Standalone notices use `herdr-subagent-notification`, while engine-routed notices use `subagent-notification`.

## Standalone tools

These schemas and the explicit-request policy apply to this package's standalone entrypoint, not the combined engine integration.

- `Agent` starts a separate Pi process in a Herdr pane. It defaults to background execution; `run_in_background: false` waits for completion or a blocked child.
- `get_subagent_result` reads a captured run's status and result. `wait: true` waits until it finishes or blocks; optional `run_id` retrieves an earlier retained run.
- `steer_subagent` sends a message to a running Pi child after its current tool execution.

The tools retain their existing names. Agent instructions require an explicit user request before spawning. Reuse the same agent for follow-up work: steer while running, or pass its ID as `Agent.resume` after completion. A resume creates a distinct run with its own result and completion notice. Reading an earlier run cannot suppress a later notice.

A `.pi/agents/<subagent_type>.md` file, or the same file under Pi's user agent directory, supplies the child prompt and tool allow-list. A remote Pi child uses its machine's default model unless the caller passes `model`, because the caller cannot see that machine's providers. A backend caller's `resolved` definition replaces that lookup; Claude Code drops grants it cannot enforce. Thinking defaults to `medium` for exploration and implementation roles, and `high` for review roles, based on words in `subagent_type` (for example, `Explore`, `implementer`, or `code-review`). Other types keep the runtime's default. An explicit `thinking` parameter takes precedence over agent-file `thinking`, which takes precedence over the role default. Model overrides remain supported. These defaults apply to both Pi and Claude Code; resumed agents retain their original settings. `isolated: true` restricts the child to built-in tools; agent-file `isolated: true` or `false` overrides the caller, and legacy `extensions: false` still enforces the restriction. This limits tool access, not extension loading or operating-system access. Disallowed tools are removed from the model's active declarations before each prompt and blocked on execution, including nested calls from other tools; allowed deferred tools are not automatically activated. `max_turns` bounds a Pi child's turns. Keep `inherit_context` false and provide context in the task prompt. Scheduling and worktree isolation are not offered. An agent file requesting `isolation: worktree` (or another non-`off` value) fails before opening a pane rather than running in the main checkout.

Every child whose `subagent_type` does not contain the word review, reviewer or reviewing summarises its conversation at about 100,000 tokens, Pi and Claude Code alike; reviewers keep your own limit. With automatic compaction turned off, a Pi child does not summarise either.

Every Pi pane child gets `needs_answer({ question })`, including `isolated` children and children with tool allow-lists. Give one concrete question and the current work state. The call ends that run immediately as **needs answer** (`needs-answer`), not completed or failed; the full question is its result. Foreground results and completion notices lead with the question and tell the parent to reply with `SendMessage` to resume the same child in the combined integration. With the standalone tools, use `Agent.resume` and put the answer in `prompt`. A follow-up creates a new run in the same conversation; the question run remains readable. Forks are not supported by this runner.

With the combined integration, a Pi pane child can also tell its parent something and keep working: `SendMessage` with `to: "main"`. The runner stores the message until the parent's conversation has it, so it survives a parent restart, and nothing is typed into a terminal. It arrives before the run's own report. A child tool allow-list must include `SendMessage`. It works between a parent and child on the same machine. It is refused when the parent is on another machine or its conversation is not saved (`--no-session`), and when no run is active, and Claude Code children do not have it.

Results include stable agent IDs and immutable run IDs. Tool output is limited to 2,000 lines or 50 KB; the full conversation remains in the pane. Blocked children return immediately and leave their panes open for you to answer. Completed panes close without losing their conversation or result; see Pane lifecycle. Cancelling a tool requests cancellation of its captured run and reports pending cancellation until the child acknowledges it.

## Pane lifecycle

Finished agents remain readable and resumable even after their panes close. An intentionally closed finished pane is `parked`, not failed; results and `/activity` still treat its run as finished. Resume opens a new pane on the saved Pi or Claude conversation with the original directory, model, thinking and tool restrictions, falling back to the caller's placement if the historical workspace disappeared. A successful explicit resume makes the current caller the owner in the same transaction that accepts its follow-up run; a rejected caller cannot retarget another run's notice. Managed child ownership and completion destinations follow the parent's conversation when its pane changes. Unknown process identity, an existing process on the same session, or an unresolved earlier launch refuses resume; a cancelled Claude agent cannot resume. A pane that dies during a run still fails that run.

A pane closes once its agent completes, like a finished Claude subagent; resume continues the conversation. Disable this with `closeWhenDone` in `~/.pi/agent/herdr-subagents.json` (or your `PI_CODING_AGENT_DIR`), alongside optional `machines` settings:

```json
{
  "closeWhenDone": false
}
```

Run `/reload` after changes. New agents record the launching parent's setting, including on saved machines; resumes retain it, and another runner cannot override it. Agents recorded with the former `idleCloseSeconds: 0` stay open. Existing machine-only configuration remains valid.

Closing requires a `completed` current run and matching live session identity; failed and stopped runs stay open for inspection. Results and pending notices remain durable after closure, so an unacknowledged notice does not hold the pane. Herdr must freshly report the agent idle/done and its pane unfocused immediately before closing. Work or focus observed within two minutes of completion only delays the close; observed later, it keeps the pane open, because someone is using it. Uncertain liveness, status, focus, session identity or saved-session loadability never authorizes closing.

When a local owner's session demonstrably ends, eligible child panes close and running Pi children are cancelled, even if pinned, focused or `closeWhenDone` is false. Parent moves resolve through Herdr's pane aliases; a parked parent conversation still owns its children. Remote owner termination cannot yet be verified and does not trigger cleanup. Active Claude children also stay open: cancelling them would violate cold-resume safety. Both cleanup paths require a valid saved conversation and an existing working directory; cancelled or otherwise non-resumable Claude conversations are excluded. Older records without the saved directory or session evidence are not automatically closed.

In standalone or combined mode, set `Agent.keep: true` to keep a pane open after the agent completes, or put `keep: true` in the agent file's frontmatter. An explicit `keep: false` overrides the file default. Pinning persists across resumes; passing `keep` with standalone `resume` does not change it. In the combined integration, `keep` does not select a pane backend and has no effect on in-process agents.

## Pane placement

Children first fill the caller's tab up to four physical panes, including the parent. From a single-pane tab, the first three children share that tab; the fourth opens another tab. The first split is rightward, followed by downward splits in each column to form a balanced 2×2 layout. Later spawns fill available managed tabs in the same Herdr workspace before opening another.

Occupancy includes unrelated panes and shells left behind by exited children. The runner inspects live pane geometry, including existing panes it did not create, and completes two columns with downward splits or two rows with rightward splits into four quadrants. It fills the shorter column or row first, preferring left or top on ties. This also applies when refilling managed tabs. Recorded placement is used only for reservations not yet visible in Herdr or clients without geometry support; a failed geometry query opens a new tab rather than risking stale placement history.

A layout already containing three straight rows or columns cannot become four quadrants through splitting alone. The runner preserves those terminals and opens a new grid tab instead of adding another strip; it never replaces a tab's layout, which would destroy its running terminals. Unknown layouts without usable placement history, unknown occupancy, or a caller without `HERDR_WORKSPACE_ID` also open a new tab. Unrelated Herdr clients can still exceed the cap.

Sidebar names drop a leading `herdr-` and append the model and reasoning level, for example `review · gpt-6-astra-xhigh`.

## Herdr app

On Linux, local Claude Code helpers use `~/.local/agent-bin/claude` when installed, even if an older Herdr Core still has the native updater’s `~/.local/bin/claude` first on `PATH`. This applies to new and resumed helper terminals from Pi and the Claude Sidecar plugin. Without that launcher, `hc` resolves `claude` as before. Saved machines always resolve their own commands; the caller’s home path is never forwarded as the executable. Pi still uses `pi` on `PATH`.

Inside a Herdr app terminal, subagents run as hc child terminals of their parent, listed under it in the app's Agents list instead of being placed in panes. Each is named for its machine when remote, then its type, such as `hermes-reviewer` or `explore-2`; it is found by its `herdr-subagents.agent` label, because hc cannot rename. Pi and the Claude sidecar label their terminals with `herdr-subagents.session` so runners can tell which conversation each holds. On local Linux terminals, hc may report `furybot` as the foreground program and `pi` or `claude-code` as the app. The runner accepts the labelled process only if the terminal launched FuryBot directly or its original Herdr wrapper still runs with the same arguments. `/proc` must confirm the matching program is a live direct child of FuryBot in that terminal's session and foreground process group. On local Linux, Claude's label can outlive a conversation switch even without FuryBot, so its interactive `sessions/<pid>.json` record in the Claude config directory must also match the PID, Linux process start time and labelled conversation. Missing or conflicting evidence blocks reopening and the error identifies the terminal. Windows may report a dedicated `pi.cmd` launcher's PID instead of its Node child's PID. The runner recognizes that launch only while the parsed arguments match the original one-shot command and the terminal process, Pi status and published session agree. Whole-argument quotes preserve spaces and literal characters such as `&` in paths; ambiguous quoting, variable expansion and duplicate session selectors are refused. Interactive shells, changed conversations and uncertain occupants do not qualify. Closing, resume, owner cleanup, Claude Code and saved machines (`hc machine ls`) work as with panes; the app's focused terminal counts as focused.

The Agents pane shows the coordinating Pi's active runs and threads waiting for an answer or approval. Finished, failed and stopped runs leave the list even when their terminals stay open for inspection. Resuming a run puts it back in the list. A machine whose worker cannot report its active runs keeps the terminal-based view.

Focus checks currently use `herdr-app status` on the runner's machine. A remote runner with no local app cannot infer the viewing machine's focus from `hc get` or `hc ls`, so automatic completion cleanup remains paused when focus is unknown. Recognizing a Windows launcher does not bypass that protection.

The innermost host wins: a herdr TUI started inside an app terminal uses herdr panes. Set `HERDR_SUBAGENTS_HOST=herdr` or `hc` to pick one of the hosts present. Agents keep the host and hc core session they started in; resume them from there. A saved machine that hc cannot reach leaves its agents' state unknown until it reconnects.

## Claude Code

When explicitly requested, `Agent` accepts `runtime: "claude-code"`; Pi remains the default. It opens a native interactive `claude` instance using the same placement rules. Claude Code must be installed, authenticated, and have the project trusted. It starts and resumes with `--permission-mode auto`; no permission bypass is enabled. A CLI whose `--help` does not list that mode on the machine that runs it starts as that CLI is set up, and the launch says so. Startup failures clean up the owned pane. Tool-approval requests return `blocked`; answer in the pane and read the result again.

`needs_answer` is currently Pi-only. Claude Code runs in its native interactive process; this bridge has command hooks, not a custom child-tool host. Hooks can report tool permissions and final responses but cannot expose a Pi tool or reliably distinguish a clarification from an ordinary final answer. A Claude child can ask in its final response, then be resumed with the answer, but that run remains `completed`, not `needs-answer`.

Tasks are submitted with `herdr agent prompt`. Per-session Claude command hooks report acceptance, permission requests, API failures, and the final response through the coordination database. Herdr allows up to 60 seconds for the local Claude pane's submission hook to acknowledge a prompt on launch or resume. Receipt alone does not count as execution; tool hooks or the final response confirm it. A hook command is never blindly submitted again after an uncertain outcome. After receipt, an unconfirmed run fails after a separate five-minute window, for example if another hook rejects the input. Permission requests stay blocked until their matching tool completes; the settled tool-batch hook clears denied requests and identity-free permission notifications.

- `model` uses Claude names such as `sonnet` or `opus`, not Pi provider/model IDs. `thinking` maps to `--effort`: `low`, `medium`, `high`, `xhigh`, or `max`, subject to model support.
- Agent-file prompts and tool lists carry over; `find` and `ls` map to `Glob`. Lists restrict tool availability, not permission approval, and disable extra MCP tools and slash commands.
- `resume` reuses the same Claude conversation without changing runtimes. Live steering reaches Claude after its current tool batch, or holds its final answer open; interactive `max_turns` and context inheritance are unsupported.
- Cancellation closes the owned pane and confirms closure before reporting `stopped`; a cancelled Claude instance cannot resume.
- Local Windows, Linux, and macOS panes are supported. Remote machines are rejected before pane creation. Keep the parent Pi session open for follow-ups and cancellation.

Existing user/project hooks remain active. Avoid Stop hooks that continue a response after this runner records its result. Manually interrupting Claude without closing its pane does not emit a Stop hook; close the pane or cancel through the runner to settle the run.

The bridge uses documented [Claude command hooks](https://code.claude.com/docs/en/hooks): `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolBatch`, `Stop`, `StopFailure`, and `SessionEnd`. Hooks use exec form (`command` plus `args`) to launch Node directly, without Bash or PowerShell quoting, including for Windows paths containing spaces. It uses Stop's `last_assistant_message`, not potentially lagging transcript files. Claude Code 2.1.301 is the development reference; older versions without these hooks and exec-form support cannot reliably report results.

## Remote machines

`Agent.machine` selects a [saved Herdr SSH machine](https://herdr.dev/docs/connecting-machines/) label or profile ID, only when the user asks. Enabled machines and SSH targets appear in the tool description, including the combined Grok integration; repeated labels use profile IDs. Launch with `Agent.machine`, not a hand-written SSH command. In the Herdr app, `hc ls --json` lists existing working directories; remote addresses begin with the machine name followed by `/`. Run `/reload` after adding a machine. Remote IDs end in `@<machine>`, such as `explore@laptop`, and subsequent result, steering, and cancellation calls route by that suffix.

`machine_cwd` sets an absolute directory on that machine. It overrides the per-machine default in `~/.pi/agent/herdr-subagents.json` (or your `PI_CODING_AGENT_DIR`); without either, the parent's path is used. Configure Windows machines to avoid inheriting a Linux path:

```json
{
  "machines": {
    "lappy": { "cwd": "C:/git" }
  }
}
```

Keys are saved Herdr profile IDs or unique labels. Profile-ID settings take precedence over label settings; duplicate labels require IDs. Run `/reload` after editing the file. Local launches and resumed agents keep their existing directories. The directory is checked on the target machine before opening a pane. Missing-directory errors list directories open in that machine's Herdr panes. The runner reuses a remote workspace already open in the directory, if one exists, and uses the same grid placement there. The local caller tab is never used.

Agent definitions are read locally and sent with the task. Remote context inheritance is rejected. A remote child may start its own children there; their depth starts at 1 again.

Requirements:

- Herdr 0.9.1+ on both machines, with the machine added using `herdr machine add <ssh-target>`.
- Pi, Node 22.18+ or 24+, model credentials, and this runner loaded on the remote machine, either standalone or through Grok's integration.
- Matching remote protocols. A handshake refuses mismatches before launching or changing the store and identifies which side to update.

The parent reaches the remote database through one persistent `ssh <target> node …/worker-entry.mjs` process per machine, exchanging JSON lines over stdio. It uses `BatchMode=yes`, so passphrase-protected keys must already be loaded in your agent. A silent channel is detected within about 45 seconds; reconnects run every ten seconds. Channel closure retires its launch owners for recovery, including after parent crashes. Reconnects also retire owners from silently dropped channels. Each machine polls independently, so an unavailable machine does not stall local coordination or another machine. Used machines are saved in the Pi session and reopened after `/reload` for pending notices.

Herdr commands for that machine run through the same process, one at a time per command but independently of store calls, because `herdr --machine` costs two SSH invocations each, and two PowerShell starts on Windows. A worker that is too old, or has no `herdr` on its `PATH`, falls back to `herdr --machine`.

### Configuration compatibility

The standalone plugin defaults to the same absolute worker path on the remote machine. Grok's adapter preserves its previous default `<Grok root>/src/herdr/worker-entry.mjs` path, so existing combined remote setups need no configuration changes. When installations differ, set:

- `HERDR_SUBAGENTS_REMOTE_PACKAGE` to the standalone package root on the remote machines.
- `HERDR_SUBAGENTS_REMOTE_NODE` to the remote Node executable if it is not on non-interactive SSH's `PATH`.

Both apply to every machine. When checkouts differ between machines, set `machines.<selector>.workerEntry` in `herdr-subagents.json` to that machine's absolute worker file. It can be set on its own without changing the project's working-directory default, or alongside `cwd`. For example, `"lappy": { "cwd": "C:/git", "workerEntry": "C:/git/grok-style-pi/src/herdr/worker-entry.mjs" }` points to a combined Grok checkout; a standalone checkout uses its own `src/herdr/worker-entry.mjs`. Profile-ID settings take precedence over unique-label settings, and a per-machine worker entry overrides the global package path for that machine only. Run `/reload` after changing settings; no remote files are deployed or rewritten. The old `GROK_HERDR_REMOTE_PACKAGE` and `GROK_HERDR_REMOTE_NODE` variables remain supported; the new names take precedence. The old package variable names a Grok package root, whose `src/herdr/worker-entry.mjs` forwards to the extracted runner. Update the package-root override if moving a remote machine from Grok to a standalone installation.

## Coordination and upgrades

Pane lifecycle maintenance uses remote wire protocol 4, because a machine's worker fences stale liveness, holds its longer lease and records missing panes; update the runner on both machines before remote launches. The coordination database remains protocol 2 and needs no migration. The extraction preserves database formats, session entry names, Claude hook markers, and the state root: `$XDG_STATE_HOME/grok-style-pi/herdr-subagents`, defaulting to `~/.local/state/grok-style-pi/herdr-subagents`. The legacy directory name is intentional; existing agents and retained results remain usable. Grok also retains `src/herdr/claude-hook-entry.mjs` as a forwarding entry for hook commands saved in already-open Claude conversations. This packaging change does not require a database migration or deleting state. Keep the original Grok checkout in place while existing Claude panes still reference its hook entry.

Existing databases pause automatic pane lifecycle effects and cold resume during upgrades; old processes can keep executing commands and saving results. Warm resumes still work while the pane is live; a gone pane refuses resume with a `lifecycle-upgrade.mjs` diagnostic until activation. No quiet period or new-worker heartbeat proves that an old idle worker exited. After **every** old parent, child and remote stdio worker sharing that database has exited or reloaded, run this on each machine (optionally add `--root PATH`):

```bash
node /path/to/herdr-subagents/src/herdr/lifecycle-upgrade.mjs --confirm-old-workers-stopped
```

Use `--status` instead to inspect the gate without writes. Do not confirm while any old worker remains or restart an old installation afterward: activation is an explicit drain attestation, not automatic detection. Fresh all-new databases start enabled; observed legacy SQL writes pause them again. Updating files alone never re-enables a quarantined database.

`control.sqlite` stores agents, immutable runs, commands, launches, and notification receipts. Herdr sessions on one machine share it, but pane IDs, tab IDs and names repeat across sessions, so every agent carries its session and any session can check, steer or cancel it through `herdr --session`. Each session closes its own finished panes, and placement counts only the caller's session. A session that stays down for 30 seconds has lost its panes: any other session fails its runs and settles its finished records. A saved machine exposes only its profile's session, so that machine's own runners settle the others. A finished record leaves maintenance once its pane is closed (`parked`) or its agent has been gone for two minutes (`missing`, which a surviving child can still reattach to).

Commands and notices poll every 200 ms. Batched Herdr liveness listings run roughly once per second, shared through a short database lease. A stalled owner may be replaced after five seconds, or 60 seconds on a saved machine; a long pass renews its lease as it progresses; late replies cannot update runs after takeover. Unknown or failed listings do not prove pane death. A reported session decides whether an agent name is still the subagent, including after a pane move; without one, only the recorded pane counts, and a name elsewhere is neither alive nor dead, so resume, steering, and Claude cancellation refuse it. Claude prompts and cancellation target the verified pane, not the name. Slow listings do not delay child commands or cancellation.

Launch intent is saved before opening a pane. Pre-launch shell-readiness rejections are retried for up to 120 seconds, with cancellation support; other startup failures are not automatically retried. Cancellation before publication closes the owned pane. Uncertain pane creation and failed cleanup retain reservations and diagnostics rather than claiming success. Another runner reconciles abandoned known panes; uncertain creation requires inspecting Herdr.

New Pi children inherit the parent's project-trust decision on the same machine. An untrusted parent skips project agent definitions and starts children with `--no-approve`, including on remote machines; user agent definitions remain available. A trusted parent does not approve a remote project: that machine resolves its own trust. Claude Code keeps its native project-trust and permission flow. Existing child processes retain their startup trust decision.

Children attach using both pane and Pi session identity. A new conversation in the same pane does not inherit another child's restrictions. Reload reconstructs queued commands and execution. An uncertain dispatch is interrupted, never blindly replayed; saved execution checkpoints may repair interrupted database writes.

In standalone mode, completion notices use Pi's steering queue: a busy parent receives them after its current tool batch, before its next model call, without interrupting tools; an idle parent starts a new turn. Completion notices have stable run-scoped IDs. Queueing is not delivery: a receipt is stored only after Pi saves the message. Reload retries unacknowledged delivery. SQLite and Pi session files do not form one atomic transaction, so a crash may produce a duplicate with the same notice ID.

Protocol 2 remains incompatible with the older per-agent-file coordinator. Finish or stop legacy runs and close or reload every legacy Pi process before using this runner. Do not run old and new coordinators together. Legacy results remain untouched, but those agents cannot resume. Close a crashed legacy process before archiving its per-agent state directory and obsolete `panes/` index; never delete control files used by a live runner.

## Development

```bash
npm install
npm test
```

The package's strict typecheck and tests are independent of Grok sources; the runner's own tests live in herdr-runner. Tests use real SQLite workers and separate processes for concurrency, cancellation, reload, launch recovery, SSH transport, and notification delivery; Herdr pane operations are mocked. Grok's root `npm test` also runs these tests and checks the styling adapter. No live model requests are needed.

For embedding, the package exports `createHerdrSubagents(overrides?)`, a Pi extension factory with injectable runner dependencies. A caller may decorate tool registration without changing execution. Load the standalone entrypoint or embed the factory once per Pi session.

### Headless backend mode

An orchestrator can embed `createHerdrSubagents({ mode: "backend", onBackend(handle) { /* retain handle */ } })` instead of installing the standalone tools. This mode registers no parent `Agent`, `get_subagent_result`, or `steer_subagent` tools (attached Pi children still get `needs_answer`) and never delivers completion notices through `pi.sendMessage`. The handle's `onMessage` offers each message from a running child until a listener returns true, meaning it has stored it. It still installs child input authorization, tool restrictions, execution lifecycle handlers, and local/remote maintenance polling.

The handle exposes `spawn`, `read`, `steer`, `resume`, `cancel`, `capabilities`, `onNotice`, and `acknowledge`. Spawn receives the normal camel-case runner request plus optional `machine`/`machineCwd`; the extension supplies pane/session identity, agent directory, and the caller's project-trust decision. Reads pin an optional run ID, and waiting stops at either a terminal outcome or a blocked pane. Read results carry a typed `phase` and full, unformatted `resultText`; notices also carry a typed terminal `phase` (including `needs-answer`, whose `resultText` is the question). Never infer status from a notice title or treat its 500-character preview as the complete result. Steering and cancellation accept an optional captured run ID so a surviving handle cannot accidentally target a newer run. These are additive backend API fields; stored protocols and notice presentation remain unchanged. Aborting a wait does not cancel execution. Resume keeps the original runtime and settings. Cancellation reports `acknowledged: true` only after Herdr records the stopped phase, not merely after accepting a stop request.

Subscribe with `handle.onNotice(listener)` and commit the notice to its destination before awaiting `handle.acknowledge(noticeId)`. Reads and listener callbacks do not acknowledge notices. Unacknowledged notices survive reload and may be delivered again with the same ID. The backend does not infer receipts from Pi history: the orchestrator owns that decision. Grok's engine maps pane identities and routes `subagent-notification` through its delivery outbox, then bridges the destination receipt back to Herdr acknowledgement. This replaces direct standalone `herdr-subagent-notification` delivery; it must not run alongside a second publisher for the same pane notices.

Capabilities distinguish local Pi, remote Pi, and Claude Code. Both runtimes support live delivery; Pi also supports turn limits, and only local Pi panes share the local task store. Claude Code does not support turn limits. Fork is unsupported in both pane runtimes. Unknown/restored IDs conservatively report no capabilities until a read or other asynchronous operation resolves their runtime. Loading backend mode does not itself launch a pane; the embedding orchestrator decides when a pane backend is requested.
