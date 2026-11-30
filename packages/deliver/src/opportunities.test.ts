import { describe, it, expect } from "vitest";
import { loadFixturePack } from "@tell/config";
import type { OppLead } from "@tell/pipeline";
import { oppMessage, oppSheetRow, oppBrief, draftText, oppContext, bySignal, signalMessage, otherSignalsTg, earlierLine, tenderLines, roleLine, precedentText, awardMessage, winnersText } from "./opportunities.js";
import type { GovFacts } from "@tell/extract";

const NOW = new Date("2026-11-21T00:00:00Z");
const lead: OppLead = {
  account: { id: "a1", domain: "northwind.example", name: "Northwind Systems", description: "IT modernization for civilian agencies", region: "United States of America", sizeBand: "11-50", segment: "govcon" },
  opportunity: { id: "federal_recompete", kind: "usaspending_expiring", follow: "", label: "Federal recompete", angle: "Capture starts months before the RFP.", buyers: ["Founder / CEO"] },
  score: { score: 71, parts: { opportunity: 30, fit: 23, timing: 12, buyer: 6 }, line: "Score 71 = opportunity 30 · fit 23 · timing 12 · buyer 6" },
  events: [{ id: "e1", quote: "Contoso Federal LLC's $8.0M Department of Veterans Affairs contract for \"it support\" (NAICS 541512) ends 2027-06-30", url: "https://www.usaspending.gov/award/X", amount: 8e6,
    endDate: new Date("2027-06-30T00:00:00Z"), agency: "Department of Veterans Affairs", naics: "541512", setAside: null, entityName: "Contoso Federal LLC", fit: 0.9, reasons: ["won 3 contracts in NAICS 541512"], firstSeenAt: NOW }],
  evidence: [{ quote: "Won $4.0M from Department of Veterans Affairs in 2025", url: "https://www.usaspending.gov/award/Y" }],
  facts: { naics: { "541512": 3 }, agencies: {}, subAgencies: {}, setAsides: [], awards: 3, total: 9e6, largest: 4e6, lastAwardAt: null, ueis: [], states: [], evidence: [] },
  contact: { person: { name: "Asha Rao", role: "VP Business Development", source: "exa", linkedin: "https://linkedin.example/in/asha" }, persona: "Founder / CEO", note: "" },
};

