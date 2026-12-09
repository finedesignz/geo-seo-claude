import { describe, it, expect } from "vitest";
import { scoreCells } from "../classify.js";
import { assertClean, excerpt, homepageBox, renderReport, RenderError, toAscii, type RenderInput } from "../render.js";
import { cell, findings } from "./fixtures.js";

const ctx = { practice: "Quest Chiropractic & Acupuncture", domain: "questchiro.com", city: "Itasca" };

function input(over: Partial<RenderInput> = {}, cells = [
  cell("chatgpt", "Quest Chiropractic & Acupuncture, Itasca - 100% of reviews #1 “great” café", [ctx.practice]),
  cell("claude", "Other Clinic", []),
  cell("perplexity", "questchiro.com", [ctx.domain]),
]): RenderInput {
  return {
    practice: ctx.practice,
    city: "Itasca",
    state: "IL",
    specialtyDefaulted: true,
    dateIso: "2026-12-09T15:00:00Z",
    score: scoreCells(cells, ctx),
    competitors: [{ name: "Northwest Chiropractic", answers: 2 }],
    homepage: homepageBox(findings),
    ctaUrl: "https://theleadingpractice.com/schedule?utm_source=geo-report",
    confirmedByRerun: false,
    ...over,
  };
}

describe("renderReport", () => {
  const html = renderReport(input());

  it("headline is raw counts with the dated sentence", () => {
    expect(html).toContain("ChatGPT, Claude and Perplexity named Quest Chiropractic &amp; Acupuncture in 2 of 3 answers on December 9, 2026");
  });

  it("has per-engine tiles, the single CTA, the method note and the homepage box", () => {
    expect(html).toContain("1 of 1");
    expect(html).toContain("Book a free 15-minute walkthrough");
    expect(html).toContain("AIVisibilityPro is how we improve this.");
    expect(html).toContain("AI answers vary from run to run");
    expect(html).toContain("not a ranking, not a guarantee and not a prediction");
    expect(html).toContain("ClaudeBot (Claude): Blocked");
    expect(html).toContain("llms.txt file: not found");
    expect(html).toContain("Businesses named most often in these answers");
  });

  it("is noindex, no-referrer, self-contained and uses the brand tokens", () => {
    expect(html).toContain('name="robots" content="noindex, nofollow"');
    expect(html).toContain('name="referrer" content="no-referrer"');
    expect(html).not.toMatch(/(src|href)="https?:\/\/(?!theleadingpractice\.com)/);
    expect(html).toContain("#23527B");
    expect(html).toContain("#F26B1D");
    expect(html).toContain("Bitter");
    expect(html).toContain("Source Sans 3");
  });

  it("forbidden-phrase scan: ASCII only, no percent, no ranked #, invisible, go. url, Gemini, (R)", () => {
    expect(html).toMatch(/^[\x00-\x7F]*$/);
    expect(html).not.toContain("%");
    expect(html).not.toMatch(/ranked #/i);
    expect(html).not.toMatch(/invisible/i);
    expect(html).not.toMatch(/go\.theleadingpractice\.com/);
    expect(html).not.toMatch(/gemini/i);
    expect(html).not.toMatch(/AIVisibilityPro\s*\(R\)|&reg;/);
    expect(html).toContain("AIVisibilityPro");
  });

  it("answer excerpts are ASCII-fied and percent/hash rewritten", () => {
    expect(html).toContain("100 percent of reviews No. 1");
    expect(html).toContain("&quot;great&quot; cafe");
  });

  it("zero-mention page says not named and notes the confirm round", () => {
    const zero = renderReport(input({ confirmedByRerun: true }, [cell("chatgpt", "Other", []), cell("claude", "Other", []), cell("perplexity", "Other", [])]));
    expect(zero).toContain("was not named in any of the 3 answers");
    expect(zero).toContain("second time to confirm");
  });

  it("escapes HTML in practice names and answers", () => {
    const x = renderReport(input({ practice: "<b>Bad</b> Chiro" }, [cell("chatgpt", "<script>alert(1)</script>", [])]));
    expect(x).not.toContain("<script>alert");
    expect(x).toContain("&lt;b&gt;Bad&lt;/b&gt;");
  });
});

describe("renderReport forbidden-word scope", () => {
  it("an AI answer, competitor or practice containing a banned word does not fail the report", () => {
    const x = renderReport(
      input({ practice: "Gemini Chiropractic", competitors: [{ name: "Invisible Spine Gemini", answers: 2 }] }, [
        cell("chatgpt", "Gemini says they are invisible, ranked #1 at 100%", []),
        cell("claude", "Other", []),
        cell("perplexity", "Other", []),
      ]),
    );
    expect(x).toContain("Invisible Spine Gemini");
    expect(x).toMatch(/Gemini says they are invisible/);
  });
});

describe("helpers", () => {
  it("toAscii transliterates punctuation and strips accents", () => {
    expect(toAscii("‘a’ — café…")).toBe("'a' - cafe...");
  });
  it("excerpt clips at a word boundary with an ellipsis", () => {
    const e = excerpt("word ".repeat(200), 50);
    expect(e.length).toBeLessThanOrEqual(53);
    expect(e.endsWith("...")).toBe(true);
  });
  it("assertClean throws a RenderError on forbidden content", () => {
    expect(() => assertClean("<p>ranked #1</p>")).toThrow(RenderError);
    expect(() => assertClean("<p>AIVisibilityPro(R)</p>")).toThrow(RenderError);
  });
});
