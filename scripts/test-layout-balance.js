#!/usr/bin/env node
// Layout balance: no page sets a short column beside a much taller one at
// desktop width, leaving a blank column the height of a screen or more.
//
// The class this guards: the home page's start band put a figure row a fifth
// the height of the live panel beside it, and /decide set its hero text beside
// a plan four times its height (owner report, 2026-12-11). Both are a grid or
// flex row whose children share a row; one is at least 200px wide and less
// than half as tall as its neighbor, and the gap between them is 300px or more
// on a row 400px or taller.
//
// Read in Chromium at 1440 px on every page the sitemap lists, except the
// generated families (tools, categories, skill packs, reports, docs, guides,
// integrations, blog posts), of which the first three of each are read, and on
// /decide, rendered from its module when the server does not serve it (the
// decide tools are off in CI).
//
// Not a finding, each for a reason: a child that is position: sticky, or whose
// first child is (a table of contents or a side nav follows the reader down the
// page), and a row marked data-layout-pair (a tool's input beside the output a
// run fills). A side that is a stack of cards beside one tall item (the /start
// video) is measured as the whole stack, not its first card.
//
//   node scripts/test-layout-balance.js                    (boots its own FREE_MODE server)
//   TARGET_URL=http://127.0.0.1:3000 node scripts/test-layout-balance.js
//   LAYOUT_PAGES=/,/decide node scripts/test-layout-balance.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { chromium } from "playwright";
import { bootServer } from "./lib/boot-server.js";

