// Per-route server time, split into our own compute and upstream wait, plus
// the in-flight request list the stall log names.
//
// Every request runs inside an AsyncLocalStorage scope; a global fetch wrapper
// adds each outbound call's wall time to the scope it was made in. On finish,
// total = time to response end, upstream = summed outbound wait, compute =
// total - upstream (a floor: overlapping outbound calls make it conservative).
// Samples go into a bounded ring per route key; percentiles are computed on
// read. Route keys are catalog routes or the first two path segments, never
// a query string or a value, and are capped in number.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes } from "node:crypto";
import { registerMemoryStore } from "./memory-stores.js";
import { responseOn } from "./response-events.js";

const als = new AsyncLocalStorage();
const RING = 512;
const MAX_KEYS = 300;
const routes = new Map(); // key -> { n, total: Float64Array, upstream: Float64Array, i }
const inflight = new Map(); // id -> { key, at }
let nextId = 1;
// Response counts per minute for the last hour: all requests, 5xx, and the
// paid subset (a payment-bearing request to a priced route) with its 5xx.
// A 503 that says "not ready yet, retry" while a store or cache warms after a
// boot (markWarming) is load management, not a failure: it is counted under
// `warming`, and in neither 5xx figure within WARMING_GRACE_MS after listen,
// as a shed answer is kept out of s5xx; after that it also counts as 5xx.
const MINUTES = 60;
const minuteBuckets = Array.from({ length: MINUTES }, () => ({ at: 0, total: 0, s5xx: 0, paid: 0, paid5xx: 0, warming: 0 }));
function bucketFor(now) {
  const m = Math.floor(now / 60_000);
  const b = minuteBuckets[m % MINUTES];
  if (b.at !== m) { b.at = m; b.total = 0; b.s5xx = 0; b.paid = 0; b.paid5xx = 0; b.warming = 0; }
  return b;
}
// The warm-up exemption lasts WARMING_GRACE_MS (default 10 minutes) after
// listen (noteListening; process start until then): a store that has not
// warmed by then is broken, so its 503s still count under `warming` and
// count as 5xx again, and serving health pages on them.
const WARMING_GRACE_MS = (() => { const v = Number(process.env.WARMING_GRACE_MS); return Number.isFinite(v) && v >= 0 && String(process.env.WARMING_GRACE_MS ?? "").trim() !== "" ? v : 600_000; })();
let graceFrom = Math.floor(performance.timeOrigin);
/** The server listened at `at`: the warm-up exemption runs from here. */
export function noteListening(at = Date.now()) { graceFrom = at; }
/** Whether a warming 503 at `now` is still inside the warm-up exemption. */
export function warmingExempt(now = Date.now(), graceMs = WARMING_GRACE_MS) { return now - graceFrom < graceMs; }
export function noteResponse(status, paid, now = Date.now(), shed = false, warming = false) {
  const b = bucketFor(now);
  const readiness = warming && status === 503;
  const exempt = readiness && warmingExempt(now);
  b.total++;
  if (readiness) b.warming++;
  if (status >= 500 && !shed && !exempt) b.s5xx++;
  if (paid) { b.paid++; if (status >= 500 && !exempt) b.paid5xx++; }
}
/** Mark this answer as a readiness 503 (a store or cache still warming after
 *  a boot; the answer carries Retry-After): counted under `warming`, and not
 *  as 5xx within WARMING_GRACE_MS after listen; after that it also counts as 5xx. */
export function markWarming(res) {
  if (res && res.locals) res.locals.warming = true;
  return res;
}
/** Response counts over the last `minutes` (default 60). */
export function responseCounts(minutes = 60, now = Date.now()) {
  const m = Math.floor(now / 60_000);
  const out = { total: 0, s5xx: 0, paid: 0, paid5xx: 0, warming: 0 };
  for (const b of minuteBuckets) if (b.at > m - minutes && b.at <= m) { out.total += b.total; out.s5xx += b.s5xx; out.paid += b.paid; out.paid5xx += b.paid5xx; out.warming += b.warming; }
  return out;
}
let fetchInstalled = false;

/** The current request's scope object (null outside a request). A caller may
 *  mark it (the failure monitor reads `synthetic`); timing reads only its own field. */
export function currentRequestScope() { return als.getStore() || null; }

