import { describe, it, expect } from "vitest";
import type { Pack } from "@tell/config";
import { alertEvents, letterEvent, letterText, cpppToTenders, withCodeFeeds, ALERT_OPP, FDA_OPP } from "./feeds.js";

const NOW = new Date("2026-12-01T00:00:00Z");

describe("free feeds", () => {
  it("adds only the feeds that are on, with every field the ranking reads", () => {
    const base = { opportunities: { opportunities: {}, feeds: { alert_mail: { enabled: true, per_run: 20, max_age_days: 45 }, fda_letters: { enabled: false, per_run: 4, max_age_days: 90 }, cppp: { enabled: true, pages: 5 } } } } as unknown as Pack;
    const ops = withCodeFeeds(base).opportunities.opportunities;
    expect(Object.keys(ops).sort()).toEqual([ALERT_OPP, "brief_search", "import_tenders", "public_consents"].sort());
    expect(ops[ALERT_OPP]).toMatchObject({ kind: "signals", types: [], allow_entity_industries: [], beneficiary_regions: [], verify: true, max_age_days: 45 });
    expect(ops[FDA_OPP]).toBeUndefined();
  });
  it("alert items: news is checked against its article, a listing against the alert's own lines; old and repeated items go", () => {
    const evs = alertEvents([
      { kind: "news", title: "Contoso Steel sets up 40-acre plant in Chakan", url: "https://news.example/a", org: null, lines: ["The plant will..."], at: new Date("2026-11-29T00:00:00Z") },
      { kind: "news", title: "Contoso Steel sets up 40-acre plant in Chakan", url: "https://news.example/a", org: null, lines: [], at: NOW },
      { kind: "listing", title: "Plant Head - upcoming greenfield unit", url: "https://jobs.example/1", org: "Fabrikam Foods", lines: ["Location: Sanand"], at: NOW },
      { kind: "news", title: "Northwind opens a new warehouse in Bhiwandi", url: "https://news.example/old", org: null, lines: [], at: new Date("2026-08-01T00:00:00Z") },
    ], "India", 45, NOW, "Google Alerts");
    expect(evs.map((e) => [e.entityName, e.url])).toEqual([["Contoso Steel", "https://news.example/a"], ["Fabrikam Foods", "https://jobs.example/1"]]);
    expect(evs[0]!.facts).toEqual({ region: "India", source: "alert_mail", via: "Google Alerts" });
    expect((evs[1]!.facts as { text: string }).text).toBe("Fabrikam Foods: Plant Head - upcoming greenfield unit\nLocation: Sanand\nCountry: India\nSource: Google Alerts, an alert email the operator subscribed to.");
  });
  it("a warning letter becomes an event whose text is the letter as published", () => {
    const row = { posted: "2026-11-24", issued: "2026-11-18", company: "Contoso Pharma Limited", office: "CDER", subject: "CGMP/Finished Pharmaceuticals/Adulterated", url: "https://fda.example/l/1" };
    const l = { company: "Contoso Pharma Limited", recipient: "Dr. Ada Example", recipientTitle: "CEO", address: ["Plot 12", "Gujarat", "India"], country: "India", issued: "2026-11-18", product: "Drugs", text: "WARNING LETTER\nViolations were observed." };
    const e = letterEvent(row, l, NOW);
    expect(e).toMatchObject({ opportunity: FDA_OPP, key: row.url, entityName: "Contoso Pharma Limited", owner: "US FDA", eventDate: new Date("2026-11-18T00:00:00Z") });
    expect(letterText(row, l)).toMatch(/^The US FDA issued a warning letter to Contoso Pharma Limited on 18 Nov 2026[\s\S]*Country: India\nLetter, as published:\nWARNING LETTER\nViolations were observed\.\nSource: fda\.gov/);
  });
  it("CPPP rows are kept by your trades' words, with the tender id from the reference", () => {
    const rows = [
      { closing: "2026-12-20", opening: null, published: "2026-11-25", title: "Construction of 33 kV substation", ref: "NW/2026/16/2026_NWPC_1_1", org: "Northwind Power", url: "https://etenders.example/1" },
      { closing: "2026-12-20", opening: null, published: "2026-11-25", title: "Hiring of taxis for staff", ref: "X/2026_TX_2_1", org: "Fabrikam Board", url: null },
      { closing: "2026-09-01", opening: null, published: "2026-08-01", title: "Supply of transformer oil for substation", ref: "Y/2026_OLD_3_1", org: "Old Body", url: null },
    ];
    const t = cpppToTenders(rows, { must: "(?i)substation|transformer" }, NOW);
    expect(t.map((x) => [x.fields.id, x.title, x.bidEndDay])).toEqual([["2026_NWPC_1_1", "Construction of 33 kV substation", "2026-12-20"]]);
  });
});

