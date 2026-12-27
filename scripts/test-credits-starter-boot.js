#!/usr/bin/env node
// The starter balance never counts as a sale, through the REAL server in paid
// mode (credits on sale, the connector sign-in on, Stripe answered by a local
// stub, mail captured by a local sink, every other egress refused, port 0,
// stores of its own). A first email sign-in at /mcp/credits is given the
// starter balance; it makes two real credits-paid calls to a cheap pure-CPU
// tool (sql-guard): one through a connected app, one direct with a key issued
// on the balance page. Then: the balance is debited, no sales-ledger row names
// the key, no PostHog payment_settled event is captured, /api/stats and the
// paid daily series move no paid figure, the funnel counts no settlement (it
// files the calls as free) and the traffic store no paid receipt. Control: a
// balance bought by card, making the same two calls, books its sale rows, its
// PostHog settlements, the paid daily series, the funnel's settlements and
// the traffic store's paid receipts.
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import "./lib/credits-loose-checks.js"; // wide purchase checks: this suite tests the starter balance, not them
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { bootPaidServer } from "./lib/paid-boot.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? "ok" : "NOT OK") + " - " + m); };
const TMP = mkdtempSync(join(tmpdir(), "credits-starter-boot-"));
const LEDGER = join(TMP, "sales.db");

// ---- stubs: Stripe and mail ------------------------------------------------------------
const sessions = new Map();
const stripeStub = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", () => {
    const send = (code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    const u = new URL(req.url, "http://x");
    if (req.method === "POST" && u.pathname === "/v1/checkout/sessions") {
      const f = new URLSearchParams(body);
      const id = `cs_test_${randomBytes(6).toString("hex")}`;
      sessions.set(id, { id, object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, amount_total: Number(f.get("line_items[0][price_data][unit_amount]")) || 500, customer_email: f.get("customer_email"), customer_details: { email: f.get("customer_email") }, metadata: { credits_pack: f.get("metadata[credits_pack]"), ...(f.get("metadata[credits_account]") ? { credits_account: f.get("metadata[credits_account]") } : {}) }, success_url: f.get("success_url"), cancel_url: f.get("cancel_url") });
      return send(200, { id, object: "checkout.session", url: `https://checkout.stripe.com/c/${id}` });
    }
    let m = /^\/v1\/checkout\/sessions\/(cs_[A-Za-z0-9_]+)$/.exec(u.pathname);
    if (m && sessions.has(m[1])) return send(200, sessions.get(m[1]));
    m = /^\/v1\/payment_intents\/(pi_[A-Za-z0-9_]+)$/.exec(u.pathname);
    if (m) return send(200, { id: m[1], object: "payment_intent", latest_charge: { id: `ch_${m[1]}`, object: "charge", amount: 500, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${m[1]}` } } } });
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
const waitMail = async (to, n) => { let got = []; return await waitUntil(() => (got = mails.filter((m) => m.to === to && isCode(m))).length >= n, { stepMs: 50 }) ? got[n - 1] : null; };

const OPERATOR = randomBytes(16).toString("hex");
const srv = await bootPaidServer({
  label: "credits-starter-boot",
  args: ["--import", "./scripts/lib/stripe-stub-preload.js"],
  env: {
    OPENAI_API_KEY: "", STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_STUB_PORT: String(stripeStub.address().port), STRIPE_WEBHOOK_SECRET: "",
    CREDITS_SALES: "on", MCP_OAUTH: "on", CREDITS_STARTER_BALANCE: "", CREDITS_GUARDS_JSON: process.env.CREDITS_GUARDS_JSON, CREDITS_DAILY_MAX_USD: process.env.CREDITS_DAILY_MAX_USD,
    ZEPTOMAIL_URL: `http://127.0.0.1:${mailSink.address().port}/send`, ZEPTOMAIL_TOKEN: "t", RESEND_API_KEY: "", EMAIL_FROM: "credits@agent402.tools", COMPANY_POSTAL_ADDRESS: "PO Box 1, Test Town, NC 00000",
    BASE_URL: "https://agent402.tools", AGENT402_OPERATOR_TOKEN: OPERATOR, AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999",
    SALES_LEDGER_DB: LEDGER, POSTHOG_TEST_CAPTURE: "1", POSTHOG_API_KEY: "",
  },
});
const B = srv.url, SITE = "https://agent402.tools", REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const same = { "sec-fetch-site": "same-origin" };
const op = async (path) => (await fetch(`${B}${path}`, { headers: { "x-operator-token": OPERATOR } })).json();
const csrfIn = (html) => (/name="csrf" value="([^"]+)"/.exec(html) || [])[1];
const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
const MCP_H = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" };
async function mcpCall(token, slug, params) {
  const r = await fetch(`${B}/mcp/credits`, { method: "POST", headers: { ...MCP_H, authorization: `Bearer ${token}` }, body: JSON.stringify(rpc(9, "tools/call", { name: "catalog.call", arguments: { slug, params } })) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* SSE or error */ }
  return { status: r.status, json, text };
}
// Every numeric leaf of a JSON value, by path.
const leaves = (o, p = "", out = {}) => { if (typeof o === "number") out[p] = o; else if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) leaves(v, p ? `${p}.${k}` : k, out); return out; };
// The funnel view is cached per window length: each read asks a window of
// its own (3, 4, 5 days), so each is built fresh; today is in all three.
// A figure that grew (a key first seen at zero did not grow).
const moved = (a, b) => Object.keys({ ...a, ...b }).filter((k) => (Number(b[k]) || 0) > (Number(a[k]) || 0));
const posthogSettled = () => srv.log().split("\n").filter((l) => l.startsWith("[posthog-test] ") && l.includes('"event":"payment_settled"')).map((l) => { try { return JSON.parse(l.slice("[posthog-test] ".length)); } catch { return null; } }).filter(Boolean);
const ledgerRows = (keyId) => { if (!existsSync(LEDGER)) return []; const db = new Database(LEDGER, { readonly: true, fileMustExist: true }); try { return db.prepare("SELECT slug, rail, payer, credits_key AS creditsKey, price_usd AS priceUsd FROM sales WHERE credits_key = ? OR payer = ?").all(keyId, keyId); } catch { return []; } finally { db.close(); } };

