import { pushAll } from "../spread-safe.js";
import dnsPromises, { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { buildConnector } from "undici";
import { fetchAgent } from "../fetch-dispatcher.js";
import { checkServerIdentity } from "../tls-distrust.js";
import { capByCeiling, ceilingPassed, ceilingLeftMs, assertBeforeCeiling } from "../run-ceiling.js";
// Who we say we are (src/user-agents.js, one string per component, each
// pointing at /crawler). safeFetch sends the caller-driven fetch string unless
// its caller names another (the index crawler passes its own), and
// probePublicUrl sends the probe string unless its caller names another (the
// router passes its own).
import { FETCH_UA, PROBE_UA, CRAWLER_UA } from "../user-agents.js";
import { noteHostRequest } from "../seller-load.js";
import { challengeByHeaders } from "../page-status.js";
import { noteEgressRefusal } from "../egress-refusal-log.js";

const MAX_BYTES = 5 * 1024 * 1024;
/** The size a fetch is held to when its caller names none. */
export const DEFAULT_FETCH_MAX_BYTES = MAX_BYTES;
const FETCH_TIMEOUT_MS = 15000;

const SSRF_BLOCK_CODE = "ESSRFBLOCKED";

/** The refusal for a host that does not resolve or resolves to a private address. */
export const UNRESOLVED_OR_PRIVATE = "URL host could not be resolved, or resolves to a private address";

// One error for every connect-time refusal (a name that does not resolve, a
// name with a private answer, a private literal), so a redirect hop reads the
// same whichever it was: same code, same message. The resolver error stays on
// .cause for logs and is never put in the message.
function blockedError(cause) {
  return Object.assign(new Error(UNRESOLVED_OR_PRIVATE), { code: SSRF_BLOCK_CODE, ...(cause ? { cause } : {}) });
}

// A resolver that failed to answer (as opposed to answering "no such name"):
// the name may well exist, so the caller's URL is not at fault and a retry can
// succeed. getaddrinfo reports EAI_AGAIN; the c-ares codes cover a resolver
// that returned SERVFAIL, timed out, refused the query or was unreachable.
// Answered apart from the refusal above, it says nothing about which names
// exist or what they resolve to.
const TRANSIENT_LOOKUP_CODES = new Set([
  "EAI_AGAIN", "ESERVFAIL", "ETIMEOUT", "ETIMEDOUT", "ECONNREFUSED", "EREFUSED", "ECANCELLED", "EDNSLOOKUPTIMEOUT",
]);
export const LOOKUP_RETRY_AFTER_S = 5;
const LOOKUP_UNAVAILABLE_CODE = "EDNSUNAVAILABLE";
/** The answer for a lookup the resolver could not finish. Names no address class. */
export const LOOKUP_UNAVAILABLE = "Name resolution for the URL host is temporarily unavailable on this server; retry shortly";

/** True when a resolver error means "try again", not "this name has no answer". */
export function isTransientLookupError(err) {
  return TRANSIENT_LOOKUP_CODES.has(String(err?.code || ""));
}

export function lookupUnavailable(cause) {
  return Object.assign(new Error(LOOKUP_UNAVAILABLE), {
    code: LOOKUP_UNAVAILABLE_CODE,
    statusCode: 503,
    // This server's own resolver path (the attribution vocabulary of
    // src/upstream-deadline.js, written out here so this module imports
    // nothing of the payment path): ours, kind our-egress.
    attribution: "ours",
    hint: "our-egress",
    retryAfter: LOOKUP_RETRY_AFTER_S,
    ...(cause ? { cause } : {}),
  });
}

/** The answer when a host this server reads on its own (a kit's fixed API,
 *  never a URL the caller supplied) does not resolve, or resolves to an
 *  address the guard refuses: our side, retryable. The caller's URL refusal
 *  (the 400 above) would tell the buyer to fix an input that is not theirs. */
export const OWN_UPSTREAM_UNRESOLVED = "A source this tool reads could not be reached: this server's DNS lookup for its host failed; this is on our side, not your input - retry shortly";
export function ownUpstreamUnresolved(cause) {
  return Object.assign(new Error(OWN_UPSTREAM_UNRESOLVED), {
    statusCode: 503,
    attribution: "ours",
    hint: "our-egress",
    retryAfter: LOOKUP_RETRY_AFTER_S,
    ...(cause ? { cause } : {}),
  });
}

// The retryable lookup failure, wherever it sits on a thrown fetch error's cause chain.
function lookupUnavailableIn(err) {
  let e = err;
  for (let i = 0; i < 5 && e; i++) {
    if (e.code === LOOKUP_UNAVAILABLE_CODE) return e;
    e = e.cause;
  }
  return null;
}

// Every name this guard checks is resolved with c-ares (dns.Resolver), never
// with dns.lookup. dns.lookup is getaddrinfo on libuv's thread pool (four
// threads by default, shared with fs, zlib and crypto): a name whose server
// answers SERVFAIL or nothing holds a pool thread until getaddrinfo gives up,
// long after the bound below has answered the caller, so four such names
// stalled every other lookup and every pool task in the process. A c-ares
// query is a socket on the event loop: an unanswered one holds no thread.
// The queries go to the system's name servers with no search-domain suffix
// and no hosts-file answer, so a name resolves only to what DNS publishes for
// it (a hosts-only name reads as one that does not resolve: the same 400).
//
// One bound per lookup, so a resolver that never answers reads as a lookup
// that could not finish rather than a request that hangs.
// DNS_LOOKUP_TIMEOUT_MS overrides the default, read per call.
const LOOKUP_TIMEOUT_MS = 10_000;
function lookupBudgetMs() {
  return Number(process.env.DNS_LOOKUP_TIMEOUT_MS) > 0 ? Number(process.env.DNS_LOOKUP_TIMEOUT_MS) : LOOKUP_TIMEOUT_MS;
}
function withDeadline(promise, timeoutMs) {
  let timer;
  const deadline = new Promise((_, reject) => {
    // Not unref'd: a lookup still waiting keeps the process up until it is answered.
    timer = setTimeout(() => reject(Object.assign(new Error("lookup timed out"), { code: "EDNSLOOKUPTIMEOUT" })), timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}
// Per-try timeout and tries for the shared channel; the bound above caps the
// caller's wait. c-ares grows the per-try timeout on each retry, so without a
// ceiling three tries to one unanswering name server kept the query (its
// socket and its in-flight entry below) alive about 16 s, past that bound;
// RESOLVER_MAX_TIMEOUT_MS holds each try to 3 s, so a query ends near 9 s.
const RESOLVER_TIMEOUT_MS = 2_500;
const RESOLVER_MAX_TIMEOUT_MS = 3_000;
const RESOLVER_TRIES = 3;
let guardResolver = null;
const resolverOf = () => (guardResolver ??= new Resolver({ timeout: RESOLVER_TIMEOUT_MS, maxTimeout: RESOLVER_MAX_TIMEOUT_MS, tries: RESOLVER_TRIES }));
// One query per name and family in flight: concurrent checks of one name share it.
const inflight = new Map();
function queryFamily(host, family) {
  const key = `${family} ${host}`;
  let p = inflight.get(key);
  if (!p) {
    const r = resolverOf();
    p = Promise.resolve()
      .then(() => (family === 4 ? r.resolve4(host) : r.resolve6(host)))
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

// A name server that turned the query away at once: it refused it (REFUSED),
// or nothing listens on its port, or it reset the connection. The c-ares
// channel has no other path, while getaddrinfo reads the OS resolver's own
// configuration (a local stub, a split-horizon setup, the hosts file), so a
// refusal falls back once to dns.lookup. Only a fast refusal does: a timeout
// or a SERVFAIL stays on c-ares, so an unanswered name still holds no pool
// thread, and "no such name" is an answer, not a refusal.
const FAST_REFUSAL_CODES = new Set(["ECONNREFUSED", "EREFUSED", "ECONNRESET"]);
const isFastRefusal = (err) => FAST_REFUSAL_CODES.has(String(err?.code || ""));
async function lookupFallback(name, families, ms) {
  const family = families.length === 1 ? families[0] : 0;
  const list = await withDeadline(dnsPromises.lookup(name, { all: true, family, verbatim: true }), ms);
  return (Array.isArray(list) ? list : [])
    .filter((a) => a && isIP(String(a.address)) && families.includes(isIP(String(a.address))))
    .map((a) => ({ address: String(a.address), family: isIP(String(a.address)) }));
}

/**
 * Every address DNS publishes for a name: its A answers and, unless
 * `families` says otherwise, its AAAA answers, as [{ address, family }].
 * A literal IP is returned as itself. Rejects only when no family answered:
 * with a transient code (isTransientLookupError) when any family could not
 * be answered, otherwise with the resolver's own code (ENOTFOUND, ENODATA).
 * A family that failed beside one that answered contributes nothing. When
 * every family was refused at once by the name server (FAST_REFUSAL_CODES),
 * the OS resolver (dns.lookup, every address) answers instead, once, within
 * what is left of the same bound; the caller checks every address either way.
 */
export async function resolveHostAddresses(host, { families = [4, 6] } = {}) {
  const name = String(host);
  const literal = isIP(name);
  if (literal) return [{ address: name, family: literal }];
  // The lookup's own bound, or a run's ceiling when that comes first (src/run-ceiling.js; none on a direct route).
  const ms = capByCeiling(lookupBudgetMs());
  const started = Date.now();
  const settled = await Promise.allSettled(
    families.map((f) => withDeadline(queryFamily(name, f), ms).then((list) => (Array.isArray(list) ? list : []).map((address) => ({ address: String(address), family: f }))))
  );
  const out = [];
  let transient = null, other = null;
  for (const s of settled) {
    if (s.status === "fulfilled") pushAll(out, s.value);
    else if (isTransientLookupError(s.reason)) transient ??= s.reason;
    else other ??= s.reason;
  }
  if (out.length) return out;
  if (settled.length && settled.every((s) => s.status === "rejected" && isFastRefusal(s.reason))) {
    const left = Math.max(1, ms - (Date.now() - started));
    const viaOs = await lookupFallback(name, families, left);
    if (viaOs.length) return viaOs;
    throw Object.assign(new Error("no address"), { code: "ENODATA" });
  }
  throw transient || other || Object.assign(new Error("no address"), { code: "ENODATA" });
}

/** One address for a name, IPv4 first (the order the server sets for dns.lookup). */
export async function resolveHostAddress(host) {
  const all = await resolveHostAddresses(host);
  return all.find((a) => a.family === 4) || all[0];
}

function isPrivateV4(ip) {
  const [a, b, c] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    // 192.0.0.0/24 special-purpose + 192.0.2.0/24 TEST-NET-1 only — the rest of
    // 192.0.0.0/16 is ordinary public space (192.0.64.0/18 is Automattic:
    // gravatar.com, wordpress.com; blocking b===0 alone broke those).
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) || // 6to4 relay anycast (deprecated, RFC 7526)
    // The rest of the IANA IPv4 special-purpose registry: no site is served
    // from them. AS112 sinks for private-range reverse DNS (RFC 7534) and its
    // direct delegation (RFC 7535), and the AMT relay anycast (RFC 7450).
    (a === 192 && b === 31 && c === 196) ||
    (a === 192 && b === 52 && c === 193) ||
    (a === 192 && b === 175 && c === 48) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51) || (a === 203 && b === 113) || // doc ranges
    a >= 224 // multicast, reserved, broadcast
  );
}

/** Expand an IPv6 literal to 8 hextet numbers, supporting "::" and a trailing
 *  dotted-quad. Returns null when unparseable (callers treat that as blocked). */
function expandV6(ip) {
  let s = ip;
  // trailing dotted-quad (e.g. ::ffff:169.254.169.254) → two hextets
  const v4 = s.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4) {
    const o = v4[1].split(".").map(Number);
    if (o.some((n) => n > 255)) return null;
    s = s.slice(0, -v4[1].length) + ((o[0] << 8) | o[1]).toString(16) + ":" + ((o[2] << 8) | o[3]).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - left.length - right.length;
  if (halves.length === 2 ? fill < 0 : left.length !== 8) return null;
  const parts = [...left, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...right];
  const out = parts.map((p) => (/^[0-9a-f]{1,4}$/i.test(p) ? parseInt(p, 16) : NaN));
  return out.some(Number.isNaN) ? null : out;
}

export function isPrivateIp(ip) {
  if (!ip.includes(":")) return isPrivateV4(ip);
  if (ip.includes("%")) return true; // zone-scoped — never a global address
  const g = expandV6(ip.toLowerCase());
  if (!g) return true; // unparseable — fail closed
  const embedded = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (g.every((x) => x === 0)) return true; // :: unspecified (routes to loopback)
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) — re-check the v4
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return isPrivateV4(embedded(g[6], g[7]));
  // IPv4-translated (::ffff:0:0:0/96, RFC 2765): re-check the v4
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) return isPrivateV4(embedded(g[6], g[7]));
  // NAT64 64:ff9b::/96 — translated v4 in the low 32 bits
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return isPrivateV4(embedded(g[6], g[7]));
  // Local-use NAT64 64:ff9b:1::/48 (RFC 8215). In the /96 layout the v4 is the
  // low 32 bits and is re-checked; any other layout puts the v4 where this
  // check cannot read it, so the address is refused.
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) {
    return g[3] === 0 && g[4] === 0 && g[5] === 0 ? isPrivateV4(embedded(g[6], g[7])) : true;
  }
  // 6to4 2002::/16 — v4 embedded in hextets 1-2
  if (g[0] === 0x2002) return isPrivateV4(embedded(g[1], g[2]));
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo tunnel
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // documentation
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard 100::/64
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  // Only 2000::/3 is global unicast; everything else left (site-local
  // fec0::/10, the dummy prefix 100:0:0:1::/64, SRv6 SIDs 5f00::/16, the
  // unassigned space) is no public site.
  if ((g[0] & 0xe000) !== 0x2000) return true;
  // Inside it, the IANA IPv6 special-purpose registry: the IETF protocol
  // block 2001::/23 (Teredo above, benchmarking, AMT, AS112, ORCHID, drone
  // tags, the port-control and TURN anycasts), AS112's direct delegation
  // 2620:4f:8000::/48 and the second documentation block 3fff::/20.
  if (g[0] === 0x2001 && g[1] < 0x200) return true;
  if (g[0] === 0x2620 && g[1] === 0x4f && g[2] === 0x8000) return true;
  if (g[0] === 0x3fff && g[1] < 0x1000) return true;
  return false;
}

