import type { CustomEditor, ThemeColor } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { applyComposerBorderColor, frameEditorLines } from "../chrome/composer.ts";
import { CODEX_MODE } from "./codex-mode.ts";
import { CODEX_ACCOUNT_PROVIDERS, memoryFooterStatus, modelDisplayName, renderFooter, usageSource } from "../chrome/footer.ts";
import { startGrokFooterPolling } from "./grok-usage.ts";
import { startAccountPolling } from "./account.ts";
import { codexWeeklyRemaining, startCodexUsagePolling, type QuotaWindow } from "./subscription.ts";
import {
	applyGrokTerminalChrome,
	resetGrokTerminalChrome,
	tuiWrite,
	suspendTerminalChrome,
} from "../chrome/terminal-chrome.ts";
import type { Features } from "./features.ts";
import type { CustomEditorCtor, ExtensionApiLike, SessionContext, SessionUi } from "./types.ts";

type SessionChromeDeps = {
	CustomEditor: CustomEditorCtor;
	features: Pick<Features, "footer" | "composer" | "terminalColors" | "toolStyling">;
	warningEvents?: {
		on(event: "warning", listener: (warning: Error) => void): unknown;
		off(event: "warning", listener: (warning: Error) => void): unknown;
	};
};

/** Owns footer polling, the framed editor, and their shared terminal colors. */
export function createSessionChrome(pi: ExtensionApiLike, deps: SessionChromeDeps) {
	const { features } = deps;
	let suspendChrome: ReturnType<typeof suspendTerminalChrome> | undefined;
	let restoreTerminal: (() => void) | undefined;
	let account: string | undefined;
	let accountPolling: ReturnType<typeof startAccountPolling> | undefined;
	function refreshAccountSource(ctx: SessionContext) {
		accountPolling?.dispose(); accountPolling = undefined;
		account = undefined;
		const provider = ctx.model?.provider;
		const registry = ctx.modelRegistry;
		if (!features.footer || !registry || provider !== "xai" || (ctx.mode && ctx.mode !== "tui")) return;
		accountPolling = startAccountPolling(provider, () => registry.getApiKeyForProvider(provider), (next) => {
			account = next;
			requestRender?.();
		});
	}
	const codexQuotas = new Map<string, { windows: QuotaWindow[]; account?: string; loginRequired?: boolean }>();
	let quotaPolling: ReturnType<typeof startCodexUsagePolling>[] = [];
	function stopQuotaPolling() {
		for (const poll of quotaPolling) poll.dispose();
		quotaPolling = [];
		codexQuotas.clear();
	}
	function codexFooterAccounts(provider: string | undefined) {
		if (usageSource(provider) !== "codex") return undefined;
		return CODEX_ACCOUNT_PROVIDERS.flatMap((id, index) => {
			const quota = codexQuotas.get(id);
			if (index > 0 && !quota?.account && !quota?.windows.length && provider === CODEX_ACCOUNT_PROVIDERS[0]) return [];
			return [{ label: quota?.account, number: index + 1,
				remaining: codexWeeklyRemaining(quota?.windows ?? []), loginRequired: quota?.loginRequired }];
		});
	}
	let grokWeekly = "Weekly ?% left";
	let grokPolling: ReturnType<typeof startGrokFooterPolling> | undefined;
	function refreshGrokSource(ctx: SessionContext) {
		grokPolling?.dispose(); grokPolling = undefined;
		grokWeekly = "Weekly ?% left";
		if (!features.footer || ctx.model?.provider !== "xai" || (ctx.mode && ctx.mode !== "tui")) return;
		grokPolling = startGrokFooterPolling(
			() => ctx.cwd,
			() => ctx.modelRegistry ? ctx.modelRegistry.getApiKeyForProvider("xai") : Promise.resolve(undefined),
			(stats) => { grokWeekly = stats.weekly; requestRender?.(); },
		);
	}
	function refreshQuotaSource(ctx: SessionContext) {
		stopQuotaPolling();
		if (!features.footer || usageSource(ctx.model?.provider) !== "codex" || !ctx.modelRegistry || (ctx.mode && ctx.mode !== "tui")) return;
		const registry = ctx.modelRegistry;
		// Pi's response event doesn't identify the request's account. A quota
		// and its label must both come from the same account-scoped poll.
		quotaPolling = CODEX_ACCOUNT_PROVIDERS.map((id) => startCodexUsagePolling(() => registry.getApiKeyForProvider(id), (windows, error, account) => {
			codexQuotas.set(id, { windows: windows ?? [], account, loginRequired: error === "login required" });
			requestRender?.();
		}));
	}
	let requestRender: (() => void) | undefined;
	let requestFullRender: (() => void) | undefined;
	const warningEvents = deps.warningEvents ?? process;
	let warningListener: ((warning: Error) => void) | undefined;
	let warningUi: SessionUi | undefined;
	function trackWarningRepaint(tui: { mode?: string; requestRender?: (force?: boolean) => void }) {
		if (tui.mode !== "fullscreen") return;
		requestFullRender = () => tui.requestRender?.(true);
		if (warningListener) return;
		warningListener = (warning) => {
			if (!requestFullRender) return;
			// Node writes stderr before emitting this event. Its out-of-band write is
			// absent from the fullscreen screen cache, so unchanged rows need repainting.
			// Retain diagnostics through Pi instead of suppressing host warnings.
			try {
				warningUi?.notify?.(stripTerminalSequences(`${warning.name}: ${warning.message}`).slice(0, 500), "warning");
			} catch { /* Notification failures must not turn host warnings into crashes. */ }
			requestFullRender?.();
		};
		warningEvents.on("warning", warningListener);
	}
	let hasActiveSelection: (() => boolean) | undefined;
	pi.on("model_select", (_event, ctx) => {
		refreshQuotaSource(ctx);
		refreshGrokSource(ctx);
		refreshAccountSource(ctx);
		requestRender?.();
	});

	function startSession(ctx: SessionContext) {
		stopQuotaPolling();
		requestFullRender = undefined;
		warningUi = undefined;

		if (!ctx.hasUI && ctx.mode && ctx.mode !== "tui") {
			return;
		}

		warningUi = ctx.ui;

		if (features.footer && typeof ctx.ui.setFooter === "function") {
			ctx.ui.setFooter((tui: { mode?: string; requestRender?: (force?: boolean) => void; hasActiveSelection?: () => boolean }, theme: SessionUi["theme"], footerData?: { getGitBranch?: () => string | null; onBranchChange?: (cb: () => void) => () => void; getExtensionStatuses?: () => ReadonlyMap<string, string> }) => {
				hasActiveSelection = tui.hasActiveSelection?.bind(tui);
				requestRender = () => tui.requestRender?.();
				trackWarningRepaint(tui);
				const write = tuiWrite(tui);
				if (features.terminalColors && write && !restoreTerminal) {
					applyGrokTerminalChrome(write);
					suspendChrome ??= suspendTerminalChrome(write);
					restoreTerminal = () => resetGrokTerminalChrome(write);
					// Default-color changes also affect rows outside our components.
					tui.requestRender?.(true);
				}
				const dispose = footerData?.onBranchChange?.(() => tui.requestRender?.());
				return {
					dispose,
					invalidate() {},
					render(width: number) {
						const branch = footerData?.getGitBranch?.();
						const context = ctx.getContextUsage?.();
						const statuses = footerData?.getExtensionStatuses?.();
						return renderFooter({
							cwd: ctx.cwd,
							model: modelDisplayName(ctx.model),
							tokens: context?.tokens,
							contextWindow: context?.contextWindow ?? ctx.model?.contextWindow,
							thinkingLevel: statuses?.get(CODEX_MODE) ?? pi.getThinkingLevel?.() ?? ctx.thinkingLevel,
							branch: branch === undefined ? ctx.branch : branch,
							provider: ctx.model?.provider,
							fastMode: /^gpt-/i.test(ctx.model?.id ?? "") ? Boolean(statuses?.get("openai-fast")) : undefined,
							memoryStatus: memoryFooterStatus(statuses?.get("codex-memory") ?? statuses?.get("claude-memory")),
							codexAccounts: codexFooterAccounts(ctx.model?.provider),
							account,
							grokWeekly,
						}, { width, paint: theme?.fg ? (token, text) => theme.fg!(token, text) : undefined });
					},
				};
			});
		}

		// Even without visual chrome, styled tool selections need the public
		// editor factory's TUI to detect when a native selection was dismissed.
		if ((features.composer || features.terminalColors || features.toolStyling) && typeof ctx.ui.setEditorComponent === "function") {
			const Editor = deps.CustomEditor;
			class GrokComposer extends Editor {
				private suspendHandler: (() => void) | undefined;
				private clearHandler: (() => void) | undefined;

				override handleInput(data: string) {
					const handler = this.actionHandlers?.get("app.suspend");
					if (handler && handler !== this.suspendHandler && suspendChrome) {
						const chrome = suspendChrome;
						this.suspendHandler = () => chrome.run(handler);
						this.actionHandlers!.set("app.suspend", this.suspendHandler);
					}
					// Like Codex, a cleared draft stays recoverable with Up instead of being discarded.
					const clear = this.actionHandlers?.get("app.clear");
					if (clear && clear !== this.clearHandler) {
						this.clearHandler = () => { this.addToHistory(this.getExpandedText()); clear(); };
						this.actionHandlers!.set("app.clear", this.clearHandler);
					}
					super.handleInput?.(data);
				}

				private bottomBorder = "";
				private framed = false;

				override renderBottomBorder(width: number, hiddenLineCount: number): string {
					this.bottomBorder = super.renderBottomBorder?.(width, hiddenLineCount) ?? this.borderColor!("─".repeat(width));
					return this.bottomBorder;
				}

				override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
					return super.handleMouse?.(this.framed ? { ...event, x: Math.max(0, event.x - 4), width: event.width - 5 } : event);
				}

				override render(width: number): string[] {
					if (!features.composer) { this.framed = false; return super.render(width); }
					const paint = (token: ThemeColor, text: string) =>
						ctx.ui.theme?.fg ? ctx.ui.theme.fg(token, text) : text;
					applyComposerBorderColor(
						(fn) => {
							this.borderColor = fn;
						},
						Boolean(this.focused),
						paint,
					);
					this.framed = width >= 8;
					this.bottomBorder = "";
					const lines = super.render(this.framed ? width - 5 : width);
					if (!this.framed) return lines;
					const bottomIndex = this.bottomBorder ? lines.lastIndexOf(this.bottomBorder) : lines.length - 1;
					return frameEditorLines(lines, bottomIndex, width, paint, Boolean(this.focused));
				}
			}
			ctx.ui.setEditorComponent((...[tui, theme, keybindings]: ConstructorParameters<typeof CustomEditor>) => {
				trackWarningRepaint(tui);
				hasActiveSelection = "hasActiveSelection" in tui && typeof tui.hasActiveSelection === "function"
					? tui.hasActiveSelection.bind(tui) : undefined;
				const write = tuiWrite(tui);
				if (features.terminalColors && write && !restoreTerminal) {
					applyGrokTerminalChrome(write);
					suspendChrome ??= suspendTerminalChrome(write);
					restoreTerminal = () => resetGrokTerminalChrome(write);
					// Default-color changes also affect rows outside our components.
					tui.requestRender?.(true);
				}
				return new GrokComposer(tui, theme, keybindings);
			});
		}
		refreshQuotaSource(ctx);
		refreshGrokSource(ctx);
		refreshAccountSource(ctx);
	}

	function dispose() {
		if (warningListener) warningEvents.off("warning", warningListener);
		warningListener = undefined;
		warningUi = undefined;
		requestFullRender = undefined;
		accountPolling?.dispose(); accountPolling = undefined;
		account = undefined;
		stopQuotaPolling();
		grokPolling?.dispose(); grokPolling = undefined;
		grokWeekly = "Weekly ?% left";
		requestRender = undefined;
		hasActiveSelection = undefined;
		suspendChrome?.dispose(); suspendChrome = undefined;
		restoreTerminal?.();
		restoreTerminal = undefined;
	}

	return { startSession, dispose, hasActiveSelection: () => hasActiveSelection?.() };
}
