# codex-accounts

A Pi extension that checks subscription allowance before routing OpenAI Codex requests between two ChatGPT accounts.

- `openai-codex` is account 1, Pi's built-in login.
- `openai-codex-2` is account 2. Log in with `/login` → "OpenAI (ChatGPT Plus/Pro) — OpenAI Codex (account 2)", in a browser signed in to the second account (a private window works).
- `codex-auto/<model>` mirrors each Codex model. It prefers the account that answered last. Before each request (including tool follow-ups and retries), it checks the live Codex usage endpoint, not the cached footer. It uses subscription allowance first, until any reported window reaches 100% used (before rounding). Only when every signed-in account has a verified exhausted window can it choose a login reporting available credits. It warns in the requesting session before a paid agent turn or compaction and rechecks subscription availability on the next request. Direct requests such as web searches do not have a session warning. Unknown usage, throttling and cooldowns alone never authorize credits. A provider rejection can still trigger a retry on the other account.

This is not a spending cap. Usage reporting can lag, and concurrent or large in-flight requests can exceed the remaining allowance. On reload or restoring an existing Codex conversation, the extension selects `codex-auto` with the same model and thinking level. Fresh in-process and Herdr Pi workers also start on `codex-auto`, even when the parent explicitly names `openai-codex` or `openai-codex-2`. This requires the account extension on the machine running the worker. A fresh top-level CLI session can explicitly select a physical login, as can a manual selection after startup.

A spent account is recorded under `~/.pi/agent/codex-accounts/`, shared by every Pi process, until the reset time ChatGPT reports (15 minutes for a quota code without a reset time, 2 minutes for a 429 or other rate limit). `/codex-accounts` shows each account's state; `/codex-accounts reset` clears it.

## Install

The Grok package manifest does not load this extension. Add the absolute path to `packages/codex-accounts/codex-accounts.ts` in Pi's `extensions` setting. Remove any older standalone copy from `~/.pi/agent/extensions/` first. Keep the checkout in place: the router shares the footer's usage client.

Then select a `codex-auto` model, or set `"defaultProvider": "codex-auto"` in `~/.pi/agent/settings.json`.

## Web search

`web_search` with a `codex-auto` model checks both eligible accounts before starting because its retry selector is synchronous. A recognized usage limit marks the failed account. The search retries once, and only if the other account is logged in and off cooldown when the retry is selected and passed a direct-request allowance check in the last 30 seconds. This requires the patched pi-web-search (branch `codex-accounts-failover` of `https://github.com/Daedie-git/pi-web-search`), checked out at `~/git/pi-web-search` and listed in Pi's `packages` as `../../git/pi-web-search` in place of `npm:pi-web-search`. It exposes a per-search `retryWith` callback on the `web_search:virtual_failed` event.

## Limits

- Compaction summaries bypass the agent loop, so a usage limit hit by one neither fails over nor marks the account. A later agent turn that hits the limit does both.
- Pi rewrites a Codex HTTP 429 with a parsed `error` object to "You have hit your ChatGPT usage limit" and drops its code. Without a reported reset time, the extension holds it for 2 minutes as throttling. Patched searches report the HTTP status, so a 429 is recognized even without useful error text. For agent turns, which do not pass the status to this extension, an error like "Request failed" alone is not recognized. Searches bypass Pi's agent-loop retry settings.
- For a conversation already running on a physical login, use `/reload` once to activate automatic selection.
- Native compaction supports both accounts and `codex-auto` with the matching compaction extension. When switching logins for the same model, Pi uses retained user messages, pending reports and recent assistant replies instead of sending the other login's encrypted checkpoint. The original checkpoint remains intact. Older tool details may not carry over.

## Tests

`node --test test/codex-accounts.test.ts` covers the failover rules. The end-to-end search test runs only with `PI_WEB_SEARCH_DIR` set to a patched pi-web-search checkout; it drives the real search code and Pi's Codex provider against a local fake ChatGPT endpoint.
