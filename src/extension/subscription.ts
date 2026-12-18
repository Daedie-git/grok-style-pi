import { createHash } from "node:crypto";
import { accountFromToken } from "./account.ts";

export type QuotaWindow = { label: string; usedPercent: number; resetsAt?: number };

export function codexWeeklyRemaining(windows: QuotaWindow[], now = Date.now()): number | undefined {
	const weekly = windows.find((window) => window.label === "7d");
	if (!weekly || (weekly.resetsAt !== undefined && weekly.resetsAt * 1000 <= now)) return undefined;
	return Math.round(Math.max(0, Math.min(100, 100 - weekly.usedPercent)));
}

const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;

/** Read the usage response used by Codex's own account-limit client. */
export function parseCodexUsage(value: unknown): QuotaWindow[] {
	const limits = object(object(value)?.rate_limit);
	const windows: QuotaWindow[] = [];
	for (const key of ["primary_window", "secondary_window"]) {
		const window = object(limits?.[key]);
		if (!window || typeof window.used_percent !== "number" || !Number.isFinite(window.used_percent) || window.used_percent < 0) continue;
		const seconds = window.limit_window_seconds;
		if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) continue;
		const label = seconds % 86400 === 0 ? `${seconds / 86400}d` : seconds % 3600 === 0 ? `${seconds / 3600}h` : `${seconds / 60}m`;
		windows.push({ label, usedPercent: window.used_percent,
			...(typeof window.reset_at === "number" && Number.isFinite(window.reset_at) ? { resetsAt: window.reset_at } : {}),
		});
	}
	return windows;
}

async function requestCodexUsage(token: string, signal: AbortSignal, request: typeof fetch): Promise<unknown> {
	let accountId: unknown;
	try {
		const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
		accountId = object(object(payload)?.["https://api.openai.com/auth"])?.chatgpt_account_id;
	} catch { /* Not a ChatGPT OAuth token. */ }
	if (typeof accountId !== "string" || !accountId) throw new Error("login required");
	const response = await request("https://chatgpt.com/backend-api/wham/usage", {
		headers: { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": accountId, Accept: "application/json" },
		signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), redirect: "error",
	});
	if (!response.ok) throw new Error(response.status === 401 ? "login required" : "unavailable");
	return response.json();
}

export async function fetchCodexUsage(token: string, signal: AbortSignal, request: typeof fetch = fetch): Promise<QuotaWindow[]> {
	return parseCodexUsage(await requestCodexUsage(token, signal, request));
}

/** Unlike the display, background generation needs a fresh, complete allowance for this account. */
export async function fetchMemoryQuota(token: string, signal: AbortSignal, request: typeof fetch = fetch): Promise<QuotaWindow[]> {
	const response = await requestCodexUsage(token, signal, request);
	const limits = object(object(response)?.rate_limit);
	if (!limits || object(response)?.rate_limit_reached_type != null || limits.allowed !== true || limits.limit_reached !== false || !limits.primary_window) {
		throw new Error("Codex allowance unavailable or exhausted");
	}
	return completeWindows(response, limits);
}

function completeWindows(response: unknown, limits: Record<string, unknown>): QuotaWindow[] {
	const windows = parseCodexUsage(response);
	if (windows.length !== (limits.secondary_window == null ? 1 : 2) || windows.some(w => !w.resetsAt || w.resetsAt * 1000 <= Date.now())) {
		throw new Error("Incomplete or expired Codex quota");
	}
	return windows;
}

/** Only a fresh, full window proves exhaustion. A throttle or failed lookup does not. */
export async function checkCodexAllowance(token: string, signal: AbortSignal, request: typeof fetch = fetch): Promise<{ kind: "subscription" | "credits" | "empty"; validUntil: number }> {
	const response = object(await requestCodexUsage(token, signal, request));
	const limits = object(response?.rate_limit);
	if (!limits?.primary_window) throw new Error("Missing Codex quota");
	const windows = completeWindows(response, limits);
	const validUntil = Math.min(...windows.map(window => window.resetsAt! * 1000));
	if (windows.some(window => window.usedPercent >= 100)) {
		return { kind: object(response?.credits)?.has_credits === true ? "credits" : "empty", validUntil };
	}
	if (response?.rate_limit_reached_type != null || limits.allowed !== true || limits.limit_reached !== false) {
		throw new Error("Codex allowance unavailable");
	}
	return { kind: "subscription", validUntil };
}

/** Poll off the input/render path, with one request at a time and disposal guards. */
export function startCodexUsagePolling(
	getToken: () => Promise<string | undefined>,
	update: (windows: QuotaWindow[] | undefined, error?: "login required" | "unavailable", account?: string) => void,
	request: typeof fetch = fetch,
) {
	const controller = new AbortController();
	let pending = false;
	let last: { login: string; windows: QuotaWindow[] } | undefined;
	async function refresh() {
		if (pending || controller.signal.aborted) return;
		pending = true;
		let account: string | undefined;
		let login: string | undefined;
		try {
			const token = await getToken();
			if (controller.signal.aborted) return;
			if (!token) throw new Error("login required");
			account = accountFromToken(token, "openai-codex");
			// Identify unchanged credentials without retaining the token itself.
			login = createHash("sha256").update(token).digest("hex");
			const windows = await fetchCodexUsage(token, controller.signal, request);
			if (controller.signal.aborted) return;
			last = { login, windows };
			update(windows, windows.some((window) => window.label === "7d") ? undefined : "unavailable", account);
		} catch (error) {
			if (controller.signal.aborted) return;
			const reason = error instanceof Error && error.message === "login required" ? "login required" : "unavailable";
			if (reason === "login required" || login !== last?.login) last = undefined;
			const windows = last?.windows.filter((window) => (window.resetsAt ?? 0) * 1000 > Date.now());
			update(windows, reason, account);
		} finally { pending = false; }
	}
	const timer = setInterval(() => { void refresh(); }, 60000); timer.unref?.();
	void refresh();
	return { refresh, dispose() { clearInterval(timer); controller.abort(); } };
}
