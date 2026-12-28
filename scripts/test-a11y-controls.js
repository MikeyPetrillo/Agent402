#!/usr/bin/env node
// Rendered accessibility checks for the shared controls (DESIGN.md "Controls
// and focus", "Code blocks", "Forms"), read in a real browser in both themes:
//   - the skip link is the first focusable element and lands on <main>;
//   - every focusable element in the nav, main and footer shows a 2px focus
//     ring at 3:1 or more against the ground it sits on;
//   - the boundary of every text input, select and outlined button is 3:1 or
//     more against its ground (WCAG 1.4.11);
//   - links and buttons in the nav, the footer, tool pages and forms are at
//     least 24x24 CSS px, or spaced so a 24px box around each touches no other
//     target (WCAG 2.5.8); a link inside a sentence is exempt;
//   - every code block carries a keyboard-reachable copy button that copies
//     the block and announces it through a live region, and the served HTML
//     (no script) holds the plain <pre> with no button;
//   - prose on long-form pages is set at the prose step (16px);
//   - the card storefront forms tie a visible label to each field and the
//     error line to the field by aria-describedby; no checkout starts here.
//
// Requires a booted server (same TARGET_URL convention as other page tests):
//   FREE_MODE=true PORT=3000 node src/server.js
//   TARGET_URL=http://127.0.0.1:3000 node scripts/test-a11y-controls.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { chromium } from "playwright";
import { stripScripts } from "./lib/html-text.js";

const BASE = process.env.TARGET_URL || "http://127.0.0.1:3000";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const list = (xs, n = 6) => xs.slice(0, n).join(" | ") + (xs.length > n ? ` | ... ${xs.length - n} more` : "");

const TOOL = "/tools/json-validate";
const GUIDE = "/guides/x402-in-5-minutes";
const PAGES = ["/", TOOL, "/docs", "/docs/Architecture", GUIDE, "/how-to-pay", "/start", "/reports", "/monitors", "/pricing", "/search", "/search?q=hash"];
const CODE_PAGES = [TOOL, "/docs", "/docs/Architecture", GUIDE, "/how-to-pay", "/", "/what-is-x402", "/quickstart", "/start", "/integrations/openai", "/learn/mpp"];
const PROSE_PAGES = [[GUIDE, ".gp-body p"], ["/docs/Architecture", ".ml-docs-main p"]];
const FORM_PAGES = ["/reports", "/monitors"];
// The pages of the outside site audit (its render and components passes), for
// the body target size check. /decide is served only while the decide tools
// are live, so it is read when the sitemap lists it.
const BODY_TARGET_PAGES = ["/", "/tools", "/tools/image-thumbnail", "/tools/category/web", "/skills", "/skills/earnings-deep-dive",
  "/playground", "/integrations", "/integrations/openai", "/marketplace", "/marketplace/tools", "/base", "/mpp-marketplace",
  "/leaderboard", "/revenue", "/docs", "/docs/Paying-with-MPP", "/guides/x402-vs-mpp", "/blog/decide-plans-for-agents",
  "/learn/mpp", "/what-is-x402", "/pricing", "/reports", "/reports/sample/dossier", "/monitors",
  "/sell", "/sell/status-words", "/marketplace/seller", "/tollbooth", "/company", "/listed", "/status", "/start", "/quickstart", "/privacy", "/terms",
  "/accessibility", "/weather", "/ai-chat", "/images-and-video", "/faq", "/free-tools", "/free-tools/aqi-calculator", "/free-tools/x402-payment-tester", "/x402-stats"];
if (/<loc>[^<]*\/decide<\/loc>/.test(await (await fetch(`${BASE}/sitemap.xml`)).text().catch(() => ""))) BODY_TARGET_PAGES.push("/decide");

// In-page helpers, installed once per document.
const HELPERS = () => {
  const parse = (s) => {
    const m = String(s).match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const over = (top, under) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 });
  // The grounds an element sits on: walk up to the first opaque color, or the
  // stops of a gradient ground (the milled and obsidian surfaces).
  const grounds = (el, from = el) => {
    const layers = [];
    for (let a = from; a; a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (/gradient/.test(cs.backgroundImage)) {
        const stops = [...cs.backgroundImage.matchAll(/rgba?\([^)]+\)/g)].map((m) => parse(m[0])).filter((c) => c && c.a > 0.5);
        if (stops.length) return stops.map((s) => layers.reduceRight((acc, l) => over(l, acc), { ...s, a: 1 }));
      }
      const c = parse(cs.backgroundColor);
      if (c && c.a > 0) { layers.push(c); if (c.a >= 0.99) break; }
    }
    let base = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i], base);
    return [base];
  };
  const visible = (el) => { const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false; const cs = getComputedStyle(el); return cs.visibility !== "hidden" && cs.display !== "none"; };
  window.__a11y = { parse, ratio, grounds, visible };
};

