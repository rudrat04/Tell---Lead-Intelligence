import { SET_ASIDE_CODES, toRegex, inScope, type Pack, type Roster, type OpportunityDef } from "@tell/config";
import { searchJSearch, jsearchProvider, type JSearchJob, type JSearchQuery } from "@tell/watchers";
import { monthUsed, countRequest } from "../discover-jsearch.js";
import { looksLikeStaffing } from "@tell/intel";
import { searchFedAwards, companyKey, serperNews, companyFromHeadline, type FedAward, type NewsItem } from "@tell/watchers";
import { neonUsage, type UsageStore } from "../usage.js";
import { expiringEvents, eventQuote, type OppEvent, type GeneralEvent } from "@tell/intel";
import { getDb, accounts, marketEvents, and, eq, sql } from "@tell/db";
import { DAY, type FedOpp, type FedRoster, type Fetch, dueQueries, families, markQuery } from "./shared.js";

/** Stage 2, events: news, jobs, signals and federal contracts stored as market_events. */

// ------------------------------------------------------------------------------------------------ 2. events

type EventOpts = { now?: Date; fetch?: Fetch; force?: boolean; pack?: Pack; news?: (q: string, country: string) => Promise<NewsItem[]>; usage?: UsageStore };

/** Collect one opportunity's events (an opportunity with events_from collects none of its own). */
export async function collectEvents(id: string, op: OpportunityDef, r: Roster | undefined, opts: EventOpts = {}): Promise<{ fetched: number; stored: number; errors: number; skipped?: boolean }> {
  if (op.kind === "usaspending_expiring") return r?.kind === "usaspending_awardees" ? collectFedEvents(id, op, r, opts) : { fetched: 0, stored: 0, errors: 0, skipped: true };
  if (op.events_from) return { fetched: 0, stored: 0, errors: 0, skipped: true };
  if (op.kind === "news") return opts.pack ? collectNewsEvents(id, op, opts.pack, opts) : { fetched: 0, stored: 0, errors: 0, skipped: true };
  if (op.kind === "jobs") return opts.pack ? collectJobsEvents(id, op, opts.pack, opts) : { fetched: 0, stored: 0, errors: 0, skipped: true };
  if (!op.types.length) return { fetched: 0, stored: 0, errors: 0, skipped: true }; // a trade: its events come through their needs
  return collectSignalEvents(id, op, opts);
}

/** Headlines -> events (pure; exported for tests): the headline must match `must` and not `exclude`; the company before
 *  the verb is who it is about (kept by name only); a headline naming no company is not an event. */
export function newsEvents(items: NewsItem[], op: Extract<OpportunityDef, { kind: "news" }>, now: Date): { key: string; entityName: string; quote: string; url: string; at: Date }[] {
  const verbs = new RegExp(`\\s+(?:${op.verbs})\\b`, "i"), must = op.must ? toRegex(op.must) : null, exclude = op.exclude ? toRegex(op.exclude) : null;
  const seen = new Set<string>();
  return items.flatMap((i) => {
    if ((must && !must.test(i.title)) || (exclude && exclude.test(i.title)) || seen.has(i.url)) return [];
    seen.add(i.url);
    const at = i.postedAt && i.postedAt <= now ? i.postedAt : now;
    if (now.getTime() - at.getTime() > op.max_age_days * DAY) return [];
    // a headline that names no company before the verb is a roundup or a press note ("Manufacturing Momentum: ..."), not an event
    const entityName = companyFromHeadline(i.title, verbs);
    if (!entityName) return [];
    return [{ key: i.url, entityName, quote: `${i.title}${i.outlet ? ` (${i.outlet})` : ""}`, url: i.url, at }];
  });
}

async function storeGeneral(id: string, evs: { key: string; entityName: string; quote: string; url: string; at: Date; facts: Record<string, unknown> }[], now: Date) {
  const db = getDb();
  for (const e of evs) {
    await db.insert(marketEvents).values({ opportunity: id, key: e.key, entityName: e.entityName || "?", entityKey: e.entityName ? companyKey(e.entityName) : null, quote: e.quote.slice(0, 500), url: e.url, eventDate: e.at, facts: e.facts, firstSeenAt: now, lastSeenAt: now })
      .onConflictDoUpdate({ target: [marketEvents.opportunity, marketEvents.key], set: { lastSeenAt: now, facts: sql`excluded.facts` } });
  }
}

