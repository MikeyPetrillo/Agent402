// Verify-time EVM validity floor: an authorization must outlive the run it pays for.
//
// Settlement runs AFTER the handler, and the facilitator re-verifies at settle
// time, refusing an EIP-3009 authorization (or a Permit2 deadline) within six
// seconds of its expiry. A paid run is therefore started only when the
// buyer's authorization will still be valid when the work ends. On the routes
// whose measured run is long this is checked here, BEFORE the handler; an
// authorization that will not last is refused with a 422: nothing runs,
// nothing is charged, and the message says how much validity the route needs.
// Same model as the Algorand guard (src/avm-validity.js), for the EVM rails.
//
// WHICH ROUTES, AND HOW MUCH. Only routes whose run is long enough that a short
// credential predictably cannot settle get an entry, sized from measured run
// times (tool_call latency of settled calls, 60 days to 2026-09-28):
//   - the report composites finished in 38 to 139 s, and the storefront says
//     one to three minutes: 180 s;
//   - v1-videos polls its job for up to its wait cap and downloads the clip
//     after it, so its floor is the cap (240 s, which the slack cap below
//     holds to what a stock client carries); image-gen-premium 35 to 46 s
//     under a 75 s upstream cap since it renders the larger frame (75 s).
// Every other route has no floor here (a batch of several inputs has a short
// one of its own, src/tools/batch-kit.js). Short windows are an honest pattern there -
// this server's own router signs 30 s authorizations - and a fast handler
// settles well inside them. A handler that pays an outside seller before the
// buyer settles (route-execute's external leg, seller-payability) pays only
// while the buyer's authorization keeps EVM_SELLER_ALLOWANCE_MS of settleable
// life, and bounds its waits (and seller-payability its paid leg) by
// evmCredentialBudgetMs, so a short window gets a shorter run rather than a
// refusal, and a window too short to settle pays nobody.
//
// NEVER ABOVE WHAT A STOCK CLIENT CARRIES. The stock x402 EVM client signs
// validBefore = now + maxTimeoutSeconds (300 s on every route here) at the
// moment it pays, and a native MPP evm client signs the challenge's expiry,
// minted at the same 300 s. The floor is therefore capped at maxTimeoutSeconds
// minus CLIENT_SLACK_SECONDS (60), so a stock client, and an MPP client that
// pays within a minute of its 402, always passes whatever a route's run time.
// A client that signs a shorter window of its own choosing, or an MPP client
// that pays later than that, is below the floor on these routes.
//
// MODES. EVM_VALIDITY_FLOOR unset or =enforce refuses with the 422, before the
// handler and uncharged; =log records what would have been refused and refuses
// nothing; =off disables the check. A FREE_MODE server, where no payment is
// verified or settled, logs by default instead. The floor is what a stock
// client already carries (above), so enforcing it refuses only an
// authorization signed too short for the route it pays for: a run on one ends
// after its payment can settle, and the upstream spend is ours.

import { markPaymentRefusal } from "./refusal-mark.js";
import { paymentHeaderOf } from "./payer.js";
import { EXPENSIVE_COMPOSITE_SLUGS } from "./composite-spend-guard.js";
import { needsAsyncOrWait, slowSyncWindowSeconds, SLOW_ADVISE_SECONDS } from "./slow-sync-window.js";
import { decodePaymentHeader } from "./payment-header.js";
import { settleFirstClause } from "./settle-first-copy.js";
import { paymentExpiryBinds } from "./settle-first.js";
import { packRunSeconds } from "./pack-step-guards.js";

/** The reference facilitator refuses at verify AND at settle once validBefore < now + 6 s. */
export const SETTLE_RULE_SECONDS = 6;
/** The floor never exceeds maxTimeoutSeconds minus this, so honest clients always pass. */
export const CLIENT_SLACK_SECONDS = 60;
/** @x402/core's default, and the value every route here advertises. */
export const DEFAULT_MAX_TIMEOUT_SECONDS = 300;

