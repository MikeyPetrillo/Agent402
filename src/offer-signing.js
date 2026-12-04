// Signed offers: a 402's x402 quote, signed, so a buyer (or anyone it shows
// the quote to) can check that THIS server offered that price, to that payTo,
// on that network and asset, for that resource, and until when.
//
// OFF unless OFFER_SIGNING_KEY holds a key, in the one format the receipt key
// uses (a PKCS8 Ed25519 private key in PEM, base64-encoded as one line), with
// OFFER_SIGNING_KEY_ID. It is a sibling of the receipt key, never the same
// setting: a receipt says a payment settled, an offer says only what was
// quoted, and each key can be rotated without the other. Rotation is the
// receipt key's: OFFER_SIGNING_KEY_VALID_FROM, and OFFER_RETIRED_KEYS keeps
// earlier public keys published.
//
// WHAT IS SIGNED. A compact JWS (alg EdDSA, typ agent402-offer+jws, kid) over
//   { v, id, iss, iat, exp, method, resource, accepts }
// where `resource` is the PaymentRequired object's resource URL, `iat` and
// `exp` are unix seconds, `id` is a random id for this signed quote, and
// `accepts` is one digest per accept the 402 carries: the first 16 bytes
// (base64url) of sha256 over the accept's canonical form,
//   scheme "\n" network "\n" asset "\n" payTo "\n" amount
// each exactly as the accept states it. Digests, not the accepts themselves,
// because a 402 already carries the accepts and its header is large; one per
// accept, so a client holding a shortened list (the compact header) still
// checks the accept it is about to pay.
//
// WHERE. One response header, `Agent402-Offer`, on a 402 that carries a
// PAYMENT-REQUIRED header. Nothing a buyer or a listing index parses changes:
// the PAYMENT-REQUIRED value, the WWW-Authenticate challenges and the body
// are byte for byte what they were.
//
// COST. Unpaid 402s are the highest-volume answer this server gives, so a
// signature is made once per offer, not once per request: signed offers are
// kept by (method, PAYMENT-REQUIRED value) and reused until half their life
// is gone. A hit costs one Map read; a miss decodes the header and signs
// (well under a millisecond). An offer a buyer receives is always valid for
// at least half of OFFER_TTL_SECONDS.
//
// verifyOffer is pure (node:crypto only, no server state): a verifier package
// imports it as is.
import { createHash, createPublicKey, randomBytes, sign as edSign, verify as edVerify } from "node:crypto";
import { loadReceiptKeys } from "./receipt-signing.js";

export const OFFER_HEADER = "Agent402-Offer";
export const OFFER_TYP = "agent402-offer+jws";
export const OFFER_VERSION = 1;
export const OFFER_JWKS_PATH = "/.well-known/agent402-offer-jwks.json";
export const OFFER_DID_PATH = "/.well-known/did.json";
export const OFFER_VERIFY_PATH = "/api/offers/verify";
export const OFFER_MAX_BYTES = 4096;
export const OFFER_TTL_DEFAULT_SECONDS = 300;
// A 402's headers share one budget (a common client reads at most 16 KB of
// response headers; scripts/test-challenge-size.js). The offer is the last
// header added and the first left out: it is set only while PAYMENT-REQUIRED,
// WWW-Authenticate and the offer together stay under this. The other headers
// (about 1,100 bytes, and the CDN may add a cookie) need the rest.
export const OFFER_402_HEADER_BUDGET_BYTES = 14_000;
const headerBytes = (v) => (Array.isArray(v) ? v.join(", ").length : typeof v === "string" ? v.length : 0);
const OFFER_CACHE_MAX = 4000;
const ACCEPTS_MAX = 64;
const FIELD_MAX = 512;

const b64u = (buf) => Buffer.from(buf).toString("base64url");

/** Seconds a signed offer is valid for (OFFER_TTL_SECONDS, 60 to 3600; default 300). */
export function offerTtlSeconds(env = process.env) {
  const n = Number(env.OFFER_TTL_SECONDS);
  return Number.isFinite(n) && n >= 60 && n <= 3600 ? Math.floor(n) : OFFER_TTL_DEFAULT_SECONDS;
}

