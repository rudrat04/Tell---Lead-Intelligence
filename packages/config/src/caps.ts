/**
 * Every spend and volume cap in one place (Phase 2 of PLAN-structure.md, 30 Nov 2026). Code reads a cap with
 * `capOf("QEV_PER_DAY")`: the env var of that name when it is set to a number (GitHub repo variables, .env), else the
 * default here. Nothing outside this file reads these env vars (pipeline/src/caps.test.ts checks it), so a default
 * lives in exactly one place and the workflows' fallbacks are checked against it.
 *
 * Caps that live in the pack (news_per_day, search_per_day, sources.niche.daily_budget, web_search.per_day ...) stay
 * in the pack: they are business choices, these are cost and rate guards.
 */

/** Every service counted in usage_daily. A counter not listed here is a type error at the usage store. */
export const USAGE_KEYS = [
  // LLM spend in USD
  "haiku", "haiku_event", "haiku_fit", "haiku_explain", "haiku_owners", "haiku_precedent", "haiku_award", "haiku_tender_mail",
  "haiku_alert_mail", "haiku_kspcb", "haiku_judge", "haiku_research", "haiku_writer", "sonnet",
  // search calls
  "serper", "serper_opps", "serper_news", "serper_news_events", "serper_market", "serper_brief", "serper_poc", "serper_people",
  "serper_places", "serper_places_phone", "serper_email", "serper_notice", "serper_second_report", "serper_precedent",
  "serper_award", "serper_resolve",
  "exa_roster", "exa_niche", "exa_funding", "exa_signal_contacts", "exa_customer_contacts", "exa_champion",
  "places_roster", "google_places", "jsearch",
  // resolution, pages, people, email
  "diffbot", "diffbot_facts", "brandfetch_brand", "firecrawl", "sam_uei",
  "qev", "inboxtrue", "hunter", "prospeo", "apollo",
  // deliveries
  "alerts",
] as const;
export type UsageKey = (typeof USAGE_KEYS)[number];

export interface CapDef {
  default: number;
  per: "run" | "day" | "month" | "total";
  /** the usage_daily counter it limits, when it is counted there */
  usage?: UsageKey;
  /** a dollar cap (LLM spend) rather than a count */
  usd?: boolean;
  /** the fallback a GitHub workflow sets (`vars.X || 'n'`) when it differs from the default: what production runs with
   *  unless a repo variable overrides it */
  workflow?: number;
}

const usd = (d: number, usage: UsageKey, workflow?: number): CapDef => ({ default: d, per: "day", usage, usd: true, ...(workflow != null ? { workflow } : {}) });
const day = (d: number, usage?: UsageKey): CapDef => ({ default: d, per: "day", ...(usage ? { usage } : {}) });
const run = (d: number, workflow?: number): CapDef => ({ default: d, per: "run", ...(workflow != null ? { workflow } : {}) });
const month = (d: number, usage: UsageKey): CapDef => ({ default: d, per: "month", usage });

