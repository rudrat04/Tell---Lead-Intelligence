import { createHash } from "node:crypto";
import type { Pack, OpportunityDef } from "@tell/config";
import { parseDay } from "@tell/extract";
import { getDb, marketEvents, sql } from "@tell/db";

/**
 * Your own tender exports (GeM, CPPP, state e-procurement portals, paid tender services): the portals can't be read
 * automatically (CSRF tokens, captchas: watchers/policy.ts), so you download the list and import it here (local only).
 * Each row is a tender, the SIGNAL: it becomes an event of the opportunity "import_tenders" (added to the pack in code,
 * like trades), the fact-check reads the row's own text (no page is fetched), and its needs route it to the businesses
 * that can bid on it or sell to the winner, like any news tender: notice card, roles, past winners, award watch. The
 * public body is never the lead. Columns are found by their header name (GeM, CPPP and most tender services' exports
 * work as they are); a row needs a title, and one whose bid date is more than CLOSED_GRACE_DAYS (30) past is skipped.
 */

export const TENDER_IMPORT_OPP = "import_tenders";
const DAY = 86_400_000;
export const CLOSED_GRACE_DAYS = 30;

/** header names (lowercase, words joined by _) for each field, most specific first */
const COLUMNS = {
  id: ["bid_number", "bid_no", "tender_id", "tender_no", "tender_number", "tender_reference_number", "tender_reference", "reference", "reference_no", "ref_no", "nit_no", "rfp_no"],
  title: ["tender_title", "title", "items", "item", "item_description", "item_category", "tender_brief", "brief", "description", "work_description", "name_of_work", "subject"],
  org: ["organisation", "organization", "issuing_organisation", "issuing_organization", "issuing_authority", "organisation_name", "organization_name", "buyer_organisation", "department", "department_name", "department_name_and_address", "organisation_chain", "buyer", "authority", "tendering_authority", "ministry"],
  quantity: ["quantity", "total_quantity", "qty", "capacity", "size"],
  bidEnd: ["bid_submission_closing_date", "bid_end_date", "end_date", "closing_date", "bid_closing_date", "last_date", "due_date", "submission_date", "bid_due_date"],
  published: ["e_published_date", "published_date", "publish_date", "start_date", "bid_start_date", "tender_date", "date"],
  emd: ["emd", "emd_amount", "emd_amount_in_inr", "earnest_money", "earnest_money_deposit", "bid_security"],
  value: ["tender_value", "tender_value_in_inr", "estimated_cost", "estimated_value", "value", "contract_value", "est_value"],
  location: ["location", "state", "city", "place", "district", "delivery_location", "consignee_location"],
  url: ["url", "link", "tender_url", "document_link", "details_url"],
  pre: ["pre_bid_meeting_date", "pre_bid_date", "prebid_date"],
  eligibility: ["eligibility", "eligibility_criteria", "qualification", "qualification_criteria"],
} as const;
type Field = keyof typeof COLUMNS;

export interface TenderRow { key: string; title: string; org: string; fields: Partial<Record<Field, string>>; bidEndDay: string | null; publishedDay: string | null; url: string | null }

const normKey = (k: string) => k.replace(/^﻿/, "").toLowerCase().replace(/\([^)]*\)/g, " ").replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

/** A spreadsheet's rows (arrays of cells) as records by header (pure; exported for tests): the header is the first row
 *  with 3+ filled cells that names a title or tender column; dates become YYYY-MM-DD, numbers plain text. */
export function sheetRecords(rows: unknown[][]): Record<string, string>[] {
  const cell = (v: unknown) => (v instanceof Date ? (Number.isNaN(v.getTime()) ? "" : v.toISOString().slice(0, 10)) : v == null ? "" : String(v).trim());
  const known = new Set<string>([...COLUMNS.title, ...COLUMNS.id]);
  const h = rows.findIndex((r) => r.filter((c) => cell(c)).length >= 3 && r.some((c) => known.has(normKey(cell(c)))));
  if (h < 0) return [];
  const head = rows[h]!.map((c) => cell(c));
  return rows.slice(h + 1).filter((r) => r.some((c) => cell(c))).map((r) => Object.fromEntries(head.map((k, i) => [k, cell(r[i])]).filter(([k]) => k)));
}

/** Rows of an export as tenders (pure; exported for tests): columns found by header name, one tender per id (or per
 *  title + body), rows without a title, and tenders closed more than CLOSED_GRACE_DAYS ago, skipped. */
export function tenderRows(rows: Record<string, string>[], now: Date): { tenders: TenderRow[]; skipped: number; closed: number } {
  const out = new Map<string, TenderRow>();
  let skipped = 0, closed = 0;
  for (const raw of rows) {
    const r = Object.fromEntries(Object.entries(raw).map(([k, v]) => [normKey(k), (v ?? "").replace(/\s+/g, " ").trim()]));
    const fields: Partial<Record<Field, string>> = {};
    for (const [f, names] of Object.entries(COLUMNS) as [Field, readonly string[]][]) {
      const k = names.find((n) => r[n]);
      if (k) fields[f] = r[k]!.slice(0, f === "title" || f === "eligibility" ? 600 : 240);
    }
    const title = fields.title ?? "", org = (fields.org ?? "").split(/\s*(?:\|\||\|)\s*/)[0]!.split(/,\s*(?=[A-Z0-9])/)[0]!.trim();
    if (title.length < 6) { skipped++; continue; }
    const bidEndDay = fields.bidEnd ? parseDay(fields.bidEnd) : null;
    if (bidEndDay && Date.parse(`${bidEndDay}T00:00:00Z`) < now.getTime() - CLOSED_GRACE_DAYS * DAY) { closed++; continue; }
    const key = `tender:${createHash("sha1").update(fields.id ? fields.id.toLowerCase() : `${title.toLowerCase()}|${org.toLowerCase()}`).digest("hex").slice(0, 16)}`;
    const url = fields.url && /^https?:\/\//i.test(fields.url) ? fields.url : null;
    out.set(key, { key, title, org, fields, bidEndDay, publishedDay: fields.published ? parseDay(fields.published) : null, url });
  }
  return { tenders: [...out.values()], skipped, closed };
}

