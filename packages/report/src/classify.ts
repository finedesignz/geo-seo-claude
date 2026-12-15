/**
 * Deterministic scoring. No LLM.
 *
 * named = domain match OR doctor-name match OR (practice-name match AND the
 * prospect's city appears in the same answer). Short/generic practice names
 * (<= 2 words, or only generic words) need a domain or doctor match.
 * Match evidence (matched_on) comes from the ai-geo server; the city
 * co-occurrence and generic-name policy live here.
 */

import { GENERIC_WORDS, normalizeWords } from "./identity.js";
import { ENGINES, type Engine, type ProbeCell } from "./probes.js";

export interface MatchContext {
  practice: string;
  doctor?: string;
  domain: string;
  city: string;
}

export type NamedVia = "domain" | "doctor" | "practice_city";

export interface ClassifiedCell extends ProbeCell {
  named: boolean;
  via: NamedVia | null;
  /** practice name matched but city absent: counted as not named, flagged for QC. */
  collision_flag: boolean;
}

export function matchTerms(ctx: MatchContext): string[] {
  return [ctx.practice, ...(ctx.doctor ? [ctx.doctor] : []), ctx.domain];
}

export function isShortOrGeneric(practice: string): boolean {
  const words = normalizeWords(practice);
  if (words.length <= 2) return true;
  return words.every((w) => GENERIC_WORDS.has(w));
}

function norm(s: string): string {
  return normalizeWords(s).join(" ");
}

function hit(matchedOn: string[], term: string): boolean {
  const t = norm(term);
  return matchedOn.some((m) => norm(m) === t);
}

function containsPhrase(text: string, phrase: string): boolean {
  const p = norm(phrase);
  return p !== "" && ` ${norm(text)} `.includes(` ${p} `);
}

export function classifyCell(cell: ProbeCell, ctx: MatchContext): ClassifiedCell {
  const domainHit = hit(cell.matched_on, ctx.domain);
  const doctorHit = ctx.doctor ? hit(cell.matched_on, ctx.doctor) : false;
  const practiceHit = hit(cell.matched_on, ctx.practice);

  let via: NamedVia | null = null;
  let collision = false;
  if (domainHit) via = "domain";
  else if (doctorHit) via = "doctor";
  else if (practiceHit && !isShortOrGeneric(ctx.practice)) {
    if (containsPhrase(cell.response_text, ctx.city)) via = "practice_city";
    else collision = true;
  } else if (practiceHit) {
    collision = true; // short/generic name without domain or doctor evidence
  }
  return { ...cell, named: via !== null, via, collision_flag: collision };
}

export interface Score {
  cells: ClassifiedCell[];
  total_named: number;
  total: number;
  per_engine: Record<Engine, { named: number; of: number }>;
}

export function scoreCells(cells: ProbeCell[], ctx: MatchContext): Score {
  const classified = cells.map((c) => classifyCell(c, ctx));
  const per_engine = {} as Score["per_engine"];
  for (const e of ENGINES) {
    const mine = classified.filter((c) => c.engine === e);
    per_engine[e] = { named: mine.filter((c) => c.named).length, of: mine.length };
  }
  return {
    cells: classified,
    total_named: classified.filter((c) => c.named).length,
    total: classified.length,
    per_engine,
  };
}

// ---------------------------------------------------------------------------
// "Also named": business names verbatim in >= 2 answers
// ---------------------------------------------------------------------------

const NAME_KEYWORD = "(?:Chiropractic|Chiropractor|Chiropractors|Clinic|Center|Centre|Health|Wellness|Spine|Associates|Group|Practice)";
// "." is not a name character. Including it made "Northwest Chiropractic. Also Quest..."
// one token, so the first name never reached the two-answer threshold.
const NAME_RE = new RegExp(
  `\\b((?:[A-Z][A-Za-z0-9'-]*\\s+){1,5}${NAME_KEYWORD}(?:\\s+&\\s+[A-Z][A-Za-z0-9-]*)*)\\b`,
  "g",
);
const LEADING_STOP = new Set(["The", "A", "An", "Best", "Top", "Our", "Local", "Find", "Well", "Several", "Many", "These", "Other", "Also", "Try"]);

function cleanName(raw: string): string {
  const words = raw.replace(/\s+/g, " ").trim().split(" ");
  while (words.length > 0 && LEADING_STOP.has(words[0]!)) words.shift();
  return words.join(" ");
}

export function extractCompetitors(cells: ProbeCell[], ctx: MatchContext, limit = 5): Array<{ name: string; answers: number }> {
  const counts = new Map<string, Set<number>>();
  cells.forEach((cell, i) => {
    for (const m of cell.response_text.matchAll(NAME_RE)) {
      const name = cleanName(m[1]!);
      if (name === "") continue;
      const distinctive = normalizeWords(name).filter((w) => !GENERIC_WORDS.has(w));
      if (distinctive.length === 0) continue; // only generic words
      const key = name;
      (counts.get(key) ?? counts.set(key, new Set()).get(key)!).add(i);
    }
  });

  const prospect = [norm(ctx.practice), norm(ctx.domain.replace(/\.[a-z.]+$/i, ""))].filter(Boolean);
  return [...counts.entries()]
    .filter(([, set]) => set.size >= 2)
    .filter(([name]) => {
      const n = norm(name);
      return !prospect.some((p) => n.includes(p) || p.includes(n));
    })
    .map(([name, set]) => ({ name, answers: set.size }))
    .sort((a, b) => b.answers - a.answers || a.name.localeCompare(b.name))
    .slice(0, limit);
}
