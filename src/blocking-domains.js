// The operator's record of domains that block our page-reading tools
// (GET /__operator/blocking-domains.json, operator token only), off unless
// BLOCKING_DOMAINS=on. The list is never published: a caller chooses which
// page to ask for, and one settled call per wallet is a low bar, so a public
// list would let a few cheap wallets name any domain. The route handler
// below refuses (404) unless the server hands it its operator check.
//
// WHAT IS RECORDED. When a catalog tool's FINAL answer to a caller marks a
// page blocked (pageStatus "blocked" with a blockedReason from
// src/page-status.js BLOCKED_REASONS), the server notes the page's
// registrable domain (src/operator-key.js, the public suffix list), the
// reason, and the UTC day. Never the URL's path or query, the caller's
// identity, wallet or address, or the request body.
//
// WHO COUNTS. Only a caller with a settled paid call on record: a verified
// payer that has settled at least one payment here (src/paid-record.js
// paidRecordProven: a settlement this process saw, or a paid sale on the
// books; never "cannot be read"), or a credits key that has spent. A caller
// known only by its address, a payer that has only signed (a 4xx is never
// settled, so throwaway wallets cost nothing) or a key that has not spent is
// not counted, so nobody can list a site by asking for a protected page from
// free identities. The check is handed in by the server
// (setBlockingDomainsCallerCheck); with none set nobody counts.
//
// SEPARATE CALLERS, WITHOUT KEEPING WHO. A domain is listed (to the operator) only once
// BLOCKING_DOMAINS_MIN_CALLERS (default 3) separate counted callers met the
// same block. To count them, each (domain, reason) holds a capped set of one-way
// digests of the caller key the request already has (a credits key id, the
// verified payer, else the client address as the server derives it): an
// HMAC under a salt derived from a server-side secret and the current 30-day
// window, cut to 16 hex. The set holds at most MIN_CALLERS - 1 digests; once
// the threshold is met the digests are dropped and only the listed mark (`p: true`)
// is kept. When the window turns, the salt changes and every unpublished
// set is cleared, so a digest never outlives its window. The salt itself is
// never stored.
//
// RETENTION AND SIZE. An entry with no new block for 30 days is dropped. At
// most BLOCKING_DOMAINS_MAX_ENTRIES (default 5000, at most MAX_ENTRIES_CEILING,
// 10000: a flush folds the whole list in one turn, about 45 to 50 ms at 20000) entries are
// held; past it the entries seen longest ago are evicted, unpublished first. Notes wait in
// memory (at most PENDING_MAX) and are folded into one state document
// (src/json-document.js: the state database, else BLOCKING_DOMAINS_FILE)
// every minute and at the drain, so no call waits on the store. The prune
// runs on its own schedule too (startBlockingDomainsPrune, every PRUNE_MS
// while the record is on), with no new note: digests of a window that ended
// and entries past the window are dropped, and the document is written only
// when that changed something, so the retention above holds without traffic.
import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { BLOCKED_REASONS, PAGE_URL_FIELDS, pageUrlOf } from "./page-status.js";
import { normalizeHost, registrableDomain } from "./operator-key.js";
import { partialFields } from "./partial-answer.js";
import { observeJsonAnswer } from "./answer-shape.js";
import { responseOnce } from "./response-events.js";

export const BLOCKING_DOMAINS_PATH = "/__operator/blocking-domains.json";
export const BLOCKING_DOMAINS_DOC = "blocking-domains";
/** Days an entry is kept after its last block; also the salt's window. */
export const BLOCKING_DOMAINS_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;
const WINDOW_MS = BLOCKING_DOMAINS_WINDOW_DAYS * DAY_MS;
const FLUSH_MS = 60_000;
/** How often the stored list is pruned with no new note. */
export const PRUNE_MS = 3_600_000;
/** Notes held in memory between flushes; past it a note is counted and dropped. */
export const PENDING_MAX = 2000;
/** Blocked pages read from one answer (a multi-page answer's `pages`). */
export const PAGES_READ_MAX = 50;
/** Rows one answer of the route returns at most. */
export const LIST_MAX = 1000;
const REASONS = new Set(BLOCKED_REASONS);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DIGEST_RE = /^[0-9a-f]{16}$/;
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)+$/;