const LABEL: Record<Field, string> = { id: "Tender no.", title: "Work", org: "Issued by", quantity: "Quantity", bidEnd: "Bid submission closing date", published: "Published",
  emd: "EMD", value: "Tender value", location: "Location", url: "Link", pre: "Pre-bid meeting", eligibility: "Eligibility" };

/** The row as the text the fact-check reads (pure; exported for tests): every value as exported, one per line, so the
 *  check's quotes come from your export. */
export function tenderText(t: TenderRow, region: string, source = "a tender list exported from the procurement portal by the operator"): string {
  return [`${t.org ? `${t.org} has invited bids` : "Bids are invited"} for: ${t.title}.`,
    ...(Object.keys(LABEL) as Field[]).filter((f) => f !== "title" && f !== "url" && t.fields[f]).map((f) => `${LABEL[f]}: ${t.fields[f]}`),
    `Country: ${region}`, `Source: ${source}.`].join("\n");
}

/** The pack with the imported-tenders opportunity (pure): a signals collector with no roster, its events routed to
 *  companies by their needs, like trades. */
export function withTenderImports(pack: Pack): Pack {
  if (pack.opportunities.opportunities[TENDER_IMPORT_OPP]) return pack;
  const op = { kind: "signals", label: "Tenders (your imports)", buyers: [], angle: "A public tender from your own portal export: bid on it, or sell to whoever wins it.", follow: "",
    refresh_days: 7, max_age_days: 120, beneficiary_regions: [], keywords: [], verify: true, types: [], entity_segments: [], entity_regions: [], allow_entity_industries: [] } as unknown as OpportunityDef;
  return { ...pack, opportunities: { ...pack.opportunities, opportunities: { ...pack.opportunities.opportunities, [TENDER_IMPORT_OPP]: op } } };
}

/** Store the tenders as events (re-importing the same tender updates it). The URL is the tender's own link when the
 *  export has one, else `import:tender:<key>` (never fetched). */
export async function importTenders(rows: Record<string, string>[], opts: { region: string; now?: Date }): Promise<{ imported: number; skipped: number; closed: number }> {
  const now = opts.now ?? new Date();
  const { tenders, skipped, closed } = tenderRows(rows, now);
  await storeTenders(tenders, { ...opts, now });
  return { imported: tenders.length, skipped, closed };
}

/** A tender from fields already found (an alert email's row), as a TenderRow (pure; exported for tests); null without a
 *  title, or when it closed over CLOSED_GRACE_DAYS ago. */
export function tenderFrom(fields: Partial<Record<Field, string>>, now: Date): TenderRow | null {
  return tenderRows([Object.fromEntries(Object.entries(fields).map(([f, v]) => [COLUMNS[f as Field][0], v ?? ""]))], now).tenders[0] ?? null;
}

/** Store tenders as events of the import opportunity (re-storing the same tender updates it). */
const VIA = {
  export: { quote: "your tender export", source: undefined, tag: "import" },
  email: { quote: "your tender alert", source: "a tender alert email the operator subscribed to", tag: "email" },
  cppp: { quote: "CPPP via GeM", source: "the Central Public Procurement Portal, as republished on gem.gov.in/cppp", tag: "cppp" },
} as const;

export async function storeTenders(tenders: TenderRow[], opts: { region: string; now?: Date; via?: keyof typeof VIA }): Promise<number> {
  const now = opts.now ?? new Date(), db = getDb(), via = VIA[opts.via ?? "export"];
  for (const t of tenders) {
    const quote = `${t.title.slice(0, 200)}${t.org ? ` · ${t.org.slice(0, 120)}` : ""} (${via.quote})`;
    const at = t.publishedDay ? new Date(`${t.publishedDay}T00:00:00Z`) : now;
    const facts = { region: opts.region, text: tenderText(t, opts.region, via.source), source: via.tag, bidEnd: t.bidEndDay };
    await db.insert(marketEvents).values({ opportunity: TENDER_IMPORT_OPP, key: t.key, entityName: t.org || "?", entityKey: t.org ? t.org.toLowerCase().replace(/[^a-z0-9]+/g, "") : null, owner: t.org || null,
      quote, url: t.url ?? `import:tender:${t.key.slice(7)}`, eventDate: at > now ? now : at, facts, firstSeenAt: now, lastSeenAt: now })
      .onConflictDoUpdate({ target: [marketEvents.opportunity, marketEvents.key], set: { lastSeenAt: now, quote: sql`excluded.quote`, facts: sql`excluded.facts` } });
  }
  return tenders.length;
}
export type TenderField = Field;
