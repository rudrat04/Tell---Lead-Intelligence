import * as cheerio from "cheerio";
import { politeGet } from "./http.js";
import { robotsAllows } from "./robots.js";
import { isSourceEnabled } from "./policy.js";

/**
 * Central Public Procurement Portal tenders as GeM republishes them (gem.gov.in/cppp, policy.ts `cppp_gem`): CPPP's own
 * search sits behind a captcha, but GeM lists the same tenders on plain server-rendered pages (10 a page; robots.txt
 * allows them). Only the facts of each tender are kept (title, reference, body, dates, its own etenders / eprocure
 * link); tender documents are never downloaded.
 */

export const CPPP_LIST = "https://gem.gov.in/cppp";

export interface CpppRow { closing: string | null; opening: string | null; published: string | null; title: string; ref: string; org: string; url: string | null }

const MONTHS: Record<string, string> = { january: "01", february: "02", march: "03", april: "04", may: "05", june: "06", july: "07", august: "08", september: "09", october: "10", november: "11", december: "12" };
/** "07-December-2026 03:00:00 PM" -> 2026-12-07 (pure; exported for tests) */
export function cpppDay(s: string): string | null {
  const m = s.trim().match(/^(\d{1,2})-([A-Za-z]+)-(\d{4})/);
  const mm = m ? MONTHS[m[2]!.toLowerCase()] : undefined;
  return m && mm ? `${m[3]}-${mm}-${m[1]!.padStart(2, "0")}` : null;
}

/** A listing page's rows (pure; exported for tests). The title cell is "<a>title</a>/ref/no./tender id"; the body is the
 *  first part of "Body||Unit||...". */
export function cpppRows(html: string): CpppRow[] {
  const $ = cheerio.load(html), out: CpppRow[] = [];
  $("table.table tbody tr").each((_, tr) => {
    const td = $(tr).find("td");
    if (td.length < 5) return;
    const a = td.eq(3).find("a").first(), title = a.text().replace(/\s+/g, " ").trim();
    if (!title) return;
    const ref = td.eq(3).text().replace(/\s+/g, " ").trim().slice(title.length).replace(/^\s*\/\s*/, "").trim();
    const href = a.attr("href") ?? "";
    out.push({ closing: cpppDay(td.eq(0).text()), opening: cpppDay(td.eq(1).text()), published: cpppDay(td.eq(2).text()), title, ref,
      org: td.eq(4).text().split("||").map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean).join(", "), url: /^https?:\/\//i.test(href) ? href : null });
  });
  return out;
}

/** The newest pages (newest published first), robots respected; empty when the source is off. */
export async function cpppTenders(pages = 5, get: (url: string) => Promise<string> = (u) => politeGet(u, 3_000)): Promise<CpppRow[]> {
  if (!isSourceEnabled("cppp_gem") || !(await robotsAllows(CPPP_LIST).catch(() => false))) return [];
  const out: CpppRow[] = [];
  for (let p = 1; p <= pages; p++) {
    const html = await get(`${CPPP_LIST}${p > 1 ? `/${p}` : ""}?order_by=pdate&type=desc`).catch(() => null);
    if (!html) break;
    const rows = cpppRows(html);
    if (!rows.length) break;
    out.push(...rows);
  }
  return out;
}
