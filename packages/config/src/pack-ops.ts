import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PACK_FILES, type Pack } from "./schema.js";
import { r2 } from "./r2.js";

/**
 * Safe pack pushes (PLAN-structure.md Phase 3): what changes against the live pack in plain words, feeds aimed at a
 * paused roster, a backup of the live files before every upload, and a one-command rollback. Pure parts are exported
 * for tests; R2 I/O goes through config/src/r2.ts.
 */

const json = (x: unknown) => JSON.stringify(x);
const keys = (o: object | undefined) => Object.keys(o ?? {});

/** What changes from the live pack to the new one, one line each (pure): working regions, rosters (added, removed,
 *  paused, resumed, changed), opportunities (added, removed, retargeted, changed), feeds (on / off, targets), the
 *  opportunity settings, industries and plays. Ids and settings only, never a lead. */
export function packDiff(live: Pack, next: Pack): string[] {
  const out: string[] = [];
  if (json(live.meta.regions) !== json(next.meta.regions)) out.push(`working regions: ${live.meta.regions.join(", ") || "any"} -> ${next.meta.regions.join(", ") || "any"}`);
  const lo = live.opportunities, no = next.opportunities;
  if (lo.enabled !== no.enabled) out.push(`opportunities: ${lo.enabled ? "on" : "off"} -> ${no.enabled ? "on" : "off"}`);
  // rosters
  for (const id of keys(no.rosters)) {
    const a = lo.rosters[id], b = no.rosters[id]!;
    if (!a) { out.push(`roster added: ${id}${b.paused ? " (paused)" : ""}`); continue; }
    if (!!a.paused !== !!b.paused) out.push(`roster ${b.paused ? "paused" : "resumed"}: ${id}`);
    const { paused: _p, ...ra } = a, { paused: _q, ...rb } = b;
    if (json(ra) !== json(rb)) out.push(`roster changed: ${id} (${changedFields(ra, rb).join(", ")})`);
  }
  for (const id of keys(lo.rosters)) if (!no.rosters[id]) out.push(`roster removed: ${id}`);
  // opportunities (collectors)
  for (const id of keys(no.opportunities)) {
    const a = lo.opportunities[id], b = no.opportunities[id]!;
    if (!a) { out.push(`opportunity added: ${id}${b.roster ? ` -> ${b.roster}` : ""}`); continue; }
    if (a.roster !== b.roster) out.push(`opportunity retargeted: ${id} ${a.roster ?? "(no roster)"} -> ${b.roster ?? "(no roster)"}`);
    else if (json(a) !== json(b)) out.push(`opportunity changed: ${id} (${changedFields(a, b).join(", ")})`);
  }
  for (const id of keys(lo.opportunities)) if (!no.opportunities[id]) out.push(`opportunity removed: ${id}`);
  // feeds
  const lf = lo.feeds as Record<string, Record<string, unknown>>, nf = no.feeds as Record<string, Record<string, unknown>>;
  for (const id of new Set([...keys(lf), ...keys(nf)])) {
    const a = lf[id] ?? {}, b = nf[id] ?? {};
    if (a.enabled !== b.enabled && (a.enabled !== undefined || b.enabled !== undefined)) out.push(`feed ${b.enabled ? "on" : "off"}: ${id}`);
    const ta = feedTargets(a), tb = feedTargets(b);
    if (json(ta) !== json(tb)) out.push(`feed retargeted: ${id} ${ta.join(", ") || "(none)"} -> ${tb.join(", ") || "(none)"}`);
    const { enabled: _e, roster: _r, targets: _t, ...fa } = a, { enabled: _f, roster: _s, targets: _u, ...fb } = b;
    if (json(fa) !== json(fb)) out.push(`feed changed: ${id} (${changedFields(fa, fb).join(", ")})`);
  }
  // opportunity settings (scalars and small objects: news_per_day, search_per_day, min_stage, trades ...)
  const { rosters: _r1, opportunities: _o1, feeds: _f1, ...ls } = lo, { rosters: _r2, opportunities: _o2, feeds: _f2, ...ns } = no;
  for (const k of changedFields(ls, ns)) out.push(`setting: opportunities.${k} ${short((ls as Record<string, unknown>)[k])} -> ${short((ns as Record<string, unknown>)[k])}`);
  // industries and plays
  const li = keys(live.icp.industries), ni = keys(next.icp.industries);
  for (const i of ni) if (!li.includes(i)) out.push(`industry added: ${i}`);
  for (const i of li) if (!ni.includes(i)) out.push(`industry removed: ${i}`);
  const lp = keys(live.plays.plays), np = keys(next.plays.plays);
  for (const i of np) if (!lp.includes(i)) out.push(`play added: ${i}`);
  for (const i of lp) if (!np.includes(i)) out.push(`play removed: ${i}`);
  return out;
}

const feedTargets = (f: Record<string, unknown>): string[] =>
  [...(typeof f.roster === "string" ? [f.roster] : []), ...(Array.isArray(f.targets) ? f.targets.map((t) => String((t as { roster?: unknown }).roster)) : [])].sort();
