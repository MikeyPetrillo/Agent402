// POST /api/solana-relay: a narrow Solana JSON-RPC relay for building an x402
// payment on Solana, so the stdio package (agent402-mcp) need not read
// Solana's public RPC, which refuses a steady stream of reads with HTTP 429.
//
// Building an x402 `exact` payment on Solana (@x402/svm ExactSvmScheme and
// ExactSvmSchemeV1, createPaymentPayload) makes exactly two reads before it
// signs, both measured with a stub RPC in scripts/test-solana-rpc-relay.js:
//   getAccountInfo [<mint>, { encoding: "base64", commitment }]  (fetchMint)
//   getLatestBlockhash [{ commitment }]                           (unless the
//     offer carries extra.recentBlockhash)
// The destination token account is derived, never read. So this relay answers
// those two and nothing else:
//   - getLatestBlockhash: params ignored; one shared answer, cached
//     BLOCKHASH_TTL_MS (10 s: a blockhash stays valid about 60 s, and the
//     package reads again when a payment is refused as expired) and
//     single-flight, so a burst makes one upstream read;
//     a failed read is remembered FAILURE_TTL_MS, so a burst while the
//     upstream fails makes one read too.
//   - getAccountInfo: only for a mint on the fixed list (the assets our own
//     Solana mainnet accepts carry, read from the scheme that builds them,
//     `solanaAcceptMints`), base64 encoding, no other option; cached
//     MINT_TTL_MS and single-flight.
// Any other method, any other address, an option that would change the
// answer, a batch of more than RELAY_BATCH_MAX calls, or a body over
// RELAY_BODY_MAX_BYTES is a JSON-RPC error. No transaction is ever sent or
// simulated here.
//
// The upstream is the server's keyed Solana RPC (`alchemySolanaRpc`,
// src/rpc-terms.js); its reads go through the global fetch, so the egress
// meter counts them against the same daily ceiling (`alchemy`,
// src/upstream-hard-caps.js) and refuses them past it. The relay also holds a
// share of that ceiling of its own (`solana-rpc-relay` in HARD_CAP_SHARES,
// SOLANA_RPC_RELAY_KEYED_DAILY_MAX, default a twentieth of it): a unit is
// taken before each upstream read and given back when the read never left
// this process; past the share no read is made and the call is answered a
// JSON-RPC error (HTTP 200) the package falls back from to its other RPC, so a
// free route never spends the ceiling paid tools need. The upstream address
// is never logged or returned: an upstream failure is answered with a fixed
// message. Free, no payment; counted per client address on its own limiter.
// Memory is bounded: one blockhash entry and one entry per listed mint.
//
// Switch: SOLANA_RPC_RELAY. On while the keyed RPC is configured
// (ALCHEMY_API_KEY); `off` turns it off. Off, the route answers 404 and the
// package builds from its other RPC.

import { alchemySolanaRpc } from "./rpc-terms.js";
import { egressCaller } from "./upstream-call-days.js";
import { hardCapNameForHost, takeHardCapShare, releaseHardCapShare, neverReachedUpstream, hardCapShareStatus } from "./upstream-hard-caps.js";

export const SOLANA_RPC_RELAY_PATH = "/api/solana-relay";
export const RELAY_BODY_MAX_BYTES = 2048;
export const RELAY_BATCH_MAX = 2;
export const BLOCKHASH_TTL_MS = 10_000;
export const RELAY_SHARE = "solana-rpc-relay";
export const MINT_TTL_MS = 6 * 60 * 60 * 1000;
export const UPSTREAM_TIMEOUT_MS = 5_000;
// A failed upstream read is remembered this long: a burst while the upstream
// fails (or refuses past its ceiling) makes one read, not one per call.
export const FAILURE_TTL_MS = 2_000;
const COMMITMENTS = new Set(["processed", "confirmed", "finalized"]);

/** The relay's setting: { on, upstreamUrl }. Never logs the address. */
export function solanaRelaySetting(env = process.env) {
  const sw = String(env.SOLANA_RPC_RELAY ?? "").trim().toLowerCase();
  const upstreamUrl = alchemySolanaRpc(env);
  if (sw === "off" || !upstreamUrl) return { on: false, upstreamUrl: null };
  return { on: true, upstreamUrl };
}

