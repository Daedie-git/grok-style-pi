import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ActivityPanel, ActivityViewer, isActive, plainText, type Activity } from "./ui.ts";
import { extractResultTail, type ToolResult } from "../tools/diamond.ts";
import type { OriginalTool } from "../tools/renderer.ts";

import { SubagentAdapter, type ActivityEngine } from "../subagents/adapter.ts";

/** Preserve distinct diagnostics without repeating output embedded in shell errors. */
export function mergeActivityOutput(output: string, diagnostic: string): string {
	if (!diagnostic || output.includes(diagnostic)) return output.slice(-64000);
	if (!output || diagnostic.includes(output)) return diagnostic.slice(-64000);
	return `${output}\n${diagnostic}`.slice(-64000);
}

export function installActivityPanel(pi: ExtensionAPI) {
	let engine: ActivityEngine | undefined;
	const entries = new Map<string, Activity>();
	const hidden = new Set<string>();
	let adapter: SubagentAdapter | undefined;
	let ctx: ExtensionContext | undefined;
	let redraw: (() => void) | undefined;
	let viewerRedraw: (() => void) | undefined;
	let closeViewer: (() => void) | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let generation = 0;
	let frame: ReturnType<typeof setTimeout> | undefined;
	const list = () => [...entries.values()].sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || b.startedAt - a.startedAt);
	const report = (error: unknown) => ctx?.ui.notify(plainText(error instanceof Error ? error.message : String(error)), "error");
	const safely = (action: () => void | Promise<void>) => { void Promise.resolve().then(action).catch(report); };
	function remove(id: string) {
		hidden.delete(id);
		adapter?.forget(id);
		entries.delete(id);
	}
	function changed(defer = false) {
		if (defer) {
			frame ??= setTimeout(() => { frame = undefined; changed(); }, 16);
			frame.unref?.();
			return;
		}
		if (frame) clearTimeout(frame);
		frame = undefined;
		const finished = list().filter((entry) => !isActive(entry));
		for (const entry of finished.slice(12)) remove(entry.id);
		redraw?.();
		viewerRedraw?.();
		const needsPolling = list().some(isActive);
		if (!timer && needsPolling) {
			timer = setInterval(() => {
				if (list().some(isActive)) changed();
			}, 500);
			timer.unref?.();
		} else if (timer && !needsPolling) {
			clearInterval(timer);
			timer = undefined;
		}
	}
	async function act(entry: Activity) {
		if (!isActive(entry)) { remove(entry.id); changed(); return; }
		if (entry.status === "stopping") return;
		if (!entry.stop) throw new Error("This activity cannot be stopped individually.");
		if (entry.kind !== "command") { await entry.stop(); return; }
		const previous = entry.status;
		entry.status = "stopping";
		changed();
		try { await entry.stop(); }
		catch (error) { if (entry.status === "stopping") entry.status = previous; changed(); throw error; }
	}
	function dismiss(entry: Activity) {
		if (isActive(entry)) hidden.add(entry.id);
		else remove(entry.id);
		changed();
	}
	async function view(entry: Activity) {
		if (!ctx || closeViewer) return;
		const version = generation;
		try {
			await ctx.ui.custom<void>((tui, theme, _keys, done) => {
				closeViewer = () => done();
				viewerRedraw = () => tui.requestRender();
				return new ActivityViewer(entry, theme, () => tui.terminal.rows, viewerRedraw, closeViewer, () => safely(() => act(entry)));
			}, { overlay: true, overlayOptions: { width: "90%", maxHeight: "80%", anchor: "center" } });
		} finally {
			if (version === generation) { closeViewer = undefined; viewerRedraw = undefined; }
		}
	}
	async function choose() {
		if (!ctx) return;
		const current = list();
		if (!current.length) { ctx.ui.notify("No command or subagent activity yet.", "info"); return; }
		const version = generation;
		const labels = current.map((entry, i) => {
			const title = plainText(entry.title).replace(/\s+/g, " ");
			const runtime = entry.model ? ` · ${plainText(entry.model).replace(/\s+/g, " ")}` : "";
			return `${i + 1}. ${title}${runtime} · ${plainText(entry.status).replace(/\s+/g, " ")}`;
		});
		const selected = await ctx.ui.select("Activity", labels);
		if (version !== generation) return;
		const index = selected === undefined ? -1 : labels.indexOf(selected);
		if (index >= 0) await view(current[index]);
	}
	function cleanup() {
		generation++;
		if (frame) clearTimeout(frame);
		frame = undefined;
		closeViewer?.(); closeViewer = undefined; viewerRedraw = undefined;
		if (timer) clearInterval(timer);
		timer = undefined;
		adapter?.dispose(); adapter = undefined;
		entries.clear(); hidden.clear();
		ctx?.ui.setWidget("grok-activity", undefined);
		ctx = undefined; redraw = undefined;
	}
	pi.on("session_start", (_event, context) => {
		cleanup();
		if (context.mode !== "tui" || typeof context.ui.setWidget !== "function") return;
		ctx = context;
		ctx.ui.setWidget("grok-activity", (tui, theme) => {
			redraw = () => tui.requestRender();
			const visibleEntries = () => list().filter((entry) => !hidden.has(entry.id));
			return new ActivityPanel(visibleEntries, theme,
				(entry) => safely(() => view(entry)), (entry) => safely(() => act(entry)), () => safely(choose), dismiss);
		}, { placement: "aboveEditor" });
		connectEngine();
	});
	pi.on("session_shutdown", cleanup);
	// Tool-result handlers can change the error flag after the shell wrapper returns.
	pi.on("tool_execution_end", ({ toolCallId, isError }) => {
		const entry = entries.get(`command:${toolCallId}`);
		if (!entry || (entry.status !== "error" && entry.status !== "completed")) return;
		const status = isError ? "error" : "completed";
		if (status !== entry.status) { entry.status = status; changed(); }
	});
	pi.on("tool_result", (event) => {
		if (event.toolName === "Workflow" || event.toolName === "RunWorkflow") adapter?.workflowReceipt(event.details);
	});
	pi.registerCommand?.("activity", { description: "View or stop active commands and subagents", handler: async () => { await choose(); } });

	function connectEngine() {
		adapter?.dispose(); adapter = undefined;
		if (ctx && engine) adapter = new SubagentAdapter(engine, (entry, newRun, streaming) => {
			if (newRun) hidden.delete(entry.id);
			entries.set(entry.id, entry);
			changed(streaming);
		});
	}
	return {
		list,
		attachEngine(source: ActivityEngine) {
			engine = source;
			for (const entry of list()) if (entry.kind !== "command") { entries.delete(entry.id); hidden.delete(entry.id); }
			connectEngine();
			if (ctx) changed();
		},
		wrapTool<T extends OriginalTool>(tool: T): T {
			if (!["bash", "powershell"].includes(tool.name)) return tool;
			return { ...tool, async execute(id, args, signal, onUpdate, context) {
				if (!ctx) return tool.execute(id, args, signal, onUpdate, context);
				const controller = new AbortController();
				const entry: Activity = {
					id: `command:${id}`, kind: "command", title: String((args as Record<string, unknown> | undefined)?.command ?? tool.name),
					status: "running", startedAt: Date.now(), output: "", stop: () => controller.abort(),
				};
				entries.set(entry.id, entry); changed();
				const version = generation;
				try {
					const result = await tool.execute(id, args, signal ? AbortSignal.any([signal, controller.signal]) : controller.signal, (partial) => {
						entry.output = extractResultTail(partial);
						if (version === generation) changed(true);
						onUpdate?.(partial);
					}, context);
					entry.output = extractResultTail(result as ToolResult);
					entry.status = controller.signal.aborted || signal?.aborted ? "stopped" : (result as ToolResult).isError ? "error" : "completed";
					return result;
				} catch (error) {
					entry.status = controller.signal.aborted || signal?.aborted ? "stopped" : "error";
					entry.output = mergeActivityOutput(entry.output, error instanceof Error ? error.message : String(error));
					throw error;
				} finally {
					entry.endedAt = Date.now();
					if (version === generation) changed();
				}
			} };
		},
	};
}
