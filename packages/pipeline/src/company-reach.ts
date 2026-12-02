/**
 * Reaching a company nobody is named at (opportunity leads, Nov 26 2026). Two steps, both capped:
 *
 * 1. People from Google results for public LinkedIn profiles (`serperPeople`): one Serper search a company,
 *    `"<company>" (director OR founder OR ...) site:linkedin.com/in`, read from the result TITLES only ("Ravi Sen -
 *    Managing Director - Contoso Solar Pvt Ltd | LinkedIn"); LinkedIn itself is never fetched. A person counts only
 *    when the title names this company (`worksAt`) and their role matches one of your buyers. Indian SMEs (EPC, solar,
 *    process equipment) are thin in Exa's people index; their directors still have public profiles.
 * 2. The company's own way in (`companyReach`): the shared inbox published on its site (sales@, info@, enquiry@) and a
 *    phone number (tel: links and labelled numbers on its own pages; Google Maps through Serper places when the site
 *    lists none, accepted only when the place's website is the company's domain). Shown on the lead as "company:"
 *    next to the people, never as a person: the buyer part of the score is unchanged.
 */
import { createHash } from "node:crypto";
import { toRegex, type Pack, capOf } from "@tell/config";
import { worksAt } from "@tell/intel";
import { extractAddresses, pickContact, contactable, type Contact, type Person } from "@tell/people";
import { fetchSitePages, serperPlaces, type SearchHit } from "@tell/watchers";
import { getDb, accounts, people, peopleSearches, domainMail, suppressionList, and, eq, inArray, sql } from "@tell/db";
import { neonUsage, type UsageStore } from "./usage.js";
import { othersFor } from "./contacts.js";

const DAY = 86_400_000;
const REFRESH_DAYS = 30;
const SOURCE = "serper-linkedin";

// ------------------------------------------------------------------------------------------------ pure parts

const SENIOR = "director OR founder OR \"managing director\" OR CEO OR owner OR partner OR \"head of\"";
/** The Google query for a company's people on LinkedIn; `titles` = the pack's `people_query` (pure; exported for tests). */
export const peopleQuery = (company: string, titles: string = SENIOR) => `"${company.replace(/"/g, "")}" (${titles}) site:linkedin.com/in`;
/** The cache key of a search: a new `people_query` searches companies again (pure). */
const queryKey = (titles: string | undefined) => (titles ? `q:${createHash("sha256").update(titles).digest("hex").slice(0, 8)}` : "*");

/** A LinkedIn profile result -> name, role, company (pure; exported for tests). Titles read "Name - Role - Company |
 *  LinkedIn" or "Name - Company | LinkedIn"; anything else (posts, company pages, directories) is no person. */
