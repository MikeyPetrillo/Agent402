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
//     it costs in memory, not only the bytes on the wire). One address holds
//     at most half of an unpaid pool (never less than one of that pool's
//     largest reservations): the per-address share of the whole budget can be
//     larger than a pool, so it alone never keeps a pool shared. A route
//     whose payment rides in its body (paymentInBody: the connector) is
//     unpaid here whatever its headers carry: a credential header there pays
//     for nothing, so it never lifts a body out of its pool or the read floor;
//   - an unpaid body (every body in FREE_MODE) read slower than
//     UNPAID_MIN_READ_BYTES_PER_SEC once UNPAID_READ_GRACE_MS has passed
//     gives its place up only when another caller needs it: before a
//     newcomer would be refused busy, or while the other reservations in its
//     pool (or in the whole budget) sit at or above UNPAID_READ_HIGH_WATER of
//     it (checked every second). It is then answered 408 with Retry-After, its
//     connection closed and its reservation freed. The rate is judged per
//     address across its bodies inside REISSUE_WINDOW_MS: the grace is spent
//     once, and the time a body was held and the bytes it brought carry into
//     the address's next body (a surplus over the floor does not), so
//     reopening a slow request never renews the grace. A slow sender alone under
//     those marks (a connector call carrying a photo from a phone uplink, its
//     payment in the body) is read to the end, bounded by the server's
//     requestTimeout, as is every body at or above the floor;
//   - before a newcomer would be refused busy, a holder (any body) whose own
//     read rate cannot bring the rest of its declared size (the route's limit
//     when no length is declared) in before the server's request timeout
//     (requestTimeoutMs, from when its headers arrived) gives its place up
//     too, answered 408: that body would be ended by the timeout unserved,
//     so it holds a place nobody is served from. A sender above the floor
//     whose body finishes inside the timeout keeps its place;
//   - a body with a plausible credential header is not verified here, so the
//     header never exempts it under pressure: it meets the same read floor,
//     cut only before a newcomer would be refused busy (never by the
//     high-water check), and the per-address share of its route's pool
//     (counted apart from the unpaid totals) holds it only under pressure:
//     while the budget stays under UNPAID_READ_HIGH_WATER a buyer's second
//     large upload is admitted over its share, and when another address's
//     newcomer would otherwise be refused, the over-share body (the
//     address's newest) is the one answered busy and its place freed. A real
//     buyer sending at or above the floor's rate within its share is never cut.
//
// A route matches with any sub-path under it, and any method, as the parser
// mounted with app.use on that path does.
//
// A route's own parser still enforces its limit with a 413; a body declared
// over that limit is left to it and reserves nothing.
import { maxOf } from "./spread-safe.js";
import { NOT_CHARGED } from "./not-charged.js";
import { limiterKey } from "./rate-limit.js";
import { responseOn, responseOnce } from "./response-events.js";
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
// How long an address's read record carries into its next unpaid body.
export const REISSUE_WINDOW_MS = 30_000;
const CARRY_MAX_KEYS = 10_000;

/** The server's request timeout (httpServer.requestTimeout): a request whose
 *  body has not arrived by then is ended. One reader for server.js and the gate. */
