/**
 * Deterministic HTML renderer. No LLM text, no composite score, ASCII only,
 * no third-party assets, no percent figures. Every number comes from the
 * scored probe data or the homepage audit findings.
 *
 * Note: templates/geo-report-template.html is the legacy pandoc "GEO score"
 * report (cover score badge); this report deliberately has no composite score,
 * so it uses its own self-contained template with the TLP brand tokens.
 */

import type { FindingsShape } from "@geo/db";
import type { Score } from "./classify.js";
import { ENGINES, type Engine } from "./probes.js";

export class RenderError extends Error {
  readonly code = "render_error";
}

const ENGINE_LABEL: Record<Engine, string> = { chatgpt: "ChatGPT", claude: "Claude", perplexity: "Perplexity" };

export interface HomepageBox {
  crawlers: Array<{ name: string; status: string }>;
  rendering: string;
  structuredTypes: string[];
  llmsTxt: boolean;
}

export interface RenderInput {
  practice: string;
  city: string;
  state: string;
  specialtyDefaulted: boolean;
  dateIso: string;
  score: Score;
  competitors: Array<{ name: string; answers: number }>;
  homepage: HomepageBox;
  ctaUrl: string;
  confirmedByRerun: boolean;
}

/** ASCII-only: transliterate common punctuation, strip accents, drop the rest. */
export function toAscii(s: string): string {
  return s
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”‟]/g, '"')
    .replace(/[–—−]/g, "-")
    .replace(/…/g, "...")
    .replace(/[   ]/g, " ")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\x20-\x7E\n]/g, "");
}