/** The mints our Solana mainnet accepts carry: the asset the same server
 *  scheme that builds our accepts (`new ExactSvmScheme()` registered in
 *  src/payments.js, priced in dollars) gives for a dollar price. */
export async function solanaAcceptMints(caip2) {
  const { ExactSvmScheme } = await import("@x402/svm/exact/server");
  const { asset } = await new ExactSvmScheme().parsePrice("$0.01", caip2);
  return asset ? [String(asset)] : [];
}

const SHARE_SPENT_TEXT = "the relay's daily read budget is spent; use another RPC";
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
const validId = (id) => id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));

/** One cached, single-flight read; a failure is remembered FAILURE_TTL_MS.
 *  `onShared()` is called for an answer that made no read of its own (the
 *  cached value, or a read already in flight). */
function cachedRead(ttlMs, read, now, onShared = () => {}) {
  let value = null, at = 0, inflight = null, failedAt = null, failure = null;
  return () => {
    if (value && now() - at < ttlMs) { onShared(); return Promise.resolve(value); }
    if (inflight) { onShared(); return inflight; }
    if (failedAt !== null && now() - failedAt < FAILURE_TTL_MS) return Promise.reject(failure || new Error("upstream"));
    inflight = (async () => {
      try {
        const v = await read();
        value = v; at = now(); failedAt = null;
        return v;
      } catch (e) {
        failedAt = now(); failure = e;
        throw e;
      } finally { inflight = null; }
    })();
    return inflight;
  };
}

/**
 * The relay. `upstreamUrl`: the keyed RPC (null = off). `mints`: the fixed
 * list. `limit(req)`: the limiter's verdict. `fetchImpl`: for tests.
 * `capName`: the capped upstream the reads count against (default: the one
 * the upstream's host belongs to; tests name it for a stub host).
 * Returns { handler, counts, status }.
 */
