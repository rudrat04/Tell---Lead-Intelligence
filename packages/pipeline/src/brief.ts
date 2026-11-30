import { toRegex, type Brief, type Pack } from "@tell/config";
import { getDb, marketEvents, eventChecks, and, eq, gte } from "@tell/db";
import { serperNews, companyFromHeadline, type NewsItem } from "@tell/watchers";
import { EVENT_CHECK_FALLBACK_VERSION, type EventCheck, type EventNeed, type Stage } from "@tell/extract";
import { entityKey, fullEntityName, topicWords, type SignalPerson } from "@tell/intel";
import { eventChecksFor, type EventToCheck, type EventCheckDeps } from "./event-checks.js";
import { peopleAt, signalDomain, type PeopleWant, type SignalContactDeps } from "./signal-contacts.js";
import { findSureEmail, isSureEmail } from "./email-apis.js";
import { HEADLINE_VERBS, BRIEF_OPP } from "./feeds.js";
import { companyKey } from "@tell/watchers";
import { neonUsage, type UsageStore } from "./usage.js";

/**
 * A free sample for one prospect from a client brief (`pnpm brief <file.yaml>`, local only; config/brief.ts says what a
 * brief holds). Signals already fact-checked in the brief's window and regions, plus narrow news searches (topics x
 * priority areas, then regions), each headline fact-checked; kept when the event company makes things (not a public
 * body, not an excluded industry) and its needs + text match the brief's `must`; scored by the brief's weights; one
 * lead per company; people at the strongest, sure emails at the top ones. Nothing is delivered or recorded as a lead.
 */

const DAY = 86_400_000;
const words = (xs: string[]) => xs.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
/** a regex for any of these place words (pure; exported for tests) */
export const placeRe = (xs: string[]) => new RegExp(`\\b(?:${words(xs)})\\b`, "i");

export interface BriefLead {
  score: number; entity: string; title: string; url: string; date: string; stage: Stage; industry: string; sells: string; happened: string; stageQuote: string | null;
  needs: string; crore: number; area: string | null; region: string | null; also: string[]; people: SignalPerson[];
  /** one of the client's own customers (brief `watch`) */
  customer: string | null;
}
export interface BriefResult { brief: Brief; leads: BriefLead[]; counts: { stored: number; searches: number; headlines: number; checked: number; candidates: number; kept: number } }

/** The searches to run (pure; exported for tests): the brief's own queries, then rounds over every area (priority
 *  areas, then regions), each round giving each area the next topic, so a short budget still reaches every area. */
export function briefQueries(b: Pick<Brief, "queries" | "topics" | "priority_areas" | "regions">, max: number): string[] {
  const out: string[] = [], areas = [...new Set([...b.priority_areas, ...b.regions])], T = b.topics.length;
  const add = (q: string) => { if (out.length < max && !out.includes(q)) out.push(q); };
  for (const q of b.queries) add(q);
  for (let round = 0; round < T && out.length < max; round++) areas.forEach((area, i) => add(`${b.topics[(i + round) % T]} ${area}`));
  return out.slice(0, max);
}

const tier = (tiers: [number, number][], v: number, cmp: (a: number, b: number) => boolean) => tiers.find(([k]) => cmp(v, k))?.[1];
import { crores } from "./size-fit.js";
export { crores };

export interface Candidate { entity: string; title: string; url: string; date: string; check: EventCheck }

/** which watched customer a lead is (pure; exported for tests): the watch name whose distinctive word the company carries */
export const watchedAs = (entity: string, watch: string[]) => watch.find((w) => companyWord(w) === companyWord(entity)) ?? null;

