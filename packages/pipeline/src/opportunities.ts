import { createHash } from "node:crypto";
import { SET_ASIDE_CODES, toRegex, inScope, type Pack, type Roster, type OpportunityDef, type SetAsideFamily } from "@tell/config";
import { searchJSearch, jsearchProvider, type JSearchJob, type JSearchQuery } from "@tell/watchers";
import { monthUsed, countRequest } from "./discover-jsearch.js";
import { looksLikeStaffing } from "@tell/intel";
import { searchFedAwards, companyKey, samWebsitesByUei, SAM_UEIS_PER_REQUEST, exaCompanySearch, serperNews, companyFromHeadline, googlePlaces, serperPlaces, type FedAward, type CompanyHit, type NewsItem, type PlaceHit } from "@tell/watchers";
import { registrableDomain, domainLists } from "@tell/people";
import { regionName } from "./niche.js";
import { profileLine } from "./company-facts.js";
import { neonUsage, type UsageStore } from "./usage.js";
import {
  rosterFromAwards, isJointVenture, sameEntity, affiliates, expiringEvents, eventQuote, matchEvent, matchGeneral, matchValue, scoreBeneficiary, heldBack, hasNewTopEvent, deliveredEvents, timingFor, generalFacts, TOP_EVENTS,
  type MemberFacts, type OppEvent, type BeneficiaryScore, type GeneralEvent, type ScoredMatch,
} from "@tell/intel";
import type { Contact } from "@tell/people";
import { getDb, accounts, companySeeds, deliveries, marketEvents, rosterMembers, opportunityMatches, usageDaily, and, eq, inArray, sql } from "@tell/db";
import { persistNicheRecords, type NicheRecord, type NicheResult } from "./niche.js";
import { contactsFor } from "./contacts.js";
import { attachEmails } from "./emails.js";
import { upgradeEmails, keepSureEmails, isSureEmail } from "./email-apis.js";
import { attachSignalContacts, attachCustomerContacts, type SignalContactDeps, type Customer } from "./signal-contacts.js";
import type { SignalPerson } from "@tell/intel";
import { decisionPower } from "./reach.js";
import { domainContacts } from "./waterfall.js";
import { serperPeople, companyReach, reachText, type CompanyReach } from "./company-reach.js";
import { readSite, type SitePage } from "@tell/watchers";
import { HaikuClient, checkFit, STAGE_STRENGTH, stageRank, needFor, EVENT_CHECK_FALLBACK_VERSION, type FitVerdict, type LlmClient, type EventNeed, type Stage } from "@tell/extract";
import { eventChecksFor, gateEvent, type EventCheckDeps, type EventToCheck, type GateResult } from "./event-checks.js";
import { fillOrder, signalReport } from "./signal-report.js";
import type { EventCheck, SignalOwners, LeadExplain, GovFacts, Precedent } from "@tell/extract";
import { precedentsFor, precedentsForEvent, type PrecedentDeps } from "./precedents.js";
import { watchTenders, tendersToWatch, runAwardWatch, type AwardWatchDeps } from "./award-watch.js";
import { withCodeFeeds } from "./feeds.js";
import { crores, tooBigToBid } from "./size-fit.js";
import { explainLead } from "@tell/extract";
import { eventChecks, gte } from "@tell/db";
import { tradeId, isTrade, tradesFrom, upsertTrades, activeTrades, withTrades, supplierBlocked } from "./trades.js";
import { fitChecks } from "@tell/db";

/**
 * Opportunity-led leads (pack opportunities.yaml, `pnpm opps`): find the event first, then the companies that can
 * benefit from it. Event kinds: usaspending_expiring (a federal contract ending = a recompete for other contractors),
 * news (headlines: a plant, land, mass hiring, layoffs, a new leader, a new hospital; the company in the headline is
 * never resolved), signals (what the sources already collect: funding, approvals, permits, importers). Roster kinds:
 * usaspending_awardees, company_search (Exa company search: machinery makers, crane makers, customs brokers ...),
 * import (your list).
 *   1. roster   past winners per NAICS code (and set-aside family) from USASpending, refreshed every refresh_days;
 *               names resolve to websites through the niche resolvers (free ways first, Exa inside its budget)
 *   2. events   contracts ending in the window, the incumbent stored by name only
 *   3. match    in code (intel/opportunity.ts): NAICS, set-aside gate, agency, size; the incumbent never matches
 *   4. rank     per beneficiary over all its events: opportunity + fit + timing + buyer
 *   5. people   the opportunity's buyers (Head of BD / Capture first) at the top of the pool
 * Prints counts only (CI logs are public).
 */

const DAY = 86_400_000;
/** an event is live while it was seen in the last few refreshes (a contract whose end date moved is re-read by then),
 *  never longer than window_days */
