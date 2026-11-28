import type { ToolsOptions, ModelRegistry, ExtensionAPI, CustomEditor } from "@earendil-works/pi-coding-agent";
import type { FooterContext } from "../chrome/footer.ts";
import type { Features } from "./features.ts";
import type { OpenTarget } from "../navigation/open-in-vscode.ts";
import type { VSCodeWorkspaceDeps } from "../navigation/vscode-workspace.ts";
import type { OriginalTool, ToolFactoryMap } from "../tools/renderer.ts";
import type { SectionTable } from "../tools/section.ts";

export type SessionUi = {
	theme?: { fg?(token: string, text: string): string };
	setFooter?(factory: unknown): void;
	setStatus?: (id: string, text: string | undefined) => void;
	notify?(message: string, kind?: "info" | "warning" | "error"): void;
	setEditorComponent?(factory: unknown): void;
	getEditorText?(): string;
	pasteToEditor?(text: string): void;
};

export type SessionContext = FooterContext & {
	cwd: string;
	modelRegistry?: Pick<ModelRegistry, "getApiKeyForProvider">;
	hasUI?: boolean;
	mode?: string;
	isProjectTrusted?: () => boolean;
	ui: SessionUi;
};

export type ExtensionApiLike = {
	on: ExtensionAPI["on"];
	registerTool: ExtensionAPI["registerTool"];
	registerCommand?: ExtensionAPI["registerCommand"];
	registerShortcut?: ExtensionAPI["registerShortcut"];
	registerMarkdownTransformer?: ExtensionAPI["registerMarkdownTransformer"];
	getThinkingLevel?: () => string;
};

export type CustomEditorCtor = typeof CustomEditor;

export type GrokStyleRuntime = {
	styleTool<T extends OriginalTool>(tool: T): T;
};

export type GrokStyleDeps = {
	CustomEditor: CustomEditorCtor;
	tools: ToolFactoryMap;
	sections?: SectionTable;
	getToolOptions?: (ctx: SessionContext) => ToolsOptions;
	wrapTool?: (tool: OriginalTool) => OriginalTool;
	features?: Partial<Features>;
	openVSCode?: (target: OpenTarget) => Promise<void>;
	refreshCompileCommands?: VSCodeWorkspaceDeps["refresh"];
	hyperlinks?: () => boolean;
};
