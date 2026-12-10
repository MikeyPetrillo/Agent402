// A cheaper retry for a regenerated clip or picture.
//
// OFF unless CHEAPER_RETRY=on (and a signing secret is present: MPP_SECRET_KEY,
// read through a domain-separated derivation). A buyer who paid list for a
// clip on one of the routes in CHEAPER_RETRY_SLUGS, over x402 `exact` with an
// EIP-3009 authorization on an EVM chain, gets a signed retry token in that
// answer (the X-Agent402-Retry-Token answer header, and `cheaperRetry` on a
// JSON object answer). Sending the SAME input again with that token in the
// X-Agent402-Retry-Token request header, inside the window, from the SAME
// wallet, is quoted the route's x402 EVM `exact` accepts under list.
//
// WHAT THE TOKEN BINDS. base64url(payload) "." base64url(HMAC-SHA256), the
// payload naming the version, the route's slug, a keyed digest of the payer
// (the authorization's `from`), the sha256 of the canonical served input
// (every field, keys sorted), the chain step, the issue time, the window's end
// and a random id. A token whose signature, slug, window or input digest does
// not hold, or whose id is already used, quotes list. On the paid request the
// price is decided again from the payment itself: the discount stands only
// when the authorization is signed FROM the token's payer; any other payer is
// priced at list, so a payment of the lower amount from another wallet no
// longer matches the route's requirement and the gate answers 402 with the
// list price before the facilitator is asked (nothing is charged).
//
// ONE RUN AT A TIME. When a PAID request (one whose payment names a signer) is
// priced at the retry price, the id is held in the shared store first
// (counterAdd on "cheaper-retry-hold": the first add wins, a loser takes its
// own add back), before verify and the handler, so concurrent paid uses of
// one token are quoted list and answered 402 before any upstream work. The
// hold lasts until the token's window ends and is given back when that
// request's answer ends without a settled claim (a non-200, a refused settle,
// a hang-up). A store that cannot hold it quotes list.
//
// SINGLE USE. The id is claimed in the shared store (counterAdd: the first add
// wins) by a refusing onBeforeSettle hook, still the final word; a second use, a payer other than
// the token's, or a store that cannot answer refuses the settle (nothing is
// charged). A used id quotes list. A retry's own answer carries the next token
// up to CHEAPER_RETRY_MAX_CHAIN steps, all inside the original's window.
//
// ONE DISCOUNT. Every listed route gets the same discount off its list price,
// and every listed route's paid answer carries a token: which routes offer a
// retry, and at what price, never depends on what a route costs us.
//
// OUR COST. An internal check only: when the discounted price is under the
// route's worst-case upstream cost over CHEAPER_RETRY_MAX_COST_SHARE (read from
// the private cost table at call time through the configured reader), or the
// worst case cannot be read, the retry is quoted list, as any token that does
// not apply is; no answer says why. The chain's premium and floor apply after.
import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { paymentHeaderOf, paymentSchemeOf, payerFromRequest } from "./payer.js";
import { decodePaymentHeader } from "./payment-header.js";
import { shared } from "./shared-limits.js";
import { responseOnce } from "./response-events.js";

export const RETRY_TOKEN_HEADER = "X-Agent402-Retry-Token";
/** The fixed-price clip routes a retry can be cheaper on (a narrow named list). */
export const CHEAPER_RETRY_SLUGS = Object.freeze(new Set(["v1-videos-clip", "image-animate-clip", "v1-images-fast", "v1-images-pro"]));
export const CHEAPER_RETRY_DEFAULTS = Object.freeze({ discountBps: 2000, windowMs: 15 * 60_000, maxChain: 2 });
export const CHEAPER_RETRY_MAX_BPS = 5000;
/** The most of a discounted price our worst-case upstream cost may take. */
export const CHEAPER_RETRY_MAX_COST_SHARE = 0.9;
export const CHEAPER_RETRY_MISMATCH = "cheaper_retry_mismatch";
export const CHEAPER_RETRY_USED = "cheaper_retry_used";
const TOKEN_MAX_CHARS = 600;
const VERSION = 1;
const ADDR = /^0x[0-9a-fA-F]{40}$/;

