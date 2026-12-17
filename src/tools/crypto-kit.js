// Crypto-kit: computed answers over crypto market data. A checked price per
// coin (the one figure of the source's own any tool here answers), a ranked
// board of the largest coins, look-back statistics computed from a coin's
// history (the series itself is never returned), an attention board of the
// trending coins, and the whole market's structure (dominance, breadth,
// turnover). The source's terms allow products that incorporate its data,
// not its figures passed along, so every other figure a handler reads is
// answered as a share, a rank, a percentile, a ratio, a band or a flag
// (src/tools/market-computed.js; src/resale-terms.js names what is never
// answered).
//
// Upstream: CoinGecko's API (host and key header from coingecko-endpoint.js). Keyless,
// generous rate limits (~30 req/min from a single IP, no per-account cap),
// stable JSON shapes since 2018.
//
// CoinGecko quirk worth knowing: their canonical identifier is the slug-style
// `id` ("bitcoin", "ethereum"), not the ticker symbol ("BTC", "ETH"). Agents
// almost always reach for the symbol first, so this kit accepts either —
// resolving symbol → id via an embedded top-coins map. Unknown symbols fall
// through and let CoinGecko's 404 surface the error.
//
// safeFetch hardcodes the Agent402 UA, which CoinGecko's CDN accepts, but we
// use the same assertPublicUrl + native fetch pattern as finance-kit for
// consistency and to keep the per-host UA option open.
import { assertPublicUrl } from "./fetch-guard.js";
import { sourceField } from "./source-field.js";
import { upstreamFetch, bodyUnderDeadline, underBudgetAll, PAYMENT_WINDOW_BUDGET_MS, budgetSpent, currentBudget } from "../upstream-deadline.js";
const CRYPTO_READ_MS = 10_000;
const CRYPTO_RETRY_READ_MS = 12_000;
import { cgTake, cgRefusal, isCoinGeckoHost, cgScopeAll, cgNoteUnknownId, cgUnknownIdOfPath } from "./coingecko-rate.js";
import { cgBase, cgKeyHeaders, CG_API_HOSTS } from "./coingecko-endpoint.js";
import { attribute, creditAnswers, addCredit, COINGECKO_CREDIT, HYPERLIQUID_ATTRIBUTION } from "../data-attribution.js";
import { markResaleBarred, markResaleComputed, MARKET_DATA_RESALE_REASON, markResaleCleared, MARKET_DATA_CLEARANCE } from "../resale-terms.js";
import { round, sharePct, medianOf, percentileOf, sum, moveBand, MOVE_SCALE, turnoverBand, sizeBand, capTier, athBand, agreementOf, METHOD_MOVE, METHOD_TURNOVER, METHOD_SIZE, METHOD_TIER, METHOD_ATH, METHOD_HHI, METHOD_AGREEMENT } from "./market-computed.js";
import { createCgCache } from "./coingecko-cache.js";
import { knownIdsGate, knownIdGate, lookbackAnswer, WITHDRAWN_NOTES } from "./crypto-markets-kit.js";
import { METHOD_SUMMARY, METHOD_DAILY, METHOD_ACTIVITY, METHOD_CLOSE, lookbackOptional } from "./lookback-stats.js";
import { hlSharedInfo } from "./hyperliquid-shared.js";
import { partialFields } from "../partial-answer.js";
import { upstreamErrorText } from "./redact.js";
import { notChargedHere } from "../not-charged.js";
import { markSourceOutage, markIfSourceOutage } from "../source-outage.js";

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function cryptoUserAgent() {
  return (
    (process.env.CRYPTO_USER_AGENT || "").trim() ||
    "Mozilla/5.0 (compatible; Agent402/1.0; +https://agent402.tools)"
  );
}

// Symbol → CoinGecko id map for the top market-cap coins. This list deliberately
// covers high-volume tickers an agent is most likely to be asked about; anything
// outside this set must be passed as the canonical id (e.g. "render-token").
// CoinGecko's /coins/list has ~15k entries — embedding all of them bloats this
// file; if a use case demands it, a future `crypto-search` tool can wrap
// /search?query= instead.
const SYMBOL_TO_ID = {
  BTC: "bitcoin", ETH: "ethereum", USDT: "tether", BNB: "binancecoin",
  SOL: "solana", USDC: "usd-coin", XRP: "ripple", DOGE: "dogecoin",
  ADA: "cardano", TRX: "tron", AVAX: "avalanche-2", SHIB: "shiba-inu",
  TON: "the-open-network", DOT: "polkadot", LINK: "chainlink", MATIC: "matic-network",
  BCH: "bitcoin-cash", LTC: "litecoin", ICP: "internet-computer", LEO: "leo-token",
  DAI: "dai", UNI: "uniswap", ETC: "ethereum-classic", KAS: "kaspa",
  ATOM: "cosmos", XLM: "stellar", XMR: "monero", APT: "aptos",
  FIL: "filecoin", OKB: "okb", HBAR: "hedera-hashgraph", NEAR: "near",
  CRO: "crypto-com-chain", VET: "vechain", ARB: "arbitrum", MNT: "mantle",
  GRT: "the-graph", AAVE: "aave", OP: "optimism", ALGO: "algorand",
  RNDR: "render-token", IMX: "immutable-x", QNT: "quant-network", MKR: "maker",
  STX: "blockstack", INJ: "injective-protocol", FTM: "fantom", FLOW: "flow",
  SUI: "sui", PEPE: "pepe",
};

// Accept either an id ("bitcoin") or a symbol ("BTC"). Symbols go uppercase and
// look up in SYMBOL_TO_ID; unrecognised symbols fall through as-is and let
// CoinGecko 404 (which we map to 422). IDs go lowercase — that's CoinGecko's
// convention. Restrict to a defensive whitelist; CoinGecko ids are slug-style
// (alphanumeric + hyphen).

const ID_TO_SYMBOL = Object.freeze(Object.fromEntries(Object.entries(SYMBOL_TO_ID).map(([sym, id]) => [id, sym])));

export function resolveCoinId(raw) {
  if (typeof raw !== "string") throw bad('"coin" is required (e.g. "BTC", "bitcoin")');
  const s = raw.trim();
  if (!s) throw bad('"coin" is required');
  if (s.length > 64) throw bad('"coin" too long');
  if (!/^[A-Za-z0-9-]+$/.test(s)) throw bad('"coin" must be alphanumeric + hyphens (e.g. "bitcoin" or "BTC")');
  const upper = s.toUpperCase();
  if (SYMBOL_TO_ID[upper]) return SYMBOL_TO_ID[upper];
  return s.toLowerCase();
}

// CoinGecko's /simple/price accepts a comma-separated list. Resolve each entry
// independently so an agent can mix symbols and ids in one call.
function resolveCoinList(raw, max = 25) {
  if (typeof raw !== "string") throw bad('"coins" is required (comma-separated, e.g. "BTC,ETH,SOL")');
  const items = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (items.length === 0) throw bad('"coins" is empty');
  if (items.length > max) throw bad(`"coins" must contain at most ${max} entries (got ${items.length})`);
  return items.map(resolveCoinId);
}

// vs_currency for CoinGecko — fiat or crypto. Most agents will use "usd"; we
// accept anything CoinGecko supports (their /simple/supported_vs_currencies
// list has ~60 entries) and let upstream reject invalid ones with 400.
function normalizeCurrency(raw, dflt = "usd") {
  if (raw == null || raw === "") return dflt;
  if (typeof raw !== "string") throw bad('"currency" must be a string');
  const s = raw.trim().toLowerCase();
  if (!/^[a-z0-9]{2,8}$/.test(s)) throw bad('"currency" must be a 2-8 char alphanumeric code (e.g. "usd", "eur", "btc")');
  return s;
}

