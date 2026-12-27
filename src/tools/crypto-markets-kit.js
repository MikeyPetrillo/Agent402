// Crypto-markets-kit: the CoinGecko market-data surface that crypto-kit and
// price-feed-kit do NOT already cover. Those kits own simple/price
// (crypto-price, price-coingecko), coins/markets (crypto-market,
// stablecoin-peg), coins/{id}/market_chart by days (crypto-history),
// search/trending (crypto-trending) and /global (crypto-global). This kit adds
// the rest of the public catalog: token prices by contract address, a coin's
// profile, what changed since a date, candle statistics and the statistics
// of an arbitrary unix time window (each computed here from the series it
// reads, which no route returns; src/tools/lookback-stats.js), categories, the DeFi global slice, exchanges + their tickers, BTC-based
// exchange rates, full-text search and the full coin list with platform
// contracts. Same slug-style ids as the rest of the catalog.
//
// Upstream: CoinGecko API v3 (fixed host per tier; every caller-supplied value
// rides as an encoded path segment or query parameter, never a URL). The API
// key (`COINGECKO_API_KEY`, read at call time; host and header per
// `COINGECKO_API_TIER`, src/tools/coingecko-endpoint.js) moves metering from
// a shared per-IP bucket to the key's own per-minute and monthly quota, whose
// size depends on the plan (the shared minute bucket is in coingecko-rate.js).
// That monthly quota is the reason every response is cached in-process (60s
// for prices, 5 min for lists and profiles, 10 min for the coin list): a
// second identical call inside the window costs the buyer the same and costs
// the quota nothing. Every endpoint below was live-verified on 2026-08-22;
// the gainers/losers endpoint is not offered; history/ohlc/range are held to
// the past 365 days (MAX_HISTORY_DAYS), which the handlers enforce locally so
// a buyer gets a 400 with the rule instead of a wasted round-trip.
//
// Error mapping (never relays an upstream body): 404 / unknown id -> 422,
// 429 -> 503 with a retry hint, 5xx -> 502, 401/403 -> 422 (plan limit),
// deadline/network -> 503 naming the step. Every result carries `source` + `fetchedAt` (the
// time the upstream answer was fetched, so a cached answer says so).
//
// COMPUTED ANSWERS. The source's terms allow products that incorporate its
// data, not its own figures passed along, so every tool here answers figures
// computed in this process (shares, ranks, percentiles, ratios, bands,
// deviations, flags; src/tools/market-computed.js) with a `method` field
// stating each formula and a `withdrawn` field naming what it stopped
// returning. No tool answers a field named in RAW_SOURCE_FIELDS
// (src/resale-terms.js), with one exception: coin-price-by-contract keeps a
// token's price, checked against a second source, and so stays off every
// third party's list (markResaleBarred).

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

import { maxOf, minOf, pushAll } from "../spread-safe.js";
import { cgBase, cgKeyHeaders } from "./coingecko-endpoint.js";
import { sourceField, sourceList } from "./source-field.js";
import { notChargedHere } from "../not-charged.js";
import { partialFields } from "../partial-answer.js";
const SOURCE = "coingecko";
import { upstreamFetch, bodyUnderDeadline, underBudgetAll, PAYMENT_WINDOW_BUDGET_MS, budgetSpent, currentBudget } from "../upstream-deadline.js";
import { ceilingPassed } from "../run-ceiling.js";
// DEADLINES (src/upstream-deadline.js): each read under its own cap and the
// handler budget, the one retry included; a read that outlives it is a 503
// naming the upstream and the step, never a 504.
const TIMEOUT_MS = 10_000;
const RETRY_BACKOFF_MS = 1500;

// --- response cache (this process, and every replica through the shared store) --
// Keyed by the full upstream URL (which encodes every input that changes the
// answer). Bounded: oldest entries drop past MAX_ENTRIES. An entry is the body
// text plus the fetch time (src/tools/coingecko-cache.js shares it across
// replicas with the same TTL); the parsed JSON is memoized on the entry, and
// handlers project from it every time, never mutate it.
export const TTL = Object.freeze({ price: 60_000, list: 300_000, coinList: 600_000 });
const MAX_ENTRIES = 256;
const cache = createCgCache("markets", { max: MAX_ENTRIES, keepParsed: true });

export function clearCryptoMarketsCache() { cache.clear(); historyMisses.clear(); ecbTable = null; ecbDownUntil = 0; contractRefsDownUntil = 0; }

// --- exchange-rates' reference: the ECB's rates ---------------------------------
// The cross rates exchange-rates computes are compared with the European
// Central Bank's euro foreign exchange reference rates, the FX tools' own
// source (src/tools/frankfurter.js; free to reuse with the ECB cited). One
// USD-based table, kept in this process for ECB_TABLE_TTL_MS (the ECB
// publishes once a business day) and read under a short cap of its own: a
// reference that cannot be read leaves the answer as it is
// (`check: "unavailable"`) and is not tried again for ECB_BACKOFF_MS.
export const ECB_CHECK = "ecb-reference";
// The citation the answer carries (the ECB asks to be named as the source).
export const ECB_REFERENCE_SOURCE = "European Central Bank reference rates (via Frankfurter)";
// The read's own cap, per attempt: the reference host's answer has taken
// about 2.2 s on a slow day, which a 2.5 s cap with no second attempt turned
// into `check: "unavailable"` while the host was answering. Each attempt
// gets 4 s, and an attempt that timed out, could not connect or met a 5xx is
// tried once more (ECB_READ_ATTEMPTS) while the handler's budget still holds
// an optional read (budgetSpent). Both attempts go through upstreamFetch, so
// a run's ceiling (src/run-ceiling.js, through the handler budget) still
// ends them. A 4xx or an unusable body is not retried.
export const ECB_READ_MS = 4_000;
export const ECB_READ_ATTEMPTS = 2;
export const ECB_TABLE_TTL_MS = 30 * 60_000;
export const ECB_BACKOFF_MS = 30_000;
let ecbTable = null; // { at, date, rates: { EUR: 0.85, ... } } per 1 USD
let ecbDownUntil = 0;
let ecbInFlight = null;
/** One read of the reference table: { res, ctx }; throws with `retry` set when another attempt may answer. */
async function ecbAttempt() {
  const ctx = { label: "Reference rates", step: "reference rates", timeoutMs: ECB_READ_MS, tag: "[crypto-markets]" };
  let res;
  try {
    res = await upstreamFetch(ratesUrl({ base: "USD" }), { headers: { "User-Agent": userAgent(), Accept: "application/json" } }, ctx);
  } catch (e) {
    // A daily ceiling or a spent budget is the answer; a timeout or a transport failure may not be.
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { retry: !e?.hardCap && !e?.ceilingCut && !e?.budgetSpent });
  }
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { retry: res.status >= 500 });
  const shaped = latestShape(JSON.parse(await bodyUnderDeadline(res.text(), ctx)), "USD");
  if (!shaped || !Object.keys(shaped.rates).length) throw new Error("no rates");
  return shaped;
}
/** The USD-based reference table, or null. Never throws. */
async function readEcbTable() {
  const now = Date.now();
  if (ecbTable && now - ecbTable.at < ECB_TABLE_TTL_MS) return ecbTable;
  if (now < ecbDownUntil) return null;
  ecbInFlight ||= (async () => {
    try {
      let shaped = null;
      for (let n = 1; ; n++) {
        try { shaped = await ecbAttempt(); break; } catch (e) {
          if (!e?.retry || n >= ECB_READ_ATTEMPTS || budgetSpent() || ceilingPassed()) throw e;
        }
      }
      ecbTable = { at: Date.now(), date: shaped.date, rates: shaped.rates };
      return ecbTable;
    } catch {
      ecbDownUntil = Date.now() + ECB_BACKOFF_MS;
      return null;
    } finally { ecbInFlight = null; }
  })();
  return ecbInFlight;
}
/** Units of `code` per 1 USD in the reference table, or null. */
function ecbPerUsd(table, code) {
  const c = String(code).toUpperCase();
  if (c === "USD") return 1;
  const v = Object.hasOwn(table.rates, c) ? table.rates[c] : null;
  return typeof v === "number" && v > 0 ? v : null;
}
/** A rate at 8 significant digits. */
function sig(x) { return Number.isFinite(x) ? Number(x.toPrecision(8)) : null; }

function userAgent() {
  return (process.env.CRYPTO_USER_AGENT || "").trim() || "Mozilla/5.0 (compatible; Agent402/1.0; +https://agent402.tools)";
}

function headers() {
  return {
    "User-Agent": userAgent(),
    Accept: "application/json",
    ...cgKeyHeaders(),
  };
}

// One upstream GET with the cache in front. `ttlMs` picks the cache class.
// Returns { data, fetchedAt, cached, expiresAt } (expiresAt: when the kept entry ends, ms).
// The key's per-minute limit covers the whole deployment, so paid
// traffic has to be paced here rather than discovered at the upstream 429. A
// caller that arrives with an empty bucket gets 503 (capacity) and is not
// charged; a cache hit never takes a token.
// The bucket is SHARED with crypto-kit since 2026-09-03 (src/tools/coingecko-rate.js):
// one key, one minute budget, whichever kit spends it.
import { cgTake, cgRefusal, resetCgRateLimit, cgReserveUnconfirmed, cgScopeAll, cgNoteUnknownId, cgUnknownToday, cgForgetUnknownId, cgUnknownIdOfPath } from "./coingecko-rate.js";
import { attribute, creditAnswers, COINGECKO_CREDIT } from "../data-attribution.js";
import { markResaleBarred, markResaleComputed, markResaleCleared, MARKET_DATA_RESALE_REASON, MARKET_DATA_CLEARANCE } from "../resale-terms.js";
import { createCgCache } from "./coingecko-cache.js";
import { ratesUrl, latestShape } from "./frankfurter.js";
import { round, sharePct, ratioOf, medianOf, percentileOf, hhiOf, placesOf, sum, moveBand, MOVE_SCALE, turnoverBand, sizeBand, capTier, athBand, spreadBand, agreementOf, scoreBand, METHOD_MOVE, METHOD_TURNOVER, METHOD_SIZE, METHOD_TIER, METHOD_ATH, METHOD_HHI } from "./market-computed.js";
import { lookbackStats, dailyStats, activityStats, candleShape, observationsOf, windowOf, METHOD_SUMMARY, METHOD_DAILY, METHOD_ACTIVITY, METHOD_CANDLES, METHOD_CLOSE, lookbackOptional } from "./lookback-stats.js";
export { resetCgRateLimit };

// `reduce` (optional): { name, fn }. The upstream body is passed through fn
// once, when it is fetched, and only the reduced value is cached (under its
// own key, so the same URL read whole elsewhere keeps its own entry): a large
// document a tool computes over is kept as the few fields it reads.
export async function cgGet(path, params, ttlMs, reduce = null) {
  const url = new URL(cgBase() + path);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "") continue;
    url.searchParams.set(k, String(v));
  }
  const key = url.toString();
  const cacheKey = reduce ? `${key}#${reduce.name}` : key;
  const { entry, cached } = await cache.through(cacheKey, ttlMs, () => cgLoad(key, path, reduce));
  entry.data ??= JSON.parse(entry.text);
  return { data: entry.data, fetchedAt: entry.fetchedAt, cached, expiresAt: entry.expiresAt };
}

// A coin's or an exchange's markets are read from its own document
// (/coins/{id}, /exchanges/{id}), which carries its 100 largest tickers by
// volume. The paged ticker lists (/coins/{id}/tickers, /exchanges/{id}/tickers)
// are not read: from 2027-01-20 02:00 UTC the source serves them to its
// Analyst plan and above only, and the document's tickers are the same rows
// as a ticker list's first page by volume. Only the name and the tickers are
// kept from the document.
export const TICKERS_PER_DOCUMENT = 100;
export const reduceTickers = Object.freeze({
  name: "tickers",
  fn: (doc) => (doc && typeof doc === "object" && !Array.isArray(doc) ? { name: doc.name ?? null, ...(Array.isArray(doc.tickers) ? { tickers: doc.tickers.slice(0, TICKERS_PER_DOCUMENT) } : {}) } : doc),
});
/** The query that asks a coin's document for its tickers and no other block. */
export const COIN_TICKERS_QUERY = Object.freeze({ localization: "false", tickers: "true", market_data: "false", community_data: "false", developer_data: "false", sparkline: "false" });

// --- ids confirmed before they are read ---------------------------------------
// A call whose ids no list has confirmed reserves a place in the share of the
// day kept for calls that end unsettled (src/tools/coingecko-rate.js
// cgReserveUnconfirmed) and reads them as asked. Once that share is full, an
// id that one list document names in full (a coin, an exchange, a platform, a
// quote currency) is checked against that list before the id's own read: an
// id the list does not name is answered with no read, so made-up ids cannot
// keep spending the day paid calls run on, and a real id is read as before.
// The list is read at most once an hour and only while the share is full; a
// list that cannot be read decides nothing (the id's own read goes ahead).
// Network and pool ids have no single list; the screens that read them stop
// short of the reserve kept for the other tools.
const idsOf = (d) => (Array.isArray(d) ? d.map((r) => r?.id).filter((x) => typeof x === "string") : []);
const ID_LISTS = Object.freeze({
  coin: { path: "/coins/list", reduce: { name: "ids", fn: idsOf } },
  exchange: { path: "/exchanges/list", reduce: { name: "ids", fn: idsOf } },
  platform: { path: "/asset_platforms", reduce: { name: "ids", fn: idsOf } },
  currency: { path: "/simple/supported_vs_currencies", reduce: { name: "codes", fn: (d) => (Array.isArray(d) ? d.filter((x) => typeof x === "string").map((x) => x.toLowerCase()) : []) } },
});
export const ID_LIST_TTL_MS = 60 * 60_000;
const idSets = new WeakMap(); // a cached id list -> its Set
const unknownIdError = (kind) => Object.assign(bad(kind === "currency" ? "Unknown currency: the quote currency is not listed upstream" : "Unknown id: the coin, exchange or platform is not tracked upstream", 422), { unknownId: true });
/** Split `ids` into the ones that may be read and the ones the list does not
 *  name. Every id may be read while the call holds a place in the unsettled
 *  share (or when the list cannot be read). */
async function listSetOf(list) {
  let read;
  try { read = await cgGet(list.path, {}, ID_LIST_TTL_MS, list.reduce); } catch { return null; }
  let set = idSets.get(read.data);
  if (!set) { set = new Set(read.data); idSets.set(read.data, set); }
  return set.size ? set : null;
}
export async function knownIdsGate(kind, ids) {
  const list = ID_LISTS[kind];
  if (!list || !ids.length) return { known: ids, unknown: [] };
  // An id called unknown earlier today is answered with no read of its own,
  // unless its list (read at most once an hour) names it now.
  let remembered = ids.filter((id) => cgUnknownToday(kind, id));
  if (remembered.length) {
    const named = await listSetOf(list);
    if (named) for (const id of remembered) if (named.has(id)) cgForgetUnknownId(kind, id);
    remembered = remembered.filter((id) => cgUnknownToday(kind, id));
  }
  const rest = remembered.length ? ids.filter((id) => !remembered.includes(id)) : ids;
  if (!rest.length) return { known: [], unknown: remembered };
  if (await cgReserveUnconfirmed()) return { known: rest, unknown: remembered };
  const set = await listSetOf(list);
  if (!set) return { known: rest, unknown: remembered };
  const unknown = rest.filter((id) => !set.has(id));
  for (const id of unknown) cgNoteUnknownId(kind, id);
  return { known: rest.filter((id) => set.has(id)), unknown: [...remembered, ...unknown] };
}
/** One id: answered 422 (`unknownId`) with no read when the list does not name it. */
export async function knownIdGate(kind, id) {
  const { unknown } = await knownIdsGate(kind, [id]);
  if (unknown.length) throw unknownIdError(kind);
}

// --- coin-history misses --------------------------------------------------------
// A coin and date with no market data answer 422 (free). The miss is kept for
// a day per coin and date, so a repeat answers the same 422 with no read. The
// memo is bounded: past HISTORY_MISS_MAX entries the oldest is dropped.
export const HISTORY_MISS_TTL_MS = 86_400_000;
export const HISTORY_MISS_MAX = 5000;
const historyMisses = new Map(); // "coin|YYYY-MM-DD" -> expiry (ms)
const noHistory = () => bad("No market data recorded for that coin on that date", 422);
function historyMissed(key) {
  const exp = historyMisses.get(key);
  if (exp == null) return false;
  if (exp > Date.now()) return true;
  historyMisses.delete(key);
  return false;
}
function noteHistoryMiss(key) {
  historyMisses.delete(key);
  historyMisses.set(key, Date.now() + HISTORY_MISS_TTL_MS);
  while (historyMisses.size > HISTORY_MISS_MAX) historyMisses.delete(historyMisses.keys().next().value);
}

