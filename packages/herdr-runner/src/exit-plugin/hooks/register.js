// Run Bash exactly once. Failure of the optional classifier must never retry the command.
export const register = on => {
	on("tool.call", { tool: "Bash" }, async ($, e, next) => {
		const ran = await next(e);
		const failed = ran.isError && ran.text?.match(/^Exit code (\d+)(?:\n|$)/);
		if (!failed) return ran;
		const output = ran.text.slice(failed[0].length);
		const stdin = JSON.stringify({ command: e.command, code: Number(failed[1]), output });
		try {
			const exe = await $.env.get("FURYBOT_EXE") || "furybot";
			const answer = await $.process.run([exe, "exit"], { stdin, timeoutMs: 1000 });
			const says = answer.stdout.trim();
			if (answer.exitCode !== 0 || !says) return ran;
			const stdout = `${output ? `${output}\n` : ""}[Exit code ${failed[1]}: ${says}]`;
			return { result: { stdout, stderr: "", interrupted: false, returnCodeInterpretation: says }, context: ran.context };
		} catch { return ran; }
	});
};
