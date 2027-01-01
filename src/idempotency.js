// Opt-in idempotency for catalog routes, mounted by src/server.js right after
// the credits gate and before the paywall. Lives here so its tests drive the
// same code the server runs (scripts/test-idempotency-inflight.js).
import { markPaymentRefusal } from "./refusal-mark.js";
import { createHash } from "node:crypto";
import { bodyDigestOf, bodyDigestAsSentOf, bodyHasInput, readEarlierUploadDigest } from "./body-digest.js";
import { creditsRefusalOf } from "./credits-refusal.js";
import { paymentHeaderOf, tempoPullCredentialOf, paymentIdentifierOf, paymentNonceIdentityOf } from "./payer.js";
import { IDEM_MAX_BODY_BYTES, IDEM_INLINE_MAX_BYTES, KEPT_ANSWER_HEADER, KEPT_ANSWER_VALUE } from "./idempotency-limits.js";
import { createIdempotencyStore, IDEM_TTL_MS, INFLIGHT_RENEW_MS, INFLIGHT_MAX_MS } from "./idempotency-store.js";
import { withLargeAnswers, isLargeBusy, answerFieldsOf, sendAnswer } from "./idempotency-large.js";
import { onResponseEnd } from "./hangup-settlement.js";
import { allowanceServed } from "./allowance-state.js";
import { isX402McpRequest } from "./mcp-x402-routes.js";
import { loopbackGrantOf } from "./mcp-loopback.js";
import { MAX_SETTLED_VALIDITY_HOLD_MS, paymentReplayKey } from "./replay-guard.js";
import { decodePaymentHeader } from "./payment-header.js";
import { base64BytesOf } from "./base64-bytes.js";
import { SETTLE_FIRST_MAX_RESENDS, resendRanNothing } from "./settle-first.js";
import { responseOn, responseOnce } from "./response-events.js";
import { provenCallerKeysOf } from "./dispatch-caller.js";
import { FILE_SUFFIX, NOTE_SUFFIX, fileOf, noteOf, keepFile, sendKeptFile, fileFieldsOf, noteFor, putNote, notKeptAnswer } from "./idempotency-files.js";

// A stored answer is the body as served, or, when it was charged but never
// delivered (the buyer left while the payment settled), the body under this
// marker with the charge the server booked for it, so the replay can name it.
const STORED = "__a402Stored";
// It also carries the answer's own headers a replay must repeat (KEPT_HEADERS),
// when the answer had any.
// The most bytes kept for one request. A connector grant's call (the hosted
// connector paying from credits, src/mcp-oauth.js) keeps the inline bound
// only: the connector books an answer its caller never received as owed
// unless the store keeps it within that bound (src/mcp-http.js), so a larger
// one is never also replayed free. Every other call keeps up to the replay
// bound, past the inline bound by reference (src/idempotency-large.js).
const keptMaxOf = (req) => (loopbackGrantOf(req) ? IDEM_INLINE_MAX_BYTES : IDEM_MAX_BODY_BYTES);
const wrapStored = (body, charged, headers = null) => ({ [STORED]: 1, body, charged, ...(headers ? { headers } : {}) });
const unwrapStored = (hit) => (hit && typeof hit === "object" && !Array.isArray(hit) && hit[STORED] === 1 ? { body: hit.body, charged: hit.charged || null, headers: hit.headers && typeof hit.headers === "object" ? hit.headers : null } : { body: hit, charged: null, headers: null });
// Headers that describe the answer itself (the model that spoke it,
// src/speech-served.js; the signed receipt over it, src/receipt-signing.js),
// kept with it so a replay says the same.
const RECEIPT = "Agent402-Receipt";
const KEPT_HEADERS = Object.freeze(["X-Agent402-Model", "X-Agent402-Model-Fallback", RECEIPT]);
const KEPT_HEADER_MAX = 200, KEPT_RECEIPT_MAX = 8_000;
const keptHeadersFrom = (get) => {
  const out = {};
  for (const h of KEPT_HEADERS) { const v = get(h); if (typeof v === "string" && v && v.length <= (h === RECEIPT ? KEPT_RECEIPT_MAX : KEPT_HEADER_MAX)) out[h] = v; }
  return Object.keys(out).length ? out : null;
};
const keptHeadersOf = (res) => keptHeadersFrom((h) => res.getHeader(h));
/** A stored form's size, with its answer serialized once: `text` is the
 *  answer's JSON and `part` where the answer sits in the stored form (the
 *  large store keeps that text as the file's bytes). bytes 0: not serializable. */
const measureStored = (stored) => {
  try {
    const wrapped = Boolean(stored && typeof stored === "object" && !Array.isArray(stored) && stored[STORED] === 1);
    const text = JSON.stringify(wrapped ? stored.body : stored);
    if (typeof text !== "string") return { bytes: 0, text: null, part: [] };
    const rest = wrapped ? Buffer.byteLength(JSON.stringify({ ...stored, body: null }), "utf8") : 0;
    return { bytes: Buffer.byteLength(text, "utf8") + rest, text, part: wrapped ? ["body"] : [] };
  } catch { return { bytes: 0, text: null, part: [] }; }
};
/** What the store keeps for an answer: the body as served, or wrapped with
 *  its charge and kept headers when it has either. */
// Remove what a key keeps: the large store's own drop (its file and
// reference too), else a write that expires at once in every layer.
const dropKept = async (store, key) => {
  if (typeof store.drop === "function") return store.drop(key);
  return store.set(key, null, 4, { ttlMs: 1 });
};
const storedFormOf = (body, charged, keptHeaders) => (charged || keptHeaders ? wrapStored(body, charged || null, keptHeaders) : body);
/**
 * The bytes the store measures, against its bound, for an answer whose body
 * is `body` and whose response headers `getHeader` reads (a fetch Response's
 * `headers.get`, or `res.getHeader`), with no charge booked: the measure the
 * hosted connector holds a grant's answer to when it decides the answer is
 * kept for a replay (src/mcp-http.js). 0 when it cannot be serialized.
 */
export function keptAnswerBytes(body, getHeader = () => null) {
  // measureStored itself, the measure commit() holds the answer to, so the two never differ.
  try { return measureStored(storedFormOf(body, null, keptHeadersFrom(getHeader))).bytes; } catch { return 0; }
}

// THE SAME PAYMENT AFTER AN UNCONFIRMED SETTLE. A payment whose settle chain
// ended on an answer that does not show whether the transfer was sent is
// answered 402 settlement-unconfirmed (src/payments.js markUnconfirmedStop),
// and its authorization stays claimed while the transfer may still land
// (src/settlement-claims.js). Sent again, it used to run the handler again
// and then meet that claim at settle (duplicate_authorization), which the
// settle breaker reads as the buyer's fault. That answer is kept here under
// the payment's identity (any route or body: one authorization is one
// payment): for an EVM payment its network, signed payer and nonce
// (paymentNonceIdentityOf), so the same authorization re-encoded or naming
// another `resource` is the same payment; for any other rail the identity the
// replay guard reads from what its chain consumes (paymentReplayKey), else
// the credential text. It is stored with a digest of the payer's signature
// (unconfirmedSignatureOf), and the same payment sent again under that
// signature gets it back before the
// paywall: no handler run, no verify, no settle, nothing counted against the
// wallet. Kept until the authorization's validBefore (past it the
// authorization can no longer move money, and a new one is safe) plus a
// minute, at least a minute, at most MAX_SETTLED_VALIDITY_HOLD_MS (30 days);
// a payment that names no validBefore (Solana, Stellar, Algorand), a day.
//
// A payment cut at its network's settle deadline (src/settle-deadlines.js)
// also keeps the route's own answer beside it, when that answer replays (the
// server's implicitReplay rule: no lasting effect, no identity binding, not
// streamed) and fits. The same payment sent again is then asked of
// onCappedResend first: once the chain proves its transfer landed it is
// served that answer (its debt, if one was booked, voided first); until then,
// and whenever the check cannot say, the kept 402.
const UNCONFIRMED = "__a402Unconfirmed";
// What the settle deadlines leave on a request they cut (src/settle-deadlines.js CAPPED).
const CAPPED = Symbol.for("agent402.settleCapped");
const UNCONFIRMED_MIN_MS = 60_000;
const UNCONFIRMED_NO_EXPIRY_MS = 24 * 3600_000;
// A header field read as text: a string as is, a number as its digits,
// anything else (an object, including one whose own toString or valueOf is
// not a function, which String() throws on) as "". Every parse of a payment
// below reads a field through this, so a malformed header is a payment with
// no identity (the normal path and its 402), never a thrown error.
const textOf = (v) => (typeof v === "string" ? v : typeof v === "number" || typeof v === "bigint" ? String(v) : "");
/** How long an unconfirmed answer is kept for an authorization whose
 *  validBefore is `validBefore` (unix seconds; none or unreadable reads as a
 *  payment that names no validBefore). */
export function unconfirmedReplayMs(validBefore, now = Date.now()) {
  const t = textOf(validBefore).trim();
  const vb = t === "" ? NaN : Number(t);
  if (!Number.isFinite(vb) || vb <= 0) return UNCONFIRMED_NO_EXPIRY_MS;
  return Math.min(MAX_SETTLED_VALIDITY_HOLD_MS, Math.max(UNCONFIRMED_MIN_MS, vb * 1000 - now + UNCONFIRMED_MIN_MS));
}
/** The key an unconfirmed answer is kept under for this request's payment.
 *  `asSent`: the key it was kept under before a Permit2 nonce had one form
 *  (its zeros as the payer wrote them), read until those records expire and
 *  never written new; the same key when the nonce is already in that form. */
