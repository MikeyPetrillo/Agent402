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
//   - no policy violation, no request to another host, fits a phone;
//   - one "Run it here" block: beside the credits form the wallet's button
//     joins its row and uses its fields, and the wallet's choices open on a
//     press;
//   - the wallet chooser with no, one and three announced wallets, and a wallet
//     that is not an EVM one is never listed;
//   - "Pay from" lists what the call's own 402 takes and this script can sign
//     (never a Permit2, batched or other-domain accept, or a network with a
//     settle path of its own), shows the balance the wallet answers for, and
//     the kept payment carries its network;
//   - the wallet and network last paid from are the only new things kept.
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
import { walletPayOn, walletPayFields, secretField, walletPayRails, walletPayHtml, WALLET_PAY_NETWORKS } from "../src/wallet-pay.js";
import { SETTLE_DEADLINE_NETWORKS } from "../src/settle-deadlines.js";
import { EVM_TOKEN_DOMAINS } from "../src/evm-usdc-domain.js";
import { RAILS, GATED_RAILS } from "../src/rails.js";
import { cdnSyncMaxSeconds } from "../src/cdn-sync-window.js";
import { SETTLE_FIRST_TEXT } from "../src/settle-first-copy.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const SHOTS = String(process.env.WALLET_PAY_SHOTS || "").trim();
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const KEY = "a402-wallet-pay:v1-chat-nano", LAST = "a402-wallet-last";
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

// ---- what "Pay from" can list ----
{
  const tool = { slug: "t", method: "GET", path: "/api/t", route: "GET /api/t", discovery: { input: { a: "x" } } };
  const rows = walletPayRails(tool), nets = rows.map((r) => r.network);
  ok(nets.join() === "eip155:8453,eip155:137,eip155:42161,eip155:143,eip155:42220" && rows.every((r) => r.symbol === "USDC" && r.decimals === 6), `Pay from: Base first, then the tool's other rails settled the way Base is (${rows.map((r) => r.name).join(", ")})`);
  const deadline = new Set(Object.values(SETTLE_DEADLINE_NETWORKS));
  ok(WALLET_PAY_NETWORKS.every((n) => deadline.has(n) && n !== "eip155:56") && [...RAILS, ...GATED_RAILS].filter((r) => /^(Robinhood Chain|Arc|Ink|BNB Chain|Solana|Stellar|Algorand)$/.test(r.name)).length === 7 && [...RAILS, ...GATED_RAILS].filter((r) => /^(Robinhood Chain|Arc|Ink|BNB Chain|Solana|Stellar|Algorand)$/.test(r.name)).every((r) => !WALLET_PAY_NETWORKS.includes(r.caip2)), "Pay from: only networks with a settle deadline; never Robinhood Chain, Arc, Ink, BNB Chain or a network that is not EVM");
  ok(rows.every((r) => { const d = EVM_TOKEN_DOMAINS.find((x) => x.network === r.network && x.asset === r.asset); return d && d.symbol === "USDC" && d.name === r.domain.name && d.version === r.domain.version && r.chainId === Number(r.network.slice(7)); }), "Pay from: each row signs under the token's own domain as read from its chain");
  ok(walletPayRails({ ...tool, onlyNetworks: ["eip155:8453", "eip155:4663"] }).map((r) => r.network).join() === "eip155:8453", "Pay from: a tool that takes fewer networks lists fewer");
  const was = process.env.WALLET_PAY_BUTTON; process.env.WALLET_PAY_BUTTON = "on";
  const own = walletPayHtml(tool, { price: "$0.01" }), joined = walletPayHtml(tool, { price: "$0.01", embed: true });
  if (was === undefined) delete process.env.WALLET_PAY_BUTTON; else process.env.WALLET_PAY_BUTTON = was;
  ok(/<h2[^>]*>Run it here<\/h2>/.test(own) && /<summary>What you ask the tool<\/summary>/.test(own) && own.indexOf("What you ask the tool") < own.indexOf("data-wp-start") && own.indexOf("data-wp-start") < own.indexOf("Pay with a wallet") && /data-wp-panel hidden/.test(own), "alone: the inputs stand under their own heading, and the wallet's choices under theirs, closed until the button is pressed");
  ok(joined.startsWith("<div") && !/<h2|data-wp-fields|<form/.test(joined) && /data-wp-panel hidden/.test(joined) && /&quot;embed&quot;:true/.test(joined) && /&quot;fields&quot;:\[\]/.test(joined), "beside the credits form: no second heading, form or set of fields");
  for (const [label, html] of [["alone", own], ["joined", joined]]) ok(/<label for="wp-wallet">Wallet<\/label><select id="wp-wallet"[^>]*aria-describedby="wp-wallet-help"/.test(html) && /<label for="wp-from">Pay from<\/label><select id="wp-from"/.test(html) && /role="group" aria-labelledby="wp-pay-h"/.test(html), `${label}: both choices are labelled selects in a named group`);
}

