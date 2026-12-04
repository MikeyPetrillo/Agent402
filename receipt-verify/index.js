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
//
// A whole spend report (the audit-report tool's JSON answer) is checked in one
// call (verifyReport, the `check-report` command) against the receipt keys.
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

// ---------------------------------------------------------------- reports
// A spend report is the answer of POST /api/audit-report (format json): one
// wallet's paid calls, a receipt beside each, and a summary receipt over the
// whole report. One answer is one page of it.
export const REPORT_DOCUMENT = "agent402-audit-report";
const REPORT_RAIL = "audit-summary";
const REPORT_TIME_SLACK_MS = 3600_000; // a call is booked when its answer ends

/** One sentence per finding of verifyReport. */
export const REPORT_REASONS = Object.freeze({
  not_a_report: "The file does not hold the JSON answer of an audit report.",
  not_signed: "The report carries no summary receipt, so nothing shows who wrote it.",
  summary_invalid: "The summary receipt does not verify.",
  report_changed: "The report is not the one its summary receipt signed.",
  summary_for_another: "The summary receipt was signed for another wallet, or is not a report's.",
  another_report: "The page belongs to another wallet's report or another period.",
  page_repeated: "The page was already given; it is counted once.",
  receipt_invalid: "The call's receipt does not verify.",
  row_differs: "The call is not the one its receipt describes.",
  call_repeated: "The call's receipt or settlement already stands for an earlier call; it is counted once.",
  totals_differ: "The report's totals are not the sum of its calls.",
  no_receipt: "The call has no receipt in the report.",
  wallet_not_named: "The call's receipt names no paying wallet.",
  amount_not_named: "The call's receipt names no amount.",
  calls_not_given: "The totals cover calls on pages that were not given.",
  refunds: "Repayments are the server's own record; each repayment transaction can be read on its network.",
});

const usd6 = (n) => Number(n.toFixed(6));
const sameAddress = (a, b) => (/^0x/i.test(String(a)) ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);

/**
 * Check a whole spend report against pinned keys, offline.
 * @param {object|object[]} report  an audit report's JSON answer, or every page of it
 * @param {{keys: object|Array}} opts  as verifyReceipt takes them
 * `valid`: the report is the one that was signed and no receipt in it says
 * otherwise (`problems` is empty). `proven`: also, a receipt stands behind
 * everything it claims (`unproven` is empty).
 */
