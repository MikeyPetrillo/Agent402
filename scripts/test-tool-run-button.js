#!/usr/bin/env node
// The tool page's run control (src/pages.js toolRunHtml, assets/js/tool-run.js),
// in real Chromium against a paid-mode boot of this tree (port 0, a stub
// facilitator, every outbound host refused):
//   - a proof-of-work tool's page solves the challenge in the browser, sends
//     the published example and shows the tool's 200 answer;
//   - a paid tool's page sends the published example with no payment and
//     shows the route's 402 quote (its accepts), with no wallet and no charge;
//   - the button is reached and pressed from the keyboard, fits a 375 px
//     screen without sideways scroll, and fires no CSP violation;
//   - with script off the control stays hidden (no dead button).
// TOOL_RUN_SHOTS=<dir> also writes screenshots at 375 and 1440 px.
//
//   node scripts/test-tool-run-button.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { bootPaidServer } from "./lib/paid-boot.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

const FREE = "hash"; // on the proof-of-work allowlist (src/free-tier.js)
const PAID = "weather-current"; // wallet-only (src/pow.js)
const SHOTS = String(process.env.TOOL_RUN_SHOTS || "").trim();
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const srv = await bootPaidServer({ label: "tool-run-button", env: { POW_DIFFICULTY: "8" } });
const browser = await chromium.launch();
try {
  // The served page carries the control hidden, with the published example.
  for (const [slug, label] of [[FREE, "Run the example"], [PAID, "Request the 402 quote"]]) {
    const html = await (await fetch(`${srv.url}/tools/${slug}`)).text();
    ok(/<div class="tp-run" data-tool-run hidden>/.test(html), `${slug}: the page renders the run control hidden until script shows it`);
    ok(html.includes(`>${label}</button>`), `${slug}: the button reads "${label}"`);
    ok(html.includes("/js/tool-run.js?v="), `${slug}: the page loads the run script from /js (script-src 'self')`);
    ok(slug === FREE ? html.includes(`data-run-pow="${FREE}"`) : !html.includes("data-run-pow"), `${slug}: only the proof-of-work tool solves a challenge`);
  }
  const js = await fetch(`${srv.url}/js/tool-run.js`);
  ok(js.status === 200 && /javascript/.test(js.headers.get("content-type") || ""), "the run script is served");

  for (const width of [375, 1440]) {
    const ctx = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await ctx.newPage();
    const csp = [];
    page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) csp.push(m.text()); });
    await page.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => console.log(`Content Security Policy violation: ${e.violatedDirective}`)));

    // Free tool: keyboard focus and Enter run it; the answer is the tool's own.
    await page.goto(`${srv.url}/tools/${FREE}`, { waitUntil: "load" });
    const btn = page.locator("[data-tool-run] button[data-run-url]");
    ok(await btn.isVisible(), `${width}px ${FREE}: the run button is shown with script on`);
    await btn.focus();
    await page.keyboard.press("Enter");
    await page.locator(".tp-run-status", { hasText: /HTTP \d+/ }).waitFor({ timeout: 20_000 });
    const freeStatus = await page.locator(".tp-run-status").textContent();
    const freeOut = await page.locator("[data-run-out] pre").textContent();
    ok(/^HTTP 200 in \d+ ms$/.test(freeStatus.trim()), `${width}px ${FREE}: the status line reads the 200 (${freeStatus.trim()})`);
    let freeJson = null;
    try { freeJson = JSON.parse(freeOut.split("\n").slice(1).join("\n")); } catch {}
    ok(freeOut.startsWith("HTTP 200\n") && freeJson && freeJson.hex === "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9", `${width}px ${FREE}: the answer is the tool's JSON for the published example (a sha256 hash)`);
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    ok(!sideways, `${width}px ${FREE}: the page does not scroll sideways after the answer renders`);
    if (SHOTS) await page.locator(".tp-run").screenshot({ path: join(SHOTS, `run-free-${width}.png`) });

    // Paid tool: a click shows the 402 quote; no payment header is sent.
    const sent = [];
    page.on("request", (r) => { if (r.url().includes("/api/weather-current")) sent.push(r.headers()); });
    await page.goto(`${srv.url}/tools/${PAID}`, { waitUntil: "load" });
    await page.locator("[data-tool-run] button[data-run-url]").click();
    await page.locator(".tp-run-status", { hasText: /HTTP \d+/ }).waitFor({ timeout: 20_000 });
    const paidStatus = (await page.locator(".tp-run-status").textContent()).trim();
    const paidOut = await page.locator("[data-run-out] pre").textContent();
    ok(/^HTTP 402 in \d+ ms, nothing charged$/.test(paidStatus), `${width}px ${PAID}: the status line reads the 402 (${paidStatus})`);
    ok(paidOut.startsWith("HTTP 402\n") && /"accepts"/.test(paidOut) && /eip155:8453/.test(paidOut), `${width}px ${PAID}: the quote shows the route's accepts`);
    ok(sent.length === 1 && !Object.keys(sent[0]).some((h) => /^(payment-signature|x-payment|authorization|x-pow-solution)$/i.test(h)), `${width}px ${PAID}: one request, carrying no payment or proof header`);
    ok(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), `${width}px ${PAID}: no sideways scroll`);
    if (SHOTS) await page.locator(".tp-run").screenshot({ path: join(SHOTS, `run-paid-${width}.png`) });
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `page-paid-${width}.png`), fullPage: false });
    ok(csp.length === 0, `${width}px: no CSP violation (${csp.join("; ")})`);
    await ctx.close();
  }

  // Script off: nothing to press.
  const noJs = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 375, height: 900 } });
  const p2 = await noJs.newPage();
  await p2.goto(`${srv.url}/tools/${FREE}`, { waitUntil: "load" });
  ok(!(await p2.locator("[data-tool-run] button[data-run-url]").isVisible()), "script off: the run button is not shown");
  await noJs.close();
} catch (e) {
  ok(false, `unexpected: ${e?.stack || e}`);
} finally {
  await browser.close();
  await srv.stop();
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
