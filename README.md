# Tell — Lead Intelligence

A self-hosted lead-signal engine. It watches public sources for **events** (a contract ending, a funding round, a new plant consent, a hiring freeze, a shortage, a permit), works out which **other companies** can sell into each event, proves the fit with cited evidence, ranks them, finds the person to contact and sends the result to Telegram and a Google Sheet. Drafts are written only when you click "Create draft".

The code is business-neutral. Everything about a business (ICP, signals, rosters, prompts, sources, recipients) lives in a private **config pack**. The example pack (`packs/example-gtm/`) is for a freelance GTM engineer; write your own for any B2B offer.

Stack: TypeScript (run with `tsx`, no build step), pnpm monorepo, Node ≥ 22, Neon (Postgres), Cloudflare R2 + a Cloudflare Worker scheduler, GitHub Actions, Claude (Haiku 5.5 for the gates, Sonnet 5.5 for drafts), Gmail, Google Sheets, Telegram. Fixed cost is ₹0 on free tiers; the spend is model calls and a few paid lookups, every one capped and counted before it is made.

## How it works

**The product today is opportunity leads** (`pnpm opps`): an event at one company is a lead for the companies that can sell into it.

```
rosters (federal awardees, company search, your imports)
  -> events (contracts ending, news headlines, collected signals, public records)
  -> matched in code -> fact-checked against the event's own text
  -> proof of fit (the beneficiary's own site shows it sells what the event needs)
  -> ranked per beneficiary -> buyers found -> sure emails
  -> lead check before sending -> Telegram + Sheet
```

- **Fact-check.** Every news / signal lead is checked against its own text: quotes word for word, or the event is "unclear" and dropped.
- **Proof of fit.** A lead goes out only when the beneficiary's site contains a verbatim quote showing it sells what the event needs.
- **Never guess.** No guessed domains, emails or phones; only `verified` or `observed` emails are shown.
- **Lead check.** A final gate holds any lead that breaks an invariant (no events, missing proof, bad score parts, unsure email). Every drop in the path is recorded in `lead_trace` with its stage and reason (`pnpm leads:why <domain>`).
- **Source health.** Every source run is tracked (`source_runs`); `pnpm sources` and `pnpm sources:yield` show caps, usage, alarms and which collectors earn their keep.

The older **company-as-lead digest** (HN + web-search tick, board discovery and diff, scoring, daily email digest, follow-ups, same-day alerts) still exists but runs only with `LEGACY_LEADS=on`. Its code lives in `legacy/` folders inside the packages, behind a test-enforced fence.

### Jobs

Jobs run on GitHub Actions but are **triggered by a Cloudflare Worker** (`infra/scheduler`), because GitHub's cron was unreliable. Nothing scheduled runs on Sunday (IST).

| Workflow | Trigger | What it does |
|---|---|---|
| `daily.yml` | 07:30 IST | migrate -> pack check -> partitions -> funding news -> niche public records -> (legacy steps when on) -> sheet sync -> bounces -> `pnpm opps` -> healthchecks ping -> upkeep |
| `tick.yml` | every 30 min | legacy tick (HN + web search); also same-day alerts when legacy is on |
| `boards.yml` | Saturdays 03:45 IST | weekly discovery and account watch (legacy), signals report, source yield, champion check |
| `enrich.yml` | on click | "Find email" from the Sheet / Telegram |
| `drafts.yml` | on click | "Create draft": one checked email per click |
| `ci.yml` | push | typecheck and tests |

### Sources

Funding news (Serper), JSearch, openFDA, USASpending, CMS, SEC Form D, Socrata portals (permits, motor carriers), MPCB consents, tender mail, your own CSV imports, and more. Every source is declared in `packages/config/src/sources-registry.ts` with its terms verdict, caps and files. Sources respect robots.txt and each site's terms (`packages/watchers/src/policy.ts`).

## Config packs

A pack is a folder of YAML files, validated at startup. Optional files fall back to defaults.

| File | What it holds |
|---|---|
| `pack.yaml` | name, offer, crawler identity, timezone, working regions |
| `icp.yaml` / `buyers.yaml` | which companies / which people (department, seniority, decision power) |
| `signals.yaml` | signal types, likelihood ratios, half-lives, strengths, keyword gate |
| `opportunities.yaml` | opportunity settings; may be split into `rosters.yaml`, `collectors.yaml` and `feeds.yaml` |
| `sources.yaml` | which sources run, their queries and budgets (funding news, JSearch, niche records, …) |
| `plays.yaml`, `roles.yaml`, `tools.yaml`, `critic.yaml` | legacy digest: why-now plays, role patterns, tool detection, vendor rules |
| `extractor.yaml` | what a genuine need looks like (LLM prompts) |
| `domains.yaml` | domains that are never a lead's company |
| `copy.yaml` | the email copy brief: voice, openers, banned phrases, examples |
| `delivery.yaml` | recipients, Sheet, alerts, signature |

**Keep your real pack private.** The repo is public, so the pack loads from private R2 in production. Which pack loads: `TELL_PACK_R2_PREFIX` (R2) > `TELL_PACK_DIR` > `packs/example-gtm`.

```bash
pnpm pack:check packs/my-pack            # validate (plus wiring warnings)
pnpm pack:map packs/my-pack              # sources -> signals -> plays -> offers per industry
pnpm pack:push packs/my-pack packs/main  # safe upload: diff, refusals, backup of the live pack
pnpm pack:rollback packs/main            # put a backup back live
```

Then set the repository variable `TELL_PACK_R2_PREFIX=packs/main`.

## Commands

Full list with every flag: [CLAUDE.md](CLAUDE.md). The ones you will use most:

| Command | Does |
|---|---|
| `pnpm db:migrate` | create or update the database schema |
| `pnpm opps [--dry] [--show]` | run the opportunity path (`--show` / `--dry` are local only) |
| `pnpm leads:why <domain\|name>` | why a company did or didn't get a lead |
| `pnpm niche [source]` / `pnpm funding` | daily public-record and funding-news collectors |
| `pnpm sources` / `pnpm sources:yield` / `pnpm signals:report` | source health and caps / collector yield / which industries you can pitch |
| `pnpm poc <domain>` / `pnpm brief <briefs/x.yaml>` | a free proof of concept / sample for one prospect (local only) |
| `pnpm freelist <domain>` | the free list a niche email promises, from public data |
| `pnpm credits` | live provider balances and Tell's own usage |
| `pnpm enrich:requests` / `pnpm drafts:requests` | answer "Find email" / "Create draft" clicks |
| `pnpm sheet:setup <pack>` / `pnpm sheet:sync` | create the Sheet / sync rows and labels |
| `pnpm ops` / `pnpm tune` / `pnpm forget` | nightly upkeep and backup / tuning proposals / delete a person everywhere |
| `pnpm typecheck && pnpm test` | checks (tests use a frozen fixture pack; golden sets and a replay day in `evals/`) |

## Layout

`packages/config` (pack schema, loader, caps, source registry) · `db` (Drizzle schema, migrations) · `watchers` (source adapters, politeness, policy) · `extract` (LLM gates and writer) · `intel` (pure logic: rules, ranking) · `people` (entity resolution, contacts) · `pipeline` (orchestration; `opps/` is one file per stage) · `deliver` (Telegram, Sheet, Gmail) · `ops` (backups, janitor, usage guard). Design invariants: [docs/invariants.md](docs/invariants.md).

## Setup and safety

Setup for a new copy: [SETUP.md](SETUP.md). This repo is public: code only, never data, packs or secrets. CI logs are public, so scripts print counts only there, and commands that print lead details refuse to run when `CI` is set.
