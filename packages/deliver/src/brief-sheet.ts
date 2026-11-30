import { briefRows, type BriefResult } from "@tell/pipeline";
import { sheetsCall } from "./sheets.js";

/**
 * A brief's sample as its own Google Sheet (`pnpm brief <file> --sheet`): tab "Leads" (ranked, header frozen and bold,
 * text wrapped, column widths set) and tab "About" (who it's for, regions, how it was found, what isn't covered).
 * Written with Tell's Google token (drive.file: files Tell creates); values RAW, never parsed as formulas.
 */

const WIDTHS = [50, 70, 200, 90, 150, 320, 170, 320, 90, 220, 320, 360, 160];

/** The About tab's rows (pure; exported for tests). */
export function aboutRows(r: BriefResult): string[][] {
  const b = r.brief;
  return [["Sample leads for", b.client], ...(b.sells ? [["What they do", b.sells]] : []), ["Regions", b.regions.join(", ")], ["Priority areas", b.priority_areas.join(", ") || "-"],
    ["Window", `last ${b.days} days`], ["How it was found", `${r.counts.stored} stored signals and ${r.counts.headlines} headlines from ${r.counts.searches} searches; ${r.counts.checked} fact-checked against their articles; ${r.counts.kept} kept`],
    ["Fit score", "stage + what they will buy + priority area + recency + project size (brief's weights)"],
    ...b.not_covered.map((x, i) => [i ? "" : "Asked for, not covered by a free source", x]), ["Note", "Check every lead before you show it."]];
}

export async function createBriefSheet(title: string, r: BriefResult): Promise<{ spreadsheetId: string; url: string }> {
  const rows = briefRows(r), about = aboutRows(r);
  const created = await sheetsCall<{ spreadsheetId: string; spreadsheetUrl: string; sheets: { properties: { sheetId: number; title: string } }[] }>("", {
    method: "POST",
    body: JSON.stringify({ properties: { title }, sheets: [{ properties: { title: "Leads", gridProperties: { frozenRowCount: 1 } } }, { properties: { title: "About" } }] }),
  });
  const id = created.spreadsheetId, leads = created.sheets.find((s) => s.properties.title === "Leads")!.properties.sheetId;
  await sheetsCall(`/${id}/values:batchUpdate`, { method: "POST", body: JSON.stringify({ valueInputOption: "RAW", data: [{ range: "Leads!A1", values: rows }, { range: "About!A1", values: about }] }) });
  await sheetsCall(`/${id}:batchUpdate`, {
    method: "POST",
    body: JSON.stringify({ requests: [
      { repeatCell: { range: { sheetId: leads, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.93, green: 0.93, blue: 0.93 } } }, fields: "userEnteredFormat.textFormat.bold,userEnteredFormat.backgroundColor" } },
      { repeatCell: { range: { sheetId: leads, startRowIndex: 1 }, cell: { userEnteredFormat: { wrapStrategy: "WRAP", verticalAlignment: "TOP" } }, fields: "userEnteredFormat.wrapStrategy,userEnteredFormat.verticalAlignment" } },
      ...WIDTHS.map((px, i) => ({ updateDimensionProperties: { range: { sheetId: leads, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 }, properties: { pixelSize: px }, fields: "pixelSize" } })),
    ] }),
  });
  return { spreadsheetId: id, url: created.spreadsheetUrl };
}
