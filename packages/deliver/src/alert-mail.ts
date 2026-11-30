import type { Pack } from "@tell/config";
import { HaikuClient, readAlertMail, type LlmClient } from "@tell/extract";
import { alertEvents, storeAlertEvents, neonUsage, type AlertItem, type UsageStore } from "@tell/pipeline";
import { getDb, companySeeds } from "@tell/db";
import { gmailMails, mailText } from "./tender-mail.js";
import type { GmailMessage } from "./bounces.js";
import { capOf } from "@tell/config";

/**
 * Alert emails you subscribed to, read as signals (Dec 1 2026; pack `opportunities.feeds.alert_mail`, policy.ts
 * `alert_mail`). Free coverage the daily searches can't buy: Google Alerts for your clusters ("Chakan new plant",
 * "MIDC land allotted", "consent to establish"), LinkedIn / Naukri job alerts ("plant head new plant"). Google Alerts are
 * parsed in code (each headline and its article link; the fact-check reads the article); every other alert is listed by
 * Haiku, each value held to the email's words (extract/alert-mail.ts), and checked against those lines only (job sites
 * are never fetched). Each mail is read once (company_seeds `alert_mail`; mails the tender reader took are skipped).
 * Caps: feeds.alert_mail.per_run mails, ALERT_MAIL_DAILY_CAP_USD (0.03, usage_daily "haiku_alert_mail"). Counts only.
 */

const DEFAULT_QUERY = "newer_than:4d -from:me from:(googlealerts-noreply@google.com OR jobalerts-noreply@linkedin.com OR jobs-noreply@linkedin.com OR naukri.com OR naukrigulf.com OR indeed.com)";
const SEEN = "alert_mail";
const NOT_A_RESULT = /^(flag as irrelevant|see more results|edit this alert|unsubscribe|view all|google alert|you have received this email|send feedback|rss)/i;

const unwrap = (u: string): string | null => {
  const raw = u.replace(/&amp;/g, "&");
  try {
    const x = new URL(raw);
    const inner = /(^|\.)google\.[a-z.]+$/.test(x.hostname) ? x.searchParams.get("url") ?? x.searchParams.get("q") : raw;
    if (!inner || !/^https?:\/\//i.test(inner)) return null;
    const y = new URL(inner);
    return /(^|\.)google\.[a-z.]+$/.test(y.hostname) ? null : y.toString();
  } catch { return null; }
};

/** A Google Alert's results (pure; exported for tests): each "headline (google redirect)" line with its real article
 *  link, and the snippet on the line after it. Account links (flag, edit, unsubscribe) are not results. */
export function googleAlertItems(text: string, at: Date | null): AlertItem[] {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean), out: AlertItem[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(/^(.*?)\s*\((https?:\/\/www\.google\.[a-z.]+\/url\?[^)\s]+)\)\s*$/);
    if (!m || !m[1] || NOT_A_RESULT.test(m[1])) continue;
    const url = unwrap(m[2]!);
    if (!url) continue;
    const next = lines[i + 1] && !/\(https?:\/\//.test(lines[i + 1]!) ? lines[i + 1]! : "";
    out.push({ kind: "news", title: m[1].replace(/\s+/g, " ").trim(), url, org: null, lines: next ? [next] : [], at });
  }
  return out;
}

const fromOf = (m: GmailMessage) => ((m.payload as { headers?: { name: string; value: string }[] } | undefined)?.headers ?? []).find((h) => h.name.toLowerCase() === "from")?.value ?? "";
const dateOf = (m: GmailMessage) => { const d = ((m.payload as { headers?: { name: string; value: string }[] } | undefined)?.headers ?? []).find((h) => h.name.toLowerCase() === "date")?.value; const t = d ? Date.parse(d) : NaN; return Number.isNaN(t) ? null : new Date(t); };
/** what sent it, in plain words (pure; exported for tests) */
export const viaOf = (from: string) => (/googlealerts/i.test(from) ? "Google Alerts" : /linkedin/i.test(from) ? "LinkedIn job alert" : /naukri/i.test(from) ? "Naukri job alert" : /indeed/i.test(from) ? "Indeed job alert" : "an alert");

export interface AlertMailDeps {
  llm?: (LlmClient & { spent?: number }) | null;
  usage?: UsageStore;
  mails?: () => Promise<{ id: string; message: GmailMessage }[] | { skipped: string }>;
}

/** Read the new alert emails and store their items as events. Returns counts only (CI logs are public). */
export async function runAlertMail(pack: Pack, opts: { now?: Date; write?: boolean; deps?: AlertMailDeps } = {}): Promise<{ status: "ok" | "skipped"; reason?: string; mails: number; items: number }> {
  const now = opts.now ?? new Date(), cfg = pack.opportunities.feeds?.alert_mail, usage = opts.deps?.usage ?? neonUsage();
  if (!cfg?.enabled) return { status: "skipped", reason: "feeds.alert_mail off", mails: 0, items: 0 };
  if (process.env.ALERT_MAIL === "off") return { status: "skipped", reason: "ALERT_MAIL=off", mails: 0, items: 0 };
  const capUsd = capOf("ALERT_MAIL_DAILY_CAP_USD");
  let llm = opts.deps?.llm;
  if (llm === undefined) { const left = capUsd - (await usage.spentToday("haiku_alert_mail")); llm = process.env.ANTHROPIC_API_KEY && left > 0.001 ? new HaikuClient({ capUsd: left }) : null; }
  const got = await (opts.deps?.mails ?? (() => gmailMails(cfg.query || DEFAULT_QUERY, cfg.per_run, SEEN, ["tender_mail"])))().catch((e: Error) => ({ skipped: e.message.slice(0, 120) }));
  if ("skipped" in got) return { status: "skipped", reason: got.skipped, mails: 0, items: 0 };
  const region = pack.meta.regions[0] ?? "India";
  let mails = 0, items = 0;
  for (const { id, message } of got) {
    const from = fromOf(message), via = viaOf(from), at = dateOf(message) ?? now;
    const { subject, text } = mailText(message);
    let found: AlertItem[];
    if (/googlealerts/i.test(from)) found = googleAlertItems(text, at);
    else {
      if (!llm) continue; // no budget today: read it tomorrow
      const before = llm.spent ?? 0;
      const rows = await readAlertMail(llm, subject, text).catch(() => null);
      if (llm.spent != null) await usage.addSpend("haiku_alert_mail", llm.spent - before, capUsd);
      if (!rows) continue; // a failed read is tried again next run
      found = rows.map((r) => ({ kind: "listing" as const, title: r.title, url: r.url || null, org: r.org || null, lines: [r.place && `Location: ${r.place}`, r.detail].filter((x): x is string => !!x), at }));
    }
    const evs = alertEvents(found, region, cfg.max_age_days, now, via);
    mails++; items += evs.length;
    if (opts.write === false) continue;
    await storeAlertEvents(evs, now);
    await getDb().insert(companySeeds).values({ source: SEEN, sourceId: id, domain: null, fitPass: evs.length > 0, reason: `${evs.length} items`, siteCheckedAt: now, updatedAt: now }).onConflictDoNothing();
  }
  return { status: "ok", mails, items };
}
