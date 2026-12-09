/**
 * Homepage facts used for identity and location checks. Pure functions over the
 * fetched HTML -- no network, no LLM.
 */

export interface HomepageFacts {
  title: string;
  names: string[];
  phones: string[];
  cities: string[];
  regions: string[];
  wordCount: number;
  text: string;
}

const LD_JSON = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;

function visibleText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function walk(node: unknown, visit: (o: Record<string, unknown>) => void): void {
  if (Array.isArray(node)) {
    for (const n of node) walk(n, visit);
    return;
  }
  if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    visit(o);
    for (const v of Object.values(o)) walk(v, visit);
  }
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

export function extractHomepageFacts(html: string): HomepageFacts {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").replace(/\s+/g, " ").trim();
  const names = new Set<string>();
  const phones = new Set<string>();
  const cities = new Set<string>();
  const regions = new Set<string>();

  for (const m of html.matchAll(LD_JSON)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(m[1]!);
    } catch {
      continue; // malformed JSON-LD contributes nothing
    }
    walk(parsed, (o) => {
      const name = str(o["name"]);
      if (name && (o["telephone"] || o["address"] || o["@type"])) names.add(name);
      const tel = str(o["telephone"]);
      if (tel) phones.add(tel);
      const city = str(o["addressLocality"]);
      if (city) cities.add(city);
      const region = str(o["addressRegion"]);
      if (region) regions.add(region);
    });
  }

  const text = visibleText(html);
  return {
    title,
    names: [...names],
    phones: [...phones],
    cities: [...cities],
    regions: [...regions],
    wordCount: text === "" ? 0 : text.split(" ").length,
    text,
  };
}