/** Filter, score and keep one lead per company (pure; exported for tests). */
export function scoreBrief(cands: Candidate[], b: Brief, now: Date): Omit<BriefLead, "people">[] {
  const inRegion = placeRe([...b.regions, ...b.priority_areas, ...b.places]), priority = b.priority_areas.length ? placeRe(b.priority_areas) : null;
  const must = b.must ? toRegex(b.must) : null, exclude = b.exclude ? toRegex(b.exclude) : null, strong = toRegex(b.score.strong.pattern), bonus = b.score.bonus.map((x) => [toRegex(x.pattern), x.points] as const);
  const since = now.getTime() - b.days * DAY, byCo = new Map<string, Omit<BriefLead, "people">>();
  for (const x of cands) {
    const c = x.check;
    if (c.verdict !== "ok" || !c.stage || x.entity === "?" || b.exclude_industries.includes(c.entityIndustry) || (b.skip_public_bodies && c.gov)) continue;
    const date = Date.parse(x.date);
    if (!Number.isFinite(date) || date < since) continue;
    const text = `${x.title} ${c.happened} ${c.stageQuote ?? ""}`, needs = c.needs.map((n) => n.what).join("; ");
    const customer = watchedAs(x.entity, b.watch);
    if ((!inRegion.test(text) && !(customer && b.watch_any_region)) || (must && !must.test(`${needs} ${text}`)) || (exclude && exclude.test(`${x.entity} ${text}`))) continue;
    const area = priority ? text.match(priority)?.[0] ?? null : null, region = text.match(placeRe(b.regions))?.[0] ?? text.match(inRegion)?.[0] ?? null;
    const days = Math.max(0, (now.getTime() - date) / DAY), crore = crores(text);
    let s = b.score.stage[c.stage] + (strong.test(needs) ? b.score.strong.points : b.score.strong.otherwise) + (area ? b.score.priority_area : b.score.region)
      + (tier(b.score.recency, days, (v, k) => v <= k) ?? 0) + (crore ? tier(b.score.size_crore, crore, (v, k) => v >= k) ?? b.score.no_amount : b.score.no_amount);
    for (const [re, p] of bonus) if (re.test(needs)) s += p;
    if (customer) s += b.score.watched;
    const lead = { score: Math.min(100, Math.round(s)), entity: x.entity, title: x.title, url: x.url, date: x.date.slice(0, 10), stage: c.stage, industry: c.entityIndustry, sells: c.entitySells,
      happened: c.happened, stageQuote: c.stageQuote, needs, crore, area, region, also: [] as string[], customer };
    // one company once: its first distinctive word ("Intuitive" and "Intuitive Surgical" are one)
    const key = companyWord(x.entity), prev = byCo.get(key);
    if (!prev) byCo.set(key, lead);
    else if (lead.score > prev.score) byCo.set(key, { ...lead, also: [prev.url, ...prev.also] });
    else if (prev.url !== lead.url) prev.also.push(lead.url);
  }
  return [...byCo.values()].sort((a, b2) => b2.score - a.score || b2.date.localeCompare(a.date));
}
/** a company's first distinctive word as a key (pure; exported for tests) */
export const companyWord = (name: string) => entityKey(name.split(/\s+/).find((w) => w.length >= 3 && !/^(the|m\/s|shri|sri|india|indian)$/i.test(w)) ?? name);

export interface BriefDeps { news?: (q: string) => Promise<NewsItem[]>; events?: EventCheckDeps; people?: SignalContactDeps; usage?: UsageStore; emails?: boolean }

