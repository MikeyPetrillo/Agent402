// Databento client for the equities tools.
//
// Replaces Yahoo Finance, which we had no licence to resell: their developer
// terms forbid deriving income from the API without written permission, the
// endpoint we used was an undocumented internal one, and reaching it meant
// fetching an anti-bot "crumb" and routing around an IP block through a
// relay. Databento is a paid commercial account with a real licence to the
// access itself, so the remaining question is redistribution scope rather
// than whether we may read the data at all.
//
// ONE DATASET: DBEQ.BASIC, bars at least 24 hours old.
//
// Every read here is Databento's DBEQ.BASIC, a set of U.S. exchange venues
// (IEX, NYSE Texas, formerly NYSE Chicago, and NYSE National, as Databento
// lists its publishers), not the consolidated tape. Every answer is held to two rules:
//   * no bar whose day ended less than DELAY_HOURS (24) before the request is
//     served: a read's end is clamped to latestAvailableSession() below;
//   * every answer carries VENUE_NOTICE and consolidated: false, so a venue
//     figure never reads as a market total (volume is null; venueVolume
//     counts those venues only, and a close can differ from the official
//     consolidated close).
// No other dataset is read. The consolidated end-of-day summary dataset is a
// different license and is not read here at all, by any setting.
// The hosted service runs with STOCK_DATA_PROVIDER unset.
import { assertPublicUrl } from "./fetch-guard.js";
import { upstreamFetch, bodyUnderDeadline, isUpstreamFailure } from "../upstream-deadline.js";
import { getSharedRedisClient } from "../shared-limit.js";
import { withLoopTimeout } from "../loop-deadline.js";
import { leased } from "../state-db.js";
import { EXCHANGES, daySchedule } from "./exchange-calendars.js";

const HOST = "https://hist.databento.com/v0";
export const DATASET = "DBEQ.BASIC";
export const VENUES = "IEX, NYSE Texas (formerly NYSE Chicago), NYSE National";
/** The fixed notice every answer carries. */
export const VENUE_NOTICE = `Daily bars from Databento DBEQ.BASIC: the venues IEX, NYSE Texas (formerly NYSE Chicago) and NYSE National only, each bar at least 24 hours old. Not consolidated: volumes and prices are those venues' only, and closes can differ from the official consolidated close. Prices are unadjusted for splits and dividends. Information only, not investment advice.`;
/** What the dataset covers, as the tools report it. */
export const COVERAGE = Object.freeze({
  [DATASET]: Object.freeze({ dataset: DATASET, coverage: "venue-partial", consolidated: false, venues: VENUES }),
});
/** The datasets a read tries, in order: DBEQ.BASIC alone. */
export const datasetOrder = () => [DATASET];

// ---------------------------------------------------------- the 24 h delay
//
// An ohlcv-1d bar covers its UTC day, extended hours included, so its newest
// print can be as late as the end of that UTC day (which is after the 4:00
// p.m. ET close). A bar is served only once DELAY_HOURS have passed since the
// end of its day: day D is eligible at `now` when D + 1 day (00:00 UTC) is at
// or before now - 24 h. latestAvailableSession walks back from there over
// weekends and NYSE holidays (src/tools/exchange-calendars.js; outside that
// calendar's years, weekdays only), so the answer can name the session.
export const DELAY_HOURS = 24;
const DAY_MS = 864e5;
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
const nextIso = (iso, n = 1) => isoDay(Date.parse(iso + "T00:00:00Z") + n * DAY_MS);
function tradingDay(iso) {
  const d = daySchedule(EXCHANGES.NYSE, iso);
  if (d.covered) return d.tradingDay === true;
  const wd = new Date(iso + "T00:00:00Z").getUTCDay();
  return wd !== 0 && wd !== 6;
}
/** The newest session (YYYY-MM-DD) whose daily bar is at least DELAY_HOURS
 *  old at `now`. */
export function latestAvailableSession(now = Date.now()) {
  // Day D's bar ends at D + 1 (00:00 UTC); eligible when that is <= now - 24 h.
  let day = isoDay(now - DELAY_HOURS * 3600_000 - DAY_MS);
  for (let i = 0; i < 15 && !tradingDay(day); i++) day = nextIso(day, -1);
  return day;
}
/** The exclusive end a read may ask for at `now`: the day after the latest
 *  available session, never past `datasetEnd` (itself exclusive). */
export function delayedEnd(datasetEnd, now = Date.now()) {
  const cap = nextIso(latestAvailableSession(now));
  return datasetEnd && datasetEnd < cap ? datasetEnd : cap;
}

// Databento prices are fixed-point integers scaled by 1e9.
const PX = 1e-9;
// A query is priced by uncompressed bytes. Nothing we issue should cost more
// than a fraction of the call's price, so a malformed or over-wide range is
// refused BEFORE it is run rather than discovered on the invoice.
const DEFAULT_MAX_QUERY_USD = Number(process.env.DATABENTO_MAX_QUERY_USD || 0.0002);

const bad = (msg, code = 400) => { const e = new Error(msg); e.statusCode = code; return e; };
// A failure the dataset itself answered (an HTTP error status or no rows), as
// opposed to a transport failure: only this kind moves a read to the fallback.
const datasetFailure = (e) => Object.assign(e, { datasetError: true });
const keyOf = () => (process.env.DATABENTO_API_KEY || "").trim();
export const databentoEnabled = () => !!keyOf();

function auth() {
  const k = keyOf();
  if (!k) throw bad("Market data is not available here: this tool's upstream is not configured on this server.", 503);
  return "Basic " + Buffer.from(k + ":").toString("base64");
}

