#!/usr/bin/env node
// Signed offers (src/offer-signing.js): the key settings and their refusals,
// sign and verify with tamper on every field and on every part of an accept,
// expiry, rotation, the did:web document and the key set, the cache that keeps
// signing off the unpaid 402 path and its cost; then through the server: with
// a key every 402 that carries PAYMENT-REQUIRED carries signedOffer in its
// body and nothing else in it changes, headers included, the offer verifies against the full and the
// compact header, the free check answers, and without a key there is no
// header and no route (boots paid servers - offline).
import "./lib/offline-stores.js";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import {
  OFFER_BODY_FIELD, OFFER_JWKS_PATH, OFFER_DID_PATH, OFFER_VERIFY_PATH, OFFER_TYP, OFFER_MAX_BYTES,
  loadOfferKeys, resetOfferKeys, offerSigningEnabled, offerJwks, offerDidDocument, didWebOf, acceptDigest, buildOfferRecord,
  signOffer, verifyOffer, checkOfferSubmission, signedOfferFor, offerSigningCounts, __offerCacheKeysForTests, offerTtlSeconds, OFFER_REASON_TEXT,
  offerForBody, offersServed,
  OFFER_PQ_BODY_FIELD, OFFER_PQ_TYP, loadOfferPostQuantumKeys, offerPostQuantumOn, offerPostQuantumKeys, signedOfferPartsFor, verifyOfferPostQuantum,
} from "../src/offer-signing.js";
import { loadPostQuantumKeys, signPostQuantum, RECEIPT_PQ_TYP } from "../src/receipt-post-quantum.js";
import { paymentRequiredBodyMiddleware, withoutPaymentRequired } from "../src/payment-required-body.js";
import { parsePaymentRequired } from "@x402/core/schemas";
import { verifyReceipt, signReceipt, loadReceiptKeys } from "../src/receipt-signing.js";

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failures.push(name); console.log(`FAIL ${name}\n     ${String(e?.stack || e).split("\n").slice(0, 6).join("\n     ")}`); }
}
const pair = () => generateKeyPairSync("ed25519");
const pemB64 = (k) => Buffer.from(k.export({ type: "pkcs8", format: "pem" })).toString("base64");
const xOf = (k) => k.publicKey.export({ format: "jwk" }).x;
const A = pair(), B = pair();
const ENV_A = { OFFER_SIGNING_KEY: pemB64(A.privateKey), OFFER_SIGNING_KEY_ID: "o1-test" };
const PR = {
  x402Version: 2,
  resource: { url: "https://example.test/api/hash", description: "d", mimeType: "application/json" },
  accepts: [
    { scheme: "exact", network: "eip155:8453", amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300, extra: { name: "USD Coin" } },
    { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: "1000", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "So11111111111111111111111111111111111111112", maxTimeoutSeconds: 300 },
    { scheme: "upto", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300 },
  ],
  extensions: { bazaar: { info: {} } },
};
const headerOf = (pr) => Buffer.from(JSON.stringify(pr)).toString("base64");
const T0 = Date.parse("2026-12-01T12:00:00Z");

await test("the switch and the one key format: unset is off; every unusable setting is refused under its OFFER_ name, never quoting a value", async () => {
  assert.deepEqual(loadOfferKeys({}), { signer: null, keys: [], error: null });
  resetOfferKeys({});
  assert.equal(offerSigningEnabled(), false);
  assert.equal(signedOfferFor("GET", headerOf(PR)), null);
  const cases = {
    "OFFER_SIGNING_KEY_ID is missing": { OFFER_SIGNING_KEY: ENV_A.OFFER_SIGNING_KEY },
    "OFFER_SIGNING_KEY is not one line of base64": { ...ENV_A, OFFER_SIGNING_KEY: "not base64 !!" },
    "OFFER_SIGNING_KEY does not decode to a PKCS8 PEM private key": { ...ENV_A, OFFER_SIGNING_KEY: Buffer.from("hello").toString("base64") },
    "not Ed25519": { ...ENV_A, OFFER_SIGNING_KEY: pemB64(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey) },
    "OFFER_RETIRED_KEYS is not JSON": { ...ENV_A, OFFER_RETIRED_KEYS: "{" },
    "OFFER_SIGNING_KEY_ID is also listed in OFFER_RETIRED_KEYS": { ...ENV_A, OFFER_RETIRED_KEYS: JSON.stringify([{ kid: "o1-test", x: xOf(B) }]) },
    "OFFER_SIGNING_KEY_VALID_FROM is not a date": { ...ENV_A, OFFER_SIGNING_KEY_VALID_FROM: "soon" },
  };
  for (const [want, env] of Object.entries(cases)) {
    const r = loadOfferKeys(env);
    assert.equal(r.signer, null, want);
    assert.ok(String(r.error).includes(want), `${want}: ${r.error}`);
    assert.equal(/RECEIPT_/.test(r.error), false);
    assert.equal(String(r.error).includes(ENV_A.OFFER_SIGNING_KEY.slice(20, 50)), false);
  }
  const good = loadOfferKeys(ENV_A);
  assert.equal(good.signer.kid, "o1-test");
  assert.deepEqual(good.keys.map((k) => [k.kid, k.x, k.status]), [["o1-test", xOf(A), "current"]]);
  // A receipt key is not an offer key: neither setting reads the other.
  assert.equal(loadOfferKeys({ RECEIPT_SIGNING_KEY: ENV_A.OFFER_SIGNING_KEY, RECEIPT_SIGNING_KEY_ID: "r1" }).signer, null);
  assert.equal(loadReceiptKeys(ENV_A).signer, null);
  assert.equal(offerTtlSeconds({}), 300);
  assert.equal(offerTtlSeconds({ OFFER_TTL_SECONDS: "120" }), 120);
  assert.equal(offerTtlSeconds({ OFFER_TTL_SECONDS: "5" }), 300);
});

const { signer, keys } = loadOfferKeys(ENV_A);
const record = buildOfferRecord({ iss: "did:web:example.test", method: "post", paymentRequired: PR, now: T0, ttlSeconds: 300 });
const jws = signOffer(record, signer);
const at = (ms) => ({ keys, now: T0 + ms });

await test("an offer verifies; the record carries what was quoted and one digest per accept", async () => {
  assert.deepEqual(Object.keys(record), ["v", "id", "iss", "iat", "exp", "method", "resource", "accepts", "maxTimeoutSeconds"]);
  assert.deepEqual(record.maxTimeoutSeconds, [300, 300, 300], "each accept's payment window is signed beside its digest");
  assert.equal(record.method, "POST");
  assert.equal(record.resource, "https://example.test/api/hash");
  assert.equal(record.exp - record.iat, 300);
  assert.equal(record.accepts.length, 3);
  assert.equal(new Set(record.accepts).size, 3);
  assert.ok(record.accepts.every((d) => /^[A-Za-z0-9_-]{22}$/.test(d)));
  const v = verifyOffer(jws, { ...at(1000), paymentRequired: PR, method: "POST" });
  assert.equal(v.valid, true, v.reason);
  assert.deepEqual(v.checks, { signature: true, keyValidAtIssue: true, notExpired: true, issued: true, method: true, resource: true, accepts: true });
  assert.equal(v.kid, "o1-test");
  assert.ok(jws.length < 700, `a three-accept offer is ${jws.length} bytes`);
  const twelve = { ...PR, accepts: Array.from({ length: 12 }, (_, i) => ({ ...PR.accepts[0], network: `eip155:${i + 1}` })) };
  const big = signOffer(buildOfferRecord({ iss: "did:web:example.test", method: "GET", paymentRequired: twelve, now: T0 }), signer);
  assert.ok(big.length < 1100 && big.length < OFFER_MAX_BYTES, `a twelve-accept offer is ${big.length} bytes`);
  assert.equal(buildOfferRecord({ method: "GET", paymentRequired: { ...PR, accepts: [] } }), null);
  assert.equal(buildOfferRecord({ method: "GET", paymentRequired: { accepts: PR.accepts } }), null, "no resource, no offer");
});