export const liveSince = (op: Pick<OpportunityDef, "refresh_days">, windowDays: number, now: Date) => new Date(now.getTime() - Math.min(windowDays, 3 * op.refresh_days) * DAY);
const families = (xs: SetAsideFamily[]): (SetAsideFamily | null)[] => [null, ...xs];
type FedRoster = Extract<Roster, { kind: "usaspending_awardees" }>;
type FedOpp = Extract<OpportunityDef, { kind: "usaspending_expiring" }>;
type GenOpp = Exclude<OpportunityDef, FedOpp>;
/** the opportunity whose stored events this one reads (events_from shares another's news / signals) */
export const eventsOpp = (id: string, op: OpportunityDef) => (op.kind !== "usaspending_expiring" && op.events_from) || id;
/** is a stored event still live for this opportunity (pure) */
export function isLive(op: OpportunityDef, row: { lastSeenAt: Date; eventDate: Date | null }, windowDays: number, now: Date): boolean {
  if (!row.eventDate) return false;
  if (op.kind === "usaspending_expiring") return new Date(row.lastSeenAt) >= liveSince(op, windowDays, now) && new Date(row.eventDate) > now;
  return now.getTime() - new Date(row.eventDate).getTime() <= op.max_age_days * DAY;
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** Which of these queries are due (not run in the last `days`), using company_seeds as the log (`source`, id = hash). */
async function dueQueries(source: string, qs: string[], days: number, now: Date): Promise<string[]> {
  if (!qs.length) return [];
  const db = getDb();
  const seen = new Map((await db.select({ id: companySeeds.sourceId, at: companySeeds.siteCheckedAt }).from(companySeeds)
    .where(and(eq(companySeeds.source, source), inArray(companySeeds.sourceId, qs.map(hash))))).map((r) => [r.id, r.at]));
  return qs.filter((q) => { const at = seen.get(hash(q)); return !at || now.getTime() - new Date(at).getTime() >= days * DAY; });
}
async function markQuery(source: string, q: string, now: Date) {
  await getDb().insert(companySeeds).values({ source, sourceId: hash(q), fitPass: true, reason: "query", siteCheckedAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: [companySeeds.source, companySeeds.sourceId], set: { siteCheckedAt: now, updatedAt: now } });
}

export interface OppRunStats {
  rosters: Record<string, { refreshed: boolean; awards: number; members: number; looked: number; resolved: number; pending: number; sam?: { requests: number; checked: number; withSite: number } }>;
  events: Record<string, { fetched: number; stored: number; errors: number; skipped?: boolean }>;
  /** how rosters were ordered for filling: by their signals, or pack order when the report failed */
  fillOrder?: "signals" | "pack";
  matches: number; beneficiaries: number; held: number; pool: number; noContact: number; leads: number;
  proven?: number; unproven?: number; fitChecks?: number;
  /** the trades verified needs named this run, and how many are active (searched and matched) */
  trades?: { named: number; active: number; checks: number };
  /** the award watch: open tenders watched, searched this run, awards found, given up */
  awards?: { watching: number; checked: number; found: number; expired: number; bidders: number };
  /** event fact-checks made this run, and news / signal events dropped by the check, by reason */
  eventChecks?: number; eventDropped?: Partial<Record<Exclude<GateResult, { ok: true }>["why"], number>>;
}

export interface OppLead {
  account: { id: string; domain: string; name: string | null; description: string | null; region: string | null; sizeBand: string | null; segment: string | null };
  opportunity: { id: string; kind: OpportunityDef["kind"]; label: string; angle: string; follow: string; buyers: string[] };
  score: BeneficiaryScore;
  /** endDate: the contract's end date (federal), else the event's date */
  events: { id: string; quote: string; url: string; amount: number; endDate: Date; agency: string; naics: string; setAside: string | null; strength?: number; entityName: string; fit: number; reasons: string[]; firstSeenAt: Date;
    /** news / signal events, after the fact-check: the need this company can serve, the stage, what happened */
    need?: EventNeed; stage?: Stage; happened?: string; stageQuote?: string | null; entitySells?: string;
    /** the fact-check's sentence from the article, word for word (it often names the company in full: "Contoso Vidyut Vyapar Nigam (CVVN)") */
    factQuote?: string | null;
    /** where the event was found (the news search's country, the signalling company's region) */
    region?: string | null;
    /** a public body's notice facts (phase, tender card, officer, winner), from the fact-check */
    gov?: GovFacts | null;
    /** the event's own text when it has one (an imported tender row): the fact-check reads it, no page is fetched */
    text?: string | null }[];
  /** public tenders: who won this kind of work before (pipeline/precedents.ts), the event's own report left out */
  precedents?: Precedent[];
  /** public tenders sold through the winner: the winner or companies that won similar tenders, with their people */
  customers?: Customer[];
  /** "winner" = signalContacts / signalEntity are the tender's winner, not the public body behind the signal */
  signalSide?: "winner";
  evidence: MemberFacts["evidence"];
  facts: MemberFacts;
  contact: Contact | null;
  /** the fit proven from their own site (news / signal leads): what the event needs, and the sentence that shows they offer it */
  proof?: { need: string; quote: string; url: string } | null;
  /** people at the company behind the lead signal who deal with what it buys (procurement, projects, tenders): name,
   *  title and profile link only (pipeline/signal-contacts.ts) */
  signalContacts?: SignalPerson[];
  /** the signal's company by its full name (a headline acronym spelled out from the article) */
  signalEntity?: string;
  /** who owns the purchase there: department, titles, where the work is */
  signalOwner?: SignalOwners | null;
  /** the lead explained for you (why them, the play, the next step), written from its facts (extract/lead-explain.ts) */
  explain?: LeadExplain | null;
  /** the company's own inbox and phone, when nobody there is named or nobody has a sure email (pipeline/company-reach.ts) */
  companyReach?: CompanyReach | null;
}

type Fetch = typeof searchFedAwards;

// ------------------------------------------------------------------------------------------------ 1. roster

/** Refresh a roster when due: federal awardees from USASpending, company_search from Exa (queries rotate inside
 *  search_per_day), import rosters only through `pnpm opps import`. Members keep their resolution status. */
export async function refreshRoster(id: string, r: Roster, opts: { now?: Date; fetch?: Fetch; force?: boolean; pack?: Pack; search?: (q: string, n: number) => Promise<CompanyHit[]>; places?: PlacesSearch; usage?: UsageStore } = {}): Promise<{ refreshed: boolean; awards: number; members: number }> {
  if (r.kind === "usaspending_awardees") return refreshFedRoster(id, r, opts);
  if (r.kind === "company_search" && opts.pack) {
    const [a, b] = [await refreshSearchRoster(id, r, opts.pack, opts), await refreshPlacesRoster(id, r, opts.pack, opts)];
    return { refreshed: a.refreshed || b.refreshed, awards: a.awards + b.awards, members: a.members + b.members };
  }
  return { refreshed: false, awards: 0, members: 0 };
}

/** Upsert general members (search / import), keeping a member's status and account. */
async function upsertGeneral(id: string, ms: { key: string; name: string; facts: MemberFacts; priority: number }[], now: Date) {
  const db = getDb();
  for (let i = 0; i < ms.length; i += 200) {
    await db.insert(rosterMembers).values(ms.slice(i, i + 200).map((m) => ({ roster: id, key: m.key, name: m.name, facts: m.facts, priority: m.priority, refreshedAt: now })))
      .onConflictDoUpdate({ target: [rosterMembers.roster, rosterMembers.key], set: { refreshedAt: sql`excluded.refreshed_at`, facts: sql`excluded.facts` } });
  }
}

/** A country-code domain that says the company is elsewhere (woodgrove.se in an India roster): .in counts for India,
 *  .us for the US; generic ones (.com, .net, .io, .co, .ai ...) say nothing (pure; exported for tests). */
export function foreignDomain(domain: string, region: string): boolean {
  const tld = domain.split(".").pop()!.toLowerCase();
  if (tld.length !== 2 || ["io", "co", "ai", "me", "tv", "cc", "ly", "gg", "so", "to", "sh", "xyz"].includes(tld)) return false;
  return !((region === "India" && tld === "in") || (region === "United States of America" && tld === "us"));
}

/** Company search results -> members (pure; exported for tests): HQ in the roster's regions, the description says what
 *  they sell (`must`, not `exclude`), a real company domain (no directories, marketplaces, free mail). */
export function searchMembers(hits: CompanyHit[], r: Extract<Roster, { kind: "company_search" }>, q: string, lists: ReturnType<typeof domainLists>): { key: string; name: string; facts: MemberFacts; priority: number }[] {
  const must = r.must ? toRegex(r.must) : null, exclude = r.exclude ? toRegex(r.exclude) : null;
  const out = new Map<string, { key: string; name: string; facts: MemberFacts; priority: number }>();
  for (const h of hits) {
    const domain = registrableDomain(h.url), region = regionName(h.country);
    if (!domain || lists.neverCompany.has(domain) || lists.freeMail.has(domain) || /indiamart|tradeindia|justdial|alibaba|linkedin|crunchbase|zaubacorp|tracxn|yelp|thomasnet|clutch\.co/i.test(domain)) continue;
    if (!region || !r.regions.includes(region) || foreignDomain(domain, region)) continue;
    const text = `${h.name} ${h.description}`;
    if ((must && !must.test(text)) || (exclude && exclude.test(text))) continue;
    const key = companyKey(h.name);
    if (key.length < 3 || out.has(key)) continue;
    out.set(key, { key, name: h.name.trim(), priority: 1, facts: generalFacts({ description: h.description ? profileLine(h.description) : null, region, found: q, website: `https://${domain}` }) });
  }
  return [...out.values()];
}

async function refreshSearchRoster(id: string, r: Extract<Roster, { kind: "company_search" }>, pack: Pack, opts: { now?: Date; force?: boolean; search?: (q: string, n: number) => Promise<CompanyHit[]>; usage?: UsageStore }): Promise<{ refreshed: boolean; awards: number; members: number }> {
  const now = opts.now ?? new Date(), usage = opts.usage ?? neonUsage(), cap = pack.opportunities.search_per_day;
  const search = opts.search ?? (process.env.EXA_API_KEY ? (q: string, n: number) => exaCompanySearch(q, process.env.EXA_API_KEY, n) : null);
  if (!search) return { refreshed: false, awards: 0, members: 0 };
  const due = opts.force ? r.queries : await dueQueries(`roster-query:${id}`, r.queries, r.refresh_days, now);
  const lists = domainLists(pack.domains);
  let hits = 0, members = 0;
  for (const q of due) {
    if ((await usage.spentToday("exa_roster")) >= cap) break;
    await usage.addSpend("exa_roster", 1, cap);
    let found: CompanyHit[];
    try { found = await search(q, r.results_per_query); } catch { continue; }
    hits += found.length;
    const ms = searchMembers(found, r, q, lists);
    await upsertGeneral(id, ms, now);
    await markQuery(`roster-query:${id}`, q, now);
    members += ms.length;
  }
  return { refreshed: due.length > 0, awards: hits, members };
}

type SearchRoster = Extract<Roster, { kind: "company_search" }>;
export type PlacesSearch = (q: string, region: string) => Promise<PlaceHit[]>;

/** A company_search roster's Maps results -> members (pure; exported for tests): a listed website that is a company's own (no directories,
 *  marketplaces, social pages or free mail), on the roster's region's country domain or a generic one, `must` / not
 *  `exclude` on the name and the site. The place's own name, never a guess; resolution proves the site. */
export function placesMembers(hits: PlaceHit[], r: Pick<SearchRoster, "regions" | "must" | "exclude">, q: string, lists: ReturnType<typeof domainLists>): { key: string; name: string; facts: MemberFacts; priority: number }[] {
  const must = r.must ? toRegex(r.must) : null, exclude = r.exclude ? toRegex(r.exclude) : null, region = r.regions[0]!;
  const out = new Map<string, { key: string; name: string; facts: MemberFacts; priority: number }>();
  for (const h of hits) {
    const domain = h.website ? registrableDomain(/^https?:/i.test(h.website) ? h.website : `https://${h.website}`) : null;
    if (!domain || !h.name.trim() || lists.neverCompany.has(domain) || lists.freeMail.has(domain) || foreignDomain(domain, region)) continue;
    if (/indiamart|tradeindia|justdial|alibaba|linkedin|facebook|instagram|google|wixsite|blogspot|business\.site|yelp|sulekha|exportersindia/i.test(domain)) continue;
    const text = `${h.name} ${domain}`;
    if ((must && !must.test(text)) || (exclude && exclude.test(text))) continue;
    const key = companyKey(h.name);
    if (key.length < 3 || out.has(key)) continue;
    out.set(key, { key, name: h.name.trim(), priority: 1, facts: generalFacts({ description: null, region, found: q, website: `https://${domain}` }) });
  }
  return [...out.values()];
}

/** Serper places, else Google Places within its monthly cap (shared with the niche Maps lookups). */
function placesClient(pack: Pack, usage: UsageStore, now: Date): PlacesSearch | null {
  const cfg = pack.sources.niche.maps, google = process.env.GOOGLE_MAPS_API_KEY, serper = process.env.SERPER_API_KEY;
  if (!cfg.enabled || (!google && !serper)) return null;
  const month = now.toISOString().slice(0, 7);
  const used = async () => Number((await getDb().select({ n: sql<number>`coalesce(sum(${usageDaily.used}), 0)` }).from(usageDaily)
    .where(and(eq(usageDaily.service, "google_places"), sql`${usageDaily.day}::text like ${`${month}%`}`)))[0]?.n ?? 0);
  return async (q, region) => {
    const code = region === "India" ? "IN" : "US";
    // Serper first: the Google Places month (google_per_month) is the niche record lookups' (it ran out in Nov 2026)
    if (serper) return serperPlaces(serper, q, code.toLowerCase());
    if (google && (await used()) < cfg.google_per_month) { await usage.addSpend("google_places", 1, cfg.google_per_month); return googlePlaces(google, q, code); }
    return [];
  };
}

async function refreshPlacesRoster(id: string, r: SearchRoster, pack: Pack, opts: { now?: Date; force?: boolean; places?: PlacesSearch; usage?: UsageStore }): Promise<{ refreshed: boolean; awards: number; members: number }> {
  const now = opts.now ?? new Date(), usage = opts.usage ?? neonUsage(), cap = pack.opportunities.places_per_day;
  const search = opts.places ?? placesClient(pack, usage, now);
  if (!r.places?.length || !search || !cap) return { refreshed: false, awards: 0, members: 0 };
  const due = opts.force ? r.places : await dueQueries(`roster-places:${id}`, r.places, r.refresh_days, now);
  const lists = domainLists(pack.domains);
  let hits = 0, members = 0;
  for (const q of due) {
    if ((await usage.spentToday("places_roster")) >= cap) break;
    await usage.addSpend("places_roster", 1, cap);
    let found: PlaceHit[];
    try { found = await search(q, r.regions[0]!); } catch { continue; }
    hits += found.length;
    const ms = placesMembers(found, r, q, lists);
    await upsertGeneral(id, ms, now);
    await markQuery(`roster-places:${id}`, q, now);
    members += ms.length;
  }
  return { refreshed: due.length > 0, awards: hits, members };
}

const LIST_COLUMNS = {
  name: ["name", "company", "company_name", "exhibitor", "exhibitor_name", "firm", "firm_name", "organisation", "organization", "organisation_name", "organization_name", "dealer", "dealer_name", "distributor", "distributor_name", "member", "member_name", "lab", "lab_name", "laboratory_name", "broker", "broker_name", "licensee", "name_of_the_firm", "name_of_firm"],
  website: ["website", "website_url", "web", "web_site", "url", "domain", "homepage", "site", "company_website"],
  region: ["region", "country"],
  description: ["description", "products", "product", "product_category", "products_services", "profile", "category", "activity", "business", "scope", "field"],
  place: ["city", "location", "state", "address", "district"],
} as const;
const listKey = (k: string) => k.replace(/^\uFEFF/, "").toLowerCase().replace(/\([^)]*\)/g, " ").replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

