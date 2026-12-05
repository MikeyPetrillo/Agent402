#!/usr/bin/env node
// Lightning phase 2: the x402 `exact` scheme on `lnbtc` and L402, offline:
//
//   node scripts/test-lightning-phase2.js
//
// - lnbtc: the scheme's own request-binding vectors (article A and B digests),
//   its PaymentPayload example settling at its validation time, and each row
//   of its mutation table refused with the scheme's error string; the
//   paid-but-expired window (invoice end plus the skew, equality valid).
// - L402: our macaroon verifies only under our key and for its payment hash;
//   a changed caveat, signature or identifier is refused; the header parses.
// - A booted paid server on mainnet with the test wallet, X402_LNBTC and L402
//   on beside MPP: a GET's 402 carries the lnbtc accept (invoice signed over
//   the request hash, upfront flow, payTo the invoice's signer) and the L402
//   challenge FIRST, with every MPP challenge still parsed by an MPP client;
//   an lnbtc payment is served once (PAYMENT-RESPONSE names the payment hash
//   and no payer) and a second send is refused with duplicate_settlement; a
//   proof for another URL is refused unspent; an L402 proof is served once;
//   with both switches off the 402 carries neither.
// - A refund claim on each wire (MPP, lnbtc, L402): a run that failed after the
//   payment is claimed with the offerProof its 402 gave; the preimage alone,
//   another buyer's value and every value the invoice holds are refused.
import "./lib/offline-stores.js";
import { randomBytes, createHash } from "node:crypto";
import { Challenge, Credential } from "mppx";
import { bootPaidServer } from "./lib/paid-boot.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const X = await import("../src/x402-lnbtc.js");
const L = await import("../src/l402.js");
const { fakePreimageFor, fakeNodeKeyFor } = await import("../src/lightning-wallet.js");
const { encodeBolt11 } = await import("../src/bolt11.js");

