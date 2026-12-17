// Google Analytics wiring (2026-10-01): env-gated, kept off bearer-link pages,
// consent-defaulted in Europe, ads features off, CSP opened to one host only.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync } from "node:fs";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const { gaSnippet } = await import("../src/ledger-chrome.js");
const B = "https://agent402.tools";

delete process.env.GA_MEASUREMENT_ID;
ok(gaSnippet(`${B}/`) === "", "no GA_MEASUREMENT_ID: nothing rendered");
process.env.GA_MEASUREMENT_ID = "not-an-id";
ok(gaSnippet(`${B}/`) === "", "a malformed id renders nothing");
process.env.GA_MEASUREMENT_ID = "G-TEST1234";
const home = gaSnippet(`${B}/`);
ok(home.includes('"id":"G-TEST1234"') && /<script src="\/js\/ga-loader\.js\?v=[a-z0-9]+" defer><\/script>/.test(home), "a valid id renders the JSON island and the first-party loader");
ok(!/<script src="https?:/.test(home), "the page itself carries no third-party script tag");
for (const p of ["/r/cs_abc", "/m/xyz", "/reports/public/rp_1", "/alerts/confirm", "/followups/stop", "/credits/thanks", "/monitors/manage", "/monitors/thanks", "/digest/confirm"]) {
  ok(gaSnippet(`${B}${p}`) === "", `no GA on the bearer-link page ${p}`);
}
for (const p of ["/reports", "/marketplace", "/tools/hash", "/revenue", "/privacy", "/alerts", "/alerts?kind=price"]) ok(gaSnippet(`${B}${p}`) !== "", `GA on the public page ${p}`);
{
  // /alerts is a public page; only the signed links under it are bearer pages.
  const { BEARER_PAGE_PATH } = await import("../src/bearer-paths.js");
  ok(!BEARER_PAGE_PATH.test("/alerts") && !BEARER_PAGE_PATH.test("/alertsfoo") && BEARER_PAGE_PATH.test("/alerts/confirm") && BEARER_PAGE_PATH.test("/ALERTS/unsubscribe") && BEARER_PAGE_PATH.test("/alerts/"), "the bearer pattern takes the links under /alerts, never the /alerts page");
}
delete process.env.GA_MEASUREMENT_ID;

{
  // A bearer page's canonical is its section (/reports for /r/<id>); the request
  // path decides. Rendered inside the store the server runs every request in.
  const { renderPathStore } = await import("../src/ledger-chrome.js");
  process.env.GA_MEASUREMENT_ID = "G-TEST1234";
  for (const [path, canon] of [["/r/abc123", "/reports"], ["/m/xyz", "/monitors"], ["/credits/thanks", "/credits"], ["/alerts/confirm", "/alerts"]]) {
    ok(renderPathStore.run(path, () => gaSnippet(`${B}${canon}`)) === "", `no GA on ${path} even though its canonical is ${canon}`);
  }
  ok(renderPathStore.run("/reports", () => gaSnippet(`${B}/reports`)) !== "", "GA still on the section page itself");
  delete process.env.GA_MEASUREMENT_ID;
}
const loader = readFileSync(new URL("../assets/js/ga-loader.js", import.meta.url), "utf8");
ok(/ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied"/.test(loader), "loader: every ads consent signal is denied by default");
ok(/allow_google_signals: false/.test(loader) && /allow_ad_personalization_signals: false/.test(loader), "loader: Google signals and ad personalization off");
const consentJs = readFileSync(new URL("../assets/js/analytics-consent.js", import.meta.url), "utf8");
ok(/consent\.whenGranted\(load\)/.test(loader) && /if \(!consent \|\| consent\.gpc\) return;/.test(loader) && /\^Europe\\\//.test(consentJs), "loader: Google's tag is requested only once the consent module grants it (Europe asked first)");
ok(/traffic_type = "internal"/.test(loader), "loader: ?internal=1 browsers are tagged for the Internal Traffic filter");
ok(!/innerHTML/.test(loader) && !/innerHTML/.test(consentJs), "loader and consent module: the strip is built without innerHTML");
{
  // The page-speed beacon alone (GA and PostHog unset) still renders the
  // consent module, whose strip names it; neither switch renders nothing.
  const { analyticsSnippets } = await import("../src/ledger-chrome.js");
  const saved = { t: process.env.CF_WEB_ANALYTICS_TOKEN, ga: process.env.GA_MEASUREMENT_ID, ph: process.env.POSTHOG_API_KEY };
  delete process.env.GA_MEASUREMENT_ID; delete process.env.POSTHOG_API_KEY; delete process.env.CF_WEB_ANALYTICS_TOKEN;
  ok(analyticsSnippets(B, `${B}/`) === "", "no counter and no beacon: no consent module (control state)");
  process.env.CF_WEB_ANALYTICS_TOKEN = "0123456789abcdef0123456789abcdef";
  const rumOnly = analyticsSnippets(B, `${B}/`);
  ok(/analytics-consent\.js/.test(rumOnly) && !/ga-loader\.js|ga-config/.test(rumOnly), "beacon on, GA off: the consent module renders without GA");
  ok(/getElementById\("cdn-rum-config"\)/.test(consentJs) && /Cloudflare Web Analytics/.test(consentJs), "consent module: reads the beacon's island and names Cloudflare Web Analytics in its strip");
  for (const [k, v] of [["CF_WEB_ANALYTICS_TOKEN", saved.t], ["GA_MEASUREMENT_ID", saved.ga], ["POSTHOG_API_KEY", saved.ph]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}
ok(/"Asia\/Nicosia"/.test(consentJs) && /"Indian\/Reunion"/.test(consentJs), "consent module: EU states outside the Europe/ zone prefix (Cyprus, the outermost regions) are asked first too");
{
  // Session replay skips exactly the paths GA skips.
  const ph = readFileSync(new URL("../assets/js/posthog-loader.js", import.meta.url), "utf8");
  const ga = String((await import("../src/bearer-paths.js")).BEARER_PAGE_PATH);
  ok(ph.includes(`var BEARER_PATH = ${ga};`) && ph.includes("if (BEARER_PATH.test(location.pathname)) cfg.disable_session_recording = true"), "posthog loader: no session replay on the bearer paths, and URL properties redacted by them (same regex as BEARER_PAGE_PATH)");
}
ok(/googletagmanager\.com\/gtag\/js\?id=/.test(loader), "loader: loads Google's tag for the configured id");

{
  // The browser's own bearer-path rule must be the server's, character for character.
  const { BEARER_PAGE_PATH } = await import("../src/bearer-paths.js");
  const chrome = readFileSync(new URL("../src/ledger-chrome.js", import.meta.url), "utf8");
  ok(/const GA_BEARER_PATH = BEARER_PAGE_PATH;/.test(chrome), "the shell's GA rule is the shared bearer-page list");
  const serverRe = String(BEARER_PAGE_PATH);
  const loaderRe = /var BEARER_PATH = (\/\^.+\/i?);\n\s*if \(BEARER_PATH\.test\(location\.pathname\)\) return;/.exec(loader)?.[1];
  ok(serverRe === loaderRe, `loader: refuses the same bearer paths as the server (${loaderRe})`);
  // Every copy in the tree, found by its text and not by a list of files, so a
  // page added to one and missed in another fails here whichever file it is.
  {
    const copies = [];
    const walk = (d) => {
      for (const e of readdirSync(new URL(`../${d}`, import.meta.url), { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name.startsWith(".")) continue;
        if (e.isDirectory()) { walk(`${d}${e.name}/`); continue; }
        if (!/\.(?:m?js|html)$/.test(e.name)) continue;
        for (const m of readFileSync(new URL(`../${d}${e.name}`, import.meta.url), "utf8").matchAll(/\/\^\\\/\(r\|m\|.*?\(\\\/\|\$\)\/i?/g)) copies.push([`${d}${e.name}`, m[0]]);
      }
    };
    for (const d of ["src/", "assets/", "services/", "workers/"]) walk(d);
    const off = copies.filter(([, re]) => re !== serverRe).map(([f]) => f);
    ok(["src/bearer-paths.js", "assets/js/ga-loader.js", "assets/js/posthog-loader.js", "assets/js/cdn-rum-loader.js"].every((f) => copies.some(([g]) => g === f)) && off.length === 0, `every copy of the bearer-page list is the server's, character for character (${copies.length} copies${off.length ? `; not: ${off.join(", ")}` : ""})`);
  }
  ok(BEARER_PAGE_PATH.test("/R/cs_1") && BEARER_PAGE_PATH.test("/Answers/a1"), "the bearer list reads a path in any case, as the router matches one");
  ok(/page_location: sentUrl\(location\.href\)/.test(loader) && /page_referrer = sentUrl\(document\.referrer\)/.test(loader) && /\^utm_\[a-z_\]\+\$/.test(loader), "loader: both URLs sent (page_location, page_referrer) drop every query parameter but utm_*");
}

const { contentSecurityPolicy, securityHeaders } = await import("../src/security-headers.js");
const csp = contentSecurityPolicy();
const cspGa = contentSecurityPolicy({ analytics: true });
ok(/script-src 'self' https:\/\/static\.cloudflareinsights\.com;/.test(csp), "CSP: the site policy allows scripts from this origin and the CDN's page-speed beacon host only");
ok(/script-src 'self' https:\/\/static\.cloudflareinsights\.com https:\/\/www\.googletagmanager\.com;/.test(cspGa) && cspGa.replace(" https://www.googletagmanager.com;", ";").replace(" https://*.google-analytics.com https://*.analytics.google.com https://www.googletagmanager.com/td;", ";") === csp, "CSP: the analytics policy adds exactly www.googletagmanager.com to script-src and the tag's two documented report host patterns and its diagnostics path to connect-src");
ok(/connect-src [^;]* https:\/\/\*\.google-analytics\.com https:\/\/\*\.analytics\.google\.com https:\/\/www\.googletagmanager\.com\/td;/.test(cspGa) && /img-src 'self' data: https:;/.test(cspGa), "CSP: the analytics policy names the tag's report hosts and its diagnostics path in connect-src; img-src is unchanged");
// The tag's diagnostics (www.googletagmanager.com/td) are allowed by that one
// path: connect-src never names the bare tag host or a wildcard over it.
ok(!/connect-src[^;]* https:\/\/(\*\.|www\.)googletagmanager\.com(\/)?[ ;]/.test(cspGa), "CSP: connect-src names the tag's diagnostics path, never its whole host");
ok(!/connect-src[^;]*google/.test(csp), "CSP: the site policy names no analytics host in connect-src");
ok(![csp, cspGa].some((c) => /script-src[^;]*('unsafe-inline'|'unsafe-eval'|\*)/.test(c)), "CSP: no unsafe-inline, unsafe-eval or wildcard in script-src");
{
  // Per answer: only a body that carries the GA loader widens script-src.
  const answer = (path, body) => {
    const h = {};
    const res = { headersSent: false, setHeader: (k, v) => { h[k.toLowerCase()] = v; }, getHeader: (k) => h[k.toLowerCase()], send() { return this; } };
    securityHeaders()({ path }, res, () => {});
    res.send(body);
    return h["content-security-policy"];
  };
  process.env.GA_MEASUREMENT_ID = "G-TEST1234";
  // Page-speed beacon switch off (CF_WEB_ANALYTICS_TOKEN unset): no beacon host.
  const savedRum = process.env.CF_WEB_ANALYTICS_TOKEN;
  delete process.env.CF_WEB_ANALYTICS_TOKEN;
  const offSite = contentSecurityPolicy({ rum: false });
  const offGa = contentSecurityPolicy({ analytics: true, rum: false });
  ok(answer("/", `<html>${gaSnippet(`${B}/`)}</html>`) === offGa, "a page whose body carries the GA loader gets the analytics policy");
  ok(answer("/r/cs_1", `<html>${gaSnippet(`${B}/r/cs_1`)}</html>`) === offSite, "a bearer page (no loader) keeps the site policy");
  ok(answer("/", Buffer.from(`<html>${gaSnippet(`${B}/`)}</html>`)) === offGa, "a Buffer body is read the same way");
  // Switch on: the same rule over the policy that names the beacon hosts; a
  // bearer page still names none.
  process.env.CF_WEB_ANALYTICS_TOKEN = "0123456789abcdef0123456789abcdef";
  ok(answer("/", `<html>${gaSnippet(`${B}/`)}</html>`) === cspGa, "beacon on: a page whose body carries the GA loader gets the analytics policy beside the beacon's hosts");
  ok(answer("/pricing", "<html></html>") === csp, "beacon on: a page with no GA loader keeps the site policy with the beacon's hosts");
  ok(answer("/r/cs_1", `<html>${gaSnippet(`${B}/r/cs_1`)}</html>`) === offSite, "beacon on: a bearer page names no beacon host");
  if (savedRum === undefined) delete process.env.CF_WEB_ANALYTICS_TOKEN; else process.env.CF_WEB_ANALYTICS_TOKEN = savedRum;
  delete process.env.GA_MEASUREMENT_ID;
}

{
  // A bearer page sends no referrer, so the next page's document.referrer
  // never carries its address; every other page keeps the site policy.
  const policy = (path) => {
    const h = {};
    const res = { headersSent: false, setHeader: (k, v) => { h[k.toLowerCase()] = v; }, getHeader: (k) => h[k.toLowerCase()], send() { return this; } };
    securityHeaders()({ path }, res, () => {});
    return h["referrer-policy"];
  };
  for (const p of ["/r/cs_1", "/R/cs_1", "/answers/a1", "/monitors/manage/tok", "/credits/thanks", "/digest/x", "/__operator/x"]) ok(policy(p) === "no-referrer", `${p} sends Referrer-Policy: no-referrer`);
  for (const p of ["/", "/reports", "/answersheet", "/api/pricing"]) ok(policy(p) === "strict-origin-when-cross-origin", `${p} keeps the site referrer policy`);
}

const privacy = readFileSync(new URL("../src/privacy.js", import.meta.url), "utf8");
ok(/Google Analytics/.test(privacy) && /_ga/.test(privacy) && !/no accounts, no cookies/i.test(privacy), "privacy page names Google Analytics and its cookie, and no longer claims no cookies");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
