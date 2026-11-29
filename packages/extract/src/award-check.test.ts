import { describe, it, expect } from "vitest";
import { validateAward, validateBidders, namesTender, type AwardTender } from "./award-check.js";
import type { PrecedentItem } from "./precedent.js";

const t: AwardTender = { issuer: "Northwind State Power Corporation", kind: "battery energy storage build-own-operate", quantity: "250 MW/500 MWh", place: "India", bidDue: "2026-12-04" };
const items: PrecedentItem[] = [
  { title: "Fabrikam Power wins Contoso Energy's 1 GWh battery storage tender", url: "https://news.example/other", postedAt: null },
  { title: "Tailspin Renewables wins Northwind State Power's 250 MW/500 MWh battery storage tender", url: "https://news.example/ours", postedAt: new Date("2027-01-10T00:00:00Z"), outlet: "news.example" },
  { title: "Northwind State Power receives 9 bids for battery storage tender", url: "https://news.example/bids", postedAt: null },
];
const reply = (item: number, winner: string, quote: string) => JSON.stringify({ found: true, item, winner, quote, same_tender_reason: "r" });

describe("award watch: has this tender been awarded?", () => {
  it("takes a winner only from a result about this tender, in its own words", () => {
    expect(validateAward(reply(2, "Tailspin Renewables", "Tailspin Renewables wins Northwind State Power's 250 MW/500 MWh battery storage tender"), t, items))
      .toEqual({ winner: "Tailspin Renewables", quote: "Tailspin Renewables wins Northwind State Power's 250 MW/500 MWh battery storage tender", url: "https://news.example/ours", outlet: "news.example", date: "2027-01-10" });
  });
  it("another body's tender of the same kind is not this one", () => {
    expect(validateAward(reply(1, "Fabrikam Power", "Fabrikam Power wins Contoso Energy's 1 GWh battery storage tender"), t, items)).toBeNull();
  });
  it("a winner not in the result, or the body itself, is no award", () => {
    expect(validateAward(reply(3, "Tailspin Renewables", "Northwind State Power receives 9 bids for battery storage tender"), t, items)).toBeNull();
    expect(validateAward(reply(3, "Northwind State Power", "Northwind State Power receives 9 bids for battery storage tender"), t, items)).toBeNull();
  });
  it("the body is named by its words, its acronym or the size", () => {
    expect(namesTender("NSPC awards storage project", t)).toBe(true);
    expect(namesTender("A 250 MW/500 MWh project was awarded", t)).toBe(true);
    expect(namesTender("Contoso Power awards storage project", t)).toBe(false);
  });
  it("a one-word body (a state from the headline) is no proof: only the size counts then", () => {
    const state: AwardTender = { issuer: "Northwind", kind: "battery energy storage" };
    expect(namesTender("Fabrikam wins Northwind Transmission's battery storage tender", state)).toBe(false);
    expect(validateAward(reply(1, "Fabrikam Power", "Fabrikam Power wins Contoso Energy's 1 GWh battery storage tender"), { ...state, issuer: "Contoso" }, items)).toBeNull();
    expect(namesTender("Fabrikam wins Northwind's 250 MW battery storage tender", { ...state, quantity: "250 MW" })).toBe(true);
  });
});

describe("award watch: several winners and the bidders", () => {
  const split: PrecedentItem[] = [{ title: "Tailspin Renewables, Fabrikam Power win Northwind State Power's 250 MW/500 MWh storage tender", url: "https://news.example/split", postedAt: null }];
  it("keeps every winner the result names, never one it doesn't", () => {
    const raw = JSON.stringify({ found: true, item: 1, winner: "Tailspin Renewables", others: ["Fabrikam Power", "Contoso Energy"], quote: "Tailspin Renewables, Fabrikam Power win Northwind State Power's 250 MW/500 MWh storage tender", same_tender_reason: "r" });
    expect(validateAward(raw, t, split)?.others).toEqual(["Fabrikam Power"]);
  });
  it("bidders: named in this tender's result, the body itself never one", () => {
    const bids: PrecedentItem[] = [{ title: "Northwind State Power receives bids from Tailspin Renewables, Fabrikam Power and Contoso Energy for 250 MW/500 MWh storage", url: "https://news.example/bids", postedAt: null }];
    const raw = (names: string[]) => JSON.stringify({ found: true, item: 1, names, quote: "receives bids from Tailspin Renewables, Fabrikam Power and Contoso Energy" });
    expect(validateBidders(raw(["Tailspin Renewables", "Fabrikam Power", "Contoso Energy", "Northwind State Power", "Woodgrove Energy"]), t, bids)?.names).toEqual(["Tailspin Renewables", "Fabrikam Power", "Contoso Energy"]);
    expect(validateBidders(raw(["Tailspin Renewables"]), { ...t, issuer: "Woodgrove State Power Corporation", quantity: "1 GWh" }, bids)).toBeNull();
  });
});
