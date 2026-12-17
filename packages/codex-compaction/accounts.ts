import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isOpenAICodexModel } from "./native-compaction.ts";

export function isCodexSelection(model: ExtensionContext["model"]): boolean {
	return isOpenAICodexModel(model) || (model?.provider === "codex-auto" && model.api === "pi-virtual");
}

/** Resolve credentials and checkpoint keys against the physical provider, never the virtual selection. */
export function resolveCodexModel(
	pi: Pick<ExtensionAPI, "events">,
	ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager">,
	operation: "compact" | "replay",
): Model<"openai-codex-responses"> {
	const { model, modelRegistry, sessionManager } = ctx;
	if (isOpenAICodexModel(model)) return model;
	if (!model || !isCodexSelection(model)) throw new Error("Expected a Codex model.");

	// The account extension supplies the resolver synchronously on Pi's event bus.
	const request: {
		model: Model<Api>;
		resolve?: (context: Pick<ExtensionContext, "modelRegistry" | "sessionManager">, operation: "compact" | "replay") => Model<Api> | undefined;
	} = { model };
	pi.events.emit("codex-accounts:branch-compaction", request);
	if (!request.resolve) throw new Error("Update codex-accounts.ts and reload Pi before using native compaction with codex-auto.");
	const target = request.resolve({ modelRegistry, sessionManager }, operation);
	if (!isOpenAICodexModel(target) || target.id !== model.id) {
		throw new Error("Cannot verify the physical Codex account for this request.");
	}
	return target;
}
