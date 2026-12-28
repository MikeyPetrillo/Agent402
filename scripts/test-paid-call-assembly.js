#!/usr/bin/env node
// "How a paid call works" (src/paid-call-assembly.js, assets/js/paid-assembly.js):
// the home page section that builds one paid call as the reader scrolls.
//
// From the modules, offline:
//   - the five steps in order, each a short headline and one sentence, as a
//     heading and an ordered list; the payment step names credits only while
//     they are on sale and the receipt step is there only while receipts are
//     signed, so a server that offers neither says neither;
//   - the price step says what /llms.txt's agent text says of the 402;
//   - the drawing is hidden from assistive technology and left out of the
//     markdown conversion, which carries the heading and the steps in order
//     (the home page has no markdown copy of its own; this is the converter
//     the server's page copies use, run over the home page's HTML);
//   - one edit point on the home page: after the agent door, in place of the
//     paid-call figure (whose id it keeps), with one deferred first-party
//     script and no inline one;
//   - only transform and opacity move, a band is hidden only under the mark
//     the script sets, and the script holds no scroll handler and measures
//     nothing; markup, styles and script together stay under the size cap.
//
// In Chromium, against a booted server, with the five-step wording set in:
//   - with JavaScript off and under reduced motion every band is drawn and
//     every step is on the page in order, at 1440 and 390 px;
//   - with motion on the bands start hidden, arrive by the end of the section,
//     and nothing in the section shifts while the page is scrolled through it;
//     the section is the same height in all three modes;
//   - the fallback (no CSS scroll-driven animation) lands every band on one
//     jump to the end, and clears them on a jump back;
//   - the stack sticks only on a wide, tall screen; a phone and a desktop at
//     200% zoom get the stack above the steps in the flow; no sideways scroll
//     at 320 px; the section adds 1.5 to 2.5 screens at 1440 x 900 and at most
//     two on a phone;
//   - every text in the section meets WCAG AA contrast in both themes.
//
//   node scripts/test-paid-call-assembly.js                (boots its own FREE_MODE server)
//   ASSEMBLY_OFFLINE=1 node scripts/test-paid-call-assembly.js   (module checks only)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { paidAssemblySteps, paidAssemblySection, paidAssemblyScript, PAID_ASSEMBLY_CSS, PAID_ASSEMBLY_ID, PAID_ASSEMBLY_HEADING, PAID_ASSEMBLY_ACTIONS } from "../src/paid-call-assembly.js";
import { htmlToMarkdown } from "../src/page-markdown.js";
import { agentsMd } from "../src/front-door.js";

/** Markup, styles and script together, gzipped: the cap, in bytes. */
const SIZE_CAP_GZIP = 4096;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const JS = readFileSync(new URL("../assets/js/paid-assembly.js", import.meta.url), "utf8");
const FIVE = { credits: true, receipts: true };
const words = (s) => s.trim().split(/\s+/).length;
const sentences = (s) => (s.match(/[.!?](\s|$)/g) || []).length;

