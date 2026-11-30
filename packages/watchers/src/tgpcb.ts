import { politeGet } from "./http.js";
import { robotsAllows } from "./robots.js";
import { isSourceEnabled } from "./policy.js";

/**
 * Telangana Pollution Control Board approval certificates (policy.ts `tgpcb_consents`): two public report pages list
 * every industry the board has issued a certificate to, as the options of a select box: Consents for Establishment
 * (CFE, "(CFE Exp)" = an expansion) and Consents for Operation (CFO, mixed with other authorisations; the list does not
 * say first or renewed). Each option is one certificate, its value a number that grows with each new certificate (one
 * series for both lists), its text the unit's name and address as printed. No captcha, no login; robots.txt is absent
 * (404) and the terms page only covers copyright of linked sites. The pages are about 2-4 MB each, read once a run.
 */

export const TGPCB_BASE = "https://tgpcbmanifest.cgg.gov.in/TSPCBApprovalCertificates/";
export const TGPCB_PAGES = { cfe: `${TGPCB_BASE}IndustriesCFE.aspx`, cfo: `${TGPCB_BASE}IndustryMonthRpt.aspx` } as const;
export type TgpcbList = keyof typeof TGPCB_PAGES;

export interface TgpcbCertificate { id: number; text: string }
export interface TgpcbUnit { name: string; address: string; district: string | null; expansion: boolean; skip: string | null }

const decode = (s: string) => s.replace(/&quot;/g, "\"").replace(/&amp;/g, "&").replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ");
const clean = (s: string) => decode(s).replace(/\s+/g, " ").replace(/[\s"”]+$/g, "").trim();

/** The certificates a report page lists (pure; exported for tests): numeric options of the unit select, newest first. */
export function tgpcbCertificates(html: string): TgpcbCertificate[] {
  const sel = html.match(/<select[^>]+name="ddlIndusName"[\s\S]*?<\/select>/i)?.[0] ?? "";
  const out = new Map<number, TgpcbCertificate>();
  for (const m of sel.matchAll(/<option[^>]*value="(\d+)"[^>]*>([^<]*)/gi)) {
    const id = Number(m[1]), text = clean(m[2]!);
    if (id > 0 && text.length >= 5) out.set(id, { id, text });
  }
  return [...out.values()].sort((a, b) => b.id - a.id);
}

// Units the rosters never sell to: mines and quarries (lease areas in hectares), real-estate projects and offices.
const MINE = /\b(mine|mining|quarry|quarries|crusher|lease area|road metal|building stone|laterite|fullers earth|granite)\b|\d\s*ha\b|\bha\.\s/i;
const ESTATE = /\b(properties|builders|developers|realty|estates? (pvt|private)|apartments?|residential|villas?|township|gated community|commercial (office )?complex|tech park|it park|it sez|office (complex|building|space)|shopping (mall|complex)|mall)\b/i;

/** Name, address, district and kind of one certificate's text (pure; exported for tests). A project name in quotes
 *  ("X Park" by M/s. Y) gives the company after "by". */
export function tgpcbUnit(text: string): TgpcbUnit {
  const t = clean(text), expansion = /\(\s*CFE\s*Exp/i.test(t);
  const quoted = t.match(/^"([^"]+)"\s*(?:by|of)\s+(?:M\/s\.?\s*)?(.+)$/i);
  const body = (quoted ? quoted[2]! : t).replace(/^M\/s\.?\s*/i, "").replace(/^"+/, "");
  const cut = body.search(/,|\(\s*(CFE|Formerly|A Unit)/i);
  let name = (cut > 0 ? body.slice(0, cut) : body).replace(/[.\s]+$/, "").trim();
  if (/^(unit|plot|sy\.?\s*no)/i.test(name)) name = "";
  const district = t.match(/([A-Za-z][A-Za-z\s–-]{2,40}?)\s+District/i)?.[1]?.replace(/\s+/g, " ").trim() ?? (/\bHyderabad\b/i.test(t) ? "Hyderabad" : null);
  const skip = !name ? "no name" : MINE.test(t) ? "mine or quarry" : ESTATE.test(t) ? "real estate or office" : null;
  return { name: quoted ? `${name}${quoted[1] ? ` (${quoted[1].trim()})` : ""}` : name, address: t, district, expansion, skip };
}

/** One list's certificates, robots respected; empty when the source is off. */
export async function tgpcbList(list: TgpcbList, get: (url: string) => Promise<string> = (u) => politeGet(u, 5_000)): Promise<TgpcbCertificate[]> {
  const url = TGPCB_PAGES[list];
  if (!isSourceEnabled("tgpcb_consents") || !(await robotsAllows(url).catch(() => false))) return [];
  const html = await get(url).catch(() => null);
  return html ? tgpcbCertificates(html) : [];
}
