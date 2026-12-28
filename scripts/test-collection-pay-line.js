#!/usr/bin/env node
// Every page that lists tools says how they are paid with one shared sentence
// (src/positioning.js payLineHtml): card first while credits are on sale, the
// wallet alone while they are not, MPP only while it is offered. Two boots
// (credits on sale, credits off) and the phone rule: a link that stands alone
// keeps its underline beside its words on a touch screen.
//
//   node scripts/test-collection-pay-line.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { chromium } from "playwright";
import { bootServer } from "./lib/boot-server.js";
import { pageText } from "./lib/html-text.js";
import { payLine, payLineHtml } from "../src/positioning.js";
import { payLine as frontDoorPayLine } from "../src/front-door-copy.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const textOf = (h) => pageText(h).replace(/\s+/g, " ").replace(/ ([.,])/g, "$1");
const mainOf = (h) => (String(h).match(/<main\b[\s\S]*?<\/main>/i) || [String(h)])[0];

for (const cards of [true, false]) for (const mpp of [true, false]) {
  const html = payLineHtml({ cards, mpp });
  ok(textOf(html).trim() === payLine({ cards, mpp }), `the linked sentence reads as the plain one (cards ${cards}, MPP ${mpp})`);
  ok(frontDoorPayLine({ card: cards, mpp }) === payLine({ cards, mpp }), `the front door reads the same sentence (cards ${cards}, MPP ${mpp})`);
  ok(html.includes('href="/credits"') === cards, `the card link follows the switch (cards ${cards})`);
}

const PAGES = ["/weather", "/ai-chat", "/images-and-video", "/markets", "/speech", "/paid-mcp-tools", "/insider-trades-api", "/crypto-history-stats-api", "/sec-filings-and-crypto-stats-for-claude"];
const ENV = { FREE_MODE: "true", NODE_ENV: "test", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", MPP_SECRET_KEY: "collection-pay-line-".repeat(3) };
for (const cards of [true, false]) {
  const srv = await bootServer({ stores: `collection-pay-${cards}`, env: { ...ENV, CREDITS_SALES: cards ? "on" : "", MCP_OAUTH: cards ? "on" : "" } });
  try {
    const want = payLine({ cards, mpp: true }).replace(/^Pay/, "").replace(/\.$/, "");
    const sitemap = await (await fetch(`${srv.url}/sitemap-pages.xml`)).text();
    const categories = [...new Set([...`${sitemap}${await (await fetch(`${srv.url}/tools`)).text()}`.matchAll(/\/tools\/category\/[a-z0-9-]+/g)].map((m) => m[0]))];
    ok(categories.length > 5, `credits ${cards ? "on" : "off"}: the category pages are found (${categories.length})`);
    for (const p of PAGES) {
      const r = await fetch(`${srv.url}${p}`);
      const html = await r.text(), t = textOf(mainOf(html));
      ok(r.status === 200 && t.includes(want), `credits ${cards ? "on" : "off"}: ${p} carries the shared sentence`);
      if (["/ai-chat", "/images-and-video", "/markets"].includes(p)) {
        const d = (html.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
        ok(d.endsWith(payLine({ cards, mpp: true })) && d.length <= 155, `credits ${cards ? "on" : "off"}: ${p}'s description ends on the whole sentence (${d.length})`);
      }
      if (cards) ok(!/\bno (?:account (?:or|and no) )?API key\b/i.test(t), `credits on: ${p} does not say no API key beside the card path`);
    }
    // The two pages that explain a setup lead with the card one while it is on
    // sale: the credits connector for Claude stands before any wallet key or
    // wallet connector, and neither page offers it while credits are off.
    for (const p of ["/paid-mcp-tools", "/images-and-video"]) {
      const main = mainOf(await (await fetch(`${srv.url}${p}`)).text()), t = textOf(main);
      const at = (s) => main.indexOf(s), add = at(">Add to Claude<"), wallet = main.search(/AGENT_KEY|agent402-mcp@[\d.]+ setup|id="wallet"/);
      if (!cards) { ok(add < 0 && !main.includes("/mcp/credits") && wallet > 0, `credits off: ${p} offers no card setup, and keeps the wallet one`); continue; }
      ok(add > 0 && at("connectorUrl=") > 0 && wallet > at('id="card"') && at('id="card"') > 0 && add < wallet, `credits on: ${p} puts the card setup before the wallet one`);
      ok(/tap Connect and sign in with your email/.test(t) && /Free plan allows one custom connector/.test(t) && t.includes("Claude is a trademark of Anthropic, PBC. Agent402 is not affiliated with or endorsed by Anthropic."), `credits on: ${p} gives the sign-in step, the plan note and the trademark line`);
    }
    for (const p of categories) {
      const t = textOf(mainOf(await (await fetch(`${srv.url}${p}`)).text()));
      ok(t.includes(want) || (cards && p.endsWith("/memory") && t.includes(payLine({ cards: false, mpp: true }).slice(4, -1))), `credits ${cards ? "on" : "off"}: ${p} carries the shared sentence (memory belongs to a wallet)`);
    }
    if (cards) {
      const browser = await chromium.launch();
      try {
        const ctx = await browser.newContext({ viewport: { width: 375, height: 800 }, hasTouch: true, isMobile: true });
        const page = await ctx.newPage();
        await page.goto(`${srv.url}/weather`, { waitUntil: "load" });
        const links = await page.evaluate(() => [...document.querySelectorAll(".ml-tap44")].map((a) => { const c = getComputedStyle(a); return { t: a.textContent.trim().slice(0, 40), h: a.getBoundingClientRect().height, border: c.borderBottomWidth, line: c.textDecorationLine, inP: !!a.closest("p") }; }).filter((l) => l.inP));
        ok(links.some((l) => /^Weather data by/.test(l.t)), "phone: the weather credit is a tap target");
        ok(links.every((l) => l.h >= 44 && l.border === "0px" && /underline/.test(l.line)), `phone: its underline is drawn under the words, not at the foot of the 44px box (${JSON.stringify(links)})`);
      } finally { await browser.close(); }
    }
  } finally { await srv.stop(); }
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
