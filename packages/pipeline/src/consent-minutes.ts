import { createHash } from "node:crypto";
import { inScope, type Pack, type OpportunityDef } from "@tell/config";
import { getDb, marketEvents, companySeeds, and, eq, inArray, sql } from "@tell/db";
import { mpcbMinutes, readMinutes, consentItems, plantConsents, renewalConsents, isSourceEnabled, type ConsentItem, type MinutesLink } from "@tell/watchers";

/**
 * Pollution-board consent minutes as signals (watchers/spcb.ts; MPCB only, policy.ts `mpcb_consents`). Each approved
 * Consent to Establish (new plant or expansion) or first Consent to Operate is an event of the opportunity
 * "public_consents" (added to the pack in code, like your imported tenders): a signals collector with no roster, its
 * events routed to the businesses that supply what the plant must buy (ETP, boilers, DG sets, cranes, PEB ...) by the
 * fact-check's needs. The fact-check reads the row's own text (`facts.text`), never the PDF again. The unit that got
 * the consent is the event company, never the lead.
 *
 * MPCB posts minutes months after the meeting (30 Nov 2026: the newest CAC minutes are from 23 Jan 2026), so the event
 * date is the meeting's and events live MAX_AGE_DAYS (a CTE is valid until commissioning or 5 years): they rank on
 * need and fit, not on timing, and never look fresher than they are.
 */

export const CONSENT_OPP = "public_consents";
/** renewals of running plants' consents (MPCB, KSPCB): service, AMC and O&M signals (feeds.consent_renewals) */
export const RENEWAL_OPP = "consent_renewals";
const DAY = 86_400_000;
/** a CTE stands until commissioning or five years; purchases run through construction, so a year-old consent still counts */
export const MAX_AGE_DAYS = 400;
const SEEN = "mpcb_minutes";

/** The pack with the consent-minutes opportunity (pure): a signals collector with no roster, like imported tenders. */
export function withConsentEvents(pack: Pack): Pack {
  if (pack.opportunities.opportunities[CONSENT_OPP]) return pack;
  const op = { kind: "signals", label: "Pollution board consents (MPCB minutes)", buyers: [], angle: "A plant just got its pollution-board consent to be built or to start running: what it must buy now.", follow: "",
    refresh_days: 7, max_age_days: MAX_AGE_DAYS, beneficiary_regions: [], keywords: [], verify: true, types: [], entity_segments: [], entity_regions: [] } as unknown as OpportunityDef;
  return { ...pack, opportunities: { ...pack.opportunities, opportunities: { ...pack.opportunities.opportunities, [CONSENT_OPP]: op } } };
}

const KIND_LABEL: Record<NonNullable<ConsentItem["kind"]>, string> = {
  establish: "Consent to Establish (a new unit)",
  establish_expansion: "Consent to Establish for an expansion",
  first_operate: "first Consent to Operate (the unit or expansion is commissioned)",
};
const fmtDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** The text the fact-check reads (pure; exported for tests): what the record is, then the row as printed. */
export function consentText(x: ConsentItem, m: MinutesLink): string {
  return [`Maharashtra Pollution Control Board, ${m.committee} meeting of ${fmtDay(m.date)}: ${x.name} was granted a ${KIND_LABEL[x.kind!]}.`,
    `Application: MPCB-CONSENT-${x.appNo}`, `Consent granted: ${x.consent}`, "Country: India", "State: Maharashtra",
    `Minutes, as printed: ${x.text}`, "Source: the board's published meeting minutes (PDF)."].join("\n");
}

/** The DG set size a consent row prints ("D.G. Set of 2 x 500 KVA", "DG sets: 750 kVA"), as "2 x 500 kVA" (pure;
 *  exported for tests): electrical and DG suppliers size the job from it. Null when the row names none. */
export function dgKva(text: string): string | null {
  const m = text.match(/\bD\.?\s?G\.?(?:\s*sets?)?[^.;]{0,80}?(?:(\d{1,2})\s*(?:x|×|nos?\.?\s*(?:of|x)?)\s*)?(\d{2,5}(?:\.\d+)?)\s*K\.?V\.?A\b/i);
  return m ? `${m[1] ? `${m[1]} x ` : ""}${m[2]} kVA` : null;
}

/** One event row per consent (pure; exported for tests). The URL is the minutes PDF with the application number as
 *  its fragment: one URL per event (the fact-check caches per URL) that still opens the record. */
export function consentEvents(items: ConsentItem[], m: MinutesLink, now: Date) {
  const at = new Date(`${m.date}T00:00:00Z`);
  return plantConsents(items).map((x) => { const dg = dgKva(x.text); return {
    opportunity: CONSENT_OPP, key: `mpcb:${x.appNo}`, entityName: x.name, entityKey: x.name.toLowerCase().replace(/[^a-z0-9]+/g, ""), owner: "Maharashtra Pollution Control Board",
    quote: `${x.name}: ${x.consent.slice(0, 120)}${dg ? `; DG set ${dg}` : ""} (MPCB ${m.committee}, ${fmtDay(m.date)})`, url: `${m.url}#MPCB-CONSENT-${x.appNo}`,
    eventDate: at > now ? now : at, facts: { region: "India", state: "Maharashtra", text: consentText(x, m), source: "mpcb_minutes", kind: x.kind, appNo: x.appNo, ...(dg ? { dgKva: dg } : {}) }, firstSeenAt: now, lastSeenAt: now,
  }; });
}

