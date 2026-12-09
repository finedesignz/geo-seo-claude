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
  const outcome = await orchestrate(report, deps.job);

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
