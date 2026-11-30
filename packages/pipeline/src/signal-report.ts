import type { Pack, OpportunityDef, Roster } from "@tell/config";
import { getDb, marketEvents, eventChecks, rosterMembers, and, eq, gte, inArray, sql } from "@tell/db";
import { EVENT_CHECK_FALLBACK_VERSION, EVENT_CHECK_VERSION, type EventCheck, type EventNeed } from "@tell/extract";
import { entityKey } from "@tell/intel";
import { gateEvent } from "./event-checks.js";
import { supplierBlocked } from "./trades.js";

/**
 * Which industries you can pitch (`pnpm signals:report [days]`, weekly in boards.yml): for each roster of companies you
 * would sell to (news / signals opportunities), the fact-checked signals of the last `days` (30) that pass the same
 * gate as the leads, the distinct buyers behind them, and how many companies the roster has found. The Playbook's rule:
 * 5 real signals in 30 days, or don't pitch the row. Counts only: no company or lead names.
 */

export type Verdict = "pitch" | "weak" | "none";
export interface RosterSignals { rosterId: string; label: string; industry: string; signals: number; buyers: number; members: number; resolved: number; verdict: Verdict; paused?: boolean }
export interface IndustrySignals { industry: string; label: string; verdict: Verdict; signals: number; buyers: number; members: number; rosters: RosterSignals[] }

/** The Playbook's rule (pure; exported for tests): 5+ signals from 3+ different buyers = pitch; any = weak; none = none. */
export const verdictFor = (signals: number, buyers: number): Verdict => (signals >= 5 && buyers >= 3 ? "pitch" : signals > 0 ? "weak" : "none");
const RANK: Record<Verdict, number> = { pitch: 2, weak: 1, none: 0 };

/** Rosters grouped by industry, the best roster's verdict for the industry, strongest first (pure; exported for tests). */
export function byIndustry(rows: RosterSignals[], labels: Record<string, string>): IndustrySignals[] {
  const out = new Map<string, IndustrySignals>();
  for (const r of rows) {
    const i = out.get(r.industry) ?? { industry: r.industry, label: labels[r.industry] ?? r.industry, verdict: "none" as Verdict, signals: 0, buyers: 0, members: 0, rosters: [] };
    i.rosters.push(r); i.signals += r.signals; i.buyers = Math.max(i.buyers, r.buyers); i.members += r.members;
    if (RANK[r.verdict] > RANK[i.verdict]) i.verdict = r.verdict;
    out.set(r.industry, i);
  }
  return [...out.values()].sort((a, b) => RANK[b.verdict] - RANK[a.verdict] || b.signals - a.signals);
}

/**
 * The order rosters are filled in (pure; exported for tests). Company searches are scarce (search_per_day), so rosters
 * with signals and the fewest companies go first (demand with no one to send it to), then the rest by fewest companies,
 * so every roster still fills with what's left of the day. Nothing is switched off: a roster with no signals yet is
 * only later in the queue. Rosters the report doesn't cover (federal, out of scope) keep their pack order at the end.
 */
export function fillOrder(ids: string[], rows: Pick<RosterSignals, "rosterId" | "signals" | "members">[]): string[] {
  const by = new Map(rows.map((r) => [r.rosterId, r]));
  const pos = new Map(ids.map((id, i) => [id, i]));
  const tier = (id: string) => { const r = by.get(id); return !r ? 2 : r.signals > 0 ? 0 : 1; };
  return [...ids].sort((a, b) => {
    const ta = tier(a), tb = tier(b);
    if (ta !== tb) return ta - tb;
    const ra = by.get(a), rb = by.get(b);
    if (ra && rb) return (ra.members - rb.members) || (rb.signals - ra.signals) || pos.get(a)! - pos.get(b)!;
    return pos.get(a)! - pos.get(b)!;
  });
}