// One upstream read for cgGet: the body text of a 200 that parses as JSON, or
// a thrown refusal (never cached).
async function cgLoad(key, path, reduce = null) {
  const why = await cgTake(Date.now());
  if (why) throw cgRefusal(why, "Market data");
  // The ctx of the read that answered is kept, so its body read runs under
  // the same deadline (a stalled body is the 503 deadline, not "non-JSON").
  const ctxOf = new WeakMap();
  const attempt = () => { const c = { label: "Market data upstream", step: stepOf(path), timeoutMs: TIMEOUT_MS, tag: "[crypto-markets]" }; return upstreamFetch(key, { headers: headers() }, c).then((r) => { ctxOf.set(r, c); return r; }); };
  let res = await attempt();
  // One retry on 429/5xx after a short backoff: the key's minute bucket is
  // shared and a chained agent call can brush it; a second failure of the same class maps
  // below.
  // The retry is a second request, so it takes its own token.
  // The retry is taken only when the handler budget can hold the backoff and
  // another read.
  if ((res.status === 429 || res.status >= 500) && !budgetSpent(currentBudget(), RETRY_BACKOFF_MS + 2_000)) {
    await new Promise((r) => setTimeout(r, RETRY_BACKOFF_MS));
    if ((await cgTake(Date.now())) === null) {
      try {
        const again = await attempt();
        if (again.ok || again.status !== res.status) res = again;
      } catch { /* keep the first response */ }
    }
  }
  if (!res.ok) {
    const s = res.status;
    // `unknownId` marks the one 422 that is the upstream's verdict on the id itself.
    if (s === 404) {
      // The upstream's verdict on the id this path reads, kept for the day (knownIdsGate).
      const named = cgUnknownIdOfPath(path);
      if (named) cgNoteUnknownId(named.kind, named.id);
      throw Object.assign(bad("Unknown id: the coin, exchange or platform is not tracked upstream", 422), { unknownId: true });
    }
    // `throttled` marks the source's own rate limit for an in-process caller
    // (src/tools/bundle-kit.js runs this read once and starts no further unit).
    if (s === 429) throw Object.assign(bad("Market data upstream rate-limited this request - retry in about 60 seconds", 503), { throttled: true });
    if (s === 401 || s === 403) {
      // Plan/range codes are about the request; any other 401/403 is this
      // server's key, which no buyer input can fix.
      let code = null;
      try { const b = await res.json(); code = Number(b?.status?.error_code ?? b?.error?.status?.error_code); } catch { /* no body */ }
      if (code === 10005 || code === 10012) throw bad("Market data upstream refused the request: outside the plan's allowed range (history is limited to the past 365 days) or an endpoint this plan does not serve", 422);
      throw bad(`Market data is not configured on this deployment.${notChargedHere()}`, 503);
    }
    if (s >= 500) throw bad(`Market data upstream HTTP ${s} - try again later`, 502);
    throw bad(`Market data upstream rejected the request (HTTP ${s}) - check the inputs`, 422);
  }
  // A reducer with `fromText` reads the body itself (a large list, in slices
  // that leave the event loop free between them); the body is then never
  // parsed whole. It is handed the response headers too (a paged list names
  // its next page in `link`).
  let text, data;
  try { text = await bodyUnderDeadline(res.text(), ctxOf.get(res) || {}); if (!reduce?.fromText) data = JSON.parse(text); }
  catch (err) { if (err?.statusCode) throw err; throw bad("Market data upstream returned non-JSON", 502); }
  if (reduce) {
    try { data = reduce.fromText ? await reduce.fromText(text, res.headers) : reduce.fn(data); text = JSON.stringify(data); }
    catch (err) { if (err?.statusCode) throw err; throw bad("Market data upstream returned an unexpected shape", 502); }
  }
  // Every document read here is an object or a list. A body that parses to
  // anything else (null, a string, a number) is an upstream failure: thrown,
  // so it is never cached and no handler reads fields off it.
  if (data === null || typeof data !== "object") throw bad("Market data upstream returned an unexpected shape", 502);
  return { text, data };
}

// --- input helpers --------------------------------------------------------------
const ID_RE = /^[a-z0-9][a-z0-9-_.]{0,99}$/i;

function takeId(raw, field, { required = true } = {}) {
  if (raw == null || raw === "") {
    if (required) throw bad(`"${field}" is required (slug-style id, e.g. "bitcoin")`);
    return null;
  }
  if (typeof raw !== "string") throw bad(`"${field}" must be a string`);
  const s = raw.trim().toLowerCase();
  if (!ID_RE.test(s)) throw bad(`"${field}" must be a slug-style id (letters, digits, hyphens; max 100 chars)`);
  return s;
}

function takeCurrency(raw, dflt = "usd") {
  if (raw == null || raw === "") return dflt;
  if (typeof raw !== "string") throw bad('"currency" must be a string');
  const s = raw.trim().toLowerCase();
  if (!/^[a-z0-9]{2,8}$/.test(s)) throw bad('"currency" must be a 2-8 char code (usd, eur, btc, eth)');
  return s;
}

function takeInt(raw, field, { min, max, dflt }) {
  if (raw == null || raw === "") return dflt;
  const n = typeof raw === "number" ? raw : (typeof raw === "string" && /^-?\d+$/.test(raw.trim()) ? parseInt(raw, 10) : NaN);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`"${field}" must be an integer ${min}-${max}`);
  return n;
}

function takeBool(raw, dflt = false) {
  if (raw == null || raw === "") return dflt;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes") return true;
    if (s === "false" || s === "0" || s === "no") return false;
  }
  throw bad("boolean fields accept true/false");
}

// Comma-separated or array list of slug-style ids.
function takeIdList(raw, field, max) {
  const items = Array.isArray(raw) ? raw : (typeof raw === "string" ? raw.split(",") : null);
  if (!items) throw bad(`"${field}" is required (comma-separated list or array)`);
  const out = [];
  for (const x of items) {
    if (typeof x !== "string") throw bad(`"${field}" entries must be strings`);
    const s = x.trim().toLowerCase();
    if (!s) continue;
    if (!ID_RE.test(s)) throw bad(`"${field}" entry "${x.slice(0, 40)}" is not a valid id`);
    out.push(s);
  }
  if (out.length === 0) throw bad(`"${field}" is empty`);
  if (out.length > max) throw bad(`"${field}" must contain at most ${max} entries (got ${out.length})`);
  return out;
}

// Contract addresses: EVM hex, Solana/base58, Algorand base32, Hedera 0.0.x,
// Stellar issuer forms all fit "printable, no whitespace, <= 128 chars".
const CONTRACT_RE = /^[A-Za-z0-9._:\-]{3,128}$/;
function takeContracts(raw, max = 25) {
  const items = Array.isArray(raw) ? raw : (typeof raw === "string" ? raw.split(",") : null);
  if (!items) throw bad('"contracts" is required (comma-separated contract addresses or an array)');
  const out = [];
  for (const x of items) {
    if (typeof x !== "string") throw bad('"contracts" entries must be strings');
    const s = x.trim();
    if (!s) continue;
    if (!CONTRACT_RE.test(s)) throw bad(`"contracts" entry "${s.slice(0, 40)}" is not a valid contract address`);
    out.push(s);
  }
  if (out.length === 0) throw bad('"contracts" is empty');
  if (out.length > max) throw bad(`"contracts" must contain at most ${max} entries (got ${out.length})`);
  return out;
}

const DAY_MS = 86_400_000;
const MAX_HISTORY_DAYS = 365; // history window, enforced locally

