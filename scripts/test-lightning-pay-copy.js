#!/usr/bin/env node
// What a buyer reads about paying over Lightning (src/lightning-pay-copy.js),
// held to the switches and to the code:
//
//   node scripts/test-lightning-pay-copy.js     (offline, test wallet, port 0)
//
// - Every wire off: /how-to-pay, /llms-full.txt and /docs name no Lightning
//   option (control: the same boot serves every other section).
// - Every wire on: /how-to-pay has the Lightning section with a row and a
//   client per wire, the floor and the invoice's life read from the settings,
//   and the refund claim; /llms-full.txt carries the paragraph; /docs points
//   from its landing at the wiki page.
// - The clients the page prints are run as printed (only the URL and the
//   wallet's payInvoice are supplied): each wire pays one GET and answers
//   200 with the receipt the table names. The page's refund claim, made with
//   the offerProof each client names, claims a failed run's payment.
// - One wire off at a time: its row, its client and its offerProof clause
//   leave the page while the other wires stay.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { randomBytes, createHash } from "node:crypto";
import { Challenge, Credential } from "mppx";
import { bootPaidServer } from "./lib/paid-boot.js";
import { decodeEntities } from "./lib/html-text.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const { fakePreimageFor } = await import("../src/lightning-wallet.js");
const { decodeBolt11, encodeBolt11 } = await import("../src/bolt11.js");
const { usdText } = await import("../src/lightning-pay-copy.js");

ok(usdText(0.005) === "$0.005" && usdText(0.05) === "$0.05" && usdText(1) === "$1.00" && usdText(0.0125) === "$0.0125", "unit: prices print as the pages print them");

const SEED = randomBytes(6).toString("hex");
const payInvoice = async (bolt11) => {
  const h = decodeBolt11(bolt11).paymentHash;
  for (let n = 1; n < 2000; n++) { const p = fakePreimageFor(SEED, n); if (createHash("sha256").update(Buffer.from(p, "hex")).digest("hex") === h) return p; }
  throw new Error("the test wallet holds no preimage for this invoice");
};
const ALL = { MPP_SECRET_KEY: randomBytes(16).toString("hex"), MPP_LIGHTNING: "on", X402_LNBTC: "on", L402: "on", LIGHTNING_NETWORK: "mainnet", LIGHTNING_WALLET_MNEMONIC: `test-fake:${SEED}`, LIGHTNING_MEMORY_STORE: "on", LIGHTNING_TEST_RATE_USD: "90000", LIGHTNING_MIN_PRICE_USD: "0.004", LIGHTNING_INVOICE_EXPIRY_SECONDS: "480" };
const get = async (base, path) => (await fetch(base + path)).text();
const lightningSection = (html) => (/<section id="lightning"[\s\S]*?<\/section>/.exec(html) || [""])[0];
// Tags removed until none is left (one pass can leave a tag that two half-tags formed).
const stripTagsFully = (h) => { let prev; do { prev = h; h = h.replace(/<[^>]*>/g, ""); } while (h !== prev); return h.replace(/[<>]/g, ""); };
const preBlocks = (html) => [...html.matchAll(/<div class="ml-code-head"><span>([^<]*)<\/span><\/div><pre>([\s\S]*?)<\/pre>/g)].map((m) => ({ label: decodeEntities(m[1]), code: decodeEntities(stripTagsFully(m[2])) }));

// Run a printed client as printed: its import line is satisfied here, its URL
// pointed at this boot; it returns the response and the values it bound.
async function runClient(code, url) {
  const body = code.replace(/^import .*$/m, "").replace(/const url = "[^"]*";/, `const url = ${JSON.stringify(url)};`).replace(/console\.log\([^;]*\);/, "");
  const AsyncFunction = (async () => {}).constructor;
  const fn = new AsyncFunction("fetch", "Buffer", "payInvoice", "Challenge", "Credential", `${body}\nreturn { res, preimage, quote, ...(typeof challenge !== "undefined" ? { challenge } : {}), ...(typeof accepted !== "undefined" ? { accepted } : {}), ...(typeof macaroon !== "undefined" ? { macaroon } : {}) };`);
  return fn(fetch, Buffer, payInvoice, Challenge, Credential);
}

