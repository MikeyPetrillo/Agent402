// The key holder's spend view (src/credits-spend.js, src/credits.js spendView):
// GET /api/credits/spend answers only the key presented (key A never reads key
// B, nor another balance on A's own email), with no credential or an unknown
// key answers 401 with no data, is private, no-store and varies on the
// Authorization header, and its balance, today, limits, reset time, activity
// and connected apps equal the credits ledger's for seeded keys. The page
// /credits/spend offers nothing to buy while sales are off, its script never
// puts the key in a URL, cookie or storage, and a real boot mounts both.
// Offline: file backend, a stubbed card processor, one FREE_MODE boot.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { bootServer } from "./lib/boot-server.js";
import { ownStoreEnv } from "./lib/own-stores.js";
import { stripElements } from "./lib/html-text.js";

const DIR = mkdtempSync(join(tmpdir(), "credits-spend-"));
process.on("exit", () => rmSync(DIR, { recursive: true, force: true }));
delete process.env.CREDITS_SALES;
delete process.env.CREDITS_BALANCE_MAX_USD;
looseCreditsChecks();

const { createCredits, CREDIT_PACKS, HISTORY_MAX } = await import("../src/credits.js");
const { mountCreditsSpend, creditsSpendPage, SPEND_API, SPEND_PATH, SPEND_ROWS } = await import("../src/credits-spend.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- a stubbed card processor that pays sessions --------------------------
let clock = Date.parse("2026-11-18T15:30:00Z");
const sessions = {}, charges = {};
const paid = (id, pack, pi, email) => {
  sessions[id] = { id, mode: "payment", payment_status: "paid", payment_intent: pi, customer_details: { email }, metadata: { credits_pack: pack } };
  charges[pi] = { amount: CREDIT_PACKS[pack].cents, amount_refunded: 0 };
};
const stripe = {
  checkout: { sessions: { create: async () => ({ id: "cs_x", url: "https://checkout.stripe.com/c/cs_x" }), retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } },
  paymentIntents: { retrieve: async (pi) => { const c = charges[pi]; return { id: pi, latest_charge: c ? { amount: c.amount, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } : null }; } },
  refunds: { create: async () => ({ id: "re_1", status: "succeeded" }), retrieve: async () => ({}), list: async () => ({ data: [] }) },
};
const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {}, now: () => clock });
const spend = (key, usd, slug) => { const a = cr.authorize(key, usd); if (!a.ok) throw new Error(`authorize ${a.reason}`); return cr.settle(a.hash, a.heldMicro, slug); };

