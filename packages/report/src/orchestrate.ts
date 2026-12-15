/**
 * One report job: skip checks -> homepage audit -> location/specialty ->
 * probes (+ zero-mention confirm pass) -> deterministic scoring -> render.
 *
 * Any skip or failure is terminal with a reason. There is no degraded report,
 * no fallback engine and no retry-with-a-different-method.
 */

import { createHash } from "node:crypto";
import type { Fetcher } from "@geo/core";
import type { Report } from "@geo/db";
import { AuditError, type AuditResult } from "./audit.js";
import { extractHomepageFacts } from "./homepage.js";
import { scoreCells, extractCompetitors, matchTerms, type MatchContext } from "./classify.js";
import type { ReportConfig } from "./config.js";
import {
  checkFetched,
  checkIdentity,
  checkPreFetch,
  resolveLocation,
  resolveSpecialty,
  type ReportInputs,
  type SkipReason,
} from "./identity.js";
import { buildPrompts, CostCeilingError, CostMeter, ProbeError, runPass, type Asker } from "./probes.js";
import { homepageBox, renderReport, RenderError } from "./render.js";

export interface Deps {
  config: ReportConfig;
  fetcher: Fetcher;
  audit(args: { url: string; normalizedUrl: string; urlHash: string }): Promise<AuditResult>;
  asker: Asker;
  /** Cold reports created in the last 24h before this one (cap_reached input). */
  coldBefore(report: Report): Promise<number>;
  now(): Date;
}

export type Outcome =
  | { kind: "skip"; reason: SkipReason; probes?: unknown }
  | { kind: "fail"; code: string; message: string; probes?: unknown }
  | { kind: "done"; html: string; probes: unknown };

export async function orchestrate(report: Report, deps: Deps): Promise<Outcome> {
  const { config } = deps;
  const inputs = report.inputs as unknown as ReportInputs;
  const timings: Record<string, number> = {};
  const time = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      timings[label] = Date.now() - t;
    }
  };

  try {
    if (report.source === "cold" && (await deps.coldBefore(report)) >= config.coldDailyCap) {
      return { kind: "skip", reason: "cap_reached" };
    }

    const pre = checkPreFetch(inputs, report.domain);
    if (pre) return { kind: "skip", reason: pre };

    const rawSite = inputs.website.trim();
    const url = /^https?:\/\//i.test(rawSite) ? rawSite : `https://${rawSite}`;
    const home = await time("fetch_ms", () => deps.fetcher(url));
    const facts = extractHomepageFacts(home.body);
    const siteSkip = checkFetched(home, report.domain, facts);
    if (siteSkip) return { kind: "skip", reason: siteSkip };
    if (!checkIdentity(inputs, facts)) return { kind: "skip", reason: "identity_mismatch" };

    const loc = resolveLocation(inputs, facts);
    if ("skip" in loc) return { kind: "skip", reason: loc.skip };
    const spec = resolveSpecialty(inputs);
    if ("skip" in spec) return { kind: "skip", reason: spec.skip };

    const origin = new URL(url).origin + "/";
    const urlHash = createHash("sha256").update(origin, "utf8").digest("hex");
    const audit = await time("audit_ms", () => deps.audit({ url: origin, normalizedUrl: origin, urlHash }));

    const ctx: MatchContext = {
      practice: inputs.practice_name,
      doctor: inputs.doctor_name?.trim() || undefined,
      domain: report.domain,
      city: loc.city,
    };
    const terms = matchTerms(ctx);
    const prompts = buildPrompts(loc.city, loc.state);
    const meter = new CostMeter(config.maxCostUsd, config.estCallCostUsd);

    const pass1 = await runPass(deps.asker, prompts, terms, meter);
    const score1 = scoreCells(pass1.cells, ctx);
    const passes = [{ ms: pass1.ms, named: score1.total_named }];
    let confirmed = false;
    let probeMs = pass1.ms;

    const probesRecord = (extra: Record<string, unknown> = {}) => ({
      inputs_source: { location: loc.source, specialty_defaulted: spec.defaulted },
      location: { city: loc.city, state: loc.state },
      audit_job_id: audit.auditJobId,
      timings: { ...timings, probe_ms: probeMs },
      cost_usd: Number(meter.spent.toFixed(4)),
      passes,
      cells: score1.cells,
      ...extra,
    });

    if (score1.total_named === 0) {
      // Zero-mention confirm pass: a second identical round must also be zero.
      const pass2 = await runPass(deps.asker, prompts, terms, meter);
      const score2 = scoreCells(pass2.cells, ctx);
      passes.push({ ms: pass2.ms, named: score2.total_named });
      probeMs += pass2.ms;
      if (score2.total_named > 0) {
        return { kind: "skip", reason: "probes_inconclusive", probes: probesRecord({ pass2_cells: score2.cells }) };
      }
      confirmed = true;
    }

    const competitors = extractCompetitors(pass1.cells, ctx);
    const html = await time("render_ms", async () =>
      renderReport({
        practice: inputs.practice_name,
        city: loc.city,
        state: loc.state,
        specialtyDefaulted: spec.defaulted,
        dateIso: deps.now().toISOString(),
        score: score1,
        competitors,
        homepage: homepageBox(audit.findings),
        ctaUrl: config.ctaUrl,
        confirmedByRerun: confirmed,
      }),
    );

    return { kind: "done", html, probes: probesRecord({ competitors, confirmed_by_rerun: confirmed }) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof AuditError || err instanceof ProbeError || err instanceof CostCeilingError || err instanceof RenderError) {
      return { kind: "fail", code: err.code, message, probes: { timings } };
    }
    return { kind: "fail", code: "unexpected_error", message, probes: { timings } };
  }
}
