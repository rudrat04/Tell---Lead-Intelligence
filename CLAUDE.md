# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Tell is a self-hosted lead-signal engine: it finds companies (and people) who need what the operator sells *right now*, explains why with cited evidence, ranks them, and emails a daily digest. The code is business-neutral; everything about a business (ICP, signals, role patterns, prompts, sources, recipients) lives in a **config pack**. The design source of truth is plan v3 (`gtm-signal-engine-plan-v3.md`, kept outside the repo); `PLAN-next.md` (git-ignored) tracks deviations, gaps and eval requirements.

**The repo is public** (free GitHub Actions minutes). Never commit packs other than `packs/example-gtm`, `.env`, `digest-preview.html`, or anything naming real leads. Scripts that run in CI must print **counts only**: Actions logs are public. `--show`, `--dry` and `--test` flags that print or render lead details refuse to run when `CI` is set.

## Commands

pnpm monorepo, Node ≥22, TypeScript run directly with `tsx` (no build step).

```bash
pnpm install
pnpm typecheck                     # tsc in every workspace package
pnpm test                          # vitest, all packages
pnpm exec vitest run packages/intel/src/rank.test.ts      # one file
pnpm exec vitest run -t "struggling to hire"              # by test name
```

Runtime jobs (need `.env`; see `.env.example`):

