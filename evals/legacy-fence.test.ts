/**
 * The legacy fence (PLAN-structure.md Phase 10). The company-as-lead digest (LEGACY_LEADS=on: digest, follow-ups,
 * same-day alerts, board discovery, the account watch, judged scoring, tuning, role gaps) lives in `legacy/` folders
 * inside its packages: deliver/src/legacy, intel/src/legacy, pipeline/src/legacy, watchers/src/legacy. Live code (the
 * opportunity path, shared providers, the live scripts) must not use it, so the legacy side can be changed, frozen or
 * deleted without touching what sends leads today. Code both sides use stays outside `legacy/`.
 *
 * Checked here: no file outside `legacy/` imports one inside it by path, and no live file or live script imports a name
 * that only a `legacy/` file defines (package indexes re-export everything, so a path check alone isn't enough).
 * Deleting legacy code is a separate, deliberate decision.
 */
import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
/** scripts that belong to the legacy digest (they may use legacy code) */
const LEGACY_SCRIPTS = new Set(["digest", "score", "tick", "smoke-tick", "alerts", "followups", "gigs", "watch", "discover-boards", "check-boards", "jsearch",
  "tune", "network", "drafts", "backfill-contacts", "sheet-rebuild", "plays-report", "freelist", "check-resolve", "measure-ats", "measure-india"]);

const walk = (dir: string, out: string[] = []): string[] => {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) { if (f !== "node_modules") walk(p, out); } else if (f.endsWith(".ts") && !f.endsWith(".test.ts")) out.push(p);
  }
  return out;
};
const pkgs = readdirSync(join(ROOT, "packages")).filter((p) => existsSync(join(ROOT, "packages", p, "src")));
const srcFiles = pkgs.flatMap((p) => walk(join(ROOT, "packages", p, "src")));
const isLegacy = (f: string) => f.includes("/src/legacy/");
const pkgOf = (f: string) => f.match(/\/packages\/([^/]+)\//)?.[1] ?? null;
const rel = (f: string) => relative(ROOT, f);

const DEF = /^export\s+(?:async\s+)?(?:function\*?|const|let|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;
const definedIn = (files: string[]) => { const m = new Map<string, Set<string>>(); for (const f of files) for (const x of readFileSync(f, "utf8").matchAll(DEF)) { const k = `${pkgOf(f)}:${x[1]}`; m.set(k, (m.get(k) ?? new Set()).add(f)); } return m; };
const legacyDefs = definedIn(srcFiles.filter(isLegacy)), liveDefs = definedIn(srcFiles.filter((f) => !isLegacy(f)));
/** names only a legacy file defines, per package */
const legacyOnly = new Set([...legacyDefs.keys()].filter((k) => !liveDefs.has(k)));

const IMPORTS = /(?:import|export)\s+(?:type\s+)?(\{[^}]*\}|\*\s+as\s+\w+|\w+)?\s*(?:from\s*)?"([^"]+)"|\{([^}]*)\}\s*=\s*await\s+import\(\s*"([^"]+)"\s*\)/g;
function imports(f: string): { spec: string; names: string[] }[] {
  const out: { spec: string; names: string[] }[] = [];
  for (const m of readFileSync(f, "utf8").matchAll(IMPORTS)) {
    const list = m[1] ?? (m[3] != null ? `{${m[3]}}` : ""), spec = m[2] ?? m[4]!;
    const names = list.startsWith("{") ? list.slice(1, -1).split(",").map((x) => x.replace(/\btype\s+/, "").split(/\s+as\s+|:/)[0]!.trim()).filter(Boolean) : [];
    out.push({ spec, names });
  }
  return out;
}

describe("legacy fence", () => {
  it("the legacy folders exist and hold the digest's own code", () => {
    const legacy = srcFiles.filter(isLegacy).map(rel);
    expect(legacy.length).toBeGreaterThan(15);
    expect(legacy).toContain("packages/deliver/src/legacy/digest.ts");
  });

  it("nothing outside legacy/ imports a legacy file by path", () => {
    const bad: string[] = [];
    for (const f of srcFiles.filter((x) => !isLegacy(x))) for (const { spec } of imports(f)) {
      if (!spec.startsWith(".")) continue;
      const target = normalize(join(dirname(f), spec));
      if (target.includes("/src/legacy/") && !f.endsWith("/src/index.ts")) bad.push(`${rel(f)} -> ${spec}`);
    }
    expect(bad).toEqual([]);
  });

  it("no live file or live script uses a name only legacy code defines", () => {
    const scripts = readdirSync(join(ROOT, "scripts")).filter((f) => f.endsWith(".ts") && !LEGACY_SCRIPTS.has(f.replace(/\.ts$/, ""))).map((f) => join(ROOT, "scripts", f));
    const bad: string[] = [];
    for (const f of [...srcFiles.filter((x) => !isLegacy(x) && !x.endsWith("/src/index.ts")), ...scripts]) for (const { spec, names } of imports(f)) {
      const pk = spec.match(/^@tell\/([^/]+)$/)?.[1];
      if (!pk) continue;
      for (const n of names) if (legacyOnly.has(`${pk}:${n}`)) bad.push(`${rel(f)} uses ${n} (${spec}, legacy only)`);
    }
    expect(bad).toEqual([]);
  });

  it("the check sees a live import of a legacy name (sanity)", () => {
    expect(legacyOnly.has("deliver:runDigest")).toBe(true);
    expect([...legacyOnly].length).toBeGreaterThan(20);
  });
});
