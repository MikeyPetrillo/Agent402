// The paid-call funnel, per UTC day and per arrival path (operator only).
//
// For every request to a paid route (a catalog route, or a marketplace copy
// under /ref) the finish hook names one outcome:
//   probe      no payment credential and no proof of work (any answer)
//   challenge  a 402 was served (to a probe, or to a refused credential)
//   attempt    the request carried a payment credential
//   settled    an attempt answered 2xx with a settlement receipt
//   refused    an attempt answered 402; its refusal class is counted
//   errorAnswered an attempt answered another 4xx or a 5xx (settlement is
//              canceled on x402, MPP evm and credits; a Tempo push transfer
//              is final before the call, so there the call is booked owed)
//   free       answered 2xx without a credential (proof of work, a trial)
//   replays    a payment sent again and answered from the stored first answer
//              (X-Replayed-Answer or X-Idempotent-Replay): no new settlement
// and our own traffic (signed probes, our wallets) is counted apart as `ours`.
//
// Why a 402 did not become a payment, where knowable:
//   refusal classes  the refusal reason the paywall already names
//                    (src/payment-reject.js REJECTION_REASONS), folded into
//                    unfundedWallet, wrongNetwork, verifyRefused, ourSide,
//                    unclassified, or noReason (a refusal no classifier named:
//                    an MPP or credits credential, for one)
//   neverRetried     a caller whose first probe in a window was not followed by
//                    any credential from it within FUNNEL_RETRY_WINDOW_MS
//   retried / paidAfterProbe  the callers that did come back, and paid
// The caller is a keyed hash of its address held in memory for the window
// only (a per-process random key, never written anywhere); the store keeps
// counts. A retry served by another replica reads as never retried.
//
// Arrival path of a request: "marketplace" (/ref), "mcp" (the hosted
// connector's loopback or x402 twin, or our MCP package by User-Agent),
// "bazaar" (a User-Agent naming the Bazaar), "direct" (everything else).
// A request carries no sign of where its caller found the URL, so a buyer who
// read a Bazaar listing and calls with a plain client reads "direct".
//
// Beside the arrival, from fixed vocabularies (src/funnel-sources.js), for
// probes (`ua`, `referrer`, `found`) and settlements (`uaPaid`,
// `referrerPaid`, `foundPaid`): the client family its User-Agent names, the
// kind of page its Referer names, and the discovery document the same caller
// read last (llms.txt, openapi.json, /.well-known/x402 and the rest; "none"
// when it read none in the trail's window). A refused attempt whose wallet
// cannot cover the call counts its next-step state (`nextStep`), and an
// attempt answered 408 or 504 counts as `timeouts`.
import { createHmac, randomBytes } from "node:crypto";
import { REJECTION_REASONS } from "./payment-reject.js";
import { salePathOf, salePathGroup, BAZAAR_SALE_PATH } from "./sale-path.js";
import { uaFamilyOf, referrerClassOf, NEXT_STEP_COUNTED, DISCOVERY_DOCS } from "./funnel-sources.js";

export const ARRIVALS = Object.freeze(["bazaar", "mcp", "direct", "marketplace", "unknown"]);
export const OUTCOMES = Object.freeze(["probe", "attempt", "free", "ours"]);
export const REFUSAL_CLASSES = Object.freeze(["unfundedWallet", "wrongNetwork", "verifyRefused", "ourSide", "unclassified", "noReason"]);
const KNOWN_REASONS = new Set(REJECTION_REASONS.map((r) => r.reason));
const CLASS_OF = Object.freeze({
  "insufficient-funds": "unfundedWallet",
  "no-token-account": "unfundedWallet",
  "unsupported-network": "wrongNetwork",
  "unsupported-scheme": "wrongNetwork",
  "not-checked": "ourSide",
  "facilitator-quota": "ourSide",
  "settlement-unconfirmed": "ourSide",
  unclassified: "unclassified",
  // A credits balance that cannot cover the call (src/credits.js).
  insufficient: "unfundedWallet",
  // A credential of a rail no gate on this route read (src/payment-refusals.js).
  "credential-not-read": "wrongNetwork",
});

