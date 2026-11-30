/**
 * Which industries you can pitch: per roster, fact-checked signals in the last N days that pass the lead gate, the
 * distinct buyers behind them, and the companies found (pipeline/signal-report.ts).
 *   pnpm signals:report [days] [--telegram]
 * Locally it prints the full table; in CI (public logs) only totals, and --telegram sends the table to your chat.
 */
import "dotenv/config";
import { loadPack } from "@tell/config";
import { signalReport, formatSignalReport } from "@tell/pipeline";
import { sendTelegram, telegramConfigured, chunks } from "@tell/deliver";

const args = process.argv.slice(2), days = Number(args.find((a) => /^\d+$/.test(a)) ?? 30);
const r = await signalReport(await loadPack(), { days });
const text = formatSignalReport(r);
const n = (v: string) => r.industries.filter((i) => i.verdict === v).length;
if (process.env.CI) console.log(`signals report: days=${r.days} checked=${r.checked} industries pitch=${n("pitch")} weak=${n("weak")} skip=${n("none")}`);
else console.log(text);
if (args.includes("--telegram")) {
  if (!telegramConfigured()) console.log("telegram: not configured");
  else console.log(`telegram: ${await sendTelegram(chunks(`<b>Weekly signal check</b>\n${text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}`).map((t) => ({ text: t })))} messages`);
}
process.exit(0);
