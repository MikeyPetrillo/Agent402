#!/usr/bin/env node
// Rendered design tokens: what the browser computes is on the DESIGN.md tokens.
//
// scripts/test-design-tokens.js reads the page modules' source and refuses a
// literal color or font size. It cannot see what a rule computes to: an `em`
// size, a browser default on an unstyled control, a size inherited from the
// wrong parent, a color that reaches the page through a class. This lays the
// pages out in Chromium at 375 and 1440 px and reads the computed styles:
//
//   size    the computed font-size of every element that shows text of its
//           own is a --fs-* step resolved on :root, or the relative size the
//           scale itself declares over a step (inline code's .88em)
//   serif   text in the display serif computes to --fs-4xl or more (D-13)
//   panel   text in --accent never sits on a dark panel ground (--panel,
//           --obsidian-bg): there it is --accent-lit
//   color   the computed color of that text, and every painted
//           background-color, is the value of a color token. DESIGN.md allows
//           an rgba() overlay and a color-mix() over a token: a color with
//           alpha below 1 and a color() result are those, and are not read.
//
// The allowed sets are read from the served stylesheet in the page (every
// custom property the shell declares, resolved by the browser for the theme
// drawn), never typed here.
//
// Pages: the pages the source guard's modules render, by the table that maps
// a path to its module (src/page-dates.js PAGE_SOURCES), plus one page of each
// generated family (a tool, a category, a skill pack, a guide, an explainer,
// an integration, a blog post, a docs page, a sample report).
//
// Not read, each for a reason: SVG and canvas (user units and the brand mark,
// which the source guard exempts as rasterized art), text the page hides or
// clips to a pixel for screen readers, a control that draws no typed text (a
// checkbox, a radio), and the elements under [data-tokens-off] (none today; a
// categorical chart palette would be one).
//
// One browser, pages in sequence, a deadline per page and one for the run.
//
//   node scripts/test-rendered-tokens.js                (boots its own FREE_MODE server)
//   TARGET_URL=http://127.0.0.1:3000 node scripts/test-rendered-tokens.js
//   TOKENS_PAGES=/,/sell TOKENS_WIDTHS=375 ...          (narrow a run while fixing)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { chromium } from "playwright";
import { bootServer } from "./lib/boot-server.js";
import { PAGE_SOURCES, FAMILY_SOURCES } from "../src/page-dates.js";

const WIDTHS = (process.env.TOKENS_WIDTHS || "375,1440").split(",").map(Number);
const PAGE_DEADLINE_MS = Number(process.env.TOKENS_PAGE_DEADLINE_MS || 45_000);
const RUN_DEADLINE_MS = Number(process.env.TOKENS_RUN_DEADLINE_MS || 12 * 60_000);
const NOT_A_PAGE = /^\/(api\/|\.well-known\/)|\.(txt|md|json|xml)$/i;