// The class of a refused destination, for the refusal's log line
// (src/egress-refusal-log.js): never the host itself. A name is judged by
// itself first (the metadata names, localhost, an internal or single-label
// name), then by the first private address it resolved to; a name with no
// address is "unresolved". An IPv6 literal that carries an IPv4 address
// (mapped, compatible, translated, NAT64, 6to4) is judged by that address.
const METADATA_V4 = new Set(["169.254.169.254", "169.254.170.2", "100.100.100.200"]);
const METADATA_NAMES = new Set(["metadata.google.internal", "metadata.goog", "metadata", "instance-data"]);
function v4ClassOf(ip) {
  const [a, b] = ip.split(".").map(Number);
  if (METADATA_V4.has(ip)) return "metadata";
  if (a === 127 || a === 0) return "loopback";
  if (a === 169 && b === 254) return "link-local";
  return "private";
}
function embeddedV4Of(g) {
  const v4 = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || (g[5] === 0 && (g[6] || g[7] > 1)))) return v4(g[6], g[7]);
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) return v4(g[6], g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b && (g[2] === 0 || g[2] === 1) && g[3] === 0 && g[4] === 0 && g[5] === 0) return v4(g[6], g[7]);
  if (g[0] === 0x2002) return v4(g[1], g[2]);
  return null;
}
// The address without its zone ("fe80::1%eth0" -> "fe80::1"): what
// .replace(/%.*$/, "") answered (the first "%" after the last line break),
// found in one pass, so a long run of "%" costs time linear in its length.
function withoutZone(s) {
  let start = s.length;
  while (start > 0 && !"\n\r\u2028\u2029".includes(s[start - 1])) start--;
  const p = s.indexOf("%", start);
  return p < 0 ? s : s.slice(0, p);
}
function ipClassOf(ip) {
  if (!ip.includes(":")) return v4ClassOf(ip);
  const g = expandV6(withoutZone(ip.toLowerCase()));
  if (!g) return "private";
  const v4 = embeddedV4Of(g);
  if (v4) return v4ClassOf(v4);
  if (g.slice(0, 7).every((x) => x === 0) && g[7] <= 1) return "loopback";
  if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g.slice(2, 7).every((x) => x === 0) && g[7] === 0x254) return "metadata";
  if ((g[0] & 0xffc0) === 0xfe80) return "link-local";
  return "private";
}
/** The destination class of a refused host (and the addresses it resolved to, when any). */
export function refusedDestinationClass(host, addresses = null) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(h)) return ipClassOf(h);
  if (METADATA_NAMES.has(h)) return "metadata";
  if (h === "localhost" || h.endsWith(".localhost")) return "loopback";
  const priv = Array.isArray(addresses) ? addresses.find((a) => isPrivateIp(String(a?.address ?? a))) : null;
  if (priv) { const c = ipClassOf(String(priv.address ?? priv)); if (c !== "private") return c; }
  if (h.endsWith(".internal") || h.endsWith(".local") || h.endsWith(".lan") || !h.includes(".")) return "internal-host";
  return priv ? "private" : "unresolved";
}
/** Log one refusal of `host` on path `via` (null: a host this server chose, not logged). */
function noteRefused(host, via, addresses = null) {
  if (via) noteEgressRefusal(refusedDestinationClass(host, addresses), via);
}

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