const intIn = (v, dflt, lo, hi) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : dflt; };
/** Whether the record and the route are on (BLOCKING_DOMAINS=on; off by default). */
export const blockingDomainsEnabled = (env = process.env) => String(env.BLOCKING_DOMAINS || "").trim().toLowerCase() === "on";
/** Separate callers before a domain is listed (2 to 20; default 3). */
export const minCallers = (env = process.env) => intIn(env.BLOCKING_DOMAINS_MIN_CALLERS, 3, 2, 20);
/** The most entries any setting holds (a flush folds the list in one loop turn). */
export const MAX_ENTRIES_CEILING = 10_000;
/** Entries held at most (100 to MAX_ENTRIES_CEILING; default 5000; a larger setting holds the ceiling). */
export const maxEntries = (env = process.env) => {
  const n = Number(env.BLOCKING_DOMAINS_MAX_ENTRIES);
  if (Number.isInteger(n) && n > MAX_ENTRIES_CEILING) return MAX_ENTRIES_CEILING;
  return intIn(env.BLOCKING_DOMAINS_MAX_ENTRIES, 5000, 100, MAX_ENTRIES_CEILING);
};

const utcDay = (now) => new Date(now).toISOString().slice(0, 10);
export const windowOf = (now = Date.now()) => Math.floor(now / WINDOW_MS);

// The salt: a server-side secret (the service's shared secret, so every
// replica gives one caller one digest), domain-separated and bound to the
// window. With no secret set, a per-process random one (one replica is still
// right; a restart starts every count again).
let processSecret = null;
function secretBase(env = process.env) {
  const s = String(env.BLOCKING_DOMAINS_SALT || env.HANGUP_FORGIVE_SALT || env.POW_SECRET || env.MPP_SECRET_KEY || "").trim();
  if (s) return s;
  if (!processSecret) processSecret = randomBytes(32).toString("hex");
  return processSecret;
}
const saltOf = (window) => createHmac("sha256", secretBase()).update(`blocking-domains-salt|${window}`).digest();
/** The one-way digest of a caller key in a window (16 hex), or null. */
export function callerDigest(callerKey, window = windowOf()) {
  const k = typeof callerKey === "string" ? callerKey.trim() : "";
  if (!k) return null;
  return createHmac("sha256", saltOf(window)).update(`caller|${k}`).digest("hex").slice(0, 16);
}

/** The registrable domain of an http(s) URL's host, or null (an IP address, a bare name or anything unreadable). */
export function blockedDomainOf(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length > 2048) return null;
  let u;
  try { u = new URL(rawUrl.trim()); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = normalizeHost(u.hostname);
  if (!HOST_RE.test(host) || host.length > 253 || /^[\d.]+$/.test(host)) return null;
  const d = registrableDomain(host);
  return d && d.includes(".") && HOST_RE.test(d) ? d : null;
}

// PAGE_URL_FIELDS and pageUrlOf live in src/page-status.js (pure; a skill
// pack reads them too) and are re-exported here.
export { PAGE_URL_FIELDS, pageUrlOf };

// The lists an answer names pages in, each entry { url, blockedReason } with
// pageStatus (or reason) saying the page was refused: a multi-page answer's
// pages, policy-finder's notReached, room-types-batch's pageStatuses, and a
// skill pack's steps (a 200's) or failedSteps (its error's).
const PAGE_LISTS = ["pages", "notReached", "pageStatuses", "steps", "failedSteps"];
const REFUSED_WORDS = new Set(["blocked", "robots_disallowed"]);

/**
 * The blocked pages a final answer names: [{ domain, reason }], one per
 * (domain, reason). Read from the answer's own fields only, on a 200 or a 4xx
 * other than 402, 429 and 499:
 *  - a 4xx whose top level reads pageStatus "blocked" with a listed
 *    blockedReason: the page is its robotsTxt address for robots_txt, else
 *    the page that refused (`refusedUrl`, where a redirect ended), else the
 *    page the input names (`inputUrl`, pageUrlOf);
 *  - every entry of the PAGE_LISTS lists (the first PAGES_READ_MAX of each)
 *    with a url, a listed blockedReason and pageStatus or reason blocked or
 *    robots_disallowed.
 * Anything else names nothing.
 */
