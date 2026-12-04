#!/usr/bin/env node
// The second, post-quantum signature on kept receipts
// (src/receipt-post-quantum.js).
//
//   1. Offline: the settings and their refusals (never the value), sign and
//      verify, tamper, rotation; the receipt itself unchanged; a store file an
//      earlier build wrote.
//   2. A paid server with the key: every wire's response head is what it was
//      (no second signature in any header), the verify route answers the kept
//      signature, and a forged or unkept receipt is given none.
//   3. The same server without the key: no field anywhere.
import "./lib/offline-stores.js";
import "./lib/file-mode.js";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
const dir = mkdtempSync(join(tmpdir(), "a402-receipt-pq-"));
process.env.RECEIPT_STORE_DB = join(dir, "unit.db");
{ // The streamed and issued tables as an earlier build made them.
  const db = new Database(process.env.RECEIPT_STORE_DB);
  db.exec(`CREATE TABLE issued_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_id TEXT NOT NULL UNIQUE, ts INTEGER NOT NULL, payer TEXT, rail TEXT NOT NULL, settlement TEXT, slug TEXT, replay INTEGER NOT NULL DEFAULT 0, jws TEXT NOT NULL);
    CREATE TABLE streamed_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, fetch_key TEXT NOT NULL UNIQUE, ts INTEGER NOT NULL, jws TEXT NOT NULL);`);
  db.close();
}
const { bootPaidWires } = await import("./lib/paid-wires-rig.js");
const R = await import("../src/receipt-signing.js");
const P = await import("../src/receipt-post-quantum.js");
const store = await import("../src/receipt-store.js");
const { verifyReceipt: clientVerify } = await import("../client/receipt.js");

let pass = 0, rig = null;
const ok = async (c, m) => {
  if (c) { pass++; console.log(`ok - ${m}`); return; }
  console.error(`FAIL - ${m}`);
  for (const l of (rig?.log() || "").split("\n").filter(Boolean).slice(-15)) console.error("  server:", l.slice(0, 300));
  await rig?.stop().catch(() => {});
  process.exit(1);
};
const pemB64 = (k) => Buffer.from(k.export({ format: "pem", type: "pkcs8" })).toString("base64");
const ed = generateKeyPairSync("ed25519").privateKey;
const ED_ENV = { RECEIPT_SIGNING_KEY: pemB64(ed), RECEIPT_SIGNING_KEY_ID: "r1-test" };
const K1 = generateKeyPairSync("ml-dsa-65"), K2 = generateKeyPairSync("ml-dsa-65");
const pubOf = (k) => k.publicKey.export({ format: "jwk" }).pub;
const PQ_ENV = { RECEIPT_PQ_SIGNING_KEY: pemB64(K1.privateKey), RECEIPT_PQ_SIGNING_KEY_ID: "pq1-test" };
const { signer } = R.resetReceiptKeys(ED_ENV);
const T0 = Date.parse("2026-12-06T00:00:00Z");
const rec = (over = {}) => R.buildReceiptRecord({ method: "POST", path: "/api/hash", slug: "hash", requestSha256: "a".repeat(64), responseSha256: "b".repeat(64), priceUsd: 0.001, rail: "x402", network: "eip155:8453", payer: "0x" + "a".repeat(40), settlement: "0x" + "1".repeat(64), now: T0, ...over });