// Per-call upstream bounds. A slow upstream used to surface as a bare 500
// after up to 55 s (range read 15 s + cost read 20 s + data read 20 s, and a
// timeout carried no status), which read as our defect. Each read is bounded
// tighter now, composed with the handler budget (src/upstream-deadline.js),
// and a read that outlives its cap or a dropped connection is a 503 naming
// the upstream and the step; a >= 400 cancels settlement, so nobody is
// charged for it.
// DATABENTO_{RANGE,COST,DATA}_TIMEOUT_MS override a cap (tests drive each read
// to its deadline without waiting the production cap out).
const capMs = (name, dflt) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : dflt; };
export const DATABENTO_TIMEOUTS_MS = { range: capMs("DATABENTO_RANGE_TIMEOUT_MS", 6_000), cost: capMs("DATABENTO_COST_TIMEOUT_MS", 5_000), data: capMs("DATABENTO_DATA_TIMEOUT_MS", 12_000) };
// The ctx object is kept so the body read runs under the same deadline:
// upstreamFetch bounds headers AND body with one signal, and a body that
// stalls past it rejects with a bare TimeoutError ("The operation was aborted
// due to timeout"), which carries no status and used to surface as a 500.
// bodyUnderDeadline maps that abort to the same 503 as a header timeout.
async function readUnderDeadline(url, init, timeoutMs, step, { tag = "[databento]" } = {}) {
  const ctx = { label: "Market data upstream", step, timeoutMs, tag };
  const res = await upstreamFetch(url, init, ctx);
  return { res, body: (read) => bodyUnderDeadline(read(res), ctx) };
}

// The SSRF check resolves the host through DNS. HOST is a constant (never a
// caller's input), so one check per window is the same guarantee as one per
// read, without a resolver round trip on every request path.
const HOST_CHECK_MS = 10 * 60_000;
let hostCheckedAt = 0;
async function checkHost(url) {
  if (Date.now() - hostCheckedAt < HOST_CHECK_MS) return;
  await assertPublicUrl(url, { ownUpstream: true });
  hostCheckedAt = Date.now();
}

// ---------------------------------------------------------- shared copy
//
// Every replica used to hold its own bars cache, session boundary and quote
// price audit, so each warmed its own copy and every local miss paid the
// upstream, which on a slow evening answers a one-symbol read in seconds.
// With REDIS_URL set, a local miss reads the shared copy first and an
// upstream read writes it back, so a read made by one replica serves the
// others. What is shared is exactly what a fresh read of the same key
// returns (end-of-day bars keyed on dataset, symbol, schema and a range whose
// end is the dataset's own end; the boundary with the time it was confirmed;
// the audit of one dataset and session), so the answer does not change by
// replica. Every command is bounded by SHARED_DEADLINE_MS; one that does not
// answer, a payload that does not parse, or no Redis at all is a miss and
// the local path runs as before. Nothing is ever served from the shared copy
// that a local read would refuse.
const SHARED_PREFIX = () => String(process.env.DATABENTO_SHARED_PREFIX || "databento:v1:");
export const SHARED_DEADLINE_MS = capMs("DATABENTO_SHARED_DEADLINE_MS", 250);
/** Bars and audits outlive a session by a margin; the key itself changes
 *  when a new session lands, so the TTL only reclaims space. */
export const SHARED_BARS_TTL_S = 36 * 3600;
const SHARED_RANGE_TTL_S = 2 * 3600;
const sharedCounts = { hits: 0, misses: 0, writes: 0, errors: 0 };
const sharedPending = new Set();
// Loop time (src/loop-deadline.js): a shared answer that landed while the
// loop was held is read, not counted as a miss.
function within(p) {
  return withLoopTimeout(p, SHARED_DEADLINE_MS, () => new Error(`no answer in ${SHARED_DEADLINE_MS} ms`));
}
async function sharedClient() {
  try { return await within(getSharedRedisClient()); } catch { return null; }
}
async function sharedGet(key) {
  const c = await sharedClient();
  if (!c) return null;
  try {
    const raw = await within(c.get(SHARED_PREFIX() + key));
    if (raw == null) { sharedCounts.misses++; return null; }
    return JSON.parse(raw);
  } catch { sharedCounts.errors++; return null; }
}
/** Write-behind: never awaited on a request path. */
function sharedSet(key, value, ttlS) {
  const p = (async () => {
    const c = await sharedClient();
    if (!c) return;
    try { await within(c.set(SHARED_PREFIX() + key, JSON.stringify(value), { EX: ttlS })); sharedCounts.writes++; }
    catch { sharedCounts.errors++; }
  })();
  sharedPending.add(p);
  p.finally(() => sharedPending.delete(p));
  return p;
}
/** Test hook: resolves once every write-behind started so far has landed. */
export async function __sharedWritesSettled() { await Promise.allSettled([...sharedPending]); }
export function sharedCacheCounts() { return { ...sharedCounts }; }
const validBars = (v) => v && typeof v.fetchedAt === "string" && Array.isArray(v.bars) && v.bars.length > 0
  && v.bars.every((b) => b && typeof b.day === "string" && Number.isFinite(b.close) && Number.isFinite(b.high) && Number.isFinite(b.low) && Number.isFinite(b.open));

