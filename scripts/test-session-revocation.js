#!/usr/bin/env node
// Ending a credential ends the sessions already open on it, for every
// credential type this server takes from outside. Each check opens the
// session first, proves it works, ends the credential, and then reads the
// same session again; a second credential of the same type, never ended,
// keeps working (the control).
//
// Booted PAID server (scripts/lib/paid-boot.js: Stripe answered by a local
// stub, mail by a local sink, every other egress refused), credits on sale
// and connector sign-in on:
//   1. a credits key revoked by its holder (POST /api/credits/revoke): the
//      key stops paying on the HTTP routes, and every connector grant made
//      from it ends: its access token (a connector session opened before) is
//      answered 401 invalid_token on /mcp/credits and /mcp, and its refresh
//      token mints nothing; the same from the balance page's key revoke;
//   2. a connector grant revoked by its app (POST /oauth/revoke, RFC 7009)
//      with the ACCESS token: the refresh token ends with it; revoked from
//      the balance page: both tokens end;
//   2b. the operator ends one buyer's access (POST
//      /__operator/credits/end-access): every grant on every key of the
//      account and every balance page session, with a record;
//   3. an operator browser session signed out (POST /__operator/logout) ends
//      that session and leaves another one live; a restart with a rotated
//      operator token ends every session opened under the old one, and the
//      old token itself (scripts/test-session-revocation-redis.js proves the
//      same with the sessions kept in a shared store across the restart);
// FREE_MODE boot with wallet sign-in on:
//   4. a wallet session signed out (DELETE /api/wallet-session) is refused
//      on the route it read before; another session of the same wallet still
//      reads.
import "./lib/offline-stores.js";
import "./lib/credits-loose-checks.js"; // wide purchase checks: this suite tests revocation, not them
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { bootPaidServer } from "./lib/paid-boot.js";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DEADLINE = setTimeout(() => { console.error("FAIL - the suite outlived its bound (240 s)"); process.exit(1); }, 240_000);
DEADLINE.unref();

