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
//
// It checks a signed offer (verifyOffer, the `check-offer` command) the same
// way: against the offer key document, pinned in a file of its own.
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

// ---------------------------------------------------------------- offers
// A signed offer is the 402's own quote, signed: `signedOffer` in the JSON
// body of a 402 that carries PAYMENT-REQUIRED. A compact JWS (alg EdDSA, typ
// agent402-offer+jws, kid) over { v, id, iss, iat, exp, method, resource,
// accepts }, where `accepts` holds one digest per accept the 402 carries
// (acceptDigest). The offer keys are their own key set, published at
// /.well-known/agent402-offer-jwks.json: pin that document (fetchAndPin with
// DEFAULT_OFFER_KEYS_URL) in a file of its own, under the same rules as the
// receipt keys (a refresh keeps every pinned key id and refuses changed
// bytes), and check offers against it offline.
// Kept for code that imports it; a 402 carries its offer in the body (`signedOffer`).
export const OFFER_HEADER = "Agent402-Offer";
export const OFFER_KEYS_PATH = "/.well-known/agent402-offer-jwks.json";
export const DEFAULT_OFFER_KEYS_URL = `https://agent402.tools${OFFER_KEYS_PATH}`;
export const OFFER_TYP = "agent402-offer+jws";
export const OFFER_VERSION = 1;
const MAX_OFFER_CHARS = 4096;
const OFFER_ACCEPTS_MAX = 64;

/** One sentence per offer verdict reason. */
export const OFFER_REASONS = Object.freeze({
  not_an_offer: "The value is not an offer string of a usable length.",
  not_a_compact_jws: "The value is not a compact JWS: three base64url parts joined by dots.",
  unreadable: "The header or the record does not decode as JSON.",
  unexpected_header: "The protected header is not an Agent402 offer header (alg EdDSA, typ agent402-offer+jws, a kid).",
  unexpected_record: "The record is not an Agent402 offer of this version.",
  unknown_kid: "The offer names a key id the pinned keys do not hold.",
  bad_signature: "The signature does not verify under the pinned key the offer names: the offer was changed, or that server did not sign it.",
  key_not_valid_at_issue: "The key was not valid at the time the offer says it was issued.",
  expired: "The offer's validity has ended; request the resource again for a current one.",
  not_yet_valid: "The offer is dated in the future.",
  method_mismatch: "The offer was signed for another HTTP method.",
  resource_mismatch: "The offer was signed for another resource.",
  resource_missing: "The PAYMENT-REQUIRED object names no resource, so it cannot be matched to the resource the offer was signed for.",
  accept_not_in_offer: "An accept is not one this offer covers: its scheme, network, asset, payTo or amount differs from every accept the server signed.",
  amount_fields_disagree: "An accept carries both amount and maxAmountRequired with different values, so the price it asks for is not the one an offer signs.",
  binding_unreadable: "A value to check the offer against (method, resource, accept, paymentRequired or an accept's maxTimeoutSeconds) was supplied but cannot be read, so the offer is not matched against it.",
  timeout_too_long: "An accept asks for a payment window (maxTimeoutSeconds) longer than the check admits: past a day (a week and an hour for a Circle Gateway batched accept), or past the window the offer signed for that accept.",
});

const offerStr = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
/** The digest of one accept: 16 bytes (base64url) of sha256 over
 *  scheme "\n" network "\n" asset "\n" payTo "\n" amount, as the accept states them. */
export function acceptDigest(accept) {
  const a = accept && typeof accept === "object" ? accept : {};
  const canonical = [offerStr(a.scheme), offerStr(a.network), offerStr(a.asset), offerStr(a.payTo), offerStr(a.amount ?? a.maxAmountRequired)].join("\n");
  return createHash("sha256").update(canonical, "utf8").digest().subarray(0, 16).toString("base64url");
}
// An accept whose amount and v1 maxAmountRequired are both present and differ:
// the digest reads amount, a v1 payer pays maxAmountRequired, so it never verifies.
const offerAmountsDisagree = (accept) => {
  const a = accept && typeof accept === "object" ? accept : {};
  return a.amount != null && a.maxAmountRequired != null && offerStr(a.amount) !== offerStr(a.maxAmountRequired);
};
// The longest payment window (maxTimeoutSeconds) an offer check admits: a
// day, the ceiling the buyer client signs under (MAX_VALIDITY_SECONDS), or a
// week and an hour for a Circle Gateway batched accept (GatewayWalletBatched).
// The digest does not cover the window, so an offer that also signs it per
// accept (the record's optional maxTimeoutSeconds list, index-aligned with
// accepts) holds each accept to the window it was quoted with.
const OFFER_MAX_TIMEOUT_SECONDS = 24 * 3600;
const OFFER_GATEWAY_MAX_TIMEOUT_SECONDS = 7 * 24 * 3600 + 3600;
const signedTimeoutsReadable = (r) => r.maxTimeoutSeconds === undefined
  || (Array.isArray(r.maxTimeoutSeconds) && r.maxTimeoutSeconds.length === r.accepts.length && r.maxTimeoutSeconds.every((t) => t === null || (Number.isInteger(t) && t >= 0)));
