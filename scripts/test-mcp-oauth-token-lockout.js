#!/usr/bin/env node
// The token endpoint's per-app counter (src/mcp-oauth.js, /oauth/token) can
// not be spent by a stranger. A client_id is public (it rides the authorize
// address), so a counter keyed on it alone let anyone who knew it send junk
// token requests naming it from a few addresses and refuse that app's own
// refresh and code exchange with 429 for the whole window.
//
//   node scripts/test-mcp-oauth-token-lockout.js
//
// Booted (the REAL server in paid mode, TRUST_PROXY_HOPS=1 so X-Forwarded-For
// names the client address, Stripe answered by a local stub, mail captured by
// a local sink):
//   - ATTACK: from two other networks, junk refresh requests naming the
//     victim app's client_id, each network until it is refused; then the
//     victim's real refresh and a fresh sign-in's code exchange from its own
//     network both answer 200;
//   - the brute-force bound holds: failed guesses from one network naming the
//     app are refused 429 within the per-network bound, and a second wave
//     from that network naming the same app is refused at once;
//   - CONTROL: before the attack the victim's refresh answers 200, and
//     another app's junk request from a fresh network is answered 400 (not
//     limited).
// Limits are read from this run's private table (scripts/lib/credits-guards-table.js).
import "./lib/offline-stores.js";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { bootPaidServer } from "./lib/paid-boot.js";
import { guardsTable } from "./lib/credits-guards-table.js";
import "./lib/credits-loose-checks.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- stubs: Stripe and mail ----------------------------------------------------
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

