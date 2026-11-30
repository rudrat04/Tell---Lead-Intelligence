/**
 * Which collectors earn their keep (pipeline/src/source-yield.ts): per collector, events → fact-checked ok → matched →
 * sent → 👍 / 👎 / acted on, over the last days, with a verdict (keep / watch / pause candidate / too early).
 *   pnpm sources:yield [days=30] [--telegram]
 * In CI only the totals (collector ids are pack details; Actions logs are public); --telegram sends the full table to
 * your chat (weekly in boards.yml).
 */
import "dotenv/config";
import { sourceYield, formatYield } from "@tell/pipeline";
import { sendTelegram, telegramConfigured, chunks } from "@tell/deliver";

const args = process.argv.slice(2), days = Number(args.find((a) => /^\d+$/.test(a)) ?? 30);
const rows = await sourceYield(days);
console.log(formatYield(rows, days, !process.env.CI));
if (args.includes("--telegram")) {
  if (!telegramConfigured()) console.log("telegram: not configured");
  else {
    const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    // each chunk is its own <pre> block (a tag left open across messages breaks Telegram's HTML)
    const parts = chunks(esc(formatYield(rows, days, true)), 3800).map((t, i) => ({ text: `${i ? "" : "<b>Weekly yield per collector</b>\n"}<pre>${t}</pre>` }));
    console.log(`telegram: ${await sendTelegram(parts)} messages`);
  }
}
process.exit(0);
