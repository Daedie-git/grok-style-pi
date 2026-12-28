import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export function legacyScratchDir(): string {
	return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "pi-tmp");
}

/** Home Manager's shared setting, also visible to desktop helpers without the shell environment. */
export function configuredScratchDir(): string | undefined {
	if (process.platform === "win32") return undefined;
	const file = join(homedir(), ".config", "agent-tmpdir");
	let line: string;
	try { line = readFileSync(file, "utf8").replace(/\r?\n$/, ""); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	if (!isAbsolute(line) || /[\0\r\n]/.test(line) || /^\/tmp(\/|$)/.test(resolve(line))) {
		throw new Error(`${file}: expected one absolute directory outside /tmp`);
	}
	return resolve(line);
}
