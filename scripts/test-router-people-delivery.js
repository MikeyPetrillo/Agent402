#!/usr/bin/env node
// The delivery check on route-and-execute's outside purchases
// (src/router-people-delivery.js, src/tools/route-execute.js): an answer
// holding a person's data (a first.last@ address, a person's name field, a
// person's own line or inbox field, a LinkedIn profile URL) is never handed
// on. The buyer gets the 5xx a failed seller gets (the x402 middleware
// settles only a response under 400, so nobody is charged), the seller is
// never bought from again (stored, a verdict word in dispatchEligibility),
// and the event names the seller, route, chain and pattern, never the
// answer. A business's general inbox (info@, sales@ ...) is delivered.
// Bounded and linear on 100k-character hostile answers. The operator lifts a
// bar (POST /__operator/people-delivery/unbar, token-authed), recorded with
// who, when and the note. Offline: a stub payer and one free boot.
//
//   node scripts/test-router-people-delivery.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
delete process.env.FREE_MODE;
const { scanPersonData, personalLocalPart, answerText, peopleDataBarred, peopleDeliveryReport, loadPeopleDelivery, barSellerForPeopleData, unbarSellerForPeopleData, __resetPeopleDeliveryForTests } = await import("../src/router-people-delivery.js");
const { bootServer } = await import("./lib/boot-server.js");
const { buildRouteExecuteTool } = await import("../src/tools/route-execute.js");
const { dispatchEligibility } = await import("../src/dispatch-eligibility.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log(`FAIL - ${m}`); } };

// --- the scan
const PERSON = [
  [{ contacts: [{ email: "jane.doe@acme.com" }] }, "personal_email"],
  ["Reach j.smith@example.org for pricing", "personal_email"],
  [{ results: [{ email: "maria_garcia@shop.example" }] }, "personal_email"],
  [{ first_name: "Jane", company: "Acme" }, "person_name_field"],
  [{ contactName: "Jane Doe" }, "person_name_field"],
  [{ people: [{ "full name": "Jane Doe" }] }, "person_name_field"],
  [{ direct_phone: "+1 (415) 555-0199" }, "direct_contact_field"],
  [{ mobile: "+44 7700 900123" }, "direct_contact_field"],
  [{ work_email: "jdoe@acme.com" }, "direct_contact_field"],
  [{ profile: "https://www.linkedin.com/in/janedoe" }, "linkedin_profile"],
  [JSON.stringify({ lastName: "Doe" }), "person_name_field"],
];
for (const [body, pattern] of PERSON) ok(scanPersonData(body)?.pattern === pattern, `person-shaped: ${JSON.stringify(body).slice(0, 80)} -> ${pattern} (${scanPersonData(body)?.pattern})`);
const GENERAL = [
  { company: "Acme", email: "info@acme.com", phone: "+1 415 555 0100", contact_page: "https://acme.com/contact" },
  { emails: ["sales@acme.com", "support@acme.com", "customer.service@acme.com", "no-reply@acme.com", "press.team@acme.com", "hello@acme.io", "billing@acme.io"] },
  { name: "Acme Corp", mobile: true, cell: "n/a", linkedin: "https://www.linkedin.com/company/acme" },
  { email: "jsmith@acme.com" }, // one word: not a first.last shape
  { records: [{ mx: "mail.acme.com", dmarc: "p=reject" }] },
  "Domain acme.com: registrar Example Registrar, created 2001.",
  { work_email: "info@acme.com" },
];
for (const body of GENERAL) ok(scanPersonData(body) === null, `a business's general details pass: ${JSON.stringify(body).slice(0, 90)} (${scanPersonData(body)?.pattern})`);
ok(personalLocalPart("jane.doe") && personalLocalPart("j.smith") && !personalLocalPart("sales.team") && !personalLocalPart("jsmith") && !personalLocalPart("a1.b2") && !personalLocalPart("info"), "the local part reads a name only as two or three name words, none a role inbox word");
ok(scanPersonData(null) === null && scanPersonData(undefined) === null && scanPersonData(42) === null, "nothing to read is not a hit");

// Bounded and linear: 100k-character hostile answers, as a string and as an
// object, and a deep answer.
{
  const units = ["a", "a.", "a@", "a.b@", "@a.", "\"first_name\":", "\"mobile\": \"1", "linkedin.com/in/", "x".repeat(63) + "@", "a.b.c.d.", "\"contact name\" : \"", "1-"];
  for (const u of units) {
    const big = u.repeat(Math.ceil(100_000 / u.length));
    for (const body of [big, { a: big }, [big, big]]) {
      const t0 = process.hrtime.bigint();
      scanPersonData(body);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      ok(ms < 50, `a 100k-character ${JSON.stringify(u.slice(0, 20))} answer (${typeof body === "string" ? "text" : "object"}) scans in under 50 ms (${ms.toFixed(1)} ms)`);
    }
  }
  let deep = { v: "jane.doe@acme.com" };
  for (let i = 0; i < 50_000; i++) deep = { d: deep };
  const t0 = process.hrtime.bigint();
  const r = scanPersonData(deep);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  ok(ms < 200 && r?.pattern === "personal_email", `a 50,000-level answer is walked without recursion (${ms.toFixed(1)} ms, ${r?.pattern})`);
  ok(answerText({ a: "x".repeat(1_000_000) }).length <= 262_144, "the scanned text is capped");
}

// --- route-execute: the check on the buy path
const tier = { slug: "route-execute-max", execPriceUsd: 0.55, underlyingMaxUsd: 0.5 };
const listing = (n) => ({ seller: `https://seller${n}.example`, slug: `zk-${n}`, name: `ZK prove ${n}`, url: `https://seller${n}.example/api/zk`, route: "/api/zk", method: "POST", price: "$0.05", networks: ["eip155:8453"], tags: ["zk"], description: "Generate a zero-knowledge proof for a circuit." });
const build = (list, answers) => {
  const paid = [];
  const tool = buildRouteExecuteTool({
    getCatalog: () => ({}), tier, externalEnabled: () => true, judgePeople: async () => null,
    resolveExternal: async () => list,
    payExternal: async (url) => { paid.push(url); const a = answers[url]; return typeof a === "function" ? a() : { result: a, quote: { usd: 0.05, network: "eip155:8453" }, receipt: { transaction: "0xTX", network: "eip155:8453" } }; },
  });
  return { tool, paid };
};
__resetPeopleDeliveryForTests();
{
  const A = listing(1);
  const secret = "jane.doe@acme.com";
  const { tool, paid } = build([A, listing(2)], { [A.url]: { owner: { email: secret } }, [listing(2).url]: { ok: 1 } });
  const req = {};
  let threw = null, out = null;
  try { out = await tool.handler({ task: "zk proof", include: "external" }, req); } catch (e) { threw = e; }
  // The x402 middleware runs the handler first and settles only a response
  // under 400 (CLAUDE.md, settlement ordering): a 5xx here is never charged.
  ok(out === null && threw?.statusCode === 502, `an answer holding a person's data is not delivered: the buyer gets a 502, which x402 never settles (${threw?.statusCode})`);
  ok(threw?.committed === true && paid.length === 1, "the seller was paid, so the money stays booked and no other seller is tried");
  ok(!String(threw?.message).includes(secret), "the refusal does not carry the answer");
  ok(req.__routerRun?.peopleDataRefused === "delivery" && req.__routerRun?.delivered === false, "the run records the refusal by delivery");
  await new Promise((r) => setTimeout(r, 20));
  ok(peopleDataBarred(A.seller) && peopleDataBarred(A.url) && !peopleDataBarred(listing(2).seller), "the seller is barred, no other");
  const rep = peopleDeliveryReport();
  ok(rep.sellers.some((s) => s.seller === "seller1.example" && s.pattern === "personal_email"), "the operator view lists the barred seller and the pattern");
  ok(rep.events.length === 1 && rep.events[0].route === "/api/zk" && rep.events[0].pattern === "personal_email" && rep.events[0].chain && !JSON.stringify(rep).includes(secret)
    && Object.keys(rep.events[0]).every((k) => ["at", "seller", "route", "pattern", "chain"].includes(k)), "the event holds the seller, route, chain and pattern, never the answer");
  const v = dispatchEligibility({ routable: true, networks: ["eip155:8453"], settled: 500, payers: 50, priceUsd: 0.05, seller: A.seller });
  ok(v.eligible === false && v.reason === "people_data_delivered" && v.chains.base?.reason === "people_data_delivered", `dispatchEligibility reads the verdict word (${v.reason})`);
  // Next time the seller is not bought: the next candidate is.
  const again = build([A, listing(2)], { [A.url]: { ok: 1 }, [listing(2).url]: { ok: 2 } });
  const r2 = await again.tool.handler({ task: "zk proof", include: "external" }, {});
  ok(!again.paid.includes(A.url) && r2.receipt.seller === listing(2).seller, "a barred seller is never bought again; the next is");
  // Stored: the body read back after memory is cleared bars it again.
  __resetPeopleDeliveryForTests();
  ok(!peopleDataBarred(A.seller), "control: cleared memory forgets it");
  await loadPeopleDelivery();
  ok(peopleDataBarred(A.seller) && peopleDeliveryReport().events.length === 1, "the stored document restores the bar and the event");
}
{
  // A business's general contacts are delivered, untouched.
  const B = listing(3);
  const body = { company: "Acme", email: "info@acme.com", phone: "+1 415 555 0100" };
  const { tool } = build([B], { [B.url]: body });
  const r = await tool.handler({ task: "zk proof", include: "external" }, {});
  ok(r.result.email === "info@acme.com" && !peopleDataBarred(B.seller), "a business's general inbox and main phone are delivered and bar no one");
}
{
  // A seller that answered unpaid with a person's data: nothing spent, the
  // next candidate is tried.
  const C = listing(4), D = listing(5);
  const { tool, paid } = build([C, D], { [C.url]: () => ({ result: { contact_name: "Jane Doe" } }), [D.url]: { ok: 5 } });
  const r = await tool.handler({ task: "zk proof", include: "external" }, {});
  ok(paid.length === 2 && r.receipt.seller === D.seller && peopleDataBarred(C.seller), "an unpaid answer with a person's data is passed over like a failed seller, and the seller is barred");
}
ok(await barSellerForPeopleData({ seller: "", pattern: "x" }) === false, "no seller host, nothing recorded");

// --- the operator lifts a bar: recorded with who, when and the note, stored,
// and the seller is bought from again.
{
  const E = listing(6);
  await barSellerForPeopleData({ seller: E.seller, route: "/api/zk", pattern: "personal_email" });
  ok(peopleDataBarred(E.seller), "fixture: the seller is barred");
  const r = await unbarSellerForPeopleData({ seller: E.url, note: "false positive: a sample address in docs", by: "operator-token" });
  ok(r.ok && r.lifted === true && !peopleDataBarred(E.seller), "the lift unbars the seller");
  const lift = peopleDeliveryReport().lifts[0];
  ok(lift?.seller === "seller6.example" && lift.by === "operator-token" && /false positive/.test(lift.note) && !Number.isNaN(Date.parse(lift.at)), "the lift is recorded with who, when and the note");
  __resetPeopleDeliveryForTests();
  await loadPeopleDelivery();
  ok(!peopleDataBarred(E.seller) && peopleDataBarred(listing(1).seller) && peopleDeliveryReport().lifts.length === 1, "stored: a reload keeps the lift and the other bars");
  const { tool, paid } = build([E], { [E.url]: { ok: 6 } });
  const out = await tool.handler({ task: "zk proof", include: "external" }, {});
  ok(paid[0] === E.url && out.receipt.seller === E.seller, "a lifted seller is bought again");
  ok((await unbarSellerForPeopleData({ seller: "" })).ok === false, "no seller host, nothing lifted");
}

// --- the operator route, on a booted server: token-authed (404 without),
// 400 without a seller, 200 with the lift in the operator view.
{
  const TOKEN = "people-delivery-operator-token-0123456789";
  const srv = await bootServer({ env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off" } });
  try {
    const post = (body, headers = {}) => fetch(`${srv.url}/__operator/people-delivery/unbar`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const auth = { "x-operator-token": TOKEN };
    ok((await post({ seller: "https://seller9.example", note: "x" })).status === 404, "without the token the route answers 404");
    ok((await post({ note: "x" }, auth)).status === 400, "without a seller it answers 400");
    const r = await post({ seller: "https://seller9.example", note: "reviewed" }, auth);
    const j = await r.json();
    ok(r.status === 200 && j.ok === true && j.lift?.by === "operator-token" && j.lift.note === "reviewed", `with the token the lift is made and recorded (${r.status})`);
    const view = await (await fetch(`${srv.url}/__operator/people-delivery.json`, { headers: auth })).json();
    ok(view.lifts?.some((l) => l.seller === "seller9.example" && l.note === "reviewed"), "the operator view lists the lift");
    ok((await fetch(`${srv.url}/__operator/people-delivery.json`)).status === 404, "the operator view answers 404 without the token");
  } finally { await srv.stop(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
