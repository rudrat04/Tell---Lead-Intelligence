/**
 * Every source Tell reads (packages/config/src/sources-registry.ts) joined with the live pack and today's usage:
 * status, pack switch, caps and what needs a decision. Ids and counts only, so it is safe in CI.
 *   pnpm sources
 */
import "dotenv/config";
import { loadPack, CAPS, type CapDef } from "@tell/config";
import { getDb, usageDaily, inArray } from "@tell/db";
import { formatSources, istDay, recentRuns, sourceHealth, type CapUse } from "@tell/pipeline";
import { LLM_STEPS, stepVersion } from "@tell/extract";

const pack = await loadPack();
// each counter over its own period: today for daily caps (with the limit that run recorded), this month for monthly
// ones, all time for totals
const used: Record<string, CapUse> = {};
if (process.env.DATABASE_URL) {
  try {
    const caps = Object.values(CAPS as Record<string, CapDef>).filter((c) => c.usage);
    const keys = [...new Set(caps.map((c) => c.usage!))];
    const rows = await getDb().select().from(usageDaily).where(inArray(usageDaily.service, keys));
    const today = istDay(), month = today.slice(0, 7);
    for (const c of caps) {
      const mine = rows.filter((r) => r.service === c.usage && (c.per === "total" || (c.per === "month" ? String(r.day).startsWith(month) : String(r.day) === today)));
      if (!mine.length) continue;
      const day = c.per === "day" ? mine[0] : undefined;
      used[c.usage!] = { used: mine.reduce((a, r) => a + r.used, 0), ...(day ? { limit: day.limit } : {}) };
    }
  } catch (e) { console.log(`(usage not read: ${(e as Error).message.slice(0, 80)})`); }
}
const steps = LLM_STEPS.map((s) => ({ id: s.id, model: s.model, cap: s.cap, serves: s.serves, version: stepVersion(s, pack) }));
const health = process.env.DATABASE_URL ? sourceHealth(await recentRuns(30).catch(() => [])) : undefined;
console.log(formatSources(pack, used, { legacyOn: process.env.LEGACY_LEADS === "on", steps, ...(health ? { health } : {}) }));
process.exit(0);