/** A refusal reason (one of the fixed classifier words, or anything else) as its funnel class. */
export function refusalClassOf(reason) {
  if (typeof reason !== "string" || !reason) return "noReason";
  if (Object.hasOwn(CLASS_OF, reason)) return CLASS_OF[reason];
  // A facilitator's own refusal code, kept as the reason when no class of ours
  // says the same (src/verify-hint.js).
  return KNOWN_REASONS.has(reason) || /^(?:invalid|permit2|upto|eip2612)_[a-z0-9_]+$/.test(reason) ? "verifyRefused" : "unclassified";
}
/** The stored per-reason key: a classifier word as is; any other gate code
 *  (an MPP problem, a credits or /ref reason, a gate's mark) in the store's
 *  key form (dots and underscores as hyphens, at most 40 characters), so the
 *  operator reads which one it was; "other" for anything that is not a code,
 *  "none" only when no reason was read at all. Our own codes, never the
 *  caller's text; the store holds at most 64 keys a day, past which the
 *  counter folds the rest into "other". */
const FUNNEL_KEY = /^[A-Za-z][A-Za-z0-9-]{0,39}$/;
export function refusalReasonKey(reason) {
  if (typeof reason !== "string" || !reason) return "none";
  if (KNOWN_REASONS.has(reason)) return reason;
  const cut = reason.replace(/[._]/g, "-").slice(0, 40);
  // Trailing hyphens trimmed in one pass from the end (no backtracking pattern).
  let end = cut.length;
  while (end > 0 && cut.charCodeAt(end - 1) === 45) end--;
  const k = cut.slice(0, end);
  return FUNNEL_KEY.test(k) ? k : "other";
}

const MCP_GROUPS = new Set(["mcp", "x402-mcp", "agent402-mcp"]);
/** The arrival group of a stored sale path (src/sale-path.js), by itself. */
function arrivalOfPathGroup(group) {
  if (MCP_GROUPS.has(group)) return "mcp";
  if (group === BAZAAR_SALE_PATH) return "bazaar";
  if (group === "unknown") return "unknown";
  return "direct";
}

/** The arrival path of a live request to a paid route. */
export function arrivalOfRequest(req) {
  try {
    const p = String(req?.originalUrl || req?.url || req?.path || "");
    if (p.startsWith("/ref/")) return "marketplace";
    return arrivalOfPathGroup(salePathGroup(salePathOf(req)));
  } catch { return "direct"; }
}

// Sales no request carried: bought on our own pages or renewed by an
// invoice of a subscription started there.
const STOREFRONT_WIRES = new Set(["stripe-checkout", "stripe-subscription", "mpp-tempo-subscription"]);
/** The arrival path of a sales-ledger row, from its rail, stored path and wire. */
export function arrivalOfSale({ rail, via, wire } = {}) {
  if (rail === "referral" || rail === "marketplace") return "marketplace";
  if (via == null || via === "") return STOREFRONT_WIRES.has(wire) ? "direct" : "unknown";
  return arrivalOfPathGroup(salePathGroup(via));
}

/** True when the request presented a payment credential (any wire). */
export function hadCredential(req) {
  const h = req?.headers || {};
  if (h["payment-signature"] || h["x-payment"]) return true;
  if (/^(Payment\s|Bearer a402_)/i.test(String(h.authorization || ""))) return true;
  return !!(req && (Object.hasOwn(req, "__paymentHeaderAsSent") && req.__paymentHeaderAsSent)) || !!(req && Object.hasOwn(req, "__droppedPaymentAttempt") && req.__droppedPaymentAttempt === true);
}
/** True when the finished response is a stored answer replayed for a payment
 *  sent again (src/idempotency.js): nothing settled on this request. */
export function replayedResponse(res) {
  const g = (k) => { try { return res.getHeader(k); } catch { return null; } };
  return String(g("x-replayed-answer") || "") === "1" || String(g("x-idempotent-replay") || "").toLowerCase() === "true";
}
/** True when the finished response carries a settlement (the traffic classifier's rule).
 *  A replayed answer carries the first answer's receipt and settled nothing. */
