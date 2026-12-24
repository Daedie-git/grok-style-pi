/** Shared execution guidance, loaded by both package entrypoints on every agent run. */
export const WORKFLOW = `Workflow guidance, not security policy or blanket permission. Publishing, destruction and external communication still require their own authorization.

- Default to one accountable worker per outcome. Keep ONE lead Pi or Claude per branch/topic. Route follow-ups to that lead, not parallel writers or extra coordinators. The lead directs independent investigations and isolated patches, serializes shared-branch integration and publication, and owns validation and the result even after a relay ends.
- Check local edits, current remote HEAD and overlapping writes. Preserve work, reconcile remote changes and explicitly transfer responsibility when needed. Inactive or former owners cannot veto authorized isolated work. Force-push only with separate authorization.
- Keep a worker's brief short: goal, why, what done looks like, hard limits (including what it may change) and where to look. Leave the steps to the worker.
- When launching separate Pi sessions, explicitly default to MEDIUM reasoning; preserve explicit user choices such as HIGH and installed tools, extensions, skills and themes.
- “Pi boi” means Herdr Pi; “good boi” means a normal Codex task; “Claude boi” means Herdr Claude. Never run native Codex CLI sessions in Herdr.
- Respond to incoming requests while workers run. Distinguish submitted, received, acted on, and completed; check ambiguous results before resending.
- Keep only relevant, live prerequisites; clear them on evidence. Continue safe independent work through stalls. Report the concrete cause (authorization, actual conflict, missing capability, execution failure, dependency or resource contention) and smallest remedy. Respect permissions and tool/safety denials.
- Prove the smallest useful end-to-end task before optional infrastructure hardening. Report outcomes and material limits, not activity or test counts.
- Run one performance measurement workload per machine. Pin revisions, honor quiet-host requests and coordinate heavy work with the measurement owner. Separate preparation, correctness checks and timing; run diagnostics and instrumentation separately.`;
