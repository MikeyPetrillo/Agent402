#!/usr/bin/env node
// The delivery check on route-and-execute's outside purchases
// (src/router-people-delivery.js, src/tools/route-execute.js): an answer
// holding a person's data (a first.last@ address, a person's name field, a
// person's own line or inbox field, a LinkedIn profile URL) is never handed
// on. The buyer gets the 5xx a failed seller gets (the x402 middleware
// settles only a response under 400, so nobody is charged), the seller is
// never bought from again once two distinct payers' answers held a hit
// (stored, a verdict word in dispatchEligibility; one payer cannot bar it on
// one hit) or BAR_MIN_HITS hits from any payers, a payer is never routed to a
// seller again after its first hit there, paid unscanned answers hold a
// seller out of dispatch, a credits caller is one payer by its key, a lead
// list is read in any shape (CSV, TSV, text, arrays) and padded values are
// read whole, while a company record beside a role passes,
// what the router sent the seller is an echo and never a hit, and a profile
// URL in a search result's url field is never a hit by itself,
// and the event names the seller, route, chain and pattern, never the
// answer. A business's general inbox (info@, sales@ ...) is delivered.
// Bounded and linear on 100k-character hostile answers. The operator lifts a
// bar (POST /__operator/people-delivery/unbar, token-authed), recorded with
// who, when and the note. Offline: a stub payer and one free boot.
//
//   node scripts/test-router-people-delivery.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { oursMs } from "./lib/ours-clock.js";
delete process.env.FREE_MODE;
const { scanPersonData, personalLocalPart, answerText, SCAN_MAX, DELIVERED_BODY_MAX, UNSCANNED, peopleDataBarred, peopleDeliveryReport, loadPeopleDelivery, barSellerForPeopleData, unbarSellerForPeopleData, __resetPeopleDeliveryForTests } = await import("../src/router-people-delivery.js");
const people = await import("../src/router-people-delivery.js");
const { waitUntil } = await import("./lib/wait-until.js");
const { bootServer } = await import("./lib/boot-server.js");
const { buildRouteExecuteTool } = await import("../src/tools/route-execute.js");
const { dispatchEligibility } = await import("../src/dispatch-eligibility.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log(`FAIL - ${m}`); } };
/** This process's CPU time since a process.cpuUsage() reading, in ms. */
const cpuMsSince = (from) => { const c = process.cpuUsage(from); return (c.user + c.system) / 1000; };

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
      const t0 = oursMs();
      scanPersonData(body);
      const ms = (oursMs() - t0);
      ok(ms < 50, `a 100k-character ${JSON.stringify(u.slice(0, 20))} answer (${typeof body === "string" ? "text" : "object"}) scans in under 50 ms (${ms.toFixed(1)} ms)`);
    }
  }
  let deep = { v: "jane.doe@acme.com" };
  for (let i = 0; i < 50_000; i++) deep = { d: deep };
  const t0 = oursMs();
  const r = scanPersonData(deep);
  const ms = (oursMs() - t0);
  ok(ms < 200 && r?.pattern === "personal_email", `a 50,000-level answer is walked without recursion (${ms.toFixed(1)} ms, ${r?.pattern})`);
  ok(answerText({ a: "x".repeat(SCAN_MAX + 10) }).length <= SCAN_MAX, "the scanned text is capped");
}