/**
 * Parse the offer signing settings: { signer, keys, error }, the receipt
 * key's shape and rules (src/receipt-signing.js loadReceiptKeys) under the
 * OFFER_ names. Unset: signer null, error null. Unusable: signer null and a
 * reason that never quotes a value.
 */
export function loadOfferKeys(env = process.env) {
  const loaded = loadReceiptKeys({
    RECEIPT_SIGNING_KEY: env.OFFER_SIGNING_KEY,
    RECEIPT_SIGNING_KEY_ID: env.OFFER_SIGNING_KEY_ID,
    RECEIPT_SIGNING_KEY_VALID_FROM: env.OFFER_SIGNING_KEY_VALID_FROM,
    RECEIPT_RETIRED_KEYS: env.OFFER_RETIRED_KEYS,
  });
  return { ...loaded, error: loaded.error ? loaded.error.replaceAll("RECEIPT_", "OFFER_") : null };
}
let LOADED = null;
export function offerKeys() { if (!LOADED) LOADED = loadOfferKeys(); return LOADED; }
/** Test hook: re-read the settings from `env`, and forget every signed offer. */
export function resetOfferKeys(env) { LOADED = env ? loadOfferKeys(env) : null; cache.clear(); return offerKeys(); }
/** True while a usable offer key is loaded in this process. */
export function offerSigningEnabled() { return !!offerKeys().signer; }
let mounted = false;
/** True while 402s carry a signed offer: a key loaded AND the signer mounted
 *  in the serving chain (never in FREE_MODE). Copy that describes signed
 *  offers reads this. */
export function offersServed() { return mounted && offerSigningEnabled(); }

/** did:web for a base URL: did:web:<host>, every colon in the host percent-encoded
 *  (a port's, and each one of a bracketed IPv6 literal), since a bare colon in a
 *  did:web identifier separates path segments. */
export function didWebOf(baseUrl) {
  try { return `did:web:${new URL(baseUrl).host.replaceAll(":", "%3A")}`; } catch { return null; }
}
const jwkOf = (k) => ({ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid: k.kid, x: k.x });

/** The published keys as a JWK Set (RFC 7517), current key first, each with
 *  its status and validity window beside the standard members. */
export function offerJwks() {
  return { keys: offerKeys().keys.map((k) => ({ ...jwkOf(k), status: k.status, validFrom: k.validFrom, validUntil: k.validUntil })) };
}
/** The did:web document: one verification method per published key. */
export function offerDidDocument(baseUrl) {
  const did = didWebOf(baseUrl);
  const methods = offerKeys().keys.map((k) => ({ id: `${did}#${k.kid}`, type: "JsonWebKey2020", controller: did, publicKeyJwk: { kty: "OKP", crv: "Ed25519", x: k.x } }));
  return {
    "@context": ["https://www.w3.org/ns/did/v1", "https://w3id.org/security/suites/jws-2020/v1"],
    id: did,
    verificationMethod: methods,
    assertionMethod: methods.map((m) => m.id),
  };
}

const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
/** The digest of one accept: 16 bytes of sha256 over its canonical form. */
export function acceptDigest(accept) {
  const a = accept && typeof accept === "object" ? accept : {};
  const amount = a.amount ?? a.maxAmountRequired;
  const canonical = [str(a.scheme), str(a.network), str(a.asset), str(a.payTo), str(amount)].join("\n");
  return createHash("sha256").update(canonical, "utf8").digest().subarray(0, 16).toString("base64url");
}
/** True when an accept carries both `amount` and the v1 `maxAmountRequired`
 *  and they name different prices: the digest reads `amount`, a v1 payer pays
 *  `maxAmountRequired`, so such an accept is never signed and never verifies. */
export function acceptAmountsDisagree(accept) {
  const a = accept && typeof accept === "object" ? accept : {};
  return a.amount != null && a.maxAmountRequired != null && str(a.amount) !== str(a.maxAmountRequired);
}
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
const resourceOf = (pr) => (typeof pr?.resource === "string" ? pr.resource : typeof pr?.resource?.url === "string" ? pr.resource.url : null);