process.env.CREDITS_SALES = "on";
paid("cs_a", "credits-20", "pi_a", "alice@example.com");
paid("cs_b", "credits-20", "pi_b", "bob@example.com");
paid("cs_c", "credits-20", "pi_c", "alice@example.com");
const A = await cr.claim("cs_a"), Bk = await cr.claim("cs_b"), C = await cr.claim("cs_c");
ok(A.key && Bk.key && C.key && A.keyId !== Bk.keyId, "three keys are minted (A and C on one email, B on another)");
// Yesterday's spend on A does not count today.
clock = Date.parse("2026-11-17T22:00:00Z");
spend(A.key, 0.4, "whois");
spend(C.key, 2, "carol-tool"); // C's last spend was yesterday
clock = Date.parse("2026-11-18T15:30:00Z");
spend(A.key, 1.5, "whois");
spend(A.key, 0.25, "dns-lookup");
spend(Bk.key, 3, "bob-only-tool");
await cr.setLimits(A.keyId, "alice@example.com", { dailyUsd: 5, perCallUsd: 2 });
// A connected app on A: a grant hold settled (0.30) and one still held (0.20).
const GRANT = { id: "g_alice_1", capUsd: 4 };
const g1 = await cr.authorizeGrant(A.keyId, 0.3, GRANT);
cr.settle(g1.hash, g1.heldMicro, "web-search", null, g1.holdId);
const g2 = await cr.authorizeGrant(A.keyId, 0.2, GRANT);
ok(g1.ok && g2.ok, "two calls are held under a connected app's cap on key A");
// The grants document as src/mcp-oauth.js keeps it: A's live grant, a revoked
// one on A, and B's own grant under another email. The real grantsForKey reads it.
const { createMcpOAuth } = await import("../src/mcp-oauth.js");
const { createMemoryLimits } = await import("../src/shared-limits.js");
const memStore = (body) => { const s = { body }; s.read = async () => ({ ok: true, body: structuredClone(s.body) }); s.update = async (fn) => { const r = fn(structuredClone(s.body)); if (r && typeof r === "object") s.body = r; return { ok: true }; }; return s; };
const grantDoc = { codes: {}, tokens: {}, grants: {
  [GRANT.id]: { keyId: A.keyId, email: "alice@example.com", clientName: "Phone app", capUsd: GRANT.capUsd, createdAt: "2026-11-18T10:00:00.000Z", lastNetwork: "203.0" },
  g_alice_old: { keyId: A.keyId, email: "alice@example.com", clientName: "Old app", capUsd: 1, createdAt: "2026-11-17T10:00:00.000Z", revokedAt: "2026-11-18T09:00:00.000Z" },
  g_bob_1: { keyId: Bk.keyId, email: "bob@example.com", clientName: "Bob tablet", capUsd: 9, createdAt: "2026-11-18T11:00:00.000Z" },
} };
const oa = createMcpOAuth({ credits: cr, store: memStore(grantDoc), clientStore: memStore({ clients: {} }), requestStore: memStore({ reqs: {} }), secret: "s".repeat(32), baseUrl: "https://agent402.tools", limits: createMemoryLimits(), now: () => clock, sendEmail: async () => true, log: () => {} });
const grantsSeen = [];
const grantsForKey = async (keyId) => { grantsSeen.push(keyId); return oa.grantsForKey(keyId); };
ok((await oa.grantsForKey(A.keyId)).map((g) => g.id).join() === GRANT.id && (await oa.grantsForKey("0".repeat(12))).length === 0 && (await oa.grantsForKey("not-an-id")).length === 0, "grantsForKey names only the key id's live grants");

// ---- the routes on a bare app ------------------------------------------------
// Served only while credits are on sale: the routes below run with sales on,
// and (0) reads every path with sales off.
let salesOn = true;
const app = express();
app.set("trust proxy", false);
mountCreditsSpend(app, { credits: cr, grantsForKey, salesOn: () => salesOn, baseUrl: "https://agent402.tools", categories: () => [{ id: "ai", label: "AI and compute" }, { id: "web", label: "Web and documents" }], log: () => {} });
const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const U = `http://127.0.0.1:${srv.address().port}`;
const get = async (path, key, headers = {}) => { const r = await fetch(U + path, { headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers } }); const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {} return { status: r.status, headers: r.headers, text, json }; };
const privateHeaders = (r) => /\bprivate\b/.test(r.headers.get("cache-control") || "") && /\bno-store\b/.test(r.headers.get("cache-control") || "") && /\bauthorization\b/i.test(r.headers.get("vary") || "");

// (0) sales off: every path falls through to a 404, nothing is read
{
  salesOn = false;
  let reads = 0;
  const before = cr.spendView;
  cr.spendView = async (...a) => { reads++; return before(...a); };
  for (const path of [SPEND_PATH, SPEND_API, `${SPEND_PATH}/app.js`]) {
    const r = await get(path, A.key);
    ok(r.status === 404 && !/keyId|Your credits/.test(r.text), `sales off: ${path} is 404 and answers nothing (${r.status})`);
  }
  cr.spendView = before;
  ok(reads === 0, `sales off: no key is read (${reads})`);
  salesOn = true;
  const on = await get(SPEND_PATH);
  ok(on.status === 200, `sales on: the page is served (${on.status})`);
}
// (1) no credential
for (const [label, hdr] of [["no header", {}], ["a non-credits bearer", { authorization: "Bearer sk_live_abc" }], ["basic auth", { authorization: "Basic YTpi" }]]) {
  const r = await get(SPEND_API, null, hdr);
  ok(r.status === 401, `${label}: 401`);
  ok(r.json && !("keyId" in r.json) && !("balance" in r.json) && !("rows" in r.json) && !/alice|bob|whois|a402_[A-Za-z0-9_-]{20,}/.test(r.text), `${label}: the answer holds no data`);
  ok(privateHeaders(r), `${label}: private, no-store, Vary: Authorization`);
}
// (2) an unknown, well-formed key
{
  const r = await get(SPEND_API, "a402_ck_" + "x".repeat(43));
  ok(r.status === 401 && !("balance" in (r.json || {})) && privateHeaders(r), "an unknown key: 401, no data, private");
}

