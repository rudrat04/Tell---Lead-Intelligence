import * as cheerio from "cheerio";
import { politeGet } from "./http.js";
import { robotsAllows } from "./robots.js";
import { isSourceEnabled } from "./policy.js";

/**
 * US FDA warning letters (fda.gov, policy.ts `fda_warning_letters`): the listing page is server-rendered (10 letters a
 * page, newest posted first) and each letter's own page prints the recipient (name, title, address with the country)
 * and the letter. fda.gov content is public domain (its website policies: "may be republished, reprinted and otherwise
 * used freely"); robots.txt allows these paths with a 30-second crawl delay, which every request here keeps.
 */

export const FDA_BASE = "https://www.fda.gov";
export const FDA_LETTERS_LIST = `${FDA_BASE}/inspections-compliance-enforcement-and-criminal-investigations/compliance-actions-and-activities/warning-letters`;
/** robots.txt: Crawl-Delay 30 */
export const FDA_GAP_MS = 30_000;

export interface LetterRow { posted: string; issued: string; company: string; office: string; subject: string; url: string }
export interface Letter { company: string; recipient: string | null; recipientTitle: string | null; address: string[]; country: string | null; issued: string | null; product: string | null; text: string }

const day = (iso: string | undefined) => (iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : "");
const clean = (s: string) => s.replace(/\s+/g, " ").trim();

/** The listing's rows (pure; exported for tests): posted and issue dates, company, issuing office, subject, letter URL. */
export function letterRows(html: string, base = FDA_BASE): LetterRow[] {
  const $ = cheerio.load(html), out: LetterRow[] = [];
  $("table#datatable tbody tr").each((_, tr) => {
    const td = $(tr).find("td");
    if (td.length < 5) return;
    const a = td.eq(2).find("a").first(), href = a.attr("href");
    if (!href) return;
    out.push({ posted: day(td.eq(0).find("time").attr("datetime")), issued: day(td.eq(1).find("time").attr("datetime")), company: clean(a.text()),
      office: clean(td.eq(3).text()), subject: clean(td.eq(4).text()), url: new URL(href, base).toString() });
  });
  return out;
}

/** Drug-side letters (pure): CDER's, or a subject naming drugs, APIs or CGMP for pharmaceuticals. Tobacco, food and
 *  device letters are left out (no P1 trade sells to them). */
export const drugLetter = (r: LetterRow) => /drug evaluation|\bcder\b/i.test(r.office) || /cgmp\/(finished pharmaceuticals|active pharmaceutical)|drug|api\b/i.test(r.subject);

/** One letter's page (pure; exported for tests): the recipient block (name, title, address lines, country) and the
 *  letter's text from "WARNING LETTER" on. Null when the page has no letter. */
export function parseLetter(html: string, company: string): Letter | null {
  const $ = cheerio.load(html);
  const lines = ($("article").first().length ? $("article").first() : $("main").first().length ? $("main").first() : $("body"))
    .text().split(/\n/).map(clean).filter(Boolean);
  const start = lines.findIndex((l) => /^WARNING LETTER$/i.test(l));
  if (start < 0) return null;
  const val = (label: string) => { const i = lines.findIndex((l) => l.toLowerCase() === label.toLowerCase()); return i >= 0 ? lines[i + 1] ?? null : null; };
  const recipient = val("Recipient Name"), recipientTitle = val("Recipient Title"), product = val("Product:");
  // the address runs from the company line after the recipient's title to the line before "Issuing Office:"
  const t = recipientTitle ? lines.indexOf(recipientTitle) : -1, issuing = lines.findIndex((l) => /^Issuing Office:?$/i.test(l));
  const address = t >= 0 && issuing > t ? lines.slice(t + 1, issuing).filter((l) => !/^\(b\)\(\d\)$/.test(l)) : [];
  const country = address.length ? address[address.length - 1]! : null;
  // the letter itself: the second "WARNING LETTER" (the first heads the page), else the first
  const second = lines.findIndex((l, i) => i > start && /^WARNING LETTER$/i.test(l));
  const body = lines.slice(second > 0 ? second : start).join("\n").slice(0, 4_000);
  // the date sits on the line after the title ("MARCS-CMS 736113 — November 18, 2026")
  const issued = (() => { const d = lines.slice(start, start + 10).join(" ").match(/\b([A-Z][a-z]+ \d{1,2}, \d{4})\b/)?.[1]; const p = d ? Date.parse(`${d} UTC`) : NaN; return Number.isNaN(p) ? null : new Date(p).toISOString().slice(0, 10); })();
  return { company, recipient, recipientTitle, address, country, issued, product, text: body };
}

/** The listing searched for each place (the letter's text must name it: "India"), newest issued first, 10 a search
 *  (about four months of letters to Indian sites); robots respected. Empty when the source is off. */
export async function fdaLetterRows(places: string[], get: (url: string) => Promise<string> = (u) => politeGet(u, FDA_GAP_MS)): Promise<LetterRow[]> {
  if (!isSourceEnabled("fda_warning_letters") || !(await robotsAllows(FDA_LETTERS_LIST).catch(() => false))) return [];
  const out = new Map<string, LetterRow>();
  for (const place of places) {
    const html = await get(`${FDA_LETTERS_LIST}?search_api_fulltext=${encodeURIComponent(place)}`).catch(() => null);
    for (const r of html ? letterRows(html) : []) out.set(r.url, r);
  }
  return [...out.values()];
}

/** One letter, robots respected. */
export async function fdaLetter(row: LetterRow, get: (url: string) => Promise<string> = (u) => politeGet(u, FDA_GAP_MS)): Promise<Letter | null> {
  if (!(await robotsAllows(row.url).catch(() => false))) return null;
  const html = await get(row.url).catch(() => null);
  return html ? parseLetter(html, row.company) : null;
}
