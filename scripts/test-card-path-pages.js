#!/usr/bin/env node
// The pages a card buyer passes through, read as that buyer reads them:
//   - /credits says the card first and in everyday words, states who may buy
//     for personal use BEFORE the buy buttons, names the ways to pay as far as
//     the checkout's own settings know them, says paid tools can be run with no
//     code, and links the refund rules;
//   - the sign-in step carries no storage jargon and repeats the personal-use
//     note; the balance page explains the key where the key is;
//   - /refunds opens with the card sections (prepaid credits, then reports) and
//     its credits section is the terms of service's own text, word for word;
//   - a signed-in buyer who holds a balance with room adds to it by default
//     (the same key keeps working), and a pack chosen before signing in opens
//     a new-key checkout on its own only for a buyer with no balance to add to.
// Offline: pages are rendered in process and the balance page's script runs on
// a small stand-in document.
import "./lib/offline-stores.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import vm from "node:vm";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
Object.assign(process.env, { CREDITS_SALES: "on", MCP_OAUTH: "on", CREDITS_GUARDS_FILE: join(ROOT, "docs/example-credits-guards.json"), CREDITS_GUARDS_JSON: "", STRIPE_SECRET_KEY: "sk_test_x" });

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const B = "https://x.test";
const visible = (html) => String(html).replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<(nav|footer|head)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ");
const JARGON = /\b(?:x402|USDC|stablecoins?|facilitators?|proof[- ]of[- ]work|MPP|hash(?:ed)?)\b|(?<![\w$.])402\b/;

const { creditsSalesEnabled, PERSONAL_USE_NOTE, CREDITS_EXCLUDED_PAY_LATER, creditsCheckoutMethodFields, creditsPayPlain, creditsPayPhrase } = await import("../src/credits-sales.js");
const { creditsPage, payMethodsLine } = await import("../src/credits-page.js");
const { creditsAccountPage } = await import("../src/credits-account-page.js");
const { buildLowBalanceEmail, buildSignInEmail } = await import("../src/credits-account.js");
const { refundsPage, creditsRefundSentences } = await import("../src/help-pages.js");
const { termsText } = await import("../src/terms.js");
const { refundTermsFullDocument } = await import("../src/refund-terms-doc.js");

ok(creditsSalesEnabled(), "the setup: credits are on sale in this process");

// ---- /credits -----------------------------------------------------------------
const withEnv = (env, fn) => { const was = {}; for (const k of Object.keys(env)) { was[k] = process.env[k]; process.env[k] = env[k]; } try { return fn(); } finally { for (const k of Object.keys(env)) { if (was[k] === undefined) delete process.env[k]; else process.env[k] = was[k]; } } };
{
  const page = creditsPage(B, true, {}, { connector: true });
  const hero = visible(page.slice(page.indexOf('<section class="hero">'), page.indexOf('class="cr-know"')));
  ok(!JARGON.test(hero) && !/\bwallets?\b/i.test(hero), `card only: nothing above "Good to know" on /credits uses a payment-protocol word or says wallet (${(hero.match(JARGON) || hero.match(/\bwallets?\b/i) || [""])[0]})`);
  ok(/id="credits-methods">At checkout you can use a card or another method the checkout offers\. Pay-later plans are not offered\. <a href="\/refunds#credits">How refunds work<\/a>/.test(page), "the ways to pay are named as far as the checkout's settings know them, with the refund rules one click away");
  ok(creditsCheckoutMethodFields().excluded_payment_method_types.includes("crypto") && CREDITS_EXCLUDED_PAY_LATER.every((m) => creditsCheckoutMethodFields().excluded_payment_method_types.includes(m)), "control: the checkout excludes pay-later methods, and the stablecoin method while its switch is off, as the line says");
  ok(/id="credits-no-code">No code needed: once you have paid, you can run several everyday tools with a button on your <a href="\/credits\/account">balance page<\/a>, or <a href="#claude">add Agent402 to your AI app<\/a>/.test(page) && /id="claude"[\s\S]*Add to Claude/.test(page), "the page says paid tools run with no code and points at the keyless sign-in for an AI app");
  ok(!/add Agent402 to your AI app/.test(creditsPage(B, true, {}, { connector: false })), "control: with the connector off the page does not offer it");
  ok(/Memory and usage calls, and calls that buy from an outside seller, are paid from a crypto wallet \(an account that holds digital dollars\), not from credits\./.test(page), "what credits do not pay is said with the wallet explained in half a sentence");
  ok(!/credits-methods|credits-no-code/.test(creditsPage(B, false, {})), "control: with sales off the page offers neither line");
}
withEnv({ CREDITS_CRYPTO: "on" }, () => {
  const page = creditsPage(B, true, {});
  ok(creditsPayPhrase() === "card, crypto (USDC) or another method the checkout offers" && creditsPayPlain() === "card, crypto or another method the checkout offers", "the plain phrase is the pay phrase without the token name, card first");
  ok(payMethodsLine() === "At checkout you can use a card, crypto (USDC, a digital dollar; you do not need any) or another method the checkout offers. Pay-later plans are not offered." && (visible(page).match(/USDC/g) || []).length === 1, "crypto on: USDC is named once on /credits, where the ways to pay are listed, and explained there");
});
withEnv({ CREDITS_PERSONAL_US: "on" }, () => {
  const page = creditsPage(B, true, {});
  const note = page.indexOf('id="credits-personal"'), firstBuy = page.indexOf("data-pack-buy=");
  ok(note > 0 && firstBuy > note && page.slice(note, firstBuy).includes(PERSONAL_USE_NOTE) && /<strong>Buying for yourself\?<\/strong>/.test(page.slice(note, firstBuy)), "personal use on: who may buy for personal use is stated before the first buy button, in the rule's own words");
  const acct = creditsAccountPage(B, { packs: [] });
  const tpl = acct.slice(acct.indexOf('<template id="acct-signin">'), acct.indexOf('<template id="acct-code">'));
  ok(tpl.includes(PERSONAL_USE_NOTE) && tpl.indexOf('id="in-email"') > 0, "personal use on: the email step states the same rule");
});
ok(!/credits-personal/.test(creditsPage(B, true, {})) && !/acct-personal/.test(creditsAccountPage(B, { packs: [] })), "control: with personal use off neither page prints the note");