export function settledResponse(req, res) {
  if (!(res.statusCode >= 200 && res.statusCode < 300)) return false;
  if (replayedResponse(res)) return false;
  // A call a starter balance paid is promotional credit (src/credits-starter.js): no money moved.
  if (req?.creditsStarter === true) return false;
  const g = (k) => { try { return res.getHeader(k); } catch { return null; } };
  return !!(g("payment-response") || g("x-payment-response") || g("payment-receipt") || g("x-credits-balance") || req?.creditsSettled === true || req?.tempoSettled === true || req?.stripeSettled === true || req?.lightningSettled === true);
}

/**
 * One finished request's funnel event: { arrival, outcome, status, settled, reason }.
 * `ours` is the caller's verdict on our own traffic (signed probe, own wallet).
 */
export function funnelEventOf(req, res, { ours = false, ownHost = "", reasonOf = null, slug = null } = {}) {
  const arrival = arrivalOfRequest(req);
  const status = res.headersSent || res.writableEnded ? res.statusCode : 499;
  if (ours) return { arrival, outcome: "ours", status };
  const pow = !!req?.headers?.["x-pow-solution"];
  if (pow) return { arrival, outcome: "free", status };
  const h = req?.headers || {};
  const ua = uaFamilyOf(h["user-agent"]);
  const ref = referrerClassOf(h.referer || h.referrer, ownHost);
  // For the price-reader split (createFunnel): which route's price this was,
  // and whether the caller named a wallet (X-Agent402-Wallet), never which.
  const priced = typeof slug === "string" && /^[a-z0-9][a-z0-9._/-]{0,79}$/i.test(slug) ? slug : null;
  const hint = !!h["x-agent402-wallet"];
  // A call a starter balance paid (src/credits-starter.js) moved no money:
  // served, it is a free call, never an attempt answered without settlement.
  if (req?.creditsStarter === true && status >= 200 && status < 300) return { arrival, outcome: "free", status };
  if (hadCredential(req)) {
    // A payment sent again and answered from the stored first answer is
    // counted apart (replays): it is neither a new attempt nor a settlement.
    if (status >= 200 && status < 300 && replayedResponse(res)) return { arrival, outcome: "replay", status };
    const settled = settledResponse(req, res);
    const step = status === 402 && req && Object.hasOwn(req, "__paymentNextStepState") ? req.__paymentNextStepState : null;
    // The refusal record's own reading (src/payment-refusals.js
    // refusalReasonOf) when the server passes it: a gate's mark, the body's
    // code and the receipt's are read the same way in both places.
    let reason = null;
    if (status === 402) {
      try { reason = typeof reasonOf === "function" ? reasonOf(req, res) : null; } catch { reason = null; }
      reason ??= req.__paymentRejectReason ?? null;
    }
    const rail = /^Bearer a402_/i.test(String(h.authorization || "")) ? "credits" : /^Payment\s/i.test(String(h.authorization || "")) ? "mpp" : "x402";
    return { arrival, outcome: "attempt", status, settled, reason, ua, ref, step, slug: priced, hint, rail };
  }
  if (status >= 200 && status < 300) return { arrival, outcome: "free", status };
  return { arrival, outcome: "probe", status, ua, ref, slug: priced, hint };
}