async function post(path, params, timeoutMs = DATABENTO_TIMEOUTS_MS.data) {
  const url = `${HOST}/${path}`;
  // With no key the answer is "not configured" before any name lookup.
  const authorization = auth();
  await checkHost(url);
  const { res, body } = await readUnderDeadline(url, {
    method: "POST",
    headers: { authorization, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  }, timeoutMs, path.replace(/^.*\./, "").replace(/_/g, " "));
  const text = await body((r) => r.text());
  if (!res.ok) {
    // Their 4xx bodies name the cause (unknown symbol, range past the data).
    // Relay the CLASS, never the raw body: it can carry query details.
    // An unknown symbol is the caller's input: no fallback read for it.
    if (res.status === 422 && /symbol/i.test(text)) throw bad("No market data for that symbol. US equities only - indices, FX and crypto are not covered.");
    if (res.status === 422) throw datasetFailure(bad("That date range is outside the available data."));
    if (res.status === 401 || res.status === 403) throw Object.assign(datasetFailure(bad("Market data upstream rejected our credentials.", 503)), { upstreamStatus: res.status });
    throw Object.assign(datasetFailure(bad(`Market data upstream returned ${res.status}.`, 502)), { upstreamStatus: res.status });
  }
  return text;
}

async function get(path, params) {
  const url = `${HOST}/${path}?${new URLSearchParams(params)}`;
  const authorization = auth();
  await checkHost(url);
  // The range read logs its own line: its deadline is our 6 s read, and the
  // answer is then usually served from the cached range (availableEndInfo).
  let read;
  try {
    read = await readUnderDeadline(url, { headers: { authorization } }, DATABENTO_TIMEOUTS_MS.range, "dataset range", { tag: null });
  } catch (e) {
    const s = Math.max(1, Math.round(DATABENTO_TIMEOUTS_MS.range / 1000));
    console.warn(`[databento] dataset range (${params?.dataset || "?"}): ${e?.upstreamFailure === "unreachable" ? "the host could not be reached from here" : `our ${s} s read passed with no answer`}`);
    throw e;
  }
  const { res, body } = read;
  if (!res.ok) throw Object.assign(datasetFailure(bad(`Market data upstream returned ${res.status}.`, 502)), { upstreamStatus: res.status });
  const text = await body((r) => r.text());
  try { return JSON.parse(text); } catch { throw datasetFailure(bad("Market data upstream returned an unreadable range answer.", 502)); }
}

/** Last session the dataset actually holds. Asking for "today" 422s on a
 *  weekend or whenever the feed lags, so every range is bounded by this.
 *
 *  Off the request path once warm: the quote warmer below re-reads it on a
 *  timer while there is demand, and a request serves the last confirmed value
 *  with its age (availableEndInfo). A request reads it inline only when there
 *  is no value yet or the last one is older than DATABENTO_RANGE_MAX_AGE_MS
 *  (the warmer was idle). Concurrent reads share one upstream call.
 *
 *  LAST GOOD RANGE. A refresh that times out or errors does not fail the call
 *  while the last confirmed end is younger than DATABENTO_RANGE_STALE_MAX_MS
 *  (default 24 h): the call is answered on that end, with its real
 *  confirmation time (checkedAt, ageMs) and stale: true. This is the safe
 *  direction by construction: the end only ever bounds a read from above
 *  (quoteWindow, stock-history's span), the end of a dataset only moves
 *  forward, and every answer's asOf is the last bar's own day, so an older
 *  end can make an answer omit the newest session but never claim a session
 *  the dataset does not hold. Past the hard limit, or with no confirmed end
 *  at all, the call fails as before. Between RANGE_REFRESH_MS and the max
 *  age, a request with no warmer running starts one background refresh
 *  (shared with any concurrent read, at most one attempt per
 *  DATABENTO_RANGE_RETRY_MS) and answers on the value it has. */
const envMs = (name, dflt) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : dflt; };
export const RANGE_REFRESH_MS = envMs("DATABENTO_RANGE_REFRESH_MS", 15 * 60_000);
const rangeMaxAgeMs = () => envMs("DATABENTO_RANGE_MAX_AGE_MS", 60 * 60_000);
const rangeStaleMaxMs = () => envMs("DATABENTO_RANGE_STALE_MAX_MS", 24 * 3600_000);
const rangeRetryMs = () => envMs("DATABENTO_RANGE_RETRY_MS", 30_000);
let rangeState = { end: null, at: 0, dataset: null };
let rangeInflight = null;
let rangeRefreshAttemptAt = 0;
let staleWarnAt = 0;
const rangeStats = { staleServed: 0, refreshFailures: 0, backgroundRefreshes: 0 };
// Every read here is the daily-bar schema, and its end trails the dataset's
// own end whenever another schema (instrument definitions, statistics) runs
// ahead of the last settled session, as over a weekend: bounding a read by the
// dataset's end then asks for days the bars do not have yet, and both datasets
// refuse it. The bar schema's own end is the boundary when the answer has one.
export const BAR_SCHEMA = "ohlcv-1d";
export function rangeEndOf(r) {
  return String(r?.schema?.[BAR_SCHEMA]?.end ?? r?.end ?? r?.end_date ?? "").slice(0, 10);
}
async function readRangeOf(dataset) {
  const r = await get("metadata.get_dataset_range", { dataset });
  const end = rangeEndOf(r);
  if (!end) throw datasetFailure(bad("Market data upstream did not report its available range.", 502));
  return end;
}
// The primary's range, or the fallback's when the primary answers with an
// error. A read that then asks the primary past its own end gets a 422 and
// falls back to the dataset the end came from.
function readRange() {
  if (!rangeInflight) {
    rangeInflight = (async () => {
      const dataset = DATASET;
      const end = await readRangeOf(dataset);
      rangeState = { end, at: Date.now(), dataset };
      sharedSet("range", rangeState, SHARED_RANGE_TTL_S);
      return end;
    })().finally(() => { rangeInflight = null; });
  }
  return rangeInflight;
}
/** Adopt the boundary another replica confirmed, when it is younger than
 *  `maxAgeMs` and newer than ours. Its confirmation time is kept, so the age
 *  an answer reports is the real one. */
async function adoptSharedRange(maxAgeMs) {
  const s = await sharedGet("range");
  const ok = s && typeof s.end === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s.end) && Number.isFinite(s.at)
    && datasetOrder().includes(s.dataset) && Date.now() - s.at < maxAgeMs && s.at > rangeState.at;
  if (!ok) return false;
  sharedCounts.hits++;
  rangeState = { end: s.end, at: s.at, dataset: s.dataset };
  return true;
}
/** `demand: false` (the self-check) reads the range without counting as a
 *  buyer's demand, so it never keeps the warmer awake. */
