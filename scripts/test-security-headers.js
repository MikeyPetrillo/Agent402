// Exposure-hardening regression (security audit A402-11/12/13). Boots a real
// server and asserts: the Express fingerprint header is gone, a valid RFC 9116
// security.txt is served, /health hides its internal wiring from the public,
// and the /mcp CORS stays wildcard-but-credential-free.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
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
  ok(JSON.stringify(dir(ga, "connect-src").filter((v) => /google/.test(v))) === JSON.stringify(["https://*.google-analytics.com", "https://*.analytics.google.com"]), `CSP: the analytics policy's report hosts are the two documented patterns (${dir(ga, "connect-src").join(" ")})`);
}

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
  env: { ...process.env, FREE_MODE: "true", PORT: "0", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MTA_STS_MX: "mx1.example,mx2.example", GA_MEASUREMENT_ID: "G-TEST1234" },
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
    ok(homeHtml.includes("/js/ga-loader.js") && scriptSrc(homePage) === "'self' https://static.cloudflareinsights.com https://www.googletagmanager.com", `a public page with the GA loader allows its one script host (${scriptSrc(homePage)})`);
    for (const p of ["/r/cs_test_abc", "/m/mr_test", "/credits/thanks", "/credits/low-balance/off?key=ck_x&k=sig", "/credits/account/verify?t=tok", "/notify/stop?t=x&s=y", "/monitors/manage", "/reports/public/rp_test", "/__operator/login", "/__operator"]) {
      const r = await fetch(`${base}${p}`, { redirect: "manual" });
      const body = await r.text();
      const src = scriptSrc(r);
      ok(src === null || src === "'self'", `${p} carries no third-party script host (${r.status}, script-src ${src})`);
      ok(!body.includes("/js/ga-loader.js"), `${p} carries no GA loader`);
    }
  }

  // The CDN's page-speed beacon by region (src/consent-region.js): a visitor
  // the CDN places in the EU, the EEA, the UK or Switzerland (or a country it
  // could not name) gets a page policy that names no beacon host; a visitor
  // elsewhere gets both beacon hosts, and that answer is kept out of the CDN's
  // cache so a cached copy never reaches an ask-first visitor; a request with
  // no country header (no CDN in front) is answered as before; a bearer link
  // names no beacon host from any country.
  {
    const csp = (r) => r.headers.get("content-security-policy") || "";
    const beacon = (r) => /static\.cloudflareinsights\.com/.test(csp(r)) || /cloudflareinsights\.com/.test(csp(r));
    for (const cc of ["DE", "FR", "IE", "GB", "NO", "IS", "LI", "CH", "GI", "JE", "XX", "T1", "de"]) {
      const r = await fetch(`${base}/pricing`, { headers: { "cf-ipcountry": cc } });
      await r.arrayBuffer();
      ok(r.status === 200 && csp(r) && !beacon(r), `${cc}: the page policy names no beacon host (${r.status})`);
    }
    for (const cc of ["US", "CA", "JP"]) {
      const r = await fetch(`${base}/pricing`, { headers: { "cf-ipcountry": cc } });
      await r.arrayBuffer();
      ok(r.status === 200 && beacon(r) && r.headers.get("cdn-cache-control") === "no-store", `control ${cc}: the page policy names the beacon and the answer stays out of the CDN's cache (${r.headers.get("cdn-cache-control")})`);
    }
    {
      const r = await fetch(`${base}/pricing`, { headers: { "cf-ipcountry": "DE" } });
      await r.arrayBuffer();
      ok(!r.headers.get("cdn-cache-control"), "an ask-first visitor's copy, which names no beacon, stays cacheable at the CDN");
      const none = await fetch(`${base}/pricing`);
      await none.arrayBuffer();
      ok(beacon(none) && !none.headers.get("cdn-cache-control"), "control: with no country header (no CDN in front) the page is answered as before");
      const asset = await fetch(`${base}/js/ga-loader.js`, { headers: { "cf-ipcountry": "US" } });
      await asset.arrayBuffer();
      ok(asset.status === 200 && !asset.headers.get("cdn-cache-control"), "control: a script asset stays cacheable at the CDN whatever the country");
    }
    for (const p of ["/credits/low-balance/off?key=ck_x&k=sig", "/credits/account/verify?t=tok", "/notify/stop?t=x&s=y", "/followups/stop?id=x&k=y", "/r/cs_test_abc", "/__operator/login"]) {
      const r = await fetch(`${base}${p}`, { headers: { "cf-ipcountry": "US" }, redirect: "manual" });
      await r.arrayBuffer();
      ok(!beacon(r), `${p}: a bearer link names no beacon host for a US visitor either (${r.status})`);
    }
    const { cdnBeaconAllowed } = await import("../src/security-headers.js");
    ok(!cdnBeaconAllowed("/", "SE") && !cdnBeaconAllowed("/", "CH") && cdnBeaconAllowed("/", "US") && cdnBeaconAllowed("/", "") && !cdnBeaconAllowed("/credits/low-balance/off", "US"), "cdnBeaconAllowed reads the region and the path");
  }

  // F10: the retired waitlist page serves no form at all (a 301 to /tollbooth),
  // so no page can build a GitHub issue URL with lead PII.
  const wlRes = await fetch(`${base}/tollbooth/waitlist`, { redirect: "manual" });
  ok(wlRes.status === 301 && /\/tollbooth$/.test(wlRes.headers.get("location") || ""), `retired waitlist page redirects to /tollbooth (got ${wlRes.status})`);

  console.log(`\n${pass} passed, ${fail} failed`);
  done(fail ? 1 : 0);
})().catch((e) => { console.error(e); done(1); });
