// verifyReceipt(): check an Agent402-Receipt header (a compact JWS, EdDSA
// over Ed25519) against the server's published keys, offline once the keys
// are in hand. Optional: the client never calls it on its own.
import { createHash, createPublicKey, verify as edVerify } from "node:crypto";
import { MAX_VALIDITY_SECONDS } from "./known-assets.js";

export const RECEIPT_HEADER = "Agent402-Receipt";
export const RECEIPT_KEYS_PATH = "/.well-known/agent402-receipt-key.json";
const TYP = "agent402-receipt+jws";

/** sha256 hex of "<METHOD> <path>[?query]\n" + JSON.stringify(body) (no body: "-"). */
export function receiptRequestDigest(method, pathWithQuery, body) {
  const h = createHash("sha256").update(`${String(method || "").toUpperCase()} ${String(pathWithQuery || "")}\n`);
  if (body instanceof Uint8Array) h.update(body);
  else if (body && typeof body === "object" && Object.keys(body).length) h.update(JSON.stringify(body));
  else if (typeof body === "string" && body) h.update(body);
  else h.update("-");
  return h.digest("hex");
}

// The keys as a list, from any of the shapes a caller holds them in: the
// `keys` array of the published key document, that document itself, or the
// pin file agent402-receipt-verify writes (both carry the array as `keys`).
// Anything else is null: no keys given.
const keysOf = (keys) => (Array.isArray(keys) ? keys : keys && typeof keys === "object" && Array.isArray(keys.keys) ? keys.keys : null);

/**
 * @param {string} receipt  the Agent402-Receipt header value
 * @param {object} [opts]
 * @param {Array|object} [opts.keys]  the `keys` of the published key document, or the document or pin file that holds them
 * @param {string} [opts.baseUrl]   fetch the key document from here when `keys` is absent
 * @param {Function} [opts.fetchImpl]
 * @param {string|Uint8Array} [opts.body]  the answer bytes, checked against responseSha256
 * @param {{method:string,path:string,body?:any}} [opts.request]  checked against requestSha256
 * @returns {Promise<{valid:boolean, reason:string|null, kid?:string, record?:object}>}
 */
export async function verifyReceipt(receipt, opts = {}) {
  // null in place of the options is read as none given.
  let { keys = null, baseUrl = "https://agent402.tools", fetchImpl = globalThis.fetch, body, request } = opts ?? {};
  // Keys given in a shape that holds none are no keys at all, never a reason to fetch.
  keys = keys == null ? null : keysOf(keys) || [];
  const no = (reason, extra = {}) => ({ valid: false, reason, ...extra });
  if (typeof receipt !== "string") return no("not_a_receipt");
  // One receipt, one text: each part must be exactly what encoding its bytes
  // gives (no padding, no unused bits set), with nothing around it.
  const parts = receipt.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p) || Buffer.from(p, "base64url").toString("base64url") !== p)) return no("not_a_compact_jws");
  let head, record;
  try { head = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); record = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); } catch { return no("unreadable"); }
  if (!head || head.alg !== "EdDSA" || head.typ !== TYP || typeof head.kid !== "string") return no("unexpected_header");
  if (!keys) {
    let base = String(baseUrl);
    while (base.endsWith("/")) base = base.slice(0, -1);
    const r = await fetchImpl(`${base}${RECEIPT_KEYS_PATH}`);
    if (!r.ok) return no("keys_unavailable", { kid: head.kid, record });
    keys = keysOf((await r.json())?.keys) || [];
  }
  const key = keys.find((k) => k && k.kid === head.kid && (k.crv == null || k.crv === "Ed25519") && typeof k.x === "string");
  if (!key) return no("unknown_kid", { kid: head.kid, record });
  let ok = false;
  try { ok = edVerify(null, Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.x }, format: "jwk" }), Buffer.from(parts[2], "base64url")); } catch { ok = false; }
  if (!ok) return no("bad_signature", { kid: head.kid, record });
  const iat = Date.parse(record?.iat);
  if (!Number.isFinite(iat) || (key.validFrom && iat < Date.parse(key.validFrom)) || (key.validUntil && iat >= Date.parse(key.validUntil))) return no("key_not_valid_at_issue", { kid: head.kid, record });
  if (body != null) {
    const digest = createHash("sha256").update(typeof body === "string" ? Buffer.from(body, "utf8") : body).digest("hex");
    if (digest !== record.responseSha256) return no("response_mismatch", { kid: head.kid, record });
  }
  if (request && receiptRequestDigest(request.method, request.path, request.body) !== record.requestSha256) return no("request_mismatch", { kid: head.kid, record });
  return { valid: true, reason: null, kid: head.kid, record };
}

