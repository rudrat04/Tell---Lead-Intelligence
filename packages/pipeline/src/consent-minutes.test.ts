import { describe, it, expect } from "vitest";
import { loadFixturePack } from "@tell/config";
import { consentItems, type MinutesLink } from "@tell/watchers";
import { withConsentEvents, consentEvents, consentText, minutesDue, runConsentMinutes, CONSENT_OPP, MAX_AGE_DAYS } from "./consent-minutes.js";
import { isLive, oppInScope } from "./opportunities.js";

// synthetic minutes (made-up names) in readPdf's layout
const MINUTES = [
  "1 MPCB- CONSENT- 0000500001 M/s. Northwind Fine Chemicals Private Limited, Plot D-4, MIDC Kurkumbh APPROVED Consent to Establish for Expansion Commissio ning of unit Committee noted that Industry has applied for expansion of organic chemicals with ETP of 80 CMD.",
  "2 MPCB- CONSENT- 0000500002 Fabrikam Castings Ltd, Gut No. 44, Chakan NOT APPROVED Consent to Establish ----- Committee noted that the unit has not provided an ETP.",
].join("\n");
const M: MinutesLink = { committee: "Consent Appraisal Committee", date: "2026-10-12", title: "3rd CAC Meeting Minutes of 2026-27", url: "https://board.example.gov.in/files/minutes3.pdf" };
const NOW = new Date("2026-11-30T00:00:00Z");

describe("consent minutes as events", () => {
  const evs = consentEvents(consentItems(MINUTES), M, NOW);
  it("one event per approved plant consent, keyed and linked by its application number", () => {
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ opportunity: CONSENT_OPP, key: "mpcb:0000500001", entityName: "Northwind Fine Chemicals Private Limited",
      url: "https://board.example.gov.in/files/minutes3.pdf#MPCB-CONSENT-0000500001", owner: "Maharashtra Pollution Control Board" });
    expect(evs[0]!.facts).toMatchObject({ region: "India", state: "Maharashtra", kind: "establish_expansion" });
  });
  it("the event date is the meeting's, never the day it was read", () => {
    expect(evs[0]!.eventDate.toISOString().slice(0, 10)).toBe("2026-10-12");
  });
  it("the fact-check reads the row's own words (its quotes must come from them)", () => {
    const t = consentText(consentItems(MINUTES)[0]!, M);
    expect(t).toContain("Consent Appraisal Committee meeting of 12 Oct 2026: Northwind Fine Chemicals Private Limited was granted a Consent to Establish for an expansion.");
    expect(t).toContain("with ETP of 80 CMD");
    expect(t).toContain("Country: India");
    expect(evs[0]!.facts.text).toBe(t);
  });
});

describe("minutesDue", () => {
  const l = (date: string, n: number): MinutesLink => ({ ...M, date, url: `https://board.example.gov.in/files/m${n}.pdf` });
  it("newest first, not read before, within MAX_AGE_DAYS, capped", () => {
    const links = [l("2026-01-23", 1), l("2026-10-12", 2), l("2025-03-12", 3), l("2026-09-01", 4)];
    expect(minutesDue(links, new Set(["https://board.example.gov.in/files/m2.pdf"]), NOW, 2).map((x) => x.url))
      .toEqual(["https://board.example.gov.in/files/m4.pdf", "https://board.example.gov.in/files/m1.pdf"]);
    expect(MAX_AGE_DAYS).toBeGreaterThanOrEqual(365);
  });
});

describe("the consents opportunity", () => {
  it("is a signals collector with no roster: its events reach suppliers through their needs", async () => {
    const p = withConsentEvents(await loadFixturePack());
    const op = p.opportunities.opportunities[CONSENT_OPP]!;
    expect(op).toMatchObject({ kind: "signals", types: [], verify: true, max_age_days: MAX_AGE_DAYS });
    expect(op.roster).toBeUndefined();
    expect(oppInScope(op, p)).toBe(true);
    // a consent from ten months ago is still live (MPCB posts minutes months late)
    expect(isLive(op, { lastSeenAt: NOW, eventDate: new Date("2026-01-23T00:00:00Z") }, 30, NOW)).toBe(true);
    expect(withConsentEvents(p)).toBe(p);
  });
  it("runs nothing when switched off", async () => {
    process.env.CONSENT_MINUTES = "off";
    try {
      const r = await runConsentMinutes(await loadFixturePack(), { now: NOW, deps: { list: async () => { throw new Error("must not list"); } } });
      expect(r.status).toBe("skipped");
    } finally { delete process.env.CONSENT_MINUTES; }
  });
});
