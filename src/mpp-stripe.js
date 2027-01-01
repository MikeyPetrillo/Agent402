// Native MPP `stripe/charge` — accept CARD payments over the MPP wire via
// Stripe Shared Payment Tokens (SPTs). The first non-crypto buyer path: an
// agent presents a Stripe SPT (issued by its Link Agent Wallet), we mint a
// stripe/charge challenge, and settle a PaymentIntent to our Stripe balance.
// Docs: https://docs.stripe.com/payments/machine/mpp . The WIRE SHAPE was
// sandbox-validated 2026-08-20 (`npx mppx validate --yes` against a minimal
// mppx.charge() server, Payment [stripe] successful) - that proved the
// challenge/credential shapes, NOT this gate: its first live buy (Link SPT,
// 2026-08-26) was refused by the pre-handler validate, see
// validateStripeCredential. Live proof of the gate = the link-cli buy.
//
// Structurally the SAME gate as src/mpp-tempo.js (validate before the handler,
// buffer the response, settle ONLY after a <400, replay with a Payment-Receipt)
// but with three deliberate differences:
//   1. The challenge-signing secret is DERIVED from the Stripe secret key
//      (HMAC(STRIPE_SECRET_KEY, "mpp-challenge-signing"), base64) exactly as
//      Stripe's own docs specify - NOT our MPP_SECRET_KEY. So stripe/charge
//      challenges verify against Stripe's convention while evm/tempo keep ours.
//   2. Settlement is a Stripe PaymentIntent (Method.broadcastCredential runs
//      the mppx stripe method's verify -> createPaymentIntent), authoritative
//      by return value - there is no relay that can report failure for a
//      settled charge, so no chain-truth confirm is needed (unlike tempo).
//      A capture with NO answer is not a refusal: see settleStripeCredential.
//   3. Cards have a $0.50 minimum (SPT), so stripe/charge is offered ONLY on
//      routes priced >= $0.50 - a challenge is never minted below that.
//
// Rollout switch = STRIPE_SECRET_KEY + STRIPE_PROFILE_ID both present. Unset =
// not mounted, no stripe challenge on any 402 (pure evm/tempo/x402).
import { challengeKindOf, challengeKindRefusal } from "./challenge-kind.js";
import { newStripeClient } from "./stripe-api-version.js";
import { sharedClaimRequired } from "./replay-topology.js";
import { drainSignal } from "./drain-abort.js";
import { usdToBaseUnits, usdToTokenDecimalString } from "./base-units.js";
import { Challenge, Expires, Method, Store } from "mppx";
import { readCredential, canonicalCredential } from "./mpp-credential.js";
import { receiptHeader as stripeReceiptHeader, txFromReceiptHeader as stripeTxFromReceiptHeader } from "./mpp-receipt.js";
import { stripe as stripeMethods } from "mppx/server";
import { createHmac } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { mppProblem, markMppProblem, sendMppProblem } from "./mpp-problem.js";
import { chargeCancelledForClientGone, markSettleSent, CLIENT_GONE_TEXT } from "./hangup-settlement.js";
import { challengeLifeShortfall, challengeLifeReason, presentChallengeWindow } from "./challenge-life.js";
import { mppChallengesSuppressed } from "./mpp-fallback.js";
import { isChargeableAnswer } from "./chargeable-answer.js";
import { cardCaptureCents } from "./stream-cap-cut.js";

export const STRIPE_MIN_USD = 0.50; // SPT card minimum (docs.stripe.com/payments/machine)
const CHALLENGE_TIMEOUT_SECONDS = 300;
/** The run seconds a card route with no measured bound of its own is given
 *  when its challenge's remaining life is checked (src/challenge-life.js). */
export const STRIPE_DEFAULT_RUN_SECONDS = 20;

export function stripeEnabled() {
  return Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PROFILE_ID);
}
/** Discovery metadata for /openapi.json x-payment-info (null unless enabled —
 *  never advertise stripe/charge on any operation when the gate is dormant).
 *  minUsd is the SPT card floor; only routes >= it are stripe-payable. */
export function stripeDiscoveryInfo() {
  if (!stripeEnabled()) return null;
  return { minUsd: STRIPE_MIN_USD, currency: "usd", profileId: stripeProfileId() };
}
function stripeSecretKey() { return process.env.STRIPE_SECRET_KEY || ""; }
function stripeProfileId() { return process.env.STRIPE_PROFILE_ID || ""; }
function realmDefault() { try { return new URL(process.env.BASE_URL || "https://agent402.tools").host; } catch { return "agent402.tools"; } }

// The MPP challenge-signing secret, DERIVED from the Stripe key per the docs.
function challengeSecret() {
  return createHmac("sha256", stripeSecretKey()).update("mpp-challenge-signing").digest("base64");
}

// The mppx stripe/charge Method.Server, cached and rebuilt only when the key
// or profile changes (same memo discipline as the tempo method). Lazily builds
// a Stripe client so this module imports with no key present (offline tests).
let cachedMethod = null;
let cachedClient = null;
let cachedKeyProfile = "";
function stripeMethod() {
  const key = stripeSecretKey();
  const profile = stripeProfileId();
  const sig = `${key}|${profile}`;
  if (cachedMethod && cachedKeyProfile === sig) return cachedMethod;
  cachedClient = newStripeClient(key);
  cachedMethod = methodOver(cachedClient);
  cachedKeyProfile = sig;
  return cachedMethod;
}
/** The client a capture goes through. Each capture gets a method of its own:
 *  mppx keeps a record of every charge in the method's store, and refuses a
 *  credential it has seen before anything is sent. What was sent, and whether
 *  it charged, is read from Stripe's own record and this gate's replay guard
 *  only, so "refused before any charge was attempted" below stays true.
 *  Since mppx 0.26.0 a card method with no `store` refuses to construct, so
 *  each method is given an in-memory store of its own: the per-method record
 *  mppx kept by default up to 0.25.0. It is never the replay protection (that
 *  is this gate's replay guard, shared across replicas). */
