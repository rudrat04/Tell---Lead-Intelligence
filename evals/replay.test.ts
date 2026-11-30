/**
 * The replay day: one frozen, synthetic day run through the whole opportunity path after collection, on a real
 * Postgres (PGlite, migrated with the production SQL), with every outside call faked. It is the safety net for
 * restructuring the pipeline (PLAN-structure.md Phase 4): a refactor that changes who gets a lead, why, in what order,
 * or what the message says turns this red.
 *
 * Stages run for real: matching (matchOpportunity, cross-routing by need), the fact-check gate (gateLeads: stage,
 * place, peer, bid closed, too big, paused rosters), scoring, hold-back after a delivery, proof of fit (proveFits with
 * a fake site and model, validateFit for real), contacts, sure-email filtering, company reach, signal-side people,
 * precedents and the Telegram text. Fakes record their calls so a step that silently stops running fails the test.
 *
 * Every company, person, place and domain here is fictional (public repo). Expected outcomes are written by hand from
 * the rules in docs/invariants.md; the message text is a snapshot.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { loadFixturePack, OpportunitiesSchema, type Pack } from "@tell/config";
import { startTestDb, type TestDb } from "@tell/db/testing";
import { getDb, accounts, rosterMembers, marketEvents, eventChecks, deliveries, leadTrace, sourceRuns } from "@tell/db";
import { EVENT_CHECK_VERSION, type EventCheck, type LlmClient } from "@tell/extract";
import { matchOpportunity, rankOpportunityLeads, oppDelivers, type OppLead, type CompanyReach } from "@tell/pipeline";
import { bySignal, signalMessage, oppMessage } from "@tell/deliver";
import type { Contact } from "@tell/people";

const NOW = new Date("2026-11-30T03:00:00Z"); // 08:30 IST
const DAY = 86_400_000;
const ago = (d: number) => new Date(NOW.getTime() - d * DAY);

// ---------------------------------------------------------------------------------------------- the pack

async function replayPack(): Promise<Pack> {
  const base = await loadFixturePack();
  const roster = (label: string, segment: string, must: string, extra: object = {}) =>
    ({ kind: "company_search", label, segment, regions: ["India"], queries: [`${label} India`], must, ...extra });
  const signals = (label: string, rosterId: string, keywords: string[]) =>
    ({ kind: "signals", label, roster: rosterId, types: ["replay_event"], buyers: ["Founder / CEO"], keywords, angle: `They can sell into it: ${label}.`, max_age_days: 45 });
  const opportunities = OpportunitiesSchema.parse({
    enabled: true, window_days: 60, max_leads: 10, pool_multiplier: 2, max_per_opportunity: 5, redeliver_after_days: 30, min_stage: "early",
    trades: { enabled: false },
    rosters: {
      cranes: roster("Crane makers (India)", "manufacturing", "(?i)crane|hoist"),
      epc: roster("Factory builders (India)", "construction", "(?i)epc|builder|construction"),
      fire: roster("Fire contractors (India)", "fire_safety", "(?i)fire", { paused: true }),
    },
    opportunities: {
      sig_cranes: signals("Crane buyers", "cranes", ["crane"]),
      sig_epc: signals("Factory projects", "epc", ["factory", "shed"]),
      sig_fire: signals("Fire safety needs", "fire", ["fire"]),
    },
  });
  return { ...base, meta: { ...base.meta, regions: ["India"] }, opportunities } as Pack;
}

// ---------------------------------------------------------------------------------------------- the day's data

/** beneficiaries: [key, name, domain, roster, region, size band, what their site says (null = no fit shown)] */
const COMPANIES = [
  ["granite", "Granite Cranes Pvt Ltd", "granitecranes.example", "cranes", "India", "11-50", "We design and build EOT cranes and gantry cranes for steel plants."],
  ["basalt", "Basalt Hoists Pvt Ltd", "basalthoists.example", "cranes", "India", "11-50", "Basalt Hoists makes electric wire rope hoists and EOT cranes for factories."],
  ["quartz", "Quartz Lifting Pvt Ltd", "quartzlifting.example", "cranes", "India", "11-50", null], // site shows no fit
  ["slate", "Slate Cranes Inc", "slatecranes.example", "cranes", "United States of America", "11-50", "Slate Cranes builds EOT cranes for American mills."],
  ["jasper", "Jasper Cranes Pvt Ltd", "jaspercranes.example", "cranes", "India", "11-50", "Jasper Cranes supplies EOT cranes and spares across India."],
  ["marble", "Marble Builders", "marblebuilders.example", "epc", "India", "2-10", "Marble Builders is a design-build EPC contractor for factory sheds."],
  ["onyx", "Onyx Constructions Pvt Ltd", "onyxconstructions.example", "epc", "India", "51-150", "Onyx Constructions is a design-build EPC contractor for factory sheds and warehouses."],
  ["feldspar", "Feldspar Fire Systems", "feldsparfire.example", "fire", "India", "11-50", "Feldspar designs fire hydrant and sprinkler systems for factories."],
] as const;

