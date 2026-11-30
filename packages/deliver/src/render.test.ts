import { describe, it, expect } from "vitest";
import { loadFixturePack } from "@tell/config";
import type { ScoreRunResult } from "@tell/pipeline";
import type { AccountScore, Evidence } from "@tell/intel";
import { renderDigest, opener, leadSheetRow, describe as describeEvidence } from "./render.js";
import { LEAD_COLUMNS, storedRow, rowFor, emailCells } from "./sheets.js";
import { buildMime } from "./gmail.js";

const pack = await loadFixturePack();
const ev = (o: Partial<Evidence>): Evidence => ({ type: "core_role_open_45d", class: "implicit", ageDays: 0, current: true, openDays: 120, quote: "GTM Engineer", url: "https://jobs.example/1", ref: { kind: "job", id: "j1" }, ...o });
const score = (o: Partial<AccountScore> = {}): AccountScore => ({
  intent: 0.5, fit: 0.9, timing: 1, priority: 0.45, parts: { need: 20, fit: 9, timing: 10, buyer: 6 }, baseRate: 0.02, lane: "combined", eligible: true,
  evidence: [ev({})], drivers: [ev({}), ev({ type: "first_role", quote: "Founding <AE>", openDays: 5 })],
  plays: [{ id: "struggling_to_hire", title: "Struggling to hire ops", angle: "Bridge while they hire.", evidence: [ev({})] }], ...o,
});
const result = (leads: number): ScoreRunResult => ({
  configVersion: "example-gtm@abc", scored: 10, eligible: 9, playsMatched: 3, criticDropped: {}, belowMinScore: 0, factsCandidates: [], gapCandidates: [], playCandidates: [], judgeCandidates: [], personLeads: [],
  ranking: {
    leads: Array.from({ length: leads }, (_, i) => ({ account: { id: `a${i}`, domain: `acme${i}.com`, name: `Acme ${i}`, sizeBand: "2-10", region: "India", segment: "b2b" }, score: score(), incomplete: false, recentlyDelivered: false, newSinceDelivery: false })),
    watchlist: [], held: { incomplete: 0, recentlyDelivered: 0 },
  },
});
const health = { boardsChecked24h: 100, boardsTotal: 100, boardsFailing: 0, ticks24h: 48, tickErrors24h: 0, haikuTodayUsd: 0.01, haikuCapUsd: 0.5 };

describe("digest render", () => {
  it("writes 'why now' lines from evidence", () => {
    expect(describeEvidence(ev({}))).toBe('"GTM Engineer" open 4 months');
    expect(describeEvidence(ev({ type: "explicit_hire_request", quote: "need a HubSpot freelancer" }))).toBe('Asked for help: "need a HubSpot freelancer"');
  });
  it("subject names the top leads; html escapes scraped text; links cite evidence", () => {
    const e = renderDigest(result(3), pack, health, "2026-11-12");
    expect(e.subject).toBe("3 leads for 2026-11-12: Acme 0, Acme 1, Acme 2");
    expect(e.html).toContain("Founding &lt;AE&gt;");
    expect(e.html).not.toContain("Founding <AE>");
    expect(e.html).toContain('href="https://jobs.example/1"');
    expect(e.text).toContain("Angle: Bridge while they hire.");
  });
  it("never pads; flags a quiet schedule in health", () => {
    const e = renderDigest(result(0), pack, { ...health, ticks24h: 3 }, "2026-11-12");
    expect(e.subject).toBe("No new leads for 2026-11-12");
    expect(e.text).toContain("expected about 48: check the schedule");
  });
  it("warns only for free-tier limits; a spend cap reached is a quiet note", () => {
    const usage = [{ service: "serper", pct: 1 }, { service: "jsearch", pct: 0.9 }, { service: "neon_storage_gb", pct: 0.85 }];
    const e = renderDigest(result(0), pack, { ...health, usage }, "2026-11-12");
    expect(e.text).toContain("neon storage gb at 85% of the free tier (retention tightened)");
    expect(e.text).not.toContain("serper at");
    expect(e.text).not.toContain("jsearch");
    expect(e.text).toContain("serper cap reached");
  });
});

