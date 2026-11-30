import { createHash } from "node:crypto";
import { inScope, toRegex, type Pack, type OpportunityDef } from "@tell/config";
import { getDb, marketEvents, companySeeds, and, eq, inArray, sql } from "@tell/db";
import { fdaLetterRows, fdaLetter, drugLetter, cpppTenders, drugAlertsFor, firmsOn, companyFromHeadline, companyKey, isSourceEnabled, type LetterRow, type Letter, type CpppRow, type AlertLink, type AlertFirm } from "@tell/watchers";
import { withTenderImports, storeTenders, tenderFrom, type TenderRow } from "./tender-import.js";
import { withConsentEvents, RENEWAL_OPP, CONSENT_OPP, MAX_AGE_DAYS as CONSENT_MAX_AGE } from "./consent-minutes.js";

/**
 * Free feeds (Dec 1 2026), each added to the pack in code as a signals collector with no roster, like imported tenders
 * and the pollution-board consents: their events reach the businesses that sell what each one needs through the
 * fact-check's needs (crossEvents / trades). The company in the record is the event company, never the lead.
 *   alert_mail   alert emails you subscribed to (Google Alerts, job alerts), read by deliver/alert-mail.ts
 *   fda_letters  US FDA warning letters to drug sites in the working regions (watchers/fda-letters.ts)
 *   CPPP         tenders GeM republishes (watchers/cppp.ts), stored as tenders (`import_tenders`, like your exports)
 * Each is off unless `opportunities.feeds.<name>.enabled` and its policy.ts entry are on. Counts only.
 */

export const ALERT_OPP = "alert_mail";
export const FDA_OPP = "fda_letters";
export const IMPORT_ALERT_OPP = "fda_import_alerts";
/** headlines found by client briefs (pipeline/brief.ts): stored as signals, routed by their needs like news */
export const BRIEF_OPP = "brief_search";
const DAY = 86_400_000;
const FDA_SEEN = "fda_letters";

/** A signals collector with no roster (pure): every field the ranking reads is set (it isn't built by the schema). */
export function feedOpp(label: string, angle: string, maxAgeDays: number, target: { roster?: string; implies?: Pack["opportunities"]["feeds"]["fda_letters"]["implies"]; buyers?: string[] } = {}): OpportunityDef {
  return { kind: "signals", label, buyers: target.buyers ?? [], angle, follow: "", refresh_days: 7, max_age_days: maxAgeDays, beneficiary_regions: [], keywords: [], verify: true,
    types: [], entity_segments: [], entity_regions: [], allow_entity_industries: [], ...(target.roster ? { roster: target.roster } : {}), ...(target.implies ? { implies: target.implies } : {}) } as unknown as OpportunityDef;
}

/** A feed's roster and implied need, when the roster exists (pure): its members are matched to the feed's events
 *  directly, and the implied need stands where the text names no purchase. */
const feedTarget = (p: Pack, f: { roster?: string; implies?: Pack["opportunities"]["feeds"]["fda_letters"]["implies"] }) => {
  const r = f.roster && p.opportunities.rosters[f.roster] ? f.roster : undefined;
  const buyers = r ? Object.values(p.opportunities.opportunities).find((o) => o.roster === r)?.buyers : undefined;
  return r ? { roster: r, ...(f.implies ? { implies: f.implies } : {}), ...(buyers ? { buyers } : {}) } : {};
};

