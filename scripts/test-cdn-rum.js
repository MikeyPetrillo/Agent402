// The CDN's cookieless page-speed beacon (src/cdn-rum.js), offline:
//   - the switch is CF_WEB_ANALYTICS_TOKEN holding a site token; unset or any
//     other value (malformed, too long, markup) is off and the shell renders
//     no island and no loader;
//   - on, the shell renders the token island and the first-party loader on a
//     public page, never on a bearer-link or operator page;
//   - the loader (assets/js/cdn-rum-loader.js, in a real DOM) adds the beacon
//     only when the server's never-cached region answer names a country
//     outside the asked-first region: never for the EU, the EEA, the UK or
//     Switzerland, a country the CDN could not name or no country; never under
//     a European or missing time zone, Global Privacy Control, a stored
//     "No thanks", or on a bearer path; and a US visitor gets it once;
//   - the loader's bearer paths and European zones are the server's and the
//     consent module's, character for character;
//   - /privacy carries its beacon sentence only while the switch is on;
//   - the consent module renders whenever the loader does (beacon on with no
//     counter configured included), so the "No thanks" /privacy offers for the
//     beacon is on the page: the strip names Cloudflare Web Analytics outside
//     the asked-first region, a "No thanks" keeps the beacon off (pressed
//     before the region answer arrives too), and with the beacon off and no
//     counter nothing new renders.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const TOKEN = "0123456789abcdef0123456789abcdef";
const LOADER = readFileSync(new URL("../assets/js/cdn-rum-loader.js", import.meta.url), "utf8");
const CONSENT = readFileSync(new URL("../assets/js/analytics-consent.js", import.meta.url), "utf8");
const { cdnRumToken, cdnRumOn, cdnRumServedTo, CDN_RUM_TOKEN_RE } = await import("../src/cdn-rum.js");
const { cdnRumSnippet, analyticsSnippets, renderPathStore, ledgerFooterCompact } = await import("../src/ledger-chrome.js");
const { BEARER_PAGE_PATH, QUERY_BEARER_PAGE_PATH } = await import("../src/bearer-paths.js");
const { ASK_FIRST_COUNTRIES } = await import("../src/consent-region.js");

// ---- the switch ------------------------------------------------------------------
{
  const t = (v) => cdnRumToken({ CF_WEB_ANALYTICS_TOKEN: v });
  ok(t(TOKEN) === TOKEN && t(` ${TOKEN.toUpperCase()} `) === TOKEN, "a 32-hex site token is read (trimmed, lower-cased)");
  ok(t("01234567-89ab-cdef-0123-456789abcdef") === "01234567-89ab-cdef-0123-456789abcdef", "the same 128 bits in UUID form are read");
  for (const [label, v] of [["unset", undefined], ["empty", ""], ["short", "abc123"], ["33 hex", `${TOKEN}0`], ["non-hex", "0123456789abcdef0123456789abcdeg"], ["markup", `${TOKEN}"><script>`], ["very long", "a".repeat(5000)], ["a number", 123], ["quote inside", `0123456789abcdef'123456789abcdef`]]) {
    ok(t(v) === "" && !cdnRumOn({ CF_WEB_ANALYTICS_TOKEN: v }), `switch off: ${label}`);
  }
  ok(CDN_RUM_TOKEN_RE.source === /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.source, "the token shape is pinned");
  ok(LOADER.includes(`.test(token)) return;`) && LOADER.includes(CDN_RUM_TOKEN_RE.source), "the loader checks the token with the server's own shape");
  ok(cdnRumServedTo("US") && cdnRumServedTo("jp") && !cdnRumServedTo("") && !cdnRumServedTo("XX") && !cdnRumServedTo("T1") && !cdnRumServedTo("zz9x"), "served to a named country only (no country, an unnamed one or a malformed header is not)");
  ok(ASK_FIRST_COUNTRIES.every((c) => !cdnRumServedTo(c)), `never served to an asked-first country (${ASK_FIRST_COUNTRIES.length}: the EU, the EEA, the UK, Switzerland and their territories)`);
}