export function verifyReport(report, { keys } = {}) {
  const problems = [], unproven = [];
  const days = new Map(), routes = new Map(), tools = new Map();
  const pagesSeen = new Set(), receiptsSeen = new Set(), settlementsSeen = new Set();
  const given = { calls: 0, usd: 0 }, proven = { calls: 0, usd: 0 };
  let first = null;
  const add = (map, key, usd, ok) => {
    const t = map.get(key) || { calls: 0, usd: 0, provenCalls: 0, provenUsd: 0 };
    t.calls++; t.usd += usd;
    if (ok) { t.provenCalls++; t.provenUsd += usd; }
    map.set(key, t);
  };

  (Array.isArray(report) ? report : [report]).forEach((answer, i) => {
    const page = i + 1;
    const problem = (reason, extra = {}) => problems.push({ reason, detail: REPORT_REASONS[reason], page, ...extra });
    const r = answer?.report;
    if (!isPlainObject(r) || r.document !== REPORT_DOCUMENT || !Array.isArray(r.rows) || !r.rows.every(isPlainObject) || !isPlainObject(r.totals)) return problem("not_a_report");
    if (!answer.summaryReceipt) problem("not_signed");
    else {
      const v = verifyReceipt(answer.summaryReceipt, { keys, body: JSON.stringify(r) });
      if (v.reason === "response_mismatch") problem("report_changed");
      else if (!v.valid) problem("summary_invalid", { receiptReason: v.reason });
      else if (v.record.rail !== REPORT_RAIL || !sameAddress(v.record.payer, r.wallet)) problem("summary_for_another");
    }
    first ||= r;
    if (!sameAddress(r.wallet, first.wallet) || r.window?.from !== first.window?.from || r.window?.to !== first.window?.to) return problem("another_report");
    const start = r.page?.after ?? null;
    if (pagesSeen.has(start)) return problem("page_repeated");
    pagesSeen.add(start);
    if (r.totals.calls !== first.totals.calls || r.totals.paidUsd !== first.totals.paidUsd) problem("totals_differ");

    r.rows.forEach((row, n) => {
      const where = { page, row: n + 1, settlement: row.settlement ?? null };
      const usd = Number(row.priceUsd) || 0;
      let ok = false, rec = null;
      const open = (reason) => unproven.push({ reason, detail: REPORT_REASONS[reason], ...where, calls: 1, usd });
      if (!row.receipt) open("no_receipt");
      else {
        const v = verifyReceipt(row.receipt, { keys });
        if (!v.valid) problem("receipt_invalid", { ...where, receiptReason: v.reason });
        else {
          rec = v.record;
          const at = Math.abs(Date.parse(row.at) - Date.parse(rec.iat));
          const fields = [
            ["settlement", row.settlement === rec.settlement],
            ["wallet", rec.payer == null || sameAddress(rec.payer, r.wallet)],
            ["priceUsd", rec.priceUsd == null || Math.abs(usd - Number(rec.priceUsd)) < 1e-6],
            ["route", row.route === `${rec.method} ${rec.path}`],
            ...["slug", "rail", "requestSha256", "responseSha256"].map((f) => [f, row[f] === rec[f]]),
            ["receiptId", row.receiptId === rec.id],
            ["at", rec.replay === true || at <= REPORT_TIME_SLACK_MS],
          ].filter(([, same]) => !same).map(([f]) => f);
          if (fields.length) problem("row_differs", { ...where, fields });
          else if (rec.payer == null) open("wallet_not_named");
          else if (rec.priceUsd == null) open("amount_not_named");
          else ok = true;
        }
      }
      if ((rec && receiptsSeen.has(rec.id)) || (row.settlement && settlementsSeen.has(row.settlement))) return problem("call_repeated", where);
      if (rec) receiptsSeen.add(rec.id);
      if (row.settlement) settlementsSeen.add(row.settlement);
      given.calls++; given.usd += usd;
      if (ok) { proven.calls++; proven.usd += usd; }
      add(days, String(row.at).slice(0, 10), usd, ok);
      add(routes, row.route || row.slug || "unknown", usd, ok);
      add(tools, row.slug, usd, ok);
    });
  });

  if (first) {
    // Each row is rounded to six places, the totals once.
    const near = (a, b) => Math.abs(Number(a) - b) <= 1e-6 * (given.calls + 1);
    const { calls, paidUsd } = first.totals;
    const sums = (list, key, map) => Array.isArray(list) && list.length === map.size && list.every((t) => { const m = map.get(t?.[key]); return !!m && m.calls === t.calls && near(t.usd, m.usd); });
    const differ = given.calls > calls
      || (given.calls === calls && (!near(paidUsd, given.usd) || !sums(first.byDay, "day", days) || !sums(first.byTool, "slug", tools)));
    if (differ) problems.push({ reason: "totals_differ", detail: REPORT_REASONS.totals_differ });
    else if (given.calls < calls) unproven.push({ reason: "calls_not_given", detail: REPORT_REASONS.calls_not_given, calls: calls - given.calls, usd: usd6(paidUsd - given.usd) });
    if (first.refunds?.count > 0) unproven.push({ reason: "refunds", detail: REPORT_REASONS.refunds, calls: first.refunds.count, usd: usd6((Number(first.refunds.owedUsd) || 0) + (Number(first.refunds.repaidUsd) || 0)) });
  }
  const table = (map, key) => [...map].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, t]) => ({ [key]: k, ...t, usd: usd6(t.usd), provenUsd: usd6(t.provenUsd) }));
  const total = (t) => ({ calls: t.calls, usd: usd6(t.usd) });
  return {
    valid: !!first && !problems.length,
    proven: !!first && !problems.length && !unproven.length,
    wallet: first?.wallet ?? null,
    window: first ? { from: first.window?.from ?? null, to: first.window?.to ?? null } : null,
    claimed: { calls: first?.totals.calls ?? 0, usd: first?.totals.paidUsd ?? 0 },
    given: total(given),
    receipts: total(proven),
    byDay: table(days, "day"),
    byRoute: table(routes, "route"),
    problems,
    unproven,
  };
}

