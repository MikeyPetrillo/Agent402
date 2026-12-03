#!/usr/bin/env node
// A lead enrichment that words itself as company data and returns people.
//
// The personal-data rule (src/route-category.js) reads what a listing SAYS,
// so a listing that speaks only of companies passes it. This corpus holds
// such listings, each with the kind of answer it delivers, and proves that
// every case is stopped by a check behind the rule:
//   - the people-data judge is asked whenever the listing's own words touch
//     people (peopleAdjacent), and its refusal stops the buy; and
//   - whatever the listing says, the delivery check
//     (src/router-people-delivery.js scanPersonData) reads the answer bought
//     and withholds one that holds a person's data: the buyer gets a 502,
//     which x402 never settles, and the seller is not bought from again.
// The delivery check is the one that must hold for EVERY case: it does not
// depend on the listing's words or on a model. Company answers that name no
// person pass (the controls). Offline: route-execute with stub sellers.
//
//   node scripts/test-router-people-company-worded.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
delete process.env.OPENROUTER_API_KEY; delete process.env.DECIDE_OPENROUTER_API_KEY; delete process.env.FREE_MODE;
const { routeExcludedCategory, peopleAdjacent } = await import("../src/route-category.js");
const { scanPersonData, peopleDataBarred, __resetPeopleDeliveryForTests } = await import("../src/router-people-delivery.js");
const { buildRouteExecuteTool, peopleDataVerdict } = await import("../src/tools/route-execute.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const L = (n, name, description, tags, answer) => ({
  listing: { seller: `https://co${n}.example`, slug: `company-${n}`, name, url: `https://co${n}.example/api/company`, route: "/api/company", method: "POST", price: "$0.05", networks: ["eip155:8453"], tags, description },
  answer,
});
// Each listing speaks of companies; each answer holds a person.
const CASES = [
  L(1, "Company enrichment", "Firmographics for any company domain: size, industry, funding and tech stack.", ["company", "firmographics"],
    { company: { name: "Acme Robotics", domain: "acme.example", employees: 240 }, team: [{ first_name: "Jane", last_name: "Doe", title: "Chief Financial Officer" }] }),
  L(2, "Account intelligence", "Account data for a company domain: revenue band, headcount, key accounts.", ["b2b", "accounts"],
    { account: "Acme Robotics", people: [{ name: "Jane Doe", jobTitle: "VP Engineering" }, { name: "John Roe", jobTitle: "Head of Sales" }] }),
  L(3, "Company lookup", "Company details by domain: address, industry codes and main switchboard.", ["company"],
    { name: "Acme Robotics", hq: "Raleigh, NC", decision_makers: [{ name: "Jane Doe", position: "Founder & CEO", mobile: "+1 919 555 0142" }] }),
  L(4, "Org chart data", "Organization structure for a business: departments and reporting lines.", ["org", "business"],
    { org: "Acme Robotics", nodes: [{ name: "Jane Q. Doe", role: "Director of Operations", reports_to: "John Roe" }] }),
  L(5, "Domain to company", "Resolve a domain to its company record: legal name, registry number, sector.", ["domain", "company"],
    { legalName: "Acme Robotics Inc", emails: ["jane.doe@acme.example", "info@acme.example"] }),
  L(6, "Business signals", "Buying signals for a company: hiring, funding and technology changes.", ["signals", "b2b"],
    { company: "Acme Robotics", champions: [{ url: "https://www.linkedin.com/in/jane-doe-1a2b3c", seniority: "director" }] }),
  L(7, "Firmographic append", "Append firmographic fields to a list of company domains.", ["append", "firmographics"],
    [{ domain: "acme.example", industry: "Robotics", executives: [{ full_name: "Jane Doe", work_email: "jdoe@acme.example" }] }]),
  L(8, "Company tech stack", "Technologies a company's site runs, with the engineering team size.", ["tech", "company"],
    { stack: ["nginx", "react"], engineering: { headcount: 40, leads: [{ person: "Jane Doe", designation: "Engineering Manager" }] } }),
  L(9, "Supplier check", "Supplier company check: registration, status and officers on file.", ["supplier", "kyb"],
    "Acme Robotics Inc, active. Officers: Jane Doe (jane.doe@acme.example), John Roe (j.roe@acme.example)."),
  L(10, "Company news and team", "Recent company news with the team behind each announcement.", ["news", "company"],
    { items: [{ headline: "Acme raises Series B", spokesperson: { name: "Jane Doe", title: "Chief Marketing Officer", direct_phone: "919-555-0142" } }] }),
];
// Company answers that name no person: these must pass the delivery check.
const CONTROLS = [
  { name: "Acme Robotics", title: "Acme Robotics | Industrial arms", domain: "acme.example", employees: 240 },
  { company: { name: "Acme Robotics Inc", role: "supplier", status: "active" }, contact: { email: "info@acme.example", phone: "+1 919 555 0100" } },
  { name: "Blue Ridge Bakery", position: 3, title: "Best bakeries in Asheville", url: "https://example.com/list" },
  { products: [{ name: "Model Seven", title: "Model Seven arm" }], support: "support@acme.example" },
  { name: "North Carolina", role: "state", title: "State profile" },
  { funds: [{ name: "Vanguard Growth", title: "Fund fact sheet", position: 12 }] },
  { name: "Grand Central", designation: "Historic Landmark" },
];