export function createSolanaRelay({ upstreamUrl, mints = [], limit = () => ({ limited: false }), fetchImpl = (...a) => globalThis.fetch(...a), now = Date.now, capName } = {}) {
  const listed = new Set((mints || []).map(String));
  // served: calls answered a result; cached: of those, answered with no read
  // of their own; upstreamReads: reads sent; refusedByShare: reads not made
  // because the day's share was spent; upstreamFailures: reads that failed.
  const counts = { served: 0, cached: 0, refused: 0, upstreamReads: 0, refusedByShare: 0, upstreamFailures: 0 };
  let cap = capName;
  if (cap === undefined) { try { cap = upstreamUrl ? hardCapNameForHost(new URL(upstreamUrl).host) : null; } catch { cap = null; } }

  async function upstream(method, params) {
    const takenAt = Date.now();
    if (!takeHardCapShare(RELAY_SHARE, cap, takenAt)) {
      counts.refusedByShare++;
      throw Object.assign(new Error("share"), { shareSpent: true });
    }
    counts.upstreamReads++;
    let res;
    try {
      res = await egressCaller("solana-rpc-relay", () => fetchImpl(upstreamUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      }));
    } catch (e) {
      counts.upstreamFailures++;
      if (neverReachedUpstream(e) || e?.hardCap) releaseHardCapShare(RELAY_SHARE, cap, takenAt);
      throw new Error("upstream");
    }
    let j = null;
    try { j = await res.json(); } catch { j = null; }
    if (!res.ok || !j || j.error || j.result === undefined) { counts.upstreamFailures++; throw new Error("upstream"); }
    return j.result;
  }

  const blockhash = cachedRead(BLOCKHASH_TTL_MS, async () => {
    const r = await upstream("getLatestBlockhash", [{ commitment: "confirmed" }]);
    if (!r?.value?.blockhash) throw new Error("upstream");
    return r;
  }, now, () => { counts.cached++; });
  const mintReads = new Map();
  for (const m of listed) {
    mintReads.set(m, cachedRead(MINT_TTL_MS, async () => {
      const r = await upstream("getAccountInfo", [m, { encoding: "base64", commitment: "confirmed" }]);
      if (!r?.value) throw new Error("upstream");
      return r;
    }, now, () => { counts.cached++; }));
  }

  async function answer(call) {
    if (!call || typeof call !== "object" || Array.isArray(call) || call.jsonrpc !== "2.0" || typeof call.method !== "string" || !validId(call.id ?? null)) {
      counts.refused++;
      return rpcError(validId(call?.id ?? null) ? (call?.id ?? null) : null, -32600, "invalid request");
    }
    const id = call.id ?? null;
    if (call.method === "getLatestBlockhash") {
      try { const r = await blockhash(); counts.served++; return { jsonrpc: "2.0", id, result: r }; }
      catch (e) { return rpcError(id, -32603, e?.shareSpent ? SHARE_SPENT_TEXT : "the relay could not read a blockhash now; use another RPC"); }
    }
    if (call.method === "getAccountInfo") {
      const p = Array.isArray(call.params) ? call.params : null;
      const addr = p && typeof p[0] === "string" ? p[0] : null;
      const opts = p ? p[1] : undefined;
      const optsOk = p && p.length <= 2 && opts && typeof opts === "object" && !Array.isArray(opts)
        && Object.keys(opts).every((k) => k === "encoding" || k === "commitment")
        && opts.encoding === "base64" && (opts.commitment === undefined || COMMITMENTS.has(opts.commitment));
      if (!addr || !listed.has(addr) || !optsOk) {
        counts.refused++;
        return rpcError(id, -32602, "this relay answers getAccountInfo only for the payment mints it lists, base64 encoded");
      }
      try { const r = await mintReads.get(addr)(); counts.served++; return { jsonrpc: "2.0", id, result: r }; }
      catch (e) { return rpcError(id, -32603, e?.shareSpent ? SHARE_SPENT_TEXT : "the relay could not read the mint now; use another RPC"); }
    }
    counts.refused++;
    return rpcError(id, -32601, "method not served by this relay");
  }

  function readBody(req) {
    return new Promise((resolve) => {
      const declared = Number(req.headers["content-length"]);
      if (Number.isFinite(declared) && declared > RELAY_BODY_MAX_BYTES) return resolve({ tooLarge: true });
      const chunks = [];
      let size = 0, done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      req.on("data", (c) => {
        if (done) return;
        size += c.length;
        if (size > RELAY_BODY_MAX_BYTES) { finish({ tooLarge: true }); req.resume(); return; }
        chunks.push(c);
      });
      req.on("end", () => finish({ text: Buffer.concat(chunks).toString("utf8") }));
      req.on("error", () => finish({ error: true }));
    });
  }

  async function handler(req, res) {
    res.set("Cache-Control", "no-store");
    if (!upstreamUrl) return res.status(404).json({ error: "not found" });
    const rl = limit(req);
    if (rl?.limited) {
      res.set("Retry-After", String(Math.max(1, Number(rl.retryAfterSeconds) || 60)));
      counts.refused++;
      return res.status(429).json(rpcError(null, -32005, "too many requests from this address; retry after the time in Retry-After"));
    }
    let raw;
    if (req.body !== undefined && req._body) {
      raw = { text: typeof req.body === "string" ? req.body : JSON.stringify(req.body) };
    } else {
      raw = await readBody(req);
    }
    if (raw.tooLarge || (raw.text && Buffer.byteLength(raw.text) > RELAY_BODY_MAX_BYTES)) {
      counts.refused++;
      res.set("Connection", "close");
      return res.status(413).json(rpcError(null, -32600, `request body over ${RELAY_BODY_MAX_BYTES} bytes`));
    }
    if (raw.error) return res.status(400).json(rpcError(null, -32700, "parse error"));
    let msg;
    try { msg = JSON.parse(raw.text); } catch { counts.refused++; return res.status(200).json(rpcError(null, -32700, "parse error")); }
    if (Array.isArray(msg)) {
      if (msg.length === 0 || msg.length > RELAY_BATCH_MAX) {
        counts.refused++;
        return res.status(200).json(rpcError(null, -32600, `a batch holds 1 to ${RELAY_BATCH_MAX} calls`));
      }
      return res.status(200).json(await Promise.all(msg.map(answer)));
    }
    return res.status(200).json(await answer(msg));
  }

  /** Counts only, for the operator view: this process's counts and the
   *  share's day (used, budget, refused). */
  function status() {
    let share = null;
    try { share = hardCapShareStatus()[RELAY_SHARE] || null; } catch { share = null; }
    return { on: Boolean(upstreamUrl), blockhashTtlMs: BLOCKHASH_TTL_MS, counts: { ...counts }, share };
  }

  return { handler, counts, status };
}
