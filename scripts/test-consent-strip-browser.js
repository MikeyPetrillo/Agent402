#!/usr/bin/env node
// The analytics consent strip in real Chromium against a boot of this tree
// (port 0, free mode, both counters configured, every outside host refused):
//   - a visitor whose browser keeps a New York time zone but whose request the
//     CDN places in Germany (cf-ipcountry: DE) is asked first: the page reads
//     /api/consent-region, the server answers asksFirst, the strip shows, and
//     neither counter's library is requested before a choice;
//   - controls: the same time zone placed in the US is not asked (granted, no
//     strip), and a Berlin time zone is asked without a region read.
// scripts/test-analytics-privacy.js covers the same module in jsdom with the
// region answer stubbed; this one runs the served page, the served route and
// the browser's own time zone end to end.
//
//   node scripts/test-consent-strip-browser.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { chromium } from "playwright";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

const srv = await bootServer({
  stores: "consent-strip-browser",
  env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", X402_PAYWALL_PROBES_PER_CYCLE: "0", GA_MEASUREMENT_ID: "G-TEST1234", POSTHOG_API_KEY: "phc_test" },
});
const browser = await chromium.launch();
const PAGE = "/monitors";

async function visit({ timezoneId, country }) {
  const ctx = await browser.newContext({ timezoneId, ...(country ? { extraHTTPHeaders: { "cf-ipcountry": country } } : {}) });
  const page = await ctx.newPage();
  const outside = [], regionReads = [];
  // Only this server is reached; a counter's library would be an outside host.
  await page.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== srv.url) { outside.push(u.host + u.pathname); return route.abort(); }
    if (u.pathname === "/api/consent-region") regionReads.push(route.request().headers()["cf-ipcountry"] || "");
    return route.continue();
  });
  const regionAnswer = page.waitForResponse((r) => r.url().endsWith("/api/consent-region"), { timeout: 15_000 }).then((r) => r.json()).catch(() => null);
  await page.goto(`${srv.url}${PAGE}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.a402Consent && (window.a402Consent.state() !== "pending" || document.querySelector('[aria-label="Analytics choice"]')), null, { timeout: 15_000 });
  const tz = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const strip = await page.locator('[aria-label="Analytics choice"]').isVisible().catch(() => false);
  const state = await page.evaluate(() => window.a402Consent.state());
  const answer = regionReads.length ? await regionAnswer : null;
  const counters = outside.filter((h) => /googletagmanager|google-analytics|posthog|\/static\/array\.js/.test(h));
  await ctx.close();
  return { tz, strip, state, regionReads, answer, counters };
}

try {
  const html = await (await fetch(`${srv.url}${PAGE}`)).text();
  ok(html.includes("analytics-consent.js") && html.includes('id="ga-config"') && html.includes('id="posthog-config"'), `${PAGE} renders the consent module and both counters' islands`);

  const de = await visit({ timezoneId: "America/New_York", country: "DE" });
  ok(de.tz === "America/New_York", `the browser keeps the New York time zone (${de.tz})`);
  ok(de.regionReads.length === 1 && de.regionReads[0] === "DE", `a non-European zone reads the region once, the request carrying cf-ipcountry DE (${JSON.stringify(de.regionReads)})`);
  ok(de.answer?.asksFirst === true && de.answer?.source === "country", `the server answers asksFirst from the country (${JSON.stringify(de.answer)})`);
  ok(de.strip && de.state === "pending", `DE with a New York time zone: the consent strip shows and nothing is granted (strip ${de.strip}, state ${de.state})`);
  ok(de.counters.length === 0, `DE with a New York time zone: neither counter's library is requested before a choice (${de.counters.join(", ") || "none"})`);

  const us = await visit({ timezoneId: "America/New_York", country: "US" });
  ok(us.regionReads.length === 1 && us.answer?.asksFirst === false, `control: the same zone placed in the US reads the region and is not asked first (${JSON.stringify(us.answer)})`);
  ok(!us.strip && us.state === "granted", `control: US with a New York time zone shows no strip and starts granted (strip ${us.strip}, state ${us.state})`);

  const berlin = await visit({ timezoneId: "Europe/Berlin" });
  ok(berlin.strip && berlin.state === "pending" && berlin.regionReads.length === 0, `control: a Berlin time zone is asked without a region read (strip ${berlin.strip}, reads ${berlin.regionReads.length})`);
} catch (e) {
  failed++;
  console.error(`FAIL - ${e.stack || e.message}`);
} finally {
  await browser.close();
  await srv.stop();
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