export function parseProfileHit(h: Pick<SearchHit, "title" | "link">): { name: string; role: string | null; company: string; linkedin: string } | null {
  if (!/^https?:\/\/([a-z]{2,3}\.)?(www\.)?linkedin\.com\/in\/[^/?#]+/i.test(h.link)) return null;
  const t = h.title.replace(/\s*[|·]\s*LinkedIn.*$/i, "").replace(/\s*\.\.\.$/, "").trim();
  const parts = t.split(/\s+[-–—]\s+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const name = parts[0]!;
  // a name is 2-4 words of letters (no "Jobs", no numbers, no company words)
  if (!/^[\p{L}.'’]+( [\p{L}.'’]+){1,3}$/u.test(name) || /\b(jobs?|hiring|careers?|pvt|ltd|limited|llp|inc)\b/i.test(name)) return null;
  const company = parts.length >= 3 ? parts.slice(2).join(" - ") : parts[1]!;
  const role = parts.length >= 3 ? parts[1]! : null;
  return { name, role, company, linkedin: h.link.replace(/[?#].*$/, "") };
}

/** People for one company from its profile results (pure; exported for tests): this company only, a buyer's title. */
export function profilePeople(hits: Pick<SearchHit, "title" | "link">[], company: string, pack: Pick<Pack, "icp">): Person[] {
  const rx = pack.icp.personas.flatMap((p) => p.patterns.map(toRegex));
  const out: Person[] = [];
  for (const h of hits) {
    const p = parseProfileHit(h);
    if (!p || !p.role || !contactable(p.role, pack.icp) || !worksAt(p.company, company) || !rx.some((r) => r.test(p.role!))) continue;
    if (out.some((o) => o.name.toLowerCase() === p.name.toLowerCase())) continue;
    out.push({ name: p.name, role: `${p.role} at ${p.company}`, linkedin: p.linkedin, source: SOURCE });
  }
  return out;
}

/** The best shared inbox to write to (pure; exported for tests): sales / enquiry first, then info / contact. */
export function pickInbox(addresses: string[], domain: string): string | null {
  const rank = ["sales", "enquiry", "enquiries", "inquiry", "business", "bd", "marketing", "info", "contact", "hello", "office", "mail"];
  const d = domain.toLowerCase();
  const score = (a: string) => { const i = rank.indexOf(a.split("@")[0]!.toLowerCase()); return i < 0 ? 99 : i; };
  return addresses.filter((a) => a.toLowerCase().endsWith(`@${d}`) && score(a) < 99).sort((a, b) => score(a) - score(b))[0] ?? null;
}

/** A phone number in a common shape: "+91 98200 12345", "022-2345 6789" (pure; exported for tests). India: 10 digits
 *  (mobile starting 6-9, or STD code + number) after an optional +91 / 0; elsewhere a +country number from a tel:
 *  link only. Toll-free 1800 numbers count. */
export function normPhone(raw: string): string | null {
  const plus = raw.trim().startsWith("+");
  let d = raw.replace(/[^\d]/g, "");
  if (plus && d.startsWith("91")) d = d.slice(2);
  else if (!plus && d.length === 11 && d.startsWith("0")) d = d.slice(1);
  else if (!plus && d.length === 12 && d.startsWith("91")) d = d.slice(2);
  if (/^1800\d{6,7}$/.test(d)) return `${d.slice(0, 4)} ${d.slice(4)}`;
  if (d.length === 10 && /^[1-9]/.test(d)) return /^[6-9]/.test(d) ? `+91 ${d.slice(0, 5)} ${d.slice(5)}` : `+91 ${d}`;
  if (plus && d.length >= 8 && d.length <= 15 && !raw.replace(/\s/g, "").startsWith("+91")) return `+${d}`;
  return null;
}

/** Phone numbers on a company's own page (pure; exported for tests): tel: links first, then numbers written next to
 *  "phone / call / tel / mobile / contact" (never a GSTIN, CIN, PIN code or order number: those aren't labelled so,
 *  and a bare long digit run is never read as a phone). */
export function extractPhones(html: string): string[] {
  const out: string[] = [];
  const add = (p: string | null) => { if (p && !out.includes(p)) out.push(p); };
  for (const m of html.matchAll(/href=["']tel:([^"']+)["']/gi)) add(normPhone(decodeURIComponent(m[1]!)));
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/\s+/g, " ");
  const rx = /\b(?:phone|ph|tel|telephone|call(?: us)?|mobile|mob|contact(?: no| number)?|helpline|whatsapp)\b\.?\s*(?:no\.?|number)?\s*[:\-–]?\s*((?:\+?\d[\d\s\-().]{8,18}\d))/gi;
  for (const m of text.matchAll(rx)) add(normPhone(m[1]!));
  return out.slice(0, 3);
}

/** How to reach a company when nobody there is named (or nobody has a sure email). */
export interface CompanyReach { email: string | null; emailUrl: string | null; phone: string | null; phoneSource: string | null }
/** "sales@contoso.test · +91 98200 12345 (Google Maps)" (pure; exported for tests). */
export const reachText = (r: CompanyReach | null | undefined) => (r ? [r.email, r.phone && `${r.phone}${r.phoneSource === "maps" ? " (Google Maps)" : ""}`].filter(Boolean).join(" · ") : "");

// ------------------------------------------------------------------------------------------------ people search

/**
 * Contacts for leads nobody is known at, from Google results for public LinkedIn profiles. One Serper search a company
 * (cached `REFRESH_DAYS` in people_searches, provider "serper-linkedin"), `SERPER_PEOPLE_PER_RUN` (5) a run and
 * `SERPER_PEOPLE_PER_DAY` (10) a day (usage_daily "serper_people", counted before the call). Mutates `contacts`.
 */
export async function serperPeople(
  contacts: Map<string, Contact | null>, targets: string[], pack: Pack,
  opts: { write?: boolean; search?: (q: string) => Promise<SearchHit[]>; max?: number; preferred?: Map<string, string[]>; usage?: UsageStore } = {},
): Promise<{ looked: number; found: number; skipped?: string }> {
  const key = process.env.SERPER_API_KEY;
  if (!key && !opts.search) return { looked: 0, found: 0, skipped: "SERPER_API_KEY not set" };
  const todo = targets.filter((id) => !contacts.get(id));
  if (!todo.length) return { looked: 0, found: 0 };
  const write = opts.write !== false, usage = opts.usage ?? neonUsage(), cap = capOf("SERPER_PEOPLE_PER_DAY");
  const search = opts.search ?? (async (q: string) => {
    // no date filter: a profile is as good as its current title, however old the page
    const res = await fetch("https://google.serper.dev/search", { method: "POST", headers: { "x-api-key": key!, "content-type": "application/json" }, body: JSON.stringify({ q, num: 10, gl: "in", hl: "en" }), signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`serper ${res.status}`);
    return ((await res.json()) as { organic?: SearchHit[] }).organic ?? [];
  });
  const db = getDb();
  const recent = new Set((await db.select({ a: peopleSearches.accountId }).from(peopleSearches).where(and(
    inArray(peopleSearches.accountId, todo), eq(peopleSearches.provider, SOURCE), eq(peopleSearches.persona, queryKey(pack.icp.people_query)), sql`${peopleSearches.searchedAt} > ${new Date(Date.now() - REFRESH_DAYS * DAY)}`,
  ))).map((r) => r.a));
  const accts = await db.select({ id: accounts.id, domain: accounts.domain, size: accounts.sizeBand, name: accounts.name }).from(accounts).where(inArray(accounts.id, todo));
  let budget = opts.max ?? capOf("SERPER_PEOPLE_PER_RUN"), looked = 0, found = 0;
  for (const a of accts) {
    if (recent.has(a.id) || budget <= 0 || !a.name) continue;
    if ((await usage.spentToday("serper_people")) >= cap) return { looked, found, skipped: "daily cap reached" };
    await usage.addSpend("serper_people", 1, cap);
    budget--; looked++;
    const hits = await search(peopleQuery(a.name, pack.icp.people_query)).catch(() => null);
    if (!hits) continue; // down: try again next run
    const list = profilePeople(hits, a.name, pack);
    if (write) {
      for (const p of list) {
        await db.insert(people).values({ accountId: a.id, fullName: p.name, role: p.role, source: SOURCE, confidence: 0.6, profileUrls: { linkedin: p.linkedin ?? undefined }, fetchedAt: new Date() })
          .onConflictDoUpdate({ target: [people.accountId, people.fullName, people.source], set: { role: sql`excluded.role`, fetchedAt: sql`excluded.fetched_at` } }).catch(() => undefined);
      }
      await db.insert(peopleSearches).values({ accountId: a.id, persona: queryKey(pack.icp.people_query), provider: SOURCE, found: list.length, searchedAt: new Date() })
        .onConflictDoUpdate({ target: [peopleSearches.accountId, peopleSearches.persona, peopleSearches.provider], set: { found: list.length, searchedAt: new Date() } });
    }
    const c = pickContact(list, pack.icp.personas, a.size, opts.preferred?.get(a.id) ?? [], pack.icp);
    if (c) { c.others = othersFor(c, list, pack.icp.personas, opts.preferred?.get(a.id) ?? []); contacts.set(a.id, c); found++; }
  }
  return { looked, found };
}

// ------------------------------------------------------------------------------------------------ company inbox + phone

/** Fetchers, swappable in tests. */
export interface ReachDeps { pages?: typeof fetchSitePages; places?: (q: string) => Promise<{ website: string | null; phone?: string | null }[]> }

const sameSite = (website: string | null, domain: string) => {
  if (!website) return false;
  try { const h = new URL(/^https?:/.test(website) ? website : `https://${website}`).hostname.replace(/^www\./, "").toLowerCase(); return h === domain || h.endsWith(`.${domain}`); } catch { return false; }
};

/**
 * The company's own inbox and phone for each account in `ids` (cached in domain_mail for REFRESH_DAYS, so a company
 * is read once a month). Its own pages first (robots.txt respected: /, /contact, /about, ...), `COMPANY_REACH_PER_RUN`
 * (15) companies read a run; Serper places for the phone when the site lists none, `COMPANY_PHONE_PER_DAY` (10)
 * (usage_daily "serper_places_phone"), kept only when the place's website is this domain. Suppressed addresses and
 * domains are never shown.
 */
export async function companyReach(ids: string[], opts: { write?: boolean; deps?: ReachDeps; usage?: UsageStore; max?: number; deadlineMs?: number } = {}): Promise<Map<string, CompanyReach>> {
  const out = new Map<string, CompanyReach>();
  if (!ids.length) return out;
  const write = opts.write !== false, usage = opts.usage ?? neonUsage(), db = getDb();
  const pages = opts.deps?.pages ?? fetchSitePages;
  const key = process.env.SERPER_API_KEY;
  const places = opts.deps?.places ?? (key ? (q: string) => serperPlaces(key, q, "in") : null);
  const accts = await db.select({ id: accounts.id, domain: accounts.domain, name: accounts.name, region: accounts.region }).from(accounts).where(inArray(accounts.id, ids));
  const cached = new Map((await db.select().from(domainMail).where(inArray(domainMail.domain, accts.map((a) => a.domain)))).map((r) => [r.domain, r]));
  const sup = await db.select({ d: suppressionList.domain, h: suppressionList.hashedEmail }).from(suppressionList);
  const blocked = new Set(sup.map((r) => r.d).filter(Boolean));
  const hashes = new Set(sup.map((r) => r.h).filter(Boolean));
  const forgotten = (addr: string | null) => !!addr && hashes.has(createHash("sha256").update(addr.trim().toLowerCase()).digest("hex"));
  const phoneCap = capOf("COMPANY_PHONE_PER_DAY");
  let budget = opts.max ?? capOf("COMPANY_REACH_PER_RUN");
  const deadline = Date.now() + (opts.deadlineMs ?? 3 * 60_000);
  for (const a of accts) {
    if (blocked.has(a.domain)) continue;
    const c0 = cached.get(a.domain);
    if (c0?.reachCheckedAt && Date.now() - c0.reachCheckedAt.getTime() < REFRESH_DAYS * DAY) {
      const e0 = forgotten(c0.genericAddress) ? null : c0.genericAddress;
      if (e0 || c0.phone) out.set(a.id, { email: e0, emailUrl: e0 ? `https://${a.domain}/` : null, phone: c0.phone, phoneSource: c0.phoneSource });
      continue;
    }
    if (budget-- <= 0 || Date.now() > deadline) continue;
    let email: string | null = null, emailUrl: string | null = null, phone: string | null = null, phoneSource: string | null = null;
    try {
      for (const pg of await pages(a.domain)) {
        const inbox: string | null = email ? null : pickInbox(extractAddresses(pg.text, a.domain), a.domain);
        if (inbox) { email = inbox; emailUrl = pg.url; }
        if (!phone) { const ph = extractPhones(pg.text)[0]; if (ph) { phone = ph; phoneSource = pg.url; } }
      }
    } catch { /* unreachable: Maps may still know it */ }
    if (!phone && places && a.name && (await usage.spentToday("serper_places_phone")) < phoneCap) {
      await usage.addSpend("serper_places_phone", 1, phoneCap);
      const hit = (await places(a.name).catch(() => [])).find((p) => sameSite(p.website, a.domain) && p.phone);
      const ph = hit?.phone ? normPhone(hit.phone) : null;
      if (ph) { phone = ph; phoneSource = "maps"; }
    }
    email ??= c0?.genericAddress ?? null;
    if (forgotten(email)) email = null;
    if (email || phone) out.set(a.id, { email, emailUrl, phone, phoneSource });
    if (write) {
      const set = { phone, phoneSource, reachCheckedAt: new Date(), ...(email ? { genericAddress: email } : {}) };
      await db.insert(domainMail).values({ domain: a.domain, ...set }).onConflictDoUpdate({ target: domainMail.domain, set }).catch(() => undefined);
    }
  }
  return out;
}