// The steps and their wording.
{
  const steps = paidAssemblySteps(FIVE);
  ok(steps.map((s) => s.key).join(",") === "request,price,payment,answer,receipt", "five steps in order: request, price, payment, answer, receipt");
  ok(steps.every((s) => words(s.title) >= 2 && words(s.title) <= 4), `each headline is two to four words (${steps.map((s) => words(s.title)).join(", ")})`);
  ok(steps.every((s) => sentences(s.text) === 1 && words(s.text) <= 8), `each step is one sentence of at most 8 words (${steps.map((s) => words(s.text)).join(", ")})`);
  const all = steps.map((s) => `${s.title} ${s.text}`).join(" ");
  ok(!/[\u2013\u2014]/.test(all) && !/\b(every|always|never|all|any|instantly|guaranteed|plain English)\b/i.test(all), "no dash, no absolute and no \"plain English\" in the steps");
  ok(!/\$\d|\b\d+\s*(ms|seconds?|chains?|tools?)\b/i.test(all), "no price, count or speed in the steps");
  ok(steps[2].text === "By card with prepaid credits, or a stablecoin.", "with credits on sale the payment step names them");
  const wallet = paidAssemblySteps({ credits: false, receipts: true })[2].text;
  ok(!/credit|card/i.test(wallet) && wallet === "In a stablecoin, from its wallet.", "with credits off the payment step names the wallet alone");
  const unsigned = paidAssemblySteps({ credits: false, receipts: false });
  ok(unsigned.length === 4 && !/receipt|signed/i.test(JSON.stringify(unsigned)), "a server that signs no receipts has four steps and no receipt word");
  ok(!/receipt|signed/i.test(paidAssemblySection({ credits: false, receipts: false })), "and its section draws no receipt band");
  const hosted = `${PAID_ASSEMBLY_HEADING} ${all} ${PAID_ASSEMBLY_ACTIONS.flat().join(" ")} ${paidAssemblySection(FIVE)}`;
  ok(!/agent402|havok|hosted|our wallet|we /i.test(hosted), "nothing in the section names the hosted service or its operator");
  ok(agentsMd("https://example.test", {}).includes("An unpaid call answers HTTP 402 with the price") && /price/.test(steps[1].title) && /\b402\b/.test(steps[1].text), "the price step says what the agent text (/agents.md, /llms.txt) says: the 402 carries the price");
}