/** Seconds from a Retry-After header, delta-seconds or HTTP-date, bounded to a
 *  day and to something a caller can act on. null when it says nothing. */
export function retryAfterSeconds(header) {
  const raw = String(header ?? "").trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    return n > 0 && n <= 86400 ? n : null;
  }
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return null;
  const secs = Math.ceil((at - Date.now()) / 1000);
  return secs > 0 && secs <= 86400 ? secs : null;
}

/** Up to `max` bytes of a failed response's body as text ("" when it cannot
 *  be read); the rest is cancelled, never buffered. */
async function readErrorBodyHead(response, max) {
  const reader = response.body?.getReader?.();
  if (!reader) return "";
  const chunks = [];
  let got = 0;
  try {
    while (got < max) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value.subarray(0, max - got));
      got += Math.min(value.length, max - got);
    }
  } catch { /* the head read so far */ }
  try { await reader.cancel(); } catch { /* already closed */ }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

/** The host of a URL, for an error message. Never throws, never returns a path
 *  or a query - a refused URL can carry a caller's token in either. */
function safeHostOf(u) {
  try { return new URL(String(u)).host; } catch { return null; }
}

/** Turn an upstream HTTP failure into OUR status, with the attribution on it.
 *
 * NOT EVERY UPSTREAM 4xx IS THE CALLER'S URL BEING WRONG, and for a year every
 * one of them was answered with the sentence "check the URL is correct and
 * publicly reachable". Two whole classes are not about the caller's input:
 *
 *   429/408 - the host is throttling or timing out THIS SERVER. The URL is
 *   fine, the caller can change nothing, and the right move is to retry: the
 *   exact opposite of what the old message told them to do. Our own
 *   programmatic pages already special-cased this one layer up ("an EDGAR RATE
 *   LIMIT is never treated as unresolvable"), which is the tell that the
 *   misclassification was known and fixed at the instance, not the class.
 *
 *   401/403/407/451 - access, not addressing. Often it is OUR egress that is
 *   refused, not the caller's link; this repo documents three hosts that block
 *   our IPs outright while serving everyone else. A buyer told to check a URL
 *   that is correct and publicly reachable concludes their input is broken, or
 *   that we are.
 *
 * `attribution` is the machine-readable half (here "caller" | "upstream" |
 * "upstream-access"; the whole vocabulary is in src/upstream-deadline.js);
 * the route binder in server.js reads it to decide whether echoing the tool's
 * input schema back would be help or a lie.
 *
 * Pure so it unit-tests with no socket and no DNS, like probe-classify.js.
 */
