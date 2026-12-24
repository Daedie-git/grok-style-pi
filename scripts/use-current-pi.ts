// Preload: every Pi import resolves to the Pi that GROK_CURRENT_PI names instead of the development dependency.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const entry = process.env.GROK_CURRENT_PI;
if (!entry) throw new Error("Set GROK_CURRENT_PI to the current Pi package's public dist/index.js.");
const current = pathToFileURL(entry).href;
registerHooks({
	resolve(specifier, context, next) {
		if (specifier === "@earendil-works/pi-coding-agent") return next(current, context);
		return next(specifier, specifier.startsWith("@earendil-works/") ? { ...context, parentURL: current } : context);
	},
});
