import { describe, it, expect } from "vitest";
import { minutesLinks, consentItems, plantConsents, consentName, consentKind, dmy } from "./spcb.js";

// Synthetic minutes in the layout readPdf returns (items joined by spaces, pages by newlines): every name is made up.
const HEADER = "Sr. No. Application Unique Number Industry name and Address Decision on grant of consent Consent granted Up to Remarks / Discussion";
const page = (n: number) => `3 rd CAC Meeting of 2026-27 (Booklet No. 3) dtd. 12.10.2026 Page ${n} of 9`;
const MINUTES = [
  `MAHARASHTRA POLLUTION CONTROL BOARD Minutes of 3rd Consent Appraisal Committee Meeting ${page(1)}`,
  `${HEADER} 1 MPCB- CONSENT- 0000400001 M/s. Northwind Fine Chemicals Private LimitedPlot No. D-4, MIDC Kurkumbh APPROVED Consent to Establish for Expansion Commissio ning of unit or 5 years Committee noted that Industry has applied for expansion of organic chemicals from 120 MT/M to 300 MT/M with ETP of 80 CMD and a new 10 TPH boiler.`,
  `2 MPCB- CONSENT- 0000400002 M/s. Contoso Realty LLP, S. No. 12, Village Wakad APPROVED Consent to Establish Commissio ning of the Project Committee noted that Project Proponent has applied for building construction project on Total Plot Area of 20,000 SqMtrs.`,
  `3 MPCB- CONSENT- 0000400003 Fabrikam Castings Ltd, Gut No. 44, Chakan NOT APPROVED Consent to Establish ----- Committee noted that the unit has not provided an ETP. Earlier applied vide UAN MPCB-CONSENT-0000390001 which was refused.`,
  `${page(2)} ${HEADER} 4 MPCB- CONSENT- 0000400004 Tailspin Sugars Limited, A/P Wadgaon Approved 1 st Operate for expansion 30/09/2028 Committee noted that the PP has applied for 1st Consent to Operate for expansion of crushing from 5000 TCD to 7500 TCD and co-generation of 30 MW.`,
  `5 MPCB- CONSENT- 0000400005 Lucerne Polymers Pvt. Ltd., Plot A-9, Taloja MIDC APPROVED Renewal of Consent to Operate 31/12/2029 Committee noted that the PP has applied for renewal.`,
  `6 MPCB- CONSENT- 0000400006 City Care Hospital, Survey No 9, Nashik APPROVED Combined Consent to 1 st operate & BMW Authorization 31.12.2028 Committee noted the hospital has 120 beds.`,
  `7 MPCB- CONSENT- 0000400007 Adatum Cloud Data Centres Private Limited, Plot 3, Mahape APPROVED Consent to Establish Commissio ning of the project Committee noted that PP has applied for building construction of a data centre of 48 MW IT load with 40 DG sets.`,
].join("\n");

describe("consentItems", () => {
  const items = consentItems(MINUTES);
  it("finds each row by serial + application number, never a number quoted in remarks", () => {
    expect(items.map((x) => x.appNo)).toEqual(["0000400001", "0000400002", "0000400003", "0000400004", "0000400005", "0000400006", "0000400007"]);
  });
  it("reads the decision: NOT APPROVED is never an approval", () => {
    expect(items.find((x) => x.appNo === "0000400003")!.decision).toBe("not_approved");
    expect(items.find((x) => x.appNo === "0000400004")!.decision).toBe("approved");
  });
  it("drops page headers and repeated table headers from a row", () => {
    const x = items.find((i) => i.appNo === "0000400003")!;
    expect(x.text).not.toMatch(/Page \d+ of 9|Application Unique Number/);
    expect(x.text).not.toMatch(/Tailspin/);
  });
  it("keeps the row's remarks, the facts the fact-check quotes", () => {
    expect(items[0]!.text).toContain("ETP of 80 CMD and a new 10 TPH boiler");
  });
});

describe("plantConsents", () => {
  const keep = plantConsents(consentItems(MINUTES));
  it("keeps approved establish / first-operate consents of plants (data centres too)", () => {
    expect(keep.map((x) => x.name)).toEqual(["Northwind Fine Chemicals Private Limited", "Tailspin Sugars Limited", "Adatum Cloud Data Centres Private Limited"]);
    expect(keep.map((x) => x.kind)).toEqual(["establish_expansion", "first_operate", "establish"]);
  });
  it("drops building projects, refusals, renewals and hospital BMW consents", () => {
    const names = keep.map((x) => x.name).join("|");
    for (const n of ["Contoso", "Fabrikam", "Lucerne", "City Care"]) expect(names).not.toContain(n);
  });
});

describe("consentName", () => {
  it("drops M/s and cuts at the legal suffix, even one glued to the address", () => {
    expect(consentName("M/s. Northwind Fine Chemicals LimitedPlot No. D-4, MIDC")).toBe("Northwind Fine Chemicals Limited");
    expect(consentName("TAILSPIN SUGARS LTD246 A/P WADGAON")).toBe("TAILSPIN SUGARS LTD");
  });
  it("takes the unit after 'by M/s' in a project line", () => {
    expect(consentName("CTE for an industrial shed by M/s. Contoso Works LLP, Plot 7")).toBe("Contoso Works LLP");
  });
  it("without a legal suffix: the text before the address", () => {
    expect(consentName("Wadgaon Coal Mine. 43/1, 202 Village Khairi")).toBe("Wadgaon Coal Mine");
  });
});

describe("consentKind", () => {
  it("classifies establish, expansion and first operate, also when 'Consent to' is split off", () => {
    expect(consentKind("Consent to Establish")).toBe("establish");
    expect(consentKind("Establish for expansion")).toBe("establish_expansion");
    expect(consentKind("Consent to 1 st Operate")).toBe("first_operate");
    expect(consentKind("1st Consent to Operate for Expansion and amalgamation")).toBe("first_operate");
  });
  it("renewals, revalidations, part-operate and BMW consents are not events", () => {
    for (const c of ["Renewal of Consent to Operate", "Revalidation of Consent to Establish", "Consent to Operate (Part-V)", "Combined Consent to Establish and BMW Authorization"]) expect(consentKind(c)).toBeNull();
  });
});

describe("minutesLinks", () => {
  const html = `<table><tr><th>Date</th></tr>
    <tr><td headers="view-field-d-date-table-column">12/10/2026 </td><td headers="view-field-age-table-column"><a href="/files/agenda3.pdf">Agenda</a></td>
      <td headers="view-field-minutes-table-column"><a href="/files/minutes3.pdf">3rd CAC Meeting Minutes of 2026-27</a></td></tr>
    <tr><td headers="view-field-d-date-table-column">31/02/2026</td><td headers="view-field-minutes-table-column"><a href="/files/bad.pdf">x</a></td></tr></table>`;
  it("takes the minutes PDF and its meeting date, not the agenda; a row with an impossible date is skipped", () => {
    expect(minutesLinks(html, "https://board.example.gov.in/en/cac-meetings", "Consent Appraisal Committee")).toEqual([
      { committee: "Consent Appraisal Committee", date: "2026-10-12", title: "3rd CAC Meeting Minutes of 2026-27", url: "https://board.example.gov.in/files/minutes3.pdf" }]);
  });
  it("dmy", () => { expect(dmy("23.01.2026")).toBe("2026-01-23"); expect(dmy("2026")).toBeNull(); });
});