const MEDIA_SLUGS = new Set(["v1-images-fast", "v1-images-pro", "v1-images-edit", "v1-images-edit-pro", "v1-videos", "image-animate", "v1-videos-clip", "image-animate-clip", "v1-videos-clip-lite"]);
/** Measured run time (seconds) a route needs before its settlement can happen. */
export const EVM_RUN_SECONDS = Object.freeze({
  ...Object.fromEntries([...EXPENSIVE_COMPOSITE_SLUGS].filter((s) => !MEDIA_SLUGS.has(s)).map((s) => [s, 180])),
  "v1-videos": 240,
  // The same poll window after a picture read under its own 15 s bound;
  // the floor is capped by the client slack either way.
  "image-animate": 240,
  // The fixed-price default clips run the same jobs as the two routes above.
  "v1-videos-clip": 240,
  "image-animate-clip": 240,
  "v1-videos-clip-lite": 240,
  "image-gen-premium": 75,
  // The thirty-minute transcription tier (listed only with TRANSCRIBE_LONG=on):
  // the fetch (25 s), the decode (60 s) and the upstream cap (140 s), in
  // src/tools/stt-kit.js (TRANSCRIBE_LONG_RUN_SECONDS, pinned equal).
  "transcribe-long": 230,
  // The large site crawl: a 150 s crawl budget (src/tools/crawl-large-kit.js
  // LARGE.TOTAL_MS) plus its last pages' parse and the answer.
  "site-crawl-large": 180,
  // room-types-batch: a 220 s budget of room pages (src/tools/room-types-multi.js
  // MULTI.TOTAL_MS) plus its answer; capped by the client slack either way.
  "room-types-batch": 240,
  // Two report products chain more than one run: ticker-pack runs the dossier
  // and insider reports and then its own synthesis under its own 230 s
  // deadline (src/tools/ticker-pack-kit.js RUN_DEADLINE_MS), and the LinkedIn
  // article runs the whole research pipeline, a synthesis and its images.
  // A report run ends by its route's figure here less the settle margin
  // (src/report-deadline.js), so this is the bound the run is held to.
  "ticker-pack": 240,
  "linkedin-article": 240,
});

/** A route's run seconds: its own EVM_RUN_SECONDS entry, else, for a skill
 *  pack, what its steps' entries add up to (src/pack-step-guards.js), else 0.
 *  Read this, never the table, to size a route's window. */
export function evmRunSecondsFor(slug) {
  if (typeof slug !== "string") return 0;
  if (Object.hasOwn(EVM_RUN_SECONDS, slug)) return EVM_RUN_SECONDS[slug];
  return packRunSeconds(slug, (s) => (Object.hasOwn(EVM_RUN_SECONDS, s) ? EVM_RUN_SECONDS[s] : 0));
}

/** The sentence a slow route's description carries (server.js appends it). */
export function runTimeNote(seconds, { windowSeconds = slowSyncWindowSeconds(), settlesFirst = false } = {}) {
  const s = Number(seconds);
  // A route that may be paid before it runs carries the settle-first sentence
  // after the claim that the payment settles only on a delivered result.
  const span = s >= 120 && s % 60 === 0 ? `${s / 60} minutes` : `${s} seconds`;
  // Past the sync window (src/slow-sync-window.js) a paid call says how it
  // waits: a job link, or Prefer: wait covering the run budget.
  if (needsAsyncOrWait({ slow: s > SLOW_ADVISE_SECONDS, maxSeconds: s }, windowSeconds)) {
    return `Takes up to ${span} to answer: send the paid call with "Prefer: respond-async" to get a job link at once and collect the answer from it (on x402 the payment settles only on a delivered result), or with "Prefer: wait=${s}" and keep the connection open for at least ${s + 30} seconds, because a client that disconnects first loses the answer. A paid call with neither header is answered 400 before any payment is taken.${settleFirstClause({ settlesFirst })}`;
  }
  return `Takes up to ${span} to answer: keep the connection open for at least ${s + 30} seconds, because a client that disconnects first loses the answer, or send the paid call with "Prefer: respond-async" to get a job link at once and collect the answer from it (on x402 the payment settles only on a delivered result).${settleFirstClause({ settlesFirst })}`;
}

