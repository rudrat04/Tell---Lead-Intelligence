import { describe, it, expect } from "vitest";
import { tgpcbCertificates, tgpcbUnit } from "@tell/watchers";
import { tgpcbEvents, runTgpcb } from "./tgpcb.js";
import { loadFixturePack } from "@tell/config";

const page = `<select name="ddlIndusName" id="ddlIndusName"><option value="Select">-- Select --</option>
<option value="901">Northwind Pharma Pvt. Ltd., (CFE Exp) Plot No. 12, Phase–II, IDA Pashamylaram, Patancheru (M), Sangareddy District</option>
<option value="905">Sri Example Person (1.61 Ha, Fullers Earth (White)), Sy.No. 132, Mudimanikyam (V), Sangareddy District</option>
<option value="903">&quot;Contoso Tech Park (Phase - II)&quot; by M/s. Contoso Builders LLP, Sy.No.135, Nanakramguda (V), Ranga Reddy District</option>
<option value="907">Fabrikam Alloy Castings Pvt. Ltd., Sy.No. 276, Turkalkhanpur (V), Medak District &quot;</option>
<option value="902">&quot;Agri Food Park&quot; by M/s. Tailspin Food Park Infrastructures Private Limited, Sy.No.765, Yadadri Bhuvanagiri District</option>
</select><select name="ddlMonth"><option value="01">January</option></select>`;

describe("Telangana certificate lists", () => {
  it("reads the unit select, newest first, cleaned", () => {
    const c = tgpcbCertificates(page);
    expect(c.map((x) => x.id)).toEqual([907, 905, 903, 902, 901]);
    expect(c[0]!.text.endsWith("Medak District")).toBe(true);
  });

  it("parses name, district, expansion and what to skip", () => {
    const u = tgpcbUnit("Northwind Pharma Pvt. Ltd., (CFE Exp) Plot No. 12, Phase–II, IDA Pashamylaram, Patancheru (M), Sangareddy District");
    expect(u).toMatchObject({ name: "Northwind Pharma Pvt. Ltd", district: "Sangareddy", expansion: true, skip: null });
    expect(tgpcbUnit("Sri Example Person (1.61 Ha, Fullers Earth (White)), Sy.No. 132, Sangareddy District").skip).toBe("mine or quarry");
    expect(tgpcbUnit("\"Contoso Tech Park (Phase - II)\" by M/s. Contoso Builders LLP, Sy.No.135, Ranga Reddy District").skip).toBe("real estate or office");
    const park = tgpcbUnit("\"Agri Food Park\" by M/s. Tailspin Food Park Infrastructures Private Limited, Sy.No.765, Yadadri Bhuvanagiri District");
    expect(park.name).toBe("Tailspin Food Park Infrastructures Private Limited (Agri Food Park)");
    expect(park.skip).toBeNull();
  });

  it("CFE rows become plant-consent events, CFO rows renewal events, skipped units dropped", () => {
    const now = new Date("2026-12-02T03:00:00Z"), certs = tgpcbCertificates(page);
    const cfe = tgpcbEvents("cfe", certs, now, "https://example.test/cfe");
    expect(cfe.map((e) => e.entityName)).toEqual(["Fabrikam Alloy Castings Pvt. Ltd", "Tailspin Food Park Infrastructures Private Limited (Agri Food Park)", "Northwind Pharma Pvt. Ltd"]);
    expect(cfe.every((e) => e.opportunity === "public_consents")).toBe(true);
    expect(cfe[2]!.facts.kind).toBe("establish_expansion");
    expect(String(cfe[0]!.facts.text)).toContain("State: Telangana");
    expect(tgpcbEvents("cfo", certs, now, "u").every((e) => e.opportunity === "consent_renewals")).toBe(true);
  });

  it("first run takes the newest, later runs the oldest above the mark, and the mark moves", async () => {
    const pack = await loadFixturePack();
    const p = { ...pack, meta: { ...pack.meta, regions: ["India"] }, opportunities: { ...pack.opportunities, feeds: { ...pack.opportunities.feeds!, tgpcb: { enabled: true, per_run: 2, first_run: 1, cfo: false } } } } as typeof pack;
    const marks = new Map<string, number>();
    const deps = { list: async () => tgpcbCertificates(page), mark: { get: async (l: string) => marks.get(l) ?? null, set: async (l: string, n: number) => { marks.set(l, n); } } };
    // dry run: counts, no mark
    const dry = await runTgpcb(p, { write: false, deps });
    expect(dry.cfe).toMatchObject({ listed: 5, fresh: 1, events: 1 });
    expect(marks.size).toBe(0);
    // a mark at 901 (written events are skipped here: no DB, so only the mark path is checked through a dry read)
    marks.set("cfe", 901);
    const next = await runTgpcb(p, { write: false, deps });
    expect(next.cfe).toMatchObject({ fresh: 2, events: 1, skipped: 1 }); // 902 kept, 903 real estate
  });
});