function captureClient() { stripeMethod(); return cachedClient; }
function methodOver(client) {
  return stripeMethods.spt({
    client: tracedClient(client),
    networkId: stripeProfileId(),
    paymentMethodTypes: ["card"],
    livemode: !stripeSecretKey().includes("_test_"),
    store: Store.memory(),
  });
}

// What one capture sent to Stripe and what came back. mppx reports every
// failure of its PaymentIntent call as one error carrying a message only, so
// the client it is given records the call here (per capture, by async
// context): whether the request was sent at all, Stripe's own error or
// result, and the exact parameters and idempotency key, which a second send
// needs. Each send is ONE HTTP attempt (no SDK retry): a retried send that
// Stripe answers from its idempotency record cannot be told from a credential
// presented twice, and the capture makes its own single second send below.
const captureTrace = new AsyncLocalStorage();
function tracedClient(real) {
  return {
    paymentIntents: {
      create: async (params, options) => {
        const t = captureTrace.getStore();
        // Its own bound, not the SDK's 80 s (see STRIPE_CAPTURE_TIMEOUT_MS).
        const opts = { ...options, maxNetworkRetries: 0, timeout: t?.timeoutMs ?? STRIPE_CAPTURE_TIMEOUT_MS };
        // A stream our own time limit cut captures only its delivered part
        // (src/stream-cap-cut.js cardCaptureCents): a lower amount than the
        // credential signed for, never a higher one.
        if (t && Number.isInteger(t.amountCents) && t.amountCents > 0 && t.amountCents < Number(params?.amount)) params = { ...params, amount: t.amountCents };
        if (t) { t.sent = true; t.client = real; t.params = params; t.options = opts; }
        try {
          const r = await real.paymentIntents.create(params, opts);
          if (t) t.result = r;
          return r;
        } catch (e) {
          if (t) t.error = e;
          throw e;
        }
      },
    },
  };
}

// Integer cents by the same half-up rule every rail uses (src/base-units.js).
const usdToCents = (usd) => Number(usdToBaseUnits(Number(usd), 2));

/** Mint one stripe/charge challenge for a route priced >= $0.50. Returns the
 *  WWW-Authenticate "Payment id=…" value, or null when disabled/underpriced.
 *  amount is integer CENTS as a string, decimals 2, currency usd, our profile
 *  as methodDetails.networkId - the exact shape mppx validate accepted. */
export function mintStripeChallenge({ priceUsd, description, realm, secretKey } = {}) {
  if (!stripeEnabled()) return null;
  const amount = Number(priceUsd);
  if (!Number.isFinite(amount) || amount < STRIPE_MIN_USD) return null; // card minimum
  try {
    // The stripe/charge request schema takes a DECIMAL dollar `amount` (e.g.
    // "0.50") and REQUIRES `paymentMethodTypes`; mppx's transform runs
    // parseUnits(amount, decimals) to the cents stored on the wire and folds
    // networkId + paymentMethodTypes into methodDetails. Passing cents here
    // would 100x the charge (parseUnits("50",2) = 5000). Byte-shape proven
    // by `npx mppx validate` 2026-08-20.
    const challenge = Challenge.fromMethod(stripeMethod(), {
      realm: realm || realmDefault(),
      expires: new Date(Date.now() + CHALLENGE_TIMEOUT_SECONDS * 1000),
      request: {
        amount: usdToTokenDecimalString(amount, 2),
        currency: "usd",
        decimals: 2,
        networkId: stripeProfileId(),
        paymentMethodTypes: ["card"],
        ...(description ? { description: String(description).slice(0, 200) } : {}),
      },
      secretKey: secretKey || challengeSecret(),
    });
    return Challenge.serialize(challenge);
  } catch (e) {
    console.warn(`[mpp-stripe] mintStripeChallenge failed: ${String(e?.message || e).slice(0, 200)}`);
    return null;
  }
}

const isStripeCredential = (auth) => {
  if (!auth || !/^Payment\s/i.test(auth)) return false;
  try { const c = readCredential(auth); return c?.challenge?.method === "stripe" && (c.challenge.intent || "charge") === "charge"; }
  catch { return false; }
};

/** BINDING CHECK — before any Stripe API call, prove this credential carries a
 *  challenge WE minted (HMAC over the Stripe-derived secret), for our profile,
 *  unexpired, at >= this route's price. Same defense as the tempo gate: without
 *  it a buyer could forge a $0.50 challenge to any networkId and be served any
 *  route. Pure/synchronous/never throws. Exported for tests. */
