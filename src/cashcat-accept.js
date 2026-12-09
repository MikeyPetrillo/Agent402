// The CASHCAT accept on Robinhood Chain (eip155:4663), off unless
// ROBINHOOD_CASHCAT_ACCEPT=on and the boot gate below confirms everything it
// needs. USDG is offered exactly as before whatever this module decides.
//
// CASHCAT has no EIP-3009 and no EIP-2612, so it is paid the x402 Permit2 way:
// the buyer approves Permit2 once, then signs a PermitWitnessTransferFrom whose
// spender is the x402 exact Permit2 proxy and whose witness names our treasury;
// the proxy's settle() moves the signed amount from the payer to the treasury.
// Our own relayer (src/robinhood-relayer.js) verifies and submits it, and only
// that call (src/robinhood-cashcat-routing.js); the listed facilitator is never
// asked for a CASHCAT payment. We keep the CASHCAT received.
//
// THE AMOUNT. The route's price on 4663 (list, or its per-request price, with
// the chain's premium and floor, exactly as the USDG accept prices it) divided
// by CASHCAT's USD price from the chain's own pools (src/cashcat-quote.js),
// rounded UP in base units. The 402 reads the last quote (never waits for a
// read); a quote older than its bound, a failed read, a pool under the
// liquidity floor or prices that disagree leave the CASHCAT accept OUT of that
// 402. Nobody is refused: every other accept stays.
//
// OUR QUOTE, KEPT. Every CASHCAT price a 402 is built from is kept here, with
// when it was issued, for CASHCAT_QUOTE_TTL_SECONDS (the accept's validity
// window). The paid request recomputes, from those kept prices, the amounts
// this server itself quoted for the route's price; nothing the buyer echoes
// is read as a price.
//
// BETWEEN QUOTE AND PAYMENT. A payment is honored, at the amount it signed,
// only when that amount is at least an amount this server quoted inside the
// window (overpaying is accepted; paying under every quote never is), and
// that quote has not moved against us by more than
// ROBINHOOD_CASHCAT_PRICE_MOVE_BPS (500) at the price read now: the quoted
// amount must still be worth at least (1 - that) of the route's price. An
// amount at or above the current conversion is always honored. Anything else
// matches nothing and the buyer gets a fresh 402 at the current conversion,
// before anything is served or charged.
//
// THE GAS FLOOR. Our relayer pays every CASHCAT settle's gas, so a route
// priced under ROBINHOOD_CASHCAT_MIN_PRICE_USD (src/network-floors.js) carries
// no CASHCAT accept (it keeps USDG and every other accept): a flat route when
// its option is made, a route priced per request on each 402 whose price is
// under it (cashcatOptionsPayable). The relayer refuses a CASHCAT settle under
// it with nothing sent (cashcatSettleFloorUnits).
//
// THE GAS BREAKER (src/cashcat-gas-breaker.js). Gas our relayer spends on
// CASHCAT settles that are mined and do not sell is counted per payer and for
// everyone over a rolling window; past a bound the CASHCAT accept is left out
// of that payer's 402s (or every 402) for the window, so they pay in USDG.
// Nobody is refused. The cashcatQuote word reads paused while everyone's is.
//
// LIST ORDER. The CASHCAT accept is LAST in a route's accepts, after every
// USDG and USDC accept: a stock client keeps taking the first accept it can
// sign, and the refund run, which reads the first accept per network for the
// refund token and proves the paid transfer in that token, never reads a
// CASHCAT sale as a USDG one (a CASHCAT debt is held unverified for a person).

import { CASHCAT, usdMicrosOf, cashcatUnitsFor, cashcatCodeMatches, CASHCAT_TOKEN_CODE_HASH } from "./cashcat-quote.js";
import { decodePaymentHeader, PAYMENT_HEADER_NAMES } from "./payment-header.js";
import { robinhoodCashcatMinPriceUsd } from "./network-floors.js";
import { cashcatGasBreaker } from "./cashcat-gas-breaker.js";