export function blockedPagesOf(status, body, inputUrl = null) {
  const out = new Map();
  const add = (url, reason) => {
    if (!REASONS.has(reason)) return;
    const domain = blockedDomainOf(url);
    if (domain) out.set(`${domain}|${reason}`, { domain, reason });
  };
  try {
    if (!body || typeof body !== "object" || Array.isArray(body)) return [];
    const errorAnswer = status >= 400 && status < 500 && status !== 402 && status !== 429 && status !== 499;
    if (!errorAnswer && status !== 200) return [];
    if (errorAnswer && body.pageStatus === "blocked") {
      const reason = body.blockedReason;
      add(reason === "robots_txt" && typeof body.robotsTxt === "string" ? body.robotsTxt : typeof body.refusedUrl === "string" ? body.refusedUrl : inputUrl, reason);
    }
    for (const name of PAGE_LISTS) {
      const list = body[name];
      if (!Array.isArray(list)) continue;
      const n = Math.min(list.length, PAGES_READ_MAX);
      for (let i = 0; i < n; i++) {
        const p = list[i];
        if (!p || typeof p !== "object" || typeof p.url !== "string") continue;
        if (REFUSED_WORDS.has(p.pageStatus) || REFUSED_WORDS.has(p.reason)) add(p.url, p.blockedReason);
      }
    }
  } catch { return []; }
  return [...out.values()];
}

/** The caller key a connector call is counted under: the connector's own
 *  limit key (src/mcp-http.js connectorLimitKey), in the namespace a direct
 *  call uses, so one caller reads as one caller on either surface: a grant's
 *  credits key id, else the caller's address as the limiter derives it. */
export function connectorCallerKey(limitKey) {
  const k = typeof limitKey === "string" ? limitKey : "";
  if (!k) return null;
  return k.startsWith("acct:") ? `credits:${k.slice(5)}` : `ip:${k}`;
}

/**
 * The caller key of an HTTP request (a direct call or the connector's
 * loopback replay): a credits key id, the grant the connector replay is paid
 * under (loopbackGrantOf), the verified payer (`verifiedPayer(req, res)`,
 * not in FREE_MODE), else the client address as the limiter derives it
 * (`clientKey(req)`; on the connector's genuine replay req.ip is the
 * caller's own address, src/cdn-client-ip.js).
 */
export async function requestCallerKey(req, res, { freeMode = false, verifiedPayer = async () => null, clientKey, grantOf = () => null } = {}) {
  if (typeof req?.creditsKeyId === "string" && req.creditsKeyId) return `credits:${req.creditsKeyId}`;
  let grant = null;
  try { grant = grantOf(req); } catch { grant = null; }
  if (grant && typeof grant.keyId === "string" && grant.keyId) return `credits:${grant.keyId}`;
  if (!freeMode) {
    let payer = null;
    try { payer = await verifiedPayer(req, res); } catch { payer = null; }
    if (payer) return `payer:${payer}`;
  }
  return `ip:${clientKey(req)}`;
}

// The check of who counts (WHO COUNTS above): { payer(address), credits(keyId) },
// each answering true only for a settled paid record; set by the server.
let callerCheck = null;
/** The server: how a payer's settled record and a credits key's spend are read. */
export function setBlockingDomainsCallerCheck(check) {
  callerCheck = check && typeof check === "object" ? { payer: typeof check.payer === "function" ? check.payer : null, credits: typeof check.credits === "function" ? check.credits : null } : null;
}

/** Whether a caller key counts toward a domain's listing: a payer with a
 *  settled payment here, or a credits key that has spent. An address-only key,
 *  an unknown shape, no check set, or a check that throws: false. */
export async function callerCounts(callerKey) {
  try {
    const k = typeof callerKey === "string" ? callerKey : "";
    if (!callerCheck) return false;
    if (k.startsWith("payer:") && callerCheck.payer) return (await callerCheck.payer(k.slice(6))) === true;
    if (k.startsWith("credits:") && callerCheck.credits) return (await callerCheck.credits(k.slice(8))) === true;
    return false;
  } catch { return false; }
}

