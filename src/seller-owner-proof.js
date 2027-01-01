// A seller reads its own reputation detail free, once it proves it controls
// its origin.
//
// The proof is the one the seller index already takes for a move between
// origins (the succession markers, src/x402-index.js readOriginMarker): a
// small JSON document the origin itself serves at a well-known path, read
// through the SSRF-guarded fetcher, never accepted from another host or, for
// a path seller, from outside its prefix. Serving a file on a host is the
// standard proof of control over that host.
//
// The document is public, so it never carries the credential itself: the
// seller picks a secret, serves its SHA-256 digest at OWNER_PROOF_PATH as
// {"reputationProof":"<64 hex>"}, and sends the secret in OWNER_PROOF_HEADER.
// Anyone can read the digest; only the one who chose the secret can present
// it, and only for the origin that serves its digest (a proof for one seller
// is never a proof for another).
//
// Bounded: a proof is read only for a seller the index holds (never an
// arbitrary host). The marker DOCUMENT is kept per seller, not per secret, and
// every digest presented is checked against the kept copy: a copy that names
// the digest passes for OK_TTL_MS, and any copy (or a failed read) answers
// every other digest for BAD_TTL_MS, so a seller is read at most once a
// minute however many secrets are tried. One read per seller is in flight at
// a time, at most MAX_READS_IN_FLIGHT reads across sellers and at most
// MAX_READS_PER_CALLER started by one caller's network (wideNetworkKey: an
// IPv6 caller is its /48, an IPv4 caller its /24, the way the allowance
// limiters count, so one party's many /64s are one caller); past either a call is answered busy, never queued.
// A /48 or a /24 each is cheap to multiply, and eight of them naming sellers
// whose origins hang held every slot, so the callers of one provider-sized
// block (providerBlockKey: an IPv6 /32, an IPv4 /16) hold at most
// MAX_READS_PER_BLOCK of the pool together; past it a call is answered as the
// full pool is. A
// read holds its slot at most MARKER_READ_TIMEOUT_MS (an origin that does not
// answer by then reads as no marker), so one caller naming sellers whose
// origins hang cannot hold the pool, and the map holds at most MAX_ENTRIES
// sellers.
import { createHash } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import { limitedWithRetryAfter, providerBlockKey, wideNetworkKey } from "./rate-limit.js";

export const OWNER_PROOF_PATH = "/.well-known/agent402-owner";
export const OWNER_PROOF_HEADER = "x-agent402-owner-proof";
export const OWNER_PROOF_FIELD = "reputationProof";
export const OWNER_DETAIL_PATH = "/api/reputation/owner";
// A secret the caller chose: long enough that its digest cannot be walked back.
const SECRET_RE = /^[A-Za-z0-9._~-]{32,200}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const OK_TTL_MS = 10 * 60_000;
const BAD_TTL_MS = 60_000;
const MAX_ENTRIES = 2000;
export const MAX_READS_IN_FLIGHT = 16;
export const MAX_READS_PER_CALLER = 2;
export const MAX_READS_PER_BLOCK = 4;
export const MARKER_READ_TIMEOUT_MS = 4_000;

/** What a seller does to read its detail free, in words (no figure). */
export const OWNER_PROOF_HOW = `Pick a secret of at least 32 letters, digits or the marks . _ ~ -, serve {"${OWNER_PROOF_FIELD}":"<the SHA-256 of the secret, in hex>"} as JSON at ${OWNER_PROOF_PATH} on the seller's own origin (under its prefix for a path seller), then call GET ${OWNER_DETAIL_PATH}?seller=<origin> with the secret in the X-Agent402-Owner-Proof header.`;

/**
 * POST of the seller status page's own form: `secret` in the body, never in the
 * address. `render({ key, proven, refused })` answers the page's HTML. The
 * same proof, limiter and bounds as the route below; never cached.
 */
