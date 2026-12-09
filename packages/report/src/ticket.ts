/**
 * One ticket per error_code (rule 7d). PENDING: AgentAutofix wiring is its own
 * task and PR (agentautofix-integration.md: "never smuggled into an unrelated
 * change"). Until then this emits ONE structured error-log line per error_code
 * per process, which is the hook the AgentAutofix log-forwarding integration
 * will pick up. No retries, no polling.
 */

const seen = new Set<string>();

export function ticket(errorCode: string, detail: Record<string, unknown>): void {
  if (seen.has(errorCode)) return;
  seen.add(errorCode);
  console.error(JSON.stringify({ event: "report_ticket", error_code: errorCode, ...detail }));
}

/** @internal */
export function _resetTicketsForTests(): void {
  seen.clear();
}
