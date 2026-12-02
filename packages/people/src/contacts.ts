import { toRegex, type Pack } from "@tell/config";

/** A known person at an account (from sources that carry identity by design, plan 9a). */
export interface Person {
  name: string;
  role: string | null;
  linkedin?: string | null;
  twitter?: string | null;
  source: string;
  sourceUrl?: string | null;
  /** past roles from people search (warm path: a shared past employer) */
  workHistory?: { company: string; title?: string; from?: string | null; to?: string | null }[] | null;
  /** best address from the email engine (plan 9b), with how sure we are */
  email?: { address: string; status: "observed" | "verified" | "likely" | "guessed" | "invalid"; note: string } | null;
}

export interface Contact {
  person: Person;
  /** other known people matching your personas at this account (shown under "Also reach") */
  others?: { persona: string; person: Person }[];
  /** the pack persona this person matched, or null when we fell back to the best available person */
  persona: string | null;
  /** why this person (shown in the digest) */
  note: string;
  /** a shared mailbox on the company's site (founders@, hello@), when one was seen */
  generic?: string | null;
  /** how you can reach them through people you know (pnpm network), strongest first */
  warm?: { kind: string; text: string }[];
}

/** The pack's rules on who is never a contact (buyers.yaml `never`, `only_listed`). */
export type ContactRules = Partial<Pick<Pack["icp"], "never_contact" | "only_listed">>;

/** May a person with this title be a contact at all? The employer part ("... at Acme") is not read. (pure) */
export function contactable(role: string | null | undefined, rules: ContactRules = {}): boolean {
  if (!role || !rules.never_contact?.length) return true;
  const title = role.replace(/\s+(at|@)\s+.*$/i, "");
  return !rules.never_contact.map(toRegex).some((r) => r.test(title));
}

/** Within a persona, prefer the commercial lead: CEO > founder > technical founder. */
function seniority(role: string | null): number {
  const r = role ?? "";
  let s = 0;
  if (/\b(ceo|chief executive)\b/i.test(r)) s += 3;
  if (/\b(founder|co-?founder)\b/i.test(r)) s += 1;
  if (/\b(cto|chief technology|technical|engineer(ing)?|scientist)\b/i.test(r)) s -= 2;
  return s;
}

/**
 * Pick who to reach out to at an account, following the pack's personas in order of preference,
 * restricted to personas meant for the account's size band. Falls back to the most senior known person, unless the
 * pack says `only_listed`; a title in `never_contact` is never picked.
 */
export function pickContact(known: Person[], personas: Pack["icp"]["personas"], sizeBand: string | null, preferred: string[] = [], rules: ContactRules = {}): Contact | null {
  const people = known.filter((x) => contactable(x.role, rules));
  if (people.length === 0) return null;
  // the personas who own this lead's problem (from its play) come first, whatever the company size
  const ordered = [...preferred.map((t) => personas.find((p) => p.title === t)).filter((p): p is Pack["icp"]["personas"][number] => !!p), ...personas.filter((p) => !preferred.includes(p.title))];
  for (const p of ordered) {
    if (!preferred.includes(p.title) && p.size_bands.length && sizeBand && !p.size_bands.includes(sizeBand)) continue;
    const rx = p.patterns.map(toRegex);
    const matches = people.filter((x) => x.role && rx.some((r) => r.test(x.role!)) && yearsFit(x, p.years)).sort((a, b) => seniority(b.role) - seniority(a.role));
    if (matches[0]) return { person: matches[0], persona: p.title, note: `${p.title}` };
  }
  if (rules.only_listed) return null;
  const best = [...people].sort((a, b) => seniority(b.role) - seniority(a.role))[0]!;
  return { person: best, persona: null, note: "no listed person matches your personas for this company size; best available" };
}

/** Years since the earliest dated role in a person's work history; null when no role has a start date. */
export function yearsOfExperience(p: Pick<Person, "workHistory">, now = new Date()): number | null {
  const starts = (p.workHistory ?? []).map((r) => (r.from ? Date.parse(r.from) : NaN)).filter((t) => Number.isFinite(t) && t <= now.getTime());
  return starts.length ? (now.getTime() - Math.min(...starts)) / (365.25 * 86_400_000) : null;
}

/** A buyer's years range; unknown experience always fits (people search rarely has a full history). */
function yearsFit(p: Person, years: { min: number; max: number } | undefined): boolean {
  if (!years) return true;
  const y = yearsOfExperience(p);
  return y == null || (y >= years.min && y <= years.max);
}

export const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

/**
 * For personas nobody is known for yet: a LinkedIn people-search link you open yourself (nothing is scraped).
 * Only personas meant for this company size, excluding the one the named contact already covers.
 */
export function personaSearchLinks(personas: Pack["icp"]["personas"], sizeBand: string | null, company: string, contact: Contact | null): { persona: string; url: string }[] {
  const named = new Set([contact?.persona, ...(contact?.others ?? []).map((o) => o.persona)].filter(Boolean));
  return personas
    .filter((p) => !(p.size_bands.length && sizeBand && !p.size_bands.includes(sizeBand)))
    .filter((p) => !named.has(p.title))
    .map((p) => {
      const term = p.search ?? p.title.split("/")[0]!.trim();
      return { persona: p.title, url: `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(`${term} ${company}`)}` };
    });
}

