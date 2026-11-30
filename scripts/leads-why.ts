/**
 * Why a company did or didn't get an opportunity lead: its lead_trace rows (pipeline/src/opps/trace.ts) of the last
 * days, grouped by run day and opportunity: where it stopped (gate, best, held, proof, pool, min_score, cut) or "lead".
 *   pnpm leads:why <domain | name> [days=7]
 * Local only: the rows name a company (CI logs are public).
 */
import "dotenv/config";
import { traceFor } from "@tell/pipeline";

if (process.env.CI) { console.error("leads:why names companies: run it locally, not in CI"); process.exit(1); }
const [who, d] = process.argv.slice(2);
if (!who) { console.error("usage: pnpm leads:why <domain | name> [days=7]"); process.exit(1); }
const rows = await traceFor(who, Number(d ?? 7));
if (!rows.length) { console.log(`no trace for "${who}" in the last ${d ?? 7} days: it was never matched (no live event for its roster, out of region, paused roster, or not resolved yet)`); process.exit(0); }
let last = "";
for (const r of rows) {
  const head = `${r.day} · ${r.domain} · ${r.opportunity}`;
  if (head !== last) { console.log(`\n${head}`); last = head; }
  console.log(`  ${r.stage.padEnd(9)} ${r.reason}${r.eventUrl ? `  (${r.eventUrl})` : ""}${r.score != null ? `  [score ${Math.round(r.score)}]` : ""}`);
}
process.exit(0);