// The key for a balance, from the balance page: sign in by emailed code, then
// issue a new key for the balance (a fresh sign-in is required).
async function keyFor(email, keyId) {
  const H = { "content-type": "application/json", ...same };
  const before = mails.filter((m) => m.to === email && isCode(m)).length;
  const si = await fetch(`${B}/credits/account/sign-in`, { method: "POST", headers: H, body: JSON.stringify({ email }) });
  const codeCookie = (si.headers.get("set-cookie") || "").split(";")[0];
  const m = await waitMail(email, before + 1);
  const code = (/\b(\d{6})\b/.exec(m?.text || "") || [])[1];
  const v = await fetch(`${B}/credits/account/sign-in/code`, { method: "POST", headers: { ...H, cookie: codeCookie }, body: JSON.stringify({ code }) });
  const session = (v.headers.get("set-cookie") || "").split(";")[0];
  const k = await (await fetch(`${B}/credits/account/new-key`, { method: "POST", headers: { ...H, cookie: session }, body: JSON.stringify({ key: keyId }) })).json();
  return k.key;
}
const direct = (key) => fetch(`${B}/api/sql-guard`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}`, "user-agent": "starter-boot-test/1" }, body: JSON.stringify({ sql: "SELECT 1" }) });
const dailyPaid = async () => ((await (await fetch(`${B}/api/calls/daily`)).json()).days || []).reduce((a, d) => a + (Number(d.usdc) || 0), 0);

// One app connection: register, sign in by email code, buy a pack when asked,
// allow the app on the balance it names, exchange the code for a token.
async function connect(email, { buy = false } = {}) {
  const client = await (await fetch(`${B}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "Claude" }) })).json();
  const v = randomBytes(32).toString("base64url");
  const a = await fetch(`${B}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, state: "st", code_challenge_method: "S256", code_challenge: createHash("sha256").update(v).digest("base64url"), resource: `${SITE}/mcp/credits`, scope: "credits:spend" })}`, { redirect: "manual" });
  const s = { cookie: (a.headers.get("set-cookie") || "").split(";")[0], rid: new URL(a.headers.get("location") || "", B).searchParams.get("rid") };
  const post = (fields) => fetch(`${B}/oauth/consent`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie: s.cookie, ...same }, body: new URLSearchParams({ rid: s.rid, ...fields }).toString() });
  let html = await (await fetch(`${B}/oauth/consent?rid=${s.rid}`, { headers: { cookie: s.cookie } })).text();
  html = await (await post({ action: "email", email, csrf: csrfIn(html) })).text();
  const m = await waitMail(email, 1);
  const code = (/\b(\d{6})\b/.exec(m?.text || "") || [])[1];
  const chose = await (await post({ action: "code", code, csrf: csrfIn(html) })).text();
  html = chose;
  if (buy) {
    const pack = (/name="pack"><option value="([^"]+)"/.exec(html) || [])[1];
    await post({ action: "buy", pack, csrf: csrfIn(html) });
    const sess = [...sessions.values()].at(-1);
    html = await (await fetch(`${B}/oauth/consent/bought?rid=${s.rid}&session=${sess.id}`, { headers: { cookie: s.cookie } })).text();
  }
  const keyId = (/name="keyId" value="([0-9a-f]{12})"/.exec(html) || [])[1];
  const ap = await post({ action: "approve", keyId, capUsd: "1", csrf: csrfIn(html) });
  const grantCode = new URL(ap.headers.get("location") || "http://x/").searchParams.get("code");
  const t = await (await fetch(`${B}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: grantCode, code_verifier: v, redirect_uri: REDIRECT, client_id: client.client_id, resource: `${SITE}/mcp/credits` }).toString() })).json();
  return { keyId, token: t.access_token, chose };
}

try {
  // ---- the starter balance ----
  const st = await connect("starter-boot@example.com");
  ok(/starter balance is on this email/.test(st.chose) && st.keyId && st.token, `a first sign-in is given a starter balance and an app is connected to it (${st.keyId})`);
  const credits0 = await op("/__operator/credits.json");
  ok(credits0.starterKeys === 1 && credits0.starterOutstandingUsd === 0.25, `the operator status holds one $0.25 starter balance (${credits0.starterKeys}, ${credits0.starterOutstandingUsd})`);
  const stKey = await keyFor("starter-boot@example.com", st.keyId);
  ok(/^a402_/.test(stKey || ""), "its holder issues a key for it on the balance page");
  const stats0 = leaves(await (await fetch(`${B}/api/stats`)).json());
  const daily0 = await dailyPaid();
  const funnel0 = leaves(await op("/__operator/funnel.json?days=3"));
  const traffic0 = leaves(await op("/__operator/traffic.json"));
  const ph0 = posthogSettled().length;
  // Two real credits-paid calls: one through the connector, one direct with the key.
  const c1 = await mcpCall(st.token, "sql-guard", { sql: "SELECT 1" });
  const last = c1.json?.result?.content?.at(-1)?.text || "";
  ok(c1.status === 200 && !c1.json?.result?.isError && /^Charged \$0\.\d+ from your credits/.test(last), `the starter balance pays a real credits call through the connector (${last.slice(0, 60)})`);
  const d1 = await direct(stKey);
  const bal1 = Number(d1.headers.get("x-credits-balance"));
  await d1.text();
  ok(d1.status === 200 && Number.isFinite(bal1), `and a direct call with its key (${d1.status}, balance ${bal1})`);
  const charged = Number((/Charged \$([\d.]+)/.exec(last) || [])[1]);
  await waitUntil(async () => (await op("/__operator/credits.json")).counts?.today?.starterCalls >= 2, { stepMs: 50, deadlineMs: 5000 });
  const credits1 = await op("/__operator/credits.json");
  ok(charged > 0 && Math.abs(credits1.starterOutstandingUsd - (0.25 - 2 * charged)) < 1e-9 && Math.abs(bal1 - credits1.starterOutstandingUsd) < 1e-9 && credits1.counts?.today?.starterCalls === 2, `the balance is debited by both charges (${credits1.starterOutstandingUsd}) and both are counted as starter calls`);

  // ---- control: a bought balance, the same call ----
  const bt = await connect("buyer-boot@example.com", { buy: true });
  ok(!/starter balance is on this email/.test(bt.chose) && bt.keyId && bt.token && bt.keyId !== st.keyId, `control: a second sign-in from the same address is given no starter balance; a pack is bought and an app connected (${bt.keyId})`);
  const btKey = await keyFor("buyer-boot@example.com", bt.keyId);
  const statsMid = leaves(await (await fetch(`${B}/api/stats`)).json());
  const dailyMid = await dailyPaid();
  const funnelMid = leaves(await op("/__operator/funnel.json?days=4"));
  const trafficMid = leaves(await op("/__operator/traffic.json"));
  const phMid = posthogSettled().length;
  const c2 = await mcpCall(bt.token, "sql-guard", { sql: "SELECT 1" });
  const d2 = await direct(btKey); await d2.text();
  ok(c2.status === 200 && !c2.json?.result?.isError && d2.status === 200, "control: the bought balance pays the same two calls");
  const sold = await waitUntil(() => ledgerRows(bt.keyId).length >= 2, { stepMs: 100, deadlineMs: 10000 });
  ok(sold && ledgerRows(bt.keyId).some((r) => r.slug === "sql-guard" && r.rail === "credits"), `control: the bought balance's call is a sales-ledger row (${JSON.stringify(ledgerRows(bt.keyId))})`);

  await waitUntil(() => posthogSettled().length > phMid, { stepMs: 50, deadlineMs: 5000 });
  const statsEnd = leaves(await (await fetch(`${B}/api/stats`)).json());
  const dailyEnd = await dailyPaid();
  const funnelEnd = leaves(await op("/__operator/funnel.json?days=5"));
  const trafficEnd = leaves(await op("/__operator/traffic.json"));

  // ---- the starter call booked nothing that the bought one did ----
  ok(ledgerRows(st.keyId).length === 0, "NEVER A SALE: no sales-ledger row names the starter key");
  const phStarter = posthogSettled().slice(ph0, phMid);
  const phControl = posthogSettled().slice(phMid);
  ok(phStarter.length === 0 && phControl.filter((e) => e.properties?.slug === "sql-guard" && e.properties?.rail === "credits").length === 2, `NEVER A SALE: no PostHog payment_settled for the starter calls; the bought calls have one each (${phStarter.length}, ${phControl.length})`);
  const statsStarter = moved(stats0, statsMid).filter((k) => !/uptime|Ms$|\.ms|At$|asOf|generated|memory|heap|rss|latency|p50|p95|p99|seconds/i.test(k));
  const statsControl = moved(statsMid, statsEnd).filter((k) => !/uptime|Ms$|\.ms|At$|asOf|generated|memory|heap|rss|latency|p50|p95|p99|seconds/i.test(k));
  const paidKey = (k) => /usdc|paid|revenue|sales|credits|settled/i.test(k);
  ok(!statsStarter.some(paidKey), `NEVER A SALE: /api/stats moves no paid figure for the starter call (moved: ${statsStarter.join(", ") || "none"})`);
  ok(statsControl.filter(paidKey).join() === statsStarter.filter(paidKey).join(), `/api/stats publishes no credits figure for either (bought: ${statsControl.filter(paidKey).join(", ") || "none"})`);
  ok(daily0 === dailyMid, `NEVER A SALE: the paid daily series (/api/calls/daily) does not count the starter calls (${daily0} -> ${dailyMid})`);
  ok(dailyEnd === dailyMid + 2, `control: it counts the two bought calls (${dailyMid} -> ${dailyEnd})`);
  const settledKeys = (a, b) => moved(a, b).filter((k) => /settle|paid/i.test(k));
  const fStarter = moved(funnel0, funnelMid);
  ok(!fStarter.some((k) => /attempts|errorAnswered/.test(k)) && fStarter.includes("byDay.0.requests.free"), `the funnel files the starter calls as free calls, not unsettled attempts (moved: ${fStarter.join(", ")})`);
  ok(settledKeys(funnel0, funnelMid).length === 0, `the funnel counts no settlement for the starter call (moved: ${settledKeys(funnel0, funnelMid).join(", ") || "none"})`);
  ok(settledKeys(funnelMid, funnelEnd).length > 0, `control: the funnel counts the bought call's settlement (moved: ${settledKeys(funnelMid, funnelEnd).join(", ")})`);
  const paidTraffic = (a, b) => moved(a, b).filter((k) => /paid|buyer/i.test(k));
  ok(paidTraffic(traffic0, trafficMid).length === 0, `the traffic store reads no paid receipt for the starter call (moved: ${paidTraffic(traffic0, trafficMid).join(", ") || "none"})`);
  ok(paidTraffic(trafficMid, trafficEnd).length > 0, `control: it reads the bought call as paid (moved: ${paidTraffic(trafficMid, trafficEnd).join(", ")})`);

  // ---- a key pays a tool under either method, and a failed call takes nothing ----
  {
    const key = await keyFor("buyer-boot@example.com", bt.keyId);
    const H = { authorization: `Bearer ${key}`, "user-agent": "starter-boot-test/1" };
    const left = async () => (await (await fetch(`${B}/api/credits/balance`, { headers: H })).json()).balanceUsd;
    const before = await left();
    const g = await fetch(`${B}/api/sql-guard?sql=SELECT%201`, { headers: H });
    ok(g.status === 200 && Number(g.headers.get("x-credits-balance")) < before, `a GET of a POST tool is paid from the key (${g.status}, ${g.headers.get("x-credits-balance")})`);
    const p = await fetch(`${B}/api/qr`, { method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({ text: "hi" }) });
    ok(p.status === 200, `a POST of a GET tool is paid from the key (${p.status})`);
    const held = await left();
    const bad = await fetch(`${B}/api/sql-guard`, { headers: H }), body = await bad.json();
    ok(bad.status === 400 && body.charged === false && Number(bad.headers.get("x-credits-balance")) === held && (await left()) === held, `a refused call says charged: false and names the untouched balance (${bad.headers.get("x-credits-balance")} of ${held})`);
    const head = await fetch(`${B}/api/sql-guard`, { method: "HEAD", headers: H });
    ok(head.status === 402 && (await left()) === held, `control: a HEAD, which carries no answer, is left to the paywall and takes nothing (${head.status})`);
    const mail = mails.find((m) => /credits key/.test(m.subject || ""));
    const cmd = (/^curl .*$/m.exec(mail?.text || "") || [""])[0];
    ok(/^curl -X POST /.test(cmd) && !/\?/.test(cmd) && /-d '\{"domain":"example\.com"\}'$/.test(cmd), "the emailed command uses the tool's own method and holds nothing a shell expands");
    const found = async (q) => (await (await fetch(`${B}/api/find?q=${encodeURIComponent(q)}`)).json()).results || [];
    const paid = (await found("check a sql query is read only")).find((r) => r.slug === "sql-guard"), kept = (await found("memory write")).find((r) => r.slug === "memory-write");
    ok(paid?.creditsPay === true && kept?.creditsPay === false, `a search result says whether a credits key pays for the tool (${paid?.creditsPay}, ${kept?.creditsPay})`);
  }
} catch (e) {
  fail++;
  console.error(`NOT OK - booted half threw: ${e?.stack || e}\n${srv.log().slice(-3000)}`);
} finally {
  await srv.stop();
  stripeStub.close(); mailSink.close();
  rmSync(TMP, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