const OL = guardsTable().mcpOAuth;
const env = {
  OPENAI_API_KEY: "", STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_STUB_PORT: String(stripeStub.address().port), STRIPE_WEBHOOK_SECRET: "",
  CREDITS_SALES: "on", MCP_OAUTH: "on", MCP_OAUTH_AUTH_CODE_TTL_SECONDS: "30", MCP_OAUTH_ACCESS_TTL_SECONDS: "1800", CREDITS_GUARDS_JSON: process.env.CREDITS_GUARDS_JSON,
  ZEPTOMAIL_URL: `http://127.0.0.1:${mailSink.address().port}/send`, ZEPTOMAIL_TOKEN: "t", RESEND_API_KEY: "", EMAIL_FROM: "credits@agent402.tools", COMPANY_POSTAL_ADDRESS: "PO Box 1, Test Town, NC 00000",
  BASE_URL: "https://agent402.tools", AGENT402_OPERATOR_TOKEN: randomBytes(16).toString("hex"), AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999",
  CREDITS_STARTER_BALANCE: "off", TRUST_PROXY_HOPS: "1",
};
const srv = await bootPaidServer({ label: "mcp-oauth-token-lockout", env, args: ["--import", "./scripts/lib/stripe-stub-preload.js"] });
const B = srv.url;
const xff = (ip) => ({ "x-forwarded-for": ip });
try {
  const REDIRECT = "https://app.example/cb";
  const V = "198.51.100.7"; // the victim app's own network
  const reg = async (body, ip) => (await fetch(`${B}/oauth/register`, { method: "POST", headers: { "content-type": "application/json", ...xff(ip) }, body: JSON.stringify(body) })).json();
  const A = await reg({ redirect_uris: [REDIRECT], client_name: "Victim app" }, V);
  ok(/^[A-Za-z0-9_-]+$/.test(String(A.client_id || "")), "the victim app is registered");
  const pkce = () => { const v = randomBytes(32).toString("base64url"); return { v, c: createHash("sha256").update(v).digest("base64url") }; };
  const H = (h = {}) => ({ ...xff(V), ...h });
  const authUrl = (c) => `${B}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: A.client_id, redirect_uri: REDIRECT, state: "st", code_challenge_method: "S256", scope: "credits:spend", code_challenge: c })}`;
  async function start(p) { const a = await fetch(authUrl(p.c), { redirect: "manual", headers: H() }); return { rid: new URL(a.headers.get("location") || "/", B).searchParams.get("rid"), cookie: (a.headers.get("set-cookie") || "").split(";")[0] }; }
  const page = async (s) => (await fetch(`${B}/oauth/consent?rid=${s.rid}`, { headers: H({ cookie: s.cookie }) })).text();
  const csrfIn = (h) => (/name="csrf" value="([^"]+)"/.exec(h) || [])[1];
  const post = (s, fields) => fetch(`${B}/oauth/consent`, { method: "POST", redirect: "manual", headers: H({ "content-type": "application/x-www-form-urlencoded", cookie: s.cookie, "sec-fetch-site": "same-origin" }), body: new URLSearchParams({ rid: s.rid, ...fields }).toString() });
  const tok = (fields, ip) => fetch(`${B}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...xff(ip) }, body: new URLSearchParams(fields).toString() });
  const EMAIL = "victim@example.com";
  async function signIn(s) {
    let h = await page(s);
    const before = codeMails(EMAIL).length;
    h = await (await post(s, { action: "email", email: EMAIL, csrf: csrfIn(h) })).text();
    const m = await waitMail(EMAIL, before + 1);
    return (await post(s, { action: "code", code: (/\b(\d{6})\b/.exec(m?.text || "") || [])[1], csrf: csrfIn(h) })).text();
  }
  // One balance, bought once, for the grants below.
  {
    const s = await start(pkce()); const h = await signIn(s);
    await post(s, { action: "buy", pack: (/name="pack"><option value="([^"]+)"/.exec(h) || [])[1], csrf: csrfIn(h) });
    const sess = [...sessions.values()].at(-1);
    await fetch(`${B}/oauth/consent/bought?rid=${s.rid}&session=${sess?.id}`, { redirect: "manual", headers: H({ cookie: s.cookie }) });
  }
  async function grantCode() {
    const p = pkce(); const s = await start(p); const h = await signIn(s);
    const a = await post(s, { action: "approve", keyId: (/name="keyId" value="([0-9a-f]{12})"/.exec(h) || [])[1], capUsd: "1", csrf: csrfIn(h) });
    return { code: new URL(a.headers.get("location") || "/", B).searchParams.get("code"), p };
  }
  const exchange = (g, ip = V) => tok({ grant_type: "authorization_code", code: g.code, code_verifier: g.p.v, redirect_uri: REDIRECT, client_id: A.client_id }, ip);
  const g1 = await grantCode();
  const e1 = await exchange(g1);
  const T1 = await e1.json();
  ok(e1.status === 200 && /^a402r_/.test(String(T1.refresh_token || "")), `CONTROL: the victim's first code exchange answers 200 (${e1.status})`);
  const r1 = await tok({ grant_type: "refresh_token", refresh_token: T1.refresh_token, client_id: A.client_id }, V);
  const T2 = await r1.json();
  ok(r1.status === 200 && T2.refresh_token, `CONTROL: the victim's refresh answers 200 before the attack (${r1.status})`);

  // ATTACK: the stranger knows only the client_id; two networks, junk bodies,
  // each until it is refused.
  const attackers = ["203.0.113.10", "192.0.2.44"];
  const refusedAt = [];
  for (const ip of attackers) {
    let i = 0, st = 0;
    while (i < OL.tokenPerIp + 3) { st = (await tok({ grant_type: "refresh_token", refresh_token: "junk", client_id: A.client_id }, ip)).status; i++; if (st === 429) break; }
    refusedAt.push(st === 429 ? i : null);
  }
  ok(refusedAt.every((n) => n != null && n <= OL.tokenPerIp + 1), `brute force: junk guesses naming the app are refused 429 within the per-network bound on each network (${refusedAt.join(", ")} of bound ${OL.tokenPerIp})`);
  const r2 = await tok({ grant_type: "refresh_token", refresh_token: T2.refresh_token, client_id: A.client_id }, V);
  const r2b = await r2.json();
  ok(r2.status === 200 && r2b.refresh_token, `the victim's own refresh still answers 200 after a stranger spent its client_id from two networks (${r2.status} ${r2b.error || ""})`);
  const e2 = await exchange(await grantCode());
  ok(e2.status === 200, `the victim's fresh sign-in still exchanges its code with 200 (${e2.status})`);

  // The guessing network stays refused, naming the app or not.
  const again = await tok({ grant_type: "refresh_token", refresh_token: "a402r_" + "z".repeat(43), client_id: A.client_id }, attackers[0]);
  ok(again.status === 429, `brute force: the guessing network is still refused naming the app (${again.status})`);
  const C = await reg({ redirect_uris: [REDIRECT], client_name: "Other app" }, "198.51.100.8");
  const ctl = await tok({ grant_type: "refresh_token", refresh_token: "junk", client_id: C.client_id }, "198.51.100.9");
  ok(ctl.status === 400, `CONTROL: another app's request from a fresh network is answered, not limited (${ctl.status})`);
} catch (e) {
  fail++;
  console.error(`FAIL - booted half threw: ${e?.stack || e}\n${srv.log().slice(-3000)}`);
} finally {
  await srv.stop(); stripeStub.close(); mailSink.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
