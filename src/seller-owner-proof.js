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
// arbitrary host), at most one read per seller and digest in flight, and a
// verdict is kept briefly (a pass for OK_TTL_MS, a refusal for BAD_TTL_MS) in
// a map of at most MAX_ENTRIES, so repeated calls cost the seller no reads.
import { createHash, timingSafeEqual } from "node:crypto";
import { limitedWithRetryAfter } from "./rate-limit.js";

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

/** What a seller does to read its detail free, in words (no figure). */
export const OWNER_PROOF_HOW = `Pick a secret of at least 32 letters, digits or the marks . _ ~ -, serve {"${OWNER_PROOF_FIELD}":"<the SHA-256 of the secret, in hex>"} as JSON at ${OWNER_PROOF_PATH} on the seller's own origin (under its prefix for a path seller), then call GET ${OWNER_DETAIL_PATH}?seller=<origin> with the secret in the X-Agent402-Owner-Proof header.`;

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
  return list.some((x) => typeof x === "string" && DIGEST_RE.test(x.trim().toLowerCase()) && timingSafeEqual(Buffer.from(x.trim().toLowerCase(), "hex"), want));
}

/**
 * @param {object} deps
 * @param {(origin:string, path:string)=>Promise<object|null>} deps.readMarker  readOriginMarker
 * @param {(key:string)=>boolean} deps.isIndexed  the index holds this seller
 */
export function createOwnerProof({ readMarker, isIndexed, now = () => Date.now() } = {}) {
  if (typeof readMarker !== "function" || typeof isIndexed !== "function") throw new Error("owner proof needs readMarker and isIndexed");
  const verdicts = new Map(); // `${key} ${digest}` -> { ok, at }
  const inFlight = new Map();
  /** { ok: true } when `key`'s origin serves the digest of `secret`; else { ok: false, reason }. */
  async function verify(key, secret) {
    const s = presentedSecret(secret);
    if (!s) return { ok: false, reason: "malformed" };
    if (!key || !isIndexed(key)) return { ok: false, reason: "not-indexed" };
    const digest = digestOf(s);
    const id = `${key} ${digest}`;
    const t = now();
    const held = verdicts.get(id);
    if (held && t - held.at < (held.ok ? OK_TTL_MS : BAD_TTL_MS)) return held.ok ? { ok: true } : { ok: false, reason: "not-served" };
    let run = inFlight.get(id);
    if (!run) {
      run = (async () => {
        const doc = await readMarker(key, OWNER_PROOF_PATH).catch(() => null);
        const ok = markerNames(doc, digest);
        verdicts.delete(id);
        verdicts.set(id, { ok, at: now() });
        while (verdicts.size > MAX_ENTRIES) verdicts.delete(verdicts.keys().next().value);
        return ok;
      })().finally(() => inFlight.delete(id));
      inFlight.set(id, run);
    }
    return (await run) ? { ok: true } : { ok: false, reason: "not-served" };
  }
  return { verify, size: () => verdicts.size };
}

/**
 * GET OWNER_DETAIL_PATH?seller=: the seller-reputation detail, free to a caller
 * whose secret's digest the seller's origin serves; 403 with the steps and the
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
    const v = await ownerProof.verify(key, typeof presented === "string" ? presented : "");
    if (!v.ok) {
      return res.status(403).json({
        error: v.reason === "malformed" ? "no owner proof: send the secret whose digest the seller's origin serves, in the X-Agent402-Owner-Proof header" : "the seller's origin does not serve the digest of this secret, so ownership is not proven",
        seller: key, how: OWNER_PROOF_HOW, paidDetail: `${baseUrl}/api/seller-reputation?seller=${encodeURIComponent(key)}`,
      });
    }
    try {
      return res.json({ ...detail(key), ownerProof: { verified: true, via: "a marker the origin serves" } });
    } catch (e) {
      const status = Number(e?.statusCode) || 500;
      if (e?.retryAfter) res.set("Retry-After", String(e.retryAfter));
      return res.status(status).json({ error: status >= 500 && !e?.statusCode ? "the detail could not be built on this server; retry" : redact(String(e?.message || e)) });
    }
  };
}
