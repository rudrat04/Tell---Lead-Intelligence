import { describe, it, expect } from "vitest";
import { officialHost, pdfMatches, thinCard, findNoticePdf, onPortal } from "./notice-pdf.js";
import type { GovFacts } from "@tell/extract";

const NOW = new Date("2026-11-29T00:00:00Z");
const body = "Northwind Power Corporation Limited";
const gov: GovFacts = { phase: "open", kind: "battery energy storage build-own-operate", body, officer: null, winner: null,
  tender: { scope: "battery storage", quantity: "250 MW/500 MWh", bidDue: "", preBid: "", emd: "", tenderId: "", eligibility: [], bidDueDay: null } };
const usage = () => { let n = 0; return { spentToday: async () => n, addSpend: async (_: string, x: number) => { n += x; } }; };

describe("the notice from the public body's own site", () => {
  it("only the body's own site or a government domain counts", () => {
    expect(officialHost("www.npcl.org", body)).toBe(true); // initials with the L of Limited
    expect(officialHost("npc.in", body)).toBe(true);
    expect(officialHost("energy.example.gov.in", body)).toBe(true);
    expect(officialHost("tendersportal.example.com", body)).toBe(false);
    expect(officialHost("np.org", body)).toBe(false);
  });
  it("procurement portals are never fetched, government host or not", () => {
    expect(onPortal("https://bidplus.gem.gov.in/bidding/bid/documentdownload/1/2.pdf")).toBe(true);
    expect(onPortal("https://statetenders.gov.in/nicgep/app?page=x")).toBe(true);
    expect(onPortal("https://eprocure.gov.in/cppp/x.pdf")).toBe(true);
    expect(onPortal("https://npcl.org/tenders/nit-14.pdf")).toBe(false);
  });
  it("a PDF is this tender only by its number, its size, or its kind in a notice of this year", () => {
    expect(pdfMatches("Request for Selection for 250 MW/500 MWh BESS ... bids due 15.12.2026", { ...gov.tender!, kind: gov.kind }, NOW)).toBe(true);
    expect(pdfMatches("Request for Selection for 100 MW BESS ... bids due 15.12.2026", { ...gov.tender!, kind: gov.kind }, NOW)).toBe(false);
    expect(pdfMatches("Tender for 250 MW/500 MWh BESS, bids due 15.12.2021", { ...gov.tender!, kind: gov.kind }, NOW)).toBe(false); // an old notice
    expect(pdfMatches("NIT No. NPCL/BESS/14 ... 2026", { tenderId: "NPCL/BESS/14", quantity: null, kind: "x" }, NOW)).toBe(true);
    expect(pdfMatches("Bids are invited for battery energy storage on build own operate basis. Last date 20 Dec 2026.", { tenderId: null, quantity: null, kind: gov.kind }, NOW)).toBe(true);
  });
  it("only a thin card of an open tender is looked up", () => {
    expect(thinCard(gov)).toBe(true);
    expect(thinCard({ ...gov, tender: { ...gov.tender!, emd: "Rs 5 lakh", bidDue: "15 Dec 2026", eligibility: ["x"] } })).toBe(false);
    expect(thinCard({ ...gov, phase: "awarded" })).toBe(false);
  });
  it("searches the PDF on the body's site, then its tenders page; reads only matching notices", async () => {
    const pdfs: Record<string, string> = { "https://npcl.org/old.pdf": "Tender for 100 MW BESS 2026 bids", "https://npcl.org/nit-14.pdf": "RfS for 250 MW/500 MWh BESS. EMD Rs 5 lakh. Bids due 15.12.2026" };
    const r = await findNoticePdf({ body, region: "India", gov }, NOW, {
      usage: usage(),
      search: async (q) => (q.includes("filetype:pdf") ? [{ url: "https://aggregator.example.com/x.pdf" }, { url: "https://npcl.org/old.pdf" }] : [{ url: "https://npcl.org/tenders" }]),
      page: async () => ({ pdfs: ["https://npcl.org/nit-14.pdf"] }),
      pdf: async (u) => (pdfs[u] ? { text: pdfs[u]! } : null),
    });
    expect(r?.url).toBe("https://npcl.org/nit-14.pdf");
  });
});