// ---- the shell ---------------------------------------------------------------------
{
  const B = "https://agent402.tools";
  const saved = process.env.CF_WEB_ANALYTICS_TOKEN;
  delete process.env.CF_WEB_ANALYTICS_TOKEN;
  ok(cdnRumSnippet(`${B}/pricing`) === "" && !analyticsSnippets(B, `${B}/pricing`).includes("cdn-rum"), "switch unset: no island and no loader (control state)");
  process.env.CF_WEB_ANALYTICS_TOKEN = "not-a-token";
  ok(cdnRumSnippet(`${B}/pricing`) === "", "a malformed token renders nothing");
  process.env.CF_WEB_ANALYTICS_TOKEN = TOKEN;
  const s = cdnRumSnippet(`${B}/pricing`);
  ok(new RegExp(`^<script type="application/json" id="cdn-rum-config">\\{"token":"${TOKEN}"\\}</script><script src="/js/cdn-rum-loader\\.js\\?v=[^"]+" defer></script>$`).test(s), `on: the island and the deferred loader (${s})`);
  ok(analyticsSnippets(B, `${B}/pricing`).endsWith(s), "on: the shell's analytics block carries it, with or without a counter configured");
  ok(!/cloudflareinsights/.test(s), "the page itself never names the beacon script; only the loader adds it");
  for (const p of ["/r/cs_1", "/answers/a1", "/credits/low-balance/off", "/notify/stop", "/__operator/login", "/__operator"]) {
    ok(cdnRumSnippet(`${B}${p}`) === "", `no loader on ${p}`);
  }
  ok(renderPathStore.run("/R/cs_x", () => cdnRumSnippet(`${B}/reports`)) === "", "a bearer page whose canonical is its section is read by its request path too");
  for (const p of ["/credits/account", "/Credits/Account", "/oauth/consent", "/oauth/consent/bought"]) {
    ok(cdnRumSnippet(`${B}${p}`) === "", `no loader on ${p} (its query carries a checkout session or sign-in state)`);
  }
  for (const p of ["/credits", "/credits/accounts", "/oauth"]) ok(cdnRumSnippet(`${B}${p}`) !== "", `control: the loader stays on ${p}`);
  const { cdnBeaconAllowed } = await import("../src/security-headers.js");
  ok(!cdnBeaconAllowed("/credits/account", "US") && !cdnBeaconAllowed("/oauth/consent", "US") && cdnBeaconAllowed("/credits", "US"), "the page policy names no beacon host on /credits/account or /oauth/consent (control: /credits does)");
  if (saved === undefined) delete process.env.CF_WEB_ANALYTICS_TOKEN; else process.env.CF_WEB_ANALYTICS_TOKEN = saved;
}

// ---- the loader's lists are the server's -------------------------------------------
{
  const loaderRe = /var BEARER_PATH = (\/\^.+\/i?);\n\s*if \(BEARER_PATH\.test\(location\.pathname\)\) return;/.exec(LOADER)?.[1];
  ok(loaderRe === String(BEARER_PAGE_PATH), `loader: refuses the same bearer paths as the server (${loaderRe})`);
  const queryRe = /var QUERY_BEARER_PATH = (\/\^.+\/i?);\n\s*if \(QUERY_BEARER_PATH\.test\(location\.pathname\) \|\| location\.search \|\| location\.hash\) return;/.exec(LOADER)?.[1];
  ok(queryRe === String(QUERY_BEARER_PAGE_PATH), `loader: refuses the same query-credential paths as the server, and any query string or fragment (${queryRe})`);
  const zones = (text) => /var EU_OTHER = (\[[^\]]+\]);/.exec(text)?.[1];
  ok(zones(LOADER) && zones(LOADER) === zones(CONSENT), "loader: the same European time zones as the consent module");
}

