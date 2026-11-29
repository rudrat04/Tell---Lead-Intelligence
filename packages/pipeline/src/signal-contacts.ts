import { toRegex, type Pack } from "@tell/config";
import { exaPeopleSearch, brandfetchSearch, serperOrganic, prospeoFind, type PeopleSearch } from "@tell/watchers";
import { pickSignalPeople, signalContactQuery, fullEntityName, topicWords, entityKey, worksAt, type SignalPerson } from "@tell/intel";
import { getDb, signalContacts, inArray, eq } from "@tell/db";
import { findSureEmail, isSureEmail, type WaterfallDeps } from "./email-apis.js";
import { neonUsage, type UsageStore } from "./usage.js";

const DAY = 86_400_000;
const USAGE = "exa_signal_contacts";

export interface SignalContactDeps { search?: PeopleSearch | null; usage?: UsageStore; llm?: (LlmClient & { spent?: number }) | null }
const OWNERS_USAGE = "haiku_owners";

/**
 * Who to reach at the company behind each lead's signal (news / signal / jobs events; a federal recompete's buyer is
 * the agency): one people search per company name, shared by every business that can act on that signal, cached in
 * `signal_contacts` for `opportunities.signal_contacts.refresh_days` (an empty answer is cached too), at most `per_run`
 * new searches a run and a day (usage_daily "exa_signal_contacts"). Mutates the leads (`signalContacts`). Written on
 * dry runs too (facts, not deliveries), like the event checks. Returns counts only.
 */
import { HaikuClient, signalOwners, type LlmClient, type OwnerInput, type SignalOwners } from "@tell/extract";
type Ev = { entityName: string; quote?: string; need?: { what: string }; factQuote?: string | null; happened?: string; stageQuote?: string | null; entitySells?: string };
export async function attachSignalContacts<L extends { opportunity: { kind: string }; events: Ev[]; signalContacts?: SignalPerson[]; signalEntity?: string; signalOwner?: SignalOwners | null }>(
  leads: L[], pack: Pack, opts: { now?: Date; deps?: SignalContactDeps } = {},
): Promise<{ companies: number; searched: number; found: number; skipped?: string }> {
  const cfg = pack.opportunities.signal_contacts, now = opts.now ?? new Date();
  if (!cfg.enabled) return { companies: 0, searched: 0, found: 0, skipped: "off" };
  const want = new Map<string, PeopleWant>();
  for (const l of leads) {
    const e = l.events[0];
    if (l.opportunity.kind === "usaspending_expiring" || !e?.entityName) continue;
    const k = entityKey(e.entityName);
    // a headline acronym is searched by the full name the article gives; titles may name what it does ("Renewable Energy")
    if (k.length >= 3 && !want.has(k)) want.set(k, { name: e.entityName, full: fullEntityName(e.entityName, [e.factQuote, e.happened, e.stageQuote, e.quote]),
      topic: e.need?.what ?? null, words: topicWords(e.need?.what, e.entitySells),
      owner: { company: e.entityName, happened: e.happened || e.quote || "", need: e.need?.what ?? null, sells: e.entitySells ?? null, text: [e.factQuote, e.stageQuote].filter(Boolean).join(" ") } });
  }
  if (!want.size) return { companies: 0, searched: 0, found: 0 };
  const search = opts.deps?.search === undefined ? (process.env.EXA_API_KEY ? exaPeopleSearch() : null) : opts.deps.search;
  const { found, owners, searched } = await peopleAt(want, pack, { now, deps: opts.deps, usageKey: USAGE, perRun: cfg.per_run, owners: true });
  let n = 0;
  for (const l of leads) {
    const e = l.events[0];
    const k = e?.entityName && l.opportunity.kind !== "usaspending_expiring" ? entityKey(e.entityName) : null;
    const ps = k ? found.get(k) : undefined;
    if (ps?.length) { l.signalContacts = ps; l.signalEntity = want.get(k!)?.full ?? e!.entityName; l.signalOwner = owners.get(k!) ?? null; n++; }
  }
  return { companies: want.size, searched, found: n, ...(search ? {} : { skipped: "EXA_API_KEY not set" }) };
}

/** A company a supplier sells to on a public tender: a winner the notice or the award watch names, a bidder the news
 *  named (bids received / technically qualified), or a company that won similar tenders (a likely bidder, never claimed
 *  to be bidding). */