// ---- 1. offline ----
{
  const off = P.loadPostQuantumKeys({});
  await ok(off.signer === null && off.keys.length === 0 && off.error === null && P.signPostQuantum(R.signReceipt(rec(), signer), off.signer) === null, "no key: off, no error, nothing signed");
  for (const [env, re, what] of [
    [{ RECEIPT_PQ_SIGNING_KEY: PQ_ENV.RECEIPT_PQ_SIGNING_KEY }, /KEY_ID is missing/, "no key id"],
    [{ ...PQ_ENV, RECEIPT_PQ_SIGNING_KEY: pemB64(ed) }, /ed25519 key, not ML-DSA-65/, "the receipt key's own kind"],
    [{ ...PQ_ENV, RECEIPT_PQ_SIGNING_KEY: pemB64(generateKeyPairSync("ml-dsa-44").privateKey) }, /ml-dsa-44 key, not/, "another parameter set"],
    [{ ...PQ_ENV, RECEIPT_PQ_SIGNING_KEY: "not base64!" }, /one line of base64/, "a value that is not base64"],
    [{ ...PQ_ENV, RECEIPT_PQ_SIGNING_KEY_VALID_FROM: "soon" }, /VALID_FROM is not a date/, "a valid-from that is not a date"],
    [{ ...PQ_ENV, RECEIPT_PQ_RETIRED_KEYS: "{" }, /RETIRED_KEYS is not JSON/, "a retired list that does not read"],
    [{ ...PQ_ENV, RECEIPT_PQ_RETIRED_KEYS: JSON.stringify([{ kid: "pq1-test", pub: pubOf(K2) }]) }, /also listed/, "the current kid also retired"],
  ]) {
    const r = P.loadPostQuantumKeys(env);
    await ok(r.signer === null && re.test(r.error || "") && !r.error.includes(PQ_ENV.RECEIPT_PQ_SIGNING_KEY.slice(30, 60)), `refused, value never quoted: ${what} (${r.error})`);
  }
  const before = JSON.stringify(R.receiptKeyDocument("https://x"));
  const { keys, signer: pq } = P.resetPostQuantumKeys(PQ_ENV);
  const { postQuantum, ...rest } = R.receiptKeyDocument("https://x");
  await ok(JSON.stringify(rest) === before && postQuantum.keys.length === 1 && postQuantum.keys[0].pub === pubOf(K1) && !/priv/.test(JSON.stringify(postQuantum)), "the key document gains one block of its own; every other byte, the `keys` list included, is unchanged");

  const r = rec();
  const jws = R.signReceipt(r, signer);
  const sig = P.signPostQuantum(jws, pq);
  console.log(`  signature: ${Buffer.from(sig.split("..")[1], "base64url").length} bytes, ${sig.length} characters as a detached JWS; the receipt header value is ${jws.length}`);
  await ok(P.verifyPostQuantum(jws, sig).valid === true && sig.length > R.RECEIPT_MAX_BYTES && sig.length < P.RECEIPT_PQ_MAX_CHARS, "it verifies over the receipt, and is larger than a receipt header may be");
  await ok(P.verifyPostQuantum(R.signReceipt(rec({ priceUsd: 9 }), signer), sig).reason === "bad_signature", "another receipt's payload fails it");
  const [h, b] = sig.split("..");
  await ok(P.verifyPostQuantum(jws, `${h}..${(b[0] === "A" ? "B" : "A")}${b.slice(1)}`).reason === "bad_signature" && P.verifyPostQuantum(jws, `${h}..${b.slice(0, 80)}`).reason === "bad_signature", "a changed or cut signature fails");
  for (const junk of [null, 5, "", "..", "a.b.c", "x".repeat(9000), {}]) await ok(P.verifyPostQuantum(jws, junk).valid === false && P.verifyPostQuantum(junk, sig).valid === false, `junk is refused (${JSON.stringify(junk)?.slice(0, 12)})`);
  const rot = P.loadPostQuantumKeys({ RECEIPT_PQ_SIGNING_KEY: pemB64(K2.privateKey), RECEIPT_PQ_SIGNING_KEY_ID: "pq2", RECEIPT_PQ_RETIRED_KEYS: JSON.stringify([{ kid: "pq1-test", pub: pubOf(K1), validUntil: "2027-01-01T00:00:00Z" }]) });
  await ok(rot.keys.length === 2 && P.verifyPostQuantum(jws, sig, { keys: rot.keys }).valid, "after a rotation the retired key still verifies what it signed");
  const late = R.signReceipt(rec({ now: Date.parse("2027-02-01T00:00:00Z") }), signer);
  await ok(P.verifyPostQuantum(late, P.signPostQuantum(late, pq), { keys: rot.keys }).reason === "key_not_valid_at_issue", "and nothing issued after its window");
  await ok(P.loadPostQuantumKeys({ RECEIPT_PQ_RETIRED_KEYS: JSON.stringify([{ kid: "pq1-test", pub: pubOf(K1) }]), RECEIPT_PQ_SIGNING_KEY: "bad!" }).keys.length === 1, "an unusable new key leaves the retired ones published");

  // The store: an earlier build's file, the same receipt only, off again.
  await ok(store.storeIssuedReceipt(jws, r) === true && P.verifyPostQuantum(jws, await store.secondSignatureOf(jws)).valid, "a store file an earlier build wrote takes the column; the kept receipt has its second signature");
  await ok((await store.secondSignatureOf(R.signReceipt({ ...r, priceUsd: "9" }, signer))) === null, "another receipt that names the same id is given none");
  store.storeStreamedReceipt("k".repeat(22), jws, r);
  const row = await store.streamedReceiptRow("k".repeat(22));
  await ok(row.jws === jws && P.verifyPostQuantum(jws, row.secondSignature).valid && (await store.streamedReceipt("k".repeat(22))) === jws, "a streamed receipt is kept with one too");
  P.resetPostQuantumKeys({});
  const r2 = rec({ settlement: "0x" + "2".repeat(64) }), j2 = R.signReceipt(r2, signer);
  store.storeIssuedReceipt(j2, r2);
  await ok((await store.secondSignatureOf(j2)) === null && (await P.postQuantumVerdict({ receipt: j2, receiptValid: true, kept: () => { throw new Error("read"); } })) === undefined, "with no key nothing is signed, read or answered");
  P.resetPostQuantumKeys(PQ_ENV);
  await ok((await P.postQuantumVerdict({ receipt: j2, receiptValid: true, kept: async () => { throw new Error("down"); } })).reason === "store_unavailable", "a store that does not answer is said so; the receipt's own verdict stands");
}