export const ROBINHOOD_CAIP2 = "eip155:4663";
export const PERMIT2_ADDRESS = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
// @x402/evm's x402ExactPermit2Proxy (the same address on every chain it is
// deployed on; on 4663 its code hash matched Base's on 2026-11-28).
export const X402_EXACT_PERMIT2_PROXY = "0x402085c248EeA27D92E8b30b2C58ed07f9E20001";
/** The JSON one CASHCAT accept adds to a 402, charged to the route's budget. */
export const CASHCAT_ACCEPT_JSON_BYTES = 260;
/** How long a CASHCAT quote a 402 issues is honored (the accept's window). */
export const CASHCAT_QUOTE_TTL_SECONDS = 300;

const lc = (s) => String(s || "").toLowerCase();
const bps = (v, d, max) => { const n = Number(v); return Number.isInteger(n) && n >= 0 && n <= max ? n : d; };

/** The operator's switch: on only for the exact word `on`. */
export function cashcatAcceptRequested(env = process.env) {
  return /^on$/i.test(String(env.ROBINHOOD_CASHCAT_ACCEPT || "").trim());
}
/** The adverse price move a quote survives, in basis points of the route's price. */
export function cashcatPriceBand(env = process.env) {
  return { moveBps: bps(env.ROBINHOOD_CASHCAT_PRICE_MOVE_BPS, 500, 2000) };
}

let state = null; // { quoter, treasury, band, now, issued } while the accept is on
const ISSUED_MAX = 64; // CASHCAT prices kept (a new one at most per quote refresh)
const CASHCAT_PRICES = new WeakSet();
// The USDG accept's per-request price function behind a CASHCAT option whose
// route is priced per request, keyed by the option's own price function.
const PER_REQUEST_BASE = new WeakMap();
// Per request: option price function -> { usdStr, amount } (one resolution a
// request, shared by the option filter and the price function).
const RESOLVED = new WeakMap();
const UNPAYABLE = ((1n << 256n) - 1n).toString();

/**
 * The boot gate: the switch, the rail, our relayer and the contracts on chain.
 * `codeOf(address) -> hex` and `call(to, data) -> hex` read 4663. Answers
 * { on, why }; every refusal is logged with its reason, never a crash.
 */
export async function cashcatBootGate({ env = process.env, robinhoodOffered, relayerReady, codeOf, call, log = console.warn, tokenCodeHash = CASHCAT_TOKEN_CODE_HASH } = {}) {
  if (!cashcatAcceptRequested(env)) return noteGate({ on: false, why: "switch off" });
  const refuse = (why) => { log(`WARNING: ROBINHOOD_CASHCAT_ACCEPT=on refused: ${why}; the CASHCAT accept stays off (USDG is unchanged)`); return noteGate({ on: false, why }); };
  if (!robinhoodOffered) return refuse("Robinhood Chain is not offered");
  if (!relayerReady) return refuse("our own Robinhood relayer is not on (ROBINHOOD_RELAYER_KEY), and it is the only CASHCAT settler");
  if (typeof codeOf !== "function" || typeof call !== "function") return refuse("no chain reader");
  for (const [label, address] of [["the Permit2 contract", PERMIT2_ADDRESS], ["the x402 exact Permit2 proxy", X402_EXACT_PERMIT2_PROXY], ["the CASHCAT token", CASHCAT.address]]) {
    let code;
    try { code = await codeOf(address); } catch (e) { return refuse(`the code of ${label} (${address}) could not be read (${String(e?.message || e).slice(0, 80)})`); }
    if (typeof code !== "string" || !/^0x[0-9a-fA-F]+$/.test(code) || code.length <= 2) return refuse(`${label} (${address}) has no code on ${ROBINHOOD_CAIP2}`);
    // The token must still be the code it was when it was cleared (not a
    // proxy, no owner powers): any other code is refused (src/cashcat-quote.js).
    if (address === CASHCAT.address && !cashcatCodeMatches(code, tokenCodeHash)) return refuse(`the CASHCAT token's code (${address}) is not the pinned code`);
  }
  // The proxy must name the canonical Permit2 (PERMIT2() = 0x6afdd850).
  try {
    const hex = await call(X402_EXACT_PERMIT2_PROXY, "0x6afdd850");
    if (lc(`0x${String(hex).slice(-40)}`) !== lc(PERMIT2_ADDRESS)) return refuse("the Permit2 proxy names another Permit2 contract");
  } catch (e) { return refuse(`the Permit2 proxy could not be read (${String(e?.message || e).slice(0, 80)})`); }
  // CASHCAT must still be an 18-decimal token (decimals() = 0x313ce567).
  try {
    const hex = await call(CASHCAT.address, "0x313ce567");
    if (BigInt(hex) !== BigInt(CASHCAT.decimals)) return refuse("the CASHCAT token no longer answers 18 decimals");
  } catch (e) { return refuse(`the CASHCAT token could not be read (${String(e?.message || e).slice(0, 80)})`); }
  return noteGate({ on: true, why: null });
}
let gateResult = null; // the last boot gate's answer, for the status word
function noteGate(r) { gateResult = r; return r; }

