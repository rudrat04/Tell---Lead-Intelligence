import { describe, it, expect } from "vitest";
import { tendersToWatch, watchWindow, awardQuery } from "./award-watch.js";
import type { EventCheck, GovFacts } from "@tell/extract";

const gov = (over: Partial<GovFacts> = {}): GovFacts => ({ phase: "open", kind: "battery energy storage build-own-operate", officer: null, winner: null,
  tender: { scope: "battery storage projects", quantity: "250 MW", bidDue: "December 4, 2026", preBid: "", emd: "", tenderId: "", eligibility: [], bidDueDay: "2026-12-04" }, ...over });
const check = (g: GovFacts | null, verdict: EventCheck["verdict"] = "ok"): EventCheck => ({ verdict, happened: "h", quote: "q", entitySells: "", entityIndustry: "other", where: "India", stage: "buying", stageQuote: null, needs: [], reason: "", source: "article", gov: g });

describe("award watch", () => {
  it("watches public bodies' open tenders with no winner yet, and nothing else", () => {
    const rows = tendersToWatch([
      { url: "u1", check: check(gov()), entityName: "Northwind State Power", headline: "h1", region: null },
      { url: "u2", check: check(gov({ phase: "awarded", winner: { name: "Tailspin", quote: "q" } })), entityName: "Northwind", headline: "h2", region: null },
      { url: "u3", check: check(null), entityName: "Contoso Cement", headline: "h3", region: null },
      { url: "u4", check: check(gov({ phase: "planned" })), entityName: "Northwind", headline: "h4", region: null },
    ]);
    // the body's full name from the article beats the headline's short one
    expect(tendersToWatch([{ url: "u5", check: check(gov({ body: "Northwind State Power Corporation Limited" })), entityName: "Northwind", headline: "h", region: null }])[0]!.issuer).toBe("Northwind State Power Corporation Limited");
    expect(rows).toEqual([{ url: "u1", issuer: "Northwind State Power", headline: "h1", kind: "battery energy storage build-own-operate", region: "India", scope: "battery storage projects", quantity: "250 MW", bidDue: "2026-12-04" }]);
  });
  it("searched from the bid date for 120 days; without a date from 3 weeks after it was seen", () => {
    const seen = new Date("2026-11-20T00:00:00Z");
    expect(watchWindow({ bidDue: "2026-12-04", firstSeenAt: seen })).toEqual({ start: new Date("2026-12-04T00:00:00Z"), end: new Date("2027-04-03T00:00:00Z") });
    expect(watchWindow({ bidDue: null, firstSeenAt: seen }).start).toEqual(new Date("2026-12-11T00:00:00Z"));
    expect(awardQuery({ issuer: "Northwind State Power", kind: "battery storage" })).toBe("Northwind State Power battery storage tender winner");
  });
});