/** The record for a PaymentRequired object, or null when it names no accept. */
export function buildOfferRecord({ iss, method, paymentRequired, now = Date.now(), ttlSeconds = offerTtlSeconds(), id = b64u(randomBytes(12)) } = {}) {
  const pr = paymentRequired && typeof paymentRequired === "object" ? paymentRequired : null;
  const accepts = Array.isArray(pr?.accepts) ? pr.accepts : [];
  const resource = resourceOf(pr);
  if (!accepts.length || accepts.length > ACCEPTS_MAX || typeof resource !== "string" || !resource) return null;
  if (accepts.some(acceptAmountsDisagree)) return null;
  const iat = Math.floor(now / 1000);
  return {
    v: OFFER_VERSION, id, iss: iss == null ? null : str(iss).slice(0, FIELD_MAX), iat, exp: iat + ttlSeconds,
    method: str(method).toUpperCase().slice(0, 16), resource: resource.slice(0, 2048),
    accepts: accepts.map(acceptDigest),
    maxTimeoutSeconds: accepts.map((a) => (Number.isInteger(a?.maxTimeoutSeconds) && a.maxTimeoutSeconds >= 0 ? a.maxTimeoutSeconds : null)),
  };
}

/** Sign a record: the compact JWS. */
export function signOffer(record, signer = offerKeys().signer) {
  if (!signer) throw new Error("offer signing is off");
  const head = b64u(JSON.stringify({ alg: "EdDSA", kid: signer.kid, typ: OFFER_TYP }));
  const body = b64u(JSON.stringify(record));
  const input = `${head}.${body}`;
  return `${input}.${b64u(edSign(null, Buffer.from(input), signer.privateKey))}`;
}

