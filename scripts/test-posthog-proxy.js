// PostHog analytics-proxy abuse controls (audit R-17). The public /e/* proxy
// forwards to two FIXED posthog hosts (no SSRF), but was otherwise open. This
// boots a real server with a tiny per-IP cap and asserts the outer gate:
//   - disallowed methods are refused (405) before any upstream fetch;
//   - only the paths the analytics library asks for are relayed (404 for any
//     other, before an upstream call), every answer carries nosniff, and an
//     upstream page (text/html) is never relayed;
//   - a burst from one IP is rate-limited (429) — the gate runs ahead of the
//     upstream call, so a flood can't pump our PostHog quota/bandwidth.
// Every live request here is refused before the upstream call, so the test
// sends nothing off the machine.
// (The response-size cap is a straight-line code guard; not exercised here
// because it needs a controllable oversized upstream.)
//
//   node scripts/test-posthog-proxy.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { posthogProxyPathAllowed, posthogProxyTypeAllowed, POSTHOG_LIBRARY_PATHS, noteRefusedPosthogPath, _resetRefusedPosthogPathsForTest } from "../src/posthog-proxy.js";
import { serverSource } from "./lib/server-source.js";
import { waitUntil } from "./lib/wait-until.js";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CAP = 16;
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

// The path and type allowlists (src/posthog-proxy.js), offline.
{
  // The loader asks for <api_host>/static/array.js; keep that working.
  const loader = readFileSync(join(ROOT, "assets/js/posthog-loader.js"), "utf8");
  ok(/api_host\+"\/static\/array\.js"/.test(loader) && posthogProxyPathAllowed("static/array.js"), "the loader's static/array.js is relayed");
  for (const p of ["static/web-vitals.js", "static/lazy/recorder.js", "array/phc_abc123/config.js", "array/phc_abc123/config", "e/", "e", "i/v0/e/", "batch/", "flags/", "decide/", "s/"]) {
    ok(posthogProxyPathAllowed(p), `relayed: ${p}`);
  }
  for (const p of ["", "anything", "static/x.html", "static/../x.js", "static//x.js", "static/.hidden.js", "api/projects/", "array/abc/other", "e/x", "static/x.js?y", "admin/",
    "api/surveys/x", "api/feature_flag/", "site_app/1/2", "site_app/1/2/3/4", "static/index.html", "wp-login.php", "e/../admin", "decide/x"]) {
    ok(!posthogProxyPathAllowed(p), `refused: ${JSON.stringify(p)}`);
  }
  // A path that names a project token is relayed for the site's own token only.
  for (const [p, tok, want] of [["array/phc_site/config", "phc_site", true], ["array/phc_site/config.js", "phc_site", true], ["site_app/12/phc_site/1a2b3c/", "phc_site", true],
    ["array/phc_other/config", "phc_site", false], ["array/phc_other/config.js", "phc_site", false], ["site_app/12/phc_other/1a2b3c/", "phc_site", false], ["site_app/phc_site/phc_other/phc_site/", "phc_site", false],
    ["array/phc_sit/config", "phc_site", false], ["array/phc_site2/config", "phc_site", false], ["array/PHC_SITE/config", "phc_site", false],
    ["array/phc_any/config", "", false], ["site_app/1/phc_any/abc/", "", false], ["array/phc_any/config", null, false],
    ["static/array.js", "phc_site", true], ["e/", "phc_site", true], ["flags/", "", true], ["api/surveys/", "phc_site", true]]) {
    ok(posthogProxyPathAllowed(p, tok) === want, `${want ? "relayed" : "refused"} for site token ${JSON.stringify(tok)}: ${p}`);
  }
  // Every path the library asks for, by feature (src/posthog-proxy.js), is relayed.
  ok(POSTHOG_LIBRARY_PATHS.length >= 25, `the library path list is enumerated (${POSTHOG_LIBRARY_PATHS.length} paths)`);
  const dropped = POSTHOG_LIBRARY_PATHS.filter((r) => !posthogProxyPathAllowed(r.path));
  ok(dropped.length === 0, `every enumerated library path is relayed (dropped: ${dropped.map((r) => r.path).join(", ") || "none"})`);
  const usedDropped = POSTHOG_LIBRARY_PATHS.filter((r) => r.used && !posthogProxyPathAllowed(r.path));
  ok(usedDropped.length === 0 && POSTHOG_LIBRARY_PATHS.filter((r) => r.used).length >= 12, "every path the configured features use is relayed");
  for (const p of ["api/surveys/", "api/early_access_features/", "api/web_experiments/", "site_app/12/phc_abc/1a2b3c/", "static/exception-autocapture.js", "static/dead-clicks-autocapture.js", "static/surveys.js", "static/recorder.js"]) {
    ok(posthogProxyPathAllowed(p), `relayed: ${p}`);
  }
  // The "used" marks follow the site's own config: if the snippet turns a
  // feature on or off, the list (and this test) is reviewed with it.
  const chrome = readFileSync(join(ROOT, "src/ledger-chrome.js"), "utf8");
  const snippet = chrome.slice(chrome.indexOf("function posthogSnippet("), chrome.indexOf("function posthogSnippet(") + 1600);
  ok(/disable_session_recording: true/.test(snippet) && /disable_surveys: true/.test(snippet) && /autocapture: false/.test(snippet) && /web_vitals: true/.test(snippet) && /api_host: `\$\{baseUrl\}\/e`/.test(snippet), "the snippet config is the one the library path list is marked against");
  // A refused path a same-origin page asked for is logged once; other callers are not.
  _resetRefusedPosthogPathsForTest();
  const lines = [];
  ok(noteRefusedPosthogPath("i/v9/new", "same-origin", (l) => lines.push(l)) !== null && lines.length === 1 && lines[0].includes("/e/i/v9/new"), "a refused same-origin library path is logged");
  noteRefusedPosthogPath("i/v9/new", "same-origin", (l) => lines.push(l));
  noteRefusedPosthogPath("wp-login.php", "none", (l) => lines.push(l));
  noteRefusedPosthogPath("wp-login.php", undefined, (l) => lines.push(l));
  ok(lines.length === 1, "...once per path, and never for a caller that is not a same-origin page");
  for (let i = 0; i < 100; i++) noteRefusedPosthogPath(`p${i}`, "same-origin", (l) => lines.push(l));
  ok(lines.length <= 32, `the log is bounded per process (${lines.length} lines)`);
  // A full set starts again the next day: made-up paths never silence a real one for good.
  {
    _resetRefusedPosthogPathsForTest();
    const t0 = 1_000_000_000_000, day = [];
    for (let i = 0; i < 40; i++) noteRefusedPosthogPath(`fill${i}`, "same-origin", (l) => day.push(l), t0);
    const sameDay = noteRefusedPosthogPath("i/v10/real", "same-origin", (l) => day.push(l), t0 + 3_600_000);
    const nextDay = noteRefusedPosthogPath("i/v10/real", "same-origin", (l) => day.push(l), t0 + 86_400_000);
    ok(day.length === 33 && sameDay === null && typeof nextDay === "string" && nextDay.includes("/e/i/v10/real"), `a full refused-path set holds for the day and frees the next (${day.length} lines)`);
  }
  _resetRefusedPosthogPathsForTest();
  const ctl = noteRefusedPosthogPath("x\ny\u001b[2J", "same-origin", () => {});
  ok(typeof ctl === "string" && !/[\x00-\x1f]/.test(ctl), "a logged path carries no control characters");
  _resetRefusedPosthogPathsForTest();
  ok(posthogProxyTypeAllowed("application/javascript") && posthogProxyTypeAllowed("application/json; charset=utf-8") && posthogProxyTypeAllowed("text/plain") && posthogProxyTypeAllowed(null), "scripts, JSON, text and an absent type are relayed");
  ok(!posthogProxyTypeAllowed("text/html; charset=utf-8") && !posthogProxyTypeAllowed("TEXT/HTML") && !posthogProxyTypeAllowed("application/xhtml+xml") && !posthogProxyTypeAllowed("image/svg+xml") && !posthogProxyTypeAllowed("text/xml"), "an upstream page is never relayed");
  const src = serverSource();
  const route = src.slice(src.indexOf("app.all(/^\\/e\\/(.*)$/"), src.indexOf("app.all(/^\\/e\\/(.*)$/") + 4000);
  const at = (s) => route.indexOf(s);
  ok(at("posthogProxyPathAllowed(") > 0 && at("posthogProxyPathAllowed(") < at("await fetch(upstream"), "the path check runs before the upstream call");
  ok(/posthogProxyPathAllowed\(req\.params\[0\] \|\| "", process\.env\.POSTHOG_API_KEY \|\| ""\)/.test(route), "the route gives the path check the site's own token");
  ok(at("posthogProxyTypeAllowed(") > at("await fetch(upstream") && at("posthogProxyTypeAllowed(") < at("res.status(up.status)"), "the type check runs before any upstream byte or status is relayed");
}

