#!/usr/bin/env node
// Lightning on a booted paid server, end to end, with the in-memory test
// wallet (`test-fake:<seed>`, refused in production) and a fixed test rate:
//
//   node scripts/test-lightning-surfaces.js
//
// OFF (no Lightning settings): no 402 carries a lightning challenge, and no
// public surface names Lightning: llms.txt, openapi.json, /.well-known/x402,
// /api/pricing, the conformance document, /api/gateway-status; the refund
// claim route is not there.
// ON: a priced own tool's 402 carries the lightning challenge; an
// identity-bound route (my-usage) and a route-execute route do not; the
// surfaces name it; paying with the preimage serves the call once (a second
// send is refused), with a Payment-Receipt naming the payment hash; a run
// that answers 400 after the payment is owed under its payment hash; the
// buyer's refund claim is taken once; the operator send's dry run passes and
// a send the wallet cannot pay leaves the row owed. The status words appear.
// The /docs/Lightning page, its sitemap entry, its sidebar link and links to
// it from other docs pages are there only while a Lightning switch is on.
import "./lib/offline-stores.js";
import { waitUntil } from "./lib/wait-until.js";
import { randomBytes, createHash, generateKeyPairSync } from "node:crypto";
import { Challenge, Credential } from "mppx";
import { bootPaidServer } from "./lib/paid-boot.js";
import { fakePreimageFor } from "../src/lightning-wallet.js";
import { encodeBolt11 } from "../src/bolt11.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const SURFACES = ["/llms.txt", "/openapi.json", "/.well-known/x402", "/api/pricing", "/.well-known/agent402-conformance.json", "/api/gateway-status"];
const lightningChallenge = (www) => {
  for (const p of String(www || "").split(/,\s*(?=Payment\s)/)) { try { const c = Challenge.deserialize(p.trim()); if (c.method === "lightning") return c; } catch { /* another */ } }
  return null;
};
const OWN_TOOL = "/api/bestsellers";
// The Lightning doc page as one state reads it: the page, the sitemap, and the
// sidebar and body of a page that links to it.
async function lightningDoc(url) {
  const page = await fetch(`${url}/docs/Lightning`);
  const sitemap = await (await fetch(`${url}/sitemap.xml`)).text();
  const mpp = await (await fetch(`${url}/docs/Paying-with-MPP`)).text();
  return { status: page.status, body: await page.text(), inSitemap: sitemap.includes("/docs/Lightning<"), linked: /href="\/docs\/Lightning"/.test(mpp) };
}
const TOKEN = randomBytes(16).toString("hex");
const common = { MPP_SECRET_KEY: randomBytes(16).toString("hex"), AGENT402_OPERATOR_TOKEN: TOKEN };

// ---------------------------------------------------------------- OFF
{
  const srv = await bootPaidServer({ label: "ln-off", env: { ...common } });
  try {
    const r = await fetch(`${srv.url}${OWN_TOOL}`);
    ok(r.status === 402 && /method="evm"/.test(r.headers.get("www-authenticate") || "") && !lightningChallenge(r.headers.get("www-authenticate")), "off: a priced 402 carries MPP challenges and no lightning challenge");
    for (const p of SURFACES) {
      const t = await (await fetch(`${srv.url}${p}`)).text();
      ok(!/lightning/i.test(t), `off: ${p} does not name Lightning`);
    }
    const d = await lightningDoc(srv.url);
    ok(d.status === 404 && !/Lightning \(bitcoin\)<\/h1>/.test(d.body), `off: /docs/Lightning answers the docs not-found (${d.status})`);
    ok(!d.inSitemap, "off: the sitemap does not list /docs/Lightning");
    ok(!d.linked, "off: no docs page (sidebar or body) links to /docs/Lightning");
    const c = await fetch(`${srv.url}/api/lightning/refund-claim?paymentHash=${"0".repeat(64)}`);
    ok(c.status === 404 && (await c.json()).errorCode === "not_found", "off: the refund claim route is not there");
    ok(/lightning mpp: off \(missing [^)]*MPP_LIGHTNING=on/.test(srv.log()) && !/test-fake|seed/.test(srv.log().split("\n").filter((l) => /lightning/.test(l)).join("\n")), "off: the boot line names the missing settings, never a value");
  } finally { await srv.stop(); }
}