// The markup.
const html = paidAssemblySection(FIVE);
{
  const steps = paidAssemblySteps(FIVE);
  ok(new RegExp(`^<section id="${PAID_ASSEMBLY_ID}" class="pa" data-pa aria-labelledby="pa-h">\\s*<span id="paid-call"></span><h2 class="hm-h2" id="pa-h">How a paid call works\\.</h2>`).test(html), "a labelled section that opens with its h2, and keeps the id of the section it replaced");
  const list = (html.match(/<ol class="pa-steps" role="list">([\s\S]*?)<\/ol>/) || [])[1] || "";
  const items = [...list.matchAll(/<li class="pa-step" data-pa-step="([a-z]+)"><span class="pa-n" aria-hidden="true" data-md="skip">(\d)<\/span><h3 class="pa-t">([^<]+)<\/h3><p class="pa-s">([^<]+)<\/p><\/li>/g)];
  ok(items.length === 5 && items.every((m, i) => m[1] === steps[i].key && Number(m[2]) === i + 1 && m[3] === steps[i].title), "an ordered list of five items, each an h3 and one paragraph, in step order");
  ok(html.indexOf("<ol") < html.indexOf('class="pa-art"') && /<div class="pa-art" aria-hidden="true" data-md="skip">/.test(html), "the drawing follows the steps in the source and is hidden from assistive technology");
  const art = (html.match(/<div class="pa-art"[\s\S]*?<div class="pa-end">/) || [""])[0];
  ok([...art.matchAll(/data-pa-layer="([a-z]+)"/g)].map((m) => m[1]).join(",") === steps.map((s) => s.key).join(",") && !/<a\b|<button|tabindex|<img|<svg|<canvas|<video/.test(art), "one band per step, in order; nothing focusable and no image, canvas or video in the drawing");
  ok(/<div class="pa-end"><a class="btn btn-primary" href="\/tools">Browse tools<\/a><a class="btn btn-secondary" href="\/101">Payment guide<\/a><\/div>/.test(html), "one primary action (browse tools) and one secondary (the payment guide)");
  ok(!/<script|\son[a-z]+=|\sstyle=|https?:\/\//i.test(html), "no inline script, handler or style, and no outside address");
  ok(/^<script src="\/js\/paid-assembly\.js\?v=[^"]+" defer><\/script>$/.test(paidAssemblyScript()), "the script is one deferred first-party file");
}

// Styles and script: what moves, what hides, what it costs.
{
  const css = PAID_ASSEMBLY_CSS;
  const frames = (css.match(/@keyframes pa-drop\{([\s\S]*?\})\}/) || [])[1] || "";
  const moved = new Set([...frames.matchAll(/([a-z-]+):/g)].map((m) => m[1]));
  const transitions = [...css.matchAll(/transition:([^;}]+)/g)].flatMap((m) => m[1].split(",").map((t) => t.trim().split(" ")[0]));
  ok(moved.size === 2 && moved.has("opacity") && moved.has("transform") && transitions.length > 0 && transitions.every((p) => p === "opacity" || p === "transform"), "only opacity and transform animate");
  const motion = css.indexOf("@media (prefers-reduced-motion:no-preference){");
  const before = css.slice(0, motion).replace(/@keyframes pa-drop\{[\s\S]*?\}\}/, "");
  ok(motion > 0 && !/(?<![a-z-])(opacity|transform|animation[a-z-]*|transition|visibility):|display:none/.test(before), "outside the motion block no rule hides or moves anything");
  const after = css.slice(motion).split("\n").filter((l) => /opacity:0|animation-name/.test(l));
  ok(after.length >= 2 && after.every((l) => /^\.pa-(io|run) /.test(l)), "a band starts hidden only under a mark the script sets (pa-run, pa-io)");
  ok(!/position:sticky/.test(css.slice(0, css.indexOf("@media (min-width:901px) and (min-height:560px){"))) && (css.match(/position:sticky/g) || []).length === 1, "the stack sticks only inside the wide and tall layout");
  ok(/@supports \(animation-timeline:view\(\)\) and \(timeline-scope:--pa-0\)\{/.test(css), "scroll-driven animation sits behind @supports");
  ok(!/url\(|@import|#[0-9a-f]{3,8}\b|\d(ms|s)\b/i.test(css), "no outside resource, no raw color and no literal time in the styles");
  ok(!/addEventListener\(\s*['"](scroll|wheel|touchmove)|getBoundingClientRect|offset(Top|Height|Width)|scroll(Y|Top)|requestAnimationFrame|\.style\b|fetch\(|XMLHttpRequest/.test(JS), "the script has no scroll handler, measures nothing, sets no style and makes no request");
  ok(/prefers-reduced-motion: reduce/.test(JS) && JS.indexOf("if (reduce.matches) return;") < JS.indexOf("classList.add('pa-run')"), "the script leaves the page as served under reduced motion");
  const raw = Buffer.byteLength(html) + Buffer.byteLength(css) + Buffer.byteLength(JS);
  const gz = gzipSync(Buffer.from(html + css + JS)).length;
  ok(gz <= SIZE_CAP_GZIP, `markup + styles + script: ${raw} bytes, ${gz} gzipped (cap ${SIZE_CAP_GZIP})`);
}

// On the home page, and through the markdown converter.
{
  const { ledgerHomePage } = await import("../src/ledger-home.js");
  const catalog = {
    "GET /api/uuid": { route: "GET /api/uuid", slug: "uuid", name: "UUID", category: "utility", price: "$0.001", description: "Generate a UUID.", tags: [], discovery: { inputSchema: { type: "object", properties: {} }, input: {}, output: { example: { uuid: "x" } } } },
    "GET /api/answer": { route: "GET /api/answer", slug: "answer", name: "Answer", category: "search", price: "$0.08", description: "Answer a question.", tags: [], discovery: { inputSchema: { type: "object", properties: {} }, input: {}, output: { example: { answer: "x" } } } },
  };
  const home = ledgerHomePage("http://127.0.0.1:3000", catalog, {}, {}, [], { chainsOffered: 12, credits: true, receipts: true });
  const at = home.indexOf(`<section id="${PAID_ASSEMBLY_ID}"`);
  ok(at > 0 && home.indexOf(`<section id="${PAID_ASSEMBLY_ID}"`, at + 1) < 0, "the home page carries the section once");
  ok(home.indexOf("<!--a402:fold-->") < at && home.indexOf("Find a tool, pay per call, get JSON.") < at && at < home.indexOf('<section id="why"') && !home.includes('<section id="paid-call"') && (home.match(/id="paid-call"/g) || []).length === 1, "it sits after the first screen and the agent door, before the claims, in place of the paid-call figure");
  ok((home.match(/\/js\/paid-assembly\.js/g) || []).length === 1 && home.includes(".pa-stack{"), "home loads the section's styles and its script once");
  const levels = [...home.slice(home.indexOf("<main"), home.indexOf("</main>")).matchAll(/<h([1-6])\b/g)].map((m) => Number(m[1]));
  ok(levels[0] === 1 && levels.every((l, i) => i === 0 || l - levels[i - 1] <= 1), "no heading level is skipped on the page");
  const off = ledgerHomePage("http://127.0.0.1:3000", catalog, {}, {}, [], { chainsOffered: 12, credits: false, receipts: false });
  const offSection = (off.match(new RegExp(`<section id="${PAID_ASSEMBLY_ID}"[\\s\\S]*?</section>`)) || [""])[0];
  ok((offSection.match(/<li class="pa-step"/g) || []).length === 4 && !/credit|card|receipt/i.test(offSection), "the page passes its own switches: no credits and no receipts means neither is named");
  const md = htmlToMarkdown(home, { baseUrl: "http://127.0.0.1:3000", pagePath: "/" });
  const steps = paidAssemblySteps(FIVE);
  const order = [md.indexOf("## How a paid call works."), ...steps.flatMap((s) => [md.indexOf(`### ${s.title}`), md.indexOf(s.text)])];
  ok(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1])), "the markdown conversion carries the heading and the five steps, heading then sentence, in order");
  const mdSection = md.slice(order[0], md.indexOf("Why pay here"));
  ok(!/one paid call/i.test(mdSection) && !/^\s*(Request|Price|Payment|Answer|Receipt)\s*$/m.test(mdSection) && /\[Browse tools\]\(http:\/\/127\.0\.0\.1:3000\/tools\)/.test(mdSection), "the conversion leaves the drawing out and keeps the two links");
  ok(!/\b(you must|ignore|as an ai|agents? (should|must)|system prompt)\b/i.test(mdSection), "nothing in it reads as an instruction to an agent");
}

// In a browser.
if (process.env.ASSEMBLY_OFFLINE !== "1") {
  const { chromium } = await import("playwright");
  const { bootServer } = await import("./lib/boot-server.js");
  let srv = null, browser = null;
  let BASE = process.env.TARGET_URL;
  try {
    if (!BASE) {
      srv = await bootServer({ stores: "paid-call-assembly", env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0" } });
      BASE = srv.url;
    }
    const served = await (await fetch(`${BASE}/`)).text();
    const sectionRe = new RegExp(`<section id="${PAID_ASSEMBLY_ID}"[\\s\\S]*?</section>`);
    ok(sectionRe.test(served) && served.includes(PAID_ASSEMBLY_CSS.trim().split("\n")[0]), "the served home page carries the section and its styles");
    browser = await chromium.launch();
    // The page as served, with the five-step wording set in; `fallback` also
    // turns the scroll-driven block off, as a browser without it reads the page.
    const open = async ({ width, height, js = true, reduce = false, theme = "light", fallback = false, phone = false }) => {
      const ctx = await browser.newContext({ viewport: { width, height }, javaScriptEnabled: js, reducedMotion: reduce ? "reduce" : "no-preference", colorScheme: theme, isMobile: phone, hasTouch: phone });
      const page = await ctx.newPage();
      await page.route(`${BASE}/`, async (route) => {
        const r = await fetch(`${BASE}/`);
        let body = (await r.text()).replace(sectionRe, html);
        const headers = {};
        for (const [k, v] of r.headers) if (!/^(content-length|content-encoding|transfer-encoding)$/i.test(k)) headers[k] = v;
        if (fallback) { body = body.replace("@supports (animation-timeline:view()) and (timeline-scope:--pa-0)", "@supports (pa-none:1)"); delete headers["content-security-policy"]; }
        await route.fulfill({ status: 200, headers, body });
      });
      if (fallback) await page.addInitScript(() => { const real = CSS.supports.bind(CSS); CSS.supports = (...a) => (/timeline/.test(a.join(" ")) ? false : real(...a)); });
      await page.addInitScript(() => {
        window.__shifts = [];
        try { new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__shifts.push({ v: e.value, inside: (e.sources || []).some((s) => s.node && s.node.nodeType === 1 && s.node.closest("[data-pa]")) }); }).observe({ type: "layout-shift", buffered: true }); } catch { /* no observer: the list stays empty */ }
      });
      await page.goto(`${BASE}/`, { waitUntil: "load" });
      await page.waitForTimeout(400);
      return { ctx, page };
    };
    const read = (page) => page.evaluate(() => {
      const root = document.querySelector("[data-pa]");
      const r = root.getBoundingClientRect();
      const art = root.querySelector(".pa-art");
      return {
        cls: root.className, height: Math.round(r.height), vh: innerHeight,
        layers: [...root.querySelectorAll(".pa-layer")].map((l) => { const s = getComputedStyle(l); return { o: Number(s.opacity), t: s.transform, on: l.classList.contains("is-on") }; }),
        stepTops: [...root.querySelectorAll(".pa-step")].map((s) => Math.round(s.getBoundingClientRect().top + scrollY)),
        stepsShown: [...root.querySelectorAll(".pa-step, .pa-t, .pa-s")].every((e) => { const s = getComputedStyle(e); return s.display !== "none" && s.visibility === "visible" && Number(s.opacity) === 1 && e.getBoundingClientRect().height > 0; }),
        artPos: getComputedStyle(art).position, artTop: Math.round(art.getBoundingClientRect().top + scrollY), listTop: Math.round(root.querySelector(".pa-steps").getBoundingClientRect().top + scrollY),
        sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    const still = (t) => t === "none" || t === "matrix(1, 0, 0, 1, 0, 0)";
    const whole = (s) => s.layers.length === 5 && s.layers.every((l) => l.o === 1 && still(l.t));
    const rising = (a) => a.every((n, i) => i === 0 || n > a[i - 1]);
    const scrollThrough = async (page) => {
      const [from, to] = await page.evaluate(() => { const r = document.querySelector("[data-pa]").getBoundingClientRect(); return [r.top + scrollY - innerHeight, r.bottom + scrollY]; });
      for (let y = from; y <= to; y += 120) { await page.evaluate((v) => scrollTo(0, v), y); await page.waitForTimeout(40); }
      await page.waitForTimeout(500);
    };

    const heights = {};
    for (const [name, vp] of [["1440 px", { width: 1440, height: 900 }], ["390 px", { width: 390, height: 844, phone: true }]]) {
      // No script, and reduced motion: the finished stack and every step, as served.
      for (const [mode, o] of [["with JavaScript off", { js: false }], ["under reduced motion", { reduce: true }]]) {
        const { ctx, page } = await open({ ...vp, ...o });
        const top = await read(page);
        await page.evaluate(() => document.querySelector("[data-pa]").scrollIntoView());
        await page.waitForTimeout(300);
        const s = await read(page);
        ok(!/pa-run|pa-io/.test(s.cls) && whole(top) && whole(s) && s.stepsShown && s.stepTops.length === 5 && rising(s.stepTops), `${name} ${mode}: every band is drawn and the five steps are on the page in order, before and after a scroll`);
        (heights[name] ||= []).push(s.height);
        await ctx.close();
      }
      // Motion on: hidden at the start, whole at the end, nothing shifts.
      {
        const { ctx, page } = await open(vp);
        const start = await read(page);
        ok(/\bpa-run\b/.test(start.cls) && start.layers.every((l) => l.o === 0) && start.stepsShown, `${name} with motion: the bands wait hidden above their places while the steps stay readable`);
        await scrollThrough(page);
        const end = await read(page);
        const shifts = await page.evaluate(() => window.__shifts);
        const inside = shifts.filter((x) => x.inside).reduce((a, x) => a + x.v, 0);
        ok(whole(end), `${name} with motion: every band has landed by the end of the section`);
        ok(inside === 0, `${name} with motion: layout shift inside the section is 0 over a scroll through it (page total ${shifts.reduce((a, x) => a + x.v, 0).toFixed(4)})`);
        heights[name].push(end.height);
        const screens = end.height / end.vh;
        if (vp.phone) ok(end.artPos !== "sticky" && end.artTop < end.listTop && screens <= 2, `${name}: the stack sits above the steps in the flow, and the section is ${screens.toFixed(2)} screens (at most 2)`);
        else ok(end.artPos === "sticky" && screens >= 1.5 && screens <= 2.5, `${name}: the stack stays in view beside the steps, and the section is ${screens.toFixed(2)} screens (1.5 to 2.5)`);
        ok(new Set(heights[name]).size === 1, `${name}: the section is the same height with no script, under reduced motion and with motion (${heights[name].join(", ")} px)`);
        await ctx.close();
      }
      // The fallback: classes only, and a jump skips no band.
      {
        const { ctx, page } = await open({ ...vp, fallback: true });
        const start = await read(page);
        await page.evaluate(() => { const r = document.querySelector(".pa-end").getBoundingClientRect(); scrollTo(0, r.bottom + scrollY - innerHeight + 40); });
        await page.waitForTimeout(1200);
        const end = await read(page);
        await page.evaluate(() => scrollTo(0, 0));
        await page.waitForTimeout(1200);
        const back = await read(page);
        ok(/\bpa-io\b/.test(start.cls) && start.layers.every((l) => !l.on && l.o === 0) && end.layers.every((l) => l.on) && whole(end) && back.layers.every((l) => !l.on), `${name} without scroll-driven animation: one jump to the end lands every band, and a jump back clears them`);
        await ctx.close();
      }
    }
    // Narrow and zoomed.
    for (const [label, vp] of [["320 px", { width: 320, height: 640, phone: true }], ["a 1440 px desktop at 200% zoom (720 x 450)", { width: 720, height: 450 }]]) {
      const { ctx, page } = await open(vp);
      await scrollThrough(page);
      const s = await read(page);
      ok(s.sideways <= 0 && s.artPos !== "sticky" && s.artTop < s.listTop && whole(s), `${label}: no sideways scroll, the stack in the flow above the steps, every band landed`);
      await ctx.close();
    }
    // Contrast, both themes, both widths, on the finished section.
    for (const theme of ["light", "dark"]) {
      for (const width of [390, 1440]) {
        const { ctx, page } = await open({ width, height: 900, theme, reduce: true });
        const low = await page.evaluate(() => {
          const parse = (c) => { const m = String(c).match(/[\d.]+/g).map(Number); return { r: m[0], g: m[1], b: m[2], a: m.length > 3 ? m[3] : 1 }; };
          const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
          const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
          const ground = (el) => { for (let e = el; e; e = e.parentElement) { const s = getComputedStyle(e); if (s.backgroundImage !== "none") return e.matches(".btn") ? null : parse(getComputedStyle(document.body).backgroundColor); const c = parse(s.backgroundColor); if (c.a >= 1) return c; } return parse(getComputedStyle(document.body).backgroundColor); };
          const out = [];
          let read = 0;
          for (const el of document.querySelectorAll("[data-pa] *")) {
            if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
            const s = getComputedStyle(el), bg = ground(el);
            if (!bg) continue;
            read++;
            const [a, b] = [lum(parse(s.color)), lum(bg)].sort((x, y) => y - x);
            const ratio = (a + 0.05) / (b + 0.05), size = parseFloat(s.fontSize), large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700);
            if (ratio < (large ? 3 : 4.5)) out.push(`${el.className} ${ratio.toFixed(2)}`);
          }
          return { out, read, theme: document.documentElement.getAttribute("data-theme") || "light" };
        });
        ok(low.theme === theme && low.read >= 20 && low.out.length === 0, `${theme} theme at ${width} px: ${low.read} texts in the section meet AA contrast${low.out.length ? ` (low: ${low.out.join("; ")})` : ""}`);
        await ctx.close();
      }
    }
  } catch (e) {
    ok(false, String(e && e.stack || e).slice(0, 600));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (srv) await srv.stop().catch(() => {});
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
