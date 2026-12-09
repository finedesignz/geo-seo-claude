/**
 * Token hashing, callback signing/retries, and processClaimed persistence +
 * callback wiring (idempotency lives in the DAL/API tests).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReportDal } from "@geo/db";
import { buildDoneFields, sendCallback, signBody } from "../callback.js";
import { generateToken, hashToken, TOKEN_PATTERN } from "../token.js";
import { _resetTicketsForTests, ticket } from "../ticket.js";
import { notifyExpired } from "../run.js";
import { config, makeReport } from "./fixtures.js";
import type { Outcome } from "../orchestrate.js";

describe("token", () => {
  it("128-bit base64url token, sha256 hex hash, unique", () => {
    const a = generateToken();
    expect(a).toMatch(TOKEN_PATTERN);
    expect(Buffer.from(a, "base64url")).toHaveLength(16);
    expect(generateToken()).not.toBe(a);
    expect(hashToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(a)).not.toContain(a);
    expect(hashToken(a)).toBe(hashToken(a));
  });
});

describe("callback", () => {
  it("signs the raw body with HMAC-SHA256", () => {
    expect(signBody("secret", "{}")).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(signBody("secret", "{}")).toBe(signBody("secret", "{}"));
    expect(signBody("other", "{}")).not.toBe(signBody("secret", "{}"));
  });

  it("done fields carry token, report_url on the public host and the landing url", () => {
    expect(buildDoneFields(config, "TOK")).toEqual({
      token: "TOK",
      report_url: "https://reports.test/r/TOK",
      landing_url: "https://theleadingpractice.com/ai-visibility-report/?t=TOK",
    });
  });

  it("sends once on 2xx with the signature header", async () => {
    const f = vi.fn(async () => new Response("ok", { status: 200 }));
    const out = await sendCallback(config, { contact_id: "c1", report_id: "r", status: "skipped", skip_reason: "no_location" }, { fetchImpl: f as never, sleep: async () => {} });
    expect(out).toBe("sent");
    expect(f).toHaveBeenCalledTimes(1);
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>)["x-report-signature"]).toMatch(/^sha256=/);
  });

  it("is bounded: 3 attempts then failed, never a loop", async () => {
    const f = vi.fn(async () => new Response("no", { status: 500 }));
    const sleep = vi.fn(async () => {});
    const out = await sendCallback(config, { contact_id: "c1", report_id: "r", status: "failed" }, { fetchImpl: f as never, sleep });
    expect(out).toBe("failed");
    expect(f).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });
});

describe("processClaimed", () => {
  beforeEach(() => _resetTicketsForTests());

  function fakeDal() {
    return {
      completeReport: vi.fn(async () => true),
      finishReport: vi.fn(async () => true),
      setCallbackStatus: vi.fn(async () => {}),
    } as unknown as ReportDal & { completeReport: ReturnType<typeof vi.fn>; finishReport: ReturnType<typeof vi.fn>; setCallbackStatus: ReturnType<typeof vi.fn> };
  }
  it("done: stores html + token HASH, callback carries the plaintext token once", async () => {
    vi.resetModules();
    vi.doMock("../orchestrate.js", () => ({ orchestrate: async (): Promise<Outcome> => ({ kind: "done", html: "<p>r</p>", probes: { t: 1 } }) }));
    const { processClaimed: pc } = await import("../run.js");
    const dal = fakeDal();
    const send = vi.fn(async () => "sent" as const);
    await pc(makeReport(), { dal, config, job: {} as never, send });
    const stored = dal.completeReport.mock.calls[0]![2] as { tokenHash: string; html: string };
    const body = send.mock.calls[0]![1] as { token: string; status: string; report_url: string };
    expect(body.status).toBe("done");
    expect(stored.tokenHash).toBe(hashToken(body.token));
    expect(JSON.stringify(stored)).not.toContain(body.token);
    expect(body.report_url).toBe(`https://reports.test/r/${body.token}`);
    expect(dal.setCallbackStatus).toHaveBeenCalledWith(expect.any(String), "sent");
    vi.doUnmock("../orchestrate.js");
  });

  it("skipped: terminal with the reason, callback says so, no token", async () => {
    vi.resetModules();
    vi.doMock("../orchestrate.js", () => ({ orchestrate: async (): Promise<Outcome> => ({ kind: "skip", reason: "identity_mismatch" }) }));
    const { processClaimed: pc } = await import("../run.js");
    const dal = fakeDal();
    const send = vi.fn(async () => "sent" as const);
    await pc(makeReport(), { dal, config, job: {} as never, send });
    expect(dal.finishReport).toHaveBeenCalledWith(expect.any(String), expect.any(String), "skipped", expect.objectContaining({ reason: "identity_mismatch" }));
    const body = send.mock.calls[0]![1] as Record<string, unknown>;
    expect(body).toMatchObject({ status: "skipped", skip_reason: "identity_mismatch" });
    expect(body.token).toBeUndefined();
    vi.doUnmock("../orchestrate.js");
  });

  it("failed callback delivery records callback_status=failed and tickets once", async () => {
    vi.resetModules();
    vi.doMock("../orchestrate.js", () => ({ orchestrate: async (): Promise<Outcome> => ({ kind: "fail", code: "probe_error", message: "x" }) }));
    const { processClaimed: pc } = await import("../run.js");
    const dal = fakeDal();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await pc(makeReport(), { dal, config, job: {} as never, send: vi.fn(async () => "failed" as const) });
    expect(dal.setCallbackStatus).toHaveBeenCalledWith(expect.any(String), "failed");
    const events = err.mock.calls.map((c) => String(c[0]));
    expect(events.filter((e) => e.includes('"error_code":"probe_error"'))).toHaveLength(1);
    expect(events.filter((e) => e.includes('"error_code":"callback_failed"'))).toHaveLength(1);
    err.mockRestore();
    vi.doUnmock("../orchestrate.js");
  });

  it("a lost lease sends nothing", async () => {
    vi.resetModules();
    vi.doMock("../orchestrate.js", () => ({ orchestrate: async (): Promise<Outcome> => ({ kind: "done", html: "x", probes: {} }) }));
    const { processClaimed: pc } = await import("../run.js");
    const dal = fakeDal();
    dal.completeReport.mockResolvedValueOnce(false);
    const send = vi.fn(async () => "sent" as const);
    await pc(makeReport(), { dal, config, job: {} as never, send });
    expect(send).not.toHaveBeenCalled();
    vi.doUnmock("../orchestrate.js");
  });

  it("renews the lease while a run is in flight and stops when it ends", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    let finish!: () => void;
    const gate = new Promise<void>((r) => (finish = r));
    vi.doMock("../orchestrate.js", () => ({
      orchestrate: async (): Promise<Outcome> => {
        await gate;
        return { kind: "done", html: "x", probes: {} };
      },
    }));
    const { processClaimed: pc } = await import("../run.js");
    const dal = { ...fakeDal(), renewLease: vi.fn(async () => true) } as unknown as ReturnType<typeof fakeDal> & { renewLease: ReturnType<typeof vi.fn> };
    const cfg = { ...config, leaseSecs: 3 };
    const report = makeReport();
    const done = pc(report, { dal, config: cfg, job: {} as never, send: vi.fn(async () => "sent" as const) });
    await vi.advanceTimersByTimeAsync(3500);
    expect(dal.renewLease.mock.calls.length).toBe(3);
    expect(dal.renewLease).toHaveBeenCalledWith(report.id, report.leaseToken, 3);
    finish();
    await done;
    await vi.advanceTimersByTimeAsync(5000);
    expect(dal.renewLease.mock.calls.length).toBe(3);
    vi.useRealTimers();
    vi.doUnmock("../orchestrate.js");
  });

  it("an expired lease sends the failed lease_expired callback and records its status", async () => {
    const dal = fakeDal();
    const send = vi.fn(async () => "sent" as const);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await notifyExpired([{ id: "r1", contactId: "c9" }], { dal, config, send });
    expect(send).toHaveBeenCalledWith(config, { contact_id: "c9", report_id: "r1", status: "failed", error_code: "lease_expired" });
    expect(dal.setCallbackStatus).toHaveBeenCalledWith("r1", "sent");
    const events = err.mock.calls.map((c) => String(c[0]));
    expect(events.some((e) => e.includes('"error_code":"lease_expired"'))).toBe(true);
    err.mockRestore();
  });

  it("an expired-lease callback that cannot be delivered is recorded failed and ticketed", async () => {
    const dal = fakeDal();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await notifyExpired([{ id: "r2", contactId: "c9" }], { dal, config, send: vi.fn(async () => "failed" as const) });
    expect(dal.setCallbackStatus).toHaveBeenCalledWith("r2", "failed");
    expect(err.mock.calls.map((c) => String(c[0])).some((e) => e.includes('"error_code":"callback_failed"'))).toBe(true);
    err.mockRestore();
  });

  it("ticket() emits one line per error_code", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    ticket("x", {});
    ticket("x", {});
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });
});