// ---- 2 and 3. the server ----
const HASH = { method: "POST", path: "/api/hash", body: { text: "second signature" } };
const headBytes = (res) => [...res.headers].reduce((n, [k, v]) => n + k.length + v.length + 4, 0);
const verifyApi = async (body) => (await fetch(`${rig.url}${R.RECEIPT_VERIFY_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
const sizes = {};
for (const on of [false, true]) {
  rig = await bootPaidWires({ label: `receipt-pq-${on ? "on" : "off"}`, env: { ...ED_ENV, RECEIPT_STORE_DB: join(dir, `srv-${on}.db`), RECEIPT_PQ_SIGNING_KEY: "", RECEIPT_PQ_SIGNING_KEY_ID: "", RECEIPT_PQ_RETIRED_KEYS: "", ...(on ? PQ_ENV : {}) } });
  try {
    for (const wire of ["evm", "mpp-evm", "tempo", "svm"]) {
      const w = await rig.wallet(wire);
      rig.fund(w, 10n ** 12n);
      const res = await rig.pay(w, HASH);
      const receipt = res.headers.get(R.RECEIPT_HEADER);
      await ok(res.status === 200 && !!receipt && ![...res.headers].some(([, v]) => v.length > R.RECEIPT_MAX_BYTES * 2), `${on ? "on" : "off"}, ${wire}: the 200 carries its receipt and no header holds a second signature`);
      (sizes[wire] ||= {})[on] = headBytes(res);
      await new Promise((r) => setTimeout(r, 150)); // the row is written on the response's finish
      const v = await verifyApi({ receipt, body: res.text });
      const cl = await clientVerify(receipt, { baseUrl: rig.url, body: res.text });
      await ok(v.valid === true && v.checks.response === true && cl.valid === true, `${on ? "on" : "off"}, ${wire}: the Ed25519 verdict and the published client agree as before`);
      if (!on) await ok(!("postQuantum" in v), `off, ${wire}: the verdict has no postQuantum field`);
      else if (wire === "svm") await ok(v.postQuantum === null, "on, svm: a receipt the store does not keep has none, said as null");
      else {
        await ok(v.postQuantum?.valid === true && v.postQuantum.kid === "pq1-test" && P.verifyPostQuantum(receipt, v.postQuantum.signature).valid, `on, ${wire}: the verify route answers the kept second signature, and it verifies`);
        const own = await verifyApi({ receipt, postQuantumSignature: v.postQuantum.signature });
        await ok(own.valid === true && own.postQuantum.valid === true && !own.postQuantum.signature, "a copy the caller kept is checked");
        // A forged receipt (the Ed25519 key broken) is never signed on request.
        const record = { ...v.record, priceUsd: "999" };
        const forged = await verifyApi({ receipt: R.signReceipt(record, signer), postQuantumSignature: undefined });
        const withSig = await verifyApi({ receipt: R.signReceipt(record, signer), postQuantumSignature: v.postQuantum.signature });
        await ok(forged.valid === true && forged.postQuantum === null && withSig.postQuantum.valid === false, "a receipt forged with the Ed25519 key is given no second signature, and another receipt's fails on it");
      }
    }
    const doc = await (await fetch(`${rig.url}${R.RECEIPT_KEYS_PATH}`)).json();
    await ok(doc.keys.length === 1 && doc.keys[0].crv === "Ed25519" && !!doc.postQuantum === on, `${on ? "on" : "off"}: the published \`keys\` list holds only the Ed25519 key`);
  } finally { await rig.stop(); rig = null; }
}
// Receipt ids and signatures vary in length by a few characters, never by a signature.
for (const [wire, s] of Object.entries(sizes)) await ok(Math.abs(s.true - s.false) < 64, `${wire}: the response head is the same size with the key on (${s.false} and ${s.true} bytes)`);
console.log(`\ntest-receipt-post-quantum: ${pass} passed`);
process.exit(0);