// `position` is the accept's index in the signed list when the list checked is
// that list in full and in order; otherwise (one accept, or a shortened list)
// the accept is held to the SHORTEST window signed for its digest, so two
// accepts that share a digest never lend each other the longer window.
function offerTimeoutProblem(a, record, position = null) {
  const raw = a?.maxTimeoutSeconds;
  if (raw == null) return null;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < 0) return "binding_unreadable";
  const gateway = a.extra && typeof a.extra === "object" && a.extra.name === "GatewayWalletBatched";
  if (n > (gateway ? OFFER_GATEWAY_MAX_TIMEOUT_SECONDS : OFFER_MAX_TIMEOUT_SECONDS)) return "timeout_too_long";
  if (Array.isArray(record.maxTimeoutSeconds)) {
    const d = acceptDigest(a);
    let bound = null;
    if (position != null && record.accepts[position] === d) {
      if (Number.isInteger(record.maxTimeoutSeconds[position])) bound = record.maxTimeoutSeconds[position];
    } else {
      record.accepts.forEach((x, i) => { if (x === d && Number.isInteger(record.maxTimeoutSeconds[i])) bound = Math.min(bound ?? Infinity, record.maxTimeoutSeconds[i]); });
    }
    if (bound != null && n > bound) return "timeout_too_long";
  }
  return null;
}
const isPlainObject = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const offerResourceOf = (pr) => (typeof pr?.resource === "string" ? pr.resource : typeof pr?.resource?.url === "string" ? pr.resource.url : null);

/**
 * Check a signed offer against pinned offer keys, offline.
 * @param {string} offer  a 402 body's signedOffer value
 * @param {object} opts
 * @param {object|Array} opts.keys  a pin (pinKeys of the offer key document), the document, or its keys array
 * @param {string} [opts.method]    checked against the record's method
 * @param {string} [opts.resource]  checked against the record's resource
 * @param {object} [opts.accept]    the accept about to be paid: its digest must be listed
 * @param {object} [opts.paymentRequired]  the decoded PAYMENT-REQUIRED: it must name a resource that matches, and every accept must be listed
 * An accept whose amount and maxAmountRequired both appear and differ is refused (amount_fields_disagree).
 * @param {number} [opts.now]  ms; [opts.clockSkewSeconds] default 30
 * @returns {{valid:boolean, reason:string|null, detail:string|null, kid?:string, record?:object, checks?:object}}
 */
