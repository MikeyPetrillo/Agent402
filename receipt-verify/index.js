#!/usr/bin/env node
// agent402-receipt-verify: check an Agent402 signed receipt offline.
//
// A receipt is a compact JWS (RFC 7515), alg EdDSA over Ed25519, whose
// protected header names a key id (kid) and whose payload is the receipt
// record: the route, the request digest, the answer digest, the price, the
// rail, the chain and the settlement. The server publishes its public keys at
// /.well-known/agent402-receipt-key.json, the current key and every retired
// one, so a receipt signed under an earlier key still verifies.
//
// Fetch that document once, pin it (pinKeys / the `pin` command), and check
// every later receipt against the pinned keys with no network at all. A
// refresh (refreshPin) adds new key ids and keeps every pinned one; a key id
// whose key bytes changed is refused, so a replaced key can never stand in
// for a pinned one. Zero dependencies: node:crypto only.
import { createHash, createPublicKey, verify as edVerify } from "node:crypto";
import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const RECEIPT_HEADER = "Agent402-Receipt";
export const RECEIPT_KEYS_PATH = "/.well-known/agent402-receipt-key.json";
export const DEFAULT_KEYS_URL = `https://agent402.tools${RECEIPT_KEYS_PATH}`;
export const RECEIPT_TYP = "agent402-receipt+jws";
export const RECEIPT_VERSION = 1;
export const PIN_FORMAT = "agent402-receipt-keys-pin/1";
const MAX_RECEIPT_CHARS = 4096;
const KID_RE = /^[A-Za-z0-9._-]{1,32}$/;

/** One sentence per verdict reason. */
export const REASONS = Object.freeze({
  not_a_receipt: "The value is not a receipt string of a usable length.",
  not_a_compact_jws: "The value is not a compact JWS: three base64url parts joined by dots.",
  unreadable: "The header or the payload does not decode as JSON.",
  unexpected_header: "The protected header is not an Agent402 receipt header (alg EdDSA, typ agent402-receipt+jws, a kid).",
  unexpected_record: "The payload is not an Agent402 receipt record of this version.",
  unknown_kid: "The receipt names a key id the pinned keys do not hold.",
  bad_signature: "The signature does not verify under the pinned key the receipt names.",
  key_not_valid_at_issue: "The key was not valid at the time the receipt says it was issued.",
  response_mismatch: "The answer given does not match the answer digest the receipt signs.",
  request_mismatch: "The request given does not match the request digest the receipt signs.",
});

const sha256hex = (buf) => createHash("sha256").update(buf).digest("hex");

/** The request digest a receipt names: sha256 hex of "<METHOD> <path>[?query]\n"
 *  then JSON.stringify(body) for an object body, the bytes for a string or
 *  byte body, "-" for none. */
export function requestDigest(method, pathWithQuery, body) {
  const h = createHash("sha256").update(`${String(method || "").toUpperCase()} ${String(pathWithQuery || "")}\n`);
  if (body instanceof Uint8Array) h.update(body);
  else if (body && typeof body === "object" && Object.keys(body).length) h.update(JSON.stringify(body));
  else if (typeof body === "string" && body) h.update(body);
  else h.update("-");
  return h.digest("hex");
}
/** sha256 hex of the answer bytes (a string is read as UTF-8). */
export function responseDigest(body) {
  return sha256hex(typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body ?? []));
}

function cleanKey(k) {
  if (!k || typeof k !== "object" || !KID_RE.test(String(k.kid || "")) || typeof k.x !== "string") return null;
  if (k.crv != null && k.crv !== "Ed25519") return null;
  if (Buffer.from(k.x, "base64url").length !== 32) return null;
  return { kid: k.kid, x: k.x, validFrom: k.validFrom ?? null, validUntil: k.validUntil ?? null, status: k.status ?? null };
}

/** Pin a published key document: { format, source, pinnedAt, keys }. Throws
 *  when the document holds no usable Ed25519 key. */
export function pinKeys(doc, { source = null, now = Date.now() } = {}) {
  const keys = (Array.isArray(doc?.keys) ? doc.keys : []).map(cleanKey).filter(Boolean);
  if (!keys.length) throw new Error("the key document holds no usable Ed25519 key");
  return { format: PIN_FORMAT, source, pinnedAt: new Date(now).toISOString(), keys };
}

/** Merge a freshly fetched document into a pin: new key ids are added, every
 *  pinned key id is kept, and a pinned key id whose key bytes changed throws. */
export function refreshPin(pinned, doc, { now = Date.now() } = {}) {
  const held = new Map((pinned?.keys || []).map((k) => [k.kid, k]));
  const fresh = pinKeys(doc, { source: pinned?.source ?? null, now }).keys;
  for (const k of fresh) {
    const prev = held.get(k.kid);
    if (prev && prev.x !== k.x) throw new Error(`key id ${k.kid} now names different key bytes than the pinned ones; refusing the refresh`);
    held.set(k.kid, prev ? { ...prev, validUntil: k.validUntil ?? prev.validUntil, status: k.status ?? prev.status } : k);
  }
  return { format: PIN_FORMAT, source: pinned?.source ?? null, pinnedAt: pinned?.pinnedAt ?? new Date(now).toISOString(), refreshedAt: new Date(now).toISOString(), keys: [...held.values()] };
}

