import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createShowHtmlTool } from "../src/tools/show-html.ts";

test("show_html rejects invalid and cancelled requests before launch", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "show-html-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const tool = createShowHtmlTool(cwd);
	const execute = (path: string, signal?: AbortSignal) => tool.execute("call", { path }, signal, undefined, { cwd });
	mkdirSync(join(cwd, "folder.html"));
	writeFileSync(join(cwd, "page.htm"), "");
	await assert.rejects(execute("page.png"), /supports HTML/);
	await assert.rejects(execute("missing.html"), /ENOENT/);
	await assert.rejects(execute("folder.html"), /no longer available/);
	await assert.rejects(execute("page.htm", AbortSignal.abort()), { name: "AbortError" });
});

test("restoring an old HTML result displays only its text, not its screenshot", () => {
	const tool = createShowHtmlTool("/repo");
	const result = { content: [{ type: "text", text: "Displayed HTML: page.html" }], details: { path: "page.html", data: "AAAA", mimeType: "image/png" } };
	const body = tool.renderResult(result, { expanded: true }, { fg: (_, text) => text }, { showImages: true });
	assert.deepEqual(body.render(80), ["Displayed HTML: page.html"]);
});
