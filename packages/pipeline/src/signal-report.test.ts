import { describe, it, expect } from "vitest";
import { verdictFor, byIndustry, formatSignalReport, fillOrder, type RosterSignals } from "./signal-report.js";

const row = (o: Partial<RosterSignals>): RosterSignals => ({ rosterId: "r", label: "Crane makers", industry: "material_handling", signals: 0, buyers: 0, members: 0, resolved: 0, verdict: "none", ...o });

describe("signals report", () => {
  it("the Playbook's rule: 5 signals from 3 different buyers to pitch", () => {
    expect(verdictFor(5, 3)).toBe("pitch");
    expect(verdictFor(9, 2)).toBe("weak");
    expect(verdictFor(1, 1)).toBe("weak");
    expect(verdictFor(0, 0)).toBe("none");
  });
  it("an industry takes its best roster's verdict and the strongest come first", () => {
    const got = byIndustry([
      row({ rosterId: "a", label: "Fire contractors", industry: "fire_safety" }),
      row({ rosterId: "b", label: "Crane makers", signals: 2, buyers: 2, verdict: "weak" }),
      row({ rosterId: "c", label: "Crane dealers", signals: 6, buyers: 4, members: 10, resolved: 7, verdict: "pitch" }),
    ], { material_handling: "Material handling", fire_safety: "Fire safety" });
    expect(got.map((i) => [i.label, i.verdict, i.signals, i.buyers])).toEqual([["Material handling", "pitch", 8, 4], ["Fire safety", "none", 0, 0]]);
  });
  it("the text names industries and rosters with counts only", () => {
    const t = formatSignalReport({ days: 30, checked: 12, current: 4, industries: byIndustry([row({ signals: 6, buyers: 4, members: 10, resolved: 7, verdict: "pitch" }), row({ rosterId: "z", label: "Fire contractors", industry: "fire_safety" })], { material_handling: "Material handling", fire_safety: "Fire safety" }) });
    expect(t).toMatch(/^Signals per industry, last 30 days \(12 fact-checked events\)[^\n]*\nOnly 4 of them are checked against the current rosters/);
    expect(t).toMatch(/PITCH  Material handling: 6 signals, up to 4 buyers per roster, 10 companies found/);
    expect(t).toMatch(/SKIP  Fire safety: 0 signals[\s\S]*Fire contractors: 0 signals · 0 buyers · 0\/0 companies resolved \(roster not filled yet\)/);
  });
  it("a paused roster says so, and says when its signals make it worth resuming", () => {
    const t = formatSignalReport({ days: 30, checked: 3, industries: byIndustry([row({ paused: true }), row({ rosterId: "y", label: "Crane dealers", signals: 2, buyers: 2, verdict: "weak", paused: true })], { material_handling: "Material handling" }) });
    expect(t).toMatch(/Crane makers: 0 signals · 0 buyers · 0\/0 companies resolved \(paused\)/);
    expect(t).toMatch(/Crane dealers: 2 signals · 2 buyers · 0\/0 companies resolved \(paused: worth resuming\)/);
  });
  it("fill order: rosters with signals and the fewest companies first, then the rest by fewest companies, unknown last", () => {
    const rows = [
      { rosterId: "pitch_full", signals: 40, members: 26 },
      { rosterId: "pitch_empty", signals: 11, members: 0 },
      { rosterId: "weak_empty", signals: 1, members: 0 },
      { rosterId: "none_empty", signals: 0, members: 0 },
      { rosterId: "none_full", signals: 0, members: 20 },
    ];
    expect(fillOrder(["federal", "none_full", "none_empty", "pitch_full", "weak_empty", "pitch_empty"], rows))
      .toEqual(["pitch_empty", "weak_empty", "pitch_full", "none_empty", "none_full", "federal"]);
  });
});