const intEnv = (env, name, dflt, { min, max }) => {
  const raw = String(env[name] ?? "").trim();
  if (raw === "") return dflt;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : dflt;
};
/** The signing key, derived from the server secret; null when none is set. */
function keyOf(env) {
  const secret = String(env.MPP_SECRET_KEY ?? "").trim();
  if (!secret) return null;
  return createHmac("sha256", secret).update("agent402 cheaper-retry token key v1").digest();
}
/** Call-time config. A malformed value reads as the default, never a deeper cut. */
export function cheaperRetryConfig(env = process.env) {
  const key = keyOf(env);
  return {
    enabled: String(env.CHEAPER_RETRY ?? "").trim().toLowerCase() === "on" && key !== null,
    key,
    discountBps: intEnv(env, "CHEAPER_RETRY_DISCOUNT_BPS", CHEAPER_RETRY_DEFAULTS.discountBps, { min: 1, max: CHEAPER_RETRY_MAX_BPS }),
    windowMs: intEnv(env, "CHEAPER_RETRY_WINDOW_MINUTES", CHEAPER_RETRY_DEFAULTS.windowMs / 60_000, { min: 1, max: 60 }) * 60_000,
    maxChain: intEnv(env, "CHEAPER_RETRY_MAX_CHAIN", CHEAPER_RETRY_DEFAULTS.maxChain, { min: 1, max: 5 }),
  };
}
export function cheaperRetryEnabled(env = process.env) { return cheaperRetryConfig(env).enabled; }

// The worst-case upstream cost of one run of a listed route (USD), handed in
// by the server from the kits and the private cost table; null when unknown.
let worstUsdOf = () => null;
export function configureCheaperRetry({ worstUsd = null } = {}) {
  worstUsdOf = typeof worstUsd === "function" ? worstUsd : () => null;
}

/** Why this catalog route never gets a cheaper retry, or null when it can. */
export function cheaperRetryRouteRefusal(def) {
  const slug = def?.slug;
  if (typeof slug !== "string" || !CHEAPER_RETRY_SLUGS.has(slug)) return "not listed";
  if (typeof def.quote === "function" || typeof def.tierQuote === "function" || def.metered) return "priced per request";
  return null;
}

const microOf = (price) => {
  const m = /^\$?(\d+(?:\.\d+)?)$/.exec(String(price ?? "").trim());
  return m ? Math.round(Number(m[1]) * 1e6) : null;
};
const usdText = (micro) => "$" + (micro / 1e6).toFixed(6).replace(/(?<!0)0+$/, "").replace(/\.$/, "");
/** The retry price of a route listed at `price`: `bps` off list, rounded up to
 *  a whole micro-dollar (null: no price under list). The same discount for
 *  every listed route; our cost never shapes it (retryCostAllows). */
export function retryPrice(price, bps) {
  const list = microOf(price);
  const b = Number(bps);
  if (list === null || !Number.isInteger(b) || b <= 0 || b > CHEAPER_RETRY_MAX_BPS) return null;
  const off = Math.max(1, Math.ceil((list * (10_000 - b)) / 10_000));
  return off < list ? usdText(off) : null;
}
/** The internal cost check: true when the retry price keeps the route's worst
 *  case inside CHEAPER_RETRY_MAX_COST_SHARE. An unknown worst case is false.
 *  A false answer quotes list and is never stated. */
export function retryCostAllows(retry, worstUsd) {
  const r = microOf(retry);
  const w = Number(worstUsd);
  if (r === null || worstUsd === null || worstUsd === undefined || !Number.isFinite(w) || w < 0) return false;
  return r * CHEAPER_RETRY_MAX_COST_SHARE >= w * 1e6 - 1e-6;
}

// ---- canonical input digest --------------------------------------------------
const MAX_DEPTH = 32;
function canonical(v, depth = 0) {
  if (depth > MAX_DEPTH) throw new Error("input too deep");
  if (v === null || typeof v !== "object") return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return "[" + v.map((x) => canonical(x, depth + 1)).join(",") + "]";
  const keys = Object.keys(v).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(v[k], depth + 1)).join(",") + "}";
}
/** sha256 (hex) of the canonical served input; null when it cannot be read. */
export function inputDigest(input) {
  try { return createHash("sha256").update(canonical(input && typeof input === "object" ? input : {})).digest("hex"); } catch { return null; }
}
const payerDigest = (key, payer) => createHmac("sha256", key).update("payer\n" + String(payer).toLowerCase()).digest("base64url").slice(0, 22);

// ---- the token -------------------------------------------------------------
const b64 = (s) => Buffer.from(s).toString("base64url");
const mac = (key, body) => createHmac("sha256", key).update("token\n" + body).digest("base64url");
/** A signed token for `payer` on `slug` for `input` (cfg from cheaperRetryConfig). */
export function signRetryToken({ slug, payer, input, step = 1, windowEnds = null, now = Date.now(), cfg = cheaperRetryConfig() }) {
  if (!cfg.key || !ADDR.test(String(payer || ""))) return null;
  const h = inputDigest(input);
  if (!h) return null;
  const payload = { v: VERSION, s: slug, p: payerDigest(cfg.key, payer), h, n: step, t: now, e: windowEnds ?? now + cfg.windowMs, i: randomBytes(12).toString("base64url") };
  const body = b64(JSON.stringify(payload));
  return { token: `${body}.${mac(cfg.key, body)}`, payload };
}
/** The payload of a token whose signature holds, else null. Nothing else is judged here. */
export function readRetryToken(raw, cfg = cheaperRetryConfig()) {
  if (!cfg.key || typeof raw !== "string" || raw.length > TOKEN_MAX_CHARS) return null;
  const dot = raw.indexOf(".");
  if (dot <= 0 || dot !== raw.lastIndexOf(".")) return null;
  const body = raw.slice(0, dot), sig = raw.slice(dot + 1);
  const want = Buffer.from(mac(cfg.key, body));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!p || p.v !== VERSION || typeof p.s !== "string" || typeof p.p !== "string" || typeof p.h !== "string" || typeof p.i !== "string") return null;
    if (!Number.isInteger(p.n) || !Number.isFinite(p.t) || !Number.isFinite(p.e)) return null;
    return p;
  } catch { return null; }
}