// The coin and currency gates in this kit's own words (status and message):
// the list check is crypto-markets-kit's, the refusal reads as this kit's
// upstream 404 and currency refusals always have.
async function coinGate(id) {
  try { await knownIdGate("coin", id); } catch (err) { if (err?.unknownId) throw bad("CoinGecko returned 404 - unknown coin or market", 422); throw err; }
}
async function currencyGate(currency) {
  try { await knownIdGate("currency", currency); } catch (err) { if (err?.unknownId) throw bad(`currency "${currency}" is not supported by CoinGecko (try usd, eur, gbp, btc, eth)`); throw err; }
}

// Short cache for CoinGecko reads, keyed on the exact URL. An identical
// request inside the window gets the same answer the upstream gave moments ago
// and spends no key budget, on this replica or another
// (src/tools/coingecko-cache.js). Text is stored, so every caller parses its
// own copy. A body over 512 KB is served but not kept, so the cache stays
// small (the market board's universe read, about 300 KB, is kept).
const CG_CACHE_TTL_MS = 30_000;
const CG_CACHE_MAX = 200;
const cgCache = createCgCache("crypto", { max: CG_CACHE_MAX, maxBody: 512 * 1024 });
/** Test seam: drop every cached CoinGecko answer. */
export function clearCryptoCache() { cgCache.clear(); }

// CoinGecko error codes on a 401/403. Plan/range codes are about the request
// (an endpoint or a date range the key does not serve); everything else on a
// 401/403 is this server's key, which no buyer input can fix.
const CG_PLAN_CODES = new Set([10005, 10012]);
function cgErrorCode(text) {
  try { const b = JSON.parse(text); const c = b?.status?.error_code ?? b?.error?.status?.error_code; return c != null && Number.isFinite(Number(c)) ? Number(c) : null; } catch { return null; }
}

async function jsonGet(url, host = "CoinGecko") {
  const safeUrl = await assertPublicUrl(url, { ownUpstream: true });
  // CoinGecko Demo key (env-gated; keyless works too, just worse): keyless
  // requests are rate-limited PER IP — and Railway egress IPs are shared, so
  // the effective quota is whatever other tenants left. A key moves metering
  // to our own quota. Gated to CoinGecko hosts only: the key must never ride
  // a request to another host.
  const isCg = isCoinGeckoHost(safeUrl.hostname);
  if (!isCg) return (await jsonLoad(safeUrl, host, { isCg })).data;
  const { entry } = await cgCache.through(safeUrl.toString(), CG_CACHE_TTL_MS, () => jsonLoad(safeUrl, host, { isCg }));
  return JSON.parse(entry.text);
}

// One upstream read for jsonGet: the body of a 200 that parses as JSON, as
// { text, data }, or a thrown refusal (never cached).
async function jsonLoad(safeUrl, host, { isCg }) {
  // The key's budget is ONE bucket shared with crypto-markets-kit
  // (coingecko-rate.js). Refuse before the upstream call when it is spent:
  // 503 is never charged. Every request that goes out takes a token,
  // retries included.
  if (isCg) {
    const why = await cgTake(Date.now());
    if (why) throw cgRefusal(why);
  }
  // DEADLINES (src/upstream-deadline.js): each attempt runs under its own cap
  // and the handler budget, so the retry gets what remains instead of a second
  // full cap; a read that outlives it is a 503 naming the upstream and the
  // step, never a 504. The reads answered in 0.04 to 0.3 s when measured
  // (2026-10-14).
  const attempt = (timeout) =>
    upstreamFetch(safeUrl, {
      headers: {
        "User-Agent": cryptoUserAgent(),
        Accept: "application/json",
        // Key header for the configured tier (coingecko-endpoint.js), only
        // on a CoinGecko host.
        ...(isCg ? cgKeyHeaders() : {}),
      },
    }, { label: host, step: "query", timeoutMs: timeout, tag: "[crypto]" });
  const mayRetry = async () => !isCg || (await cgTake(Date.now())) === null;
  // The source's own failure (no answer, no connection, its 5xx or 429) is
  // marked sourceOutage (src/source-outage.js); our own budget refusal, a
  // 4xx or an unreadable body is not.
  let res;
  try {
    res = await attempt(CRYPTO_READ_MS);
  } catch (e) {
    // Single retry on a deadline or transport failure (same pattern as
    // finance-kit), only while the budget can hold another read.
    if (!(await mayRetry()) || budgetSpent(currentBudget(), 2_000)) throw markIfSourceOutage(e);
    try { res = await attempt(CRYPTO_RETRY_READ_MS); } catch (e2) { throw markIfSourceOutage(e2); }
  }
  // Retry once on 429/5xx after a short backoff. CoinGecko burst-limits per
  // IP; a chained skill pack (crypto-dossier: price → history → trending →
  // global) fires four CG calls in ~3s and the fourth intermittently 429s —
  // the backoff clears the burst window without threatening the pack's
  // overall time budget. (finance-kit/gov-kit carry the same 5xx retry.)
  if ((res.status === 429 || res.status >= 500) && !budgetSpent(currentBudget(), 4_500)) {
    await new Promise((r) => setTimeout(r, 2500));
    if (await mayRetry()) {
      try {
        const retryRes = await attempt(CRYPTO_RETRY_READ_MS);
        if (retryRes.ok || retryRes.status !== res.status) res = retryRes;
      } catch { /* fall through with the original response */ }
    }
  }
  const text = await res.text();
  if (!res.ok) {
    const s = res.status;
    if (s === 404) {
      // The upstream's verdict on a coin id this path reads, kept for the day (knownIdsGate).
      const named = isCg ? cgUnknownIdOfPath(safeUrl.pathname) : null;
      if (named) cgNoteUnknownId(named.kind, named.id);
      throw bad(`${host} returned 404 - unknown coin or market`, 422);
    }
    if (s === 429) throw markSourceOutage(bad(`${host} rate-limited the request - retry shortly`, 503));
    if (s >= 500) throw markSourceOutage(bad(`${host} upstream HTTP ${s} - try again later`, 502));
    if (isCg && (s === 401 || s === 403) && !CG_PLAN_CODES.has(cgErrorCode(text))) {
      throw bad(`${host} is not configured on this deployment.${notChargedHere()}`, 503);
    }
    // Redact the FULL upstream body before slicing (a secret straddling the
    // 200-char cut would otherwise leave an unredactable prefix): the CoinGecko
    // demo key rides this request and there is no 401/403 shield above.
    throw bad(`${host} HTTP ${s}: ${upstreamErrorText(text, 200)}`, 422);
  }
  let data;
  try { data = JSON.parse(text); }
  catch { throw bad(`${host} returned non-JSON response`, 502); }
  return { text, data };
}

// --- crypto-price's second source ------------------------------------------------
// A USD price is checked against the oracle price of the same coin's
// perpetual on Hyperliquid, an on-chain perp exchange whose validators publish
// a spot index every few seconds. The document is the universe-wide one the
// derivatives and signals kits already read, through the cache they share
// (src/tools/hyperliquid-shared.js: one read per 5 s for every caller, a copy
// at most a minute old when the host refuses for rate), so the check rarely
// spends a read of its own. It runs after the price read, under its own short
// cap; a check that cannot be read leaves the price answer as it is
// (`check: "unavailable"`) and is not tried again for CHECK_BACKOFF_MS.
// Only coins in the symbol map above are matched, by ticker, to a listed
// (not delisted) perp: "BTC", or "kPEPE" quoted per 1,000 units.
const HL_INFO = "https://api.hyperliquid.xyz/info";
export const CHECK_READ_MS = 1_500;
export const CHECK_BACKOFF_MS = 30_000;
// A price whose upstream timestamp is older than this reads stale: true.
export const STALE_AFTER_SECONDS = 600;
export const CHECK_SOURCE = "hyperliquid-oracle";
let checkDownUntil = 0;
const referenceMaps = new WeakMap(); // a universe document -> Map(name -> oracle price)
const referenceDayMaps = new WeakMap(); // a reference map -> Map(name -> the perp's price a day earlier)