// ---- the loader in a real DOM -------------------------------------------------------
function run({ url = "https://agent402.tools/pricing", tz = "America/New_York", gpc = false, stored = null, region = { asksFirst: false, source: "country" }, status = 200, island = true, token = TOKEN, referrer = undefined } = {}) {
  const html = `<!doctype html><html><head></head><body>${island ? `<script type="application/json" id="cdn-rum-config">${JSON.stringify({ token })}</script>` : ""}<main>page</main></body></html>`;
  const dom = new JSDOM(html, { url, runScripts: "outside-only", ...(referrer ? { referrer } : {}) });
  const w = dom.window;
  // The browser's send paths, recorded (the beacon posts its timings through them).
  w.__sent = [];
  w.navigator.sendBeacon = (u) => { w.__sent.push(`beacon ${u}`); return true; };
  w.fetch = (u) => { w.__sent.push(`fetch ${u}`); return Promise.resolve({ status: 200 }); };
  if (gpc) Object.defineProperty(w.navigator, "globalPrivacyControl", { value: true, configurable: true });
  w.Intl = { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: tz }) }) };
  if (stored) w.localStorage.setItem("a402-analytics-consent", stored);
  w.__reads = [];
  w.XMLHttpRequest = class {
    open(method, path) { this.path = path; w.__reads.push(`${method} ${path}`); }
    send() {
      if (/cloudflareinsights/.test(this.path)) return w.__sent.push(`xhr ${this.path}`);
      setTimeout(() => {
        if (region === "fail") return this.onerror && this.onerror();
        this.status = status; this.responseText = typeof region === "string" ? region : JSON.stringify(region); this.onload && this.onload();
      }, 0);
    }
  };
  w.eval(LOADER);
  return w;
}
const tick = () => new Promise((r) => setTimeout(r, 10));
const beacons = (w) => [...w.document.querySelectorAll("script[src]")].map((s) => s.getAttribute("src")).filter((s) => /cloudflareinsights/.test(s));

{
  const w = run();
  await tick();
  const b = beacons(w);
  ok(b.length === 1 && b[0] === `https://static.cloudflareinsights.com/beacon.min.js?token=${TOKEN}` && w.__reads.join() === "GET /api/consent-region", `a US visitor (region answer: a named country outside the region) gets the beacon once (${b.join()})`);
  ok(w.document.querySelector("script[src*=cloudflareinsights]").defer === true, "the beacon script is deferred");
}
for (const [label, opts] of [
  ["an EU country (region answer asks first)", { region: { asksFirst: true, source: "country" } }],
  ["a country the CDN could not name", { region: { asksFirst: true, source: "unnamed" } }],
  ["no country (a host with no CDN in front)", { region: { asksFirst: false, source: "unknown" } }],
  ["an unreadable region answer", { region: "not json" }],
  ["a failed region read", { region: "fail" }],
  ["a region answer that is not a 200", { status: 503 }],
]) {
  const w = run(opts);
  await tick();
  ok(beacons(w).length === 0 && w.__reads.length === 1, `no beacon for ${label}`);
}
for (const [label, opts] of [
  ["a European time zone", { tz: "Europe/Berlin" }],
  ["Cyprus's time zone", { tz: "Asia/Nicosia" }],
  ["no time zone", { tz: "" }],
  ["Global Privacy Control", { gpc: true }],
  ['a stored "No thanks"', { stored: "denied" }],
  ["a bearer path", { url: "https://agent402.tools/r/cs_test" }],
  ["an operator page", { url: "https://agent402.tools/__operator/login" }],
  ["the credits top-up return (a checkout session id in the query)", { url: "https://agent402.tools/credits/account?topup=cs_test_a1b2c3" }],
  ["the credits account with no query", { url: "https://agent402.tools/credits/account" }],
  ["the connector's consent page", { url: "https://agent402.tools/oauth/consent/bought?rid=r1&session=cs_test_x" }],
  ["any page with a query string", { url: "https://agent402.tools/pricing?session=cs_test_x" }],
  ["a campaign-tagged address", { url: "https://agent402.tools/pricing?utm_source=x" }],
  ["any page with a fragment", { url: "https://agent402.tools/pricing#t=abc" }],
  ["a link from the credits top-up return (its session id in the referrer)", { referrer: "https://agent402.tools/credits/account?topup=cs_test_a1" }],
  ["a link from the connector's consent page", { referrer: "https://agent402.tools/oauth/consent" }],
  ["a link from a bearer page", { referrer: "https://agent402.tools/r/cs_test_a1" }],
  ["a referrer with a query string", { referrer: "https://elsewhere.example/page?id=1" }],
  ["a referrer with a fragment", { referrer: "https://agent402.tools/tools#k=1" }],
  ["the UK's time zone", { tz: "Europe/London" }],
  ["Switzerland's time zone", { tz: "Europe/Zurich" }],
  ["Norway's time zone", { tz: "Europe/Oslo" }],
  ["Liechtenstein's time zone", { tz: "Europe/Vaduz" }],
  ["Istanbul under its Europe/ name", { tz: "Europe/Istanbul" }],
  ["Istanbul under its Asia/ name", { tz: "Asia/Istanbul" }],
  ["Iceland's time zone", { tz: "Atlantic/Reykjavik" }],
  ["the Faroes' time zone", { tz: "Atlantic/Faroe" }],
  ["Svalbard's time zone", { tz: "Arctic/Longyearbyen" }],
  ["a legacy European zone name", { tz: "GB" }],
  ["no island (switch off)", { island: false }],
  ["a malformed token in the island", { token: `${TOKEN}"x` }],
]) {
  const w = run(opts);
  await tick();
  ok(beacons(w).length === 0 && w.__reads.length === 0, `no beacon and no region read: ${label}`);
}
{
  const w = run({ stored: "granted" });
  await tick();
  ok(beacons(w).length === 1, "control: a stored Allow loads it for a US visitor");
}
{
  const w = run({ url: "https://agent402.tools/credits" });
  await tick();
  ok(beacons(w).length === 1, "control: /credits (no query, no fragment) still gets the beacon");
}
for (const [label, opts] of [["a referrer from our own public page", { referrer: "https://agent402.tools/tools" }], ["a referrer from another site with no query", { referrer: "https://elsewhere.example/" }], ["Tokyo's time zone", { tz: "Asia/Tokyo" }], ["Sao Paulo's time zone", { tz: "America/Sao_Paulo" }], ["Bermuda's time zone (Atlantic/, not European)", { tz: "Atlantic/Bermuda" }]]) {
  const w = run(opts);
  await tick();
  ok(beacons(w).length === 1, `control: ${label} gets the beacon`);
}
{
  // A "No thanks" stored after the beacon loaded: the page's later posts to
  // the beacon's host are dropped on every send path; other requests pass.
  const w = run();
  await tick();
  const RUM = "https://cloudflareinsights.com/cdn-cgi/rum";
  const sendAll = () => {
    w.navigator.sendBeacon(RUM, "{}"); w.fetch(RUM, { method: "POST" });
    const x = new w.XMLHttpRequest(); x.open("POST", RUM); x.send("{}");
    w.navigator.sendBeacon("/e/beacon-control", "{}"); w.fetch("/api/control");
  };
  ok(beacons(w).length === 1, "the beacon loaded (setup)");
  w.__sent = []; sendAll();
  ok(w.__sent.length === 5, `control: before any refusal the beacon's posts go out (${w.__sent.join(", ")})`);
  w.localStorage.setItem("a402-analytics-consent", "denied");
  w.__sent = []; sendAll();
  ok(w.__sent.join() === "beacon /e/beacon-control,fetch /api/control", `after "No thanks" this page sends the beacon's host nothing, on sendBeacon, fetch or XHR; other requests pass (${w.__sent.join(", ")})`);
  w.localStorage.setItem("a402-analytics-consent", "granted");
  w.__sent = []; sendAll();
  ok(w.__sent.length === 5, "control: an Allow after it sends again");
}