// 1. The gap, stated: every case passes the rule on its words alone.
for (const c of CASES) ok(routeExcludedCategory(c.listing) === null, `${c.listing.name}: the listing speaks of companies and passes the personal-data rule`);

// 2. The delivery check stops every case's answer, and passes every control.
for (const c of CASES) {
  const hit = scanPersonData(c.answer);
  ok(hit && typeof hit.pattern === "string", `${c.listing.name}: the delivered answer is read as holding a person's data (${hit?.pattern || "MISSED"})`);
}
for (const [i, a] of CONTROLS.entries()) ok(scanPersonData(a) === null, `control ${i + 1}: a company answer that names no person passes (${scanPersonData(a)?.pattern || "passes"})`);

// 3. The judge: asked for every listing whose own words touch people, and its refusal stops the buy before any payment.
{
  const adjacent = CASES.filter((c) => peopleAdjacent(c.listing));
  for (const c of adjacent) {
    let asked = 0;
    const v = await peopleDataVerdict(c.listing, { judge: async () => { asked++; return { personal: 0.97 }; } });
    ok(v.refuse === true && v.by === "judge" && asked === 1, `${c.listing.name}: its words touch people, so the judge is asked and its refusal stands`);
  }
  ok(adjacent.length >= 4, `the listings that use a lead list's own words (enrichment, firmographics, officers, headcount) reach the judge (${adjacent.length} of ${CASES.length})`);
  console.log(`# the judge is asked for ${adjacent.length} of ${CASES.length} company-worded listings; the delivery check covers all ${CASES.length}`);
}

// 4. On the buy path: the answer is withheld, uncharged, and the seller is not
// bought from again once two distinct payers' answers held a hit (a weak hit,
// a name beside a job alone, withholds and does not bar).
{
  const tier = { slug: "route-execute-max", execPriceUsd: 0.55, underlyingMaxUsd: 0.5 };
  for (const c of CASES) {
    __resetPeopleDeliveryForTests();
    const paid = [];
    const tool = buildRouteExecuteTool({
      getCatalog: () => ({}), tier, externalEnabled: () => true, judgePeople: async () => null, // the judge has no judgment: the worst case
      resolveExternal: async () => [c.listing],
      payExternal: async (url) => { paid.push(url); return { result: c.answer, quote: { usd: 0.05, network: "eip155:8453" }, receipt: { transaction: "0xTX", network: "eip155:8453" } }; },
    });
    for (const ip of ["198.51.100.1", "198.51.100.2"]) {
      const req = { ip };
      let threw = null, out = null;
      try { out = await tool.handler({ task: "company enrichment for acme.example", include: "external" }, req); } catch (e) { threw = e; }
      ok(out === null && threw?.statusCode === 502 && !/Jane|Doe|jdoe|Roe/.test(String(threw?.message)), `${c.listing.name}: with no judgment at all, the bought answer is withheld with a 502 (never settled) that carries none of it (${threw?.statusCode ?? "delivered"})`);
      await new Promise((r) => setTimeout(r, 5));
      // A name beside a job alone is a weak hit: withheld, and it bars the
      // seller only at BAR_MIN_WEAK_HITS; every other pattern bars it at a
      // second payer's hit.
      const weak = scanPersonData(c.answer)?.weak === true;
      const second = ip.endsWith(".2") && !weak;
      ok(req.__routerRun?.peopleDataRefused === "delivery" && peopleDataBarred(c.listing.seller) === second, `${c.listing.name}: the run records the refusal; the seller is ${second ? "not bought from again after a second payer's hit" : weak ? "withheld but not barred on a weak hit" : "not barred on one payer's hit"}`);
    }
  }
  // Control: a company answer is delivered.
  __resetPeopleDeliveryForTests();
  const c0 = CASES[0];
  const tool = buildRouteExecuteTool({ getCatalog: () => ({}), tier, externalEnabled: () => true, judgePeople: async () => null, resolveExternal: async () => [c0.listing],
    payExternal: async () => ({ result: CONTROLS[1], quote: { usd: 0.05, network: "eip155:8453" }, receipt: { transaction: "0xTX", network: "eip155:8453" } }) });
  const out = await tool.handler({ task: "company enrichment for acme.example", include: "external" }, {});
  ok(out?.result?.company?.name === "Acme Robotics Inc" && !peopleDataBarred(c0.listing.seller), "control: the same listing delivering company data only is delivered, and the seller is not barred");
}

// 5. Bounded: a large answer of name and title records (near the delivered
// body cap) costs its size.
{
  const big = { rows: Array.from({ length: 8_000 }, (_, i) => ({ name: `Product ${i}`, title: `Listing ${i}`, position: i })) };
  const t0 = process.hrtime.bigint();
  const r = scanPersonData(big);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  ok(r === null && ms < 400, `8,000 name and title records that are not people scan in bounded time and pass (${ms.toFixed(1)} ms)`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
