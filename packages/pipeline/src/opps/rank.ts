import { type Pack, capOf } from "@tell/config";
import { neonUsage, type UsageStore } from "../usage.js";
import { matchValue, scoreBeneficiary, heldBack, hasNewTopEvent, deliveredEvents, type MemberFacts } from "@tell/intel";
import { getDb, accounts, deliveries, marketEvents, rosterMembers, opportunityMatches, and, eq, inArray, sql } from "@tell/db";
import { contactsFor } from "../contacts.js";
import { attachEmails } from "../emails.js";
import { upgradeEmails, keepSureEmails, isSureEmail } from "../email-apis.js";
import { attachSignalContacts, attachCustomerContacts, type SignalContactDeps } from "../signal-contacts.js";
import { decisionPower } from "../reach.js";
import { domainContacts } from "../waterfall.js";
import { serperPeople, companyReach, reachText } from "../company-reach.js";
import { HaikuClient, type LlmClient } from "@tell/extract";
import type { EventCheckDeps } from "../event-checks.js";
import type { EventCheck } from "@tell/extract";
import { precedentsFor, precedentsForEvent, type PrecedentDeps } from "../precedents.js";
import { explainLead } from "@tell/extract";
import { eventChecks } from "@tell/db";
import { fitChecks } from "@tell/db";
import { type FitDeps, proveFits } from "./fit.js";
import { gateLeads } from "./gate.js";
import { oppDelivers } from "./scope.js";
import { DAY, type OppLead, type OppRunStats, asScored, eventsOpp, isLive, roundRobin, sweet } from "./shared.js";
import { writeTrace, type TraceRow } from "./trace.js";
import { tracked } from "../source-runs.js";
import { checkLeads } from "./qa.js";

/** Stages 4-5, rank: candidates per company, gate, hold-back, proof of fit, people, sure emails, company reach, precedents, explanations. */

// ------------------------------------------------------------------------------------------------ 4-5. rank + people

/**
 * The day's opportunity leads: every beneficiary with live matched events, scored, held back when delivered recently
 * with nothing new, the pool searched for the opportunity's buyers, re-scored with the contact, cut at max_leads.
 */
