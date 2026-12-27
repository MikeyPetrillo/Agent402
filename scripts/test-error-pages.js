#!/usr/bin/env node
// The pages nobody plans to see, read on a real local boot (port 0, offline):
//
//   1. A route that fails (scripts/lib/page-throw-preload.js makes /pricing and
//      /api/stats fail on request: thrown, rejected, and after the route set a
//      public cache). A browser gets the site's own error page; a program gets
//      the site's JSON. Both carry a request id, say nothing of the fault (no
//      message, stack, path, host or setting name), and are not cached.
//   2. Empty states: a site search and a seller tool search that match nothing
//      answer the site's own page with a sentence that says so and a way on,
//      and print the query as text, never as markup.
//   3. A page nobody has: the 404 page is the site's own and names no fault.
//
// The slow-load state (a tool page's Run button while its call is in flight)
// needs a browser and is read by scripts/test-cross-browser.js.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { PAGE_THROW_HEADER } from "./lib/page-throw-preload.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0, srv = null;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const TOKEN = randomBytes(16).toString("hex");

// What a fault's text holds and no answer may: this tree's path, a dependency
// path, a stack frame, the error's words, a host, a credential, a setting.
const LEAKS = [ROOT, "node_modules", "ENOENT", "no such file", "state.json", "    at ", "at handler", "db.internal", "page-throw-pw", "postgres:", "STATE_DATABASE_URL", "server.js:", "router.js"];
const leaksIn = (text) => LEAKS.filter((w) => text.includes(w));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const headerText = (r) => [...r.headers].map(([k, v]) => `${k}: ${v}`).join("\n");
const ownPage = (html) => /<nav[\s>]/.test(html) && /<footer[\s>]/.test(html) && /<title>[^<]+<\/title>/.test(html) && /href="\/tools"/.test(html);

