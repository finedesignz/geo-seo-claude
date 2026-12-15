import type { FetchResult } from "@geo/core";
import type { FindingsShape, Report } from "@geo/db";
import type { ReportConfig } from "../config.js";
import type { Asker, ProbeCell } from "../probes.js";

export const config: ReportConfig = {
  aiGeoUrl: "https://ai-geo.test/mcp",
  aiGeoToken: "tok",
  callbackUrl: "https://hooks.test/cb",
  hmacSecret: "secret",
  landingBase: "https://theleadingpractice.com/ai-visibility-report/",
  publicHost: "reports.test",
  concurrency: 1,
  maxCostUsd: 1,
  estCallCostUsd: 0.02,
  coldDailyCap: 2,
  auditTimeoutMs: 1000,
  leaseSecs: 60,
  pollIntervalMs: 10,
  expiresInDays: 180,
  models: { chatgpt: "gpt-5", claude: "claude-sonnet-4-5", perplexity: "sonar" },
  ctaUrl: "https://theleadingpractice.com/schedule?utm_source=geo-report",
};

const FILLER = "We provide gentle spinal care for families and athletes in the community. ".repeat(20);

export function homepageHtml(over: { name?: string; city?: string; phone?: string; extra?: string } = {}): string {
  const name = over.name ?? "Quest Chiropractic & Acupuncture";
  const city = over.city ?? "Itasca";
  const phone = over.phone ?? "630-555-0142";
  return `<html><head><title>${name} | ${city}, IL</title>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Chiropractor","name":"${name}","telephone":"${phone}","address":{"@type":"PostalAddress","addressLocality":"${city}","addressRegion":"IL"}}</script>
</head><body><h1>${name}</h1><p>${FILLER}</p>${over.extra ?? ""}</body></html>`;
}

export function okFetch(html: string, url = "https://www.questchiro.com/"): FetchResult {
  return { url, status: 200, headers: {}, body: html, redirectChain: [] };
}

export function makeReport(overAll: Partial<Report> & { inputs?: Record<string, unknown> } = {}): Report {
  const { inputs: inputsOver, ...over } = overAll;
  return {
    id: "11111111-1111-1111-1111-111111111111",
    consumerId: "tlp",
    contactId: "c1",
    domain: "questchiro.com",
    domainHash: "h",
    source: "batch",
    tokenHash: null,
    status: "running",
    skipReason: null,
    errorCode: null,
    auditJobId: null,
    inputs: {
      practice_name: "Quest Chiropractic & Acupuncture",
      website: "https://www.questchiro.com/",
      city: "Itasca",
      state: "IL",
      phone: "(630) 555-0142",
      ...(inputsOver ?? {}),
    },
    probes: null,
    html: null,
    history: [],
    forceReason: null,
    attempts: 1,
    leaseToken: "22222222-2222-2222-2222-222222222222",
    callbackStatus: null,
    createdAt: new Date("2026-12-09T00:00:00Z"),
    startedAt: null,
    finishedAt: null,
    expiresAt: null,
    ...over,
  } as Report;
}

export const findings: FindingsShape = {
  robots: {
    url: "https://www.questchiro.com/robots.txt",
    exists: true,
    content: "",
    aiCrawlerStatus: {
      GPTBot: "ALLOWED",
      ClaudeBot: "BLOCKED",
      PerplexityBot: "NOT_MENTIONED",
      GoogleBot: "ALLOWED",
      BingBot: "ALLOWED",
    },
    sitemaps: [],
    errors: [],
  },
  rendering: { rendering: "ssr", confidence: 0.9, signals: [], wordCount: 500, scriptCount: 3, errors: [] },
  schemaTemplate: { templates: [], detected: [{ type: "Chiropractor", raw: "" }], errors: [] },
};

/** Asker returning a fixed text per engine; matched_on is computed like the fixed server would. */
export function fakeAsker(textFor: (engine: string, prompt: string) => string, terms: { practice: string; domain: string; doctor?: string }): Asker & { calls: number } {
  const asker = {
    calls: 0,
    async ask(engine: string, prompt: string, matchTerms: string[]) {
      asker.calls++;
      const text = textFor(engine, prompt);
      const matched = matchTerms.filter((t) => text.toLowerCase().includes(t.toLowerCase()));
      return { response_text: text, matched_on: matched };
    },
  };
  return asker as Asker & { calls: number };
}

export function cell(engine: "chatgpt" | "claude" | "perplexity", text: string, matched_on: string[], prompt = "Who is the best chiropractor in Itasca, IL?"): ProbeCell {
  return { engine, prompt, response_text: text, matched_on };
}
