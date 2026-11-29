import { serperOrganic, readPdf, readArticle } from "@tell/watchers";
import type { GovFacts } from "@tell/extract";
import type { UsageStore } from "./usage.js";

/**
 * The tender notice from the public body's own website, when the article links none. Only for checks that came back
 * as a public body's tender with a thin card (no EMD, no eligibility or no bid date): one web search for the notice on
 * the body's site ("<body> <tender no. or kind> tender filetype:pdf", plus its tenders page), results kept only on an
 * official host (a government domain, or one named after the body: its words or initials; never GeM, CPPP or the NIC
 * e-procurement portals, see policy.ts), at most 2 PDFs read, and a
 * PDF used only when it is THIS tender (`pdfMatches`: its tender no., its size, or its kind of work in a notice dated
 * this year or next). The check is then made again with the article and the notice. Caps: AUTHORITY_PDF_PER_RUN (5)
 * a run, AUTHORITY_PDF_PER_DAY (8) searches (usage_daily "serper_notice").
 */

const LEGAL = /\b(ltd|limited|pvt|private|the|of|and|for)\b/g;
const words = (s: string) => s.toLowerCase().replace(LEGAL, " ").replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
/** government hosts (India first; other working regions' public domains) */
const GOV_HOST = /(^|\.)(gov\.in|nic\.in|gov|gov\.uk|gov\.au|gc\.ca|gov\.sg|gov\.ae)$/i;

/** Procurement portals never fetched (watchers/policy.ts: GeM needs a CSRF token, CPPP and the NIC e-procurement
 *  portals sit behind captchas): a result there is skipped even though its host is a government one. */
