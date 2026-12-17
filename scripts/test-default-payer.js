#!/usr/bin/env node
// The server side of the local install as a default payer (agent402-mcp
// pay.fetch), and the card funnel's server events.
//
// Offline:
//   - /api/payee-screen (src/payee-screen.js): a listed address answers
//     listed:true, an unlisted one listed:false, with the yes or no only (no
//     entity, no SDN id, no asset); no list held is a 503 loaded:false, never a
//     "not listed"; a non-address is a 400 before the list is read; a limited
//     caller is a 429 with Retry-After.
//   - the payer check count (src/payer-checks.js): only purpose=pay counts; a
//     valid install header becomes a 16-hex one-way digest, never the id; any
//     other header shape counts with no install.
//   - the card funnel (src/posthog.js capturePostHogCardFunnel): a closed step
//     list, a door only when it is one of ours, a pack only when we sell it.
//   - the copy: the caps the site states (src/default-payer.js) equal the
//     package's defaults (mcp/outside-caps.js), and README, the wiki, /terms
//     and /privacy carry the lines that state who pays whom and who holds the key.
// Booted (FREE_MODE, POSTHOG_TEST_CAPTURE=1, port 0):
//   - GET /api/payee-screen answers (400 for a non-address; 503 or 200 for an
//     address, never a 404), and payment.info carries payOtherSellers;
//   - /api/index?seller=&purpose=pay with an install header records one
//     payer_check event carrying the digest and not the id; the same lookup
//     without purpose=pay records none (control).
//
//   node scripts/test-default-payer.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, existsSync } from "node:fs";
import { bootServer } from "./lib/boot-server.js";

process.env.POSTHOG_TEST_CAPTURE = "1";
const { createPayeeScreenRoute, payeeAddressShape } = await import("../src/payee-screen.js");
const { payerCheckEvent, installDigest, notePayerCheck, createPayerCheckCounter, PAYER_CHECKS_PER_MIN, INSTALLS_PER_ADDRESS_DAY } = await import("../src/payer-checks.js");
const { capturePostHogCardFunnel, setKnownCreditPacks, CARD_FUNNEL_STEPS, _testEventsForTest } = await import("../src/posthog.js");
const { OUTSIDE_CAPS, defaultPayerParagraph, outsideCapsSentence, TELEMETRY_OPT_OUT } = await import("../src/default-payer.js");

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

// --- the payee screen ---------------------------------------------------------------
function fakeRes() {
  const r = { statusCode: 200, headers: {}, body: null };
  r.set = (k, v) => { r.headers[k.toLowerCase()] = v; return r; };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}
const LISTED = "0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a";
const CLEAN = "0x1111111111111111111111111111111111111111";
let reads = 0;
const listedFn = (a) => { reads++; return a.toLowerCase() === LISTED ? { ok: false, reason: "listed", asset: "ETH", sdnId: "123", entity: "X" } : { ok: true }; };
{
  const route = createPayeeScreenRoute({ listed: listedFn });
  const hit = fakeRes(); route({ query: { address: LISTED } }, hit);
  ok(hit.statusCode === 200 && hit.body.listed === true && hit.body.loaded === true && hit.body.list === "OFAC SDN", "a listed payee answers listed:true");
  ok(Object.keys(hit.body).sort().join(",") === "address,list,listed,loaded", `the answer is the yes or no only, no entity, SDN id or asset (${Object.keys(hit.body).join(",")})`);
  const clean = fakeRes(); route({ query: { address: CLEAN } }, clean);
  ok(clean.statusCode === 200 && clean.body.listed === false, "control: an unlisted payee answers listed:false");
  ok(hit.headers["cache-control"] === "no-store" && clean.headers["cache-control"] === "no-store", "no answer is cached");
  const before = reads;
  const bad = fakeRes(); route({ query: { address: "not an address" } }, bad);
  const obj = fakeRes(); route({ query: { address: { toString: 1 } } }, obj);
  ok(bad.statusCode === 400 && obj.statusCode === 400 && reads === before, "a non-address is a 400 before the list is read");
  ok(payeeAddressShape("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU") && payeeAddressShape("GA" + "A".repeat(54)) && !payeeAddressShape("0x" + "1".repeat(41)), "Solana and Stellar shapes are read; a 41-byte hex is not");
  const down = createPayeeScreenRoute({ listed: () => ({ ok: false, reason: "unavailable" }) });
  const r503 = fakeRes(); down({ query: { address: CLEAN } }, r503);
  ok(r503.statusCode === 503 && r503.body.loaded === false && !("listed" in r503.body) && r503.headers["retry-after"], "no list held: 503 loaded:false with Retry-After, never a listed:false");
  const thrower = createPayeeScreenRoute({ listed: () => { throw new Error("boom"); } });
  const rt = fakeRes(); thrower({ query: { address: CLEAN } }, rt);
  ok(rt.statusCode === 503 && rt.body.loaded === false, "a screen that throws is a 503, never a clean answer");
  const limited = createPayeeScreenRoute({ listed: listedFn, limit: () => ({ limited: true, retryAfterSeconds: 42 }) });
  const r429 = fakeRes(); limited({ query: { address: CLEAN } }, r429);
  ok(r429.statusCode === 429 && r429.headers["retry-after"] === "42", "over the limit: 429 with Retry-After");
}

