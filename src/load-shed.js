// Admission control: paid calls first, always.
//
// Measured locally on 2026-09-25 against the production-sized index: 50
// addresses sending uncached /api/route searches pushed a steady paid-path
// probe to a 10 s median with a quarter of its calls timing out. The per-IP
// discovery limiter is right for one caller and blind to many. Node has one
// thread, so a paid call cannot preempt free work; the only lever is to refuse
// free work early and cheaply when it would crowd the thread.
//
// Two gates:
//   1. discoveryBudget: the synchronous CPU time uncached /api/find and
//      /api/route computes may spend per rolling second, across ALL callers.
//      Past it, the next uncached search answers 503 + Retry-After before it
//      computes. Cache hits never count and are never refused.
//   2. shouldShedFree(): event-loop lag (EWMA from loop-lag's ticks) or the
//      in-flight request count past a threshold sheds any request that is not
//      protected - see isProtected - with 503 + Retry-After, before parsing.
//
// Protected (never shed): /health, /health/ready, /__operator/*, the MCP connector's
// loopback replay, the Stripe webhook, every priced catalog route and the /v1
// gateway, paid or unpaid - the unpaid 402 is the first step of a purchase.

import { recentLagMs, lateTicksRecent, BOOT_STALL_MS } from "./loop-lag.js";

const BUDGET_WINDOW_MS = 1000;

// 800 ms of search per rolling second across all callers: one router query
// costs about 200 ms, so a caller that asks route and then find inside a
// second is served, while a burst past four queries a second is still shed.
// The per-client share and the in-flight cap in server.js keep one caller
// from spending the whole budget.
export function createComputeBudget({ budgetMs = Number(process.env.DISCOVERY_CPU_BUDGET_MS) || 800, windowMs = BUDGET_WINDOW_MS } = {}) {
  const samples = []; // [at, ms]
  let sum = 0;
  const prune = (now) => { while (samples.length && now - samples[0][0] > windowMs) sum -= samples.shift()[1]; };
  return {
    over(now = Date.now()) { prune(now); return sum >= budgetMs; },
    record(ms, now = Date.now()) { if (!(ms > 0)) return; prune(now); samples.push([now, ms]); sum += ms; },
    spent(now = Date.now()) { prune(now); return Math.round(sum); },
    budgetMs,
  };
}

/**
 * A share of compute that refills at a steady rate and holds up to `burstMs`
 * unspent: a caller that has been quiet may spend the whole burst at once,
 * and over any longer stretch spends no more than `ratePerSecMs` a second.
 * What a compute spends is charged after it runs, so the balance may go below
 * zero; the debt is held to one window's refill (`debtMs`), so a caller is
 * never shut out longer than that. `over()` reads true while the balance is at
 * or under zero; `retryAfterSeconds()` is how long until it is above zero.
 */
export function createTokenBudget({ ratePerSecMs, burstMs, debtMs = burstMs, maxRetrySeconds = Infinity } = {}) {
  const rate = Math.max(Number(ratePerSecMs) || 0, 1e-6) / 1000; // per ms
  const cap = Math.max(Number(burstMs) || 0, 0);
  const floor = -Math.max(Number(debtMs) || 0, 0);
  let tokens = cap;
  let at = null;
  const refill = (now) => { if (at === null) at = now; tokens = Math.min(cap, tokens + (now - at) * rate); at = now; };
  return {
    over(now = Date.now()) { refill(now); return tokens <= 0; },
    record(ms, now = Date.now()) { if (!(ms > 0)) return; refill(now); tokens = Math.max(floor, tokens - ms); },
    retryAfterSeconds(now = Date.now()) {
      refill(now);
      if (tokens > 0) return 0;
      return Math.min(maxRetrySeconds, Math.max(1, Math.ceil((-tokens + 1) / rate / 1000)));
    },
    budgetMs: cap,
  };
}

/**
 * A short wait at a shared compute budget, in place of an immediate refusal.
 *
 * The shared discovery budget is charged after a search runs and is read over
 * one rolling second, so a single caller's own first search (a few hundred
 * milliseconds on a full index) could put the budget over for the second that
 * follows, and its next search, sent at once, was answered 503: a new agent's
 * first three calls saw it on two. The budget frees within its window, so a
 * search that arrives while it is over is held here for up to `waitMs` and
 * runs as soon as the budget reads under; only one still over after the wait
 * is refused, as before. A held search costs no compute. At most `maxWaiters`
 * are held at once (the next is refused at once, as before), and each one
 * admitted after a wait charges `reserveMs` to the budget as it starts, so a
 * group of waiters is let through a few per window and never all together.
 * `waitMs` 0 turns the wait off.
 */