const cachedRange = (extra) => ({ end: rangeState.end, checkedAt: new Date(rangeState.at).toISOString(), ageMs: Date.now() - rangeState.at, cached: true, ...extra });
/** Background refresh off the request path: never awaited, never throws. */
function refreshRangeInBackground() {
  if (rangeInflight || Date.now() - rangeRefreshAttemptAt < rangeRetryMs()) return;
  rangeRefreshAttemptAt = Date.now();
  rangeStats.backgroundRefreshes++;
  readRange().catch(() => { rangeStats.refreshFailures++; });
}
export async function availableEndInfo({ demand = true } = {}) {
  if (demand) lastDemandAt = Date.now();
  const age = Date.now() - rangeState.at;
  if (rangeState.end && age < rangeMaxAgeMs()) {
    // The warmer, when running, refreshes on its own timer.
    if (age >= RANGE_REFRESH_MS && !warm.started) refreshRangeInBackground();
    return cachedRange();
  }
  // Stale here: another replica's warmer may have confirmed it since.
  if (await adoptSharedRange(rangeMaxAgeMs())) return cachedRange();
  try {
    const end = await readRange();
    return { end, checkedAt: new Date(rangeState.at).toISOString(), ageMs: 0, cached: false };
  } catch (e) {
    rangeRefreshAttemptAt = Date.now();
    rangeStats.refreshFailures++;
    // The last good end, ours or another replica's, inside the hard limit.
    await adoptSharedRange(rangeStaleMaxMs());
    if (!rangeState.end || !(Date.now() - rangeState.at < rangeStaleMaxMs())) throw e;
    rangeStats.staleServed++;
    if (Date.now() - staleWarnAt > 60_000) {
      staleWarnAt = Date.now();
      const why = e?.upstreamFailure === "unreachable" ? "host unreachable from here" : e?.upstreamFailure ? `our ${Math.max(1, Math.round(DATABENTO_TIMEOUTS_MS.range / 1000))} s read passed` : `HTTP ${e?.upstreamStatus || e?.statusCode || "error"}`;
      console.warn(`[databento] range refresh failed (${why}); answering on the last confirmed end (${Math.round((Date.now() - rangeState.at) / 60_000)} min old)`);
    }
    return cachedRange({ stale: true });
  }
}
export async function availableEnd(opts) { return (await availableEndInfo(opts)).end; }

/** Price the query first and refuse anything unexpectedly large. */
async function priceOf(params) {
  return Number(await post("metadata.get_cost", { ...params, mode: "historical" }, DATABENTO_TIMEOUTS_MS.cost));
}
async function assertAffordable(params, maxUsd = DEFAULT_MAX_QUERY_USD) {
  try {
    const usd = await priceOf(params);
    if (Number.isFinite(usd) && usd > maxUsd) {
      throw bad(`That request is wider than this endpoint serves. Narrow the range.`);
    }
  } catch (e) {
    if (e?.statusCode === 400) throw e;      // our own refusal, keep it
    /* pricing unavailable is not a reason to fail the call */
  }
}

// Daily bars are end-of-day data: for a given symbol and range they cannot
// change until the dataset's available end advances, and every caller bounds
// `end` by availableEnd(), so the range is part of the key and a new session
// is a new key. A repeat of a symbol inside the session answers from memory
// with no upstream read at all, and says so (cached, fetchedAt). Concurrent
// first reads of one key share one upstream read. Errors are never cached; a
// bounded map drops the oldest entry past BARS_CACHE_MAX.
const BARS_CACHE_MAX = 2_000;
const barsCache = new Map(); // key -> { bars (frozen rows), fetchedAt }
const barsInflight = new Map(); // key -> promise of { bars, fetchedAt }
let barsCacheMax = BARS_CACHE_MAX;
/** Test hook: shrink (or reset) the bars cache bound; clears the cache. */
export function __setBarsCacheMax(n) { barsCacheMax = Number.isInteger(n) && n > 0 ? n : BARS_CACHE_MAX; barsCache.clear(); }
export function barsCacheSize() { return barsCache.size; }

// THE PRICE CHECK ON A QUOTE. metadata.get_cost is a spend guard: it prices a
// query and refuses to answer one wider than DEFAULT_MAX_QUERY_USD, so a
// malformed or over-wide range is caught rather than sold at a loss. On the
// request path it runs before the data read, so a refused query is never read;
// what it costs is a second upstream call on every first read of a symbol, and
// its own latency, ahead of the read.
//
// A quote's read is bounded BY CONSTRUCTION: one symbol, the daily schema, and
// a fixed lookback of QUOTE_LOOKBACK_DAYS calendar days, so its size (records
// = days x venues) does not depend on the caller. For exactly that shape the
// price is checked off the request path instead: the warmer prices the
// canonical quote query (a liquid symbol, the full lookback, the upper bound
// for the shape) once per session, and a quote read skips the inline check
// only when that audit ran for the read's own session and came back within the
// bound; before the first audit, with the warmer off, or after an audit that
// threw or answered no number (retried on the next tick), it is priced inline.
// If an audit ever comes back over the bound, the latch below puts the price
// check back on every quote read, inline, as before. Every other shape
// (stock-history, any wider range) keeps the inline check unchanged.
export const QUOTE_LOOKBACK_DAYS = 10;
const QUOTE_AUDIT_SYMBOL = "AAPL";
let quotePriceInline = false;     // latched true by a failed audit
let quotePriceAudit = { end: null, at: 0, ok: null, dataset: null };
export function quoteWindow(end) {
  return { start: new Date(new Date(end) - QUOTE_LOOKBACK_DAYS * 864e5).toISOString().slice(0, 10), end };
}
function isQuoteShape(params) {
  if (params.schema !== "ohlcv-1d" || String(params.symbols).includes(",")) return false;
  const span = (new Date(params.end) - new Date(params.start)) / 864e5;
  return Number.isFinite(span) && span >= 0 && span <= QUOTE_LOOKBACK_DAYS;
}

export async function dailyBars(opts) { return (await dailyBarsRead(opts)).bars; }

const barsKey = (p) => `${p.dataset}|${p.symbols}|${p.schema}|${p.start}|${p.end}`;

/** Bars plus where they came from: { bars, cached, fetchedAt, dataset }.
 *  One dataset (DATASET); `end` is exclusive and is clamped to the 24-hour
 *  delay (delayedEnd), and a bar past the latest available session is never
 *  returned. A refusal of our own (the price bound), an unknown symbol and a
 *  transport failure are answered as they are. */