export function checkStripeCredentialBinding(authorizationHeader, { secretKey, realm, priceFor, method, path, req = null, now = Date.now() } = {}) {
  const bad = (reason) => ({ ok: false, reason });
  let credential;
  try { credential = readCredential(authorizationHeader); } catch { return bad("credential does not deserialize"); }
  const ch = credential?.challenge;
  if (!ch || ch.method !== "stripe" || (ch.intent || "charge") !== "charge") return bad("not a stripe/charge challenge");
  const sk = secretKey || challengeSecret();
  let verified = false;
  try { verified = Challenge.verify(ch, { secretKey: sk }); } catch { verified = false; }
  if (!verified) return bad("challenge id does not HMAC-verify - not minted by this server");
  if (realm && ch.realm !== realm) return bad(`challenge realm ${JSON.stringify(ch.realm)} is not ours`);
  const exp = Date.parse(ch.expires);
  if (!Number.isFinite(exp) || exp <= now) return bad("challenge expired");
  // A challenge minted for something other than a catalog call buys none (src/challenge-kind.js).
  const kind = challengeKindOf(ch);
  if (kind) return bad(challengeKindRefusal(kind));
  const r = ch.request || {};
  if (String(r.currency || "").toLowerCase() !== "usd") return bad("challenge currency is not usd");
  const networkId = r.methodDetails?.networkId ?? r.networkId;
  if (String(networkId || "") !== stripeProfileId()) return bad("challenge networkId is not this server's Stripe profile");
  const item = typeof priceFor === "function" ? priceFor(method, path, req) : null;
  const priceUsd = Number(item?.priceUsd);
  if (!(priceUsd >= STRIPE_MIN_USD)) return bad(`route price ${priceUsd} is below the $${STRIPE_MIN_USD} card minimum - stripe/charge is not offered here`);
  if (item.identityBound) return bad("this route is wallet-identity bound; Stripe credentials carry no verified wallet payer - pay it over an x402 rail");
  // A route that pays an outside seller from our wallet is sold for a wallet
  // payment only (src/third-party-routes.js), never for a card.
  if (item.paysThirdParty) return bad("this route buys from an outside seller with our wallet and is sold for a wallet payment only (x402, or MPP on a chain) - not by card");
  const expected = usdToCents(priceUsd);
  let amount;
  try { amount = parseInt(String(r.amount), 10); } catch { return bad("challenge amount is not an integer cents string"); }
  if (!Number.isFinite(amount)) return bad("challenge amount is not an integer cents string");
  if (amount < expected) return bad(`challenge amount ${amount} is below this route's price ${expected} cents`);
  // The capture runs after the handler and asserts the expiry again: a
  // challenge that would expire during the run is refused before it.
  const short = challengeLifeShortfall({ expiresAtMs: exp, runSeconds: item.runSeconds, defaultRunSeconds: STRIPE_DEFAULT_RUN_SECONDS, nowMs: now });
  if (short) return bad(challengeLifeReason(short));
  return { ok: true, challenge: ch, amountCents: amount, expectedCents: expected, longRunning: item.longRunning === true, sharedClaim: item.sharedClaim === true, expiresAtMs: exp };
}

/** Non-mutating pre-check, run BEFORE the handler: is this a well-formed,
 *  unexpired stripe/charge credential carrying an SPT?
 *
 *  Structural only, never touches Stripe. mppx's stripe method has NO
 *  `validate` step - its only operation is `verify`, which CREATES the
 *  PaymentIntent (the charge) - so `Method.validateCredential` throws
 *  "stripe/charge does not support non-mutating credential validation" for
 *  every credential. That is what the first live Link buy hit (2026-08-26):
 *  every card credential was refused before the handler ran, and the injected
 *  stubs in test-mpp-stripe never saw it. The checks mppx would have made
 *  before charging (method/intent dispatch, expiry, payload schema) are done
 *  here with its own primitives; HMAC binding + amount are already checked by
 *  checkStripeCredentialBinding, and the charge itself is settle()'s job. */
export async function validateStripeCredential(authorizationHeader) {
  try {
    const credential = readCredential(String(authorizationHeader || ""));
    const method = stripeMethod();
    if (credential.challenge.method !== method.name || credential.challenge.intent !== method.intent) {
      const m = String(credential.challenge.method).replace(/[^\w.-]/g, "").slice(0, 32), it = String(credential.challenge.intent).replace(/[^\w.-]/g, "").slice(0, 32);
      return { ok: false, error: `no registered method for ${m}/${it}`, reason: "the credential is not a stripe/charge credential" };
    }
    Expires.assert(credential.challenge.expires, credential.challenge.id);
    const parsed = method.schema.credential.payload.safeParse(credential.payload);
    if (!parsed.success) return { ok: false, error: "Invalid credential payload: missing or malformed spt", reason: "the credential carries no Shared Payment Token" };
    if (!/^spt_/.test(String(parsed.data.spt))) return { ok: false, error: "spt does not look like a Shared Payment Token id", reason: "the credential carries no Shared Payment Token" };
    return { ok: true, validation: { spt: parsed.data.spt, externalId: parsed.data.externalId } };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 300), reason: "the Stripe credential failed validation" };
  }
}

/** Before the handler runs: ask Stripe whether this Shared Payment Token
 *  exists, is still active, and has at least `amountCents` left under its
 *  limits. The structural check above cannot tell a real token from any
 *  string that starts with "spt_", and the charge itself only happens after
 *  the paid handler has run, so without this a made-up token ran the handler
 *  (and spent upstream) before the capture failed. Read-only on Stripe's side.
 *  Fails closed: no answer from Stripe refuses the call, uncharged. */
