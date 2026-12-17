#!/usr/bin/env node
// Lightning beside the other ways to pay (src/lightning-pay-copy.js
// lightningListing): the homepage, /pricing and GET /api/rails.
//
//   node scripts/test-lightning-listed.js     (offline, test wallet, port 0)
//
// - Every wire on: each surface names Lightning, links /docs/Lightning, and
//   states the floor read from LIGHTNING_MIN_PRICE_USD; the pages carry the
//   shared paid-before-the-run note (LIGHTNING_CHARGE_NOTE). /api/rails adds
//   a top-level `lightning` object (wires, floor, the route kinds it is never
//   offered on, the note, the wiki page) and leaves `rails` and its counts
//   exactly as the off boot answers them.
// - One wire on: only that wire is named.
// - Every wire off (control): no surface names Lightning, and each page is
//   the on render with the Lightning fragments removed, byte for byte.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { randomBytes } from "node:crypto";
import { bootPaidServer } from "./lib/paid-boot.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const SEED = randomBytes(6).toString("hex");
const ON = { MPP_SECRET_KEY: randomBytes(16).toString("hex"), MPP_LIGHTNING: "on", X402_LNBTC: "on", L402: "on", LIGHTNING_NETWORK: "mainnet", LIGHTNING_WALLET_MNEMONIC: `test-fake:${SEED}`, LIGHTNING_MEMORY_STORE: "on", LIGHTNING_TEST_RATE_USD: "90000", LIGHTNING_MIN_PRICE_USD: "0.004" };
const OFF_KEYS = ["MPP_LIGHTNING", "X402_LNBTC", "L402", "LIGHTNING_NETWORK", "LIGHTNING_WALLET_MNEMONIC", "LIGHTNING_MEMORY_STORE", "LIGHTNING_TEST_RATE_USD", "LIGHTNING_MIN_PRICE_USD"];
const setEnv = (on) => { for (const k of OFF_KEYS) delete process.env[k]; if (on) Object.assign(process.env, on); else process.env.MPP_SECRET_KEY = ON.MPP_SECRET_KEY; };
const noVersion = (h) => h.replace(/\?v=[a-z0-9]+/g, "?v=X");

const { LIGHTNING_CHARGE_NOTE } = await import("../src/lightning-rail.js");
const { lightningListing, LIGHTNING_NOT_OFFERED } = await import("../src/lightning-pay-copy.js");
const { ledgerHomePage } = await import("../src/ledger-home.js");
const { ledgerPricingPage } = await import("../src/ledger-pricing.js");
const CAT = { "GET /api/a": { slug: "a", price: "$0.01", category: "data", route: "GET /api/a" } };
const home = () => noVersion(ledgerHomePage("https://agent402.tools", CAT, {}, null, [], { chainsOffered: 3, mpp: true }));
const pricing = () => noVersion(ledgerPricingPage("https://agent402.tools", CAT));
const NOTE_HTML = LIGHTNING_CHARGE_NOTE.replace(/&/g, "&amp;");

