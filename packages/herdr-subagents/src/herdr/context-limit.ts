import { SettingsManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Lets Pi summarise the conversation of CTX's session at LIMIT tokens; returns the undo.
 *
 * Pi has no setting for one session, so this patches a public method, getCompactionSettings, on that session's own
 * settings; agents started in the same process have their own. `npm run test:current-pi` fails when Pi stops calling it.
 */
export function limitContext(ctx: ExtensionContext, limit: number): () => void {
	const settings = sessionSettings(ctx);
	if (!settings) {
		ctx.ui.notify(`This Pi does not let its context limit be set, so this agent keeps your own instead of ${limit} tokens.`, "warning");
		return () => undefined;
	}
	const original = settings.getCompactionSettings;
	settings.getCompactionSettings = (model) => {
		const own = original.call(settings, model);
		// The window Pi measures against: a virtual model's own can differ from that of the model it routes to.
		const window = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow;
		return window ? { ...own, reserveTokens: Math.max(own.reserveTokens, window - limit) } : own;
	};
	return () => { settings.getCompactionSettings = original; };
}

/** The settings object behind CTX, which Pi does not hand out: the one that answers a question put to CTX. */
function sessionSettings(ctx: ExtensionContext): SettingsManager | undefined {
	const original = SettingsManager.prototype.isProjectTrusted;
	let answered: SettingsManager | undefined;
	SettingsManager.prototype.isProjectTrusted = function () {
		answered = this;
		return original.call(this);
	};
	try { ctx.isProjectTrusted(); } finally { SettingsManager.prototype.isProjectTrusted = original; }
	return answered;
}