// One sentence per reason verifyReceiptInclusion answers: the sentences of the
// agent402-receipt-verify package, with "keys given" where that package says "pinned keys".
const INCLUSION_DETAILS = Object.freeze({
  keys_required: "No usable keys were given. Pass the keys you saved from /.well-known/agent402-receipt-key.json; this check never fetches them.",
  not_a_receipt: "The value is not a receipt string of a usable length.",
  not_a_compact_jws: "The value is not a compact JWS as issued: three base64url parts joined by dots, with no padding, no spaces and nothing changed in how it is written.",
  unreadable: "The header or the payload does not decode as JSON.",
  unexpected_header: "The protected header is not an Agent402 receipt header (alg EdDSA, typ agent402-receipt+jws, a kid).",
  unknown_kid: "The receipt names a key id the keys given do not hold.",
  bad_signature: "The signature does not verify under the pinned key the receipt names.",
  key_not_valid_at_issue: "The key was not valid at the time the receipt says it was issued.",
  response_mismatch: "The answer given does not match the answer digest the receipt signs.",
  request_mismatch: "The request given does not match the request digest the receipt signs.",
  proof_unreadable: "The proof is not a receipt log proof: it needs a day, an index and 22 sibling hashes.",
  root_missing: "No root was given. Read the day's root from the repository entry or the chain and pass it in.",
  root_mismatch: "The proof does not lead from this receipt to the root given.",
  day_before_issue: "The proof is for a day before the receipt was issued.",
});

/**
 * Check a receipt and its place in the server's daily receipt log with no
 * request to the server, on any day after you saved the proof: the signature
 * against keys you saved earlier, then the inclusion proof against the day's
 * root you read yourself (from the repository entry or the chain). `keys` is
 * required here: this function never fetches. Rules, H = SHA-256: leaf =
 * H(0x00 || "agent402-receipt-log/v1/leaf" || 0x00 || day || H(receipt)),
 * node = H(0x01 || left || right), a proof is a place (index) and exactly 22
 * siblings, bottom up, the sibling on the left at step k when bit k of the
 * index is 1, and day root = H(0x03 || "agent402-receipt-log/v1/day" || 0x00
 * || day || the last hash).
 * @param {string} receipt
 * @param {object} opts
 * @param {Array|object} opts.keys  the `keys` of the key document you saved, or the document or pin file that holds them
 * @param {{v:number,day:string,index:number,siblings:string[]}} opts.proof  the `proof` of POST /api/receipt-log/proof
 * @param {string} opts.root    the day's root, 64 hex characters
 * @returns {Promise<{valid:boolean, reason:string|null, detail:string|null, kid?:string, record?:object, day?:string, root?:string}>}
 */
