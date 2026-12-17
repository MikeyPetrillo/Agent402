// Operator authentication: the token and session gate every /__operator route
// and every public surface's operator branch read, the guessing limiter and
// its pager, and the login limiter.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// createOperatorAuth(ctx) runs the moved code, and src/server.js calls it at
// the line the code held (its `// @inline` marker), so the limiters, the
// session sweep and every environment read happen in the same order as
// before. The moved lines keep their indentation, so every function in them
// keeps its source text; scripts read them inlined back into server.js
// through scripts/lib/server-source.js.
import { createHash, randomBytes } from "node:crypto";
import { OP_SESSION_TTL_MS, opSessionIdleMs } from "../operator-session-limits.js";
import { shared as sharedLimits, sharedLimitsEnabled, sharedWrite as sharedLimitsWrite, noteSharedLimitsDegraded } from "../shared-limits.js";
import { createLimiter as createRateLimiter } from "../rate-limit.js";
import { noteOperatorAccess, operatorClientDigest } from "../operator-access-record.js";
import { noteOperatorBurst as raiseOperatorBurst, noteOperatorCredentialUse } from "../operator-sign-in-watch.js";
import { OPERATOR_ATTEMPT_PER_MIN, OPERATOR_ATTEMPT_PER_HOUR, OPERATOR_ATTEMPT_ELEVATED_PER_MIN, OPERATOR_ATTEMPT_ELEVATED_PER_HOUR } from "../operator-attempt-limits.js";
import { OP_SESSION_ID_RE, actorAllows, actorLabel, actorOfToken, legacyOperatorTokenAccepted, noteLegacyTokenUse, operatorActors, requestPath, sessionBindingOf, sessionIdFor } from "../operator-actors.js";
import { passkeySessionLive, passkeysReady, passkeysRequired } from "../operator-passkeys.js";
import { createSharedFailureBudget } from "../shared-failure-budget.js";