/** One event row per approved renewal (pure; exported for tests): opportunity `consent_renewals`. */
export function renewalEvents(items: ConsentItem[], m: MinutesLink, now: Date) {
  const at = new Date(`${m.date}T00:00:00Z`);
  return renewalConsents(items).map((x) => ({
    opportunity: RENEWAL_OPP, key: `mpcb-r:${x.appNo}`, entityName: x.name, entityKey: x.name.toLowerCase().replace(/[^a-z0-9]+/g, ""), owner: "Maharashtra Pollution Control Board",
    quote: `${x.name}: ${x.consent.slice(0, 120)} (MPCB ${m.committee}, ${fmtDay(m.date)})`, url: `${m.url}#MPCB-RENEWAL-${x.appNo}`, eventDate: at > now ? now : at,
    facts: { region: "India", state: "Maharashtra", text: [`Maharashtra Pollution Control Board, ${m.committee} meeting of ${fmtDay(m.date)}: ${x.name} had its consent to operate renewed: the unit is running.`, `Consent granted: ${x.consent}`, "Country: India", "State: Maharashtra", `Minutes, as printed: ${x.text}`, "Source: the board's published meeting minutes (PDF)."].join("\n"), source: "mpcb_minutes", kind: "renewal", appNo: x.appNo },
    firstSeenAt: now, lastSeenAt: now,
  }));
}

/** Minutes worth reading (pure): not read before, meeting within MAX_AGE_DAYS, newest first, at most `max`. */
export function minutesDue(links: MinutesLink[], seen: Set<string>, now: Date, max: number): MinutesLink[] {
  return links.filter((l) => !seen.has(l.url) && now.getTime() - Date.parse(`${l.date}T00:00:00Z`) <= MAX_AGE_DAYS * DAY)
    .sort((a, b) => b.date.localeCompare(a.date)).slice(0, max);
}

export interface ConsentDeps { list?: () => Promise<MinutesLink[]>; read?: (url: string) => Promise<{ text: string } | null> }
export interface ConsentResult { status: "ok" | "skipped"; reason?: string; minutes: number; rows: number; events: number; failed: number }

/**
 * Read the new minutes (CONSENT_MINUTES_PER_RUN, default 2 PDFs a run, each logged once in company_seeds
 * `mpcb_minutes`) and store their plant consents as events. Events are facts: written on dry runs too (`write`).
 * Skipped when the source is off in policy.ts or India is not a working region. Counts only.
 */
export async function runConsentMinutes(pack: Pack, opts: { now?: Date; write?: boolean; deps?: ConsentDeps } = {}): Promise<ConsentResult> {
  const now = opts.now ?? new Date(), none = { minutes: 0, rows: 0, events: 0, failed: 0 };
  if (!isSourceEnabled("mpcb_consents")) return { status: "skipped", reason: "off in policy.ts", ...none };
  if (!inScope(pack.meta.regions, ["India"])) return { status: "skipped", reason: "India is not a working region", ...none };
  if (process.env.CONSENT_MINUTES === "off") return { status: "skipped", reason: "CONSENT_MINUTES=off", ...none };
  const links = await (opts.deps?.list ?? mpcbMinutes)().catch(() => [] as MinutesLink[]);
  if (!links.length) return { status: "ok", ...none };
  const db = getDb();
  const seen = new Set((await db.select({ id: companySeeds.sourceId }).from(companySeeds)
    .where(and(eq(companySeeds.source, SEEN), inArray(companySeeds.sourceId, links.map((l) => hashUrl(l.url)))))).map((r) => r.id));
  const due = minutesDue(links, new Set(links.filter((l) => seen.has(hashUrl(l.url))).map((l) => l.url)), now, Number(process.env.CONSENT_MINUTES_PER_RUN ?? 2));
  const out = { ...none };
  for (const m of due) {
    const pdf = await (opts.deps?.read ?? readMinutes)(m.url).catch(() => null);
    if (!pdf) { out.failed++; continue; }
    const items = consentItems(pdf.text), evs = [...consentEvents(items, m, now), ...(pack.opportunities.feeds?.consent_renewals?.enabled ? renewalEvents(items, m, now) : [])];
    out.minutes++; out.rows += items.length; out.events += evs.length;
    if (opts.write === false) continue;
    for (const e of evs) await db.insert(marketEvents).values(e)
      .onConflictDoUpdate({ target: [marketEvents.opportunity, marketEvents.key], set: { lastSeenAt: now, quote: sql`excluded.quote`, facts: sql`excluded.facts` } });
    await db.insert(companySeeds).values({ source: SEEN, sourceId: hashUrl(m.url), domain: null, fitPass: evs.length > 0, reason: `${evs.length} consents`, siteCheckedAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: [companySeeds.source, companySeeds.sourceId], set: { reason: sql`excluded.reason`, updatedAt: now } });
  }
  return { status: "ok", ...out };
}
const hashUrl = (u: string) => createHash("sha1").update(u).digest("hex").slice(0, 20);
