/**
 * Identity / skip rules (the skip-and-failure table). Every rule returns a
 * terminal reason; nothing here degrades a report or falls back to another
 * method. Pure functions -- fixture-testable.
 */

import type { FetchResult } from "@geo/core";
import type { HomepageFacts } from "./homepage.js";

export type SkipReason =
  | "no_website"
  | "directory_domain"
  | "vendor_contact"
  | "site_unreachable"
  | "crawler_blocked"
  | "parked_or_thin"
  | "host_redirect"
  | "identity_mismatch"
  | "multi_location"
  | "no_location"
  | "unsupported_specialty"
  | "probes_inconclusive"
  | "cap_reached";

export interface ReportInputs {
  practice_name: string;
  website: string;
  city?: string;
  state?: string;
  phone?: string;
  doctor_name?: string;
  specialty?: string;
  email?: string;
}

export const DIRECTORY_DOMAINS = [
  "healthgrades.com",
  "yelp.com",
  "facebook.com",
  "zocdoc.com",
  "vitals.com",
  "linktr.ee",
  "wixsite.com",
  "doctor.com",
  "instagram.com",
  "google.com",
  "yellowpages.com",
  "mapquest.com",
];

const VENDOR_HINT = /\b(marketing|seo|agency|web ?design|digital|consulting)\b/i;

const PARKED =
  /(domain (is )?for sale|this domain (is|may be) for sale|buy this domain|hugedomains|sedo\.com|domain parking|parked (free|domain)|website coming soon)/i;

/** Words that do not identify a practice by themselves. */
export const GENERIC_WORDS = new Set([
  "chiropractic", "chiropractor", "chiropractors", "clinic", "center", "centre", "health", "wellness",
  "care", "family", "spine", "back", "pain", "injury", "relief", "associates", "group", "practice",
  "and", "the", "of", "inc", "llc", "pllc", "pc", "dc", "dr",
]);

export function normalizeWords(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

export function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

export function checkPreFetch(inputs: ReportInputs, domain: string): SkipReason | null {
  if (domain === "") return "no_website";
  const host = normalizeHost(domain);
  if (DIRECTORY_DOMAINS.some((d) => host === d || host.endsWith("." + d))) return "directory_domain";
  const emailHost = inputs.email?.split("@")[1] ?? "";
  if (VENDOR_HINT.test(inputs.practice_name) || VENDOR_HINT.test(emailHost)) return "vendor_contact";
  return null;
}

/** Site health checks on the fetched homepage. */
export function checkFetched(res: FetchResult, domain: string, facts: HomepageFacts): SkipReason | null {
  if (res.status === 401 || res.status === 403 || res.status === 429) return "crawler_blocked";
  if (res.status !== 200 || res.error) return "site_unreachable";
  let finalHost = "";
  try {
    finalHost = normalizeHost(new URL(res.url).hostname);
  } catch {
    return "site_unreachable";
  }
  if (finalHost !== normalizeHost(domain)) return "host_redirect";
  if (facts.wordCount < 150 || PARKED.test(res.body)) return "parked_or_thin";
  return null;
}

function digits(s: string): string {
  return s.replace(/\D/g, "");
}

/** Require practice-name OR phone match against the homepage. */
export function checkIdentity(inputs: ReportInputs, facts: HomepageFacts): boolean {
  const haystack = [facts.title, ...facts.names].map((s) => normalizeWords(s).join(" "));
  const distinctive = normalizeWords(inputs.practice_name).filter((w) => !GENERIC_WORDS.has(w));
  const wanted = distinctive.length > 0 ? distinctive : normalizeWords(inputs.practice_name);
  const nameMatch =
    wanted.length > 0 &&
    haystack.some((h) => {
      const words = new Set(h.split(" "));
      return wanted.every((w) => words.has(w));
    });
  if (nameMatch) return true;

  const phone = digits(inputs.phone ?? "").slice(-10);
  if (phone.length < 10) return false;
  const pagePhones = [...facts.phones.map(digits), digits(facts.text)];
  return pagePhones.some((p) => p.includes(phone));
}

export interface ResolvedLocation {
  city: string;
  state: string;
  source: { city: "request" | "homepage_jsonld"; state: "request" | "homepage_jsonld" };
}

/**
 * City/state: request inputs, then homepage JSON-LD. Maps lookup is not wired
 * (transport not specified); no default city, no generic prompt.
 */
export function resolveLocation(
  inputs: ReportInputs,
  facts: HomepageFacts,
): ResolvedLocation | { skip: "no_location" | "multi_location" } {
  const schemaCities = [...new Set(facts.cities.map((c) => c.toLowerCase()))];
  const inCity = inputs.city?.trim() ?? "";

  if (inCity !== "") {
    // GHL city must be consistent with the schema when the schema names cities.
    if (schemaCities.length > 0 && !schemaCities.includes(inCity.toLowerCase())) {
      return { skip: "multi_location" };
    }
  } else if (schemaCities.length > 1) {
    return { skip: "multi_location" };
  }

  const city = inCity !== "" ? inCity : (facts.cities[0] ?? "");
  const inState = inputs.state?.trim() ?? "";
  const state = inState !== "" ? inState : facts.regions.length === 1 ? facts.regions[0]! : "";
  if (city === "" || state === "") return { skip: "no_location" };
  return {
    city,
    state,
    source: {
      city: inCity !== "" ? "request" : "homepage_jsonld",
      state: inState !== "" ? "request" : "homepage_jsonld",
    },
  };
}

/** Specialty comes from the request/segment; default is stated in the report. */
export function resolveSpecialty(inputs: ReportInputs): { specialty: "chiropractic"; defaulted: boolean } | { skip: "unsupported_specialty" } {
  const raw = inputs.specialty?.trim().toLowerCase() ?? "";
  if (raw === "") return { specialty: "chiropractic", defaulted: true };
  if (raw === "chiropractic" || raw === "chiropractor") return { specialty: "chiropractic", defaulted: false };
  return { skip: "unsupported_specialty" };
}
