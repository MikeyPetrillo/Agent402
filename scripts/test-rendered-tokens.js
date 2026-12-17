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
//   panel   text in --accent never sits on a dark panel ground (--panel, or
//           a gradient whose every stop is dark: --obsidian-bg and the dark
//           milled surface): there it is --accent-lit
//   radius  a field, select, text area, button, paired card or card (a
//           padded box that draws its edge and holds a heading or link) is
//           round (--radius or the pill), never square, at either width
//   heads   every table head, column or row, is 2xs mono uppercase at 500
//   head    trail to h1 is --crumb-gap; h1 to lede, and h1 to a meta line
//           and that line to the lede, are --h1-gap; a paragraph right
//           under the h1 is marked as its lede
//   code    every code block in main reads at --fs-sm
//   h1      a serif h1 at --fs-4xl, a Geist h1 at --fs-3xl or under, line
//           height set (the home hero is its own)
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
  // Named templates a family sample may miss: the dossier (a report whose head carries a meta line and
  // cited sources) is read on every run.
  const named = ["/reports/sample/dossier"].filter((p) => inSitemap.has(p));
  return [...new Set([...mapped, ...samples, ...named])];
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
  // The painted ground under an element: the nearest ancestor-or-self with an
  // opaque background color or a gradient. A gradient whose every stop is dark
  // (an obsidian or milled panel: --obsidian-bg is a gradient, so it has no
  // background color to read) is a panel ground.
  const lum = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return 1; const [r, g, b] = m[1].split(/[\s,/]+/).filter(Boolean).slice(0, 3).map((v) => { const x = Number(v) / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const PANEL = "panel-gradient";
  const groundOf = (el) => {
    for (let a = el; a && a !== document.documentElement; a = a.parentElement) {
      const cs = getComputedStyle(a);
      const bg = opaque(cs.backgroundColor);
      if (bg) return bg;
      if (/gradient\(/.test(cs.backgroundImage)) { const stops = cs.backgroundImage.match(/rgba?\([^)]*\)/g) || []; return stops.length && stops.every((c) => lum(c) < 0.05) ? PANEL : null; }
    }
    return null;
  };
  panelGrounds.add(PANEL);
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
      if (accentColor && opaque(cs.color) === accentColor) { const g = groundOf(el); if (panelGrounds.has(g)) note("accent-on-panel", g === PANEL ? `${cs.color} on a gradient panel` : cs.color, el); }
    }
    if (!colorOk(cs.backgroundColor)) note("background", cs.backgroundColor, el);
  }
  // Component shapes (DESIGN.md "radius", components): a text field, select,
  // text area or button that draws its own edge (a border or a fill of its
  // own) is round at --radius or --radius-pill, never square; a card of a
  // side-by-side pair is too.
  const radiusPx = parseFloat(rootStyle.getPropertyValue("--radius")) || 4;
  const drawsEdge = (el, cs) => (parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== "none") || (opaque(cs.backgroundColor) && opaque(cs.backgroundColor) !== groundOf(el.parentElement || el));
  const SHAPED = "input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=hidden]):not([type=color]):not([type=file]):not([type=image]), select, textarea, button, .btn, .ml-pair > *";
  for (const el of document.body.querySelectorAll(SHAPED)) {
    if (el.closest(SKIP) || el.closest("table")) continue;
    const cs = getComputedStyle(el);
    if (!visible(el, cs) || !drawsEdge(el, cs)) continue;
    const corners = [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius].map((v) => parseFloat(v) || 0);
    if (corners.every((c) => c < radiusPx - 0.5)) note("radius", `${el.tagName.toLowerCase()} at ${cs.borderTopLeftRadius}`, el);
  }
  // A card (DESIGN.md components.card): a box in the page body at least 160 by
  // 60px that draws its edge on all four sides, or a fill of its own, is round
  // at --radius at every width, the phone's included; a box inside a rounded
  // surface is part of that surface, and a band as wide as the page is a
  // section, not a card.
  const roundedSurface = (el) => {
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const c = getComputedStyle(a);
      if ((parseFloat(c.borderTopLeftRadius) || 0) >= radiusPx - 0.5 && drawsEdge(a, c)) return true;
    }
    return false;
  };
  for (const el of document.querySelectorAll("main div, main section, main article, main aside, main li, main a, main details, main form")) {
    if (el.closest(SKIP) || el.closest("table, pre, .ml-code, svg")) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 160 || r.width > 760 || r.height < 60 || r.width >= innerWidth - 2) continue;
    const cs = getComputedStyle(el);
    if (!visible(el, cs) || parseFloat(cs.paddingTop) < 8 || !el.querySelector("h2, h3, h4, strong, b, a, [class*=title]")) continue;
    const boxed = ["Top", "Right", "Bottom", "Left"].every((side) => parseFloat(cs[`border${side}Width`]) > 0 && cs[`border${side}Style`] !== "none");
    const filled = opaque(cs.backgroundColor) && opaque(cs.backgroundColor) !== groundOf(el.parentElement || el);
    if (!boxed && !filled) continue;
    const corners = [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius].map((v) => parseFloat(v) || 0);
    if (corners.every((c) => c < radiusPx - 0.5) && !roundedSurface(el)) note("radius", `card ${el.tagName.toLowerCase()}${el.className ? "." + String(el.className).trim().split(/\s+/)[0] : ""} at ${cs.borderTopLeftRadius}`, el);
  }
  // One table-head type (components.table.head): every table head, a column
  // head in a header row and a row head beside its cells alike, is 2xs mono,
  // uppercase, at weight 500; a second head style anywhere is a finding.
  const fs2xs = steps.get("--fs-2xs") || 11;
  for (const th of document.body.querySelectorAll("th")) {
    if (th.closest(SKIP)) continue;
    const cs = getComputedStyle(th);
    if (!visible(th, cs) || !th.textContent.trim()) continue;
    if (!/Geist Mono/i.test(cs.fontFamily) || !near(parseFloat(cs.fontSize), fs2xs) || cs.fontWeight !== "500" || cs.textTransform !== "uppercase") note("table-head", `${cs.fontFamily.split(",")[0].replace(/["']/g, "")} ${cs.fontSize} ${cs.fontWeight} ${cs.textTransform}`, th);
  }
  // Control heights (DESIGN.md components.control-height): at a mouse width a
  // button that draws its edge is 36, 44 or 48px tall, and a text field or
  // select 21 to 48px. The header's own controls are the chrome's (their sizes
  // are held by test-a11y-controls.js); a phone's coarse floor is 44px.
  if (innerWidth >= 1200) {
    for (const el of document.body.querySelectorAll("button, .btn, select, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=hidden]):not([type=color]):not([type=file]):not([type=image])")) {
      if (el.closest(SKIP) || el.closest("header, nav, .ml-nav, .ml-mm, table")) continue;
      const cs = getComputedStyle(el);
      if (!visible(el, cs) || !drawsEdge(el, cs)) continue;
      const h = Math.round(el.getBoundingClientRect().height);
      const field = el.matches("select, input");
      if (field ? h < 21 || h > 48 : ![36, 44, 48].includes(h)) note("height", `${el.tagName.toLowerCase()} ${h}px`, el);
    }
  }
  // One code size (DESIGN.md "Code blocks"): every code block reads at --fs-sm.
  const fsSm = steps.get("--fs-sm") || 13;
  for (const pre of document.body.querySelectorAll("main pre")) {
    if (pre.closest(SKIP)) continue;
    const cs = getComputedStyle(pre);
    if (visible(pre, cs) && pre.textContent.trim() && !near(parseFloat(cs.fontSize), fsSm)) note("code-size", cs.fontSize, pre);
  }
  // One h1 scale (DESIGN.md "Type"): a serif h1 at --fs-4xl, a Geist h1 at
  // --fs-3xl or under, never at line height normal; the home hero is its own.
  const fs4 = steps.get("--fs-4xl") || 48, fs3 = steps.get("--fs-3xl") || 38;
  for (const h of document.body.querySelectorAll("main h1")) {
    if (h.closest(SKIP) || h.matches(".ml-hero-h1")) continue;
    const cs = getComputedStyle(h);
    if (!visible(h, cs)) continue;
    const px = parseFloat(cs.fontSize);
    const serifH = /^["']?Instrument Serif/i.test(cs.fontFamily);
    if (serifH ? !near(px, fs4) : px > fs3 + 0.5) note("h1-scale", `${serifH ? "serif" : "Geist"} ${Math.round(px)}px`, h);
    if (cs.lineHeight === "normal") note("h1-scale", "line height normal", h);
  }
  // No h2, h3 or h4 at line height normal either: the shell sets one for a
  // heading a module leaves unset, so only a module that sets normal fails.
  for (const h of document.body.querySelectorAll("main h2, main h3, main h4")) {
    if (h.closest(SKIP)) continue;
    const cs = getComputedStyle(h);
    if (visible(h, cs) && cs.lineHeight === "normal") note("h1-scale", `${h.tagName.toLowerCase()} line height normal`, h);
  }
  // One page head (DESIGN.md "One page head"): where a trail sits right over
  // the page's first h1, the gap between them is --crumb-gap, whatever the
  // page's own padding (the shell's markPageHead), and a lede right under the
  // h1 starts --h1-gap below it.
  {
    const crumb = document.querySelector('main nav[aria-label="Breadcrumb"], .ml-crumb-auto nav[aria-label="Breadcrumb"]');
    const hh = document.querySelector("main h1.ml-ph-h1");
    const gapPx = parseFloat(rootStyle.getPropertyValue("--crumb-gap")) || 16;
    const h1GapPx = parseFloat(rootStyle.getPropertyValue("--h1-gap")) || 16;
    // The /101 deck centers each slide's headline in a full-screen slide (a template of its own).
    if (crumb && hh && !hh.closest(".s101-slide") && crumb.getBoundingClientRect().height > 0 && hh.getBoundingClientRect().height > 0) {
      // A line kept above the h1 (a page whose text is pinned to its date) is spaced like the trail.
      const above = hh.previousElementSibling && hh.previousElementSibling.classList.contains("ml-ph-kept") ? hh.previousElementSibling : crumb;
      const gap = Math.round(hh.getBoundingClientRect().top - above.getBoundingClientRect().bottom);
      if (Math.abs(gap - gapPx) > 2) note("page-head", `trail to h1 ${gap}px (want ${gapPx})`, hh);
      // h1 to lede is --h1-gap; a meta line between them (a date, a row of facts) sits --h1-gap under the
      // h1 and the lede --h1-gap under it. A paragraph right under the h1 (or its meta line) is the lede and
      // is marked as one, so no page's lede escapes the rule.
      const shown = (e) => e && e.getBoundingClientRect().height > 0;
      let next = hh.nextElementSibling;
      while (next && !shown(next) && !next.matches("p")) next = next.nextElementSibling;
      const meta = next && next.classList.contains("ml-ph-meta") && shown(next) ? next : null;
      const lede = meta ? meta.nextElementSibling : next;
      // One line set between the h1 and a paragraph (a date row, a price badge) is the head's meta line and
      // is marked as one, so its gaps are read too.
      if (!meta && next && !next.matches("p") && shown(next) && next.getBoundingClientRect().height <= 120 && next.nextElementSibling && next.nextElementSibling.matches("p") && shown(next.nextElementSibling)) note("page-head", `a ${next.tagName.toLowerCase()} between the h1 and its lede is not marked as the head's meta line`, next);
      const gapOf = (a, b) => Math.round(b.getBoundingClientRect().top - a.getBoundingClientRect().bottom);
      if (meta && Math.abs(gapOf(hh, meta) - h1GapPx) > 2) note("page-head", `h1 to meta ${gapOf(hh, meta)}px (want ${h1GapPx})`, meta);
      if (lede && lede.matches("p") && shown(lede)) {
        if (!lede.classList.contains("ml-ph-lede")) note("page-head", "a paragraph under the h1 is not marked as its lede", lede);
        else if (Math.abs(gapOf(meta || hh, lede) - h1GapPx) > 2) note("page-head", `${meta ? "meta" : "h1"} to lede ${gapOf(meta || hh, lede)}px (want ${h1GapPx})`, lede);
      }
    }
  }
  // One left edge: at a desktop width the page's h1 starts where the header's
  // brand mark starts (the 1180px container and its gutter), except two
  // templates of their own: the docs layout (its sidebar sits to the left, on
  // /docs/* and /docs/webhooks) and a delivered report, whose h1 heads the
  // report's own card (.report), one position on every report.
  const h1 = document.querySelector("main h1");
  const brand = document.querySelector(".mlc-brand");
  // On a phone the same edge is the 16px gutter the brand sits on: no page
  // column keeps its desktop inset there (the left-edge rule at 375 px).
  if (h1 && brand && (innerWidth >= 1200 || innerWidth <= 600) && !h1.closest(".ml-docs-main, .ml-wh-grid, .report") && h1.getBoundingClientRect().width > 0) {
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
        for (const p of r.problems) fail(`${path} @${width}: ${p.kind} ${p.value} ${p.kind === "serif-size" ? "(the serif is for --fs-4xl and up)" : p.kind === "accent-on-panel" ? "(accent text on a dark panel: use --accent-lit)" : p.kind === "left-edge" ? "(an h1 starts at the container's left edge, under the brand)" : p.kind === "radius" ? "(a control or card that draws its edge is round at --radius)" : p.kind === "table-head" ? "(a table head, column or row, is 2xs mono uppercase at 500)" : p.kind === "page-head" ? "(trail to h1 is --crumb-gap; h1, meta line and lede each --h1-gap apart)" : p.kind === "height" ? "(a button is 36, 44 or 48px; a field 21 to 48px)" : p.kind === "code-size" ? "(a code block reads at --fs-sm)" : p.kind === "h1-scale" ? "(serif h1 at --fs-4xl, Geist h1 at --fs-3xl or under, line height set)" : "is not a token value"} (${p.count} element${p.count === 1 ? "" : "s"}, first ${p.first})`);
      } catch (e) { fail(`${path} @${width}: ${String(e.message).split("\n")[0].slice(0, 160)}`); }
    }
    console.log(`@${width}: ${pagesRead} of ${PAGES.length} pages read, ${elements} text elements`);
    // The check can fail: a literal size and a literal color set on the last
    // page read are both reported.
    try {
      const control = await page.evaluate((fn) => {
        const el = [...document.querySelectorAll("main h1, main p, h1, p")].find((x) => x.getBoundingClientRect().height > 0);
        if (!el) return null;
        // Set with !important: the element can be one a phone rule sizes with !important (the home hero's
        // h1 at 375px, .ml-hero-h1 in ledger-chrome.js), which a plain inline size would not beat, so the
        // control would depend on which page was read last.
        el.style.setProperty("font-size", "13.5px", "important"); el.style.setProperty("color", "#123456", "important"); el.style.setProperty("background-color", "#fedcba", "important");
        // A serif label under 4xl, and accent text on a panel: each must be reported.
        const serif = document.createElement("p"); serif.textContent = "Serif control"; serif.style.cssText = "font-family:var(--font-display);font-size:var(--fs-3xl)"; document.body.appendChild(serif);
        const panel = document.createElement("div"); panel.style.background = "var(--panel)"; const acc = document.createElement("p"); acc.textContent = "Accent control"; acc.style.color = "var(--accent)"; panel.appendChild(acc); document.body.appendChild(panel);
        const mh = document.createElement("h1"); mh.textContent = "Edge control"; mh.style.cssText = "margin-left:40px;font-size:var(--fs-3xl)"; const mainEl = document.querySelector("main"); if (mainEl) mainEl.prepend(mh);
        const sq = document.createElement("input"); sq.type = "text"; sq.setAttribute("aria-label", "Square control"); sq.style.cssText = "border:1px solid var(--control);border-radius:0"; document.body.appendChild(sq);
        const tb = document.createElement("table"); tb.innerHTML = "<thead><tr><th>Bold head control</th></tr></thead>"; tb.querySelector("th").style.setProperty("font-weight", "700", "important"); document.body.appendChild(tb);
        const mainEl2 = document.querySelector("main") || document.body; const cp = document.createElement("pre"); cp.textContent = "Small code control"; cp.style.fontSize = "var(--fs-xs)"; mainEl2.appendChild(cp);
        const sc = document.createElement("div"); sc.style.cssText = "width:300px;min-height:80px;padding:18px;border:1px solid var(--hairline);border-radius:0"; sc.innerHTML = '<a href="#">Square card control</a>'; mainEl2.appendChild(sc);
        const rt = document.createElement("table"); rt.innerHTML = "<tbody><tr><th scope=row>Row head control</th><td>v</td></tr></tbody>"; rt.querySelector("th").style.setProperty("text-transform", "none", "important"); mainEl2.appendChild(rt);
        const hb = document.createElement("button"); hb.textContent = "Short button control"; hb.style.cssText = "border:1px solid var(--control);border-radius:var(--radius);height:30px;min-height:0;padding:0 8px;line-height:1"; mainEl2.appendChild(hb);
        const bh = document.createElement("h1"); bh.textContent = "Big h1 control"; bh.style.cssText = "font-family:var(--font-display);font-size:var(--fs-5xl)"; mainEl2.appendChild(bh);
        const obs = document.createElement("div"); obs.style.background = "var(--obsidian-bg)"; const oacc = document.createElement("p"); oacc.textContent = "Obsidian control"; oacc.style.color = "var(--accent)"; obs.appendChild(oacc); document.body.appendChild(obs);
        const lit = document.createElement("div"); lit.style.background = "var(--panel)"; const ok = document.createElement("p"); ok.textContent = "Lit control"; ok.style.color = "var(--accent-lit)"; lit.appendChild(ok); document.body.appendChild(lit);
        // eslint-disable-next-line no-new-func
        return new Function(`return (${fn})()`)().problems.map((p) => `${p.kind} ${p.value} ${p.first}`);
      }, audit.toString());
      const seen = (control || []).join("; ");
      if (!control || !/size 13\.5px/.test(seen) || !/color rgb\(18, 52, 86\)/.test(seen) || !/background rgb\(254, 220, 186\)/.test(seen)) fail(`control @${width}: a literal size and literal colors set in the page were not reported (${seen || "nothing"})`);
      else if (width >= 1200 && !/left-edge/.test(seen)) fail(`control @${width}: an h1 moved off the left edge was not reported (${seen})`);
      else if (!/serif-size [^;]*Serif control/.test(seen) || !/accent-on-panel [^;]*Accent control/.test(seen) || /Lit control/.test(seen)) fail(`control @${width}: a small serif and accent text on a panel were not both reported, or --accent-lit on a panel was (${seen})`);
      else if (!/radius input at 0px/.test(seen) || !/table-head Geist Mono 11px 700 uppercase [^;]*Bold head control/.test(seen) || !/code-size 12px [^;]*Small code control/.test(seen) || !/h1-scale serif 58px [^;]*Big h1 control/.test(seen)) fail(`control @${width}: a square field, a bold column head, small code or a 58px serif h1 was not reported (${seen})`);
      else if (width >= 1200 && !/height button 30px [^;]*Short button control/.test(seen)) fail(`control @${width}: a 30px button was not reported (${seen})`);
      else if (!/radius card div at 0px [^;]*Square card control/.test(seen) || !/table-head [^;]* none [^;]*Row head control/.test(seen)) fail(`control @${width}: a square card or a row head in a second style was not reported (${seen})`);
      else if (!/accent-on-panel [^;]*on a gradient panel [^;]*Obsidian control/.test(seen)) fail(`control @${width}: accent text on an obsidian (gradient) panel was not reported (${seen})`);
      else console.log(`ok - control @${width}: a literal size, color and background, a small serif, accent text on a panel (solid or obsidian), a square field, a bold column head, a row head in a second style, a square card, small code and a 58px serif h1 are each reported; --accent-lit on a panel is not`);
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
