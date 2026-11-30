import type { Pack } from "@tell/config";
import { scoreBeneficiary } from "@tell/intel";
import { STAGE_STRENGTH, stageRank } from "@tell/extract";
import { eventChecksFor, gateEvent, type EventCheckDeps, type EventToCheck } from "../event-checks.js";
import type { EventCheck } from "@tell/extract";
import { crores, tooBigToBid } from "../size-fit.js";
import { supplierBlocked } from "../trades.js";
import type { TraceRow } from "./trace.js";
import { MATCHES_PER_ACCOUNT, type OppLead, type OppRunStats, asScored, sweet } from "./shared.js";

/** The fact-check gate: an event stands for a company only with a need its trade serves, at the right stage and place. */

// ------------------------------------------------------------------------------------------------ event fact-check

/** a lead's events that are fact-checked: all it matched (checks are cached per article, so only new ones cost) */
const EVENTS_GATED = MATCHES_PER_ACCOUNT;

/**
 * Keep only the news / signal events that pass the fact-check (pipeline/event-checks.ts `gateEvent`), re-scored by
 * their stage (buying > committed > early); a lead with none left is dropped. Federal recompetes and opportunities
 * with `verify: false` pass as they are. Checks are made for the first `want` candidates' events, strongest first.
 */
export async function gateLeads(cands: OppLead[], pack: Pack, opts: { now: Date; write: boolean; want: number; deps?: EventCheckDeps; trace?: TraceRow[] }): Promise<{ leads: OppLead[]; made: number; dropped: NonNullable<OppRunStats["eventDropped"]>; checks: Map<string, EventCheck>; entities: Map<string, string> }> {
  const cfg = pack.opportunities;
  const general = (c: OppLead) => { const op = cfg.opportunities[c.opportunity.id]; return op && op.kind !== "usaspending_expiring" && op.verify ? op : null; };
  const toCheck: EventToCheck[] = [];
  // every candidate's top events, strongest lead first: many companies share one event, so the run's new checks
  // (EVENT_CHECKS_PER_RUN) go to distinct articles down the list, never to the same few
  for (const c of cands) if (general(c)) for (const e of c.events.slice(0, EVENTS_GATED)) toCheck.push({ url: e.url, quote: e.quote, entityName: e.entityName, ...(e.text ? { text: e.text } : {}) });
  const { checks, made } = await eventChecksFor(toCheck, pack, { now: opts.now, write: opts.write, ...(opts.deps ? { deps: opts.deps } : {}) });
  const dropped: NonNullable<OppRunStats["eventDropped"]> = {};
  const out: OppLead[] = [];
  const blocked = supplierBlocked(cfg);
  for (const c of cands) {
    const op = general(c);
    if (!op) { out.push(c); continue; }
    const roster = op.roster ? cfg.rosters[op.roster] : undefined;
    if (!roster) { opts.trace?.push({ accountId: c.account.id, opportunity: c.opportunity.id, stage: "gate", reason: "no-roster", score: c.score.score }); continue; }
    const kept: OppLead["events"] = [];
    for (const e of c.events.slice(0, EVENTS_GATED)) {
      const raw = checks.get(e.url), ck = raw && { ...raw, needs: raw.needs.filter((n) => !blocked(n)) };
      const g = gateEvent(ck, op, roster, c.account.region, cfg.min_stage, e.region ?? null, op.roster, cfg.exclude_entity_industries.filter((i) => !(op.allow_entity_industries ?? []).includes(i)), opts.now);
      if (!g.ok) { dropped[g.why] = (dropped[g.why] ?? 0) + 1; opts.trace?.push({ accountId: c.account.id, opportunity: c.opportunity.id, eventUrl: e.url, stage: "gate", reason: g.why, score: c.score.score }); continue; }
      // a public tender far larger than the firm can bid on (selling to the winner is still open: via_winner needs pass)
      if (ck!.gov && g.need.role !== "via_winner" && tooBigToBid(crores(`${ck!.gov.tender?.quantity ?? ""} ${ck!.gov.tender?.scope ?? ""} ${e.quote} ${ck!.happened}`), c.account.sizeBand)) { dropped["too-big"] = (dropped["too-big"] ?? 0) + 1; opts.trace?.push({ accountId: c.account.id, opportunity: c.opportunity.id, eventUrl: e.url, stage: "gate", reason: "too-big", score: c.score.score }); continue; }
      kept.push({ ...e, strength: STAGE_STRENGTH[g.stage], need: g.need, stage: g.stage, happened: ck!.happened, stageQuote: ck!.stageQuote, factQuote: ck!.quote, entitySells: ck!.entitySells, gov: ck!.gov ?? null,
        reasons: [...e.reasons.filter((r) => r.startsWith("based in")), `they will need ${g.need.what}`, `stage: ${g.stage}${ck!.stageQuote ? ` ("${ck!.stageQuote}")` : ""}`] });
    }
    if (!kept.length) { opts.trace?.push({ accountId: c.account.id, opportunity: c.opportunity.id, stage: "gate", reason: "no event passed the gate", score: c.score.score }); continue; }
    // a request you can answer now leads; then the newest
    kept.sort((x, y) => stageRank(y.stage) - stageRank(x.stage) || y.endDate.getTime() - x.endDate.getTime());
    const score = scoreBeneficiary(kept.map((e) => asScored(op, { fit: e.fit, amount: 0, date: e.endDate, facts: e }, c.facts)), sweet(op), null, opts.now);
    out.push({ ...c, events: kept, score });
  }
  out.sort((a, b) => b.score.score - a.score.score);
  const entities = new Map(toCheck.map((e) => [e.url, e.entityName]));
  return { leads: out, made, dropped, checks, entities };
}