async function dropOld(id: string, maxAgeDays: number, now: Date) {
  await getDb().delete(marketEvents).where(and(eq(marketEvents.opportunity, id), sql`${marketEvents.eventDate} < ${new Date(now.getTime() - (maxAgeDays + 30) * DAY)}`));
}

async function collectNewsEvents(id: string, op: Extract<OpportunityDef, { kind: "news" }>, pack: Pack, opts: EventOpts): Promise<{ fetched: number; stored: number; errors: number; skipped?: boolean }> {
  const now = opts.now ?? new Date(), usage = opts.usage ?? neonUsage(), cap = pack.opportunities.news_per_day, key = process.env.SERPER_API_KEY;
  const news = opts.news ?? (key ? (q: string, c: string) => serperNews({ apiKey: key, country: c, timeRange: "w" })(q) : null);
  if (!news) return { fetched: 0, stored: 0, errors: 0, skipped: true };
  const due = opts.force ? op.queries : await dueQueries(`opp-query:${id}`, op.queries, op.refresh_days, now);
  let fetched = 0, stored = 0, errors = 0;
  for (const q of due) {
    if ((await usage.spentToday("serper_opps")) >= cap) break;
    await usage.addSpend("serper_opps", 1, cap);
    try {
      const items = await news(q, op.country);
      fetched += items.length;
      const evs = newsEvents(items, op, now);
      await storeGeneral(id, evs.map((e) => ({ ...e, facts: { kind: "news", region: op.region, strength: op.strength } })), now);
      stored += evs.length;
      await markQuery(`opp-query:${id}`, q, now);
    } catch { errors++; }
  }
  await dropOld(id, op.max_age_days, now);
  return { fetched, stored, errors };
}

/** Job postings -> events (pure; exported for tests): the posting must say the role is for a new site (`site`), the
 *  employer is who it's about (staffing agencies posting for a client are not), and the quote carries the posting's own
 *  words about the site so the fact-check can hold them. */
export function jobsEvents(jobs: JSearchJob[], op: Extract<OpportunityDef, { kind: "jobs" }>, now: Date): { key: string; entityName: string; quote: string; url: string; at: Date }[] {
  const site = toRegex(op.site), exclude = op.exclude ? toRegex(op.exclude) : null, seen = new Set<string>();
  return jobs.flatMap((j) => {
    const text = `${j.title}. ${j.description ?? ""}`.replace(/\s+/g, " ");
    const m = site.exec(text);
    if (!m || (exclude && exclude.test(text)) || !j.employer || looksLikeStaffing(j.employer, [text], [j.title]) || seen.has(j.jobId)) return [];
    seen.add(j.jobId);
    const at = j.postedAt && j.postedAt <= now ? j.postedAt : now;
    if (now.getTime() - at.getTime() > op.max_age_days * DAY) return [];
    // the sentence around the site words (what the check reads when the job page can't be fetched)
    const start = Math.max(0, text.lastIndexOf(". ", m.index) + 2), end = text.indexOf(". ", m.index + m[0].length);
    const said = text.slice(start, end < 0 ? Math.min(text.length, m.index + 250) : end + 1).slice(0, 300).trim();
    // "exposure to greenfield projects preferred" asks about the candidate, it says nothing about a new site
    if (/\b(exposure|experience|preferred|knowledge|familiar|worked|background|track record|candidates?)\b/i.test(said)) return [];
    return [{ key: `jsearch:${j.jobId}`, entityName: j.employer.trim(), quote: `${j.employer.trim()} is hiring a ${j.title.trim()}${j.location ? ` (${j.location})` : ""}: "${said}"`, url: j.applyLink, at }];
  });
}

