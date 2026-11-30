import { describe, it, expect } from "vitest";
import type { Pack } from "@tell/config";
import { rosterForText, pocQueries, anonymisedOpener, pickLeads, renderPoc, type PocLead } from "./poc.js";

const pack = { opportunities: {
  rosters: {
    cranes: { kind: "company_search", label: "EOT cranes", segment: "material_handling", regions: ["India"], queries: ["q"], places: [], must: "(?i)\\beot\\b|crane|hoist|gantry" },
    etp: { kind: "company_search", label: "ETP builders", segment: "water_treatment", regions: ["India"], queries: ["q"], places: [], must: "(?i)effluent|\\betp\\b|sewage" },
    orphan: { kind: "company_search", label: "No opportunity", segment: "x", regions: ["India"], queries: ["q"], places: [], must: "(?i)crane|hoist|gantry|eot|winch" },
  },
  opportunities: { o1: { kind: "news", roster: "cranes" }, o2: { kind: "news", roster: "etp" } },
} } as unknown as Pack;

const lead = (o: Partial<PocLead>): PocLead => ({ entity: "Contoso Steel", quote: "Contoso Steel sets up plant in Chakan", url: "https://n.example/1", date: new Date("2026-11-20T00:00:00Z"), stage: "committed",
  stageQuote: "has begun construction", happened: "Contoso Steel began building a melt shop in Chakan", entitySells: "steel", where: "India",
  need: { what: "EOT cranes for the Contoso melt shop", supplier: "crane maker", industry: "material_handling", quote: "the plant will have overhead cranes" }, source: "stored", people: [], ...o });

describe("pnpm poc", () => {
  it("picks the roster whose words the prospect's own site uses most, among rosters with an opportunity", () => {
    expect(rosterForText(pack, "We design EOT cranes, gantry cranes and wire rope hoists.")).toBe("cranes");
    expect(rosterForText(pack, "Effluent treatment plants and sewage treatment")).toBe("etp");
    expect(rosterForText(pack, "We sell office chairs")).toBeNull();
  });
  it("narrow searches name the place and the trade", () => {
    expect(pocQueries("Chakan", ["eot crane"], 4)).toEqual(["new plant Chakan", "land allotted plant Chakan", "factory expansion Chakan crore", "eot crane tender Chakan"]);
  });
  it("the first email's signal drops the check's notes in brackets", () => {
    expect(anonymisedOpener(lead({ entitySells: "Steel products (the text does not say what it sells)" }))).toMatch(/^found a steel products company in India/);
  });
  it("a job post ranks a stage lower than a plant in the news", () => {
    const got = pickLeads([lead({ entity: "Fabrikam Foods", stage: "buying", quote: "Fabrikam Foods is hiring a Plant Head" }), lead({ entity: "Northwind Pharma", stage: "buying", quote: "Northwind Pharma invites bids for a new block" })], null, 2);
    expect(got.map((l) => l.entity)).toEqual(["Northwind Pharma", "Fabrikam Foods"]);
  });
  it("the first email's signal names nobody", () => {
    const o = anonymisedOpener(lead({}));
    expect(o).toBe("found a steel company in India that has its approvals and is building. they'll need EOT cranes for the melt shop. want to see who it is?");
    expect(o).not.toMatch(/contoso/i);
  });
  it("one lead per buyer: a request beats a plan, then the place named, then the newest", () => {
    const got = pickLeads([
      lead({ entity: "Fabrikam Foods", stage: "early", quote: "Fabrikam Foods plans plant in Sanand", happened: "" }),
      lead({}),
      lead({ entity: "Contoso Steel Ltd", stage: "early" }),
      lead({ entity: "Northwind Pharma", stage: "buying", quote: "Northwind Pharma invites bids", happened: "" }),
    ], "Chakan", 3);
    expect(got.map((l) => l.entity)).toEqual(["Northwind Pharma", "Contoso Steel", "Contoso Steel Ltd"]);
  });
  it("the page shows the opener, each lead's source and who to call", () => {
    const page = renderPoc({ domain: "litware.example", prospect: "Litware Cranes", description: null, rosterId: "cranes", roster: "EOT cranes", opportunity: "o1", angle: "They hear late.", follow: "",
      place: "Chakan", leads: [lead({ people: [{ name: "Ada Example", role: "Head of Projects", linkedin: null, email: { address: "ada@contoso.example", status: "verified", note: "qev" } }] })],
      opener: "found a steel company...", counts: { stored: 1, searched: 4, checked: 6, passed: 2 } });
    expect(page).toMatch(/## First email: one signal, no names\n\n> found a steel company\.\.\./);
    expect(page).toMatch(/- Source: https:\/\/n\.example\/1/);
    expect(page).toMatch(/  - Ada Example, Head of Projects · ada@contoso\.example \(verified\)/);
  });
});
