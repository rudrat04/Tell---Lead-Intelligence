import type { Pack } from "@tell/config";
import { HaikuClient, readTenderMail, type LlmClient } from "@tell/extract";
import { storeTenders, tenderFrom, neonUsage, type TenderRow, type UsageStore } from "@tell/pipeline";
import { getDb, companySeeds, and, eq, inArray } from "@tell/db";
import { googleAccessToken } from "./gmail.js";
import type { GmailMessage } from "./bounces.js";

/**
 * Tender alerts from your mailbox, read automatically: the portals (GeM, CPPP, state e-procurement) can't be read by a
 * program, but they and the tender services email the tenders that match the keywords you set. Every day, before the
 * opportunity digest, the mails matching TENDER_MAIL_QUERY (default: tender / bid / RFP words in the subject, or from a
 * government portal, last 4 days, never your own) are read once each (gmail.readonly, the same token as the bounce
 * reader), Haiku lists the tenders each one carries, every value held to the mail's words (extract/tender-mail.ts), and
 * they are stored like an imported export (pipeline/tender-import.ts `storeTenders`): each tender is a signal for the
 * businesses that can bid on it or sell to the winner. Only the tender's own lines are kept, never the mail. Caps:
 * TENDER_MAIL_PER_RUN (20) mails, TENDER_MAIL_DAILY_CAP_USD (0.03, usage_daily "haiku_tender_mail"). Counts only.
 */

const DEFAULT_QUERY = "newer_than:4d -from:me (subject:(tender OR tenders OR bid OR bids OR RFP OR RFQ OR EOI OR NIT OR \"bid alert\") OR from:(gem.gov.in OR eprocure.gov.in OR nic.in))";
const SEEN = "tender_mail";