// ---- the consent module renders beside the loader ------------------------------------
{
  const B = "https://agent402.tools";
  const saved = { t: process.env.CF_WEB_ANALYTICS_TOKEN, ga: process.env.GA_MEASUREMENT_ID, ph: process.env.POSTHOG_API_KEY };
  delete process.env.GA_MEASUREMENT_ID; delete process.env.POSTHOG_API_KEY;
  delete process.env.CF_WEB_ANALYTICS_TOKEN;
  ok(analyticsSnippets(B, `${B}/pricing`) === "", "beacon off, no counter: nothing renders (no consent module, no loader)");
  process.env.CF_WEB_ANALYTICS_TOKEN = TOKEN;
  const only = analyticsSnippets(B, `${B}/pricing`);
  const at = (name) => only.indexOf(`/js/${name}`);
  ok(at("analytics-consent.js") !== -1 && at("analytics-consent.js") < at("cdn-rum-loader.js"), `beacon on, no counter: the consent module renders, before the loader (${only})`);
  ok(at("referrer-class.js") === -1 && !/ga-config|posthog-config/.test(only), "beacon on, no counter: no counter island and no referrer class");
  ok(analyticsSnippets(B, `${B}/r/cs_1`) === "", "beacon on, no counter: a bearer page carries neither");
  process.env.GA_MEASUREMENT_ID = "G-TEST1234";
  const both = analyticsSnippets(B, `${B}/pricing`);
  ok((both.match(/analytics-consent\.js/g) || []).length === 1 && both.indexOf("analytics-consent.js") < both.indexOf("ga-loader.js") && both.endsWith(cdnRumSnippet(`${B}/pricing`)), "control: GA and the beacon on, the module renders once, before both loaders");
  delete process.env.CF_WEB_ANALYTICS_TOKEN;
  ok(/analytics-consent\.js/.test(analyticsSnippets(B, `${B}/pricing`)), "control: GA alone still renders the module");
  for (const [k, v] of [["CF_WEB_ANALYTICS_TOKEN", saved.t], ["GA_MEASUREMENT_ID", saved.ga], ["POSTHOG_API_KEY", saved.ph]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const key = (text) => /var KEY = "([^"]+)";/.exec(text)?.[1];
  ok(key(CONSENT) === "a402-analytics-consent" && key(LOADER) === key(CONSENT) && /localStorage\.getItem\(KEY\) === "denied"/.test(LOADER), "the loader reads the consent module's own stored key and its \"No thanks\" value");
}

