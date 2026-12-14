import { describe, it, expect, vi } from "vitest";
import { buildPrompts, CostCeilingError, CostMeter, createMcpAsker } from "../probes.js";
import { config } from "./fixtures.js";

describe("prompts and cost meter", () => {
  it("5 local prompts, city and state verbatim", () => {
    const p = buildPrompts("Itasca", "IL");
    expect(p).toHaveLength(5);
    expect(p[0]).toBe("Who is the best chiropractor in Itasca, IL?");
    expect(p.every((x) => x.includes("Itasca, IL"))).toBe(true);
  });

  it("meter reserves the estimate, settles to the actual, and errors over the ceiling", () => {
    const m = new CostMeter(0.05, 0.02);
    m.reserve();
    m.settle(0.01);
    expect(m.spent).toBeCloseTo(0.01);
    m.reserve();
    m.reserve();
    expect(() => m.reserve()).toThrow(CostCeilingError);
  });
});

function rpcResponse(result: unknown, kind: "json" | "sse" = "json", headers: Record<string, string> = {}) {
  const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, result });
  return new Response(kind === "json" ? payload : `event: message\ndata: ${payload}\n\n`, {
    status: 200,
    headers: { "content-type": kind === "json" ? "application/json" : "text/event-stream", ...headers },
  });
}

describe("createMcpAsker (fixed ai-geo contract)", () => {
  const toolResult = (o: unknown) => ({ content: [{ type: "text", text: JSON.stringify(o) }] });

  it("initializes once, sends the gateway token, calls visibility_ask_<engine> with match_terms", async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(rpcResponse({}, "json", { "mcp-session-id": "S1" }))
      .mockResolvedValueOnce(new Response("", { status: 202 }))
      // A fresh Response per call: fetch never reuses a body, and mockResolvedValue would.
      .mockImplementation(() =>
        Promise.resolve(rpcResponse(toolResult({ response_text: "ans", matched_on: ["a.com"], cost_usd: 0.01 }), "sse")),
      );
    const asker = createMcpAsker(config, f as never);
    const a = await asker.ask("chatgpt", "q", ["Practice", "a.com"]);
    await asker.ask("claude", "q", ["Practice"]);
    expect(a).toEqual({ response_text: "ans", matched_on: ["a.com"], cost_usd: 0.01 });
    expect(f).toHaveBeenCalledTimes(4); // initialize, initialized, 2 tool calls
    const call = f.mock.calls[2]!;
    expect((call[1].headers as Record<string, string>)["x-gateway-token"]).toBe("tok");
    expect((call[1].headers as Record<string, string>)["mcp-session-id"]).toBe("S1");
    const sent = JSON.parse(call[1].body as string);
    expect(sent.params.name).toBe("visibility_ask_chatgpt");
    expect(sent.params.arguments).toMatchObject({ user_prompt: "q", model_name: "gpt-5", web_search: true, match_terms: ["Practice", "a.com"] });
  });

  it("a response without matched_on[] (unfixed upstream contract) fails loudly", async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(rpcResponse({}))
      .mockResolvedValueOnce(new Response("", { status: 202 }))
      .mockResolvedValue(rpcResponse(toolResult({ response_text: "ans", mentioned: true })));
    await expect(createMcpAsker(config, f as never).ask("chatgpt", "q", ["x"])).rejects.toThrow(/ai_geo_contract_mismatch/);
  });

  it("tool isError and HTTP errors throw", async () => {
    const bad = vi.fn().mockResolvedValue(new Response("no", { status: 502 }));
    await expect(createMcpAsker(config, bad as never).ask("claude", "q", [])).rejects.toThrow(/HTTP 502/);
  });
});
