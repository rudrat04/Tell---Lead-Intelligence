import { type Pack, capOf } from "@tell/config";
import { neonUsage, type UsageStore } from "../usage.js";
import { getDb, and, inArray, sql } from "@tell/db";
import { readSite, type SitePage } from "@tell/watchers";
import { HaikuClient, checkFit, type FitVerdict, type LlmClient } from "@tell/extract";
import { fitChecks } from "@tell/db";
import { DAY, type OppLead } from "./shared.js";
import type { TraceRow } from "./trace.js";

/** Proof of fit: the company's own site must show it sells what the event needs. */

// ------------------------------------------------------------------------------------------------ proof of fit

/** a proof check is reused this long (sites change slowly) */
export const FIT_CHECK_DAYS = 60;
/** events tried per lead before giving up on it */
const EVENTS_TRIED = 2;
export interface FitDeps {
  /** site reader and checker (tests pass fakes) */
  read?: (domain: string, words: string[], rendered: boolean) => Promise<{ pages: SitePage[]; usedFirecrawl: boolean }>;
  llm?: LlmClient | null;
  usage?: UsageStore;
}

/** the words worth looking for on their site: the opportunity's keywords and the event's longer words (pure) */
export const siteWords = (quote: string, keywords: string[]) => [...new Set([...keywords, ...(quote.match(/\b[A-Za-z][a-z]{4,}\b/g) ?? [])].map((w) => w.toLowerCase()))].slice(0, 20);

/**
 * Keep the leads whose fit is proven (pure ordering, I/O through deps): federal leads and opportunities with
 * `verify: false` pass as they are; a news / signal lead passes when one of its top events gets a "yes" with a quote
 * from the company's own site (cached in fit_checks for FIT_CHECK_DAYS). Checks are capped per run (FIT_CHECKS_PER_RUN),
 * Haiku by FIT_DAILY_CAP_USD (usage_daily "haiku_fit"), Firecrawl renders by FIRECRAWL_PER_DAY ("firecrawl").
 * Unproven leads are dropped: without a site that shows the fit, the email would be a guess.
 */
const fitEventKey = (e: { url: string; need?: unknown }) => (e.need ? `${e.url}#need` : e.url);

/** True when the cache alone decides a lead's proof (pure; exported for tests): every event tried, in order, up to
 *  the first cached yes, has a cached verdict, so no fresh check would be made. */
export function fitSettled(keys: string[], cached: Map<string, { verdict: string; proof?: string | null; proofUrl?: string | null }>): boolean {
  for (const k of keys) {
    const v = cached.get(k);
    if (!v) return false;
    if (v.verdict === "yes" && v.proof && v.proofUrl) return true;
  }
  return true;
}