const need = (what: string, group: string, industry: string, quote: string, role: "direct" | "via_winner" = "direct") =>
  ({ what, supplier: group === "cranes" ? "crane makers" : group === "epc" ? "design-build EPC contractors" : "fire contractors", industry, quote, group, role });
const check = (o: Partial<EventCheck> & Pick<EventCheck, "happened" | "quote" | "stage" | "needs">): EventCheck =>
  ({ verdict: "ok", entitySells: "", entityIndustry: "other", where: "India", stageQuote: o.quote, reason: "", source: "article", gov: null, ...o });

/** events: [key, opportunity, entity, quote, days ago, check] */
const EVENTS: [string, string, string, string, number, EventCheck][] = [
  ["e1-buying", "sig_cranes", "Topaz Steel Pvt Ltd", "Topaz Steel invites bids for four EOT cranes for its new melt shop in Raigad", 3,
    check({ happened: "Topaz Steel invited bids for four EOT cranes for a new melt shop.", quote: "invites bids for four EOT cranes", stage: "buying", entitySells: "steel billets", entityIndustry: "metals",
      needs: [need("EOT cranes for the new melt shop", "cranes", "manufacturing", "invites bids for four EOT cranes")] })],
  ["e2-committed", "sig_cranes", "Agate Foods Ltd", "Agate Foods begins construction of its Nashik plant", 10,
    check({ happened: "Agate Foods began building a food plant in Nashik.", quote: "begins construction of its Nashik plant", stage: "committed", entitySells: "packaged foods", entityIndustry: "food",
      needs: [need("material handling cranes for the plant", "cranes", "manufacturing", "begins construction of its Nashik plant")] })],
  ["e3-peer", "sig_cranes", "Garnet Crane Works", "Garnet Crane Works expands its Pune crane factory", 5,
    check({ happened: "Garnet Crane Works is expanding its crane factory.", quote: "expands its Pune crane factory", stage: "committed", entitySells: "EOT cranes and hoists", entityIndustry: "manufacturing",
      needs: [need("cranes for the new bay", "cranes", "manufacturing", "expands its Pune crane factory")] })],
  ["e4-awarded", "sig_epc", "Northwind State Industrial Corporation", "Northwind State Industrial Corporation awards factory complex to Beryl Infra", 6,
    check({ happened: "The corporation awarded a factory complex to Beryl Infra.", quote: "awards factory complex to Beryl Infra", stage: "committed", entitySells: "industrial land", entityIndustry: "government",
      gov: { phase: "awarded", kind: "factory complex construction", body: "Northwind State Industrial Corporation", tender: null, officer: null, winner: { name: "Beryl Infra Ltd", quote: "awards factory complex to Beryl Infra" } },
      needs: [need("design-build of the factory complex", "epc", "construction", "awards factory complex"), need("EOT cranes for the factory complex", "cranes", "manufacturing", "awards factory complex", "via_winner")] })],
  ["e5-open-tender", "sig_epc", "Contoso Industrial Development Board", "Contoso Industrial Development Board invites bids for factory sheds worth ₹900 crore", 2,
    check({ happened: "The board invited bids to design and build factory sheds worth ₹900 crore.", quote: "invites bids for factory sheds worth ₹900 crore", stage: "buying", entitySells: "industrial parks", entityIndustry: "government",
      gov: { phase: "open", kind: "factory shed design-build", body: "Contoso Industrial Development Board",
        tender: { scope: "design and build of factory sheds", quantity: "₹900 crore", bidDue: "20 December 2026", preBid: "", emd: "", tenderId: "CIDB/2026/41", eligibility: [], bidDueDay: "2026-12-20" }, officer: null, winner: null },
      needs: [need("design-build of factory sheds", "epc", "construction", "invites bids for factory sheds")] })],
  ["e6-fire", "sig_fire", "Topaz Steel Pvt Ltd", "Topaz Steel plans fire safety upgrade at Raigad", 4,
    check({ happened: "Topaz Steel plans a fire safety upgrade.", quote: "plans fire safety upgrade", stage: "committed", entitySells: "steel billets", entityIndustry: "metals",
      needs: [need("fire hydrant system", "fire", "fire_safety", "plans fire safety upgrade")] })],
  ["e7-unclear", "sig_cranes", "Opal Textiles Ltd", "Opal Textiles in news", 1,
    { verdict: "unclear", happened: "", quote: null, entitySells: "", entityIndustry: "other", where: null, stage: null, stageQuote: null, needs: [], reason: "headline only", source: "headline", gov: null }],
];
const url = (key: string) => `https://news.example/replay/${key}`;