const normCo = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9 ]+/g, " ").replace(/\b(inc|llc|ltd|limited|gmbh|corp|co|hq|labs?|technologies|tech|ai|io|app)\b/g, " ").replace(/\s+/g, " ").trim();

/**
 * Accept a people-search hit only if it is clearly this persona at this company *now* (never guess):
 * one of the person's current roles (no end date) is at this company and its title matches the persona.
 * People who have left the company are rejected even if their old title matches.
 */
/** The same company by name (normalised) or by the domain's label: never a fuzzy match. A one-word name ("Proseware")
 *  is shared by many companies worldwide, so it counts only when the website is that word too (proseware.example, not
 *  proseware-steels.example.in: a founder "at Proseware" may be anywhere). */
export function isSameCompany(name: string, company: string, domain: string): boolean {
  const co = normCo(company), n = normCo(name);
  const label = domain.split(".")[0]!.toLowerCase().replace(/-/g, "");
  if (label.length >= 4 && n.replace(/ /g, "") === label) return true;
  if (co.length < 3 || n !== co) return false;
  // name-to-name checks (your network's past employers) have no website to hold a one-word name to
  if (!domain) return true;
  const words = company.toLowerCase().normalize("NFKD").replace(/[^a-z0-9 ]+/g, " ").replace(/\b(inc|llc|ltd|limited|gmbh|corp|co|pvt|private|plc)\b/g, " ").trim().split(/\s+/).filter(Boolean);
  return words.length >= 2 || co.replace(/ /g, "") === label;
}

/** The company a free-text title names ("Founder | Studio Harbor Design", "CEO at Acme", "VP Sales @ Acme"), if any (pure). */
export function companyInTitle(title: string): string | null {
  const m = title.match(/(?:\s+at\s+|\s*@\s*|\s+[|·–—-]\s+)([^|·–—@,]+?)\s*$/i);
  return m?.[1]?.trim() || null;
}

/** A person found by the company's domain (Hunter's domain search) whose title names a company: it must be this one
 *  (a "Founder | Studio Harbor Design" found for harbor-design.example is someone else). No company named = accepted. */
export function titleFitsCompany(title: string, company: string, domain: string): boolean {
  const named = companyInTitle(title);
  return !named || isSameCompany(named, company, domain);
}

const GTM_LEADER = /\b(head of (sales|growth|marketing|revenue|gtm|go[- ]to[- ]market)|vp,? (of )?(sales|marketing|growth|revenue)|chief (revenue|marketing|growth) officer|cro|cmo|(director|head) of (demand gen|partnerships)|director of (sales|marketing|growth))\b/i;
type HitRole = { title: string; company: string; current: boolean; from?: string | null; to?: string | null };

/**
 * People-search facts about this company (#6, #7): a GTM leader who started in the last 90 days (they buy in their
 * first months), and someone in an ops role who left in the last 180 days (a gap). Exported for tests.
 */
export function peopleEvents(hit: { url: string; roles: HitRole[] }, company: string, domain: string, opsPatterns: RegExp[], now: Date, leaderPatterns: RegExp[] = []): { type: "new_gtm_leader" | "ops_person_left"; quote: string; url: string; observedAt: Date }[] {
  const isLeader = (t: string) => (leaderPatterns.length ? leaderPatterns.some((p) => p.test(t)) : GTM_LEADER.test(t));
  const out: { type: "new_gtm_leader" | "ops_person_left"; quote: string; url: string; observedAt: Date }[] = [];
  const days = (d: Date) => (now.getTime() - d.getTime()) / 86_400_000;
  const when = (d: Date) => d.toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
  for (const r of hit.roles.filter((x) => isSameCompany(x.company, company, domain))) {
    const from = r.from ? new Date(r.from) : null, to = r.to ? new Date(r.to) : null;
    if (r.current && from && !Number.isNaN(from.getTime()) && days(from) >= 0 && days(from) <= 90 && isLeader(r.title)) {
      out.push({ type: "new_gtm_leader", quote: `New ${r.title} since ${when(from)}`, url: hit.url, observedAt: from });
    }
    if (!r.current && to && !Number.isNaN(to.getTime()) && days(to) >= 0 && days(to) <= 180 && opsPatterns.some((p) => p.test(r.title))) {
      out.push({ type: "ops_person_left", quote: `${r.title} left in ${when(to)}`, url: hit.url, observedAt: to });
    }
  }
  return out;
}

export function acceptPeopleHit(
  hit: { name: string | null; url: string; roles: HitRole[] },
  company: string, domain: string, patterns: RegExp[],
): Person | null {
  if (!hit.name || !/^[\p{L}][\p{L}'.() -]{1,60}$/u.test(hit.name)) return null;
  const sameCompany = (name: string) => isSameCompany(name, company, domain);
  const role = hit.roles.find((r) => r.current && sameCompany(r.company) && patterns.some((p) => p.test(r.title)));
  if (!role) return null;
  const linkedin = /linkedin\.com\/in\//i.test(hit.url) ? hit.url : null;
  return { name: hit.name, role: `${role.title} at ${role.company}`.slice(0, 120), linkedin, twitter: null, source: "exa", sourceUrl: hit.url };
}