// --- the payer check count ----------------------------------------------------------
{
  const id = "0123456789abcdef0123456789abcdef";
  const req = (q, h) => ({ query: q, headers: h ? { "x-agent402-install": h } : {} });
  const ev = payerCheckEvent(req({ seller: "a.example", purpose: "pay" }, id), "index");
  ok(ev && ev.route === "index" && /^[0-9a-f]{16}$/.test(ev.install) && ev.install === installDigest(id) && !JSON.stringify(ev).includes(id), "purpose=pay with an install header: the digest, never the id");
  ok(payerCheckEvent(req({ seller: "a.example" }, id), "index") === null, "control: no purpose=pay, nothing counted");
  ok(payerCheckEvent(req({ seller: "a.example", purpose: "pay" }, "0123456789ABCDEF0123456789ABCDEF"), "reputation").install === null && payerCheckEvent(req({ purpose: "pay" }, "x".repeat(5000)), "index").install === null, "any other header shape counts with no install");
  ok(!JSON.stringify(payerCheckEvent(req({ seller: "secret-seller.example", purpose: "pay" }, id), "index")).includes("secret-seller"), "the seller looked up is not in the event");
  let seen = 0; notePayerCheck(req({ purpose: "pay" }, id), "index", () => { seen++; throw new Error("sink down"); });
  ok(seen === 1, "a failing sink never throws into the route");
}

// --- the payer check count is bounded per client address ------------------------
{
  const hex = (i) => i.toString(16).padStart(32, "0");
  const req = (ip, install) => ({ ip, query: { seller: "nosuch.example", purpose: "pay" }, headers: { "x-agent402-install": install } });
  // One address (rotated inside its /64) sending forged installs on every lookup.
  const note = createPayerCheckCounter();
  const events = [];
  for (let i = 0; i < 1000; i++) note(req(`2001:db8:a:b::${(i % 4000).toString(16)}`, hex(i)), "index", (e) => events.push(e));
  const installs = new Set(events.map((e) => e.install).filter(Boolean));
  ok(events.length <= PAYER_CHECKS_PER_MIN && events.length > 0, `1000 lookups from one /64 write at most ${PAYER_CHECKS_PER_MIN} events (${events.length})`);
  ok(installs.size <= INSTALLS_PER_ADDRESS_DAY, `forged installs from one address count at most ${INSTALLS_PER_ADDRESS_DAY} a day (${installs.size})`);
  // Parallel lookups from the same client share the bound.
  const par = createPayerCheckCounter(); const pe = [];
  await Promise.all(Array.from({ length: 200 }, (_, i) => Promise.resolve().then(() => par(req(`198.51.100.7`, hex(i)), "reputation", (e) => pe.push(e)))));
  ok(pe.length <= PAYER_CHECKS_PER_MIN, `200 parallel lookups from one address write at most ${PAYER_CHECKS_PER_MIN} events (${pe.length})`);
  // Controls: another address is counted with its install; a repeat install is kept past the cap.
  const other = []; note(req("203.0.113.9", hex(7)), "index", (e) => other.push(e));
  ok(other.length === 1 && other[0].install === installDigest(hex(7)), "CONTROL: a different address is still counted with its install");
  const same = createPayerCheckCounter(); const se = [];
  for (let i = 0; i < 6; i++) same(req("192.0.2.1", hex(i % 2)), "index", (e) => se.push(e));
  ok(se.length === 6 && se.every((e) => e.install), "CONTROL: one install looking up again and again keeps its digest");
}

// --- the card funnel ----------------------------------------------------------------
{
  setKnownCreditPacks(["credits-10", "credits-25"]);
  const events = _testEventsForTest();
  const n0 = events.length;
  capturePostHogCardFunnel({ step: "checkout_started", door: "account", pack: "credits-10", priceUsd: 10 });
  capturePostHogCardFunnel({ step: "checkout_refused", door: "elsewhere", pack: "../../etc/passwd" });
  capturePostHogCardFunnel({ step: "drop table", door: "account" });
  capturePostHogCardFunnel({ step: "first_call" });
  const got = events.slice(n0).filter((e) => e.event === "card_funnel");
  ok(got.length === 3, `an unknown step is dropped (${got.length} events)`);
  ok(got[0].properties.door === "account" && got[0].properties.pack === "credits-10" && got[0].properties.priceUsd === 10, "a started checkout carries its door, pack and price");
  ok(got[1].properties.door === null && got[1].properties.pack === "unknown", "a door or pack we do not name is not exported as given");
  ok(CARD_FUNNEL_STEPS.join(",") === "checkout_started,checkout_refused,paid,first_call", "the step list is closed");
  ok(got.every((e) => !/@|a402_/.test(JSON.stringify(e.properties))), "no email or key in any funnel event");
}