/** A row from any list (expo exhibitors, dealer locators, association members, official registers) as name, website,
 *  region and description, columns found by their header names (pure; exported for tests). The city / state, when
 *  given, is added to the description. */
export function listRow(row: Record<string, string>): { name: string; website: string; region: string; description: string } {
  const r = Object.fromEntries(Object.entries(row).map(([k, v]) => [listKey(k), (v ?? "").replace(/\s+/g, " ").trim()]));
  const get = (names: readonly string[]) => names.map((n) => r[n]).find((v) => v) ?? "";
  const place = get(LIST_COLUMNS.place), desc = get(LIST_COLUMNS.description);
  return { name: get(LIST_COLUMNS.name), website: get(LIST_COLUMNS.website), region: get(LIST_COLUMNS.region), description: [desc, place && `(${place})`].filter(Boolean).join(" ") };
}

/** Your own list into a roster (`pnpm opps import <roster> <file.csv>`, local only): any list with a name and a website
 *  column (see `listRow` for the header names it understands); rows without a website are skipped. */
export async function importRoster(id: string, r: Roster, rows: Record<string, string>[], now = new Date()): Promise<{ members: number; skipped: number }> {
  let skipped = 0;
  const ms = rows.flatMap((raw) => {
    const row = listRow(raw), name = row.name, site = row.website;
    const domain = site ? registrableDomain(/^https?:/i.test(site) ? site : `https://${site}`) : null;
    const region = row.region || (r.kind !== "usaspending_awardees" ? r.regions[0] : "") || null;
    if (!name || !domain) { skipped++; return []; }
    return [{ key: companyKey(name), name, priority: 2, facts: generalFacts({ description: row.description || null, region, found: "your list", website: `https://${domain}` }) }];
  });
  await upsertGeneral(id, ms, now);
  return { members: ms.length, skipped };
}

async function refreshFedRoster(id: string, r: FedRoster, opts: { now?: Date; fetch?: Fetch; force?: boolean }): Promise<{ refreshed: boolean; awards: number; members: number }> {
  const db = getDb(), now = opts.now ?? new Date(), fetch = opts.fetch ?? searchFedAwards;
  const [last] = await db.select({ at: sql<Date | null>`max(${rosterMembers.refreshedAt})` }).from(rosterMembers).where(eq(rosterMembers.roster, id));
  const lastAt = last?.at ? new Date(last.at) : null;
  if (!opts.force && lastAt && now.getTime() - lastAt.getTime() < r.refresh_days * DAY) return { refreshed: false, awards: 0, members: 0 };
  const awards: FedAward[] = [];
  for (const naics of r.naics) for (const fam of families(r.set_asides)) {
    try {
      awards.push(...await fetch({ naics, setAside: fam, setAsideCodes: fam ? SET_ASIDE_CODES[fam] : [], start: new Date(now.getTime() - r.lookback_days * DAY), end: now,
        dateType: "date_signed", sort: "Award Amount", maxPages: r.max_pages, minAmount: r.min_amount }));
    } catch { /* one code failing never stops the rest */ }
  }
  const members = rosterFromAwards(awards, r.min_awards, { smallBusinessOnly: r.small_business_only });
  for (let i = 0; i < members.length; i += 200) {
    const chunk = members.slice(i, i + 200);
    await db.insert(rosterMembers).values(chunk.map((m) => ({ roster: id, key: m.key, name: m.name, facts: m.facts, priority: m.priority, refreshedAt: now })))
      // keep what SAM said about the website (asked once per member)
      .onConflictDoUpdate({ target: [rosterMembers.roster, rosterMembers.key], set: { name: sql`excluded.name`, priority: sql`excluded.priority`, refreshedAt: sql`excluded.refreshed_at`,
        facts: sql`excluded.facts || jsonb_strip_nulls(jsonb_build_object('website', ${rosterMembers.facts}->'website', 'samChecked', ${rosterMembers.facts}->'samChecked'))` } });
  }
  return { refreshed: true, awards: awards.length, members: members.length };
}

/** Seed source the niche resolvers store roster names under (company_seeds `niche:roster_<id>`). */
const rosterSource = (id: string) => `roster_${id}`;

/** Roster members -> NicheRecords for the resolvers (pure; exported for tests). The signal type "roster" is not a pack
 *  signal, so resolving a member writes an account and never a signal: the member's facts live on the roster. */
export function rosterRecords(id: string, r: Roster, ms: { name: string; facts: MemberFacts & { website?: string | null } }[], now: Date): NicheRecord[] {
  const fed = r.kind === "usaspending_awardees";
  return ms.map((m) => ({
    source: rosterSource(id), name: m.name, query: fed ? `${m.name} government contractor` : m.name, segment: r.segment,
    regions: fed ? ["United States of America"] : r.regions, ...(!fed && m.facts.region ? { knownRegion: m.facts.region } : {}),
    // the website the company registered in SAM.gov (by its UEI): checked like any candidate, tried first
    ...(m.facts.website ? { website: m.facts.website } : {}),
    signal: { type: "roster", quote: m.facts.evidence[0]?.quote ?? m.name, url: m.facts.evidence[0]?.url ?? "", observedAt: now },
  }));
}

/** SAM requests a day for roster websites (usage_daily "sam_uei"); personal keys get 10 a day and the SAM extract
 *  (niche sam_entities) uses 2 */
export const SAM_UEI_PER_DAY = () => Number(process.env.SAM_UEI_PER_DAY ?? 7);

/**
 * The website each pending member registered in SAM.gov, looked up by UEI (8 per request, inside SAM_UEI_PER_DAY).
 * Stored on the member (`facts.website`, null = SAM lists none; `facts.samChecked`) so it is asked once.
 */