export function unconfirmedKeyOf(req, cred, { asSent = false } = {}) {
  let id = null;
  try {
    const n = paymentNonceIdentityOf(req);
    if (n && typeof n.network === "string" && typeof n.from === "string" && typeof n.nonce === "string") id = `nonce\n${n.network}\n${n.from}\n${asSent && n.nonceAsSent || n.nonce}`;
    else {
      let k = null;
      try { k = paymentReplayKey(req); } catch { k = null; }
      // "<kind>:<identity>:<legacy>": the identity half is what the chain
      // consumes; a raw-credential key ("c:") is the text itself.
      if (typeof k === "string" && !k.startsWith("c:")) id = `replay\n${k.split(":").slice(0, 2).join(":")}`;
    }
  } catch { id = null; }
  return createHash("sha256").update(`unconfirmed-settle\n${id || `cred\n${textOf(cred)}`}`).digest("hex");
}
// THE SAME PAYMENT AFTER A FAILED SETTLE-FIRST RUN. A payment settled before
// its run (src/settle-first.js) whose run then failed, or whose answer was
// not delivered, is owed back (the refund ledger, class settle-first-failed).
// The failure says the same payment may be sent again (`retry:
// "same-payment"`): a CREDIT is kept here under the payment's identity (as
// for an unconfirmed answer, above) AND the route it paid for, bound to the
// payer's signature digest, for CREDIT_TTL_MS; the digest of the body it paid
// for is kept INSIDE the record, so a request carrying a payment header has
// its body hashed only when a credit is stored for that payment (a large body
// with a payment that holds none is never read here). The same request sent
// again with that payment is run once more WITHOUT any settlement (the
// payment is already taken): the server voids the debt before the run
// (onSettledFirstResend: a hold the refund run cannot claim past), restores
// it if the run fails again, and keeps it void when the answer is served, so
// a buyer is served once and never both served and refunded. A copy sent
// while one runs is told to wait (409). A served credit is spent here.
const CREDIT = "__a402SettledFirstCredit";
// THE SAME CALL UNDER A FRESH PAYMENT. A stock x402 client signs a new
// authorization every time it is called, so a buyer that lost an answer and
// called again with the same Idempotency-Key used to miss the binding above
// (another credential, another key) and pay twice. So a keyed call whose
// payment proves its payer before anything is charged (`ownerOf`, from the
// server: a signature over an exact payment to this server that recovers to
// its own payer, still valid, and held by the replay guard neither in flight
// nor consumed, since a settled one is public on chain) also has an OWNER
// key: that payer, the buyer's key, the route and the body. Its claim is held
// beside the call's own, so a retry sent while the first copy runs is told to
// wait; and a small POINTER is kept there to the stored answer, or to the
// unconfirmed 402 of a payment that may still land. A retry that proves the
// same payer gets what the pointer names: no run, and its new payment is
// never settled. Nothing is ever read on a name alone: a header that proves
// no payer (another rail, a contract wallet, a Permit2 payment, a used
// authorization) has no owner key and keeps the exact-credential rule only.
const POINTER = "__a402OwnerPointer";
// While a deploy hands over, a container of the version before may get the
// repeat of a call this one answered. It names a body by its fields as sent,
// so for this long after a start an inline answer, its claim and its pointer
// are also kept under that name.
export const HANDOVER_MS = 20 * 60_000;
const handingOver = () => process.uptime() * 1000 < HANDOVER_MS;
// Keys our own packages made before the rule above existed: "a402-" (the
// JavaScript client before 0.15.4), "a402lcpy-" and "a402gamepy-" (the Python
// packages) and "a402lc-", "a402aisdk-", "a402oa-", "a402adk-" (the framework
// adapters), each with 24 hex digits. The first three name the client (or
// nothing but the call) and the input, never the purchase: a caller who turned
// that package's cache off to buy a fresh answer sends the same key again. So
// such a key has no owner key: installed copies buy as they always did, and
// keep the exact-credential rule. A package whose keys mean one purchase
// opts in with another form ("a402v2-", "a402lcpy2-", "a402gamepy2-").
const OLD_PACKAGE_KEY = /^a402[a-z]*-[0-9a-f]{24}$/;
export const CREDIT_TTL_MS = 24 * 3600_000;
/** The body a settle-first credit is bound to: kept in the credit's record
 *  and compared with a resend's ("-" for none, "?" for one that cannot be read). */
export function settledFirstCreditBodyOf(req) {
  try { return req.body && typeof req.body === "object" && bodyHasInput(req.body) ? bodyDigestOf(req) : "-"; } catch { return "?"; }
}
/** Whether a credit's record names this request's body (one written before
 *  fields were read in sorted order names it as it was sent). */
const creditBodyMatches = (body, req) => {
  if (typeof body !== "string") return false;
  if (body === settledFirstCreditBodyOf(req)) return true;
  try { return Boolean(req.body && typeof req.body === "object" && bodyHasInput(req.body)) && body === bodyDigestAsSentOf(req); } catch { return false; }
};
/** The key a settle-first credit is kept under for this request's payment and
 *  route (its body is bound inside the record: settledFirstCreditBodyOf). */
export function settledFirstCreditKeyOf(req, cred, { asSent = false } = {}) {
  let id = null;
  try {
    const n = paymentNonceIdentityOf(req);
    if (n && typeof n.network === "string" && typeof n.from === "string" && typeof n.nonce === "string") id = `nonce\n${n.network}\n${n.from}\n${asSent && n.nonceAsSent || n.nonce}`;
    else {
      let k = null;
      try { k = paymentReplayKey(req); } catch { k = null; }
      if (typeof k === "string" && !k.startsWith("c:")) id = `replay\n${k.split(":").slice(0, 2).join(":")}`;
    }
  } catch { id = null; }
  const url = String(req.originalUrl || req.url || "");
  const qs = url.includes("?") ? `\n?${url.slice(url.indexOf("?") + 1)}` : "";
  const wire = isX402McpRequest(req) ? "x402-mcp " : "";
  return createHash("sha256").update(`settled-first-credit-v2\n${id || `cred\n${textOf(cred)}`}\n${wire}${req.method} ${req.path}${qs}`).digest("hex");
}

/** What binds a stored unconfirmed answer to the payer's own signature. The
 *  key above is the payment's identity, which anyone can name without the
 *  payer's key (a header with no valid signature naming its network, payer
 *  and nonce); the answer is replayed only to a header whose signature digest
 *  matches the one stored with it. An EVM payment: its signature (hex read
 *  in one case). A signed-transaction payment (Solana, Stellar, Algorand):
 *  the signed transaction bytes the chain consumes, decoded, so the same
 *  transaction re-encoded matches and one with other signatures does not.
 *  Anything else: its identity, or the credential text, which are themselves
 *  the whole signed payload. Null when no signature is named: never replayed. */
export function unconfirmedSignatureOf(req, cred) {
  try { return signatureDigestOf(req, cred); } catch { return null; }
}
function signatureDigestOf(req, cred) {
  const digest = (tag, v) => createHash("sha256").update(`${tag}\n`).update(v).digest("hex");
  let p = null;
  try { p = decodePaymentHeader(cred); } catch { p = null; }
  if (!p || typeof p !== "object") return textOf(cred) ? digest("cred", textOf(cred)) : null;
  const inner = p.payload && typeof p.payload === "object" ? p.payload : null;
  const sigOf = () => {
    const s = typeof inner?.signature === "string" ? inner.signature.trim() : "";
    if (!s) return null;
    return digest("sig", /^0x[0-9a-fA-F]+$/.test(s) ? s.toLowerCase() : s);
  };
  if (paymentNonceIdentityOf(req)) return sigOf();
  const accepted = p.accepted && typeof p.accepted === "object" ? p.accepted : null;
  const network = textOf(accepted?.network) || textOf(p.network) || textOf(inner?.network);
  if (inner && (network.startsWith("solana") || network.startsWith("stellar"))) {
    const bytes = base64BytesOf(inner.transaction);
    return bytes ? digest(`tx\n${network.split(":")[0]}`, bytes) : null;
  }
  if (inner && network.startsWith("algorand")) {
    const group = inner.paymentGroup;
    if (!Array.isArray(group) || !Number.isInteger(inner.paymentIndex)) return null;
    const bytes = base64BytesOf(group[inner.paymentIndex]);
    return bytes ? digest(`tx\nalgorand\n${inner.paymentIndex}`, bytes) : null;
  }
  const sig = sigOf();
  if (sig) return sig;
  let k = null;
  try { k = paymentReplayKey(req); } catch { k = null; }
  return typeof k === "string" && k ? digest("replay", k) : textOf(cred) ? digest("cred", textOf(cred)) : null;
}

/** Whether a re-sent x402 payment on `def`'s route may replay its first
 *  answer implicitly (src/server.js mounts it as `implicitReplay`): never on a
 *  route whose effect outlives the answer, never on an identity-bound route,
 *  never for a streamed call. The two predicates are the server's own. */
/** The credentials an Idempotency-Key binds to: an x402 payment (the MPP evm
 *  wire arrives translated into one), a prepaid credits key, a solved
 *  proof-of-work challenge. A Tempo or card credential is answered by its own
 *  gate's replay guard instead. Read by the conformance document. */
export const IDEMPOTENCY_CREDENTIALS = Object.freeze(["x402", "credits", "pow"]);

// A charge booked as owed AFTER its answer was stored (src/server.js
// recordHangupDebt; the hosted MCP connector's cut-off: the route wrote its
// settled 200 in full, so the answer was committed as delivered, and then the
// connector said it had stopped waiting). The request's middleware run
// registers how to restate its stored answer as charged-but-undelivered, so a
// resend of the same payment voids that debt before it is served, exactly as
// for a hang-up before the first byte: served once, never served and refunded.
const chargedLaterOf = new WeakMap(); // request -> (charged) => void
/** Restate this request's stored answer (if any) as charged under `charged`
 *  ({ tx, network, wire }); before the answer is stored, the charge rides the
 *  commit instead. No-op off a keyed request. */
export function noteChargedAfterServe(req, charged) {
  const fn = req && typeof req === "object" ? chargedLaterOf.get(req) : null;
  if (!fn || !charged || typeof charged !== "object" || typeof charged.tx !== "string" || !charged.tx) return false;
  try { return fn({ tx: charged.tx, network: charged.network ?? null, wire: charged.wire ?? null }) === true; } catch { return false; }
}

/** The note a debt's void carries when its stored answer is served on a resend. */
export const RESEND_SERVED_NOTE = "served on the resend of the same payment";

export function implicitReplayAllowed(def, req, { hasLastingEffect, isIdentityBound }) {
  return Boolean(def) && !hasLastingEffect(def.slug) && !isIdentityBound(def) && req?.body?.stream !== true;
}

/** What a resend of a charged-but-undelivered answer gets (src/server.js
 *  onReplay). Its debt is voided BEFORE the answer goes out, so a buyer is
 *  served once, never both served and refunded:
 *   - "serve": the void landed, or there is no row, or the row is already void;
 *   - "refunded": the refund run has claimed or paid the row (`row`);
 *   - "pending": the void did not land and the row still reads owed. The
 *     ledger write failed or is queued (a queued void lands later), so
 *     refusing as refunded would leave the buyer neither served nor repaid;
 *     the resend is asked to retry, and then reads whichever landed.
 *  voidOnClaim(tx) and rowOf(tx) are the ledger's voidOwedOnResend (a void
 *  that lands now or not at all, so a debt whose buyer never retries stays
 *  owed) and refundByEvidenceFresh; either may throw or answer a promise.
 *  A "serve" on a row that was already void hands the row back (`row`), so
 *  the caller can note that its answer went out. */
export async function chargedReplayVerdict(tx, { voidOnClaim, rowOf }) {
  let voided = false;
  try { voided = (await voidOnClaim(tx)) === true; } catch { voided = false; }
  if (voided) return { verdict: "serve", voided: true };
  let row = null;
  try { row = await rowOf(tx); } catch { row = null; }
  if (!row || row.status === "void") return { verdict: "serve", voided: false, ...(row ? { row } : {}) };
  if (row.status === "owed") return { verdict: "pending", row };
  return { verdict: "refunded", row };
}