const SPT_API_VERSION = "2026-07-29.preview"; // the version mppx's stripe method uses for SPTs
/** The payment method types, as Stripe names them in a granted token's
 *  `payment_method_details.type`, that are certainly NOT backed by a card:
 *  buy now, pay later (every type Stripe lists as one: `affirm`,
 *  `afterpay_clearpay`, `alma`, `billie`, `klarna`, `kriya`, `mondu`,
 *  `scalapay`, `sequra`, `sunbit`, `zip`). A token of one of these types is
 *  refused before the handler runs: the capture confirms at once with
 *  redirects forbidden (mppx: automatic_payment_methods, allow_redirects
 *  "never"), and a pay later method needs the buyer's redirect, so it would
 *  fail after the paid work. A narrow named list: `card` (Apple Pay, Google
 *  Pay and Link cards included), `link`, and a type that is absent or not on
 *  the list are answered exactly as before.
 *  `link` is accepted, decided on Stripe's own reference: the granted token's
 *  `payment_method_details.type` enum is `affirm`, `card`, `klarna` and
 *  `link`; a `link` PaymentMethod pays with the buyer's saved Link details
 *  (a card, or a US bank account through Instant Bank Payments), and Instant
 *  Bank Payments confirm at once with no redirect and settle on the card
 *  timeline, so a `link` token captures like a card token after the handler.
 *  scripts/test-mpp-stripe.js pins the documented enum to this split. */
export const NON_CARD_SPT_TYPES = Object.freeze(new Set(["affirm", "afterpay_clearpay", "alma", "billie", "klarna", "kriya", "mondu", "scalapay", "sequra", "sunbit", "zip"]));
/** The named non-card type of a granted token, or null when the token is
 *  card-backed, names no type, or names a type not on the list. */
export function nonCardTokenType(token) {
  const raw = token?.payment_method_details?.type;
  if (typeof raw !== "string") return null;
  const type = raw.trim().toLowerCase();
  return NON_CARD_SPT_TYPES.has(type) ? type : null;
}
export async function checkGrantedToken(spt, amountCents, { fetchImpl = fetch, secretKey = stripeSecretKey(), now = Date.now() } = {}) {
  if (!secretKey) return { ok: false, reason: "card payments are not configured" };
  let res;
  try {
    res = await fetchImpl(`https://api.stripe.com/v1/shared_payment/granted_tokens/${encodeURIComponent(spt)}`, {
      headers: { Authorization: `Bearer ${secretKey}`, "Stripe-Version": SPT_API_VERSION },
      signal: AbortSignal.timeout(8_000),
    });
  } catch { return { ok: false, unavailable: true, reason: "Stripe could not be reached to check the payment token" }; }
  if (res.status === 404) return { ok: false, reason: "Stripe does not know this payment token" };
  if (!res.ok) return { ok: false, unavailable: res.status >= 500 || res.status === 429, reason: `Stripe refused the payment token check (HTTP ${res.status})` };
  let t;
  try { t = await res.json(); } catch { return { ok: false, unavailable: true, reason: "Stripe returned an unreadable payment token" }; }
  const nonCard = nonCardTokenType(t);
  if (nonCard) return { ok: false, notCard: nonCard, reason: `the payment token is not backed by a card (${nonCard}); card payments here take a card or Link token only. Nothing was charged` };
  if (t?.deactivated_at || t?.deactivated_reason) return { ok: false, reason: `the payment token is no longer active (${String(t.deactivated_reason || "deactivated").slice(0, 20)})` };
  const lim = t?.usage_limits || {};
  if (Number.isFinite(lim.expires_at) && lim.expires_at * 1000 <= now) return { ok: false, reason: "the payment token has expired" };
  if (lim.currency && String(lim.currency).toLowerCase() !== "usd") return { ok: false, reason: "the payment token is not in USD" };
  if (Number.isFinite(lim.max_amount)) {
    const used = Number(t?.usage_details?.amount_captured?.value) || 0;
    if (lim.max_amount - used < amountCents) return { ok: false, reason: "the payment token's remaining limit is below this price" };
  }
  return { ok: true };
}

// A PaymentIntent in one of these states took no money and takes none unless
// the buyer acts on it again.
const UNCHARGED_INTENT_STATES = new Set(["requires_payment_method", "requires_action", "requires_confirmation", "canceled"]);
/** Stripe's HTTP status on an error, or 0 when there was no answer. */
const stripeStatusOf = (e) => { const n = Number(e?.statusCode); return Number.isInteger(n) ? n : 0; };
// Stripe ANSWERED and refused: a decline or a request error. 409 (the same
// idempotency key is still being processed) and 408 are not answers about the
// charge.
const refusedByStripe = (e) => { const sc = stripeStatusOf(e); return sc >= 400 && sc < 500 && sc !== 409 && sc !== 408; };
const receiptFor = (pi) => ({ method: "stripe", status: "success", timestamp: new Date().toISOString(), reference: pi.id });
const intentRef = (pi) => (typeof pi?.id === "string" && /^pi_[A-Za-z0-9_]{1,200}$/.test(pi.id) ? pi.id : null);
/** How long the capture's first send waits for Stripe's answer, and how long
 *  its one second send waits (each one HTTP attempt). The buyer's answer is
 *  held while they run, after the handler has already taken its share of the
 *  CDN's 100 s no-byte window (src/cdn-sync-window.js): the SDK's own 80 s
 *  plus a 15 s second send could hold it 95 s, past that window whatever the
 *  handler took. 20 s and 10 s hold it at most 30 s, so a route inside its
 *  card run budget (STRIPE_DEFAULT_RUN_SECONDS, 20 s) answers by about 50 s
 *  with room to spare, while a PaymentIntent create, which Stripe normally
 *  answers in a few seconds, still has several times that to land. A send
 *  that runs out is not a refusal: it is read back under the same key. */
