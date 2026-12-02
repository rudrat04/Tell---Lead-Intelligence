import type { Pack } from "@tell/config";
import { fetchYcCompanyProfile, exaPeopleSearch, type YcCompanyProfile, type PeopleSearch } from "@tell/watchers";
import { toRegex } from "@tell/config";
import { applyPackIdentity } from "./scheduled.js";
import { pickContact, contactable, acceptPeopleHit, peopleEvents, type Contact, type Person } from "@tell/people";
import { getDb, people, peopleSearches, jobBoards, accounts, signals, and, eq, inArray, sql } from "@tell/db";

const DAY = 86_400_000;
export const PEOPLE_REFRESH_DAYS = 30;

/**
 * Contacts for the accounts going into the digest (plan section 9, people only; emails come later).
 * Source today: founders listed publicly on the company's YC page (fetched at most every 30 days, provenance stored).
 */
export async function contactsFor(
  accountIds: string[], pack: Pack,
  opts: { write?: boolean; search?: PeopleSearch | null; searchFor?: string[]; maxSearches?: number; preferred?: Map<string, string[]>;
    /** search only each account's preferred buyers (opportunity leads: the opportunity's buyers), so the budget reaches more accounts */
    onlyPreferred?: boolean } = {},
): Promise<Map<string, Contact | null>> {
  applyPackIdentity(pack);
  const out = new Map<string, Contact | null>();
  if (accountIds.length === 0) return out;
  const db = getDb();
  const write = opts.write !== false;

  const known = await db.select().from(people).where(inArray(people.accountId, accountIds));
  const byAccount = new Map<string, Person[]>();
  const freshYc = new Set<string>();
  for (const r of known) {
    const urls = (r.profileUrls ?? {}) as { linkedin?: string; twitter?: string };
    (byAccount.get(r.accountId) ?? byAccount.set(r.accountId, []).get(r.accountId)!).push({
      name: r.fullName, role: r.role, linkedin: urls.linkedin ?? null, twitter: urls.twitter ?? null, source: r.source, sourceUrl: r.sourceUrl,
      workHistory: (r.workHistory as { company: string }[] | null) ?? null,
    });
    if (r.source === "yc" && Date.now() - r.fetchedAt.getTime() < PEOPLE_REFRESH_DAYS * DAY) freshYc.add(r.accountId);
  }

  const slugs = await db.select({ a: jobBoards.accountId, slug: jobBoards.slug }).from(jobBoards)
    .where(and(eq(jobBoards.source, "yc"), inArray(jobBoards.accountId, accountIds)));
  const acctRows = await db.select({ id: accounts.id, size: accounts.sizeBand, name: accounts.name, domain: accounts.domain }).from(accounts).where(inArray(accounts.id, accountIds));
  const sizes = new Map(acctRows.map((r) => [r.id, r.size]));

  for (const { a, slug } of slugs) {
    if (freshYc.has(a)) continue;
    try {
      const prof = await fetchYcCompanyProfile(slug);
      const founders = prof.founders.filter((f) => f.active);
      const list = byAccount.get(a)?.filter((p) => p.source !== "yc") ?? [];
      for (const f of founders) list.push({ name: f.name, role: f.title, linkedin: f.linkedin, twitter: f.twitter, source: "yc", sourceUrl: prof.url });
      byAccount.set(a, list);
      if (write) await saveYcFounders(a, prof);
    } catch {
      /* page unavailable: use what we already have */
    }
  }

  // People search (Exa people index) for personas nobody is known for yet, on the accounts going out today.
  // Cached per account + persona for PEOPLE_REFRESH_DAYS; capped per run to stay inside the free tier.
  const search = opts.search === undefined ? (process.env.EXA_API_KEY ? exaPeopleSearch() : null) : opts.search;
  if (search) {
    let budget = opts.maxSearches ?? 40;
    const opsRx = pack.roles.core.map(toRegex);
    const leaderRx = pack.roles.leaders.map(toRegex);
    const targets = new Set(opts.searchFor ?? accountIds);
    const memo = new Set((await db.select({ a: peopleSearches.accountId, p: peopleSearches.persona }).from(peopleSearches)
      .where(and(inArray(peopleSearches.accountId, [...targets]), sql`${peopleSearches.searchedAt} > ${new Date(Date.now() - PEOPLE_REFRESH_DAYS * DAY)}`)))
      .map((r) => `${r.a}:${r.p}`));
    for (const acct of acctRows) {
      if (!targets.has(acct.id)) continue;
      const company = acct.name ?? acct.domain;
      const pref = opts.preferred?.get(acct.id) ?? [];
      const order = [...pref.map((t) => pack.icp.personas.find((p) => p.title === t)).filter((p): p is (typeof pack.icp.personas)[number] => !!p), ...(opts.onlyPreferred && pref.length ? [] : pack.icp.personas.filter((p) => !pref.includes(p.title)))];
      for (const persona of order) {
        if (budget <= 0) break;
        if (!pref.includes(persona.title) && persona.size_bands.length && acct.size && !persona.size_bands.includes(acct.size)) continue;
        const rx = persona.patterns.map(toRegex);
        const have = (byAccount.get(acct.id) ?? []).some((p) => p.role && contactable(p.role, pack.icp) && rx.some((r) => r.test(p.role!)));
        if (have || memo.has(`${acct.id}:${persona.title}`)) continue;
        budget--;
        let found: Person[] = [];
        try {
          const hits = await search.search(`${persona.search ?? persona.title.split("/")[0]!.trim()} at ${company}`, 5);
          found = hits.flatMap((h): Person[] => {
            const p = acceptPeopleHit(h, company, acct.domain, rx);
            return p && contactable(p.role, pack.icp) ? [{ ...p, workHistory: h.roles.map((r) => ({ title: r.title, company: r.company, from: r.from ?? null, to: r.to ?? null })) }] : [];
          })
            // (one person can come back twice, e.g. under two profile links: one row per name, or the insert fails)
            .filter((p, i, all) => all.findIndex((q) => q.name === p.name) === i).slice(0, 3);
          // dated roles in the same results: a new GTM leader, or an ops person who left (only types the pack defines)
          const evs = hits.flatMap((h) => peopleEvents(h, company, acct.domain, opsRx, new Date(), leaderRx)).filter((e) => pack.signals.signals[e.type]);
          if (write && evs.length) {
            const sp = pack.signals.signals;
            await db.insert(signals).values(evs.map((e) => ({ accountId: acct.id, class: sp[e.type]!.class, type: e.type, strength: sp[e.type]!.strength,
              evidenceQuote: e.quote.slice(0, 500), evidenceUrl: `${e.url}#${e.type}`, observedAt: e.observedAt, halfLifeDays: sp[e.type]!.half_life_days })))
              .onConflictDoNothing({ target: [signals.evidenceUrl, signals.type] });
          }
        } catch { /* provider down or out of credit: try again next run */ continue; }
        const list = byAccount.get(acct.id) ?? [];
        for (const f of found) if (!list.some((p) => p.name === f.name)) list.push(f);
        byAccount.set(acct.id, list);
        if (write) {
          if (found.length) {
            // (a save that fails costs this company its stored contact, never the whole run)
            await db.insert(people).values(found.map((f) => ({
              accountId: acct.id, fullName: f.name, role: f.role, source: "exa", confidence: 0.7, sourceUrl: f.sourceUrl,
              profileUrls: { linkedin: f.linkedin ?? undefined }, workHistory: f.workHistory ?? null, fetchedAt: new Date(),
            }))).onConflictDoUpdate({ target: [people.accountId, people.fullName, people.source], set: { role: sql`excluded.role`, workHistory: sql`excluded.work_history`, fetchedAt: sql`excluded.fetched_at` } }).catch(() => undefined);
          }
          await db.insert(peopleSearches).values({ accountId: acct.id, persona: persona.title, provider: "exa", found: found.length, searchedAt: new Date() })
            .onConflictDoUpdate({ target: [peopleSearches.accountId, peopleSearches.persona, peopleSearches.provider], set: { found: found.length, searchedAt: new Date() } });
        }
      }
    }
  }

  for (const id of accountIds) {
    const list = (byAccount.get(id) ?? []).filter((p) => contactable(p.role, pack.icp));
    // a past client of yours who just joined (champion_moved) is the contact, whatever their title
    const champion = list.find((p) => p.source === "network");
    const contact = champion
      ? { person: champion, persona: null, note: "your past client, new here" }
      : pickContact(list, pack.icp.personas, sizes.get(id) ?? null, opts.preferred?.get(id) ?? [], pack.icp);
    if (contact) contact.others = othersFor(contact, list, pack.icp.personas, opts.preferred?.get(id) ?? []);
    out.set(id, contact);
  }
  return out;
}

