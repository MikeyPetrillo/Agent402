#!/usr/bin/env node
// "Pay with your wallet" on a tool page (src/wallet-pay.js,
// assets/js/wallet-pay.js) in real Chromium, with a fake browser wallet whose
// key is made here, against a paid-mode boot whose facilitator, chain and
// model are local stubs. Nothing is paid and nothing leaves this machine.
//   - off by default, and never on a page whose resend is not answered from
//     the first answer, a free tool's page or a FREE_MODE server;
//   - card first: the card button stands above the wallet's and is the
//     primary one, and the page says a wallet is not needed;
//   - price, network, token and receiver are shown before anything is signed,
//     and what is signed is that one transfer, no more;
//   - no wallet, another network, too little USDC, a declined signature, a
//     free or refused input: nothing signed is sent, nothing charged;
//   - presses while a payment is out never make a second one, in this tab or
//     another;
//   - a page closed after paying gets its answer with the same payment;
//   - a failed call says what happened to the money: uncharged, or charged
//     first and retried with the same payment;
//   - two tabs whose approvals are both open send one payment;
//   - input changed after the price was read is never paid for unseen;
//   - "not charged" and "Paid" only on this server's own word;
//   - a refused region or wallet is not sent to the card;
//   - an unfinished payment too old to answer is not sent again, and other
//     tools' old ones are removed;
//   - not on a tool too slow for the CDN, or one that takes a secret;
//   - no policy violation, no request to another host, fits a phone.
// WALLET_PAY_SHOTS=<dir> also writes screenshots.
//
//   node scripts/test-wallet-pay.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyTypedData } from "viem";
import { bootPaidWires, sleep } from "./lib/paid-wires-rig.js";
import { waitUntil } from "./lib/wait-until.js";
import { walletPayOn, walletPayFields, secretField } from "../src/wallet-pay.js";
import { cdnSyncMaxSeconds } from "../src/cdn-sync-window.js";
import { SETTLE_FIRST_TEXT } from "../src/settle-first-copy.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const SHOTS = String(process.env.WALLET_PAY_SHOTS || "").trim();
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const KEY = "a402-wallet-pay:v1-chat-nano";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const SLUG = "v1-chat-nano", PATH = `/tools/${SLUG}`;
const TYPES = { TransferWithAuthorization: ["from:address", "to:address", "value:uint256", "validAfter:uint256", "validBefore:uint256", "nonce:bytes32"].map((x) => { const [name, type] = x.split(":"); return { name, type }; }) };

// ---- the switch ----
for (const [v, want] of [[undefined, false], ["", false], ["off", false], ["true", false], ["on", true], [" ON ", true]]) ok(walletPayOn({ WALLET_PAY_BUTTON: v }) === want, `WALLET_PAY_BUTTON=${JSON.stringify(v)} reads ${want ? "on" : "off"}`);
{
  const f = walletPayFields({ discovery: { input: { a: "x", list: [1] }, inputSchema: { required: ["a"], properties: { a: { type: "string" }, n: { type: ["number", "null"] }, u: { type: ["string", "array"] }, list: { type: "array" }, stream: { type: "boolean" } } } } });
  ok(JSON.stringify(f.map((x) => [x.key, x.type, !!x.required])) === '[["a","string",true],["list","json",false],["n","number",false],["u","json",false]]', "fields: types read from the schema, stream never offered");
}

for (const k of ["password", "totpSecret", "totpCode", "secret", "apiKey", "api_key", "privateKey", "accessToken", "client_secret", "passphrase", "sessionCookie"]) ok(secretField(k), `an input named ${k} is read as a secret`);
for (const k of ["token", "tokenId", "tokenA", "max_tokens", "maxTokens", "pageKey", "ticker", "tokens", "keyword", "author", "topic", "stop", "compass"]) ok(!secretField(k), `an input named ${k} is not`);

