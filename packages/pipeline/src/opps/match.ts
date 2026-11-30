import { toRegex, type Pack, type OpportunityDef } from "@tell/config";
import { isJointVenture, matchEvent, matchGeneral, matchValue, type MemberFacts } from "@tell/intel";
import { getDb, accounts, marketEvents, rosterMembers, opportunityMatches, and, eq, inArray, sql } from "@tell/db";
import { needFor, EVENT_CHECK_FALLBACK_VERSION, type EventNeed } from "@tell/extract";
import { eventChecks, gte } from "@tell/db";
import { tradeId, isTrade } from "../trades.js";
import { storedEvent, storedGeneral } from "./events.js";
import { oppInScope } from "./scope.js";
import { MATCHES_PER_ACCOUNT, eventsOpp, isLive } from "./shared.js";

/** Stage 3, match: every live event x every resolved roster member (own events and events routed by their needs). */

// ------------------------------------------------------------------------------------------------ 3. match


/** Every live event of the opportunity x every resolved roster member -> opportunity_matches (replaced each run). */
export async function matchOpportunity(id: string, op: OpportunityDef, pack: Pack, opts: { now?: Date } = {}): Promise<number> {
  const rosterId = op.roster;
  if (!rosterId) return 0; // a signals-only collector: its events reach companies through their needs (trades)
  const db = getDb(), now = opts.now ?? new Date();
  const all = await db.select().from(marketEvents).where(eq(marketEvents.opportunity, eventsOpp(id, op)));
  const own = all.filter((e) => isLive(op, e, pack.opportunities.window_days, now));
  const cross = op.kind !== "usaspending_expiring" ? await crossEvents(id, op, pack, new Set(own.map((e) => e.url)), now) : [];
  const evs = [...own, ...cross];
  const members = await db.select({ m: rosterMembers, domain: accounts.domain }).from(rosterMembers).innerJoin(accounts, eq(accounts.id, rosterMembers.accountId))
    .where(and(eq(rosterMembers.roster, rosterId), eq(rosterMembers.status, "resolved")));
  const byAccount = new Map<string, { row: typeof opportunityMatches.$inferInsert; v: number }[]>();
  for (const row of evs) {
    const fed = op.kind === "usaspending_expiring" ? storedEvent(row) : null, gen = op.kind !== "usaspending_expiring" ? storedGeneral(row) : null;
    if (!fed && !gen) continue;
    if (gen && !gen.entityName) continue; // (news stored before headlines had to name a company)
    for (const { m, domain } of members) {
      if (!m.accountId || isJointVenture(m.name)) continue; // (members stored before JVs were left off rosters)
      const facts = m.facts as MemberFacts;
      const hit = fed && op.kind === "usaspending_expiring" ? matchEvent(fed, { key: m.key, name: m.name, facts }, { requireAgency: op.require_agency })
        : gen && op.kind !== "usaspending_expiring" ? matchGeneral(gen, { key: m.key, name: m.name, facts, accountId: m.accountId, domain }, { regions: op.beneficiary_regions, keywords: op.keywords }) : null;
      if (!hit) continue;
      const list = byAccount.get(m.accountId) ?? byAccount.set(m.accountId, []).get(m.accountId)!;
      const v = fed ? matchValue({ fit: hit.fit, amount: fed.amount, endDate: fed.endDate, largest: facts.largest, setAside: !!fed.setAside })
        : matchValue({ fit: hit.fit, amount: 0, endDate: gen!.observedAt, strength: gen!.strength, observedAt: gen!.observedAt });
      list.push({ row: { eventId: row.id, accountId: m.accountId, roster: rosterId, fit: hit.fit, reasons: hit.reasons, matchedAt: now }, v });
    }
  }
  // two roster entries can resolve to one company ("X Pvt Ltd" and "X Limited", one website): one match per event
  const rows = [...byAccount.values()].flatMap((l) => {
    const seen = new Set<string>();
    return l.sort((a, b) => b.v - a.v).filter((x) => !seen.has(x.row.eventId) && !!seen.add(x.row.eventId)).slice(0, MATCHES_PER_ACCOUNT).map((x) => x.row);
  });
  // this opportunity's matches (its events x its roster) are rebuilt from scratch: a member loses matches it no longer earns
  const mine = [...all, ...cross].map((e) => e.id);
  for (let i = 0; i < mine.length; i += 1000) await db.delete(opportunityMatches).where(and(inArray(opportunityMatches.eventId, mine.slice(i, i + 1000)), eq(opportunityMatches.roster, rosterId)));
  for (let i = 0; i < rows.length; i += 300) {
    await db.insert(opportunityMatches).values(rows.slice(i, i + 300))
      .onConflictDoUpdate({ target: [opportunityMatches.eventId, opportunityMatches.accountId], set: { fit: sql`excluded.fit`, reasons: sql`excluded.reasons` } });
  }
  return rows.length;
}

/**
 * One signal, several businesses: events another opportunity collected whose fact-check names a need this roster's
 * trade serves (a new API plant: machinery for the machinery makers, cleanrooms for the HVAC firms, cranes for the
 * crane makers). Only checked events (verdict ok) travel, each once, while live under its own opportunity; the
 * ranking gate still checks stage, place and peer for every company.
 */
async function crossEvents(id: string, op: Exclude<OpportunityDef, { kind: "usaspending_expiring" }>, pack: Pack, ownUrls: Set<string>, now: Date): Promise<(typeof marketEvents.$inferSelect)[]> {
  const cfg = pack.opportunities, roster = op.roster ? cfg.rosters[op.roster] : undefined;
  if (!roster || roster.kind === "usaspending_awardees" || !op.verify) return [];
  const sources = Object.entries(cfg.opportunities).filter(([oid, o]) => o.kind !== "usaspending_expiring" && !o.events_from && oid !== eventsOpp(id, op)
    && (oppInScope(o, pack) || Object.entries(cfg.opportunities).some(([x, y]) => oppInScope(y, pack) && eventsOpp(x, y) === oid)));
  if (!sources.length) return [];
  const db = getDb();
  const rows = await db.select({ e: marketEvents, needs: eventChecks.needs, where: eventChecks.where }).from(marketEvents).innerJoin(eventChecks, eq(eventChecks.url, marketEvents.url))
    .where(and(inArray(marketEvents.opportunity, sources.map(([oid]) => oid)), eq(eventChecks.verdict, "ok"), gte(eventChecks.version, EVENT_CHECK_FALLBACK_VERSION)));
  const srcOp = new Map(sources);
  const group = { id: op.roster, segment: roster.segment, must: "must" in roster && roster.must ? toRegex(roster.must) : null, keywords: op.keywords };
  const seen = new Set(ownUrls), out: (typeof marketEvents.$inferSelect)[] = [];
  const trade = isTrade(op.roster!);
  for (const { e, needs, where } of rows) {
    const so = srcOp.get(e.opportunity);
    if (!so || seen.has(e.url) || !isLive(so, e, cfg.window_days, now)) continue;
    const place = where ?? ((e.facts ?? {}) as { region?: string | null }).region ?? "";
    const ns = (needs as EventNeed[]) ?? [];
    if (trade ? !ns.some((n) => tradeId(n, place) === op.roster) : !needFor(ns, group)) continue;
    seen.add(e.url);
    out.push(e);
  }
  return out;
}