/** The pack with every code-added collector: imported tenders, consents, and the free feeds that are on (pure). */
export function withCodeFeeds(pack: Pack): Pack {
  const p = withConsentEvents(withTenderImports(pack)), f = p.opportunities.feeds, add: Record<string, OpportunityDef> = {};
  // consent renewals: one collector (no roster) and one opportunity per target roster reading its events
  if (f?.consent_renewals?.enabled && !p.opportunities.opportunities[RENEWAL_OPP]) {
    add[RENEWAL_OPP] = feedOpp("Consent renewals (running plants)", "A running plant renewed its consent to operate: service, AMC and O&M are bought now.", f.consent_renewals.max_age_days);
    for (const t of f.consent_renewals.targets) {
      const target = feedTarget(p, t) as { roster?: string; implies?: typeof t.implies; buyers?: string[] };
      if (target.roster) add[`${RENEWAL_OPP}:${t.roster}`] = { ...feedOpp(`Running plants: ${t.implies.supplier}`, `A running plant renewed its consent: it buys ${t.implies.what}.`, f.consent_renewals.max_age_days, target), events_from: RENEWAL_OPP } as OpportunityDef;
    }
  }
  // plant consents: one opportunity per target roster reading the consent events, with what a new plant buys from it
  for (const t of f?.plant_consents?.targets ?? []) {
    const id = `${CONSENT_OPP}:${t.roster}`, target = feedTarget(p, t) as { roster?: string; implies?: typeof t.implies; buyers?: string[] };
    if (target.roster && !p.opportunities.opportunities[id]) add[id] = { ...feedOpp(`New plants: ${t.implies.supplier}`, `A plant just got its consent to be built or expanded: it buys ${t.implies.what}.`, CONSENT_MAX_AGE, target), events_from: CONSENT_OPP } as OpportunityDef;
  }
  if (!p.opportunities.opportunities[BRIEF_OPP]) add[BRIEF_OPP] = feedOpp("Searches from client briefs", "A signal found while building a client's sample: what the company must buy now.", 60);
  if (f?.alert_mail.enabled && !p.opportunities.opportunities[ALERT_OPP]) add[ALERT_OPP] = feedOpp("Your alert emails (Google Alerts, job alerts)", "A signal from an alert you subscribed to: what the company must buy now.", f.alert_mail.max_age_days);
  if (f?.fda_letters.enabled && !p.opportunities.opportunities[FDA_OPP]) add[FDA_OPP] = feedOpp("USFDA warning letters", "A drug site got a USFDA warning letter: remediation, validation and equipment budgets follow fast.", f.fda_letters.max_age_days, feedTarget(p, f.fda_letters));
  if (f?.import_alerts?.enabled && !p.opportunities.opportunities[IMPORT_ALERT_OPP]) add[IMPORT_ALERT_OPP] = feedOpp("USFDA import alerts", "A drug site was put on a USFDA import alert: it can't ship to the US until it shows compliance.", f.import_alerts.max_age_days, feedTarget(p, f.import_alerts));
  return Object.keys(add).length ? { ...p, opportunities: { ...p.opportunities, opportunities: { ...p.opportunities.opportunities, ...add } } } : p;
}

const hash = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 20);
const fmt = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

// ------------------------------------------------------------------------------------------------ alert emails

/** verbs that end a company's name in a headline ("Contoso Steel sets up ...") */
export const HEADLINE_VERBS = /\s+(?:sets up|to set up|acquires|to acquire|buys|commissions|inaugurates|expands|to expand|invests|to invest|plans|breaks ground|lays (?:the )?foundation|announces|begins|starts|invites|floats|issues|seeks|gets|receives|secures|wins|bags|leases|takes up|opens|to open|launches|to build|builds|signs|hires|to hire|appoints|gets nod|gets approval)\b/i;

export interface AlertItem { kind: "news" | "listing"; title: string; url: string | null; org: string | null; lines: string[]; at: Date | null }

/** Alert items as events (pure; exported for tests). A news item (a headline with its article link) is checked against
 *  its own article; a listing (a job post, a notice) only against the alert's own lines (`facts.text`): job sites are
 *  never fetched. One event per link (or per title without one); older than max_age_days dropped. */