// ---- every wire off.
{
  const s = await bootPaidServer({ label: "ln-copy-off", env: { MPP_SECRET_KEY: ALL.MPP_SECRET_KEY } });
  try {
    const page = await get(s.url, "/how-to-pay"), llms = await get(s.url, "/llms-full.txt"), docs = await get(s.url, "/docs");
    ok(page.includes('id="mpp"') && page.includes('id="free"') && llms.includes("**MPP clients are first-class"), "control: the off boot serves every other section");
    ok(!/lightning|lnbtc|L402/i.test(page), "off: /how-to-pay names no Lightning option");
    ok(!/\*\*Lightning|lnbtc|L402|refund-claim/.test(llms), "off: /llms-full.txt names no Lightning option");

    // The wiki page itself is the software's documentation, scoped to the
  // switches like every other off-by-default option the sidebar lists.
  ok(!/Bitcoin: <a [^>]*href="\/docs\/Lightning"/.test(docs), "off: the /docs landing does not point at the Lightning page");
    ok(/>01 \/ THE RULE</.test(page) && />04 \/ PREPAID CREDITS</.test(page) && />05 \/ MANY CALLS</.test(page) && />09 \/ WHERE TO CHECK</.test(page), "off: the sections are numbered as before, without a gap");
  } finally { await s.stop(); }
}

