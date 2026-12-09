/**
 * @geo/api -- GET /report/{id} (bearer status) and GET /r/{token} (public page).
 *
 * The public page is an unauthenticated route that reaches app code, so it has
 * Zod param validation, an in-app per-IP rate limit (a Cloudflare edge rule is
 * the outer layer), noindex + no-store headers, and an identical body for
 * unknown and expired tokens. The plaintext token is never stored: lookup is
 * by sha256.
 */

import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { createHash } from "node:crypto";
import type { AppDeps, AppVariables } from "../app.js";

const StatusResponse = z
  .object({
    report_id: z.string(),
    contact_id: z.string(),
    status: z.enum(["queued", "running", "done", "failed", "skipped"]),
    skip_reason: z.string().nullable(),
    error_code: z.string().nullable(),
    callback_status: z.enum(["sent", "failed"]).nullable(),
    created_at: z.string(),
    finished_at: z.string().nullable(),
  })
  .openapi("ReportStatus");
const ErrorResponse = z.object({ error: z.string(), message: z.string() }).openapi("ReportStatusError");

const statusRoute = createRoute({
  method: "get",
  path: "/report/{id}",
  tags: ["report"],
  summary: "Report status",
  security: [{ BearerAuth: [] }],
  request: { params: z.object({ id: z.string().uuid() }) },
  responses: {
    200: { content: { "application/json": { schema: StatusResponse } }, description: "Report status" },
    401: { content: { "application/json": { schema: ErrorResponse } }, description: "Missing or invalid bearer token" },
    404: { content: { "application/json": { schema: ErrorResponse } }, description: "Unknown report" },
  },
});

export function registerReportStatus(app: OpenAPIHono<{ Variables: AppVariables }>, deps: AppDeps): void {
  app.openapi(statusRoute, async (c) => {
    const { id } = c.req.valid("param");
    const r = await deps.reportDal!.getById(id, c.get("consumer_id"));
    if (!r) return c.json({ error: "not_found", message: "Report not found" }, 404);
    return c.json(
      {
        report_id: r.id,
        contact_id: r.contactId,
        status: r.status,
        skip_reason: r.skipReason,
        error_code: r.errorCode,
        callback_status: r.callbackStatus,
        created_at: r.createdAt.toISOString(),
        finished_at: r.finishedAt ? r.finishedAt.toISOString() : null,
      },
      200,
    );
  });
}

// ---------------------------------------------------------------------------
// Public page
// ---------------------------------------------------------------------------

const TokenParam = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const NOT_FOUND_BODY = "Not found";

export const PUBLIC_RATE_LIMIT_PER_MIN = 30;
const WINDOW_MS = 60_000;
const hits = new Map<string, { count: number; resetAt: number }>();

/** Fixed-window per-IP limiter. In-process: the edge rule is the outer layer. */
export function allowRequest(ip: string, now = Date.now()): boolean {
  if (hits.size > 10_000) {
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  }
  const cur = hits.get(ip);
  if (!cur || cur.resetAt <= now) {
    hits.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return true;
  }
  cur.count++;
  return cur.count <= PUBLIC_RATE_LIMIT_PER_MIN;
}

/** @internal */
export function _resetRateLimitForTests(): void {
  hits.clear();
}

const PUBLIC_HEADERS: Record<string, string> = {
  "X-Robots-Tag": "noindex, nofollow",
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  // The report is self-contained: one inline <style>, no script, image, font or form.
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

export function registerPublicReport(app: OpenAPIHono<{ Variables: AppVariables }>, deps: AppDeps): void {
  app.get("/r/:token", async (c) => {
    for (const [k, v] of Object.entries(PUBLIC_HEADERS)) c.header(k, v);

    // The public host sits behind Cloudflare (contract: DNS + edge rule), which sets
    // cf-connecting-ip. No other header is trusted (x-real-ip / x-forwarded-for are
    // client-suppliable) and a request with no client address is rejected rather
    // than pooled into one shared bucket.
    const ip = c.req.header("cf-connecting-ip");
    if (!ip) return c.text("Bad request", 400);
    if (!allowRequest(ip)) {
      c.header("Retry-After", "60");
      return c.text("Too many requests", 429);
    }

    const parsed = TokenParam.safeParse(c.req.param("token"));
    if (!parsed.success) return c.text(NOT_FOUND_BODY, 404);

    const hash = createHash("sha256").update(parsed.data, "utf8").digest("hex");
    const r = await deps.reportDal!.getByTokenHash(hash);
    if (!r || r.status !== "done" || !r.html) return c.text(NOT_FOUND_BODY, 404);
    if (r.expiresAt && r.expiresAt.getTime() <= Date.now()) return c.text(NOT_FOUND_BODY, 410);

    return c.html(r.html, 200);
  });
}

// ---------------------------------------------------------------------------
// POST /report/resolve (bearer): public token -> contact id, server-side only
// ---------------------------------------------------------------------------

const ResolveBody = z.object({ token: TokenParam }).openapi("ReportResolve");
const ResolveResponse = z
  .object({ contact_id: z.string(), status: z.enum(["queued", "running", "done", "failed", "skipped"]) })
  .openapi("ReportResolveResult");

const resolveRoute = createRoute({
  method: "post",
  path: "/report/resolve",
  tags: ["report"],
  summary: "Resolve a public report token to its contact id",
  security: [{ BearerAuth: [] }],
  request: { body: { content: { "application/json": { schema: ResolveBody } } } },
  responses: {
    200: { content: { "application/json": { schema: ResolveResponse } }, description: "Token found" },
    400: { content: { "application/json": { schema: ErrorResponse } }, description: "Malformed token" },
    401: { content: { "application/json": { schema: ErrorResponse } }, description: "Missing or invalid bearer token" },
    404: { content: { "application/json": { schema: ErrorResponse } }, description: "Unknown token" },
  },
});

export function registerReportResolve(app: OpenAPIHono<{ Variables: AppVariables }>, deps: AppDeps): void {
  app.openapi(resolveRoute, async (c) => {
    const { token } = c.req.valid("json");
    const hash = createHash("sha256").update(token, "utf8").digest("hex");
    const r = await deps.reportDal!.getByTokenHash(hash);
    if (!r || r.consumerId !== c.get("consumer_id")) return c.json({ error: "not_found", message: "Report not found" }, 404);
    return c.json({ contact_id: r.contactId, status: r.status }, 200);
  });
}
