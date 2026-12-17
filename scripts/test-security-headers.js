// Exposure-hardening regression (security audit A402-11/12/13). Boots a real
// server and asserts: the Express fingerprint header is gone, a valid RFC 9116
// security.txt is served, /health hides its internal wiring from the public,
// and the /mcp CORS stays wildcard-but-credential-free.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// The CDN's page-speed beacon: exactly its script host in script-src and its
// collection host in connect-src, with no wildcard, inline or eval beside them.
{
  const { contentSecurityPolicy, CDN_RUM_SCRIPT_HOST, CDN_RUM_CONNECT_HOST } = await import("../src/security-headers.js");
  const dir = (csp, name) => (csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) || "").split(/\s+/).slice(1);
  const csp = contentSecurityPolicy();
  ok(CDN_RUM_SCRIPT_HOST === "https://static.cloudflareinsights.com" && CDN_RUM_CONNECT_HOST === "https://cloudflareinsights.com", "CSP: the beacon's two sources are the script host and the collection host, by exact origin");
  ok(JSON.stringify(dir(csp, "script-src")) === JSON.stringify(["'self'", CDN_RUM_SCRIPT_HOST]), `CSP: script-src is this origin and the beacon's script host only (${dir(csp, "script-src").join(" ")})`);
  ok(dir(csp, "connect-src").includes(CDN_RUM_CONNECT_HOST) && !dir(csp, "connect-src").some((v) => v === "*" || /\*/.test(v)), `CSP: connect-src names the beacon's collection host, with no wildcard (${dir(csp, "connect-src").join(" ")})`);
  const priv = contentSecurityPolicy({ rum: false });
  ok(JSON.stringify(dir(priv, "script-src")) === "[\"'self'\"]" && !priv.includes("cloudflareinsights"), "CSP: a bearer-link or operator page's policy names no beacon host (its URL is a credential)");
  const ga = contentSecurityPolicy({ analytics: true });
  ok(JSON.stringify(dir(ga, "script-src")) === JSON.stringify(["'self'", CDN_RUM_SCRIPT_HOST, "https://www.googletagmanager.com"]), "CSP: the analytics policy adds its tag host beside them and nothing else");
  ok(JSON.stringify(dir(ga, "connect-src").filter((v) => /google/.test(v))) === JSON.stringify(["https://*.google-analytics.com", "https://*.analytics.google.com", "https://www.googletagmanager.com/td"]), `CSP: the analytics policy's report sources are the two documented patterns and the tag's one diagnostics path, never its whole host (${dir(ga, "connect-src").join(" ")})`);
}

// The page-speed beacon's switch (src/cdn-rum.js): the booted server runs with
// a site token, so the beacon rules below are read with it on; the off state
// is read in process further down.
const RUM_TOKEN = "0123456789abcdef0123456789abcdef";
// PORT=0: the kernel picks the port and the child's listening line names it.
let PORT = 0;
let base = "";
// stdio was "ignore", so a boot failure printed "FAIL - server booted" and
// nothing else - no exit code, no stack, no port. This failed once in CI and
// PASSED on the same commit in the parallel run, and the log could not say why
// because the evidence was discarded at spawn. Capture it and print it on
// failure; a boot that fails silently is unfixable by construction.
//
// X402_INDEX_CRAWL=off because this test has nothing to do with the seller
// crawl: leaving it on sets thousands of third-party fetches racing the boot
// this test is timing, on a shared CI runner already hosting other spawned
// servers. Slower boot, noisier neighbours, no coverage gained.
let childLog = "";
const T_SPAWN = Date.now();
const child = spawn(process.execPath, ["src/server.js"], {
  env: { ...process.env, FREE_MODE: "true", PORT: "0", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MTA_STS_MX: "mx1.example,mx2.example", GA_MEASUREMENT_ID: "G-TEST1234", CF_WEB_ANALYTICS_TOKEN: RUM_TOKEN },
  stdio: ["ignore", "pipe", "pipe"],
});
const stamp = (d) => String(d).split(/\r?\n/).filter(Boolean).map((l) => `[+${((Date.now() - T_SPAWN) / 1000).toFixed(1)}s] ${l}`).join("\n") + "\n";
child.stdout.on("data", (d) => { childLog += stamp(d); });
child.stderr.on("data", (d) => { childLog += stamp(d); });
let exited = null;
child.on("exit", (code, signal) => { exited = `exit=${code} signal=${signal}`; });
const done = (code) => { try { child.kill("SIGKILL"); } catch { /* */ } process.exit(code); };