/**
 * The cashcatQuote word on /api/gateway-status: off (the switch is off),
 * refused (the switch is on and the boot gate refused it, or it has not
 * run where it should have), ok (on, with a current quote), stale (on and
 * no current quote for longer than STALE_MS: the accept is out of every 402
 * meanwhile; USDG is unchanged), unknown (on, no quote yet inside the
 * window), paused (on, and the gas breaker has left the accept out of every
 * 402 for its window; USDG is unchanged). Reading it starts a refresh when one is due (never waited for),
 * so the word tracks the pools with no buyer traffic. Words only publicly;
 * the reason for the operator.
 */
export const CASHCAT_STALE_MS = 15 * 60_000;
let noQuoteSince = null;
export function cashcatQuoteStatus({ full = false, env = process.env, now = Date.now() } = {}) {
  if (!cashcatAcceptRequested(env)) return { status: "off" };
  if (!state) {
    const why = gateResult && !gateResult.on ? gateResult.why : "the boot gate has not turned the accept on";
    return full ? { status: "refused", why } : { status: "refused" };
  }
  state.quoter.kick?.();
  // The gas breaker for everyone outranks the quote: the accept is out of
  // every 402 while it holds (src/cashcat-gas-breaker.js).
  if (cashcatGasBreaker()?.globalPaused?.()) {
    return full ? { status: "paused", why: "failed CASHCAT settles spent the window's gas bound; the CASHCAT accept is left out of every 402 until the window moves past them (USDG is unchanged)" } : { status: "paused" };
  }
  const q = state.quoter.current?.() || null;
  if (q) { noQuoteSince = null; return { status: "ok" }; }
  if (noQuoteSince === null) noQuoteSince = now;
  const word = now - noQuoteSince > CASHCAT_STALE_MS ? "stale" : "unknown";
  if (!full) return { status: word };
  return { status: word, why: state.quoter.status?.().why || null, noQuoteSince: new Date(noQuoteSince).toISOString() };
}

/** Turn the accept on (after the gate) or off (no arguments). */
export function setCashcatAccept(next = null) {
  state = next && next.quoter && next.treasury ? {
    quoter: next.quoter, treasury: lc(next.treasury), band: next.band || cashcatPriceBand(),
    now: typeof next.now === "function" ? next.now : Date.now, issued: [],
  } : null;
  if (state) state.quoter.kick?.();
}
export function cashcatAcceptOn() { return !!state; }

/** The gas floor in micro-dollars (0n: none). */
export function cashcatMinPriceMicros(env = process.env) {
  return usdMicrosOf(robinhoodCashcatMinPriceUsd(env)) ?? 0n;
}
/** True when a USD price ("$0.01", 0.01) is under the gas floor. An
 *  unreadable price is under it (no CASHCAT amount is made from nothing). */
