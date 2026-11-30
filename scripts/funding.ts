/** Daily funding-news discovery: freshly funded companies (headlines) become accounts once their website is proven. Counts only (public logs). pnpm funding */
import "dotenv/config";
import { loadPack } from "@tell/config";
import { runFundingDiscovery, tracked } from "@tell/pipeline";

const pack = await loadPack();
// recorded in source_runs (pnpm sources shows its health)
const r = await tracked("funding_news", () => runFundingDiscovery({ pack }), null, {
  items: (x) => x?.accountsNew ?? 0, skipped: (x) => (x?.skipped ? String(x.skipped) : null),
  failed: (x) => (x && !x.skipped && x.headlines === 0 && x.errors > 0 ? `${x.errors} search error${x.errors === 1 ? "" : "s"}, no headlines` : null) });
if (!r) { console.log("funding: failed (see source_runs)"); process.exit(1); }
if (r.skipped) { console.log(`funding: skipped (${r.skipped})`); process.exit(0); }
console.log(`funding: searches=${r.searches} errors=${r.errors} headlines=${r.headlines} companies=${r.companies} new_names=${r.fresh} looked_up=${r.looked}`);
console.log(`  no_match=${r.noMatch} not_region=${r.notRegion} bad_site=${r.badSite} filtered=${r.filtered} resolved=${r.resolved} accounts_new=${r.accountsNew}`);
if (r.searches > 0 && r.errors === r.searches) process.exit(1);
