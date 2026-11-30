import { describe, it, expect } from "vitest";
import { parseBrief, BriefError } from "@tell/config";
import type { EventCheck } from "@tell/extract";
import { briefQueries, placeRe, crores, scoreBrief, companyWord, briefRows, renderBrief, type Candidate } from "./brief.js";

const NOW = new Date("2026-11-30T00:00:00Z");
const brief = parseBrief(`client: Contoso Installers
regions: [ Karnataka, Tamil Nadu ]
priority_areas: [ Hosur, Bengaluru ]
topics: [ "new plant", "factory construction" ]
queries: [ "SIPCOT new factory" ]
must: "(?i)machin|line|assembly|crane"
score: { bonus: [ { pattern: "(?i)crane|hoist", points: 6 } ] }
not_covered: [ "machinery imports (paid data)" ]`);

const check = (o: Partial<EventCheck>): EventCheck => ({ verdict: "ok", happened: "", quote: "q", entitySells: "two-wheelers", entityIndustry: "manufacturing", where: "India", stage: "committed", stageQuote: null,
  needs: [{ what: "assembly lines and cranes", supplier: "x", industry: "manufacturing", quote: "q" }], reason: "", source: "article", ...o });
const cand = (o: Partial<Omit<Candidate, "check">> & { check?: Partial<EventCheck> } = {}): Candidate => { const { check: c, ...rest } = o; return { entity: "Contoso Motors", title: "Contoso Motors breaks ground on ₹779 crore plant in Hosur", url: "https://n.example/1", date: "2026-11-27T00:00:00Z", ...rest, check: check(c ?? {}) }; };

describe("client briefs", () => {
  it("a brief needs a client and regions; the rest has defaults", () => {
    expect(brief.days).toBe(60);
    expect(brief.score.stage.committed).toBe(30);
    expect(() => parseBrief("client: x")).toThrow(BriefError);
  });
  it("searches: the brief's own first, then rounds over every area, each with the next topic", () => {
    expect(briefQueries(brief, 5)).toEqual(["SIPCOT new factory", "new plant Hosur", "factory construction Bengaluru", "new plant Karnataka", "factory construction Tamil Nadu"]);
    expect(briefQueries(brief, 9).slice(5)).toEqual(["factory construction Hosur", "new plant Bengaluru", "factory construction Karnataka", "new plant Tamil Nadu"]);
  });
  it("places, amounts and company keys", () => {
    expect(placeRe(["Tamil Nadu"]).test("a plant in tamil nadu")).toBe(true);
    expect(crores("Reliance to invest ₹1,600 crore in a plant")).toBe(1600);
    expect(crores("no money named")).toBe(0);
    expect(companyWord("Intuitive Surgical")).toBe(companyWord("Intuitive"));
  });
  it("keeps manufacturers in the regions whose needs match; drops public bodies, other industries, other places, old news; one per company", () => {
    const got = scoreBrief([
      cand({}),
      cand({ url: "https://n.example/2", title: "Contoso Motors plant in Hosur gets approval" }),
      cand({ entity: "Fabrikam Realty", title: "Fabrikam Realty tower in Bengaluru", check: { entityIndustry: "real_estate" } }),
      cand({ entity: "Northwind Board", title: "Northwind Board tender in Bengaluru", check: { gov: { phase: "open" } as never } }),
      cand({ entity: "Litware Steel", title: "Litware Steel plant in Pune" }),
      cand({ entity: "Old Co", title: "Old Co plant in Hosur", date: "2026-08-01T00:00:00Z" }),
      cand({ entity: "Tailspin Foods", title: "Tailspin Foods office in Hosur", check: { needs: [{ what: "office furniture", supplier: "x", industry: "y", quote: "q" }] } }),
    ], brief, NOW);
    expect(got.map((l) => [l.entity, l.area, l.also.length])).toEqual([["Contoso Motors", "Hosur", 1]]);
    // committed 30 + strong need 22 + priority area 20 + recent 14 + ₹779 cr 8 + crane bonus 6 = 100
    expect(got[0]!.score).toBe(100);
  });
  it("a watched customer counts outside the regions and scores higher", () => {
    const b2 = { ...brief, watch: ["Litware Steel Ltd"] };
    const got = scoreBrief([cand({ entity: "Litware Steel", title: "Litware Steel adds assembly line in Pune" })], b2, NOW);
    expect(got.map((l) => [l.entity, l.customer])).toEqual([["Litware Steel", "Litware Steel Ltd"]]);
    expect(scoreBrief([cand({ entity: "Litware Steel", title: "Litware Steel adds assembly line in Pune" })], { ...b2, watch_any_region: false }, NOW)).toEqual([]);
  });
  it("rows and page carry the lead, its source and who to call", () => {
    const leads = scoreBrief([cand({})], brief, NOW).map((l) => ({ ...l, people: [{ name: "Ada Example", role: "Plant Head", linkedin: null, email: { address: "ada@contoso.example", status: "verified" as const, note: "x" } }] }));
    const r = { brief, leads, counts: { stored: 1, searches: 2, headlines: 9, checked: 3, candidates: 1, kept: 1 } };
    expect(briefRows(r)[1]!.slice(0, 4)).toEqual(["1", "100", "Contoso Motors", ""]);
    expect(briefRows(r)[1]![11]).toBe("Ada Example, Plant Head, ada@contoso.example (verified)");
    expect(renderBrief(r)).toMatch(/### 1\. Contoso Motors, Hosur · fit 100[\s\S]*## Asked for, not covered by a free source\n\n- machinery imports \(paid data\)/);
  });
});
