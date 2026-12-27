// Pluggable stats sinks for the tollbooth, turn the in-memory counter into
// something that survives restart and aggregates across processes / isolates.
//
// A sink is just:
//   {
//     incr(field, n=1)   // fire-and-forget; sync from the gate's perspective
//     flush()            // optional, run at end of request via ctx.waitUntil
//     snapshot()         // returns the aggregated counts as { field: number, ... }
//   }
//
// Shipped sinks:
//   memorySink():                       default, in-process, zero config.
//   kvStatsSink(kv, opts), Cloudflare KV (append-only, eventually consistent).
//   httpStatsSink(url, opts), POST batched deltas to any collector.
//
// Want strong consistency on Cloudflare? Back it with a Durable Object that
// implements the same { incr, snapshot } interface and pass it as `statsSink`.

import { createAgentTally, utcDay, AGENT_FIELD_PREFIX, AGENT_TOP_N_MAX } from "./agents.js";

const KNOWN_FIELDS = ["requests", "freeAllowed", "wouldCharge", "charged", "powSolved", "x402Paid", "mppPaid", "tempoPaid", "paymentUnavailable", "outcomeUnknown", "outcomeResolved",
  "asked", "paidServed", "paymentRefused", "paymentUsedBefore", "paymentReused", "paymentNotTaken", "paymentNoAnswer", "paymentPending", "clientLeft"];

/** Every request is counted once in exactly one of these, when it is answered. */
export const REQUEST_PARTS = Object.freeze(["freeAllowed", "wouldCharge", "powSolved", "asked", "paidServed", "paymentRefused", "paymentUsedBefore", "paymentReused", "paymentNotTaken", "paymentNoAnswer", "paymentPending", "clientLeft"]);
/** The same parts as an agent's own row says them (agents.js PARTS). */
export const AGENT_PART = Object.freeze({
  freeAllowed: "freeFile", wouldCharge: "watched", powSolved: "solved", asked: "asked", paidServed: "paid",
  paymentRefused: "notServed", paymentUsedBefore: "notServed", paymentReused: "notServed", paymentNotTaken: "notServed", paymentNoAnswer: "notServed", paymentPending: "notServed", clientLeft: "notServed",
});
/** A snapshot with `uncounted`: the requests in none of the parts. They are
 *  being answered now, or were counted by a version that kept fewer parts. */
export function withUncounted(s) {
  const n = (v) => (Number(v) > 0 ? Number(v) : 0);
  return { ...s, uncounted: Math.max(0, n(s?.requests) - REQUEST_PARTS.reduce((sum, k) => sum + n(s?.[k]), 0)) };
}
const ZERO = () => Object.fromEntries(KNOWN_FIELDS.map((k) => [k, 0]));

// Filter an untrusted JSON blob (KV value or HTTP collector response) to only
// the known numeric counters. Prevents a compromised store from injecting
// arbitrary keys or non-numeric values that downstream renderers (e.g.
// dashboard.js) might treat as HTML. Defense in depth, the dashboard also
// coerces, but trim at the boundary.
const sanitize = (obj) => {
  const out = ZERO();
  if (!obj || typeof obj !== "object") return out;
  for (const k of KNOWN_FIELDS) {
    const v = Number(obj[k]);
    if (Number.isFinite(v) && v >= 0) out[k] = v;
  }
  if (typeof obj.since === "string" && obj.since.length < 64) out.since = obj.since;
  return out;
};

/** In-process counter. Synchronous; loses state on restart. */
export function memorySink(seed) {
  const c = { since: new Date().toISOString(), ...ZERO() };
  // Counts carried over from an earlier process (a stats file): numbers
  // under plain names only, and the time the counting began.
  if (seed && typeof seed === "object") {
    let n = 0;
    for (const k of Object.keys(seed)) {
      if (++n > 64) break;
      const v = Number(seed[k]);
      if (/^[A-Za-z][A-Za-z0-9]{0,39}$/.test(k) && k !== "since" && Number.isFinite(v) && v >= 0) c[k] = v;
    }
    if (typeof seed.since === "string" && seed.since.length < 64 && !Number.isNaN(Date.parse(seed.since))) c.since = seed.since;
  }
  return {
    incr(field, n = 1) { c[field] = (c[field] || 0) + n; },
    flush() { return Promise.resolve(); },
    snapshot() { return { ...c }; },
  };
}

/**
 * Cloudflare KV-backed sink. Writes are append-only delta records under
 * `tb:stats:${bucket}:*`; snapshot lists + sums them. Bounded by `ttlSeconds`.
 *
 * Pattern notes:
 *  - Cloudflare Workers don't run timers between requests. The gate calls
 *    `incr()` synchronously into an in-isolate buffer; the Worker entry must
 *    call `flush()` (typically inside `ctx.waitUntil(...)`) so the buffered
 *    delta becomes a KV write. Without that, deltas stay in isolate memory
 *    and die with the isolate.
 *  - KV has no atomic increment, so we never RMW a shared counter. Each
 *    flush writes a brand-new key (unique id + ts), concurrent isolates
 *    can't lose each other's deltas. Snapshot sums every key under the prefix.
 *  - Tradeoff: snapshot reads list+get every key, which is fine for low traffic
 *    (deltas batched per request) but expensive for very high traffic. For
 *    that, back with a Durable Object instead.
 */
