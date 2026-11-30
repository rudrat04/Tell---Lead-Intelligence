/**
 * A free sample for one prospect from a client brief (config/brief.ts says what it holds). Local only: it prints and
 * writes lead details.
 *   pnpm brief <briefs/x.yaml> [--sheet] [--searches N] [--no-emails]
 * Writes lists/brief-<name>-<day>.md and .csv (git-ignored); --sheet also creates a Google Sheet (Tell's own token).
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { loadPack, loadBrief } from "@tell/config";
import { runBrief, renderBrief, briefRows } from "@tell/pipeline";
import { createBriefSheet } from "@tell/deliver";

if (process.env.CI) { console.error("pnpm brief prints lead details: local only"); process.exit(1); }
const args = process.argv.slice(2), file = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--searches");
if (!file) { console.error("usage: pnpm brief <briefs/x.yaml> [--sheet] [--searches N] [--no-emails]"); process.exit(1); }
// a sample is checked in one go: more fact-checks than a daily run's share, still under their own daily cap
process.env.EVENT_CHECKS_PER_RUN ??= "80";
process.env.EVENT_DAILY_CAP_USD ??= "0.25";
const i = args.indexOf("--searches"), searches = i >= 0 ? Number(args[i + 1]) : undefined;
const brief = await loadBrief(file), pack = await loadPack();
const r = await runBrief(pack, brief, { ...(searches != null ? { searches } : {}), emails: !args.includes("--no-emails") });
const name = basename(file).replace(/\.ya?ml$/, ""), day = new Date().toISOString().slice(0, 10), base = `lists/brief-${name}-${day}`;
mkdirSync("lists", { recursive: true });
writeFileSync(`${base}.md`, renderBrief(r));
writeFileSync(`${base}.csv`, briefRows(r).map((row) => row.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",")).join("\n"));
console.log(`${r.counts.kept} leads (stored ${r.counts.stored}, searches ${r.counts.searches}, headlines ${r.counts.headlines}, fact-checked ${r.counts.checked}) -> ${base}.md / .csv`);
if (args.includes("--sheet")) {
  const s = await createBriefSheet(`Sample leads: ${brief.client} (${day})`, r).catch((e: Error) => { console.error(`sheet: ${e.message}`); return null; });
  if (s) console.log(`sheet: ${s.url}`);
}
process.exit(0);