/** isCatalogRoute(req): true for a priced catalog route. freeMode: dev/test boot with no paywall.
 *  implicitReplay(req): true when a re-sent x402 payment on this route may be
 *  answered from its first answer (the server excludes routes with a lasting
 *  effect and streamed calls); absent, no implicit key is derived.
 *  withhold(req, body): read for every stored answer before anything is decided
 *  or written for it; { status, body } is answered in its place, null serves it.
 *  onReplay(req, { implicit, key, charged }): awaited once per stored answer
 *  before it is served; `charged` names the charge ({ tx, network, wire }) when
 *  the stored answer was charged and never delivered (see below), else null.
 *  Resolving { serve: false, status, body, retryAfter? } answers that instead
 *  of the stored body (the charge was refunded, or its debt's void has not
 *  landed yet); any other result serves it. */
/** ownerOf(req): awaited for a call that names its own Idempotency-Key and
 *  carries an x402 payment; the payer that payment proves (a string), or null
 *  (THE SAME CALL UNDER A FRESH PAYMENT, above). Absent, only the exact
 *  credential replays. */
/** settledFirstCredit(req, status): what a credit for this request's payment
 *  holds ({ tx, network, wire, note, receipt }) when its payment was settled
 *  before its run and the run ended with `status` (>= 400, or 499 for an
 *  answer not delivered); else null. onSettledFirstResend(req, credit):
 *  awaited when the same payment is sent again; resolves { serve: true } to
 *  run it (the server marked the request), or { serve: false, status, body,
 *  retryAfter? } to answer that instead. Both from the server. The credit
 *  passed carries `resends`: how many times the payment already ran again.
 *  settledFirstResendSpent(req, credit): the answer ({ status, body }) to a
 *  resend past SETTLE_FIRST_MAX_RESENDS (src/settle-first.js THE RESEND
 *  BOUND): nothing runs and nothing is charged. */
// keptMsOf(req, body): how long this answer is kept, in ms (null: the store's
// own time).
/** keepsFile(req): false for a call whose file is held elsewhere, on terms of
 *  its own (a run started from a page, a job): neither the file nor a note is
 *  written here. lostAnswer: { rowOf(req, res), book(row), standing(row) }: the debt a charged
 *  answer that was cut short and is not kept makes (null: none), and its booking
 *  on the refund ledger, once per `row.tx`. contact: where a buyer writes. */