// The number as a facilitator reads it: leading zeros spell the same
// integer, and the signature covers the integer, so padding costs the payer
// nothing. (The facilitators we use take decimal only and refuse a 0x value
// as an invalid payload, uncharged; it is read here too, as the same
// integer, so the floor never depends on that.) A value past the largest
// safe integer is a deadline no run outlasts and is not read.
const UINT_SPELLING = /^(?:\d{1,78}|0x[0-9a-fA-F]{1,64})$/;
function uintValue(raw) {
  const text = String(raw ?? "");
  if (!UINT_SPELLING.test(text)) return null;
  const n = BigInt(text);
  return n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null;
}

/**
 * The expiry the buyer signed, from an x402 payment header value: an EIP-3009
 * authorization's validBefore, or a Permit2 authorization's deadline (the
 * `upto` scheme and exact-over-Permit2). Returns
 * { expiresAt (unix seconds), form, maxTimeoutSeconds|null } or null when the
 * header is not an EVM authorization or will not parse. Read only after the
 * paywall verified the signature that covers these fields.
 */
export function evmCredentialExpiry(headerValue) {
  if (typeof headerValue !== "string" || !headerValue) return null;
  let payload;
  try { payload = decodePaymentHeader(headerValue); } catch { return null; }
  if (!payload || typeof payload !== "object") return null;
  const network = String(payload?.accepted?.network || payload?.network || "");
  if (network.startsWith("solana:") || network.startsWith("stellar:") || network.startsWith("algorand:")) return null;
  const inner = payload?.payload;
  if (!inner || typeof inner !== "object") return null;
  let raw = null, form = null;
  if (inner.authorization && typeof inner.authorization === "object") { raw = inner.authorization.validBefore; form = "eip3009"; }
  else if (inner.permit2Authorization && typeof inner.permit2Authorization === "object") { raw = inner.permit2Authorization.deadline; form = "permit2"; }
  if (form === null) return null;
  const expiresAt = uintValue(raw);
  if (expiresAt === null) return null;
  // The window our accept names. A v2 payment's accept is matched field for
  // field against our offer before this runs; an older payment's is not, so
  // what it echoes there is the buyer's own word and is not read (null: the
  // value every route here advertises).
  const mts = payload.x402Version === 2 ? Number(payload?.accepted?.maxTimeoutSeconds) : NaN;
  return { expiresAt, form, maxTimeoutSeconds: Number.isFinite(mts) && mts > 0 ? mts : null };
}

/** Seconds of validity a payment for `slug` must still carry when it arrives,
 *  or 0 when the route has no floor. */
export function requiredEvmSecondsFor(slug, maxTimeoutSeconds = DEFAULT_MAX_TIMEOUT_SECONDS) {
  const run = evmRunSecondsFor(slug);
  if (!(run > 0)) return 0;
  const cap = (Number(maxTimeoutSeconds) > 0 ? Number(maxTimeoutSeconds) : DEFAULT_MAX_TIMEOUT_SECONDS) - CLIENT_SLACK_SECONDS;
  const required = Math.min(run + SETTLE_RULE_SECONDS, cap);
  // Nothing to demand beyond what the facilitator already demands.
  return required > SETTLE_RULE_SECONDS ? required : 0;
}

export function evmValidityMode(env = process.env) {
  const v = String(env.EVM_VALIDITY_FLOOR || "").trim().toLowerCase();
  if (v === "off" || v === "log" || v === "enforce") return v;
  return env.FREE_MODE === "true" ? "log" : "enforce";
}

/**
 * Pure decision: returns null when the payment may run, else the refusal
 * { remaining, required, message }. Exported for offline tests.
 */
export function evmValidityShortfall(headerValue, slug, { nowMs = Date.now() } = {}) {
  const exp = evmCredentialExpiry(headerValue);
  if (!exp) return null;
  const required = requiredEvmSecondsFor(slug, exp.maxTimeoutSeconds ?? DEFAULT_MAX_TIMEOUT_SECONDS);
  if (!required) return null;
  const remaining = exp.expiresAt - nowMs / 1000;
  if (remaining >= required) return null;
  const field = exp.form === "permit2" ? "deadline" : "validBefore";
  return {
    remaining, required,
    message: `Payment authorization expires too soon for this route: about ${Math.max(0, Math.floor(remaining))} s remain before its ${field}, and ${slug} settles this authorization only after its work is done, which needs about ${required} s. It would expire before it could settle. You have not been charged. Request a fresh 402 and pay it at once, or sign with ${field} at least ${required} s ahead.`,
  };
}

