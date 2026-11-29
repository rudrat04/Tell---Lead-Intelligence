import { describe, it, expect } from "vitest";
import { mailHtmlText, mailText } from "./tender-mail.js";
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
