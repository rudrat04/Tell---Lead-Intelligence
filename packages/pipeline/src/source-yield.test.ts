import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestDb, type TestDb } from "@tell/db/testing";
import { getDb, accounts, marketEvents, eventChecks, opportunityMatches, deliveries, labels } from "@tell/db";
import { sourceYield, yieldVerdict, formatYield, type YieldRow } from "./source-yield.js";

const NOW = new Date("2026-11-30T03:00:00Z");
const ago = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const y = (o: Partial<YieldRow>): YieldRow => ({ opportunity: "c", events: 0, checked: 0, checkedOk: 0, matched: 0, delivered: 0, good: 0, bad: 0, outcomes: 0, ...o });

describe("yield verdicts (pure)", () => {
  it("keep what was liked or acted on; watch what matches; pause only after 14 days with nothing", () => {
    expect(yieldVerdict(y({ events: 5, checked: 5, checkedOk: 3, matched: 3, delivered: 2, good: 1 }), 30)).toBe("keep: liked or acted on");
    expect(yieldVerdict(y({ events: 5, checked: 5, checkedOk: 3, matched: 3, delivered: 3, bad: 3 }), 30)).toBe("review: every lead marked bad");
    expect(yieldVerdict(y({ events: 5, checked: 5, checkedOk: 2, matched: 1 }), 30)).toBe("watch: matches companies, none sent yet");
    expect(yieldVerdict(y({ events: 5, checked: 5, checkedOk: 2 }), 30)).toBe("watch: real signals, no company to sell to (fill its roster?)");
    expect(yieldVerdict(y({ events: 9 }), 30)).toMatch(/^not fact-checked/);
    expect(yieldVerdict(y({ events: 9, checked: 9 }), 30)).toBe("pause candidate: checked, none passed the fact-check");
    expect(yieldVerdict(y({ events: 9, checked: 9 }), 7)).toBe("too early");
    expect(yieldVerdict(y({}), 30)).toBe("pause candidate: brought nothing");
  });
  it("CI gets the totals only (collector ids are pack details)", () => {
    const t = formatYield([y({ opportunity: "in_secret_collector", events: 4, checked: 4, checkedOk: 2, matched: 2, delivered: 1, good: 1 })], 30, false);
    expect(t).toBe("Yield, last 30 days: 1 collectors · 4 events → 2 fact-checked ok → 2 matched → 1 leads → 1 👍 / 0 👎");
    expect(t).not.toContain("in_secret_collector");
  });
});

describe("yield funnel (SQL)", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await startTestDb();
    const db = getDb();
    const [a, b] = await db.insert(accounts).values([{ domain: "granite.example" }, { domain: "basalt.example" }]).returning({ id: accounts.id });
    const ev = async (opp: string, key: string, days: number) => (await db.insert(marketEvents).values({ opportunity: opp, key, entityName: "Topaz", quote: "q", url: `https://n.example/${key}`, facts: {}, firstSeenAt: ago(days), lastSeenAt: NOW }).returning({ id: marketEvents.id }))[0]!.id;
    const e1 = await ev("tenders", "t1", 3), e2 = await ev("tenders", "t2", 4);
    await ev("tenders", "old", 60); // outside the window
    await ev("launches", "l1", 2);
    await db.insert(eventChecks).values([
      { url: "https://n.example/t1", verdict: "ok", needs: [], source: "article", version: 6 },
      { url: "https://n.example/t2", verdict: "none", needs: [], source: "article", version: 6 },
      { url: "https://n.example/l1", verdict: "unclear", needs: [], source: "headline", version: 6 },
    ]);
    await db.insert(opportunityMatches).values([{ eventId: e1, accountId: a!.id, roster: "cranes", fit: 1, reasons: [] }, { eventId: e1, accountId: b!.id, roster: "cranes", fit: 1, reasons: [] }, { eventId: e2, accountId: a!.id, roster: "cranes", fit: 1, reasons: [] }]);
    // one signal, two businesses: two leads
    const [d1, d2] = await db.insert(deliveries).values([
      { accountId: a!.id, kind: "opportunity", configVersion: "t", deliveredAt: ago(1), context: { topEvents: ["https://n.example/t1"] } },
      { accountId: b!.id, kind: "opportunity", configVersion: "t", deliveredAt: ago(1), context: { topEvents: ["https://n.example/t1", "https://n.example/t2"] } },
    ]).returning({ id: deliveries.id });
    await db.insert(labels).values([{ deliveryId: d1!.id, label: "good", outcome: "replied" }, { deliveryId: d2!.id, label: "bad" }]);
  }, 120_000);
  afterAll(async () => { await t?.close(); });

  it("counts each collector's events, checks, matches, leads and labels in the window", async () => {
    expect(await sourceYield(30, NOW)).toEqual([
      { opportunity: "tenders", events: 2, checked: 2, checkedOk: 1, matched: 2, delivered: 2, good: 1, bad: 1, outcomes: 1 },
      { opportunity: "launches", events: 1, checked: 1, checkedOk: 0, matched: 0, delivered: 0, good: 0, bad: 0, outcomes: 0 },
    ]);
  });
});