function esc(s: string): string {
  return toAscii(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Quoted answer excerpt: clipped, with characters the report never prints rewritten. */
export function excerpt(text: string, max = 280): string {
  const flat = toAscii(text).replace(/\s+/g, " ").replace(/%/g, " percent").replace(/#/g, "No. ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), 1)).trimEnd() + "...";
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}

function crawlerLabel(status: string): string {
  switch (status) {
    case "ALLOWED":
    case "ALLOWED_BY_DEFAULT":
    case "NOT_MENTIONED":
    case "NO_ROBOTS_TXT":
      return "Not blocked";
    case "PARTIALLY_BLOCKED":
      return "Partly blocked";
    default:
      return "Blocked";
  }
}

export function homepageBox(findings: FindingsShape): HomepageBox {
  const status = findings.robots?.aiCrawlerStatus;
  const names: Array<[string, "GPTBot" | "ClaudeBot" | "PerplexityBot"]> = [
    ["GPTBot (ChatGPT)", "GPTBot"],
    ["ClaudeBot (Claude)", "ClaudeBot"],
    ["PerplexityBot (Perplexity)", "PerplexityBot"],
  ];
  const rendering = findings.rendering?.rendering;
  const types = [...new Set((findings.schemaTemplate?.detected ?? []).map((d) => d.type))];
  return {
    crawlers: names.map(([name, key]) => ({ name, status: crawlerLabel(status?.[key] ?? "NOT_MENTIONED") })),
    rendering:
      rendering === "ssr" ? "Content is in the page HTML" : rendering === "csr" ? "Content is built in the browser by script" : "Mixed: some content in the HTML, some built by script",
    structuredTypes: types,
    llmsTxt: findings.llmsTxt !== undefined,
  };
}

const CSS = `
body{margin:0;background:#f4f6f8;color:#1c2733;font-family:"Source Sans 3","Source Sans Pro",Arial,Helvetica,sans-serif;font-size:17px;line-height:1.5}
.wrap{max-width:760px;margin:0 auto;padding:24px 16px 48px}
h1,h2{font-family:Bitter,Georgia,"Times New Roman",serif;font-weight:700;color:#23527B;line-height:1.2}
h1{font-size:28px;margin:12px 0}
h2{font-size:21px;margin:32px 0 10px}
.eyebrow{font-weight:600;color:#23527B;letter-spacing:.04em;text-transform:uppercase;font-size:14px}
.meta{color:#4a5a69;font-size:15px}
.card{background:#fff;border:1px solid #d5dde5;border-radius:2px;box-shadow:0 1px 2px rgba(0,0,0,.08);padding:16px 18px;margin:12px 0}
.tiles{display:flex;flex-wrap:wrap;gap:10px;margin:12px 0}
.tile{flex:1 1 150px;background:#fff;border:1px solid #d5dde5;border-radius:2px;padding:12px;text-align:center}
.tile b{display:block;font-family:Bitter,Georgia,serif;font-size:26px;color:#23527B}
.cta{display:inline-block;background:#F26B1D;color:#fff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:2px;margin:8px 0}
.scroll{overflow-x:auto}
table{border-collapse:collapse;font-size:15px}
th,td{border:1px solid #d5dde5;padding:8px;vertical-align:top;text-align:left;min-width:150px}
th{background:#23527B;color:#fff}
.named{color:#1d6b3a;font-weight:600}
.notnamed{color:#4a5a69;font-weight:600}
details p{margin:6px 0 0;font-size:14px;color:#333}
ul{padding-left:20px}
.note{font-size:15px;color:#4a5a69}
`;

/**
 * `u` escapes the untrusted values (practice name, city, prompts, competitor
 * names, answer excerpts, site-derived types). renderReport builds the page
 * twice: once for real, once with every untrusted value replaced by a neutral
 * placeholder, and scans only the latter, so assertClean judges what the
 * template itself writes and an AI answer cannot fail the report.
 */
function buildHtml(r: RenderInput, u: (s: string) => string): string {
  const date = formatDate(r.dateIso);
  const { score } = r;
  const place = `${r.city}, ${r.state}`;
  const headline =
    score.total_named > 0
      ? `ChatGPT, Claude and Perplexity named ${u(r.practice)} in ${score.total_named} of ${score.total} answers on ${esc(date)}`
      : `${u(r.practice)} was not named in any of the ${score.total} answers ChatGPT, Claude and Perplexity gave on ${esc(date)}`;

  const tiles = ENGINES.map(
    (e) => `<div class="tile"><b>${score.per_engine[e].named} of ${score.per_engine[e].of}</b>${ENGINE_LABEL[e]}</div>`,
  ).join("");

  const competitors =
    r.competitors.length > 0
      ? `<div class="card"><h2>Businesses named most often in these answers</h2><ul>${r.competitors
          .map((c) => `<li>${u(c.name)} (in ${c.answers} answers)</li>`)
          .join("")}</ul></div>`
      : "";

  const prompts = [...new Set(score.cells.map((c) => c.prompt))];
  const rows = prompts
    .map((p) => {
      const tds = ENGINES.map((e) => {
        const cell = score.cells.find((c) => c.prompt === p && c.engine === e);
        if (!cell) return "<td></td>";
        return `<td><span class="${cell.named ? "named" : "notnamed"}">${cell.named ? "Named" : "Not named"}</span><details><summary>Show answer</summary><p>${u(excerpt(cell.response_text))}</p></details></td>`;
      }).join("");
      return `<tr><th scope="row">${u(p)}</th>${tds}</tr>`;
    })
    .join("");

  const h = r.homepage;
  const crawlerItems = h.crawlers.map((c) => `<li>${esc(c.name)}: ${esc(c.status)}</li>`).join("");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>AI visibility snapshot - ${u(r.practice)}</title>
<style>${CSS}</style>
</head>
<body>
<div class="wrap">
<p class="eyebrow">AIVisibilityPro</p>
<h1>${headline}</h1>
<p class="meta">${u(r.practice)} - ${u(place)} - Snapshot taken ${esc(date)}${r.specialtyDefaulted ? " - Specialty assumed: chiropractic" : " - Specialty: chiropractic"}</p>
<div class="tiles">${tiles}</div>
${competitors}
<div class="card">
<p><a class="cta" href="${esc(r.ctaUrl)}">Book a free 15-minute walkthrough</a></p>
<p>AIVisibilityPro is how we improve this.</p>
</div>
<h2>Every question and answer</h2>
<p class="note">We asked each assistant the same ${prompts.length} questions a new patient might ask in ${u(place)}. Tap Show answer to read the start of each reply.</p>
<div class="scroll"><table>
<thead><tr><th>Question</th>${ENGINES.map((e) => `<th>${ENGINE_LABEL[e]}</th>`).join("")}</tr></thead>
<tbody>${rows}</tbody>
</table></div>
<h2>Your homepage</h2>
<div class="card">
<ul>${crawlerItems}
<li>${esc(h.rendering)}</li>
<li>Structured data found: ${h.structuredTypes.length > 0 ? u(h.structuredTypes.join(", ")) : "none"}</li>
<li>llms.txt file: ${h.llmsTxt ? "present" : "not found"}</li>
</ul>
</div>
<h2>How this was made</h2>
<p class="note">On ${esc(date)} we asked ChatGPT, Claude and Perplexity, each with web search on, the ${prompts.length} questions above and recorded the answers. A practice counts as named when its website address, a doctor name, or its practice name together with the city appears in the answer. AI answers vary from run to run. This is a point-in-time sample, not a ranking, not a guarantee and not a prediction.${r.confirmedByRerun ? " Because no answer named the practice, we asked every question a second time to confirm; the second round agreed." : ""}</p>
</div>
</body>
</html>
`;
  return html;
}

export function renderReport(r: RenderInput): string {
  assertClean(buildHtml(r, () => "x"));
  return buildHtml(r, esc);
}

const FORBIDDEN: Array<[RegExp, string]> = [
  [/[^\x00-\x7F]/, "non-ASCII character"],
  [/%/, "percent sign"],
  [/ranked #/i, "ranked #"],
  [/invisible/i, "invisible"],
  [/go\.theleadingpractice\.com/i, "go. url"],
  [/gemini/i, "Gemini"],
  [/AIVisibilityPro\s*\(R\)|AIVisibilityPro&reg;/i, "(R) on AIVisibilityPro"],
];

/** Guard: a rendered page that trips a rule is a failed report, never shipped. */
export function assertClean(html: string): void {
  for (const [re, label] of FORBIDDEN) {
    if (re.test(html)) throw new RenderError(`rendered report contains forbidden content: ${label}`);
  }
}
