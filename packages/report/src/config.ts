/**
 * @geo/report -- env parsing. Fails fast naming the variable (never the value).
 */

export interface ReportConfig {
  aiGeoUrl: string;
  aiGeoToken: string;
  callbackUrl: string;
  hmacSecret: string;
  landingBase: string;
  publicHost: string;
  concurrency: number;
  maxCostUsd: number;
  estCallCostUsd: number;
  coldDailyCap: number;
  auditTimeoutMs: number;
  leaseSecs: number;
  pollIntervalMs: number;
  expiresInDays: number;
  models: { chatgpt: string; claude: string; perplexity: string };
  ctaUrl: string;
}

function required(env: Record<string, string | undefined>, name: string): string {
  const v = env[name];
  if (v === undefined || v.trim() === "") {
    throw new Error(`@geo/report: ${name} is required but not set (see .env.example)`);
  }
  return v.trim();
}

function num(env: Record<string, string | undefined>, name: string, dflt: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return dflt;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`@geo/report: ${name} must be a positive number`);
  return n;
}

export function loadReportConfig(env: Record<string, string | undefined>): ReportConfig {
  return {
    aiGeoUrl: required(env, "AI_GEO_MCP_URL"),
    aiGeoToken: required(env, "AI_GEO_GATEWAY_TOKEN"),
    callbackUrl: required(env, "REPORT_GHL_CALLBACK_URL"),
    hmacSecret: required(env, "REPORT_HMAC_SECRET"),
    landingBase: required(env, "REPORT_LANDING_BASE"),
    publicHost: required(env, "REPORT_PUBLIC_HOST"),
    concurrency: num(env, "REPORT_CONCURRENCY", 2),
    // Provisional until the pilot measures p95 cost per report.
    maxCostUsd: num(env, "REPORT_MAX_COST_USD", 1.0),
    // Provisional per-call estimate, used only until ai-geo returns cost_usd.
    estCallCostUsd: num(env, "REPORT_EST_CALL_COST_USD", 0.02),
    // Provisional until the pilot.
    coldDailyCap: num(env, "REPORT_COLD_DAILY_CAP", 40),
    auditTimeoutMs: num(env, "REPORT_AUDIT_TIMEOUT_MS", 240_000),
    leaseSecs: num(env, "REPORT_LEASE_SECS", 900),
    pollIntervalMs: num(env, "REPORT_POLL_INTERVAL_MS", 2000),
    expiresInDays: 180,
    models: {
      chatgpt: env["REPORT_MODEL_CHATGPT"]?.trim() || "gpt-5",
      claude: env["REPORT_MODEL_CLAUDE"]?.trim() || "claude-sonnet-4-5",
      perplexity: env["REPORT_MODEL_PERPLEXITY"]?.trim() || "sonar",
    },
    ctaUrl: "https://theleadingpractice.com/schedule?utm_source=geo-report",
  };
}
