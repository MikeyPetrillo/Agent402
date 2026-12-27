#!/usr/bin/env node
// The journeys that matter, in the engines Chromium is not: WebKit (the engine
// of every iPhone browser) at a phone's width with touch, and Firefox at a
// desktop's. Every other browser check in this repository runs in Chromium
// only; this one keeps to a handful of pages so two more engines cost seconds.
//
// Its own paid-mode boot on port 0 with credits on sale (stub keys, every
// socket on loopback), then per engine:
//   1. the home page: its heading, and the way to buy credits leads to /credits;
//   2. /tools: a search narrows the list, a search with no match says so, and
//      the Free filter narrows it in place;
//   3. a tool page (hash): Run the example shows a busy state while the call is
//      in flight (the slow-load state: the call is held for a moment), then the
//      tool's answer;
//   4. /credits: every pack's buy button is shown and enabled (the buy itself
//      is not pressed: the next step is the card processor's page);
//   5. /credits/account: the sign-in form takes an address, says so when it is
//      empty, and sends a valid one to the account API (the request is read
//      and stopped at the browser, so no mail is sent);
//   6. /sell: the listing and status fields are there and the status lookup
//      leads to the seller's page;
//   7. /status: the page and its components.
// On every page: a 200, no uncaught script error, no request of our own that
// fails, nothing wider than the screen, and the stylesheet's tokens applied
// (the page is not unstyled).
//
//   node scripts/test-cross-browser.js                # webkit and firefox
//   CROSS_BROWSER_ENGINES=webkit node scripts/test-cross-browser.js
//   node scripts/test-cross-browser.js --self-test     # the oracle's own controls, no browser
// An engine that is not installed fails the run (npx playwright install webkit firefox).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/credits-guards-table.js"; // the purchase-check table credits sales need (test values)
import { webkit, firefox, chromium } from "playwright";
import { bootPaidServer } from "./lib/paid-boot.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const ENGINES = { webkit, firefox, chromium };
// WebKit as a phone (touch, a phone's width); Firefox as a desktop (it has no mobile mode).
const PROFILES = {
  webkit: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  firefox: { viewport: { width: 1280, height: 800 } },
  chromium: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
};
export const DEFAULT_ENGINES = ["webkit", "firefox"];
/** The engines a run drives: CROSS_BROWSER_ENGINES (comma-separated), or both. An unknown name is an error. */
export function enginesFrom(raw) {
  const names = String(raw || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!names.length) return DEFAULT_ENGINES;
  const bad = names.filter((n) => !(n in ENGINES));
  if (bad.length) throw new Error(`unknown engine: ${bad.join(", ")} (webkit, firefox, chromium)`);
  return [...new Set(names)];
}
/** Whether a failed request counts: one of ours (same origin), not one the test stopped itself. */
export function ownFailure(url, origin, stopped = []) {
  let u;
  try { u = new URL(url); } catch { return false; }
  return u.origin === origin && !stopped.some((p) => u.pathname.startsWith(p));
}