describe("opportunity lead out", () => {
  it("other signals are named (headline, outlet, date), not '#2 #3'", () => {
    const two = { ...lead, opportunity: { ...lead.opportunity, kind: "news" as const }, events: [lead.events[0]!, { ...lead.events[0]!, quote: "Fabrikam invites bids for rooftop solar (Example News)", url: "https://news.example/b" }] };
    const lines = otherSignalsTg(two, NOW).join("\n");
    expect(lines).toContain("Other signals this company fits</b> (1)");
    expect(lines).toContain('<a href="https://news.example/b">Fabrikam invites bids for rooftop solar</a>');
    expect(lines).toContain("Example News");
    expect(lines).not.toMatch(/#2/);
    expect(otherSignalsTg(lead, NOW)).toEqual([]);
  });
  it("a signal sent on an earlier day says so, with whom", () => {
    const t = earlierLine({ at: new Date("2026-11-19T03:00:00Z"), names: ["Contoso Solar"] }, NOW, ["Contoso Solar", "Fabrikam Energy"]);
    expect(t).toContain("first sent 19 Nov (2 days ago) with Contoso Solar");
    expect(t).toContain("New for it (found or proven since): Fabrikam Energy.");
    expect(earlierLine({ at: new Date("2026-11-19T03:00:00Z"), names: ["Contoso Solar"] }, NOW, ["Contoso Solar"])).not.toContain("New for it");
  });
  it("a lead with nobody named shows the company's inbox and phone", () => {
    const m = oppMessage({ ...lead, contact: null, companyReach: { email: "sales@northwind.example", emailUrl: null, phone: "+91 98200 12345", phoneSource: "maps" } }, null, NOW).text;
    expect(m).toContain("No named person yet");
    expect(m).toContain("<code>sales@northwind.example</code>");
    expect(m).toContain("(Google Maps)");
    expect(oppSheetRow({ ...lead, contact: null, companyReach: { email: "sales@northwind.example", emailUrl: null, phone: null, phoneSource: null } }, "2026-11-21", NOW, {})["Company contact"]).toBe("sales@northwind.example");
  });
  it("Telegram: the signal, the company and why, the play, the next step, the people, and the buttons (no Brief button)", () => {
    const m = oppMessage(lead, "11111111-2222-4333-8444-555555555555", NOW);
    expect(m.text).toContain("Federal recompete");
    expect(m.text.indexOf("SIGNAL")).toBeLessThan(m.text.indexOf("Why them"));
    expect(m.text.indexOf("Why them")).toBeLessThan(m.text.indexOf("The play"));
    expect(m.text.indexOf("The play")).toBeLessThan(m.text.indexOf("Next step"));
    expect(m.text).toContain("People to reach at Northwind Systems");
    expect(m.text).toContain("Asha Rao</a> · VP Business Development");
    expect(m.text).toContain("won 3 contracts in NAICS 541512");
    expect(m.text).not.toContain("Subject:");
    const data = m.buttons!.flat().map((b) => b.data);
    expect(data).toEqual(expect.arrayContaining(["cd:11111111-2222-4333-8444-555555555555", "e:11111111-2222-4333-8444-555555555555"]));
    expect(data).not.toContain("br:11111111-2222-4333-8444-555555555555");
    expect(oppMessage(lead, null, NOW, true).buttons).toBeUndefined();
  });
  it("a fact-checked news lead shows what happened, the stage with its quote and what they will need", () => {
    const news: OppLead = { ...lead, opportunity: { ...lead.opportunity, id: "in_pharma_plant", kind: "news", label: "Pharma plant build-out" },
      events: [{ ...lead.events[0]!, quote: "Contoso Lifesciences starts building oral solid plant (Example News)", url: "https://news.example/a", stage: "committed",
        happened: "Contoso Lifesciences has started construction of a new oral solid dosage plant in Gujarat.", stageQuote: "has started construction of its new oral solid dosage plant",
        need: { what: "tablet compression and granulation machines", supplier: "pharma process equipment maker", industry: "manufacturing", quote: "will make 2 billion tablets a year" },
        reasons: ["based in India", "they will need tablet compression and granulation machines", "stage: committed (\"has started construction\")"] }] };
    const m = oppMessage(news, "11111111-2222-4333-8444-555555555555", NOW).text;
    expect(m).toContain("What happened</b>\nContoso Lifesciences has started construction");
    expect(m).toContain("“has started construction of its new oral solid dosage plant”");
    expect(m).toContain("committed (funded / building / ordering)");
    expect(m).toContain("What it makes them buy</b>\n• tablet compression and granulation machines");
    expect(m).toContain("Example News");
    expect(m).not.toMatch(/Why them<\/b>\n[^\n]*stage:/); // the stage shows once, under the signal
    expect(oppBrief(news, NOW)).toContain("They will need: tablet compression and granulation machines (from: \"will make 2 billion tablets a year\")");
  });
  it("one signal, several businesses: grouped under one signal message, each business sent without repeating it", () => {
    const ev = { ...lead.events[0]!, quote: "Fabrikam Beverages lays foundation of a soft drink plant (Example News)", url: "https://news.example/plant", stage: "committed" as const,
      happened: "Fabrikam Beverages laid the foundation stone of a soft drink plant in Nashik.", stageQuote: "laid the foundation stone" };
    const mk = (id: string, name: string, score: number, what: string): typeof lead => ({ ...lead, account: { ...lead.account, id, name, domain: `${id}.example` },
      opportunity: { ...lead.opportunity, id: `trade:${id}`, kind: "signals", label: what }, score: { ...lead.score, score },
      events: [{ ...ev, need: { what, supplier: what, industry: "manufacturing", quote: "laid the foundation stone" } }] });
    const other = { ...mk("c", "Woodgrove Staffing", 70, "plant workers"), events: [{ ...ev, url: "https://news.example/other" }] };
    const groups = bySignal([mk("a", "Northwind Builders", 60, "factory construction"), other, mk("b", "Contoso Filling", 65, "bottling lines")]);
    expect(groups.map((g) => g.map((l) => l.account.name))).toEqual([["Woodgrove Staffing"], ["Contoso Filling", "Northwind Builders"]]);
    const head = signalMessage(groups[1]!, NOW).text;
    expect(head).toContain("2 businesses can act on it</b>");
    expect(head).toContain("1. Contoso Filling");
    expect(head).toContain("2. Northwind Builders");
    expect(head).toContain("• bottling lines");
    expect(oppMessage(groups[1]![0]!, null, NOW, true, true).text).not.toContain("THE SIGNAL");
  });
  it("Sheet: the Email draft cell holds the Create draft link; the brief says a recompete is not a confirmed RFP", () => {
    const r = oppSheetRow(lead, "2026-11-21", NOW, { draft: "https://w.example/cd?d=x&s=y", enrich: "https://w.example/e?d=x&s=z" });
    expect(r["Email draft"]).toBe("https://w.example/cd?d=x&s=y");
    expect(r.Opportunity).toBe("Federal recompete");
    expect(r.Signal).toMatch(/^Contoso Federal LLC's \$8\.0M/);
    expect(r["Signal date"]).toBe("ends 2027-06-30 (in 221 days)");
    expect(r.About).toBe("Contoso Federal LLC");
    expect(r["Why they benefit"]).toBe("won 3 contracts in NAICS 541512");
    expect(r.Timing).toBe("ends 2027-06-30 (221 days)");
    const brief = oppBrief(lead, NOW);
    expect(brief).toMatch(/not a confirmed RFP/);
    // pitch order: signal, who benefits and how, the play, the opportunity, who to reach
    const order = ["1. THE SIGNAL", "2. WHO CAN BENEFIT", "3. THE PLAY", "4. THE OPPORTUNITY", "5. WHO TO REACH"].map((h) => brief.indexOf(h));
    expect(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1]!))).toBe(true);
  });
  it("the draft gets the code-written greeting and signature", async () => {
    const pack = await loadFixturePack();
    const t = draftText(oppContext(lead, NOW), { subject: "va contract", body: "Body?" }, pack);
    expect(t.split("\n")[0]).toBe("Subject: va contract");
    expect(t).toContain("Asha");
  });
});

