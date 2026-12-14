#!/usr/bin/env node
// Tap targets, measured: every hand-written page in the sitemap and every
// /docs/<wiki page> is laid out in Chromium at 390 px with a touch screen
// (pointer: coarse), and every control a finger presses is read back: a
// button, a field, a select, a summary, a tab, and a link that stands on its
// own (a nav link, a link in a row of links, a link alone in a cell or item).
// Its hit area is the larger of its own box and its padded box; one under
// 44 x 44 px is a finding (DESIGN.md "Controls and focus", --tap-min).
//
// A link inside a sentence is not read: its parent holds text of its own, and
// it is pressed as part of the line (WCAG 2.5.8 excepts inline targets).
//
// A ratchet, not a wall: scripts/tap-target-baseline.json holds the findings
// each page has today. A page over its count fails, a page it does not name is
// held to zero, and no count may exceed main's copy of the file;
// TAP_BASELINE_WRITE=1 writes the lower counts this run measured.
//
//   node scripts/test-tap-targets.js                 (boots its own FREE_MODE server)
//   TAP_PAGES=/,/sell node scripts/test-tap-targets.js
//   TAP_VERBOSE=1 ...                                (print every finding)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_FILE = join(ROOT, "scripts", "tap-target-baseline.json");
const MIN = 44;
const GENERATED = /^\/(tools\/[^/]+|tools\/category\/[^/]+|skills\/[^/]+|reports\/(fund|insider|dossier|sample)\/[^/]+)$/;
const NOT_A_PAGE = /^\/(api\/|\.well-known\/)|\.(txt|md|json|xml)$/i;

let srv = null;
let BASE = process.env.TARGET_URL;
const stop = () => { if (srv) { try { srv.kill("SIGTERM"); } catch {} srv = null; } };
process.on("exit", stop);

async function pages() {
  if (process.env.TAP_PAGES) return process.env.TAP_PAGES.split(",").map((p) => p.trim()).filter(Boolean);
  const xml = await (await fetch(`${BASE}/sitemap.xml`)).text();
  const paths = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => { const u = new URL(m[1].replace(/&amp;/g, "&")); return u.pathname + u.search; });
  let wiki = [];
  try { wiki = readdirSync(join(ROOT, "wiki")).filter((f) => f.endsWith(".md") && !f.startsWith("_")).map((f) => f.slice(0, -3)); } catch {}
  for (const slug of wiki) paths.push(slug === "Home" ? "/docs" : slug === "Adapters" ? "/docs/adapters" : `/docs/${slug}`);
  return [...new Set(paths)].filter((p) => !NOT_A_PAGE.test(p.split("?")[0]) && !GENERATED.test(p.split("?")[0]));
}

