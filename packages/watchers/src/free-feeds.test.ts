import { describe, it, expect } from "vitest";
import { letterRows, parseLetter, drugLetter, cpppRows, cpppDay } from "./index.js";

const LIST = `<table id="datatable"><tbody>
<tr><td><time datetime="2026-11-24T05:00:00Z">11/24/2026</time></td><td><time datetime="2026-11-18T05:00:00Z">11/18/2026</time></td>
<td><a href="/inspections-compliance-enforcement-and-criminal-investigations/warning-letters/contoso-pharma-limited-1-11182026">Contoso Pharma Limited</a></td>
<td>Center for Drug Evaluation and Research (CDER)</td><td>CGMP/Finished Pharmaceuticals/Adulterated</td><td></td><td></td><td></td></tr>
<tr><td><time datetime="2026-11-17T15:00:00Z">11/17/2026</time></td><td><time datetime="2026-05-22T04:00:00Z">05/22/2026</time></td>
<td><a href="/inspections-compliance-enforcement-and-criminal-investigations/warning-letters/fabrikam-vapes-2-05222026">fabrikam-vapes.example</a></td>
<td>Center for Tobacco Products</td><td>Family Smoking Prevention and Tobacco Control Act/Adulterated</td><td></td><td></td><td></td></tr>
</tbody></table>`;

const LETTER = `<article>
WARNING LETTER
Contoso Pharma Limited
MARCS-CMS 1 — November 18, 2026
Product:
Drugs
Recipient Name
Dr. Ada Example
Recipient Title
Chief Executive Officer
Contoso Pharma Limited
Plot 12, Industrial Estate
Village Northwind
396210
Gujarat
India
(b)(4)
Issuing Office:
Center for Drug Evaluation and Research (CDER)
United States
November 18, 2026
WARNING LETTER
Reference number: 320-27-99
This warning letter advises you of significant violations observed during an inspection of your facility.
</article>`;

describe("FDA warning letters", () => {
  it("reads the listing's rows and keeps drug letters", () => {
    const rows = letterRows(LIST);
    expect(rows.map((r) => [r.company, r.issued, r.posted])).toEqual([["Contoso Pharma Limited", "2026-11-18", "2026-11-24"], ["fabrikam-vapes.example", "2026-05-22", "2026-11-17"]]);
    expect(rows[0]!.url).toBe("https://www.fda.gov/inspections-compliance-enforcement-and-criminal-investigations/warning-letters/contoso-pharma-limited-1-11182026");
    expect(rows.filter(drugLetter).map((r) => r.company)).toEqual(["Contoso Pharma Limited"]);
  });
  it("reads the recipient, the address with its country, the date and the letter's own text", () => {
    const l = parseLetter(LETTER, "Contoso Pharma Limited")!;
    expect(l).toMatchObject({ recipient: "Dr. Ada Example", recipientTitle: "Chief Executive Officer", country: "India", issued: "2026-11-18", product: "Drugs" });
    expect(l.address).toEqual(["Contoso Pharma Limited", "Plot 12, Industrial Estate", "Village Northwind", "396210", "Gujarat", "India"]);
    expect(l.text).toMatch(/^WARNING LETTER\nReference number: 320-27-99/);
    expect(parseLetter("<article>Close-out letter</article>", "x")).toBeNull();
  });
});

describe("CPPP tenders on GeM", () => {
  it("reads dates, title, reference, body and the tender's own link", () => {
    const html = `<table class="table"><tbody><tr><td>07-December-2026 03:00:00 PM</td><td>30-November-2026 09:00:00 AM</td><td> 24-October-2026 09:00:00 AM</td>
      <td><a href='https://etenders.example/app?tnid=1'>Construction of 33 kV substation at Contoso Industrial Area</a>/NW/CO/2026/16/2026_NWPC_1_1</td>
      <td>Northwind Power Corporation||Corporate Office</td><td> N/A</td><td></td><td> N/A </td></tr>
      <tr><td colspan="8">No Result Found</td></tr></tbody></table>`;
    expect(cpppRows(html)).toEqual([{ closing: "2026-12-07", opening: "2026-11-30", published: "2026-10-24", title: "Construction of 33 kV substation at Contoso Industrial Area",
      ref: "NW/CO/2026/16/2026_NWPC_1_1", org: "Northwind Power Corporation, Corporate Office", url: "https://etenders.example/app?tnid=1" }]);
    expect(cpppDay("5-June-2027 11:00:00 AM")).toBe("2027-06-05");
    expect(cpppDay("soon")).toBeNull();
  });
});

import { countryAlerts, alertFirms } from "./index.js";
describe("FDA import alerts", () => {
  it("reads a country's alerts and the firms an alert lists under that country, with the date each was added", () => {
    const country = `<table><tr><td>66-40</td><td>DWPE</td><td>11/25/2026</td><td><a href="importalert_189.html">"Drugs From Firms Which Have Not Met Drug GMPs"</a></td></tr></table>`;
    expect(countryAlerts(country)).toEqual([{ number: "66-40", title: "Drugs From Firms Which Have Not Met Drug GMPs", published: "2026-11-25", url: "https://www.accessdata.fda.gov/cms_ia/importalert_189.html" }]);
    const alert = `<h4>CHINA</h4><div class="div-info"><div class="div-name floatleft">Litware Chem</div><div class="div-name floatright">Date Published : 01/02/2026</div><div class="clear">Shanghai CHINA</div></div>
      <h4>INDIA</h4><div class="div-info"><div class="div-name floatleft">Contoso Pharma Private Limited </div><div class="div-name floatright">Date Published : 11/20/2026</div><div class="clear">Plot 4, Vapi, Gujarat INDIA</div></div>`;
    expect(alertFirms(alert, "India")).toEqual([{ name: "Contoso Pharma Private Limited", added: "2026-11-20", address: "Plot 4, Vapi, Gujarat INDIA", country: "India", problems: "" }]);
  });
});
