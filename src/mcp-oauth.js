// Connector sign-in (OAuth 2.1) for the hosted MCP connector: a person adds
// the connector to an app, signs in with a code emailed to the address that
// holds their prepaid credits, picks a balance and a daily cap, and the app's
// paid tool calls are paid from that balance. Off unless MCP_OAUTH=on
// (exactly) AND credits are on sale (CREDITS_SALES) on a server with card
// credits configured; off, every route here falls through (404) and /mcp
// answers exactly as it does without this module.
//
// What a grant can do: pay for priced catalog routes from ONE credits key,
// under its daily cap, through the credits gate (hold before the handler,
// debit only on a final 200). Never: read or move the balance, show the key,
// a wallet-identity-bound route (memory, my-usage, attest, feedback) or a
// route that buys from an outside seller (the gate refuses both, as for a
// key). The access token is never a credits key: the connector replays a
// paid call to its own route with a one-call handle (src/mcp-loopback.js).
//
// Protocol: authorization code with PKCE S256 only (plain refused), public
// clients registered dynamically (RFC 7591), exact redirect_uri match, state
// required, codes single-use and short-lived, access tokens short-lived,
// refresh tokens rotated on use with reuse detection (a spent refresh token
// or code presented again revokes the whole grant), RFC 7009 revocation,
// RFC 8414 and RFC 9728 metadata. Every token and code is stored as a
// SHA-256 digest; the email code as an HMAC.
//
// Where the connector is: /mcp answers without a token as before; a token
// of ours makes its paid calls payable from credits, and an expired or
// revoked one is a 401 that names the metadata. /mcp/credits is the same
// connector that asks for sign-in (401 without a token), for apps that only
// start a sign-in when the server asks for one.
//
// State: three documents (src/json-document.js; each a row in the state
// database, updated by compare-and-swap so replicas never drop each other's
// writes), one per kind, so no kind anyone can add to fills another: the
// registered apps (each document held to a size cap; a registration past it
// lets go of the oldest app that never signed anyone in), the pending
// sign-ins (capped per browser, per client address, per wider network and
// per app: a requester over a cap lets go of its own oldest, or its new one
// is refused, never another requester's; a full app or a full map lets go of
// an expired request, then the requester's own, then the oldest request
// nobody has acted on from the holder with the most, and never a sign-in
// with a mailed code still good or a person signed in), and the grants
// with their codes and tokens (made only by a person signed in by email).
// An app that never completed a sign-in is let go after a short idle.
// Tokens carry a tag keyed by this server, so a made-up token is refused
// without a store read, and one found bad is held as bad for a short while.
// Limits: counters in the shared store (src/shared-limits.js), each falling
// back to this process's own count when the shared store does not answer.
// A wrong email code is counted before it is compared, per requester address
// and per emailed code, so parallel guesses meet both bounds together and no
// one else's guesses refuse an email's owner. Thresholds come from the private table;
// a refusal never says which check refused.
import { slowDownText } from "./wait-words.js";
import { mailboxKey } from "./mailbox-key.js";
import { PLAIN_TOOL_NAMES_VALUE } from "./mcp-flagship.js";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import { createCodeAttempts, newEmailCode } from "./email-code.js";
import { SKIP_UPDATE } from "./json-document.js";
import { noteCreditsOps } from "./credits-ops-counts.js";
import { shared, createMemoryLimits } from "./shared-limits.js";
import { envPositive } from "./env-num.js";
import { noteSignInEvent } from "./sign-in-record.js";
import { escapeHtml, headerText } from "./email-text.js";
import { creditsSalesEnabled, creditsHoldersServed, creditsSalesSwitch, creditsBalanceMaxCents, mcpOAuthSwitch, mcpOAuthGuards, CONNECTED_APP_KEEP_DAYS, CREDITS_CONNECTOR_PATH, sanctionedCountry, refusedPaymentSentence } from "./credits-sales.js";
import { saleLocationOf } from "./buyer-location.js";
import { cryptoWithheldForRequest } from "./credits-crypto-region.js";
import { starterOffered, STARTER_READY_TEXT, STARTER_CENTS, STARTER_USD, STARTER_NO_CASH_SENTENCE, starterMailboxKey } from "./credits-starter.js";
import { limiterKey, wideNetworkKey, retryAfterSecondsOf } from "./rate-limit.js";
import { sellablePacks } from "./credits.js";
import { normEmail, validEmail, sameOriginWrite, readCookie, ACCOUNT_PATH, ACCOUNT_COOKIE, mailOffText } from "./credits-account.js";
import { consentPage, consentErrorPage, OAUTH_CONSENT_PATH } from "./mcp-oauth-page.js";
import { START_APPS_PATH } from "./next-step-copy.js";
import { CHECKOUT_CANCELED } from "./credits-page.js";
import { CLAUDE_DIRECTORY_PATH, CLAUDE_DIRECTORY_DOCS_PATH } from "./claude-directory.js";

export const ACCESS_PREFIX = "a402m_";
export const REFRESH_PREFIX = "a402r_";
export const SCOPE = "credits:spend";
/** The most of the service-wide hourly code-mail budget one network may take. */
export const GLOBAL_SHARE = 0.05;
export const AUTH_MCP_PATH = CREDITS_CONNECTOR_PATH;
// The sign-in browser cookie holds an opaque random value only (32 random
// bytes); the server keeps its SHA-256 digest with the pending request, never
// the value, and nothing secret is ever written into it.
const CONSENT_COOKIE = "a402_oauth";
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const ID_RE = /^[0-9a-f]{32}$/;
const CLIENT_RE = /^c_[0-9a-f]{32}$/;
const TOKEN_RE = /^a402[mr]_[A-Za-z0-9_-]{43}$/;
const COOKIE_RE = /^[A-Za-z0-9_-]{43}$/;

export { mcpOAuthSwitch };

// ---- lifetimes (call-time reads) and limits ---------------------------------
// The sign-in's limits (code tries, sends, lockout, per-address rates, the
// bad-token bound, the pending-request cap and the store's size) come from
// the private table (src/credits-guards.js mcpOAuth); without it the sign-in
// is off, so a limit is only read while the table is complete.
const guard = (k) => {
  const v = mcpOAuthGuards()?.[k];
  if (!(Number(v) > 0)) throw Object.assign(new Error("connector sign-in limits are not set"), { statusCode: 503 });
  return Number(v);
};
const cfg = {
  accessTtlMs: () => envPositive("MCP_OAUTH_ACCESS_TTL_SECONDS", 3600) * 1000,
  refreshTtlMs: () => envPositive("MCP_OAUTH_REFRESH_TTL_DAYS", 30) * 86_400_000,
  codeTtlMs: () => Math.min(envPositive("MCP_OAUTH_AUTH_CODE_TTL_SECONDS", 60), 600) * 1000,
  emailCodeTtlMs: () => envPositive("MCP_OAUTH_EMAIL_CODE_TTL_SECONDS", 600) * 1000,
  requestTtlMs: () => envPositive("MCP_OAUTH_REQUEST_TTL_MINUTES", 60) * 60_000,
  defaultCapUsd: () => envPositive("MCP_OAUTH_DEFAULT_CAP_USD", 5),
  emailCodeTries: () => guard("emailCodeTries"),
  sendsPerEmail: () => guard("sendsPerEmail"),
  sendsPerIp: () => guard("sendsPerIp"),
  failsPerEmail: () => guard("failsPerEmail"),
  lockoutMs: () => guard("lockoutMs"),
  tokenPerIp: () => guard("tokenPerIp"),
  authorizePerIp: () => guard("authorizePerIp"),
  registerPerIp: () => guard("registerPerIp"),
  windowMs: () => guard("windowMs"),
  badTokenMax: () => guard("badTokenMax"),
  pendingMax: () => guard("pendingMax"),
  pendingPerAddress: () => guard("pendingPerAddress"),
  pendingPerClient: () => guard("pendingPerClient"),
  pendingPerNetwork: () => guard("pendingPerNetwork"),
  sendsGlobalPerHour: () => guard("sendsGlobalPerHour"),
  sendsPerEmailDay: () => guard("sendsPerEmailDay"),
  unusedClientIdleMs: () => guard("unusedClientIdleMs"),
  documentMaxBytes: () => guard("documentMaxBytes"),
};
// A client address is counted by its limiter key (an IPv6 address by its /64).
const netKey = (ip) => limiterKey(String(ip || "?"));
// A wider network for the pending sign-ins: an IPv6 /48 (an IPv4 address stands alone).
const wideNetKey = (ip) => {
  const k = netKey(ip);
  const m = /^([0-9a-f]{1,4}):([0-9a-f]{1,4}):([0-9a-f]{1,4}):[0-9a-f]{1,4}::\/64$/i.exec(k);
  return m ? `${m[1]}:${m[2]}:${m[3]}::/48` : k;
};
const GRANTS_PER_EMAIL = 20;
const CLIENTS_MAX = 20_000;
const CLIENT_IDLE_MS = 30 * 86_400_000;
const REVOKED_KEEP_MS = CONNECTED_APP_KEEP_DAYS * 86_400_000;
const TOUCH_MS = 5 * 60_000;
const ACCESS_CACHE_MS = 15_000;
// How long a revoked grant's mark stays in the shared store: well past the
// longest any replica keeps a grant it read before the revocation
// (ACCESS_CACHE_MS), clocks apart included.
const GRANT_OUT_MS = 5 * 60_000;
const BAD_CACHE_MS = 60_000;
const BAD_CACHE_MAX = 5_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
// A token: its prefix, 24 random bytes and a tag of 8 bytes keyed by this
// server (base64url: 32 + 11 characters, the 43 TOKEN_RE reads).
const TOKEN_BODY = 32;

const digest = (s) => createHash("sha256").update(String(s)).digest("hex");
/** The row of a stored bag under a key a caller named: the bag's own key
 *  only, so "__proto__", "constructor" or "prototype" names no row and an
 *  assignment to the row can never reach a prototype. */
export function ownRow(bag, key) {
  if (typeof key !== "string" || key === "__proto__" || key === "constructor" || key === "prototype") return undefined;
  return bag && typeof bag === "object" && Object.hasOwn(bag, key) ? bag[key] : undefined;
}
const b64url = (buf) => Buffer.from(buf).toString("base64url");
const sameBytes = (a, b) => secretEqual(String(a), String(b));
const hex = (n) => randomBytes(n).toString("hex");
const s256 = (verifier) => createHash("sha256").update(String(verifier)).digest("base64url");
const str = (v, max = 2000) => (typeof v === "string" && v.length <= max ? v : null);

/** The Authorization header's reading here: null (no token of ours: the
 *  request is not ours to read), "" (ours, malformed), or the token. */