/** Everyone else worth reaching at the company, for "Also reach" (pure; exported for tests): people whose title matches
 *  one of your buyers, the lead's own buyers first, at most MAX_OTHERS, one row per name. When the first contact has
 *  no verified email, these are the next people to try. */
export const MAX_OTHERS = 3;
export function othersFor(contact: Contact, list: Person[], personas: Pack["icp"]["personas"], preferred: string[] = []): { persona: string; person: Person }[] {
  const ordered = [...preferred.map((t) => personas.find((p) => p.title === t)).filter((p): p is (typeof personas)[number] => !!p), ...personas.filter((p) => !preferred.includes(p.title))];
  const out: { persona: string; person: Person }[] = [];
  for (const p of ordered) {
    const rx = p.patterns.map(toRegex);
    for (const x of list) {
      if (out.length >= MAX_OTHERS) return out;
      if (x === contact.person || x.name === contact.person.name || out.some((o) => o.person.name === x.name)) continue;
      if (x.role && rx.some((r) => r.test(x.role!))) out.push({ persona: p.title, person: x });
    }
  }
  return out;
}

/** Store a YC page's active founders as people (provenance: the YC page). Shared with the weekly account watch. */
export async function saveYcFounders(accountId: string, prof: YcCompanyProfile): Promise<number> {
  const founders = prof.founders.filter((f) => f.active);
  if (!founders.length) return 0;
  await getDb().insert(people).values(founders.map((f) => ({
    accountId, fullName: f.name, role: f.title, source: "yc", confidence: 0.95, sourceUrl: prof.url,
    profileUrls: { linkedin: f.linkedin ?? undefined, twitter: f.twitter ?? undefined }, fetchedAt: new Date(),
  }))).onConflictDoUpdate({
    target: [people.accountId, people.fullName, people.source],
    set: { role: sql`excluded.role`, profileUrls: sql`excluded.profile_urls`, sourceUrl: sql`excluded.source_url`, fetchedAt: sql`excluded.fetched_at` },
  });
  return founders.length;
}
