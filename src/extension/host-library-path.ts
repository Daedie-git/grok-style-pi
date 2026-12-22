/**
 * The Nix launcher prepends libraries that Pi's native modules load, and passes the caller's own LD_LIBRARY_PATH along.
 * The dynamic loader read the variable when Pi started, so restoring it changes only the commands Pi runs.
 */
export function restoreHostLibraryPath(env: NodeJS.ProcessEnv = process.env): void {
	const host = env.PI_HOST_LD_LIBRARY_PATH;
	if (host === undefined) return;
	delete env.PI_HOST_LD_LIBRARY_PATH;
	if (host) env.LD_LIBRARY_PATH = host;
	else delete env.LD_LIBRARY_PATH;
}
