import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CAPS, USAGE_KEYS, capOf, capInWorkflow, type CapName } from "@tell/config";

/** config/src/caps.ts is the only place caps are read and usage keys named (Phase 2 of PLAN-structure.md). */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
function files(dir: string, out: { path: string; text: string }[] = []) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) { if (f !== "node_modules") files(p, out); continue; }
    if (f.endsWith(".ts") && !f.endsWith(".test.ts")) out.push({ path: p.slice(ROOT.length), text: readFileSync(p, "utf8") });
  }
  return out;
}
const CODE = [...readdirSync(join(ROOT, "packages")).filter((p) => existsSync(join(ROOT, "packages", p, "src"))).flatMap((p) => files(join(ROOT, "packages", p, "src"))), ...files(join(ROOT, "scripts"))]
  .filter((f) => !f.path.endsWith("config/src/caps.ts"));
const NAMES = Object.keys(CAPS) as CapName[];
const WORKFLOWS = readdirSync(join(ROOT, ".github/workflows")).filter((f) => f.endsWith(".yml")).map((f) => readFileSync(join(ROOT, ".github/workflows", f), "utf8")).join("\n");

describe("caps", () => {
  it("capOf: the env var when it is a number, else the default", () => {
    expect(capOf("QEV_PER_DAY", {})).toBe(90);
    expect(capOf("QEV_PER_DAY", { QEV_PER_DAY: "12" })).toBe(12);
    expect(capOf("QEV_PER_DAY", { QEV_PER_DAY: "" })).toBe(90);
    expect(capOf("QEV_PER_DAY", { QEV_PER_DAY: "lots" })).toBe(90);
    expect(capOf("EVENT_DAILY_CAP_USD", { EVENT_DAILY_CAP_USD: "0.25" })).toBe(0.25);
  });

  it("nothing outside caps.ts reads a cap's env var (a script may still set one before the run)", () => {
    const bad: string[] = [];
    for (const f of CODE) for (const n of NAMES) {
      for (const m of f.text.matchAll(new RegExp(`\\b(?:process\\.)?env\\.${n}\\b(?!\\s*\\?\\?=)`, "g"))) bad.push(`${f.path}: ${m[0]}`);
    }
    expect(bad).toEqual([]);
  });

  it("no new cap-like env var is read outside caps.ts (declare it in CAPS and use capOf)", () => {
    const bad = CODE.flatMap((f) => [...f.text.matchAll(/process\.env\.([A-Z0-9_]*(?:_PER_(?:DAY|RUN|MONTH)|_CAP_USD|_TOTAL|_RESERVE))\b(?!\s*\?\?=)/g)].map((m) => `${f.path}: ${m[1]}`));
    expect(bad).toEqual([]);
  });

  it("every declared cap is used somewhere", () => {
    const unused = NAMES.filter((n) => !CODE.some((f) => f.text.includes(`capOf("${n}"`)));
    expect(unused).toEqual([]);
  });

  it("the workflows' fallbacks (vars.X || 'n') are the ones caps.ts records", () => {
    const wrong: string[] = [];
    for (const n of NAMES) {
      const vals = [...WORKFLOWS.matchAll(new RegExp(`\\b${n}:\\s*\\$\\{\\{\\s*vars\\.${n}\\s*\\|\\|\\s*'([0-9.]+)'`, "g"))].map((m) => Number(m[1]));
      if (vals.some((v) => v !== capInWorkflow(n))) wrong.push(`${n}: ${[...new Set(vals)].join(" / ")} in the workflows, ${capInWorkflow(n)} in caps.ts`);
      if ("workflow" in CAPS[n] && !vals.length) wrong.push(`${n}: caps.ts records a workflow value but no workflow sets it`);
    }
    expect(wrong).toEqual([]);
  });

  it("every usage counter the code names is declared, and every declared one is used", () => {
    const keys = new Set<string>(USAGE_KEYS);
    const used = new Set<string>();
    const pats = [/(?:spentToday|addSpend|countRequest)\(\s*"([a-z_]+)"/g, /\bservice:\s*"([a-z_]+)"/g, /usageDaily\.service,\s*"([a-z_]+)"/g, /service = '([a-z_]+)'/g,
      /(?:USAGE|usage)\s*=\s*"([a-z_]+)"/g, /usage:\s*"([a-z_]+)"/g, /\bmonth\("([a-z_]+)"/g];
    const free = new Set(["haiku_usd_today"]); // the usage guard's own reading of the haiku counter, never a counter itself
    const unknown: string[] = [];
    for (const f of CODE) for (const re of pats) for (const m of f.text.matchAll(re)) {
      used.add(m[1]!);
      if (!keys.has(m[1]!) && !free.has(m[1]!)) unknown.push(`${f.path}: ${m[1]}`);
    }
    for (const n of NAMES) { const u = (CAPS[n] as { usage?: string }).usage; if (u) used.add(u); }
    expect(unknown).toEqual([]);
    expect(USAGE_KEYS.filter((k) => !used.has(k))).toEqual([]);
  });
});