| Command | What it does |
|---|---|
| `pnpm db:migrate` | apply Drizzle migrations (`--baseline <tag>` only for a DB migrated by hand) |
| `pnpm db:generate` | generate a migration after editing `packages/db/src/schema.ts` (custom SQL: `cd packages/db && npx drizzle-kit generate --custom --name x`) |
| `pnpm pack:check [dir\|--r2]` / `pnpm pack:map [dir\|--r2]` / `pnpm pack:push <dir> <prefix> [--yes]` / `pnpm pack:rollback <prefix> [stamp]` / `pnpm pack:backups <prefix>` | validate a pack (plus wiring warnings, feeds aimed at a paused roster included; count only in CI) / print each industry's wiring: sources → signals it counts → plays that can fire → free and paid offers → digest list, with warnings (local only) / upload it to private R2 safely: validates, prints what changes against the live pack (`packDiff`), refuses a feed aimed at a paused roster without `--yes` (`pausedTargets`), backs the live files up to `<prefix>/_prev/<stamp>/` (10 kept) and removes pack files the folder no longer has (local only) / put a backup back live (the replaced one is backed up too) / list backups |
| `pnpm tick` / `pnpm smoke [n]` | 30-min tick (HN → cascade → resolution); smoke = capped at n items per source |
| `pnpm boards:discover [--daily\|--yc-only\|--cc-only\|--workable-only\|--portfolios-only]` / `pnpm boards:check` | daily rotating slice / weekly discovery (YC, Keka/Freshteam tenants from Common Crawl, Workable job search) / daily job-board diff |
| `pnpm gigs` | fetch freelance/contract gigs (off for the operator since Nov 22 2026: no daily step, no Gigs tab; pack `gigs.enabled`) |
| `pnpm funding` | daily funding news (Serper news API, pack `sources.funding_news`): "X raises ..." headlines → Exa company search proves the website (name + domain match, HQ in a target region) → account + `funding_raise` signal. Google News RSS is not used (robots.txt) |
| `pnpm jsearch` | daily JSearch (Google for Jobs; `JSEARCH_API_KEY` = OpenWeb Ninja, else `RAPIDAPI_KEY`; 200 req/month free): companies hiring pack roles, rotating query x place (`sources.jsearch.locations`) → accounts + roles |
| `pnpm niche [fda\|govcon\|cms\|510k\|anda\|awards\|formd\|nppes\|sam\|recalls\|news\|trials\|keyword\|socrata]` / `pnpm niche drain` / `pnpm niche dmf <csv>` / `pnpm niche import <csv> [--region R] [--segment S]` | daily niche public records (pack `sources.niche`): openFDA shortage list x ANDA holders (`shortage_anda_dormant` / `_marketed`), new ANDA approvals (`anda_approved`), 510(k) clearances (`device_cleared`); USASpending contracts ending in the window (`contract_expiring`) and newly won per NAICS group (`contract_won`; NAICS must be 2, 4 or 6 digits); CMS newly certified home health / hospice (`new_medicare_certification`); SEC Form D by industry (`form_d_raise`, needs SEC_USER_AGENT); Socrata portals from pack config (`building_permit` from NYC/Chicago/Austin permits, `new_motor_carrier` from the FMCSA census); `import` = your own exports (tenders, RERA, clearances, customs), local only |
| `pnpm niche stats` / `pnpm plays:report [days]` | niche resolve rate per source, queue, spend, contact coverage, days since your last import / delivered, 👍/👎 and outcomes per play and industry with a cut / keep / double-down verdict (counts only) |
| `pnpm freelist <domain> [--kind k] [--state XX]` | the free list a niche email promises, from public data (federal buyers + distributors, ANDA holders, CMS hospitals, city permits, recompetes), inputs from the lead's own evidence; writes `lists/` (git-ignored), local only |
| `pnpm poc <their-domain> [--place P] [--roster id] [--days 45] [--searches 4] [--leads 3] [--no-emails]` | a free proof of concept for one prospect (`pipeline/poc.ts`, local only): picks their roster (flag, roster membership, else their own site vs each roster's `must`), takes the fact-checked signals of the last `--days` that pass the same gate as leads, adds a few narrow news searches for their place and trade (`POC_SEARCHES_PER_DAY` 12, usage `serper_poc`; each headline fact-checked), keeps the strongest per buyer (stage first, a job post a stage lower, the place named, newest), finds people at each (signal-side search and cache, `POC_PEOPLE_PER_RUN` 3) and sure emails for the first two; writes `lists/poc-<domain>-<day>.md` with one anonymised signal for the first email (`anonymisedOpener`: no name, no first distinctive word) |
| `pnpm brief <briefs/x.yaml> [--sheet] [--searches N] [--no-emails]` | a free sample for one prospect from a client brief (`config/brief.ts` schema, `pipeline/brief.ts`, `deliver/brief-sheet.ts`; local only): regions, priority areas, places, window, topics, own queries, filters (`must`, `exclude`, `exclude_industries`, public bodies), score weights, top / contacts / emails counts, `not_covered`. Stored checked signals naming the regions + rounds of topic x area news searches (`briefQueries`, `BRIEF_SEARCHES_PER_DAY` 40, usage `serper_brief`), each new headline fact-checked and kept as a signal of opportunity `brief_search` (code-added: the daily run and later briefs reuse it); scored (`scoreBrief`), one lead per company (`companyWord`), people + sure emails; writes `lists/brief-<name>-<day>.md/.csv` and with `--sheet` its own Google Sheet (Leads + About tabs, Tell's token). `briefs/` is git-ignored except `briefs/example.yaml` |
| `pnpm signals:report [days] [--telegram]` | which industries you can pitch (`pipeline/signal-report.ts`): per roster, the fact-checked signals of the last `days` (30) passing the lead gate, distinct buyers, companies found and resolved; PITCH = 5+ signals from 3+ buyers (the Playbook's rule), WEAK = some, SKIP = none; says how many checks are on the current rosters (`EVENT_CHECK_VERSION`). Weekly in boards.yml with `--telegram`; CI prints totals only |
| `pnpm sources` | every source Tell reads (`config/src/sources-registry.ts`) with the live pack's switch, its caps against what was used (today / this month / all time, the limit each run recorded), and what needs a decision: trials past 14 days, no terms verdict, legacy-only sources still running while `LEGACY_LEADS` is off (ids and counts only, CI-safe) |
| `pnpm sources:yield [days] [--telegram]` | which collectors earn their keep (`pipeline/source-yield.ts`): per collector, events → fact-checked → matched → leads → 👍 / 👎 / acted on, with a verdict (keep / review / watch / not fact-checked / pause candidate after 14 days / too early); CI prints totals only, `--telegram` sends the table (weekly in boards.yml) |
| `pnpm followups [--dry] [--show]` | touch-backs: follow-up drafts (Sheet "Follow-up") for past leads delivered 5 days to `redeliver_after_days` ago, only from a fact first seen after the delivery that its industry counts; the digest runs it itself (its "Touch back" section, after today's drafts), this step drafts the rest |
| `pnpm alerts [--dry]` | same-day alert email (every tick) for the strongest fresh signals with a named contact (pack `delivery.alerts`: niche records and warm GTM asks such as explicit asks, contract roles, freeze-to-contract, moved champions); only contract awards/expiries need `min_contract_usd`; the lead still comes complete in the next digest |
| `pnpm leads:why <domain\|name> [days]` | why a company did or didn't get an opportunity lead: its `lead_trace` rows (where it stopped: gate with the event and rule, best, held, proof, pool, min_score, cut, or lead), local only |
| `pnpm opps [roster\|events\|match] [--dry] [--show] [--test] [--force] [--again] [--no-collect]` / `pnpm opps import <roster> <csv>` / `pnpm opps tenders <csv> [--region R]` (= `pnpm niche tenders`) | opportunity leads (pack `opportunities.yaml`): rosters (federal awardees, company search, your imports) → events (contracts ending, news headlines, collected signals) → matched in code → ranked per beneficiary → buyers found → Telegram + Sheet, no drafts (`--show`/`--test`/`import` local only; `--again` = a second send the same day, companies already sent today skipped) |
| `pnpm drafts:requests` | answer "Create draft" clicks (Telegram button / Sheet link, queued by the Worker, drafts.yml): one checked email per click into the Sheet's Email draft cell and Telegram |
| `pnpm score [--dry] [--show]` | score + rank accounts |
| `pnpm digest [--dry\|--test]` | score, render, send the digest (`--dry` writes `digest-preview.html`; `--test` sends with `[TEST]` and records nothing) |
| `pnpm google:auth` | one-time OAuth (gmail.send + drive.file + gmail.readonly for bounces) to get `GMAIL_REFRESH_TOKEN` into `.env` |
| `pnpm enrich:requests` | answer "Find email" clicks queued by the Worker through Tell's email waterfall and write them into the Sheet (enrich.yml, dispatched on click) |
| `pnpm niche consents` | MPCB pollution-board consent minutes (`pipeline/consent-minutes.ts`; `pnpm opps` runs it itself before collecting): each approved Consent to Establish / first Consent to Operate of a plant becomes an event of the code-added opportunity `public_consents`, fact-checked from the row's own text and routed to suppliers by its needs (counts only) |
| `pnpm tenders:mail` | tender alerts in the mailbox (GeM, state portals, tender services you subscribed to): each new mail read once, its tenders stored as signals like an export; `pnpm opps` runs it itself before collecting (counts only) |
| `pnpm bounces [days]` | read hard bounces from the sending mailbox and mark those addresses invalid (skips without gmail.readonly) |
| `pnpm watch` | weekly account watch: YC pages (founders, funding, launches), homepage + DNS changes, GTM tools |
| `pnpm sheet:setup <pack-dir>` / `pnpm sheet:sync` | create the leads Sheet / append pending rows + read labels back |
| `pnpm sheet:rebuild [--dry]` | one-time: rewrite the Leads tab in the current column order, dropping rows off the ICP or under `min_score` (rows with an Outcome stay; old tab kept as "Leads backup <date>") |
| `pnpm credits [--json f] [--dashboard dir]` | live balance at each provider (Serper, Tavily, Firecrawl, Hunter, Prospeo, Diffbot, QEV sandbox; one test search per Exa key) plus Tell's own usage_daily counters; `--dashboard` writes the usage dashboard's balances / caps / daily JSON (local only) |
| `pnpm ops` | nightly upkeep: usage guard → janitor (retention) → eval metrics → verified backup to R2 |
| `pnpm tune [--show] [--dry]` | weekly self-tuning proposals from labels (never applied; `--show` local only) |
| `pnpm forget --name "X" --domain d` / `--email e` | delete a person everywhere (Neon, Sheet, R2 backups, imported network) and suppress them |
| `pnpm drafts:backfill [--dry] [--show] [--cap usd]` | re-write opener, email draft and LinkedIn message for every delivered lead with the current `copy.yaml`, and update those Sheet columns (`--show` local only) |
| `pnpm network connections <csv>` / `clients <csv>` / `employers "A:a.com, B"` / `stats` / `champions` | local-only import of the operator's own network (LinkedIn Connections.csv, past clients) for warm paths; `champions` = weekly past-client job-move check (also in boards.yml) |

The opportunity side of a pack may be split: `rosters.yaml` (`rosters:`), `collectors.yaml` (`collectors:` = the news / signals / jobs opportunities) and `feeds.yaml` (`feeds:`) next to `opportunities.yaml` (settings); the loader merges them (`mergeOpportunityFiles`), an id in two files is an error, and a single-file pack loads as before.

Which pack loads: `TELL_PACK_R2_PREFIX` (private R2, production) > `TELL_PACK_DIR` > `packs/example-gtm`. To run locally against the operator's real pack: `TELL_PACK_R2_PREFIX=packs/main pnpm score --dry --show`.

Ad-hoc `pnpm exec tsx -e '...'` snippets run as CommonJS: use `require(...)`, wrap in an async IIFE, and `require("dotenv/config")` first.

## Architecture

Packages (`packages/*`, imported as `@tell/<name>`, `main` points at `src/index.ts`):

- **config**: pack schema (zod) + loader (local dir or R2 via aws4fetch) + `loadFixturePack()` for tests. The ICP (`icp.yaml`: which companies) and the target buyers (`buyers.yaml`: which people, with department, seniority, years, `decision_power`) are separate files; the loader stores buyers as `icp.personas` (packs without buyers.yaml keep personas in icp.yaml). Optional files fall back to defaults (`tools`, `critic`, `gigs`, `copy`). `CODE_SIGNAL_TYPES` lists signal types the code emits; a pack must define every one.
- **db**: Drizzle schema, migrations, `getDb()` (neon-http), `migrateDb()`. Re-exports `eq/and/inArray/sql` — import them from `@tell/db`, not `drizzle-orm`, or you get duplicate-type errors from two drizzle instances.
- **watchers**: source adapters (HN/Algolia, Reddit, web search via Serper (titles + snippets only, never fetches LinkedIn/X), YC directory + jobs pages, Greenhouse/Lever/Ashby, Keka/Freshteam, Common Crawl index, Remote OK, Himalayas, Workable), robots.txt, politeness (`politeGet`, per-host gap), bot identity, and `policy.ts` (per-source terms-of-use gates).
- **extract**: the LLM gates. Gate 3 post extractor and Gate 4 verifier (Claude Haiku 5.5, prompts built from the pack), `runCascade`, `HaikuClient` (classification, thinking disabled; cost tracking) and `WriterClient` (the analyst's opener, email and LinkedIn drafts: Claude Sonnet 5.5, adaptive thinking at `ANALYST_EFFORT` low (default) or medium, server-side refusal fallback, its own daily cap `WRITER_DAILY_CAP_USD` in `usage_daily` as `sonnet`).
- **intel**: pure logic, no I/O: Gate 1 rules, Gate 5 corroboration, ICP hard filters, job classification + daily board diff, scoring/ranking, gig rules.
- **people**: entity resolution (domains via tldts with private suffixes, never-guess rules, HN profile mapping), signal/person-lead persistence, contact picking by persona.
- **pipeline**: orchestration that touches the DB: tick, board discovery/check, scoring run, contacts enrichment, gigs.
- **deliver**: digest rendering + Gmail API sender + `runDigest`, Google Sheet (append rows, read labels back).
- **ops**: backups to R2, janitor (plan section 12 retention), usage guard, `computeMetrics` (nightly production evals into `eval_results`, shown in the digest health line), `forgetPerson`.

`evals/` holds the golden sets (`evals/golden/*.jsonl`, synthetic data only) run by `evals/golden.test.ts` in CI: role families, gig rules, Gate 1, staffing agencies, ranking archetypes (pairs that must rank in order). Each row's `note` names the false-positive class it guards; add a row whenever a new class is found.

Data flow:

```
tick (30 min):   watchers (HN, web search ≤ per_day) → seen-hash skip → Gate1 → Gate3 → Gate4 → resolve → signals | person_leads
daily chain:     migrate → pack:check → partitions → funding → jsearch → discover (daily slice) → boards:check (diff jobs) → tick (fallback) → digest → opps
digest:          runScoring (signals → evidence → plays → score → rank) → company facts → need check (role gaps) → re-score
                 → contactsFor → buyer part of the score (re-rank) → analyst drafts (angle from the play) → render → send → deliveries
daily slice:     boards:discover --daily (rotating Workable query x location searches + Common Crawl tenants already listed): the set of companies keeps growing
opportunities:   pnpm opps (daily, after the digest): roster refresh (every refresh_days) → resolve members (niche resolvers) → events (every refresh_days)
                 → opportunity_matches (rebuilt) → rank beneficiaries → contacts (opportunity buyers) → Telegram + Sheet; drafts only on a click
weekly:          boards:discover (YC → ICP hard filters → accounts + job_boards; own-site ATS links)
                 + Common Crawl → Keka/Freshteam tenants → backlink proof → accounts + job_boards (India coverage)
                 + Workable search (pack `sources.workable`) → company site from Workable → board subdomain proven by account uid → accounts + job_boards
```

## Rules that bite (full detail: `docs/invariants.md`)

Before changing an area, read its section in `docs/invariants.md` (Core rules · Opportunity leads · Niche public records · People and email · Delivery · Legacy digest). New invariants go there, one bullet each, not here.

- **The product today is opportunity leads** (`pnpm opps`): an event at one company is a lead for OTHER companies that can sell into it. The company-as-lead digest, same-day alerts and follow-ups run only with `LEGACY_LEADS=on`, and so do the sources only it uses (Nov 30 2026): the tick (HN, web search), JSearch GTM roles, daily and weekly board discovery, the board diff, the account watch, contact backfill, champion watch and tuning. Funding news and `pnpm niche` keep running: signals collectors read their signals. A source gated this way lists its steps in the registry's `legacyGated`, and a test fails if a step runs without the check.
- **Every news / signal lead is fact-checked against its own text** (`extract/event-check.ts`): quotes word for word or the event is unclear. Bump `EVENT_CHECK_VERSION` when the prompt or checks change.
- **Proof of fit**: a news / signal lead goes out only when the beneficiary's own site shows it sells what the event needs (a quote found word for word).
- **Never guess a domain, an email or a phone.** One candidate domain must match the name; only `verified` or `observed` emails are shown.
- **Paid calls are capped and counted before they are made** (`usage_daily`, one key per service); fallbacks never change the primary's output. Every cap lives in `packages/config/src/caps.ts` (`CAPS`: default, period, usage key, the workflow's fallback) and is read only with `capOf("NAME")` (env var when set to a number, else the default); every usage counter is in `USAGE_KEYS` and the usage store only takes those. `caps.test.ts` fails on a raw env read, an undeclared or unused cap or counter, or a workflow fallback that differs.
- **Working regions** (`pack.yaml regions`) pause everything outside them; a roster with `paused: true` gets no searches and no leads but its signals are still counted by `pnpm signals:report`.
- **Industry scope**: an industry only sees the signal types it counts; plays and capabilities fire only in their industries.
- **Public repo**: no real names in tests, docs or commits; CI prints counts only; `--show` / `--dry` / `--test` refuse to run under `CI`.
- **Idempotency by unique keys**, migrations never edited once applied, `@tell/db` re-exports drizzle helpers (import them from there).
- **Every source is in the registry** (`packages/config/src/sources-registry.ts`): a new one gets an entry with status `trial` and today's date, its policy.ts terms key, its caps (env var, code default, the workflow's fallback when it differs, usage key) and its files. `sources-registry.test.ts` fails when a file, terms verdict, cap default, workflow fallback or usage key drifts from the code, or a watcher file belongs to no entry.
- **The opportunity path is one file per stage** (Nov 30 2026, `packages/pipeline/src/opps/`): `shared` (OppLead, OppRunStats, liveness, scoring helpers, round-robin), `scope` (working regions, paused rosters), `rosters`, `events`, `match`, `gate` (the fact-check gate), `fit` (proof of fit), `rank` (candidates → gate → best per company → hold-back → proof → pool → people → sure emails → reach → precedents → explanations), `collect` (one run's collection), `trace`. `opportunities.ts` only re-exports them. Every drop is recorded with its stage and reason in `lead_trace` (real runs, 30 days); `rankOpportunityLeads` also returns the rows. LLM steps are listed in `extract/src/steps.ts` with a prompt hash (`stepVersion`); `evals/steps.test.ts` snapshots them, so a prompt change must be accepted with `-u` in its own commit.
- **The legacy fence** (Nov 30 2026, `evals/legacy-fence.test.ts`): code only the company-as-lead digest uses (digest, follow-ups, same-day alerts, sheet rebuild, draft backfill, judged scoring, play builder, role gaps, tuning, the account watch, Common Crawl / Workable / portfolio discovery, infra and PageSpeed watchers) lives in `legacy/` folders inside deliver, intel, pipeline and watchers; the packages still re-export it, so legacy scripts work unchanged. Live code and live scripts must not import it (by path or by a name only a `legacy/` file defines); legacy scripts are listed in the test. Shared code stays outside `legacy/`. Deleting legacy code is a separate decision.
- **The lead check before sending** (Nov 30 2026, `pipeline/opps/qa.ts` `leadReady` / `checkLeads`, run at the end of `rankOpportunityLeads`): holds a lead (not sent; lead_trace stage `qa` with the reason) that breaks an invariant another stage keeps: no events; a news / signal lead without a fact-checked need and stage, or without the proof quote from its site (verify on); score parts out of range or not adding up; an unsure email still attached. Warns (still sent, counted) for nobody to reach yet and no play line. The Telegram summary carries "N ready · M held (why) · warnings"; a day where every lead is held says so. A hold means a stage broke, not that a lead was weak: add a rule here only for an invariant, and test it in the replay day.
- **Source health** (Nov 30 2026, `pipeline/source-runs.ts`, table `source_runs`, 60 days): every source and provider run goes through `tracked(id, fn, fallback, { items, skipped, failed })`: it returns the run's result (or the fallback when it throws, as the old `.catch` did) and records ok / skipped / error with items and the error text. Ids: registry ids, `collect:<collector>`, `roster_search:<roster>`, `niche:<source>`, `email_waterfall:<step>`, `people_search:<step>`; every id the code records must belong to a registry source (`runs`, test). `pnpm sources` shows each source's runs and alarms; `pnpm opps` sends one "Source health" Telegram line on real runs when a source failed 3 runs in a row or brought nothing for 7. New source and provider calls go through `tracked`, never a bare `.catch(() => zero)`.
- **The replay day** (`evals/replay.test.ts`): one synthetic day (8 fictional companies, 7 events) run through the opportunity path after collection (matching, the fact-check gate, scoring, hold-back, proof of fit, contacts, sure emails, company reach, the Telegram text) on PGlite migrated with the production SQL (`@tell/db/testing` `startTestDb`, which makes every `getDb()` return it), every outside call faked and recorded, network and keys blocked. Hand-written outcomes per rule, plus a snapshot of the messages. A change to who gets a lead, why, in what order, or what it says turns it red: update the expectation on purpose (`vitest -u` for the text) and say why in the commit.
- **Tests use the frozen fixture pack** (`packages/config/fixtures/pack`), never `packs/*`. Add a golden row (`evals/golden/*.jsonl`) for every new false-positive class.

## Operations

- Jobs run on **GitHub Actions** (`.github/workflows`) but are **triggered by a Cloudflare Worker** (`infra/scheduler`, free plan) via `workflow_dispatch`, because GitHub's own cron was unreliable; the workflows have no `schedule:`. `tick.yml` every 30 min, `daily.yml` 07:30 IST (migrate → pack check → partitions → boards → gigs → fallback tick → sheet sync → bounces → digest → healthchecks ping → upkeep), `boards.yml` Saturdays 03:45 IST (discovery + account watch). **Nothing scheduled runs on Sunday (IST)**: the Worker drops every cron that fires on a Sunday in India (`isSundayIst`); on-click jobs (Find email, Create draft) still run. healthchecks.io alerts if the daily ping is missing (its schedule must skip Sundays too).
- Secrets live in GitHub repo secrets and `.env`; the pack location is the repo variable `TELL_PACK_R2_PREFIX`.
- Migrations are applied by `pnpm db:migrate` (also the first step of `daily.yml`). Never edit an applied migration.
- External sources: respect robots.txt and each source's terms (recorded in code comments: Remote OK link-back, Himalayas section 113, Reddit off pending approval). Don't bypass access controls (e.g. CSRF-protected APIs).

## Eval and improvement requirements (from the operator)

When building evals or self-tuning, cover: India coverage at every stage (the operator is India-first; YC-only discovery yields ~3.5% Indian accounts), people-not-accounts (every lead names a persona-matched contact), regression fixtures for every false-positive class found so far (contract sales hires, stale fast-lane signals, recruiter titles, old roles announced as new, "Growth Engineer", internships, full-time "consultant" gigs), and the ranking bias of large companies with many sales roles over tiny teams matching two plays.

Status vs plan v3 and the not-built list: `docs/status.md`. `PLAN-next.md` (git-ignored) holds the private side: the operator's pack details, live numbers and open questions.