export async function samWebsites(id: string, opts: { usage?: UsageStore; lookup?: (ueis: string[]) => Promise<Map<string, string | null>>; limit?: number; maxRequests?: number } = {}): Promise<{ requests: number; checked: number; withSite: number }> {
  const key = process.env.SAM_API_KEY, out = { requests: 0, checked: 0, withSite: 0 };
  const lookup = opts.lookup ?? (key ? (u: string[]) => samWebsitesByUei(key, u) : null);
  if (!lookup) return out;
  const db = getDb(), usage = opts.usage ?? neonUsage(), cap = SAM_UEI_PER_DAY();
  const todo = await db.select({ key: rosterMembers.key, facts: rosterMembers.facts }).from(rosterMembers)
    .where(and(eq(rosterMembers.roster, id), eq(rosterMembers.status, "pending"), sql`not (${rosterMembers.facts} ? 'samChecked')`))
    .orderBy(sql`${rosterMembers.priority} desc`).limit(opts.limit ?? cap * SAM_UEIS_PER_REQUEST);
  for (let i = 0; i < todo.length; i += SAM_UEIS_PER_REQUEST) {
    if ((await usage.spentToday("sam_uei")) >= cap || (opts.maxRequests != null && out.requests >= opts.maxRequests)) break;
    const batch = todo.slice(i, i + SAM_UEIS_PER_REQUEST);
    await usage.addSpend("sam_uei", 1, cap);
    out.requests++;
    let sites: Map<string, string | null>;
    try { sites = await lookup(batch.flatMap((m) => (m.facts as MemberFacts).ueis)); } catch { break; } // quota or outage: try tomorrow
    for (const m of batch) {
      const f = m.facts as MemberFacts & { website?: string | null };
      const site = f.ueis.map((u) => sites.get(u)).find((s) => s) ?? null;
      await db.update(rosterMembers).set({ facts: { ...f, website: site, samChecked: true } }).where(and(eq(rosterMembers.roster, id), eq(rosterMembers.key, m.key)));
      out.checked++; if (site) out.withSite++;
    }
  }
  return out;
}

/** Resolve pending members to accounts: seeds already proven are linked for free; up to per_run more are looked up
 *  (members with a SAM-registered website first: they need no paid search). */
export async function resolveRoster(id: string, r: Roster, pack: Pack, opts: { now?: Date; persist?: typeof persistNicheRecords } = {}): Promise<{ looked: number; resolved: number; pending: number }> {
  const db = getDb(), now = opts.now ?? new Date();
  const seedSrc = `niche:${rosterSource(id)}`;
  const link = async () => {
    const pend = await db.select({ key: rosterMembers.key, name: rosterMembers.name }).from(rosterMembers).where(and(eq(rosterMembers.roster, id), eq(rosterMembers.status, "pending")));
    if (!pend.length) return 0;
    const byKey = new Map(pend.map((p) => [companyKey(p.name), p.key]));
    const seeds = await db.select().from(companySeeds).where(and(eq(companySeeds.source, seedSrc), inArray(companySeeds.sourceId, [...byKey.keys()])));
    let n = 0;
    for (const s of seeds) {
      const key = byKey.get(s.sourceId);
      if (!key) continue;
      if (s.fitPass && s.domain) {
        const [a] = await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.domain, s.domain)).limit(1);
        if (a) { await db.update(rosterMembers).set({ accountId: a.id, status: "resolved" }).where(and(eq(rosterMembers.roster, id), eq(rosterMembers.key, key))); n++; }
      } else if (!s.reason?.startsWith("deferred")) {
        await db.update(rosterMembers).set({ status: "miss" }).where(and(eq(rosterMembers.roster, id), eq(rosterMembers.key, key)));
      }
    }
    return n;
  };
  let resolved = await link();
  let looked = 0;
  if (r.per_run > 0) {
    // members whose seed is still unknown or deferred, strongest record first
    const todo = await db.select({ key: rosterMembers.key, name: rosterMembers.name, facts: rosterMembers.facts }).from(rosterMembers)
      .where(and(eq(rosterMembers.roster, id), eq(rosterMembers.status, "pending")))
      .orderBy(sql`(${rosterMembers.facts}->>'website') is null`, sql`${rosterMembers.priority} desc`).limit(r.per_run);
    if (todo.length) {
      const res: NicheResult = { source: rosterSource(id), records: 0, companies: 0, looked: 0, resolved: 0, accountsNew: 0, signals: 0, noMatch: 0, notRegion: 0, filtered: 0, badSite: 0, capped: 0, errors: 0 };
      await (opts.persist ?? persistNicheRecords)(rosterRecords(id, r, todo.map((t) => ({ name: t.name, facts: t.facts as MemberFacts & { website?: string | null } })), now), { pack, now }, res);
      looked = res.looked;
      resolved += await link();
    }
  }
  const [p] = await db.select({ n: sql<number>`count(*)::int` }).from(rosterMembers).where(and(eq(rosterMembers.roster, id), eq(rosterMembers.status, "pending")));
  return { looked, resolved, pending: p?.n ?? 0 };
}

/** Where a roster's companies are (federal awardees are US companies). */
export const rosterRegions = (r: Roster): string[] => (r.kind === "usaspending_awardees" ? ["United States of America"] : r.regions);
/** Is an opportunity inside the pack's working regions (pure)? Its roster's companies, a news opportunity's own region and
 *  its beneficiary regions must all be in scope (federal recompetes are US). Out of scope = paused: no events, matches
 *  or leads. */
export function oppInScope(op: OpportunityDef, pack: Pack): boolean {
  const scope = pack.meta.regions, r = op.roster ? pack.opportunities.rosters[op.roster] : undefined;
  if (!scope.length) return true;
  // a signals-only collector (no roster): its own region decides
  if (!op.roster && op.kind !== "usaspending_expiring") return op.kind === "signals" || inScope(scope, [op.region]);
  if (!r || !inScope(scope, rosterRegions(r))) return false;
  if (op.kind === "usaspending_expiring") return inScope(scope, ["United States of America"]);
  if ((op.kind === "news" || op.kind === "jobs") && !inScope(scope, [op.region])) return false;
  return !op.beneficiary_regions.length || inScope(scope, op.beneficiary_regions);
}
/** Is a roster paused in the pack (`paused: true`)? Its companies aren't searched or looked up and it gets no leads,
 *  but events keep being collected and checked, so pnpm signals:report still counts what it would have had. */
export const rosterPaused = (pack: Pack, id: string | undefined): boolean => !!(id && pack.opportunities.rosters[id]?.paused);
/** An opportunity that matches and delivers today: in scope and its roster not paused (pure). */
export const oppDelivers = (op: OpportunityDef, pack: Pack): boolean => oppInScope(op, pack) && !rosterPaused(pack, op.roster);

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

// ------------------------------------------------------------------------------------------------ 3. match

/** Matches kept per beneficiary and opportunity (its strongest; a broad NAICS code matches hundreds of events). */
export const MATCHES_PER_ACCOUNT = 20;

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

// ------------------------------------------------------------------------------------------------ 4-5. rank + people

/**
 * The day's opportunity leads: every beneficiary with live matched events, scored, held back when delivered recently
 * with nothing new, the pool searched for the opportunity's buyers, re-scored with the contact, cut at max_leads.
 */
