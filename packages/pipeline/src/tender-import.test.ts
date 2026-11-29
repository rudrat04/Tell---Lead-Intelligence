import { describe, it, expect } from "vitest";
import { loadFixturePack } from "@tell/config";
import { tenderRows, tenderText, withTenderImports, TENDER_IMPORT_OPP } from "./tender-import.js";
import { parseCsv } from "./niche.js";

const NOW = new Date("2026-11-29T00:00:00Z");

describe("tender exports", () => {
  it("finds GeM-style and CPPP-style columns by header, one tender per id", () => {
    const gem = parseCsv(`﻿Bid Number,Items,Quantity,Department Name And Address,Start Date,End Date\n` +
      `GEM/2026/B/1234,Battery Energy Storage System 500 kWh,2,"Northwind Power Corporation, Energy Department, Northwind",10-11-2026,15-12-2026\n` +
      `GEM/2026/B/1234,Battery Energy Storage System 500 kWh,2,"Northwind Power Corporation",10-11-2026,15-12-2026\n` +
      `GEM/2026/B/9,Old item supply,1,Contoso Municipal Corporation,01-01-2026,10-01-2026\n` +
      `GEM/2026/B/10,,1,Contoso Municipal Corporation,01-11-2026,10-12-2026\n`);
    const r = tenderRows(gem, NOW);
    expect(r).toMatchObject({ skipped: 1, closed: 1 });
    expect(r.tenders).toHaveLength(1);
    expect(r.tenders[0]).toMatchObject({ title: "Battery Energy Storage System 500 kWh", org: "Northwind Power Corporation", bidEndDay: "2026-12-15", publishedDay: "2026-11-10", url: null });
    const cppp = parseCsv(`Tender ID,Tender Title,Organisation Chain,e-Published Date,Bid Submission Closing Date,Tender Value (in INR),EMD Amount (in INR),Location\n` +
      `2026_NPC_99_1,Construction of 33 kV substation,Northwind Power Corporation||Projects Wing,20-Nov-2026,18-Dec-2026,"4,50,00,000","9,00,000",Northwind City\n`);
    expect(tenderRows(cppp, NOW).tenders[0]).toMatchObject({ org: "Northwind Power Corporation", bidEndDay: "2026-12-18", fields: { emd: "9,00,000", value: "4,50,00,000", id: "2026_NPC_99_1" } });
  });
  it("the fact-check reads the row's own values, one per line", () => {
    const t = tenderRows(parseCsv(`Tender ID,Tender Title,Organisation,Bid Submission Closing Date,EMD\nX-1,Supply of transformers,Northwind Power Corporation,18-12-2026,Rs 2 lakh\n`), NOW).tenders[0]!;
    expect(tenderText(t, "India")).toBe("Northwind Power Corporation has invited bids for: Supply of transformers.\nTender no.: X-1\nIssued by: Northwind Power Corporation\nBid submission closing date: 18-12-2026\nEMD: Rs 2 lakh\nCountry: India\nSource: a tender list exported from the procurement portal by the operator.");
  });
  it("imported tenders are an opportunity of their own, with no roster: they reach companies by their needs", async () => {
    const p = withTenderImports(await loadFixturePack());
    expect(p.opportunities.opportunities[TENDER_IMPORT_OPP]).toMatchObject({ kind: "signals", types: [], verify: true });
    expect(p.opportunities.opportunities[TENDER_IMPORT_OPP]!.roster).toBeUndefined();
  });
});
