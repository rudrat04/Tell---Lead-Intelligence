import * as cheerio from "cheerio";
import { politeGet } from "./http.js";
import { robotsAllows } from "./robots.js";
import { isSourceEnabled } from "./policy.js";

/**
 * US FDA import alerts (accessdata.fda.gov/cms_ia, policy.ts `fda_import_alerts`; public domain). A country's page
 * lists the alerts that name its firms; each alert's page lists the firms by country, each with the date it was added
 * ("Date Published") and its address. A drug site newly put on a drug alert (66-40: drug GMPs not met; 66-79: refused
 * an FDA inspection) can't ship to the US until it shows compliance: remediation, validation and quality systems.
 * robots.txt allows /cms_ia; requests are 10 s apart.
 */

export const IA_BASE = "https://www.accessdata.fda.gov/cms_ia/";
const COUNTRY_CODE: Record<string, string> = { India: "IN", "United States of America": "US" };

export interface AlertLink { number: string; title: string; published: string | null; url: string }
export interface AlertFirm { name: string; added: string | null; address: string; country: string; problems: string }

const mdy = (s: string | undefined): string | null => { const m = s?.match(/(\d{2})\/(\d{2})\/(\d{4})/); return m ? `${m[3]}-${m[1]}-${m[2]}` : null; };
const clean = (s: string) => s.replace(/\s+/g, " ").trim();

/** A country page's alerts (pure; exported for tests): number, title, last publish date, page URL. */
export function countryAlerts(html: string, base = IA_BASE): AlertLink[] {
  const $ = cheerio.load(html), out: AlertLink[] = [];
  $("tr").each((_, tr) => {
    const td = $(tr).find("td"), a = $(tr).find("a").first(), href = a.attr("href");
    if (td.length < 4 || !href) return;
    out.push({ number: clean(td.eq(0).text()), title: clean(a.text()).replace(/^"|"$/g, ""), published: mdy(td.eq(2).text()), url: new URL(href, base).toString() });
  });
  return out;
}

/** The firms an alert lists under one country (pure; exported for tests): name, date added, address, and the problems
 *  noted under it. Sections are headed by the country's name in capitals. */
export function alertFirms(html: string, country: string): AlertFirm[] {
  const $ = cheerio.load(html), out: AlertFirm[] = [];
  let current = "";
  $("h4, div.div-info, p.clear").each((_, el) => {
    const e = $(el);
    if (el.tagName === "h4") { current = clean(e.text()).toUpperCase(); return; }
    if (current !== country.toUpperCase()) return;
    if (e.hasClass("div-info")) {
      const name = clean(e.find(".div-name.floatleft").text());
      if (name) out.push({ name, added: mdy(e.find(".div-name.floatright").text()), address: clean(e.find(".clear").first().text()), country, problems: "" });
      return;
    }
    const last = out[out.length - 1], note = clean(e.text());
    if (last && note && !last.problems.includes(note) && last.problems.length < 300) last.problems = clean(`${last.problems} ${note}`);
  });
  return out;
}

/** The drug alerts that name firms in a country, robots respected (10 s apart); empty when the source is off. */
export async function drugAlertsFor(country: string, numbers: string[], get: (url: string) => Promise<string> = (u) => politeGet(u, 10_000)): Promise<AlertLink[]> {
  const code = COUNTRY_CODE[country];
  if (!code || !isSourceEnabled("fda_import_alerts")) return [];
  const url = `${IA_BASE}country_${code}.html`;
  if (!(await robotsAllows(url).catch(() => false))) return [];
  const html = await get(url).catch(() => null);
  return html ? countryAlerts(html).filter((a) => numbers.includes(a.number)) : [];
}

/** One alert's firms in a country (pages run to 2 MB). */
export async function firmsOn(alert: AlertLink, country: string, get: (url: string) => Promise<string> = (u) => politeGet(u, 10_000)): Promise<AlertFirm[]> {
  if (!(await robotsAllows(alert.url).catch(() => false))) return [];
  const html = await get(alert.url).catch(() => null);
  return html ? alertFirms(html, country) : [];
}