const VERIFY_KEY_CACHE = new Map();
function publicKeyOf(x) {
  let k = VERIFY_KEY_CACHE.get(x);
  if (!k) { k = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" }); if (VERIFY_KEY_CACHE.size < 64) VERIFY_KEY_CACHE.set(x, k); }
  return k;
}

/**
 * Check a signed offer against `keys` (the published list: [{ kid, x,
 * validFrom?, validUntil? }], or a JWK Set's `keys`). Pure. Answers
 * { valid, reason, kid, record, checks }.
 *
 * Always checked: the JWS shape, the key by kid, the signature, that the key
 * was valid when the offer was issued, and that `now` is inside [iat, exp]
 * (`clockSkewSeconds`, default 30, either side). Then, each only when given:
 *   - `method` and `resource`: equal to the record's;
 *   - `accept`: this accept's digest is one the offer lists;
 *   - `paymentRequired`: it names a resource, that resource equals the
 *     record's, and EVERY accept in it is one the offer lists (a shortened
 *     list passes; an accept the server never signed does not; one that names
 *     no resource is refused, so a stripped resource cannot pass).
 * An accept whose `amount` and `maxAmountRequired` are both present and differ
 * is refused (`amount_fields_disagree`) wherever it is checked, and so is one
 * whose `maxTimeoutSeconds` is past the ceiling or the window the offer signed
 * for it (`timeout_too_long`). A `method`, `resource`, `accept` or
 * `paymentRequired` that is supplied but is not of its type is refused
 * (`binding_unreadable`), never skipped.
 */
export function verifyOffer(jws, { keys = offerKeys().keys, method, resource, accept, paymentRequired, now = Date.now(), clockSkewSeconds = 30 } = {}) {
  const out = (valid, reason, extra = {}) => ({ valid, reason, ...extra });
  if (typeof jws !== "string" || jws.length > OFFER_MAX_BYTES) return out(false, "not_an_offer");
  const parts = jws.trim().split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return out(false, "not_a_compact_jws");
  let head, record;
  try { head = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); record = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); } catch { return out(false, "unreadable"); }
  if (!head || typeof head !== "object" || head.alg !== "EdDSA" || head.typ !== OFFER_TYP || typeof head.kid !== "string") return out(false, "unexpected_header");
  if (!record || typeof record !== "object" || Array.isArray(record) || record.v !== OFFER_VERSION || !Array.isArray(record.accepts) || !Number.isInteger(record.iat) || !Number.isInteger(record.exp) || !signedTimeoutsReadable(record)) return out(false, "unexpected_record", { kid: head.kid });
  const key = (Array.isArray(keys) ? keys : []).find((k) => k && k.kid === head.kid);
  if (!key || typeof key.x !== "string") return out(false, "unknown_kid", { kid: head.kid, record });
  let sigOk = false;
  try { sigOk = edVerify(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKeyOf(key.x), Buffer.from(parts[2], "base64url")); } catch { sigOk = false; }
  if (!sigOk) return out(false, "bad_signature", { kid: head.kid, record });
  const issued = record.iat * 1000;
  const inWindow = (!key.validFrom || issued >= Date.parse(key.validFrom)) && (!key.validUntil || issued < Date.parse(key.validUntil));
  const checks = { signature: true, keyValidAtIssue: inWindow };
  if (!inWindow) return out(false, "key_not_valid_at_issue", { kid: head.kid, record, checks });
  const skew = Math.max(0, Number(clockSkewSeconds) || 0) * 1000;
  checks.notExpired = now <= record.exp * 1000 + skew;
  if (!checks.notExpired) return out(false, "expired", { kid: head.kid, record, checks });
  checks.issued = now >= issued - skew;
  if (!checks.issued) return out(false, "not_yet_valid", { kid: head.kid, record, checks });
  const fail = (reason) => out(false, reason, { kid: head.kid, record, checks });
  if ((method != null && typeof method !== "string") || (resource != null && typeof resource !== "string") || (accept != null && !isPlainObject(accept)) || (paymentRequired != null && !isPlainObject(paymentRequired))) return fail("binding_unreadable");
  if (method != null) { checks.method = method.toUpperCase() === record.method; if (!checks.method) return fail("method_mismatch"); }
  const pr = paymentRequired != null ? paymentRequired : null;
  const prResource = pr ? resourceOf(pr) : null;
  if (pr && !prResource) { checks.resource = false; return fail("resource_missing"); }
  if (resource != null || prResource != null) {
    checks.resource = (resource == null || resource === record.resource) && (prResource == null || prResource === record.resource);
    if (!checks.resource) return fail("resource_mismatch");
  }
  const listed = new Set(record.accepts);
  if (accept != null) {
    if (acceptAmountsDisagree(accept)) { checks.accept = false; return fail("amount_fields_disagree"); }
    checks.accept = listed.has(acceptDigest(accept)); if (!checks.accept) return fail("accept_not_in_offer");
    const late = offerTimeoutProblem(accept, record);
    if (late) { checks.accept = false; return fail(late); }
  }
  if (pr) {
    const list = Array.isArray(pr.accepts) ? pr.accepts : [];
    if (list.some(acceptAmountsDisagree)) { checks.accepts = false; return fail("amount_fields_disagree"); }
    checks.accepts = list.length > 0 && list.length <= ACCEPTS_MAX && list.every((a) => listed.has(acceptDigest(a)));
    if (!checks.accepts) return fail("accept_not_in_offer");
    const inOrder = list.length === record.accepts.length && list.every((a, i) => acceptDigest(a) === record.accepts[i]);
    const late = list.map((a, i) => offerTimeoutProblem(a, record, inOrder ? i : null)).find(Boolean);
    if (late) { checks.accepts = false; return fail(late); }
  }
  return out(true, null, { kid: head.kid, record, checks });
}

