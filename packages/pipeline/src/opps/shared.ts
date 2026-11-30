import { createHash } from "node:crypto";
import type { Roster, OpportunityDef, SetAsideFamily } from "@tell/config";
import { searchFedAwards } from "@tell/watchers";
import { timingFor, type MemberFacts, type BeneficiaryScore, type ScoredMatch } from "@tell/intel";
import type { Contact } from "@tell/people";
import { getDb, companySeeds, and, eq, inArray } from "@tell/db";
import type { Customer } from "../signal-contacts.js";
import type { SignalPerson } from "@tell/intel";
import { companyReach, type CompanyReach } from "../company-reach.js";
import type { EventNeed, Stage } from "@tell/extract";
import type { GateResult } from "../event-checks.js";
import { fillOrder } from "../signal-report.js";
import type { SignalOwners, LeadExplain, GovFacts, Precedent } from "@tell/extract";
import { eventChecks } from "@tell/db";
import { fitChecks } from "@tell/db";

/** Shared opportunity-path types and helpers: lead and run shapes, event liveness, scoring helpers, round-robin. */

export const DAY = 86_400_000;
/** an event is live while it was seen in the last few refreshes (a contract whose end date moved is re-read by then),
 *  never longer than window_days */
export const liveSince = (op: Pick<OpportunityDef, "refresh_days">, windowDays: number, now: Date) => new Date(now.getTime() - Math.min(windowDays, 3 * op.refresh_days) * DAY);
export const families = (xs: SetAsideFamily[]): (SetAsideFamily | null)[] => [null, ...xs];
export type FedRoster = Extract<Roster, { kind: "usaspending_awardees" }>;
export type FedOpp = Extract<OpportunityDef, { kind: "usaspending_expiring" }>;
type GenOpp = Exclude<OpportunityDef, FedOpp>;
/** the opportunity whose stored events this one reads (events_from shares another's news / signals) */
export const eventsOpp = (id: string, op: OpportunityDef) => (op.kind !== "usaspending_expiring" && op.events_from) || id;
/** is a stored event still live for this opportunity (pure) */
export function isLive(op: OpportunityDef, row: { lastSeenAt: Date; eventDate: Date | null }, windowDays: number, now: Date): boolean {
  if (!row.eventDate) return false;
  if (op.kind === "usaspending_expiring") return new Date(row.lastSeenAt) >= liveSince(op, windowDays, now) && new Date(row.eventDate) > now;
  return now.getTime() - new Date(row.eventDate).getTime() <= op.max_age_days * DAY;
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** Which of these queries are due (not run in the last `days`), using company_seeds as the log (`source`, id = hash). */
export async function dueQueries(source: string, qs: string[], days: number, now: Date): Promise<string[]> {
  if (!qs.length) return [];
  const db = getDb();
  const seen = new Map((await db.select({ id: companySeeds.sourceId, at: companySeeds.siteCheckedAt }).from(companySeeds)
    .where(and(eq(companySeeds.source, source), inArray(companySeeds.sourceId, qs.map(hash))))).map((r) => [r.id, r.at]));
  return qs.filter((q) => { const at = seen.get(hash(q)); return !at || now.getTime() - new Date(at).getTime() >= days * DAY; });
}
export async function markQuery(source: string, q: string, now: Date) {
  await getDb().insert(companySeeds).values({ source, sourceId: hash(q), fitPass: true, reason: "query", siteCheckedAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: [companySeeds.source, companySeeds.sourceId], set: { siteCheckedAt: now, updatedAt: now } });
}

export interface OppRunStats {
  rosters: Record<string, { refreshed: boolean; awards: number; members: number; looked: number; resolved: number; pending: number; sam?: { requests: number; checked: number; withSite: number } }>;
  events: Record<string, { fetched: number; stored: number; errors: number; skipped?: boolean }>;
  /** how rosters were ordered for filling: by their signals, or pack order when the report failed */
  fillOrder?: "signals" | "pack";
  matches: number; beneficiaries: number; held: number; pool: number; noContact: number; leads: number;
  proven?: number; unproven?: number; fitChecks?: number;
  /** the trades verified needs named this run, and how many are active (searched and matched) */
  trades?: { named: number; active: number; checks: number };
  /** the award watch: open tenders watched, searched this run, awards found, given up */
  awards?: { watching: number; checked: number; found: number; expired: number; bidders: number };
  /** event fact-checks made this run, and news / signal events dropped by the check, by reason */
  eventChecks?: number; eventDropped?: Partial<Record<Exclude<GateResult, { ok: true }>["why"], number>>;
}

export interface OppLead {
  account: { id: string; domain: string; name: string | null; description: string | null; region: string | null; sizeBand: string | null; segment: string | null };
  opportunity: { id: string; kind: OpportunityDef["kind"]; label: string; angle: string; follow: string; buyers: string[] };
  score: BeneficiaryScore;
  /** endDate: the contract's end date (federal), else the event's date */
  events: { id: string; quote: string; url: string; amount: number; endDate: Date; agency: string; naics: string; setAside: string | null; strength?: number; entityName: string; fit: number; reasons: string[]; firstSeenAt: Date;
    /** news / signal events, after the fact-check: the need this company can serve, the stage, what happened */
    need?: EventNeed; stage?: Stage; happened?: string; stageQuote?: string | null; entitySells?: string;
    /** the fact-check's sentence from the article, word for word (it often names the company in full: "Contoso Vidyut Vyapar Nigam (CVVN)") */
    factQuote?: string | null;
    /** where the event was found (the news search's country, the signalling company's region) */
    region?: string | null;
    /** a public body's notice facts (phase, tender card, officer, winner), from the fact-check */
    gov?: GovFacts | null;
    /** the event's own text when it has one (an imported tender row): the fact-check reads it, no page is fetched */
    text?: string | null }[];
  /** public tenders: who won this kind of work before (pipeline/precedents.ts), the event's own report left out */
  precedents?: Precedent[];
  /** public tenders sold through the winner: the winner or companies that won similar tenders, with their people */
  customers?: Customer[];
  /** "winner" = signalContacts / signalEntity are the tender's winner, not the public body behind the signal */
  signalSide?: "winner";
  evidence: MemberFacts["evidence"];
  facts: MemberFacts;
  contact: Contact | null;
  /** the fit proven from their own site (news / signal leads): what the event needs, and the sentence that shows they offer it */
  proof?: { need: string; quote: string; url: string } | null;
  /** people at the company behind the lead signal who deal with what it buys (procurement, projects, tenders): name,
   *  title and profile link only (pipeline/signal-contacts.ts) */
  signalContacts?: SignalPerson[];
  /** the signal's company by its full name (a headline acronym spelled out from the article) */
  signalEntity?: string;
  /** who owns the purchase there: department, titles, where the work is */
  signalOwner?: SignalOwners | null;
  /** the lead explained for you (why them, the play, the next step), written from its facts (extract/lead-explain.ts) */
  explain?: LeadExplain | null;
  /** the company's own inbox and phone, when nobody there is named or nobody has a sure email (pipeline/company-reach.ts) */
  companyReach?: CompanyReach | null;
}

export type Fetch = typeof searchFedAwards;


/** Up to `n` leads taken in turns across opportunities (each list strongest first), at most `per` from one (pure;
 *  exported for tests): every vertical gets its best leads in, whatever its score scale. */
export function roundRobin<T extends { opportunity: { id: string }; score: { score: number } }>(xs: T[], n: number, per: number): T[] {
  const by = new Map<string, T[]>();
  for (const x of [...xs].sort((a, b) => b.score.score - a.score.score)) by.set(x.opportunity.id, [...(by.get(x.opportunity.id) ?? []), x]);
  const lists = [...by.values()].sort((a, b) => b[0]!.score.score - a[0]!.score.score), out: T[] = [];
  for (let i = 0; i < per && out.length < n; i++) for (const l of lists) { if (out.length >= n) break; if (l[i]) out.push(l[i]!); }
  return out;
}

export const sweet = (op: OpportunityDef): [number, number] => (op.kind === "usaspending_expiring" ? op.sweet_spot_days : [0, 0]);
/** one matched event as the scorer sees it (pure) */
export function asScored(op: OpportunityDef, e: { fit: number; amount: number; date: Date; facts: unknown }, member: MemberFacts): ScoredMatch {
  const f = (e.facts ?? {}) as { setAside?: string | null; strength?: number };
  return op.kind === "usaspending_expiring" ? { fit: e.fit, amount: e.amount, endDate: e.date, largest: member.largest, setAside: !!f.setAside }
    : { fit: e.fit, amount: 0, endDate: e.date, strength: f.strength ?? 3, observedAt: e.date };
}

/** The lead's timing line (pure): days to the nearest end date for contracts, else how fresh the newest event is. */
export function timingLine(l: Pick<OppLead, "events" | "opportunity">, now: Date): string {
  if (l.opportunity.kind === "usaspending_expiring") { const e = nearestEnd(l, now); return e ? `ends ${e.date} (${e.days} days)` : ""; }
  const newest = [...l.events].sort((a, b) => b.endDate.getTime() - a.endDate.getTime())[0];
  if (!newest) return "";
  const d = Math.max(0, Math.round((now.getTime() - newest.endDate.getTime()) / DAY));
  return `newest event ${d === 0 ? "today" : `${d} day${d === 1 ? "" : "s"} ago`} (${newest.endDate.toISOString().slice(0, 10)})`;
}

/** Days to the nearest end date, for the lead's timing line (pure). */
export function nearestEnd(l: Pick<OppLead, "events">, now: Date): { days: number; date: string } | null {
  const e = [...l.events].sort((a, b) => a.endDate.getTime() - b.endDate.getTime())[0];
  return e ? { days: Math.round((e.endDate.getTime() - now.getTime()) / DAY), date: e.endDate.toISOString().slice(0, 10) } : null;
}
export { timingFor };


/** Matches kept per beneficiary and opportunity (its strongest; a broad NAICS code matches hundreds of events). */
export const MATCHES_PER_ACCOUNT = 20;