export function alertEvents(items: AlertItem[], region: string, maxAgeDays: number, now: Date, via: string) {
  const seen = new Set<string>();
  return items.flatMap((i) => {
    const key = i.url ?? `alert:${hash(i.title.toLowerCase())}`;
    if (seen.has(key) || i.title.length < 12) return [];
    seen.add(key);
    const at = i.at && i.at <= now ? i.at : now;
    if (now.getTime() - at.getTime() > maxAgeDays * DAY) return [];
    const entityName = i.org ?? companyFromHeadline(i.title, HEADLINE_VERBS) ?? "?";
    const text = i.kind === "listing" ? [`${i.org ? `${i.org}: ` : ""}${i.title}`, ...i.lines, `Country: ${region}`, `Source: ${via}, an alert email the operator subscribed to.`].join("\n") : undefined;
    return [{ opportunity: ALERT_OPP, key, entityName, entityKey: entityName === "?" ? null : companyKey(entityName), owner: null, quote: `${i.title.slice(0, 260)} (${via})`,
      url: i.url ?? `alert:${key.slice(6)}`, eventDate: at, facts: { region, source: "alert_mail", via, ...(text ? { text } : {}) }, firstSeenAt: now, lastSeenAt: now }];
  });
}

/** Store alert events (re-storing the same link updates it). */
export async function storeAlertEvents(evs: ReturnType<typeof alertEvents>, now: Date): Promise<number> {
  const db = getDb();
  for (const e of evs) await db.insert(marketEvents).values(e)
    .onConflictDoUpdate({ target: [marketEvents.opportunity, marketEvents.key], set: { lastSeenAt: now, quote: sql`excluded.quote`, facts: sql`excluded.facts` } });
  return evs.length;
}

// ------------------------------------------------------------------------------------------------ FDA warning letters

/** A letter as the text the fact-check reads (pure; exported for tests): what it is, the recipient as printed, then the
 *  letter's own words. */
export function letterText(row: LetterRow, l: Letter): string {
  return [`The US FDA issued a warning letter to ${l.company}${l.issued ? ` on ${fmt(l.issued)}` : row.issued ? ` on ${fmt(row.issued)}` : ""} (posted ${row.posted ? fmt(row.posted) : "recently"}).`,
    `Subject: ${row.subject}`, ...(l.product ? [`Product: ${l.product}`] : []),
    ...(l.recipient ? [`Recipient: ${l.recipient}${l.recipientTitle ? `, ${l.recipientTitle}` : ""}`] : []),
    ...(l.address.length ? [`Facility: ${l.address.join(", ")}`] : []), `Country: ${l.country ?? "unknown"}`,
    "Letter, as published:", l.text, "Source: fda.gov warning letters (public domain)."].join("\n");
}

/** A kept letter as an event row (pure; exported for tests). */
export function letterEvent(row: LetterRow, l: Letter, now: Date) {
  const d = l.issued ?? row.issued ?? row.posted, at = d ? new Date(`${d}T00:00:00Z`) : now;
  return { opportunity: FDA_OPP, key: row.url, entityName: l.company, entityKey: companyKey(l.company), owner: "US FDA",
    quote: `${l.company} received a USFDA warning letter (${row.subject.slice(0, 120)}${d ? `, ${fmt(d)}` : ""})`, url: row.url, eventDate: at > now ? now : at,
    facts: { region: l.country, text: letterText(row, l), source: "fda_letters", recipient: l.recipient, recipientTitle: l.recipientTitle }, firstSeenAt: now, lastSeenAt: now };
}

export interface FdaDeps { rows?: () => Promise<LetterRow[]>; letter?: (r: LetterRow) => Promise<Letter | null> }

/** Search the letters for each working region, open up to per_run new drug letters (30 s apart), keep those to sites in
 *  the working regions. Each letter is opened once (company_seeds `fda_letters`, real runs only). */