// In the page: each standalone control under the floor.
function audit(min) {
  const out = [];
  const visible = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none"; };
  const ownText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && /[\p{L}\p{N}]/u.test(n.nodeValue));
  const sel = "a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab]";
  for (const el of document.querySelectorAll(sel)) {
    if (!visible(el) || el.closest("[aria-hidden=true], .ml-sr, .sr-section")) continue;
    // A skip link sits off screen until it takes focus.
    { const r = el.getBoundingClientRect(); if (r.bottom <= 0 || r.right <= 0 || r.left >= innerWidth) continue; }
    if (el.matches("a[href]")) {
      // A link in running text is pressed as part of its line.
      const p = el.parentElement;
      if (p && (ownText(p) || (getComputedStyle(p).display === "inline" && p.parentElement && ownText(p.parentElement)))) continue;
      if (el.closest("pre, code, p.ml-ph-lede, td p, li p")) continue;
    }
    if (el.matches("input[type=checkbox], input[type=radio]")) {
      // A box is pressed through its label: the label's box is the target.
      const lab = el.closest("label") || (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`));
      if (lab && lab.getBoundingClientRect().height >= min - 0.5) continue;
    }
    const r = el.getBoundingClientRect();
    if (r.height >= min - 0.5 && r.width >= min - 0.5) continue;
    const path = [];
    for (let e = el; e && e !== document.body && path.length < 4; e = e.parentElement) path.unshift(e.tagName.toLowerCase() + (e.id ? `#${e.id}` : "") + (typeof e.className === "string" && e.className.trim() ? "." + e.className.trim().split(/\s+/).slice(0, 2).join(".") : ""));
    out.push({ path: path.join(" > "), text: (el.textContent || el.getAttribute("aria-label") || el.placeholder || "").replace(/\s+/g, " ").trim().slice(0, 50), size: `${Math.round(r.width)}x${Math.round(r.height)}` });
  }
  return out;
}

let failures = 0;
const measured = {};
const lines = {};
try {
  if (!BASE) {
    const booted = await bootServer({ stores: "tap-targets", env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0", DECIDE_SERVICE_URL: "http://127.0.0.1:9", DECIDE_INTERNAL_TOKEN: "tap-targets-decide-token-0123456789" } });
    srv = booted.child; BASE = booted.url;
  }
  const list = await pages();
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, reducedMotion: "reduce" });
    const page = await ctx.newPage();
    const coarse = await (async () => { await page.goto(`${BASE}/`, { waitUntil: "load" }); return page.evaluate(() => matchMedia("(pointer: coarse)").matches); })();
    if (!coarse) { console.log("FAIL - the 390 px context does not read as a touch screen (pointer: coarse)"); failures++; }
    else console.log("ok - the 390 px context reads as a touch screen (pointer: coarse)");
    for (const p of list) {
      try {
        const res = await page.goto(`${BASE}${p}`, { waitUntil: "load", timeout: 60_000 });
        if (!res || res.status() >= 400) continue;
        const found = await page.evaluate(audit, MIN);
        if (found.length) { measured[p] = found.length; lines[p] = found.map((f) => `${p} | ${f.size} | ${f.path} | "${f.text}"`); }
      } catch (e) { console.log(`FAIL - ${p}: ${e.message}`); failures++; }
    }
    await ctx.close();
  } finally { await browser.close(); }
  // The control: a 24 px link alone in a row is found, an inline link in a sentence is not.
  {
    const b2 = await chromium.launch();
    const ctx = await b2.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const pg = await ctx.newPage();
    await pg.setContent(`<main><p>Read <a href="/x">the guide</a> first.</p><div><a href="/y" style="display:inline-block;height:24px">Short</a></div><button style="height:48px;width:120px">Big</button></main>`);
    const f = await pg.evaluate(audit, MIN);
    const okControl = f.length === 1 && f[0].text === "Short";
    console.log(`${okControl ? "ok" : "FAIL"} - control: a 24 px standalone link is found, an inline link and a 48 px button are not (${JSON.stringify(f)})`);
    if (!okControl) failures++;
    await b2.close();
  }
} catch (e) { console.log(`FAIL - ${e?.stack || e}`); failures++; } finally { stop(); }

const readJson = (t) => { try { return JSON.parse(t); } catch { return null; } };
const baseline = (existsSync(BASELINE_FILE) && readJson(readFileSync(BASELINE_FILE, "utf8"))) || { counts: {} };
let over = 0;
for (const p of Object.keys(measured).sort()) {
  const cap = baseline.counts[p] || 0;
  if (measured[p] > cap) { over += measured[p] - cap; console.log(`FAIL - ${p}: ${measured[p]} targets under ${MIN} px, the baseline allows ${cap}`); for (const l of lines[p]) console.log(`       ${l}`); }
  else if (process.env.TAP_VERBOSE === "1") for (const l of lines[p]) console.log(`  held ${l}`);
}
failures += over;
if (process.env.TAP_BASELINE_WRITE === "1" && !process.env.TAP_PAGES) {
  const next = {};
  for (const [p, n] of Object.entries(measured)) { const v = existsSync(BASELINE_FILE) ? Math.min(n, baseline.counts[p] ?? 0) : n; if (v) next[p] = v; }
  const rows = Object.keys(next).sort().map((k) => `  ${JSON.stringify(k)}: ${next[k]}`);
  writeFileSync(BASELINE_FILE, `{\n "note": "Tap targets under 44 px each page has today at 390 px on a touch screen (scripts/test-tap-targets.js). Counts only go down.",\n "counts": {\n${rows.join(",\n")}\n }\n}\n`);
  console.log(`wrote ${BASELINE_FILE}`);
}
{
  let main = null;
  try { main = readJson(execFileSync("git", ["show", "origin/main:scripts/tap-target-baseline.json"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })); } catch {}
  if (!main) console.log("note - main holds no tap-target baseline yet: this file is the first");
  else {
    const rose = Object.entries(baseline.counts).filter(([p, n]) => n > (main.counts[p] || 0)).map(([p, n]) => `${p}: ${n} (main ${main.counts[p] || 0})`);
    console.log(`${rose.length ? "FAIL" : "ok"} - the tap-target baseline holds no count above main's copy${rose.length ? `: ${rose.slice(0, 20).join("; ")}` : ""}`);
    if (rose.length) failures++;
  }
}
const total = Object.values(measured).reduce((a, b) => a + b, 0);
console.log(`\n${Object.keys(measured).length} pages hold ${total} targets under ${MIN} px`);
if (failures) { console.log(`FAIL - ${over} over the baseline, ${failures - over} other failures`); process.exit(1); }
console.log("PASS - every page holds its tap-target baseline");
process.exit(0);
