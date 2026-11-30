/**
 * A free proof of concept for one prospect: 2-3 real leads from their buyers' signals, with who to call, plus one
 * anonymised signal for the first email. Local only (lead names never go to CI logs).
 *   pnpm poc <their-domain> [--place Pune] [--roster in_crane_makers] [--days 45] [--searches 4] [--leads 3] [--no-emails]
 * Writes lists/poc-<domain>-<day>.md (git-ignored).
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { loadPack } from "@tell/config";
import { buildPoc, renderPoc } from "@tell/pipeline";

if (process.env.CI) { console.error("pnpm poc prints lead details: local only"); process.exit(1); }
const args = process.argv.slice(2);
const val = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const num = (k: string) => (val(k) ? Number(val(k)) : undefined);
const VALUED = new Set(["--place", "--roster", "--days", "--searches", "--leads"]);
const site = args.find((a, i) => !a.startsWith("--") && !(i > 0 && VALUED.has(args[i - 1]!)));
if (!site) { console.error("usage: pnpm poc <their-domain> [--place P] [--roster id] [--days n] [--searches n] [--leads n] [--no-emails]"); process.exit(1); }

const pack = await loadPack();
const r = await buildPoc(pack, site, { roster: val("--roster"), place: val("--place"), days: num("--days"), searches: num("--searches"), leads: num("--leads"), emails: !args.includes("--no-emails") });
if ("error" in r) { console.error(r.error); process.exit(1); }
mkdirSync("lists", { recursive: true });
const file = `lists/poc-${r.domain}-${new Date().toISOString().slice(0, 10)}.md`;
writeFileSync(file, renderPoc(r));
console.log(`roster ${r.rosterId}: ${r.leads.length} leads (stored ${r.counts.stored}, searched ${r.counts.searched}, new headlines ${r.counts.checked}, passed ${r.counts.passed}) -> ${file}`);
process.exit(0);