if (process.argv.includes("--self-test")) {
  ok(enginesFrom("").join() === "webkit,firefox" && enginesFrom(undefined).join() === "webkit,firefox", "no setting: WebKit and Firefox");
  ok(enginesFrom(" WebKit , webkit ").join() === "webkit" && enginesFrom("firefox,chromium").join() === "firefox,chromium", "a setting picks engines, once each");
  let threw = false; try { enginesFrom("safari"); } catch { threw = true; }
  ok(threw, "an unknown engine name stops the run");
  ok(ownFailure("http://127.0.0.1:5/js/x.js", "http://127.0.0.1:5") && !ownFailure("https://www.googletagmanager.com/gtag/js", "http://127.0.0.1:5") && !ownFailure("http://127.0.0.1:5/credits/account/code", "http://127.0.0.1:5", ["/credits/account/"]) && !ownFailure("not a url", "http://127.0.0.1:5"), "a failed request counts when it is ours and the test did not stop it");
  ok(PROFILES.webkit.hasTouch === true && PROFILES.webkit.viewport.width <= 430 && PROFILES.firefox.viewport.width >= 1024 && !("isMobile" in PROFILES.firefox), "WebKit runs as a phone with touch, Firefox as a desktop");
  console.log(`\ntest-cross-browser --self-test: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

const engines = enginesFrom(process.env.CROSS_BROWSER_ENGINES);
const srv = await bootPaidServer({ label: "cross-browser", env: {
  POW_DIFFICULTY: "8", CREDITS_SALES: "on", STRIPE_SECRET_KEY: "sk_test_stub", MCP_OAUTH: "on",
  EMAIL_FROM: "credits@agent402.tools", ZEPTOMAIL_TOKEN: "t", RESEND_API_KEY: "", COMPANY_POSTAL_ADDRESS: "PO Box 1, Test Town, NC 00000",
  X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", STATS_ALLOW_EPHEMERAL: "true",
} });
const ORIGIN = new URL(srv.url).origin;
const HASH_OF_HELLO_WORLD = "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9";

/** How far the page runs past the screen (the shell clips sideways, so the widest visible element counts; a box that scrolls on its own does not). */
function overflowInPage(width) {
  const scrolls = (el) => { for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) if (/^(auto|scroll)$/.test(getComputedStyle(p).overflowX)) return true; return false; };
  let worst = 0, who = "";
  for (const el of document.body.querySelectorAll("main *, nav *, footer *")) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || r.left >= width || r.right <= width + 0.5) continue;
    const st = getComputedStyle(el);
    if (st.visibility === "hidden" || st.display === "none" || st.position === "fixed" || scrolls(el)) continue;
    if (r.right - width > worst) { worst = r.right - width; who = `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}.${String(el.className).split(" ")[0]}`; }
  }
  return { worst: Math.ceil(worst), who, doc: document.documentElement.scrollWidth };
}

try {
  for (const name of engines) {
    const T = (m) => `${name}: ${m}`;
    let browser;
    try { browser = await ENGINES[name].launch(); }
    catch (e) { ok(false, T(`the engine could not start (${String(e?.message || e).split("\n")[0].slice(0, 140)}); install it with: npx playwright install ${name}`)); continue; }
    const profile = PROFILES[name];
    const width = profile.viewport.width;
    const context = await browser.newContext(profile);
    const page = await context.newPage();
    const errors = [], failed = [];
    const stopped = [];
    page.on("pageerror", (e) => errors.push(String(e?.message || e).slice(0, 160)));
    page.on("response", (r) => { if (r.status() >= 400 && ownFailure(r.url(), ORIGIN, stopped)) failed.push(`${r.status()} ${new URL(r.url()).pathname}`); });
    page.on("requestfailed", (r) => { if (ownFailure(r.url(), ORIGIN, stopped) && !/abort|cancel/i.test(r.failure()?.errorText || "")) failed.push(`failed ${new URL(r.url()).pathname}`); });
    const tap = (loc) => (profile.hasTouch ? loc.tap() : loc.click());
    /** Open a page and hold it to the checks every page gets. */
    const open = async (path) => {
      errors.length = 0; failed.length = 0;
      const r = await page.goto(`${srv.url}${path}`, { waitUntil: "load" });
      ok(r?.status() === 200, T(`${path} opens (${r?.status()})`));
      const styled = await page.evaluate(() => ({ ink: getComputedStyle(document.documentElement).getPropertyValue("--ink").trim(), h1: !!document.querySelector("main h1") && document.querySelector("main h1").getBoundingClientRect().height > 0, font: getComputedStyle(document.body).fontFamily }));
      ok(styled.ink !== "" && styled.h1 && styled.font !== "", T(`${path} is styled and shows its heading`));
      const o = await page.evaluate(overflowInPage, width);
      ok(o.worst <= 0, T(`${path} fits ${width} px${o.worst > 0 ? ` (${o.worst} px past the edge: ${o.who})` : ""}`));
    };
    const settle = async (path) => {
      await page.waitForTimeout(150);
      ok(errors.length === 0, T(`${path}: no script error${errors.length ? ` (${errors.slice(0, 2).join(" | ")})` : ""}`));
      ok(failed.length === 0, T(`${path}: no request of ours failed${failed.length ? ` (${failed.slice(0, 3).join(", ")})` : ""}`));
    };

    try {
      // 1. Home, and the way to credits.
      await open("/");
      const buy = page.locator('main a[href^="/credits"]').first();
      ok(await buy.isVisible(), T("/: the way to buy credits is shown"));
      await settle("/");
      await Promise.all([page.waitForURL(/\/credits(\?|#|$)/, { timeout: 15_000 }), tap(buy)]);
      ok(new URL(page.url()).pathname === "/credits", T(`/: it leads to /credits (${new URL(page.url()).pathname})`));

      // 2. /tools: search, no match, filter.
      await open("/tools");
      const shown = () => page.evaluate(() => [...document.querySelectorAll(".tl-row")].filter((x) => !x.hidden).length);
      // The flat list is the filters' (with All chosen the page shows its categories), so the total is every row.
      const all = await page.evaluate(() => document.querySelectorAll(".tl-row").length);
      await page.fill("#cat-search", "hash text sha256");
      await page.waitForTimeout(500);
      const afterSearch = await page.evaluate(() => ({ status: document.getElementById("cat-find-status")?.textContent || "", statusShown: !!document.getElementById("cat-find-status") && getComputedStyle(document.getElementById("cat-find-status")).display !== "none" && document.getElementById("cat-find-status").getBoundingClientRect().height > 0, hash: !!document.querySelector('main a[href="/tools/hash"]') }));
      ok(all > 100 && afterSearch.hash && !afterSearch.statusShown, T(`/tools: a search finds the tool and shows no no-match line (${all} tools)`));
      await page.fill("#cat-search", "zzqxv wqpzk vvxq");
      await page.waitForFunction(() => { const s = document.getElementById("cat-find-status"); return s && s.getBoundingClientRect().height > 0 && s.textContent.trim().length > 0; }, null, { timeout: 5000 }).catch(() => {});
      const none = await page.evaluate(() => { const s = document.getElementById("cat-find-status"); return { shown: !!s && s.getBoundingClientRect().height > 0, text: (s?.textContent || "").trim(), live: s?.getAttribute("aria-live") }; });
      ok(none.shown && none.text.length > 0 && none.live === "polite", T(`/tools: a search with no match says so in a polite live region (${none.text.slice(0, 60)})`));
      await page.fill("#cat-search", "");
      const before = page.url();
      await tap(page.locator('.tl-filter input[value="free"]'));
      await page.waitForFunction(() => [...document.querySelectorAll(".tl-row")].some((x) => !x.hidden), null, { timeout: 5000 }).catch(() => {});
      const free = await shown();
      const freeOnly = await page.evaluate(() => [...document.querySelectorAll(".tl-row")].filter((x) => !x.hidden).every((x) => x.dataset.pay === "free"));
      ok(free > 0 && free < all && freeOnly && await page.locator('.tl-filter input[value="free"]').isChecked(), T(`/tools: the Free filter lists the free tools only, in place (${free} of ${all})`));
      ok(new URL(page.url()).pathname === "/tools" && before.split("#")[0].split("?")[0] === page.url().split("#")[0].split("?")[0], T("/tools: the filter did not leave the page"));
      await settle("/tools");

      // 3. A tool page, its run control and the busy state while the call is in flight.
      await open("/tools/hash");
      const run = page.locator("[data-tool-run] button[data-run-url]");
      ok(await run.isVisible(), T("/tools/hash: the run button is shown"));
      let release;
      const held = new Promise((r) => { release = r; });
      await page.route("**/api/hash", async (route) => { await held; await route.continue(); });
      await tap(run);
      await page.waitForFunction(() => document.querySelector("[data-tool-run] button[data-run-url]")?.getAttribute("aria-busy") === "true", null, { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(700); // the call is held: the state a slow answer shows
      const busy = await page.evaluate(() => { const b = document.querySelector("[data-tool-run] button[data-run-url]"); const s = document.querySelector(".tp-run-status"); return { busy: b.getAttribute("aria-busy"), disabled: b.disabled, status: (s?.textContent || "").trim(), outHidden: document.querySelector("[data-run-out]").hidden }; });
      ok(busy.busy === "true" && busy.disabled === true && busy.outHidden === true && busy.status.length > 0 && !/HTTP \d+/.test(busy.status), T(`/tools/hash: while the call is in flight the button is busy and off, and the status line says what is happening (${busy.status.slice(0, 60)})`));
      release();
      await page.locator(".tp-run-status", { hasText: /HTTP \d+/ }).waitFor({ timeout: 30_000 }).catch(() => {});
      const ran = await page.evaluate(() => ({ status: (document.querySelector(".tp-run-status")?.textContent || "").trim(), out: document.querySelector("[data-run-out] pre")?.textContent || "", busy: document.querySelector("[data-tool-run] button[data-run-url]").getAttribute("aria-busy"), disabled: document.querySelector("[data-tool-run] button[data-run-url]").disabled }));
      ok(/^HTTP 200 in \d+ ms$/.test(ran.status) && ran.out.includes(HASH_OF_HELLO_WORLD), T(`/tools/hash: the answer is the tool's own (${ran.status})`));
      ok(ran.busy === null && ran.disabled === false, T("/tools/hash: the button is ready again"));
      await page.unroute("**/api/hash");
      await settle("/tools/hash");

      // 4. /credits, up to the pay button.
      await open("/credits");
      const packs = await page.evaluate(() => [...document.querySelectorAll("main button")].filter((b) => /^Buy \$\d+/.test(b.textContent.trim()) && b.getBoundingClientRect().height > 0).map((b) => { const r = b.getBoundingClientRect(); return { text: b.textContent.trim(), disabled: b.disabled, w: Math.round(r.width), h: Math.round(r.height) }; }));
      ok(packs.length >= 3 && packs.every((p) => !p.disabled), T(`/credits: every pack's buy button is shown and enabled (${packs.map((p) => p.text).join(", ")})`));
      ok(packs.every((p) => p.h >= 24 && p.w >= 24), T(`/credits: each is a target of 24 px or more (${packs.map((p) => `${p.w}x${p.h}`).join(" ")})`));
      await settle("/credits");

      // 5. /credits/account: the sign-in form.
      await open("/credits/account");
      const email = page.locator("#in-email");
      await page.waitForFunction(() => { const e = document.getElementById("in-email"); return !!e && e.getBoundingClientRect().height > 0; }, null, { timeout: 10_000 }).catch(() => {});
      ok(await email.isVisible() && await page.evaluate(() => document.querySelector('label[for="in-email"]')?.textContent.trim() === "Email"), T("/credits/account: the sign-in form shows its labelled address field"));
      const submit = page.locator("#acct-signin-form button").first();
      await tap(submit);
      await page.waitForFunction(() => (document.getElementById("err-email")?.textContent || "").trim().length > 0, null, { timeout: 5000 }).catch(() => {});
      const err = (await page.locator("#err-email").textContent() || "").trim();
      ok(err.length > 0, T(`/credits/account: an empty address is refused in words (${err.slice(0, 60)})`));
      stopped.push("/credits/account/");
      let sent = null;
      await page.route((u) => u.pathname.startsWith("/credits/account/"), async (route) => { const rq = route.request(); if (rq.method() === "POST" && !sent) sent = { path: new URL(rq.url()).pathname, body: rq.postData() || "" }; await route.abort(); });
      await email.fill("buyer@example.com");
      ok(await email.inputValue() === "buyer@example.com", T("/credits/account: the field takes an address"));
      await tap(submit);
      for (let i = 0; i < 50 && !sent; i++) await page.waitForTimeout(100);
      ok(!!sent && sent.body.includes("buyer@example.com"), T(`/credits/account: a valid address is sent to the account API (${sent ? sent.path : "nothing sent"})`));
      await page.unroute((u) => u.pathname.startsWith("/credits/account/")).catch(() => {});
      ok(errors.length === 0, T(`/credits/account: no script error${errors.length ? ` (${errors.slice(0, 2).join(" | ")})` : ""}`));
      // The stopped request's failure can be reported after the next page opens: it stays excused.

      // 6. /sell.
      await open("/sell");
      ok(await page.locator("#reg-origin").isVisible() && await page.locator("#reg-go").isVisible() && await page.locator("#sell-status-host").isVisible(), T("/sell: the listing field, its button and the status lookup are shown"));
      await page.locator("#sell-status-host").fill("example.com");
      await settle("/sell");
      await Promise.all([page.waitForURL(/\/marketplace\/seller/, { timeout: 15_000 }).catch(() => {}), page.locator("#sell-status-host").press("Enter")]);
      ok(/\/marketplace\/seller/.test(page.url()) && /example\.com/.test(decodeURIComponent(page.url())), T(`/sell: the status lookup leads to the seller's page (${new URL(page.url()).pathname})`));

      // 7. /status.
      await open("/status");
      const comps = await page.evaluate(() => document.querySelectorAll("main .bars, main [data-component], main .st-comp, main li, main tr").length);
      ok(comps > 0, T(`/status: its components are listed (${comps} rows)`));
      await settle("/status");
    } catch (e) {
      ok(false, T(`unexpected: ${String(e?.stack || e).slice(0, 400)}`));
    } finally {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
    }
  }
  // The icon a browser asks for on a first visit, on a boot that has a browser
  // to draw it with (this lane's): a real .ico, small, never the 512 px PNG.
  {
    const r = await fetch(`${srv.url}/favicon.ico`, { redirect: "manual" });
    const bytes = Buffer.from(await r.arrayBuffer());
    ok(r.status === 200 && r.headers.get("content-type") === "image/x-icon" && bytes.readUInt16LE(2) === 1 && bytes.length < 10_000, `/favicon.ico is a real icon file under 10 KB (${r.status} ${r.headers.get("content-type")}, ${bytes.length} bytes)`);
  }
} finally {
  if (fail) console.error(`--- server output (tail) ---\n${srv.log().slice(-1500)}`);
  await srv.stop().catch(() => {});
}
console.log(`\ntest-cross-browser: ${pass} passed, ${fail} failed (${engines.join(", ")})`);
process.exit(fail ? 1 : 0);
