import type { CapName } from "./caps.js";

/**
 * Every source Tell reads, in one list (Phase 1 of PLAN-structure.md, 30 Nov 2026). Data only: nothing here changes what
 * runs. `pnpm sources` prints it joined with the live pack, and pipeline/src/sources-registry.test.ts holds it to the
 * code: every file exists, every terms key is in watchers/policy.ts, every cap is in config/src/caps.ts, a legacy-only
 * source's workflow steps are gated, and every watcher file belongs to an entry.
 *
 * Adding a source: give it an entry here with status "trial" and today's date (the new-source checklist in
 * docs/invariants.md). After 14 days, `pnpm signals:report` / the yield report decide active, paused or retired.
 */

/** What a source is: a lead source (events or signals), or a provider other stages call (resolution, people, email). */
export type SourceKind = "news" | "feed" | "public_record" | "job_board" | "mailbox" | "import" | "search" | "event_detail" | "provider";
/** trial = added within 14 days, yield not measured yet; active = kept on purpose; paused = off, kept for later;
 *  retired = off for good (code may be deleted) */
export type SourceStatus = "trial" | "active" | "paused" | "retired";
/** Which product a source feeds: opportunity leads (pnpm opps), the legacy company-as-lead digest (LEGACY_LEADS=on),
 *  or every stage (resolution, people, email). */
export type Serves = "opportunities" | "legacy" | "shared";


export interface SourceDef {
  id: string;
  label: string;
  kind: SourceKind;
  status: SourceStatus;
  /** the day its code was added (git), YYYY-MM-DD */
  since: string;
  /** why it is in its status, in a few words */
  note?: string;
  serves: Serves[];
  /** keys of watchers/policy.ts SOURCE_POLICY holding its robots / terms verdict; [] = no verdict recorded yet */
  terms: string[];
  /** where it reads from */
  regions: string[];
  /** the pack setting that turns it on (dotted path from the loaded pack), when there is one */
  pack?: string;
  /** the command that runs it, and the workflow that runs the command (none = local only / on demand) */
  run: { command: string; workflow?: "tick" | "daily" | "boards" | "enrich" | "drafts";
    /** workflow commands (prefixes of a step's `run:`) that run only with the repo variable LEGACY_LEADS=on: a source
     *  that feeds only the paused legacy digest (the registry test checks every such step is gated) */
    legacyGated?: string[] };
  /** its caps in config/src/caps.ts (pack-level caps such as news_per_day live in the pack and print with it) */
  caps: CapName[];
  /** what it writes: signal types, event opportunities or tables */
  writes: string;
  /** the code that reads it, from the repo root */
  files: string[];
  /** its run ids in source_runs (pipeline/src/source-runs.ts `tracked`): exact ids, or prefixes ending in ":" (one run
   *  per collector / roster). Unset = [id]. */
  runs?: string[];
}

const IN = ["India"], US = ["United States of America"], ANY: string[] = [];

