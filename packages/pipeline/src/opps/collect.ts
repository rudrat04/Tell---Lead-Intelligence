import { inScope, type Pack, type Roster } from "@tell/config";
import { getDb, marketEvents, inArray, sql } from "@tell/db";
import { eventChecksFor, type EventCheckDeps } from "../event-checks.js";
import { fillOrder, signalReport } from "../signal-report.js";
import { watchTenders, tendersToWatch, runAwardWatch, type AwardWatchDeps } from "../award-watch.js";
import { withCodeFeeds } from "../feeds.js";
import { tradesFrom, upsertTrades, activeTrades, withTrades } from "../trades.js";
import { collectEvents } from "./events.js";
import { matchOpportunity } from "./match.js";
import { SAM_UEI_PER_DAY, refreshRoster, resolveRoster, samWebsites } from "./rosters.js";
import { oppDelivers, oppInScope, rosterRegions } from "./scope.js";
import { type Fetch, type OppRunStats, eventsOpp, isLive } from "./shared.js";
import { tracked } from "../source-runs.js";

/** Collection: rosters, events, fact-checks, trades and matches for one run (pnpm opps). */

/** Live news / signal events of the opportunities in scope, newest first (the ones the fact-check reads). */
async function liveGeneralEvents(pack: Pack, now: Date): Promise<{ url: string; quote: string; entityName: string; region: string | null; text?: string | null }[]> {
  const cfg = pack.opportunities;
  const src = Object.entries(cfg.opportunities).filter(([id, op]) => op.kind !== "usaspending_expiring" && !op.events_from
    && (oppInScope(op, pack) || Object.entries(cfg.opportunities).some(([x, y]) => oppInScope(y, pack) && eventsOpp(x, y) === id)));
  if (!src.length) return [];
  const ops = new Map(src);
  const rows = await getDb().select().from(marketEvents).where(inArray(marketEvents.opportunity, src.map(([id]) => id))).orderBy(sql`${marketEvents.eventDate} desc nulls last`);
  const seen = new Set<string>();
  return rows.filter((r) => !seen.has(r.url) && !!seen.add(r.url) && isLive(ops.get(r.opportunity)!, r, cfg.window_days, now) && r.entityName !== "?")
    .map((r) => { const f = (r.facts ?? {}) as { region?: string | null; text?: string | null }; return { url: r.url, quote: r.quote, entityName: r.entityName, region: f.region ?? null, text: f.text ?? null }; });
}

/**
 * The whole collection side: rosters (when due) and their resolution, events, the fact-check of live events (whose
 * verified needs name trades: pipeline/trades.ts), the trades' own company searches and resolution, then matches.
 * Returns the pack with the active trades in it: ranking needs the same rosters and opportunities.
 */
