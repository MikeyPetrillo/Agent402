#!/usr/bin/env node
// Repeated wrong credentials are slowed or refused, for every credential this
// server takes from outside, and a correct caller elsewhere is still served.
//
//   node scripts/test-repeated-signins.js
//
// One REAL server in paid mode (TRUST_PROXY_HOPS=1, so X-Forwarded-For names
// the client; Stripe answered by a local stub, mail by a local sink; no host
// but loopback is reached). Each credential, from one network until it is
// refused, then a correct caller from another:
//   1. the operator token in X-Operator-Token: past the per-address budget
//      of wrong values the right token from that address is not evaluated and
//      reads exactly as an unknown operator path (404, no Retry-After), the
//      right token from another address is served; while the service sees
//      many wrong values at once (the guessing pager's hour count), an
//      address that guessed is held to the tighter budget, and the right token
//      from an address that did not guess is still served (the operator is
//      never locked out by somebody else's guessing), and a correct sign-in
//      clears the address;
//   2. the operator sign-in form: 429 with Retry-After past its budget of
//      wrong tokens, where the right token is not compared either; a correct
//      sign-in never spends it (many in a row all sign in);
//   3. credits keys: 429 with Retry-After past the bad-key bound, a real key
//      from another network served;
//   4. connector sign-in (OAuth): a bad access token is answered with
//      Retry-After past the per-network bound, while a real token from another
//      network is served; the token endpoint's code exchange is refused per
//      network AND per app named (the app id is the identity), and the same
//      app's real exchange from its own network still answers 200; no client
//      secret is issued (public clients with PKCE), so there is none to guess;
//   5. wallet sign-in: each challenge works once, and a caller's requests are
//      refused 429 past the per-address budget, while a correct sign-in from
//      another address is served;
//   6. the seller owner proof: owner-detail reads are refused 429 past the
//      per-address budget; another address is answered.
// Every bound is printed as it is stated in the source or this run's private
// table (scripts/lib/credits-guards-table.js), never typed here.
import "./lib/offline-stores.js";
import "./lib/credits-loose-checks.js";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { bootPaidServer } from "./lib/paid-boot.js";
import { guardsTable } from "./lib/credits-guards-table.js";
import { waitUntil } from "./lib/wait-until.js";
import { serverSource } from "./lib/server-source.js";
import { OPERATOR_ATTEMPT_PER_MIN, OPERATOR_ATTEMPT_ELEVATED_PER_MIN, OPERATOR_ATTEMPT_ELEVATED_PER_HOUR, OPERATOR_ATTEMPT_PER_HOUR } from "../src/operator-attempt-limits.js";

const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
const { createSiweMessage } = await import("viem/siwe");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const cap = (what, value, where) => console.log(`# cap: ${what} = ${value} (${where})`);

