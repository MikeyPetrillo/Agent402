#!/usr/bin/env node
// An outside PEM (a caller's sql-cert-verify publicKey, a registry listing's
// key) never reaches createPublicKey encrypted, and every PEM read from
// outside carries an explicit empty passphrase, so OpenSSL never asks for one
// (an encrypted-header PEM could block the event loop on that prompt). The
// spy below replaces node:crypto's createPublicKey for every module imported
// after it and records what each call was handed; a module that sends an
// outside PEM straight to createPublicKey fails here.
// Controls: an ordinary public key still verifies the published example, an
// unencrypted PKCS8 PEM is still read as before, and a registry listing with
// a plain key still yields its key.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createRequire, syncBuiltinESMExports } from "node:module";

const require = createRequire(import.meta.url);
const nodeCrypto = require("node:crypto");
const realCreatePublicKey = nodeCrypto.createPublicKey;
const calls = [];
nodeCrypto.createPublicKey = function spyCreatePublicKey(arg) {
  const text = typeof arg === "string" ? arg : Buffer.isBuffer(arg) ? arg.toString("utf8")
    : arg && typeof arg === "object" && !(arg instanceof nodeCrypto.KeyObject) && (typeof arg.key === "string" || Buffer.isBuffer(arg.key)) ? String(arg.key) : null;
  calls.push({ text, passphrase: arg && typeof arg === "object" && "passphrase" in arg ? arg.passphrase : undefined, format: arg?.format });
  return realCreatePublicKey.apply(this, arguments);
};
syncBuiltinESMExports();

const { generateKeyPairSync } = nodeCrypto;
const { SQL_GUARD_TOOLS } = await import("../src/tools/sql-guard-kit.js");
const { SAMPLE_SQL, SAMPLE_CERTIFICATE, SAMPLE_PUBLIC_KEY } = await import("../src/tools/sql-guard.js");
const { tapKeyFromListing, ed25519Thumbprint } = await import("../src/web-bot-auth.js");
const { pemEncryptionReason, publicKeyFromOutsidePem } = await import("../src/caller-pem-key.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const isEncryptedText = (t) => typeof t === "string" && (/-----BEGIN [^-]*ENCRYPTED/i.test(t) || /^\s*(Proc-Type|DEK-Info)\s*:/im.test(t));
const reachedEncrypted = () => calls.filter((c) => isEncryptedText(c.text));

// The encrypted shapes a caller can send.
const ed = generateKeyPairSync("ed25519");
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ENC_PKCS8 = ed.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "x" });
const ENC_TRADITIONAL = rsa.privateKey.export({ type: "pkcs1", format: "pem", cipher: "aes-128-cbc", passphrase: "x" });
const PLAIN_PUB = ed.publicKey.export({ type: "spki", format: "pem" });
const b64 = PLAIN_PUB.split("\n").filter((l) => l && !l.startsWith("-----")).join("\n");
const HEADERED_PUB = `-----BEGIN PUBLIC KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00112233445566778899AABBCCDDEEFF\n\n${b64}\n-----END PUBLIC KEY-----\n`;
ok(/Proc-Type: 4,ENCRYPTED/.test(ENC_TRADITIONAL) && /DEK-Info/.test(ENC_TRADITIONAL) && /ENCRYPTED PRIVATE KEY/.test(ENC_PKCS8), "the fixtures carry each encryption marker");

const verify = SQL_GUARD_TOOLS.find((t) => t.slug === "sql-cert-verify");
ok(Boolean(verify), "sql-cert-verify is in the kit");

// ---- 1. sql-cert-verify: an encrypted PEM is a 400 naming the field, before any key read ----
for (const [label, pem] of [["ENCRYPTED PRIVATE KEY", ENC_PKCS8], ["Proc-Type/DEK-Info", ENC_TRADITIONAL], ["a PUBLIC KEY block with headers", HEADERED_PUB], ["escaped newlines", ENC_TRADITIONAL.replace(/\n/g, "\\n")]]) {
  const before = calls.length;
  let err = null;
  try { verify.handler({ sql: SAMPLE_SQL, certificate: SAMPLE_CERTIFICATE, publicKey: pem }); } catch (e) { err = e; }
  ok(err?.statusCode === 400 && /"publicKey"/.test(err.message) && /encrypted/i.test(err.message), `sql-cert-verify refuses ${label} with a 400 naming publicKey (${err?.statusCode} ${err?.message})`);
  ok(calls.length === before, `sql-cert-verify: ${label} never reaches createPublicKey (${calls.length - before} calls)`);
}