export async function runFdaLetters(pack: Pack, opts: { now?: Date; write?: boolean; deps?: FdaDeps } = {}): Promise<{ status: "ok" | "skipped"; reason?: string; listed: number; opened: number; kept: number }> {
  const now = opts.now ?? new Date(), cfg = pack.opportunities.feeds?.fda_letters, none = { listed: 0, opened: 0, kept: 0 };
  if (!cfg?.enabled) return { status: "skipped", reason: "feeds.fda_letters off", ...none };
  if (!isSourceEnabled("fda_warning_letters")) return { status: "skipped", reason: "off in policy.ts", ...none };
  // the listing's own search, by working region ("India"); the country printed on each letter decides
  const places = pack.meta.regions.length ? pack.meta.regions.map((r) => (r === "United States of America" ? "United States" : r)) : ["India"];
  const rows = (await (opts.deps?.rows ?? (() => fdaLetterRows(places)))().catch(() => [] as LetterRow[]))
    .filter((r) => drugLetter(r) && now.getTime() - Date.parse(`${r.issued || r.posted}T00:00:00Z`) <= cfg.max_age_days * DAY);
  if (!rows.length) return { status: "ok", ...none, listed: 0 };
  const db = getDb(), write = opts.write !== false;
  const seen = new Set((await db.select({ id: companySeeds.sourceId }).from(companySeeds).where(and(eq(companySeeds.source, FDA_SEEN), inArray(companySeeds.sourceId, rows.map((r) => hash(r.url)))))).map((r) => r.id));
  const out = { listed: rows.length, opened: 0, kept: 0 };
  for (const r of rows.filter((x) => !seen.has(hash(x.url))).slice(0, cfg.per_run)) {
    const l = await (opts.deps?.letter ?? fdaLetter)(r).catch(() => null);
    out.opened++;
    const keep = !!l?.country && inScope(pack.meta.regions, [l.country]);
    if (keep) { out.kept++; if (write) await db.insert(marketEvents).values(letterEvent(r, l!, now)).onConflictDoUpdate({ target: [marketEvents.opportunity, marketEvents.key], set: { lastSeenAt: now, facts: sql`excluded.facts` } }); }
    if (write && l) await db.insert(companySeeds).values({ source: FDA_SEEN, sourceId: hash(r.url), domain: null, fitPass: keep, reason: keep ? "kept" : `country ${l.country ?? "?"}`, siteCheckedAt: now, updatedAt: now }).onConflictDoNothing();
  }
  return { status: "ok", ...out };
}

// ------------------------------------------------------------------------------------------------ CPPP (GeM mirror)

/** Listing rows as tenders (pure; exported for tests): kept when title + body match `must` and not `exclude`; the
 *  tender id is the last part of the reference ("2026_NHAI_295542_1"). */
export function cpppToTenders(rows: CpppRow[], cfg: { must?: string; exclude?: string }, now: Date): TenderRow[] {
  const must = cfg.must ? toRegex(cfg.must) : null, exclude = cfg.exclude ? toRegex(cfg.exclude) : null;
  return rows.flatMap((r) => {
    const t = `${r.title} ${r.org}`;
    if ((must && !must.test(t)) || (exclude && exclude.test(t))) return [];
    const id = r.ref.split("/").map((x) => x.trim()).filter(Boolean).pop() ?? "";
    const tender = tenderFrom({ id, title: r.title, org: r.org, bidEnd: r.closing ?? "", published: r.published ?? "", url: r.url ?? "" }, now);
    return tender ? [tender] : [];
  });
}

/** Read the newest CPPP pages on GeM and store the tenders that match your trades (as `import_tenders` events). */
export async function runCpppTenders(pack: Pack, opts: { now?: Date; write?: boolean; rows?: () => Promise<CpppRow[]> } = {}): Promise<{ status: "ok" | "skipped"; reason?: string; listed: number; kept: number }> {
  const now = opts.now ?? new Date(), cfg = pack.opportunities.feeds?.cppp;
  if (!cfg?.enabled) return { status: "skipped", reason: "feeds.cppp off", listed: 0, kept: 0 };
  if (!isSourceEnabled("cppp_gem")) return { status: "skipped", reason: "off in policy.ts", listed: 0, kept: 0 };
  if (!inScope(pack.meta.regions, ["India"])) return { status: "skipped", reason: "India is not a working region", listed: 0, kept: 0 };
  const rows = await (opts.rows ?? (() => cpppTenders(cfg.pages)))().catch(() => [] as CpppRow[]);
  const tenders = cpppToTenders(rows, cfg, now);
  if (opts.write !== false) await storeTenders(tenders, { region: "India", now, via: "cppp" });
  return { status: "ok", listed: rows.length, kept: tenders.length };
}