// Accepts unix seconds (number or numeric string) or an ISO-8601 / YYYY-MM-DD
// string. Returns unix seconds.
function takeTime(raw, field) {
  if (raw == null || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.floor(raw > 1e12 ? raw / 1000 : raw);
  if (typeof raw === "string") {
    const s = raw.trim();
    if (/^\d{9,13}$/.test(s)) { const n = Number(s); return Math.floor(n > 1e12 ? n / 1000 : n); }
    const t = Date.parse(s);
    if (Number.isFinite(t)) return Math.floor(t / 1000);
  }
  throw bad(`"${field}" must be unix seconds or an ISO-8601 date (e.g. 2026-08-01 or 1754006400)`);
}

// Relative window like "6h", "3d", "2w" -> milliseconds.
function takeLookback(raw) {
  if (raw == null || raw === "") return null;
  const m = typeof raw === "string" ? raw.trim().toLowerCase().match(/^(\d{1,4})\s*([hdw])$/) : null;
  if (!m) throw bad('"lookback" must be like "6h", "3d" or "2w"');
  const n = parseInt(m[1], 10);
  const unit = m[2] === "h" ? 3_600_000 : m[2] === "d" ? DAY_MS : 7 * DAY_MS;
  const ms = n * unit;
  if (ms <= 0 || ms > MAX_HISTORY_DAYS * DAY_MS) throw bad(`"lookback" must be between 1h and ${MAX_HISTORY_DAYS}d`);
  return ms;
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null));
const pct = (v) => (num(v) == null ? null : +num(v).toFixed(4));
const iso = (v) => {
  if (v == null || v === "") return null;
  if (typeof v === "number") return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
// Label the series spacing from the data itself (upstream picks the
// granularity by window AND by how far back it starts; asserting it from the
// inputs alone mislabels an older 1-day window, which arrives hourly).
function granularityOf(timesMs) {
  const ts = timesMs.filter((t) => typeof t === "number").slice(0, 8);
  if (ts.length < 2) return null;
  const deltas = [];
  for (let k = 1; k < ts.length; k++) deltas.push(ts[k] - ts[k - 1]);
  deltas.sort((a, b) => a - b);
  const d = deltas[Math.floor(deltas.length / 2)];
  if (d <= 0) return null;
  if (d < 3_600_000) return `${Math.round(d / 60_000)}m`;
  if (d < DAY_MS) return `${Math.round(d / 3_600_000)}h`;
  return `${Math.round(d / DAY_MS)}d`;
}
const trim = (s, n) => (typeof s === "string" ? (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s) : null);
const upper = (s) => (typeof s === "string" && s ? s.toUpperCase() : null);

// --- series statistics ----------------------------------------------------------
// The history tools answer statistics computed from a series, never the
// series (src/tools/lookback-stats.js holds the formulas and the `method`
// sentences): the window's return (changePct), annualized and realized
// volatility, the largest peak-to-trough fall with its times, best and worst
// step and day, the last observation against the window's high and low, a
// trend line, and market-cap and volume changes and ratios. Each is null
// when the series is too short to say.
/** Volatility and drawdown of a price series given as parallel arrays of
 *  times (ms) and prices; points with no positive price are skipped. */
export function riskStats(timesMs, values) {
  const { volatilityPct, maxDrawdownPct } = lookbackStats(timesMs, values).summary;
  return { volatilityPct, maxDrawdownPct };
}
/** What a history tool answers for one series: the window it covers (times
 *  and counts only), the summary, drawdown, extremes and trend blocks, the
 *  day-over-day block and, when market caps or volumes are given, the
 *  activity block. No value of the series is in it. */
export function lookbackAnswer(timesMs, values, { caps = null, vols = null, ...opts } = {}) {
  const { ts } = observationsOf(timesMs, values);
  const out = { window: windowOf(ts), ...lookbackStats(timesMs, values, opts), daily: dailyStats(timesMs, values) };
  if (caps || vols) out.activity = activityStats(caps, vols);
  return out;
}
/** What each history tool stopped returning, in the answer's `withdrawn` field. */
export const WITHDRAWN_NOTES = Object.freeze({
  "crypto-history": "bars[] and summary.first, last, high and low are withdrawn (raw source series); summary.changePct, volatilityPct and maxDrawdownPct are unchanged.",
  "coin-ohlc": "bars[] and summary.first, last, high and low are withdrawn (raw source series); summary.changePct, volatilityPct and maxDrawdownPct are unchanged.",
  "coin-market-chart-range": "points[] and summary.first, last, high and low are withdrawn (raw source series); summary.changePct, volatilityPct and maxDrawdownPct are unchanged.",
  "coin-history": "price, marketCap, volume24h and allCurrencies are withdrawn (raw source data), and symbol and name are no longer read; summary.changePct is the return since the date.",
});

// --- coin-history window ---------------------------------------------------------
// The since-date read ends at a 5-minute step (one cached read inside it),
// and a first observation later than this after the date means the source
// holds nothing for the date itself.
const SINCE_DATE_STEP_S = 300;
const SINCE_DATE_MAX_GAP_MS = 36 * 3_600_000;

// --- candles ---------------------------------------------------------------------
// One candle read for a coin (validated, gated, cached 60 s): the rows as
// the source gave them, for code in this process only. The public coin-ohlc
// route answers statistics over them; no route returns them.
const OHLC_DAYS = [1, 7, 14, 30, 90, 180, 365];
/** The input checks of a candle read. */
function readCandlesInput(i) {
  const coin = takeId(i.coin, "coin");
  const currency = takeCurrency(i.currency);
  const days = takeInt(i.days, "days", { min: 1, max: 365, dflt: 7 });
  if (!OHLC_DAYS.includes(days)) throw bad(`"days" must be one of ${OHLC_DAYS.join(", ")}`);
  return { coin, currency, days };
}
async function readCandles(i) {
  const { coin, currency, days } = readCandlesInput(i);
  await knownIdGate("coin", coin);
  await knownIdGate("currency", currency);
  const { data, fetchedAt, cached } = await cgGet(`/coins/${encodeURIComponent(coin)}/ohlc`, { vs_currency: currency, days }, TTL.price);
  if (!Array.isArray(data)) throw bad("Market data upstream returned an unexpected shape", 502);
  return { coin, currency, days, data, fetchedAt, cached };
}

// --- computed answers -------------------------------------------------------------
const nowMs = () => Date.now();
const ageSecondsOf = (isoTime) => { const t = Date.parse(isoTime ?? ""); return Number.isFinite(t) ? Math.max(0, Math.round((nowMs() - t) / 1000)) : null; };
const yearsSince = (year) => (num(year) == null ? null : Math.max(0, new Date().getUTCFullYear() - num(year)));
const daysSince = (isoTime) => { const t = Date.parse(isoTime ?? ""); return Number.isFinite(t) ? Math.max(0, Math.floor((nowMs() - t) / DAY_MS)) : null; };
const upShare = (xs) => { const s = xs.filter((x) => x != null); return s.length ? round((s.filter((x) => x > 0).length / s.length) * 100, 1) : null; };

// coin-price-by-contract's second source. A token whose contract belongs to a
// coin with a market on the second source (crypto-kit's symbol map) is
// checked against it. The contracts come from the coin list read with its
// platforms, reduced when fetched to those coins only and kept an hour. A
// list that cannot be read leaves the price answer whole (check:
// "unavailable") and is not tried again for CONTRACT_REFS_BACKOFF_MS, so a
// refused read is not repeated by every call behind it.
export const CONTRACT_REFS_BACKOFF_MS = 60_000;
let contractRefs = null, contractRefsDownUntil = 0;
/** { contract -> coin id } for `platform`, for coins the second source lists; null when the list cannot be read. */
async function referenceIdsOf(platform, hasReferenceMarket) {
  contractRefs ||= { name: "reference-contracts", fn: (d) => {
    const out = {};
    for (const c of Array.isArray(d) ? d : []) {
      if (!hasReferenceMarket(c?.id)) continue;
      for (const [plat, addr] of Object.entries(c.platforms || {})) if (plat && typeof addr === "string" && addr) (out[plat] ||= {})[contractKey(addr)] = c.id;
    }
    return out;
  } };
  if (Date.now() < contractRefsDownUntil) return null;
  try { const { data } = await cgGet("/coins/list", { include_platform: "true" }, ID_LIST_TTL_MS, contractRefs); return data?.[platform] || {}; } catch { contractRefsDownUntil = Date.now() + CONTRACT_REFS_BACKOFF_MS; return null; }
}
// EVM addresses compare case-insensitively; every other form is compared as written.
const contractKey = (addr) => (/^0x[0-9a-fA-F]{40}$/.test(addr) ? addr.toLowerCase() : addr);

const CONTRACT_PRICE_METHOD = `price: the market source's last price for the token, the one figure of its own in this answer. stale: its timestamp is older than 10 minutes. divergencePct: the price's gap in percent to the second source's oracle price, for a token whose contract belongs to a coin that source lists a market for (null otherwise). move24h: the 24h move as a band. ${METHOD_MOVE}`;
const CONTRACT_PRICE_WITHDRAWN = "marketCap, volume24h and change24hPct are withdrawn (the source's own figures): move24h is the 24h change as a band.";

// One profile read (validated, gated, cached 5 minutes): the document as the
// source gave it, for code in this process only.
/** The input checks of a coin profile read. */
const readProfileInput = (i) => ({ coin: takeId(i.coin, "coin"), currency: takeCurrency(i.currency) });
async function readProfile(i) {
  const { coin, currency } = readProfileInput(i);
  await knownIdGate("coin", coin);
  const { data: d, fetchedAt, cached } = await cgGet(`/coins/${encodeURIComponent(coin)}`, {
    // The community_data and developer_data blocks were removed upstream on
    // 2026-08-28; the sentiment figure read here is a top-level field.
    localization: "false", tickers: "false", market_data: "true", community_data: "false", developer_data: "false", sparkline: "false",
  }, TTL.list);
  if (!d || typeof d !== "object" || !d.id) throw bad("Market data upstream returned an unexpected shape", 502);
  return { coin, currency, d, fetchedAt, cached };
}
const profilePlatforms = (d) => Object.entries(d.detail_platforms || {})
  .filter(([k]) => k !== "")
  .map(([platform, v]) => ({ platform, contract: v?.contract_address || null, decimals: num(v?.decimal_place) }));
/** The figures of a profile's market block, for computing only: never answered by a route. */
function profileFigures(d, currency) {
  const md = d.market_data || {};
  const pick = (obj) => (obj && typeof obj === "object" ? num(obj[currency]) : null);
  return {
    price: pick(md.current_price), marketCap: pick(md.market_cap), fullyDilutedValuation: pick(md.fully_diluted_valuation), volume24h: pick(md.total_volume),
    high24h: pick(md.high_24h), low24h: pick(md.low_24h),
    change24hPct: pct(md.price_change_percentage_24h_in_currency?.[currency] ?? md.price_change_percentage_24h),
    change7dPct: pct(md.price_change_percentage_7d_in_currency?.[currency] ?? md.price_change_percentage_7d),
    change30dPct: pct(md.price_change_percentage_30d_in_currency?.[currency] ?? md.price_change_percentage_30d),
    change1yPct: pct(md.price_change_percentage_1y_in_currency?.[currency] ?? md.price_change_percentage_1y),
    ath: pick(md.ath), athDate: iso(md.ath_date?.[currency]), athChangePct: pct(md.ath_change_percentage?.[currency]),
    atl: pick(md.atl), atlDate: iso(md.atl_date?.[currency]),
    circulatingSupply: num(md.circulating_supply), totalSupply: num(md.total_supply), maxSupply: num(md.max_supply),
    lastUpdated: iso(md.last_updated || d.last_updated),
  };
}
/** coin-profile's `market` block, computed from the figures (pure; exported for tests). */
export function profileMarket(m, { rank = null, currency = "usd" } = {}) {
  const turnoverPct = sharePct(m.volume24h, m.marketCap, 4);
  const fdvToCapRatio = ratioOf(m.fullyDilutedValuation, m.marketCap, 2);
  const supplyCap = m.maxSupply != null && m.maxSupply > 0 ? m.maxSupply : m.totalSupply;
  const below = m.price != null && m.ath > 0 ? Math.min(0, (m.price / m.ath - 1) * 100) : null;
  const width = m.high24h != null && m.low24h != null ? m.high24h - m.low24h : null;
  const moves = { d1: moveBand(m.change24hPct), d7: moveBand(m.change7dPct, MOVE_SCALE.d7), d30: moveBand(m.change30dPct, MOVE_SCALE.d30), y1: moveBand(m.change1yPct, MOVE_SCALE.y1) };
  const dirs = [moves.d1, moves.d7, moves.d30].map((b) => (b == null ? null : /up/.test(b) ? 1 : /down/.test(b) ? -1 : 0));
  const trend = dirs.some((x) => x == null) ? null : dirs.every((x) => x > 0) ? "aligned-up" : dirs.every((x) => x < 0) ? "aligned-down" : "mixed";
  const flags = [];
  if (fdvToCapRatio != null && fdvToCapRatio > 2) flags.push("dilution-overhang");
  if (turnoverPct != null && turnoverPct < 1) flags.push("thin-turnover");
  if (turnoverPct != null && turnoverPct > 25) flags.push("high-turnover");
  if (below != null && below < -80) flags.push("deep-drawdown");
  if (below != null && below > -5) flags.push("near-high");
  return {
    capTier: capTier(rank), sizeBand: currency === "usd" ? sizeBand(m.marketCap) : null,
    turnoverPct, turnoverBand: turnoverBand(turnoverPct),
    fdvToCapRatio, circulatingSharePct: sharePct(m.circulatingSupply, supplyCap), supplyCapped: m.maxSupply != null && m.maxSupply > 0,
    rangePosition24hPct: width != null && width > 0 && m.price != null ? round(Math.min(100, Math.max(0, ((m.price - m.low24h) / width) * 100)), 1) : null,
    rangeWidth24hPct: width != null && m.low24h > 0 ? round((width / m.low24h) * 100, 2) : null,
    moves, trend,
    athDrawdownBand: athBand(below), athAgeDays: daysSince(m.athDate),
    atlMultiple: ratioOf(m.price, m.atl, 2), atlAgeDays: daysSince(m.atlDate),
    flags, lastUpdated: m.lastUpdated, ageSeconds: ageSecondsOf(m.lastUpdated),
  };
}
const PROFILE_METHOD = `market is computed here from the coin's market snapshot in the currency asked. ${METHOD_TIER} ${METHOD_SIZE} ${METHOD_TURNOVER} fdvToCapRatio: fully diluted value over market cap; circulatingSharePct: circulating supply over the maximum supply (the total where none is set; supplyCapped says which); rangePosition24hPct: where the price sits between the 24h low (0) and high (100); rangeWidth24hPct: the 24h high less the low, over the low x 100; moves: the 24h, 7-day, 30-day and one-year moves as bands, and trend whether the first three agree. ${METHOD_MOVE} ${METHOD_ATH} athAgeDays and atlAgeDays: days since the all-time high and low; atlMultiple: the price over the all-time low. sentimentBand: the share of up votes as positive (60% or more), negative (40% or less) or mixed. Flags: dilution-overhang (fdvToCapRatio above 2), thin-turnover (under 1%), high-turnover (above 25%), deep-drawdown (more than 80% below the high), near-high (within 5%).`;
const PROFILE_WITHDRAWN = "description, watchlistUsers, sentimentUpPct and the market block's price, marketCap, fullyDilutedValuation, volume24h, high24h, low24h, the percent changes, ath, atl and the supply counts are withdrawn (the source's own text and figures); crypto-price answers the coin's checked price.";

const CATEGORY_METHOD = `Over every category the source lists. rank: the place in the order asked; capVsLargestPct: the category's market cap over the largest category's x 100 (categories overlap, so no share of a total is given); move24h: the 24h market-cap move as a band; change24hPercentile: the share of categories (0-100) whose move is at or below it; change24hVsMedianPct: the move less the median category's. ${METHOD_MOVE} turnoverPct: 24h volume over market cap x 100. Flags: leading and lagging mark the three strongest and the three weakest categories by 24h move among those at least 0.1% of the largest.`;
const CATEGORY_WITHDRAWN = "marketCap, marketCapChange24hPct, volume24h, topCoins and updatedAt are withdrawn (the source's own figures and lists); the order, the bands and the percentiles are computed here.";

const DEFI_METHOD = `Computed here from the DeFi totals and the whole-market totals. defiSharePct: DeFi market cap over the whole crypto market cap x 100; defiToEthRatioPct: DeFi market cap over ETH's x 100; defiTurnoverPct: DeFi 24h volume over DeFi market cap x 100 (turnoverBand: thin under 1%, normal under 5%, active under 20%, heavy); defiVolumeSharePct: DeFi 24h volume over the whole market's x 100; relativeTurnover: DeFi turnover over the whole market's turnover (above 1: DeFi trades more for its size); topCoin.concentration: the largest DeFi coin's share of DeFi as dominant (30% or more), leading (15% or more) or modest. marketTotals says whether the whole-market totals were read; without them the shares of the whole market are null.`;
const DEFI_WITHDRAWN = "defiMarketCapUsd, ethMarketCapUsd, defiVolume24hUsd, defiDominancePct and topCoin.defiDominancePct are withdrawn (the source's own figures); defiSharePct is the dominance computed here.";

// The exchange board's universe: the source's 250 highest-ranked venues in one read.
const EXCHANGE_UNIVERSE = 250;
const exchangeFigures = (e) => ({ id: e?.id ?? null, name: e?.name ?? null, country: e?.country ?? null, year: num(e?.year_established), centralized: typeof e?.centralized === "boolean" ? e.centralized : null, url: e?.url ?? null, trust: num(e?.trust_score), reported: num(e?.trade_volume_24h_btc), normalized: num(e?.trade_volume_24h_btc_normalized) });
// A venue's 24h volume: the normalized figure where the source gives one,
// else the reported one (the source's list and profile carry the reported
// figure only, read 2026-12-01).
const venueVolume = (f) => (f.normalized > 0 ? f.normalized : f.reported > 0 ? f.reported : null);
function exchangeRow(f, { total }) {
  const trustBand = scoreBand(f.trust);
  const age = yearsSince(f.year);
  const flags = [];
  if (trustBand === "low") flags.push("low-trust");
  if (age != null && age < 2) flags.push("new-venue");
  return { id: f.id, name: f.name, country: f.country, yearEstablished: f.year, url: f.url, trustBand, volumeSharePct: sharePct(venueVolume(f), total), flags };
}
const EXCHANGE_METHOD = `Over the ${EXCHANGE_UNIVERSE} highest-ranked venues. rank: the place in the source's trust order; trustBand: its 1-10 trust score as high (8 or more), medium (5 or more) or low; volumeSharePct: the venue's 24h volume (the normalized figure where the source gives one, else the reported one) over the venues' summed volume x 100. hhi: the concentration of that volume over the board. ${METHOD_HHI} Flags: low-trust, new-venue (under 2 years).`;
const EXCHANGE_WITHDRAWN = "trustScore, trustScoreRank, volume24hBtc, volume24hBtcNormalized, description, coinsCount and pairsCount are withdrawn (the source's own figures and text), and a list row no longer carries centralized (the source's list does not give it; a profile does); shares and bands are computed here.";

const TICKERS_METHOD = `Over the exchange's 100 largest markets by volume (the tickers read), or those of them trading the coins asked for. volumeSharePct: the market's USD volume over the summed USD volume of the markets read x 100; spreadBand: the quoted bid-ask width as tight (0.05% or less), normal (0.3% or less) or wide; deviationVsCoinMedianBps: the market's USD price against the median USD price of the same coin's markets among those read, in basis points (null with fewer than two); trust, anomaly and stale are the source's flags. hhi: the concentration of volume over the markets read. ${METHOD_HHI} Flags: stale, anomaly, wide-spread, price-outlier (50 bps or more from the coin's median).`;
const TICKERS_WITHDRAWN = "last, volume24h, lastUsd, volume24hUsd, lastBtc, spreadPct, targetCoinId and tradeUrl are withdrawn (the source's own figures and links); crypto-price answers a coin's checked price and exchange-spread its price across venues.";

const RATES_METHOD = `rate: units of the row's currency per 1 base, a cross computed here from the market source's table (each unit's quote against one common unit, divided). referenceRate: the European Central Bank's reference rate for the same pair (per 1 referenceBase: the base when it is a fiat unit, else USD); divergencePct: the market cross's gap to it in percent; agreement: agree (within 0.25%), drift (within 1%), diverge. Only fiat and commodity units are answered, and the base is one of them.`;
const RATES_WITHDRAWN = "perBtc, the crypto rows and the BTC base are withdrawn (the source's own table); crypto-price answers a coin's checked price in any currency.";

const SEARCH_MATCH = Object.freeze({ symbol: 100, id: 95, name: 90, prefix: 60, contains: 30, related: 10 });
/** How a search row matches the query, scored here (pure; exported for tests). */
export function matchOf(query, { id = null, symbol = null, name = null } = {}) {
  const q = String(query).trim().toLowerCase();
  const f = [symbol, id, name].map((x) => (typeof x === "string" ? x.toLowerCase() : ""));
  const type = f[0] === q ? "symbol" : f[1] === q ? "id" : f[2] === q ? "name" : f.some((x) => x.startsWith(q)) ? "prefix" : f.some((x) => x.includes(q)) ? "contains" : "related";
  return { matchType: type, matchScore: SEARCH_MATCH[type] };
}
const SEARCH_METHOD = `matchType and matchScore are computed here from the query: symbol (100, the ticker equals it), id (95), name (90), prefix (60, a ticker, id or name starts with it), contains (30) or related (10, matched by the source alone). Coins are ordered by matchScore, then by market-cap place (rank). ${METHOD_TIER} best: the first coin, with confidence exact (one coin matches the ticker, id or name exactly), ambiguous (several coins share the exact ticker: the largest by market cap is named and ambiguousSymbols counts them) or likely.`;

const RWA_METHOD = `Computed here from each asset's onchain market row. capRank: the place by market cap among the rows read; capSharePct and volumeSharePct: the row's share of their summed market cap and 24h volume; move24h: the 24h price move as a band. ${METHOD_MOVE} ${METHOD_TURNOVER} rangePosition24hPct: where the price sits between the 24h low (0) and high (100); rangeWidth24hPct: the 24h high less the low, over the low x 100; netIssuance24hPct: the market cap's 24h change less the price's ((1 + cap change) / (1 + price change) - 1, in percent): tokens minted (positive) or redeemed. tracking.premiumBps: a tokenized commodity's price against the troy-ounce spot cross rate, in basis points (positive = above it); referenceStatus says whether the reference was read. summary: the rows read, the concentration of market cap, the largest row's share and the share of rows up on the day. ${METHOD_HHI} Flags: thin-turnover (under 1%), off-reference (100 bps or more from the reference), net-minting or net-redeeming (1% or more in a day).`;
const RWA_WITHDRAWN = "price, marketCap, volume24h, high24h, low24h, change24h, change24hPct, marketCapChange24h, marketCapChange24hPct, image and tracking.referencePrice are withdrawn (the source's own figures); shares, ratios, bands and the premium are computed from them here.";
const ISSUER_METHOD = `Computed here from the issuer's totals and token list. ${METHOD_TURNOVER} capChange24hPct: the 24h change in tokenized market cap over the cap a day earlier x 100, and capMove24h its band. ${METHOD_MOVE} platformMix: the platforms its tokens are issued on, each with its token count and share of the tokens; multiPlatformSharePct: the share of tokens issued on more than one platform.`;
const ISSUER_WITHDRAWN = "marketCap, marketCapChange24h and volume24h are withdrawn (the source's own figures); the turnover, the change and the platform mix are computed here.";
/** The input checks of coin-search, run before payment and before any source is read. */
function readCoinSearchInput(i) {
  if (typeof i.query !== "string" || !i.query.trim()) throw bad('"query" is required (1-64 chars)');
  const query = i.query.trim().replace(/\s+/g, " ");
  if (query.length > 64) throw bad('"query" must be at most 64 chars');
  if (/[\u0000-\u001f\u007f]/.test(query)) throw bad('"query" contains control characters');
  const limit = takeInt(i.limit, "limit", { min: 1, max: 50, dflt: 10 });
  return { query, limit };
}
/** The input checks of exchange-rates, run before payment and before any source is read. */
function readExchangeRatesInput(i) {
  const want = i.currencies == null || i.currencies === "" ? null : new Set(takeIdList(i.currencies, "currencies", 60));
  const type = i.type == null || i.type === "" ? null : String(i.type).trim().toLowerCase();
  if (type === "crypto") throw bad('"type" is fiat or commodity: crypto rows are no longer answered here (crypto-price answers a coin\'s checked price in any currency)');
  if (type && !["fiat", "commodity"].includes(type)) throw bad('"type" must be fiat or commodity');
  const base = i.base == null || i.base === "" ? "usd" : takeId(i.base, "base");
  // The base this route once defaulted to: refused with the fix, before any read.
  if (base === "btc") throw bad('use base=usd; btc is not offered as a base. Accepted bases are fiat and commodity units (usd, the default, eur, jpy, xau, ...); crypto-price answers a coin\'s checked price in any currency');
  return { want, type, base };
}
/** The input checks of exchange-tickers, run before payment and before any source is read. */
function readExchangeTickersInput(i) {
  const exchange = takeId(i.exchange, "exchange");
  const coins = i.coins == null || i.coins === "" ? null : takeIdList(i.coins, "coins", 10);
  // One page: the exchange's 100 largest markets by volume. `page` is still
  // accepted as 1, so a caller that sends it is answered.
  const page = takeInt(i.page, "page", { min: 1, max: 100, dflt: 1 });
  if (page !== 1) throw bad('"page" is 1, the only page: the board is computed over the exchange\'s 100 largest markets by volume. Use "coins" to narrow it');
  const limit = takeInt(i.limit, "limit", { min: 1, max: 100, dflt: 50 });
  return { exchange, coins, page, limit };
}
/** The input checks of exchanges, run before payment and before any source is read. */
function readExchangesInput(i) {
  const exchange = takeId(i.exchange, "exchange", { required: false });
  if (exchange) return { exchange };
  return { exchange, limit: takeInt(i.limit, "limit", { min: 1, max: 100, dflt: 25 }), page: takeInt(i.page, "page", { min: 1, max: 50, dflt: 1 }) };
}
/** The input checks of coin-categories, run before payment and before any source is read. */
function readCoinCategoriesInput(i) {
  const orders = ["market_cap_desc", "market_cap_asc", "market_cap_change_24h_desc", "market_cap_change_24h_asc", "name_asc", "name_desc"];
  const order = i.order == null || i.order === "" ? "market_cap_desc" : String(i.order).trim().toLowerCase();
  if (!orders.includes(order)) throw bad(`"order" must be one of ${orders.join(", ")}`);
  const limit = takeInt(i.limit, "limit", { min: 1, max: 100, dflt: 25 });
  return { order, limit };
}
/** The input checks of coin-market-chart-range, run before payment and before any source is read. */
function readCoinMarketChartRangeInput(i) {
  const coin = takeId(i.coin, "coin");
  const currency = takeCurrency(i.currency);
  const nowSec = Math.floor(Date.now() / 1000);
  const to = takeTime(i.to, "to") ?? nowSec;
  const lookbackMs = takeLookback(i.lookback);
  let from = takeTime(i.from, "from");
  if (from == null) from = lookbackMs != null ? to - Math.floor(lookbackMs / 1000) : to - 86_400;
  if (to > nowSec + 60) throw bad('"to" is in the future');
  if (from >= to) throw bad('"from" must be before "to"');
  if ((nowSec - from) * 1000 > MAX_HISTORY_DAYS * DAY_MS + DAY_MS) throw bad(`the window must lie within the past ${MAX_HISTORY_DAYS} days on this plan`);
  return { coin, currency, to, from };
}
/** The input checks of coin-history, run before payment and before any source is read. */
function readCoinHistoryInput(i) {
  const coin = takeId(i.coin, "coin");
  const currency = takeCurrency(i.currency);
  let dateStr;
  if (i.date != null && i.date !== "") {
    if (typeof i.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(i.date.trim())) throw bad('"date" must be YYYY-MM-DD');
    dateStr = i.date.trim();
    const t = Date.parse(dateStr + "T00:00:00Z");
    if (!Number.isFinite(t)) throw bad('"date" is not a valid calendar date');
    const ageDays = (Date.now() - t) / DAY_MS;
    if (ageDays < 0) throw bad('"date" is in the future');
    if (ageDays > MAX_HISTORY_DAYS) throw bad(`"date" must be within the past ${MAX_HISTORY_DAYS} days on this plan`);
  } else {
    const daysAgo = takeInt(i.daysAgo, "daysAgo", { min: 1, max: MAX_HISTORY_DAYS, dflt: 30 });
    dateStr = new Date(Date.now() - daysAgo * DAY_MS).toISOString().slice(0, 10);
  }
  return { coin, currency, dateStr };
}
/** The input checks of coin-price-by-contract, run before payment and before any source is read. */
function readCoinPriceByContractInput(i) {
  const platform = takeId(i.platform, "platform");
  const contracts = takeContracts(i.contracts, 25);
  const currency = takeCurrency(i.currency);
  return { platform, contracts, currency };
}

// --- tools --------------------------------------------------------------------
export const CRYPTO_MARKETS_TOOLS = [
  // ===========================================================================
  // coin-price-by-contract: a token's checked price by platform + contract.
  // ===========================================================================
  {
    route: "GET /api/coin-price-by-contract",
    name: "Checked token price by contract address",
    slug: "coin-price-by-contract",
    category: "crypto",
    price: "$0.005",
    description:
      "Checked live price for chain tokens looked up by CONTRACT ADDRESS on a platform. Works for ERC-20, SPL and other tokens on ethereum, base, polygon-pos, arbitrum-one, optimism, solana and more. A computed, cross-checked answer, not a market-data feed. Per token: the price, a staleness flag and the 24h move as a band. In usd, a token of a coin with a perpetual on Hyperliquid, an on-chain perp exchange, also carries divergencePct against that oracle price; check says whether a check ran. The market cap, volume and 24h change figures are not returned. Up to 25 contracts per call, any vs currency. Use it when an agent holds a token address and no coin id. Unknown addresses come back as null. Cached in-process for 60 seconds.",
    tags: ["crypto", "token", "price", "contract", "erc20", "evm", "solana", "market-data"],
    discovery: {
      input: { platform: "ethereum", contracts: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", currency: "usd" },
      inputSchema: {
        properties: {
          platform: { type: "string", maxLength: 100, description: "Asset platform id: ethereum, base, polygon-pos, arbitrum-one, solana, ..." },
          contracts: { type: "string", description: "Comma-separated contract addresses (max 25), or an array." },
          currency: { type: "string", maxLength: 8, description: "vs currency (default usd)." },
        },
        required: ["platform", "contracts"],
      },
      output: {
        example: {
          source: "coingecko", fetchedAt: "2026-08-22T13:20:00.000Z", cached: false,
          platform: "ethereum", currency: "usd", count: 1, check: "no-reference",
          tokens: [
            { contract: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", price: 0.9999, lastUpdated: "2026-08-22T13:15:40.000Z", stale: false, divergencePct: null, move24h: "flat" },
          ],
        },
      },
    },
    validateInput: readCoinPriceByContractInput,
    handler: async (i) => {
      const { platform, contracts, currency } = readCoinPriceByContractInput(i);
      await knownIdGate("platform", platform);
      const { data, fetchedAt, cached } = await cgGet(`/simple/token_price/${encodeURIComponent(platform)}`, {
        contract_addresses: contracts.join(","), vs_currencies: currency,
        include_24hr_change: "true", include_last_updated_at: "true",
      }, TTL.price);
      if (!data || typeof data !== "object" || Array.isArray(data)) throw bad("Market data upstream returned an unexpected shape", 502);
      // Upstream keys EVM addresses lowercase; look up case-insensitively so a
      // checksummed input still matches.
      const byLower = new Map(Object.entries(data).map(([k, v]) => [k.toLowerCase(), v]));
      // The check (crypto-kit applyPriceCheck) runs over the priced rows; the
      // 24h change is read into its band and not answered.
      const K = await import("./crypto-kit.js");
      const priced = contracts.some((c) => byLower.has(c.toLowerCase()));
      const refs = currency === "usd" && priced ? await referenceIdsOf(platform, K.hasReferenceMarket) : {};
      const computed = new Map(), coinIds = new Map();
      const tokens = contracts.map((c) => {
        const row = byLower.get(c.toLowerCase());
        if (!row) return { contract: c, price: null, lastUpdated: null, stale: null, divergencePct: null, move24h: null };
        const contract = Object.keys(data).find((k) => k.toLowerCase() === c.toLowerCase()) || c;
        const out = { contract, price: num(row[currency]), lastUpdated: iso(row.last_updated_at) };
        // The coin the contract belongs to, when the second source lists a market for it (never answered).
        coinIds.set(out, refs?.[contractKey(contract)] ?? refs?.[contractKey(c)] ?? null);
        computed.set(out, { move24h: K.priceRowComputed({ change: num(row[`${currency}_24h_change`]) }, currency).move24h });
        return out;
      });
      let check = await K.applyPriceCheck(tokens.filter((t) => computed.has(t)).map((t) => [coinIds.get(t), t]), currency);
      if (refs === null) check = "unavailable";
      // The row keeps the staleness flag and the gap; the check's other
      // fields (the age, the agreement word, the second source's own change)
      // are crypto-price's.
      for (const t of tokens) if (computed.has(t)) { delete t.ageSeconds; delete t.agreement; delete t.referenceChange24hPct; Object.assign(t, computed.get(t)); }
      return K.checkCredited({ source: SOURCE, fetchedAt, cached, platform, currency, count: tokens.filter((t) => t.price != null).length, check, tokens, method: CONTRACT_PRICE_METHOD, withdrawn: CONTRACT_PRICE_WITHDRAWN }, check);
    },
  },

  // ===========================================================================
  // coin-profile: one coin's identity + a market position computed here.
  // ===========================================================================
  {
    route: "GET /api/coin-profile",
    name: "Coin profile",
    // A search-only name: the profile carries the coin's market position.
    slug: "coin-profile", aliases: ["coin-snapshot"],
    category: "crypto",
    price: "$0.008",
    description:
      "One coin's identity and market position by id. Identity: name/symbol, market-cap rank, categories, contract addresses per platform, links, hashing algorithm and genesis date. The market block is computed here in your currency: size tier and band, turnover with its band, fully diluted value over market cap, the circulating share of supply and where the price sits in its 24h range. It also carries the 24h, 7-day, 30-day and one-year moves as bands with a trend word, a band for the distance below the all-time high, a sentiment band and flags. Computed answers, not a price feed: no price, market cap, volume, supply count or percent change is returned. For the checked price use crypto-price. Cached in-process for 5 minutes.",
    tags: ["crypto", "coin", "profile", "metadata", "market-position", "supply", "dilution", "links"],
    discovery: {
      input: { coin: "ethereum", currency: "usd" },
      inputSchema: {
        properties: {
          coin: { type: "string", maxLength: 100, description: "Coin id (bitcoin, ethereum, usd-coin, ...). Use coin-search to resolve a symbol." },
          currency: { type: "string", maxLength: 8, description: "vs currency the market block is measured in (default usd)." },
        },
        required: ["coin"],
      },
      output: {
        example: {
          source: "coingecko", fetchedAt: "2026-08-22T13:20:00.000Z", cached: false,
          id: "ethereum", symbol: "ETH", name: "Ethereum", rank: 2, currency: "usd",
          categories: ["Smart Contract Platform", "Layer 1 (L1)"],
          platforms: [{ platform: "ethereum", contract: null, decimals: null }],
          links: { homepage: "https://www.ethereum.org/", explorers: ["https://etherscan.io/"], repos: ["https://github.com/ethereum/go-ethereum"], twitter: "ethereum", reddit: "https://www.reddit.com/r/ethereum", whitepaper: null },
          hashingAlgorithm: "Ethash", genesisDate: "2015-07-30", ageDays: 4041,
          market: { capTier: "top-10", sizeBand: "mega", turnoverPct: 4.8485, turnoverBand: "normal", fdvToCapRatio: 1, circulatingSharePct: 100, supplyCapped: false, rangePosition24hPct: 38.2, rangeWidth24hPct: 3.76, moves: { d1: "up", d7: "down", d30: "up", y1: "down" }, trend: "mixed", athDrawdownBand: "50-80% below", athAgeDays: 1746, atlMultiple: 5599.58, atlAgeDays: 3959, flags: [], lastUpdated: "2026-08-22T13:19:00.000Z", ageSeconds: 60 },
          sentimentBand: "positive",
        },
      },
    },
    validateInput: readProfileInput,
    handler: async (i) => {
      const { currency, d, fetchedAt, cached } = await readProfile(i);
      const firstUrl = (arr) => (Array.isArray(arr) ? arr.find((u) => typeof u === "string" && u) || null : null);
      const urls = (arr, n) => (Array.isArray(arr) ? arr.filter((u) => typeof u === "string" && u).slice(0, n) : []);
      const links = d.links || {};
      const rank = num(d.market_cap_rank), up = num(d.sentiment_votes_up_percentage);
      return {
        source: SOURCE, fetchedAt, cached,
        id: d.id, symbol: upper(d.symbol), name: d.name ?? null, rank, currency,
        categories: Array.isArray(d.categories) ? d.categories.filter((c) => typeof c === "string").slice(0, 25) : [],
        platforms: profilePlatforms(d),
        links: {
          homepage: firstUrl(links.homepage),
          explorers: urls(links.blockchain_site, 3),
          repos: urls(links.repos_url?.github, 3),
          twitter: links.twitter_screen_name || null,
          reddit: links.subreddit_url || null,
          whitepaper: links.whitepaper || null,
        },
        hashingAlgorithm: d.hashing_algorithm ?? null,
        genesisDate: d.genesis_date ?? null, ageDays: daysSince(d.genesis_date ? `${d.genesis_date}T00:00:00Z` : null),
        market: profileMarket(profileFigures(d, currency), { rank, currency }),
        sentimentBand: up == null ? null : up >= 60 ? "positive" : up <= 40 ? "negative" : "mixed",
        method: PROFILE_METHOD, withdrawn: PROFILE_WITHDRAWN,
      };
    },
  },

  // ===========================================================================
  // coin-history: what changed since a given date (computed; no snapshot).
  // ===========================================================================
  {
    route: "GET /api/coin-history",
    name: "Coin change since a date",
    slug: "coin-history", aliases: ["coin-change-since-date", "historical-change"],
    category: "crypto",
    price: "$0.005",
    description:
      "What a coin has done since ONE past date, computed here from its price history: the percent return from that date (00:00 UTC) to now, annualized volatility, the largest drawdown with its peak, trough and recovery times, the best and worst day, the distance from the high and the low set since the date, a trend line, and the market-cap and volume change. Pass `date` (YYYY-MM-DD) or `daysAgo` (1-365), and the `currency` to measure in. Computed answers only, not a price feed. Use it to mark a position against a date, compute a since-date return or compare entry dates. The date must lie within the past 365 days, enforced before the call; a coin with no data on that date answers 422. Cached in-process for 5 minutes. Every formula is in `method`. The former price, marketCap, volume24h and allCurrencies fields are withdrawn (raw source data), as are symbol and name; summary.changePct is the since-date return. Information only, not investment advice.",
    tags: ["crypto", "history", "since-date", "return", "date", "drawdown", "volatility"],
    discovery: {
      input: { coin: "bitcoin", daysAgo: 30, currency: "usd" },
      inputSchema: {
        properties: {
          coin: { type: "string", maxLength: 100, description: "Coin id (bitcoin, ethereum, ...)." },
          date: { type: "string", description: "Start date YYYY-MM-DD (UTC), within the past 365 days. Alternative to daysAgo." },
          daysAgo: { type: "number", description: "Days before today, 1-365 (used when date is absent; default 30)." },
          currency: { type: "string", maxLength: 8, description: "Currency the figures are measured in (default usd)." },
        },
        required: ["coin"],
      },
      output: {
        optional: lookbackOptional(),
        example: {
          source: "coingecko", fetchedAt: "2026-08-22T13:20:00.000Z", cached: false,
          id: "bitcoin", date: "2026-07-23", currency: "usd",
          summary: { changePct: -3.9, volatilityPct: 41.3, maxDrawdownPct: -9.9, fromHighPct: -6, fromLowPct: 4.3 },
        },
      },
    },
    validateInput: readCoinHistoryInput,
    handler: async (i) => {
      const { coin, currency, dateStr } = readCoinHistoryInput(i);
      const missKey = `${coin}|${dateStr}`;
      if (historyMissed(missKey)) throw noHistory();
      await knownIdGate("coin", coin);
      await knownIdGate("currency", currency);
      // One read, as before: the series from the date to now. The end is held
      // to a 5-minute step so the same question inside it is one cached read.
      const from = Math.floor(Date.parse(dateStr + "T00:00:00Z") / 1000);
      const to = Math.max(from + 60, Math.floor(Date.now() / 1000 / SINCE_DATE_STEP_S) * SINCE_DATE_STEP_S);
      const { data, fetchedAt, cached } = await cgGet(`/coins/${encodeURIComponent(coin)}/market_chart/range`, { vs_currency: currency, from, to }, TTL.list);
      const prices = Array.isArray(data?.prices) ? data.prices : null;
      if (!prices) throw bad("Market data upstream returned an unexpected shape", 502);
      const times = prices.map((r) => num(r?.[0])), values = prices.map((r) => num(r?.[1]));
      const firstAt = times.find((t, k) => t != null && values[k] != null && values[k] > 0);
      // Nothing recorded on the date itself (the first observation is later
      // than the date, or there is none): the free 422, kept for the day.
      if (firstAt == null || firstAt - from * 1000 > SINCE_DATE_MAX_GAP_MS) { noteHistoryMiss(missKey); throw noHistory(); }
      const col = (rows) => (Array.isArray(rows) ? rows.map((r) => num(r?.[1])) : null);
      const look = lookbackAnswer(times, values, { caps: col(data.market_caps), vols: col(data.total_volumes) });
      return {
        source: SOURCE, fetchedAt, cached, id: coin, date: dateStr, currency,
        ...look,
        method: `${METHOD_SUMMARY} Here the first observation is the date's (00:00 UTC), so summary.changePct is the return since the date. ${METHOD_DAILY} ${METHOD_ACTIVITY} ${METHOD_CLOSE}`,
        withdrawn: WITHDRAWN_NOTES["coin-history"],
      };
    },
  },

  // ===========================================================================
  // coin-ohlc: candle statistics (computed; no candles).
  // ===========================================================================
  {
    route: "GET /api/coin-ohlc",
    name: "Coin OHLC candle statistics",
    slug: "coin-ohlc",
    category: "crypto",
    price: "$0.003",
    description:
      "Candle statistics for a coin, computed here from its OHLC candles and answered without the candles: days 1 (30-min candles), 7 or 14 (4-hour), 30 / 90 / 180 / 365 (daily), in any vs currency; these are computed answers only, not a price feed. It answers the window's % change, annualized and realized volatility, maximum drawdown with its peak, trough and recovery times, the share of up candles, the average body and wicks as a share of the candle range, the average true range as a share of price, the last close against the window's high and low, and a trend line. Use it for range and volatility work, regime checks and sizing without handling candles. Cached in-process for 60 seconds. Every formula is in `method`. bars[] and summary.first/last/high/low are withdrawn (raw source series); summary.changePct, volatilityPct and maxDrawdownPct are unchanged and candleStats is new. Information only, not investment advice.",
    pageSummary:
      "Candle statistics for a coin, computed here from its OHLC candles and answered without the candles. Pass days 1 (30-min candles), 7 or 14 (4-hour), or 30, 90, 180 or 365 (daily), in any vs currency. It answers the window's % change, annualized and realized volatility, maximum drawdown with its peak, trough and recovery times, the share of up candles, the average body and wicks, the average true range as a share of price, the last close against the window's high and low, and a trend line. Computed answers only, not a price feed. Every formula is in `method`. Information only, not investment advice.",
    tags: ["crypto", "ohlc", "candles", "statistics", "technical-analysis", "volatility", "drawdown"],
    discovery: {
      input: { coin: "bitcoin", days: 7, currency: "usd" },
      inputSchema: {
        properties: {
          coin: { type: "string", maxLength: 100, description: "Coin id (bitcoin, ethereum, ...)." },
          days: { type: "number", description: "1, 7, 14, 30, 90, 180 or 365 (default 7)." },
          currency: { type: "string", maxLength: 8, description: "vs currency (default usd)." },
        },
        required: ["coin"],
      },
      output: {
        optional: lookbackOptional({ activity: null }),
        example: {
          source: "coingecko", fetchedAt: "2026-08-22T13:20:00.000Z", cached: false,
          coin: "bitcoin", currency: "usd", days: 7, count: 42, granularity: "4h",
          summary: { changePct: 3.16, volatilityPct: 41.2, maxDrawdownPct: -4.1, fromHighPct: -2.35, fromLowPct: 4.95 },
          candleStats: { upSharePct: 55, bodyPct: 47, upperWickPct: 26, lowerWickPct: 27, atrPct: 1.1 },
        },
      },
    },
    validateInput: readCandlesInput,
    handler: async (i) => {
      const { coin, currency, days, data, fetchedAt, cached } = await readCandles(i);
      const whole = data.filter((r) => Array.isArray(r) && r.length >= 5);
      const times = whole.map((r) => num(r[0]));
      const look = lookbackAnswer(times, whole.map((r) => num(r[4])), { first: num(whole[0]?.[1]), highs: whole.map((r) => num(r[2])), lows: whole.map((r) => num(r[3])) });
      return {
        source: SOURCE, fetchedAt, cached, coin, currency, days, count: whole.length,
        granularity: granularityOf(data.map((r) => r?.[0])),
        ...look,
        candleStats: candleShape(whole),
        method: `${METHOD_SUMMARY} Here the observations are candle closes, changePct starts at the first candle's open, and the window's high and low are the candles' own. ${METHOD_DAILY} ${METHOD_CANDLES} ${METHOD_CLOSE}`,
        withdrawn: WITHDRAWN_NOTES["coin-ohlc"],
      };
    },
  },

  // ===========================================================================
  // coin-market-chart-range: statistics over an arbitrary window (computed).
  // ===========================================================================
  {
    route: "GET /api/coin-market-chart-range",
    name: "Coin statistics for a time window",
    slug: "coin-market-chart-range",
    category: "crypto",
    price: "$0.008",
    description:
      "A coin's return, volatility and drawdown over an ARBITRARY window, computed here from its price history and answered without the series. The window is `from`/`to` as unix seconds or ISO dates, or `lookback` (\"6h\", \"3d\", \"2w\") ending now. The summary carries the period return, annualized volatility (from the spacing of the observations), maximum drawdown and the last observation against the window's high and low, with the drawdown's peak, trough and recovery times, the best and worst step and day, a trend line, and the market-cap and volume change and mean turnover beside it. Computed answers only, not a price feed. Observations are automatic upstream: 5-minute for a window of 1 day or less, hourly up to 90 days, daily beyond. The windowed sibling of crypto-history (which counts days back from now): use it to measure the window around a specific event or a filing date, or the same window across coins. Window must lie within the past 365 days on this plan, enforced before the call. Cached in-process for 60 seconds. Every formula is in `method`. points[] and summary.first/last/high/low are withdrawn (raw source series); summary.changePct, volatilityPct and maxDrawdownPct are unchanged. Information only, not investment advice.",
    tags: ["crypto", "history", "range", "statistics", "volatility", "drawdown", "event-study"],
    discovery: {
      input: { coin: "ethereum", lookback: "3d" },
      inputSchema: {
        properties: {
          coin: { type: "string", maxLength: 100, description: "Coin id (bitcoin, ethereum, ...)." },
          from: { type: "string", description: "Window start: unix seconds or ISO-8601 date. Default = to minus 24h." },
          to: { type: "string", description: "Window end: unix seconds or ISO-8601 date. Default = now." },
          lookback: { type: "string", description: "Alternative to from: a window ending at `to`, like \"6h\", \"3d\" or \"2w\"." },
          currency: { type: "string", maxLength: 8, description: "vs currency (default usd)." },
        },
        required: ["coin"],
      },
      output: {
        optional: lookbackOptional(),
        example: {
          source: "coingecko", fetchedAt: "2026-08-22T13:20:00.000Z", cached: false,
          coin: "ethereum", currency: "usd", from: "2026-08-19T13:20:00.000Z", to: "2026-08-22T13:20:00.000Z", count: 73, granularity: "1h",
          summary: { changePct: 1.85, volatilityPct: 52.6, maxDrawdownPct: -5.2, fromHighPct: -2.26, fromLowPct: 3.15 },
        },
      },
    },
    validateInput: readCoinMarketChartRangeInput,
    handler: async (i) => {
      const { coin, currency, to, from } = readCoinMarketChartRangeInput(i);
      await knownIdGate("coin", coin);
      await knownIdGate("currency", currency);
      const { data, fetchedAt, cached } = await cgGet(`/coins/${encodeURIComponent(coin)}/market_chart/range`, { vs_currency: currency, from, to }, TTL.price);
      const prices = Array.isArray(data?.prices) ? data.prices : null;
      if (!prices) throw bad("Market data upstream returned an unexpected shape", 502);
      const col = (rows) => (Array.isArray(rows) ? rows.map((r) => num(r?.[1])) : null);
      const times = prices.map((r) => num(r?.[0]));
      return {
        source: SOURCE, fetchedAt, cached, coin, currency,
        from: new Date(from * 1000).toISOString(), to: new Date(to * 1000).toISOString(),
        count: prices.length, granularity: granularityOf(prices.map((r) => r?.[0])),
        ...lookbackAnswer(times, prices.map((r) => num(r?.[1])), { caps: col(data.market_caps), vols: col(data.total_volumes) }),
        method: `${METHOD_SUMMARY} ${METHOD_DAILY} ${METHOD_ACTIVITY} ${METHOD_CLOSE}`,
        withdrawn: WITHDRAWN_NOTES["coin-market-chart-range"],
      };
    },
  },

  // ===========================================================================
  // coin-categories: a sector rotation board computed over every category.
  // ===========================================================================
  {
    route: "GET /api/coin-categories",
    name: "Crypto sector rotation board",
    slug: "coin-categories",
    category: "crypto",
    price: "$0.005",
    description:
      "A sector rotation board over every coin category (Layer 1, Meme, AI, DeFi, Stablecoins, RWA, ...), computed here. Per category: its place in the order asked, its size against the largest category, turnover, the 24h market-cap move as a band, its percentile and gap to the median category by that move, and a flag on the day's leaders and laggards. Computed answers, not a price feed: no category's market cap, volume or percent change is returned. Order by market_cap_desc (default), market_cap_asc, market_cap_change_24h_desc/asc, name_asc/desc; optional `query` filter; limit 1-100. Cached in-process for 5 minutes.",
    tags: ["crypto", "categories", "sectors", "narrative", "rotation", "breadth", "defi", "meme", "ai"],
    discovery: {
      input: { order: "market_cap_desc", limit: 10 },
      inputSchema: {
        properties: {
          order: { type: "string", description: "market_cap_desc (default), market_cap_asc, market_cap_change_24h_desc, market_cap_change_24h_asc, name_asc, name_desc." },
          limit: { type: "number", description: "1-100 (default 25)." },
          query: { type: "string", description: "Optional case-insensitive substring filter on the category name or id (e.g. \"meme\", \"layer-2\")." },
        },
      },
      output: {
        example: {
          source: "coingecko", fetchedAt: "2026-08-22T13:20:00.000Z", cached: false,
          order: "market_cap_desc", count: 1, totalCategories: 400,
          categories: [
            { rank: 1, id: "smart-contract-platform", name: "Smart Contract Platform", capVsLargestPct: 100, turnoverPct: 4.2, move24h: "up", change24hPercentile: 64.8, change24hVsMedianPct: 0.7, flags: [] },
          ],
        },
      },
    },
    validateInput: readCoinCategoriesInput,
    handler: async (i) => {
      const { order, limit } = readCoinCategoriesInput(i);
      const query = i.query == null || i.query === "" ? null : String(i.query).trim().toLowerCase().slice(0, 64);
      const { data, fetchedAt, cached } = await cgGet("/coins/categories", { order }, TTL.list);
      if (!Array.isArray(data)) throw bad("Market data upstream returned an unexpected shape", 502);
      // Each category's cap, volume and 24h cap change are read to compute
      // the columns and are not answered.
      const caps = data.map((c) => num(c.market_cap)), moves = data.map((c) => num(c.market_cap_change_24h));
      const largest = Math.max(0, maxOf(caps.filter((x) => x != null)));
      const places = placesOf(moves), median = medianOf(moves);
      // The three strongest and weakest categories of some size (0.1% of the
      // largest or more) by 24h move are flagged.
      const sized = [...data.keys()].filter((k) => places[k] != null && caps[k] != null && caps[k] >= largest * 0.001).sort((a, b) => places[a] - places[b]);
      const leading = new Set(sized.slice(0, 3)), lagging = new Set(sized.slice(-3).filter((k) => !leading.has(k)));
      const rows = data.map((c, idx) => {
        const turnoverPct = sharePct(num(c.volume_24h), caps[idx], 2);
        return {
          rank: idx + 1,
          id: c.id ?? null, name: c.name ?? null,
          capVsLargestPct: sharePct(caps[idx], largest), turnoverPct,
          move24h: moveBand(moves[idx]), change24hPercentile: percentileOf(moves, moves[idx]),
          change24hVsMedianPct: moves[idx] != null && median != null ? round(moves[idx] - median, 2) : null,
          flags: leading.has(idx) ? ["leading"] : lagging.has(idx) ? ["lagging"] : [],
        };
      });
      const filtered = query ? rows.filter((r) => (r.name || "").toLowerCase().includes(query) || (r.id || "").includes(query)) : rows;
      return {
        source: SOURCE, fetchedAt, cached, order, query, count: Math.min(limit, filtered.length), totalCategories: rows.length,
        categories: filtered.slice(0, limit),
        method: CATEGORY_METHOD, withdrawn: CATEGORY_WITHDRAWN,
      };
    },
  },

  // ===========================================================================
  // global-defi: DeFi's place in the whole market, computed here.
  // ===========================================================================
  {
    route: "GET /api/global-defi",
    name: "Global DeFi market structure",
    slug: "global-defi",
    category: "crypto",
    price: "$0.005",
    description:
      "DeFi's place in the crypto market, computed here from the DeFi totals and the whole-market totals. It answers DeFi's share of the whole market cap, the DeFi-to-ETH ratio, DeFi turnover with its band, DeFi's share of whole-market volume, its turnover relative to the whole market's, and the top DeFi coin with a concentration band. Computed answers, not a price feed: no market cap or volume is returned. This is token market value, not locked value. Cached in-process for 5 minutes.",
    tags: ["crypto", "defi", "global", "dominance", "turnover", "macro"],
    discovery: {
      input: {},
      inputSchema: { properties: {} },
      output: {
        example: {
          source: "coingecko", fetchedAt: "2026-08-22T13:20:00.000Z", cached: false,
          marketTotals: "read",
          defiSharePct: 4.16, defiToEthRatioPct: 38.3, defiTurnoverPct: 9.07, turnoverBand: "active",
          defiVolumeSharePct: 9.9, relativeTurnover: 2.4,
          topCoin: { name: "Lido Staked Ether", concentration: "leading" },
        },
      },
    },
    handler: async () => {
      const { data, fetchedAt, cached } = await cgGet("/global/decentralized_finance_defi", {}, TTL.list);
      const d = data?.data;
      if (!d || typeof d !== "object") throw bad("Market data upstream returned an unexpected shape", 502);
      // The whole-market totals are a second read; without them the shares of
      // the whole market are null and the DeFi-only figures stand.
      let g = null;
      try { g = (await cgGet("/global", {}, TTL.list)).data?.data ?? null; } catch { g = null; }
      const cap = num(d.defi_market_cap), vol = num(d.trading_volume_24h);
      const total = num(g?.total_market_cap?.usd), totalVol = num(g?.total_volume?.usd);
      const defiTurnoverPct = sharePct(vol, cap, 4), marketTurnover = sharePct(totalVol, total, 4);
      const top = num(d.top_coin_defi_dominance);
      return {
        source: SOURCE, fetchedAt, cached,
        marketTotals: total != null ? "read" : "unavailable",
        defiSharePct: sharePct(cap, total, 4), defiToEthRatioPct: sharePct(cap, num(d.eth_market_cap), 4),
        defiTurnoverPct, turnoverBand: turnoverBand(defiTurnoverPct),
        defiVolumeSharePct: sharePct(vol, totalVol), relativeTurnover: ratioOf(defiTurnoverPct, marketTurnover, 2),
        topCoin: { name: d.top_coin_name ?? null, concentration: top == null ? null : top >= 30 ? "dominant" : top >= 15 ? "leading" : "modest" },
        method: DEFI_METHOD, withdrawn: DEFI_WITHDRAWN,
      };
    },
  },

  // ===========================================================================
  // exchanges: a venue concentration board, or one venue's place on it.
  // ===========================================================================
  {
    route: "GET /api/exchanges",
    name: "Crypto exchange concentration board",
    slug: "exchanges",
    category: "crypto",
    price: "$0.003",
    description:
      `A venue board over the ${EXCHANGE_UNIVERSE} highest-ranked crypto exchanges, computed here. Per exchange: id, name, country, year established, URL, the source's trust score as a band, its share of the 24h volume traded across the whole board and flags for low-trust and new venues, with the concentration of that volume over the board given as a Herfindahl index. Computed answers, not a price feed: no venue's volume or trust score is returned. limit 1-100 (default 25), \`page\` for the next rows. Pass \`exchange\` (an id such as binance, gdax, kraken) for ONE exchange's place on the board instead, with its centralized flag, listed-market count, pairs per coin and social links. Cached in-process for 5 minutes.`,
    tags: ["crypto", "exchanges", "cex", "concentration", "volume-share", "venue"],
    discovery: {
      input: { limit: 10 },
      inputSchema: {
        properties: {
          limit: { type: "number", description: "List mode: 1-100 exchanges (default 25)." },
          page: { type: "number", description: "List mode: page number (default 1)." },
          exchange: { type: "string", maxLength: 100, description: "Profile mode: one exchange id (binance, gdax, kraken, ...)." },
        },
      },
      output: {
        example: {
          source: "coingecko", fetchedAt: "2026-08-22T13:20:00.000Z", cached: false,
          mode: "list", page: 1, count: 1,
          hhi: 1180,
          exchanges: [
            { rank: 1, id: "gdax", name: "Coinbase Exchange", country: "United States", yearEstablished: 2012, url: "https://www.coinbase.com/", trustBand: "high", volumeSharePct: 6.4, flags: [] },
          ],
        },
      },
    },
    validateInput: readExchangesInput,
    handler: async (i) => {
      const { exchange, limit, page } = readExchangesInput(i);
      const board = async () => {
        const { data, fetchedAt, cached } = await cgGet("/exchanges", { per_page: EXCHANGE_UNIVERSE, page: 1 }, TTL.list);
        if (!Array.isArray(data)) throw bad("Market data upstream returned an unexpected shape", 502);
        const figs = data.map(exchangeFigures);
        const vols = figs.map(venueVolume);
        return { figs, total: sum(vols.map((v) => v ?? 0)), vols, fetchedAt, cached };
      };
      if (exchange) {
        await knownIdGate("exchange", exchange);
        const { data: d, fetchedAt, cached } = await cgGet(`/exchanges/${encodeURIComponent(exchange)}`, {}, TTL.list);
        if (!d || typeof d !== "object" || !d.name) throw bad("Market data upstream returned an unexpected shape", 502);
        // Its place on the board is a second read; without it the share and
        // the rank are null and the venue's own columns stand.
        let b = null;
        try { b = await board(); } catch { b = null; }
        const at = b ? b.figs.findIndex((f) => f.id === exchange) : -1;
        const f = exchangeFigures({ ...d, id: exchange });
        const coins = num(d.coins), pairs = num(d.pairs);
        return {
          source: SOURCE, fetchedAt, cached, mode: "profile",
          exchange: {
            rank: at >= 0 ? at + 1 : null,
            ...exchangeRow(f, { total: at >= 0 ? b.total : null }),
            centralized: f.centralized,
            onBoard: b ? at >= 0 : null,
            tickerCount: Array.isArray(d.tickers) ? d.tickers.length : null,
            pairsPerCoin: ratioOf(pairs, coins, 2),
            hasTradingIncentive: typeof d.has_trading_incentive === "boolean" ? d.has_trading_incentive : null,
            links: { twitter: d.twitter_handle || null, facebook: d.facebook_url || null, reddit: d.reddit_url || null, telegram: d.telegram_url || null },
          },
          method: EXCHANGE_METHOD, withdrawn: EXCHANGE_WITHDRAWN,
        };
      }
      const b = await board();
      const from = (page - 1) * limit;
      const exchanges = b.figs.slice(from, from + limit).map((f, idx) => ({ rank: from + idx + 1, ...exchangeRow(f, { total: b.total }) }));
      const hhi = hhiOf(b.vols);
      return {
        source: SOURCE, fetchedAt: b.fetchedAt, cached: b.cached, mode: "list", page, count: exchanges.length,
        hhi,
        exchanges,
        method: EXCHANGE_METHOD, withdrawn: EXCHANGE_WITHDRAWN,
      };
    },
  },

  // ===========================================================================
  // exchange-tickers: one exchange's market-quality board.
  // ===========================================================================
  {
    route: "GET /api/exchange-tickers",
    name: "Exchange market-quality board",
    slug: "exchange-tickers",
    category: "crypto",
    price: "$0.008",
    description:
      "A market-quality board for one exchange, computed here over its 100 largest markets by volume. Per market: the pair and coin id, its share of those markets' USD-converted volume and the quoted bid-ask width as a band. Each market also carries its price against the median of the same coin's markets among them in basis points, trust, anomaly and stale flags and the last trade time, with the concentration of volume over the markets read. Computed answers, not a price feed: no last price, volume or quoted spread is returned. Filter by `coins` (max 10), applied within those 100 markets; one page, trimmed to `limit`. Cached in-process for 60 seconds.",
    tags: ["crypto", "exchange", "tickers", "markets", "pairs", "spread", "liquidity", "market-quality"],
    discovery: {
      // The 402 has no room for these two beside the listing text it already
      // carried; /openapi.json, the MCP listings and the tool page keep them.
      listingOmitsOutputFields: ["tickersRead", "scope"],
      input: { exchange: "binance", coins: "ethereum", limit: 5 },
      inputSchema: {
        properties: {
          exchange: { type: "string", maxLength: 100, description: "Exchange id (binance, gdax, kraken, ...)." },
          coins: { type: "string", description: "Optional comma-separated coin ids (max 10)." },
          page: { type: "number", maximum: 1, description: "1, the only page (default 1)." },
          limit: { type: "number", description: "Tickers returned, 1-100 (default 50)." },
        },
        required: ["exchange"],
      },
      output: {
        example: {
          source: "coingecko", fetchedAt: "2026-08-22T13:20:00.000Z", cached: false,
          exchange: "binance", exchangeName: "Binance", page: 1, tickersRead: 100, scope: "the exchange's 100 largest markets by volume, filtered to the coins asked for", count: 1,
          hhi: 5210,
          tickers: [
            { base: "ETH", target: "USDT", coinId: "ethereum", volumeSharePct: 69, spreadBand: "tight", deviationVsCoinMedianBps: 0.4, trust: "green", anomaly: false, stale: false, lastTradedAt: "2026-08-22T13:19:30.000Z", flags: [] },
          ],
        },
      },
    },
    validateInput: readExchangeTickersInput,
    handler: async (i) => {
      const { exchange, coins, page, limit } = readExchangeTickersInput(i);
      await knownIdGate("exchange", exchange);
      const { data: d, fetchedAt, cached } = await cgGet(`/exchanges/${encodeURIComponent(exchange)}`, {}, TTL.price, reduceTickers);
      if (!d || !Array.isArray(d.tickers)) throw bad("Market data upstream returned an unexpected shape", 502);
      const read = d.tickers.slice(0, TICKERS_PER_DOCUMENT);
      const asked = coins ? new Set(coins) : null;
      const kept = asked ? read.filter((t) => asked.has(String(t?.coin_id ?? "").toLowerCase())) : read;
      // Each market's price, volume and quoted spread are read to compute the
      // columns over the whole page and are not answered.
      const figs = kept.map((t) => ({ t, usd: num(t.converted_last?.usd), vol: num(t.converted_volume?.usd), spread: num(t.bid_ask_spread_percentage) }));
      const vols = figs.map((f) => (f.vol > 0 ? f.vol : null));
      const total = sum(vols.map((v) => v ?? 0));
      const byCoin = new Map();
      for (const f of figs) if (f.t.coin_id && f.usd > 0) byCoin.set(f.t.coin_id, [...(byCoin.get(f.t.coin_id) || []), f.usd]);
      const rows = figs.map((f, k) => {
        const { t } = f;
        const peers = byCoin.get(t.coin_id) || [];
        const med = peers.length >= 2 ? medianOf(peers) : null;
        const dev = med > 0 && f.usd > 0 ? round(((f.usd - med) / med) * 10_000, 1) : null;
        const band = spreadBand(f.spread), stale = Boolean(t.is_stale), anomaly = Boolean(t.is_anomaly);
        const flags = [];
        if (stale) flags.push("stale");
        if (anomaly) flags.push("anomaly");
        if (band === "wide") flags.push("wide-spread");
        if (dev != null && Math.abs(dev) >= 50) flags.push("price-outlier");
        return {
          base: t.base ?? null, target: t.target ?? null, coinId: t.coin_id ?? null,
          volumeSharePct: sharePct(vols[k], total), spreadBand: band, deviationVsCoinMedianBps: dev,
          trust: t.trust_score ?? null, anomaly, stale,
          lastTradedAt: iso(t.last_traded_at), flags,
        };
      });
      const tickers = rows.slice(0, limit);
      return {
        source: SOURCE, fetchedAt, cached, exchange, exchangeName: d.name ?? null, page, coins,
        tickersRead: read.length, scope: `the exchange's ${read.length} largest markets by volume${asked ? ", filtered to the coins asked for" : ""}`,
        count: tickers.length,
        hhi: hhiOf(vols),
        tickers,
        method: TICKERS_METHOD, withdrawn: TICKERS_WITHDRAWN,
      };
    },
  },

  // ===========================================================================
  // exchange-rates: fiat and commodity cross rates computed here from the
  // market table and checked against the ECB reference rates.
  // ===========================================================================
  {
    route: "GET /api/exchange-rates",
    name: "Crypto-market cross rates, checked",
    slug: "exchange-rates",
    category: "crypto",
    price: "$0.005",
    description:
      "Crypto-market exchange rates for fiat currencies and commodities, computed as crosses. Each row carries rate (units per 1 `base`, default usd; base=eur, jpy or xau quotes another unit). A fiat row the European Central Bank publishes also carries referenceRate (the ECB rate per 1 referenceBase: the base when fiat, else USD), divergencePct, the market cross's gap to it in percent, and an agreement word; check says whether that ran. Computed answers, not a price feed: no per-BTC figure and no crypto row is returned (crypto-price answers a coin's checked price in any currency). Optional `currencies` and `type` (fiat, commodity) filters. Cached in-process: the market table 60 seconds, the reference rates 30 minutes.",
    tags: ["crypto", "exchange-rates", "btc", "fiat", "gold", "cross-rate", "fx", "ecb"],
    discovery: {
      input: { currencies: "eur" },
      inputSchema: {
        properties: {
          currencies: { type: "string", description: "Optional comma-separated unit codes to keep (eur, jpy, xau, ...). Default: all." },
          type: { type: "string", description: "Optional filter: fiat or commodity." },
          base: { type: "string", maxLength: 100, description: "Unit `rate` is quoted in (default usd): eur, jpy, xau, ..." },
        },
      },
      output: {
        example: {
          source: "coingecko", fetchedAt: "2026-08-22T13:20:00.000Z", cached: false,
          base: "USD", count: 1, check: "ecb-reference", referenceBase: "USD", referenceDate: "2026-08-21",
          referenceSource: ECB_REFERENCE_SOURCE,
          rates: [
            { code: "eur", name: "Euro", unit: "€", type: "fiat", rate: 0.8518, referenceRate: 0.8521, divergencePct: -0.04, agreement: "agree" },
          ],
        },
      },
    },
    validateInput: readExchangeRatesInput,
    handler: async (i) => {
      const { want, type, base } = readExchangeRatesInput(i);
      const { data, fetchedAt, cached } = await cgGet("/exchange_rates", {}, TTL.price);
      const r = data?.rates;
      if (!r || typeof r !== "object") throw bad("Market data upstream returned an unexpected shape", 502);
      // The table quotes every unit against one common unit; a cross is one
      // quote over another, so the common unit cancels and is never answered.
      const keyOf = (code) => Object.keys(r).find((k) => k.toLowerCase() === code);
      const quoteOf = (code) => { const k = keyOf(code); return k == null ? null : num(r[k]?.value); };
      const typeOf = (code) => r[keyOf(code)]?.type ?? null;
      const answered = (t) => t === "fiat" || t === "commodity";
      const baseQuote = quoteOf(base);
      if (!(baseQuote > 0) || !answered(typeOf(base))) throw bad(`"base" must be a fiat or commodity unit in the table (e.g. usd, eur, jpy, xau); "${base}" is not one (crypto-price answers a coin's checked price in any currency)`);
      const quotes = new Map();
      const rates = Object.entries(r)
        .filter(([code, v]) => answered(v?.type) && (!want || want.has(code.toLowerCase())) && (!type || v?.type === type))
        .map(([code, v]) => {
          const q = num(v?.value);
          const row = { code, name: v?.name ?? null, unit: v?.unit ?? null, type: v?.type ?? null, rate: q == null ? null : sig(q / baseQuote), referenceRate: null, divergencePct: null, agreement: null };
          quotes.set(row, q);
          return row;
        });
      if (want && !rates.length) throw bad('"currencies" names no fiat or commodity unit in the table (e.g. eur, jpy, xau)', 422);
      // The reference check: each fiat row's cross against the reference base
      // (the base itself when it is a fiat unit, else USD), set beside the
      // ECB's rate for the same pair. Nothing to compare (no fiat row but the
      // reference base) reads no reference; a reference that cannot be read
      // leaves the rates as they are.
      const refBaseCode = typeOf(base) === "fiat" ? base : "usd";
      const refBaseQuote = quoteOf(refBaseCode);
      let check = "no-reference", ref = null;
      if (refBaseQuote > 0 && rates.some((row) => row.type === "fiat" && row.code.toLowerCase() !== refBaseCode)) {
        ref = await readEcbTable();
        check = !ref ? "unavailable" : "no-reference";
        const refBase = ref ? ecbPerUsd(ref, refBaseCode) : null;
        if (refBase) {
          for (const row of rates) {
            const refCode = row.type === "fiat" ? ecbPerUsd(ref, row.code.toLowerCase()) : null;
            const q = quotes.get(row);
            if (!refCode || q == null) continue;
            row.referenceRate = sig(refCode / refBase);
            row.divergencePct = +(((q / refBaseQuote - row.referenceRate) / row.referenceRate) * 100).toFixed(4);
            row.agreement = agreementOf(row.divergencePct);
            check = ECB_CHECK;
          }
        }
      }
      return {
        source: SOURCE, fetchedAt, cached, base: base.toUpperCase(), count: rates.length, check,
        ...(check === ECB_CHECK ? { referenceBase: refBaseCode.toUpperCase(), referenceDate: ref.date, referenceSource: ECB_REFERENCE_SOURCE } : {}),
        rates,
        method: RATES_METHOD, withdrawn: RATES_WITHDRAWN,
      };
    },
  },

  // ===========================================================================
  // coin-search: query -> coins / exchanges / categories, scored here.
  // ===========================================================================
  {
    route: "GET /api/coin-search",
    name: "Coin search",
    slug: "coin-search",
    category: "crypto",
    price: "$0.005",
    description:
      "Resolve a name or ticker to coin ids, with the match scored here. Matching coins carry id, symbol, name, market-cap rank and tier, matchType and matchScore, ordered by score then rank; exchanges, categories and NFT collections carry a matchType. `best` names the coin to use with a confidence word (exact, ambiguous, likely), so an agent holding a ticker does not pick a namesake. Computed answers, not a price feed: no price or market figure is returned. `limit` per group 1-50 (default 10). The id resolver for every other coin tool. Cached in-process for 5 minutes.",
    tags: ["crypto", "search", "resolve", "symbol", "coin-id", "exchanges", "categories", "lookup"],
    discovery: {
      input: { query: "usdc", limit: 5 },
      inputSchema: {
        properties: {
          query: { type: "string", maxLength: 64, description: "Name, symbol or fragment, 1-64 chars (e.g. \"usdc\", \"render\", \"pepe\")." },
          limit: { type: "number", description: "Max results per group, 1-50 (default 10)." },
        },
        required: ["query"],
      },
      output: {
        example: {
          source: "coingecko", fetchedAt: "2026-08-22T13:20:00.000Z", cached: false,
          query: "usdc", counts: { coins: 1, exchanges: 0, categories: 1, nfts: 0 },
          best: { id: "usd-coin", confidence: "exact" }, ambiguousSymbols: 1,
          coins: [{ id: "usd-coin", symbol: "USDC", name: "USDC", rank: 6, capTier: "top-10", matchType: "symbol", matchScore: 100 }],
          exchanges: [], categories: [{ id: "usdc-stablecoins", name: "USDC Stablecoins", matchType: "prefix" }], nfts: [],
        },
      },
    },
    validateInput: readCoinSearchInput,
    handler: async (i) => {
      const { query, limit } = readCoinSearchInput(i);
      const { data: d, fetchedAt, cached } = await cgGet("/search", { query }, TTL.list);
      if (!d || typeof d !== "object") throw bad("Market data upstream returned an unexpected shape", 502);
      const arr = (x) => (Array.isArray(x) ? x : []);
      // Every match is scored here against the query; coins are ordered by
      // that score, then by market-cap place.
      const all = sourceField(d, "coins", "list", "The market data source").map((c) => {
        const row = { id: c.id ?? null, symbol: upper(c.symbol), name: c.name ?? null, rank: num(c.market_cap_rank) };
        return { ...row, capTier: capTier(row.rank), ...matchOf(query, row) };
      }).sort((a, b) => b.matchScore - a.matchScore || (a.rank ?? 1e9) - (b.rank ?? 1e9));
      const exactSymbols = all.filter((c) => c.matchType === "symbol").length;
      const top = all[0] || null;
      const best = !top ? null : { id: top.id, confidence: top.matchScore >= 90 ? (top.matchType === "symbol" && exactSymbols > 1 ? "ambiguous" : "exact") : "likely" };
      const coins = all.slice(0, limit);
      const typed = (row) => ({ ...row, matchType: matchOf(query, row).matchType });
      const exchanges = arr(d.exchanges).slice(0, limit).map((e) => ({ ...typed({ id: e.id ?? null, name: e.name ?? null }), marketType: e.market_type ?? null }));
      const categories = arr(d.categories).slice(0, limit).map((c) => typed({ id: c.id ?? null, name: c.name ?? null }));
      const nfts = arr(d.nfts).slice(0, limit).map((n) => typed({ id: n.id ?? null, symbol: n.symbol ?? null, name: n.name ?? null }));
      return { source: SOURCE, fetchedAt, cached, query, counts: { coins: coins.length, exchanges: exchanges.length, categories: categories.length, nfts: nfts.length }, best, ambiguousSymbols: exactSymbols, coins, exchanges, categories, nfts, method: SEARCH_METHOD };
    },
  },

  // coins-list was RETIRED 2026-11-21: it served the upstream's whole id list,
  // page by page, with nothing computed here (src/retired-tools.js points it
  // at coin-search, which resolves a name or ticker to its ids).
];

// --- Real-world assets (tokenized stocks, ETFs, commodities) ------------------
// CoinGecko's /rwas endpoints (announced 2026-08-31). Live-verified on the Demo
// plan 2026-09-02: /rwas/list (649 assets: 461 stocks, 186 ETFs, 2
// commodities; ignores paging and returns the whole list), /rwas/markets
// (vs_currency, ids, asset_type, order, per_page, page - the market block is
// `tokenized_market_data`, i.e. the ONCHAIN wrapper's price and cap, not the
// underlying's), /rwas/{id} (metadata only on the Demo plan - image, web slug,
// last updated; no market block whatever the query says), /rwas/issuers/list
// (33 issuers) and
// /rwas/issuers/{id} (aggregate cap/volume + the tokens with their contract
// per platform). /rwas/{id}/tickers is paid-plan only and is not offered.
// Re-read on the Basic plan 2026-12-05: /rwas/{id} with tokenized_market_data,
// perps_market_data and tokens set answers the market block (always in USD:
// vs_currency is ignored), the perpetuals' summed 24h volume and open interest,
// and every token with its issuer and its own perpetuals' figures, in one read.
// rwa-asset reads that one document and reads /rwas/markets only when the
// block is missing (another plan, the keyless host) or the caller asks for a
// currency other than USD. /derivatives?rwa_ids=<id>&contract_type=perpetual
// lists the perpetual venues of one asset (rwa-perps).
const RWA_TYPES = new Set(["stock", "etf", "commodity"]);
const RWA_ORDERS = new Set(["market_cap_desc", "market_cap_asc", "volume_desc", "volume_asc"]);
function takeRwaType(raw) {
  if (raw == null || raw === "") return null;
  const s = String(raw).trim().toLowerCase();
  if (!RWA_TYPES.has(s)) throw bad('"type" must be one of stock, etf, commodity');
  return s;
}
function shapeRwaMarket(r, currency) {
  const m = r?.tokenized_market_data || {};
  return {
    id: r?.id ?? null, symbol: typeof r?.symbol === "string" ? r.symbol.toUpperCase() : null, name: r?.name ?? null,
    type: r?.asset_type ?? null, image: typeof r?.image === "string" ? r.image : (r?.image?.large ?? null),
    currency,
    price: num(m.current_price), marketCap: num(m.market_cap), volume24h: num(m.total_volume),
    high24h: num(m.high_24h), low24h: num(m.low_24h),
    change24h: num(m.price_change_24h), change24hPct: num(m.price_change_percentage_24h),
    marketCapChange24h: num(m.market_cap_change_24h), marketCapChange24hPct: num(m.market_cap_change_percentage_24h),
    lastUpdated: m.last_updated ?? null,
  };
}
// Tracking against the reference asset. A tokenized commodity is measured
// against the spot price of what it tracks: the troy-ounce cross rate in the
// upstream's exchange-rate table (units of the quote currency per BTC divided
// by ounces per BTC), read only when an answer holds such a row and cached
// with that table (TTL.price). `premiumBps` is the tokenized price's distance
// from that reference in basis points (positive = above it). Stocks and ETFs
// carry `tracking: null`: no price for the listed share is read here.
const RWA_SPOT_UNITS = Object.freeze({ gold: "xau", silver: "xag" });
const RWA_SPOT_NAMES = Object.freeze({ xau: "XAU spot", xag: "XAG spot" });
/** Whether an RWA row has a reference this kit reads. */
export const rwaHasReference = (id) => Object.hasOwn(RWA_SPOT_UNITS, String(id ?? ""));
// The reference is a second read behind the market read, through the same
// minute bucket and upstream: it can be refused (the bucket's last token went
// to the market read, an upstream 429 or 5xx) while the market read stands.
// A premium whose reference is not read is null with `referenceStatus` saying
// why, never a number: a table row that is missing, zero or not a number is
// not a price, so it cannot read as 0.
//   read                   the premium is measured against the spot rate
//   rate_table_unreadable  the exchange-rate table could not be read now
//   rate_not_listed        the table holds no usable rate for the metal or the currency
const positiveNum = (v) => { const n = num(v); return n != null && n > 0 ? n : null; };
/** The reference price per unit in `currency`, read from the exchange-rate
 *  table: { xau, xag } (null where the table lacks a usable rate), or null
 *  when the table cannot be read. Never throws: the market answer stands
 *  without it. */
async function rwaSpotPrices(currency) {
  let data;
  try { ({ data } = await cgGet("/exchange_rates", {}, TTL.price)); } catch { return null; }
  const r = data?.rates;
  const per = positiveNum(r?.[currency]?.value);
  const out = {};
  for (const unit of Object.values(RWA_SPOT_UNITS)) {
    const oz = positiveNum(r?.[unit]?.value);
    out[unit] = per != null && oz != null ? per / oz : null;
  }
  return out;
}
/** The `tracking` block for one shaped RWA row, given rwaSpotPrices' answer
 *  (null when it could not be read): the premium and whether the reference
 *  was read. The reference price itself is not answered. */
export function rwaTracking(row, spot) {
  const unit = rwaHasReference(row?.id) ? RWA_SPOT_UNITS[row.id] : null;
  if (!unit) return null;
  const ref = spot ? positiveNum(spot[unit]) : null;
  const price = num(row?.price);
  return {
    reference: RWA_SPOT_NAMES[unit],
    premiumBps: ref != null && price != null ? +(((price - ref) / ref) * 10_000).toFixed(2) : null,
    referenceStatus: ref != null ? "read" : (spot ? "rate_not_listed" : "rate_table_unreadable"),
  };
}
/** The reference prices for `rows` (shaped), read only when a row needs one. */
const rwaSpotFor = async (rows, currency) => (rows.some((r) => rwaHasReference(r?.id)) ? rwaSpotPrices(currency) : null);
/** What an RWA row answers, computed from its shaped market row `m` (the
 *  source's figures, never answered) and the reference prices (pure;
 *  exported for tests). */
export function rwaComputed(m, spot) {
  const turnoverPct = sharePct(m.volume24h, m.marketCap, 4);
  const width = m.high24h != null && m.low24h != null ? m.high24h - m.low24h : null;
  const issuance = m.marketCapChange24hPct != null && m.change24hPct != null && m.change24hPct > -100 ? round(((1 + m.marketCapChange24hPct / 100) / (1 + m.change24hPct / 100) - 1) * 100, 2) : null;
  const tracking = rwaTracking(m, spot);
  const flags = [];
  if (turnoverPct != null && turnoverPct < 1) flags.push("thin-turnover");
  if (tracking?.premiumBps != null && Math.abs(tracking.premiumBps) >= 100) flags.push("off-reference");
  if (issuance != null && issuance >= 1) flags.push("net-minting");
  if (issuance != null && issuance <= -1) flags.push("net-redeeming");
  return {
    id: m.id, symbol: m.symbol, name: m.name, type: m.type, currency: m.currency,
    turnoverPct, turnoverBand: turnoverBand(turnoverPct), move24h: moveBand(m.change24hPct),
    rangePosition24hPct: width != null && width > 0 && m.price != null ? round(Math.min(100, Math.max(0, ((m.price - m.low24h) / width) * 100)), 1) : null,
    rangeWidth24hPct: width != null && m.low24h > 0 ? round((width / m.low24h) * 100, 2) : null,
    netIssuance24hPct: issuance, tracking, flags, lastUpdated: m.lastUpdated,
  };
}
// rwa-asset's perps and tokens blocks. The perpetuals' summed 24h volume and
// open interest (USD) are compared with the tokenized market's USD block and
// never answered; a token's own perpetual volume is answered only as its share
// of the tokens' summed perpetual volume.
const RWA_ASSET_METHOD = "perps (null when the source lists no perpetual for the asset): perpToTokenizedVolume is the perpetuals' 24h volume over the tokenized tokens' 24h volume; openInterestToMarketCap is their open interest over the tokenized market cap; perpTurnover is their 24h volume over their open interest (all in USD). tokens: every token of the asset (at most 50 listed, with returned, matched, complete and truncated), its issuer, its contract per platform and perpVolumeSharePct, its share of the tokens' summed perpetual volume (null when it has none); issuers counts distinct issuers and withPerpsCount the tokens with perpetual volume.";
const RWA_ASSET_WITHDRAWN = "The perpetuals' volume and open interest, per asset and per token, are withdrawn; the ratios and shares are computed from them here.";
const RWA_TOKENS_MAX = 50;
/** rwa-asset's perps block from the source's perps figures and the USD
 *  market block (pure; exported for tests). */
export function rwaPerpsOf(perps, usdBlock) {
  const vol = num(perps?.volume_24h), oi = num(perps?.open_interest_24h);
  if (vol == null && oi == null) return null;
  return {
    perpToTokenizedVolume: ratioOf(vol, num(usdBlock?.total_volume)),
    openInterestToMarketCap: ratioOf(oi, num(usdBlock?.market_cap)),
    perpTurnover: ratioOf(vol, oi),
  };
}
/** rwa-asset's tokens block (pure; exported for tests). */
export function rwaTokensOf(raw) {
  if (!Array.isArray(raw)) return null;
  const rows = raw.filter((t) => t && typeof t === "object" && typeof t.id === "string");
  const vols = rows.map((t) => { const v = num(t?.perps_market_data?.volume_24h); return v != null && v > 0 ? v : null; });
  const total = sum(vols.map((v) => v ?? 0));
  const list = rows.map((t, k) => ({
    id: t.id, symbol: typeof t.symbol === "string" ? t.symbol.toUpperCase() : null, name: t.name ?? null,
    issuer: t.issuer_details && typeof t.issuer_details === "object" ? { id: t.issuer_details.id ?? null, name: t.issuer_details.name ?? null } : null,
    platforms: Object.fromEntries(Object.entries(t.platforms && typeof t.platforms === "object" ? t.platforms : {}).filter(([p, a]) => p && typeof a === "string" && a)),
    perpVolumeSharePct: sharePct(vols[k], total),
  }));
  // The tokens with the most perpetual volume first, then the source's order.
  const order = list.map((x, k) => k).sort((a, b) => (vols[b] ?? -1) - (vols[a] ?? -1) || a - b);
  const kept = order.slice(0, RWA_TOKENS_MAX).map((k) => list[k]);
  return {
    count: list.length,
    issuers: new Set(list.map((x) => x.issuer?.id).filter((x) => typeof x === "string" && x)).size,
    withPerpsCount: vols.filter((v) => v != null).length,
    ...partialFields(list.length, kept.length),
    list: kept,
  };
}

// rwa-perps: the perpetual futures that track one tokenized asset, venue by
// venue, from the derivatives list filtered to that asset (one page of up to
// RWA_PERPS_PAGE rows; a full page says more may exist). Every figure is
// computed here: no price, index, open interest, volume, basis or funding rate
// of the source is answered.
const RWA_PERPS_PAGE = 250;
const RWA_PERPS_METHOD = `Computed over the live perpetual contracts the source lists for the asset (one page of up to ${RWA_PERPS_PAGE}). Per venue: oiRank is its place by open interest (null without open interest); oiSharePct and volumeSharePct are its shares of the venues' summed open interest and 24h volume; turnover is its 24h volume over its open interest; basisBps is its last price less its index price, over the index, in basis points; fundingSign says whether its current funding rate is positive, negative or zero; tracks says whether the contract follows the underlying asset or one of its tokens (token names that token); move24h is its 24h price move as a band. ${METHOD_MOVE} summary: venues read, the Herfindahl index of open-interest shares (${METHOD_HHI.replace(/^hhi: /, "")}), the largest venue's share, the open-interest-weighted basis and the widest less the narrowest basis among venues with open interest, the share of open interest at positive funding, the share following the underlying rather than a token, perpTurnover (summed volume over summed open interest) and the share of venues up on the day. byToken: the open-interest share of the contracts that follow each token. pageFull is true when the page read was full, so more venues may exist.`;
const RWA_PERPS_WITHDRAWN = "price, index, open_interest, volume_24h, basis, spread, funding_rate and price_percentage_change_24h are withdrawn (the source's own figures); shares, ratios, bands and the computed basis are answered.";
/** One live perpetual row of the asset, or null (pure). */
function rwaPerpRow(t, id) {
  if (!t || typeof t !== "object" || t.contract_type !== "perpetual" || t.expired_at != null) return null;
  if (String(t.rwa_id ?? "").toLowerCase() !== id || typeof t.market !== "string" || !t.market) return null;
  const price = num(t.price), index = num(t.index), oi = num(t.open_interest), vol = num(t.volume_24h), f = num(t.funding_rate);
  return {
    market: t.market, exchangeId: typeof t.exchange_id === "string" ? t.exchange_id : null, symbol: typeof t.symbol === "string" ? t.symbol : null,
    token: typeof t.coin_id === "string" && t.coin_id ? t.coin_id : null,
    oi: oi != null && oi > 0 ? oi : null, vol: vol != null && vol > 0 ? vol : null,
    basisBps: price != null && index != null && index > 0 ? round(((price - index) / index) * 10_000, 2) : null,
    funding: f, move: num(t.price_percentage_change_24h),
  };
}
/** The rwa-perps answer computed from the source's rows (pure; exported for tests). */
export function rwaPerpsBoard(rows, id, limit) {
  const kept = (Array.isArray(rows) ? rows : []).map((t) => rwaPerpRow(t, id)).filter(Boolean);
  kept.sort((a, b) => (b.oi ?? -1) - (a.oi ?? -1) || (b.vol ?? -1) - (a.vol ?? -1));
  const ois = kept.map((r) => r.oi), oiTotal = sum(ois.map((v) => v ?? 0)), volTotal = sum(kept.map((r) => r.vol ?? 0)), places = placesOf(ois);
  const withOi = kept.filter((r) => r.oi != null);
  const basisOi = withOi.filter((r) => r.basisBps != null);
  const basisOiTotal = sum(basisOi.map((r) => r.oi));
  const basisVals = basisOi.map((r) => r.basisBps);
  const oiShareWhere = (pred) => (oiTotal > 0 ? sharePct(sum(withOi.filter(pred).map((r) => r.oi)), oiTotal) : null);
  const tokenOi = new Map();
  for (const r of withOi) if (r.token) tokenOi.set(r.token, (tokenOi.get(r.token) || 0) + r.oi);
  const venues = kept.slice(0, limit).map((r, k) => ({
    oiRank: places[k], market: r.market, exchangeId: r.exchangeId, symbol: r.symbol,
    tracks: r.token ? "token" : "underlying", token: r.token,
    oiSharePct: sharePct(r.oi, oiTotal), volumeSharePct: sharePct(r.vol, volTotal), turnover: ratioOf(r.vol, r.oi),
    basisBps: r.basisBps, fundingSign: r.funding == null ? null : (r.funding > 0 ? "positive" : (r.funding < 0 ? "negative" : "zero")),
    move24h: moveBand(r.move),
  }));
  return {
    summary: {
      venues: kept.length, hhi: hhiOf(ois), topVenueOiSharePct: withOi.length ? sharePct(withOi[0].oi, oiTotal) : null,
      oiWeightedBasisBps: basisOiTotal > 0 ? round(sum(basisOi.map((r) => r.basisBps * r.oi)) / basisOiTotal, 2) : null,
      basisRangeBps: basisVals.length ? round(maxOf(basisVals) - minOf(basisVals), 2) : null,
      positiveFundingOiSharePct: oiShareWhere((r) => r.funding != null && r.funding > 0),
      underlyingOiSharePct: oiShareWhere((r) => !r.token),
      perpTurnover: ratioOf(volTotal, oiTotal),
      advancingSharePct: upShare(kept.map((r) => r.move)),
    },
    byToken: [...tokenOi].sort((a, b) => b[1] - a[1]).map(([token, v]) => ({ token, oiSharePct: sharePct(v, oiTotal) })),
    ...partialFields(kept.length, venues.length),
    venues,
  };
}
/** The input checks of rwa-issuer, run before payment and before any source is read. */
function readRwaIssuerInput(i) {
  const id = takeId(i.id, "id", { required: false });
  if (id) return { id };
  if (typeof i.name !== "string" || !i.name.trim()) throw bad('"id" is required (an issuer id such as "coinbase-ecosystem"), or pass "name"');
  const want = i.name.trim().toLowerCase();
  if (want.length > 100) throw bad(`"name" is ${want.length} characters; at most 100`);
  return { id, want };
}
/** The input checks of rwa-perps, run before payment and before any source is read. */
function readRwaPerpsInput(i) {
  const id = takeId(i.id, "id");
  const limit = takeInt(i.limit, "limit", { min: 1, max: 100, dflt: 25 });
  return { id, limit };
}
/** The input checks of rwa-asset, run before payment and before any source is read. */
function readRwaAssetInput(i) {
  const id = takeId(i.id, "id");
  const currency = takeCurrency(i.currency);
  return { id, currency };
}
/** The input checks of rwa-markets, run before payment and before any source is read. */
function readRwaMarketsInput(i) {
  const currency = takeCurrency(i.currency);
  const type = takeRwaType(i.type);
  let ids = i.ids == null || i.ids === "" ? null : takeIdList(i.ids, "ids", 50);
  const q = i.q == null || i.q === "" ? null : String(i.q).trim().toLowerCase();
  if (q && q.length > 60) throw bad(`"q" is ${q.length} characters; at most 60`);
  const order = i.order == null || i.order === "" ? "market_cap_desc" : String(i.order).trim().toLowerCase();
  if (!RWA_ORDERS.has(order)) throw bad('"order" must be one of market_cap_desc, market_cap_asc, volume_desc, volume_asc');
  const perPage = takeInt(i.perPage ?? i.per_page, "perPage", { min: 1, max: 100, dflt: 25 });
  const page = takeInt(i.page, "page", { min: 1, max: 100, dflt: 1 });
  return { currency, type, ids, q, order, perPage, page };
}

// rwa-list and rwa-issuers were RETIRED 2026-12-01: each served one of the
// source's id lists with nothing computed here (src/retired-tools.js points
// them at rwa-markets, whose `q` finds an asset by name or symbol, and
// rwa-issuer, whose `name` finds an issuer).
const RWA_TOOLS = [
  {
    route: "GET /api/rwa-markets",
    name: "Tokenized asset market board",
    slug: "rwa-markets", aliases: ["tokenized-assets-list", "tokenized-assets", "tokenized-stocks"],
    category: "crypto",
    price: "$0.006",
    description:
      "A board of tokenized real-world assets (stocks, ETFs and commodities such as gold), computed here from the onchain wrappers' markets a page at a time. Per asset: rank and share of the page's market cap and 24h volume, turnover with its band, the 24h move as a band, where the price sits in its 24h range, net issuance (tokens minted or redeemed) and flags. A summary gives the concentration of market cap and the share of assets up on the day. A tokenized commodity also carries tracking against the troy-ounce spot rate: premiumBps and referenceStatus (read, rate_table_unreadable, rate_not_listed); a stock or ETF has tracking: null. Computed answers, not a price feed: no price, market cap or volume is returned. Filter by type, pass ids, or pass `q` to find assets by name or symbol. Cached in-process for 60 seconds.",
    tags: ["crypto", "rwa", "tokenized", "stocks", "etf", "commodities", "market-board", "issuance"],
    discovery: {
      input: { type: "stock", order: "market_cap_desc", perPage: 10 },
      inputSchema: {
        properties: {
          currency: { type: "string", maxLength: 8, description: "vs currency (default usd)." },
          type: { type: "string", description: "stock | etf | commodity (default: all)." },
          ids: { type: "string", description: "Comma-separated asset ids to fetch instead of a ranked page (max 50), e.g. gold,nvidia." },
          q: { type: "string", maxLength: 60, description: "Find assets by name or symbol (nvidia, gold, spy); up to 50 matches." },
          order: { type: "string", description: "market_cap_desc (default) | market_cap_asc | volume_desc | volume_asc." },
          perPage: { type: "integer", description: "Rows per page (1-100, default 25)." },
          page: { type: "integer", description: "Page number (default 1)." },
        },
      },
      output: {
        example: {
          source: "coingecko", fetchedAt: "2026-09-02T18:50:00.000Z", cached: false,
          currency: "usd", type: "stock", order: "market_cap_desc", page: 1, perPage: 10, count: 1,
          summary: { rowsRead: 10, hhi: 2140, topCapSharePct: 31.6, advancingSharePct: 60 },
          markets: [{ capRank: 1, capSharePct: 31.6, volumeSharePct: 22.4, id: "circle-internet-group", symbol: "CRCL", name: "Circle Internet Group", type: "stock", currency: "usd", turnoverPct: 11.76, turnoverBand: "active", move24h: "flat", rangePosition24hPct: 74.9, rangeWidth24hPct: 4.52, netIssuance24hPct: 0.94, tracking: null, flags: [], lastUpdated: "2026-09-02T18:49:30Z" }],
        },
      },
    },
    validateInput: readRwaMarketsInput,
    handler: async (i) => {
      let { currency, type, ids, q, order, perPage, page } = readRwaMarketsInput(i);
      // `q` resolves names and symbols to ids against the asset list (a
      // second read, kept 10 minutes); the list itself is not answered.
      if (q && !ids) {
        const { data: list } = await cgGet("/rwas/list", {}, TTL.coinList);
        ids = (Array.isArray(list) ? list : [])
          .filter((a) => typeof a?.id === "string" && (!type || a.asset_type === type) && (String(a.name || "").toLowerCase().includes(q) || String(a.symbol || "").toLowerCase().includes(q)))
          .slice(0, 50).map((a) => a.id.toLowerCase());
        if (!ids.length) throw bad(`No tokenized asset matches "${q}"${type ? ` of type ${type}` : ""} - try another name or symbol`, 422);
      }
      const { data, fetchedAt, cached } = await cgGet("/rwas/markets", {
        vs_currency: currency, asset_type: type || undefined, ids: ids ? ids.join(",") : undefined, order, per_page: perPage, page,
      }, TTL.price);
      const shaped = sourceList(data, "The market data source").map((r) => shapeRwaMarket(r, currency));
      const spot = await rwaSpotFor(shaped, currency);
      const caps = shaped.map((m) => (m.marketCap > 0 ? m.marketCap : null)), vols = shaped.map((m) => (m.volume24h > 0 ? m.volume24h : null));
      const capTotal = sum(caps.map((v) => v ?? 0)), volTotal = sum(vols.map((v) => v ?? 0)), places = placesOf(caps);
      const markets = shaped.map((m, k) => ({ capRank: places[k], capSharePct: sharePct(caps[k], capTotal), volumeSharePct: sharePct(vols[k], volTotal), ...rwaComputed(m, spot) }));
      return {
        source: SOURCE, fetchedAt, cached, currency, type, ids, q, order, page, perPage, count: markets.length,
        summary: { rowsRead: markets.length, hhi: hhiOf(caps), topCapSharePct: sharePct(Math.max(0, maxOf(caps.map((v) => v ?? 0))), capTotal), advancingSharePct: upShare(shaped.map((m) => m.change24hPct)) },
        markets,
        method: RWA_METHOD, withdrawn: RWA_WITHDRAWN,
      };
    },
  },
  {
    route: "GET /api/rwa-asset",
    name: "Tokenized asset",
    slug: "rwa-asset",
    category: "crypto",
    price: "$0.006",
    description:
      "One tokenized real-world asset by id (gold, nvidia, tesla ...), computed from its onchain market: turnover, the 24h move as a band, net issuance and, for gold and silver, tracking against the troy-ounce spot rate. perps compares its perpetual futures with that market; tokens lists each token's issuer, contracts and perpetual volume share. Computed answers, not a price feed: no price, volume or open interest is returned. Cached 60s.",
    tags: ["crypto", "rwa", "tokenized", "stock", "commodity", "premium", "profile"],
    discovery: {
      input: { id: "gold", currency: "usd" },
      inputSchema: {
        properties: {
          id: { type: "string", maxLength: 100, description: "Asset id (gold, nvidia, tesla, ...); rwa-markets with q finds one." },
          currency: { type: "string", maxLength: 8, description: "vs currency the market block is measured in (default usd)." },
        },
        required: ["id"],
      },
      output: {
        example: {
          source: "coingecko", fetchedAt: "2026-09-02T18:50:00.000Z", cached: false,
          id: "gold", symbol: "XAU", name: "Gold", type: "commodity",
          market: { turnoverPct: 10.7, move24h: "flat", netIssuance24hPct: -0.1, tracking: { reference: "XAU spot", premiumBps: 35.3, referenceStatus: "read" } },
        },
      },
    },
    validateInput: readRwaAssetInput,
    handler: async (i) => {
      const { id, currency } = readRwaAssetInput(i);
      // One read carries the identity, the market block (USD), the perpetuals
      // and the tokens; the markets read runs only when that block is missing
      // or another currency is asked for.
      const meta = await cgGet(`/rwas/${encodeURIComponent(id)}`, { tokenized_market_data: "true", perps_market_data: "true", tokens: "true" }, TTL.price);
      const d = meta.data || {};
      sourceField(d, "id", "text", "The market data source");
      const usdBlock = d.tokenized_market_data && typeof d.tokenized_market_data === "object" && !Array.isArray(d.tokenized_market_data) ? d.tokenized_market_data : null;
      let mk = null, row = null;
      if (usdBlock && currency === "usd" && (d.id ?? id) === id) row = d;
      else {
        mk = await cgGet("/rwas/markets", { vs_currency: currency, ids: id, per_page: 1, page: 1 }, TTL.price);
        // Only the row for this id: a markets answer without it means no market
        // data for this asset, never another asset's row.
        row = Array.isArray(mk.data) ? mk.data.find((r) => r?.id === id) || null : null;
      }
      const shaped = row ? shapeRwaMarket(row, currency) : null;
      // The market block sits under the asset's identity and carries the
      // columns that say how it trades and tracks; the board (rwa-markets)
      // carries the bands, the 24h range and the flags.
      const marketOf = ({ turnoverPct, move24h, netIssuance24hPct, tracking }) => ({ turnoverPct, move24h, netIssuance24hPct, tracking });
      const market = shaped ? marketOf(rwaComputed(shaped, await rwaSpotFor([shaped], currency))) : null;
      return {
        source: SOURCE, fetchedAt: (mk || meta).fetchedAt, cached: meta.cached && (mk ? mk.cached : true),
        id: d.id ?? id, symbol: typeof d.symbol === "string" ? d.symbol.toUpperCase() : null, name: d.name ?? null, type: d.asset_type ?? null,
        market,
        perps: rwaPerpsOf(d.perps_market_data, usdBlock),
        tokens: rwaTokensOf(d.tokens),
        method: `${RWA_METHOD} ${RWA_ASSET_METHOD}`, withdrawn: `${RWA_WITHDRAWN} ${RWA_ASSET_WITHDRAWN}`,
      };
    },
  },
  {
    route: "GET /api/rwa-perps",
    name: "Tokenized asset perpetuals",
    slug: "rwa-perps",
    category: "crypto",
    price: "$0.006",
    description:
      "The perpetual futures that track one tokenized real-world asset (gold, nvidia, tesla ...), venue by venue: share of open interest and volume, turnover, basis against the index in basis points, funding sign, whether it follows the underlying or a token, and the 24h move band, with a summary of concentration, weighted basis and funding. Computed answers, not a price feed: no price, open interest or funding rate is returned. Cached 60s.",
    tags: ["crypto", "rwa", "tokenized", "perpetuals", "derivatives", "open-interest", "basis", "gold", "stocks"],
    discovery: {
      input: { id: "gold", limit: 10 },
      inputSchema: {
        properties: {
          id: { type: "string", maxLength: 100, description: "Asset id (gold, nvidia, tesla, ...); rwa-markets with q finds one." },
          limit: { type: "integer", description: "Venues listed (1-100, default 25); the summary covers every venue read." },
        },
        required: ["id"],
      },
      output: {
        example: {
          source: "coingecko", fetchedAt: "2026-12-05T21:50:00.000Z", cached: false, id: "gold", limit: 10, pageFull: false,
          summary: { venues: 158, hhi: 576, topVenueOiSharePct: 16.41, oiWeightedBasisBps: -7.87, positiveFundingOiSharePct: 37.89, underlyingOiSharePct: 62.81 },
          byToken: [{ token: "tether-gold", oiSharePct: 25.11 }],
          returned: 1, matched: 158, complete: false, truncated: true,
          venues: [{ oiRank: 1, market: "Binance (Futures)", exchangeId: "binance_futures", symbol: "XAUUSDT", tracks: "underlying", token: null, oiSharePct: 16.41, volumeSharePct: 18.49, turnover: 1.6619, basisBps: -7.9, fundingSign: "zero", move24h: "flat" }],
        },
      },
    },
    validateInput: readRwaPerpsInput,
    handler: async (i) => {
      const { id, limit } = readRwaPerpsInput(i);
      const { data, fetchedAt, cached } = await cgGet("/derivatives", { rwa_ids: id, contract_type: "perpetual", order: "open_interest_desc", per_page: RWA_PERPS_PAGE, page: 1 }, TTL.price);
      const rows = sourceList(data, "The market data source");
      const board = rwaPerpsBoard(rows, id, limit);
      if (!board.summary.venues) throw bad(`No live perpetual contract tracks the tokenized asset "${id}" - rwa-markets with q finds an asset id`, 422);
      return {
        source: SOURCE, fetchedAt, cached, id, limit, pageFull: rows.length >= RWA_PERPS_PAGE,
        ...board,
        method: RWA_PERPS_METHOD, withdrawn: RWA_PERPS_WITHDRAWN,
      };
    },
  },
  {
    route: "GET /api/rwa-issuer",
    name: "Tokenized asset issuer",
    slug: "rwa-issuer",
    category: "crypto",
    price: "$0.006",
    description:
      "One issuer of tokenized real-world assets by id, or by `name`. It answers the turnover of its tokenized market with its band, the 24h change in its tokenized market cap, the mix of platforms its tokens are issued on, and every token it issues with symbol, name and contract address per platform (e.g. Coinbase's Base-chain tokenized Apple, Nvidia, Meta, Alphabet). Computed answers, not a price feed: no market cap or volume is returned. Cached in-process for 5 minutes.",
    tags: ["crypto", "rwa", "tokenized", "issuer", "contracts", "platform-mix"],
    discovery: {
      input: { id: "coinbase-ecosystem" },
      inputSchema: {
        properties: {
          id: { type: "string", maxLength: 100, description: "Issuer id (coinbase-ecosystem, ...)." },
          name: { type: "string", maxLength: 100, description: "Issuer name, when id is absent." },
        },
      },
      output: {
        example: {
          source: "coingecko", fetchedAt: "2026-09-02T18:50:00.000Z", cached: false,
          id: "coinbase-ecosystem", name: "Coinbase", updatedAt: "2026-09-02T17:00:00Z", count: 4,
          turnoverPct: 200.35, turnoverBand: "heavy", capChange24hPct: 1.02, capMove24h: "up",
          platformMix: [{ platform: "base", tokens: 4, sharePct: 100 }], multiPlatformSharePct: 0,
          tokens: [{ id: "nvidia-coinbase-tokenized-stock", symbol: "NVDAC", name: "NVIDIA (Coinbase Tokenized Stock)", platforms: { base: "0xb20000000000000000000078ee7ce2fe4908108c" } }],
        },
      },
    },
    validateInput: readRwaIssuerInput,
    handler: async (i) => {
      const { want, ...sent } = readRwaIssuerInput(i);
      let { id } = sent;
      if (!id) {
        // The issuer list resolves a name to its id; the list is not answered.
        const { data: list } = await cgGet("/rwas/issuers/list", {}, TTL.list);
        const rows = (Array.isArray(list) ? list : []).filter((x) => typeof x?.id === "string");
        const exact = rows.filter((x) => String(x.name || "").toLowerCase() === want || x.id.toLowerCase() === want);
        const hits = exact.length ? exact : rows.filter((x) => String(x.name || "").toLowerCase().includes(want) || x.id.toLowerCase().includes(want));
        if (hits.length !== 1) throw bad(hits.length ? `"name" matches ${hits.length} issuers - pass one id: ${hits.slice(0, 5).map((x) => x.id).join(", ")}` : `No issuer of tokenized assets matches "${want}"`, 422);
        id = takeId(hits[0].id, "id");
      }
      const { data: d, fetchedAt, cached } = await cgGet(`/rwas/issuers/${encodeURIComponent(id)}`, {}, TTL.list);
      sourceField(d, "id", "text", "The market data source");
      const tokens = (Array.isArray(d.tokens) ? d.tokens : []).map((t) => ({
        id: t?.id ?? null, symbol: typeof t?.symbol === "string" ? t.symbol.toUpperCase() : null, name: t?.name ?? null,
        platforms: Object.fromEntries(Object.entries(t?.platforms || {}).filter(([k, v]) => k && typeof v === "string" && v)),
      }));
      // The issuer's cap, its 24h change and volume are read to compute the
      // figures below and are not answered.
      const cap = num(d?.market_cap), delta = num(d?.market_cap_change_24h);
      const turnoverPct = sharePct(num(d?.volume_24h), cap, 4);
      const capChange24hPct = cap != null && delta != null && cap - delta > 0 ? round((delta / (cap - delta)) * 100, 2) : null;
      const mix = new Map();
      for (const t of tokens) for (const plat of Object.keys(t.platforms)) mix.set(plat, (mix.get(plat) || 0) + 1);
      return {
        source: SOURCE, fetchedAt, cached, id: d?.id ?? id, name: d?.name ?? null, updatedAt: d?.updated_at ?? null,
        count: tokens.length,
        turnoverPct, turnoverBand: turnoverBand(turnoverPct), capChange24hPct, capMove24h: moveBand(capChange24hPct),
        platformMix: [...mix].sort((a, b) => b[1] - a[1]).map(([platform, n]) => ({ platform, tokens: n, sharePct: sharePct(n, tokens.length, 1) })),
        multiPlatformSharePct: tokens.length ? round((tokens.filter((t) => Object.keys(t.platforms).length > 1).length / tokens.length) * 100, 1) : null,
        tokens,
        method: ISSUER_METHOD, withdrawn: ISSUER_WITHDRAWN,
      };
    },
  },
];
pushAll(CRYPTO_MARKETS_TOOLS, RWA_TOOLS);
// Every tool here reads CoinGecko, whose terms require the attribution (see
// COINGECKO_ATTRIBUTION in coingecko-rate.js), in the description and as the
// `credit` field of every answer.
for (const t of CRYPTO_MARKETS_TOOLS) creditAnswers(attribute(t, "coingecko"), COINGECKO_CREDIT);
// Resale terms (src/resale-terms.js): coin-price-by-contract still answers a
// token's price as the source gave it (beside the checks computed here), so
// it is not resold through a third party.
markResaleBarred(CRYPTO_MARKETS_TOOLS, ["coin-price-by-contract"], MARKET_DATA_RESALE_REASON);
// The history tools answer statistics computed here from a series and never
// the series (src/tools/lookback-stats.js), on every surface alike.
export const COMPUTED_HISTORY_SLUGS = Object.freeze(["coin-history", "coin-ohlc", "coin-market-chart-range"]);
// The boards, the profile and the resolver answer shares, ranks, percentiles,
// ratios, bands, deviations and flags computed here, and none of the source's
// own figures (scripts/test-crypto-markets-kit.js drives every handler with
// marked values).
export const COMPUTED_MARKET_SLUGS = Object.freeze(["coin-profile", "coin-categories", "global-defi", "exchanges", "exchange-tickers", "exchange-rates", "coin-search", "rwa-markets", "rwa-asset", "rwa-perps", "rwa-issuer"]);
markResaleComputed(CRYPTO_MARKETS_TOOLS, [...COMPUTED_HISTORY_SLUGS, ...COMPUTED_MARKET_SLUGS]);
markResaleCleared(CRYPTO_MARKETS_TOOLS, [...COMPUTED_HISTORY_SLUGS, ...COMPUTED_MARKET_SLUGS], MARKET_DATA_CLEARANCE);

/** The profile leg of a bundle product (src/tools/bundle-kit.js
 *  token-diligence): one coin's profile with the source's market figures, for
 *  code in this process, at coin-profile's price and under the same pacing
 *  and budget as the public route. It is not a catalog entry and no route
 *  serves it; the bundle answers ratios and flags computed from the figures
 *  and never the figures. */
export const COIN_PROFILE_LEG = {
  slug: "coin-profile",
  get price() { return CRYPTO_MARKETS_TOOLS.find((t) => t.slug === "coin-profile").price; },
  validateInput: readProfileInput,
  handler: async (i) => {
    const { currency, d } = await readProfile(i);
    const homepage = Array.isArray(d.links?.homepage) ? d.links.homepage.find((u) => typeof u === "string" && u) || null : null;
    return {
      id: d.id, symbol: upper(d.symbol), name: d.name ?? null,
      categories: Array.isArray(d.categories) ? d.categories.filter((c) => typeof c === "string").slice(0, 25) : [],
      platforms: profilePlatforms(d), links: { homepage }, genesisDate: d.genesis_date ?? null,
      market: profileFigures(d, currency),
    };
  },
};

/** The candle leg of a bundle product (src/tools/bundle-kit.js token-diligence):
 *  one coin's candles for code in this process, at coin-ohlc's price and under
 *  the same pacing and budget as the public route. It is not a catalog entry
 *  and no route serves it; the bundle answers figures computed from the
 *  candles and never the candles. */
export const COIN_CANDLES_LEG = {
  slug: "coin-ohlc",
  get price() { return CRYPTO_MARKETS_TOOLS.find((t) => t.slug === "coin-ohlc").price; },
  validateInput: readCandlesInput,
  handler: async (i) => {
    const { days, data } = await readCandles(i);
    const bars = data.filter((r) => Array.isArray(r) && r.length >= 5).map(([t, o, h, l, c]) => ({ time: iso(t), open: num(o), high: num(h), low: num(l), close: num(c) }));
    const closes = bars.map((b) => b.close).filter((v) => v != null);
    const first = bars.length ? bars[0].open ?? closes[0] ?? null : null, last = closes.length ? closes[closes.length - 1] : null;
    return { days, granularity: granularityOf(data.map((r) => r?.[0])), summary: { changePct: first && last != null ? +(((last - first) / first) * 100).toFixed(4) : null }, bars };
  },
};

export const __test = { takeId, takeCurrency, takeInt, takeBool, takeIdList, takeContracts, takeTime, takeLookback, cgGet, TTL, MAX_ENTRIES, MAX_HISTORY_DAYS, takeRwaType, shapeRwaMarket, profileFigures, historyMissSize: () => historyMisses.size, clearHistoryMisses: () => historyMisses.clear() };

// The step a buyer reads in a deadline 503, from the upstream path.
function stepOf(path) { return String(path || "").replace(/^\/api\/v3\//, "").split("?")[0].split("/").filter((seg) => /^[a-z_]+$/.test(seg)).join(" ").replace(/_/g, " ") || "market data"; }

// Every handler runs under one budget (src/upstream-deadline.js), and a call
// that ends in an error counts its reads on the unsettled share of the day.
underBudgetAll(cgScopeAll([...CRYPTO_MARKETS_TOOLS, COIN_CANDLES_LEG, COIN_PROFILE_LEG]), PAYMENT_WINDOW_BUDGET_MS);
