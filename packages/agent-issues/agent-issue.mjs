#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// Node strips TypeScript in a checkout, but not inside an installed npm package.
const compiled = !existsSync(new URL("./src/cli.ts", import.meta.url));
export const { recordIssue } = createRequire(import.meta.url)(compiled ? "./dist/index.js" : "./src/index.ts");

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	void import(compiled ? "./dist/cli.js" : "./src/cli.ts").then(async ({ runCli }) => {
		process.exitCode = await runCli(process.argv.slice(2));
	});
}