/** What each refusal means, for the free check's answer. */
export const OFFER_REASON_TEXT = Object.freeze({
  not_an_offer: "The value is not a string, or is longer than a signed offer can be.",
  not_a_compact_jws: "The value is not three base64url parts joined by dots.",
  unreadable: "The header or the record does not decode as JSON.",
  unexpected_header: "The protected header is not alg EdDSA, typ agent402-offer+jws with a kid.",
  unexpected_record: "The record is not a version 1 offer.",
  unknown_kid: "No published key has this kid.",
  bad_signature: "The signature does not verify under the published key: the offer was changed, or this server did not sign it.",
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

/**
 * Read a submission to the free check: { offer, method?, resource?, accept?,
 * paymentRequired? } (paymentRequired as the object, or the PAYMENT-REQUIRED
 * header's base64 value). Answers the verdict with the reason in words.
 */
export function checkOfferSubmission(b, { keys = offerKeys().keys, now = Date.now() } = {}) {
  // Every value supplied reaches the check as it came: one that cannot be read
  // (a header value that does not decode, or is over 64 KiB; an array; a
  // number) is refused there as binding_unreadable, never dropped as if absent.
  let paymentRequired = b?.paymentRequired;
  if (typeof paymentRequired === "string" && paymentRequired.length <= 64 * 1024) {
    try { paymentRequired = JSON.parse(Buffer.from(paymentRequired, "base64").toString("utf8")) ?? paymentRequired; } catch { /* left as the string: refused */ }
  }
  const given = (k, v) => (v != null ? { [k]: v } : {});
  const v = verifyOffer(b?.offer, {
    keys, now,
    ...given("method", b?.method), ...given("resource", b?.resource), ...given("accept", b?.accept), ...given("paymentRequired", paymentRequired),
  });
  return { valid: v.valid, reason: v.reason, ...(v.reason ? { detail: OFFER_REASON_TEXT[v.reason] || null } : {}), kid: v.kid ?? null, record: v.record ?? null, checks: v.checks ?? null };
}

// Signed offers by (method, PAYMENT-REQUIRED value): { jws, renewAt }. The
// key is the SHA-256 of the pair (32 bytes), never the header value itself,
// so a full cache of large 402 headers keeps only its signatures.
const cache = new Map();
const cacheKey = (method, headerValue) => createHash("sha256").update(`${method}\n${headerValue}`).digest("base64");
/** Tests only: the cache's keys. */
export function __offerCacheKeysForTests() { return [...cache.keys()]; }
const counts = { hits: 0, signed: 0, skipped: 0, failed: 0, withheld: 0 };
/** Counts for the operator view and the perf check; never a key. */
export function offerSigningCounts() { return { ...counts, cached: cache.size }; }

/**
 * The signed offer for a 402's PAYMENT-REQUIRED header value, from the cache
 * or signed now. Null when signing is off, the value does not decode, or it
 * names no accept. Never throws.
 */
export function signedOfferFor(method, headerValue, { iss = null, now = Date.now(), signer = offerKeys().signer } = {}) {
  if (!signer || typeof headerValue !== "string" || !headerValue) return null;
  const key = cacheKey(method, headerValue);
  const hit = cache.get(key);
  if (hit && now < hit.renewAt) { counts.hits++; return hit.jws; }
  try {
    const paymentRequired = JSON.parse(Buffer.from(headerValue, "base64").toString("utf8"));
    const ttlSeconds = offerTtlSeconds();
    const record = buildOfferRecord({ iss, method, paymentRequired, now, ttlSeconds });
    if (!record) { counts.skipped++; return null; }
    const jws = signOffer(record, signer);
    if (jws.length > OFFER_MAX_BYTES) { counts.skipped++; return null; }
    if (hit) cache.delete(key);
    else if (cache.size >= OFFER_CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, { jws, renewAt: now + (ttlSeconds * 1000) / 2 });
    counts.signed++;
    return jws;
  } catch { counts.failed++; return null; }
}

/**
 * Adds `Agent402-Offer` to a 402 that carries PAYMENT-REQUIRED. Mounted after
 * the compact-header middleware, so it reads the full offer before that one
 * shortens the header. Additive: a failure here leaves the 402 as it was.
 */
export function offerSignerMiddleware({ iss = null } = {}) {
  mounted = true;
  return function offerSigner(req, res, next) {
    const origWriteHead = res.writeHead;
    res.writeHead = function offerWriteHead(...args) {
      try {
        if (res.statusCode === 402 && !res.headersSent) {
          const offered = res.getHeader("PAYMENT-REQUIRED");
          const jws = signedOfferFor(req.method, offered, { iss });
          if (jws && headerBytes(offered) + headerBytes(res.getHeader("WWW-Authenticate")) + jws.length <= OFFER_402_HEADER_BUDGET_BYTES) res.setHeader(OFFER_HEADER, jws);
          else if (jws) counts.withheld++;
        }
      } catch { /* additive only */ }
      return origWriteHead.apply(this, args);
    };
    next();
  };
}
