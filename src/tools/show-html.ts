import { Type } from "typebox";
import { checkedMediaPath, isHtmlPath, openMedia } from "../navigation/open-media.ts";
import { absPath, type OpenTarget } from "../navigation/open-in-vscode.ts";
import { createMediaRow } from "./show-image.ts";

export function createShowHtmlTool(cwd: string, hooks: { onModifierOpen?: (target: OpenTarget) => void; openMedia?: (target: OpenTarget) => Promise<void> } = {}) {
	return {
		...createMediaRow(cwd, hooks, "html"),
		name: "show_html",
		label: "Show HTML",
		description: "Open a trusted local HTML file in the user's default browser. Scripts run in the user's browser and may load network resources.",
		promptSnippet: "Open a local HTML page in the user's default browser",
		promptGuidelines: ["Use show_html to present trusted interactive HTML reports, visualizations, mockups and dashboards. Include the path as a standalone inline-code reference in your reply so the user can reopen it."],
		parameters: Type.Object({ path: Type.String({ description: "Path to an existing local .html or .htm file." }) }),
		async execute(_id: string, args: { path: string }, signal: AbortSignal | undefined, _update: unknown, ctx: { cwd: string }) {
			const path = absPath(args.path, ctx.cwd);
			if (!isHtmlPath(path)) throw new Error("show_html supports HTML and HTM files.");
			const target = { path, cwd: ctx.cwd, line: 1, signal };
			if (hooks.openMedia) await checkedMediaPath(target);
			await (hooks.openMedia ?? openMedia)(target);
			return { content: [{ type: "text" as const, text: `Requested browser launch (page visibility not verified): ${path}` }], details: { path } };
		},
	};
}