export const SOURCES: SourceDef[] = [
  // ------------------------------------------------------------------ opportunity leads: news and signals
  { id: "opps_news", runs: ["collect:"], label: "News collectors (pack opportunities of kind news)", kind: "news", status: "active", since: "2026-11-22", serves: ["opportunities"],
    terms: ["web_search"], regions: IN, pack: "opportunities.enabled", run: { command: "pnpm opps", workflow: "daily" },
    caps: [], writes: "market_events (one opportunity per collector); Serper news, usage serper_opps inside opportunities.news_per_day",
    files: ["packages/pipeline/src/opportunities.ts"] },
  { id: "opps_jobs", label: "Plant / site hiring posts (JSearch, kind jobs; its runs are collect:<id> under opps_news)", kind: "job_board", status: "active", since: "2026-11-25", serves: ["opportunities"],
    terms: [], regions: IN, pack: "opportunities.enabled", run: { command: "pnpm opps", workflow: "daily" },
    caps: [], writes: "market_events; shares the JSearch monthly quota (usage jsearch)",
    files: ["packages/pipeline/src/opportunities.ts", "packages/watchers/src/jsearch.ts"] },
  { id: "roster_search", runs: ["roster_search:"], label: "Supplier rosters: Exa company search + Maps places", kind: "search", status: "active", since: "2026-11-22", serves: ["opportunities"],
    terms: ["maps"], regions: IN, pack: "opportunities.enabled", run: { command: "pnpm opps", workflow: "daily" },
    caps: ["SAM_UEI_PER_DAY"],
    writes: "roster_members; usage exa_roster (search_per_day), places_roster (places_per_day), google_places",
    files: ["packages/pipeline/src/opportunities.ts", "packages/pipeline/src/trades.ts"] },
  { id: "mpcb_consents", label: "MPCB consent minutes (Maharashtra)", kind: "public_record", status: "trial", since: "2026-11-30", serves: ["opportunities"],
    terms: ["mpcb_consents"], regions: IN, run: { command: "pnpm niche consents (run by pnpm opps)", workflow: "daily" },
    caps: ["CONSENT_MINUTES_PER_RUN"], writes: "market_events of public_consents / consent_renewals",
    files: ["packages/watchers/src/spcb.ts", "packages/pipeline/src/consent-minutes.ts"] },
  { id: "kspcb", label: "KSPCB scanned proceedings (Karnataka, read by Haiku)", kind: "feed", status: "trial", since: "2026-11-30", serves: ["opportunities"],
    terms: ["kspcb_consents"], regions: IN, pack: "opportunities.feeds.kspcb.enabled", run: { command: "pnpm feeds kspcb (run by pnpm opps)", workflow: "daily" },
    caps: ["KSPCB_DAILY_CAP_USD"], writes: "market_events of public_consents / consent_renewals",
    files: ["packages/watchers/src/kspcb.ts", "packages/pipeline/src/kspcb.ts", "packages/extract/src/scanned-consents.ts"] },
  { id: "tgpcb", label: "TGPCB consent certificates (Telangana)", kind: "feed", status: "trial", since: "2026-11-30", serves: ["opportunities"],
    terms: ["tgpcb_consents"], regions: IN, pack: "opportunities.feeds.tgpcb.enabled", run: { command: "pnpm feeds tgpcb (run by pnpm opps)", workflow: "daily" },
    caps: [], writes: "market_events of public_consents / consent_renewals",
    files: ["packages/watchers/src/tgpcb.ts", "packages/pipeline/src/tgpcb.ts"] },
  { id: "fda_letters", label: "USFDA warning letters to working-region sites", kind: "feed", status: "trial", since: "2026-11-30", serves: ["opportunities"],
    terms: ["fda_warning_letters"], regions: IN, pack: "opportunities.feeds.fda_letters.enabled", run: { command: "pnpm feeds fda (run by pnpm opps)", workflow: "daily" },
    caps: [], writes: "market_events of fda_letters", files: ["packages/watchers/src/fda-letters.ts", "packages/pipeline/src/feeds.ts"] },
  { id: "import_alerts", label: "USFDA import alerts (66-40, 66-79)", kind: "feed", status: "trial", since: "2026-11-30", serves: ["opportunities"],
    terms: ["fda_import_alerts"], regions: IN, pack: "opportunities.feeds.import_alerts.enabled", run: { command: "pnpm feeds import-alerts (run by pnpm opps)", workflow: "daily" },
    caps: [], writes: "market_events of fda_import_alerts", files: ["packages/watchers/src/fda-import-alerts.ts", "packages/pipeline/src/feeds.ts"] },
  { id: "cppp", label: "CPPP tenders as GeM republishes them", kind: "feed", status: "trial", since: "2026-11-30", serves: ["opportunities"],
    terms: ["cppp_gem"], regions: IN, pack: "opportunities.feeds.cppp.enabled", run: { command: "pnpm feeds cppp (run by pnpm opps)", workflow: "daily" },
    caps: [], writes: "market_events of import_tenders", files: ["packages/watchers/src/cppp.ts", "packages/pipeline/src/feeds.ts"] },
  { id: "alert_mail", label: "Alert emails you subscribed to (Google Alerts, job alerts)", kind: "mailbox", status: "trial", since: "2026-11-30", serves: ["opportunities"],
    terms: ["alert_mail"], regions: IN, pack: "opportunities.feeds.alert_mail.enabled", run: { command: "pnpm feeds alerts (run by pnpm opps)", workflow: "daily" },
    caps: ["ALERT_MAIL_DAILY_CAP_USD"], writes: "market_events of alert_mail",
    files: ["packages/deliver/src/alert-mail.ts", "packages/extract/src/alert-mail.ts", "packages/pipeline/src/feeds.ts"] },
  { id: "tender_mail", label: "Tender alert emails (GeM, state portals, tender services)", kind: "mailbox", status: "trial", since: "2026-11-29", serves: ["opportunities"],
    terms: ["alert_mail"], regions: IN, run: { command: "pnpm tenders:mail (run by pnpm opps)", workflow: "daily" },
    caps: ["TENDER_MAIL_PER_RUN", "TENDER_MAIL_DAILY_CAP_USD"],
    writes: "market_events of import_tenders", files: ["packages/deliver/src/tender-mail.ts", "packages/extract/src/tender-mail.ts"] },
  { id: "tender_import", label: "Your tender exports (GeM, CPPP, state portals CSV)", kind: "import", status: "trial", since: "2026-11-29", serves: ["opportunities"],
    terms: ["niche_import"], regions: IN, run: { command: "pnpm opps tenders <csv> (local only)" },
    caps: [], writes: "market_events of import_tenders", files: ["packages/pipeline/src/tender-import.ts"] },
  { id: "roster_import", label: "Your own supplier lists (exhibitors, dealers, registers)", kind: "import", status: "active", since: "2026-11-22", serves: ["opportunities"],
    terms: ["niche_import"], regions: ANY, run: { command: "pnpm opps import <roster> <csv> (local only)" },
    caps: [], writes: "roster_members", files: ["packages/pipeline/src/opportunities.ts"] },

  // ------------------------------------------------------------------ opportunity leads: detail for an event already found
  { id: "articles", label: "The event's own article and its notice PDFs (fact-check input)", kind: "event_detail", status: "active", since: "2026-11-23", serves: ["opportunities"],
    terms: [], regions: ANY, run: { command: "pnpm opps", workflow: "daily" },
    caps: ["EVENT_CHECKS_PER_RUN", "EVENT_DAILY_CAP_USD", "PDF_PER_RUN"],
    writes: "event_checks", files: ["packages/watchers/src/article.ts", "packages/pipeline/src/event-checks.ts", "packages/extract/src/event-check.ts"] },
  { id: "notice_lookup", label: "Tender notice from the public body's site, or a second report", kind: "event_detail", status: "trial", since: "2026-11-29", serves: ["opportunities"],
    terms: ["web_search"], regions: IN, run: { command: "pnpm opps", workflow: "daily" },
    caps: ["AUTHORITY_PDF_PER_RUN", "AUTHORITY_PDF_PER_DAY",
      "SECOND_REPORT_PER_RUN", "SECOND_REPORT_PER_DAY"],
    writes: "event_checks (re-checked with the notice)", files: ["packages/pipeline/src/notice-pdf.ts"] },
  { id: "precedents", label: "Who won similar tenders (news)", kind: "event_detail", status: "trial", since: "2026-11-29", serves: ["opportunities"],
    terms: ["web_search"], regions: IN, run: { command: "pnpm opps", workflow: "daily" },
    caps: ["PRECEDENTS_PER_RUN", "PRECEDENT_PER_DAY",
      "PRECEDENT_DAILY_CAP_USD", "PRECEDENT_RESOLVE_PER_RUN"],
    writes: "tender_precedents", files: ["packages/pipeline/src/precedents.ts", "packages/extract/src/precedent.ts"] },
  { id: "award_watch", label: "Who won a watched tender, and who bid (news)", kind: "event_detail", status: "trial", since: "2026-11-29", serves: ["opportunities"],
    terms: ["web_search"], regions: IN, run: { command: "pnpm opps", workflow: "daily" },
    caps: ["AWARD_CHECKS_PER_RUN", "AWARD_PER_DAY",
      "AWARD_DAILY_CAP_USD"],
    writes: "award_watch, event_checks.gov.winner", files: ["packages/pipeline/src/award-watch.ts", "packages/extract/src/award-check.ts"] },

  // ------------------------------------------------------------------ niche public records (pnpm niche)
  { id: "niche_news_events", runs: ["niche:news"], label: "India niche events from news headlines (SME IPO, approvals, PLI)", kind: "news", status: "active", since: "2026-11-20", serves: ["opportunities", "legacy"],
    note: "its signals feed the signals collectors (projects, order wins, SME IPOs)",
    terms: ["web_search"], regions: IN, pack: "sources.niche.news_events", run: { command: "pnpm niche news", workflow: "daily" },
    caps: [], writes: "signals; usage serper_news_events (sources.niche.news_per_day)", files: ["packages/pipeline/src/niche.ts"] },
  { id: "us_public_records", runs: ["niche:fda", "niche:govcon", "niche:cms", "niche:510k", "niche:anda", "niche:awards", "niche:nppes", "niche:sam", "niche:recalls", "niche:trials", "niche:keyword", "niche:socrata"], label: "US public records (openFDA, USASpending, CMS, NPPES, SAM, Socrata, ClinicalTrials)", kind: "public_record", status: "active", since: "2026-11-20",
    note: "records outside the working regions are skipped; openFDA ANDA approvals still feed an India roster", serves: ["opportunities", "legacy"],
    terms: ["openfda", "usaspending", "cms_provider_data", "nppes", "sam", "socrata", "clinicaltrials"], regions: US, pack: "sources.niche", run: { command: "pnpm niche", workflow: "daily" },
    caps: [], writes: "signals (niche types), niche_queue", files: ["packages/watchers/src/gov.ts", "packages/watchers/src/gov2.ts", "packages/pipeline/src/niche.ts"] },
  { id: "form_d", runs: ["niche:formd"], label: "SEC Form D raises", kind: "public_record", status: "paused", since: "2026-11-14", note: "US only; outside the working regions", serves: ["legacy"],
    terms: ["sec_form_d"], regions: US, pack: "sources.niche", run: { command: "pnpm niche formd", workflow: "daily" },
    caps: [], writes: "signals form_d_raise", files: ["packages/watchers/src/formd.ts"] },
  { id: "niche_import", label: "Your niche exports (RERA, clearances, customs CSV)", kind: "import", status: "active", since: "2026-11-20", serves: ["legacy"],
    terms: ["niche_import"], regions: ANY, run: { command: "pnpm niche import <csv> (local only)" },
    caps: [], writes: "signals", files: ["packages/pipeline/src/niche.ts"] },

  // ------------------------------------------------------------------ legacy digest sources (company as the lead)
  { id: "hn", label: "Hacker News (Algolia)", kind: "news", status: "active", since: "2026-11-12", serves: ["legacy"],
    terms: ["hn"], regions: ANY, pack: "sources.hn.enabled", run: { command: "pnpm tick", workflow: "tick", legacyGated: ["pnpm tick"] },
    caps: ["HAIKU_DAILY_CAP_USD"], writes: "signals, person_leads", files: ["packages/watchers/src/hn.ts"] },
  { id: "reddit", label: "Reddit", kind: "news", status: "paused", since: "2026-11-12", note: "waiting on Reddit API approval", serves: ["legacy"],
    terms: ["reddit"], regions: ANY, pack: "sources.reddit.enabled", run: { command: "pnpm tick", workflow: "tick" },
    caps: [], writes: "signals, person_leads", files: ["packages/watchers/src/reddit.ts"] },
  { id: "web_search", label: "Web search for public help-me posts (Serper)", kind: "search", status: "active", since: "2026-11-14", serves: ["legacy"],
    terms: ["web_search"], regions: IN, pack: "sources.web_search.enabled", run: { command: "pnpm tick", workflow: "tick", legacyGated: ["pnpm tick"] },
    caps: [], writes: "signals, person_leads; usage serper (sources.web_search.per_day)", files: ["packages/watchers/src/web-search.ts", "packages/pipeline/src/scheduled.ts"] },
  { id: "yc", label: "YC directory, company and jobs pages", kind: "job_board", status: "active", since: "2026-11-12", serves: ["legacy"],
    terms: [], regions: ANY, pack: "sources.yc.enabled", run: { command: "pnpm boards:discover / boards:check / watch", workflow: "daily", legacyGated: ["pnpm boards:discover", "pnpm boards:check", "pnpm watch"] },
    caps: [], writes: "accounts, job_boards, jobs, signals", files: ["packages/watchers/src/yc.ts"] },
  { id: "ats_boards", label: "Greenhouse / Lever / Ashby boards", kind: "job_board", status: "active", since: "2026-11-12", serves: ["legacy"],
    terms: [], regions: ANY, run: { command: "pnpm boards:check", workflow: "daily", legacyGated: ["pnpm boards:check"] },
    caps: [], writes: "jobs (daily diff), signals", files: ["packages/watchers/src/ats-boards.ts", "packages/watchers/src/board-links.ts"] },
  { id: "india_ats", label: "Keka / Freshteam tenants (Common Crawl index)", kind: "job_board", status: "active", since: "2026-11-13", serves: ["legacy"],
    terms: ["keka", "freshteam"], regions: IN, run: { command: "pnpm boards:discover", workflow: "boards", legacyGated: ["pnpm boards:discover"] },
    caps: [], writes: "accounts, job_boards", files: ["packages/watchers/src/india-ats.ts", "packages/watchers/src/legacy/commoncrawl.ts"] },
  { id: "workable", label: "Workable job search", kind: "job_board", status: "active", since: "2026-11-13", serves: ["legacy"],
    terms: ["workable"], regions: IN, pack: "sources.workable.enabled", run: { command: "pnpm boards:discover --daily", workflow: "daily", legacyGated: ["pnpm boards:discover"] },
    caps: [], writes: "accounts, job_boards", files: ["packages/watchers/src/workable.ts"] },
  { id: "portfolios", label: "VC portfolio pages", kind: "job_board", status: "active", since: "2026-11-14", serves: ["legacy"],
    terms: ["portfolio"], regions: ANY, pack: "sources.portfolios", run: { command: "pnpm boards:discover --portfolios-only", workflow: "boards", legacyGated: ["pnpm boards:discover"] },
    caps: [], writes: "accounts", files: ["packages/watchers/src/legacy/portfolio.ts"] },
  { id: "jsearch", label: "JSearch (Google for Jobs) GTM roles", kind: "job_board", status: "paused", since: "2026-11-14", note: "off in the pack so the quota goes to plant / site hiring (opps_jobs)", serves: ["legacy"],
    terms: [], regions: IN, pack: "sources.jsearch.enabled", run: { command: "pnpm jsearch", workflow: "daily", legacyGated: ["pnpm jsearch"] },
    caps: [], writes: "accounts, jobs; usage jsearch (monthly quota)", files: ["packages/watchers/src/jsearch.ts", "packages/pipeline/src/discover-jsearch.ts"] },
  { id: "funding_news", label: "Funding news (Serper news + Exa)", kind: "news", status: "active", since: "2026-11-19", serves: ["opportunities", "legacy"],
    note: "funding_raise signals feed a signals collector (office fit-out)",
    terms: ["funding_news"], regions: IN, pack: "sources.funding_news.enabled", run: { command: "pnpm funding", workflow: "daily" },
    caps: [], writes: "accounts, signals funding_raise; usage serper_news, exa_funding", files: ["packages/watchers/src/funding-news.ts", "packages/pipeline/src/discover-funding.ts"] },
  { id: "account_watch", label: "Weekly account watch: homepage, DNS, tools, CT logs, PageSpeed", kind: "search", status: "active", since: "2026-11-14", serves: ["legacy"],
    terms: ["certspotter"], regions: ANY, run: { command: "pnpm watch", workflow: "boards", legacyGated: ["pnpm watch"] },
    caps: ["CERTSPOTTER_PER_RUN", "PAGESPEED_PER_RUN"],
    writes: "signals (watch states)", files: ["packages/watchers/src/legacy/infra.ts", "packages/watchers/src/legacy/pagespeed.ts", "packages/watchers/src/site.ts", "packages/pipeline/src/legacy/infra-watch.ts"] },
  { id: "gigs", label: "Freelance gigs (Remote OK, Himalayas, HN)", kind: "job_board", status: "paused", since: "2026-11-12", note: "off for the operator since 22 Nov 2026", serves: ["legacy"],
    terms: [], regions: ANY, pack: "gigs.enabled", run: { command: "pnpm gigs" },
    caps: [], writes: "gigs", files: ["packages/watchers/src/gigs.ts"] },

  // ------------------------------------------------------------------ providers other stages call
  { id: "resolvers", label: "Company resolution: Brandfetch, Wikidata, Diffbot, Maps", kind: "provider", status: "active", since: "2026-11-21", serves: ["shared"],
    terms: ["wikidata", "maps"], regions: ANY, run: { command: "(called by niche, opps, digest)" },
    caps: ["DIFFBOT_PER_DAY", "BRANDFETCH_BRAND_TOTAL"],
    writes: "accounts", files: ["packages/watchers/src/resolvers.ts", "packages/pipeline/src/niche.ts"] },
  { id: "people_search", runs: ["people_search:"], label: "People search (Exa) and LinkedIn titles from Google (Serper)", kind: "provider", status: "active", since: "2026-11-13", serves: ["shared"],
    terms: ["web_search"], regions: ANY, run: { command: "(called by opps, digest)" },
    caps: ["CUSTOMER_CONTACTS_PER_RUN", "SERPER_PEOPLE_PER_RUN", "SERPER_PEOPLE_PER_DAY",
      "OWNERS_DAILY_CAP_USD"],
    writes: "people, signal_contacts", files: ["packages/watchers/src/people-search.ts", "packages/pipeline/src/signal-contacts.ts", "packages/pipeline/src/company-reach.ts"] },
  { id: "company_reach", label: "Company inbox and phone (own site, Serper places)", kind: "provider", status: "active", since: "2026-11-26", serves: ["shared"],
    terms: ["maps"], regions: ANY, run: { command: "(called by opps)" },
    caps: ["COMPANY_REACH_PER_RUN", "COMPANY_PHONE_PER_DAY"],
    writes: "domain_mail", files: ["packages/pipeline/src/company-reach.ts", "packages/watchers/src/mail.ts"] },
  { id: "email_waterfall", runs: ["email_waterfall:"], label: "Email finders and verifiers (Prospeo, Hunter, Apollo, QEV, InboxTrue)", kind: "provider", status: "active", since: "2026-11-21", serves: ["shared"],
    terms: [], regions: ANY, run: { command: "(called by opps, digest, Find email clicks)" },
    caps: ["QEV_PER_DAY", "INBOXTRUE_PER_DAY",
      "HUNTER_PER_MONTH", "PROSPEO_PER_MONTH",
      "APOLLO_PER_MONTH", "EMAIL_WEB_PER_DAY",
      "HUNTER_DOMAIN_PER_RUN"],
    writes: "emails", files: ["packages/watchers/src/mail-apis.ts", "packages/pipeline/src/email-apis.ts", "packages/pipeline/src/waterfall.ts"] },
  { id: "site_text", label: "Beneficiary websites for proof of fit (Firecrawl when JS-only)", kind: "provider", status: "active", since: "2026-11-22", serves: ["opportunities"],
    terms: [], regions: ANY, run: { command: "(called by opps)" },
    caps: ["FIRECRAWL_PER_DAY", "FIT_CHECKS_PER_RUN",
      "FIT_DAILY_CAP_USD"],
    writes: "fit_checks", files: ["packages/watchers/src/site-text.ts", "packages/extract/src/fit-check.ts"] },
  { id: "search_fallback", label: "Tavily (when a Serper call fails)", kind: "provider", status: "active", since: "2026-11-22", serves: ["shared"],
    terms: [], regions: ANY, run: { command: "(called by Serper callers)" },
    caps: [], writes: "(nothing; the caller's cap counts the attempt)", files: ["packages/watchers/src/tavily.ts"] },
];