describe("people-first digest", () => {
  const contact = { person: { name: "Riya Sample", role: "Founder/CEO", linkedin: "https://linkedin.com/in/riya", source: "yc" }, persona: "Founder / CEO", note: "Founder / CEO" };
  it("opener names the person and the evidence", () => {
    expect(opener(contact, "Bluejay", ev({ openDays: 120 }))).toBe('Hi Riya, saw Bluejay has had a "GTM Engineer" role open for 4 months.');
    expect(opener(null, "Bluejay", ev({ type: "first_role", quote: "Founding AE" }))).toBe('Saw Bluejay is making a founding GTM hire ("Founding AE").');
  });
  it("leads are headed by the person, with links; subject names people", () => {
    const e = renderDigest(result(1), pack, health, "2026-11-12", new Map([["a0", contact]]));
    expect(e.subject).toBe("1 person to contact for 2026-11-12: Riya at Acme 0");
    expect(e.html).toContain("Riya Sample");
    expect(e.html).toContain('href="https://linkedin.com/in/riya"');
    expect(e.text).toContain("Opener: Hi Riya, saw Acme 0 has had");
  });
  it("says so when no contact is known", () => {
    expect(renderDigest(result(1), pack, health, "2026-11-12", new Map()).text).toContain("no contact found yet");
  });
});

describe("freelance gigs section", () => {
  it("lists gigs with apply links and source attribution (Remote OK / Himalayas terms)", () => {
    const gig = { id: "g1", source: "himalayas", title: "Fractional RevOps Lead", company: "Acme", url: "https://himalayas.app/companies/acme/jobs/x", applyUrl: "https://himalayas.app/companies/acme/jobs/x/apply", employmentType: "Contractor", location: "Worldwide", postedAt: null };
    const e = renderDigest(result(1), pack, health, "2026-11-12", undefined, [gig]);
    expect(e.subject).toContain("+ 1 gig");
    expect(e.html).toContain('href="https://himalayas.app/companies/acme/jobs/x/apply"');
    expect(e.html).toContain('via <a href="https://himalayas.app/companies/acme/jobs/x"');
    expect(e.text).toContain("via Himalayas");
  });
});