// ---- lnbtc vectors (scheme_exact_lnbtc.md).
{
  ok(X.httpRequestHash({ method: "GET", url: "https://api.example.com/article/A" }) === "0d6623f775e025501fa7f0a30b54da25aad62b6ccfe35c85da38016711e6c018", "http:1 vector: article A's digest");
  ok(X.httpRequestHash({ method: "GET", url: "https://api.example.com/article/B" }) === "4a99860f75eed1ea8178a5db488e044173bc570c8a6210f2c8590cdf8622d509", "http:1 vector: article B's digest");
  ok(X.jcs({ b: 1, a: [{ z: "x", y: null }] }) === '{"a":[{"y":null,"z":"x"}],"b":1}', "JCS sorts members and keeps array order");
  const invoice = "lnbc250n1pj48ugqpp54y3u9s8ylemsv8l3ewyzzu0klhujvuvmkl6llchq23vy8rzjsf0qsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygshp5p4nz8am4uqj4q8a87z3sk4x6yk4dv2mvel34epw68qqkwy0xcqvqxqzfvcqpjr4rx6ls6j5rpwknuea64evlk7yfx56wmqcer5eerekdsn9tlv6v4ex9mlz5dtm9qapl3svwlqcf7837dmjkru9z9w4h2rvm0md52w2sqxrwu5f";
  const req = { scheme: "exact", network: X.LNBTC_MAINNET, amount: "25000", asset: "BTC", payTo: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", maxTimeoutSeconds: 300, extra: { assetTransferMethod: "bolt11", paymentFlow: "upfront", requestHash: "0d6623f775e025501fa7f0a30b54da25aad62b6ccfe35c85da38016711e6c018", requestBindingProfile: "http:1", requestBindingParams: { headers: [] }, invoice } };
  const payload = { x402Version: 2, accepted: JSON.parse(JSON.stringify(req)), payload: { preimage: "0001020304050607080900010203040506070809000102030405060708090102" } };
  const at = 1700000000_000;
  const good = X.checkLnbtcPayment(payload, req, { now: at });
  ok(good.ok && good.paymentHash === "a923c2c0e4fe77061ff1cb882171f6fdf926719bb7f5ffe2e05458438c52825e", "the scheme's PaymentPayload example settles at its validation time");
  const m = (fn, reqFn = (r) => r) => { const p = JSON.parse(JSON.stringify(payload)); const r = JSON.parse(JSON.stringify(req)); fn(p); reqFn(r); return X.checkLnbtcPayment(p, r, { now: at }).reason; };
  ok(m(() => {}, (r) => { r.extra.requestHash = "4a99860f75eed1ea8178a5db488e044173bc570c8a6210f2c8590cdf8622d509"; }) === "invalid_exact_lnbtc_request_mismatch", "article A's proof on article B's request: request_mismatch");
  ok(m((p) => { p.accepted.extra.requestHash = "4a99860f75eed1ea8178a5db488e044173bc570c8a6210f2c8590cdf8622d509"; }, (r) => { r.extra.requestHash = "4a99860f75eed1ea8178a5db488e044173bc570c8a6210f2c8590cdf8622d509"; }) === "invalid_exact_lnbtc_invoice_request_mismatch", "and with the accepted hash echoed: invoice_request_mismatch");
  ok(m((p) => { delete p.accepted.extra.requestHash; }) === "invalid_exact_lnbtc_request_binding", "a missing request hash: request_binding");
  ok(m((p) => { p.accepted.extra.requestBindingProfile = "http:2"; }) === "invalid_exact_lnbtc_request_binding", "an unknown profile: request_binding");
  ok(m((p) => { p.accepted.extra.requestBindingParams = { headers: [], extra: 1 }; }) === "invalid_exact_lnbtc_request_binding", "an unknown parameter: request_binding");
  ok(m((p) => { p.accepted.extra.requestBindingParams = { headers: ["accept"] }; }) === "invalid_exact_lnbtc_request_mismatch", "a changed header list: request_mismatch");
  ok(m((p) => { p.accepted.extra.paymentFlow = "deferred"; }) === "invalid_exact_lnbtc_payment_flow", "another payment flow: payment_flow");
  ok(m((p) => { p.accepted.amount = "26000"; }) === "invalid_exact_lnbtc_amount_mismatch", "another amount: amount_mismatch");
  ok(m((p) => { p.payload.preimage = "00".repeat(32); }) === "invalid_exact_lnbtc_preimage_hash_mismatch", "another preimage: preimage_hash_mismatch");
  ok(m((p) => { p.payload.preimage = "AB".repeat(32); }) === "invalid_exact_lnbtc_preimage_malformed", "an uppercase preimage: preimage_malformed");
  ok(m((p) => { delete p.payload.preimage; }) === "invalid_exact_lnbtc_preimage_missing", "no preimage: preimage_missing");
  ok(m((p) => { p.accepted.network = "lnbtc:000000000933ea01ad0ee984209779ba"; }) === "network_mismatch", "another network: network_mismatch");
  ok(m((p) => { p.accepted.maxTimeoutSeconds = 600; }) === "invalid_exact_lnbtc_max_timeout_mismatch", "another timeout: max_timeout_mismatch");
  ok(X.checkLnbtcPayment(payload, req, { now: at + 300_000 + 60_000 }).ok === true, "paid-but-expired: valid at invoice end plus the skew (equality)");
  ok(X.checkLnbtcPayment(payload, req, { now: at + 300_000 + 60_001 }).reason === "invalid_exact_lnbtc_invoice_expired", "and expired one millisecond later");
  ok(X.checkLnbtcPayment(payload, req, { now: at - 61_000 }).reason === "invalid_exact_lnbtc_invoice_created_in_future", "an invoice created past the skew ahead: created_in_future");
}

// ---- L402 macaroons.
{
  const key = randomBytes(32), hash = randomBytes(32).toString("hex");
  const mac = L.mintL402Macaroon({ paymentHash: hash, expiresAt: Date.now() + 600_000, rootKey: key });
  const v = L.verifyL402Macaroon(mac, { rootKey: key });
  ok(v.ok && v.paymentHash === hash, "our macaroon verifies under our key and names its payment hash");
  ok(!L.verifyL402Macaroon(mac, { rootKey: randomBytes(32) }).ok, "another key: refused");
  const raw = Buffer.from(mac, "base64");
  const flip = (i) => { const b = Buffer.from(raw); b[i] ^= 1; return b.toString("base64"); };
  ok(!L.verifyL402Macaroon(flip(raw.length - 1), { rootKey: key }).ok, "a changed signature: refused");
  ok(!L.verifyL402Macaroon(flip(10), { rootKey: key }).ok, "a changed identifier (payment hash): refused");
  const caveatAt = raw.indexOf(Buffer.from("expires="));
  ok(caveatAt > 0 && !L.verifyL402Macaroon(flip(caveatAt + 9), { rootKey: key }).ok, "a changed caveat: refused");
  ok(!L.verifyL402Macaroon(L.mintL402Macaroon({ paymentHash: hash, expiresAt: Date.now() - 120_000, rootKey: key }), { rootKey: key }).ok, "an expired macaroon: refused");
  const pre = randomBytes(32).toString("hex");
  const a = L.readL402Authorization(`L402 ${mac}:${pre}`);
  ok(a && a.macaroon === mac && a.preimage === pre && L.readL402Authorization(`LSAT ${mac}:${pre}`) && !L.readL402Authorization(`L402 ${mac}`), "the Authorization value parses (L402 and LSAT), and needs the preimage");
}

// ---- Booted.
const SEED = randomBytes(6).toString("hex");
const preimageFor = (hash) => { for (let n = 1; n < 500; n++) { const p = fakePreimageFor(SEED, n); if (createHash("sha256").update(Buffer.from(p, "hex")).digest("hex") === hash) return p; } return null; };
const env = { MPP_SECRET_KEY: randomBytes(16).toString("hex"), MPP_LIGHTNING: "on", X402_LNBTC: "on", L402: "on", LIGHTNING_NETWORK: "mainnet", LIGHTNING_WALLET_MNEMONIC: `test-fake:${SEED}`, LIGHTNING_MEMORY_STORE: "on", LIGHTNING_MINT_MAX_PER_IP_MIN: "200", LIGHTNING_TEST_RATE_USD: String(20_000 + Math.floor(Math.random() * 180_000)) };
const PATH = "/api/x402-trending";
const srv = await bootPaidServer({ label: "ln-p2", env });
const pr = (res) => JSON.parse(Buffer.from(res.headers.get("payment-required"), "base64").toString("utf8"));
try {
  const r = await fetch(`${srv.url}${PATH}`);
  const www = r.headers.get("www-authenticate") || "";
  const accepts = pr(r).accepts;
  const ln = accepts.find((x) => x.network === X.LNBTC_MAINNET);
  ok(r.status === 402 && ln && ln.extra.paymentFlow === "upfront" && ln.asset === "BTC" && ln.extra.requestBindingProfile === "http:1", "the 402 carries the lnbtc accept (upfront, BTC, http:1)");
  ok(accepts[0].network !== X.LNBTC_MAINNET, "after the stablecoin accepts");
  const { decodeBolt11 } = await import("../src/bolt11.js");
  const d = decodeBolt11(ln.extra.invoice);
  const want = X.httpRequestHash({ method: "GET", url: pr(r).resource.url });
  ok(d && d.descriptionHash === want && ln.extra.requestHash === want && d.payee === ln.payTo && d.expirySeconds === ln.maxTimeoutSeconds && String(d.amountMsat) === ln.amount && d.prefix === "bc", "the invoice commits to the request hash; payTo is its signer; amount and expiry match");
  ok(/^L402 macaroon="/.test(www), "the L402 challenge is first in WWW-Authenticate");
  const methods = Challenge.deserializeList(www).map((c) => c.method);
  ok(methods.includes("evm") && methods.includes("lightning"), `an MPP client still reads every Payment challenge (${methods.join(",")})`);
  const body = await r.json();
  ok(Array.isArray(body.accepts) && body.accepts.some((x) => x.network === X.LNBTC_MAINNET), "the 402 body mirrors the lnbtc accept");

  // Pay over lnbtc.
  const payWith = (accepted, preimage) => Buffer.from(JSON.stringify({ x402Version: 2, accepted, payload: { preimage } })).toString("base64");
  const pre = preimageFor(d.paymentHash);
  const paid = await fetch(`${srv.url}${PATH}`, { headers: { "PAYMENT-SIGNATURE": payWith(ln, pre) } });
  await paid.text();
  const resp = paid.headers.get("payment-response") ? JSON.parse(Buffer.from(paid.headers.get("payment-response"), "base64").toString()) : null;
  ok(paid.status === 200 && resp?.success === true && resp.transaction === d.paymentHash && resp.network === X.LNBTC_MAINNET && !("payer" in resp), `an lnbtc payment is served; PAYMENT-RESPONSE names the payment hash and no payer (${paid.status})`);
  const dup = await fetch(`${srv.url}${PATH}`, { headers: { "PAYMENT-SIGNATURE": payWith(ln, pre) } });
  ok(dup.status === 402 && pr(dup).error === "duplicate_settlement", "a second send of the same proof: 402, duplicate_settlement");
  // A proof for this URL presented on another URL.
  const r2 = await fetch(`${srv.url}${PATH}?limit=3`);
  const ln2 = pr(r2).accepts.find((x) => x.network === X.LNBTC_MAINNET);
  const pre2 = preimageFor(decodeBolt11(ln2.extra.invoice).paymentHash);
  const cross = await fetch(`${srv.url}${PATH}`, { headers: { "PAYMENT-SIGNATURE": payWith(ln2, pre2) } });
  ok(cross.status === 402 && /request_mismatch/.test(pr(cross).error || ""), `a proof bound to another URL is refused (${pr(cross).error})`);
  const back = await fetch(`${srv.url}${PATH}?limit=3`, { headers: { "PAYMENT-SIGNATURE": payWith(ln2, pre2) } });
  ok(back.status === 200, "and it was not spent: it pays its own URL");

  // The hosted wallet's signing key is shared with its other users: an
  // invoice signed by that very key, for this request and price, that this
  // server never issued (another user paid it to themselves) pays nothing.
  {
    const r5 = await fetch(`${srv.url}${PATH}`);
    const ln5 = pr(r5).accepts.find((x) => x.network === X.LNBTC_MAINNET);
    const selfPre = randomBytes(32).toString("hex");
    const selfHash = createHash("sha256").update(Buffer.from(selfPre, "hex")).digest("hex");
    const d5 = decodeBolt11(ln5.extra.invoice);
    const own = encodeBolt11({ network: "mainnet", amountMsat: d5.amountMsat, timestamp: d5.timestamp, paymentHash: selfHash, paymentSecret: randomBytes(32).toString("hex"), descriptionHash: ln5.extra.requestHash, expirySeconds: d5.expirySeconds, privateKey: fakeNodeKeyFor(SEED) });
    ok(decodeBolt11(own).payee === ln5.payTo, "control: the forged invoice is signed by the same key as ours");
    const forgedPay = await fetch(`${srv.url}${PATH}`, { headers: { "PAYMENT-SIGNATURE": payWith({ ...ln5, extra: { ...ln5.extra, invoice: own } }, selfPre) } });
    ok(forgedPay.status === 402 && /invoice_request_mismatch/.test(pr(forgedPay).error || ""), `an invoice under the shared signing key that this server never issued pays nothing (${pr(forgedPay).error})`);
  }

  // Pay over L402.
  const r3 = await fetch(`${srv.url}${PATH}`);
  const lw = /^L402 macaroon="([^"]+)", invoice="([^"]+)"/.exec(r3.headers.get("www-authenticate"));
  const pre3 = preimageFor(decodeBolt11(lw[2]).paymentHash);
  const l1 = await fetch(`${srv.url}${PATH}`, { headers: { Authorization: `L402 ${lw[1]}:${pre3}` } });
  await l1.text();
  const l2 = await fetch(`${srv.url}${PATH}`, { headers: { Authorization: `L402 ${lw[1]}:${pre3}` } });
  await l2.text();
  ok(l1.status === 200 && l2.status === 402, "an L402 proof is served once");
  const forged = await fetch(`${srv.url}${PATH}`, { headers: { Authorization: `L402 ${L.mintL402Macaroon({ paymentHash: decodeBolt11(lw[2]).paymentHash, expiresAt: Date.now() + 60_000, rootKey: randomBytes(32) })}:${pre3}` } });
  ok(forged.status === 402, "a macaroon minted under another key is refused");

  // ---- One invoice per 402, one answer per payment hash, whatever the wire.
  {
    const q = await fetch(`${srv.url}${PATH}`);
    const h = q.headers.get("www-authenticate") || "";
    const l402 = /^L402 macaroon="([^"]+)", invoice="([^"]+)"/.exec(h);
    const mppCh = Challenge.deserializeList(h).find((c) => c.method === "lightning");
    const acc = pr(q).accepts.find((x) => x.network === X.LNBTC_MAINNET);
    await q.text();
    ok(l402 && mppCh && acc && l402[2] === acc.extra.invoice && mppCh.request.methodDetails.invoice === acc.extra.invoice, "one 402's three Lightning wires carry one invoice");
    const hash = decodeBolt11(acc.extra.invoice).paymentHash;
    ok(mppCh.request.methodDetails.paymentHash === hash && L.verifyL402Macaroon(l402[1], { rootKey: L.l402RootKey(env.MPP_SECRET_KEY) }).paymentHash === hash, "the MPP challenge and the L402 macaroon name that invoice's payment hash");
    const p = preimageFor(hash);
    const sends = [
      { wire: "lnbtc", headers: { "PAYMENT-SIGNATURE": payWith(acc, p) } },
      { wire: "mpp", headers: { Authorization: Credential.serialize(Credential.from({ challenge: mppCh, payload: { preimage: p } })) } },
      { wire: "l402", headers: { Authorization: `L402 ${l402[1]}:${p}` } },
    ];
    // Every wire at once, twice each: exactly one answer.
    const results = await Promise.all([...sends, ...sends].map(async (x) => { const r = await fetch(`${srv.url}${PATH}`, { headers: x.headers }); await r.text(); return { wire: x.wire, status: r.status }; }));
    const served = results.filter((x) => x.status === 200);
    ok(served.length === 1 && results.every((x) => x.status === 200 || x.status === 402), `one preimage sent on all three wires at once buys one answer (${results.map((x) => `${x.wire}:${x.status}`).join(" ")})`);
    // Afterwards each wire refuses it, one by one.
    const after = [];
    for (const x of sends) { const r = await fetch(`${srv.url}${PATH}`, { headers: x.headers }); await r.text(); after.push(r.status); }
    ok(after.every((st) => st === 402), `then every wire refuses the spent payment hash (${after.join(",")})`);
    const status = await (await fetch(`${srv.url}/api/lightning/refund-claim?paymentHash=${hash}`)).json();
    ok(status.refund !== "owed", `a served payment hash is not owed (${status.refund})`);
  }

  // ---- Refund claims, per wire: only the buyer's own 402 carries the offerProof.
  {
    const FAILS = "/api/x402-audit"; // no url: refused after the payment
    const offer = async () => {
      const q = await fetch(`${srv.url}${FAILS}`);
      const h = q.headers.get("www-authenticate") || "";
      const mac = /^L402 macaroon="([^"]+)"/.exec(h)[1];
      const ch = Challenge.deserializeList(h).find((c) => c.method === "lightning");
      const accept = pr(q).accepts.find((x) => x.network === X.LNBTC_MAINNET);
      const inv = decodeBolt11(accept.extra.invoice);
      return { ch, accept, inv, pre: preimageFor(inv.paymentHash), proof: { mpp: ch.id, lnbtc: accept.extra.refundToken, l402: mac } };
    };
    const pay = {
      mpp: (o) => ({ Authorization: Credential.serialize(Credential.from({ challenge: o.ch, payload: { preimage: o.pre } })) }),
      lnbtc: (o) => ({ "PAYMENT-SIGNATURE": payWith(o.accept, o.pre) }),
      l402: (o) => ({ Authorization: `L402 ${o.proof.l402}:${o.pre}` }),
    };
    const { OFFER_PROOF } = await import("../src/lightning-refunds.js");
    for (const wire of ["mpp", "lnbtc", "l402"]) {
      const o = await offer(), other = await offer();
      const failed = await fetch(`${srv.url}${FAILS}`, { headers: pay[wire](o) });
      const fb = await failed.json();
      ok(failed.status >= 400 && failed.status !== 402 && fb.refundOwed === true && fb.payment.includes("{ preimage, offerProof, invoice }") && fb.payment.includes(OFFER_PROOF[wire]), `${wire}: the failed run's answer says what to send (${failed.status})`);
      ok(!Object.values(o.proof).some((v) => JSON.stringify(fb).includes(v)), `${wire}: and never repeats an offerProof`);
      await waitUntil(async () => (await (await fetch(`${srv.url}/api/lightning/refund-claim?paymentHash=${o.inv.paymentHash}`)).json()).refund === "owed", { stepMs: 100 });
      const refundInvoice = encodeBolt11({ network: "mainnet", amountMsat: o.inv.amountMsat, paymentHash: randomBytes(32).toString("hex"), paymentSecret: randomBytes(32).toString("hex"), description: "refund", expirySeconds: 3 * 86400, privateKey: randomBytes(32) });
      const claim = async (offerProof) => (await fetch(`${srv.url}/api/lightning/refund-claim`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ preimage: o.pre, invoice: refundInvoice, ...(offerProof === undefined ? {} : { offerProof }) }) })).status;
      ok((await claim()) === 403, `${wire}: the preimage alone claims nothing`);
      ok((await claim(other.proof[wire])) === 403, `${wire}: another buyer's value is refused`);
      const fromInvoice = [o.accept.extra.invoice, o.inv.paymentHash, o.inv.paymentSecret, o.inv.descriptionHash, o.inv.payee, o.pre].filter(Boolean);
      const got = [];
      for (const v of fromInvoice) got.push(await claim(v));
      ok(fromInvoice.length >= 5 && got.every((x) => x === 403), `${wire}: no value the invoice or the payment holds is accepted (${got})`);
      ok(!fromInvoice.some((v) => v.includes(o.proof[wire])) && !srv.log().includes(o.proof[wire]), `${wire}: the value is in neither the invoice nor the server log`);
      ok((await claim(o.proof[wire])) === 200, `${wire}: the buyer's own value claims the refund`);
    }
  }
  const gs = await (await fetch(`${srv.url}/api/gateway-status`, { headers: { "X-Operator-Token": "none" } })).json();
  ok(gs.lightning?.status, "the status words are present");
  ok(!srv.log().includes(pre) && !srv.log().includes(pre3), "no preimage in the server log");
} finally { await srv.stop(); }

// Off: neither surface.
{
  const s = await bootPaidServer({ label: "ln-p2-off", env: { ...env, X402_LNBTC: "", L402: "" } });
  try {
    const r = await fetch(`${s.url}${PATH}`);
    ok(r.status === 402 && !pr(r).accepts.some((x) => String(x.network).startsWith("lnbtc:")) && !/L402/.test(r.headers.get("www-authenticate") || "") && /method="lightning"/.test(r.headers.get("www-authenticate") || ""), "with X402_LNBTC and L402 off: no lnbtc accept, no L402 challenge (the MPP method stays)");
  } finally { await s.stop(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