export async function rankOpportunityLeads(pack: Pack, opts: { now?: Date; write?: boolean; contacts?: typeof contactsFor; emails?: typeof attachEmails; upgrade?: typeof upgradeEmails; signalContacts?: SignalContactDeps; explain?: LlmClient | null; waterfall?: typeof domainContacts; people?: typeof serperPeople; reach?: typeof companyReach; fit?: FitDeps; events?: EventCheckDeps; precedents?: PrecedentDeps } = {}): Promise<{ leads: OppLead[]; stats: Pick<OppRunStats, "beneficiaries" | "held" | "pool" | "noContact" | "leads" | "proven" | "unproven" | "fitChecks" | "eventChecks" | "eventDropped"> }> {
  const db = getDb(), now = opts.now ?? new Date(), cfg = pack.opportunities;
  const since = new Date(now.getTime() - cfg.window_days * DAY);
  // a match belongs to the opportunity that reads its event's opportunity with its roster (events_from shares events)
  const oppOf = new Map(Object.entries(cfg.opportunities).filter(([, op]) => oppDelivers(op, pack)).map(([id, op]) => [`${eventsOpp(id, op)}:${op.roster}`, id]));
  // a fact-checked event routed to another roster by its needs (matchOpportunity's cross matches): the first
  // news / signal opportunity of that roster owns the lead
  const byRoster = new Map<string, string>();
  for (const [id, op] of Object.entries(cfg.opportunities)) if (op.kind !== "usaspending_expiring" && op.roster && oppDelivers(op, pack) && !byRoster.has(op.roster)) byRoster.set(op.roster, id);
  const rows0 = await db.select({
    eventId: marketEvents.id, opportunity: marketEvents.opportunity, quote: marketEvents.quote, url: marketEvents.url, amount: marketEvents.amount, eventDate: marketEvents.eventDate,
    facts: marketEvents.facts, entityName: marketEvents.entityName, firstSeenAt: marketEvents.firstSeenAt, lastSeenAt: marketEvents.lastSeenAt, accountId: opportunityMatches.accountId, roster: opportunityMatches.roster, fit: opportunityMatches.fit, reasons: opportunityMatches.reasons,
  }).from(opportunityMatches).innerJoin(marketEvents, eq(marketEvents.id, opportunityMatches.eventId))
    .where(sql`${marketEvents.lastSeenAt} >= ${new Date(since.getTime() - 365 * DAY)}`);
  const live = rows0.flatMap((r) => {
    const oid = oppOf.get(`${r.opportunity}:${r.roster}`) ?? byRoster.get(r.roster), op = oid ? cfg.opportunities[oid] : undefined;
    return op && isLive(op, { lastSeenAt: r.lastSeenAt, eventDate: r.eventDate }, cfg.window_days, now) ? [{ ...r, opportunity: oid! }] : [];
  });
  const ids = [...new Set(live.map((r) => r.accountId))];
  if (!ids.length) return { leads: [], stats: { beneficiaries: 0, held: 0, pool: 0, noContact: 0, leads: 0, eventChecks: 0 } };
  const accts = new Map((await db.select().from(accounts).where(and(inArray(accounts.id, ids), eq(accounts.status, "active")))).map((a) => [a.id, a]));
  const members = new Map((await db.select().from(rosterMembers).where(inArray(rosterMembers.accountId, ids))).map((m) => [`${m.roster}:${m.accountId}`, m]));
  // the last opportunity delivery per account, with the events it showed (a lead returns early only with a new top event)
  const lastDelivered = new Map<string, { at: Date; urls: Set<string>; legacy: boolean }>();
  for (const r of await db.select({ a: deliveries.accountId, at: deliveries.deliveredAt, ctx: deliveries.context }).from(deliveries)
    .where(and(inArray(deliveries.accountId, ids), eq(deliveries.kind, "opportunity"))).orderBy(sql`${deliveries.deliveredAt} desc`)) {
    if (!r.a || lastDelivered.has(r.a)) continue;
    lastDelivered.set(r.a, { at: new Date(r.at), ...deliveredEvents(r.ctx) });
  }

  // one lead per beneficiary and opportunity kind (its strongest opportunity when it has several)
  const byAccount = new Map<string, typeof live>();
  for (const r of live) if (accts.has(r.accountId)) byAccount.set(r.accountId, [...(byAccount.get(r.accountId) ?? []), r]);
  // every company x opportunity it matched is a candidate: the fact-check decides which events stand, and only then
  // is each company's best opportunity picked (a packaging firm whose strongest match fails the check may still have
  // a beverage plant that passes)
  const cands: OppLead[] = [];
  for (const [aid, rs] of byAccount) {
    const byOpp = new Map<string, typeof rs>();
    for (const r of rs) byOpp.set(r.opportunity, [...(byOpp.get(r.opportunity) ?? []), r]);
    for (const [oid, list] of byOpp) {
      const op = cfg.opportunities[oid]!;
      const m = members.get(`${op.roster}:${aid}`);
      const facts = (m?.facts ?? {}) as MemberFacts;
      const s = scoreBeneficiary(list.map((r) => asScored(op, { fit: r.fit, amount: r.amount ?? 0, date: new Date(r.eventDate!), facts: r.facts }, facts)), sweet(op), null, now);
      const a = accts.get(aid)!;
      cands.push({
        account: { id: a.id, domain: a.domain, name: a.name, description: a.description, region: a.region, sizeBand: a.sizeBand, segment: a.segment },
        opportunity: { id: oid, kind: op.kind, label: op.label, angle: op.angle, follow: op.follow, buyers: op.buyers }, score: s, facts, evidence: facts.evidence ?? [], contact: null,
        events: list.map((r) => {
          const f = (r.facts ?? {}) as { agency?: string; naics?: string; setAside?: string | null; strength?: number; region?: string | null; text?: string | null };
          return { id: r.eventId, quote: r.quote, url: r.url, amount: r.amount ?? 0, endDate: new Date(r.eventDate!), agency: f.agency ?? "", naics: f.naics ?? "", setAside: f.setAside ?? null,
            strength: f.strength, entityName: r.entityName === "?" ? "" : r.entityName, fit: r.fit, reasons: (r.reasons as string[]) ?? [], firstSeenAt: new Date(r.firstSeenAt), region: f.region ?? null, ...(f.text ? { text: f.text } : {}) };
        }).sort((x, y) => matchValue(asScored(op, { ...y, date: y.endDate, facts: y }, facts)) - matchValue(asScored(op, { ...x, date: x.endDate, facts: x }, facts))),
      });
    }
  }
  cands.sort((a, b) => b.score.score - a.score.score);
  const max = cfg.max_leads || cands.length;
  // news / signal events must survive the fact-check first: a quoted need this company's trade can serve, at the
  // stage the opportunity asks for, where the company works, from an event company that isn't its peer
  // (checks are facts about an article, not deliveries: kept on dry runs too, so nothing is paid for twice)
  const gated = await gateLeads(cands, pack, { now, write: true, want: max * cfg.pool_multiplier * 3, ...(opts.events ? { deps: opts.events } : {}) });
  let held = 0;
  const scored: OppLead[] = [];
  const picked = new Set<string>();
  for (const best of gated.leads) { // strongest first: the first one per company is its best
    if (picked.has(best.account.id)) continue;
    picked.add(best.account.id);
    // new = one of its top events wasn't on the lead you got (a weekly refresh brings far-off contracts into the window,
    // which alone is no reason to send the same company again)
    const last = lastDelivered.get(best.account.id);
    const fresh = !!last && hasNewTopEvent(best.events.map((e) => e.url), last);
    if (heldBack(last?.at ?? null, fresh, cfg.redeliver_after_days, now)) { held++; continue; }
    scored.push(best);
  }
  // news / signal leads must prove the fit from the company's own site before they take a slot (federal leads carry
  // their proof: the contracts they won)
  // proof is tried in turns across opportunities (each one's strongest first), so a trade's companies get their checks
  // instead of the highest-scoring list using them all
  const proven = await proveFits(roundRobin(scored, scored.length, scored.length), pack, { now, write: opts.write !== false, want: max * cfg.pool_multiplier * 2, ...(opts.fit ? { fit: opts.fit } : {}) });
  const pool = roundRobin(proven.leads, max * cfg.pool_multiplier, cfg.max_per_opportunity * cfg.pool_multiplier);

  // the opportunity's buyers first (Head of BD / Capture for a recompete), searched only for the pool
  const preferred = new Map(pool.map((l) => [l.account.id, l.opportunity.buyers]));
  // only the opportunity's buyers are searched (one or two searches a company, not every buyer type), so the budget
  // reaches the whole pool; Hunter's domain search then tries the companies still without anyone
  const contacts = await (opts.contacts ?? contactsFor)(pool.map((l) => l.account.id), pack, { write: opts.write !== false, searchFor: pool.map((l) => l.account.id), maxSearches: cfg.max_people_searches, preferred, onlyPreferred: true });
  try { await (opts.waterfall ?? domainContacts)(contacts, pool.map((l) => l.account.id), pack, { write: opts.write !== false, preferred }); } catch { /* not configured or down */ }
  // still nobody: public LinkedIn profiles from Google result titles (directors of Indian SMEs are rarely in Exa)
  try { await (opts.people ?? serperPeople)(contacts, pool.map((l) => l.account.id), pack, { write: opts.write !== false, preferred }); } catch { /* not configured or down */ }
  try { await (opts.emails ?? attachEmails)(contacts, { write: opts.write !== false }); } catch { /* leads still go out with LinkedIn */ }
  let noContact = 0;
  const leads: OppLead[] = [];
  for (const l of pool) {
    const c = contacts.get(l.account.id) ?? null;
    // a lead with nobody found yet still goes out (its buyer part stays at half; Find emails can fill it later):
    // the signal and the fit are worth seeing even before a person is known
    if (!c) noContact++;
    const op = cfg.opportunities[l.opportunity.id]!;
    const s = scoreBeneficiary(l.events.map((e) => asScored(op, { fit: e.fit, amount: e.amount, date: e.endDate, facts: e }, l.facts)), sweet(op), c ? decisionPower(c, pack) : null, now);
    if (cfg.min_score && s.score < cfg.min_score) continue;
    leads.push({ ...l, contact: c, score: s });
  }
  leads.sort((a, b) => b.score.score - a.score.score);
  const out = roundRobin(leads, max, cfg.max_per_opportunity).sort((a, b) => b.score.score - a.score.score);
  // only a sure address goes out: today's leads' guesses go through the verifiers and finders (never the whole pool:
  // the finders' monthly caps are small), and whatever stays unsure is dropped (lead.contact is the map's object)
  try { await (opts.upgrade ?? upgradeEmails)(contacts, out.map((l) => l.account.id), { write: opts.write !== false }); } catch { /* verifiers down: guesses are dropped below */ }
  keepSureEmails(contacts);
  // nobody named, or nobody with a sure email: the company's own inbox and phone, so every lead has a way in
  const unreached = out.filter((l) => { const c = contacts.get(l.account.id); return !c || ![c.person, ...(c.others ?? []).map((o) => o.person)].some((p) => p.email && isSureEmail(p.email)); });
  try { const r = await (opts.reach ?? companyReach)(unreached.map((l) => l.account.id), { write: opts.write !== false }); for (const l of unreached) l.companyReach = r.get(l.account.id) ?? null; } catch { /* table not migrated yet or sites down */ }
  // who to reach on the signal's side (the tender's owner, the plant's builder), one search per signal company; a public
  // notice that prints its officer needs no search (that officer is who to ask)
  // (a supplier to a tender's winner sells to the winner, never to the public body: no search there)
  const viaWinner = (l: OppLead) => !!l.events[0]?.gov && l.events[0]?.need?.role === "via_winner";
  try { await attachSignalContacts(out.filter((l) => !l.events[0]?.gov?.officer && !viaWinner(l)), pack, { now, ...(opts.signalContacts ? { deps: opts.signalContacts } : {}) }); } catch { /* table not migrated yet or search down: leads go out without them */ }
  // public tenders: who won this kind of work before (rivals for a bidder, likely customers for a supplier)
  try { await attachPrecedents(out, gated.checks, pack, { now, write: opts.write !== false, ...(opts.precedents ? { deps: opts.precedents } : {}) }); } catch { /* table not migrated yet or search down */ }
  // and who a supplier sells to: people at the winner, or at the companies that won similar tenders
  try { await attachCustomerContacts(out.filter(viaWinner), pack, { now, ...(opts.signalContacts ? { deps: opts.signalContacts } : {}) }); } catch { /* search down: the names still show */ }
  try { await explainLeads(out, { ...(opts.explain !== undefined ? { llm: opts.explain } : {}) }); } catch { /* the template lines stand */ }
  return { leads: out, stats: { beneficiaries: byAccount.size, held, pool: pool.length, noContact, leads: out.length, proven: proven.proven, unproven: proven.unproven, fitChecks: proven.checks, eventChecks: gated.made, eventDropped: gated.dropped } };
}

