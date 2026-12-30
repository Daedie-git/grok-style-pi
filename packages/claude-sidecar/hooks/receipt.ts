// Transcript recovery in src/strays.ts reads both launch receipts, including across plugin upgrades.
export function launchReceipt(id: string, quietQueued = false): string {
	return quietQueued
		? `Started job ${id}; a queue receipt alone will be recorded without a message. Other results arrive as messages.`
		: `Started job ${id}; its result arrives as a message. Continue other work or end your turn.`
}

// The busy-steer branch writes exactly this. Idle steers return ordinary reports.
export const QUEUED_STEER = "steered: queued for the sidecar's next tool round\n"
