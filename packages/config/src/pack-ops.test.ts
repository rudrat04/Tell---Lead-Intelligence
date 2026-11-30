import { describe, it, expect } from "vitest";
import { loadFixturePack } from "./fixture.js";
import { OpportunitiesSchema, type Pack } from "./schema.js";
import { mergeOpportunityFiles, PackError } from "./load.js";
import { packDiff, pausedTargets } from "./pack-ops.js";

const roster = (label: string, extra: object = {}) => ({ kind: "company_search", label, segment: "b2b", regions: ["India"], queries: [`${label} India`], ...extra });
const opps = (o: object) => OpportunitiesSchema.parse({ enabled: true, ...o });
const withOpps = (p: Pack, o: object, regions = ["India"]): Pack => ({ ...p, meta: { ...p.meta, regions }, opportunities: opps(o) });

describe("split opportunity files", () => {
  it("rosters.yaml, collectors.yaml and feeds.yaml merge into opportunities", () => {
    const raw: Record<string, unknown> = {
      opportunities: { enabled: true, news_per_day: 9 },
      rosters: { rosters: { cranes: roster("Crane makers") } },
      collectors: { collectors: { sig_cranes: { kind: "signals", label: "Cranes", roster: "cranes", types: ["x"] } } },
      feeds: { feeds: { cppp: { enabled: true } } },
    };
    mergeOpportunityFiles(raw);
    expect(raw).toEqual({ opportunities: { enabled: true, news_per_day: 9, rosters: { cranes: roster("Crane makers") },
      opportunities: { sig_cranes: { kind: "signals", label: "Cranes", roster: "cranes", types: ["x"] } }, feeds: { cppp: { enabled: true } } } });
  });
  it("a pack without split files is untouched", () => {
    const raw = { opportunities: { enabled: true, rosters: { a: 1 } } };
    mergeOpportunityFiles(raw);
    expect(raw).toEqual({ opportunities: { enabled: true, rosters: { a: 1 } } });
  });
  it("an id defined in two files is an error, never a silent overwrite", () => {
    const raw = { opportunities: { rosters: { cranes: roster("A") } }, rosters: { rosters: { cranes: roster("B") } } };
    expect(() => mergeOpportunityFiles(raw)).toThrow(PackError);
    expect(() => mergeOpportunityFiles({ rosters: { cranes: {} } })).toThrow(/rosters.yaml must hold a `rosters:` map/);
  });
});

describe("pack diff and paused targets", () => {
  it("names what changes: rosters, opportunities, feeds, settings, regions", async () => {
    const base = await loadFixturePack();
    const live = withOpps(base, { news_per_day: 10, rosters: { cranes: roster("Crane makers"), fire: roster("Fire") },
      opportunities: { sig_cranes: { kind: "signals", label: "Cranes", roster: "cranes", types: ["x"] } }, feeds: { cppp: { enabled: false } } });
    const next = withOpps(base, { news_per_day: 20, rosters: { cranes: roster("Crane makers", { paused: true }), epc: roster("Builders") },
      opportunities: { sig_cranes: { kind: "signals", label: "Cranes", roster: "epc", types: ["x"] } }, feeds: { cppp: { enabled: true }, fda_letters: { enabled: true, roster: "cranes" } } }, ["India", "Nepal"]);
    expect(packDiff(live, next)).toEqual([
      "working regions: India -> India, Nepal",
      "roster paused: cranes",
      "roster added: epc",
      "roster removed: fire",
      "opportunity retargeted: sig_cranes cranes -> epc",
      "feed on: fda_letters",
      "feed retargeted: fda_letters (none) -> cranes",
      "feed on: cppp",
      "setting: opportunities.news_per_day 10 -> 20",
    ]);
    expect(packDiff(live, live)).toEqual([]);
  });

  it("a feed or a target aimed at a paused roster is named", async () => {
    const p = withOpps(await loadFixturePack(), { rosters: { cranes: roster("Crane makers", { paused: true }), epc: roster("Builders") },
      feeds: { fda_letters: { enabled: true, roster: "cranes" }, plant_consents: { targets: [{ roster: "epc", implies: { what: "factory sheds", supplier: "builders", industry: "b2b" } }, { roster: "cranes", implies: { what: "EOT cranes", supplier: "crane makers", industry: "b2b" } }] } } });
    expect(pausedTargets(p)).toEqual(["feed fda_letters -> paused roster cranes", "feed plant_consents -> paused roster cranes"]);
  });
});
