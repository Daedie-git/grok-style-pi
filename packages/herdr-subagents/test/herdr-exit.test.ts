import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { paneChild } from "./fixtures/pane-child.ts";

test("Pi pane keeps Bash text and clears only an error the classifier answered", { skip: process.platform === "win32", timeout: 15_000 }, async (t) => {
	const previous = process.env.FURYBOT_EXE;
	t.after(() => { if (previous === undefined) delete process.env.FURYBOT_EXE; else process.env.FURYBOT_EXE = previous; });
	const commands = ["printf retained; exit 7", "exit 2", "exit 3", "exit 4", "exit 5"];
	const { child, ref } = await paneChild(t, { type: "implementer", kind: "built-in", reply: (_, index, { root }) => {
		const exe = join(root, "classifier.cjs");
		if (!index) writeFileSync(exe, `#!${process.execPath}
const { command, code, output } = JSON.parse(require('node:fs').readFileSync(0));
if (process.argv[2] === 'exit' && command === ${JSON.stringify(commands[0])} && code === 7 && output === 'retained') console.log('answer');
if (code === 3) { console.log('old usage'); process.exitCode = 1; }
if (code === 4) setTimeout(() => console.log('late'), 5000);
`, { mode: 0o700 });
		process.env.FURYBOT_EXE = index === 4 ? join(root, "missing") : exe;
		return commands[index] ? { tool: "bash", args: { command: commands[index] } } : { text: "Finished" };
	} });
	assert.equal((await child.runner.wait(ref)).result, "Finished");
	const results = child.session.messages.filter(message => message.role === "toolResult");
	assert.deepEqual(results.map(result => result.isError), [false, true, true, true, true]);
	assert.match(JSON.stringify(results[0].content), /retained.*code 7/);
	assert.deepEqual(child.errors, []);
});