/** Job postings for a new site, inside the JSearch monthly quota (shared with sources.jsearch) and the op's per_day. */
async function collectJobsEvents(id: string, op: Extract<OpportunityDef, { kind: "jobs" }>, pack: Pack, opts: EventOpts & { jobs?: (q: JSearchQuery) => Promise<JSearchJob[]> }): Promise<{ fetched: number; stored: number; errors: number; skipped?: boolean }> {
  const now = opts.now ?? new Date(), perMonth = pack.sources.jsearch.per_month;
  const search = opts.jobs ?? (jsearchProvider() ? (q: JSearchQuery) => searchJSearch(q) : null);
  if (!search) return { fetched: 0, stored: 0, errors: 0, skipped: true };
  const pairs = op.locations.flatMap((p) => op.queries.map((query) => ({ query, ...p })));
  const keyOf = (p: (typeof pairs)[number]) => `${p.query}|${p.location}`;
  const dueKeys = new Set(opts.force ? pairs.map(keyOf) : await dueQueries(`opp-jobs:${id}`, pairs.map(keyOf), op.refresh_days, now));
  let fetched = 0, stored = 0, errors = 0, n = 0;
  for (const p of pairs.filter((x) => dueKeys.has(keyOf(x)))) {
    if (n >= op.per_day || (await monthUsed("jsearch", now)) >= perMonth) break;
    await countRequest("jsearch", perMonth, now);
    n++;
    try {
      const jobs = await search({ query: p.query, location: p.location, country: p.country, datePosted: op.date_posted });
      fetched += jobs.length;
      const evs = jobsEvents(jobs, op, now);
      await storeGeneral(id, evs.map((e) => ({ ...e, facts: { kind: "jobs", region: op.region, strength: op.strength } })), now);
      stored += evs.length;
      await markQuery(`opp-jobs:${id}`, keyOf(p), now);
    } catch { errors++; }
  }
  await dropOld(id, op.max_age_days, now);
  return { fetched, stored, errors };
}

/** Signals the sources already collected -> events. The account that has the signal is the entity (excluded). */
async function collectSignalEvents(id: string, op: Extract<OpportunityDef, { kind: "signals" }>, opts: EventOpts): Promise<{ fetched: number; stored: number; errors: number }> {
  const db = getDb(), now = opts.now ?? new Date();
  const rows = (await db.execute(sql`
    select s.id, s.type, s.strength, s.evidence_quote as quote, s.evidence_url as url, s.observed_at as at, a.id as account_id, a.domain, a.name, a.region, a.segment
    from signals s join accounts a on a.id = s.account_id
    where s.type in (${sql.join(op.types.map((t) => sql`${t}`), sql`, `)}) and s.observed_at >= ${new Date(now.getTime() - op.max_age_days * DAY)}
    order by s.observed_at desc limit 2000`)).rows as { id: string; type: string; strength: number; quote: string; url: string; at: string; account_id: string; domain: string; name: string | null; region: string | null; segment: string | null }[];
  const scope = opts.pack?.meta.regions ?? [];
  const keep = rows.filter((r) => (!op.entity_regions.length || (r.region && op.entity_regions.includes(r.region))) && (!op.entity_segments.length || (r.segment && op.entity_segments.includes(r.segment)))
    && inScope(scope, [r.region]));
  await storeGeneral(id, keep.map((r) => ({ key: r.id, entityName: r.name ?? r.domain, quote: r.quote, url: r.url, at: new Date(r.at),
    facts: { kind: "signal", type: r.type, region: r.region, segment: r.segment, strength: r.strength, accountId: r.account_id, domain: r.domain } })), now);
  await dropOld(id, op.max_age_days, now);
  return { fetched: rows.length, stored: keep.length, errors: 0 };
}

/** A stored news / signal event as the matcher's event (pure; exported for tests). */
export function storedGeneral(row: { key: string; entityName: string; entityKey: string | null; eventDate: Date | null; facts: unknown; quote: string; url: string }): GeneralEvent | null {
  const f = (row.facts ?? {}) as { region?: string | null; strength?: number; accountId?: string; domain?: string };
  if (!row.eventDate) return null;
  return { key: row.key, entityName: row.entityName === "?" ? "" : row.entityName, entityKey: row.entityKey ?? "", entityAccountId: f.accountId ?? null, entityDomain: f.domain ?? null,
    region: f.region ?? null, quote: row.quote, url: row.url, strength: f.strength ?? 3, observedAt: new Date(row.eventDate) };
}