describe("only verified emails, and who deals with it on the signal's side", () => {
  const news: OppLead = { ...lead, opportunity: { ...lead.opportunity, id: "in_solar", kind: "news", label: "Rooftop solar tender" },
    events: [{ ...lead.events[0]!, quote: "Contoso Power invites bids for rooftop solar (Example News)", url: "https://news.example/solar", entityName: "Contoso Power" }],
    signalContacts: [{ name: "Ravi Sen", role: "Head of Procurement", linkedin: "https://www.linkedin.com/in/ravi-sen" }] };
  it("a guessed or likely address is never shown: no Email cell, the Find email button stays", () => {
    const guessed = { ...news, contact: { ...news.contact!, person: { ...news.contact!.person, email: { address: "asha.rao@northwind.example", status: "likely" as const, note: "pattern" } } } };
    const row = oppSheetRow(guessed, "2026-11-21", NOW, { enrich: "https://w.example/e?d=x&s=z" });
    expect(row.Email).toBeUndefined();
    expect(row["Enrich email"]).toBe("https://w.example/e?d=x&s=z");
    const m = oppMessage(guessed, "11111111-2222-4333-8444-555555555555", NOW);
    expect(m.text).not.toContain("asha.rao@");
    expect(oppBrief(guessed, NOW)).not.toContain("asha.rao@");
    expect(m.buttons!.flat().map((b) => b.data)).toContain("e:11111111-2222-4333-8444-555555555555");
    const sure = { ...guessed, contact: { ...guessed.contact, person: { ...guessed.contact.person, email: { address: "asha.rao@northwind.example", status: "verified" as const, note: "verified (QuickEmailVerification)" } } } };
    expect(oppSheetRow(sure, "2026-11-21", NOW, {}).Email).toBe("asha.rao@northwind.example");
    expect(oppMessage(sure, "11111111-2222-4333-8444-555555555555", NOW).buttons!.flat().map((b) => b.data)).not.toContain("e:11111111-2222-4333-8444-555555555555");
  });
  it("the signal's company contact shows on the signal message, the lead, the brief and the Sheet", () => {
    expect(signalMessage([news], NOW).text).toContain("Who owns it at Contoso Power</b>");
    expect(signalMessage([news], NOW).text).toContain(">Ravi Sen</a> · Head of Procurement");
    expect(oppMessage(news, null, NOW, true).text).toContain("Ravi Sen");
    expect(oppMessage(news, null, NOW, true, true).text).not.toContain("Ravi Sen"); // compact: the signal message has it
    expect(oppBrief(news, NOW)).toContain("On the signal's side (Contoso Power):\n- Ravi Sen, Head of Procurement (https://www.linkedin.com/in/ravi-sen)");
    expect(oppSheetRow(news, "2026-11-21", NOW, {})["Signal-side contact"]).toBe("Contoso Power: Ravi Sen, Head of Procurement (https://www.linkedin.com/in/ravi-sen)");
  });
});