export async function proveFits(cands: OppLead[], pack: Pack, opts: { now: Date; write: boolean; want: number; fit?: FitDeps; trace?: TraceRow[] }): Promise<{ leads: OppLead[]; proven: number; unproven: number; checks: number }> {
  const db = getDb(), usage = opts.fit?.usage ?? neonUsage();
  const cap = capOf("FIT_DAILY_CAP_USD"), perRun = capOf("FIT_CHECKS_PER_RUN"), fcCap = capOf("FIRECRAWL_PER_DAY");
  let llm: (LlmClient & { spent?: number }) | null | undefined = opts.fit?.llm;
  if (llm === undefined) {
    const left = cap - (await usage.spentToday("haiku_fit"));
    llm = process.env.ANTHROPIC_API_KEY && left > 0.001 ? new HaikuClient({ capUsd: left }) : null;
  }
  const read = opts.fit?.read ?? ((d: string, w: string[], r: boolean) => readSite(d, w, { rendered: r }));
  const ids = [...new Set(cands.map((c) => c.account.id))];
  const cached = new Map((ids.length ? await db.select().from(fitChecks).where(and(inArray(fitChecks.accountId, ids), sql`${fitChecks.checkedAt} > ${new Date(opts.now.getTime() - FIT_CHECK_DAYS * DAY)}`)) : [])
    .map((r) => [`${r.accountId}|${r.eventKey}`, r]));
  const sites = new Map<string, SitePage[]>();
  const out: OppLead[] = [];
  let proven = 0, unproven = 0, checks = 0;
  // `want` counts the leads that need proving: federal recompetes (which carry their proof) never use up the room,
  // or their high scores would keep every news / signal lead from being checked
  let tried = 0;
  for (const c of cands) {
    const op = pack.opportunities.opportunities[c.opportunity.id];
    if (!op || op.kind === "usaspending_expiring" || !op.verify) { out.push(c); continue; }
    // a lead whose verdict is already in the cache costs nothing: only leads that need a fresh check use the room,
    // or the same companies rejected on earlier days take it every run and new matches are never checked
    if (!fitSettled(c.events.slice(0, EVENTS_TRIED).map((e) => `${c.account.id}|${fitEventKey(e)}`), cached) && tried++ >= opts.want) { opts.trace?.push({ accountId: c.account.id, opportunity: c.opportunity.id, stage: "proof", reason: "no room for a proof check this run", score: c.score.score }); continue; }
    let hit: { event: OppLead["events"][number]; v: { need: string; proof: string; url: string } } | null = null;
    for (const e of c.events.slice(0, EVENTS_TRIED)) {
      // (a check against the event's verified need is a different question from the old play-label one)
      const eventKey = fitEventKey(e), k = `${c.account.id}|${eventKey}`;
      const prior = cached.get(k);
      let v: FitVerdict | null = prior ? { verdict: prior.verdict as FitVerdict["verdict"], need: prior.need ?? "", proof: prior.proof, url: prior.proofUrl, reason: prior.reason ?? "" } : null;
      if (!v) {
        if (!llm || checks >= perRun) break;
        let pages = sites.get(c.account.domain);
        if (!pages) {
          const rendered = (await usage.spentToday("firecrawl")) < fcCap;
          const r = await read(c.account.domain, siteWords(`${e.need?.what ?? ""} ${e.quote}`, op.keywords), rendered).catch(() => ({ pages: [] as SitePage[], usedFirecrawl: false }));
          if (r.usedFirecrawl) await usage.addSpend("firecrawl", 1, fcCap);
          pages = r.pages;
          sites.set(c.account.domain, pages);
        }
        checks++;
        const before = llm.spent ?? 0;
        v = await checkFit(llm, { event: e.happened || e.quote, opportunity: e.need ? `${e.need.what} (sold by: ${e.need.supplier})` : c.opportunity.label, angle: e.need ? "" : c.opportunity.angle,
          company: c.account.name ?? c.account.domain, description: c.account.description, pages, ...(e.entitySells ? { peer: e.entitySells } : {}) })
          .catch(() => null);
        if (llm.spent != null) await usage.addSpend("haiku_fit", llm.spent - before, cap);
        if (!v) break; // the checker failed (cap, outage): this lead stays unproven today
        if (opts.write) await db.insert(fitChecks).values({ accountId: c.account.id, eventKey, verdict: v.verdict, need: v.need || null, proof: v.proof, proofUrl: v.url, reason: v.reason || null, checkedAt: opts.now })
          .onConflictDoUpdate({ target: [fitChecks.accountId, fitChecks.eventKey], set: { verdict: v.verdict, need: v.need || null, proof: v.proof, proofUrl: v.url, reason: v.reason || null, checkedAt: opts.now } });
      }
      if (v.verdict === "yes" && v.proof && v.url) { hit = { event: e, v: { need: v.need, proof: v.proof, url: v.url } }; break; }
    }
    if (!hit) { unproven++; opts.trace?.push({ accountId: c.account.id, opportunity: c.opportunity.id, stage: "proof", reason: "their site doesn't show the fit", score: c.score.score }); continue; }
    proven++;
    // the proven event leads; the proof joins the reasons and the evidence the brief and the draft use
    const events = [hit.event, ...c.events.filter((x) => x !== hit!.event)];
    // (proven from their own site: the fit is certain for this event)
    events[0] = { ...events[0]!, fit: 1, reasons: [...events[0]!.reasons, `their site: "${hit.v.proof}"`] };
    out.push({ ...c, events, proof: { need: hit.v.need, quote: hit.v.proof, url: hit.v.url }, evidence: [{ quote: `Their site: "${hit.v.proof}"`, url: hit.v.url }, ...c.evidence] });
  }
  return { leads: out, proven, unproven, checks };
}