/** Seconds allowed, after a handler's work ends, for the response to reach the
 *  paywall and the facilitator's settle-time verify, on top of its own 6 s. */
export const SETTLE_MARGIN_SECONDS = 4;

/**
 * Milliseconds until this request's EVM authorization meets the facilitator's
 * settle-time rule (validBefore less 6 s), after which it can no longer
 * settle; null when the request carries no EVM authorization, or one whose
 * expiry no longer matters (paymentExpiryBinds, src/settle-first.js: its money
 * is taken). May be zero or negative.
 */
export function evmCredentialSettleableMs(req, { nowMs = Date.now() } = {}) {
  const exp = paymentExpiryBinds(req) ? evmCredentialExpiry(paymentHeaderOf(req)) : null;
  const window = runWindowEndsAt(req);
  if (!exp) return window == null ? null : window - nowMs;
  const fromHeader = exp.expiresAt * 1000 - nowMs - SETTLE_RULE_SECONDS * 1000;
  return window == null ? fromHeader : Math.min(fromHeader, window - nowMs);
}

// A gate that settles by its own clock (src/referral-gate.js) presents the
// moment its run must have ended as the end of the request's settleable
// window: every reader of that window (the chat tiers' attempt timeouts, a
// handler's own budget) then ends its upstream work by it, exactly as it
// would for an authorization expiring then. It can only shorten the window
// the payment header gives, never extend it. Own property. Several presenters
// may speak for one request (the connector's deadline, a payment's own
// expiry, a challenge's life): the earliest moment any of them names stands.
//
// Two kinds of moment, kept apart. A PAYMENT's expiry (the default) stops
// mattering once its money is taken (paymentExpiryBinds, src/settle-first.js),
// so the window it presented is then read as absent. A CALLER's own deadline
// (`caller: true`: the connector, the referral gate) is when the caller stops
// waiting for the answer, and stands whatever the payment did.
const RUN_WINDOW = "__a402RunWindowEndsAt";
const CALLER_WINDOW = "__a402CallerWindowEndsAt";
const ownMoment = (req, key) => (req && typeof req === "object" && Object.hasOwn(req, key) && Number.isFinite(req[key]) ? req[key] : null);
/** Present `endsAtMs` (epoch ms) as the end of this request's settleable
 *  window; a later moment than one already presented changes nothing. */
export function presentRunWindow(req, endsAtMs, { caller = false } = {}) {
  if (!req || typeof req !== "object" || !Number.isFinite(endsAtMs)) return false;
  const key = caller ? CALLER_WINDOW : RUN_WINDOW;
  const value = Math.min(ownMoment(req, key) ?? Infinity, Number(endsAtMs));
  try { Object.defineProperty(req, key, { value, enumerable: false, configurable: true }); return true; } catch { return false; }
}
// When the payment itself stops being settleable, where the window presented for
// the run is longer (src/rail-validity.js leaves a quick call a minimum): a run
// may gamble on a payment's last seconds, a seller is never paid on them.
const PAYMENT_ENDS = "__a402PaymentSettleableUntil";
/** Present the moment this request's payment stops being settleable, as read. */
export function presentPaymentEnd(req, endsAtMs) {
  if (!req || typeof req !== "object" || !Number.isFinite(endsAtMs)) return false;
  try { Object.defineProperty(req, PAYMENT_ENDS, { value: Math.min(ownMoment(req, PAYMENT_ENDS) ?? Infinity, Number(endsAtMs)), enumerable: false, configurable: true }); return true; } catch { return false; }
}
/** Until when an outside seller may be paid for this request (epoch ms): its
 *  window's end, and never past the payment's own; null with neither. */
export function sellerWindowEndsAt(req) {
  const ends = Math.min(runWindowEndsAt(req) ?? Infinity, (paymentExpiryBinds(req) ? ownMoment(req, PAYMENT_ENDS) : null) ?? Infinity);
  return ends === Infinity ? null : ends;
}
/** evmCredentialSettleableMs as a handler that pays an outside seller reads it. */
export function sellerSettleableMs(req, { nowMs = Date.now() } = {}) {
  const ms = evmCredentialSettleableMs(req, { nowMs }), ends = sellerWindowEndsAt(req);
  return ends == null ? ms : Math.min(ms ?? Infinity, ends - nowMs);
}