export async function rankOpportunityLeads(pack: Pack, opts: { now?: Date; write?: boolean; contacts?: typeof contactsFor; emails?: typeof attachEmails; upgrade?: typeof upgradeEmails; signalContacts?: SignalContactDeps; explain?: LlmClient | null; waterfall?: typeof domainContacts; people?: typeof serperPeople; reach?: typeof companyReach; fit?: FitDeps; events?: EventCheckDeps; precedents?: PrecedentDeps } = {}): Promise<{ leads: OppLead[]; trace: TraceRow[]; qa?: { ready: number; held: { why: string[] }[]; warnings: Record<string, number> }; stats: Pick<OppRunStats, "beneficiaries" | "held" | "pool" | "noContact" | "leads" | "proven" | "unproven" | "fitChecks" | "eventChecks" | "eventDropped"> }> {
  const db = getDb(), now = opts.now ?? new Date(), cfg = pack.opportunities;
  const since = new Date(now.getTime() - cfg.window_days * DAY);
  // a match belongs to the opportunity that reads its event's opportunity with its roster (events_from shares events)
  const oppOf = new Map(Object.entries(cfg.opportunities).filter(([, op]) => oppDelivers(op, pack)).map(([id, op]) => [`${eventsOpp(id, op)}:${op.roster}`, id]));
  // a fact-checked event routed to another roster by its needs (matchOpportunity's cross matches): the first
  // news / signal opportunity of that roster owns the lead
  const byRoster = new Map<string, string>();
  for (const [id, op] of Object.entries(cfg.opportunities)) if (op.kind !== "usaspending_expiring" && op.roster && oppDelivers(op, pack) && !byRoster.has(op.roster)) byRoster.set(op.roster, id);
  const rows0 = await db.select({
    eventId: marketEvents.id, opportunity: marketEvents.opportunity, quote: marketEvents.quote, url: marketEvents.url, amount: marketEvents.amount, eventDate: marketEvents.eventDate,
    facts: marketEvents.facts, entityName: marketEvents.entityName, firstSeenAt: marketEvents.firstSeenAt, lastSeenAt: marketEvents.lastSeenAt, accountId: opportunityMatches.accountId, roster: opportunityMatches.roster, fit: opportunityMatches.fit, reasons: opportunityMatches.reasons,
  }).from(opportunityMatches).innerJoin(marketEvents, eq(marketEvents.id, opportunityMatches.eventId))
    .where(sql`${marketEvents.lastSeenAt} >= ${new Date(since.getTime() - 365 * DAY)}`);
  const live = rows0.flatMap((r) => {
    const oid = oppOf.get(`${r.opportunity}:${r.roster}`) ?? byRoster.get(r.roster), op = oid ? cfg.opportunities[oid] : undefined;
    return op && isLive(op, { lastSeenAt: r.lastSeenAt, eventDate: r.eventDate }, cfg.window_days, now) ? [{ ...r, opportunity: oid! }] : [];
  });
  const ids = [...new Set(live.map((r) => r.accountId))];
  if (!ids.length) return { leads: [], trace: [], stats: { beneficiaries: 0, held: 0, pool: 0, noContact: 0, leads: 0, eventChecks: 0 } };
  const accts = new Map((await db.select().from(accounts).where(and(inArray(accounts.id, ids), eq(accounts.status, "active")))).map((a) => [a.id, a]));
  const members = new Map((await db.select().from(rosterMembers).where(inArray(rosterMembers.accountId, ids))).map((m) => [`${m.roster}:${m.accountId}`, m]));
  // the last opportunity delivery per account, with the events it showed (a lead returns early only with a new top event)
  const lastDelivered = new Map<string, { at: Date; urls: Set<string>; legacy: boolean }>();
  for (const r of await db.select({ a: deliveries.accountId, at: deliveries.deliveredAt, ctx: deliveries.context }).from(deliveries)
    .where(and(inArray(deliveries.accountId, ids), eq(deliveries.kind, "opportunity"))).orderBy(sql`${deliveries.deliveredAt} desc`)) {
    if (!r.a || lastDelivered.has(r.a)) continue;
    lastDelivered.set(r.a, { at: new Date(r.at), ...deliveredEvents(r.ctx) });
  }

  // one lead per beneficiary and opportunity kind (its strongest opportunity when it has several)
  const byAccount = new Map<string, typeof live>();
  for (const r of live) if (accts.has(r.accountId)) byAccount.set(r.accountId, [...(byAccount.get(r.accountId) ?? []), r]);
  // every company x opportunity it matched is a candidate: the fact-check decides which events stand, and only then
  // is each company's best opportunity picked (a packaging firm whose strongest match fails the check may still have
  // a beverage plant that passes)
  const cands: OppLead[] = [];
  for (const [aid, rs] of byAccount) {
    const byOpp = new Map<string, typeof rs>();
    for (const r of rs) byOpp.set(r.opportunity, [...(byOpp.get(r.opportunity) ?? []), r]);
    for (const [oid, list] of byOpp) {
      const op = cfg.opportunities[oid]!;
      const m = members.get(`${op.roster}:${aid}`);
      const facts = (m?.facts ?? {}) as MemberFacts;
      const s = scoreBeneficiary(list.map((r) => asScored(op, { fit: r.fit, amount: r.amount ?? 0, date: new Date(r.eventDate!), facts: r.facts }, facts)), sweet(op), null, now);
      const a = accts.get(aid)!;
      cands.push({
        account: { id: a.id, domain: a.domain, name: a.name, description: a.description, region: a.region, sizeBand: a.sizeBand, segment: a.segment },
        opportunity: { id: oid, kind: op.kind, label: op.label, angle: op.angle, follow: op.follow, buyers: op.buyers }, score: s, facts, evidence: facts.evidence ?? [], contact: null,
        events: list.map((r) => {
          const f = (r.facts ?? {}) as { agency?: string; naics?: string; setAside?: string | null; strength?: number; region?: string | null; text?: string | null };
          return { id: r.eventId, quote: r.quote, url: r.url, amount: r.amount ?? 0, endDate: new Date(r.eventDate!), agency: f.agency ?? "", naics: f.naics ?? "", setAside: f.setAside ?? null,
            strength: f.strength, entityName: r.entityName === "?" ? "" : r.entityName, fit: r.fit, reasons: (r.reasons as string[]) ?? [], firstSeenAt: new Date(r.firstSeenAt), region: f.region ?? null, ...(f.text ? { text: f.text } : {}) };
        }).sort((x, y) => matchValue(asScored(op, { ...y, date: y.endDate, facts: y }, facts)) - matchValue(asScored(op, { ...x, date: x.endDate, facts: x }, facts))),
      });
    }
  }
  cands.sort((a, b) => b.score.score - a.score.score);
  const max = cfg.max_leads || cands.length;
  // news / signal events must survive the fact-check first: a quoted need this company's trade can serve, at the
  // stage the opportunity asks for, where the company works, from an event company that isn't its peer
  // (checks are facts about an article, not deliveries: kept on dry runs too, so nothing is paid for twice)
  // why each company stopped where it did (lead_trace), written once at the end of a real run
  const trace: TraceRow[] = [];
  const gated = await gateLeads(cands, pack, { now, write: true, want: max * cfg.pool_multiplier * 3, trace, ...(opts.events ? { deps: opts.events } : {}) });
  let held = 0;
  const scored: OppLead[] = [];
  const picked = new Set<string>();
  for (const best of gated.leads) { // strongest first: the first one per company is its best
    if (picked.has(best.account.id)) { trace.push({ accountId: best.account.id, opportunity: best.opportunity.id, stage: "best", reason: "another opportunity scored higher for this company", score: best.score.score }); continue; }
    picked.add(best.account.id);
    // new = one of its top events wasn't on the lead you got (a weekly refresh brings far-off contracts into the window,
    // which alone is no reason to send the same company again)
    const last = lastDelivered.get(best.account.id);
    const fresh = !!last && hasNewTopEvent(best.events.map((e) => e.url), last);
    if (heldBack(last?.at ?? null, fresh, cfg.redeliver_after_days, now)) { held++; trace.push({ accountId: best.account.id, opportunity: best.opportunity.id, stage: "held", reason: `sent ${last!.at.toISOString().slice(0, 10)}, nothing new since`, score: best.score.score }); continue; }
    scored.push(best);
  }
  // news / signal leads must prove the fit from the company's own site before they take a slot (federal leads carry
  // their proof: the contracts they won)
  // proof is tried in turns across opportunities (each one's strongest first), so a trade's companies get their checks
  // instead of the highest-scoring list using them all
  const proven = await proveFits(roundRobin(scored, scored.length, scored.length), pack, { now, write: opts.write !== false, want: max * cfg.pool_multiplier * 2, trace, ...(opts.fit ? { fit: opts.fit } : {}) });
  const pool = roundRobin(proven.leads, max * cfg.pool_multiplier, cfg.max_per_opportunity * cfg.pool_multiplier);
  for (const l of proven.leads) if (!pool.includes(l)) trace.push({ accountId: l.account.id, opportunity: l.opportunity.id, stage: "pool", reason: "outside the pool (pool_multiplier x max_leads, per opportunity)", score: l.score.score });

  // the opportunity's buyers first (Head of BD / Capture for a recompete), searched only for the pool
  const preferred = new Map(pool.map((l) => [l.account.id, l.opportunity.buyers]));
  // only the opportunity's buyers are searched (one or two searches a company, not every buyer type), so the budget
  // reaches the whole pool; Hunter's domain search then tries the companies still without anyone
  const contacts = await (opts.contacts ?? contactsFor)(pool.map((l) => l.account.id), pack, { write: opts.write !== false, searchFor: pool.map((l) => l.account.id), maxSearches: cfg.max_people_searches, preferred, onlyPreferred: true });
  // (each provider step below is recorded in source_runs: an outage shows in pnpm sources instead of hiding as "nobody found")
  await tracked("email_waterfall:hunter_domain", async () => { await (opts.waterfall ?? domainContacts)(contacts, pool.map((l) => l.account.id), pack, { write: opts.write !== false, preferred }); }, undefined, { now });
  // still nobody: public LinkedIn profiles from Google result titles (directors of Indian SMEs are rarely in Exa)
  await tracked("people_search:serper_linkedin", async () => { await (opts.people ?? serperPeople)(contacts, pool.map((l) => l.account.id), pack, { write: opts.write !== false, preferred }); }, undefined, { now });
  await tracked("email_waterfall:attach", async () => { await (opts.emails ?? attachEmails)(contacts, { write: opts.write !== false }); }, undefined, { now }); // (leads still go out with LinkedIn)
  let noContact = 0;
  const leads: OppLead[] = [];
  for (const l of pool) {
    const c = contacts.get(l.account.id) ?? null;
    // a lead with nobody found yet still goes out (its buyer part stays at half; Find emails can fill it later):
    // the signal and the fit are worth seeing even before a person is known
    if (!c) noContact++;
    const op = cfg.opportunities[l.opportunity.id]!;
    const s = scoreBeneficiary(l.events.map((e) => asScored(op, { fit: e.fit, amount: e.amount, date: e.endDate, facts: e }, l.facts)), sweet(op), c ? decisionPower(c, pack) : null, now);
    if (cfg.min_score && s.score < cfg.min_score) { trace.push({ accountId: l.account.id, opportunity: l.opportunity.id, stage: "min_score", reason: `score ${s.score} under min_score ${cfg.min_score}`, score: s.score }); continue; }
    leads.push({ ...l, contact: c, score: s });
  }
  leads.sort((a, b) => b.score.score - a.score.score);
  const out = roundRobin(leads, max, cfg.max_per_opportunity).sort((a, b) => b.score.score - a.score.score);
  for (const l of leads) trace.push(out.includes(l) ? { accountId: l.account.id, opportunity: l.opportunity.id, eventUrl: l.events[0]?.url ?? null, stage: "lead", reason: "sent", score: l.score.score }
    : { accountId: l.account.id, opportunity: l.opportunity.id, stage: "cut", reason: "over max_leads or max_per_opportunity", score: l.score.score });
  // only a sure address goes out: today's leads' guesses go through the verifiers and finders (never the whole pool:
  // the finders' monthly caps are small), and whatever stays unsure is dropped (lead.contact is the map's object)
  await tracked("email_waterfall:upgrade", () => (opts.upgrade ?? upgradeEmails)(contacts, out.map((l) => l.account.id), { write: opts.write !== false }), undefined, { now, items: (r) => (r?.verified ?? 0) + (r?.found ?? 0) }); // (verifiers down: guesses are dropped below)
  keepSureEmails(contacts);
  // nobody named, or nobody with a sure email: the company's own inbox and phone, so every lead has a way in
  const unreached = out.filter((l) => { const c = contacts.get(l.account.id); return !c || ![c.person, ...(c.others ?? []).map((o) => o.person)].some((p) => p.email && isSureEmail(p.email)); });
  { const r = await tracked("company_reach", () => (opts.reach ?? companyReach)(unreached.map((l) => l.account.id), { write: opts.write !== false }), null, { now, items: (x) => x?.size ?? 0 }); if (r) for (const l of unreached) l.companyReach = r.get(l.account.id) ?? null; } // (table not migrated yet or sites down)
  // who to reach on the signal's side (the tender's owner, the plant's builder), one search per signal company; a public
  // notice that prints its officer needs no search (that officer is who to ask)
  // (a supplier to a tender's winner sells to the winner, never to the public body: no search there)
  const viaWinner = (l: OppLead) => !!l.events[0]?.gov && l.events[0]?.need?.role === "via_winner";
  await tracked("people_search:signal_side", async () => { await attachSignalContacts(out.filter((l) => !l.events[0]?.gov?.officer && !viaWinner(l)), pack, { now, ...(opts.signalContacts ? { deps: opts.signalContacts } : {}) }); }, undefined, { now }); // (table not migrated yet or search down: leads go out without them)
  // public tenders: who won this kind of work before (rivals for a bidder, likely customers for a supplier)
  await tracked("precedents", () => attachPrecedents(out, gated.checks, pack, { now, write: opts.write !== false, ...(opts.precedents ? { deps: opts.precedents } : {}) }), 0, { now, items: (n) => n }); // (table not migrated yet or search down)
  // and who a supplier sells to: people at the winner, or at the companies that won similar tenders
  await tracked("people_search:customers", async () => { await attachCustomerContacts(out.filter(viaWinner), pack, { now, ...(opts.signalContacts ? { deps: opts.signalContacts } : {}) }); }, undefined, { now }); // (search down: the names still show)
  try { await explainLeads(out, { ...(opts.explain !== undefined ? { llm: opts.explain } : {}) }); } catch { /* the template lines stand */ }
  // the lead check before anything is sent: a lead that breaks an invariant another stage keeps is held, with its reason
  const qa = checkLeads(out, pack);
  for (let i = trace.length - 1; i >= 0; i--) { const r = trace[i]!; if (r.stage === "lead" && !qa.ready.some((l) => l.account.id === r.accountId && l.opportunity.id === r.opportunity)) trace.splice(i, 1); }
  for (const h of qa.held) trace.push({ accountId: h.lead.account.id, opportunity: h.lead.opportunity.id, eventUrl: h.lead.events[0]?.url ?? null, stage: "qa", reason: h.why.join("; "), score: h.lead.score.score });
  if (opts.write !== false) await writeTrace(trace, now).catch(() => 0); // (table not migrated yet: the run still goes out)
  return { leads: qa.ready, trace, qa: { ready: qa.ready.length, held: qa.held.map((h) => ({ why: h.why })), warnings: qa.warnings }, stats: { beneficiaries: byAccount.size, held, pool: pool.length, noContact, leads: qa.ready.length, proven: proven.proven, unproven: proven.unproven, fitChecks: proven.checks, eventChecks: gated.made, eventDropped: gated.dropped } };
}