/** Note the blocked pages of one answer, only when its caller counts. Never throws. */
export async function noteCountedBlockedPages(pages, callerKey) {
  try {
    if (!Array.isArray(pages) || !pages.length) return 0;
    return (await callerCounts(callerKey)) ? noteBlockedPages(pages, callerKey) : 0;
  } catch { return 0; }
}

/** Note one connector answer served in process (src/mcp-http.js): `status`
 *  and `body` as the HTTP route would answer them, `limitKey` the
 *  connector's own limit key for the caller. Never throws. */
export function noteConnectorAnswer({ slug, input, status, body, limitKey }) {
  try {
    if (!blockingDomainsEnabled()) return 0;
    const pages = blockedPagesOf(status, body, pageUrlOf(slug, input));
    if (pages.length) noteCountedBlockedPages(pages, connectorCallerKey(limitKey)).catch(() => {});
    return pages.length;
  } catch { return 0; }
}

// ---- the store ---------------------------------------------------------------

let doc = null;
const docOf = () => (doc ||= createJsonDocument({ name: BLOCKING_DOMAINS_DOC, file: process.env.BLOCKING_DOMAINS_FILE || join(dataRoot(), "blocking-domains.json"), log: () => {} }));
const bodyOf = (b) => (b && typeof b === "object" && b.entries && typeof b.entries === "object" && !Array.isArray(b.entries) ? b : { window: null, entries: {} });

let pending = []; // { domain, reason, digest, day, window }
let dropped = 0, failures = 0;
let timer = null, flushing = null, cached = null, pruneTimer = null;

/**
 * Note the blocked pages of one final answer for one caller. Synchronous;
 * never throws. `callerKey` is hashed here and not kept.
 */
export function noteBlockedPages(pages, callerKey, now = Date.now()) {
  try {
    if (!Array.isArray(pages) || !pages.length) return 0;
    const window = windowOf(now);
    const digest = callerDigest(callerKey, window);
    if (!digest) return 0;
    const day = utcDay(now);
    let n = 0;
    for (const p of pages) {
      if (pending.length >= PENDING_MAX) { dropped++; continue; }
      pending.push({ domain: p.domain, reason: p.reason, digest, day, window });
      n++;
    }
    if (!timer) { timer = setInterval(() => { flushBlockingDomains().catch(() => {}); }, FLUSH_MS); timer.unref?.(); }
    return n;
  } catch { failures++; return 0; }
}

/** One entry, read back from storage with only the fields it may hold. */
function cleanEntry(e) {
  if (!e || typeof e !== "object") return null;
  if (!HOST_RE.test(String(e.d)) || !REASONS.has(e.r) || !DAY_RE.test(String(e.f)) || !DAY_RE.test(String(e.l))) return null;
  const out = { d: e.d, r: e.r, f: e.f, l: e.l };
  if (e.p === true) out.p = true;
  else out.c = (Array.isArray(e.c) ? e.c : []).filter((x) => typeof x === "string" && DIGEST_RE.test(x)).slice(0, 19);
  return out;
}

/** Fold notes into a stored body: the window turn, the notes, the 30-day prune, the size cap. Pure. */
export function foldNotes(body, notes, { now = Date.now(), min = minCallers(), cap = maxEntries() } = {}) {
  const b = bodyOf(body);
  const window = windowOf(now);
  const entries = {};
  for (const [k, e] of Object.entries(b.entries)) { const c = cleanEntry(e); if (c && k === `${c.d}|${c.r}`) entries[k] = c; }
  // A new window: the salt changed, so every digest kept is from the old one.
  if (b.window !== window) for (const e of Object.values(entries)) if (!e.p) e.c = [];
  for (const n of notes) {
    if (n.window !== window || !DIGEST_RE.test(n.digest)) continue;
    const k = `${n.domain}|${n.reason}`;
    const e = (entries[k] ||= { d: n.domain, r: n.reason, f: n.day, l: n.day, c: [] });
    if (n.day > e.l) e.l = n.day;
    if (n.day < e.f) e.f = n.day;
    if (e.p) continue;
    if (!e.c.includes(n.digest)) e.c.push(n.digest);
    if (e.c.length >= min) { e.p = true; delete e.c; }
  }
  const cutoff = utcDay(now - WINDOW_MS);
  let kept = Object.entries(entries).filter(([, e]) => e.l > cutoff);
  // Past the cap the entries seen longest ago go first, unpublished ones
  // before any published one, so a flood of new names cannot push the list out.
  if (kept.length > cap) kept = kept.sort(([ka, a], [kb, b2]) => ((b2.p ? 1 : 0) - (a.p ? 1 : 0) || b2.l.localeCompare(a.l) || b2.f.localeCompare(a.f) || ka.localeCompare(kb))).slice(0, cap);
  return { v: 1, window, entries: Object.fromEntries(kept) };
}

