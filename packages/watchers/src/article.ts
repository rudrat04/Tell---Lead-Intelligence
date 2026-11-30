import { publicFetch } from "@tell/config";
import * as cheerio from "cheerio";
import { robotsAllows } from "./robots.js";
import { userAgent } from "./identity.js";

/**
 * The text of one news article, so an event can be fact-checked against what the article says rather than its
 * headline (robots.txt respected; outlets whose terms forbid automated reading are never fetched, see policy.ts).
 * Text only, never stored: the check keeps the verified quotes.
 */

/** outlets we may not read automatically (terms / robots, checked Nov 2026; policy.ts) */
const BLOCKED_HOSTS = /(^|\.)(inc42\.com|entrackr\.com|yourstory\.com|linkedin\.com|x\.com|twitter\.com|facebook\.com)$/i;
/** a structured record (an API or data portal), not an article: its stored quote is the evidence */
export const isRecordUrl = (url: string) => /^https?:\/\/(api\.|data\.)|\/api\/|\/resource\/|\.json(\?|$)|\/v\d+\/|usaspending\.gov|accessdata\.fda\.gov|clinicaltrials\.gov|npiregistry|sam\.gov/i.test(url);
const MAX_CHARS = 8000;

/** The article's readable text (pure; exported for tests): the article / main element's paragraphs, else every
 *  paragraph on the page; scripts, navigation, asides and footers go. */
export function articleText(html: string): string {
  const $ = cheerio.load(html.replace(/</g, " <"));
  $("script, style, noscript, svg, iframe, nav, header, footer, aside, form, figure figcaption, .related, .advertisement, .ad, [aria-hidden=true]").remove();
  const root = $("article").first().length ? $("article").first() : $("main").first().length ? $("main").first() : $("body");
  const paras = root.find("p, h1, h2, li").toArray().map((p) => $(p).text().replace(/\s+/g, " ").trim()).filter((t) => t.length >= 30);
  const text = (paras.length ? paras.join("\n") : root.text()).replace(/[ \t]+/g, " ").trim();
  return text.slice(0, MAX_CHARS);
}

/** words in a PDF link (or its file name) that mark a tender notice, not a brochure or annual report */
const NOTICE_WORDS = /\b(tender|nit|rfp|rfq|rfs|eoi|bid|bidding|notice|notification|corrigendum|e-?procurement|request for (proposal|selection|quotation))\b|tender|nit[-_]/i;
/** The tender-notice PDFs an article links to, notice-like first, at most 3 (pure; exported for tests): http(s) links
 *  ending in .pdf whose text or file name names a tender, a notice or an RFP. */
export function noticePdfLinks(html: string, base: string): string[] {
  const $ = cheerio.load(html);
  const out: { url: string; score: number }[] = [];
  $("a[href]").each((_, a) => {
    let u: URL;
    try { u = new URL($(a).attr("href")!, base); } catch { return; }
    if (!/^https?:$/.test(u.protocol) || !/\.pdf$/i.test(u.pathname)) return;
    const label = `${$(a).text()} ${decodeURIComponent(u.pathname.split("/").pop() ?? "")}`.replace(/[_-]+/g, " ");
    if (!NOTICE_WORDS.test(label) || out.some((x) => x.url === u.toString())) return;
    out.push({ url: u.toString(), score: /\b(nit|rfp|rfs|tender notice|notice inviting)\b/i.test(label) ? 2 : 1 });
  });
  return out.sort((a, b) => b.score - a.score).slice(0, 3).map((x) => x.url);
}

const PDF_MAX_BYTES = 8_000_000, PDF_MAX_CHARS = 12_000, PDF_PAGES = 20;
/** The text of a public PDF (a tender notice): robots.txt respected, public hosts only, at most 8 MB and the first 20
 *  pages, cut to 12,000 characters (`limits` raise them for a long record such as a board's consent minutes; the
 *  fact-check's budget relies on the defaults). Null when it can't be read (scanned images have no text). */
export async function readPdf(url: string, timeoutMs = 20_000, limits: { maxBytes?: number; maxPages?: number; maxChars?: number } = {}): Promise<{ url: string; text: string } | null> {
  const maxBytes = limits.maxBytes ?? PDF_MAX_BYTES, maxPages = limits.maxPages ?? PDF_PAGES, maxChars = limits.maxChars ?? PDF_MAX_CHARS;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || BLOCKED_HOSTS.test(u.hostname)) return null;
  if (!(await robotsAllows(u.toString()))) return null;
  try {
    const res = await publicFetch(u, { headers: { "user-agent": userAgent(), accept: "application/pdf" }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok || !/pdf|octet-stream/i.test(res.headers.get("content-type") ?? "pdf")) return null;
    if (Number(res.headers.get("content-length") ?? 0) > maxBytes) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes || String.fromCharCode(...buf.slice(0, 4)) !== "%PDF") return null;
    const { getDocumentProxy } = await import("unpdf");
    const doc = await getDocumentProxy(buf, { verbosity: 0 });
    const pages: string[] = [];
    for (let i = 1; i <= Math.min(doc.numPages, maxPages); i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      pages.push(tc.items.map((x) => ("str" in x ? x.str : "")).join(" "));
    }
    const text = pages.join("\n").replace(/[ \t]+/g, " ").replace(/\n{2,}/g, "\n").trim().slice(0, maxChars);
    return text.length >= 200 ? { url: res.url || u.toString(), text } : null;
  } catch {
    return null;
  }
}

/** Read an article. Null when it's a record URL, a blocked outlet, disallowed by robots.txt, unreachable or empty.
 *  `pdfs` = the tender-notice PDFs it links to (noticePdfLinks), for the fact-check to read too. */
export async function readArticle(url: string, timeoutMs = 15_000): Promise<{ url: string; text: string; pdfs?: string[] } | null> {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || BLOCKED_HOSTS.test(u.hostname) || isRecordUrl(url)) return null;
  if (!(await robotsAllows(u.toString()))) return null;
  try {
    const res = await publicFetch(u, { headers: { "user-agent": userAgent(), accept: "text/html" }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok || !/html/i.test(res.headers.get("content-type") ?? "html")) return null;
    const html = (await res.text()).slice(0, 3_000_000);
    const text = articleText(html);
    const pdfs = noticePdfLinks(html, res.url || u.toString());
    return text.length >= 200 ? { url: res.url, text, ...(pdfs.length ? { pdfs } : {}) } : null;
  } catch {
    return null;
  }
}