// (2b) a client held for failed lookups: a valid key is still answered (never
// limit a buyer); an unknown key from it is 429, counted no further
{
  let reads = 0, held = true;
  let noted = 0;
  const counted = { ...cr, spendView: async (...a) => { reads++; return cr.spendView(...a); }, badKeyHeld: async () => held, badKeyRetryAfter: () => 30, noteBadKey: () => { noted++; } };
  const app2 = express();
  mountCreditsSpend(app2, { credits: counted, grantsForKey: async () => [], salesOn: () => true, baseUrl: "https://agent402.tools", log: () => {} });
  const s2 = await new Promise((r) => { const s = app2.listen(0, "127.0.0.1", () => r(s)); });
  const at = (key) => fetch(`http://127.0.0.1:${s2.address().port}${SPEND_API}`, { headers: { authorization: `Bearer ${key}` } });
  const r1 = await at("a402_ck_" + "y".repeat(43));
  ok(r1.status === 429 && r1.headers.get("retry-after") === "30" && !("balance" in (r1.json || {})) && noted === 0, `an unknown key from a held client is answered 429 with Retry-After, no data (${r1.status})`);
  const r0 = await at(A.key);
  ok(r0.status === 200, `a valid key from a held client is still answered 200 (${r0.status})`);
  held = false;
  const r2 = await at(A.key);
  ok(r2.status === 200 && reads === 3, `a client not held is read and answered (${r2.status}, ${reads} read(s))`);
  const r3 = await at("a402_ck_" + "z".repeat(43));
  ok(r3.status === 401 && noted === 1, `an unknown key from a client not held is a 401 and counts toward the hold (${r3.status}, ${noted})`);
  s2.close();
}