/** Fold the waiting notes into the document. Never throws; a failed write keeps them for the next flush. */
export async function flushBlockingDomains({ now = Date.now() } = {}) {
  if (flushing) { await flushing; if (!pending.length) return { ok: true, flushed: false }; }
  if (!pending.length) return { ok: true, flushed: false };
  return foldIntoDocument({ now });
}

// The stored body's entries and window as one comparable text.
const storedForm = (b) => { const x = bodyOf(b); return JSON.stringify([x.window ?? null, x.entries]); };

/**
 * Prune the stored list with no new note: the window turn (unpublished
 * digests of an ended window dropped) and the 30-day drop, written only when
 * that changed the stored body. Waits for a flush in progress; never throws.
 */
export async function pruneBlockingDomains({ now = Date.now() } = {}) {
  if (flushing) await flushing;
  if (pending.length) return foldIntoDocument({ now });
  let changed = false;
  try {
    const r = await docOf().update((b) => {
      if (b == null) return SKIP_UPDATE;
      const next = foldNotes(b, [], { now });
      if (storedForm(next) === storedForm(b)) return SKIP_UPDATE;
      changed = true;
      return next;
    }, { fallback: null });
    if (!r?.ok) throw new Error("not written");
    if (changed) cached = null;
    return { ok: true, pruned: changed };
  } catch { failures++; return { ok: false }; }
}

/** Start the scheduled prune (idempotent; the timer does not hold the process open). */
export function startBlockingDomainsPrune({ everyMs = PRUNE_MS } = {}) {
  if (pruneTimer) return false;
  pruneTimer = setInterval(() => { pruneBlockingDomains().catch(() => {}); }, everyMs);
  pruneTimer.unref?.();
  return true;
}

async function foldIntoDocument({ now }) {
  if (!pending.length) return { ok: true, flushed: false };
  const batch = pending;
  pending = [];
  flushing = (async () => {
    try {
      const r = await docOf().update((b) => foldNotes(b, batch, { now }), { fallback: null });
      if (r?.ok) { cached = null; return { ok: true, flushed: true }; }
      throw new Error("not written");
    } catch {
      failures++;
      pending = batch.concat(pending).slice(-PENDING_MAX);
      return { ok: false };
    } finally { flushing = null; }
  })();
  return flushing;
}

/** The operator list: rows { domain, reason, firstSeen, lastSeen }, newest lastSeen first. */
export async function blockingDomainsList({ limit = LIST_MAX, now = Date.now() } = {}) {
  let body = null;
  if (cached && now - cached.at < 30_000 && now >= cached.at) body = cached.body;
  else {
    const r = await docOf().read({ quiet: true });
    if (!r?.ok) return { ok: false };
    body = foldNotes(r.exists ? r.body : null, [], { now });
    cached = { at: now, body };
  }
  const rows = Object.values(body.entries).filter((e) => e.p === true)
    .map((e) => ({ domain: e.d, reason: e.r, firstSeen: e.f, lastSeen: e.l }))
    .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen) || a.domain.localeCompare(b.domain) || a.reason.localeCompare(b.reason));
  const n = Math.max(1, Math.min(LIST_MAX, Math.floor(Number(limit)) || LIST_MAX));
  const shown = rows.slice(0, n);
  return { ok: true, rows: shown, ...partialFields(rows.length, shown.length) };
}

/**
 * The operator route's handler: GET /__operator/blocking-domains.json[?limit=N].
 * `authorized(req)`: the server's operator check; `notFound(req, res)`: its
 * operator 404. With no check handed in, every request is answered 404, so
 * the list is never served to a caller without the operator token.
 */