// ---- in process: the page renders, on and off.
{
  setEnv(null);
  const homeOff = home(), pricingOff = pricing();
  ok(lightningListing() === null, "off: the listing is null");
  ok(homeOff.includes('class="hm-marks"') && pricingOff.includes('id="chains"'), "control: the off renders carry the sections Lightning joins");
  ok(!/Lightning|lnbtc|L402/.test(homeOff), "off: the homepage names no Lightning option");
  ok(!/Lightning|lnbtc|L402/.test(pricingOff), "off: /pricing names no Lightning option");

  setEnv(ON);
  const homeOn = home(), pricingOn = pricing();
  const mark = /<a href="\/docs\/Lightning" title="[^"]*">Lightning<\/a>/;
  ok(/settles on<\/span>[^\n]*<a href="\/docs\/Lightning" title="[^"]*">Lightning<\/a><\/div>/.test(homeOn), "on: the homepage's settles-on row has a Lightning mark linking /docs/Lightning");
  const title = (/<a href="\/docs\/Lightning" title="([^"]*)"/.exec(homeOn)?.[1] || "").replace(/&#39;|&#x27;/g, "'");
  ok(title === "Bitcoin over Lightning, in sats: MPP lightning, x402 exact on lnbtc and L402. Lightning pays this server's own tools priced $0.004 or more. It is not offered on identity-bound routes, routes that buy from an outside seller, routes whose effect outlives the answer, long-running routes, routes metered by how much each request uses, or marketplace copies.", "on: the mark names the three wires, the floor read from the setting and the route kinds it is not offered on");
  ok(homeOn.includes("pays most of our own tools priced $0.004 or more. " + NOTE_HTML), "on: the homepage's agents card states the floor and the shared paid-before-the-run note");
  const pl = /<p id="lightning"[^>]*>([\s\S]*?)<\/p>/.exec(pricingOn)?.[1] || "";
  ok(pl.includes('<a href="/docs/Lightning"') && pl.includes("MPP lightning, x402 exact on lnbtc and L402") && pl.includes("priced $0.004 or more"), "on: /pricing names the wires and the floor and links /docs/Lightning");
  ok(pl.includes("identity-bound routes") && pl.includes("long-running routes, routes metered by how much each request uses") && pl.includes(NOTE_HTML), "on: /pricing names the route kinds it is not offered on and the shared note");

  // The only change on: the fragments. Removed, the on page is the off page.
  // The shell writes each style attribute's rule into the head
  // (src/style-attributes.js), so a fragment's own rules leave with it: the
  // rules are compared apart, as the set the on page adds to the off page's.
  const rulesOf = (h) => [...h.matchAll(/\n(\[data-style="[^\n]*)/g)].map((m) => m[1]);
  const noRules = (h) => h.replace(/\n\[data-style="[^\n]*/g, "");
  const homeStripped = noRules(homeOn).replace(/ Bitcoin over <a href="\/docs\/Lightning"[\s\S]*?on your claim\./, "").replace(mark, "");
  ok(homeStripped === noRules(homeOff), "control: the homepage on, less its Lightning fragments, is the off page byte for byte");
  ok(noRules(pricingOn).replace(/\n {8}<p id="lightning"[^>]*>[\s\S]*?<\/p>/, "") === noRules(pricingOff), "control: /pricing on, less its Lightning paragraph, is the off page byte for byte");
  ok([homeOff, pricingOff].every((off, i) => { const on = new Set(rulesOf([homeOn, pricingOn][i])); return rulesOf(off).every((r) => on.has(r)); }), "control: every style rule the off pages carry, the on pages carry too");

  setEnv({ ...ON, MPP_LIGHTNING: "", X402_LNBTC: "" });
  ok(/by L402\./.test(pricing()) && !/lnbtc/.test(pricing()), "one wire on: /pricing names that wire alone");
  ok(JSON.stringify(lightningListing("https://x").api.wires) === '["l402"]', "one wire on: the listing's wires are that wire alone");
  setEnv(null);
}

// ---- booted: /api/rails and the served pages.
const readRails = async (base) => { const r = await fetch(`${base}/api/rails`); return { status: r.status, body: await r.json() }; };
let offRails = null;
{
  const s = await bootPaidServer({ label: "ln-listed-off", env: { MPP_SECRET_KEY: ON.MPP_SECRET_KEY } });
  try {
    offRails = await readRails(s.url);
    ok(offRails.status === 200 && Array.isArray(offRails.body.rails) && offRails.body.rails.length > 0, "control: the off boot answers /api/rails with its chains");
    ok(!("lightning" in offRails.body) && !/lightning|lnbtc/i.test(JSON.stringify(offRails.body)), "off: /api/rails carries no Lightning field");
    const [h, p] = await Promise.all([fetch(`${s.url}/`).then((r) => r.text()), fetch(`${s.url}/pricing`).then((r) => r.text())]);
    ok(h.includes('class="hm-marks"') && !h.includes("/docs/Lightning"), "off: the served homepage names no Lightning option");
    ok(p.includes('id="chains"') && !p.includes("/docs/Lightning"), "off: the served /pricing names no Lightning option");
  } finally { await s.stop(); }
}
{
  const s = await bootPaidServer({ label: "ln-listed-on", env: ON });
  try {
    const { status, body } = await readRails(s.url);
    const ln = body.lightning || {};
    ok(status === 200 && ln.offered === true, "on: /api/rails has a top-level lightning object");
    ok(JSON.stringify(ln.wires) === '["mpp","lnbtc","l402"]', "on: it names the wires that are on");
    ok(ln.minPriceUsd === 0.004, "on: its floor is read from LIGHTNING_MIN_PRICE_USD");
    ok(ln.note === LIGHTNING_CHARGE_NOTE, "on: its note is the shared paid-before-the-run sentence");
    ok(typeof ln.docs === "string" && ln.docs.endsWith("/docs/Lightning"), "on: it links the wiki page");
    ok(JSON.stringify(ln.notOffered) === JSON.stringify(LIGHTNING_NOT_OFFERED) && ln.notOffered.includes("identity-bound"), "on: it names the route kinds it is never offered on");
    ok(JSON.stringify(body.rails) === JSON.stringify(offRails.body.rails) && body.configured === offRails.body.configured && body.offered === offRails.body.offered && body.degraded === offRails.body.degraded, "on: rails and its counts answer exactly as off (Lightning is not a chain)");
    const { lightning: _l, asOf: _a, ...restOn } = body; const { asOf: _b, ...restOff } = offRails.body;
    ok(JSON.stringify(restOn) === JSON.stringify(restOff), "on: every other field answers as off");
    const [h, p] = await Promise.all([fetch(`${s.url}/`).then((r) => r.text()), fetch(`${s.url}/pricing`).then((r) => r.text())]);
    ok(/<a href="\/docs\/Lightning" title="[^"]*\$0\.004 or more/.test(h) && h.includes("priced $0.004 or more. " + NOTE_HTML), "on: the served homepage lists Lightning with the floor and the note");
    ok(/<p id="lightning"[^>]*>Bitcoin pays in sats over <a href="\/docs\/Lightning"/.test(p) && p.includes("$0.004 or more"), "on: the served /pricing lists Lightning with the floor");
  } finally { await s.stop(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