await test("a changed price, payTo, network, asset or scheme is refused; a shortened list passes; an added accept does not", async () => {
  for (const field of ["amount", "payTo", "network", "asset", "scheme"]) {
    const forged = { ...PR.accepts[0], [field]: field === "amount" ? "1" : `${PR.accepts[0][field]}x` };
    assert.equal(verifyOffer(jws, { ...at(0), accept: forged }).reason, "accept_not_in_offer", field);
    assert.equal(verifyOffer(jws, { ...at(0), paymentRequired: { ...PR, accepts: [forged, PR.accepts[1]] } }).reason, "accept_not_in_offer", `${field} in a list`);
    assert.notEqual(acceptDigest(forged), acceptDigest(PR.accepts[0]));
  }
  // The payTo's letter case is part of what was signed: a base58 address is never folded.
  assert.equal(verifyOffer(jws, { ...at(0), accept: { ...PR.accepts[1], payTo: PR.accepts[1].payTo.toLowerCase() } }).reason, "accept_not_in_offer");
  for (const a of PR.accepts) assert.equal(verifyOffer(jws, { ...at(0), accept: a }).valid, true);
  assert.equal(verifyOffer(jws, { ...at(0), paymentRequired: { ...PR, accepts: [PR.accepts[0]] } }).valid, true, "the compact header's shorter list");
  assert.equal(verifyOffer(jws, { ...at(0), paymentRequired: { ...PR, accepts: [...PR.accepts, { ...PR.accepts[0], payTo: "0x000000000000000000000000000000000000bEEF" }] } }).reason, "accept_not_in_offer");
  assert.equal(verifyOffer(jws, { ...at(0), paymentRequired: { ...PR, accepts: [] } }).reason, "accept_not_in_offer");
  // A field that is not part of the quote (a timeout, a display name) is not signed.
  assert.equal(verifyOffer(jws, { ...at(0), accept: { ...PR.accepts[0], maxTimeoutSeconds: 1, extra: {} } }).valid, true);
  assert.equal(verifyOffer(jws, { ...at(0), paymentRequired: { ...PR, resource: { url: "https://example.test/api/other" } } }).reason, "resource_mismatch");
  assert.equal(verifyOffer(jws, { ...at(0), resource: "https://evil.test/api/hash" }).reason, "resource_mismatch");
  assert.equal(verifyOffer(jws, { ...at(0), method: "GET" }).reason, "method_mismatch");
});

await test("an accept carrying both amount and maxAmountRequired: agreeing verifies, disagreeing is refused and never signed", async () => {
  const both = { ...PR.accepts[0], maxAmountRequired: PR.accepts[0].amount };
  assert.equal(verifyOffer(jws, { ...at(0), accept: both }).valid, true, "agreeing fields verify");
  assert.equal(verifyOffer(jws, { ...at(0), paymentRequired: { ...PR, accepts: [both, PR.accepts[1]] } }).valid, true, "agreeing fields in a list verify");
  const split = { ...PR.accepts[0], maxAmountRequired: "999999" };
  assert.equal(acceptDigest(split), acceptDigest(PR.accepts[0]), "the canonical digest form is unchanged");
  const one = verifyOffer(jws, { ...at(0), accept: split });
  assert.deepEqual([one.valid, one.reason], [false, "amount_fields_disagree"]);
  const list = verifyOffer(jws, { ...at(0), paymentRequired: { ...PR, accepts: [split, PR.accepts[1]] } });
  assert.deepEqual([list.valid, list.reason], [false, "amount_fields_disagree"]);
  assert.equal(checkOfferSubmission({ offer: jws, accept: split }, { keys, now: T0 }).detail, OFFER_REASON_TEXT.amount_fields_disagree);
  assert.equal(buildOfferRecord({ method: "GET", paymentRequired: { ...PR, accepts: [split, PR.accepts[1]] }, now: T0 }), null, "the signer never signs a split accept");
  assert.notEqual(buildOfferRecord({ method: "GET", paymentRequired: { ...PR, accepts: [both, PR.accepts[1]] }, now: T0 }), null, "agreeing fields are signed");
});

await test("a PAYMENT-REQUIRED that names no resource is refused; the intact one verifies", async () => {
  assert.equal(verifyOffer(jws, { ...at(0), paymentRequired: PR, method: "POST" }).valid, true, "control: the intact object verifies");
  for (const stripped of [{ accepts: PR.accepts }, { ...PR, resource: undefined }, { ...PR, resource: {} }, { ...PR, resource: "" }, { ...PR, resource: { url: 7 } }]) {
    const v = verifyOffer(jws, { ...at(0), paymentRequired: stripped, method: "POST" });
    assert.deepEqual([v.valid, v.reason], [false, "resource_missing"], JSON.stringify(stripped.resource ?? null));
    // A caller-named resource does not stand in for the missing one.
    assert.equal(verifyOffer(jws, { ...at(0), paymentRequired: stripped, resource: record.resource }).reason, "resource_missing");
  }
  // Both named: each must equal the record's.
  assert.equal(verifyOffer(jws, { ...at(0), paymentRequired: { ...PR, resource: { url: "https://example.test/api/other" } }, resource: record.resource }).reason, "resource_mismatch");
  assert.equal(checkOfferSubmission({ offer: jws, paymentRequired: { accepts: PR.accepts } }, { keys, now: T0 }).detail, OFFER_REASON_TEXT.resource_missing);
});

await test("binding material that is supplied but cannot be read is refused, never dropped; the readable forms verify", async () => {
  const cheap = { ...PR, resource: { url: "https://example.test/api/cheap" } };
  const offer = signOffer(buildOfferRecord({ iss: "i", method: "POST", paymentRequired: cheap, now: T0 }), signer);
  const dear = { ...PR, accepts: [{ ...PR.accepts[0], amount: "999999999", payTo: "0x000000000000000000000000000000000000bEEF" }] };
  const sub = (extra) => checkOfferSubmission({ offer, ...extra }, { keys, now: T0 });
  // Controls: the matching quote as the header value and as the object, and each binding value in its own type.
  assert.equal(sub({ paymentRequired: headerOf(cheap) }).valid, true);
  assert.equal(sub({ paymentRequired: cheap, method: "POST", resource: cheap.resource.url, accept: cheap.accepts[0] }).valid, true);
  assert.equal(sub({ paymentRequired: headerOf(dear) }).reason, "resource_mismatch", "control: a readable other quote is refused");
  const huge = { ...dear, pad: "x".repeat(70 * 1024) };
  for (const [label, extra] of [
    ["an oversized header value", { paymentRequired: headerOf(huge) }],
    ["an array", { paymentRequired: [dear] }],
    ["a number", { paymentRequired: 5 }],
    ["base64 of null", { paymentRequired: Buffer.from("null").toString("base64") }],
    ["base64 of an array", { paymentRequired: Buffer.from(JSON.stringify([dear])).toString("base64") }],
    ["a non-string method", { method: ["POST"] }],
    ["a non-string resource", { resource: { url: "https://example.test/api/cheap" } }],
    ["an array accept", { accept: [dear.accepts[0]] }],
    ["a string accept", { accept: "exact" }],
  ]) {
    const v = sub(extra);
    assert.deepEqual([v.valid, v.reason, v.detail], [false, "binding_unreadable", OFFER_REASON_TEXT.binding_unreadable], label);
  }
  assert.equal(verifyOffer(offer, { keys, now: T0, paymentRequired: [cheap] }).reason, "binding_unreadable");
  assert.equal(verifyOffer(offer, { keys, now: T0, paymentRequired: headerOf(cheap) }).reason, "binding_unreadable", "verifyOffer takes the decoded object");
});