// (3) key A: its own values, equal to the ledger's
const ra = await get(SPEND_API, A.key);
ok(ra.status === 200 && privateHeaders(ra), "key A: 200, private, no-store, Vary: Authorization");
const va = ra.json || {};
const bal = cr.balance(A.key);
const hist = await cr.historyFor(A.keyId, "alice@example.com");
ok(va.keyId === A.keyId && JSON.stringify(va.balance) === JSON.stringify(bal), "key A: the balance equals the ledger's balance read");
ok(JSON.stringify(va.rows) === JSON.stringify(hist.rows.slice(0, SPEND_ROWS)), "key A: the activity equals the ledger's history, newest first");
ok(JSON.stringify(va.holds) === JSON.stringify(hist.holds) && va.holds.length === 1 && va.holds[0].amountUsd === 0.2, "key A: the call still held is listed as held");
ok(va.today && va.today.day === "2026-11-18" && va.today.spentUsd === 2.05, "key A: today's spend is today's debits only (yesterday's 0.40 is not counted)");
ok(va.today.heldUsd === 0.2 && va.today.dailyLimitUsd === 5 && va.today.perCallLimitUsd === 2, "key A: held now and the holder's own limits");
ok(va.today.leftTodayUsd === 2.75, "key A: left today is the daily limit less spent and held");
ok(va.today.resetsAt === "2026-11-19T00:00:00.000Z", "key A: the limits reset at the next 00:00 UTC");
ok(JSON.stringify(va.today) === JSON.stringify(hist.today), "key A: today equals the balance page's history read");
ok(Array.isArray(va.apps) && va.apps.length === 1 && va.apps[0].app === "Phone app" && va.apps[0].capUsd === 4, "key A: its connected app with its cap");
ok(va.apps[0].spentTodayUsd === await cr.grantSpentToday(A.keyId, GRANT.id) && va.apps[0].spentTodayUsd === 0.3 && va.apps[0].heldUsd === 0.2 && va.apps[0].leftTodayUsd === 3.5, "key A: the app's day equals the ledger's grant day (spent, held, left)");
ok(va.apps[0].resetsAt === "2026-11-19T00:00:00.000Z" && !("id" in va.apps[0]) && !/g_alice_1/.test(ra.text), "key A: the app's cap resets at 00:00 UTC; no grant id is answered");
ok(va.manage === "https://agent402.tools/credits/account", "sales on: the answer names the balance page");
// (4) isolation: A never sees B or C (C is on A's own email)
ok(!/bob-only-tool|carol-tool|Bob tablet|Old app|203\.0/.test(ra.text) && !ra.text.includes(Bk.keyId) && !ra.text.includes(C.keyId) && !/alice@|bob@/.test(ra.text), "key A's answer holds nothing of key B, nor of key C on the same email, nor an email");
const rb = await get(SPEND_API, Bk.key);
ok(rb.status === 200 && rb.json.keyId === Bk.keyId && rb.json.rows.every((r) => r.tool === null || r.tool === "bob-only-tool"), "key B reads only key B");
ok(!/whois|dns-lookup|web-search|carol-tool/.test(rb.text) && !rb.text.includes(A.keyId) && rb.json.apps.length === 1 && rb.json.apps[0].app === "Bob tablet" && !/Phone app|Old app/.test(rb.text), "key B's answer holds nothing of key A (no tool, key id or app); its own app only");
ok(rb.json.today.dailyLimitUsd === null && rb.json.today.leftTodayUsd === null && rb.json.today.spentUsd === 3, "key B: no limit set reads null, its own spend only");
{
  const rc = await get(SPEND_API, C.key);
  ok(rc.status === 200 && rc.json.today.spentUsd === 0 && rc.json.balance.spentUsd === 2 && rc.json.today.leftTodayUsd === null, "key C: a spend made yesterday is not today's (its day record is from another UTC day)");
}
ok(grantsSeen.every((k) => [A.keyId, Bk.keyId, C.keyId].includes(k)) && grantsSeen.length === 3, "the grant lookup is asked only for the key id presented");
{
  // The "May not buy" list is read by its labels, and "None set" without one.
  ok(JSON.stringify(rb.json.mayNotBuy) === "[]" && rb.json.askAboveUsd === null, "key B: no May not buy list reads empty, and no Ask me above amount reads null");
  await cr.setLimits(A.keyId, "alice@example.com", { dailyUsd: 5, perCallUsd: 2, blockedCategories: ["web", "ai"] });
  const rl = await get(SPEND_API, A.key);
  ok(JSON.stringify(rl.json.mayNotBuy) === '["Web and documents","AI and compute"]' && rl.json.today.dailyLimitUsd === 5, `key A: its May not buy list is answered by label (${JSON.stringify(rl.json.mayNotBuy)})`);
  await cr.setLimits(A.keyId, "alice@example.com", { dailyUsd: 5, perCallUsd: 2, blockedCategories: [], askAboveUsd: 0.0125 });
  const ra = await get(SPEND_API, A.key);
  ok(ra.json.askAboveUsd === 0.0125 && JSON.stringify(ra.json.mayNotBuy) === "[]", `key A: its Ask me above amount is answered (${ra.json.askAboveUsd})`);
  await cr.setLimits(A.keyId, "alice@example.com", { dailyUsd: 5, perCallUsd: 2, blockedCategories: [], askAboveUsd: null });
  ok((await get(SPEND_API, A.key)).json.askAboveUsd === null, "and reads null again once cleared");
  const js = readFileSync(new URL("../assets/credits/spend.js", import.meta.url), "utf8");
  ok(/\["May not buy", Array\.isArray\(v\.mayNotBuy\) && v\.mayNotBuy\.length \? v\.mayNotBuy\.join\(", "\) : "None set"\]/.test(js), "the page draws the list beside the limits");
  ok(/\["Per-call limit", [^\n]*\],\n\s*\["Ask me above", v\.askAboveUsd == null \? "None set" : held\(v\.askAboveUsd\)\],\n\s*\["May not buy"/.test(js), "and the Ask me above amount beside them, \"None set\" when empty");
}
// (5) the newest entries only, and a note that there are more
for (let i = 0; i < SPEND_ROWS + 5; i++) spend(Bk.key, 0.01, "bob-only-tool");
const rb2 = await get(SPEND_API, Bk.key);
ok(rb2.json.rows.length === SPEND_ROWS && rb2.json.more === true && SPEND_ROWS <= HISTORY_MAX, "a long history answers the newest entries and says there are more");

// ---- the page ----------------------------------------------------------------
const OFFER = /\/credits\/account|top[- ]?up|add to (?:it|the balance)|buy|on sale|purchase/i;
const pServed = await get(SPEND_PATH);
ok(pServed.status === 200 && /no-store/.test(pServed.headers.get("cache-control") || "") && /noindex/.test(pServed.headers.get("x-robots-tag") || ""), "the page: 200, no-store, noindex");
// The page body a reader meets (scripts/lib/html-text.js: case-blind, stripped until stable).
const pageText = (html) => stripElements(html, ["style", "script", "nav", "footer", "head"], "");
const pOff = { text: creditsSpendPage("https://agent402.tools", { salesOn: false }) };
// The page's body uses the reports family's layout classes (.wrap, .hero,
// .eyebrow, .lede): their rules ride in the page's stylesheet with its own.
{
  const { REPORTS_CSS } = await import("../src/human-reports-page.js");
  const classes = ["wrap", "hero", "eyebrow", "lede"].filter((c) => new RegExp(`class="[^"]*\\b${c}\\b`).test(pOff.text));
  ok(classes.length >= 2 && pOff.text.includes(REPORTS_CSS.trim().slice(0, 200)) && classes.every((c) => new RegExp(`\\.${c}\\b[^{]*\\{`).test(REPORTS_CSS)), `/credits/spend carries the reports layout rules for the classes it uses (${classes.join(", ")})`);
}
ok(!OFFER.test(pageText(pOff.text)), "the page rendered with sales off offers no credits and links no balance page");
ok(OFFER.test(pageText(creditsSpendPage("https://agent402.tools", { salesOn: true }))), "sales on: the page links the balance page");
ok(/<template id="sp-form-tpl">[\s\S]*<form[\s\S]*<\/template>/.test(pOff.text) && (pOff.text.match(/<form/g) || []).length === 1, "the key form exists only inside a template (no form can submit the key without the script)");
{
  // A wallet (x402) payer is pointed at its own history: the my-usage tool, sales on or off.
  const { WALLET_USAGE_PATH } = await import("../src/credits-spend.js");
  const mu = /<p class="sp-note" data-sp-wallet>[^<]*<a href="([^"]+)">my-usage<\/a>/;
  ok(WALLET_USAGE_PATH === "/tools/my-usage" && mu.exec(pOff.text)?.[1] === WALLET_USAGE_PATH && mu.exec(creditsSpendPage("https://agent402.tools", { salesOn: true }))?.[1] === WALLET_USAGE_PATH, "a wallet payer is linked to the my-usage tool page");
}
const js = readFileSync(new URL("../assets/credits/spend.js", import.meta.url), "utf8");
ok(!/localStorage|sessionStorage|indexedDB|document\.cookie|location\.|history\.(?:push|replace)State|innerHTML/.test(js), "the script never writes the key to storage, a cookie or the URL, and draws no markup");
ok(/authorization: "Bearer " \+ k/.test(js) && /credentials: "omit"/.test(js), "the script sends the key only as the Authorization header, without cookies");
const asset = await get(`${SPEND_PATH}/app.js`);
ok(asset.status === 200 && /javascript/.test(asset.headers.get("content-type") || ""), "the page's script is served from the page's own path");
srv.close();

