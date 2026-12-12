#!/usr/bin/env node
// Page-speed budget on the pages visitors land on most (home, /pricing, a tool
// page, /start), read as a phone on a slow network: Chromium at 390 px with the
// CPU slowed four times and the network held to a slow 4G line (150 ms round
// trip, 1.6 Mbps down, 750 kbps up). Each page must paint its largest element
// within LCP_BUDGET_MS and block the main thread for at most TBT_BUDGET_MS
// (the long tasks after the first paint, past their first 50 ms). A page is
// read twice and judged on its better run, so one slow read of a shared
// runner does not fail it, and a page over budget on both reads does.
//
// Also checked, from the served markup: the head carries no render-blocking
// stylesheet link and no script without defer or async beyond the theme
// setter (it must run before paint, or the page flashes the wrong theme), and
// the display face's preload is held to the widths that draw it.
//
// A control proves the meter reads: a page that burns the main thread for
// 600 ms after its first paint is reported over the TBT budget.
//
//   node scripts/test-page-speed-budget.js                 (boots its own FREE_MODE server)
//   TARGET_URL=http://127.0.0.1:3000 node scripts/test-page-speed-budget.js
//   PERF_PAGES=/,/pricing node scripts/test-page-speed-budget.js (narrow a run)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { chromium } from "playwright";
import { bootServer } from "./lib/boot-server.js";
import { minOf } from "./lib/spread-safe.js";

const LCP_BUDGET_MS = Number(process.env.LCP_BUDGET_MS || 2500);
const TBT_BUDGET_MS = Number(process.env.TBT_BUDGET_MS || 300);
const PAGES = (process.env.PERF_PAGES || "/,/pricing,/tools/weather-current,/start").split(",").map((s) => s.trim()).filter(Boolean);
const NET = { offline: false, latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 };

let failures = 0;
const fail = (m) => { failures++; console.error(`FAIL - ${m}`); };
const ok = (m) => console.log(`ok - ${m}`);

async function measure(browser, url) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  try {
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", NET);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await page.addInitScript(() => {
      window.__lcp = 0; window.__lt = [];
      new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lcp = e.startTime; }).observe({ type: "largest-contentful-paint", buffered: true });
      new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push([e.startTime, e.duration]); }).observe({ type: "longtask", buffered: true });
    });
    const res = await page.goto(url, { waitUntil: "load", timeout: 120_000 });
    // Long tasks are counted to five seconds after load (the deferred scripts and the wrap passes run in that time).
    await page.waitForTimeout(5000);
    const r = await page.evaluate(() => {
      const fcp = (performance.getEntriesByName("first-contentful-paint")[0] || {}).startTime || 0;
      const tbt = window.__lt.filter(([s]) => s >= fcp).reduce((a, [, d]) => a + Math.max(0, d - 50), 0);
      return { fcp: Math.round(fcp), lcp: Math.round(window.__lcp), tbt: Math.round(tbt) };
    });
    return { status: res ? res.status() : 0, ...r };
  } finally { await ctx.close(); }
}

let srv = null;
let BASE = process.env.TARGET_URL;
let browser = null;
try {
  if (!BASE) {
    srv = await bootServer({ stores: "page-speed-budget", env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0" } });
    BASE = srv.url;
  }
  // The head, from the markup: nothing render-blocking beyond the theme setter.
  for (const path of PAGES) {
    const html = await (await fetch(`${BASE}${path}`)).text();
    const head = html.slice(0, html.indexOf("</head>"));
    const blockingScripts = [...head.matchAll(/<script\b[^>]*\ssrc="([^"]+)"[^>]*>/g)].filter((m) => !/\s(defer|async)\b/.test(m[0]) && !/\/js\/theme-init\.js/.test(m[1])).map((m) => m[1]);
    const blockingCss = [...head.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/g)].filter((m) => !/\smedia="print"/.test(m[0])).map((m) => m[0].slice(0, 80));
    const serif = /<link rel="preload" href="\/fonts\/instrument-serif-400-latin\.woff2"[^>]*>/.exec(head);
    if (blockingScripts.length || blockingCss.length) fail(`${path}: the head holds render-blocking resources (${[...blockingScripts, ...blockingCss].join(", ")})`);
    else ok(`${path}: no render-blocking script or stylesheet in the head beyond the theme setter`);
    if (serif && !/media="\(min-width: 641px\)"/.test(serif[0])) fail(`${path}: the display face is preloaded at every width (a phone draws its h1 in Geist): ${serif[0]}`);
  }
  browser = await chromium.launch();
  for (const path of PAGES) {
    const runs = [];
    for (let i = 0; i < 2; i++) runs.push(await measure(browser, `${BASE}${path}`));
    if (runs.some((r) => r.status !== 200)) { fail(`${path}: answered ${runs.map((r) => r.status).join(", ")}`); continue; }
    const best = { lcp: minOf(runs.map((r) => r.lcp || Infinity)), tbt: minOf(runs.map((r) => r.tbt)), fcp: minOf(runs.map((r) => r.fcp)) };
    const line = `${path} (390 px, 4x CPU, slow 4G): FCP ${best.fcp} ms, LCP ${best.lcp} ms (budget ${LCP_BUDGET_MS}), TBT ${best.tbt} ms (budget ${TBT_BUDGET_MS}); runs ${JSON.stringify(runs.map(({ lcp, tbt }) => [lcp, tbt]))}`;
    if (!Number.isFinite(best.lcp) || best.lcp > LCP_BUDGET_MS || best.tbt > TBT_BUDGET_MS) fail(line); else ok(line);
  }
  // Control: a page that holds the main thread after it paints is over the TBT budget.
  {
    const r = await (async () => {
      const c = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const p = await c.newPage();
      await p.route(`${BASE}/__perf-control`, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>c</title><h1>Control</h1><script>setTimeout(function(){var t=performance.now();while(performance.now()-t<600){}},100)</script>" }));
      await p.addInitScript(() => { window.__lt = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push([e.startTime, e.duration]); }).observe({ type: "longtask", buffered: true }); });
      await p.goto(`${BASE}/__perf-control`, { waitUntil: "load" });
      await p.waitForTimeout(1500);
      const tbt = await p.evaluate(() => { const fcp = (performance.getEntriesByName("first-contentful-paint")[0] || {}).startTime || 0; return Math.round(window.__lt.filter(([s]) => s >= fcp).reduce((a, [, d]) => a + Math.max(0, d - 50), 0)); });
      await c.close();
      return tbt;
    })();
    if (r > TBT_BUDGET_MS) ok(`control: a page that holds the main thread 600 ms after it paints reads TBT ${r} ms, over the budget`);
    else fail(`control: a 600 ms main-thread hold read TBT ${r} ms, under the ${TBT_BUDGET_MS} ms budget (the meter does not read)`);
  }
} catch (e) {
  fail(String(e && e.stack || e).slice(0, 600));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (srv) await srv.stop().catch(() => {});
}
console.log(`\n${failures ? `FAIL - ${failures} finding${failures === 1 ? "" : "s"}` : "PASS - every page inside its LCP and TBT budget"}`);
process.exit(failures ? 1 : 0);