// ---------------------------------------------------------------------------------------------- fakes (recording)

const calls = { fitReads: [] as string[], fitLlm: [] as string[], contacts: [] as string[][], emails: 0, upgrade: [] as string[][], waterfall: 0, people: 0, reach: [] as string[][], peopleSearch: [] as string[] };
const domainOf = (id: string) => ids.get(id) ?? id;
const ids = new Map<string, string>(); // account id -> domain

const fitLlm: LlmClient & { spent: number } = {
  spent: 0,
  async complete({ user }) {
    const company = user.match(/^Company: (.*)$/m)?.[1] ?? "";
    calls.fitLlm.push(company);
    const page = user.match(/\[P1\] \S+\n(.*)/)?.[1] ?? "";
    // like the model: yes only when their own page shows the trade (a generic page is no proof)
    const shows = /crane|hoist|shed|EPC|sprinkler/i.test(page);
    return JSON.stringify(shows ? { need: "what the event needs", verdict: "yes", proof: page, page: 1, reason: "their site says so" } : { need: "", verdict: "no", proof: "", page: 0, reason: "nothing on the site" });
  },
};
const sitePage = new Map<string, string | null>(COMPANIES.map((c) => [c[2], c[6]]));

const person = (name: string, role: string, email: string | null, status: "verified" | "guessed" = "verified") =>
  ({ name, role, source: "replay", linkedin: `https://www.linkedin.com/in/${name.toLowerCase().replace(/\s+/g, "-")}`, email: email ? { address: email, status, note: "replay" } : null });

// ---------------------------------------------------------------------------------------------- run

let t: TestDb;
let pack: Pack;
let leads: OppLead[];
let stats: Awaited<ReturnType<typeof rankOpportunityLeads>>["stats"];
let qa: Awaited<ReturnType<typeof rankOpportunityLeads>>["qa"];
const matched: Record<string, number> = {};
const SECRETS = ["DATABASE_URL", "ANTHROPIC_API_KEY", "SERPER_API_KEY", "TAVILY_API_KEY", "EXA_API_KEY", "EXA_API_KEY_2", "FIRECRAWL_API_KEY", "HUNTER_API_KEY", "PROSPEO_API_KEY", "APOLLO_API_KEY",
  "QEV_API_KEY", "INBOXTRUE_API_KEY", "BRANDFETCH_SEARCH_API", "BRANDFETCH_BRAND_API", "DIFFBOT_TOKEN", "GOOGLE_MAPS_API_KEY", "JSEARCH_API_KEY", "RAPIDAPI_KEY", "TELEGRAM_BOT_TOKEN"];