describe("sheet row", () => {
  it("is keyed by column name, leaves your columns empty, names the person; email cells hold the address only", () => {
    const contact = { person: { name: "Riya Sample", role: "Founder/CEO", linkedin: "https://linkedin.com/in/riya", source: "yc" }, persona: "Founder / CEO", note: "" };
    const row = leadSheetRow(result(1).ranking.leads[0]!, contact, "2026-11-13");
    expect(Object.keys(row).every((k) => (LEAD_COLUMNS as readonly string[]).includes(k))).toBe(true);
    expect(row["Email draft"]).toBe(""); // no analyst draft: the email cell stays empty, never a generic template
    expect(row.Signals).not.toBe(""); // every lead has at least one
    expect(row["LinkedIn message"]).toBe(""); // empty without a checked draft
    expect(row.Timing).toBe(""); // only with the pack calendar
    expect(row["Enrich email"]).toBe(""); // only with a find-email link
    expect(row.Score).toMatch(/^\d+$/);
    expect(row["ICP fit" as never]).toBeUndefined(); // one score only (the judged one in judged mode)
    expect(row.LinkedIn).toBe("https://linkedin.com/in/riya");
    expect(row.Email).toBeUndefined(); // no address known: empty, not a guess
    const timed = leadSheetRow(result(1).ranking.leads[0]!, contact, "2026-11-13", undefined, "", undefined, pack.icp.calendar, "https://w.test/e?d=x&s=y");
    expect(timed.Timing).toMatch(/^(Message now|Good time|Can wait)/); // the separate "good time to message" label
    expect(timed["Enrich email"]).toBe("https://w.test/e?d=x&s=y"); // a link until clicked
    const seen = { ...contact, person: { ...contact.person, email: { address: "riya@acme.test", status: "observed" as const, note: "" } } };
    expect(leadSheetRow(result(1).ranking.leads[0]!, seen, "2026-11-13")).toMatchObject({ Email: "riya@acme.test", Verified: "yes", Risky: "no", "Catch-all": "unknown" });
    expect(row.Person).toBe("Riya Sample");
    expect(row.Opener).toContain("Hi Riya");
    expect([row.Label, row.Reason, row.Outcome, row.Notes]).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("old positional rows convert by name: Profile splits into Email / LinkedIn / Verified / Risky, Priority becomes Score", () => {
    const old = ["2026-11-10", "Riya Sample", "CEO", "riya@acme.test (likely)\nhttps://linkedin.com/in/riya", "Acme", "https://acme.test", "11-50", "b2b", "India",
      "Play", "why", "Hi Riya", "angle", "72", "good", "", "", "", "draft", "sig", "li", "Good time", ""];
    expect(storedRow(old)).toMatchObject({ Person: "Riya Sample", Company: "Acme", Score: "72", Label: "good", Email: "riya@acme.test", Verified: "no", Risky: "no", LinkedIn: "https://linkedin.com/in/riya", Timing: "Good time" });
    expect(rowFor(["Company", "My column", "ID", "Email"], storedRow(old), "id-1")).toEqual(["Acme", "", "id-1", "riya@acme.test"]);
    expect(emailCells("x@acme.test", "invalid")).toMatchObject({ Verified: "no", Risky: "yes" });
  });
});


describe("non-hiring signal wording", () => {
  const c = { person: { name: "Riya S", role: "CEO", source: "yc" }, persona: "Founder / CEO", note: "" };
  it.each([
    [ev({ type: "funding_raise", quote: "Acme lands $3M seed" }), 'Hi Riya, congrats on the raise ("Acme lands $3M seed").'],
    [ev({ type: "cta_sales_led", quote: 'Homepage now says "Book a demo" (was self-serve)' }), 'Hi Riya, saw Acme just switched its site to sales-led ("Book a demo" (was self-serve)).'],
    [ev({ type: "gtm_tool_added", quote: "Added HubSpot (website)" }), "Hi Riya, saw Acme just added HubSpot."],
    [ev({ type: "stack_sprawl", quote: "5 GTM tools: HubSpot, Intercom, Segment, Apollo, Calendly" }), "Hi Riya, noticed Acme runs 5 GTM tools."],
  ])("%#", (e, want) => expect(opener(c, "Acme", e)).toBe(want));
});

describe("people beyond founders", () => {
  it("names people found for other personas; no persona search links once someone is named", () => {
    const contact = {
      person: { name: "Riya S", role: "Founder/CEO", source: "yc" }, persona: "Founder / CEO", note: "",
      others: [{ persona: "RevOps lead", person: { name: "Jane Doe", role: "Head of Revenue Operations at Acme 0", linkedin: "https://www.linkedin.com/in/jane", source: "exa" } }],
    };
    const e = renderDigest(result(1), pack, health, "2026-11-13", new Map([["a0", contact]]));
    expect(e.html).toContain('<a href="https://www.linkedin.com/in/jane"');
    expect(e.text).toContain("Also: Jane Doe, Head of Revenue Operations at Acme 0");
    expect(e.text).not.toContain("Search ");
    // without a named contact, the search links are the way in
    expect(renderDigest(result(1), pack, health, "2026-11-13", new Map()).text).toContain("Search ");
  });
});

describe("MIME", () => {
  it("builds a multipart message with encoded non-ASCII headers", () => {
    const m = buildMime({ from: "a@x.com", fromName: "Lead digest", to: "b@y.com", subject: "Leads — today", html: "<b>hi</b>", text: "hi" }, "BOUND");
    expect(m).toContain('Content-Type: multipart/alternative; boundary="BOUND"');
    expect(m).toMatch(/Subject: =\?UTF-8\?B\?.+\?=/);
    expect(m).toContain("--BOUND--");
  });
});

describe("analyst notes in the digest", () => {
  it("uses the analyst opener with a code-written greeting, else falls back", async () => {
    const { leadOpener } = await import("./render.js");
    const c = { person: { name: "Ravi Tannery", role: "CEO", source: "yc" }, persona: "Founder", note: "" };
    const n = { hypothesis: "h", angle: "a", opener: "Saw the founding AE role.", counterEvidence: null, confidence: 0.6 };
    expect(leadOpener(c, "Tanmark", undefined, n)).toBe("Hi Ravi, saw the founding AE role.");
    expect(leadOpener(null, "Tanmark", undefined, n)).toBe("Saw the founding AE role.");
    expect(leadOpener(c, "Tanmark", undefined, undefined)).toBeNull();
    expect(leadOpener(c, "Tanmark", undefined, { ...n, opener: "I saw Tanmark is hiring." })).toBe("Hi Ravi, I saw Tanmark is hiring.");
    expect(leadOpener(c, "Tanmark", undefined, { ...n, opener: "Tanmark's AE role caught my eye." })).toBe("Hi Ravi, Tanmark's AE role caught my eye.");
  });
});

describe("email draft", () => {
  it("builds subject, code-written greeting, body and signature", async () => {
    const { emailDraft } = await import("./render.js");
    const c = { person: { name: "Ravi Tannery", role: "CEO", source: "yc" }, persona: "Founder", note: "" };
    const n = { hypothesis: "h", angle: "a", opener: "o", counterEvidence: null, confidence: 0.6, email: { subject: "your founding AE role", body: "Saw the role.\n\nI set up the system.\n\nWorth a call?" } };
    expect(emailDraft(c, n, "Sam\nexample.test")).toBe("Subject: your founding AE role\n\nHi Ravi,\n\nSaw the role.\n\nI set up the system.\n\nWorth a call?\n\nSam\nexample.test");
    expect(emailDraft(c, { ...n, email: null })).toBe("");
  });
});

describe("safeHref", () => {
  it("keeps http(s) and mailto links, blocks script and data URLs from scraped pages", async () => {
    const { safeHref } = await import("./render.js");
    expect(safeHref("https://example.test/a?b=1&c=2")).toBe("https://example.test/a?b=1&amp;c=2");
    expect(safeHref("mailto:jo@example.test")).toBe("mailto:jo@example.test");
    expect(safeHref("javascript:alert(1)")).toBe("#");
    expect(safeHref(" data:text/html,x")).toBe("#");
    expect(safeHref(null)).toBe("#");
  });
});

describe("one-tap label buttons", () => {
  it("appear only when links are passed (real sends)", () => {
    const links = new Map([["a0", { good: "https://w.test/l?v=good", bad: "https://w.test/l?v=bad" }]]);
    expect(renderDigest(result(1), pack, health, "2026-11-14", undefined, [], undefined, links).html).toContain("👍&nbsp; Good");
    expect(renderDigest(result(1), pack, health, "2026-11-14").html).not.toContain("👍&nbsp; Good");
  });
});

describe("Signals column", () => {
  it("lists each signal type once with a count, in a fixed order", async () => {
    const { signalSummary } = await import("./render.js");
    const e = (type: string) => ({ type, class: "x", ageDays: 1, current: false, quote: "q", url: "https://x.test", ref: { kind: "signal" as const, id: "1" } });
    expect(signalSummary([e("funding_raise"), e("adjacent_role_open"), e("adjacent_role_open"), e("core_role_open_45d")])).toBe("Core role open 45+ days, Sales/marketing hiring ×2, Recently raised");
  });
});

import { quoteDollars } from "./legacy/alerts.js";
describe("alerts: contract size from the quote", () => {
  it("reads $K / $M / $B", () => {
    expect(quoteDollars("Northwind's $5.2M contract ends")).toBe(5_200_000);
    expect(quoteDollars("a $1.1B award")).toBe(1_100_000_000);
    expect(quoteDollars("no money here")).toBe(0);
  });
  it("touch back: past leads with a new fact get their own section, apart from today's list", () => {
    const t = { company: "Northwind Labs", domain: "northwind.test", person: "Asha Rao", daysSince: 23, fact: "Now hiring: Head of Sales", url: "https://jobs.example/9", drafted: true };
    const e = renderDigest(result(1), pack, health, "2026-11-21", undefined, [], undefined, undefined, [], [t]);
    expect(e.html).toContain("Touch back: new since you saw them (1)");
    expect(e.html).toContain("follow-up draft in the Sheet");
    expect(e.text).toContain("Northwind Labs (Asha Rao), sent 23 days ago: Now hiring: Head of Sales");
    expect(renderDigest(result(1), pack, health, "2026-11-21").text).not.toContain("TOUCH BACK");
  });
  it("Sheet row says what the company does", () => {
    const l = { ...result(1).ranking.leads[0]!, account: { ...result(1).ranking.leads[0]!.account, description: "Makes payroll software for clinics." } };
    expect(leadSheetRow(l, null, "2026-11-21")["What they do"]).toBe("Makes payroll software for clinics.");
  });
});
