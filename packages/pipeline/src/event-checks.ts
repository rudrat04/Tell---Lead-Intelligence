import { toRegex, type Pack, type OpportunityDef, type Roster } from "@tell/config";
import { readArticle, readPdf } from "@tell/watchers";
import { HaikuClient, checkEvent, stageRank, needsFor, pickNeed, tradeTerms, bidClosed, EVENT_CHECK_VERSION, EVENT_CHECK_FALLBACK_VERSION, type EventCheck, type GovFacts, type EventNeed, type LlmClient, type Stage, type IndustryRef } from "@tell/extract";
import { getDb, eventChecks, awardWatch, inArray, and, eq, gte } from "@tell/db";
import { neonUsage, type UsageStore } from "./usage.js";
import { tradeId, isTrade, supplierOverlap, tradeSupplier } from "./trades.js";
import { findNoticePdf, findSecondReport, thinCard } from "./notice-pdf.js";

/**
 * The fact-check of each news / signal event (extract/event-check.ts), done once per URL and cached in event_checks:
 * the article is read (robots.txt respected; records and blocked outlets are checked on their stored quote), Haiku says
 * what happened, the stage, where, and what the event company must buy from others, and code keeps only what the
 * quotes prove. Checks are made lazily, only for the events of ranked candidates, strongest first, inside
 * EVENT_CHECKS_PER_RUN (40) and EVENT_DAILY_CAP_USD (0.05, usage_daily "haiku_event").
 */

export interface EventCheckDeps {
  llm?: LlmClient | null;
  read?: (url: string) => Promise<{ text: string; pdfs?: string[] } | null>;
  /** a tender notice PDF's text (watchers readPdf); null = off */
  readPdf?: ((url: string) => Promise<{ text: string } | null>) | null;
  /** the notice from the public body's own site (pipeline/notice-pdf.ts findNoticePdf); null = off */
  notice?: ((t: { body: string; region: string | null; gov: GovFacts }) => Promise<{ url: string; text: string } | null>) | null;
  /** another outlet's report of the same tender (pipeline/notice-pdf.ts findSecondReport); null = off */
  second?: ((t: { url: string; body: string; region: string | null; gov: GovFacts }) => Promise<{ url: string; text: string } | null>) | null;
  usage?: UsageStore;
}
export interface EventToCheck { url: string; quote: string; entityName: string; entityAbout?: string | null;
  /** the event's own text (an imported tender row): read instead of fetching the URL */
  text?: string | null }

/** supplier groups a need can name: the rosters of companies that sell things (company search, imports) */
export const groupsOf = (pack: Pack): IndustryRef[] => Object.entries(pack.opportunities.rosters).filter(([, r]) => r.kind !== "usaspending_awardees").map(([id, r]) => ({ id, label: r.label }));
export const industriesOf = (pack: Pack): IndustryRef[] => Object.entries(pack.icp.industries).filter(([, v]) => !v.excluded).map(([id, v]) => ({ id, label: v.label }));

const fromRow = (r: typeof eventChecks.$inferSelect): EventCheck => ({
  verdict: r.verdict as EventCheck["verdict"], happened: r.happened ?? "", quote: r.quote, entitySells: r.entitySells ?? "", entityIndustry: r.entityIndustry ?? "other",
  where: r.where, stage: (r.stage as Stage | null) ?? null, stageQuote: r.stageQuote, needs: (r.needs as EventNeed[]) ?? [], reason: r.reason ?? "", source: r.source as EventCheck["source"], gov: (r.gov as GovFacts | null) ?? null,
});