/** The EVM payer of an x402 exact EIP-3009 payment on this request (lowercase);
 *  null when the request carries no payment; false for any other payment shape. */
export function exactEvmPayerOf(req) {
  const header = paymentHeaderOf(req);
  if (!header) return null;
  if (req.tempoSettled || req.stripeSettled || req.lightningSettled || req.creditsSettled || req.mppCredential) return false;
  if (paymentSchemeOf(req) !== "exact") return false;
  let payload = null;
  try { payload = decodePaymentHeader(header); } catch { payload = null; }
  if (!payload?.payload?.authorization || payload?.payload?.permit2Authorization) return false;
  if (!String(payload?.accepted?.network ?? payload?.network ?? "").startsWith("eip155:")) return false;
  const payer = payerFromRequest(req);
  return payer && ADDR.test(payer) ? payer.toLowerCase() : false;
}

const tokenHeaderOf = (req) => {
  const raw = req?.headers?.[RETRY_TOKEN_HEADER.toLowerCase()];
  return typeof raw === "string" ? raw.trim() : null;
};
const counters = { quoted: 0, paid: 0, refused: 0, issued: 0, settleRefused: 0 };
const decisions = new WeakMap(); // request -> the decision, made once per request
const deciding = new WeakMap(); // request -> the decision in progress, so one request never holds twice

/**
 * The decision for one request on one route, made once and kept on the
 * request: { applied, price, payload, why }. `input` is the served input.
 */
export async function cheaperRetryQuote(req, def, input, { now = Date.now() } = {}) {
  if (!req || typeof req !== "object") return { applied: false, why: "no request" };
  const kept = decisions.get(req);
  if (kept && kept.slug === def?.slug) return kept;
  const running = deciding.get(req);
  if (running && running.slug === def?.slug) return running.p;
  const p = decide(req, def, input, now).then((out) => {
    out.slug = def?.slug || null;
    if (out.why && out.why !== "no token" && out.why !== "off") counters.refused++;
    decisions.set(req, out);
    return out;
  }).finally(() => { deciding.delete(req); });
  deciding.set(req, { slug: def?.slug, p });
  return p;
}
const HOLD = "cheaper-retry-hold";
const holdTtl = (p, now) => Math.max(60_000, p.e - now + 60_000);
/** Hold the token's id for this paid request; true when this request holds it. */
async function holdToken(req, p, now) {
  let r;
  try { r = await shared.counterAdd(HOLD, p.i, 1, holdTtl(p, now)); } catch { r = null; }
  if (!r?.ok) return false;
  if (Number(r.value) !== 1) {
    try { await shared.counterAdd(HOLD, p.i, -1, holdTtl(p, now)); } catch { /* expires with its window */ }
    return false;
  }
  return true;
}
/** Give the hold back when this request's answer ends, unless its settle claimed the token. */
function releaseOnEnd(req, q) {
  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    if (q.claimed) return; // used: the claim keeps the token spent
    void Promise.resolve().then(() => shared.counterAdd(HOLD, q.payload.i, -1, holdTtl(q.payload, Date.now()))).catch(() => {});
  };
  responseOnce(req.res, "finish", release);
  responseOnce(req.res, "close", release);
}
async function decide(req, def, input, now) {
  const cfg = cheaperRetryConfig();
  if (!cfg.enabled) return { applied: false, why: "off" };
  if (cheaperRetryRouteRefusal(def)) return { applied: false, why: "route" };
  const raw = tokenHeaderOf(req);
  if (!raw) return { applied: false, why: "no token" };
  const p = readRetryToken(raw, cfg);
  if (!p) return { applied: false, why: "invalid" };
  if (p.s !== def.slug) return { applied: false, why: "other route" };
  if (now >= p.e || p.n > cfg.maxChain) return { applied: false, why: "expired" };
  if (p.h !== inputDigest(input)) return { applied: false, why: "other input" };
  const signed = exactEvmPayerOf(req);
  if (signed === false) return { applied: false, why: "other rail" };
  if (signed !== null && payerDigest(cfg.key, signed) !== p.p) return { applied: false, why: "other payer" };
  const price = retryPrice(def.price, cfg.discountBps);
  // Below our cost the retry is quoted list, like any token that does not apply.
  if (!price || !retryCostAllows(price, worstUsdOf(def.slug))) return { applied: false, why: "list" };
  let used;
  try { const r = await shared.counterGet("cheaper-retry-used", p.i); used = !r?.ok ? null : Number(r.value) > 0; } catch { used = null; }
  if (used === null) return { applied: false, why: "store" };
  if (used) return { applied: false, why: "used" };
  if (signed === null) { counters.quoted++; return { applied: true, price, payload: p, payer: signed, why: null }; }
  if (!(await holdToken(req, p, now))) return { applied: false, why: "in use" };
  counters.paid++;
  const out = { applied: true, price, payload: p, payer: signed, why: null, held: true };
  releaseOnEnd(req, out);
  return out;
}
/** The decision already made for this request, or null. */
export function cheaperRetryOf(req) { return (req && typeof req === "object" && decisions.get(req)) || null; }

