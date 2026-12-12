#!/usr/bin/env node
// /weather (src/weather-page.js): every weather kit tool is on the page or named
// as not listed, each job's requests satisfy the tools' own input schemas, and
// prices, counts and the source credit are the catalog's. Offline.
//
//   node scripts/test-weather-page.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { pushAll } from "./lib/spread-safe.js";

const P = await import("../src/weather-page.js");
const { ledgerHomePage } = await import("../src/ledger-home.js");
const { ATTRIBUTIONS, COPERNICUS_DISCLAIMER } = await import("../src/data-attribution.js");
const { esc } = await import("../src/ledger-chrome.js");
const { readdirSync } = await import("node:fs");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.error(`FAIL - ${m}`); } };

const kitDir = new URL("../src/tools/", import.meta.url);
const kits = readdirSync(kitDir).filter((f) => /^weather-.*-kit\.js$|^weather-kit\.js$/.test(f));
const defs = [];
for (const f of kits) for (const v of Object.values(await import(new URL(f, kitDir).href))) if (Array.isArray(v)) pushAll(defs, v.filter((t) => t?.slug && t.route));
for (const f of ["data-kit.js", "gov-kit.js", "bundle-kit.js"]) for (const v of Object.values(await import(new URL(f, kitDir).href))) if (Array.isArray(v)) pushAll(defs, v.filter((t) => t?.slug && t.route && /^weather-/.test(t.slug)));
const catalog = Object.fromEntries(defs.map((d) => [d.route, d]));
ok(kits.length >= 7 && Object.keys(catalog).length >= 30, `the weather kits are read (${kits.length} kits, ${Object.keys(catalog).length} tools)`);

const listed = new Set(P.WEATHER_GROUPS.flatMap((g) => g.slugs));
const missing = Object.values(catalog).map((d) => d.slug).filter((s) => !listed.has(s) && !P.WEATHER_NOT_LISTED.includes(s));
ok(missing.length === 0, `every weather tool is in a group of WEATHER_GROUPS or in WEATHER_NOT_LISTED (missing: ${missing.join(", ")})`);
ok([...listed].every((s) => s.startsWith("skill-") || Object.values(catalog).some((d) => d.slug === s)), "every listed slug is a tool");

const jobs = P.weatherJobs(catalog);
ok(jobs.length === P.WEATHER_JOBS.length && jobs.length === 3, `the three jobs resolve (${jobs.length})`);
for (const j of jobs) {
  for (const c of j.calls) {
    const { properties, required = [] } = c.tool.discovery.inputSchema;
    ok(Object.keys(c.input).every((k) => Object.hasOwn(properties, k)) && required.every((k) => Object.hasOwn(c.input, k)), `${j.id}: the ${c.slug} request uses the tool's own fields`);
    ok(c.usd > 0, `${j.id}: ${c.slug} has a price`);
  }
  ok(Math.abs(Number(j.price.slice(1)) - j.calls.reduce((n, c) => n + c.usd, 0)) < 1e-9, `${j.id}: the price is the sum of its calls (${j.price})`);
}
const quoted = jobs[0].calls[0];
ok(quoted.slug === P.WEATHER_LEAD_SLUG, "the first job opens with the lead tool");
ok(quoted.usd > Number(quoted.tool.price.slice(1)), "a tool priced by input is priced for the sites the request names");

const html = P.weatherPage("https://agent402.tools", catalog, { mpp: true, connector: false });
{
  const credits = P.weatherPage("https://agent402.tools", catalog, { mpp: true, connector: true });
  const cmd = (h) => /claude mcp add[^<]*/.exec(h)?.[0] || "";
  ok(cmd(credits).trim().endsWith("https://agent402.tools/mcp/credits") && cmd(html).trim().endsWith("https://agent402.tools/mcp"), `the command that pays from credits names the credits address (${cmd(credits)})`);
}
for (const t of P.weatherTools(catalog)) {
  ok(html.includes(`href="/tools/${t.slug}"`), `${t.slug} is linked`);
  // The page prints the combined credit sentence by sentence; each must be there.
  for (const s of String(ATTRIBUTIONS[t.attribution] || "").split(/(?<=[^.]{2}\.) (?=[A-Z])/)) ok(html.includes(esc(s)), `${t.slug}: its credit is on the page (${s.slice(0, 50)})`);
}
ok(html.includes('href="https://open-meteo.com/"') && html.includes('href="https://creativecommons.org/licenses/by/4.0/"') && html.includes(esc(COPERNICUS_DISCLAIMER)), "the source and its license are linked, with the Copernicus disclaimer");
ok(!/weather-market|kalshi|\bbets?\b|betting|wager/i.test(html), "no market or betting tool is on the page");

ok(new RegExp(`<a class="btn btn-primary" href="/tools/${P.WEATHER_LEAD_SLUG}"`).test(html), "the page's primary action is the lead tool");

const home = ledgerHomePage("https://agent402.tools", catalog, {}, {}, []);
ok(jobs.every((j) => home.includes(`href="/weather#${j.id}"`) && html.includes(`id="${j.id}"`)), "the home card links each job on the page");
ok(home.includes(P.WEATHER_LEAD_HEADING) && home.includes(P.weatherLead(catalog).price), "the home card leads with the same use and its catalog price");
ok(!ledgerHomePage("https://agent402.tools", {}, {}, {}, []).includes('id="hm-weather"'), "a catalog without the tools shows no home card");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
