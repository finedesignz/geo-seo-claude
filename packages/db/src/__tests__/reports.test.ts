/**
 * reports DAL: idempotent insert, lease-fenced lifecycle, force re-queue,
 * expired-lease failure, cold-cap counting. PGlite, no Docker.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { makePgliteDb } from "./harness.js";
import { runMigrations } from "../migrate.js";
import { createReportDal } from "../reports-dal.js";
import type { ReportDal } from "../reports-dal.js";
import { makePgliteExecutor } from "./pglite-executor.js";
import type { DbHandle } from "./harness.js";

const MIGRATIONS_DIR = join(import.meta.dirname, "../../migrations");

const base = {
  consumerId: "tlp",
  contactId: "c1",
  domain: "example.com",
  domainHash: "h1",
  source: "batch" as const,
  inputs: { practice_name: "Example Chiropractic", website: "example.com" },
};

describe("reports DAL", () => {
  let db: DbHandle;
  let dal: ReportDal;

  beforeEach(async () => {
    db = await makePgliteDb();
    await runMigrations(db, MIGRATIONS_DIR);
    dal = createReportDal(makePgliteExecutor(db));
  });
  afterEach(async () => {
    await db.close();
  });

  it("insertReport is idempotent per consumer+contact+domain", async () => {
    const a = await dal.insertReport(base);
    const b = await dal.insertReport(base);
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.report.id).toBe(a.report.id);
    expect((await dal.insertReport({ ...base, domainHash: "h2" })).created).toBe(true);
  });

  it("claim -> complete stores only the token hash and is lease-fenced", async () => {
    const { report } = await dal.insertReport(base);
    const claimed = await dal.claimNext(60);
    expect(claimed?.id).toBe(report.id);
    expect(claimed?.status).toBe("running");
    expect(await dal.claimNext(60)).toBeNull();

    expect(
      await dal.completeReport(report.id, "00000000-0000-0000-0000-000000000000", {
        html: "<p>x</p>", probes: {}, tokenHash: "t".repeat(64), expiresInDays: 180,
      }),
    ).toBe(false);
    expect(
      await dal.completeReport(report.id, claimed!.leaseToken!, {
        html: "<p>x</p>", probes: { a: 1 }, tokenHash: "t".repeat(64), expiresInDays: 180,
      }),
    ).toBe(true);

    const byToken = await dal.getByTokenHash("t".repeat(64));
    expect(byToken?.status).toBe("done");
    expect(byToken?.expiresAt).not.toBeNull();
    expect(await dal.getByTokenHash("nope")).toBeNull();
  });

  it("finishReport records skip_reason for skipped and error_code for failed", async () => {
    const a = await dal.insertReport(base);
    const b = await dal.insertReport({ ...base, contactId: "c2" });
    const ca = await dal.claimNext(60);
    const cb = await dal.claimNext(60);
    await dal.finishReport(ca!.id, ca!.leaseToken!, "skipped", { reason: "no_location" });
    await dal.finishReport(cb!.id, cb!.leaseToken!, "failed", { reason: "probe_error" });
    const ra = await dal.getById(a.report.id, "tlp");
    const rb = await dal.getById(b.report.id, "tlp");
    expect(ra).toMatchObject({ status: "skipped", skipReason: "no_location", errorCode: null });
    expect(rb).toMatchObject({ status: "failed", errorCode: "probe_error", skipReason: null });
    expect(await dal.getById(a.report.id, "other-consumer")).toBeNull();
  });

  it("forceRequeue re-queues a finished row and keeps the previous run in history", async () => {
    const { report } = await dal.insertReport(base);
    const c = await dal.claimNext(60);
    await dal.finishReport(c!.id, c!.leaseToken!, "failed", { reason: "probe_error", probes: { n: 1 } });
    const again = await dal.forceRequeue(report.id, "pilot-variance");
    expect(again?.status).toBe("queued");
    expect(again?.forceReason).toBe("pilot-variance");
    expect(again?.history).toHaveLength(1);
    // A queued row cannot be force-requeued.
    expect(await dal.forceRequeue(report.id, "again")).toBeNull();
  });

  it("failExpired fails (never re-queues) a running row with an expired lease", async () => {
    const { report } = await dal.insertReport(base);
    await dal.claimNext(60);
    await db.exec(`UPDATE reports SET lease_expires_at = now() - interval '1 minute'`);
    expect(await dal.failExpired()).toEqual([{ id: report.id, contactId: base.contactId }]);
    expect(await dal.getById(report.id, "tlp")).toMatchObject({ status: "failed", errorCode: "lease_expired" });
  });

  it("countColdBefore counts earlier cold rows in the window, not cap-held ones", async () => {
    const cold = { ...base, source: "cold" as const };
    const r1 = await dal.insertReport({ ...cold, contactId: "a" });
    const r2 = await dal.insertReport({ ...cold, contactId: "b" });
    const r3 = await dal.insertReport({ ...cold, contactId: "c" });
    expect(await dal.countColdBefore(r1.report.id, 24)).toBe(0);
    expect(await dal.countColdBefore(r3.report.id, 24)).toBe(2);
    await db.exec(`UPDATE reports SET status='skipped', skip_reason='cap_reached' WHERE id = '${r2.report.id}'`);
    expect(await dal.countColdBefore(r3.report.id, 24)).toBe(1);
  });
});