// ---- the bounds, as the source states them ----------------------------------
const SRC = serverSource();
const AUTH_SRC = readFileSync(new URL("../src/server/operator-auth.js", import.meta.url), "utf8");
const limiterOf = (text, name) => {
  const m = new RegExp(`createRateLimiter\\("${name}", \\{ perMin: (\\d+), perHour: (\\d+) \\}\\)`).exec(text);
  return m ? { perMin: Number(m[1]), perHour: Number(m[2]) } : null;
};
const LOGIN = limiterOf(AUTH_SRC, "operator-login");
const WALLET = limiterOf(SRC, "wallet-session");
const OWNER = limiterOf(SRC, "reputation-owner");
ok(LOGIN && WALLET && OWNER, "the sign-in form, wallet sign-in and owner-proof budgets are read from the source");
const ALERT = 40; // this run's OPERATOR_AUTH_FAIL_ALERT (the pager's hour count)
const G = guardsTable();
cap("operator token, wrong values per address", `${OPERATOR_ATTEMPT_PER_MIN}/min, ${OPERATOR_ATTEMPT_PER_HOUR}/hour`, "src/operator-attempt-limits.js OPERATOR_ATTEMPT_PER_*");
cap("operator token, wrong values per address while guessing is elevated", `${OPERATOR_ATTEMPT_ELEVATED_PER_MIN}/min, ${OPERATOR_ATTEMPT_ELEVATED_PER_HOUR}/hour`, "OPERATOR_ATTEMPT_ELEVATED_PER_*; elevated = OPERATOR_AUTH_FAIL_ALERT wrong values service-wide in an hour, default 100");
cap("operator sign-in form, attempts per address", `${LOGIN.perMin}/min, ${LOGIN.perHour}/hour`, "operator-login limiter");
cap("credits key, failed lookups per client network", `${G.badKey.failedMax} per ${G.badKey.windowMs / 60_000} min`, "private table badKey (CREDITS_GUARDS_JSON)");
cap("connector access token, failed lookups per network before Retry-After", `${G.mcpOAuth.badTokenMax} per ${G.mcpOAuth.windowMs / 60_000} min`, "private table mcpOAuth.badTokenMax");
cap("connector token endpoint, requests per network and failures per (app, network)", `${G.mcpOAuth.tokenPerIp} per ${G.mcpOAuth.windowMs / 60_000} min`, "private table mcpOAuth.tokenPerIp");
cap("connector email code, tries per code / failures per email before lockout", `${G.mcpOAuth.emailCodeTries} / ${G.mcpOAuth.failsPerEmail}, lockout ${G.mcpOAuth.lockoutMs / 60_000} min`, "private table mcpOAuth (scripts/test-mcp-oauth.js drives these)");
cap("wallet sign-in, requests per address", `${WALLET.perMin}/min, ${WALLET.perHour}/hour; each challenge once`, "wallet-session limiter, src/wallet-sign-in.js");
cap("seller owner proof, reads per address", `${OWNER.perMin}/min, ${OWNER.perHour}/hour; a seller's marker read at most once a minute`, "reputation-owner limiter, src/seller-owner-proof.js");

