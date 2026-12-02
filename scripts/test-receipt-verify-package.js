// The offline receipt verifier package (receipt-verify/) and the server's own
// verifier give the same verdict, and a receipt signed under a retired key
// keeps verifying on both after a rotation.
//
//   1. Receipts minted by src/receipt-signing.js (a current key and a retired
//      one, as RECEIPT_RETIRED_KEYS publishes it) are checked by the package
//      against a pin of the published key document and by the server's
//      verifyReceipt: same valid and reason for a corpus (valid, tampered
//      payload, tampered signature, unknown key id, the retired key inside
//      and after its window, another answer, another request).
//   2. A route-and-execute purchase receipt (createPurchaseReceipt) verifies
//      on the package against the relayed result.
//   3. The package's CLI checks a pinned file offline: exit 0 valid, 1 invalid.
//   4. A FREE_MODE boot on port 0 with the current key and the retired one:
//      POST /api/receipts/verify answers valid for the retired key's receipt
//      and invalid (bad_signature) for a tampered one, and the published key
//      document lists both keys.
import "./lib/offline-stores.js";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { bootServer } from "./lib/boot-server.js";
import * as RS from "../src/receipt-signing.js";
import * as PKG from "../receipt-verify/index.js";
import { fileURLToPath } from "node:url";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const pemB64 = (k) => Buffer.from(k.export({ format: "pem", type: "pkcs8" })).toString("base64");
const xOf = (k) => k.publicKey.export({ format: "jwk" }).x;

const OLD = generateKeyPairSync("ed25519"), CUR = generateKeyPairSync("ed25519"), OTHER = generateKeyPairSync("ed25519");
const ROTATED_AT = "2026-11-01T00:00:00.000Z";
const oldSigner = RS.loadReceiptKeys({ RECEIPT_SIGNING_KEY: pemB64(OLD.privateKey), RECEIPT_SIGNING_KEY_ID: "r0-test" }).signer;
const ENV = { RECEIPT_SIGNING_KEY: pemB64(CUR.privateKey), RECEIPT_SIGNING_KEY_ID: "r1-test", RECEIPT_SIGNING_KEY_VALID_FROM: ROTATED_AT, RECEIPT_RETIRED_KEYS: JSON.stringify([{ kid: "r0-test", x: xOf(OLD), validUntil: ROTATED_AT }]) };
const loaded = RS.loadReceiptKeys(ENV);
ok(loaded.signer?.kid === "r1-test" && loaded.keys.length === 2 && loaded.error === null, "the current key signs and the retired one stays published");
const otherSigner = { kid: "r9-test", privateKey: OTHER.privateKey };

const body = JSON.stringify({ hash: "abc" });
const call = { method: "POST", path: "/api/hash", body: { text: "hi" } };
const rec = (iat) => RS.buildReceiptRecord({ iss: "http://127.0.0.1", method: call.method, path: call.path, slug: "hash", requestSha256: RS.requestDigest(call.method, call.path, call.body), responseSha256: RS.responseDigest(Buffer.from(body)), priceUsd: "0.001", rail: "x402", network: "eip155:8453", payer: "0x00000000000000000000000000000000000000aa", settlement: "0x" + "ab".repeat(32), now: Date.parse(iat) });
const current = RS.signReceipt(rec("2026-11-20T00:00:00.000Z"), loaded.signer);
const retiredIn = RS.signReceipt(rec("2026-10-20T00:00:00.000Z"), oldSigner);
const retiredAfter = RS.signReceipt(rec("2026-11-20T00:00:00.000Z"), oldSigner);
const [h, p, s] = current.split(".");
const tamperedPayload = `${h}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, "base64url")), priceUsd: "9" })).toString("base64url")}.${s}`;
const tamperedSig = `${h}.${p}.${s.slice(0, -6)}AAAAAA`;
const unknown = RS.signReceipt(rec("2026-11-20T00:00:00.000Z"), otherSigner);

// 1. Same verdicts.
const pin = PKG.pinKeys({ keys: loaded.keys.map((k) => ({ ...k, kty: "OKP", crv: "Ed25519" })) }, { source: "test" });
ok(pin.keys.length === 2, "the package pins both published keys");
const corpus = [
  ["current key", current, {}, true, null],
  ["tampered payload", tamperedPayload, {}, false, "bad_signature"],
  ["tampered signature", tamperedSig, {}, false, null],
  ["unknown key id", unknown, {}, false, "unknown_kid"],
  ["retired key inside its window", retiredIn, {}, true, null],
  ["retired key after its window", retiredAfter, {}, false, "key_not_valid_at_issue"],
  ["with its answer and request", current, { body, request: call }, true, null],
  ["another answer", current, { body: body + " " }, false, "response_mismatch"],
  ["another request", current, { request: { ...call, body: { text: "bye" } } }, false, "request_mismatch"],
];
for (const [label, jws, o, valid, reason] of corpus) {
  const a = PKG.verifyReceipt(jws, { keys: pin, ...o });
  const b = RS.verifyReceipt(jws, { keys: loaded.keys, ...(o.body != null ? { responseBody: o.body } : {}), ...(o.request ? { request: o.request } : {}) });
  ok(a.valid === valid && b.valid === valid && a.reason === b.reason && (reason === null || a.reason === reason), `${label}: package ${a.valid}/${a.reason}, server ${b.valid}/${b.reason}`);
}