describe("signal-side emails on a click", () => {
  const news: OppLead = { ...lead, opportunity: { ...lead.opportunity, id: "in_solar", kind: "news", label: "Rooftop solar tender" },
    events: [{ ...lead.events[0]!, quote: "Contoso Power invites bids (Example News)", url: "https://news.example/solar", entityName: "CPWR" }],
    signalEntity: "Contoso Power Works", signalContacts: [{ name: "Ravi Sen", role: "Head of Procurement", linkedin: "https://www.linkedin.com/in/ravi-sen" }] };
  it("a Signal-side email button and Sheet link while someone there has no verified address; the context keeps the people", () => {
    const m = oppMessage(news, "11111111-2222-4333-8444-555555555555", NOW);
    expect(m.buttons!.flat().map((b) => b.data)).toContain("es:11111111-2222-4333-8444-555555555555");
    expect(oppSheetRow(news, "2026-11-21", NOW, { enrichSignal: "https://w.example/e?side=signal" })["Signal-side email"]).toBe("https://w.example/e?side=signal");
    expect(oppContext(news, NOW).signal).toEqual({ entity: "CPWR", full: "Contoso Power Works", people: news.signalContacts });
    const done = { ...news, signalContacts: [{ ...news.signalContacts![0]!, email: { address: "ravi.sen@cpwr.example", status: "verified" as const, note: "" } }] };
    expect(oppMessage(done, "11111111-2222-4333-8444-555555555555", NOW).buttons!.flat().map((b) => b.data)).not.toContain("es:11111111-2222-4333-8444-555555555555");
    expect(oppSheetRow(done, "2026-11-21", NOW, {})["Signal-side contact"]).toContain("ravi.sen@cpwr.example (verified)");
  });
});

import { signalStrength, splitSource, draftMail } from "./opportunities.js";
describe("signal strength, sources and drafts by mail", () => {
  const ev = (stage: "buying" | "committed" | "early", daysAgo: number, what = "inverters") => ({ ...lead.events[0]!, stage, endDate: new Date(NOW.getTime() - daysAgo * 86_400_000), need: { what, supplier: "x", industry: "x", quote: "q" } });
  const mk = (e: ReturnType<typeof ev>, proof = false): OppLead => ({ ...lead, opportunity: { ...lead.opportunity, kind: "news" }, events: [e], ...(proof ? { proof: { need: "n", quote: "q", url: "u" } } : {}) });
  it("a fresh open tender with two needs is very strong; one job post is moderate; old early news is weak; recompetes have none", () => {
    expect(signalStrength([mk(ev("buying", 2), true), mk(ev("buying", 2, "mounting"))], NOW)).toMatchObject({ level: 5, band: "Very strong", bar: "▰▰▰▰▰" });
    expect(signalStrength([mk(ev("buying", 2))], NOW)).toMatchObject({ level: 4, band: "Strong" });
    expect(signalStrength([{ ...mk(ev("buying", 2)), opportunity: { ...lead.opportunity, kind: "jobs" } }], NOW)).toMatchObject({ level: 3, band: "Moderate" });
    expect(signalStrength([mk(ev("committed", 10))], NOW)).toMatchObject({ level: 3, band: "Moderate" });
    expect(signalStrength([mk(ev("early", 40))], NOW)).toMatchObject({ level: 1, band: "Weak" });
    expect(signalStrength([lead], NOW)).toBeNull();
  });
  it("the outlet comes off the headline", () => {
    expect(splitSource("Contoso invites bids for rooftop solar (Example News)")).toEqual({ headline: "Contoso invites bids for rooftop solar", outlet: "Example News" });
    expect(splitSource("No outlet here")).toEqual({ headline: "No outlet here", outlet: null });
  });
  it("the draft mail says who it's for, the verified address or that there is none, then the draft and the signal", () => {
    const ctx = { ...oppContext(lead, NOW), others: [{ name: "Ben Ode", role: "Head of Sales", linkedin: null }] };
    const m = draftMail(ctx, { subject: "a va contract is ending" }, "Subject: x\n\nHi Asha,\n\nBody?", { Email: "asha@northwind.example", Verified: "yes" });
    expect(m.subject).toBe("Draft · Northwind Systems: a va contract is ending");
    expect(m.text).toContain("Send to: asha@northwind.example (verified)");
    expect(m.text).toContain("- Ben Ode, Head of Sales");
    expect(m.text).toContain("Hi Asha,");
    expect(draftMail(ctx, { subject: "s" }, "t", {}).text).toContain("no verified email yet");
    expect(draftMail(ctx, null, "", {}).subject).toContain("write this one yourself");
  });
});

