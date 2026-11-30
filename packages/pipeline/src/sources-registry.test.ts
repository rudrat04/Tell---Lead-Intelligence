import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SOURCES, SHARED_WATCHER_FILES, CAPS, packSwitch, ownsRun, loadFixturePack } from "@tell/config";
import { parse } from "yaml";
import { SOURCE_POLICY } from "@tell/watchers";

/** The source registry (packages/config/src/sources-registry.ts) held to the code, so it can't drift. */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** Every non-test .ts file under packages/<pkg>/src, with its text. */
function codeFiles(): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) { if (f !== "node_modules") walk(p); continue; }
      if (f.endsWith(".ts") && !f.endsWith(".test.ts")) out.push({ path: p, text: readFileSync(p, "utf8") });
    }
  };
  for (const pkg of readdirSync(join(ROOT, "packages"))) if (existsSync(join(ROOT, "packages", pkg, "src"))) walk(join(ROOT, "packages", pkg, "src"));
  return out;
}
const CODE = codeFiles().filter((f) => !f.path.endsWith("sources-registry.ts"));

describe("source registry", () => {
  it("ids are unique and dates are real days", () => {
    const ids = SOURCES.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of SOURCES) expect(Number.isNaN(Date.parse(`${s.since}T00:00:00Z`)), s.id).toBe(false);
  });

  it("every file it names exists", () => {
    const missing = SOURCES.flatMap((s) => s.files.filter((f) => !existsSync(join(ROOT, f))).map((f) => `${s.id}: ${f}`));
    expect(missing).toEqual([]);
  });

  it("every terms key is a verdict in watchers/policy.ts, and a running source's verdicts allow it", () => {
    const unknown = SOURCES.flatMap((s) => s.terms.filter((t) => !SOURCE_POLICY[t]).map((t) => `${s.id}: ${t}`));
    expect(unknown).toEqual([]);
    const refused = SOURCES.filter((s) => s.status === "active" || s.status === "trial")
      .flatMap((s) => s.terms.filter((t) => SOURCE_POLICY[t] && !SOURCE_POLICY[t]!.enabled).map((t) => `${s.id}: ${t}`));
    expect(refused).toEqual([]);
  });

  it("a legacy-only source's workflow steps run only with LEGACY_LEADS=on", () => {
    const steps = readdirSync(join(ROOT, ".github/workflows")).filter((f) => f.endsWith(".yml"))
      .flatMap((f) => Object.values((parse(readFileSync(join(ROOT, ".github/workflows", f), "utf8")) as { jobs: Record<string, { steps?: { run?: string; if?: string }[] }> }).jobs)
        .flatMap((j) => (j.steps ?? []).map((st) => ({ file: f, run: String(st.run ?? "").trim(), if: String(st.if ?? "") }))));
    const wrong: string[] = [];
    for (const s of SOURCES) for (const cmd of s.run.legacyGated ?? []) {
      const mine = steps.filter((st) => st.run.startsWith(cmd));
      if (!mine.length) wrong.push(`${s.id}: no workflow step runs "${cmd}"`);
      for (const st of mine) if (!/vars\.LEGACY_LEADS == 'on'/.test(st.if)) wrong.push(`${s.id}: "${st.run}" in ${st.file} runs without LEGACY_LEADS`);
    }
    expect(wrong).toEqual([]);
  });

  it("every cap a source names is declared in caps.ts", () => {
    expect(SOURCES.flatMap((s) => s.caps.filter((c) => !(c in CAPS)).map((c) => `${s.id}: ${c}`))).toEqual([]);
  });

  it("every run id the code records (tracked / feedRun) belongs to a source", () => {
    const scripts = readdirSync(join(ROOT, "scripts")).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(join(ROOT, "scripts", f), "utf8"));
    const ids = new Set<string>();
    for (const text of [...CODE.map((f) => f.text), ...scripts]) {
      for (const m of text.matchAll(/\b(?:tracked(?:<[^(]*>)?|feedRun)\(\s*["`]([^"`$]*)(\$\{)?/g)) ids.add(m[1]! + (m[2] ? "*" : ""));
    }
    expect(ids.size).toBeGreaterThan(10);
    const orphan = [...ids].filter((id) => id.endsWith("*")
      ? !SOURCES.some((s) => (s.runs ?? [s.id]).some((r) => r.startsWith(id.slice(0, -1))))
      : !SOURCES.some((s) => ownsRun(s, id)));
    expect(orphan).toEqual([]);
  });

  it("every watcher file belongs to a source (or is plumbing)", () => {
    const named = new Set(SOURCES.flatMap((s) => s.files));
    const orphan = readdirSync(join(ROOT, "packages/watchers/src"))
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !SHARED_WATCHER_FILES.includes(f) && !named.has(`packages/watchers/src/${f}`));
    expect(orphan).toEqual([]);
  });

  it("pack switches read booleans, enabled flags and plain values", () => {
    const p = { a: { enabled: false }, b: { on: true }, c: true, d: { e: [] } };
    expect(packSwitch(p, "a")).toBe(false);
    expect(packSwitch(p, "a.enabled")).toBe(false);
    expect(packSwitch(p, "b")).toBe(true);
    expect(packSwitch(p, "c")).toBe(true);
    expect(packSwitch(p, "d.e")).toBe(true);
    expect(packSwitch(p, "x.y")).toBeNull();
  });

  it("every pack switch exists in the fixture pack's loaded shape (its defaults included)", async () => {
    const pack = await loadFixturePack();
    const missing = SOURCES.filter((s) => s.pack && !s.pack.startsWith("opportunities.feeds.") && packSwitch(pack, s.pack.split(".").slice(0, 2).join(".")) === null).map((s) => `${s.id}: ${s.pack}`);
    expect(missing).toEqual([]);
  });
});