export interface Customer { name: string; domain?: string | null; relation: "winner" | "bidder" | "won_similar"; people: SignalPerson[] }
const CUSTOMER_USAGE = "exa_customer_contacts";
/** past winners searched per lead when nobody has won yet */
export const CUSTOMERS_PER_LEAD = 3;
type CustEv = { url: string; need?: { what: string; role?: string }; gov?: { winner: { name: string; others?: string[] } | null; bidders?: string[] } | null };

/**
 * Who a supplier sells to on a public tender (`via_winner` needs): people at the winner when one is named, else at up
 * to CUSTOMERS_PER_LEAD companies that won similar tenders (pipeline/precedents.ts). Same people search and cache as
 * the signal side (`peopleAt`), its own budget: CUSTOMER_CONTACTS_PER_RUN (4) a run and a day (usage_daily
 * "exa_customer_contacts"). A named winner also takes the signal side's place (`signalContacts`, `signalEntity`,
 * `signalSide: "winner"`), so its Find emails button looks up the winner's people. Mutates the leads; counts only.
 */
export async function attachCustomerContacts<L extends { events: CustEv[]; precedents?: { winner: string; domain?: string | null }[]; customers?: Customer[]; signalContacts?: SignalPerson[]; signalEntity?: string; signalSide?: "winner" }>(
  leads: L[], pack: Pack, opts: { now?: Date; deps?: SignalContactDeps } = {},
): Promise<{ companies: number; searched: number; found: number }> {
  const cfg = pack.opportunities.signal_contacts, now = opts.now ?? new Date();
  const plan = new Map<L, { name: string; domain: string | null; relation: Customer["relation"] }[]>();
  const want = new Map<string, PeopleWant>();
  for (const l of leads) {
    const e = l.events[0];
    if (!e?.gov || e.need?.role !== "via_winner") continue;
    // every winner (a tender split between companies); else the bidders the news named; else past winners
    const cs: { name: string; domain: string | null; relation: Customer["relation"] }[] = e.gov.winner ? [e.gov.winner.name, ...(e.gov.winner.others ?? [])].map((name) => ({ name, domain: null, relation: "winner" as const }))
      : e.gov.bidders?.length ? e.gov.bidders.slice(0, CUSTOMERS_PER_LEAD + 2).map((name) => ({ name, domain: null, relation: "bidder" as const }))
      : (l.precedents ?? []).slice(0, CUSTOMERS_PER_LEAD).map((p) => ({ name: p.winner, domain: p.domain ?? null, relation: "won_similar" as const }));
    if (!cs.length) continue;
    plan.set(l, cs);
    for (const c of cs) { const k = entityKey(c.name); if (k.length >= 3 && !want.has(k)) want.set(k, { name: c.name, full: c.name, topic: e.need.what, words: topicWords(e.need.what, undefined) }); }
  }
  // (search off: the names still show)
  const { found, searched } = cfg.enabled && want.size ? await peopleAt(want, pack, { now, deps: opts.deps, usageKey: CUSTOMER_USAGE, perRun: Number(process.env.CUSTOMER_CONTACTS_PER_RUN ?? 4), owners: false })
    : { found: new Map<string, SignalPerson[]>(), searched: 0 };
  let n = 0;
  for (const [l, cs] of plan) {
    l.customers = cs.map((c) => ({ ...c, people: found.get(entityKey(c.name)) ?? [] }));
    const w = l.customers.find((c) => c.relation === "winner" && c.people.length) ?? l.customers.find((c) => c.relation === "winner");
    if (w?.people.length) { l.signalContacts = w.people; l.signalEntity = w.name; l.signalSide = "winner"; }
    if (l.customers.some((c) => c.people.length)) n++;
  }
  return { companies: want.size, searched, found: n };
}

export interface PeopleWant { name: string; full: string; topic: string | null; words: string[]; owner?: OwnerInput }

/**
 * People at each company who deal with what it buys (procurement, purchase, projects, contracts), one people search per
 * company, cached in `signal_contacts` by entity key for `signal_contacts.refresh_days` (an empty answer is cached too),
 * at most `perRun` new searches a run and a day under `usageKey`. With `owners`, Haiku first names the department and
 * titles from the event (signal companies); without it the pack's titles and the need's topic are searched.
 */
