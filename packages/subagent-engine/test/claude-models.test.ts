import assert from "node:assert/strict";
import test from "node:test";
import { allowedModel } from "../src/context/claude-models.ts";

/** The resolver before spellings were accepted: every name it resolved must still resolve the same way. */
function baseResolver(requested: string, models: string[], claudeCode: boolean): string | undefined {
	const name = requested.trim();
	if (!claudeCode && !/claude|opus|sonnet|haiku|fable|^anthropic\//i.test(name)) return requested;
	const bare = (value: string) => value.replace(/^anthropic\//i, "").toLowerCase();
	const id = bare(name);
	const model = ["opus", "sonnet", "haiku", "fable"].includes(id) ? models.find((item) => bare(item).includes(id)) : models.find((item) => bare(item) === id);
	return model && (name.toLowerCase().startsWith("anthropic/") ? `anthropic/${bare(model)}` : bare(model));
}

test("every name the base resolver accepted resolves to the same model", () => {
	const lists = [
		["claude-opus-5-5", "claude-sonnet-5-5"], ["claude-opus-5.5", "claude-opus-5-5"], ["claude-opus-5-5", "claude-opus"],
		["claude-opus-4-5", "opus"], ["claude-opus-5-5", "claude-opus-5-5"], ["Claude-Opus-5-5"], [],
	];
	const names = ["opus", "Opus", "anthropic/opus", "sonnet", "haiku", "claude-opus", "anthropic/claude-opus", "claude-opus-5-5",
		"anthropic/claude-opus-5-5", "claude-opus-5.5", "anthropic/claude-opus-5.5", "Claude-Opus-5-5", "opus-5.5", "claude-opus-4-5", "gpt-6"];
	for (const models of lists) for (const name of names) for (const claudeCode of [false, true]) {
		const before = baseResolver(name, models, claudeCode);
		// Claude Code now gets the native id without Pi's provider prefix.
		const expected = claudeCode ? before?.replace(/^anthropic\//, "") : before;
		if (before !== undefined) assert.equal(allowedModel(name, models, claudeCode).model, expected, `${name} in ${JSON.stringify(models)}`);
	}
});

test("an exact allowed id wins over another id with the same loose spelling", () => {
	const models = ["claude-opus-5.5", "claude-opus-5-5"];
	assert.deepEqual(allowedModel("anthropic/claude-opus-5-5", models), { model: "anthropic/claude-opus-5-5" });
	assert.deepEqual(allowedModel("claude-opus-5.5", models), { model: "claude-opus-5.5" });
	assert.match(allowedModel("Opus 5.5", models).error ?? "", /Model Opus 5.5 is ambiguous; name one of claude-opus-5.5 or claude-opus-5-5/);
});

test("a repeated allowed id is not ambiguous", () => {
	assert.deepEqual(allowedModel("opus-5.5", ["claude-opus-5-5", "claude-opus-5-5"]), { model: "claude-opus-5-5" });
});

test("an exact id that looks like a family alias stays exact", () => {
	const models = ["claude-opus-5-5", "claude-opus"];
	assert.deepEqual(allowedModel("anthropic/claude-opus", models), { model: "anthropic/claude-opus" });
	assert.deepEqual(allowedModel("opus", models), { model: "claude-opus-5-5" });
});

test("a bare family keyword names the first listed of its family even when listed literally", () => {
	assert.deepEqual(allowedModel("opus", ["claude-opus-4-5", "opus"]), { model: "claude-opus-4-5" });
	assert.deepEqual(allowedModel("anthropic/opus", ["claude-opus-4-5", "opus"]), { model: "anthropic/claude-opus-4-5" });
});

test("a loose spelling keeps a provider-qualified allowlist entry intact", () => {
	assert.deepEqual(allowedModel("anthropic/anthropic/claude-opus-5.5", ["anthropic/anthropic/claude-opus-5-5"]), { model: "anthropic/anthropic/claude-opus-5-5" });
});

test("a prefix-only allowlist entry names no model", () => {
	assert.match(allowedModel("anthropic/", ["anthropic/"], true).error ?? "", /names no model/);
});