import { alertEvents2, IMPORT_ALERT_OPP } from "./feeds.js";
import { dgKva } from "./consent-minutes.js";
describe("more free feeds", () => {
  it("a feed with a roster and an implied need matches that roster's companies directly", () => {
    const base = { opportunities: { rosters: { qa: { kind: "company_search" } }, opportunities: { o: { kind: "news", roster: "qa", buyers: ["Founder / CEO"] } },
      feeds: { alert_mail: { enabled: false }, fda_letters: { enabled: true, max_age_days: 90, roster: "qa", implies: { what: "remediation", supplier: "consultant", industry: "pharma", stage: "buying" } },
        import_alerts: { enabled: true, max_age_days: 120, alerts: ["66-40"], roster: "missing" }, cppp: { enabled: false } } } } as unknown as Pack;
    const ops = withCodeFeeds(base).opportunities.opportunities;
    expect(ops[FDA_OPP]).toMatchObject({ roster: "qa", buyers: ["Founder / CEO"], implies: { what: "remediation" } });
    expect(ops[IMPORT_ALERT_OPP]).not.toHaveProperty("roster");
  });
  it("only firms added within the window become events", () => {
    const a = { number: "66-40", title: "Drugs From Firms Which Have Not Met Drug GMPs", published: null, url: "https://fda.example/ia/189.html" };
    const evs = alertEvents2(a, [{ name: "Contoso Pharma", added: "2026-11-20", address: "Vapi, Gujarat INDIA", country: "India", problems: "" }, { name: "Old Labs", added: "2015-03-23", address: "x", country: "India", problems: "" }], 120, NOW);
    expect(evs.map((e) => [e.opportunity, e.entityName, e.url])).toEqual([[IMPORT_ALERT_OPP, "Contoso Pharma", "https://fda.example/ia/189.html#contosopharma"]]);
  });
  it("reads the DG set size a consent prints", () => {
    expect(dgKva("having D.G. Set of 2 x 500 KVA capacity")).toBe("2 x 500 kVA");
    expect(dgKva("boiler of 5 TPH")).toBeNull();
  });
});

import { kspcbEvents } from "./kspcb.js";
import { RENEWAL_OPP } from "./consent-minutes.js";
describe("Karnataka events and renewal opportunities", () => {
  const m = { title: "9th SLEC", date: "2026-10-07", url: "https://kspcb.example/9th.pdf" };
  const read = { meetingDate: "2026-10-07", items: [
    { name: "Contoso Cement Limited", place: "Gokak, Belagavi", activity: "Cement plant", capacity: "", investment: "Rs 500 crore", kind: "establish_expansion" as const, decision: "approved" as const, asPrinted: "Contoso Cement Limited ... CFE for expansion ... approved" },
    { name: "Fabrikam Textiles", place: "Doddaballapura", activity: "Apparel unit", capacity: "", investment: "", kind: "renewal" as const, decision: "approved" as const, asPrinted: "Fabrikam Textiles renewal of CFO granted" },
    { name: "Northwind Layout", place: "x", activity: "Residential layout", capacity: "", investment: "", kind: "establish" as const, decision: "rejected" as const, asPrinted: "Northwind Layout refused" },
  ] };
  it("approved plant consents and, when asked, renewals; refusals never", () => {
    expect(kspcbEvents(m, read, NOW, false).map((e) => [e.opportunity, e.entityName])).toEqual([["public_consents", "Contoso Cement Limited"]]);
    const all = kspcbEvents(m, read, NOW, true);
    expect(all.map((e) => e.opportunity)).toEqual(["public_consents", RENEWAL_OPP]);
    expect((all[0]!.facts as { text: string }).text).toMatch(/As read from the scanned minutes: "Contoso Cement Limited/);
  });
  it("a renewal feed adds one collector and one opportunity per target roster that exists", () => {
    const base = { opportunities: { rosters: { amc: { kind: "company_search" } }, opportunities: {}, feeds: { alert_mail: { enabled: false }, fda_letters: { enabled: false }, cppp: { enabled: false },
      consent_renewals: { enabled: true, max_age_days: 180, targets: [{ roster: "amc", implies: { what: "AMC", supplier: "service co", industry: "x", stage: "committed" } }, { roster: "missing", implies: { what: "y", supplier: "z", industry: "x", stage: "committed" } }] } } } } as unknown as Pack;
    const ops = withCodeFeeds(base).opportunities.opportunities;
    expect(ops[RENEWAL_OPP]).toMatchObject({ kind: "signals" });
    expect(ops[`${RENEWAL_OPP}:amc`]).toMatchObject({ roster: "amc", events_from: RENEWAL_OPP, implies: { what: "AMC" } });
    expect(ops[`${RENEWAL_OPP}:missing`]).toBeUndefined();
  });
});
