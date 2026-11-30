/**
 * Config pack commands.
 *   pnpm pack:check [dir]            validate a pack folder (default: TELL_PACK_DIR or packs/example-gtm)
 *   pnpm pack:check --r2             validate the private pack at TELL_PACK_R2_PREFIX
 *   pnpm pack:map [dir|--r2]         each industry: what feeds it, which signals count, which plays fire, what it's offered
 *   pnpm pack:push <dir> <prefix> [--yes]  upload a pack folder to a private R2 prefix, safely: validates it, prints
 *                                    what changes against the live pack, refuses a feed aimed at a paused roster unless
 *                                    --yes, and backs up the live files first (local only: the diff names the pack)
 *   pnpm pack:rollback <prefix> [stamp]  put the newest backup (or that one) back live; the replaced pack is backed up too
 *   pnpm pack:backups <prefix>       list the backups, newest first
 */
import "dotenv/config";
import { resolve } from "node:path";
import { loadPack, packSourceFromEnv, parsePack, PackError, packWarnings, formatIndustryMap, packDiff, pausedTargets, pushPackSafely, readR2Files, rollbackPack, listBackups, type Pack } from "@tell/config";

const args = process.argv.slice(2), yes = args.includes("--yes");
const [cmd, a, b] = args.filter((x) => x !== "--yes");

function summary(p: Pack) {
  const s = Object.keys(p.signals.signals).length, plays = Object.keys(p.plays.plays).length;
  return `pack "${p.meta.name}" is valid: ${s} signal types, ${plays} plays, ${p.roles.core.length} core role patterns, ` +
    `sources: ${[p.sources.hn.enabled && "hn", p.sources.reddit.enabled && "reddit", p.sources.yc.enabled && "yc", p.sources.web_search.enabled && `web_search (${p.sources.web_search.queries.length} queries, ${p.sources.web_search.per_day}/day)`, p.sources.jsearch.enabled && `jsearch (${p.sources.jsearch.queries.length} queries, ${p.sources.jsearch.per_run}/run, ${p.sources.jsearch.per_month}/month)`].filter(Boolean).join(", ")}` +
    `${p.delivery.digest.to ? "" : " (warning: delivery.digest.to not set)"}`;
}

try {
  if (cmd === "check" || cmd === "map") {
    const src = a === "--r2" ? packSourceFromEnv() : a ? { kind: "dir" as const, dir: resolve(a) } : packSourceFromEnv();
    if (a === "--r2" && src.kind !== "r2") throw new PackError(`set TELL_PACK_R2_PREFIX to ${cmd} the private pack`);
    const p = await loadPack(src);
    if (cmd === "map") {
      if (process.env.CI) throw new PackError("pack:map prints the pack's industries and plays: run it locally, not in CI (public logs)");
      console.log(formatIndustryMap(p));
    }
    else {
      console.log(summary(p));
      // wiring warnings never fail the check (the daily chain runs it); pnpm pack:map shows them in context
      const w = packWarnings(p);
      // in CI only the count: Actions logs are public and the warnings name the private pack's industries and plays
      if (w.length) console.log(`${w.length} wiring warning${w.length === 1 ? "" : "s"} (pnpm pack:map for the full picture)${process.env.CI ? "" : `:\n${w.map((x) => `  - ${x}`).join("\n")}`}`);
    }
  } else if (cmd === "push") {
    if (!a || !b) throw new PackError("usage: pnpm pack:push <dir> <r2-prefix> [--yes]");
    if (process.env.CI) throw new PackError("pack:push prints the pack's changes: run it locally, not in CI (public logs)");
    const p = await loadPack({ kind: "dir", dir: resolve(a) }); // never upload an invalid pack
    console.log(summary(p));
    // what changes against the live pack (none there yet = a first push)
    const liveFiles = await readR2Files(b);
    const live = Object.keys(liveFiles).length ? (() => { try { return parsePack(liveFiles); } catch { return null; } })() : null;
    if (!Object.keys(liveFiles).length) console.log("nothing live at this prefix yet: first push");
    else if (!live) console.log("the live pack doesn't load with this code (no diff): it will be backed up and replaced");
    else {
      const d = packDiff(live, p);
      console.log(d.length ? `changes against the live pack (${d.length}):\n${d.map((x) => `  ${x}`).join("\n")}` : "no changes against the live pack");
    }
    const paused = pausedTargets(p);
    if (paused.length && !yes) throw new PackError(`refused: ${paused.length} feed target${paused.length === 1 ? "" : "s"} aimed at a paused roster (they would collect for nobody):\n${paused.map((x) => `  ${x}`).join("\n")}\nresume those rosters, retarget the feeds, or push again with --yes`);
    const r = await pushPackSafely(resolve(a), b);
    console.log(`uploaded ${r.uploaded.length} files of "${p.meta.name}" to r2://${process.env.R2_BUCKET}/${b}${r.deleted.length ? `, removed ${r.deleted.join(", ")}` : ""}${r.backup ? ` (previous version kept: pnpm pack:rollback ${b} ${r.backup})` : ""}`);
  } else if (cmd === "rollback") {
    if (!a) throw new PackError("usage: pnpm pack:rollback <r2-prefix> [stamp]");
    const r = await rollbackPack(a, b);
    const p = await loadPack({ kind: "r2", prefix: a });
    console.log(`restored backup ${r.restored} (${r.files.length} files); live pack "${p.meta.name}" loads`);
  } else if (cmd === "backups") {
    if (!a) throw new PackError("usage: pnpm pack:backups <r2-prefix>");
    const all = await listBackups(a);
    console.log(all.length ? all.join("\n") : "no backups yet");
  } else {
    throw new PackError("usage: pnpm pack:check [dir|--r2] | pnpm pack:map [dir|--r2] | pnpm pack:push <dir> <r2-prefix> [--yes] | pnpm pack:rollback <r2-prefix> [stamp] | pnpm pack:backups <r2-prefix>");
  }
} catch (e) {
  console.error(e instanceof PackError ? e.message : e);
  process.exit(1);
}