const PAGE_DEADLINE_MS = Number(process.env.LAYOUT_PAGE_DEADLINE_MS || 45_000);
const FAMILIES = [/^\/tools\/category\//, /^\/tools\//, /^\/skills\//, /^\/reports\//, /^\/docs\//, /^\/guides\//, /^\/integrations\//, /^\/blog\//, /^\/learn\//, /^\/free-tools\//];
const PER_FAMILY = 3;
const PROBE_PATH = "/__layout-balance-probe";

let failures = 0;
const fail = (m) => { failures++; console.error(`FAIL - ${m}`); };
const ok = (m) => console.log(`ok - ${m}`);

// Runs in the page: every row of a grid or flex container whose children are
// unbalanced as described above.
function findImbalance() {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
  const sticky = (el) => getComputedStyle(el).position === "sticky" || (el.firstElementChild && getComputedStyle(el.firstElementChild).position === "sticky");
  const name = (el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${typeof el.className === "string" && el.className.trim() ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}` : ""}`;
  const out = [];
  for (const el of document.querySelectorAll("body *")) {
    if (!vis(el) || el.closest("[data-layout-pair]")) continue;
    const d = getComputedStyle(el).display;
    if (!/grid|flex/.test(d) || el.children.length < 2) continue;
    const rows = new Map();
    for (const k of el.children) {
      if (!vis(k)) continue;
      const r = k.getBoundingClientRect();
      const key = Math.round(r.top / 8);
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push({ k, r });
    }
    for (const row of rows.values()) {
      if (row.length < 2) continue;
      const tall = row.reduce((a, b) => (b.r.height > a.r.height ? b : a));
      const short = row.reduce((a, b) => (b.r.height < a.r.height ? b : a));
      // The short side's column: siblings under it, in its width, that sit within the tall side's height. Only
      // their own heights count, so a stack that leaves the column mostly blank is still reported.
      const filled = [...el.children].filter((k) => k !== tall.k && vis(k)).map((k) => k.getBoundingClientRect())
        .filter((r) => Math.abs(r.left - short.r.left) < 8 && r.top >= short.r.top - 1 && r.top < tall.r.bottom).reduce((n, r) => n + r.height, 0);
      if (filled / tall.r.height >= 0.5 && tall.r.height - filled < 300) continue;
      if (tall.r.height < 400 || tall.r.height - short.r.height < 300 || short.r.height / tall.r.height >= 0.5 || short.r.width < 200) continue;
      if (row.some((x) => sticky(x.k))) continue;
      out.push(`${name(el)} (${Math.round(short.r.width)}x${Math.round(short.r.height)} beside ${Math.round(tall.r.width)}x${Math.round(tall.r.height)})`);
    }
  }
  return out;
}

let srv = null;
let BASE = process.env.TARGET_URL;
let browser = null;
const started = Date.now();
try {
  if (!BASE) {
    srv = await bootServer({ stores: "layout", env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0" } });
    BASE = srv.url;
  }
  let pages = process.env.LAYOUT_PAGES ? process.env.LAYOUT_PAGES.split(",").map((s) => s.trim()).filter(Boolean) : null;
  if (!pages) {
    const xml = await (await fetch(`${BASE}/sitemap.xml`)).text();
    const listed = [...new Set([...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname))].filter((p) => !/\.(txt|md|json|xml)$/.test(p));
    const taken = new Map();
    pages = listed.filter((p) => {
      const fam = FAMILIES.find((re) => re.test(p));
      if (!fam) return true;
      const n = taken.get(fam) || 0;
      taken.set(fam, n + 1);
      return n < PER_FAMILY;
    });
    if (pages.length < 40) fail(`only ${pages.length} pages to read: the sitemap was not read`);
    if (!pages.includes("/decide")) pages.push("/decide");
  }
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  // /decide is served only while the decide tools are listed; render the module
  // itself on this origin (same stylesheet and scripts) when the server does not.
  const decideServed = (await fetch(`${BASE}/decide`)).status === 200;
  if (!decideServed) {
    const { decidePage } = await import("../src/decide-page.js");
    // The page's example plan is drawn from the catalog: read it from the server
    // so the plan block is the height a visitor sees.
    const endpoints = (await (await fetch(`${BASE}/api/pricing`)).json()).endpoints || [];
    const catalog = Object.fromEntries(endpoints.filter((d) => d && d.slug).map((d) => [`${d.method} ${d.path}`, d]));
    if (!catalog["GET /api/sanctions/wallet"]) fail("/api/pricing did not list the tools /decide's example plan draws on");
    const html = decidePage(BASE, catalog);
    await page.route(`${BASE}${PROBE_PATH}`, (r) => r.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html }));
  }
  let read = 0;
  for (const path of pages) {
    const url = path === "/decide" && !decideServed ? `${BASE}${PROBE_PATH}` : `${BASE}${path}`;
    try {
      const res = await page.goto(url, { waitUntil: "load", timeout: PAGE_DEADLINE_MS });
      if (!res || res.status() !== 200) { fail(`${path}: answered ${res ? res.status() : "nothing"}`); continue; }
      await page.waitForFunction(() => document.documentElement.getAttribute("data-wrap-passes") === "done", null, { timeout: 8000 }).catch(() => {});
      const found = await page.evaluate(findImbalance);
      read++;
      if (found.length) fail(`${path} at 1440 px: a short column beside a much taller one: ${found.slice(0, 3).join("; ")}`);
    } catch (e) { fail(`${path}: ${String(e.message).split("\n")[0].slice(0, 160)}`); }
  }
  ok(`${read} of ${pages.length} pages read at 1440 px${decideServed ? "" : " (/decide rendered from its module)"}`);
  // The check can fail: a 300px column beside a 900px one is reported; the same
  // pair with the short side sticky, or the row marked as a pair, is not.
  {
    const cell = (h, extra = "") => `<div style="height:${h}px;${extra}"></div>`;
    await page.setContent(`<!doctype html><html lang="en"><body style="margin:0">
      <div id="bad" style="display:grid;grid-template-columns:1fr 1fr;width:1100px">${cell(200)}${cell(900)}</div>
      <div id="stuck" style="display:grid;grid-template-columns:1fr 1fr;width:1100px">${cell(200, "position:sticky;top:0")}${cell(900)}</div>
      <div id="pair" data-layout-pair style="display:grid;grid-template-columns:1fr 1fr;width:1100px">${cell(200)}${cell(900)}</div>
      <div id="stack" style="display:grid;grid-template-columns:1fr 1fr;width:1100px"><div style="height:900px;grid-row:span 4"></div>${cell(200).repeat(4)}</div>
      <div id="thin" style="display:grid;grid-template-columns:1fr 1fr;width:1100px"><div style="height:900px;grid-row:span 2"></div>${cell(200).repeat(2)}</div>
      <div id="even" style="display:grid;grid-template-columns:1fr 1fr;width:1100px">${cell(800)}${cell(900)}</div></body></html>`);
    const seen = (await page.evaluate(findImbalance)).join(" ");
    if (/div#bad/.test(seen) && /div#thin/.test(seen) && !/#stuck|#pair|#stack|#even/.test(seen)) ok("control: an unbalanced row and a short stack are reported; a sticky side, a marked pair, a stack as tall as its neighbor and an even row are not");
    else fail(`control: expected only div#bad and div#thin, read: ${seen || "nothing"}`);
  }
  await ctx.close();
} catch (e) {
  fail(String(e && e.stack || e).slice(0, 600));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (srv) await srv.stop().catch(() => {});
}
console.log(`\n${failures ? `FAIL - ${failures} finding${failures === 1 ? "" : "s"}` : "PASS - no page sets a short column beside a much taller one"} (${Math.round((Date.now() - started) / 1000)} s)`);
process.exit(failures ? 1 : 0);