export function underCashcatFloor(usd, env = process.env) {
  const floor = cashcatMinPriceMicros(env);
  if (floor === 0n) return false;
  const m = usdMicrosOf(usd);
  return m === null || m < floor;
}
/**
 * The least CASHCAT amount (base units) a settle must carry for our relayer
 * to submit it: the gas floor at the current quote, less the adverse move a
 * quote survives (a quote honored within it may sit that far under the
 * current amount). 0n with no floor; null with no current quote (nothing is
 * submitted then).
 */
export function cashcatSettleFloorUnits(env = process.env) {
  const floor = robinhoodCashcatMinPriceUsd(env);
  if (cashcatMinPriceMicros(env) === 0n) return 0n;
  const quote = state?.quoter?.current?.() || null;
  if (!quote) return null;
  const units = cashcatUnitsFor(floor, quote.usdPerToken);
  if (units === null) return null;
  return (units * BigInt(10_000 - (state.band?.moveBps ?? cashcatPriceBand(env).moveBps))) / 10_000n;
}

/** The /terms sentence on a CASHCAT payment's refund, printed only while the
 *  accept is on (src/terms.js). It says what scripts/refund-run.js does: a
 *  row paid in CASHCAT is repaid in CASHCAT, the base units that payment
 *  moved, never in USDG, and waits, still owed, until it can be sent in
 *  that token. */
export const CASHCAT_REFUND_TERMS = "A payment made in CASHCAT on Robinhood Chain is refunded in CASHCAT, in the same token units that payment moved, never converted to USDG or dollars; until it can be sent in CASHCAT it stays owed.";


/** The assets a surface names for Robinhood Chain: USDG, plus CASHCAT only
 *  while the accept is on. */
export function robinhoodAssetsNow() { return state ? ["USDG", CASHCAT.symbol] : ["USDG"]; }
/** "USDG", or "USDG or CASHCAT" while the accept is on. */
export function robinhoodAssetText(base = "USDG") { return state ? `${base} or ${CASHCAT.symbol}` : base; }

/**
 * The other token a chain's 402 may carry, for /api/pricing
 * (`payment.otherAssetsByNetwork`) and /openapi.json: CASHCAT on Robinhood
 * Chain while the accept is on, else null (the field is absent).
 */
export function otherAssetsByNetwork() {
  if (!state) return null;
  return {
    robinhood: [{
      symbol: CASHCAT.symbol, asset: CASHCAT.address, decimals: CASHCAT.decimals, network: ROBINHOOD_CAIP2,
      transferMethod: "permit2", permit2: PERMIT2_ADDRESS, spender: X402_EXACT_PERMIT2_PROXY,
      amount: "per request: the route's price converted at the chain's own pool prices; read the route's 402",
      // Routes priced under this carry no CASHCAT accept (they keep USDG).
      minPriceUsd: robinhoodCashcatMinPriceUsd(),
    }],
  };
}
// Whether a catalog route's live 402 carries the CASHCAT accept at its list
// price: set by the paywall (src/payments.js) from its own accept builder, so
// a page's count follows the 402's rules. Null before the paywall is built.
let routeCarriesCashcat = null;
export function setCashcatRouteCounter(fn) { routeCarriesCashcat = typeof fn === "function" ? fn : null; }
/** How many of `defs` take CASHCAT, or null when it cannot be read (off, or no paywall). */
export function cashcatRouteCount(defs) {
  if (!state || !routeCarriesCashcat || !Array.isArray(defs)) return null;
  let n = 0;
  for (const d of defs) { try { if (routeCarriesCashcat(d)) n++; } catch { /* not counted */ } }
  return n;
}
/**
 * The buyer copy on /robinhood and /docs while the accept is on, else "" (no
 * surface mentions CASHCAT with the switch off). The floor and the count are
 * read from code: the gas floor and the routes whose 402 carries the accept.
 */