// ---- stubs: Stripe and mail -------------------------------------------------
const sessions = new Map();
const stripeStub = createServer((req, res) => {
  let body = ""; req.on("data", (d) => { body += d; });
  req.on("end", () => {
    const send = (code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    const u = new URL(req.url, "http://x");
    if (req.method === "POST" && u.pathname === "/v1/checkout/sessions") {
      const f = new URLSearchParams(body);
      const id = `cs_test_${randomBytes(6).toString("hex")}`;
      sessions.set(id, { id, object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_email: f.get("customer_email"), customer_details: { email: f.get("customer_email") }, metadata: { credits_pack: f.get("metadata[credits_pack]"), ...(f.get("metadata[credits_account]") ? { credits_account: f.get("metadata[credits_account]") } : {}) }, success_url: f.get("success_url") });
      return send(200, { id, object: "checkout.session", url: `https://checkout.stripe.com/c/${id}` });
    }
    let m = /^\/v1\/checkout\/sessions\/(cs_[A-Za-z0-9_]+)$/.exec(u.pathname);
    if (m && sessions.has(m[1])) return send(200, sessions.get(m[1]));
    m = /^\/v1\/payment_intents\/(pi_[A-Za-z0-9_]+)$/.exec(u.pathname);
    if (m) return send(200, { id: m[1], object: "payment_intent", latest_charge: { id: `ch_${m[1]}`, object: "charge", amount: 2000, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${m[1]}` } } } });
    send(404, { error: { type: "invalid_request_error", message: "stub" } });
  });
});
await new Promise((r) => stripeStub.listen(0, "127.0.0.1", r));
const mails = [];
const mailSink = createServer((req, res) => {
  let body = ""; req.on("data", (d) => { body += d; });
  req.on("end", () => { try { const j = JSON.parse(body); mails.push({ to: j.to?.[0]?.email_address?.address, subject: j.subject, text: j.textbody }); } catch { /* not ours */ } res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
});
await new Promise((r) => mailSink.listen(0, "127.0.0.1", r));
const codeMails = (to) => mails.filter((m) => m.to === to && /sign-in code/.test(m.subject || ""));
const waitMail = async (to, n) => (await waitUntil(() => codeMails(to).length >= n, { stepMs: 50 }) ? codeMails(to)[n - 1] : null);

const TOKEN = randomBytes(24).toString("hex");
const env = {
  OPENAI_API_KEY: "", STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_STUB_PORT: String(stripeStub.address().port), STRIPE_WEBHOOK_SECRET: "",
  CREDITS_SALES: "on", MCP_OAUTH: "on", MCP_OAUTH_AUTH_CODE_TTL_SECONDS: "30", MCP_OAUTH_ACCESS_TTL_SECONDS: "1800", CREDITS_GUARDS_JSON: process.env.CREDITS_GUARDS_JSON,
  ZEPTOMAIL_URL: `http://127.0.0.1:${mailSink.address().port}/send`, ZEPTOMAIL_TOKEN: "t", RESEND_API_KEY: "", EMAIL_FROM: "credits@agent402.tools", COMPANY_POSTAL_ADDRESS: "PO Box 1, Test Town, NC 00000",
  BASE_URL: "https://agent402.tools", AGENT402_OPERATOR_TOKEN: TOKEN, OPERATOR_AUTH_FAIL_ALERT: String(ALERT),
  AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999",
  CREDITS_STARTER_BALANCE: "off", TRUST_PROXY_HOPS: "1", SIWE_SESSION_SECRET: randomBytes(32).toString("hex"),
};
const srv = await bootPaidServer({ label: "repeated-signins", env, args: ["--import", "./scripts/lib/stripe-stub-preload.js"] });
const B = srv.url;
const xff = (ip) => ({ "x-forwarded-for": ip });
const drain = async (r) => { await r.arrayBuffer().catch(() => {}); return r; };
const retryAfterOf = (r) => Number(r.headers.get("retry-after"));
/** Send `once(i)` until it answers `refused(res)`; returns { n, res } (n: the attempt that was refused) or { n: null }. */
async function untilRefused(once, refused, max) {
  for (let i = 1; i <= max; i++) { const r = await once(i); if (refused(r)) return { n: i, res: r }; await drain(r); }
  return { n: null, res: null };
}

try {
  // ---- 1. the operator token ---------------------------------------------------
  {
    const op = (ip, token) => fetch(`${B}/__operator/access-record.json`, { headers: { ...xff(ip), "x-operator-token": token } });
    const A = "203.0.113.1";
    // A refused or held caller is answered exactly as an unknown operator path
    // is (status, body, no Retry-After), so the answer names no route and no
    // slowdown. The hold shows only in that the right token from the held
    // address is not evaluated: it reads the same 404.
    const shape = async (r) => ({ status: r.status, body: await r.text(), type: r.headers.get("content-type"), cache: r.headers.get("cache-control"), retry: r.headers.get("retry-after") });
    const unknown = await shape(await fetch(`${B}/__operator/no-such-route-${randomBytes(4).toString("hex")}`, { headers: xff("192.0.2.250") }));
    const same = (x) => x.status === unknown.status && x.body === unknown.body && x.type === unknown.type && x.cache === unknown.cache && x.retry === null;
    for (let i = 1; i < OPERATOR_ATTEMPT_PER_MIN; i++) await drain(await op(A, `wrong-${i}`));
    ok((await drain(await op(A, TOKEN))).status === 200, `operator token: after ${OPERATOR_ATTEMPT_PER_MIN - 1} wrong values the right token from that address is still served`);
    const wrongLast = await shape(await op(A, `wrong-${OPERATOR_ATTEMPT_PER_MIN}`));
    const held = await shape(await op(A, TOKEN));
    ok(held.status === 404, `operator token: after ${OPERATOR_ATTEMPT_PER_MIN} wrong values the right token from that address is not evaluated (${held.status})`);
    ok(same(held) && same(wrongLast), `operator token: a held caller and a wrong value read exactly as an unknown operator path (${held.status} ${held.body.slice(0, 40)}, Retry-After ${held.retry})`);
    ok((await drain(await op("198.51.100.1", TOKEN))).status === 200, "operator token: the right token from another address is served");
    ok((await drain(await fetch(`${B}/__operator/access-record.json`, { headers: xff(A) }))).status === 404, "operator token: a request with no credential from the refused address reads 404, as anyone's does");

    // Many addresses guessing at once: the service-wide count reaches the pager's line.
    const X = "203.0.113.2";
    for (let i = 0; i < OPERATOR_ATTEMPT_ELEVATED_PER_HOUR; i++) await drain(await op(X, `x-wrong-${i}`));
    ok((await drain(await op(X, TOKEN))).status === 200, `operator token: before the service-wide line, an address with ${OPERATOR_ATTEMPT_ELEVATED_PER_HOUR} wrong values is still under its own budget`);
    let n = OPERATOR_ATTEMPT_PER_MIN + OPERATOR_ATTEMPT_ELEVATED_PER_HOUR;
    for (let i = 0; n < ALERT; i++, n++) await drain(await op(`192.0.2.${10 + i}`, `spread-${i}`));
    const stat = await (await fetch(`${B}/api/gateway-status`, { headers: { "x-operator-token": TOKEN } })).json();
    ok(stat?.operatorAuth === "elevated" || stat?.words?.operatorAuth === "elevated" || JSON.stringify(stat).includes('"operatorAuth":"elevated"') || JSON.stringify(stat).includes('"operatorAuth":{"status":"elevated"'), `operator token: ${ALERT} wrong values across many addresses read elevated on the status`);
    const tight = await shape(await op(X, TOKEN));
    ok(tight.status === 404 && same(tight), `operator token: while guessing is elevated, an address that guessed ${OPERATOR_ATTEMPT_ELEVATED_PER_HOUR} times is held to the tighter budget (its right token reads ${tight.status}, as an unknown path)`);
    ok((await drain(await op("198.51.100.2", TOKEN))).status === 200, "operator token: and the right token from an address that never guessed is served: nobody else's guessing locks the operator out");
    const Y = "203.0.113.3";
    await drain(await op(Y, "y-wrong-1"));
    ok((await drain(await op(Y, TOKEN))).status === 200, "operator token: one mistyped value during the elevation does not lock that address out");
    const login = await fetch(`${B}/__operator/login`, { method: "POST", headers: { "content-type": "application/json", ...xff(X) }, body: JSON.stringify({ token: TOKEN }) });
    await drain(login);
    ok(login.status === 200 && (await drain(await op(X, TOKEN))).status === 200, "operator token: a correct sign-in from the held address clears it");
  }

  // ---- 2. the operator sign-in form -------------------------------------------
  {
    const L = "203.0.113.20";
    const form = (ip, token) => fetch(`${B}/__operator/login`, { method: "POST", headers: { "content-type": "application/json", ...xff(ip) }, body: JSON.stringify({ token }) });
    const r = await untilRefused((i) => form(L, `bad-${i}`), (x) => x.status === 429, LOGIN.perMin + 3);
    ok(r.n === LOGIN.perMin + 1 && retryAfterOf(r.res) >= 1, `sign-in form: refused 429 with Retry-After after ${LOGIN.perMin} attempts (at ${r.n})`);
    if (r.res) await drain(r.res);
    ok((await drain(await form("198.51.100.20", TOKEN))).status === 200, "sign-in form: the right token from another address signs in");
    const held = await form(L, TOKEN);
    ok(held.status === 429, `sign-in form: past the budget the right token from the refused address is not compared either (${held.status})`);
    await drain(held);
    // Only a wrong token spends the form's budget: a correct sign-in is never
    // counted, so an operator signing in again and again is never refused.
    const C = "203.0.113.21";
    const rights = [];
    for (let i = 0; i < LOGIN.perMin + 2; i++) rights.push((await drain(await form(C, TOKEN))).status);
    ok(rights.every((x) => x === 200), `sign-in form: ${LOGIN.perMin + 2} correct sign-ins in a row from one address all sign in (${rights.join(",")})`);
    const M = "203.0.113.22";
    for (let i = 1; i < LOGIN.perMin; i++) await drain(await form(M, `m-bad-${i}`));
    const after = [];
    for (let i = 0; i < 3; i++) after.push((await drain(await form(M, TOKEN))).status);
    ok(after.every((x) => x === 200), `sign-in form: after ${LOGIN.perMin - 1} wrong tokens the right one signs in, and again (${after.join(",")})`);
    // CONTROL: the correct sign-ins above spent nothing, so the address still
    // has exactly one wrong try left: the next wrong one is answered 401 and
    // the one after it 429.
    const lastWrong = await form(M, "m-bad-last"); await drain(lastWrong);
    const refused = await form(M, "m-bad-over"); await drain(refused);
    ok(lastWrong.status === 401 && refused.status === 429 && retryAfterOf(refused) >= 1, `sign-in form: control: the ${LOGIN.perMin}th wrong token is answered 401 and the next 429 (${lastWrong.status}, ${refused.status})`);
  }

  // ---- 3. credits keys ----------------------------------------------------------
  let KEY = null;
  {
    const id = `cs_test_${randomBytes(6).toString("hex")}`;
    sessions.set(id, { id, object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_email: "holder@example.com", customer_details: { email: "holder@example.com" }, metadata: { credits_pack: "credits-5" } });
    const c = await (await fetch(`${B}/api/credits/claim?session=${id}`, { headers: xff("198.51.100.30") })).json();
    KEY = typeof c.key === "string" ? c.key : null;
    ok(Boolean(KEY), `credits: a real key is minted for the control (${c.status})`);
    const bal = (ip, key) => fetch(`${B}/api/credits/balance`, { headers: { ...xff(ip), authorization: `Bearer ${key}` } });
    const C = "203.0.113.30";
    const r = await untilRefused(() => bal(C, `a402_${randomBytes(24).toString("hex")}`), (x) => x.status === 429, G.badKey.failedMax + 3);
    ok(r.n != null && r.n <= G.badKey.failedMax + 1 && retryAfterOf(r.res) >= 1, `credits: unknown keys from one network are refused 429 with Retry-After within the bound (at ${r.n} of ${G.badKey.failedMax})`);
    if (r.res) await drain(r.res);
    ok((await drain(await bal("198.51.100.31", KEY))).status === 200, "credits: a real key from another network is served");
    ok((await drain(await bal(C, KEY))).status === 200, "credits: and a key that works is always answered, even from the held network (only a failed lookup is slowed)");
  }

  // ---- 4. connector sign-in (OAuth) -------------------------------------------------
  {
    const REDIRECT = "https://app.example/cb";
    const V = "198.51.100.40";
    const reg = async (body, ip) => (await fetch(`${B}/oauth/register`, { method: "POST", headers: { "content-type": "application/json", ...xff(ip) }, body: JSON.stringify(body) })).json();
    const app = await reg({ redirect_uris: [REDIRECT], client_name: "Signins app" }, V);
    ok(/^[A-Za-z0-9_-]+$/.test(String(app.client_id || "")) && app.client_secret === undefined, "connector: an app registers with a client id and no client secret (a public client, PKCE)");
    const meta = await (await fetch(`${B}/.well-known/oauth-authorization-server`)).json();
    ok(Array.isArray(meta.token_endpoint_auth_methods_supported) && meta.token_endpoint_auth_methods_supported.every((m) => m === "none"), `connector: the token endpoint takes no client secret (${JSON.stringify(meta.token_endpoint_auth_methods_supported)})`);
    const pkce = () => { const v = randomBytes(32).toString("base64url"); return { v, c: createHash("sha256").update(v).digest("base64url") }; };
    const H = (h = {}) => ({ ...xff(V), ...h });
    const authUrl = (c) => `${B}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: app.client_id, redirect_uri: REDIRECT, state: "st", code_challenge_method: "S256", scope: "credits:spend", code_challenge: c })}`;
    async function start(p) { const a = await fetch(authUrl(p.c), { redirect: "manual", headers: H() }); return { rid: new URL(a.headers.get("location") || "/", B).searchParams.get("rid"), cookie: (a.headers.get("set-cookie") || "").split(";")[0] }; }
    const page = async (s) => (await fetch(`${B}/oauth/consent?rid=${s.rid}`, { headers: H({ cookie: s.cookie }) })).text();
    const csrfIn = (h) => (/name="csrf" value="([^"]+)"/.exec(h) || [])[1];
    const post = (s, fields) => fetch(`${B}/oauth/consent`, { method: "POST", redirect: "manual", headers: H({ "content-type": "application/x-www-form-urlencoded", cookie: s.cookie, "sec-fetch-site": "same-origin" }), body: new URLSearchParams({ rid: s.rid, ...fields }).toString() });
    const tok = (fields, ip) => fetch(`${B}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...xff(ip) }, body: new URLSearchParams(fields).toString() });
    const EMAIL = "signins@example.com";
    async function signIn(s) {
      let h = await page(s);
      const before = codeMails(EMAIL).length;
      h = await (await post(s, { action: "email", email: EMAIL, csrf: csrfIn(h) })).text();
      const m = await waitMail(EMAIL, before + 1);
      return (await post(s, { action: "code", code: (/\b(\d{6})\b/.exec(m?.text || "") || [])[1], csrf: csrfIn(h) })).text();
    }
    {
      const s = await start(pkce()); const h = await signIn(s);
      await drain(await post(s, { action: "buy", pack: (/name="pack"><option value="([^"]+)"/.exec(h) || [])[1], csrf: csrfIn(h) }));
      const sess = [...sessions.values()].at(-1);
      await drain(await fetch(`${B}/oauth/consent/bought?rid=${s.rid}&session=${sess?.id}`, { redirect: "manual", headers: H({ cookie: s.cookie }) }));
    }
    async function grantCode() {
      const p = pkce(); const s = await start(p); const h = await signIn(s);
      const a = await post(s, { action: "approve", keyId: (/name="keyId" value="([0-9a-f]{12})"/.exec(h) || [])[1], capUsd: "1", csrf: csrfIn(h) });
      await drain(a);
      return { code: new URL(a.headers.get("location") || "/", B).searchParams.get("code"), p };
    }
    const g = await grantCode();
    // Junk code exchanges naming this app from one network: refused per network
    // and per (app, network); the app's own exchange from its network still works.
    const J = "203.0.113.40";
    const r = await untilRefused(() => tok({ grant_type: "authorization_code", code: "junk-" + randomBytes(6).toString("hex"), code_verifier: "v".repeat(43), redirect_uri: REDIRECT, client_id: app.client_id }, J), (x) => x.status === 429, G.mcpOAuth.tokenPerIp + 3);
    ok(r.n != null && r.n <= G.mcpOAuth.tokenPerIp + 1, `connector: junk code exchanges naming the app from one network are refused 429 within the bound (at ${r.n} of ${G.mcpOAuth.tokenPerIp})`);
    if (r.res) await drain(r.res);
    const ex = await tok({ grant_type: "authorization_code", code: g.code, code_verifier: g.p.v, redirect_uri: REDIRECT, client_id: app.client_id }, V);
    const T = await ex.json();
    ok(ex.status === 200 && typeof T.access_token === "string", `connector: the app's real code exchange from its own network answers 200 (${ex.status})`);
    // Bad access tokens on the connector from one network are slowed.
    const MCP_H = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" };
    const mcp = (ip, token) => fetch(`${B}/mcp/credits`, { method: "POST", headers: { ...MCP_H, ...xff(ip), authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    const M = "203.0.113.41";
    const forged = () => (T.access_token ? T.access_token.slice(0, -4) + randomBytes(2).toString("hex") : "a402a_" + randomBytes(32).toString("base64url"));
    const s1 = await untilRefused(() => mcp(M, forged()), (x) => x.status === 401 && retryAfterOf(x) >= 1, G.mcpOAuth.badTokenMax + 3);
    ok(s1.n != null && s1.n <= G.mcpOAuth.badTokenMax + 1, `connector: bad access tokens from one network are answered with Retry-After past the bound (at ${s1.n} of ${G.mcpOAuth.badTokenMax})`);
    if (s1.res) await drain(s1.res);
    const good = await mcp("198.51.100.41", T.access_token);
    ok(good.status === 200, `connector: the real access token from another network is served (${good.status})`);
    await drain(good);
    const goodHeld = await mcp(M, T.access_token);
    ok(goodHeld.status === 200, `connector: and from the held network too: a valid token is never refused by the count (${goodHeld.status})`);
    await drain(goodHeld);
  }

  // ---- 5. wallet sign-in ----------------------------------------------------------
  {
    const W = "203.0.113.50";
    const alice = privateKeyToAccount(generatePrivateKey());
    const mallory = privateKeyToAccount(generatePrivateKey());
    const nonce = async (ip) => fetch(`${B}/api/wallet-session/nonce`, { headers: xff(ip) });
    const verify = (ip, body) => fetch(`${B}/api/wallet-session`, { method: "POST", headers: { "content-type": "application/json", ...xff(ip) }, body: JSON.stringify(body) });
    const msgFor = (n, address) => createSiweMessage({ domain: n.domain, address, statement: n.statement, uri: n.uri, version: "1", chainId: 8453, nonce: n.nonce, issuedAt: new Date() });
    // One challenge, a wrong signature, then the right one on the same challenge: spent.
    const n0 = await (await nonce(W)).json();
    const m0 = msgFor(n0, alice.address);
    const w0 = await verify(W, { message: m0, signature: await mallory.signMessage({ message: m0 }) });
    const w0b = await verify(W, { message: m0, signature: await alice.signMessage({ message: m0 }) });
    ok(w0.status >= 400 && w0b.status >= 400, `wallet sign-in: a challenge answered with a wrong signature is spent; the right one after it is refused too (${w0.status}, ${w0b.status})`);
    await drain(w0); await drain(w0b);
    let refused = null, sent = 3;
    for (let i = 0; i < WALLET.perMin + 2 && !refused; i++) {
      const nr = await nonce(W); sent++;
      if (nr.status === 429) { refused = nr; break; }
      const n = await nr.json();
      const m = msgFor(n, alice.address);
      const vr = await verify(W, { message: m, signature: await mallory.signMessage({ message: m }) }); sent++;
      if (vr.status === 429) refused = vr; else await drain(vr);
    }
    ok(refused && sent <= WALLET.perMin + 1 && retryAfterOf(refused) >= 1, `wallet sign-in: wrong signatures from one address are refused 429 with Retry-After within ${WALLET.perMin} requests (at ${sent})`);
    if (refused) await drain(refused);
    const n1 = await (await nonce("198.51.100.50")).json();
    const m1 = msgFor(n1, alice.address);
    const okR = await verify("198.51.100.50", { message: m1, signature: await alice.signMessage({ message: m1 }) });
    const okJ = await okR.json().catch(() => ({}));
    ok(okR.status === 200 && typeof okJ.token === "string", `wallet sign-in: a correct sign-in from another address is served (${okR.status})`);
  }

  // ---- 6. the seller owner proof ------------------------------------------------
  {
    const O = "203.0.113.60";
    const own = (ip) => fetch(`${B}/api/reputation/owner?seller=seller.example`, { headers: { ...xff(ip), "x-agent402-owner-proof": "w".repeat(40) } });
    const r = await untilRefused(() => own(O), (x) => x.status === 429, OWNER.perMin + 3);
    ok(r.n === OWNER.perMin + 1 && retryAfterOf(r.res) >= 1, `owner proof: reads from one address are refused 429 with Retry-After after ${OWNER.perMin} (at ${r.n})`);
    if (r.res) await drain(r.res);
    const other = await own("198.51.100.60");
    ok(other.status !== 429, `owner proof: another address is answered (${other.status})`);
    await drain(other);
  }
} catch (e) {
  ok(false, `the run threw: ${e?.stack || e}`);
} finally {
  await srv.stop();
  stripeStub.closeAllConnections?.(); mailSink.closeAllConnections?.();
  await new Promise((r) => stripeStub.close(() => r()));
  await new Promise((r) => mailSink.close(() => r()));
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
