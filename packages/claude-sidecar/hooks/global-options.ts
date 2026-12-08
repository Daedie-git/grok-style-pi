export const ROLES = ["reviewer", "adversarial-reviewer", "implementer", "researcher", "explorer"] as const;

const GLOBAL_OPTIONS = {
	"--slot": "slot",
	"--role": "role",
	"--agent": "agent",
	"--machine": "machine",
	"--remote-cwd": "remoteCwd",
	"--profile-file": "profileFile",
	"--model": "model",
	"--thinking": "thinking",
} as const;

// Both the band and the launcher validate the same leading options before looking at command arguments.
export function readGlobalOption(word: string, value: string | undefined) {
	if (word === "--fresh") return { deny: '--fresh belongs to stop: use a new slot for a fresh conversation, or run "--slot N stop --fresh" first' };
	if (word === "--force") return { deny: '--force belongs to stop: use "--slot N stop --force" to stop a running request' };
	if (!Object.hasOwn(GLOBAL_OPTIONS, word)) return { deny: `${word} is not supported` };
	if (value === undefined) return { deny: `${word} needs a value` };
	const key = GLOBAL_OPTIONS[word as keyof typeof GLOBAL_OPTIONS];
	switch (key) {
		case "slot":
			if (!/^\d+$/.test(value)) return { deny: "--slot takes a number" };
			break;
		case "role":
			if (!(ROLES as readonly string[]).includes(value)) return { deny: `--role must be one of ${ROLES.join(", ")}` };
			return { key, value: value as typeof ROLES[number] } as const;
		case "agent":
			if (value !== "pi" && value !== "claude") return { deny: "--agent must be pi or claude" };
			return { key, value } as const;
	}
	return { key, value } as const;
}
