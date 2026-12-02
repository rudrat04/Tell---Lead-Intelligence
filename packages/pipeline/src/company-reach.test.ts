import { describe, expect, it } from "vitest";
import { loadFixturePack } from "@tell/config";
import { parseProfileHit, profilePeople, pickInbox, normPhone, extractPhones, reachText, peopleQuery } from "./company-reach.js";

describe("LinkedIn result titles", () => {
  it("reads name, role and company from a profile title", () => {
    expect(parseProfileHit({ title: "Ravi Sample - Managing Director - Contoso Solar Pvt Ltd | LinkedIn", link: "https://in.linkedin.com/in/ravi-sample-12?trk=x" }))
      .toEqual({ name: "Ravi Sample", role: "Managing Director", company: "Contoso Solar Pvt Ltd", linkedin: "https://in.linkedin.com/in/ravi-sample-12" });
  });
  it("is no person for posts, company pages or job titles", () => {
    expect(parseProfileHit({ title: "Contoso Solar - LinkedIn", link: "https://www.linkedin.com/company/contoso" })).toBeNull();
    expect(parseProfileHit({ title: "Solar Jobs - Hiring - Contoso", link: "https://www.linkedin.com/in/x" })).toBeNull();
    expect(parseProfileHit({ title: "Ravi Sample", link: "https://www.linkedin.com/in/x" })).toBeNull();
  });
  it("keeps only this company's people in a buyer's title", async () => {
    const pack = await loadFixturePack();
    const title = pack.icp.personas[0]!.title;
    const hits = [
      { title: `Ravi Sample - ${title} - Contoso Solar | LinkedIn`, link: "https://www.linkedin.com/in/ravi" },
      { title: `Asha Example - ${title} - Fabrikam Steel | LinkedIn`, link: "https://www.linkedin.com/in/asha" },
      { title: "Jo Test - Intern - Contoso Solar | LinkedIn", link: "https://www.linkedin.com/in/jo" },
    ];
    const got = profilePeople(hits, "Contoso Solar Private Limited", pack);
    expect(got.map((p) => p.name)).toEqual(["Ravi Sample"]);
  });
  it("quotes the company in the query", () => expect(peopleQuery('Contoso "Solar"')).toMatch(/^"Contoso Solar" \(director OR/));
  it("uses the pack's titles when it sets them", () => expect(peopleQuery("Contoso Solar", '"head of sales" OR "VP sales"')).toBe('"Contoso Solar" ("head of sales" OR "VP sales") site:linkedin.com/in'));
});

describe("company inbox and phone", () => {
  it("prefers sales / enquiry over info, on the company's domain only", () => {
    expect(pickInbox(["info@contoso.test", "sales@contoso.test", "ravi@contoso.test"], "contoso.test")).toBe("sales@contoso.test");
    expect(pickInbox(["sales@gmail.com", "ravi@contoso.test"], "contoso.test")).toBeNull();
  });
  it("normalises Indian numbers and refuses digit runs that aren't phones", () => {
    expect(normPhone("+91-98200 12345")).toBe("+91 98200 12345");
    expect(normPhone("022 2345 6789")).toBe("+91 2223456789");
    expect(normPhone("1800-123-4567")).toBe("1800 1234567");
    expect(normPhone("400001")).toBeNull(); // PIN code
    expect(normPhone("27AAPFU0939F1ZV")).toBeNull(); // GSTIN
  });
  it("reads tel: links and labelled numbers, never a bare id", () => {
    const html = `<a href="tel:+919820012345">Call</a><p>CIN: U74999MH2016PTC123456 · GSTIN 27AAPFU0939F1ZV · Pin 400001</p><p>Phone: 022-2345 6789</p>`;
    expect(extractPhones(html)).toEqual(["+91 98200 12345", "+91 2223456789"]);
    expect(extractPhones("<p>Order no 9820012345678</p>")).toEqual([]);
  });
  it("says where a Maps phone came from", () => {
    expect(reachText({ email: "sales@contoso.test", emailUrl: null, phone: "+91 98200 12345", phoneSource: "maps" })).toBe("sales@contoso.test · +91 98200 12345 (Google Maps)");
    expect(reachText(null)).toBe("");
  });
});