// ---- every wire on.
const srv = await bootPaidServer({ label: "ln-copy-on", env: ALL });
try {
  const page = await get(srv.url, "/how-to-pay"), llms = await get(srv.url, "/llms-full.txt"), docs = await get(srv.url, "/docs");
  const sec = lightningSection(page);
  ok(sec && page.includes('href="#lightning"'), "on: /how-to-pay has the Lightning section and its contents link");
  ok(/>04 \/ LIGHTNING</.test(sec) && />05 \/ PREPAID CREDITS</.test(page) && />10 \/ WHERE TO CHECK</.test(page), "on: the Lightning section takes its number in reading order");
  ok(sec.includes("$0.004 or more") && sec.includes("payable for 8 minutes"), "on: the floor and the invoice's life are read from the settings");
  for (const w of ["MPP lightning", "x402 lnbtc", "L402"]) ok(sec.includes(`>${w}<`), `on: the table has the ${w} row`);
  ok(sec.includes("/api/lightning/refund-claim") && sec.includes("the id of the Payment challenge you paid") && sec.includes("extra.refundToken of the accepts entry you paid") && sec.includes("the macaroon you paid with"), "on: the refund claim names each wire's offerProof");
  ok(/bitcoin in sats over Lightning, on routes priced \$0\.004 or more/.test(page), "on: the MPP methods table lists the lightning method");
  ok(/<td[^>]*>[^<]*<span[^>]*>Lightning<\/span><\/td><td[^>]*>Paid before the run/.test(page), "on: the failed-call table has the Lightning row");
  ok(llms.includes("**Lightning (bitcoin in sats, paid before the run).**") && llms.includes("/api/lightning/refund-claim") && llms.includes("lnbtc:000000000019d6689c085ae165831e93") && llms.includes("Authorization: L402"), "on: /llms-full.txt carries the paragraph");
  ok(/Bitcoin: <a [^>]*href="\/docs\/Lightning"/.test(docs), "on: the /docs landing points at the Lightning page");

  // The printed clients, run as printed.
  const blocks = preBlocks(sec);
  const client = (needle) => blocks.find((b) => b.label.startsWith(needle));
  const url = `${srv.url}/api/x402-trending`;
  const mpp = await runClient(client("MPP lightning").code, url);
  const mr = mpp.res.headers.get("payment-receipt");
  ok(mpp.res.status === 200 && mr && JSON.parse(Buffer.from(mr, "base64url").toString()).reference === decodeBolt11(mpp.challenge.request.methodDetails.invoice).paymentHash, `the printed MPP client pays: ${mpp.res.status}, Payment-Receipt names the payment hash`);
  const x = await runClient(client("x402 exact on lnbtc").code, url);
  const xr = x.res.headers.get("payment-response") ? JSON.parse(Buffer.from(x.res.headers.get("payment-response"), "base64").toString()) : null;
  ok(x.res.status === 200 && xr?.success === true && xr.transaction === decodeBolt11(x.accepted.extra.invoice).paymentHash && !("payer" in xr), `the printed x402 lnbtc client pays: ${x.res.status}, PAYMENT-RESPONSE names the payment hash and no payer`);
  const l = await runClient(client("L402").code, url);
  ok(l.res.status === 200 && !l.res.headers.get("payment-receipt") && !l.res.headers.get("payment-response"), `the printed L402 client pays: ${l.res.status}, with no receipt header`);
  const again = await fetch(url, { headers: { Authorization: `L402 ${l.macaroon}:${l.preimage}` } });
  ok(again.status === 402, "the same proof sent again is refused");

  // A failed run, claimed back with the offerProof each client names.
  const failing = `${srv.url}/api/x402-audit`; // no url: refused after the payment
  const proofOf = { "MPP lightning": (r) => r.challenge.id, "x402 exact on lnbtc": (r) => r.accepted.extra.refundToken, L402: (r) => r.macaroon };
  for (const [label, proof] of Object.entries(proofOf)) {
    const r = await runClient(client(label).code, failing);
    const body = await r.res.json();
    ok(r.res.status === 400 && body.charged === true && body.refundOwed === true && /^[0-9a-f]{64}$/.test(body.paymentHash) && /\/api\/lightning\/refund-claim$/.test(body.refundClaim), `${label}: the failure body carries what the page says (${r.res.status})`);
    await waitUntil(async () => (await (await fetch(`${srv.url}/api/lightning/refund-claim?paymentHash=${body.paymentHash}`)).json()).refund === "owed", { stepMs: 100 });
    const sats = decodeBolt11(r.challenge?.request.methodDetails.invoice || r.accepted?.extra.invoice || /invoice="([^"]+)"/.exec(r.quote.headers.get("www-authenticate"))[1]).amountMsat;
    const invoice = encodeBolt11({ network: "mainnet", amountMsat: sats, paymentHash: randomBytes(32).toString("hex"), paymentSecret: randomBytes(32).toString("hex"), description: "refund", expirySeconds: 3 * 86400, privateKey: randomBytes(32) });
    const c = await fetch(`${srv.url}/api/lightning/refund-claim`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ preimage: r.preimage, offerProof: proof(r), invoice }) });
    const cb = await c.json();
    const st = await (await fetch(`${srv.url}/api/lightning/refund-claim?paymentHash=${body.paymentHash}`)).json();
    ok(c.status === 200 && cb.claimed === true && cb.refund === "owed" && st.claimed === true && st.refund === "owed", `${label}: the page's claim, with that offerProof, claims it`);
  }
} finally { await srv.stop(); }

// ---- one wire off at a time.
for (const [off, row, label, proof] of [["MPP_LIGHTNING", "MPP lightning", "MPP lightning", "the id of the Payment challenge you paid"], ["X402_LNBTC", "x402 lnbtc", "x402 exact on lnbtc", "extra.refundToken"], ["L402", "L402", "L402", "the macaroon you paid with"]]) {
  const s = await bootPaidServer({ label: `ln-copy-${off.toLowerCase()}`, env: { ...ALL, [off]: "" } });
  try {
    const sec = lightningSection(await get(s.url, "/how-to-pay"));
    const others = ["MPP lightning", "x402 lnbtc", "L402"].filter((w) => w !== row);
    ok(sec && !sec.includes(`>${row}<`) && !preBlocks(sec).some((b) => b.label.startsWith(label)) && !sec.includes(proof) && others.every((w) => sec.includes(`>${w}<`)), `${off} off: its row, client and offerProof leave the page; the other wires stay`);
  } finally { await s.stop(); }
}

console.log(`\ntest-lightning-pay-copy: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
