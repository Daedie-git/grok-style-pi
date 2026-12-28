# grok-style-pi

Grok Build-inspired chrome for [Pi](https://pi.dev): a GrokNight color theme, a `cwd │ model │ Context used/max used │ usage` footer, a rounded composer with a `❯` prompt, and diamond (`◆`) tool rows.

This package uses only documented Pi extension APIs (`setFooter`, `setEditorComponent` wrapping `CustomEditor`, and same-name `registerTool` overrides with `renderShell: "self"`). It does not patch Pi internals.

## Install

From a clone:

```bash
pi install /path/to/grok-style-pi
```

From GitHub:

```bash
pi install git:github.com/Daedie-git/grok-style-pi
```

Try without installing:

```bash
pi -e /path/to/grok-style-pi
```

Then pick the **groknight** theme in `/settings`, or set it in `~/.pi/agent/settings.json`:

```json
{
  "theme": "groknight",
  "tuiMode": "fullscreen",
  "quietStartup": true,
  "editorPaddingX": 1,
  "outputPad": 1
}
```

Restart Pi after changing `tuiMode`.

Install either the local clone or the GitHub package, not both. When working from the local clone, `/reload` loads your latest changes.

## Herdr App and Claude Code

This repository also contains the [Herdr App mods and layout](packages/herdr-app-mods/README.md) and the [Claude Sidecar plugin](packages/claude-sidecar/README.md). Herdr App itself is a separate application.

## Codex native compaction

The [standalone Codex compaction extension](packages/codex-compaction/README.md) uses OpenAI's native checkpoints for `openai-codex`, `openai-codex-2` and `codex-auto` with the matching account router. A checkpoint stays bound to its physical provider and model. When the login changes for the same model, Pi continues with retained messages and recent visible replies instead of sending the encrypted checkpoint to another account. Install it separately and remove the upstream extension before loading this fork; neither Grok entrypoint loads it automatically.

## Agent issue log

Use `agent-issue` from any coding agent or restricted shell to record problems with its environment without interrupting the work. After `npm install` in this checkout, use `npx --no-install agent-issue` or run `packages/agent-issues/agent-issue.mjs` directly.

```bash
agent-issue add --category missing-file --summary 'The project config file was missing.' --details 'Expected config/agent.json in the checkout.'
agent-issue list --since 2026-01-01 --category missing-file
agent-issue stats
agent-issue collect
agent-issue list --all-machines
agent-issue promote <id>  # Use --yes to confirm non-interactively.
```

Categories are `missing-file`, `credential`, `tool-failure`, `instruction-conflict`, `harness-bug`, and `other`. `add` prints the issue ID, `list` prints newest-first JSONL, and `stats` counts local issues by category. Pass a short diagnosis, not a transcript or raw log. The recorder redacts common credential patterns and limits the summary and details to 200 and 2,000 characters. Redaction is best-effort: unrecognized secrets that resemble paths can pass through. Unlabelled 40- and 64-character hex values are redacted; explicit Git object IDs and ranges are preserved. It records Git context and available agent/model/session information, including `AGENT_NAME`, `AGENT_MODEL`, `AGENT_SESSION_ID`, `SIDECAR_SLOT`, and `SIDECAR_ROLE` when set. When the recorder is installed, the Herdr child runner and Codex native compaction also record failure types, identifiers, and HTTP status where available. They do not log provider or tool messages.

Records append to `agent-issues/YYYY-MM.jsonl` under `$XDG_STATE_HOME` (default `~/.local/state`) or `%LOCALAPPDATA%` on Windows. `collect` uses `hc exec` to read snapshots from saved machines with Node on the remote core's `PATH`; it does not start a terminal or write on the remote. It keeps collected records in a per-machine `machines/` cache for `list --all-machines` and exits nonzero if any machine could not be collected, without discarding successful snapshots.

`promote` previews a draft and creates it through `herdr-issues` only after a `y`/`yes` response or `--yes`. Automatic filing requires a running coordinator and a checkout registered with `herdr-issues`. If the recorded checkout is unregistered or ambiguous, promotion tries the main checkout that Git verified when the issue was recorded, even if the linked worktree has since been removed. If it cannot resolve the repository, including for a record only in the remote cache, it prints the draft request for manual filing.

## Standalone media

To use only `show_image`, `show_video`, and `show_html`, load the media-only entrypoint instead of either Grok entrypoint:

```bash
pi -e /path/to/grok-style-pi/integrations/media.ts
```

For persistent use, add that file to the `extensions` list in Pi's settings. If the Grok package is also installed, disable its default extension (and optionally its theme resources); for example:

```json
{
  "packages": [
    { "source": "/path/to/grok-style-pi", "extensions": [], "themes": [] }
  ],
  "extensions": ["/path/to/grok-style-pi/integrations/media.ts"]
}
```

The standalone extension retains the same initially open image and video diamonds, HTML browser launches, [diamond gestures](#diamond-interaction), Ctrl+O expansion, Ctrl+click opening in the desktop's default application, image transcript storage, bounded silent video playback, and playback cleanup on branch navigation, compaction, session replacement, shutdown, and reload. It works independently of `/grok-style` settings and leaves the theme, footer, composer, terminal colors, built-in tools, activity panel, and communication style unchanged.

Standalone inline-code media paths in assistant replies become clickable; code references, existing Markdown links, code blocks, and thinking messages stay unchanged. On Linux it uses the same private, session-owned file-link handler as Grok and installs that handler at interactive session startup. Other platforms use file URLs for reply links. Mouse gestures require Pi's fullscreen mode. Inline video still requires `ffmpeg` and Kitty image support, including Herdr's graphics setting described below; the preview is silent and never sends frames to the model.

Other extensions can import `createMediaExtension` from `integrations/media.ts` to install the full media behavior, or `installMediaTools` to register just the tools and their playback lifecycle with an injected `onModifierOpen` handler. Both register renderers before transcript restoration and preserve every media renderer owner across startup, refreshing its working directory for restored relative paths. Use one installer per Pi extension runtime. Do not also load `extensions/index.ts` or `integrations/subagents.ts`: both already include these media tools when tool styling is enabled.

## What you get

| Surface | Behavior |
|---|---|
| Theme | Neutral near-black gray + blue highlights `#7aa2f7` / `#7dcfff` (GrokNight) |
| Footer | One row: full working path (`~` for home) with the active Git branch, model, thinking level, and context and subscription usage for the active provider family, with each Codex account shown beside its quota |
| Composer | Rounded frame and `❯` prompt; muted idle border, brighter focused border. Clearing a draft with Ctrl+C adds it to prompt history, so Up brings it back |
| Tools | Dim diamond summaries for shell commands (using their description when supplied), with readable file-tool labels; edit diffs open by default with green additions, red removals, and stronger character highlights on changed text; other output expands on demand. `show_html` opens the default browser; `show_image` and `show_video` display media in open, closable diamonds; other images use Pi’s normal inline display |
| Activity | Live Bash/PowerShell commands and top-level subagents above the composer, with clickable View, Stop, and Close controls. Subagent rows show the run's model and thinking level |

Agents can call `show_image` with a local PNG, JPEG, GIF, or WebP path to share a screenshot in an expanded diamond. Ctrl+O also controls its expansion; see Diamond interaction for clicks. The result stores the image for the transcript but sends only a path confirmation to the model; agents needing to inspect the pixels should use `read` separately. Files must be at most 10 MB. The tool is available when tool styling is enabled. Image file references in assistant replies still open in the default desktop image viewer when clicked.

Agents can call `show_video` with a local MP4, M4V, MOV, MKV, WebM, or AVI path for silent, animated playback in a diamond. It plays once and then shows its last frame. Closing it stops playback; reopening restarts from the beginning. Ctrl+click opens the full video with sound in the desktop's default player (see Diamond interaction). It uses `ffmpeg` to stream a bounded, 15-frame-per-second terminal preview without storing frames in the session or sending them to the model. The player stops when closed, when navigating to another conversation branch, after compaction, or when the session shuts down. The agent should also link the path in its reply: on Linux, clicking a video file reference opens the full video (including sound) in the desktop's default video player. `ffmpeg` and Kitty image support are needed for inline playback; in Herdr, enable `[experimental] kitty_graphics = true` and reattach its client.

Agents use `show_html` to open a trusted local `.html` or `.htm` file immediately in the desktop's default HTML application (normally the browser). Scripts run in your browser and may load network resources. Pi reports the launch request, not whether the page became visible. It never embeds the page or a screenshot. To reopen it, Ctrl+click the tool row or follow the HTML file link in a reply. Restoring a transcript does not launch the browser.

On Linux, Pi launches desktop applications for images, videos, and HTML, and the `ffmpeg` that decodes inline video, without `LD_LIBRARY_PATH` so build-shell libraries cannot override the program’s own libraries. When a launcher sets `PI_HOST_LD_LIBRARY_PATH`, both Grok entrypoints give that value to the other commands Pi runs as their `LD_LIBRARY_PATH`, without the libraries the launcher added for Pi itself. Pi reports launcher failures during the first two seconds rather than waiting for the application to close.

Built-in tools (`read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, `ls`) use Pi’s full `create*ToolDefinition` factories, preserving built-in prompt guidance and execution. Disabling tool styling restores their native renderers. Styled tool text is sanitized before theme colors are applied. Expanded reads, new-file and unrecorded write previews, and Bash or PowerShell command lines are syntax-highlighted with Grok Build's Grok Night theme when `bat` is available. That is the same syntect theme as Grok Build, so punctuation, operators, types, and identifiers are colored, not left plain. Comments are lightened to `#a0a8b8` so they stay readable on the green and red diff backgrounds. Without `bat`, small previews fall back to Pi's highlighter; large previews stay plain to keep rendering bounded. `bat` selects the grammar from the file name, so C++, headers, CUDA, JavaScript, TypeScript, Rust, Python, shell, PowerShell, and the rest of its language set are covered. The Pi fallback still maps those same extensions explicitly. Assistant Markdown fences still use Pi's highlighter and need a language tag such as `cpp`. Edit diffs syntax-color the code, including unchanged context lines. Added rows use the green insert background and removed rows use the red delete background. Changed characters use `#0c5b10` and `#6c1a22`, extended to the whole word when the edit falls inside one. Leading indentation stays on the row background. A pure insertion or deletion keeps the row background. If the theme is not ready, those rows fall back to one output color. Expanded read panels use GrokNight's code-block background, `#1c1c1c` (`bg_dark` in `groknight.rs`), which is lighter than the `#141414` transcript. In fullscreen mode, double-click a source line in an expanded read, edit diff, or write preview to insert its `path:line` reference at the message cursor without closing the diamond; wrapped source lines keep their original line number. Drag-select source text in one diamond, then click within the selection to insert `path:start-end` for multiple lines, or `path:line` if the selection spans only one source line (including wrapped rows). Read continuation notices and diff headers are not source locations; numbered removed lines refer to the old file line. Ctrl+click an edit, write, or read row or body to open HTML files in the browser or other files in VS Code at the change line (the clicked source line in a body), reusing a window already opened on the git workspace. If no matching window exists, VS Code opens the workspace root before navigating to the file. `/open` and `ctrl+alt+o` jump to the last edit. Ctrl+O still controls global expansion; expanding and then collapsing all tools also closes edit diffs.

Opening source files for editing requires VS Code. Browser launches do not. On Linux and macOS, make sure its `code` CLI is on `PATH` (on macOS, run “Shell Command: Install 'code' command in PATH” in VS Code). On Windows, the extension finds standard installs or a VS Code `bin` directory on `PATH`. `/open pick` lists this session's successful edits and writes; opening a read row does not replace the last-edited target. Errors starting the VS Code launcher are reported without exiting Pi.

The first VS Code open per workspace in each Pi session also refreshes `compile_commands.json` when an existing CMake or Meson build can be identified. This applies to Ctrl-click, `/open`, and the shortcut. The existing database (including a symlink or root-level copy) guides build-directory selection; otherwise a bounded search looks for configured builds. CMake reuses its cache and enables compilation-database export for supported Ninja/Makefile generators; Meson reconfigures its existing build. No new preset is guessed and no full build is invoked. Configuration commands have a 60-second timeout. Root-level database copies are updated and symlinks are preserved.

The first open waits for regeneration, with a progress notification; concurrent clicks share that refresh, and later opens skip it. Automatic configuration only runs for the trusted session workspace—not unrelated repositories reached by clicking an external file. Non-native projects are skipped. Ambiguous, unsupported, or failed refreshes warn and still open VS Code. Switching sessions or `/reload` resets the once-per-workspace check and cancels pending refreshes.

Write rows report `Creating` or `Replaced`. Generated workflow `.js`/`.mjs` files whose first statement exports literal `meta` start collapsed, keeping orchestration source out of the conversation until explicitly expanded. Ordinary new source files still start open. A new file is an all-insert diff: the header says `Creating <path>`, a collapsed row shows `+N/-0`, and each line has a green gutter, GrokNight's green insert background `#063806`, and syntax-colored source. Tabs expand to four spaces.  Replacements expand on demand to show their colored diff. The previous contents are captured inside Pi's per-file write queue. Previews are bounded: new contents show up to 16,000 characters; diffs require both versions to fit within 64 KB and 1,000 lines each. Larger or unreadable originals fall back to a labeled content preview. Older session entries and custom remote write operations use `Wrote` when creation/replacement cannot be established; previous contents are never inferred from the current file. Original tool-result text sent to the model is preserved.

Pi's `codemode` scripts also use a collapsed diamond row. Once nested-call metadata arrives, a single call shows its description or file target, such as `◆ codemode · Inspect timing changes` or `◆ codemode · Read src/app.ts`. Multiple calls show a compact breakdown, such as `◆ codemode · Read 3 files · Run 1 command`. While running, the row shows how many observed calls have finished; failures and cancellations keep their counts visible. Older or truncated metadata falls back to tool names, never guesses from the JavaScript. Before calls arrive, the row reads `◆ codemode`. Click the diamond or use Ctrl+O to show the JavaScript, live nested-call statuses and timings, model-call costs, and script output. Script errors retain their partial output. Styling uses Pi's public `createCodemodeExtension` factory and does not enable codemode automatically or change its sandbox, tool discovery, storage, or execution. Older Pi versions without that factory keep their existing tools; disabling tool styling leaves Pi's native codemode renderer in place.

Tool panels reuse their completed layout while their width, content, and colors are unchanged. Syntax highlighting, detailed diff preparation, and large colored layouts run in a lazy background worker. Panels display readable text immediately, then add syntax and character colors without waiting on `bat`. Small previews use Pi's highlighter while preparation is pending; large previews initially use plain text with the diff backgrounds. Oversized replacement blocks keep line-level coloring when detailed character matching exceeds its work budget. Background work is deduplicated and bounded, and reload discards pending results. The `bat` theme cache is reused across sessions when its theme and `bat` version match.

Pi still controls transcript spacing and message layout, so this is an approximation of Grok Build rather than a complete replacement of Pi’s interface.

The grayscale values follow Grok Build's GrokNight implementation: Markdown body text (including bold) and secondary output use `#c8c8c8`; primary UI text and user messages use `#e1e1e1`. The cursor uses `#c8c8c8` (`accent_user`). Terminal foreground uses the Markdown body color because Pi's plain assistant prose inherits it. These values are sourced from `crates/codegen/xai-grok-pager-render/src/theme/groknight.rs`, `theme/md_style.rs`, and `xai-grok-pager/src/scrollback/blocks/user.rs` in the local Grok Build checkout at `e82a7e60` (source revision `28439e8a8712c363321cf6ff0c2d70cd058d2a7d`). The stale `#f3f3f3` comment in that palette does not reflect its actual constants.

Our blue accent overrides remain a customization: Grok Build's source also uses teal/purple headings and mixed syntax colors. Pi exposes a single heading color, while Grok Build styles heading levels separately. Run `/reload` after editing the palette. Terminal colors are applied at session startup before file-link setup and tool settings are loaded, with one full redraw to repaint unchanged rows. With terminal colors disabled, plain assistant prose and editor input inherit your terminal's colors. In fullscreen mode, a Node process warning triggers a full repaint so its raw stderr text cannot remain over an unchanged composer or footer; the warning also appears as a Pi notification. This does not suppress host warnings, and the listener is removed on shutdown or reload. On Node 22, database and visual workers suppress the specific `UNDICI-EHPA` proxy-agent startup notice, which otherwise writes into Pi before worker JavaScript runs. Proxy behavior and unrelated diagnostics remain unchanged. Pi controls Markdown list markers (dashes), selection rendering, and transcript spacing; this extension does not replace those renderers.

The footer shows context for the selected model and allowance for its provider family. Other providers are omitted, and their refresh stops on model change. GPT models on `openai` or `openai-codex` also show an accent-colored `Fast: on` while the included `/fast` command requests priority processing, or `Fast: off` in the footer's default color otherwise. The indicator disappears when a non-GPT model is selected; it does not confirm that the server granted priority processing.

In the combined subagent integration, the footer shows `Memory: on` or `Memory: off` beside Fast (or before Context on other providers), plus `recalling` while the selector runs and `error` after a failed recall. The Codex memory extension's recall status takes precedence over Claude recall when present. Without either extension there is no memory item. Rendering reads only in-memory status, never memory files.

Context uses this Pi session's estimated token count and the selected model's context-window limit (for example, `Context 24,800/200,000 used`). Unknown counts show `?`, including after compaction until usage becomes available again.

For `openai-codex`, `openai-codex-2`, and `codex-auto`, the footer pairs each signed-in account with its weekly quota remaining on the same row, for example `personal@example.com (weekly 46% left) │ work@example.com (weekly 90% left)`. Narrow terminals use numbered Codex labels to keep the figures visible. Quotas refresh in the background at startup and once per minute using the two existing Pi ChatGPT logins and Codex's usage endpoint. Each poll pairs the quota with the login used for that request; Pi’s model-response events do not identify which account sent them. This works with WebSocket transport and makes no model requests. Refresh stops when the footer is disabled, the model changes away from Codex, or the session closes. A transient failure keeps the last unexpired quota for the same login. Expired or unknown data has no known percentage, and authentication failures display `login required`. The usage endpoint is an internal Codex service and may change.

For `xai`, that is this Pi session's context and allowance remaining (`Weekly N% left`). Weekly allowance refreshes at startup and once per minute with the existing Pi xAI login and Grok's credits endpoint. A non-weekly allowance shows `?`. Authentication failures display `login required`. The credits endpoint is an internal Grok service and may change.

Account identities come from each Pi login token without extra account endpoint requests. The footer prefers email, then name, then account ID. For xAI, it appends `Account <email or name>` after usage, shortens it on narrow terminals, and drops it when fewer than 12 columns remain. API keys and xAI logins without a readable identity omit that item.

Any other model shows this Pi session's context token counts and no subscription line.

## Codex work modes

Both full entrypoints expose `/codex-mode` for `openai-codex`, `openai-codex-2` and `codex-auto`. These are opt-in work modes, not new Pi `/thinking` levels. Run `/codex-mode` to pick a mode with the arrow keys and Enter (Esc cancels), or press Alt+M to cycle Off → Ultra → Persistent → Off. Both skip unavailable modes. When no mode is available, the slash menu hides the command. Pi still lists Alt+M in `/hotkeys` and reserves the key, but it does not change modes. You can also select a mode directly:

1. `/codex-mode ultra` uses Codex's proactive multi-agent instructions. Delegate independent work when that saves time or improves quality; a worker is not mandatory. It requires an active `Agent` tool and Grok autonomy. Unlike Codex CLI, Ultra keeps Pi’s active thinking level. Changing the level while Ultra is on updates reasoning without turning off delegation.
2. `/codex-mode persistent` on GPT-6.3 Astra sends the literal effort `disabled`, the full Persistent and budget instructions, and Codex's explicit-request delegation policy. It asks the agent to track outstanding requests, monitor long-running operations, try alternatives and verify completion. The initial deadline is 24 hours from run start. The next inference after 12 hours renews it from the current time. This changes the model's instructions, not runtime limits. A final answer still ends the run; there is no automatic restart or background service.
3. `/codex-mode status` reports the current mode. `/codex-mode off` restores normal requests. Change modes while idle. The footer shows the mode and requested effort. Switching models, reloading or replacing the session clears the mode. Changing thinking levels clears Persistent only. Pi's saved thinking level and defaults are unchanged. Both modes can increase usage.

**Clock and steering.** Persistent supplies UTC reminders before sampling (at most once a second, plus a fresh reminder after compaction). New deadlines and reminders follow previous turns rather than rewriting the start of the prompt, so the provider can reuse cached history. They stay out of the saved transcript and reset on compaction or branch changes. Mode changes append instructions and effort updates to the current request history instead of rewriting previous inputs. Turning a mode off appends a cancellation and restores normal settings. Retries of the same sampling step reuse its reminder. Native compaction replays the matching request prefix, including mode and effort changes, without advancing the sampling clock. The next request after compaction starts a new window. A third-party extension that forces a complete system prompt can still cause Pi to consolidate tool history at the start of the request. Both modes on supported GPT-6 models expose `clock__curr_time` and `clock__sleep`, Pi's names for the Codex clock tools. A sleep accepts 1–43,200,000 milliseconds. Steering, a child message or a non-passive report wakes it; queued follow-ups wait for the run to finish. Withdrawing a steer does not undo a wake it already signaled. A wake expires after one turn per steering batch, even if the message never reaches the model. Esc cancels the run. Persistent also exposes `update_up_next` through Pi's working indicator. Interactive sessions can use `send_message_to_user_async` for an immediate notification without ending the turn.

**Children.** With the combined integration, agents inheriting the model and effort run in-process even when panes are the default. They inherit the mode at launch, not later parent changes. Explicit launch or configured overrides and explicit pane, remote or Claude Code requests retain their own settings. Fresh children get no root time budget. A direct history fork can see the existing deadline but cannot renew it and is instructed not to delegate. Worker restrictions and tool allowlists still apply. The mode overlay is local to the running Pi process; it never rewrites saved thinking settings. The bundled [mode messages](src/extension/codex/messages.ts) are from OpenAI Codex 0.177.4 under [Apache-2.0](src/extension/codex/LICENSE); the tool bindings and session lifecycle are Pi's.

## Fast mode

Both full entrypoints (`extensions/index.ts` and `integrations/subagents.ts`) include the same `/fast` command on Windows, Linux, and macOS. No separate extension is needed. Disable any previous standalone `/fast` extension or package to avoid duplicate command registrations; media-only and standalone Herdr installations do not include this command.

Use `/fast on` to request priority processing, `/fast off` to stop requesting it, `/fast status` to inspect the setting, or `/fast` to toggle it. New sessions default to off. The choice is saved in the active session branch and restored on reload, resume, fork, and tree navigation, including previously saved `openai-fast` entries. Turning Grok's visual features off does not change this setting.

Fast mode adds `service_tier: "priority"` only to GPT requests on the `openai` and `openai-codex` providers. It does not change the model or transport, and other providers and model families are unaffected. Switching away from a supported model hides the footer indicator without forgetting the setting. Priority service is requested, not guaranteed, and may increase cost or usage. `/fast off` leaves the provider's normal request defaults unchanged.

## Codex memory (optional)

For automatic V2 extraction from Pi sessions, use the [local fork's Grok entrypoint](https://github.com/Daedie-git/pi-codex-memory) in a sibling `pi-codex-memory` checkout. Load its `grok.ts` in Pi's `extensions`, **not** the standalone npm package. Set `claudeMemory: false` in `grok-style.json` and `version: "v2"` in `memories.json`, then `/reload`. `/memories status` reports generation quota separately from the footer's recall switch. The fork checks the configured physical Codex accounts before generation, not cached footer values; missing, expired or exhausted quota stops generation, not recall. Memory is shared across projects. Claude notes remain protected.

## Claude Code memory (read-only)

Without a separate extension Pi does not keep memory of its own. Claude Code is the only writer of Claude notes; Pi reads Claude Code's auto memory and recalls from it the way Claude Code does. Recall lives in the subagent engine, so it runs with the combined integration (`integrations/subagents.ts`) and the standalone engine, not with `extensions/index.ts` alone. It is on by default; `/grok-style claudeMemory off` and `/reload` turn it off. (The old `memory` key, the removed Pi memory's opt-in switch, is ignored and dropped on the next save, along with `automaticMemory`.) `PI_DISABLE_AUTO_MEMORY=1`, Claude Code's `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, and `autoMemoryEnabled: false` in Claude Code's settings also turn it off.

**Where.** The memory folder is the one Claude Code uses for the same working directory: `CLAUDE_COWORK_MEMORY_PATH_OVERRIDE`, else `autoMemoryDirectory` from Claude Code's managed settings (`/etc/claude-code`, `/Library/Application Support/ClaudeCode` or `C:\Program Files\ClaudeCode`, with `managed-settings.d`) or user settings, else `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<key>/memory/`. The key is the Git root (a linked worktree uses its main checkout) with every non-alphanumeric character replaced by `-`; keys over 200 characters get Claude Code's base-36 hash suffix. Recall does not follow project-level `.claude/settings.json` values, because Claude Code treats them as a trust boundary. Variables in Claude Code's settings `env` apply over the process environment, as in Claude Code, so opt-outs and model overrides work wherever they are set, and take effect on the next prompt without a reload.

**Mode.** With auto memory on, Pi normally supplies the project's `MEMORY.md` index as reference context before the first model request. It does not open the linked topics or ask a retrieval model in this mode. If Claude Code's local selector gate is on (`tengu_moth_copse` or configured `CLAUDE_MEMORY_STORES`), Pi skips the personal index and selects individual topics instead. `/memory` reports the active mode.

**Selection.** In selector mode, for each submitted prompt, Pi lists up to 200 topic Markdown files, newest first, excluding the root `MEMORY.md` index and `team/` notes (Pi reads no team stores). For each it reads the frontmatter `description` and `metadata.type` from the first 30 lines. It then asks Sonnet, through headless Claude Code (`claude -p` with your user settings for login and provider, but no tools, hooks, MCP, CLAUDE.md files or auto memory), to pick at most five files. The request uses Claude Code's selector system prompt, its `Available memories:` manifest (`- [type] file (mtime): description`), its `Select memories relevant to:` query and its `selected_memories` JSON schema. Claude Code supplies the Anthropic login, so Pi needs no Anthropic credentials.

**Model.** Sonnet is chosen exactly as Claude Code chooses it: `ANTHROPIC_DEFAULT_SONNET_MODEL` from the environment or Claude Code's settings `env`, else the `sonnet` alias, which Claude Code resolves to its default Sonnet. If the API refuses that model (404 not found or 403 permission error naming the model), Pi tries up to two other Sonnet models, newest first, whose list price (1M input plus 1M output tokens, from Pi's model catalog) is no higher than the first. Other errors do not fall back. `CLAUDE_CODE_NO_MODEL_FALLBACK=1`, or a first model with no known price, disables the fallback.

**Delivery.** Selection runs alongside the main request: submission never waits for it. Selected notes are previewed at most 200 lines and 4,096 bytes each, with Claude Code's age warning for notes older than a day, and are sent once as hidden reference context that reaches the model on its next request, without steering or starting a turn. A selection still running when the turn ends is discarded, as in Claude Code. Notes already recalled or already read with the `read` tool are not offered again. Recall stops after 61,440 characters of recalled text per conversation; compaction resets that budget. `/memory` shows the folder, the selector models, the last recall and any error.

**Writes.** Pi never writes Claude Code memory. In the root session and in every engine child, `write` and `edit` calls into Claude Code memory are blocked: `projects/*/memory`, the configured memory folder (including one a working copy's `.claude/settings*.json` names), account memory under `memory/`, and `agent-memory` folders. This holds even with recall off. Paths are resolved the way Pi's file tools resolve them (`~`, `@`, `file://`, symlinked parents). Shell commands that name those folders are refused too, but that is text matching, not a sandbox: a command that builds the path indirectly can get through. Use the `read` tool to read a note. Invalid `autoMemoryDirectory` or override values (a filesystem root, a relative path) are ignored, as Claude Code ignores them. A `memory:` field in an agent definition is ignored, because only Claude Code maintains memory.

## Tool guard

Both full entrypoints run these checks on Linux and macOS:

- **Scratch guidance is advisory.** After a `write`, `edit` or recognizable shell write into `/tmp`, the tool result reminds the agent to use the project's `captures/` and let programs use `$TMPDIR`. This never blocks execution. The shell check recognizes explicit destinations such as redirects and `cp` targets, not arbitrary scripts or variable expansions. With one absolute directory outside `/tmp` in `~/.config/agent-tmpdir`, Bash children get that `TMPDIR`, `TMP` and `TEMP`. Without the file, only an unset or `/tmp`-based `TMPDIR` is redirected to `$XDG_CACHE_HOME/pi-tmp` (default `~/.cache/pi-tmp`). Pi's own environment is unchanged.
- **Test runs time out.** A shell call that runs `ctest`, `pytest`, `npm test`, `cargo test`, `go test`, `node --test`, `just test…` or a `*_tests` binary, whose own invocation has no `timeout` wrapper or `--timeout` flag, and no tool timeout, gets a 1800-second tool timeout. `PI_TEST_TIMEOUT_S` changes it.
- **Opt-in review gate.** With `git config sidecar.reviewGate true`, a best-effort Bash guard checks that Git pushes and PR/MR creation publish only the current branch of the resolved checkout, and requires a ship review of committed HEAD against its integration branch. Push the reviewed HEAD before creating a PR/MR. From outside a Git repo, use a literal path rather than `cd "$R"` or `git -C "$R"`; see the [Claude Sidecar review commands](packages/claude-sidecar/README.md#review-coverage-and-the-push-gate) for integration branch and override settings.

## Diamond interaction

Mouse input needs Pi's fullscreen mode. Every diamond follows one table, defined in `src/tools/interaction.ts`:

| Gesture | On the header (`◆` row) | On the body |
|---|---|---|
| Click | Toggle open/closed. Edit diffs and new-file writes only open; they close on Alt-click | Nothing, so selecting text never collapses a diamond |
| Alt-click | Toggle | Close |
| Ctrl+click | Open the file target | Open the file target; on read, edit, and write source rows, at the clicked line |
| Double-click a source line | n/a | Insert `path:line` at the message cursor (read, edit, write) |

File targets: `read`, `edit`, and `write` open their file at the offset, change line, or line 1; `grep`, `find`, and `ls` open their `path` argument (a directory opens as a folder); `show_image`, `show_video`, and `show_html` open their file. HTML targets open in the browser; other source-tool targets open in VS Code. Use `/open` to edit the last changed HTML file in VS Code. Media-tool targets open in the desktop's default app, matching image, video, and HTML file links in replies. `bash`, `Agent`, `codemode`, and notices have no target, so Ctrl+click does nothing there. Ctrl+click always takes precedence over a plain click and never toggles, and every click a diamond ignores is consumed so Pi does not toggle it instead. Ctrl+O resets every diamond to the global state. In the activity bar, clicking anywhere on an entry's row opens its viewer; View, Stop, and Close keep their own targets.

## Shared workflow guidance

Both entrypoints load `src/extension/workflow.ts` into Pi's system prompt on every agent run through the existing `before_agent_start` instruction hook. This applies in normal package use, including outside this repository, independently of the communication or chrome toggles. It keeps one accountable Pi/Claude lead per branch/topic, preserves authorized isolated work and explicit reasoning choices, and covers task briefs, responsive delegation, concrete blockers, validation, and measurement discipline. It is workflow guidance, not additional permission to publish, destroy, or communicate externally.

When launching a separate Pi session, explicitly default to MEDIUM reasoning unless the user chooses otherwise. For an `Agent` call, override `effort` only on explicit instruction. This guidance does not change an existing session's thinking level, launch arguments, user settings, tools, skills, extensions, or theme.

The optional communication guidance uses hyphen bullets by default and respects explicit numbering instructions.

To pick this up on another Linux or Windows device, update its local clone to the reviewed revision, or update its configured Git package with `pi update --extensions`, then run `/reload` or restart Pi. A Git source pinned to a branch/tag/commit follows that configured ref; change the pin deliberately when adopting a different revision. Load exactly one entrypoint, as before. A device with this extension disabled does not receive the guidance. Confirm the `workflow` section in that device's next saved system prompt before claiming rollout; a PR or one updated clone does not synchronize devices automatically.

## Skill discovery

Both entrypoints list each automatically usable skill by name, absolute file path and description. Pi still loads skills from its configured locations and expands `/skill:name`, including manual-only skills. The default entrypoint works without the subagent engine. When neither `Workflow` nor `RunWorkflow` is available, the listing omits only this package’s bundled `workflow-authoring` file, not a same-named skill elsewhere.

The combined entrypoint lists skills after Herdr filters pane tools. If another extension removes file access later in the same run, a listing can remain until Pi rebuilds the prompt. Its guidance is conditional on file access and names no particular reader. The listing grants no access and never includes skill bodies.

Built-in read-only in-process specialists get shorter entries for unrelated user skills. Project skills keep their descriptions, as do all skills for general-purpose and custom agents, including a user `adversarial-review` override of `review`. Forks inherit the parent’s prompt unchanged. See [the engine’s skill rules](packages/subagent-engine/README.md#skill-discovery).

## Feature settings

Use `/grok-style` to toggle the footer, composer frame, tool styling, activity panel, terminal colors, communication style, in-process subagent autonomy, Herdr pane routing, and Claude memory recall independently. Choices are saved in `~/.pi/agent/grok-style.json` (or your configured Pi agent directory). Run `/reload` after changing them. Claude recall defaults to on; disable it when using the separate Codex memory extension.

Use `/grok-style autonomy off` to require an explicit user request before in-process delegation, or `autonomy on` to enable the engine's positive-delegation guidance. This changes model guidance, not automatic host-side launching. You can also use `/grok-style activity off`, `/grok-style terminalColors off`, or `/grok-style all off`. Keys are `footer`, `composer`, `toolStyling`, `activity`, `terminalColors`, `communication`, `autonomy`, `panes`, and `claudeMemory`. Tool styling and activity tracking remain independently configurable. Choose a theme through Pi's `/theme` menu.

Diff and comment colors are optional `#rrggbb` values under `colors` in the same file. The keys are `diffInsert` (`#063806`), `diffDelete` (`#420e14`), `diffInsertChar` (`#0c5b10`), `diffDeleteChar` (`#6c1a22`), `comment` (`#a0a8b8`), `commentDoc` (`#aab4c6`), and `commentDocEmphasized` (`#b4bed4`). Set one with `/grok-style color diffInsertChar #0c5b10`, or `/grok-style color comment reset` to restore its default. Comment colors apply when `bat` is available. Run `/reload` after changing them.

### Subagent models and reasoning

With `integrations/subagents.ts`, configure each agent's defaults under `subagents` in the same `~/.pi/agent/grok-style.json` file. Merge this into your existing settings; this example shows the defaults:

```json
{
  "subagents": {
    "explore": { "model": "inherit" },
    "plan": { "model": "inherit" },
    "review": { "model": "inherit", "effort": "high" },
    "general-purpose": { "model": "inherit" },
    "researcher": { "model": "inherit" }
  }
}
```

`model` accepts `inherit`, a model alias such as `sonnet`, or `provider/model-id`. `effort` accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; the selected model may clamp unsupported levels. Either field is optional; remove it to restore the agent definition's default. Custom agent types can use the same mapping. Invalid entries report a configuration error instead of silently ignoring misspelled fields.

Run `/reload` after editing. New launches use the changed defaults; existing agent conversations retain their model and effort. These preferences override agent-definition defaults, while explicit launch parameters still win. `PI_SUBAGENT_MODEL_FORCE` and `PI_SUBAGENT_EFFORT` retain their forced-override behavior for in-process agents and local Pi panes. Conversation forks always inherit the parent's model and effort. Remote Pi helpers also receive the starter's model and effort when no override is given. The standalone Herdr extension does not read these Grok settings.

In FuryBot coordinators, the Models window replaces local helper preferences. A fresh Agent or sidecar uses the subagent model and effort chosen when the coordinator started, otherwise its starter's model and effort. A per-task model takes precedence. Reviewers and conversation forks keep their own rules. A Claude choice uses Claude Code and requires an allowed model and a Herdr pane. In-process-only requests (nested calls, worktree isolation or definitions with pane-incompatible restrictions) are refused rather than silently switching models. When inheriting Pi's `off` or `minimal` effort for a Claude override, both tools use `low`, Claude's lowest effort.

When the [Codex account extension](packages/codex-accounts/README.md) is installed on the worker machine, Pi subagents use `codex-auto` even if their launch specifies `openai-codex` or `openai-codex-2`. The requested model ID and effort stay the same. This applies to Herdr panes and in-process workers, including forks.

`claudeModels` in the same file lists the Claude models subagents may run, default `["claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-5-5"]`. A family alias (`opus`, `sonnet`, `fable`, `haiku`) names the first listed model of that family, and spellings such as `opus-5.5` or `Claude Opus 5.5` name `claude-opus-5-5`; Claude Code panes without a model run the first entry. Other Claude models are refused. Update the list when new models land, then `/reload`.

The canonical type names are `explore`, `plan`, and `review` (formerly `Explore`, `Plan`, and `adversarial-review`); old names remain accepted for compatibility.

### Communication Style

Communication style adds Grok Build's reply rules: complete sentences, lead with the answer, and a standalone final message. It also asks for standalone inline-code file references such as `src/app.ts:42`. On Linux, those references use this extension's `grok-pi-file://` URL handler. Clicks return to their owning Pi session. Image, video, and HTML file references (such as `screenshots/result.png`, `clips/demo.mp4`, and `preview.html`) open in the desktop's default application via `xdg-open`; other file references call the same VS Code workspace opener as code-row Ctrl+click, `/open`, and `ctrl+alt+o`: it reuses the workspace window, opens the workspace root when needed, and shares the once-per-session `compile_commands.json` refresh. Code links preserve their line and column, and neither kind of link replaces the last-edited target. Web links and VS Code's own URL association are unchanged. No Pi modifications are required.

The extension refreshes that handler when a session starts. Its `Exec` line is unquoted, because `xdg-open` keeps quote marks and otherwise opens the link in the web browser. Run `npm run setup:file-links` once from this checkout if a session has not started yet, then `/reload` in Pi. This installs a user-level desktop URL handler pointing to this checkout and the current Node executable; rerun setup if either moves. It works with Pi's fullscreen link activation and terminal-owned links in regular mode. The helper communicates over a private, user-owned Unix socket and can only open targets already rendered by the owning extension instance. It looks for the session socket in the configured scratch directory, the helper's temporary directory, the legacy Pi cache and `/tmp` so links from live sessions keep working across a change of `TMPDIR`. It never launches an application independently; the owning Pi session opens the target. Links expire when their Pi session closes or reloads; use the freshly rendered links after `/reload`. Other platforms use file URLs for HTML and retain `vscode://` links for other files.

## Activity controls

`{"local": "furycrew"}` in `~/.config/subagents.json` hands local agents to furycrew: `Agent` then only launches reviews and agents on another machine, and refuses the rest with what to use instead. New workflows are refused too; agents and workflows that already run finish, and a skill that you start yourself still runs its agent. Without the file, or with `"own"`, everything stays as described here.

Load `integrations/subagents.ts` instead of the default Grok entrypoint to use the bundled [subagent engine](packages/subagent-engine/README.md). It always installs the engine, inside or outside Herdr, with in-process Pi sessions as the default backend. Disable the former Pi Subagents extension to avoid duplicate tools; no globally installed subagent package is required. The engine owns `Agent`, `YieldToAgents`, `SendMessage`, `MessageQueue`, `TaskStop`, the four shared-task tools, and `Workflow` (`RunWorkflow` alias).

Background agent and workflow reports stay out of the main conversation while the coordinator works. Questions and direct messages still arrive after the current tool batch. When the coordinator needs results, it calls `YieldToAgents` alone. Ready reports arrive together. If none are ready, Pi goes idle without blocking input only when the engine can confirm an outstanding assignment. Otherwise the coordinator keeps working. A result or question wakes an idle coordinator, including one in `clock__sleep`. Any unread reports are delivered when the run would otherwise finish. An explicit `run_in_background: false` still waits for the selected agent. Set `PI_SUBAGENT_ALIASES=1` before starting Pi only if you need the legacy `get_subagent_result` and `steer_subagent` tools. The legacy `wait: true` option blocks the coordinator.

When switching an existing package installation, disable this package's default extension: use `{"source":"/path/to/grok-style-pi","extensions":[]}` in `packages` and add `/path/to/grok-style-pi/integrations/subagents.ts` to `extensions`. Themes remain installed. Load only one Grok entrypoint and only one subagent extension, then run `/reload`. The combined entrypoint includes the same core chrome and codemode styling as the default entrypoint.

The activity bar reserves space above the composer when a shell tool or engine subagent runs. Agent rows show the effective model and effort reported by the engine. When a remote Pi uses its own default, the model appears after the remote child attaches and reports its selection. Older remote installations may show only the effort. Click **View** to follow its live output, **Stop** to request a user-source cancellation of that agent, or **Close** to hide it without cancelling. Hidden agents remain accessible through `/activity`, and resumed agents reappear. Stopping a shell command preserves its parent turn and peers. Separate **Active subagents** and **Active tasks** sections show up to three entries each; the latter are shell commands, not the engine's shared task list. Finished entries leave the bar but remain inspectable through `/activity` (up to twelve). A child other than a fork or unattended workflow agent can end its run with `needs_answer`: the activity view shows “needs answer”, and its notice or foreground result leads with the question. Reply with `SendMessage` to resume the same child with the answer.

Streaming activity redraws are coalesced to one per 16 ms; cancellation and terminal statuses update immediately. Public `agentSnapshots()` values restore run metrics after handover, while `workflowSnapshots()` restores each active workflow's logical states, including cached and queued calls and workflow-level failures. Engine events feed transcripts bounded to the latest 64,000 characters. The activity adapter never reads the engine's mutable registry. Engine-managed pane agents appear alongside in-process agents, subject to the events their backend provides.

The centered viewer has a full border and a top-right **Close** button. In the viewer, use **↑/↓**, **Page Up/Down**, and the mouse wheel to scroll; **End** resumes following new output. **x** stops a running entry and **Esc** closes the viewer. Recent finished runs stay available until dismissed (up to twelve).

### Combined and standalone Herdr

Inside Herdr, a herdr pane (`HERDR_ENV=1`) or a Herdr app terminal (`HC_TERMINAL_ID`), the combined entrypoint additionally attaches [herdr-subagents](packages/herdr-subagents/README.md) as a headless pane backend, not a second set of tools. `Agent` calls from the top-level session normally run in a Herdr pane (see [Codex work modes](#codex-work-modes) for inherited mode requests); `backend: "in-process"` keeps one in-process. The engine sends the pane its resolved definition: prompt, model and effort, and for a restricted definition such as explore, plan, or review, the tool allow-list compiled against this session's tools. An `Agent(type)` grant drops `Agent`; Claude Code keeps only the built-in tools it can enforce. The pane loads its own context files. Definitions with preloaded skills, hooks or MCP servers, and forks, worktree, workflow, skill and nested agents, including a pane child's own agents, run in-process; an explicit pane request for such a definition is refused. `/grok-style panes off` runs every agent in-process unless a call requests `backend: "pane"`, a saved `machine`, or `runtime: "claude-code"`. Request those only when the user asks for the corresponding pane, remote machine or Claude Code runtime; the built-in `adversarial-reviewer` runs Claude Code on its own, and so does a top-level `Agent` whose Claude model (`opus`, `sonnet`, `haiku` or an allowed id) Pi itself cannot run. The combined setup uses the engine's schema and autonomy guidance; `/grok-style autonomy off` selects explicit-only delegation guidance. The standalone runner's policy does not replace it. The combined `Agent` tool retains the runner's saved-machine names and remote-launch guidance. In the Herdr app, use `hc ls --json` to discover existing remote working directories, then pass the saved machine and its confirmed absolute project path to `Agent`; the backend owns SSH and startup.

To use the runner without Grok styling:

```bash
pi install /path/to/grok-style-pi/packages/herdr-subagents
```

The standalone entrypoint activates only inside Herdr and installs its own `Agent`, `get_subagent_result`, and `steer_subagent` tools with explicit-request guidance and pane execution by default. Use it with Grok's default `extensions/index.ts` for chrome plus native runner tools, or use the combined integration for engine-managed in-process and pane agents. Never enable the standalone extension alongside the combined integration. Install the chosen entrypoint on machines where Pi pane children run.

A Herdr pane closes once its agent completes, like a finished Claude subagent. Closing requires a loadable saved session and freshly verified idle, unfocused session identity; running, blocked, failed, pinned and user-focused panes stay open, as do panes someone works in after completion. Closed finished agents are `parked`: their results remain available and resume opens the saved conversation in a new pane. Set `closeWhenDone: false` in `~/.pi/agent/herdr-subagents.json` to keep finished panes open, then `/reload`. In standalone and combined mode, `Agent.keep: true` or agent-file `keep: true` pins a pane across resumes; explicit `keep: false` overrides the file default. `keep` does not select a pane backend and has no effect on in-process agents. Verified local owner-session termination cancels eligible Pi children and closes their owned panes, including pinned ones; moved or parked parents retain ownership. Remote owner termination and active Claude cancellation are excluded from automatic cleanup. Both cleanup paths require a valid saved conversation and working directory. See [Pane lifecycle](packages/herdr-subagents/README.md#pane-lifecycle) for configuration and safety rules.

Herdr retains its pane identities, database and authoritative completion outbox. In the combined setup, the backend passes notices to the engine instead of sending a second Pi message: the engine maps identities, routes an engine notice to the owner/root, and acknowledges Herdr after the destination receipt. Reading a result, queueing a message or rendering a diamond is not that receipt. Standalone notices retain `herdr-subagent-notification`; engine-routed notices use `subagent-notification`. Remote worker settings and legacy paths are documented in the [runner README](packages/herdr-subagents/README.md).

The combined engine reads `maxSubagentDepth` and `workflowsEnabled` from the host profile's `subagents.json`. A depth of `1` allows the root to delegate but not its children; `false` removes both workflow tools. Valid per-process overrides take precedence. See [engine limits](packages/subagent-engine/README.md#behavior-worth-knowing).

Workflow approval shows the intended work, phases, maximum agent-task count and effective parallelism, with **Run workflow**, **View source** and **Cancel** choices. New workflow scripts declare literal `maxAgents` and `maxConcurrency` fields in `meta`; the engine enforces those limits. Source inspection is optional and never replaces approval. The tool saves inline scripts automatically, so authors can submit `Workflow.script` without first writing a separate visible source file. Existing scripts without declared limits retain the host defaults, explicitly labeled in approval.

Engine tools use collapsed diamonds: `◆ explore: <description>`, `◆ Yield to agents`, `◆ Message <to>`, `◆ Stop agent <id>`, task rows such as `◆ Task #3 · in_progress`, and `◆ Workflow · <name> · <runId>`. Workflow activity shows each observed agent call as an indented, informational row beneath its workflow's status row, in call order. Each child row shows its status, elapsed run time, current context tokens (the latest model request's input, cache and output), and short work description (the workflow's agent label, or the beginning of its prompt). The `Active workflows` heading adds the output tokens all their agents have generated so far. Both update after each completed model response; they are not a live streaming estimate. Elapsed time starts when that agent starts and freezes when it finishes; queued and cached calls show no active timer. Children have no individual controls or thread viewers. The workflow's View retains phase-grouped child states, cached/failed counts, log and child-output tails, and whole-workflow Stop. Finished child rows remain beneath the workflow until it ends or is hidden. Click a diamond or use Ctrl+O to expand it; Ctrl-click a workflow diamond opens its saved script. Result and steering aliases retain their rows. Completion notices, agent messages and stop feedback use title-first diamonds. Disabling `toolStyling` changes display only.

## Steering inbox

Every Pi session that loads this package watches a per-session inbox, so another process can message it while it works. A sender writes `<id>.json` containing `{"text": "...", "from": "Claude Code", "sentAt": <epoch ms>}` (to a `.tmp` name first, then renamed) into `<root>/<Pi session id>/`. The root is `$GROK_STEER_DIR`, else `$XDG_STATE_HOME/grok-style-pi/steer` (default `~/.local/state/grok-style-pi/steer`, under the user's home on Windows too). A message file also carries `owner`, the token of the owner instance the sender verified (below); an instance whose token differs rejects it with `owner changed` before dispatch. Within about 250 ms the session submits the message as a user message whose first line is `[Steering message from <from> | id <id>]`. Pi's `sendUserMessage` returns nothing and gives no admission feedback, so receipts are tied to that id and to Pi's own events, never to timing, and a conversation message confirms only when its text equals the submitted text exactly (a header carrying a pending id with other content is ignored).

Acknowledgements (`<id>.ack`):
- `delivered`/`prompt`: an idle prompt's user message entered the conversation.
- `delivered`/`steer`: a busy steer's user message entered the conversation (after the running tool call finished) within 1.5 s of Pi reporting it queued.
- `queued`: Pi's `input` event reported it queued behind a running turn, but its conversation message was not seen in 1.5 s. This is not confirmation. A later input handler can still consume or rewrite it, and then it never reaches the agent.
- `unconfirmed`: Pi reported nothing within 10 s (dropped during compaction, consumed by an input handler, still being prepared). It may still run. Senders must treat it as outcome unknown.
- `rejected`: only for invalid or empty messages, messages older than 10 minutes, and owner mismatches.

While an earlier message is unobserved and Pi looks idle, later messages wait, but only up to 15 s. After that hold, an unconfirmed idle prompt may race a later message, be dropped, or run out of order relative to later messages: there is no per-submission admission or cancellation API, so serialization is best effort. Compaction state is not inferred; there is no authoritative signal. A sender with no acknowledgement may delete its own `.json`; if that fails the message was already claimed and may still be delivered.

One live process owns an inbox. `<root>/<session id>/.owner` holds `{pid, token, sessionFile, startedAt}`, published atomically (temporary file hard-linked or renamed into place). Owner changes run under a mutex file `.owner.lock` that names its holder (pid and token) and is taken over only when that holder process is dead, never because it is old. Startup retries a busy mutex with backoff for up to 15 s without blocking Pi, and warns if watching stays disabled (`/reload` retries). A second Pi using the same session id warns and does not watch. `sessionFile` is the Pi session file that Herdr reports as the agent's session, so a sender can check that the owner is the Pi it means to address. Herdr exposes no process id for agents, so two Pi processes running the very same session file cannot be told apart. Acknowledgements older than an hour are removed at session start. It uses only documented events (`session_start`, `input`, `message_start`, `session_shutdown`) and `pi.sendUserMessage`; the session id is `ctx.sessionManager.getSessionId()`, so `pi --session-id NAME` makes the inbox address predictable. Sessions started before this version need `/reload`. Claude Sidecar's `sidecar steer` is the first sender.

## Code organization

Both full Grok entrypoints call `extensions/install.ts` once to wire Pi's editor and built-in tool factories into `createGrokStyleExtension`. The independent `integrations/media.ts` entrypoint installs only the reusable media extension in `src/media/`. The combined subagent entrypoint adds one engine and, inside Herdr, an optional pane backend. The factory in `src/extension.ts` coordinates feature settings, tool registration and session lifecycle; its public exports and injected dependencies remain available.

| Module | Owns |
|---|---|
| `src/extension.ts`, `src/extension/` | Factory, session lifecycle, feature settings, communication, and usage tracking |
| `src/tools/` | Shared diamond section state/layout, rendering-only section decoration, specialized file/shell rendering, write previews, and tool settings |
| `src/tools/sections/` | Unstyled summary/body adapters for codemode, subagent rows, and ordinary text tools |
| `src/rendering/` | Cached layouts, diffs, syntax colors, palette data, and background visual workers |
| `src/chrome/` | Composer, footer, terminal colors, theme loading, and color settings |
| `src/navigation/` | Shared session links, desktop media opening, edit targets, workspace preparation, and VS Code launching |
| `src/media/` | Reusable media registration and playback lifetime, plus the standalone media extension |
| `src/activity/` | Activity panel state and presentation |
| `src/subagents/` | Public-snapshot/event activity projections, result styling and Herdr availability detection |
| `packages/subagent-engine/` | Engine admission, agent sessions, messaging, shared tasks, workflows and backend routing |
| `packages/herdr-runner/` | Shared core: runner, child sessions, Herdr and hc clients, database worker, Claude hook bridge, and their tests |
| `packages/herdr-subagents/` | Standalone Herdr Pi package: extension, tools and backend wiring over the runner |
| `packages/claude-sidecar/` | Claude Code plugin: persistent Pi and Claude Code sidecars in Herdr |
| `src/herdr/*.mjs` | Compatibility forwarding entries for legacy remote Grok package roots and existing Claude hook commands |
| `src/steering/` | Per-session inbox that delivers externally submitted steering messages |
| `src/utils/` | Shared bounded text helpers |

To add a text-oriented tool section, define a `DiamondSection` with `summary(view)` and `body(view)`, then add it to the explicit adapter table in `src/tools/sections/index.ts`. Bodies return text or code blocks; the shell owns sanitization, expansion, clicks, highlighting, caching, and completed-result diff rows. Collapsed bodies are not evaluated. Ordinary adapters hide partial output; codemode returns live progress blocks. Tool execution and upstream metadata remain unchanged. The factory also accepts an injected `sections` table and returns `styleTool` for extension-owned registrations, sharing the session's visual preparation hooks. File navigation, source selection, default-open edit/write behavior, and media lifecycle stay specialized. Shell/write description guidance is applied separately from rendering.

The session modules keep their state and cleanup together; the factory calls their lifecycle methods. Behavior is tested through the factory and the existing rendering, navigation, and runner interfaces in `test/`.

## Tests

```bash
npm test
npm run test:bat
npm run test:herdr
npm run bench:performance
```

The performance benchmark reports redraw and resize timings, event-loop delay during cold preparation, replacement-diff costs, and fleet polling counts. Timing results are diagnostic; deterministic cache, queue, lifecycle, and lease assertions run in the test suite.

An optional current-Pi smoke test verifies public-factory integration, replaceable native codemode loading, disabled styling, activation defaults, sandbox execution, session storage, and that Pi still asks for the compaction settings `packages/herdr-subagents` patches for its pane children, without model requests. Set `GROK_CURRENT_PI` to a current Pi package's public `dist/index.js`, then run `npm run test:current-pi`. This complements the older Pi development dependency used by the main test suite.

Requires Node 22.18+ on the 22.x line, or Node 24+ (type stripping) and `@earendil-works/pi-coding-agent` for the factory/consumer tests (`npm install`).

## Subagent integration contracts

`src/subagents/adapter.ts` projects public engine snapshots and events into activity rows, owns run identities and subscriptions, and routes Stop through `engine.userStop` or `engine.userStopWorkflow`. It does not import Control, read its registry, own child sessions or choose backend cancellation mechanisms. Old or disposed callbacks cannot stop a newer run.

Engine `spawned`, `run-event`, `settled`, and diagnostic events drive activity. Explicit run IDs distinguish continuations even when timestamps coincide. Completed rows retain at most 64,000 characters and no child-session references. Engine children load user extensions normally. In child sessions Grok installs only scratch advice and the scratch environment hook for Pi's built-in Bash, without chrome, steering watchers or the parent's blocking checks.

`npm test` runs strict typechecks and the Grok, agent issue, Codex compaction, engine, runner and standalone Herdr suites. `npm run typecheck` runs the checks alone; `npm run test:herdr` runs the standalone package gate. `node --test test/activity.test.ts test/subagent-contract.test.ts test/workflow-activity.test.ts test/herdr-integration.test.ts` exercises integration contracts, including real Pi sessions with scripted offline models, reload hydration, cancellation and workflow rendering. Herdr tests use SQLite workers and separate processes with mocked pane operations; no live model requests are needed.