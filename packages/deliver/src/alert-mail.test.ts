import { describe, it, expect } from "vitest";
import { googleAlertItems, viaOf } from "./alert-mail.js";
import { mailHtmlText } from "./tender-mail.js";
import { validateAlertMail } from "@tell/extract";

describe("alert emails", () => {
  it("a Google Alert's results: real article links and snippets, never the alert's own account links", () => {
    const html = `<a href="https://www.google.com/url?rct=j&amp;sa=t&amp;url=https://news.example/contoso-plant&amp;ct=ga&amp;usg=x">Contoso Steel to set up plant in Chakan</a><br>
      <div>The company will invest Rs 400 crore in the unit.</div>
      <a href="https://www.google.com/url?rct=j&amp;sa=t&amp;url=https://www.google.com/alerts/remove&amp;ct=ga">Flag as irrelevant</a><br>
      <a href="https://www.google.com/alerts/edit?x=1">Edit this alert</a>`;
    const items = googleAlertItems(mailHtmlText(html), new Date("2026-11-30T00:00:00Z"));
    expect(items).toEqual([{ kind: "news", title: "Contoso Steel to set up plant in Chakan", url: "https://news.example/contoso-plant", org: null, lines: ["The company will invest Rs 400 crore in the unit."], at: new Date("2026-11-30T00:00:00Z") }]);
  });
  it("names the sender in plain words", () => {
    expect(viaOf("Google Alerts <googlealerts-noreply@google.com>")).toBe("Google Alerts");
    expect(viaOf("LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>")).toBe("LinkedIn job alert");
  });
  it("other alerts: every value held to the email's words; a row without a title is no item", () => {
    const text = "Plant Head - greenfield unit\nFabrikam Foods\nSanand, Gujarat\nhttps://jobs.example/1";
    const raw = JSON.stringify({ items: [{ title: "Plant Head - greenfield unit", org: "Fabrikam Foods", place: "Sanand, Gujarat", detail: "invented line", url: "https://jobs.example/1" }, { title: "", org: "x", place: "", detail: "", url: "" }] });
    expect(validateAlertMail(raw, text)).toEqual([{ title: "Plant Head - greenfield unit", org: "Fabrikam Foods", place: "Sanand, Gujarat", detail: "", url: "https://jobs.example/1" }]);
  });
});
