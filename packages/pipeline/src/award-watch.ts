import type { Pack } from "@tell/config";
import { serperNews, readArticle, type NewsItem } from "@tell/watchers";
import { HaikuClient, checkAward, checkBidders, namesTender, type EventCheck, type LlmClient, type AwardFound, type BiddersFound } from "@tell/extract";
import { getDb, awardWatch, eventChecks, and, eq, sql } from "@tell/db";
import { neonUsage, type UsageStore } from "./usage.js";
import { GL } from "./precedents.js";

/**
 * The award watch: every open public tender the fact-check finds (gov phase open, no winner yet) is watched until its
 * result is in the news. From its bid date (or 21 days after it was first seen, when the notice gives none) it is
 * searched every AWARD_EVERY_DAYS (4) days ("<body> <kind> tender winner", past month), read by Haiku and held to the
 * result's own words (extract/award-check.ts: the same body or size, a named winner). Found = status awarded, the
 * winner stored here and on the event's check (event_checks.gov: phase awarded, winner), so its leads now sell to the
 * winner and bidders drop out; the digest then tells the businesses that got the tender (`pendingAwards`). Given up
 * AWARD_WATCH_DAYS (120) after the bid date (150 after first seen without one): expired. Caps: AWARD_CHECKS_PER_RUN
 * (4), AWARD_PER_DAY (8) searches (usage_daily "serper_award"), AWARD_DAILY_CAP_USD (0.02, "haiku_award").
 * Until a winner is named, the bidders the news names ("bids received from ...") are searched too, at most
 * BIDDER_TRIES (2) times a tender, inside the same caps: they are the real buyers for suppliers before the award.
 */

const DAY = 86_400_000;
export const AWARD_EVERY_DAYS = 4;
export const AWARD_WATCH_DAYS = 120;
const NO_DATE_START_DAYS = 21, NO_DATE_END_DAYS = 150;

export interface WatchRow { url: string; issuer: string; headline: string; kind: string; region: string | null; scope: string | null; quantity: string | null; bidDue: string | null; firstSeenAt: Date }

/** The tenders a run's checks add to the watch (pure; exported for tests): public bodies' open tenders with a kind and
 *  no winner yet. */
export function tendersToWatch(rows: { url: string; check: EventCheck; entityName: string; headline: string; region: string | null }[]): Omit<WatchRow, "firstSeenAt">[] {
  return rows.flatMap(({ url, check: c, entityName, headline, region }) => {
    const g = c.gov;
    if (c.verdict !== "ok" || !g || g.phase !== "open" || g.winner || !g.kind || !entityName) return [];
    // the body's full name from the article when it gives one (a headline often names only the state)
    return [{ url, issuer: g.body && g.body.length > entityName.length ? g.body : entityName, headline, kind: g.kind, region: c.where ?? region, scope: g.tender?.scope || null, quantity: g.tender?.quantity || null, bidDue: g.tender?.bidDueDay ?? null }];
  });
}

/** When a watched tender is first searched, and when it is given up (pure; exported for tests). */
export function watchWindow(w: Pick<WatchRow, "bidDue" | "firstSeenAt">): { start: Date; end: Date } {
  if (w.bidDue) { const d = new Date(`${w.bidDue}T00:00:00Z`); return { start: d, end: new Date(d.getTime() + AWARD_WATCH_DAYS * DAY) }; }
  return { start: new Date(w.firstSeenAt.getTime() + NO_DATE_START_DAYS * DAY), end: new Date(w.firstSeenAt.getTime() + NO_DATE_END_DAYS * DAY) };
}
/** The news search for a tender's result (pure; exported for tests). */
export const awardQuery = (w: Pick<WatchRow, "issuer" | "kind">) => `${w.issuer} ${w.kind} tender winner`;
/** The news search for who bid (pure; exported for tests). */
export const biddersQuery = (w: Pick<WatchRow, "issuer" | "kind">) => `${w.issuer} ${w.kind} tender bids received`;
/** a headline that reports bids already in (not an invitation) */
const BIDS_REPORTED = /\b(receive[sd]?|got|gets|attracts?|draws?)\b.{0,30}\bbids?\b|\bbids? (from|received|submitted)\b|\bbidders\b|technically qualified|shortlist|in the fray|\bL1\b/i;
/** searches for a tender's bidders before giving up on naming them */
export const BIDDER_TRIES = 2;