/** Checks for these events (cached ones from the table, the rest made now, in the order given, inside the caps). */
export async function eventChecksFor(evs: EventToCheck[], pack: Pack, opts: { now: Date; write: boolean; deps?: EventCheckDeps }): Promise<{ checks: Map<string, EventCheck>; made: number; failed: number }> {
  const db = getDb(), usage = opts.deps?.usage ?? neonUsage();
  const urls = [...new Set(evs.map((e) => e.url))];
  const checks = new Map<string, EventCheck>();
  // a check one version old still stands (it only lacks the newer fields) until it is checked again, after every
  // article never checked at all: a version bump must not empty the leads for the days the re-checks take
  const stale = new Map<string, EventCheck>();
  for (let i = 0; i < urls.length; i += 500) for (const r of await db.select().from(eventChecks).where(and(inArray(eventChecks.url, urls.slice(i, i + 500)), gte(eventChecks.version, EVENT_CHECK_FALLBACK_VERSION)))) {
    (r.version >= EVENT_CHECK_VERSION ? checks : stale).set(r.url, fromRow(r));
  }
  const cap = Number(process.env.EVENT_DAILY_CAP_USD ?? 0.05), perRun = Number(process.env.EVENT_CHECKS_PER_RUN ?? 40);
  let llm: (LlmClient & { spent?: number }) | null | undefined = opts.deps?.llm;
  if (llm === undefined) {
    const left = cap - (await usage.spentToday("haiku_event"));
    llm = process.env.ANTHROPIC_API_KEY && left > 0.001 ? new HaikuClient({ capUsd: left }) : null;
  }
  // an event whose URL is the notice PDF itself is read as one
  const read = opts.deps?.read ?? ((u: string) => (/\.pdf(\?|$)/i.test(u) ? readPdf(u) : readArticle(u)));
  const pdf = opts.deps?.readPdf === undefined ? readPdf : opts.deps.readPdf;
  let pdfsLeft = Number(process.env.PDF_PER_RUN ?? 10), authorityLeft = Number(process.env.AUTHORITY_PDF_PER_RUN ?? 5);
  let secondLeft = Number(process.env.SECOND_REPORT_PER_RUN ?? 5);
  const second = opts.deps?.second === undefined ? (t: { url: string; body: string; region: string | null; gov: GovFacts }) => findSecondReport(t, { usage }) : opts.deps.second;
  const notice = opts.deps?.notice === undefined ? (t: { body: string; region: string | null; gov: GovFacts }) => findNoticePdf(t, opts.now, { usage }) : opts.deps.notice;
  const industries = industriesOf(pack), groups = groupsOf(pack);
  let made = 0, failed = 0, inRow = 0, lastError: string | null = null;
  const seen = new Set<string>();
  const order = [...evs.filter((e) => !stale.has(e.url)), ...evs.filter((e) => stale.has(e.url))];
  for (const e of order) {
    if (checks.has(e.url) || seen.has(e.url)) continue;
    seen.add(e.url);
    if (!llm || made >= perRun) break;
    const page: { text: string; pdfs?: string[] } | null = e.text ? { text: e.text } : await read(e.url).catch(() => null);
    // the tender notice the article links to (scope, EMD, eligibility, the officer): read with it, so its words count
    // as the text the check quotes from; at most two links tried, PDF_PER_RUN (10) PDFs a run
    let article = page, withPdf = false;
    if (page?.pdfs?.length && pdf) for (const u of page.pdfs.slice(0, 2)) {
      if (pdfsLeft <= 0) break;
      pdfsLeft--;
      const d = await pdf(u).catch(() => null);
      if (d) { article = { ...page, text: `${page.text}\n\nTender notice (PDF):\n${d.text}` }; withPdf = true; break; }
    }
    made++;
    const before = llm.spent ?? 0;
    let c = await checkEvent(llm, { headline: e.quote, entity: e.entityName, entityAbout: e.entityAbout ?? null, article: article?.text ?? null, industries, groups })
      .catch((err: Error) => { lastError = err.message.slice(0, 200); return null; });
    // a public body's tender with a thin card (no EMD, eligibility or bid date) and no notice linked: the notice from
    // the body's own site, if it is this tender, and the check made again with it
    if (c?.verdict === "ok" && c.gov && !withPdf && thinCard(c.gov) && notice && authorityLeft > 0) {
      authorityLeft--;
      const n = await notice({ body: c.gov.body || e.entityName, region: c.where, gov: c.gov }).catch(() => null);
      if (n) {
        const text = `${article?.text ?? e.quote}\n\nTender notice (PDF, from the public body's own site):\n${n.text}`;
        const c2 = await checkEvent(llm, { headline: e.quote, entity: e.entityName, entityAbout: e.entityAbout ?? null, article: text, industries, groups }).catch(() => null);
        if (c2?.verdict === "ok" && c2.gov) { c = c2; article = { text }; }
      }
    }
    // still thin: another outlet's report of the same tender (provably the same: it shares the tender no., the size or
    // the bid date), and the check made again with both
    if (c?.verdict === "ok" && c.gov && thinCard(c.gov) && second && secondLeft > 0) {
      secondLeft--;
      const r = await second({ url: e.url, body: c.gov.body || e.entityName, region: c.where, gov: c.gov }).catch(() => null);
      if (r) {
        const text = `${article?.text ?? e.quote}\n\nAnother report of the same tender:\n${r.text}`;
        const c3 = await checkEvent(llm, { headline: e.quote, entity: e.entityName, entityAbout: e.entityAbout ?? null, article: text, industries, groups }).catch(() => null);
        if (c3?.verdict === "ok" && c3.gov) c = c3;
      }
    }
    if (llm.spent != null) await usage.addSpend("haiku_event", llm.spent - before, cap);
    // one bad article doesn't stop the run; three failures in a row (cap, outage) do, and the rest wait
    if (!c) { failed++; if (++inRow >= 3) break; continue; }
    inRow = 0;
    checks.set(e.url, c);
    // facts, not deliveries: kept on dry runs too, so a dry run doesn't pay for the same check twice
    if (opts.write) await db.insert(eventChecks).values({ url: e.url, verdict: c.verdict, stage: c.stage, where: c.where, entityIndustry: c.entityIndustry, entitySells: c.entitySells || null,
      happened: c.happened || null, quote: c.quote, stageQuote: c.stageQuote, needs: c.needs, source: c.source, reason: c.reason || null, gov: c.gov ?? null, version: EVENT_CHECK_VERSION, checkedAt: opts.now })
      .onConflictDoUpdate({ target: eventChecks.url, set: { verdict: c.verdict, stage: c.stage, where: c.where, entityIndustry: c.entityIndustry, entitySells: c.entitySells || null, happened: c.happened || null,
        quote: c.quote, stageQuote: c.stageQuote, needs: c.needs, source: c.source, reason: c.reason || null, gov: c.gov ?? null, version: EVENT_CHECK_VERSION, checkedAt: opts.now } });
  }
  for (const [url, c] of stale) if (!checks.has(url)) checks.set(url, c);
  // an award the watch found after the check (pipeline/award-watch.ts) stands on every later read and re-check
  const govUrls = [...checks].filter(([, c]) => c.gov && !c.gov.winner).map(([u]) => u);
  // (and the bidders the news named, while no winner is known)
  for (let i = 0; i < govUrls.length; i += 500) for (const w of await db.select({ url: awardWatch.url, status: awardWatch.status, winner: awardWatch.winner, bidders: awardWatch.bidders }).from(awardWatch).where(inArray(awardWatch.url, govUrls.slice(i, i + 500)))) {
    const c = checks.get(w.url), win = w.winner as { winner: string; quote: string; others?: string[] } | null, bid = w.bidders as { names: string[] } | null;
    if (!c?.gov) continue;
    if (w.status === "awarded" && win) checks.set(w.url, { ...c, gov: { ...c.gov, phase: "awarded", winner: { name: win.winner, quote: win.quote, ...(win.others?.length ? { others: win.others } : {}) } } });
    else if (bid?.names?.length) checks.set(w.url, { ...c, gov: { ...c.gov, bidders: bid.names } });
  }
  if (lastError && process.env.TELL_DEBUG_EVENTS) console.error(`event check failed: ${lastError}`);
  return { checks, made, failed };
}

