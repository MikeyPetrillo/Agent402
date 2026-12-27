#!/usr/bin/env node
// The buyer-path pages and lines that read a switch (src/tempo-page.js,
// src/alerts-page.js, src/buyer-offers-copy.js):
//
//   node scripts/test-buyer-path-pages.js
//
// Offline: /tempo is null while the MPP tempo method is off; /alerts is null
// for a catalog with no alert tool and has one row per alert tool listed.
// OFF (FREE_MODE boot, no Tempo settings, no allowance, no returning-wallet
// price): /tempo answers exactly as an unknown path does, and the sitemap,
// /llms.txt and /start name no /tempo; /pricing and /start carry no free
// first call and no returning-wallet line. /alerts is served with each alert
// tool's catalog price, and /memory is the memory page, linking the durable-memory guide.
// ON (the tempo method, FIRST_CALL_ALLOWANCE=on, RETURNING_WALLET_PRICE=on):
// /tempo is served with its title and one h1, every dollar figure on it is a
// catalog price on /api/pricing, it carries a page's security headers, and
// the sitemap, the /llms.txt chain list and /start link it; /pricing and
// /start say the free first call, and /pricing the returning-wallet price.
// /sell carries its one "Advertise in tool search" line only while
// SPONSORED_LISTINGS=on; off, it names no ads, terms or address.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { randomBytes } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { stripScripts, stripTags, decodeEntities } from "./lib/html-text.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const { tempoPage, TEMPO_PAGE_PATH, TEMPO_PAGE_TITLE } = await import("../src/tempo-page.js");
const { alertsPage, ALERTS_PAGE_PATH, ALERTS_PAGE_TITLE } = await import("../src/alerts-page.js");

