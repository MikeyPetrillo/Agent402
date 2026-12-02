import { paymentSchemeOf } from "./payer.js";
import { upstreamCosts } from "./upstream-costs.js";

// METERED SETTLEMENT for the LLM gateway: bill what a call actually cost,
// not the flat tier price.
//
// WHY. The gateway prices in flat tiers because `exact` fixes the amount in the
// 402 before the handler runs. The flat price is bad at BOTH ends - small calls
// pay for a large worst case, and large ones hit the margin clamp, which
// shrinks max_tokens and hands the buyer a truncated answer.
//
// The `upto` scheme fixes the shape: the buyer authorizes a CEILING and the
// seller names the settled amount afterwards, never above it. So the tier price
// becomes a guaranteed maximum and the bill becomes the meter.
//
// The settled amount is upstream x the markup, floored (see below). How much
// cheaper that is than the flat tier depends on METER_MIN_SETTLE_USD: the
// facilitator refuses to settle small amounts, so the real multiple is
// ceiling / max(floor, upstream x markup), per tier. Read any multiple quoted
// publicly off these constants at the current floor, and re-read it when the
// floor moves.
//
// What the buyer gets is access without credentials and a hard per-call
// ceiling (see below), not a lower token price.
// The markup is private (src/upstream-costs.js, `meter.markup`, never
// committed). Without it nothing meters: the buyer settles the ceiling.
export function meterMarkup() {
  const m = upstreamCosts().meter?.markup;
  return Number.isFinite(m) && m >= 1 ? m : null;
}
// Every request carries a fixed overhead no percentage of a tiny call can cover
// (the paywall, the settle, egress). This floor is what a request is worth
// before any model runs: the fixed part of a metered quote, added to the
// worst-case model cost (meteredQuoteFromNormalized), and the least a metered
// settle names.
//
// It is one settlement: the smallest amount the rail is proven to settle
// (METER_MIN_SETTLE_USD's measured value, below). A settle is itself a unit of
// work with a fixed price to whoever makes it, so a quote whose fixed part is
// under one settle cannot carry its own settlement however small the call.
// The catalog's "from" price and the route's listing are the tier's own
// `price` (the smallest settle), not this constant: they do not move with it.
// scripts/test-gateway-meter.js holds the floor at or above one settle.
export const METER_FLOOR_USD = 0.001;

// The one quote that does not carry the floor: a request whose worst-case
// model cost (marked up) is at or under this is quoted at the smallest settle,
// which is the tier's "from" price. That keeps the published "from" price a
// quote a request can get, and it is the body the listing keep-alive pays
// with at list price (each metered route's `fromInput`). It is a twentieth of
// one settle: under it there is no model work to speak of.
export const METER_FROM_PLATEAU_USD = 0.00005;


// THE FACILITATOR HAS ITS OWN FLOOR, AND IT IS NOT OURS TO CHOOSE.
//
// MEASURED, by settling real money on Base against CDP, 2026-08-23:
//
//     200 atomic  ($0.0002)   refused, amount_too_low
//     500 atomic  ($0.0005)   refused, amount_too_low
//     750 atomic  ($0.00075)  refused, amount_too_low
//   1,000 atomic  ($0.001)    SETTLED
//   1,250 / 1,500 / 2,000 / 2,500 / 5,000 / 10,000  all SETTLED
//
// So the floor is in (750, 1000] and $0.001 is proven good - the same minimum
// our `exact` routes have always settled at, which is the likely explanation:
// it is a facilitator-wide minimum, not something upto-specific.
//
// Neither CDP's facilitator documentation nor the upto spec states any minimum
// - the spec explicitly allows a settled amount of 0 - so this is undocumented
// behaviour that only a real settle reveals.
//
// A correction, because it was briefly recorded as fact: the first failure was
// once reported as a refusal of an amount derived from the markup. It was not.
// That run proposed 200 - the old METER_FLOOR_USD - and the derived amount in
// fact settles. The lesson is the one this file keeps relearning: a figure that
// was computed is not a figure that was observed.
//
// WHY THIS MATTERS MORE THAN THE MARKUP. A refused settle is not a smaller
// payment, it is NO payment: @x402/express turns it into a 402, the buyer is
// charged nothing, and we have already done the work and paid upstream. So
// proposing an amount below the facilitator's floor is strictly worse than
// proposing the ceiling. METER_FLOOR_USD (above) is about what a request is
// worth to us; this is about what the rail will actually accept.
//
// Set to the lowest amount PROVEN to settle, not to the lowest that might.
// The error is asymmetric - too high costs a buyer a fraction of a cent, too
// low costs us the entire call - so the default is the measured pass, and the
// unproven gap below it (751..999) is left alone. Lower it only with evidence
// from a live settle, never to make a number look better.
export const METER_MIN_SETTLE_USD = Number(process.env.GATEWAY_METER_MIN_SETTLE_USD || 0.001);