export const DEFAULT_HTTP_REQUEST_TIMEOUT_MS = 120_000;
export function httpRequestTimeoutMs(env = process.env) {
  const ms = Number(env.HTTP_REQUEST_TIMEOUT_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_HTTP_REQUEST_TIMEOUT_MS;
}

export function largeBodyInflightMaxBytes(env = process.env) {
  const mb = Number(env.LARGE_BODY_INFLIGHT_MAX_MB);
  return Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : DEFAULT_INFLIGHT_MAX_BYTES;
}

/**
 * The gate rows of the copies of large-body routes that are left off those
 * routes' own rows because their price reads the body. Such a copy keeps the
 * global parser, so its row is the global parser's size: its body is counted
 * like any other and carries the reserve hook, so what its handler reads on
 * the caller's behalf (a picture fetched from a URL the body names) draws on
 * the one in-flight budget, as it does on the direct route.
 * `twinsOf(path)`: the copies' paths; `isBodyPriced(twin)`: priced from its body.
 */
export function bodyPricedTwinRows(routes, twinsOf, isBodyPriced, limit = UNPAID_BODY_MAX_BYTES) {
  return routes.flatMap(([path]) => twinsOf(path).filter((twin) => isBodyPriced(twin)).map((twin) => [twin, limit]));
}

/**
 * @param {object} o
 * @param {Array<[string, number, {unpaidPool?: string, reserveFactor?: number, paymentInBody?: boolean}?]>} o.routes
 *   path, its largest parser limit in bytes, and optionally the unpaid pool its
 *   unpaid parses draw on, the multiple of the body size a parse reserves, and
 *   whether its payment rides in the body (a header credential then reads unpaid)
 * @param {(req) => boolean} o.isPaid         a plausible payment credential is present
 * @param {(req) => boolean} [o.bodyQuoted]   the route's price is read from its body
 * @param {boolean} [o.freeMode]              every call is served without payment
 * @param {{check: (key: string) => {limited: boolean}}} [o.unpaidLimiter]
 * @param {(req) => string} [o.clientKey]
 * @param {number} [o.maxInflightBytes]
 * @param {Record<string, number>} [o.unpaidPools]  bytes for a named unpaid pool
 * @param {() => number} [o.now]
 * @param {(req) => number} [o.bytesReadOf]   bytes read so far on the request's connection
 * @param {number} [o.requestTimeoutMs]       the server's request timeout (httpRequestTimeoutMs)
 */
export function createLargeBodyGate({ routes, isPaid, bodyQuoted = () => false, freeMode = false, unpaidLimiter = null, clientKey = (req) => limiterKey(String(req.ip || "")), maxInflightBytes = DEFAULT_INFLIGHT_MAX_BYTES, maxPerClientBytes, maxUnpaidBytes, unpaidPools = {}, pushException = (req, message) => message, now = Date.now, bytesReadOf = (req) => Number(req.socket?.bytesRead) || 0, readGraceMs = UNPAID_READ_GRACE_MS, minReadBytesPerSec = UNPAID_MIN_READ_BYTES_PER_SEC, requestTimeoutMs = httpRequestTimeoutMs() }) {
  const table = routes.map(([route, limit, o = {}]) => ({ route, limit, pool: o.unpaidPool || "default", factor: Number(o.reserveFactor) > 0 ? Number(o.reserveFactor) : 1, paymentInBody: o.paymentInBody === true }));
  const largestOf = (rows) => Math.max(0, maxOf(rows.map((r) => r.limit * r.factor)));
  const largest = largestOf(table);
  const perClientMax = maxPerClientBytes ?? Math.max(Math.floor(maxInflightBytes / 4), 2 * largest);
  const poolMax = new Map();
  for (const pool of new Set(table.map((r) => r.pool))) {
    const own = pool === "default" ? maxUnpaidBytes : unpaidPools[pool];
    poolMax.set(pool, own ?? Math.max(Math.floor(maxInflightBytes / 8), largestOf(table.filter((r) => r.pool === pool))));
  }
  // One address's share of an unpaid pool: half of it, never less than one of
  // the pool's largest reservations (so a single body always fits).
  const poolClientMax = new Map([...poolMax].map(([pool, max]) => [pool, Math.max(largestOf(table.filter((r) => r.pool === pool)), Math.floor(max / 2))]));
  const routeOf = (path) => {
    const p = String(path || "").toLowerCase().replace(/(?<!\/)\/+$/, "");
    for (const r of table) if (p === r.route || p.startsWith(r.route + "/")) return r;
    return null;
  };
  let inFlight = 0;
  const poolInFlight = new Map();
  const byClient = new Map();
  const poolByClient = new Map(); // `${pool} ${who}` -> unpaid bytes
  const poolKey = (pool, who) => `${pool} ${who}`;
  // Reservations held to the read floor, and the one timer that checks them.
  const watched = new Set();
  let timer = null;
  // Per address: the time its unpaid bodies were held and the bytes they
  // brought (never more than the floor asked), carried into its next body.
  const carry = new Map();
  const carryOf = (who, at) => {
    const c = carry.get(who);
    if (c && at - c.lastAt > REISSUE_WINDOW_MS) { carry.delete(who); return null; }
    return c || null;
  };
  const owedBytes = (heldMs) => Math.max(0, (minReadBytesPerSec * (heldMs - readGraceMs)) / 1000);
  const heldOf = (w, at) => w.priorHeldMs + (at - w.startAt);
  const readOf = (w) => w.priorBytes + Math.max(0, bytesReadOf(w.req) - w.startBytes);
  const tooSlow = (w, at) => {
    const held = heldOf(w, at);
    return held - readGraceMs > 0 && readOf(w) < owedBytes(held);
  };
  // At its own rate since its headers arrived (past the grace), this body
  // cannot bring the rest of its size in before the request timeout ends it.
  const cannotFinish = (w, at) => {
    const own = at - w.startAt;
    if (!(own > readGraceMs) || !Number.isFinite(requestTimeoutMs)) return false;
    const got = Math.max(0, bytesReadOf(w.req) - w.startBytes);
    if (got >= w.size) return false;
    const left = w.startAt + requestTimeoutMs - at;
    return left <= 0 || (got / own) * left < w.size - got;
  };
  function noteCarry(w, at) {
    // Held until its last byte arrived (or until now, if it never did).
    const end = typeof w.doneAt === "number" ? w.doneAt : at;
    const held = heldOf(w, end);
    const read = readOf(w);
    // A body read in full at or above the floor on its own (no grace counted)
    // leaves the address in good standing: its next body starts fresh.
    const own = Math.max(0, bytesReadOf(w.req) - w.startBytes);
    if (w.req.complete && own >= (minReadBytesPerSec * (end - w.startAt)) / 1000) { carry.delete(w.who); return; }
    const prev = carryOf(w.who, at);
    if (prev && prev.heldMs > held) { prev.lastAt = at; return; }
    carry.delete(w.who);
    carry.set(w.who, { heldMs: held, bytes: Math.min(read, owedBytes(held)), lastAt: at });
    if (carry.size > CARRY_MAX_KEYS) for (const k of carry.keys()) { carry.delete(k); if (carry.size <= CARRY_MAX_KEYS) break; }
  }
  function cut(w, why = "floor") {
    watched.delete(w);
    w.release();
    const { req, res } = w;
    const close = () => { try { req.socket?.destroy(); } catch { /* already gone */ } };
    if (!res.headersSent) {
      res.set("Retry-After", "1");
      res.set("Connection", "close");
      responseOnce(res, "finish", close);
      const said = why === "timeout"
        ? `The request body is arriving too slowly to finish within this host's ${Math.round(requestTimeoutMs / 1000)} s request limit, and another caller needs its place, so this host stopped reading it; send it again at a faster rate.`
        : `The request body arrived slower than ${Math.round(minReadBytesPerSec / 1024)} KB a second, so this host stopped reading it; send it again at a steady rate.`;
      res.status(408).json({ error: "body-read-too-slow", retryable: true, hint: pushException(req, `${said} ${NOT_CHARGED}`) });
    } else close();
  }
  // A header-paid address over its pool share gives its newest over-share
  // body up to another address's newcomer: answered busy, its place freed.
  function cutOverShare(newcomer) {
    let pick = null;
    for (const w of watched) {
      if (!w.headerPaid || w.who === newcomer || w.req.complete || w.released()) continue;
      if ((poolByClient.get(poolKey(w.pool, w.who)) || 0) <= poolClientMax.get(w.pool)) continue;
      if (!pick || w.startAt >= pick.startAt) pick = w;
    }
    if (!pick) return false;
    watched.delete(pick);
    pick.release();
    const { req, res } = pick;
    const close = () => { try { req.socket?.destroy(); } catch { /* already gone */ } };
    if (!res.headersSent) {
      res.set("Retry-After", "5");
      res.set("Connection", "close");
      responseOnce(res, "finish", close);
      res.status(503).json({ error: "busy", retryable: true, hint: pushException(req, `This address is sending more large request bodies at once than its share while other callers are waiting; send this one again when another has finished. ${NOT_CHARGED}`) });
    } else close();
    return true;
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
      if (tooSlow(w, at) && (needed || (w.pressable && pressed(w)))) cut(w);
      else if (needed && cannotFinish(w, at)) cut(w, "timeout");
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
    const unpaid = !freeMode && (row.paymentInBody || !isPaid(req));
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
    const pk = poolKey(pool, who);
    // The per-address pool share holds every unpaid body always, and a
    // header-paid one under pressure only (the budget at its high-water mark);
    // the pool total holds the unpaid ones.
    const headerPaid = !freeMode && !unpaid;
    const shareOk = () => (poolByClient.get(pk) || 0) + cost <= poolClientMax.get(pool)
      || (headerPaid && inFlight + cost <= UNPAID_READ_HIGH_WATER * maxInflightBytes);
    const fits = () => inFlight + cost <= maxInflightBytes && (byClient.get(who) || 0) + cost <= perClientMax
      && shareOk()
      && (!unpaid || (poolInFlight.get(pool) || 0) + cost <= poolMax.get(pool));
    // Before a newcomer is refused, a holder reading under the floor gives its
    // place up, then another address's over-share header-paid body.
    if (!fits() && watched.size) checkFloor(now(), true);
    while (!fits() && (poolByClient.get(pk) || 0) + cost <= poolClientMax.get(pool) && cutOverShare(who)) { /* freed one */ }
    if (!fits()) {
      res.set("Retry-After", "5");
      return res.status(503).json({ error: "busy", hint: pushException(req, `This host is reading other large request bodies right now; retry in a few seconds. ${NOT_CHARGED}`) });
    }
    inFlight += cost;
    if (unpaid) poolInFlight.set(pool, (poolInFlight.get(pool) || 0) + cost);
    poolByClient.set(pk, (poolByClient.get(pk) || 0) + cost);
    byClient.set(who, (byClient.get(who) || 0) + cost);
    let released = false;
    let watch = null;
    // Bytes the handler reads on the request's behalf after its body (a
    // picture fetched from a URL the body names) draw on the same budget and
    // the same per-address share, held until this response ends. Answers false
    // when they do not fit (the caller answers busy, uncharged).
    let extra = 0;
    const reserveExtra = (bytes) => {
      const n = Math.ceil(Number(bytes) || 0);
      if (!(n > 0)) return true;
      if (released) return false;
      if (inFlight + n > maxInflightBytes || (byClient.get(who) || 0) + n > perClientMax) return false;
      inFlight += n; extra += n;
      byClient.set(who, (byClient.get(who) || 0) + n);
      return true;
    };
    Object.defineProperty(req, "__largeBodyReserve", { value: reserveExtra, enumerable: false, configurable: true });
    const release = () => {
      if (released) return;
      released = true; inFlight -= cost + extra;
      if (unpaid) poolInFlight.set(pool, (poolInFlight.get(pool) || 0) - cost);
      const pooled = (poolByClient.get(pk) || 0) - cost;
      if (pooled > 0) poolByClient.set(pk, pooled); else poolByClient.delete(pk);
      const left = (byClient.get(who) || 0) - cost - extra;
      if (left > 0) byClient.set(who, left); else byClient.delete(who);
      if (watch) noteCarry(watch, now());
    };
    responseOn(res, "finish", release);
    responseOn(res, "close", release);
    {
      // Every body is watched; a header-paid one is cut only when needed.
      const at = now();
      const prior = carryOf(who, at);
      watch = { req, res, release, released: () => released, startAt: at, startBytes: bytesReadOf(req), size, priorHeldMs: prior?.heldMs || 0, priorBytes: prior?.bytes || 0, who, cost, pool, unpaid, headerPaid, pressable: freeMode || unpaid };
      watched.add(watch);
      const w0 = watch;
      if (typeof req.once === "function") req.once("end", () => { w0.doneAt = now(); });
      if (!timer) { timer = setInterval(() => checkFloor(now(), false), FLOOR_CHECK_MS); timer.unref?.(); }
    }
    next();
  }
  gate.inFlightBytes = () => inFlight;
  gate.clientBytes = (key) => byClient.get(key) || 0;
  gate.poolClientBytes = (pool, key) => poolByClient.get(poolKey(pool, key)) || 0;
  gate.poolClientMax = (pool) => poolClientMax.get(pool) || 0;
  gate.unpaidBytes = (pool) => (pool === undefined ? [...poolInFlight.values()].reduce((a, b) => a + b, 0) : poolInFlight.get(pool) || 0);
  gate.checkReadFloor = checkFloor;
  gate.watchedCount = () => watched.size;
  return gate;
}

/** A body parser that leaves a body the gate chose not to read alone. */
export function unlessBodyUnread(parser) {
  return (req, res, next) => (req.__bodyUnread ? next() : parser(req, res, next));
}
