import { SET_ASIDE_CODES, toRegex, type Pack, type Roster, capOf } from "@tell/config";
import { searchFedAwards, companyKey, samWebsitesByUei, SAM_UEIS_PER_REQUEST, exaCompanySearch, googlePlaces, serperPlaces, type FedAward, type CompanyHit, type PlaceHit } from "@tell/watchers";
import { registrableDomain, domainLists } from "@tell/people";
import { regionName } from "../niche.js";
import { profileLine } from "../company-facts.js";
import { neonUsage, type UsageStore } from "../usage.js";
import { rosterFromAwards, generalFacts, type MemberFacts } from "@tell/intel";
import { getDb, accounts, companySeeds, rosterMembers, usageDaily, and, eq, inArray, sql } from "@tell/db";
import { persistNicheRecords, type NicheRecord, type NicheResult } from "../niche.js";
import { DAY, type FedRoster, type Fetch, dueQueries, families, markQuery } from "./shared.js";

/** Stage 1, rosters: the companies that can benefit (federal awardees, company search, Maps places, your lists), resolved to accounts. */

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
export const SAM_UEI_PER_DAY = () => capOf("SAM_UEI_PER_DAY");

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