export const STRIPE_CAPTURE_TIMEOUT_MS = 20_000;
export const STRIPE_RESEND_TIMEOUT_MS = 10_000;

// Stripe's error text can carry the idempotency key (a 409 names it), and the
// key carries the payment token (mppx: mpp_<challenge id>_<token>). The
// operator log keeps the rest of the text and none of either.
export function scrubStripeErrorText(text) {
  return String(text ?? "")
    .replace(/\bmpp_[A-Za-z0-9_-]+/g, "[idempotency key]")
    .replace(/\bspt_[A-Za-z0-9_-]+/g, "[payment token]");
}

/** Terminal — settles the card via a Stripe PaymentIntent (mppx stripe method's
 *  broadcast -> createPaymentIntent with the SPT). Call ONLY after a <400
 *  handler response. Three outcomes:
 *    { ok: true, receipt }                      captured;
 *    { ok: false, error, reason }               DEFINITIVE: nothing was charged
 *      (the request never left, Stripe answered a decline or a request error,
 *      or the PaymentIntent stands in a state that took no money);
 *    { ok: false, unconfirmed: true, reference, challengeId, error, reason }
 *      the outcome is not known (no answer, a connection error, a 5xx, a
 *      PaymentIntent still processing, anything unclassified) and one second
 *      send under the SAME idempotency key did not settle it either. Stripe
 *      answers a repeated key from the first request's record, so the second
 *      send reads the first one's outcome when it reached Stripe and makes the
 *      charge once when it did not; a PaymentIntent it returns as succeeded is
 *      this capture's own and is reported as captured. A FIRST send Stripe
 *      answers from its record (an earlier request with this credential made
 *      the PaymentIntent) is unconfirmed too, with `replayed: true`, unless
 *      that PaymentIntent took no money.
 *  `reference` is the PaymentIntent id when Stripe named one. */
export async function settleStripeCredential(authorizationHeader, { client = null, captureTimeoutMs = STRIPE_CAPTURE_TIMEOUT_MS, resendTimeoutMs = STRIPE_RESEND_TIMEOUT_MS, amountCents = null } = {}) {
  const trace = { sent: false, timeoutMs: captureTimeoutMs, amountCents: Number.isInteger(amountCents) && amountCents > 0 ? amountCents : null };
  // 900, not 300: Stripe's permission errors put the fix ("Enabling X
  // permissions on this key would allow this request") past char 300, and
  // the first live buy's log cut it off. Operator log only - the buyer sees
  // `reason`, never Stripe's words.
  // Scrubbed of the idempotency key and the payment token (scrubStripeErrorText).
  const words = (e) => scrubStripeErrorText(String(e?.message || e)).slice(0, 900);
  const refused = (e, reason = "Stripe declined the charge") => ({ ok: false, error: words(e), reason });
  let thrown;
  try {
    const receipt = await captureTrace.run(trace, () => Method.broadcastCredential([methodOver(client || captureClient())], canonicalCredential(authorizationHeader) || authorizationHeader));
    return { ok: true, receipt };
  } catch (e) { thrown = e; }
  // Nothing was sent to Stripe (an expired challenge, a malformed payload).
  if (!trace.sent) return refused(thrown, "the credential was refused before any charge was attempted");
  let challengeId = null;
  try { challengeId = String(readCredential(authorizationHeader).challenge.id).slice(0, 120); } catch { /* the note goes without it */ }
  const unconfirmed = (e, pi = null) => ({ ok: false, unconfirmed: true, reference: intentRef(pi), challengeId, error: words(e), reason: "Stripe did not confirm whether the charge went through" });
  // Stripe returned a PaymentIntent and mppx refused it.
  if (trace.result) {
    const pi = trace.result;
    // The first send answered from Stripe's idempotency record: an earlier
    // request with this credential made the PaymentIntent. Nothing new is
    // charged by this one, but what the earlier one took is not known here:
    // if it charged and that request was never served, the buyer is charged
    // and unserved. So unless the PaymentIntent took no money, this is not
    // confirmed, and the row it books (keyed on that PaymentIntent, the same
    // key the earlier request's own row would have) is read back
    // (src/stripe-unconfirmed-readback.js): voided when the earlier request
    // was served and booked as a sale under it, kept owed when it was not.
    if (pi.lastResponse?.headers?.["idempotent-replayed"] === "true") {
      if (UNCHARGED_INTENT_STATES.has(pi.status)) return refused(thrown, "this credential was already processed by an earlier request, and its charge took no money");
      return { ...unconfirmed(thrown, pi), replayed: true };
    }
    if (pi.status === "succeeded" && intentRef(pi)) return { ok: true, receipt: receiptFor(pi), recovered: true };
    if (UNCHARGED_INTENT_STATES.has(pi.status)) return refused(thrown, "Stripe did not complete the charge");
    return unconfirmed(thrown, pi);
  }
  if (trace.error && refusedByStripe(trace.error)) return refused(thrown);
  // No answer about the charge. One second send, same parameters, same key.
  try {
    const pi = await trace.client.paymentIntents.create(trace.params, { ...trace.options, maxNetworkRetries: 0, timeout: resendTimeoutMs });
    if (pi?.status === "succeeded" && intentRef(pi)) return { ok: true, receipt: receiptFor(pi), recovered: true };
    if (UNCHARGED_INTENT_STATES.has(pi?.status)) return refused(thrown, "Stripe did not complete the charge");
    return unconfirmed(thrown, pi);
  } catch (e2) {
    if (refusedByStripe(e2)) return refused(e2);
    return unconfirmed(e2);
  }
}