try {
  srv = await bootServer({ stores: "error-pages", args: ["--import", "./scripts/lib/page-throw-preload.js"], env: { FREE_MODE: "true", NODE_ENV: "test", STATE_DATABASE_URL: "", REDIS_URL: "", MONITOR_SCHEDULER: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", PAGE_THROW_TOKEN: TOKEN, PAGE_THROW_PATHS: "/pricing,/api/stats" } });
  const get = (path, headers = {}) => fetch(`${srv.url}${path}`, { headers, redirect: "manual" });

  // --- the routes answer as usual without the header (the rig changes nothing else)
  {
    const page = await get("/pricing", { accept: "text/html" });
    const stats = await get("/api/stats");
    ok(page.status === 200 && stats.status === 200, `without the header both routes answer as usual (${page.status}, ${stats.status})`);
    const wrong = await get("/pricing", { accept: "text/html", [PAGE_THROW_HEADER]: "not-the-token" });
    ok(wrong.status === 200, `another value of the header does nothing (${wrong.status})`);
  }

  // --- 1. the error page, for a browser -----------------------------------------
  for (const [mode, label] of [["", "thrown"], [":async", "rejected"], [":cached", "thrown after a public cache was set"]]) {
    const r = await get("/pricing", { accept: "text/html,application/xhtml+xml", [PAGE_THROW_HEADER]: `${TOKEN}${mode}` });
    const html = await r.text();
    const id = r.headers.get("x-request-id") || "";
    ok(r.status === 500 && /text\/html/.test(r.headers.get("content-type") || ""), `page fault (${label}): 500 as HTML (${r.status} ${r.headers.get("content-type")})`);
    ok(ownPage(html) && /<title>Error 500 - Agent402<\/title>/.test(html) && html.includes("Something went wrong. Try again in a moment."), `page fault (${label}): it is the site's own error page (nav, footer, the way back)`);
    ok(UUID.test(id) && html.includes(`Reference: <code>${id}</code>`), `page fault (${label}): the header and the page carry the same request id (${id || "none"})`);
    ok(r.headers.get("cache-control") === "no-store", `page fault (${label}): not cached (${r.headers.get("cache-control")})`);
    ok(/noindex/.test(html.match(/<meta name="robots"[^>]*>/)?.[0] || ""), `page fault (${label}): not indexed`);
    const leaks = leaksIn(`${headerText(r)}\n${html}`);
    ok(leaks.length === 0, `page fault (${label}): nothing of the fault is in the answer${leaks.length ? ` (found ${leaks.join(", ")})` : ""}`);
  }
  // A request id the caller sent is echoed when well formed, and replaced when it is markup.
  {
    const r = await get("/pricing", { accept: "text/html", "x-request-id": "caller-id_1234.5", [PAGE_THROW_HEADER]: TOKEN });
    const html = await r.text();
    ok(r.headers.get("x-request-id") === "caller-id_1234.5" && html.includes("Reference: <code>caller-id_1234.5</code>"), "a well formed request id from the caller is the one shown");
    const bad = await get("/pricing", { accept: "text/html", "x-request-id": "<img src=x onerror=1>", [PAGE_THROW_HEADER]: TOKEN });
    const badHtml = await bad.text();
    ok(UUID.test(bad.headers.get("x-request-id") || "") && !badHtml.includes("onerror=1"), "a request id that is markup is never shown: a fresh one is");
  }

  // --- 1. the same fault, for a program -----------------------------------------
  for (const [path, accept, label] of [["/api/stats", "*/*", "a machine path"], ["/pricing", "application/json", "a page path asked for JSON"]]) {
    for (const mode of ["", ":async", ":cached"]) {
      const r = await get(path, { accept, [PAGE_THROW_HEADER]: `${TOKEN}${mode}` });
      const text = await r.text();
      let j = null; try { j = JSON.parse(text); } catch { /* read below */ }
      const what = `JSON fault (${label}${mode ? `, ${mode.slice(1)}` : ""})`;
      ok(r.status === 500 && /application\/json/.test(r.headers.get("content-type") || "") && j?.ok === false && j?.error === "internal", `${what}: 500 {"ok":false,"error":"internal"} (${r.status} ${text.slice(0, 80)})`);
      ok(UUID.test(r.headers.get("x-request-id") || ""), `${what}: carries a request id`);
      ok(r.headers.get("cache-control") === "no-store", `${what}: not cached (${r.headers.get("cache-control")})`);
      const leaks = leaksIn(`${headerText(r)}\n${text}`);
      ok(leaks.length === 0, `${what}: nothing of the fault is in the answer${leaks.length ? ` (found ${leaks.join(", ")})` : ""}`);
    }
  }
  ok(/\[unhandled-5xx\] GET \/pricing → 500: ENOENT/.test(srv.log()), "the fault is in the server's own log, where the request id finds it");

  // --- 2. empty states ----------------------------------------------------------
  const PROBE = "zzqqxx-nothing-has-this";
  for (const [path, sentence, way] of [
    ["/search", /Nothing matched\s+(?:“|&ldquo;|&#8220;)?zzqqxx-nothing-has-this/, /href="\/tools"|href="\/search\?q=/],
    ["/marketplace/tools", /Nothing matched\s+(?:“|&ldquo;|&#8220;)?zzqqxx-nothing-has-this/, /Clear the filters|href="\/marketplace\/tools"/],
  ]) {
    const r = await get(`${path}?q=${PROBE}`, { accept: "text/html" });
    const html = await r.text();
    const main = html.match(/<main[\s\S]*<\/main>/)?.[0] || html;
    ok(r.status === 200 && ownPage(html), `${path} with no match: 200, the site's own page (${r.status})`);
    ok(sentence.test(main.replace(/<[^>]+>/g, "")) && way.test(main), `${path} with no match: says nothing matched, with a way on`);
    const x = await get(`${path}?q=${encodeURIComponent('"><script>window.__x=1</script><b>zz')}`, { accept: "text/html" });
    const xh = await x.text();
    ok(x.status === 200 && !xh.includes("<script>window.__x=1</script>") && !xh.includes('"><b>zz'), `${path}: a query that is markup is printed as text or left out (${x.status})`);
    ok(leaksIn(html).filter((w) => w !== "router.js").length === 0, `${path} with no match: names no file, stack or setting`);
  }

  // --- 3. a page nobody has -------------------------------------------------------
  {
    const r = await get("/no-such-page-here", { accept: "text/html" });
    const html = await r.text();
    ok(r.status === 404 && ownPage(html) && /<span class="ml-gone-code">404<\/span> Page not found/.test(html) && !html.includes("Reference:"), `an unknown page answers the site's own 404 page (${r.status})`);
    ok(UUID.test(r.headers.get("x-request-id") || "") && leaksIn(html).length === 0, "it carries a request id and names nothing of the server");
  }
} catch (e) {
  ok(false, `unexpected: ${e?.stack || e}`);
} finally {
  if (fail && srv) console.error(`--- server output (tail) ---\n${srv.log().slice(-1500)}`);
  await srv?.stop().catch(() => {});
}
console.log(`\ntest-error-pages: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
