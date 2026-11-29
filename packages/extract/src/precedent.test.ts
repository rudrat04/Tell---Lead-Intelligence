import { describe, it, expect } from "vitest";
import { validatePrecedents, type PrecedentItem } from "./precedent.js";

const items: PrecedentItem[] = [
  { title: "Contoso Renewables wins 500 MWh battery storage tender from Northwind Power", snippet: "Contoso Renewables emerged as the lowest bidder at Rs 2.8 lakh/MW/month for the 250 MW/500 MWh project.", url: "https://news.example/a", postedAt: new Date("2026-03-10T00:00:00Z"), outlet: "news.example" },
  { title: "Fabrikam Energy bags 300 MWh storage project", url: "https://news.example/b", postedAt: null },
  { title: "Northwind Power invites bids for 200 MWh battery storage", url: "https://news.example/c", postedAt: null },
];

describe("precedents from news results", () => {
  it("keeps only what each result says, word for word", () => {
    const raw = JSON.stringify({ rows: [
      { item: 1, winner: "Contoso Renewables", buyer: "Northwind Power", quantity: "250 MW/500 MWh", price: "Rs 2.8 lakh/MW/month", quote: "Contoso Renewables wins 500 MWh battery storage tender" },
      { item: 2, winner: "Fabrikam Energy", buyer: "", quantity: "300 MWh", price: "Rs 3.1 lakh/MW/month", quote: "Fabrikam Energy bags 300 MWh storage project" },
      { item: 3, winner: "Tailspin Power", buyer: "", quantity: "", price: "", quote: "Northwind Power invites bids for 200 MWh" },
    ] });
    const rows = validatePrecedents(raw, items);
    expect(rows.map((r) => r.winner)).toEqual(["Contoso Renewables", "Fabrikam Energy"]);
    expect(rows[0]).toMatchObject({ price: "Rs 2.8 lakh/MW/month", date: "2026-03-10", buyer: "Northwind Power" });
    expect(rows[1]!.price).toBe(""); // a price the result doesn't print is dropped
  });
  it("leaves out the event's own report", () => {
    const raw = JSON.stringify({ rows: [{ item: 1, winner: "Contoso Renewables", buyer: "", quantity: "", price: "", quote: "Contoso Renewables wins 500 MWh battery storage tender" }] });
    expect(validatePrecedents(raw, items, { url: "https://news.example/a" })).toEqual([]);
  });
});