beforeAll(async () => {
  for (const k of SECRETS) vi.stubEnv(k, "");
  // any real network call fails loudly (a missed fake, or a getDb that isn't the test database)
  vi.stubGlobal("fetch", (u: unknown) => { throw new Error(`unmocked network call: ${String(u)}`); });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  t = await startTestDb();
  pack = await replayPack();
  const db = getDb();

  for (const [key, name, domain, rosterId, region, size] of COMPANIES) {
    const [a] = await db.insert(accounts).values({ domain, name, region, sizeBand: size, segment: rosterId === "cranes" ? "manufacturing" : rosterId === "epc" ? "construction" : "fire_safety",
      description: sitePage.get(domain) ?? `${name}, a supplier.` }).returning({ id: accounts.id });
    ids.set(a!.id, domain);
    await db.insert(rosterMembers).values({ roster: rosterId, key, name, accountId: a!.id, status: "resolved", facts: { region, description: sitePage.get(domain) ?? "" } });
  }
  for (const [key, opp, entity, quote, days, ck] of EVENTS) {
    await db.insert(marketEvents).values({ opportunity: opp, key, entityName: entity, entityKey: entity.toLowerCase(), quote, url: url(key), eventDate: ago(days), firstSeenAt: ago(days), lastSeenAt: NOW,
      facts: { region: "India", strength: 3 } });
    await db.insert(eventChecks).values({ url: url(key), verdict: ck.verdict, stage: ck.stage, where: ck.where, entityIndustry: ck.entityIndustry, entitySells: ck.entitySells, happened: ck.happened,
      quote: ck.quote, stageQuote: ck.stageQuote, needs: ck.needs, source: ck.source, reason: ck.reason, gov: ck.gov ?? null, version: EVENT_CHECK_VERSION, checkedAt: ago(1) });
  }
  // Jasper got these same events five days ago: held back (nothing new on its lead)
  const jasper = [...ids].find(([, d]) => d === "jaspercranes.example")![0];
  await db.insert(deliveries).values({ accountId: jasper, kind: "opportunity", configVersion: "replay", deliveredAt: ago(5),
    context: { kind: "opportunity", topEvents: EVENTS.map(([k]) => url(k)) } });

  for (const [oid, op] of Object.entries(pack.opportunities.opportunities)) if (oppDelivers(op, pack)) matched[oid] = await matchOpportunity(oid, op, pack, { now: NOW });

  const r = await rankOpportunityLeads(pack, {
    now: NOW, write: true,
    events: { llm: null, read: async (u) => { throw new Error(`replay: no article reads (${u})`); }, readPdf: null, notice: null, second: null },
    fit: { llm: fitLlm, read: async (domain) => { calls.fitReads.push(domain); const p = sitePage.get(domain); return { pages: p ? [{ url: `https://${domain}/`, text: p }] : [{ url: `https://${domain}/`, text: "Welcome to our website." }], usedFirecrawl: false }; } },
    contacts: async (accountIds) => {
      calls.contacts.push(accountIds.map(domainOf).sort());
      const m = new Map<string, Contact | null>();
      for (const id of accountIds) {
        const d = domainOf(id);
        m.set(id, d === "granitecranes.example" ? { person: person("Asha Verma", "Founder / CEO", "asha@granitecranes.example"), persona: "Founder / CEO", note: "founder", others: [{ persona: "Head of Sales", person: person("Ravi Iyer", "Head of Sales", "ravi@granitecranes.example", "guessed") }] }
          : d === "onyxconstructions.example" ? { person: person("Meera Nair", "Director", null), persona: "Founder / CEO", note: "director" } : null);
      }
      return m;
    },
    emails: async () => { calls.emails++; return undefined as never; },
    upgrade: async (_c, leadIds) => { calls.upgrade.push(leadIds.map(domainOf).sort()); return { verified: 0, found: 0, invalid: 0 }; },
    waterfall: async () => { calls.waterfall++; return undefined as never; },
    people: async () => { calls.people++; return undefined as never; },
    reach: async (accountIds) => { calls.reach.push(accountIds.map(domainOf).sort()); return new Map<string, CompanyReach>(accountIds.map((id) => [id, { email: `sales@${domainOf(id)}`, emailUrl: `https://${domainOf(id)}/contact`, phone: "+91 22 5550 0100", phoneSource: "site" }])); },
    signalContacts: { llm: null, search: { async search(q) { calls.peopleSearch.push(q); return []; } } },
    precedents: { news: null, llm: null, article: null, persist: null },
    explain: null,
  });
  leads = r.leads; stats = r.stats; qa = r.qa;
}, 120_000);