// ---- stubs: Stripe and mail ----------------------------------------------------------------
const sessions = new Map();
const stripeStub = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", () => {
    const send = (code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    const u = new URL(req.url, "http://x");
    let m = /^\/v1\/checkout\/sessions\/(cs_[A-Za-z0-9_]+)$/.exec(u.pathname);
    if (m && sessions.has(m[1])) return send(200, sessions.get(m[1]));
    m = /^\/v1\/payment_intents\/(pi_[A-Za-z0-9_]+)$/.exec(u.pathname);
    if (m) return send(200, { id: m[1], object: "payment_intent", latest_charge: { id: `ch_${m[1]}`, object: "charge", amount: 2000, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${m[1]}` } } } });
    send(404, { error: { type: "invalid_request_error", message: `stub: ${req.method} ${u.pathname}` } });
  });
});
await new Promise((r) => stripeStub.listen(0, "127.0.0.1", r));
const mails = [];
const mailSink = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", () => { try { const j = JSON.parse(body); mails.push({ to: j.to?.[0]?.email_address?.address, subject: j.subject, text: j.textbody }); } catch { /* not ours */ } res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
});
await new Promise((r) => mailSink.listen(0, "127.0.0.1", r));
const closeStubs = () => Promise.all([stripeStub, mailSink].map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r()); })));
const isCode = (m) => /sign-in code/.test(m.subject || "");
const isLink = (m) => /\/credits\/account\/verify\?t=/.test(m.text || "");
const waitMail = async (to, n, which) => { let got = []; return await waitUntil(() => (got = mails.filter((m) => m.to === to && which(m))).length >= n, { stepMs: 50 }) ? got[n - 1] : null; };

const OPERATOR = randomBytes(16).toString("hex");
const SITE = "https://agent402.tools";
const same = { "sec-fetch-site": "same-origin" };
const envFor = (operator) => ({
  OPENAI_API_KEY: "",
  STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_STUB_PORT: String(stripeStub.address().port), STRIPE_WEBHOOK_SECRET: "",
  CREDITS_SALES: "on", MCP_OAUTH: "on", CREDITS_GUARDS_JSON: process.env.CREDITS_GUARDS_JSON, CREDITS_STARTER_BALANCE: "off",
  MCP_OAUTH_ACCESS_TTL_SECONDS: "1800",
  ZEPTOMAIL_URL: `http://127.0.0.1:${mailSink.address().port}/send`, ZEPTOMAIL_TOKEN: "t", RESEND_API_KEY: "", EMAIL_FROM: "credits@agent402.tools", COMPANY_POSTAL_ADDRESS: "PO Box 1, Test Town, NC 00000",
  BASE_URL: SITE, AGENT402_OPERATOR_TOKEN: operator, AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999",
});
const ARGS = ["--import", "./scripts/lib/stripe-stub-preload.js"];

const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
const MCP_H = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" };
async function mcp(base, body, { token = null, path = "/mcp" } = {}) {
  const r = await fetch(base + path, { method: "POST", headers: { ...MCP_H, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, headers: r.headers, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}
const pkce = () => { const v = randomBytes(32).toString("base64url"); return { v, c: createHash("sha256").update(v).digest("base64url") }; };

// ---- the paid boot: credits keys, connector grants, operator sessions -----------------------
let srv = await bootPaidServer({ label: "session-revocation", env: envFor(OPERATOR), args: ARGS });
let B = srv.url;
try {
  // Two balances on two emails, each a key minted by a paid checkout.
  const mint = async (email) => {
    const id = `cs_test_${randomBytes(6).toString("hex")}`;
    sessions.set(id, { id, object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_email: email, customer_details: { email }, metadata: { credits_pack: "credits-5", credits_account: email } });
    const r = await fetch(`${B}/api/credits/claim?session=${id}`);
    return r.json();
  };
  const KA = await mint("alice@example.com");
  const KB = await mint("bob@example.com");
  const KC = await mint("carol@example.com");
  ok(/^a402_/.test(KA.key || "") && /^a402_/.test(KB.key || "") && /^a402_/.test(KC.key || "") && new Set([KA.keyId, KB.keyId, KC.keyId]).size === 3, `setup: three credits keys are minted (${KA.status}, ${KB.status}, ${KC.status})`);
  const direct = (key) => fetch(`${B}/api/sql-guard`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ sql: "SELECT 1" }) });

  // A connector grant from a balance, through the real consent flow.
  const reg = await (await fetch(`${B}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], client_name: "Revocation test" }) })).json();
  const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
  const get = (u, h = {}) => fetch(u, { redirect: "manual", headers: h });
  const csrfIn = (html) => (/name="csrf" value="([^"]+)"/.exec(html) || [])[1];
  const tok = (fields) => fetch(`${B}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: reg.client_id, ...fields }).toString() });
  async function grantFor(email, keyId) {
    const p = pkce();
    const a = await get(`${B}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, state: "s", code_challenge_method: "S256", code_challenge: p.c, resource: `${SITE}/mcp/credits`, scope: "credits:spend" })}`);
    const cookie = (a.headers.get("set-cookie") || "").split(";")[0];
    const rid = new URL(a.headers.get("location") || "", B).searchParams.get("rid");
    const post = (fields) => fetch(`${B}/oauth/consent`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie, ...same }, body: new URLSearchParams({ rid, ...fields }).toString() });
    let h = await (await get(`${B}/oauth/consent?rid=${rid}`, { cookie })).text();
    const before = mails.filter((m) => m.to === email && isCode(m)).length;
    h = await (await post({ action: "email", email, csrf: csrfIn(h) })).text();
    const code = (/\b(\d{6})\b/.exec((await waitMail(email, before + 1, isCode))?.text || "") || [])[1];
    h = await (await post({ action: "code", code, csrf: csrfIn(h) })).text();
    const kid = keyId || (/name="keyId" value="([0-9a-f]{12})"/.exec(h) || [])[1];
    const ap = await post({ action: "approve", keyId: kid, capUsd: "2", csrf: csrfIn(h) });
    const c = new URL(ap.headers.get("location") || "http://x/").searchParams.get("code");
    const t = await tok({ grant_type: "authorization_code", code: c, code_verifier: p.v, redirect_uri: REDIRECT, resource: `${SITE}/mcp/credits` });
    return { ...(await t.json()), keyId: kid };
  }
  const paidCall = (token, path = "/mcp/credits") => mcp(B, rpc(9, "tools/call", { name: "catalog.call", arguments: { slug: "sql-guard", params: { sql: "SELECT 1" } } }), { token, path });
  const pays = (r) => r.status === 200 && r.json?.result && !r.json.result.isError;
  const refused401 = (r) => r.status === 401 && /invalid_token/.test(r.headers.get("www-authenticate") || "");
  const refresh = (rt) => tok({ grant_type: "refresh_token", refresh_token: rt });

  // ---- 1. a credits key revoked by its holder ----
  {
    const GA = await grantFor("alice@example.com", KA.keyId);
    const GB = await grantFor("bob@example.com", KB.keyId);
    ok(/^a402m_/.test(GA.access_token || "") && /^a402r_/.test(GA.refresh_token || "") && /^a402m_/.test(GB.access_token || ""), "setup: a connector grant is made from each balance");
    // The sessions are open and pay, before the revoke.
    ok((await direct(KA.key)).status === 200, "before: the key pays on an HTTP route");
    ok(pays(await paidCall(GA.access_token)), "before: the connector session made from the key pays on /mcp/credits");
    ok(pays(await paidCall(GA.access_token, "/mcp")), "before: and on /mcp");
    const rev = await fetch(`${B}/api/credits/revoke`, { method: "POST", headers: { authorization: `Bearer ${KA.key}` } });
    ok(rev.status === 200, `the holder revokes the key (${rev.status})`);
    const after = await direct(KA.key);
    ok(after.status !== 200 && !/"valid"/.test(await after.text()), `after: the key no longer pays on an HTTP route (${after.status})`);
    const s1 = await paidCall(GA.access_token);
    ok(refused401(s1), `after: the connector session opened before the revoke is answered 401 invalid_token on /mcp/credits (${s1.status} ${s1.text.slice(0, 120)})`);
    const s2 = await paidCall(GA.access_token, "/mcp");
    ok(refused401(s2), `after: and on /mcp (${s2.status})`);
    const r1 = await refresh(GA.refresh_token);
    ok(r1.status === 400 && (await r1.json()).error === "invalid_grant", `after: the grant's refresh token mints nothing (${r1.status})`);
    // Controls: the other balance's key and its grant are untouched.
    ok((await direct(KB.key)).status === 200, "control: another key still pays");
    ok(pays(await paidCall(GB.access_token)), "control: its connector session still pays");
    const rb = await refresh(GB.refresh_token);
    const RB = await rb.json();
    ok(rb.status === 200 && pays(await paidCall(RB.access_token)), "control: and its refresh token still rotates into a paying session");

    // The same from the balance page's key revoke (signed in by an emailed link).
    const GC = await grantFor("carol@example.com", KC.keyId);
    ok(pays(await paidCall(GC.access_token)), "before: a third balance's connector session pays");
    const n0 = mails.filter((m) => m.to === "carol@example.com" && isLink(m)).length;
    await fetch(`${B}/credits/account/sign-in`, { method: "POST", headers: { "content-type": "application/json", ...same }, body: JSON.stringify({ email: "carol@example.com" }) });
    const link = (/(https:\/\/\S+\/credits\/account\/verify\?t=\S+)/.exec((await waitMail("carol@example.com", n0 + 1, isLink))?.text || "") || [])[1];
    const v = await fetch(`${B}/credits/account/verify`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...same }, body: new URLSearchParams({ t: new URL(link).searchParams.get("t") }).toString() });
    const acct = (v.headers.get("set-cookie") || "").split(";")[0];
    const kr = await fetch(`${B}/credits/account/revoke`, { method: "POST", headers: { "content-type": "application/json", cookie: acct, ...same }, body: JSON.stringify({ key: KC.keyId }) });
    ok(kr.status === 200, `the balance page revokes the key (${kr.status})`);
    ok(refused401(await paidCall(GC.access_token)), "after: that key's connector session is answered 401 invalid_token");
    ok((await refresh(GC.refresh_token)).status === 400, "after: and its refresh token mints nothing");
    ok(pays(await paidCall(RB.access_token)), "control: the untouched grant still pays");
  }

  // ---- 2. a connector grant revoked by its app or from the balance page ----
  {
    const KD = await mint("dave@example.com");
    const G1 = await grantFor("dave@example.com", KD.keyId);
    const G2 = await grantFor("dave@example.com", KD.keyId);
    const G3 = await grantFor("dave@example.com", KD.keyId);
    ok(pays(await paidCall(G1.access_token)) && pays(await paidCall(G2.access_token)) && pays(await paidCall(G3.access_token)), "before: three grants on one balance each pay");
    const rv = await fetch(`${B}/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `token=${G1.access_token}` });
    ok(rv.status === 200, "the app revokes its grant with the ACCESS token (RFC 7009)");
    ok(refused401(await paidCall(G1.access_token)), "after: the access token is answered 401 invalid_token");
    const rr = await refresh(G1.refresh_token);
    ok(rr.status === 400 && (await rr.json()).error === "invalid_grant", "after: and the same grant's refresh token mints nothing");
    // From the balance page.
    const n0 = mails.filter((m) => m.to === "dave@example.com" && isLink(m)).length;
    await fetch(`${B}/credits/account/sign-in`, { method: "POST", headers: { "content-type": "application/json", ...same }, body: JSON.stringify({ email: "dave@example.com" }) });
    const link = (/(https:\/\/\S+\/credits\/account\/verify\?t=\S+)/.exec((await waitMail("dave@example.com", n0 + 1, isLink))?.text || "") || [])[1];
    const v = await fetch(`${B}/credits/account/verify`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...same }, body: new URLSearchParams({ t: new URL(link).searchParams.get("t") }).toString() });
    const acct = (v.headers.get("set-cookie") || "").split(";")[0];
    const apps = (await (await fetch(`${B}/credits/account/connected.json`, { headers: { cookie: acct } })).json()).apps || [];
    ok(apps.length === 2, `the balance page lists the two grants still in force (${apps.length})`);
    // Which listed grant is G2: the one that ends when revoked; try the newest first, then confirm by its tokens.
    const target = apps.at(-1);
    const out = await fetch(`${B}/credits/account/connected/revoke`, { method: "POST", headers: { "content-type": "application/json", cookie: acct, ...same }, body: JSON.stringify({ id: target.id }) });
    ok(out.status === 200, "the balance page disconnects one grant");
    const states = [];
    for (const G of [G2, G3]) states.push({ G, access: refused401(await paidCall(G.access_token)), refresh: (await refresh(G.refresh_token)).status });
    const ended = states.filter((s) => s.access);
    const live = states.filter((s) => !s.access);
    ok(ended.length === 1 && ended[0].refresh === 400, `after: exactly that grant's access token is refused and its refresh token mints nothing (${JSON.stringify(states.map((s) => [s.access, s.refresh]))})`);
    ok(live.length === 1 && live[0].refresh === 200, "control: the other grant on the same balance still refreshes");
  }

  // ---- 2b. the operator ends one buyer's access: every grant and session of the account ----
  {
    const K1 = await mint("erin@example.com"), K2 = await mint("erin@example.com");
    const mailLink = async (email) => {
      const n = mails.filter((m) => m.to === email && isLink(m)).length;
      await fetch(`${B}/credits/account/sign-in`, { method: "POST", headers: { "content-type": "application/json", ...same }, body: JSON.stringify({ email }) });
      return new URL((/(https:\/\/\S+\/credits\/account\/verify\?t=\S+)/.exec((await waitMail(email, n + 1, isLink))?.text || "") || [])[1]).searchParams.get("t");
    };
    const open = async (t) => { const v = await fetch(`${B}/credits/account/verify`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...same }, body: new URLSearchParams({ t }).toString() }); return (v.headers.get("set-cookie") || "").split(";")[0]; };
    const seesApps = async (cookie) => (await fetch(`${B}/credits/account/connected.json`, { headers: { cookie } })).status;
    const G1 = await grantFor("erin@example.com", K1.keyId), G2 = await grantFor("erin@example.com", K2.keyId);
    const GB = await grantFor("bob@example.com", KB.keyId);
    const S1 = await open(await mailLink("erin@example.com"));
    const unopened = await mailLink("erin@example.com");
    const SB = await open(await mailLink("bob@example.com"));
    ok(K1.keyId !== K2.keyId && pays(await paidCall(G1.access_token)) && pays(await paidCall(G2.access_token)) && await seesApps(S1) === 200 && await seesApps(SB) === 200, "before: two keys of one account each have a paying grant, and its page session is open");
    const end = (body, headers = { "x-operator-token": OPERATOR }) => fetch(`${B}/__operator/credits/end-access`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    ok((await end({ keyId: K1.keyId }, {})).status === 404 && pays(await paidCall(G1.access_token)), "without the operator credential the route is a 404 and ends nothing");
    ok((await end({})).status === 400 && (await end({ keyId: K1.keyId, email: "erin@example.com" })).status === 400 && (await end({ keyId: "0".repeat(12) })).status === 404, "it takes one of keyId or email, and an unknown key id is a 404");
    const r = await end({ keyId: K1.keyId });
    const rb = await r.json();
    ok(r.status === 200 && rb.ok === true && rb.grantsEnded === 2 && rb.sessionsEnded === 1 && rb.recorded === true && !JSON.stringify(rb).includes("erin"), `one call with one of its keys ends both grants and the session (${JSON.stringify(rb)})`);
    ok(refused401(await paidCall(G1.access_token)) && refused401(await paidCall(G2.access_token, "/mcp")), "after: both connector sessions are answered 401 invalid_token");
    ok((await refresh(G1.refresh_token)).status === 400 && (await refresh(G2.refresh_token)).status === 400, "after: neither refresh token mints anything");
    ok(await seesApps(S1) !== 200, "after: the balance page session is closed");
    ok(!(await open(unopened)).includes("=") || await seesApps(await open(unopened)) !== 200, "after: a sign-in link mailed before opens no session");
    ok((await direct(K1.key)).status === 200 && (await direct(K2.key)).status === 200, "control: the account's keys still pay and its balance is untouched");
    ok(pays(await paidCall(GB.access_token)) && await seesApps(SB) === 200, "control: another account's grant and session are untouched");
    const G4 = await grantFor("erin@example.com", K1.keyId);
    ok(pays(await paidCall(G4.access_token)) && (await (await end({ email: "Erin@Example.com" })).json()).grantsEnded === 1 && refused401(await paidCall(G4.access_token)), "control: the buyer signs in again at once, and the route takes an email too");
    const rec = await (await fetch(`${B}/__operator/sign-in-record.json?kind=account-access-ended`, { headers: { "x-operator-token": OPERATOR } })).json();
    const grants = await (await fetch(`${B}/__operator/sign-in-record.json?kind=grant-revoked`, { headers: { "x-operator-token": OPERATOR } })).json();
    ok(rec.rows?.length === 1 && rec.rows[0].n === 2 && rec.rows[0].reason === "legacy" && !JSON.stringify(rec).includes("erin"), `the record keeps it under a digest, with the operator credential's name (${JSON.stringify(rec.rows)})`);
    ok(grants.rows?.filter((x) => x.reason === "operator").reduce((n, x) => n + x.n, 0) === 3, "and each grant ended has its own row");
  }

  // ---- 3. operator browser sessions: sign-out and token rotation ----
  {
    const login = async (token) => { const r = await fetch(`${B}/__operator/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) }); return { status: r.status, cookie: (r.headers.get("set-cookie") || "").split(";")[0] }; };
    const dash = async (h) => (await fetch(`${B}/__operator`, { headers: h })).status;
    const S1 = await login(OPERATOR), S2 = await login(OPERATOR);
    ok(S1.status === 200 && S2.status === 200 && S1.cookie !== S2.cookie && await dash({ cookie: S1.cookie }) === 200 && await dash({ cookie: S2.cookie }) === 200, "before: two operator browser sessions are open");
    const out = await fetch(`${B}/__operator/logout`, { method: "POST", headers: { cookie: S1.cookie, ...same, origin: SITE }, redirect: "manual" });
    ok(out.status === 303 && await dash({ cookie: S1.cookie }) === 404, "after sign-out: that session is refused (404, the gate's answer)");
    ok(await dash({ cookie: S2.cookie }) === 200, "control: the other session is still open");
    // Rotation: the operator sets a new token and the service restarts with it.
    const S3 = await login(OPERATOR);
    ok(await dash({ cookie: S3.cookie }) === 200, "before rotation: a session opened under the old token is open");
    await srv.stop();
    const NEW = randomBytes(16).toString("hex");
    srv = await bootPaidServer({ label: "session-revocation-rotated", env: envFor(NEW), args: ARGS });
    B = srv.url;
    ok(await dash({ cookie: S2.cookie }) === 404 && await dash({ cookie: S3.cookie }) === 404, "after rotation: every session opened under the old token is refused");
    ok(await dash({ "x-operator-token": OPERATOR }) === 404, "after rotation: the old token is refused in the header");
    ok((await login(OPERATOR)).status === 401, "after rotation: the old token opens no session");
    const S4 = await login(NEW);
    ok(S4.status === 200 && await dash({ cookie: S4.cookie }) === 200 && await dash({ "x-operator-token": NEW }) === 200, "control: the new token opens a session and reads in the header");
  }
} catch (e) {
  fail++;
  console.error(`FAIL - the paid half threw: ${e?.stack || e}\n${srv.log().slice(-3000)}`);
} finally {
  await srv.stop();
  await closeStubs();
}

// ---- 4. wallet sessions (FREE_MODE boot with sign-in on) ------------------------------------
{
  const BASE = "https://agent402.example.test";
  const w = await bootServer({ stores: "session-revocation-wallet", env: { FREE_MODE: "true", BASE_URL: BASE, X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", POSTHOG_API_KEY: "", REDIS_URL: "", SIWE_SESSION_SECRET: randomBytes(32).toString("hex") } });
  try {
    const alice = privateKeyToAccount(generatePrivateKey());
    const signIn = async () => {
      const n = await (await fetch(`${w.url}/api/wallet-session/nonce`)).json();
      const message = createSiweMessage({ domain: n.domain, address: alice.address, statement: n.statement, uri: n.uri, version: "1", chainId: 8453, nonce: n.nonce, issuedAt: new Date() });
      return (await (await fetch(`${w.url}/api/wallet-session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message, signature: await alice.signMessage({ message }) }) })).json()).token;
    };
    const usage = async (token) => (await fetch(`${w.url}/api/my-usage`, { method: "POST", headers: { "content-type": "application/json", "x-wallet-session": token }, body: "{}" })).status;
    const T1 = await signIn(), T2 = await signIn();
    ok(T1 && T2 && T1 !== T2 && await usage(T1) === 200 && await usage(T2) === 200, "before: two wallet sessions of one wallet read its usage");
    const d = await fetch(`${w.url}/api/wallet-session`, { method: "DELETE", headers: { "x-wallet-session": T1 } });
    ok(d.status === 200 && (await d.json()).signedOut === true, "the wallet signs one session out");
    ok(await usage(T1) === 401, "after: that session is refused (401) on the route it read before");
    ok(await usage(T2) === 200, "control: the other session still reads");
  } finally { await w.stop(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