export function upstreamFailure(upstreamStatus, { retryAfter = null, host = null } = {}) {
  const where = host || "the host";
  if (upstreamStatus === 429 || upstreamStatus === 408) {
    return Object.assign(
      new Error(`The host rate-limited or timed out this server (HTTP ${upstreamStatus}) - the URL is fine, this is throttling at ${where}; retry${retryAfter ? ` in ${retryAfter}s` : " later"}`),
      { statusCode: 503, upstreamStatus, attribution: "upstream", ...(retryAfter ? { retryAfter } : {}) }
    );
  }
  if ([401, 403, 407, 451].includes(upstreamStatus)) {
    return Object.assign(
      new Error(`The host refused this server's request (HTTP ${upstreamStatus}) - this is access, not a bad URL: the resource may require credentials we do not hold, or the host may block this server's requests while serving yours`),
      { statusCode: 422, upstreamStatus, attribution: "upstream-access" }
    );
  }
  if (upstreamStatus >= 400 && upstreamStatus < 500) {
    return Object.assign(
      new Error(`Source URL returned HTTP ${upstreamStatus} - check the URL is correct and publicly reachable`),
      { statusCode: 422, upstreamStatus, attribution: "caller" }
    );
  }
  // A 5xx's Retry-After rides along under its own name, for the index
  // crawler's back-off (src/seller-load.js); the answer to a caller (its
  // status, message and retry fields) is unchanged.
  return Object.assign(
    new Error(`Source URL's host returned HTTP ${upstreamStatus} - upstream issue, try again later`),
    { statusCode: 502, upstreamStatus, attribution: "upstream", ...(retryAfter ? { upstreamRetryAfter: retryAfter } : {}) }
  );
}

/**
 * A DNS lookup that rejects any resolved private/loopback/metadata address.
 * Used as the connect-time `lookup` for the SSRF dispatcher below: because the
 * connection is made to the exact IP this returns, an attacker cannot win the
 * race between an upfront DNS check and the socket connect (DNS rebinding), and
 * every redirect hop re-resolves through the same guard.
 */
// A single-label name (no dot: "ftp", "localhost", an internal service name)
// is never a public site, and how a resolver answers one depends on the
// machine's search domains. It is refused like a private address, before any
// lookup, so the answer is the same on every host.
function isSingleLabel(host) {
  return !isIP(host) && !String(host).replace(/\.$/, "").includes(".");
}
/**
 * Every address for a host, each one checked, through the guard's resolver
 * (resolveHostAddresses: c-ares, with the OS fallback on a fast refusal). A
 * private literal, a single-label name, a name that does not resolve and a
 * name with any private answer all throw the one blocked error; a resolver
 * that could not answer throws the retryable lookupUnavailable. Shared by the
 * connect-time pin below and the browser's egress proxy (worker/egress-proxy.js).
 */
// `via`: the path named on the refusal's log line (src/egress-refusal-log.js);
// null logs nothing (a first try that a second family may still answer).
export async function resolvePublicAddresses(host, { families = [4, 6], via = "connect" } = {}) {
  const name = String(host).replace(/^\[|\]$/g, "");
  // The refusal carries its destination class (not enumerable), so a caller
  // that logs it later (pinnedAddresses) names the class this check read.
  const refused = (cause, addresses = null) => {
    const cls = refusedDestinationClass(name, addresses);
    if (via) noteEgressRefusal(cls, via);
    return Object.defineProperty(blockedError(cause), "destinationClass", { value: cls, enumerable: false });
  };
  const literal = isIP(name);
  if (literal) {
    if (isPrivateIp(name)) throw refused();
    return [{ address: name, family: literal }];
  }
  if (isSingleLabel(name)) throw refused();
  let entries;
  try {
    entries = await resolveHostAddresses(name, { families });
  } catch (err) {
    // A name that does not resolve is refused exactly like a name with a
    // private answer: on a redirect hop the two must read the same. A
    // resolver that could not answer at all is neither, and is retryable.
    if (isTransientLookupError(err)) throw lookupUnavailable(err);
    throw refused(err);
  }
  if (!entries.length || entries.some((e) => isPrivateIp(e.address))) throw refused(undefined, entries);
  return entries;
}