export function bearerShape(value) {
  if (typeof value !== "string" || value.length > 300 || !/^Bearer\s{1,8}a402m_/i.test(value)) return value === undefined || typeof value !== "string" || !/^Bearer\s{1,8}a402m_/i.test(value.slice(0, 40)) ? null : "";
  const tok = value.replace(/^Bearer\s{1,8}/i, "").trim();
  return TOKEN_RE.test(tok) && tok.startsWith(ACCESS_PREFIX) ? tok : "";
}

/** A coarse network for the audit list: the first two parts of the address. */
export function coarseNetwork(ip) {
  const s = String(ip || "").replace(/^::ffff:/, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return `${s.split(".").slice(0, 2).join(".")}.x.x`;
  if (s.includes(":")) return `${s.split(":").slice(0, 2).join(":")}::/32`;
  return null;
}

/** The apps whose own link type (a private-use scheme) is a return address
 *  here. Any program on a device can claim such a scheme, so the list is
 *  closed: one entry per named app, matched whole (scheme, host and path), each
 *  with the reason it is here. Every other return address is a web address
 *  (https, or http on this machine). The code a listed app gets back is useless
 *  without the PKCE verifier its sign-in started with (S256 is required of
 *  every client), which is what makes a claimed scheme safe to return to.
 *  An app joins only when its own documentation, or its own registration as
 *  it arrives, shows a private-use scheme. Read 2026-12-01: VS Code and the
 *  Claude apps return to https or loopback addresses, which every client may
 *  already register; no documentation of their own showing a private-use
 *  scheme was found for Zed or Windsurf, so neither is listed. */
export const NATIVE_APP_RETURNS = Object.freeze([
  Object.freeze({
    app: "Grok Build (formerly Cursor)", scheme: "cursor:", host: "anysphere.cursor-mcp", path: "/oauth/callback",
    reason: "The editor registers this address for every connector it adds, alone or beside its loopback one; refusing it refuses the editor's whole registration.",
  }),
]);

/** The listed app a return address belongs to, or null: the address must be
 *  the entry's whole address, with no query, fragment, port or credentials. */
export function nativeAppReturn(u) {
  if (typeof u !== "string" || u.length > 500) return null;
  let url;
  try { url = new URL(u); } catch { return null; }
  if (url.hash || url.search || url.username || url.password || url.port) return null;
  return NATIVE_APP_RETURNS.find((e) => url.protocol === e.scheme && url.host === e.host && url.pathname === e.path && u === `${e.scheme}//${e.host}${e.path}`) || null;
}

/** A redirect URI a client may register: https, http on this machine, or a
 *  listed app's own return address (NATIVE_APP_RETURNS); no fragment. */
export function redirectUriAllowed(u) {
  if (typeof u !== "string" || u.length > 500) return false;
  let url;
  try { url = new URL(u); } catch { return false; }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return nativeAppReturn(u) !== null;
}

export function buildCodeEmail({ code, appName }) {
  const subject = "Your Agent402 sign-in code";
  const lead = `Your code to connect ${appName} to your Agent402 credits balance is ${code}. It works once, for a few minutes.`;
  const why = "You are getting this because someone asked to connect an app to the credits balance on this email at agent402.tools. If that was not you, ignore this email; nothing is connected without the code.";
  // design-tokens: literal-start (email HTML)
  const html = `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:0 auto;color:#111315"><h2 style="font-weight:700">${escapeHtml(subject)}</h2><p style="color:#3A3F45;line-height:1.55">${escapeHtml(lead)}</p><p style="font-family:monospace;font-size:28px;letter-spacing:.2em;color:#111315">${escapeHtml(code)}</p><p style="color:#626970;font-size:12px;margin-top:26px">${escapeHtml(why)}</p></div>`;
  // design-tokens: literal-end
  const text = `${subject}\n\n${lead}\n\n${code}\n\n${why}\n\nAgent402`;
  return { subject, html, text };
}

/** The notice sent once an app is connected: a record of what was allowed
 *  and where to undo it. */
export function buildConnectedEmail({ appName, capUsd, manageUrl, starter = false }) {
  const subject = "An app was connected to your Agent402 credits";
  const lead = `${appName} can now pay for Agent402 tool calls from the credits balance on this email, up to $${Number(capUsd).toFixed(2)} a day, only when a call succeeds.${starter ? ` It is your ${STARTER_USD} starter balance: try a first call such as the current weather anywhere (the weather.current tool). ${STARTER_NO_CASH_SENTENCE}` : ""}`;
  const manage = `Change its daily cap or disconnect it at any time on your balance page: ${manageUrl}`;
  const why = "You are getting this because this email's sign-in code was used to connect the app. If that was not you, disconnect it on the balance page; a disconnected app stops paying at once.";
  // design-tokens: literal-start (email HTML)
  const html = `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:0 auto;color:#111315"><h2 style="font-weight:700">${escapeHtml(subject)}</h2><p style="color:#3A3F45;line-height:1.55">${escapeHtml(lead)}</p><p style="color:#3A3F45;line-height:1.55">Change its daily cap or disconnect it at any time on <a href="${escapeHtml(manageUrl)}" style="color:#0F5E43">your balance page</a>.</p><p style="color:#626970;font-size:12px;margin-top:26px">${escapeHtml(why)}</p></div>`;
  // design-tokens: literal-end
  const text = `${subject}\n\n${lead}\n\n${manage}\n\n${why}\n\nAgent402`;
  return { subject, html, text };
}

/**
 * @param {object} d
 * @param {object} d.credits   createCredits() (balancesForEmail, createCheckout, claim, sessionOwner, grantSpentToday)
 * @param {object} d.account   createCreditsAccount() (sessionEmail), for the balance page's list
 * @param {object} d.store          a json-document for grants, their codes and tokens
 * @param {object} [d.clientStore]  a json-document for registered apps (default: d.store)
 * @param {object} [d.requestStore] a json-document for pending sign-ins (default: d.store)
 * @param {object} [d.starter]      createStarterGrants() (src/credits-starter.js); none = no starter balance is given
 * @param {Buffer|string} d.secret
 */
export function createMcpOAuth({ credits, account = null, store, clientStore = null, requestStore = null, starter = null, secret, baseUrl, sendEmail, mailOn = () => true, limits = shared, now = () => Date.now(), log = console.log, record = noteSignInEvent }) {
  const local = createMemoryLimits({ keyCap: 20_000 });
  // Its own key, derived from the one handed in, so no other surface's token verifies here.
  const own = secret ? createHmac("sha256", secret).update("mcp-oauth").digest() : null;
  const mac = (purpose, body) => createHmac("sha256", own).update(`${purpose}|${body}`).digest("base64url");
  // A grant names its owner by a keyed digest of the email (`emailMac`), never
  // the address: the balance page only compares it with the signed-in email.
  // A grant an older build wrote with `email` is rewritten on the next write
  // of the grants document (the prune below), and matched by either form
  // until then.
  const emailMacOf = (e) => (own && e ? mac("grant-email", String(e)) : null);
  const grantOwnedBy = (g, e) => Boolean(g && e) && ((typeof g.emailMac === "string" && g.emailMac === emailMacOf(e)) || (typeof g.email === "string" && g.email === e));
  // The directory connector (/mcp/claude, src/claude-directory.js) is signed in
  // the same way, under the same scope and token rules: its own resource.
  const resources = new Set([`${baseUrl}/mcp`, `${baseUrl}${AUTH_MCP_PATH}`, `${baseUrl}${CLAUDE_DIRECTORY_PATH}`]);
  // The plain-names listing (/mcp?tool_names=underscore, src/mcp-flagship.js)
  // is the same connector: a host that registered that URL names it as the
  // resource, read as the URL without the query.
  const PLAIN_QUERY = `?tool_names=${PLAIN_TOOL_NAMES_VALUE}`;
  const canonicalResource = (r) => (typeof r === "string" && r.endsWith(PLAIN_QUERY) ? r.slice(0, -PLAIN_QUERY.length) : r);
  // On while a key's holder is served (also while the service winds down, so
  // a connected app keeps spending the balance); the purchase inside it reads
  // creditsSalesEnabled itself.
  const enabled = () => mcpOAuthSwitch() && creditsHoldersServed() && Boolean(secret);
  // Both switches set but the private table missing or incomplete: the
  // sign-in does not start, and its routes answer a generic 503.
  const waiting = () => mcpOAuthSwitch() && creditsSalesSwitch() && !creditsHoldersServed();

  // ---- limits: one hit on a shared fixed-window counter (local on a miss) ----
  // One key per counter, read and written through this one function.
  const counterKey = (name, key) => digest(`${name}|${key}`).slice(0, 40);
  async function add(name, key, delta, windowMs) {
    const k = counterKey(name, key);
    let r = await limits.counterAdd(`mcpo-${name}`, k, delta, windowMs).catch(() => ({ ok: false }));
    if (!r?.ok) r = await local.counterAdd(`mcpo-${name}`, k, delta, windowMs);
    return Number(r.value) || 0;
  }
  const over = async (name, key, limit, windowMs = cfg.windowMs()) => (await add(name, key, 1, windowMs)) > limit;
  // A code attempt is counted BEFORE the code is compared (src/email-code.js):
  // per requester network and per emailed code (the pending sign-in it was
  // mailed to), never per email, so a stranger's guesses never refuse the
  // owner's own sign-in; a right code gives its numbers back.
  async function get(name, key) {
    const k = counterKey(name, key);
    let r = await limits.counterGet(`mcpo-${name}`, k).catch(() => ({ ok: false }));
    if (!r?.ok) r = await local.counterGet(`mcpo-${name}`, k);
    return Number(r.value) || 0;
  }
  const attempts = createCodeAttempts({ add, get, failsMax: () => cfg.failsPerEmail(), triesMax: () => cfg.emailCodeTries(), lockoutMs: () => cfg.lockoutMs(), codeTtlMs: () => cfg.emailCodeTtlMs() });
  const locked = (ip) => attempts.locked(netKey(ip));
  /** "ok" (compare it), "locked" (the address is past its bound) or "spent" (the code is). */
  const takeAttempt = (ip, rid, h) => attempts.take(netKey(ip), rid, h);
  const giveBack = (ip, rid, h) => attempts.giveBack(netKey(ip), rid, h);

  // ---- the stores: one document per kind ----------------------------------------
  const unavailable = () => Object.assign(new Error("connector sign-in store unavailable"), { statusCode: 503 });
  const FULL = Symbol("full");
  const bytes = (b, keys) => Buffer.byteLength(JSON.stringify(keys.map((k) => b[k])));
  // `keys`: the top-level maps this kind owns (a shared document keeps the
  // other kinds' maps as they are). `prune`: drops what has lapsed. A change
  // marked `grows` is refused (503) when this kind would pass its size cap.
  function kind(st, keys, prune) {
    const shape = (raw) => {
      const o = raw && typeof raw === "object" ? raw : {};
      for (const k of keys) if (!o[k] || typeof o[k] !== "object") o[k] = {};
      return o;
    };
    return {
      async view() {
        const r = await st.read();
        if (!r?.ok) throw unavailable();
        return shape(r.body);
      },
      async change(fn, { grows = false } = {}) {
        let out;
        const r = await st.update((raw) => {
          const b = prune(shape(raw), now());
          const v = fn(b);
          if (v === SKIP_UPDATE) { out = undefined; return SKIP_UPDATE; }
          if (v === FULL) { out = FULL; return SKIP_UPDATE; }
          if (grows && bytes(b, keys) > cfg.documentMaxBytes()) { out = FULL; return SKIP_UPDATE; }
          out = v;
          return b;
        }, { fallback: {} });
        if (!r?.ok || out === FULL) throw unavailable();
        return out;
      },
    };
  }
  const lastSeen = (c) => Math.max(Number(c.at) || 0, Number(c.usedAt) || 0, Number(c.doneAt) || 0);
  // An app that never completed a sign-in is let go after a short idle (never
  // while a sign-in it started could still finish); one that did, after the
  // longest a refresh token could still be presented.
  const clientIdleOut = (c, t) => t - lastSeen(c) > (c.doneAt ? Math.max(CLIENT_IDLE_MS, cfg.refreshTtlMs() + DAY_MS) : Math.max(cfg.unusedClientIdleMs(), cfg.requestTtlMs()));
  const clients = kind(clientStore || store, ["clients"], (b, t) => {
    for (const [k, c] of Object.entries(b.clients)) if (!c || clientIdleOut(c, t)) delete b.clients[k];
    return b;
  });
  const requests = kind(requestStore || store, ["reqs"], (b, t) => {
    for (const [k, r] of Object.entries(b.reqs)) if (!(r?.exp > t)) delete b.reqs[k];
    return b;
  });
  // Set (never stored: a symbol is not serialized) on a document the prune rewrote.
  const REWROTE = Symbol("rewrote");
  const grantsKind = kind(store, ["codes", "grants", "tokens", "endedAccounts"], (b, t) => {
    // Kept past the life of any sign-in that began before it.
    for (const [k, at] of Object.entries(b.endedAccounts)) if (!(Number(at) + cfg.requestTtlMs() + HOUR_MS > t)) delete b.endedAccounts[k];
    for (const [k, c] of Object.entries(b.codes)) if (!(c.exp > t - 600_000)) delete b.codes[k];
    for (const [k, x] of Object.entries(b.tokens)) if (!(x.exp > t) || !b.grants[x.g] || b.grants[x.g].revokedAt) delete b.tokens[k];
    for (const [k, g] of Object.entries(b.grants)) if (g.revokedAt && t - Date.parse(g.revokedAt) > REVOKED_KEEP_MS) delete b.grants[k];
    for (const g of Object.values(b.grants)) {
      if (g && typeof g.email === "string" && own) { if (!g.emailMac) g.emailMac = emailMacOf(g.email); delete g.email; b[REWROTE] = true; }
    }
    return b;
  });
  const change = (fn, opts) => grantsKind.change(fn, opts);
  // The balance page's first read in this process writes the document once
  // when a grant still holds an email, so the prune rewrites it at once (a
  // failed write is tried again by the next page read, never on the token path).
  let digestsWritten = null;
  const writeDigestsOnce = () => (digestsWritten ||= change((b) => (b[REWROTE] ? true : SKIP_UPDATE)).catch(() => { digestsWritten = null; }));
  const view = () => grantsKind.view();
  // An app's last use, written at most once per TOUCH_MS (`done`: it completed a sign-in).
  const touchClient = (clientId, { done = false } = {}) => clients.change((b) => {
    const c = ownRow(b.clients, clientId);
    if (!c) return SKIP_UPDATE;
    const t = now();
    if (!(done && !c.doneAt) && t - (Number(c.usedAt) || 0) < TOUCH_MS) return SKIP_UPDATE;
    c.usedAt = t;
    if (done && !c.doneAt) c.doneAt = t;
    return true;
  }).catch(() => { /* the last-use time is advisory */ });

  // ---- tokens: a tag keyed by this server, checked before any store read ----
  const tagOf = (prefix, body) => mac("token", `${prefix}${body}`).slice(0, 43 - TOKEN_BODY);
  const mint = (prefix) => { const body = b64url(randomBytes(24)); return `${prefix}${body}${tagOf(prefix, body)}`; };
  const minted = (tok) => {
    if (typeof tok !== "string" || !TOKEN_RE.test(tok)) return false;
    const prefix = tok.slice(0, ACCESS_PREFIX.length), body = tok.slice(prefix.length, prefix.length + TOKEN_BODY);
    return sameBytes(tok.slice(prefix.length + TOKEN_BODY), tagOf(prefix, body));
  };
  // Digests of tokens found bad (not on file, expired, revoked), held briefly
  // so the same bad token is not read from the store again and again.
  const badCache = new Map();
  const heldBad = (key, t) => { const u = badCache.get(key); if (u && u > t) return true; if (u) badCache.delete(key); return false; };
  const holdBad = (key, t) => { badCache.delete(key); badCache.set(key, t + BAD_CACHE_MS); while (badCache.size > BAD_CACHE_MAX) badCache.delete(badCache.keys().next().value); };

  // A verified access token's grant, kept briefly in this process. A revoke
  // here clears it, and every revoke also puts a mark in the shared store
  // (`grant-out`, keyed by the grant id, kept GRANT_OUT_MS): a kept grant is
  // served only after that mark is read and found absent, so a grant revoked
  // on another replica is refused on the next call here, not ACCESS_CACHE_MS
  // later. One store read per call; a store that does not answer sends the
  // call to the grants document instead, which records the revocation.
  const accessCache = new Map();
  const forgetGrant = (gid) => { for (const [k, v] of accessCache) if (v.grant.id === gid) accessCache.delete(k); };
  // The sign-in record (src/sign-in-record.js): never holds up or fails a sign-in.
  const note = (kind, o) => { try { record(kind, o); } catch { /* advisory */ } };
  /** true: marked revoked; false: no mark; null: the store did not answer. */
  async function grantOut(gid) {
    let r = null;
    try { r = await limits.flagGet("mcpo-grant-out", gid, { now: now() }); } catch { r = null; }
    if (!r?.ok) return null;
    return Number(r.until) > 0;
  }
  let grantOutMissLogged = 0;
  /**
   * A grant ended (`ended`: by this call, not before it): this process drops
   * it, the shared store is marked so every replica drops it at once (awaited,
   * so the caller's answer comes after the mark), and the sign-in record keeps
   * the revocation. Never throws.
   */
  async function endedGrant(gid, why, { ended = true, keyId = null, ip = null } = {}) {
    forgetGrant(gid);
    const t = now();
    let put = null;
    try { put = await limits.flagSet("mcpo-grant-out", gid, t + GRANT_OUT_MS, { now: t }); } catch { put = null; }
    if (!put?.ok && t - grantOutMissLogged > 60_000) { grantOutMissLogged = t; log("[mcp-oauth] a revoked grant's mark was not written to the shared store; other replicas drop it when their kept copy lapses"); }
    if (ended) note("grant-revoked", { ip, subject: keyId ? `key:${keyId}` : `grant:${gid}`, reason: why });
  }

  function grantView(g, id) { return { id, keyId: g.keyId, capUsd: g.capUsd, clientId: g.clientId, scope: g.scope, resource: g.resource ?? null }; }
  // A token is accepted only on the resource its grant names: /mcp and
  // /mcp/credits are one connector (one resource group), the directory
  // connector (/mcp/claude) another. A grant that names no resource (its
  // client sent none) belongs to the connector at /mcp.
  const resourceGroupOf = (r) => (r === `${baseUrl}${CLAUDE_DIRECTORY_PATH}` || r === CLAUDE_DIRECTORY_PATH ? "directory" : "connector");

  function issueTokens(b, gid, fam) {
    const t = now();
    const access = mint(ACCESS_PREFIX);
    const refresh = mint(REFRESH_PREFIX);
    b.tokens[digest(access)] = { g: gid, k: "a", exp: t + cfg.accessTtlMs() };
    b.tokens[digest(refresh)] = { g: gid, k: "r", exp: t + cfg.refreshTtlMs(), fam };
    return { access_token: access, token_type: "Bearer", expires_in: Math.floor(cfg.accessTtlMs() / 1000), refresh_token: refresh, scope: SCOPE };
  }
  function revokeIn(b, gid, why) {
    const g = ownRow(b.grants, gid);
    if (!g || g.revokedAt) return false;
    g.revokedAt = new Date(now()).toISOString();
    g.revokedWhy = why;
    for (const [k, x] of Object.entries(b.tokens)) if (x.g === gid) delete b.tokens[k];
    for (const [k, c] of Object.entries(b.codes)) if (c.grantId === gid) delete b.codes[k];
    return true;
  }

  /** The grant behind a presented access token: { grant } or { invalid: true }; null when no token of ours is presented. */
  async function resolveBearer(req, path = "/mcp") {
    const found = await resolveBearerAnywhere(req);
    if (!found?.grant) return found;
    if (resourceGroupOf(found.grant.resource) !== resourceGroupOf(path)) return { invalid: true, wrongResource: true };
    return found;
  }
  async function resolveBearerAnywhere(req) {
    const tok = bearerShape(req.headers?.authorization);
    if (tok === null) return null;
    // A failed lookup is counted per client address. Every failed lookup is
    // answered 401 invalid_token, the reason it failed (expired, revoked or
    // unknown), and past the bound the 401 also carries Retry-After: the
    // count slows a client that keeps presenting bad tokens and never
    // replaces the reason. A token that fails the tag check, or that was
    // found bad a moment ago, is refused here without a store read; a valid
    // token passes both and is never refused by this count.
    const bad = async () => {
      const over = await add("bearer-bad", `bad|${netKey(req.ip)}`, 1, cfg.windowMs()) > cfg.badTokenMax();
      return over ? { invalid: true, slowed: true } : { invalid: true };
    };
    if (!tok || !minted(tok)) return bad();
    const key = digest(tok);
    const hit = accessCache.get(key);
    const t = now();
    if (hit && hit.until > t && hit.exp > t) {
      // Kept here: served only once the shared store says no replica revoked it.
      const out = await grantOut(hit.grant.id);
      if (out === false) return { grant: hit.grant };
      accessCache.delete(key);
      if (out === true) { holdBad(key, t); return bad(); }
    }
    accessCache.delete(key);
    if (heldBad(key, t)) return bad();
    let b;
    try { b = await view(); } catch { return { unavailable: true }; }
    const x = b.tokens[key];
    const g = x && x.k === "a" && x.exp > t ? b.grants[x.g] : null;
    if (!g || g.revokedAt) { holdBad(key, t); return bad(); }
    const grant = grantView(g, x.g);
    if (accessCache.size > 5000) accessCache.delete(accessCache.keys().next().value);
    accessCache.set(key, { until: t + ACCESS_CACHE_MS, exp: x.exp, grant });
    if (t - (Date.parse(g.lastUsedAt || 0) || 0) > TOUCH_MS) {
      const net = coarseNetwork(req.ip);
      change((bb) => { const gg = bb.grants[x.g]; if (!gg || gg.revokedAt) return SKIP_UPDATE; gg.lastUsedAt = new Date(t).toISOString(); if (net) gg.lastNetwork = net; return true; })
        .catch(() => { /* the audit time is advisory */ });
    }
    return { grant };
  }

  // ---- grants for the balance page --------------------------------------------
  async function grantsForEmail(email) {
    const e = normEmail(email);
    await writeDigestsOnce();
    const b = await view();
    const out = [];
    for (const [id, g] of Object.entries(b.grants)) {
      if (!grantOwnedBy(g, e) || g.revokedAt) continue;
      // A balance combined into another: the app pays from the one that was kept.
      const keyId = (await Promise.resolve(credits.liveKeyId?.(g.keyId)).catch(() => null)) || g.keyId;
      out.push({ id, app: g.clientName, keyId, capUsd: g.capUsd, createdAt: g.createdAt, lastUsedAt: g.lastUsedAt || null, lastNetwork: g.lastNetwork || null, spentTodayUsd: await credits.grantSpentToday(g.keyId, id).catch(() => null) });
    }
    return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }
  // The grants bound to one key id, for the key holder's spend view
  // (GET /api/credits/spend): the app's name, its cap and dates only; no
  // email, network or token. The caller has already proved the key.
  async function grantsForKey(keyId) {
    const k = String(keyId || "");
    if (!/^[0-9a-f]{12}$/.test(k)) return [];
    const b = await view();
    const out = [];
    for (const [id, g] of Object.entries(b.grants)) {
      if (g.keyId !== k || g.revokedAt) continue;
      out.push({ id, app: g.clientName, capUsd: g.capUsd, createdAt: g.createdAt, lastUsedAt: g.lastUsedAt || null });
    }
    return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }
  async function revokeForEmail(email, id) {
    const e = normEmail(email);
    if (!ID_RE.test(String(id || ""))) return false;
    let keyId = null;
    const ok = await change((b) => { const g = ownRow(b.grants, id); if (!grantOwnedBy(g, e)) return false; keyId = g.keyId || null; return revokeIn(b, id, "owner"); });
    if (ok) { await endedGrant(id, "owner", { keyId }); noteCreditsOps("signInsRevoked"); }
    return Boolean(ok);
  }
  // Every grant of one account, whichever of its keys pays, ended by the
  // operator (POST /__operator/credits/end-access): the access and refresh
  // tokens stop at once on every server, and a sign-in of that account still
  // at the consent screen is dropped. One whose approval had already left that
  // screen meets the mark set here: `endedAccounts` holds when the account's
  // access ended, in the grants' own document, and the write that makes a grant
  // refuses a sign-in made at or before it. So the two writes have no gap.
  // Resolves the count ended; throws when a store does not answer.
  async function endAllForEmail(email) {
    const e = normEmail(email);
    if (!e) return 0;
    await requests.change((b) => {
      let n = 0;
      for (const [rid, r] of Object.entries(b.reqs)) if (r && (r.email === e || r.otp?.email === e)) { delete b.reqs[rid]; n++; }
      return n ? true : SKIP_UPDATE;
    });
    const ended = [];
    await change((b) => {
      ended.length = 0;
      b.endedAccounts[emailMacOf(e)] = now();
      for (const [id, g] of Object.entries(b.grants)) if (grantOwnedBy(g, e) && revokeIn(b, id, "operator")) ended.push([id, g.keyId || null]);
      return true;
    });
    for (const [id, keyId] of ended) { await endedGrant(id, "operator", { keyId }); noteCreditsOps("signInsRevoked"); }
    return ended.length;
  }
  // A credits key revoked by its holder (src/credits.js revokeByKey,
  // revokeFor) ends every grant made from it: its access and refresh tokens
  // stop at once, as an owner's disconnect does. Resolves the count ended.
  async function revokeForKey(keyId) {
    const k = String(keyId || "");
    if (!/^[0-9a-f]{12}$/.test(k)) return 0;
    const ended = [];
    await change((b) => {
      ended.length = 0;
      for (const [id, g] of Object.entries(b.grants)) if (g && g.keyId === k && revokeIn(b, id, "key-revoked")) ended.push(id);
      return ended.length ? true : SKIP_UPDATE;
    });
    // Each grant ended is one sign-in revoked, as an owner's disconnect counts one.
    for (const id of ended) { await endedGrant(id, "key-revoked", { keyId: k }); noteCreditsOps("signInsRevoked"); }
    return ended.length;
  }
  const capOf = (v) => {
    const n = Number(String(v ?? "").trim());
    const max = creditsBalanceMaxCents() / 100;
    return Number.isFinite(n) && n >= 0.01 && n <= max && Math.round(n * 100) === n * 100 ? n : null;
  };
  async function setCapForEmail(email, id, capRaw) {
    const e = normEmail(email);
    const cap = capOf(capRaw);
    if (cap == null || !ID_RE.test(String(id || ""))) return { ok: false, status: 400 };
    const ok = await change((b) => { const g = ownRow(b.grants, id); if (!g || !grantOwnedBy(g, e) || g.revokedAt) return false; g.capUsd = cap; return true; });
    if (ok) forgetGrant(id);
    return ok ? { ok: true, capUsd: cap } : { ok: false, status: 404 };
  }

  // ---- the consent request -------------------------------------------------------
  const csrfOf = (rid, cookie) => mac("csrf", `${rid}|${digest(cookie)}`);
  async function sendCode(rid, email, ip, appName, { owner = false } = {}) {
    // Every address gets a code, as every address gets a sign-in link on the
    // balance page: a purchase is made signed in, so a first purchase starts
    // here the same way. The answer is the same for every address. Resolves
    // "limited" (refused by a limit; no code made), "gone" (no such sign-in)
    // or whether the mail was sent. The service-wide budget is read last, so
    // a send another limit refused does not spend it.
    // Each budget meters the requester (its network, an IPv6 /64), and each
    // is charged before it is compared (count first): asks sent in parallel
    // cannot all pass a total read before any of them was charged. A refused
    // ask gives back every count it charged, so it raises no counter another
    // requester is judged by (scripts/test-limiter-identity.js):
    //   - per (mailbox, network): the requester's own share for an address it
    //     names (the mailbox folds "+tag" and dotted spellings, src/mailbox-key.js);
    //   - the mailbox's day ceiling across requesters, first sends included;
    //     past it a network's first send of the day comes from a fixed
    //     per-mailbox allowance (the same size as the ceiling), so the mail a
    //     mailbox gets is bounded however many networks ask. That first send
    //     is taken once per wider network (wideNetworkKey), so rotating
    //     addresses inside one cannot spend the allowance an owner's own
    //     network needs. A browser signed in to the mailbox on the balance
    //     page (`owner`) has shown it is the owner's: past the ceiling it is
    //     held to its own share above and to one more ceiling's worth for the
    //     mailbox across every network a signed-in browser asks from, so
    //     strangers' asks cannot fill the ceiling against it;
    //   - the service-wide hourly budget: one network takes at most
    //     GLOBAL_SHARE of it, and so does the /48 an IPv6 /64 sits in, so
    //     rotating /64s inside one /48 takes one share in all. Once it is
    //     spent a network with no send
    //     today still gets one code, so draining it stops no one else. That
    //     first send is counted per wider network too (an IPv6 /48, an IPv4
    //     /24: wideNetworkKey), so rotating addresses inside one allocation
    //     gets one in all.
    if (await locked(ip) || await over("send-ip", netKey(ip), cfg.sendsPerIp())) return "limited";
    const mailbox = mailboxKey(email);
    const net = netKey(ip);
    const mine = `${mailbox}|${net}`;
    if (await over("send-email", mine, cfg.sendsPerEmail())) return "limited";
    const perDay = cfg.sendsPerEmailDay();
    const charged = [];
    const charge = async (name, key, windowMs) => { const v = await add(name, key, 1, windowMs); charged.push([name, key, windowMs]); return v; };
    const refuse = async () => { await Promise.all(charged.map(([n, k, w]) => add(n, k, -1, w))).catch(() => {}); return "limited"; };
    const wideNet = wideNetworkKey(String(ip || "?"));
    const mineToday = await charge("send-email-day", mine, DAY_MS);
    if (mineToday > perDay) return refuse();
    const wideMineToday = await charge("send-email-wide-day", `${mailbox}|${wideNet}`, DAY_MS);
    if (await charge("send-mailbox-day", mailbox, DAY_MS) > perDay) {
      // Past the mailbox's ceiling: a wider network's first send of the day, from the fixed allowance.
      if (owner) { if (await charge("send-mailbox-owner-day", mailbox, DAY_MS) > perDay) return refuse(); }
      else if (mineToday > 1 || wideMineToday > 1 || await charge("send-mailbox-cold-day", mailbox, DAY_MS) > perDay) return refuse();
    }
    const globalMax = cfg.sendsGlobalPerHour();
    const shareMax = Math.max(1, Math.ceil(globalMax * GLOBAL_SHARE));
    if (await charge("send-net-hour", net, HOUR_MS) > shareMax) return refuse();
    // The same share for the /48 an IPv6 /64 sits in (an IPv4 address stands alone).
    const site = wideNetKey(ip);
    if (site !== net && await charge("send-site-hour", site, HOUR_MS) > shareMax) return refuse();
    const netToday = await charge("send-net-day", net, DAY_MS);
    const wideToday = await charge("send-wide-day", wideNet, DAY_MS);
    if (await charge("send-global", "all", HOUR_MS) > globalMax && (netToday > 1 || wideToday > 1)) return refuse();
    const code = newEmailCode();
    const t = now();
    const set = await requests.change((b) => {
      const r = ownRow(b.reqs, rid);
      if (!r) return false;
      r.otp = { h: mac("otp", `${rid}|${email}|${code}`), email, exp: t + cfg.emailCodeTtlMs(), tries: 0 };
      return true;
    });
    if (!set) return "gone";
    const m = buildCodeEmail({ code, appName });
    const sent = await sendEmail({ to: email, subject: headerText(m.subject), html: m.html, text: m.text }).catch(() => false);
    if (!sent) log("[mcp-oauth] a sign-in code email was not sent");
    return sent;
  }

  // ---- the starter balance (src/credits-starter.js) ----------------------------
  // At a first sign-in by email on the credits connector (never the directory
  // connector): an email that holds no credits key of any kind, from a
  // country not under comprehensive US sanctions, may be given a starter
  // balance; the grant's own bounds (mailbox, address, network, the day's
  // total) are decided in one write by `starter.claim`. Answers true when a
  // balance was given. A key that could not be written gives its claim back.
  async function offerStarter(email, ip, req, resource) {
    if (!starter || !credits || typeof credits.issueStarter !== "function") return false;
    if (resourceGroupOf(resource) !== "connector" || !starterOffered()) return false;
    if (sanctionedCountry(saleLocationOf(req).buyerCountry)) return false;
    const held = await credits.balancesForEmail(email);
    if (!Array.isArray(held) || held.length) return false;
    if (typeof starter.open === "function" && !(await starter.open())) return false;
    // Nor one held under another spelling of the same inbox (a tag, a dot, an alias domain).
    if (typeof credits.inboxHoldsKey === "function" && await credits.inboxHoldsKey(email, starterMailboxKey)) return false;
    const c = await starter.claim({ email, ip });
    if (!c?.ok) return false;
    let made = null;
    try { made = await credits.issueStarter({ email, cents: STARTER_CENTS }); } catch (e) { log(`[mcp-oauth] a starter balance could not be written: ${String(e?.message || e).slice(0, 120)}`); }
    if (made?.status !== "issued") { await starter.release(c.claim).catch(() => false); return false; }
    noteCreditsOps("starterGranted");
    return true;
  }

  function mount(app, { express, clientIp }) {
    // Switches set, private table missing: the sign-in's own routes answer a
    // generic 503 (nothing names what is missing); /mcp itself is untouched.
    const OWN = /^\/(oauth\/|\.well-known\/oauth-|mcp\/(credits|claude)(\/|$))/;
    app.use((req, res, next) => {
      if (!OWN.test(req.path) || !waiting()) return next();
      res.set("Cache-Control", "no-store").set("Retry-After", "300");
      return res.status(503).json({ error: "temporarily_unavailable", error_description: "Connecting an app to credits is unavailable right now. Try again later." });
    });
    const form = express.urlencoded({ extended: false, limit: "8kb" });
    const json = express.json({ limit: "16kb" });
    const secure = /^https:/i.test(baseUrl);
    const siteOrigin = (() => { try { return new URL(baseUrl).origin; } catch { return ""; } })();
    const noStore = (res) => res.set("Cache-Control", "no-store").set("Pragma", "no-cache").set("X-Robots-Tag", "noindex, nofollow");
    const cors = (res) => res.set("Access-Control-Allow-Origin", "*").set("Access-Control-Allow-Headers", "Content-Type, Authorization, MCP-Protocol-Version").set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    const oauthErrOf = (res, status, error, description) => noStore(res).status(status).json({ error, ...(description ? { error_description: description } : {}) });
    const oauthErr = oauthErrOf;
    const busy = (res) => { noStore(res).set("Retry-After", "60"); return res.status(429).json({ error: "invalid_request", error_description: "Too many requests. Try again later." }); };
    const resourceMeta = (resource) => ({ resource, authorization_servers: [baseUrl], scopes_supported: [SCOPE], bearer_methods_supported: ["header"], resource_name: "Agent402 MCP connector", resource_documentation: resource === `${baseUrl}${CLAUDE_DIRECTORY_PATH}` ? `${baseUrl}${CLAUDE_DIRECTORY_DOCS_PATH}` : `${baseUrl}/llms.txt` });
    const challenge = (path, invalid) => `Bearer realm="agent402", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource${path}", scope="${SCOPE}"${invalid ? ', error="invalid_token"' : ""}`;
    const unauthorized = (res, path, invalid, slowed = false) => {
      noStore(res).set("WWW-Authenticate", challenge(path, invalid)).set("Access-Control-Allow-Origin", "*").set("Access-Control-Expose-Headers", slowed ? "WWW-Authenticate, Retry-After" : "WWW-Authenticate");
      if (slowed) res.set("Retry-After", "60");
      // A caller that is no MCP client (a script, a person following a link
      // from a doc) reads where a person signs in and buys credits: the page,
      // in a Link header and in the error's data. The code, the message and
      // the challenge an MCP client reads are unchanged.
      res.set("Link", `<${baseUrl}/credits>; rel="help"`);
      return res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: invalid ? "The access token is expired or revoked. Sign in again." : "Sign in to pay for tool calls from your Agent402 credits.", data: { hint: `This address is a connector for an app, not a page: add it to your AI app as a connector and sign in there. To buy credits or read your balance in a browser, open ${baseUrl}/credits.`, credits: `${baseUrl}/credits`, setup: `${baseUrl}/start#apps`, charged: false } }, id: null });
    };
    // The consent answers: never framed, forms only to this site, the card
    // checkout and the app's own return address.
    const pageHeaders = (res, returnOrigin = null) => {
      noStore(res).set("X-Frame-Options", "DENY").set("Referrer-Policy", "no-referrer");
      res.set("Content-Security-Policy", `default-src 'self'; img-src 'self' data:; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self' https://checkout.stripe.com${returnOrigin ? ` ${returnOrigin}` : ""}; frame-ancestors 'none'`);
      return res;
    };
    const cookieOut = (v, maxAgeS) => `${CONSENT_COOKIE}=${v}; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;
    // A listed app's address has no web origin: its form-action source is the
    // scheme alone, and the page names the app in place of a host.
    const originOf = (u) => { const app = nativeAppReturn(u); if (app) return app.scheme; try { return new URL(u).origin; } catch { return null; } };
    const hostOf = (u) => { const app = nativeAppReturn(u); if (app) return `the ${app.app} app on this device`; try { return new URL(u).host; } catch { return "?"; } };
    const errPage = (res, status, title, text) => pageHeaders(res).status(status).type("html").send(consentErrorPage(baseUrl, title, text));
    const redirectWith = (res, uri, params) => {
      const u = new URL(uri);
      for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
      noStore(res).redirect(303, u.toString());
    };

    // ---- metadata (RFC 9728, RFC 8414) ----
    const prm = (resource) => (req, res, next) => { if (!enabled()) return next(); cors(res).set("Cache-Control", "public, max-age=300").json(resourceMeta(resource)); };
    app.get("/.well-known/oauth-protected-resource", prm(`${baseUrl}/mcp`));
    app.get("/.well-known/oauth-protected-resource/mcp", prm(`${baseUrl}/mcp`));
    app.get(`/.well-known/oauth-protected-resource${AUTH_MCP_PATH}`, prm(`${baseUrl}${AUTH_MCP_PATH}`));
    app.get(`/.well-known/oauth-protected-resource${CLAUDE_DIRECTORY_PATH}`, prm(`${baseUrl}${CLAUDE_DIRECTORY_PATH}`));
    app.get("/.well-known/oauth-authorization-server", (req, res, next) => {
      if (!enabled()) return next();
      cors(res).set("Cache-Control", "public, max-age=300").json({
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/oauth/authorize`,
        token_endpoint: `${baseUrl}/oauth/token`,
        registration_endpoint: `${baseUrl}/oauth/register`,
        revocation_endpoint: `${baseUrl}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        scopes_supported: [SCOPE],
        authorization_response_iss_parameter_supported: true,
        service_documentation: `${baseUrl}/llms.txt`,
      });
    });
    for (const p of ["/oauth/register", "/oauth/token", "/oauth/revoke"]) app.options(p, (req, res, next) => { if (!enabled()) return next(); cors(res).status(204).end(); });

    // ---- dynamic client registration (RFC 7591), public clients only ----
    app.post("/oauth/register", json, async (req, res, next) => {
      if (!enabled()) return next();
      cors(res);
      if (await over("register", netKey(clientIp(req)), cfg.registerPerIp())) return busy(res);
      const b = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : null;
      if (!uris || !uris.length || uris.length > 5 || !uris.every(redirectUriAllowed)) return oauthErr(res, 400, "invalid_redirect_uri", "redirect_uris: one to five https addresses, http on localhost, or a listed app's own return address, with no fragment.");
      if (b.token_endpoint_auth_method != null && b.token_endpoint_auth_method !== "none") return oauthErr(res, 400, "invalid_client_metadata", "Only public clients (token_endpoint_auth_method none) are registered.");
      const gts = b.grant_types == null ? ["authorization_code", "refresh_token"] : b.grant_types;
      if (!Array.isArray(gts) || !gts.every((g) => g === "authorization_code" || g === "refresh_token")) return oauthErr(res, 400, "invalid_client_metadata", "grant_types: authorization_code and refresh_token only.");
      const rts = b.response_types == null ? ["code"] : b.response_types;
      if (!Array.isArray(rts) || !rts.every((r) => r === "code")) return oauthErr(res, 400, "invalid_client_metadata", "response_types: code only.");
      const name = String(typeof b.client_name === "string" ? b.client_name : "An app").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, "").trim().slice(0, 80) || "An app";
      const id = `c_${hex(16)}`;
      const t = now();
      try {
        await clients.change((s) => {
          // Past the count or the size cap, the apps that never signed anyone
          // in give way, oldest first; an app that did is never let go here.
          const rec = { name, redirectUris: [...uris], at: t };
          const max = cfg.documentMaxBytes();
          let size = bytes(s, ["clients"]) + Buffer.byteLength(JSON.stringify(id)) + Buffer.byteLength(JSON.stringify(rec)) + 2;
          let count = Object.keys(s.clients).length + 1;
          if (size > max || count > CLIENTS_MAX) {
            const unused = Object.entries(s.clients).filter(([, c]) => !c.doneAt).sort((x, y) => lastSeen(x[1]) - lastSeen(y[1]));
            for (const [k, c] of unused) {
              if (size <= max && count <= CLIENTS_MAX) break;
              size -= Buffer.byteLength(JSON.stringify(k)) + Buffer.byteLength(JSON.stringify(c)) + 2;
              count--;
              delete s.clients[k];
            }
          }
          s.clients[id] = rec;
          return true;
        }, { grows: true });
      } catch { return oauthErr(res, 503, "temporarily_unavailable"); }
      noStore(res).status(201).json({ client_id: id, client_id_issued_at: Math.floor(t / 1000), client_name: name, redirect_uris: uris, token_endpoint_auth_method: "none", grant_types: gts, response_types: ["code"], scope: SCOPE });
    });

    // ---- authorize ----
    app.get("/oauth/authorize", async (req, res, next) => {
      if (!enabled()) return next();
      if (await over("authorize", netKey(clientIp(req)), cfg.authorizePerIp())) return errPage(res, 429, "Too many requests", "Try again later.");
      const q = req.query || {};
      const clientId = str(q.client_id, 40), redirectUri = str(q.redirect_uri, 500);
      let s;
      try { s = await clients.view(); } catch { return errPage(res, 503, "Sign-in is unavailable", "Try again in a moment."); }
      const client = clientId && CLIENT_RE.test(clientId) && Object.hasOwn(s.clients, clientId) && !clientIdleOut(s.clients[clientId], now()) ? s.clients[clientId] : null;
      if (!client) return errPage(res, 400, "Unknown app", "This app is not registered here. Remove the connector and add it again.");
      if (!redirectUri || !client.redirectUris.includes(redirectUri)) return errPage(res, 400, "Unknown return address", "This app asked to return to an address it did not register, so nothing was sent to it.");
      const state = str(q.state, 500);
      // A request this server will not start is answered here, never by a
      // redirect: any app can register a return address, so an error sent
      // there would make this site a redirector for it.
      const bad = (error, description) => errPage(res, 400, "This sign-in request is not valid", `${description} (${error})`);
      if (q.response_type !== "code") return bad("unsupported_response_type", "response_type must be code.");
      if (!state) return bad("invalid_request", "state is required.");
      if (q.code_challenge_method !== "S256") return bad("invalid_request", "PKCE with code_challenge_method S256 is required.");
      if (!CHALLENGE_RE.test(String(q.code_challenge || ""))) return bad("invalid_request", "code_challenge must be a base64url SHA-256 digest.");
      if (q.scope != null && String(q.scope).split(/\s+/).filter(Boolean).some((x) => x !== SCOPE)) return bad("invalid_scope", `The only scope is ${SCOPE}.`);
      const resource = q.resource == null ? null : canonicalResource(str(q.resource, 500));
      if (q.resource != null && (!resource || !resources.has(resource))) return bad("invalid_target", "resource must name this server's MCP connector.");
      const rid = hex(16);
      const cookie = b64url(randomBytes(32));
      // The sign-in cookie this browser already holds: when it is one of a
      // pending request, the new request has that request's owner, so the
      // caps below let go of this browser's own sign-ins and no one else's.
      const prior = readCookie(req, CONSENT_COOKIE);
      const priorDigest = COOKIE_RE.test(prior) ? digest(prior) : null;
      // The client address and its wider network, keyed so the store never holds either.
      const ip = clientIp(req);
      const net = mac("net", netKey(ip)).slice(0, 22);
      const wide = mac("wide", wideNetKey(ip)).slice(0, 22);
      let refused = false;
      try {
        await requests.change((b) => {
          refused = false;
          const t = now();
          const ownerOf = (r) => r.owner || r.cookie;
          const oldestFirst = (pick) => Object.entries(b.reqs).filter(([, r]) => pick(r)).sort((x, y) => (Number(x[1].at) || 0) - (Number(y[1].at) || 0));
          const held = priorDigest ? Object.values(b.reqs).find((r) => r.cookie === priorDigest) : null;
          const owner = held ? ownerOf(held) : digest(cookie);
          const mineIn = (group) => group.filter(([, r]) => ownerOf(r) === owner);
          // The browser's own cap: its oldest goes.
          const own = oldestFirst((r) => ownerOf(r) === owner);
          while (own.length >= cfg.pendingPerAddress()) delete b.reqs[own.shift()[0]];
          // The shared caps on the requester's own network (the address, its
          // wider network, and the address's share of this app's sign-ins): a
          // requester over one lets go of its own oldest there, or its new
          // request is refused; another requester's is never let go.
          const inApp = (r) => r.clientId === clientId;
          const appShare = Math.max(1, Math.min(cfg.pendingPerAddress(), cfg.pendingPerClient()));
          for (const [pick, cap] of [[(r) => r.net === net, cfg.pendingPerAddress()], [(r) => r.wide === wide, cfg.pendingPerNetwork()], [(r) => inApp(r) && r.net === net, appShare]]) {
            const group = oldestFirst(pick);
            const mine = mineIn(group);
            let n = group.length;
            while (n >= cap && mine.length) { delete b.reqs[mine.shift()[0]]; n--; }
            if (n >= cap) { refused = true; return SKIP_UPDATE; }
          }
          // Making room in a full app or a full map, one order for both: a
          // request that has expired; then this requester's own oldest; then
          // the oldest request nobody has acted on (no code mailed, no one
          // signed in) of the holder with the most such requests. A sign-in
          // someone is in the middle of (a mailed code still good, or a
          // person signed in and choosing) is never let go for another
          // requester.
          const underway = (r) => Boolean(r.email) || r.otp?.exp > t;
          const makeRoom = (pick, holderOf) => {
            const rows = oldestFirst(pick);
            const gone = rows.find(([, r]) => !(r?.exp > t)) || rows.find(([, r]) => ownerOf(r) === owner);
            if (gone) { delete b.reqs[gone[0]]; return true; }
            const byHolder = new Map();
            for (const row of rows) { if (underway(row[1])) continue; const k = String(holderOf(row[1])); if (!byHolder.has(k)) byHolder.set(k, []); byHolder.get(k).push(row); }
            let largest = null;
            for (const list of byHolder.values()) if (!largest || list.length > largest.length || (list.length === largest.length && (Number(list[0][1].at) || 0) < (Number(largest[0][1].at) || 0))) largest = list;
            if (!largest) return false;
            delete b.reqs[largest[0][0]];
            return true;
          };
          // The app: a full app makes room in that order, so a newcomer is
          // not refused because of rows others hold. When every request in it
          // is underway the newcomer is admitted past the app's cap; the
          // map's own cap below still bounds what is stored.
          while (oldestFirst(inApp).length >= cfg.pendingPerClient() && makeRoom(inApp, (r) => r.net));
          // A full map makes room the same way; with only sign-ins that are
          // underway left, the new one is refused.
          while (Object.keys(b.reqs).length >= cfg.pendingMax()) {
            if (!makeRoom(() => true, (r) => r.wide)) { refused = true; return SKIP_UPDATE; }
          }
          b.reqs[rid] = { clientId, clientName: client.name, redirectUri, challenge: q.code_challenge, state, resource, net, wide, owner, cookie: digest(cookie), at: t, exp: t + cfg.requestTtlMs() };
          return true;
        }, { grows: true });
      } catch { return errPage(res, 503, "Sign-in is unavailable", "Try again in a moment."); }
      if (refused) return errPage(res, 429, "Too many requests", "Try again later.");
      touchClient(clientId);
      res.setHeader("Set-Cookie", cookieOut(cookie, Math.floor(cfg.requestTtlMs() / 1000)));
      noStore(res).redirect(303, `${OAUTH_CONSENT_PATH}?rid=${rid}`);
    });

    // The pending request this browser started, or null.
    async function pending(req, rid) {
      if (!ID_RE.test(String(rid || ""))) return null;
      const cookie = readCookie(req, CONSENT_COOKIE);
      if (!COOKIE_RE.test(cookie)) return null;
      const s = await requests.view();
      const r = ownRow(s.reqs, rid);
      if (!r || !(r.exp > now()) || !sameBytes(r.cookie, digest(cookie))) return null;
      return { r, client: { name: r.clientName || "An app" }, cookie, ip: clientIp(req) };
    }
    // A 429 page carries Retry-After: the refusal's own wait, else the window it counts in.
    async function render(res, rid, p, { message = "", error = "", status = 200, lockedOut = null, retryAfter = null } = {}) {
      const { r, client, cookie } = p;
      if (status === 429) res.set("Retry-After", String(retryAfterSecondsOf(retryAfter, cfg.windowMs() / 1000)));
      const step = r.email ? "choose" : r.otp && r.otp.exp > now() ? "code" : "email";
      // A locked address's code form is shown disabled, with a new code offered.
      const isLocked = step === "code" && (lockedOut ?? await locked(p.ip).catch(() => false));
      const balances = r.email ? await credits.balancesForEmail(r.email).catch(() => []) : [];
      const packs = Object.entries(sellablePacks()).map(([id, x]) => ({ id, usd: x.cents / 100 }));
      pageHeaders(res, originOf(r.redirectUri)).status(status).type("html").send(consentPage(baseUrl, {
        step, rid, csrf: csrfOf(rid, cookie), client: { name: client.name, returnHost: hostOf(r.redirectUri) },
        email: r.email || r.otp?.email || r.lastEmail || "", balances, packs, salesOn: creditsSalesEnabled(), cardOnly: resourceGroupOf(r.resource) === "directory", capUsd: cfg.defaultCapUsd(), capMaxUsd: creditsBalanceMaxCents() / 100,
        message: message || (step === "code" && !error && !isLocked ? "A six-digit code is on its way to this email." : ""), error: error || (isLocked ? LOCKED_TEXT : ""), locked: isLocked,
      }));
    }
    const expired = (res) => errPage(res, 400, "This sign-in has expired", "Go back to the app and connect again.");
    // The one answer to every limit (it never says which), with a way on.
    const LOCKED_TEXT = "Too many requests. Wait a while, then send a new code, or use another email.";
    const BUSY_TEXT = "Too many requests. Try again later.";

    app.get(OAUTH_CONSENT_PATH, async (req, res, next) => {
      if (!enabled()) return next();
      let p;
      try { p = await pending(req, req.query.rid); } catch { return errPage(res, 503, "Sign-in is unavailable", "Try again in a moment."); }
      if (!p) return expired(res);
      return render(res, String(req.query.rid), p, req.query.canceled === "1" ? { message: CHECKOUT_CANCELED } : {});
    });

    // Back from a card purchase started here: the key is claimed, and a code
    // goes to the email the purchase was made with.
    app.get(`${OAUTH_CONSENT_PATH}/bought`, async (req, res, next) => {
      if (!enabled()) return next();
      const rid = String(req.query.rid || "");
      let p;
      try { p = await pending(req, rid); } catch { return errPage(res, 503, "Sign-in is unavailable", "Try again in a moment."); }
      if (!p) return expired(res);
      const session = String(req.query.session || "");
      let message = "";
      if (p.r.email && /^cs_[A-Za-z0-9_]{1,200}$/.test(session)) {
        const c = await credits.claim(session).catch(() => ({ status: "error" }));
        const owner = c && (c.status === "minted" || c.status === "claimed") ? await credits.sessionOwner(session).catch(() => null) : null;
        if (owner && normEmail(owner.email) === p.r.email) {
          message = "Your credits are ready. Pick the balance below.";
        } else if (owner) {
          message = "That purchase was made with another email. Sign in with it to use the balance.";
        } else {
          message = c?.status === "unpaid" || c?.status === "error" ? "The purchase is not confirmed yet. Reload this page in a moment." : c?.reason === "personal_us_only" || c?.reason === "personal_region" ? `${c.error}${refusedPaymentSentence(c)}` : "The purchase did not load a balance. Check your email for the receipt or refund.";
        }
      }
      try { p = await pending(req, rid); } catch { return errPage(res, 503, "Sign-in is unavailable", "Try again in a moment."); }
      if (!p) return expired(res);
      return render(res, rid, p, { message });
    });

    app.post(OAUTH_CONSENT_PATH, form, async (req, res, next) => {
      if (!enabled()) return next();
      const rid = String(req.body?.rid || "");
      if (!sameOriginWrite(req, siteOrigin)) return errPage(res, 403, "Open the sign-in again", "Go back to the app and connect again.");
      let p;
      try { p = await pending(req, rid); } catch { return errPage(res, 503, "Sign-in is unavailable", "Try again in a moment."); }
      if (!p) return expired(res);
      const csrf = String(req.body?.csrf || "");
      if (!sameBytes(csrf, csrfOf(rid, p.cookie))) return errPage(res, 403, "Open the sign-in again", "Go back to the app and connect again.");
      const action = String(req.body?.action || "");
      const ip = clientIp(req);
      const { r } = p;

      if (action === "deny") {
        await requests.change((b) => { if (ownRow(b.reqs, rid)) delete b.reqs[rid]; return true; }).catch(() => {});
        res.setHeader("Set-Cookie", cookieOut("", 0));
        return redirectWith(res, r.redirectUri, { error: "access_denied", state: r.state, iss: baseUrl });
      }
      if (action === "restart") {
        await requests.change((b) => { const x = ownRow(b.reqs, rid); if (x) { delete x.otp; delete x.email; delete x.lastEmail; } return true; }).catch(() => {});
        return render(res, rid, await pending(req, rid));
      }
      if (action === "email") {
        const email = normEmail(req.body?.email);
        if (!validEmail(email)) return render(res, rid, p, { error: "Enter the email address that holds your credits.", status: 400 });
        if (!mailOn()) return render(res, rid, p, { error: mailOffText(), status: 503 });
        // A live balance-page session in this browser for the same mailbox.
        const held = account ? await Promise.resolve(account.sessionEmail(readCookie(req, ACCOUNT_COOKIE))).catch(() => null) : null;
        const owner = typeof held === "string" && !!held && mailboxKey(normEmail(held)) === mailboxKey(email);
        const sent = await sendCode(rid, email, ip, p.client.name, { owner }).catch((e) => { log(`[mcp-oauth] code send failed: ${String(e?.message || e).slice(0, 120)}`); return false; });
        note("connector-code", { outcome: sent === "limited" ? "limited" : sent && sent !== "gone" ? "ok" : "fail", ip, subject: `email:${email}` });
        const again = await pending(req, rid);
        if (!again) return expired(res);
        if (sent === "limited" || !again.r.otp) {
          const lockedOut = sent === "limited" && await locked(ip).catch(() => false);
          return render(res, rid, again, { error: lockedOut ? LOCKED_TEXT : BUSY_TEXT, status: 429, lockedOut, retryAfter: (lockedOut ? cfg.lockoutMs() : cfg.windowMs()) / 1000 });
        }
        return render(res, rid, again);
      }
      if (action === "code") {
        const otp = r.otp;
        const code = String(req.body?.code || "").trim();
        if (!otp || !(otp.exp > now())) return render(res, rid, p, { error: "That code has expired. Ask for a new one.", status: 400 });
        // Counted first, compared after: an attempt past either bound is refused uncompared.
        const turn = await takeAttempt(ip, rid, otp.h);
        if (turn === "locked") { note("connector-sign-in", { outcome: "limited", ip, subject: `email:${otp.email}` }); return render(res, rid, p, { error: LOCKED_TEXT, status: 429, lockedOut: true, retryAfter: cfg.lockoutMs() / 1000 }); }
        if (turn === "spent") {
          await requests.change((b) => { const x = ownRow(b.reqs, rid); if (!x?.otp || x.otp.h !== otp.h) return SKIP_UPDATE; x.lastEmail = x.otp.email; delete x.otp; return true; }).catch(() => {});
          const again = await pending(req, rid);
          if (!again) return expired(res);
          return render(res, rid, again, { error: "That code no longer works. Ask for a new one.", status: 400 });
        }
        let verdict = "bad";
        await requests.change((b) => {
          const rr = ownRow(b.reqs, rid);
          if (!rr?.otp || rr.otp.h !== otp.h) { verdict = "bad"; return SKIP_UPDATE; }
          rr.otp.tries = (Number(rr.otp.tries) || 0) + 1;
          const good = Boolean(rr.otp.h) && /^\d{6}$/.test(code) && sameBytes(rr.otp.h, mac("otp", `${rid}|${rr.otp.email}|${code}`));
          if (good) { rr.email = rr.otp.email; rr.signedInAt = now(); delete rr.otp; verdict = "ok"; return true; }
          if (rr.otp.tries >= cfg.emailCodeTries()) { rr.lastEmail = rr.otp.email; delete rr.otp; verdict = "spent"; } else verdict = "bad";
          return true;
        }).catch(() => { verdict = "error"; });
        if (verdict === "ok" || verdict === "error") await giveBack(ip, rid, otp.h);
        if (verdict === "error") return errPage(res, 503, "Sign-in is unavailable", "Try again in a moment.");
        note("connector-sign-in", { outcome: verdict === "ok" ? "ok" : "fail", ip, subject: `email:${otp.email}`, reason: verdict === "ok" ? null : verdict });
        const again = await pending(req, rid);
        if (!again) return expired(res);
        if (verdict === "ok") {
          const given = await offerStarter(otp.email, ip, req, again.r.resource).catch((e) => { log(`[mcp-oauth] starter balance skipped: ${String(e?.message || e).slice(0, 120)}`); return false; });
          return render(res, rid, again, given ? { message: STARTER_READY_TEXT } : {});
        }
        return render(res, rid, again, { error: verdict === "spent" ? "That code no longer works. Ask for a new one." : "That code did not match.", status: 400 });
      }
      if (action === "buy") {
        if (!creditsSalesEnabled()) return render(res, rid, p, { error: "Credits are not on sale right now.", status: 400 });
        // A purchase is made signed in (the emailed code), bound to that email,
        // through the same checkout the balance page starts: the purchase
        // checks, card authentication and limits in credits.createCheckout.
        if (!r.email) return render(res, rid, p, { error: "Sign in with your email first.", status: 400 });
        if (await over("buy", netKey(ip), cfg.sendsPerIp())) return render(res, rid, p, { error: slowDownText(cfg.windowMs() / 1000), status: 429, retryAfter: cfg.windowMs() / 1000 });
        try {
          const co = await credits.createCheckout(String(req.body?.pack || ""), { email: r.email, ip, returnTo: { success: `${baseUrl}${OAUTH_CONSENT_PATH}/bought?rid=${rid}&session={CHECKOUT_SESSION_ID}`, cancel: `${baseUrl}${OAUTH_CONSENT_PATH}?rid=${rid}&canceled=1` }, country: saleLocationOf(req).buyerCountry, door: "connector", noCrypto: resourceGroupOf(r.resource) === "directory" || cryptoWithheldForRequest(req) });
          return noStore(res).redirect(303, co.url);
        } catch (e) {
          if (e?.buyerSafe) return render(res, rid, p, { error: String(e.message).slice(0, 200), status: e.statusCode === 429 ? 429 : 400, retryAfter: e.retryAfter });
          log(`[mcp-oauth] checkout failed: ${String(e?.message || e).slice(0, 120)}`);
          return render(res, rid, p, { error: "Could not start checkout. Try again in a moment.", status: 503 });
        }
      }
      if (action === "approve") {
        if (!r.email) return render(res, rid, p, { status: 400 });
        const keyId = String(req.body?.keyId || "");
        const cap = capOf(req.body?.capUsd);
        if (cap == null) return render(res, rid, p, { error: `Enter a daily cap between $0.01 and $${(creditsBalanceMaxCents() / 100).toFixed(2)}.`, status: 400 });
        const held = await credits.balancesForEmail(r.email).catch(() => []);
        const b0 = held.find((x) => x.keyId === keyId);
        if (!b0 || b0.disabled || b0.refund || b0.frozen) return render(res, rid, p, { error: "Pick an open balance on this email.", status: 400 });
        const code = b64url(randomBytes(32));
        const gid = hex(16);
        const t = now();
        const activeFor = (b) => Object.values(b.grants).filter((g) => grantOwnedBy(g, r.email) && !g.revokedAt).length;
        const fullText = `This email already has ${GRANTS_PER_EMAIL} connected apps. Disconnect one on your balance page first.`;
        let rr = null, ok = false, full = false;
        try {
          if (activeFor(await view()) >= GRANTS_PER_EMAIL) return render(res, rid, p, { error: fullText, status: 400 });
          // The sign-in is spent first (once, under its own document's swap),
          // so two approvals of one sign-in never make two grants.
          rr = await requests.change((b) => {
            const x = ownRow(b.reqs, rid);
            if (!x || x.email !== r.email) return SKIP_UPDATE;
            delete b.reqs[rid];
            return x;
          });
          if (rr) {
            await change((b) => {
              const endedAt = Number(ownRow(b.endedAccounts, emailMacOf(r.email)));
              if (endedAt && !(Number(rr.signedInAt) > endedAt)) return SKIP_UPDATE;
              if (activeFor(b) >= GRANTS_PER_EMAIL) { full = true; return SKIP_UPDATE; }
              b.grants[gid] = { clientId: rr.clientId, clientName: rr.clientName || "An app", emailMac: emailMacOf(r.email), keyId, capUsd: cap, scope: SCOPE, resource: rr.resource, createdAt: new Date(t).toISOString(), lastUsedAt: null, lastNetwork: coarseNetwork(ip) };
              b.codes[digest(code)] = { grantId: gid, clientId: rr.clientId, redirectUri: rr.redirectUri, challenge: rr.challenge, resource: rr.resource, exp: t + cfg.codeTtlMs(), used: false };
              ok = true;
              return true;
            });
          }
        } catch { return errPage(res, 503, "Sign-in is unavailable", "Try again in a moment."); }
        if (full) return errPage(res, 400, "Too many connected apps", fullText);
        if (!ok) return expired(res);
        await touchClient(rr.clientId, { done: true });
        res.setHeader("Set-Cookie", cookieOut("", 0));
        log(`[mcp-oauth] a connector grant was made for key ${keyId}`);
        noteCreditsOps("signInsGranted");
        note("grant-issued", { ip, subject: `key:${keyId}` });
        // A record for the person, sent after the grant is made; a send that
        // fails never holds up or undoes the sign-in.
        try {
          const m = buildConnectedEmail({ appName: headerText(String(rr.clientName || "An app")).slice(0, 80), capUsd: cap, manageUrl: `${baseUrl}${ACCOUNT_PATH}`, starter: b0.starter === true });
          Promise.resolve(sendEmail({ to: r.email, subject: headerText(m.subject), html: m.html, text: m.text })).catch(() => {});
        } catch { /* a notice never breaks a sign-in */ }
        return redirectWith(res, r.redirectUri, { code, state: r.state, iss: baseUrl });
      }
      return render(res, rid, p, { status: 400 });
    });

    // ---- token ----
    app.post("/oauth/token", form, json, async (req, res, next) => {
      if (!enabled()) return next();
      cors(res);
      const b = req.body && typeof req.body === "object" ? req.body : {};
      const clientId = str(b.client_id, 40);
      // Every request counts per network. A failed one also counts against
      // the app it names, per network: the client_id is public, so a
      // stranger's failures never refuse the app's own refresh or code
      // exchange from another network, and guesses from one network stay
      // bounded by both counters.
      const net = netKey(clientIp(req));
      const clientNet = clientId ? `${clientId}|${net}` : null;
      if (await over("token", net, cfg.tokenPerIp()) || (clientNet && await get("token-client", clientNet) >= cfg.tokenPerIp())) return busy(res);
      const oauthErr = async (res, status, error, description) => {
        if (clientNet && status !== 503) await add("token-client", clientNet, 1, cfg.windowMs()).catch(() => {});
        return oauthErrOf(res, status, error, description);
      };
      if (!clientId || !CLIENT_RE.test(clientId)) return oauthErr(res, 401, "invalid_client", "client_id is required.");
      const gt = b.grant_type;
      let out = null;
      try {
        if (gt === "authorization_code") {
          const code = str(b.code, 200), verifier = str(b.code_verifier, 200), redirectUri = str(b.redirect_uri, 500);
          if (!code || !verifier || !VERIFIER_RE.test(verifier)) return oauthErr(res, 400, "invalid_request", "code and a PKCE code_verifier are required.");
          const resource = b.resource == null ? null : canonicalResource(str(b.resource, 500));
          let known = false;
          try { known = Object.hasOwn((await clients.view()).clients, clientId); } catch { return oauthErr(res, 503, "temporarily_unavailable"); }
          if (!known) return oauthErr(res, 401, "invalid_client");
          out = await change((s) => {
            const k = digest(code);
            const c = s.codes[k];
            if (!c) return { err: [400, "invalid_grant"] };
            if (c.used) return { err: [400, "invalid_grant"], revoked: c.grantId, why: "code-reuse", ended: revokeIn(s, c.grantId, "code-reuse") };
            c.used = true;
            if (!(c.exp > now()) || c.clientId !== clientId || c.redirectUri !== redirectUri || !sameBytes(s256(verifier), c.challenge)) return { err: [400, "invalid_grant"], revoked: c.grantId, why: "code-refused", ended: revokeIn(s, c.grantId, "code-refused") };
            if (resource != null && !(resources.has(resource) && (c.resource == null || c.resource === resource))) return { err: [400, "invalid_target"], revoked: c.grantId, why: "code-refused", ended: revokeIn(s, c.grantId, "code-refused") };
            const g = s.grants[c.grantId];
            if (!g || g.revokedAt) return { err: [400, "invalid_grant"] };
            return { ok: issueTokens(s, c.grantId, hex(8)) };
          });
        } else if (gt === "refresh_token") {
          const rt = str(b.refresh_token, 200);
          // A token this server never made is refused before the store is read.
          if (!rt || !rt.startsWith(REFRESH_PREFIX) || !minted(rt)) return oauthErr(res, 400, "invalid_grant");
          out = await change((s) => {
            const k = digest(rt);
            const x = s.tokens[k];
            if (!x || x.k !== "r") {
              // A rotated refresh token presented again: the whole grant ends.
              const spent = Object.entries(s.grants).find(([, g]) => Array.isArray(g.spentRefresh) && g.spentRefresh.includes(k));
              if (spent) return { err: [400, "invalid_grant"], revoked: spent[0], why: "refresh-reuse", ended: revokeIn(s, spent[0], "refresh-reuse") };
              return { err: [400, "invalid_grant"] };
            }
            const g = s.grants[x.g];
            if (!g || g.revokedAt || !(x.exp > now())) return { err: [400, "invalid_grant"] };
            if (g.clientId !== clientId) return { err: [400, "invalid_grant"] };
            delete s.tokens[k];
            g.spentRefresh = [...(Array.isArray(g.spentRefresh) ? g.spentRefresh : []), k].slice(-50);
            return { ok: issueTokens(s, x.g, x.fam) };
          });
        } else {
          return oauthErr(res, 400, "unsupported_grant_type");
        }
      } catch { return oauthErr(res, 503, "temporarily_unavailable"); }
      if (out?.ended === true) noteCreditsOps("signInsRevoked");
      if (out?.revoked) { await endedGrant(out.revoked, out.why || "client", { ended: out.ended === true, ip: clientIp(req) }); log("[mcp-oauth] a connector grant was revoked: a spent code or refresh token was presented again"); }
      if (!out?.ok) return oauthErr(res, out?.err?.[0] || 400, out?.err?.[1] || "invalid_grant");
      touchClient(clientId);
      noStore(res).json(out.ok);
    });

    // ---- revoke (RFC 7009): the whole grant behind the token ends ----
    app.post("/oauth/revoke", form, json, async (req, res, next) => {
      if (!enabled()) return next();
      cors(res);
      if (await over("token", netKey(clientIp(req)), cfg.tokenPerIp())) return busy(res);
      const tok = str(req.body?.token, 200);
      if (tok && minted(tok)) {
        const r = await change((s) => { const x = s.tokens[digest(tok)]; if (!x) return SKIP_UPDATE; return { gid: x.g, keyId: s.grants[x.g]?.keyId || null, ended: revokeIn(s, x.g, "client") }; }).catch(() => null);
        if (r?.gid) await endedGrant(r.gid, "client", { ended: r.ended === true, keyId: r.keyId, ip: clientIp(req) });
        if (r?.ended === true) noteCreditsOps("signInsRevoked");
      }
      noStore(res).status(200).json({});
    });

    // ---- /mcp: a token of ours pays from credits; /mcp/credits asks for one ----
    app.post("/mcp", async (req, res, next) => {
      if (!enabled()) return next();
      const r = await resolveBearer(req, "/mcp");
      if (!r) return next();
      if (r.unavailable) return noStore(res).status(503).json({ jsonrpc: "2.0", error: { code: -32000, message: "Sign-in is unavailable right now; retry shortly. Nothing was charged." }, id: req.body?.id ?? null });
      if (r.invalid) return unauthorized(res, "/mcp", true, Boolean(r.slowed));
      req.mcpCreditsGrant = r.grant;
      next();
    });
    // The directory connector (CLAUDE_DIRECTORY_PATH) asks for a token the
    // same way; its own mount (src/mcp-http.js, profile.directory) answers the
    // signed-in call there, so its request is not rewritten to /mcp.
    for (const [mcpPath, rewrite] of [[AUTH_MCP_PATH, true], [CLAUDE_DIRECTORY_PATH, false]]) app.all(mcpPath, async (req, res, next) => {
      if (!enabled()) return next();
      const rest = req.url.slice(mcpPath.length);
      // A person who opens the connector address in a browser (a GET with an
      // HTML Accept, no token, no MCP session) is sent to the steps that add
      // it, as /mcp sends one to its setup page (the directory connector to its
      // own documentation page); a client keeps the 401.
      if (req.method === "GET" && /^\/?(\?|$)/.test(rest) && /text\/html/i.test(String(req.get("accept") || "")) && !req.get("authorization") && !req.get("mcp-session-id")) {
        return noStore(res).redirect(302, mcpPath === CLAUDE_DIRECTORY_PATH ? CLAUDE_DIRECTORY_DOCS_PATH : START_APPS_PATH);
      }
      if (req.method !== "OPTIONS") {
        const r = await resolveBearer(req, mcpPath);
        if (!r || r.invalid) return unauthorized(res, mcpPath, Boolean(r?.invalid), Boolean(r?.slowed));
        if (r.unavailable) return noStore(res).status(503).json({ jsonrpc: "2.0", error: { code: -32000, message: "Sign-in is unavailable right now; retry shortly. Nothing was charged." }, id: req.body?.id ?? null });
        req.mcpCreditsGrant = r.grant;
      }
      if (rewrite) req.url = `/mcp${rest}`;
      next();
    });

    // ---- the balance page's connected apps (session of /credits/account) ----
    const who = async (req, res) => {
      const email = account ? await account.sessionEmail(readCookie(req, ACCOUNT_COOKIE)).catch(() => null) : null;
      if (!email) { noStore(res).status(401).json({ error: "Sign in to manage your balance.", signIn: ACCOUNT_PATH }); return null; }
      return email;
    };
    const writeOk = (req, res) => {
      if (sameOriginWrite(req, siteOrigin)) return true;
      noStore(res).status(403).json({ error: "This request must come from the balance page." });
      return false;
    };
    app.get(`${ACCOUNT_PATH}/connected.json`, async (req, res, next) => {
      if (!enabled()) return next();
      const email = await who(req, res);
      if (!email) return;
      try { noStore(res).json({ apps: await grantsForEmail(email), capMaxUsd: creditsBalanceMaxCents() / 100, connectorUrl: `${baseUrl}${CREDITS_CONNECTOR_PATH}` }); }
      catch { noStore(res).status(503).json({ error: "Could not read connected apps right now." }); }
    });
    app.post(`${ACCOUNT_PATH}/connected/revoke`, json, async (req, res, next) => {
      if (!enabled()) return next();
      if (!writeOk(req, res)) return;
      const email = await who(req, res);
      if (!email) return;
      try { const ok = await revokeForEmail(email, req.body?.id); noStore(res).status(ok ? 200 : 404).json(ok ? { ok: true } : { error: "No connected app with that id is on this account." }); }
      catch { noStore(res).status(503).json({ error: "Could not disconnect right now; try again." }); }
    });
    app.post(`${ACCOUNT_PATH}/connected/cap`, json, async (req, res, next) => {
      if (!enabled()) return next();
      if (!writeOk(req, res)) return;
      const email = await who(req, res);
      if (!email) return;
      try {
        const r = await setCapForEmail(email, req.body?.id, req.body?.capUsd);
        if (r.ok) return noStore(res).json(r);
        noStore(res).status(r.status).json({ error: r.status === 400 ? `Enter a daily cap between $0.01 and $${(creditsBalanceMaxCents() / 100).toFixed(2)}.` : "No connected app with that id is on this account." });
      } catch { noStore(res).status(503).json({ error: "Could not change the cap right now; try again." }); }
    });
  }

  return { enabled, mount, resolveBearer, grantsForEmail, grantsForKey, revokeForEmail, revokeForKey, endAllForEmail, setCapForEmail, _view: view, _mintAccessForTest: () => mint(ACCESS_PREFIX) };
}