// ------------------------------------------------------------------------------------------------ precedents

/** Each public-tender lead's precedents, from its top event (in place). */
export async function attachPrecedents(leads: OppLead[], checks: Map<string, EventCheck>, pack: Pack, opts: { now: Date; write: boolean; deps?: PrecedentDeps }): Promise<number> {
  const gov = leads.filter((l) => l.events[0]?.gov?.kind);
  if (!gov.length) return 0;
  const { byUrl } = await precedentsFor(gov.map((l) => ({ url: l.events[0]!.url, check: checks.get(l.events[0]!.url), region: l.events[0]!.region ?? null })), pack, opts);
  let n = 0;
  for (const l of gov) {
    const e = l.events[0]!, rows = precedentsForEvent(byUrl.get(e.url) ?? [], { url: e.url, winner: e.gov?.winner?.name ?? null });
    if (rows.length) { l.precedents = rows; n++; }
  }
  return n;
}

// ------------------------------------------------------------------------------------------------ lead explanation

/**
 * Today's news / signal leads explained for you (why them, the play, the next step) from their own facts, one Haiku
 * call each inside EXPLAIN_DAILY_CAP_USD (usage_daily "haiku_explain"); a lead whose answer fails the checks keeps the
 * template lines. Federal recompetes keep theirs (their record says it). Mutates the leads.
 */