/**
 * The metered quote (USD, before the micro-dollar rounding its caller does)
 * for a request whose worst-case model cost, marked up, is `markedUpUsd`:
 * that cost plus the floor, or the smallest settle on the plateau.
 */
export function meteredQuoteRawUsd(markedUpUsd) {
  const cost = Number(markedUpUsd);
  if (!Number.isFinite(cost) || cost < 0) return null;
  if (cost <= METER_FROM_PLATEAU_USD) return METER_MIN_SETTLE_USD;
  return Math.max(METER_MIN_SETTLE_USD, cost + METER_FLOOR_USD);
}

/**
 * What to settle for a metered call.
 *
 * @param {object} p
 * @param {number} p.upstreamUsd  what the call actually cost us upstream
 * @param {number} p.ceilingUsd   the tier price the buyer authorized
 * @param {boolean} [p.settles]  true for an on-chain upto settle: the amount
 *                               carries one settlement's fixed part
 * @returns {number|null} USD to settle, or null when it cannot be metered
 *                        (unknown cost, or nothing to bill against)
 */
export function meteredUsd({ upstreamUsd, ceilingUsd, settles = false }) {
  const ceiling = Number(ceilingUsd);
  if (!Number.isFinite(ceiling) || ceiling <= 0) return null;
  // An unreported cost must NEVER silently become a cheap settle: without a
  // number we cannot meter, so the caller keeps the ceiling it already quoted.
  //
  // The type check is the load-bearing part. `Number(null)` is 0, which is
  // finite and non-negative, so a coercion-based guard reads a MISSING cost as
  // a free call and bills the floor - underbilling ourselves on precisely the
  // calls where we do not know what we spent.
  if (typeof upstreamUsd !== "number" || !Number.isFinite(upstreamUsd) || upstreamUsd < 0) return null;
  const up = upstreamUsd;
  const markup = meterMarkup();
  if (markup == null) return null;
  // Our floor (what a request is worth) and the rail's floor (what it will
  // accept) are different things and both apply.
  //
  // An on-chain `upto` settle (`settles`) is itself one settlement, so it
  // carries the fixed part the quote carries, by the quote's own rule
  // (meteredQuoteRawUsd): usage marked up plus the floor, or the smallest
  // settle on the plateau. Usage never exceeds the worst case the quote was
  // built from, so this stays at or under the quote the buyer signed (the cap
  // below holds it there whatever happens). A credits debit or a channel
  // voucher is no settlement of its own and bills usage alone.
  const metered = settles
    ? meteredQuoteRawUsd(up * markup)
    : Math.max(METER_FLOOR_USD, METER_MIN_SETTLE_USD, up * markup);
  // Never above what the buyer authorized. The margin clamp already bounds
  // upstream well under the tier price, so this cap should never bind - it is here because "should never" is not
  // an argument to skip the check on something that moves money.
  // A ceiling AT OR BELOW the facilitator's floor cannot be metered: every
  // amount we could name is either above what the buyer authorized or below
  // what the rail accepts. Decline, and the buyer settles at the ceiling - the
  // one outcome that is certain to work. Silently clamping to the ceiling here
  // would be the same number but a worse story, since "metered" would then mean
  // "charged the maximum" on those tiers.
  //
  // The comparison is >=, not >, so that METERING ALWAYS MEANS STRICTLY LESS
  // THAN THE CEILING. At equality the settle would land exactly on the
  // authorized maximum, which buys the buyer nothing and would fail the live
  // canary's one real assertion - that the amount which moved is less than the
  // amount authorized. A feature that reports success while charging the
  // maximum is the thing that assertion exists to catch.
  if (METER_MIN_SETTLE_USD >= ceiling) return null;
  const capped = Math.min(metered, ceiling);
  // Settle in whole atomic units of a 6-decimal stablecoin, rounding UP so a
  // rounding error can only favour the seller.
  //
  // The epsilon is not cosmetic: 0.012 * 1.3 is 0.015600000000000001 in binary
  // floating point, and a bare ceil() turns that into 15,601 units - a whole
  // extra atomic unit of overbilling on any call whose product lands just above
  // an exact unit, which is most of them.
  return Math.ceil(capped * 1e6 - 1e-9) / 1e6;
}