afterAll(async () => { await t?.close(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const lead = (domain: string) => leads.find((l) => l.account.domain === domain);

// ---------------------------------------------------------------------------------------------- what must be true

describe("replay day: who gets a lead", () => {
  it("the paused roster is never matched; the other two are", () => {
    expect(Object.keys(matched).sort()).toEqual(["sig_cranes", "sig_epc"]);
    expect(matched.sig_cranes).toBeGreaterThan(0);
    expect(matched.sig_epc).toBeGreaterThan(0);
  });

  it("exactly the expected companies get a lead, strongest first", () => {
    // an open tender with a proven fit and a named decision maker scores highest (docs/invariants.md, fact-check)
    expect(leads.map((l) => l.account.domain)).toEqual(["onyxconstructions.example", "granitecranes.example", "basalthoists.example"]);
  });

  it("each company that gets nothing is out for its own reason", () => {
    const got = new Set(leads.map((l) => l.account.domain));
    expect(got.has("quartzlifting.example")).toBe(false); // its site shows no fit
    expect(got.has("slatecranes.example")).toBe(false); // outside the event's region: never matched
    expect(got.has("marblebuilders.example")).toBe(false); // a ₹900 crore tender is too big for a 2-10 person firm
    expect(got.has("feldsparfire.example")).toBe(false); // its roster is paused
    expect(got.has("jaspercranes.example")).toBe(false); // delivered 5 days ago, nothing new
  });

  it("the gate drops events for the right reasons", () => {
    expect(stats.held).toBe(1);
    expect(stats.eventDropped).toMatchObject({ peer: expect.any(Number), unclear: expect.any(Number), "bid-closed": expect.any(Number), "too-big": 1 });
    expect(stats.unproven).toBe(1);
    expect(stats.proven).toBe(3);
  });
});

describe("replay day: what each lead says", () => {
  it("a crane maker's lead leads with the open request, never shows the peer event, and sells to the winner of the awarded tender", () => {
    const l = lead("granitecranes.example")!;
    expect(l.events[0]!.url).toBe(url("e1-buying"));
    expect(l.events[0]!.stage).toBe("buying");
    const urls = l.events.map((e) => e.url);
    expect(urls).not.toContain(url("e3-peer"));
    expect(urls).not.toContain(url("e7-unclear"));
    const awarded = l.events.find((e) => e.url === url("e4-awarded"));
    expect(awarded?.need?.role).toBe("via_winner");
    expect(l.proof?.quote).toBe("We design and build EOT cranes and gantry cranes for steel plants.");
  });

  it("a buying event scores above a committed one, and a named buyer adds to the score", () => {
    const g = lead("granitecranes.example")!, b = lead("basalthoists.example")!;
    expect(g.score.score).toBeGreaterThan(b.score.score);
    const stages = g.events.map((e) => e.stage);
    expect(stages.indexOf("buying")).toBeLessThan(stages.indexOf("committed"));
  });

  it("the builder bids on the open tender, not on the awarded one", () => {
    const l = lead("onyxconstructions.example")!;
    expect(l.events.map((e) => e.url)).toEqual([url("e5-open-tender")]);
    expect(l.events[0]!.need?.role).toBe("direct");
    expect(l.events[0]!.gov?.tender?.tenderId).toBe("CIDB/2026/41");
  });

  it("only sure emails survive; a company with no sure email gets its own inbox and phone", () => {
    const g = lead("granitecranes.example")!;
    expect(g.contact?.person.email?.address).toBe("asha@granitecranes.example");
    expect(g.contact?.others?.[0]?.person.email ?? null).toBeNull(); // a guessed address is stripped
    expect(g.companyReach ?? null).toBeNull();
    expect(lead("basalthoists.example")!.companyReach?.email).toBe("sales@basalthoists.example");
    expect(lead("onyxconstructions.example")!.companyReach?.email).toBe("sales@onyxconstructions.example");
  });

  it("all three leads pass the check before sending, with nothing held or warned", () => {
    expect(qa).toEqual({ ready: 3, held: [], warnings: {} });
  });

  it("every outside step ran, and only for the companies it should", () => {
    expect(calls.fitReads.sort()).toEqual(["basalthoists.example", "granitecranes.example", "onyxconstructions.example", "quartzlifting.example"]);
    expect(calls.contacts).toEqual([["basalthoists.example", "granitecranes.example", "onyxconstructions.example"]]);
    expect(calls.emails).toBe(1);
    expect(calls.waterfall).toBe(1);
    expect(calls.people).toBe(1);
    expect(calls.upgrade).toEqual([["basalthoists.example", "granitecranes.example", "onyxconstructions.example"]]);
    expect(calls.reach).toEqual([["basalthoists.example", "onyxconstructions.example"]]);
  });
});

describe("replay day: the lead trace", () => {
  it("every company that was considered says where it stopped and why (lead_trace)", async () => {
    const rows = await getDb().select().from(leadTrace);
    expect(new Set(rows.map((r) => r.day))).toEqual(new Set(["2026-11-30"]));
    const byCompany: Record<string, string[]> = {};
    for (const r of rows) if (!r.eventUrl || r.stage === "lead") (byCompany[domainOf(r.accountId)] ??= []).push(`${r.stage}: ${r.reason}`);
    for (const k of Object.keys(byCompany)) byCompany[k]!.sort();
    expect(byCompany).toEqual({
      "granitecranes.example": ["lead: sent"],
      "onyxconstructions.example": ["lead: sent"],
      "basalthoists.example": ["lead: sent"],
      "quartzlifting.example": ["proof: their site doesn't show the fit"],
      "jaspercranes.example": ["held: sent 2026-11-25, nothing new since"],
      "marblebuilders.example": ["gate: no event passed the gate"],
      // never matched, so never traced: out of region (slate), paused roster (feldspar)
    });
  });

  it("the gate's per-event drops name the event and the rule", async () => {
    const rows = await getDb().select().from(leadTrace);
    const gate = (domain: string) => rows.filter((r) => r.eventUrl && r.stage === "gate" && domainOf(r.accountId) === domain).map((r) => `${r.eventUrl!.split("/").pop()} ${r.reason}`).sort();
    expect(gate("marblebuilders.example")).toEqual(["e4-awarded bid-closed", "e5-open-tender too-big"]);
    expect(gate("onyxconstructions.example")).toEqual(["e4-awarded bid-closed"]);
    expect(gate("granitecranes.example")).toEqual(["e3-peer peer", "e7-unclear unclear"]);
  });
});

describe("replay day: source runs", () => {
  it("every provider step of the ranking recorded a run, all ok (source_runs)", async () => {
    const rows = await getDb().select().from(sourceRuns);
    expect(rows.map((r) => `${r.source} ${r.status}`).sort()).toEqual([
      "company_reach ok", "email_waterfall:attach ok", "email_waterfall:hunter_domain ok", "email_waterfall:upgrade ok",
      "people_search:customers ok", "people_search:serper_linkedin ok", "people_search:signal_side ok", "precedents ok",
    ]);
    expect(rows.find((r) => r.source === "company_reach")!.items).toBe(2);
  });
});

describe("replay day: the messages", () => {
  it("the Telegram text matches the snapshot", () => {
    const strip = (s: string) => s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>");
    const groups = bySignal(leads);
    const text = groups.map((g) => [signalMessage(g, NOW).text, ...g.map((l) => oppMessage(l, null, NOW, true, true).text)].join("\n\n---\n\n")).join("\n\n=====\n\n");
    expect(strip(text)).toMatchSnapshot();
  });
});
