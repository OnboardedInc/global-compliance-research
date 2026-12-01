import { describe, expect, it } from "vitest";

import { makeEngine } from "../store/Engine.ts";
import { approveProposals, classifyLink, parseDolLaborOffices, parseIrsIndex, parseIrsStatePage, proposeCandidates } from "./stateDirectories.ts";

const IRS_INDEX = `<main><ul><li><a href="/businesses/small-businesses-self-employed/alabama">Alabama</a></li><li><a href="/businesses/small-businesses-self-employed/new-york">New York</a></li><li><a href="/x">Careers</a></li></ul></main>`;
const IRS_AL = `<main><ul>
<li><a href="https://www.alabama.gov/">Alabama state website</a></li>
<li><a href="https://www.revenue.alabama.gov/help-center-tabs/business-licenses-state-county/">Business licensing</a></li>
<li><a href="https://www.revenue.alabama.gov/businesses/">Alabama Department of Revenue - Businesses</a></li>
<li><a href="https://www.labor.alabama.gov/">State of Alabama Department of Labor</a></li>
<li><a href="https://labor.alabama.gov/NewHire">New-Hire Registry</a></li>
<li><a href="https://alison.legislature.state.al.us/">The Alabama Legislature - Legislative Resources</a></li>
<li><a href="https://www.sba.gov/district/alabama">Small Business Administration - Alabama</a></li>
</ul></main>`;
const DOL = `<table><tr><th>State</th><th>Name and Address</th><th>Phone</th><th>Websites</th></tr>
<tr><td>Alabama</td><td>Alabama Department of Labor 649 Monroe St</td><td>334</td><td><a href="http://www.labor.alabama.gov/">www.labor.alabama.gov</a></td></tr>
<tr><td>Guam</td><td>Guam DOL</td><td>1</td><td><a href="http://dol.guam.gov">dol.guam.gov</a></td></tr></table>`;

describe("state directory seeding", () => {
  it("reads the IRS index and a state page", () => {
    expect(parseIrsIndex(IRS_INDEX)).toEqual([
      { code: "AL", url: "https://www.irs.gov/businesses/small-businesses-self-employed/alabama" },
      { code: "NY", url: "https://www.irs.gov/businesses/small-businesses-self-employed/new-york" },
    ]);
    const c = parseIrsStatePage(IRS_AL, "AL", "https://www.irs.gov/x/alabama");
    expect(c.map((x) => `${x.kind}:${x.url}`).sort()).toEqual([
      "labor:https://www.labor.alabama.gov/",
      "legislature:https://alison.legislature.state.al.us/",
      "new_hire:https://labor.alabama.gov/NewHire",
      "revenue:https://www.revenue.alabama.gov/businesses/",
    ]);
  });

  it("reads the DOL table and ignores territories", () => {
    expect(parseDolLaborOffices(DOL).map((c) => `${c.code}:${c.name}:${c.url}`)).toEqual(["AL:Alabama labor office:http://www.labor.alabama.gov/"]);
  });

  it("classifies link words", () => {
    expect(classifyLink("Texas Workforce Commission - unemployment")).toBe("unemployment");
    expect(classifyLink("Department of Labor and Industry")).toBe("labor");
    expect(classifyLink("Comptroller of Public Accounts")).toBe("revenue");
    expect(classifyLink("Ohio Civil Rights Commission")).toBe("civil_rights");
  });

  it("proposes once per URL and approves under a person's name", () => {
    const engine = makeEngine(undefined);
    const cands = [...parseIrsStatePage(IRS_AL, "AL", "https://www.irs.gov/x/alabama"), ...parseDolLaborOffices(DOL)];
    expect(proposeCandidates(engine, cands)).toBe(4); // the DOL labor URL duplicates the IRS one
    expect(proposeCandidates(engine, cands)).toBe(0);
    expect(engine.sources.list({ status: "active" })).toHaveLength(0);
    expect(approveProposals(engine, { by: "mike", states: ["AL"], kinds: ["new_hire"] })).toBe(1);
    const src = engine.sources.list({ status: "active" })[0]!;
    expect(src).toMatchObject({ authority_id: "auth_us_al", domains: ["new_hire_reporting"] });
    expect(engine.ledger.verify().ok).toBe(true);
  });
});

describe("naming variants", () => {
  it("recognizes how states name their tax agencies and codes", () => {
    for (const w of ["State Tax Commission", "Department of Treasury - Business Taxes", "West Virginia Tax Division", "Office of State Tax Commissioner"]) expect(classifyLink(w)).toBe("revenue");
    for (const w of ["North Dakota Century Code", "Laws of New York", "Florida statutes", "Utah Code and Constitution", "Michigan Statutes and Codes"]) expect(classifyLink(w)).toBe("legislature");
    for (const w of ["Florida Administrative Code", "California Code of Regulations"]) expect(classifyLink(w)).toBe("regulations");
    expect(classifyLink("Department of Industrial Relations")).toBe("labor");
    expect(classifyLink("Department of Workforce Services")).toBe("labor");
    expect(classifyLink("Employment Development Department")).toBe("unemployment");
  });
});