export async function runBrief(pack: Pack, b: Brief, opts: { now?: Date; searches?: number; emails?: boolean } = {}, deps: BriefDeps = {}): Promise<BriefResult> {
  const now = opts.now ?? new Date(), db = getDb(), usage = deps.usage ?? neonUsage();
  const since = new Date(now.getTime() - b.days * DAY), inRegion = placeRe([...b.regions, ...b.priority_areas, ...b.places]);
  // 1. stored, fact-checked signals in the window that name the regions
  const rows = await db.select({ e: marketEvents, c: eventChecks }).from(marketEvents).innerJoin(eventChecks, eq(eventChecks.url, marketEvents.url))
    .where(and(eq(eventChecks.verdict, "ok"), gte(eventChecks.version, EVENT_CHECK_FALLBACK_VERSION), gte(marketEvents.eventDate, since)));
  const cands: Candidate[] = [], seen = new Set<string>();
  for (const { e, c } of rows) {
    if (seen.has(e.url)) continue;
    const check = { verdict: c.verdict, happened: c.happened ?? "", quote: c.quote, entitySells: c.entitySells ?? "", entityIndustry: c.entityIndustry ?? "other", where: c.where, stage: c.stage, stageQuote: c.stageQuote,
      needs: (c.needs as EventNeed[]) ?? [], reason: "", source: "article", gov: (c as { gov?: EventCheck["gov"] }).gov ?? null } as EventCheck;
    if (!inRegion.test(`${e.quote} ${check.happened} ${check.stageQuote ?? ""}`)) continue;
    seen.add(e.url);
    cands.push({ entity: e.entityName, title: e.quote, url: e.url, date: new Date(e.eventDate ?? e.lastSeenAt).toISOString(), check });
  }
  const stored = cands.length;
  // 2. narrow searches, each headline in the regions fact-checked
  const key = process.env.SERPER_API_KEY, cap = Number(process.env.BRIEF_SEARCHES_PER_DAY ?? 40);
  const news = deps.news ?? (key ? serperNews({ apiKey: key, country: "in", timeRange: b.days > 31 ? "y" : "m" }) : null);
  const items = new Map<string, NewsItem>();
  let searches = 0;
  // watched customers first ("<name>" new plant OR expansion), then the topic x area rounds, inside one budget
  const watchQs = b.watch.map((w) => `"${w}" new plant OR expansion OR new facility`);
  const budget = opts.searches ?? b.searches;
  if (news) for (const q of [...watchQs, ...briefQueries(b, Math.max(0, budget - watchQs.length))].slice(0, budget)) {
    if ((await usage.spentToday("serper_brief")) >= cap) break;
    await usage.addSpend("serper_brief", 1, cap);
    searches++;
    for (const i of await news(q).catch(() => [] as NewsItem[])) if (!items.has(i.url)) items.set(i.url, i);
  }
  const toCheck: (EventToCheck & { item: NewsItem })[] = [];
  for (const i of items.values()) {
    const entity = companyFromHeadline(i.title, HEADLINE_VERBS);
    if (seen.has(i.url) || (!inRegion.test(i.title) && !(entity && b.watch_any_region && watchedAs(entity, b.watch))) || (i.postedAt && i.postedAt.getTime() < since.getTime())) continue;
    if (entity) toCheck.push({ url: i.url, quote: i.title, entityName: entity, item: i });
  }
  const { checks } = toCheck.length ? await eventChecksFor(toCheck.map(({ item: _i, ...e }) => e), pack, { now, write: true, ...(deps.events ? { deps: deps.events } : {}) }) : { checks: new Map<string, EventCheck>() };
  // every checked headline is kept as a signal (opportunity `brief_search`): the next brief and the daily run reuse it
  for (const t of toCheck) {
    const check = checks.get(t.url), at = t.item.postedAt && t.item.postedAt <= now ? t.item.postedAt : now;
    if (check?.verdict === "ok") await db.insert(marketEvents).values({ opportunity: BRIEF_OPP, key: t.url, entityName: t.entityName, entityKey: companyKey(t.entityName), owner: null,
      quote: `${t.item.title}${t.item.outlet ? ` (${t.item.outlet})` : ""}`.slice(0, 500), url: t.url, eventDate: at, facts: { region: "India", source: "brief" }, firstSeenAt: now, lastSeenAt: now })
      .onConflictDoUpdate({ target: [marketEvents.opportunity, marketEvents.key], set: { lastSeenAt: now } }).catch(() => undefined);
    if (check) cands.push({ entity: t.entityName, title: `${t.item.title}${t.item.outlet ? ` (${t.item.outlet})` : ""}`, url: t.url, date: (t.item.postedAt && t.item.postedAt <= now ? t.item.postedAt : now).toISOString(), check });
  }
  // 3. score, then people at the strongest and sure emails at the top
  const scored = scoreBrief(cands, b, now);
  const want = new Map<string, PeopleWant>();
  for (const l of scored.slice(0, b.contacts_for)) want.set(entityKey(l.entity), { name: l.entity, full: fullEntityName(l.entity, [l.happened, l.stageQuote, l.title]), topic: l.needs.split("; ")[0] ?? null,
    words: topicWords(l.needs, l.sells), owner: { company: l.entity, happened: l.happened || l.title, need: l.needs.split("; ")[0] ?? null, sells: l.sells || null, text: l.stageQuote ?? "" } });
  const { found } = want.size ? await peopleAt(want, pack, { now, deps: deps.people, usageKey: "exa_signal_contacts", perRun: b.contacts_for, owners: true }).catch(() => ({ found: new Map<string, SignalPerson[]>() })) : { found: new Map<string, SignalPerson[]>() };
  const leads: BriefLead[] = [];
  for (const [i, l] of scored.entries()) {
    const ps = (found.get(entityKey(l.entity)) ?? []).slice(0, 4);
    if (i < b.emails_for && opts.emails !== false && deps.emails !== false && ps.length) {
      const site = await signalDomain(l.entity, want.get(entityKey(l.entity))?.full ?? l.entity).catch(() => null);
      if (site) for (const p of ps.slice(0, 2)) {
        const r = await findSureEmail({ name: p.name, domain: site, linkedin: p.linkedin }).catch(() => null);
        if (r?.email && isSureEmail(r.email)) p.email = { address: r.email.address, status: r.email.status as "verified" | "observed", note: r.source };
        p.domain = site;
      }
    }
    leads.push({ ...l, people: ps });
  }
  return { brief: b, leads, counts: { stored, searches, headlines: items.size, checked: toCheck.length, candidates: cands.length, kept: leads.length } };
}