export function createIdempotency({ keptMsOf = null, isCatalogRoute, freeMode = false, store = withLargeAnswers(createIdempotencyStore()), implicitReplay = null, withhold = null, onReplay = null, onCappedResend = null, settledFirstCredit = null, onCreditReader = null, onSettledFirstResend = null, settledFirstResendSpent = null, ownerOf = null, keepsFile = null, lostAnswer = null, contact = null }) {
  // Opt-in idempotency (safe retry for paid/proven calls). If a client sends an
  // `Idempotency-Key`, a successful gated call is cached keyed by that key + the
  // gate credential it presented (the x402 payment authorization or the
  // proof-of-work token — both single-use). A retry with the SAME Idempotency-Key
  // AND the SAME credential replays the stored result WITHOUT re-charging — so an
  // agent that paid but lost the response doesn't pay twice. Because the cache key
  // includes the credential (which only the original payer/solver holds), it can
  // never serve a paid result to a non-payer; requests without the header are
  // completely unaffected (default behavior, normal billing). Runs before the
  // paywall so a replay hit skips settlement.
  // The answers and the in-flight claims live in src/idempotency-store.js:
  // Redis when one is reachable (so a retry that lands on another container
  // still replays), else this process; an answer past the inline bound is
  // kept by reference in a private file (src/idempotency-large.js).
  // IDEM_MAX_BODY_BYTES lives in src/idempotency-limits.js (the tool pages
  // quote it); IDEM_TTL_MS in the store.
  void IDEM_TTL_MS;
  const idemHashKey = (req, { asSent = false, byPayment = false } = {}) => {
    // The x402 `payment-identifier` extension (declared on every route's 402) is
    // honoured as an ALIAS of the Idempotency-Key header under the SAME binding
    // rules below (exact credential + route + body) - so a stock x402 client that
    // attaches a payment id gets the paid-retry replay without knowing our
    // header. It is NOT a cross-authorization dedupe: the id is client-chosen
    // text on a payload nothing has verified yet at this point in the chain, so
    // only the exact original credential replays on this key; a fresh
    // authorization replays only when it proves the same payer (ownerKeyOf
    // below). Header wins when both are present.
    // `byPayment`: the key this payment alone names, whatever key rides along.
    let idem = byPayment ? null : req.header("idempotency-key") || paymentIdentifierOf(req);
    if (idem && idem.length > 256) return null;
    // IMPLICIT KEY (2026-10-23). A client that re-sends a request with the SAME
    // signed x402 payment (one EIP-3009 authorization, one nonce) after a
    // timeout was answered twice: the first copy settled and was served, the
    // second ran the handler again and its settlement reverted (nonce used),
    // so the buyer read a 402 for a call it had paid for and the settle
    // breaker counted a failure. The nonce is single-use on chain, so a
    // payment's identity (network, signed payer, nonce) names exactly one
    // call: with no explicit key it becomes the key, under the same binding
    // as an explicit one (this exact credential, route and body), so the
    // replay is served from the first answer with no handler run and no
    // settlement. A different body or route under the same nonce is a
    // different key and takes the normal path. Only an EVM payment has such
    // a nonce; a PoW token and a credits key never derive one (the token has
    // its own replay guard, a credits key is reusable, so a repeat is a new
    // call). Routes the server lists as excluded (a lasting effect, a stream)
    // keep their explicit-key behavior only.
    let implicit = false;
    if (!idem && typeof implicitReplay === "function" && implicitReplay(req)) {
      const id = paymentNonceIdentityOf(req);
      if (id) { idem = `nonce:${id.network}:${id.from}:${asSent && id.nonceAsSent || id.nonce}`; implicit = true; }
    }
    if (!idem) return null;
    // Must match @x402/express's OWN precedence exactly (payment-signature wins
    // when both are present, verified against node_modules/@x402/express) - the
    // credential that actually settles the payment is the only one allowed to
    // seed the cache key. Checking x-payment first let an attacker settle for
    // real via a valid Payment-Signature while binding the cache entry to a
    // SELF-CHOSEN, non-secret X-Payment string - any third party who later knew
    // that string (the payer can simply publish it) could replay the same
    // Idempotency-Key + that string + the same body and hit the cache BEFORE
    // the paywall middleware below ever runs, with no payment of their own.
    // A prepaid credits key is a credential too (it authorizes and debits the
    // call): bind its HASH so a credits buyer's retry replays the paid answer
    // instead of re-debiting, exactly like an x402 buyer's (audit 2026-08-26 -
    // the plugin README promised this and the server ignored the header).
    const creditsCred = /^Bearer a402_[A-Za-z0-9_-]{16,80}$/.test(String(req.headers?.authorization || ""))
      ? "credits:" + createHash("sha256").update(req.headers.authorization.slice(7)).digest("hex") : null;
    // A connector grant's call (src/mcp-oauth.js) carries no key: it binds to the
    // grant and the key id it spends, read only off the connector's own genuine
    // loopback, so no other grant or caller can name it.
    const grant = loopbackGrantOf(req);
    const creditsBound = grant ? "grant:" + createHash("sha256").update(JSON.stringify([grant.id, grant.keyId])).digest("hex") : creditsCred;
    // A credits-settled request binds to its key hash FIRST: the gate already
    // authorized it, and an unverified x-pow-solution riding alongside would
    // otherwise bind a paid entry to a public string anyone could replay.
    const x402Cred = paymentHeaderOf(req);
    const powCred = req.header("x-pow-solution");
    const cred = x402Cred || (req.creditsSettled === true ? creditsBound : null) || powCred || creditsBound;
    if (!cred) return null; // nothing to securely bind the key to → don't cache
    // Which presented credential the key is bound to, so the store step can
    // require that it is the one the gate actually verified.
    const kind = cred === x402Cred ? "x402" : cred === creditsBound ? "credits" : "pow";
    if (!IDEMPOTENCY_CREDENTIALS.includes(kind)) return null;
    // Bind to the exact route AND the request body, so the same key+credential
    // can't be used to retrieve a cached response from a different payload or
    // different endpoint. Body is hashed (not stored) so the key stays compact.
    const bodyHash = bodyHasInput(req.body) ? (asSent ? bodyDigestAsSentOf(req) : bodyDigestOf(req)) : "-";
    // A GET tool takes its input on the query string: bound too (as sent), so
    // a repeat with another input is a different call. Added only when there
    // is one, so a query-less key hashes exactly as before.
    const url = String(req.originalUrl || req.url || "");
    const qs = url.includes("?") ? `\n?${url.slice(url.indexOf("?") + 1)}` : "";
    // A connector x402 twin (src/mcp-x402-routes.js) runs on the tool's own
    // path but quotes another resource: bound apart, so one payment's answer
    // on one is never served as the other's.
    const wire = isX402McpRequest(req) ? "x402-mcp " : "";
    return { key: createHash("sha256").update(`${wire}${req.method} ${req.path}${qs}\n${idem}\n${cred}\n${bodyHash}`).digest("hex"), kind, implicit, idem };
  };
  // The call a request makes (its wire, route, query and body), so a kept
  // route answer is served only to the same call: the unconfirmed 402 is the
  // payment's whatever the call, the route's answer is that call's alone.
  const callDigestOf = (req, { asSent = false } = {}) => {
    const bodyHash = req.body && typeof req.body === "object" && bodyHasInput(req.body) ? (asSent ? bodyDigestAsSentOf(req) : bodyDigestOf(req)) : "-";
    const url = String(req.originalUrl || req.url || "");
    const qs = url.includes("?") ? `\n?${url.slice(url.indexOf("?") + 1)}` : "";
    const wire = isX402McpRequest(req) ? "x402-mcp " : "";
    return createHash("sha256").update(`${wire}${req.method} ${req.path}${qs}\n${bodyHash}`).digest("hex");
  };
  // A record written before a body's fields were read in sorted order names
  // the call as it was sent: `call` is this request's under either reading.
  const isThisCall = (req, call) => typeof call === "string" && (call === callDigestOf(req) || call === callDigestOf(req, { asSent: true }));
  // The key a proven payer's own keyed call is found under (POINTER, above),
  // and the one it had before that change, or null when this request proves none.
  const ownerKeyOf = async (req, bound) => {
    if (typeof ownerOf !== "function" || freeMode || !bound || bound.implicit || bound.kind !== "x402" || OLD_PACKAGE_KEY.test(bound.idem)) return null;
    try {
      const owner = await ownerOf(req);
      if (typeof owner !== "string" || !owner) return null;
      const keyOf = (call) => createHash("sha256").update(`keyed-owner\n${owner}\n${bound.idem}\n${call}`).digest("hex");
      return { ownerKey: keyOf(callDigestOf(req)), ownerWas: keyOf(callDigestOf(req, { asSent: true })) };
    } catch { return null; }
  };
  // What is known of a charged call beside its JSON: { note, file? }, null
  // when nothing is, { busy } while its file cannot be read.
  const readNoted = async (key, opts) => {
    let note = null, file = null;
    try { note = noteOf(await store.get(key + NOTE_SUFFIX)); } catch { note = null; }
    if (!note) return null;
    if (note.file) {
      try { file = await store.get(key + FILE_SUFFIX, opts); } catch { file = null; }
      if (isLargeBusy(file)) return { busy: true };
    }
    return { note, file: fileOf(file) };
  };
  // The answer to a repeat of a charged call whose answer is not held here. An
  // answer that was cut short on its way out is owed, once.
  //
  // A KEPT ANSWER LOST BEFORE ITS TIME. An answer that went out whole and was
  // kept by reference, then lost with the disk it was on, is owed too, held for
  // review, once the large store says the loss is definite (keptState: only
  // with a durable copy configured, never for an answer that may sit on
  // another container's disk). Booked at the repeat, not at the loss: most
  // buyers whose answer is lost in a deploy received it.
  //
  // NEVER BOTH. Another process may still hold the file (the old container in
  // a deploy's overlap), and a copy may yet be read back. So before the debt
  // is booked the charge is written where every later send of this answer
  // reads it: into the reference's stored form for JSON (reshell: the form a
  // charged, undelivered answer is kept in, which this build and the one
  // before it both read), on the note for a file. A send after that names the
  // charge to onReplay, which voids the debt before the answer goes out, or
  // refuses when the refund run has it: the rule every charged answer already
  // follows. A mark the shared store did not take books nothing, and the
  // repeat is said as not booked; the debt itself is one row per payment on
  // the ledger's own evidence key, whatever number of repeats or processes ask.
  const asCharged = (charged) => (shell) => (shell === undefined ? { shell: wrapStored(null, charged), part: ["body"] }
    : shell && typeof shell === "object" && shell[STORED] === 1 ? { shell: shell.charged ? shell : { ...shell, charged }, part: ["body"] } : null);
  // Books the note's debt and words the note by the row the ledger holds after
  // it (`held`: for review). One payment is one row: an older one may stand in
  // its place, and its 409 must not say another thing than that row.
  const bookAs = async (key, note, as) => {
    const r = await lostAnswer.book(note.row, as);
    if (typeof r?.held !== "boolean" || r.held === (note.lost === true)) return;
    if (r.held) note.lost = true; else delete note.lost;
    await putNote(store, key, note);
  };
  const bookLostKept = async (key, keptKey, note) => {
    const charged = { tx: note.row.tx, network: note.row.network ?? null, wire: note.row.wire ?? null };
    let marked = false;
    try { marked = note.file ? true : typeof store.reshell === "function" && (await store.reshell(keptKey, asCharged(charged))) === true; } catch { marked = false; }
    if (!marked) return;
    note.charged = charged; note.lost = true;
    if (!(await putNote(store, key, note, { everywhere: true }))) { note.charged = null; delete note.lost; return; }
    try { await bookAs(key, note, { lost: true, cut: note.cut === true }); } catch {
      // Said as not booked, and asked again by the next repeat.
      note.charged = null; delete note.lost;
      await putNote(store, key, note);
    }
  };
  // AN ANSWER CUT SHORT ON ITS WAY OUT, asked for where it is not held. The
  // same rule (never both), since a cut answer may have been kept: a file, or
  // JSON by reference, on the disk of another process that can still send it.
  // Before: the debt was booked first and the note written after it, and for
  // JSON nothing the holder's replay reads carried the charge at all, so the
  // holder served the answer with its debt still owed. Now the charge is
  // marked first, exactly as above:
  //   - a kept file: on its note, which every process must read before the
  //     debt is booked;
  //   - JSON its note says was kept by reference (`ref`): in the reference's
  //     stored form (reshell), then on the note.
  // A mark the shared store did not take books nothing, and the next repeat
  // asks again. A holder that read its copy just before the mark can still
  // send it beside the debt, so the debt of a kept answer is held for review
  // (`lost`), never sent on its own. A note with neither (a stream, an answer
  // past the bound, a refused write: kept nowhere, so no later send exists) is
  // booked as it always was; so is one from a build that did not record `ref`
  // (the old container in a deploy's overlap), unless the same mark, tried for
  // it, finds a kept copy.
  const bookCut = async (key, note) => {
    const charged = { tx: note.row.tx, network: note.row.network ?? null, wire: note.row.wire ?? null };
    const named = typeof note.row.tx === "string" && Boolean(note.row.tx);
    // null: whether a copy is kept could not be read.
    const reshelled = async () => { try { return typeof store.reshell === "function" && (await store.reshell(key, asCharged(charged))) === true; } catch { return null; } };
    if (!named || !(note.file === true || note.ref === true)) {
      const kept = named && note.file !== true && note.streamed !== true && await reshelled();
      if (kept === null) return; // not known: nothing is booked, and the next repeat asks again
      if (kept) note.lost = true;
      try { await bookAs(key, note, { lost: kept, cut: kept }); } catch (e) { delete note.lost; throw e; }
      note.charged = charged;
      await putNote(store, key, note);
      return;
    }
    if (!(note.file === true || await reshelled())) return;
    note.charged = charged; note.lost = true;
    if (!(await putNote(store, key, note, { everywhere: true }))) { note.charged = null; delete note.lost; return; }
    try { await bookAs(key, note, { lost: true, cut: true }); } catch {
      // Said as not booked, and asked again by the next repeat.
      note.charged = null; delete note.lost;
      await putNote(store, key, note);
    }
  };
  const sayReplayBusy = (res) => {
    res.setHeader("Retry-After", "5");
    res.status(503).json({ error: "idempotent_replay_busy", retryAfterSeconds: 5, hint: "This call's answer could not be read just now. Nothing more is charged. Retry shortly with the same request to receive it." });
  };
  const sayNotKept = async (res, key, note, { fresh = false } = {}) => {
    // A read that failed is not an answer gone: the repeat is told to retry, and nothing is booked.
    if (!note.charged && store.unreadState?.(note.file ? key + FILE_SUFFIX : key) === true) return sayReplayBusy(res);
    // A keyless call's note is read only on a proven loss, and goes the way of one.
    if (!note.charged && note.cut && note.row && lostAnswer && note.keyless !== true) {
      try { await bookCut(key, note); } catch { /* said as not booked */ }
    } else if (!note.charged && note.row && lostAnswer && typeof note.row.tx === "string" && note.row.tx) {
      const keptKey = note.file ? key + FILE_SUFFIX : key;
      let lost = null;
      try { lost = typeof store.keptState === "function" ? store.keptState(keptKey) : null; } catch { lost = null; }
      if (lost) { try { await bookLostKept(key, keptKey, note); } catch { /* said as not booked */ } }
    }
    // The debt may have been paid since it was booked: the row's word as it is now.
    let refund = null;
    if (note.charged && note.row && typeof lostAnswer?.standing === "function") { try { refund = (await lostAnswer.standing(note.row)) ?? null; } catch { refund = null; } }
    res.status(409).json(notKeptAnswer(note, { contact, fresh, refund }));
  };
  // What a pointer names, read now: { key, hit } for a stored answer,
  // { unconfirmed } for a payment that may still land, { busy } when a kept
  // answer cannot be read just now, or null.
  const readPointer = async (ownerKey, ownerWas, opts) => {
    let p = null;
    try { p = (await readUnder(ownerKey, ownerWas)).hit; } catch { p = null; }
    if (!p || typeof p !== "object" || p[POINTER] !== 1) return null;
    if (typeof p.unconfirmed === "string") {
      let rec = null;
      try { rec = await store.get(p.unconfirmed, opts); } catch { rec = null; }
      if (isLargeBusy(rec)) return { busy: true };
      return rec && typeof rec === "object" && rec[UNCONFIRMED] === 1 && rec.sig === p.sig && rec.body && typeof rec.body === "object" ? { unconfirmed: rec } : null;
    }
    if (typeof p.paid === "string") {
      const at = await readNoted(p.paid, opts);
      return at?.busy ? { busy: true } : at?.file ? { key: p.paid, hit: at.file, note: at.note } : at?.note?.paid ? { taken: at.note, key: p.paid } : null;
    }
    if (typeof p.key !== "string") return null;
    let hit = null;
    try { hit = await store.get(p.key, opts); } catch { hit = null; }
    if (isLargeBusy(hit)) return { busy: true };
    if (hit !== null && hit !== undefined) return { key: p.key, hit };
    const at = await readNoted(p.key);
    return at?.note?.paid ? { taken: at.note, key: p.key } : null;
  };
  // THE SAME PAYMENT WITH A KEY ADDED. A first call sent with no key keeps its
  // answer under the name its payment has alone (`payKey`), so the same payment,
  // route and input reads it whatever Idempotency-Key a repeat adds. Never the
  // other way: an answer bought under a key is read only with that key. A settled
  // payment is public (its header can be rebuilt from the transfer's call data);
  // the key is not. { key, hit }, { busy } or null.
  const readByPayment = async (payKey, payWas, opts) => {
    try {
      const plain = await readUnder(payKey, payWas, opts);
      if (isLargeBusy(plain.hit)) return { busy: true };
      return plain.hit !== null && plain.hit !== undefined ? plain : null;
    } catch { return null; }
  };
  // A charged answer no repeat can be given (no key and no payment that names
  // it, or a file with no key), cut short on its way out: owed. `filesOnly`: its
  // JSON is kept.
  const watchUnkept = (req, res, { filesOnly = false } = {}) => {
    if (freeMode || !lostAnswer || (typeof keepsFile === "function" && keepsFile(req) === false)) return;
    let json = false, whole = false;
    const priorJson = res.json, priorSend = res.send;
    if (typeof priorJson !== "function" || typeof priorSend !== "function") return;
    res.json = function unkeptJson(body) { json = whole = true; return priorJson.call(this, body); };
    res.send = function unkeptSend(body) { whole = true; return priorSend.call(this, body); };
    responseOnce(res, "close", () => {
      if (!whole || (filesOnly && json) || res.writableFinished || !res.headersSent || res.statusCode !== 200 || req.gatewayCacheHit === true) return;
      try { const row = lostAnswer.rowOf(req, res); if (row) Promise.resolve(lostAnswer.book(row)).catch(() => {}); } catch { /* bookkeeping only */ }
    });
  };
  const pointTo = (ownerKey, to, ttlMs = null) => {
    const rec = { [POINTER]: 1, ...to };
    return Promise.resolve(store.set(ownerKey, rec, Buffer.byteLength(JSON.stringify(rec), "utf8"), ttlMs ? { ttlMs } : {})).catch(() => {});
  };
  // The unconfirmed answer of a payment, back for the same payment (above).
  const replayUnconfirmed = (req, res, rec) => {
    // Every 402 is no-store already (src/paid-no-store.js).
    if (typeof rec.receipt === "string" && rec.receipt) res.setHeader("PAYMENT-RESPONSE", rec.receipt);
    res.setHeader("X-Replayed-Answer", "1");
    req.__paymentRejectReason = typeof rec.body?.reason === "string" ? rec.body.reason : "settlement-unconfirmed";
    res.status(402).type("application/json");
    return res.send(JSON.stringify(rec.body));
  };
  // The same payment sent again after a settle-deadline cut, with the
  // route's answer kept: served once the transfer is proven (onCappedResend),
  // else the kept 402.
  const withheld = (req, res, body) => {
    const w = typeof withhold === "function" ? withhold(req, body) : null;
    if (w) res.status(w.status).json(w.body);
    return Boolean(w);
  };
  const replayCapped = async (req, res, rec) => {
    if (withheld(req, res, answerFieldsOf(rec.capped.answer))) return undefined;
    let v = null;
    try { v = await onCappedResend(req, { payment: rec.capped.payment }); } catch { v = null; }
    if (v && typeof v === "object" && v.serve === true) {
      if (typeof v.receipt === "string" && v.receipt) res.setHeader("PAYMENT-RESPONSE", v.receipt);
      res.setHeader("X-Idempotent-Replay", "true");
      res.setHeader("X-Replayed-Answer", "1");
      return sendAnswer(res.status(200), rec.capped.answer);
    }
    if (v && typeof v === "object" && v.serve === false) {
      if (Number(v.retryAfter) > 0) res.setHeader("Retry-After", String(Math.ceil(Number(v.retryAfter))));
      return res.status(Number(v.status) || 402).json(v.body && typeof v.body === "object" ? v.body : { error: "replay_refused" });
    }
    return replayUnconfirmed(req, res, rec);
  };
  // The key a call carried, as a digest kept beside its payment: a payment that
  // has settled can be rebuilt from the chain, so what a keyed call bought is
  // read again only with that key too (a record without one: by the payment).
  const sentKeyOf = (req) => { const k = req.header("idempotency-key") || paymentIdentifierOf(req); return k ? createHash("sha256").update(`sent-key\n${k}`).digest("hex") : null; };
  const keySent = (rec, req) => !rec?.key || rec.key === sentKeyOf(req);
  // Keep this request's unconfirmed answer (set on the request by the
  // paywall when it sent one) for the same payment sent again.
  const keepUnconfirmed = (req, res, uKey, sig) => {
    // The route's own answer, for a payment the settle deadlines cut: the
    // first JSON body the handler sent as a 200 (the paywall's 402 that
    // replaces it is written with its own status).
    let answer;
    let replays = false;
    try { replays = typeof onCappedResend === "function" && typeof implicitReplay === "function" && implicitReplay(req) === true; } catch { replays = false; }
    if (replays && typeof res.json === "function") {
      const prior = res.json;
      res.json = function cappedAnswerJson(body) {
        if (answer === undefined && res.statusCode === 200 && body !== undefined) answer = body;
        return prior.call(this, body);
      };
    }
    let done = false;
    // Resolves what was kept ({ written, ttlMs }), or null when nothing was.
    const keep = () => {
      if (done) return null;
      done = true;
      // A listener: a throw here would be uncaught.
      try { return keepNow() || null; } catch { return null; /* nothing kept: the next send takes the normal path */ }
    };
    const keepNow = () => {
      const a = req.__a402UnconfirmedAnswer;
      if (res.statusCode !== 402 || !a || typeof a !== "object" || !a.body || typeof a.body !== "object") return;
      if (typeof sig !== "string" || !sig) return;
      let rec = { [UNCONFIRMED]: 1, body: a.body, receipt: typeof a.receipt === "string" ? a.receipt : null, sig };
      const capped = req[CAPPED];
      // The route's answer is serialized once, as the large part of the
      // record; the rest of the record is small (src/idempotency-large.js).
      let bytes = 0, text = null, part = [];
      if (replays && answer !== undefined && capped && typeof capped === "object") {
        let call = null;
        try { call = callDigestOf(req); } catch { call = null; }
        if (call) {
          const key = sentKeyOf(req), kept = { payment: capped, call, ...(key ? { key } : {}) };
          const withAnswer = { ...rec, capped: { answer, ...kept } };
          try {
            const t = JSON.stringify(answer);
            const n = Buffer.byteLength(t, "utf8") + Buffer.byteLength(JSON.stringify({ ...rec, capped: { answer: null, ...kept } }), "utf8");
            if (n <= keptMaxOf(req)) { rec = withAnswer; text = t; bytes = n; part = ["capped", "answer"]; }
          } catch { /* kept without the answer */ }
        }
      }
      if (rec.capped === undefined) { try { text = JSON.stringify(rec); bytes = Buffer.byteLength(text, "utf8"); } catch { bytes = 0; } }
      if (!bytes || bytes > keptMaxOf(req)) return;
      const ttlMs = unconfirmedReplayMs(a.validBefore);
      return { ttlMs, written: store.set(uKey, rec, bytes, { ttlMs, text, part }).catch(() => {}) };
    };
    responseOnce(res, "finish", keep);
    responseOnce(res, "close", keep);
    return keep;
  };
  // Keep a credit for this request's payment when its run settled first and
  // then failed or was not delivered (settledFirstCredit says so).
  // `occupied`: an unspent credit for this payment and route under another
  // body is stored at cKey, and is never replaced.
  const keepSettledFirstCredit = (req, res, cKey, sig, occupied) => {
    if (typeof sig !== "string" || !sig || occupied) return;
    let done = false;
    onResponseEnd(req, res, (info) => {
      if (done) return;
      done = true;
      try {
        const status = info?.via === "undelivered" ? 499 : res.statusCode;
        if (!(status >= 400)) return;
        const c = settledFirstCredit(req, status);
        if (!c || typeof c.tx !== "string" || !c.tx) return;
        const rec = { [CREDIT]: 1, sig, key: sentKeyOf(req), body: settledFirstCreditBodyOf(req), tx: c.tx, network: c.network ?? null, wire: c.wire ?? null, note: typeof c.note === "string" ? c.note : null, receipt: typeof c.receipt === "string" ? c.receipt : null, payer: typeof c.payer === "string" ? c.payer : null, at: Date.now() };
        const bytes = Buffer.byteLength(JSON.stringify(rec), "utf8");
        if (bytes > keptMaxOf(req)) return;
        store.set(cKey, rec, bytes, { ttlMs: CREDIT_TTL_MS }).catch(() => {});
      } catch { /* no credit kept: the debt stays owed and is refunded */ }
    });
  };
  // Run the same payment's request again under its credit. True when the
  // request was answered here; false when it was marked to run.
  const startSettledFirstCredit = async (req, res, cKey, credit0) => {
    let claimed = false;
    try { claimed = await store.claim(cKey); } catch { claimed = false; }
    const inFlight = () => {
      res.setHeader("Retry-After", "2");
      res.status(409).json({ error: "idempotent_request_in_flight", charged: true, hint: "A call carrying this same payment is still running. Retry shortly with the same payment; nothing more is charged." });
      return true;
    };
    if (!claimed) return inFlight();
    // The credit is read again under the claim: the read before it may
    // predate another resend's run (its count, or its spend), and the bound
    // counts what that run wrote. A credit spent or gone meanwhile was
    // answered by that run: this resend is refused as in flight, and its
    // retry reads the stored answer or the spent credit.
    let credit = null;
    try {
      const fresh = await store.get(cKey);
      credit = fresh && typeof fresh === "object" && fresh[CREDIT] === 1 && !fresh.spent && fresh.sig === credit0.sig && fresh.tx === credit0.tx && fresh.body === credit0.body ? fresh : null;
    } catch { credit = null; }
    if (!credit) { store.release(cKey).catch(() => {}); return inFlight(); }
    // THE RESEND BOUND (src/settle-first.js): the count is written before
    // the run, under the claim, so a run that never ends still counts; a
    // resend that does not run (the server answered it, or a limit of ours
    // refused it first: resendRanNothing) gives it back.
    const resends = Number.isInteger(credit.resends) && credit.resends > 0 ? credit.resends : 0;
    if (resends >= SETTLE_FIRST_MAX_RESENDS) {
      let spent = null;
      try { spent = typeof settledFirstResendSpent === "function" ? await settledFirstResendSpent(req, { ...credit, resends }) : null; } catch { spent = null; }
      store.release(cKey).catch(() => {});
      markPaymentRefusal(req, "resend_limit_reached");
      res.status(Number(spent?.status) || 402).json(spent?.body && typeof spent.body === "object" ? spent.body : { error: "resend_limit_reached", charged: true, refundOwed: true, resends: { max: SETTLE_FIRST_MAX_RESENDS } });
      return true;
    }
    // The record keeps every field the lookup reads (the body it is bound to
    // included), so a counted credit is still found on the next resend.
    const recOf = (n) => ({ [CREDIT]: 1, sig: credit.sig, key: credit.key ?? null, body: credit.body, tx: credit.tx, network: credit.network ?? null, wire: credit.wire ?? null, note: typeof credit.note === "string" ? credit.note : null, receipt: typeof credit.receipt === "string" ? credit.receipt : null, payer: typeof credit.payer === "string" ? credit.payer : null, at: Number(credit.at) || Date.now(), resends: n });
    const keepCount = async (n) => { const rec = recOf(n); await store.set(cKey, rec, Buffer.byteLength(JSON.stringify(rec), "utf8"), { ttlMs: CREDIT_TTL_MS }); };
    try { await keepCount(resends + 1); } catch {
      store.release(cKey).catch(() => {});
      res.setHeader("Retry-After", "10");
      res.status(503).json({ error: "resend_pending", charged: true, hint: "The payment this request carries could not be read against its charge just now. Nothing more is charged. Retry shortly with the same payment." });
      return true;
    }
    let verdict;
    try { verdict = await onSettledFirstResend(req, { ...credit, resends }); } catch { verdict = { serve: false, status: 503, retryAfter: 10, body: { error: "resend_pending", charged: true, hint: "The payment this request carries could not be read against its charge just now. Nothing more is charged. Retry shortly with the same payment." } }; }
    if (!verdict || verdict.serve !== true) {
      keepCount(resends).catch(() => {}).then(() => store.release(cKey)).catch(() => {});
      if (Number(verdict?.retryAfter) > 0) res.setHeader("Retry-After", String(Math.ceil(Number(verdict.retryAfter))));
      res.status(Number(verdict?.status) || 402).json(verdict?.body && typeof verdict.body === "object" ? verdict.body : { error: "resend_refused" });
      return true;
    }
    let ended = false;
    onResponseEnd(req, res, (info) => {
      if (ended) return;
      ended = true;
      const served = info?.via !== "undelivered" && res.statusCode === 200;
      // Served: the credit is spent (the answer itself is kept under the
      // payment's idempotency key where one applies).
      const after = served
        ? Promise.resolve().then(() => store.set(cKey, { [CREDIT]: 1, spent: true, sig: credit.sig, tx: credit.tx }, 200, { ttlMs: CREDIT_TTL_MS })).catch(() => {})
        : resendRanNothing(req) ? keepCount(resends).catch(() => {}) : Promise.resolve();
      after.then(() => store.release(cKey)).catch(() => {});
    });
    return false;
  };
  // A record under its key, else under the key it had before a Permit2 nonce
  // was read in one form (the same key for every other payment: one read).
  const readUnder = async (key, older, opts) => {
    const hit = await store.get(key, opts);
    if ((hit !== null && hit !== undefined) || older === key) return { key, hit };
    const was = await store.get(older, opts);
    return was !== null && was !== undefined ? { key: older, hit: was } : { key, hit };
  };
  // Whether this request's payment was taken for an earlier run that settled
  // first (its own signature only): read, never spent or claimed.
  // `live`: only a credit that still runs this request again.
  if (typeof onCreditReader === "function") onCreditReader(async (req, { live = false } = {}) => {
    const cred = paymentHeaderOf(req) || tempoPullCredentialOf(req);
    if (!cred || typeof settledFirstCredit !== "function") return false;
    const { hit } = await readUnder(settledFirstCreditKeyOf(req, cred), settledFirstCreditKeyOf(req, cred, { asSent: true }));
    if (live && hit) await readEarlierUploadDigest(req); // its record may name the upload as an earlier version did
    return Boolean(hit && typeof hit === "object" && hit[CREDIT] === 1 && hit.sig === unconfirmedSignatureOf(req, cred) && (!live || (!hit.spent && creditBodyMatches(hit.body, req) && keySent(hit, req))));
  });
  return async (req, res, go) => {
    // A credits key that cannot pay for this call (src/credits.js) is here for
    // one thing: an answer it already paid for. With none kept, its refusal.
    const refused = creditsRefusalOf(req);
    const next = refused || go;
    if (!isCatalogRoute(req)) return next();
    const cred = freeMode ? null : paymentHeaderOf(req);
    let uKey = cred ? unconfirmedKeyOf(req, cred) : null;
    // A settle-first credit is kept for a Tempo pull too: its whole credential,
    // which no chain data can rebuild, is its identity. Nothing else here reads one.
    const paidWith = cred || (freeMode ? null : tempoPullCredentialOf(req));
    let cKey = paidWith && typeof settledFirstCredit === "function" ? settledFirstCreditKeyOf(req, paidWith) : null;
    const bound = idemHashKey(req);
    if (!bound) watchUnkept(req, res);
    if (!bound && !uKey && !cKey) return next();
    await readEarlierUploadDigest(req);
    // The key this request had under an earlier reading of its nonce or body.
    const was = bound ? idemHashKey(req, { asSent: true }).key : null;
    const payKey = bound?.kind === "x402" && !bound.implicit && !freeMode ? idemHashKey(req, { byPayment: true })?.key || null : null;
    const payWas = payKey ? idemHashKey(req, { asSent: true, byPayment: true })?.key || payKey : null;
    // A large answer is sent from its file: what its replay holds is given
    // back when this response ends, however it ends.
    const reading = { who: provenCallerKeysOf(req), onOpen: (close) => {
      if (res.closed || res.destroyed) return close();
      responseOnce(res, "finish", close);
      responseOnce(res, "close", close);
    } };
    const [uRead, read0, cRead, noted, byPay] = await Promise.all([
      uKey ? readUnder(uKey, unconfirmedKeyOf(req, cred, { asSent: true }), reading).catch(() => null) : null,
      bound ? readUnder(bound.key, was, reading).catch(() => null) : null,
      cKey ? readUnder(cKey, settledFirstCreditKeyOf(req, paidWith, { asSent: true })).catch(() => null) : null,
      bound && !bound.implicit ? readNoted(bound.key, reading).then((n) => n ?? (was !== bound.key ? readNoted(was, reading) : null)) : null,
      payKey ? readByPayment(payKey, payWas, reading) : null,
    ]);
    const uHit = uRead?.hit, hit0 = read0?.hit, cHit = cRead?.hit;
    // An older record keeps its own key, so what is written back lands on it.
    if (uRead) uKey = uRead.key;
    if (cRead) cKey = cRead.key;
    if (read0) bound.key = read0.key;
    // A large answer kept for this request that cannot be read back right
    // now (the memory bound for large reads is spent): retry shortly. Never
    // the normal path, which would run, and charge, the call again.
    if (isLargeBusy(uHit) || isLargeBusy(hit0) || noted?.busy || (byPay?.busy && (hit0 === null || hit0 === undefined) && !noted?.file)) {
      res.setHeader("Retry-After", "5");
      return res.status(503).json({ error: "idempotent_replay_busy", retryAfterSeconds: 5, hint: "This call's answer is kept and is being read for other requests right now. Retry shortly with the same request to receive it; this request ran nothing." });
    }
    const uSig = uKey || cKey ? unconfirmedSignatureOf(req, paidWith) : null;
    const uStored = Boolean(uHit && typeof uHit === "object" && uHit[UNCONFIRMED] === 1 && uHit.body && typeof uHit.body === "object");
    // Only the payer's own signature gets its answer back; any other header
    // naming the same payment takes the normal path (verify refuses it), and
    // never replaces the payer's stored answer.
    if (uStored && typeof uSig === "string" && uSig && uHit.sig === uSig) {
      const capped = uHit.capped;
      let sameCall = false;
      try { sameCall = !!capped && typeof capped === "object" && typeof capped.call === "string" && isThisCall(req, capped.call) && keySent(capped, req); } catch { sameCall = false; }
      if (typeof onCappedResend === "function" && sameCall && capped.answer !== undefined && capped.payment && typeof capped.payment === "object") return replayCapped(req, res, uHit);
      return replayUnconfirmed(req, res, uHit);
    }
    const keepUnconfirmedNow = uKey && !uStored ? keepUnconfirmed(req, res, uKey, uSig) : null;
    // A credit for this payment, route and body (above), when no answer is
    // stored for it: the payment's failed settle-first run is run again.
    // The body is read only now, when a credit is stored for this payment.
    const live = cHit && typeof cHit === "object" && cHit[CREDIT] === 1 && !cHit.spent && typeof cHit.tx === "string" && cHit.tx ? cHit : null;
    const credit = live && creditBodyMatches(live.body, req) && keySent(live, req) ? live : null;
    let rerun = false; // a failed settle-first run, run again under its credit
    if (credit && (hit0 === null || hit0 === undefined) && !noted?.file && !byPay?.hit && typeof uSig === "string" && uSig && credit.sig === uSig && typeof onSettledFirstResend === "function") {
      // Answered here (a wait, a refund, a pending ledger), or marked and run
      // on: its answer is kept below like any paid call's.
      if (await startSettledFirstCredit(req, res, cKey, credit)) return;
      rerun = true;
    } else if (cKey) keepSettledFirstCredit(req, res, cKey, uSig, Boolean(live && !credit));
    if (!bound) return next();
    const { key, kind, implicit } = bound;
    // Answered here, before the paywall and the dispatcher: no handler, no
    // settlement, and none of the finish-time bookkeeping behind the gates
    // (the sale, the served-call tally, the tool-answer classes) sees it.
    // `fresh`: the answer was found by its proven payer under a new payment
    // (POINTER, above). Resolves false when that call must run instead: the
    // charge behind the stored answer was given back, so nothing pays for it
    // and the new payment buys a new run.
    const replayStored = async (hit, atKey, { fresh = false, note = null } = {}) => {
      const file = fileOf(hit);
      // What a file's charge is owed under stands on its note alone.
      const { body, charged, headers: keptHeaders } = file ? { body: null, charged: note?.charged || null, headers: null } : unwrapStored(hit);
      if (withheld(req, res, file ? fileFieldsOf(file) : answerFieldsOf(body))) return true;
      if (typeof onReplay === "function") {
        // The hook runs before the body goes out and may refuse the replay
        // ({ serve: false, status, body }: the charge behind the stored
        // answer was refunded); anything else serves it.
        let verdict;
        try { verdict = await onReplay(req, { implicit, key: atKey, charged }); } catch { verdict = undefined; }
        if (verdict && typeof verdict === "object" && verdict.serve === false) {
          if (fresh && (Number(verdict.status) || 402) === 402) return false;
          if (Number(verdict.retryAfter) > 0) res.setHeader("Retry-After", String(Math.ceil(Number(verdict.retryAfter))));
          res.status(Number(verdict.status) || 402).json(verdict.body && typeof verdict.body === "object" ? verdict.body : { error: "replay_refused" });
          return true;
        }
      }
      res.setHeader("X-Idempotent-Replay", "true");
      if (implicit) res.setHeader("X-Replayed-Answer", "1");
      // The reader of a resend learns what the first answer said (below).
      if (implicit && kind === "x402" && !freeMode && !file) res.setHeader(KEPT_ANSWER_HEADER, KEPT_ANSWER_VALUE);
      if (keptHeaders) for (const h of KEPT_HEADERS) { if (typeof keptHeaders[h] === "string") res.setHeader(h, keptHeaders[h]); }
      if (file) { sendKeptFile(res.status(200), file); return true; }
      // A large answer goes out as the bytes it was kept as (no parse, no
      // serialization on the loop); any other through res.json.
      sendAnswer(res.status(200), body);
      return true;
    };
    if (hit0 !== null && hit0 !== undefined) { await replayStored(hit0, key); return undefined; }
    if (noted?.file) { await replayStored(noted.file, key, { note: noted.note }); return undefined; }
    if (byPay?.hit) { await replayStored(byPay.hit, byPay.key); return undefined; }
    // Keys an installed package makes from the input name no purchase: such a
    // caller may be buying again, so only an answer is ever read under one.
    if (noted?.note.paid && !rerun && !OLD_PACKAGE_KEY.test(bound.idem)) { await sayNotKept(res, key, noted.note); return undefined; }
    // THE SAME PAYMENT, NO KEY, ITS LARGE ANSWER LOST. A call paid with no key
    // has no note (below), so its resend takes the normal path. The one
    // exception: the read above found this payment's large answer kept and
    // definitely lost (keptState, a durable copy configured). Only then is
    // the note its commit wrote read, and the resend told so and its charge
    // booked as owed, instead of the handler running again for a payment the
    // chain will refuse. Without that proof nothing here is read or changed.
    if (implicit && !rerun && store.keepsDurable === true && typeof store.keptState === "function" && store.keptState(key)) {
      const at = await readNoted(key);
      if (at?.note?.paid && at.note.keyless === true && at.note.row) { await sayNotKept(res, key, at.note); return undefined; }
    }
    if (implicit) watchUnkept(req, res, { filesOnly: true });
    const inFlight = () => {
      res.setHeader("Retry-After", "2");
      return res.status(409).json({
        error: "idempotent_request_in_flight",
        hint: implicit
          ? "A call carrying this same signed payment is still running. Retry shortly with the same payment to receive its answer. This copy did not run, and the call still running decides whether the payment is taken."
          : "A call with this Idempotency-Key, credential and body is still running. Retry shortly with the same Idempotency-Key to receive its answer. This copy did not run, and the call still running decides whether anything is charged.",
      });
    };
    // An answer that landed between the read above and a claim made since.
    // True when it answered here.
    const answeredMeanwhile = async () => {
      let hit = null;
      try { hit = await store.get(key, reading); } catch { hit = null; }
      if (isLargeBusy(hit)) { sayReplayBusy(res); return true; }
      if (hit !== null && hit !== undefined) return replayStored(hit, key);
      const at = implicit ? null : await readNoted(key, reading);
      if (at?.busy) { sayReplayBusy(res); return true; }
      if (at?.file) return replayStored(at.file, key, { note: at.note });
      if (at?.note?.paid && !rerun && !OLD_PACKAGE_KEY.test(bound.idem)) { await sayNotKept(res, key, at.note); return true; }
      return false;
    };
    if (refused) {
      // The balance may be short because the first copy of this very call
      // holds it: that copy is waited for, never refused as unpaid.
      const free = async (k) => { try { if (!(await store.claim(k))) return false; await store.release(k); return true; } catch { return true; } };
      if (!(await free(key)) || (was && was !== key && !(await free(was)))) return inFlight();
      if (await answeredMeanwhile()) return undefined;
      return refused();
    }
    // THE SAME CALL UNDER A FRESH PAYMENT (above). True when answered here.
    const { ownerKey = null, ownerWas = null } = (await ownerKeyOf(req, bound)) || {};
    const answerFromPointer = async () => {
      const at = await readPointer(ownerKey, ownerWas, reading);
      if (!at) return false;
      if (at.busy) {
        res.setHeader("Retry-After", "5");
        res.status(503).json({ error: "idempotent_replay_busy", retryAfterSeconds: 5, hint: "This call's answer is kept and is being read for other requests right now. Retry shortly with the same Idempotency-Key to receive it; this request ran nothing and the payment it carries was not taken." });
        return true;
      }
      if (at.unconfirmed) {
        const { capped } = at.unconfirmed;
        if (typeof onCappedResend === "function" && capped && typeof capped === "object" && isThisCall(req, capped.call) && capped.answer !== undefined && capped.payment && typeof capped.payment === "object") await replayCapped(req, res, at.unconfirmed);
        else replayUnconfirmed(req, res, at.unconfirmed);
        return true;
      }
      if (at.taken) { await sayNotKept(res, at.key, at.taken, { fresh: true }); return true; }
      return replayStored(at.hit, at.key, { fresh: true, note: at.note });
    };
    if (ownerKey && await answerFromPointer()) return undefined;
    // The same keyed call is still running (a client that timed out and retried
    // before the first answer finished). A single-use credential (an x402
    // authorization, a PoW token) already refuses this duplicate at its own replay
    // guard, but a prepaid credits key is reusable: both copies would run and both
    // would be debited. Refuse the copy before its handler runs; the gate ahead of
    // us releases its hold on a non-200, so it is never charged, and a retry after
    // the first finishes replays the stored answer.
    let claimed = false;
    try { claimed = await store.claim(key); } catch { claimed = true; }
    // A copy still running under the key it had before (a container of the
    // earlier version, while a deploy hands over) holds that claim.
    const alsoWas = Boolean(was && was !== key && handingOver());
    let wasHeld = false;
    if (claimed && was && was !== key) {
      let free = true;
      try { free = await store.claim(was); } catch { free = true; }
      if (free && alsoWas) wasHeld = true;
      else if (free) store.release(was).catch(() => {});
      else { claimed = false; store.release(key).catch(() => {}); }
    }
    // The payer's own copy under another payment holds the owner claim: the
    // one claimed here is let go and this copy waits like any other.
    let ownerHeld = false, ownerWasHeld = false;
    const letGoOwner = () => { store.release(ownerKey).catch(() => {}); if (ownerWasHeld) { ownerWasHeld = false; store.release(ownerWas).catch(() => {}); } };
    if (claimed && ownerKey) {
      try { ownerHeld = await store.claim(ownerKey); } catch { ownerHeld = true; }
      // The payer's copy on a container of the earlier version holds the owner
      // claim under the key it had there, as the call's own claim above.
      if (ownerHeld && ownerWas !== ownerKey) {
        let free = true;
        try { free = await store.claim(ownerWas); } catch { free = true; }
        if (free && handingOver()) ownerWasHeld = true;
        else if (free) store.release(ownerWas).catch(() => {});
        else { ownerHeld = false; store.release(ownerKey).catch(() => {}); }
      }
      if (!ownerHeld) { claimed = false; store.release(key).catch(() => {}); }
      else {
        // Read again under the claim: a copy that finished between the read
        // above and the claim left its answer.
        let done = false;
        try { done = await answerFromPointer(); } catch (e) { letGoOwner(); store.release(key).catch(() => {}); if (wasHeld) store.release(was).catch(() => {}); throw e; }
        if (done) { letGoOwner(); store.release(key).catch(() => {}); if (wasHeld) store.release(was).catch(() => {}); return undefined; }
      }
    }
    if (!claimed) {
      if (wasHeld) store.release(was).catch(() => {});
      return inFlight();
    }
    // A credits key pays as often as it is asked to, so what a copy that has
    // just finished left is looked for once more under the claim.
    if (kind === "credits") {
      let done = false;
      const letGo = () => { store.release(key).catch(() => {}); if (wasHeld) store.release(was).catch(() => {}); };
      try { done = await answeredMeanwhile(); } catch (e) { letGo(); throw e; }
      if (done) { letGo(); return undefined; }
    }
    // The claim lives as long as the RUN, not the connection. A client that
    // times out closes its socket while the handler is still going; releasing
    // on that close let its retry (same key, same reusable credential) find no
    // answer and a free claim, so the handler ran twice and a credits key was
    // debited twice. The run ends when the response is ended (the handler, or
    // the gate after it settles, calls res.end). The claim is released only
    // after the answer that run committed has been written, so a retry finds
    // the claim (409) or the stored answer, never neither. Renewals stop at the
    // same point; INFLIGHT_MAX_MS bounds a run that never ends, and the store's
    // claim TTL bounds a process that dies.
    let pendingSet = null;
    let ended = false;
    let released = false;
    const renew = setInterval(() => {
      store.renew(key).catch(() => {});
      if (ownerKey) store.renew(ownerKey).catch(() => {});
      if (ownerWasHeld) store.renew(ownerWas).catch(() => {});
      if (wasHeld) store.renew(was).catch(() => {});
    }, INFLIGHT_RENEW_MS);
    renew.unref?.();
    let maxTimer = null;
    const releaseClaim = () => {
      if (released) return;
      released = true;
      clearInterval(renew);
      clearTimeout(maxTimer);
      Promise.resolve(pendingSet).catch(() => {}).then(() => store.release(key)).catch(() => {}).then(() => (ownerKey ? store.release(ownerKey) : null)).catch(() => {}).then(() => (ownerWasHeld ? store.release(ownerWas) : null)).catch(() => {}).then(() => (wasHeld ? store.release(was) : null)).catch(() => {});
    };
    maxTimer = setTimeout(releaseClaim, INFLIGHT_MAX_MS);
    maxTimer.unref?.();
    const socketGone = () => Boolean(res.destroyed || !res.socket || res.socket.destroyed);
    // Whether the client left before any byte went out. That case is the
    // undelivered path below (committed under its booked debt, if charged);
    // a client that left once headers were out was answered in part, its
    // 200 is charged as one, and it is committed as one (endedGone).
    let goneBeforeHeaders = false;
    responseOnce(res, "close", () => { if (!res.headersSent) goneBeforeHeaders = true; });
    // A 200 whose "finish" will not come (the socket closed after headers):
    // the gates decided its charge on the same final status, so the answer is
    // committed here, before the claim is let go, and a retry with the same
    // key replays it instead of running and being charged again.
    const endedGone = () => {
      if (!goneBeforeHeaders) commit(null, true);
      setImmediate(releaseClaim);
    };
    const priorEnd = res.end;
    res.end = function idempotencyAwareEnd(...args) {
      const out = priorEnd.apply(this, args);
      if (!ended) {
        ended = true;
        // An answer other than 200 is never stored, so the run is over here:
        // release now. Waiting for "finish" left a window in which a client
        // that resent the same payment as soon as the 402's headers arrived
        // was told its first call was still running.
        if (res.statusCode !== 200) {
          // A payment that may still land: its 402 is written now, with the
          // pointer to it, before the claim goes, so the payer's retry under
          // a fresh payment finds it and does not pay a second time.
          if (ownerKey && keepUnconfirmedNow) {
            const kept = keepUnconfirmedNow();
            if (kept) pendingSet = Promise.resolve(kept.written).then(() => pointTo(ownerKey, { unconfirmed: uKey, sig: uSig }, kept.ttlMs));
          }
          releaseClaim();
        }
        // Ended on a live socket: "finish" commits, then releases. Ended after
        // the client left (no "finish" comes): an undelivered commit ran inside
        // the call above; a client that left after headers is committed now.
        // Either way the release waits for the write to land.
        else if (socketGone()) endedGone();
      }
      return out;
    };
    // The socket closed after the response was ended (its "finish" may never
    // come): the run is over, and its 200 is committed as above. A close
    // before the end leaves the claim held.
    responseOnce(res, "close", () => { if (ended) endedGone(); });
    // Settlement-aware caching (FR4-01). @x402/express (v2.16) runs the handler
    // FIRST, then settles, and ONLY on a <400 response; on settlement FAILURE it
    // replaces the buffered 200 with a 402. So committing to the cache at
    // res.json() time (handler completion, BEFORE settlement) would store a result
    // whose payment never settled, and a retry could replay it for free. Capture
    // the body at res.json() but COMMIT only on 'finish', when res.statusCode is
    // the post-settlement reality: a final 200 means settlement succeeded (the
    // paywall would have written a 402 otherwise). PoW (free) requests never enter
    // the settle path, so their 200 is final at finish too — cached correctly.
    let captured;
    const origJson = res.json.bind(res);
    res.json = (body) => { captured = body; return origJson(body); };
    // A file answer (or a plain text one): the bytes the handler sent as a 200.
    let fileBytes;
    const origSend = res.send.bind(res);
    res.send = (body) => {
      if (captured === undefined && fileBytes === undefined && res.statusCode === 200 && body !== undefined && (Buffer.isBuffer(body) || typeof body === "string")) fileBytes = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
      return origSend(body);
    };
    // What a repeat is told when this charged call's answer is not simply
    // inline JSON (src/idempotency-files.js), and whether its file is kept.
    // WHY A CALL WITH NO KEY HAS NO NOTE (`!implicit`). A note exists to stop
    // a second charge: a credits key is reusable, so a repeat whose answer is
    // not here would run and be debited again. The implicit key is one signed
    // EVM payment, whose nonce the chain takes once: a resend that runs is
    // refused at settle and can never be charged twice, so it needs no note.
    // A file bought with no key is not kept either, and the refusal of a used
    // payment says so. And the key is the payment's own identity, which a
    // settled payment makes public: nothing is kept under it that the store
    // does not already keep (the JSON answer). The one note a keyless call
    // gets is the narrow one below (keylessNoted).
    let note = null, noteKept = false;
    const noted0 = !implicit && !(typeof keepsFile === "function" && keepsFile(req) === false);
    // A large JSON answer kept by reference under the payment alone, where a
    // durable copy is made: its charge is noted so that a definite loss of
    // the answer can be booked on the resend (above). Never a file, a stream,
    // an inline answer, or any call without a durable copy configured.
    const keylessNoted = implicit && kind === "x402" && !freeMode && store.keepsDurable === true && Boolean(lostAnswer);
    const writeKeylessNote = async (charged, cut) => {
      if (req.gatewayCacheHit === true) return;
      let row = null;
      try { row = lostAnswer.rowOf(req, res) || null; } catch { row = null; }
      if (!row) return;
      note = noteFor({ paid: true, file: false, cut, row, charged: charged || null, keyless: true });
      await putNote(store, key, note);
    };
    const writeNote = async (charged, cut, keptJson = false) => {
      const paidCall = kind !== "pow" && !freeMode && req.gatewayCacheHit !== true;
      let row = null;
      // Read now, as the answer ends: the debit is named on the request.
      if (paidCall && !(captured === undefined && fileBytes === undefined)) { try { row = lostAnswer?.rowOf(req, res) || null; } catch { row = null; } }
      noteKept = fileBytes !== undefined && captured === undefined && await keepFile(store, key, { req, res, bytes: fileBytes, headers: keptHeadersOf(res), maxBytes: keptMaxOf(req) });
      if (!paidCall && !noteKept) return;
      // `ref`: its JSON is kept by reference, so a process that holds the file can send it again (bookCut).
      note = noteFor({ paid: paidCall, file: noteKept, cut, row, charged: charged || null, ...(captured === undefined && fileBytes === undefined ? { streamed: true } : {}), ...(keptJson && captured !== undefined ? { ref: true } : {}) });
      if (!note.charged && cut && !noteKept && !keptJson && row) {
        try { await lostAnswer.book(row); note.charged = { tx: row.tx, network: row.network ?? null, wire: row.wire ?? null }; } catch { /* asked again by a repeat */ }
      }
      await putNote(store, key, note);
      if (ownerKey && captured === undefined) await pointTo(ownerKey, { paid: key });
    };
    // KEPT UNDER THE PAYMENT ALONE. A paid 200 whose answer the commit below
    // keeps under the implicit key (a signed EVM payment, no Idempotency-Key
    // and no payment identifier) says so in a header, so a caller that sent
    // no key learns a key would bind the kept answer to its holder. Set where
    // the status and headers become final: this wrapper is installed before
    // the payment gates, so it is the one the settled write goes through
    // (src/answer-headers.js), and a 402 that replaces the answer carries
    // nothing. Only the conditions the commit itself reads: a JSON answer
    // (never a file or a stream), a verified payment, within the kept bound.
    // It names nothing about any other call or caller.
    if (implicit && kind === "x402" && !freeMode) {
      const priorHead = res.writeHead;
      res.writeHead = function keptAnswerWriteHead(...args) {
        try {
          const status = typeof args[0] === "number" ? args[0] : res.statusCode;
          const length = Number(res.getHeader("Content-Length"));
          if (status === 200 && !res.headersSent && captured !== undefined && paymentHeaderOf(req)
            && res.getHeader("X-Trial-Accepted") !== "true" && res.getHeader("X-Pow-Accepted") !== "true" && !allowanceServed(req)
            && !(length > keptMaxOf(req))) res.setHeader(KEPT_ANSWER_HEADER, KEPT_ANSWER_VALUE);
        } catch { /* never break a response */ }
        return priorHead.apply(this, args);
      };
    }
    let committed = false;
    let stored0 = false; // the answer went to the store
    let storedCharged = false; // ... wrapped as charged
    let lateCharged = null; // a charge booked before the commit (noteChargedAfterServe)
    const life = () => { try { const ms = keptMsOf?.(req, captured); return Number(ms) > 0 ? { ttlMs: ms } : {}; } catch { return {}; } };
    const commit = (charged0 = null, cut = false) => {
      if (committed || res.statusCode !== 200 || (captured === undefined && !noted0)) return;
      committed = true;
      const charged = charged0 || lateCharged;
      // Only a credential the server actually VERIFIED may seed the cache.
      //
      // idemHashKey binds the entry to `x-pow-solution` as presented, and this
      // middleware runs BEFORE the PoW gate, so at key time that header is just
      // an attacker-chosen string. That was safe only because an unauthenticated
      // caller could never reach a 200 to seed anything - the bogus solution
      // produced X-Pow-Error and a 402. The trial changed that: it returns 200
      // with no credential at all, so one trial plus a made-up solution seeded an
      // entry that ANY client could then replay, unpaid, for the whole TTL -
      // defeating the "1 per tool per hour" bound the trial advertises.
      //
      // At finish the verdict is known, so require it here: a settled payment, or
      // a PoW the gate accepted. A trial NEVER seeds the cache - it is one call,
      // not a reusable receipt. (FREE_MODE has no paywall to bind to and is
      // dev/test only, so it keeps caching.)
      if (res.getHeader("X-Trial-Accepted") === "true") return;
      // Nor does a first-call allowance grant: its payment never settled
      // (src/first-call-allowance.js), so it is no receipt to replay against.
      if (allowanceServed(req)) return;
      const powVerified = res.getHeader("X-Pow-Accepted") === "true";
      // A PoW-served answer is stored only under the PoW token it was served
      // on. The key is computed before the PoW gate, so a payment header riding
      // alongside a valid solution is unverified text: binding the entry to it
      // would let anyone presenting that text replay the answer. Such a call is
      // simply not stored; a call carrying only its solution keeps its replay.
      if (powVerified && kind !== "pow") return;
      const paid = Boolean(paymentHeaderOf(req)) || req.creditsSettled === true || req.tempoSettled === true;
      if (!freeMode && !paid && !powVerified) return;
      if (captured === undefined) { pendingSet = writeNote(charged, cut || Boolean(charged)).catch(() => {}); return; }
      const stored = storedFormOf(captured, charged, keptHeadersOf(res));
      // Serialized once: the measure and a large answer's file share the text.
      const m = measureStored(stored);
      const inline = m.bytes > 0 && m.bytes <= IDEM_INLINE_MAX_BYTES;
      if (!m.bytes || m.bytes > keptMaxOf(req)) {
        if (noted0) pendingSet = writeNote(charged, cut || Boolean(charged)).then(() => (ownerKey ? pointTo(ownerKey, { paid: key }) : null)).catch(() => {});
        return;
      }
      stored0 = true;
      storedCharged = Boolean(charged);
      pendingSet = store.set(key, stored, m.bytes, { text: m.text, part: m.part, ...life() }).then(async (kept) => {
        // One kept in a file on this server alone may be asked for elsewhere.
        if (!inline && noted0) await writeNote(charged, cut || Boolean(charged), kept !== false);
        else if (!inline && keylessNoted && kept === true) await writeKeylessNote(charged, cut || Boolean(charged));
        if (inline && alsoWas) await store.set(was, stored, m.bytes, { text: m.text, part: m.part, ...life() });
        if (ownerKey) await pointTo(ownerKey, { key });
        if (ownerKey && ownerWas !== ownerKey && inline && alsoWas) await pointTo(ownerWas, { key: was });
      }).catch(() => {});
    };
    chargedLaterOf.set(req, (charged) => {
      if (!committed) { lateCharged = charged; return true; }
      // The debt of a call that has a note stands on it. One that cannot be
      // written takes the file with it: served free and paid back is never both.
      const onNote = () => {
        pendingSet = Promise.resolve(pendingSet).catch(() => {}).then(async () => {
          if (!note || note.charged) return;
          note.charged = charged;
          if (!(await putNote(store, key, note)) && noteKept) await dropKept(store, key + FILE_SUFFIX);
        }).catch(() => {});
      };
      if (noted0 && !stored0) { onNote(); return true; }
      if (!stored0 || storedCharged) return false;
      storedCharged = true;
      const wrapped = wrapStored(captured, charged, keptHeadersOf(res));
      const m = measureStored(wrapped);
      const fits = Boolean(m.bytes) && m.bytes <= keptMaxOf(req);
      // After the first write, never before it, so the charged form is the one
      // kept. A charged form that cannot be kept (past the bound, the large
      // store's memory bound spent, a failed write) takes the uncharged copy
      // with it: a resend that replayed that copy would not void the booked
      // debt, and the buyer would be served and refunded. The resend runs
      // instead, its used payment is refused, and the debt stays owed.
      pendingSet = Promise.resolve(pendingSet).catch(() => {}).then(async () => {
        let kept = false;
        if (fits) { try { kept = (await store.set(key, wrapped, m.bytes, { text: m.text, part: m.part, replaces: true, ...life() })) !== false; } catch { kept = false; } }
        if (alsoWas && m.bytes <= IDEM_INLINE_MAX_BYTES && !(kept && await Promise.resolve(store.set(was, wrapped, m.bytes, { text: m.text, part: m.part, replaces: true, ...life() })).catch(() => false))) await dropKept(store, was);
        if (note && !note.charged) { note.charged = charged; await putNote(store, key, note); }
        if (kept) return;
        await dropKept(store, key);
        console.warn("[idempotency] the charged rewrite of a kept answer was refused; its earlier copy was dropped");
      }).catch(() => {});
      return fits;
    });
    responseOn(res, "finish", () => { commit(); releaseClaim(); });
    // CHARGED BUT NEVER DELIVERED. A buyer that leaves before the first byte
    // while its payment settles is charged (no ticket, or the close landed
    // inside the settle call) and Node emits no "finish" for the response the
    // gate then ends, so the answer was dropped and the resend ran the
    // handler again against a used nonce: a 402 for a call already paid. The
    // hang-up recorder books that charge as a debt on the request before the
    // outcome runs (server.js recordHangupDebt, on the receipt's proof only);
    // the answer is committed under it, so the resend of the same payment is
    // served from here and the replay names the charge for the server to
    // void the debt. Registered on every end, not the settle outcome: a close
    // that lands during the settle call holds a granted ticket and reads as
    // forgiven, yet the money moved, and the booked debt is what says so. A
    // hang-up that was not charged books no debt and commits nothing.
    onResponseEnd(req, res, (info) => {
      if (info?.via !== "undelivered") return;
      const debt = Object.hasOwn(req, "__a402HangupDebt") ? req.__a402HangupDebt : null;
      if (!debt || typeof debt !== "object" || typeof debt.tx !== "string" || !debt.tx) return;
      commit({ tx: debt.tx, network: debt.network ?? null, wire: debt.wire ?? null });
    });
    next();
  };
}