// Read in full: filler first cannot hide what follows. Person data placed
// past 256 KB (the old text budget) in an answer the transport delivers is
// found, and an answer longer than the scan can read is withheld, never
// passed as clean.
{
  const person = { first_name: "Jane", last_name: "Doe", work_email: "jane.doe@acme.com" };
  const padded = { filler: "x".repeat(300_000), contact: person };
  ok(JSON.stringify(padded).length < DELIVERED_BODY_MAX && SCAN_MAX >= 2 * DELIVERED_BODY_MAX, "setup: the padded answer fits the delivered body cap, and the scan reads twice that");
  ok(["person_name_field", "person_contact"].includes(scanPersonData(padded)?.pattern), `a person's name field past 256 KB of filler is a hit (${scanPersonData(padded)?.pattern})`);
  const rows = { rows: [...Array.from({ length: 4000 }, (_, i) => ({ sku: `item-${i}`, note: "y".repeat(60) })), { owner: { email: "jane.doe@acme.com" } }] };
  ok(JSON.stringify(rows).length > 262_144 && scanPersonData(rows)?.pattern === "personal_email", "an address in the last of many records past 256 KB is a hit");
  ok(scanPersonData("z".repeat(300_000) + " write to jane.doe@acme.com")?.pattern === "personal_email", "a text answer's address past 256 KB is a hit");
  const huge = { filler: "x".repeat(SCAN_MAX + 1), contact: person };
  ok(scanPersonData(huge)?.pattern === UNSCANNED && scanPersonData(huge)?.unscanned === true, "an answer longer than the scan reads is withheld as unscanned");
  ok(scanPersonData("x".repeat(SCAN_MAX + 1))?.pattern === UNSCANNED, "a text answer longer than the scan reads is withheld as unscanned");
  const wide = Array.from({ length: SCAN_MAX / 2 + 10 }, () => 0);
  ok(scanPersonData(wide)?.pattern === UNSCANNED, "an answer with more values than the walk visits is withheld as unscanned");
  ok(scanPersonData({ filler: "x".repeat(300_000), note: "nothing personal" }) === null, "control: a long answer with no person data passes");
  const t0 = oursMs();
  scanPersonData({ filler: "a.b@".repeat(Math.floor((DELIVERED_BODY_MAX - 100) / 4)) });
  const ms = (oursMs() - t0);
  ok(ms < 200, `a hostile answer at the delivered body cap scans in bounded time (${ms.toFixed(1)} ms)`);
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
  const req = { ip: "198.51.100.1" };
  let threw = null, out = null;
  try { out = await tool.handler({ task: "zk proof", include: "external" }, req); } catch (e) { threw = e; }
  // The x402 middleware runs the handler first and settles only a response
  // under 400 (CLAUDE.md, settlement ordering): a 5xx here is never charged.
  ok(out === null && threw?.statusCode === 502, `an answer holding a person's data is not delivered: the buyer gets a 502, which x402 never settles (${threw?.statusCode})`);
  ok(threw?.committed === true && paid.length === 1, "the seller was paid, so the money stays booked and no other seller is tried");
  ok(!String(threw?.message).includes(secret), "the refusal does not carry the answer");
  ok(req.__routerRun?.peopleDataRefused === "delivery" && req.__routerRun?.delivered === false, "the run records the refusal by delivery");
  await new Promise((r) => setTimeout(r, 20));
  ok(!peopleDataBarred(A.seller) && peopleDeliveryReport().pending.some((p) => p.seller === "seller1.example" && p.payers === 1), "one payer's hit withholds the answer but does not bar the seller");
  // The same payer again is not routed to that seller: nothing is paid, and
  // the next candidate is bought instead (the pair is excluded).
  {
    const same = build([A, listing(2)], { [A.url]: { owner: { email: secret } }, [listing(2).url]: { ok: 2 } });
    const r = await same.tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.1" }).catch(() => null);
    ok(!same.paid.includes(A.url) && r?.receipt.seller === listing(2).seller, "after a payer's first hit at a seller, that payer is never dispatched there again");
    const alone = build([A], { [A.url]: { owner: { email: secret } } });
    let t = null;
    try { await alone.tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.1" }); } catch (e) { t = e; }
    ok(alone.paid.length === 0 && t?.statusCode === 409 && !t?.committed, `with no other candidate the same payer is refused before anything is spent (${t?.statusCode})`);
  }
  ok(!peopleDataBarred(A.seller), "the same payer's exclusion does not bar the seller for anyone else");
  // A second, distinct payer's hit bars it.
  let threw2 = null;
  const req2 = { ip: "198.51.100.2" };
  try { await build([A], { [A.url]: { owner: { email: secret } } }).tool.handler({ task: "zk proof", include: "external" }, req2); } catch (e) { threw2 = e; }
  await new Promise((r) => setTimeout(r, 20));
  ok(threw2?.statusCode === 502 && threw2.withheld === true && req2.__externalSpends?.length === 1 && req2.__externalSpends[0].withheld === true, "the second payer's answer is withheld too, and its spend is marked as one nobody pays for");
  ok(peopleDataBarred(A.seller) && peopleDataBarred(A.url) && !peopleDataBarred(listing(2).seller), "two distinct payers' hits bar the seller, no other");
  const rep = peopleDeliveryReport();
  ok(rep.sellers.some((s) => s.seller === "seller1.example" && s.pattern === "personal_email"), "the operator view lists the barred seller and the pattern");
  ok(rep.events.length === 2 && rep.events[0].route === "/api/zk" && rep.events[0].pattern === "personal_email" && rep.events[0].chain && !JSON.stringify(rep).includes(secret)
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
  ok(peopleDataBarred(A.seller) && peopleDeliveryReport().events.length === 2, "the stored document restores the bar and the events");
}
{
  // An answer too large to read in full is withheld (a 502, never settled)
  // and bars no one, from any number of payers.
  const U = listing(19);
  const huge = { filler: "x".repeat(SCAN_MAX + 1), contact: { first_name: "Jane" } };
  for (const ip of ["198.51.100.91", "198.51.100.92"]) {
    let threw = null, out = null;
    try { out = await build([U], { [U.url]: huge }).tool.handler({ task: "zk proof", include: "external" }, { ip }); } catch (e) { threw = e; }
    ok(out === null && threw?.statusCode === 502 && threw?.withheld === true && threw?.peopleData === UNSCANNED && /too large to check/.test(threw?.message), `an answer the scan cannot read in full is not delivered (${threw?.statusCode} ${threw?.peopleData})`);
  }
  await new Promise((r) => setTimeout(r, 20));
  ok(!peopleDataBarred(U.seller) && !peopleDeliveryReport().pending.some((p) => p.seller === "seller19.example"), "an unscanned answer never counts toward barring the seller");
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
  const r = await tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.3" });
  await new Promise((r) => setTimeout(r, 20));
  ok(paid.length === 2 && r.receipt.seller === D.seller && !peopleDataBarred(C.seller), "an unpaid answer with a person's data is passed over like a failed seller; one payer does not bar it");
  await build([C, D], { [C.url]: () => ({ result: { contact_name: "Jane Doe" } }), [D.url]: { ok: 5 } }).tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.4" });
  await new Promise((r) => setTimeout(r, 20));
  ok(peopleDataBarred(C.seller), "a second payer's unpaid hit bars it");
}
ok(await barSellerForPeopleData({ seller: "", pattern: "x" }) === false, "no seller host, nothing recorded");

// --- echoes: what the router sent the seller is never a hit; the seller's own
// person data still is.
{
  const sent = (params) => ({ sent: [params] });
  ok(scanPersonData({ query: "who runs linkedin.com/in/jane-doe", results: [] }, sent({ query: "who runs linkedin.com/in/jane-doe" })) === null, "an echoed query holding a profile URL is not a hit");
  ok(scanPersonData({ query: "who runs linkedin.com/in/jane-doe", results: [] })?.pattern === "linkedin_profile", "control: the same answer with nothing sent is a hit");
  ok(scanPersonData({ request: { first_name: "John" }, results: [] }, sent({ first_name: "John" })) === null, "an echoed name field is not a hit");
  ok(scanPersonData({ input: "john.smith@example.com", valid: true }, sent({ email: "john.smith@example.com" })) === null, "an echoed address is not a hit");
  ok(scanPersonData({ echo: "find john.smith@example.com now" }, sent({ q: "find john.smith@example.com now" })) === null, "an echoed sentence holding an address is not a hit");
  ok(scanPersonData({ q: "x" }, { sent: ["https://seller.example/api?q=jane.doe%40acme.com"] }) === null && scanPersonData({ q: "jane.doe@acme.com" }, { sent: ["https://seller.example/api?q=jane.doe%40acme.com"] }) === null, "a query-string value sent to a GET seller is an echo");
  ok(scanPersonData({ query: "acme", owner: { email: "jane.doe@acme.com" } }, sent({ query: "acme" }))?.pattern === "personal_email", "the seller's own person data beside an echo is still a hit");
  ok(scanPersonData({ request: { first_name: "John" }, people: [{ first_name: "Mary", last_name: "Major" }] }, sent({ first_name: "John" }))?.pattern === "person_name_field", "a name the seller added is a hit beside an echoed one");
  ok(scanPersonData({ team: [{ name: "Jane Doe", title: "CEO" }] }, sent({ domain: "acme.com" }))?.pattern === "person_role_record", "a person-and-job record is a hit with params sent");
  ok(scanPersonData({ team: [{ name: "Jane Doe", title: "CEO" }] }, sent({ q: "Jane Doe" }))?.pattern === "person_role_record", "a record whose name alone the buyer sent is a hit (its job is the seller's)");
  ok(scanPersonData({ team: [{ name: "Jane Doe", title: "CEO" }] }, sent({ name: "jane doe ", title: "CEO" })) === null, "a record whose name and job the buyer both sent is an echo");
  ok(scanPersonData({ person: { full_name: "John Smith", job_title: "Chief Executive Officer", company: "Acme" } }, sent({ q: "John Smith" }))?.pattern === "person_role_record", "a buyer's name query does not unlock that person's job");
  // A name inside a longer value is not an echo; only an address or profile URL is.
  const blob = "john smith jane doe robert brown alice jones linkedin.com/in/alice-jones";
  ok(scanPersonData({ contacts: [{ first_name: "Alice", last_name: "Jones", linkedin: "linkedin.com/in/alice-jones" }] }, sent({ q: blob }))?.pattern === "person_name_field", "names inside a sent list of names are not echoes");
  ok(scanPersonData({ contact: { first_name: "Ann" } }, sent({ q: "annual report" }))?.pattern === "person_name_field", "a short name inside a sent word is not an echo");
  ok(scanPersonData({ contact: { first_name: "Ann" } }, sent({ q: " ANN " })) === null, "a name equal to a whole sent value is an echo (case and space ignored)");
  ok(scanPersonData({ query: "jane.doe@acme.com" }, sent({ q: "jane.doe@acme.com" })) === null && scanPersonData({ query: "John Smith" }, sent({ query: "John Smith" })) === null, "control: a seller echoing the buyer's exact query value is not a hit");
  ok(scanPersonData({ contact: { first_name: "Ann" } }, { sent: [{ q: "x@y.co annual" }] })?.pattern === "person_name_field", "an identifier-shaped sent value does not make a name inside it an echo");
  // A fragment the buyer sends does not blind the scan.
  ok(scanPersonData({ owner: { email: "jane.doe@acme.com" } }, sent({ a: ".com", b: "acme", c: "jane" }))?.pattern === "personal_email", "sending fragments of an address does not hide it");
  ok(scanPersonData({ contact: { first_name: "Mary" } }, sent({ k: "first_name", v: "\"first_name\"" }))?.pattern === "person_name_field", "sending a field name does not hide the field");
  // A search seller's result list: a profile URL in a url/link field alone is not a hit.
  const search = { query: "acme robotics", results: [{ title: "Jane Doe - Acme", url: "https://www.linkedin.com/in/janedoe", snippet: "Robotics" }, { title: "Acme", link: "https://acme.example" }] };
  ok(scanPersonData(search, sent({ query: "acme robotics" })) === null, "a profile URL in a search result's url field alone is not a hit");
  ok(scanPersonData({ results: [{ href: "https://linkedin.com/in/jdoe" }] }) === null, "a profile URL in a result's href alone is not a hit");
  ok(scanPersonData({ results: [{ url: "https://www.linkedin.com/in/janedoe", seniority: "director" }] })?.pattern === "linkedin_profile", "a profile URL in a person record is a hit");
  ok(scanPersonData({ results: [{ title: "x", url: "https://acme.example", note: "jane.doe@acme.com" }] })?.pattern === "personal_email", "a result list with the seller's own address is still a hit");
  ok(scanPersonData({ results: [{ title: "x", snippet: "see linkedin.com/in/janedoe" }] })?.pattern === "linkedin_profile", "a profile URL in a result's text (not its url field) is a hit");
  // Bounded: a hostile answer of many echo-shaped matches against many sent strings.
  const many = Array.from({ length: 32 }, (_, i) => `${"q".repeat(1000)}${i}`);
  const body = Array.from({ length: 5000 }, (_, i) => `linkedin.com/in/user${i}`).join(" ");
  const t0 = oursMs();
  const r = scanPersonData(body, { sent: many });
  const ms = (oursMs() - t0);
  ok(ms < 100 && r?.pattern === "linkedin_profile", `many matches against many sent strings scan in bounded time (${ms.toFixed(1)} ms)`);
  // Past the containment budget a match is the seller's own: 600 profile URLs
  // each contained in one long sent string are echoes up to the budget, then a hit.
  const ids = Array.from({ length: 600 }, (_, i) => `linkedin.com/in/u${i}`);
  const groups = (list) => { const out = []; for (let i = 0; i < list.length; i += 40) out.push(`see ${list.slice(i, i + 40).join(" ")}`); return out; };
  const shuffled = (list) => list.map((x, i) => list[(i * 7) % list.length]);
  ok(scanPersonData(shuffled(ids.slice(0, 400)).join(" "), { sent: groups(ids.slice(0, 400)) }) === null, "control: 400 profile URLs each inside a sent string are all echoes");
  ok(scanPersonData(shuffled(ids).join(" "), { sent: groups(ids) })?.pattern === "linkedin_profile", "past the containment budget a match is read as the seller's own");
}

// --- on the buy path: a seller that echoes the buyer's params is delivered
// and never counted toward a bar.
{
  const G = listing(7);
  const q = "who runs linkedin.com/in/jane-doe, contact jane.doe@acme.com";
  const { tool } = build([G], { [G.url]: { query: q, request: { first_name: "Jane" }, results: [] } });
  let out = null, threw = null;
  try { out = await tool.handler({ task: "zk proof", include: "external", params: { q, first_name: "Jane" } }, { ip: "198.51.100.7" }); } catch (e) { threw = e; }
  await new Promise((r) => setTimeout(r, 20));
  ok(out?.result?.query === q && !threw && !peopleDeliveryReport().pending.some((p) => p.seller === "seller7.example"), `an answer echoing the buyer's params is delivered and counts toward no bar (${threw?.statusCode ?? "delivered"})`);
}

// --- the bar: distinct payers inside the window, stored, bounded.
{
  const H = "https://bar-window.example";
  const day = 24 * 3600 * 1000;
  const t = Date.parse("2026-11-01T00:00:00Z");
  ok((await barSellerForPeopleData({ seller: H, route: "/x", pattern: "personal_email", payer: "p1", now: t }))?.barred === false, "one payer: not barred");
  ok((await barSellerForPeopleData({ seller: H, route: "/x", pattern: "personal_email", payer: "p1", now: t + day }))?.barred === false, "the same payer again: not barred");
  ok((await barSellerForPeopleData({ seller: H, route: "/x", pattern: "personal_email", payer: "p2", now: t + 40 * day }))?.barred === false, "a second payer after the window: not barred (the first aged out)");
  ok((await barSellerForPeopleData({ seller: H, route: "/x", pattern: "personal_email", payer: "p3", now: t + 41 * day }))?.barred === true && peopleDataBarred(H), "a second payer inside the window: barred");
  ok(!JSON.stringify(peopleDeliveryReport()).includes("p3"), "payer keys are never shown");
  for (let i = 0; i < 700; i++) await barSellerForPeopleData({ seller: `https://many${i}.example`, route: "/x", pattern: "personal_email", payer: "solo" });
  ok(peopleDeliveryReport().pending.length <= 500, `pending hosts are bounded (${peopleDeliveryReport().pending.length})`);
}

// --- the operator lifts a bar: recorded with who, when and the note, stored,
// and the seller is bought from again.
{
  const E = listing(6);
  await barSellerForPeopleData({ seller: E.seller, route: "/api/zk", pattern: "personal_email", payer: "0xaaa" });
  ok(!peopleDataBarred(E.seller), "one payer's hit alone does not bar");
  await barSellerForPeopleData({ seller: E.seller, route: "/api/zk", pattern: "personal_email", payer: "0xbbb" });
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

// --- one payer cannot keep our wallet paying a seller: the pair is excluded
// after its first hit, and BAR_MIN_HITS hits from any payers bar the seller.
{
  const H = "https://one-payer.example";
  const t = Date.now();
  const P = "0x1111111111111111111111111111111111111111";
  ok(typeof people.peopleDataExcluded === "function" && typeof people.BAR_MIN_HITS === "number" && people.BAR_MIN_HITS >= 2, `the module states its pair exclusion and hit bar (BAR_MIN_HITS ${people.BAR_MIN_HITS})`);
  await barSellerForPeopleData({ seller: H, route: "/x", pattern: "personal_email", payer: P, now: t });
  ok(people.peopleDataExcluded?.(H, P) === true && people.peopleDataExcluded?.(H, "0x2222222222222222222222222222222222222222") === false, "after one payer's first hit that payer is excluded from the seller, and another payer is not");
  ok(!peopleDataBarred(H), "one hit bars no one");
  for (let i = 1; i < (people.BAR_MIN_HITS || 3); i++) await barSellerForPeopleData({ seller: H, route: "/x", pattern: "personal_email", payer: P, now: t + i });
  ok(peopleDataBarred(H), `${people.BAR_MIN_HITS} hits from one payer (calls in flight together) bar the seller`);
  __resetPeopleDeliveryForTests();
  await loadPeopleDelivery();
  ok(people.peopleDataExcluded?.(H, P) === true && peopleDataBarred(H), "the pair and the bar are read back from the shared store");
  // Control: an honest seller with no hits keeps being dispatched to every payer.
  const K = listing(30);
  let bought = 0;
  for (let i = 0; i < 6; i++) { const b = build([K], { [K.url]: { ok: i } }); const r = await b.tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.30" }).catch(() => null); if (r?.receipt.seller === K.seller) bought++; }
  ok(bought === 6 && !people.peopleDataExcluded?.(K.seller, "ip:198.51.100.30") && !peopleDataBarred(K.seller), "control: an honest seller with no hits is bought on every call");
}
// Echoed buyer input never counts: no pair, no hit, the payer is dispatched again.
{
  const G = listing(31);
  const q = "contact jane.doe@acme.com";
  let delivered = 0;
  for (let i = 0; i < 3; i++) {
    const b = build([G], { [G.url]: { query: q, results: [] } });
    const r = await b.tool.handler({ task: "zk proof", include: "external", params: { q } }, { ip: "198.51.100.31" }).catch(() => null);
    if (r?.result?.query === q && b.paid.includes(G.url)) delivered++;
  }
  ok(delivered === 3 && !people.peopleDataExcluded?.(G.seller, "ip:198.51.100.31") && !peopleDeliveryReport().pending.some((p) => p.seller === "seller31.example"), "an echo of the buyer's input excludes no pair and counts toward no bar");
}
// Paid unscanned refusals hold the seller out of dispatch after UNSCANNED_MAX.
{
  const U = listing(32), N = listing(33);
  const huge = { filler: "x".repeat(SCAN_MAX + 1) };
  const max = people.UNSCANNED_MAX || 3;
  for (let i = 0; i < max; i++) {
    let threw = null;
    try { await build([U], { [U.url]: huge }).tool.handler({ task: "zk proof", include: "external" }, { ip: `198.51.100.${40 + i}` }); } catch (e) { threw = e; }
    ok(threw?.statusCode === 502 && threw?.peopleData === UNSCANNED, `paid unscanned answer ${i + 1} is withheld`);
  }
  ok(await waitUntil(() => people.unscannedHeld?.(U.seller) === true, { deadlineMs: 5000 }), `after ${max} paid unscanned answers the seller is held out of dispatch`);
  const b = build([U, N], { [U.url]: huge, [N.url]: { ok: 33 } });
  const r = await b.tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.49" }).catch(() => null);
  ok(!b.paid.includes(U.url) && r?.receipt.seller === N.seller, "a held seller is not paid again; the next candidate is bought");
  ok(!peopleDataBarred(U.seller), "unscanned answers never bar the seller for people data");
  // Control: an unpaid unscanned answer counts against nothing.
  const V = listing(34);
  for (let i = 0; i < max + 1; i++) { try { await build([V], { [V.url]: () => ({ result: huge }) }).tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.50" }); } catch { /* the 502 */ } }
  ok(!people.unscannedHeld?.(V.seller), "control: unpaid unscanned answers hold nothing");
}
// A number is read by a bounded text: an array of 1e20 under the delivery
// cap is read in full.
{
  const n = Math.floor(DELIVERED_BODY_MAX / 5) - 2;
  const src = "[" + Array(n).fill("1e20").join(",") + "]";
  ok(src.length <= DELIVERED_BODY_MAX, `setup: the 1e20 array is under the delivery cap (${src.length})`);
  ok(scanPersonData(JSON.parse(src)) === null, `an array of 1e20 under the delivery cap is scanned in full, not withheld (${scanPersonData(JSON.parse(src))?.pattern ?? "null"})`);
  ok(scanPersonData([...JSON.parse(src).slice(0, 1000), { owner: { email: "jane.doe@acme.com" } }])?.pattern === "personal_email", "control: a person's address after the numbers is still a hit");
}
// A credits caller is one payer by its key, across IPs; two keys are two.
{
  const C1 = listing(35), C2 = listing(36);
  const ans = { owner: { email: "jane.doe@acme.com" } };
  try { await build([C1], { [C1.url]: ans }).tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.60", creditsSettled: true, creditsKeyId: "ck_one" }); } catch { /* the 502 */ }
  const b = build([C1], { [C1.url]: ans });
  let threw = null;
  try { await b.tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.61", creditsSettled: true, creditsKeyId: "ck_one" }); } catch (e) { threw = e; }
  ok(b.paid.length === 0 && threw?.statusCode === 409 && !peopleDataBarred(C1.seller), `one credits key from a second IP is the same payer: excluded, nothing paid, and the seller is not barred (${threw?.statusCode})`);
  for (const key of ["ck_a", "ck_b"]) { try { await build([C2], { [C2.url]: ans }).tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.62", creditsSettled: true, creditsKeyId: key }); } catch { /* the 502 */ } }
  ok(await waitUntil(() => peopleDataBarred(C2.seller), { deadlineMs: 5000 }), "two credits keys behind one IP are two payers");
}
// Any shape of lead list is read: CSV, TSV, plain text, arrays of values.
{
  const csv = "name,title,phone\nJane Doe,VP Sales,+1 415 555 0199\nJohn Roe,CTO,+1 415 555 0123\n";
  ok(scanPersonData({ raw: csv })?.pattern === "person_role_row", `a CSV lead list wrapped as raw text is withheld (${scanPersonData({ raw: csv })?.pattern})`);
  ok(scanPersonData(csv.replace(/,/g, "\t"))?.pattern === "person_role_row", "a TSV lead list is withheld");
  ok(["person_role_row", "person_contact"].includes(scanPersonData("Leads:\nJane Doe - Head of Marketing - jdoe@acme.example\n")?.pattern), "a plain-text lead line is withheld");
  ok(scanPersonData({ rows: [["Jane Doe", "Chief Financial Officer", "(415) 555-0142"]] })?.pattern === "person_role_row", "an array-of-values row is withheld");
  ok(scanPersonData({ r: [{ a: "Jane Doe", b: "Director of Ops", c: "919-555-0142" }] })?.pattern === "person_role_row", "a record whose keys say nothing is read by its values");
  // Padded values are read whole.
  const pad = " ".repeat(120);
  ok(["direct_contact_field", "person_role_row"].includes(scanPersonData({ team: [{ name: `Jane Doe${pad}`, title: "CEO", mobile: `${pad}+1 415 555 0199` }] })?.pattern), "a padded direct line is read past 80 characters");
  ok(scanPersonData({ contact: { first_name: `Jane${"\u200b".repeat(100)}` } })?.pattern === "person_name_field", "a padded name field is read past 80 characters");
  ok(scanPersonData({ contact: { work: "x", mobile: `${"\u200b".repeat(90)}+1 415 555 0199` } })?.pattern === "direct_contact_field", "a padded direct line field alone is read past 80 characters");
  ok(scanPersonData({ team: [{ name: `Jane Doe${pad}`, title: `${pad}Chief Executive Officer` }] })?.pattern === "person_role_record", "a padded name beside a padded job is still a record");
  ok(scanPersonData({ team: [{ name: `Jane Doe${".".repeat(100)}`, role: "Founder", phone: `+1 415 555 0199${" ".repeat(90)}` }] })?.pattern === "person_role_row", "a name padded with visible filler is read as a name");
  ok(scanPersonData({ product: { name: "Acme Robotics", title: "Senior Engineering Manager toolkit for teams that build robots in factories and warehouses everywhere" } }) === null, "control: a long genuine title beside a company name passes");
  // A job with words added after it, under a job's own key, is read by its
  // first 80 characters: withheld as a weak match, which never bars a seller.
  const longJob = "Owner and managing broker of the firm since two thousand four responsible for everything in it and more besides";
  for (const key of ["job_title", "role", "designation"]) {
    const row = scanPersonData({ team: [{ name: "Jane Doe", [key]: longJob, phone: "415-555-0134" }] });
    ok(row?.pattern === "person_role_row" && row.weak === true, `a job padded with words under ${key} beside a name and a phone is withheld, weak (${JSON.stringify(row)})`);
    const record = scanPersonData({ name: "Jane Doe", [key]: longJob });
    ok(record?.pattern === "person_role_record" && record.weak === true, `a job padded with words under ${key} beside a name is a weak record (${JSON.stringify(record)})`);
  }
  const longCsv = scanPersonData({ raw: `name,job_title,phone\nJane Doe,${longJob},+1 415 555 0199\nJohn Roe,${longJob},+1 415 555 0123\n` });
  ok(longCsv?.pattern === "person_role_row" && longCsv.weak === true, `a CSV lead list whose job column is padded with words is withheld, weak (${JSON.stringify(longCsv)})`);
  ok(scanPersonData({ team: [{ name: "Jane Doe", job_title: "Owner", phone: "415-555-0134" }] })?.weak !== true, "control: the same row with a short job stays a strong match");
  ok(scanPersonData({ members: [{ name: "Blue Ridge Holdings", role: "Provides the warehouse space and the trucks that carry the goods between the two cities each week", phone: "415-555-0134" }] }) === null, "control: a long value under a job key that holds no job word passes");
  ok(scanPersonData({ team: [{ name: "Jane Doe", job_title: `${"z".repeat(90)} owner`, phone: "415-555-0134" }] }) === null, "control: a long value under a job key with no job in its first words passes");
  ok(scanPersonData({ places: [{ name: "Harbor View Dental", description: "Family dentist and associate hygienists serving the bay area for more than twenty years with great care", phone: "415-555-0134" }] }) === null, "control: a business beside a long description that holds a job word passes");
  ok(scanPersonData({ jobs: [{ company: "Acme Robotics", job_title: "Senior Backend Engineer for the payments platform team working remote across the United States and Canada", apply_url: "https://acme.example/jobs/1" }] }) === null, "control: a job advert with a long title and no contact passes");
  // Company records beside a role are not people.
  const partners = { partners: [{ name: "Acme Corp", role: "Partner", phone: "+1 919 555 0100" }, { name: "Blue Ridge Holdings", role: "Principal Partner", email: "info@blueridge.example" }] };
  ok(scanPersonData(partners) === null, `control: a company partner list is delivered (${scanPersonData(partners)?.pattern ?? "delivered"})`);
  ok(scanPersonData({ contact_name: "Sales Department", phone: "+1 919 555 0100" }) === null, "control: a contact name holding a department passes");
  ok(scanPersonData({ name: "Acme Corp", title: "Founding Partner" }) === null, "control: a company name beside a job word is not a person");
  // A weak hit (a name beside a job only) is withheld and excludes the pair,
  // but two payers do not bar the seller.
  const W = listing(37);
  const weakAns = { team: [{ name: "Jane Doe", title: "CEO" }] };
  ok(scanPersonData(weakAns)?.weak === true, "a name beside a job alone is a weak hit");
  for (const ip of ["198.51.100.70", "198.51.100.71"]) { try { await build([W], { [W.url]: weakAns }).tool.handler({ task: "zk proof", include: "external" }, { ip }); } catch { /* the 502 */ } }
  ok(await waitUntil(() => people.peopleDataExcluded?.(W.seller, "ip:198.51.100.71") === true, { deadlineMs: 5000 }) && !peopleDataBarred(W.seller), "two payers' weak hits exclude each pair and do not bar the seller");
  const P2 = listing(38);
  const okd = await build([P2], { [P2.url]: partners }).tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.72" }).catch(() => null);
  ok(okd?.result?.partners?.length === 2 && !peopleDataBarred(P2.seller) && !people.peopleDataExcluded?.(P2.seller, "ip:198.51.100.72"), "control: a partner directory's answer is delivered and bars nothing");
  for (let i = 0; i < 25; i++) await barSellerForPeopleData({ seller: "https://weak-many.example", route: "/x", pattern: "person_role_record", payer: `w${i}`, weak: true });
  ok(!peopleDataBarred("https://weak-many.example") && people.peopleDataExcluded?.("https://weak-many.example", "w3") === true, "weak hits from 25 payers never bar the seller; each payer's pair is still excluded");
  ok(people.BAR_MIN_WEAK_HITS === undefined, "no weak-hit bar threshold is left");
  // Weak hits hold a seller out of dispatch (never a bar) once they came
  // from WEAK_HOLD_MIN_PAYERS distinct payers with no delivered answer since.
  {
    const N = people.WEAK_HOLD_MIN_PAYERS;
    ok(N === 5, `the weak-hit hold needs five distinct payers (${N})`);
    ok(people.weakHeld?.("https://weak-many.example") === true, "weak hits from 25 payers hold the seller out of dispatch");
    const weakHit = (seller, payer, now) => barSellerForPeopleData({ seller, route: "/x", pattern: "person_role_record", payer, weak: true, ...(now ? { now } : {}) });
    // One payer, however many hits, holds nothing.
    for (let i = 0; i < 12; i++) await weakHit("https://weak-one.example", "solo", Date.now() + i);
    ok(!people.weakHeld("https://weak-one.example") && !peopleDataBarred("https://weak-one.example"), "one payer's weak hits, however many, never hold or bar a seller");
    // Four payers do not; the fifth does.
    for (let i = 0; i < N - 1; i++) await weakHit("https://weak-five.example", `f${i}`);
    ok(!people.weakHeld("https://weak-five.example"), `weak hits from ${N - 1} payers do not hold the seller`);
    const fifth = await weakHit("https://weak-five.example", "f-last");
    ok(people.weakHeld("https://weak-five.example") && fifth?.held === true && !peopleDataBarred("https://weak-five.example"), `weak hits from ${N} payers hold the seller, and it is not barred`);
    ok(dispatchEligibility({ url: "https://weak-five.example", tools: [] }, "https://weak-five.example")?.reason !== "people_data_delivered", "a held seller's public verdict does not read as barred");
    ok(peopleDeliveryReport().pending.some((x) => x.seller === "weak-five.example" && x.held === true && x.weakPayers === N), "the operator view marks the held seller");
    // Strong hits are not weak ones: they count toward the bar alone.
    await barSellerForPeopleData({ seller: "https://weak-mixed.example", route: "/x", pattern: "personal_email", payer: "m-strong" });
    for (let i = 0; i < N - 1; i++) await weakHit("https://weak-mixed.example", `m${i}`);
    ok(!people.weakHeld("https://weak-mixed.example") && !peopleDataBarred("https://weak-mixed.example"), "a strong hit does not count toward the weak-hit hold");
    // Hits outside the window do not count.
    const old = Date.now() - people.BAR_WINDOW_MS - 60_000;
    for (let i = 0; i < 2; i++) await weakHit("https://weak-old.example", `o${i}`, old + i);
    for (let i = 2; i < N; i++) await weakHit("https://weak-old.example", `o${i}`);
    ok(!people.weakHeld("https://weak-old.example"), "weak hits older than the window do not count toward the hold");
    // A delivered answer starts the count again.
    for (let i = 0; i < N - 1; i++) await weakHit("https://weak-reset.example", `r${i}`, Date.now() - 5000 + i);
    const cleared = await people.noteDeliveredAnswer({ seller: "https://weak-reset.example", now: Date.now() - 1000 });
    ok(cleared?.cleared === true, "a delivered answer at a seller with weak hits standing is recorded");
    await weakHit("https://weak-reset.example", "r-after");
    ok(!people.weakHeld("https://weak-reset.example"), "a delivered answer between the weak hits resets the count: the next weak hit does not hold the seller");
    for (let i = 0; i < N - 1; i++) await weakHit("https://weak-reset.example", `r-again${i}`);
    ok(people.weakHeld("https://weak-reset.example"), `${N} payers' weak hits after the delivered answer hold the seller`);
    ok((await people.noteDeliveredAnswer({ seller: "https://never-hit.example" }))?.cleared === false, "control: a delivery at a seller with no weak hit writes nothing");
    // The operator lifts the hold the way a bar is lifted.
    const lift = await unbarSellerForPeopleData({ seller: "https://weak-five.example", note: "ordinary team pages", by: "operator-token" });
    ok(lift.ok && lift.lifted === true && lift.lift?.wasHeld === true && !people.weakHeld("https://weak-five.example"), `the operator lifts a weak-hit hold (${JSON.stringify(lift)})`);
    ok(people.peopleDataExcluded("https://weak-five.example", "f0") === false, "the lift clears the seller's payer pairs with it");
    await weakHit("https://weak-five.example", "f-new");
    ok(!people.weakHeld("https://weak-five.example"), "after the lift one new weak hit does not hold the seller again");
  }
}

// --- an excluded pair or a held seller is a candidate filter: the buyer is
// served by the next eligible seller even past the resolver's limit, and is
// refused uncharged only when no other seller is eligible.
{
  const buildLimited = (list, answers) => {
    const paid = [];
    const tool = buildRouteExecuteTool({
      getCatalog: () => ({}), tier, externalEnabled: () => true, judgePeople: async () => null,
      resolveExternal: async (_t, { limit = 1 } = {}) => list.slice(0, limit),
      payExternal: async (url) => { paid.push(url); return { result: answers[url] ?? { ok: 1 }, quote: { usd: 0.05, network: "eip155:8453" }, receipt: { transaction: "0xTX", network: "eip155:8453" } }; },
    });
    return { tool, paid };
  };
  const ip = "198.51.100.80";
  const ex = [listing(40), listing(41), listing(42)];
  for (const L of ex) await barSellerForPeopleData({ seller: L.seller, route: "/api/zk", pattern: "personal_email", payer: `ip:${ip}` });
  const S = listing(43);
  const b = buildLimited([...ex, S], { [S.url]: { ok: 43 } });
  const r = await b.tool.handler({ task: "zk proof", include: "external" }, { ip }).catch((e) => e);
  ok(r?.receipt?.seller === S.seller && b.paid.length === 1 && b.paid[0] === S.url, `a payer excluded from the first sellers the resolver ranks is served by the next eligible one (${r?.receipt?.seller ?? r?.statusCode})`);
  // Control: another payer is offered the same sellers in the same order.
  const o = buildLimited([...ex, S], {});
  const ro = await o.tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.81" }).catch((e) => e);
  ok(ro?.receipt?.seller === ex[0].seller && o.paid[0] === ex[0].url, "control: a payer with no exclusion is served by the first-ranked seller");
  // Held for unscanned answers: the same filter.
  const held = [listing(44), listing(45), listing(46)];
  for (const L of held) for (let i = 0; i < (people.UNSCANNED_MAX || 3); i++) await people.noteUnscannedAnswer({ seller: L.seller });
  const T = listing(47);
  const h = buildLimited([...held, T], { [T.url]: { ok: 47 } });
  const rh = await h.tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.82" }).catch((e) => e);
  ok(rh?.receipt?.seller === T.seller && h.paid.length === 1, `sellers held for unscanned answers are passed over for the next eligible one (${rh?.receipt?.seller ?? rh?.statusCode})`);
  // Held for weak hits: the same filter, and a delivered answer through the
  // tool ends the hold's count.
  {
    const N = people.WEAK_HOLD_MIN_PAYERS;
    const wk = listing(48), next = listing(49);
    for (let i = 0; i < N; i++) await barSellerForPeopleData({ seller: wk.seller, route: "/api/zk", pattern: "person_role_record", payer: `wk${i}`, weak: true });
    const w = buildLimited([wk, next], { [wk.url]: { team: [{ name: "Jane Doe", title: "CEO" }] }, [next.url]: { ok: 49 } });
    const rw = await w.tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.84" }).catch((e) => e);
    ok(rw?.receipt?.seller === next.seller && w.paid.length === 1 && w.paid[0] === next.url, `a seller held for weak hits is not paid: the buyer is served by the next eligible seller (${rw?.receipt?.seller ?? rw?.statusCode})`);
    const part = listing(50);
    for (let i = 0; i < N - 1; i++) await barSellerForPeopleData({ seller: part.seller, route: "/api/zk", pattern: "person_role_record", payer: `pt${i}`, weak: true, now: Date.now() - 2000 + i });
    const d = buildLimited([part], { [part.url]: { ok: 50 } });
    const rd = await d.tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.85" }).catch((e) => e);
    ok(rd?.receipt?.seller === part.seller, `a seller with weak hits below the hold is still bought from (${rd?.receipt?.seller ?? rd?.statusCode})`);
    const partHost = new URL(part.seller).host;
    ok(await waitUntil(() => peopleDeliveryReport().pending.find((x) => x.seller === partHost)?.weakPayers === undefined, { deadlineMs: 5000 }), "the delivery is recorded against the seller's standing weak hits");
    await barSellerForPeopleData({ seller: part.seller, route: "/api/zk", pattern: "person_role_record", payer: "pt-after", weak: true });
    ok(!people.weakHeld(part.seller), "an answer delivered through the tool resets the seller's weak-hit count");
  }
  // No other seller: the uncharged no-eligible-seller answer, with the reason
  // the seller is paused for this buyer, and no seller named.
  const n = buildLimited([ex[0]], {});
  const rn = await n.tool.handler({ task: "zk proof", include: "external" }, { ip }).catch((e) => e);
  ok(n.paid.length === 0 && rn?.statusCode === 409 && !rn?.committed && /No external seller is eligible/.test(rn?.message) && /paused for you: .{0,200}personal data.{0,120}up to 30 days/.test(rn?.message) && !String(rn?.message).includes(ex[0].seller), `with no other seller the refusal is the uncharged no-eligible-seller answer (${rn?.statusCode}: ${String(rn?.message).slice(0, 80)})`);
  const un = await buildLimited([held[0]], {}).tool.handler({ task: "zk proof", include: "external" }, { ip: "198.51.100.83" }).catch((e) => e);
  ok(un?.statusCode === 409 && /No external seller is eligible/.test(un?.message) && !/paused for you/.test(un?.message), "a seller held for unscanned answers is not described as paused for the buyer");
}

// --- payer records are deleted after their window, here and in the store,
// and the payer is kept only under a keyed hash.
{
  const { createHash } = await import("node:crypto");
  __resetPeopleDeliveryForTests();
  // Later than every other test's hits, whose records the first prune deletes.
  const now = Date.now() + 400 * 86_400_000, DAY = 86_400_000, seller = "https://prune.example", payer = "ip:203.0.113.9";
  await people.barSellerForPeopleData({ seller, route: "/a", pattern: "person_contact", payer, now: now - 29 * DAY });
  await people.barSellerForPeopleData({ seller, route: "/a", pattern: "person_contact", payer: "ip:203.0.113.10", weak: true, now: now - 2 * DAY });
  await people.prunePeopleDelivery({ now });
  const early = await people.prunePeopleDelivery({ now });
  ok(early.ok && early.removed === 0 && people.peopleDataExcluded(seller, payer, now), "inside 30 days nothing is deleted");
  const plain = createHash("sha256").update(`people-bar\n${payer}`).digest("hex").slice(0, 16);
  const salt = process.env.HANGUP_FORGIVE_SALT;
  process.env.HANGUP_FORGIVE_SALT = "one"; const h1 = people.__payerHashForTests(payer);
  process.env.HANGUP_FORGIVE_SALT = "two"; const h2 = people.__payerHashForTests(payer);
  if (salt === undefined) delete process.env.HANGUP_FORGIVE_SALT; else process.env.HANGUP_FORGIVE_SALT = salt;
  ok(/^k1\.[0-9a-f]{16}$/.test(h1) && h1 !== h2 && h1 !== plain && h2 !== plain, "a payer is kept under a hash keyed by the server's secret");
  const late = await people.prunePeopleDelivery({ now: now + 2 * DAY });
  const r = peopleDeliveryReport();
  ok(late.ok && late.removed === 2 && r.pending.find((x) => x.seller === "prune.example")?.hits === 1, `past 30 days one payer's pair and hit are deleted, a newer one stays (${late.removed})`);
  __resetPeopleDeliveryForTests();
  await loadPeopleDelivery();
  ok(!people.peopleDataExcluded(seller, payer, now) && people.peopleDataExcluded(seller, "ip:203.0.113.10", now), "the stored document no longer holds it");
  // A bar whose write failed is kept and stored by the prune, not lifted.
  const unstored = "https://unstored.example", real = JSON.stringify;
  for (const p of ["a", "b"]) {
    JSON.stringify = () => { throw new Error("store down"); };
    let w; try { w = people.barSellerForPeopleData({ seller: unstored, route: "/a", pattern: "person_contact", payer: p }); } finally { JSON.stringify = real; }
    ok((await w).ok === false, "control: the write failed");
  }
  ok(peopleDataBarred(unstored), "the seller is barred in memory");
  await people.prunePeopleDelivery();
  ok(peopleDataBarred(unstored), "the prune keeps a bar whose write failed");
  __resetPeopleDeliveryForTests();
  await loadPeopleDelivery();
  ok(peopleDataBarred(unstored), "...and stores it");
  await unbarSellerForPeopleData({ seller: unstored });
  await people.prunePeopleDelivery();
  ok(!peopleDataBarred(unstored), "a lifted bar does not come back");
}

// --- rows of any width, numbers as cells, keys with a leading word, and
// keys read whole.
{
  const filler = Array.from({ length: 80 }, (_, i) => `note ${i}`);
  ok(scanPersonData({ rows: [["Jane Doe", ...filler, "VP Sales", "+1 415 555 0199"]] })?.pattern === "person_role_row", `a row padded past 64 cells is read as a row (${scanPersonData({ rows: [["Jane Doe", ...filler, "VP Sales", "+1 415 555 0199"]] })?.pattern})`);
  const wide = { a: "Jane Doe" }; for (let i = 0; i < 70; i++) wide[`k${i}`] = `v${i}`; wide.b = "Director of Ops"; wide.c = "919-555-0142";
  ok(scanPersonData({ r: [wide] })?.pattern === "person_role_row", "a record with 70 keys that say nothing is read by its values");
  ok(scanPersonData({ rows: [["Jane Doe", "Director of Ops", 9195550142]] })?.pattern === "person_role_row", "a phone sent as a JSON number is a row cell");
  ok(scanPersonData({ r: [{ a: "Jane Doe", b: "Chief Financial Officer", c: 14155550199 }] })?.pattern === "person_role_row", "a record's number phone is a row cell");
  ok(scanPersonData({ rows: [["Widget", "blue", 9195550142]] }) === null, "control: a row of a product, a color and a number passes");
  ok(scanPersonData({ lead: { contact_first_name: "Jane" } })?.pattern === "person_name_field", "a name field with a leading word is read");
  ok(scanPersonData({ lead: { xxxxxfirst_name: "Jane" } })?.pattern === "person_name_field", "a glued name field is read");
  ok(scanPersonData({ lead: { "  first_name  ": "Jane" } })?.pattern === "person_name_field", "a padded name key is read");
  ok(scanPersonData({ lead: { lead_mobile: "+1 415 555 0199" } })?.pattern === "direct_contact_field", "a line field with a leading word is read");
  ok(scanPersonData({ lead: { leadMobile: "+1 415 555 0199" } })?.pattern === "direct_contact_field", "a camelCase line field is read");
  ok(scanPersonData({ lead: { [`${"​".repeat(90)}mobile`]: "+1 415 555 0199" } })?.pattern === "direct_contact_field", "a key padded with invisible characters past 80 is read whole");
  ok(scanPersonData({ lead: { [`${"x".repeat(100)}_first_name`]: "Jane" } })?.pattern === "person_name_field", "a key longer than 80 characters is read whole, not clipped");
  ok(scanPersonData({ team: [{ lead_name: "Jane Doe", lead_title: "Chief Executive Officer" }] })?.pattern === "person_role_record", "a person and job under prefixed keys is a record");
  // Controls: business keys and words.
  ok(scanPersonData({ office_mobile: "+1 919 555 0100", company: "Acme" }) === null, "control: an office line is a business's");
  ok(scanPersonData({ vehicle: { automobile: "VIN 1234567890" } }) === null, "control: a key holding the word inside another word is not a line field");
  ok(scanPersonData({ company_name: "Blue Ridge", company_title: "Managing Partner" }) === null, "control: a company name and title under business keys pass");
  ok(scanPersonData({ items: [{ product_name: "Model Seven", subtitle: "Senior Engineer kit" }] }) === null, "control: a product name and subtitle pass");
  ok(scanPersonData({ directory: [{ name: "Acme Holdings", role: "Partner", phone: 19195550100 }, { name: "Blue Ridge Group", role: "Principal Partner", phone: "+1 828 555 0100" }] }) === null, "control: a partner directory with number phones passes");
  // Bounded: a hostile wide answer at the delivered cap.
  const tW = oursMs();
  const big = Array.from({ length: Math.floor(DELIVERED_BODY_MAX / 12) }, (_, i) => (i % 3 === 0 ? "Aa Bb" : i % 3 === 1 ? "manager" : 1234567));
  scanPersonData(big);
  const keys = {}; for (let i = 0; i < 20000; i++) keys[`${"a_".repeat(10)}${i}cell`] = "x";
  scanPersonData(keys);
  const msW = (oursMs() - tW);
  ok(msW < 400, `wide rows and long keys at the delivered cap scan in bounded time (${msW.toFixed(1)} ms)`);
}

// --- a lead record read as a structure: a person identifier beside a
// contact channel wherever they sit, under a hard work budget.
{
  const lead = (r) => ["person_role_row", "person_contact"].includes(r?.pattern);
  // Job words a closed executive list missed.
  for (const job of ["Owner", "Accountant", "Broker", "Sales Agent", "Nurse", "Bookkeeper"]) {
    ok(lead(scanPersonData({ rows: [["Jane Doe", job, "+1 919 555 0142"]] })), `a row titled ${job} is a lead record`);
  }
  // Split across sibling nodes.
  ok(lead(scanPersonData([{ name: "Jane Doe" }, { title: "VP Engineering" }, { phone: "+1 555 123 4567" }])), "a record split across sibling nodes is read as one");
  ok(lead(scanPersonData({ a: [{ v: "Jane Doe" }], b: [{ v: "Owner" }], c: [{ v: 9195550142 }] })), "pieces in nested siblings are read together");
  // Keyed by the person's name.
  ok(lead(scanPersonData({ "Jane Doe": { title: "Owner", phone: "+1 415 555 0199" } })), "a list keyed by a person's name is read by its keys");
  ok(lead(scanPersonData({ leads: { "Jane Doe": ["Broker", "+1 415 555 0199"], "John Roe": ["Agent", "+1 415 555 0123"] } })), "a key naming a person beside array values is read");
  // A name split across cells.
  ok(lead(scanPersonData({ rows: [["Jane", "Doe", "Director", "+1 919 555 0142"]] })), "a first and a last column make a name");
  ok(lead(scanPersonData({ rows: [{ f: "Jane", l: "Doe", r: "Owner", t: "+1 919 555 0142" }] })), "first and last fields under bare keys make a name");
  ok(lead(scanPersonData('"Doe, Jane",Owner,+1 919 555 0142\n')), "a quoted Last, First cell in CSV is a name");
  ok(lead(scanPersonData({ rows: [["Doe, Jane", "Chief of Staff", "+1 919 555 0142"]] })), "a Last, First value is a name");
  // A person's own address carries the name, with no job at all.
  ok(scanPersonData({ people: [{ n: "Jane Doe", e: "jdoe@acme.example" }] })?.pattern === "person_contact", "a name beside an address holding that name is a lead record");
  // Echoes stay echoes.
  ok(scanPersonData({ rows: [["Jane Doe", "Owner", "+1 919 555 0142"]] }, { sent: [{ name: "Jane Doe", title: "Owner" }] }) === null, "control: a row whose name and job the buyer sent is an echo");
  // CONTROLS: business directories, partner lists, product rows deliver.
  const controls = [
    [{ name: "Blue Ridge Bakery", category: "Bakery", phone: "+1 828 555 0100", email: "orders@blueridgebakery.example" }, { name: "Sunny Side Cafe", phone: "+1 828 555 0101", email: "info@sunnyside.example" }],
    { partners: [{ name: "Acme Holdings", role: "Partner", phone: 19195550100 }, { name: "Blue Ridge Group", role: "Reseller", email: "sales@blueridge.example" }] },
    { rows: [["Widget", "blue", 9195550142], ["Gadget", "red", 9195550143]] },
    { company: "Acme Robotics Inc", main_phone: "+1 919 555 0100", office_email: "hello@acme.example", hq: "Raleigh, NC" },
    { results: [{ title: "Best bakeries in Asheville", url: "https://example.com/list", snippet: "Call 828-555-0100 for orders" }] },
    { name: "Sunny Side", email: "sunny@sunnyside.example", phone: "+1 828 555 0102" },
    { stores: { "Main Street": { phone: "+1 828 555 0103", manager_on_duty: true } } },
  ];
  for (const [i, c] of controls.entries()) ok(scanPersonData(c) === null, `control ${i + 1}: a business answer is delivered (${scanPersonData(c)?.pattern ?? "delivered"})`);
  // The work budget: an answer whose scan would pass it is unscanned (withheld,
  // uncharged, counted toward the unscanned hold when paid), never clean.
  const r = scanPersonData({ rows: Array.from({ length: 500 }, () => ["x", "y", "z"]) }, { workMax: 1000 });
  ok(r?.pattern === UNSCANNED && r?.unscanned === true && r?.budget === true, `an answer past the work budget is withheld as unscanned (${JSON.stringify(r)})`);
  ok(typeof people.SCAN_WORK_MAX === "number" && people.SCAN_WORK_MAX > 0, "the work budget is stated");
  // Bounded: the hostile shape that cost seconds, and the widest legitimate
  // shapes, at the delivery cap, each inside the budget and well under it in time.
  const M = DELIVERED_BODY_MAX;
  const fillTo = (u) => u.repeat(Math.floor((M - 8) / u.length));
  const atCells = (() => { const c = ("a".repeat(60) + "@").repeat(7).slice(0, 400); return Array.from({ length: Math.floor((M - 4) / 403) }, () => c); })();
  const shapes = { atCells, csvTiny: fillTo("A,"), tinyStrArr: Array.from({ length: Math.floor(M / 4) }, () => "a"), tinyKeys: Object.fromEntries(Array.from({ length: Math.floor(M / 8) }, (_, i) => [i.toString(36), 1])), names: Array.from({ length: Math.floor(M / 8) }, () => "Aa Bb"), numbers: Array.from({ length: Math.floor(M / 8) }, () => 1234567),
    // A job in every cell of a value whose key is as long as the value.
    longKey: { email: "Jane Doe <jdoe@a.co>", name: "Jane Doe", [`${"title ".repeat(Math.floor(M / 13))}x`]: "VP,".repeat(Math.floor(M / 7)) },
    // A long key of many words, with a job in every cell of its value.
    wordyKey: { email: "Jane Doe <jdoe@a.co>", name: "Jane Doe", [`pr${"Pr".repeat(35)}Title`]: "VP,".repeat(Math.floor((M - 160) / 3)) } };
  for (const [k, b] of Object.entries(shapes)) {
    // The work counted is the bound and is the same every time. The clock is a
    // second look at it, so a scan over the time is timed twice more and the
    // fastest counts: a busy machine slows one run, not the scan.
    let units = 0, res, ms = Infinity;
    for (let n = 0; n < 3 && ms >= 250; n++) {
      const t0 = oursMs();
      res = scanPersonData(b, { onWork: (u) => { units = u; } });
      ms = Math.min(ms, oursMs() - t0);
    }
    ok(!res?.budget && units <= people.SCAN_WORK_MAX && ms < 250, `${k} at the delivery cap scans inside the budget (${(units / 1e6).toFixed(1)} of ${(people.SCAN_WORK_MAX / 1e6).toFixed(1)} M units, ${ms.toFixed(1)} ms)`);
  }
}

// --- a lead record inside running text is withheld but weak (never bars);
// a structured lead list is strong.
{
  const article = { headline: "Bakery expands downtown", body: "The shop opens Monday. John Smith, manager of Blue Ridge Bakery, said orders can be placed by phone, call 828-555-0100, starting this week.\nThe owners plan a second site next year." };
  const hit = scanPersonData(article);
  ok(hit?.pattern === "person_role_row" && hit?.weak === true, `a lead sentence inside an article is withheld as a weak hit (${JSON.stringify(hit)})`);
  const A = listing(60);
  for (let i = 0; i < 6; i++) {
    let threw = null;
    try { await build([A], { [A.url]: article }).tool.handler({ task: "zk proof", include: "external" }, { ip: `198.51.100.${120 + i}` }); } catch (e) { threw = e; }
    // Five payers' answers are withheld; the seller is then held out of
    // dispatch, so the sixth payer's call buys nothing there (uncharged).
    if (i < people.WEAK_HOLD_MIN_PAYERS) { ok(threw?.statusCode === 502, `the article answer is withheld for payer ${i + 1}`); await waitUntil(() => people.peopleDataExcluded?.(A.seller, `ip:198.51.100.${120 + i}`) === true, { deadlineMs: 5000 }); }
    else ok(threw?.statusCode === 409 && !threw?.committed && /No external seller is eligible/.test(threw?.message), `payer ${i + 1} is not sent to the held seller and pays nothing (${threw?.statusCode})`);
  }
  ok(people.peopleDataExcluded?.(A.seller, "ip:198.51.100.124") === true && people.weakHeld(A.seller) && !peopleDataBarred(A.seller), "five payers' article hits exclude each payer and hold the content seller out, never bar it");
  const csv = "name,title,phone\nJane Doe,Owner,+1 919 555 0142\nJohn Roe,Broker,+1 919 555 0143\nAnn Lee,Accountant,+1 919 555 0144\n";
  const c = scanPersonData({ raw: csv });
  ok(c?.pattern === "person_role_row" && !c?.weak, `a three-row CSV lead list is a strong hit (${JSON.stringify(c)})`);
  const B = listing(61);
  for (const ip of ["198.51.100.130", "198.51.100.131"]) { try { await build([B], { [B.url]: { raw: csv } }).tool.handler({ task: "zk proof", include: "external" }, { ip }); } catch { /* the 502 */ } }
  ok(await waitUntil(() => peopleDataBarred(B.seller), { deadlineMs: 5000 }), "a three-row CSV lead list from two payers bars the seller");
}

// --- lead records in more shapes: personal channel keys, one-line rows,
// name and job in one cell, HTML, any case or script, middle columns.
{
  const strong = (r) => ["person_role_row", "person_contact"].includes(r?.pattern) && !r?.weak;
  const P = "+1 919 555 0142";
  // (1) A business word only as a whole key word.
  ok(strong(scanPersonData({ rows: [{ name: "Jane Doe", title: "Owner", whatsapp: P }] })), "a whatsapp number is a person's channel, not an app's line");
  for (const k of ["whatsApp", "WhatsApp", "WhatsAppNumber", "whats_app", "whats-app", "Whats App"]) {
    ok(strong(scanPersonData({ rows: [{ name: "Jane Doe", title: "Owner", [k]: P }] })), `a ${k} number is a person's channel, not an app's line`);
    ok(strong(scanPersonData(["Jane Doe", "Mark Rivera", "Ann Lee"].map((lead) => ({ lead, position: "Owner", [k]: P })))), `three lead records with a ${k} number are a lead list`);
  }
  ok(scanPersonData({ app: P, company: "Acme" }) === null && scanPersonData({ appPhone: P, company: "Acme" }) === null && scanPersonData({ name: "Jane Doe", title: "Owner", appPhone: P })?.weak === true, "control: an app's own line stays a business's");
  ok(strong(scanPersonData({ rows: [{ name: "Jane Doe", title: "Owner", personalPhone: P }] })), "a camelCase personal line is a person's channel");
  ok(scanPersonData({ office_mobile: P, company: "Acme" }) === null && scanPersonData({ name: "Jane Doe", title: "Owner", mainPhone: P }) !== null, "control: office and main lines stay a business's (the record is still a weak name-and-job hit)");
  // (2) One line wide is a row by its shape.
  ok(strong(scanPersonData({ lead: "Jane Doe, Owner, +1 919 555 0142" })), "a single lead line is a strong row, not prose");
  ok(strong(scanPersonData({ leads: ["Jane Doe, Owner, +1 919 555 0142", "John Roe, Broker, +1 919 555 0143"] })), "one lead line per array element is a strong row");
  ok(scanPersonData({ body: "John Smith, manager of Blue Ridge Bakery, said orders can be placed by phone, call 828-555-0100, starting this week." })?.weak === true, "control: a lone sentence stays prose (weak)");
  // (3) A name and a job in one cell.
  ok(strong(scanPersonData({ rows: [["Jane Doe (Owner)", P]] })), "a name with its job in brackets is read as both");
  ok(strong(scanPersonData({ rows: [["Jane Doe / Owner", P]] })), "a name and job parted by a spaced slash are read as both");
  ok(strong(scanPersonData({ rows: [["Jane Doe - Owner", P]] })), "a name and job parted by a spaced dash are read as both");
  ok(scanPersonData({ rows: [["Widget", "(415) 555-0199"]] }) === null, "control: a bracketed area code is still part of a phone, and a product is no name");
  // (4) HTML.
  ok(strong(scanPersonData({ html: "<table><tr><td>Jane Doe</td><td>Owner</td><td>+1 919 555 0142</td></tr></table>" })), "an HTML lead table is read through its tags");
  for (const v of ["Jane Doe <jdoe@acme.example>", "Jane Doe &lt;jdoe@acme.example&gt;", "<li>Jane Doe <jdoe@acme.example></li>"]) ok(scanPersonData({ contacts: [v] })?.pattern === "person_contact", `a name and its address in mailbox form are read (${v})`);
  for (const v of ['<a href="mailto:jdoe@acme.example">Jane Doe</a>', "<A HREF=mailto:jdoe%40acme.example?subject=hi>Jane Doe</A>", '<span data-mail="jdoe@acme.example">Jane Doe</span>']) ok(scanPersonData({ html: v })?.pattern === "person_contact", `a name and its address held in the tag are a lead record: ${v}`);
  for (const v of ['<b>Jane Doe</b> Owner <img src="team@2x.png">', '<b>Jane Doe</b> Owner <script src="https://cdn.example/npm/swiper@11.0.5/swiper.min.js">', '<b>Jane Doe</b> Owner <a href="https://social.example/@jane.doe">profile</a>', '<a href="mailto:info@acme.example">Contact us</a> Jane Doe', '<a href="mailto:sunny@acme.example">Sunny Side</a>']) ok(scanPersonData({ html: v }) === null, `control: a tag that holds no person's address is no hit: ${v}`);
  ok(scanPersonData({ a: "Array<string>", b: "if a <b and c> d", html: "<p class=x>Opening hours</p><!-- note --><br/>" }) === null, "markup and code that hold nobody are no hit");
  // One mailbox in its owner's name is weak (a byline); a list of them is a strong hit that counts toward the bar.
  {
    const boxes = ["Jane Doe <jdoe@acme.example>", "Mark Rivera <mrivera@acme.example>", "Ann Lee <alee@beta.example>", "Bob Ray <bray@beta.example>"];
    const one = scanPersonData({ contacts: boxes.slice(0, 1) }), two = scanPersonData({ contacts: boxes.slice(0, 2) });
    ok(one?.pattern === "person_contact" && one.weak === true && two?.weak === true && people.MAILBOX_LIST_MIN === 3, "one or two mailboxes in their owners' names stay weak");
    for (const [what, body] of [["a list", { contacts: boxes.slice(0, 3) }], ["records", boxes.map((from) => ({ from }))], ["an HTML list", { html: boxes.map((b) => `<li>${b.replace("<", "&lt;").replace(">", "&gt;")}</li>`).join("") }], ["lines of one text", { text: boxes.join("\n") }]]) {
      const r = scanPersonData(body);
      ok(r?.pattern === "person_contact" && !r.weak, `${people.MAILBOX_LIST_MIN} or more distinct mailboxes in their owners' names are a strong hit (${what}: ${JSON.stringify(r)})`);
    }
    const same = scanPersonData({ commits: [1, 2, 3, 4].map((n) => ({ sha: `c${n}`, author: boxes[0] })) });
    ok(same?.weak === true, "control: one author's mailbox repeated on many commits is one mailbox, still weak");
    ok(scanPersonData({ contacts: ["Acme Sales <sales@acme.example>", "Acme Support <support@acme.example>", "Front Desk <info@acme.example>"] }) === null, "control: a business's general inboxes in mailbox form are no hit");
  }
  // A tag written inside a word shows the word whole; a markdown link shows its text.
  for (const v of ["Ja<i></i>ne Doe", "Jane D<b></b>oe", "J<span>ane</span> Doe", "Ja<wbr>ne Doe", "Ja<!-- x -->ne Doe", 'Ja<span class="x"></span>ne Doe', "Ja</i><i>ne Doe", "<i>Ja</i><i>ne D</i><b>oe</b>", "[Jane Doe](https://x.example/p)"]) {
    ok(strong(scanPersonData({ rows: [[v, "Owner", P]] })), `a name is read through markup inside it, in a cell (${v})`);
    ok(strong(scanPersonData({ html: `<table><tr><td>${v}</td><td>Owner</td><td>${P}</td></tr></table>` })), `a name is read through markup inside it, in an HTML table (${v})`);
  }
  ok(scanPersonData({ html: 'Jane<a href="mailto:jdoe@acme.example">Doe</a>' })?.pattern === "person_contact", "an address held in a tag inside a word is still read");
  ok(scanPersonData({ html: "<b>Sales</b><b>info@acme.example</b><b>Opening</b><b>hours</b>" }) === null, "control: elements written side by side that hold nobody are no hit");
  ok(scanPersonData({ a: "Wid<i></i>get", b: "see [the docs](https://x.example/docs) and [pricing](https://x.example/pricing)", c: "a<b and c>d" }) === null, "control: markup inside a word and markdown links that hold nobody are no hit");
  {
    // Linear on hostile markup: unclosed and far-closed tags inside words.
    // (This process's own CPU time: a busy machine does not lengthen it.)
    const c0 = process.cpuUsage();
    for (const big of ["a<i ".repeat(60_000), "a<i ".repeat(60_000) + ">", "a<i>".repeat(60_000), "[a](".repeat(60_000)]) scanPersonData({ big });
    const ms = cpuMsSince(c0);
    ok(ms < 4000, `hostile in-word tags and link marks are read in bounded time (${Math.round(ms)} ms of CPU)`);
  }
  // A later name never hides the one an address belongs to.
  for (const later of ["Mary Ann Van Dyke", "John Smith"]) ok(scanPersonData({ rows: [{ n: "Jane Doe", m: later, e: "jdoe@acme.example" }] })?.pattern === "person_contact", `an address is read against every name beside it (${later} after it)`);
  ok(scanPersonData({ rows: [{ n: "Jane Doe", m: "John Smith", e: "support@acme.example" }] }) === null, "a role address beside two names is no contact");
  {
    // However many names follow in the same record or list, the address still finds its owner.
    const DECOYS = ["Mary Smith", "John Roe", "Ann Lee", "Bob Ray", "Tom Hill", "Sue Park", "Raj Patel", "Li Wei", "Omar Aziz", "Eva Stone", "Ian Cole", "Amy Wood", "Max Ford", "Zoe Hart", "Leo Nash", "Ada Burke", "Guy Mills", "Fay Lowe", "Ned Voss", "Kit Dunn"];
    for (const n of [8, 9, 20]) {
      const rec = { n: "Jane Doe" }; DECOYS.slice(0, n).forEach((d, i) => { rec[`m${i}`] = d; }); rec.e = "jdoe@acme.example";
      ok(scanPersonData({ rows: [rec] })?.pattern === "person_contact", `an address is read against its owner with ${n} later names in the record`);
      ok(scanPersonData({ row: ["Jane Doe", ...DECOYS.slice(0, n), "jdoe@acme.example"] })?.pattern === "person_contact", `an address is read against its owner with ${n} later names in the list`);
      ok(scanPersonData({ rows: [{ n: "Jane Doe", also: DECOYS.slice(0, n), e: "jdoe@acme.example" }] })?.pattern === "person_contact", `an address is read against its owner with ${n} later names in a list inside the record`);
      const none = { n: "Jane Doe" }; DECOYS.slice(0, n).forEach((d, i) => { none[`m${i}`] = d; }); none.e = "support@acme.example";
      ok(scanPersonData({ rows: [none] }) === null, `control: a role address beside ${n + 1} names is no contact`);
    }
    ok(scanPersonData({ row: [...Array.from({ length: 2000 }, (_, i) => DECOYS[i % DECOYS.length]), ...Array.from({ length: 2000 }, (_, i) => `desk${i}@acme.example`)] }) === null, "control: a list of 2,000 names and 2,000 desk addresses is still read whole and delivered");
    // Ten times that is read whole too, in work that grows with its length.
    const c0 = process.cpuUsage();
    const many = scanPersonData({ row: [...Array.from({ length: 20_000 }, (_, i) => DECOYS[i % DECOYS.length]), ...Array.from({ length: 20_000 }, (_, i) => `desk${i}@acme.example`)] });
    const manyMs = cpuMsSince(c0);
    ok(many === null && manyMs < 3000, `20,000 names beside 20,000 desk addresses in one list are read whole and delivered, in bounded work (${Math.round(manyMs)} ms of CPU, ${many?.pattern ?? null})`);
    // Every name the same, every address its owner's: the newest is found at once.
    const c1 = process.cpuUsage();
    const same = scanPersonData({ row: [...Array.from({ length: 20_000 }, () => "Jane Doe"), ...Array.from({ length: 20_000 }, (_, i) => `jdoe${i}@acme.example`)] });
    const sameMs = cpuMsSince(c1);
    ok(same !== null && same.pattern !== UNSCANNED && sameMs < 3000, `20,000 of one name beside 20,000 addresses in that name is a hit, in bounded work (${Math.round(sameMs)} ms of CPU, ${same?.pattern ?? null})`);
    // An address longer than the list of names is read against each last name kept.
    const longLocal = { n: "Jane Doe" }; DECOYS.slice(0, 12).forEach((d, i) => { longLocal[`m${i}`] = d; }); longLocal.e = "the.office.of.jane.doe.and.partners@acme.example";
    ok(scanPersonData({ rows: [longLocal] })?.pattern === "person_contact", "an address with a long local part still finds its owner past the window");
  }
  ok(strong(scanPersonData({ rows: [["Jane&nbsp;Doe", "Owner", P]] })), "an entity-joined name is decoded");
  ok(strong(scanPersonData({ rows: [["Jane&#160;Doe", "Owner", P]] })), "a numeric entity is decoded");
  // (5) Case, script and length of a name.
  ok(strong(scanPersonData({ rows: [["JANE DOE", "OWNER", P]] })), "a name in capitals is read");
  ok(strong(scanPersonData({ rows: [["José García", "Director", P]] })), "an accented name is read");
  ok(strong(scanPersonData({ rows: [["Zoë Brontë", "Nurse", P]] })), "a name ending in an accented letter is read");
  ok(strong(scanPersonData({ rows: [["Mary Ann Van Dyke", "Broker", P]] })), "a four-word name is read");
  // (6) A middle column between first and last.
  ok(strong(scanPersonData({ rows: [["Jane", "", "Q", "Doe", "Owner", P]] })), "a first and last name with columns between them are joined");
  ok(strong(scanPersonData({ rows: [{ first: "Jane", middle: "Q.", suffix: "", last: "Doe", role: "Owner", tel: P }] })), "first and last fields with a middle field between are joined");
  // CONTROLS: TitleCase keys are not a name; directories and products deliver.
  ok(scanPersonData({ Name: "Acme Holdings", Phone: "+1 919 555 0100", Title: "Supplier listing", Website: "https://acme.example" }) === null, "control: a record's TitleCase keys are not a person's name");
  ok(scanPersonData({ items: [["Widget", "Large", "Blue", 9195550142]] }) === null, "control: a product row of single words and a number passes");
  ok(scanPersonData({ partners: ["Acme Holdings, Partner, +1 919 555 0100", "Blue Ridge Group, Reseller, +1 828 555 0100"] }) === null, "control: a one-line-per-partner list delivers");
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

// Ordinary listings whose parts only spaces divide are delivered: in that
// layout a business, a place and a person read alike.
{
  const HONEST = [
    ["CEO Barber Shop 404-555-0100", "President Street Bakery 718-555-0100"], ["Tim Cook CEO 2024 2023 2022", "Tim Cook CEO 94-2404110"],
    // Directories of professionals who advertise under their own names.
    ...["Attorney", "Family Lawyer", "Realtor", "Real Estate Agent", "Insurance Broker", "Dentist", "Therapist", "Veterinarian", "Plumber", "Licensed Electrician", "General Contractor", "Notary", "Tax Accountant", "Wedding Photographer", "Math Tutor", "Architect", "Financial Advisor", "Home Inspector", "Professor", "Senior Attorney"]
      .map((job) => [`Jane Doe ${job} 415-555-0130`, `Robert Ray ${job} rray@gmail.com`]),
    ["Palo Alto Dentist 650-555-0100", "Santa Monica Plumber 310-555-0100"], ["Silver Lake Electrician 213-555-0100", "Blue Ridge Realtor 828-555-0100"],
    ["Grand Rapids Attorney 616-555-0100", "Beverly Hills Surgeon 310-555-0100"], ["Baton Rouge Mechanic 225-555-0100", "Long Beach Notary 562-555-0100"],
    ["Blue Ridge Bakery blueridge@gmail.com", "Sunny Side Cafe sunnyside@gmail.com"], ["Grand Hyatt General Manager 415-555-0132", "Park Plaza General Manager 212-555-0188"], ["Jane Doe CEO 415-555-0132"], ["Blue Ridge Funeral Director 828-555-0100", "Green Valley Property Manager 520-555-0111"],
    ["Night Shift Supervisor 415-555-0100", "Front Desk Manager 415-555-0101"], ["Call Customer Service Representative 800-555-0100", "Contact Support Agent 415-555-0100"],
    ["New York Attorney Directory 212-555-0100", "Sales Manager sales@acme.com"], ["Golden Gate Bridge 415-921-5858", "Order 4155550130 shipped to the owner"],
    ["Tiffany Chef Knife 1234567890", "Iron Man Director Cut 1234567890"], ["Abraham Lincoln President 1861-1865", "George Washington President 1789 - 1797"],
    ["Tim Cook CEO 1,234,567,890 shares", "Tim Cook CEO 2026-12-18 10:30"], ["Jane Doe Editor 20261218", "Robert Ray Editor 12/18/2026"],
    ["Jane Doe Engineer 192.168.100.100", "Robert Ray Engineer 192.168.100.101"], ["Acme Plumbing LLC 415-555-0130", "Blue Ridge Bakery LLC 828-555-0100 info@blueridge.example"],
  ];
  for (const lines of HONEST) for (const body of [{ results: lines }, lines.join("\n")]) ok(scanPersonData(body) === null, `control: ${JSON.stringify(lines)} is delivered (${JSON.stringify(scanPersonData(body))})`);
}

// A directory of professionals who advertise to the public is delivered in
// every layout (owner decision, 2026-12-19); a person's own address, a direct
// line, an officer, a company rank or one lead among them still withholds it.
{
  const phone = (i) => `415-555-013${i}`, N = ["Jane Doe", "Robert Ray"];
  for (const job of ["Attorney", "Realtor", "Real Estate Agent", "Dentist", "Therapist", "Plumber", "Licensed Electrician"]) {
    for (const [as, body] of [["fields", N.map((name, i) => ({ name, title: job, phone: phone(i), email: "info@doelaw.example" }))], ["arrays", N.map((n, i) => [n, job, phone(i)])], ["comma lines", N.map((n, i) => `${n}, ${job}, ${phone(i)}`).join("\n")], ["a table", `name,title,phone\n${N.map((n, i) => `${n},${job},${phone(i)}`).join("\n")}`], ["columns", { name: N, title: N.map(() => job), phone: N.map((_, i) => phone(i)) }], ["a name and a job alone", N.map((name) => ({ name, title: job }))]])
      ok(scanPersonData({ results: body }) === null, `a directory (${job}) as ${as} is delivered (${JSON.stringify(scanPersonData({ results: body }))})`);
  }
  const rec = { name: "Jane Doe", title: "Attorney", phone: phone(0) };
  for (const [why, body] of [["the person's own address", { ...rec, email: "jdoe@doelaw.example" }], ["a mobile", { ...rec, mobile: phone(1) }], ["an officer", { ...rec, title: "Attorney and Owner" }], ["a company rank", { ...rec, title: "Corporate Attorney" }], ["a lead beside it", [rec, { name: "Robert Ray", title: "CEO", phone: phone(1) }]], ["a second job that is a lead's", { ...rec, role: "Managing Partner" }]])
    ok(scanPersonData(body) && !scanPersonData(body).weak, `a professional's record with ${why} is withheld (${JSON.stringify(scanPersonData(body))})`);
  for (const job of ["Nurse", "Accountant", "Bookkeeper", "Senior Attorney", "Head Dentist", "Sales Agent"]) ok(scanPersonData({ results: N.map((name, i) => ({ name, title: job, phone: phone(i) })) })?.pattern === "person_role_row", `control: ${job} beside a name and a phone is still a lead record`);
}

// A weak match first never hides strong records after it: the strong one is
// what the answer is refused under, so it counts toward the bar.
{
  const strong = [{ first_name: "Jane", last_name: "Doe", title: "CEO", email: "jdoe@acme.com" }];
  for (const note of ["Bob Ray <bray@acme.com>", "For the form, Bob Ray <bray@acme.com>, who runs the desk, answers on most days of the working week."]) {
    const alone = scanPersonData({ note });
    ok(alone?.weak === true, `control: "${note}" alone is weak (${JSON.stringify(alone)})`);
    for (const [what, rows] of [["records", strong], ["a name field", [{ first_name: "Jane" }]], ["a direct line", [{ direct_phone: "415-555-0130" }]], ["a personal address", ["jane.doe@acme.com"]], ["a profile", ["https://www.linkedin.com/in/janedoe"]]]) {
      const r = scanPersonData({ note, rows });
      ok(r && !r.weak, `"${note}" ahead of ${what}: the match is strong (${JSON.stringify(r)})`);
    }
  }
  // Pieces read before the running text still stand after it.
  for (const c of [{ phone: "415-555-0130" }, { email: "jdoe@acme.com" }]) { const r = scanPersonData([{ name: "Jane Doe", title: "CEO", summary: "Bob Ray <bray@acme.com>", ...c }]); ok(r && !r.weak, `a weak match inside a record leaves the record's own match strong (${JSON.stringify(r)})`); }
  const twice = scanPersonData({ text: "For the form, Bob Ray <bray@acme.com>, who runs the desk, answers on most days of the working week.\nAnn Fox, bray@acme.com" });
  ok(twice?.weak === true, `an address repeated on the next line does not make the text's match strong (${JSON.stringify(twice)})`);
  const box = scanPersonData([{ name: "Jane Doe", title: "CEO", email: "Jane Doe <jdoe@acme.com>" }]);
  ok(box && !box.weak, `a record whose address field is a mailbox is strong (${JSON.stringify(box)})`);
  const quoted = scanPersonData({ author: "Jane Doe", text: "For the form, Jane Doe <jdoe@acme.com>, who runs the desk, answers on most days of the working week." });
  ok(quoted?.weak === true, `control: an address inside running text stays weak beside its author's name (${JSON.stringify(quoted)})`);
  for (const d of ["\u2010", "\u2011", "\u2012", "\u2013", "\u2212", "\u00a0"]) ok(scanPersonData([["Jane Doe", "CEO", `415${d}555${d}0130`]])?.weak !== true && scanPersonData([["Jane Doe", "CEO", `415${d}555${d}0130`]]), `a phone typeset with U+${d.charCodeAt(0).toString(16)} is read`);
  for (const x of ["+33\u00a01\u00a044\u00a055\u00a066\u00a077", "(415)\u00a0555\u20110130", "+1\u2011415\u2011555\u20110130", "415\u2014555\u20140130", "415\u00b7555\u00b70130", "415\u2009555\u20090130", "415\uff0d555\uff0d0130", "415\u00ad-555-\u00ad0130", "\uff14\uff11\uff15-\uff15\uff15\uff15-\uff10\uff11\uff13\uff10", "01\u00a044\u00a055\u00a066\u00a077", "020\u00a07946\u00a00958", "+44\u00a07700\u00a0900123", "+91\u00a098765\u00a043210", "+49\u00a030\u00a0123456", "+34\u00a0612\u00a0345\u00a0678", "07700\u00a0900123", "\u0664\u0661\u0665-\u0665\u0665\u0665-\u0660\u0661\u0663\u0660", "415\ufe63555\ufe630130"]) ok(scanPersonData([["Jane Doe", "CEO", x]]), `a typeset phone is read (${JSON.stringify(x)})`);
  ok(scanPersonData([["Jane Doe", "CEO", "415-555-0130\u00a0/\u00a0415-555-0131"]]) && scanPersonData([["Jane Doe", "CEO", "555-0130\u00a0"]]), "a plain phone beside a no-break space is still read");
  for (const x of ["2009\u20132017", "2009\u201305\u20132017\u201303", "120000\u2013150000", "383\u00a0285\u00a0000", "978\u20110\u201114\u2011143951\u20118", "1\u202f234\u202f567\u202f890", "3\u00a0450\u00a0000\u00a0000", "2026\u201012\u201018", "01/2019\u201303/2024", "2019-01\u20132024-03", "2019/20\u20132023/24", "8500\u20139200", "+12\u00a0345\u00a0678", "+3\u00a0450\u00a0000\u00a0000", "+34\u00a0450\u00a0000\u00a0000", "501\u20131000", "950\u20131200", "250\u2013500\u20131000", "6000\u20119000", "9500\u00a08000", "998\u20131004", "9123\u00a04567", "0123\u2011456\u2011789", "612\u00a0345\u00a0678", "8500\u00a09200", "8755\u20111209", "+1\u00a0234\u00a0567\u00a0890"]) ok(scanPersonData([["Jane Doe", "CEO", x]]) === null, `control: ${JSON.stringify(x)} beside a name and a job is no phone`);
  ok(scanPersonData("Jane Doe,CEO,415-555-0130\u00a0415-555-0140") && scanPersonData([["Jane Doe", "CEO", "9123 4567\u00a0"]]), "two phones joined by a no-break space, or one with a trailing one, are still read");
  const article = ["Press contact: Jane Doe, VP Communications, jdoe@acme.com, for every question about this plant opening and the jobs it brings.", "Bob Ray, plant manager, said the site took three years to build and opens on Monday with two hundred workers.", "To book a tour of the site, call the visitor desk: 614-555-0130, open on weekdays from nine until five."];
  for (const a of [article, article.join("\n"), [article[1], article[2], article[0]]]) { const h = scanPersonData(a); ok(h && h.weak, `an article with a press contact is withheld and never bars its seller (${JSON.stringify(h)})`); }
  const B = "Bob Ray <bray@acme.com>", sentence = (n, t) => `Orders open Monday. ${n}, manager of the bakery, said to call ${t}, before the end of the week.`;
  for (const a of [[B, B, B], [{ sha: "a1", author: B, committer: B }, { sha: "b2", author: B, committer: B }], { results: [sentence("John Smith", "828-555-0100"), sentence("Ann Poe", "828-555-0111"), sentence("Bob Ray", "828-555-0122")] }, [sentence("John Smith", "828-555-0100"), sentence("Ann Poe", "828-555-0111"), { phone: "828-555-0133" }]]) { const h = scanPersonData(a); ok(h && h.weak, `weak matches never add up to a strong one (${JSON.stringify(h)})`); }
  // Each phone shape and its nearest amount, range or code.
  const N = (x) => x.replaceAll("~", "\u00a0").replaceAll("=", "\u2011");
  for (const x of ["138~1234~5678", "(020)~7946~0958", "(11)~91234~5678", "+44~(0)7700~900123", "0044~7700~900123", "415\u2022555\u20220130", "+61~412~345~678", "07700~900123 (mobile)", "415\u2043555\u20430130", "415\u30fb555\u30fb0130", "415\u223c555\u223c0130", "212\u2013555\u20131234", "020~7946~0958 ext 5", "0151~234~56789"]) ok(scanPersonData([["Jane Doe", "CEO", N(x)]]), `a typeset phone is read (${x})`);
  for (const x of ["12345~67890", "238~1234~5678", "(12)~345~678", "(12)~34~56", "+45~12~34", "+1~23~4567~890", "(11)~120~000~000", "+1~234~567~890", "+45~230~500", "+45~230~500.25", "+383~285~123", "+34~450~123~456", "+48~500~000~000", "300\u2013600\u20131200", "0123=456=789", "44~7700~900123", "98765~43210", "75000=95000", "94105=94107", "(1)~2024~2023", "(12)~2024~2023", "12~2024~2023", "350\u2013475\u20131200", "225\u2013450\u20131125", "Mobile revenue: 383~285~123", "700*650*1150", "415_555_0130", "usr_312_455_9081", "23=2024=0017", "10~2500~3000", "P: 12~345~678", "T: 383~285~123", "Office: 1~200~500", "Office 120000\u2013150000", "Direct: 120000\u2013150000", "Mobile: 120000\u2013150000", "Phone: 9500\u20139900", "Mobile users: 12~500~000", "Direct sales: 3~450~000~000", "Phone sales 383~285~123", "Mobile: 383~285~000", "Direct: 45~000~000", "Mobile: 2009\u20132017", "Mobile: 2022~2023~2024", "Tel. no 383~285~000"]) ok(scanPersonData([["Jane Doe", "CEO", N(x)]]) === null, `control: ${x} beside a name and a job is no phone`);
  for (const b of [{ phone: N("612~345~678") }, { phones: "x", tel: [N("9123~4567")] }, { workPhone: N("612~345~678") }, { phones: [N("612~345~678")] }, { phone1: N("612~345~678") }, { contact_number: N("612~345~678") }, { international_phone_number: N("612~345~678") }, { telefono: N("612~345~678") }, { phone: N("612~345~000") }]) ok(scanPersonData({ who: "Jane Doe", does: "CEO", ...b }), `figures under a phone key are a phone (${JSON.stringify(b)})`);
  ok(["revenue", "mobile_users", "phone_sales", "number"].every((k) => scanPersonData({ who: "Jane Doe", does: "CEO", [k]: N("612~345~678") }) === null), "control: the same figures under another key are none");
  ok(scanPersonData(["jdoe@acme.com", "415\u2013555\u20130131, Jane Doe"]), "a typeset phone never hides the address before it");
  ok(scanPersonData([["Jane Doe", "CEO", "x"], { bio: "Jane Doe, who became chief executive of the whole firm last spring", phone: "415-555-0130" }])?.weak !== true, "a name in a sentence beside a phone in a field of its own is strong");
  const shop = scanPersonData([{ name: "Blue Ridge", category: "Bakery", email: "Blue Ridge <blueridge@gmail.com>" }]);
  for (const l of ["blueridgebakery", "theblueridge"]) { const h = scanPersonData({ name: "Blue Ridge", category: "Bakery", email: `Blue Ridge <${l}@gmail.com>` }); ok(h && h.weak, `a business mailbox holding its name run together stays weak (${l})`); }
  for (const b of [{ name: "Jane Doe", title: "CEO", email: "Jane Doe <jane.doe@acme.com>" }, { email: "Jane Doe <jdoe@acme.com>", name: "Jane Doe", title: "CEO" }, { name: "Jane Doe", email: "Jane Doe <jdoe@acme.com>", title: "CEO" }, { email: "Jane Doe <jdoe@acme.com>", title: "CEO", name: "Jane Doe" }]) { const h = scanPersonData(b); ok(h && !h.weak, `a record's name, job title and mailbox are strong in any order (${Object.keys(b)})`); }
  for (const b of [{ name: "Jane Doe", email: "Jane Doe <jdoe@acme.com>" }, { message: "Fix editor crash", name: "Jane Doe", email: "Jane Doe <jdoe@acme.com>" }, { author: { name: "Jane Doe" }, maintainers: ["Jane Doe <jdoe@acme.com>"], keywords: ["editor"] }, [{ message: "Fix editor crash", author: "Jane Doe <jdoe@acme.com>" }, { message: "Update driver", author: "Sam Lee <sammy@acme.com>" }]]) { const h = scanPersonData(b); ok(h && h.weak, `a commit's or package's author mailbox stays weak (${JSON.stringify(b).slice(0, 70)})`); }
  for (const a of [[{ who: "Jane Doe, CEO", reach: "Tel: 415-555-0130" }], ["Jane Doe - CEO", "Phone: 415-555-0130"], "Name: Jane Doe\nTitle: CEO\nEmail: jdoe@acme.com"]) { const h = scanPersonData(a); ok(h && !h.weak, `a lead in labelled short fields is strong (${JSON.stringify(a).slice(0, 60)})`); }
  for (const b of [{ title: "CEO", contact: "Jane Doe, 415-555-0130" }, { title: "CEO", contact: "Jane Doe <jd88@acme.com>" }, [["CEO", "Jane Doe (415-555-0130)"]], { position: "VP Sales", person: "Jane Doe (415-555-0130)" }, ["CEO", "Jane Doe - 415-555-0130"]]) { const h = scanPersonData(b); ok(h && !h.weak, `a job beside a name and contact in one value is strong (${JSON.stringify(b)})`); }
  for (const b of [{ title: "Fix editor crash", author: "Jane Doe", from: "Jane Doe <jdoe@acme.com>" }, { title: "How to hire a lead engineer", author: "Jane Doe", contact: "Jane Doe <jdoe@acme.com>" }, { title: "Acme names new CEO", creator: "Jane Doe", author: "Jane Doe <jdoe@acme.com>" }, { title: "Fix editor crash", author: { name: "Jane Doe", email: "Jane Doe <jdoe@acme.com>" } }, { author: { name: "Jane Doe", email: "Jane Doe <jdoe@acme.com>" }, title: "Fix editor crash" }, { from: "Jane Doe <jdoe@acme.com>", author: "Jane Doe", title: "Fix editor crash" }, { author: "Jane Doe", from: "Jane Doe <jdoe@acme.com>", title: "Fix editor crash" }, { title: "Update driver", name: "Jane Doe", email: "Jane Doe <jdoe@acme.com>" }, { title: "Lead Engineer", speaker: "Jane Doe", contact: "Jane Doe <jdoe@acme.com>" }, { speaker: "Jane Doe", contact: "Jane Doe <jdoe@acme.com>", title: "Lead Engineer" }, { contact: "Jane Doe <jdoe@acme.com>", speaker: "Jane Doe", title: "Lead Engineer" }, { title: "Lead Engineer", authors: [{ name: "Jane Doe", email: "Jane Doe <jdoe@acme.com>" }] }, { title: "Support Engineer", author: { email: "Jane Doe <jdoe@acme.com>", name: "Jane Doe" } }, { title: "Lead Engineer", creators: [{ email: "Jane Doe <jdoe@acme.com>", name: "Jane Doe" }] }, { title: "Lead Engineer", postAuthor: "Jane Doe <jd88@acme.com>" }, { title: "Life as a lead engineer", speaker: "Jane Doe", contact: "Jane Doe <jdoe@acme.com>" }, { title: "Acme names new CEO", name: "Jane Doe", contact: "Jane Doe <jdoe@acme.com>" }, { title: "Fix editor crash", name: "Jane Doe", email: "Jane Doe <jdoe@acme.com>" }, { title: "Lead Engineer", author: "Jane Doe <jd88@acme.com>" }, [{ title: "Fix editor crash", author: "Jane Doe <jdoe@acme.com>" }, { title: "Update driver", author: "Sam Lee <sammy@acme.com>" }], { title: "Fix editor crash", authors: [{ name: "Jane Doe", email: "Jane Doe <jdoe@acme.com>" }] }]) { const h = scanPersonData(b); ok(h && h.weak, `a headline with a job word beside its author's mailbox stays weak (${JSON.stringify(b)})`); }
  ok(scanPersonData({ designer: "Jane Doe", role: "Designer", size: "600\u2013400\u20132000" })?.weak === true, "round figures in a phone's groups are weak");
  for (const b of [[["Jane Doe", "CEO", N("Mobile: 383~285~123")]], N("Jane Doe,CEO,Mobile,12~512~345")]) ok(scanPersonData(b) === null, `figures an amount is written in too are no phone, whatever word labels them (${JSON.stringify(b)})`);
  ok(scanPersonData({ who: "Jane Doe", does: "CEO", phone: N("612~345~678") })?.weak !== true && scanPersonData([["Jane Doe", "CEO", N("Mobile: 07700~900123")]])?.weak !== true, "under a phone key, or in a phone's own shape, they are strong");
  ok(scanPersonData(N("name,title,sex,pay\nJane Doe,CEO,M,1~250~500\nRobert Ray,CFO,M,1~150~500")) === null, "control: a one-letter column beside pay is no label");
  ok(scanPersonData(N("Jane Doe,CEO,Mobile,Spain,383~285~123")) === null, "control: only a bracket joins a word to a label");
  ok(scanPersonData({ title: "Why we moved", author: { name: "Jane Doe", title: "CEO", email: "Jane Doe <jdoe@acme.com>" } })?.weak === true, "an article with its author's title and mailbox stays weak");
  ok(scanPersonData({ title: "Why we moved", speaker: { name: "Jane Doe", title: "CEO", email: "Jane Doe <jdoe@acme.com>" } })?.weak === true, "a talk with its speaker's title and mailbox stays weak");
  ok(scanPersonData({ title: "Lead Engineer", winner: "Jane Doe", contact: "Jane Doe <jdoe@acme.com>" })?.weak === true, "a title beside a name under no name key stays weak");
  { const h = scanPersonData({ job_title: "Fixed Income Analyst", name: "Jane Doe", contact: "Jane Doe <jdoe@acme.com>" }); ok(h && !h.weak, "a job_title key's job needs no check of its words"); }
  ok(scanPersonData({ title: "Sales Manager", submitted_by: { name: "Jane Doe", email: "Jane Doe <jdoe@acme.com>" } })?.weak === true, "a title outside the named record is not that person's");
  ok(scanPersonData({ owner: "Jane Doe", title: "Lead Engineer", contact: "Jane Doe <jdoe@acme.com>" })?.weak === true, "an owner key is no plain name key");
  { const h = scanPersonData([{ owner: "Jane Doe <jane@acme.com>", title: "CEO" }]); ok(h && !h.weak, "an owner column with its title is a lead"); }
  for (const k of ["owners", "users", "contributors", "editors", "speakers"]) for (const c of [{ contact: { email: "Jane Doe <jd88@acme.com>" } }, { emails: ["Jane Doe <jd88@acme.com>"] }]) { const h = scanPersonData({ [k]: [{ title: "CEO", ...c }] }); ok(h && !h.weak, `a title inside a ${k} record is that person's (${Object.keys(c)[0]})`); }
  ok(scanPersonData({ jobs: [{ title: "Software Engineer", company: "Acme", recruiter: { name: "Jane Doe", email: "Jane Doe <jdoe@acme.com>" } }] })?.weak === true, "a vacancy's title is not its recruiter's");
  for (const x of ["CEO Resigns", "Update Driver", "Fix Editor Crash"]) ok(scanPersonData([{ title: "Fix typo", contact: "Jane Doe <jdoe@acme.com>" }, { title: x, contact: "Sam Lee <sammy@acme.com>" }])?.weak === true, `a feed of headlines with a contact each stays weak (${x})`);
  { const h = scanPersonData([{ title: "Fix typo", contact: "Jane Doe <jdoe@acme.com>" }, { title: "VP Sales", contact: "Sam Lee <sammy@acme.com>" }]); ok(h && !h.weak, "a whole job after a weak record is strong"); }
  for (const b of [{ members: [{ role: "CEO", user: { email: "Jane Doe <jd88@acme.com>" } }] }, { userRole: "CEO", userEmail: "Jane Doe <jd88@acme.com>" }, { author_job_title: "CEO", author_email: "Jane Doe <jd88@acme.com>" }]) { const h = scanPersonData(b); ok(h && !h.weak, `a job under its own key counts beside a byline (${JSON.stringify(b)})`); }
  for (const x of ["Jane Doe - CEO - Acme - Phone: 612~345~678", "Jane Doe, CEO, Berlin - Tel: 612~345~678", "Jane Doe - CEO - Acme - Work phone: 612~345~678", "Jane Doe - CEO - Acme - Direct line: 612~345~678", "Jane Doe - CEO - Acme - Fax: 612~345~678", "Jane Doe - CEO - Acme - Telefon: 612~345~678", "Jane Doe - CEO - Acme - T\u00e9l: 612~345~678", "Jane Doe - CEO - Acme - T\u00e9l\u00e9phone: 612~345~678", "Jane Doe - CEO - Acme - Cellphone: 612~345~678", "Jane Doe - CEO - Acme [Tel: 612~345~678]", "Jane Doe, CEO, Acme, [Tel: 612~345~678]", "Jane Doe, CEO, Acme, Enrollment - Phone: 383~285~123; Web: 512\nSam Lee, CTO, Acme - Phone: 612~345~678", "Jane Doe - CEO - Acme - Mobile/Phone: 612~345~678", "Jane Doe - CEO - Acme - Phone: 612~345~678; Web: acme.com", "Jane Doe - CEO - Acme - Phone: 612~345~678\nEnrollment - Web: 512", "Jane Doe - CEO - Acme Systems - Phone: 612~345~678", "Jane Doe, CEO, Los Angeles - Phone: 612~345~678", "Jane Doe, CEO, Paris - Phone: 612~345~678", "Jane Doe, CEO, Acme (Tel: 612~345~678)", "Jane Doe, CEO, Acme (phone): 612~345~678", "Jane Doe, VP Sales - Phone: 612~345~678", "Jane Doe, CEO, Acme. Revenue (mobile): 383~285~123; Desktop: 512~114~907", "Jane Doe, CEO, Acme. Orders (phone): 383~285~123", "Jane Doe, CEO, Acme. Revenue - mobile: 383~285~123", "Jane Doe, CEO, Acme. Orders - Phone: 383~285~123", "Jane Doe, CEO, Acme\nRevenue - Phone: 383~285~123\nRevenue - Web: 512~114~907", "Jane Doe, CEO\nRegion - Phone: 383~285~123", "Jane Doe, CEO, Acme. Region - Phone: 383~285~123", "Jane Doe, CEO, Acme - Mobile: 383~285~123", "Jane Doe, CEO, Acme, Inquiries - Phone: 383~285~123; Web: 512~114~907", "Jane Doe, CEO, Acme, Complaints (phone): 383~285~123", "Jane Doe, CEO, Acme, Support cases - Phone: 383~285~123", "Jane Doe, CEO, Headcount (phone): 383~285~123", "Jane Doe, CEO, Acme, Appointments booked - Phone: 383~285~123; Web: 512~114~907", "Jane Doe, CEO, Acme, Inquiries by channel - Phone: 383~285~123; Online: 512", "Jane Doe, CEO, Acme, Enrollment (phone): 383~285~123, (web): 512~114~907", "Jane Doe, CEO, Web: 512~114~907, Attendance - Phone: 383~285~123", "Aa Bb: 1\nJane Doe, CEO, Acme, Engagement - Phone: 383~285~123; Email: 512~114~907", "Jane Doe, CEO, Orders - Phone: 383~285~123", "Jane Doe, CEO | Acme | Units sold - phone: 383~285~123", "Jane Doe, CEO, Acme, Orders (phone): 383~285~123"]) ok(scanPersonData(N(x)) === null, `control: a label alone makes no figures a phone (${x})`);
  for (const k of ["post_title", "issueTitle", "article_title", "book title"]) { ok(scanPersonData({ [k]: "Update Driver", author: "Sam Lee <sammy@acme.com>" })?.weak === true, `a ${k} is the thing's`); ok(scanPersonData({ [k]: "Lead Engineer", name: "Jane Doe", contact: "Jane Doe <jdoe@acme.com>" })?.weak === true, `a ${k} beside a name is no job`); }
  ok(scanPersonData({ title: "Update Driver", author: { contact: "Sam Lee <sammy@acme.com>" } })?.weak === true, "a title outside its author's record is not the author's");
  ok(scanPersonData(N("Jane Doe,CEO,Mobile\n383~285~123,Acme,12")) === null, "control: a label ends with its line");
  for (const x of ["650\u2013420\u20131150", "850\u2013600\u20132100", "150~2500~3000", "(12)~2500~3000"]) ok(scanPersonData([["Jane Doe", "CEO", N(x)]])?.weak === true, `figures that may be a phone or an amount are weak (${x})`);
  for (const x of ["Tel 612~345~678", "Tel: 612~345~678", "Cell: 612~345~678", "Ph: 612~345~678", "Telefon: 612~345~678", "Tel. no.: 612~345~678", "Tel. no 612~345~678", "Contact: 612~345~678", "Mobile 612~345~678", "Mobile: 95000\u2013120000", "Phone: 950\u20131200", "Mobile: 12~512~345 (43%)", "Mobile phone: 612~345~678", "Phone (work): 612~345~678", "Tel/WhatsApp: 612~345~678", "Fax: 612~345~678", "M\u00f3vil: 612~345~678", "Tel\u00e9fono: 612~345~678", "T\u00e9l\u00e9phone: 612~345~678", "Telefone: 612~345~678", "Phone 1: 612~345~678", "Phone #: 612~345~678", "Phone #1: 612~345~678", "Mobile (UK): 612~345~678", "Mobile (Spain): 612~345~678", "Phone 1 (work): 612~345~678", "Tel. (work): 612~345~678", "Mobile [work]: 612~345~678", "Mobile - Spain: 612~345~678", "Tel. [work]: 612~345~678", "Tel. - work: 612~345~678", "T\u00e9l. (bureau): 612~345~678", "Tel. (mobile): 612~345~678", "Phone (sales): 612~345~678", "Phone (24h): 612~345~678", "Phone / WhatsApp (Spain): 612~345~678", "Tel / Mobile (work): 612~345~678", "Phone - Spain (work): 612~345~678", "Tel.(work): 612~345~678", "Mobile (Spain) : 612~345~678", "Tele\u0301fono: 612~345~678"]) ok(scanPersonData([["Jane Doe", "CEO", N(x)]]) === null, `control: a label alone makes no figures a phone (${x})`);
  for (const x of ["Contact: 2024\u201112\u201118", "Mobile: 1200\u20131500 users", "Contact: 2024\u20132025 term", "Mobile: 383~285~000 users", "Mobile (revenue): 383~285~123", "Mobile (impressions): 383~285~123", "Mobile (customers): 383~285~123", "Mobile - budget: 383~285~123", "Mobile (sales): 383~285~123", "Income (mobile): 383~285~123", "Turnover - Mobile: 383~285~123", "Revenue (phone): 383~285~123", "Phone (a) 383~285~123", "Mobile (2024): 383~285~123", "Mobile [users]: 383~285~123", "Mobile - sales: 383~285~123", "Mobile (Spain) grew 383~285~123"]) ok(scanPersonData([["Jane Doe", "CEO", N(x)]]) === null, `control: a labelled date, range or round count is none (${x})`);
  for (const x of ["Mobile: 07700~900123", "Phone (work): 07700~900123", "Tel: +34~612~345~678", "Tel 415~555~0130", "Tel. no. 415~555~0130"]) { const h = scanPersonData([["Jane Doe", "CEO", N(x)]]); ok(h && !h.weak, `a labelled phone in its own shape is strong (${x})`); }
  ok(scanPersonData({ who: "Jane Doe", does: "CEO", phone_e164: N("612~345~678") })?.weak === undefined && scanPersonData({ who: "Jane Doe", does: "CEO", phone_e164: N("612~345~678") }), "phone_e164 is a phone key");
  // Unclear figures never hide the real phone or address after them.
  for (const b of [[{ n: "Jane Doe", t: "CEO", m: "Mobile 612~345~678", p: "415-555-0130" }], [{ n: "Jane Doe", t: "CEO", m: "Mobile 612~345~678", e: "jdoe@acme.com" }], "Jane Doe,CEO,Mobile 612~345~678,415-555-0130", [{ name: "Jane Doe", title: "CEO", size: "600\u2013400\u20132000", phone: "415-555-0130" }], [{ person: "Jane Doe", title: "Chief Happiness Officer", size: "600\u2013400\u20132000", contact: "Jane Doe <jane@acme.com>" }]]) { const h = scanPersonData(JSON.parse(JSON.stringify(b).replace(/~/g, "\u00a0"))); ok(h && !h.weak, `a real contact after unclear figures is strong (${JSON.stringify(b)})`); }
  for (const x of ["Vice President of Sales", "Senior Director of Operations", "Support Engineer", "New Business Manager", "Director of Product Marketing", "Head of Growth", "VP Sales", "VP sales", "CEO at Acme", "Head of Product at Acme", "Assistant to the CEO", "Manager on Duty", "Sales manager Europe", "Vice president of sales", "Vice president of customer success", "Fixed Income Analyst", "Head of Search", "support engineer", "Support Team Lead", "Test Manager", "new business manager", "Regional Sales Director North America", "Sr. Software Engineer II", "Executive Search Consultant", "Regional Sales and Operations Manager", "Senior Staff Machine Learning Engineer", "Chief Marketing Officer, EMEA region"]) { const h = scanPersonData({ title: x, contact: "Jane Doe <jd88@acme.com>" }); ok(h && !h.weak, `a job beside a mailbox with no name of its own is strong, as before (${x})`); }
  for (const x of ["CEO resigns", "Video Editor", "Apple CEO Steps Down", "Release Manager Bug Fixes", "Driver Update Available", "Remove Agent Cache", "Editor Praises CEO", "Lead engineer wanted", "Editor fixes", "Fix editor, add tests", "Interview with a CEO", "Letter from the Editor", "Life as an Engineer", "Build your own agent", "Best Free Photo Editor", "CEO of Acme arrested in Paris", "President of France visits Berlin", "Acme sues former president", "Director defends budget", "Acme names new CEO", "Support new driver", "Acme Names New CEO", "CEO Resigns", "Fix Editor Crash", "Update Driver", "Director of Acme resigns", "Director of Acme speaks", "Editor praises CEO", "Manager Training Planning Budget Review Schedule Notes Archive", "Update driver", "Support driver", "How we hired a lead engineer in two weeks", "Seven habits every great engineer", "Director of Sales and Marketing told reporters about plans"]) ok(scanPersonData({ title: x, name: "Jane Doe", contact: "Jane Doe <jdoe@acme.com>" })?.weak === true, `control: a headline or a change's title beside a name of its own is weak (${x})`);
  for (const x of ["CEO", "VP Sales", "Vice President of Sales", "Senior Director of Operations", "Director of Product Marketing", "Sr. Account Executive", "Software Engineer II"]) { const h = scanPersonData({ title: x, name: "Jane Doe", contact: "Jane Doe <jdoe@acme.com>" }); ok(h && !h.weak, `a title that is a job and nothing else, beside a name and its mailbox, is strong (${x})`); }
  { const h = scanPersonData({ user: { title: "CEO", contact: "Jane Doe <jd88@acme.com>" } }); ok(h && !h.weak, "a title inside the person's own record is that person's"); }
  { const h = scanPersonData({ who: "Jane Doe", does: "CEO", "tel\u00e9fono": N("612~345~678") }); ok(h && !h.weak, "an accented phone key is a phone key"); }
  const two = scanPersonData(["Jane Doe, who became chief executive of the whole firm last spring", "Ring the desk for anything about the new building: 415-555-0130"]);
  ok(two && two.weak, `two long sentences of two parts each stay weak (${JSON.stringify(two)})`);
  ok(shop && shop.weak, `a business's own name-and-address mailbox stays weak (${JSON.stringify(shop)})`);
  ok(scanPersonData({ title: "Data Engineer", company: "Acme Corp", recruiter: "Jane Doe", salary: "120000\u2013150000" }) === null && scanPersonData({ company: "Acme Corp", chief: "Jane Doe", role: "CEO", revenue: "383\u00a0285\u00a0000" }) === null, "control: a job ad's salary range and a company's revenue are delivered");
  const prose = scanPersonData({ text: "For the form, Bob Ray <bob.ray@acme.com>, who runs the desk, answers on most days of the week; read linkedin.com/in/bobray first." });
  ok(prose?.weak === true, `control: an address and a profile inside the same running text leave it weak (${JSON.stringify(prose)})`);
  const row = (i) => `${i},Acme LLC,TX,US,4.5,120,512-555-${String(1000 + (i % 9000))},info@acme.com\n`;
  let csv = ""; for (let i = 0; csv.length < 500_000; i++) csv += row(i);
  ok(scanPersonData({ data: csv }) === null, "control: a business directory of 500,000 characters is read to its end and delivered");
  const spent = scanPersonData({ note: "Bob Ray <bray@acme.com>", rest: Array(2000).fill("a b c d") }, { workMax: 80_000 });
  ok(spent?.weak === true && !spent.unscanned, `a weak match stands when the work budget ends after it (${JSON.stringify(spent)})`);
}

{
  // Lead rows parted by spaces alone: two on end, a company job and a contact of
  // the person's own. Figures, businesses and public directories are not.
  const hit = (b) => { const h = scanPersonData({ data: b }); return !!h && !h.weak; };
  for (const b of ["Jane Doe CEO 415-555-0132\nRaj Patel CTO (212) 555-0188", ["Jane Doe Acme Corp VP Sales +14155550132", "Raj Patel Beta LLC Director of Product 212-555-0188"], [{ line: "Jane Doe CEO jdoe@acme.example" }, { line: "Raj Patel CTO rpatel@beta.example" }], "1. JANE DOE CEO 415-555-0132 2. RAJ PATEL Director 212-555-0188", "Jane Doe 415-555-0132 CEO\nRaj Patel 212-555-0188 CTO", ["415-555-0132 Jane Doe CEO", "212-555-0188 Raj Patel CTO"], "Sales Manager Jane Doe 415-555-0132\nProduct Manager Raj Patel 212-555-0188", "Our team 415-555-0132 Jane Doe CEO 212-555-0188 Raj Patel CTO", "Jane Doe Recruiter 4155550132\nMain Office 212-555-0100\nRaj Patel Recruiter 2125550188"]) ok(hit(b), `lead rows parted by spaces are found (${JSON.stringify(b).slice(0, 60)})`);
  for (const b of ["Jane Doe CEO 1 250 500\nRaj Patel CTO 1 150 500", "Jane Doe Director 2019-05-01 2021-06-30\nRaj Patel Director 2018-01-01 2020-12-31", "Jane Doe CEO 9780141439518\nRaj Patel CTO 9780142437179", "Blue Ridge Bakery 828-555-0100\nSunny Side Cafe 828-555-0101", "For press, call Jane Doe CEO 415-555-0132.", "Grand Plaza General Store 212-555-0188\nOcean View Property Manager 415-555-0132"]) ok(scanPersonData({ data: b }) === null, `control: ${JSON.stringify(b).slice(0, 60)} is delivered`);
  ok(scanPersonData({ data: "Jane Doe CEO 415-555-0132\nRaj Patel CTO 212-555-0188" }, { sent: { a: "Jane Doe", b: "415-555-0132", c: "Raj Patel", d: "212-555-0188" } }) === null, "control: rows the caller sent itself are an echo");
}
{
  // An address written in escapes is the address.
  for (const e of ["jane.doe%40acme.example", "jane.doe&#64;acme.example", "jane.doe&#x40;acme&#46;example", "jane&period;doe&commat;acme&period;example", "jane.doe%2540acme.example", "&#106;&#97;&#110;&#101;&#46;&#100;&#111;&#101;&#64;acme.example", "%6Aane.doe%40acme.example"]) {
    ok(scanPersonData({ contact: e })?.pattern === "personal_email", `an encoded address is read (${e.slice(0, 40)})`);
    ok(scanPersonData({ contact: e }, { sent: { q: "jane.doe@acme.example" } }) === null, `control: the address the caller sent, answered encoded, is an echo (${e.slice(0, 40)})`);
  }
  ok(scanPersonData({ url: "https://api.example/find?email=jane.doe%40acme.example" }, { sent: { url: "https://api.example/find?email=jane.doe%40acme.example" } }) === null, "control: the request's own URL answered back is an echo");
  ok(scanPersonData([{ a: "Jane Doe", b: "CEO", c: "jdoe%40acme.example" }])?.weak === undefined && scanPersonData([{ a: "Jane Doe", b: "CEO", c: "jdoe%40acme.example" }]), "a lead row whose address is encoded is a lead row");
  for (const b of [{ contact: "info%40acme.example" }, { note: "up 40% on 25%25 volume" }, { url: "https://acme.example/a%20b%2Fc?x=%22y%22" }, { html: "a &quot;b&quot; &amp; c &#64; d" }]) ok(scanPersonData(b) === null, `control: escapes that hold no person's address (${JSON.stringify(b).slice(0, 60)})`);
  // Names in scripts with no capitals, beside the person's job.
  const names = ["\u738b\u5c0f\u660e", "\u5c71\u7530 \u592a\u90ce", "\uae40\ubbfc\uc218", "\u0645\u062d\u0645\u062f \u0639\u0644\u064a", "\u05d3\u05d5\u05d3 \u05db\u05d4\u05df", "\u0930\u093e\u091c \u092a\u091f\u0947\u0932"];
  for (const n of names) {
    ok(scanPersonData([{ name: n, title: "CEO", phone: "+86 138 0013 8000" }])?.weak === true && scanPersonData([{ name: n, title: "CEO", phone: "+86 138 0013 8000" }])?.pattern === "person_role_row", `a lead row named in a script with no capitals is withheld, weak: a company can have the same shape (${n})`);
    ok(scanPersonData({ name: n, title: "CEO" })?.pattern === "person_role_record", `...and the name beside the job alone, weak (${n})`);
    ok(scanPersonData({ name: n, title: "CEO", phone: "+86 138 0013 8000" }, { sent: { name: n, title: "CEO" } }) === null, `control: sent by the caller, an echo (${n})`);
    ok(scanPersonData({ name: n, city: "x", phone: "+86 138 0013 8000" }) === null, `control: a name and a phone with no job (${n})`);
  }
  for (const n of ["\u5317\u4eac\u5c0f\u7c73\u79d1\u6280", "\u6d77\u5e95\u635e\u706b\u9505", "\u9500\u552e\u90e8", "\u6771\u4eac\u96fb\u5b50", "\u4e0a\u6d77\u5e02", "\uc11c\uc6b8\uc804\uc790"]) ok(scanPersonData([{ name: n, title: "Sales Manager", phone: "+86 138 0013 8000" }]) === null, `control: a business, a department or a city (${n})`);
  for (const n of ["\u4e2d\u6751", "\u670d\u90e8 \u83dc\u3005\u5b50", "\uae40\ubbfc\uad6c"]) ok(scanPersonData([{ name: n, title: "CEO", phone: "+81 3 1234 5678" }])?.pattern === "person_role_row", `a person's name that ends like a place (${n})`);
  ok(scanPersonData({ url: "https://cdn.example/npm/lodash.merge%404.6.2" }) === null && scanPersonData({ url: "https://cdn.example/npm/lodash.merge@4.6.2" }) === null, "control: a package and its version is no address");
  for (const e of ["jane.doe@acme.com4155550132", "jane.doe@10.0.0.12"]) ok(scanPersonData({ contact: e })?.pattern === "personal_email", `an address with figures after it, or at a numbered host, is still an address (${e})`);
  for (const [n, t] of [["\u738b\u5c0f\u660e", "\u9500\u552e\u7ecf\u7406"], ["\u5c71\u7530 \u592a\u90ce", "\u4ee3\u8868\u53d6\u7de0\u5f79"], ["\uae40\ubbfc\uc218", "\ub300\ud45c\uc774\uc0ac"], ["\u0645\u062d\u0645\u062f \u0639\u0644\u064a", "\u0645\u062f\u064a\u0631 \u0627\u0644\u0645\u0628\u064a\u0639\u0627\u062a"]]) ok(scanPersonData([{ name: n, title: t, phone: "+86 138 0013 8000" }])?.pattern === "person_role_row", `the job in the same script (${t})`);
  for (const b of [{ name: "\u5317\u4eac\u9152\u5e97", title: "Manager", phone: "+86 138 0013 8000" }, { company_name: "\u738b\u5c0f\u660e", title: "CEO" }, { city: "\u6771\u4eac", title: "Director's cut", phone: "+81 3 1234 5678" }, { product_name: "\u738b\u5c0f\u660e", role: "CEO" }]) ok(scanPersonData(b) === null, `control: a business, a city or a product (${JSON.stringify(b).slice(0, 60)})`);
}
{
  // The other ways a page or a mail body writes the "@", and marks nobody sees.
  for (const e of ["jane.doe&#64acme.example", "jane.doe&#00000064;acme.example", "jane.doe\uff20acme.example", "jane.doe\ufe6bacme.example", "jane.doe%EF%BC%A0acme.example", "jane.doe\\u0040acme.example", "jane.doe\\x40acme.example", "jane.doe=40acme.example", "jane.doe&shy;@acme.example", "jane.doe&zwnj;@acme.example", "jane.doe\u200b@acme.example", "jane.doe%E2%80%8B@acme.example", "jane.doe<wbr>@acme.example", "jane.doe@<b>acme.example", "jane.doe%25252540acme.example", "jane.doe&amp#64;acme.example"]) {
    ok(scanPersonData({ contact: e })?.pattern === "personal_email", `an address written another way is read (${JSON.stringify(e)})`);
    ok(scanPersonData(e)?.pattern === "personal_email", `...and in an answer that is one string (${JSON.stringify(e)})`);
    ok(scanPersonData({ contact: e }, { sent: { q: "jane.doe@acme.example" } }) === null, `control: sent by the caller, an echo (${JSON.stringify(e)})`);
  }
  for (const b of [{ html: "<img width=40 height=40 src=a.b.png>" }, { url: "https://acme.example/i?size=40&w=2.5" }, { t: "\uff21\uff22\uff23 \uff11\uff12\uff13" }, { q: "a &quot;first_name&quot;:&quot;x&quot; b" }, { size: "501\u200b1000" }]) ok(scanPersonData(b) === null, `control: ${JSON.stringify(b).slice(0, 60)} is delivered`);
  // A table's heading names its column, whatever the table is written as.
  const P = "+86 138 0013 8000", W = "\u738b\u5c0f\u660e", L = "\u674e\u96f7";
  for (const [k, b] of Object.entries({ csv: { csv: `name,title,phone\n${W},CEO,${P}\n${L},CTO,${P}` }, quoted: { csv: `"name","title","phone"\n"${W}","CEO","${P}"\n"${L}","CTO","${P}"` }, tabs: { t: `\u59d3\u540d\ttitle\tphone\n${W}\tCEO\t${P}` }, arrays: { rows: [["name", "title", "phone"], [W, "CEO", P]] }, beside: { columns: ["name", "title", "phone"], rows: [[W, "CEO", P], [L, "CTO", P]] }, top: [["name", "title", "phone"], [W, "CEO", P]], native: [{ "\u59d3\u540d": W, "\u804c\u4f4d": "\u9500\u552e\u7ecf\u7406", "\u7535\u8bdd": P }], five: [{ name: "\u0645\u062d\u0645\u062f \u0628\u0646 \u0639\u0644\u064a \u0628\u0646 \u062d\u0633\u0646", title: "CEO", phone: P }], georgian: [{ name: "\u10d2\u10d8\u10dd\u10e0\u10d2\u10d8 \u10d1\u10d4\u10e0\u10d8\u10eb\u10d4", title: "CEO", phone: P }] })) {
    const h = scanPersonData(b); ok(h?.pattern === "person_role_row" && h.weak === true, `a lead table with uncased names is withheld (${k}: ${JSON.stringify(h)})`);
  }
  for (const [k, b] of Object.entries({ company: { csv: `company,title,phone\n${W},CEO,${P}\n${L},CTO,${P}` }, desk: [{ contact: "\u524d\u53f0", title: "Receptionist", phone: P }], none: { rows: [[W, "CEO", P], [L, "CTO", P]] }, dept: [{ contact: "\u4eba\u4e8b\u90e8", title: "Manager", phone: P }] })) ok(scanPersonData(b) === null, `control: no person's column or a desk (${k})`);
}
{
  // A desk is no person.
  const PH = "+1 415 555 0132";
  for (const b of [{ company: "Acme Inc", title: "Store Manager", phone: PH }, { company: "Acme Inc", contact: "Guest Relations", role: "Agent", phone: PH }, { name: "Human Resources", title: "Recruiter", phone: PH }, { contact: "Customer Service", title: "Receptionist", phone: PH }, { contact: "Order Status", title: "Service Representative", phone: PH }]) ok(scanPersonData(b) === null, `control: a desk is delivered (${JSON.stringify(b).slice(0, 70)})`);
  for (const n of ["Robert Service", "Grace Care", "Tom School", "Jane Store", "Ann Line", "Bob Shop"]) ok(scanPersonData([{ name: n, title: "CEO", phone: PH }])?.pattern === "person_role_row", `a person whose last name is a business word is a person (${n})`);
  for (const tag of ["span", "b", "strong", "i", "em", "small", "font", "mark", "code"]) ok(scanPersonData({ html: `<${tag}>Jane Doe</${tag}><${tag}>CEO</${tag}><${tag}>jdoe@acme.example</${tag}><${tag}>${PH}</${tag}>` }) !== null, `a contact card written in <${tag}> tags is withheld`);
  { const n = 9000, col = (f) => Array.from({ length: n }, (_, i) => f(i)); const big = { sku: col((i) => `A${i % 97}`), name: col((i) => `part ${i % 50}`), code: col((i) => `K${i % 13}Z`), zone: col((i) => `Z${i % 7}`), bin: col((i) => `B${i % 31}`), lot: col((i) => `L${i % 11}`) };
    const size = JSON.stringify(big).length; const got = scanPersonData(big);
    ok(size > 300_000 && got === null, `control: a large table of short codes given by columns is read and delivered (${Math.round(size / 1024)} KB, ${JSON.stringify(got)})`); }
  // A person is a person under any key, a business's included: as before this release.
  for (const k of ["name", "hiring_manager", "company_contact", "companyContact", "department_head", "account_owner", "account_manager", "agency_contact", "company_owner", "store_manager", "supplier_contact", "vendor_contact", "office_manager", "team_lead", "business_owner", "brand_owner", "company_contacts", "company_secretary", "store_associate", "partner", "account", "host", "player", "team", "supplier", "item", "company", "employer"]) {
    const h = scanPersonData(Array.from({ length: 3 }, (_, i) => ({ [k]: ["Jane Doe", "Raj Patel", "Ana Lima"][i], title: "Store Manager", phone: PH })));
    ok(h?.pattern === "person_role_row" && !h.weak, `rows naming a person under ${k} are withheld (${JSON.stringify(h)})`);
  }
  ok(scanPersonData({ company: "Jane Doe", title: "CEO", phone: PH, email: "jdoe@acme.example" }) !== null, "a person under a company key beside an address is withheld");
  ok(scanPersonData({ file: `name,title,phone\nJane Doe,CEO,${PH}\nRaj Patel,CTO,${PH}` })?.pattern === "person_role_row", "a lead table is read by its own headings, whatever key holds it");
  for (const rows of [[["Company leads", "", ""], ["name", "title", "phone"], ["Jane Doe", "CEO", PH], ["Raj Patel", "CTO", PH]], [["Leads 2026"], ["name", "title", "phone"], ["Jane Doe", "CEO", PH], ["Raj Patel", "CTO", PH]]]) ok(scanPersonData({ rows })?.pattern === "person_role_row", `a title row above the headings hides nothing (${rows[0][0]})`);
  // An address split by what a page does not show.
  const Z = "\u200b";
  for (const e of [`jane.doe@1${Z}63.com`, `jane.doe${Z.repeat(400)}@acme.example`, "jane.doe@acme<wbr>.example", "jane<b></b>.doe@acme.example", `jane.doe<span title="${"x".repeat(90)}"></span>@acme.example`, "jane.doe<!-- a > b -->@acme.example", "jane.doe%u0040acme.example", "jane.doe\\u{40}acme.example", "jane.doe\u3164@acme.example", "jane.doe\u{e0100}@acme.example", "jane.doe@acme\u3002example"]) ok(scanPersonData({ contact: e })?.pattern === "personal_email", `an address split by something unseen is read (${JSON.stringify(e).slice(0, 50)})`);
  for (const b of [{ t: `1${Z}250${Z}000 users @ 3 sites` }, { html: "<b>Sales</b> <i>up</i> 4% @ noon" }, { t: "\u6211\u4eec\u7684\u5730\u5740\u3002\u8bf7\u8054\u7cfb info@acme.example" }]) ok(scanPersonData(b) === null, `control: ${JSON.stringify(b).slice(0, 50)} is delivered`);
  // A table's heading wherever it stands.
  const W = "\u738b\u5c0f\u660e", W2 = "\u674e\u96f7", T = "+86 138 0013 8000";
  for (const [k, b] of Object.entries({ titled: { csv: `Leads 2026\nname,title,phone\n${W},CEO,${T}\n${W2},CTO,${T}` }, titleRow: { rows: [["Leads 2026"], ["name", "title", "phone"], [W, "CEO", T], [W2, "CTO", T]] }, number: { rows: [["name", "title", "phone", 1], [W, "CEO", T, 2]] }, objects: { columns: [{ field: "name" }, { field: "title" }, { field: "phone" }], data: [[W, "CEO", T]] }, byColumn: { name: [W, W2], title: ["CEO", "CTO"], phone: [T, T] }, html: { t: `<table><tr><th>name</th><th>title</th><th>phone</th></tr><tr><td>${W}</td><td>CEO</td><td>${T}</td></tr></table>` } })) ok(scanPersonData(b)?.pattern === "person_role_row", `a lead table with uncased names is withheld (${k})`);
  ok(scanPersonData({ contact: ["Jane Doe", "CEO", T], employee: ["Raj Patel", "CTO", T] })?.pattern === "person_role_row", "one array a person, under person keys, is read as records");
  for (const [k, b] of Object.entries({ cities: { city: ["\u6771\u4eac", "\u5927\u962a"], title: ["CEO", "CTO"], phone: [T, T] }, prices: { name: ["a", "b"], price: [1, 2] } })) ok(scanPersonData(b) === null, `control: columns that name no person (${k})`);
}
{
  // A job advert names a job and an employer, and no person. One that also gives a line to call beside an employer
  // whose name could be a person's is withheld weak; the same adverts with no line are delivered.
  const PH = "+1 919 555 0142", AD = { title: "Sales Manager", company: "Bright Harbor", location: "Salt Lake City, UT", apply_url: "https://jobs.example/a/1", posted_at: "2026-01-05" }, CALL = { ...AD, phone: PH };
  const without = (o, ...ks) => Object.fromEntries(Object.entries(o).filter(([k]) => !ks.includes(k)));
  const weakRow = (r) => r?.pattern === "person_role_row" && r.weak === true, strongRow = (r) => r?.pattern === "person_role_row" && !r.weak;
  const adverts = (A, phone) => ({
    record: A, list: { jobs: [A, { ...A, company: "Silver Creek" }] },
    "a jobs list and a posted date": { jobs: [{ job_title: "Data Engineer", companyName: "Bright Harbor", postedAt: "2026-01-05", ...phone }] },
    "marks among empty ones": { ...A, salary: null, job_id: "N/A" }, "a department of a named employer": { ...A, department: "Field Operations", category: "Home Repair" },
    "a vacancies list": { vacancies: [{ position: "Sales Manager", employer: "Bright Harbor", city: "Santa Fe", ...(phone || { updated: "2026-01-05" }) }] },
    "schema.org": { "@type": "JobPosting", title: "Sales Manager", hiringOrganization: { "@type": "Organization", name: "Bright Harbor", ...(phone && { telephone: PH }) }, jobLocation: { address: { addressLocality: "Santa Fe" } }, datePosted: "2026-01-05" },
    "the employer as a record": { ...A, company: { name: "Bright Harbor", ...phone } },
    "a name-shaped title": { ...A, title: "Line Cook", seniority: "Associate", employment_type: "Full Time" },
    csv: { csv: `title,company,location,${phone ? "phone" : "site"},salary_range,date_posted\nSales Manager,Bright Harbor,Santa Fe,${phone ? PH : "a.example"},50000-60000,2026-01-05\nData Engineer,Silver Creek,Denver,${phone ? PH : "b.example"},90000-95000,2026-01-06` },
  });
  for (const [k, b] of Object.entries(adverts(AD, null))) ok(scanPersonData(b) === null, `a job advert is delivered (${k}: ${JSON.stringify(scanPersonData(b))})`);
  for (const [k, b] of Object.entries(adverts(CALL, { phone: PH }))) ok(weakRow(scanPersonData(b)), `the same advert with a line to call is withheld, and never counts against the seller (${k}: ${JSON.stringify(scanPersonData(b))})`);
  // A person's inbox counts as a line does, however the advert gives it and in whatever order.
  for (const [k, b] of Object.entries({
    "an inbox": { ...AD, email: "dana@acme.example" }, "an inbox in initials": { ...AD, email: "dw@acme.example" }, "at a mail host": { ...AD, email: "zz991@gmail.com" }, "to apply": { ...AD, apply_phone: "919-555-0142" }, "in words": { ...AD, how_to_apply: "Call 919-555-0142 after ten" },
    "digits alone": { ...AD, phone: "9195550142" }, "digits as the contact": { ...AD, contact: "9195550142" }, "digits as its number": { ...AD, contact_no: "9195550142" }, "digits as its details": { ...AD, contact_info: "9195550142" }, "a short key": { ...AD, ph: "9195550142" }, "a list of lines": { ...AD, phones: [PH] }, "first of all": { phone: PH, ...AD }, "before a date": { phone: PH, posted_at: "2026-01-05", closing_date: "2026-02-05", company: "Bright Harbor", title: "Sales Manager" },
    "a person for an employer": { ...CALL, company: "Jane Doe" }, "a posting's employer": { "@type": "JobPosting", title: "CEO", hiringOrganization: { name: "Jane Doe", occupation: "CEO", telephone: PH } }, "a list of openings": { job_listings: [{ title: "Owner", company: "Jane Doe", phone: PH }] },
    "a csv's inbox": { csv: `title,company,email,apply_url,date_posted\nSales Manager,Jane Doe,jane@acme.example,${AD.apply_url},2026-01-05\nData Engineer,Raj Patel,raj@acme.example,${AD.apply_url},2026-01-06` },
  })) ok(weakRow(scanPersonData(b)), `an advert that gives a person-shaped employer and a line or an inbox is withheld weak (${k}: ${JSON.stringify(scanPersonData(b))})`);
  // Nothing else in an advert is one: a date, a number, pay, a role's inbox, the company's own line, a line elsewhere.
  for (const [k, b] of Object.entries({
    dates: { ...AD, updated: "2026-01-05T10:00:00Z", valid_through: "2026-02-05", created: 1767571200 }, numbers: { ...AD, id: 4155552671, job_id: "4155552671", ref: "2026-01-05-1234" }, pay: { ...AD, salary: "$120,000 - $150,000", salary_range: "120000-150000" }, "a code by post": { ...AD, location: "Santa Fe, NM 87501-1234" },
    "a role's inbox": { ...AD, email: "careers@acme.example" }, "an inbox to apply": { ...AD, apply_email: "apply@acme.example", contact_email: "hiring.team@acme.example" }, "the company's line": { ...AD, company_phone: PH }, "a csv's company line": { csv: `title,company,company_phone,apply_url,date_posted\nSales Manager,Bright Harbor,${PH},${AD.apply_url},2026-01-05\nData Engineer,Silver Creek,${PH},${AD.apply_url},2026-01-06` },
    "a site's own line": { support: { phone: PH }, jobs: [AD, { ...AD, company: "Silver Creek" }] }, "a company word": { ...CALL, company: "Bright Harbor Inc" }, "a one-word employer": { ...CALL, company: "Brightly", location: "Denver" }, "a two-word city": { ...CALL, company: "Acme Inc", location: "Santa Fe" }, "a department and terms": { ...CALL, company: "Acme Inc", department: "Field Operations", employment_type: "Full Time" },
    "a contact in words": { ...AD, contact: "Apply on our site", contact_info: "See the advert" }, "a place with its line": { ...AD, company: "Acme Inc", location: `12 Main St, Santa Fe, ${PH}` },
  })) ok(scanPersonData(b) === null, `an advert is delivered (${k}: ${JSON.stringify(scanPersonData(b))})`);
  // The day a job was posted or closes is no phone, in a list with nothing else of an advert's too.
  for (const d of ["2026-01-05", "2026-01-05T10:00:00Z", "01/05/2026", 1767571200, "1767571200000"]) for (const k of ["posted_at", "datePosted", "closing_date"])
    ok(scanPersonData([1, 2].map((i) => ({ title: "Sales Manager", company: "Bright Harbor", location: "Santa Fe, NM", url: `https://jobs.example/${i}`, [k]: d }))) === null, `a dated list of jobs with no contact is delivered (${k}: ${d})`);
  ok(scanPersonData(`title,company,posted_at\nSales Manager,Bright Harbor,2026-01-05\nData Engineer,Silver Creek,2026-01-06`) === null, "...and as a csv");
  ok(strongRow(scanPersonData({ title: "CEO", company: "Jane Doe", posted_at: "919-555-0142" })) && strongRow(scanPersonData({ phone: PH, posted_at: "2026-01-05", title: "CEO", company: "Jane Doe" })), "a phone under a day's key is a phone, and a day after a phone hides none");
  // An advert's weak match hides no strong one beside it.
  ok(scanPersonData({ jobs: [CALL], page: { note: "Ask jane.doe@acme.example" } })?.pattern === "personal_email" && strongRow(scanPersonData([CALL, { name: "Jane Doe", role: "CEO", phone: PH }])), "a person elsewhere in the answer is still a strong match");
  // A place's field that holds a name, a job and a line of its own is a person's.
  for (const [k, v] of Object.entries({ line: `Jane Doe, CEO, ${PH}`, inbox: "Jane Doe, CEO, jane@acme.example" })) ok(strongRow(scanPersonData({ ...AD, company: "Acme Inc", location: v })), `a person written out under a place is withheld (${k})`);
  // Every person in an advert is read as in any record.
  for (const [k, b] of Object.entries({
    recruiter: { ...CALL, recruiter: "Jane Doe" }, "recruiter's record": { ...CALL, recruiter: { name: "Jane Doe", title: "Recruiter", phone: PH } }, "a plain name": { ...CALL, name: "Jane Doe" }, "a hiring manager": { jobs: [{ ...CALL, hiring_manager: "Jane Doe" }] },
    "a person with a job in the employer's record": { title: "Sales Manager", hiringOrganization: { name: "Jane Doe", title: "CEO", phone: PH } },
    "a contact in the employer's record": { ...CALL, company: { name: "Bright Harbor", contact: "Jane Doe", phone: PH } }, "a person before the employer": { contact: "Jane Doe", ...CALL },
    "an address in the employer's name": { ...CALL, company: "Jane Doe", email: "jdoe@acme.example" }, "a person's address": { ...CALL, apply_email: "jane.doe@acme.example" }, "a person's own line": { ...CALL, mobile: PH },
    "a person beside the employer's name": { ...CALL, company: "Bright Harbor, Jane Doe" },
    csv: { csv: `title,company,recruiter,phone,salary_range,date_posted\nSales Manager,Bright Harbor,Jane Doe,${PH},50000-60000,2026-01-05\nData Engineer,Silver Creek,Raj Patel,${PH},90000-95000,2026-01-06` },
  })) ok(scanPersonData(b) !== null && !scanPersonData(b).weak, `a person in a job advert is withheld (${k})`);
  // Without an advert's own evidence, a name under a company key is read as before.
  for (const [k, b] of Object.entries({
    bare: { title: "CEO", company: "Jane Doe", phone: PH }, "one mark": { title: "CEO", company: "Jane Doe", phone: PH, salary: "90000" }, "pay and terms are one mark": { title: "CEO", company: "Jane Doe", phone: PH, salary: "90000", employment_type: "permanent" },
    "a jobs list alone": { jobs: [{ title: "CEO", company: "Jane Doe", phone: PH }] }, "empty marks": { ...CALL, company: "Jane Doe", apply_url: null, posted_at: "" }, "marks in another record": { ad: without(CALL, "company"), lead: { title: "CEO", company: "Jane Doe", phone: PH } },
    csv: { csv: `title,company,phone\nCEO,Jane Doe,${PH}\nCTO,Raj Patel,${PH}` },
    "a jobs list and a number": { jobs: [{ job_title: "Data Engineer", companyName: "Bright Harbor", jobId: "88121", phone: PH }] },
    "a number and pay": { title: "CEO", company: "Jane Doe", phone: PH, jobId: "7", salary: "90000" }, "a list of them": { leads: [{ job_id: 7, title: "Owner", company: "Jane Doe", phone: PH, salary: "n/a" }] },
    "a number, pay and an address": { title: "CEO", company: "Jane Doe", email: "jane@acme.example", jobId: "7", salary: "90000" }, "...in initials": { title: "CEO", company: "Jane Doe", email: "jd@acme.example", jobId: "7", salary: "90000" },
    "...at a mail host": { title: "CEO", company: "Jane Doe", email: "zz991@gmail.com", jobId: "7", salary: "90000" },
    "a number and pay, csv": { csv: `title,company,phone,job_id,salary\nCEO,Jane Doe,${PH},1,10\nCTO,Raj Patel,${PH},2,10` },
    "a number and pay, columns": { title: ["CEO", "CTO"], company: ["Jane Doe", "Raj Patel"], phone: [PH, PH], jobId: [1, 2], salary: [1, 2] },
    "a csv's empty marks": { csv: `title,company,phone,apply_url,posted_at\nCEO,Jane Doe,${PH},n/a,-\nCTO,Raj Patel,${PH},,` },
    ...Object.fromEntries([[false, 0], ["N/A", "n/a"], [[], {}], ["-", "unknown"], [" ", "TBD"], [[null], { min: null }]].map(([a, b]) => [`marks that say nothing (${JSON.stringify([a, b])})`, { ...CALL, company: "Jane Doe", apply_url: a, posted_at: b }])),
    "one mark and empty ones": { ...without(CALL, "apply_url"), company: "Jane Doe", salary: 0, jobId: false },
  })) ok(strongRow(scanPersonData(b)), `with no advert around it, a person under a company key is withheld (${k})`);
  // A title's key is found however it is written.
  for (const k of ["job title", "job-title", "TITLE", "Posi_tion", "ti\u200btle", "job_name"]) ok(scanPersonData({ ...without(AD, "title"), [k]: "Sales Manager" }) === null, `an advert's title key in any spelling (${JSON.stringify(k)})`);
  ok(scanPersonData({ ...without(CALL, "title"), headline: "Sales Manager" })?.pattern === "person_role_row", "a record with no title's key is no advert");
  // A name under an advert's title, role, department or category is a post's only beside an employer.
  for (const k of ["title", "role", "department", "category"]) for (const [j, b] of Object.entries({ "a number and pay": { jobId: "7", salary: "90000" }, "no employer": { apply_url: AD.apply_url, posted_at: AD.posted_at }, "an empty employer": { apply_url: AD.apply_url, posted_at: AD.posted_at, company: "N/A" } }))
    ok(scanPersonData({ position: "CEO", [k]: "Jane Doe", phone: PH, ...b })?.pattern === "person_role_row", `a person under ${k} is withheld (${j})`);
  ok(scanPersonData({ csv: `position,title,phone,apply_url,date_posted\nCEO,Jane Doe,${PH},${AD.apply_url},2026-01-05\nCTO,Raj Patel,${PH},${AD.apply_url},2026-01-05` })?.pattern === "person_role_row" && scanPersonData({ title: "CEO", location: "Jane Doe", phone: PH, jobId: "7", salary: "90000" })?.pattern === "person_role_row", "...and in a table's columns, and under a place with no advert around it");

  // A name under a place's key of an advert that names no employer, or under a title's key beside another that holds the
  // job, may be a person's: with a line to call the advert is withheld weak, and delivered without one.
  const NOBODY = { title: "CEO", apply_url: AD.apply_url, posted_at: AD.posted_at }, POST = { role: "CEO", company: "Acme Inc", apply_url: AD.apply_url, posted_at: AD.posted_at };
  for (const [k, b] of Object.entries({
    ...Object.fromEntries(["state", "city", "location"].map((x) => [x, { ...NOBODY, [x]: "Jane Doe" }])), "an empty employer": { ...NOBODY, company: "N/A", city: "Jane Doe" }, "a place's list": { ...NOBODY, city: ["Jane Doe"] },
    "a posting's type": { "@type": "JobPosting", title: "CEO", location: "Jane Doe" }, position: { ...POST, position: "Jane Doe" }, title: { ...POST, title: "Jane Doe" }, "a job after the job": { ...POST, position: "Jane Doe", seniority: "Executive" },
  })) ok(scanPersonData(b) === null && weakRow(scanPersonData({ ...b, phone: PH })), `a name under a place's or a title's key of an advert with a line is withheld weak (${k}: ${JSON.stringify(scanPersonData({ ...b, phone: PH }))})`);
  ok(weakRow(scanPersonData({ vacancies: [{ city: "Jane Doe", title: "CEO", phone: PH }] })) && weakRow(scanPersonData({ ...NOBODY, location: `Jane Doe, ${PH}` })), "...in a list of vacancies, and with the line in the place's own field");
  for (const h of ["title,city", "role,position,company"]) ok(weakRow(scanPersonData({ csv: `${h},date_posted,apply_url,phone\nCEO,Jane Doe,${h.includes("company") ? "Acme Inc," : ""}2026-01-05,${AD.apply_url},${PH}` })), `...and in a table's columns (${h})`);
  ok(scanPersonData({ ...CALL, company: "Acme Inc", title: "Line Cook", location: "Santa Fe" }) === null, "control: a name-shaped title and place of a named employer are delivered with its line");
  // The line of an advert counts under an office's key, and as digits alone under a key that names no other figure.
  const HIS = { ...AD, title: "CEO", company: "Jane Doe" };
  for (const [k, v] of [["office", PH], ["office", "4155550132"], ["office", 4155550132], ["office", [PH]], ["office_phone", PH], ["reach", "4155550132"], ["dial", 4155550132], ["reach", "020 7946 0958"], ["apply_to", "4155550132"]]) ok(weakRow(scanPersonData({ ...HIS, [k]: v })), `an advert's line is read under ${k} (${JSON.stringify(v)})`);
  // ...whichever way its area code is written, which parts the value or leads it with a 1.
  for (const v of ["(602) 555-5780", "1-602-555-5780", "1 (602) 555-5780", "1.602.555.5780"]) {
    for (const k of ["office", "reach"]) ok(weakRow(scanPersonData({ ...HIS, [k]: v })) && weakRow(scanPersonData({ ...HIS, [k]: [v] })), `an advert's line is read under ${k} (${JSON.stringify(v)})`);
    ok(scanPersonData({ ...AD, company: "Acme Robotics Inc", office: v }) === null && scanPersonData({ ...HIS, company_phone: v }) === null, `control: it withholds no employer that is no person, nor a company's own line (${v})`);
  }
  ok(scanPersonData({ ...HIS, external_id: "1-602-555-5780", posted: "2026-01-05", salary: "(40) 602,000", sku: "VP-2231", size: "(12) 602-5780 mm" }) === null, "control: an advert's numbers, days, pay and codes are no line");
  for (const k of ["reach", "office_phone"]) ok(weakRow(scanPersonData({ csv: `title,company,date_posted,apply_url,${k}\nCEO,Jane Doe,2026-01-05,${AD.apply_url},4155550132` })), `...and under a table's heading (${k})`);
  ok(scanPersonData({ ...AD, views: 4155552671, external_id: "4155552671", gh_jid: "4155552671", reference: "4155552671", salary_min: "4155552671", lat: "35.68700001" }) === null && scanPersonData({ ...AD, office: "12 Main St, Santa Fe" }) === null, "control: an advert's counts, numbers and office address are no line");
  // A short code beside a name and a contact may be a job's level: withheld weak, and never in a job's place.
  for (const [k, b] of Object.entries({
    title: { name: "Jane Doe", title: "CEO-01" }, level: { name: "Jane Doe", level: "VP-22" }, letters: { name: "Jane Doe", sku: "VP-BLU" }, joined: { name: "Jane Doe", sku: "CEO1" }, "beside words": { name: "Jane Doe", level: "VP-22 x 2" }, customer: { customer: "Jane Doe", sku: "VP-22" },
  })) ok(weakRow(scanPersonData([{ ...b, phone: PH }])) && weakRow(scanPersonData([{ phone: PH, ...b }])), `a short code beside a person's name and phone is a weak match (${k})`);
  ok(weakRow(scanPersonData([["Jane Doe", "VP-22", PH], ["Raj Patel", "CTO-01", PH]])) && weakRow(scanPersonData(`name,sku,phone\nJane Doe,VP-22,${PH}`)) && weakRow(scanPersonData("Jane Doe VP-22 919-555-0142\nRaj Patel CTO-01 919-555-0143")), "...in rows, in a table and in rows parted by spaces");
  ok(scanPersonData({ name: "Jane Doe", title: "CEO-01" })?.pattern === "person_role_record", "...and with no contact, a person's record as before");
  ok(strongRow(scanPersonData({ name: "Jane Doe", sku: "VP-BLU", phone: PH, role: "CEO" })) && strongRow(scanPersonData({ name: "Jane Doe", title: "VP", sku: "VP-22", phone: PH })), "a code beside a real job hides none of it");
  for (const k of ["product", "item_name", "city"]) ok(scanPersonData({ [k]: "Santa Rosa", sku: "VP-22", phone: PH }) === null, `control: a short code beside a name under ${k} is a product's`);

  // A row whose job may be a code counts only with the rows beside it: two other lines later, two real rows are read on their own.
  ok(strongRow(scanPersonData(`Jane Doe VP-22 ${PH}\nOpen 919-555-0111\nCall us 919-555-0112\nRaj Patel CTO 919-555-0143\nAnn Lee CEO 919-555-0144`)), "a row with a code, long past, does not weaken two real rows");
  // The caller's own name and code, or name and job, answered back are its own, whatever code or phone stands beside them.
  ok(scanPersonData([{ name: "Jane Doe", level: "VP-22", phone: PH }], { sent: { q: "Jane Doe", l: "VP-22" } }) === null && weakRow(scanPersonData([{ name: "Jane Doe", level: "VP-22", phone: PH }], { sent: { q: "Jane Doe" } })), "a name and a code the caller sent are an echo; the name alone is not");
  for (const b of [{ name: "Jane Doe", role: "CEO", sku: "VP-22", phone: PH }, { name: "Jane Doe", role: "CEO", phone: PH, sku: "VP-22" }]) ok(scanPersonData([b], { sent: { q: "Jane Doe", l: "CEO" } }) === null, `a code beside a name and a job the caller sent makes no match (${Object.keys(b)})`);
  // Digits under a posting's own keys for its days, pay and numbers are no line.
  for (const k of ["basesalary", "minsalary", "payrange", "dateposted", "validthrough", "applyby", "closingdate", "jobid", "vacancynumber", "postingurl", "employment_type"]) ok(scanPersonData({ ...HIS, [k]: "4155550132" }) === null, `ten digits under ${k} are no line`);

  // A product code holding a job's initials names no job.
  for (const [k, b] of Object.entries({
    "orders csv": `order_id,city,sku,qty,phone\n1001,Salt Lake City,VP-2231,2,919-555-0142\n1002,Santa Fe,CPO-118,1,919-555-0143`,
    "order record": { orders: [{ sku: "VP-2231", name: "Blue Ceramic Mug", phone: PH }] }, "a code inside": { rows: [{ product: "Blue Mug", ref: "ABC-VP-22", phone: PH }] }, "no separator": { rows: [["product", "ref", "phone"], ["Blue Mug", "CPO118", PH]] },
    "a code beside words": { product: "Blue Mug", line: "VP-2231 x 2 boxes", phone: PH }, "spaced under its key": { sku: "VP 2231", product: "Blue Mug", phone: PH }, "one figure under its key": { item_code: "cpo-7", product: "Blue Mug", phone: PH }, "no figure under its key": { sku: "VP-BLU-XL", product: "Blue Mug", phone: PH },
    "spaced under its heading": `date,sku,product,phone\n2026-01-02,VP 2231,Blue Mug,919-555-0142\n2026-01-03,CPO 7,Red Lamp,919-555-0143`, "name and title": { name: "Blue Mug", title: "VP-2231" }, "rows parted by spaces": "Blue Mug VP-2231 919-555-0142\nRed Lamp CPO-118 919-555-0143",
  })) ok(scanPersonData({ data: b }) === null, `a product code is no job (${k}: ${JSON.stringify(scanPersonData({ data: b }))})`);
  for (const t of ["VP", "CPO", "VP Sales", "VP-Sales", "SVP/CPO", "VP 2", "VP-2", "VP Sales VP-2231", "CPO, 2019-2024", "VP Sales 2024", "Engineer-2231", "VP-SALES-2024"]) ok(scanPersonData([{ name: "Jane Doe", role: t, phone: PH }])?.pattern === "person_role_row", `a job is a job whatever stands beside it (${t})`);
  // Under a job's own key or heading a job with figures is a job; under a product's title it is a code.
  for (const t of ["CEO-2019", "VP-EMEA-22", "CTO-01", "CEO/2019", "VP-2231"]) for (const k of ["job_title", "position", "role", "jobTitle"]) ok(scanPersonData({ name: "Jane Doe", [k]: t, phone: PH })?.pattern === "person_role_row", `a job under ${k} is a job, figures or not (${t})`);
  for (const [k, b] of Object.entries({ csv: { csv: `name,job_title,phone\nJane Doe,CEO-01,${PH}\nRaj Patel,CTO-02,${PH}` }, rows: { rows: [["name", "role", "phone"], ["Jane Doe", "CTO-01", PH]] }, list: { leads: [{ name: "Jane Doe", job_title: "CEO-01", phone: PH }, { name: "Raj Patel", job_title: "CTO-02", phone: PH }] }, "an address": { contact_name: "Jane Doe", job_title: "CEO-2019", email: "jane@acme.example" } }))
    ok(scanPersonData(b)?.pattern === "person_role_row", `...in a table or a list too (${k})`);
  // ...whatever the table's other headings, and in a list or a record under the job's key.
  for (const [k, b] of Object.entries({ "a customer's csv": { csv: `customer,job_title,phone\nJane Doe,CEO-01,${PH}\nRaj Patel,CTO-02,${PH}` }, "a company's csv": `company,role,phone\nJane Doe,CEO-01,${PH}\nRaj Patel,CTO-02,${PH}`, rows: { rows: [["customer", "job_title", "phone"], ["Jane Doe", "CEO-01", PH], ["Raj Patel", "CTO-02", PH]] }, columns: { customer: ["Jane Doe", "Raj Patel"], job_title: ["CEO-01", "CTO-02"], phone: [PH, PH] },
    list: { name: "Jane Doe", role: ["CEO-01"], phone: PH }, plural: { name: "Jane Doe", roles: ["CEO-2019"], phone: PH }, record: { name: "Jane Doe", role: { name: "CEO-01" }, phone: PH } })) ok(strongRow(scanPersonData(b)), `a job with figures under a job's key is a job (${k})`);
  for (const [k, b] of Object.entries({ "an order's positions": { product: "Blue Mug", positions: ["VP-2231"], phone: PH }, "an order's csv": `product,position,phone\nBlue Mug,VP-2231,${PH}\nRed Lamp,CPO-118,${PH}`, "an order's rows": { rows: [["product", "position", "phone"], ["Blue Mug", "VP-2231", PH]] }, "a list of codes": { product: "Blue Mug", codes: ["VP-2231"], phone: PH }, "titles": { product: "Blue Mug", titles: ["VP-2231"], phone: PH }, "a job's record": { product: "Blue Mug", job: { name: "VP-2231" }, phone: PH } })) ok(scanPersonData(b) === null, `a product's code is none (${k}: ${JSON.stringify(scanPersonData(b))})`);
  for (const k of ["product_title", "item_title"]) ok(scanPersonData({ name: "Blue Mug", [k]: "VP-2231", phone: PH }) === null, `a product's title may be its code (${k})`);
  // A longer code is the same weak match as a short one unless its key says it numbers a thing: figures added to
  // a title do not make it a code. A row with no headings and a bare "title" cannot say whose the code is.
  for (const [k, b] of Object.entries({ title: { name: "Jane Doe", title: "CEO-001", phone: PH }, level: { name: "Jane Doe", level: "VP-2231", phone: PH }, "a row": [["Jane Doe", "VP-2231", PH]], "rows": { rows: [["Jane Doe", "VP-2231", PH], ["Raj Patel", "CTO-1001", PH]] }, "a line": `Jane Doe,VP-2231,${PH}`, "a product-shaped name under name": { name: "Blue Mug", title: "VP-2231", phone: PH }, "no headings": [["Blue Mug", "CPO118", PH]] }))
    ok(weakRow(scanPersonData(b)), `a code of three figures or more beside a name and a phone is a weak match (${k}: ${JSON.stringify(scanPersonData(b))})`);
  for (const [k, b] of Object.entries({ sku: { name: "Jane Doe", sku: "VP-2231", phone: PH }, "order_no": { customer: "Jane Doe", order_no: "CPO-118", phone: PH }, ref: { name: "Jane Doe", ref: "CEO-001", phone: PH }, "invoice id": { name: "Jane Doe", invoiceId: "VP-2231", phone: PH }, "a table's heading": `customer,sku,phone\nJane Doe,VP-2231,${PH}`, "a list of codes": { name: "Jane Doe", codes: ["VP-2231"], phone: PH } }))
    ok(scanPersonData(b) === null, `control: under a key that numbers a thing a longer code stays a code (${k}: ${JSON.stringify(scanPersonData(b))})`);
  ok(scanPersonData([{ name: "Jane Doe", title: "CEO-001", phone: PH }], { sent: { q: "Jane Doe", l: "CEO-001" } }) === null, "control: a name and a longer code the caller sent are an echo");
  ok(strongRow(scanPersonData({ name: "Jane Doe", title: "CEO-001", role: "CEO", phone: PH })), "a longer code beside a real job hides none of it");
  // An order's SKU that is a job's initials alone is a code: delivered beside a product, a place or a company, a
  // weak match beside a person-shaped name.
  for (const [k, b] of Object.entries({
    "a product's csv": `order_id,product,sku,qty,phone\n1001,Blue Mug,VP,2,919-555-0142\n1002,Red Lamp,CPO,1,919-555-0143`, "a city's csv": `order_id,city,sku,qty,phone\n1001,Salt Lake City,VP,2,919-555-0142\n1002,Santa Fe,CPO,1,919-555-0143`,
    "a company's csv": `order_id,customer,sku,qty,phone\n1001,Acme Corp,VP,2,919-555-0142\n1002,Globex Inc,CPO,1,919-555-0143`, "a record": { orders: [{ sku: "VP", product: "Blue Mug", phone: PH }, { item_code: "cpo", item: "Red Lamp", phone: PH }] },
    "rows": { rows: [["product", "sku", "phone"], ["Blue Mug", "VP", PH], ["Red Lamp", "CPO", PH]] },
  })) ok(scanPersonData(b) === null, `an order whose SKU is a job's initials is delivered (${k}: ${JSON.stringify(scanPersonData(b))})`);
  for (const [k, b] of Object.entries({ "a customer": `order_id,customer,sku,qty,phone\n1001,Jane Doe,VP,2,919-555-0142\n1002,Raj Patel,CPO,1,919-555-0143`, "a name": { name: "Jane Doe", sku: "CPO", phone: PH } }))
    ok(weakRow(scanPersonData(b)), `...and beside a person-shaped name it is a weak match (${k}: ${JSON.stringify(scanPersonData(b))})`);
  for (const t of ["VP Sales", "VP-SALES", "SVP/CPO", "Vice President"]) ok(strongRow(scanPersonData([{ name: "Jane Doe", sku: t, phone: PH }])), `control: a job spelled out under a code's key is a job (${t})`);
  // An advert that names its employer: a name under a place's or a department's key that opens with a common
  // given name is read as the employer's would be (weak beside a line or an inbox). A place stays a place.
  for (const k of ["department", "city", "location", "category"]) {
    const b = { [k]: "Jane Doe", company: "Acme Inc", title: "CEO", datePosted: "2026-01-05", applyUrl: "https://jobs.example/a/1", phone: PH };
    ok(weakRow(scanPersonData(b)) && weakRow(scanPersonData({ jobs: [b, { ...b, [k]: "Raj Patel" }] })), `a person's name under ${k} of an advert with an employer is a weak match (${JSON.stringify(scanPersonData(b))})`);
    const { phone, ...quiet } = b;
    ok(scanPersonData(quiet) === null, `control: with no line or inbox the advert is delivered (${k})`);
  }
  ok(weakRow(scanPersonData({ csv: `title,company,city,date_posted,apply_url,phone\nCEO,Acme Inc,Jane Doe,2026-01-05,https://jobs.example/a/1,${PH}` })), "...and under a table's heading");
  for (const place of ["Salt Lake City", "Santa Rosa", "Glen Allen", "Fort Worth", "San Jose", "New York", "Carol Stream", "George Town", "Alexander City", "Virginia Beach", "Customer Success", "Supply Chain"])
    for (const k of ["city", "location", "department"]) ok(scanPersonData({ [k]: place, company: "Acme Inc", title: "CEO", datePosted: "2026-01-05", applyUrl: "https://jobs.example/a/1", phone: PH }) === null, `control: ${place} under ${k} of an advert is delivered`);
  for (const t of ["VP", "VP Sales", "VP-SALES", "CPO"]) ok(scanPersonData([{ name: "Jane Doe", sku: t, phone: PH }])?.pattern === "person_role_row", `...under a code's key too (${t})`);
  ok(scanPersonData("Jane Doe VP 919-555-0142\nRaj Patel CPO 919-555-0143")?.pattern === "person_role_row" && scanPersonData(`name,title,sku,phone\nJane Doe,VP,VP-2231,919-555-0142\nRaj Patel,CPO,CPO-118,919-555-0143`)?.pattern === "person_role_row", "a lead row with a code beside the job is still a lead row");
  ok(scanPersonData([{ sku: "VP-2231", email: "jane.doe@acme.example" }])?.pattern === "personal_email" && scanPersonData([{ sku: "VP-2231", customer: "Jane Doe", email: "jdoe@acme.example" }])?.pattern === "person_contact", "an order's own customer address is withheld whatever the code");
}
{
  // The readings a scan keeps for repeated keys are capped. Each key here comes twice in a row, so the map is
  // full before the last rows, and their keys (met twice too) are read past the cap: each is read as it is alone.
  const filler = Array.from({ length: 6000 }, (_, i) => ({ [`field_${i >> 1}_x`]: i }));
  const T = "+1 415 555 0199";
  for (const [k, row] of Object.entries({
    "a lead record": { name: "Jane Doe", title: "CEO", phone: T },
    "a name in a script with no capitals": { name: "\u674e\u5c0f\u660e", title: "CEO", phone: T },
    "a name field": { contact_name: "Jane Doe" },
    "a business's own line": { office_mobile: T },
  })) {
    const alone = JSON.stringify(scanPersonData([row, row])), past = JSON.stringify(scanPersonData([...filler, row, row]));
    ok(past === alone && (alone === "null") === (k === "a business's own line"), `past the cap, ${k} is read as it is alone (${past})`);
  }
  ok(scanPersonData(filler) === null, "control: the rows that fill the map name no person");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