/** Until when this request's payment can settle (epoch ms) while its money is
 *  still to be taken, an armed run included: its header's expiry and the
 *  moments presented for the payment, never a caller's deadline. For a run
 *  that chooses when it settles (src/tools/batch-kit.js). Null with none. */
export function paymentSettleableUntil(req) {
  const exp = evmCredentialExpiry(paymentHeaderOf(req));
  const ends = Math.min(exp ? (exp.expiresAt - SETTLE_RULE_SECONDS) * 1000 : Infinity, ownMoment(req, RUN_WINDOW) ?? Infinity, ownMoment(req, PAYMENT_ENDS) ?? Infinity);
  return ends === Infinity ? null : ends;
}

/** The presented window end (epoch ms) that still applies, or null. */
export function runWindowEndsAt(req) {
  const ends = Math.min(ownMoment(req, CALLER_WINDOW) ?? Infinity, (paymentExpiryBinds(req) ? ownMoment(req, RUN_WINDOW) : null) ?? Infinity);
  return ends === Infinity ? null : ends;
}

/** A handler that buys from an outside seller for a buyer's request SIGNS only while
 *  the buyer's authorization keeps at least this much settleable life: the
 *  settle margin (SETTLE_MARGIN_SECONDS) plus a few seconds for the seller to
 *  answer. Checked before resolution AND again at the moment of signing
 *  (evmSellerSignBy), so time spent reading the seller's bare 402 cannot push
 *  a signature past it. */
export const EVM_SELLER_ALLOWANCE_MS = 8000;

/** The epoch ms after which a seller payment made for this request must not be
 *  signed (null when the request carries no EVM authorization). */
export function evmSellerSignBy(req, { nowMs = Date.now() } = {}) {
  const ms = sellerSettleableMs(req, { nowMs });
  return ms == null ? null : nowMs + ms - EVM_SELLER_ALLOWANCE_MS;
}

/**
 * Milliseconds of this request's EVM authorization left for work that must end
 * before its settlement can happen (validBefore, less the facilitator's rule
 * and the settle margin), or null when the request carries no EVM
 * authorization. May be zero or negative. A handler that spends before the
 * buyer settles bounds its own deadlines by it.
 */
export function evmCredentialBudgetMs(req, { nowMs = Date.now() } = {}) {
  const ms = evmCredentialSettleableMs(req, { nowMs });
  return ms == null ? null : ms - SETTLE_MARGIN_SECONDS * 1000;
}

/** The refusal record's reason for a payment refused here. */
export const EVM_VALIDITY_REFUSAL = "evm-validity-too-short";
/** Express-side entry, called by the dispatcher before the handler. Throws a
 *  422 (nothing runs, nothing is charged) only when the mode is enforce. A
 *  request whose money is already taken (the free retry of a payment settled
 *  before a run that failed) meets no floor. */
export function assertEvmValidityCovers(req, slug, { nowMs = Date.now() } = {}) {
  if (!paymentExpiryBinds(req)) return;
  const mode = evmValidityMode();
  if (mode === "off") return;
  const short = evmValidityShortfall(paymentHeaderOf(req), slug, { nowMs });
  if (!short) return;
  if (mode === "log") {
    console.warn(`[evm-validity] would refuse ${slug}: ${Math.max(0, Math.floor(short.remaining))} s of validity left, ${short.required} s needed (EVM_VALIDITY_FLOOR is log; enforce refuses)`);
    return;
  }
  // Seen like any other refused payment: one log line, and a mark the refusal
  // record reads (a 422 is in it only when marked). No payer is named.
  console.warn(`[evm-validity] refused ${slug}: ${Math.max(0, Math.floor(short.remaining))} s of validity left, ${short.required} s needed`);
  markPaymentRefusal(req, EVM_VALIDITY_REFUSAL);
  throw Object.assign(new Error(short.message), { statusCode: 422 });
}
