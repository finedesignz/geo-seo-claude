/**
 * The skip-and-failure table: one fixture per case.
 */

import { describe, it, expect } from "vitest";
import { extractHomepageFacts } from "../homepage.js";
import { checkFetched, checkIdentity, checkPreFetch, resolveLocation, resolveSpecialty, type ReportInputs } from "../identity.js";
import { homepageHtml, okFetch } from "./fixtures.js";

const inputs: ReportInputs = {
  practice_name: "Quest Chiropractic & Acupuncture",
  website: "https://www.questchiro.com/",
  city: "Itasca",
  state: "IL",
  phone: "(630) 555-0142",
};
const facts = () => extractHomepageFacts(homepageHtml());

describe("checkPreFetch", () => {
  it("no website", () => expect(checkPreFetch(inputs, "")).toBe("no_website"));
  it("directory/aggregator domains", () => {
    for (const d of ["healthgrades.com", "www.yelp.com", "x.wixsite.com", "linktr.ee", "zocdoc.com", "facebook.com", "doctor.com", "vitals.com"]) {
      expect(checkPreFetch(inputs, d)).toBe("directory_domain");
    }
  });
  it("vendor/competitor contact by name or email domain", () => {
    expect(checkPreFetch({ ...inputs, practice_name: "Acme Chiropractic Marketing" }, "acme.com")).toBe("vendor_contact");
    expect(checkPreFetch({ ...inputs, email: "a@seo-agency.com" }, "acme.com")).toBe("vendor_contact");
  });
  it("normal practice passes", () => expect(checkPreFetch(inputs, "questchiro.com")).toBeNull());
});

describe("checkFetched", () => {
  const f = facts();
  it("200 and own host passes", () => expect(checkFetched(okFetch(homepageHtml()), "questchiro.com", f)).toBeNull());
  it("403 -> crawler_blocked", () => expect(checkFetched({ ...okFetch(""), status: 403 }, "questchiro.com", f)).toBe("crawler_blocked"));
  it("404/500/transport error -> site_unreachable", () => {
    expect(checkFetched({ ...okFetch(""), status: 404 }, "questchiro.com", f)).toBe("site_unreachable");
    expect(checkFetched({ ...okFetch(homepageHtml()), error: "ECONNRESET" }, "questchiro.com", f)).toBe("site_unreachable");
  });
  it("redirect to a different host -> host_redirect", () => {
    expect(checkFetched(okFetch(homepageHtml(), "https://othersite.com/"), "questchiro.com", f)).toBe("host_redirect");
  });
  it("thin page (< 150 words) -> parked_or_thin", () => {
    const html = "<html><body>Coming soon</body></html>";
    expect(checkFetched(okFetch(html), "questchiro.com", extractHomepageFacts(html))).toBe("parked_or_thin");
  });
  it("parked / for-sale page -> parked_or_thin even when long", () => {
    const html = homepageHtml({ extra: "<p>This domain is for sale. Contact Sedo.</p>" });
    expect(checkFetched(okFetch(html), "questchiro.com", extractHomepageFacts(html))).toBe("parked_or_thin");
  });
});

describe("checkIdentity (name OR phone)", () => {
  it("name matches title/schema", () => expect(checkIdentity(inputs, facts())).toBe(true));
  it("name wrong but phone matches", () => {
    const f = extractHomepageFacts(homepageHtml({ name: "Totally Different Spine Group" }));
    expect(checkIdentity(inputs, f)).toBe(true);
  });
  it("both fail -> mismatch", () => {
    const f = extractHomepageFacts(homepageHtml({ name: "Totally Different Spine Group", phone: "312-555-9999" }));
    expect(checkIdentity(inputs, f)).toBe(false);
  });
  it("no phone supplied and name fails -> mismatch", () => {
    const f = extractHomepageFacts(homepageHtml({ name: "Totally Different Spine Group" }));
    expect(checkIdentity({ ...inputs, phone: undefined }, f)).toBe(false);
  });
});

describe("resolveLocation", () => {
  it("uses request city/state and records the source", () => {
    expect(resolveLocation(inputs, facts())).toMatchObject({ city: "Itasca", state: "IL", source: { city: "request", state: "request" } });
  });
  it("falls back to homepage JSON-LD when the request has no city/state", () => {
    const r = resolveLocation({ ...inputs, city: undefined, state: undefined }, facts());
    expect(r).toMatchObject({ city: "Itasca", state: "IL", source: { city: "homepage_jsonld", state: "homepage_jsonld" } });
  });
  it("unknown city -> no_location (never guessed)", () => {
    const f = extractHomepageFacts("<html><body>x</body></html>");
    expect(resolveLocation({ ...inputs, city: undefined }, f)).toEqual({ skip: "no_location" });
  });
  it("request city not in schema -> multi_location", () => {
    expect(resolveLocation({ ...inputs, city: "Chicago" }, facts())).toEqual({ skip: "multi_location" });
  });
  it("several schema cities and no request city -> multi_location", () => {
    const html = `<script type="application/ld+json">[{"name":"A","address":{"addressLocality":"Itasca","addressRegion":"IL"}},{"name":"A","address":{"addressLocality":"Wood Dale","addressRegion":"IL"}}]</script>`;
    expect(resolveLocation({ ...inputs, city: undefined }, extractHomepageFacts(html))).toEqual({ skip: "multi_location" });
  });
});

describe("resolveSpecialty", () => {
  it("defaults to chiropractic and says so", () => expect(resolveSpecialty(inputs)).toEqual({ specialty: "chiropractic", defaulted: true }));
  it("explicit chiropractic", () => expect(resolveSpecialty({ ...inputs, specialty: "Chiropractic" })).toEqual({ specialty: "chiropractic", defaulted: false }));
  it("other specialty -> unsupported", () => expect(resolveSpecialty({ ...inputs, specialty: "dentistry" })).toEqual({ skip: "unsupported_specialty" }));
});
