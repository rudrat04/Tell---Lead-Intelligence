import { createHash } from "node:crypto";
import { inScope, type Pack } from "@tell/config";
import { getDb, marketEvents, companySeeds, and, eq, inArray, sql } from "@tell/db";
import { kspcbListing, kspcbPdf, isSourceEnabled, companyKey, type KspcbMinutes } from "@tell/watchers";
import { HaikuClient, readScannedConsents, type ScannedConsent, type ScannedMinutes } from "@tell/extract";
import { CONSENT_OPP, RENEWAL_OPP } from "./consent-minutes.js";
import { neonUsage, type UsageStore } from "./usage.js";

/**
 * Karnataka pollution board proceedings as signals (feeds.kspcb, policy.ts `kspcb_consents`): each new proceedings PDF
 * (scanned) is read once by Haiku as page images; approved consents to establish (new / expansion) and first consents
 * to operate become `public_consents` events, approved renewals `consent_renewals` events (when that feed is on). The
 * event text says it was read from a scan; the fact-check reads that text, never the PDF. Counts only.
 */

const SEEN = "kspcb_minutes";
const DAY = 86_400_000;
const hash = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 20);
const fmt = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const KIND: Record<string, string> = { establish: "consent for establishment (a new unit)", establish_expansion: "consent for establishment of an expansion", first_operate: "first consent for operation (the unit is commissioned)", renewal: "renewal of its consent for operation (the unit is running)" };

/** Event rows from one read (pure; exported for tests): approved plant consents, and approved renewals when asked. */
export function kspcbEvents(m: KspcbMinutes, read: ScannedMinutes, now: Date, renewals: boolean) {
  const date = read.meetingDate ?? m.date, at = new Date(`${date}T00:00:00Z`);
  const keep = (x: ScannedConsent) => x.decision === "approved" && (["establish", "establish_expansion", "first_operate"].includes(x.kind) || (renewals && x.kind === "renewal"));
  return read.items.filter(keep).map((x) => {
    const renewal = x.kind === "renewal", key = `kspcb:${hash(`${x.name}|${date}`)}`;
    const text = [`Karnataka State Pollution Control Board, State Level Enforcement Committee meeting of ${fmt(date)}: ${x.name}${x.place ? ` (${x.place})` : ""} was granted a ${KIND[x.kind]}${x.activity ? ` for: ${x.activity}` : ""}.`,
      ...(x.capacity ? [`Capacity: ${x.capacity}`] : []), ...(x.investment ? [`Investment: ${x.investment}`] : []), `As read from the scanned minutes: "${x.asPrinted}"`,
      "Country: India", "State: Karnataka", "Source: the board's published proceedings (a scanned PDF, read page by page)."].join("\n");
    return { opportunity: renewal ? RENEWAL_OPP : CONSENT_OPP, key, entityName: x.name, entityKey: companyKey(x.name), owner: "Karnataka State Pollution Control Board",
      quote: `${x.name}: ${KIND[x.kind]}${x.place ? `, ${x.place.slice(0, 80)}` : ""} (KSPCB SLEC, ${fmt(date)})`, url: `${m.url}#${key}`, eventDate: at > now ? now : at,
      facts: { region: "India", state: "Karnataka", text, source: "kspcb_minutes", kind: x.kind, scanned: true }, firstSeenAt: now, lastSeenAt: now };
  });
}

export interface KspcbDeps { list?: () => Promise<KspcbMinutes[]>; pdf?: (url: string) => Promise<string | null>; read?: (pdfBase64: string) => Promise<ScannedMinutes>; usage?: UsageStore }

export async function runKspcb(pack: Pack, opts: { now?: Date; write?: boolean; deps?: KspcbDeps } = {}): Promise<{ status: "ok" | "skipped"; reason?: string; minutes: number; rows: number; events: number; failed: number }> {
  const now = opts.now ?? new Date(), cfg = pack.opportunities.feeds?.kspcb, none = { minutes: 0, rows: 0, events: 0, failed: 0 };
  if (!cfg?.enabled) return { status: "skipped", reason: "feeds.kspcb off", ...none };
  if (!isSourceEnabled("kspcb_consents")) return { status: "skipped", reason: "off in policy.ts", ...none };
  if (!inScope(pack.meta.regions, ["India"])) return { status: "skipped", reason: "India is not a working region", ...none };
  const usage = opts.deps?.usage ?? neonUsage(), capUsd = Number(process.env.KSPCB_DAILY_CAP_USD ?? 0.05);
  const left = capUsd - (await usage.spentToday("haiku_kspcb"));
  if (!opts.deps?.read && (!process.env.ANTHROPIC_API_KEY || left <= 0.005)) return { status: "skipped", reason: "no Haiku budget or key", ...none };
  const llm = opts.deps?.read ? null : new HaikuClient({ capUsd: left });
  const links = (await (opts.deps?.list ?? kspcbListing)().catch(() => [] as KspcbMinutes[])).filter((l) => now.getTime() - Date.parse(`${l.date}T00:00:00Z`) <= cfg.max_age_days * DAY);
  if (!links.length) return { status: "ok", ...none };
  const db = getDb(), write = opts.write !== false;
  const seen = new Set((await db.select({ id: companySeeds.sourceId }).from(companySeeds).where(and(eq(companySeeds.source, SEEN), inArray(companySeeds.sourceId, links.map((l) => hash(l.url)))))).map((r) => r.id));
  const out = { ...none }, renewals = !!pack.opportunities.feeds?.consent_renewals?.enabled;
  for (const m of links.filter((l) => !seen.has(hash(l.url))).slice(0, cfg.per_run)) {
    const pdf = await (opts.deps?.pdf ?? kspcbPdf)(m.url).catch(() => null);
    if (!pdf) { out.failed++; continue; }
    const before = llm?.spent ?? 0;
    const read = await (opts.deps?.read ?? ((b: string) => readScannedConsents(llm!, b)))(pdf).catch(() => null);
    if (llm) await usage.addSpend("haiku_kspcb", llm.spent - before, capUsd);
    if (!read) { out.failed++; continue; }
    const evs = kspcbEvents(m, read, now, renewals);
    out.minutes++; out.rows += read.items.length; out.events += evs.length;
    if (!write) continue;
    for (const e of evs) await db.insert(marketEvents).values(e).onConflictDoUpdate({ target: [marketEvents.opportunity, marketEvents.key], set: { lastSeenAt: now, facts: sql`excluded.facts` } });
    await db.insert(companySeeds).values({ source: SEEN, sourceId: hash(m.url), domain: null, fitPass: evs.length > 0, reason: `${evs.length} events`, siteCheckedAt: now, updatedAt: now }).onConflictDoNothing();
  }
  return { status: "ok", ...out };
}