const signingKey = Buffer.from(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" })).toString("base64");
const env = { RECEIPT_SIGNING_KEY: signingKey, RECEIPT_SIGNING_KEY_ID: "wallet-pay", RECEIPT_RETIRED_KEYS: "", CREDITS_SALES: "on", MCP_OAUTH: "on", WALLET_PAY_BUTTON: "on" };
let rig = await bootPaidWires({ label: "wallet-pay-off", env: { ...env, WALLET_PAY_BUTTON: "" } });
try {
  const html = await (await fetch(`${rig.url}${PATH}`)).text();
  ok(!/data-wallet-pay|wallet-pay\.js|class="wp|with your wallet/.test(html), "switch unset: the page carries no control, script or style of it");
} finally { await rig.stop(); }

rig = await bootPaidWires({ label: "wallet-pay", env });
const browser = await chromium.launch();
const answers = (text) => { rig.st.llmStatus = 200; rig.st.llmContent = () => text; };
const settles = [];
rig.st.settleAnswer = async ({ j }) => { settles.push(j.paymentPayload); return null; };

/** A page with the fake wallet. `w` steers it; w.asked lists what the page asked. */
async function open({ width = 1280, account = privateKeyToAccount(generatePrivateKey()), wallet = {}, ctx = null, touch = false, installed = true, dark = false, path = PATH } = {}) {
  const context = ctx || await browser.newContext({ viewport: { width, height: 900 }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2, colorScheme: dark ? "dark" : "light" });
  const page = await context.newPage();
  const w = { chain: 8453, balance: 5_000_000n, decline: null, canSwitch: true, signDelayMs: 0, asked: [], typed: [], ...wallet };
  const csp = [], outside = [], sent = [];
  page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) csp.push(m.text()); });
  page.on("request", (r) => { const u = r.url(); if (/^https?:/.test(u) && !u.startsWith(rig.url)) outside.push(u); if (/\/(v1|api)\/(?!pow)/.test(r.url()) && r.url().startsWith(rig.url) && (r.method() === "POST" || r.url().includes("/api/weather"))) sent.push(r.headers()["payment-signature"] || null); });
  await page.exposeFunction("__fakeWallet", async (method, params) => {
    w.asked.push(method);
    if (w.decline === method) return { error: { code: 4001, message: "User rejected the request." } };
    if (method === "eth_requestAccounts") return { result: [account.address] };
    if (method === "eth_accounts") return { result: [w.active || account.address] };
    if (method === "eth_chainId") return { result: "0x" + w.chain.toString(16) };
    if (method === "wallet_switchEthereumChain") { if (!w.canSwitch) return { error: { code: 4902, message: "Unrecognized chain" } }; w.chain = Number(params[0].chainId); return { result: null }; }
    if (method === "eth_call") return w.balance == null ? { error: { code: -32603, message: "no answer" } } : { result: "0x" + w.balance.toString(16).padStart(64, "0") };
    if (method === "eth_signTypedData_v4") {
      const t = JSON.parse(params[1]); w.typed.push(t);
      if (w.signDelayMs) await sleep(w.signDelayMs);
      if (w.gate) await w.gate;
      return { result: await account.signTypedData({ domain: t.domain, types: TYPES, primaryType: t.primaryType, message: t.message }) };
    }
    return { error: { code: 4200, message: `unsupported ${method}` } };
  });
  if (installed) await page.addInitScript(() => {
    const provider = { request: async ({ method, params }) => { const r = await window.__fakeWallet(method, params); if (r.error) throw Object.assign(new Error(r.error.message), r.error); return r.result; } };
    const say = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info: { uuid: "fake-1", name: "Test Wallet", icon: "", rdns: "test" }, provider }) }));
    window.addEventListener("eip6963:requestProvider", say); say();
  });
  await page.goto(`${rig.url}${path}`, { waitUntil: "load" });
  const $ = (n) => page.locator(`[data-wp-${n}]`);
  const status = async (re, timeout = 20_000) => { await $("status").filter({ hasText: re }).waitFor({ timeout }).catch(() => {}); return (await $("status").textContent()).replace(/\u2060/g, "").trim(); }; // the site's script keeps an address on one line with word joiners
  const quote = async () => { await $("start").click(); await $("confirm").waitFor({ state: "visible", timeout: 15_000 }); };
  return { page, context, w, account, $, status, quote, csp, outside, sent, out: () => $("out").locator("pre").textContent(), shot: async (name) => { if (SHOTS) await page.locator("[data-wallet-pay]").screenshot({ path: join(SHOTS, `${name}.png`) }); } };
}