await test("an accept's payment window: the signed window holds, the ceiling holds on offers that sign none, a gateway accept keeps its week", async () => {
  const stretched = { ...PR.accepts[0], maxTimeoutSeconds: 301 };
  assert.equal(verifyOffer(jws, { ...at(0), accept: PR.accepts[0] }).valid, true, "control: the quoted window");
  assert.equal(verifyOffer(jws, { ...at(0), accept: { ...PR.accepts[0], maxTimeoutSeconds: 60 } }).valid, true, "a shorter window is fine");
  assert.equal(verifyOffer(jws, { ...at(0), accept: stretched }).reason, "timeout_too_long");
  assert.equal(verifyOffer(jws, { ...at(0), paymentRequired: { ...PR, accepts: [stretched, PR.accepts[1]] } }).reason, "timeout_too_long");
  assert.equal(verifyOffer(jws, { ...at(0), accept: { ...PR.accepts[0], maxTimeoutSeconds: "soon" } }).reason, "binding_unreadable");
  assert.equal(checkOfferSubmission({ offer: jws, accept: stretched }, { keys, now: T0 }).detail, OFFER_REASON_TEXT.timeout_too_long);
  // An offer signed before the window was (no maxTimeoutSeconds list) still verifies, under the ceiling.
  const { maxTimeoutSeconds: _w, ...oldRecord } = record;
  const old = signOffer(oldRecord, signer);
  assert.equal(verifyOffer(old, { ...at(0), paymentRequired: PR }).valid, true, "control: an older offer verifies");
  assert.equal(verifyOffer(old, { ...at(0), accept: { ...PR.accepts[0], maxTimeoutSeconds: 86400 } }).valid, true);
  assert.equal(verifyOffer(old, { ...at(0), accept: { ...PR.accepts[0], maxTimeoutSeconds: 86401 } }).reason, "timeout_too_long");
  assert.equal(verifyOffer(old, { ...at(0), paymentRequired: { ...PR, accepts: [{ ...PR.accepts[0], maxTimeoutSeconds: 30 * 86400 }] } }).reason, "timeout_too_long");
  const gw = { ...PR.accepts[0], maxTimeoutSeconds: 604900, extra: { name: "GatewayWalletBatched", version: "1", verifyingContract: "0x0000000000000000000000000000000000000001" } };
  assert.equal(verifyOffer(old, { ...at(0), accept: gw }).valid, true, "a gateway accept's week");
  assert.equal(verifyOffer(old, { ...at(0), accept: { ...gw, maxTimeoutSeconds: 7 * 86400 + 3601 } }).reason, "timeout_too_long");
  const gwPr = { ...PR, accepts: [PR.accepts[0], gw] };
  const gwOffer = signOffer(buildOfferRecord({ iss: "i", method: "POST", paymentRequired: gwPr, now: T0 }), signer);
  assert.equal(verifyOffer(gwOffer, { ...at(0), paymentRequired: gwPr, method: "POST" }).valid, true, "control: the server's own gateway accept verifies");
  // Two accepts that share a digest: each is held to its own position's window, never the longer one.
  const twin = { ...PR, accepts: [{ ...PR.accepts[0], maxTimeoutSeconds: 60 }, { ...PR.accepts[0], maxTimeoutSeconds: 600 }] };
  const twinOffer = signOffer(buildOfferRecord({ iss: "i", method: "POST", paymentRequired: twin, now: T0 }), signer);
  assert.equal(verifyOffer(twinOffer, { ...at(0), paymentRequired: twin }).valid, true, "control: the signed list in order");
  assert.equal(verifyOffer(twinOffer, { ...at(0), paymentRequired: { ...twin, accepts: [twin.accepts[0], { ...twin.accepts[1], maxTimeoutSeconds: 60 }] } }).valid, true, "control: a shorter window at a position");
  const swapped = { ...twin, accepts: [{ ...twin.accepts[0], maxTimeoutSeconds: 600 }, { ...twin.accepts[1], maxTimeoutSeconds: 60 }] };
  assert.equal(verifyOffer(twinOffer, { ...at(0), paymentRequired: swapped }).reason, "timeout_too_long", "a rewritten 402 that moves the longer window");
  assert.equal(verifyOffer(twinOffer, { ...at(0), accept: twin.accepts[0] }).valid, true, "control: one accept at the shortest window");
  assert.equal(verifyOffer(twinOffer, { ...at(0), accept: twin.accepts[1] }).reason, "timeout_too_long", "one accept without a position is held to the shortest");
  assert.equal(verifyOffer(twinOffer, { ...at(0), paymentRequired: { ...twin, accepts: [twin.accepts[1]] } }).reason, "timeout_too_long", "a shortened list is held to the shortest");
  // A signed list that does not line up with the accepts is not a record this server makes.
  assert.equal(verifyOffer(signOffer({ ...record, maxTimeoutSeconds: [300] }, signer), at(0)).reason, "unexpected_record");
  assert.equal(verifyOffer(signOffer({ ...record, maxTimeoutSeconds: [300, "300", 300] }, signer), at(0)).reason, "unexpected_record");
});

await test("a forged or altered offer is refused: every record field, the signature, the header, another key, another protocol's token", async () => {
  const [h, p, s] = jws.split(".");
  const reRecord = (change) => `${h}.${Buffer.from(JSON.stringify({ ...record, ...change })).toString("base64url")}.${s}`;
  for (const change of [{ exp: record.exp + 86400 }, { iat: record.iat - 10 }, { resource: "https://example.test/api/dear" }, { method: "GET" }, { iss: "did:web:evil.test" }, { id: "other" }, { accepts: [...record.accepts, acceptDigest({ ...PR.accepts[0], payTo: "0x000000000000000000000000000000000000bEEF" })], maxTimeoutSeconds: [...record.maxTimeoutSeconds, 300] }, { accepts: record.accepts.slice(0, 1), maxTimeoutSeconds: record.maxTimeoutSeconds.slice(0, 1) }, { maxTimeoutSeconds: [86400, 86400, 86400] }]) {
    assert.equal(verifyOffer(reRecord(change), at(0)).reason, "bad_signature", JSON.stringify(Object.keys(change)));
  }
  const sig = Buffer.from(s, "base64url"); sig[7] ^= 1;
  assert.equal(verifyOffer(`${h}.${p}.${sig.toString("base64url")}`, at(0)).reason, "bad_signature");
  const head = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  assert.equal(verifyOffer(`${head({ alg: "none", kid: "o1-test", typ: OFFER_TYP })}.${p}.${s}`, at(0)).reason, "unexpected_header");
  assert.equal(verifyOffer(`${head({ alg: "none", kid: "o1-test", typ: OFFER_TYP })}.${p}.`, at(0)).valid, false);
  assert.equal(verifyOffer(`${head({ alg: "EdDSA", kid: "o9", typ: OFFER_TYP })}.${p}.${s}`, at(0)).reason, "unknown_kid");
  assert.equal(verifyOffer(jws, { keys: loadOfferKeys({ ...ENV_A, OFFER_SIGNING_KEY: pemB64(B.privateKey) }).keys, now: T0 }).reason, "bad_signature", "another key under the same kid");
  assert.equal(verifyOffer(jws, { keys: [], now: T0 }).reason, "unknown_kid");
  // Cross-protocol: a receipt is not an offer and an offer is not a receipt, even under one key.
  const sameKeyAsReceipt = loadReceiptKeys({ RECEIPT_SIGNING_KEY: ENV_A.OFFER_SIGNING_KEY, RECEIPT_SIGNING_KEY_ID: "o1-test" });
  const receipt = signReceipt({ v: 1, id: "x", iat: new Date(T0).toISOString(), accepts: record.accepts, exp: record.exp }, sameKeyAsReceipt.signer);
  assert.equal(verifyOffer(receipt, at(0)).reason, "unexpected_header");
  assert.equal(verifyReceipt(jws, { keys: sameKeyAsReceipt.keys }).valid, false);
  for (const junk of [null, 5, "", "a.b", "a.b.c.d", "!!.!!.!!", "x".repeat(OFFER_MAX_BYTES + 1), `${head({})}.${head([])}.${s}`, `${h}.${head({ v: 2 })}.${s}`, `${h}.${head({ v: 1, accepts: "x", iat: 1, exp: 2 })}.${s}`]) {
    assert.equal(verifyOffer(junk, at(0)).valid, false);
  }
  assert.ok(Object.keys(OFFER_REASON_TEXT).length >= 13);
});

