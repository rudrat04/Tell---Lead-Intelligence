import { describe, it, expect } from "vitest";
import { mailHtmlText, mailText, sheetParts, fileRecords } from "./tender-mail.js";
import { sheetRecords, tenderRows } from "@tell/pipeline";
import { validateTenderMail } from "@tell/extract";

const b64 = (s: string) => Buffer.from(s).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");

describe("tender alert emails", () => {
  it("an alert's table as text, links kept", () => {
    const html = `<html><head><style>x{}</style></head><body><p>New bids for you</p><table><tr><th>Bid No</th><th>Item</th><th>End Date</th></tr>
      <tr><td>GEM/2026/B/1234</td><td>Battery Energy Storage System&nbsp;500 kWh</td><td>15-12-2026</td></tr></table>
      <a href="https://portal.example.gov.in/bid/1234">View bid</a></body></html>`;
    expect(mailHtmlText(html)).toBe("New bids for you\nBid No | Item | End Date\nGEM/2026/B/1234 | Battery Energy Storage System 500 kWh | 15-12-2026\nView bid (https://portal.example.gov.in/bid/1234)");
  });
  it("plain text first, else the HTML part", () => {
    const m = { id: "1", payload: { headers: [{ name: "Subject", value: "Bid alert" }], parts: [{ mimeType: "text/html", body: { data: b64("<p>Tender: Supply of 10 transformers for the Northwind substation project</p>") } }] } };
    expect(mailText(m)).toEqual({ subject: "Bid alert", text: "Tender: Supply of 10 transformers for the Northwind substation project" });
  });
  it("every tender value is held to the mail's words", () => {
    const text = "Bid alert\nGEM/2026/B/1234 | Battery Energy Storage System 500 kWh | Northwind Power Corporation | 15-12-2026\nView bid (https://portal.example.gov.in/bid/1234)";
    const raw = JSON.stringify({ tenders: [
      { id: "GEM/2026/B/1234", title: "Battery Energy Storage System 500 kWh", org: "Northwind Power Corporation", quantity: "", bid_end: "15-12-2026", published: "", emd: "Rs 1 lakh", value: "", location: "", url: "https://portal.example.gov.in/bid/1234" },
      { id: "X", title: "A tender the mail never lists", org: "", quantity: "", bid_end: "", published: "", emd: "", value: "", location: "", url: "" },
    ] });
    expect(validateTenderMail(raw, text)).toEqual([{ id: "GEM/2026/B/1234", title: "Battery Energy Storage System 500 kWh", org: "Northwind Power Corporation", quantity: "", bidEnd: "15-12-2026", published: "", emd: "", value: "", location: "", url: "https://portal.example.gov.in/bid/1234" }]);
  });
});

describe("tender sheets attached to alerts", () => {
  it("finds the header row under a title block, dates as days", () => {
    const rows = [["BidEasy daily alert", null, null], [], ["Tender Reference", "Title", "Issuing Organisation", "State", "Estimated Value", "Closing Date", "Link"],
      ["NPC/2026/14", "Supply of 20 MW battery energy storage system", "Northwind Power Corporation", "Northwind", 480000000, new Date("2026-12-18T00:00:00Z"), "https://portal.example.gov.in/t/14"]];
    const recs = sheetRecords(rows);
    expect(recs).toEqual([{ "Tender Reference": "NPC/2026/14", Title: "Supply of 20 MW battery energy storage system", "Issuing Organisation": "Northwind Power Corporation", State: "Northwind", "Estimated Value": "480000000", "Closing Date": "2026-12-18", Link: "https://portal.example.gov.in/t/14" }]);
    expect(tenderRows(recs, new Date("2026-11-29T00:00:00Z")).tenders[0]).toMatchObject({ title: "Supply of 20 MW battery energy storage system", org: "Northwind Power Corporation", bidEndDay: "2026-12-18", url: "https://portal.example.gov.in/t/14", fields: { id: "NPC/2026/14", value: "480000000" } });
  });
  it("only spreadsheet attachments are fetched, CSV read like an export", async () => {
    const m = { id: "1", payload: { parts: [{ mimeType: "application/pdf", filename: "brochure.pdf", body: { attachmentId: "a1", size: 10 } }, { mimeType: "application/vnd.ms-excel", filename: "tenders.xlsx", body: { attachmentId: "a2", size: 2000 } }, { mimeType: "text/csv", filename: "big.csv", body: { attachmentId: "a3", size: 9_000_000 } }] } };
    expect(sheetParts(m as unknown as Parameters<typeof sheetParts>[0]).map((p) => p.filename)).toEqual(["tenders.xlsx"]);
    expect(await fileRecords({ name: "t.csv", data: Buffer.from("Tender ID,Tender Title\nX-1,Supply of transformers\n") })).toEqual([{ tender_id: "X-1", tender_title: "Supply of transformers" }]);
  });
});
