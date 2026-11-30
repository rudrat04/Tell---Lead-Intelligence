/**
 * Per-source terms-of-use policy, enforced in code.
 *
 * Reddit (Responsible Builder Policy): API access needs explicit approval, commercial use needs
 * written approval, and re-identifying users "including by matching data with off-platform
 * identifiers" is prohibited. So Reddit stays disabled until approved, and Reddit authors may only
 * be linked to a company the post itself names or links (never via profiles or other platforms).
 */

export type MappingConfidence = "explicit" | "profile" | "cross-platform" | "hint";

export interface SourcePolicy {
  enabled: boolean;
  /** which author-mapping methods (plan 8a) are allowed for authors from this source */
  allowedMappings: MappingConfidence[];
  note?: string;
}

const ALL: MappingConfidence[] = ["explicit", "profile", "cross-platform", "hint"];

export const SOURCE_POLICY: Record<string, SourcePolicy> = {
  reddit: { enabled: false, allowedMappings: ["explicit"], note: "Awaiting Reddit API approval (Responsible Builder Policy)" },
  "forhire-subs": { enabled: false, allowedMappings: ["explicit"], note: "Awaiting Reddit API approval (Responsible Builder Policy)" },
  hn: { enabled: true, allowedMappings: ALL },
  // Keka tenants: robots.txt allows only /careers (the portal's own JSON API sits under it). Freshteam: only /jobs.
  // Tenants are listed from Common Crawl's public URL index; each tenant's robots.txt is checked before use.
  keka: { enabled: true, allowedMappings: ["explicit"], note: "robots.txt: /careers only" },
  freshteam: { enabled: true, allowedMappings: ["explicit"], note: "robots.txt: /jobs only" },
  // Workable: robots.txt doesn't block the job-search or widget APIs (ai-input=yes); terms have no automated-access ban.
  workable: { enabled: true, allowedMappings: ["explicit"], note: "public job search + widget API" },
  // Portfolio pages: Surge / Peak XV robots.txt allow all crawlers; robots checked per page.
  portfolio: { enabled: true, allowedMappings: ["explicit"], note: "company page's own Website link only" },
  // Checked Nov 2026 and NOT used: Inc42 terms ban bots/monitoring; Entrackr terms ban automated collection without
  // written consent; YourStory robots.txt blocks AI and RSS bots; Zoho Recruit career sites are a JS app whose job
  // data sits behind paths robots.txt disallows.
  inc42: { enabled: false, allowedMappings: [], note: "terms: no bots without written approval" },
  entrackr: { enabled: false, allowedMappings: [], note: "terms: no automated collection without written consent" },
  yourstory: { enabled: false, allowedMappings: [], note: "robots.txt blocks AI/RSS bots" },
  zohorecruit: { enabled: false, allowedMappings: [], note: "JS app; job data behind robots-disallowed paths" },
  // Certificate Transparency: SSLMate Cert Spotter API (crt.sh is NOT used: its robots.txt disallows all bots).
  certspotter: { enabled: true, allowedMappings: ["explicit"], note: "tracked accounts only; ~10 lookups/hour without a key" },
  crtsh: { enabled: false, allowedMappings: [], note: "robots.txt: Disallow /" },
  // SEC EDGAR: fair-access policy, contact email in User-Agent (SEC_USER_AGENT); exact unique name matches only.
  sec_form_d: { enabled: true, allowedMappings: ["explicit"], note: "needs SEC_USER_AGENT with a contact email" },
  // Tool forums checked Nov 2026 and NOT used: n8n and Make community terms forbid automated access and monitoring.
  n8n_forum: { enabled: false, allowedMappings: [], note: "terms: no automated access or monitoring" },
  make_forum: { enabled: false, allowedMappings: [], note: "terms: no automated access or monitoring" },
  // Web search (Serper API, Google results): only the result's title + snippet is read; LinkedIn / X pages are never
  // fetched (terms + robots). Authors map from the post text only, never via their profiles.
  web_search: { enabled: true, allowedMappings: ["explicit"], note: "search API snippets only; result pages never fetched" },
  // India-first company lists, checked Nov 2026 and NOT used: Startup India's recognised-startup search needs a login
  // and the site is "All Rights Reserved" with no data licence or API; data.gov.in and mca.gov.in refused automated
  // fetches (403, even robots.txt); Karnataka's startup portal didn't resolve. Kerala Startup Mission allows all bots
  // but its listing lives on another host whose terms weren't checked. Revisit with an official dataset or written consent.
  startupindia: { enabled: false, allowedMappings: [], note: "listing behind login; all rights reserved, no data licence" },
  datagovin: { enabled: false, allowedMappings: [], note: "403 to automated fetches" },
  mca: { enabled: false, allowedMappings: [], note: "403 to automated fetches; no free incorporation list confirmed" },
  karnataka_startup: { enabled: false, allowedMappings: [], note: "portal did not resolve" },
  kerala_startup_mission: { enabled: false, allowedMappings: [], note: "robots allows all; listing host's terms unchecked" },
  // Funding news (Nov 2026): Serper's news API (Google News results): headline, link, date and outlet only; articles
  // are never fetched. Google News RSS itself is NOT used: news.google.com/robots.txt disallows everything but the home
  // and topic pages, and names AI crawlers (ClaudeBot, GPTBot) with Disallow: /.
  funding_news: { enabled: true, allowedMappings: ["explicit"], note: "news search API: headline + link only; domain proven by company search" },
  google_news_rss: { enabled: false, allowedMappings: [], note: "robots.txt disallows /rss and blocks AI crawlers" },
  // Niche public records (Nov 2026, pnpm niche). Official APIs meant for programmatic use; records name companies, and a
  // company becomes an account only when a company search proves its website (never a name guess).
  // openFDA: CC0 data, terms (open.fda.gov/terms) allow automated use within rate limits (1,000/day without a key).
  openfda: { enabled: true, allowedMappings: ["explicit"], note: "api.fda.gov only; fda.gov pages (DMF list) refuse bots and are not fetched" },
  // USASpending: public API, no key, no automated-access ban.
  usaspending: { enabled: true, allowedMappings: ["explicit"], note: "api.usaspending.gov public API" },
  // CMS Provider Data Catalog: public datastore API (data.cms.gov/provider-data/api), no key.
  cms_provider_data: { enabled: true, allowedMappings: ["explicit"], note: "provider-data datastore API" },
  // Socrata open-data portals (city building permits, data.transportation.gov FMCSA census): public SODA API, no key
  // needed (SOCRATA_APP_TOKEN, free, raises the throttle); datasets are published for reuse.
  socrata: { enabled: true, allowedMappings: ["explicit"], note: "SODA API /resource endpoints only" },
  // NPPES weekly incremental file (download.cms.gov): public CMS data dissemination file, no key.
  nppes: { enabled: true, allowedMappings: ["explicit"], note: "weekly NPI file; organisations only" },
  // SAM.gov entity API (SAM_API_KEY, public data only; personal keys: 10 requests a day, two used per run).
  sam: { enabled: true, allowedMappings: ["explicit"], note: "public entity data via extract; 2 requests a day" },
  // Google Places / Serper places: only the website is read, and only to find the company's own domain (then checked
  // on its own homepage); no other Places content is stored.
  maps: { enabled: true, allowedMappings: ["explicit"], note: "website field only, verified on the company's own site" },
  // Operator-supplied exports (pnpm niche import <csv>): rows the operator downloaded under their own access (GeM, CPPP,
  // RERA, PARIVESH, customs data from a paid provider). Local only: the file never enters the repo or CI.
  niche_import: { enabled: true, allowedMappings: ["explicit"], note: "operator's own exports, local only" },
  // India tender / project portals checked Nov 2026 and NOT fetched: GeM (bidplus) needs a CSRF token per session;
  // CPPP search sits behind a captcha; PARIVESH and state RERA portals are JS apps with captchas; NSE blocks clients
  // without a browser session. Paid aggregators (Tender247, TenderTiger, BidAssist) or manual exports via niche import.
  // ClinicalTrials.gov API v2 (Nov 21 2026): NLM's public API for programmatic use, no key; sponsor names only.
  clinicaltrials: { enabled: true, allowedMappings: ["explicit"], note: "clinicaltrials.gov/api/v2 public API" },
  // Wikidata (Nov 21 2026): CC0 data, public API with a descriptive user agent; an item's official website only suggests
  // a candidate, matched and checked on the company's own homepage like any other.
  wikidata: { enabled: true, allowedMappings: ["explicit"], note: "wbsearchentities + wbgetentities, official website (P856)" },
  // SBIR.gov's own API answers 403 to programmatic clients (checked Nov 21 2026): not used. SBIR/STTR Phase II awards
  // come from USASpending (public), whose award descriptions name the phase.
  sbir_gov: { enabled: false, allowedMappings: [], note: "API returns 403 to programmatic clients" },
  gem: { enabled: false, allowedMappings: [], note: "CSRF-protected API: not bypassed" },
  cppp: { enabled: false, allowedMappings: [], note: "captcha on search" },
  parivesh: { enabled: false, allowedMappings: [], note: "JS app + captcha" },
  rera: { enabled: false, allowedMappings: [], note: "state portals use captchas" },
  // Public records for plant, pharma and trade signals (robots.txt checked Nov 30 2026; terms read Nov 30 2026, read-only
  // fetches of each site's disclaimer / website policy / terms page). Only MPCB's consent minutes are fetched
  // (pipeline/consent-minutes.ts); the rest stay off for the reason in their note. Evidence is always facts + a short
  // quote + the URL, never the document.
  //   no robots.txt or unreachable (ask first): GPCB, TNPCB, GIDC, KIADB, CDSCO, NHAI, SEZ India
  //   blocked: BSE (403 to automated clients), IREPS (Disallow: /), fda.gov pages (see openfda above)
  // MPCB (mpcb.gov.in): robots allows all but Drupal's /core/ and /profiles/; its only policy page is a disclaimer
  // (accuracy, "Content owned by MPCB", all rights reserved) with no clause on automated reading or reuse. Consent
  // Appraisal Committee (CAC) and Consent Committee (CC) minutes are text PDFs; the newest CAC minutes posted on 30 Nov
  // 2026 are from 23 Jan 2026 and CC from 12 Mar 2025: MPCB posts them months late.
  mpcb_consents: { enabled: true, allowedMappings: ["explicit"], note: "disclaimer only, no automated-access clause; minutes PDFs, posted months late" },
  // KSPCB: robots allows (Drupal defaults); no terms / disclaimer page found (404), copyright line only; its committee
  // proceedings (SLEC / ECM) are scanned images with no text layer, so nothing can be read without OCR.
  // MIDC (midc.maharashtra.gov.in "Disclaimer & Policies"): "Material featured on this website may be reproduced free
  // of charge after taking proper permission by sending mail to us". Off until the operator mails MIDC and gets a yes.
  industrial_allotments: { enabled: false, allowedMappings: [], note: "MIDC copyright policy: reuse only after permission by mail; GIDC / KIADB no robots.txt" },
  // BIS (bis.gov.in/copyright-policy): material "may be reproduced free of cost", accurately, source acknowledged.
  // Allowed, but not built: Quality Control Orders name product categories, not companies, so they make no event.
  bis_qco: { enabled: false, allowedMappings: [], note: "copyright policy allows reuse with credit; not built (QCOs name no company)" },
  // DGTR (dgtr.gov.in/website-policy): same government template as MIDC, reuse "after taking proper permission by
  // sending a mail to us". Off until permission.
  dgtr: { enabled: false, allowedMappings: [], note: "website policy: reuse only after permission by mail" },
  // Rating rationales: ICRA's terms forbid to "scrape, data mine" and "systematically extracting data ... to populate
  // databases"; CRISIL Ratings' terms forbid any "robot/bot, spider, scraper"; CARE's terms-of-use URL is 404, its
  // disclaimer page renders no body text without JS and rationales sit behind an OTP subscription: inconclusive, off.
  rating_rationales: { enabled: false, allowedMappings: [], note: "ICRA and CRISIL terms forbid scraping / bots; CARE inconclusive (no terms page)" },
  // FDA Data Dashboard (datadashboard.fda.gov): US government data; the API needs credentials (Authorization-User +
  // Authorization-Key) requested through an OII Unified Logon account, which only the operator can create. Off until
  // then; robots Crawl-delay 10, /content/ and /oii/firmprofile.htm disallowed.
  fda_data_dashboard: { enabled: false, allowedMappings: [], note: "API needs an FDA-issued key (operator's account); not built" },
  // Free feeds checked Dec 1 2026: FDA warning letters (fda.gov website policies: public domain, "may be republished
  // ... used freely"; robots.txt allows the listing and letter pages, Crawl-Delay 30, kept). CPPP tenders as GeM
  // republishes them (gem.gov.in/cppp: robots.txt allows; GeM's terms page renders in JavaScript and CPPP's copyright
  // page was not found, so only tender facts are kept: title, reference, body, dates, the tender's own link; no
  // documents). Alert emails you subscribed to (Google Alerts, job alerts) are your own mail (gmail.readonly).
  fda_warning_letters: { enabled: true, allowedMappings: ["explicit"], note: "fda.gov public domain; crawl-delay 30 kept; drug letters to sites in working regions" },
  // Karnataka SPCB proceedings (Dec 1 2026): robots.txt allows (Drupal defaults), no terms page (404), the board publishes
  // them for the public; scanned PDFs read by Haiku as page images, one or two a run. Same footing as MPCB's minutes.
  // Checked Dec 1 2026 and not built: NSE (no connection from our clients, API and RSS alike), the PLI portal
  // (pli.gov.in: no connection), PESO (peso.gov.in redirects to a dead http page), NGT orders (only a privacy policy,
  // no terms; judgments sit behind a search form): their signals come from news collectors instead.
  nse: { enabled: false, allowedMappings: [], note: "no connection from automated clients (API, RSS)" },
  pli_portal: { enabled: false, allowedMappings: [], note: "pli.gov.in unreachable" },
  peso: { enabled: false, allowedMappings: [], note: "site redirects to a dead page" },
  ngt_orders: { enabled: false, allowedMappings: [], note: "no terms page; orders behind a search form" },
  kspcb_consents: { enabled: true, allowedMappings: ["explicit"], note: "SLEC proceedings PDFs from the home page; scanned, read by Haiku" },
  // Telangana PCB approval certificates (checked Dec 1 2026): tgpcbmanifest.cgg.gov.in report pages list every CFE / CFO
  // certificate as select options (unit name + address); no captcha or login, no robots.txt (404 on both hosts), the
  // terms page (tgpcb.cgg.gov.in/Home/Terms) covers only copyright of linked sites. Names and addresses as facts, one
  // read of each page a run. Checked the same day and NOT usable: Gujarat (GPCB consents sit in XGN, unreachable; its
  // public-hearing list holds only upcoming hearings, mostly mines), Tamil Nadu (OCMMS reports need a login + captcha),
  // Andhra Pradesh (appcb.ap.gov.in unreachable): those need an RTI. Award notices: CPPP's own site is a JS app / in
  // maintenance, GeM contracts and bid results sit behind a captcha / CSRF token, NHAI is a JS app with no award list,
  // IREPS disallows all; GeM's CPPP state-tender page holds a dozen stale tenders. Awards come from news collectors.
  tgpcb_consents: { enabled: true, allowedMappings: ["explicit"], note: "CFE / CFO certificate lists (select options), names and addresses only" },
  gpcb_consents: { enabled: false, allowedMappings: [], note: "XGN unreachable; public hearings list = a few upcoming mines" },
  tnpcb_consents: { enabled: false, allowedMappings: [], note: "OCMMS reports behind login + captcha" },
  nhai_awards: { enabled: false, allowedMappings: [], note: "JS app, no award list" },
  gem_contracts: { enabled: false, allowedMappings: [], note: "captcha / CSRF token" },
  // FDA import alerts (accessdata.fda.gov/cms_ia, checked Dec 1 2026): public domain, robots.txt allows /cms_ia
  fda_import_alerts: { enabled: true, allowedMappings: ["explicit"], note: "accessdata.fda.gov/cms_ia country + alert pages, 10 s apart" },
  // GDELT DOC API (checked Dec 1 2026): free, but answered 429 even at one request per 5 s; not used
  gdelt: { enabled: false, allowedMappings: [], note: "rate-limited (429) from our clients; GDELT points heavy users to its ngrams dataset" },
  cppp_gem: { enabled: true, allowedMappings: ["explicit"], note: "gem.gov.in/cppp listing pages; tender facts only, no documents" },
  alert_mail: { enabled: true, allowedMappings: ["explicit"], note: "the operator's own alert subscriptions, read from their mailbox" },
  // environmentclearance.nic.in (robots Allow /) is the old clearance portal: its SEAC / EAC minutes stop in 2023-2025,
  // current minutes sit in PARIVESH 2.0 (a JavaScript app). Not built.
  environment_clearance_minutes: { enabled: false, allowedMappings: [], note: "old portal, minutes stale; PARIVESH 2.0 is a JS app" },
  bse: { enabled: false, allowedMappings: [], note: "403 to automated clients" },
  ireps: { enabled: false, allowedMappings: [], note: "robots.txt: Disallow /" },
  sez_india: { enabled: false, allowedMappings: [], note: "unreachable (Nov 30 2026)" },
  fda_web: { enabled: false, allowedMappings: [], note: "fda.gov refuses automated requests (Akamai)" },
  hubspot_community: { enabled: false, allowedMappings: [], note: "terms page needs JS; HubSpot site terms bar robots" },
};

export function isSourceEnabled(sourceId: string): boolean {
  return SOURCE_POLICY[sourceId]?.enabled ?? true;
}

/** Unknown sources get the strictest mapping rule until a policy is written for them. */
export function isMappingAllowed(sourceId: string, method: MappingConfidence): boolean {
  return (SOURCE_POLICY[sourceId]?.allowedMappings ?? ["explicit"]).includes(method);
}