export async function watchTenders(rows: Omit<WatchRow, "firstSeenAt">[], now: Date): Promise<number> {
  const db = getDb();
  for (const r of rows) await db.insert(awardWatch).values({ ...r, firstSeenAt: now, nextCheckAt: now })
    .onConflictDoUpdate({ target: awardWatch.url, set: { bidDue: sql`coalesce(excluded.bid_due, ${awardWatch.bidDue})` } });
  return rows.length;
}

export interface AwardWatchDeps { llm?: (LlmClient & { spent?: number }) | null; news?: ((q: string, gl: string) => Promise<NewsItem[]>) | null; usage?: UsageStore;
  /** a result's full article (watchers readArticle); null = off */
  article?: ((url: string) => Promise<{ text: string } | null>) | null }

/** Search the due tenders for their result; returns counts only. */
export async function runAwardWatch(opts: { now: Date; deps?: AwardWatchDeps }): Promise<{ watching: number; checked: number; found: number; expired: number; bidders: number }> {
  const db = getDb(), now = opts.now, usage = opts.deps?.usage ?? neonUsage();
  const rows = await db.select().from(awardWatch).where(eq(awardWatch.status, "watching"));
  let expired = 0;
  const due: typeof rows = [];
  for (const r of rows) {
    const w = watchWindow({ bidDue: r.bidDue, firstSeenAt: new Date(r.firstSeenAt) });
    if (now > w.end) { await db.update(awardWatch).set({ status: "expired" }).where(eq(awardWatch.url, r.url)); expired++; continue; }
    if (now >= w.start && now >= new Date(r.nextCheckAt)) due.push(r);
  }
  // the longest-unchecked first, so every tender gets its turn
  due.sort((a, b) => new Date(a.nextCheckAt).getTime() - new Date(b.nextCheckAt).getTime());
  const perRun = Number(process.env.AWARD_CHECKS_PER_RUN ?? 4), perDay = Number(process.env.AWARD_PER_DAY ?? 8), capUsd = Number(process.env.AWARD_DAILY_CAP_USD ?? 0.02);
  let llm = opts.deps?.llm;
  if (llm === undefined) { const left = capUsd - (await usage.spentToday("haiku_award")); llm = process.env.ANTHROPIC_API_KEY && left > 0.001 ? new HaikuClient({ capUsd: left }) : null; }
  let news = opts.deps?.news;
  if (news === undefined) { const key = process.env.SERPER_API_KEY; news = key ? (q: string, gl: string) => serperNews({ apiKey: key, country: gl, timeRange: "m" })(q) : null; }
  let checked = 0, found = 0;
  for (const r of due) {
    if (!llm || !news || checked >= perRun) break;
    const gl = GL[r.region ?? ""];
    if (!gl) { await db.update(awardWatch).set({ status: "expired" }).where(eq(awardWatch.url, r.url)); expired++; continue; }
    if ((await usage.spentToday("serper_award")) >= perDay) break;
    await usage.addSpend("serper_award", 1, perDay);
    checked++;
    const items = await news(awardQuery(r), gl).catch(() => null);
    const before = llm.spent ?? 0;
    const hit = items ? await checkAward(llm, { issuer: r.issuer, kind: r.kind, scope: r.scope, quantity: r.quantity, place: r.region, bidDue: r.bidDue }, items).catch(() => undefined) : undefined;
    if (llm.spent != null) await usage.addSpend("haiku_award", llm.spent - before, capUsd);
    // a failed search or read is tried again tomorrow; "not yet" waits AWARD_EVERY_DAYS
    const next = new Date(now.getTime() + (hit === undefined ? 1 : AWARD_EVERY_DAYS) * DAY);
    if (!hit) { await db.update(awardWatch).set({ checks: sql`${awardWatch.checks} + 1`, nextCheckAt: next }).where(eq(awardWatch.url, r.url)); continue; }
    found++;
    await recordAward(r.url, hit, now);
  }
  // no winner yet: who bid (the news names bidders at bid opening), searched at most BIDDER_TRIES times a tender, after
  // the award searches and inside the same daily cap
  let bidders = 0;
  for (const r of due) {
    if (!llm || !news || checked >= perRun * 2) break;
    if (r.bidders || r.bidderChecks >= BIDDER_TRIES) continue;
    const [now2] = await db.select({ status: awardWatch.status }).from(awardWatch).where(eq(awardWatch.url, r.url));
    if (now2?.status !== "watching") continue;
    const gl = GL[r.region ?? ""];
    if (!gl || (await usage.spentToday("serper_award")) >= perDay) break;
    await usage.addSpend("serper_award", 1, perDay);
    checked++;
    let items = await news(biddersQuery(r), gl).catch(() => null);
    // headlines give a count ("receives bids from 21 firms"); the names are in the article: the first result about this
    // tender that speaks of bids is read in full (robots respected)
    const tender = { issuer: r.issuer, kind: r.kind, scope: r.scope, quantity: r.quantity, place: r.region, bidDue: r.bidDue };
    const pick = items?.find((i) => BIDS_REPORTED.test(i.title) && !/\binvit|\bfloat|\bissues?\b|\bseeks?\b/i.test(i.title) && namesTender(`${i.title}\n${i.snippet ?? ""}`, tender));
    if (items && pick) {
      const a = await (opts.deps?.article === undefined ? readArticle : opts.deps.article ?? (async () => null))(pick.url).catch(() => null);
      if (a) items = items.map((i) => (i === pick ? { ...i, snippet: a.text.slice(0, 6000) } : i));
    }
    const before = llm.spent ?? 0;
    const hit = items ? await checkBidders(llm, { issuer: r.issuer, kind: r.kind, scope: r.scope, quantity: r.quantity, place: r.region, bidDue: r.bidDue }, items).catch(() => undefined) : undefined;
    if (llm.spent != null) await usage.addSpend("haiku_award", llm.spent - before, capUsd);
    if (hit === undefined) continue; // failed: tried again next run, not counted
    await db.update(awardWatch).set({ bidderChecks: sql`${awardWatch.bidderChecks} + 1`, ...(hit ? { bidders: hit } : {}) }).where(eq(awardWatch.url, r.url));
    if (hit) bidders++;
  }
  return { watching: rows.length - expired, checked, found, expired, bidders };
}