// The shared cache stores what a transport returns, for every kit that reads
// it, so this one returns only a document of the expected shape.
async function hlReferenceDoc(payload) {
  const ctx = { label: "Hyperliquid", step: "reference price", timeoutMs: CHECK_READ_MS, tag: "[crypto]" };
  const res = await upstreamFetch(HL_INFO, {
    method: "POST",
    headers: { "User-Agent": cryptoUserAgent(), Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }, ctx);
  const text = await bodyUnderDeadline(res.text(), ctx);
  if (res.status === 429) throw Object.assign(bad("Hyperliquid rate limit reached upstream - retry shortly", 503), { rateLimited: true, retryAfter: 5 });
  if (!res.ok) throw bad(`Hyperliquid upstream HTTP ${res.status}`, 502);
  let json;
  try { json = JSON.parse(text); } catch { throw bad("Hyperliquid returned a non-JSON response", 502); }
  if (!referenceMapOf(json)) throw bad("Hyperliquid returned an unexpected response shape", 502);
  return json;
}

function referenceMapOf(doc) {
  if (doc && typeof doc === "object" && referenceMaps.has(doc)) return referenceMaps.get(doc);
  const universe = Array.isArray(doc) ? doc[0]?.universe : null;
  const ctxs = Array.isArray(doc) ? doc[1] : null;
  if (!Array.isArray(universe) || !Array.isArray(ctxs)) return null;
  const map = new Map(), dayMap = new Map();
  for (let k = 0; k < universe.length; k++) {
    const u = universe[k], c = ctxs[k];
    if (!u || !c || u.isDelisted || typeof u.name !== "string") continue;
    const px = Number(c.oraclePx);
    if (!(Number.isFinite(px) && px > 0)) continue;
    map.set(u.name, px);
    const prev = Number(c.prevDayPx);
    if (Number.isFinite(prev) && prev > 0) dayMap.set(u.name, prev);
  }
  referenceMaps.set(doc, map);
  referenceDayMaps.set(map, dayMap);
  return map;
}

/** Whether a coin id has a market on the second source's symbol map. */
export const hasReferenceMarket = (id) => Object.hasOwn(ID_TO_SYMBOL, String(id ?? ""));

/** The second source's own 24-hour move for a coin id, computed here: its
 *  oracle price now against its perp's price a day earlier, in percent; null
 *  where it lists no market or holds no earlier price. */
export function referenceChangeOf(map, id) {
  const sym = Object.hasOwn(ID_TO_SYMBOL, id) ? ID_TO_SYMBOL[id] : null;
  const day = map ? referenceDayMaps.get(map) : null;
  if (!day || !sym) return null;
  const name = map.has(sym) ? sym : map.has(`k${sym}`) ? `k${sym}` : null;
  if (!name || !day.has(name)) return null;
  return +(((map.get(name) - day.get(name)) / day.get(name)) * 100).toFixed(4);
}

/** The reference USD price for a coin id from a reference map, or null. */
export function referencePriceOf(map, id) {
  const sym = Object.hasOwn(ID_TO_SYMBOL, id) ? ID_TO_SYMBOL[id] : null;
  if (!map || !sym) return null;
  if (map.has(sym)) return map.get(sym);
  if (map.has(`k${sym}`)) return map.get(`k${sym}`) / 1000;
  return null;
}

/** The reference map, or null when it cannot be read inside the cap (then
 *  not tried again for CHECK_BACKOFF_MS). Never throws. */
async function readReferenceMap() {
  if (Date.now() < checkDownUntil) return null;
  let timer;
  const read = hlSharedInfo({ type: "metaAndAssetCtxs" }, hlReferenceDoc)
    .then(referenceMapOf, () => null)
    .then((map) => { if (!map) checkDownUntil = Date.now() + CHECK_BACKOFF_MS; return map; });
  // A read joined in flight from another kit runs under that kit's cap, so
  // the wait here has its own bound (cleared as soon as the read settles).
  const bound = new Promise((resolve) => { timer = setTimeout(resolve, CHECK_READ_MS + 250, null); });
  const map = await Promise.race([read, bound]);
  clearTimeout(timer);
  return map;
}
/** `answer` crediting the second source (Hyperliquid's oracle prices, by name
 *  and link; src/data-attribution.js) when `check` says its read was used,
 *  after the price source's own credit (the callers are CoinGecko-backed). */
export function checkCredited(answer, check) {
  return check === CHECK_SOURCE ? addCredit(addCredit(answer, COINGECKO_CREDIT), HYPERLIQUID_ATTRIBUTION) : answer;
}
/** The credit of an answer whose check read the second source. */
export const CHECKED_CREDIT = `${COINGECKO_CREDIT} ${HYPERLIQUID_ATTRIBUTION}`;
/** Test seam: forget a failed check, so the next call reads again. */
export function resetPriceCheck() { checkDownUntil = 0; }

/**
 * The check a price answer carries, written onto its rows: `stale` (the
 * upstream timestamp is older than STALE_AFTER_SECONDS; null with no
 * timestamp) and `divergencePct` (a USD price's gap to the second source, in
 * percent; null where that source lists no market for the coin, or no check
 * ran), with `ageSeconds` (now less the upstream timestamp), `agreement` (the
 * gap as a word) and `referenceChange24hPct` (the second source's own 24-hour
 * move, computed here). `entries` is [coinId, row] pairs (a null id has no
 * reference), each row holding `price` and `lastUpdated`. Returns the answer's `check` word: the second source's name,
 * "usd-only", "no-reference" (no coin asked has a mapped market) or
 * "unavailable". Never throws; at most one reference read.
 */
export async function applyPriceCheck(entries, currency) {
  let check = "usd-only", map = null;
  if (currency === "usd") {
    if (!entries.some(([id]) => id != null && Object.hasOwn(ID_TO_SYMBOL, id))) check = "no-reference";
    else { map = await readReferenceMap(); check = map ? CHECK_SOURCE : "unavailable"; }
  }
  const now = Date.now();
  for (const [id, row] of entries) {
    const at = row.lastUpdated ? Date.parse(row.lastUpdated) : NaN;
    row.ageSeconds = Number.isFinite(at) ? Math.max(0, Math.round((now - at) / 1000)) : null;
    row.stale = Number.isFinite(at) ? (now - at) / 1000 > STALE_AFTER_SECONDS : null;
    const ref = id == null ? null : referencePriceOf(map, id);
    row.divergencePct = ref && typeof row.price === "number" ? +(((row.price - ref) / ref) * 100).toFixed(4) : null;
    row.agreement = agreementOf(row.divergencePct);
    row.referenceChange24hPct = ref && id != null ? referenceChangeOf(map, id) : null;
  }
  return check;
}

// --- crypto-market's screen ---------------------------------------------------------
// crypto-market reads the top SCREEN_UNIVERSE coins by market cap in one
// upstream read. With any screen field (or a sort other than rank) it applies
// the screen and the sort here, over the figures kept beside each answered
// row (never answered themselves), and answers at most `limit` rows with the
// fields that say how many matched and that coins below that rank were not
// read (src/partial-answer.js).
export const SCREEN_UNIVERSE = 250;
const SCREEN_SORTS = Object.freeze({
  rank: (a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9),
  change24h_desc: (a, b) => (b.change24hPct ?? -Infinity) - (a.change24hPct ?? -Infinity),
  change24h_asc: (a, b) => (a.change24hPct ?? Infinity) - (b.change24hPct ?? Infinity),
  change7d_desc: (a, b) => (b.change7dPct ?? -Infinity) - (a.change7dPct ?? -Infinity),
  change7d_asc: (a, b) => (a.change7dPct ?? Infinity) - (b.change7dPct ?? Infinity),
  volume_desc: (a, b) => (b.volume24h ?? -Infinity) - (a.volume24h ?? -Infinity),
  turnover_desc: (a, b) => (b.turnoverPct ?? -Infinity) - (a.turnoverPct ?? -Infinity),
});
// field -> [row key, comparison]: a row passes when its value exists and meets the bound.
const SCREEN_FIELDS = Object.freeze({
  minMarketCap: ["marketCap", "min"],
  minVolume24h: ["volume24h", "min"],
  minTurnoverPct: ["turnoverPct", "min"],
  minChange24hPct: ["change24hPct", "min"],
  maxChange24hPct: ["change24hPct", "max"],
  maxBelowAthPct: ["athDrawdownPct", "nearAth"],
});
function screenNumber(raw, field) {
  if (raw == null || raw === "") return null;
  const n = typeof raw === "number" ? raw : (typeof raw === "string" && /^\s*-?\d+(\.\d+)?(e\d+)?\s*$/i.test(raw) ? Number(raw) : NaN);
  if (!Number.isFinite(n)) throw bad(`"${field}" must be a number`);
  if (field !== "minChange24hPct" && field !== "maxChange24hPct" && n < 0) throw bad(`"${field}" must not be negative`);
  if (field === "maxBelowAthPct" && n > 100) throw bad('"maxBelowAthPct" must be 0-100');
  return n;
}
function takeScreen(i) {
  const filters = {};
  for (const field of Object.keys(SCREEN_FIELDS)) {
    const n = screenNumber(i?.[field], field);
    if (n != null) filters[field] = n;
  }
  const sort = i?.sort == null || i.sort === "" ? "rank" : String(i.sort).trim().toLowerCase();
  if (!Object.hasOwn(SCREEN_SORTS, sort)) throw bad(`"sort" must be one of ${Object.keys(SCREEN_SORTS).join(", ")}`);
  if (filters.minChange24hPct != null && filters.maxChange24hPct != null && filters.minChange24hPct > filters.maxChange24hPct) throw bad('"minChange24hPct" is above "maxChange24hPct"');
  return { filters, sort, active: Object.keys(filters).length > 0 || sort !== "rank" };
}
function passesScreen(row, filters) {
  for (const [field, bound] of Object.entries(filters)) {
    const [key, how] = SCREEN_FIELDS[field];
    const v = row[key];
    if (v == null) return false;
    if (how === "min" && v < bound) return false;
    if (how === "max" && v > bound) return false;
    if (how === "nearAth" && v < -bound) return false;
  }
  return true;
}

// --- what the market tools answer in place of the source's figures ------------------
// A price row's 24h change, volume and market cap are read to compute the
// columns below and are not answered (src/tools/market-computed.js).
/** The computed columns of one price row, from the source's 24h change,
 *  24h volume and market cap in `currency`. */
export function priceRowComputed({ change = null, volume = null, cap = null } = {}, currency = "usd") {
  const turnoverPct = sharePct(volume, cap, 4);
  return { move24h: moveBand(change), turnoverPct, turnoverBand: turnoverBand(turnoverPct), sizeBand: currency === "usd" ? sizeBand(cap) : null };
}
/** The formulas of a checked price answer, carried as `method`. */
export const PRICE_METHOD = `price: the market source's last price, the one figure of its own in this answer. stale: its timestamp is older than 10 minutes; ageSeconds: now less that timestamp. ${METHOD_AGREEMENT} referenceChange24hPct: the second source's oracle price now against its perpetual's price a day earlier, in percent, computed here. move24h: the 24h move as a band. ${METHOD_MOVE} ${METHOD_TURNOVER} ${METHOD_SIZE}`;
/** What a checked price answer stopped returning, carried as `withdrawn`. */
export const PRICE_WITHDRAWN = "change24hPct, volume24h and marketCap are withdrawn (the source's own figures): move24h, turnoverPct, turnoverBand and sizeBand are computed from them here, and referenceChange24hPct is a 24h change computed from the second source.";

// The market board's universe: one read of the SCREEN_UNIVERSE largest coins,
// which crypto-market ranks and crypto-global measures breadth over (one
// cached read serves both in USD).
const marketsUrl = (currency) => `${cgBase()}/coins/markets?vs_currency=${encodeURIComponent(currency)}&order=market_cap_desc&per_page=${SCREEN_UNIVERSE}&page=1&price_change_percentage=24h,7d`;
const numOf = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** One universe row's figures, for computing only: never answered. */
const marketFigures = (c) => {
  const price = numOf(c?.current_price), ath = numOf(c?.ath);
  return {
    id: c?.id ?? null, symbol: c?.symbol ?? null, name: c?.name ?? null, rank: numOf(c?.market_cap_rank),
    cap: numOf(c?.market_cap), vol: numOf(c?.total_volume),
    ch24: numOf(c?.price_change_percentage_24h_in_currency ?? c?.price_change_percentage_24h), ch7: numOf(c?.price_change_percentage_7d_in_currency),
    below: price != null && ath != null && ath > 0 ? Math.min(0, (price / ath - 1) * 100) : null,
  };
};
const MARKET_METHOD = `Over the ${SCREEN_UNIVERSE} largest coins by market cap. rank: the place by market cap; capSharePct: the coin's share of their summed market cap; change24hVsMedianPct: the coin's 24h move less the median 24h move among them; change24hPercentile: the share of them (0-100) whose 24h move is at or below the coin's; move24h and move7d: the moves as bands. ${METHOD_MOVE} ${METHOD_TURNOVER} ${METHOD_ATH} Flags: high-turnover (above 25%), deep-drawdown (more than 80% below the high), outlier-move (24h move 10 points or more from the median).`;
const MARKET_WITHDRAWN = "price, change24hPct, change7dPct, volume24h, marketCap, circulatingSupply, ath, athDate and athDrawdownPct are withdrawn (the source's own figures); crypto-price answers a coin's checked price.";
const TRENDING_METHOD = `trendRank: the place on the market-data site's most-searched list (1 = most searched); capRank: the place by market cap; rankGap: capRank less trendRank (positive: attention ahead of size); move24h: the 24h USD move as a band. ${METHOD_MOVE} ${METHOD_TIER} summary: the share of trending coins inside the 100 largest, the median capRank, the share up on the day, and attention as large-cap-led (half or more inside the 100 largest), small-cap-led (half or more outside the 250 largest or unranked) or mixed. Flags: outside-top-250, unranked, sharp-move.`;
const TRENDING_WITHDRAWN = "priceBtc and score are withdrawn (the source's own figures); trendRank is the list position, and crypto-price answers a coin's checked price.";
// The USD stablecoins counted in crypto-global's stablecoin share and
// stablecoin-peg's default set (ids verified live).
const DEFAULT_STABLECOINS = Object.freeze([
  "tether", "usd-coin", "usds", "dai", "ethena-usde",
  "paypal-usd", "usdd", "true-usd", "first-digital-usd",
]);
const GLOBAL_METHOD = `Computed here from the whole-market totals and the ${SCREEN_UNIVERSE} largest coins by market cap. btcDominancePct and ethDominancePct: the coin's market cap over the whole market cap x 100; stablecoinSharePct: the same for nine large USD stablecoins together; top10CapSharePct: the ten largest coins' share, and outsideTop10SharePct the rest; turnoverPct: the whole market's 24h volume over its cap x 100, or the same over the coins read when the source reports no whole-market volume (turnoverBasis: whole-market or coins-read; turnoverBand: thin under 1%, normal under 5%, active under 20%, heavy); capMove24h: the whole market cap's 24h move as a band. ${METHOD_MOVE} breadth: over the coins read, the share up on the day, the median 24h move as a band, and the concentration of the whole market's cap among them. ${METHOD_HHI} Flags: btc-led (dominance 50% or more), alt-heavy (under 40%), broad-advance (70% or more of the coins up), broad-decline (30% or fewer), heavy-turnover. Every figure is a share, a ratio or a band, so none depends on the currency.`;
const GLOBAL_WITHDRAWN = "totalMarketCap, totalVolume24h, marketCapChange24hPct, activeCryptocurrencies and markets are withdrawn (the source's own figures); the dominance figures are computed here from market caps.";

/** stablecoin-peg's formulas, carried in its answer as `method`. */
// The status bands, in basis points from $1: one rule for the handler, the
// description a buyer reads before paying and the answer's `method`.
export const PEG_ON_BPS = 50;
export const PEG_STRESSED_BPS = 200;
const STABLECOIN_PEG_METHOD = `deviationBps: (price now - 1) x 10000; maxDeviation24hBps: the larger distance from $1 of the 24-hour high and low, in basis points; capRank: place by market cap among the coins listed; marketCapSharePct: market cap over the listed coins' summed market cap x 100; status: on-peg within ${PEG_ON_BPS} bps, stressed within ${PEG_STRESSED_BPS} bps, depegged beyond.`;
/** The input checks of stablecoin-peg, run before payment and before any source is read. */
function readStablecoinPegInput(i) {
  // Default set: the top USD stablecoins by market cap (DEFAULT_STABLECOINS).
  const asked = i.coins != null && i.coins !== "" ? resolveCoinList(i.coins, 15) : DEFAULT_STABLECOINS;
  return { asked };
}
/** The input checks of crypto-global, run before payment and before any source is read. */
function readCryptoGlobalInput(i) {
  const currency = normalizeCurrency(i.currency);
  return { currency };
}
/** The input checks of crypto-history, run before payment and before any source is read. */
function readCryptoHistoryInput(i) {
  const id = resolveCoinId(i.coin);
  const currency = normalizeCurrency(i.currency);
  const daysRaw = i.days == null || i.days === "" ? "7" : String(i.days).trim();
  // CoinGecko accepts an integer string or the literal "max". Anything else
  // is an agent-input bug — reject before burning the round-trip.
  if (daysRaw !== "max" && !/^\d+$/.test(daysRaw)) throw bad('"days" must be a positive integer or "max"');
  if (daysRaw !== "max" && (parseInt(daysRaw, 10) < 1 || parseInt(daysRaw, 10) > 3650)) throw bad('"days" out of range (1-3650 or "max")');
  return { id, currency, daysRaw };
}
/** The input checks of crypto-market, run before payment and before any source is read. */
function readCryptoMarketInput(i) {
  const limit = Number.isFinite(i.limit) ? Math.floor(i.limit) : (typeof i.limit === "string" ? parseInt(i.limit, 10) : 10);
  if (!Number.isFinite(limit) || limit < 1 || limit > 100) throw bad('"limit" must be an integer 1-100');
  const currency = normalizeCurrency(i.currency);
  const screen = takeScreen(i);
  return { limit, currency, screen };
}
/** The input checks of crypto-price, run before payment and before any source is read. */
function readCryptoPriceInput(i) {
  const ids = resolveCoinList(i.coins, 25);
  const currency = normalizeCurrency(i.currency);
  return { ids, currency };
}

export const CRYPTO_TOOLS = [
  {
    route: "GET /api/crypto-price",
    name: "Crypto price",
    slug: "crypto-price",
    // CoinGecko (src/tools/coingecko-endpoint.js names its hosts) and the
    // Hyperliquid reference check: a sweep reads a marked CoinGecko outage by its
    // own read (scripts/lib/upstream-outage.js MARKED_SOURCE_READS).
    upstreamHosts: [...CG_API_HOSTS, "api.hyperliquid.xyz"],
    category: "data",
    price: "$0.001",
    description:
      "Checked live crypto price for one or many coins in any vs_currency (usd, eur, btc, eth, etc). A computed, cross-checked answer, not a market-data feed. Per coin: the price, stale and ageSeconds (stale: the upstream timestamp is older than 10 minutes) and, in usd, divergencePct with an agreement word: the gap to the oracle price of the coin's perpetual on Hyperliquid, an on-chain perp exchange (null where it lists none), plus referenceChange24hPct, the 24h change computed here from that second source. Each row also carries move24h (the 24h move as a band), turnoverPct (24h volume over market cap) with its band, and a size band; check names the second source or says why no check ran. The 24h change, volume and market cap figures themselves are not returned. Accepts ticker symbols (BTC, ETH, SOL) for the top ~50 by market cap, or canonical coin ids for any tracked coin. Batched: up to 25 coins per call.",
    tags: ["crypto", "price", "market-data", "bitcoin", "ethereum", "defi", "cryptocurrency", "btc", "eth", "spot"],
    discovery: {
      input: { coins: "BTC", currency: "usd" },
      inputSchema: {
        properties: {
          coins: { type: "string", description: "Comma-separated symbols or ids (e.g. \"BTC,ETH\" or \"bitcoin,ethereum\"). Max 25." },
          currency: { type: "string", maxLength: 8, description: "vs_currency (default: usd). Accepts fiat (usd, eur, gbp, jpy) or crypto (btc, eth)." },
        },
        required: ["coins"],
      },
      output: {
        example: {
          currency: "usd",
          count: 1,
          check: "hyperliquid-oracle",
          credit: CHECKED_CREDIT,
          coins: {
            bitcoin: { price: 67234.12, lastUpdated: "2026-06-20T00:30:00Z", ageSeconds: 42, stale: false, divergencePct: 0.03, agreement: "agree", referenceChange24hPct: 1.39, move24h: "up", turnoverPct: 2.13, turnoverBand: "normal", sizeBand: "mega" },
          },
        },
      },
    },
    validateInput: readCryptoPriceInput,
    handler: async (i) => {
      const { ids, currency } = readCryptoPriceInput(i);
      // Ids and the currency are checked against their lists first once the
      // share of the day kept for unpaid calls is full (crypto-markets-kit
      // knownIdsGate): nothing known is answered with no read.
      const gate = await knownIdsGate("coin", ids);
      if (!gate.known.length) throw bad(`unknown coin(s): ${gate.unknown.join(", ")} - use a CoinGecko id or a listed symbol`, 404);
      await currencyGate(currency);
      const url = `${cgBase()}/simple/price?ids=${encodeURIComponent(gate.known.join(","))}&vs_currencies=${encodeURIComponent(currency)}&include_24hr_change=true&include_24hr_vol=true&include_market_cap=true&include_last_updated_at=true`;
      const data = await jsonGet(url);
      // CoinGecko's response shape is { id: { usd: 123, usd_24h_change: 1.4, ... } }.
      // Each row keeps the price and its timestamp; the 24h change, volume
      // and market cap are read into the computed columns and not answered.
      const out = {}, computed = {};
      for (const id of ids) {
        const row = data[id];
        if (!row) continue; // unknown id → silently absent; better than failing the batch
        out[id] = {
          price: row[currency] ?? null,
          lastUpdated: row.last_updated_at ? new Date(row.last_updated_at * 1000).toISOString() : null,
        };
        computed[id] = priceRowComputed({ change: numOf(row[`${currency}_24h_change`]), volume: numOf(row[`${currency}_24h_vol`]), cap: numOf(row[`${currency}_market_cap`]) }, currency);
      }
      // A symbol nothing resolved to used to come back as a 200 with coins:{}
      // and count 0 - a charged answer with nothing in it (corpus, 2026-09-06).
      // Nothing known -> 404 naming the input; a partial miss is listed.
      const unknown = ids.filter((id) => !out[id]);
      if (!Object.keys(out).length) throw bad(`unknown coin(s): ${unknown.join(", ")} - use a CoinGecko id or a listed symbol`, 404);
      if (Object.values(out).every((row) => row.price === null)) throw bad(`currency "${currency}" is not supported by CoinGecko's simple price endpoint (try usd, eur, gbp, btc, eth)`);
      // The check: every price says whether its upstream timestamp is stale,
      // and a USD price says how far it sits from the second source (null
      // where that source has no listed market for the coin, or no check ran).
      const check = await applyPriceCheck(Object.entries(out), currency);
      for (const id of Object.keys(out)) Object.assign(out[id], computed[id]);
      return checkCredited({ currency, count: Object.keys(out).length, check, coins: out, ...(unknown.length ? { unknown } : {}), method: PRICE_METHOD, withdrawn: PRICE_WITHDRAWN }, check);
    },
  },

  {
    route: "GET /api/crypto-market",
    name: "Crypto market board",
    slug: "crypto-market",
    // CoinGecko (src/tools/coingecko-endpoint.js names its hosts): a sweep reads
    // its marked outage by its own read (scripts/lib/upstream-outage.js).
    upstreamHosts: CG_API_HOSTS,
    category: "data",
    price: "$0.003",
    description:
      `A computed board of the largest coins by market capitalization. Per coin: rank, share of the board's market cap, turnover (24h volume over market cap) with a band, the 24h and 7-day moves as bands, the 24h move against the board's median with its percentile among the coins, a band for the distance below the all-time high, and flags. Computed answers, not a price feed: no coin's own price, market cap, volume, supply or percent change is returned. Default 10 rows, max 100, ranked over the ${SCREEN_UNIVERSE} largest coins. As a screener, any of minMarketCap, minVolume24h, minTurnoverPct, minChange24hPct, maxChange24hPct, maxBelowAthPct, or a sort (change24h_desc, change24h_asc, change7d_desc, change7d_asc, volume_desc, turnover_desc) screens those coins and answers up to limit rows, with matched, returned, complete and truncated, and scan fields that say no coin below rank ${SCREEN_UNIVERSE} was read.`,
    tags: ["crypto", "market", "ranking", "marketcap", "top-coins", "screener", "breadth"],
    discovery: {
      input: { limit: 10, currency: "usd" },
      inputSchema: {
        properties: {
          limit: { type: "number", description: "Number of coins to return (1-100, default 10)" },
          currency: { type: "string", maxLength: 8, description: "vs_currency (default: usd)" },
          minMarketCap: { type: "number", description: "Screen: market cap at least this" },
          minVolume24h: { type: "number", description: "Screen: 24h volume at least this" },
          minTurnoverPct: { type: "number", description: "Screen: 24h volume / market cap, percent" },
          minChange24hPct: { type: "number", description: "Screen: 24h change at least this percent" },
          maxChange24hPct: { type: "number", description: "Screen: 24h change at most this percent" },
          maxBelowAthPct: { type: "number", description: "Screen: at most this percent below the all-time high" },
          sort: { type: "string", description: "rank (default), change24h_desc, change24h_asc, change7d_desc, change7d_asc, volume_desc, turnover_desc" },
        },
      },
      output: {
        example: {
          currency: "usd",
          count: 1,
          coins: [
            { rank: 1, id: "bitcoin", symbol: "btc", name: "Bitcoin", capSharePct: 56.4, turnoverPct: 2.13, turnoverBand: "normal", move24h: "up", move7d: "up", change24hVsMedianPct: 0.87, change24hPercentile: 68.4, athDrawdownBand: "within 20%", flags: [] },
          ],
        },
      },
    },
    validateInput: readCryptoMarketInput,
    handler: async (i) => {
      const { limit, currency, screen } = readCryptoMarketInput(i);
      await currencyGate(currency);
      // One read of the whole universe, ranked and measured here: a plain
      // call answers its top `limit` rows, a screen the rows that pass.
      const data = await jsonGet(marketsUrl(currency));
      if (!Array.isArray(data)) throw bad("CoinGecko returned unexpected shape for /coins/markets", 502);
      const figs = data.map(marketFigures);
      const capTotal = sum(figs.map((f) => (f.cap > 0 ? f.cap : 0)));
      const ch24s = figs.map((f) => f.ch24);
      const median24 = medianOf(ch24s);
      // Each entry pairs the answered row with the figures the screen and the
      // sort read; only `row` is answered.
      const entries = figs.map((f) => {
        const turnoverPct = sharePct(f.vol, f.cap, 4);
        const vsMedian = f.ch24 != null && median24 != null ? round(f.ch24 - median24, 2) : null;
        const flags = [];
        if (turnoverPct != null && turnoverPct > 25) flags.push("high-turnover");
        if (f.below != null && f.below < -80) flags.push("deep-drawdown");
        if (vsMedian != null && Math.abs(vsMedian) >= 10) flags.push("outlier-move");
        return {
          marketCap: f.cap, volume24h: f.vol, turnoverPct, change24hPct: f.ch24, change7dPct: f.ch7, athDrawdownPct: f.below, rank: f.rank,
          row: {
            rank: f.rank, id: f.id, symbol: f.symbol, name: f.name,
            capSharePct: sharePct(f.cap, capTotal),
            turnoverPct, turnoverBand: turnoverBand(turnoverPct),
            move24h: moveBand(f.ch24), move7d: moveBand(f.ch7, MOVE_SCALE.d7),
            change24hVsMedianPct: vsMedian, change24hPercentile: percentileOf(ch24s, f.ch24),
            athDrawdownBand: athBand(f.below), flags,
          },
        };
      });
      const head = { currency };
      const tail = { method: MARKET_METHOD, withdrawn: MARKET_WITHDRAWN };
      if (!screen.active) {
        const coins = entries.slice(0, limit).map((e) => e.row);
        return { ...head, count: coins.length, coins, ...tail };
      }
      const matched = entries.filter((e) => passesScreen(e, screen.filters)).sort(SCREEN_SORTS[screen.sort]);
      const coins = matched.slice(0, limit).map((e) => e.row);
      return {
        ...head, count: coins.length,
        screen: { sort: screen.sort, filters: screen.filters },
        ...partialFields(matched.length, coins.length),
        scanned: figs.length, scanCap: SCREEN_UNIVERSE, scanCoversAll: false,
        scanNote: `Only the top ${figs.length} coins by market cap were screened; a coin below that rank is not in this answer even when it would pass.`,
        coins, ...tail,
      };
    },
  },

  {
    route: "GET /api/crypto-history",
    name: "Crypto price history statistics",
    slug: "crypto-history",
    // CoinGecko (src/tools/coingecko-endpoint.js names its hosts): a sweep reads
    // its marked outage by its own read (scripts/lib/upstream-outage.js).
    upstreamHosts: CG_API_HOSTS,
    category: "data",
    price: "$0.015",
    description:
      "Crypto price history statistics for a coin over the last N days, computed here from its price, market cap and volume history: period return, annualized volatility, maximum drawdown with its peak, trough and recovery times, best and worst step and day, share of up moves, the last observation against the window's high and low, a trend line, and market-cap change and mean turnover. Computed answers only, not a price feed. Observations are automatic: <=1 day = 5-min, 2-90 days = hourly, >90 days = daily. Days: 1, 7, 14, 30, 90, 180, 365, or \"max\". Every formula is in `method`. bars[] and summary.first/last/high/low are withdrawn (raw source series); summary.changePct, volatilityPct and maxDrawdownPct are unchanged, and summary.fromHighPct and fromLowPct place the last observation against the window's high and low. Information only, not investment advice.",
    tags: ["crypto", "history", "statistics", "returns", "volatility", "drawdown"],
    discovery: {
      input: { coin: "BTC", days: "7", currency: "usd" },
      inputSchema: {
        properties: {
          coin: { type: "string", maxLength: 64, description: "Symbol (BTC) or id (bitcoin)" },
          days: { type: "string", description: "1, 7, 14, 30, 90, 180, 365, or \"max\" (default 7)" },
          currency: { type: "string", maxLength: 8, description: "vs_currency (default: usd)" },
        },
        required: ["coin"],
      },
      output: {
        optional: lookbackOptional({ drawdown: null }),
        example: {
          coin: "bitcoin", currency: "usd", days: "7", count: 169,
          summary: { changePct: 1.6843, volatilityPct: 38.21, maxDrawdownPct: -3.72, fromHighPct: -1.1412, fromLowPct: 2.6774 },
          drawdown: { peakAt: "2026-06-14T09:00:00.000Z", troughAt: "2026-06-16T02:00:00.000Z", recoveredAt: "2026-06-18T11:00:00.000Z" },
        },
      },
    },
    validateInput: readCryptoHistoryInput,
    handler: async (i) => {
      const { id, currency, daysRaw } = readCryptoHistoryInput(i);
      await coinGate(id);
      await currencyGate(currency);
      const url = `${cgBase()}/coins/${encodeURIComponent(id)}/market_chart?vs_currency=${encodeURIComponent(currency)}&days=${encodeURIComponent(daysRaw)}`;
      const data = await jsonGet(url);
      const prices = sourceField(data, "prices", "list", "The market data source");
      // The answer is statistics computed from the series (crypto-markets-kit
      // lookbackAnswer); no price, market cap or volume of the series is in it.
      const col = (rows) => (Array.isArray(rows) ? rows.map((r) => r?.[1]) : null);
      return {
        coin: id, currency, days: daysRaw, count: prices.length,
        ...lookbackAnswer(prices.map((r) => r?.[0]), prices.map((r) => r?.[1]), { caps: col(data?.market_caps), vols: col(data?.total_volumes) }),
        method: `${METHOD_SUMMARY} ${METHOD_DAILY} ${METHOD_ACTIVITY} ${METHOD_CLOSE}`,
        withdrawn: WITHDRAWN_NOTES["crypto-history"],
      };
    },
  },

  {
    route: "GET /api/crypto-trending",
    name: "Crypto trending attention board",
    slug: "crypto-trending",
    // CoinGecko (src/tools/coingecko-endpoint.js names its hosts): a sweep reads
    // its marked outage by its own read (scripts/lib/upstream-outage.js).
    upstreamHosts: CG_API_HOSTS,
    category: "data",
    price: "$0.001",
    description:
      "What the market is paying attention to, computed from the coins most searched on the market-data site in the last 24 hours (currently ~15). Per coin: its place on the list, its place by market cap with a size tier, the gap between the two, the 24h move as a band, and flags. A summary says how much of the list sits inside the 100 largest coins and whether attention is large-cap-led or small-cap-led. Computed answers, not a price feed: no price or search score is returned.",
    tags: ["crypto", "trending", "discovery", "sentiment", "attention"],
    discovery: {
      input: {},
      inputSchema: { properties: {} },
      output: {
        example: {
          count: 2,
          summary: { top100SharePct: 100, medianCapRank: 30, advancingSharePct: 50, attention: "large-cap-led" },
          coins: [
            { trendRank: 1, id: "render-token", symbol: "RNDR", name: "Render", capRank: 38, capTier: "top-50", rankGap: 37, move24h: "sharp-up", flags: ["sharp-move"] },
            { trendRank: 2, id: "sui", symbol: "SUI", name: "Sui", capRank: 22, capTier: "top-50", rankGap: 20, move24h: "flat", flags: [] },
          ],
        },
      },
    },
    handler: async () => {
      const data = await jsonGet(`${cgBase()}/search/trending`);
      const items = sourceField(data, "coins", "list", "The market data source");
      const moves = [];
      const coins = items.map((entry, idx) => {
        const c = entry?.item ?? {};
        const capRank = numOf(c.market_cap_rank);
        // The 24h USD move is read into its band and the breadth figure only.
        const ch = numOf(c.data?.price_change_percentage_24h?.usd);
        moves.push(ch);
        const move24h = moveBand(ch);
        const flags = [];
        if (capRank == null) flags.push("unranked"); else if (capRank > 250) flags.push("outside-top-250");
        if (move24h === "sharp-up" || move24h === "sharp-down") flags.push("sharp-move");
        return {
          trendRank: idx + 1,
          id: c.id ?? null,
          symbol: (c.symbol || "").toUpperCase() || null,
          name: c.name ?? null,
          capRank, capTier: capTier(capRank),
          rankGap: capRank == null ? null : capRank - (idx + 1),
          move24h, flags,
        };
      });
      const ranks = coins.map((c) => c.capRank);
      const inTop100 = ranks.filter((r) => r != null && r <= 100).length, outside = ranks.filter((r) => r == null || r > 250).length;
      const moved = moves.filter((m) => m != null);
      const summary = {
        top100SharePct: coins.length ? round((inTop100 / coins.length) * 100, 1) : null,
        medianCapRank: medianOf(ranks),
        advancingSharePct: moved.length ? round((moved.filter((m) => m > 0).length / moved.length) * 100, 1) : null,
        attention: !coins.length ? null : inTop100 * 2 >= coins.length ? "large-cap-led" : outside * 2 >= coins.length ? "small-cap-led" : "mixed",
      };
      return { count: coins.length, summary, coins, method: TRENDING_METHOD, withdrawn: TRENDING_WITHDRAWN };
    },
  },

  {
    route: "GET /api/crypto-global",
    name: "Crypto global market structure",
    slug: "crypto-global",
    // CoinGecko (src/tools/coingecko-endpoint.js names its hosts): a sweep reads
    // its marked outage by its own read (scripts/lib/upstream-outage.js).
    upstreamHosts: CG_API_HOSTS,
    category: "data",
    price: "$0.003",
    description:
      "The structure of the whole crypto market, computed here: BTC and ETH dominance, the stablecoin share, the ten largest coins' share, whole-market turnover with a band, the market cap's 24h move as a band, breadth and regime flags. Computed answers, not a price feed: no total market cap, volume or count is returned. Every figure is a share, a ratio or a band, so `currency` is echoed and changes nothing.",
    tags: ["crypto", "global", "market", "dominance", "macro", "breadth", "summary"],
    discovery: {
      input: { currency: "usd" },
      inputSchema: {
        properties: {
          currency: { type: "string", maxLength: 8, description: "Accepted and echoed (default: usd); the figures are shares, ratios and bands and do not depend on it" },
        },
      },
      output: {
        example: {
          currency: "usd",
          btcDominancePct: 54.8,
          ethDominancePct: 17.6,
          stablecoinSharePct: 7.9,
          top10CapSharePct: 88.3,
          outsideTop10SharePct: 11.7,
          turnoverPct: 3.82,
          turnoverBand: "normal",
          turnoverBasis: "whole-market",
          capMove24h: "up",
          breadth: { coinsRead: 250, advancingSharePct: 61.2, medianMove24h: "flat", hhi: 3345 },
          flags: ["btc-led"],
          updatedAt: "2026-06-20T00:30:00Z",
          ageSeconds: 95,
        },
      },
    },
    validateInput: readCryptoGlobalInput,
    handler: async (i) => {
      const { currency } = readCryptoGlobalInput(i);
      const data = await jsonGet(`${cgBase()}/global`);
      const d = data?.data;
      if (!d) throw bad("CoinGecko returned unexpected shape for /global", 502);
      // The whole-market totals in USD and the largest coins' own caps: every
      // answered figure is a share, a ratio or a band computed from them.
      const universe = await jsonGet(marketsUrl("usd"));
      if (!Array.isArray(universe)) throw bad("CoinGecko returned unexpected shape for /coins/markets", 502);
      const figs = universe.map(marketFigures);
      const total = numOf(d.total_market_cap?.usd), volume = numOf(d.total_volume?.usd);
      const capOf = (id) => figs.find((f) => f.id === id)?.cap ?? null;
      const caps = figs.map((f) => f.cap ?? 0).sort((a, b) => b - a);
      const top10 = sharePct(sum(caps.slice(0, 10)), total);
      const stable = sum(DEFAULT_STABLECOINS.map((id) => capOf(id) ?? 0));
      const ch24s = figs.map((f) => f.ch24).filter((x) => x != null);
      const advancing = ch24s.length ? round((ch24s.filter((x) => x > 0).length / ch24s.length) * 100, 1) : null;
      // A whole market never trades nothing: a volume of 0 or none is a total
      // the source does not have, so the coins read stand in for it.
      const traded = figs.filter((f) => f.cap > 0 && f.vol > 0);
      const turnoverBasis = volume > 0 && total > 0 ? "whole-market" : traded.length ? "coins-read" : null;
      const turnoverPct = turnoverBasis === "whole-market" ? sharePct(volume, total, 4)
        : turnoverBasis ? sharePct(sum(traded.map((f) => f.vol)), sum(traded.map((f) => f.cap)), 4) : null;
      const btc = sharePct(capOf("bitcoin"), total, 4);
      const flags = [];
      if (btc != null && btc >= 50) flags.push("btc-led");
      if (btc != null && btc < 40) flags.push("alt-heavy");
      if (advancing != null && advancing >= 70) flags.push("broad-advance");
      if (advancing != null && advancing <= 30) flags.push("broad-decline");
      if (turnoverBand(turnoverPct) === "heavy") flags.push("heavy-turnover");
      const at = d.updated_at ? d.updated_at * 1000 : null;
      return {
        currency,
        btcDominancePct: btc,
        ethDominancePct: sharePct(capOf("ethereum"), total, 4),
        stablecoinSharePct: stable > 0 ? sharePct(stable, total) : null,
        top10CapSharePct: top10,
        outsideTop10SharePct: top10 == null ? null : round(Math.max(0, 100 - top10), 2),
        turnoverPct, turnoverBand: turnoverBand(turnoverPct), turnoverBasis,
        capMove24h: moveBand(numOf(d.market_cap_change_percentage_24h_usd)),
        breadth: {
          coinsRead: figs.length, advancingSharePct: advancing, medianMove24h: moveBand(medianOf(ch24s)),
          hhi: total > 0 ? Math.round(sum(caps.map((c) => ((c / total) * 100) ** 2))) : null,
        },
        flags,
        updatedAt: at ? new Date(at).toISOString() : null,
        ageSeconds: at ? Math.max(0, Math.round((Date.now() - at) / 1000)) : null,
        method: GLOBAL_METHOD, withdrawn: GLOBAL_WITHDRAWN,
      };
    },
  },

  {
    route: "GET /api/stablecoin-peg",
    name: "Stablecoin peg monitor",
    slug: "stablecoin-peg",
    // CoinGecko (src/tools/coingecko-endpoint.js names its hosts): a sweep reads
    // its marked outage by its own read (scripts/lib/upstream-outage.js).
    upstreamHosts: CG_API_HOSTS,
    category: "crypto",
    price: "$0.003",
    description:
      `$1-peg deviation for top USD stablecoins (USDT, USDC, USDS, DAI, USDe, PYUSD, USDD, TUSD, FDUSD by default, or your own list): deviation in bps now and worst over 24h, share of listed market cap, and an on-peg/stressed/depegged status (within ${PEG_ON_BPS} bps, within ${PEG_STRESSED_BPS} bps, beyond); \`method\` states each formula.`,
    tags: ["crypto", "stablecoin", "peg", "usdt", "usdc", "risk", "monitoring"],
    discovery: {
      input: {},
      inputSchema: {
        properties: {
          coins: { type: "string", description: "Optional comma-separated symbols or coin ids to check instead of the default top-stablecoin set (e.g. \"USDT,USDC\"). Max 15." },
        },
      },
      output: {
        example: {
          peg: "USD $1.00",
          count: 2,
          coins: [
            { id: "tether", symbol: "USDT", name: "Tether", deviationBps: -11.32, maxDeviation24hBps: 13.26, capRank: 1, marketCapSharePct: 71.6, status: "on-peg" },
            { id: "usd-coin", symbol: "USDC", name: "USDC", deviationBps: -1.81, maxDeviation24hBps: 4.7, capRank: 2, marketCapSharePct: 28.4, status: "on-peg" },
          ],
        },
      },
    },
    validateInput: readStablecoinPegInput,
    handler: async (i) => {
      const { asked } = readStablecoinPegInput(i);
      const { known: ids } = asked === DEFAULT_STABLECOINS ? { known: asked } : await knownIdsGate("coin", asked);
      if (!ids.length) throw bad("No CoinGecko data for the requested coins - check the ids/symbols", 422);
      const url = `${cgBase()}/coins/markets?vs_currency=usd&ids=${encodeURIComponent(ids.join(","))}&order=market_cap_desc`;
      const data = await jsonGet(url);
      if (!Array.isArray(data)) throw bad("CoinGecko returned unexpected shape for /coins/markets", 502);
      if (data.length === 0) throw bad("No CoinGecko data for the requested coins - check the ids/symbols", 422);
      const bps = (p) => (typeof p === "number" ? +((p - 1) * 10000).toFixed(2) : null);
      const caps = data.map((c) => (typeof c.market_cap === "number" && c.market_cap > 0 ? c.market_cap : 0));
      const capTotal = caps.reduce((a, b) => a + b, 0);
      const capPlace = new Map([...data.keys()].filter((k) => caps[k] > 0).sort((x, y) => caps[y] - caps[x]).map((k, idx) => [k, idx + 1]));
      const coins = data.map((c, k) => {
        const dev = bps(c.current_price);
        // Worst 24h deviation from the high/low extremes. When BOTH source
        // fields are missing this is null (unknown), not 0.00 — a fabricated
        // "perfect peg" is worse than no answer. One-sided data still yields
        // the max of the available side.
        const hiDev = bps(c.high_24h);
        const loDev = bps(c.low_24h);
        const worst = hiDev == null && loDev == null ? null : Math.max(Math.abs(hiDev ?? 0), Math.abs(loDev ?? 0));
        // Fixed bands: within PEG_ON_BPS of $1 = on-peg, within
        // PEG_STRESSED_BPS = stressed, beyond = depegged.
        const status = dev == null ? "unknown" : Math.abs(dev) <= PEG_ON_BPS ? "on-peg" : Math.abs(dev) <= PEG_STRESSED_BPS ? "stressed" : "depegged";
        return {
          id: c.id,
          symbol: (c.symbol || "").toUpperCase() || null,
          name: c.name ?? null,
          deviationBps: dev,
          maxDeviation24hBps: worst == null ? null : +worst.toFixed(2),
          capRank: capPlace.get(k) ?? null,
          marketCapSharePct: caps[k] > 0 && capTotal > 0 ? +((caps[k] / capTotal) * 100).toFixed(2) : null,
          status,
        };
      });
      return { peg: "USD $1.00", count: coins.length, coins, method: STABLECOIN_PEG_METHOD };
    },
  },
];
// The CoinGecko-backed tools carry the attribution its terms require (see
// COINGECKO_ATTRIBUTION in coingecko-rate.js), in the description and as the
// `credit` field of every answer.
for (const t of CRYPTO_TOOLS) creditAnswers(attribute(t, "coingecko"), COINGECKO_CREDIT);
// Resale terms (src/resale-terms.js): crypto-price still answers a coin's
// price as the source gave it (beside the checks computed here), so it is not
// resold through a third party. Every other tool answers figures computed
// here (shares, ranks, percentiles, ratios, bands, flags, a deviation,
// look-back statistics) and none of the source's own.
/** The tools of this kit whose answers are computed here. */
export const COMPUTED_CRYPTO_SLUGS = Object.freeze(["stablecoin-peg", "crypto-history", "crypto-market", "crypto-trending", "crypto-global"]);
markResaleBarred(CRYPTO_TOOLS, ["crypto-price"], MARKET_DATA_RESALE_REASON);
markResaleComputed(CRYPTO_TOOLS, COMPUTED_CRYPTO_SLUGS);
// stablecoin-peg answers no source figure per coin (no price, 24h high or
// low, or market cap), on every surface alike, so the /ref and /aws copies
// serve the public answer as it is.

// Every handler runs under one budget (src/upstream-deadline.js).
// A call that ends in an error counts its CoinGecko reads on the unsettled
// share of the day (src/tools/coingecko-rate.js).
underBudgetAll(cgScopeAll(CRYPTO_TOOLS), PAYMENT_WINDOW_BUDGET_MS);

// Resale clearance (src/resale-terms.js): cleared for resale through a third party.
markResaleCleared(CRYPTO_TOOLS, COMPUTED_CRYPTO_SLUGS, MARKET_DATA_CLEARANCE);