export function verifyOffer(offer, { keys, method, resource, accept, paymentRequired, now = Date.now(), clockSkewSeconds = 30 } = {}) {
  const out = (valid, reason, extra = {}) => ({ valid, reason, detail: reason ? OFFER_REASONS[reason] : null, ...extra });
  const list = (Array.isArray(keys) ? keys : Array.isArray(keys?.keys) ? keys.keys : []).map(cleanKey).filter(Boolean);
  if (typeof offer !== "string" || !offer || offer.length > MAX_OFFER_CHARS) return out(false, "not_an_offer");
  const parts = offer.trim().split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return out(false, "not_a_compact_jws");
  let head, record;
  try { head = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); record = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); } catch { return out(false, "unreadable"); }
  if (!head || head.alg !== "EdDSA" || head.typ !== OFFER_TYP || typeof head.kid !== "string") return out(false, "unexpected_header");
  if (!record || typeof record !== "object" || Array.isArray(record) || record.v !== OFFER_VERSION || !Array.isArray(record.accepts) || !Number.isInteger(record.iat) || !Number.isInteger(record.exp) || !signedTimeoutsReadable(record)) return out(false, "unexpected_record", { kid: head.kid });
  const key = list.find((k) => k.kid === head.kid);
  if (!key) return out(false, "unknown_kid", { kid: head.kid, record });
  let sigOk = false;
  try { sigOk = edVerify(null, Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.x }, format: "jwk" }), Buffer.from(parts[2], "base64url")); } catch { sigOk = false; }
  if (!sigOk) return out(false, "bad_signature", { kid: head.kid, record });
  const issued = record.iat * 1000;
  const inWindow = (!key.validFrom || issued >= Date.parse(key.validFrom)) && (!key.validUntil || issued < Date.parse(key.validUntil));
  const checks = { signature: true, keyValidAtIssue: inWindow };
  const fail = (reason) => out(false, reason, { kid: head.kid, record, checks });
  if (!inWindow) return fail("key_not_valid_at_issue");
  const skew = Math.max(0, Number(clockSkewSeconds) || 0) * 1000;
  checks.notExpired = now <= record.exp * 1000 + skew;
  if (!checks.notExpired) return fail("expired");
  checks.issued = now >= issued - skew;
  if (!checks.issued) return fail("not_yet_valid");
  if ((method != null && typeof method !== "string") || (resource != null && typeof resource !== "string") || (accept != null && !isPlainObject(accept)) || (paymentRequired != null && !isPlainObject(paymentRequired))) return fail("binding_unreadable");
  if (method != null) { checks.method = method.toUpperCase() === record.method; if (!checks.method) return fail("method_mismatch"); }
  const pr = paymentRequired != null ? paymentRequired : null;
  const prResource = pr ? offerResourceOf(pr) : null;
  if (pr && !prResource) { checks.resource = false; return fail("resource_missing"); }
  if (resource != null || prResource != null) {
    checks.resource = (resource == null || resource === record.resource) && (prResource == null || prResource === record.resource);
    if (!checks.resource) return fail("resource_mismatch");
  }
  const listed = new Set(record.accepts);
  if (accept != null) {
    if (offerAmountsDisagree(accept)) { checks.accept = false; return fail("amount_fields_disagree"); }
    checks.accept = listed.has(acceptDigest(accept)); if (!checks.accept) return fail("accept_not_in_offer");
    const late = offerTimeoutProblem(accept, record);
    if (late) { checks.accept = false; return fail(late); }
  }
  if (pr) {
    const all = Array.isArray(pr.accepts) ? pr.accepts : [];
    if (all.some(offerAmountsDisagree)) { checks.accepts = false; return fail("amount_fields_disagree"); }
    checks.accepts = all.length > 0 && all.length <= OFFER_ACCEPTS_MAX && all.every((a) => listed.has(acceptDigest(a)));
    if (!checks.accepts) return fail("accept_not_in_offer");
    const inOrder = all.length === record.accepts.length && all.every((a, i) => acceptDigest(a) === record.accepts[i]);
    const late = all.map((a, i) => offerTimeoutProblem(a, record, inOrder ? i : null)).find(Boolean);
    if (late) { checks.accepts = false; return fail(late); }
  }
  return out(true, null, { kid: head.kid, record, checks });
}

// ---------------------------------------------------------------- CLI
const USAGE = `Usage:
  agent402-receipt-verify pin [--keys-url <url>] [--out <file>]
      Fetch the published key document once and pin it (default file: agent402-receipt-keys.json).
  agent402-receipt-verify check <receipt> [--keys <file>] [--body <file>] [--body-sha256 <hex>]
      Check a receipt offline against the pinned keys. Exit 0 valid, 1 invalid, 2 usage.
  agent402-receipt-verify pin --keys-url ${DEFAULT_OFFER_KEYS_URL} --out agent402-offer-keys.json
  agent402-receipt-verify check-offer <offer> [--keys <file>] [--method <METHOD>] [--resource <url>]
      Check a signed offer (a 402 body's signedOffer) offline against pinned offer keys (default file: agent402-offer-keys.json).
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
  if (cmd === "check-offer") {
    const offer = rest.find((a, i) => !a.startsWith("--") && !(i > 0 && rest[i - 1].startsWith("--")));
    if (!offer) { stderr.write(`${USAGE}\n`); return 2; }
    const pin = loadPin(argOf(rest, "--keys") || "agent402-offer-keys.json");
    const v = verifyOffer(offer, { keys: pin, ...(argOf(rest, "--method") ? { method: argOf(rest, "--method") } : {}), ...(argOf(rest, "--resource") ? { resource: argOf(rest, "--resource") } : {}) });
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
