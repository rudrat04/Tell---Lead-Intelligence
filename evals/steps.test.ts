/**
 * Every LLM step's prompt version (extract/src/steps.ts), against the frozen fixture pack. A prompt change fails this
 * until it is accepted on purpose (`pnpm exec vitest run evals/steps.test.ts -u`), so the change is in the commit and
 * its evals can be run first (the replay day, the golden sets, drafts).
 */
import { describe, it, expect } from "vitest";
import { loadFixturePack, CAPS, type CapDef } from "@tell/config";
import { LLM_STEPS, stepVersion } from "@tell/extract";

const pack = await loadFixturePack();

describe("LLM steps", () => {
  it("ids are unique and every step spends under a dollar cap", () => {
    expect(new Set(LLM_STEPS.map((s) => s.id)).size).toBe(LLM_STEPS.length);
    expect(LLM_STEPS.filter((s) => !(CAPS[s.cap] as CapDef).usd).map((s) => s.id)).toEqual([]);
  });
  it("prompt versions (update with -u when you change a prompt on purpose)", () => {
    expect(Object.fromEntries(LLM_STEPS.map((s) => [s.id, stepVersion(s, pack)]))).toMatchSnapshot();
  });
});