await test("an offer expires, and one dated ahead is not yet valid", async () => {
  assert.equal(verifyOffer(jws, at(299_000)).valid, true);
  assert.equal(verifyOffer(jws, at(329_000)).valid, true, "inside the default 30 s skew");
  assert.equal(verifyOffer(jws, at(331_000)).reason, "expired");
  assert.equal(verifyOffer(jws, { ...at(301_000), clockSkewSeconds: 0 }).reason, "expired");
  assert.equal(verifyOffer(jws, at(-31_000)).reason, "not_yet_valid");
  assert.equal(verifyOffer(jws, at(-20_000)).valid, true);
});

await test("rotation: the retired key stays published and verifies only inside its window", async () => {
  const T = T0 + 3600_000;
  const rot = loadOfferKeys({ OFFER_SIGNING_KEY: pemB64(B.privateKey), OFFER_SIGNING_KEY_ID: "o2", OFFER_SIGNING_KEY_VALID_FROM: new Date(T).toISOString(), OFFER_RETIRED_KEYS: JSON.stringify([{ kid: "o1-test", x: xOf(A), validUntil: new Date(T).toISOString() }]) });
  assert.equal(rot.keys.map((k) => `${k.kid}:${k.status}`).join(","), "o2:current,o1-test:retired");
  const mk = (now, s2) => signOffer(buildOfferRecord({ iss: "i", method: "GET", paymentRequired: PR, now }), s2);
  assert.equal(verifyOffer(mk(T - 60_000, signer), { keys: rot.keys, now: T - 30_000 }).valid, true, "signed by the retired key inside its window");
  assert.equal(verifyOffer(mk(T + 60_000, signer), { keys: rot.keys, now: T + 61_000 }).reason, "key_not_valid_at_issue", "the retired key after its window");
  assert.equal(verifyOffer(mk(T + 60_000, rot.signer), { keys: rot.keys, now: T + 61_000 }).valid, true);
  assert.equal(verifyOffer(mk(T - 60_000, rot.signer), { keys: rot.keys, now: T - 30_000 }).reason, "key_not_valid_at_issue", "the new key before its valid-from");
  resetOfferKeys({ OFFER_SIGNING_KEY: pemB64(B.privateKey), OFFER_SIGNING_KEY_ID: "o2", OFFER_RETIRED_KEYS: JSON.stringify([{ kid: "o1-test", x: xOf(A), validUntil: new Date(T).toISOString() }]) });
  const jwks = offerJwks();
  assert.deepEqual(jwks.keys.map((k) => [k.kid, k.kty, k.crv, k.alg, k.use, k.x, k.status]), [["o2", "OKP", "Ed25519", "EdDSA", "sig", xOf(B), "current"], ["o1-test", "OKP", "Ed25519", "EdDSA", "sig", xOf(A), "retired"]]);
  assert.equal(/"d"\s*:/.test(JSON.stringify(jwks)), false, "no private part");
  const did = offerDidDocument("https://agent402.tools");
  assert.equal(did.id, "did:web:agent402.tools");
  assert.deepEqual(did.verificationMethod.map((m) => [m.id, m.type, m.controller, m.publicKeyJwk.x]), [["did:web:agent402.tools#o2", "JsonWebKey2020", "did:web:agent402.tools", xOf(B)], ["did:web:agent402.tools#o1-test", "JsonWebKey2020", "did:web:agent402.tools", xOf(A)]]);
  assert.deepEqual(did.assertionMethod, ["did:web:agent402.tools#o2", "did:web:agent402.tools#o1-test"]);
  assert.equal(didWebOf("http://127.0.0.1:8080"), "did:web:127.0.0.1%3A8080");
  // Every colon is encoded, not only the first: an IPv6 host with a port keeps
  // no bare colon that a resolver would read as a path separator.
  assert.equal(didWebOf("http://[::1]:8080"), "did:web:[%3A%3A1]%3A8080");
  assert.equal(didWebOf("https://[2001:db8::7]/"), "did:web:[2001%3Adb8%3A%3A7]");
  assert.equal(didWebOf("https://agent402.tools"), "did:web:agent402.tools");
  // A verifier holding only the JWK Set checks an offer.
  assert.equal(verifyOffer(mk(T + 60_000, rot.signer), { keys: jwks.keys, now: T + 61_000 }).valid, true);
});

await test("the cache: one signature per offer, renewed at half life, bounded; a hit signs nothing", async () => {
  resetOfferKeys(ENV_A);
  const hv = headerOf(PR);
  const c0 = offerSigningCounts();
  const first = signedOfferFor("GET", hv, { iss: "i", now: T0 });
  assert.equal(signedOfferFor("GET", hv, { iss: "i", now: T0 + 149_000 }), first, "reused inside the first half of its life");
  assert.equal(verifyOffer(first, { keys, now: T0 + 149_000, paymentRequired: PR, method: "GET" }).valid, true);
  const renewed = signedOfferFor("GET", hv, { iss: "i", now: T0 + 151_000 });
  assert.notEqual(renewed, first, "past half life a fresh offer is signed");
  assert.equal(verifyOffer(renewed, { keys, now: T0 + 151_000 }).record.exp, Math.floor((T0 + 151_000) / 1000) + 300, "so a served offer always has at least half its life left");
  assert.notEqual(signedOfferFor("POST", hv, { iss: "i", now: T0 }), first, "the method is part of the key");
  const c1 = offerSigningCounts();
  assert.deepEqual([c1.signed - c0.signed, c1.hits - c0.hits], [3, 1]);
  assert.equal(signedOfferFor("GET", "not base64 json", { now: T0 }), null);
  assert.equal(signedOfferFor("GET", headerOf({ ...PR, accepts: [] }), { now: T0 }), null);
  assert.equal(signedOfferFor("GET", undefined, { now: T0 }), null);
  for (let i = 0; i < 4500; i++) signedOfferFor("GET", headerOf({ ...PR, resource: { url: `https://example.test/api/hash?n=${i}` } }), { now: T0 });
  assert.ok(offerSigningCounts().cached <= 4000, "the cache is bounded");
  // The key is a fixed-size digest of (method, header value), never the value.
  const big = headerOf({ ...PR, resource: { url: `https://example.test/api/big?pad=${"z".repeat(12_000)}` } });
  const bigOffer = signedOfferFor("GET", big, { now: T0 });
  const keysNow = __offerCacheKeysForTests();
  assert.ok(keysNow.length > 0 && keysNow.every((k) => typeof k === "string" && k.length === 44), "every cache key is a 32-byte digest (44 base64 characters)");
  assert.ok(!keysNow.some((k) => k.includes("zzzz") || k.includes(big.slice(0, 40))), "no key holds the header value");
  assert.equal(signedOfferFor("GET", big, { now: T0 + 1000 }), bigOffer, "a large header is still served from the cache");
  // A hit (every unpaid 402 after the first for a route and price) signs
  // nothing: the signer is not called again and the same offer comes back.
  const cached = signedOfferFor("GET", hv, { now: T0 + 151_500 });
  const h0 = offerSigningCounts();
  const N = 2000;
  let same = 0;
  for (let i = 0; i < N; i++) if (signedOfferFor("GET", hv, { now: T0 + 151_500 }) === cached) same++;
  const h1 = offerSigningCounts();
  assert.deepEqual([h1.signed - h0.signed, h1.hits - h0.hits, same], [0, N, N], "a hit signs nothing and returns the cached offer");
  // A miss (decode a full-size header, digest its accepts, sign):
  const wide = { ...PR, accepts: Array.from({ length: 12 }, (_, i) => ({ ...PR.accepts[0], network: `eip155:${i + 1}`, extra: { pad: "x".repeat(400) } })), extensions: { bazaar: { pad: "y".repeat(3000) } } };
  const M = 2000;
  let t = process.hrtime.bigint();
  for (let i = 0; i < M; i++) signedOfferFor("GET", headerOf({ ...wide, resource: { url: `https://example.test/api/w?n=${i}` } }), { now: T0 });
  const missUs = Number(process.hrtime.bigint() - t) / 1e3 / M;
  console.log(`     cache miss (a 12-accept ${headerOf(wide).length}-byte header) ${missUs.toFixed(0)} us`);
  assert.ok(missUs < 1000, `a miss costs ${missUs.toFixed(0)} us (under 1 ms)`);
});