/** True when this request may be metered: it paid over `upto`, so the amount is
 *  ours to name. An `exact` payment fixed the amount at the 402 and overriding
 *  it is not something the scheme can express.
 *
 *  THE SCHEME MUST BE DERIVED FROM THE PAYMENT ITSELF. The first version read
 *  `req.x402?.scheme || req._x402Scheme`, and NOTHING sets either: @x402/express
 *  does not decorate the request, and no code of ours ever assigned
 *  `_x402Scheme`. So this returned false for every request ever made and the
 *  whole metered path was dead - a live buy settled at the full ceiling with
 *  GATEWAY_METERED_BILLING=on and no warning anywhere, because a skipped branch
 *  logs nothing.
 *
 *  Both tests passed throughout: the unit test handed it `{x402:{scheme:"upto"}}`,
 *  which is precisely the shape the caller has to derive and never did, and the
 *  wiring test only grepped server.js for the call. A test that supplies the
 *  input under test proves the function, never the caller - so the test below
 *  now builds a real request carrying a real encoded payment header. */
export function isMeterable(req) {
  // A prepaid-credits call is ours to name too: the credits gate HOLDS the
  // quote and settles what this meter reports (2026-08-26; before this a card
  // buyer on the metered route paid the worst-case quote, not usage).
  // A batch-settlement voucher (x402 payment channels) is ours to name the
  // same way: the channel is charged the settled amount, never more than the
  // voucher signed (src/batch-settlement.js).
  const scheme = paymentSchemeOf(req);
  return scheme === "upto" || scheme === "batch-settlement" || req?.creditsSettled === true;
}

/** METERED_MEDIA=on: speech, transcription and embeddings report what the
 *  served call used, so an upto, channel or credits buyer settles that under
 *  the ceiling (the route binder still requires GATEWAY_METERED_BILLING=on).
 *  Off, they report nothing and every buyer settles the price. */
export const mediaMeterEnabled = (env = process.env) => String(env.METERED_MEDIA || "").trim().toLowerCase() === "on";

/**
 * Apply metered settlement to a response, or leave it settling at the ceiling.
 *
 * WHY THIS IS A FUNCTION AND NOT AN INLINE BLOCK. It used to be twelve lines
 * inside server.js's route-binding loop, where no test could execute it, and it
 * shipped two defects that CI could not see:
 *
 *   1. it could never run at all (isMeterable read a request property nothing
 *      sets), and a skipped branch logs nothing, so two live buys settled at
 *      the full ceiling with no signal anywhere; then
 *   2. the moment it DID run it threw ReferenceError - it named `def` for the
 *      tool, which does not exist in that scope, and the catch named `def` too,
 *      so the fail-safe raised the same error it existed to absorb and a 500
 *      reached the buyer.
 *
 * Both are the kind of thing one real call finds instantly and no amount of
 * source-grepping finds at all. So the logic lives here, where a test can call
 * it with a fake request, tool and response.
 *
 * Everything is injected (`enabled`, `setOverrides`) rather than imported so
 * this stays a pure decision with no module-load side effects.
 *
 * FAILS SAFE IN EVERY DIRECTION. Not an upto payment, no reported cost,
 * metering off, headers already sent, or anything thrown: no override is set
 * and the buyer settles at the ceiling they authorized. The sentinel is ALWAYS
 * stripped first, so an internal cost figure can never reach a buyer even on
 * the paths that decline to meter.
 *
 * @returns {number|null} the metered USD amount, or null when not metered.
 */
/** Put the upstream cost on a result for the route binder WITHOUT making it
 *  serializable: non-enumerable, so `res.json` / `JSON.stringify` never emit
 *  it - including when an in-process caller (route-execute, a skill pack, the
 *  MCP loopback) nests the object inside its own response, which is where the
 *  enumerable form leaked our exact OpenRouter bill (review 2026-08-27). Still
 *  configurable, so applyMeteredSettlement's delete works unchanged. */
