/**
 * Opportunity-led leads (pack opportunities.yaml, `pnpm opps`): find the event first, then the companies that can
 * benefit from it. Event kinds: usaspending_expiring (a federal contract ending = a recompete for other contractors),
 * news (headlines: a plant, land, mass hiring, layoffs, a new leader, a new hospital; the company in the headline is
 * never resolved), signals (what the sources already collect: funding, approvals, permits, importers). Roster kinds:
 * usaspending_awardees, company_search (Exa company search: machinery makers, crane makers, customs brokers ...),
 * import (your list).
 *   1. roster   past winners per NAICS code (and set-aside family) from USASpending, refreshed every refresh_days;
 *               names resolve to websites through the niche resolvers (free ways first, Exa inside its budget)
 *   2. events   contracts ending in the window, the incumbent stored by name only
 *   3. match    in code (intel/opportunity.ts): NAICS, set-aside gate, agency, size; the incumbent never matches
 *   4. rank     per beneficiary over all its events: opportunity + fit + timing + buyer
 *   5. people   the opportunity's buyers (Head of BD / Capture first) at the top of the pool
 * Prints counts only (CI logs are public).
 */
export { MATCHES_PER_ACCOUNT, type OppLead, type OppRunStats, eventsOpp, isLive, liveSince, nearestEnd, roundRobin, timingLine, timingFor } from "./opps/shared.js";
export { oppDelivers, oppInScope, rosterPaused, rosterRegions } from "./opps/scope.js";
export { type PlacesSearch, SAM_UEI_PER_DAY, foreignDomain, importRoster, listRow, placesMembers, refreshRoster, resolveRoster, rosterRecords, samWebsites, searchMembers } from "./opps/rosters.js";
export { collectEvents, jobsEvents, newsEvents, storedEvent, storedGeneral } from "./opps/events.js";
export { matchOpportunity } from "./opps/match.js";
export { gateLeads } from "./opps/gate.js";
export { FIT_CHECK_DAYS, type FitDeps, fitSettled, proveFits, siteWords } from "./opps/fit.js";
export { attachPrecedents, explainLeads, rankOpportunityLeads } from "./opps/rank.js";
export { collectOpportunities } from "./opps/collect.js";
export { writeTrace, traceFor, type TraceRow, type TraceStage } from "./opps/trace.js";
export { leadReady, checkLeads, readyLine, type LeadCheck } from "./opps/qa.js";
