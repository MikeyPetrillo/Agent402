// Private sign-in for the /__tollbooth dashboard and its stats.
//
// Two ways in, both checked here:
//   1. A header, for scripts:  Authorization: Bearer <token>  (or X-Admin-Token)
//   2. A browser: the page shows a small form, the token is POSTed to
//      /__tollbooth/login, and a session cookie comes back.
//
// The cookie is HttpOnly, SameSite=Strict, limited to /__tollbooth, lasts one
// hour, and is marked Secure when the request came over https. Its value is
// an expiry time and an HMAC over it, keyed from the token: nothing is stored
// on the server, any process or isolate that holds the token can check it,
// and changing the token ends every session. The token is never read from a
// URL (a query string ends up in logs, history and Referer headers) and never
// written to a log. Compares are constant-time. Wrong tokens are counted per
// client address, and in total, and answered 429 past the limit. The total
// holds up wrong tokens only: many addresses guessing cannot lock the owner out.
//
// Web Crypto only (no node:* imports): the Node proxy and the Cloudflare
// Worker share this file.

export const SESSION_COOKIE = "__tollbooth_session";
export const SESSION_TTL_SECONDS = 60 * 60;
export const LOGIN_PATH = "/__tollbooth/login";
export const LOGOUT_PATH = "/__tollbooth/logout";
const LOGIN_BODY_MAX = 4096;
const MAX_FAILS_PER_CLIENT = 5;
const MAX_FAILS_TOTAL = 50;
const FAIL_WINDOW_MS = 60_000;
const MAX_CLIENTS = 5000;

const te = new TextEncoder();
const b64url = (buf) => {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** Constant-time compare of two strings: every character of the longer one
 *  is read whatever the other holds, and the lengths are folded in. */
export function constEq(a, b) {
  a = String(a ?? ""); b = String(b ?? "");
  let r = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) r |= (i < a.length ? a.charCodeAt(i) : 0) ^ (i < b.length ? b.charCodeAt(i) : 0);
  return r === 0;
}

async function sessionKey(token) {
  const digest = await crypto.subtle.digest("SHA-256", te.encode(`agent402-tollbooth session key v1\n${token}`));
  return crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}
async function mac(token, payload) {
  return b64url(await crypto.subtle.sign("HMAC", await sessionKey(token), te.encode(payload)));
}