export type GateResult = { ok: true; need: EventNeed; stage: Stage } | { ok: false; why: "unchecked" | "unclear" | "no-need" | "early" | "no-place" | "elsewhere" | "peer" | "not-their-trade" | "excluded-industry" | "bid-closed" | "too-big" };

/**
 * Does this verified event make a lead for a company in this supplier group (pure; exported for tests)?
 * - the check stands (quotes found) and names something the company must buy from others;
 * - the stage is at least the opportunity's min_stage (land and plans are early; approvals, funding, orders are
 *   committed; open tenders and hiring drives are buying);
 * - the work is where the beneficiary is (or the opportunity names where beneficiaries may be: exports);
 * - the event company is not itself what this group sells (an EPC contractor winning an order is a competitor of
 *   EPC contractors, never their lead);
 * - one of its needs is this group's trade (its industry, and its `must` / keywords when it has them);
 * - a public body's tender still open for a bidder (`direct` need): not awarded, bid date not passed.
 */
/** A check with the opportunity's implied need (pure; exported for tests): only when the check verified what happened
 *  (verdict none with a quote: the text names no purchase) and the opportunity says what such an event makes its
 *  company buy. The need's quote is the verified fact; the stage is the check's, else the implied one. */
export function withImplied(c: EventCheck | undefined, op: Pick<Exclude<OpportunityDef, { kind: "usaspending_expiring" }>, "implies">): EventCheck | undefined {
  const i = op.implies;
  if (!c || !i || c.verdict !== "none" || !c.quote || c.needs.length) return c;
  return { ...c, verdict: "ok", stage: c.stage ?? i.stage, needs: [{ what: i.what, supplier: i.supplier, industry: i.industry, quote: c.quote, group: null, role: "direct", implied: true }] };
}