// ---- callers who read a price and never paid (operator only) ---------------------
// Per UTC day, every caller (the funnel's keyed hash, in memory only) that was
// answered a 402 quote is followed for the day: how many distinct routes'
// prices it read (counted to PRICE_READER_SLUGS_MAX), where it came from (the
// discovery document it read last, or none: a direct tool URL), whether it
// ever named a wallet, and what it tried. When the day closes, each one that
// never paid is counted once as a likely crawler, a likely buyer or unsure,
// and a likely buyer's leaving by why, where that is knowable.
export const PRICE_READER_CLASSES = Object.freeze(["likelyCrawler", "likelyBuyer", "unsure"]);
export const BUYER_LEFT_REASONS = Object.freeze(["noFundedWallet", "wrongNetwork", "refused", "errorAnswered", "neverTriedPayment"]);
const PRICE_READER_SLUGS_MAX = 32;
const DISCOVERY = new Set(DISCOVERY_DOCS);
export function priceReaderSettings(env = process.env) {
  const n = (v, d) => { const x = Number(v); return Number.isFinite(x) && x >= 1 ? Math.floor(x) : d; };
  return {
    // Distinct prices read in a day at or past which a caller that never
    // tried to pay reads as a crawler.
    crawlerMinPrices: n(env.FUNNEL_CRAWLER_MIN_PRICES, 10),
    // Past a discovery document, this many distinct prices reads as a walk.
    discoveryWalkPrices: n(env.FUNNEL_DISCOVERY_WALK_PRICES, 4),
    // At most this many distinct prices from a direct URL or a lookup reads as a buyer.
    buyerMaxPrices: n(env.FUNNEL_BUYER_MAX_PRICES, 3),
    // Callers followed per process per day.
    cap: n(env.FUNNEL_PRICE_READER_CAP, 20_000),
  };
}
/** The class of one caller who read a price and never paid. Pure. */
export function classifyPriceReader(e, settings = priceReaderSettings()) {
  const prices = Math.max(0, Number(e?.prices) || 0);
  if (e?.attempted || e?.hint) return "likelyBuyer";
  if (prices >= settings.crawlerMinPrices) return "likelyCrawler";
  if (DISCOVERY.has(e?.found) && prices >= settings.discoveryWalkPrices) return "likelyCrawler";
  if (prices <= settings.buyerMaxPrices) return "likelyBuyer";
  return "unsure";
}
/** Why a likely buyer left, where knowable. Pure. */
export function buyerLeftReason(e) {
  if (!e?.attempted) return "neverTriedPayment";
  if (e.refusal === "unfundedWallet") return "noFundedWallet";
  if (e.refusal === "wrongNetwork") return "wrongNetwork";
  if (e.refusal) return "refused";
  return "errorAnswered";
}

export const FUNNEL_DEFAULTS = Object.freeze({
  retryWindowMs: Math.max(60_000, Number(process.env.FUNNEL_RETRY_WINDOW_MS) || 30 * 60_000),
  callerCap: Math.max(100, Number(process.env.FUNNEL_CALLER_CAP) || 50_000),
  sweepEveryMs: 60_000,
});

/**
 * The counter: `bump(day, arrival, field, n, reasonKey)` writes into the
 * store's day rollup (createTrafficStore().bumpFunnel). Pure apart from the
 * in-memory caller map, which is bounded by callerCap and the window.
 */