// ---- 2. a registry listing's encrypted key is skipped before any key read ----
{
  const listing = (pem) => JSON.stringify({ isActive: true, id: "agent-1", keys: [{ jkt: "kid-1", keyName: "kid-1", status: "active", algorithm: "ed25519", publicKey: Buffer.from(pem).toString("base64") }] });
  const before = calls.length;
  ok(tapKeyFromListing(listing(HEADERED_PUB), "kid-1") === null, "a listing whose key carries encryption headers yields no key");
  ok(calls.length === before, `a listing's encrypted key never reaches createPublicKey (${calls.length - before} calls)`);
}

// ---- 3. every outside PEM is read with an empty passphrase ----
{
  const start = calls.length;
  const r = verify.handler({ sql: SAMPLE_SQL, certificate: SAMPLE_CERTIFICATE, publicKey: SAMPLE_PUBLIC_KEY });
  ok(r.valid === true, `control: the published example still verifies with an ordinary public key (${r.reason})`);
  const pemCalls = calls.slice(start).filter((c) => typeof c.text === "string" && c.text.includes("-----BEGIN"));
  ok(pemCalls.length >= 1 && pemCalls.every((c) => c.passphrase === "" && c.format === "pem"), `the caller's PEM is read with passphrase "" (${JSON.stringify(pemCalls.map((c) => c.passphrase))})`);
}
{
  const start = calls.length;
  // Control: an unencrypted PKCS8 PEM was usable before and still is.
  const priv = ed.privateKey.export({ type: "pkcs8", format: "pem" });
  let err = null, r = null;
  try { r = verify.handler({ sql: SAMPLE_SQL, certificate: SAMPLE_CERTIFICATE, publicKey: priv }); } catch (e) { err = e; }
  ok(!err && r && r.valid === false && /signature/.test(r.reason), `control: an unencrypted key PEM is read as before (another issuer: ${err?.message || r?.reason})`);
  ok(calls.slice(start).every((c) => c.text === null || c.passphrase === ""), "control: that read also carries passphrase \"\"");
}
{
  // Control: a plain registry key still yields its key.
  const x = ed.publicKey.export({ format: "jwk" }).x;
  const kid = ed25519Thumbprint(x);
  const listing = JSON.stringify({ isActive: true, id: "agent-1", keys: [{ jkt: kid, status: "active", algorithm: "ed25519", publicKey: Buffer.from(PLAIN_PUB).toString("base64") }] });
  const start = calls.length;
  const got = tapKeyFromListing(listing, kid);
  ok(Boolean(got?.key), "control: a listing with a plain key still yields it");
  ok(calls.slice(start).filter((c) => c.text?.includes("-----BEGIN")).every((c) => c.passphrase === ""), "the listing's PEM is read with passphrase \"\"");
}
{
  // Control: a malformed, unencrypted PEM keeps its old 400 wording.
  let err = null;
  try { verify.handler({ sql: SAMPLE_SQL, certificate: SAMPLE_CERTIFICATE, publicKey: "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----" }); } catch (e) { err = e; }
  ok(err?.statusCode === 400 && err.message === '"publicKey" is not a usable PEM public key', `control: an unusable plain PEM answers as before (${err?.message})`);
}

// ---- 4. the screen itself ----
ok(pemEncryptionReason(PLAIN_PUB) === null, "a plain SPKI PEM passes the screen");
ok(pemEncryptionReason(rsa.publicKey.export({ type: "pkcs1", format: "pem" })) === null, "a plain RSA PUBLIC KEY PEM passes the screen");
ok(pemEncryptionReason(ENC_PKCS8) && pemEncryptionReason(ENC_TRADITIONAL) && pemEncryptionReason(HEADERED_PUB), "each encrypted shape is named");
ok(pemEncryptionReason(`-----BEGIN PUBLIC KEY-----\nComment: x\n${b64}\n-----END PUBLIC KEY-----`) !== null, "any header line inside an armor block is refused");
{
  // A wrong passphrase is the worst an encrypted key reaching the read could
  // do: the empty passphrase makes it a decrypt error, never a prompt.
  let code = null;
  try { realCreatePublicKey({ key: ENC_PKCS8, format: "pem", passphrase: "" }); } catch (e) { code = e.code; }
  ok(code === "ERR_OSSL_BAD_DECRYPT", `an empty passphrase turns an encrypted key into a decrypt error (${code})`);
  let thrown = null;
  try { publicKeyFromOutsidePem(ENC_PKCS8, { field: "k" }); } catch (e) { thrown = e; }
  ok(thrown?.code === "pem_encrypted" && thrown.field === "k", "the helper marks the refusal with its code and field");
}
ok(reachedEncrypted().length === 0, `no encrypted PEM reached createPublicKey in this run (${reachedEncrypted().length})`);

console.log(`\ntest-caller-pem-key: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
