#!/usr/bin/env node
// Make the post-quantum receipt key (src/receipt-post-quantum.js): an ML-DSA-65
// key pair, written to files and never printed.
//
//   node scripts/receipt-pq-keygen.js <out-path> [--kid <key id>]
//
// Writes, each refused when it already exists (a missing folder is made, 0700):
//   <out-path>           the private key, a PKCS8 PEM (mode 0600)
//   <out-path>.b64       the value RECEIPT_PQ_SIGNING_KEY takes: the whole PEM
//                        base64-encoded as one line (mode 0600)
//   <out-path>.pub.json  { kid, alg, pub }: the public key (base64url of the
//                        raw 1952 bytes), the entry RECEIPT_PQ_RETIRED_KEYS
//                        takes once this key is retired (mode 0644)
// The key id defaults to pq1-<year>-<month>. Before it reports, the value in
// <out-path>.b64 is read back through the server's own loader and signs and
// verifies a receipt, so a file that would be refused at boot is never left
// behind. It prints the key id, the public key's SHA-256 and the paths: never
// the private key or the value.
import { generateKeyPairSync, createHash } from "node:crypto";
import { writeFileSync, chmodSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { loadPostQuantumKeys, signPostQuantum, verifyPostQuantum } from "../src/receipt-post-quantum.js";

const KID_RE = /^[A-Za-z0-9._-]{1,32}$/;
const fail = (msg) => { console.error(`receipt-pq-keygen: ${msg}`); process.exit(2); };

const args = process.argv.slice(2);
let out = null, kid = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--kid") { kid = args[++i] ?? ""; continue; }
  if (args[i].startsWith("--")) {
    // Named only when it is letters and hyphens: a key typed there is not printed.
    const name = args[i].split("=", 1)[0];
    fail(`unknown option ${name.length <= 40 && /^--[A-Za-z][A-Za-z-]*$/.test(name) ? name : "(not shown)"}`);
  }
  if (out) fail("one output path only");
  out = args[i];
}
if (!out) fail("usage: node scripts/receipt-pq-keygen.js <out-path> [--kid <key id>]");
const now = new Date();
kid ??= `pq1-${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
if (!KID_RE.test(kid)) fail("the key id must be 1-32 of A-Z a-z 0-9 . _ -");

const pemPath = resolve(out), b64Path = `${pemPath}.b64`, pubPath = `${pemPath}.pub.json`;
for (const p of [pemPath, b64Path, pubPath]) if (existsSync(p)) fail(`${p} exists; a key file is never overwritten`);

const { privateKey, publicKey } = generateKeyPairSync("ml-dsa-65");
const pem = privateKey.export({ format: "pem", type: "pkcs8" });
const value = Buffer.from(pem).toString("base64");
const { pub } = publicKey.export({ format: "jwk" });

// The value as the server reads it, before any file is written.
const loaded = loadPostQuantumKeys({ RECEIPT_PQ_SIGNING_KEY: value, RECEIPT_PQ_SIGNING_KEY_ID: kid });
if (!loaded.signer || loaded.keys[0]?.pub !== pub) fail(`the server's loader refused the new key (${loaded.error || "no signer"})`);
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const sample = `${b64u({ alg: "EdDSA", kid: "sample" })}.${b64u({ iat: now.toISOString(), id: "sample" })}.${Buffer.alloc(64).toString("base64url")}`;
const sig = signPostQuantum(sample, loaded.signer);
if (!sig || !verifyPostQuantum(sample, sig, { keys: loaded.keys }).valid) fail("the new key did not sign and verify a sample receipt");

const written = [];
const write = (path, body, mode) => {
  writeFileSync(path, body, { mode, flag: "wx" });
  chmodSync(path, mode);
  written.push(path);
};
try {
  mkdirSync(dirname(pemPath), { recursive: true, mode: 0o700 });
  write(pemPath, pem, 0o600);
  write(b64Path, `${value}\n`, 0o600);
  write(pubPath, `${JSON.stringify({ kid, alg: "ML-DSA-65", pub }, null, 2)}\n`, 0o644);
} catch (e) {
  for (const p of written) rmSync(p, { force: true });
  fail(`could not write the key files (${e.code || "error"})`);
}

console.log(`ML-DSA-65 receipt key ${kid}`);
console.log(`  public key sha256 ${createHash("sha256").update(Buffer.from(pub, "base64url")).digest("hex")}`);
console.log(`  private key (PKCS8 PEM, 0600): ${pemPath}`);
console.log(`  RECEIPT_PQ_SIGNING_KEY value (0600): ${b64Path}`);
console.log(`  public key entry: ${pubPath}`);
console.log(`Set RECEIPT_PQ_SIGNING_KEY to the one line in ${b64Path} and RECEIPT_PQ_SIGNING_KEY_ID=${kid}.`);
