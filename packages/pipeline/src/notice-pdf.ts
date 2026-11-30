import { serperOrganic, serperNews, readPdf, readArticle } from "@tell/watchers";
import { parseDay, namesTender, type GovFacts } from "@tell/extract";
import type { UsageStore } from "./usage.js";
import { capOf } from "@tell/config";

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
  const perDay = capOf("AUTHORITY_PDF_PER_DAY");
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

// ------------------------------------------------------------------------------------------------ a second report

/**
 * Another outlet's report of the same tender, when the card is still thin after the body's own site: one news search
 * ("<body> <kind> tender", past month), headlines about a tender (not an award) that name the body or its size, at
 * most 2 articles read (robots respected), and one used only when it is provably the same tender (`sameTender`: it
 * carries a hard fact the first card has: the tender no., the size, or the bid date). Caps: SECOND_REPORT_PER_RUN (5)
 * a run, SECOND_REPORT_PER_DAY (8) searches (usage_daily "serper_second_report").
 */

/** every date a text prints, as YYYY-MM-DD (pure; exported for tests) */
export function datesIn(text: string): string[] {
  const out = new Set<string>();
  const rx = /\b\d{1,2}(?:st|nd|rd|th)?[ -]?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?[ -]\d{4}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(?:st|nd|rd|th)?,? \d{4}\b|\b\d{1,2}[./-]\d{1,2}[./-]\d{4}\b|\b\d{4}-\d{2}-\d{2}\b/gi;
  for (const m of text.match(rx) ?? []) { const d = parseDay(m); if (d) out.add(d); }
  return [...out];
}

/** Is this report about the same tender as the card? (pure; exported for tests) It must carry one hard fact the card
 *  already has: the tender no., the size, or the bid date. A card with none of them can't be matched: no second report. */
export function sameTender(text: string, card: { tenderId?: string | null; quantity?: string | null; bidDueDay?: string | null }): boolean {
  const low = text.toLowerCase().replace(/\s+/g, " ");
  if (card.tenderId && card.tenderId.length >= 4 && low.includes(card.tenderId.toLowerCase())) return true;
  const sizes = (card.quantity ?? "").match(/\d[\d,.]*\s*(mw|mwh|gw|gwh|kw|kwh|km|mld|tpd|beds?|units?|mt|tonnes?)\b/gi) ?? [];
  if (sizes.some((q) => low.includes(q.toLowerCase().replace(/\s+/g, " ")) || low.includes(q.toLowerCase().replace(/\s+/g, "")))) return true;
  return !!card.bidDueDay && datesIn(text).includes(card.bidDueDay);
}

const AWARD_WORDS = /\b(wins?|won|bags?|awards?|awarded|secures?|bagged|L1|lowest bidder|results?)\b/i;
const TENDER_WORDS = /\b(tender|bids?|bidding|rfp|rfs|rfq|eoi|invites?|floats?|issues?)\b/i;

export interface SecondReportDeps {
  news?: ((q: string, gl: string) => Promise<{ title: string; url: string; snippet?: string }[]>) | null;
  article?: (url: string) => Promise<{ text: string } | null>;
  usage: UsageStore;
}

/** Another report of the same tender from the news, or null (none found, not provably the same, caps spent). */
export async function findSecondReport(t: { url: string; body: string; region: string | null; gov: GovFacts }, deps: SecondReportDeps): Promise<{ url: string; text: string } | null> {
  const key = process.env.SERPER_API_KEY;
  const news = deps.news === undefined ? (key ? (q: string, gl: string) => serperNews({ apiKey: key, country: gl, timeRange: "m" })(q) : null) : deps.news;
  const gl = GL[t.region ?? ""], card = t.gov.tender;
  if (!news || !gl || !card || !(card.tenderId || card.quantity || card.bidDueDay)) return null;
  const perDay = capOf("SECOND_REPORT_PER_DAY");
  if ((await deps.usage.spentToday("serper_second_report")) >= perDay) return null;
  await deps.usage.addSpend("serper_second_report", 1, perDay);
  const items = await news(`${t.body} ${t.gov.kind} tender`, gl).catch(() => []);
  const tender = { issuer: t.body, kind: t.gov.kind, quantity: card.quantity || null };
  const same = (u: string) => u.replace(/^https?:\/\/(www\.)?/, "").replace(/[?#].*$/, "").replace(/\/$/, "");
  const picks = items.filter((i) => same(i.url) !== same(t.url) && TENDER_WORDS.test(i.title) && !AWARD_WORDS.test(i.title) && namesTender(`${i.title}\n${i.snippet ?? ""}`, tender)).slice(0, 2);
  const read = deps.article ?? readArticle;
  for (const p of picks) {
    const a = await read(p.url).catch(() => null);
    if (a && sameTender(`${p.title}\n${a.text}`, card)) return { url: p.url, text: `${p.title}\n${a.text}`.slice(0, 6000) };
  }
  return null;
}