export async function explainLeads(leads: OppLead[], opts: { llm?: (LlmClient & { spent?: number }) | null; usage?: UsageStore } = {}): Promise<number> {
  const usage = opts.usage ?? neonUsage(), cap = capOf("EXPLAIN_DAILY_CAP_USD");
  let llm = opts.llm;
  if (llm === undefined) { const left = cap - (await usage.spentToday("haiku_explain")); llm = process.env.ANTHROPIC_API_KEY && left > 0.001 ? new HaikuClient({ capUsd: left }) : null; }
  if (!llm) return 0;
  let n = 0;
  for (const l of leads) {
    const e = l.events[0];
    if (!e || l.opportunity.kind === "usaspending_expiring") continue;
    const before = llm.spent ?? 0;
    l.explain = await explainLead(llm, { company: l.account.name ?? l.account.domain, description: l.account.description, signal: e.happened || e.quote, entity: l.signalEntity ?? e.entityName,
      stage: e.stage ?? null, need: e.need?.what ?? null, proof: l.proof?.quote ?? null, reasons: e.reasons.filter((r) => !r.startsWith("their site:") && !r.startsWith("stage:")), opportunity: l.opportunity.label,
      reach: l.contact ? `${l.contact.person.name}${l.contact.person.role ? `, ${l.contact.person.role}` : ""}` : l.companyReach ? reachText(l.companyReach) || null : null }).catch(() => null);
    if (llm.spent != null) await usage.addSpend("haiku_explain", llm.spent - before, cap);
    if (l.explain) n++;
  }
  return n;
}
