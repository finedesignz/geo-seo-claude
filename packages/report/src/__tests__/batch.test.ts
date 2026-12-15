/**
 * scripts/report-batch.ts: CSV parsing, payload mapping, the --max refusal,
 * concurrency cap, and idempotent re-run.
 */

import { describe, it, expect, vi } from "vitest";
import { main, parseCsv, runBatch, toCsv, toPayload } from "../../../../scripts/report-batch.js";

const CSV = [
  "contact_id,practice,website,city,state,specialty,email_domain,flags,signals",
  'c1,"Quest Chiropractic, LLC",questchiro.com,Itasca,IL,chiropractic,questchiro.com,,',
  "c2,Other Spine,,,,,,,",
  ",No Contact,x.com,,,,,,",
  "c3,Third Clinic,third.com,Aurora,IL,,third.com,,",
].join("\n");

function api(statusFor: (n: number) => number = () => 200) {
  let n = 0;
  const calls: Array<{ url: string; body?: Record<string, string> }> = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, string>;
      calls.push({ url, body });
      n++;
      const code = statusFor(n);
      if (code !== 200) return new Response("no", { status: code });
      const status = body["website"] === "" ? "skipped" : "queued";
      return new Response(JSON.stringify({ report_id: `rep-${body["contact_id"]}`, status, created: true }), { status: 200 });
    }
    calls.push({ url });
    return new Response(JSON.stringify({ skip_reason: "no_website", error_code: null }), { status: 200 });
  });
  return { fetchImpl, calls };
}

const base = { concurrency: 2, source: "batch" as const, apiUrl: "https://api.test/", token: "tok" };

describe("report-batch csv + payload", () => {
  it("parses quoted fields and maps the audience columns to the API body", () => {
    const rows = parseCsv(CSV);
    expect(rows).toHaveLength(4);
    expect(rows[0]!["practice"]).toBe("Quest Chiropractic, LLC");
    expect(toPayload(rows[0]!, "batch")).toEqual({
      contact_id: "c1",
      practice_name: "Quest Chiropractic, LLC",
      website: "questchiro.com",
      source: "batch",
      city: "Itasca",
      state: "IL",
      specialty: "chiropractic",
    });
    expect(toPayload(rows[2]!, "batch")).toBeNull();
  });
});

describe("runBatch", () => {
  it("honors the hard max: only that many new rows are sent", async () => {
    const { fetchImpl, calls } = api();
    const out = await runBatch({ ...base, rows: parseCsv(CSV), prior: [], max: 2, fetchImpl });
    expect(calls.filter((c) => c.body)).toHaveLength(2);
    expect(out.map((r) => r.contact_id).sort()).toEqual(["c1", "c2"]);
  });

  it("never exceeds the concurrency cap", async () => {
    let live = 0;
    let peak = 0;
    const fetchImpl = vi.fn(async () => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 5));
      live--;
      return new Response(JSON.stringify({ report_id: "r", status: "queued", created: true }), { status: 200 });
    });
    const rows = Array.from({ length: 8 }, (_, i) => ({ contact_id: `c${i}`, practice: "P", website: "p.com" }));
    await runBatch({ ...base, concurrency: 3, rows, prior: [], max: 8, fetchImpl });
    expect(peak).toBeLessThanOrEqual(3);
  });

  it("records a bad row locally, the skip reason for API-skipped rows, and queued rows", async () => {
    const { fetchImpl } = api();
    const out = await runBatch({ ...base, rows: parseCsv(CSV), prior: [], max: 10, fetchImpl });
    const by = Object.fromEntries(out.map((r) => [r.contact_id || "(blank)", r]));
    expect(by["c1"]).toMatchObject({ status: "queued", report_id: "rep-c1", skip_reason: "" });
    expect(by["c2"]).toMatchObject({ status: "skipped", skip_reason: "no_website" });
    expect(by["(blank)"]).toMatchObject({ status: "skipped", skip_reason: "bad_row" });
  });

  it("is idempotent: a re-run sends nothing for rows already recorded, and retries errors", async () => {
    const first = api((n) => (n === 2 ? 500 : 200));
    const r1 = await runBatch({ ...base, concurrency: 1, rows: parseCsv(CSV), prior: [], max: 10, fetchImpl: first.fetchImpl });
    expect(r1.filter((r) => r.status === "error")).toHaveLength(1);

    const second = api();
    const r2 = await runBatch({ ...base, concurrency: 1, rows: parseCsv(CSV), prior: r1, max: 10, fetchImpl: second.fetchImpl });
    const posts = second.calls.filter((c) => c.body);
    expect(posts).toHaveLength(1); // only the errored row is retried
    expect(r2.filter((r) => r.status === "error")).toHaveLength(0);
  });

  it("a 401 stops the run and does not keep posting", async () => {
    const { fetchImpl, calls } = api(() => 401);
    await runBatch({ ...base, concurrency: 1, rows: parseCsv(CSV), prior: [], max: 10, fetchImpl });
    expect(calls.filter((c) => c.body)).toHaveLength(1);
  });

  it("results csv carries contact_id,status,skip_reason,report_id and quotes safely", () => {
    expect(toCsv([{ contact_id: "c1", status: "skipped", skip_reason: "a,b", report_id: "" }])).toBe(
      "contact_id,status,skip_reason,report_id\nc1,skipped,\"a,b\",\n",
    );
  });
});

describe("main", () => {
  const env = { GEO_REPORT_API_URL: "https://api.test", GEO_REPORT_API_TOKEN: "tok" };
  it("refuses to run without an explicit --max", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await main(["--input", "in.csv", "--out", "out.csv"], env)).toBe(2);
    expect(await main(["--input", "in.csv", "--out", "out.csv", "--max", "0"], env)).toBe(2);
    expect(err.mock.calls.some((c) => String(c[0]).includes("--max"))).toBe(true);
    err.mockRestore();
  });
  it("refuses when the token env var is missing", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await main(["--input", "in.csv", "--out", "out.csv", "--max", "5"], {})).toBe(2);
    err.mockRestore();
  });
});
