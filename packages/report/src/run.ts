/**
 * Finish one claimed report: persist the terminal state, then notify GHL.
 * The database row is the source of truth; the callback is a convenience.
 */

import type { Report, ReportDal } from "@geo/db";
import { buildDoneFields, sendCallback, type CallbackBody } from "./callback.js";
import type { ReportConfig } from "./config.js";
import { orchestrate, type Deps } from "./orchestrate.js";
import { ticket } from "./ticket.js";
import { generateToken, hashToken } from "./token.js";

export interface RunDeps {
  dal: ReportDal;
  config: ReportConfig;
  job: Deps;
  send?: typeof sendCallback;
}

export async function processClaimed(report: Report, deps: RunDeps): Promise<void> {
  const { dal, config } = deps;
  const send = deps.send ?? sendCallback;
  const lease = report.leaseToken!;

  // Renew the lease while the run is in flight so a legitimately long audit or
  // probe pass is not failed mid-flight. A false result means the lease is
  // already lost (row failed by the expiry sweep, which notified GHL).
  const timer = setInterval(() => {
    dal
      .renewLease(report.id, lease, config.leaseSecs)
      .then((ok) => {
        if (!ok) console.error(JSON.stringify({ event: "report_lease_lost", report_id: report.id }));
      })
      .catch((err) =>
        console.error(JSON.stringify({ event: "report_lease_renew_error", report_id: report.id, message: err instanceof Error ? err.message : String(err) })),
      );
  }, Math.floor((config.leaseSecs * 1000) / 3));
  let outcome: Awaited<ReturnType<typeof orchestrate>>;
  try {
    outcome = await orchestrate(report, deps.job);
  } finally {
    clearInterval(timer);
  }

  let body: CallbackBody;
  if (outcome.kind === "done") {
    const token = generateToken();
    const ok = await dal.completeReport(report.id, lease, {
      html: outcome.html,
      probes: outcome.probes,
      tokenHash: hashToken(token),
      expiresInDays: config.expiresInDays,
    });
    if (!ok) return; // lease lost: another path already ended this row
    body = { contact_id: report.contactId, report_id: report.id, status: "done", ...buildDoneFields(config, token) };
  } else if (outcome.kind === "skip") {
    if (!(await dal.finishReport(report.id, lease, "skipped", { reason: outcome.reason, probes: outcome.probes }))) return;
    body = { contact_id: report.contactId, report_id: report.id, status: "skipped", skip_reason: outcome.reason };
  } else {
    if (!(await dal.finishReport(report.id, lease, "failed", { reason: outcome.code, probes: outcome.probes }))) return;
    ticket(outcome.code, { report_id: report.id, message: outcome.message });
    body = { contact_id: report.contactId, report_id: report.id, status: "failed", error_code: outcome.code };
  }

  const status = await send(config, body);
  await dal.setCallbackStatus(report.id, status);
  if (status === "failed") ticket("callback_failed", { report_id: report.id });
}

/**
 * Rows failed by the expiry sweep (lease_expired) are terminal, but GHL must
 * still be told: send the failed callback and ticket the error code.
 */
export async function notifyExpired(
  expired: Array<{ id: string; contactId: string }>,
  deps: { dal: ReportDal; config: ReportConfig; send?: typeof sendCallback },
): Promise<void> {
  const send = deps.send ?? sendCallback;
  for (const e of expired) {
    console.error(JSON.stringify({ event: "report_lease_expired", report_id: e.id }));
    ticket("lease_expired", { report_id: e.id });
    const status = await send(deps.config, { contact_id: e.contactId, report_id: e.id, status: "failed", error_code: "lease_expired" });
    await deps.dal.setCallbackStatus(e.id, status);
    if (status === "failed") ticket("callback_failed", { report_id: e.id });
  }
}