export function createFunnel({ bump, foundVia = null, retryWindowMs = FUNNEL_DEFAULTS.retryWindowMs, callerCap = FUNNEL_DEFAULTS.callerCap, sweepEveryMs = FUNNEL_DEFAULTS.sweepEveryMs, readerSettings = priceReaderSettings() } = {}) {
  if (typeof bump !== "function") throw new Error("createFunnel needs bump");
  const key = randomBytes(32);
  const callers = new Map(); // keyed caller -> { at, day, arrival, retried, paid }
  let lastSweep = 0;
  const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
  const callerOf = (ip) => createHmac("sha256", key).update(String(ip || "?")).digest("base64url").slice(0, 16);
  function close(e, field) { bump(e.day, e.arrival, field, 1); }
  // keyed caller -> { day, arrival, slugs:Set, found, hint, attempted, paid, refusal, rails:Set }
  const readers = new Map();
  let readersDay = "";
  let readersUntracked = 0;
  function readerOf(k, day, arrival, ip) {
    let r = readers.get(k);
    if (r) return r;
    if (readers.size >= readerSettings.cap) { readersUntracked++; return null; }
    let found = "none";
    try { found = typeof foundVia === "function" ? foundVia(ip) : "none"; } catch { /* the trail is optional */ }
    r = { day, arrival, slugs: new Set(), found, hint: false, attempted: false, paid: false, refusal: null, rails: new Set() };
    readers.set(k, r);
    return r;
  }
  const verdictOf = (r) => ({ prices: r.slugs.size, found: r.found, hint: r.hint, attempted: r.attempted, refusal: r.refusal });
  /** Count every caller of a closed day once; clears them. The counts are
   *  totaled here first, so the store takes one bump per key, not one per
   *  caller (a day can hold FUNNEL_PRICE_READER_CAP callers). */
  function closeReaders() {
    const totals = new Map(); // "day|arrival|field|sub" -> n
    const add = (day, arrival, field, sub) => { const k = `${day}|${arrival}|${field}|${sub}`; totals.set(k, (totals.get(k) || 0) + 1); };
    for (const r of readers.values()) {
      if (r.paid || !r.slugs.size) continue;
      const v = verdictOf(r);
      const klass = classifyPriceReader(v, readerSettings);
      add(r.day, r.arrival, "priceReaders", klass);
      if (klass === "likelyBuyer") {
        add(r.day, r.arrival, "buyerLeft", buyerLeftReason(v));
        if (!r.rails.has("credits") && !r.rails.has("mpp")) add(r.day, r.arrival, "buyerLeft", "noCardOrCreditsTried");
      }
    }
    for (const [k, n] of totals) { const [day, arrival, field, sub] = k.split("|"); bump(day, arrival, field, n, sub); }
    if (readersUntracked && readersDay) bump(readersDay, "direct", "priceReaders", readersUntracked, "untracked");
    readers.clear();
    readersUntracked = 0;
  }
  /** A process that stops (a deploy) counts the open day's callers now, as a
   *  partial day, instead of losing them with its memory; `priceReaderPartials`
   *  says how many such closes a day's counts hold. A caller seen on both
   *  sides of the restart is counted on each side, as across replicas. */
  function closeOpenDay() {
    if (!readersDay || (!readers.size && !readersUntracked)) return false;
    const day = readersDay;
    closeReaders();
    bump(day, "direct", "priceReaderPartials", 1);
    return true;
  }
  function noteReader(event, k, day, ip) {
    if (!k) return;
    if (day !== readersDay) { if (readersDay) closeReaders(); readersDay = day; }
    const quoted = event.outcome === "probe" && event.status === 402 && event.slug;
    const r = quoted ? readerOf(k, day, event.arrival, ip) : readers.get(k);
    if (!r) return;
    if (quoted && r.slugs.size < PRICE_READER_SLUGS_MAX) r.slugs.add(event.slug);
    if (event.hint) r.hint = true;
    if (event.outcome === "attempt") {
      r.attempted = true;
      if (event.rail) r.rails.add(event.rail);
      if (event.settled) r.paid = true;
      else if (event.status === 402) r.refusal = refusalClassOf(event.reason);
    }
  }
  /** Today's callers who read a price and have not paid, as the day would
   *  close now (this process only). */
  function priceReadersNow() {
    const out = { day: readersDay || null, scope: "instance", priceReaders: Object.fromEntries(PRICE_READER_CLASSES.map((c) => [c, 0])), buyerLeft: Object.fromEntries([...BUYER_LEFT_REASONS, "noCardOrCreditsTried"].map((c) => [c, 0])), untracked: readersUntracked, followed: readers.size };
    for (const r of readers.values()) {
      if (r.paid || !r.slugs.size) continue;
      const v = verdictOf(r);
      const klass = classifyPriceReader(v, readerSettings);
      out.priceReaders[klass]++;
      if (klass === "likelyBuyer") {
        out.buyerLeft[buyerLeftReason(v)]++;
        if (!r.rails.has("credits") && !r.rails.has("mpp")) out.buyerLeft.noCardOrCreditsTried++;
      }
    }
    return out;
  }
  function sweep(now, all = false) {
    lastSweep = now;
    for (const [k, e] of callers) {
      if (!all && now - e.at < retryWindowMs) break; // insertion order is age order
      callers.delete(k);
      if (!e.retried) close(e, "neverRetried");
    }
  }
  // Where the caller came from (fixed words only; see src/funnel-sources.js).
  function sources(day, a, event, ip, suffix) {
    let found = "none";
    try { found = typeof foundVia === "function" ? foundVia(ip) : "none"; } catch { /* the trail is optional */ }
    if (event.ua) bump(day, a, `ua${suffix}`, 1, event.ua);
    if (event.ref) bump(day, a, `referrer${suffix}`, 1, event.ref);
    bump(day, a, `found${suffix}`, 1, found);
  }
  function record(event, { ip = null, now = Date.now() } = {}) {
    if (!event || !ARRIVALS.includes(event.arrival)) return;
    if (now - lastSweep >= sweepEveryMs) sweep(now);
    const day = dayOf(now);
    const a = event.arrival;
    if (event.outcome === "ours") { bump(day, a, "ours", 1); return; }
    if (event.outcome === "free") { bump(day, a, "free", 1); return; }
    if (event.outcome === "replay") { bump(day, a, "replays", 1); return; }
    const k = ip == null ? null : callerOf(ip);
    try { noteReader(event, k, day, ip); } catch { /* the split never fails a count */ }
    if (event.outcome === "probe") {
      bump(day, a, "probes", 1);
      sources(day, a, event, ip, "");
      if (event.status === 402) bump(day, a, "challenges", 1);
      if (k && !callers.has(k)) {
        if (callers.size >= callerCap) {
          // The oldest open caller is closed early: one that already came
          // back keeps its verdict; one that had not is counted untracked
          // (never as never retried).
          const [ok, oe] = callers.entries().next().value;
          callers.delete(ok);
          if (!oe.retried) bump(oe.day, oe.arrival, "untracked", 1);
        }
        callers.set(k, { at: now, day, arrival: a, retried: false, paid: false });
        bump(day, a, "probedCallers", 1);
      }
      return;
    }
    if (event.outcome !== "attempt") return;
    bump(day, a, "attempts", 1);
    if (event.settled) { bump(day, a, "settled", 1); sources(day, a, event, ip, "Paid"); }
    else if (event.status === 402) {
      bump(day, a, "challenges", 1);
      bump(day, a, "refused", 1);
      bump(day, a, `refusal.${refusalClassOf(event.reason)}`, 1);
      if (bump(day, a, "reasons", 1, refusalReasonKey(event.reason)) === false) bump(day, a, "reasons", 1, "other");
      if (NEXT_STEP_COUNTED.includes(event.step)) bump(day, a, "nextStep", 1, event.step);
    } else {
      bump(day, a, "errorAnswered", 1);
      if (event.status === 408 || event.status === 504) bump(day, a, "timeouts", 1);
    }
    const open = k ? callers.get(k) : null;
    if (open && now - open.at < retryWindowMs) {
      if (!open.retried) { open.retried = true; close(open, "retried"); }
      if (event.settled && !open.paid) { open.paid = true; close(open, "paidAfterProbe"); }
    }
  }
  return {
    record, sweep: (now = Date.now(), all = false) => sweep(now, all), size: () => callers.size,
    priceReadersNow,
    closeOpenDay,
    // A day that ended with no request since: closed by the sweep's caller.
    closeDay: (now = Date.now()) => { if (readersDay && readersDay !== dayOf(now)) { closeReaders(); readersDay = dayOf(now); } },
  };
}

/** A zero-filled funnel row (the fields one arrival carries per day). */
export function emptyFunnelRow() {
  return {
    probes: 0, challenges: 0, attempts: 0, settled: 0, refused: 0, errorAnswered: 0, free: 0, ours: 0, replays: 0,
    refusal: Object.fromEntries(REFUSAL_CLASSES.map((c) => [c, 0])), reasons: {},
    probedCallers: 0, retried: 0, paidAfterProbe: 0, neverRetried: 0, untracked: 0,
    timeouts: 0, nextStep: {}, ua: {}, referrer: {}, found: {}, uaPaid: {}, referrerPaid: {}, foundPaid: {},
    priceReaders: {}, buyerLeft: {}, priceReaderPartials: 0,
  };
}
