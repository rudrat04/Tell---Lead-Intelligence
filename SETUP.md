# Setting up your own copy

Each business runs its own copy with its own accounts and keys. Create the accounts and enter the keys yourself, in a local `.env` (git-ignored) and as GitHub repository secrets. Never commit keys or your real pack: the repo is public.

## 1. Copy the code
Create your repository from this one (GitHub: **Use this template**), keep it **public** (free Actions minutes), then:
```
pnpm install
cp .env.example .env
```

## 2. Accounts (free tiers)
1. **Neon** (neon.tech): create a project (Postgres only; no other services needed). Cap autoscaling at 0.5 CU (Settings, Compute). Copy the **pooled** connection string to `DATABASE_URL`.
2. **Anthropic** (console.anthropic.com): create an API key (`ANTHROPIC_API_KEY`) and set a monthly spend limit. `HAIKU_DAILY_CAP_USD` caps daily spend in code (default 0.06).
3. **Cloudflare R2**: create a bucket and an API token with Object Read & Write on that bucket only. Set `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`. Your private pack lives here.
4. **Reddit: optional and on hold.** Reddit's Responsible Builder Policy requires approval before any API access, and written approval for commercial use. Request it honestly via the commercial contact link in that policy. Until approved, Reddit stays off in code (`packages/watchers/src/policy.ts`). The policy bans re-identifying users, so Reddit authors are only ever linked to a company the post itself names or links.

## 3. Database
```
pnpm db:migrate
```

## 4. Your config pack
```
cp -R packs/example-gtm packs/my-pack     # packs/my-pack is git-ignored; edit it for your business
pnpm pack:check packs/my-pack
pnpm pack:push packs/my-pack packs/main   # private copy in R2
```
Start with `pack.yaml` (your offer, bot name, contact URL), `icp.yaml`, `extractor.yaml` and `roles.yaml`. The likelihood ratios in `signals.yaml` are starting guesses that improve once you label leads.

## 5. GitHub secrets and variables
Repository **secrets**: `DATABASE_URL`, `ANTHROPIC_API_KEY`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`.
Optional: `SERPER_API_KEY` (web search source, pack `sources.web_search`), `RAPIDAPI_KEY` (JSearch job listings, pack `sources.jsearch`), `EXA_API_KEY` (people search; also the weekly past-client check), `PAGESPEED_API_KEY` (free Google key: weekly mobile speed check, `site_health_poor`).

Your own network (optional, local only, never committed): `pnpm network connections ~/Downloads/Connections.csv` (LinkedIn: Settings > Data privacy > Get a copy of your data > Connections), `pnpm network clients clients.csv` (columns `name,company[,title,linkedin]`), `pnpm network employers "Contoso:contoso.com, Fabrikam"`. Leads you can reach through them show a warm path and rank higher (`icp.reach.warm_path`); past clients who change jobs appear in the digest.
Repository **variables**: `TELL_PACK_R2_PREFIX` (e.g. `packs/main`), `HAIKU_DAILY_CAP_USD`.

From the repo folder, each secret can be copied from `.env` without pasting it anywhere:
```
gh secret set DATABASE_URL --body "$(grep '^DATABASE_URL=' .env | cut -d= -f2-)"
```

## 6. Check it runs
```
pnpm boards:discover   # seeds companies through your ICP
pnpm smoke 5           # one capped tick
```
Then run the workflows once from the Actions tab (`workflow_dispatch`). GitHub can take a while to start scheduled runs on a new repository.

## Later
- **Digest**: a dedicated Gmail + Google Cloud OAuth client (steps arrive with the digest feature).
- **Google Sheet**: a service account.
- **ICANN CZDS** access, for lookalike-domain signals (approval takes time).

## Adding companies from your own lists (client sourcing)

Company searches and Google Maps miss many owner-run firms. Lists you download yourself fill the gap, imported into a
roster (the companies you pitch) with one command, locally:

```bash
pnpm opps import <roster-id> <file.csv>
```

Any CSV with a company name and a website column works; headers are matched by name, so most lists import as they come:

| Field | Headers understood |
|---|---|
| Name | name, company, company name, exhibitor (name), firm (name), name of the firm, organisation / organization (name), dealer (name), distributor (name), member (name), lab (name), laboratory name, broker (name), licensee |
| Website | website, website url, web, web site, url, domain, homepage, site, company website |
| Region | region, country (else the roster's first region) |
| Description | description, products, product, product category, products services, profile, category, activity, business, scope, field |
| Place | city, location, state, address, district (added to the description) |

Rows without a website are skipped: every company still has to be proven on its own site, like any other. Good free
lists: expo exhibitor directories (often PDF: copy to a sheet), OEM dealer and partner locators, association member
directories, and official registers (licensed customs brokers, NABL labs, QCI-NABET consultants, insurance brokers,
DISCOM-empanelled solar vendors). `pnpm pack:map` lists the roster ids.