export function kvStatsSink(kv, { bucket = "default", ttlSeconds = 60 * 60 * 24 * 30 } = {}) {
  const prefix = `tb:stats:${bucket}:`;
  const buf = {};
  const isDirty = () => Object.keys(buf).length > 0;
  return {
    // This sink stores the per-agent counts too (agents.js): a gate writes one
    // "agent:<kind>:<name>" field beside its counters, in the same record, and
    // snapshot() sums them into `agents` across isolates.
    agentFields: true,
    incr(field, n = 1) { buf[field] = (buf[field] || 0) + n; },
    flush() {
      if (!isDirty()) return Promise.resolve();
      const payload = { ...buf, _ts: Date.now() };
      for (const k of Object.keys(buf)) delete buf[k];
      const key = prefix + `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      return Promise.resolve(kv.put(key, JSON.stringify(payload), { expirationTtl: ttlSeconds })).catch(() => {});
    },
    async snapshot() {
      const result = ZERO();
      // Bounded and cleaned as it is summed: a record is untrusted text.
      const agents = createAgentTally();
      let oldest = Infinity;
      let cursor;
      do {
        const page = await kv.list({ prefix, cursor });
        for (const { name } of page.keys) {
          let raw;
          try { raw = await kv.get(name); } catch { continue; }
          if (!raw) continue;
          let obj; try { obj = JSON.parse(raw); } catch { continue; }
          if (typeof obj._ts === "number" && obj._ts < oldest) oldest = obj._ts;
          // Whitelist + numeric coerce: a misconfigured (or compromised) KV
          // entry can't smuggle arbitrary keys or strings into the snapshot.
          for (const k of KNOWN_FIELDS) {
            const v = Number(obj[k]);
            if (Number.isFinite(v) && v >= 0) result[k] = (result[k] || 0) + v;
          }
          for (const k of Object.keys(obj)) if (k.startsWith(AGENT_FIELD_PREFIX)) agents.addField(k, obj[k], Number.isFinite(obj._ts) && Math.abs(obj._ts) < 8e15 ? utcDay(obj._ts) : "");
        }
        cursor = page.cursor;
        if (page.list_complete || !cursor) break;
      } while (cursor);
      if (oldest !== Infinity) result.since = new Date(oldest).toISOString();
      result.agents = agents.snapshot(AGENT_TOP_N_MAX);
      return result;
    },
  };
}

/**
 * HTTP-backed sink. Batched POSTs of `{ incr: { field: n, ... }, ts }`.
 * GET on the same URL returns the aggregated snapshot, wire that up on your
 * collector (a tiny Vercel route hander, an Express app, anything).
 *
 *   incr(): buffers locally and schedules a flush via setTimeout (Node) or
 *           returns immediately on the edge (caller should invoke flush()
 *           inside ctx.waitUntil so the POST survives the response).
 *   flush(): force-send the current buffer right now (used by edge entries).
 *   snapshot(): GET the collector URL.
 *
 * Auth: pass `token` to include `Authorization: Bearer <token>`.
 *
 * Stats never fail or hold up a request. An address this sink will not or
 * cannot use (a token over plain http, no fetch) is one line in the log, and
 * the counts stay in this process's memory. A collector that does not answer
 * is left alone for 30 seconds, and what it missed is sent with the next batch.
 */
export function httpStatsSink(url, { token, batchMs = 2000, fetchImpl, allowInsecure } = {}) {
  const f = fetchImpl || globalThis.fetch;
  const unused = (why) => {
    console.error(`agent402-tollbooth: STATS ARE NOT SENT: ${why} The gate runs as before, and the counts are kept in this process's memory only.`);
    return memorySink();
  };
  if (typeof f !== "function") return unused("this runtime has no fetch (pass fetchImpl).");
  // Bearer tokens MUST NOT leak over plaintext. Require HTTPS unless the caller
  // explicitly opts in (loopback dev, in-cluster service mesh that terminates
  // TLS upstream). The token is the only thing protecting the collector from
  // forged stats batches.
  if (token) {
    let proto = "";
    try { proto = new URL(url).protocol; } catch { return unused("the stats address (TOLLBOOTH_STATS_URL) cannot be read. Write it in full, with https://."); }
    if (proto !== "https:" && !allowInsecure) {
      return unused("the stats address (TOLLBOOTH_STATS_URL) is not https, and the token is not sent over a connection anyone can read. Use https://, or pass { allowInsecure: true } on a private network you trust.");
    }
  }
  const buf = {};
  let timer = null;
  let waitUntil = 0; // no try before this, after one that got no answer
  const headers = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  async function postBuf() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (Object.keys(buf).length === 0 || Date.now() < waitUntil) return;
    const payload = { ...buf };
    for (const k of Object.keys(buf)) delete buf[k];
    try {
      await f(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ incr: payload, ts: Date.now() }),
        signal: AbortSignal.timeout(5000),
      });
      waitUntil = 0;
    } catch {
      waitUntil = Date.now() + 30_000;
      for (const [k, n] of Object.entries(payload)) buf[k] = (buf[k] || 0) + n;
    }
  }
  return {
    incr(field, n = 1) {
      buf[field] = (buf[field] || 0) + n;
      // Batched flush. setTimeout works on Node; on the edge the caller should
      // still invoke flush() inside ctx.waitUntil because timers don't fire
      // after the response is returned.
      if (!timer && typeof setTimeout === "function") timer = setTimeout(postBuf, batchMs);
    },
    flush: postBuf,
    async snapshot() {
      try {
        const r = await f(url, {
          headers: token ? { authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(5000),
        });
        if (!r.ok) return ZERO();
        // Sanitize at the trust boundary, a compromised or misconfigured
        // collector cannot inject non-numeric values or extra keys that the
        // dashboard would render as HTML.
        return sanitize(await r.json());
      } catch { return ZERO(); }
    },
  };
}
