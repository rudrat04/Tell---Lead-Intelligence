import { inScope, type Pack } from "@tell/config";
import { getDb, marketEvents, companySeeds, and, eq, sql } from "@tell/db";
import { tgpcbList, tgpcbUnit, companyKey, isSourceEnabled, TGPCB_PAGES, type TgpcbCertificate, type TgpcbList } from "@tell/watchers";
import { CONSENT_OPP, RENEWAL_OPP } from "./consent-minutes.js";

/**
 * Telangana pollution board certificates as signals (feeds.tgpcb, policy.ts `tgpcb_consents`). Both report pages list
 * every certificate ever issued; a certificate's number grows with each new one, so new = above the highest number seen
 * on the last run (company_seeds `tgpcb_mark`, one row per list). The first run takes the newest `first_run` of each list.
 * Consents for Establishment (new units and "(CFE Exp)" expansions) join `public_consents`; Consents for Operation join
 * `consent_renewals` when that feed is on (the list doesn't say first or renewed: either way the unit runs and buys
 * service, AMC, O&M and cover; the fact-check reads what the row says). Mines, quarries and real estate are left out.
 * No AI, no date on the row: the event date is the day it was first listed. Counts only.
 */

const MARK = "tgpcb_mark";
const STATE = "Telangana", BOARD = "Telangana State Pollution Control Board";

export interface TgpcbEventRow {
  opportunity: string; key: string; entityName: string; entityKey: string; owner: string; quote: string; url: string; eventDate: Date;
  facts: Record<string, unknown>; firstSeenAt: Date; lastSeenAt: Date;
}

/** Event rows for new certificates (pure; exported for tests), skipped units left out. */
export function tgpcbEvents(list: TgpcbList, certs: TgpcbCertificate[], now: Date, url: string): TgpcbEventRow[] {
  const out: TgpcbEventRow[] = [];
  for (const c of certs) {
    const u = tgpcbUnit(c.text);
    if (u.skip) continue;
    const kind = list === "cfe" ? (u.expansion ? "consent for establishment of an expansion" : "consent for establishment (a new unit or expansion)") : "consent for operation (new or renewed: the list does not say which)";
    const key = `tgpcb:${list}:${c.id}`;
    const text = [`${BOARD}, approval certificates (published list): ${u.name} was issued a ${kind}.`, `As listed: "${u.address}"`,
      ...(u.district ? [`District: ${u.district}`] : []), "Country: India", `State: ${STATE}`,
      `Source: the board's public list of ${list === "cfe" ? "Consent for Establishment" : "Consent for Operation"} certificates; no date is printed, first listed ${now.toISOString().slice(0, 10)}.`].join("\n");
    out.push({ opportunity: list === "cfe" ? CONSENT_OPP : RENEWAL_OPP, key, entityName: u.name, entityKey: companyKey(u.name), owner: BOARD,
      quote: `${u.name}: ${kind}${u.district ? `, ${u.district} district` : ""} (TGPCB certificate ${c.id})`, url: `${url}#${key}`, eventDate: now,
      facts: { region: "India", state: STATE, text, source: `tgpcb_${list}`, kind: list === "cfe" ? (u.expansion ? "establish_expansion" : "establish") : "operate", ...(u.district ? { district: u.district } : {}) },
      firstSeenAt: now, lastSeenAt: now });
  }
  return out;
}

export interface TgpcbDeps { list?: (l: TgpcbList) => Promise<TgpcbCertificate[]>; mark?: { get: (l: TgpcbList) => Promise<number | null>; set: (l: TgpcbList, n: number) => Promise<void> } }
type ListRun = { listed: number; fresh: number; skipped: number; events: number };

/** Read both lists, store new certificates as events, move the marks (dry runs read only). */
export async function runTgpcb(pack: Pack, opts: { now?: Date; write?: boolean; deps?: TgpcbDeps } = {}): Promise<{ status: "ok" | "skipped"; reason?: string; cfe: ListRun; cfo: ListRun }> {
  const now = opts.now ?? new Date(), cfg = pack.opportunities.feeds?.tgpcb, zero = (): ListRun => ({ listed: 0, fresh: 0, skipped: 0, events: 0 });
  const res = { cfe: zero(), cfo: zero() };
  if (!cfg?.enabled) return { status: "skipped", reason: "feeds.tgpcb off", ...res };
  if (!isSourceEnabled("tgpcb_consents")) return { status: "skipped", reason: "off in policy.ts", ...res };
  if (!inScope(pack.meta.regions, ["India"])) return { status: "skipped", reason: "India is not a working region", ...res };
  const write = opts.write !== false;
  const mark = opts.deps?.mark ?? {
    get: async (l: TgpcbList) => { const r = await getDb().select({ reason: companySeeds.reason }).from(companySeeds).where(and(eq(companySeeds.source, MARK), eq(companySeeds.sourceId, l))); const n = Number(r[0]?.reason); return Number.isFinite(n) && n > 0 ? n : null; },
    set: async (l: TgpcbList, n: number) => { await getDb().insert(companySeeds).values({ source: MARK, sourceId: l, domain: null, fitPass: true, reason: String(n), siteCheckedAt: now, updatedAt: now }).onConflictDoUpdate({ target: [companySeeds.source, companySeeds.sourceId], set: { reason: String(n), siteCheckedAt: now, updatedAt: now } }); },
  };
  const renewals = !!pack.opportunities.feeds?.consent_renewals?.enabled;
  for (const list of (["cfe", "cfo"] as const).filter((l) => l === "cfe" || (cfg.cfo && renewals))) {
    const certs = await (opts.deps?.list ?? ((l: TgpcbList) => tgpcbList(l)))(list).catch(() => [] as TgpcbCertificate[]);
    const r = res[list];
    r.listed = certs.length;
    if (!certs.length) continue;
    const last = await mark.get(list);
    // first run: the newest first_run, mark at the top; later: the oldest per_run above the mark, so a backlog is taken
    // in order over the next runs and nothing is skipped
    const fresh = last == null ? certs.slice(0, cfg.first_run) : certs.filter((c) => c.id > last).sort((a, b) => a.id - b.id).slice(0, cfg.per_run);
    const evs = tgpcbEvents(list, fresh, now, TGPCB_PAGES[list]);
    r.fresh = fresh.length; r.events = evs.length; r.skipped = fresh.length - evs.length;
    if (!write) continue;
    for (const e of evs) await getDb().insert(marketEvents).values(e).onConflictDoUpdate({ target: [marketEvents.opportunity, marketEvents.key], set: { lastSeenAt: now, facts: sql`excluded.facts` } });
    const next = last == null ? certs[0]!.id : fresh.length ? Math.max(...fresh.map((c) => c.id)) : last;
    if (next !== last) await mark.set(list, next);
  }
  return { status: "ok", ...res };
}