export async function verifyReceiptInclusion(receipt, opts = {}) {
  const { proof, root, body, request } = opts ?? {};
  const keys = keysOf(opts?.keys);
  const detailOf = (reason) => INCLUSION_DETAILS[reason] ?? null;
  if (!keys || !keys.length) return { valid: false, reason: "keys_required", detail: detailOf("keys_required") };
  const v = await verifyReceipt(receipt, { keys, body, request });
  if (!v.valid) return { ...v, detail: detailOf(v.reason) };
  const no = (reason) => ({ valid: false, reason, detail: detailOf(reason), kid: v.kid, record: v.record });
  const hex = /^[0-9a-f]{64}$/, DEPTH = 22;
  const dayOk = (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(Date.parse(`${d}T00:00:00.000Z`) || 0).toISOString().slice(0, 10) === d;
  if (!proof || typeof proof !== "object" || proof.v !== 1 || !dayOk(proof.day) || !Number.isSafeInteger(proof.index) || proof.index < 0 || proof.index >= 2 ** DEPTH
    || !Array.isArray(proof.siblings) || proof.siblings.length !== DEPTH || proof.siblings.some((x) => typeof x !== "string" || !hex.test(x))) return no("proof_unreadable");
  const want = String(root ?? "").trim().toLowerCase().replace(/^0x/, "");
  if (!hex.test(want)) return no("root_missing");
  const sha = (...parts) => { const h = createHash("sha256"); for (const p of parts) h.update(p); return h.digest(); };
  const zero = Buffer.from([0]), one = Buffer.from([1]), day = Buffer.from(proof.day, "ascii");
  let hash = sha(zero, "agent402-receipt-log/v1/leaf", zero, day, sha(Buffer.from(receipt, "ascii")));
  for (let k = 0; k < DEPTH; k++) {
    const sib = Buffer.from(proof.siblings[k], "hex");
    hash = Math.floor(proof.index / 2 ** k) % 2 === 1 ? sha(one, sib, hash) : sha(one, hash, sib);
  }
  if (sha(Buffer.from([3]), "agent402-receipt-log/v1/day", zero, day, hash).toString("hex") !== want) return no("root_mismatch");
  if (proof.day < new Date(Date.parse(v.record.iat)).toISOString().slice(0, 10)) return no("day_before_issue");
  return { valid: true, reason: null, detail: null, kid: v.kid, record: v.record, day: proof.day, root: want };
}

/** The tag of the server-sent comment line that carries a streamed answer's
 *  receipt. An event-stream parser skips a comment, so the line reaches no
 *  event handler; keep the raw bytes to check it. */
export const RECEIPT_SSE_COMMENT = "agent402-receipt";
const SSE_FRAME_HEAD = `\n: ${RECEIPT_SSE_COMMENT} `;

/**
 * Split a streamed (text/event-stream) answer, as received, into the bytes
 * its receipt covers and the receipt: the server ends a settled stream with
 * the comment line "\n: agent402-receipt <receipt>\n" after the last byte the
 * receipt's responseSha256 digests.
 * @param {string|Uint8Array} streamed  every byte of the answer, in order
 * @returns {{ body: Uint8Array, receipt: string|null }}
 */
export function splitStreamedReceipt(streamed) {
  const buf = typeof streamed === "string" ? Buffer.from(streamed, "utf8") : Buffer.from(streamed ?? []);
  const at = buf.lastIndexOf(SSE_FRAME_HEAD);
  if (at < 0) return { body: buf, receipt: null };
  const m = /^([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\n$/.exec(buf.subarray(at + Buffer.byteLength(SSE_FRAME_HEAD)).toString("utf8"));
  return m ? { body: buf.subarray(0, at), receipt: m[1] } : { body: buf, receipt: null };
}

/**
 * Check the receipt that ends a streamed answer against the bytes streamed
 * before it. Same options as verifyReceipt (keys, baseUrl, request).
 * @returns {Promise<{valid:boolean, reason:string|null, kid?:string, record?:object}>}
 */
export async function verifyStreamedReceipt(streamed, opts = {}) {
  const { body, receipt } = splitStreamedReceipt(streamed);
  if (!receipt) return { valid: false, reason: "no_stream_receipt" };
  return verifyReceipt(receipt, { ...(opts ?? {}), body });
}

// verifyOffer(): check a signed offer (a 402 body's `signedOffer`: a compact
// JWS, EdDSA over Ed25519, typ agent402-offer+jws) against the server's
// published OFFER keys, a key set of their own, offline once the keys are in
// hand. Same key rules as verifyReceipt. Optional: the client never calls it
// on its own.
// Kept for code that imports it; a 402 carries its offer in the body (`signedOffer`).
export const OFFER_HEADER = "Agent402-Offer";
export const OFFER_KEYS_PATH = "/.well-known/agent402-offer-jwks.json";
const OFFER_TYP = "agent402-offer+jws";
const OFFER_MAX_CHARS = 4096;
const OFFER_ACCEPTS_MAX = 64;
const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));

/** The digest an offer lists for one accept: 16 bytes (base64url) of sha256
 *  over scheme "\n" network "\n" asset "\n" payTo "\n" amount. */
export function offerAcceptDigest(accept) {
  const a = accept && typeof accept === "object" ? accept : {};
  const canonical = [str(a.scheme), str(a.network), str(a.asset), str(a.payTo), str(a.amount ?? a.maxAmountRequired)].join("\n");
  return createHash("sha256").update(canonical, "utf8").digest().subarray(0, 16).toString("base64url");
}
// An accept whose amount and v1 maxAmountRequired are both present and differ:
// the digest reads amount, a v1 payer pays maxAmountRequired, so it never verifies.
const offerAmountsDisagree = (accept) => {
  const a = accept && typeof accept === "object" ? accept : {};
  return a.amount != null && a.maxAmountRequired != null && str(a.amount) !== str(a.maxAmountRequired);
};
// The longest payment window (maxTimeoutSeconds) an offer check admits: a
// day, the ceiling the buyer client signs under (MAX_VALIDITY_SECONDS), or a
// week and an hour for a Circle Gateway batched accept (GatewayWalletBatched).
// The digest does not cover the window, so an offer that also signs it per
// accept (the record's optional maxTimeoutSeconds list, index-aligned with
// accepts) holds each accept to the window it was quoted with.
const OFFER_MAX_TIMEOUT_SECONDS = MAX_VALIDITY_SECONDS;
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
    const d = offerAcceptDigest(a);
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
 * @param {string} offer  a 402 body's signedOffer value
 * @param {object} [opts]
 * @param {Array}  [opts.keys]      the `keys` of the published offer key set
 * @param {string} [opts.baseUrl]   fetch the key set from here when `keys` is absent
 * @param {Function} [opts.fetchImpl]
 * @param {string} [opts.method]    checked against the signed method
 * @param {string} [opts.resource]  checked against the signed resource
 * @param {object} [opts.accept]    the accept about to be paid: it must be one the offer lists
 * @param {object} [opts.paymentRequired]  the decoded PAYMENT-REQUIRED: it must name a resource, and that resource and every accept must match
 * An accept whose amount and maxAmountRequired both appear and differ is refused (amount_fields_disagree).
 * @param {number} [opts.now]  ms; [opts.clockSkewSeconds] default 30
 * @returns {Promise<{valid:boolean, reason:string|null, kid?:string, record?:object, checks?:object}>}
 */
export async function verifyOffer(offer, opts = {}) {
  let { keys = null, baseUrl = "https://agent402.tools", fetchImpl = globalThis.fetch, method, resource, accept, paymentRequired, now = Date.now(), clockSkewSeconds = 30 } = opts ?? {};
  const no = (reason, extra = {}) => ({ valid: false, reason, ...extra });
  if (typeof offer !== "string" || !offer || offer.length > OFFER_MAX_CHARS) return no("not_an_offer");
  const parts = offer.trim().split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return no("not_a_compact_jws");
  let head, record;
  try { head = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); record = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); } catch { return no("unreadable"); }
  if (!head || head.alg !== "EdDSA" || head.typ !== OFFER_TYP || typeof head.kid !== "string") return no("unexpected_header");
  if (!record || typeof record !== "object" || Array.isArray(record) || record.v !== 1 || !Array.isArray(record.accepts) || !Number.isInteger(record.iat) || !Number.isInteger(record.exp) || !signedTimeoutsReadable(record)) return no("unexpected_record", { kid: head.kid });
  if (!keys) {
    let base = String(baseUrl);
    while (base.endsWith("/")) base = base.slice(0, -1);
    const r = await fetchImpl(`${base}${OFFER_KEYS_PATH}`);
    if (!r.ok) return no("keys_unavailable", { kid: head.kid, record });
    keys = (await r.json())?.keys || [];
  }
  const key = (Array.isArray(keys) ? keys : []).find((k) => k && k.kid === head.kid && (k.crv == null || k.crv === "Ed25519") && typeof k.x === "string");
  if (!key) return no("unknown_kid", { kid: head.kid, record });
  let ok = false;
  try { ok = edVerify(null, Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.x }, format: "jwk" }), Buffer.from(parts[2], "base64url")); } catch { ok = false; }
  if (!ok) return no("bad_signature", { kid: head.kid, record });
  const issued = record.iat * 1000;
  const checks = { signature: true, keyValidAtIssue: (!key.validFrom || issued >= Date.parse(key.validFrom)) && (!key.validUntil || issued < Date.parse(key.validUntil)) };
  const fail = (reason) => no(reason, { kid: head.kid, record, checks });
  if (!checks.keyValidAtIssue) return fail("key_not_valid_at_issue");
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
    checks.accept = listed.has(offerAcceptDigest(accept)); if (!checks.accept) return fail("accept_not_in_offer");
    const late = offerTimeoutProblem(accept, record);
    if (late) { checks.accept = false; return fail(late); }
  }
  if (pr) {
    const all = Array.isArray(pr.accepts) ? pr.accepts : [];
    if (all.some(offerAmountsDisagree)) { checks.accepts = false; return fail("amount_fields_disagree"); }
    checks.accepts = all.length > 0 && all.length <= OFFER_ACCEPTS_MAX && all.every((a) => listed.has(offerAcceptDigest(a)));
    if (!checks.accepts) return fail("accept_not_in_offer");
    const inOrder = all.length === record.accepts.length && all.every((a, i) => offerAcceptDigest(a) === record.accepts[i]);
    const late = all.map((a, i) => offerTimeoutProblem(a, record, inOrder ? i : null)).find(Boolean);
    if (late) { checks.accepts = false; return fail(late); }
  }
  return { valid: true, reason: null, kid: head.kid, record, checks };
}