export async function collectOpportunities(pack00: Pack, opts: { now?: Date; fetch?: Fetch; only?: "roster" | "events" | "match"; force?: boolean; events?: EventCheckDeps; awards?: AwardWatchDeps } = {}): Promise<Pick<OppRunStats, "rosters" | "events" | "matches" | "trades" | "awards" | "fillOrder"> & { pack: Pack }> {
  // (your imported tenders and the pollution boards' consents are opportunities of their own: pipeline/tender-import.ts,
  // pipeline/consent-minutes.ts)
  const pack0 = withCodeFeeds(pack00);
  const now = opts.now ?? new Date(), cfg0 = pack0.opportunities, scope = pack0.meta.regions;
  const out: Pick<OppRunStats, "rosters" | "events" | "matches" | "trades" | "awards" | "fillOrder"> = { rosters: {}, events: {}, matches: 0 };
  const refresh = async (p: Pack, rosters: [string, Roster][]) => {
    for (const [id, r] of rosters) {
      if (!inScope(scope, rosterRegions(r)) || r.paused) continue; // a paused region or roster: no searches, no lookups
      const f = await tracked(`roster_search:${id}`, () => refreshRoster(id, r, { ...opts, pack: p }), { refreshed: false, awards: 0, members: 0 },
        { now, items: (x) => x.members, skipped: (x) => (x.refreshed ? null : "not due") });
      // the day's SAM requests shared between rosters (the first one would otherwise take them all for weeks)
      const fedCount = Object.values(p.opportunities.rosters).filter((x) => x.kind === "usaspending_awardees").length || 1;
      const share = Math.max(1, Math.ceil(SAM_UEI_PER_DAY() / fedCount));
      const sam = r.kind === "usaspending_awardees" ? await samWebsites(id, { maxRequests: share }).catch(() => ({ requests: 0, checked: 0, withSite: 0 })) : undefined;
      const res = await resolveRoster(id, r, p, opts).catch(() => ({ looked: 0, resolved: 0, pending: 0 }));
      out.rosters![id] = { ...f, ...res, sam };
    }
  };
  if (!opts.only || opts.only === "events") for (const [id, op] of Object.entries(cfg0.opportunities)) {
    // (an in-scope opportunity may read events another one collects: collect those too)
    const used = Object.entries(cfg0.opportunities).some(([oid, o]) => oppInScope(o, pack0) && eventsOpp(oid, o) === id);
    if (!oppInScope(op, pack0) && !used) continue;
    const r = op.roster ? cfg0.rosters[op.roster] : undefined;
    if (r || op.kind !== "usaspending_expiring") out.events![id] = await tracked(`collect:${id}`, () => collectEvents(id, op, r, { ...opts, pack: pack0 }), { fetched: 0, stored: 0, errors: 1 },
      { now, items: (x) => x.stored, skipped: (x) => (x.skipped ? "not due" : null), failed: (x) => (x.errors ? `${x.errors} request${x.errors === 1 ? "" : "s"} failed` : null) });
  }
  // fact-check the live events (cached per article; new ones inside EVENT_CHECKS_PER_RUN) and record the trades their
  // verified needs name, so a need no roster covers finds its own companies this same run
  let named = 0, made = 0;
  if (!opts.only || opts.only === "events") {
    const evs = await liveGeneralEvents(pack0, now);
    const r = await tracked("articles", () => eventChecksFor(evs, pack0, { now, write: true, ...(opts.events ? { deps: opts.events } : {}) }), null, { now, items: (x) => x?.made ?? 0 });
    if (r) {
      made = r.made;
      const region = new Map(evs.map((e) => [e.url, e.region]));
      const ts = tradesFrom([...r.checks].map(([url, check]) => ({ check, eventRegion: region.get(url) ?? null })), pack0);
      if (pack0.opportunities.trades.enabled) named = await upsertTrades(ts, now);
      // open public tenders are watched for their result (the award names the customer for their suppliers)
      const ev = new Map(evs.map((e) => [e.url, e]));
      await watchTenders(tendersToWatch([...r.checks].flatMap(([url, check]) => { const e = ev.get(url); return e ? [{ url, check, entityName: e.entityName, headline: e.quote, region: e.region }] : []; })), now).catch(() => 0);
    }
    out.awards = await tracked("award_watch", () => runAwardWatch({ now, ...(opts.awards ? { deps: opts.awards } : {}) }), undefined, { now, items: (x) => (x as { found?: number } | undefined)?.found ?? 0 });
  }
  const trades = await activeTrades(pack0, now);
  const pack = withTrades(pack0, trades);
  // the trades' company searches first (they answer today's signals; inside search_per_day, each every
  // trades.refresh_days), then the pack's own rosters with what's left of the day's searches
  if (!opts.only || opts.only === "roster" || opts.only === "events") await refresh(pack, trades.map((t) => [t.id, pack.opportunities.rosters[t.id]!] as [string, Roster]));
  if (!opts.only || opts.only === "roster") {
    // fill order: rosters with signals and few companies first (the day's company searches are scarce), then the rest
    const rows = await signalReport(pack0, { now }).then((r) => r.industries.flatMap((i) => i.rosters)).catch(() => []);
    out.fillOrder = rows.length ? "signals" : "pack";
    await refresh(pack0, fillOrder(Object.keys(cfg0.rosters), rows).map((id) => [id, cfg0.rosters[id]!] as [string, Roster]));
  }
  out.trades = { named, active: trades.length, checks: made };
  if (!opts.only || opts.only === "match") for (const [id, op] of Object.entries(pack.opportunities.opportunities)) if (oppDelivers(op, pack)) out.matches! += await matchOpportunity(id, op, pack, opts);
  return { ...out, pack };
}
