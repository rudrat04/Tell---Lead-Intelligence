import { describe, it, expect } from "vitest";
import type { SourceDef } from "@tell/config";
import { sourceFlags, formatSources, capText } from "./sources-view.js";

const src = (o: Partial<SourceDef>): SourceDef => ({ id: "x", label: "X feed", kind: "feed", status: "active", since: "2026-11-01", serves: ["opportunities"], terms: ["x"], regions: [],
  run: { command: "pnpm x", workflow: "daily" }, caps: [], writes: "events", files: [], ...o });
const now = new Date("2026-11-30T06:00:00Z");

describe("pnpm sources", () => {
  it("a trial past 14 days asks for a decision; a new one doesn't", () => {
    expect(sourceFlags(src({ status: "trial", since: "2026-11-10" }), {}, { now })).toContain("trial for 20 days: decide active, paused or retired");
    expect(sourceFlags(src({ status: "trial", since: "2026-11-29" }), {}, { now })).toEqual([]);
  });
  it("flags a running source with no terms verdict, one the pack turned off, and a paused one the pack still runs", () => {
    expect(sourceFlags(src({ terms: [] }), {}, { now })).toEqual(["no terms verdict recorded in policy.ts"]);
    expect(sourceFlags(src({ pack: "f.x" }), { f: { x: { enabled: false } } }, { now })).toEqual(["off in the pack"]);
    expect(sourceFlags(src({ status: "paused", pack: "f.x" }), { f: { x: { enabled: true } } }, { now })).toEqual(["paused here but on in the pack"]);
  });
  it("a legacy-only source that still runs daily is flagged while the legacy digest is off", () => {
    const s = src({ serves: ["legacy"] });
    expect(sourceFlags(s, {}, { now })).toEqual(["runs daily for the legacy digest, which is off (LEGACY_LEADS)"]);
    expect(sourceFlags(s, {}, { now, legacyOn: true })).toEqual([]);
    expect(sourceFlags(src({ serves: ["legacy"], run: { command: "pnpm x" } }), {}, { now })).toEqual([]); // local only
    const gated = src({ serves: ["legacy"], run: { command: "pnpm x", workflow: "daily", legacyGated: ["pnpm x"] } });
    expect(sourceFlags(gated, {}, { now })).toEqual([]); // its steps are gated
    expect(formatSources({}, {}, { now, sources: [gated] })).toMatch(/daily: pnpm x · skipped while LEGACY_LEADS is off/);
  });
  it("the text groups by product and shows today's use against each cap", () => {
    const t = formatSources({}, { qev: { used: 12 } }, { now, sources: [src({ caps: [{ env: "QEV_PER_DAY", default: 90, per: "day", usage: "qev" }] }), src({ id: "y", serves: ["shared"], status: "paused" })] });
    expect(t).toMatch(/^Sources: 2 \(1 active, 0 trial, 1 paused, 0 retired\)/);
    expect(t).toMatch(/Opportunity leads\n  ACTIVE  x\s+X feed/);
    expect(t).toMatch(/caps: QEV_PER_DAY 12\/90\/day/);
    expect(t).toMatch(/Providers \(resolution, people, email\)\n  PAUSED  y/);
  });
  it("a cap shows the limit in effect: the run's recorded limit, else the workflow's, else the code's", () => {
    const c = { env: "EVENT_DAILY_CAP_USD", default: 0.05, per: "day" as const, usage: "haiku_event", usd: true, workflow: 0.06 };
    expect(capText(c)).toBe("EVENT_DAILY_CAP_USD 0.060 USD/day");
    expect(capText(c, { used: 0.0994, limit: 0.25 })).toBe("EVENT_DAILY_CAP_USD 0.099/0.250 USD/day");
    expect(capText({ env: "HUNTER_PER_MONTH", default: 45, per: "month" }, { used: 27 })).toBe("HUNTER_PER_MONTH 27/45/month");
  });
  it("a source paused because it is outside the working regions isn't flagged as on in the pack", () => {
    const s = src({ status: "paused", pack: "f.x", regions: ["United States of America"] });
    expect(sourceFlags(s, { meta: { regions: ["India"] }, f: { x: true } }, { now })).toEqual([]);
    expect(sourceFlags(s, { meta: { regions: [] }, f: { x: true } }, { now })).toEqual(["paused here but on in the pack"]);
  });
});