// Whether a refusal says only that the name has no address of the family
// asked (it exists: ENODATA), not that it is private or unknown.
function noAddressOfFamily(err) {
  return err?.code === SSRF_BLOCK_CODE && err.cause?.code === "ENODATA";
}
/**
 * The addresses a connection is pinned to: the IPv4 ones when the name has
 * any. A dual-stack host is connected over IPv4 only: the egress has had no
 * working IPv6 route, and Node's happy-eyeballs raced the IPv6 address on a
 * dual-stack host about 15% of the time, surfacing as UND_ERR_SOCKET / "could
 * not connect" (the repeatable 4-7% 504s on treasury-debt/avg-rates, gov-data,
 * fx, edgar). A name with no A record at all (it answered, with none) is read
 * for its AAAA records under the same checks, so a host with only IPv6
 * addresses resolves and is connected where the network allows it, instead of
 * being refused as a name that does not resolve.
 */
export async function pinnedAddresses(hostname, { via = "connect" } = {}) {
  try {
    return await resolvePublicAddresses(hostname, { families: [4], via: null });
  } catch (err) {
    if (!noAddressOfFamily(err)) {
      if (err?.code === SSRF_BLOCK_CODE && via) noteEgressRefusal(err.destinationClass || "private", via);
      throw err;
    }
    return resolvePublicAddresses(hostname, { families: [6], via });
  }
}

function guardedLookup(hostname, options, callback) {
  pinnedAddresses(hostname).then(
    (entries) => {
      if (options?.all) return process.nextTick(callback, null, entries);
      process.nextTick(callback, null, entries[0].address, entries[0].family);
    },
    (err) => process.nextTick(callback, err)
  );
}

// Shared dispatcher that pins every connection (and redirect hop) to a
// validated public IP. Scoped to the tool fetchers — it is passed explicitly
// and never set as the process-global dispatcher, so the x402 payment client's
// own outbound calls are unaffected.
// The lookup above never runs for a literal IP: Node connects to it directly.
// A redirect to http://127.0.0.1/ or http://[::1]/ therefore skipped the check
// entirely, so every connection (each redirect hop included) is checked here,
// at connect time, whatever form its host takes.
function guardedConnector() {
  const connect = buildConnector({ lookup: guardedLookup, timeout: FETCH_TIMEOUT_MS, checkServerIdentity });
  return (opts, callback) => {
    const host = String(opts?.hostname || "").replace(/^\[|\]$/g, "");
    if (isIP(host) && isPrivateIp(host)) {
      noteRefused(host, "connect");
      return callback(blockedError(), null);
    }
    return connect(opts, callback);
  };
}
export const ssrfDispatcher = fetchAgent({ connect: guardedConnector() });
// A FRESH pinned dispatcher for callers that must not reuse a kept-alive
// connection. Measured 2026-09-01 on a real seller: their edge corrupts the
// socket after serving a 402, so a paid retry reusing the bare leg's
// connection died with undici's "invalid content-length header" - an async
// throw that surfaced as an uncaught exception - while the same request on a
// fresh connection settled fine. Same guardedLookup pin, so SSRF safety is
// identical; the caller owns close().
export const freshSsrfDispatcher = () => fetchAgent({ connect: guardedConnector() });

// Distinguish an SSRF-block from a generic network failure on a thrown fetch error.
export function isSsrfBlock(err) {
  let e = err;
  for (let i = 0; i < 5 && e; i++) {
    if (e.code === SSRF_BLOCK_CODE) return true;
    e = e.cause;
  }
  return false;
}

// Request-time host check for the browser renderer: every request a page makes
// (navigation, redirect hop, subresource) is validated against the same policy
// as the fetch path. Very-short-TTL cache: long enough to dedupe the burst of
// subresources a single page load fires, short enough that a flip from a
// public to a private answer is observed almost immediately. 30s was the
// original value; tightened to 2s after the security audit because Chromium
// can pipeline subresource lookups for minutes during a long render.
const hostCache = new Map();
const HOST_CACHE_TTL_MS = 2_000;
export async function hostIsPublic(hostname) {
  if (isIP(hostname)) {
    if (!isPrivateIp(hostname)) return true;
    noteRefused(hostname, "render");
    return false;
  }
  const now = Date.now();
  const hit = hostCache.get(hostname);
  if (hit && hit.exp > now) return hit.ok;
  let ok = false;
  let addrs = null;
  try {
    addrs = await resolveHostAddresses(hostname);
    ok = addrs.length > 0 && addrs.every((a) => !isPrivateIp(a.address));
  } catch {
    ok = false;
  }
  if (!ok) noteRefused(hostname, "render", addrs);
  if (hostCache.size > 5000) hostCache.clear();
  hostCache.set(hostname, { ok, exp: now + HOST_CACHE_TTL_MS });
  return ok;
}

/**
 * Validate that a URL is http(s) and does not resolve to a private address.
 * Returns the parsed URL. Shared by the plain fetcher and the browser renderer.
 */
// `via`: the path a refusal's log line names ("fetch", or "render" for the
// browser's up-front check); a host this server chose logs nothing.
export async function assertPublicUrl(rawUrl, { ownUpstream = false, sink = null, via = "fetch" } = {}) {
  if (!ownUpstream) return assertCallerUrl(rawUrl, sink, via);
  // A host this server chose (a kit's fixed API), not one the caller
  // supplied: a refusal of its name is our 503, never the caller's 400.
  return assertCallerUrl(rawUrl, sink, null).catch((err) => { throw asOwnUpstreamRefusal(err); });
}
/** The up-front refusal of a host name, re-stated as our 503 for a host this
 *  server chose; any other error (a malformed URL, a ceiling) unchanged. */
function asOwnUpstreamRefusal(err) {
  return err?.statusCode === 400 && err.message === UNRESOLVED_OR_PRIVATE ? ownUpstreamUnresolved(err) : err;
}
/** A caller's URL parsed, its form alone checked (nothing is looked up): a
 *  tool that fetches the URL as sent runs it before payment too. */
