#!/usr/bin/env node
// Connector sign-in (src/mcp-oauth.js): an app connected to the hosted MCP
// connector signs a person in with an emailed code, binds one credits key and
// a daily cap, and its paid calls are paid from that key by the credits gate.
//
//   node scripts/test-mcp-oauth.js
//
// Offline half (src/credits.js, file backend): a grant's hold counts against
// its daily cap under the key's own lock, a settle moves the hold into the
// day's spend, a release gives it back, a new UTC day starts from zero, a
// key frozen by a fraud warning or a dispute (src/credits.js FROZEN: disabled
// with that reason) refuses a grant's call with reason frozen and is not
// offered on the consent page, and a key's own Bearer calls never meet a
// grant's cap.
// Booted half (the REAL server in paid mode, Stripe answered by a local stub,
// mail captured by a local sink, every other egress refused):
//   - switch off: every sign-in route is 404 and unauthenticated /mcp answers
//     byte for byte what the switch-on boot answers, but for a paid tool's
//     next-step sentence, which names the credits connector only with it on
//   - metadata (RFC 9728, RFC 8414), dynamic registration and its refusals
//   - authorize: PKCE S256 only, exact redirect_uri, state required, an
//     unknown app or return address never redirected to
//   - the consent page: never framed, CSRF and same-origin on every form,
//     email code to any address (single use, tries, lockout), buy credits by
//     card only once signed in, through the balance page's checkout (bound
//     to the email, card authentication, purchase checks), pick a balance
//     and a cap, approve
//   - token: codes single-use and short-lived (a reused or refused code ends
//     the grant), refresh rotation with reuse detection (ends the grant)
//   - /mcp with the token: a paid tool is held and debited from credits, the
//     cap answers a clear tool error, identity-bound and third-party routes
//     are refused, nothing charged on a refusal; /mcp/credits asks for sign-in
//   - the balance page's connected apps: list, change the cap, revoke
//   - token endpoint and code sends limited (thresholds from the environment)
import "./lib/offline-stores.js";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootPaidServer } from "./lib/paid-boot.js";
import { guardsTable, useGuardsTable } from "./lib/credits-guards-table.js";
import "./lib/credits-loose-checks.js"; // wide purchase checks: this suite tests the sign-in, not them
import { waitUntil } from "./lib/wait-until.js";
import { pageText } from "./lib/html-text.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const TMP = mkdtempSync(join(tmpdir(), "mcp-oauth-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));

// ---- offline: the grant's cap on the key's record ---------------------------------
{
  process.env.CREDITS_DIR = join(TMP, "offline");
  const { createCredits, CREDIT_PACKS } = await import("../src/credits.js");
  let clock = Date.parse("2026-11-22T10:00:00Z");
  const pack = Object.keys(CREDIT_PACKS)[0];
  const stripe = {
    checkout: { sessions: { retrieve: async (id) => ({ id, mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_details: { email: "cap@x.com" }, metadata: { credits_pack: pack } }) } },
    paymentIntents: { retrieve: async (pi) => ({ id: pi, latest_charge: { amount: CREDIT_PACKS[pack].cents, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } }) },
  };
  const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: join(TMP, "offline"), log: () => {}, now: () => clock });
  const K = await cr.claim("cs_capone");
  ok(K.status === "minted", "a key is minted for the offline half");
  const g = { id: "g1", capUsd: 0.01 };
  const a1 = await cr.authorizeGrant(K.keyId, 0.004, g);
  const a2 = await cr.authorizeGrant(K.keyId, 0.004, g);
  const a3 = await cr.authorizeGrant(K.keyId, 0.004, g);
  ok(a1.ok && a2.ok && a1.holdId && a2.holdId, "two holds fit under a $0.01 cap");
  ok(!a3.ok && a3.reason === "daily_cap" && a3.capUsd === 0.01, "a third hold that would pass the cap is refused with reason daily_cap");
  cr.release(a2.hash, a2.heldMicro, a2.holdId);
  const a4 = await cr.authorizeGrant(K.keyId, 0.004, g);
  ok(a4.ok, "a released hold gives its room back");
  cr.settle(a1.hash, a1.heldMicro, "sql-guard", null, a1.holdId);
  cr.settle(a4.hash, a4.heldMicro, "sql-guard", 0.001, a4.holdId);
  ok(await cr.grantSpentToday(K.keyId, "g1") === 0.005, `the day's spend is what the debits took ($${await cr.grantSpentToday(K.keyId, "g1")})`);
  const a5 = await cr.authorizeGrant(K.keyId, 0.006, g);
  const a6 = await cr.authorizeGrant(K.keyId, 0.004, g);
  ok(!a5.ok && a5.reason === "daily_cap" && a6.ok, "the cap counts spend plus holds: $0.006 more refused, $0.004 more taken");
  cr.release(a6.hash, a6.heldMicro, a6.holdId);
  ok((await cr.authorizeGrant(K.keyId, 0.004, { id: "g2", capUsd: 0.01 })).ok, "another grant on the same key has a cap of its own");
  const keyHold = cr.authorize(K.key, 0.05);
  ok(keyHold.ok, "the key's own Bearer call never meets a grant's cap");
  cr.release(keyHold.hash, keyHold.heldMicro);
  clock += 86_400_000;
  ok(await cr.grantSpentToday(K.keyId, "g1") === 0, "a new UTC day starts from zero");
  ok((await cr.authorizeGrant(K.keyId, 0.009, g)).ok, "and takes a full cap again");
  // A grant hold and a key's own hold of the same size in flight on the file
  // backend: the key's unnamed settle takes its own hold, never the grant's.
  {
    const gh = await cr.authorizeGrant(K.keyId, 0.002, { id: "g-same", capUsd: 1 });
    const kh = cr.authorize(K.key, 0.002);
    const before = cr.balance(K.key);
    cr.settle(kh.hash, kh.heldMicro, "x", null, kh.holdId ?? null);
    const c = cr.settle(gh.hash, gh.heldMicro, "x", null, gh.holdId);
    const after = cr.balance(K.key);
    ok(c.chargedUsd === 0.002 && Math.abs(before.heldUsd - after.heldUsd - 0.004) < 1e-9 && Math.abs(before.balanceUsd - after.balanceUsd) < 1e-9 && await cr.grantSpentToday(K.keyId, "g-same") === 0.002, `a key's unnamed settle never takes a grant's hold of the same size (grant charged ${c.chargedUsd}, held after ${after.heldUsd})`);
  }
  // A key frozen while a payment that loaded it is reviewed spends nothing:
  // frozen the way the payment webhooks freeze it (fraudWarning, a dispute).
  const fw = await cr.fraudWarning("pi_cs_capone");
  ok(fw && fw.status !== "unknown", "an early fraud warning on the payment that loaded the key freezes it");
  const fz = await cr.authorizeGrant(K.keyId, 0.001, g);
  ok(!fz.ok && fz.reason === "frozen", "a key frozen by a fraud warning refuses a grant's call (reason frozen)");
  ok(!cr.authorize(K.key, 0.001).ok, "and refuses the key's own Bearer call");
  const held = await cr.balancesForEmail("cap@x.com");
  const { consentPage } = await import("../src/mcp-oauth-page.js");
  const consent = consentPage("https://agent402.tools", { step: "choose", rid: "r", csrf: "c", client: { name: "App", returnHost: "claude.ai" }, email: "cap@x.com", balances: held, packs: [], salesOn: false });
  ok(held.length === 1 && held[0].disabled === true && !consent.includes(`value="${K.keyId}"`) && /No open balance/.test(consent), "the consent page does not offer the frozen balance for a grant");
  const K2 = await cr.claim("cs_captwo");
  await cr.disableByPaymentIntent("pi_cs_captwo", "disputed");
  const dz = await cr.authorizeGrant(K2.keyId, 0.001, g);
  ok(!dz.ok && dz.reason === "frozen", "a key frozen by a dispute refuses a grant's call (reason frozen)");
  ok((await cr.authorizeGrant("000000000000", 0.001, g)).reason === "unknown", "a grant naming no key is refused");
  // A grant's refusal never tells the app the balance, and says nothing about a key.
  {
    const K3 = await cr.claim("cs_capthree");
    const { default: express } = await import("express");
    const app = express();
    app.use(cr.gate(() => ({ priceUsd: 100000, slug: "pricey" }), { grantOf: (req) => (req.headers["x-test-grant"] ? { id: "g-low", keyId: K3.keyId, capUsd: 1_000_000 } : null) }));
    app.use((req, res) => res.json({ served: true }));
    const server = await new Promise((r) => { const x = app.listen(0, "127.0.0.1", () => r(x)); });
    const U = `http://127.0.0.1:${server.address().port}`;
    try {
      const gr = await fetch(`${U}/api/pricey`, { method: "POST", headers: { "x-test-grant": "1" } });
      const gj = await gr.json();
      ok(gr.status === 402 && gj.reason === "insufficient" && !("balanceUsd" in gj) && !/\bkey\b/i.test(gj.error) && /too low/.test(gj.error) && !String(gj.error).includes(String(cr.balance(K3.key).balanceUsd)), `a grant's refusal for a low balance names no balance and no key (${gj.error})`);
      const kr = await fetch(`${U}/api/pricey`, { method: "POST", headers: { authorization: `Bearer ${K3.key}` } });
      const kj = await kr.json();
      ok(kr.status === 402 && kj.reason === "insufficient" && typeof kj.balanceUsd === "number", "the key's own refusal still carries its balance");
    } finally { server.close(); }
  }
  delete process.env.CREDITS_DIR;
}

// ---- offline: a grant handle is read only beside the genuine marker ---------------------
{
  const { openGrantHandle, loopbackGrantOf, mcpLoopbackHeaders, MCP_GRANT_HEADER } = await import("../src/mcp-loopback.js");
  const lower = (h) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
  const req = (headers, addr = "127.0.0.1") => ({ headers: lower(headers), socket: { remoteAddress: addr } });
  const grant = { id: "g-handle", keyId: "0123456789ab", capUsd: 1 };
  const h = openGrantHandle(grant);
  ok(loopbackGrantOf(req({ [MCP_GRANT_HEADER]: h })) === null, "a grant handle without the marker names no grant");
  ok(loopbackGrantOf(req({ ...mcpLoopbackHeaders({ grantHandle: h }), "x-agent402-via": "mcp;k=" + "0".repeat(48) })) === null, "a grant handle beside a wrong marker names no grant");
  ok(loopbackGrantOf(req(mcpLoopbackHeaders({ grantHandle: h }), "203.0.113.9")) === null, "a grant handle beside the marker from another host names no grant");
  const genuine = loopbackGrantOf(req(mcpLoopbackHeaders({ grantHandle: h })));
  ok(genuine?.id === grant.id, "a handle the forged requests carried is still whole for the genuine replay (they could not spend it)");
  ok(loopbackGrantOf(req(mcpLoopbackHeaders({ grantHandle: h }))) === null, "and it pays for one replay only");
}

// ---- offline: connector tokens are credentials in logs and URLs ---------------------------
{
  const { redactSecrets } = await import("../src/tools/redact.js");
  const { urlCarriesCreditsKey } = await import("../src/credits-key-url.js");
  const at = "a402m_" + randomBytes(32).toString("base64url"), rt = "a402r_" + randomBytes(32).toString("base64url");
  const red = redactSecrets(`Bearer ${at} refresh=${rt}`);
  ok(!red.includes(at.slice(6)) && !red.includes(rt.slice(6)) && red.includes("a402m_[redacted]") && red.includes("a402r_[redacted]"), "log redaction removes a connector access or refresh token");
  for (const u of [`/mcp?token=${at}`, `/oauth/token?refresh_token=${rt}`, `/x?t=${encodeURIComponent(at).replace(/_/g, "%5F")}`]) ok(urlCarriesCreditsKey(u), `a URL carrying a connector token is caught (${u.slice(0, 22)}...)`);
}

// ---- offline: the sign-in's own limits, each on a harness of its own --------------------------
// A harness: the module mounted on a bare app with its own limits, a clock,
// stores that count their reads (and may answer slowly, as a database does),
// and a mail sink that keeps every code it sends.
process.env.CREDITS_SALES = "on"; process.env.MCP_OAUTH = "on";
const BASE_TABLE = guardsTable();
const { createMcpOAuth } = await import("../src/mcp-oauth.js");
const { connectorNextStep } = await import("../src/next-step-copy.js");
const { PERSON_PROMPTS } = await import("../src/mcp-http.js");
const { SKIP_UPDATE } = await import("../src/json-document.js");
const { createMemoryLimits } = await import("../src/shared-limits.js");
const { default: express } = await import("express");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function memStore({ latencyMs = 0 } = {}) {
  const s = { body: {}, reads: 0, writes: 0 };
  s.read = async () => { s.reads++; if (latencyMs) await sleep(latencyMs); return { ok: true, body: structuredClone(s.body) }; };
  // A compare-and-swap like the state database's: a writer that read an older body runs again.
  s.update = async (fn) => {
    for (;;) {
      s.reads++;
      const seen = s.body;
      if (latencyMs) await sleep(latencyMs);
      const r = fn(structuredClone(seen));
      if (r === SKIP_UPDATE) return { ok: true };
      if (s.body !== seen) continue;
      s.body = r; s.writes++;
      return { ok: true };
    }
  };
  return s;
}
async function harness({ table = {}, latencyMs = 0, balances = [], account = null, mailOn = undefined } = {}) {
  useGuardsTable({ ...BASE_TABLE, mcpOAuth: { ...BASE_TABLE.mcpOAuth, ...table } });
  const stores = { grants: memStore({ latencyMs }), clients: memStore({ latencyMs }), reqs: memStore({ latencyMs }) };
  const clock = { t: Date.now() };
  const sent = [];
  const credits = { balancesForEmail: async () => balances, grantSpentToday: async () => 0 };
  const oa = createMcpOAuth({ credits, store: stores.grants, clientStore: stores.clients, requestStore: stores.reqs, ...(account ? { account } : {}), ...(mailOn ? { mailOn } : {}), secret: "s".repeat(32), baseUrl: "https://agent402.tools", limits: createMemoryLimits(), now: () => clock.t, sendEmail: async (m) => { sent.push({ to: m.to, code: (/\b(\d{6})\b/.exec(m.text) || [])[1] }); return true; }, log: () => {} });
  const app = express();
  oa.mount(app, { express, clientIp: (r) => String(r.headers["x-test-ip"] || "127.0.0.1") });
  app.use((req, res) => res.status(404).json({ fellThrough: true }));
  const server = await new Promise((r) => { const x = app.listen(0, "127.0.0.1", () => r(x)); });
  const U = `http://127.0.0.1:${server.address().port}`;
  const h = { oa, stores, clock, sent, U, close: () => server.close() };
  h.register = (ip, uris = ["https://claude.ai/cb"]) => fetch(`${U}/oauth/register`, { method: "POST", headers: { "content-type": "application/json", "x-test-ip": ip }, body: JSON.stringify({ redirect_uris: uris }) });
  h.client = async (ip) => (await (await h.register(ip)).json()).client_id;
  // `cookie`: the sign-in cookie the browser already holds (a browser's earlier sign-in), if any.
  h.authorize = (ip, client, cookie = null) => fetch(`${U}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: client, redirect_uri: "https://claude.ai/cb", state: "s", code_challenge_method: "S256", code_challenge: "A".repeat(43) })}`, { redirect: "manual", headers: { "x-test-ip": ip, ...(cookie ? { cookie } : {}) } });
  // A started sign-in from `ip`: its rid, cookie and CSRF token (null when refused).
  h.start = async (ip, client, jar = null) => {
    const a = await h.authorize(ip, client, jar);
    if (a.status !== 303) return { status: a.status };
    const rid = new URL(a.headers.get("location"), U).searchParams.get("rid");
    const cookie = (a.headers.get("set-cookie") || "").split(";")[0];
    const pg = await fetch(`${U}/oauth/consent?rid=${rid}`, { headers: { cookie, "x-test-ip": ip } });
    const html = await pg.text();
    return { status: a.status, rid, cookie, ip, pageStatus: pg.status, csrf: (/name="csrf" value="([^"]+)"/.exec(html) || [])[1] };
  };
  h.post = (s, fields) => fetch(`${U}/oauth/consent`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie: s.cookie, "x-test-ip": s.ip, "sec-fetch-site": "same-origin" }, body: new URLSearchParams({ rid: s.rid, csrf: s.csrf, ...fields }).toString() });
  h.page = (s) => fetch(`${U}/oauth/consent?rid=${s.rid}`, { headers: { cookie: s.cookie, "x-test-ip": s.ip } });
  return h;
}
const signedIn = (html) => /name="keyId"|No open balance/.test(html);