function reportText(v) {
  const safe = (s) => String(s).replace(/[^\x20-\x7e]/g, "?").slice(0, 120);
  const line = (t) => `${t.calls} call${t.calls === 1 ? "" : "s"}, $${t.usd}`;
  const table = (title, key, list) => ["", title, ...list.map((t) => `  ${safe(t[key])}: ${line(t)} (${t.provenCalls} with a receipt, $${t.provenUsd})`)];
  const where = (f) => [f.page && `page ${f.page}`, f.row && `row ${f.row}`, f.settlement && safe(f.settlement), f.receiptReason, f.fields?.join(", ")].filter(Boolean).join(", ");
  const groups = new Map();
  for (const u of v.unproven) { const g = groups.get(u.reason) || { detail: u.detail, calls: 0, usd: 0 }; g.calls += u.calls; g.usd = usd6(g.usd + u.usd); groups.set(u.reason, g); }
  return [
    v.proven ? "PROVEN: the report is as signed, and a receipt stands behind every call." : v.valid ? "AS SIGNED, NOT ALL PROVEN: the report is as signed; what no receipt proves is listed below." : "NOT VALID: the problems are listed below.",
    `Wallet ${safe(v.wallet)}, ${safe(v.window?.from)} to ${safe(v.window?.to)}`,
    `Claimed: ${line(v.claimed)}. Proven by receipts: ${line(v.receipts)}.`,
    ...table("By day (UTC)", "day", v.byDay),
    ...table("By route", "route", v.byRoute),
    ...(v.problems.length ? ["", "Problems", ...v.problems.map((p) => `  ${p.reason}${where(p) ? ` (${where(p)})` : ""}: ${p.detail}`)] : []),
    ...(groups.size ? ["", "Not proven by a receipt", ...[...groups].map(([k, g]) => `  ${k} (${line(g)}): ${g.detail}`)] : []),
  ].join("\n");
}

// ---------------------------------------------------------------- CLI
const USAGE = `Usage:
  agent402-receipt-verify pin [--keys-url <url>] [--out <file>]
      Fetch the published key document once and pin it (default file: agent402-receipt-keys.json).
  agent402-receipt-verify check <receipt> [--keys <file>] [--body <file>] [--body-sha256 <hex>]
      Check a receipt offline against the pinned keys. Exit 0 valid, 1 invalid, 2 usage.
  agent402-receipt-verify check-report <file> [<file> ...] [--keys <file>] [--json]
      Check a spend report (the saved JSON answer of POST /api/audit-report, every page of it) offline against the pinned keys.
      Exit 0 every call proven, 1 not valid, 2 usage, 3 as signed but not all proven.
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
  if (cmd === "check-report") {
    const files = rest.filter((a, i) => !a.startsWith("--") && rest[i - 1] !== "--keys");
    if (!files.length) { stderr.write(`${USAGE}\n`); return 2; }
    const pin = loadPin(argOf(rest, "--keys") || "agent402-receipt-keys.json");
    const v = verifyReport(files.map((f) => JSON.parse(readFileSync(f, "utf8"))), { keys: pin });
    stdout.write(`${rest.includes("--json") ? JSON.stringify(v, null, 2) : reportText(v)}\n`);
    return v.proven ? 0 : v.valid ? 3 : 1;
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
