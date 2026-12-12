#!/usr/bin/env node
// Google Analytics never loads on a private-link page, read in a real browser.
//
// scripts/test-ga-snippet.js pins the two rules as strings (the server leaves
// the GA island off a bearer path; the loader refuses the same paths). This
// drives Chromium against a port-0 boot with a GA id set and watches the
// network: on /r/<session>, /m/<report> and /reports/public/<id> no request
// reaches a Google host, and the loader's own rule holds when a page that
// does carry the island is served at a bearer address. The controls prove
// the watch can see a load: a public page loads Google's tag where consent
// starts granted, and in Europe only after the visitor presses Allow.
// Google's hosts are answered locally (an empty script); nothing leaves. A
// placeholder card key mounts the delivery routes, so /r/ and /m/ answer their
// real page (200), not the catch-all.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { chromium } from "playwright";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const GOOGLE = /^https:\/\/([a-z0-9-]+\.)*(googletagmanager\.com|google-analytics\.com|analytics\.google\.com)\//i;
const BEARER_PAGES = ["/r/cs_test_gabearer01", "/m/mr_test_gabearer01", "/reports/public/rp_gabearer01"];

const srv = await bootServer({ env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", GA_MEASUREMENT_ID: "G-TEST1234", POSTHOG_API_KEY: "", STRIPE_SECRET_KEY: "sk_test_ga_bearer_offline" }, stores: "ga-bearer-browser" });
const browser = await chromium.launch();
try {
  // One context per time zone; every Google request is recorded and answered here.
  const contextFor = async (timezoneId) => {
    const ctx = await browser.newContext({ timezoneId });
    const seen = [];
    await ctx.route(GOOGLE, (route) => { seen.push(route.request().url()); return route.fulfill({ status: 200, contentType: "application/javascript", body: "" }); });
    return { ctx, seen };
  };
  const settle = (page) => page.waitForLoadState("networkidle").catch(() => {});

  // Control first: the watch sees Google's tag load on a public page where
  // consent starts granted, so a silent bearer page below is a real result.
  {
    const { ctx, seen } = await contextFor("America/New_York");
    const page = await ctx.newPage();
    await page.goto(`${srv.url}/reports`, { waitUntil: "load" });
    ok(await waitUntil(() => seen.some((u) => /googletagmanager\.com\/gtag\/js\?id=G-TEST1234/.test(u)), { deadlineMs: 15_000 }), "control: /reports loads Google's tag where consent starts granted");
    await ctx.close();
  }
  // Control: in Europe the tag waits for Allow, then loads.
  {
    const { ctx, seen } = await contextFor("Europe/Berlin");
    const page = await ctx.newPage();
    await page.goto(`${srv.url}/reports`, { waitUntil: "load" });
    await settle(page);
    ok(seen.length === 0, `control: in Europe nothing reaches Google before a choice (${seen.length} requests)`);
    const allow = page.getByRole("button", { name: "Allow", exact: true });
    ok(await allow.count() > 0, "control: the consent strip offers Allow");
    if (await allow.count()) await allow.first().click();
    ok(await waitUntil(() => seen.some((u) => /googletagmanager\.com\/gtag\/js/.test(u)), { deadlineMs: 15_000 }), "control: pressing Allow loads Google's tag");
    await ctx.close();
  }

  // The bearer pages: no island in the page, no request to Google, no tag.
  {
    const { ctx, seen } = await contextFor("America/New_York");
    const page = await ctx.newPage();
    for (const path of BEARER_PAGES) {
      const before = seen.length;
      const res = await page.goto(`${srv.url}${path}`, { waitUntil: "load" });
      await settle(page);
      const html = await page.content();
      const state = await page.evaluate(() => ({ dataLayer: Array.isArray(window.dataLayer), tag: !!document.querySelector('script[src*="googletagmanager"]') }));
      ok(res && (path.startsWith("/reports/public/") ? res.status() < 500 : res.status() === 200), `${path}: the page answers (${res?.status()})`);
      ok(!html.includes('id="ga-config"'), `${path}: no GA config island in the page`);
      ok(seen.length === before && !state.dataLayer && !state.tag, `${path}: Google Analytics never loads (${seen.length - before} requests)`);
    }
    // The loader's own rule: the public page's markup, island and consent
    // module included, served at a bearer address still loads nothing.
    const publicHtml = await (await fetch(`${srv.url}/reports`)).text();
    ok(publicHtml.includes('id="ga-config"'), "belt setup: the public page carries the GA island");
    for (const path of ["/r/cs_test_gabelt01", "/m/mr_test_gabelt01"]) {
      await page.route(`${srv.url}${path}`, (route) => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: publicHtml }));
      const before = seen.length;
      await page.goto(`${srv.url}${path}`, { waitUntil: "load" });
      await settle(page);
      const consent = await page.evaluate(() => typeof window.a402Consent === "object");
      ok(consent, `${path} (belt): the consent module ran, so only the loader's path rule can stop the tag`);
      ok(seen.length === before, `${path} (belt): the loader refuses a bearer address even with the island on the page (${seen.length - before} requests)`);
    }
    await ctx.close();
  }
} finally {
  await browser.close();
  await srv.stop();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
