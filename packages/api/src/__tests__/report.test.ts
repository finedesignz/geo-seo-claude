/**
 * Report routes: POST /report idempotency + force, GET /report/{id}, public
 * GET /r/{token} (headers, 404/410, rate limit), public-host guard.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { createSafeFetcher } from "@geo/fetch";
import { createReportDal } from "../../../db/src/reports-dal.js";
import { makePgliteExecutor } from "../../../db/src/__tests__/pglite-executor.js";
import { createApp } from "../app.js";
import { parseApiKeys } from "../middleware/auth.js";
import { _resetRateLimitForTests, PUBLIC_RATE_LIMIT_PER_MIN } from "../routes/report-get.js";
import { reportDomain } from "../routes/report-post.js";
import { makeTestDal } from "./pglite-helper.js";
import type { TestDal } from "./pglite-helper.js";

const KEYS = parseApiKeys("sk-tlp:tlp");
const AUTH = { authorization: "Bearer sk-tlp", "content-type": "application/json" };
const TOKEN = "AAAAAAAAAAAAAAAAAAAAAA"; // 22 chars
const body = { contact_id: "c1", practice_name: "Example Chiropractic", website: "https://www.example.com/", city: "Itasca", state: "IL" };

describe("report routes", () => {
  let test: TestDal;
  let app: ReturnType<typeof createApp>;
  let reportDal: ReturnType<typeof createReportDal>;

  beforeEach(async () => {
    _resetRateLimitForTests();
    test = await makeTestDal();
    reportDal = createReportDal(makePgliteExecutor(test.db));
    app = createApp({
      dal: test.dal,
      fetcher: createSafeFetcher(),
      apiKeys: KEYS,
      reportDal,
      reportPublicHost: "reports.example.test",
    });
  });
  afterEach(async () => {
    await test.db.close();
  });

  const post = (b: unknown, qs = "") => app.request(`/report${qs}`, { method: "POST", headers: AUTH, body: JSON.stringify(b) });

  it("reportDomain strips scheme, www and path; blank -> empty", () => {
    expect(reportDomain("https://www.Example.com/x")).toBe("example.com");
    expect(reportDomain("example.com")).toBe("example.com");
    expect(reportDomain("  ")).toBe("");
  });

  it("requires a bearer token", async () => {
    const res = await app.request("/report", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(res.status).toBe(401);
  });

  it("POST /report is idempotent: duplicate returns the same id with created=false", async () => {
    const a = await (await post(body)).json();
    const b = await (await post({ ...body, website: "example.com" })).json();
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.report_id).toBe(a.report_id);
  });

  it("force=1 needs a reason; with a reason a finished row is re-queued", async () => {
    const a = await (await post(body)).json();
    expect((await post(body, "?force=1")).status).toBe(400);
    // still queued: force cannot re-queue it
    const queued = await (await post(body, "?force=1&reason=pilot-variance")).json();
    expect(queued.status).toBe("queued");
    const c = await reportDal.claimNext(60);
    await reportDal.finishReport(c!.id, c!.leaseToken!, "skipped", { reason: "no_location" });
    const status = await (await app.request(`/report/${a.report_id}`, { headers: AUTH })).json();
    expect(status).toMatchObject({ status: "skipped", skip_reason: "no_location" });
    const forced = await (await post(body, "?force=1&reason=pilot-variance")).json();
    expect(forced).toMatchObject({ report_id: a.report_id, status: "queued" });
  });

  async function finishDone(token: string, expiresInDays = 180) {
    await post(body);
    const c = await reportDal.claimNext(60);
    await reportDal.completeReport(c!.id, c!.leaseToken!, {
      html: "<html><body>REPORT</body></html>",
      probes: {},
      tokenHash: createHash("sha256").update(token).digest("hex"),
      expiresInDays,
    });
    return c!.id;
  }

  const CLIENT = { "cf-connecting-ip": "5.6.7.8" };

  it("GET /r/{token}: 200 with noindex, no-store and no-referrer headers; no bearer needed", async () => {
    await finishDone(TOKEN);
    const res = await app.request(`/r/${TOKEN}`, { headers: CLIENT });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("REPORT");
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
  });

  it("a request with no cf-connecting-ip is rejected, and x-real-ip / x-forwarded-for are not trusted", async () => {
    await finishDone(TOKEN);
    expect((await app.request(`/r/${TOKEN}`)).status).toBe(400);
    expect((await app.request(`/r/${TOKEN}`, { headers: { "x-real-ip": "9.9.9.9", "x-forwarded-for": "9.9.9.9" } })).status).toBe(400);
  });

  it("unknown or malformed token -> 404; expired -> 410 with the same body", async () => {
    const id = await finishDone(TOKEN);
    const unknown = await app.request(`/r/BBBBBBBBBBBBBBBBBBBBBB`, { headers: CLIENT });
    const malformed = await app.request(`/r/short`, { headers: CLIENT });
    expect(unknown.status).toBe(404);
    expect(malformed.status).toBe(404);
    await test.db.exec(`UPDATE reports SET expires_at = now() - interval '1 day' WHERE id = '${id}'`);
    const expired = await app.request(`/r/${TOKEN}`, { headers: CLIENT });
    expect(expired.status).toBe(410);
    expect(await expired.text()).toBe(await unknown.text());
  });

  it("rate limits /r/* per IP", async () => {
    let last = 200;
    for (let i = 0; i < PUBLIC_RATE_LIMIT_PER_MIN + 5; i++) {
      last = (await app.request(`/r/${TOKEN}`, { headers: { "cf-connecting-ip": "1.2.3.4" } })).status;
    }
    expect(last).toBe(429);
  });

  it("public host serves only /r/* and /healthz", async () => {
    const h = { host: "reports.example.test", ...CLIENT };
    expect((await app.request("/openapi.json", { headers: h })).status).toBe(404);
    expect((await app.request("/report/00000000-0000-0000-0000-000000000000", { headers: h })).status).toBe(404);
    expect((await app.request("/healthz", { headers: h })).status).toBe(200);
    expect((await app.request(`/r/${TOKEN}`, { headers: h })).status).toBe(404); // reaches the route (unknown token)
    expect((await app.request("/openapi.json")).status).toBe(200); // api host unaffected
  });

  describe("POST /report/resolve", () => {
    const resolve = (b: unknown, headers: Record<string, string> = AUTH) =>
      app.request("/report/resolve", { method: "POST", headers, body: JSON.stringify(b) });

    it("found: returns contact_id and status", async () => {
      await finishDone(TOKEN);
      const res = await resolve({ token: TOKEN });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ contact_id: "c1", status: "done" });
    });

    it("not found: 404", async () => {
      await finishDone(TOKEN);
      expect((await resolve({ token: "BBBBBBBBBBBBBBBBBBBBBB" })).status).toBe(404);
    });

    it("malformed: 400", async () => {
      expect((await resolve({ token: "short" })).status).toBe(400);
      expect((await resolve({ token: "AAAAAAAAAAAAAAAAAAAA!!" })).status).toBe(400);
      expect((await resolve({})).status).toBe(400);
    });

    it("unauthenticated: 401", async () => {
      expect((await resolve({ token: TOKEN }, { "content-type": "application/json" })).status).toBe(401);
    });

    it("never logs the raw token", async () => {
      await finishDone(TOKEN);
      const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
      await resolve({ token: TOKEN });
      await resolve({ token: "BBBBBBBBBBBBBBBBBBBBBB" });
      const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
      spies.forEach((s) => s.mockRestore());
      expect(logged).not.toContain(TOKEN);
    });
  });
});
