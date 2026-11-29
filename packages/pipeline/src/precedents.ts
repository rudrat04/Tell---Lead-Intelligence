import { createHash } from "node:crypto";
import type { Pack } from "@tell/config";
import { serperNews, companyKey, readArticle, type NewsItem } from "@tell/watchers";
import { HaikuClient, readPrecedents, type EventCheck, type LlmClient, type Precedent } from "@tell/extract";
import { getDb, tenderPrecedents, companySeeds, inArray, and, eq } from "@tell/db";
import { neonUsage, type UsageStore } from "./usage.js";
import { normSupplier } from "./trades.js";
import { persistNicheRecords, type NicheRecord, type NicheResult } from "./niche.js";

/**
 * Precedents for public tenders: who won this kind of work before, from whom, how big and at what price. A bidder sees
 * its likely rivals and a price band; a supplier sees the companies that usually win (its likely customers). One news
 * search per kind of work and place (`tender_kind` from the fact-check, normalised like trades so wording doesn't split
 * it), read by Haiku and held to each result's own words (extract/precedent.ts), cached in tender_precedents for
 * PRECEDENT_DAYS (30). Caps: PRECEDENTS_PER_RUN (4) new kinds a run, PRECEDENT_PER_DAY (6) searches (usage_daily
 * `serper_precedent`), PRECEDENT_DAILY_CAP_USD (0.02, `haiku_precedent`). Winners are resolved to their websites like
 * any public record (persistNicheRecords, source `precedent`, free resolvers only, each name once, PRECEDENT_RESOLVE_PER_RUN 6): a
 * precedent is not a pack signal, so no signal is written, and a winner is shown as "won similar tenders", never as
 * bidding now.
 */

export const PRECEDENT_DAYS = 30;
const DAY = 86_400_000;
export const GL: Record<string, string> = { India: "in", "United States of America": "us", "United Kingdom": "gb", "United Arab Emirates": "ae", Singapore: "sg", Australia: "au", Canada: "ca" };

/** The cache key of a kind of work in a place (pure; exported for tests): the same words in any order or plural = one key. */
export function precedentKey(kind: string, region: string): string | null {
  const k = normSupplier(kind);
  if (k.split(" ").length < 2 || !region) return null;
  return `prec:${createHash("sha1").update(`${region}|${k}`).digest("hex").slice(0, 12)}`;
}
/** The news search for a kind of work's past awards (pure; exported for tests). */
export const precedentQuery = (kind: string) => `${kind} tender winners`;

/** A lead's precedents, the event's own report and its own winner left out, newest first, at most `n` (pure). */
const winnerKey = (s: string) => companyKey(s.replace(/\b(private|pvt|limited|ltd|llp|inc|llc|corp|corporation|company|co)\b\.?/gi, " "));
export function precedentsForEvent(rows: Precedent[], ev: { url: string; winner?: string | null }, n = 5): Precedent[] {
  const w = ev.winner ? winnerKey(ev.winner) : "";
  const out: Precedent[] = [];
  // newest first; a winner reported twice (or as "Fabrikam" and "Fabrikam Energy") is shown once, its newest award
  for (const r of rows.filter((r) => r.url !== ev.url && (!w || winnerKey(r.winner) !== w)).sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))) {
    const k = winnerKey(r.winner);
    if (!k || out.some((o) => { const x = winnerKey(o.winner); return x.startsWith(k) || k.startsWith(x); })) continue;
    out.push(r);
    if (out.length >= n) break;
  }
  return out;
}

/** Price, size and buyer for precedent rows that lack them, from each row's own article (in place). One article per
 *  report URL, the rows it names filled by winner. */
