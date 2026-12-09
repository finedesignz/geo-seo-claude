/**
 * Completion callback to the GHL inbound webhook. Bounded: 3 attempts with a
 * fixed backoff, then the caller records callback_status=failed. Never a loop.
 * The HMAC header lets our own logs/proxies verify origin; GHL itself cannot.
 */

import { createHmac } from "node:crypto";
import type { ReportConfig } from "./config.js";

export interface CallbackBody {
  contact_id: string;
  report_id: string;
  status: "done" | "skipped" | "failed";
  skip_reason?: string;
  error_code?: string;
  /** Only on status=done. Plaintext token exists nowhere else. */
  token?: string;
  report_url?: string;
  landing_url?: string;
}

export function signBody(secret: string, rawBody: string): string {
  return "sha256=" + createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

export function buildDoneFields(config: ReportConfig, token: string): Pick<CallbackBody, "token" | "report_url" | "landing_url"> {
  return {
    token,
    report_url: `https://${config.publicHost}/r/${token}`,
    landing_url: `${config.landingBase}${config.landingBase.includes("?") ? "&" : "?"}t=${token}`,
  };
}

const BACKOFF_MS = [1000, 3000];

export async function sendCallback(
  config: ReportConfig,
  body: CallbackBody,
  deps: { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {},
): Promise<"sent" | "failed"> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const raw = JSON.stringify(body);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchImpl(config.callbackUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-report-signature": signBody(config.hmacSecret, raw) },
        body: raw,
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return "sent";
    } catch {
      // fall through to the bounded retry
    }
    const wait = BACKOFF_MS[attempt];
    if (wait !== undefined) await sleep(wait);
  }
  return "failed";
}