/** What the buyer is told when a capture's outcome is not known. */
export const STRIPE_UNCONFIRMED_TEXT = "Payment not confirmed: Stripe did not answer whether the card charge went through, so this request was not served. The charge is recorded for review: if the card was charged, it is refunded. This credential is spent; request the resource again for a fresh challenge.";

/** The refund-ledger row for a capture whose outcome is not known
 *  (recordRefundOwed's arguments): a card debt on the mpp-stripe wire, keyed
 *  on the PaymentIntent when Stripe named one, else on the request. The note
 *  says how the row is resolved and names the challenge id the PaymentIntent
 *  carries in its metadata (mpp_challenge_id), which is how it is found. */
export function unconfirmedCaptureDebt({ slug, priceUsd, httpStatus = 402, synthetic = false, requestId = null, reference = null, challengeId = null } = {}) {
  return {
    slug,
    network: "stripe",
    payer: null,
    priceUsd: Number(priceUsd) || 0,
    tx: reference || null,
    httpStatus,
    synthetic,
    wire: "mpp-stripe",
    requestId,
    note: `card capture unconfirmed: refund if Stripe shows the charge, else void${challengeId ? `; PaymentIntent metadata mpp_challenge_id=${challengeId}` : ""}`,
  };
}

// The Payment-Receipt header and its reverse: the method-agnostic pair in mpp-receipt.js.
export { stripeTxFromReceiptHeader };

// ---------------------------------------------------------------------------
// OUTBOUND: append a stripe/charge challenge to a 402, next to evm/tempo. Only
// on routes priced >= $0.50 (card minimum). No-op unless enabled.
// ---------------------------------------------------------------------------
export function createStripeChallengeAppender({ realm, secretKey, priceFor } = {}) {
  if (!stripeEnabled()) return null;
  return function stripeChallengeAppender(req, res, next) {
    const origWriteHead = res.writeHead;
    res.writeHead = function stripeWriteHead(...args) {
      try {
        // The same question the evm and tempo appenders ask (src/mpp-fallback.js).
        if (res.statusCode === 402 && !mppChallengesSuppressed(req)) {
          const item = typeof priceFor === "function" ? priceFor(req.method, req.path, req) : null;
          const priceUsd = Number(item?.priceUsd);
          if (item && !item.identityBound && !item.paysThirdParty && priceUsd >= STRIPE_MIN_USD) {
            const header = mintStripeChallenge({ priceUsd, realm, secretKey });
            if (header) {
              const existing = res.getHeader("WWW-Authenticate");
              res.setHeader("WWW-Authenticate", existing ? `${existing}, ${header}` : header);
            }
          }
        }
      } catch { /* never break a 402 over an optional challenge */ }
      res.writeHead = origWriteHead;
      return origWriteHead.apply(res, args);
    };
    next();
  };
}