(async () => {
  let up = false;
  // A 120 s deadline of wall time, not 20s: it has to cover a cold boot on a
  // loaded runner, and ordinary contention must not read as a failure.
  // Keep the LAST /health outcome: a 503 (health check false), a non-2xx, and
  // "connection refused" are different failures, and the old loop discarded
  // which one it saw - a run failed here once with the server log reading
  // "listening" and nothing to say whether /health answered 503 or nothing.
  let last = "no attempt";
  const t0 = Date.now();
  up = await waitUntil(async () => {
    if (!PORT) {
      const m = /listening on :(\d+)/.exec(childLog);
      if (m) { PORT = Number(m[1]); base = `http://127.0.0.1:${PORT}`; }
      else { last = "no listening line yet"; return false; }
    }
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return true;
      last = `HTTP ${r.status} ${(await r.text()).slice(0, 200)}`;
    } catch (e) {
      // The WHOLE cause, not just its code: CI run 33100641970 failed here with
      // "fetch failed" and no code at all while the child had logged
      // "listening on :3659" and no [boot] stall - so the code alone said
      // nothing. undici wraps the real error in `cause`; name/message/errno/
      // syscall/address/port are what distinguish refused vs reset vs a
      // hung handshake.
      const c = e?.cause;
      const detail = c ? `${c.name || ""} ${c.code || ""} ${c.errno ?? ""} ${c.syscall || ""} ${c.address || ""}:${c.port ?? ""} ${c.message || ""}` : "";
      last = `fetch error: ${String(e?.message || e).slice(0, 80)} cause=[${detail.trim().slice(0, 200)}]`;
    }
    return false;
  }, { deadlineMs: 120_000, stepMs: 250 });
  if (!up) {
    console.error(`--- last /health outcome after ${Math.round((Date.now() - t0) / 1000)}s: ${last} ---`);
    // Raw TCP: does the port accept a connection at all? Separates "nothing is
    // listening where the log says" from "listening, but HTTP never answers".
    if (PORT) try {
      const net = await import("node:net");
      const tcp = await new Promise((resolve) => {
        const sock = net.createConnection({ host: "127.0.0.1", port: PORT });
        const t = setTimeout(() => { sock.destroy(); resolve("timeout after 3s"); }, 3000);
        sock.on("connect", () => { clearTimeout(t); sock.destroy(); resolve("connected"); });
        sock.on("error", (err) => { clearTimeout(t); resolve(`error ${err.code || err.message}`); });
      });
      console.error(`--- raw TCP connect to 127.0.0.1:${PORT}: ${tcp} ---`);
    } catch (err) { console.error(`--- raw TCP probe failed: ${err?.message || err} ---`); }
  }
  ok(up, `server booted${up ? "" : ` on :${PORT}`}`);
  if (!up) {
    console.error(`--- server never answered /health on :${PORT} (${exited || "still running"}) ---`);
    console.error(childLog.slice(-3000) || "(child produced no output)");
    return done(1);
  }

  // A402-13: no X-Powered-By on any response.
  const home = await fetch(`${base}/`);
  ok(!home.headers.get("x-powered-by"), "no X-Powered-By header (fingerprint disabled)");
  // Document-only headers stay on pages and off the JSON API paths, where
  // they govern nothing and cost header bytes on every 402.
  const DOC = ["content-security-policy", "x-frame-options", "permissions-policy", "x-permitted-cross-domain-policies"];
  const ALWAYS = ["x-content-type-options", "strict-transport-security", "referrer-policy"];
  ok(DOC.every((h) => home.headers.get(h)) && ALWAYS.every((h) => home.headers.get(h)), "the home page carries every security header");
  for (const p of ["/api/hash", "/v1/chat/completions", "/mcp"]) {
    const r = await fetch(`${base}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    ok(DOC.every((h) => !r.headers.get(h)) && ALWAYS.every((h) => r.headers.get(h)), `${p}: no document-only headers, the always-on ones kept`);
  }
  const sts = await fetch(`${base}/.well-known/mta-sts.txt`);
  const stsText = await sts.text();
  ok(sts.status === 200 && (sts.headers.get("content-type") || "").includes("text/plain") && /^version: STSv1\r\nmode: (testing|enforce|none)\r\n(mx: [a-z0-9.*-]+\r\n)+max_age: \d+\r\n$/.test(stsText), "the MTA-STS policy is served as text/plain in RFC 8461 form");

  // A402-13: RFC 9116 security.txt.
  const sec = await fetch(`${base}/.well-known/security.txt`);
  ok(sec.status === 200, `security.txt → 200 (got ${sec.status})`);
  ok((sec.headers.get("content-type") || "").includes("text/plain"), "security.txt is text/plain");
  const txt = await sec.text();
  ok(/^Contact:\s*mailto:.+@.+/m.test(txt), "security.txt has a Contact: mailto: line");
  ok(/^Expires:\s*\d{4}-\d{2}-\d{2}T/m.test(txt), "security.txt has an Expires: date");
  // Expires must be in the future (RFC 9116).
  const exp = (txt.match(/^Expires:\s*(.+)$/m) || [])[1];
  ok(exp && new Date(exp).getTime() > Date.now(), "security.txt Expires is in the future");

  // The email-link routes are registered ahead of most of the file; the
  // security headers are mounted ahead of them too, so an HTML answer there
  // carries the full set.
  for (const p of ["/followups/stop?id=x&k=y", "/alerts/unsubscribe?id=x&k=y"]) {
    const r = await fetch(`${base}${p}`);
    ok(ALWAYS.every((h) => r.headers.get(h)) && DOC.every((h) => r.headers.get(h)), `${p}: an email-link page carries every security header (${r.status})`);
  }

  // A402-11: public /health hides internal wiring.
  const health = await (await fetch(`${base}/health`)).json();
  ok(health.ok === true, "public /health still reports ok");
  ok(!("flags" in health) && !("checks" in health), "public /health hides flags+checks");
  // R-15: public /health carries only toolCount — not process uptime or freeMode.
  ok(health.meta && typeof health.meta.toolCount === "number", "public /health keeps meta.toolCount (sync-count reads it)");
  ok(!("uptime" in (health.meta || {})) && !("freeMode" in (health.meta || {})), "public /health hides uptime + freeMode (operator-only diagnostics)");

  // A402-12: /mcp CORS is wildcard but credential-free.
  const mcp = await fetch(`${base}/mcp`, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } });
  ok(mcp.headers.get("access-control-allow-origin") === "*", "/mcp CORS allows any origin (public connector)");
  ok(!mcp.headers.get("access-control-allow-credentials"), "/mcp never sets Allow-Credentials (credential-free wildcard)");

  // F20: operator responses forbid caching (PII/revenue/session).
  const opLogin = await fetch(`${base}/__operator/login`);
  const cc = (opLogin.headers.get("cache-control") || "").toLowerCase();
  ok(cc.includes("no-store") && cc.includes("private"), `operator response is no-store, private (got "${cc}")`);
  ok((opLogin.headers.get("vary") || "").toLowerCase().includes("cookie"), "operator response Vary includes Cookie");

  // The analytics script host rides only an answer whose page carries the GA
  // loader: a public page has it, a bearer-link page and the operator pages
  // carry no third-party script host at all.
  {
    const scriptSrc = (r) => (/script-src ([^;]*)/.exec(r.headers.get("content-security-policy") || "") || [])[1] ?? null;
    const homePage = await fetch(`${base}/`);
    const homeHtml = await homePage.text();
    ok(homeHtml.includes("/js/ga-loader.js") && scriptSrc(homePage) === "'self' https://static.cloudflareinsights.com https://www.googletagmanager.com", `a public page with the GA loader allows its one script host beside the beacon's (switch on; the home page is the same for every visitor) (${scriptSrc(homePage)})`);
    for (const p of ["/r/cs_test_abc", "/m/mr_test", "/credits/thanks", "/credits/low-balance/off?key=ck_x&k=sig", "/credits/account/verify?t=tok", "/notify/stop?t=x&s=y", "/monitors/manage", "/reports/public/rp_test", "/__operator/login", "/__operator"]) {
      const r = await fetch(`${base}${p}`, { redirect: "manual" });
      const body = await r.text();
      const src = scriptSrc(r);
      ok(src === null || src === "'self'", `${p} carries no third-party script host (${r.status}, script-src ${src})`);
      ok(!body.includes("/js/ga-loader.js"), `${p} carries no GA loader`);
    }
  }

  // The CDN's page-speed beacon, switch on (src/cdn-rum.js). A page the CDN
  // may keep in its cache (its Cache-Control public, as /pricing and the home
  // page are) is handed to every visitor from there, so the page is the same
  // for every country: its policy names the beacon hosts and it carries the
  // first-party loader, which decides in the browser from the never-cached
  // region answer. A page the CDN does not keep (the tool pages:
  // CDN-Cache-Control no-store) also follows the region rule in its policy:
  // no beacon host for the EU, the EEA, the UK, Switzerland, a country the CDN
  // could not name or no country; the beacon elsewhere. No answer gains a
  // no-store for it, and a bearer link names no beacon host from any country.
  {
    const csp = (r) => r.headers.get("content-security-policy") || "";
    const beacon = (r) => /cloudflareinsights\.com/.test(csp(r));
    const get = async (p, cc) => { const r = await fetch(`${base}${p}`, cc ? { headers: { "cf-ipcountry": cc }, redirect: "manual" } : { redirect: "manual" }); await r.arrayBuffer(); return r; };
    const ASK = ["DE", "FR", "IE", "GB", "NO", "IS", "LI", "CH", "GI", "JE", "XX", "T1", "de"];
    const ELSE = ["US", "CA", "JP"];
    const LOADER = /<script type="application\/json" id="cdn-rum-config">\{"token":"0123456789abcdef0123456789abcdef"\}<\/script><script src="\/js\/cdn-rum-loader\.js\?v=[^"]+" defer><\/script>/;
    const pageBody = async (p, cc) => { const r = await fetch(`${base}${p}`, { headers: cc ? { "cf-ipcountry": cc } : {} }); return { r, html: await r.text() }; };
    for (const p of ["/", "/pricing"]) {
      const bodies = new Set();
      for (const cc of [...ASK, ...ELSE, null]) {
        const r = await get(p, cc);
        ok(r.status === 200 && /public/.test(r.headers.get("cache-control") || "") && !r.headers.get("cdn-cache-control") && csp(r) && beacon(r), `${p} (cached at the CDN), ${cc || "no country header"}: the beacon hosts named for every country, and no CDN no-store (${r.headers.get("cache-control")})`);
        const { html } = await pageBody(p, cc);
        ok(LOADER.test(html), `${p}, ${cc || "no country header"}: the page carries the token island and the first-party loader`);
        bodies.add(html.replace(/nonce-[^"]+|<time[^>]*>[^<]*<\/time>/g, ""));
      }
      ok(!/static\.cloudflareinsights\.com\/beacon/.test([...bodies][0] || "x"), `${p}: the page itself never names the beacon script (only the loader adds it)`);
    }
    for (const cc of ASK) {
      const r = await get("/tools/hash", cc);
      ok(r.status === 200 && r.headers.get("cdn-cache-control") === "no-store" && csp(r) && !beacon(r), `/tools/hash (not cached at the CDN), ${cc}: no beacon host`);
    }
    {
      const r = await get("/tools/hash", null);
      ok(r.status === 200 && csp(r) && !beacon(r), "/tools/hash (not cached at the CDN), no country header: no beacon host (an unknown country is not served)");
    }
    for (const cc of ELSE) {
      const r = await get("/tools/hash", cc);
      ok(r.status === 200 && beacon(r), `control /tools/hash (not cached at the CDN), ${cc}: the beacon is named`);
    }
    for (const p of ["/credits/low-balance/off?key=ck_x&k=sig", "/credits/account/verify?t=tok", "/notify/stop?t=x&s=y", "/followups/stop?id=x&k=y", "/r/cs_test_abc", "/__operator/login"]) {
      const { r, html } = await pageBody(p, "US");
      ok(!beacon(r) && !/cdn-rum/.test(html), `${p}: a bearer link names no beacon host and carries no loader for a US visitor either (${r.status})`);
    }
    // Not a page: the JSON API, the connector and the region answer carry no
    // loader and no beacon host.
    for (const p of ["/api/pricing", "/api/consent-region"]) {
      const { r, html } = await pageBody(p, "US");
      ok(!beacon(r) && !/cdn-rum/.test(html), `${p}: no beacon host and no loader on a non-page answer (${r.status})`);
    }
    {
      const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "cf-ipcountry": "US", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      const text = await r.text();
      ok(!beacon(r) && !/cdn-rum/.test(text), `/mcp: no beacon host and no loader (${r.status})`);
    }
    // A 304 revalidates the 200 a shared cache holds, and a cache may fold the
    // 304's headers into that stored answer; Express removes Content-Type from
    // the 304. So a conditional GET (If-None-Match with the 200's ETag, and
    // If-Modified-Since with its Last-Modified) and a HEAD answer with exactly
    // the 200's policy, for a visitor asked first and one who is not: the beacon
    // hosts for everyone on a cached page, the region rule on a page the CDN
    // does not keep.
    // node:http, not fetch: fetch adds Cache-Control: no-cache to a request
    // that carries a conditional header, and a server then never answers 304.
    const rawAt = (origin) => (p, headers = {}, method = "GET") => new Promise((resolve, reject) => {
      const rq = httpRequest(`${origin}${p}`, { method, headers }, (rs) => { rs.resume(); rs.on("end", () => resolve({ status: rs.statusCode, headers: { get: (n) => { const v = rs.headers[n.toLowerCase()]; return v == null ? null : String(v); } } })); });
      rq.on("error", reject);
      rq.end();
    });
    const raw = rawAt(base);
    const fetchWith = (p, cc, extra = {}, method = "GET") => raw(p, { "cf-ipcountry": cc, ...extra }, method);
    for (const [p, cached] of [["/", true], ["/pricing", true], ["/privacy", true], ["/tools/hash", false]]) {
      for (const cc of ["DE", "GB", "US"]) {
        const full = await fetchWith(p, cc);
        const etag = full.headers.get("etag");
        const lm = full.headers.get("last-modified");
        const named = cached || cc === "US";
        ok(full.status === 200 && csp(full) && beacon(full) === named, `${p} 200, ${cc}: beacon ${named ? "named" : "not named"} (the rule the 304 must match)`);
        const byTag = await fetchWith(p, cc, { "if-none-match": etag });
        ok(etag && byTag.status === 304 && !byTag.headers.get("content-type") && csp(byTag) === csp(full), `${p} 304 on If-None-Match, ${cc}: the same policy as its 200 (${byTag.status}, beacon ${beacon(byTag)})`);
        if (lm) {
          const bySince = await fetchWith(p, cc, { "if-modified-since": lm });
          ok(bySince.status === 304 && csp(bySince) === csp(full), `${p} 304 on If-Modified-Since, ${cc}: the same policy as its 200 (${bySince.status}, beacon ${beacon(bySince)})`);
        }
        const head = await fetchWith(p, cc, {}, "HEAD");
        ok(head.status === 200 && csp(head) === csp(full), `${p} HEAD, ${cc}: the same policy as its 200 (beacon ${beacon(head)})`);
      }
    }
    ok(!!(await fetchWith("/privacy", "US")).headers.get("last-modified"), "control: /privacy carries Last-Modified, so the If-Modified-Since case above ran");
    // In process: a 304 is read as the type its 200 had, not as a page by
    // default. A cacheable JSON answer on a page path keeps the policy its 200
    // had (the strip is for documents), its 304 the same; an HTML page under
    // /api gets the document headers on its 304 as on its 200.
    {
      const { default: express } = await import("express");
      const { securityHeaders } = await import("../src/security-headers.js");
      process.env.CF_WEB_ANALYTICS_TOKEN = RUM_TOKEN;
      const app = express();
      app.use(securityHeaders());
      app.get("/x-data", (_q, r) => { r.set("Cache-Control", "public, max-age=60"); r.json({ a: 1 }); });
      app.get("/api/x-page", (_q, r) => { r.set("Cache-Control", "public, max-age=60"); r.type("html").send("<!doctype html><title>t</title>"); });
      const srv = app.listen(0, "127.0.0.1");
      await new Promise((r) => srv.once("listening", r));
      const at = `http://127.0.0.1:${srv.address().port}`;
      const rawLocal = rawAt(at);
      const pair = async (p) => {
        const a = await rawLocal(p, { "cf-ipcountry": "US" });
        const b = await rawLocal(p, { "cf-ipcountry": "US", "if-none-match": a.headers.get("etag") });
        return [a, b];
      };
      const [j200, j304] = await pair("/x-data");
      ok(j200.status === 200 && beacon(j200) && j304.status === 304 && csp(j304) === csp(j200), `a cacheable JSON answer on a page path: its 304 carries its 200's policy (${j304.status}, beacon ${beacon(j304)})`);
      const [h200, h304] = await pair("/api/x-page");
      ok(h200.status === 200 && csp(h200) && beacon(h200) && h304.status === 304 && csp(h304) === csp(h200) && h304.headers.get("x-frame-options") === h200.headers.get("x-frame-options"), `an HTML page under /api: its 304 carries its 200's document headers (${h304.status}, ${h304.headers.get("x-frame-options")})`);
      await new Promise((r) => srv.close(r));
    }
    const { cdnBeaconAllowed, edgeCacheable, withoutBeacon, contentSecurityPolicy } = await import("../src/security-headers.js");
    ok(!cdnBeaconAllowed("/", "SE") && !cdnBeaconAllowed("/", "CH") && cdnBeaconAllowed("/", "US") && !cdnBeaconAllowed("/", "") && !cdnBeaconAllowed("/", "XX") && !cdnBeaconAllowed("/credits/low-balance/off", "US"), "cdnBeaconAllowed (switch on) reads the region and the path; an unknown country is not served");
    // Switch off (unset, or a value that is not a site token): no policy names
    // the beacon, on a cached page, an uncached one, or for any country.
    {
      const { default: express } = await import("express");
      const { securityHeaders } = await import("../src/security-headers.js");
      const app = express();
      app.use(securityHeaders());
      app.get("/cached", (_q, r) => { r.set("Cache-Control", "public, max-age=60"); r.type("html").send("<!doctype html><title>t</title>"); });
      app.get("/uncached", (_q, r) => { r.set("Cache-Control", "no-store"); r.type("html").send("<!doctype html><title>t</title>"); });
      const srv = app.listen(0, "127.0.0.1");
      await new Promise((r) => srv.once("listening", r));
      const at = `http://127.0.0.1:${srv.address().port}`;
      const read = async (p, cc) => { const r = await fetch(`${at}${p}`, { headers: { "cf-ipcountry": cc } }); await r.arrayBuffer(); return r; };
      for (const [label, value] of [["unset", undefined], ["malformed", "not-a-token"], ["too long", "a".repeat(80)], ["with markup", '0123456789abcdef0123456789abcdef"><script>']]) {
        if (value === undefined) delete process.env.CF_WEB_ANALYTICS_TOKEN; else process.env.CF_WEB_ANALYTICS_TOKEN = value;
        for (const p of ["/cached", "/uncached"]) {
          const r = await read(p, "US");
          ok(r.status === 200 && csp(r) && !beacon(r), `switch ${label}: ${p}, US: no beacon host (${label === "unset" ? "control state" : "a malformed token is off"})`);
        }
        ok(!cdnBeaconAllowed("/", "US"), `switch ${label}: cdnBeaconAllowed is false`);
      }
      process.env.CF_WEB_ANALYTICS_TOKEN = RUM_TOKEN;
      const on = await read("/uncached", "US");
      ok(beacon(on), "control: the same in-process app names the beacon once a site token is set");
      delete process.env.CF_WEB_ANALYTICS_TOKEN;
      await new Promise((r) => srv.close(r));
    }
    const head = (h) => ({ getHeader: (n) => h[n] });
    ok(edgeCacheable(head({ "cache-control": "public, max-age=300" })) && edgeCacheable(head({})) && !edgeCacheable(head({ "cache-control": "no-store" })) && !edgeCacheable(head({ "cache-control": "private, max-age=0" }))
      && !edgeCacheable(head({ "cache-control": "public", "cdn-cache-control": "no-store" })) && !edgeCacheable(head({}), [200, { "Cache-Control": "no-store" }]), "edgeCacheable: public or unset is cacheable; no-store or private (in either header, or in writeHead's own headers) is not");
    ok([false, true].every((a) => withoutBeacon(contentSecurityPolicy({ analytics: a })) === contentSecurityPolicy({ analytics: a, rum: false })), "withoutBeacon takes out exactly the beacon's two hosts");
  }

  // F10: the retired waitlist page serves no form at all (a 301 to /tollbooth),
  // so no page can build a GitHub issue URL with lead PII.
  const wlRes = await fetch(`${base}/tollbooth/waitlist`, { redirect: "manual" });
  ok(wlRes.status === 301 && /\/tollbooth$/.test(wlRes.headers.get("location") || ""), `retired waitlist page redirects to /tollbooth (got ${wlRes.status})`);

  console.log(`\n${pass} passed, ${fail} failed`);
  done(fail ? 1 : 0);
})().catch((e) => { console.error(e); done(1); });