export function createOperatorAuth(ctx) {
const { BASE_URL, OPERATOR_COOKIE, OPERATOR_TOKEN, operatorTokenOk, readCookie } = ctx;
// @inline-begin
// A Bearer in the credits-key shape (src/credits.js KEY_RE) is a buyer's
// credential, never an operator token: a credits client attaches it to every
// request, and reading it here would count each read as a wrong operator
// credential. An MPP credential uses the `Payment` scheme and is never read.
// `headerOnly`: X-Operator-Token alone, for the public surfaces that carry an
// operator branch (see operatorElevated).
const CREDITS_KEY_PREFIX = "a402_";
const getOperatorToken = (req, { headerOnly = false } = {}) => {
  const hdr = req.headers["x-operator-token"];
  if (typeof hdr === "string" && hdr) return hdr;
  if (headerOnly) return "";
  const auth = req.headers["authorization"];
  if (typeof auth === "string" && auth.startsWith("Bearer ") && !auth.slice(7).startsWith(CREDITS_KEY_PREFIX)) return auth.slice(7);
  return "";
};
// Per-actor tokens (src/operator-actors.js). A presented token is the shared
// one (while OPERATOR_LEGACY_TOKEN is not off), an actor's, or neither; an
// actor's opens only the method and path (or capability) its rules name, and
// a cookie session only what opened it allows. Outside that, the credential
// is a wrong one. The credential that opened a request is kept for the access
// record (operatorActorOf), never the token.
const openedBy = new WeakMap(); // req -> actor label
const readNoted = new WeakSet();
const useNoted = new WeakSet();
function credentialOf(token) {
  if (!token) return null;
  if (operatorTokenOk(token)) return { kind: "legacy" };
  const a = actorOfToken(operatorActors(), token);
  return a ? { kind: "actor", actor: a.name, def: a } : null;
}
function credentialOpens(cred, req, capability = null) {
  if (!cred) return false;
  if (cred.kind === "legacy") return true;
  return actorAllows(cred.def, { method: req.method, path: requestPath(req), capability });
}
function sessionOpens(sid, req, capability = null) {
  const b = sessionBindingOf(sid);
  if (!b || capability) return false;
  if (b.kind === "passkey") return passkeySessionLive(b.credential);
  // Once a passkey is registered only a passkey session opens anything.
  if (passkeysRequired()) return false;
  if (b.kind === "legacy") return legacyOperatorTokenAccepted() && Boolean(OPERATOR_TOKEN);
  const a = operatorActors().get(b.actor);
  return Boolean(a?.session) && actorAllows(a, { method: req.method, path: requestPath(req) });
}
// A credential (or a session's binding) as the sign-in watch names it
// (src/operator-sign-in-watch.js), and whether it is a person's.
const watchedAs = (c) => (c.kind === "passkey" ? { credential: `passkey:${c.credential}`, person: true }
  : c.kind === "actor" ? { credential: c.actor, person: operatorActors().get(c.actor)?.session === true } : { credential: "legacy", person: true });
function noteOpened(req, cred, viaHeader) {
  const label = actorLabel(cred);
  openedBy.set(req, label);
  if (!useNoted.has(req)) { useNoted.add(req); noteOperatorCredentialUse(req, { ...watchedAs(cred), ip: operatorAttemptIp(req) }); }
  if (viaHeader && label === "legacy") noteLegacyTokenUse();
  // One read row per request (the gate and the route both check); a write is
  // kept by the gate with its route.
  if ((req.method === "GET" || req.method === "HEAD") && !readNoted.has(req)) {
    readNoted.add(req);
    noteOperatorAccess("read", { ip: operatorAttemptIp(req), actor: label });
  }
}
/** The actor name (or "legacy", "passkey") that opened this request, or null. */
const operatorActorOf = (req) => openedBy.get(req) || null;
// Opaque, revocable, expiring operator sessions (security audit R-12). The
// login cookie used to carry the ROOT token itself — so cookie theft handed
// over the long-lived root secret with no expiry or revocation. Now the cookie
// carries only a random session id; the token stays server-side, sessions
// expire after OP_SESSION_TTL_MS, and logout (or a token rotation) revokes them
// without touching the root token.
// Inside that absolute lifetime, a session also ends after
// OPERATOR_SESSION_IDLE_SECONDS (default 1800) with no authenticated request:
// each one moves the idle deadline forward, never past the absolute expiry.
// The shared copy of the idle deadline is written at most once per
// OP_SESSION_TOUCH_MS per session, so another container may end an idle
// session up to that much early, never late.
const OP_SESSION_IDLE_MS = opSessionIdleMs();
const OP_SESSION_TOUCH_MS = Math.min(60_000, Math.floor(OP_SESSION_IDLE_MS / 4));
// Shared across replicas (src/shared-limits.js): a session is a flag in the
// shared store, keyed by a digest of the operator token and its id (never the
// id itself) and valued with its expiry, written on login and cleared on
// logout, so a cookie minted on one container is known on the other and a
// logout revokes it everywhere. The token is in the key, so a token rotation
// still revokes every session: the stored ones outlive the restart, but no
// container running the new token looks under their keys.
// This process's map is the fallback (no shared store, or one that does not
// answer) and the cache the synchronous gate reads: syncOperatorSession
// refreshes it from the store before any operator route runs.
const OP_SESSION_SHARED = sharedLimitsEnabled();
// The id is 64 hex characters, with a suffix naming what opened it
// (src/operator-actors.js sessionIdFor); the whole id is what is keyed.
const OP_SID_RE = OP_SESSION_ID_RE;
// An actor's session is keyed by its token's digest too, and this process's
// entry keeps that digest: rotating the actor's token (a new digest) ends the
// actor's sessions on every container, as rotating the shared token ends all.
const opSessionBinding = (sid) => {
  const b = sessionBindingOf(sid);
  if (b?.kind !== "actor") return "";
  const a = operatorActors().get(b.actor);
  return a ? a.digest.toString("hex") : "none";
};
const opSessionKey = (sid) => createHash("sha256").update(OPERATOR_TOKEN).update("\0").update(opSessionBinding(sid)).update("\0").update(String(sid)).digest("hex");
const operatorSessions = new Map(); // sid -> { exp, idle, wroteIdle, bound } (ms; bound: the actor digest it was opened under)
const opSessionLive = (s, now) => Boolean(s) && now <= s.exp && now <= s.idle;
async function newOperatorSession(via = { kind: "legacy" }) {
  const sid = sessionIdFor(randomBytes(32).toString("hex"), via);
  const now = Date.now();
  const exp = now + OP_SESSION_TTL_MS;
  const idle = Math.min(exp, now + OP_SESSION_IDLE_MS);
  operatorSessions.set(sid, { exp, idle, wroteIdle: now, bound: opSessionBinding(sid) });
  // Awaited (bounded by the store's op timeout): the browser's next request
  // may land on the other container.
  if (OP_SESSION_SHARED) {
    await sharedLimitsWrite("operator-session", sharedLimits.flagSet("opsess", opSessionKey(sid), exp));
    await sharedLimitsWrite("operator-session", sharedLimits.flagSet("opsess-idle", opSessionKey(sid), idle));
  }
  return sid;
}
async function revokeOperatorSession(sid) {
  if (!sid) return;
  operatorSessions.delete(sid);
  if (OP_SESSION_SHARED) {
    await sharedLimitsWrite("operator-session", sharedLimits.flagSet("opsess", opSessionKey(sid), 0));
    await sharedLimitsWrite("operator-session", sharedLimits.flagSet("opsess-idle", opSessionKey(sid), 0));
  }
}
/** Before the operator routes: the cookie's session is read from the shared
 *  store and this process's map takes the answer (an expiry and an idle
 *  deadline, or nothing: it was revoked, went idle or was minted nowhere). A
 *  store that does not answer leaves the map as it stands. Only a cookie of
 *  the right shape, from an address with guessing budget left, reaches the
 *  store. */
async function syncOperatorSession(req) {
  if (!OP_SESSION_SHARED) return;
  // A session another container minted is judged only once the passkey store
  // was read (until then every non-passkey session is refused, fail closed).
  await passkeysReady();
  // The address's wrong-credential holds first (src/shared-failure-budget.js):
  // a budget spent on another container, or before a restart, is read here,
  // so the gate's peek below and every gate after it refuse it unread.
  if (getOperatorToken(req) || readCookie(req, OPERATOR_COOKIE)) await refreshOperatorAttempts(operatorAttemptIp(req));
  // The sign-in form's own budget, read before the form compares a token.
  if (req.method === "POST" && req.path === "/login") await operatorLoginLimiter.refresh(operatorAttemptIp(req));
  const sid = readCookie(req, OPERATOR_COOKIE);
  if (!sid || !OP_SID_RE.test(sid)) return;
  if (operatorAttemptLimiter.peek(operatorAttemptIp(req)).limited) return;
  const r = await sharedLimits.flagGet("opsess", opSessionKey(sid));
  if (!r.ok) { noteSharedLimitsDegraded("operator-session", r); return; }
  const now = Date.now();
  if (!(r.until > now)) { operatorSessions.delete(sid); return; }
  const ri = await sharedLimits.flagGet("opsess-idle", opSessionKey(sid));
  if (!ri.ok) { noteSharedLimitsDegraded("operator-session", ri); return; }
  // A touch this process has not yet written may be later than the store's.
  const local = operatorSessions.get(sid);
  const s = { exp: r.until, idle: Math.max(ri.until || 0, local?.idle || 0), wroteIdle: local?.wroteIdle || 0, bound: opSessionBinding(sid) };
  if (opSessionLive(s, now)) operatorSessions.set(sid, s); else operatorSessions.delete(sid);
}
/** A valid session's use moves its idle deadline forward (never past its
 *  absolute expiry); the shared copy follows at most once per touch interval. */
function operatorSessionValid(sid) {
  if (!sid) return false;
  const s = operatorSessions.get(sid);
  if (!s) return false;
  const now = Date.now();
  if (!opSessionLive(s, now) || s.bound !== opSessionBinding(sid)) { operatorSessions.delete(sid); return false; }
  s.idle = Math.min(s.exp, now + OP_SESSION_IDLE_MS);
  if (OP_SESSION_SHARED && now - s.wroteIdle >= OP_SESSION_TOUCH_MS) {
    s.wroteIdle = now;
    void sharedLimitsWrite("operator-session", sharedLimits.flagSet("opsess-idle", opSessionKey(sid), s.idle));
  }
  return true;
}
setInterval(() => {
  const now = Date.now();
  for (const [sid, s] of operatorSessions) if (!opSessionLive(s, now)) operatorSessions.delete(sid);
}, Math.min(30 * 60 * 1000, Math.max(1000, OP_SESSION_IDLE_MS))).unref();
// A write (any method but GET, HEAD, OPTIONS) that arrives with the session
// cookie must come from one of our own pages. SameSite=Strict holds the cookie
// back from other sites only, and every origin under the registrable domain is
// the same site, so the cookie alone does not show which page sent the write.
// The browser's Sec-Fetch-Site (same-origin) or the Origin header (equal to
// BASE_URL's origin) does. A caller whose header token is correct is exempt:
// a page on another origin cannot set that header, and a script, curl or CI
// job sends neither Sec-Fetch-Site nor Origin. A request with no cookie is
// left to the route's own gate (its 404 for a missing credential).
const OPERATOR_SITE_ORIGIN = (() => { try { return new URL(BASE_URL).origin; } catch { return ""; } })();
function operatorWriteRefused(req) {
  const m = req.method;
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return false;
  if (!readCookie(req, OPERATOR_COOKIE)) return false;
  // A header credential cannot be set by another site's page (CORS keeps
  // /__operator closed), so a VALID one skips the origin check. A wrong one
  // does not: the request is then the cookie's, held to the origin check like
  // a cookie alone (the gate still counts the wrong token as a guess).
  const headerToken = getOperatorToken(req);
  let wrongToken = false;
  if (headerToken) {
    // The budget is read before the token, as at the gate: past it the token
    // is not evaluated, so a right and a wrong one answer alike.
    const ip = operatorAttemptIp(req);
    if (operatorAttemptLimiter.peek(ip).limited) wrongToken = false;
    else if (credentialOpens(credentialOf(headerToken), req)) return false;
    else wrongToken = true;
  }
  if (String(req.headers["sec-fetch-site"] || "").toLowerCase() === "same-origin") return false;
  const origin = req.headers.origin;
  const refused = !(OPERATOR_SITE_ORIGIN && typeof origin === "string" && origin === OPERATOR_SITE_ORIGIN);
  // A wrong header token on a write this check refuses is a guess, charged
  // here once, only while the address's budget accepts it (as at the gate):
  // past it, nothing moves the shared count. A write this check lets through
  // is left to the gate, so no request is charged twice.
  if (refused && wrongToken && !operatorAttemptLimiter.check(operatorAttemptIp(req)).limited) noteOperatorAuthFailure(req, "fail-write");
  return refused;
}
// Operator auth: a raw token via header (curl/API), OR a valid session cookie
// (browser). Both funnel through here so every gated route agrees.
// Brute-force bound on FAILED credential presentations only.
//
// The login route has always been limited, but these credentials are also
// accepted directly on routes that carry an operator branch, which bypasses
// that limiter entirely. Four of those routes are PUBLIC discovery surfaces
// with an elevation check rather than a login, so limiting the route itself
// would throttle ordinary agent traffic - the opposite of what this service is
// for. Counting only presentations that FAIL leaves anonymous and successful
// traffic completely untouched while still bounding a guessing loop, and it
// removes the dependency on the token's entropy being high.
//
// Exhausting the budget is treated as NOT authorised, so a public route falls
// back to its public view rather than erroring: fail closed, stay usable.
//
// ORDER IS THE WHOLE CONTROL. The first version of this counted failures into a
// bucket and then returned false regardless - the budget was recorded and never
// consulted, so the guess rate stayed exactly as unbounded as before the limiter
// existed, under a commit message saying otherwise. Refusing to EVALUATE is the
// only thing that bounds guessing: a limiter consulted AFTER the comparison
// cannot change the answer, because both paths already return false.
//
// So: peek (spend nothing) -> refuse outright if the budget is gone -> compare
// -> charge only a wrong credential. A correct credential never spends budget
// (it is refused, unread, only from an address that already spent it), and
// anonymous traffic never reaches the limiter at all.
//
// GLOBAL SLOWDOWN. One address is held to the per-address budget below. While
// the whole service sees many wrong credentials (the guessing pager's hour
// count at or over OPERATOR_AUTH_FAIL_ALERT, from many addresses at once), an
// address is held to a tighter budget too: OPERATOR_ATTEMPT_ELEVATED_PER_MIN
// and _PER_HOUR wrong credentials. Both count wrong credentials only, so the
// right token spends neither, however busy the guessing; an address that
// guessed is slowed, and a correct sign-in at the sign-in form clears it.
//
// SHARED. Both budgets are kept in the shared store as well (Redis, through
// src/shared-failure-budget.js): wrong credentials counted on one container,
// or before a deploy, hold the address on every container after it. Each
// container still counts on its own first, and decides on that count alone
// while the store does not answer.
const operatorAttemptBase = createSharedFailureBudget("opattempt", createRateLimiter("operator-attempt", { perMin: OPERATOR_ATTEMPT_PER_MIN, perHour: OPERATOR_ATTEMPT_PER_HOUR }), { perMin: OPERATOR_ATTEMPT_PER_MIN, perHour: OPERATOR_ATTEMPT_PER_HOUR, control: "operator-attempt" });
const operatorAttemptTight = createSharedFailureBudget("opattempt-tight", createRateLimiter("operator-attempt-elevated", { perMin: OPERATOR_ATTEMPT_ELEVATED_PER_MIN, perHour: OPERATOR_ATTEMPT_ELEVATED_PER_HOUR }), { perMin: OPERATOR_ATTEMPT_ELEVATED_PER_MIN, perHour: OPERATOR_ATTEMPT_ELEVATED_PER_HOUR, control: "operator-attempt" });
/** Read an address's shared holds into this process (a no-op without the store; never rejects). */
const refreshOperatorAttempts = (ip) => Promise.all([operatorAttemptBase.refresh(ip), operatorAttemptTight.refresh(ip)]);
const operatorGuessingElevated = () => operatorAuthStatus(false).status === "elevated";
// The one budget every reader consults (peek), charges (check) and clears
// (reset): the per-address one, and the tighter one while guessing is elevated.
const operatorAttemptLimiter = {
  peek(ip) {
    const b = operatorAttemptBase.peek(ip);
    if (b.limited || !operatorGuessingElevated()) return b;
    const t = operatorAttemptTight.peek(ip);
    return t.limited ? t : b;
  },
  check(ip) {
    const b = operatorAttemptBase.check(ip);
    const t = operatorAttemptTight.check(ip);
    if (b.limited) return b;
    return t.limited && operatorGuessingElevated() ? t : b;
  },
  reset(ip) { operatorAttemptBase.reset(ip); operatorAttemptTight.reset(ip); },
};
const operatorAttemptIp = (req) => req.ip || req.socket?.remoteAddress || "unknown";
/** The budget's answer when this request presents an operator credential
 *  (a header token, a Bearer or the session cookie) from an address whose
 *  budget is spent, else null: the operator routes answer it as an unknown
 *  path (the 404) instead of evaluating the credential. */
function operatorAttemptSpent(req) {
  const presented = Boolean(getOperatorToken(req)) || Boolean(readCookie(req, OPERATOR_COOKIE));
  if (!presented) return null;
  const p = operatorAttemptLimiter.peek(operatorAttemptIp(req));
  return p.limited ? p : null;
}

// Global wrong-credential counter for the operator surfaces (rolling hour).
// The per-IP limiter caps one source; a distributed guess never crossed a
// threshold anyone watched (review 2026-08-28). Exposed as a STATUS WORD on
// /api/gateway-status (`operatorAuth`), and the heartbeat pages on "elevated".
const OPERATOR_AUTH_FAIL_ALERT = Math.max(10, parseInt(process.env.OPERATOR_AUTH_FAIL_ALERT || "100", 10) || 100);
const _opAuthFails = [];
let _opAuthAlertedAt = 0;
// Shared across replicas (src/shared-limits.js): every wrong credential is
// also an entry in a shared hour window, and the count every replica
// contributed to is kept here (refreshed by each write, and by the status
// read); the status is the larger of that and this process's own.
const OP_AUTH_SHARED = sharedLimitsEnabled();
let _opAuthShared = { count: 0, at: 0 };
let _opAuthSeq = 0;
const _opAuthProc = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
// A burst from ONE address: OPERATOR_AUTH_BURST wrong credentials inside an
// hour, far under the service-wide alarm, read as its own word
// (operatorGuessing: ok / burst, for the operator and the status probe only).
// A refused session cookie is left out: a browser holding an expired one sends
// it with every page it loads, and a session id cannot be guessed. Counted per
// address digest in the shared store, so attempts split over two containers
// are one burst, and the mark is a shared flag both read.
const OPERATOR_AUTH_BURST = Math.min(10, OPERATOR_ATTEMPT_PER_HOUR);
const BURST_ADDRESSES_MAX = 2_000;
const _opAuthByAddress = new Map(); // digest -> times
let _opBurstUntil = 0;
function markOperatorBurst(req, now) {
  raiseOperatorBurst(req, { ip: operatorAttemptIp(req), now });
  if (_opBurstUntil < now) console.warn(`[operator-auth] ${OPERATOR_AUTH_BURST} or more wrong operator credentials from one address inside an hour; read /__operator/access-record.json`);
  _opBurstUntil = Math.max(_opBurstUntil, now + 3_600_000);
  if (OP_AUTH_SHARED) void sharedLimitsWrite("operator-auth", sharedLimits.flagSet("opauth-burst", "all", _opBurstUntil));
}
function noteOperatorBurst(req, now) {
  const who = operatorClientDigest(operatorAttemptIp(req));
  const times = (_opAuthByAddress.get(who) || []).filter((t) => now - t < 3_600_000);
  times.push(now);
  _opAuthByAddress.delete(who);
  _opAuthByAddress.set(who, times.slice(-OPERATOR_AUTH_BURST));
  while (_opAuthByAddress.size > BURST_ADDRESSES_MAX) _opAuthByAddress.delete(_opAuthByAddress.keys().next().value);
  if (times.length >= OPERATOR_AUTH_BURST) markOperatorBurst(req, now);
  else if (OP_AUTH_SHARED) void sharedLimitsWrite("operator-auth", sharedLimits.windowAdd("opauth-fail-address", who, { windowMs: 3_600_000, member: `${_opAuthProc}:b${++_opAuthSeq}`, now })).then((r) => { if (r?.ok && r.count >= OPERATOR_AUTH_BURST) markOperatorBurst(req, now); });
}
const operatorGuessingStatus = (now = Date.now()) => ({ status: _opBurstUntil > now ? "burst" : "ok" });
// `req` and `kind` (src/operator-access-record.js KINDS): the wrong credential
// is also kept in the operator access record, under a digest of the address.
function noteOperatorAuthFailure(req = null, kind = "fail-token", actor = null) {
  const now = Date.now();
  if (req) noteOperatorAccess(kind, { ip: operatorAttemptIp(req), actor, now });
  if (req && kind !== "fail-session") noteOperatorBurst(req, now);
  _opAuthFails.push(now);
  while (_opAuthFails.length && now - _opAuthFails[0] > 3_600_000) _opAuthFails.shift();
  if (_opAuthFails.length > 5000) _opAuthFails.splice(0, _opAuthFails.length - 5000);
  if (OP_AUTH_SHARED) {
    void sharedLimitsWrite("operator-auth", sharedLimits.windowAdd("opauth-fail", "all", { windowMs: 3_600_000, member: `${_opAuthProc}:${++_opAuthSeq}`, now }))
      .then((r) => { if (r?.ok) { _opAuthShared = { count: r.count, at: now }; alertOperatorAuth(Math.max(_opAuthFails.length, r.count), now); } });
  }
  alertOperatorAuth(_opAuthFails.length, now);
}
function alertOperatorAuth(n, now) {
  if (n >= OPERATOR_AUTH_FAIL_ALERT && now - _opAuthAlertedAt > 600_000) {
    _opAuthAlertedAt = now;
    console.warn(`[operator-auth] ${n} wrong operator credentials in the last hour (threshold ${OPERATOR_AUTH_FAIL_ALERT}) - token guessing in progress; rotate AGENT402_OPERATOR_TOKEN if this persists`);
  }
}
/** Read the shared hour window into the mirror (a no-op without a shared store). */
async function refreshOperatorAuthShared(now = Date.now()) {
  if (!OP_AUTH_SHARED) return;
  const r = await sharedLimits.windowRead("opauth-fail", "all", { windowMs: 3_600_000, now });
  if (r.ok) _opAuthShared = { count: r.count, at: now }; else noteSharedLimitsDegraded("operator-auth", r);
  const f = await sharedLimits.flagGet("opauth-burst", "all", { now });
  if (f.ok && f.until > _opBurstUntil) _opBurstUntil = f.until;
}
function operatorAuthStatus(full = false) {
  const now = Date.now();
  while (_opAuthFails.length && now - _opAuthFails[0] > 3_600_000) _opAuthFails.shift();
  // The shared count is a reading of the hour window; one older than a few
  // minutes may overstate (entries age out), never understate, so it is kept
  // only that long.
  const sharedN = now - _opAuthShared.at < 300_000 ? _opAuthShared.count : 0;
  const n = Math.max(_opAuthFails.length, sharedN);
  // `full` is operator-only. On the PUBLIC surface this is the verdict alone,
  // because the pair {failures1h, threshold} is a live brute-force oracle
  // against our most powerful credential: the threshold says how many wrong
  // tokens per hour stay under the alarm, and the counter is real-time
  // feedback confirming an attacker's probing is being counted - so they can
  // tune a slow grind and WATCH it stay quiet. The verdict alone tells a
  // monitor everything it needs and an attacker nothing they can aim with.
  return full
    ? { status: n >= OPERATOR_AUTH_FAIL_ALERT ? "elevated" : "ok", failures1h: n, threshold: OPERATOR_AUTH_FAIL_ALERT }
    : { status: n >= OPERATOR_AUTH_FAIL_ALERT ? "elevated" : "ok" };
}
// `capability` (src/operator-actors.js CAPABILITIES): the request asks for
// that one power rather than its path (settle-via on a paid call).
function operatorAuthed(req, { headerOnly = false, capability = null } = {}) {
  const token = getOperatorToken(req, { headerOnly });
  const presented = Boolean(token) || Boolean(readCookie(req, OPERATOR_COOKIE));
  if (!presented) return false;  // anonymous: nothing to brute-force, nothing to count
  const ip = operatorAttemptIp(req);
  // Budget already spent: refuse without looking at the credential at all.
  if (operatorAttemptLimiter.peek(ip).limited) return false;
  const cred = credentialOf(token);
  if (credentialOpens(cred, req, capability)) { noteOpened(req, cred, true); return true; } // header token
  const sid = readCookie(req, OPERATOR_COOKIE);
  if (operatorSessionValid(sid) && sessionOpens(sid, req, capability)) { noteOpened(req, sessionBindingOf(sid), false); return true; } // browser session
  // Only a WRONG credential consumes budget. An actor's token outside its
  // rules is a wrong credential (fail-scope, with the actor's name).
  operatorAttemptLimiter.check(ip);
  noteOperatorAuthFailure(req, cred ? "fail-scope" : token ? "fail-token" : "fail-session", cred ? actorLabel(cred) : null);
  return false;
}
// The operator branch of a PUBLIC surface (/health, /api/gateway-status,
// /api/index, the leaderboards, /api/analytics, /api/revenue): read from
// X-Operator-Token only. On these routes an Authorization header is a buyer's
// credential (a credits key, an MPP credential, a key for another service a
// client attaches everywhere), so it is neither compared nor counted; the
// session cookie is scoped to /__operator and never arrives here. The
// operator routes keep the Bearer form for curl.
function operatorElevated(req) { return operatorAuthed(req, { headerOnly: true }); }
// A public surface whose answer differs for the operator: keyed on the
// operator header in every answer, and never stored by a shared cache when
// elevated. Returns operatorElevated(req); call it once per request.
function operatorView(req, res) {
  const elevated = operatorElevated(req);
  res.vary("X-Operator-Token");
  if (elevated) res.set("Cache-Control", "private, no-store");
  return elevated;
}
const reqIsHttps = (req) =>
  req.secure || (req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
// Always mark the session cookie Secure in production, even if a proxy-header
// check would say otherwise (audit R-12).
const IS_PROD = process.env.NODE_ENV === "production";
const operatorCookieSecure = (req) => reqIsHttps(req) || IS_PROD;
// Rate-limit operator login so the root token can't be brute-forced. Only a
// wrong token spends it (the form peeks, compares, then charges a miss), and
// it is kept in the shared store like the attempt budgets above.
const OPERATOR_LOGIN_PER_MIN = 5, OPERATOR_LOGIN_PER_HOUR = 30;
const operatorLoginLimiter = createSharedFailureBudget("oplogin", createRateLimiter("operator-login", { perMin: 5, perHour: 30 }), { perMin: OPERATOR_LOGIN_PER_MIN, perHour: OPERATOR_LOGIN_PER_HOUR, control: "operator-login" });
// @inline-end
return { operatorActorOf, operatorAttemptSpent, getOperatorToken, OP_SESSION_SHARED, newOperatorSession, operatorSessionValid, revokeOperatorSession, syncOperatorSession, operatorWriteRefused, operatorAttemptLimiter, operatorAttemptIp, noteOperatorAuthFailure, refreshOperatorAuthShared, operatorGuessingStatus, operatorAuthStatus, operatorAuthed, operatorElevated, operatorView, operatorCookieSecure, operatorLoginLimiter };
}