export async function dailyBarsRead({ symbol, start, end, maxUsd, lastGoodOk = false, now = Date.now() }) {
  const dataset = DATASET;
  const latest = latestAvailableSession(now);
  const e = delayedEnd(end, now);
  const s = start && start < e ? start : nextIso(e, -1);
  const held = (r) => ({ ...r, bars: r.bars.filter((b) => b.day <= latest) });
  try {
    return held(await dailyBarsOf(dataset, { symbol, start: s, end: e, maxUsd }));
  } catch (err) {
    if (lastGoodOk && !err.datasetError && isUpstreamFailure(err)) {
      const copy = lastGoodQuoteBars({ symbol, start: s, end: e });
      if (copy) return held(copy);
    }
    throw err;
  }
}

// LAST GOOD QUOTE. A quote read (stock-quote passes lastGoodOk; the
// window must be the quote's own) whose upstream did not answer (a
// deadline or a dropped connection, not a refusal) is answered from the
// newest bars this process holds for the symbol, read inside
// DATABENTO_QUOTE_STALE_MAX_MS (default 24 h). The bars are end-of-day, so
// the copy is at most a session behind what the read asked for; the answer
// says so in fields: stale: true, its own fetchedAt, and asOf is the last
// bar's day as on every answer. Any other shape (a history range) fails as
// before.
const quoteStaleMaxMs = () => envMs("DATABENTO_QUOTE_STALE_MAX_MS", 24 * 3600_000);
function lastGoodQuoteBars({ symbol, start, end }) {
  const sym = String(symbol).toUpperCase();
  if (start !== quoteWindow(end).start) return null;
  let best = null, bestDataset = null;
  for (const [key, entry] of barsCache) {
    const [dataset, symbols, schema, kStart, kEnd] = key.split("|");
    if (symbols !== sym || schema !== BAR_SCHEMA || kEnd > end || kStart !== quoteWindow(kEnd).start) continue;
    if (!best || entry.fetchedAt > best.fetchedAt) { best = entry; bestDataset = dataset; }
  }
  if (!best || !(Date.now() - Date.parse(best.fetchedAt) < quoteStaleMaxMs())) return null;
  return { bars: best.bars.map((b) => ({ ...b })), cached: true, stale: true, fetchedAt: best.fetchedAt, dataset: bestDataset };
}

async function dailyBarsOf(dataset, { symbol, start, end, maxUsd }) {
  const params = { dataset, symbols: String(symbol).toUpperCase(), schema: BAR_SCHEMA, start, end };
  const key = barsKey(params);
  const hit = barsCache.get(key);
  if (hit) {
    // Refresh recency so a symbol polled daily is never the oldest entry.
    barsCache.delete(key); barsCache.set(key, hit);
    return { bars: hit.bars.map((b) => ({ ...b })), cached: true, fetchedAt: hit.fetchedAt, dataset };
  }
  // One promise per key covers the shared read and the upstream read, so
  // concurrent first reads still make at most one of each.
  let p = barsInflight.get(key);
  if (!p) {
    p = loadBars(params, key, maxUsd).finally(() => barsInflight.delete(key));
    barsInflight.set(key, p);
  }
  const r = await p;
  return { bars: r.bars.map((b) => ({ ...b })), cached: r.shared === true, fetchedAt: r.fetchedAt, dataset };
}

function putLocal(key, entry) {
  barsCache.set(key, entry);
  while (barsCache.size > barsCacheMax) barsCache.delete(barsCache.keys().next().value);
}
/** The shared copy of `key` into the local cache, or null. */
async function adoptSharedBars(key) {
  const v = await sharedGet(`bars:${key}`);
  if (!validBars(v)) return null;
  sharedCounts.hits++;
  const entry = { bars: v.bars.map((b) => Object.freeze({ ...b })), fetchedAt: v.fetchedAt };
  putLocal(key, entry);
  return entry;
}
async function loadBars(params, key, maxUsd) {
  const shared = await adoptSharedBars(key);
  if (shared) return { ...shared, shared: true };
  const entry = await readBars(params, key, maxUsd);
  sharedSet(`bars:${key}`, entry, SHARED_BARS_TTL_S);
  return entry;
}

/** Whether a read of `params` is priced on the request path: always, except
 *  a quote-shaped read of a session whose audit came back within the bound
 *  (an audit that has not run, threw, or answered no number leaves it on). */
export function readPricesInline(params, maxUsd) {
  const audited = quotePriceAudit.ok === true && quotePriceAudit.end === params.end && quotePriceAudit.dataset === params.dataset;
  return quotePriceInline || !audited || !isQuoteShape(params) || (maxUsd !== undefined && maxUsd < DEFAULT_MAX_QUERY_USD);
}

async function readBars(params, key, maxUsd) {
  // The price check, when it is on the request path, runs BEFORE the data
  // read: a query it refuses is never read (nor paid for upstream). Pricing
  // that is unavailable does not fail the call (assertAffordable).
  // A quote-shaped read whose session this process has not seen audited
  // asks the shared copy first: the replica that warmed may have audited it.
  if (readPricesInline(params, maxUsd) && !quotePriceInline && isQuoteShape(params)) await adoptSharedAudit(params.dataset, params.end);
  if (readPricesInline(params, maxUsd)) await assertAffordable(params, maxUsd);
  const text = await post("timeseries.get_range", { ...params, encoding: "json" });
  let rows;
  try { rows = text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); }
  catch { throw datasetFailure(bad("Market data upstream returned an unreadable answer.", 502)); }
  if (!rows.length) throw datasetFailure(bad("No market data for that symbol in that range. US equities only."));
  // A consolidated dataset's volume is the market total, so it is also
  // returned as `volume`; a venue-partial one carries volume: null, never
  // its partial sum under that name.
  const total = COVERAGE[params.dataset]?.consolidated === true;
  const bars = consolidate(rows).map((b) => ({ ...b, volume: total ? b.venueVolume : null }));
  const entry = { bars: bars.map((b) => Object.freeze({ ...b })), fetchedAt: new Date().toISOString() };
  putLocal(key, entry);
  return entry;
}