export async function peopleAt(want: Map<string, PeopleWant>, pack: Pack, opts: { now: Date; deps?: SignalContactDeps; usageKey: string; perRun: number; owners: boolean }): Promise<{ found: Map<string, SignalPerson[]>; owners: Map<string, SignalOwners | null>; searched: number }> {
  const cfg = pack.opportunities.signal_contacts, now = opts.now;
  const db = getDb();
  const found = new Map<string, SignalPerson[]>(), owners = new Map<string, SignalOwners | null>();
  if (!want.size) return { found, owners, searched: 0 };
  for (const r of await db.select().from(signalContacts).where(inArray(signalContacts.entityKey, [...want.keys()]))) {
    if (now.getTime() - r.searchedAt.getTime() < cfg.refresh_days * DAY) { found.set(r.entityKey, (r.people as SignalPerson[]) ?? []); owners.set(r.entityKey, (r.owner as SignalOwners | null) ?? null); }
  }
  const usage = opts.deps?.usage ?? neonUsage();
  // who owns the purchase there (department, titles, place): Haiku, inside OWNERS_DAILY_CAP_USD
  const cap = Number(process.env.OWNERS_DAILY_CAP_USD ?? 0.02);
  let llm = opts.owners ? opts.deps?.llm : null;
  if (llm === undefined) { const left = cap - (await usage.spentToday(OWNERS_USAGE)); llm = process.env.ANTHROPIC_API_KEY && left > 0.001 ? new HaikuClient({ capUsd: left }) : null; }
  const search = opts.deps?.search === undefined ? (process.env.EXA_API_KEY ? exaPeopleSearch() : null) : opts.deps.search;
  const rx = cfg.patterns.map(toRegex);
  let searched = 0;
  if (!search) return { found, owners, searched };
  for (const [k, w] of want) {
    if (found.has(k)) continue;
    if (searched >= opts.perRun || (await usage.spentToday(opts.usageKey)) >= opts.perRun) break;
    await usage.addSpend(opts.usageKey, 1, opts.perRun);
    searched++;
    let owner: SignalOwners | null = null;
    if (llm && w.owner) {
      const before = llm.spent ?? 0;
      owner = await signalOwners(llm, { ...w.owner, company: w.full }).catch(() => null);
      if (llm.spent != null) await usage.addSpend(OWNERS_USAGE, llm.spent - before, cap);
    }
    let people: SignalPerson[];
    try { people = pickSignalPeople(await search.search(signalContactQuery(w.full, owner?.titles ?? cfg.titles, owner ? null : w.topic, owner?.location), 15), [w.name, w.full], rx, 3, w.words, owner?.titles ?? []); }
    catch { continue; } // search down or out of credit: not cached, tried again next run
    found.set(k, people); owners.set(k, owner);
    await db.insert(signalContacts).values({ entityKey: k, entityName: w.name, people, owner, searchedAt: now })
      .onConflictDoUpdate({ target: signalContacts.entityKey, set: { entityName: w.name, people, owner, searchedAt: now } });
  }
  return { found, owners, searched };
}

// ------------------------------------------------------------------------------------------------ emails on a click

/** Hosts that are never a company's own website (directories, social, news, registries). */
const NOT_A_SITE = /(^|\.)(linkedin|facebook|twitter|x|instagram|youtube|wikipedia|wikidata|crunchbase|zaubacorp|tofler|justdial|indiamart|tradeindia|glassdoor|ambitionbox|naukri|indeed|bloomberg|reuters|economictimes|moneycontrol|business-standard|thehindubusinessline|google|bing|mca|gov)\.[a-z.]+$/i;
/** Does a site belong to the signal's company? Its domain must carry the company's name: the full name compacted or its
 *  initials ("cvvn.co.in" for "Contoso Vidyut Vyapar Nigam"). A matching page title alone is not enough (directories
 *  and data vendors title their pages with the company's name), and the acronym is only ever taken from the FULL name,
 *  so a short headline name never picks another organisation that uses the same letters (pure; exported for tests). */
export function siteOf(hit: { name: string; url: string }, names: string[]): string | null {
  const host = hit.url.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[/?#].*$/, "");
  if (!host.includes(".") || NOT_A_SITE.test(host)) return null;
  const label = host.split(".")[0]!;
  const keys = names.flatMap((n) => { const ws = n.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 0 && !/^(ltd|limited|pvt|private|the|of|and|india)$/.test(w));
    return ws.length >= 2 ? [ws.join(""), ws.map((w) => w[0]).join("")] : ws; }).filter((k) => k.length >= 3);
  return keys.includes(label) ? host : null;
}

