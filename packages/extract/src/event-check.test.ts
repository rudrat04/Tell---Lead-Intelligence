import { describe, it, expect } from "vitest";
import { parseDay, govPhase, inText, bidClosed, type GovFacts } from "./event-check.js";

describe("public-body notice facts", () => {
  it("reads the dates notices print, day first", () => {
    expect(parseDay("15 December 2026")).toBe("2026-12-15");
    expect(parseDay("December 15, 2026")).toBe("2026-12-15");
    expect(parseDay("15th Dec. 2026")).toBe("2026-12-15");
    expect(parseDay("05.12.2026")).toBe("2026-12-05");
    expect(parseDay("05/12/2026 at 3 PM")).toBe("2026-12-05");
    expect(parseDay("2026-12-05")).toBe("2026-12-05");
    expect(parseDay("31/02/2026")).toBeNull();
    expect(parseDay("15 December")).toBeNull();
  });
  it("derives the phase from the stage and what the text names", () => {
    expect(govPhase("buying", false, true)).toBe("open");
    expect(govPhase("committed", true, false)).toBe("awarded");
    expect(govPhase("committed", false, false)).toBe("executing");
    expect(govPhase("early", false, false)).toBe("planned");
  });
  it("holds short values to the text", () => {
    expect(inText("Rs 5 lakh", "The EMD is Rs 5 lakh per project.")).toBe(true);
    expect(inText("Rs 6 lakh", "The EMD is Rs 5 lakh per project.")).toBe(false);
  });
  it("a bid date in the past closes bidding", () => {
    const g = { phase: "open", kind: "k", officer: null, winner: null, tender: { scope: "", quantity: "", bidDue: "x", preBid: "", emd: "", tenderId: "", eligibility: [], bidDueDay: "2026-12-15" } } as GovFacts;
    expect(bidClosed(g, new Date("2026-12-14T10:00:00Z"))).toBe(false);
    expect(bidClosed(g, new Date("2026-12-16T10:00:00Z"))).toBe(true);
    expect(bidClosed({ ...g, tender: null }, new Date("2027-01-01T00:00:00Z"))).toBe(false);
  });
});
