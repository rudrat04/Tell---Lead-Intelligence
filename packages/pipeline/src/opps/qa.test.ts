import { describe, it, expect } from "vitest";
import { loadFixturePack, OpportunitiesSchema, type Pack } from "@tell/config";
import { leadReady, checkLeads, readyLine } from "./qa.js";
import type { OppLead } from "./shared.js";

const pack = async (): Promise<Pack> => {
  const p = await loadFixturePack();
  return { ...p, opportunities: OpportunitiesSchema.parse({ enabled: true,
    rosters: { cranes: { kind: "company_search", label: "Crane makers", segment: "b2b", regions: ["India"], queries: ["crane makers India"] } },
    opportunities: {
      sig_cranes: { kind: "signals", label: "Crane buyers", roster: "cranes", types: ["x"], angle: "They can sell into it." },
      unverified: { kind: "signals", label: "Unverified", roster: "cranes", types: ["x"], verify: false },
    } }) };
};
const good = (o: Partial<OppLead> = {}): OppLead => ({
  account: { id: "a1", domain: "granite.example", name: "Granite Cranes", description: null, region: "India", sizeBand: "11-50", segment: "b2b" },
  opportunity: { id: "sig_cranes", kind: "signals", label: "Crane buyers", angle: "They can sell into it.", follow: "", buyers: [] },
  score: { score: 94, parts: { opportunity: 45, fit: 25, timing: 13, buyer: 11 }, line: "" },
  events: [{ id: "e1", quote: "invites bids for EOT cranes", url: "https://news.example/e1", amount: 0, endDate: new Date(), agency: "", naics: "", setAside: null, entityName: "Topaz Steel", fit: 1, reasons: [], firstSeenAt: new Date(),
    stage: "buying", need: { what: "EOT cranes", supplier: "crane makers", industry: "b2b", quote: "invites bids" } }],
  evidence: [], facts: {} as OppLead["facts"],
  contact: { person: { name: "Asha Verma", role: "Founder", source: "t", email: { address: "asha@granite.example", status: "verified", note: "" } }, persona: "Founder", note: "" },
  proof: { need: "EOT cranes", quote: "We build EOT cranes for steel plants.", url: "https://granite.example/" },
  ...o,
});

describe("the lead check before sending", () => {
  it("a complete lead passes with nothing to say", async () => {
    expect(leadReady(good(), await pack())).toEqual({ hold: [], warn: [] });
  });
  it("holds a lead that breaks an invariant another stage keeps", async () => {
    const p = await pack();
    expect(leadReady(good({ proof: null }), p).hold).toEqual(["fit not proven from their site"]);
    expect(leadReady(good({ events: [{ ...good().events[0]!, need: undefined }] }), p).hold).toEqual(["not fact-checked (no need or stage on its top event)"]);
    expect(leadReady(good({ events: [] }), p).hold).toEqual(["no events"]);
    expect(leadReady(good({ score: { score: 90, parts: { opportunity: 45, fit: 25, timing: 13, buyer: 11 }, line: "" } }), p).hold).toEqual(["score parts don't add up to the score"]);
    expect(leadReady(good({ score: { score: 60, parts: { opportunity: 50, fit: 0, timing: 0, buyer: 10 }, line: "" } }), p).hold).toEqual(["score part out of range (opportunity)"]);
    const guessed = good({ contact: { ...good().contact!, others: [{ persona: "Sales", person: { name: "Ravi Iyer", role: "Sales", source: "t", email: { address: "ravi@granite.example", status: "guessed", note: "" } } }] } });
    expect(leadReady(guessed, p).hold).toEqual(["an unsure email is still attached"]);
  });
  it("an opportunity that doesn't verify needs no proof; warnings never hold a lead", async () => {
    const p = await pack();
    expect(leadReady(good({ opportunity: { ...good().opportunity, id: "unverified", angle: "" }, proof: null, contact: null }), p)).toEqual({ hold: [], warn: ["nobody to reach yet", "no play line"] });
    expect(leadReady(good({ contact: null, companyReach: { email: "sales@granite.example", emailUrl: null, phone: null, phoneSource: null } }), p).warn).toEqual([]);
  });
  it("splits ready from held and writes one summary line", async () => {
    const p = await pack();
    const r = checkLeads([good(), good({ account: { ...good().account, id: "a2" }, proof: null }), good({ account: { ...good().account, id: "a3" }, proof: null, contact: null })], p);
    expect(r.ready.map((l) => l.account.id)).toEqual(["a1"]);
    expect(readyLine(r.ready.length, r.held, r.warnings)).toBe("1 ready · 2 held (2 fit not proven from their site) · 1 nobody to reach yet");
  });
});
