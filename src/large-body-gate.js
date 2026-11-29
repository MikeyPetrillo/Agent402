// The gate in front of the routes that take a body larger than the global
// 100 KB parser allows (image edits, vision and document judging, frame
// checks, transcriptions). Mounted before their body parsers, so it decides
// from the headers alone, before a byte of the body is read:
//
//   - a body sent with a Content-Encoding is refused (415); the parsers on
//     these routes also run with inflate off, so the decoded size of a body
//     is never more than what crossed the wire;
//   - a request without a plausible payment credential (isPaid) whose body is
//     over UNPAID_BODY_MAX_BYTES is answered without reading the body when
//     its price does not depend on the body (bodyQuoted false): the 402 it
//     gets is the one the full body would get, and the body is discarded by
//     the server as it arrives instead of being parsed;
//   - an unpaid body over that size that is parsed anyway (its price is read
//     from it) passes a per-client limiter first;
//   - every parse reserves its declared size (the route's limit when the
//     length is not declared) against one in-flight budget for the process
//     and is refused with a 503 and Retry-After when the budget is spent; the
//     reservation is released when the response finishes or the connection
//     closes. One client address holds at most maxPerClientBytes of it (by
//     default a quarter of the budget, never less than two of the largest
//     route's bodies), so a few uploads under one address cannot spend it all;
//     a parse with no plausible credential draws on a smaller unpaid share
//     (maxUnpaidBytes, an eighth of the budget, never less than the largest
//     route's body); a route may name its own unpaid pool (the connector's
//     messages, whose payment rides in the body, so every large one is
//     unpaid here) and reserve a multiple of its body size (what a parse of
//     it costs in memory, not only the bytes on the wire);
//   - an unpaid body (every body in FREE_MODE) read slower than
//     UNPAID_MIN_READ_BYTES_PER_SEC once UNPAID_READ_GRACE_MS has passed
//     gives its place up only when another caller needs it: before a
//     newcomer would be refused busy, or while the other reservations in its
//     pool (or in the whole budget) sit at or above UNPAID_READ_HIGH_WATER of
//     it (checked every second). It is then answered 408 with Retry-After, its
//     connection closed and its reservation freed. A slow sender alone under
//     those marks (a connector call carrying a photo from a phone uplink, its
//     payment in the body) is read to the end, bounded by the server's
//     requestTimeout, as is every body at or above the floor.
//
// A route matches with any sub-path under it, and any method, as the parser
// mounted with app.use on that path does.
//
// A route's own parser still enforces its limit with a 413; a body declared
// over that limit is left to it and reserves nothing.
import { NOT_CHARGED } from "./not-charged.js";
export const UNPAID_BODY_MAX_BYTES = 100 * 1024;
// The unpaid limiter server.js builds over these bodies (per client address; no
// raise once the address has paid). Read by server.js and the buying-at-volume guide.
export const UNPAID_LIMITS = Object.freeze({ PER_MIN: 60, PER_HOUR: 1200 });
export const DEFAULT_INFLIGHT_MAX_BYTES = 256 * 1024 * 1024;
// The read floor for an unpaid body: after the grace, the bytes read must keep
// up with this rate (about half a megabit a second; a 13 MB body at the floor
// takes longer than the server's request timeout, so a sender above it is
// never cut by the floor before that timeout would end it).
export const UNPAID_READ_GRACE_MS = 5000;
export const UNPAID_MIN_READ_BYTES_PER_SEC = 64 * 1024;
// The share of a pool (or of the whole budget) the other reservations must
// hold before the periodic check cuts a slow sender with no newcomer waiting.
export const UNPAID_READ_HIGH_WATER = 0.75;
const FLOOR_CHECK_MS = 1000;

export function largeBodyInflightMaxBytes(env = process.env) {
  const mb = Number(env.LARGE_BODY_INFLIGHT_MAX_MB);
  return Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : DEFAULT_INFLIGHT_MAX_BYTES;
}