// ---- the sign-in step, the balance page's words, the emails -----------------------
{
  const acct = creditsAccountPage(B, { packs: [{ id: "credits-5", usd: 5 }], payPhrase: "card, crypto (USDC) or another method the checkout offers" });
  const text = visible(acct.replace(/<\/?template[^>]*>/g, ""));
  ok(!JARGON.test(text) && !/\bwallets?\b/i.test(text), "the sign-in and code steps use no payment-protocol or storage word");
  ok(/data-pay="card, crypto or another method the checkout offers"/.test(acct), "the sign-in line reads the pay phrase in plain words");
  ok(/We email you a six-digit code: no password to remember\./.test(acct), "the email step says what will happen in everyday words");
  const js = readFileSync(join(ROOT, "assets/credits/account.js"), "utf8");
  ok(!/stored only as a hash/.test(js) && /We keep only a scrambled copy of it, so we cannot show it again\./.test(js) && js.indexOf("We keep only a scrambled copy") > js.indexOf('"Your key"'), "why a key cannot be shown again is said in plain words, under the key's own heading");
  const low = buildLowBalanceEmail({ balanceUsd: 0.4, keyId: "k_1", accountUrl: `${B}/credits/account`, unsubscribeUrl: `${B}/u` });
  ok(!JARGON.test(low.text) && /are refused, and nothing is charged for a refused call\. Add to it from your balance page: the same key keeps working\./.test(low.text), "the low-balance email says a refused call costs nothing and that adding keeps the key, with no status code");
  ok(!JARGON.test(buildSignInEmail({ code: "123456", link: `${B}/v` }).text), "the sign-in email carries no jargon");
  const src = readFileSync(join(ROOT, "src/credits.js"), "utf8");
  const keyMail = src.slice(src.indexOf('subject: "Your Agent402 credits key"'), src.indexOf("receipt({ kind: \"purchase\""));
  ok(!/take a wallet\)/.test(keyMail) && (keyMail.match(/a few are paid from a crypto wallet instead: the memory and usage tools, and the ones that buy from an outside seller/g) || []).length === 2 && (keyMail.match(/\/refunds#credits/g) || []).length === 2, "the key email explains the tools credits do not pay and links the refund rules, in its text and its HTML");
  const thanks = readFileSync(join(ROOT, "assets/js/credits-thanks.js"), "utf8");
  ok(/id="try-now" href="#start-here">Try a tool now</.test(thanks) && thanks.indexOf('id="try-now"') < thanks.indexOf("claudeSteps() +\n        '<div'") && /No code needed: you can run a paid tool right here/.test(thanks), "the page after paying leads with one button to running a tool in the same window");
  ok(/first\.click\(\)/.test(thanks) && !/data-run[^;]*\.click\(\)/.test(thanks), "that button opens an example and runs nothing: a run is still the example's own priced button");
}

// ---- /refunds -------------------------------------------------------------------------
{
  const doc = refundTermsFullDocument(B, {});
  const page = refundsPage(B, doc);
  const lines = creditsRefundSentences(B);
  const terms = termsText(B).replace(/ ([,.;:])/g, "$1");
  ok(lines.length >= 8 && terms.includes(lines.join(" ")), `the credits section is one unbroken passage of the terms of service, word for word (${lines.length} sentences)`);
  const unesc = (v) => String(v).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const quoted = unesc(((page.match(/<div data-quote="terms-credits">([\s\S]*?)<\/div>/) || [])[1] || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  ok(quoted && quoted === lines.join(" "), "the page prints exactly those sentences, nothing added between them");
  const at = (s) => page.indexOf(s);
  ok(at('id="credits"') > 0 && at('id="credits"') < at(">By card<") && at(">By card<") < at(">Check a payment<") && at(">Check a payment<") < at(">Refunds on-chain<"), "card sections come first: prepaid credits, then reports by card, then the lookup and the on-chain rules");
  const first = visible(page.slice(page.indexOf("<header"), at(">By card<")));
  ok(!/\b(?:x402|MPP|on-chain|facilitator)\b/i.test(first.slice(0, 700)), "the page no longer opens with on-chain words");
  ok((page.match(/data-clause="/g) || []).length === doc.clauses.length, "control: every clause of the refund terms document is still printed, once");
  // Sales off: the terms' own sentence for that state is what is quoted.
  const off = withEnv({ CREDITS_SALES: "off" }, () => ({ lines: creditsRefundSentences(B), terms: termsText(B).replace(/ ([,.;:])/g, "$1") }));
  ok(off.lines.length > 0 && off.terms.includes(off.lines.join(" ")) && /non-refundable except where required by law/.test(off.lines.join(" ")), "with sales off the section quotes the terms as they read then");
}

// ---- the balance page: adding to a held balance is the default --------------------
class El {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.kids = []; this.on = {}; this.className = ""; this._text = ""; this.disabled = false; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === "disabled") this.disabled = true; }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  hasAttribute(k) { return k in this.attrs; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(t, fn) { (this.on[t] ||= []).push(fn); }
  appendChild(c) { this.kids.push(c); c.parent = this; return c; }
  insertBefore(c, ref) { const i = ref ? this.kids.indexOf(ref) : -1; if (i < 0) this.kids.push(c); else this.kids.splice(i, 0, c); c.parent = this; return c; }
  set textContent(v) { this._text = String(v); this.kids = []; }
  get textContent() { return this._text + this.kids.map((k) => k.textContent || "").join(""); }
  get options() { return this.kids.filter((k) => k.tag === "option"); }
  get value() { if (this._value !== undefined) return this._value; const o = this.options.find((x) => "selected" in x.attrs) || this.options[0]; return o ? (o.attrs.value ?? "") : ""; }
  set value(v) { this._value = String(v); }
  all(out = []) { for (const k of this.kids) if (k instanceof El) { out.push(k); k.all(out); } return out; }
  querySelector(q) { return this.all().find((e) => (q[0] === "." ? e.className.split(" ").includes(q.slice(1)) : q[0] === "#" ? e.attrs.id === q.slice(1) : e.tag === q)) || null; }
  fire(t) { for (const fn of this.on[t] || []) fn({ currentTarget: this, preventDefault() {} }); }
}
const accountJs = readFileSync(join(ROOT, "assets/credits/account.js"), "utf8");
ok(/acct-key", text: j\.key[\s\S]{0,120}copyKeyButton\(j\.key\)/.test(accountJs) && /clipboard\.writeText\(key\)/.test(accountJs), "a reissued key has a Copy key button beside it");
const PACKS = [{ id: "credits-5", usd: 5 }, { id: "credits-20", usd: 20 }, { id: "credits-100", usd: 100 }];
const bal = (keyId, o = {}) => ({ keyId, balanceUsd: 4, roomUsd: 80, createdAt: "2026-12-01T00:00:00Z", calls: 9, loadedUsd: 20, spentUsd: 16, ...o });
async function open({ balances, continuePack = null, search = "" }) {
  const posts = [];
  const app = new El("div"); app.attrs["data-api"] = "/credits/account"; app.attrs["data-packs"] = JSON.stringify(PACKS);
  const document = { getElementById: (id) => (id === "app" ? app : null), querySelector: () => null, createElement: (t) => new El(t), createTextNode: (t) => ({ textContent: String(t) }) };
  const location = { search, pathname: "/credits/account", href: "" };
  const fetch = async (url, init = {}) => {
    if (init.method === "POST") { posts.push({ path: String(url).replace("/credits/account", ""), body: JSON.parse(init.body || "{}") }); return { status: 200, json: async () => ({ url: "https://checkout.test/s" }) }; }
    if (/session\.json/.test(url)) return { status: 200, ok: true, json: async () => ({ email: "b@x.test", balances, packs: PACKS, capUsd: 100, ...(continuePack ? { continuePack } : {}) }) };
    return { status: 404, ok: false, json: async () => ({}) };
  };
  const window = {};
  vm.runInNewContext(accountJs, { document, window, location, URLSearchParams, fetch, console, setTimeout, history: { replaceState() {} } });
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  const to = app.querySelector("#buy-to"), pack = app.querySelector("#buy-pack");
  const card = pack; let c = pack; while (c && !(c.className || "").split(" ").includes("acct-card")) c = c.parent;
  return { app, posts, to, pack, buy: c.querySelector(".btn-primary"), said: () => c.querySelector(".acct-msg").textContent, window, text: c.textContent, card };
}
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
{
  const p = await open({ balances: [bal("k_old", { createdAt: "2026-11-01T00:00:00Z" }), bal("k_new")] });
  ok(p.to && p.to.value === "k_new" && p.to.options.at(-1).attrs.value === "" && /A separate balance with its own key/.test(p.to.options.at(-1).textContent), "a returning buyer's purchase is set to add to the newest balance they hold, with a separate balance as the other choice");
  ok(/Adding to a balance you hold keeps its key/.test(p.text), "the page says adding keeps the same key");
  p.buy.fire("click"); await settle();
  ok(p.posts.length === 1 && p.posts[0].path === "/top-up" && p.posts[0].body.key === "k_new" && p.posts[0].body.pack === "credits-5", "pressing buy opens a top-up checkout of that balance");
  const q = await open({ balances: [bal("k_new")] });
  q.to.value = ""; q.to.fire("change"); q.buy.fire("click"); await settle();
  ok(q.posts.length === 1 && q.posts[0].path === "/buy" && !("key" in q.posts[0].body), "choosing a separate balance opens a new-key checkout");
  const r = await open({ balances: [bal("k_new")] });
  r.pack.value = "credits-100"; r.pack.fire("change");
  ok(r.to.value === "", "a pack the balance has no room for is set to a separate balance");
  r.to.value = "k_new"; r.to.fire("change"); r.buy.fire("click"); await settle();
  ok(r.posts.length === 0 && /has room for \$80\.00 more/.test(r.said()), "asking to add more than the room is stopped on the page, with the room stated, before any checkout");
}
{
  const none = await open({ balances: [] });
  ok(!none.to && /Your credits come with a key: the long password your apps and code send/.test(none.text), "a first-time buyer sees no choice of balance and is told what a key is");
  none.buy.fire("click"); await settle();
  ok(none.posts.length === 1 && none.posts[0].path === "/buy", "a first purchase opens a new-key checkout");
  const closed = await open({ balances: [bal("k_s", { starter: true, roomUsd: 0 }), bal("k_off", { disabled: true }), bal("k_ref", { refund: { state: "refunded", amountUsd: 1 } })] });
  ok(!closed.to, "a starter, switched-off or refunded balance is not offered as a balance to add to");
  const T = closed.window.a402CreditsBuyTarget;
  ok(T && T.defaultTarget([bal("a", { roomUsd: 3 }), bal("b", { roomUsd: 50, createdAt: "2026-10-01T00:00:00Z" })], 20) === "b" && T.defaultTarget([bal("a", { roomUsd: 3 })], 20) === "", "the default is the newest balance with room for the pack, else a separate balance");
}
{
  const first = await open({ balances: [], continuePack: "credits-20", search: "?pack=credits-20" });
  ok(first.posts.length === 1 && first.posts[0].path === "/buy" && first.posts[0].body.pack === "credits-20", "a pack chosen before signing in opens its checkout at once for a buyer with no balance");
  const back = await open({ balances: [bal("k_new")], continuePack: "credits-20", search: "?pack=credits-20" });
  ok(back.posts.length === 0 && back.to.value === "k_new" && back.pack.value === "credits-20" && /You chose \$20\.00\. It is set to add to your balance/.test(back.said()), "for a returning buyer the chosen pack waits, set to add to the balance they hold, and no new-key checkout opens on its own");
  back.buy.fire("click"); await settle();
  ok(back.posts.length === 1 && back.posts[0].path === "/top-up" && back.posts[0].body.pack === "credits-20", "one press then tops up that balance");
  const srv = readFileSync(join(ROOT, "src/credits-account.js"), "utf8");
  const route = srv.slice(srv.indexOf("app.post(`${ACCOUNT_PATH}/top-up`"), srv.indexOf("// A new purchase, made signed in"));
  ok(/await account\.clearPack\(readCookie\(req, ACCOUNT_COOKIE\)\)/.test(route) && route.indexOf("clearPack") > route.indexOf("await who(req, res)") && route.indexOf("clearPack") < route.indexOf("createTopupCheckout"), "the top-up route spends the chosen pack as the buy route does, so it is asked for once");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
