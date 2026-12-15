// An analytics library is loaded only by a consent-gated loader, on every
// surface we serve: the main site, the live page and any service or worker
// added later.
//
// Why: the consent rule (nothing requested from an analytics host before a
// European visitor chooses; Global Privacy Control loads nothing) was built
// and tested on the main site's loaders, and a sibling surface, the live
// page, shipped its own Google tag with no choice and no control. A control
// that exists on one path and not on its sibling is the class. This scan reads
// every tracked source file for code that loads an analytics library (a script
// src naming a tag host, the PostHog snippet) and requires that file to be one
// of the named loaders, each of which must gate on consent and on Global
// Privacy Control. A page that includes a main-site loader must also include
// the consent module, or the loader loads nothing and the page claims a choice
// it does not offer. Behavior of each loader is tested in
// scripts/test-analytics-privacy.js and services/live/test.js.
//
//   node scripts/test-analytics-loaders.js
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// The loaders that may request an analytics library, and the gate each one reads.
// main: window.a402Consent from assets/js/analytics-consent.js, which carries GPC.
// own: a loader that applies the same rule itself (another origin's, or one
// outside the consent strip).
export const LOADERS = {
  "assets/js/ga-loader.js": "main",
  "assets/js/posthog-loader.js": "main",
  "services/live/public/ga-loader.js": "own",
  // The CDN's page-speed beacon: not gated on a grant (it sets no cookie and
  // is never served in the asked-first region), so it applies the own rule
  // itself: Global Privacy Control, the stored "No thanks" and the region
  // answer (src/cdn-rum.js; behavior in scripts/test-cdn-rum.js). The consent
  // module renders beside it, so that "No thanks" is on its page.
  "assets/js/cdn-rum-loader.js": "own",
};

// Code that loads an analytics library: a script src naming a tag host, or the
// PostHog snippet (its __SV guard, or the array.js library path in a src).
const TAG_HOSTS = String.raw`googletagmanager\.com\/(?:gtag\/js|gtm\.js)|google-analytics\.com\/(?:analytics|ga)\.js|static\/array\.js|plausible\.io\/js|cloudflareinsights\.com\/beacon|clarity\.ms\/tag|cdn\.segment\.com|static\.hotjar\.com|cdn\.amplitude\.com|cdn\.mxpnl\.com`;
const LOADS = new RegExp(String.raw`(?:\.src\s*=|\bsrc\s*=\s*["'\x60]|setAttribute\(\s*["']src["'])[^\n;]{0,240}(?:${TAG_HOSTS})|\b\w\.__SV\s*\|\|`, "i");
export const loadsAnalytics = (text) => LOADS.test(text);

export function gateProblems(kind, text) {
  const out = [];
  if (kind === "main") {
    if (!/window\.a402Consent/.test(text)) out.push("does not read window.a402Consent");
    if (!/if\s*\(\s*!consent\s*\|\|\s*consent\.gpc\s*\)\s*return/.test(text)) out.push("does not stop when there is no consent module or Global Privacy Control is on");
  } else {
    if (!/navigator\.globalPrivacyControl/.test(text)) out.push("does not read Global Privacy Control");
    if (!/a402-analytics-consent/.test(text)) out.push("does not keep the main site's consent answer");
    if (!/consent-region/.test(text)) out.push("does not ask the consent region");
  }
  return out;
}

// ---- controls ------------------------------------------------------------------
{
  ok(loadsAnalytics('var s = document.createElement("script"); s.src = "https://www.googletagmanager.com/gtag/js?id=" + id;'), "control: a planted gtag script src is found");
  ok(loadsAnalytics('<script async src="https://www.googletagmanager.com/gtag/js?id=G-X"></script>'), "control: a planted gtag script tag in HTML is found");
  ok(loadsAnalytics("!function(t,e){var o;e.__SV||(window.posthog=e)}(document,window.posthog||[])"), "control: a planted PostHog snippet is found");
  ok(!loadsAnalytics('{ html: /googletagmanager\\.com\\/gtag|gtag\\(["\']config/i }'), "control: a detector's pattern that names the host is not a loader");
  ok(!loadsAnalytics('url: "https://agent402.tools/e/static/array.js",'), "control: a sample URL that is not a script src is not a loader");
  ok(!loadsAnalytics('const GA_SCRIPT_HOST = "https://www.googletagmanager.com";'), "control: a CSP host constant is not a loader");
  ok(gateProblems("main", "var consent = window.a402Consent;\n  if (!consent || consent.gpc) return;").length === 0, "control: the main-site gate passes");
  ok(gateProblems("main", "var consent = window.a402Consent;\n  if (!consent) return;").length === 1, "control: a main-site loader that ignores Global Privacy Control fails");
  ok(gateProblems("own", "gtag('js', new Date());").length === 3, "control: an own loader with no consent rule fails on all three reads");
}

// ---- every tracked source file ---------------------------------------------------
const SCAN = /^(?:src|assets|services|workers|public|tollbooth|client|mcp|adapters|openclaw|facilitator)\/.*\.(?:m?js|cjs|ts|html?)$/;
const SKIP = /(?:^|\/)(?:node_modules|dist|vendor)\/|(?:^|\/)test[^/]*\.m?js$|\.test\.m?js$/;
const files = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter((f) => SCAN.test(f) && !SKIP.test(f));
ok(files.length > 300, `scanned ${files.length} tracked source files`);
const loaders = [];
for (const f of files) {
  const text = readFileSync(join(ROOT, f), "utf8");
  if (loadsAnalytics(text)) loaders.push(f);
}
for (const f of loaders) ok(Object.hasOwn(LOADERS, f), `${f} loads an analytics library and is a named consent-gated loader${Object.hasOwn(LOADERS, f) ? "" : " (route it through assets/js/analytics-consent.js and add it to LOADERS, or apply the live loader's rule)"}`);
for (const [f, kind] of Object.entries(LOADERS)) {
  let text = "";
  try { text = readFileSync(join(ROOT, f), "utf8"); } catch { /* reported below */ }
  ok(loadsAnalytics(text), `${f} is still a loader (a renamed or removed loader leaves this list)`);
  const problems = gateProblems(kind, text);
  ok(problems.length === 0, `${f} gates on consent: ${problems.join("; ") || "consent and Global Privacy Control read"}`);
}

// ---- a page that includes a main-site loader includes the consent module ----------
// (the beacon's loader too: its "No thanks" lives in the module's strip)
for (const f of files.filter((x) => x.startsWith("src/"))) {
  const text = readFileSync(join(ROOT, f), "utf8");
  const includes = /<script[^\n>]*?(?:ga|posthog|cdn-rum)-loader\.js/.test(text);
  if (!includes) continue;
  ok(/analytics-consent\.js/.test(text), `${f} includes a main-site loader and the consent module beside it`);
}

console.log(`\n${fail ? "FAIL" : "PASS"} - ${pass} passed, ${fail} failed (analytics loaders)`);
process.exit(fail ? 1 : 0);
