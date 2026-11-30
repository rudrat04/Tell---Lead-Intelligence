import type { Pack, OpportunityDef, Roster } from "@tell/config";
import { getDb, accounts, rosterMembers, marketEvents, eventChecks, and, eq, gte, inArray } from "@tell/db";
import { serperNews, companyFromHeadline, readSite, type NewsItem } from "@tell/watchers";
import { stageRank, EVENT_CHECK_FALLBACK_VERSION, type EventCheck, type EventNeed, type Stage } from "@tell/extract";
import { entityKey, fullEntityName, topicWords, type SignalPerson } from "@tell/intel";
import { registrableDomain } from "@tell/people";
import { eventChecksFor, gateEvent, type EventToCheck, type EventCheckDeps } from "./event-checks.js";
import { peopleAt, signalDomain, type PeopleWant, type SignalContactDeps } from "./signal-contacts.js";
import { findSureEmail, isSureEmail } from "./email-apis.js";
import { HEADLINE_VERBS } from "./feeds.js";
import { neonUsage, type UsageStore } from "./usage.js";
import { capOf } from "@tell/config";

/**
 * A free proof of concept for one prospect (`pnpm poc <their-domain>`, local only): 2-3 real leads from THEIR buyers'
 * signals, each with the source, the stage, what the buyer will need from a company like theirs and who to call, plus
 * one anonymised signal for the first email (the Playbook: email with one signal, show the names in the meeting).
 *   1. which of your rosters the prospect belongs to: --roster, else its roster membership, else its own homepage
 *      matched against each roster's `must` words;
 *   2. the signals already fact-checked in the last --days whose needs that roster serves (the same gate as the leads);
 *   3. a few narrow news searches for the prospect's place (--place) and trade (POC_SEARCHES_PER_DAY, usage
 *      "serper_poc"), each headline fact-checked like any event (checks are cached facts, written as usual);
 *   4. the strongest per buyer (stage, freshness, the place named), people at each buyer (the signal-side search, its
 *      cache and caps) and, unless --no-emails, a sure email for the first one or two (Tell's waterfall).
 * Nothing is delivered and no lead is recorded.
 */

const DAY = 86_400_000;
export interface PocLead {
  entity: string; quote: string; url: string; date: Date; stage: Stage; stageQuote: string | null; happened: string; entitySells: string; where: string | null;
  need: EventNeed; source: "stored" | "search"; people: SignalPerson[];
}
export interface PocSample { domain: string; prospect: string; description: string | null; rosterId: string; roster: string; opportunity: string; angle: string; follow: string;
  place: string | null; leads: PocLead[]; opener: string | null; counts: { stored: number; searched: number; checked: number; passed: number } }

type GeneralOp = Exclude<OpportunityDef, { kind: "usaspending_expiring" }>;
const generalOp = (pack: Pack, rosterId: string): [string, GeneralOp] | null => {
  const e = Object.entries(pack.opportunities.opportunities).find(([, o]) => o.roster === rosterId && o.kind !== "usaspending_expiring");
  return e ? [e[0], e[1] as GeneralOp] : null;
};

/** Which roster a site's text fits best (pure; exported for tests): the most `must` alternatives found in it, among
 *  rosters that have a news / signals opportunity; null when none matches. */
export function rosterForText(pack: Pack, text: string): string | null {
  let best: [string, number] | null = null;
  for (const [id, r] of Object.entries(pack.opportunities.rosters)) {
    if (r.kind === "usaspending_awardees" || !("must" in r) || !r.must || !generalOp(pack, id)) continue;
    const alts = r.must.replace(/^\(\?[a-z]+\)/, "").split("|");
    const hits = alts.filter((a) => { try { return new RegExp(a, "i").test(text); } catch { return false; } }).length;
    if (hits && (!best || hits > best[1])) best = [id, hits];
  }
  return best?.[0] ?? null;
}

/** The narrow searches for a place and a trade (pure; exported for tests): the buying moments that come before an
 *  order of what the roster sells, in that place. */
export function pocQueries(place: string, keywords: string[], max: number): string[] {
  const kw = keywords[0];
  return [`new plant ${place}`, `land allotted plant ${place}`, `factory expansion ${place} crore`, ...(kw ? [`${kw} tender ${place}`] : []),
    `foundation stone factory ${place}`, `warehouse lease ${place} sq ft`].slice(0, max);
}