// ------------------------------------------------------------------------------------------------ precedents

/** Each public-tender lead's precedents, from its top event (in place). */
export async function attachPrecedents(leads: OppLead[], checks: Map<string, EventCheck>, pack: Pack, opts: { now: Date; write: boolean; deps?: PrecedentDeps }): Promise<number> {
  const gov = leads.filter((l) => l.events[0]?.gov?.kind);
  if (!gov.length) return 0;
  const { byUrl } = await precedentsFor(gov.map((l) => ({ url: l.events[0]!.url, check: checks.get(l.events[0]!.url), region: l.events[0]!.region ?? null })), pack, opts);
  let n = 0;
  for (const l of gov) {
    const e = l.events[0]!, rows = precedentsForEvent(byUrl.get(e.url) ?? [], { url: e.url, winner: e.gov?.winner?.name ?? null });
    if (rows.length) { l.precedents = rows; n++; }
  }
  return n;
}

// ------------------------------------------------------------------------------------------------ lead explanation

/**
 * Today's news / signal leads explained for you (why them, the play, the next step) from their own facts, one Haiku
 * call each inside EXPLAIN_DAILY_CAP_USD (usage_daily "haiku_explain"); a lead whose answer fails the checks keeps the
 * template lines. Federal recompetes keep theirs (their record says it). Mutates the leads.
 */
export async function explainLeads(leads: OppLead[], opts: { llm?: (LlmClient & { spent?: number }) | null; usage?: UsageStore } = {}): Promise<number> {
  const usage = opts.usage ?? neonUsage(), cap = Number(process.env.EXPLAIN_DAILY_CAP_USD ?? 0.03);
  let llm = opts.llm;
  if (llm === undefined) { const left = cap - (await usage.spentToday("haiku_explain")); llm = process.env.ANTHROPIC_API_KEY && left > 0.001 ? new HaikuClient({ capUsd: left }) : null; }
  if (!llm) return 0;
  let n = 0;
  for (const l of leads) {
    const e = l.events[0];
    if (!e || l.opportunity.kind === "usaspending_expiring") continue;
    const before = llm.spent ?? 0;
    l.explain = await explainLead(llm, { company: l.account.name ?? l.account.domain, description: l.account.description, signal: e.happened || e.quote, entity: l.signalEntity ?? e.entityName,
      stage: e.stage ?? null, need: e.need?.what ?? null, proof: l.proof?.quote ?? null, reasons: e.reasons.filter((r) => !r.startsWith("their site:") && !r.startsWith("stage:")), opportunity: l.opportunity.label,
      reach: l.contact ? `${l.contact.person.name}${l.contact.person.role ? `, ${l.contact.person.role}` : ""}` : l.companyReach ? reachText(l.companyReach) || null : null }).catch(() => null);
    if (llm.spent != null) await usage.addSpend("haiku_explain", llm.spent - before, cap);
    if (l.explain) n++;
  }
  return n;
}

// ------------------------------------------------------------------------------------------------ event fact-check

/** a lead's events that are fact-checked: all it matched (checks are cached per article, so only new ones cost) */
const EVENTS_GATED = MATCHES_PER_ACCOUNT;

/**
 * Keep only the news / signal events that pass the fact-check (pipeline/event-checks.ts `gateEvent`), re-scored by
 * their stage (buying > committed > early); a lead with none left is dropped. Federal recompetes and opportunities
 * with `verify: false` pass as they are. Checks are made for the first `want` candidates' events, strongest first.
 */
export async function gateLeads(cands: OppLead[], pack: Pack, opts: { now: Date; write: boolean; want: number; deps?: EventCheckDeps }): Promise<{ leads: OppLead[]; made: number; dropped: NonNullable<OppRunStats["eventDropped"]>; checks: Map<string, EventCheck>; entities: Map<string, string> }> {
  const cfg = pack.opportunities;
  const general = (c: OppLead) => { const op = cfg.opportunities[c.opportunity.id]; return op && op.kind !== "usaspending_expiring" && op.verify ? op : null; };
  const toCheck: EventToCheck[] = [];
  // every candidate's top events, strongest lead first: many companies share one event, so the run's new checks
  // (EVENT_CHECKS_PER_RUN) go to distinct articles down the list, never to the same few
  for (const c of cands) if (general(c)) for (const e of c.events.slice(0, EVENTS_GATED)) toCheck.push({ url: e.url, quote: e.quote, entityName: e.entityName, ...(e.text ? { text: e.text } : {}) });
  const { checks, made } = await eventChecksFor(toCheck, pack, { now: opts.now, write: opts.write, ...(opts.deps ? { deps: opts.deps } : {}) });
  const dropped: NonNullable<OppRunStats["eventDropped"]> = {};
  const out: OppLead[] = [];
  const blocked = supplierBlocked(cfg);
  for (const c of cands) {
    const op = general(c);
    if (!op) { out.push(c); continue; }
    const roster = op.roster ? cfg.rosters[op.roster] : undefined;
    if (!roster) continue;
    const kept: OppLead["events"] = [];
    for (const e of c.events.slice(0, EVENTS_GATED)) {
      const raw = checks.get(e.url), ck = raw && { ...raw, needs: raw.needs.filter((n) => !blocked(n)) };
      const g = gateEvent(ck, op, roster, c.account.region, cfg.min_stage, e.region ?? null, op.roster, cfg.exclude_entity_industries.filter((i) => !(op.allow_entity_industries ?? []).includes(i)), opts.now);
      if (!g.ok) { dropped[g.why] = (dropped[g.why] ?? 0) + 1; continue; }
      // a public tender far larger than the firm can bid on (selling to the winner is still open: via_winner needs pass)
      if (ck!.gov && g.need.role !== "via_winner" && tooBigToBid(crores(`${ck!.gov.tender?.quantity ?? ""} ${ck!.gov.tender?.scope ?? ""} ${e.quote} ${ck!.happened}`), c.account.sizeBand)) { dropped["too-big"] = (dropped["too-big"] ?? 0) + 1; continue; }
      kept.push({ ...e, strength: STAGE_STRENGTH[g.stage], need: g.need, stage: g.stage, happened: ck!.happened, stageQuote: ck!.stageQuote, factQuote: ck!.quote, entitySells: ck!.entitySells, gov: ck!.gov ?? null,
        reasons: [...e.reasons.filter((r) => r.startsWith("based in")), `they will need ${g.need.what}`, `stage: ${g.stage}${ck!.stageQuote ? ` ("${ck!.stageQuote}")` : ""}`] });
    }
    if (!kept.length) continue;
    // a request you can answer now leads; then the newest
    kept.sort((x, y) => stageRank(y.stage) - stageRank(x.stage) || y.endDate.getTime() - x.endDate.getTime());
    const score = scoreBeneficiary(kept.map((e) => asScored(op, { fit: e.fit, amount: 0, date: e.endDate, facts: e }, c.facts)), sweet(op), null, opts.now);
    out.push({ ...c, events: kept, score });
  }
  out.sort((a, b) => b.score.score - a.score.score);
  const entities = new Map(toCheck.map((e) => [e.url, e.entityName]));
  return { leads: out, made, dropped, checks, entities };
}