describe("public tenders", () => {
  const gov: GovFacts = { phase: "open", kind: "battery energy storage build-own-operate", winner: null,
    tender: { scope: "battery energy storage projects", quantity: "250 MW/500 MWh", bidDue: "15 December 2026", preBid: "", emd: "", tenderId: "", eligibility: ["Bidders must have commissioned at least 50 MWh"], bidDueDay: "2026-12-15" },
    officer: { name: "A. Sharma", title: "Chief Engineer (Commercial)", email: "ce@northwindpower.example", phone: "" } };
  const need = { what: "battery storage systems for the winning developer", supplier: "integrator", industry: "manufacturing", quote: "q", role: "via_winner" as const };
  const tender: OppLead = { ...lead, opportunity: { ...lead.opportunity, id: "in_sig_tenders", kind: "news" },
    events: [{ ...lead.events[0]!, quote: "Northwind Power invites bids for battery storage (Example News)", url: "https://news.example/t", entityName: "Northwind State Power Corporation", stage: "buying", need, gov }],
    precedents: [{ winner: "Contoso Renewables", buyer: "Fabrikam Power", quantity: "500 MWh", price: "Rs 2.8 lakh/MW/month", date: "2026-03-10", url: "https://news.example/p", outlet: null, quote: "q" }] };

  it("the notice: phase, size, days to the bid date, the officer as printed", () => {
    const t = tenderLines(gov, NOW).join("\n");
    expect(t).toContain("Phase: tender open");
    expect(t).toContain("Bids due: 15 Dec 2026 (24 days left)");
    expect(t).toContain("Officer (as printed): A. Sharma, Chief Engineer (Commercial) · ce@northwindpower.example");
  });
  it("a supplier sells to whoever wins; a bidder bids by the date; a named winner is the customer", () => {
    expect(roleLine(tender, NOW)).toContain("Sell to whoever wins it");
    expect(roleLine({ ...tender, events: [{ ...tender.events[0]!, need: { ...need, role: "direct" } }] }, NOW)).toBe("Bid on it: bids due 15 Dec 2026 (24 days left).");
    expect(roleLine({ ...tender, events: [{ ...tender.events[0]!, gov: { ...gov, phase: "awarded", winner: { name: "Tailspin Energy", quote: "q" } } }] }, NOW)).toContain("Sell to the winner, Tailspin Energy");
    expect(roleLine(lead, NOW)).toBeNull();
    // a public notice that is not a tender (a pollution direction, a quality order): nobody bids on it
    expect(roleLine({ ...tender, events: [{ ...tender.events[0]!, need: { ...need, role: "direct" }, gov: { ...gov, phase: "planned", tender: null } }] }, NOW)).toMatch(/^Not a tender: reach the companies this notice affects/);
  });
  it("precedents are shown as past winners, never as bidders", () => {
    expect(precedentText(tender.precedents![0]!)).toBe("Contoso Renewables · from Fabrikam Power · 500 MWh · Rs 2.8 lakh/MW/month (Mar 2026)");
    const head = signalMessage([tender], NOW).text;
    expect(head).toContain("The notice</b>");
    expect(head).toContain("Won similar tenders before</b>");
    expect(head).toContain("sells to the winner");
    expect(oppBrief(tender, NOW)).toContain("not a claim they are bidding now");
  });
});

