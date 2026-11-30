import { getDb, sql } from "@tell/db";

/**
 * Yield per collector (`pnpm sources:yield [days]`, PLAN-structure.md Phase 8): for each event opportunity (a pack
 * collector, or a code-added one: import_tenders, public_consents, consent_renewals, fda_import_alerts ...), the funnel
 * over the last `days`: events first seen → fact-checked ok → matched to a company → sent as a lead's top event →

 * (one signal can make several leads: "leads" counts leads) → labelled good / bad → an outcome (contacted, replied, meeting, won). It answers "which sources earn their keep".
 * Counts per collector id only.
 */
export interface YieldRow { opportunity: string; events: number; checked: number; checkedOk: number; matched: number; delivered: number; good: number; bad: number; outcomes: number }

export async function sourceYield(days = 30, now = new Date()): Promise<YieldRow[]> {
  const since = new Date(now.getTime() - days * 86_400_000);
  const r = await getDb().execute(sql`
    with ev as (
      select e.id, e.opportunity, e.url from market_events e where e.first_seen_at >= ${since}
    ), sent as (
      select d.id as delivery, d.context->'topEvents'->>0 as url from deliveries d
      where d.kind = 'opportunity' and d.delivered_at >= ${since} and jsonb_typeof(d.context->'topEvents') = 'array'
    )
    select ev.opportunity,
      count(distinct ev.id)::int as events,
      count(distinct ev.id) filter (where c.url is not null)::int as checked,
      count(distinct ev.id) filter (where c.verdict = 'ok')::int as checked_ok,
      count(distinct ev.id) filter (where exists (select 1 from opportunity_matches m where m.event_id = ev.id))::int as matched,
      count(distinct s.delivery)::int as delivered,
      count(distinct s.delivery) filter (where l.label = 'good')::int as good,
      count(distinct s.delivery) filter (where l.label = 'bad')::int as bad,
      count(distinct s.delivery) filter (where l.outcome is not null)::int as outcomes
    from ev
    left join event_checks c on c.url = ev.url
    left join sent s on s.url = ev.url
    left join labels l on l.delivery_id = s.delivery
    group by ev.opportunity`);
  return (r.rows as Record<string, unknown>[]).map((x) => ({ opportunity: String(x.opportunity), events: Number(x.events), checked: Number(x.checked), checkedOk: Number(x.checked_ok), matched: Number(x.matched),
    delivered: Number(x.delivered), good: Number(x.good), bad: Number(x.bad), outcomes: Number(x.outcomes) }))
    .sort((a, b) => b.delivered - a.delivered || b.matched - a.matched || b.events - a.events || a.opportunity.localeCompare(b.opportunity));
}

/** The verdict for one collector (pure; exported for tests): what to do with it, by the same evidence a person would use. */
export function yieldVerdict(r: YieldRow, days: number): string {
  if (r.good > 0 || r.outcomes > 0) return "keep: liked or acted on";
  if (r.delivered > 0) return r.bad >= r.delivered && r.bad >= 2 ? "review: every lead marked bad" : "keep: sending leads (label them)";
  if (r.matched > 0) return "watch: matches companies, none sent yet";
  if (r.checkedOk > 0) return "watch: real signals, no company to sell to (fill its roster?)";
  if (r.events > 0 && r.checked === 0) return "not fact-checked (outside the working regions, a federal list, or not reached yet)";
  if (r.events > 0) return days >= 14 ? "pause candidate: checked, none passed the fact-check" : "too early";
  return days >= 14 ? "pause candidate: brought nothing" : "too early";
}

/** The report (pure; exported for tests). `detail` false = totals only (CI logs are public: collector ids are pack details). */
export function formatYield(rows: YieldRow[], days: number, detail: boolean): string {
  const t = rows.reduce((a, r) => ({ events: a.events + r.events, ok: a.ok + r.checkedOk, matched: a.matched + r.matched, delivered: a.delivered + r.delivered, good: a.good + r.good, bad: a.bad + r.bad }),
    { events: 0, ok: 0, matched: 0, delivered: 0, good: 0, bad: 0 });
  const head = `Yield, last ${days} days: ${rows.length} collectors · ${t.events} events → ${t.ok} fact-checked ok → ${t.matched} matched → ${t.delivered} leads → ${t.good} 👍 / ${t.bad} 👎`;
  if (!detail) return head;
  const lines = [head, "", "  collector                         events  checked   ok  matched  leads  👍  👎  acted  verdict"];
  for (const r of rows) lines.push(`  ${r.opportunity.padEnd(32)} ${String(r.events).padStart(6)} ${String(r.checked).padStart(8)} ${String(r.checkedOk).padStart(4)} ${String(r.matched).padStart(8)} ${String(r.delivered).padStart(6)} ${String(r.good).padStart(3)} ${String(r.bad).padStart(3)} ${String(r.outcomes).padStart(6)}  ${yieldVerdict(r, days)}`);
  return lines.join("\n");
}
