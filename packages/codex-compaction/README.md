# pi-codex-compaction

> [!WARNING]
> This extension is under active development. Its behavior may change.

OpenAI Codex native remote compaction integrated into Pi's existing compaction lifecycle.

Forked from Can Celik's [`@ogulcancelik/pi-codex-compaction` 0.1.7](https://github.com/ogulcancelik/pi-extensions/tree/23ca487b82eca8503396e7acc7b051557587a255/packages/pi-codex-compaction) at commit `23ca487b82eca8503396e7acc7b051557587a255`. The original MIT license is in `LICENSE`.

Pi 1.1.0 or later is recommended so compaction uses the installed Codex provider’s own message and tool formats. Versions before 0.84.4 also need a compatibility fallback for safe mid-run compaction.

## Why native compaction

Pi normally summarizes older messages as text. This extension instead asks OpenAI Codex for its native opaque compaction checkpoint and stores that checkpoint in Pi's real compaction entry. Pi therefore stops rebuilding and rendering the replaced transcript, while OpenAI receives its native compacted history on later requests.

## How it works

On Pi 0.84.4 and later, Pi owns compaction timing and continuation. It triggers compaction manually, at its configured context threshold, or during overflow recovery. Threshold checks run after tools finish and before the next assistant response, so long tool-driven runs compact and resume without being aborted or restarted.

On older Pi releases, the extension enables its legacy 90% guard. It stops before the next provider request, invokes Pi's compaction lifecycle after the run settles, and resumes only when needed. The fallback turns off automatically after Pi is upgraded.

When the active model uses a supported Codex account, the extension handles Pi's `session_before_compact` event. It sends the active branch’s Responses history to the Codex endpoint with a trailing `compaction_trigger`, stores the returned opaque `compaction` item in Pi's compaction entry, and lets Pi continue the same run with the rebuilt context.

Pi requires compaction events to store a summary string, so each entry receives a short local checkpoint marker. The marker is filtered from provider context and is never sent to OpenAI.

In interactive mode, each native compaction adds `OpenAI compaction running…` and completion or failure markers to the chat transcript. These durable TUI entries are never included in model context.

## Install

From the `grok-style-pi` checkout, remove the old package and install this fork:

```bash
pi remove npm:@ogulcancelik/pi-codex-compaction@0.1.7
pi install ./packages/codex-compaction
```

Use the actual installed version in the `pi remove` command. For managed Pi settings, remove the upstream package from the managed package list and add the absolute path to `packages/codex-compaction/index.ts` in `extensions`. Load only one copy, then restart Pi or use `/reload`.

## Behavior

Native compaction supports `openai-codex`, `openai-codex-2` and `codex-auto`. For automatic routing, install the matching [account extension](../codex-accounts/README.md) and reload Pi. In `codex-auto` mode remote compaction checks subscription allowance first and permits available credits only after verified exhaustion of all signed-in accounts. The extension performs no text-summary model call.

When switching between the two logins for the same Codex model, the extension never forwards the previous login's encrypted checkpoint. It substitutes a marked excerpt of recent visible assistant replies (up to 16,000 characters from the preceding window), preserving retained user messages, pending worker reports and the conversation after the checkpoint. Older tool details and other context present only in the encrypted summary do not transfer. The original checkpoint stays on disk. Subsequent compaction creates a native checkpoint on the new login.

When Grok work modes are loaded, compaction replays the mode changes and pinned effort at their original positions if the reconstructed input matches the last sampling prefix. For a new or edited history it uses the current mode instructions and effort. The integration also replays the engine's listing order and compatible Codex memory recall, without saving recall as verbatim history.

The local 64,000-token estimate for verbatim user history counts UTF-8 bytes and images and excludes already sampled worker reports. Pending reports, worker messages to the root and subsequent input follow the checkpoint until a successful response. As in Codex, mail above 10,000 estimated tokens is omitted from verbatim replay. Pi can batch reports into one message; the cap applies to that message, not each report within it. Older checkpoints are cleaned on the next compaction only where the original branch proves the message source. User text quoting a report is still user text.

Native checkpoints are persisted in `CompactionEntry.details`. Resume, forks, tree navigation, and repeated compaction derive state from the newest checkpoint on the active branch. The request advertises Codex's `remote_compaction_v2` feature on compaction and follow-up calls.

Compaction is fail-closed. If a native request fails, Pi's compaction is cancelled and the previous history remains intact. The extension never silently falls back to Pi text summarization. If a persisted native checkpoint is malformed or belongs to another Codex model, the next request is aborted rather than sending Pi's local marker to OpenAI. A context edit after a native checkpoint that changes retained earlier history also blocks the request: the opaque checkpoint cannot be safely rewritten.

## Configuration

On Pi 0.84.4 and later, configure compaction through Pi in `~/.pi/agent/settings.json` or project-local `.pi/settings.json`:

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  }
}
```

Pi compacts when context exceeds `contextWindow - reserveTokens`. For example, a `reserveTokens` value of `27200` gives a 90% threshold for a 272k context window.

On older Pi releases only, the fallback defaults to `autoCompact: true` and `thresholdRatio: 0.9`. Existing `~/.pi/agent/pi-codex-compaction.json` and project-local `.pi/pi-codex-compaction.json` overrides remain supported until Pi is upgraded.

## Data handling

The current conversation is sent to the ChatGPT Codex Responses endpoint. OpenAI returns an opaque `encrypted_content` value, which is stored in the local Pi session JSONL and replayed to OpenAI on compatible subsequent requests.

For compatibility with Pi's provider header overrides, the compaction request omits headers whose value is `null`. Non-null values are appended so differently cased names retain both values, as in the upstream extension.

## Limitations

Reload all sessions before sharing checkpoints. Older builds require the checkpoint to be last and reject a newer history with pending input after it. Native checkpoints are model-specific. The account handoff requires the same model ID and Codex API. Changing to a different model remains blocked.

Pi does not expose a finalized provider payload during `session_before_compact`. On Pi 1.1.0 and later the extension asks the configured Codex provider to serialize the persisted transcript, including system updates, tool declarations and reasoning changes supported by that provider. It captures the payload from an already-cancelled stream before transport. Only the native compaction request goes over the network. If the provider cannot produce the payload, compaction is cancelled.

One-request changes made by other extensions outside the persisted transcript are not replayed. Older Pi versions use the legacy converter and the latest observed request shape, which can miss newer message and tool formats.