const STAGE_PHRASE: Record<Stage, string> = { early: "is planning a new site", committed: "has its approvals and is building", buying: "has an open tender or RFQ" };

/** One signal said without naming anyone (pure; exported for tests): what kind of company, where, the stage, and what it
 *  will need. The company's name and its first distinctive word are kept out. */
export function anonymisedOpener(l: PocLead): string {
  // the full name, then its first distinctive word ("Contoso" of "Contoso Steel"): "steel" stays, it says what they do
  const first = l.entity.split(/\s+/).find((w) => w.length >= 3 && !/^(the|m\/s|shri|sri)$/i.test(w));
  const words = [l.entity, ...(first ? [first] : [])];
  const strip = (s: string) => words.reduce((t, w) => t.replace(new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi"), "").replace(/\s{2,}/g, " "), s).trim();
  // the fact-check's own notes in brackets go ("steel products (the text does not say ...)")
  const kind = strip(l.entitySells.replace(/\s*\([^)]*\)/g, "").split(/[;,]/)[0]!.trim().toLowerCase()) || "manufacturing";
  return `found a ${kind} company${l.where ? ` in ${l.where}` : ""} that ${STAGE_PHRASE[l.stage]}. they'll need ${strip(l.need.what)}. want to see who it is?`;
}

const JOB_POST = /\bis hiring\b|\bhiring (a|an)\b|job (post|opening)|walk-?in/i;

/** The leads to show (pure; exported for tests): the strongest event per buyer (stage first, a job post a stage lower,
 *  then the place named, then newest), at most `max`. */
export function pickLeads<T extends { entity: string; stage: Stage; date: Date; quote: string; happened: string }>(cands: T[], place: string | null, max: number): T[] {
  const here = (c: T) => (place && new RegExp(`\\b${place.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(`${c.quote} ${c.happened}`) ? 1 : 0);
  // a job post is ranked a stage lower: a tender or a plant in the news persuades better in a sample
  const rank = (c: T) => stageRank(c.stage) - (JOB_POST.test(c.quote) ? 1 : 0);
  const sorted = [...cands].sort((a, b) => rank(b) - rank(a) || here(b) - here(a) || b.date.getTime() - a.date.getTime());
  const seen = new Set<string>(), out: T[] = [];
  for (const c of sorted) { const k = entityKey(c.entity); if (k.length < 3 || seen.has(k)) continue; seen.add(k); out.push(c); if (out.length >= max) break; }
  return out;
}

export interface PocOptions { roster?: string; place?: string; days?: number; searches?: number; leads?: number; emails?: boolean; now?: Date }
export interface PocDeps { news?: (q: string) => Promise<NewsItem[]>; events?: EventCheckDeps; people?: SignalContactDeps; site?: (domain: string) => Promise<string>; usage?: UsageStore; emails?: boolean }

export async function buildPoc(pack: Pack, site: string, opts: PocOptions = {}, deps: PocDeps = {}): Promise<PocSample | { error: string }> {
  const now = opts.now ?? new Date(), db = getDb(), usage = deps.usage ?? neonUsage();
  const domain = registrableDomain(/^https?:/i.test(site) ? site : `https://${site}`);
  if (!domain) return { error: `not a website: ${site}` };
  const [acct] = await db.select().from(accounts).where(eq(accounts.domain, domain)).limit(1);
  // 1. the prospect's roster
  let rosterId = opts.roster ?? null;
  if (rosterId && !pack.opportunities.rosters[rosterId]) return { error: `no roster "${rosterId}" in the pack` };
  if (!rosterId && acct) {
    const ms = await db.select({ roster: rosterMembers.roster }).from(rosterMembers).where(eq(rosterMembers.accountId, acct.id));
    rosterId = ms.map((m) => m.roster).find((r) => pack.opportunities.rosters[r] && generalOp(pack, r)) ?? null;
  }
  let siteText = "";
  if (!rosterId) {
    siteText = await (deps.site ?? (async (d: string) => (await readSite(d, [], { pages: 2 })).pages.map((p) => p.text).join("\n")))(domain).catch(() => "");
    rosterId = rosterForText(pack, `${acct?.description ?? ""} ${siteText}`);
  }
  if (!rosterId) return { error: "can't tell which roster this company belongs to: pass --roster <id> (pnpm pack:map lists them)" };
  const roster = pack.opportunities.rosters[rosterId]! as Exclude<Roster, { kind: "usaspending_awardees" }>;
  const found = generalOp(pack, rosterId);
  if (!found) return { error: `roster "${rosterId}" has no news / signals opportunity` };
  const [oppId, op] = found;
  const region = pack.meta.regions[0] ?? "India", place = opts.place ?? null, excluded = pack.opportunities.exclude_entity_industries.filter((i) => !op.allow_entity_industries?.includes(i));
  const gate = (c: EventCheck | undefined, eventRegion: string | null) => gateEvent(c, op, roster, region, pack.opportunities.min_stage, eventRegion, rosterId!, excluded, now);

  // 2. stored, fact-checked signals this roster's trade serves
  const since = new Date(now.getTime() - (opts.days ?? 45) * DAY);
  const stored = await db.select({ e: marketEvents, c: eventChecks }).from(marketEvents).innerJoin(eventChecks, eq(eventChecks.url, marketEvents.url))
    .where(and(inArray(eventChecks.verdict, ["ok", "none"]), gte(eventChecks.version, EVENT_CHECK_FALLBACK_VERSION), gte(marketEvents.eventDate, since)));
  const own = op.events_from ?? oppId;
  const cands: Omit<PocLead, "people">[] = [];
  const seenUrl = new Set<string>();
  for (const { e, c } of stored) {
    if (seenUrl.has(e.url)) continue;
    // a check that found no stated purchase counts only as this opportunity's own event with an implied need
    if (c.verdict === "none" && (!op.implies || e.opportunity !== own)) continue;
    seenUrl.add(e.url);
    const check = { verdict: c.verdict, happened: c.happened ?? "", quote: c.quote, entitySells: c.entitySells ?? "", entityIndustry: c.entityIndustry ?? "other", where: c.where, stage: c.stage, stageQuote: c.stageQuote, needs: (c.needs as EventNeed[]) ?? [], reason: "", source: "article", gov: (c as { gov?: EventCheck["gov"] }).gov ?? null } as EventCheck;
    const g = gate(check, ((e.facts ?? {}) as { region?: string | null }).region ?? null);
    if (g.ok) cands.push({ entity: e.entityName, quote: e.quote, url: e.url, date: e.eventDate ? new Date(e.eventDate) : e.lastSeenAt ? new Date(e.lastSeenAt) : now, stage: g.stage, stageQuote: check.stageQuote, happened: check.happened, entitySells: check.entitySells, where: check.where, need: g.need, source: "stored" });
  }
  const storedPassed = cands.length;

  // 3. narrow searches for the place and the trade, each headline fact-checked
  const capDay = capOf("POC_SEARCHES_PER_DAY"), want = Math.max(0, opts.searches ?? 4);
  const key = process.env.SERPER_API_KEY, news = deps.news ?? (key ? serperNews({ apiKey: key, country: region === "India" ? "in" : "us", timeRange: "m" }) : null);
  const items: NewsItem[] = [];
  let searched = 0;
  if (news && want) for (const q of pocQueries(place ?? region, op.keywords, want)) {
    if ((await usage.spentToday("serper_poc")) >= capDay) break;
    await usage.addSpend("serper_poc", 1, capDay);
    searched++;
    items.push(...(await news(q).catch(() => [] as NewsItem[])));
  }
  const toCheck: EventToCheck[] = [];
  const meta = new Map<string, { entity: string; quote: string; date: Date }>();
  for (const i of items) {
    if (seenUrl.has(i.url) || now.getTime() - (i.postedAt?.getTime() ?? now.getTime()) > (opts.days ?? 45) * DAY) continue;
    const entity = companyFromHeadline(i.title, HEADLINE_VERBS);
    if (!entity) continue;
    seenUrl.add(i.url);
    toCheck.push({ url: i.url, quote: i.title, entityName: entity });
    meta.set(i.url, { entity, quote: `${i.title}${i.outlet ? ` (${i.outlet})` : ""}`, date: i.postedAt && i.postedAt <= now ? i.postedAt : now });
  }
  const { checks } = toCheck.length ? await eventChecksFor(toCheck, pack, { now, write: true, ...(deps.events ? { deps: deps.events } : {}) }) : { checks: new Map<string, EventCheck>() };
  for (const [url, m] of meta) {
    const check = checks.get(url), g = gate(check, region);
    if (g.ok) cands.push({ entity: m.entity, quote: m.quote, url, date: m.date, stage: g.stage, stageQuote: check!.stageQuote, happened: check!.happened, entitySells: check!.entitySells, where: check!.where, need: g.need, source: "search" });
  }

  // 4. the strongest per buyer, people at each, a sure email for the first one or two
  const picked = pickLeads(cands, place, opts.leads ?? 3);
  const wantPeople = new Map<string, PeopleWant>();
  for (const l of picked) wantPeople.set(entityKey(l.entity), { name: l.entity, full: fullEntityName(l.entity, [l.happened, l.stageQuote, l.quote]), topic: l.need.what, words: topicWords(l.need.what, l.entitySells),
    owner: { company: l.entity, happened: l.happened || l.quote, need: l.need.what, sells: l.entitySells || null, text: l.stageQuote ?? "" } });
  const { found: people } = await peopleAt(wantPeople, pack, { now, deps: deps.people, usageKey: "exa_signal_contacts", perRun: capOf("POC_PEOPLE_PER_RUN"), owners: true }).catch(() => ({ found: new Map<string, SignalPerson[]>() }));
  const leads: PocLead[] = [];
  for (const l of picked) {
    const ps = (people.get(entityKey(l.entity)) ?? []).slice(0, 3);
    if (opts.emails !== false && deps.emails !== false && ps.length) {
      const site2 = await signalDomain(l.entity, wantPeople.get(entityKey(l.entity))!.full).catch(() => null);
      if (site2) for (const p of ps.slice(0, 2)) {
        const r = await findSureEmail({ name: p.name, domain: site2, linkedin: p.linkedin }).catch(() => null);
        if (r?.email && isSureEmail(r.email)) p.email = { address: r.email.address, status: r.email.status as "verified" | "observed", note: r.source };
        p.domain = site2;
      }
    }
    leads.push({ ...l, people: ps });
  }
  return { domain, prospect: acct?.name ?? domain, description: acct?.description ?? null, rosterId, roster: roster.label, opportunity: oppId, angle: op.angle, follow: op.follow, place,
    leads, opener: leads[0] ? anonymisedOpener(leads[0]) : null, counts: { stored: storedPassed, searched, checked: toCheck.length, passed: cands.length } };
}

const fmt = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

/** The sample as a page (pure; exported for tests): for you, not for sending as it is. */
export function renderPoc(s: PocSample): string {
  const out = [`# Sample leads for ${s.prospect} (${s.domain})`, "", `Their trade: ${s.roster}${s.place ? ` · place: ${s.place}` : ""}`, ...(s.description ? [`What they do: ${s.description}`] : []), "",
    `Why they'd pay: ${s.angle}`, ...(s.follow ? [`In the meeting: ${s.follow}`] : []), ""];
  if (s.opener) out.push("## First email: one signal, no names", "", `> ${s.opener}`, "");
  if (!s.leads.length) out.push("No signal for their trade passed the checks in this window. Try --days 90, another --place, or --searches 6.");
  s.leads.forEach((l, i) => {
    out.push(`## ${i + 1}. ${l.entity}`, "", `- Signal: ${l.quote} (${fmt(l.date)})`, `- Source: ${l.url}`, `- Stage: ${l.stage}${l.stageQuote ? ` ("${l.stageQuote}")` : ""}`,
      ...(l.happened ? [`- What happened: ${l.happened}`] : []), `- They will need: ${l.need.what} (${l.need.supplier})`, ...(l.need.quote ? [`- Proof: "${l.need.quote}"`] : []));
    if (l.people.length) {
      out.push("- Who to call:");
      for (const p of l.people) out.push(`  - ${p.name}, ${p.role}${p.linkedin ? ` · ${p.linkedin}` : ""}${p.email ? ` · ${p.email.address} (${p.email.status})` : ""}`);
    } else out.push("- Who to call: nobody found yet (the company's own site or LinkedIn by hand)");
    out.push("");
  });
  out.push("---", `Found from ${s.counts.stored} stored signals for this trade and ${s.counts.checked} new headlines from ${s.counts.searched} searches (${s.counts.passed} passed). Check every lead before you show it.`);
  return out.join("\n");
}
