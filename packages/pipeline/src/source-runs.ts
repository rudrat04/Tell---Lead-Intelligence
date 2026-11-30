import { getDb, sourceRuns, sql, gte } from "@tell/db";
import { istDay } from "./usage.js";

/**
 * Source health (PLAN-structure.md Phase 8). Every source run is recorded (source_runs): ok, skipped (with the reason)
 * or error (thrown, or reported as an error count in its result), and how many items it produced. Before this, a
 * failing source returned zeros through a `.catch` and looked exactly like a quiet day.
 *
 * `tracked` wraps one run: it never changes what the run returns (an error still becomes the caller's fallback) and a
 * failed write never stops the run. `sourceHealth` / `sourceAlarms` read the rows back (pnpm sources, the alarm line in
 * pnpm opps). Ids and counts only: notes are cut short and hold the error text, never lead data.
 */

export type RunStatus = "ok" | "skipped" | "error";
export interface RunRow { source: string; status: RunStatus; items: number; note: string | null; at: Date }

const NOTE_MAX = 200;
const short = (s: string) => (s.length > NOTE_MAX ? `${s.slice(0, NOTE_MAX - 3)}...` : s);

export interface TrackOpts<T> {
  /** items the run produced (events stored, rows read) */
  items?: (r: T) => number;
  /** a run that didn't happen (off in the pack, nothing due): its reason; null = it ran */
  skipped?: (r: T) => string | null;
  /** a run that returned but failed (collectEvents reports `errors: n`): its message; null = fine */
  failed?: (r: T) => string | null;
  now?: Date;
}

/** Run `fn` as source `source`, record the outcome, and return its result, or `fallback` when it throws. */
export async function tracked<T>(source: string, fn: () => Promise<T>, fallback: T, opts: TrackOpts<T> = {}): Promise<T> {
  const t0 = Date.now();
  let status: RunStatus = "ok", items = 0, note: string | null = null, out = fallback;
  try {
    out = await fn();
    // (a step that returns nothing ran fine: only its own rule calls a run skipped)
    const skip = opts.skipped?.(out) ?? null;
    const fail = opts.failed?.(out) ?? null;
    if (fail) { status = "error"; note = fail; }
    else if (skip) { status = "skipped"; note = skip; }
    items = opts.items?.(out) ?? 0;
  } catch (e) {
    status = "error"; note = (e as Error)?.message ?? String(e); out = fallback;
  }
  const now = opts.now ?? new Date();
  // (getDb() throws at once without a database: the write is best effort either way)
  try { await getDb().insert(sourceRuns).values({ source, day: istDay(now), status, items: Math.max(0, Math.round(items)), note: note ? short(note) : null, ms: Date.now() - t0, at: now }); } catch { /* recording never stops a run */ }
  return out;
}

export interface SourceHealth { source: string; runs: number; lastAt: Date; lastStatus: RunStatus; lastOkAt: Date | null; lastItemsAt: Date | null; errorsInRow: number; emptyInRow: number; lastNote: string | null }

/** Health per source from its runs (pure; exported for tests): newest run, the last ok run and the last run with
 *  items, and how many of the newest runs in a row failed / ran with nothing (skipped runs don't break or extend a streak). */
export function sourceHealth(rows: RunRow[]): SourceHealth[] {
  const by = new Map<string, RunRow[]>();
  for (const r of rows) by.set(r.source, [...(by.get(r.source) ?? []), r]);
  const out: SourceHealth[] = [];
  for (const [source, rs] of by) {
    rs.sort((a, b) => b.at.getTime() - a.at.getTime());
    const ran = rs.filter((r) => r.status !== "skipped");
    let errorsInRow = 0; for (const r of ran) { if (r.status !== "error") break; errorsInRow++; }
    let emptyInRow = 0; for (const r of ran) { if (r.status !== "ok" || r.items > 0) break; emptyInRow++; }
    out.push({ source, runs: rs.length, lastAt: rs[0]!.at, lastStatus: rs[0]!.status, lastOkAt: rs.find((r) => r.status === "ok")?.at ?? null,
      lastItemsAt: rs.find((r) => r.status === "ok" && r.items > 0)?.at ?? null, errorsInRow, emptyInRow, lastNote: rs.find((r) => r.note)?.note ?? null });
  }
  return out.sort((a, b) => a.source.localeCompare(b.source));
}

/** Failing 3 runs in a row, or nothing from 7 runs in a row that did run: one line each (pure; exported for tests). */
export const ERRORS_ALARM = 3, EMPTY_ALARM = 7;
export function sourceAlarms(health: SourceHealth[]): string[] {
  const out: string[] = [];
  for (const h of health) {
    if (h.errorsInRow >= ERRORS_ALARM) out.push(`${h.source}: failed ${h.errorsInRow} runs in a row (${h.lastNote ?? "no message"})`);
    else if (h.emptyInRow >= EMPTY_ALARM) out.push(`${h.source}: nothing from ${h.emptyInRow} runs in a row${h.lastItemsAt ? `, last items ${istDay(h.lastItemsAt)}` : ", never any"}`);
  }
  return out;
}

/** Runs of the last `days` (default 30). */
export async function recentRuns(days = 30, now = new Date()): Promise<RunRow[]> {
  const rows = await getDb().select().from(sourceRuns).where(gte(sourceRuns.at, new Date(now.getTime() - days * 86_400_000))).orderBy(sql`${sourceRuns.at} desc`);
  return rows.map((r) => ({ source: r.source, status: r.status as RunStatus, items: r.items, note: r.note, at: new Date(r.at) }));
}
