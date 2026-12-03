// The per-client budget on proof-of-work challenge issuance
// (GET /api/pow/challenge). Issuing is cheap (one HMAC, stateless), but
// unmetered issuance is needless surface; this keeps one client from
// hammering it while staying generous for real solvers.
//
// Keyed on the rate limiter's client key (limiterKey, src/rate-limit.js): an
// IPv6 address counts by its /64 and every spelling of one address is one
// key, so rotating addresses inside one host's allocation is one budget. The
// table holds at most `maxKeys` clients; past it the oldest-inserted key is
// dropped, so address rotation costs memory at a fixed ceiling.
import { limiterKey, retryAfterSecondsOf } from "./rate-limit.js";

const WINDOW_MS = 60_000;
export const POW_CHALLENGE_MAX_KEYS = 20_000;

export function createPowChallengeLimit({ perMin, maxKeys = POW_CHALLENGE_MAX_KEYS, now = Date.now } = {}) {
  const hits = new Map(); // limiter key -> number[] (timestamps, last minute)
  /** Spend one issuance for `rawKey` (a client address): { limited:false },
   *  or { limited:true, retryAfterSeconds } with nothing spent. */
  function take(rawKey) {
    const key = limiterKey(rawKey || "?");
    const t = now();
    let ts = hits.get(key);
    if (!ts) {
      while (hits.size >= maxKeys) hits.delete(hits.keys().next().value);
      hits.set(key, (ts = []));
    }
    while (ts.length && ts[0] < t - WINDOW_MS) ts.shift();
    if (ts.length >= perMin) {
      // The oldest request in the minute leaves the window first.
      return { limited: true, retryAfterSeconds: retryAfterSecondsOf((ts[ts.length - perMin] + WINDOW_MS - t) / 1000) };
    }
    ts.push(t);
    return { limited: false };
  }
  // Drop clients with no request in the last minute.
  function sweep() {
    const cutoff = now() - WINDOW_MS;
    for (const [key, ts] of hits) {
      while (ts.length && ts[0] < cutoff) ts.shift();
      if (!ts.length) hits.delete(key);
    }
  }
  return { take, sweep, size: () => hits.size, table: () => hits };
}