let srv = null;
let BASE = process.env.TARGET_URL;
async function boot() {
  srv = await bootServer({ stores: "rendered-tokens", env: { BASE_URL: "http://127.0.0.1:10402", FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0" } });
  BASE = srv.url;
}

/** The pages to read: every mapped page, and the first sitemap page of each generated family. */
async function pagesToRead() {
  if (process.env.TOKENS_PAGES) return process.env.TOKENS_PAGES.split(",").map((s) => s.trim()).filter(Boolean);
  const xml = await (await fetch(`${BASE}/sitemap.xml`)).text();
  const listed = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
  const inSitemap = new Set(listed);
  // A mapped page the running server does not list (a product that is off) is not read.
  const mapped = Object.keys(PAGE_SOURCES).filter((p) => !NOT_A_PAGE.test(p) && inSitemap.has(p));
  const families = [...FAMILY_SOURCES.map(([prefix]) => prefix), "/tools/", "/tools/category/", "/docs/", "/reports/sample/"];
  const samples = families.map((prefix) => listed.find((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/") && !mapped.includes(p))).filter(Boolean);
  return [...new Set([...mapped, ...samples])];
}

// Runs in the page. Returns { sizes, colors, problems } for one layout.
function audit() {
  const root = document.documentElement;
  // Every custom property the served stylesheets declare.
  const names = new Set();
  const walk = (rules) => {
    for (const rule of rules) {
      if (rule.cssRules) walk(rule.cssRules);
      const style = rule.style;
      if (!style) continue;
      for (let i = 0; i < style.length; i++) if (style[i].startsWith("--")) names.add(style[i]);
    }
  };
  for (const sheet of document.styleSheets) { try { walk(sheet.cssRules); } catch { /* a sheet from another origin */ } }
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none;";
  document.body.appendChild(probe);
  const rootStyle = getComputedStyle(root);
  // The scale: each --fs-* step in px, as the browser resolves it on :root.
  const steps = new Map();
  for (const name of names) {
    if (!name.startsWith("--fs-")) continue;
    probe.style.fontSize = "";
    probe.style.fontSize = `var(${name})`;
    const raw = rootStyle.getPropertyValue(name).trim();
    if (/^[\d.]+px$/.test(raw)) steps.set(name, parseFloat(raw));
  }
  const stepPx = [...steps.values()];
  // The palette: every color a token's value holds, as the browser spells it.
  const palette = new Set();
  const spell = (value) => { probe.style.color = ""; probe.style.color = value; return probe.style.color ? getComputedStyle(probe).color : null; };
  for (const name of names) {
    const raw = rootStyle.getPropertyValue(name).trim();
    if (!raw) continue;
    const whole = spell(raw);
    if (whole) { palette.add(whole); continue; }
    // A gradient, a shadow or a border shorthand: each color inside it.
    for (const m of raw.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^()]*\)/g)) { const c = spell(m[0]); if (c) palette.add(c); }
  }
  // The serif's floor (--fs-4xl) and the accent and panel grounds, as resolved here.
  const serifFloor = steps.get("--fs-4xl") || 48;
  const tokenColor = (name) => { const raw = rootStyle.getPropertyValue(name).trim(); return raw ? spell(raw) : null; };
  const accentColor = tokenColor("--accent");
  const panelGrounds = new Set(["--panel", "--obsidian-bg"].map(tokenColor).filter(Boolean));
  probe.remove();
  const near = (a, b) => Math.abs(a - b) < 0.06;
  const onScale = (px) => stepPx.some((s) => near(s, px));
  // The relative sizes the token file declares: inline code at .88em of its
  // paragraph's step (nested once at most), and a sup or sub under its parent's size.
  const sizeOk = (el, px) => {
    if (onScale(px)) return true;
    const parent = el.parentElement ? parseFloat(getComputedStyle(el.parentElement).fontSize) : 0;
    if (el.closest("code, kbd, samp, pre") && stepPx.some((s) => near(s * 0.88, px) || near(s * 0.88 * 0.88, px))) return true;
    if (el.closest("sup, sub") && parent && px < parent) return true;
    return false;
  };
  const opaque = (c) => { const m = c.match(/^rgba?\(([^)]+)\)$/); if (!m) return null; const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number); return p.length < 4 || p[3] >= 1 ? `rgb(${p[0]}, ${p[1]}, ${p[2]})` : false; };
  const colorOk = (c) => {
    if (!c || c === "transparent" || c.startsWith("color(") || c.startsWith("color-mix(") || c.startsWith("oklab(") || c.startsWith("oklch(")) return true;
    const solid = opaque(c);
    if (solid === false) return true;   // an overlay: alpha below 1
    if (solid === null) return true;    // not an rgb() spelling: nothing a literal hex computes to
    return palette.has(solid);
  };
  const SKIP = "svg, canvas, script, style, noscript, template, head, option, [data-tokens-off], [aria-hidden='true'], .sr-only, .visually-hidden, .ml-skip";
  const visible = (el, cs) => {
    if (cs.display === "none" || cs.visibility !== "visible" || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    // A box clipped to a pixel is text for a screen reader only: nothing is drawn.
    return r.width > 1 && r.height > 1;
  };
  // Text of its own: a text node, or a control that draws typed text (a
  // checkbox, a radio or a range draws none, and a button's label is its text node).
  const TYPED = new Set(["text", "search", "email", "url", "tel", "number", "password", "date", "datetime-local", "month", "time", "week"]);
  const ownText = (el) => {
    for (const n of el.childNodes) if (n.nodeType === 3 && n.nodeValue.trim()) return true;
    return el.tagName === "TEXTAREA" || el.tagName === "SELECT" || (el.tagName === "INPUT" && TYPED.has(el.type));
  };
  const where = (el) => {
    const cls = typeof el.className === "string" && el.className.trim() ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}` : "";
    const text = (el.textContent || el.value || el.placeholder || "").trim().replace(/\s+/g, " ").slice(0, 32);
    return `<${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${cls}> "${text}"`;
  };
  const problems = new Map();
  const note = (kind, value, el) => { const key = `${kind} ${value}`; const hit = problems.get(key); if (hit) hit.count++; else problems.set(key, { kind, value, count: 1, first: where(el) }); };
  // The painted ground under an element: the nearest ancestor-or-self with an opaque background.
  const groundOf = (el) => { for (let a = el; a && a !== document.documentElement; a = a.parentElement) { const bg = opaque(getComputedStyle(a).backgroundColor); if (bg) return bg; } return null; };
  let read = 0;
  for (const el of document.body.querySelectorAll("*")) {
    if (el.closest(SKIP)) continue;
    const cs = getComputedStyle(el);
    if (!visible(el, cs)) continue;
    if (ownText(el)) {
      read++;
      const px = parseFloat(cs.fontSize);
      if (!sizeOk(el, px)) note("size", `${Math.round(px * 100) / 100}px`, el);
      if (!colorOk(cs.color)) note("color", cs.color, el);
      // DESIGN.md: the serif is for h1 at --fs-4xl and up only, at every width.
      if (/^["']?Instrument Serif/i.test(cs.fontFamily) && px < serifFloor - 0.5) note("serif-size", `${Math.round(px)}px under --fs-4xl`, el);
      // DESIGN.md: panels never borrow page tokens; accent text on a dark panel is --accent-lit.
      if (accentColor && opaque(cs.color) === accentColor && panelGrounds.has(groundOf(el))) note("accent-on-panel", cs.color, el);
    }
    if (!colorOk(cs.backgroundColor)) note("background", cs.backgroundColor, el);
  }
  // One left edge: at a desktop width the page's h1 starts where the header's
  // brand mark starts (the 1180px container and its gutter), except two
  // templates of their own: the docs layout (its sidebar sits to the left, on
  // /docs/* and /docs/webhooks) and a delivered report, whose h1 heads the
  // report's own card (.report), one position on every report.
  const h1 = document.querySelector("main h1");
  const brand = document.querySelector(".mlc-brand");
  if (h1 && brand && innerWidth >= 1200 && !h1.closest(".ml-docs-main, .ml-wh-grid, .report") && h1.getBoundingClientRect().width > 0) {
    const dx = Math.round(h1.getBoundingClientRect().left - brand.getBoundingClientRect().left);
    if (Math.abs(dx) > 2) note("left-edge", `h1 ${dx > 0 ? "+" : ""}${dx}px from the brand`, h1);
  }
  return { steps: stepPx.length, palette: palette.size, read, problems: [...problems.values()] };
}

const withDeadline = (promise, ms, what) => {
  let timer;
  promise.catch(() => {});
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: no answer within ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
};

let failures = 0;
const fail = (msg) => { failures++; console.error(`FAIL - ${msg}`); };
const started = Date.now();
let browser = null;
try {
  if (!BASE) await boot();
  const PAGES = await pagesToRead();
  if (PAGES.length < (process.env.TOKENS_PAGES ? 1 : 40)) fail(`only ${PAGES.length} pages to read: the page table or the sitemap was not read`);
  browser = await chromium.launch();
  for (const width of WIDTHS) {
    const ctx = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "light" });
    const page = await ctx.newPage();
    let pagesRead = 0, elements = 0;
    for (const path of PAGES) {
      if (Date.now() - started > RUN_DEADLINE_MS) { fail(`the run passed its ${RUN_DEADLINE_MS} ms deadline at ${path} @${width}`); break; }
      try {
        const res = await page.goto(`${BASE}${path}`, { waitUntil: "load", timeout: PAGE_DEADLINE_MS });
        if (!res || res.status() !== 200) { fail(`${path} @${width} answered ${res ? res.status() : "nothing"}`); continue; }
        const r = await withDeadline(page.evaluate(audit), PAGE_DEADLINE_MS, `${path} @${width}`);
        if (r.steps < 10 || r.palette < 20) { fail(`${path} @${width}: the token sets were not read from the stylesheet (${r.steps} steps, ${r.palette} colors)`); continue; }
        if (r.read < 10) { fail(`${path} @${width}: only ${r.read} text elements read`); continue; }
        pagesRead++; elements += r.read;
        for (const p of r.problems) fail(`${path} @${width}: ${p.kind} ${p.value} ${p.kind === "serif-size" ? "(the serif is for --fs-4xl and up)" : p.kind === "accent-on-panel" ? "(accent text on a dark panel: use --accent-lit)" : p.kind === "left-edge" ? "(an h1 starts at the container's left edge, under the brand)" : "is not a token value"} (${p.count} element${p.count === 1 ? "" : "s"}, first ${p.first})`);
      } catch (e) { fail(`${path} @${width}: ${String(e.message).split("\n")[0].slice(0, 160)}`); }
    }
    console.log(`@${width}: ${pagesRead} of ${PAGES.length} pages read, ${elements} text elements`);
    // The check can fail: a literal size and a literal color set on the last
    // page read are both reported.
    try {
      const control = await page.evaluate((fn) => {
        const el = [...document.querySelectorAll("main h1, main p, h1, p")].find((x) => x.getBoundingClientRect().height > 0);
        if (!el) return null;
        el.style.fontSize = "13.5px"; el.style.color = "#123456"; el.style.backgroundColor = "#fedcba";
        // A serif label under 4xl, and accent text on a panel: each must be reported.
        const serif = document.createElement("p"); serif.textContent = "Serif control"; serif.style.cssText = "font-family:var(--font-display);font-size:var(--fs-3xl)"; document.body.appendChild(serif);
        const panel = document.createElement("div"); panel.style.background = "var(--panel)"; const acc = document.createElement("p"); acc.textContent = "Accent control"; acc.style.color = "var(--accent)"; panel.appendChild(acc); document.body.appendChild(panel);
        const mh = document.createElement("h1"); mh.textContent = "Edge control"; mh.style.cssText = "margin-left:40px;font-size:var(--fs-3xl)"; const mainEl = document.querySelector("main"); if (mainEl) mainEl.prepend(mh);
        const lit = document.createElement("div"); lit.style.background = "var(--panel)"; const ok = document.createElement("p"); ok.textContent = "Lit control"; ok.style.color = "var(--accent-lit)"; lit.appendChild(ok); document.body.appendChild(lit);
        // eslint-disable-next-line no-new-func
        return new Function(`return (${fn})()`)().problems.map((p) => `${p.kind} ${p.value} ${p.first}`);
      }, audit.toString());
      const seen = (control || []).join("; ");
      if (!control || !/size 13\.5px/.test(seen) || !/color rgb\(18, 52, 86\)/.test(seen) || !/background rgb\(254, 220, 186\)/.test(seen)) fail(`control @${width}: a literal size and literal colors set in the page were not reported (${seen || "nothing"})`);
      else if (width >= 1200 && !/left-edge/.test(seen)) fail(`control @${width}: an h1 moved off the left edge was not reported (${seen})`);
      else if (!/serif-size [^;]*Serif control/.test(seen) || !/accent-on-panel [^;]*Accent control/.test(seen) || /Lit control/.test(seen)) fail(`control @${width}: a small serif and accent text on a panel were not both reported, or --accent-lit on a panel was (${seen})`);
      else console.log(`ok - control @${width}: a literal size, color and background, a small serif and accent text on a panel are each reported; --accent-lit on a panel is not`);
    } catch (e) { fail(`control @${width}: ${String(e.message).split("\n")[0].slice(0, 160)}`); }
    await ctx.close();
  }
} catch (e) {
  fail(String(e && e.stack || e).slice(0, 600));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (srv) await srv.stop().catch(() => {});
}
console.log(`\n${failures ? `FAIL - ${failures} finding${failures === 1 ? "" : "s"}` : "PASS - computed sizes and colors are token values"} (${Math.round((Date.now() - started) / 1000)} s)`);
process.exit(failures ? 1 : 0);