// The shell's page with the beacon alone: consent module, then loader, then the
// footer's choices button. Region reads are held until release().
function shellPage({ tz = "America/New_York", region = { asksFirst: false, source: "country" }, stored = null, ga = false } = {}) {
  const html = `<!doctype html><html><head></head><body>${ga ? '<script type="application/json" id="ga-config">{"id":"G-TEST1234"}</script>' : ""}<script type="application/json" id="cdn-rum-config">${JSON.stringify({ token: TOKEN })}</script><main>page</main>${ledgerFooterCompact()}</body></html>`;
  const dom = new JSDOM(html, { url: "https://agent402.tools/pricing", runScripts: "outside-only" });
  const w = dom.window;
  w.Intl = { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: tz }) }) };
  if (stored) w.localStorage.setItem("a402-analytics-consent", stored);
  const held = [];
  w.__reads = 0;
  w.XMLHttpRequest = class {
    open() {}
    send() { w.__reads++; held.push(() => { this.status = 200; this.responseText = JSON.stringify(region); this.onload && this.onload(); }); }
  };
  w.release = () => { while (held.length) held.shift()(); };
  return w;
}
async function boot(w) {
  if (w.document.readyState === "loading") await new Promise((r) => w.document.addEventListener("DOMContentLoaded", () => r()));
  w.eval(CONSENT);
  w.eval(LOADER);
}
const choicesButton = (w) => w.document.querySelector("[data-analytics-choices]");
const stripOf = (w) => w.document.querySelector('[aria-label="Analytics choice"]');
const pressInStrip = (w, label) => [...(stripOf(w)?.querySelectorAll("button") || [])].find((b) => b.textContent === label)?.click();
{
  // A US visitor, beacon on, GA and PostHog off.
  const w = shellPage();
  await boot(w);
  ok(choicesButton(w) && choicesButton(w).hidden === false, "beacon on, GA off: the footer's analytics choices button is shown");
  choicesButton(w).click();
  const text = stripOf(w)?.textContent || "";
  ok(/Cloudflare Web Analytics/.test(text) && /measure how fast pages load/.test(text) && !/Google Analytics|page counter/.test(text), `beacon on, GA off: the strip renders and names Cloudflare Web Analytics only (${text})`);
  pressInStrip(w, "No thanks");
  w.release(); await tick();
  ok(w.localStorage.getItem("a402-analytics-consent") === "denied" && beacons(w).length === 0, '"No thanks" pressed while the region answer is on its way: no beacon');
}
{
  // The strip's own "No thanks", pressed after the beacon loaded.
  const w = shellPage();
  const sent = [];
  w.navigator.sendBeacon = (u) => { sent.push(u); return true; };
  await boot(w);
  w.release(); await tick();
  ok(beacons(w).length === 1, "the beacon loaded (setup)");
  w.navigator.sendBeacon("https://cloudflareinsights.com/cdn-cgi/rum", "{}");
  ok(sent.length === 1, "control: the loaded beacon's post goes out");
  choicesButton(w).click(); pressInStrip(w, "No thanks");
  w.navigator.sendBeacon("https://cloudflareinsights.com/cdn-cgi/rum", "{}");
  ok(sent.length === 1, 'the strip\'s "No thanks" after the beacon loaded: its next post is dropped');
}
{
  const w = shellPage();
  await boot(w);
  w.release(); await tick();
  ok(beacons(w).length === 1 && !stripOf(w), "control: the same visitor who chooses nothing gets the beacon once, and is not asked first");
}
{
  const w = shellPage();
  await boot(w);
  w.release(); await tick();
  choicesButton(w).click(); pressInStrip(w, "No thanks");
  const next = shellPage({ stored: w.localStorage.getItem("a402-analytics-consent") });
  await boot(next);
  next.release(); await tick();
  ok(beacons(next).length === 0 && next.__reads === 0 && choicesButton(next).hidden === false, '"No thanks" holds on the next page: the loader reads nothing and adds nothing; the choices button stays to change it');
}
for (const [label, opts] of [["a European time zone", { tz: "Europe/Paris" }], ["a country asked first (server answer)", { region: { asksFirst: true, source: "country" } }]]) {
  const w = shellPage(opts);
  await boot(w);
  w.release(); await tick();
  ok(beacons(w).length === 0 && !stripOf(w) && choicesButton(w).hidden === true, `beacon alone, ${label}: no beacon, no strip and no choices button (nothing to choose)`);
}
{
  const w = shellPage({ tz: "Europe/Paris", ga: true });
  await boot(w);
  w.release(); await tick();
  const text = stripOf(w)?.textContent || "";
  ok(/Google Analytics/.test(text) && !/Cloudflare/.test(text), `control: GA on in Europe asks first and names only what can load there (${text})`);
}
{
  const w = shellPage({ ga: true });
  await boot(w);
  w.release(); await tick();
  choicesButton(w).click();
  const text = stripOf(w)?.textContent || "";
  ok(/We use Google Analytics \(a measurement cookie\) and Cloudflare Web Analytics \(no cookie\) to count page views and measure how fast pages load\./.test(text), `GA and the beacon on, a US visitor: the strip names both and both purposes (${text})`);
}