const signingKey = Buffer.from(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" })).toString("base64");
const env = { RECEIPT_SIGNING_KEY: signingKey, RECEIPT_SIGNING_KEY_ID: "wallet-pay", RECEIPT_RETIRED_KEYS: "", CREDITS_SALES: "on", MCP_OAUTH: "on", WALLET_PAY_BUTTON: "on" };
/** The page's "Run it here" section on credits. */
const runBlock = (html) => { const a = html.indexOf('<section class="cx"'); return a < 0 ? "" : html.slice(a, html.indexOf("</section>", a) + 10); };
let offBlock = "";
let rig = await bootPaidWires({ label: "wallet-pay-off", env: { ...env, WALLET_PAY_BUTTON: "" } });
try {
  const html = await (await fetch(`${rig.url}${PATH}`)).text();
  ok(!/data-wallet-pay|wallet-pay\.js|class="wp|with your wallet/.test(html), "switch unset: the page carries no control, script or style of it");
  offBlock = runBlock(await (await fetch(`${rig.url}/tools/weather-current`)).text());
} finally { await rig.stop(); }

rig = await bootPaidWires({ label: "wallet-pay", env });
const browser = await chromium.launch();
const answers = (text) => { rig.st.llmStatus = 200; rig.st.llmContent = () => text; };
const settles = [];
rig.st.settleAnswer = async ({ j }) => { settles.push(j.paymentPayload); return null; };

/** A page with the fake wallet. `w` steers it; w.asked lists what the page asked. */
const POLYGON = "eip155:137", POLYGON_USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
/** The 402's accepts with more beside its Base one: Polygon's plain accept at
 *  its own price, and every kind this page must not offer. */
const moreAccepts = (list) => {
  const b = list.find((x) => x.scheme === "exact" && x.network === "eip155:8453");
  const usdc = (network) => EVM_TOKEN_DOMAINS.find((x) => x.network === network && x.symbol === "USDC");
  const on = (network, more = {}) => ({ ...b, network, asset: usdc(network)?.asset || b.asset, extra: { name: usdc(network)?.name || "USDC", version: "2" }, ...more });
  return [
    ...list,
    { ...on(POLYGON), scheme: "upto" },
    on(POLYGON, { asset: POLYGON_USDC, amount: String(Number(b.amount) + 1000) }),
    on("eip155:42161", { extra: { name: "USDC", version: "2" } }), // not the token's own domain name
    on("eip155:143", { extra: { name: "GatewayWalletBatched", version: "1", verifyingContract: "0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE" } }),
    on("eip155:42220", { extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" } }),
    on("eip155:4663", { asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", extra: { name: "Global Dollar", version: "1" } }),
    on("eip155:5042", { asset: "0x3600000000000000000000000000000000000000" }),
    on("eip155:57073", { asset: "0x2D270e6886d130D724215A266106e6832161EAEd" }),
  ];
};
async function open({ width = 1280, account = privateKeyToAccount(generatePrivateKey()), wallet = {}, ctx = null, touch = false, installed = true, dark = false, path = PATH, wallets = ["Test Wallet"], other = false, multi = false } = {}) {
  const context = ctx || await browser.newContext({ viewport: { width, height: 900 }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2, colorScheme: dark ? "dark" : "light" });
  const page = await context.newPage();
  const w = { chain: 8453, balance: 5_000_000n, decline: null, canSwitch: true, signDelayMs: 0, asked: [], typed: [], used: [], paid: [], ...wallet };
  // multi: the call's 402 takes more than Base, and a payment on another
  // network is answered here (the stub server settles Base alone).
  if (multi) await context.route("**/v1/**", async (r) => {
    const header = r.request().headers()["payment-signature"];
    try {
      if (!header) {
        const res = await r.fetch(), h = res.headers();
        if (res.status() !== 402 || !h["payment-required"]) return await r.fulfill({ response: res });
        const doc = JSON.parse(Buffer.from(h["payment-required"], "base64").toString());
        doc.accepts = moreAccepts(doc.accepts);
        return await r.fulfill({ response: res, headers: { ...h, "payment-required": Buffer.from(JSON.stringify(doc)).toString("base64") } });
      }
      if (JSON.parse(Buffer.from(header, "base64").toString()).accepted.network === "eip155:8453") return await r.continue();
      w.paid.push(header);
      if (w.hold) await w.hold;
      await r.fulfill({ status: 200, contentType: "application/json", headers: { "payment-response": Buffer.from(JSON.stringify({ success: true, transaction: "0x" + "ab".repeat(32), network: POLYGON })).toString("base64") }, body: '{"paid":"on another network"}' });
    } catch { /* the page closed */ }
  });
  const csp = [], outside = [], sent = [];
  page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) csp.push(m.text()); });
  page.on("request", (r) => { const u = r.url(); if (/^https?:/.test(u) && !u.startsWith(rig.url)) outside.push(u); if (/\/(v1|api)\/(?!pow)/.test(r.url()) && r.url().startsWith(rig.url) && (r.method() === "POST" || r.url().includes("/api/weather"))) sent.push(r.headers()["payment-signature"] || null); });
  await page.exposeFunction("__fakeWallet", async (method, params, name) => {
    w.asked.push(method); w.used.push(name);
    if (w.decline === method) return { error: { code: 4001, message: "User rejected the request." } };
    if (method === "eth_requestAccounts") return { result: [account.address] };
    if (method === "eth_accounts") return { result: [w.active || account.address] };
    if (method === "eth_chainId") return { result: "0x" + w.chain.toString(16) };
    if (method === "wallet_switchEthereumChain") { if (!w.canSwitch) return { error: { code: 4902, message: "Unrecognized chain" } }; w.chain = Number(params[0].chainId); return { result: null }; }
    if (method === "eth_call") { const b = w.balanceOn?.[w.chain] ?? w.balance; return b == null ? { error: { code: -32603, message: "no answer" } } : { result: "0x" + b.toString(16).padStart(64, "0") }; }
    if (method === "eth_signTypedData_v4") {
      const t = JSON.parse(params[1]); w.typed.push(t);
      if (w.signDelayMs) await sleep(w.signDelayMs);
      if (w.gate) await w.gate;
      return { result: await account.signTypedData({ domain: t.domain, types: TYPES, primaryType: t.primaryType, message: t.message }) };
    }
    return { error: { code: 4200, message: `unsupported ${method}` } };
  });
  if (installed) await page.addInitScript((names) => {
    const all = names.map((name, i) => ({ info: { uuid: "fake-" + i, name, icon: "", rdns: "test." + name.toLowerCase().replace(/\W+/g, "") }, provider: { request: async ({ method, params }) => { const r = await window.__fakeWallet(method, params, name); if (r.error) throw Object.assign(new Error(r.error.message), r.error); return r.result; } } }));
    const say = () => all.forEach((d) => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze(d) })));
    window.addEventListener("eip6963:requestProvider", say); say();
  }, wallets);
  // A wallet for another kind of network: its own global, and an announcement with no EVM interface.
  if (other) await page.addInitScript(() => {
    window.solana = { isConnected: false, connect: async () => ({}), signTransaction: async () => ({}) };
    const say = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info: { uuid: "other-1", name: "Other Network Wallet", icon: "", rdns: "test.other" }, provider: { connect: async () => ({}) } }) }));
    window.addEventListener("eip6963:requestProvider", say); say();
  });
  await page.goto(`${rig.url}${path}`, { waitUntil: "load" });
  const $ = (n) => page.locator(`[data-wp-${n}]`);
  const status = async (re, timeout = 20_000) => { await $("status").filter({ hasText: re }).waitFor({ timeout }).catch(() => {}); return (await $("status").textContent()).replace(/\u2060/g, "").trim(); }; // the site's script keeps an address on one line with word joiners
  // The payment to check, as a browser that has not paid from this wallet and network before shows it.
  const quote = async () => { await page.evaluate((k) => localStorage.removeItem(k), LAST); await $("start").click(); await $("confirm").waitFor({ state: "visible", timeout: 15_000 }); await $("sign").isEnabled() || await page.waitForFunction(() => !document.querySelector("[data-wp-sign]").disabled); };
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
    ok(s.w.asked.join() === "eth_requestAccounts,eth_chainId,eth_call" && s.sent.length === 1 && s.sent[0] === null, `${name}: before the payment is shown the price is read unpaid, and the wallet is asked only for its address, network and balance (${s.w.asked})`);
    ok((await s.$("sum").textContent()) === `You pay ${amount} on Base.` && /USDC on Base \(holds 5\.00\)/.test(await s.$("from").locator("option:checked").textContent()), `${name}: one line says what is paid and from where, and the choice shows the wallet's balance (${await s.$("sum").textContent()})`);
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
    for (const k of ["lat", "lon", "place"]) await s.page.locator(`#run-with-credits .cx-field [name="${k}"]`).evaluate((el) => { el.value = ""; });
    await s.page.locator('#run-with-credits .cx-field [name="lat"]').fill("999");
    await s.$("start").click();
    const st = await s.status(/Nothing was charged/);
    ok(/Nothing was charged/.test(st) && !(await s.$("confirm").isVisible()) && !s.w.asked.length, `input refused before the price: ${st.slice(0, 100)}`);
    await s.context.close();
  }

  // ---- nothing signed is sent ----
  const none = async (label, o, re, { before = null, confirm = true } = {}) => {
    const s = await open(o), n = settles.length;
    await s.$("start").click();
    if (confirm) { await s.$("confirm").waitFor({ state: "visible" }); await s.page.waitForFunction(() => !document.querySelector("[data-wp-sign]").disabled); if (before) await before(s); await s.$("sign").click(); }
    const st = await s.status(re);
    ok(re.test(st) && /[Nn]othing was charged|No browser wallet/.test(st) && settles.length === n && s.sent.every((x) => x === null), `${label}: ${st.slice(0, 110)}`);
    return s;
  };
  {
    let s = await none("no wallet", { installed: false }, /No browser wallet was found\. Nothing was charged\. You do not need a wallet: you can pay by card instead\. On a phone, open this page in the browser inside your wallet app\.$/, { confirm: false });
    ok(s.sent.length === 0, "no wallet: not even a price is read"); await s.shot("desktop-4-no-wallet"); await s.context.close();
    s = await none("declined signature", { wallet: { decline: "eth_signTypedData_v4" } }, /^You declined in your wallet\. Nothing was charged\. Press the button to try again\.$/);
    await s.$("cancel").click(); ok(await s.status(/Canceled/) === "Canceled. Nothing was charged.", "canceled: said so"); await s.quote();
    s.w.decline = null; answers("second try"); await s.$("sign").click();
    ok(/^Paid/.test(await s.status(/^Paid/)), "after declining, the same quote can be signed"); await s.context.close();
    s = await none("declined connection", { wallet: { decline: "eth_requestAccounts" } }, /You declined in your wallet/, { confirm: false }); await s.context.close();
    s = await none("too little USDC", { wallet: { balance: 100n } }, /This wallet holds 0\.0001 USDC on Base, and the call costs/, { confirm: false });
    ok(!s.w.asked.includes("eth_signTypedData_v4"), "too little USDC: no signature is asked for"); await s.shot("desktop-5-too-little"); await s.context.close();
    s = await none("network switch declined", { wallet: { chain: 1, decline: "wallet_switchEthereumChain" } }, /stayed on another network/); await s.context.close();
    s = await none("wallet without Base", { wallet: { chain: 1, canSwitch: false } }, /Add the Base network/); await s.context.close();
  }
  {
    answers("switched"); const s = await open({ wallet: { chain: 1 } });
    await s.quote(); await s.$("sign").click();
    ok(/^Paid/.test(await s.status(/^Paid/)) && s.w.asked.indexOf("wallet_switchEthereumChain") < s.w.asked.indexOf("eth_signTypedData_v4") && s.w.chain === 8453, "another network: the switch to Base is asked for before the signature, then the call is paid"); await s.context.close();
  }

  // ---- the wallet chooser ----
  const options = (s, n) => s.$(n).locator("option").allTextContents();
  {
    // None: said plainly, with what works and that the card needs none.
    const s = await open({ installed: false }); await s.$("start").click(); await s.status(/No browser wallet/);
    const help = await s.$("wallet-help").textContent();
    ok((await options(s, "wallet")).join() === "No wallet found" && await s.$("wallet").isDisabled() && help === "No wallet extension was found in this browser. Use a browser wallet extension that holds USDC on one of the networks under Pay from. On a phone, open this page in the browser inside your wallet app. Paying by card needs no wallet." && await s.$("wallet-help").isVisible(), `no wallet: the chooser says so, with what works (${help})`);
    await s.context.close();
  }
  {
    // A wallet that is not an EVM one is never offered for a payment it cannot sign.
    const s = await open({ installed: false, other: true }); await s.$("start").click();
    ok(/No browser wallet was found/.test(await s.status(/No browser wallet/)) && (await options(s, "wallet")).join() === "No wallet found" && s.sent.length === 0, "a wallet with no EVM interface is not listed, and nothing is read or asked");
    await s.context.close();
    const s2 = await open({ other: true }); await s2.quote();
    ok((await options(s2, "wallet")).join() === "Test Wallet", "beside an EVM wallet it is still not listed"); await s2.context.close();
  }
  {
    // One: no choice to make.
    const s = await open(); await s.quote();
    ok((await options(s, "wallet")).join() === "Test Wallet" && await s.$("wallet").inputValue() === "0" && /^Wallet not listed\? Use a browser wallet extension that holds USDC on one of the networks under Pay from\. Turn it on for this site, then reload\. Paying by card needs no wallet\.$/.test(await s.$("wallet-help").textContent()), "one wallet: it is chosen already, and the line under it says what to do when yours is not listed");
    await s.context.close();
  }
  {
    // Three: each by its announced name, in a native select the keyboard reaches; the choice is made once.
    answers("chosen"); const s = await open({ wallets: ["Alpha", "Beta", "Gamma"] }), n = settles.length;
    ok(!(await s.$("panel").isVisible()), "three wallets: the choices stay closed until the wallet button is pressed");
    await s.$("start").click();
    const st = await s.status(/Choose the wallet/);
    ok(st === "Choose the wallet to pay with under Wallet, then press the button again. Nothing was charged." && (await options(s, "wallet")).join() === "Choose a wallet,Alpha,Beta,Gamma" && s.sent.length === 0 && !s.w.asked.length, `three wallets: each is listed by its own name, none is asked and no price is read before one is chosen (${await options(s, "wallet")})`);
    ok(await s.page.evaluate(() => document.activeElement?.id) === "wp-wallet" && await s.page.evaluate(() => { const l = document.querySelector('label[for="wp-wallet"]'); return l && l.textContent; }) === "Wallet", "three wallets: focus is on the labelled chooser");
    await s.$("wallet").selectOption({ label: "Beta" });
    ok(await s.$("wallet").locator("option:checked").textContent() === "Beta" && /^Press the button to pay with Beta\. Nothing was signed\.$/.test(await s.status(/Beta/)) && !s.w.asked.length, "three wallets: choosing one asks no wallet for anything, and says what to press");
    await s.$("start").click(); await s.$("confirm").waitFor({ state: "visible" }); await s.page.waitForFunction(() => !document.querySelector("[data-wp-sign]").disabled);
    await s.$("sign").click(); await s.status(/^Paid/);
    ok(settles.length === n + 1 && s.w.used.length > 3 && s.w.used.every((x) => x === "Beta"), `three wallets: only the chosen one is asked and pays (${[...new Set(s.w.used)]})`);
    // What the browser now remembers, and nothing more.
    const kept = await s.page.evaluate((k) => JSON.parse(localStorage.getItem(k)), LAST);
    ok(Object.keys(kept).sort().join() === "at,network,wallet" && kept.wallet === "test.beta" && kept.network === "eip155:8453" && Math.abs(Date.now() - kept.at) < 60_000 && await s.page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("a402-wallet") && !k.startsWith("a402-wallet-pay:")).join()) === LAST, `after a payment the browser keeps the wallet's announced id, the network and the time, under one key (${JSON.stringify(kept)})`);
    // The next purchase: press, approve in the wallet, done.
    answers("again"); await s.page.reload();
    const typed = s.w.typed.length; await s.$("start").click();
    const st2 = await s.status(/^Paid/);
    ok(/^Paid/.test(st2) && s.w.typed.length === typed + 1 && settles.length === n + 2 && s.w.used.every((x) => x === "Beta") && (await s.out()).includes("again"), `a second purchase needs one press and the wallet's approval: the wallet and network last used are chosen (${st2.slice(0, 40)})`);
    // Declined in the wallet on that short path: nothing sent, and the payment to check stays.
    s.w.decline = "eth_signTypedData_v4"; await s.$("start").click();
    ok(/^You declined in your wallet\. Nothing was charged\. Press the button to try again\.$/.test(await s.status(/declined/)) && settles.length === n + 2 && await s.$("confirm").isVisible(), "declined on the short path: nothing is sent, and the payment to check is on the page");
    // Remembered for 90 days, then removed.
    await s.page.evaluate((k) => { const v = JSON.parse(localStorage.getItem(k)); v.at -= 91 * 24 * 3600 * 1000; localStorage.setItem(k, JSON.stringify(v)); }, LAST);
    await s.page.reload(); await s.$("start").click(); await s.status(/Choose the wallet/);
    ok(await s.page.evaluate((k) => localStorage.getItem(k), LAST) === null, "what it remembers is removed once it is 90 days old");
    await s.context.close();
  }

  // ---- Pay from: what the call's own 402 takes ----
  {
    answers("on base"); const s = await open({ multi: true }); await s.quote();
    const opts = await options(s, "from");
    ok(opts.join("|") === "USDC on Base (holds 5.00)|USDC on Polygon" && await s.$("from").inputValue() === "eip155:8453", `several accepts: only what can be signed as a plain transfer is offered, Base chosen as before (${opts.join("|")})`);
    ok(await s.$("from-help").textContent() === "A balance is shown for the network your wallet is on now. Another is read once your wallet switches to it." && await s.$("from-help").isVisible() && /^You pay 0\.003 USDC on Base\.$/.test(await s.$("sum").textContent()), "several accepts: the line under the choice says why one balance is shown");
    // Untouched, it pays on Base exactly as before.
    const n = settles.length; await s.$("sign").click(); await s.status(/^Paid/);
    ok(settles.length === n + 1 && s.w.typed[0].domain.chainId === 8453 && !s.w.asked.includes("wallet_switchEthereumChain") && !s.w.paid.length, "several accepts, choice untouched: the payment is the Base one"); await s.context.close();
  }
  {
    const s = await open({ multi: true }); await s.quote();
    await s.$("from").selectOption(POLYGON);
    const sum = await s.$("sum").textContent(), facts = (await s.$("confirm").textContent()).replace(/\s+/g, " ");
    ok(sum === "You pay 0.004 USDC on Polygon." && await s.$("net").textContent() === "Polygon" && await s.$("sym").textContent() === "USDC" && facts.includes(POLYGON_USDC) && /Sign and pay 0\.004 USDC/.test(facts) && (await s.status(/now reads/)) === "The payment to check now reads 0.004 USDC on Polygon. Nothing was signed.", `another network chosen: the summary line and the payment to check follow it (${sum})`);
    await s.$("sign").click(); const st = await s.status(/^Paid/);
    const t = s.w.typed[0], p = s.w.paid.length ? JSON.parse(Buffer.from(s.w.paid[0], "base64").toString()) : {};
    ok(st === `Paid 0.004 USDC. The answer is below. Transaction 0x${"ab".repeat(32)}` && s.w.asked.indexOf("wallet_switchEthereumChain") > 0 && s.w.asked.indexOf("wallet_switchEthereumChain") < s.w.asked.indexOf("eth_signTypedData_v4") && s.w.chain === 137, `Polygon: the switch is asked for before the signature (${st.slice(0, 30)})`);
    ok(t && t.domain.chainId === 137 && t.domain.verifyingContract === POLYGON_USDC && t.domain.name === "USD Coin" && t.domain.version === "2" && t.message.value === "4000" && p.accepted?.network === POLYGON && p.accepted?.amount === "4000" && p.accepted?.scheme === "exact" && s.w.paid.length === 1, "Polygon: one transfer of that accept's amount, signed under the token's own domain on that network");
    ok(t && await verifyTypedData({ address: s.account.address, domain: t.domain, types: TYPES, primaryType: t.primaryType, message: { ...t.message, value: BigInt(t.message.value), validAfter: BigInt(t.message.validAfter), validBefore: BigInt(t.message.validBefore) }, signature: p.payload.signature }), "Polygon: the payment sent carries the wallet's signature over those terms");
    ok(await s.page.evaluate((k) => JSON.parse(localStorage.getItem(k)).network, LAST) === POLYGON && s.outside.length === 0 && s.csp.length === 0, "Polygon: remembered as the network last paid from, and no other host was called");
    await s.context.close();
  }
  for (const [label, wallet, re] of [["declined", { decline: "wallet_switchEthereumChain" }, /^Your wallet stayed on another network, so nothing was signed and nothing was charged\. This payment is made on Polygon\.$/], ["not known to the wallet", { canSwitch: false }, /^Your wallet could not switch to Polygon\. Add the Polygon network in your wallet, then try again\. Nothing was charged\.$/]]) {
    const s = await open({ multi: true, wallet }), n = settles.length; await s.quote();
    await s.$("from").selectOption(POLYGON); await s.$("sign").click();
    const st = await s.status(/Polygon/);
    ok(re.test(st) && !s.w.typed.length && !s.w.paid.length && settles.length === n && s.sent.every((x) => x === null), `the switch to Polygon ${label}: ${st}`); await s.context.close();
  }
  {
    // The wallet is already on a network the call takes, and holds enough there: no switch to approve.
    const s = await open({ multi: true, wallet: { chain: 137 } }); await s.quote();
    ok(await s.$("from").inputValue() === POLYGON && (await options(s, "from")).join("|") === "USDC on Base|USDC on Polygon (holds 5.00)" && await s.$("sum").textContent() === "You pay 0.004 USDC on Polygon.", "a wallet on Polygon that holds enough there: Polygon is chosen for it");
    await s.$("sign").click(); await s.status(/^Paid/);
    ok(!s.w.asked.includes("wallet_switchEthereumChain") && s.w.paid.length === 1, "and it pays with no network switch"); await s.context.close();
  }
  {
    // Too little on the network it is on: that row is greyed with the reason, and the next is chosen.
    const s = await open({ multi: true, wallet: { balanceOn: { 8453: 100n, 137: 100n } } }); await s.quote();
    const opts = await options(s, "from");
    ok(opts.join("|") === "USDC on Base (holds 0.0001, too little)|USDC on Polygon" && await s.$("from").locator("option").first().isDisabled() && await s.$("from").inputValue() === POLYGON, `too little on Base: its row says so and cannot be chosen, and the next row is chosen (${opts.join("|")})`);
    await s.$("sign").click();
    let st = await s.status(/This wallet holds/);
    ok(st === "This wallet holds 0.0001 USDC on Polygon, and the call costs 0.004. Nothing was signed and nothing was charged. You do not need a wallet: you can pay by card instead." && !s.w.typed.length && await s.$("start").isVisible(), `too little there as well, read once the wallet is on it: ${st}`);
    await s.$("start").click(); st = await s.status(/too little/);
    ok(st === "This wallet holds too little USDC on each network this call takes. Nothing was signed and nothing was charged. You do not need a wallet: you can pay by card instead." && !s.w.typed.length && !s.w.paid.length && (await s.$("from").locator("option:disabled").count()) === 2, `none holds enough: one line, with the card (${st})`);
    await s.context.close();
  }
  {
    // The person's own pick cannot pay: the move to another network is said, and
    // the payment is checked again even where the wallet and network were paid from before.
    const s = await open({ multi: true, wallet: { balanceOn: { 8453: 5_000_000n, 137: 100n } } }); await s.quote();
    await s.$("from").selectOption(POLYGON); await s.$("sign").click(); await s.status(/This wallet holds 0\.0001 USDC on Polygon/);
    await s.page.evaluate((k) => localStorage.setItem(k, JSON.stringify({ wallet: "test.testwallet", network: "eip155:8453", at: Date.now() })), LAST);
    await s.$("start").click(); await s.$("confirm").waitFor({ state: "visible" });
    const st = await s.status(/cannot be paid from/); await sleep(400);
    ok(st === "This call cannot be paid from USDC on Polygon. It now reads USDC on Base. Nothing was signed." && await s.$("confirm").isVisible() && await s.$("sign").isEnabled() && !s.w.typed.length && await s.$("from").inputValue() === "eip155:8453" && await s.$("sum").textContent() === "You pay 0.003 USDC on Base.", `moved off the person's pick: said, and nothing is signed until they check it (${st})`);
    // The same wallet and network with no pick of their own in the way: straight to the approval.
    await s.$("cancel").click(); await s.$("start").click();
    ok(/^Paid 0\.003 USDC/.test(await s.status(/^Paid/)) && s.w.typed.length === 1, "with no pick in the way, the wallet and network last paid from go straight to the approval");
    await s.context.close();
  }
  {
    // What the browser remembers is written just before a payment is sent, and removed by a page opened after 90 days.
    const s = await open({ wallet: { decline: "eth_signTypedData_v4" } }); await s.quote(); await s.$("sign").click(); await s.status(/declined/);
    ok(await s.page.evaluate((k) => localStorage.getItem(k), LAST) === null, "a payment that was not sent leaves no wallet or network remembered");
    await s.page.evaluate((k) => localStorage.setItem(k, JSON.stringify({ wallet: "test.testwallet", network: "eip155:8453", at: Date.now() - 91 * 24 * 3600 * 1000 })), LAST);
    await s.page.reload(); await s.$("start").waitFor();
    ok(await s.page.evaluate((k) => localStorage.getItem(k), LAST) === null, "one past 90 days is removed when a page with the button opens, with nothing pressed");
    await s.context.close();
  }
  {
    // The kept payment carries its network: a closed page shows it and sends the same payment.
    let go; const s = await open({ multi: true, wallet: { hold: new Promise((res) => { go = res; }) } });
    await s.quote(); await s.$("from").selectOption(POLYGON); await s.$("sign").click();
    await s.status(/Calling the tool/); await waitUntil(() => s.w.paid.length === 1);
    const rec = await s.page.evaluate((k) => JSON.parse(localStorage.getItem(k)), KEY);
    ok(Object.keys(rec).sort().join() === "amount,at,body,header,method,seen,until,url" && JSON.parse(Buffer.from(rec.header, "base64").toString()).accepted.network === POLYGON && rec.header === s.w.paid[0], `the kept record has the fields it always had, and its signed payment names the network (${Object.keys(rec).sort()})`);
    await s.page.close(); go();
    const s2 = await open({ ctx: s.context, account: s.account, multi: false });
    const st = await s2.status(/no answer on this page yet/);
    ok(/^A payment of 0\.004 USDC signed here at .* has no answer on this page yet/.test(st) && await s2.$("from").inputValue() === POLYGON && await s2.$("from").isDisabled() && await s2.$("wallet").isDisabled() && await s2.$("sum").textContent() === "This payment: 0.004 USDC on Polygon." && await s2.$("sum").isVisible(), `reopened: the payment's own network and amount are shown, fixed (${st.slice(0, 60)})`);
    await s2.$("again").click(); const done = await s2.status(/^Paid/);
    ok(/^Paid 0\.004 USDC\./.test(done) && s.w.paid.length === 2 && s.w.paid[1] === s.w.paid[0] && !s2.w.typed.length && await s2.page.evaluate((k) => localStorage.getItem(k) === null, KEY), `reopened: the same payment is sent again, with no new signature, and the record goes (${done.slice(0, 30)})`);
    await s.context.close();
  }

  // ---- one block beside the credits form ----
  {
    const html = await page("weather-current"), block = runBlock(html);
    ok(block.includes('id="pay-here"') && html.split("data-wallet-pay=").length === 2 && html.indexOf('id="pay-here"') < html.indexOf("Example request") && /Example request/.test(html) && /Watch a call get paid/.test(html), "beside the credits form: the wallet's control is inside Run it here, once, above the developer material, which stays");
    ok(block.replace(/\s*<div class="wp" id="pay-here"[\s\S]*<\/div>\s*(?=<\/section>)/, "\n") === offBlock && offBlock.length > 100, "with the switch off the block is the credits block as it was");
    for (const width of [360, 1280]) {
      const s = await open({ path: "/tools/weather-current", width, touch: width < 600 });
      const got = await s.page.evaluate(() => { const b = document.querySelector("#run-with-credits"); return { fields: document.querySelectorAll('[name="lat"]').length, row: [...b.querySelectorAll(".cx-row .btn")].map((x) => x.textContent.replace(/\$[\d.]+/, "$").trim()), heads: [...b.querySelectorAll(".cx-box > h3")].map((x) => x.textContent), inside: !!b.querySelector("form.cx-box [data-wallet-pay]"), own: document.querySelectorAll("[data-wp-fields], [data-wp-form]").length, filled: b.querySelector('[name="lat"]').value !== "" || b.querySelector('[name="place"]')?.value !== "" }; });
      ok(got.fields === 1 && got.own === 0 && got.inside && got.row.join("|") === "Run with my credits for $|Pay $ with your wallet" && got.heads.join("|") === "What you ask the tool|How you pay" && got.filled, `${width} px: one set of fields with its example filled in, the credits button first and the wallet's beside it (${got.row.join("|")}; ${got.heads.join("|")})`);
      ok(!(await s.$("panel").isVisible()) && await s.page.locator("#run-with-credits .btn-primary").count() === 1 && !(await s.$("start").evaluate((b) => b.classList.contains("btn-primary"))), `${width} px: the wallet's choices are closed, and the credits button is the primary one`);
      await s.shot(`joined-${width}-1-start`);
      await s.quote();
      const amount = (await s.$("amount").textContent()).trim();
      ok(await s.$("panel").isVisible() && await s.$("sum").textContent() === `You pay ${amount} on Base.` && await s.page.evaluate(() => !!document.querySelector("#run-with-credits [data-wp-confirm]")), `${width} px: pressed with nothing typed, the payment to check opens inside the block (${amount})`);
      await s.shot(`joined-${width}-2-check`);
      await s.page.route("**/api/weather**", async (r) => { if (!r.request().headers()["payment-signature"]) return r.continue(); await r.fulfill({ status: 200, contentType: "application/json", headers: { "x-idempotent-replay": "true" }, body: '{"temperature":"mild"}' }); });
      await s.$("sign").click(); const st = await s.status(/^Paid/);
      ok(st === `Paid ${amount}. The answer is below.` && await s.page.evaluate(() => { const o = document.querySelector("#run-with-credits [data-wp-out] pre"); return !!o && o.textContent.includes("mild") && o.offsetParent !== null; }), `${width} px: the answer is shown in the same block (${st})`);
      ok(!(await s.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)) && s.csp.length === 0 && s.outside.length === 0, `${width} px: no sideways scroll, no policy violation and no other host`);
      await s.shot(`joined-${width}-3-answer`);
      await s.context.close();
    }
    // The paid input is shown in the one set of fields, locked, after a closed page.
    const s = await open({ path: "/tools/weather-current" });
    await s.page.locator('#run-with-credits [name="lat"]').fill("12.5");
    await s.quote();
    let held = null; const reached = new Promise((res) => { s.page.route("**/api/weather**", async (r) => { if (r.request().headers()["payment-signature"]) { await new Promise((goOn) => { held = goOn; res(); }); } await r.continue().catch(() => {}); }); });
    await s.$("sign").click(); await reached; await s.page.close(); held();
    const s2 = await open({ ctx: s.context, account: s.account, path: "/tools/weather-current" });
    await s2.status(/no answer on this page yet|too late|failed/);
    const f = s2.page.locator('#run-with-credits [name="lat"]');
    ok(await f.inputValue() === "12.5" && !(await f.isEditable()) && await s2.$("for").isVisible() && !(await s2.$("start").isVisible()) && await s2.page.locator("#run-with-credits .btn-primary").isVisible(), "beside the credits form, reopened: the fields show the input that was paid for, locked, and no second wallet payment is offered");
    await s.context.close();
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
    const asked = s.w.asked.length;
    await s.$("sign").click();
    ok(/Your input changed after the price was read/.test(await s.status(/changed after/)) && s.w.asked.length === asked, "input changed unseen: compared again before the wallet is asked to sign");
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
    const st = await s.status(/not accepted/); ok(st === "The payment was not accepted. You were not charged." && !/card/i.test(st), `a refused ${what} is not pointed to the card, or to another wallet (${st})`); await s.context.close();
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
    ok(/too late to fetch it\. We cannot tell here whether you were charged\. If your wallet shows the payment went out, look its transaction up at \S+\/refunds, or write to us from \S+\/support\.$/.test(st) && !/owed/.test(st) && await s.$("start").isVisible() && !s.sent.length, `an expired payment is not sent again, and no refund is promised (${st.slice(-120)})`);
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
    ok(/^The payment was not accepted\. You were not charged\. Try again, or choose another wallet\./.test(st) && !(await s.out()).includes("never shown") && await s.$("start").isVisible(), `a payment refused at settlement: ${st.slice(0, 90)}`); await s.context.close();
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