export function createOwnerPageRoute({ ownerProof, limiter, sellerOf, render, notHeld }) {
  return async (req, res) => {
    const key = sellerOf(req);
    if (!key) return notHeld(req, res);
    const answer = async (status, o) => { const html = await render({ key, ...o }); return res.set("Cache-Control", "private, no-store").status(status).type("html").send(html); };
    if (limitedWithRetryAfter(res, limiter.check(req.ip || "?"))) return answer(429, { refused: "rate" });
    const v = await ownerProof.verify(key, req.body?.secret, { caller: req.ip || "?" });
    // The digest of the secret that passed (what the origin serves in public), for the weekly note's form (src/seller-weekly-note.js).
    if (v.ok) return answer(200, { proven: true, digest: digestOf(presentedSecret(req.body?.secret)) });
    const busy = v.reason === "busy" || v.reason === "caller-busy";
    if (busy) res.set("Retry-After", "5");
    return answer(busy ? 503 : 403, { refused: busy ? "busy" : v.reason });
  };
}

const BUSY = Symbol("busy");
const CALLER_BUSY = Symbol("caller-busy");

export const digestOf = (secret) => createHash("sha256").update(String(secret), "utf8").digest("hex");

/** The secret a request presents, or null when absent or malformed. */
export function presentedSecret(value) {
  const v = typeof value === "string" ? value.trim() : "";
  return SECRET_RE.test(v) ? v : null;
}

/** Does the marker document name this digest? */
export function markerNames(doc, digest) {
  const v = doc && typeof doc === "object" && !Array.isArray(doc) ? doc[OWNER_PROOF_FIELD] : null;
  const list = Array.isArray(v) ? v.slice(0, 8) : [v];
  const want = Buffer.from(digest, "hex");
  return list.some((x) => typeof x === "string" && DIGEST_RE.test(x.trim().toLowerCase()) && secretEqual(Buffer.from(x.trim().toLowerCase(), "hex"), want));
}

/**
 * @param {object} deps
 * @param {(origin:string, path:string)=>Promise<object|null>} deps.readMarker  readOriginMarker
 * @param {(key:string)=>boolean} deps.isIndexed  the index holds this seller
 */
export function createOwnerProof({ readMarker, isIndexed, now = () => Date.now(), readTimeoutMs = MARKER_READ_TIMEOUT_MS } = {}) {
  if (typeof readMarker !== "function" || typeof isIndexed !== "function") throw new Error("owner proof needs readMarker and isIndexed");
  const docs = new Map(); // seller key -> { doc, at }: the marker as last read
  const inFlight = new Map(); // seller key -> the read in flight
  const byCaller = new Map(); // caller key -> reads it started that are in flight
  const byBlock = new Map(); // provider block -> reads its callers started that are in flight (at most the pool's size in keys)
  /** One marker read, ended at readTimeoutMs (null: no marker). */
  function readBounded(key) {
    let timer;
    const cut = new Promise((resolve) => { timer = setTimeout(() => resolve(null), readTimeoutMs); timer.unref?.(); });
    return Promise.race([Promise.resolve().then(() => readMarker(key, OWNER_PROOF_PATH)).catch(() => null), cut]).finally(() => clearTimeout(timer));
  }
  /** The marker for `key`: the kept copy while it may answer this digest, else one read. */
  async function markerFor(key, digest, caller, block) {
    const held = docs.get(key);
    if (held) {
      const age = now() - held.at;
      if (age < BAD_TTL_MS || (age < OK_TTL_MS && markerNames(held.doc, digest))) return held.doc;
    }
    let run = inFlight.get(key);
    if (!run) {
      if (inFlight.size >= MAX_READS_IN_FLIGHT) return BUSY;
      const mine = byCaller.get(caller) || 0;
      if (mine >= MAX_READS_PER_CALLER) return CALLER_BUSY;
      const theirs = byBlock.get(block) || 0;
      if (theirs >= MAX_READS_PER_BLOCK) return BUSY;
      byCaller.set(caller, mine + 1);
      byBlock.set(block, theirs + 1);
      run = (async () => {
        const doc = await readBounded(key);
        docs.delete(key);
        docs.set(key, { doc, at: now() });
        while (docs.size > MAX_ENTRIES) docs.delete(docs.keys().next().value);
        return doc;
      })().finally(() => {
        inFlight.delete(key);
        const left = (byCaller.get(caller) || 1) - 1;
        if (left > 0) byCaller.set(caller, left); else byCaller.delete(caller);
        const blockLeft = (byBlock.get(block) || 1) - 1;
        if (blockLeft > 0) byBlock.set(block, blockLeft); else byBlock.delete(block);
      });
      inFlight.set(key, run);
    }
    return run;
  }
  /** { ok: true } when `key`'s origin serves the digest of `secret`; else { ok: false, reason }. */
  async function verify(key, secret, { caller = "?" } = {}) {
    const s = presentedSecret(secret);
    if (!s) return { ok: false, reason: "malformed" };
    if (!key || !isIndexed(key)) return { ok: false, reason: "not-indexed" };
    const digest = digestOf(s);
    const doc = await markerFor(key, digest, wideNetworkKey(String(caller || "?")), providerBlockKey(String(caller || "?")));
    if (doc === BUSY) return { ok: false, reason: "busy" };
    if (doc === CALLER_BUSY) return { ok: false, reason: "caller-busy" };
    return markerNames(doc, digest) ? { ok: true } : { ok: false, reason: "not-served" };
  }
  return { verify, size: () => docs.size, reading: () => inFlight.size, readingFor: (caller) => byCaller.get(wideNetworkKey(String(caller || "?"))) || 0 };
}

