import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { cwdDisplayPath, cwdBasename, formatPercent, formatTokens, memoryFooterStatus, modelDisplayName, renderFooter, type FooterInput, type MemoryFooterStatus } from "../src/chrome/footer.ts";

const line = (input: FooterInput, width = 200) => renderFooter(input, { width })[0];

test("cwdBasename uses the last path segment", () => {
	assert.equal(cwdBasename("/home/aim/git/fury"), "fury");
	assert.equal(cwdBasename("/home/aim/git/fury/"), "fury");
	assert.equal(cwdBasename("fury"), "fury");
});

test("footer shows only the active model's context and usage", () => {
	const usage = { tokens: 24_800, contextWindow: 200_000, grokWeekly: "Weekly 63% left", codexAccounts: [{ label: "person@example.com", number: 1, remaining: 88 }] };
	const grok = line({ cwd: join(homedir(), "git", "grok-style-pi"), model: "Grok 4.6", thinkingLevel: "high", provider: "xai", ...usage });
	assert.equal(grok, `${join("~", "git", "grok-style-pi")} │ Grok 4.6 high │ Context 24,800/200,000 used │ Weekly 63% left`);
	assert.equal(line({ cwd: "/tmp/project", model: "Codex", thinkingLevel: "high", provider: "openai-codex", ...usage }), "/tmp/project │ Codex high │ Context 24,800/200,000 used │ person@example.com (weekly 88% left)");
	assert.equal(line({ cwd: "/tmp/project", model: "Claude", thinkingLevel: "high", provider: "anthropic", ...usage }), "/tmp/project │ Claude high │ Context 24,800/200,000 used");
});

test("footer reserves space for fast mode only on OpenAI providers", () => {
	const input = { cwd: "/tmp/project", model: "GPT-6", provider: "openai-codex", tokens: 12, contextWindow: 100, fastMode: true };
	assert.match(line(input), /│ Fast: on │ Context 12\/100 used/);
	assert.match(line({ ...input, provider: "openai" }), /Fast: on/);
	assert.match(line({ ...input, fastMode: false }), /Fast: off/);
	assert.doesNotMatch(line({ ...input, fastMode: undefined }), /Fast:/);
	for (const enabled of [true, false]) {
		const painted = renderFooter({ ...input, fastMode: enabled }, {
			width: 200, paint: (token, text) => `<${token}>${text}</${token}>`,
		})[0];
		assert.ok(painted.includes(enabled ? "<accent>Fast: on</accent>" : "<muted>Fast: off</muted>"));
	}
	assert.doesNotMatch(line({ ...input, provider: "xai" }), /Fast:/);
	assert.doesNotMatch(line({ ...input, provider: "anthropic" }), /Fast:/);
	assert.match(line(input, 30), /Fast: on/);
	for (const width of [0, 1, 10, 20, 30, 60, 100]) {
		assert.ok(visibleWidth(line(input, width)) <= width, `width ${width}`);
	}
});

test("footer shows bounded memory status beside Fast on every provider", () => {
	const input: FooterInput = { cwd: "/tmp/project", model: "GPT-6", provider: "openai-codex", tokens: 12, contextWindow: 100, fastMode: true, memoryStatus: "on" };
	assert.match(line(input), /Fast: on │ Memory: on │ Context 12\/100 used/);
	assert.match(line({ ...input, provider: "anthropic" }), /Memory: on │ Context/);
	assert.doesNotMatch(line({ ...input, memoryStatus: undefined }), /Memory:/);
	for (const [status, tone] of [["off", "muted"], ["on", "accent"], ["recalling", "accent"], ["error", "error"]] as const) {
		const painted = renderFooter({ ...input, memoryStatus: status }, { width: 200, paint: (token, text) => `<${token}>${text}</${token}>` })[0];
		assert.ok(painted.includes(`<${tone}>Memory: ${status}</${tone}>`));
		for (let width = 0; width <= 160; width++) {
			assert.ok(visibleWidth(line({ ...input, memoryStatus: status }, width)) <= width, `${status}, width ${width}`);
		}
		assert.equal(memoryFooterStatus(status), status);
	}
	// Without the engine's recall publishing a status, the footer shows no memory item at all.
	assert.equal(memoryFooterStatus(undefined), undefined);
	assert.equal(memoryFooterStatus("error: /private/memory/path"), undefined);
	const status: MemoryFooterStatus = "recalling";
	const account = { ...input, memoryStatus: status, account: "person@example.com" };
	assert.match(line(account), /Account person@example.com$/);
	assert.doesNotMatch(line(account, 80), /Account/);
	assert.match(line(account, 80), /Fast: on │ Memory: recalling │ Context 12\/100 used/);
});

