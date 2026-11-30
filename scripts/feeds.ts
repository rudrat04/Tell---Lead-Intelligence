/**
 * Free feeds on their own (pnpm opps runs them all before collecting):
 *   pnpm feeds [alerts|fda|import-alerts|kspcb|tgpcb|cppp] [--dry]
 *   alerts  your alert emails (Google Alerts, job alerts): pack opportunities.feeds.alert_mail
 *   fda     USFDA warning letters to drug sites in your working regions: feeds.fda_letters (30 s between fda.gov requests)
 *   cppp    CPPP tenders as GeM republishes them, kept when they match feeds.cppp.must
 * --dry reads and counts without storing. Counts only (CI logs are public).
 */
import "dotenv/config";
import { loadPack } from "@tell/config";
import { runFdaLetters, runCpppTenders, runImportAlerts, runKspcb, runTgpcb } from "@tell/pipeline";
import { runAlertMail } from "@tell/deliver";

const args = process.argv.slice(2), dry = args.includes("--dry"), which = args.find((a) => !a.startsWith("--"));
const pack = await loadPack(), write = !dry;
if (!which || which === "alerts") console.log("alerts:", JSON.stringify(await runAlertMail(pack, { write })));
if (!which || which === "fda") console.log("fda letters:", JSON.stringify(await runFdaLetters(pack, { write })));
if (!which || which === "import-alerts") console.log("import alerts:", JSON.stringify(await runImportAlerts(pack, { write })));
if (!which || which === "tgpcb") console.log("tgpcb:", JSON.stringify(await runTgpcb(pack, { write })));
if (!which || which === "kspcb") console.log("kspcb:", JSON.stringify(await runKspcb(pack, { write })));
if (!which || which === "cppp") console.log("cppp:", JSON.stringify(await runCpppTenders(pack, { write })));
process.exit(0);
