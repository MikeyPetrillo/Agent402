#!/usr/bin/env node
// Phone-width and touch checks the presence review found (real Chromium):
//   - /pricing at 375 px: the paid card's x402 badge does not sit on its label;
//   - /tools: a search with no tool match says so under the box, in a polite
//     live region, and a later match clears it;
//   - arrow links ("… →") on /, /docs and /company are tap targets of 24 px or more;
//   - /reports and /credits set the display serif on the type scale (--fs-4xl), never a 5vw clamp;
//   - /status: a tap on a day strip writes that day's reading under it, and the
//     lead names tap beside hover.
//   - a row of tags never begins a row with its dot, and no line of text with a
//     separator or a period; a short heading does not open on one word;
//   - /revenue's rows of segments fit their card, /status readings are never cut,
//     a hyphenated name and a short camelCase field stay whole;
//   - skill pack step numbers meet AA contrast in both schemes; the home page's
//     people card ends under its buttons at 1440 px;
//   - a changed width re-measures the wraps (assets/js/site-chrome.js a402Rebind:
//     the held tails and hyphens, code seams and cell widths), and the
//     re-measure waits for the web fonts.
//   - /start at 375 px: the phone card is the first app card, its address and
//     first prompt each have a copy button of 44 px or more that does not sit
//     on the text, its Contact link (the footer's target) is a 44 px target on
//     one line, and the page does not scroll sideways.
//   - /start at 1024, 1280 and 1440 px: every app card's code block follows its
//     sentence (no hollow block between them), no card ends on more than a
//     line of empty space, and the prompt's label is one line of its own.
//   - /start phone card: a Copy address button of 44 px or more that reads
//     Copied after a tap (no dialog) and puts the address on the clipboard;
//     its QR code (desktop width only) decodes to the documented install link
//     for the address the card prints; the free path names no payment word
//     before its pay step; the four GA events go out only while consent is
//     granted, a view seen before consent goes out once it is granted, and no
//     event carries a parameter.
//   - /tools filters: the Free, Paid and Works on phone counts equal the sets
//     derived from /api/pricing and the phone rows; a filter works with no
//     script (query) and in place with one (no reload).
//   - the /start walkthrough video: under the phone card, preload none, no
//     autoplay, captions, nothing loaded before a tap, plays under the CSP;
//     its files answer 200 with their types and a long cache.
//   - every HTML page class in the sitemap has a footer contact link.
//   - /recipes at 1024, 1280, 1440 and 375 px: every card's prompt follows the
//     text above it, no card ends on more than a line of empty space, and no
//     card note breaks raggedly (a short last line, or an inner line cut short).
//   - tool page parameter tables at 360, 768 and 1280 px: on a phone each row is
//     a card inside its box, and at no width is one cell's text drawn over
//     another's; the home price lists cut no route or price at their box.
//   - the seller pages at 360, 768 and 1280 px (/marketplace/seller, an unlisted
//     host's page, /sell/status-words, /sell, /marketplace/tools, /marketplace):
//     nothing scrolls the page sideways and nothing of the page's own is drawn
//     past its edge; the status lookup's field and button are 24 px targets or
//     more; the directory's search sits above its first row and inside the
//     first screen and a half; the glossary's rows read as cards on a phone.
//
// The server's switches decide which variant each check expects (MPP from
// /api/stats, the credits connector from /start's and /tools's
// data-credits-connector marker), so a run with CREDITS_SALES=on MCP_OAUTH=on
// is held to the connector variant as strictly as a run with them off.
//
//   FREE_MODE=true PORT=3000 node src/server.js
//   TARGET_URL=http://127.0.0.1:3000 node scripts/test-phone-ux.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (it renders a code block from src/ in process)
import { maxOf, pushAll } from "./lib/spread-safe.js";
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import jsQR from "jsqr";
import { PNG } from "pngjs";

const BASE = process.env.TARGET_URL || "http://127.0.0.1:3000";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const overlap = (a, b) => a && b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

// The switches this server runs with, read from the server itself: MPP from
// /api/stats (payment.mpp.enabled), and the credits connector (credits on sale
// and the connector sign-in on) from the marker /start and /tools both carry.
// Every check below is strict in either state: it expects the variant the
// switch names.
const MPP_ON = (await (await fetch(`${BASE}/api/stats`)).json())?.payment?.mpp?.enabled === true;
const markerOf = (html) => (html.match(/data-credits-connector="(on|off)"/) || [])[1] || null;
const startMarker = markerOf(await (await fetch(`${BASE}/start`)).text());
const toolsMarker = markerOf(await (await fetch(`${BASE}/tools`)).text());
const CONNECTOR_ON = startMarker === "on";

