/**
 * Homepage audit through the EXISTING audits queue (DAL, not HTTP). The
 * worker role scores it; this waits (bounded) for the row to reach a terminal
 * state. The audits table and its contract are untouched.
 */

import type { AuditDal, FindingsShape } from "@geo/db";

export class AuditError extends Error {
  readonly code = "audit_failed";
}

export interface AuditResult {
  auditJobId: string;
  findings: FindingsShape;
}

export async function runHomepageAudit(
  dal: AuditDal,
  args: { url: string; normalizedUrl: string; urlHash: string; consumerId: string; timeoutMs: number; pollMs?: number },
): Promise<AuditResult> {
  const job = await dal.insertJob({
    url: args.url,
    normalizedUrl: args.normalizedUrl,
    urlHash: args.urlHash,
    consumerId: args.consumerId,
  });
  const deadline = Date.now() + args.timeoutMs;
  for (;;) {
    const cur = await dal.getJob(job.id);
    if (cur?.status === "done" && cur.findings) return { auditJobId: job.id, findings: cur.findings };
    if (cur?.status === "failed") throw new AuditError(`audit failed: ${cur.errorCode ?? "unknown"}`);
    if (Date.now() >= deadline) throw new AuditError("audit timed out");
    await new Promise((r) => setTimeout(r, args.pollMs ?? 2000));
  }
}
