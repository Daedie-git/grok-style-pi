# subagent-engine

Claude Code–style subagents for [Pi](https://pi.dev), running in-process. The model delegates work to child agents on its own: it picks an agent type, writes a brief, runs independent agents in parallel, continues them with messages, and gets notified when they finish. Each subagent is a full Pi `AgentSession` in the same process. It has its own identity, transcript, tools and model, and it can survive `/reload`.

The behavior follows Claude Code 2.1.303's subagent orchestration. It was reconstructed from that release's behavior and re-implemented from scratch: none of Claude Code's code or prompt text is included. It needs Pi 1.1.0 or newer and Node 22.18+ on the 22.x line, or Node 24+.

## Install

```bash
pi install /path/to/grok-style-pi/packages/subagent-engine
```

Grok users get the engine through `integrations/subagents.ts` instead. Load exactly one of the two.

## Tools

| Tool | Purpose |
|---|---|
| `Agent` | Launch an agent. Parameters: `description`, `prompt`, `subagent_type` (default `general-purpose`), `model` (an unavailable model refuses the launch; Claude models are limited to the host's `claudeModels`, by default `claude-opus-5-6`, `claude-opus-5-5`, `claude-sonnet-5-6`, `claude-sonnet-5-5`, `claude-fable-5-2` and `claude-haiku-5-5`, where a family alias names the first listed one, versioned spellings such as `opus-5.5` or `Claude Opus 5.5` name the matching id, the root agent's parameter description lists the allowed ids, and Claude Code defaults to the first), `effort`, `run_in_background` (default `true`), `name`, `isolation: "worktree"`. Inside Herdr, `keep` keeps a pane agent's pane open after it finishes; it does not select the pane backend or affect in-process agents. |
| `SendMessage` | `{to, message, summary?, queue?}`. A running agent gets the message after its current tool round. A finished agent resumes the same conversation in a new run. `to: "main"` reaches the root conversation. From the root of a Herdr pane child on the same machine it reaches the agent that launched the pane, which reads it while the child keeps working; `needs_answer` is the blocking counterpart. With `queue: true` the message is the agent's next task instead (see below). |
| `YieldToAgents` | Main conversation only, `{}`. Call alone to collect ready agent and workflow reports together. If a background assignment is confirmed outstanding but nothing is ready, end the turn without blocking. Otherwise the conversation continues. |
| `MessageQueue` | `{to, action, id?, message?, summary?}`: `list`, `replace` or `withdraw` the tasks you queued for an agent, until each starts. |
| `needs_answer` | Child-only, except forks and workflow agents: `{question}` ends the run as `needs-answer`. Include one concrete question and the current work state. The parent replies with `SendMessage` to resume the same child with the answer. |
| `TaskStop` | Stop an agent. The main conversation can stop any agent; an agent can stop only itself. A stop by the user (Grok activity panel) also stops the agent's descendants, and none of them resume automatically. |
| `TaskCreate` / `TaskGet` / `TaskList` / `TaskUpdate` | A shared task list. Every agent of the root session sees the same list. `owner` is a plain assignment; completed blockers are hidden in `TaskList`. |
| `Workflow` (alias `RunWorkflow`) | Run a JavaScript orchestration script in the background (see below). Launched only on explicit request. |
| `get_subagent_result`, `steer_subagent` | Optional compatibility aliases for earlier runners. Set `PI_SUBAGENT_ALIASES=1` to enable them. The legacy `wait: true` option blocks other questions until the selected run finishes. |

Runs end as completed, failed, killed, or `needs-answer`. A `needs-answer` result is not completion or failure: its notice or foreground result leads with the question and directs the caller to reply with `SendMessage`. The activity view shows “needs answer”. Forks and unattended workflow agents cannot ask follow-up questions and lack this tool. A workflow agent reports any out-of-scope decision as a blocker in its final handback.

A queued task never enters a live run. Each starts its own run, in order, once the previous run completes, so every task gets its own report; the notice counts the tasks still queued. Waiting steers go first. After any run that did not complete (failed, `needs-answer`, `TaskStop`, session end) the queue waits until a steer resumes the agent and that run completes; withdraw tasks you no longer want. A user stop drops the queues of the agent and its descendants. A foreground `Agent` call returns when its own work is done; queued tasks report through notices. To combine tasks, replace one and withdraw the rest.

Background agents report through a `subagent-notification` message. The main conversation receives questions and direct messages after the current tool batch. Routine results wait in the journal until `YieldToAgents`, `clock__sleep`, or the end of the run. Yield before writing a final answer that depends on a worker: the end-of-run check can continue the conversation but cannot retract text already shown. Any result or question wakes an idle coordinator. Interrupting the parent preserves pending reports for the next turn without restarting the interrupted turn. If the active tool set excludes `YieldToAgents`, reports still arrive after each tool batch. Nested owners continue to receive their children's reports directly. A foreground `Agent` call returns the report directly, and the child's token usage counts toward the parent's session totals.

The main conversation waits for its own assignments, not individual nested runs. An assignment stays open while its owner waits for children, resumes, or cleans up. An acknowledged final report closes it. A question hands control back to the caller until a reply starts new work. Cancelled work and withdrawn tasks do not by themselves justify waiting. Reload keeps live assignments; on restart only reattached work and saved reports can wake the coordinator.

## Agent types

Built-in types:

- **`general-purpose`** has the parent's tools.
- **`explore`** locates code and is read-only.
- **`plan`** produces an implementation plan and is read-only.
- **`review`** provides read-only adversarial review of a change or plan on the parent's model: assumptions, missing tests and incorrect claims. It does not implement changes.
- **`adversarial-reviewer`** is `review` run by Claude Code (`opus`, `high` effort) in a Herdr pane, for a model family other than the parent's. It is offered only inside Herdr.
- **`researcher`** answers questions from high-trust primary sources and is read-only. It inherits an available `web_search` tool even in the background; the engine does not bundle a web lookup provider. Research findings include source URLs or absolute paths and verification limits.
- **`fork`** inherits the conversation, system prompt, model and tools. Disable it with `PI_SUBAGENT_FORK=0`.

Every agent whose type name does not contain the word review, reviewer or reviewing summarises its conversation at about 100,000 tokens, in-process and in a pane. Reviewers keep your own compaction setting, and so does a fork, which was started for the conversation it inherits.

To add your own, write markdown files with frontmatter: `name`, `description`, `tools`, `disallowedTools`, `model`, `effort`, `skills`, `maxTurns`, `background`, `keep`, `isolation`, `hooks`, `mcpServers`, `omitClaudeMd`, and `isolated` (or Herdr's legacy `extensions: false`), which limits the agent to built-in tools; `max_turns` is accepted for `maxTurns`. Definitions are found in these places, lowest priority first:

1. Built-in
2. Package
3. User: `~/.pi/agent/agents/*.md`
4. Project: `.pi/agents`, `.claude/agents` and `.agents/agents` in the project and its parent folders. A deeper folder wins. Untrusted projects are skipped.
5. Command line: `PI_AGENTS_JSON`
6. Managed policy: `PI_AGENTS_POLICY_DIR`

The renamed built-ins use canonical lowercase names. Legacy `Explore` and `Plan` invocations still work, and `adversarial-review` is an alias for `review`. Discovery normalizes those names before applying the source precedence above, so an existing user `adversarial-review` definition overrides the built-in `review` rather than adding a second offered type. Its prompt, tools and other settings remain intact; overrides do not gain built-in semantics. Within one directory, the last filename in sorted order wins. `Agent(...)` grants use the same canonical names. Other custom names and package namespaces are unchanged.

For Herdr panes, agent-file `keep: true` defaults to keeping the pane open after the agent finishes. An explicit `Agent.keep` overrides this default, including `false`; pinning persists across resumes. Owner-gone cleanup still applies. In-process agents ignore `keep`.

The tool language matches Claude's. `Read`, `Bash`, `Glob` and similar names map to Pi's tools. `Agent(explore, plan)` limits which types an agent may launch, and `mcp__server` names a whole MCP server. A deny always wins over an allow.

### Skill discovery

Fresh in-process children list each automatically usable skill by name and absolute path. Built-in `explore`, `plan`, `researcher` and `review` shorten only Pi’s user-scoped entries, keeping descriptions for `review-method`, the available bundled workflow skill and skills named in loaded instructions. They also keep descriptions for skills explicitly named in a request that starts a turn, including across `SendMessage` continuations of the same live child. Steering during an already-running turn does not rebuild the listing. These extra names are not persisted when the child session is evicted. Project and temporary skills retain full descriptions. Load a relevant skill even if only its name and path appear. This changes discovery text, not tool access or skill preloading.

General-purpose and custom definitions retain descriptions, even when a custom `adversarial-review` aliases `review` or declares only reading tools. Conversation forks inherit the exact parent prompt. Without `Workflow` or `RunWorkflow`, the listing omits this package’s bundled `workflow-authoring` file only. Manual-only skills stay out of automatic discovery.

Skills whose frontmatter sets `context: fork` run as their own agents. The model launches one with `subagent_type: "skill:<name>"`; you launch one with `/skill:<name> [arguments]`. Skills with `disable-model-invocation` can only be launched by you.

## Behavior worth knowing

- **Reasoning defaults.** Helpers inherit the starter's effort; review roles default to `high`. Explicit invocation or definition effort overrides these defaults, and `PI_SUBAGENT_EFFORT` overrides all three. In FuryBot coordinators the subagent model and effort replace local helper settings, unless the call names a model. Forks always inherit.
- **Delegation policy.** Small, bounded tasks stay inline; delegation must justify its briefing, waiting and checking costs before choosing an agent type. The session prompt explains when to delegate, the `Agent` description and parameters explain how to launch work, and `agent-listing` entries report available types, declared tools and changes without granting permission. Set `PI_SUBAGENT_AUTONOMY=explicit`, or use the Grok setting, if agents should launch only when you ask. In this mode `Agent` also carries the one-sentence restriction so it applies even when a notification skips the prompt hook or another extension replaces the prompt.
- **Limits.**
  - Ordinary launches allow 20 concurrent agents and 3 levels by default. Set `maxSubagentDepth` (positive integer) and `workflowsEnabled` (boolean, default `true`) in `<agent-dir>/subagents.json`. Depth `1` allows children but not grandchildren. Disabling workflows removes both `Workflow` and `RunWorkflow`. Invalid settings fail extension initialization rather than silently relaxing limits.
  - Valid positive `PI_MAX_SUBAGENT_SPAWN_DEPTH` and `PI_MAX_CONCURRENT_SUBAGENTS` override defaults. If set, `PI_SUBAGENT_WORKFLOW` overrides the file (`0` disables; use `1` to enable). `/reload` re-reads the file for future admissions; it does not terminate existing work. The `grok:runtime-limits:query` bus event accepts `{reply}` and replies synchronously with `{maxDepth,maxConcurrent,workflowsEnabled}`.
  - Background agents keep `Agent` while below the depth limit. They don't get `TaskCreate`, `TaskGet` or `TaskUpdate`.
  - `maxTurns` ends an agent after its last allowed turn without another model request.
- **Failed continuations.** If a continuation fails before delivering its messages, those messages remain unread without repeatedly retrying themselves. A new message or wake can retry the conversation with all input already waiting.
- **Parking.** An agent whose own children are still running waits for them, and its report waits too. A child's report wakes the waiting parent agent.
- **Worktrees.** `isolation: "worktree"` gives the agent its own git worktree on branch `agent-<id>`. When the agent finishes with no changes, the worktree is removed. If it changed anything, the worktree and branch are kept for you to inspect. Nothing is committed on the agent's behalf. A worktree is not a security sandbox.
- **Hooks.** `~/.pi/agent/hooks.json`, `.pi/hooks.json` (trusted projects only) and a definition's `hooks` use Claude's command-hook format. Supported events:
  - `SubagentStart` adds context.
  - `SubagentStop` with `decision:"block"` sends feedback and continues the agent; `continue:false` stops it. Blocks are capped at 8 (`PI_STOP_HOOK_BLOCK_CAP`).
  - `TaskCreated` and `TaskCompleted` can veto.
- **Memory.** Agents never write memory. The engine recalls from Claude Code's auto memory for the root session (the startup `MEMORY.md` index by default, or a headless Sonnet selector when Claude Code's selector mode is active; see the Grok README, "Claude Code memory"), and blocks `write`, `edit` and shell commands that target Claude Code memory in the root session and in every child. A definition's `memory:` field is accepted and ignored. Pass `claudeMemory: false` to `createSubagentEngine` to turn recall off; the write guard stays on for the root and every child.
- **`/reload`.** Running agents carry over to the reloaded extension. After a restart, agents from the session can still be resumed with `SendMessage`. Runs that were active when the process ended are marked failed.
- **Other extensions.** Extensions can launch agents through `pi.events.emit("subagent-engine:register", { extensionId, reply })`. The per-extension limit relies on each extension honestly reporting its own ID.
- **Auto-background.** Set `PI_AUTO_BACKGROUND_TASKS=1` to move a foreground agent to the background after 120 s. It stays in the foreground while later tool calls from the same message are waiting.

## Workflow

`Workflow` runs a script that coordinates several agents. The script starts with a literal `export const meta = { name, description, maxAgents, maxConcurrency, phases }`, and its body uses:

- `agent(prompt, opts)` returns the agent's final text, or validated data when `opts.schema` is set. If the agent fails, it returns `null`.
- `parallel([() => ...])` runs all its callbacks, keeps their order, and never fails fast.
- `pipeline(items, ...stages)` runs the stages in order for each item; `null` skips the rest of that item's stages.
- `phase(title)` groups progress.
- `workflow(name | {scriptPath}, args)` runs one nested workflow.
- `log` and `budget` record output and report token use.

Where scripts come from and who approves them:

- **Inline and file scripts** show a concise plan: description, phases, maximum agent-task count, and effective concurrency limit. Choose **Run workflow**, **View source**, or **Cancel**. Full source inspection is optional; edits in that viewer are ignored, and execution always uses the immutable approved snapshot, even if its file changes during approval. Long scripts do not force a source dump or a separate auto-approval setting. Headless sessions still require `PI_WORKFLOW_APPROVE=1`.
- **Saved workflows** run without asking. They are `.js` files in `~/.pi/agent/workflows` and in the project's `.pi/workflows` and `.claude/workflows` folders, the project ones only when the project is trusted.

How runs behave:

- **Agents and concurrency.** Each `agent()` is a normal engine agent, but it can't use `Agent`, `Workflow` or `needs_answer` itself. Declare literal `maxAgents` (0–1,000) and `maxConcurrency` (1–256) for new scripts. The runner enforces these limits; a script can narrow but never widen host or parent limits. The root budget includes nested and cached agent tasks; retries repeat a task. Legacy scripts without these fields retain the host limits: at most `min(16, max(2, cores - 2))` agents run at once (`PI_WORKFLOW_CONCURRENCY`), with at most 1,000 logical agent tasks.
- **Determinism.** `Date.now()`, `new Date()` without arguments, and `Math.random()` are unavailable, so a run can be replayed.
- **Resume.** `resumeFromRunId` re-runs the script from the start. Completed `agent()` calls whose prompt and options haven't changed return their saved results instantly; edited or new calls run again. Stop the old run with `TaskStop` first.
- **Not a sandbox.** Scripts run in a restricted VM inside the Pi process.

## Known differences from Claude Code

- No cloud `isolation: "remote"`. The Herdr backend's `machine` option fills that role.
- No legacy teammates or cross-session messaging, and no `ListAgents` tool.
- Pi has no permission modes, so `permissionMode` is ignored with a diagnostic.
- Only command hooks are supported.
- `SendMessage` `queue` and `MessageQueue` have no Claude Code equivalent.
- Background usage is shown in notices but isn't added to Pi's own session totals.
- Parent tools that exist only at runtime can't be copied into a fork; the missing names are recorded.
- The explore model cap is opt-in.
- The delegation thresholds in the guidance are rules of thumb, not measured savings.
- Workflow: no cloud remote workflows or server-delivered launches, and no reactive (v2) API. Resuming waits until every agent call and journal write from the previous run has finished, a stricter rule than Claude Code's. The VM bounds synchronous script code but doesn't fully harden async boundaries.

## Development

```bash
npm test --workspace subagent-engine
```

The end-to-end tests run real Pi `AgentSession`s with scripted fake models and need no network.
