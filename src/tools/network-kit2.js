// Network-kit (cert + HTTP + IP) — second half of the network/security primitive
// set, complementing network-kit.js (DNS + email auth). All upstreams are free
// public infrastructure:
//
//   • cert-transparency — crt.sh (Sectigo's public CT log search) returns JSON;
//     Cert Spotter (SSLMate) is a second leg only where CERTSPOTTER_API_KEY is
//     set, read under its key and held to CERTSPOTTER_HOURLY_MAX reads an hour
//   • http-headers — direct fetch with the shared SSRF dispatcher
//   • tech-stack — safeFetch + signature scan against a small built-in table
//   • asn-info — Team Cymru's DNS-based whois (TXT records on a special zone)
//
// SSRF posture: http-headers and tech-stack route through assertPublicUrl +
// ssrfDispatcher, the same guards every URL-fetching tool in the catalog uses.
// asn-info accepts an IP literal or a hostname (resolved via the public DNS
// resolver), and the resulting reverse-lookup is to a public Team Cymru zone.
import { promises as dnsPromises } from "node:dns";
import { isIP } from "node:net";
import { assertPublicUrl, ssrfDispatcher, safeFetch, httpUrlOf } from "./fetch-guard.js";
import { assertQueryableName } from "./dns-name-filter.js";
import { normalizeHost } from "./network-kit.js";
import { readChunksCapped, decodeUtf8 } from "../capped-body.js";
import { jsonWork, JSON_WORK_MIN_BYTES } from "../json-work.js";
import { FETCH_UA } from "../user-agents.js";
import { noteHostRequest } from "../seller-load.js"; // the request log /crawler describes
import { creditAnswers, withCredit, CRTSH_ATTRIBUTION, CYMRU_ATTRIBUTION } from "../data-attribution.js";
import { relaysStrangersText } from "./provenance.js";

const USER_AGENT =
  (process.env.NETWORK_KIT_USER_AGENT || "").trim() ||
  "Agent402/1.0 (+https://agent402.tools)";
// A fetch of the URL a caller named (http-headers, tech-stack): the deployment's
// NETWORK_KIT_USER_AGENT when set, as before, else the catalog fetch string.
const CALLER_FETCH_UA = (process.env.NETWORK_KIT_USER_AGENT || "").trim() || FETCH_UA;

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

// network-kit.js's host normalizer, so an agent sending {url}, {host},
// {hostname}, {domain}, or {email} is read, and refused, the same way across
// the kit. The first key that holds a valid name wins; null when no key holds
// any text (each handler words its own 400). Text that is not a host name, or
// a name that can only be internal, is a 400 that says so.
function pickHost(input, keys = ["domain", "host", "hostname", "url", "email"]) {
  let invalid = null;
  for (const k of keys) {
    if (input && typeof input[k] === "string") {
      const h = normalizeHost(input[k]);
      if (h) return assertQueryableName(h);
      if (!invalid && input[k].trim()) invalid = k;
    }
  }
  if (invalid) throw bad(`"${invalid}" is not a valid host name. Send a public name such as "example.com"`);
  return null;
}

// ───────────────────────────────────────────────────────────── cert-transparency

// The Cert Spotter leg runs only under this deployment's own key (keyless
// queries are not offered for this use), and at most CERTSPOTTER_HOURLY_MAX
// reads in any rolling hour in this process, shared by every caller of the
// handler (domain-audit-pro's certificate probe included). No key, or the
// hour's reads spent: crt.sh alone answers.
export const CERTSPOTTER_HOURLY_MAX = 100;
// With crt.sh alone, an empty list that came back inside this long is a quick
// one (two in a row are the answer's "no certificates").
const CRT_RETRY_WITHIN_MS = 3000;
// With crt.sh alone, the reads one call may make while the log fails or
// answers an empty list it may not have finished. Its front end answers a
// degraded request in well under a second (a 404 or 502, or []) and the next
// one with rows: a call that stopped at its second or third quick read gave
// up with most of its window unspent while the log was answering other
// requests (the strict sweep read 3 rows beside a call that had read 404, []
// and 502). Reads are spaced by a pause that doubles from CRT_PAUSE_MS, so a
// degraded spell is not met with a burst, and no read starts with less than
// CRT_MIN_ROOM_MS of the window left. A 429, a 503 or an answer carrying
// Retry-After is never asked again, and every read after a call's second one
// is held to a pace shared by every call (CRT_MINUTE_MAX, below).
export const CRT_MAX_READS = 5;
const CRT_PAUSE_MS = 500;
const CRT_MIN_ROOM_MS = 1000;
// ONE WINDOW FOR THE WHOLE CALL. The log's answer time has two modes: under a
// second, or many seconds (a healthy answer measured at 8 s; some reads get no
// answer in a minute). A fixed cap per read sat just above the slow mode, so a
// healthy slow answer was reported as a failure. Every read of a call now
// shares one window: a read waits for whatever the window has left, so a
// single slow read gets all of it and the reads after a failure or an empty
// list share the rest. The window is sized to the callers that wait on this handler, the
// shortest first: a 20 s client limit in the example sweep and the 20 s
// probe limit of the domain audit, the 20 s budget the keyless data kits
// answer in (src/upstream-deadline.js HANDLER_BUDGET_MS: an answer on the
// wire while a 30 s payment authorization can still settle), and the hosted
// connector's request deadline behind them. Two seconds under the shortest
// leaves room for the round trip.
export const CERT_LOG_WINDOW_MS = 18_000;
const certLogTiming = { windowMs: CERT_LOG_WINDOW_MS, retryWithinMs: CRT_RETRY_WITHIN_MS, hedgeMs: 1500, pauseMs: CRT_PAUSE_MS, minRoomMs: CRT_MIN_ROOM_MS };
/** Test seam: run the handler on a scaled clock. Returns the restore. */
export function setCertLogTimingForTests(t = {}) {
  const before = { ...certLogTiming };
  Object.assign(certLogTiming, t);
  return () => { Object.assign(certLogTiming, before); };
}
/** The 502 of a call whose window passed with no answer: the wait it names is
 *  the window's, never a typed figure. */
export function certLogTimeoutMessage(windowMs = certLogTiming.windowMs, logs = 1) {
  return `The upstream cert transparency log${logs > 1 ? "s" : ""} did not respond within ${+(windowMs / 1000).toFixed(1)} s; try again later`;
}
/** The 502 of an empty list the log answered slowly, or one whose second
 *  read could not finish: an empty list it may not have finished is not a
 *  "no certificates" answer. */
export const CERT_LOG_UNFINISHED_MESSAGE = "The certificate log returned an empty list it may not have finished; try again shortly";
const HOUR_MS = 3_600_000;
const certspotterReads = []; // send times (ms) inside the last hour, oldest first
export function certspotterKey(env = process.env) {
  const k = String(env.CERTSPOTTER_API_KEY ?? "").trim();
  return k || null;
}
/** Take one read from the hour's budget; false when it is spent. */
export function takeCertspotterRead(now = Date.now()) {
  while (certspotterReads.length && now - certspotterReads[0] >= HOUR_MS) certspotterReads.shift();
  if (certspotterReads.length >= CERTSPOTTER_HOURLY_MAX) return false;
  certspotterReads.push(now);
  return true;
}
/** Test seam: forget the hour's reads. */
export function resetCertspotterReads() { certspotterReads.length = 0; }