/** Contracts ending in the opportunity's window -> market_events (one row per award; re-runs refresh it). */
async function collectFedEvents(id: string, op: FedOpp, r: FedRoster, opts: EventOpts = {}): Promise<{ fetched: number; stored: number; errors: number; skipped?: boolean }> {
  const db = getDb(), now = opts.now ?? new Date(), fetch = opts.fetch ?? searchFedAwards;
  const [last] = await db.select({ at: sql<Date | null>`max(${marketEvents.lastSeenAt})` }).from(marketEvents).where(eq(marketEvents.opportunity, id));
  if (!opts.force && last?.at && now.getTime() - new Date(last.at).getTime() < op.refresh_days * DAY) return { fetched: 0, stored: 0, errors: 0, skipped: true };
  const awards: FedAward[] = [];
  let errors = 0;
  for (const naics of op.naics.length ? op.naics : r.naics) for (const fam of families(op.set_asides)) {
    try {
      awards.push(...await fetch({ naics, setAside: fam, setAsideCodes: fam ? SET_ASIDE_CODES[fam] : [], start: new Date(now.getTime() - 2 * 365 * DAY), end: now,
        sort: "End Date", maxPages: op.max_pages, minAmount: op.min_amount, endAfter: new Date(now.getTime() + op.min_days * DAY) }));
    } catch { errors++; }
  }
  const evs = expiringEvents(awards, { minDays: op.min_days, maxDays: op.max_days, minAmount: op.min_amount, includeOrders: op.include_orders }, now);
  for (const e of evs) {
    const facts = { naics: e.naics, agency: e.agency, subAgency: e.subAgency, setAside: e.setAside, state: e.state, uei: e.uei, description: e.description, parent: awards.find((a) => a.awardId === e.key)?.parent ?? null };
    await db.insert(marketEvents).values({ opportunity: id, key: e.key, entityName: e.entityName, entityKey: e.entityKey, owner: e.agency, quote: eventQuote(e), url: e.url, amount: e.amount, eventDate: e.endDate, facts, firstSeenAt: now, lastSeenAt: now })
      .onConflictDoUpdate({ target: [marketEvents.opportunity, marketEvents.key], set: {
        lastSeenAt: now, quote: sql`excluded.quote`, amount: sql`excluded.amount`, eventDate: sql`excluded.event_date`,
        // a set-aside found once stays (a later query may miss the family page)
        // (->'setAside' is a JSON null, not SQL NULL, when this run missed it: nullif makes coalesce see it)
        facts: sql`excluded.facts || jsonb_build_object('setAside', coalesce(nullif(excluded.facts->'setAside', 'null'::jsonb), ${marketEvents.facts}->'setAside', 'null'::jsonb))`,
      } });
  }
  // a complete re-read is the truth: events it no longer returns (end date moved out, now an order) go, with their matches
  if (!errors) await db.delete(marketEvents).where(and(eq(marketEvents.opportunity, id), sql`${marketEvents.lastSeenAt} < ${now}`));
  return { fetched: awards.length, stored: evs.length, errors };
}

/** A stored event row as the matcher's event (pure; exported for tests). */
export function storedEvent(row: { key: string; entityName: string; entityKey: string | null; amount: number | null; eventDate: Date | null; facts: unknown; url: string }): OppEvent | null {
  const f = (row.facts ?? {}) as { naics?: string; agency?: string; subAgency?: string; setAside?: string | null; uei?: string | null; description?: string; state?: string | null };
  if (!row.eventDate || !f.naics) return null;
  return { key: row.key, entityName: row.entityName, entityKey: row.entityKey ?? companyKey(row.entityName), uei: f.uei ?? null, amount: row.amount ?? 0, endDate: new Date(row.eventDate),
    naics: f.naics, agency: f.agency ?? "", subAgency: f.subAgency ?? "", setAside: f.setAside ?? null, description: f.description ?? "", state: f.state ?? null, url: row.url };
}
