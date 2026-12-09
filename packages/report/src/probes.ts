/**
 * Probes: 5 local prompts x 3 web-grounded engines through the ai-geo MCP
 * server (Streamable HTTP, X-Gateway-Token).
 *
 * UPSTREAM CONTRACT (pending fix, ticket 2a3f9c72-8306-4d0d-a92e-62d276d46ef9):
 * this file codes against the FIXED ai-geo ask tools --
 *   args:   { user_prompt, model_name, web_search: true, match_terms: string[] }
 *   result: { response_text (final answer only), matched_on: string[], cost_usd?: number }
 * Everything that depends on that contract is in this one module. A response
 * that does not match it fails the probe (ai_geo_contract_mismatch); there is
 * no scrubber, no re-parse and no fallback engine.
 */

import type { ReportConfig } from "./config.js";

export type Engine = "chatgpt" | "claude" | "perplexity";
export const ENGINES: Engine[] = ["chatgpt", "claude", "perplexity"];

export interface AskResult {
  response_text: string;
  matched_on: string[];
  cost_usd?: number;
}

export interface Asker {
  ask(engine: Engine, prompt: string, matchTerms: string[]): Promise<AskResult>;
}

export class ProbeError extends Error {
  readonly code = "probe_error";
}
export class CostCeilingError extends Error {
  readonly code = "cost_ceiling";
}

/** 5 local-intent prompts, verbatim in the report. Chiropractic only. */
export function buildPrompts(city: string, state: string): string[] {
  const loc = `${city}, ${state}`;
  return [
    `Who is the best chiropractor in ${loc}?`,
    `Best chiropractor for sports injuries near ${loc}?`,
    `Chiropractor near ${loc} who treats car accident injuries?`,
    `Who is a good chiropractor for neck and back pain in ${loc}?`,
    `Which chiropractors in ${loc} are accepting new patients?`,
  ];
}

export class CostMeter {
  spent = 0;
  constructor(
    private readonly maxUsd: number,
    private readonly estUsd: number,
  ) {}

  reserve(): void {
    if (this.spent + this.estUsd > this.maxUsd + 1e-9) {
      throw new CostCeilingError(`report cost ceiling ${this.maxUsd} USD reached`);
    }
    this.spent += this.estUsd;
  }

  settle(actualUsd: number | undefined): void {
    if (actualUsd !== undefined) this.spent += actualUsd - this.estUsd;
  }
}

export interface ProbeCell {
  prompt: string;
  engine: Engine;
  response_text: string;
  matched_on: string[];
}

export interface ProbePass {
  cells: ProbeCell[];
  ms: number;
}

/** One pass: all prompts x engines in parallel. Any failure fails the pass. */
export async function runPass(
  asker: Asker,
  prompts: string[],
  matchTerms: string[],
  meter: CostMeter,
): Promise<ProbePass> {
  const started = Date.now();
  const jobs: Array<{ prompt: string; engine: Engine }> = [];
  for (const prompt of prompts) for (const engine of ENGINES) jobs.push({ prompt, engine });
  for (let i = 0; i < jobs.length; i++) meter.reserve(); // reserve all up front: nothing launches over budget

  const cells = await Promise.all(
    jobs.map(async ({ prompt, engine }) => {
      let res: AskResult;
      try {
        res = await asker.ask(engine, prompt, matchTerms);
      } catch (err) {
        throw new ProbeError(`${engine} ask failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      meter.settle(res.cost_usd);
      return { prompt, engine, response_text: res.response_text, matched_on: res.matched_on };
    }),
  );
  return { cells, ms: Date.now() - started };
}

// ---------------------------------------------------------------------------
// MCP over Streamable HTTP (JSON-RPC), no SDK dependency
// ---------------------------------------------------------------------------

function parseRpcBody(contentType: string, text: string): { result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: { message?: string } } {
  if (contentType.includes("text/event-stream")) {
    const dataLines = text.split("\n").filter((l) => l.startsWith("data:"));
    const last = dataLines[dataLines.length - 1];
    if (!last) throw new Error("empty event stream");
    return JSON.parse(last.slice(5).trim());
  }
  return JSON.parse(text);
}

export function createMcpAsker(config: ReportConfig, fetchImpl: typeof fetch = fetch): Asker {
  let sessionId: string | undefined;
  let initialized: Promise<void> | undefined;
  let nextId = 1;

  const headers = (): Record<string, string> => ({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-gateway-token": config.aiGeoToken,
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  });

  async function rpc(method: string, params: unknown, isNotification = false): Promise<Response> {
    const body = isNotification
      ? { jsonrpc: "2.0", method, params }
      : { jsonrpc: "2.0", id: nextId++, method, params };
    const res = await fetchImpl(config.aiGeoUrl, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`ai-geo HTTP ${res.status}`);
    return res;
  }

  function init(): Promise<void> {
    initialized ??= (async () => {
      const res = await rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "geo-report", version: "0.1.0" },
      });
      sessionId = res.headers.get("mcp-session-id") ?? undefined;
      await res.text();
      await rpc("notifications/initialized", {}, true).then((r) => r.text());
    })();
    return initialized;
  }

  return {
    async ask(engine, prompt, matchTerms) {
      await init();
      const res = await rpc("tools/call", {
        name: `visibility_ask_${engine}`,
        arguments: {
          user_prompt: prompt,
          model_name: config.models[engine],
          web_search: true,
          match_terms: matchTerms,
        },
      });
      const parsed = parseRpcBody(res.headers.get("content-type") ?? "", await res.text());
      if (parsed.error) throw new Error(parsed.error.message ?? "rpc error");
      const text = parsed.result?.content?.[0]?.text ?? "";
      if (parsed.result?.isError) throw new Error(text.slice(0, 200));
      const out = JSON.parse(text) as Partial<AskResult>;
      if (typeof out.response_text !== "string" || !Array.isArray(out.matched_on)) {
        throw new Error("ai_geo_contract_mismatch: expected response_text and matched_on[]");
      }
      return {
        response_text: out.response_text,
        matched_on: out.matched_on.filter((m): m is string => typeof m === "string"),
        cost_usd: typeof out.cost_usd === "number" ? out.cost_usd : undefined,
      };
    },
  };
}
