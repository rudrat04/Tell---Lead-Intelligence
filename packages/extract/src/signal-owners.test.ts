import { describe, it, expect } from "vitest";
import { parseOwners } from "./signal-owners.js";
import { parseExplain, targetsEntity } from "./lead-explain.js";

describe("who owns the purchase", () => {
  const i = { company: "Contoso Pharma", happened: "Contoso Pharma will set up an oral solid plant in Ahmedabad", need: "granulators" };
  it("keeps specific titles, drops sales and bare seniority words, and a place only when the text names it", () => {
    expect(parseOwners(JSON.stringify({ department: "Plant engineering", titles: ["Head of Projects", "Sales Manager", "Manager", "Plant Head", "GM Procurement"], location: "Ahmedabad" }), i))
      .toEqual({ department: "Plant engineering", titles: ["Head of Projects", "Plant Head", "GM Procurement"], location: "Ahmedabad" });
    expect(parseOwners(JSON.stringify({ department: "x", titles: ["Head of Projects"], location: "Mumbai" }), i)?.location).toBeNull();
    expect(parseOwners(JSON.stringify({ department: "x", titles: ["Sales Head"], location: "" }), i)).toBeNull();
  });
});

describe("the lead explained", () => {
  const i = { company: "Northwind Solar", signal: "A power trader invited bids for a 3.45 MW rooftop project", entity: "Contoso Power", reasons: ["makes inverters"], opportunity: "Solar tender" };
  it("keeps short answers that use only the facts' numbers and promise nothing", () => {
    const ok = { why: "Northwind makes inverters, which the 3.45 MW rooftop project needs.", play: "Send Northwind this tender while bids are open and offer the system that finds these for them.", next: "Email Northwind's head of sales the tender link." };
    expect(parseExplain(JSON.stringify(ok), i)).toEqual(ok);
    expect(parseExplain(JSON.stringify({ ...ok, why: "A 12 MW order is coming." }), i)).toBeNull();
    expect(parseExplain(JSON.stringify({ ...ok, play: "They will win this for sure, guaranteed." }), i)).toBeNull();
    expect(parseExplain("not json", i)).toBeNull();
  });
  // Nov 30 2026: a recruiter's lead said "Approach TVS Motor's HR with a turnkey proposal": the lead's own sales move,
  // not yours. You reach the lead; the signal's company is only the reason to write.
  it("rejects a play or next step that sends you to the signal's company, and a play that doesn't name the lead", () => {
    const j = { company: "Fabrikam HR", signal: "Contoso Motor plans to hire 1,000 people in Tamil Nadu", entity: "Contoso Motor", reasons: ["bulk hiring"], opportunity: "Mass hiring" };
    const why = "Fabrikam runs bulk hiring projects, and Contoso Motor must fill 1,000 plant roles.";
    const good = { why, play: "Send Fabrikam the Contoso Motor hiring plan while it is early and offer the system that finds drives like it.", next: "Email Fabrikam's founder a note about Contoso Motor's 1,000-hire plan." };
    expect(parseExplain(JSON.stringify(good), j)).toEqual(good);
    expect(parseExplain(JSON.stringify({ ...good, play: "Approach Contoso Motor's HR leads in Tamil Nadu with a turnkey proposal for Fabrikam." }), j)).toBeNull();
    expect(parseExplain(JSON.stringify({ ...good, next: "Find the Contoso Motor talent acquisition contact on LinkedIn." }), j)).toBeNull();
    expect(parseExplain(JSON.stringify({ ...good, play: "Pitch a turnkey proposal for the 1,000-hire plan before vendors are picked." }), j)).toBeNull();
    expect(targetsEntity("Reach out to Contoso's talent head", "Contoso Motor Ltd", "Fabrikam HR")).toBe(true);
    expect(targetsEntity("Ask Fabrikam whether Contoso has picked a vendor", "Contoso Motor", "Fabrikam HR")).toBe(false);
    expect(targetsEntity("Email the founder about Contoso's plan", "Contoso Motor", "Fabrikam HR")).toBe(false);
  });
});
