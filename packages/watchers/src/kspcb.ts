import { publicFetch } from "@tell/config";
import { politeGet } from "./http.js";
import { robotsAllows } from "./robots.js";
import { isSourceEnabled } from "./policy.js";
import { userAgent } from "./identity.js";

/**
 * Karnataka State Pollution Control Board: the State Level Enforcement Committee's proceedings (consents to establish
 * and operate, renewals), linked from the board's home page with the meeting date in the title. The PDFs are scanned
 * images (no text layer), so they are read by Haiku as page images (extract/scanned-consents.ts). Policy.ts
 * `kspcb_consents`: robots.txt allows (Drupal defaults); the site has no terms page. Government / public-agency
 * proceedings are left out (public bodies are not the plants the rosters sell to).
 */

export const KSPCB_HOME = "https://kspcb.karnataka.gov.in/";
export interface KspcbMinutes { title: string; date: string; url: string }

/** The proceedings PDFs a page links (pure; exported for tests): SLEC / ECM proceedings with a meeting date, newest
 *  first, government-project proceedings left out, one per URL. */
export function kspcbMinutes(html: string, base = KSPCB_HOME): KspcbMinutes[] {
  const out = new Map<string, KspcbMinutes>();
  for (const m of html.matchAll(/href="([^"]+\.pdf)"[^>]*>\s*([^<]{10,300})/gi)) {
    const title = m[2]!.replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
    if (!/state level enforcement committee|\becm\b|\bslec\b/i.test(title) || /government/i.test(title)) continue;
    const d = title.match(/held on\s*(\d{1,2})[-./](\d{1,2})[-./](\d{4})/i);
    if (!d) continue;
    const url = new URL(m[1]!, base).toString();
    if (!out.has(url)) out.set(url, { title, date: `${d[3]}-${d[2]!.padStart(2, "0")}-${d[1]!.padStart(2, "0")}`, url });
  }
  return [...out.values()].sort((a, b) => b.date.localeCompare(a.date));
}

/** The listing, robots respected; empty when the source is off. */
export async function kspcbListing(get: (url: string) => Promise<string> = (u) => politeGet(u, 5_000)): Promise<KspcbMinutes[]> {
  if (!isSourceEnabled("kspcb_consents") || !(await robotsAllows(KSPCB_HOME).catch(() => false))) return [];
  const html = await get(KSPCB_HOME).catch(() => null);
  return html ? kspcbMinutes(html) : [];
}

/** A proceedings PDF as base64 (at most 30 MB; scanned minutes run to 2-5 MB), robots respected. */
export async function kspcbPdf(url: string, maxBytes = 30_000_000): Promise<string | null> {
  if (!(await robotsAllows(url).catch(() => false))) return null;
  const res = await publicFetch(url, { headers: { "user-agent": userAgent() }, signal: AbortSignal.timeout(120_000) }).catch(() => null);
  if (!res?.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.length && buf.length <= maxBytes && buf.subarray(0, 4).toString() === "%PDF" ? buf.toString("base64") : null;
}