// --- the copy -------------------------------------------------------------------------
{
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const para = defaultPayerParagraph();
  ok(read("README.md").includes(para), "README carries the default-payer paragraph word for word");
  ok(read("wiki/MCP-Connector.md").includes(para), "the wiki's MCP page carries it word for word");
  ok(/\$0\.50 a call, \$5\.00 a day and \$2\.00 a day to one seller/.test(outsideCapsSentence()) && /under \$0\.05/.test(outsideCapsSentence()), "the caps sentence reads the owner's defaults");
  const capsFile = new URL("../mcp/outside-caps.js", import.meta.url);
  if (existsSync(capsFile)) {
    const pkg = await import(capsFile.href);
    const key = { perCall: "perCall", perDay: "perDay", perSellerDay: "perSellerDay", autoPay: "auto" };
    ok(Object.entries(OUTSIDE_CAPS).every(([k, c]) => pkg.OUTSIDE_DEFAULTS[key[k]] === c.usd && pkg.OUTSIDE_ENV[key[k]] === c.env), "the site's caps and setting names equal the package's, one by one");
  } else ok(false, "the package's caps module (mcp/outside-caps.js) is present");
  const termsSrc = read("src/terms.js"), privSrc = read("src/privacy.js");
  ok(/id="paying-other-sellers"/.test(termsSrc) && /does not receive, hold, transmit or exchange it/.test(termsSrc) && /OFAC SDN list/.test(termsSrc) && /cannot\s+refund or reverse it/.test(termsSrc) && /Credits and the hosted connector never pay another seller/.test(termsSrc), "/terms: the user pays the seller directly, we are not a party, final, sanctions, credits never pay others");
  ok(/through your own Link account/.test(termsSrc) && /never sees your card details/.test(termsSrc) && /Coinbase sells the USDC to you under its own terms/.test(termsSrc) && /not a party to that purchase/.test(termsSrc), "/terms: card payments through the user's own Link account, and the funding link's purchase is Coinbase's");
  ok(/id="onramp-session"/.test(privSrc) && /pass that address, the network and the asset \(USDC\) to\s+Coinbase only/.test(privSrc) && /do not keep the\s+address/.test(privSrc) && /proves it holds the\s+address/.test(privSrc) && /no card or Link account detail reaches us/.test(privSrc), "/privacy: the onramp route passes the address to Coinbase and keeps nothing; no card detail reaches us");
  ok(/id="install-id"/.test(privSrc) && privSrc.includes(TELEMETRY_OPT_OUT) && /one-way digest/.test(privSrc) && /id="payee-screen"/.test(privSrc) && /not kept/.test(privSrc), "/privacy: the install id, its digest and opt-out, and the payee screen that keeps nothing");
}

// --- booted ---------------------------------------------------------------------------
{
  const srv = await bootServer({ stores: "default-payer", env: { FREE_MODE: "true", NODE_ENV: "test", POSTHOG_TEST_CAPTURE: "1", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off" } });
  try {
    const bad = await fetch(`${srv.url}/api/payee-screen?address=nope`);
    ok(bad.status === 400, `GET /api/payee-screen with a non-address answers 400 (${bad.status})`);
    const r = await fetch(`${srv.url}/api/payee-screen?address=${CLEAN}`);
    const j = await r.json().catch(() => ({}));
    ok((r.status === 503 && j.loaded === false) || (r.status === 200 && j.listed === false), `GET /api/payee-screen with an address is served (${r.status})`);
    const id = "fedcba9876543210fedcba9876543210";
    const mark = srv.log().length;
    await fetch(`${srv.url}/api/index?seller=nobody.example&purpose=pay`, { headers: { "x-agent402-install": id } });
    await fetch(`${srv.url}/api/reputation?seller=nobody.example`, { headers: { "x-agent402-install": id } });
    await new Promise((res) => setTimeout(res, 300));
    const lines = srv.log().slice(mark).split("\n").filter((l) => l.includes("[posthog-test]") && l.includes("payer_check"));
    ok(lines.length === 1 && lines[0].includes(installDigest(id)) && !lines[0].includes(id), `the server counts the purpose=pay lookup once, with the digest only (${lines.length})`);
    const mcp = await fetch(`${srv.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "payment.info", arguments: {} } }) });
    const txt = await mcp.text();
    ok(txt.includes("payOtherSellers") && txt.includes("is not a party to that sale"), "payment.info carries payOtherSellers");
  } finally { await srv.stop(); }
}

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