// ---------------------------------------------------------------------------
// INBOUND: settle a stripe/charge credential. Same buffer-then-decide
// discipline as the tempo gate. Refuses to mount without a secret + priceFor.
// ---------------------------------------------------------------------------
export function createStripeGate({ validate = validateStripeCredential, settle = settleStripeCredential, checkToken = checkGrantedToken, replayGuard, secretKey, realm, priceFor, onUnconfirmed = null } = {}) {
  if (!stripeEnabled()) return null;
  if (typeof priceFor !== "function") {
    console.error("[mpp-stripe] REFUSING to mount the Stripe gate: priceFor is required to bind credentials to route prices");
    return null;
  }
  const sk = secretKey || challengeSecret();
  return function stripeGate(req, res, next) {
    const auth = req.headers.authorization;
    if (!isStripeCredential(auth)) return next();

    const binding = checkStripeCredentialBinding(auth, { secretKey: sk, realm, priceFor, method: req.method, path: req.path, req });
    if (!binding.ok) {
      console.warn(`[mpp-stripe] credential rejected before settle(): ${binding.reason}`);
      if (binding.reason !== "not a stripe/charge challenge") {
        const kind = /does not deserialize/.test(binding.reason) ? "malformed-credential"
          : /amount .* below/.test(binding.reason) ? "payment-insufficient"
          : "invalid-challenge";
        markMppProblem(req, res, mppProblem(kind, kind === "malformed-credential" ? "Credential is malformed: the Authorization: Payment value does not decode." : `Challenge is invalid: ${binding.reason}. Request the resource again for a fresh challenge.`));
      }
      return next();
    }

    validate(auth).then(async (v) => {
      if (!v.ok) {
        console.warn(`[mpp-stripe] credential rejected by validate(): ${v.error || "(no error detail)"}`);
        markMppProblem(req, res, mppProblem("verification-failed", `Payment verification failed: ${String(v.reason || "the Stripe credential was rejected").slice(0, 160)}`));
        return next();
      }
      // Stripe confirms the token can pay this price before anything runs.
      const tok = await checkToken(v.validation?.spt, binding.amountCents);
      if (!tok.ok) {
        console.warn(`[mpp-stripe] payment token refused before the handler: ${tok.reason}`);
        if (tok.unavailable) return sendMppProblem(res, mppProblem("verification-failed", "Payment verification failed: the card payment could not be checked right now. Nothing was charged; retry shortly."));
        markMppProblem(req, res, mppProblem("verification-failed", `Payment verification failed: ${String(tok.reason).slice(0, 160)}.`, tok.notCard ? { details: { reason: "token-not-card", paymentMethodType: tok.notCard, charged: false } } : undefined));
        return next();
      }
      req.mppStripeCredential = true;
      const replayKey = replayGuard ? `stripe:${binding.challenge.id}` : null;
      // The payment token is claimed too: one token can be presented under
      // many challenges, and each challenge is claimed on its own, so without
      // this a burst of credentials carrying one token each started a run
      // while only one capture could succeed. Held only while a run is in
      // flight: taken before the handler and released when the run ends,
      // captured or not. A token with limit left may pay again under a new
      // challenge; the challenge claim keeps one credential from paying twice.
      const spt = typeof v.validation?.spt === "string" && v.validation.spt ? v.validation.spt : null;
      const tokenKey = replayGuard && spt ? `stripe-spt:${spt}` : null;
      const unavailable = () => {
        res.setHeader("Retry-After", "5");
        return res.status(503).json({ error: "This route is briefly unavailable: the shared payment store did not answer, so no run was started and the card was not charged. Retry in about 5 seconds.", reason: "replay-store-unavailable" });
      };
      if (replayGuard && replayKey) {
        // The shared claim is required whenever another container may be
        // serving (src/replay-topology.js: more than one replica, a deploy's
        // overlap window, a drain) and always on a long-running or composite
        // route or one whose run costs something real upstream (the item's
        // sharedClaim): with the shared store configured but unreachable it is
        // refused before the handler runs, and nothing is captured.
        const requireShared = sharedClaimRequired({ longRunning: binding.longRunning, costly: binding.sharedClaim === true, draining: drainSignal().aborted });
        const verdict = await replayGuard.begin(replayKey, undefined, { requireShared });
        if (verdict === "unavailable") return unavailable();
        if (verdict !== "ok") return sendMppProblem(res, mppProblem("invalid-challenge", `Challenge is invalid: this credential was already used or is in flight (${verdict}). Request the resource again for a fresh challenge.`));
        if (tokenKey) {
          let tv;
          try { tv = await replayGuard.begin(tokenKey, undefined, { requireShared }); } catch (e) { replayGuard.release(replayKey).catch(() => {}); throw e; }
          if (tv !== "ok") {
            // This credential's challenge was not used: release it, so the
            // same credential can be sent again once the token is free.
            replayGuard.release(replayKey).catch(() => {});
            if (tv === "unavailable") return unavailable();
            return sendMppProblem(res, mppProblem("invalid-challenge", `Challenge is invalid: this credential's payment token ${tv === "inflight" ? "is paying for another request in flight; send this request again once that one has answered" : "has already paid for a request; pay with a new payment token"}. Nothing was charged.`, { details: { reason: `token-${tv}`, charged: false } }));
          }
        }
      }
      const releaseReplay = () => { if (replayGuard && replayKey) replayGuard.release(replayKey).catch(() => {}); if (tokenKey) replayGuard.release(tokenKey).catch(() => {}); };
      const settleReplay = () => { if (replayGuard && replayKey) replayGuard.settle(replayKey).catch(() => {}); if (tokenKey) replayGuard.release(tokenKey).catch(() => {}); };

      req.stripeSettling = true;
      // The capture must begin while the challenge is unexpired: a handler
      // that reads its settleable window ends its upstream work by then.
      presentChallengeWindow(req, binding.expiresAtMs);
      // The stripe credential is the ONLY payment evidence: drop any x402
      // header riding alongside it (same identity-spoof defense as tempo).
      for (const h of ["payment-signature", "x-payment", "payment-identifier", "x-pow-solution"]) delete req.headers[h];

      const originalWriteHead = res.writeHead.bind(res);
      const originalWrite = res.write.bind(res);
      const originalEnd = res.end.bind(res);
      const originalFlushHeaders = typeof res.flushHeaders === "function" ? res.flushHeaders.bind(res) : null;
      let bufferedCalls = [];
      let settled = false;
      let endCalled;
      const endPromise = new Promise((resolve) => { endCalled = resolve; });
      const restore = () => {
        settled = true;
        res.writeHead = originalWriteHead;
        res.write = originalWrite;
        res.end = originalEnd;
        if (originalFlushHeaders) res.flushHeaders = originalFlushHeaders;
      };
      res.writeHead = (...a) => { if (!settled) { bufferedCalls.push(["writeHead", a]); return res; } return originalWriteHead(...a); };
      res.write = (...a) => { if (!settled) { bufferedCalls.push(["write", a]); return true; } return originalWrite(...a); };
      res.end = (...a) => { if (!settled) { bufferedCalls.push(["end", a]); endCalled(); return res; } return originalEnd(...a); };
      if (originalFlushHeaders) res.flushHeaders = () => { if (!settled) { bufferedCalls.push(["flushHeaders", []]); return; } return originalFlushHeaders(); };
      const replay = () => {
        for (const [fn, a] of bufferedCalls) {
          if (fn === "writeHead") originalWriteHead(...a);
          else if (fn === "write") originalWrite(...a);
          else if (fn === "flushHeaders") { if (originalFlushHeaders) originalFlushHeaders(); }
          else originalEnd(...a);
        }
        bufferedCalls = [];
      };

      try { next(); } catch (err) { restore(); releaseReplay(); return next(err); }
      await endPromise;

      if (!isChargeableAnswer(res.statusCode)) {
        // Handler failed — never charge the card, buyer keeps their money.
        restore();
        replay();
        releaseReplay();
        return;
      }
      // A gateway cache hit repeats an answer someone already paid for, and is
      // free on every rail: never capture, and release the credential unused.
      if (req.gatewayCacheHit === true) {
        restore();
        replay();
        releaseReplay();
        return;
      }
      // The buyer left before anything could reach them and the request holds
      // a granted forgiveness ticket (src/hangup-settlement.js): do not
      // capture. The credential stays spent, so it cannot buy a second run;
      // its payment token was not captured and is released.
      // Without a ticket the card is captured as usual and the hang-up hook
      // books the undelivered charge as owed; so is a close during the
      // capture itself.
      if (chargeCancelledForClientGone(req)) {
        bufferedCalls = [];
        restore();
        if (replayGuard && replayKey) replayGuard.settle(replayKey).catch(() => {});
        if (tokenKey) replayGuard.release(tokenKey).catch(() => {});
        console.warn(`[mpp-stripe] client gone before the handler's answer could be sent (${req.method} ${req.path}) - not captured, not charged`);
        try { res.removeHeader("Content-Length"); res.statusCode = 499; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ error: CLIENT_GONE_TEXT, charged: false })); } catch { /* socket already gone */ }
        return;
      }
      // A stream our own time limit cut (src/stream-cap-cut.js): the capture
      // takes only the delivered part, never under the card minimum, so no
      // card row is ever booked owed for it (a card names no wallet to repay).
      const capture = cardCaptureCents(req, binding.amountCents, usdToCents(STRIPE_MIN_USD));
      const captureCents = Number.isInteger(capture) && capture > 0 && capture <= binding.amountCents ? capture : binding.amountCents;
      const lowered = captureCents < binding.amountCents;
      // The charge leaves from here: a close after this did not withhold it.
      markSettleSent(req);
      const b = await settle(auth, lowered ? { amountCents: captureCents } : undefined);
      if (!b.ok && b.unconfirmed === true) {
        // The capture's outcome is not known: the card may have been charged.
        // The buyer is answered 402 and told so, never that nothing was
        // charged; the credential stays spent; and once that answer is
        // written the possible charge is booked as owed (onUnconfirmed), so
        // it is refunded if Stripe shows it and voided if not.
        console.error(`[mpp-stripe] CAPTURE-UNCONFIRMED after a successful handler (${req.method} ${req.path} pi=${b.reference || "?"}${b.replayed ? ", answered from an earlier request's record" : ""}) - buyer answered 402, booked for review: ${scrubStripeErrorText(b.error)}`);
        bufferedCalls = [];
        restore();
        req.stripeUnconfirmed = true;
        sendMppProblem(res, mppProblem("verification-failed", STRIPE_UNCONFIRMED_TEXT, { details: { reason: "capture-unconfirmed", charged: "unconfirmed" } }));
        settleReplay();
        if (typeof onUnconfirmed === "function") {
          try { onUnconfirmed(req, res, { reference: b.reference || null, challengeId: b.challengeId || null, amountCents: captureCents }); }
          catch (e) { console.error(`[mpp-stripe] CAPTURE-UNCONFIRMED could not be booked (${req.method} ${req.path} pi=${b.reference || "?"}): ${String(e?.message || e).slice(0, 200)}`); }
        }
        return;
      }
      if (!b.ok) {
        console.warn(`[mpp-stripe] settle failed AFTER a successful handler (${req.method} ${req.path}) — buyer answered 402, not charged: ${scrubStripeErrorText(b.error)}`);
        bufferedCalls = [];
        restore();
        sendMppProblem(res, mppProblem("verification-failed", `Payment verification failed: Stripe did not capture the charge (${String(b.reason || "no detail").slice(0, 160)}). Nothing was charged; request the resource again for a fresh challenge.`));
        // The handler ran and nothing was captured: the credential stays
        // spent, so sending it again cannot run the handler a second time
        // unpaid. Its payment token was not captured and is released: under
        // a fresh challenge it is checked and captured again like any other.
        settleReplay();
        return;
      }
      console.log(`[mpp-stripe] settled ${req.method} ${req.path} pi=${b.receipt?.reference || "?"}${b.recovered ? " (confirmed on the second send)" : ""}`);
      const receiptHeader = stripeReceiptHeader(b.receipt);
      restore();
      if (receiptHeader) res.setHeader("Payment-Receipt", receiptHeader);
      // The amount captured, when lower than signed: the books read it
      // (meteredUsdOf, the sale's price) and the buyer sees it.
      if (lowered) { req.__meteredUsageUsd = captureCents / 100; try { res.setHeader("X-Charged-Usd", (captureCents / 100).toFixed(6)); } catch { /* the books read the request */ } }
      settleReplay();
      req.stripeSettled = true;
      try {
        replay();
      } catch (err) {
        console.error(`[mpp-stripe] CHARGED-BUT-NOT-SERVED: replay threw after settlement (${req.method} ${req.path} pi=${b.receipt?.reference || "?"}): ${String(err?.message || err).slice(0, 300)}`);
        try { if (!res.writableEnded) { if (!res.headersSent) res.status(500); res.end(); } } catch { /* nothing left */ }
      }
    }).catch((err) => {
      console.warn(`[mpp-stripe] gate threw: ${scrubStripeErrorText(String(err?.message || err)).slice(0, 300)}`);
      if (req.stripeSettled || res.headersSent) { try { if (!res.writableEnded) res.end(); } catch { /* ignore */ } return; }
      next();
    });
  };
}