const changedFields = (a: object, b: object): string[] =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => json((a as Record<string, unknown>)[k]) !== json((b as Record<string, unknown>)[k])).sort();
const short = (v: unknown) => { const s = json(v) ?? "unset"; return s.length > 60 ? `${s.slice(0, 57)}...` : s; };

/** Feeds (and their targets) aimed at a paused roster: they would collect for nobody (pure). The 30 Nov 2026 pause
 *  silently muted nine such targets; pack:check warns and pack:push refuses without --yes. */
export function pausedTargets(pack: Pack): string[] {
  const out: string[] = [];
  const rs = pack.opportunities.rosters;
  for (const [id, f] of Object.entries(pack.opportunities.feeds as Record<string, Record<string, unknown>>)) {
    for (const r of feedTargets(f)) if (rs[r]?.paused) out.push(`feed ${id} -> paused roster ${r}`);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ R2 push / rollback

const clean = (prefix: string) => prefix.replace(/^\/+|\/+$/g, "");
const BACKUPS_KEPT = 10;

async function readDirFiles(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const f of PACK_FILES) { try { out[f] = await readFile(join(dir, `${f}.yaml`), "utf8"); } catch { /* optional file */ } }
  return out;
}

/** The pack files live at an R2 prefix (missing optional files left out). */
export async function readR2Files(prefix: string): Promise<Record<string, string>> {
  const c = r2(), out: Record<string, string> = {};
  for (const f of PACK_FILES) { const b = await c.get(`${clean(prefix)}/${f}.yaml`); if (b) out[f] = new TextDecoder().decode(b); }
  return out;
}

/** Backups at <prefix>/_prev/<stamp>/, newest first (stamps are ISO times with ':' and '.' replaced). */
export async function listBackups(prefix: string): Promise<string[]> {
  const objs = await r2().list(`${clean(prefix)}/_prev/`);
  return [...new Set(objs.map((o) => o.key.slice(`${clean(prefix)}/_prev/`.length).split("/")[0]!).filter(Boolean))].sort().reverse();
}

/**
 * Upload a pack folder to R2, keeping what was live: the live files are copied to <prefix>/_prev/<stamp>/ first, then
 * the folder's files are written and pack files the folder no longer has are deleted (a file left behind would define
 * the same ids twice). Only the newest BACKUPS_KEPT backups stay.
 */
export async function pushPackSafely(dir: string, prefix: string, now = new Date()): Promise<{ uploaded: string[]; deleted: string[]; backup: string | null }> {
  const c = r2(), p = clean(prefix);
  const files = await readDirFiles(dir), live = await readR2Files(p);
  let backup: string | null = null;
  if (Object.keys(live).length) {
    backup = now.toISOString().replace(/[:.]/g, "-");
    for (const [f, body] of Object.entries(live)) await c.put(`${p}/_prev/${backup}/${f}.yaml`, body, "application/yaml");
  }
  for (const [f, body] of Object.entries(files)) await c.put(`${p}/${f}.yaml`, body, "application/yaml");
  const deleted = Object.keys(live).filter((f) => !(f in files));
  for (const f of deleted) await c.del(`${p}/${f}.yaml`);
  const old = (await listBackups(p)).slice(BACKUPS_KEPT);
  for (const s of old) for (const o of await c.list(`${p}/_prev/${s}/`)) await c.del(o.key);
  return { uploaded: Object.keys(files), deleted, backup };
}

/** Put a backup back live (the newest, or `stamp`): its files are written, live pack files it didn't have are deleted.
 *  The pack being replaced is itself backed up first, so a rollback can be undone. */
export async function rollbackPack(prefix: string, stamp?: string, now = new Date()): Promise<{ restored: string; files: string[] }> {
  const c = r2(), p = clean(prefix);
  const all = await listBackups(p);
  const pick = stamp ?? all[0];
  if (!pick || !all.includes(pick)) throw new Error(stamp ? `no backup ${stamp} (have: ${all.join(", ") || "none"})` : "no backups yet");
  const files: Record<string, string> = {};
  for (const o of await c.list(`${p}/_prev/${pick}/`)) {
    const f = o.key.split("/").pop()!.replace(/\.yaml$/, "");
    const b = await c.get(o.key);
    if (b) files[f] = new TextDecoder().decode(b);
  }
  const live = await readR2Files(p);
  const undo = now.toISOString().replace(/[:.]/g, "-");
  for (const [f, body] of Object.entries(live)) await c.put(`${p}/_prev/${undo}/${f}.yaml`, body, "application/yaml");
  for (const [f, body] of Object.entries(files)) await c.put(`${p}/${f}.yaml`, body, "application/yaml");
  for (const f of Object.keys(live)) if (!(f in files)) await c.del(`${p}/${f}.yaml`);
  return { restored: pick, files: Object.keys(files) };
}