export function createBudgetGrace({ budget, waitMs = 1500, maxWaiters = 16, stepMs = 50, reserveMs = 200, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let waiting = 0, admittedAfterWait = 0, refused = 0;
  return {
    /** Resolves true when the search may run, false when it is refused. */
    async admit() {
      if (!budget.over(now())) return true;
      if (!(waitMs > 0) || waiting >= maxWaiters) { refused++; return false; }
      waiting++;
      const until = now() + waitMs;
      try {
        while (now() < until) {
          await sleep(Math.max(1, Math.min(stepMs, until - now())));
          if (!budget.over(now())) { budget.record(reserveMs, now()); admittedAfterWait++; return true; }
        }
        refused++;
        return false;
      } finally { waiting--; }
    },
    status() { return { waiting, admittedAfterWait, refused, waitMs, maxWaiters }; },
  };
}

const LAG_SHED_MS = Number(process.env.SHED_LAG_MS) || 250;
const INFLIGHT_SHED = Number(process.env.SHED_INFLIGHT) || 400;
const counters = { shed: 0, shedLag: 0, shedInflight: 0, discoveryBudget: 0, discoveryInflight: 0, discoveryDeadline: 0, chainSellerView: 0, shedOther: 0, since: Date.now() };

// Shed kind -> its counter. A kind not listed here counts as shedOther.
const KIND_COUNTER = {
  lag: "shedLag",
  inflight: "shedInflight",
  "discovery-budget": "discoveryBudget",
  "discovery-inflight": "discoveryInflight",
  // A discovery compute that passed its deadline: the slot was released and the
  // caller refused, so it is a shed with its own count (server.js, serveCachedDiscovery).
  "discovery-deadline": "discoveryDeadline",
  // A chain market ?seller= view whose build the build cap refused (server.js).
  "chain-seller-view": "chainSellerView",
};
// Counters of FREE work refused by its own bound (the discovery gates and the
// seller-view build cap) while the shared gate let it through: those bounds
// trip on a burst of free requests alone, whatever paid traffic is doing.
// Everything else (lag, in-flight, and any kind not named here) is shedding
// by the shared gate, which means the serving path itself was strained.
export const FREE_SHED_COUNTERS = ["discoveryBudget", "discoveryInflight", "discoveryDeadline", "chainSellerView"];

/** Why free traffic should be refused right now, or null. */
// Lag sheds only while the loop is SATURATED: the smoothed lag is high AND at
// least 3 of the last 4 ticks ran late. A single freeze (a GC pause, one slow
// build, the boot stall after a deploy) is one late tick, and the requests
// that queued behind it are served, not refused - on 2026-09-25 a one-off
// stall refused a /revenue refresh because the old test read only the most
// recent tick, which is the stall itself for every request queued behind it.
// Boot runs several blocking steps back to back (x402 init, warm starts), and
// a new container keeps stalling on its own boot work for well past its first
// request (index warm-up, lazy loads): lag shedding on lag alone in that
// window refused ordinary page reads. So during the warm-up a saturated loop
// sheds only while requests are also backed up (WARMUP_LAG_INFLIGHT in
// flight): boot work saturates the loop with few requests waiting, a flood
// saturates it with many. The in-flight ceiling applies from the start.
// The warm-up is five minutes from process start, the time the loop monitor
// also counts as a boot (src/loop-lag.js BOOT_STALL_MS). It was 60 s, and a
// deploy's readiness holds traffic back for 40 to 50 s of that
// (src/health-ready.js), so it ended seconds after the first visitor came while
// the index warmed for minutes more, when pages that render in milliseconds
// would still be refused.
const STARTED_AT = Date.now();
const LAG_WARMUP_MS = Number(process.env.SHED_LAG_WARMUP_MS ?? BOOT_STALL_MS);
const WARMUP_LAG_INFLIGHT = Number(process.env.SHED_WARMUP_LAG_INFLIGHT) || Math.max(1, Math.round(INFLIGHT_SHED / 4));
const LATE_TICKS_TO_SHED = 3;
/** Whether the event loop is held most of the time, whatever is shed for it. */
export function loopSaturated({ lagMs = recentLagMs(), lateTicks = lateTicksRecent(LAG_SHED_MS / 2) } = {}) {
  return lagMs >= LAG_SHED_MS && lateTicks >= LATE_TICKS_TO_SHED;
}
export function shouldShedFree({ inFlight = 0, lagMs = recentLagMs(), lateTicks = lateTicksRecent(LAG_SHED_MS / 2), now = Date.now() } = {}) {
  if (String(process.env.LOAD_SHED || "").toLowerCase() === "off") return null;
  const saturated = loopSaturated({ lagMs, lateTicks });
  if (saturated && (now - STARTED_AT >= LAG_WARMUP_MS || inFlight >= WARMUP_LAG_INFLIGHT)) return "lag";
  if (inFlight >= INFLIGHT_SHED) return "inflight";
  return null;
}

export function noteShed(kind) {
  counters.shed++;
  const c = Object.prototype.hasOwnProperty.call(KIND_COUNTER, kind) ? KIND_COUNTER[kind] : "shedOther";
  counters[c]++;
}

/** Counts only, for /__operator/perf.json and the heartbeat. `free` and
 *  `serving` split `shed` by FREE_SHED_COUNTERS; they always sum to it. */
export function shedStatus() {
  const free = FREE_SHED_COUNTERS.reduce((n, k) => n + counters[k], 0);
  return { ...counters, free, serving: counters.shed - free, lagShedMs: LAG_SHED_MS, inFlightShed: INFLIGHT_SHED, warmupLagInFlight: WARMUP_LAG_INFLIGHT };
}

/** The serving-health words for shedding. `shedding` (degrades) when the
 *  shared gate's sheds (lag, in-flight, any unlisted kind) pass the hourly
 *  threshold; `free-shedding` (informational, does not degrade) when free work
 *  refused by its own bound passes it. Paid routes are never shed (the gate
 *  protects them), and their errors and the loop's lag have reasons of their own. */
export function shedVerdict(status, threshold, now = Date.now()) {
  const reasons = [], info = [];
  if (!status || now - status.since >= 3600_000) return { reasons, info };
  const free = Number.isFinite(status.free) ? status.free : FREE_SHED_COUNTERS.reduce((n, k) => n + (Number(status[k]) || 0), 0);
  const serving = Number.isFinite(status.serving) ? status.serving : (Number(status.shed) || 0) - free;
  if (serving > threshold) reasons.push("shedding");
  if (free > threshold) info.push("free-shedding");
  return { reasons, info };
}

/** `extra` (optional) adds fields to the body, such as a `reason` naming which
 *  bound refused the call; the error text and Retry-After stay the same. */
/** The shed answer's sentence: a sweep tells this server's shed answer from an upstream 503 by it (scripts/lib/shed-answer.js). */
export const SHED_ERROR = "The server is busy; free and discovery requests are paused briefly so paid calls keep flowing.";

// The page a browser's page load is shed with (server.js registers it: the
// site's error page with SHED_ERROR and a way to try again). Unset, every
// shed answer is the JSON body.
let shedPage = null;
export function setShedPage(fn) { shedPage = typeof fn === "function" ? fn : null; }

/** True when a shed request is a browser loading a page: a GET or HEAD that
 *  is a top-level navigation (Sec-Fetch-Mode navigate, Sec-Fetch-Dest
 *  document), or whose Accept ranks text/html above application/json. An
 *  agent, an API client, Accept: application/json, Accept: * / * and a request
 *  with no Accept read false and keep the JSON body. */
export function wantsShedPage(req) {
  if (!req || (req.method !== "GET" && req.method !== "HEAD")) return false;
  const h = req.headers || {};
  if (String(h["sec-fetch-mode"] || "").toLowerCase() === "navigate" && String(h["sec-fetch-dest"] || "").toLowerCase() === "document") return true;
  if (!h.accept || typeof req.accepts !== "function") return false;
  try { return req.accepts(["application/json", "text/html"]) === "text/html"; } catch { return false; }
}

export function shedResponse(res, retryAfter = 2, extra = null) {
  // Marked so the 5xx-rate counts leave it out: shedding is deliberate and has its own alarm reason.
  if (res.locals) res.locals.shed = true;
  res.set("Retry-After", String(retryAfter));
  res.set("Cache-Control", "no-store");
  // The answer is chosen by these request headers, so it varies on them.
  if (typeof res.vary === "function") { res.vary("Accept"); res.vary("Sec-Fetch-Mode"); res.vary("Sec-Fetch-Dest"); }
  if (shedPage && wantsShedPage(res.req)) {
    let html = null;
    try { html = shedPage(); } catch { html = null; }
    if (typeof html === "string" && html) return res.status(503).type("html").send(html);
  }
  return res.status(503).json({
    error: SHED_ERROR,
    retryAfterSeconds: retryAfter,
    ...(extra && typeof extra === "object" ? extra : {}),
  });
}

/** Zero the counters (hourly from the server, so they read "since the last hour"). */
export function resetShedCounters() { for (const k of Object.keys(counters)) counters[k] = k === "since" ? Date.now() : 0; }