/**
 * @param {object} o
 * @param {Array<[string, number, {unpaidPool?: string, reserveFactor?: number}?]>} o.routes
 *   path, its largest parser limit in bytes, and optionally the unpaid pool its
 *   unpaid parses draw on and the multiple of the body size a parse reserves
 * @param {(req) => boolean} o.isPaid         a plausible payment credential is present
 * @param {(req) => boolean} [o.bodyQuoted]   the route's price is read from its body
 * @param {boolean} [o.freeMode]              every call is served without payment
 * @param {{check: (key: string) => {limited: boolean}}} [o.unpaidLimiter]
 * @param {(req) => string} [o.clientKey]
 * @param {number} [o.maxInflightBytes]
 * @param {Record<string, number>} [o.unpaidPools]  bytes for a named unpaid pool
 * @param {() => number} [o.now]
 * @param {(req) => number} [o.bytesReadOf]   bytes read so far on the request's connection
 */
export function createLargeBodyGate({ routes, isPaid, bodyQuoted = () => false, freeMode = false, unpaidLimiter = null, clientKey = (req) => String(req.ip || ""), maxInflightBytes = DEFAULT_INFLIGHT_MAX_BYTES, maxPerClientBytes, maxUnpaidBytes, unpaidPools = {}, pushException = (req, message) => message, now = Date.now, bytesReadOf = (req) => Number(req.socket?.bytesRead) || 0, readGraceMs = UNPAID_READ_GRACE_MS, minReadBytesPerSec = UNPAID_MIN_READ_BYTES_PER_SEC }) {
  const table = routes.map(([route, limit, o = {}]) => ({ route, limit, pool: o.unpaidPool || "default", factor: Number(o.reserveFactor) > 0 ? Number(o.reserveFactor) : 1 }));
  const largestOf = (rows) => Math.max(0, ...rows.map((r) => r.limit * r.factor));
  const largest = largestOf(table);
  const perClientMax = maxPerClientBytes ?? Math.max(Math.floor(maxInflightBytes / 4), 2 * largest);
  const poolMax = new Map();
  for (const pool of new Set(table.map((r) => r.pool))) {
    const own = pool === "default" ? maxUnpaidBytes : unpaidPools[pool];
    poolMax.set(pool, own ?? Math.max(Math.floor(maxInflightBytes / 8), largestOf(table.filter((r) => r.pool === pool))));
  }
  const routeOf = (path) => {
    const p = String(path || "").toLowerCase().replace(/\/+$/, "");
    for (const r of table) if (p === r.route || p.startsWith(r.route + "/")) return r;
    return null;
  };
  let inFlight = 0;
  const poolInFlight = new Map();
  const byClient = new Map();
  // Reservations held to the read floor, and the one timer that checks them.
  const watched = new Set();
  let timer = null;
  const tooSlow = (w, at) => {
    const past = at - w.startAt - readGraceMs;
    return past > 0 && bytesReadOf(w.req) - w.startBytes < (minReadBytesPerSec * past) / 1000;
  };
  function cut(w) {
    watched.delete(w);
    w.release();
    const { req, res } = w;
    const close = () => { try { req.socket?.destroy(); } catch { /* already gone */ } };
    if (!res.headersSent) {
      res.set("Retry-After", "1");
      res.set("Connection", "close");
      res.once("finish", close);
      res.status(408).json({ error: "body-read-too-slow", retryable: true, hint: pushException(req, `The request body arrived slower than ${Math.round(minReadBytesPerSec / 1024)} KB a second, so this host stopped reading it; send it again at a steady rate. ${NOT_CHARGED}`) });
    } else close();
  }
  // Other callers' reservations press on a slow sender's place: in its pool,
  // or in the whole budget, at or above the high-water mark without its own.
  const pressed = (w) => inFlight - w.cost >= UNPAID_READ_HIGH_WATER * maxInflightBytes
    || (w.unpaid && (poolInFlight.get(w.pool) || 0) - w.cost >= UNPAID_READ_HIGH_WATER * poolMax.get(w.pool));
  // `needed`: a newcomer would otherwise be refused, so every slow sender goes.
  function checkFloor(at = now(), needed = false) {
    if (typeof at !== "number") at = now();
    for (const w of [...watched]) {
      if (w.req.complete || w.released()) { watched.delete(w); continue; }
      if (tooSlow(w, at) && (needed || pressed(w))) cut(w);
    }
    if (!watched.size && timer) { clearInterval(timer); timer = null; }
  }
  function gate(req, res, next) {
    // Every method: the parsers on these routes are mounted for any method
    // (app.use), so a body sent with GET, PUT or anything else is read by
    // them too and meets the same rules. A request with no body passes below.
    // Routing is case-insensitive and ignores a trailing slash; so is this.
    const row = routeOf(req.path);
    if (!row) return next();
    const { limit } = row;
    const enc = String(req.headers["content-encoding"] || "").trim().toLowerCase();
    if (enc && enc !== "identity") {
      return res.status(415).json({ error: "unsupported-content-encoding", hint: "Send this body uncompressed: this route does not accept a Content-Encoding." });
    }
    const lenHeader = req.headers["content-length"];
    const declared = typeof lenHeader === "string" && /^\d+$/.test(lenHeader) ? Number(lenHeader) : null;
    const hasBody = declared === null ? req.headers["transfer-encoding"] !== undefined : declared > 0;
    if (!hasBody) return next();
    const size = declared ?? limit;
    const unpaid = !freeMode && !isPaid(req);
    if (unpaid && size > UNPAID_BODY_MAX_BYTES) {
      if (!bodyQuoted(req)) {
        req.body = {};
        Object.defineProperty(req, "__bodyUnread", { value: true, enumerable: false });
        return next();
      }
      if (unpaidLimiter && unpaidLimiter.check(clientKey(req)).limited) {
        res.set("Retry-After", "60");
        return res.status(429).json({ error: "Too many unpaid requests with a body to this route from this address; send the paid call, or slow down." });
      }
    }
    if (size > limit) return next();
    const cost = Math.ceil(size * row.factor);
    const pool = row.pool;
    const who = clientKey(req);
    const fits = () => inFlight + cost <= maxInflightBytes && (byClient.get(who) || 0) + cost <= perClientMax && (!unpaid || (poolInFlight.get(pool) || 0) + cost <= poolMax.get(pool));
    // Before a newcomer is refused, a holder reading under the floor gives its place up.
    if (!fits() && watched.size) checkFloor(now(), true);
    if (!fits()) {
      res.set("Retry-After", "5");
      return res.status(503).json({ error: "busy", hint: pushException(req, `This host is reading other large request bodies right now; retry in a few seconds. ${NOT_CHARGED}`) });
    }
    inFlight += cost;
    if (unpaid) poolInFlight.set(pool, (poolInFlight.get(pool) || 0) + cost);
    byClient.set(who, (byClient.get(who) || 0) + cost);
    let released = false;
    const release = () => {
      if (released) return;
      released = true; inFlight -= cost;
      if (unpaid) poolInFlight.set(pool, (poolInFlight.get(pool) || 0) - cost);
      const left = (byClient.get(who) || 0) - cost;
      if (left > 0) byClient.set(who, left); else byClient.delete(who);
    };
    res.on("finish", release);
    res.on("close", release);
    if (freeMode || unpaid) {
      watched.add({ req, res, release, released: () => released, startAt: now(), startBytes: bytesReadOf(req), cost, pool, unpaid });
      if (!timer) { timer = setInterval(() => checkFloor(now(), false), FLOOR_CHECK_MS); timer.unref?.(); }
    }
    next();
  }
  gate.inFlightBytes = () => inFlight;
  gate.clientBytes = (key) => byClient.get(key) || 0;
  gate.unpaidBytes = (pool) => (pool === undefined ? [...poolInFlight.values()].reduce((a, b) => a + b, 0) : poolInFlight.get(pool) || 0);
  gate.checkReadFloor = checkFloor;
  gate.watchedCount = () => watched.size;
  return gate;
}

/** A body parser that leaves a body the gate chose not to read alone. */
export function unlessBodyUnread(parser) {
  return (req, res, next) => (req.__bodyUnread ? next() : parser(req, res, next));
}