// crt.sh publishes no usage policy; its operator's latest word in its own
// group is a per-address limit of a few requests a minute. A call's FIRST read
// always goes, and so does its first repeat read, the one asking again that a
// quick failure has always had (a buyer is never refused for the reads of
// others): neither is counted, so no caller's failing calls can take another
// caller's retry. Each read after those two takes one of CRT_MINUTE_MAX reads
// in any rolling minute, counted across every call of the handler in this
// process: with that many such reads in the last minute, a call stops at the
// read it has (its answer is the one it would give at CRT_MAX_READS). The
// count is per process, like the Cert Spotter hour's: this
// module keeps no shared store, so the minute's reads are divided by
// RATE_LIMIT_REPLICAS (as src/shared-limit.js divides its budgets), and the
// replicas together stay within the one figure. A crt.sh answer that carries Retry-After (any status), a 429
// or a 503 is the log saying it is busy: it ends that call's reads and stops
// every call's repeat reads, the first repeat read included, until
// Retry-After passes (CRT_BUSY_DEFAULT_MS without a readable one, at most
// CRT_BUSY_MAX_MS).
export const CRT_MINUTE_MAX = Math.max(1, Math.floor(5 / Math.max(1, Number(process.env.RATE_LIMIT_REPLICAS) || 1)));
const CRT_MINUTE_MS = 60_000;
export const CRT_BUSY_DEFAULT_MS = 60_000;
const CRT_BUSY_MAX_MS = HOUR_MS;
const crtReadTimes = []; // the newest CRT_MINUTE_MAX send times (ms), oldest first
let crtBusyUntil = 0;
function pruneCrtReads(now) {
  while (crtReadTimes.length && now - crtReadTimes[0] >= CRT_MINUTE_MS) crtReadTimes.shift();
}
/** Whether the log said it is busy and its wait has not passed: no repeat
 *  read goes, a call's first repeat read included. */
export function crtBusyNow(now = Date.now()) {
  return now < crtBusyUntil;
}
/** Whether a repeat read past a call's first could go now (reads nothing
 *  into the count). */
export function crtRepeatAllowed(now = Date.now()) {
  if (crtBusyNow(now)) return false;
  pruneCrtReads(now);
  return crtReadTimes.length < CRT_MINUTE_MAX;
}
/** Take one repeat read past a call's first from the minute's allowance;
 *  false when the log said it is busy and its wait has not passed, or the
 *  minute's reads are spent. Only these reads are counted, so the count never
 *  holds more than CRT_MINUTE_MAX. */
export function takeCrtRepeatRead(now = Date.now()) {
  if (!crtRepeatAllowed(now)) return false;
  crtReadTimes.push(now);
  return true;
}
/** A Retry-After value (delay seconds or an HTTP date) as a wait in ms, or
 *  null when absent or unreadable. */
export function retryAfterMs(value, now = Date.now()) {
  const v = String(value ?? "").trim();
  if (!v) return null;
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}
/** The log said it is busy: no repeat read, of any call, until the wait passes. */
export function noteCrtBusy(waitMs, now = Date.now()) {
  const ms = Math.min(CRT_BUSY_MAX_MS, Math.max(0, waitMs ?? CRT_BUSY_DEFAULT_MS));
  crtBusyUntil = Math.max(crtBusyUntil, now + ms);
}
/** Test seam: forget the minute's reads and any busy wait. */
export function resetCrtReads() { crtReadTimes.length = 0; crtBusyUntil = 0; }

/** The most one certificate log answer may hold. */
export const CERT_LOG_MAX_BYTES = 64 * 1024 * 1024;
/** The input checks of cert-transparency, run before payment and before any source is read. */
function readCertTransparencyInput(body) {
  const domain = pickHost(body);
  if (!domain) throw bad('Missing "domain". Send {"domain":"example.com"} (also accepts host/hostname/url/email)');
  return { domain };
}

