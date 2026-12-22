import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { TaskStore } from "./store.ts";

export const TASK_TOOL_NAMES = ["TaskCreate", "TaskGet", "TaskList", "TaskUpdate"] as const;

function result<T extends object>(details: T) {
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}

/** Bind the same task list to root and child tool runtimes. A getter supports session rebinding. */
export function registerTaskTools(pi: ExtensionAPI, input: {
	store: () => TaskStore;
	caller: { agentId?: string };
	tools?: ("TaskCreate" | "TaskGet" | "TaskList" | "TaskUpdate")[];
}): void {
	const current = input.store;
	const allowed = new Set<string>(input.tools ?? TASK_TOOL_NAMES);
	const register: ExtensionAPI["registerTool"] = tool => {
		if (allowed.has(tool.name)) pi.registerTool(tool);
	};
	register(defineTool({
		name: "TaskCreate",
		label: "Create Task",
		description: "Create a pending, unassigned shared task. A hook may veto creation.",
		parameters: Type.Object({
			subject: Type.String({ description: "Short title." }),
			description: Type.String({ description: "Work and expected outcome." }),
			activeForm: Type.Optional(Type.String({ description: "Present-tense progress label." })),
			metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
		}),
		execute: async (_toolCallId, params) => {
			const created = await current().create(params);
			if (created.error !== undefined) throw new Error(created.error);
			if (!created.task) throw new Error("Task was removed before creation completed.");
			return result({ task: created.task });
		},
	}));
	register(defineTool({
		name: "TaskGet",
		label: "Get Task",
		description: "Get full shared task details by task ID, not agent ID. Returns task: null if missing.",
		parameters: Type.Object({ taskId: Type.String() }),
		execute: async (_toolCallId, params) => result({ task: await current().get(params.taskId) }),
	}));
	register(defineTool({
		name: "TaskList",
		label: "List Tasks",
		description: "List non-internal shared tasks, not agents, by numeric ID: subject, status, owner and unfinished blockers. Use TaskGet for details.",
		parameters: Type.Object({}),
		execute: async () => result({ tasks: await current().list() }),
	}));
	register(defineTool({
		name: "TaskUpdate",
		label: "Update Task",
		description: "Update a shared task. Add dependencies, ignoring missing dependency IDs. Completion keeps links; a completion hook may veto the entire update. Deletion removes the task and its links.",
		parameters: Type.Object({
			taskId: Type.String(),
			subject: Type.Optional(Type.String()),
			description: Type.Optional(Type.String()),
			activeForm: Type.Optional(Type.String({ description: "Progress label." })),
			status: Type.Optional(Type.Union([
				Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed"), Type.Literal("deleted"),
			])),
			addBlocks: Type.Optional(Type.Array(Type.String(), { description: "IDs this task blocks." })),
			addBlockedBy: Type.Optional(Type.Array(Type.String(), { description: "IDs blocking this task." })),
			owner: Type.Optional(Type.String({ description: "Direct assignment, not a claim." })),
			metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Merge by key; null deletes a key." })),
		}),
		execute: async (_toolCallId, params) => {
			const { taskId, ...patch } = params;
			const updated = await current().update(taskId, patch);
			if (updated.error !== undefined) throw new Error(updated.error);
			return result({ task: updated.task ?? null, updatedFields: updated.updatedFields });
		},
	}));
}