// ------------------------------------------------------------------------------------------------ proof of fit

/** a proof check is reused this long (sites change slowly) */
export const FIT_CHECK_DAYS = 60;
/** events tried per lead before giving up on it */
const EVENTS_TRIED = 2;
export interface FitDeps {
  /** site reader and checker (tests pass fakes) */
  read?: (domain: string, words: string[], rendered: boolean) => Promise<{ pages: SitePage[]; usedFirecrawl: boolean }>;
  llm?: LlmClient | null;
  usage?: UsageStore;
}

/** the words worth looking for on their site: the opportunity's keywords and the event's longer words (pure) */
export const siteWords = (quote: string, keywords: string[]) => [...new Set([...keywords, ...(quote.match(/\b[A-Za-z][a-z]{4,}\b/g) ?? [])].map((w) => w.toLowerCase()))].slice(0, 20);

/**
 * Keep the leads whose fit is proven (pure ordering, I/O through deps): federal leads and opportunities with
 * `verify: false` pass as they are; a news / signal lead passes when one of its top events gets a "yes" with a quote
 * from the company's own site (cached in fit_checks for FIT_CHECK_DAYS). Checks are capped per run (FIT_CHECKS_PER_RUN),
 * Haiku by FIT_DAILY_CAP_USD (usage_daily "haiku_fit"), Firecrawl renders by FIRECRAWL_PER_DAY ("firecrawl").
 * Unproven leads are dropped: without a site that shows the fit, the email would be a guess.
 */
const fitEventKey = (e: { url: string; need?: unknown }) => (e.need ? `${e.url}#need` : e.url);

/** True when the cache alone decides a lead's proof (pure; exported for tests): every event tried, in order, up to
 *  the first cached yes, has a cached verdict, so no fresh check would be made. */
export function fitSettled(keys: string[], cached: Map<string, { verdict: string; proof?: string | null; proofUrl?: string | null }>): boolean {
  for (const k of keys) {
    const v = cached.get(k);
    if (!v) return false;
    if (v.verdict === "yes" && v.proof && v.proofUrl) return true;
  }
  return true;
}

export async function proveFits(cands: OppLead[], pack: Pack, opts: { now: Date; write: boolean; want: number; fit?: FitDeps }): Promise<{ leads: OppLead[]; proven: number; unproven: number; checks: number }> {
  const db = getDb(), usage = opts.fit?.usage ?? neonUsage();
  const cap = Number(process.env.FIT_DAILY_CAP_USD ?? 0.03), perRun = Number(process.env.FIT_CHECKS_PER_RUN ?? 30), fcCap = Number(process.env.FIRECRAWL_PER_DAY ?? 10);
  let llm: (LlmClient & { spent?: number }) | null | undefined = opts.fit?.llm;
  if (llm === undefined) {
    const left = cap - (await usage.spentToday("haiku_fit"));
    llm = process.env.ANTHROPIC_API_KEY && left > 0.001 ? new HaikuClient({ capUsd: left }) : null;
  }
  const read = opts.fit?.read ?? ((d: string, w: string[], r: boolean) => readSite(d, w, { rendered: r }));
  const ids = [...new Set(cands.map((c) => c.account.id))];
  const cached = new Map((ids.length ? await db.select().from(fitChecks).where(and(inArray(fitChecks.accountId, ids), sql`${fitChecks.checkedAt} > ${new Date(opts.now.getTime() - FIT_CHECK_DAYS * DAY)}`)) : [])
    .map((r) => [`${r.accountId}|${r.eventKey}`, r]));
  const sites = new Map<string, SitePage[]>();
  const out: OppLead[] = [];
  let proven = 0, unproven = 0, checks = 0;
  // `want` counts the leads that need proving: federal recompetes (which carry their proof) never use up the room,
  // or their high scores would keep every news / signal lead from being checked
  let tried = 0;
  for (const c of cands) {
    const op = pack.opportunities.opportunities[c.opportunity.id];
    if (!op || op.kind === "usaspending_expiring" || !op.verify) { out.push(c); continue; }
    // a lead whose verdict is already in the cache costs nothing: only leads that need a fresh check use the room,
    // or the same companies rejected on earlier days take it every run and new matches are never checked
    if (!fitSettled(c.events.slice(0, EVENTS_TRIED).map((e) => `${c.account.id}|${fitEventKey(e)}`), cached) && tried++ >= opts.want) continue;
    let hit: { event: OppLead["events"][number]; v: { need: string; proof: string; url: string } } | null = null;
    for (const e of c.events.slice(0, EVENTS_TRIED)) {
      // (a check against the event's verified need is a different question from the old play-label one)
      const eventKey = fitEventKey(e), k = `${c.account.id}|${eventKey}`;
      const prior = cached.get(k);
      let v: FitVerdict | null = prior ? { verdict: prior.verdict as FitVerdict["verdict"], need: prior.need ?? "", proof: prior.proof, url: prior.proofUrl, reason: prior.reason ?? "" } : null;
      if (!v) {
        if (!llm || checks >= perRun) break;
        let pages = sites.get(c.account.domain);
        if (!pages) {
          const rendered = (await usage.spentToday("firecrawl")) < fcCap;
          const r = await read(c.account.domain, siteWords(`${e.need?.what ?? ""} ${e.quote}`, op.keywords), rendered).catch(() => ({ pages: [] as SitePage[], usedFirecrawl: false }));
          if (r.usedFirecrawl) await usage.addSpend("firecrawl", 1, fcCap);
          pages = r.pages;
          sites.set(c.account.domain, pages);
        }
        checks++;
        const before = llm.spent ?? 0;
        v = await checkFit(llm, { event: e.happened || e.quote, opportunity: e.need ? `${e.need.what} (sold by: ${e.need.supplier})` : c.opportunity.label, angle: e.need ? "" : c.opportunity.angle,
          company: c.account.name ?? c.account.domain, description: c.account.description, pages, ...(e.entitySells ? { peer: e.entitySells } : {}) })
          .catch(() => null);
        if (llm.spent != null) await usage.addSpend("haiku_fit", llm.spent - before, cap);
        if (!v) break; // the checker failed (cap, outage): this lead stays unproven today
        if (opts.write) await db.insert(fitChecks).values({ accountId: c.account.id, eventKey, verdict: v.verdict, need: v.need || null, proof: v.proof, proofUrl: v.url, reason: v.reason || null, checkedAt: opts.now })
          .onConflictDoUpdate({ target: [fitChecks.accountId, fitChecks.eventKey], set: { verdict: v.verdict, need: v.need || null, proof: v.proof, proofUrl: v.url, reason: v.reason || null, checkedAt: opts.now } });
      }
      if (v.verdict === "yes" && v.proof && v.url) { hit = { event: e, v: { need: v.need, proof: v.proof, url: v.url } }; break; }
    }
    if (!hit) { unproven++; continue; }
    proven++;
    // the proven event leads; the proof joins the reasons and the evidence the brief and the draft use
    const events = [hit.event, ...c.events.filter((x) => x !== hit!.event)];
    // (proven from their own site: the fit is certain for this event)
    events[0] = { ...events[0]!, fit: 1, reasons: [...events[0]!.reasons, `their site: "${hit.v.proof}"`] };
    out.push({ ...c, events, proof: { need: hit.v.need, quote: hit.v.proof, url: hit.v.url }, evidence: [{ quote: `Their site: "${hit.v.proof}"`, url: hit.v.url }, ...c.evidence] });
  }
  return { leads: out, proven, unproven, checks };
}

/** Up to `n` leads taken in turns across opportunities (each list strongest first), at most `per` from one (pure;
 *  exported for tests): every vertical gets its best leads in, whatever its score scale. */
export function roundRobin<T extends { opportunity: { id: string }; score: { score: number } }>(xs: T[], n: number, per: number): T[] {
  const by = new Map<string, T[]>();
  for (const x of [...xs].sort((a, b) => b.score.score - a.score.score)) by.set(x.opportunity.id, [...(by.get(x.opportunity.id) ?? []), x]);
  const lists = [...by.values()].sort((a, b) => b[0]!.score.score - a[0]!.score.score), out: T[] = [];
  for (let i = 0; i < per && out.length < n; i++) for (const l of lists) { if (out.length >= n) break; if (l[i]) out.push(l[i]!); }
  return out;
}