await test("the free check reads a submission: the header value or the object, and says why in words", async () => {
  resetOfferKeys(ENV_A);
  const offer = signedOfferFor("POST", headerOf(PR), { iss: "i" });
  assert.equal(checkOfferSubmission({ offer, paymentRequired: headerOf(PR), method: "POST" }).valid, true);
  assert.equal(checkOfferSubmission({ offer, paymentRequired: PR }).valid, true);
  assert.equal(checkOfferSubmission({ offer, accept: PR.accepts[2] }).valid, true);
  const bad = checkOfferSubmission({ offer, accept: { ...PR.accepts[0], amount: "1" } });
  assert.deepEqual([bad.valid, bad.reason, bad.detail], [false, "accept_not_in_offer", OFFER_REASON_TEXT.accept_not_in_offer]);
  assert.equal(checkOfferSubmission({ offer, paymentRequired: "%%%" }).reason, "binding_unreadable");
  assert.equal(checkOfferSubmission({}).reason, "not_an_offer");
  assert.equal(checkOfferSubmission({ offer, method: "GET" }).reason, "method_mismatch");
});

await test("the body mirror carries the offer on a 402 only, beside PAYMENT-REQUIRED, with no header, and a failure never breaks the answer", async () => {
  resetOfferKeys({});
  assert.equal(offersServed(), false);
  resetOfferKeys(ENV_A);
  const signedOffer = offerForBody({ iss: "did:web:example.test" });
  assert.equal(offersServed(), true);
  const run = (status, headers, opt = signedOffer) => {
    const set = new Map(Object.entries(headers));
    const res = { statusCode: status, headersSent: false, getHeader: (n) => set.get(n), setHeader: (n, v) => set.set(n, v), send: (c) => c };
    paymentRequiredBodyMiddleware({ signedOffer: opt })({ method: "GET", headers: {} }, res, () => {});
    const before = [...set.keys()].join();
    const out = JSON.parse(res.send('{"ours":1}'));
    assert.equal([...set.keys()].join(), before, "no header is added");
    return out;
  };
  const hv = headerOf(PR);
  const body = run(402, { "PAYMENT-REQUIRED": hv });
  assert.equal(verifyOffer(body[OFFER_BODY_FIELD], { keys, paymentRequired: PR, method: "GET" }).valid, true);
  assert.equal(OFFER_BODY_FIELD in withoutPaymentRequired(body), false, "a relayed refusal drops it with the offer");
  assert.equal(OFFER_BODY_FIELD in run(412, { "PAYMENT-REQUIRED": hv }), false, "only a 402");
  assert.deepEqual(run(200, { "PAYMENT-REQUIRED": hv }), { ours: 1 });
  assert.deepEqual(run(402, {}), { ours: 1 }, "only beside PAYMENT-REQUIRED");
  assert.deepEqual(run(402, { "PAYMENT-REQUIRED": "garbage" }), { ours: 1 });
  const { [OFFER_BODY_FIELD]: _o, ...rest } = body;
  assert.deepEqual(run(402, { "PAYMENT-REQUIRED": hv }, () => { throw new Error("x"); }), rest, "a signer that throws leaves the rest of the body");
});

// ---- the second (ML-DSA-65) signature ----
const PQ = generateKeyPairSync("ml-dsa-65"), PQ_OLD = generateKeyPairSync("ml-dsa-65");
const pubOf = (k) => k.publicKey.export({ format: "jwk" }).pub;
const ENV_PQ = { ...ENV_A, OFFER_PQ_SIGNING_KEY: pemB64(PQ.privateKey), OFFER_PQ_SIGNING_KEY_ID: "opq1-test" };
const swapPart = (jws, i, fn) => { const p = jws.split("."); p[i] = fn(p[i]); return p.join("."); };
const recode = (part, fn) => Buffer.from(JSON.stringify(fn(JSON.parse(Buffer.from(part, "base64url").toString("utf8"))))).toString("base64url");

await test("the second signature's switch: unset is off; unusable settings are refused under OFFER_PQ_ names; a kid shared with an Ed25519 offer key is refused", async () => {
  assert.deepEqual(loadOfferPostQuantumKeys(ENV_A), { signer: null, keys: [], error: null });
  resetOfferKeys(ENV_A);
  assert.equal(offerPostQuantumOn(), false);
  assert.equal(signedOfferPartsFor("GET", headerOf(PR), { now: T0 }).pq, null, "an offer without the switch has no second signature");
  const cases = {
    "OFFER_PQ_SIGNING_KEY_ID is missing": { OFFER_PQ_SIGNING_KEY: ENV_PQ.OFFER_PQ_SIGNING_KEY },
    "OFFER_PQ_SIGNING_KEY is not one line of base64": { ...ENV_PQ, OFFER_PQ_SIGNING_KEY: "not base64 !!" },
    "not ML-DSA-65": { ...ENV_PQ, OFFER_PQ_SIGNING_KEY: pemB64(A.privateKey) },
    "OFFER_PQ_RETIRED_KEYS is not JSON": { ...ENV_PQ, OFFER_PQ_RETIRED_KEYS: "{" },
    "also an offer Ed25519 kid": { ...ENV_PQ, OFFER_PQ_SIGNING_KEY_ID: "o1-test" },
  };
  for (const [want, env] of Object.entries(cases)) {
    const r = loadOfferPostQuantumKeys(env);
    assert.equal(r.signer, null, want);
    assert.ok(String(r.error).includes(want), `${want}: ${r.error}`);
    assert.equal(/RECEIPT_/.test(r.error), false, r.error);
    assert.equal(String(r.error).includes(ENV_PQ.OFFER_PQ_SIGNING_KEY.slice(20, 50)), false);
  }
  // The receipt's post-quantum key is not the offer's: neither setting reads the other.
  assert.equal(loadOfferPostQuantumKeys({ ...ENV_A, RECEIPT_PQ_SIGNING_KEY: ENV_PQ.OFFER_PQ_SIGNING_KEY, RECEIPT_PQ_SIGNING_KEY_ID: "rpq" }).signer, null);
  assert.equal(loadPostQuantumKeys(ENV_PQ).signer, null);
  const good = loadOfferPostQuantumKeys(ENV_PQ);
  assert.deepEqual(good.keys.map((k) => [k.kid, k.pub, k.status]), [["opq1-test", pubOf(PQ), "current"]]);
});

