// Agent-type listing as history (plan §16.7, §17.15): the offered types reach the model as persistent `agent-listing`
// entries carrying add/remove deltas against the last *committed* listing. Until Pi persists a pending listing, every request
// sees it through `context_with_system` so editing history never consolidates Pi's tool patches into the head.
import type { ContextWithSystemEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { listingText, type PolicyInput } from "./policy/text.ts";

export const LISTING_TYPE = "agent-listing";

type Offered = PolicyInput["offered"][number];

interface ListingDetails {
	listingId: string;
	offered: Offered[];
}

interface Pending {
	id: string;
	text: string;
	offered: Offered[];
	submitted: boolean;
}

/** The offered set recorded by the newest persisted listing in the current branch. */
export function committedListing(entries: readonly { type: string; customType?: string; details?: unknown }[]): { offered: Offered[]; ids: Set<string> } {
	let offered: Offered[] = [];
	const ids = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== LISTING_TYPE) continue;
		const details = entry.details as Partial<ListingDetails> | undefined;
		if (!details?.listingId || !Array.isArray(details.offered)) continue;
		ids.add(details.listingId);
		offered = details.offered;
	}
	return { offered, ids };
}

function signature(agent: Offered): string {
	return JSON.stringify([agent.agentType, agent.description, agent.tools ?? null]);
}

export function listingDelta(previous: Offered[], current: Offered[]): { added: Offered[]; removed: string[] } {
	const before = new Map(previous.map((agent) => [agent.agentType, signature(agent)]));
	const after = new Set(current.map((agent) => agent.agentType));
	return {
		added: current.filter((agent) => before.get(agent.agentType) !== signature(agent)),
		removed: previous.map((agent) => agent.agentType).filter((type) => !after.has(type)),
	};
}

/**
 * Keep the model's view of available agent types current. `offered` is evaluated per request, so model, tool, trust and
 * definition changes all surface (including removals) on the next request, notification-started runs included.
 */
export function installListingBridge(pi: ExtensionAPI, offered: (ctx: ExtensionContext) => Promise<Offered[] | undefined> | Offered[] | undefined): void {
	let pending: Pending | undefined;
	let counter = 0;
	// Native compaction serializes the persisted branch separately, without running Pi's context hooks.
	pi.events.on("codex-compaction:context", (query) => {
		if (query && typeof query === "object" && "accept" in query && typeof query.accept === "function") {
			query.accept((messages: Messages) => placeListings(messages, undefined) ?? messages);
		}
	});
	const entry = ({ id, text, offered }: Pending) =>
		({ customType: LISTING_TYPE, content: text, display: false, details: { listingId: id, offered } satisfies ListingDetails });
	const refresh = async (ctx: ExtensionContext): Promise<void> => {
		const committed = committedListing(ctx.sessionManager.getBranch() as never);
		// Only a listing on its way into history may serve as the baseline: an unsubmitted one can still be lost.
		if (pending && (!pending.submitted || committed.ids.has(pending.id))) pending = undefined;
		const types = await offered(ctx);
		// No Agent: skip the initial ad, but still retract previously offered types on this branch.
		if (!types && !pending && committed.ids.size === 0) return;
		const current = types ?? [];
		const base = pending?.offered ?? committed.offered;
		const delta = listingDelta(base, current);
		if (delta.added.length > 0 || delta.removed.length > 0 || (committed.ids.size === 0 && !pending)) {
			const initial = committed.ids.size === 0 && !pending;
			const id = `listing-${Date.now().toString(36)}-${(counter++).toString(36)}`;
			const text = listingText(initial ? current : delta.added, initial ? [] : delta.removed, initial);
			pending = { id, text, offered: current, submitted: false };
		}
	};
	// Commit with the prompt, not behind the reply: `pi -p` prints the reply, and reports its failure, only when it is the
	// session's last message.
	pi.on("before_agent_start", async (_event, ctx) => {
		await refresh(ctx);
		return pending && !pending.submitted ? { message: entry(pending) } : undefined;
	});
	pi.on("context_with_system", async (event, ctx) => {
		await refresh(ctx);
		// The offer changed after the run started, or the run started without a prompt. In print mode the projection has to do.
		if (pending && !pending.submitted && ctx.mode !== "print") {
			pending.submitted = true;
			// Appended now when idle, or at the end of the current turn while streaming; never starts a turn by itself.
			pi.sendMessage(entry(pending), { triggerTurn: false });
		}
		const projected = pending ? { role: "custom" as const, customType: LISTING_TYPE, content: pending.text, display: false, details: { listingId: pending.id }, timestamp: Date.now() } : undefined;
		const placed = placeListings(event.messages, projected);
		return placed ? { messages: placed } : undefined;
	});
}

type Messages = ContextWithSystemEvent["messages"];
const projectedListing = Symbol("projectedListing");
// When native compaction runs first, its single UUID placeholder stands for the entire prior conversation.
const checkpoint = /^OpenAI Codex native compaction history \([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\)\.$/;

/**
 * Pi commits a listing after the reply or tool results. Replay each one before the input group it followed, just
 * as when it was pending. A later prompt must not change the order the model saw on an earlier request.
 */
function placeListings(messages: Messages, pending: Messages[number] | undefined): Messages | undefined {
	const placed: Messages = [];
	let start = -1;
	let inInput = false;
	let changed = !!pending;
	for (const message of pending ? [...messages, pending] : messages) {
		const listing = message.role === "custom" && message.customType === LISTING_TYPE;
		if (message.role === "user" && Array.isArray(message.content) && message.content.length === 1 &&
			message.content[0].type === "text" && checkpoint.test(message.content[0].text)) {
			placed.push(message);
			start = placed.length;
			inInput = false;
			continue;
		}
		const input = message.role === "user" || (message.role === "custom" && !listing);
		if (input && !inInput) start = placed.length;
		inInput = input;
		// Between two turns a committed listing for the first and a projected listing for the second look alike.
		// Keep the marker non-enumerable: checkpoint matching compares messages to persisted entries by value.
		if (listing && start >= 0 && !(projectedListing in message)) {
			const copy = Object.defineProperty({ ...message }, projectedListing, { value: true });
			placed.splice(start++, 0, copy);
			changed = true;
		} else placed.push(message);
	}
	return changed ? placed : undefined;
}