export function httpUrlOf(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw badRequest("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw badRequest("Only http(s) URLs are supported");
  }
  return url;
}
/** `sink`: when given, `sink.addresses` is set to the addresses the check
 *  read for the host ([{ address, family }]; a literal IP as itself). */
async function assertCallerUrl(rawUrl, sink = null, via = "fetch") {
  // Inside a run whose ceiling has passed (src/run-ceiling.js) no lookup starts.
  assertBeforeCeiling();
  const url = httpUrlOf(rawUrl);
  // Strip any userinfo (user:pass@host): we won't forward caller-smuggled
  // credentials to an upstream host from our egress IP, and userinfo can
  // confuse host parsing.
  if (url.username || url.password) {
    url.username = "";
    url.password = "";
  }

  // IPv6 literals keep their brackets in URL.hostname — strip them so the IP
  // check actually evaluates the address (literals never hit DNS, so this
  // upfront check is the only guard they get).
  const host = url.hostname.replace(/^\[|\]$/g, "");
  // One message for "does not resolve" and "resolves to a private address",
  // so the answer cannot tell the caller which internal names exist.
  if (isIP(host) ? isPrivateIp(host) : false) {
    noteRefused(host, via);
    throw badRequest(UNRESOLVED_OR_PRIVATE);
  }
  if (isSingleLabel(host)) { noteRefused(host, via); throw badRequest(UNRESOLVED_OR_PRIVATE); }
  if (!isIP(host)) {
    let resolved;
    try {
      resolved = await resolveHostAddresses(host);
    } catch (err) {
      if (isTransientLookupError(err)) throw lookupUnavailable(err);
      noteRefused(host, via);
      throw badRequest(UNRESOLVED_OR_PRIVATE);
    }
    // Every A and AAAA answer is checked, not only the one a connection would pick.
    if (resolved.some((a) => isPrivateIp(a.address))) {
      noteRefused(host, via, resolved);
      throw badRequest(UNRESOLVED_OR_PRIVATE);
    }
    if (sink) sink.addresses = resolved;
  } else if (sink) sink.addresses = [{ address: host, family: isIP(host) }];
  return url;
}

/**
 * One unpaid probe of a crawled seller URL, answered as the raw Response: its
 * status and headers are the reading, so nothing is thrown for a 401/402 and
 * no redirect is followed. The URL is external data and is only ever fetched
 * through this guard: assertPublicUrl refuses a non-public target before the
 * request, ssrfDispatcher re-checks the resolved address at connect (a DNS
 * answer that changed since the check), and redirect: "manual" keeps the
 * request on the validated host. Sends the probe User-Agent unless the
 * caller names its own (the router does).
 */
export async function probePublicUrl(rawUrl, { method = "GET", headers = {}, body, timeoutMs = 8000, onResolved = null, userAgent: USER_AGENT = PROBE_UA } = {}) {
  const sink = {};
  await assertPublicUrl(rawUrl, { sink });
  // `onResolved(addresses, url)`: the addresses the check above read, before
  // anything is sent; whatever it throws is thrown, with nothing sent.
  if (typeof onResolved === "function") await onResolved(sink.addresses || [], String(rawUrl));
  return fetch(rawUrl, {
    method,
    headers: { "User-Agent": USER_AGENT, ...headers },
    ...(body !== undefined ? { body } : {}),
    dispatcher: ssrfDispatcher,
    redirect: "manual",
    signal: AbortSignal.timeout(capByCeiling(timeoutMs)),
  });
}