const PORTAL = /(^|\.)(gem\.gov\.in|eprocure\.gov\.in|etenders\.gov\.in|[a-z]*tenders?\.gov\.in|[a-z]*eproc[a-z]*\.gov\.in|[a-z]*etender[a-z]*\.[a-z.]+)$/i;
/** a URL on a procurement portal (pure; exported for tests) */
export const onPortal = (url: string) => { try { const u = new URL(url); return PORTAL.test(u.hostname) || /\/nicgep\//i.test(u.pathname); } catch { return true; } };

/** Is this host the public body's own site? (pure; exported for tests) A government domain, or a label that is the
 *  body's name run together or its initials, with or without the L of "Limited" ("npcl.org" for "Northwind Power Corporation Limited"). */
export function officialHost(host: string, body: string): boolean {
  const h = host.toLowerCase().replace(/^www\./, "");
  if (GOV_HOST.test(h)) return true;
  const label = h.split(".")[0] ?? "";
  const ws = words(body), all = body.toLowerCase().replace(/[^a-z ]+/g, " ").split(/\s+/).filter((w) => w && !/^(of|and|the|for)$/.test(w));
  if (ws.length < 2 || label.length < 3) return false;
  const initials = ws.map((w) => w[0]).join(""), withL = all.map((w) => w[0]).join("");
  return label === ws.join("") || label === initials || label === withL;
}

/** Does this PDF hold THIS tender? (pure; exported for tests) Its tender no. is in it; or its size (the number with its
 *  unit, "250 MW"); or, with neither known, two of its kind's words in a notice that speaks of bids and is dated this
 *  year or next (an old notice of the same body never stands in for today's tender). */
export function pdfMatches(text: string, t: { tenderId?: string | null; quantity?: string | null; kind: string }, now: Date): boolean {
  const low = text.toLowerCase().replace(/\s+/g, " ");
  if (t.tenderId && t.tenderId.length >= 4 && low.includes(t.tenderId.toLowerCase())) return true;
  const y = now.getUTCFullYear();
  const dated = new RegExp(`\\b(${y}|${y + 1})\\b`).test(low) || new RegExp(`[./-](${String(y).slice(2)}|${String(y + 1).slice(2)})\\b`).test(low);
  const sizes = (t.quantity ?? "").match(/\d[\d,.]*\s*(mw|mwh|gw|gwh|kw|kwh|km|mld|tpd|beds?|units?|mt|tonnes?)\b/gi) ?? [];
  if (sizes.length) return dated && sizes.some((q) => low.includes(q.toLowerCase().replace(/\s+/g, " ")) || low.includes(q.toLowerCase().replace(/\s+/g, "")));
  const kw = words(t.kind).filter((w) => w.length >= 4);
  return dated && /\b(bid|bids|bidder|tender|rfp|rfs|nit)\b/.test(low) && kw.filter((w) => low.includes(w)).length >= Math.min(2, kw.length);
}

/** A thin tender card: one of the facts a supplier asks first is missing (pure). */
export const thinCard = (g: GovFacts | null | undefined) => !!g && (g.phase === "open" || g.phase === "planned") && (!g.tender || !g.tender.emd || !g.tender.bidDue || !g.tender.eligibility.length);

export const noticeQuery = (body: string, g: Pick<GovFacts, "kind" | "tender">) => `${body} ${g.tender?.tenderId || g.kind} tender filetype:pdf`;
export const tendersPageQuery = (body: string, g: Pick<GovFacts, "kind">) => `${body} tenders ${g.kind}`;

export interface NoticeDeps {
  search?: ((q: string, gl: string) => Promise<{ url: string }[]>) | null;
  pdf?: (url: string) => Promise<{ text: string } | null>;
  page?: (url: string) => Promise<{ pdfs?: string[] } | null>;
  usage: UsageStore;
}
const GL: Record<string, string> = { India: "in", "United States of America": "us", "United Kingdom": "gb", "United Arab Emirates": "ae", Singapore: "sg", Australia: "au", Canada: "ca" };

/** The notice PDF for a public body's tender from its own site, or null (none found, not this tender, caps spent). */
export async function findNoticePdf(t: { body: string; region: string | null; gov: GovFacts }, now: Date, deps: NoticeDeps): Promise<{ url: string; text: string } | null> {
  const key = process.env.SERPER_API_KEY;
  const search = deps.search === undefined ? (key ? (q: string, gl: string) => serperOrganic(key, q, gl) : null) : deps.search;
  const gl = GL[t.region ?? ""];
  if (!search || !gl || words(t.body).length < 2) return null;
  const perDay = Number(process.env.AUTHORITY_PDF_PER_DAY ?? 8);
  const want = { tenderId: t.gov.tender?.tenderId ?? null, quantity: t.gov.tender?.quantity ?? null, kind: t.gov.kind };
  const pdf = deps.pdf ?? readPdf, page = deps.page ?? readArticle;
  const hostOf = (u: string) => { try { return new URL(u).hostname; } catch { return ""; } };
  // 1. the notice PDF itself; 2. the body's tenders page, and the notice PDFs it links to
  for (const q of [noticeQuery(t.body, t.gov), tendersPageQuery(t.body, t.gov)]) {
    if ((await deps.usage.spentToday("serper_notice")) >= perDay) return null;
    await deps.usage.addSpend("serper_notice", 1, perDay);
    const hits = (await search(q, gl).catch(() => [])).filter((h) => !onPortal(h.url) && officialHost(hostOf(h.url), t.body));
    let urls = hits.filter((h) => /\.pdf(\?|$)/i.test(h.url)).map((h) => h.url);
    if (!urls.length) for (const h of hits.filter((x) => !/\.pdf(\?|$)/i.test(x.url) && /tender|procure|nit|notice/i.test(x.url)).slice(0, 1)) {
      urls = ((await page(h.url).catch(() => null))?.pdfs ?? []).filter((u) => !onPortal(u) && officialHost(hostOf(u), t.body));
    }
    for (const u of urls.slice(0, 2)) {
      const d = await pdf(u).catch(() => null);
      if (d && pdfMatches(d.text, want, now)) return { url: u, text: d.text };
    }
  }
  return null;
}
