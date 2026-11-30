import { getDb, leadTrace, accounts, and, eq, gte, sql } from "@tell/db";
import { istDay } from "../usage.js";

/**
 * The lead trace: where each company x opportunity stopped in a run and why (gate, best, held, proof, pool, min_score,
 * cut) or that it became a lead. Collected in memory by the ranking stages and written once on real runs
 * (table lead_trace, 30 days). `pnpm leads:why <domain>` reads it back.
 */
export type TraceStage = "gate" | "best" | "held" | "proof" | "pool" | "min_score" | "cut" | "qa" | "lead";
export interface TraceRow { accountId: string; opportunity: string; eventUrl?: string | null; stage: TraceStage; reason: string; score?: number | null }

export async function writeTrace(rows: TraceRow[], now: Date): Promise<number> {
  if (!rows.length) return 0;
  const db = getDb(), day = istDay(now);
  for (let i = 0; i < rows.length; i += 500) {
    await db.insert(leadTrace).values(rows.slice(i, i + 500).map((r) => ({ day, accountId: r.accountId, opportunity: r.opportunity, eventUrl: r.eventUrl ?? null, stage: r.stage, reason: r.reason, score: r.score ?? null, at: now })));
  }
  return rows.length;
}

/** A company's trace rows of the last `days` (by domain or a name fragment), newest run first. */
export async function traceFor(who: string, days = 7, now = new Date()): Promise<{ day: string; domain: string; opportunity: string; eventUrl: string | null; stage: string; reason: string; score: number | null }[]> {
  const since = istDay(new Date(now.getTime() - days * 86_400_000));
  const rows = await getDb().select({ day: leadTrace.day, domain: accounts.domain, name: accounts.name, opportunity: leadTrace.opportunity, eventUrl: leadTrace.eventUrl, stage: leadTrace.stage, reason: leadTrace.reason, score: leadTrace.score, at: leadTrace.at })
    .from(leadTrace).innerJoin(accounts, eq(accounts.id, leadTrace.accountId))
    .where(and(gte(leadTrace.day, since), sql`(${accounts.domain} = ${who.toLowerCase()} or ${accounts.name} ilike ${`%${who}%`})`))
    .orderBy(sql`${leadTrace.day} desc, ${leadTrace.at} desc`);
  return rows.map(({ name: _n, at: _a, ...r }) => r);
}