await test("hybrid: both signatures verify over one record; a tampered record, a swapped or foreign signature and an out-of-window key are refused", async () => {
  resetOfferKeys(ENV_PQ);
  assert.equal(offerPostQuantumOn(), true);
  const pqKeys = offerPostQuantumKeys().keys;
  const parts = signedOfferPartsFor("POST", headerOf(PR), { iss: "did:web:example.test", now: T0 });
  assert.ok(parts.jws && parts.pq, "the offer and its second signature are made together");
  assert.match(parts.pq, /^[A-Za-z0-9_-]+\.\.[A-Za-z0-9_-]+$/, "a detached JWS: <header>..<signature>");
  assert.deepEqual(JSON.parse(Buffer.from(parts.pq.split(".")[0], "base64url").toString("utf8")), { alg: "ML-DSA-65", kid: "opq1-test", typ: OFFER_PQ_TYP });
  assert.ok(parts.pq.length > 4000 && parts.pq.length < 4600, `the second signature is ${parts.pq.length} characters`);
  assert.equal(verifyOffer(parts.jws, { keys, now: T0, paymentRequired: PR, method: "POST" }).valid, true, "the Ed25519 offer is the same as without the switch");
  assert.deepEqual(verifyOfferPostQuantum(parts.jws, parts.pq, { keys: pqKeys }), { valid: true, reason: null, alg: "ML-DSA-65", kid: "opq1-test" });
  // Published keys (the JWK Set's postQuantum member: kid and pub only) check the same way.
  const published = offerJwks().postQuantum.keys;
  assert.deepEqual(published.map((k) => [k.kid, k.kty, k.alg, k.pub]), [["opq1-test", "AKP", "ML-DSA-65", pubOf(PQ)]]);
  assert.equal(verifyOfferPostQuantum(parts.jws, parts.pq, { keys: published.map(({ kid, pub }) => ({ kid, pub })) }).valid, true);
  // Tamper: the record (a raised amount digest, a later exp), each one breaks BOTH signatures.
  for (const change of [(r) => ({ ...r, exp: r.exp + 3600 }), (r) => ({ ...r, accepts: [acceptDigest({ ...PR.accepts[0], amount: "1" }), ...r.accepts.slice(1)] }), (r) => ({ ...r, resource: "https://example.test/api/other" })]) {
    const forged = swapPart(parts.jws, 1, (p) => recode(p, change));
    assert.equal(verifyOffer(forged, { keys, now: T0 }).reason, "bad_signature");
    assert.equal(verifyOfferPostQuantum(forged, parts.pq, { keys: pqKeys }).reason, "bad_signature");
  }
  // The signature itself: a flipped byte, another offer's, a receipt's, a header that is not this typ.
  const flipped = swapPart(parts.pq, 2, (p) => { const b = Buffer.from(p, "base64url"); b[10] ^= 1; return b.toString("base64url"); });
  assert.equal(verifyOfferPostQuantum(parts.jws, flipped, { keys: pqKeys }).reason, "bad_signature");
  const other = signedOfferPartsFor("GET", headerOf(PR), { iss: "did:web:example.test", now: T0 });
  assert.equal(verifyOfferPostQuantum(parts.jws, other.pq, { keys: pqKeys }).reason, "bad_signature", "one offer's second signature does not cover another");
  const asReceipt = signPostQuantum(parts.jws, offerPostQuantumKeys().signer);
  assert.ok(JSON.parse(Buffer.from(asReceipt.split(".")[0], "base64url").toString("utf8")).typ === RECEIPT_PQ_TYP);
  assert.equal(verifyOfferPostQuantum(parts.jws, asReceipt, { keys: pqKeys }).reason, "unexpected_header", "a receipt-typed signature is not an offer's");
  assert.equal(verifyOfferPostQuantum(parts.jws, parts.pq, { keys: [{ kid: "opq1-test", pub: pubOf(PQ_OLD) }] }).reason, "bad_signature", "another key under the same kid");
  assert.equal(verifyOfferPostQuantum(parts.jws, parts.pq, { keys: [] }).reason, "unknown_kid");
  assert.equal(verifyOfferPostQuantum(parts.jws, parts.pq, { keys: [{ ...pqKeys[0], validFrom: new Date(T0 + 60_000).toISOString() }] }).reason, "key_not_valid_at_issue");
  assert.equal(verifyOfferPostQuantum(parts.jws, "x".repeat(7000), { keys: pqKeys }).reason, "not_a_detached_jws");
  assert.equal(verifyOfferPostQuantum(42, parts.pq, { keys: pqKeys }).reason, "not_a_detached_jws");
  // Rotation: a retired key's signatures verify inside its window only.
  const retiredEnv = { ...ENV_A, OFFER_PQ_SIGNING_KEY: pemB64(PQ_OLD.privateKey), OFFER_PQ_SIGNING_KEY_ID: "opq0" };
  resetOfferKeys(retiredEnv);
  const oldParts = signedOfferPartsFor("POST", headerOf(PR), { now: T0 });
  resetOfferKeys({ ...ENV_PQ, OFFER_PQ_RETIRED_KEYS: JSON.stringify([{ kid: "opq0", pub: pubOf(PQ_OLD), validUntil: new Date(T0 + 1000).toISOString() }]) });
  assert.equal(verifyOfferPostQuantum(oldParts.jws, oldParts.pq).valid, true, "the retired key stays published");
  assert.deepEqual(offerJwks().postQuantum.keys.map((k) => [k.kid, k.status]), [["opq1-test", "current"], ["opq0", "retired"]]);
  resetOfferKeys({ ...ENV_PQ, OFFER_PQ_RETIRED_KEYS: JSON.stringify([{ kid: "opq0", pub: pubOf(PQ_OLD), validUntil: new Date(T0 - 1000).toISOString() }]) });
  assert.equal(verifyOfferPostQuantum(oldParts.jws, oldParts.pq).reason, "key_not_valid_at_issue");
});

await test("the second signature is cached with its offer; the free check reports it beside `valid`, which never reads it", async () => {
  resetOfferKeys(ENV_PQ);
  const hv = headerOf(PR);
  const c0 = offerSigningCounts();
  const first = signedOfferPartsFor("GET", hv, { now: T0 });
  const again = signedOfferPartsFor("GET", hv, { now: T0 + 1000 });
  assert.deepEqual(again, first, "a hit returns the same pair");
  const c1 = offerSigningCounts();
  assert.deepEqual([c1.signed - c0.signed, c1.postQuantum - c0.postQuantum, c1.hits - c0.hits], [1, 1, 1]);
  assert.equal(signedOfferFor("GET", hv, { now: T0 + 2000 }), first.jws, "the Ed25519-only reader is unchanged");
  const M = 200;
  let t = process.hrtime.bigint();
  for (let i = 0; i < M; i++) signedOfferPartsFor("GET", headerOf({ ...PR, resource: { url: `https://example.test/api/pq?n=${i}` } }), { now: T0 });
  const missUs = Number(process.hrtime.bigint() - t) / 1e3 / M;
  console.log(`     a miss with the second signature: ${missUs.toFixed(0)} us`);
  assert.ok(missUs < 5000, `a miss with the second signature costs ${missUs.toFixed(0)} us (under 5 ms)`);
  // The free check: postQuantum only while a key is published.
  const sub = (extra, opts) => checkOfferSubmission({ offer: first.jws, paymentRequired: PR, ...extra }, { keys, now: T0, ...opts });
  assert.equal("postQuantum" in sub({}, { pqKeys: [] }), false, "no post-quantum key published: no field");
  assert.equal(sub({}).postQuantum, null, "none sent: null");
  const good = sub({ postQuantumSignature: first.pq });
  assert.equal(good.valid, true);
  assert.deepEqual(good.postQuantum, { valid: true, reason: null, alg: "ML-DSA-65", kid: "opq1-test" });
  const flipped = swapPart(first.pq, 2, (p) => { const b = Buffer.from(p, "base64url"); b[5] ^= 1; return b.toString("base64url"); });
  const bad = sub({ postQuantumSignature: flipped });
  assert.deepEqual([bad.valid, bad.postQuantum.valid, bad.postQuantum.reason], [true, false, "bad_signature"], "a broken second signature is reported, and `valid` stays the Ed25519 verdict");
  const forgedOffer = swapPart(first.jws, 1, (p) => recode(p, (r) => ({ ...r, exp: r.exp + 60 })));
  const both = checkOfferSubmission({ offer: forgedOffer, postQuantumSignature: first.pq }, { keys, now: T0 });
  assert.deepEqual([both.valid, both.reason, both.postQuantum.valid], [false, "bad_signature", false], "a tampered offer fails both");
  assert.equal(sub({ postQuantumSignature: 7 }).postQuantum.reason, "not_a_detached_jws");
});