// ---------------------------------------------------------------- warmer
//
// Keeps the request path free of upstream reads for the symbols buyers
// actually ask for. While there is demand (a stock request inside
// DATABENTO_WARM_IDLE_MS), a timer re-reads the available end every
// RANGE_REFRESH_MS; when the end advances to a new session it prices the
// canonical quote query once (above) and pre-reads the top
// DATABENTO_WARM_TOP_N symbols by recent paid requests for the new session.
// It starts at boot (never from inside a request), only with a key configured
// and DATABENTO_WARM not "off"; with no demand it makes no call at all beyond
// the boot read of the range and the session's one price check.
//
// THE BOUND. Every background call counts against
// DATABENTO_BACKGROUND_DAILY_MAX_CALLS per UTC day (default 150: 96 range
// reads at a 15-minute refresh, one price check and the top-N pre-reads per
// session, with room). Past it the warmer stops for the day and a request
// falls back to reading inline, exactly as before the warmer existed. The
// symbols come only from successful paid quote requests (stock-quote is
// wallet-only; the free tier never reaches this kit).
const warm = { timer: null, started: false, lastTickAt: 0, lastWarmedEnd: null, day: null, calls: 0, ceilingHitDay: null, prefetched: 0, adopted: 0, leaseSkips: 0 };
let lastDemandAt = 0;
const popularity = new Map(); // symbol -> { hits, lastAt }
const POPULARITY_MAX = 500;
const warmTopN = () => { const n = Number(process.env.DATABENTO_WARM_TOP_N); return Number.isInteger(n) && n >= 0 ? Math.min(n, 100) : 10; };
const warmWindowMs = () => envMs("DATABENTO_WARM_WINDOW_MS", 3 * 864e5);
const warmIdleMs = () => envMs("DATABENTO_WARM_IDLE_MS", 6 * 3600_000);
export const backgroundDailyMax = () => {
  const raw = String(process.env.DATABENTO_BACKGROUND_DAILY_MAX_CALLS ?? "").trim();
  const n = Number(raw);
  // A malformed value falls back to the default, never to unbounded.
  return raw !== "" && Number.isInteger(n) && n >= 0 ? n : 150;
};

function spendBackground() {
  const day = new Date().toISOString().slice(0, 10);
  if (warm.day !== day) { warm.day = day; warm.calls = 0; }
  if (warm.calls + 1 > backgroundDailyMax()) {
    if (warm.ceilingHitDay !== day) { warm.ceilingHitDay = day; console.warn(`[databento] quote warmer reached its daily ceiling (${backgroundDailyMax()} background calls); requests read inline until the next UTC day`); }
    return false;
  }
  warm.calls++;
  return true;
}

/** A successful paid quote of `symbol`: feeds the warmer's top-N list. */
export function noteQuoteSymbol(symbol) {
  const s = String(symbol || "").toUpperCase();
  if (!s) return;
  const now = Date.now();
  lastDemandAt = now;
  const row = popularity.get(s) || { hits: 0, lastAt: 0 };
  row.hits++; row.lastAt = now;
  popularity.delete(s); popularity.set(s, row);
  while (popularity.size > POPULARITY_MAX) popularity.delete(popularity.keys().next().value);
}
export function warmSymbols(n = warmTopN()) {
  const since = Date.now() - warmWindowMs();
  return [...popularity.entries()].filter(([, r]) => r.lastAt >= since)
    .sort((a, b) => b[1].hits - a[1].hits || b[1].lastAt - a[1].lastAt).slice(0, n).map(([s]) => s);
}

// THE AUDIT ACROSS REPLICAS. An audit is a fact about one dataset and one
// session, not about the process that ran it, so it is shared on the same
// match the local check uses (dataset and session end): the replica that
// runs the warmer's tick writes it, and any other replica adopts it on its
// own tick or on the first quote read of that session, so it does not price
// every quote inline while another replica holds the warmer. An audit over
// the bound is shared too, and adopting it latches the inline check here as
// it does on the replica that ran it. Without Redis each replica still runs
// its own tick (the lease only keeps two ticks from overlapping), so each
// audits for itself as before.
const auditKey = (dataset, end) => `audit:${dataset}:${end}`;
async function adoptSharedAudit(dataset, end) {
  if (quotePriceAudit.ok !== null && quotePriceAudit.end === end && quotePriceAudit.dataset === dataset) return true;
  const v = await sharedGet(auditKey(dataset, end));
  if (!v || typeof v.ok !== "boolean") return false;
  sharedCounts.hits++;
  quotePriceAudit = { end, at: Number(v.at) || Date.now(), ok: v.ok, dataset };
  if (!v.ok && !quotePriceInline) {
    quotePriceInline = true;
    console.warn("[databento] a shared audit priced the quote-shaped query over its bound; the price check is back on every quote read");
  }
  return true;
}

async function auditQuotePrice(end) {
  const dataset = datasetOrder()[0];
  if (quotePriceAudit.end === end && quotePriceAudit.dataset === dataset) return;
  if (await adoptSharedAudit(dataset, end)) return;
  if (!spendBackground()) return;
  quotePriceAudit = { end, at: Date.now(), ok: null, dataset };
  try {
    const usd = await priceOf({ dataset, symbols: QUOTE_AUDIT_SYMBOL, schema: BAR_SCHEMA, ...quoteWindow(end) });
    // No number: the session is not audited, and the next tick tries again.
    if (!Number.isFinite(usd)) { quotePriceAudit.end = null; return; }
    quotePriceAudit.ok = usd <= DEFAULT_MAX_QUERY_USD;
    sharedSet(auditKey(dataset, end), { ok: quotePriceAudit.ok, at: quotePriceAudit.at }, SHARED_BARS_TTL_S);
    if (!quotePriceAudit.ok && !quotePriceInline) {
      quotePriceInline = true;
      console.warn("[databento] the quote-shaped query priced over its bound; the price check is back on every quote read");
    }
  } catch { quotePriceAudit.end = null; /* pricing unavailable: quotes stay priced inline; retried on the next tick */ }
}