export function cashcatBuyerSentence(defs, env = process.env) {
  if (!state) return "";
  const floor = robinhoodCashcatMinPriceUsd(env);
  const n = cashcatRouteCount(defs);
  const floorText = `$${Number.isInteger(Math.round(floor * 1e6) / 1e4) ? floor.toFixed(2) : String(floor)}`;
  const which = floor > 0 ? `the flat-priced tools at ${floorText} or more a call` : "the flat-priced tools";
  const takes = n === null ? `${which[0].toUpperCase()}${which.slice(1)} take it.` : `${n.toLocaleString("en-US")} ${n === 1 ? "tool takes" : "tools take"} it, ${which}.`;
  return `On Robinhood Chain you can also pay in ${CASHCAT.symbol} beside USDG. ${takes} Your wallet approves Permit2 once, then signs each payment; the amount is the route's price converted at the chain's own pool prices, read from the route's 402.`;
}

/** One sentence for /openapi.json while the accept is on, else "". */
export function cashcatGuidanceSentence() {
  if (!state) return "";
  return ` On Robinhood Chain (${ROBINHOOD_CAIP2}) the 402 of a flat-priced route may also carry an accept in ${CASHCAT.symbol} (${CASHCAT.address}), paid through Permit2: the wallet approves Permit2 once, then signs each payment; the amount is the route's price converted at the chain's own pool prices, stated in that 402.`;
}

/** Whether a route may carry the CASHCAT accept: plain flat-priced routes to
 *  the treasury only. Pure apart from the switch. */
export function cashcatRouteEligible(item, { payTo, lastingEffect = false } = {}) {
  if (!state || !item || typeof item !== "object") return false;
  if (item.identityBound) return false;                       // keyed on the EIP-3009 payer
  if (typeof item.quote === "function" || typeof item.tierQuote === "function") return false; // metered and settle-first tiers
  if (lastingEffect) return false;                            // an effect that outlives the answer
  if (Array.isArray(item.onlyNetworks) && item.onlyNetworks.length && !item.onlyNetworks.includes(ROBINHOOD_CAIP2)) return false;
  return lc(payTo) === state.treasury;
}

/** The payer a payment header names (EIP-3009 or Permit2), lowercased, or null. */
function payerOfPayment(req) {
  for (const name of PAYMENT_HEADER_NAMES) {
    const v = req?.headers?.[name];
    if (typeof v !== "string" || !v) continue;
    try {
      const p = decodePaymentHeader(v)?.payload;
      const from = p?.permit2Authorization?.from ?? p?.authorization?.from;
      return /^0x[0-9a-fA-F]{40}$/.test(String(from || "")) ? lc(from) : null;
    } catch { return null; }
  }
  return null;
}

/** The CASHCAT amount a payment header signed for on 4663, or null. */
function signedCashcatAmount(req) {
  for (const name of PAYMENT_HEADER_NAMES) {
    const v = req?.headers?.[name];
    if (typeof v !== "string" || !v) continue;
    try {
      const a = decodePaymentHeader(v)?.accepted;
      if (a?.network !== ROBINHOOD_CAIP2 || lc(a?.asset) !== lc(CASHCAT.address)) return null;
      const amt = String(a?.amount ?? "");
      return /^[0-9]{1,40}$/.test(amt) ? BigInt(amt) : null;
    } catch { return null; }
  }
  return null;
}

/** Keep a CASHCAT price a 402 is being built from (once per price), and
 *  drop the ones past the window. */
function noteIssued(usdPerToken, nowMs) {
  if (!state || !(usdPerToken > 0)) return;
  const list = state.issued;
  while (list.length && nowMs - list[0].at > CASHCAT_QUOTE_TTL_SECONDS * 1000) list.shift();
  const last = list[list.length - 1];
  if (last && last.usdPerToken === usdPerToken) { last.at = nowMs; return; }
  list.push({ usdPerToken, at: nowMs });
  if (list.length > ISSUED_MAX) list.shift();
}
/** The CASHCAT prices quoted inside the window at `nowMs`. For tests too. */
export function cashcatIssuedPrices(nowMs = state?.now?.() ?? Date.now()) {
  return (state?.issued || []).filter((q) => nowMs - q.at <= CASHCAT_QUOTE_TTL_SECONDS * 1000 && q.at <= nowMs).map((q) => q.usdPerToken);
}