await test("the body mirror carries both signatures on a 402, with no header; a relayed refusal drops both; the keys are published", async () => {
  resetOfferKeys(ENV_PQ);
  const signedOffer = offerForBody({ iss: "did:web:example.test" });
  const set = new Map([["PAYMENT-REQUIRED", headerOf(PR)]]);
  const res = { statusCode: 402, headersSent: false, getHeader: (n) => set.get(n), setHeader: (n, v) => set.set(n, v), send: (c) => c };
  paymentRequiredBodyMiddleware({ signedOffer })({ method: "GET", headers: {} }, res, () => {});
  const body = JSON.parse(res.send('{"ours":1}'));
  assert.deepEqual([...set.keys()], ["PAYMENT-REQUIRED"], "no header is added");
  assert.equal(verifyOffer(body[OFFER_BODY_FIELD], { keys, paymentRequired: PR, method: "GET" }).valid, true);
  assert.equal(verifyOfferPostQuantum(body[OFFER_BODY_FIELD], body[OFFER_PQ_BODY_FIELD]).valid, true);
  const relayed = withoutPaymentRequired(body);
  assert.equal(OFFER_BODY_FIELD in relayed || OFFER_PQ_BODY_FIELD in relayed, false);
  // A signer of the earlier shape (a bare JWS) still mirrors.
  const bare = { ...res, send: (c) => c };
  paymentRequiredBodyMiddleware({ signedOffer: () => "a.b.c" })({ method: "GET", headers: {} }, bare, () => {});
  assert.deepEqual(JSON.parse(bare.send('{"ours":1}'))[OFFER_BODY_FIELD], "a.b.c");
  const did = offerDidDocument("https://example.test");
  assert.deepEqual(did.verificationMethod.map((m) => [m.id, m.publicKeyJwk.kty]), [["did:web:example.test#o1-test", "OKP"], ["did:web:example.test#opq1-test", "AKP"]]);
  assert.equal(did.verificationMethod[1].publicKeyJwk.pub, pubOf(PQ));
  assert.deepEqual(offerJwks().keys.map((k) => k.kty), ["OKP"], "the JWK Set's keys stay Ed25519; the second signature's are in postQuantum");
  assert.equal(/"(d|priv)"\s*:/.test(JSON.stringify(offerJwks()) + JSON.stringify(did)), false, "no private part is published");
  resetOfferKeys(ENV_A);
  assert.equal("postQuantum" in offerJwks(), false, "off: the JWK Set is as it was");
});