/**
 * Before a settle: a discounted request settles only for the token's payer,
 * and only once per token (the id is claimed here). Returns { abort, reason }
 * to refuse, else undefined. A store that cannot answer refuses.
 */
export function cheaperRetrySettleDecision(ctx) {
  const req = ctx?.transportContext?.request?.adapter?.req;
  const q = cheaperRetryOf(req);
  if (!q || q.applied !== true) return undefined; // the common path stays synchronous
  const cfg = cheaperRetryConfig();
  const from = String(ctx?.paymentPayload?.payload?.authorization?.from || "").toLowerCase();
  if (!cfg.key || !ADDR.test(from) || payerDigest(cfg.key, from) !== q.payload.p) { counters.settleRefused++; return { abort: true, reason: CHEAPER_RETRY_MISMATCH }; }
  return claimToken(q);
}
async function claimToken(q) {
  const ttl = Math.max(60_000, q.payload.e - Date.now() + 60_000);
  const r = await shared.counterAdd("cheaper-retry-used", q.payload.i, 1, ttl);
  if (!r?.ok || Number(r.value) !== 1) { counters.settleRefused++; return { abort: true, reason: CHEAPER_RETRY_USED }; }
  q.claimed = true;
  return undefined;
}

/**
 * The token a final answer carries, or null: switch on, a listed route, an x402
 * exact EVM payer, and either a full-price call (step 1) or a discounted retry
 * whose chain has room (the next step, inside the original's window).
 */
export function issueRetryToken(req, def, input, { now = Date.now() } = {}) {
  const cfg = cheaperRetryConfig();
  if (!cfg.enabled || cheaperRetryRouteRefusal(def)) return null;
  const payer = exactEvmPayerOf(req);
  if (!payer) return null;
  const q = cheaperRetryOf(req);
  let step = 1, windowEnds = null;
  if (q?.applied === true) {
    step = q.payload.n + 1;
    windowEnds = q.payload.e;
    if (step > cfg.maxChain || now >= windowEnds) return null;
  }
  const price = retryPrice(def.price, cfg.discountBps);
  if (!price) return null;
  const t = signRetryToken({ slug: def.slug, payer, input, step, windowEnds, now, cfg });
  if (!t) return null;
  counters.issued++;
  return { token: t.token, header: RETRY_TOKEN_HEADER, price, expiresAt: new Date(t.payload.e).toISOString(), retriesLeft: cfg.maxChain - step + 1 };
}

/**
 * Put the retry offer on a final answer: the token in the answer header (set
 * through `setHeader`, the dispatcher's answer-header recorder, so a payment
 * the gate then refuses sends none of it) and `cheaperRetry` on a JSON object
 * answer. Never throws; returns the offer or null.
 */
export function attachRetryOffer(req, def, inputOf, result, setHeader) {
  try {
    if (!cheaperRetryEnabled() || cheaperRetryRouteRefusal(def)) return null;
    const offer = issueRetryToken(req, def, typeof inputOf === "function" ? inputOf() : inputOf);
    if (!offer) return null;
    setHeader(RETRY_TOKEN_HEADER, offer.token);
    if (result && typeof result === "object" && !Array.isArray(result) && !result.__binary && typeof result.__sse !== "function") result.cheaperRetry = offer;
    return offer;
  } catch { return null; }
}

/** Operator figures: this process's counts and the settings in force. */
export function cheaperRetryStatus() {
  const { key, ...cfg } = cheaperRetryConfig();
  return { ...cfg, hasKey: key !== null, slugs: [...CHEAPER_RETRY_SLUGS], counts: { ...counters } };
}
/** Test seam. */
export function __resetCheaperRetry() { for (const k of Object.keys(counters)) counters[k] = 0; }