const browser = await chromium.launch();
// PHONE_UX_CPU_THROTTLE=3 runs each page browser.newPage opens at a third of
// this machine's speed (the DevTools CPU throttle), about a CI runner's, so a
// bound on a task's length is read here as CI reads it. Unset: full speed.
const CPU_THROTTLE = Number(process.env.PHONE_UX_CPU_THROTTLE || 0);
if (CPU_THROTTLE > 1) {
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...a) => { const pg = await newPage(...a); const s = await pg.context().newCDPSession(pg); await s.send("Emulation.setCPUThrottlingRate", { rate: CPU_THROTTLE }); return pg; };
}
// A page rendered here (a seller's page, a self-hosted copy's footer) in the chrome this server serves.
const openHtml = async (html, width) => { const p = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: true }); await p.route("**/phone-ux-fixture", (r) => r.fulfill({ contentType: "text/html; charset=utf-8", body: html })); await p.goto(`${BASE}/phone-ux-fixture`, { waitUntil: "load" }); return p; };
const open = async (path, width = 375) => { const p = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: true }); await p.goto(`${BASE}${path}`, { waitUntil: "load" }); return p; };
try {
  // Stacked tables (.ml-rowlist) and the footer's sentence on a self-hosted copy.
  {
    const { sellerStatusPage } = await import("../src/seller-status-page.js");
    const metrics = Object.fromEntries(["manifestUptime", "paywallUptime", "delivery"].map((k, i) => [k, { status: "insufficient", lastMeasuredAt: i ? Date.UTC(2027, 0, 1, 5, 28) : null }]));
    const record = { origin: "https://seller-a.example", routable: true, fetchedAt: Date.UTC(2027, 0, 1), toolCount: 1, networks: ["eip155:8453"], routerDispatchReason: "listed_only", tools: [{ method: "GET", route: "/v1/tides", price: 0.01 }], reputation: { verdict: "not-enough-data", windowDays: 30, metrics } };
    const was = process.env.TEST_RENDER_AS_HOSTED;
    process.env.TEST_RENDER_AS_HOSTED = "";
    const selfHosted = sellerStatusPage("https://host.example", record);
    process.env.TEST_RENDER_AS_HOSTED = was;
    const tablesOf = () => [...document.querySelectorAll(".ml-rowlist")].filter((w) => w.offsetParent).map((w) => {
      // A rule drawn across text: any border of a cell, or of a row, inside another cell's line box.
      const cells = [...w.querySelectorAll("tbody th, tbody td")].filter((c) => c.offsetHeight);
      const textOf = (c) => { const r = document.createRange(); r.selectNodeContents(c); return [...r.getClientRects()]; };
      const rules = cells.concat([...w.querySelectorAll("tbody tr")]).flatMap((e) => { const s = getComputedStyle(e), b = e.getBoundingClientRect(); return [parseFloat(s.borderTopWidth) ? b.top : null, parseFloat(s.borderBottomWidth) ? b.bottom : null].filter((y) => y !== null); });
      return { cells: cells.length, rows: w.querySelectorAll("tbody tr").length, rules: rules.length, crossed: cells.flatMap(textOf).filter((t) => rules.some((y) => y > t.top + 1 && y < t.bottom - 1)).length, wide: w.scrollWidth - w.clientWidth, label: (() => { const c = w.querySelector("td[data-col]"); return c ? getComputedStyle(c, "::before").content : ""; })() };
    });
    for (const width of [360, 390]) {
      for (const [name, get] of [["a seller's status page", () => openHtml(selfHosted, width)], ["/sell/status-words", () => open("/sell/status-words", width)], ["/sell", () => open("/sell", width)], ["/guides/buying-at-volume", () => open("/guides/buying-at-volume", width)]]) {
        const p = await get();
        if (name === "/sell") await p.evaluate(() => document.querySelectorAll("details").forEach((d) => { d.open = true; }));
        const t = await p.evaluate(tablesOf), side = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        ok(t.length > 0 && t.every((x) => x.crossed === 0 && x.wide <= 0 && x.rules <= x.rows * 2) && side <= 0, `${name} at ${width}: every table stacks with a rule between rows only, none through its text, and nothing scrolls sideways (${t.length} tables, ${t.reduce((n, x) => n + x.crossed, 0)} lines crossed, ${t.reduce((n, x) => x.wide > n ? x.wide : n, -Infinity)}px over)`);
        if (name.startsWith("/guides") || name.startsWith("a seller")) ok(t.some((x) => /[a-z]/i.test(x.label) && x.label !== "none"), `${name} at ${width}: a stacked value carries its column's label`);
        if (name.startsWith("a seller")) {
          const f = await p.evaluate(() => { const e = document.querySelector(".ml-foot-legal"), r = document.createRange(); r.selectNodeContents(e); return { text: e.textContent, right: [...r.getClientRects()].reduce((n, x) => x.right > n ? x.right : n, 0) }; });
          ok(/is not the hosted service at/.test(f.text) && f.right <= width, `a self-hosted copy's footer line wraps inside the page at ${width} (ends at ${Math.round(f.right)})`);
        }
        await p.close();
      }
    }
  }
  ok(startMarker !== null && startMarker === toolsMarker, `/start and /tools name one credits connector state (${startMarker}, ${toolsMarker}); MPP ${MPP_ON ? "on" : "off"}`);
  {
    const p = await open("/pricing");
    const r = await p.evaluate((paidLabel) => {
      const label = [...document.querySelectorAll("div")].find((d) => d.textContent.trim() === paidLabel);
      const badge = label && [...label.parentElement.children].find((d) => d.textContent.trim() === "x402");
      const box = (e) => { if (!e) return null; const b = e.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; };
      // The label's text, not its box: a range over the words.
      const rng = label && document.createRange(); if (rng) rng.selectNodeContents(label);
      return { label: rng ? [...rng.getClientRects()].map((b) => ({ left: b.left, right: b.right, top: b.top, bottom: b.bottom })) : [], badge: box(badge) };
    }, `PAID \u00b7 STABLECOIN OVER ${MPP_ON ? "x402 OR MPP" : "x402"}`);
    ok(r.badge && r.label.length > 0 && !r.label.some((l) => overlap(l, r.badge)), "/pricing at 375 px: the x402 badge does not overlap the paid card's label");
    ok(new Set(r.label.map((l) => Math.round(l.top))).size === 1, `/pricing at 375 px: the paid card's label sits on one line (${r.label.length} box(es))`);
    await p.close();
  }
  {
    const p = await open("/tools");
    const st = p.locator("#cat-find-status");
    ok(await st.getAttribute("aria-live") === "polite" && await st.getAttribute("role") === "status", "/tools: the search status is a polite live region");
    await p.fill("#cat-search", "zzqxv wqpzk vvxq");
    await p.waitForFunction(() => /No tool matches/.test(document.getElementById("cat-find-status")?.textContent || ""), null, { timeout: 8000 }).catch(() => {});
    const t = await st.textContent();
    ok(/No tool matches "zzqxv wqpzk vvxq"/.test(t) && await st.isVisible(), `/tools: a search with no match says so under the box (${t.slice(0, 60)})`);
    await p.fill("#cat-search", "hash text sha256");
    await p.waitForFunction(() => document.getElementById("cat-results")?.style.display === "block", null, { timeout: 8000 }).catch(() => {});
    ok(!(await st.isVisible()), "/tools: a later match clears the no-match line");
    await p.close();
  }
  for (const path of ["/", "/docs", "/company"]) {
    const p = await open(path);
    const small = await p.evaluate(() => [...document.querySelectorAll("a")].filter((a) => /→\s*$/.test(a.textContent) && a.offsetParent).map((a) => [a.textContent.trim().slice(0, 30), Math.round(a.getBoundingClientRect().height)]).filter(([, h]) => h > 0 && h < 24));
    ok(small.length === 0, `${path} at 375 px: every arrow link is a 24 px tap target${small.length ? ` (${JSON.stringify(small.slice(0, 5))})` : ""}`);
    await p.close();
  }
  // Code and addresses at 390 px (an iPhone 13's width): a URL or code token
  // wraps only at its seams (after / . and the like) or scrolls inside its
  // own box; no word of it is split across two lines, and no block widens the
  // page. A hash or address of hex digits has no words and may break anywhere.
  const splitWords = () => {
    const out = [];
    const hashLike = (w) => /^0x[0-9a-f]+$/i.test(w) || (w.length > 24 && w.replace(/[^0-9]/g, "").length * 10 >= w.length);
    for (const el of document.querySelectorAll("main pre, main code")) {
      if (el.closest("pre") !== el && el.tagName === "CODE" && el.closest("pre")) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || !el.getClientRects().length) continue;
      const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = tw.nextNode(); n; n = tw.nextNode()) {
        for (const m of n.data.matchAll(/[A-Za-z0-9]{2,}/g)) {
          if (hashLike(m[0])) continue;
          const rg = document.createRange(); rg.setStart(n, m.index); rg.setEnd(n, m.index + m[0].length);
          const tops = new Set([...rg.getClientRects()].filter((q) => q.width > 0).map((q) => Math.round(q.top)));
          if (tops.size > 1) out.push(m[0]);
        }
      }
    }
    return { split: out.slice(0, 6), sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth };
  };
  for (const path of ["/tools/weather-current", "/tools/image-thumbnail", "/start", "/quickstart", "/integrations/openai", "/docs/Getting-Started", "/sell", "/"]) {
    const p = await open(path, 390);
    const r = await p.evaluate(splitWords);
    ok(r.split.length === 0 && r.sw <= r.cw + 1, `${path} at 390 px: no code or URL word splits across lines and the page does not scroll sideways (${JSON.stringify(r)})`);
    await p.close();
  }
  {
    // The component itself, with the long address production prints (the signed-in connector's): a block
    // that is one URL breaks only at its seams, and a plain block holding a long unbroken command scrolls
    // inside its box; neither splits a word or widens the page, even inside a grid column.
    const { codeBlock } = await import("../src/ledger-chrome.js");
    const url = codeBlock("https://agent402.tools/mcp/credits/connector-address-for-a-signed-in-app", { name: "the connector address" });
    const cmd = codeBlock("npx-y-agent402-mcp-at-a-version-with-a-very-long-unbroken-command-token-here", { name: "a command" });
    const p = await open("/start", 390);
    // The blocks go in as an argument, never spliced into code.
    await p.evaluate((blocks) => { const m = document.querySelector("main"); const g = document.createElement("div"); g.style.cssText = "display:grid;grid-template-columns:1fr"; g.innerHTML = `<div>${blocks}</div>`; m.prepend(g); }, url + cmd);
    const r = await p.evaluate(splitWords);
    ok(/<wbr>/.test(url) && /ml-code-wrap/.test(url) && r.split.length === 0 && r.sw <= r.cw + 1, `the code block at 390 px: a long URL breaks at its seams and a long command scrolls in its box, no word split, no sideways page (${JSON.stringify(r)})`);
    await p.close();
  }
  {
    // Control: an address forced to break anywhere in a narrow box is reported.
    const p = await open("/start", 390);
    await p.evaluate(() => { const m = document.querySelector("main"); const pre = document.createElement("pre"); pre.style.cssText = "width:120px;white-space:pre-wrap;word-break:break-all"; pre.textContent = "https://agent402.tools/mcp/credits"; m.prepend(pre); });
    const r = await p.evaluate(splitWords);
    ok(r.split.length > 0, `control: an address split mid-word in a narrow box is reported (${JSON.stringify(r.split)})`);
    await p.close();
  }
  for (const path of ["/reports", "/credits"]) {
    const p = await open(path);
    const r = await p.evaluate(() => { const h = document.querySelector(".hero h1"); const probe = document.createElement("span"); probe.style.fontSize = "var(--fs-3xl)"; document.body.appendChild(probe); return { ff: h ? getComputedStyle(h).fontFamily : "", h: h ? getComputedStyle(h).fontSize : null, want: getComputedStyle(probe).fontSize, sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }; });
    // The phone h1 step (DESIGN.md "One h1 scale"): Geist 800 at --fs-3xl, the serif never under --fs-4xl.
    ok(r.h && r.h === r.want && /^"?Geist/.test(r.ff) && r.sw <= r.cw + 1, `${path} at 375 px: the hero h1 is Geist at --fs-3xl (${r.h}, want ${r.want}) and the page does not scroll sideways`);
    await p.close();
  }
  {
    // /docs/api at 360 px: its reference list and category table stay inside
    // the page, a probe entry and row with a long unbroken path and word
    // included (no font metric assumed).
    const p = await open("/docs/api", 360);
    const r = await p.evaluate(() => {
      const item = document.querySelector(".ml-docs-reflist li");
      const row = document.querySelector(".ml-docs-main table tbody tr");
      if (!item || !row) return null;
      const probeItem = item.cloneNode(true);
      probeItem.dataset.phoneUxProbe = "1";
      probeItem.querySelector("code").textContent = "/" + "x".repeat(120);
      probeItem.querySelector("span").textContent = `Reads ${"y".repeat(160)} and answers.`;
      item.after(probeItem);
      const probeRow = row.cloneNode(true);
      probeRow.dataset.phoneUxProbe = "1";
      probeRow.cells[0].textContent = `Reads ${"z".repeat(160)} and answers.`;
      row.after(probeRow);
      const cw = document.documentElement.clientWidth;
      const els = [...document.querySelectorAll(".ml-docs-reflist, .ml-docs-reflist li, .ml-docs-reflist li > *, .ml-docs-tw")];
      const wide = els.filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && (b.right > cw + 1 || b.left < -1); }).map((e) => `${e.tagName}.${e.className}:${(e.textContent || "").trim().slice(0, 30)}`);
      return { items: document.querySelectorAll(".ml-docs-reflist li").length, rows: document.querySelectorAll(".ml-docs-main table tbody tr").length, wide, sw: document.documentElement.scrollWidth, cw };
    });
    ok(r && r.items >= 6 && r.rows > 10 && r.wide.length === 0 && r.sw <= r.cw + 1, `/docs/api at 360 px: the reference list and category table stay inside the page (${r ? `${r.items} references, ${r.rows} rows${r.wide.length ? `; past it: ${r.wide.slice(0, 3).join(" | ")}` : ""}` : "none"})`);
    await p.close();
  }
  {
    const p = await open("/status");
    ok(/hover over or tap a bar/.test(await p.textContent("body")), "/status: the lead names tap beside hover");
    await p.evaluate(() => {
      const lead = [...document.querySelectorAll("p")].find((x) => /tap a bar/.test(x.textContent));
      const d = document.createElement("div");
      d.className = "bars";
      d.dataset.phoneUxProbe = "1"; // the page renders its own strip too: this one is marked
      d.innerHTML = Array.from({ length: 30 }, (_, i) => `<i class="b up" title="2026-11-${String(i + 1).padStart(2, "0")}: 100% of ${i + 1} probes"></i>`).join("");
      lead.after(d);
      d.scrollIntoView({ block: "center" });
    });
    // The scroll brings the strip's section into view, and its reveal slides
    // it into place (a transform transition): tap where the strip ends up, not
    // where it is mid-slide. Wait a frame for the observer to start the
    // reveal, then for every running animation to finish.
    await p.evaluate(async () => {
      const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
      await frame(); await frame();
      await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {})));
      await frame();
    });
    const box = await p.locator('.bars[data-phone-ux-probe="1"]').boundingBox();
    await p.touchscreen.tap(box.x + box.width * (2.5 / 30), box.y + box.height / 2);
    const read = await p.evaluate(() => { const r = document.querySelector('.bars[data-phone-ux-probe="1"]').nextElementSibling; return r && r.classList.contains("bar-read") ? { t: r.textContent, live: r.getAttribute("aria-live") } : null; });
    ok(read && read.t === "2026-11-03: 100% of 3 probes" && read.live === "polite", `/status: a tap on the strip reads that day under it (${read && read.t})`);
    await p.close();
  }
  // --- Layout shapes measured after a review of rendered pages -------------
  // A row of tags joined by dots never begins a row with its dot: the tag
  // that starts a row carries its dot left of the row's clip (sepRowCss).
  for (const [path, width] of [["/", 375], ["/", 1440], ["/sell", 375], ["/revenue", 375], ["/status", 375]]) {
    const p = await open(path, width);
    await p.waitForTimeout(300);
    const r = await p.evaluate(() => {
      const rows = new Set(), shown = [];
      for (const el of document.querySelectorAll("main span, footer span")) {
        if (getComputedStyle(el, "::before").content !== '"·"') continue;
        const row = el.parentElement, a = row.getBoundingClientRect(), b = el.getBoundingClientRect();
        if (!b.width) continue;
        rows.add(row);
        const prev = el.previousElementSibling;
        const startsRow = !prev || b.top > prev.getBoundingClientRect().top + 4;
        const dotRight = b.left + parseFloat(getComputedStyle(el).paddingLeft);
        // Drawn when the dot's box is inside the row, or the row does not clip.
        if (startsRow && (dotRight > a.left + 1 || getComputedStyle(row).clipPath === "none")) shown.push(el.textContent.trim().slice(0, 30));
      }
      const text = [];
      const tw = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT); let prevTop = null; const rg = document.createRange();
      for (let n = tw.nextNode(); n; n = tw.nextNode()) { if (n.parentElement.closest("pre,script,style,details:not([open])")) continue; for (let i = 0; i < n.data.length; i++) { if (/[\s⁠]/.test(n.data[i])) continue; rg.setStart(n, i); rg.setEnd(n, i + 1); const b = rg.getBoundingClientRect(); if (!b.height) continue; if (prevTop !== null && b.top > prevTop.top + prevTop.h * 0.6 && b.left < prevTop.left && /[·.]/.test(n.data[i]) && /\s/.test(n.data[i + 1] || " ")) text.push(n.data.slice(i, i + 24)); prevTop = { top: b.top, left: b.left, h: b.height }; } }
      return { rows: rows.size, shown, text };
    });
    ok(r.rows > 0 && r.shown.length === 0, `${path} at ${width}px: no row of tags begins with its dot (${r.rows} rows)${r.shown.length ? `: ${r.shown.join("; ")}` : ""}`);
    ok(r.text.length === 0, `${path} at ${width}px: no line of text begins with a separator dot or a period${r.text.length ? `: ${r.text.join("; ")}` : ""}`);
    if (path === "/sell") {
      // Control: with the pull-back margin removed, the same measure finds the dots. Removed through
      // the style object: the page policy refuses a <style> element a script adds.
      const seen = await p.evaluate(() => { for (const sp of document.querySelectorAll(".ml-meta>span")) sp.style.setProperty("margin-left", "0", "important"); let n = 0; for (const el of document.querySelectorAll("main .ml-meta > span")) { const prev = el.previousElementSibling, b = el.getBoundingClientRect(), a = el.parentElement.getBoundingClientRect(); if (prev && b.top > prev.getBoundingClientRect().top + 4 && b.left + parseFloat(getComputedStyle(el).paddingLeft) > a.left + 1) n++; } return n; });
      ok(seen > 0, `control: without the pull-back a wrapped tag shows its dot (${seen})`);
    }
    await p.close();
  }
  // A heading of four or five words does not open on one word alone.
  {
    const p = await open("/sell");
    await p.waitForTimeout(300);
    const lone = await p.evaluate(() => [...document.querySelectorAll("main h2")].map((h) => {
      const words = h.textContent.trim().split(/[\s ]+/); if (words.length < 4 || words.length > 5) return null;
      const r = document.createRange(), tw = document.createTreeWalker(h, NodeFilter.SHOW_TEXT); const tops = [];
      for (let n = tw.nextNode(); n; n = tw.nextNode()) for (const m of n.data.matchAll(/[^\s ]+/g)) { r.setStart(n, m.index); r.setEnd(n, m.index + 1); tops.push(Math.round(r.getBoundingClientRect().top)); }
      return tops.length > 1 && tops[1] > tops[0] + 4 ? h.textContent.trim() : null;
    }).filter(Boolean));
    const read = await p.evaluate(() => [...document.querySelectorAll("main h2")].filter((h) => { const n = h.textContent.trim().split(/[\s ]+/).length; return n === 4 || n === 5; }).length);
    ok(read >= 3 && lone.length === 0, `/sell at 375px: no four- or five-word heading opens on one word (${read} read)${lone.length ? `: ${lone.join("; ")}` : ""}`);
    await p.close();
  }
  // /revenue: each row of segments ends inside its card. /status: a reading is never cut.
  {
    const p = await open("/revenue");
    const out = await p.evaluate(() => { const card = document.querySelector(".rvz"); const inner = card.getBoundingClientRect().right - parseFloat(getComputedStyle(card).paddingRight); return [...document.querySelectorAll(".rvz-controls:not(details .rvz-controls) .rvz-seg")].map((s) => Math.round(s.scrollWidth - s.clientWidth) + ":" + Math.round(s.getBoundingClientRect().right - inner)); });
    ok(out.length >= 2 && out.every((v) => { const [over, past] = v.split(":").map(Number); return over <= 0 && past <= 0; }), `/revenue at 375px: the rows of segments fit their card (${out.join(", ")})`);
    const period = await p.evaluate(() => { const s = document.getElementById("rvzWindowText"); const n = s && s.nextSibling; return Boolean(s && n && n.nodeType === 3 && n.data.startsWith(".") && getComputedStyle(s.parentElement).whiteSpace === "nowrap"); });
    ok(period, "/revenue: the period after the window's dates is held to them");
    await p.close();
    const s = await open("/status");
    const cut = await s.evaluate(() => [...document.querySelectorAll(".lrow .lv")].filter((e) => e.scrollWidth > e.clientWidth + 1 || getComputedStyle(e).textOverflow === "ellipsis" || [...e.childNodes].some((n) => { if (n.nodeType !== 3) return false; const r = document.createRange(); for (const m of n.data.matchAll(/[\p{L}\p{N}]{2,}/gu)) { r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length); if (r.getClientRects().length > 1) return true; } return false; })).map((e) => e.textContent.trim().slice(0, 30)));
    const rows = await s.evaluate(() => document.querySelectorAll(".lrow .lv").length);
    ok(rows > 3 && cut.length === 0, `/status at 375px: no live reading is cut or split inside a word (${rows} rows)${cut.length ? `: ${cut.join("; ")}` : ""}`);
    await s.close();
  }
  // A name that holds hyphens, and a short camelCase field name, stay whole.
  {
    const whole = async (path, find) => { const p = await open(path); await p.waitForTimeout(300); const n = await p.evaluate((find) => { const tw = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT); const out = []; for (let t = tw.nextNode(); t; t = tw.nextNode()) { if (t.parentElement.closest("pre")) continue; /* the wrap pass holds a short hyphenated word with word joiners after its hyphens */ const re = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/-/g, "-\u2060?"), "g"); let m; while ((m = re.exec(t.data))) { const r = document.createRange(); r.setStart(t, m.index); r.setEnd(t, m.index + m[0].length); out.push(new Set([...r.getClientRects()].map((b) => Math.round(b.top))).size); } } return out; }, find); await p.close(); return n; };
    const duns = await whole("/company", "D-U-N-S");
    ok(duns.length >= 1 && duns.every((n) => n === 1), `/company at 375px: D-U-N-S sits on one line (${duns.join(",")})`);
    const field = await whole("/insider-trades-api", "primaryDocument");
    ok(field.length >= 1 && field.every((n) => n === 1), `/insider-trades-api at 375px: primaryDocument is not split (${field.join(",")})`);
  }
  // Skill pack pages: the workflow's step numbers meet WCAG AA contrast in both schemes.
  for (const scheme of ["light", "dark"]) {
    const p = await browser.newPage({ viewport: { width: 375, height: 900 }, colorScheme: scheme });
    await p.goto(`${BASE}/skills/seo-audit`, { waitUntil: "load" });
    const ratio = await p.evaluate(() => {
      const cs = getComputedStyle(document.querySelector(".sk-wf li"), "::before");
      const lum = (c) => { const [r, g, b] = c.match(/[\d.]+/g).slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const a = lum(cs.color), b = lum(cs.backgroundColor); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
    ok(ratio >= 4.5, `/skills/seo-audit (${scheme}): a workflow step number has ${ratio.toFixed(1)}:1 contrast (4.5 or more)`);
    await p.close();
  }
  // Home at 1440px: the people card ends under its buttons, with no empty band above them.
  {
    const p = await open("/", 1440);
    const gap = await p.evaluate(() => { const act = document.querySelector(".hm-door-people .hm-door-act"); return act ? Math.round(act.getBoundingClientRect().top - act.previousElementSibling.getBoundingClientRect().bottom) : null; });
    ok(gap !== null && gap <= 32, `home at 1440px: the people card's buttons follow its text (${gap}px)`);
    await p.close();
  }
  // A changed width re-measures the wraps: a page loaded wide and narrowed
  // reads as the same page loaded narrow. Stale wraps are the control.
  {
    const snap = (p) => p.evaluate(() => document.querySelector("main").innerHTML.replace(/\s(?:tabindex|style|class|data-wbr)="[^"]*"/g, ""));
    for (const path of ["/how-to-pay", "/sell"]) {
      const fresh = await open(path, 375); await fresh.waitForTimeout(400); const want = await snap(fresh); await fresh.close();
      const p = await open(path, 1440); await p.waitForTimeout(400);
      const wide = await snap(p);
      await p.setViewportSize({ width: 375, height: 900 }); await p.waitForTimeout(700);
      const got = await snap(p); await p.close();
      ok(wide !== want, `${path}: the wraps bound at 1440px differ from those at 375px (control)`);
      ok(got === want, `${path}: narrowed from 1440px to 375px, the text is bound as a fresh load at 375px binds it`);
    }
    // The first binding of a long page runs in short turns too: no task holds
    // the thread for the whole pass (one unbroken pass over this page is a
    // task of several hundred ms), and the text ends bound as that unbroken
    // pass binds it. The unbroken pass is the one a part of the page drawn
    // after load still gets: every edit is taken back and <body> bound at once.
    const settled = async (p) => {
      let last = null, same = 0;
      for (let i = 0; i < 100 && same < 4; i++) {
        const now = await p.evaluate(() => { const h = document.querySelector("main").innerHTML; return `${h.length}:${(h.match(/\u2060|\u00A0|<wbr>/g) || []).length}`; });
        same = now === last ? same + 1 : 0; last = now;
        await p.waitForTimeout(100);
      }
    };
    // A pass in turns reads every tail before it writes any, and the page can
    // change in between: a part drawn after load and bound (a report), a
    // redraw, another call for the document, a change of width. Whatever
    // interleaves, every paragraph's visible text is its source text, letter
    // for letter (the joiners and no-break spaces the pass adds read as
    // nothing and as a space). The script is the shipped one, on a page of its
    // own; "fonts" is a report drawn while the web fonts still load, so the
    // document's first binding and the part's both wait for them.
    {
      const chromeJs = readFileSync(new URL("../assets/js/site-chrome.js", import.meta.url), "utf8");
      const para = (i, v = "") => `Paragraph ${i}${v} explains a pay-per-call route and its proof-of-work tier, then names the well-known x402 file, a first-party read/write store and a ten-minute look-back window.`;
      const pageOf = (n, mode) => `<!doctype html><html><head><meta charset="utf-8"><style>
${mode === "fonts" ? '@font-face{font-family:"Slow";src:url("/slow.woff2") format("woff2");font-display:swap}' : ""}
body{font-family:${mode === "fonts" ? '"Slow",' : ""}Georgia,serif;font-size:16px} main{max-width:640px;margin:0 auto} p{margin:0 0 12px}
</style></head><body><main><div id="app">${mode === "fonts" ? "<p>Loading the report.</p>" : Array.from({ length: n }, (_, i) => `<p>${para(i)}</p>`).join("")}</div></main><footer><p>Footer text of a few plain words here.</p></footer>
<script src="/site-chrome.js"></script>
<script>
var para=${para.toString()};
window.__want=[];for(var i=0;i<${n};i++)window.__want.push(para(i));
window.__draw=function(v){var app=document.getElementById('app'),h='';window.__want=[];for(var i=0;i<${n};i++){var t=para(i,v);window.__want.push(t);h+='<p>'+t+'</p>';}app.innerHTML=h;};
document.addEventListener('DOMContentLoaded',function(){
  var app=document.getElementById('app');
  ${mode === "fonts" ? "setTimeout(function(){window.__draw('');if(window.a402BindWidows)window.a402BindWidows(app);},30);" : ""}
  ${mode === "mutate" ? `/* after the pass's first turn: other scripts rewrite, replace and remove text it has read */
  var ps=app.querySelectorAll('p');for(var i=0;i<ps.length;i++){var t=null;if(i%4===1){t='Short text '+i+' now ends here.';ps[i].firstChild.data=t;}else if(i%4===2){t=para(i,' redrawn');ps[i].innerHTML=t;}else if(i%4===3){t='A new block '+i+' put in place of the old one, with a hyphenated-word and a look-back window.';var np=document.createElement('p');np.textContent=t;ps[i].parentNode.replaceChild(np,ps[i]);}if(t!==null)window.__want[i]=t;}` : ""}
  ${mode === "again" ? "window.a402BindWidows(document);window.a402BindWidows(app);setTimeout(function(){window.a402BindWidows(document);window.a402BindWidows(app);},5);" : ""}
});
</script></body></html>`;
      const openProbe = async (n, mode) => {
        const p = await browser.newPage({ viewport: { width: 390, height: 900 } });
        await p.route("**/*", async (route) => {
          const u = new URL(route.request().url());
          if (u.pathname === "/") return route.fulfill({ contentType: "text/html", body: pageOf(n, mode) });
          if (u.pathname === "/site-chrome.js") return route.fulfill({ contentType: "text/javascript", body: chromeJs });
          if (u.pathname === "/slow.woff2") { await new Promise((r) => setTimeout(r, 900)); return route.fulfill({ status: 404, body: "" }); }
          return route.fulfill({ status: 404, body: "" });
        });
        await p.goto("http://probe.invalid/", { waitUntil: "load" });
        return p;
      };
      const quiet = async (p) => { let last = null, same = 0; for (let i = 0; i < 120 && same < 5; i++) { const now = await p.evaluate(() => document.documentElement.dataset.wrapPasses === "running" ? null : document.getElementById("app").innerHTML.length); same = now !== null && now === last ? same + 1 : 0; last = now; await p.waitForTimeout(100); } };
      const textOf = (p) => p.evaluate(() => {
        const ps = [...document.querySelectorAll("#app p")];
        const clean = (t) => t.replace(/\u2060/g, "").replace(/\u00A0/g, " ");
        const bad = [];
        ps.forEach((el, i) => { const got = clean(el.textContent); if (got !== window.__want[i]) bad.push(`#${i} "${got.slice(-48)}" for "${window.__want[i].slice(-48)}"`); });
        return { paragraphs: ps.length, changed: bad.length, first: bad[0] || "", bound: (document.getElementById("app").textContent.match(/\u00A0|\u2060/g) || []).length };
      });
      for (const n of [40, 100, 400]) {
        const p = await openProbe(n, "fonts"); await p.waitForTimeout(1200); await quiet(p);
        const r = await textOf(p); await p.close();
        ok(r.paragraphs === n && r.changed === 0 && r.bound >= n, `a report of ${n} paragraphs drawn and bound while the fonts load keeps every paragraph's text (${r.changed} changed${r.first ? `: ${r.first}` : ""}; ${r.bound} bound spaces)`);
      }
      for (const [mode, what] of [["mutate", "text rewritten, replaced and removed under the first pass"], ["again", "the document and a part bound again while the first pass runs"]]) {
        const p = await openProbe(400, mode); await quiet(p);
        const r = await textOf(p); await p.close();
        ok(r.paragraphs === 400 && r.changed === 0 && r.bound >= 200, `${what}: every paragraph keeps its text (${r.changed} changed${r.first ? `: ${r.first}` : ""}; ${r.bound} bound spaces)`);
      }
      // The re-measure after a change of width is a pass in turns too: a part
      // redrawn and bound while it runs waits for it (nothing is bound in it
      // at the call), then is bound, with its text whole.
      {
        const p = await openProbe(400, "plain"); await quiet(p);
        const atCall = await p.evaluate(() => { window.a402Rebind(); window.__draw(" again"); window.a402BindWidows(document.getElementById("app")); return (document.getElementById("app").textContent.match(/\u00A0|\u2060/g) || []).length; });
        await quiet(p);
        const r = await textOf(p);
        await p.setViewportSize({ width: 520, height: 900 }); await p.waitForTimeout(230);
        await p.evaluate(() => { window.__draw(" resized"); window.a402BindWidows(document.getElementById("app")); });
        await quiet(p);
        const r2 = await textOf(p); await p.close();
        ok(atCall === 0 && r.changed === 0 && r.bound >= 200, `a part redrawn and bound while a re-measure runs waits for the pass and keeps its text (${atCall} edits at the call, ${r.changed} changed${r.first ? `: ${r.first}` : ""}; ${r.bound} bound spaces after)`);
        ok(r2.changed === 0 && r2.bound >= 200, `and the same after a change of width (${r2.changed} changed${r2.first ? `: ${r2.first}` : ""}; ${r2.bound} bound spaces)`);
      }
    }
    for (const width of [390, 1440]) {
      const p = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: true });
      // Each task on the page's main thread is read from a trace of the load,
      // by its thread time (tdur: the CPU the renderer's main thread spent in
      // it), not its wall length: a runner that takes the core away mid-task
      // lengthens the wall reading and not the work the page asked of the
      // thread. A task that blocks the thread waiting is not this page's (its
      // script makes no synchronous request), and a pass that binds the whole
      // page in one task is CPU from end to end, so it still reads whole.
      const trace = await p.context().newCDPSession(p);
      const traced = [];
      trace.on("Tracing.dataCollected", (d) => pushAll(traced, d.value));
      const traceDone = new Promise((r) => trace.once("Tracing.tracingComplete", r));
      await trace.send("Tracing.start", { traceConfig: { includedCategories: ["devtools.timeline", "disabled-by-default-devtools.timeline", "toplevel"] }, transferMode: "ReportEvents" });
      await p.goto(`${BASE}/changelog/archive`, { waitUntil: "load" });
      await settled(p);
      await trace.send("Tracing.end"); await traceDone; await trace.detach();
      const pagePid = (traced.find((e) => e.name === "ParseHTML" && String(e.args?.beginData?.url || "").includes("/changelog/archive")) || {}).pid;
      const mainTid = (traced.find((e) => e.ph === "M" && e.name === "thread_name" && e.pid === pagePid && e.args?.name === "CrRendererMain") || {}).tid;
      const tasks = traced.filter((e) => e.pid === pagePid && e.tid === mainTid && e.ph === "X" && /RunTask/.test(e.name) && Number.isFinite(e.tdur));
      // Each task is read less the HTML parse inside it: the parse of this
      // long document is the browser's work, fixed by the page's length, and
      // no binding decides it; every other part of a task (script, style,
      // layout, the binding's own relayout) stays counted. A binding pass in
      // one task is script and relayout, so it reads whole.
      const parses = traced.filter((e) => e.pid === pagePid && e.tid === mainTid && e.ph === "X" && e.name === "ParseHTML" && Number.isFinite(e.tdur));
      const ownMs = (t) => (t.tdur - parses.filter((x) => x.ts >= t.ts && x.ts < t.ts + t.dur).reduce((a, x) => a + x.tdur, 0)) / 1000;
      const longest = Math.round(Math.max(0, maxOf(tasks.map(ownMs))));
      const longestWall = Math.round(Math.max(0, maxOf(tasks.map((e) => e.dur / 1000))));
      const longestAny = Math.round(Math.max(0, maxOf(tasks.map((e) => e.tdur / 1000))));
      ok(pagePid !== undefined && mainTid !== undefined && tasks.length > 20, `/changelog/archive at ${width}px: the load's main-thread tasks are read from its trace (${tasks.length} tasks)`);
      const edits = await p.evaluate(() => (document.querySelector("main").innerHTML.match(/\u2060|\u00A0|<wbr>/g) || []).length);
      const inTurns = await snap(p);
      const once = await p.evaluate(() => {
        if (typeof a402Undo === "undefined" || typeof a402BindNow !== "function") return null;
        while (a402Undo.length) { try { a402Undo.pop()(); } catch (e) { /* a node the page rewrote */ } }
        const t0 = performance.now();
        a402BindNow(document.body);
        const ms = Math.round(performance.now() - t0);
        return { ms, html: document.querySelector("main").innerHTML.replace(/\s(?:tabindex|style|class|data-wbr)="[^"]*"/g, "") };
      });
      const atOnce = once && once.html;
      // The longest task on load also holds the browser's own parse, style and
      // layout of this long page, so a fixed bar reads the runner's speed. The
      // bar is the unbroken pass timed on the same page and runner (from the
      // undone page, the relayout it leaves included).
      // Read on thread time, the bar no longer has to absorb a runner that
      // deschedules the renderer. Measured 2026-12-12 over four local runs: the
      // shipped turns' longest load task 42 to 69 ms of thread time at either
      // width; a first binding planted as one unbroken pass (site-chrome.js
      // a402Turns given an endless slice) 155 to 191 ms at 390px and 276 to
      // 289 ms at 1440px, against unbroken passes of 133 to 154 ms and 214 to
      // 253 ms. The bar is 60% of the unbroken pass on the same page and
      // runner, held between 100 and 150 ms: the planted pass fails it by half
      // again at 390px and twice at 1440px, and the real turns pass it with
      // half again to spare; both figures scale with the runner's speed.
      const unbrokenMs = once ? once.ms : 0;
      const bar = Math.min(150, Math.max(100, Math.round(unbrokenMs * 0.6)));
      ok(edits >= 500 && once !== null && longest < bar, `/changelog/archive at ${width}px: the first binding of a long page runs in short turns (${edits} edits; the longest task on load ${longest} ms of thread time less its HTML parse (${longestAny} ms with it, ${longestWall} ms of wall time), under ${bar} ms: 60% of the unbroken pass of ${unbrokenMs} ms, held to 100 to 150)`);
      ok(atOnce !== null && inTurns === atOnce, `/changelog/archive at ${width}px: bound in turns, the text is bound as one unbroken pass binds it`);
      await p.close();
    }
    // A long page (a thousand bound tails) re-measures in short turns: the
    // call returns at once, no turn holds the thread, and the text ends bound
    // as a fresh load binds it, also when the width changes again mid-way.
    {
      const LONG = "/changelog/archive";
      const fresh = await open(LONG, 390); await settled(fresh); const want = await snap(fresh); await fresh.close();
      const fresh2 = await open(LONG, 414); await settled(fresh2); const want2 = await snap(fresh2); await fresh2.close();
      const p = await open(LONG, 1440); await settled(p);
      const edits = await p.evaluate(() => (document.querySelector("main").innerHTML.match(/\u2060|\u00A0|<wbr>/g) || []).length);
      await p.evaluate(() => { window.__long = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__long.push(e.duration); }).observe({ entryTypes: ["longtask"] }); });
      // Wait for the outcome, not a fixed time: a slow runner stretches a
      // long page's turns. Poll until the text is the fresh load's, up to a
      // deadline, then read it once more to confirm nothing follows.
      const boundAs = async (pg, target, ms = 30_000) => { const end = Date.now() + ms; let cur = await snap(pg); while (cur !== target && Date.now() < end) { await pg.waitForTimeout(250); cur = await snap(pg); } await pg.waitForTimeout(500); return (await snap(pg)) === cur ? cur : null; };
      await p.setViewportSize({ width: 390, height: 900 });
      const got = await boundAs(p, want);
      const longest = await p.evaluate(() => Math.round(Math.max(0, ...window.__long)));
      const call = await p.evaluate(() => { const t = []; for (let i = 0; i < 3; i++) { const s = performance.now(); window.a402Rebind(); t.push(performance.now() - s); } return Math.round(t.sort((a, b) => a - b)[1]); });
      const again = await boundAs(p, want);
      ok(edits >= 500, `${LONG} is a long page for the pass (${edits} edits at 1440px)`);
      ok(call < 50 && longest < 300, `${LONG}: a changed width re-measures in short turns (the call returns in ${call} ms, the longest task after the resize ${longest} ms)`);
      ok(got === want && again === want, `${LONG}: narrowed from 1440px to 390px it is bound as a fresh load binds it, and again after three more passes started over each other`);
      await p.setViewportSize({ width: 400, height: 900 }); await p.waitForTimeout(260);
      await p.setViewportSize({ width: 414, height: 900 });
      ok((await boundAs(p, want2)) === want2, `${LONG}: a width that changes again while a pass runs ends bound for the last width`);
      await p.close();
    }
    // A re-measure waits for the web fonts as the first binding does: with a
    // face still loading, the old edits are taken back and nothing is measured
    // until the fonts are ready (the fallback face measures differently).
    {
      const p = await open("/how-to-pay", 375); await p.waitForTimeout(400);
      const want = await snap(p);
      const joins = () => p.evaluate(() => (document.querySelector("main").innerHTML.match(/\u2060|\u00A0/g) || []).length);
      const bound = await joins();
      await p.evaluate(() => {
        let ready; const pending = new Promise((r) => { ready = r; });
        window.__fontsReady = ready;
        window.__fontState = "loading";
        Object.defineProperty(document, "fonts", { configurable: true, get: () => ({ get status() { return window.__fontState; }, ready: pending }) });
        window.a402Rebind();
      });
      await p.waitForTimeout(500);
      const waiting = await joins();
      await p.evaluate(() => { window.__fontState = "loaded"; window.__fontsReady(); });
      await p.waitForFunction((n) => (document.querySelector("main").innerHTML.match(/\u2060|\u00A0/g) || []).length >= n, bound, { timeout: 5000 }).catch(() => {});
      const got = await snap(p);
      ok(bound >= 5 && waiting < bound, `/how-to-pay: with a web font still loading, a re-measure binds nothing yet (${bound} joins bound, ${waiting} while the font loads)`);
      ok(got === want, "/how-to-pay: once the fonts are ready the text is bound as a fresh load binds it");
      await p.close();
    }
    const p = await open("/how-to-pay", 1440); await p.waitForTimeout(400);
    const before = await snap(p);
    await p.setViewportSize({ width: 1440, height: 500 }); await p.waitForTimeout(500);
    ok((await snap(p)) === before, "a change of height alone (a phone's address bar) re-measures nothing");
    await p.close();
  }
  {
    const p = await open("/start");
    await p.waitForSelector("#phone .ml-code-copy", { timeout: 8000 }).catch(() => {});
    const r = await p.evaluate(() => {
      const box = (e) => { const b = e.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, w: b.width, h: b.height }; };
      const textOf = (e) => { const rng = document.createRange(); rng.selectNodeContents(e); return [...rng.getClientRects()].filter((x) => x.width > 0).map((x) => ({ left: x.left, right: x.right, top: x.top, bottom: x.bottom })); };
      const cards = [...document.querySelectorAll("#apps .st-card")].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      const addr = document.getElementById("st-connector-url"), abtn = document.querySelector("#phone .st-copy");
      const blocks = [{ label: abtn?.textContent.trim(), btn: abtn && !abtn.hidden ? box(abtn) : null, text: addr ? textOf(addr) : [] }, ...[...document.querySelectorAll("#phone .ml-code")].map((b) => {
        const btn = b.querySelector(".ml-code-copy");
        return { label: btn?.getAttribute("aria-label"), btn: btn && box(btn), text: textOf(b.querySelector("code")) };
      })];
      const install = document.querySelector("#phone [data-st-install]");
      const contact = document.querySelector("#phone [data-st-contact]"), card = document.getElementById("phone");
      const contactAt = contact && { ...box(contact), lines: textOf(contact).length, href: contact.getAttribute("href"), text: contact.textContent.trim(), inCard: card.getBoundingClientRect().left <= contact.getBoundingClientRect().left && contact.getBoundingClientRect().right <= card.getBoundingClientRect().right && contact.getBoundingClientRect().bottom <= card.getBoundingClientRect().bottom, foot: document.querySelector("footer a[href^='mailto:']")?.getAttribute("href") };
      return { first: cards[0]?.id, blocks, install: install && box(install), contact: contactAt, qr: Boolean(document.querySelector("#phone [data-st-qr]")?.offsetParent), sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    });
    ok(r.first === "phone", `/start at 375 px: the phone card is the first app card (${r.first})`);
    ok(r.blocks.length === 2 && r.blocks.every((b) => b.btn && b.btn.w >= 44 && b.btn.h >= 44) && r.install && r.install.h >= 44, `/start at 375 px: the phone card's copy buttons and Add to Claude are 44 px targets (${r.blocks.map((b) => b.btn && `${Math.round(b.btn.w)}x${Math.round(b.btn.h)}`).join(", ")}, ${r.install && Math.round(r.install.h)})`);
    ok(r.blocks.length === 2 && r.blocks.every((b) => b.btn && b.text.length && !b.text.some((t) => overlap(t, b.btn))), "/start at 375 px: neither copy button sits on the text it copies");
    ok(r.blocks.map((b) => b.label).join() === "Copy address,Copy the first prompt", `/start: each copy button is named for what it copies (${r.blocks.map((b) => b.label).join(", ")})`);
    ok(!r.qr, "/start at 375 px: the QR code (for a desktop screen) is not shown on a phone");
    ok(r.contact && r.contact.text === "Contact" && r.contact.href === r.contact.foot && r.contact.h >= 44 && r.contact.w >= 44 && r.contact.lines === 1 && r.contact.inCard, `/start at 375 px: the phone card's Contact link opens the footer's contact target, is a 44 px target on one line inside the card (${r.contact && `${r.contact.href}, ${Math.round(r.contact.w)}x${Math.round(r.contact.h)}, ${r.contact.lines} line`})`);
    ok(r.sideways <= 0, `/start at 375 px: the page does not scroll sideways (${r.sideways})`);
    await p.close();
  }
  {
    // Every in-page link on /start lands its target below the sticky bar.
    const p = await open("/start");
    const ids = await p.evaluate(() => [...new Set([...document.querySelectorAll('main a[href^="#"]')].map((a) => a.getAttribute("href").slice(1)).filter(Boolean))]);
    const hidden = [];
    for (const id of ids) {
      await p.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
      await p.locator(`main a[href="#${id}"]`).first().evaluate((a) => a.click());
      await p.waitForFunction(() => { const y = scrollY, w = window; const still = w.__y === y; w.__y = y; return still && y > 0; }, null, { polling: 200, timeout: 5000 }).catch(() => {});
      const r = await p.evaluate((i) => ({ top: document.getElementById(i)?.getBoundingClientRect().top ?? -1, bar: document.querySelector('nav[aria-label="Main"]').getBoundingClientRect().bottom }), id);
      if (r.top < r.bar) hidden.push(`#${id} at ${Math.round(r.top)} under ${Math.round(r.bar)}`);
    }
    ok(ids.includes("phone") && hidden.length === 0, `/start at 375 px: each of ${ids.length} in-page links lands below the sticky bar (${hidden.join(", ") || "none hidden"})`);
    await p.close();
  }
  {
    // The phone walkthrough video: under the phone card, nothing but its poster
    // loads before a tap, captions on, never autoplays (reduced motion too).
    const ctx = await browser.newContext({ viewport: { width: 375, height: 900 }, hasTouch: true, reducedMotion: "reduce" });
    const p = await ctx.newPage();
    const media = [], csp = [];
    p.on("request", (q) => { if (/\/media\/phone-walkthrough\.(webm|mp4|vtt)/.test(q.url())) media.push(q.url()); });
    p.on("console", (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) csp.push(m.text()); });
    await p.goto(`${BASE}/start`, { waitUntil: "load" });
    await p.locator("#phone-video video").scrollIntoViewIfNeeded(); await p.waitForTimeout(800);
    const v = await p.evaluate(() => {
      const el = document.querySelector("#phone-video video"), t = el && el.querySelector("track");
      const card = document.getElementById("phone");
      return el && { after: card.nextElementSibling?.id, preload: el.getAttribute("preload"), autoplay: el.hasAttribute("autoplay"), muted: el.hasAttribute("muted"), inline: el.hasAttribute("playsinline"), controls: el.hasAttribute("controls"), w: el.getAttribute("width"), h: el.getAttribute("height"), poster: el.getAttribute("poster"), paused: el.paused, track: t && { kind: t.kind, def: t.default, lang: t.srclang, src: t.getAttribute("src") }, sources: [...el.querySelectorAll("source")].map((x) => x.type), box: Math.round(el.getBoundingClientRect().height), sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    });
    ok(v && v.after === "phone-video" && v.preload === "none" && !v.autoplay && v.muted && v.inline && v.controls && v.paused && v.w === "390" && v.h === "844" && new RegExp(`^/media/${CONNECTOR_ON ? "phone-credits" : "phone-walkthrough"}\\.jpg\\?v=`).test(v.poster) && v.sources.join() === "video/webm,video/mp4", `/start: the walkthrough video (${CONNECTOR_ON ? "the credits steps" : "the free steps"}) sits under the phone card, preload none, no autoplay, muted, inline, with a poster (${JSON.stringify(v && { preload: v.preload, autoplay: v.autoplay, paused: v.paused })})`);
    ok(v && v.track && v.track.kind === "captions" && !v.track.def && v.track.lang === "en" && /\.vtt\?v=/.test(v.track.src), "/start: the video has an English captions track (not default, so it does not load with the page)");
    ok(v && v.box > 400 && v.sideways <= 0, `/start at 375 px: the video's box is reserved and nothing scrolls sideways (${v && v.box} px)`);
    ok(media.length === 0, `/start: no video or caption bytes load before a tap (${media.join(", ") || 0})`);
    await p.locator("#phone-video video").evaluate((el) => el.play());
    await p.waitForFunction(() => { const el = document.querySelector("#phone-video video"); return el.currentTime > 0.3 && el.textTracks[0] && el.textTracks[0].cues && el.textTracks[0].cues.length > 0; }, null, { timeout: 10000 }).catch(() => {});
    const played = await p.evaluate(() => { const el = document.querySelector("#phone-video video"); return { t: el.currentTime, cues: el.textTracks[0]?.cues?.length || 0, mode: el.textTracks[0]?.mode, src: el.currentSrc }; });
    ok(played.t > 0.3 && played.cues >= 5 && played.mode === "showing" && csp.length === 0, `/start: after a tap the video plays under the CSP with its captions (${played.t.toFixed(1)} s, ${played.cues} cues, ${played.src.replace(/^.*\//, "")}${csp.length ? `; ${csp[0]}` : ""})`);
    await ctx.close();
    const vtt = await (await fetch(`${BASE}${v.track.src}`)).text();
    ok(/^WEBVTT\n/.test(vtt) && !/\u2014/.test(vtt) && !/colour|favour|centre/i.test(vtt), "the captions are WebVTT with no em dash and US spelling");
    for (const [f, type] of [["webm", "video/webm"], ["mp4", "video/mp4"], ["jpg", "image/jpeg"], ["vtt", "text/vtt"]]) {
      const url = f === "jpg" ? v.poster : f === "vtt" ? v.track.src : v.poster.replace(".jpg", `.${f}`);
      const r = await fetch(`${BASE}${url}`); const body = await r.arrayBuffer();
      ok(r.status === 200 && (r.headers.get("content-type") || "").startsWith(type) && /max-age=31536000, immutable/.test(r.headers.get("cache-control") || "") && body.byteLength > 0 && (f === "vtt" || f === "jpg" || body.byteLength < 1_000_000), `${url.replace(/\?.*/, "")}: 200 ${r.headers.get("content-type")}, ${r.headers.get("cache-control")}, ${body.byteLength} bytes`);
    }
    const ranged = await fetch(`${BASE}/media/phone-walkthrough.webm`, { headers: { Range: "bytes=0-99" } });
    ok(ranged.status === 206 && (await ranged.arrayBuffer()).byteLength === 100, "/media: a byte range answers 206 (a phone's player asks for ranges)");
    ok((await fetch(`${BASE}/media/..%2Fjs%2Fstart-phone.js`)).status === 404 && (await fetch(`${BASE}/media/other.webm`)).status === 404, "/media: only the listed files are served");
  }
  {
    // A tap on Copy address: the clipboard holds the address, the button reads Copied, and no dialog opens.
    const ctx = await browser.newContext({ viewport: { width: 375, height: 900 }, hasTouch: true, permissions: ["clipboard-read", "clipboard-write"] });
    const p = await ctx.newPage();
    let dialogs = 0; p.on("dialog", (d) => { dialogs++; d.dismiss().catch(() => {}); });
    await p.goto(`${BASE}/start`, { waitUntil: "load" });
    const btn = p.locator("#phone .st-copy");
    await btn.waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
    await btn.tap();
    await p.waitForFunction(() => document.querySelector("#phone .st-copy")?.textContent === "Copied", null, { timeout: 4000 }).catch(() => {});
    const got = await p.evaluate(async () => ({ label: document.querySelector("#phone .st-copy").textContent, clip: await navigator.clipboard.readText().catch(() => null), addr: document.getElementById("st-connector-url").textContent.trim(), said: document.getElementById("st-copy-say").textContent }));
    ok(got.label === "Copied" && got.clip === got.addr && (CONNECTOR_ON ? /\/mcp\/credits$/ : /\/mcp$/).test(got.addr) && got.said === "Address copied" && dialogs === 0, `/start: Copy address puts ${got.addr} on the clipboard and reads Copied, with no dialog (${got.label}, ${got.clip})`);
    await ctx.close();
  }
  {
    // The QR code decodes to the documented install link for the address the card prints.
    const p = await open("/start", 1440);
    const qr = p.locator("#phone [data-st-qr] svg");
    await qr.scrollIntoViewIfNeeded();
    const png = PNG.sync.read(await qr.screenshot());
    const code = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
    const addr = (await p.textContent("#st-connector-url")).trim();
    const href = await p.getAttribute("#phone [data-st-install]", "href");
    let u = null; try { u = new URL(code?.data || ""); } catch { /* not a URL */ }
    ok(u && code.data === href && u.origin + u.pathname === "https://claude.ai/customize/connectors" && u.searchParams.get("modal") === "add-custom-connector" && u.searchParams.get("connectorName") === "Agent402" && u.searchParams.get("connectorUrl") === addr, `/start at 1440 px: the QR code decodes to the install link for ${addr} (${code?.data})`);
    await p.close();
  }
  {
    // The free path names no payment word before the one step where a person pays.
    const p = await open("/start");
    // With the credits connector on, the phone card's pay step is the card:
    // it has no wallet step, so the whole path through the phone card names
    // no crypto payment word, and the card's own text says a card pays.
    const r = await p.evaluate(() => {
      const pay = document.querySelector("#phone [data-pay-step]"), card = document.getElementById("phone"), main = document.querySelector("main");
      if (!card || !main) return null;
      const rng = document.createRange(); rng.setStart(main, 0);
      if (pay) rng.setEndBefore(pay); else rng.setEndAfter(card);
      return { before: rng.toString(), pay: pay ? pay.textContent : null, card: card.textContent };
    });
    const WORDS = /\b(wallet|usdc|x402|mpp|crypto|stablecoins?|blockchain|on-?chain|tokens?|gas|base network)\b/i;
    ok(r && !WORDS.test(r.before) && r.before.includes("Add to Claude") && r.before.includes("free tools"), `/start: the free path reads with no payment word ${CONNECTOR_ON ? "through the phone card (credits connector on)" : "before the pay step"} (${r && (r.before.match(WORDS) || ["none"])[0]})`);
    if (CONNECTOR_ON) ok(r && r.pay === null && /A card pays for most paid tools from your credits balance/.test(r.card) && /sign in with your email/.test(r.card), "/start: with the credits connector on, the phone card's pay step is the card after an email sign-in, with no wallet step");
    else ok(r && /crypto wallet/.test(r.pay) && /USDC/.test(r.pay), "/start: the pay step introduces the wallet and USDC");
    await p.close();
  }
  {
    // GA events: a stand-in consent module and gtag record what the page sends.
    const run = async (width, steps) => {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width < 500, permissions: ["clipboard-read", "clipboard-write"] });
      await ctx.addInitScript(() => {
        let state = "pending"; const fns = [];
        window.__ga = [];
        window.a402Consent = { gpc: false, state: () => state, whenGranted: (f) => { fns.push(f); if (state === "granted") f(); }, onWithdrawn: () => {} };
        window.__grant = () => { state = "granted"; window.gtag = function () { window.__ga.push([...arguments]); }; fns.forEach((f) => f()); };
        window.__deny = () => { state = "denied"; window.__ga.push(["withdrawn"]); };
      });
      const p = await ctx.newPage();
      await p.goto(`${BASE}/start`, { waitUntil: "load" });
      await p.waitForSelector("#phone .ml-code-copy", { timeout: 8000 }).catch(() => {});
      for (const s of steps) await s(p);
      const events = await p.evaluate(() => window.__ga);
      await ctx.close();
      return events;
    };
    const look = async (p) => { await p.locator("#phone").scrollIntoViewIfNeeded(); await p.waitForTimeout(300); };
    // Add to Claude leaves the page, so the test stops its navigation and keeps the click.
    const copies = async (p) => { await p.evaluate(() => document.querySelector("#phone [data-st-install]").addEventListener("click", (e) => e.preventDefault())); await p.locator("#phone [data-st-install]").click(); await p.locator("#phone .st-copy").click(); await p.locator('#phone .ml-code[data-name="the first prompt"] .ml-code-copy').click(); await p.waitForTimeout(300); };
    const grant = (p) => p.evaluate(() => window.__grant());
    const pending = await run(1440, [look, copies]);
    ok(pending.length === 0, `GA: with consent pending, no event goes out (${pending.length})`);
    const denied = await run(1440, [(p) => p.evaluate(() => window.__deny()), look, copies]);
    ok(denied.length === 1 && denied[0][0] === "withdrawn", `GA: with consent refused, no event goes out (${denied.length})`);
    // Withdrawn after a grant: Google's tag stays defined, and still nothing more goes out.
    const withdrawnAll = await run(375, [grant, (p) => p.evaluate(() => window.__deny()), look, copies]);
    const withdrawn = withdrawnAll.slice(withdrawnAll.findIndex((e) => e[0] === "withdrawn") + 1);
    ok(withdrawnAll.some((e) => e[0] === "withdrawn") && withdrawn.length === 0, `GA: after consent is withdrawn, no event goes out though the tag is loaded (${withdrawn.map((e) => e[1]).join(", ") || "none"})`);
    const later = await run(1440, [look, copies, grant, copies]);
    const names = later.map((e) => e[1]).sort();
    ok(names.join() === "connector_add_click,connector_qr_view,connector_test_view,connector_url_copy,phone_path_view,test_prompt_copy", `GA: once granted, the views seen before go out and each copy goes out (${names.join(", ")})`);
    ok(later.every((e) => e[0] === "event" && JSON.stringify(e[2]) === '{"transport_type":"beacon"}'), "GA: every event carries its name only, no text, URL or parameter");
    const phone = await run(375, [grant, look, copies]);
    ok(!phone.some((e) => e[1] === "connector_qr_view") && phone.some((e) => e[1] === "phone_path_view"), `GA at 375 px: no QR view is sent where the QR is not shown (${phone.map((e) => e[1]).join(", ")})`);
  }
  {
    // /tools filters: counts equal the derived sets, with and without script.
    const pricing = await (await fetch(`${BASE}/api/pricing`)).json();
    const all = pricing.endpoints.length, free = pricing.endpoints.filter((e) => e.computePayable).length;
    const noJs = await browser.newContext({ viewport: { width: 375, height: 900 }, javaScriptEnabled: false });
    const q = await noJs.newPage();
    await q.goto(`${BASE}/tools?pay=free&phone=1`, { waitUntil: "load" });
    const r = await q.evaluate(() => {
      const n = (v) => Number(document.querySelector(`.tl-filter input[value="${v}"]`).closest("label").querySelector(".tl-n").textContent.replace(/,/g, ""));
      const rows = [...document.querySelectorAll(".tl-row")];
      const shown = rows.filter((x) => !x.hidden && x.offsetParent);
      return { counts: { all: n("all"), free: n("free"), paid: n("paid"), phone: n("1") }, rows: rows.length, freeRows: rows.filter((x) => x.dataset.pay === "free").length, phoneRows: rows.filter((x) => x.dataset.phone === "1"), shown: shown.length, shownOk: shown.every((x) => x.dataset.pay === "free" && x.dataset.phone === "1"), phoneFree: rows.filter((x) => x.dataset.phone === "1").every((x) => x.dataset.pay === "free"), phoneFreeN: rows.filter((x) => x.dataset.phone === "1" && x.dataset.pay === "free").length, phonePaid: rows.filter((x) => x.dataset.phone === "1" && x.dataset.pay === "paid").length, count: document.getElementById("tl-count").textContent, checked: [...document.querySelectorAll(".tl-filter input:checked")].map((i) => i.value).join() , submit: Boolean(document.querySelector("[data-tl-submit]").offsetParent) };
    });
    ok(r.counts.all === all && r.counts.free === free && r.counts.paid === all - free && r.rows === all && r.freeRows === free, `/tools: All, Free and Paid count the catalog and its proof-of-work set (${JSON.stringify(r.counts)}; pricing ${all}/${free})`);
    // Works on phone: the free tools a phone can run, plus, while the credits
    // connector is on, the paid tools a credits balance pays there.
    const fmt = (n) => (n ? `${n.toLocaleString("en-US")} ${n === 1 ? "tool" : "tools"}` : "No tool matches these filters.");
    if (CONNECTOR_ON) ok(r.counts.phone === r.phoneRows.length && r.counts.phone > 0 && r.phonePaid > 0 && r.phoneFreeN > 0 && r.phoneFreeN < free, `/tools: Works on phone counts its rows, free tools and the paid tools the credits connector pays (${r.counts.phone}: ${r.phoneFreeN} free, ${r.phonePaid} paid)`);
    else ok(r.counts.phone === r.phoneRows.length && r.phoneFree && r.counts.phone > 0 && r.counts.phone < free, `/tools: Works on phone counts its rows, all of them free (${r.counts.phone})`);
    ok(r.shown === r.phoneFreeN && r.shownOk && r.count === fmt(r.phoneFreeN) && r.checked === "free,1" && r.submit, `/tools?pay=free&phone=1 with no script: the list shows the ${r.shown} free phone tools and the form a Show tools button`);
    // With no script, the address's copy button (which needs one) is not shown.
    const st = await noJs.newPage();
    await st.goto(`${BASE}/start`, { waitUntil: "load" });
    ok(await st.evaluate(() => { const b = document.querySelector("#phone .st-copy"); return Boolean(b) && b.offsetParent === null && Boolean(document.getElementById("st-connector-url").offsetParent); }), "/start with no script: the address shows as text and no dead Copy address button");
    await noJs.close();
    const p = await open("/tools", 375);
    await p.evaluate(() => { window.__same = 1; });
    await p.locator('.tl-filter input[value="paid"]').check();
    const paid = await p.evaluate(() => ({ shown: [...document.querySelectorAll(".tl-row")].filter((x) => !x.hidden).length, count: document.getElementById("tl-count").textContent, url: location.search, same: window.__same, submit: document.querySelector("[data-tl-submit]").offsetParent === null }));
    await p.locator('.tl-filter input[name="phone"]').check();
    const none = await p.evaluate(() => ({ shown: [...document.querySelectorAll(".tl-row")].filter((x) => !x.hidden).length, count: document.getElementById("tl-count").textContent, same: window.__same }));
    ok(paid.shown === all - free && paid.count === `${(all - free).toLocaleString("en-US")} tools` && paid.url === "?pay=paid" && paid.same === 1 && paid.submit, `/tools with script: Paid filters in place with no reload (${paid.shown}, ${paid.url})`);
    if (CONNECTOR_ON) ok(none.shown === r.phonePaid && none.shown > 0 && none.count === fmt(r.phonePaid) && none.same === 1, `/tools with script: Paid and Works on phone together list the ${r.phonePaid} paid tools the credits connector pays (${none.shown}, ${none.count})`);
    else ok(none.shown === 0 && none.count === "No tool matches these filters." && none.same === 1, "/tools with script: Paid and Works on phone together say no tool matches");
    const tap = await p.evaluate(() => [...document.querySelectorAll(".tl-chip")].map((c) => Math.round(c.getBoundingClientRect().height)));
    ok(tap.every((h) => h >= 44), `/tools at 375 px: every filter is a 44 px target (${tap.join(",")})`);
    await p.close();
  }
  {
    // A contact link on every HTML page class in the sitemap.
    const xml = await (await fetch(`${BASE}/sitemap.xml`)).text();
    const paths = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
    const seen = new Set(), pick = [];
    for (const path of paths) { const seg = path.split("/").filter(Boolean); const k = seg.length <= 1 ? path : `/${seg[0]}/*${seg.length > 2 ? "/*" : ""}`; if (!seen.has(k)) { seen.add(k); pick.push(path); } }
    const missing = []; let html = 0;
    for (const path of pick) {
      const res = await fetch(`${BASE}${path}`); const body = await res.text();
      if (!/html/.test(res.headers.get("content-type") || "")) continue;
      html++;
      if (!/<footer[\s\S]*<a [^>]*href="(mailto:[^"@]+@[^"]+|\/company#contact)"[^>]*>\s*contact\s*<\/a>/i.test(body)) missing.push(path);
    }
    ok(html >= 20 && missing.length === 0, `every HTML page class in the sitemap has a footer contact link (${html} classes${missing.length ? `; missing: ${missing.join(", ")}` : ""})`);
  }
  // One card per app /start names: phone, Claude desktop, Grok Build, Claude Code,
  // Codex, OpenCode (src/start-page.js startApps; scripts/test-start-page.js holds the list).
  const START_APP_COUNT = 6;
  for (const width of [1024, 1280, 1440, 375]) {
    const p = await open("/start", width);
    await p.waitForSelector("#phone .ml-code-copy", { timeout: 8000 }).catch(() => {});
    const r = await p.evaluate(() => {
      const lines = (e) => { const g = document.createRange(); g.selectNodeContents(e); return [...g.getClientRects()].filter((x) => x.width > 0); };
      const cards = [...document.querySelectorAll("#apps .st-card")].map((c) => {
        const inner = c.getBoundingClientRect().bottom - parseFloat(getComputedStyle(c).paddingBottom);
        // Each block against the text before it; the card's last content against its inner edge.
        const gaps = [...c.querySelectorAll(".ml-code")].map((b) => { const prev = b.previousElementSibling; const ls = prev ? lines(prev) : []; return ls.length ? b.getBoundingClientRect().top - Math.max(...ls.map((x) => x.bottom)) : 999; });
        const ends = [...c.querySelectorAll("p, .ml-code")].map((e) => e.getBoundingClientRect().bottom);
        // The phone card's two columns, while they sit side by side.
        const side = [...c.querySelectorAll(".st-cols > div")]; const beside = side.length === 2 && Math.abs(side[0].getBoundingClientRect().top - side[1].getBoundingClientRect().top) < 2;
        const cols = beside ? side.map((d) => Math.max(...[...d.children].map((e) => e.getBoundingClientRect().bottom))) : [];
        return { id: c.id, gap: Math.round(Math.max(...gaps)), tail: Math.round(inner - Math.max(...ends)), cols: cols.length ? Math.round(Math.max(...cols) - Math.min(...cols)) : 0 };
      });
      const ask = document.querySelector("#phone .st-ask"), next = ask?.nextElementSibling;
      const askLines = ask ? new Set(lines(ask).map((x) => Math.round(x.top))).size : 0;
      const line = ask ? parseFloat(getComputedStyle(ask).lineHeight) : 0;
      return { cards, askLines, askAbove: Boolean(next && next.matches(".ml-code[data-name='the first prompt']")), line };
    });
    const show = r.cards.map((c) => `${c.id} ${c.gap}/${c.tail}/${c.cols}`).join(", ");
    ok(r.cards.length === START_APP_COUNT && r.cards.every((c) => c.gap <= 16), `/start at ${width} px: every app card's code block follows its sentence (gap/tail/columns px: ${show})`);
    ok(r.cards.length === START_APP_COUNT && r.cards.every((c) => c.tail <= r.line + 2 && c.cols <= r.line + 2), `/start at ${width} px: no app card ends on more than a line of empty space`);
    ok(r.askLines === 1 && r.askAbove, `/start at ${width} px: the prompt's label is one line, directly above the prompt (${r.askLines} line(s))`);
    await p.close();
  }
  // /recipes: a card's prompt follows the text above it (no hollow band where a
  // card beside it is taller), no card ends on more than a line of empty space,
  // and a note in a card does not end on a ragged tail.
  for (const width of [1024, 1280, 1440, 375]) {
    const p = await open("/recipes", width);
    await p.waitForSelector(".rc-card .ml-code-copy", { timeout: 8000 }).catch(() => {});
    const r = await p.evaluate(() => {
      const lines = (e) => { const g = document.createRange(); g.selectNodeContents(e); return [...g.getClientRects()].filter((x) => x.width > 0); };
      const rows = (e) => { const m = new Map(); for (const x of lines(e)) { const k = Math.round(x.top); const v = m.get(k) || { left: x.left, right: x.right }; m.set(k, { left: Math.min(v.left, x.left), right: Math.max(v.right, x.right) }); } return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v.right - v.left); };
      const cards = [...document.querySelectorAll(".rc-card")].map((c) => {
        const inner = c.getBoundingClientRect().bottom - parseFloat(getComputedStyle(c).paddingBottom);
        const gaps = [...c.querySelectorAll(".ml-code")].map((b) => { const prev = b.previousElementSibling; const ls = prev ? lines(prev) : []; return ls.length ? b.getBoundingClientRect().top - Math.max(...ls.map((x) => x.bottom)) : 999; });
        const ends = [...c.querySelectorAll("h2, p, .ml-code")].map((e) => e.getBoundingClientRect().bottom);
        const notes = [...c.querySelectorAll("p")].slice(1).map((e) => { const w = rows(e); const words = (e.textContent.trim().split(/\s+/)); const tailWords = (() => { const ls = lines(e); if (!ls.length) return 0; const lastTop = Math.round(Math.max(...ls.map((x) => x.top))); const g = document.createRange(); let n = 0; for (const word of e.textContent.matchAll(/\S+/g)) { g.setStart(e.firstChild, word.index); g.setEnd(e.firstChild, word.index + word[0].length); const b = g.getBoundingClientRect(); if (Math.round(b.top) >= lastTop - 1) n++; } return n; })(); return { rows: w.length, tail: w.length > 1 ? w[w.length - 1] / Math.max(...w) : 1, inner: w.length > 2 ? Math.min(...w.slice(0, -1)) / Math.max(...w) : 1, tailWords, words: words.length }; });
        return { id: c.id, gap: Math.round(Math.max(...gaps)), tail: Math.round(inner - Math.max(...ends)), notes };
      });
      const any = document.querySelector(".rc-card p");
      return { cards, line: any ? parseFloat(getComputedStyle(any).lineHeight) : 0, sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    });
    const show = r.cards.map((c) => `${c.id} ${c.gap}/${c.tail}`).join(", ");
    ok(r.cards.length >= 6 && r.cards.every((c) => c.gap <= 16), `/recipes at ${width} px: every card's prompt follows the text above it (gap/tail px: ${show})`);
    ok(r.cards.length >= 6 && r.cards.every((c) => c.tail <= r.line + 2), `/recipes at ${width} px: no card ends on more than a line of empty space (line ${r.line} px)`);
    const ragged = r.cards.flatMap((c) => c.notes.filter((n) => n.rows > 1 && (n.tail < 0.3 || n.tailWords < 3 || n.inner < 0.75)).map((n) => `${c.id} tail ${Math.round(n.tail * 100)}%/${n.tailWords} words, shortest inner line ${Math.round(n.inner * 100)}%`));
    ok(ragged.length === 0, `/recipes at ${width} px: no card note breaks raggedly: a short last line, or a line above it cut short (${ragged.join(", ") || "none"})`);
    ok(r.sideways <= 0, `/recipes at ${width} px: the page does not scroll sideways (${r.sideways})`);
    await p.close();
  }

  // Touch targets: on a phone (a coarse pointer) the header's brand link, theme
  // toggle and burger, the footer links, a code block's copy button, a small
  // button, the report alert's "Email me" button, a tab button, a text field and
  // a select, a link in a row of standalone links and a link alone in a table
  // cell are each 44 px tall or more (--tap-min), on six pages that between
  // them carry every one. Control: a
  // desktop mouse keeps the compact sizes, so the desktop look does not change.
  {
    const TOUCH = { ".ml-taprow > a": "link in a row of standalone links", "a.ml-cell-link": "link alone in a table cell", ".mlc-brand": "header brand link", ".ml-theme-toggle": "theme toggle", ".ml-burger": "menu button", ".ml-foot-links > a": "footer link", ".ml-foot-legal a": "footer legal link", ".ml-code-copy": "code Copy button", ".btn-sm": "small button", ".al-submit": "report Email me button", ".qs-tab": "quickstart tab", "main input[type=email]": "email field", "#pgSearch": "search field", "select.pg-select": "select" };
    const PAGES = ["/what-is-x402", "/quickstart", "/reports/sample/fund-report", "/playground", "/x402-test", "/press"];
    const measure = (sels) => Object.fromEntries(Object.keys(sels).map((sel) => [sel, [...document.querySelectorAll(sel)].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; }).map((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.width * 10) / 10, Math.round(r.height * 10) / 10, (el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 24)]; })]));
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const seen = new Set();
    for (const path of PAGES) {
      const p = await phone.newPage();
      await p.goto(`${BASE}${path}`, { waitUntil: "load" });
      await p.waitForFunction(() => document.documentElement.getAttribute("data-wrap-passes") === "done", null, { timeout: 30000 }).catch(() => {});
      ok(await p.evaluate(() => matchMedia("(pointer: coarse)").matches), `${path}: the phone context reads as a coarse pointer`);
      const got = await p.evaluate(measure, TOUCH);
      for (const [sel, boxes] of Object.entries(got)) {
        if (!boxes.length) continue;
        seen.add(sel);
        const small = boxes.filter(([w, h]) => w < 44 || h < 44);
        ok(small.length === 0, `${path} at 390 px on touch: every ${TOUCH[sel]} is 44x44 px or more (${boxes.length} read; under: ${JSON.stringify(small.slice(0, 4))})`);
      }
      await p.close();
    }
    await phone.close();
    const missing = Object.keys(TOUCH).filter((sel) => !seen.has(sel));
    ok(missing.length === 0, `the six pages carry every measured component (missing: ${missing.map((s) => TOUCH[s]).join(", ") || "none"})`);
    const desk = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await desk.goto(`${BASE}/what-is-x402`, { waitUntil: "load" });
    const d = await desk.evaluate(() => ({ coarse: matchMedia("(pointer: coarse)").matches, sm: Math.round(document.querySelector(".btn-sm").getBoundingClientRect().height), toggle: Math.round(document.querySelector(".ml-theme-toggle").getBoundingClientRect().height) }));
    ok(!d.coarse && d.sm < 44 && d.toggle < 44, `control: with a desktop mouse the small button and theme toggle keep their compact sizes (${JSON.stringify(d)})`);
    await desk.close();
  }
  // Tool page tables and the home price list at 360, 768 and 1280 px. On a
  // phone a parameter row is a card: its table is no wider than its box (a
  // grid track once took a description's unwrapped width: 5,960 px in a
  // 328 px box), no cell's text is drawn over another's (the name sat on the
  // type) and none runs past its own cell. The home price list clips at its
  // rounded box, so a route too wide for its row takes a second line.
  {
    const TABLE_PAGES = ["/tools/render", "/tools/barcode-decode", "/tools/v1-chat-metered", "/tools/extract", "/tools/json-validate"];
    const readTables = () => [...document.querySelectorAll(".tp-tw")].map((tw) => {
      let over = 0, past = 0, rows = 0;
      for (const tr of tw.querySelectorAll("tr")) {
        rows++;
        const cells = [...tr.children].map((c) => { const r = document.createRange(); r.selectNodeContents(c); return { text: r.getBoundingClientRect(), box: c.getBoundingClientRect() }; }).filter((c) => c.text.width > 0);
        for (let i = 0; i < cells.length; i++) {
          if (cells[i].text.right > cells[i].box.right + 1 || cells[i].text.left < cells[i].box.left - 1) past++;
          for (let j = i + 1; j < cells.length; j++) {
            const a = cells[i].text, b = cells[j].text;
            if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) over++;
          }
        }
      }
      return { box: tw.clientWidth, scroll: tw.scrollWidth, rows, over, past };
    });
    const readPrices = () => [...document.querySelectorAll(".hm-ptable")].flatMap((list) => {
      const box = list.getBoundingClientRect();
      return [...list.querySelectorAll("a > span")].filter((sp) => { const r = document.createRange(); r.selectNodeContents(sp); const t = r.getBoundingClientRect(); return t.right > box.right + 0.5 || t.left < box.left - 0.5 || sp.scrollWidth > sp.clientWidth + 1; }).map((sp) => sp.textContent.trim().slice(0, 40));
    });
    for (const width of [360, 768, 1280]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 } });
      const p = await ctx.newPage();
      for (const path of TABLE_PAGES) {
        await p.goto(`${BASE}${path}`, { waitUntil: "load" });
        await p.waitForFunction(() => document.documentElement.getAttribute("data-wrap-passes") === "done", null, { timeout: 30000 }).catch(() => {});
        const tables = await p.evaluate(readTables);
        const doc = await p.evaluate(() => document.documentElement.scrollWidth);
        ok(tables.length > 0 && tables.every((t) => t.rows > 1), `${path} at ${width} px: its parameter and response tables are read (${tables.length})`);
        ok(tables.every((t) => t.over === 0 && t.past === 0), `${path} at ${width} px: no table cell's text is drawn over another cell's or past its own cell (${JSON.stringify(tables)})`);
        if (width <= 600) ok(tables.every((t) => t.scroll <= t.box + 1), `${path} at ${width} px: each row is a card that wraps inside its box, nothing to scroll sideways (${tables.map((t) => `${t.scroll}/${t.box}`).join(", ")})`);
        ok(doc <= width, `${path} at ${width} px: the page does not scroll sideways (${doc})`);
      }
      await p.goto(`${BASE}/`, { waitUntil: "load" });
      await p.waitForFunction(() => document.documentElement.getAttribute("data-wrap-passes") === "done", null, { timeout: 30000 }).catch(() => {});
      const lists = await p.evaluate(() => document.querySelectorAll(".hm-ptable a > span").length);
      const cut = await p.evaluate(readPrices);
      ok(lists > 0 && cut.length === 0, `/ at ${width} px: no route or price of the price lists is cut by its box (${lists} read; cut: ${cut.join(" | ") || "none"})`);
      await ctx.close();
    }
  }
  {
    // The seller pages. A CI boot holds no outside seller, so the listed
    // seller's page is read in scripts/test-seller-status-page.js (its markup)
    // and here through the pages every boot serves.
    const SELLER_PAGES = ["/marketplace/seller", "/marketplace/seller/not-listed.example", "/sell/status-words", "/sell", "/marketplace/tools", "/marketplace/tools?q=not-listed.example", "/marketplace"];
    const past = () => {
      const w = document.documentElement.clientWidth;
      const out = [];
      for (const el of document.querySelectorAll("main *")) {
        const r = el.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0 && r.right > w + 1)) continue;
        let a = el.parentElement, inside = false;
        while (a && a !== document.body) { const cs = getComputedStyle(a); if (/(auto|scroll|hidden)/.test(cs.overflowX)) { inside = true; break; } a = a.parentElement; }
        if (!inside) out.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 24)}`);
      }
      return out.slice(0, 4);
    };
    for (const width of [360, 768, 1280]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 } });
      const p = await ctx.newPage();
      for (const path of SELLER_PAGES) {
        await p.goto(`${BASE}${path}`, { waitUntil: "load" });
        await p.waitForFunction(() => document.documentElement.getAttribute("data-wrap-passes") === "done", null, { timeout: 30000 }).catch(() => {});
        const doc = await p.evaluate(() => document.documentElement.scrollWidth);
        const over = await p.evaluate(past);
        ok(doc <= width && over.length === 0, `${path} at ${width} px: the page does not scroll sideways and nothing is drawn past its edge (${doc}; ${over.join(", ") || "none"})`);
        if (path === "/marketplace/seller" || path === "/sell") {
          const t = await p.evaluate(() => [...document.querySelectorAll('form[action="/marketplace/seller"] input, form[action="/marketplace/seller"] button')].map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; }));
          ok(t.length >= 2 && t.every(([w, h]) => w >= 24 && h >= 24), `${path} at ${width} px: the status lookup's field and button are targets of 24 px or more (${JSON.stringify(t)})`);
        }
        if (path === "/marketplace/tools") {
          const y = await p.evaluate(() => { const top = (e) => (e ? Math.round(e.getBoundingClientRect().top + scrollY) : null); return { search: top(document.querySelector(".ix-search input")), row: top(document.querySelector("table.ix tbody tr")), notes: top(document.getElementById("badges")), h: innerHeight }; });
          ok(y.search !== null && y.row !== null && y.search < y.row && y.row < y.notes && y.search < y.h * 0.6 && y.row < y.h * 1.5, `${path} at ${width} px: the search is on the first screen, above the first row, and the badge notes follow the rows (${JSON.stringify(y)})`);
        }
        if (path === "/sell/status-words" && width <= 600) {
          const cards = await p.evaluate(() => [...document.querySelectorAll(".ss-table")].map((t) => [t.scrollWidth, t.parentElement.clientWidth]));
          ok(cards.length >= 5 && cards.every(([sw, cw]) => sw <= cw + 1), `${path} at ${width} px: each table reads as cards inside its box (${cards.map((c) => c.join("/")).join(", ")})`);
        }
      }
      await ctx.close();
    }
  }
} finally {
  await browser.close();
}
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