const STAGE_WORD: Record<Stage, string> = { early: "Announced / planned", committed: "Approved / under construction", buying: "Buying now (tender, RFQ, hiring)" };
const person = (p: SignalPerson) => [p.name, p.role, p.email ? `${p.email.address} (${p.email.status})` : null, p.linkedin].filter(Boolean).join(", ");

/** The sheet's rows (pure; exported for tests): one per lead, ranked, every value plain text. */
export function briefRows(r: BriefResult): string[][] {
  const head = ["Rank", "Fit score", "Company", "Your customer?", "Area / region", "What they're setting up", "Stage", "Evidence", "Date", "Link", "Why it fits", "Who to contact", "More sources"];
  return [head, ...r.leads.map((l, i) => [String(i + 1), String(l.score), l.entity, l.customer ? "Yes" : "", [l.area, l.region].filter(Boolean).join(", ") || "-", l.happened || l.title, STAGE_WORD[l.stage],
    l.title, l.date, l.url, l.needs ? `They will need: ${l.needs}` : "", l.people.length ? l.people.map(person).join("; ") : "Not found yet", l.also.join(" ")])];
}

/** The sample as a page (pure; exported for tests). */
export function renderBrief(r: BriefResult): string {
  const b = r.brief, top = r.leads.slice(0, b.top), rest = r.leads.slice(b.top);
  const out = [`# Sample leads: ${b.client}`, "", ...(b.sells ? [`What they do: ${b.sells}`] : []), `Regions: ${b.regions.join(", ")}${b.priority_areas.length ? ` · priority: ${b.priority_areas.join(", ")}` : ""} · last ${b.days} days`,
    `Found from ${r.counts.stored} stored signals and ${r.counts.headlines} headlines from ${r.counts.searches} searches (${r.counts.checked} fact-checked); ${r.counts.kept} kept.`, "", "## Top leads for the demo", ""];
  top.forEach((l, i) => {
    out.push(`### ${i + 1}. ${l.entity}${l.area || l.region ? `, ${l.area ?? l.region}` : ""} · fit ${l.score}${l.customer ? " · their customer" : ""}`, `- Setting up: ${l.happened || l.title}`, `- Stage: ${STAGE_WORD[l.stage]}${l.stageQuote ? ` ("${l.stageQuote}")` : ""}`,
      `- Evidence: ${l.title}, ${l.date}: ${l.url}`, ...(l.needs ? [`- They will need: ${l.needs}`] : []),
      `- Who to contact: ${l.people.length ? l.people.map(person).join("; ") : "not found yet"}`, "");
  });
  if (rest.length) {
    out.push("## Everything else, ranked", "", "| # | Fit | Company | Area | Stage | Evidence |", "|---|---|---|---|---|---|");
    rest.forEach((l, i) => out.push(`| ${b.top + i + 1} | ${l.score} | ${l.entity} | ${l.area ?? l.region ?? "-"} | ${STAGE_WORD[l.stage]} | [${l.title.replace(/\|/g, "/").slice(0, 90)}](${l.url}) (${l.date}) |`));
    out.push("");
  }
  if (b.not_covered.length) out.push("## Asked for, not covered by a free source", "", ...b.not_covered.map((x) => `- ${x}`), "");
  out.push("Check every lead before you show it.");
  return out.join("\n");
}
