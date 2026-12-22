import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { restoreHostLibraryPath } from "../src/extension/host-library-path.ts";

test("commands get the caller's library path, not the launcher's additions", { skip: process.platform !== "linux" }, () => {
	const module = new URL("../src/extension/host-library-path.ts", import.meta.url).href;
	const child = (host: string | undefined) => {
		const { PI_HOST_LD_LIBRARY_PATH: _host, ...env } = process.env;
		const script = `import { execFileSync } from "node:child_process"; import { restoreHostLibraryPath } from ${JSON.stringify(module)};
			restoreHostLibraryPath(); process.stdout.write(execFileSync("/bin/sh", ["-c", 'echo "$LD_LIBRARY_PATH|$PI_HOST_LD_LIBRARY_PATH"'], { encoding: "utf8" }));`;
		const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script], {
			env: { ...env, LD_LIBRARY_PATH: "/launcher/lib:/caller/lib", ...(host === undefined ? {} : { PI_HOST_LD_LIBRARY_PATH: host }) }, encoding: "utf8",
		});
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	};
	assert.equal(child("/caller/lib"), "/caller/lib|");
	assert.equal(child(""), "|");
	assert.equal(child(undefined), "/launcher/lib:/caller/lib|", "other launchers keep their environment");
});

test("restoring twice, as /reload does, keeps the caller's value", () => {
	const env: NodeJS.ProcessEnv = { LD_LIBRARY_PATH: "/launcher/lib", PI_HOST_LD_LIBRARY_PATH: "/caller/lib" };
	restoreHostLibraryPath(env);
	restoreHostLibraryPath(env);
	assert.deepEqual(env, { LD_LIBRARY_PATH: "/caller/lib" });
});