const sweet = (op: OpportunityDef): [number, number] => (op.kind === "usaspending_expiring" ? op.sweet_spot_days : [0, 0]);
/** one matched event as the scorer sees it (pure) */
function asScored(op: OpportunityDef, e: { fit: number; amount: number; date: Date; facts: unknown }, member: MemberFacts): ScoredMatch {
  const f = (e.facts ?? {}) as { setAside?: string | null; strength?: number };
  return op.kind === "usaspending_expiring" ? { fit: e.fit, amount: e.amount, endDate: e.date, largest: member.largest, setAside: !!f.setAside }
    : { fit: e.fit, amount: 0, endDate: e.date, strength: f.strength ?? 3, observedAt: e.date };
}

/** The lead's timing line (pure): days to the nearest end date for contracts, else how fresh the newest event is. */
export function timingLine(l: Pick<OppLead, "events" | "opportunity">, now: Date): string {
  if (l.opportunity.kind === "usaspending_expiring") { const e = nearestEnd(l, now); return e ? `ends ${e.date} (${e.days} days)` : ""; }
  const newest = [...l.events].sort((a, b) => b.endDate.getTime() - a.endDate.getTime())[0];
  if (!newest) return "";
  const d = Math.max(0, Math.round((now.getTime() - newest.endDate.getTime()) / DAY));
  return `newest event ${d === 0 ? "today" : `${d} day${d === 1 ? "" : "s"} ago`} (${newest.endDate.toISOString().slice(0, 10)})`;
}

/** Days to the nearest end date, for the lead's timing line (pure). */
export function nearestEnd(l: Pick<OppLead, "events">, now: Date): { days: number; date: string } | null {
  const e = [...l.events].sort((a, b) => a.endDate.getTime() - b.endDate.getTime())[0];
  return e ? { days: Math.round((e.endDate.getTime() - now.getTime()) / DAY), date: e.endDate.toISOString().slice(0, 10) } : null;
}
export { timingFor };

/** Live news / signal events of the opportunities in scope, newest first (the ones the fact-check reads). */
async function liveGeneralEvents(pack: Pack, now: Date): Promise<{ url: string; quote: string; entityName: string; region: string | null; text?: string | null }[]> {
  const cfg = pack.opportunities;
  const src = Object.entries(cfg.opportunities).filter(([id, op]) => op.kind !== "usaspending_expiring" && !op.events_from
    && (oppInScope(op, pack) || Object.entries(cfg.opportunities).some(([x, y]) => oppInScope(y, pack) && eventsOpp(x, y) === id)));
  if (!src.length) return [];
  const ops = new Map(src);
  const rows = await getDb().select().from(marketEvents).where(inArray(marketEvents.opportunity, src.map(([id]) => id))).orderBy(sql`${marketEvents.eventDate} desc nulls last`);
  const seen = new Set<string>();
  return rows.filter((r) => !seen.has(r.url) && !!seen.add(r.url) && isLive(ops.get(r.opportunity)!, r, cfg.window_days, now) && r.entityName !== "?")
    .map((r) => { const f = (r.facts ?? {}) as { region?: string | null; text?: string | null }; return { url: r.url, quote: r.quote, entityName: r.entityName, region: f.region ?? null, text: f.text ?? null }; });
}

/**
 * The whole collection side: rosters (when due) and their resolution, events, the fact-check of live events (whose
 * verified needs name trades: pipeline/trades.ts), the trades' own company searches and resolution, then matches.
 * Returns the pack with the active trades in it: ranking needs the same rosters and opportunities.
 */
export async function collectOpportunities(pack00: Pack, opts: { now?: Date; fetch?: Fetch; only?: "roster" | "events" | "match"; force?: boolean; events?: EventCheckDeps; awards?: AwardWatchDeps } = {}): Promise<Pick<OppRunStats, "rosters" | "events" | "matches" | "trades" | "awards" | "fillOrder"> & { pack: Pack }> {
  // (your imported tenders and the pollution boards' consents are opportunities of their own: pipeline/tender-import.ts,
  // pipeline/consent-minutes.ts)
  const pack0 = withCodeFeeds(pack00);
  const now = opts.now ?? new Date(), cfg0 = pack0.opportunities, scope = pack0.meta.regions;
  const out: Pick<OppRunStats, "rosters" | "events" | "matches" | "trades" | "awards" | "fillOrder"> = { rosters: {}, events: {}, matches: 0 };
  const refresh = async (p: Pack, rosters: [string, Roster][]) => {
    for (const [id, r] of rosters) {
      if (!inScope(scope, rosterRegions(r)) || r.paused) continue; // a paused region or roster: no searches, no lookups
      const f = await refreshRoster(id, r, { ...opts, pack: p }).catch(() => ({ refreshed: false, awards: 0, members: 0 }));
      // the day's SAM requests shared between rosters (the first one would otherwise take them all for weeks)
      const fedCount = Object.values(p.opportunities.rosters).filter((x) => x.kind === "usaspending_awardees").length || 1;
      const share = Math.max(1, Math.ceil(SAM_UEI_PER_DAY() / fedCount));
      const sam = r.kind === "usaspending_awardees" ? await samWebsites(id, { maxRequests: share }).catch(() => ({ requests: 0, checked: 0, withSite: 0 })) : undefined;
      const res = await resolveRoster(id, r, p, opts).catch(() => ({ looked: 0, resolved: 0, pending: 0 }));
      out.rosters![id] = { ...f, ...res, sam };
    }
  };
  if (!opts.only || opts.only === "events") for (const [id, op] of Object.entries(cfg0.opportunities)) {
    // (an in-scope opportunity may read events another one collects: collect those too)
    const used = Object.entries(cfg0.opportunities).some(([oid, o]) => oppInScope(o, pack0) && eventsOpp(oid, o) === id);
    if (!oppInScope(op, pack0) && !used) continue;
    const r = op.roster ? cfg0.rosters[op.roster] : undefined;
    if (r || op.kind !== "usaspending_expiring") out.events![id] = await collectEvents(id, op, r, { ...opts, pack: pack0 }).catch(() => ({ fetched: 0, stored: 0, errors: 1 }));
  }
  // fact-check the live events (cached per article; new ones inside EVENT_CHECKS_PER_RUN) and record the trades their
  // verified needs name, so a need no roster covers finds its own companies this same run
  let named = 0, made = 0;
  if (!opts.only || opts.only === "events") {
    const evs = await liveGeneralEvents(pack0, now);
    const r = await eventChecksFor(evs, pack0, { now, write: true, ...(opts.events ? { deps: opts.events } : {}) }).catch(() => null);
    if (r) {
      made = r.made;
      const region = new Map(evs.map((e) => [e.url, e.region]));
      const ts = tradesFrom([...r.checks].map(([url, check]) => ({ check, eventRegion: region.get(url) ?? null })), pack0);
      if (pack0.opportunities.trades.enabled) named = await upsertTrades(ts, now);
      // open public tenders are watched for their result (the award names the customer for their suppliers)
      const ev = new Map(evs.map((e) => [e.url, e]));
      await watchTenders(tendersToWatch([...r.checks].flatMap(([url, check]) => { const e = ev.get(url); return e ? [{ url, check, entityName: e.entityName, headline: e.quote, region: e.region }] : []; })), now).catch(() => 0);
    }
    out.awards = await runAwardWatch({ now, ...(opts.awards ? { deps: opts.awards } : {}) }).catch(() => undefined);
  }
  const trades = await activeTrades(pack0, now);
  const pack = withTrades(pack0, trades);
  // the trades' company searches first (they answer today's signals; inside search_per_day, each every
  // trades.refresh_days), then the pack's own rosters with what's left of the day's searches
  if (!opts.only || opts.only === "roster" || opts.only === "events") await refresh(pack, trades.map((t) => [t.id, pack.opportunities.rosters[t.id]!] as [string, Roster]));
  if (!opts.only || opts.only === "roster") {
    // fill order: rosters with signals and few companies first (the day's company searches are scarce), then the rest
    const rows = await signalReport(pack0, { now }).then((r) => r.industries.flatMap((i) => i.rosters)).catch(() => []);
    out.fillOrder = rows.length ? "signals" : "pack";
    await refresh(pack0, fillOrder(Object.keys(cfg0.rosters), rows).map((id) => [id, cfg0.rosters[id]!] as [string, Roster]));
  }
  out.trades = { named, active: trades.length, checks: made };
  if (!opts.only || opts.only === "match") for (const [id, op] of Object.entries(pack.opportunities.opportunities)) if (oppDelivers(op, pack)) out.matches! += await matchOpportunity(id, op, pack, opts);
  return { ...out, pack };
}