export function setMeterSentinel(result, upstreamUsd) {
  if (!result || typeof result !== "object" || typeof upstreamUsd !== "number") return result;
  Object.defineProperty(result, "__meterUpstreamUsd", { value: upstreamUsd, enumerable: false, configurable: true, writable: true });
  return result;
}

/** The operator's metering switch (GATEWAY_METERED_BILLING=on), the same
 *  reading the route binder passes as `enabled`. */
export const meterEnabled = () => String(process.env.GATEWAY_METERED_BILLING || "").toLowerCase() === "on";

/**
 * The streamed twin of applyMeteredSettlement. A stream's usage frame is the
 * last one, long after the 200 and its headers went out, so neither the
 * settlement override nor X-Metered-Usd can be set on it: an upto payment
 * settles at the ceiling it authorized, as before. A prepaid-credits call is
 * different: its gate HOLDS the quote and debits on finish, so the metered
 * amount is kept on the request for that debit (and for every reader that
 * takes the header's place through meteredUsdOf). The ceiling is the price
 * the gate held (req.creditsPriceUsd). Fails safe exactly like the buffered
 * path: no number, metering off, a ceiling the rail cannot settle, or
 * anything thrown records nothing and the hold is debited in full.
 * @returns {number|null} the amount recorded, or null when not metered.
 */
export function recordStreamedUsage({ req, upstreamUsd, enabled = meterEnabled() }) {
  try {
    if (!enabled || !req || req.creditsSettled !== true) return null;
    const amount = meteredUsd({ upstreamUsd, ceilingUsd: Number(req.creditsPriceUsd) });
    if (amount == null) return null;
    req.__meteredUsageUsd = amount;
    return amount;
  } catch { return null; }
}

/** The metered amount a finished response settles at: X-Metered-Usd when the
 *  buffered path set it, else X-Charged-Usd (an upto settlement of what a run
 *  spent, src/actual-charge.js), else what a stream recorded on the request;
 *  NaN when none (the caller keeps its ceiling). */
export function meteredUsdOf(req, res) {
  const header = Number(res?.getHeader?.("X-Metered-Usd"));
  if (Number.isFinite(header) && header > 0) return header;
  const charged = Number(res?.getHeader?.("X-Charged-Usd"));
  if (Number.isFinite(charged) && charged > 0) return charged;
  const streamed = Number(req?.__meteredUsageUsd);
  return Number.isFinite(streamed) && streamed > 0 ? streamed : NaN;
}

export function applyMeteredSettlement({ result, req, tool, res, enabled, setOverrides, log = console.warn }) {
  if (!result || typeof result !== "object" || typeof result.__meterUpstreamUsd === "undefined") return null;
  const upstream = result.__meterUpstreamUsd;
  delete result.__meterUpstreamUsd; // strip before anything else can fail
  // Read once, into a local the catch cannot throw on. A recovery path that can
  // raise the error it is recovering from is not a recovery path.
  const slug = tool?.slug;
  try {
    if (!enabled || !isMeterable(req)) return null;
    // Metered tier: the ceiling the buyer authorized is the per-request quote
    // (stashed by payments.js when the 402 price was resolved), not the
    // catalog floor. Flat tiers keep the tier price.
    const quoted = Number(req?.__meteredQuoteUsd);
    const ceilingUsd = Number.isFinite(quoted) && quoted > 0 ? quoted : Number(String(tool?.price ?? "").replace(/[^0-9.]/g, ""));
    // Only an x402 `upto` payment is settled on chain per call; a credits hold
    // or a channel voucher is not, so neither carries a settlement's fixed part.
    const settles = req?.creditsSettled !== true && paymentSchemeOf(req) === "upto";
    const amount = meteredUsd({ upstreamUsd: upstream, ceilingUsd, settles });
    if (amount == null || res?.headersSent) return null;
    // Credits: no x402 middleware is settling this response, so no settlement
    // override; the credits gate reads X-Metered-Usd on finish and debits it.
    if (req?.creditsSettled !== true) setOverrides(res, { amount: `$${amount.toFixed(6)}` });
    res.setHeader("X-Metered-Usd", amount.toFixed(6));
    return amount;
  } catch (e) {
    log(`[meter] ${slug}: not metered (${String(e?.message || e).slice(0, 120)}) - settling at the ceiling`);
    return null;
  }
}