export const CAPS = {
  // ---------------------------------------------------------------- LLM spend a day (USD)
  HAIKU_DAILY_CAP_USD: usd(0.06, "haiku"),
  EVENT_DAILY_CAP_USD: usd(0.05, "haiku_event", 0.06),
  FIT_DAILY_CAP_USD: usd(0.03, "haiku_fit", 0.06),
  EXPLAIN_DAILY_CAP_USD: usd(0.03, "haiku_explain"),
  OWNERS_DAILY_CAP_USD: usd(0.02, "haiku_owners"),
  PRECEDENT_DAILY_CAP_USD: usd(0.02, "haiku_precedent"),
  AWARD_DAILY_CAP_USD: usd(0.02, "haiku_award"),
  TENDER_MAIL_DAILY_CAP_USD: usd(0.03, "haiku_tender_mail"),
  ALERT_MAIL_DAILY_CAP_USD: usd(0.03, "haiku_alert_mail"),
  KSPCB_DAILY_CAP_USD: usd(0.05, "haiku_kspcb"),
  JUDGE_DAILY_CAP_USD: usd(0.05, "haiku_judge"),
  RESEARCH_DAILY_CAP_USD: usd(0.03, "haiku_research"),
  WRITER_DAILY_CAP_USD: usd(0.08, "sonnet"),
  HAIKU_WRITER_DAILY_CAP_USD: usd(0.03, "haiku_writer"),

  // ---------------------------------------------------------------- opportunity leads, per run
  EVENT_CHECKS_PER_RUN: run(40, 80),
  FIT_CHECKS_PER_RUN: run(30, 50),
  PDF_PER_RUN: run(10),
  AUTHORITY_PDF_PER_RUN: run(5),
  SECOND_REPORT_PER_RUN: run(5),
  PRECEDENTS_PER_RUN: run(4),
  PRECEDENT_RESOLVE_PER_RUN: run(6),
  AWARD_CHECKS_PER_RUN: run(4),
  CUSTOMER_CONTACTS_PER_RUN: run(4),
  COMPANY_REACH_PER_RUN: run(15),
  SERPER_PEOPLE_PER_RUN: run(5),
  CONSENT_MINUTES_PER_RUN: run(2),
  TENDER_MAIL_PER_RUN: run(20),
  POC_PEOPLE_PER_RUN: run(3),

  // ---------------------------------------------------------------- calls a day
  AUTHORITY_PDF_PER_DAY: day(8, "serper_notice"),
  SECOND_REPORT_PER_DAY: day(8, "serper_second_report"),
  PRECEDENT_PER_DAY: day(6, "serper_precedent"),
  AWARD_PER_DAY: day(8, "serper_award"),
  SERPER_PEOPLE_PER_DAY: day(10, "serper_people"),
  COMPANY_PHONE_PER_DAY: day(10, "serper_places_phone"),
  BRIEF_SEARCHES_PER_DAY: day(40, "serper_brief"),
  POC_SEARCHES_PER_DAY: day(12, "serper_poc"),
  SAM_UEI_PER_DAY: day(7, "sam_uei"),
  FIRECRAWL_PER_DAY: day(10, "firecrawl"),
  DIFFBOT_PER_DAY: day(6, "diffbot"),
  DIFFBOT_FACTS_PER_DAY: day(6, "diffbot_facts"),
  QEV_PER_DAY: day(90, "qev"),
  INBOXTRUE_PER_DAY: day(50, "inboxtrue"),
  EMAIL_WEB_PER_DAY: day(20, "serper_email"),

  // ---------------------------------------------------------------- a month / all time
  HUNTER_PER_MONTH: month(45, "hunter"),
  PROSPEO_PER_MONTH: month(40, "prospeo"),
  APOLLO_PER_MONTH: month(40, "apollo"),
  CHAMPION_PER_MONTH: month(10, "exa_champion"),
  HUNTER_RESERVE: { default: 0, per: "month" },
  BRANDFETCH_BRAND_TOTAL: { default: 90, per: "total", usage: "brandfetch_brand" },

  // ---------------------------------------------------------------- legacy digest, per run
  HUNTER_DOMAIN_PER_RUN: run(5),
  EXA_COMPANY_PER_RUN: run(3),
  ROLE_GAP_PER_RUN: run(3),
  CHAMPION_PER_RUN: run(10),
  CERTSPOTTER_PER_RUN: run(9),
  PAGESPEED_PER_RUN: run(40),
  MAX_YC_BOARDS: run(300),
  MAX_YC_PAGES: run(1200),
  // ---------------------------------------------------------------- free-tier limits the nightly usage guard warns at
  NEON_STORAGE_LIMIT_GB: { default: 0.5, per: "total" },
  R2_STORAGE_LIMIT_GB: { default: 10, per: "total" },
  EXA_MONTHLY_SEARCHES: { default: 1400, per: "month" },

  /** minutes a niche run may take (0 = no limit) */
  NICHE_MAX_MINUTES: run(0),
} as const satisfies Record<string, CapDef>;
export type CapName = keyof typeof CAPS;

/** A cap's value: its env var when set to a finite number, else the default. Read at call time, so a script may set
 *  process.env before calling. */
export function capOf(name: CapName, env: Record<string, string | undefined> = process.env): number {
  const raw = env[name];
  const n = raw == null || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(n) ? n : CAPS[name].default;
}

/** The limit production runs with when no repo variable is set: the workflow's fallback, else the default. */
export const capInWorkflow = (name: CapName): number => (CAPS[name] as CapDef).workflow ?? CAPS[name].default;