// Per-address limits fold IPv6 by /64.
{
  const h = await harness();
  try {
    const n = BASE_TABLE.mcpOAuth.registerPerIp;
    const codes = [];
    for (let i = 0; i <= n; i++) codes.push((await h.register(`2001:db8:5:6:${(i + 1).toString(16)}::${i + 1}`)).status);
    ok(codes.slice(0, n).every((c) => c === 201) && codes[n] === 429, `addresses in one IPv6 /64 share one registration count (${codes.join(",")})`);
    ok((await h.register("2001:db8:5:7::1")).status === 201, "another /64 has its own count");
  } finally { h.close(); }
}

// With no mail provider the sign-in says so, and asks for no code.
{
  const h = await harness({ mailOn: () => false });
  try {
    const s = await h.start("198.51.100.8", await h.client("198.51.100.8"));
    const r = await h.post(s, { action: "email", email: "nobody@example.com" }), html = await r.text();
    ok(r.status === 503 && /cannot send email, so no sign-in code was sent/.test(html) && !/name="code"/.test(html) && h.sent.length === 0, `a sign-in on a server that cannot send mail says no code was sent (${r.status})`);
  } finally { h.close(); }
}

// The operator ends an account's access while an approval is between its two
// writes (the sign-in spent, the grant not yet made): no grant comes of it.
{
  const keyId = "0123456789ab";
  const h = await harness({ balances: [{ keyId, balanceUsd: 5 }] });
  try {
    const who = "caught@example.com";
    const client = await h.client("198.51.100.9");
    const signIn = async (ip) => {
      const s = await h.start(ip, client), n = h.sent.length;
      await h.post(s, { action: "email", email: who });
      await waitUntil(() => h.sent.length > n, { stepMs: 5 });
      await h.post(s, { action: "code", code: h.sent.at(-1)?.code });
      return { ...s, csrf: (/name="csrf" value="([^"]+)"/.exec(await (await h.page(s)).text()) || [])[1] };
    };
    const s1 = await signIn("198.51.100.9");
    const update = h.stores.reqs.update;
    let endedDuring = null;
    h.stores.reqs.update = async (fn) => { const r = await update(fn); if (endedDuring === null) { endedDuring = -1; endedDuring = await h.oa.endAllForEmail(who); } return r; };
    const ap = await h.post(s1, { action: "approve", keyId, capUsd: "1" });
    h.stores.reqs.update = update;
    const live = () => Object.values(h.stores.grants.body.grants || {}).filter((g) => !g.revokedAt).length;
    ok(endedDuring === 0 && live() === 0 && !/[?&]code=/.test(ap.headers.get("location") || ""), `an approval in flight when the operator ends the account makes no grant (${live()} live, HTTP ${ap.status})`);
    h.clock.t += 1_000;
    const s2 = await signIn("198.51.100.10");
    const again = await h.post(s2, { action: "approve", keyId, capUsd: "1" });
    ok(live() === 1 && /[?&]code=/.test(again.headers.get("location") || ""), "control: a sign-in made after it is granted as before");
    ok(!JSON.stringify(h.stores.grants.body).includes(who), "the mark holds no email");
  } finally { h.close(); }
}

// G1: wrong codes are counted before any is compared, across parallel requests:
// per requester address over every sign-in it holds, and per emailed code.
const wrongCode = (s, i) => String((Number(s.code) + 1 + i) % 1_000_000).padStart(6, "0");
async function inParallel(jobs, pool = 48) { await Promise.all(Array.from({ length: Math.min(pool, jobs.length) }, async () => { while (jobs.length) await jobs.shift()(); })); }
{
  const L = BASE_TABLE.mcpOAuth;
  // One code's tries outnumber the address bound, so the address bound is the one met.
  const h = await harness({ latencyMs: 8, table: { emailCodeTries: L.failsPerEmail + 2 } });
  try {
    const client = await h.client("198.18.0.1");
    const email = "victim@example.com";
    const ip = "198.18.1.1";
    const open = [];
    // Two sign-ins on one address (two browsers), each with its own code.
    for (let i = 0; i < 2; i++) open.push(await h.start(ip, client));
    for (const s of open) { await (await h.post(s, { action: "email", email })).text(); s.code = h.sent.at(-1)?.code; }
    ok(open.every((s) => s.code && s.csrf) && h.sent.length === open.length, `setup: ${open.length} sign-ins on one address, each with its own code`);
    let compared = 0, refused = 0, other = 0;
    const jobs = open.flatMap((s) => Array.from({ length: L.failsPerEmail + 2 }, (_, i) => async () => {
      const r = await h.post(s, { action: "code", code: wrongCode(s, i) });
      const t = await r.text();
      if (r.status === 429) refused++; else if (/did not match|no longer works/.test(t)) compared++; else other++;
    }));
    await inParallel(jobs);
    ok(compared <= L.failsPerEmail && refused > 0, `parallel wrong codes from one address: at most the bound are compared (${compared} compared, ${refused} refused, ${other} other; the bound is the table's)`);
    const s2 = await h.start(ip, client, open[0].cookie);
    const sent = h.sent.length;
    const again = await h.post(s2, { action: "email", email: "other@example.com" });
    ok(again.status === 429 && /Too many requests/.test(await again.text()) && h.sent.length === sent, `the locked address is sent no new code, and is told so (${again.status})`);
    // The owner, from an address of its own, signs in with its own fresh code.
    const own = await h.start("198.18.1.200", client);
    await h.post(own, { action: "email", email });
    const html = await (await h.post(own, { action: "code", code: h.sent.at(-1).code })).text();
    ok(signedIn(html), "the email's owner, on another address, still signs in with its own code");
  } finally { h.close(); }
}
// G1 per code: parallel wrong guesses at one emailed code spend its tries together.
{
  const L = BASE_TABLE.mcpOAuth;
  const h = await harness({ latencyMs: 8, table: { failsPerEmail: L.emailCodeTries * 4 + 10 } });
  try {
    const client = await h.client("198.18.4.1");
    const s = await h.start("198.18.4.2", client);
    await h.post(s, { action: "email", email: "one-code@example.com" });
    s.code = h.sent.at(-1).code;
    const jobs = Array.from({ length: L.emailCodeTries * 3 }, (_, i) => async () => { await (await h.post(s, { action: "code", code: wrongCode(s, i) })).text(); });
    await inParallel(jobs);
    const right = await h.post(s, { action: "code", code: s.code });
    ok(!signedIn(await right.text()), `after parallel wrong guesses past its tries, the code itself no longer signs in (${right.status})`);
  } finally { h.close(); }
}
// A stranger's wrong codes for someone else's email never lock its owner out.
{
  const L = BASE_TABLE.mcpOAuth;
  const h = await harness();
  try {
    const client = await h.client("198.18.5.1");
    const email = "owner@example.com";
    // Strangers, each on its own address, start sign-ins with the owner's email and guess.
    let refusedStarts = 0;
    // Each with an app of its own, so the per-app pending cap (tested apart)
    // never decides whether a stranger's sign-in, or the owner's, starts.
    for (let i = 0; i < L.failsPerEmail + 2; i++) {
      const s = await h.start(`198.18.6.${i + 1}`, await h.client(`198.18.6.${i + 1}`));
      if (s.status !== 303) refusedStarts++;
      await h.post(s, { action: "email", email });
      for (let k = 0; k < L.emailCodeTries; k++) await (await h.post(s, { action: "code", code: "000000" === h.sent.at(-1).code ? "000001" : "000000" })).text();
    }
    ok(refusedStarts === 0, `every stranger's sign-in started (${refusedStarts} refused)`);
    const own = await h.start("198.18.7.1", client);
    await h.post(own, { action: "email", email });
    const r = await h.post(own, { action: "code", code: h.sent.at(-1).code });
    ok(r.status === 200 && signedIn(await r.text()), `strangers' wrong codes for an email do not lock its owner out (${r.status})`);
  } finally { h.close(); }
}

// G1 also bounds a correct sign-in's own count: right codes never lock an email out.
{
  const L = BASE_TABLE.mcpOAuth;
  const h = await harness();
  try {
    const client = await h.client("198.18.2.1");
    let ins = 0, jar = null;
    // One browser on one address, so the address bound is the one that would bind.
    for (let i = 0; i < L.failsPerEmail + 2; i++) {
      const s = await h.start("198.18.3.1", client, jar);
      jar = s.cookie;
      await h.post(s, { action: "email", email: "often@example.com" });
      if (signedIn(await (await h.post(s, { action: "code", code: h.sent.at(-1).code })).text())) ins++;
    }
    ok(ins === L.failsPerEmail + 2, `right codes signed in ${ins} times in a row, past the wrong-code bound`);
  } finally { h.close(); }
}