/** Watcher files that are plumbing, not a source (http, robots, identity, policy, types). */
export const SHARED_WATCHER_FILES = ["http.ts", "identity.ts", "index.ts", "policy.ts", "robots.ts", "types.ts", "zip.ts"];

/** Reads a dotted path from the loaded pack: true / false when it ends at a boolean or an object with `enabled`, true
 *  for any other value that is set, null when the path isn't there (pure; exported for tests). */
export function packSwitch(pack: unknown, path: string): boolean | null {
  let v: unknown = pack;
  for (const k of path.split(".")) {
    if (v == null || typeof v !== "object") return null;
    v = (v as Record<string, unknown>)[k];
  }
  if (v == null) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "object" && "enabled" in (v as object)) return (v as { enabled: unknown }).enabled !== false;
  return true;
}

/** Days since the source's code was added (for the 14-day trial rule). */
export const daysSince = (s: SourceDef, now = new Date()): number => Math.floor((now.getTime() - Date.parse(`${s.since}T00:00:00Z`)) / 86_400_000);

/** Does source `s` own run id `run` (exact id, or a prefix ending in ":")? (pure) */
export const ownsRun = (s: SourceDef, run: string): boolean => (s.runs ?? [s.id]).some((r) => (r.endsWith(":") ? run.startsWith(r) : run === r));