/** One warmer pass. Exported for tests; the timer calls it. */
export async function warmTick() {
  warm.lastTickAt = Date.now();
  if (!databentoEnabled()) return { skipped: "no-key" };
  const idle = Date.now() - lastDemandAt > warmIdleMs();
  // The boot read (no value yet) runs once without demand; after that, no
  // demand means no call.
  if (idle && (rangeState.end || warm.primed)) return { skipped: "idle" };
  // A boundary another replica confirmed inside this refresh interval is the
  // one this tick would read: adopt it and make no upstream call for it.
  let end;
  if (await adoptSharedRange(RANGE_REFRESH_MS * 0.9)) end = rangeState.end;
  else {
    if (!spendBackground()) return { skipped: "ceiling" };
    try { end = await readRange(); } catch (e) { return { skipped: "range-failed", error: String(e?.message || e).slice(0, 120) }; }
  }
  // Primed only once the boot read landed, so a failed boot read is retried
  // (recordedTick) even with no demand yet.
  warm.primed = true;
  // Every read ends at the delayed end, so the audit and the pre-reads do too.
  end = delayedEnd(end);
  // The quote shape is priced once per session, including the boot read, so
  // no quote goes unpriced past the first tick after a deploy.
  await auditQuotePrice(end);
  // The tick ends (and the lease is released) only once its shared writes
  // landed or timed out, so the next holder reads what this one wrote.
  if (idle || end === warm.lastWarmedEnd) { await __sharedWritesSettled(); return { end }; }
  warm.lastWarmedEnd = end;
  let read = 0;
  const dataset = datasetOrder()[0];
  for (const symbol of warmSymbols()) {
    const { start } = quoteWindow(end);
    const params = { dataset, symbols: symbol, schema: BAR_SCHEMA, start, end };
    if (barsCache.has(barsKey(params))) continue;
    // Read by another replica: copy it here, no upstream call.
    if (await adoptSharedBars(barsKey(params))) { warm.adopted++; continue; }
    // A pre-read priced inline is two upstream calls; both count.
    if (!spendBackground()) break;
    if (readPricesInline(params) && !spendBackground()) break;
    try { await dailyBarsRead({ symbol, start, end }); read++; warm.prefetched++; } catch { /* a failed pre-read is a cold read later */ }
  }
  await __sharedWritesSettled();
  return { end, prefetched: read };
}

// The last tick's outcome ({ end, prefetched } or { skipped: reason }), kept
// for the operator surface so a warmer that never reads says why.
// A tick whose range read failed is retried soon, backing off to the normal
// interval: a boot whose event loop is busy for a few seconds (the revenue
// snapshot) can time out the first read, and waiting a full interval left the
// boundary on the request path for 15 minutes.
//
// ONE REPLICA AT A TIME. The tick runs under a lease (src/state-db.js), so two
// replicas never run it at once; the one that holds it reads upstream and its
// reads land in the shared copy. A replica that finds the lease held retries
// shortly (the holder's tick is short), and its own tick then adopts the
// boundary, the audit and the pre-read bars from the shared copy with no
// upstream call, so it serves warm and audited too. The lease only orders
// ticks: without a state database it is the tick itself, and without Redis
// each replica's tick reads for itself, as before. Fail-open like the other
// read-only loops: its only effect is cache reads under the daily ceiling.
const WARM_RETRY_MS = envMs("DATABENTO_WARM_RETRY_MS", 30_000);
const leasedWarmTick = leased("databento-quote-warmer", { ttlMs: 10 * 60_000, failOpen: true }, () => warmTick());
async function recordedTick() {
  try { warm.lastResult = await leasedWarmTick(); }
  catch (e) { warm.lastResult = { skipped: "error", error: String(e?.message || e).slice(0, 120) }; }
  if (warm.lastResult?.skipped === "leased") warm.leaseSkips++;
  // "busy" is this process's own tick still running: no retry for that.
  const failed = warm.lastResult?.skipped === "range-failed" || warm.lastResult?.skipped === "error"
    || (warm.lastResult?.skipped === "leased" && warm.lastResult?.reason !== "busy" && warm.lastResult?.reason !== "shutdown");
  if (warm.retryTimer) { clearTimeout(warm.retryTimer); warm.retryTimer = null; }
  if (failed && warm.started) {
    warm.retryDelay = Math.min(RANGE_REFRESH_MS, warm.retryDelay ? warm.retryDelay * 2 : WARM_RETRY_MS);
    warm.retryTimer = setTimeout(() => { warm.retryTimer = null; recordedTick(); }, warm.retryDelay);
    warm.retryTimer.unref?.();
  } else warm.retryDelay = 0;
  return warm.lastResult;
}

/** Start the warmer (boot only; idempotent). Returns whether it is running. */
export function startQuoteWarmer() {
  if (warm.started) return true;
  if (!databentoEnabled() || String(process.env.DATABENTO_WARM || "").toLowerCase() === "off") return false;
  warm.started = true;
  recordedTick();
  warm.timer = setInterval(() => { recordedTick(); }, RANGE_REFRESH_MS);
  warm.timer.unref?.();
  return true;
}
export function stopQuoteWarmer() { if (warm.timer) clearInterval(warm.timer); if (warm.retryTimer) clearTimeout(warm.retryTimer); warm.timer = null; warm.retryTimer = null; warm.retryDelay = 0; warm.started = false; }

/** Counts only (no symbols: they are buyer inputs), for the operator surface. */
export function quoteWarmerStatus() {
  const day = new Date().toISOString().slice(0, 10);
  return {
    running: warm.started,
    lastTickAt: warm.lastTickAt ? new Date(warm.lastTickAt).toISOString() : null,
    range: rangeState.end ? { end: rangeState.end, dataset: rangeState.dataset, ageSec: Math.round((Date.now() - rangeState.at) / 1000) } : null,
    rangeFallback: { ...rangeStats },
    background: { day, calls: warm.day === day ? warm.calls : 0, dailyMax: backgroundDailyMax(), ceilingHit: warm.ceilingHitDay === day },
    trackedSymbols: popularity.size, topN: warmTopN(), prefetched: warm.prefetched, adoptedFromShared: warm.adopted, leaseSkips: warm.leaseSkips,
    shared: sharedCacheCounts(),
    quotePriceCheck: quotePriceInline ? "inline" : "per-session",
    quotePriceAuditOk: quotePriceAudit.ok,
    lastTick: warm.lastResult ? { skipped: warm.lastResult.skipped || null, error: warm.lastResult.error || null, prefetched: warm.lastResult.prefetched ?? null } : null,
  };
}