/**
 * GET OWNER_DETAIL_PATH?seller=: the seller-reputation detail, free to a caller
 * whose secret's digest the seller's origin serves (`detail(key)`, a value or a
 * promise of one); 403 with the steps and the
 * paid route to anyone else. Never cached, varies on the proof header.
 */
export function createOwnerDetailRoute({ ownerProof, baseUrl, limiter, resolveKey, readiness, detail, markWarming = (res) => res, redact = (t) => t }) {
  return async (req, res) => {
    res.set("Cache-Control", "private, no-store").vary(OWNER_PROOF_HEADER);
    const raw = typeof req.query?.seller === "string" ? req.query.seller.trim() : "";
    if (!raw) return res.status(400).json({ error: "name one seller: ?seller=<host or origin>", how: OWNER_PROOF_HOW });
    if (raw.length > 512) return res.status(400).json({ error: "seller is at most 512 characters" });
    if (limitedWithRetryAfter(res, limiter.check(req.ip || "?"))) return res.status(429).json({ error: "rate limit: owner detail reads per caller", retryAfterSeconds: Number(res.getHeader("Retry-After")) || 60 });
    const key = resolveKey(raw);
    if (!key) {
      const r = readiness();
      if (!r.ready) return markWarming(res).status(503).set("Retry-After", String(r.retryAfterSeconds)).json({ error: `the seller index is still loading on this server (${r.state}); retry in ${r.retryAfterSeconds}s`, retryAfterSeconds: r.retryAfterSeconds });
      return res.status(404).json({ error: "seller not found in the index", seller: raw.slice(0, 253) });
    }
    const presented = req.headers?.[OWNER_PROOF_HEADER];
    const v = await ownerProof.verify(key, typeof presented === "string" ? presented : "", { caller: req.ip || "?" });
    if (!v.ok && v.reason === "caller-busy") return res.status(429).set("Retry-After", "5").json({ error: "this caller already has owner proofs being read; retry in 5s", retryAfterSeconds: 5 });
    if (!v.ok && v.reason === "busy") return res.status(503).set("Retry-After", "5").json({ error: "owner proofs are being read for other sellers right now; retry in 5s", retryAfterSeconds: 5 });
    if (!v.ok) {
      return res.status(403).json({
        error: v.reason === "malformed" ? "no owner proof: send the secret whose digest the seller's origin serves, in the X-Agent402-Owner-Proof header" : "the seller's origin does not serve the digest of this secret, so ownership is not proven",
        seller: key, how: OWNER_PROOF_HOW, paidDetail: `${baseUrl}/api/seller-reputation?seller=${encodeURIComponent(key)}`,
      });
    }
    try {
      return res.json({ ...await detail(key), ownerProof: { verified: true, via: "a marker the origin serves" } });
    } catch (e) {
      const status = Number(e?.statusCode) || 500;
      if (e?.retryAfter) res.set("Retry-After", String(e.retryAfter));
      return res.status(status).json({ error: status >= 500 && !e?.statusCode ? "the detail could not be built on this server; retry" : redact(String(e?.message || e)) });
    }
  };
}
