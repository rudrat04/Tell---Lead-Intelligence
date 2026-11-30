import type { Pack } from "@tell/config";
import { isSureEmail } from "../email-apis.js";
import type { OppLead } from "./shared.js";

/**
 * The lead check before anything is sent (PLAN-structure.md Phase 7): one function every opportunity lead passes after
 * ranking and before delivery. `hold` = a hard failure: the lead isn't sent today and the reason goes to lead_trace
 * (stage "qa"); `warn` = it goes out, and the run's summary counts it. Each hold guards an invariant another stage is
 * meant to keep, so a hold means a stage broke, never that the lead was merely weak (weak leads are scored down).
 *
 *   hold  no events · a news / signal lead without a fact-checked need and stage · a proof-required lead without the
 *         proof quote from their site · score parts out of range or not adding up to the score · an unsure email still
 *         attached to someone (only verified or observed addresses may be shown)
 *   warn  nobody to reach yet (no person, no company inbox or phone: still sent, Find emails can fill it) · no play line
 */
export interface LeadCheck { hold: string[]; warn: string[] }

const PART_MAX = { opportunity: 45, fit: 25, timing: 15, buyer: 15 } as const;

export function leadReady(l: OppLead, pack: Pack): LeadCheck {
  const hold: string[] = [], warn: string[] = [];
  const op = pack.opportunities.opportunities[l.opportunity.id];
  const top = l.events[0];
  if (!top) hold.push("no events");
  // news / signal leads stand on the fact-check and the proof of fit; federal recompetes carry their awards as proof
  if (op && op.kind !== "usaspending_expiring" && op.verify) {
    if (top && (!top.need || !top.stage)) hold.push("not fact-checked (no need or stage on its top event)");
    if (!l.proof?.quote || !l.proof.url) hold.push("fit not proven from their site");
  }
  const p = l.score.parts;
  const outOfRange = (Object.keys(PART_MAX) as (keyof typeof PART_MAX)[]).filter((k) => !(p[k] >= 0 && p[k] <= PART_MAX[k]));
  if (outOfRange.length) hold.push(`score part out of range (${outOfRange.join(", ")})`);
  else if (p.opportunity + p.fit + p.timing + p.buyer !== l.score.score) hold.push("score parts don't add up to the score");
  const people = l.contact ? [l.contact.person, ...(l.contact.others ?? []).map((o) => o.person)] : [];
  if (people.some((x) => x.email && !isSureEmail(x.email))) hold.push("an unsure email is still attached");
  if (!l.contact && !l.companyReach?.email && !l.companyReach?.phone) warn.push("nobody to reach yet");
  if (!l.explain?.play?.trim() && !l.opportunity.angle.trim()) warn.push("no play line");
  return { hold, warn };
}

/** Split leads into ready and held (pure; exported for tests); counts each warning. */
export function checkLeads(leads: OppLead[], pack: Pack): { ready: OppLead[]; held: { lead: OppLead; why: string[] }[]; warnings: Record<string, number> } {
  const ready: OppLead[] = [], held: { lead: OppLead; why: string[] }[] = [], warnings: Record<string, number> = {};
  for (const l of leads) {
    const c = leadReady(l, pack);
    for (const w of c.warn) warnings[w] = (warnings[w] ?? 0) + 1;
    if (c.hold.length) held.push({ lead: l, why: c.hold }); else ready.push(l);
  }
  return { ready, held, warnings };
}

/** "12 ready · 2 held (fit not proven) · 1 nobody to reach yet" for the run's summary (pure; exported for tests). */
export function readyLine(ready: number, held: { why: string[] }[], warnings: Record<string, number>): string {
  const reasons = new Map<string, number>();
  for (const h of held) for (const w of h.why) reasons.set(w, (reasons.get(w) ?? 0) + 1);
  const parts = [`${ready} ready`];
  if (held.length) parts.push(`${held.length} held (${[...reasons].map(([w, n]) => (n > 1 ? `${n} ${w}` : w)).join("; ")})`);
  for (const [w, n] of Object.entries(warnings)) parts.push(`${n} ${w}`);
  return parts.join(" · ");
}