// ------------------------------------------------------------------------------------------------ FDA import alerts

/** A firm newly on an alert as the text the fact-check reads (pure; exported for tests). */
export function alertText(a: AlertLink, f: AlertFirm): string {
  return [`The US FDA added ${f.name} to import alert ${a.number}${f.added ? ` on ${fmt(f.added)}` : ""}: "${a.title}".`,
    "Detention without physical examination: its products are held at the US border until the firm shows FDA it has fixed the problems.",
    `Facility: ${f.address}`, `Country: ${f.country}`, ...(f.problems ? [`Notes: ${f.problems}`] : []), "Source: FDA import alerts (accessdata.fda.gov, public domain)."].join("\n");
}

/** Firms added within max_age_days as event rows (pure; exported for tests). */
export function alertEvents2(a: AlertLink, firms: AlertFirm[], maxAgeDays: number, now: Date) {
  return firms.filter((f) => f.added && now.getTime() - Date.parse(`${f.added}T00:00:00Z`) <= maxAgeDays * DAY).map((f) => ({
    opportunity: IMPORT_ALERT_OPP, key: `ia:${a.number}:${companyKey(f.name)}`, entityName: f.name, entityKey: companyKey(f.name), owner: "US FDA",
    quote: `${f.name} was added to USFDA import alert ${a.number} (${a.title.slice(0, 90)}${f.added ? `, ${fmt(f.added)}` : ""})`, url: `${a.url}#${companyKey(f.name)}`,
    eventDate: new Date(`${f.added}T00:00:00Z`), facts: { region: f.country, text: alertText(a, f), source: "fda_import_alerts", alert: a.number }, firstSeenAt: now, lastSeenAt: now,
  }));
}

/** Read the working regions' drug alerts and store the firms added within max_age_days. */
export async function runImportAlerts(pack: Pack, opts: { now?: Date; write?: boolean; alerts?: (country: string, numbers: string[]) => Promise<AlertLink[]>; firms?: (a: AlertLink, country: string) => Promise<AlertFirm[]> } = {}): Promise<{ status: "ok" | "skipped"; reason?: string; alerts: number; firms: number; kept: number }> {
  const now = opts.now ?? new Date(), cfg = pack.opportunities.feeds?.import_alerts, none = { alerts: 0, firms: 0, kept: 0 };
  if (!cfg?.enabled) return { status: "skipped", reason: "feeds.import_alerts off", ...none };
  if (!isSourceEnabled("fda_import_alerts")) return { status: "skipped", reason: "off in policy.ts", ...none };
  const out = { ...none }, db = getDb();
  for (const country of pack.meta.regions.length ? pack.meta.regions : ["India"]) {
    for (const a of await (opts.alerts ?? drugAlertsFor)(country, cfg.alerts).catch(() => [] as AlertLink[])) {
      const firms = await (opts.firms ?? firmsOn)(a, country).catch(() => [] as AlertFirm[]);
      const evs = alertEvents2(a, firms, cfg.max_age_days, now);
      out.alerts++; out.firms += firms.length; out.kept += evs.length;
      if (opts.write !== false) for (const e of evs) await db.insert(marketEvents).values(e).onConflictDoUpdate({ target: [marketEvents.opportunity, marketEvents.key], set: { lastSeenAt: now, facts: sql`excluded.facts` } });
    }
  }
  return { status: "ok", ...out };
}
