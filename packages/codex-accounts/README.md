# codex-accounts

A standalone Pi extension that uses two ChatGPT accounts for OpenAI Codex and fails over between them when one hits its usage limit.

- `openai-codex` is account 1, Pi's built-in login.
- `openai-codex-2` is account 2. Log in with `/login` → "OpenAI (ChatGPT Plus/Pro) — OpenAI Codex (account 2)", in a browser signed in to the second account (a private window works).
- `codex-auto/<model>` mirrors each Codex model. It stays on the account that answered last, and when that account hits its usage limit it retries the request on the other account.

A spent account is recorded under `~/.pi/agent/codex-accounts/`, shared by every Pi process, until the reset time ChatGPT reports (15 minutes for a quota code without a reset time, 2 minutes for a 429 or other rate limit). `/codex-accounts` shows each account's state; `/codex-accounts reset` clears it.

## Install

The Grok package manifest does not load this extension. Copy it into Pi's global extensions directory on each machine:

```sh
cp packages/codex-accounts/codex-accounts.ts ~/.pi/agent/extensions/
```

Then select a `codex-auto` model, or set `"defaultProvider": "codex-auto"` in `~/.pi/agent/settings.json`.

## Web search

`web_search` with a `codex-auto` model uses an account that is not on cooldown, or starts with the account that resets first if both are on cooldown. A recognized usage limit marks the failed account. The search retries once, and only if the other account is logged in and off cooldown when the retry is selected. This requires the patched pi-web-search (branch `codex-accounts-failover` of `https://github.com/Daedie-git/pi-web-search`), checked out at `~/git/pi-web-search` and listed in Pi's `packages` as `../../git/pi-web-search` in place of `npm:pi-web-search`. It exposes a per-search `retryWith` callback on the `web_search:virtual_failed` event.

## Limits

- Compaction summaries bypass the agent loop, so a usage limit hit by one neither fails over nor marks the account. A later agent turn that hits the limit does both.
- Pi rewrites a Codex HTTP 429 with a parsed `error` object to "You have hit your ChatGPT usage limit" and drops its code. Without a reported reset time, the extension holds it for 2 minutes as throttling. Patched searches report the HTTP status, so a 429 is recognized even without useful error text. For agent turns, which do not pass the status to this extension, an error like "Request failed" alone is not recognized. Searches bypass Pi's agent-loop retry settings.
- Models selected as `openai-codex/...` stay on account 1.
- Native compaction supports both accounts and `codex-auto` with the matching compaction extension. Opaque checkpoints are provider-specific: after compaction, failover cannot replay a checkpoint under the other provider. Resume on the original provider when available.

## Tests

`node --test test/codex-accounts.test.ts` covers the failover rules. The end-to-end search test runs only with `PI_WEB_SEARCH_DIR` set to a patched pi-web-search checkout; it drives the real search code and Pi's Codex provider against a local fake ChatGPT endpoint.