describe("public tenders: who a supplier sells to", () => {
  const need = { what: "battery storage systems", supplier: "integrator", industry: "manufacturing", quote: "q", role: "via_winner" as const };
  const gov: GovFacts = { phase: "open", kind: "battery energy storage", winner: null, officer: null, tender: null };
  const base: OppLead = { ...lead, opportunity: { ...lead.opportunity, id: "in_sig_tenders", kind: "news" },
    events: [{ ...lead.events[0]!, quote: "Northwind Power invites bids for battery storage (Example News)", url: "https://news.example/t", entityName: "Northwind State Power", stage: "buying", need, gov }] };
  const ravi = { name: "Ravi Sen", role: "Head of Procurement", linkedin: "https://linkedin.example/in/ravi" };

  it("no winner yet: the companies that won similar tenders, with their people, as likely buyers", () => {
    const l = { ...base, customers: [{ name: "Contoso Renewables", domain: "contoso.example", relation: "won_similar" as const, people: [ravi] }] };
    const t = signalMessage([l], NOW).text;
    expect(t).toContain("Likely buyers: companies that won similar tenders</b>");
    expect(t).toContain("Contoso Renewables</b> · contoso.example");
    expect(t).toContain("Ravi Sen");
    expect(oppBrief(l, NOW)).toContain("Likely buyers (won similar tenders, not a claim they are bidding):");
  });
  it("a named winner takes the signal side: its people, and its Find emails click", () => {
    const l = { ...base, events: [{ ...base.events[0]!, gov: { ...gov, phase: "awarded" as const, winner: { name: "Tailspin Energy", quote: "q" } } }], signalContacts: [ravi], signalEntity: "Tailspin Energy", signalSide: "winner" as const };
    expect(signalMessage([l], NOW).text).toContain("Who to reach at the winner, Tailspin Energy</b>");
    expect(oppContext(l, NOW).signal).toMatchObject({ entity: "Tailspin Energy", side: "winner" });
    expect(oppContext(l, NOW)).toMatchObject({ gov: true, role: "via_winner" });
  });
  it("an award notice tells each business what it means for them", () => {
    const a = { url: "https://news.example/t", issuer: "Northwind State Power", headline: "Northwind Power invites bids for battery storage (Example News)", awardedAt: NOW,
      winner: { winner: "Tailspin Energy", quote: "Tailspin Energy wins Northwind's storage tender", url: "https://news.example/w", outlet: "Example News", date: "2026-11-20" } };
    const t = awardMessage(a, [{ name: "Fabrikam Batteries", at: new Date("2026-11-10T00:00:00Z"), role: "via_winner" }, { name: "Contoso Projects", at: NOW, role: "direct" }], [ravi], NOW).text;
    expect(t).toContain("Won by <b>Tailspin Energy</b>");
    expect(t).toContain("first on 2026-11-10");
    expect(t).toContain("Fabrikam Batteries · <b>sell to the winner now</b>");
    expect(t).toContain("Contoso Projects · <i>bidding is over</i>");
    expect(t).toContain("Who to reach at Tailspin Energy</b>");
  });
});

describe("public tenders: several winners, the bidders", () => {
  const need = { what: "battery storage systems", supplier: "integrator", industry: "manufacturing", quote: "q", role: "via_winner" as const };
  const gov: GovFacts = { phase: "open", kind: "battery energy storage", winner: null, officer: null, tender: null, bidders: ["Tailspin Renewables", "Fabrikam Power"] };
  const l: OppLead = { ...lead, opportunity: { ...lead.opportunity, id: "in_sig_tenders", kind: "news" },
    events: [{ ...lead.events[0]!, quote: "Northwind Power invites bids for battery storage (Example News)", url: "https://news.example/t", entityName: "Northwind State Power", stage: "buying", need, gov }],
    customers: [{ name: "Tailspin Renewables", relation: "bidder", people: [] }, { name: "Fabrikam Power", relation: "bidder", people: [] }] };
  it("names every winner", () => {
    expect(winnersText({ name: "A", others: ["B", "C"] })).toBe("A, B and C");
    expect(roleLine({ ...l, events: [{ ...l.events[0]!, gov: { ...gov, winner: { name: "A", quote: "q", others: ["B"] } } }] }, NOW)).toBe("Sell to the winners, A and B: they now have to buy battery storage systems.");
  });
  it("before the award, the bidders the news named are the buyers to pitch", () => {
    expect(roleLine(l, NOW)).toContain("Sell to the bidders before the award (Tailspin Renewables and Fabrikam Power)");
    expect(signalMessage([l], NOW).text).toContain("The bidders, as the news named them</b>");
    expect(oppBrief(l, NOW)).toContain("Bidders (as reported): Tailspin Renewables, Fabrikam Power");
  });
});