/** Fetch the published key document once (network) and pin it. */
export async function fetchAndPin(url = DEFAULT_KEYS_URL, { fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  const r = await fetchImpl(url, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`the key document answered ${r.status}`);
  return pinKeys(await r.json(), { source: url, now });
}
export function savePin(path, pin) { writeFileSync(path, `${JSON.stringify(pin, null, 2)}\n`); return path; }
export function loadPin(path) {
  const pin = JSON.parse(readFileSync(path, "utf8"));
  if (pin?.format !== PIN_FORMAT || !Array.isArray(pin.keys)) throw new Error(`${path} is not a pinned key file (${PIN_FORMAT})`);
  return pin;
}

/**
 * Check a receipt against pinned keys, offline.
 * @param {string} receipt  the Agent402-Receipt value (or a purchaseReceipt)
 * @param {object} opts
 * @param {object|Array} opts.keys  a pin (pinKeys), a published document, or its keys array
 * @param {string|Uint8Array} [opts.body]   the answer, checked against responseSha256
 * @param {string} [opts.bodySha256]        or its sha256 hex
 * @param {{method:string,path:string,body?:any}} [opts.request]  checked against requestSha256
 * @returns {{valid:boolean, reason:string|null, detail:string|null, kid?:string, record?:object, checks?:object}}
 */
export function verifyReceipt(receipt, { keys, body, bodySha256, request } = {}) {
  const out = (valid, reason, extra = {}) => ({ valid, reason, detail: reason ? REASONS[reason] : null, ...extra });
  const list = (Array.isArray(keys) ? keys : Array.isArray(keys?.keys) ? keys.keys : []).map(cleanKey).filter(Boolean);
  if (typeof receipt !== "string" || !receipt || receipt.length > MAX_RECEIPT_CHARS) return out(false, "not_a_receipt");
  const parts = receipt.trim().split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return out(false, "not_a_compact_jws");
  let head, record;
  try { head = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); record = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); } catch { return out(false, "unreadable"); }
  if (!head || head.alg !== "EdDSA" || head.typ !== RECEIPT_TYP || typeof head.kid !== "string") return out(false, "unexpected_header");
  if (!record || typeof record !== "object" || Array.isArray(record) || record.v !== RECEIPT_VERSION) return out(false, "unexpected_record", { kid: head.kid });
  const key = list.find((k) => k.kid === head.kid);
  if (!key) return out(false, "unknown_kid", { kid: head.kid, record });
  let sigOk = false;
  try { sigOk = edVerify(null, Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.x }, format: "jwk" }), Buffer.from(parts[2], "base64url")); } catch { sigOk = false; }
  if (!sigOk) return out(false, "bad_signature", { kid: head.kid, record });
  const iat = Date.parse(record.iat);
  const inWindow = Number.isFinite(iat) && (!key.validFrom || iat >= Date.parse(key.validFrom)) && (!key.validUntil || iat < Date.parse(key.validUntil));
  const checks = { signature: true, keyValidAtIssue: inWindow };
  if (!inWindow) return out(false, "key_not_valid_at_issue", { kid: head.kid, record, checks });
  if (body != null || bodySha256 != null) {
    const want = body != null ? responseDigest(body) : String(bodySha256).toLowerCase();
    checks.response = want === record.responseSha256;
    if (!checks.response) return out(false, "response_mismatch", { kid: head.kid, record, checks });
  }
  if (request && typeof request === "object") {
    checks.request = requestDigest(request.method, request.path, request.body) === record.requestSha256;
    if (!checks.request) return out(false, "request_mismatch", { kid: head.kid, record, checks });
  }
  return out(true, null, { kid: head.kid, record, checks });
}

// ---------------------------------------------------------------- CLI
const USAGE = `Usage:
  agent402-receipt-verify pin [--keys-url <url>] [--out <file>]
      Fetch the published key document once and pin it (default file: agent402-receipt-keys.json).
  agent402-receipt-verify check <receipt> [--keys <file>] [--body <file>] [--body-sha256 <hex>]
      Check a receipt offline against the pinned keys. Exit 0 valid, 1 invalid, 2 usage.
  agent402-receipt-verify --help | --version`;

function argOf(argv, name) { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; }

export async function cli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, fetchImpl = globalThis.fetch } = {}) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") { stdout.write(`${USAGE}\n`); return cmd ? 0 : 2; }
  if (cmd === "--version" || cmd === "-v") { stdout.write(`${JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version}\n`); return 0; }
  if (cmd === "pin") {
    const url = argOf(rest, "--keys-url") || DEFAULT_KEYS_URL;
    const out = argOf(rest, "--out") || "agent402-receipt-keys.json";
    const pin = await fetchAndPin(url, { fetchImpl });
    savePin(out, pin);
    stdout.write(`pinned ${pin.keys.length} key(s) from ${url} to ${out}: ${pin.keys.map((k) => k.kid).join(", ")}\n`);
    return 0;
  }
  if (cmd === "check") {
    const receipt = rest.find((a, i) => !a.startsWith("--") && !(i > 0 && rest[i - 1].startsWith("--")));
    if (!receipt) { stderr.write(`${USAGE}\n`); return 2; }
    const pin = loadPin(argOf(rest, "--keys") || "agent402-receipt-keys.json");
    const bodyFile = argOf(rest, "--body");
    const v = verifyReceipt(receipt, { keys: pin, ...(bodyFile ? { body: readFileSync(bodyFile) } : {}), ...(argOf(rest, "--body-sha256") ? { bodySha256: argOf(rest, "--body-sha256") } : {}) });
    stdout.write(`${JSON.stringify({ valid: v.valid, reason: v.reason, detail: v.detail, kid: v.kid ?? null, record: v.record ?? null }, null, 2)}\n`);
    return v.valid ? 0 : 1;
  }
  stderr.write(`${USAGE}\n`);
  return 2;
}

function invokedDirectly() {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}
if (process.argv[1] && invokedDirectly()) {
  cli().then((code) => process.exit(code), (e) => { process.stderr.write(`${String(e?.message || e)}\n`); process.exit(2); });
}