// G2: pending sign-ins are capped per browser, per address and per app; a
// requester over a cap lets go of its own oldest, or its new one is refused,
// never another requester's.
{
  const L = BASE_TABLE.mcpOAuth;
  const A = 3;
  const h = await harness({ table: { pendingMax: A * L.pendingPerAddress + 1 } });
  try {
    const firsts = [], lasts = [];
    for (let a = 0; a < A; a++) {
      const ip = `198.18.10.${a + 1}`;
      const client = await h.client(ip);
      const mine = [];
      let jar = null;
      for (let i = 0; i < L.pendingPerAddress + 2; i++) { const s = await h.start(ip, client, jar); jar = s.cookie || jar; mine.push(s); }
      ok(mine.every((s) => s.status === 303), `address ${a + 1}: every sign-in one browser starts is answered (its own oldest gives way)`);
      firsts.push(mine[0]); lasts.push(mine.at(-1));
    }
    ok((await h.page(firsts[0])).status === 400 && (await h.page(lasts[0])).status === 200, "a browser past its cap loses its own oldest pending sign-in, never its newest");
    const fresh = await h.start("198.18.11.1", await h.client("198.18.11.1"));
    ok(fresh.status === 303 && fresh.pageStatus === 200, `${A} addresses cannot fill the pending cap for anyone else (${fresh.status})`);
    // Room for every request this phase holds, so the per-app cap is what is
    // read here (a full map lets the heaviest app's oldest go, tested below).
    useGuardsTable({ ...guardsTable(), mcpOAuth: { ...guardsTable().mcpOAuth, pendingMax: Math.max(BASE_TABLE.mcpOAuth.pendingMax, A * L.pendingPerAddress + 2 * L.pendingPerClient + 10) } });
    const shared = await h.client("198.18.12.1");
    const early = await h.start("198.18.13.1", shared);
    for (let i = 1; i < L.pendingPerClient + 2; i++) await h.start(`198.18.13.${i + 1}`, shared);
    const held = Object.values(h.stores.reqs.body.reqs || {}).filter((r) => r.clientId === shared).length;
    const newest = await h.start("198.18.13.250", shared);
    const heldAfter = Object.values(h.stores.reqs.body.reqs || {}).filter((r) => r.clientId === shared).length;
    ok(held === L.pendingPerClient && heldAfter === L.pendingPerClient && newest.status === 303 && newest.pageStatus === 200 && (await h.page(early)).status === 400, `one app's pending sign-ins stay at its cap: a newcomer is admitted and the oldest of the largest holders gives way (${held}, ${heldAfter})`);
  } finally { h.close(); }
}
// A stranger on the same address cannot expire another person's pending sign-in.
{
  const L = BASE_TABLE.mcpOAuth;
  const h = await harness();
  try {
    const ip = "203.0.113.9";
    const victim = await h.start(ip, await h.client("198.18.14.1"));
    await h.post(victim, { action: "email", email: "nat-user@example.com" });
    const code = h.sent.at(-1).code;
    const other = await h.client("198.18.14.2");
    const codes = [];
    for (let i = 0; i < L.pendingPerAddress + 3; i++) codes.push((await h.authorize(ip, other)).status);
    ok(codes.every((c) => c === 303 || c === 429), `a stranger's sign-ins past the address cap are answered, or refused (${[...new Set(codes)].join(",")})`);
    ok((await h.page(victim)).status === 200, "a stranger on the same address does not expire another person's pending sign-in");
    ok(signedIn(await (await h.post(victim, { action: "code", code })).text()), "and that person signs in with the code they were sent");
    const retry = await h.start(ip, await h.client("198.18.14.3"), victim.cookie);
    ok(retry.status === 303 && retry.pageStatus === 200, `a browser holding a sign-in on a full address starts a new one in place of its own (${retry.status})`);
  } finally { h.close(); }
}
// A caller spread over many /64s and apps cannot make a fresh, unrelated sign-in fail.
{
  const L = BASE_TABLE.mcpOAuth;
  const P = 3 * L.pendingPerAddress + 4;
  const h = await harness({ table: { pendingMax: P, authorizePerIp: 1000, registerPerIp: 1000 } });
  try {
    const early = await h.start("2001:db8:99:1::1", await h.client("2001:db8:99:1::1"));
    ok(early.status === 303 && early.pageStatus === 200, "setup: an unrelated sign-in is pending before the flood");
    const codes = [];
    let client = null;
    for (let i = 0; i < P * 4; i++) {
      const ip = `2001:db8:${(i % 3) + 1}:${i + 1}::1`;
      if (i % 4 === 0) client = await h.client(ip);
      codes.push((await h.authorize(ip, client)).status);
    }
    ok(codes.every((c) => c === 303 || c === 429), `the flood is answered or refused, never 503 (${[...new Set(codes)].join(",")})`);
    ok(Object.keys(h.stores.reqs.body.reqs || {}).length <= P, "and the pending map stays inside its cap");
    const fresh = await h.authorize("2001:db8:77:1::1", await h.client("2001:db8:77:1::1"));
    ok(fresh.status === 303 || fresh.status === 429, `a fresh sign-in after the flood is started or refused, never 503 (${fresh.status})`);
    ok((await h.page(early)).status === 200, "and the unrelated sign-in started before the flood is kept: no one else's live sign-in is let go");
  } finally { h.close(); }
}
// A full map never lets go of a sign-in someone is in the middle of (a code
// mailed and still good): a newcomer with nothing else to make room from is
// refused (429, never 503); a browser holding a sign-in of its own starts a
// new one in its place.
{
  const h = await harness({ table: { pendingMax: 1 } });
  try {
    const c1 = await h.client("198.18.20.1"), c2 = await h.client("198.18.20.2");
    const first = await h.start("198.18.20.1", c1);
    await h.post(first, { action: "email", email: "midway@example.com" });
    const code = h.sent.at(-1)?.code;
    const a2 = await h.authorize("198.18.20.2", c2);
    ok(first.status === 303 && a2.status === 429 && (await h.page(first)).status === 200, `past the global pending cap a newcomer is refused and the sign-in with a mailed code is kept (${first.status}, ${a2.status})`);
    const again = await h.start("198.18.20.1", c1, first.cookie);
    ok(again.status === 303 && again.pageStatus === 200, `a browser holding a pending sign-in starts a new one in its own one's place (${again.status})`);
    ok(/^\d{6}$/.test(code || ""), "setup: the code was mailed");
  } finally { h.close(); }
}
// A map filled with sign-ins nobody has acted on does not close sign-in to a
// newcomer: the oldest of the holder with the most gives way. A sign-in with
// a mailed code is kept through it, and its code still signs the person in.
{
  const L = BASE_TABLE.mcpOAuth;
  const P = 6;
  const h = await harness({ table: { pendingMax: P, authorizePerIp: 1000, registerPerIp: 1000, pendingPerClient: Math.max(L.pendingPerClient, P + 4) } });
  try {
    const victim = await h.start("198.18.21.1", await h.client("198.18.21.1"));
    await h.post(victim, { action: "email", email: "kept@example.com" });
    const code = h.sent.at(-1)?.code;
    // Idle rows from addresses of their own, one each, until the map is full.
    for (let i = 0; i < P - 1; i++) await h.authorize(`198.18.22.${i + 1}`, await h.client(`198.18.22.${i + 1}`));
    ok(Object.keys(h.stores.reqs.body.reqs || {}).length === P, "setup: the pending map is full of other requesters' sign-ins");
    const fresh = await h.start("198.18.23.1", await h.client("198.18.23.1"));
    ok(fresh.status === 303 && fresh.pageStatus === 200, `a newcomer starts a sign-in on a full map whose rows nobody acted on (${fresh.status})`);
    ok(Object.keys(h.stores.reqs.body.reqs || {}).length <= P, "and the map stays inside its cap");
    for (let i = 0; i < P * 2; i++) await h.authorize(`198.18.24.${i + 1}`, await h.client(`198.18.24.${i + 1}`));
    ok((await h.page(victim)).status === 200, "a sign-in with a mailed code is kept while newcomers take the map's room");
    ok(signedIn(await (await h.post(victim, { action: "code", code })).text()), "and its code still signs the person in");
  } finally { h.close(); }
}
// A full app does not let go of a sign-in with a mailed code: newcomers to
// the app are admitted and the person mid sign-in still signs in.
{
  const L = BASE_TABLE.mcpOAuth;
  const h = await harness({ table: { authorizePerIp: 1000, pendingMax: Math.max(L.pendingMax, 3 * L.pendingPerClient + 10) } });
  try {
    const shared = await h.client("198.18.25.1");
    const victim = await h.start("198.18.26.1", shared);
    await h.post(victim, { action: "email", email: "app-user@example.com" });
    const code = h.sent.at(-1)?.code;
    const codes = [];
    for (let i = 0; i < L.pendingPerClient + 3; i++) codes.push((await h.authorize(`198.18.27.${i + 1}`, shared)).status);
    ok(codes.every((c) => c === 303), `newcomers to a full app are admitted (${[...new Set(codes)].join(",")})`);
    ok((await h.page(victim)).status === 200, "a full app keeps the sign-in whose code was mailed");
    ok(signedIn(await (await h.post(victim, { action: "code", code })).text()), "and that person signs in with the code they were sent");
    ok(Object.values(h.stores.reqs.body.reqs || {}).filter((r) => r.clientId === shared).length <= L.pendingPerClient, "and the app's pending sign-ins stay at its cap");
  } finally { h.close(); }
}
// One address, one app, an app share below the address cap: a stranger's
// sign-ins in the app never let go of another person's on that address.
{
  const L = BASE_TABLE.mcpOAuth;
  const share = Math.max(1, L.pendingPerAddress - 1);
  const h = await harness({ table: { pendingPerClient: share, authorizePerIp: 1000 } });
  try {
    const ip = "203.0.113.77";
    const app1 = await h.client("198.18.28.1");
    const victim = await h.start(ip, app1);
    const codes = [];
    for (let i = 0; i < L.pendingPerAddress + 3; i++) codes.push((await h.authorize(ip, app1)).status);
    ok(codes.every((c) => c === 303 || c === 429), `a stranger's sign-ins in the same app on the same address are answered or refused (${[...new Set(codes)].join(",")})`);
    ok((await h.page(victim)).status === 200, "a stranger on the same address and the same app does not let go of another person's pending sign-in");
  } finally { h.close(); }
}

