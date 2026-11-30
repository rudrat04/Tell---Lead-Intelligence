import { inScope, type Pack, type Roster, type OpportunityDef } from "@tell/config";

/** Which rosters and opportunities run: working regions and paused rosters. */

/** Where a roster's companies are (federal awardees are US companies). */
export const rosterRegions = (r: Roster): string[] => (r.kind === "usaspending_awardees" ? ["United States of America"] : r.regions);
/** Is an opportunity inside the pack's working regions (pure)? Its roster's companies, a news opportunity's own region and
 *  its beneficiary regions must all be in scope (federal recompetes are US). Out of scope = paused: no events, matches
 *  or leads. */
export function oppInScope(op: OpportunityDef, pack: Pack): boolean {
  const scope = pack.meta.regions, r = op.roster ? pack.opportunities.rosters[op.roster] : undefined;
  if (!scope.length) return true;
  // a signals-only collector (no roster): its own region decides
  if (!op.roster && op.kind !== "usaspending_expiring") return op.kind === "signals" || inScope(scope, [op.region]);
  if (!r || !inScope(scope, rosterRegions(r))) return false;
  if (op.kind === "usaspending_expiring") return inScope(scope, ["United States of America"]);
  if ((op.kind === "news" || op.kind === "jobs") && !inScope(scope, [op.region])) return false;
  return !op.beneficiary_regions.length || inScope(scope, op.beneficiary_regions);
}
/** Is a roster paused in the pack (`paused: true`)? Its companies aren't searched or looked up and it gets no leads,
 *  but events keep being collected and checked, so pnpm signals:report still counts what it would have had. */
export const rosterPaused = (pack: Pack, id: string | undefined): boolean => !!(id && pack.opportunities.rosters[id]?.paused);
/** An opportunity that matches and delivers today: in scope and its roster not paused (pure). */
export const oppDelivers = (op: OpportunityDef, pack: Pack): boolean => oppInScope(op, pack) && !rosterPaused(pack, op.roster);