/** Test hook: move the last confirmed range's confirmation time back by `ms`. */
export function __ageRange(ms) { rangeState = { ...rangeState, at: rangeState.at - ms }; }
/** Test hook: forget every piece of warm state. */
export function __resetDatabentoState() {
  stopQuoteWarmer();
  rangeState = { end: null, at: 0, dataset: null }; rangeInflight = null; hostCheckedAt = 0;
  rangeRefreshAttemptAt = 0; staleWarnAt = 0; for (const k of Object.keys(rangeStats)) rangeStats[k] = 0;
  barsCache.clear(); barsInflight.clear(); popularity.clear(); lastDemandAt = 0;
  quotePriceInline = false; quotePriceAudit = { end: null, at: 0, ok: null, dataset: null };
  Object.assign(warm, { lastTickAt: 0, lastWarmedEnd: null, day: null, calls: 0, ceilingHitDay: null, prefetched: 0, adopted: 0, leaseSkips: 0, primed: false });
  for (const k of Object.keys(sharedCounts)) sharedCounts[k] = 0;
}

/** DBEQ.BASIC returns ONE BAR PER VENUE. The answer folds them: the day's
 *  high/low are the extremes across venues, volume is their sum (and is
 *  therefore venue-partial), and open/close come from the venue that traded
 *  the most that session - a thin venue's print is not the day's close. */
export function consolidate(rows) {
  const byDay = new Map();
  for (const r of rows) {
    const day = new Date(Number(r.hd.ts_event) / 1e6).toISOString().slice(0, 10);
    const g = byDay.get(day) || { day, high: -Infinity, low: Infinity, venueVolume: 0, best: null };
    g.high = Math.max(g.high, Number(r.high) * PX);
    g.low = Math.min(g.low, Number(r.low) * PX);
    g.venueVolume += Number(r.volume);
    if (!g.best || Number(r.volume) > Number(g.best.volume)) g.best = r;
    byDay.set(day, g);
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)).map((g) => ({
    day: g.day,
    open: round(Number(g.best.open) * PX), high: round(g.high),
    low: round(g.low), close: round(Number(g.best.close) * PX),
    venueVolume: g.venueVolume,
  }));
}
const round = (n) => Number(n.toFixed(4));

// ------------------------------------------------------------- adapter
//
// The stock-provider adapter (src/tools/stock-provider.js): what the stock
// tools read through STOCK_DATA_PROVIDER=databento. Each answer names the
// dataset it came from and its coverage.
/** Where an answer came from, as every answer carries it: the dataset, its
 *  venues, consolidated: false, the delay and the fixed notice. */
export function provenanceOf(dataset = DATASET) {
  const c = COVERAGE[dataset];
  return { dataset: c.dataset, coverage: c.coverage, consolidated: c.consolidated, venues: c.venues, source: "databento.com " + c.dataset, delayHours: DELAY_HOURS, notice: VENUE_NOTICE };
}
const COVERAGE_COPY = `Built from the U.S. exchange venues ${VENUES} only, not the consolidated tape: volume is null, venueVolume counts those venues only, and a close can differ from the official consolidated close. Every bar is at least ${DELAY_HOURS} hours old: a day's bar is served once ${DELAY_HOURS} hours have passed since the end of that day (UTC), so the newest bar is the latest session that old (latestAvailable), never today's or yesterday's still-fresh session. Each answer carries consolidated: false, its venues and that notice.`;
const BARS_COPY = "Each bar's high and low are the extremes across those venues, and open and close come from the venue that traded the most that session.";

async function readFor(symbol, { start, end, maxUsd, lastGoodOk = false }, range) {
  const now = Date.now();
  const read = await dailyBarsRead({ symbol, start, end, maxUsd, lastGoodOk, now });
  return {
    bars: read.bars,
    latestAvailable: latestAvailableSession(now),
    provenance: provenanceOf(read.dataset),
    cached: read.cached,
    fetchedAt: read.fetchedAt,
    rangeCheckedAt: range.checkedAt,
    ...(range.stale ? { rangeStale: true } : {}),
    ...(read.stale ? { stale: true } : {}),
  };
}

export const databentoAdapter = Object.freeze({
  name: "databento",
  describe: Object.freeze({ coverageCopy: COVERAGE_COPY, barsCopy: BARS_COPY, exampleProvenance: Object.freeze(provenanceOf(DATASET)) }),
  // A quote reads a fixed QUOTE_LOOKBACK_DAYS window ending at the delayed
  // end (the stock-provider seam never serves one: src/tools/stock-provider.js);
  // `demand: false` (the self-check) is not a buyer's demand.
  async quote(symbol, { demand = true, lastGoodOk = false } = {}) {
    const range = await availableEndInfo({ demand });
    const r = await readFor(symbol, { ...quoteWindow(delayedEnd(range.end)), lastGoodOk }, range);
    if (demand) noteQuoteSymbol(symbol);
    return r;
  },
  // N sessions span about 1.4N calendar days once weekends are counted, so
  // the lookback SCALES rather than adding a flat margin; the extra 12 days
  // covers the US market holidays plus the partial week either side.
  async dailyBars(symbol, { sessions = 30, start, end, maxUsd, demand = true } = {}) {
    const range = await availableEndInfo({ demand });
    // Never past the dataset's own end, and never inside the 24-hour delay.
    const e = delayedEnd(end && end < range.end ? end : range.end);
    const s = start || new Date(new Date(e) - (Math.ceil(sessions * 1.45) + 12) * 864e5).toISOString().slice(0, 10);
    return readFor(symbol, { start: s, end: e, maxUsd }, range);
  },
  start: () => startQuoteWarmer(),
  status: () => quoteWarmerStatus(),
});