export function gateEvent(c0: EventCheck | undefined, op: Exclude<OpportunityDef, { kind: "usaspending_expiring" }>, roster: Roster, beneficiaryRegion: string | null, minStage: Stage, eventRegion: string | null = null, rosterId?: string, excluded?: string[], now: Date = new Date()): GateResult {
  const c = withImplied(c0, op);
  if (!c) return { ok: false, why: "unchecked" };
  if (c.verdict === "unclear") return { ok: false, why: "unclear" };
  if (c.verdict !== "ok" || !c.needs.length || !c.stage) return { ok: false, why: "no-need" };
  if (excluded?.includes(c.entityIndustry)) return { ok: false, why: "excluded-industry" };
  if (stageRank(c.stage) < stageRank(op.min_stage ?? minStage)) return { ok: false, why: "early" };
  // the place the text names wins (an Indian company's order in Chile is work in Chile); silent text = where the event
  // was found (the news search's country, the signalling company's region)
  const where = c.where ?? eventRegion;
  if (!op.beneficiary_regions.length && !where) return { ok: false, why: "no-place" };
  const allowed = op.beneficiary_regions.length ? op.beneficiary_regions : [where!];
  if (!beneficiaryRegion || !allowed.includes(beneficiaryRegion)) return { ok: false, why: "elsewhere" };
  const must = "must" in roster && roster.must ? toRegex(roster.must) : null;
  const segment = "segment" in roster ? roster.segment : "";
  // the event company is the kind of company this group lists: a peer
  if (must && c.entitySells && must.test(c.entitySells) && c.entityIndustry === segment) return { ok: false, why: "peer" };
  // a public tender awarded or past its bid date: bidding is over, so its direct needs go before one is picked (selling
  // to the winner is not over: those needs stand)
  const closed = !!c.gov && (c.gov.phase === "awarded" || bidClosed(c.gov, now));
  const open = closed ? c.needs.filter((n) => n.role === "via_winner") : c.needs;
  const label = "label" in roster ? String(roster.label ?? "") : "";
  let cands: EventNeed[];
  if (rosterId && isTrade(rosterId)) {
    // a trade (a need's own supplier search) serves the needs that named it; a re-check that words the same supplier a
    // little differently still reaches it (same industry, 3+ words in common and half of all)
    const place = where ?? beneficiaryRegion ?? "";
    cands = open.filter((n) => tradeId(n, place) === rosterId);
    if (!cands.length && label) cands = open.filter((n) => { const o = supplierOverlap(n.supplier, tradeSupplier(label)); return n.industry === segment && o.shared >= 3 && o.ratio >= 0.5; });
  } else cands = needsFor(open, { ...(rosterId ? { id: rosterId } : {}), segment, must, keywords: op.keywords });
  const need = pickNeed(cands, tradeTerms({ must, keywords: op.keywords, label: label ? tradeSupplier(label) : "" }));
  if (!need) return { ok: false, why: closed && open.length < c.needs.length && needsFor(c.needs, { segment, must, keywords: op.keywords }).length ? "bid-closed" : "not-their-trade" };
  return { ok: true, need, stage: c.stage };
}
