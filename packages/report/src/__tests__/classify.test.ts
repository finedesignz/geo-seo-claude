import { describe, it, expect } from "vitest";
import { classifyCell, extractCompetitors, isShortOrGeneric, matchTerms, scoreCells } from "../classify.js";
import { cell } from "./fixtures.js";

const ctx = { practice: "Quest Chiropractic & Acupuncture", doctor: "Eldon Meeks", domain: "questchiro.com", city: "Itasca" };

describe("classifyCell", () => {
  it("domain match counts as named", () => {
    const r = classifyCell(cell("chatgpt", "See questchiro.com", ["questchiro.com"]), ctx);
    expect(r).toMatchObject({ named: true, via: "domain" });
  });

  it("doctor match counts as named", () => {
    const r = classifyCell(cell("claude", "Dr. Eldon Meeks is well reviewed", ["Eldon Meeks"]), ctx);
    expect(r).toMatchObject({ named: true, via: "doctor" });
  });

  it("practice name + city in the same answer counts", () => {
    const r = classifyCell(cell("perplexity", "Quest Chiropractic & Acupuncture - 550 E Devon Ave, Itasca", [ctx.practice]), ctx);
    expect(r).toMatchObject({ named: true, via: "practice_city" });
  });

  it("name collision: practice name without the city is NOT named and is flagged", () => {
    const r = classifyCell(cell("chatgpt", "Quest Chiropractic & Acupuncture in Tulsa is popular", [ctx.practice]), ctx);
    expect(r).toMatchObject({ named: false, collision_flag: true });
  });

  it("no match -> not named, not flagged", () => {
    expect(classifyCell(cell("chatgpt", "Other Clinic", []), ctx)).toMatchObject({ named: false, collision_flag: false });
  });

  it("short/generic practice name needs domain or doctor even with the city present", () => {
    const short = { practice: "Smith Chiropractic", domain: "smithchiro.com", city: "Itasca" };
    expect(isShortOrGeneric(short.practice)).toBe(true);
    const r = classifyCell(cell("chatgpt", "Smith Chiropractic in Itasca", [short.practice]), short);
    expect(r).toMatchObject({ named: false, collision_flag: true });
    const d = classifyCell(cell("chatgpt", "smithchiro.com", [short.domain]), short);
    expect(d.named).toBe(true);
  });

  it("an all-generic name is generic", () => {
    expect(isShortOrGeneric("Family Chiropractic Health Center")).toBe(true);
    expect(isShortOrGeneric("Quest Chiropractic & Acupuncture")).toBe(false);
  });
});

describe("scoreCells", () => {
  it("counts per engine and in total", () => {
    const cells = [
      cell("chatgpt", "questchiro.com", ["questchiro.com"]),
      cell("chatgpt", "none", []),
      cell("claude", "questchiro.com", ["questchiro.com"]),
      cell("perplexity", "none", []),
    ];
    const s = scoreCells(cells, ctx);
    expect(s.total_named).toBe(2);
    expect(s.total).toBe(4);
    expect(s.per_engine.chatgpt).toEqual({ named: 1, of: 2 });
    expect(s.per_engine.perplexity).toEqual({ named: 0, of: 1 });
  });

  it("matchTerms lists practice, doctor, domain", () => {
    expect(matchTerms(ctx)).toEqual([ctx.practice, "Eldon Meeks", "questchiro.com"]);
    expect(matchTerms({ ...ctx, doctor: undefined })).toEqual([ctx.practice, "questchiro.com"]);
  });
});

describe("extractCompetitors", () => {
  const text = "Top picks: Itasca Health & Chiropractic and Northwest Chiropractic. Also Quest Chiropractic & Acupuncture.";
  const cells = [
    cell("chatgpt", text, []),
    cell("claude", "Well-reviewed: Northwest Chiropractic, Itasca Health & Chiropractic.", []),
    cell("perplexity", "Try Lakeside Wellness Center once.", []),
  ];

  it("returns names verbatim in >= 2 answers, excludes the prospect and one-offs", () => {
    const names = extractCompetitors(cells, ctx).map((c) => c.name);
    expect(names).toContain("Northwest Chiropractic");
    expect(names).toContain("Itasca Health & Chiropractic");
    expect(names).not.toContain("Lakeside Wellness Center"); // one answer only
    expect(names.some((n) => n.includes("Quest"))).toBe(false); // the prospect
  });

  it("never returns generic-only phrases", () => {
    const g = [cell("chatgpt", "A Chiropractic Clinic is good.", []), cell("claude", "A Chiropractic Clinic is good.", [])];
    expect(extractCompetitors(g, ctx)).toEqual([]);
  });
});