// ---------------------------------------------------------------- ON
const SEED = randomBytes(6).toString("hex");
const RATE = String(20_000 + Math.floor(Math.random() * 180_000));
// A signing key of the suite's own, so a Lightning sale's signed receipt is read too.
const RECEIPT_KEY = Buffer.from(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64");
// The sales ledger of this boot, read for the sale row's buyer location, and a
// CDN in front of it (the origin secret proves a request came through it).
const { mkdtempSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const SALES_DB = join(mkdtempSync(join(tmpdir(), "ln-sales-")), "sales.db");
const ORIGIN_SECRET = randomBytes(16).toString("hex");
const srv = await bootPaidServer({ label: "ln-on", env: { ...common, SALES_LEDGER_DB: SALES_DB, CDN_PROXY: "cloudflare", CDN_ORIGIN_SECRET: ORIGIN_SECRET, TRUST_PROXY_HOPS: "1", RECEIPT_SIGNING_KEY: RECEIPT_KEY, RECEIPT_SIGNING_KEY_ID: "test-ln", MPP_LIGHTNING: "on", LIGHTNING_NETWORK: "regtest", LIGHTNING_WALLET_MNEMONIC: `test-fake:${SEED}`, LIGHTNING_MEMORY_STORE: "on", LIGHTNING_TEST_RATE_USD: RATE } });
const preimageFor = (hash) => { for (let n = 1; n < 500; n++) { const p = fakePreimageFor(SEED, n); if (createHash("sha256").update(Buffer.from(p, "hex")).digest("hex") === hash) return p; } return null; };
const pay = (ch) => Credential.serialize(Credential.from({ challenge: ch, payload: { preimage: preimageFor(ch.request.methodDetails.paymentHash) } }));
try {
  const r = await fetch(`${srv.url}${OWN_TOOL}`);
  const ch = lightningChallenge(r.headers.get("www-authenticate"));
  ok(r.status === 402 && ch && ch.request.currency === "sat" && ch.request.methodDetails.network === "regtest", "on: an own tool's 402 carries the lightning challenge");
  const www = r.headers.get("www-authenticate");
  ok(www.indexOf('method="evm"') < www.indexOf('method="lightning"'), "on: after the evm challenge");
  for (const [path, why] of [["/api/my-usage", "an identity-bound route"], ["/api/route/execute", "a route-execute route"]]) {
    const x = await fetch(`${srv.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    ok(x.status === 402 && !lightningChallenge(x.headers.get("www-authenticate")), `on: ${why} (${path}) carries no lightning challenge`);
  }
  {
    const d = await lightningDoc(srv.url);
    ok(d.status === 200 && /Lightning \(bitcoin\)<\/h1>/.test(d.body), `on: /docs/Lightning is served (${d.status})`);
    ok(d.inSitemap, "on: the sitemap lists /docs/Lightning");
    ok(d.linked, "on: the docs sidebar and pages link to /docs/Lightning");
  }
  const llms = await (await fetch(`${srv.url}/llms.txt`)).text();
  ok(/`lightning` charge/.test(llms) && /paid before the tool runs/.test(llms), "on: llms.txt names the lightning method and says it is paid before the tool runs");
  const oa = await (await fetch(`${srv.url}/openapi.json`)).text();
  ok(/"method":"lightning"/.test(oa.replace(/\s/g, "")), "on: openapi x-payment-info lists the lightning method");
  const conf = await (await fetch(`${srv.url}/.well-known/agent402-conformance.json`)).json();
  const row = conf.rails.find((x) => x.id === "mpp:lightning");
  ok(row && row.offered === true && row.features.settleAfterAnswer.supported === false && row.features.sanctionsScreening.identifier === null, "on: the conformance document has the Lightning row (paid before the answer, no payer screen)");
  const gs = await (await fetch(`${srv.url}/api/gateway-status`)).json();
  ok(gs.lightning?.status && gs.lightningRate?.status === "fresh" && gs.lightningBalance?.status && !gs.lightning.counts, "on: the status words are public, one word each");

  // Pay and spend.
  const paid = await fetch(`${srv.url}${OWN_TOOL}`, { headers: { Authorization: pay(ch) } });
  const body = await paid.text();
  ok(paid.status === 200, `on: the preimage pays for the call (${paid.status} ${body.slice(0, 120)})`);
  const rc = paid.headers.get("payment-receipt");
  ok(rc && Buffer.from(rc, "base64url").toString().includes(ch.request.methodDetails.paymentHash), "on: the receipt names the payment hash");
  const signed = paid.headers.get("agent402-receipt");
  const claims = signed ? JSON.parse(Buffer.from(signed.split(".")[1], "base64url").toString()) : null;
  ok(claims && JSON.stringify(claims).includes(ch.request.methodDetails.paymentHash) && /mpp-lightning/.test(JSON.stringify(claims)), "on: the signed receipt names the rail and the payment hash");
  const again = await fetch(`${srv.url}${OWN_TOOL}`, { headers: { Authorization: pay(ch) } });
  ok(again.status === 402, "on: the spent proof is refused the second time");

  // A Lightning sale's ledger row carries the buyer's country and region, read
  // from the CDN's headers on a request proven to come through it, the same as
  // every other rail's sale.
  {
    const { ORIGIN_AUTH_HEADER } = await import("../src/cdn-client-ip.js");
    const viaCdn = { "x-forwarded-for": "104.16.0.9", "cf-connecting-ip": "203.0.113.7", "cf-ipcountry": "DE", "cf-region-code": "DE-BY", [ORIGIN_AUTH_HEADER]: ORIGIN_SECRET };
    const r2 = await fetch(`${srv.url}${OWN_TOOL}`, { headers: viaCdn });
    const ch2 = lightningChallenge(r2.headers.get("www-authenticate"));
    const p2 = await fetch(`${srv.url}${OWN_TOOL}`, { headers: { ...viaCdn, Authorization: pay(ch2) } });
    await p2.text();
    const { default: Database } = await import("better-sqlite3");
    const h2 = ch2.request.methodDetails.paymentHash;
    let row = null;
    await waitUntil(() => { try { const d = new Database(SALES_DB, { readonly: true }); row = d.prepare("SELECT rail, network, tx, buyer_country, buyer_region FROM sales WHERE tx = ?").get(h2) || null; d.close(); } catch { row = null; } return !!row; }, { stepMs: 100 });
    ok(p2.status === 200 && row && row.buyer_country === "DE" && row.buyer_region === "DE-BY", `on: the Lightning sale's ledger row carries the buyer's country and region (${JSON.stringify(row)})`);
  }

  // A run that fails after the payment is owed.
  const fr = await fetch(`${srv.url}/api/x402-audit`);
  const fch = lightningChallenge(fr.headers.get("www-authenticate"));
  ok(!!fch, "on: x402-audit's 402 carries the lightning challenge");
  const failed = await fetch(`${srv.url}/api/x402-audit`, { headers: { Authorization: pay(fch) } });
  await failed.text();
  ok(failed.status >= 400 && failed.status !== 402, `on: the run answers its own refusal after the payment (${failed.status})`);
  const hash = fch.request.methodDetails.paymentHash;
  let st;
  await waitUntil(async () => { st = await (await fetch(`${srv.url}/api/lightning/refund-claim?paymentHash=${hash}`)).json(); return st.refund === "owed"; }, { stepMs: 100 });
  ok(st.refund === "owed" && st.claimed === false, "on: the failed run is owed under its payment hash");
  const ops = await (await fetch(`${srv.url}/__operator/refunds.json?status=owed`, { headers: { "X-Operator-Token": TOKEN } })).json();
  const debt = (ops.refunds || ops.rows || []).find((x) => String(x.evidence).toLowerCase() === hash);
  ok(debt && debt.network === "lightning" && debt.wire === "mpp-lightning" && /sats=\d+/.test(debt.note || ""), "on: the owed row is on the Lightning network and wire, with the sats");

  // The buyer's claim.
  const refundKey = randomBytes(32);
  const sats = Number(fch.request.amount);
  const refundInvoice = encodeBolt11({ network: "regtest", amountMsat: BigInt(sats) * 1000n, paymentHash: randomBytes(32).toString("hex"), paymentSecret: randomBytes(32).toString("hex"), description: "refund", expirySeconds: 3 * 86400, privateKey: refundKey });
  const wrongAmount = encodeBolt11({ network: "regtest", amountMsat: BigInt(sats + 1) * 1000n, paymentHash: randomBytes(32).toString("hex"), description: "refund", expirySeconds: 3 * 86400, privateKey: refundKey });
  const claim = (invoice, preimage = preimageFor(hash)) => fetch(`${srv.url}/api/lightning/refund-claim`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ preimage, offerProof: fch.id, invoice }) });
  ok((await claim(refundInvoice, randomBytes(32).toString("hex"))).status === 404, "claim: a preimage of no owed payment is refused");
  ok((await claim(wrongAmount)).status === 400, "claim: an invoice for another amount is refused");
  const c1 = await claim(refundInvoice);
  const c1b = await c1.json();
  ok(c1.status === 200 && c1b.claimed === true && c1b.sats === sats && !JSON.stringify(c1b).includes(preimageFor(hash)), "claim: taken, for the sats paid, and the preimage is not echoed");
  ok((await claim(refundInvoice)).status === 409, "claim: a second claim is refused while the first stands");
  const dry = await fetch(`${srv.url}/__operator/lightning/refund-send`, { method: "POST", headers: { "Content-Type": "application/json", "X-Operator-Token": TOKEN }, body: JSON.stringify({ id: debt.id, dryRun: true }) });
  ok(dry.status === 200 && (await dry.json()).dryRun === true, "operator: the dry run passes and sends nothing");
  ok((await fetch(`${srv.url}/__operator/lightning/refund-send`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: debt.id }) })).status === 404, "operator: the send route answers 404 without the token");
  const send = await fetch(`${srv.url}/__operator/lightning/refund-send`, { method: "POST", headers: { "Content-Type": "application/json", "X-Operator-Token": TOKEN }, body: JSON.stringify({ id: debt.id }) });
  const after = await (await fetch(`${srv.url}/api/lightning/refund-claim?paymentHash=${hash}`)).json();
  ok(send.status === 502 && after.refund === "owed", "operator: a send the wallet cannot pay (the test wallet holds nothing here) leaves the row owed");
  ok(!srv.log().includes(preimageFor(hash)) && !srv.log().includes(preimageFor(ch.request.methodDetails.paymentHash)), "no preimage in the server log");
} finally { await srv.stop(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