const text = (html) => decodeEntities(stripTags(stripScripts(html))).replace(/\s+/g, " ");
// The /sell #earn answer (visible) and the FAQ JSON-LD answer to the same
// question; the scope the advertising terms sell a listing for.
const AD_SCOPE = "a tool sold through Agent402";
const earnAnswer = (html) => { const i = html.indexOf('id="earn"'); return i < 0 ? "" : html.slice(i, html.indexOf("</article>", i)); };
const faqLd = (html) => { for (const m of html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) { if (m[1].includes("FAQPage")) { try { const doc = JSON.parse(m[1]); const all = JSON.stringify(doc); const q = /"How does Agent402 make money\?","acceptedAnswer":\{"@type":"Answer","text":"((?:[^"\\]|\\.)*)"/.exec(all); return q ? q[1] : ""; } catch { return ""; } } } return ""; };
const dollars = (t) => [...t.matchAll(/\$(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
const usd = (p) => Number(String(p ?? "").replace(/[^0-9.]/g, ""));
const sitemapText = async (url) => {
  const idx = await (await fetch(`${url}/sitemap.xml`)).text();
  const subs = [...idx.matchAll(/<loc>([^<]+sitemap-[^<]+\.xml)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
  return idx + (await Promise.all(subs.map(async (p) => (await fetch(`${url}${p}`)).text()))).join("\n");
};
const pricingRows = async (url) => {
  const pricing = await (await fetch(`${url}/api/pricing`)).json();
  return pricing.tools || pricing.catalog || pricing.routes || Object.values(pricing).find(Array.isArray) || [];
};

const TEMPO_ON = { TEMPO_API_KEY: "test-key", TEMPO_RECIPIENT_ADDRESS: "0x000000000000000000000000000000000000dEaD", MPP_SECRET_KEY: randomBytes(16).toString("hex") };
const TEMPO_KEYS = [...Object.keys(TEMPO_ON), "TEMPO_SETTLEMENT", "TEMPO_DIRECT", "TEMPO_CURRENCY", "MPP_SESSIONS", "TEMPO_SESSION_OPERATOR_KEY"];
const PERK_KEYS = ["FIRST_CALL_ALLOWANCE", "RETURNING_WALLET_PRICE", "SPONSORED_LISTINGS"];
const BASE_ENV = { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off" };

// ---------------------------------------------------------------- offline
{
  const saved = Object.fromEntries(TEMPO_KEYS.map((k) => [k, process.env[k]]));
  for (const k of TEMPO_KEYS) delete process.env[k];
  ok(tempoPage("https://example.test", {}) === null, "offline: with the tempo method off, /tempo is null");
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  ok(alertsPage("https://example.test", { "GET /api/hash": { slug: "hash", price: "$0.001" } }) === null, "offline: a catalog with no alert tool has no /alerts page");
  const one = alertsPage("https://example.test", { "POST /api/policy-alert": { slug: "policy-alert", name: "Policy change alert", price: "$0.10" } }) || "";
  ok(/id="policy"/.test(one) && !/id="coin"/.test(one) && !/id="price"/.test(one), "offline: /alerts has a row for each alert tool in the catalog and no other");
  // The coin row: its source's credit (the tool's attribution key) and the check interval, both read, never typed.
  const { checkEveryMs } = await import("../src/coin-alerts.js");
  const { RETRY_DELAYS_MS } = await import("../src/price-webhooks.js");
  const coin = text(alertsPage("https://example.test", { "POST /api/coin-alert": { slug: "coin-alert", name: "Coin price alert", price: "$0.05", attribution: "coingecko" } }) || "");
  ok(coin.includes("Powered by CoinGecko") && coin.includes(`checked about every ${Math.round(checkEveryMs() / 60_000)} minutes`), "offline: the coin row carries its data credit and its check interval");
  ok(text(one).includes(`tried up to ${RETRY_DELAYS_MS.length + 1} times`) && /a 410 answer ends the alert/.test(text(one)) && !/Powered by/.test(text(one)), "offline: the delivery line's try count is the retry schedule's, and a row with no attribution key has no credit");
}

// ---------------------------------------------------------------- OFF
{
  const srv = await bootServer({ stores: "buyer-path-off", env: BASE_ENV, unset: [...TEMPO_KEYS, ...PERK_KEYS] });
  try {
    const page = await fetch(`${srv.url}${TEMPO_PAGE_PATH}`);
    const unknown = await fetch(`${srv.url}/tempo-not-a-page`);
    const [pb, ub] = [await page.text(), await unknown.text()];
    ok(page.status === 404 && page.status === unknown.status && pb === ub, `off: ${TEMPO_PAGE_PATH} answers as an unknown path (${page.status})`);
    ok(!pb.includes(TEMPO_PAGE_TITLE), "off: the not-found answer carries none of the page");
    ok(!(await sitemapText(srv.url)).includes(`${TEMPO_PAGE_PATH}<`), "off: the sitemap does not list /tempo");
    ok(!(await (await fetch(`${srv.url}/llms.txt`)).text()).includes(`](/tempo)`), "off: /llms.txt does not link /tempo");
    const start = await (await fetch(`${srv.url}/start`)).text();
    ok(!/data-st-tempo/.test(start) && !start.includes(`href="${TEMPO_PAGE_PATH}"`), "off: /start has no Tempo line");
    ok(!/data-st-first-call/.test(start), "off: /start has no free first call line");
    const pricing = await (await fetch(`${srv.url}/pricing`)).text();
    ok(!/data-wallet-price=/.test(pricing) && !/id="wallet-prices"/.test(pricing), "off: /pricing has no wallet price lines");
    ok(/id="many-calls"/.test(pricing) && !/data-many-calls="credits"/.test(pricing), "off: /pricing keeps the many-calls section, with no credits row while credits are not sold");

    const ar = await fetch(`${srv.url}${ALERTS_PAGE_PATH}`);
    const ah = await ar.text();
    ok(ar.status === 200 && new RegExp(`<title>[^<]*${ALERTS_PAGE_TITLE}`).test(ah) && (ah.match(/<h1[\s>]/g) || []).length === 1, `off: ${ALERTS_PAGE_PATH} is served with its title and one h1 (${ar.status})`);
    const rows = await pricingRows(srv.url);
    const shown = [...ah.matchAll(/<a href="\/tools\/([a-z0-9-]+)"[^>]*>[^<]*<\/a><\/h3>\s*<p[^>]*><span data-alert-price[^>]*>\$([\d.]+)</g)].map((m) => [m[1], Number(m[2])]);
    ok(shown.length >= 2 && shown.every(([slug, n]) => { const r = rows.find((x) => x && x.slug === slug); return r && usd(r.priceUsd ?? r.price) === n; }), `off: each alert row's price is its catalog price (${shown.map(([s, n]) => `${s} $${n}`).join(", ")})`);
    const figures = dollars(text(ah));
    ok(figures.every((n) => shown.some(([, p]) => p === n)), "off: every dollar figure on /alerts is an alert tool's catalog price");
    ok((await sitemapText(srv.url)).includes(`${ALERTS_PAGE_PATH}<`), "off: the sitemap lists /alerts");
    const mem = await fetch(`${srv.url}/memory`, { redirect: "manual" });
    const memHtml = await mem.text();
    ok(mem.status === 200 && (memHtml.match(/<h1[\s>]/g) || []).length === 1 && memHtml.includes('href="/guides/durable-memory-for-agents"'), "off: /memory is the memory page, linking the durable-memory guide");
    const sellOff = await (await fetch(`${srv.url}/sell`)).text();
    ok(sellOff.includes("How buyers reach you") && !/data-sell-ads|Advertise in tool search|advertising-terms|\bads?\b/i.test(text(sellOff)) && !/data-sell-ads|advertising-terms/.test(sellOff), "off: /sell says nothing about ads (no ad line, no advertising terms link)");
    const earnOff = earnAnswer(sellOff);
    ok(/Never from your sales/.test(earnOff) && !/sponsor|\bads?\b|advertising/i.test(earnOff) && /Never from your sales/.test(faqLd(sellOff)) && !/sponsor/i.test(faqLd(sellOff)), "off: /sell's answer on how Agent402 makes money (page and FAQ JSON-LD) names no sponsored listings");
  } finally { await srv.stop(); }
}

// ---------------------------------------------------------------- ON
{
  const srv = await bootServer({ stores: "buyer-path-on", env: { ...BASE_ENV, ...TEMPO_ON, FIRST_CALL_ALLOWANCE: "on", RETURNING_WALLET_PRICE: "on", SPONSORED_LISTINGS: "on" } });
  try {
    const r = await fetch(`${srv.url}${TEMPO_PAGE_PATH}`);
    const html = await r.text();
    const t = text(html);
    ok(r.status === 200 && /text\/html/.test(r.headers.get("content-type") || ""), `on: ${TEMPO_PAGE_PATH} is served (${r.status})`);
    ok(new RegExp(`<title>[^<]*${TEMPO_PAGE_TITLE}`).test(html) && (html.match(/<h1[\s>]/g) || []).length === 1, "on: its title names it and it has one h1");
    const rows = await pricingRows(srv.url);
    const prices = new Set(rows.map((x) => usd(x?.priceUsd ?? x?.price)).filter(Number.isFinite));
    const figures = dollars(t);
    ok(figures.length >= 1 && figures.every((n) => prices.has(n)), `on: every dollar figure on /tempo is a catalog price (${figures.join(", ")})`);
    ok(/mppx/.test(html) && /Payment-Receipt/.test(t) && /identity-bound/.test(t), "on: it shows the mppx client, the receipt header and the routes it is withheld on");
    ok(r.headers.get("x-content-type-options") === "nosniff" && /frame-ancestors/.test(r.headers.get("content-security-policy") || "") && !!r.headers.get("strict-transport-security"), "on: it carries a page's security headers");
    ok((await sitemapText(srv.url)).includes(`${TEMPO_PAGE_PATH}<`), "on: the sitemap lists /tempo");
    const llms = await (await fetch(`${srv.url}/llms.txt`)).text();
    ok(/^- \[Tempo\]\(\/tempo\)$/m.test(llms), "on: the /llms.txt chain list links /tempo");
    const start = await (await fetch(`${srv.url}/start`)).text();
    const line = /<p[^>]*data-st-tempo[^>]*>([\s\S]*?)<\/p>/.exec(start);
    ok(line && line[1].includes(`href="${TEMPO_PAGE_PATH}"`), "on: /start's Tempo line links the page");
    ok(/data-st-first-call/.test(start), "on: /start says the free first call");
    const pricing = await (await fetch(`${srv.url}/pricing`)).text();
    ok(/data-wallet-price="first-call"/.test(pricing) && /data-wallet-price="returning-wallet"/.test(pricing), "on: /pricing says the free first call and the returning-wallet price");
    const rw = text(/<p data-wallet-price="returning-wallet"[^>]*>([\s\S]*?)<\/p>/.exec(pricing)?.[1] || "");
    const { returningWalletConfig } = await import("../src/returning-wallet.js");
    const cfg = returningWalletConfig({ RETURNING_WALLET_PRICE: "on" });
    ok(rw.includes(`${cfg.discountBps / 100}% under list`) && rw.includes(`last ${cfg.windowDays}`), "on: the returning-wallet line's percentage and window are the price's settings");
    const htp = text(await (await fetch(`${srv.url}/how-to-pay`)).text());
    ok(/Many calls on one payment/.test(htp) && /One approval on the model gateway/.test(htp), "on: /how-to-pay has the many-calls section with the model gateway approval");
    const sellOn = await (await fetch(`${srv.url}/sell`)).text();
    const { COMPANY_MAILBOXES } = await import("../src/company-mailboxes.js");
    // The ad block: the shared sale line (adsSaleLine, src/seller-ads-copy.js: how an ad is
    // bought today and where its price is shown) and the one scoped line for tool search.
    const adLine = /<div data-sell-ads[^>]*>([\s\S]*?)<\/div>/.exec(sellOn)?.[1] || "";
    const adWords = text(adLine).replace(/\s+/g, " ").replace(/ ([,.)])/g, "$1").trim();
    ok(sellOn.match(/data-sell-ads/g)?.length === 1 && adWords.endsWith(`Advertise ${AD_SCOPE} in tool search under the advertising terms.`) && (adWords.match(/Advertise /g) || []).length === 1 && adWords.includes(`A sponsored listing for ${AD_SCOPE} is not bought on a page: it is arranged by email at ${COMPANY_MAILBOXES.operator}`), `on: /sell carries the one ad block, scoped to a tool sold through Agent402, with the /terms contact address (${adWords.slice(0, 200)})`);
    ok(adLine.includes(`href="mailto:${COMPANY_MAILBOXES.operator}"`) && adLine.includes('href="/advertising-terms"') && !/\$\d/.test(adLine), "on: the ad line links the address and /advertising-terms and quotes no price");
    const terms = await fetch(`${srv.url}/advertising-terms`);
    ok(terms.status === 200 && text(await terms.text()).includes(`for ${AD_SCOPE},`), "on: /advertising-terms answers 200 and sells listings for the same scope as the /sell line");
    const earnOn = earnAnswer(sellOn);
    ok(earnOn.includes(`labeled sponsored listings for tools sold through Agent402 in tool search`) && /never changes the order of search results/.test(earnOn) && earnOn.includes('href="/advertising-terms"'), "on: /sell's answer on how Agent402 makes money names sponsored listings and links the advertising terms");
    ok(/sponsored listings for tools sold through Agent402/.test(faqLd(sellOn)), "on: the FAQ JSON-LD answer names sponsored listings too");
  } finally { await srv.stop(); }
}

console.log(`\ntest-buyer-path-pages: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