// Retry a thunk on TRANSIENT upstream failures only — 504 (timeout/network),
// 502/503 (gateway). A 4xx (e.g. safeFetch's 422 for a caller-attributable
// upstream error) is deterministic: the request itself is wrong, so retrying
// just wastes the caller's time budget — fail fast. Capped at one extra
// attempt by default so worst-case latency stays bounded.
//
// Shared by every kit that reads a public API with an occasional slow or
// 5xx answer (macro, gov and weather sources alike): one fixed-timeout
// safeFetch attempt loses such a call, and the retry recovers it without a
// kit-specific copy of the loop. macro-kit.js re-exports this so its own
// import path and tests (test-macro-kit.js) are unchanged.
export async function retryTransient(fn, { retries = 1, backoffMs = 300 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const sc = e?.statusCode;
      // A 429 is now a 503 (it is the host throttling us, not the caller's URL
      // being wrong), and a 503 is retryable here - but retrying a rate-limit
      // immediately is the one case where a retry makes the upstream's problem
      // worse. Excluded by upstream status, not by our own, so the rest of the
      // 503 family keeps its retry.
      const throttled = e?.upstreamStatus === 429;
      // noRetry: a deterministic refusal wearing a 503 (e.g. our own key rejected).
      // Inside a run with a ceiling (src/run-ceiling.js) no retry is waited for
      // that could only start after it: the wait itself must fit before the ceiling.
      if (attempt < retries && !throttled && !e?.noRetry && ceilingLeftMs() > backoffMs && (sc === 504 || sc === 502 || sc === 503)) {
        await new Promise((r) => setTimeout(r, backoffMs));
        // Checked again after the wait: the ceiling may have passed during it.
        if (ceilingPassed()) throw e;
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

/** Connect failures that are this server's own network path, not the
 *  host's answer: no local address to send from (EADDRNOTAVAIL). No route to
 *  the host or its network (EHOSTUNREACH, ENETUNREACH) can come from an ICMP
 *  answer near the host, so it reads as the host not answering, as a refused,
 *  reset or TLS-failed connection does. */
export const OUR_EGRESS_CONNECT_CODES = Object.freeze(new Set(["EADDRNOTAVAIL"]));

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 20; // as the fetch itself follows
const CROSS_ORIGIN_DROPPED_HEADERS = new Set(["authorization", "proxy-authorization", "cookie"]);

/**
 * Follow a redirect answer one hop at a time (safeFetch with `beforeRedirect`).
 * `beforeRedirect(nextUrl, fromUrl)` decides each hop before it is sent; what
 * it throws comes back as `refusal`, with the hop not sent and the redirect
 * answer as the response. `send(hopUrl, headers)` makes one hop's request.
 * Returns { response, refusal }.
 */
async function followRedirectHops(response, fromUrl, headers, { beforeRedirect, send }) {
  let from = fromUrl;
  let sendHeaders = headers;
  for (let hops = 0; REDIRECT_STATUSES.has(response.status); hops++) {
    const location = response.headers.get("location");
    if (!location) break;
    let next;
    try { next = new URL(location, response.url || from); } catch { throw new TypeError("redirect to an unreadable location"); }
    if (next.protocol !== "http:" && next.protocol !== "https:") throw new TypeError("redirect to a location that is not http(s)");
    if (hops >= MAX_REDIRECT_HOPS) throw new TypeError("redirect count exceeded");
    await response.body?.cancel?.().catch?.(() => {});
    try { await beforeRedirect(next.href, from); } catch (e) { return { response, refusal: e || new Error("redirect not followed") }; }
    // A hop to another origin never carries the caller's credentials.
    if (next.origin !== new URL(from).origin) {
      sendHeaders = Object.fromEntries(Object.entries(sendHeaders).filter(([k]) => !CROSS_ORIGIN_DROPPED_HEADERS.has(k.toLowerCase())));
    }
    response = await send(next, sendHeaders);
    from = next.href;
  }
  return { response, refusal: null };
}

/**
 * Fetch a public http(s) URL with SSRF protection, size cap, and timeout.
 * Returns { finalUrl, html } — or { finalUrl, buffer } with `binary: true`.
 */
export async function safeFetch(rawUrl, { binary = false, maxBytes = MAX_BYTES, headers = {}, method = "GET", body, timeoutMs = FETCH_TIMEOUT_MS, validators = null, allowNotModified = false, signal, ownUpstream, userAgent = FETCH_UA, errorBodyMaxBytes = 0, beforeRedirect = null, onResolved = null } = {}) {
  const sink = {};
  const url = await assertPublicUrl(rawUrl, { sink, via: ownUpstream ? null : "fetch" }).catch((err) => { throw ownUpstream ? asOwnUpstreamRefusal(err) : err; });
  // `signal`: ends the exchange when it aborts, for a read several callers share
  // that all of them have left; once aborted, no request starts.
  const ended = () => { if (signal?.aborted) throw Object.assign(new Error("The read was ended before it finished"), { statusCode: 504 }); };
  // `onResolved(addresses, url)`: the addresses the check above read for the
  // host, before anything is sent; whatever it throws is thrown as it is,
  // with nothing sent.
  if (typeof onResolved === "function") await onResolved(sink.addresses || [], String(url));
  // `ownUpstream`: the URL is one this server chose (a kit's fixed API host),
  // not one the caller supplied, so a host that does not resolve is our 503.
  // Inside a run whose ceiling has passed (src/run-ceiling.js) nothing starts:
  // no lookup (assertPublicUrl refuses first) and no request.
  assertBeforeCeiling();
  ended();

  // timeoutMs bounds the whole exchange: connect, headers AND body. The timer
  // is cleared only once the body has been read (or the call has failed), so
  // a server that sends headers and then trickles the body is cut off too.
  const controller = new AbortController();
  // Inside a run with a ceiling the exchange ends at the ceiling when that
  // comes first; with none (every direct route) the timeout is its own.
  timeoutMs = capByCeiling(timeoutMs);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onEnd = () => controller.abort();
  signal?.addEventListener("abort", onEnd, { once: true });
  // In the request log /crawler describes (src/seller-load.js): a catalog
  // tool's fetch. The index crawler's reads are counted where they are budgeted.
  if (userAgent !== CRAWLER_UA) noteHostRequest(String(url), "fetch");
  // `beforeRedirect(nextUrl, fromUrl)`: a caller that must decide each
  // redirect hop before it is sent (the index crawler counts a hop against the
  // host it lands on, src/seller-load.js landingGate). The hops are then
  // followed here one at a time, through the same dispatcher, and whatever the
  // check throws is thrown as it is, with the hop not sent. For a GET with no
  // body only; without the check the fetch follows redirects itself.
  const stepwise = typeof beforeRedirect === "function" && method === "GET" && body === undefined;
  let hopRefusal = null;
  // The request headers, the caller's last (a hop to another origin passes
  // them without its credentials, below).
  const requestHeaders = (callerHeaders) => ({
    "User-Agent": userAgent,
    Accept: "text/html,application/xhtml+xml,*/*",
    ...(validators?.etag ? { "If-None-Match": validators.etag } : {}),
    ...(validators?.lastModified ? { "If-Modified-Since": validators.lastModified } : {}),
    ...callerHeaders,
  });
  try {
  let response;
  try {
    response = await fetch(url, {
      method,
      // Optional request body (e.g. a JSON POST to a search API). The method and
      // body never change the connection TARGET — assertPublicUrl already pinned
      // the host and ssrfDispatcher re-validates every redirect hop — so SSRF
      // safety is identical to a GET.
      ...(body !== undefined ? { body } : {}),
      signal: controller.signal,
      redirect: stepwise ? "manual" : "follow",
      dispatcher: ssrfDispatcher,
      // Caller headers (e.g. an upstream API key) merge over the defaults;
      // headers don't change the connection target, so SSRF safety is unaffected.
      // Conditional request. `validators` are an ETag / Last-Modified pair kept
      // from a previous fetch of this exact URL; sending them lets the origin
      // answer 304 with no body instead of shipping the whole document again.
      // Caller headers still win, so an explicit If-None-Match is never
      // overwritten by a stale stored one.
      headers: requestHeaders(headers),
    });
    if (stepwise) ({ response, refusal: hopRefusal } = await followRedirectHops(response, String(url), headers, {
      beforeRedirect,
      // Each hop is its own request: its host passes the same address check
      // as the first URL before anything is sent to it, and ssrfDispatcher
      // checks the address again at connect and connects to the one it checked.
      send: async (hopUrl, hopHeaders) => {
        assertBeforeCeiling();
        await resolvePublicAddresses(hopUrl.hostname, { via: ownUpstream ? null : "connect" });
        return fetch(hopUrl.href, { method: "GET", signal: controller.signal, redirect: "manual", dispatcher: ssrfDispatcher, headers: requestHeaders(hopHeaders) });
      },
    }));
  } catch (err) {
    // Every hop, the first included: a refused connection (no answer for the
    // name, or a private one) is one 400 with one sentence.
    if (isSsrfBlock(err)) throw ownUpstream ? ownUpstreamUnresolved(err) : badRequest(UNRESOLVED_OR_PRIVATE);
    const unavailable = lookupUnavailableIn(err);
    if (unavailable) throw lookupUnavailable(unavailable.cause);
    const timedOut = err.name === "AbortError";
    // undici's generic "fetch failed" hides the real transport error — walk
    // the cause chain for a code (ECONNRESET, UND_ERR_CONNECT_TIMEOUT, …) so
    // telemetry can tell egress problems from slow upstreams.
    let code = null;
    for (let e = err.cause; e && !code; e = e.cause) code = e.code || null;
    // A URL the caller named that gave no answer: our limit passing, or a
    // connection that failed, proves nothing about whose side it is (the URL
    // may be dead, the host slow, or our egress), so the attribution is
    // "unknown" and the advice covers both: check the URL, or retry. The hint
    // is the code a caller branches on.
    throw Object.assign(
      new Error(
        // A host this server chose is not the caller's URL to check.
        ownUpstream
          ? `A source this tool reads ${timedOut ? `did not answer within our ${Math.max(1, Math.round(timeoutMs / 1000))} s limit` : `could not be reached: ${err.message}${code ? ` (${code})` : ""}`}; your input is not the cause - retry shortly`
          : timedOut
          ? `Source URL did not respond within our ${Math.max(1, Math.round(timeoutMs / 1000))} s limit; check that the URL is correct and publicly reachable, or retry`
          : `Could not connect to source URL: ${err.message}${code ? ` (${code})` : ""}; check that the URL is correct and publicly reachable, or retry`
      ),
      // The transport code rides beside the hint (never as `code`, which
      // other readers branch on), so a reader that keeps our own egress
      // apart (OUR_EGRESS_CONNECT_CODES) can tell it from the host's answer.
      { statusCode: 504, attribution: "unknown", hint: timedOut ? "source-timeout" : "source-unreachable", ...(ownUpstream ? { ownSource: true } : {}), ...(code ? { transportCode: String(code).slice(0, 40) } : {}) }
    );
  }

  if (hopRefusal) throw hopRefusal;

  // 304 Not Modified is a SUCCESS, and it must be handled before the !ok check
  // below - `response.ok` is false for 304, so without this a conditional
  // request that worked perfectly would be reported as an upstream 4xx.
  // Only callers that asked for it (and therefore have the previous content to
  // reuse) get this; everyone else keeps the old behaviour.
  if (response.status === 304 && allowNotModified) {
    return { finalUrl: response.url, notModified: true, validators: readValidators(response) };
  }

  // Attribute upstream HTTP errors honestly. A 4xx from the upstream means the
  // caller picked a URL that doesn't serve (wrong path, 403/410, link rotted) —
  // that's caller-attributable, so surface it as 422 (Unprocessable Entity) and
  // the dashboard counts it under client_errored. A 5xx from the upstream is a
  // real upstream outage — surface as 502 and count it under server_errored. In
  // both cases the message names the upstream status so the agent knows what to
  // do next (fix the URL vs. retry later).
  // A bot challenge the response's headers declare (src/page-status.js
  // CHALLENGE_HEADERS) is a refusal whatever its status, kept as the status
  // the site sent: never a page to read, and never retried as anyone else.
  const challenged = challengeByHeaders((n) => response.headers.get(n));
  if (!response.ok || challenged) {
    const failure = !response.ok
      ? upstreamFailure(response.status, {
        retryAfter: retryAfterSeconds(response.headers.get("retry-after")),
        host: safeHostOf(response.url),
      })
      : Object.assign(new Error(`The host answered a bot challenge (HTTP ${response.status}), so the page was not read`), { statusCode: 422, upstreamStatus: response.status, attribution: "upstream-access" });
    if (challenged) Object.assign(failure, { challenge: true, hint: "bot-challenge" });
    // A caller that asked for it gets the head of the refusal's body, for its
    // own judgment of the refusal: non-enumerable, so no answer or log line
    // that spreads the error carries it.
    if (errorBodyMaxBytes > 0) {
      const head = await readErrorBodyHead(response, Math.min(errorBodyMaxBytes, 16 * 1024));
      Object.defineProperty(failure, "upstreamBody", { value: head, enumerable: false });
    }
    throw failure;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    let step;
    try {
      step = await reader.read();
    } catch (err) {
      if (controller.signal.aborted) {
        throw Object.assign(new Error(`Source URL did not finish sending within our ${Math.max(1, Math.round(timeoutMs / 1000))} s limit; check that the URL serves what you expect, or retry`), { statusCode: 504, attribution: "unknown", hint: "source-timeout" });
      }
      throw err;
    }
    const { done, value } = step;
    if (done) break;
    received += value.length;
    if (received > maxBytes) {
      reader.cancel();
      throw Object.assign(new Error(`Resource exceeds ${Math.round(maxBytes / 1048576)}MB limit`), {
        statusCode: 413,
      });
    }
    chunks.push(value);
  }
  const buffer = Buffer.concat(chunks);
  // `contentType` is surfaced so kit-specific handlers (e.g. media-kit) can
  // fail fast when the response shape obviously doesn't match what they need
  // (text/html when an audio file is expected), instead of burning a worker
  // slot on a doomed ffprobe/parse and returning a less specific error.
  const contentType = response.headers.get("content-type") || "";
  const vals = readValidators(response);
  if (binary) return { finalUrl: response.url, buffer, contentType, status: response.status, validators: vals };
  return { finalUrl: response.url, html: buffer.toString("utf-8"), contentType, status: response.status, validators: vals };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onEnd);
  }
}

/** ETag / Last-Modified off a response, or null when the origin sends neither.
 *  Returned on every safeFetch so a caller can store them and revalidate next
 *  time; null means this origin cannot be revalidated and must be re-fetched. */
function readValidators(response) {
  const etag = response.headers.get("etag");
  const lastModified = response.headers.get("last-modified");
  if (!etag && !lastModified) return null;
  return { ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}) };
}
