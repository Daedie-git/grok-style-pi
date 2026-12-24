import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL("..", import.meta.url)));
// Test captures are concurrently created/removed artifacts, not shipped sources.
const SKIP_DIRS = new Set(["node_modules", ".git", "captures", ".scratch"]);
const SOURCE_EXTS = new Set([".ts", ".js", ".mjs", ".cjs", ".md"]);

/** Pi offers no way to set one session's compaction threshold; the file explains its patch, which test:current-pi checks. */
const ALLOWED_PATCH = "packages/herdr-subagents/src/herdr/context-limit.ts";

const FORBIDDEN = [
	/prototype\s*\./,
	/AssistantMessageComponent/,
	/node_modules\/@earendil-works/,
];

function walk(dir: string, files: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (SKIP_DIRS.has(name)) continue;
		const path = join(dir, name);
		const stat = statSync(path);
		if (stat.isDirectory()) walk(path, files);
		else if (SOURCE_EXTS.has(extname(name))) files.push(path);
	}
	return files;
}

test("first-party sources do not patch Pi internals", () => {
	const files = walk(ROOT).filter((path) => !path.includes("/test/") && path !== join(ROOT, ALLOWED_PATCH));
	const hits: string[] = [];
	for (const file of files) {
		const text = readFileSync(file, "utf8");
		for (const pattern of FORBIDDEN) {
			if (pattern.test(text)) {
				hits.push(`${file}: ${pattern}`);
			}
		}
	}
	assert.deepEqual(hits, []);
});
