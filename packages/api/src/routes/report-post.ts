/**
 * @geo/api -- POST /report (bearer, consumer-scoped).
 *
 * Idempotent per (consumer, contact, domain): a duplicate returns the existing
 * report_id and never re-spends. ?force=1&reason=... re-queues a finished
 * (done/failed/skipped) row; the previous run is kept in its history.
 * Returns immediately; the report role does the work.
 */

import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { createHash } from "node:crypto";
import type { AppDeps, AppVariables } from "../app.js";

const RequestBody = z
  .object({
    contact_id: z.string().min(1).max(128),
    practice_name: z.string().min(1).max(200),
    website: z.string().max(500),
    city: z.string().max(100).optional(),
    state: z.string().max(100).optional(),
    phone: z.string().max(40).optional(),
    doctor_name: z.string().max(200).optional(),
    specialty: z.string().max(100).optional(),
    email: z.string().max(254).optional(),
    source: z.enum(["batch", "cold"]).default("batch"),
  })
  .openapi("ReportSubmit");

const SuccessResponse = z
  .object({
    report_id: z.string(),
    status: z.enum(["queued", "running", "done", "failed", "skipped"]),
    created: z.boolean(),
  })
  .openapi("ReportSubmitResult");
const ErrorResponse = z.object({ error: z.string(), message: z.string() }).openapi("ReportErrorEnvelope");

const route = createRoute({
  method: "post",
  path: "/report",
  tags: ["report"],
  summary: "Queue a prospect AI-visibility report",
  security: [{ BearerAuth: [] }],
  request: {
    query: z.object({ force: z.literal("1").optional(), reason: z.string().min(1).max(200).optional() }),
    body: { content: { "application/json": { schema: RequestBody } } },
  },
  responses: {
    200: { content: { "application/json": { schema: SuccessResponse } }, description: "Queued, or the existing report" },
    400: { content: { "application/json": { schema: ErrorResponse } }, description: "Invalid body or force without reason" },
    401: { content: { "application/json": { schema: ErrorResponse } }, description: "Missing or invalid bearer token" },
  },
});

/** Hostname without www, or "" when the website is blank/unparseable. */
export function reportDomain(website: string): string {
  const raw = website.trim();
  if (raw === "") return "";
  try {
    return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function registerReportPost(app: OpenAPIHono<{ Variables: AppVariables }>, deps: AppDeps): void {
  app.openapi(route, async (c) => {
    const body = c.req.valid("json");
    const { force, reason } = c.req.valid("query");
    if (force && !reason) {
      return c.json({ error: "reason_required", message: "force=1 requires a reason" }, 400);
    }
    const dal = deps.reportDal!;
    const consumerId = c.get("consumer_id");
    const domain = reportDomain(body.website);
    const domainHash = createHash("sha256").update(domain, "utf8").digest("hex");
    const { source, contact_id, ...inputs } = body;

    const { report, created } = await dal.insertReport({
      consumerId,
      contactId: contact_id,
      domain,
      domainHash,
      source,
      inputs,
    });
    if (!created && force) {
      const requeued = await dal.forceRequeue(report.id, reason!);
      if (requeued) return c.json({ report_id: requeued.id, status: requeued.status, created: false }, 200);
    }
    return c.json({ report_id: report.id, status: report.status, created }, 200);
  });
}
