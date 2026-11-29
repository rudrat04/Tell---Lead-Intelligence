import { describe, it, expect } from "vitest";
import { noticePdfLinks } from "./article.js";

describe("tender notice PDFs an article links to", () => {
  it("takes PDF links that name a tender or notice, NIT / RFP first, and skips brochures", () => {
    const html = `<article><p>Read more.</p>
      <a href="/files/annual-report-2026.pdf">Annual report</a>
      <a href="https://power.example/docs/BESS_tender_document.pdf">Tender document</a>
      <a href="docs/NIT-2026-14.pdf">Download</a>
      <a href="https://power.example/page.html">Tender page</a>
      <a href="mailto:x@power.example">mail</a></article>`;
    expect(noticePdfLinks(html, "https://news.example/story")).toEqual(["https://news.example/docs/NIT-2026-14.pdf", "https://power.example/docs/BESS_tender_document.pdf"]);
  });
});