interface Part { mimeType?: string; headers?: { name: string; value: string }[]; body?: { data?: string }; parts?: Part[] }
const decode = (d?: string) => (d ? Buffer.from(d.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8") : "");
const walk = (p: Part | undefined, out: Part[] = []): Part[] => { if (p) { out.push(p); for (const c of p.parts ?? []) walk(c, out); } return out; };
const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", "#39": "'", rsquo: "'", lsquo: "'", ndash: "-", mdash: "-", rupee: "₹" };

/** An alert's HTML as plain text (pure; exported for tests): table cells joined by " | ", rows and blocks on their own
 *  lines, links kept as "text (url)" so a tender's own link survives. */
export function mailHtmlText(html: string): string {
  return html.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<a\b[^>]*href=["']?(https?:[^"' >]+)["']?[^>]*>([\s\S]*?)<\/a>/gi, (_, u: string, t: string) => `${t.replace(/<[^>]+>/g, " ").trim()} (${u})`)
    .replace(/<\/(td|th)>/gi, " | ").replace(/<(br|\/tr|\/p|\/div|\/li|\/h\d)\b[^>]*>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&(#?\w+);/g, (m, e: string) => ENT[e.toLowerCase()] ?? (/^#\d+$/.test(e) ? String.fromCharCode(Number(e.slice(1))) : m))
    .replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/[ |]*\|[ ]*$/gm, "").replace(/\n{2,}/g, "\n").trim();
}

/** A mail's subject and readable text (pure; exported for tests): plain text when it has one, else its HTML as text. */
export function mailText(m: GmailMessage): { subject: string; text: string } {
  const parts = walk(m.payload as Part | undefined);
  const subject = parts.flatMap((p) => p.headers ?? []).find((h) => h.name.toLowerCase() === "subject")?.value ?? "";
  const plain = parts.filter((p) => p.mimeType === "text/plain").map((p) => decode(p.body?.data)).join("\n").trim();
  const html = parts.filter((p) => p.mimeType === "text/html").map((p) => decode(p.body?.data)).join("\n");
  const text = plain.length >= 80 ? plain : html ? mailHtmlText(html) : plain;
  return { subject, text: text.replace(/\r/g, "").slice(0, 15_000) };
}

export interface TenderMailDeps {
  llm?: (LlmClient & { spent?: number }) | null;
  usage?: UsageStore;
  /** the mails to read (tests); default = Gmail */
  mails?: () => Promise<{ id: string; message: GmailMessage }[] | { skipped: string }>;
}

async function gmailMails(query: string, max: number): Promise<{ id: string; message: GmailMessage }[] | { skipped: string }> {
  let token: string;
  try { token = await googleAccessToken(); } catch (e) { return { skipped: (e as Error).message.slice(0, 120) }; }
  const api = (path: string) => fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  const list = await api(`messages?q=${encodeURIComponent(query)}&maxResults=${Math.min(100, max * 3)}`);
  if (list.status === 403) return { skipped: "no read scope: re-run pnpm google:auth to add gmail.readonly" };
  if (!list.ok) return { skipped: `Gmail list failed: HTTP ${list.status}` };
  const ids = ((await list.json()) as { messages?: { id: string }[] }).messages ?? [];
  // each mail once: the ones already read are skipped before they are fetched
  const seen = new Set(ids.length ? (await getDb().select({ id: companySeeds.sourceId }).from(companySeeds).where(and(eq(companySeeds.source, SEEN), inArray(companySeeds.sourceId, ids.map((i) => i.id))))).map((r) => r.id) : []);
  const out: { id: string; message: GmailMessage }[] = [];
  for (const { id } of ids) {
    if (seen.has(id) || out.length >= max) continue;
    const res = await api(`messages/${id}?format=full`);
    if (res.ok) out.push({ id, message: (await res.json()) as GmailMessage });
  }
  return out;
}

/** Read the new tender alerts and store their tenders. Returns counts only (CI logs are public). */
export async function runTenderMail(pack: Pack, opts: { now?: Date; write?: boolean; deps?: TenderMailDeps } = {}): Promise<{ status: "ok" | "skipped"; reason?: string; mails: number; tenders: number }> {
  const now = opts.now ?? new Date(), usage = opts.deps?.usage ?? neonUsage();
  if (process.env.TENDER_MAIL === "off") return { status: "skipped", reason: "TENDER_MAIL=off", mails: 0, tenders: 0 };
  const capUsd = Number(process.env.TENDER_MAIL_DAILY_CAP_USD ?? 0.03), max = Number(process.env.TENDER_MAIL_PER_RUN ?? 20);
  let llm = opts.deps?.llm;
  if (llm === undefined) { const left = capUsd - (await usage.spentToday("haiku_tender_mail")); llm = process.env.ANTHROPIC_API_KEY && left > 0.001 ? new HaikuClient({ capUsd: left }) : null; }
  if (!llm) return { status: "skipped", reason: "no Haiku budget or key", mails: 0, tenders: 0 };
  const got = await (opts.deps?.mails ?? (() => gmailMails(process.env.TENDER_MAIL_QUERY || DEFAULT_QUERY, max)))().catch((e: Error) => ({ skipped: e.message.slice(0, 120) }));
  if ("skipped" in got) return { status: "skipped", reason: got.skipped, mails: 0, tenders: 0 };
  // tenders are in the pack's first working region unless it has none (India for an India-first pack)
  const region = pack.meta.regions[0] ?? "India";
  let mails = 0, stored = 0;
  for (const { id, message } of got) {
    const { subject, text } = mailText(message);
    const before = llm.spent ?? 0;
    const rows = await readTenderMail(llm, subject, text).catch(() => null);
    if (llm.spent != null) await usage.addSpend("haiku_tender_mail", llm.spent - before, capUsd);
    if (!rows) continue; // a failed read is tried again next run
    mails++;
    const tenders = rows.map((r) => tenderFrom({ id: r.id, title: r.title, org: r.org, quantity: r.quantity, bidEnd: r.bidEnd, published: r.published, emd: r.emd, value: r.value, location: r.location, url: r.url }, now))
      .filter((t): t is TenderRow => !!t);
    if (opts.write !== false) {
      stored += await storeTenders(tenders, { region, now, via: "email" });
      await getDb().insert(companySeeds).values({ source: SEEN, sourceId: id, domain: null, fitPass: tenders.length > 0, reason: `${tenders.length} tenders`, siteCheckedAt: now, updatedAt: now })
        .onConflictDoNothing();
    } else stored += tenders.length;
  }
  return { status: "ok", mails, tenders: stored };
}
