import { describe, it, expect } from "vitest";
import { precedentKey, precedentsForEvent, fillPrices } from "./precedents.js";
import type { Precedent } from "@tell/extract";

const p = (winner: string, url: string, date: string | null): Precedent => ({ winner, buyer: "", quantity: "", price: "", date, url, outlet: null, quote: winner });

describe("tender precedents", () => {
  it("one key per kind of work and place, whatever the wording", () => {
    expect(precedentKey("battery energy storage projects build-own-operate", "India")).toBe(precedentKey("build own operate battery energy storage project", "India"));
    expect(precedentKey("battery energy storage", "India")).not.toBe(precedentKey("battery energy storage", "United Kingdom"));
    expect(precedentKey("services", "India")).toBeNull();
  });
  it("a lead's precedents leave out its own report and its own winner, newest first", () => {
    const rows = [p("Contoso Renewables", "https://n/1", "2026-01-01"), p("Fabrikam Energy", "https://n/2", "2026-05-01"), p("Tailspin Power", "https://ev", "2026-06-01")];
    expect(precedentsForEvent(rows, { url: "https://ev", winner: "Contoso Renewables Ltd" }).map((r) => r.winner)).toEqual(["Fabrikam Energy"]);
    expect(precedentsForEvent(rows, { url: "https://x" }).map((r) => r.winner)).toEqual(["Tailspin Power", "Fabrikam Energy", "Contoso Renewables"]);
    // one winner reported twice, once by a short name: shown once, its newest award
    expect(precedentsForEvent([p("Fabrikam", "https://n/3", "2026-02-01"), p("Fabrikam Energy", "https://n/4", "2026-07-01")], { url: "https://x" }).map((r) => r.url)).toEqual(["https://n/4"]);
  });
});

describe("prices from the full article", () => {
  it("fills a win's price, size and buyer from its own article, held to its words", async () => {
    const rows = [p("Fabrikam Energy", "https://n/9", "2026-05-01")];
    const text = "Fabrikam Energy won the 500 MWh project from Northwind Power at Rs 2.4 lakh/MW/month, the lowest tariff quoted.";
    const llm = { complete: async () => JSON.stringify({ rows: [{ item: 1, winner: "Fabrikam Energy", buyer: "Northwind Power", quantity: "500 MWh", price: "Rs 2.4 lakh/MW/month", quote: "Fabrikam Energy won the 500 MWh project" }] }) };
    const usage = { spentToday: async () => 0, addSpend: async () => {} };
    expect(await fillPrices(rows, { kind: "battery storage", region: "India" }, llm, usage, 1, async () => ({ text }))).toBe(1);
    expect(rows[0]).toMatchObject({ price: "Rs 2.4 lakh/MW/month", quantity: "500 MWh", buyer: "Northwind Power" });
  });
});