/**
 * The amount a request is asked for. `issued` holds the CASHCAT prices this
 * server quoted inside the window. A signed amount is honored as signed when
 * it is at least the amount one of those prices quoted for `priceUsd` and
 * that quoted amount is still worth (1 - moveBps) of the price at
 * `usdPerToken` (now), or when it is at least the current conversion.
 * Otherwise the current conversion (the payment matches nothing: a fresh
 * 402, uncharged). Pure; exported for the test.
 */
export function cashcatAmountFor({ priceUsd, usdPerToken, signed = null, issued = [], band = cashcatPriceBand() }) {
  const units = cashcatUnitsFor(priceUsd, usdPerToken);
  if (units === null) return null;
  if (typeof signed !== "bigint" || signed <= 0n) return units;
  if (signed >= units) return signed;
  const least = (units * BigInt(10_000 - (band?.moveBps ?? 0)) + 9_999n) / 10_000n;
  for (const p of issued) {
    const quoted = cashcatUnitsFor(priceUsd, p);
    if (quoted !== null && signed >= quoted && quoted >= least) return signed;
  }
  return units;
}

/**
 * The CASHCAT payment option for a route, or null. `basePrice` is the USDG
 * accept's own price on 4663 (a "$" string or a price function), so the
 * CASHCAT amount follows every rule that prices the USDG one.
 */
export function cashcatOptionFor(item, { payTo, basePrice, lastingEffect = false }) {
  if (!cashcatRouteEligible(item, { payTo, lastingEffect })) return null;
  // A route priced under the gas floor carries no CASHCAT accept at all.
  if (typeof basePrice !== "function" && underCashcatFloor(basePrice)) return null;
  const price = async (ctx) => {
    const { amount } = await resolveCashcatAmount(price, basePrice, ctx);
    // The installed option filter (cashcatOptionsPayable) leaves an option
    // with no amount out of the build, so a 402 never carries this; the guard
    // keeps a direct call from ever reading an amount from nothing (the
    // CASHCAT settler also refuses anything but a positive amount it was asked).
    return { amount: amount === null ? UNPAYABLE : String(amount), asset: CASHCAT.address, extra: { assetTransferMethod: "permit2" } };
  };
  CASHCAT_PRICES.add(price);
  if (typeof basePrice === "function") PER_REQUEST_BASE.set(price, basePrice);
  return { scheme: "exact", payTo, price, network: ROBINHOOD_CAIP2 };
}

/**
 * The CASHCAT amount a request is asked for on one option, or null: no quote
 * on the request, a USD price that cannot be read, or a price read per request
 * under the gas floor. Resolved once a request (the filter and the price
 * function read the same answer), so the route's price is read once.
 */
async function resolveCashcatAmount(price, basePrice, ctx) {
  const req = ctx?.adapter?.req;
  const keyed = req && typeof req === "object";
  const seen = keyed ? RESOLVED.get(req)?.get(price) : undefined;
  if (seen) return seen;
  const quote = req?.__cashcatQuote;
  const usd = typeof basePrice === "function" ? await basePrice(ctx) : basePrice;
  const usdStr = typeof usd === "string" ? usd : typeof usd === "number" ? String(usd) : null;
  // The USD price this request is sold at: what a debt for it is owed in
  // (src/late-settlements.js), never a figure read from the token amount.
  if (keyed && usdStr) req.__cashcatUsd = usdStr;
  let amount = null;
  if (quote && state && usdMicrosOf(usdStr) !== null && !underCashcatFloor(usdStr)) {
    const at = state.now();
    const signed = signedCashcatAmount(req);
    // Only a 402 (no payment for this accept) issues a price: a paid
    // request reads the kept ones, it never adds the one it is judged by.
    if (signed === null) noteIssued(quote.usdPerToken, at);
    amount = cashcatAmountFor({ priceUsd: usdStr, usdPerToken: quote.usdPerToken, signed, issued: cashcatIssuedPrices(at), band: state.band });
  }
  const out = { usdStr, amount };
  if (keyed) {
    let m = RESOLVED.get(req);
    if (!m) { m = new Map(); RESOLVED.set(req, m); }
    m.set(price, out);
  }
  return out;
}