// G3: registrations from many addresses cannot close sign-in to a new user.
{
  const h = await harness();
  try {
    const one = await h.client("198.18.30.1");
    const per = Buffer.byteLength(JSON.stringify(h.stores.clients.body));
    useGuardsTable({ ...guardsTable(), mcpOAuth: { ...guardsTable().mcpOAuth, documentMaxBytes: per * 8 } });
    const codes = [];
    for (let i = 0; i < 40; i++) codes.push((await h.register(`198.18.31.${i + 1}`)).status);
    ok(codes.every((c) => c === 201), `registrations past the store's size give way to one another (${[...new Set(codes)].join(",")})`);
    ok(Buffer.byteLength(JSON.stringify(h.stores.clients.body)) <= per * 8, "and the registrations' store stays inside its size");
    const s = await h.start("198.18.32.1", await h.client("198.18.32.1"));
    ok(s.status === 303 && s.pageStatus === 200, `a new user registers and starts a sign-in after the flood (${s.status})`);
    ok((await h.authorize("198.18.30.1", one)).status === 400, "the oldest app that never signed anyone in was the one let go");
    useGuardsTable({ ...guardsTable(), mcpOAuth: { ...guardsTable().mcpOAuth, documentMaxBytes: 10 } });
    ok((await h.register("198.18.33.1")).status === 503, "a registration that cannot fit at all answers 503");
  } finally { h.close(); }
}
// G3: an app that never completed a sign-in is let go after a short idle; one that did stays.
{
  const L = BASE_TABLE.mcpOAuth;
  const h = await harness({ balances: [{ keyId: "abcdef123456", balanceUsd: 5, disabled: false }] });
  try {
    const idle = await h.client("198.18.40.1");
    const used = await h.client("198.18.40.2");
    const s = await h.start("198.18.40.2", used);
    await h.post(s, { action: "email", email: "user@example.com" });
    const html = await (await h.post(s, { action: "code", code: h.sent.at(-1).code })).text();
    const a = await h.post({ ...s, csrf: (/name="csrf" value="([^"]+)"/.exec(html) || [])[1] }, { action: "approve", keyId: "abcdef123456", capUsd: "1" });
    ok(a.status === 303 && new URL(a.headers.get("location")).searchParams.get("code"), "setup: one app completes a sign-in");
    // The grant names its owner by a keyed digest, never the address (/privacy).
    const stored = Object.values(h.stores.grants.body.grants || {});
    ok(stored.length === 1 && typeof stored[0].emailMac === "string" && stored[0].emailMac.length >= 40 && !("email" in stored[0]) && !JSON.stringify(h.stores.grants.body).includes("user@example.com"), "a new grant keeps a keyed digest of its owner's email, never the email");
    ok((await h.oa.grantsForEmail("user@example.com")).length === 1 && (await h.oa.grantsForEmail("other@example.com")).length === 0, "and the balance page finds it for that email alone");
    h.clock.t += Math.max(L.unusedClientIdleMs, 3_600_000) + 60_000;
    await h.register("198.18.40.3");
    ok((await h.authorize("198.18.40.1", idle)).status === 400, "an app that never signed anyone in is gone after the idle period");
    ok((await h.authorize("198.18.40.2", used)).status === 303, "an app that signed someone in is kept");
  } finally { h.close(); }
}

// G3: a token that fails the cheap check never reads the store, and a token found bad is not read twice.
{
  const L = BASE_TABLE.mcpOAuth;
  const h = await harness();
  try {
    const mcpPost = (token) => fetch(`${h.U}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-test-ip": "198.18.50.1" }, body: "{}" });
    const before = h.stores.grants.reads;
    let last;
    for (let i = 0; i < L.badTokenMax + 5; i++) last = await mcpPost("a402m_" + randomBytes(32).toString("base64url"));
    ok(h.stores.grants.reads === before, `${L.badTokenMax + 5} made-up tokens read the store ${h.stores.grants.reads - before} times`);
    ok(last.status === 401 && /error="invalid_token"/.test(last.headers.get("www-authenticate") || "") && last.headers.get("retry-after") === "60", `and past the bound they are still answered 401 invalid_token, slowed with Retry-After (${last.status}, ${last.headers.get("retry-after")})`);
    const minted = h.oa._mintAccessForTest();
    const r0 = h.stores.grants.reads;
    const m1 = await fetch(`${h.U}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${minted}`, "x-test-ip": "198.18.50.2" }, body: "{}" });
    await mcpPost(minted);
    ok(m1.status === 401 && h.stores.grants.reads - r0 === 1, `a well-formed token that is not on file is read once, then held as bad for a while (${h.stores.grants.reads - r0} reads)`);
  } finally { h.close(); }
}

// G3b: a revoked or unknown token is answered 401 invalid_token whatever the
// bad-token count reads: at the table's minimum (every value 1, and a bound of
// one with a long window), and at this run's random table. The count only adds
// Retry-After past its bound; it never replaces the reason.
{
  const tables = [
    ["the minimum table", Object.fromEntries(Object.keys(BASE_TABLE.mcpOAuth).map((k) => [k, 1]))],
    ["a bound of one", { badTokenMax: 1, windowMs: 3_600_000 }],
    ["this run's random table", {}],
  ];
  for (const [label, table] of tables) {
    const h = await harness({ table });
    try {
      const L = { ...BASE_TABLE.mcpOAuth, ...table };
      const mcpPost = (token) => fetch(`${h.U}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: "{}" });
      const invalid = (r) => r.status === 401 && /error="invalid_token"/.test(r.headers.get("www-authenticate") || "");
      // A live grant with one access token, seeded as the token endpoint writes them.
      const gid = randomBytes(16).toString("hex"), email = "owner@example.com";
      const live = h.oa._mintAccessForTest();
      const t0 = h.clock.t;
      h.stores.grants.body = {
        codes: {},
        grants: { [gid]: { email, keyId: "abcdef123456", capUsd: 1, clientId: "c_" + "2".repeat(32), scope: "credits:spend", createdAt: new Date(t0).toISOString(), lastUsedAt: new Date(t0).toISOString() } },
        tokens: { [createHash("sha256").update(live).digest("hex")]: { g: gid, k: "a", exp: t0 + 3_600_000 } },
      };
      const served = await mcpPost(live);
      ok(served.status === 404 && (await served.json()).fellThrough === true, `${label}: setup, the live token passes the sign-in check (${served.status})`);
      // Past the bound with tokens that are not ours.
      const n = Math.min(L.badTokenMax + 3, 200);
      const made = [];
      for (let i = 0; i < n; i++) made.push(await mcpPost("a402m_" + randomBytes(32).toString("base64url")));
      ok(made.every(invalid), `${label}: ${n} made-up tokens are each answered 401 invalid_token (${[...new Set(made.map((r) => r.status))].join(",")})`);
      if (L.windowMs >= 60_000) ok(made.at(-1).headers.get("retry-after") === "60" && !made[0].headers.get("retry-after"), `${label}: only a lookup past the bound carries Retry-After`);
      // The grant's owner disconnects it; its token is now revoked, and the count is past its bound.
      ok(await h.oa.revokeForEmail(email, gid), `${label}: setup, the owner revokes the grant`);
      const revoked = await mcpPost(live);
      const body = await revoked.json();
      ok(invalid(revoked) && /expired or revoked/.test(body.error?.message || ""), `${label}: the revoked token is answered 401 invalid_token, the reason named, not 429 (${revoked.status}, ${body.error?.message})`);
      const again = await mcpPost(live);
      ok(invalid(again), `${label}: and again while it is held as bad (${again.status})`);
      const unknown = await mcpPost(h.oa._mintAccessForTest());
      ok(invalid(unknown), `${label}: a well-formed token that is not on file is answered 401 invalid_token (${unknown.status})`);
      const credits = await fetch(`${h.U}/mcp/credits`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${live}` }, body: "{}" });
      ok(invalid(credits), `${label}: /mcp/credits answers the revoked token 401 invalid_token too (${credits.status})`);
      // A caller that is no MCP client (a script, a link followed from a doc)
      // is told where a person signs in: /credits, in a Link header and in
      // the error's data. The code and the challenge are unchanged.
      const bare = await fetch(`${h.U}/mcp/credits`, { headers: { accept: "application/json" } });
      const bareBody = await bare.json().catch(() => ({}));
      ok(bare.status === 401 && /^Bearer realm="agent402", resource_metadata="/.test(bare.headers.get("www-authenticate") || "") && bareBody.error?.code === -32001 && bareBody.jsonrpc === "2.0",
        `${label}: a GET of /mcp/credits with no token keeps its 401, its challenge and its JSON-RPC error (${bare.status}, ${bareBody.error?.code})`);
      ok(/<[^>]+\/credits>; rel="help"/.test(bare.headers.get("link") || "") && /\/credits$/.test(bareBody.error?.data?.credits || "") && /open \S+\/credits\./.test(bareBody.error?.data?.hint || "") && bareBody.error?.data?.charged === false,
        `${label}: and it links /credits, the page a person can open (${bare.headers.get("link")}; ${bareBody.error?.data?.credits})`);
    } finally { h.close(); }
  }
}

// Code sends: a service-wide hourly budget and a per-address daily total, refused with the same answer.
{
  // The block starts several sign-ins from one address and one network; the
  // pending caps of this run's random table must hold them all (they are not
  // what this block tests), or the oldest is evicted and its send reads 400.
  const P = BASE_TABLE.mcpOAuth;
  const h = await harness({ table: { sendsGlobalPerHour: 2, sendsPerEmailDay: 1, pendingPerAddress: Math.max(P.pendingPerAddress, 16), pendingPerNetwork: Math.max(P.pendingPerNetwork, 32), pendingPerClient: Math.max(P.pendingPerClient, 32) } });
  try {
    const client = await h.client("198.18.60.1");
    const send = async (ip, email) => { const s = await h.start(ip, client); const r = await h.post(s, { action: "email", email }); return { status: r.status, html: await r.text() }; };
    const a = await send("198.18.61.1", "one@example.com");
    const b = await send("198.18.61.1", "One+again@example.com");
    ok(a.status === 200 && b.status === 429 && /Too many requests/.test(b.html) && h.sent.length === 1, `a second code from one requester to one mailbox in a day is refused, its "+tag" spelling too (${a.status}, ${b.status})`);
    // A second network's first send to that mailbox, from another /24 (the
    // allowance past the mailbox's ceiling is one per wider network).
    await send("198.18.63.2", "one@example.com");
    const c = await send("198.18.61.1", "three@example.com");
    ok(c.status === 429 && /Too many requests/.test(c.html) && h.sent.length === 2, `past the service-wide hourly budget a network that already sent today is refused with the same answer (${c.status}, ${h.sent.length} sent)`);
    const d = await send("198.18.62.4", "four@example.com");
    ok(d.status === 200 && h.sent.length === 3, `a drained service-wide budget still sends a network with no send today one code (${d.status}, ${h.sent.length} sent)`);
    // That first-send allowance is counted per wider network: an IPv4 /24, an IPv6 /48.
    const e1 = await send("198.18.61.9", "five@example.com");
    ok(e1.status === 429 && h.sent.length === 3, `past the budget, another address in a /24 that sent today gets no first send (${e1.status})`);
    let rotated = 0;
    for (let n = 1; n <= 6; n++) { const before = h.sent.length; await send(`2001:db8:5:${n}::1`, `rot${n}@example.com`); if (h.sent.length > before) rotated++; }
    ok(rotated === 1, `past the budget, rotating /64s inside one /48 gets one first send in all (${rotated})`);
    ok((await send("2001:db8:6:1::1", "other48@example.com")).status === 200, "another /48 has its own first send");
  } finally { h.close(); }
}
// Strangers asking for codes to someone's address, from networks of their
// own, spend their own allowances: the owner's own sign-in still gets a code.
{
  const L = BASE_TABLE.mcpOAuth;
  const h = await harness({ table: { sendsGlobalPerHour: 100_000, sendsPerIp: 100_000, sendsPerEmail: 100_000, pendingPerAddress: 1000, pendingPerNetwork: 1000, pendingPerClient: 1000, pendingMax: 100_000, authorizePerIp: 100_000 } });
  try {
    const victim = "Victim@Gmail.com";
    const spellings = ["victim@gmail.com", "v.i.c.t.i.m@gmail.com", "victim+x@googlemail.com", "VICTIM+y@gmail.com"];
    let strangerSent = 0, strangerRefused = 0;
    for (let n = 0; n < 4; n++) {
      const ip = `2001:db8:${70 + n}::1`;
      const client = await h.client(ip);
      for (let i = 0; i < L.sendsPerEmailDay + 2; i++) {
        const s = await h.start(ip, client, null);
        if (s.status !== 303) break;
        const before = h.sent.length;
        const r = await h.post(s, { action: "email", email: spellings[(n + i) % spellings.length] });
        await r.text();
        if (h.sent.length > before) strangerSent++; else strangerRefused++;
      }
    }
    ok(strangerRefused > 0, `strangers past their own allowances are refused (${strangerSent} sent, ${strangerRefused} refused)`);
    const own = await h.start("2001:db8:99::1", await h.client("2001:db8:99::1"));
    const before = h.sent.length;
    const r = await h.post(own, { action: "email", email: victim });
    ok(r.status === 200 && h.sent.length === before + 1 && h.sent.at(-1).to === victim.trim().toLowerCase(), `the owner's own sign-in still receives a code, at the address as typed (${r.status})`);
  } finally { h.close(); }
}
// G4: the shared code-mail and pending pools meter each requester, at the
// minimum table (every value 1) and at this run's random table.
for (const [label, over] of [["the minimum table", Object.fromEntries(Object.keys(BASE_TABLE.mcpOAuth).map((k) => [k, 1]))], ["this run's random table", {}]]) {
  const T = { ...BASE_TABLE.mcpOAuth, ...over };
  // Room for the flows themselves: authorize, register, tries and pending map.
  const room = { authorizePerIp: 100_000, registerPerIp: 100_000, emailCodeTries: Math.max(T.emailCodeTries, 3), windowMs: 3_600_000, lockoutMs: 3_600_000, pendingMax: 100_000, pendingPerNetwork: 100_000, documentMaxBytes: 64 * 1024 * 1024, unusedClientIdleMs: 3_600_000 };
  // (2) The service-wide hourly budget: one network takes at most its share,
  // and once it is drained a network with no send today still gets a code.
  {
    const G = label === "the minimum table" ? 1 : 40;
    const h = await harness({ table: { ...over, ...room, sendsGlobalPerHour: G, sendsPerIp: 100_000, sendsPerEmail: 100_000, sendsPerEmailDay: 100_000, pendingPerAddress: 100_000, pendingPerClient: 100_000 } });
    try {
      const client = await h.client("198.18.80.1");
      const send = async (ip, email) => { const s = await h.start(ip, client); const before = h.sent.length; const r = await h.post(s, { action: "email", email }); await r.text(); return h.sent.length > before; };
      const share = Math.max(1, Math.ceil(G * 0.05));
      let drainer = 0;
      for (let i = 0; i < share + 3; i++) if (await send("2001:db8:80:1::1", `spray${i}@example.com`)) drainer++;
      ok(drainer === share, `${label}: one network takes at most its share of the service-wide budget (${drainer} of ${G})`);
      // Rotating /64s inside the drainer's own /48 takes nothing more: the /48 has one share in all.
      let rotated = 0;
      for (let n = 2; n < 8; n++) if (await send(`2001:db8:80:${n}::1`, `rot${n}@example.com`)) rotated++;
      ok(rotated === 0, `${label}: other /64s of that network's /48 add nothing to its share (${rotated} more)`);
      let sent = drainer;
      for (let n = 2; sent < G + 2 && n < 200; n++) if (await send(`2001:db8:${(0x8000 + n).toString(16)}:1::1`, `fill${n}@example.com`)) sent++;
      const fresh = await send("2001:db8:81:1::1", "owner@example.com");
      ok(fresh, `${label}: with the budget spent, a network with no send today still gets one code`);
      ok(!(await send("2001:db8:81:1::1", "owner2@example.com")), `${label}: and its next one waits for the budget`);
    } finally { h.close(); }
  }
  // (3) The mailbox's day ceiling holds first sends too: past it, first sends
  // come from a fixed per-mailbox allowance, however many networks ask.
  {
    const D = label === "the minimum table" ? 1 : Math.min(T.sendsPerEmailDay, 6);
    const h = await harness({ table: { ...over, ...room, sendsPerEmailDay: D, sendsPerEmail: 100_000, sendsPerIp: 100_000, sendsGlobalPerHour: 100_000, pendingPerAddress: 100_000, pendingPerClient: 100_000 } });
    try {
      const client = await h.client("198.18.82.1");
      let got = 0;
      for (let n = 1; n <= 4 * D + 10; n++) {
        const s = await h.start(`2001:db8:${(0x8200 + n).toString(16)}:1::1`, client);
        const before = h.sent.length;
        await (await h.post(s, { action: "email", email: n % 2 ? "target@example.com" : "Target+x@example.com" })).text();
        if (h.sent.length > before) got++;
      }
      ok(got === 2 * D, `${label}: ${4 * D + 10} networks put ${got} codes in one mailbox in a day (its ceiling ${D} plus a first-send allowance of ${D})`);
    } finally { h.close(); }
  }
  // (3b) That first-send allowance is taken once per wider network: one
  // visitor rotating /64s inside a /48 fills the ceiling and takes none of
  // the allowance, so the owner's own network still gets its first send.
  {
    const D = label === "the minimum table" ? 1 : Math.min(T.sendsPerEmailDay, 6);
    const h = await harness({ table: { ...over, ...room, sendsPerEmailDay: D, sendsPerEmail: 100_000, sendsPerIp: 100_000, sendsGlobalPerHour: 100_000, pendingPerAddress: 100_000, pendingPerClient: 100_000 } });
    try {
      const client = await h.client("198.18.86.1");
      const send = async (ip, email) => { const s = await h.start(ip, client); const before = h.sent.length; await (await h.post(s, { action: "email", email })).text(); return h.sent.length > before; };
      let got = 0;
      for (let n = 1; n <= 4 * D + 10; n++) if (await send(`2001:db8:86:${n}::1`, n % 2 ? "owned@example.com" : "Owned+x@example.com")) got++;
      ok(got === D, `${label}: ${4 * D + 10} /64s of one /48 put ${got} codes in one mailbox (its ceiling ${D}, nothing from the first-send allowance)`);
      ok(await send("2001:db8:87:1::1", "owned@example.com"), `${label}: and the owner's own network still gets its first code of the day`);
    } finally { h.close(); }
  }
  // (3c) Many distinct networks fill the mailbox's ceiling and spend its
  // first-send allowance. A browser signed in to that mailbox on the balance
  // page (the account cookie) is the owner's and is still sent a code; a new
  // network with no session, and a browser signed in to another mailbox, are
  // not. The owner's pass is bounded for the mailbox too.
  {
    const D = label === "the minimum table" ? 1 : Math.min(T.sendsPerEmailDay, 6);
    const sessions = new Map([["sid-owner", "Owned+home@example.com"], ["sid-other", "other@example.com"]]);
    const h = await harness({ table: { ...over, ...room, sendsPerEmailDay: D, sendsPerEmail: 100_000, sendsPerIp: 100_000, sendsGlobalPerHour: 100_000, pendingPerAddress: 100_000, pendingPerClient: 100_000 }, account: { sessionEmail: async (sid) => sessions.get(sid) || null } });
    try {
      const client = await h.client("198.18.88.1");
      const send = async (ip, email, sid = null) => { const s = await h.start(ip, client); const before = h.sent.length; await (await h.post({ ...s, cookie: sid ? `${s.cookie}; a402_acct=${sid}` : s.cookie }, { action: "email", email })).text(); return h.sent.length > before; };
      let got = 0;
      for (let n = 1; n <= 4 * D + 10; n++) if (await send(`2001:db8:${(0x8800 + n).toString(16)}:1::1`, "owned@example.com")) got++;
      ok(got === 2 * D, `${label}: setup, ${4 * D + 10} networks spent the mailbox's ceiling and its first-send allowance (${got})`);
      ok(!(await send("2001:db8:8900:1::1", "owned@example.com")), `${label}: a new network with no balance-page session gets no code then`);
      ok(!(await send("2001:db8:8901:1::1", "owned@example.com", "sid-other")), `${label}: a browser signed in to another mailbox gets none either`);
      ok(!(await send("2001:db8:8903:1::1", "owned@example.com", "sid-unknown")), `${label}: nor one whose session cookie names no live session`);
      ok(await send("2001:db8:8902:1::1", "owned@example.com", "sid-owner"), `${label}: after many networks, the browser signed in to that mailbox is still sent its code`);
      let more = 1;
      for (let n = 0; n < D + 4; n++) if (await send(`2001:db8:${(0x8a00 + n).toString(16)}:1::1`, "Owned@example.com", "sid-owner")) more++;
      ok(more === D, `${label}: the owner's pass is bounded for the mailbox across networks (${more} of ${D})`);
    } finally { h.close(); }
  }
  // (4) An app's pending sign-ins: one requester network holds at most its
  // share, and a full app sheds the largest holder's oldest, never refusing a newcomer.
  {
    const share = Math.max(1, Math.min(T.pendingPerAddress, T.pendingPerClient));
    const cap = T.pendingPerClient;
    const h = await harness({ table: { ...over, ...room, pendingPerAddress: share, pendingPerClient: cap } });
    try {
      const app = await h.client("198.18.84.1");
      // One network starts many sign-ins from fresh browsers.
      for (let i = 0; i < share + cap + 3; i++) await h.start("2001:db8:84:1::1", app);
      const mineHeld = () => Object.values(h.stores.reqs.body.reqs || {}).filter((r) => r.clientId === app);
      ok(mineHeld().length <= Math.min(share, cap), `${label}: one network holds at most its share of an app's sign-ins (${mineHeld().length} of share ${share}, app cap ${cap})`);
      const others = [];
      for (let n = 2; n < cap + 4; n++) others.push(await h.start(`2001:db8:84:${n}::1`, app));
      ok(others.every((s) => s.status === 303 && s.pageStatus === 200), `${label}: every other user of the app is admitted (${others.map((s) => s.status).join(",")})`);
      ok(mineHeld().length <= cap, `${label}: the app stays at its cap (${mineHeld().length} of ${cap})`);
      ok((await h.page(others.at(-1))).status === 200, `${label}: the newest sign-in is kept`);
    } finally { h.close(); }
  }
}
useGuardsTable(BASE_TABLE);
delete process.env.CREDITS_SALES; delete process.env.MCP_OAUTH;


// ---- stubs: Stripe and mail ------------------------------------------------------------
const sessions = new Map();
let nextEmail = "buyer@example.com";
const stripeStub = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", () => {
    const send = (code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    const u = new URL(req.url, "http://x");
    if (req.method === "POST" && u.pathname === "/v1/checkout/sessions") {
      const f = new URLSearchParams(body);
      const id = `cs_test_${randomBytes(6).toString("hex")}`;
      sessions.set(id, { id, object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_email: f.get("customer_email"), customer_details: { email: f.get("customer_email") || nextEmail }, metadata: { credits_pack: f.get("metadata[credits_pack]"), ...(f.get("metadata[credits_account]") ? { credits_account: f.get("metadata[credits_account]") } : {}) }, success_url: f.get("success_url"), cancel_url: f.get("cancel_url"), form: f });
      return send(200, { id, object: "checkout.session", url: `https://checkout.stripe.com/c/${id}` });
    }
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
const isCode = (m) => /sign-in code/.test(m.subject || "");
const codeMails = (to) => mails.filter((m) => m.to === to && isCode(m));
const waitMail = async (to, n, which = isCode) => { let got = []; return await waitUntil(() => (got = mails.filter((m) => m.to === to && which(m))).length >= n, { stepMs: 50 }) ? got[n - 1] : null; };

// Lifetimes from the environment; the limits from this run's private table
// (scripts/lib/credits-guards-table.js), read back from it, never typed.
const LIMITS = { MCP_OAUTH_AUTH_CODE_TTL_SECONDS: "3", MCP_OAUTH_ACCESS_TTL_SECONDS: "1800" };
const OL = guardsTable().mcpOAuth;
const OPERATOR = randomBytes(16).toString("hex");
const envFor = (on) => ({ OPENAI_API_KEY: "",
  STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_STUB_PORT: String(stripeStub.address().port), STRIPE_WEBHOOK_SECRET: "",
  CREDITS_SALES: "on", MCP_OAUTH: on ? "on" : "", ...LIMITS, CREDITS_GUARDS_JSON: process.env.CREDITS_GUARDS_JSON,
  ZEPTOMAIL_URL: `http://127.0.0.1:${mailSink.address().port}/send`, ZEPTOMAIL_TOKEN: "t", RESEND_API_KEY: "", EMAIL_FROM: "credits@agent402.tools", COMPANY_POSTAL_ADDRESS: "PO Box 1, Test Town, NC 00000",
  BASE_URL: "https://agent402.tools", AGENT402_OPERATOR_TOKEN: OPERATOR, AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999",
  // These flows start from an email with no balance; the starter balance
  // (on by default) has its own boot below and scripts/test-credits-starter.js.
  CREDITS_STARTER_BALANCE: "off",
});
const ARGS = ["--import", "./scripts/lib/stripe-stub-preload.js"];

const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
const MCP_H = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" };
async function mcp(base, body, { token = null, path = "/mcp", headers = {} } = {}) {
  const r = await fetch(base + path, { method: "POST", headers: { ...MCP_H, ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, headers: r.headers, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}
const UNAUTH_PROBES = [
  rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "probe", version: "1" } }),
  rpc(2, "tools/list", {}),
  rpc(3, "tools/call", { name: "catalog.call", arguments: { slug: "sql-guard", params: { sql: "SELECT 1" } } }),
  rpc(4, "tools/call", { name: "catalog.call", arguments: { slug: "base64", params: { text: "hello" } } }),
];
// Fields that differ between two boots of the same build (nonces, times, ports).
// The answer's headers, less the ones that vary between any two answers.
const headerSet = (h) => [...h.entries()].filter(([k]) => !["date", "etag", "x-request-id", "content-length", "keep-alive", "connection"].includes(k)).map(([k, v]) => `${k}: ${normalize(v)}`).sort().join("\n");
const normalize = (t) => String(t).replace(/127\.0\.0\.1:\d+/g, "HOST").replace(/"(nonce|validAfter|validBefore|timestamp|id|expires|issuedAt|requestId|maxTimeoutSeconds)":\s*("[^"]*"|\d+)/g, '"$1":X').replace(/0x[0-9a-fA-F]{64}/g, "0xH").replace(/\d{13}/g, "T");

// ---- switch off: nothing here exists, /mcp unchanged -------------------------------------
const off = await bootPaidServer({ label: "mcp-oauth-off", env: envFor(false), args: ARGS });
const offAnswers = [];
try {
  for (const p of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource/mcp/claude", "/oauth/authorize?client_id=x", "/oauth/consent?rid=x", "/credits/account/connected.json", "/connectors/claude"]) {
    ok((await fetch(off.url + p)).status === 404, `switch off: GET ${p.split("?")[0]} is 404`);
  }
  for (const p of ["/oauth/register", "/oauth/token", "/oauth/revoke", "/oauth/consent", "/mcp/credits", "/mcp/claude"]) {
    ok((await fetch(off.url + p, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status === 404, `switch off: POST ${p} is 404`);
  }
  ok(!(await (await fetch(`${off.url}/privacy`)).text()).includes('id="connected-apps"'), "switch off: the privacy page says nothing about connected apps");
  for (const b of UNAUTH_PROBES) offAnswers.push(await mcp(off.url, b));
  const foreign = await mcp(off.url, UNAUTH_PROBES[2], { token: "a402m_" + "x".repeat(43) });
  ok(foreign.status === 200 && normalize(foreign.text) === normalize(offAnswers[2].text), "switch off: a token of ours is not read (the unpaid answer)");
} finally { await off.stop(); }

// ---- switches on, private table missing: nothing starts; a generic 503 ------------------------
{
  const miss = await bootPaidServer({ label: "mcp-oauth-notable", env: { ...envFor(true), CREDITS_GUARDS_JSON: "", CREDITS_GUARDS_FILE: "" }, args: ARGS });
  try {
    for (const p of ["/.well-known/oauth-authorization-server", "/oauth/authorize?client_id=x"]) {
      const x = await fetch(miss.url + p, { redirect: "manual" });
      const body = await x.text();
      ok(x.status === 503 && !/table|guard|CREDITS_GUARDS|threshold/i.test(body), `table missing: GET ${p.split("?")[0]} answers a generic 503`);
    }
    ok((await fetch(`${miss.url}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status === 503, "table missing: registration answers 503");
    const gs = await (await fetch(`${miss.url}/api/gateway-status`)).json();
    ok(gs.creditsGuards?.status === "attention", `table missing: the status word reads attention (${gs.creditsGuards?.status})`);
    const pi = await mcp(miss.url, rpc(5, "tools/call", { name: "payment.info", arguments: {} }));
    const info = JSON.parse(pi.json?.result?.content?.[0]?.text || "{}");
    ok(info.credits?.onSale === false && !("connector" in (info.credits || {})), "table missing: credits are not on sale and payment.info names no connector");
  } finally { await miss.stop(); }
}

// ---- switch on ----------------------------------------------------------------------------
const srv = await bootPaidServer({ label: "mcp-oauth-on", env: envFor(true), args: ARGS });
const B = srv.url;
const SITE = "https://agent402.tools";
const same = { "sec-fetch-site": "same-origin" };
try {
  // Unauthenticated /mcp: the same bytes as the switch-off boot, but for one
  // sentence the owner switches on with it: a paid tool's refusal ends with
  // its next step, which names the credits connector only while the sign-in
  // sells it (src/next-step-copy.js). That sentence is set aside by its exact
  // text on each side, asserted to be the wording of its own state, and every
  // other byte, status and header still has to match.
  const NEXT = { off: connectorNextStep(SITE, { connector: false }), on: connectorNextStep(SITE, { connector: true, creditsPay: true }) };
  const timesIn = (t, sentence) => t.split(sentence).length - 1;
  const withoutNext = (t, sentence) => t.split(sentence).join("<next step>");
  // The initialize instructions' card line (src/mcp-flagship.js cardConnector),
  // on only with the sign-in: set aside by its exact text as it rides in the
  // JSON body, asserted present once with the switch on and absent with it off.
  const CARD_LINE = JSON.stringify(`\nNo wallet? Pay by card: connect ${SITE}/mcp/credits instead and sign in with your email; paid calls spend prepaid credits bought by card or another method the checkout offers.`).slice(1, -1);
  // ...and that line's address in the "other tools" words (hostedPayWords),
  // set aside the same way.
  const CARD_WAY = `from prepaid credits, with no wallet, at ${SITE}/mcp/credits, or `;
  const onAnswers = [];
  for (let i = 0; i < UNAUTH_PROBES.length; i++) {
    const r = await mcp(B, UNAUTH_PROBES[i]);
    onAnswers.push(r);
    const label = `switch on: unauthenticated /mcp ${UNAUTH_PROBES[i].method}${i >= 2 ? ` (${UNAUTH_PROBES[i].params.arguments.slug})` : ""}`;
    const offText = normalize(offAnswers[i].text), onText = normalize(r.text);
    const nOff = timesIn(offText, NEXT.off), nOn = timesIn(onText, NEXT.on);
    // Only the paid tool's refusal carries a next step; every other probe holds neither sentence.
    const refusal = UNAUTH_PROBES[i].params?.arguments?.slug === "sql-guard";
    ok(refusal ? nOff >= 1 && nOn === nOff && timesIn(onText, NEXT.off) === 0 && timesIn(offText, NEXT.on) === 0 : nOff + nOn + timesIn(onText, NEXT.off) + timesIn(offText, NEXT.on) === 0,
      `${label}: ${refusal ? `the next step names the credits connector with the switch on and the wallet with it off (${nOn}/${nOff})` : "carries no next-step sentence"}`);
    const init = UNAUTH_PROBES[i].method === "initialize";
    ok(init ? timesIn(onText, CARD_LINE) === 1 && timesIn(offText, CARD_LINE) === 0 : timesIn(onText, CARD_LINE) + timesIn(offText, CARD_LINE) === 0, `${label}: ${init ? "the instructions name the card sign-in with the switch on, not with it off" : "carries no card line"}`);
    ok(r.status === offAnswers[i].status && withoutNext(onText.split(CARD_LINE).join("").split(CARD_WAY).join(""), NEXT.on) === withoutNext(offText, NEXT.off) && timesIn(onText, CARD_WAY) === (init ? 1 : 0) && timesIn(offText, CARD_WAY) === 0 && headerSet(r.headers) === headerSet(offAnswers[i].headers), `${label} answers as with the switch off (status, headers, body${refusal ? " but its next step" : ""})`);
  }
  ok((await (await fetch(`${B}/privacy`)).text()).includes('id="connected-apps"'), "switch on: the privacy page says what a connected app keeps");
  const otherBearer = await mcp(B, UNAUTH_PROBES[2], { token: "sk-something-else" });
  // Read as no credential at all: the answer this boot gives the unauthenticated call.
  ok(otherBearer.status === onAnswers[2].status && normalize(otherBearer.text) === normalize(onAnswers[2].text), "a bearer that is not ours passes untouched");

  // ---- metadata ----
  const asm = await (await fetch(`${B}/.well-known/oauth-authorization-server`)).json();
  ok(asm.issuer === SITE && asm.code_challenge_methods_supported.join() === "S256" && asm.token_endpoint_auth_methods_supported.join() === "none" && asm.registration_endpoint === `${SITE}/oauth/register` && asm.grant_types_supported.join() === "authorization_code,refresh_token", "authorization server metadata: S256 only, public clients, registration");
  const prm = await (await fetch(`${B}/.well-known/oauth-protected-resource/mcp/credits`)).json();
  ok(prm.resource === `${SITE}/mcp/credits` && prm.authorization_servers[0] === SITE && prm.scopes_supported.join() === "credits:spend", "protected resource metadata names the connector and this server");
  ok((await (await fetch(`${B}/.well-known/oauth-protected-resource/mcp`)).json()).resource === `${SITE}/mcp`, "and /mcp has its own");
  const dirPrm = await (await fetch(`${B}/.well-known/oauth-protected-resource/mcp/claude`)).json();
  ok(dirPrm.resource === `${SITE}/mcp/claude` && dirPrm.scopes_supported.join() === "credits:spend", "and the directory connector (/mcp/claude) its own, under the same scope");
  {
    // Its documentation page: served, noindex, and named by its own resource
    // metadata; no listing surface links it or the connector (unlisted).
    const conPrm = await (await fetch(`${B}/.well-known/oauth-protected-resource/mcp`)).json();
    ok(dirPrm.resource_documentation === `${SITE}/connectors/claude` && conPrm.resource_documentation === `${SITE}/llms.txt`, `the directory connector's metadata names its own documentation page; /mcp keeps /llms.txt (${dirPrm.resource_documentation}, ${conPrm.resource_documentation})`);
    const docs = await fetch(`${B}/connectors/claude`);
    const docsHtml = await docs.text();
    ok(docs.status === 200 && /noindex/.test(docs.headers.get("x-robots-tag") || "") && /<meta name="robots" content="noindex/.test(docsHtml) && /Using Agent402 in Claude/.test(docsHtml), `GET /connectors/claude is served noindex (${docs.status}, ${docs.headers.get("x-robots-tag")})`);
    for (const p of ["/llms.txt", "/llms-full.txt", "/sitemap.xml", "/start", "/integrations"]) {
      const r = await fetch(B + p);
      const t = await r.text();
      ok(r.status === 200 && !t.includes("/connectors/claude") && !t.includes("/mcp/claude"), `${p} links neither the directory connector nor its page (${r.status})`);
    }
  }
  const dirAsk = await fetch(`${B}/mcp/claude`, { method: "POST", headers: MCP_H, body: JSON.stringify(UNAUTH_PROBES[1]) });
  ok(dirAsk.status === 401 && /resource_metadata="https:\/\/agent402\.tools\/\.well-known\/oauth-protected-resource\/mcp\/claude"/.test(dirAsk.headers.get("www-authenticate") || ""), "/mcp/claude without a token answers 401 naming its metadata");

  // ---- /mcp/credits asks for sign-in ----
  const ask = await fetch(`${B}/mcp/credits`, { method: "POST", headers: MCP_H, body: JSON.stringify(UNAUTH_PROBES[1]) });
  ok(ask.status === 401 && /resource_metadata="https:\/\/agent402\.tools\/\.well-known\/oauth-protected-resource\/mcp\/credits"/.test(ask.headers.get("www-authenticate") || ""), "/mcp/credits without a token answers 401 naming the metadata");
  {
    // A person who opens the published address in a browser is sent to the
    // steps that add it; a client's GET, and a browser GET carrying a token,
    // keep the sign-in answer.
    const HTML = "text/html,application/xhtml+xml";
    const browser = await fetch(`${B}/mcp/credits`, { headers: { accept: HTML }, redirect: "manual" });
    ok(browser.status === 302 && browser.headers.get("location") === "/start#apps", `a browser opening /mcp/credits is sent to /start#apps (${browser.status} ${browser.headers.get("location")})`);
    const client = await fetch(`${B}/mcp/credits`, { headers: { accept: "application/json, text/event-stream" }, redirect: "manual" });
    const tokened = await fetch(`${B}/mcp/credits`, { headers: { accept: HTML, authorization: "Bearer a402oat_not-a-token" }, redirect: "manual" });
    ok(client.status === 401 && /resource_metadata=/.test(client.headers.get("www-authenticate") || "") && tokened.status === 401, `control: a client's GET and a browser GET with a token keep the 401 (${client.status}, ${tokened.status})`);
    // The directory connector's address opens its own documentation page.
    const dir = await fetch(`${B}/mcp/claude`, { headers: { accept: HTML }, redirect: "manual" });
    ok(dir.status === 302 && dir.headers.get("location") === "/connectors/claude", `a browser opening /mcp/claude is sent to /connectors/claude (${dir.status} ${dir.headers.get("location")})`);
    const dirClient = await fetch(`${B}/mcp/claude`, { headers: { accept: "application/json, text/event-stream" }, redirect: "manual" });
    ok(dirClient.status === 401 && /oauth-protected-resource\/mcp\/claude/.test(dirClient.headers.get("www-authenticate") || ""), `control: a client's GET of /mcp/claude keeps the 401 (${dirClient.status})`);
  }

  // ---- registration ----
  const reg = async (body) => fetch(`${B}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
  const bad1 = await reg({ redirect_uris: ["http://evil.example/cb"], client_name: "x" });
  const bad2 = await reg({ redirect_uris: ["https://a.example/cb#frag"] });
  const bad3 = await reg({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" });
  ok(bad1.status === 400 && bad2.status === 400 && bad3.status === 400, "registration refuses http off localhost, a fragment, and a confidential client");
  // An app's own link type is a return address only for the apps the code
  // lists, and only as the listed address, whole.
  const APP_RETURN = "cursor://anysphere.cursor-mcp/oauth/callback";
  {
    const { NATIVE_APP_RETURNS, nativeAppReturn, redirectUriAllowed } = await import("../src/mcp-oauth.js");
    ok(NATIVE_APP_RETURNS.length >= 1 && NATIVE_APP_RETURNS.length <= 6 && NATIVE_APP_RETURNS.every((e) => /^[a-z][a-z0-9+.-]*:$/.test(e.scheme) && !["http:", "https:", "javascript:", "vbscript:", "data:", "file:", "blob:", "about:"].includes(e.scheme) && e.app && e.host && e.path.startsWith("/") && typeof e.reason === "string" && e.reason.length > 20), "the app list is short and each entry names its app, scheme, address and reason");
    ok(nativeAppReturn(APP_RETURN)?.app === "Grok Build (formerly Cursor)" && redirectUriAllowed(APP_RETURN), "a listed app's own return address is allowed");
    const refused = ["myapp://callback", "cursor://evil.example/oauth/callback", "cursor://anysphere.cursor-mcp/oauth/callback/more", `${APP_RETURN}?next=https://evil.example`, `${APP_RETURN}#f`, "cursor://user@anysphere.cursor-mcp/oauth/callback", "cursor://anysphere.cursor-mcp:8080/oauth/callback", "CURSOR://anysphere.cursor-mcp/oauth/callback", "cursor:anysphere.cursor-mcp/oauth/callback", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "vscode://x/y", "com.example.app:/oauth"];
    ok(refused.every((u) => !redirectUriAllowed(u) && nativeAppReturn(u) === null), `an unlisted scheme, another host or path under a listed scheme, a query, a fragment, credentials or a port are refused (${refused.filter((u) => redirectUriAllowed(u)).join(" ") || "all"})`);
    for (const u of ["myapp://callback", "cursor://evil.example/oauth/callback"]) {
      const x = await reg({ redirect_uris: [REDIRECT, u], client_name: "x" });
      ok(x.status === 400 && (await x.json()).error === "invalid_redirect_uri", `registration refuses ${u} even beside a web address`);
    }
    const appReg = await reg({ redirect_uris: [APP_RETURN, "http://localhost:8787/callback"], client_name: "Cursor" });
    const app = await appReg.json();
    ok(appReg.status === 201 && app.redirect_uris.includes(APP_RETURN), "a listed app registers its own return address beside its loopback one");
    const q = (o) => `${B}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: app.client_id, redirect_uri: APP_RETURN, state: "st-app", code_challenge_method: "S256", code_challenge: createHash("sha256").update("v".repeat(43)).digest("base64url"), resource: `${SITE}/mcp/credits`, scope: "credits:spend", ...o })}`;
    const noPkce = await fetch(q({ code_challenge_method: "plain" }), { redirect: "manual" });
    ok(noPkce.status === 400 && !noPkce.headers.get("location"), "a listed app without PKCE S256 is refused on this site, like any client");
    const other = await fetch(q({ redirect_uri: "cursor://anysphere.cursor-mcp/oauth/callback2" }), { redirect: "manual" });
    ok(other.status === 400 && !other.headers.get("location"), "a listed scheme at an address the app did not register is never redirected to");
    const a = await fetch(q({}), { redirect: "manual" });
    const cookie = (a.headers.get("set-cookie") || "").split(";")[0];
    const rid = new URL(a.headers.get("location") || "", B).searchParams.get("rid");
    const pgA = await fetch(`${B}/oauth/consent?rid=${rid}`, { redirect: "manual", headers: { cookie } });
    const cspA = pgA.headers.get("content-security-policy") || "", htmlA = await pgA.text();
    ok(a.status === 303 && pgA.status === 200 && /form-action 'self' https:\/\/checkout\.stripe\.com cursor:;/.test(cspA) && !/ null/.test(cspA), "the consent page's form-action names the listed scheme, never a null origin");
    ok(/the Grok Build \(formerly Cursor\) app on this device/.test(htmlA), "the consent page says the sign-in returns to the named app on this device");
    const csrf = (/name="csrf" value="([^"]+)"/.exec(htmlA) || [])[1];
    const deny = await fetch(`${B}/oauth/consent`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: SITE, "sec-fetch-site": "same-origin" }, body: new URLSearchParams({ rid, csrf, action: "deny" }).toString() });
    const back = deny.headers.get("location") || "";
    ok(deny.status === 303 && back.startsWith(`${APP_RETURN}?`) && new URL(back).searchParams.get("error") === "access_denied" && new URL(back).searchParams.get("state") === "st-app", `a declined sign-in returns to the app's own address with the state (${deny.status} ${back.slice(0, 60)})`);
  }
  const cr = await (await reg({ redirect_uris: [REDIRECT, "http://localhost:6274/cb"], client_name: `Claude${String.fromCharCode(0x202e)} evil` })).json();
  ok(/^c_[0-9a-f]{32}$/.test(cr.client_id) && cr.token_endpoint_auth_method === "none" && cr.client_name === "Claude evil", "a public client is registered; control characters leave its name");

  // ---- authorize ----
  const pkce = () => { const v = randomBytes(32).toString("base64url"); return { v, c: createHash("sha256").update(v).digest("base64url") }; };
  const authUrl = (o) => `${B}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: cr.client_id, redirect_uri: REDIRECT, state: "st-1", code_challenge_method: "S256", resource: `${SITE}/mcp/credits`, scope: "credits:spend", ...o })}`;
  const get = (u, h = {}) => fetch(u, { redirect: "manual", headers: h });
  const p1 = pkce();
  // A request this server will not start is answered on this site, never by
  // a redirect to the app's registered address (any app can register one).
  const refusedHere = (x) => x.status === 400 && !x.headers.get("location");
  let r = await get(authUrl({ code_challenge: p1.c, code_challenge_method: "plain" }));
  ok(refusedHere(r) && /invalid_request/.test(await r.text()), "code_challenge_method plain is refused on an error page, never redirected");
  r = await get(authUrl({ code_challenge: p1.c, code_challenge_method: "" }));
  ok(refusedHere(r), "a missing PKCE method is refused on an error page");
  r = await get(authUrl({ code_challenge: p1.c, state: "" }));
  ok(refusedHere(r) && /state is required/.test(await r.text()), "a missing state is refused on an error page, never redirected");
  r = await get(authUrl({ code_challenge: p1.c, response_type: "token" }));
  ok(refusedHere(r), "an unsupported response_type is refused on an error page");
  r = await get(authUrl({ code_challenge: p1.c, redirect_uri: "https://claude.ai/api/mcp/auth_callback/extra" }));
  ok(r.status === 400 && !r.headers.get("location"), "a redirect_uri that is not an exact registered match is never redirected to");
  r = await get(authUrl({ code_challenge: p1.c, client_id: "c_" + "0".repeat(32) }));
  ok(r.status === 400 && !r.headers.get("location"), "an unknown client is never redirected to");
  r = await get(authUrl({ code_challenge: p1.c, resource: "https://other.example/mcp" }));
  ok(refusedHere(r) && /invalid_target/.test(await r.text()), "a resource that is not this connector is refused on an error page");
  // A resource probe that starts a sign-in declines it at once, as a person
  // would: a started sign-in holds a place under the per-address cap
  // (pendingPerAddress, as low as 2 in a random table), and the consent flow
  // below starts its own from this same address.
  const decline = async (a) => {
    const cookie = (a.headers.get("set-cookie") || "").split(";")[0];
    const rid = new URL(a.headers.get("location") || "", B).searchParams.get("rid");
    const html = await (await get(`${B}/oauth/consent?rid=${rid}`, { cookie })).text();
    const csrf = (/name="csrf" value="([^"]+)"/.exec(html) || [])[1];
    const d = await fetch(`${B}/oauth/consent`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie, ...same }, body: new URLSearchParams({ rid, csrf, action: "deny" }).toString() });
    return d.status === 303 && new URL(d.headers.get("location") || "", B).searchParams.get("error") === "access_denied";
  };
  r = await get(authUrl({ code_challenge: p1.c, resource: `${SITE}/mcp?tool_names=underscore` }));
  ok(r.status === 303 && /\/oauth\/consent\?rid=/.test(r.headers.get("location") || "") && await decline(r), `the plain-names connector URL (/mcp?tool_names=underscore) is this connector's resource, and its sign-in can be declined (${r.status})`);
  r = await get(authUrl({ code_challenge: p1.c, resource: `${SITE}/mcp/claude` }));
  ok(r.status === 303 && /\/oauth\/consent\?rid=/.test(r.headers.get("location") || "") && await decline(r), `the directory connector's URL (/mcp/claude) is a resource of this server, and its sign-in can be declined (${r.status})`);
  r = await get(authUrl({ code_challenge: p1.c, resource: `${SITE}/mcp/claude/x` }));
  ok(refusedHere(r) && /invalid_target/.test(await r.text()), "a path under it is not");
  r = await get(authUrl({ code_challenge: p1.c, resource: `${SITE}/mcp?tool_names=other` }));
  ok(refusedHere(r) && /invalid_target/.test(await r.text()), "any other query on the connector URL is refused");

  // A started sign-in: cookie, consent page, CSRF token.
  async function start(p, extra = {}) {
    const a = await get(authUrl({ code_challenge: p.c, ...extra }));
    const loc = a.headers.get("location") || "";
    const cookie = (a.headers.get("set-cookie") || "").split(";")[0];
    const rid = new URL(loc, B).searchParams.get("rid");
    return { a, rid, cookie };
  }
  const page = async (s) => { const x = await get(`${B}/oauth/consent?rid=${s.rid}`, { cookie: s.cookie }); return { res: x, html: await x.text() }; };
  const csrfIn = (html) => (/name="csrf" value="([^"]+)"/.exec(html) || [])[1];
  const post = (s, fields, h = same) => fetch(`${B}/oauth/consent`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie: s.cookie, ...h }, body: new URLSearchParams({ rid: s.rid, ...fields }).toString() });

  const S = await start(p1);
  {
    // The cookie carries an opaque random value (32 random bytes) and nothing
    // else; a second sign-in gets a different one.
    const T = await start(p1);
    ok(/^a402_oauth=[A-Za-z0-9_-]{43}$/.test(S.cookie) && S.cookie !== T.cookie && !S.cookie.includes(S.rid), "the sign-in cookie is an opaque random value, new for each sign-in");
  }
  ok(S.a.status === 303 && /^[0-9a-f]{32}$/.test(S.rid) && /^a402_oauth=/.test(S.cookie) && /HttpOnly/.test(S.a.headers.get("set-cookie")) && /SameSite=Lax/.test(S.a.headers.get("set-cookie")) && /Secure/.test(S.a.headers.get("set-cookie")), "authorize starts a sign-in bound to an HttpOnly, Secure cookie");
  let pg = await page(S);
  const csp = pg.res.headers.get("content-security-policy") || "";
  ok(pg.res.status === 200 && /frame-ancestors 'none'/.test(csp) && pg.res.headers.get("x-frame-options") === "DENY" && /form-action 'self' https:\/\/checkout\.stripe\.com https:\/\/claude\.ai/.test(csp), "the consent page cannot be framed and posts only to this site, the checkout and the app's return origin");
  ok(/Claude evil/.test(pg.html) && /claude\.ai/.test(pg.html) && /Email me a code/.test(pg.html), "the consent page names the app and where it returns");
  ok((await get(`${B}/oauth/consent?rid=${S.rid}`)).status === 400, "the sign-in does not open without its cookie");
  const csrf = csrfIn(pg.html);
  ok((await post(S, { action: "email", email: "x@y.com", csrf: "nope" })).status === 403, "a form without the CSRF token is refused");
  ok((await post(S, { action: "email", email: "x@y.com", csrf }, { "sec-fetch-site": "cross-site", origin: "https://evil.example" })).status === 403, "a cross-site form is refused");
  // A key a caller names never reaches a prototype: "__proto__",
  // "constructor" and "prototype" as the request id, on every action that
  // writes to the pending request, are an expired sign-in, and the server's
  // other sign-ins read as before (a polluted prototype would put every page
  // on the code step).
  {
    const { ownRow } = await import("../src/mcp-oauth.js");
    const bag = JSON.parse('{"__proto__": {"x": 1}, "a": {"y": 2}}');
    ok(ownRow(bag, "a")?.y === 2 && ownRow(bag, "__proto__") === undefined && ownRow({}, "constructor") === undefined && ownRow({}, "prototype") === undefined && ownRow({}, "toString") === undefined && ownRow(bag, 7) === undefined, "ownRow reads own rows only; prototype keys name none");
    const bad = [];
    for (const rid of ["__proto__", "constructor", "prototype"]) {
      for (const action of ["email", "restart", "deny", "code", "choose"]) {
        const x = await post({ ...S, rid }, { action, email: "x@y.com", code: "123456", csrf });
        if (x.status !== 400) bad.push(`${rid}/${action}: ${x.status}`);
      }
      const g = await get(`${B}/oauth/consent?rid=${rid}`, { cookie: S.cookie });
      if (g.status !== 400) bad.push(`GET ${rid}: ${g.status}`);
    }
    ok(bad.length === 0, `prototype keys as the request id are an expired sign-in on every action (${bad.join(", ") || "all 400"})`);
    // A pending sign-in that asked for no code still reads on the email step
    // (a new sign-in from this address may meet the address cap, by design).
    const fp = await page(S);
    ok(fp.res.status === 200 && /Email me a code/.test(fp.html) && !/name="code"/.test(fp.html), "and the open sign-in still reads on the email step");
  }

  // Any address gets a code (a first purchase is made signed in), with the same answer.
  r = await post(S, { action: "email", email: "nobody@example.com", csrf });
  let html = await r.text();
  ok(r.status === 200 && /A six-digit code is on its way/.test(html), "an email with no balance gets the same answer");
  ok(await waitMail("nobody@example.com", 1), "and a code, so a first purchase can start signed in");
  await post(S, { action: "restart", csrf });
  pg = await page(S);
  ok(!/name="pack"/.test(pg.html), "no purchase is offered before sign-in");
  r = await post(S, { action: "buy", pack: "credits-5", csrf: csrfIn(pg.html) });
  ok(r.status === 400 && /Sign in with your email first/.test(await r.text()) && !sessions.size, "a purchase before sign-in is refused and starts no checkout");
  // Sign in with no balance yet, then buy by card from the consent page.
  pg = await page(S);
  html = await (await post(S, { action: "email", email: "buyer@example.com", csrf: csrfIn(pg.html) })).text();
  const codeMail = await waitMail("buyer@example.com", 1);
  const code1 = (/\b(\d{6})\b/.exec(codeMail?.text || "") || [])[1];
  ok(/Six-digit code/.test(html) && code1, "a code is mailed to the email");
  const wrong = code1 === "000000" ? "111111" : "000000";
  r = await post(S, { action: "code", code: wrong, csrf: csrfIn(html) });
  ok(r.status === 400 && /did not match/.test(await r.text()), "a wrong code is refused");
  r = await post(S, { action: "code", code: code1, csrf: csrfIn(html) });
  html = await r.text();
  ok(r.status === 200 && /No open balance/.test(html) && /name="pack"/.test(html), "the right code signs in; with no balance yet, a pack is offered");
  nextEmail = "someone-else@example.com";
  const pack = (/name="pack"><option value="([^"]+)"/.exec(html) || [])[1];
  r = await post(S, { action: "buy", pack, csrf: csrfIn(html) });
  const checkout = r.headers.get("location") || "";
  ok(r.status === 303 && checkout.startsWith("https://checkout.stripe.com/"), `buying a pack goes to the card checkout (${pack})`);
  const sess = [...sessions.values()].at(-1);
  ok(sess.success_url.startsWith(`${SITE}/oauth/consent/bought?rid=${S.rid}&session=`), "and returns to this sign-in");
  ok(sess.customer_email === "buyer@example.com" && sess.metadata.credits_account === "buyer@example.com", "the checkout is bound to the signed-in email (the balance page's purchase path)");
  ok(sess.form.get("payment_method_options[card][request_three_d_secure]") === "any" && sess.form.get("payment_intent_data[metadata][ref_buyer]") && sess.form.get("payment_intent_data[metadata][ref_source]"), "with card authentication requested and the purchase-check tags");
  r = await get(`${B}/oauth/consent/bought?rid=${S.rid}&session=${sess.id}`, { cookie: S.cookie });
  html = await r.text();
  ok(r.status === 200 && /Your credits are ready/.test(html) && /Allow this app to pay/.test(html) && /Daily spending cap/.test(html) && Number((/id="oc-cap"[^>]*value="([\d.]+)"/.exec(html) || [])[1]) === Math.min(5, Number((/name="keyId"[^$]*\$([\d.]+)/.exec(html) || [])[1])), "back from the purchase, the new balance and a cap of $5.00, or the whole balance when it holds less, are offered");
  ok(!/a402_[A-Za-z0-9_-]{20}/.test(html) && !mails.some((m) => /a402_[A-Za-z0-9_-]{20}/.test(m.text || "") && isCode(m)), "no key is shown or put in a code mail");
  const keyId = (/name="keyId" value="([0-9a-f]{12})"/.exec(html) || [])[1];
  r = await post(S, { action: "approve", keyId, capUsd: "0", csrf: csrfIn(html) });
  ok(r.status === 400, "a cap of zero is refused");
  r = await post(S, { action: "approve", keyId: "ffffffffffff", capUsd: "1", csrf: csrfIn(html) });
  ok(r.status === 400, "a balance the email does not hold is refused");
  r = await post(S, { action: "approve", keyId, capUsd: "0.01", csrf: csrfIn(html) });
  let loc = new URL(r.headers.get("location") || "http://x/");
  const code = loc.searchParams.get("code");
  ok(r.status === 303 && loc.origin + loc.pathname === REDIRECT && loc.searchParams.get("state") === "st-1" && loc.searchParams.get("iss") === SITE && code, "Allow returns a code, the state and the issuer to the registered address");
  ok((await page(S)).res.status === 400, "the sign-in is spent once approved");

  // ---- token ----
  const tok = (fields) => fetch(`${B}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
  let t = await tok({ grant_type: "authorization_code", code, code_verifier: p1.v, redirect_uri: REDIRECT, client_id: cr.client_id, resource: `${SITE}/mcp/credits` });
  const T1 = await t.json();
  ok(t.status === 200 && T1.access_token.startsWith("a402m_") && T1.refresh_token.startsWith("a402r_") && T1.expires_in === 1800 && T1.token_type === "Bearer" && t.headers.get("cache-control") === "no-store", "the code is exchanged once for a short-lived access token and a refresh token (expires_in from the environment)");
  t = await tok({ grant_type: "authorization_code", code, code_verifier: p1.v, redirect_uri: REDIRECT, client_id: cr.client_id });
  ok(t.status === 400 && (await t.json()).error === "invalid_grant", "a code presented again is refused");
  const call = (token, slug, params, path = "/mcp") => mcp(B, rpc(9, "tools/call", { name: "catalog.call", arguments: { slug, params } }), { token, path });
  let c = await call(T1.access_token, "sql-guard", { sql: "SELECT 1" });
  ok(c.status === 401 && /invalid_token/.test(c.headers.get("www-authenticate") || ""), "and the reuse ended the grant: its access token answers 401 invalid_token");

  // A fresh grant (the balance exists now: sign in by code).
  async function grantFlow({ cap = "0.01", p = pkce(), email = "buyer@example.com", extra = {} } = {}) {
    const s = await start(p, extra);
    let h = (await page(s)).html;
    const before = codeMails(email).length;
    h = await (await post(s, { action: "email", email, csrf: csrfIn(h) })).text();
    const m = await waitMail(email, before + 1);
    const cd = (/\b(\d{6})\b/.exec(m?.text || "") || [])[1];
    h = await (await post(s, { action: "code", code: cd, csrf: csrfIn(h) })).text();
    const kid = (/name="keyId" value="([0-9a-f]{12})"/.exec(h) || [])[1];
    const a = await post(s, { action: "approve", keyId: kid, capUsd: cap, csrf: csrfIn(h) });
    const cde = new URL(a.headers.get("location")).searchParams.get("code");
    return { code: cde, p, keyId: kid, s, codeText: cd };
  }
  let G = await grantFlow();
  t = await tok({ grant_type: "authorization_code", code: G.code, code_verifier: "x".repeat(43), redirect_uri: REDIRECT, client_id: cr.client_id });
  ok(t.status === 400 && (await t.json()).error === "invalid_grant", "a wrong PKCE verifier is refused (S256 checked)");
  t = await tok({ grant_type: "authorization_code", code: G.code, code_verifier: G.p.v, redirect_uri: REDIRECT, client_id: cr.client_id });
  ok(t.status === 400, "and that code cannot be used after a refused attempt");
  G = await grantFlow();
  await new Promise((res) => setTimeout(res, 3500));
  t = await tok({ grant_type: "authorization_code", code: G.code, code_verifier: G.p.v, redirect_uri: REDIRECT, client_id: cr.client_id });
  ok(t.status === 400 && (await t.json()).error === "invalid_grant", "an expired code is refused (life from the environment)");
  G = await grantFlow();
  t = await tok({ grant_type: "authorization_code", code: G.code, code_verifier: G.p.v, redirect_uri: "http://localhost:6274/cb", client_id: cr.client_id });
  ok(t.status === 400, "a token request naming another registered redirect_uri is refused");
  G = await grantFlow();
  t = await tok({ grant_type: "authorization_code", code: G.code, code_verifier: G.p.v, redirect_uri: REDIRECT, client_id: cr.client_id, resource: `${SITE}/mcp/credits` });
  const T = await t.json();
  ok(t.status === 200 && T.access_token, "a fresh grant is issued");
  ok(G.codeText && !(await post(G.s, { action: "code", code: G.codeText, csrf: "x" })).ok, "an email code works once");

  // ---- paid calls from credits ----
  c = await call(T.access_token, "sql-guard", { sql: "SELECT 1" });
  let res0 = c.json?.result;
  ok(c.status === 200 && !res0?.isError && /verdict|risk|statement/i.test(res0?.content?.[0]?.text || ""), "a paid tool is served under the grant");
  ok(/^Charged \$0\.\d+ from your credits\. Your balance: \S+\/credits\/account$/.test(res0?.content?.at(-1)?.text || ""), `and its last line says what was charged ("${res0?.content?.at(-1)?.text}")`);
  c = await call(T.access_token, "sql-guard", { sql: "SELECT 2" });
  ok(!c.json?.result?.isError, "a second call fits under the $0.01 cap");
  c = await call(T.access_token, "sql-guard", { sql: "SELECT 3" });
  const capText = c.json?.result?.content?.[0]?.text || "";
  ok(c.json?.result?.isError && /daily spending cap is reached/.test(capText) && /It resets at 00:00 UTC; raise the cap on your balance page/.test(capText) && /\/credits\/account/.test(capText) && /Nothing was charged/.test(capText), "past the cap: a clear tool error that says when the cap resets, with the balance page link, nothing charged");
  c = await call(T.access_token, "memory-read", { key: "k" });
  ok(c.json?.result?.isError && /keeps its data under the wallet that pays for it/.test(c.json.result.content[0].text) && /Nothing was charged/.test(c.json.result.content[0].text), "an identity-bound route is refused under a grant");
  c = await call(T.access_token, "seller-payability", { url: "https://seller.example/api" });
  ok(c.json?.result?.isError && /only on Agent402's own services/.test(c.json.result.content[0].text), "a route that buys from an outside seller is refused under a grant");
  c = await call(T.access_token, "base64", { text: "hello" });
  ok(c.status === 200 && !c.json?.result?.isError, "a free tool stays free under a grant");
  // A tool whose run outlasts the connector's wait is not refused for its
  // length: it meets the credits gate, which holds the price before it runs
  // (here the day's cap, already spent), in words for a person with no key.
  {
    const lc = await call(T.access_token, "image-gen-premium", { prompt: "x" });
    const tx = lc.json?.result?.content?.[0]?.text || "";
    ok(lc.json?.result?.isError && /daily spending cap is reached/.test(tx) && /Nothing was charged/.test(tx) && !/credits key|cannot run here/.test(tx), `a long run under a grant meets the credits gate ("${tx.slice(0, 120)}")`);
    ok((await get(`${B}/r/job/${"0".repeat(48)}`)).status === 404, "and the link page is served, with no result at a made-up link");
  }
  // A notice is mailed once an app is connected, with where to undo it.
  {
    const notes = mails.filter((m) => m.to === "buyer@example.com" && /An app was connected to your Agent402 credits/.test(m.subject || ""));
    ok(notes.length >= 1 && /Claude evil/.test(notes[0].text || "") && /\/credits\/account/.test(notes[0].text || "") && /a day/.test(notes[0].text || ""), `a connect notice is mailed with the app, its cap and the balance page (${notes.length})`);
  }
  c = await mcp(B, rpc(5, "tools/list", {}), { token: T.access_token, path: "/mcp/credits" });
  ok(c.status === 200 && Array.isArray(c.json?.result?.tools) && c.json.result.tools.length > 3, "/mcp/credits serves the connector with a token");
  {
    // A token is accepted only on the resource its grant names: /mcp and
    // /mcp/credits are one connector, the directory connector (/mcp/claude)
    // another.
    const wrong = await mcp(B, rpc(50, "tools/list", {}), { token: T.access_token, path: "/mcp/claude" });
    ok(wrong.status === 401 && /invalid_token/.test(wrong.headers.get("www-authenticate") || ""), `a token granted for /mcp/credits is refused at /mcp/claude (${wrong.status})`);
    const onMcp = await mcp(B, rpc(49, "tools/list", {}), { token: T.access_token, path: "/mcp" });
    ok(onMcp.status === 200 && Array.isArray(onMcp.json?.result?.tools), "control: the same token is served at /mcp, the same connector");
    const DG = await grantFlow({ extra: { resource: `${SITE}/mcp/claude` } });
    const dt = await tok({ grant_type: "authorization_code", code: DG.code, code_verifier: DG.p.v, redirect_uri: REDIRECT, client_id: cr.client_id, resource: `${SITE}/mcp/claude` });
    const D = await dt.json();
    ok(dt.status === 200 && D.access_token, "a grant for the directory connector is issued");
    for (const path of ["/mcp", "/mcp/credits"]) {
      const r = await mcp(B, rpc(48, "tools/list", {}), { token: D.access_token, path });
      ok(r.status === 401, `a token granted for /mcp/claude is refused at ${path} (${r.status})`);
    }
    const d = await mcp(B, rpc(51, "tools/list", {}), { token: D.access_token, path: "/mcp/claude" });
    const dn = (d.json?.result?.tools || []).map((x) => x.name);
    ok(d.status === 200 && dn[0] === "tools.search" && dn.includes("weather.current") && dn.at(-1) === "credits.balance" && !dn.some((n) => /^catalog\.|^image\.|^video\./.test(n)), `/mcp/claude serves the directory listing with its own token (${dn.length} tools)`);
    const cc = await mcp(B, rpc(52, "tools/call", { name: "catalog.call", arguments: { slug: "base64", params: { text: "hi" } } }), { token: D.access_token, path: "/mcp/claude" });
    ok(cc.json?.result?.isError && /Unknown tool/.test(cc.json.result.content?.[0]?.text || ""), "and refuses catalog.call there");
  }
  // A chat app prints every prompt as a menu row, so a signed-in app is listed
  // the everyday ones; any pack is still answered by name.
  const namesOf = (r) => (r.json?.result?.prompts || []).map((x) => x.name);
  const listed = namesOf(await mcp(B, rpc(6, "prompts/list", {}), { token: T.access_token, path: "/mcp/credits" }));
  const packs = namesOf(await mcp(B, rpc(7, "prompts/list", {})));
  ok(listed.length === PERSON_PROMPTS.size && listed.every((n) => PERSON_PROMPTS.has(n)), `a signed-in app is listed ${PERSON_PROMPTS.size} prompts (${listed.length})`);
  ok(packs.length > 50, `CONTROL: a caller with no sign-in is listed every pack (${packs.length})`);
  const unlisted = await mcp(B, rpc(8, "prompts/get", { name: "json-pipeline", arguments: {} }), { token: T.access_token, path: "/mcp/credits" });
  ok(unlisted.json?.result?.messages?.length > 0 || /argument/i.test(unlisted.json?.error?.message || ""), "a pack that is not listed there is still answered by name");

  // A grant handle cannot be named from outside: the header alone pays nothing.
  const spoof = await fetch(`${B}/api/sql-guard`, { method: "POST", headers: { "content-type": "application/json", "x-agent402-via-grant": "a".repeat(48), "x-agent402-via": "mcp;k=" + "0".repeat(48) }, body: JSON.stringify({ sql: "SELECT 1" }) });
  ok(spoof.status === 402 && !spoof.headers.get("x-credits-balance"), "a grant header sent from outside is not read (the unpaid 402)");

  // ---- the balance page: connected apps ----
  const isLink = (m) => /\/credits\/account\/verify\?t=/.test(m.text || "");
  const before = mails.filter((m) => m.to === "buyer@example.com" && isLink(m)).length;
  await fetch(`${B}/credits/account/sign-in`, { method: "POST", headers: { "content-type": "application/json", ...same }, body: JSON.stringify({ email: "buyer@example.com" }) });
  const link = (/(https:\/\/\S+\/credits\/account\/verify\?t=\S+)/.exec((await waitMail("buyer@example.com", before + 1, isLink))?.text || "") || [])[1];
  const tParam = new URL(link).searchParams.get("t");
  const v = await fetch(`${B}/credits/account/verify`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...same }, body: new URLSearchParams({ t: tParam }).toString() });
  const acct = (v.headers.get("set-cookie") || "").split(";")[0];
  const apps = await (await fetch(`${B}/credits/account/connected.json`, { headers: { cookie: acct } })).json();
  const mine = apps.apps?.find((x) => x.capUsd === 0.01 && x.spentTodayUsd > 0);
  ok(Array.isArray(apps.apps) && mine && mine.app === "Claude evil" && mine.keyId === G.keyId && mine.createdAt && mine.spentTodayUsd === 0.008 && "lastUsedAt" in mine && "lastNetwork" in mine, `connected apps list the app, key, cap, spend today, created and last use (${mine?.spentTodayUsd})`);
  ok(!JSON.stringify(apps).match(/a402[mr]_/), "the list carries no token");
  ok(/\/mcp\/credits$/.test(apps.connectorUrl || ""), `the connected apps answer names the connector address (${apps.connectorUrl})`);
  ok((await fetch(`${B}/credits/account/connected.json`)).status === 401, "the list needs the balance page's sign-in");
  const acctPost = (p, body, h = same) => fetch(`${B}/credits/account/connected/${p}`, { method: "POST", headers: { "content-type": "application/json", cookie: acct, ...h }, body: JSON.stringify(body) });
  ok((await acctPost("cap", { id: mine.id, capUsd: 1 }, { "sec-fetch-site": "cross-site" })).status === 403, "a cross-site change is refused");
  ok((await acctPost("cap", { id: mine.id, capUsd: 1000 })).status === 400, "a cap above the balance cap is refused");
  ok((await acctPost("cap", { id: mine.id, capUsd: 1 })).status === 200, "the cap is raised from the balance page");
  await new Promise((res) => setTimeout(res, 50));
  c = await call(T.access_token, "sql-guard", { sql: "SELECT 4" });
  ok(!c.json?.result?.isError, "and the next call is served under the new cap");
  // A long tool with the cap to pay for it runs as a job: this server holds no
  // provider key, so the run ends at once, uncharged.
  c = await call(T.access_token, "image-gen-premium", { prompt: "x" });
  ok(c.json?.result?.isError && /HTTP 503 - not charged/.test(c.json.result.content[0].text), `a long tool runs through the real gates and a failed run is not charged ("${(c.json?.result?.content?.[0]?.text || "").slice(0, 160)}")`);

  // ---- refresh rotation and reuse detection ----
  t = await tok({ grant_type: "refresh_token", refresh_token: T.refresh_token, client_id: cr.client_id });
  const T2 = await t.json();
  ok(t.status === 200 && T2.refresh_token !== T.refresh_token && T2.access_token !== T.access_token, "a refresh rotates both tokens");
  c = await call(T2.access_token, "sql-guard", { sql: "SELECT 5" });
  ok(!c.json?.result?.isError, "the new access token pays");
  t = await tok({ grant_type: "refresh_token", refresh_token: T2.refresh_token, client_id: "c_" + "1".repeat(32) });
  ok(t.status === 400, "another client cannot use the refresh token");
  t = await tok({ grant_type: "refresh_token", refresh_token: T.refresh_token, client_id: cr.client_id });
  ok(t.status === 400 && (await t.json()).error === "invalid_grant", "a rotated refresh token presented again is refused");
  c = await call(T2.access_token, "sql-guard", { sql: "SELECT 6" });
  ok(c.status === 401, "and the reuse revoked the whole grant (the newest access token is refused)");
  t = await tok({ grant_type: "refresh_token", refresh_token: T2.refresh_token, client_id: cr.client_id });
  ok(t.status === 400, "including its newest refresh token");

  // ---- revoke: from the balance page and from the app ----
  G = await grantFlow({ cap: "2" });
  const T3 = await (await tok({ grant_type: "authorization_code", code: G.code, code_verifier: G.p.v, redirect_uri: REDIRECT, client_id: cr.client_id })).json();
  const list = (await (await fetch(`${B}/credits/account/connected.json`, { headers: { cookie: acct } })).json()).apps;
  const g3 = list.find((x) => x.capUsd === 2);
  ok((await acctPost("revoke", { id: "0".repeat(32) })).status === 404, "a grant id this email does not hold is not disconnected");
  ok((await acctPost("revoke", { id: g3.id })).status === 200, "a grant is disconnected from the balance page");
  ok((await call(T3.access_token, "sql-guard", { sql: "SELECT 7" })).status === 401, "and its token stops paying at once");
  ok(!(await (await fetch(`${B}/credits/account/connected.json`, { headers: { cookie: acct } })).json()).apps.some((x) => x.id === g3.id), "and it leaves the list");
  G = await grantFlow({ cap: "3" });
  const T4 = await (await tok({ grant_type: "authorization_code", code: G.code, code_verifier: G.p.v, redirect_uri: REDIRECT, client_id: cr.client_id })).json();
  ok((await fetch(`${B}/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `token=${T4.refresh_token}` })).status === 200, "the app revokes its own grant (RFC 7009)");
  { const st = (await call(T4.access_token, "sql-guard", { sql: "SELECT 8" })).status; ok(st === 401, `and its access token stops paying (${st})`); }

  // ---- a disabled key: its grant refuses with a plain message ----
  G = await grantFlow({ cap: "3" });
  const T5 = await (await tok({ grant_type: "authorization_code", code: G.code, code_verifier: G.p.v, redirect_uri: REDIRECT, client_id: cr.client_id })).json();
  await fetch(`${B}/__operator/credits/disable`, { method: "POST", headers: { "content-type": "application/json", "x-operator-token": OPERATOR }, body: JSON.stringify({ keyId: G.keyId, disabled: true }) });
  c = await call(T5.access_token, "sql-guard", { sql: "SELECT 9" });
  ok(c.json?.result?.isError && /disabled/.test(c.json.result.content[0].text) && /Nothing was charged/.test(c.json.result.content[0].text), "a switched-off key's grant answers a plain tool error");

  // Every token is looked up; only failed lookups are slowed, never a valid token.
  {
    // A grant still in force (its key is switched off; listing tools pays
    // nothing), with an access token fresh from a refresh, so no cache answers for it.
    const Tb = await (await tok({ grant_type: "refresh_token", refresh_token: T5.refresh_token, client_id: cr.client_id })).json();
    ok(typeof Tb.access_token === "string", "setup: a fresh access token for the bad-token check");
    let last = null;
    for (let i = 0; i < OL.badTokenMax + 60; i++) last = await mcp(B, rpc(1, "tools/list", {}), { token: "a402m_" + randomBytes(32).toString("base64url") });
    ok(last.status === 401 && /error="invalid_token"/.test(last.headers.get("www-authenticate") || "") && last.headers.get("retry-after") === "60", `past the bound, failed token lookups from one client are answered 401 invalid_token with Retry-After (${last.status}, ${last.headers.get("retry-after")})`);
    const good = await mcp(B, rpc(1, "tools/list", {}), { token: Tb.access_token });
    ok(good.status === 200 && Array.isArray(good.json?.result?.tools), `a valid token from the same client is still served after ${OL.badTokenMax + 60} bad ones`);
  }

  // ---- code tries, lockout, send and token limits (thresholds from the environment) ----
  {
    const s = await start(pkce());
    let h = (await page(s)).html;
    const email = "buyer@example.com";
    h = await (await post(s, { action: "email", email, csrf: csrfIn(h) })).text();
    let last = "";
    for (let i = 0; i < OL.emailCodeTries; i++) last = await (await post(s, { action: "code", code: "999999" === "x" ? "0" : String(100000 + i), csrf: csrfIn(h) })).text();
    // With this run's table the lockout may come first (fewer wrong codes than tries): either way the code is void.
    ok(/no longer works|Email me a code|Too many requests/.test(last), "a code is void after its tries run out");
    let locked = "";
    for (let i = 0; i < OL.failsPerEmail + 2; i++) {
      h = await (await post(s, { action: "email", email, csrf: csrfIn(last || h) })).text();
      locked = await (await post(s, { action: "code", code: "123450", csrf: csrfIn(h) })).text();
      last = locked;
    }
    // Locked either at the code (wrong codes past the count) or already at the send.
    ok(/Too many requests/.test(locked) || /Too many requests/.test(h), "repeated wrong codes lock the email out with a generic refusal");
  }
  {
    let limited = false;
    for (let i = 0; i < OL.tokenPerIp + 2 && !limited; i++) {
      const x = await tok({ grant_type: "refresh_token", refresh_token: "a402r_" + "z".repeat(43), client_id: cr.client_id });
      if (x.status === 429) { const j = await x.json(); limited = j.error === "invalid_request" && !/per|limit|minute|hour|\d/.test(j.error_description); }
    }
    ok(limited, "the token endpoint is limited, with a refusal that names no threshold");
  }
  {
    let refused = 0;
    for (let i = 0; i < OL.registerPerIp + 2; i++) if ((await reg({ redirect_uris: [REDIRECT] })).status === 429) refused++;
    ok(refused > 0, "registration is limited per client address");
  }
} catch (e) {
  fail++;
  console.error(`FAIL - booted half threw: ${e?.stack || e}\n${srv.log().slice(-3000)}`);
} finally {
  await srv.stop();
}

