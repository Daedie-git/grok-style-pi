import { stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSessionLinks } from "../navigation/session-links.ts";
import { isHtmlPath, isMediaPath, openMedia } from "../navigation/open-media.ts";
import { createOpenHistory, absPath, type OpenTarget } from "../navigation/open-in-vscode.ts";
import { createVSCodeWorkspaceOpener, type VSCodeOpenContext } from "../navigation/vscode-workspace.ts";
import type { ExtensionApiLike, GrokStyleDeps } from "./types.ts";

type FileNavigationDeps = Pick<GrokStyleDeps, "openVSCode" | "refreshCompileCommands" | "hyperlinks"> & {
	communication: boolean;
};

/** Owns file-opening commands, links, history, and their session lifetime. */
export function createFileNavigation(pi: ExtensionApiLike, deps: FileNavigationDeps) {
	const { rememberOpen, lastOpen, recentOpens, clear } = createOpenHistory();
	const vscode = createVSCodeWorkspaceOpener({ open: deps.openVSCode, refresh: deps.refreshCompileCommands });
	let openContext: VSCodeOpenContext | undefined;
	let sessionGeneration = 0;
	const links = createSessionLinks(pi, {
		enabled: deps.communication, hyperlinks: deps.hyperlinks, open: openLinkedTarget,
		fallbackUrl: reference => isHtmlPath(reference.path) ? pathToFileURL(reference.path).href : undefined,
	});
	async function openLinkedTarget(target: OpenTarget): Promise<boolean> {
		if (!isMediaPath(target.path)) return openTarget(target);
		const generation = sessionGeneration;
		try {
			if (isHtmlPath(target.path)) {
				const info = await stat(absPath(target.path, target.cwd));
				if (generation !== sessionGeneration) return false;
				if (info.isDirectory()) return openTarget(target);
			}
			await openMedia(target);
			return generation === sessionGeneration;
		} catch (error) {
			if (generation === sessionGeneration) openContext?.ui.notify?.(`Failed to open media: ${error instanceof Error ? error.message : String(error)}`, "error");
			return false;
		}
	}
	async function openTarget(target: OpenTarget, ctx = openContext): Promise<boolean> {
		const generation = sessionGeneration;
		const notify = ctx?.ui.notify?.bind(ctx.ui);
		try { return await vscode.open(target, ctx); }
		catch (error) {
			if (generation === sessionGeneration) notify?.(`Failed to open VS Code: ${error instanceof Error ? error.message : String(error)}`, "error");
			return false;
		}
	}
	pi.on("tool_result", (event, ctx) => {
		if (event.isError || (event.toolName !== "edit" && event.toolName !== "write")) return;
		const path = typeof event.input.path === "string" ? event.input.path : undefined;
		if (!path) return;
		const details = event.details as { firstChangedLine?: unknown } | undefined;
		const line = event.toolName === "edit" && typeof details?.firstChangedLine === "number" ? details.firstChangedLine : 1;
		rememberOpen({ path: absPath(path, ctx.cwd), line, cwd: ctx.cwd });
	});
	async function openLast(ctx: VSCodeOpenContext) {
		const target = lastOpen();
		if (!target) {
			ctx.ui.notify?.("No edited files in this session yet", "warning");
			return;
		}
		if (await openTarget(target, ctx)) ctx.ui.notify?.(`VS Code ${target.path}:${target.line}`, "info");
	}
	pi.registerShortcut?.("ctrl+alt+o", {
		description: "Open last edited file in VS Code at the change line",
		handler: async (ctx) => { await openLast(ctx); },
	});
	pi.registerCommand?.("open", {
		description: "Open last edited file in VS Code (usage: /open [pick])",
		handler: async (args, ctx) => {
			if (args.trim() === "pick") {
				const generation = sessionGeneration;
				const recents = recentOpens();
				if (recents.length === 0) {
					ctx.ui.notify("No edited files in this session yet", "warning");
					return;
				}
				const labels = recents.map((target) => `${target.path}:${target.line}`);
				const selected = await ctx.ui.select("Open in VS Code", labels);
				if (!selected || generation !== sessionGeneration) return;
				const target = recents[labels.indexOf(selected)];
				if (target && await openTarget(target, ctx)) ctx.ui.notify(`VS Code ${target.path}:${target.line}`, "info");
				return;
			}
			await openLast(ctx);
		},
	});

	function startSession(ctx: ExtensionContext) {
		vscode.reset();
		openContext = ctx;
		clear();
		sessionGeneration++;
		links.startSession(ctx);
	}

	function dispose() {
		links.dispose();
		vscode.reset();
		openContext = undefined;
		clear();
		sessionGeneration++;
	}

	function openSourceTarget(target: OpenTarget) {
		return isHtmlPath(target.path) ? openLinkedTarget(target) : openTarget(target);
	}
	return { openSourceTarget, openLinkedTarget, startSession, dispose };
}