export function createBlockingDomainsRoute({ authorized = null, notFound = null } = {}) {
  const refuse = (req, res) => (typeof notFound === "function" ? notFound(req, res) : res.status(404).json({ ok: false, error: "not-found" }));
  return async function blockingDomainsRoute(req, res) {
    let allowed = false;
    try { allowed = typeof authorized === "function" && authorized(req) === true; } catch { allowed = false; }
    if (!allowed) return refuse(req, res);
    res.setHeader("Cache-Control", "private, no-store");
    try {
      const raw = typeof req.query?.limit === "string" ? req.query.limit : "";
      if (raw && !/^\d{1,5}$/.test(raw)) return res.status(400).json({ error: `limit is a whole number from 1 to ${LIST_MAX}` });
      const out = await blockingDomainsList({ limit: raw ? Number(raw) : LIST_MAX });
      if (!out.ok) { res.setHeader("Retry-After", "30"); return res.status(503).json({ error: "The list could not be read right now; retry after Retry-After seconds." }); }
      return res.json({
        about: `Operator only, never published. Domains where a page refused our page-reading tools (an HTTP 401 or 403, a bot check, or the domain's robots.txt), each seen by at least ${minCallers()} separate callers with a settled paid call on record in the last ${BLOCKING_DOMAINS_WINDOW_DAYS} days. A row says a page on this domain refused, not that the whole site does; a caller chooses what to ask for, so a row is a lead to check, not a finding. A domain is dropped after ${BLOCKING_DOMAINS_WINDOW_DAYS} days with no new block.`,
        enabled: blockingDomainsEnabled(),
        reasons: [...BLOCKED_REASONS],
        minCallers: minCallers(),
        windowDays: BLOCKING_DOMAINS_WINDOW_DAYS,
        domains: out.rows,
        returned: out.returned, matched: out.matched, complete: out.complete, truncated: out.truncated,
      });
    } catch {
      return res.status(503).json({ error: "The list could not be read right now; retry after Retry-After seconds." });
    }
  };
}

/**
 * The record's middleware, mounted ahead of the catalog routes. For a catalog
 * request it holds the JSON body handed to res.json (by reference,
 * src/answer-shape.js) and, once the response has CLOSED, reads the blocked
 * pages from that body and the status actually sent: a 200 whose settlement
 * failed and was answered 402 names nothing, nor does a buyer gone before
 * any byte. `defOf(req)`: the catalog entry or null. `inputUrlOf(req, def)`:
 * the input's url. `isOurs(req)`: our own traffic, left out. `callerKeyOf(req,
 * res)`: the caller key (a string, or a promise of one), counted only when
 * callerCounts says so, hashed by noteBlockedPages and never kept. Nothing here delays or changes the answer.
 */
export function blockingDomainsMiddleware({ defOf, inputUrlOf, isOurs = () => false, callerKeyOf }) {
  return function blockingDomainsRecord(req, res, next) {
    let def = null;
    try { def = defOf(req); } catch { def = null; }
    if (!def) return next();
    let answer = null;
    try { answer = observeJsonAnswer(res); } catch { return next(); }
    responseOnce(res, "close", () => {
      try {
        if (!res.headersSent || !answer.has()) return;
        let inputUrl = null;
        try { const u = inputUrlOf(req, def); inputUrl = typeof u === "string" ? u : null; } catch { inputUrl = null; }
        const pages = blockedPagesOf(res.statusCode, answer.body(), inputUrl);
        if (!pages.length || isOurs(req)) return;
        Promise.resolve().then(() => callerKeyOf(req, res)).then((key) => noteCountedBlockedPages(pages, key), () => {});
      } catch { /* the record never affects a call */ }
    });
    return next();
  };
}

/** Counts for the operator (no domain, no digest): notes waiting, notes
 *  dropped past PENDING_MAX, failed writes and prunes; on the operator view of
 *  /api/gateway-status as `blockingDomains` while the record is on. */
export function blockingDomainsCounts() { return { pending: pending.length, dropped, failures, maxEntries: maxEntries() }; }

/** Test seam. */
export function __resetBlockingDomainsForTest() {
  pending = []; cached = null; doc = null; failures = 0; dropped = 0; flushing = null; processSecret = null;
  if (timer) { clearInterval(timer); timer = null; }
  if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null; }
}