export async function fillPrices(rows: Precedent[], k: { kind: string; region: string }, llm: LlmClient & { spent?: number }, usage: UsageStore, capUsd: number,
  article?: ((url: string) => Promise<{ text: string } | null>) | null): Promise<number> {
  const read = article === undefined ? readArticle : article;
  if (!read) return 0;
  const urls = [...new Set(rows.filter((r) => !r.price).map((r) => r.url))].slice(0, Number(process.env.PRECEDENT_ARTICLES ?? 2));
  let filled = 0;
  for (const url of urls) {
    const a = await read(url).catch(() => null);
    if (!a) continue;
    const before = llm.spent ?? 0;
    const got = await readPrecedents(llm, k.kind, k.region, [{ title: "", snippet: a.text, url, postedAt: null }]).catch(() => []);
    if (llm.spent != null) await usage.addSpend("haiku_precedent", llm.spent - before, capUsd);
    for (const r of rows.filter((x) => x.url === url)) {
      const m = got.find((g) => winnerKey(g.winner) === winnerKey(r.winner) || winnerKey(g.winner).startsWith(winnerKey(r.winner)) || winnerKey(r.winner).startsWith(winnerKey(g.winner)));
      if (!m) continue;
      if (!r.price && m.price) { r.price = m.price; filled++; }
      if (!r.quantity && m.quantity) r.quantity = m.quantity;
      if (!r.buyer && m.buyer) r.buyer = m.buyer;
    }
  }
  return filled;
}

export interface PrecedentDeps {
  /** a past win's full article (watchers readArticle); null = off */
  article?: ((url: string) => Promise<{ text: string } | null>) | null;
  llm?: (LlmClient & { spent?: number }) | null;
  news?: ((q: string, gl: string) => Promise<NewsItem[]>) | null;
  usage?: UsageStore;
  persist?: typeof persistNicheRecords | null;
}
export interface PrecedentEvent { url: string; check: EventCheck | null | undefined; region: string | null }

/** Precedent rows per event URL (public bodies' events only; cached kinds from the table, new ones inside the caps). */
export async function precedentsFor(evs: PrecedentEvent[], pack: Pack, opts: { now: Date; write: boolean; deps?: PrecedentDeps }): Promise<{ byUrl: Map<string, Precedent[]>; searched: number; resolved: number }> {
  const db = getDb(), usage = opts.deps?.usage ?? neonUsage();
  const kinds = new Map<string, { kind: string; region: string; urls: string[] }>();
  for (const e of evs) {
    const g = e.check?.gov, where = e.check?.where ?? e.region;
    if (!g?.kind || !where) continue;
    const key = precedentKey(g.kind, where);
    if (!key) continue;
    const k = kinds.get(key) ?? { kind: g.kind, region: where, urls: [] };
    k.urls.push(e.url);
    kinds.set(key, k);
  }
  const byKey = new Map<string, Precedent[]>();
  if (!kinds.size) return { byUrl: new Map(), searched: 0, resolved: 0 };
  const since = new Date(opts.now.getTime() - PRECEDENT_DAYS * DAY);
  for (const r of await db.select().from(tenderPrecedents).where(inArray(tenderPrecedents.id, [...kinds.keys()]))) {
    if (new Date(r.checkedAt) >= since) byKey.set(r.id, (r.rows as Precedent[]) ?? []);
  }
  const perRun = Number(process.env.PRECEDENTS_PER_RUN ?? 4), perDay = Number(process.env.PRECEDENT_PER_DAY ?? 6), capUsd = Number(process.env.PRECEDENT_DAILY_CAP_USD ?? 0.02);
  let llm = opts.deps?.llm;
  if (llm === undefined) {
    const left = capUsd - (await usage.spentToday("haiku_precedent"));
    llm = process.env.ANTHROPIC_API_KEY && left > 0.001 ? new HaikuClient({ capUsd: left }) : null;
  }
  let news = opts.deps?.news;
  if (news === undefined) {
    const key = process.env.SERPER_API_KEY;
    news = key ? (q: string, gl: string) => serperNews({ apiKey: key, country: gl, timeRange: "y" })(q) : null;
  }
  let searched = 0;
  for (const [key, k] of kinds) {
    if (byKey.has(key) || !llm || !news || searched >= perRun) continue;
    const gl = GL[k.region];
    if (!gl) continue;
    if ((await usage.spentToday("serper_precedent")) >= perDay) break;
    await usage.addSpend("serper_precedent", 1, perDay);
    searched++;
    const items = await news(precedentQuery(k.kind), gl).catch(() => null);
    if (!items) continue; // a failed search is tried again on a later run, never cached as "nobody"
    const before = llm.spent ?? 0;
    const rows = await readPrecedents(llm, k.kind, k.region, items).catch(() => null);
    if (llm.spent != null) await usage.addSpend("haiku_precedent", llm.spent - before, capUsd);
    if (!rows) continue;
    // a headline rarely carries the price: the full article of up to PRECEDENT_ARTICLES (2) wins without one is read
    // for it (the same reader, held to the article's words), so a bidder sees a price band
    await fillPrices(rows, k, llm, usage, capUsd, opts.deps?.article);
    byKey.set(key, rows);
    // facts, not deliveries: cached on dry runs too, so a dry run doesn't pay for the same search twice
    await db.insert(tenderPrecedents).values({ id: key, kind: k.kind, region: k.region, rows, checkedAt: opts.now })
      .onConflictDoUpdate({ target: tenderPrecedents.id, set: { kind: k.kind, region: k.region, rows, checkedAt: opts.now } });
  }
  const resolved = await resolveWinners(byKey, kinds, pack, opts);
  const byUrl = new Map<string, Precedent[]>();
  for (const [key, k] of kinds) for (const u of k.urls) byUrl.set(u, byKey.get(key) ?? []);
  return { byUrl, searched, resolved };
}