export interface SignalEmailDeps { waterfall?: WaterfallDeps; brandfetch?: typeof brandfetchSearch; organic?: (q: string) => Promise<{ name: string; url: string }[]>; prospeo?: typeof prospeoFind }

/** The signal company's own website: Brandfetch (free) by its full name and its headline name, then Google results
 *  (Serper, Tavily when it fails); null when none clearly belongs to it. Never guessed. */
export async function signalDomain(name: string, full: string, deps: SignalEmailDeps = {}): Promise<string | null> {
  // an acronym is never searched or matched alone (another organisation may use the same letters): only its full name
  const acronymOnly = /^[A-Z][A-Z0-9&]{1,7}$/.test(name.trim()) && full === name;
  if (acronymOnly) return null;
  const names = /^[A-Z][A-Z0-9&]{1,7}$/.test(name.trim()) ? [full] : [...new Set([full, name])];
  for (const n of names) {
    const hits = await (deps.brandfetch ?? brandfetchSearch)(n).catch(() => []);
    for (const h of hits) { const d = siteOf(h, names); if (d) return d; }
  }
  const key = process.env.SERPER_API_KEY;
  const organic = deps.organic ?? (key ? (q: string) => serperOrganic(key, q, "in") : null);
  // the headline's short name next to the full name finds the company's own site best ("CVVN Contoso Vidyut Vyapar Nigam")
  const queries = [...new Set([name !== full ? `${name} ${full}` : null, `${full} official website`].filter((q): q is string => !!q))];
  if (organic) for (const q of queries) for (const h of await organic(q).catch(() => [])) { const d = siteOf(h, names); if (d) return d; }
  return null;
}

/**
 * Find-email click for the people at a signal's company (the `es:` button / the Sheet's "Signal-side email" link):
 * its website first (signalDomain, or the one Prospeo gives for a person's LinkedIn profile), then each person through
 * Tell's own waterfall (findSureEmail). Only sure addresses are kept; they are saved in `signal_contacts` so every lead
 * on that signal shows them. Returns the people with their answers (email null = no verified address).
 */
export async function enrichSignalPeople(e: { entity: string; full: string; people: SignalPerson[] }, deps: SignalEmailDeps = {}): Promise<{ domain: string | null; people: SignalPerson[] }> {
  const entity = { name: e.entity, full: e.full, people: e.people };
  const db = getDb(), k = entityKey(entity.name);
  const [row] = await db.select().from(signalContacts).where(eq(signalContacts.entityKey, k));
  // the stored people may know more (an email found from another lead's click)
  const stored = ((row?.people as SignalPerson[] | undefined) ?? []);
  const people = entity.people.map((p) => ({ ...p, ...(stored.find((s) => s.name === p.name) ?? {}) }));
  let domain = people.find((p) => p.domain)?.domain ?? await signalDomain(entity.name, entity.full, deps);
  for (const p of people) {
    if (p.email) continue;
    if (!domain && p.linkedin && !/^[A-Z][A-Z0-9&]{1,7}$/.test(entity.full.trim())) {
      // no website yet: Prospeo by the person's LinkedIn profile gives their verified email and the company's site
      const f = await (deps.prospeo ?? prospeoFind)("", "", "", undefined, { linkedin: p.linkedin }).catch(() => null);
      if (f?.domain && siteOf({ name: "", url: f.domain }, [entity.full])) domain = f.domain;
      if (f?.verified && domain && f.address.endsWith(`@${domain}`)) { p.email = { address: f.address, status: "verified", note: "found by Prospeo (verified)" }; continue; }
    }
    if (!domain) continue;
    const r = await findSureEmail({ name: p.name, domain, linkedin: p.linkedin }, deps.waterfall ?? {});
    p.email = r.email && isSureEmail(r.email) ? { address: r.email.address, status: r.email.status as "verified" | "observed", note: r.email.note } : null;
  }
  for (const p of people) p.domain = domain;
  if (row) await db.update(signalContacts).set({ people }).where(eq(signalContacts.entityKey, k));
  return { domain, people };
}