/** The value of one cookie in a Cookie header, or "". */
export function readCookie(header, name) {
  for (const part of String(header || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return "";
}

const esc = (v) => String(v).replace(/[&<>"'`=\/]/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** The sign-in page. `note` is a short line shown above the form. */
export function loginPageHtml(note = "") {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>agent402-tollbooth: sign in</title>
<style>
  body{background:#0b0e14;color:#e6e9f0;font:16px/1.5 system-ui,-apple-system,sans-serif;margin:0}
  .box{max-width:420px;margin:12vh auto;padding:28px;background:#131826;border:1px solid #1e2638;border-radius:14px}
  h1{font-size:1.2rem;margin:0 0 6px} p{color:#8b93a7;font-size:.9rem;margin:0 0 16px}
  label{display:block;font-size:.85rem;margin-bottom:6px}
  input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #1e2638;background:#000;color:#e6e9f0;font:600 .9rem ui-monospace,Menlo,monospace}
  button{margin-top:14px;padding:10px 16px;border-radius:8px;border:1px solid #1f4a1d;background:#000;color:#4ade80;font-weight:700;cursor:pointer}
  .note{color:#facc15;font-size:.85rem;margin:0 0 12px}
</style></head>
<body><div class="box">
  <h1>agent402-tollbooth</h1>
  <p>This dashboard is private. Enter the admin token (TOLLBOOTH_ADMIN_TOKEN, in the config file that <code>init</code> wrote).</p>
  ${note ? `<div class="note" role="alert">${esc(note)}</div>` : ""}
  <form method="post" action="${LOGIN_PATH}" autocomplete="off">
    <label for="token">Admin token</label>
    <input id="token" name="token" type="password" required autofocus autocomplete="current-password" spellcheck="false">
    <button type="submit">Sign in</button>
  </form>
</div></body></html>`;
}

/**
 * Sign-in for one gate. `tokens` maps a scope to its token: `admin` opens the
 * dashboard and the stats, `stats` the stats only. A scope with no token is
 * left out. With no token at all, `enabled` is false and nothing is private.
 * `onHeldUp(client)` is called when a client has used up its wrong tokens.
 */
export function createAdminAuth({ admin = "", stats = "", now = () => Date.now(), ttlSeconds = SESSION_TTL_SECONDS, onHeldUp = null } = {}) {
  const tokens = [["admin", String(admin || "")], ["stats", String(stats || "")]].filter(([, t]) => t.trim()); // a token of spaces is no token
  const fails = new Map(); // client -> { n, resetAt }
  let total = { n: 0, resetAt: 0 };

  /** The token a request presents in a header, or "". Never from the URL. */
  const presented = (get) => {
    const auth = String(get("authorization") || "");
    if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "");
    return String(get("x-admin-token") || "");
  };
  /** The scope a presented token opens ("admin", "stats") or null. Every
   *  configured token is compared, so the time taken does not say which. */
  const scopeOfToken = (got) => {
    let scope = null;
    for (const [name, token] of tokens) if (constEq(got, token) && !scope) scope = name;
    return got ? scope : null;
  };
  async function scopeOfCookie(cookieHeader) {
    const value = readCookie(cookieHeader, SESSION_COOKIE);
    if (!value || value.length > 200) return null;
    const [version, scope, expText, sig] = value.split(".");
    if (version !== "v1" || !sig || !/^\d{1,16}$/.test(expText || "")) return null;
    const token = tokens.find(([name]) => name === scope)?.[1];
    if (!token) return null;
    const expected = await mac(token, `v1.${scope}.${expText}`);
    if (!constEq(sig, expected)) return null;
    return Number(expText) > now() ? scope : null;
  }
  /** The scope this request holds, by header or by session cookie, or null. */
  async function scopeOf(get) {
    return scopeOfToken(presented(get)) || scopeOfCookie(get("cookie"));
  }
  /**
   * Who a dashboard or stats request is, with wrong tokens in a header
   * counted like wrong tokens in the form. A browser's session is read first,
   * so a signed-in owner is never held up by someone else's guesses.
   * Answers { scope, retryAfter }: retryAfter above 0 means answer 429.
   */
  async function authorize(get, client = "") {
    const session = await scopeOfCookie(get("cookie"));
    const got = presented(get);
    if (!got) return { scope: session, retryAfter: 0 };
    if (session === "admin") return { scope: session, retryAfter: 0 };
    const { mine, all } = tokens.length ? limited(client) : { mine: 0, all: 0 };
    if (mine > 0) return { scope: session, retryAfter: session ? 0 : mine };
    const scope = scopeOfToken(got);
    if (!scope && tokens.length) noteFail(client); // one told to wait counts too
    if (!scope && all > 0) return { scope: session, retryAfter: session ? 0 : all };
    return { scope: scope || session, retryAfter: 0 };
  }
  const allows = (scope, need) => scope === "admin" || (scope === "stats" && need === "stats");

  /** Seconds to wait: `mine` for this client's own wrong tokens, asked before
   *  its token is read; `all` for everyone's, asked of a wrong token only. */
  function limited(client) {
    const t = now();
    if (total.resetAt <= t) total = { n: 0, resetAt: t + FAIL_WINDOW_MS };
    const mine = fails.get(client);
    if (mine && mine.resetAt <= t) fails.delete(client);
    const cur = fails.get(client);
    const left = (c, max) => (c && c.n >= max ? Math.ceil((c.resetAt - t) / 1000) : 0);
    return { mine: left(cur, MAX_FAILS_PER_CLIENT), all: left(total, MAX_FAILS_TOTAL) };
  }
  function noteFail(client) {
    const t = now();
    if (fails.size >= MAX_CLIENTS) fails.clear();
    const cur = fails.get(client) || { n: 0, resetAt: t + FAIL_WINDOW_MS };
    cur.n++;
    fails.set(client, cur);
    total.n++;
    if (cur.n === MAX_FAILS_PER_CLIENT) onHeldUp?.(client);
  }

  function cookieFor(value, { secure, maxAge }) {
    return `${SESSION_COOKIE}=${value}; Path=/__tollbooth; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  }

  /**
   * One sign-in attempt. `body` is the form body as text, `client` the
   * address the attempt came from, `secure` whether the page was reached over
   * https, `origin` and `host` the request's Origin and Host headers.
   * Answers { status, cookie?, retryAfter?, note? }: 303 with a cookie on a
   * match, 401 on a wrong token, 429 past the limit, 400 or 403 on a request
   * a browser form would not send.
   */
  async function login({ body, client = "", secure = false, origin = "", host = "", contentType = "" }) {
    if (!tokens.length) return { status: 404 };
    // A form on another site must not sign a visitor in here.
    if (origin) {
      let originHost = "";
      try { originHost = new URL(origin).host.toLowerCase(); } catch { /* not a URL */ }
      if (!originHost || originHost !== String(host || "").toLowerCase()) return { status: 403, note: "This form was sent from another site." };
    }
    const { mine, all } = limited(client);
    const wait = (seconds) => ({ status: 429, retryAfter: seconds, note: tooMany(seconds) });
    if (mine > 0) return wait(mine);
    const text = String(body ?? "");
    if (text.length > LOGIN_BODY_MAX || !/^application\/x-www-form-urlencoded\b/i.test(String(contentType))) return { status: 400, note: "Send the token with the form on this page." };
    let got = "";
    try { got = new URLSearchParams(text).get("token") || ""; } catch { got = ""; }
    const scope = scopeOfToken(got.trim());
    if (!scope) noteFail(client); // one told to wait counts too
    if (!scope && all > 0) return wait(all);
    if (!scope) return { status: 401, note: "That token did not match." };
    const exp = now() + ttlSeconds * 1000;
    const payload = `v1.${scope}.${exp}`;
    const token = tokens.find(([name]) => name === scope)[1];
    return { status: 303, scope, cookie: cookieFor(`${payload}.${await mac(token, payload)}`, { secure, maxAge: ttlSeconds }) };
  }
  /** The cookie that ends a session. */
  const logoutCookie = ({ secure = false } = {}) => cookieFor("", { secure, maxAge: 0 });

  return {
    enabled: tokens.length > 0,
    adminSet: tokens.some(([name]) => name === "admin"),
    scopeOf, authorize, allows, login, logoutCookie, presented,
    bodyMax: LOGIN_BODY_MAX,
  };
}

/** What a client past the wrong-token limit is told. */
export const tooMany = (seconds) => `Too many wrong tokens. Try again in ${seconds} seconds.`;

const PRIVATE_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "x-content-type-options": "nosniff" };

/**
 * The /__tollbooth routes for a Fetch-API runtime (the Cloudflare Worker).
 * Answers a Response for a path under /__tollbooth, or null for any other.
 *   auth           createAdminAuth(...)
 *   page(opts)     the dashboard's HTML
 *   stats()        the full stats object (a promise is fine)
 *   publicStats(s) the same stats for a page anyone can read
 *   client         the address the request came from
 */
export async function handleAdminRequest(request, { auth, page, stats, publicStats, client = "" }) {
  const u = new URL(request.url);
  const path = u.pathname.replace(/\/$/, "") || "/";
  if (path !== "/__tollbooth" && !path.startsWith("/__tollbooth/")) return null;
  const get = (name) => request.headers.get(name) || "";
  const secure = u.protocol === "https:";
  const html = (body, status = 200, extra = {}) => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", ...PRIVATE_HEADERS, ...extra } });
  const text = (body, status, extra = {}) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", ...PRIVATE_HEADERS, ...extra } });
  const wantsHtml = /text\/html/i.test(get("accept"));
  const method = request.method.toUpperCase();

  if (path === LOGIN_PATH) {
    if (method !== "POST") return text("Method Not Allowed", 405, { allow: "POST" });
    let body = "";
    try { body = (await request.text()).slice(0, auth.bodyMax + 1); } catch { body = ""; }
    const r = await auth.login({ body, client, secure, origin: get("origin"), host: get("host") || u.host, contentType: get("content-type") });
    if (r.status === 303) return new Response(null, { status: 303, headers: { location: "/__tollbooth", "set-cookie": r.cookie, ...PRIVATE_HEADERS } });
    if (r.status === 404) return text("Not Found", 404);
    return html(loginPageHtml(r.note), r.status, r.retryAfter ? { "retry-after": String(r.retryAfter) } : {});
  }
  if (path === LOGOUT_PATH) {
    if (method !== "POST") return text("Method Not Allowed", 405, { allow: "POST" });
    return new Response(null, { status: 303, headers: { location: "/__tollbooth", "set-cookie": auth.logoutCookie({ secure }), ...PRIVATE_HEADERS } });
  }
  if (method !== "GET" && method !== "HEAD") return text("Method Not Allowed", 405, { allow: "GET, HEAD" });
  const { scope, retryAfter } = auth.enabled ? await auth.authorize(get, client) : { scope: null, retryAfter: 0 };
  if (retryAfter > 0) return text(tooMany(retryAfter), 429, { "retry-after": String(retryAfter) });
  const refuse = () => wantsHtml
    ? html(loginPageHtml(u.searchParams.has("token") ? "A token in the address is not read. Enter it here." : ""), 401)
    : text("Unauthorized", 401, { "www-authenticate": 'Bearer realm="tollbooth"' });
  if (path === "/__tollbooth") {
    if (auth.enabled && !auth.allows(scope, auth.adminSet ? "admin" : "stats")) return refuse();
    return html(page({ signedIn: auth.enabled, private: auth.enabled }));
  }
  if (path === "/__tollbooth/stats") {
    if (auth.enabled && !auth.allows(scope, "stats")) return refuse();
    const s = await stats();
    return new Response(JSON.stringify(auth.enabled ? s : publicStats(s)), { headers: { "content-type": "application/json", ...PRIVATE_HEADERS } });
  }
  return text("Not Found", 404);
}
