/**
 * @geo/report -- GEO_ROLE=report entry. Claims queued reports and processes
 * them with bounded concurrency; SIGTERM drains in-flight reports.
 * No LLM API keys: this role makes no LLM call of its own.
 */

import { writeFileSync } from "node:fs";
import { createAuditDal, createReportDal, getSql, makePgExecutor } from "@geo/db";
import { createSafeFetcher } from "@geo/fetch";
import { runHomepageAudit } from "./audit.js";
import { loadReportConfig } from "./config.js";
import { createMcpAsker } from "./probes.js";
import { notifyExpired, processClaimed } from "./run.js";

const config = loadReportConfig(process.env);
const executor = makePgExecutor(getSql());
const dal = createReportDal(executor);
const auditDal = createAuditDal(executor);
const fetcher = createSafeFetcher();
const asker = createMcpAsker(config);

const job = {
  config,
  fetcher,
  asker,
  audit: (a: { url: string; normalizedUrl: string; urlHash: string }) =>
    runHomepageAudit(auditDal, { ...a, consumerId: "report", timeoutMs: config.auditTimeoutMs }),
  coldBefore: (r: { id: string }) => dal.countColdBefore(r.id, 24),
  now: () => new Date(),
};

// Liveness heartbeat: the role has no HTTP port, so scripts/healthcheck.sh reads this file's age.
const heartbeatFile = process.env["REPORT_HEARTBEAT_FILE"] ?? "/tmp/report-heartbeat";

let stopping = false;
process.on("SIGTERM", () => {
  stopping = true;
});

const inflight = new Set<Promise<void>>();

async function main(): Promise<void> {
  console.log(`[report] started concurrency=${config.concurrency}`);
  while (!stopping) {
    await notifyExpired(await dal.failExpired(), { dal, config });
    writeFileSync(heartbeatFile, String(Date.now()));
    while (inflight.size < config.concurrency && !stopping) {
      const next = await dal.claimNext(config.leaseSecs);
      if (!next) break;
      const p: Promise<void> = processClaimed(next, { dal, config, job })
        .catch((err) => console.error("[report] unhandled:", err instanceof Error ? err.message : String(err)))
        .finally(() => inflight.delete(p));
      inflight.add(p);
    }
    await new Promise((r) => setTimeout(r, config.pollIntervalMs));
  }
  await Promise.allSettled(inflight);
}

main().catch((err) => {
  console.error("[report] fatal:", err);
  process.exit(1);
});