// On port 0, the port read back from the child's own listening line
// (bootServer, which passes this environment on): a fixed port is answered by
// whatever else already holds it.
const srv = await bootServer({ stores: false, readyPath: null, unset: ["X402_ECONOMY_DB"], env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", POSTHOG_PROXY_MAX_PER_MIN: String(CAP), POSTHOG_API_KEY: "phc_thissitestoken", POSTHOG_FORCE: "" } });
const proc = srv.child;
const PORT = srv.port;
const log = { join: () => srv.log() };
const exitedNow = () => !!srv.exited();
const status = async (path, opts) => (await fetch(`http://127.0.0.1:${PORT}${path}`, opts)).status;

try {
  let up = false;
  await waitUntil(async () => {
    if (exitedNow()) return true;
    try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) { up = true; return true; } } catch { /* booting */ }
    return false;
  }, { deadlineMs: 120_000, stepMs: 500 });
  ok(up, `server booted inside the 120 s deadline${up ? "" : `; tail:\n${log.join("").slice(-1200)}`}`);
  if (up) {
    // Disallowed method is refused before any upstream fetch.
    ok((await status("/e/anything", { method: "DELETE" })) === 405, "disallowed method (DELETE) → 405");
    ok((await status("/e/anything", { method: "PUT" })) === 405, "disallowed method (PUT) → 405");

    // Only the paths the analytics library uses are relayed; every other path
    // is a 404 before any upstream call, and every answer carries nosniff.
    for (const p of ["/e/anything", "/e/static/page.html", "/e/static/%2e%2e/x.js", "/e/api/projects/", "/e/static/", "/e/array/abc/other", "/e/array/phc_anotherproject/config", "/e/array/phc_anotherproject/config.js", "/e/site_app/1/phc_anotherproject/abc123/"]) {
      const r = await fetch(`http://127.0.0.1:${PORT}${p}`);
      ok(r.status === 404, `a path the library never asks for is refused: ${p} → ${r.status}`);
      ok(r.headers.get("x-content-type-options") === "nosniff", `...with nosniff (${p})`);
    }
    // The route logs a refused path that a same-origin page asked for.
    const so = await fetch(`http://127.0.0.1:${PORT}/e/i/v9/library-probe`, { headers: { "sec-fetch-site": "same-origin" } });
    await new Promise((r) => setTimeout(r, 100));
    ok(so.status === 404 && log.join("").includes("refused a same-origin library path not on the allowlist: /e/i/v9/library-probe"), "the route logs a refused same-origin library path");
    const m = await fetch(`http://127.0.0.1:${PORT}/e/anything`, { method: "DELETE" });
    ok(m.headers.get("x-content-type-options") === "nosniff", "a refused method also carries nosniff");

    // Burst past the per-IP cap is rate-limited (429). Allowed method, so the
    // 429 comes from the outer gate, not the method check. The path is one the
    // proxy refuses, so the under-cap requests stop at the 404 and nothing
    // reaches the upstream.
    let saw429 = false;
    for (let i = 0; i < CAP + 6; i++) {
      if ((await status(`/e/not-relayed/?i=${i}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })) === 429) { saw429 = true; break; }
    }
    ok(saw429, "a burst past the per-IP cap is rate-limited (429) before the upstream call");
  }
} finally {
  proc.kill("SIGKILL");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
