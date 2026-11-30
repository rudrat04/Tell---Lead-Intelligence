import * as cheerio from "cheerio";
import { politeGet } from "./http.js";
import { robotsAllows } from "./robots.js";
import { readPdf } from "./article.js";
import { isSourceEnabled } from "./policy.js";

/**
 * Pollution-board consent minutes (MPCB, policy.ts `mpcb_consents`): the Consent Appraisal Committee (CAC) and Consent
 * Committee (CC) publish each meeting's minutes as a text PDF, one row per application: the application number
 * ("MPCB-CONSENT-0000123456"), the unit's name and address, the decision, the consent granted and the committee's
 * remarks (what the plant makes, its capacity, the ETP / boilers / DG sets it installs). An APPROVED Consent to
 * Establish (new plant or expansion) or first Consent to Operate is a plant being built or just commissioned: an event
 * for the companies that supply it. Renewals, revalidations, part-operate consents, hospitals' BMW authorisations and
 * building-construction projects are dropped in code. The parsers are pure (tests use synthetic minutes).
 */

export const MPCB_LISTINGS = [
  { committee: "Consent Appraisal Committee", url: "https://www.mpcb.gov.in/en/cac-meetings" },
  { committee: "Consent Committee", url: "https://www.mpcb.gov.in/en/cc-meetings" },
] as const;

export interface MinutesLink { committee: string; date: string; title: string; url: string }

/** DD/MM/YYYY (or DD.MM.YYYY) as YYYY-MM-DD; null when it isn't a real date. */
export function dmy(s: string): string | null {
  const m = s.match(/\b(\d{1,2})[./-](\d{1,2})[./-](\d{4})\b/);
  if (!m) return null;
  const [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : null;
}

/** A meeting listing page's minutes PDFs (pure): the table's date cell and every PDF link in its minutes cell. */
export function minutesLinks(html: string, base: string, committee: string): MinutesLink[] {
  const $ = cheerio.load(html), out: MinutesLink[] = [];
  $("tr").each((_, tr) => {
    const date = dmy($(tr).find('td[headers*="d-date"]').text());
    if (!date) return;
    $(tr).find('td[headers*="minutes"] a[href]').each((_, a) => {
      let u: URL;
      try { u = new URL($(a).attr("href")!, base); } catch { return; }
      if (!/^https?:$/.test(u.protocol) || !/\.pdf$/i.test(u.pathname) || out.some((x) => x.url === u.toString())) return;
      out.push({ committee, date, title: $(a).text().replace(/\s+/g, " ").trim(), url: u.toString() });
    });
  });
  return out;
}

export type ConsentKind = "establish" | "establish_expansion" | "first_operate";
export interface ConsentItem {
  /** the application number, digits only */
  appNo: string;
  /** the unit as the minutes name it (first legal name in its row) */
  name: string;
  /** the name-and-address cell as printed */
  head: string;
  decision: "approved" | "not_approved" | "other";
  /** the consent granted as printed ("Consent to Establish for Expansion") */
  consent: string;
  kind: ConsentKind | null;
  /** the row's text (name, decision, consent, remarks), page headers removed, at most ITEM_CHARS */
  text: string;
}

const ITEM_CHARS = 2_500;
/** page headers ("14 th CAC Meeting of 2025-26 (Booklet No. 14) dtd. 23.01.2026 Page 4 of 79") and repeated table headers */
const PAGE_HEADER = /\d{1,3}\s*(?:st|nd|rd|th)?\s*C{1,2}A?C\s+Meeting\s+of\s+\d{4}\s*-\s*\d{2,4}[^\n]{0,60}?Page\s+\d+\s+of\s+\d+/gi;
const TABLE_HEADER = /Sr\.?\s*No\.?\s+Application\s+Unique\s+Number\s+Industry\s+name\s+and\s+Address\s+Decision\s+on\s+grant\s+of\s+consent\s+Consent\s+granted\s+Up\s+to\s+Remarks\s*\/\s*Discussion/gi;
/** an item starts at its serial number then its application number; a number quoted inside remarks ("vide UAN ...") has no serial */
const ITEM_START = /(?:^|\s)\d{1,3}\s+MPCB\s*-\s*CONSENT\s*-\s*(\d{6,12})\b/g;
const DECISION = /\b(not\s+approved|approved|approval|deferred|refused|rejected|returned|closed|show\s+cause)\b/i;
const LEGAL = /\b(?:private\s+limited|pvt\.?\s*ltd\.?|limited|ltd\.?|llp|corporation|company|co\.)(?=[\s,.;)]|$)/i;

/** The unit's name from its name-and-address cell (pure): "by M/s. X" wins, then the text up to the first legal
 *  suffix, else the text before the first comma. "M/s." is dropped. */
export function consentName(head: string): string {
  const clean = (s: string) => s.replace(/^\s*M\s*\/\s*s\.?\s*/i, "").replace(/\s+/g, " ").replace(/[\s,.-]+$/, "").trim();
  const by = head.match(/\bby\s+M\s*\/\s*s\.?\s*([^,]+)/i) ?? head.match(/\bby\s+([A-Z][^,]{2,80}?\b(?:private\s+limited|pvt\.?\s*ltd|limited|ltd|llp))/i);
  // a suffix glued to the address ("LimitedPlot No.", "LTD246") is split off first
  const h = clean(by ? by[1]! : head).replace(/(limited|ltd\.?|llp)(?=[A-Z0-9])/gi, "$1 ");
  const legal = h.match(LEGAL);
  if (legal && legal.index! + legal[0].length <= 120) return clean(h.slice(0, legal.index! + legal[0].length));
  return clean(h.split(/,|\.\s+(?=\d)|\s(?=(?:plot|gut|survey|s\.\s*no|sr\.\s*no|cts|village|a\/p)\b)/i)[0]!).slice(0, 80);
}

