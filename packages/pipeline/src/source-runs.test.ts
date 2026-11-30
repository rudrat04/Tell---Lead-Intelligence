import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestDb, type TestDb } from "@tell/db/testing";
import { tracked, recentRuns, sourceHealth, sourceAlarms, type RunRow } from "./source-runs.js";

const at = (day: number) => new Date(Date.UTC(2026, 10, day, 3));
const row = (source: string, day: number, status: RunRow["status"], items = 0, note: string | null = null): RunRow => ({ source, status, items, note, at: at(day) });

describe("source health (pure)", () => {
  it("counts the newest failures and empty runs in a row; skipped runs neither break nor extend a streak", () => {
    const h = sourceHealth([
      row("tgpcb", 30, "error", 0, "HTTP 503"), row("tgpcb", 29, "skipped", 0, "not due"), row("tgpcb", 28, "error", 0, "HTTP 503"), row("tgpcb", 27, "error"), row("tgpcb", 26, "ok", 4),
      row("cppp", 30, "ok", 0), row("cppp", 29, "ok", 0), row("cppp", 28, "ok", 2),
    ]);
    const t = h.find((x) => x.source === "tgpcb")!, c = h.find((x) => x.source === "cppp")!;
    expect([t.errorsInRow, t.emptyInRow, t.lastStatus, t.lastNote, t.lastItemsAt?.getUTCDate()]).toEqual([3, 0, "error", "HTTP 503", 26]);
    expect([c.errorsInRow, c.emptyInRow, c.lastItemsAt?.getUTCDate()]).toEqual([0, 2, 28]);
  });
  it("alarms at 3 failures in a row or 7 empty runs, one line each", () => {
    const empty = Array.from({ length: 7 }, (_, i) => row("fda_letters", 30 - i, "ok", 0));
    expect(sourceAlarms(sourceHealth([row("tgpcb", 30, "error", 0, "HTTP 503"), row("tgpcb", 29, "error"), row("tgpcb", 28, "error"), ...empty, row("cppp", 30, "error")]))).toEqual([
      "fda_letters: nothing from 7 runs in a row, never any",
      "tgpcb: failed 3 runs in a row (HTTP 503)",
    ]);
  });
});

describe("tracked runs (recorded in source_runs)", () => {
  let t: TestDb;
  beforeAll(async () => { t = await startTestDb(); }, 120_000);
  afterAll(async () => { await t?.close(); });

  it("returns what the run returns, or the fallback when it throws, and records each outcome", async () => {
    const now = at(30);
    expect(await tracked("cppp", async () => ({ kept: 3, status: "ok" }), null, { now, items: (r) => r?.kept ?? 0 })).toEqual({ kept: 3, status: "ok" });
    expect(await tracked("tgpcb", async () => { throw new Error("HTTP 503 from the board"); }, "fallback", { now })).toBe("fallback");
    expect(await tracked("kspcb", async () => ({ status: "skipped", reason: "off in the pack" }), null, { now, skipped: (r) => (r?.status === "skipped" ? r.reason : null) })).toEqual({ status: "skipped", reason: "off in the pack" });
    expect(await tracked("collect:x", async () => ({ stored: 0, errors: 2 }), null, { now, failed: (r) => (r?.errors ? `${r.errors} requests failed` : null) })).toEqual({ stored: 0, errors: 2 });
    expect(await tracked("people_search:x", async () => { /* a step that returns nothing */ }, undefined, { now })).toBeUndefined();
    const rows = (await recentRuns(30, now)).map((r) => [r.source, r.status, r.items, r.note]).sort();
    expect(rows).toEqual([
      ["collect:x", "error", 0, "2 requests failed"],
      ["cppp", "ok", 3, null],
      ["kspcb", "skipped", 0, "off in the pack"],
      ["people_search:x", "ok", 0, null],
      ["tgpcb", "error", 0, "HTTP 503 from the board"],
    ]);
  });
});