/** Run `fn(status, scope)` once the current request's response has ended,
 *  with its FINAL status (after any settlement turned it into a 402), or 499
 *  when the connection closed before the response finished. Registered after
 *  the response ended (a handler that outlived its buyer), it runs at once
 *  with that status. False outside a request. A throw in `fn` is swallowed:
 *  bookkeeping never fails a response. */
export function onFinalResponse(fn) {
  const store = als.getStore();
  if (!store || typeof fn !== "function") return false;
  if (store.finalStatus != null) { try { fn(store.finalStatus, store); } catch { /* bookkeeping only */ } return true; }
  (store.finalHooks ||= []).push(fn);
  return true;
}

// Catalog routes are RESERVED: they always get their own ring, so a caller
// minting arbitrary paths can fill the free slots but never push a paid route
// into "(other)".
function ringFor(key, reserved = false) {
  let r = routes.get(key);
  if (!r) {
    if (!reserved && routes.size >= MAX_KEYS) key = "(other)";
    r = routes.get(key);
    if (!r) { r = { n: 0, total: new Float64Array(RING), upstream: new Float64Array(RING), i: 0 }; routes.set(key, r); }
  }
  return r;
}

/** Record one finished request. Exported for the offline test. */
export function recordTiming(key, totalMs, upstreamMs, reserved = false) {
  const r = ringFor(key, reserved);
  r.total[r.i] = totalMs;
  r.upstream[r.i] = Math.min(upstreamMs, totalMs);
  r.i = (r.i + 1) % RING;
  r.n++;
}

/** Wrap global fetch so outbound wait is charged to the request that made it. */
export function installRequestTimingFetch() {
  if (fetchInstalled || typeof globalThis.fetch !== "function") return false;
  fetchInstalled = true;
  const orig = globalThis.fetch;
  globalThis.fetch = function timedFetch(...args) {
    const store = als.getStore();
    if (!store) return orig.apply(this, args);
    const t0 = performance.now();
    const p = orig.apply(this, args);
    const done = () => { store.upstreamMs += performance.now() - t0; };
    p.then(done, done);
    return p;
  };
  return true;
}

// A short keyed hash of the client address, so a rule can count distinct
// callers (src/unanswered-rule.js) without keeping an address. The key is the
// service's shared secret (HANGUP_FORGIVE_SALT, else POW_SECRET, else
// MPP_SECRET_KEY, the hangup and discovery digests' order), so every replica
// gives one caller the same key and a count merged across replicas still
// counts callers, not replicas. Domain-separated from those digests by its
// label. With none set the key is per process, and it says so: it ends in
// "@" and a mark of this process, so a count merged across replicas reads one
// caller seen by two processes as one (distinctCallers, src/unanswered-rule.js)
// instead of two.
let processCallerSalt = null;
function callerSalt(env = process.env) {
  const s = String(env.HANGUP_FORGIVE_SALT || env.POW_SECRET || env.MPP_SECRET_KEY || "").trim();
  if (s) return { salt: s, mark: "" };
  if (!processCallerSalt) processCallerSalt = randomBytes(16).toString("hex");
  return { salt: processCallerSalt, mark: `@${createHmac("sha256", processCallerSalt).update("caller-key-process").digest("hex").slice(0, 8)}` };
}
export function callerKeyOf(req) {
  const ip = String(req?.ip || req?.socket?.remoteAddress || "");
  if (!ip) return null;
  const { salt, mark } = callerSalt();
  return createHmac("sha256", salt).update(`caller-key|${ip}`).digest("hex").slice(0, 12) + mark;
}
/** A buyer's key for counting distinct buyers (the failure monitor's seller
 *  spread): a keyed hash of the verified payer when the request names one,
 *  else of the client address (callerKeyOf). Never an address. An EVM payer
 *  is read in one case; any other address is hashed as given. Marked with the
 *  process as a caller key is when no shared secret is set. */
export function buyerKeyOf(req, payer = null) {
  const p = typeof payer === "string" ? payer.trim() : "";
  if (!p) return callerKeyOf(req);
  const { salt, mark } = callerSalt();
  return createHmac("sha256", salt).update(`buyer-key|${/^0x[0-9a-f]{40}$/i.test(p) ? p.toLowerCase() : p}`).digest("hex").slice(0, 12) + mark;
}
/** The current request's caller key, or null outside a request. */
export function currentCallerKey() { return als.getStore()?.callerKey ?? null; }

