import { describe, it, expect } from "vitest";
import { inScope, type Pack } from "@tell/config";
import { oppInScope, oppDelivers, rosterPaused } from "./opportunities.js";

const US = "United States of America";
const pack = (regions: string[]) => ({
  meta: { regions },
  opportunities: { rosters: {
    federal: { kind: "usaspending_awardees" },
    in_machinery: { kind: "company_search", regions: ["India"] },
    us_cranes: { kind: "company_search", regions: [US] },
    in_fire: { kind: "company_search", regions: ["India"], paused: true },
  } },
}) as unknown as Pack;

describe("working regions (pack.yaml regions)", () => {
  it("an empty scope is everywhere; a place nobody knows stays in", () => {
    expect(inScope([], [US])).toBe(true);
    expect(inScope(["India"], [null])).toBe(true);
    expect(inScope(["India"], [US])).toBe(false);
    expect(inScope(["India"], ["India", US])).toBe(true);
  });
  it("India only pauses federal recompetes and US rosters and news, keeps India ones", () => {
    const p = pack(["India"]);
    expect(oppInScope({ kind: "usaspending_expiring", roster: "federal" } as never, p)).toBe(false);
    expect(oppInScope({ kind: "news", roster: "us_cranes", region: US, beneficiary_regions: [] } as never, p)).toBe(false);
    expect(oppInScope({ kind: "news", roster: "in_machinery", region: "India", beneficiary_regions: [] } as never, p)).toBe(true);
    expect(oppInScope({ kind: "signals", roster: "in_machinery", beneficiary_regions: ["India"] } as never, p)).toBe(true);
    expect(oppInScope({ kind: "usaspending_expiring", roster: "federal" } as never, pack([]))).toBe(true);
  });
  it("a paused roster stays in scope (its events are still collected and checked) but matches and delivers nothing", () => {
    const p = pack(["India"]);
    const fire = { kind: "signals", roster: "in_fire", beneficiary_regions: [] } as never;
    expect(oppInScope(fire, p)).toBe(true);
    expect(oppDelivers(fire, p)).toBe(false);
    expect(rosterPaused(p, "in_fire")).toBe(true);
    expect(oppDelivers({ kind: "signals", roster: "in_machinery", beneficiary_regions: [] } as never, p)).toBe(true);
    expect(oppDelivers({ kind: "signals", beneficiary_regions: [] } as never, p)).toBe(true); // a collector with no roster
  });
});