/** The award, on the watch and on the event's check: its leads now sell to the winner, and bidding is over. */
export async function recordAward(url: string, hit: AwardFound, now: Date): Promise<void> {
  const db = getDb();
  await db.update(awardWatch).set({ status: "awarded", winner: hit, awardedAt: now, checks: sql`${awardWatch.checks} + 1` }).where(eq(awardWatch.url, url));
  const winner = JSON.stringify({ name: hit.winner, quote: hit.quote, ...(hit.others?.length ? { others: hit.others } : {}) });
  await db.update(eventChecks).set({ gov: sql`jsonb_set(jsonb_set(${eventChecks.gov}, '{winner}', ${winner}::jsonb), '{phase}', '"awarded"'::jsonb)` })
    .where(and(eq(eventChecks.url, url), sql`${eventChecks.gov} is not null`));
}

export interface PendingAward { url: string; issuer: string; headline: string; winner: AwardFound; awardedAt: Date }
/** Awards not yet sent to the businesses that got the tender. */
export async function pendingAwards(): Promise<PendingAward[]> {
  const rows = await getDb().select().from(awardWatch).where(and(eq(awardWatch.status, "awarded"), sql`${awardWatch.notifiedAt} is null`));
  return rows.map((r) => ({ url: r.url, issuer: r.issuer, headline: r.headline, winner: r.winner as AwardFound, awardedAt: new Date(r.awardedAt ?? r.firstSeenAt) }));
}
export async function markAwardNotified(url: string, now: Date): Promise<void> {
  await getDb().update(awardWatch).set({ notifiedAt: now }).where(eq(awardWatch.url, url));
}
