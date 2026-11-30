import type { Pack } from "@tell/config";
import { HaikuClient, readTenderMail, type LlmClient } from "@tell/extract";
import { storeTenders, tenderFrom, tenderRows, sheetRecords, parseCsv, neonUsage, type TenderRow, type UsageStore } from "@tell/pipeline";
import { getDb, companySeeds, and, eq, inArray } from "@tell/db";
import { googleAccessToken } from "./gmail.js";
import type { GmailMessage } from "./bounces.js";
import { capOf } from "@tell/config";

/**
 * Tender alerts from your mailbox, read automatically: the portals (GeM, CPPP, state e-procurement) can't be read by a
 * program, but they and the tender services email the tenders that match the keywords you set. Every day, before the
 * opportunity digest, the mails matching TENDER_MAIL_QUERY (default: tender / bid / RFP words in the subject, or from a
 * government portal, last 4 days, never your own) are read once each (gmail.readonly, the same token as the bounce
 * reader), a spreadsheet attachment (.xlsx / .csv, BidEasy's daily sheet) is read by column like an export, otherwise
 * Haiku lists the tenders the mail carries, every value held to the mail's words (extract/tender-mail.ts), and
 * they are stored like an imported export (pipeline/tender-import.ts `storeTenders`): each tender is a signal for the
 * businesses that can bid on it or sell to the winner. Only the tender's own lines are kept, never the mail. Caps:
 * TENDER_MAIL_PER_RUN (20) mails, TENDER_MAIL_DAILY_CAP_USD (0.03, usage_daily "haiku_tender_mail"). Counts only.
 */

const DEFAULT_QUERY = "newer_than:4d -from:me (subject:(tender OR tenders OR bid OR bids OR RFP OR RFQ OR EOI OR NIT OR \"bid alert\") OR from:(gem.gov.in OR eprocure.gov.in OR nic.in OR bideasy.co.in OR infralens.in OR wootenders.com))";
/** spreadsheet attachments read (BidEasy sends its tenders as .xlsx), at most this size */
const ATTACH_MAX_BYTES = 5_000_000;
const SEEN = "tender_mail";

interface Part { mimeType?: string; filename?: string; headers?: { name: string; value: string }[]; body?: { data?: string; attachmentId?: string; size?: number }; parts?: Part[] }
/** a mail's attachment, downloaded: its file name and bytes */
export interface MailFile { name: string; data: Buffer }
/** spreadsheet attachments of a mail, by file name (pure; exported for tests) */
export const sheetParts = (m: GmailMessage) => walk(m.payload as Part | undefined).filter((p) => p.body?.attachmentId && /\.(xlsx|csv)$/i.test(p.filename ?? "") && (p.body.size ?? 0) <= ATTACH_MAX_BYTES);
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

/** An attachment's rows as records by header: .xlsx (the first sheet) or .csv. */
export async function fileRecords(f: MailFile): Promise<Record<string, string>[]> {
  if (/\.csv$/i.test(f.name)) return parseCsv(f.data.toString("utf8"));
  const { readSheet } = await import("read-excel-file/node");
  return sheetRecords((await readSheet(f.data)) as unknown[][]);
}

export interface TenderMailDeps {
  llm?: (LlmClient & { spent?: number }) | null;
  usage?: UsageStore;
  /** the mails to read (tests); default = Gmail */
  mails?: () => Promise<{ id: string; message: GmailMessage; files?: MailFile[] }[] | { skipped: string }>;
}

/** Mails matching `query` not yet read under `seen` (nor under any of `alsoSeen`: a mail another reader took), at most
 *  `max`, with their spreadsheet attachments. */