// ---- through the server ----
const decodePr = (res) => JSON.parse(Buffer.from(res.headers.get("payment-required"), "base64").toString("utf8"));
const offerOf = async (res) => (await res.clone().json())[OFFER_BODY_FIELD] ?? null;
const HASH = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "offer" }) };
// A port-0 boot binds first and names itself by the port it holds.
let BOOT_DID = null;
let off = null, on = null, pqOn = null;
try {
  off = await bootPaidWires({ label: "offers-off" });
  pqOn = await bootPaidWires({ label: "offers-pq", env: ENV_PQ });
  on = await bootPaidWires({ label: "offers-on", env: { ...ENV_A, OFFER_RETIRED_KEYS: JSON.stringify([{ kid: "o0", x: xOf(B), validUntil: "2026-01-01T00:00:00Z" }]) } });
  BOOT_DID = didWebOf(`http://127.0.0.1:${new URL(on.url).port}`);

  await test("without a key: no offer header, no key routes, no check route, nothing logged", async () => {
    const r = await fetch(`${off.url}/api/hash`, HASH);
    assert.equal(r.status, 402);
    assert.equal(await offerOf(r), null);
    for (const p of [OFFER_JWKS_PATH, OFFER_DID_PATH]) assert.equal((await fetch(`${off.url}${p}`)).status, 404, p);
    assert.equal((await fetch(`${off.url}${OFFER_VERIFY_PATH}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 404);
    assert.equal(/\[offers\]/.test(off.log()), false);
    assert.equal((await (await fetch(`${off.url}/llms.txt`)).text()).includes(OFFER_BODY_FIELD), false);
  });

  await test("with a key: the 402 body gains signedOffer and nothing a buyer or an index parses changes", async () => {
    assert.match(on.log(), /\[offers\] signing on, key o1-test/);
    assert.equal(on.log().includes(ENV_A.OFFER_SIGNING_KEY.slice(20, 50)), false);
    const llms = await (await fetch(`${on.url}/llms.txt`)).text();
    assert.ok(llms.includes("**Signed offers.**") && llms.includes(OFFER_JWKS_PATH) && llms.includes(OFFER_VERIFY_PATH));
    const a = await fetch(`${off.url}/api/hash`, HASH);
    const b = await fetch(`${on.url}/api/hash`, HASH);
    assert.equal(b.status, 402);
    const jwsLive = await offerOf(b);
    assert.ok(jwsLive && jwsLive.length < 1400, `the offer is ${jwsLive?.length} bytes`);
    // Same header names, same PAYMENT-REQUIRED and body once each server's own address is set aside.
    const names = (r) => [...r.headers.keys()].sort();
    assert.deepEqual(names(b), names(a));
    const norm = (s, url) => s.split(url).join("H").split(new URL(url).host).join("HOST");
    const pa = JSON.parse(norm(JSON.stringify(decodePr(a)), off.url)), pb = JSON.parse(norm(JSON.stringify(decodePr(b)), on.url));
    const steady = (pr) => { for (const acc of pr.accepts) if (acc.extra && "feePayer" in acc.extra) acc.extra.feePayer = "F"; for (const acc of pr.accepts) if (!acc.network.startsWith("eip155:")) acc.payTo = "P"; return pr; };
    assert.deepEqual(steady(pb), steady(pa), "the PAYMENT-REQUIRED object is the same");
    const bodyKeys = (t) => Object.keys(JSON.parse(t)).sort();
    assert.deepEqual(bodyKeys(await b.clone().text()).filter((k) => k !== OFFER_BODY_FIELD), bodyKeys(await a.text()), "the body has the same fields, and the offer");
    assert.equal(parsePaymentRequired(await b.clone().json()).success, true, "the body still parses as a protocol PaymentRequired");
    // The offer verifies against exactly what this 402 carries.
    const jwks = await (await fetch(`${on.url}${OFFER_JWKS_PATH}`)).json();
    const pr = decodePr(b);
    const v = verifyOffer(jwsLive, { keys: jwks.keys, paymentRequired: pr, method: "POST" });
    assert.equal(v.valid, true, v.reason);
    assert.equal(v.record.resource, pr.resource.url);
    assert.equal(v.record.accepts.length, pr.accepts.length);
    assert.equal(v.record.iss, BOOT_DID, "the issuer is the did:web of the server's own base URL");
    // Any accept changed after the fact fails.
    const forged = { ...pr, accepts: pr.accepts.map((x, i) => (i === 0 ? { ...x, payTo: "0x000000000000000000000000000000000000bEEF" } : x)) };
    assert.equal(verifyOffer(jwsLive, { keys: jwks.keys, paymentRequired: forged }).reason, "accept_not_in_offer");
    // The body's full offer (the mirror) verifies too.
    const mirrored = JSON.parse(await b.text());
    assert.equal(verifyOffer(jwsLive, { keys: jwks.keys, paymentRequired: { resource: mirrored.resource, accepts: mirrored.accepts } }).valid, true);
  });

  await test("the same offer is served again from the cache; another route and another method get their own", async () => {
    const one = await offerOf(await fetch(`${on.url}/api/hash`, HASH));
    const two = await offerOf(await fetch(`${on.url}/api/hash`, HASH));
    assert.equal(two, one, "one signature, many 402s");
    const other = await fetch(`${on.url}/api/uuid`);
    assert.equal(other.status, 402);
    assert.notEqual(await offerOf(other), one);
    const jwks = await (await fetch(`${on.url}${OFFER_JWKS_PATH}`)).json();
    assert.equal(verifyOffer(await offerOf(other), { keys: jwks.keys, paymentRequired: decodePr(other), method: "GET" }).valid, true);
    assert.equal(verifyOffer(one, { keys: jwks.keys, paymentRequired: decodePr(other) }).reason, "resource_mismatch", "one route's offer does not cover another's quote");
  });

  await test("a client that asks for the compact header checks the accepts it was given", async () => {
    const r = await fetch(`${on.url}/api/hash`, { ...HASH, headers: { ...HASH.headers, "X-Payment-Compact": "1" } });
    assert.equal(r.status, 402);
    const jwks = await (await fetch(`${on.url}${OFFER_JWKS_PATH}`)).json();
    const v = verifyOffer(await offerOf(r), { keys: jwks.keys, paymentRequired: decodePr(r), method: "POST" });
    assert.equal(v.valid, true, v.reason);
  });

  await test("the keys are published as a JWK Set and a did:web document, retired keys included", async () => {
    const jwksRes = await fetch(`${on.url}${OFFER_JWKS_PATH}`);
    const jwks = await jwksRes.json();
    assert.deepEqual(jwks.keys.map((k) => [k.kid, k.status]), [["o1-test", "current"], ["o0", "retired"]]);
    assert.match(jwksRes.headers.get("cache-control"), /max-age=300/);
    const did = await (await fetch(`${on.url}${OFFER_DID_PATH}`)).json();
    assert.equal(did.id, BOOT_DID);
    assert.deepEqual(did.verificationMethod.map((m) => m.publicKeyJwk.x), [xOf(A), xOf(B)]);
    assert.equal(/"d"\s*:/.test(JSON.stringify(jwks) + JSON.stringify(did)), false);
  });

  await test("the free check answers the verdict, and is bounded", async () => {
    const r = await fetch(`${on.url}/api/hash`, HASH);
    const post = (body) => fetch(`${on.url}${OFFER_VERIFY_PATH}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const good = await (await post({ offer: await offerOf(r), paymentRequired: r.headers.get("payment-required"), method: "POST" })).json();
    assert.equal(good.valid, true, good.reason);
    const pr = decodePr(r);
    const bad = await (await post({ offer: await offerOf(r), accept: { ...pr.accepts[0], amount: "1" } })).json();
    assert.deepEqual([bad.valid, bad.reason], [false, "accept_not_in_offer"]);
    assert.equal((await post({})).status, 400);
    assert.equal((await post({ offer: "x".repeat(300_000) })).status, 413);
  });

  await test("with the second signature on: the 402 body carries both, the headers are unchanged, the keys and the free check answer it", async () => {
    assert.match(pqOn.log(), /\[offers\] second signature on, key opq1-test/);
    assert.equal(pqOn.log().includes(ENV_PQ.OFFER_PQ_SIGNING_KEY.slice(20, 50)), false);
    assert.equal(/second signature/.test(on.log().split("\n").filter((l) => l.includes("[offers]")).join("\n")), false, "the Ed25519-only boot says nothing of it");
    const a = await fetch(`${on.url}/api/hash`, HASH);
    const b = await fetch(`${pqOn.url}/api/hash`, HASH);
    assert.equal(b.status, 402);
    assert.deepEqual([...b.headers.keys()].sort(), [...a.headers.keys()].sort(), "the same header names");
    const headerBytes = (r) => [...r.headers].reduce((n, [k, v]) => n + k.length + v.length + 4, 0);
    const norm = (r, url) => headerBytes(r) - [...r.headers].reduce((n, [, v]) => n + (v.split(new URL(url).host).length - 1) * new URL(url).host.length, 0);
    assert.ok(Math.abs(norm(b, pqOn.url) - norm(a, on.url)) < 64, `the header block is the same size (${headerBytes(b)} with, ${headerBytes(a)} without)`);
    for (const [, v] of b.headers) assert.equal(v.includes("..") && v.length > 4000, false, "no header carries the second signature");
    const body = await b.json();
    const jwks = await (await fetch(`${pqOn.url}${OFFER_JWKS_PATH}`)).json();
    assert.equal(verifyOffer(body[OFFER_BODY_FIELD], { keys: jwks.keys, paymentRequired: decodePr(b), method: "POST" }).valid, true);
    assert.deepEqual(jwks.postQuantum.keys.map((k) => [k.kid, k.alg, k.status]), [["opq1-test", "ML-DSA-65", "current"]]);
    assert.equal(verifyOfferPostQuantum(body[OFFER_BODY_FIELD], body[OFFER_PQ_BODY_FIELD], { keys: jwks.postQuantum.keys }).valid, true);
    const did = await (await fetch(`${pqOn.url}${OFFER_DID_PATH}`)).json();
    assert.deepEqual(did.verificationMethod.map((m) => m.publicKeyJwk.kty), ["OKP", "AKP"]);
    const post = (x) => fetch(`${pqOn.url}${OFFER_VERIFY_PATH}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(x) }).then((r) => r.json());
    const good = await post({ offer: body[OFFER_BODY_FIELD], postQuantumSignature: body[OFFER_PQ_BODY_FIELD], paymentRequired: b.headers.get("payment-required"), method: "POST" });
    assert.deepEqual([good.valid, good.postQuantum?.valid, good.postQuantum?.kid], [true, true, "opq1-test"]);
    const tampered = swapPart(body[OFFER_BODY_FIELD], 1, (p) => recode(p, (r) => ({ ...r, exp: r.exp + 600 })));
    const bad = await post({ offer: tampered, postQuantumSignature: body[OFFER_PQ_BODY_FIELD] });
    assert.deepEqual([bad.valid, bad.reason, bad.postQuantum?.valid, bad.postQuantum?.reason], [false, "bad_signature", false, "bad_signature"]);
    assert.equal("postQuantum" in (await (await fetch(`${on.url}${OFFER_VERIFY_PATH}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ offer: await offerOf(a) }) })).json()), false, "a server with no second key answers no postQuantum field");
    const llms = await (await fetch(`${pqOn.url}/llms.txt`)).text();
    assert.ok(llms.includes(OFFER_PQ_BODY_FIELD), "llms.txt names the second signature while it is on");
    assert.equal((await (await fetch(`${on.url}/llms.txt`)).text()).includes(OFFER_PQ_BODY_FIELD), false, "and not while it is off");
  });

  await test("a paid 200 carries no offer; a settled call is unchanged", async () => {
    const w = await on.wallet("evm");
    on.fund(w, 10n ** 12n);
    const paid = await on.pay(w, { method: "POST", path: "/api/hash", body: { text: "offer" } });
    assert.equal(paid.status, 200);
    assert.equal(paid.text.includes(OFFER_BODY_FIELD), false);
  });
} finally {
  await on?.stop();
  await off?.stop();
  await pqOn?.stop();
}
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `: ${failures.join("; ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