async function certTransparencyHandler(body) {
  const { domain } = readCertTransparencyInput(body);
  const includeExpired = body?.includeExpired === true;
  const limit = Math.max(1, Math.min(500, Number(body?.limit) || 50));

  // A JSON GET on the shared SSRF dispatcher, ended when the call's window
  // (CERT_LOG_WINDOW_MS, counted from the handler's first read) passes. Maps a
  // non-ok upstream to a retryable 502 (5xx, and crt.sh's mislabelled 404 — see
  // below) or a client 422; the window passing throws a bare AbortError.
  const { windowMs, retryWithinMs, hedgeMs, pauseMs, minRoomMs } = certLogTiming;
  const windowEndsAt = Date.now() + windowMs;
  async function fetchJson(url, label, extraHeaders = {}, meta = null, listLimit = 0) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, windowEndsAt - Date.now()));
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        dispatcher: ssrfDispatcher,
        headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...extraHeaders },
      });
      // The log saying it is busy (see noteCrtBusy): Retry-After on any
      // answer, a 429 or a 503. The call's reads end and repeat reads pause.
      if (meta) {
        const retryAfter = res.headers?.get?.("retry-after") ?? null;
        if (retryAfter != null || res.status === 429 || res.status === 503) {
          meta.busy = true;
          noteCrtBusy(retryAfterMs(retryAfter));
        }
      }
      // crt.sh's nginx front-end mislabels backend failures: a timed-out query
      // comes back as HTTP 404 whose BODY is a "502 Bad Gateway" page. A real
      // no-results query returns 200 with [], so 404 here is never a genuine
      // answer — treat it as a retryable upstream failure, not a client error.
      // A 429 is the log rate-limiting this server, never a fault in the
      // caller's domain: an upstream failure too.
      if (!res.ok) {
        const e = bad(`${label} returned HTTP ${res.status}`, res.status >= 500 || res.status === 404 || res.status === 429 ? 502 : 422);
        if (res.status === 429) e.rateLimited = true;
        if (meta?.busy) e.busy = true;
        throw e;
      }
      // A list past the cap is the log failing this call, never a short list:
      // the second log answers, or the call is a 502, not charged.
      const { chunks, length, truncated } = await readChunksCapped(res, CERT_LOG_MAX_BYTES);
      if (truncated) throw Object.assign(bad(`${label} returned a list over ${CERT_LOG_MAX_BYTES / 1048576} MB, too large to read; search a narrower subdomain`, 502), { tooLarge: true });
      const notJson = () => bad(`${label} returned non-JSON - try again later`, 502);
      // A long list is parsed in a worker (src/json-work.js), which answers its
      // length and the rows one answer can use: 30 MB held the loop 150 ms.
      if (listLimit && length >= JSON_WORK_MIN_BYTES) {
        // Each piece is handed over, not copied, and the thread joins them (one
        // that shares its memory with others is copied first: it is small).
        const own = chunks.map((c) => (c.byteLength === c.buffer.byteLength ? c : new Uint8Array(c)));
        let read;
        try { read = await jsonWork("certs", { chunks: own, limit: listLimit }, own.map((c) => c.buffer)); }
        catch { throw bad(`${label}'s list could not be read - try again later`, 502); }
        if (read.notJson) throw notJson();
        return read.notList ? null : Object.assign(read.rows, { listTotal: read.total });
      }
      try { return JSON.parse(decodeUtf8(Buffer.concat(chunks, length))); } catch { throw notJson(); }
    } finally {
      clearTimeout(timer);
    }
  }

  // A CT search answers a JSON list, an empty one when nothing was issued. A
  // degraded front end can answer 200 with something else (an error object);
  // read as a list that would be a false "no certificates" sold as an answer,
  // so it is the same retryable upstream failure as a 5xx.
  const rowsOf = (rows, label) => {
    if (Array.isArray(rows)) return rows;
    throw bad(`${label} answered something other than a list of certificates - try again later`, 502);
  };

  // Map each CT-log source's raw rows to our normalized cert shape (deduped, capped).
  const mapCrtSh = (rows) => {
    const seen = new Set(), certs = [];
    for (const r of rows) {
      const key = r.serial_number || `${r.issuer_ca_id}-${r.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const sans = String(r.name_value || "").split("\n").map(s => s.trim()).filter(Boolean);
      certs.push({ id: r.id, serial: r.serial_number || null, issuer: r.issuer_name || null,
        commonName: r.common_name || null, sans, notBefore: r.not_before || null, notAfter: r.not_after || null });
      if (certs.length >= limit) break;
    }
    return { certs, total: rows.listTotal ?? rows.length };
  };
  const mapCertspotter = (rows) => {
    const seen = new Set(), certs = [];
    for (const r of rows) {
      const key = r.cert_sha256 || r.id;
      if (seen.has(key)) continue;
      seen.add(key);
      const sans = Array.isArray(r.dns_names) ? r.dns_names.map(s => String(s).trim()).filter(Boolean) : [];
      // certspotter returns issuances regardless of expiry; honor includeExpired
      // by dropping already-expired certs when the caller didn't ask for them.
      if (!includeExpired && r.not_after && Date.parse(r.not_after) < Date.now()) continue;
      certs.push({ id: r.id ?? null, serial: null, issuer: r.issuer?.name || r.issuer?.friendly_name || null,
        commonName: sans[0] || null, sans, notBefore: r.not_before || null, notAfter: r.not_after || null });
      if (certs.length >= limit) break;
    }
    return { certs, total: certs.length };
  };

  // crt.sh (richer, but often SLOW — many seconds even when healthy, and
  // has outages) and certspotter (faster, smaller window) are two independent CT
  // logs. With a Cert Spotter key we HEDGE: fire crt.sh, and if it hasn't
  // answered within HEDGE_MS also fire certspotter (when the hour's reads
  // allow), then take whichever SUCCEEDS first; 502 only if BOTH fail. With no
  // key the certspotter leg never runs and crt.sh alone answers.
  const q = encodeURIComponent("%." + domain);
  const crtUrl = `https://crt.sh/?q=${q}&output=json${includeExpired ? "" : "&exclude=expired"}`;
  const csUrl = `https://api.certspotter.com/v1/issuances?domain=${encodeURIComponent(domain)}&include_subdomains=true&expand=dns_names&expand=issuer`;
  const HEDGE_MS = hedgeMs;

  const csKey = certspotterKey();
  const crtRead = () => {
    const meta = { busy: false };
    return fetchJson(crtUrl, "crt.sh", {}, meta, limit).then((rows) => ({ source: "crt.sh", ...mapCrtSh(rowsOf(rows, "crt.sh")), doneAt: Date.now(), busy: meta.busy }),
      (e) => { if (meta.busy && e && typeof e === "object") e.busy = true; throw e; });
  };
  const crtStarted = Date.now();
  const crtP = crtRead();
  let csP = null;
  const fireCertspotter = () => (csP ??= takeCertspotterRead()
    ? fetchJson(csUrl, "certspotter", { Authorization: `Bearer ${csKey}` }).then((rows) => ({ source: "certspotter", ...mapCertspotter(rowsOf(rows, "certspotter")) }))
    : Promise.reject(Object.assign(bad("the second CT search's hourly reads are spent", 502), { budget: true })));
  // Resolve on the FIRST fulfillment; reject with the first error only once ALL reject.
  const firstSuccess = (ps) => new Promise((resolve, reject) => {
    let pending = ps.length, firstErr = null;
    // A leg that was never sent (the hour's reads spent) reports only when nothing else failed.
    for (const p of ps) p.then(resolve, (e) => { if (!firstErr || firstErr.budget) firstErr = e; if (--pending === 0) reject(firstErr); });
  });

  let result, hedgeTimer;
  if (!csKey) {
    // crt.sh alone. Its front end answers a degraded request quickly (a 404
    // or 502, or an empty list for a domain that holds certificates) and the
    // next request with rows, and a healthy answer can take many seconds. So
    // a failure or an empty list is asked again, after a pause that doubles,
    // while the window has room and the call has reads left (CRT_MAX_READS):
    // rows serve at once; two quick empty lists in a row are the answer (a
    // real empty one, as far as the log can say). A 429, a client error, a
    // read that could not connect or the window passing ends the reads, and
    // so does the log saying it is busy (for every call, until its wait
    // passes) or, past the call's first repeat read, which always goes, the
    // minute's repeat reads being spent (CRT_MINUTE_MAX, shared by every
    // call). With
    // no rows and no such answer, a call that read an empty list is a 502 that
    // says the list may be unfinished, never "no certificates"; one that read
    // none answers the log's last failing status, else the window's passing.
    let err = null, statusErr = null, sawEmpty = false, quickEmpties = 0, reads = 0;
    let pending = crtP, readStarted = crtStarted;
    for (;;) {
      reads++;
      let read = null;
      try { read = await pending; err = null; } catch (e) { err = e; if (e?.statusCode) statusErr = e; }
      const quick = Date.now() - readStarted < retryWithinMs;
      if (read && read.total > 0) { result = read; break; }
      if (read) {
        sawEmpty = true;
        quickEmpties = quick ? quickEmpties + 1 : 0;
        if (quickEmpties >= 2) { result = read; break; }
      } else {
        quickEmpties = 0;
        if (err?.statusCode !== 502 || err.rateLimited || err.tooLarge) break;
      }
      if (read?.busy || err?.busy) break;
      if (reads >= CRT_MAX_READS) break;
      const pause = pauseMs * 2 ** (reads - 1);
      if (windowEndsAt - Date.now() - pause < minRoomMs) break;
      // The call's first repeat read is its own; later ones share the minute's.
      const ownRepeat = reads === 1;
      if (ownRepeat ? crtBusyNow() : !crtRepeatAllowed()) break;
      await new Promise((resolve) => setTimeout(resolve, pause));
      if (ownRepeat ? crtBusyNow() : !takeCrtRepeatRead()) break;
      readStarted = Date.now();
      pending = crtRead();
    }
    if (!result) {
      if (sawEmpty) throw bad(CERT_LOG_UNFINISHED_MESSAGE, 502);
      if (err?.statusCode) throw err;
      if (statusErr && err?.name === "AbortError") throw statusErr;
      throw bad(err?.name === "AbortError" ? certLogTimeoutMessage(windowMs) : `Could not reach a cert transparency log: ${err?.message}`, 502);
    }
  } else try {
    // Give crt.sh a head start; if it wins within HEDGE_MS, certspotter never fires.
    result = await Promise.race([
      crtP,
      new Promise((_, rej) => { hedgeTimer = setTimeout(() => rej(new Error("HEDGE")), HEDGE_MS); }),
    ]);
  } catch {
    // crt.sh failed fast OR is still pending at HEDGE_MS → bring certspotter in and
    // take whichever of the two succeeds first.
    fireCertspotter();
    try {
      result = await firstSuccess([crtP, csP]);
    } catch (bothFailed) {
      if (bothFailed?.statusCode) throw bothFailed; // an upstream-status 502 already carries a clear message
      throw bad(bothFailed?.name === "AbortError" ? certLogTimeoutMessage(windowMs, 2) : `Could not reach a cert transparency log: ${bothFailed?.message}`, 502);
    }
  } finally {
    clearTimeout(hedgeTimer);
  }
  // With the key, an empty crt.sh list is checked against the second log
  // (under its hourly reads): its certificates answer when it holds any, and
  // otherwise, or when it fails or its reads are spent, the empty list stands.
  // An empty crt.sh list that came back slowly stands only when the second
  // log confirms it empty; with that log failing or its reads spent it is the
  // unfinished list's 502, never a "no certificates".
  if (csKey && result.source === "crt.sh" && result.total === 0) {
    const crtSlow = Number(result.doneAt) - crtStarted >= retryWithinMs;
    let confirmed = false;
    try { const cs = await fireCertspotter(); confirmed = true; if (cs.certs.length) result = cs; } catch { /* the empty list stands, unless it came slowly */ }
    if (!confirmed && crtSlow) throw bad(CERT_LOG_UNFINISHED_MESSAGE, 502);
  }
  const { certs, total, source } = result;

  // Surface the unique subdomain set — the most actionable output for a
  // security audit ("what subdomains do we have certs for?").
  const subdomains = new Set();
  for (const c of certs) {
    for (const s of c.sans) {
      if (!s.startsWith("*.") && s.endsWith(domain)) subdomains.add(s.toLowerCase());
    }
  }

  const answer = {
    domain,
    count: certs.length,
    truncated: total > certs.length,
    subdomains: [...subdomains].sort(),
    certs,
    source,
    queriedAt: new Date().toISOString(),
  };
  // crt.sh's credit rides the answers it served.
  return source === "crt.sh" ? withCredit(answer, CRTSH_ATTRIBUTION) : answer;
}

// ───────────────────────────────────────────────────────────── http-headers

// Security headers we recognize, with a presence-only scoring weight (0–100).
const SECURITY_HEADERS = [
  { key: "strict-transport-security", short: "HSTS", weight: 20 },
  { key: "content-security-policy",    short: "CSP",  weight: 25 },
  { key: "x-frame-options",            short: "XFO",  weight: 10 },
  { key: "x-content-type-options",     short: "XCTO", weight: 10 },
  { key: "referrer-policy",            short: "RP",   weight: 10 },
  { key: "permissions-policy",         short: "PP",   weight: 10 },
  // The three cross-origin isolation headers are ADVISORY: COEP require-corp
  // breaks third-party assets (Google Fonts included) and only matters for a
  // site that needs cross-origin isolation, so their absence is a design
  // choice, not a miss. Reported, never scored (score = the six above, scaled).
  { key: "cross-origin-opener-policy", short: "COOP", weight: 0, advisory: true },
  { key: "cross-origin-resource-policy", short: "CORP", weight: 0, advisory: true },
  { key: "cross-origin-embedder-policy", short: "COEP", weight: 0, advisory: true },
];
const SCORED_WEIGHT = SECURITY_HEADERS.reduce((a, d) => a + d.weight, 0);
// A CSP that allows inline script protects against very little; scored as a
// weak header (half its weight) and named in the warnings. Exported for tests.
export function cspQuality(value) {
  const v = String(value || "");
  if (!v) return null;
  const script = /script-src\s+([^;]+)/i.exec(v)?.[1] || /default-src\s+([^;]+)/i.exec(v)?.[1] || "";
  const unsafeInline = /'unsafe-inline'/i.test(script) && !/'nonce-|'sha(256|384|512)-|'strict-dynamic'/i.test(script);
  const unsafeEval = /'unsafe-eval'/i.test(script);
  const wildcard = /(^|\s)\*(\s|$)/.test(script) || /https?:(\s|$)/i.test(script);
  return { strict: !unsafeInline && !wildcard, unsafeInline, unsafeEval, wildcard, reportOnly: false };
}

export function analyzeSecurity(headers) {
  const findings = [];
  let score = 0;
  const warnings = [];
  for (const def of SECURITY_HEADERS) {
    const v = headers[def.key];
    if (v) {
      let w = def.weight;
      if (def.key === "content-security-policy") {
        const q = cspQuality(v);
        if (q && !q.strict) { w = Math.round(def.weight / 2); warnings.push(`CSP is present but ${q.unsafeInline ? "allows 'unsafe-inline' script" : "allows scripts from any host"}${q.unsafeEval ? " and 'unsafe-eval'" : ""} - it blocks little; use nonces or hashes (scored at half weight)`); }
      }
      score += w;
      findings.push({ header: def.short, present: true, value: v, ...(def.advisory ? { advisory: true } : {}) });
    } else {
      findings.push({ header: def.short, present: false, value: null, ...(def.advisory ? { advisory: true, note: "advisory: only needed for cross-origin isolation; not scored" } : {}) });
    }
  }
  if (!headers["content-security-policy"] && headers["content-security-policy-report-only"]) warnings.push("CSP is report-only (not enforced) - a fine first step; switch to Content-Security-Policy once the reports are clean");
  score = Math.round((score / SCORED_WEIGHT) * 100);
  // Penalize a weak HSTS — under 6 months is widely considered too short to
  // protect against an active downgrade attack.
  const hsts = headers["strict-transport-security"];
  if (hsts) {
    const m = hsts.match(/max-age\s*=\s*(\d+)/i);
    const seconds = m ? parseInt(m[1], 10) : 0;
    if (seconds < 15552000) warnings.push("HSTS max-age is below 180 days (recommended ≥6mo)");
    if (!/includeSubDomains/i.test(hsts)) warnings.push("HSTS does not includeSubDomains");
  }
  // Informational, not a finding: the platform is equally visible from the
  // CNAME target and IP range, and an edge-injected Server header cannot be
  // removed from app config anyway. X-Powered-By names the framework and
  // version, which the app CAN remove.
  if (headers["server"]) warnings.push(`info: Server header names the platform (${headers["server"]}); also visible from DNS, low value to hide`);
  if (headers["x-powered-by"]) warnings.push(`X-Powered-By names the framework: ${headers["x-powered-by"]} (remove it in the app)`);
  return { score: Math.min(100, score), findings, warnings };
}

function headersMethodOf(body) {
  const method = String(body?.method || "GET").toUpperCase();
  if (!["GET", "HEAD"].includes(method)) throw bad('"method" must be GET or HEAD');
  return method;
}
/** The input checks of http-headers. */
function readHttpHeadersInput(body) {
  const raw = body?.url || body?.href || body?.target;
  if (typeof raw !== "string" || !raw.trim()) throw bad('Missing "url". Send {"url":"https://example.com"}');
  httpUrlOf(raw);
  return { raw, method: headersMethodOf(body) };
}
async function httpHeadersHandler(body) {
  const { raw, method } = readHttpHeadersInput(body);
  const parsed = await assertPublicUrl(raw);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  let response;
  try {
    noteHostRequest(String(parsed), "fetch");
    response = await fetch(parsed, {
      method,
      signal: controller.signal,
      redirect: "follow",
      dispatcher: ssrfDispatcher,
      headers: { "User-Agent": CALLER_FETCH_UA, Accept: "*/*" },
    });
  } catch (err) {
    if (err.name === "AbortError") throw bad("Target did not respond within 10s", 504);
    throw bad(`Could not reach target: ${err.message}`, 502);
  } finally {
    clearTimeout(timer);
  }
  // FR4-07: we only want headers — CANCEL the body, don't drain it. Draining
  // (arrayBuffer) after the timeout was cleared would buffer an unbounded /
  // slow-streamed body from a user-controlled URL with no cap or deadline.
  try { await response.body?.cancel(); } catch { /* ignore */ }

  const headers = {};
  for (const [k, v] of response.headers.entries()) headers[k.toLowerCase()] = v;
  const security = analyzeSecurity(headers);

  return {
    url: parsed.toString(),
    finalUrl: response.url,
    status: response.status,
    statusText: response.statusText,
    redirected: response.redirected,
    httpVersion: null, // Node fetch does not expose this; reserved for future use.
    headers,
    security,
    fetchedAt: new Date().toISOString(),
  };
}

// ───────────────────────────────────────────────────────────── tech-stack

// Compact signature table. Each entry: { category, name, header, headerValue, html, generator }.
// At least one of header/html/generator must match. Header values are
// case-insensitive substring matches; HTML matches are regex; generator matches
// the <meta name="generator"> content (substring, case-insensitive).
const TECH_SIGNATURES = [
  // CDN / edge
  { category: "cdn", name: "Cloudflare",     header: "cf-ray" },
  { category: "cdn", name: "Cloudflare",     header: "server", headerValue: "cloudflare" },
  { category: "cdn", name: "Vercel",         header: "x-vercel-id" },
  { category: "cdn", name: "Vercel",         header: "server", headerValue: "vercel" },
  { category: "cdn", name: "Netlify",        header: "server", headerValue: "netlify" },
  { category: "cdn", name: "Fastly",         header: "x-served-by", headerValue: "cache-" },
  { category: "cdn", name: "Fastly",         header: "x-fastly-request-id" },
  { category: "cdn", name: "Amazon CloudFront", header: "x-amz-cf-id" },
  { category: "cdn", name: "Akamai",         header: "x-akamai-transformed" },
  { category: "cdn", name: "Bunny",          header: "server", headerValue: "bunnycdn" },
  // Web servers
  { category: "server", name: "nginx",       header: "server", headerValue: "nginx" },
  { category: "server", name: "Apache",      header: "server", headerValue: "apache" },
  { category: "server", name: "Caddy",       header: "server", headerValue: "caddy" },
  { category: "server", name: "LiteSpeed",   header: "server", headerValue: "litespeed" },
  { category: "server", name: "Microsoft IIS", header: "server", headerValue: "iis" },
  // Languages / runtimes
  { category: "language", name: "PHP",       header: "x-powered-by", headerValue: "php" },
  { category: "language", name: "ASP.NET",   header: "x-powered-by", headerValue: "asp.net" },
  { category: "language", name: "Express",   header: "x-powered-by", headerValue: "express" },
  { category: "language", name: "Ruby on Rails", header: "x-powered-by", headerValue: "rails" },
  // Frameworks (HTML signals)
  { category: "framework", name: "Next.js",  html: /id=["']__next["']|\/_next\/static\//i },
  { category: "framework", name: "Nuxt",     html: /id=["']__nuxt["']|\/_nuxt\//i },
  { category: "framework", name: "SvelteKit", html: /data-svelte|kit\.start\(/i },
  { category: "framework", name: "Remix",    html: /window\.__remixContext|\/build\/_assets\//i },
  { category: "framework", name: "Astro",    html: /astro-island|<astro-/i },
  { category: "framework", name: "React",    html: /data-reactroot|data-reactid/i },
  { category: "framework", name: "Vue.js",   html: /id=["']app["'][^>]{0,200}data-v-app|__vue__/i },
  { category: "framework", name: "Angular",  html: /ng-version=|ng-app=/i },
  // CMS / generator
  { category: "cms", name: "WordPress",      html: /\/wp-content\/|\/wp-includes\//i },
  { category: "cms", name: "WordPress",      generator: "wordpress" },
  { category: "cms", name: "Drupal",         generator: "drupal" },
  { category: "cms", name: "Joomla",         generator: "joomla" },
  { category: "cms", name: "Ghost",          generator: "ghost" },
  { category: "cms", name: "Hugo",           generator: "hugo" },
  { category: "cms", name: "Jekyll",         generator: "jekyll" },
  { category: "cms", name: "Webflow",        html: /webflow\.com\/|data-wf-page/i },
  { category: "cms", name: "Shopify",        html: /cdn\.shopify\.com|Shopify\.theme/i },
  { category: "cms", name: "Wix",            html: /static\.wixstatic\.com|wix-warmup-data/i },
  { category: "cms", name: "Squarespace",    html: /static\.squarespace\.com|Static\.SQUARESPACE_CONTEXT/i },
  // Analytics
  { category: "analytics", name: "Google Analytics", html: /googletagmanager\.com\/gtag|google-analytics\.com\/ga\.js|gtag\(['"]config/i },
  { category: "analytics", name: "Google Tag Manager", html: /googletagmanager\.com\/gtm/i },
  { category: "analytics", name: "PostHog",  html: /posthog\.com\/static|posthog\.init\(/i },
  { category: "analytics", name: "Mixpanel", html: /cdn\.mixpanel\.com|mixpanel\.init\(/i },
  { category: "analytics", name: "Segment",  html: /cdn\.segment\.com|analytics\.load\(/i },
  { category: "analytics", name: "Hotjar",   html: /static\.hotjar\.com/i },
  { category: "analytics", name: "Plausible", html: /plausible\.io\/js/i },
  { category: "analytics", name: "Fathom",   html: /cdn\.usefathom\.com/i },
  // Payments
  { category: "payments", name: "Stripe",    html: /js\.stripe\.com|stripe\.com\/v3/i },
  { category: "payments", name: "PayPal",    html: /paypal\.com\/sdk\/js/i },
];

function extractGenerator(html) {
  // One tag at a time: a tag ends at the next "<" or ">".
  for (const [, tag] of html.matchAll(/<meta\s([^<>]{0,3000})/gi)) {
    const name = /name=["']generator["']/i.exec(tag);
    const content = name && /content=["']([^"']{1,300})["']/i.exec(tag.slice(name.index + name[0].length));
    if (content) return content[1].toLowerCase();
  }
  return "";
}

function detectTech(headers, html) {
  const hits = new Map();
  const generator = extractGenerator(html);
  for (const sig of TECH_SIGNATURES) {
    let matched = false;
    if (sig.header) {
      const v = headers[sig.header];
      if (v) {
        if (!sig.headerValue || v.toLowerCase().includes(sig.headerValue)) matched = true;
      }
    }
    if (!matched && sig.html && sig.html.test(html)) matched = true;
    if (!matched && sig.generator && generator.includes(sig.generator)) matched = true;
    if (matched) {
      const key = `${sig.category}::${sig.name}`;
      if (!hits.has(key)) hits.set(key, { category: sig.category, name: sig.name });
    }
  }
  return [...hits.values()];
}
/** The input checks of tech-stack, run before payment and before any source is read. */
function readTechStackInput(body) {
  const raw = body?.url || body?.href || body?.target;
  if (typeof raw !== "string" || !raw.trim()) throw bad('Missing "url". Send {"url":"https://example.com"}');
  httpUrlOf(raw);
  return { raw };
}

async function techStackHandler(body) {
  const { raw } = readTechStackInput(body);
  // safeFetch handles SSRF, redirects, size cap, timeout, and honest 4xx/5xx
  // attribution. We just need the final HTML + headers. 2MB cap — modern SPA
  // homepages (Stripe, Vercel) can exceed 256KB easily; the signature scan
  // below only reads substrings so memory is bounded regardless of page size.
  const { finalUrl, html } = await safeFetch(raw, { maxBytes: 2 * 1024 * 1024, userAgent: CALLER_FETCH_UA });
  // safeFetch doesn't return response headers — re-fetch HEAD for headers only.
  // If HEAD is rejected, fall back to an empty headers object: the HTML signals
  // alone still catch most frameworks/CMSes.
  let headers = {};
  try {
    const parsed = await assertPublicUrl(finalUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      noteHostRequest(String(parsed), "fetch");
      const r = await fetch(parsed, {
        method: "HEAD",
        signal: controller.signal,
        redirect: "follow",
        dispatcher: ssrfDispatcher,
        headers: { "User-Agent": CALLER_FETCH_UA, Accept: "*/*" },
      });
      for (const [k, v] of r.headers.entries()) headers[k.toLowerCase()] = v;
    } finally { clearTimeout(timer); }
  } catch { /* HEAD-failure tolerated; HTML still drives detection */ }

  const detected = detectTech(headers, html);
  const byCategory = {};
  for (const d of detected) {
    if (!byCategory[d.category]) byCategory[d.category] = [];
    byCategory[d.category].push(d.name);
  }
  return {
    url: finalUrl,
    detected,
    byCategory,
    generator: extractGenerator(html) || null,
    server: headers["server"] || null,
    poweredBy: headers["x-powered-by"] || null,
    fetchedAt: new Date().toISOString(),
  };
}

// ───────────────────────────────────────────────────────────── asn-info

// Team Cymru exposes IP→ASN mapping via specially-formatted DNS TXT queries:
//   <reverse-ip>.origin.asn.cymru.com → "AS | prefix | CC | registry | date"
//   AS<num>.asn.cymru.com             → "AS | CC | registry | date | name"
// This is free, fast, unauthenticated, and pure DNS — no HTTPS upstream needed.
// Docs: https://team-cymru.com/community-services/ip-asn-mapping/
function reverseIpv4(ip) {
  return ip.split(".").reverse().join(".");
}

// Team Cymru's zone is answered fine by the big public resolvers even when a
// host's own resolver returns SERVFAIL or never answers it (seen on CI runners).
// The host resolver is asked first; the public resolvers are asked too when it
// fails with a resolver failure or has not answered within CYMRU_HEDGE_MS, and
// the first answer wins (the other lookup is canceled). ENOTFOUND and ENODATA
// are answers from either side and pass through.
const CYMRU_FALLBACK_SERVERS = Object.freeze(["8.8.8.8", "9.9.9.9", "1.1.1.1"]);
const RESOLVER_FAILURE = new Set(["ESERVFAIL", "ETIMEOUT", "ETIMEDOUT", "ECONNREFUSED", "EREFUSED", "ECONNRESET", "ECANCELLED"]);
// One resolver per lookup, so a lookup that lost (or ran out of time) is
// canceled on its own, never another call's. The host resolver keeps the
// system's own settings and timeouts.
function resolverTxt(name, signal, servers, opts) {
  const r = servers ? new dnsPromises.Resolver(opts) : new dnsPromises.Resolver();
  if (servers) r.setServers([...servers]);
  const cancel = () => { try { r.cancel(); } catch { /* ignore */ } };
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  return r.resolveTxt(name).finally(() => { signal?.removeEventListener("abort", cancel); cancel(); });
}
/** The public fallback: a TXT lookup through `servers` in list order. The
 *  first is asked at once and each next one only when every server asked so
 *  far has failed or `stepMs` has passed with no answer. A server that is
 *  slow is not given up on when the next is asked: every asked server keeps
 *  its own lookup (one query, never resent: a resend gets a new id and the
 *  answer to the first query would be dropped) until its own timeout or the
 *  caller's signal, and the first answer wins, so a cold cache that answers
 *  after the next server was asked still answers. A server that
 *  failed outright brings the next one forward. Rejects with the last
 *  failure once every server has failed; an authoritative "no such name"
 *  (ENOTFOUND, ENODATA) is an answer and ends the lookup. Before this the
 *  servers were one resolver's list, which gave up on each in turn: the
 *  first had about twice its wait and the last too little of the owner
 *  deadline to answer (issue #2083). Exported so a test can point it at
 *  servers of its own. */
export const serialResolveTxt = (servers, stepMs = CYMRU_PUBLIC_SERVER_MS) => (name, signal) => new Promise((resolve, reject) => {
  const list = [...servers], legs = [];
  let next = 0, failed = 0, done = false, timer = null;
  const finish = (fn, v) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    for (const c of legs) c.abort();
    fn(v);
  };
  const onAbort = () => finish(reject, Object.assign(new Error(`queryTxt ECANCELLED ${name}`), { code: "ECANCELLED" }));
  const askNext = () => {
    clearTimeout(timer);
    if (done || next >= list.length) return;
    const c = new AbortController();
    legs.push(c);
    resolverTxt(name, c.signal, [list[next++]], { timeout: Math.max(stepMs, CYMRU_PUBLIC_ANSWER_MS), tries: 1 }).then((r) => finish(resolve, r), (e) => {
      if (done) return;
      if (!RESOLVER_FAILURE.has(e?.code)) return finish(reject, e);
      if (++failed === list.length) return finish(reject, e);
      if (failed === legs.length) askNext();
    });
    if (next < list.length) timer = setTimeout(askNext, stepMs);
  };
  if (signal?.aborted) return onAbort();
  signal?.addEventListener("abort", onAbort, { once: true });
  if (!list.length) return finish(reject, Object.assign(new Error(`queryTxt ESERVFAIL ${name}`), { code: "ESERVFAIL" }));
  askNext();
});
const hostResolveTxt = (name, signal) => resolverTxt(name, signal, null);
const publicResolveTxt = (name, signal) => serialResolveTxt(CYMRU_FALLBACK_SERVERS)(name, signal);
// The lookups the handler makes; a test swaps them to prove the handler goes
// through cymruTxt with the public fallback (setCymruLookups). Each is called
// as (name, signal) and the signal aborts when the lookup is no longer wanted.
// The owner lookup (the AS's name) is the second query and only adds a name
// to an answer that already holds the origin record: it gets a deadline of
// its own, inside which the host resolver and the public fallback both run
// (the fallback from CYMRU_HEDGE_MS on, or at once when the host resolver
// did not answer this call's origin lookup), so a resolver that never answers
// cannot hold the call or keep the fallback from answering.
export const ASN_OWNER_LOOKUP_MS = 3_000;
export const CYMRU_HEDGE_MS = 1_000;
// How long the public fallback waits for an answer before it also asks the
// next server (serialResolveTxt). Sized for the owner lookup: the fallback
// starts at most CYMRU_HEDGE_MS into a deadline of ASN_OWNER_LOOKUP_MS, and
// every listed server has to be asked in what is left. A wait as long as that
// deadline would leave the servers after the first never asked.
export const CYMRU_PUBLIC_SERVER_MS = 600;
// How long one public server's own lookup waits for its answer (the resolver
// timeout; the caller's deadline ends it sooner).
export const CYMRU_PUBLIC_ANSWER_MS = 2_000;
// The origin lookup (the first query) has a deadline too: once its public
// fallback starts (at once when the host resolver fails, else at
// CYMRU_HEDGE_MS), the whole lookup gets this long to answer, whatever the
// host resolver is still doing. A host resolver that fails at once and public
// servers that never answer end in a 502 after this long, never later; a
// hung host resolver ends at CYMRU_HEDGE_MS plus this. Long enough for a
// public server that answers in about 1.5 s, and for the second one asked.
export const ASN_ORIGIN_FALLBACK_MS = 2_200;
const CYMRU_DEFAULT_LOOKUPS = Object.freeze({ primary: hostResolveTxt, fallback: publicResolveTxt, ownerMs: ASN_OWNER_LOOKUP_MS, hedgeMs: CYMRU_HEDGE_MS, originFallbackMs: ASN_ORIGIN_FALLBACK_MS });
let cymruLookups = CYMRU_DEFAULT_LOOKUPS;
export function setCymruLookups(next) { cymruLookups = next ? { ...CYMRU_DEFAULT_LOOKUPS, ...next } : CYMRU_DEFAULT_LOOKUPS; }
export const CYMRU_FALLBACK = CYMRU_FALLBACK_SERVERS;
/** A TXT lookup in the Cymru zone: the host resolver, hedged by the public
 *  resolvers (see above). Resolves with the first answer; rejects with the
 *  first authoritative "no such name", or, when both sides fail, with the
 *  fallback's error. `signal` cancels both lookups. `onAnswer` is told which
 *  side answered ("primary" or "fallback"). `fallbackMs`, when set, is a
 *  deadline that starts with the fallback: past it the lookup rejects with
 *  ETIMEOUT and both lookups are canceled. */
export function cymruTxt(name, { primary = cymruLookups.primary, fallback = cymruLookups.fallback, hedgeMs = cymruLookups.hedgeMs, fallbackMs, signal, onAnswer } = {}) {
  return new Promise((resolve, reject) => {
    const legs = [];
    let done = false, hedge = null, deadline = null, primaryFailed = false, fallbackErr = null;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(hedge);
      clearTimeout(deadline);
      signal?.removeEventListener("abort", onAbort);
      for (const c of legs) c.abort();
      fn(v);
    };
    const onAbort = () => finish(reject, Object.assign(new Error(`queryTxt ECANCELLED ${name}`), { code: "ECANCELLED" }));
    const run = (lookup, leg, onFail) => {
      const c = new AbortController();
      legs.push(c);
      Promise.resolve().then(() => lookup(name, c.signal)).then((r) => {
        if (!done) { try { onAnswer?.(leg); } catch { /* a caller's note never changes the answer */ } }
        finish(resolve, r);
      }, (e) => { if (!done) onFail(e); });
    };
    const startFallback = () => {
      clearTimeout(hedge);
      if (done || legs.length > 1) return;
      if (Number.isFinite(fallbackMs) && fallbackMs >= 0) {
        deadline = setTimeout(() => finish(reject, Object.assign(new Error(`queryTxt ETIMEOUT ${name}`), { code: "ETIMEOUT" })), fallbackMs);
      }
      run(fallback, "fallback", (e) => {
        fallbackErr = e;
        // A resolver failure here waits for the host resolver, unless it failed too.
        if (!RESOLVER_FAILURE.has(e?.code) || primaryFailed) finish(reject, e);
      });
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    run(primary, "primary", (e) => {
      if (!RESOLVER_FAILURE.has(e?.code)) return finish(reject, e);
      primaryFailed = true;
      if (fallbackErr) return finish(reject, fallbackErr);
      startFallback();
    });
    if (Number.isFinite(hedgeMs) && hedgeMs >= 0) hedge = setTimeout(startFallback, hedgeMs);
  });
}

/** asn-info's input checks: an IPv4 address, or a host name to resolve. */
function checkAsnInput(body) {
  const ip = body?.ip || body?.address;
  if (!ip && pickHost(body, ["host", "hostname", "domain", "url", "email"])) return;
  if (typeof ip !== "string" || !ip.trim()) throw bad('Missing "ip" or "host". Send {"ip":"8.8.8.8"} or {"host":"google.com"}');
  if (isIP(ip.trim()) !== 4) throw bad('asn-info currently supports IPv4 only - pass an IPv4 address', 422);
}

async function asnInfoHandler(body) {
  let ip = body?.ip || body?.address;
  if (!ip) {
    const host = pickHost(body, ["host", "hostname", "domain", "url", "email"]);
    if (host) {
      assertQueryableName(host);
      try { ip = (await dnsPromises.lookup(host, { family: 4 })).address; }
      catch { throw bad(`Could not resolve "${host}" to an IPv4 address`, 422); }
    }
  }
  if (typeof ip !== "string" || !ip.trim()) {
    throw bad('Missing "ip" or "host". Send {"ip":"8.8.8.8"} or {"host":"google.com"}');
  }
  ip = ip.trim();
  if (isIP(ip) !== 4) throw bad('asn-info currently supports IPv4 only - pass an IPv4 address', 422);

  const originHost = `${reverseIpv4(ip)}.origin.asn.cymru.com`;
  let originTxt, originFrom = null;
  try {
    const records = await cymruTxt(originHost, { fallbackMs: cymruLookups.originFallbackMs, onAnswer: (leg) => { originFrom = leg; } });
    originTxt = (records[0] || []).join("");
  } catch (err) {
    if (err.code === "ENOTFOUND" || err.code === "ENODATA") {
      throw bad(`No ASN found for ${ip} - IP may be unrouted or reserved`, 422);
    }
    throw bad(`ASN lookup failed: ${err.message}`, 502);
  }
  // Format: "AS | prefix | CC | registry | allocation-date"
  const [asnRaw, prefix, country, registry, allocationDate] = originTxt.split("|").map(s => s.trim());
  const asn = asnRaw ? `AS${asnRaw.split(/\s+/)[0]}` : null;

  // Second query: AS owner name, under its own deadline. A name the zone
  // does not hold is an answer (owner null); a lookup that failed or ran out
  // of time says so (`ownerUnavailable`), so a null owner is never read as
  // "this AS has no name".
  let owner = null, ownerUnavailable = false;
  const ownerName = asn ? `${asn}.asn.cymru.com` : null;
  if (asn) {
    let timer;
    const stop = new AbortController();
    const late = new Promise((resolve) => { timer = setTimeout(resolve, cymruLookups.ownerMs, null); });
    try {
      // The host resolver that left the origin lookup to the public fallback
      // (it failed or had not answered within the hedge) is not waited on
      // again: the fallback starts at once, with the whole owner deadline.
      const lookup = cymruTxt(ownerName, { signal: stop.signal, ...(originFrom === "fallback" ? { hedgeMs: 0 } : {}) });
      lookup.catch(() => {}); // a rejection after the deadline is already answered
      const records = await Promise.race([lookup, late]);
      if (records === null) ownerUnavailable = true;
      else {
        const txt = (records[0] || []).join("");
        // "AS | CC | registry | date | name, CC"
        const parts = txt.split("|").map(s => s.trim());
        owner = parts[4] || null;
      }
    } catch (err) {
      if (err?.code !== "ENOTFOUND" && err?.code !== "ENODATA") ownerUnavailable = true;
    } finally { clearTimeout(timer); stop.abort(); }
  }

  return {
    ip,
    asn,
    owner,
    // The query that could not be read, so a reader can ask it again.
    ...(ownerUnavailable ? { ownerUnavailable: true, ownerLookup: { type: "TXT", name: ownerName } } : {}),
    prefix: prefix || null,
    country: country || null,
    registry: registry || null,
    allocationDate: allocationDate || null,
    queriedAt: new Date().toISOString(),
  };
}

// ─────────────────────────────────────────────────────────────  exports

export const NETWORK_TOOLS2 = [
  {
    route: "POST /api/cert-transparency",
    name: "Certificate transparency search",
    slug: "cert-transparency", aliases: ["certificate-transparency-search", "certificate-transparency"],
    category: "network",
    // The keyless log it reads (the second, keyed search never re-reads).
    upstreamHosts: ["crt.sh"],
    price: "$0.005",
    description:
      "Search public Certificate Transparency logs for every cert issued to a domain. A public CT search service is queried first; a second, independent one is asked only where this deployment holds its key and only if the first is slow or fails, and `source` names the one that answered (their coverage windows differ). Returns the cert list plus a deduped subdomain set extracted from the SANs: the fastest way to enumerate subdomains for a security audit. No key required.",
    tags: ["security", "ssl", "tls", "certificates", "subdomain-discovery", "audit"],
    discovery: {
      bodyType: "json",
      inputSchema: {
        type: "object",
        properties: {
          domain: { type: "string", maxLength: 253, description: "Domain to search (also accepts host/hostname/url/email)" },
          includeExpired: { type: "boolean", description: "Include expired certs (default false)" },
          limit: { type: "integer", description: "Max certs to return (1–500, default 50)" },
        },
        required: ["domain"],
      },
      // agent402.tools, not example.com: crt.sh's %.example.com wildcard query
      // is heavy enough that the backend consistently fails it (mislabelled as
      // 404); our own domain answers in under a second and can't go stale.
      input: { domain: "agent402.tools" },
      example: { domain: "agent402.tools" },
      output: {
        example: {
          domain: "agent402.tools",
          count: 2,
          truncated: false,
          subdomains: ["agent402.tools"],
          certs: [
            {
              id: 1234567890,
              serial: "0a:1b:2c",
              issuer: "C=US, O=Let's Encrypt, CN=E5",
              commonName: "agent402.tools",
              sans: ["agent402.tools"],
              notBefore: "2026-01-15T00:00:00",
              notAfter: "2027-02-14T23:59:59",
            },
          ],
          source: "crt.sh",
          queriedAt: "2026-06-19T22:00:00.000Z",
          credit: CRTSH_ATTRIBUTION,
        },
      },
    },
    validateInput: readCertTransparencyInput,
    handler: certTransparencyHandler,
  },
  {
    route: "POST /api/http-headers",
    name: "HTTP headers + security analysis",
    slug: "http-headers",
    category: "network",
    price: "$0.003",
    description:
      "Fetch a URL and return every response header plus a security analysis: HSTS, CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Permissions-Policy, COOP/CORP/COEP. Scores 0–100 by presence, flags weak HSTS, and warns on Server/X-Powered-By identity leaks. SSRF-protected.",
    tags: ["security", "headers", "audit", "hsts", "csp", "compliance"],
    discovery: {
      bodyType: "json",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "Public http(s) URL to probe" },
          method: { type: "string", description: "GET or HEAD (default GET)" },
        },
        required: ["url"],
      },
      input: { url: "https://agent402.tools" },
      example: { url: "https://agent402.tools" },
      output: {
        example: {
          url: "https://agent402.tools/",
          finalUrl: "https://agent402.tools/",
          status: 200,
          statusText: "OK",
          redirected: false,
          httpVersion: null,
          headers: { "content-type": "text/html; charset=utf-8", "server": "railway-hikari", "x-content-type-options": "nosniff" },
          security: {
            score: 100,
            findings: [{ header: "HSTS", present: true, value: "max-age=63072000; includeSubDomains; preload" }, { header: "XCTO", present: true, value: "nosniff" }],
            warnings: ["info: Server header names the platform (railway-hikari); also visible from DNS, low value to hide"],
          },
          fetchedAt: "2026-06-19T22:00:00.000Z",
        },
      },
    },
    validateInput: readHttpHeadersInput,
    handler: httpHeadersHandler,
  },
  {
    route: "POST /api/tech-stack",
    name: "Tech stack detection",
    slug: "tech-stack",
    // The CMS and the frontend a site is built with are what it detects.
    aliases: ["cms", "frontend"],
    category: "network",
    price: "$0.001",
    description:
      "Detect the technology stack of a public website: CDN, web server, language/runtime, frontend framework (Next.js, Nuxt, SvelteKit, Remix, Astro, React, Vue, Angular), CMS (WordPress, Drupal, Ghost, Shopify, Wix, Squarespace, Webflow), analytics (GA, GTM, PostHog, Mixpanel, Segment, Hotjar, Plausible, Fathom), and payments (Stripe, PayPal). Signature-based; no third-party API.",
    tags: ["security", "audit", "research", "fingerprint"],
    discovery: {
      bodyType: "json",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "Public http(s) URL to fingerprint" },
        },
        required: ["url"],
      },
      input: { url: "https://example.com" },
      example: { url: "https://example.com" },
      output: {
        example: {
          url: "https://example.com/",
          detected: [{ category: "server", name: "nginx" }],
          byCategory: { server: ["nginx"] },
          generator: null,
          server: "nginx",
          poweredBy: null,
          fetchedAt: "2026-06-19T22:00:00.000Z",
        },
      },
    },
    validateInput: readTechStackInput,
    handler: techStackHandler,
  },
  {
    route: "POST /api/asn-info",
    name: "IP to ASN lookup",
    slug: "asn-info",
    // Search names only. The mapping service it reads is not a geolocation
    // source, so no alias or tag offers it as one.
    aliases: ["ip-lookup", "ip-to-asn", "asn-lookup"],
    // The DNS zone it reads (no HTTP host): a sweep excuses its resolver
    // failure only when the runner's own read of the same query fails too
    // (scripts/lib/upstream-outage.js dnsSourceVerdict).
    upstreamDns: ["origin.asn.cymru.com", "asn.cymru.com"],
    category: "network",
    price: "$0.001",
    description:
      "Look up the Autonomous System (ASN), its owner name, prefix, registry country, registry, and allocation date for an IPv4 address, or for a hostname (which is resolved first). Uses a free public DNS-based IP→ASN mapping service; no HTTPS upstream, no auth, no rate-limit headaches. The owner name is a second lookup with its own 3 second limit: when it cannot be read, owner is null and ownerUnavailable is true, and ownerLookup names the query.",
    tags: ["security", "network", "asn"],
    discovery: {
      bodyType: "json",
      inputSchema: {
        type: "object",
        properties: {
          ip: { type: "string", description: "IPv4 address to look up (mutually exclusive with host)" },
          host: { type: "string", maxLength: 253, description: "Hostname to resolve first (also accepts hostname/domain/url/email)" },
        },
      },
      input: { ip: "8.8.8.8" },
      example: { ip: "8.8.8.8" },
      output: {
        example: {
          ip: "8.8.8.8",
          asn: "AS15169",
          owner: "GOOGLE",
          prefix: "8.8.8.0/24",
          country: "US",
          registry: "arin",
          allocationDate: "1992-12-01",
          queriedAt: "2026-06-19T22:00:00.000Z",
        },
      },
    },
    validateInput: (i) => { checkAsnInput(i); },
    handler: asnInfoHandler,
  },
];

// Every asn-info answer is Team Cymru's IP to ASN Mapping data: its credit
// rides each answer and the published example.
creditAnswers(NETWORK_TOOLS2.find((t) => t.slug === "asn-info"), CYMRU_ATTRIBUTION);

/** For the suite (scripts/test-outside-text.js). */
export const __testOutsideText = { generatorOf: extractGenerator, detectTech };

// What others wrote (a site's header values and generator tag) is marked as data (provenance.js).
relaysStrangersText(NETWORK_TOOLS2, { only: ["http-headers", "tech-stack"] });