export async function gmailMails(query: string, max: number, seenSource: string = SEEN, alsoSeen: string[] = []): Promise<{ id: string; message: GmailMessage; files?: MailFile[] }[] | { skipped: string }> {
  let token: string;
  try { token = await googleAccessToken(); } catch (e) { return { skipped: (e as Error).message.slice(0, 120) }; }
  const api = (path: string) => fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  const list = await api(`messages?q=${encodeURIComponent(query)}&maxResults=${Math.min(100, max * 3)}`);
  if (list.status === 403) return { skipped: "no read scope: re-run pnpm google:auth to add gmail.readonly" };
  if (!list.ok) return { skipped: `Gmail list failed: HTTP ${list.status}` };
  const ids = ((await list.json()) as { messages?: { id: string }[] }).messages ?? [];
  // each mail once: the ones already read are skipped before they are fetched
  const seen = new Set(ids.length ? (await getDb().select({ id: companySeeds.sourceId }).from(companySeeds).where(and(inArray(companySeeds.source, [seenSource, ...alsoSeen]), inArray(companySeeds.sourceId, ids.map((i) => i.id))))).map((r) => r.id) : []);
  const out: { id: string; message: GmailMessage; files?: MailFile[] }[] = [];
  for (const { id } of ids) {
    if (seen.has(id) || out.length >= max) continue;
    const res = await api(`messages/${id}?format=full`);
    if (!res.ok) continue;
    const message = (await res.json()) as GmailMessage, files: MailFile[] = [];
    for (const p of sheetParts(message)) {
      const a = await api(`messages/${id}/attachments/${p.body!.attachmentId}`);
      if (a.ok) files.push({ name: p.filename!, data: Buffer.from(((await a.json()) as { data?: string }).data?.replace(/-/g, "+").replace(/_/g, "/") ?? "", "base64") });
    }
    out.push({ id, message, files });
  }
  return out;
}

/** Read the new tender alerts and store their tenders. Returns counts only (CI logs are public). */
export async function runTenderMail(pack: Pack, opts: { now?: Date; write?: boolean; deps?: TenderMailDeps } = {}): Promise<{ status: "ok" | "skipped"; reason?: string; mails: number; tenders: number }> {
  const now = opts.now ?? new Date(), usage = opts.deps?.usage ?? neonUsage();
  if (process.env.TENDER_MAIL === "off") return { status: "skipped", reason: "TENDER_MAIL=off", mails: 0, tenders: 0 };
  const capUsd = capOf("TENDER_MAIL_DAILY_CAP_USD"), max = capOf("TENDER_MAIL_PER_RUN");
  let llm = opts.deps?.llm;
  if (llm === undefined) { const left = capUsd - (await usage.spentToday("haiku_tender_mail")); llm = process.env.ANTHROPIC_API_KEY && left > 0.001 ? new HaikuClient({ capUsd: left }) : null; }
  if (!llm) return { status: "skipped", reason: "no Haiku budget or key", mails: 0, tenders: 0 };
  const got = await (opts.deps?.mails ?? (() => gmailMails(process.env.TENDER_MAIL_QUERY || DEFAULT_QUERY, max)))().catch((e: Error) => ({ skipped: e.message.slice(0, 120) }));
  if ("skipped" in got) return { status: "skipped", reason: got.skipped, mails: 0, tenders: 0 };
  // tenders are in the pack's first working region unless it has none (India for an India-first pack)
  const region = pack.meta.regions[0] ?? "India";
  let mails = 0, stored = 0;
  for (const { id, message, files } of got) {
    // a spreadsheet attachment is the tender list itself (BidEasy's daily .xlsx): its rows are read by column, no AI
    let tenders: TenderRow[] = [];
    for (const f of files ?? []) tenders.push(...tenderRows(await fileRecords(f).catch(() => []), now).tenders);
    if (!tenders.length) {
      const { subject, text } = mailText(message);
      const before = llm.spent ?? 0;
      const rows = await readTenderMail(llm, subject, text).catch(() => null);
      if (llm.spent != null) await usage.addSpend("haiku_tender_mail", llm.spent - before, capUsd);
      if (!rows) continue; // a failed read is tried again next run
      tenders = rows.map((r) => tenderFrom({ id: r.id, title: r.title, org: r.org, quantity: r.quantity, bidEnd: r.bidEnd, published: r.published, emd: r.emd, value: r.value, location: r.location, url: r.url }, now))
        .filter((t): t is TenderRow => !!t);
    }
    mails++;
    if (opts.write !== false) {
      stored += await storeTenders(tenders, { region, now, via: "email" });
      await getDb().insert(companySeeds).values({ source: SEEN, sourceId: id, domain: null, fitPass: tenders.length > 0, reason: `${tenders.length} tenders`, siteCheckedAt: now, updatedAt: now })
        .onConflictDoNothing();
    } else stored += tenders.length;
  }
  return { status: "ok", mails, tenders: stored };
}