// ---- /privacy reads the switch --------------------------------------------------------
{
  const { privacyPage } = await import("../src/privacy.js");
  const saved = process.env.CF_WEB_ANALYTICS_TOKEN;
  const MARK = /Cloudflare Web Analytics/;
  delete process.env.CF_WEB_ANALYTICS_TOKEN;
  const off = privacyPage("https://agent402.tools");
  ok(!MARK.test(off) && !/measures how fast the page loads/.test(off), "/privacy, switch unset: no beacon sentence (control state)");
  process.env.CF_WEB_ANALYTICS_TOKEN = "nope";
  ok(!MARK.test(privacyPage("https://agent402.tools")), "/privacy, malformed token: no beacon sentence");
  process.env.CF_WEB_ANALYTICS_TOKEN = TOKEN;
  const on = privacyPage("https://agent402.tools");
  const li = /<li id="page-speed">([\s\S]*?)<\/li>/.exec(on)?.[1] || "";
  ok(MARK.test(li) && /without cookies/.test(li) && /European Union, the European Economic Area, the United Kingdom and Switzerland/.test(li) && /seven days/.test(li) && /Global Privacy Control/.test(li), "/privacy, switch on: the beacon sentence names the processor, what it reads, where it is not served and how long it is kept");
  ok(li && !li.includes(TOKEN), "the sentence never prints the token");
  ok(/does not use your IP address, your browser's user agent or any other data to fingerprint you for its analytics/.test(li) && !/does not fingerprint visitors/.test(li), "the fingerprint clause is scoped as Cloudflare states it (IP address, user agent or other data, for its analytics)");
  ok(/time zone is in Europe/.test(li) && /sends Cloudflare nothing more/.test(li) && /query string or a fragment/.test(li), "the sentence names the European time zones, a mid-page \"No thanks\" and the query-string rule");
  ok(on.includes('id="cdn-rum-config"') && !off.includes("cdn-rum"), "control: the /privacy page itself carries the loader only while the switch is on");
  if (saved === undefined) delete process.env.CF_WEB_ANALYTICS_TOKEN; else process.env.CF_WEB_ANALYTICS_TOKEN = saved;
}

console.log(`\n${fail ? "FAIL" : "PASS"} - ${pass} passed, ${fail} failed (page-speed beacon)`);
process.exit(fail ? 1 : 0);