/** Each winner's website: from the resolution cache, and new names looked up like public records (writes only on real
 *  runs: resolution creates accounts). Fills `domain` in place. */
async function resolveWinners(byKey: Map<string, Precedent[]>, kinds: Map<string, { region: string }>, pack: Pack, opts: { now: Date; write: boolean; deps?: PrecedentDeps }): Promise<number> {
  const db = getDb(), src = "niche:precedent";
  const all = [...byKey.entries()].flatMap(([key, rows]) => rows.map((r) => ({ r, region: kinds.get(key)?.region ?? "" })));
  const keyed = all.map((x) => ({ ...x, k: companyKey(x.r.winner) })).filter((x) => x.k);
  if (!keyed.length) return 0;
  const seedsOf = async () => new Map((await db.select().from(companySeeds).where(and(eq(companySeeds.source, src), inArray(companySeeds.sourceId, [...new Set(keyed.map((x) => x.k))])))).map((s) => [s.sourceId, s]));
  let seeds = await seedsOf();
  const persist = opts.deps?.persist === undefined ? persistNicheRecords : opts.deps.persist;
  const todo = new Map<string, NicheRecord>();
  for (const x of keyed) if (!seeds.has(x.k) && !todo.has(x.k) && x.region) {
    todo.set(x.k, { source: "precedent", name: x.r.winner, query: x.r.winner, segment: "auto", regions: [x.region],
      signal: { type: "precedent", quote: x.r.quote, url: x.r.url, observedAt: x.r.date ? new Date(`${x.r.date}T00:00:00Z`) : opts.now } });
  }
  const recs = [...todo.values()].slice(0, Number(process.env.PRECEDENT_RESOLVE_PER_RUN ?? 6));
  if (opts.write && persist && recs.length) {
    const res: NicheResult = { source: "precedent", records: 0, companies: 0, looked: 0, resolved: 0, accountsNew: 0, signals: 0, noMatch: 0, notRegion: 0, filtered: 0, badSite: 0, capped: 0, errors: 0 };
    // free resolvers only (Wikidata, Brandfetch, Maps, ...): precedents must not spend the Exa searches that resolve
    // leads, and a name is sent once (a later run sees its seed), so none waits in the Exa queue
    const free = { ...pack, sources: { ...pack.sources, niche: { ...pack.sources.niche, per_run_by_source: { ...pack.sources.niche.per_run_by_source, precedent: 0 } } } };
    await persist(recs, { pack: free, now: opts.now }, res).catch(() => null);
    seeds = await seedsOf();
  }
  let n = 0;
  for (const x of keyed) { const d = seeds.get(x.k)?.domain ?? null; x.r.domain = d; if (d) n++; }
  return n;
}