/**
 * Leave out of a build every CASHCAT option of a route priced per request
 * whose price on this request has no CASHCAT amount (under the gas floor, or
 * unreadable): that 402 carries no CASHCAT accept at all, exactly like a flat
 * route under the floor, and USDG and every other accept stay. A paid request
 * that signed CASHCAT there matches no accept and is answered a fresh 402,
 * nothing settled, as before. Flat routes were judged when the option was
 * made and pass untouched. Run after filterCashcatOptions (the quote is on
 * the request by then).
 */
export async function cashcatOptionsPayable(options, context) {
  if (!Array.isArray(options) || !options.some((o) => isCashcatOption(o) && PER_REQUEST_BASE.has(o.price))) return options;
  const out = [];
  for (const o of options) {
    if (isCashcatOption(o) && PER_REQUEST_BASE.has(o.price)) {
      let r = null;
      try { r = await resolveCashcatAmount(o.price, PER_REQUEST_BASE.get(o.price), context); } catch { r = null; }
      if (r?.amount === null || r?.amount === undefined) continue;
    }
    out.push(o);
  }
  return out;
}
export function isCashcatOption(option) { return !!option && typeof option.price === "function" && CASHCAT_PRICES.has(option.price); }

/**
 * Keep or drop the CASHCAT options of one build: kept, with the quote stashed
 * on the request, only while the accept is on, the request is at hand and a
 * quote is current. Starts a refresh when one is due (never waited for). Pure
 * apart from the quoter.
 */
export function filterCashcatOptions(options, req) {
  if (!Array.isArray(options) || !options.some(isCashcatOption)) return options;
  const quote = state?.quoter?.current?.() || null;
  state?.quoter?.kick?.();
  if (!quote || !req || typeof req !== "object") return options.filter((o) => !isCashcatOption(o));
  // The gas breaker: this payer's (or everyone's) failed CASHCAT settles
  // spent the window's bound, so the accept is left out and USDG stands.
  if (cashcatGasBreaker()?.pausedFor?.(payerOfPayment(req))?.paused) return options.filter((o) => !isCashcatOption(o));
  if (!req.__cashcatQuote) req.__cashcatQuote = quote;
  return options;
}

const PATCHED = Symbol.for("agent402.cashcatOptionFilter");
/** Wrap the resource server's option builder once with the filter above. */
export function installCashcatOptionFilter(ResourceServerClass) {
  const proto = ResourceServerClass?.prototype;
  if (!proto || typeof proto.buildPaymentRequirementsFromOptions !== "function") return false;
  if (proto.buildPaymentRequirementsFromOptions[PATCHED]) return false;
  const orig = proto.buildPaymentRequirementsFromOptions;
  const build = async function buildPaymentRequirementsFromOptions(paymentOptions, context) {
    let opts = paymentOptions;
    try { opts = await cashcatOptionsPayable(filterCashcatOptions(paymentOptions, context?.adapter?.req), context); } catch { opts = (paymentOptions || []).filter((o) => !isCashcatOption(o)); }
    return orig.call(this, opts, context);
  };
  for (const sym of Object.getOwnPropertySymbols(orig)) build[sym] = orig[sym];
  build[PATCHED] = true;
  proto.buildPaymentRequirementsFromOptions = build;
  return true;
}

/** Whether settlement requirements name the CASHCAT Permit2 accept. */
export function isCashcatRequirement(requirements) {
  return requirements?.network === ROBINHOOD_CAIP2 && requirements?.scheme === "exact" && lc(requirements?.asset) === lc(CASHCAT.address);
}

/** For tests. */
export function __resetCashcat() { state = null; gateResult = null; noQuoteSince = null; }
