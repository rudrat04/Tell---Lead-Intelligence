import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { z } from "zod";

/**
 * A client brief (`pnpm brief <file.yaml>`): one prospect's market described as data, so a free sample of leads can be
 * built for them in minutes. Who they sell to, where, which signals, which filters, and how a lead is scored. Every
 * field but `client` and `regions` has a default; a brief names a real prospect, so keep it out of the repo (the
 * `briefs/` folder is git-ignored except its example).
 */

const regex = z.string().min(1).refine((p) => { try { new RegExp(p.replace(/^\(\?i\)/, ""), "i"); return true; } catch { return false; } }, { message: "not a valid regular expression" });
const tiers = z.array(z.tuple([z.number(), z.number()]));

export const BriefSchema = z.object({
  /** who the sample is for, in a few words (shown on the sheet) */
  client: z.string().min(3),
  /** what they sell or do: their trade, in plain words (shown on the sheet; not used to filter) */
  sells: z.string().default(""),
  /** states / regions a lead must be in (matched as words in the signal's text) */
  regions: z.array(z.string().min(2)).min(1),
  /** areas that score higher (cities, clusters, industrial estates); also used in searches */
  priority_areas: z.array(z.string().min(2)).default([]),
  /** more place words that count as inside the regions (estates, towns) */
  places: z.array(z.string().min(2)).default([]),
  /** signals older than this are left out */
  days: z.number().int().min(1).max(365).default(60),
  /** search topics, each run against the priority areas (then the regions) until `searches` are used */
  topics: z.array(z.string().min(3)).default(["new manufacturing plant", "factory construction", "plant expansion new line"]),
  /** searches run as written, before the topic x area ones */
  queries: z.array(z.string().min(3)).default([]),
  /** the client's own customers (a list they give you): each is searched for expansion news ("<name>" new plant OR
   *  expansion OR facility), shown as their customer and scored higher; repeat buyers are the warmest leads */
  watch: z.array(z.string().min(2)).default([]),
  /** a watched customer counts wherever in the country it expands (default), not only in `regions` */
  watch_any_region: z.boolean().default(true),
  /** news searches for this brief (Serper; usage_daily "serper_brief", BRIEF_SEARCHES_PER_DAY 40); watched customers
   *  are searched first, inside this budget */
  searches: z.number().int().min(0).max(60).default(18),
  /** the fact-checked event company's industry: these are left out */
  exclude_industries: z.array(z.string()).default(["real_estate", "education", "govcon", "healthcare_provider", "travel", "software", "fintech", "services", "consumer"]),
  /** leave out events whose company is a public body (tenders) */
  skip_public_bodies: z.boolean().default(true),
  /** a lead's needs + text must match this (e.g. heavy machinery); unset = any */
  must: regex.optional(),
  /** leave out leads whose company or text matches this */
  exclude: regex.optional(),
  /** how a lead is scored (0-100, capped) */
  score: z.object({
    stage: z.object({ early: z.number().default(15), committed: z.number().default(30), buying: z.number().default(28) }).default({ early: 15, committed: 30, buying: 28 }),
    /** need words that show the lead buys what the client sells or installs */
    strong: z.object({ pattern: regex.default("(?i)machin|equipment|line|press|cnc|extru|mould|compressor|furnace|assembly|bottling|process"), points: z.number().default(22), otherwise: z.number().default(12) })
      .default({ pattern: "(?i)machin|equipment|line|press|cnc|extru|mould|compressor|furnace|assembly|bottling|process", points: 22, otherwise: 12 }),
    /** extra points when the need names the client's own trade */
    bonus: z.array(z.object({ pattern: regex, points: z.number() })).default([]),
    priority_area: z.number().default(20),
    region: z.number().default(10),
    /** [max age in days, points], first match wins */
    recency: tiers.default([[14, 14], [30, 9], [60, 4]]),
    /** [min ₹ crore, points], first match wins; no amount = `no_amount` */
    size_crore: tiers.default([[500, 8], [100, 6], [1, 3]]),
    no_amount: z.number().default(2),
    /** a lead that is one of the client's own customers (`watch`) */
    watched: z.number().default(15),
  }).default({ stage: { early: 15, committed: 30, buying: 28 }, strong: { pattern: "(?i)machin|equipment|line|press|cnc|extru|mould|compressor|furnace|assembly|bottling|process", points: 22, otherwise: 12 },
    bonus: [], priority_area: 20, region: 10, recency: [[14, 14], [30, 9], [60, 4]], size_crore: [[500, 8], [100, 6], [1, 3]], no_amount: 2, watched: 15 }),
  /** the demo leads at the top of the sheet */
  top: z.number().int().min(1).max(10).default(3),
  /** leads whose people are looked up (Exa people search) */
  contacts_for: z.number().int().min(0).max(20).default(8),
  /** leads whose people get an email lookup (Tell's waterfall) */
  emails_for: z.number().int().min(0).max(10).default(3),
  /** signals the brief asked for that no free source covers: listed on the sheet so the sample is honest */
  not_covered: z.array(z.string()).default([]),
});
export type Brief = z.infer<typeof BriefSchema>;

export class BriefError extends Error {}

export function parseBrief(text: string): Brief {
  let raw: unknown;
  try { raw = parse(text); } catch (e) { throw new BriefError(`not valid YAML: ${(e as Error).message}`); }
  const r = BriefSchema.safeParse(raw);
  if (!r.success) throw new BriefError(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return r.data;
}

export async function loadBrief(path: string): Promise<Brief> {
  return parseBrief(await readFile(path, "utf8"));
}
