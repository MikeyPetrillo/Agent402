#!/usr/bin/env node
// Accessibility: axe-core (WCAG 2.0 A and AA, 2.1 AA, 2.2 AA) on the site's main
// pages, at 1440 px in the light theme and at 375 px in the dark theme, in
// Chromium. Every violation fails, with its rule, impact and first node.
//
// The pages: one of each kind a visitor lands on (home, a section index, a
// tool, a category, a skill pack, a chain, a doc, a guide, a legal page, ...),
// read from the running server's own sitemap where the page is generated.
//
// axe-core is a dev dependency read from node_modules (resolved the way
// require() resolves, so NODE_PATH works for a checkout without it); under CI
// a missing axe-core fails the run, never skips it.
//
//   node scripts/test-axe.js                                (boots its own FREE_MODE server)
//   TARGET_URL=http://127.0.0.1:3000 node scripts/test-axe.js
//   AXE_PAGES=/,/pricing node scripts/test-axe.js           (narrow a run while fixing)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { chromium } from "playwright";
import { bootServer } from "./lib/boot-server.js";

const PAGE_DEADLINE_MS = Number(process.env.AXE_PAGE_DEADLINE_MS || 60_000);
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const FIXED = ["/", "/tools", "/skills", "/playground", "/pricing", "/reports", "/monitors", "/marketplace", "/marketplace/tools", "/mpp-marketplace",
  "/leaderboard", "/revenue", "/sell", "/tollbooth", "/docs", "/start", "/quickstart", "/company", "/listed", "/status", "/privacy", "/terms", "/integrations", "/guides", "/blog", "/101", "/speech", "/weather", "/ai-chat", "/images-and-video", "/markets", "/what-is-x402",
  // A hub whose agent line scrolls sideways on a phone under a class that names no scroll.
  "/reports/fund",
  // A docs page whose table cells hold links inside their sentences.
  "/docs/Getting-Started"];
// One generated page of each family, taken from the sitemap.
const FAMILIES = [/^\/tools\/(?!category\/)[a-z0-9-]+$/, /^\/tools\/category\/[a-z0-9-]+$/, /^\/skills\/[a-z0-9-]+$/, /^\/docs\/[A-Za-z0-9-]+$/, /^\/guides\/[a-z0-9-]+$/, /^\/base$/];

let failures = 0;
const fail = (m) => { failures++; console.error(`FAIL - ${m}`); };
const ok = (m) => console.log(`ok - ${m}`);

let axeSource;
try {
  axeSource = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
} catch (e) {
  console.error(`FAIL - axe-core is not installed (${String(e.message).split("\n")[0]})`);
  process.exit(1);
}

let srv = null;
let BASE = process.env.TARGET_URL;
let browser = null;
const started = Date.now();
try {
  if (!BASE) {
    srv = await bootServer({ stores: "axe", env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0" } });
    BASE = srv.url;
  }
  let pages = process.env.AXE_PAGES ? process.env.AXE_PAGES.split(",").map((s) => s.trim()).filter(Boolean) : null;
  if (!pages) {
    const xml = await (await fetch(`${BASE}/sitemap.xml`)).text();
    const listed = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
    const inSitemap = new Set(listed);
    pages = [...FIXED.filter((p) => inSitemap.has(p) || p === "/"), ...FAMILIES.map((re) => listed.find((p) => re.test(p))).filter(Boolean)];
    if (pages.length < 24) fail(`only ${pages.length} pages to read: the sitemap was not read`);
  }
  browser = await chromium.launch();
  for (const [width, scheme] of [[1440, "light"], [375, "dark"]]) {
    // bypassCSP: axe is injected by the test; the page keeps its own policy for everything else.
    const ctx = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: scheme, bypassCSP: true });
    const page = await ctx.newPage();
    let read = 0;
    for (const path of pages) {
      try {
        const res = await page.goto(`${BASE}${path}`, { waitUntil: "load", timeout: PAGE_DEADLINE_MS });
        if (!res || res.status() !== 200) { fail(`${path} @${width} ${scheme}: answered ${res ? res.status() : "nothing"}`); continue; }
        // Read the page as a visitor meets it: once site-chrome.js's passes are done
        // (it marks a table that scrolls sideways focusable after fonts and wrap settle).
        await page.waitForFunction(() => document.documentElement.getAttribute("data-wrap-passes") === "done", null, { timeout: PAGE_DEADLINE_MS }).catch(() => {});
        await page.waitForTimeout(400);
        await page.addScriptTag({ content: axeSource });
        const result = await page.evaluate(async (tags) => {
          // eslint-disable-next-line no-undef
          const r = await axe.run(document, { runOnly: { type: "tag", values: tags }, resultTypes: ["violations"] });
          return r.violations.map((v) => ({ id: v.id, impact: v.impact, count: v.nodes.length, first: (v.nodes[0]?.target || []).join(" "), summary: (v.nodes[0]?.failureSummary || "").split("\n").slice(0, 2).join(" ") }));
        }, TAGS);
        read++;
        for (const v of result) fail(`${path} @${width} ${scheme}: ${v.id} (${v.impact}, ${v.count} node${v.count === 1 ? "" : "s"}, first ${v.first}): ${v.summary.slice(0, 200)}`);
      } catch (e) { fail(`${path} @${width} ${scheme}: ${String(e.message).split("\n")[0].slice(0, 160)}`); }
    }
    console.log(`@${width} ${scheme}: ${read} of ${pages.length} pages read`);
    // The check can fail: an unlabeled field and an image with no text are both reported.
    try {
      await page.setContent(`<!doctype html><html lang="en"><head><title>control</title></head><body><main><input type="text"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></main></body></html>`);
      await page.addScriptTag({ content: axeSource });
      const ids = await page.evaluate(async (tags) => (await axe.run(document, { runOnly: { type: "tag", values: tags } })).violations.map((v) => v.id), TAGS); // eslint-disable-line no-undef
      if (ids.includes("label") && ids.includes("image-alt")) ok(`control @${width}: an unlabeled field and an image with no text are reported (${ids.join(", ")})`);
      else fail(`control @${width}: axe did not report an unlabeled field and an image with no text (${ids.join(", ") || "nothing"})`);
    } catch (e) { fail(`control @${width}: ${String(e.message).split("\n")[0].slice(0, 160)}`); }
    await ctx.close();
  }
} catch (e) {
  fail(String(e && e.stack || e).slice(0, 600));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (srv) await srv.stop().catch(() => {});
}
console.log(`\n${failures ? `FAIL - ${failures} finding${failures === 1 ? "" : "s"}` : "PASS - no axe violation (WCAG 2.2 AA) on the pages read"} (${Math.round((Date.now() - started) / 1000)} s)`);
process.exit(failures ? 1 : 0);