export async function signalReport(pack: Pack, opts: { days?: number; now?: Date } = {}): Promise<{ days: number; checked: number; current: number; industries: IndustrySignals[] }> {
  const now = opts.now ?? new Date(), days = opts.days ?? 30, cfg = pack.opportunities, db = getDb(), region = pack.meta.regions[0] ?? "India";
  const since = new Date(now.getTime() - days * 86_400_000), blocked = supplierBlocked(cfg);
  // "none" checks too: an opportunity with an implied need (`implies`) counts its OWN events whose text names no purchase
  const rows = await db.select({ url: marketEvents.url, opp: marketEvents.opportunity, entity: marketEvents.entityName, facts: marketEvents.facts, c: eventChecks }).from(marketEvents)
    .innerJoin(eventChecks, eq(eventChecks.url, marketEvents.url))
    .where(and(inArray(eventChecks.verdict, ["ok", "none"]), gte(eventChecks.version, EVENT_CHECK_FALLBACK_VERSION), gte(marketEvents.eventDate, since)));
  const events = new Map<string, { opp: string; entity: string; region: string | null; check: EventCheck }>();
  let current = 0;
  for (const r of rows) if (!events.has(r.url)) {
    const c = r.c;
    if (c.version >= EVENT_CHECK_VERSION && c.verdict === "ok") current++;
    events.set(r.url, { opp: r.opp, entity: r.entity, region: ((r.facts ?? {}) as { region?: string | null }).region ?? null, check: { verdict: c.verdict, happened: c.happened ?? "", quote: c.quote, entitySells: c.entitySells ?? "",
      entityIndustry: c.entityIndustry ?? "other", where: c.where, stage: c.stage, stageQuote: c.stageQuote, needs: ((c.needs as EventNeed[]) ?? []).filter((n) => !blocked(n)), reason: "", source: "article", gov: (c as { gov?: EventCheck["gov"] }).gov ?? null } as EventCheck });
  }
  const counts = new Map((await db.select({ roster: rosterMembers.roster, n: sql<number>`count(*)::int`, resolved: sql<number>`count(${rosterMembers.accountId})::int` }).from(rosterMembers).groupBy(rosterMembers.roster))
    .map((r) => [r.roster, r]));
  const out: RosterSignals[] = [];
  for (const [rid, r] of Object.entries(cfg.rosters)) {
    if (r.kind === "usaspending_awardees" || !r.regions.some((x) => pack.meta.regions.length === 0 || pack.meta.regions.includes(x))) continue;
    const found = Object.entries(cfg.opportunities).find(([, o]) => o.roster === rid && o.kind !== "usaspending_expiring");
    if (!found) continue;
    const op = found[1] as Exclude<OpportunityDef, { kind: "usaspending_expiring" }>;
    const excluded = cfg.exclude_entity_industries.filter((i) => !(op.allow_entity_industries ?? []).includes(i));
    let signals = 0;
    const buyers = new Set<string>();
    const own = op.events_from ?? found[0];
    for (const e of events.values()) {
      if (e.check.verdict === "none" && (!op.implies || e.opp !== own)) continue;
      const g = gateEvent(e.check, op, r as Exclude<Roster, { kind: "usaspending_awardees" }>, region, cfg.min_stage, e.region, rid, excluded, now);
      if (g.ok) { signals++; buyers.add(entityKey(e.entity)); }
    }
    const m = counts.get(rid);
    out.push({ rosterId: rid, label: r.label, industry: r.segment, signals, buyers: buyers.size, members: m?.n ?? 0, resolved: m?.resolved ?? 0, verdict: verdictFor(signals, buyers.size), ...(r.paused ? { paused: true } : {}) });
  }
  const labels = Object.fromEntries(Object.entries(pack.icp.industries).map(([k, v]) => [k, v.label]));
  return { days, checked: [...events.values()].filter((e) => e.check.verdict === "ok").length, current, industries: byIndustry(out, labels) };
}

const WORD: Record<Verdict, string> = { pitch: "PITCH", weak: "WEAK", none: "SKIP" };
const n = (x: number, one: string, many = `${one}s`) => `${x} ${x === 1 ? one : many}`;

/** The report as text (pure; exported for tests): industries strongest first, each roster's counts under it. Pack
 *  labels and counts only, never a lead's name; still local / Telegram only (CI prints totals). */
export function formatSignalReport(r: { days: number; checked: number; current?: number; industries: IndustrySignals[] }): string {
  const lines = [`Signals per industry, last ${r.days} days (${r.checked} fact-checked events). Rule: 5+ signals from 3+ buyers = pitch.`,
    ...(r.current != null && r.current < r.checked ? [`Only ${r.current} of them are checked against the current rosters yet: a new roster's 0 can still change.`] : [])];
  for (const i of r.industries) {
    lines.push("", `${WORD[i.verdict]}  ${i.label}: ${n(i.signals, "signal")}, up to ${n(i.buyers, "buyer")} per roster, ${n(i.members, "company", "companies")} found`);
    for (const x of i.rosters) lines.push(`   ${WORD[x.verdict].padEnd(5)} ${x.label}: ${n(x.signals, "signal")} · ${n(x.buyers, "buyer")} · ${x.resolved}/${x.members} companies resolved${x.paused ? (x.verdict === "none" ? " (paused)" : " (paused: worth resuming)") : x.members === 0 ? " (roster not filled yet)" : ""}`);
  }
  return lines.join("\n");
}
