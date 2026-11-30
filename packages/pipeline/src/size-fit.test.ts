import { describe, it, expect } from "vitest";
import { crores, bandMax, tooBigToBid } from "./size-fit.js";

describe("too big to bid", () => {
  it("reads amounts and size bands", () => {
    expect(crores("Floats ₹4,299 Cr EPC tender")).toBe(4299);
    expect(bandMax("11-50")).toBe(50);
    expect(bandMax("1001+")).toBe(Infinity);
    expect(bandMax(null)).toBeNull();
  });
  it("a small firm can't bid on a huge tender; unknown size or no amount never holds a lead back", () => {
    expect(tooBigToBid(4299, "11-50")).toBe(true);
    expect(tooBigToBid(200, "11-50")).toBe(false);
    expect(tooBigToBid(4299, "1001+")).toBe(false);
    expect(tooBigToBid(4299, null)).toBe(false);
    expect(tooBigToBid(0, "2-10")).toBe(false);
  });
});