/** What kind of consent this is (pure): a Consent to Establish (new or expansion) or the first Consent to Operate.
 *  Renewals, revalidations, amendments, part-operate and BMW (hospital) consents are null. */
export function consentKind(consent: string): ConsentKind | null {
  const c = consent.replace(/\s+/g, " ").trim();
  // (a renewal that also commissions an expansion, "1st Operate for expansion & Renewal ...", is still a first operate)
  if (/^(?:combined\s+)?renewal|revalidat|amend|extension|transfer|part\s*-\s*[ivx\d]+\b|\bbmw\b|bio\s*-?\s*medical|authori[sz]ation\s+under/i.test(c)) return null;
  // (the PDF's layout sometimes splits "Consent to" off: "Establish for expansion", "1 st Operate for expansion")
  if (/consent\s+to\s+establish|\bcte\b|consent\s+for\s+establishment|^establish\b/i.test(c)) return /expansion|additional/i.test(c) ? "establish_expansion" : "establish";
  if (/(?:1\s*st|first)\s+consent\s+to\s+operate|consent\s+to\s+(?:1\s*st|first)\s+operate|^(?:1\s*st|first)\s+operate\b/i.test(c)) return "first_operate";
  return null;
}

/** building construction, townships, slum rehabilitation, hospitals: not a plant (their remarks say so) */
const NOT_A_PLANT = /building\s+construction|construction\s+project|residential|slum\s+rehabilitation|\bsra\b|township|commercial\s+complex|hospital|dental\s+college|medical\s+college|nursing\s+home/i;

const DATA_CENTRE = /data\s*cent(?:er|re)/i;

/** The minutes' rows (pure; the text as readPdf returns it). Rows whose number isn't preceded by a serial (a number
 *  quoted in remarks) don't start a row. */
export function consentItems(text: string): ConsentItem[] {
  const t = text.replace(PAGE_HEADER, " ").replace(TABLE_HEADER, " ").replace(/\s+/g, " ");
  const starts = [...t.matchAll(ITEM_START)].map((m) => ({ appNo: m[1]!, from: m.index!, at: m.index! + m[0].length }));
  const out: ConsentItem[] = [];
  starts.forEach((s, i) => {
    // up to the next row's serial number
    const body = t.slice(s.at, starts[i + 1]?.from).trim();
    const d = body.slice(0, 1_200).match(DECISION);
    if (!d || out.some((x) => x.appNo === s.appNo)) return;
    const head = body.slice(0, d.index!).replace(/\s+-\s*$/, "").trim();
    const word = d[1]!.toLowerCase().replace(/\s+/g, " ");
    const decision = word === "not approved" ? "not_approved" : word === "approved" || word === "approval" ? "approved" : "other";
    const after = body.slice(d.index! + d[0].length);
    const consent = after.split(/\s(?:-{3,}|…|\.\.\.|committee\s+noted|commissio\s*n\s*ing|\d{1,2}[./]\d{1,2}[./]\d{4})/i)[0]!.trim().slice(0, 160);
    out.push({ appNo: s.appNo, name: head ? consentName(head) : "", head: head.slice(0, 400), decision, consent, kind: consentKind(consent), text: body.slice(0, ITEM_CHARS) });
  });
  return out;
}

/** Approved renewals of a running unit's consent to operate (pure; exported for tests): not a building project or
 *  hospital, a unit with a name. A renewal means the plant runs: service, AMC and O&M buyers, not new-build ones. */
export function renewalConsents(items: ConsentItem[]): ConsentItem[] {
  return items.filter((x) => x.decision === "approved" && x.name.length >= 3 && /^(?:combined\s+)?renewal|\brenewal\b/i.test(x.consent) && !/\bbmw\b|bio\s*-?\s*medical/i.test(x.consent)
    && !NOT_A_PLANT.test(`${x.head} ${x.text.slice(0, 900)}`));
}

/** The rows worth an event (pure): approved (an approval, never a "not approved"), a Consent to Establish or first
 *  Consent to Operate, a unit with a name, and not a building project or hospital. */
export function plantConsents(items: ConsentItem[]): ConsentItem[] {
  // (a data centre is built like a building but buys like a plant: DG sets, cooling, power)
  return items.filter((x) => x.decision === "approved" && x.kind && x.name.length >= 3 && (DATA_CENTRE.test(x.text.slice(0, 900)) || !NOT_A_PLANT.test(`${x.head} ${x.text.slice(0, 900)}`)));
}

/** Every minutes PDF on MPCB's CAC and CC listings (the first page of each: newest first). Empty when the source is
 *  off in policy.ts or robots.txt disallows the page. */
export async function mpcbMinutes(get: (url: string) => Promise<string> = (u) => politeGet(u, 3_000)): Promise<MinutesLink[]> {
  if (!isSourceEnabled("mpcb_consents")) return [];
  const out: MinutesLink[] = [];
  for (const l of MPCB_LISTINGS) {
    if (!(await robotsAllows(l.url).catch(() => false))) continue;
    const html = await get(l.url).catch(() => null);
    if (html) out.push(...minutesLinks(html, l.url, l.committee));
  }
  return out;
}

/** The text of one minutes PDF (long: up to 15 MB, 150 pages, 400,000 characters). */
export const readMinutes = (url: string) => readPdf(url, 90_000, { maxBytes: 15_000_000, maxPages: 150, maxChars: 400_000 });