/** Express middleware. `keyOf(req)` maps a request to its route key. */
export function requestTimingMiddleware(keyOf, isPaid = () => false) {
  return (req, res, next) => {
    // The caller key is hashed only when a rule asks for it (rare), once.
    let callerKey;
    const store = {
      upstreamMs: 0,
      get callerKey() {
        if (callerKey === undefined) { try { callerKey = callerKeyOf(req); } catch { callerKey = null; } }
        return callerKey;
      },
    };
    const t0 = performance.now();
    const id = nextId++;
    let key = "(unknown)", reserved = false;
    try {
      const k = keyOf(req);
      if (k && typeof k === "object") { key = k.key || "(unknown)"; reserved = !!k.reserved; } else key = k || "(unknown)";
    } catch { /* keep default */ }
    inflight.set(id, { key, at: Date.now() });
    let paid = false;
    try { paid = !!isPaid(req); } catch { /* keep false */ }
    const end = () => {
      const row = inflight.get(id);
      if (!inflight.delete(id)) return;
      ended.push({ key: row.key, at: row.at, endedAt: Date.now() });
      if (ended.length > ENDED_RING) ended.shift();
      recordTiming(key, performance.now() - t0, store.upstreamMs, reserved);
      noteResponse(res.headersSent ? res.statusCode : 499, paid, Date.now(), !!res.locals?.shed, !!res.locals?.warming);
      const status = res.writableFinished ? res.statusCode : 499;
      store.finalStatus = status;
      if (store.finalHooks) {
        for (const fn of store.finalHooks.splice(0)) { try { fn(status, store); } catch { /* bookkeeping only */ } }
      }
    };
    responseOn(res, "finish", end);
    responseOn(res, "close", end);
    als.run(store, next);
  };
}

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);

/** Percentiles per route: total, upstream, compute (ms). Counts only. */
export function routeTimings({ top = 40, minSamples = 1 } = {}) {
  const rows = [];
  for (const [key, r] of routes) {
    const k = Math.min(r.n, RING);
    if (k < minSamples) continue;
    const tot = Array.from(r.total.subarray(0, k)).sort((a, b) => a - b);
    const comp = Array.from(r.total.subarray(0, k), (t, j) => t - r.upstream[j]).sort((a, b) => a - b);
    const up = Array.from(r.upstream.subarray(0, k)).sort((a, b) => a - b);
    rows.push({
      route: key, count: r.n, window: k,
      totalMs: { p50: r1(pct(tot, 0.5)), p95: r1(pct(tot, 0.95)), p99: r1(pct(tot, 0.99)) },
      computeMs: { p50: r1(pct(comp, 0.5)), p95: r1(pct(comp, 0.95)), p99: r1(pct(comp, 0.99)) },
      upstreamMs: { p50: r1(pct(up, 0.5)), p95: r1(pct(up, 0.95)) },
    });
  }
  return rows.sort((a, b) => (b.computeMs.p95 ?? 0) - (a.computeMs.p95 ?? 0)).slice(0, top);
}

/** The oldest in-flight requests (route key + age), for the stall log. */
export function oldestInFlight(n = 3) {
  const now = Date.now();
  return [...inflight.values()].sort((a, b) => a.at - b.at).slice(0, n).map((x) => `${x.key} ${now - x.at}ms`);
}

// Requests that finished recently. A handler that blocks the loop in its last
// synchronous stretch has already answered by the time the lag timer fires, so
// a stall must also name the requests that ENDED inside its window.
const ENDED_RING = 64;
const ended = []; // [{ key, at, endedAt }], oldest first

/** The stall log's request list: the oldest in flight, then the longest that
 *  ended inside [fromMs, now], marked "done" with their total duration. */
export function requestsDuring(fromMs, n = 3) {
  const live = oldestInFlight(n);
  if (!Number.isFinite(fromMs)) return live;
  const done = ended.filter((x) => x.endedAt >= fromMs).sort((a, b) => (b.endedAt - b.at) - (a.endedAt - a.at)).slice(0, n).map((x) => `${x.key} ${x.endedAt - x.at}ms done`);
  return [...live, ...done];
}

export function inFlightCount() { return inflight.size; }

/** Test hook. */
export function __resetTimingForTest() { routes.clear(); inflight.clear(); ended.length = 0; for (const b of minuteBuckets) b.at = 0; }

// Operator heap read (/__operator/heap.json `stores`).
registerMemoryStore("request-timing.routes", () => routes, { note: "per-route timing rings" });
registerMemoryStore("request-timing.ended", () => ended, { note: "recently ended requests" });