test("footer marks unknown model, thinking level, and context", () => {
	assert.equal(line({ cwd: "/tmp/x", model: " ", tokens: undefined }), "/tmp/x │ unknown ? │ Context ?/? used");
	assert.equal(modelDisplayName({ id: "grok-4.5" }), "grok-4.5");
	assert.equal(modelDisplayName(null), "unknown");
});

test("footer pairs each Codex quota with its account and shortens identities on narrow screens", () => {
	const input = { cwd: "/tmp/project", model: "Codex", thinkingLevel: "high", provider: "codex-auto", tokens: 12, contextWindow: 100,
		codexAccounts: [{ label: "person@example.com", number: 1, remaining: 0 }, { label: "work@example.org", number: 2, remaining: 90 }] };
	assert.equal(line(input), "/tmp/project │ Codex high │ Context 12/100 used │ person@example.com (weekly 0% left) │ work@example.org (weekly 90% left)");
	assert.match(line(input, 90), /Codex 1 \(0% left\) │ Codex 2 \(90% left\)$/);
	assert.match(line({ ...input, provider: "openai-codex", fastMode: true, memoryStatus: "recalling", tokens: 24_800, contextWindow: 200_000 }, 80), /C1 0% left │ C2 90% left$/);
	assert.match(line({ ...input, codexAccounts: [{ number: 1, loginRequired: true }] }), /Codex 1 \(login required\)$/);
	for (const width of [0, 1, 20, 45, 60, 76, 77, 100]) {
		assert.ok(visibleWidth(line(input, width)) <= width, `width ${width}`);
	}
});

test("footer measures before painting and paints every item", () => {
	const input = { cwd: "/tmp/项目", model: "Codex", thinkingLevel: "high", provider: "openai-codex", tokens: 12, contextWindow: 100, account: "名前@example.com" };
	const painted = renderFooter(input, { width: 50, paint: (token, text) => `\x1b[${token === "muted" ? 2 : 1}m${text}\x1b[0m` })[0];
	assert.ok(visibleWidth(painted) <= 50);
	assert.equal(painted.replace(/\x1b\[\d+m/g, ""), line(input, 50));
	assert.doesNotMatch(painted.replace(/\x1b\[\d+m[^\x1b]*\x1b\[0m/g, ""), /\S/);
});

test("context token counts preserve zero, round estimates, and mark unknown values", () => {
	assert.equal(formatTokens(24_800), "24,800");
	assert.equal(formatTokens(12.6), "13");
	assert.equal(formatTokens(0), "0");
	for (const value of [null, undefined, NaN, Infinity, -1]) assert.equal(formatTokens(value), "?");
	assert.match(line({ cwd: "/tmp", model: "Codex", tokens: null, contextWindow: 200_000 }), /Context \?\/200,000 used/);
	assert.match(line({ cwd: "/tmp", model: "Codex", tokens: 0, contextWindow: 200_000 }), /Context 0\/200,000 used/);
});

test("formatPercent rounds and uses ? when unknown", () => {
	assert.equal(formatPercent(12.4), "12");
	assert.equal(formatPercent(0), "0");
	assert.equal(formatPercent(null), "?");
	assert.equal(formatPercent(undefined), "?");
});

test("footer keeps usage on one row and clips identity first", () => {
	const input = { cwd: "/tmp/project", model: "Codex", thinkingLevel: "off", provider: "openai-codex", tokens: 42, contextWindow: 100, codexAccounts: [{ number: 1 }] };
	const narrow = renderFooter(input, { width: 45 });
	assert.equal(narrow.length, 1);
	assert.match(narrow[0], /│ Context 42\/100 used │ Codex 1 \(\?% left\)$/);
	assert.ok(visibleWidth(narrow[0]) <= 45);
	assert.ok(visibleWidth(line(input, 30)) <= 30);
	assert.deepEqual(renderFooter(input, { width: 0 }), [""]);
});


test("display path abbreviates only the home directory and its descendants", () => {
	assert.equal(cwdDisplayPath("/home/aim", "/home/aim"), "~");
	assert.equal(cwdDisplayPath("/home/aim/git/project", "/home/aim"), "~/git/project");
	assert.equal(cwdDisplayPath("/home/aim-other/project", "/home/aim"), "/home/aim-other/project");
	assert.equal(cwdDisplayPath("/tmp/project", "/home/aim"), "/tmp/project");
});


test("footer shows the branch beside the directory and omits it outside Git", () => {
	const input = { cwd: "/tmp/project", model: "GPT-6 Astra", thinkingLevel: "medium", tokens: 12, contextWindow: 100, branch: "feature/footer" };
	assert.equal(line(input), "/tmp/project (feature/footer) │ GPT-6 Astra medium │ Context 12/100 used");
	assert.doesNotMatch(line({ ...input, branch: null }), /\(feature/);
	assert.ok(visibleWidth(line(input, 30)) <= 30);
});
