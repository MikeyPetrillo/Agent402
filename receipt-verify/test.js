// Standalone checks of agent402-receipt-verify (no network, no repo imports):
// a receipt signed with a test key verifies against a pin of its document, a
// tampered payload or signature does not, a retired key keeps verifying
// inside its window, an unknown key id is refused, the answer and request
// digests are checked, and a refresh that changes a pinned key is refused.
import { generateKeyPairSync, sign } from "node:crypto";
import { pinKeys, refreshPin, verifyReceipt, requestDigest, responseDigest, cli, fetchAndPin } from "./index.js";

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
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
