import { expect, test } from "claude-code/testing";

test("only a classifier answer changes the Bash result", async ($, on) => {
	let calls = 0;
	on("tool.call", () => { calls++; return { result: "Exit code 7\nkept", isError: true, text: "Exit code 7\nkept" }; });
	on("env.get", () => ({ value: "/bin/classifier" }));
	on("process.run", (_, e) => {
		expect(e.argv).toEqual(["/bin/classifier", "exit"]);
		return { value: { exitCode: 0, stdout: calls === 1 ? "answer\n" : "", stderr: "" } };
	});
	const ok = await $.tool.call({ tool: "Bash", command: "example" });
	expect(ok.result.stdout).toMatch(/kept\n.*7.*answer/);
	const error = await $.tool.call({ tool: "Bash", command: "other" });
	expect(error.isError).toBe(true);
	expect(error.text).toBe("Exit code 7\nkept");
	expect(calls).toBe(2);
});