// ---- a real boot mounts both ---------------------------------------------------
let boot = null;
try {
  boot = await bootServer({ stores: false, timeoutMs: 60_000, env: { ...ownStoreEnv("credits-spend"), FREE_MODE: "true", STRIPE_SECRET_KEY: "sk_test_x", CREDITS_SALES: "",
    X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", X402_SYNC_ON_START: "false" } });
  // Sales off on this boot: neither path is served.
  const r0 = await fetch(`${boot.url}${SPEND_API}`, { headers: { authorization: `Bearer a402_ck_${"y".repeat(43)}` } });
  const b0 = await r0.text();
  ok(r0.status === 404 && !/keyId|balance/i.test(b0.replace(/Cannot GET[^<]*/, "")), `boot, sales off: GET /api/credits/spend is 404 (${r0.status})`);
  const p = await fetch(`${boot.url}${SPEND_PATH}`);
  const ph = await p.text();
  ok(p.status === 404 && !/Your credits/.test(ph), `boot, sales off: /credits/spend is 404 (${p.status})`);
  const cp = await fetch(`${boot.url}/credits`);
  const cph = await cp.text();
  ok(cp.status !== 200 || !/href="\/credits\/spend"/.test(cph), `boot, sales off: the credits page links no spend page (${cp.status})`);
} catch (e) { ok(false, `boot: ${String(e?.message || e).slice(-3000)}`); }
finally { await boot?.stop?.(); }

// A revoked key reads no spend view (it may have leaked); the control: C, not
// revoked, still reads its own.
{
  const beforeRevoke = await cr.spendView(Bk.key);
  ok(beforeRevoke && beforeRevoke.keyId === Bk.keyId, "control: B reads its spend view before it is revoked");
  await cr.revokeByKey(Bk.key);
  ok((await cr.spendView(Bk.key)) === null, "a revoked key reads no spend view");
  const still = await cr.spendView(C.key);
  ok(still && still.keyId === C.keyId, "control: an unrevoked key still reads its own view");
}

// Revocation stays read whatever cause the key's freeze names later or held
// before: a refund the holder asks for after revoking (the step the revoke
// answer points to), a refund of the loading payment, and a revoke of a key a
// refund already froze.
{
  paid("cs_r1", "credits-20", "pi_r1", "rita@example.com");
  paid("cs_r2", "credits-20", "pi_r2", "rita@example.com");
  paid("cs_r3", "credits-20", "pi_r3", "rita@example.com");
  const R1 = await cr.claim("cs_r1"), R2 = await cr.claim("cs_r2"), R3 = await cr.claim("cs_r3");
  ok((await cr.spendView(R1.key))?.keyId === R1.keyId, "control: a fresh key reads its spend view");
  await cr.revokeFor(R1.keyId, "rita@example.com");
  await cr.requestRefundFor(R1.keyId, "rita@example.com");
  ok((await cr.spendView(R1.key)) === null, "a key revoked, then refunded at the holder's request, reads no spend view");
  await cr.revokeByKey(R2.key);
  await cr.disableByPaymentIntent("pi_r2", "refunded");
  ok((await cr.spendView(R2.key)) === null, "a key revoked, then refunded by the payment's refund, reads no spend view");
  await cr.disableByPaymentIntent("pi_r3", "refunded");
  ok((await cr.spendView(R3.key))?.keyId === R3.keyId, "control: a key a refund froze, not revoked, still reads its view");
  await cr.revokeByKey(R3.key);
  ok((await cr.spendView(R3.key)) === null, "a key a refund froze, then revoked, reads no spend view");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
