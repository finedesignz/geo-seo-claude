/**
 * orchestrate(): skip short-circuits spend nothing; zero-mention confirm pass;
 * inconclusive, cost-ceiling and probe errors are terminal with a code.
 */

import { describe, it, expect, vi } from "vitest";
import { AuditError } from "../audit.js";
import { orchestrate, type Deps } from "../orchestrate.js";
import { config, fakeAsker, findings, homepageHtml, makeReport, okFetch } from "./fixtures.js";

const TERMS = { practice: "Quest Chiropractic & Acupuncture", domain: "questchiro.com" };

function deps(over: Partial<Deps> = {}, text = (_e: string, _p: string) => "Quest Chiropractic & Acupuncture in Itasca is great"): Deps & { asker: ReturnType<typeof fakeAsker>; audit: ReturnType<typeof vi.fn> } {
  const asker = fakeAsker(text, TERMS);
  const audit = vi.fn(async () => ({ auditJobId: "33333333-3333-3333-3333-333333333333", findings }));
  return {
    config,
    fetcher: async () => okFetch(homepageHtml()),
    audit,
    asker,
    coldBefore: async () => 0,
    now: () => new Date("2026-12-09T15:00:00Z"),
    ...over,
  } as Deps & { asker: ReturnType<typeof fakeAsker>; audit: ReturnType<typeof vi.fn> };
}

describe("orchestrate: skips spend nothing", () => {
  const cases: Array<[string, Parameters<typeof makeReport>[0], Partial<Deps>, string]> = [
    ["no website", { domain: "", inputs: { website: "" } }, {}, "no_website"],
    ["directory domain", { domain: "yelp.com" }, {}, "directory_domain"],
    ["blocked crawler", {}, { fetcher: async () => ({ ...okFetch(""), status: 403 }) }, "crawler_blocked"],
    ["identity mismatch", {}, { fetcher: async () => okFetch(homepageHtml({ name: "Other Spine Group", phone: "312-555-9999" })) }, "identity_mismatch"],
    ["unknown city", { inputs: { city: "" } }, { fetcher: async () => okFetch(homepageHtml().replace(/"addressLocality":"Itasca"/, '"x":1')) }, "no_location"],
    ["unsupported specialty", { inputs: { specialty: "dentistry" } }, {}, "unsupported_specialty"],
    ["cold cap reached", { source: "cold" }, { coldBefore: async () => config.coldDailyCap }, "cap_reached"],
  ];

  for (const [label, reportOver, depOver, reason] of cases) {
    it(`${label} -> skipped:${reason}, no audit and no probes`, async () => {
      const d = deps(depOver);
      const out = await orchestrate(makeReport(reportOver), d);
      expect(out).toMatchObject({ kind: "skip", reason });
      expect(d.audit).not.toHaveBeenCalled();
      expect(d.asker.calls).toBe(0);
    });
  }
});

describe("orchestrate: happy path", () => {
  it("done: 15 probes, deterministic html, timings and cost recorded", async () => {
    const d = deps();
    const out = await orchestrate(makeReport(), d);
    expect(out.kind).toBe("done");
    if (out.kind !== "done") return;
    expect(d.asker.calls).toBe(15);
    expect(out.html).toContain("named Quest Chiropractic &amp; Acupuncture in 15 of 15 answers on December 9, 2026");
    const p = out.probes as { timings: Record<string, number>; cost_usd: number; location: { city: string } };
    expect(Object.keys(p.timings)).toEqual(expect.arrayContaining(["fetch_ms", "audit_ms", "probe_ms", "render_ms"]));
    expect(p.cost_usd).toBeCloseTo(0.3, 5);
    expect(p.location.city).toBe("Itasca");
  });

  it("zero mentions: a second identical pass confirms before 'not named'", async () => {
    const d = deps({}, () => "Some Other Chiropractic Clinic in Itasca");
    const out = await orchestrate(makeReport(), d);
    expect(d.asker.calls).toBe(30);
    expect(out.kind).toBe("done");
    if (out.kind === "done") {
      expect(out.html).toContain("was not named in any of the 15 answers");
      expect(out.html).toContain("second time to confirm");
    }
  });

  it("zero then mentions on the second pass -> skipped probes_inconclusive (no degraded report)", async () => {
    let n = 0;
    const d = deps({}, () => (++n > 15 ? "Quest Chiropractic & Acupuncture in Itasca" : "Nobody"));
    const out = await orchestrate(makeReport(), d);
    expect(out).toMatchObject({ kind: "skip", reason: "probes_inconclusive" });
  });
});

describe("orchestrate: failures are terminal with a code", () => {
  it("audit failure -> failed:audit_failed, no probes", async () => {
    const d = deps();
    d.audit.mockRejectedValueOnce(new AuditError("audit failed: scoring"));
    const out = await orchestrate(makeReport(), d);
    expect(out).toMatchObject({ kind: "fail", code: "audit_failed" });
    expect(d.asker.calls).toBe(0);
  });

  it("a probe error fails the whole report (no partial, no fallback engine)", async () => {
    const d = deps();
    d.asker.ask = async (engine) => {
      if (engine === "claude") throw new Error("HTTP 502");
      return { response_text: "x", matched_on: [] };
    };
    expect(await orchestrate(makeReport(), d)).toMatchObject({ kind: "fail", code: "probe_error" });
  });

  it("cost ceiling is enforced before any call is launched", async () => {
    const d = deps({ config: { ...config, maxCostUsd: 0.1 } });
    const out = await orchestrate(makeReport(), d);
    expect(out).toMatchObject({ kind: "fail", code: "cost_ceiling" });
    expect(d.asker.calls).toBe(0);
  });

  it("an answer containing a banned word does not fail the report (only template text is scanned)", async () => {
    const d = deps({}, () => "Quest Chiropractic & Acupuncture Itasca is invisible no more");
    expect(await orchestrate(makeReport(), d)).toMatchObject({ kind: "done" });
  });

  it("unexpected exceptions are failed:unexpected_error", async () => {
    const d = deps({ fetcher: async () => { throw new Error("boom"); } });
    expect(await orchestrate(makeReport(), d)).toMatchObject({ kind: "fail", code: "unexpected_error" });
  });
});
