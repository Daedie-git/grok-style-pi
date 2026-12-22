/** Claude models subagents may run unless the host configures `claudeModels`; the first is Claude Code's default. */
export const DEFAULT_CLAUDE_MODELS = ["claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-5"];
const FAMILIES = ["opus", "sonnet", "haiku", "fable"];

export const isClaude = (name: string) => /claude|opus|sonnet|haiku|fable|^anthropic\//i.test(name);
/** The native id Claude Code takes: Pi's `anthropic/` provider prefix removed, lowercased. */
export const bare = (name: string) => name.replace(/^anthropic\//i, "").toLowerCase();
/** `Claude Opus 5.5`, `opus-5.5` and `claude-opus-5-5` all compare as `opus-5-5`. */
const loose = (name: string) => bare(name).replace(/[\s._]+/g, "-").replace(/^claude-/, "");

/**
 * A Claude request normalized to an allowed model id (`opus` names the first allowed Opus; `opus-5.5` or `Claude Opus 5.5`
 * name `claude-opus-5-5`), or an error; other models pass through. `claudeCode`: every name is a Claude model, so Claude
 * Code's own aliases such as `default` are refused, and the result drops Pi's `anthropic/` prefix.
 */
export function allowedModel(requested: string | undefined, models: string[], claudeCode = false): { model?: string; error?: string } {
	const name = requested?.trim();
	if (!name || name.toLowerCase() === "inherit" || (!claudeCode && !isClaude(name))) return { model: requested };
	const id = loose(name);
	// A bare family keyword (`opus`) names the first listed of its family; otherwise an exact id wins, then a spelled family
	// (`Claude Opus`), then a loose spelling that names exactly one allowed id.
	const family = (key: string) => models.find((item) => bare(item).includes(key));
	let model = FAMILIES.includes(bare(name)) ? family(bare(name)) : models.find((item) => bare(item) === bare(name));
	if (!model && FAMILIES.includes(id)) model = family(id);
	else if (!model) {
		const spelled = [...new Map(models.filter((item) => loose(item) === id).map((item) => [bare(item), item])).values()];
		if (spelled.length > 1) return { error: `Model ${name} is ambiguous; name one of ${spelled.map(bare).join(" or ")}.` };
		model = spelled[0];
	}
	// Claude Code takes native ids; only Pi keeps its provider prefix.
	if (!model) return { error: notAllowed(name, models) };
	if (!bare(model)) return { error: `claudeModels entry ${model} names no model.` };
	return { model: !claudeCode && name.toLowerCase().startsWith("anthropic/") ? `anthropic/${bare(model)}` : bare(model) };
}

export const allowedListing = (id: string, models: string[]) => !isClaude(id) || models.some((item) => bare(item) === bare(id));
export const notAllowed = (name: string, models: string[]) => `Model ${name} is not allowed; Claude subagents run ${models.join(" or ") || "no Claude model"}.`;
export const allowedModelsHint = (models: string[]) => models.length
	? `Claude models: ${models.join(", ")}${families(models)}.`
	: "No Claude model is allowed.";
const families = (models: string[]) => {
	const named = FAMILIES.filter((family) => models.some((item) => bare(item).includes(family)));
	return named.length ? ` (or ${named.join(", ")} for the first listed of that family)` : "";
};