// 2. A purchase receipt.
{
  const result = { proof: "0xabc", untrustedContent: true };
  const jws = RS.createPurchaseReceipt({ iss: "http://127.0.0.1", method: "POST", url: "https://seller.example/api/zk", slug: "zk", requestBody: { circuit: "c" }, result, priceUsd: 0.12, network: "eip155:8453", settlement: "0xTX" }, loaded.signer);
  const v = PKG.verifyReceipt(jws, { keys: pin, body: JSON.stringify(result), request: { method: "POST", path: "https://seller.example/api/zk", body: { circuit: "c" } } });
  ok(v.valid && v.record.rail === RS.PURCHASE_RAIL && v.record.settlement === "0xTX" && v.record.payer === null, `a route-and-execute purchase receipt verifies on the package (${v.reason})`);
  // The guard itself: a purchase with no settlement transaction is never
  // signed (a receipt that names no transaction proves no purchase), and
  // neither is anything while signing is off.
  const fields = { iss: "http://127.0.0.1", method: "POST", url: "https://seller.example/api/zk", slug: "zk", requestBody: { circuit: "c" }, result, priceUsd: 0.12, network: "eip155:8453" };
  const thrown = (f, signer = loaded.signer) => { try { return { jws: RS.createPurchaseReceipt(f, signer) }; } catch (e) { return { err: String(e?.message || e) }; } };
  for (const [label, settlement] of [["none", undefined], ["null", null], ["an empty string", ""], ["a number", 12345], ["an object", { tx: "0xTX" }], ["an array", ["0xTX"]], ["false", false]]) {
    const r = thrown({ ...fields, settlement });
    ok(!r.jws && /names its settlement transaction/.test(r.err || ""), `a purchase receipt is refused when its settlement is ${label} (${r.err || "signed"})`);
  }
  ok(/signing is off/.test(thrown({ ...fields, settlement: "0xTX" }, null).err || ""), "and with no signer nothing is signed, whatever the settlement");
  ok(typeof thrown({ ...fields, settlement: "0xTX" }).jws === "string", "control: the same fields with a transaction are signed");
}

// 3. The CLI, offline over a pinned file.
{
  const dir = mkdtempSync(join(tmpdir(), "a402-rv-"));
  const file = join(dir, "keys.json");
  PKG.savePin(file, pin);
  writeFileSync(join(dir, "answer.json"), body);
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("../receipt-verify/index.js", import.meta.url)), ...args], { encoding: "utf8" });
  const a = run("check", retiredIn, "--keys", file);
  const b = run("check", tamperedPayload, "--keys", file);
  const c = run("check", current, "--keys", file, "--body", join(dir, "answer.json"));
  ok(a.status === 0 && /"valid": true/.test(a.stdout), `CLI: a retired key's receipt is valid offline (exit ${a.status})`);
  ok(b.status === 1 && /bad_signature/.test(b.stdout), `CLI: a tampered receipt exits 1 naming the reason (exit ${b.status})`);
  ok(c.status === 0, `CLI: a receipt checked against its answer file (exit ${c.status})`);
}

// 4. The public endpoint after a rotation.
{
  let srv = null;
  try {
    srv = await bootServer({ stores: "receipt-verify-pkg", env: { FREE_MODE: "true", ...ENV, X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" } });
    const post = async (b) => { const r = await fetch(`${srv.url}${RS.RECEIPT_VERIFY_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }); return { status: r.status, j: await r.json().catch(() => null) }; };
    const keys = await (await fetch(`${srv.url}${RS.RECEIPT_KEYS_PATH}`)).json();
    ok(keys?.keys?.map((k) => `${k.kid}:${k.status}`).join() === "r1-test:current,r0-test:retired", `the key document publishes the current and the retired key (${keys?.keys?.map((k) => k.kid).join()})`);
    const old = await post({ receipt: retiredIn });
    ok(old.status === 200 && old.j?.valid === true && old.j.kid === "r0-test", `POST ${RS.RECEIPT_VERIFY_PATH}: the retired key id still verifies (${old.j?.reason})`);
    const bad = await post({ receipt: tamperedPayload });
    ok(bad.status === 200 && bad.j?.valid === false && bad.j.reason === "bad_signature", `and a tampered receipt is invalid with the reason (${bad.j?.reason})`);
    const pinFromServer = PKG.pinKeys(keys, { source: srv.url });
    ok(PKG.verifyReceipt(retiredIn, { keys: pinFromServer }).valid && !PKG.verifyReceipt(tamperedPayload, { keys: pinFromServer }).valid, "a pin of the served document verifies offline the same way");
  } catch (e) {
    ok(false, `server part (${String(e?.message || e).slice(0, 300)})`);
  } finally { await srv?.stop(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
