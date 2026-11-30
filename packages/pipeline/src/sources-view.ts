import { SOURCES, CAPS, packSwitch, daysSince, capInWorkflow, ownsRun, type SourceDef, type CapName, type CapDef, type Serves } from "@tell/config";

/** What a cap's counter shows: used in its period (today, this month, all time) and, for daily caps, the limit the last
 *  run recorded (usage_daily.limit: the cap that run actually had, overrides included). */
export interface CapUse { used: number; limit?: number }
import { sourceAlarms, type SourceHealth } from "./source-runs.js";

/**
 * `pnpm sources`: the source registry joined with the live pack and today's usage. Pure: the script passes the pack and
 * the usage numbers in. Ids, statuses and counts only (no lead or company names), so it is safe in CI logs.
 */

export const TRIAL_DAYS = 14;

/** What needs a decision or looks wrong for one source (pure; exported for tests). */
export function sourceFlags(s: SourceDef, pack: unknown, opts: { now?: Date; legacyOn?: boolean } = {}): string[] {
  const out: string[] = [];
  const on = s.pack ? packSwitch(pack, s.pack) : null;
  const running = s.status === "active" || s.status === "trial";
  if (s.status === "trial" && daysSince(s, opts.now) > TRIAL_DAYS) out.push(`trial for ${daysSince(s, opts.now)} days: decide active, paused or retired`);
  if (running && !s.terms.length) out.push("no terms verdict recorded in policy.ts");
  if (running && on === false) out.push("off in the pack");
  const scope = (pack as { meta?: { regions?: string[] } } | null)?.meta?.regions ?? [];
  const regionPaused = scope.length > 0 && s.regions.length > 0 && !s.regions.some((r) => scope.includes(r));
  if ((s.status === "paused" || s.status === "retired") && on === true && s.run.workflow && !regionPaused) out.push(`${s.status} here but on in the pack`);
  if (running && s.serves.length === 1 && s.serves[0] === "legacy" && !opts.legacyOn && s.run.workflow && on !== false && !s.run.legacyGated?.length)
    out.push(`runs ${s.run.workflow === "tick" ? "every tick" : s.run.workflow} for the legacy digest, which is off (LEGACY_LEADS)`);
  return out;
}

const GROUP: Record<Serves, string> = { opportunities: "Opportunity leads", legacy: "Legacy digest (company as the lead)", shared: "Providers (resolution, people, email)" };

/** The registry as text: grouped by what it serves, each source with its status, pack switch, caps (with today's use
 *  when known) and flags (pure; exported for tests). */
export function formatSources(pack: unknown, used: Record<string, CapUse>, opts: { now?: Date; legacyOn?: boolean; sources?: SourceDef[]; health?: SourceHealth[]; steps?: { id: string; model: string; cap: CapName; serves: string; version: string }[] } = {}): string {
  const list = opts.sources ?? SOURCES, lines: string[] = [];
  const count = (st: string) => list.filter((s) => s.status === st).length;
  lines.push(`Sources: ${list.length} (${count("active")} active, ${count("trial")} trial, ${count("paused")} paused, ${count("retired")} retired)`);
  let flagged = 0;
  for (const g of ["opportunities", "legacy", "shared"] as Serves[]) {
    const ss = list.filter((s) => s.serves[0] === g);
    if (!ss.length) continue;
    lines.push("", GROUP[g]);
    for (const s of ss) {
      const on = s.pack ? packSwitch(pack, s.pack) : null;
      const sw = on === null ? "" : on ? " · pack: on" : " · pack: OFF";
      lines.push(`  ${s.status.toUpperCase().padEnd(7)} ${s.id.padEnd(18)} ${s.label}`);
      const gated = s.run.legacyGated?.length && !opts.legacyOn ? " · skipped while LEGACY_LEADS is off" : "";
      lines.push(`          since ${s.since} · ${s.run.workflow ? `${s.run.workflow}: ` : ""}${s.run.command}${sw}${gated}`);
      const caps = s.caps.map((c) => { const u = (CAPS[c] as CapDef).usage; return capText(c, u ? used[u] : undefined); });
      if (caps.length) lines.push(`          caps: ${caps.join(", ")}`);
      if (opts.health) { const h = healthText(s, opts.health); if (h) lines.push(`          runs: ${h}`); }
      const flags = [...sourceFlags(s, pack, opts), ...(opts.health ? healthAlarms(s, opts.health) : [])];
      if (flags.length) flagged++;
      for (const f of flags) lines.push(`          ⚠ ${f}`);
    }
  }
  // caps no source owns (drafts, judge, research, free-tier limits): listed so every cap shows somewhere
  const owned = new Set(list.flatMap((s) => s.caps));
  const other = (Object.keys(CAPS) as CapName[]).filter((n) => !owned.has(n));
  if (other.length && !opts.sources) {
    lines.push("", "Other caps (config/src/caps.ts)");
    for (let i = 0; i < other.length; i += 3) lines.push(`  ${other.slice(i, i + 3).map((n) => { const u = (CAPS[n] as CapDef).usage; return capText(n, u ? used[u] : undefined); }).join(", ")}`);
  }
  if (opts.steps?.length) {
    lines.push("", "LLM steps (extract/src/steps.ts; version = hash of the prompt with this pack)");
    for (const st of opts.steps) { const u = (CAPS[st.cap] as CapDef).usage; lines.push(`  ${st.id.padEnd(17)} ${st.model.padEnd(6)} v${st.version}  ${st.serves.padEnd(13)} ${capText(st.cap, u ? used[u] : undefined)}`); }
  }
  lines.push("", `${flagged} source${flagged === 1 ? "" : "s"} flagged.`);
  return lines.join("\n");
}

/** One line of run health for a source (pure; exported for tests): its newest run, and for a source with one run id
 *  per collector / roster, how many ran and how many produced anything. */
export function healthText(s: SourceDef, health: SourceHealth[]): string {
  const mine = health.filter((h) => ownsRun(s, h.source));
  if (!mine.length) return "";
  const last = mine.reduce((a, b) => (b.lastAt > a.lastAt ? b : a));
  const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : "never");
  if (mine.length === 1) return `last ${day(last.lastAt)} ${last.lastStatus}, last items ${day(last.lastItemsAt)}`;
  return `${mine.length} ran (last ${day(last.lastAt)}), ${mine.filter((h) => h.lastItemsAt).length} with items, ${mine.filter((h) => h.errorsInRow > 0).length} failing now`;
}

/** The alarms of a source's runs, at most 3 named (pure; exported for tests). */
export function healthAlarms(s: SourceDef, health: SourceHealth[]): string[] {
  const a = sourceAlarms(health.filter((h) => ownsRun(s, h.source)));
  return a.length > 3 ? [...a.slice(0, 3), `and ${a.length - 3} more`] : a;
}

/** "QEV_PER_DAY 30/90/day": used in the period / the limit in effect (the run's recorded limit, else the workflow's
 *  fallback, else the default in caps.ts) (pure; exported for tests). */
export function capText(name: CapName, u?: CapUse): string {
  const c = CAPS[name] as CapDef, limit = u?.limit ?? capInWorkflow(name);
  return `${name} ${u ? `${round(u.used)}/` : ""}${round(limit)}${c.usd ? " USD" : ""}/${c.per}`;
}

const round = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(3));