// ---- the directory connector's sign-in names card only, and its checkout offers card only ----
// With CREDITS_CRYPTO on, the /mcp/credits sign-in says card or crypto and its
// checkout offers the stablecoin method (control); the /mcp/claude sign-in
// (the directory's policy: no crypto) says card only on every step and its
// checkout excludes the stablecoin method.
const cryptoSrv = await bootPaidServer({ label: "mcp-oauth-crypto", env: { ...envFor(true), CREDITS_CRYPTO: "on" }, args: ARGS });
try {
  const C = cryptoSrv.url, SITE = "https://agent402.tools", REDIRECT = "https://claude.ai/api/mcp/auth_callback";
  const client = await (await fetch(`${C}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "Claude" }) })).json();
  const csrfIn = (html) => (/name="csrf" value="([^"]+)"/.exec(html) || [])[1];
  const excludedOf = (form) => [...form.entries()].filter(([k]) => k.startsWith("excluded_payment_method_types")).map(([, v]) => v);
  async function signIn(resource, email) {
    const v = randomBytes(32).toString("base64url");
    const a = await fetch(`${C}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, state: "st-c", code_challenge_method: "S256", code_challenge: createHash("sha256").update(v).digest("base64url"), resource, scope: "credits:spend" })}`, { redirect: "manual" });
    const s = { cookie: (a.headers.get("set-cookie") || "").split(";")[0], rid: new URL(a.headers.get("location") || "", C).searchParams.get("rid") };
    const post = async (fields) => fetch(`${C}/oauth/consent`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie: s.cookie, "sec-fetch-site": "same-origin" }, body: new URLSearchParams({ rid: s.rid, ...fields }).toString() });
    const emailStep = await (await fetch(`${C}/oauth/consent?rid=${s.rid}`, { headers: { cookie: s.cookie } })).text();
    const codeStep = await (await post({ action: "email", email, csrf: csrfIn(emailStep) })).text();
    const m = await waitMail(email, 1);
    const code = (/\b(\d{6})\b/.exec(m?.text || "") || [])[1];
    const choose = await (await post({ action: "code", code, csrf: csrfIn(codeStep) })).text();
    const before = sessions.size;
    const pack = (/name="pack"><option value="([^"]+)"/.exec(choose) || [])[1];
    const buy = await post({ action: "buy", pack, csrf: csrfIn(choose) });
    const sess = sessions.size > before ? [...sessions.values()].at(-1) : null;
    return { emailStep, choose, buy, excluded: sess ? excludedOf(sess.form) : null };
  }
  const con = await signIn(`${SITE}/mcp/credits`, "con-buyer@example.com");
  ok(/buy a balance by card, crypto \(USDC\) or another method the checkout offers/.test(con.emailStep) && /Buy by card or crypto</.test(con.choose), "control: with CREDITS_CRYPTO on, the /mcp/credits sign-in says card or crypto");
  ok(con.buy.status === 303 && Array.isArray(con.excluded) && !con.excluded.includes("crypto"), `control: and its checkout offers the stablecoin method (excluded: ${con.excluded})`);
  const dirSign = await signIn(`${SITE}/mcp/claude`, "dir-buyer@example.com");
  ok(/buy a balance by card or another method the checkout offers\./.test(dirSign.emailStep) && /Buy by card</.test(dirSign.choose) && /Buy a balance by card or another method the checkout offers</.test(dirSign.choose), "the /mcp/claude sign-in says card on the email and purchase steps");
  ok(![dirSign.emailStep, dirSign.choose].some((h) => /crypto|USDC|wallet/i.test(pageText(h))), "and names no crypto, USDC or wallet on either step");
  ok(dirSign.buy.status === 303 && Array.isArray(dirSign.excluded) && dirSign.excluded.includes("crypto"), `and its checkout excludes the stablecoin method whatever CREDITS_CRYPTO says (excluded: ${dirSign.excluded})`);
} catch (e) {
  fail++;
  console.error(`FAIL - crypto-on half threw: ${e?.stack || e}\n${cryptoSrv.log().slice(-3000)}`);
} finally {
  await cryptoSrv.stop();
}

// The starter balance through the booted server (src/credits-starter.js wired
// in server.js): a first sign-in at /mcp/credits is given one and told so, the
// choose step lists it; a sign-in at /mcp/claude is given none.
const starterSrv = await bootPaidServer({ label: "mcp-oauth-starter", env: { ...envFor(true), CREDITS_STARTER_BALANCE: "" }, args: ARGS });
try {
  const C = starterSrv.url, SITE = "https://agent402.tools", REDIRECT = "https://claude.ai/api/mcp/auth_callback";
  const client = await (await fetch(`${C}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "Claude" }) })).json();
  const csrfIn = (html) => (/name="csrf" value="([^"]+)"/.exec(html) || [])[1];
  async function signIn(resource, email, ip) {
    const v = randomBytes(32).toString("base64url");
    const hdr = { "x-forwarded-for": ip };
    const a = await fetch(`${C}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, state: "st-s", code_challenge_method: "S256", code_challenge: createHash("sha256").update(v).digest("base64url"), resource, scope: "credits:spend" })}`, { redirect: "manual", headers: hdr });
    const s = { cookie: (a.headers.get("set-cookie") || "").split(";")[0], rid: new URL(a.headers.get("location") || "", C).searchParams.get("rid") };
    const post = async (fields) => fetch(`${C}/oauth/consent`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie: s.cookie, "sec-fetch-site": "same-origin", ...hdr }, body: new URLSearchParams({ rid: s.rid, ...fields }).toString() });
    const emailStep = await (await fetch(`${C}/oauth/consent?rid=${s.rid}`, { headers: { cookie: s.cookie, ...hdr } })).text();
    const codeStep = await (await post({ action: "email", email, csrf: csrfIn(emailStep) })).text();
    const m = await waitMail(email, 1);
    const code = (/\b(\d{6})\b/.exec(m?.text || "") || [])[1];
    return (await post({ action: "code", code, csrf: csrfIn(codeStep) })).text();
  }
  const { STARTER_READY_TEXT } = await import("../src/credits-starter.js");
  const first = await signIn(`${SITE}/mcp/credits`, "starter-first@example.com", "198.51.100.81");
  ok(pageText(first).includes(STARTER_READY_TEXT.slice(0, 40)) && /Starter balance \(promotional credit\): \$0\.25/.test(pageText(first)), "booted: a first sign-in at /mcp/credits is given a $0.25 starter balance, told so, and the choose step lists it");
  const dir = await signIn(`${SITE}/mcp/claude`, "starter-dir@example.com", "203.0.113.81");
  ok(!pageText(dir).includes(STARTER_READY_TEXT.slice(0, 40)) && !/Starter balance/.test(pageText(dir)), "booted: a sign-in at /mcp/claude is given none");
} catch (e) {
  fail++;
  console.error(`FAIL - starter half threw: ${e?.stack || e}\n${starterSrv.log().slice(-3000)}`);
} finally {
  await starterSrv.stop();
  stripeStub.close(); mailSink.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
