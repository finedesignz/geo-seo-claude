/**
 * report-batch.ts -- batch client for POST /report (RUNNER-CONTRACT).
 *
 *   bun scripts/report-batch.ts --input audience.csv --out results.csv --max 25 [--concurrency 3]
 *
 * Reads a CSV (header: contact_id,practice,website,city,state,specialty,...),
 * POSTs one create-report per row, and writes a results CSV
 * (contact_id,status,skip_reason,report_id). Refuses to run without an explicit
 * --max (the hard cap on NEW submissions this run). Idempotent: rows already
 * recorded in the results file are not re-sent, and the API itself dedupes per
 * consumer + contact_id + website domain, so a re-run never re-spends.
 *
 * Env (names only; values live in Pass / Coolify, never in this file):
 *   GEO_REPORT_API_URL    API origin, e.g. https://<api host>
 *   GEO_REPORT_API_TOKEN  bearer token of the report consumer
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export const MAX_CONCURRENCY = 5;
const RESULT_HEADER = ["contact_id", "status", "skip_reason", "report_id"] as const;

export interface ResultRow {
  contact_id: string;
  status: string;
  skip_reason: string;
  report_id: string;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Minimal RFC 4180 parser: quoted fields, doubled quotes, CRLF or LF. */
export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cur);
      cur = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cur);
      cur = "";
      if (row.some((f) => f !== "")) rows.push(row);
      row = [];
    } else cur += ch;
  }
  row.push(cur);
  if (row.some((f) => f !== "")) rows.push(row);
  const header = (rows.shift() ?? []).map((h) => h.trim());
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()])));
}