try {
  // ---- where it is offered ----
  const page = async (slug) => (await fetch(`${rig.url}/tools/${slug}`)).text();
  const html = await page(SLUG);
  const wp = html.slice(html.indexOf("data-wallet-pay"), html.indexOf("</section>", html.indexOf("data-wallet-pay")));
  ok(wp.indexOf('class="btn btn-primary" href="/credits">Pay by card') > 0 && wp.indexOf("Pay by card") < wp.indexOf("with your wallet</button>"), "card first: the primary button is the card, above the wallet's");
  ok(!/btn-primary/.test(wp.slice(wp.indexOf("with your wallet</button>") - 200)) && /No wallet needed/.test(wp), "the wallet buttons are secondary, and the page says a wallet is not needed");
  ok(wp.includes(SETTLE_FIRST_TEXT) && wp.includes('href="/terms#refunds"'), "the public refund sentence stands before the signature, with its link");
  ok(!/https?:\/\//.test(wp.replace(/https?:\/\/[^"&]*(?=[^<]*&quot;)/g, "")), "the control names no other host");
  for (const slug of ["hash", "memory-write", "memory-read"]) ok(!/data-wallet-pay/.test(await page(slug)), `${slug}: not offered (free in the page, or bound to a wallet's identity)`);

  {
    // Every listed tool's page: none that is too slow for the CDN or takes a secret.
    const doc = await (await fetch(`${rig.url}/api/pricing`)).json();
    const list = doc.tools || doc.endpoints || Object.values(doc).find(Array.isArray);
    const bad = []; let offered = 0; const slow = new Set();
    for (const t of list) {
      const slug = t.slug || t.name, max = Number((JSON.stringify(t).match(/"maxSeconds":(\d+)/) || [])[1]) || 0;
      if (max > cdnSyncMaxSeconds()) slow.add(slug);
      const m = /data-wallet-pay="([^"]*)"/.exec(await page(slug));
      if (!m) continue;
      offered++;
      const fields = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")).fields;
      if (slow.has(slug) || fields.some((f) => secretField(f.key))) bad.push(slug);
    }
    ok(offered > 300 && slow.size >= 20 && !bad.length, `no tool too slow for the CDN (${slow.size}) or taking a secret offers it, ${offered} others do (${bad.join(" ")})`);
    for (const slug of ["skill-user-onboarding", "captcha-verify", "v1-videos", "research"]) ok(!/data-wallet-pay/.test(await page(slug)), `${slug}: not offered`);
  }

  // ---- the whole path, desktop and phone ----
  for (const [name, o] of [["desktop", {}], ["phone", { width: 375, touch: true }]]) {
    answers("paid hello");
    const s = await open(o);
    const n = settles.length;
    await s.shot(`${name}-1-start`);
    await s.quote();
    const facts = (await s.$("confirm").textContent()).replace(/\s+/g, " ");
    const amount = (await s.$("amount").textContent()).trim();
    ok(/^\d+\.\d{2,6} USDC$/.test(amount) && facts.includes("Base") && facts.includes(USDC), `${name}: price, network and token are shown first (${amount})`);
    ok(s.w.asked.length === 0 && s.sent.length === 1 && s.sent[0] === null, `${name}: the wallet is not asked for anything before the price is shown`);
    ok((await s.page.evaluate(() => document.activeElement?.textContent)) === "Check this payment", `${name}: focus moves to the payment to check`);
    await s.shot(`${name}-2-check`);
    await s.$("sign").click();
    const st = await s.status(/^Paid/);
    ok(st.startsWith(`Paid ${amount}. The answer is below. Transaction 0x`), `${name}: the status names what was paid (${st.slice(0, 60)})`);
    ok((await s.out()).includes("paid hello"), `${name}: the answer is on the page`);
    await s.shot(`${name}-3-answer`);
    const t = s.w.typed[0], p = settles[n];
    ok(s.w.typed.length === 1 && settles.length === n + 1, `${name}: one signature, one settlement`);
    ok(t.primaryType === "TransferWithAuthorization" && t.domain.chainId === 8453 && t.domain.verifyingContract === USDC && t.domain.name === "USD Coin" && t.message.value === p.accepted.amount && t.message.to === p.accepted.payTo && Number(t.message.validBefore) - Date.now() / 1000 <= 301, `${name}: it signs one transfer of the exact amount to the quoted receiver, valid for minutes`);
    ok(!s.w.asked.some((m) => /sendTransaction|approve|permit/i.test(m)), `${name}: no approval and no transaction is asked for`);
    ok(await verifyTypedData({ address: s.account.address, domain: t.domain, types: TYPES, primaryType: t.primaryType, message: { ...t.message, value: BigInt(t.message.value), validAfter: BigInt(t.message.validAfter), validBefore: BigInt(t.message.validBefore) }, signature: p.payload.signature }), `${name}: the signature that reached settlement is the wallet's over those terms`);
    ok(/Copy or save your answer now\. It goes when you reload or leave/.test(await s.$("keep").textContent()) && await s.$("keep").isVisible() && await s.$("out").locator("button").first().isVisible(), `${name}: beside the answer it says to copy it before leaving, with a copy button`);
    const jws = (await s.$("receipt").locator("pre").textContent()).trim();
    const check = await (await fetch(`${rig.url}/api/receipts/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ receipt: jws }) })).json();
    ok(await s.$("receipt").isVisible() && check.valid === true && await s.$("receipt").locator('a[href="/guides/verify-signed-receipts"]').count() === 1, `${name}: the signed receipt is on the page, checks out, and says how to check it (${check.valid})`);
    ok(await s.page.evaluate(() => !localStorage.getItem("a402-wallet-pay:v1-chat-nano")), `${name}: nothing is kept once the answer is read`);
    ok(!(await s.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), `${name}: no sideways scroll`);
    ok(s.csp.length === 0 && s.outside.length === 0, `${name}: no policy violation and no other host (${[...s.csp, ...s.outside].join("; ")})`);
    await s.context.close();
  }

  // ---- your own input is what is sent ----
  {
    let seen = null; rig.st.llmContent = (j) => { seen = j; return "own"; };
    const s = await open();
    const box = s.page.locator('[data-wp-fields] [name="messages"]');
    await box.fill('[{"role":"user","content":"my own question"}]');
    await s.quote(); await s.$("sign").click(); await s.status(/^Paid/);
    ok(JSON.stringify(seen).includes("my own question"), "the person's own input is what the tool runs on");
    await box.fill("[{");
    const n = s.sent.length;
    await s.$("start").click();
    ok(/not valid JSON\. Nothing was charged/.test(await s.status(/JSON/)) && s.sent.length === n && await box.getAttribute("aria-invalid") === "true", "bad input is named at its field and nothing is sent");
    await box.fill("[]");
    const n2 = settles.length;
    await s.quote(); await s.$("sign").click();
    ok(/The tool refused this input\. You were not charged/.test(await s.status(/refused this input/)) && settles.length === n2, "input the tool refuses once it runs is not charged");
    await s.context.close();
  }

  {
    const s = await open({ path: "/tools/weather-current" });
    for (const k of ["lat", "lon", "place"]) await s.page.locator(`[data-wp-fields] [name="${k}"]`).evaluate((el) => { el.value = ""; });
    await s.page.locator('[data-wp-fields] [name="lat"]').fill("999");
    await s.$("start").click();
    const st = await s.status(/Nothing was charged/);
    ok(/Nothing was charged/.test(st) && !(await s.$("confirm").isVisible()) && !s.w.asked.length, `input refused before the price: ${st.slice(0, 100)}`);
    await s.context.close();
  }

  // ---- nothing signed is sent ----
  const none = async (label, o, re, { before = null } = {}) => {
    const s = await open(o), n = settles.length;
    await s.$("start").click();
    if (o.installed !== false) { await s.$("confirm").waitFor({ state: "visible" }); if (before) await before(s); await s.$("sign").click(); }
    const st = await s.status(re);
    ok(re.test(st) && /[Nn]othing was charged|No browser wallet/.test(st) && settles.length === n && s.sent.every((x) => x === null), `${label}: ${st.slice(0, 110)}`);
    return s;
  };
  {
    let s = await none("no wallet", { installed: false }, /No browser wallet was found\. You do not need a wallet: you can pay by card instead/);
    ok(s.sent.length === 0, "no wallet: not even a price is read"); await s.shot("desktop-4-no-wallet"); await s.context.close();
    s = await none("declined signature", { wallet: { decline: "eth_signTypedData_v4" } }, /You declined in your wallet/);
    s.w.decline = null; answers("second try"); await s.$("sign").click();
    ok(/^Paid/.test(await s.status(/^Paid/)), "after declining, the same quote can be signed"); await s.context.close();
    s = await none("declined connection", { wallet: { decline: "eth_requestAccounts" } }, /You declined in your wallet/); await s.context.close();
    s = await none("too little USDC", { wallet: { balance: 100n } }, /This wallet holds 0\.0001 USDC on Base, and the call costs/);
    ok(!s.w.asked.includes("eth_signTypedData_v4"), "too little USDC: no signature is asked for"); await s.shot("desktop-5-too-little"); await s.context.close();
    s = await none("network switch declined", { wallet: { chain: 1, decline: "wallet_switchEthereumChain" } }, /stayed on another network/); await s.context.close();
    s = await none("wallet without Base", { wallet: { chain: 1, canSwitch: false } }, /Add the Base network/); await s.context.close();
  }
  {
    answers("switched"); const s = await open({ wallet: { chain: 1 } });
    await s.quote(); await s.$("sign").click();
    ok(/^Paid/.test(await s.status(/^Paid/)) && s.w.asked.indexOf("wallet_switchEthereumChain") < s.w.asked.indexOf("eth_signTypedData_v4") && s.w.chain === 8453, "another network: the switch to Base is asked for before the signature, then the call is paid"); await s.context.close();
  }

  // ---- one press, one payment ----
  {
    answers("once"); const s = await open({ wallet: { signDelayMs: 300 } }), n = settles.length;
    await s.quote();
    await s.page.evaluate(() => { const b = document.querySelector("[data-wp-sign]"); for (let i = 0; i < 6; i++) b.click(); b.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    await s.page.evaluate(() => { for (let i = 0; i < 3; i++) document.querySelector("[data-wp-form]").requestSubmit(); });
    await s.status(/^Paid/); await sleep(400);
    ok(s.w.typed.length === 1 && settles.length === n + 1 && s.sent.filter(Boolean).length === 1, `six presses and a double click: one signature, one paid request, one settlement (${s.w.typed.length}, ${s.sent.filter(Boolean).length}, ${settles.length - n})`);
    await s.context.close();
  }

  // ---- the page closes after paying ----
  for (const when of ["settles", "runs"]) {
    answers("kept for you");
    const settling = rig.st.settleDelayMs;
    if (when === "settles") rig.st.settleDelayMs = 2500; else rig.st.llmDelayMs = 2500;
    const s = await open(), n = settles.length;
    await s.page.locator('[data-wp-fields] [name="messages"]').fill('[{"role":"user","content":"paid for this"}]');
    await s.quote(); await s.$("sign").click();
    await s.status(/Calling the tool/);
    if (when === "settles") await waitUntil(() => settles.length !== n);
    await sleep(500);
    await s.page.close();
    const s2 = await open({ ctx: s.context, account: s.account });
    ok(/has no answer on this page yet/.test(await s2.status(/no answer/)) && !(await s2.$("start").isVisible()), `closed while it ${when}, reopened: the page says a payment is out and offers no second one`);
    { const f = s2.page.locator('[data-wp-fields] [name="messages"]'); ok((await f.inputValue()).includes("paid for this") && !(await f.isEditable()) && await s2.$("for").isVisible(), `closed while it ${when}, reopened: the fields show the input that was paid for, locked`); }
    await s2.shot(`desktop-6-reopened-${when}`);
    await s2.$("again").click();
    const st = await s2.status(/^Paid|no answer to fetch/, 30_000); await sleep(400);
    const nonces = settles.slice(n).map((p) => p.payload.authorization.nonce);
    if (when === "settles") ok(/^Paid/.test(st) && (await s2.out()).includes("kept for you") && nonces.length === 1 && s2.w.typed.length === 0, `closed while it settles: the same payment fetches the answer, settled once, no new signature (${st.slice(0, 60)})`);
    else ok(/no answer to fetch\. A call that stops before its payment settles is not charged\. If your wallet shows the payment went out, look its transaction up at \S+\/refunds/.test(st) && nonces.length === 0 && s2.w.typed.length === 0 && await s2.$("start").isVisible(), `closed while it runs: nothing was settled, and the page says so (${st.slice(0, 80)})`);
    rig.st.settleDelayMs = settling; rig.st.llmDelayMs = 0; await s.context.close();
  }

  // ---- another tab ----
  {
    answers("tabs"); rig.st.llmDelayMs = 1500;
    const s = await open(), b = await open({ ctx: s.context, account: s.account });
    await b.quote(); await s.quote(); await s.$("sign").click(); await s.status(/Calling the tool/);
    await b.$("sign").click();
    ok(/already on its way in another tab/.test(await b.status(/another tab/)) && b.w.typed.length === 0, "another tab of the same tool signs nothing while a payment is out");
    await s.status(/^Paid/); rig.st.llmDelayMs = 0; await s.context.close();
  }

  // Two tabs, both approvals open before either is given.
  for (const [name, o] of [["at the same moment", {}], ["the second after the first was answered", { late: true }]]) {
    answers("two tabs");
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const n = settles.length, go = [];
    const tab = () => open({ ctx, wallet: { gate: new Promise((res) => go.push(res)) } });
    const s = await tab(), b = await tab();
    await s.quote(); await b.quote();
    await s.$("sign").click(); await b.$("sign").click();
    await waitUntil(() => s.w.typed.length >= 1 && b.w.typed.length >= 1);
    go[0](); if (o.late) { await s.status(/^Paid/); await sleep(200); } go[1]();
    const said = [await s.status(/^Paid|Another tab/), await b.status(/^Paid|Another tab/)]; await sleep(500);
    ok(s.w.typed.length === 1 && b.w.typed.length === 1 && settles.length === n + 1 && [...s.sent, ...b.sent].filter(Boolean).length === 1, `two tabs, both approved, ${name}: one paid request, one settlement (${settles.length - n})`);
    ok(said.filter((x) => /^Paid/.test(x)).length === 1 && said.filter((x) => /Another tab sent a payment .* so this one was not sent and is not charged/.test(x)).length === 1, `two tabs, ${name}: the other tab says its payment was not sent`);
    await ctx.close();
  }
  // Without what keeps two tabs to one payment, no wallet is offered.
  for (const [what, broken] of [["without locks", () => Object.defineProperty(Navigator.prototype, "locks", { get: () => undefined })], ["whose storage refuses writes", () => { Storage.prototype.setItem = () => { throw new DOMException("no", "QuotaExceededError"); }; }]]) {
    const ctx = await browser.newContext(); await ctx.addInitScript(broken);
    const s = await open({ ctx }), card = s.page.locator('[data-wallet-pay] a[href="/credits"]');
    ok(!(await s.$("start").isVisible()) && !(await s.$("intro").isVisible()) && await card.isVisible(), `a browser ${what}: no wallet button, and the card button stays`); await ctx.close();
  }
  // The lock fails: before the signature nothing is signed, after it nothing is sent.
  for (const [when, okFirst] of [["before the signature", 0], ["after the signature", 1]]) {
    const ctx = await browser.newContext();
    await ctx.addInitScript((n) => { const real = LockManager.prototype.request; LockManager.prototype.request = function (...a) { return n-- > 0 ? real.apply(this, a) : Promise.reject(new Error("lock")); }; }, okFirst);
    const s = await open({ ctx }), n = settles.length; await s.quote(); await s.$("sign").click();
    const st = await s.status(/could not check/);
    ok(/could not check for other open tabs.*[Nn]othing was charged/.test(st) && s.w.typed.length === okFirst && settles.length === n && !s.sent.some(Boolean), `a lock error ${when}: refused (${st})`); await ctx.close();
  }
  {
    const s = await open(), n = settles.length; await s.quote();
    await s.page.evaluate((k) => { const set = Storage.prototype.setItem; Storage.prototype.setItem = function (a, b) { if (a === k) throw new DOMException("full", "QuotaExceededError"); return set.call(this, a, b); }; }, KEY);
    await s.$("sign").click(); const st = await s.status(/could not keep/);
    ok(/could not keep a record of the payment, so it was not sent\. Nothing was charged/.test(st) && settles.length === n && !s.sent.some(Boolean), "a payment the browser cannot remember is not sent"); await s.context.close();
  }
  {
    // The lock is held with no record to read.
    answers("free again"); const s = await open(), b = await open({ ctx: s.context }), n = settles.length;
    await b.page.evaluate((k) => new Promise((res) => { navigator.locks.request(k, () => { res(); return new Promise(() => {}); }); }), KEY);
    await s.quote(); await s.$("sign").click(); const st = await s.status(/Another tab/);
    ok(st === "Another tab of this tool still has a call open. Close that tab or wait for its answer, then try again. Nothing was signed and nothing was charged." && !s.w.typed.length && settles.length === n, "another tab holds the lock: no signature is asked for");
    await b.page.close(); await s.$("sign").click();
    ok(/^Paid/.test(await s.status(/^Paid/)) && settles.length === n + 1, "that tab closed: the call can be paid"); await s.context.close();
  }
  {
    // A tab that ends its own payment leaves another tab's record alone.
    answers("mine"); const s = await open();
    await s.quote();
    let held = null; const reached = new Promise((res) => { s.page.route("**/v1/**", async (r) => { if (r.request().headers()["payment-signature"]) { await new Promise((go) => { held = go; res(); }); } await r.continue(); }); });
    await s.$("sign").click(); await reached;
    const other = { at: Date.now(), until: Date.now() + 200_000, amount: "3000", url: "/v1/x", method: "POST", body: "{}", header: "another" };
    await s.page.evaluate(([k, v]) => localStorage.setItem(k, v), [KEY, JSON.stringify(other)]);
    held(); await s.status(/^Paid/);
    ok(await s.page.evaluate((k) => JSON.parse(localStorage.getItem(k))?.header, KEY) === "another", "a finished payment removes its own record only"); await s.context.close();
  }

  // ---- input changed after the price was read ----
  {
    const seen = []; rig.st.llmContent = (j) => { seen.push(JSON.stringify(j)); return "edited"; };
    const s = await open(), box = s.page.locator('[data-wp-fields] [name="messages"]'), n = settles.length;
    const text = (t) => `[{"role":"user","content":"${t}"}]`;
    await box.fill(text("FIRST")); await s.quote(); await box.fill(text("SECOND"));
    ok(/Your input changed/.test(await s.status(/Your input changed/)) && !(await s.$("confirm").isVisible()) && await s.$("start").isVisible(), "input edited after the price: the payment box closes");
    await s.quote();
    await box.evaluate((el, t) => { el.value = t; }, text("THIRD")); // changed with no event
    await s.$("sign").click();
    ok(/Your input changed after the price was read/.test(await s.status(/changed after/)) && !s.w.asked.length, "input changed unseen: compared again before the wallet opens");
    let go; s.w.gate = new Promise((res) => { go = res; });
    await s.quote(); await s.$("sign").click();
    await waitUntil(() => s.w.typed.length > 0);
    await box.fill(text("FOURTH")); go();
    ok(/nothing was sent and nothing was charged/.test(await s.status(/changed after/)) && settles.length === n && !s.sent.some(Boolean), "input edited while the wallet is open: the signature is not sent");
    s.w.gate = null; await s.quote(); await s.$("sign").click(); await s.status(/^Paid/);
    ok(settles.length === n + 1 && seen.length === 1 && seen[0].includes("FOURTH"), "then the price is read again and the new input is what runs"); await s.context.close();
  }

  // ---- the wallet changes account ----
  {
    const s = await open({ wallet: { active: privateKeyToAccount(generatePrivateKey()).address } }), n = settles.length;
    await s.quote(); await s.$("sign").click();
    ok(/changed to another account .* the payment was not sent\. Nothing was charged/.test(await s.status(/another account/)) && settles.length === n && !s.sent.some(Boolean), "the wallet moved to another account while approving: nothing is sent"); await s.context.close();
  }

  // ---- what this server did not say ----
  /** Answer the paid request with `answer`, after letting it through when `run`. */
  const paidAnswer = async (s, answer, { times = 1, run = false } = {}) => s.page.route("**/v1/**", async (r) => {
    if (!r.request().headers()["payment-signature"] || times-- <= 0) return r.continue();
    if (run) await r.fetch();
    await r.fulfill({ contentType: "application/json", ...answer });
  });
  for (const [what, answer] of [["a JSON 524 from a proxy", { status: 524, body: '{"title":"A timeout occurred","status":524}' }], ["a 403 page from a proxy", { status: 403, contentType: "text/html", body: "<h1>Blocked</h1>" }], ["a 500 page", { status: 500, contentType: "text/html; charset=utf-8", body: "<!DOCTYPE html><pre>Internal Server Error</pre>" }]]) {
    answers("behind the proxy"); const s = await open(), n = settles.length;
    await s.quote(); await paidAnswer(s, answer, { run: true }); await s.$("sign").click();
    const st = await s.status(/cannot say whether|not charged/);
    ok(st.includes(`HTTP ${answer.status}`) && !/connection was lost/.test(st) && !(await s.page.evaluate(() => document.querySelector("#wp-h").closest("section").innerText)).includes("<"), `${what}: said as the server's failure, with no markup shown (${st})`);
    ok(/cannot say whether/.test(st) && !/not charged/.test(st) && !(await s.$("start").isVisible()), `${what}: the result is unknown, and it never says not charged`);
    await s.$("again").click(); await s.status(/^Paid/);
    ok((await s.out()).includes("behind the proxy") && settles.length === n + 1, `${what}: the same payment fetches the answer, settled once`); await s.context.close();
  }
  {
    const s = await open();
    await s.quote(); await paidAnswer(s, { status: 500, body: '{"error":"Upstream error (HTTP 500)","errorCode":"upstream_error"}' }); await s.$("sign").click();
    ok(/The call failed\. You were not charged/.test(await s.status(/The call failed|cannot say/)), "this server's own failure, by its errorCode: not charged"); await s.context.close();
  }
  for (const [what, headers, want] of [
    ["no receipt", {}, /^The server reported no charge for this call\. The answer is below\.$/],
    ["a failed receipt", { "payment-response": Buffer.from('{"success":false}').toString("base64") }, /^The server reported no charge for this call/],
    ["a replay", { "x-idempotent-replay": "true" }, /^Paid 0\.\d+ USDC\. The answer is below\.$/],
  ]) {
    const s = await open(); await s.quote(); await paidAnswer(s, { status: 200, headers, body: '{"a":1}' }); await s.$("sign").click();
    const st = await s.status(/The answer is below/); ok(want.test(st), `an answer with ${what}: ${st}`); await s.context.close();
  }
  for (const [what, answer] of [["region", { status: 451, body: '{"error":"This service is not available in your region.","reason":"unavailable_in_region","charged":false}' }], ["wallet", { status: 403, body: '{"error":"This server does not accept this payment.","reason":"payer-not-accepted","charged":false}' }], ["wallet at settlement", { status: 402, body: '{"error":"Payment refused","reason":"settlement-compliance-refused","charged":false}' }]]) {
    const s = await open(); await s.quote(); await paidAnswer(s, answer); await s.$("sign").click();
    const st = await s.status(/not accepted/); ok(/You were not charged/.test(st) && !/card/i.test(st), `a refused ${what} is not pointed to the card (${st})`); await s.context.close();
  }
  {
    const s = await open();
    await s.page.route("**/v1/**", (r) => r.fulfill({ status: 451, contentType: "application/json", body: '{"error":"This service is not available in your region.","reason":"unavailable_in_region","charged":false}' }));
    await s.$("start").click();
    const st = await s.status(/region/); ok(/^The server did not take this call: This service is not available in your region\. Nothing was charged\.$/.test(st), `a region refused at the price: not called bad input, not sent to the card (${st})`); await s.context.close();
  }

  // ---- a saved payment too old to answer ----
  {
    const s = await open(), old = Date.now() - 11 * 60_000, K = "a402-wallet-pay:";
    const rec = (at, more = {}) => JSON.stringify({ at, until: at + 300_000, amount: "3000", url: "/v1/chat/completions", method: "POST", body: "{}", header: "x", ...more });
    const put = (o) => s.page.evaluate((x) => { for (const [k, v] of Object.entries(x)) localStorage.setItem(k, v); }, o);
    await put({ [K + "old-tool"]: rec(old), [K + "live-tool"]: rec(Date.now()), [K + "charged-tool"]: rec(old, { charged: true }), [K + "broken-tool"]: "{", [K + "sent-tool:sent"]: JSON.stringify({ at: old, id: "a" }), unrelated: "kept", [KEY]: rec(old) });
    await s.page.reload(); let st = await s.status(/too late/);
    ok(/too late to fetch it\. If your wallet shows the payment went out, look its transaction up at \S+\/refunds, or write to us from \S+\/support\.$/.test(st) && !/owed/.test(st) && await s.$("start").isVisible() && !s.sent.length, `an expired payment is not sent again, and no refund is promised (${st.slice(-120)})`);
    const left = await s.page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("a402-wallet-pay:") || k === "unrelated").sort());
    ok(JSON.stringify(left) === JSON.stringify([K + "charged-tool", K + "live-tool", "unrelated"]), `other tools' expired payments are removed, live and charged ones kept (${left})`);
    // Open while it expires: the button says so instead of sending.
    await put({ [KEY]: rec(Date.now()) }); await s.page.reload(); await s.status(/no answer on this page yet/);
    await s.page.evaluate(() => { const now = Date.now; Date.now = () => now() + 11 * 60_000; });
    await s.$("again").click(); st = await s.status(/too late/);
    ok(/too late to fetch it/.test(st) && !s.sent.length, "one that expires while the page is open is not sent either"); await s.context.close();
  }

  // ---- the connection drops ----
  {
    answers("after the drop"); const s = await open(), n = settles.length;
    await s.quote();
    let cut = 1;
    await s.page.route("**/v1/**", async (r) => { if (r.request().headers()["payment-signature"] && cut-- > 0) { await r.fetch(); await r.abort("connectionreset"); } else await r.continue(); });
    await s.$("sign").click();
    const st = await s.status(/connection was lost/);
    ok(/cannot say whether/.test(st) && !(await s.$("forget").isVisible()) && !(await s.$("start").isVisible()), "connection lost: it says it cannot tell yet, and offers no new payment");
    await s.$("again").click(); await s.status(/^Paid/); await sleep(300);
    ok((await s.out()).includes("after the drop") && settles.length === n + 1 && s.w.typed.length === 1, "connection lost: the same payment fetches the answer, settled once"); await s.context.close();
  }

  // ---- the call fails, unpaid ----
  {
    rig.st.llmStatus = 500; const s = await open();
    await s.quote(); await s.$("sign").click();
    const st = await s.status(/The call failed/, 60_000);
    const charged = settles.some((p) => p.payload.authorization.from === s.account.address);
    ok(charged ? /was taken/.test(st) : /You were not charged/.test(st), `a failed call says what happened to the money (settled: ${charged}): ${st.slice(0, 120)}`);
    await s.shot("desktop-7-failed");
    answers("works now"); await s.$("again").click();
    ok(/^Paid/.test(await s.status(/^Paid/)) && s.w.typed.length === 1 && settles.filter((p) => p.payload.authorization.from === s.account.address).length === 1, "tried again with the same payment: answered, one signature, one settlement"); await s.context.close();
  }
  // ---- an uncharged failure: the input being retried is shown, or start over ----
  {
    const seen = []; rig.st.llmStatus = 200; rig.st.llmContent = (j) => { seen.push(JSON.stringify(j)); return "retried"; };
    const text = (t) => `[{"role":"user","content":"${t}"}]`;
    const s = await open(), box = s.page.locator('[data-wp-fields] [name="messages"]'), n = settles.length;
    await box.fill(text("OLD")); await s.quote();
    await paidAnswer(s, { status: 503, body: '{"error":"upstream busy","tool":"v1-chat-nano","errorCode":"unavailable","charged":false}' }, { times: 2 });
    await s.$("sign").click(); const st = await s.status(/The call failed/);
    ok(/not charged\. Try again with the same payment for the input shown, or start over/.test(st) && !(await box.isEditable()) && (await box.inputValue()).includes("OLD") && await s.$("for").isVisible(), `an uncharged failure: the input being retried stays shown and cannot be changed under the payment (${st})`);
    ok((await s.$("forget").textContent()) === "Start over" && await s.$("forget").isVisible(), "and Start over is offered");
    await s.shot("desktop-10-uncharged");
    await s.page.reload(); const back = await s.status(/not charged/);
    ok(/failed\. You were not charged/.test(back) && (await box.inputValue()).includes("OLD") && await s.$("forget").isVisible(), `the same after a reload (${back.slice(0, 80)})`);
    await s.$("forget").click(); const over = await s.status(/Nothing was charged/);
    ok(await s.$("start").isVisible() && await box.isEditable() && !(await s.$("again").isVisible()) && await s.page.evaluate((k) => localStorage.getItem(k) === null, KEY), `Start over: the input opens again and the unused payment is dropped (${over})`);
    await box.fill(text("NEW")); await s.quote(); await s.$("sign").click(); await s.status(/The call failed/);
    await s.$("again").click(); await s.status(/^Paid/);
    ok(seen.length === 1 && seen[0].includes("NEW") && !seen[0].includes("OLD") && settles.length === n + 1, `then the new input is what runs and is paid for, once (${seen.length} runs, ${settles.length - n} settled)`);
    ok(await box.isEditable() && !(await s.$("for").isVisible()), "and the fields open again once it is answered"); await s.context.close();
  }
  {
    // A resend whose first copy's outcome is not known never offers a new start:
    // a proxy's page, or the host's edge in a shape of its own.
    const edge = (code) => ({ status: code, contentType: "application/json", body: JSON.stringify({ status: "error", code, message: "Application failed to respond" }) });
    for (const answer of [{ status: 502, contentType: "text/html", body: "<h1>Bad gateway</h1>" }, edge(502), edge(404)]) {
      const s = await open(); await s.quote();
      await paidAnswer(s, answer); await s.$("sign").click();
      await s.status(/cannot say whether/);
      ok(!(await s.$("forget").isVisible()) && !(await s.$("start").isVisible()), `an unknown outcome offers no Start over (${answer.status}, ${answer.contentType})`); await s.context.close();
    }
  }
  // ---- the payment is refused at settlement ----
  {
    answers("never shown"); const s = await open(); rig.fund({ id: `evm:${s.account.address.toLowerCase()}` }, 0n);
    await s.quote(); await s.$("sign").click();
    const st = await s.status(/not accepted/);
    ok(/You were not charged/.test(st) && !(await s.out()).includes("never shown") && await s.$("start").isVisible(), `a payment refused at settlement: ${st.slice(0, 90)}`); await s.context.close();
  }
  await rig.stop();

  // ---- a call paid before it runs, and failed ----
  rig = await bootPaidWires({ label: "wallet-pay-first", env: { ...env, GATEWAY_SETTLE_FIRST: "always" } });
  settles.length = 0; rig.st.settleAnswer = async ({ j }) => { settles.push(j.paymentPayload); return null; };
  {
    rig.st.llmStatus = 500; const s = await open();
    await s.quote(); await s.$("sign").click();
    const st = await s.status(/The call failed/, 60_000);
    ok(settles.length === 1 && /The call failed after .* was taken\. Try again with the same payment at no further charge/.test(st), `paid first, then failed: the page says the money was taken and is owed (${st.slice(0, 90)})`);
    await s.shot("desktop-8-charged-failed");
    ok(!(await s.$("start").isVisible()), "paid first, then failed: the way on is the same payment, not a new one");
    // The free retry outlives the ten minutes an ordinary answer is kept, across a closed page.
    await s.page.evaluate((k) => { const p = JSON.parse(localStorage.getItem(k)); p.at -= 11 * 60_000; p.until -= 11 * 60_000; localStorage.setItem(k, JSON.stringify(p)); }, KEY);
    await s.page.reload();
    ok(/failed after .* was taken\. Try again with the same payment at no further charge/.test(await s.status(/was taken/)), "paid first, then failed, reopened later: the free retry is still offered");
    answers("second run"); await s.$("again").click();
    ok(/^Paid/.test(await s.status(/^Paid/)) && (await s.out()).includes("second run") && settles.length === 1, "paid first, then failed: the retry is free and answers"); await s.context.close();
  }
  {
    settles.length = 0; rig.st.llmStatus = 500; const s = await open();
    await s.quote(); await s.$("sign").click(); await s.status(/was taken/, 60_000);
    ok(await s.$("forget").isVisible() && !(await s.$("start").isVisible()), "paid first, then failed: a second button stops and removes it");
    await s.shot("desktop-9-stop");
    await s.page.reload(); await s.status(/was taken/); await s.$("forget").click();
    const st = await s.status(/Removed/);
    ok(/^Removed from this browser.* The amount is owed back to you and refunded after review\.$/.test(st) && await s.page.evaluate((k) => localStorage.getItem(k) === null, KEY) && !(await s.$("again").isVisible()) && !(await s.$("forget").isVisible()), `pressed after a reload: the record is gone, and the page still says the refund is owed (${st})`);
    answers("a new one"); await s.quote(); await s.$("sign").click();
    ok(/^Paid/.test(await s.status(/^Paid/)) && (await s.out()).includes("a new one") && settles.length === 2, "then a new payment works"); await s.context.close();
  }
} catch (e) {
  ok(false, `unexpected: ${e?.stack || e}`);
} finally {
  await browser.close();
  await rig.stop().catch((e) => ok(false, String(e?.message || e)));
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
