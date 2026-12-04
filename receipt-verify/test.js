// Standalone checks of agent402-receipt-verify (no network, no repo imports):
// a receipt signed with a test key verifies against a pin of its document, a
// tampered payload or signature does not, a retired key keeps verifying
// inside its window, an unknown key id is refused, the answer and request
// digests are checked, and a refresh that changes a pinned key is refused.
import { generateKeyPairSync, sign } from "node:crypto";
import { pinKeys, refreshPin, verifyReceipt, requestDigest, responseDigest, cli, fetchAndPin, verifyOffer, acceptDigest, DEFAULT_OFFER_KEYS_URL, OFFER_REASONS } from "./index.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const b64u = (v) => Buffer.from(v).toString("base64url");
const keyPair = () => { const k = generateKeyPairSync("ed25519"); return { ...k, x: k.publicKey.export({ format: "jwk" }).x }; };
const mint = (kp, kid, record) => {
  const input = `${b64u(JSON.stringify({ alg: "EdDSA", kid, typ: "agent402-receipt+jws" }))}.${b64u(JSON.stringify(record))}`;
  return `${input}.${b64u(sign(null, Buffer.from(input), kp.privateKey))}`;
};
const OLD = keyPair(), CUR = keyPair(), OTHER = keyPair();
const answer = JSON.stringify({ ok: true });
const req = { method: "POST", path: "/api/hash", body: { text: "hi" } };
const record = (iat) => ({ v: 1, id: "r1", iss: "https://seller.example", iat, method: "POST", path: "/api/hash", slug: "hash", requestSha256: requestDigest(req.method, req.path, req.body), responseSha256: responseDigest(answer), priceUsd: "0.001", rail: "x402", network: "eip155:8453", payer: null, settlement: "0xabc", replay: false });
const doc = { keys: [
  { kid: "cur", kty: "OKP", crv: "Ed25519", x: CUR.x, status: "current", validFrom: "2026-11-01T00:00:00.000Z", validUntil: null },
  { kid: "old", kty: "OKP", crv: "Ed25519", x: OLD.x, status: "retired", validFrom: null, validUntil: "2026-11-01T00:00:00.000Z" },
] };
const pin = pinKeys(doc, { source: "test" });
const good = mint(CUR, "cur", record("2026-11-20T00:00:00.000Z"));
const v = verifyReceipt(good, { keys: pin, body: answer, request: req });
ok(v.valid && v.checks.response && v.checks.request && v.kid === "cur", "a current-key receipt verifies with its answer and request");
{
  const w = verifyReceipt(mint(CUR, "cur", { ...record("2026-11-20T00:00:00.000Z"), payTo: "0xdef" }), { keys: pin, body: answer });
  ok(w.valid && w.record.payTo === "0xdef" && !("payTo" in v.record), "a receipt that names the address paid verifies, and one signed before that field does too");
}
const [h, , s] = good.split(".");
ok(verifyReceipt(`${h}.${b64u(JSON.stringify({ ...record("2026-11-20T00:00:00.000Z"), priceUsd: "9" }))}.${s}`, { keys: pin }).reason === "bad_signature", "a tampered payload is bad_signature");
ok(verifyReceipt(`${good.slice(0, -4)}AAAA`, { keys: pin }).valid === false, "a tampered signature does not verify");
const oldR = mint(OLD, "old", record("2026-10-15T00:00:00.000Z"));
ok(verifyReceipt(oldR, { keys: pin }).valid === true, "a retired key's receipt from inside its window still verifies");
ok(verifyReceipt(mint(OLD, "old", record("2026-11-15T00:00:00.000Z")), { keys: pin }).reason === "key_not_valid_at_issue", "a retired key's receipt dated after its window does not");
ok(verifyReceipt(mint(OTHER, "zzz", record("2026-11-20T00:00:00.000Z")), { keys: pin }).reason === "unknown_kid", "an unpinned key id is unknown_kid");
ok(verifyReceipt(mint(OTHER, "cur", record("2026-11-20T00:00:00.000Z")), { keys: pin }).reason === "bad_signature", "another key signing under a pinned kid is bad_signature");
ok(verifyReceipt(good, { keys: pin, body: answer + " " }).reason === "response_mismatch" && verifyReceipt(good, { keys: pin, request: { ...req, body: { text: "bye" } } }).reason === "request_mismatch", "another answer or request is refused");
ok(verifyReceipt("x.y", { keys: pin }).reason === "not_a_compact_jws" && verifyReceipt(42, { keys: pin }).reason === "not_a_receipt", "garbage is refused with a reason");
let threw = null;
try { refreshPin(pin, { keys: [{ kid: "cur", x: OTHER.x }] }); } catch (e) { threw = e; }
ok(threw && /different key bytes/.test(threw.message), "a refresh that swaps a pinned key's bytes is refused");
const next = refreshPin(pin, { keys: [{ kid: "new", x: OTHER.x, status: "current" }] });
ok(next.keys.map((k) => k.kid).sort().join() === "cur,new,old", "a refresh adds new key ids and keeps every pinned one");
let pinned = null;
const fetched = await fetchAndPin("https://keys.example/k.json", { fetchImpl: async () => ({ ok: true, json: async () => doc }) });
pinned = fetched;
ok(pinned.keys.length === 2 && pinned.source === "https://keys.example/k.json", "fetchAndPin reads the document once and pins it");
const lines = [];
const code = await cli(["--help"], { stdout: { write: (t) => lines.push(t) }, stderr: { write: () => {} } });
ok(code === 0 && /check <receipt>/.test(lines.join("")), "--help prints the usage");
// Signed offers: signed the way src/offer-signing.js signs them, checked
// against a pin of the offer key document under the receipt keys' rules.
{
  const mintOffer = (kp, kid, rec, typ = "agent402-offer+jws") => {
    const input = `${b64u(JSON.stringify({ alg: "EdDSA", kid, typ }))}.${b64u(JSON.stringify(rec))}`;
    return `${input}.${b64u(sign(null, Buffer.from(input), kp.privateKey))}`;
  };
  const acc = { scheme: "exact", network: "eip155:8453", asset: "0xA0b8", payTo: "0xabc", amount: "1000" };
  const pr = { resource: { url: "https://seller.example/api/hash" }, accepts: [acc] };
  const iat = Math.floor(Date.parse("2026-11-20T00:00:00.000Z") / 1000);
  const orec = (o = {}) => ({ v: 1, id: "o1", iss: "did:web:seller.example", iat, exp: iat + 300, method: "POST", resource: "https://seller.example/api/hash", accepts: [acceptDigest(acc)], ...o });
  const now = (iat + 60) * 1000;
  const opin = pinKeys(doc, { source: DEFAULT_OFFER_KEYS_URL });
  const offer = mintOffer(CUR, "cur", orec());
  const v1 = verifyOffer(offer, { keys: opin, now, method: "post", paymentRequired: pr, accept: acc });
  ok(v1.valid && v1.checks.accepts && v1.checks.accept && v1.checks.method && v1.kid === "cur", "a signed offer verifies against the pinned offer keys, method, accept and PAYMENT-REQUIRED");
  const [oh, , os] = offer.split(".");
  ok(verifyOffer(`${oh}.${b64u(JSON.stringify(orec({ resource: "https://seller.example/api/other" })))}.${os}`, { keys: opin, now }).reason === "bad_signature", "a tampered offer field is bad_signature");
  ok(verifyOffer(offer, { keys: opin, now, accept: { ...acc, amount: "1" } }).reason === "accept_not_in_offer", "an accept with another amount is not in the offer");
  ok(verifyOffer(offer, { keys: opin, now, paymentRequired: { ...pr, accepts: [acc, { ...acc, payTo: "0xdef" }] } }).reason === "accept_not_in_offer", "a PAYMENT-REQUIRED holding an unsigned accept is refused");
  ok(verifyOffer(offer, { keys: opin, now, accept: { ...acc, maxAmountRequired: "1000" } }).valid && verifyOffer(offer, { keys: opin, now, paymentRequired: { ...pr, accepts: [{ ...acc, maxAmountRequired: 1000 }] } }).valid, "an accept whose amount and maxAmountRequired agree verifies");
  ok(verifyOffer(offer, { keys: opin, now, accept: { ...acc, maxAmountRequired: "999999" } }).reason === "amount_fields_disagree" && verifyOffer(offer, { keys: opin, now, paymentRequired: { ...pr, accepts: [{ ...acc, maxAmountRequired: "999999" }] } }).reason === "amount_fields_disagree" && acceptDigest({ ...acc, maxAmountRequired: "999999" }) === acceptDigest(acc), "an accept whose amount and maxAmountRequired disagree is refused (digest form unchanged)");
  ok(verifyOffer(offer, { keys: opin, now, paymentRequired: pr }).valid && verifyOffer(offer, { keys: opin, now, paymentRequired: { accepts: pr.accepts } }).reason === "resource_missing" && verifyOffer(offer, { keys: opin, now, resource: "https://seller.example/api/hash", paymentRequired: { ...pr, resource: {} } }).reason === "resource_missing", "a PAYMENT-REQUIRED with its resource stripped is refused; the intact one verifies");
  ok(OFFER_REASONS.resource_missing && OFFER_REASONS.amount_fields_disagree && OFFER_REASONS.binding_unreadable && OFFER_REASONS.timeout_too_long, "every new offer reason is worded");
  ok(verifyOffer(offer, { keys: opin, now, method: "POST", resource: pr.resource.url, accept: acc, paymentRequired: pr }).valid
    && [{ paymentRequired: [pr] }, { paymentRequired: Buffer.from(JSON.stringify(pr)).toString("base64") }, { paymentRequired: 5 }, { method: ["POST"] }, { resource: { url: pr.resource.url } }, { accept: [acc] }, { accept: "exact" }]
      .every((o) => verifyOffer(offer, { keys: opin, now, ...o }).reason === "binding_unreadable"), "binding material of the wrong type is refused as binding_unreadable; each readable form verifies");
  const timed = mintOffer(CUR, "cur", orec({ maxTimeoutSeconds: [300] }));
  ok(verifyOffer(timed, { keys: opin, now, accept: { ...acc, maxTimeoutSeconds: 300 }, paymentRequired: { ...pr, accepts: [{ ...acc, maxTimeoutSeconds: 300 }] } }).valid
    && verifyOffer(timed, { keys: opin, now, accept: { ...acc, maxTimeoutSeconds: 301 } }).reason === "timeout_too_long"
    && verifyOffer(timed, { keys: opin, now, paymentRequired: { ...pr, accepts: [{ ...acc, maxTimeoutSeconds: 301 }] } }).reason === "timeout_too_long", "an accept is held to the window the offer signed for it");
  ok(verifyOffer(offer, { keys: opin, now, accept: { ...acc, maxTimeoutSeconds: 86400 } }).valid
    && verifyOffer(offer, { keys: opin, now, accept: { ...acc, maxTimeoutSeconds: 86401 } }).reason === "timeout_too_long"
    && verifyOffer(offer, { keys: opin, now, accept: { ...acc, maxTimeoutSeconds: 604900, extra: { name: "GatewayWalletBatched" } } }).valid
    && verifyOffer(offer, { keys: opin, now, accept: { ...acc, maxTimeoutSeconds: 608401, extra: { name: "GatewayWalletBatched" } } }).reason === "timeout_too_long"
    && verifyOffer(offer, { keys: opin, now, accept: { ...acc, maxTimeoutSeconds: "soon" } }).reason === "binding_unreadable", "an offer that signs no window holds an accept to a day (a gateway accept to a week and an hour)");
  const twinA = { ...acc, maxTimeoutSeconds: 60 }, twinB = { ...acc, maxTimeoutSeconds: 600 };
  const twinOffer = mintOffer(CUR, "cur", orec({ accepts: [acceptDigest(acc), acceptDigest(acc)], maxTimeoutSeconds: [60, 600] }));
  ok(verifyOffer(twinOffer, { keys: opin, now, paymentRequired: { ...pr, accepts: [twinA, twinB] } }).valid
    && verifyOffer(twinOffer, { keys: opin, now, accept: twinA }).valid
    && verifyOffer(twinOffer, { keys: opin, now, paymentRequired: { ...pr, accepts: [twinB, twinA] } }).reason === "timeout_too_long"
    && verifyOffer(twinOffer, { keys: opin, now, accept: twinB }).reason === "timeout_too_long"
    && verifyOffer(twinOffer, { keys: opin, now, paymentRequired: { ...pr, accepts: [twinB] } }).reason === "timeout_too_long", "accepts sharing a digest are held to their own position's window, else the shortest");
  ok(verifyOffer(mintOffer(CUR, "cur", orec({ maxTimeoutSeconds: [300, 300] })), { keys: opin, now }).reason === "unexpected_record", "a signed window list that does not line up with the accepts is refused");
  ok(verifyOffer(offer, { keys: opin, now, resource: "https://seller.example/api/x" }).reason === "resource_mismatch" && verifyOffer(offer, { keys: opin, now, method: "GET" }).reason === "method_mismatch", "another resource or method is refused");
  ok(verifyOffer(mintOffer(OTHER, "zzz", orec()), { keys: opin, now }).reason === "unknown_kid", "an offer under an unpinned key id is unknown_kid");
  ok(verifyOffer(mintOffer(OTHER, "cur", orec()), { keys: opin, now }).reason === "bad_signature", "another key signing under a pinned offer kid is bad_signature");
  ok(verifyOffer(offer, { keys: opin, now: (iat + 300 + 31) * 1000 }).reason === "expired" && verifyOffer(offer, { keys: opin, now: (iat + 300 + 29) * 1000 }).valid, "an offer past exp, beyond the skew, is expired");
  ok(verifyOffer(offer, { keys: opin, now: (iat - 31) * 1000 }).reason === "not_yet_valid", "an offer dated in the future is refused");
  ok(verifyOffer(mintOffer(OLD, "old", orec()), { keys: opin, now }).reason === "key_not_valid_at_issue", "an offer under a retired key dated after its window is refused");
  ok(verifyOffer(mintOffer(CUR, "cur", orec(), "agent402-receipt+jws"), { keys: opin, now }).reason === "unexpected_header", "a receipt header is not an offer");
  ok(verifyOffer(good, { keys: opin, now }).valid === false && verifyOffer(offer, { keys: [], now }).reason === "unknown_kid", "a receipt is not an offer, and no pinned key verifies nothing");
  const olines = [];
  const { writeFileSync: wf, mkdtempSync, rmSync } = await import("node:fs");
  const dir = mkdtempSync((await import("node:os")).tmpdir() + "/rv-offer-");
  wf(`${dir}/k.json`, JSON.stringify(opin));
  const realNow = Date.now;
  Date.now = () => now;
  const ocode = await cli(["check-offer", offer, "--keys", `${dir}/k.json`, "--method", "POST"], { stdout: { write: (t) => olines.push(t) }, stderr: { write: () => {} } });
  Date.now = realNow;
  rmSync(dir, { recursive: true, force: true });
  ok(ocode === 0 && JSON.parse(olines.join("")).valid === true, "check-offer verifies an offer against a pinned offer key file");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