function csvField(v: string): string {
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function toCsv(rows: ResultRow[]): string {
  return [RESULT_HEADER.join(","), ...rows.map((r) => RESULT_HEADER.map((k) => csvField(r[k])).join(","))].join("\n") + "\n";
}

/** Map an audience row to the POST /report body. Returns null when a required field is missing. */
export function toPayload(row: Record<string, string>, source: "batch" | "cold"): Record<string, string> | null {
  const contact_id = row["contact_id"] ?? "";
  const practice_name = row["practice"] ?? "";
  if (!contact_id || !practice_name) return null;
  const body: Record<string, string> = { contact_id, practice_name, website: row["website"] ?? "", source };
  for (const k of ["city", "state", "specialty"] as const) if (row[k]) body[k] = row[k]!;
  return body;
}

export interface BatchOptions {
  rows: Array<Record<string, string>>;
  prior: ResultRow[];
  max: number;
  concurrency: number;
  source: "batch" | "cold";
  apiUrl: string;
  token: string;
  fetchImpl?: Fetch;
  /** Called with the full result set after every row so progress survives a kill. */
  onProgress?: (all: ResultRow[]) => void;
}

export async function runBatch(o: BatchOptions): Promise<ResultRow[]> {
  const f: Fetch = o.fetchImpl ?? ((url, init) => fetch(url, init));
  const base = o.apiUrl.replace(/\/+$/, "");
  const headers = { authorization: `Bearer ${o.token}`, "content-type": "application/json" };
  const results = new Map<string, ResultRow>(o.prior.map((r) => [r.contact_id, r]));
  // "error" rows (transport/HTTP failure) are retried; every other recorded status is final here.
  const todo = o.rows.filter((r) => {
    const prev = results.get(r["contact_id"] ?? "");
    return !prev || prev.status === "error";
  });
  const batch = todo.slice(0, o.max);
  let next = 0;
  let aborted = false;

  const record = (r: ResultRow) => {
    results.set(r.contact_id, r);
    o.onProgress?.([...results.values()]);
  };

  async function one(row: Record<string, string>): Promise<void> {
    const payload = toPayload(row, o.source);
    const contact_id = row["contact_id"] ?? "";
    if (!payload) return record({ contact_id, status: "skipped", skip_reason: "bad_row", report_id: "" });
    let res: Response;
    try {
      res = await f(`${base}/report`, { method: "POST", headers, body: JSON.stringify(payload) });
    } catch {
      return record({ contact_id, status: "error", skip_reason: "network_error", report_id: "" });
    }
    if (res.status === 401 || res.status === 403) {
      aborted = true; // bad credential: stop the whole run, do not hammer the API
      return record({ contact_id, status: "error", skip_reason: `http_${res.status}`, report_id: "" });
    }
    if (!res.ok) return record({ contact_id, status: "error", skip_reason: `http_${res.status}`, report_id: "" });
    const out = (await res.json()) as { report_id: string; status: string };
    let reason = "";
    if (out.status === "skipped" || out.status === "failed") {
      try {
        const st = await f(`${base}/report/${out.report_id}`, { headers });
        if (st.ok) {
          const j = (await st.json()) as { skip_reason: string | null; error_code: string | null };
          reason = j.skip_reason ?? j.error_code ?? "";
        }
      } catch {
        /* reason stays blank; the report row itself is authoritative */
      }
    }
    record({ contact_id, status: out.status, skip_reason: reason, report_id: out.report_id });
  }

  async function worker(): Promise<void> {
    while (!aborted && next < batch.length) {
      const row = batch[next++]!;
      await one(row);
    }
  }

  await Promise.all(Array.from({ length: Math.min(o.concurrency, batch.length) }, worker));
  return [...results.values()];
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) throw new Error(`unexpected argument: ${a}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
    out[a.slice(2)] = v;
    i++;
  }
  return out;
}

export async function main(argv: string[], env: Record<string, string | undefined>): Promise<number> {
  let args: Record<string, string>;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error(`report-batch: ${(e as Error).message}`);
    return 2;
  }
  const max = Number(args["max"]);
  if (args["max"] === undefined || !Number.isInteger(max) || max < 1) {
    console.error("report-batch: refusing to run without an explicit --max <positive integer> (hard cap on new submissions)");
    return 2;
  }
  const concurrency = args["concurrency"] === undefined ? 3 : Number(args["concurrency"]);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    console.error(`report-batch: --concurrency must be an integer 1..${MAX_CONCURRENCY}`);
    return 2;
  }
  const source = (args["source"] ?? "batch") as "batch" | "cold";
  if (source !== "batch" && source !== "cold") {
    console.error('report-batch: --source must be "batch" or "cold"');
    return 2;
  }
  const input = args["input"];
  const out = args["out"];
  const apiUrl = env["GEO_REPORT_API_URL"];
  const token = env["GEO_REPORT_API_TOKEN"];
  if (!input || !out) {
    console.error("report-batch: --input <csv> and --out <csv> are required");
    return 2;
  }
  if (!apiUrl || !token) {
    console.error("report-batch: GEO_REPORT_API_URL and GEO_REPORT_API_TOKEN must be set");
    return 2;
  }

  const rows = parseCsv(readFileSync(input, "utf8"));
  const prior = existsSync(out)
    ? parseCsv(readFileSync(out, "utf8")).map((r) => ({
        contact_id: r["contact_id"] ?? "",
        status: r["status"] ?? "",
        skip_reason: r["skip_reason"] ?? "",
        report_id: r["report_id"] ?? "",
      }))
    : [];

  const save = (all: ResultRow[]) => {
    writeFileSync(`${out}.tmp`, toCsv(all), "utf8");
    renameSync(`${out}.tmp`, out);
  };
  const all = await runBatch({ rows, prior, max, concurrency, source, apiUrl, token, onProgress: save });
  save(all);
  const errors = all.filter((r) => r.status === "error").length;
  console.log(`report-batch: ${all.length} rows recorded in ${out} (${errors} errors)`);
  return errors > 0 ? 1 : 0;
}

if (process.argv[1]?.endsWith("report-batch.ts")) {
  main(process.argv.slice(2), process.env).then((code) => process.exit(code));
}
