import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inChildContext } from "../packages/subagent-engine/src/child-context.ts";
import { installSkillPrompt } from "../packages/subagent-engine/src/skill-prompt.ts";
import { installGrokStyle } from "./install.ts";

export { createGrokStyleExtension } from "../src/extension.ts";
export { renderFooter, type FooterInput } from "../src/chrome/footer.ts";
export { renderComposerFrame, composerBorderToken } from "../src/chrome/composer.ts";
export { formatToolCall, formatToolResult } from "../src/tools/diamond.ts";
export { wrapWithDiamondRenderer, BUILTIN_TOOL_NAMES } from "../src/tools/renderer.ts";

export default async function grokStylePi(pi: ExtensionAPI): Promise<void> {
	if (inChildContext()) return;
	await installGrokStyle(pi);
	installSkillPrompt(pi);
}