const browser = await chromium.launch();
try {
  for (const theme of ["light", "dark"]) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    if (theme === "dark") await ctx.addInitScript(() => { try { localStorage.setItem("a402-theme", "dark"); } catch {} });
    await ctx.addInitScript(HELPERS);
    // Nothing on these pages may start a checkout: any request to the buy or
    // subscribe endpoints is refused here and counted.
    let checkoutCalls = 0, refusedOnPurpose = 0;
    await ctx.route(/\/api\/(buy|subscribe|monitors\/subscribe|checkout)/, (r) => { checkoutCalls++; return r.abort(); });
    const page = await ctx.newPage();
    for (const path of PAGES) {
      const res = await page.goto(`${BASE}${path}`, { waitUntil: "load" });
      if (!res || res.status() !== 200) { ok(false, `[${theme}] ${path}: HTTP ${res?.status()}`); continue; }
      await page.waitForTimeout(0);

      // Skip link: the first Tab lands on it, it shows, and it targets <main>.
      await page.keyboard.press("Tab");
      const skip = await page.evaluate(() => {
        const a = document.activeElement;
        const href = a && a.getAttribute("href");
        const target = href && href.startsWith("#") ? document.getElementById(href.slice(1)) : null;
        const r = a ? a.getBoundingClientRect() : null;
        return { tag: a && a.tagName, href, text: a && a.textContent.trim(), targetTag: target && target.tagName, shown: !!r && r.width > 0 && r.top >= 0 && r.bottom <= innerHeight };
      });
      ok(skip.tag === "A" && skip.targetTag === "MAIN" && skip.shown, `[${theme}] ${path}: the first Tab is a visible skip link to <main> (${JSON.stringify(skip)})`);

      // Focus ring on every focusable element in nav, main and footer.
      const ring = await page.evaluate(() => {
        const { ratio, grounds, visible, parse } = window.__a11y;
        const bad = [];
        let n = 0;
        const els = [...document.querySelectorAll("a[href], button, input:not([type=hidden]), select, textarea, summary, [tabindex]:not([tabindex='-1'])")].filter((e) => e.closest("nav, main, footer") && visible(e) && !e.disabled);
        for (const el of els.slice(0, 500)) {
          el.focus({ preventScroll: true });
          if (document.activeElement !== el) continue;
          n++;
          const cs = getComputedStyle(el);
          const w = parseFloat(cs.outlineWidth) || 0;
          const col = parse(cs.outlineColor);
          // The ring sits outside the element (2px offset), on its parent's ground.
          const worst = col ? Math.min(...grounds(el, el.parentElement).map((g) => ratio(col, g))) : 0;
          if (cs.outlineStyle === "none" || w < 2 || worst < 3) bad.push(`${el.tagName.toLowerCase()}${el.className && typeof el.className === "string" ? "." + el.className.split(/\s+/)[0] : ""} "${(el.textContent || el.getAttribute("aria-label") || el.name || "").trim().slice(0, 24)}" ${cs.outlineStyle} ${w}px ${worst.toFixed(2)}:1`);
        }
        document.activeElement && document.activeElement.blur();
        return { n, bad };
      });
      ok(ring.n > 0 && ring.bad.length === 0, `[${theme}] ${path}: ${ring.n} focusable elements show a 2px focus ring at 3:1 or more${ring.bad.length ? ` (${ring.bad.length} do not: ${list(ring.bad)})` : ""}`);

      // Control boundaries: inputs, selects and outlined buttons.
      const bounds = await page.evaluate(() => {
        const { ratio, grounds, visible, parse } = window.__a11y;
        const bad = [];
        let n = 0;
        const els = [...document.querySelectorAll("input[type=text], input[type=email], input[type=search], input[type=url], input:not([type]), select, textarea, .btn-secondary")].filter((e) => visible(e) && e.closest("main, nav, footer"));
        for (const el of els) {
          // A borderless field inside a bordered wrapper is bounded by the wrapper.
          let box = el;
          for (let i = 0; i < 2 && box && parseFloat(getComputedStyle(box).borderTopWidth) === 0; i++) box = box.parentElement;
          if (!box || parseFloat(getComputedStyle(box).borderTopWidth) === 0) { bad.push(`${el.tagName.toLowerCase()}#${el.id || el.name || ""} has no boundary`); continue; }
          n++;
          const col = parse(getComputedStyle(box).borderTopColor);
          const outside = Math.min(...grounds(box, box.parentElement).map((g) => ratio(col, g)));
          if (outside < 3) bad.push(`${el.tagName.toLowerCase()}${el.id ? "#" + el.id : el.className ? "." + String(el.className).split(/\s+/)[0] : ""} ${outside.toFixed(2)}:1`);
        }
        return { n, bad };
      });
      if (bounds.n || bounds.bad.length) ok(bounds.bad.length === 0, `[${theme}] ${path}: ${bounds.n} control boundaries clear 3:1 against their ground${bounds.bad.length ? ` (${list(bounds.bad)})` : ""}`);

    }

    // Target size, at desktop and phone width (light theme only: geometry does
    // not change with the theme). Every target in the nav, the footer, a tool
    // page's body and a form is at least 24x24; a link inside a sentence is exempt.
    if (theme === "light") {
      for (const width of [1280, 375]) {
        await page.setViewportSize({ width, height: 900 });
        for (const path of PAGES) {
          await page.goto(`${BASE}${path}`, { waitUntil: "load" });
          if (width < 1100) { await page.click(".ml-burger"); }
          const small = await page.evaluate((isTool) => {
            const { visible } = window.__a11y;
            const inSentence = (a) => {
              const blk = a.parentElement && a.parentElement.closest("p, li, dd, td, figcaption, blockquote");
              if (!blk) return false;
              const text = blk.textContent.replace(/\s+/g, " ").trim();
              const own = a.textContent.replace(/\s+/g, " ").trim();
              return text.length > own.length + 12;
            };
            const scope = (e) => e.closest("nav, footer, .ml-mobile-menu") || (isTool && e.closest("main")) || e.closest("form, .pcard, .field, .manage");
            const targets = [...document.querySelectorAll("a[href], button, input:not([type=hidden]), select")].filter((e) => visible(e) && scope(e) && !(e.tagName === "A" && inSentence(e)) && !e.closest("pre"));
            const bad = [];
            for (const el of targets) {
              const r = el.getBoundingClientRect();
              if (r.width >= 24 && r.height >= 24) continue;
              bad.push(`${el.tagName.toLowerCase()} "${(el.textContent || el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 20)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
            }
            return { n: targets.length, bad };
          }, path.startsWith("/tools/"));
          ok(small.n > 0 && small.bad.length === 0, `${path} at ${width}px: ${small.n} nav, footer, tool-page and form targets are at least 24x24${small.bad.length ? ` (${small.bad.length} are not: ${list(small.bad, 10)})` : ""}`);
        }
      }
      // Every page body's standalone targets too (DESIGN.md "Targets are 24px"):
      // a link, button, field or summary outside a sentence (a link inside p,
      // li, td or dd is exempt) is at least 24x24 on the pages of the site audit.
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const path of BODY_TARGET_PAGES) {
          const res = await page.goto(`${BASE}${path}`, { waitUntil: "load" });
          if (!res || res.status() !== 200) { ok(false, `${path}: answers 200 for the body target check (${res && res.status()})`); continue; }
          const small = await page.evaluate(() => {
            const inter = [...document.querySelectorAll("a[href], button, input, select, textarea, summary, [role=button]")].filter((e) => e.offsetParent !== null);
            const bad = inter.filter((e) => { const r = e.getBoundingClientRect(); /* a 24px box can measure 23.99 at a fractional offset */ return r.width > 0 && (r.width < 23.95 || r.height < 23.95) && !(e.tagName === "A" && e.closest("p, li, td, dd")); });
            return { n: inter.length, bad: bad.map((e) => { const r = e.getBoundingClientRect(); return `${e.tagName.toLowerCase()} "${(e.textContent || e.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 20)}" ${Math.round(r.width)}x${Math.round(r.height)}`; }) };
          });
          ok(small.n > 0 && small.bad.length === 0, `${path} at ${width}px: ${small.n} targets outside running text are at least 24x24${small.bad.length ? ` (${small.bad.length} are not: ${list(small.bad, 8)})` : ""}`);
        }
      }
      await page.setViewportSize({ width: 1280, height: 900 });

      // /start at phone width: a command wraps at its spaces and never splits a
      // token (a split URL or package name pastes broken) unless the token is
      // wider than the line, which breaks after its own marks only; and every
      // button in the page body is at least 44px tall (a comfortable tap target).
      await page.setViewportSize({ width: 375, height: 900 });
      await page.goto(`${BASE}/start`, { waitUntil: "load" });
      const wrapCheck = await page.evaluate(() => {
        const split = [];
        let tokens = 0;
        const pres = [...document.querySelectorAll("main .ml-code-wrap > pre")].filter((p) => window.__a11y.visible(p));
        for (const pre of pres) {
          const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            for (const m of n.data.matchAll(/\S+/g)) {
              tokens++;
              const r = document.createRange();
              r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length);
              const tops = new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top)));
              if (tops.size > 1) split.push(m[0].slice(0, 40));
            }
          }
        }
        return { pres: pres.length, tokens, split, anywhere: pres.filter((p) => getComputedStyle(p).overflowWrap === "anywhere" || getComputedStyle(p).wordBreak === "break-all").length };
      });
      ok(wrapCheck.pres > 0 && wrapCheck.tokens > 0 && wrapCheck.split.length === 0, `/start at 375px: ${wrapCheck.tokens} tokens in ${wrapCheck.pres} command blocks wrap at spaces only${wrapCheck.split.length ? ` (split inside a token: ${list(wrapCheck.split)})` : ""}`);
      ok(wrapCheck.pres > 0 && wrapCheck.anywhere === 0, `/start at 375px: no command block may break anywhere (${wrapCheck.anywhere} of ${wrapCheck.pres} do)`);
      const starts = await page.evaluate(() => [...document.querySelectorAll("main button, main .btn")].filter((e) => window.__a11y.visible(e)).map((e) => ({ t: (e.textContent || e.getAttribute("aria-label") || "").trim().slice(0, 20), h: e.getBoundingClientRect().height })));
      const short = starts.filter((b) => b.h < 44).map((b) => `"${b.t}" ${Math.round(b.h)}px`);
      ok(starts.length > 0 && short.length === 0, `/start at 375px: ${starts.length} buttons in the page body are at least 44px tall${short.length ? ` (${list(short)})` : ""}`);
      await page.goto(`${BASE}${TOOL}`, { waitUntil: "load" });
      // A plain block shows its whole line on a phone and never splits a word: it breaks at spaces and at the
      // seams after a long token's own marks, and anything still too wide scrolls inside its own box.
      const plain = await page.evaluate(() => ({ blocks: [...document.querySelectorAll("main .ml-code:not(.ml-code-wrap) > pre")].filter((p) => window.__a11y.visible(p)).map((p) => { const cs = getComputedStyle(p); return [cs.overflowWrap, cs.whiteSpace, cs.overflowX, p.scrollWidth - p.clientWidth]; }), sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
      ok(plain.blocks.length > 0 && plain.blocks.every(([w, ws, ox, past]) => w !== "anywhere" && ws === "pre-wrap" && ox === "auto" && past <= 1) && plain.sw <= plain.cw + 1, `${TOOL} at 375px: a code block that is not a wrap block shows its whole line, splits no word and does not widen the page (${JSON.stringify(plain)})`);
      await page.setViewportSize({ width: 1280, height: 900 });
    }

    // Code blocks: every <pre> in main sits in the shared component with a copy button.
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(BASE).origin });
    for (const path of CODE_PAGES) {
      await page.goto(`${BASE}${path}`, { waitUntil: "load" });
      const blocks = await page.evaluate(() => {
        const pres = [...document.querySelectorAll("main pre")].filter((p) => window.__a11y.visible(p));
        const missing = pres.filter((p) => { const w = p.closest(".ml-code"); return !w || !w.querySelector("button.ml-code-copy"); }).map((p) => p.textContent.trim().slice(0, 30));
        // One block, one button: a block never sits inside another.
        const doubled = [...document.querySelectorAll("main .ml-code")].filter((b) => b.parentElement.closest(".ml-code") || b.querySelectorAll("button.ml-code-copy").length !== 1).length;
        return { n: pres.length, missing, doubled, live: !!document.querySelector("[aria-live].ml-code-live, .ml-code-live[aria-live]") };
      });
      if (path === "/") { ok(blocks.missing.length === 0, `[${theme}] /: every code block has a copy button (${blocks.n} blocks)`); continue; }
      ok(blocks.n > 0 && blocks.missing.length === 0, `[${theme}] ${path}: all ${blocks.n} code blocks carry a copy button${blocks.missing.length ? ` (missing on: ${list(blocks.missing)})` : ""}`);
      ok(blocks.doubled === 0, `[${theme}] ${path}: no code block is nested in another and each has one copy button (${blocks.doubled} are not)`);
      if (!blocks.n || blocks.missing.length) continue;
      ok(blocks.live, `[${theme}] ${path}: a polite live region announces the copy`);
      if (theme !== "light") continue;
      // Keyboard: Tab reaches the button; Enter copies the block's own text and announces it.
      const btn = page.locator("main .ml-code button.ml-code-copy").first();
      const name = await btn.evaluate((b) => b.getAttribute("aria-label") || b.textContent.trim());
      ok(/copy/i.test(name), `${path}: the copy button has an accessible name ("${name}")`);
      await btn.focus();
      ok(await btn.evaluate((b) => document.activeElement === b && b.tabIndex >= 0), `${path}: the copy button takes keyboard focus`);
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => /copied/i.test((document.querySelector(".ml-code-live") || {}).textContent || ""), null, { timeout: 5000 }).catch(() => {});
      const after = await page.evaluate(async () => ({ live: (document.querySelector(".ml-code-live") || {}).textContent || "", clip: await navigator.clipboard.readText().catch(() => null), text: document.querySelector("main .ml-code pre").textContent }));
      ok(/copied/i.test(after.live), `${path}: the live region says the code was copied ("${after.live}")`);
      ok(after.clip === after.text, `${path}: the clipboard holds the block's text exactly`);
      // No script: the served HTML is the plain block, no dead button.
      const raw = await (await fetch(`${BASE}${path}`)).text();
      ok(/<pre\b/.test(raw) && !/ml-code-copy/.test(stripScripts(raw)), `${path}: without script the block is a plain <pre> with no button in the HTML`);
    }

    // Prose step on long-form pages.
    if (theme === "light") {
      for (const [path, sel] of PROSE_PAGES) {
        await page.goto(`${BASE}${path}`, { waitUntil: "load" });
        const fs = await page.evaluate((s) => { const p = document.querySelector(s); return p ? { size: getComputedStyle(p).fontSize, token: getComputedStyle(document.documentElement).getPropertyValue("--fs-prose").trim() } : null; }, sel);
        ok(fs && fs.size === "16px" && fs.token === "16px", `${path}: prose (${sel}) is set at the 16px prose step (${JSON.stringify(fs)})`);
      }
    }

    // Storefront forms: a visible label per field, the error tied by aria-describedby.
    for (const path of FORM_PAGES) {
      await page.goto(`${BASE}${path}`, { waitUntil: "load" });
      const f = await page.evaluate(() => {
        const bad = [];
        const fields = [...document.querySelectorAll(".pcard input, .manage input")];
        for (const el of fields) {
          const lab = el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (!lab || !window.__a11y.visible(lab) || !lab.textContent.trim()) bad.push(`${el.id || el.name}: no visible <label for>`);
          const ids = (el.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
          const errs = ids.map((i) => document.getElementById(i)).filter(Boolean);
          if (!errs.length) bad.push(`${el.id || el.name}: no aria-describedby target`);
          else if (!errs.some((e) => e.getAttribute("aria-live") || /^(alert|status)$/.test(e.getAttribute("role") || ""))) bad.push(`${el.id || el.name}: the described error line is not announced`);
          if (!el.closest("form")) bad.push(`${el.id || el.name}: not inside a <form>`);
          if (el.closest(".pcard") && !el.required) bad.push(`${el.id || el.name}: not marked required`);
        }
        return { n: fields.length, bad };
      });
      ok(f.n > 0 && f.bad.length === 0, `[${theme}] ${path}: ${f.n} fields have a visible label, an announced error line and a required mark${f.bad.length ? ` (${list(f.bad)})` : ""}`);
      if (theme === "light") {
        // With scripts off a card form cannot start a checkout, so the page says
        // so in a <noscript> line rather than leaving a button that does nothing.
        const raw = await (await fetch(`${BASE}${path}`)).text();
        ok(/<noscript>[^<]*<p[^>]*>[^<]*JavaScript/i.test(raw), `${path}: the served page tells a reader with scripts off that checkout needs JavaScript`);
        // A refused checkout restores the button as it was drawn (its price
        // slot included), so a later tier choice still updates the price.
        const before = await page.evaluate(() => { const b = document.querySelector(".pcard-form button[type=submit]"); return b ? { html: b.innerHTML, price: !!b.querySelector(".bprice") } : null; });
        await page.locator(".pcard-form input").first().fill("AAPL");
        refusedOnPurpose++; // this one request is sent on purpose and refused by the route above
        await page.locator(".pcard-form button[type=submit]").first().click();
        await page.waitForFunction(() => { const b = document.querySelector(".pcard-form button[type=submit]"); return b && !b.disabled && !b.querySelector(".spin"); }, null, { timeout: 10_000 }).catch(() => {});
        const after = await page.evaluate(() => { const b = document.querySelector(".pcard-form button[type=submit]"); return b ? { html: b.innerHTML, price: !!b.querySelector(".bprice"), disabled: b.disabled } : null; });
        ok(before && after && !after.disabled && after.html === before.html && after.price === before.price, `${path}: a refused checkout puts the button back as drawn (${JSON.stringify({ before: before?.price, after: after?.price, same: after?.html === before?.html })})`);
      }
    }
    if (theme === "light") {
      // Enter on an empty field shows the error in the described line and keeps focus on the field; nothing is sent.
      await page.goto(`${BASE}/reports`, { waitUntil: "load" });
      const input = page.locator(".pcard input").first();
      await input.focus();
      await page.keyboard.press("Enter");
      const e = await page.evaluate(() => { const el = document.activeElement; const id = (el.getAttribute("aria-describedby") || "").split(/\s+/)[0]; const err = id && document.getElementById(id); return { focusedInput: el.tagName === "INPUT", err: err ? err.textContent.trim() : "", invalid: el.getAttribute("aria-invalid") }; });
      ok(e.focusedInput && e.err.length > 0 && e.invalid === "true", `/reports: Enter on an empty field shows its error, marks it invalid and keeps focus (${JSON.stringify(e)})`);
    }
    ok(checkoutCalls === refusedOnPurpose, `[${theme}] no checkout request was sent beyond the ${refusedOnPurpose} refused on purpose (${checkoutCalls})`);
    await ctx.close();
  }

  // Header dropdowns (a disclosure): the section word is a link and the caret
  // beside it a button whose aria-expanded follows whether its panel shows.
  // Hover opens the panel; focus alone never does, so the keyboard walks the
  // bar word by word; the button opens it (Enter, Space, ArrowDown); Escape
  // closes it with focus on the button; focus leaving the group or a click
  // outside it closes it.
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/pricing`, { waitUntil: "load" });
    await page.waitForTimeout(0);
    const TOGGLE = '.mlnav-g button.mlnav-toggle[aria-controls="mlnav-dd-tools"]';
    const state = () => page.evaluate((sel) => { const t = document.querySelector(sel); const dd = document.getElementById("mlnav-dd-tools"); const a = document.activeElement; return { expanded: t && t.getAttribute("aria-expanded"), shown: !!dd && getComputedStyle(dd).display !== "none", focused: a === t, inPanel: !!dd && dd.contains(a), word: !!t && t.previousElementSibling === a }; }, TOGGLE);
    const settle = () => page.waitForTimeout(60);
    const s0 = await state();
    ok(s0.expanded === "false" && !s0.shown, `dropdown: a closed panel reads aria-expanded="false" on its button (${JSON.stringify(s0)})`);
    const word = await page.evaluate((sel) => { const t = document.querySelector(sel); const a = t && t.previousElementSibling; return a ? { tag: a.tagName, href: a.getAttribute("href"), expanded: a.getAttribute("aria-expanded"), name: t.getAttribute("aria-label") } : null; }, TOGGLE);
    ok(word && word.tag === "A" && word.href === "/tools" && word.expanded === null && /menu$/.test(word.name || ""), `dropdown: the section word is a plain link to its index and the caret a named button (${JSON.stringify(word)})`);
    await page.hover(TOGGLE); await settle();
    const s1 = await state();
    await page.mouse.move(5, 800); await settle();
    const s2 = await state();
    ok(s1.expanded === "true" && s1.shown && s2.expanded === "false" && !s2.shown, `dropdown: hover opens it and reads "true"; leaving reads "false" (${JSON.stringify([s1, s2])})`);
    await page.evaluate((sel) => document.querySelector(sel).previousElementSibling.focus(), TOGGLE); await settle();
    const s3 = await state();
    // The caret is out of the Tab order: Tab from the word moves to the next section's word.
    await page.keyboard.press("Tab"); await settle();
    const nextWord = await page.evaluate(() => { const a = document.activeElement; return { tag: a.tagName, href: a.getAttribute("href"), cls: a.className }; });
    ok(nextWord.tag === "A" && /ml-nav-link/.test(nextWord.cls) && nextWord.href !== "/tools", `dropdown: Tab from the section word skips the caret to the next header link (${JSON.stringify(nextWord)})`);
    // ArrowDown on the word opens its panel and moves to its first link; Escape shuts it.
    await page.evaluate((sel) => document.querySelector(sel).previousElementSibling.focus(), TOGGLE); await settle();
    await page.keyboard.press("ArrowDown"); await settle();
    const s3b = await state();
    ok(s3b.expanded === "true" && s3b.shown && s3b.inPanel, `dropdown: ArrowDown on the section word opens it and moves focus to its first link (${JSON.stringify(s3b)})`);
    await page.keyboard.press("Escape"); await settle();
    await page.focus(TOGGLE); await settle();
    const s4 = await state();
    ok(!s3.shown && s3.expanded === "false" && s4.focused && !s4.shown && s4.expanded === "false", `dropdown: keyboard focus on the word or the button leaves it shut (${JSON.stringify([s3, s4])})`);
    await page.keyboard.press("Enter"); await settle();
    const s5 = await state();
    await page.keyboard.press("Escape"); await settle();
    const s6 = await state();
    ok(s5.expanded === "true" && s5.shown && s6.expanded === "false" && !s6.shown && s6.focused, `dropdown: Enter on the button opens it; Escape closes it and keeps focus on the button (${JSON.stringify([s5, s6])})`);
    await page.keyboard.press("Space"); await settle();
    const s7 = await state();
    await page.keyboard.press("Space"); await settle();
    const s8 = await state();
    ok(s7.expanded === "true" && s7.shown && s8.expanded === "false" && !s8.shown, `dropdown: Space opens it and Space again closes it (${JSON.stringify([s7, s8])})`);
    await page.keyboard.press("ArrowDown"); await settle();
    const s9 = await state();
    ok(s9.expanded === "true" && s9.shown && s9.inPanel, `dropdown: ArrowDown opens it and moves focus to its first link (${JSON.stringify(s9)})`);
    await page.keyboard.press("Escape"); await settle();
    const s10 = await state();
    ok(s10.focused && !s10.shown && s10.expanded === "false", `dropdown: Escape from inside the panel closes it and returns focus to the button (${JSON.stringify(s10)})`);
    await page.keyboard.press("Enter"); await settle();
    await page.evaluate(() => document.getElementById("main").dispatchEvent(new MouseEvent("click", { bubbles: true }))); await settle();
    const s11 = await state();
    ok(!s11.shown && s11.expanded === "false", `dropdown: a click outside closes it (${JSON.stringify(s11)})`);
    await page.focus(TOGGLE); await page.keyboard.press("Enter"); await settle();
    await page.evaluate(() => { const x = [...document.querySelectorAll(".ml-nav-links .mlnav-toggle")].find((b) => b.getAttribute("aria-controls") !== "mlnav-dd-tools"); x.focus(); }); await settle();
    const s12 = await state();
    ok(!s12.shown && s12.expanded === "false", `dropdown: focus leaving the group closes it (${JSON.stringify(s12)})`);
    await ctx.close();
  }

  // A chain page never moves on load: the terminal roster marks its first row
  // (the cursor) without scrolling to it, on a desktop and a phone, whatever
  // the roster's length (a short roster is not windowed, and its first
  // selection used to scrollIntoView). Control: a keyboard move still takes
  // focus on a row.
  for (const [w, h] of [[1440, 900], [390, 844]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h } });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/base`, { waitUntil: "networkidle" });
    await page.waitForTimeout(300);
    const got = await page.evaluate(() => ({ y: Math.round(scrollY), rows: document.querySelectorAll("[data-t-row]").length, cursor: !!document.querySelector("[data-t-row].is-cursor") }));
    ok(got.rows > 0 && got.cursor && got.y === 0, `/base at ${w}px: the roster marks its cursor row and the page stays at the top on load (${JSON.stringify(got)})`);
    if (w === 1440) {
      await page.locator("[data-t-row]").first().focus();
      await page.keyboard.press("j");
      const moved = await page.evaluate(() => { const a = document.activeElement; return !!(a && a.hasAttribute("data-t-row") && a.classList.contains("is-cursor")); });
      ok(moved, "control: a keyboard move on the roster focuses the cursor row");
    }
    await ctx.close();
  }

  // The skip link reaches the page's own content in three keys on /pricing,
  // past the whole header: Tab, Enter, Tab lands on the first link in <main>.
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/pricing`, { waitUntil: "load" });
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    const at = await page.evaluate(() => { const a = document.activeElement; return { inMain: !!(a && a.closest("main")), tag: a && a.tagName, text: a && (a.textContent || "").trim().slice(0, 30) }; });
    ok(at.inMain && at.tag === "A", `/pricing: Tab, Enter on the skip link, Tab focuses the first link in <main> (${JSON.stringify(at)})`);
    await ctx.close();
  }

  // Tab stops in the shared header (the spec's keyboard budget): from a fresh
  // load, raw Tab presses reach a focusable element in main in fewer than 15,
  // skip link aside, at desktop width where every header link shows. The
  // budget holds with every switch on, as production runs: a bar word that a
  // switch adds (Decide while its tools are live, Credits while credits are
  // on sale) and that this server leaves off counts as one more press.
  {
    const SWITCHED = ["/decide", "/credits"];
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/pricing`, { waitUntil: "load" });
    const absent = await page.evaluate((hrefs) => hrefs.filter((h) => !document.querySelector(`.ml-nav-links a.ml-nav-link[href="${h}"]`)), SWITCHED);
    let presses = 0, inMain = false;
    while (presses < 40 && !inMain) { await page.keyboard.press("Tab"); presses++; inMain = await page.evaluate(() => !!document.activeElement && !!document.activeElement.closest("main")); }
    const worst = presses + absent.length;
    ok(inMain && worst < 15, `header: Tab reaches main on /pricing in ${presses} presses here, ${worst} with every switch on (fewer than 15; off here: ${absent.join(", ") || "none"})`);
    await ctx.close();
  }

  // Header at the widths between a laptop and the container (1024 to 1180 px):
  // one row, no label wraps onto a second line, nothing past the viewport, and
  // the links row clips nothing it holds.
  for (const width of [1024, 1080, 1139, 1140, 1180]) {
    const ctx = await browser.newContext({ viewport: { width, height: 800 } });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/pricing`, { waitUntil: "load" });
    const r = await page.evaluate(() => {
      const links = document.querySelector(".ml-nav-links"); const bar = links && links.parentElement;
      if (!bar) return null;
      const items = [...bar.querySelectorAll("a, button")].filter((e) => e.offsetParent && e.getBoundingClientRect().width > 0 && !e.closest(".mlnav-dd"));
      const wraps = items.filter((e) => { const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) { if (!n.textContent.trim()) continue; const rg = document.createRange(); rg.selectNodeContents(n); if (new Set([...rg.getClientRects()].filter((q) => q.width > 0).map((q) => Math.round(q.top))).size > 1) return true; } return false; }).map((e) => e.innerText.trim().slice(0, 20));
      const rows = new Set(items.map((e) => { const q = e.getBoundingClientRect(); return Math.round((q.top + q.height / 2) / 6); })).size;
      return { n: items.length, wraps, rows, right: items.reduce((m, e) => Math.max(m, e.getBoundingClientRect().right), -Infinity), vw: document.documentElement.clientWidth, sw: document.documentElement.scrollWidth, clip: links.offsetParent ? links.scrollWidth - links.clientWidth : 0 };
    });
    ok(r && r.n >= 4 && r.rows === 1 && r.wraps.length === 0 && r.right <= r.vw && r.sw <= r.vw && r.clip <= 1, `header @${width}: one row, no label wraps, nothing past the edge or clipped (${JSON.stringify(r)})`);
    await ctx.close();
  }

  // A tab bar that scrolls sideways on a phone fades at the edge that hides
  // items (spec C-9), and the fade follows the scroll.
  {
    const ctx = await browser.newContext({ viewport: { width: 375, height: 800 } });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/tools`, { waitUntil: "load" });
    const read = () => page.evaluate(() => { const el = [...document.querySelectorAll(".ml-tabs-in, .ml-seg, .ml-strip, .mfb-tabs")].find((x) => x.scrollWidth - x.clientWidth > 1); if (!el) return null; return { cls: el.className, l: el.classList.contains("ml-cue-l"), r: el.classList.contains("ml-cue-r"), mask: getComputedStyle(el).maskImage || getComputedStyle(el).webkitMaskImage, at: el.scrollLeft, max: el.scrollWidth - el.clientWidth }; });
    const c0 = await read();
    await page.evaluate(() => { const el = [...document.querySelectorAll(".ml-tabs-in, .ml-seg, .ml-strip, .mfb-tabs")].find((x) => x.scrollWidth - x.clientWidth > 1); if (el) el.scrollLeft = el.scrollWidth; });
    await page.waitForTimeout(80);
    const c1 = await read();
    ok(c0 && (c0.r || c0.l) && /gradient/.test(c0.mask || "") && c1 && c1.l && !c1.r, `tab bar @375: a bar that hides items fades at the hidden edge, and the fade moves when it scrolls to the end (${JSON.stringify([c0, c1])})`);
    await ctx.close();
  }

  // Above a phone the section tabs wrap: on the last Tools tabs no tab is out
  // of view and the bar does not scroll sideways.
  for (const width of [1440, 1280, 1024, 768]) {
    const ctx = await browser.newContext({ viewport: { width, height: 800 } });
    const page = await ctx.newPage();
    const off = [];
    for (const path of ["/tools", "/speech", "/playground"]) {
      await page.goto(`${BASE}${path}`, { waitUntil: "load" });
      await page.waitForTimeout(80);
      const r = await page.evaluate(() => { const el = document.querySelector(".ml-tabs-in"); if (!el) return { none: true }; const vw = document.documentElement.clientWidth; return { over: el.scrollWidth - el.clientWidth, at: el.scrollLeft, out: [...el.querySelectorAll("a")].filter((a) => { const b = a.getBoundingClientRect(); return b.left < 0 || b.right > vw + 1 || b.width === 0; }).map((a) => a.textContent.trim()) }; });
      if (r.none || r.over > 1 || r.at > 0 || r.out.length) off.push(`${path} ${JSON.stringify(r)}`);
    }
    ok(off.length === 0, `section tabs @${width}: every tab is in view and the bar does not scroll sideways${off.length ? ` (${list(off)})` : ""}`);
    await ctx.close();
  }

  // The OS dark preference sets the theme when no choice is stored; a stored choice wins.
  for (const [stored, scheme, want] of [[null, "dark", "dark"], [null, "light", null], ["light", "dark", null], ["dark", "light", "dark"]]) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: scheme });
    if (stored) await ctx.addInitScript((t) => { try { localStorage.setItem("a402-theme", t); } catch {} }, stored);
    const page = await ctx.newPage();
    await page.goto(`${BASE}/pricing`, { waitUntil: "load" });
    const got = await page.evaluate(() => ({ theme: document.documentElement.getAttribute("data-theme"), paper: getComputedStyle(document.body).backgroundColor }));
    ok(got.theme === want, `theme: stored ${stored || "nothing"}, OS ${scheme} -> ${want || "light"} (${JSON.stringify(got)})`);
    await ctx.close();
  }
} finally {
  await browser.close();
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
