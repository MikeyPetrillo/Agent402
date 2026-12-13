// A paid curl example on any page, doc or README is a request its route
// accepts: a paid POST to a slow route carries Prefer: respond-async (or a
// Prefer: wait=N), which the route requires before any payment gate.
//
// Why: test-all.js holds every tool to its own published example, but the
// examples typed into pages are not tool examples, and one shipped that its
// route refuses: /credits showed a paid /v1/research call without the Prefer
// header, which src/slow-sync-window.js answers 400 respond_async_required.
// test-credits-coverage pinned that one page. This reads every curl command in
// the tracked page modules and markdown (src/, docs/, wiki/, the package
// READMEs), resolves its path to a catalog route, and runs each paid one to a
// slow route through the route's own rule (slowSyncWindowMiddleware, mounted
// the way the server mounts it). An unpaid example (the first 402 read) is not
// refused by that rule and passes.
//
//   node scripts/test-page-curl-examples.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serverSource } from "./lib/server-source.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const { asyncProfileOf } = await import("../src/slow-routes.js");
const { slowSyncWindowMiddleware } = await import("../src/slow-sync-window.js");
const { wantsAsync } = await import("../src/async-jobs.js");

// ---- catalog paths -> slug (the kits, then the inline entries of src/server.js) --
const slugOfPath = new Map();
for (const f of readdirSync(join(ROOT, "src", "tools")).filter((f) => f.endsWith(".js") && !/-worker\.js$/.test(f))) {
  let mod;
  try { mod = await import(pathToFileURL(join(ROOT, "src", "tools", f)).href); } catch { continue; }
  for (const v of Object.values(mod)) if (Array.isArray(v)) for (const t of v) {
    if (t && typeof t.route === "string" && typeof t.slug === "string") { const [method, path] = t.route.split(" "); if (method === "POST" && !slugOfPath.has(path)) slugOfPath.set(path, t.slug); }
  }
}
for (const m of serverSource(ROOT).matchAll(/^ {2}"POST (\/[^"\s]+)": \{\n(?:(?! {2}"(?:GET|POST) \/)[\s\S]){0,600}?^ {4}slug: "([a-z0-9-]+)"/gm)) {
  if (!slugOfPath.has(m[1])) slugOfPath.set(m[1], m[2]);
}
const slowPaths = [...slugOfPath].filter(([, slug]) => asyncProfileOf({ slug })?.slow).map(([path, slug]) => ({ path, slug }));

/** The headers a curl command sends, lower-cased names. */
export function curlHeaders(cmd) {
  return Object.fromEntries([...cmd.matchAll(/(?:-H|--header)\s+(["'])([^:"']+):\s*([^"']*)\1/g)].map((m) => [m[2].trim().toLowerCase(), m[3].trim()]));
}
const PAYMENT_HEADERS = ["authorization", "payment-signature", "x-payment"];
export const isPaid = (headers) => PAYMENT_HEADERS.some((h) => Object.hasOwn(headers, h));

/** The route's own verdict on a paid example's headers: { passed, status }. */
export function judge(slug, headers) {
  let status = null, passed = false;
  const mw = slowSyncWindowMiddleware({ asyncRouteOf: () => ({ slug, asyncProfile: asyncProfileOf({ slug }) }), wantsAsync, carriesPaymentAttempt: (r) => PAYMENT_HEADERS.some((h) => !!r.headers[h]), followsJobAnswer: () => false, windowSeconds: 20, log: () => {} });
  const res = { status(c) { status = c; return this; }, set() { return this; }, json() { return this; } };
  mw({ method: "POST", headers: { ...headers } }, res, () => { passed = true; });
  return { passed, status };
}

/** Every curl command in a text, line continuations joined: [{ cmd, line }]. */
export function curlCommands(text) {
  const out = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!/\bcurl\s/.test(lines[i])) continue;
    let cmd = lines[i].slice(lines[i].search(/\bcurl\s/)), j = i;
    while (/\\\s*$/.test(cmd) && j + 1 < lines.length) cmd = cmd.replace(/\\\s*$/, " ") + lines[++j].trim();
    out.push({ cmd, line: i + 1 });
  }
  return out;
}
const pathRe = (p) => new RegExp(`${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-])`);

// ---- controls ------------------------------------------------------------------
{
  const research = slowPaths.find((x) => x.path === "/v1/research");
  ok(!!research && slowPaths.length >= 10, `the catalog read found the slow routes (${slowPaths.length}, /v1/research among them)`);
  const bare = curlCommands('curl -X POST -H "Authorization: Bearer a402_x" -H "content-type: application/json" \\\n  -d \'{"query":"q"}\' https://agent402.tools/v1/research')[0];
  ok(bare && pathRe("/v1/research").test(bare.cmd) && judge("research", curlHeaders(bare.cmd)).status === 400, "control: a planted paid /v1/research example without Prefer is refused 400 by the route's rule");
  const withPrefer = curlCommands('curl -X POST -H "Authorization: Bearer a402_x" -H "Prefer: respond-async" https://agent402.tools/v1/research')[0];
  ok(judge("research", curlHeaders(withPrefer.cmd)).passed, "control: the same example with Prefer: respond-async is accepted");
  ok(!isPaid(curlHeaders("curl -i -X POST https://agent402.tools/v1/research -H 'Content-Type: application/json'")), "control: an unpaid example (the first 402 read) is not judged as paid");
  ok(!pathRe("/v1/research").test("curl https://agent402.tools/v1/research/pro"), "control: a longer path is not read as its prefix");
}

// ---- every curl command in the tracked pages and markdown --------------------------
const SCAN = /^(?:src|docs|wiki|mcp|client|tollbooth|adapters|openclaw)\/.*\.(?:m?js|md)$|^README\.md$/;
const SKIP = /(?:^|\/)(?:node_modules|dist|generated)\/|(?:^|\/)test[^/]*\.m?js$|\.test\.m?js$/;
const files = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter((f) => SCAN.test(f) && !SKIP.test(f));
let judged = 0;
for (const f of files) {
  const text = readFileSync(join(ROOT, f), "utf8");
  if (!text.includes("curl")) continue;
  for (const { cmd, line } of curlCommands(text)) {
    const route = slowPaths.find((x) => pathRe(x.path).test(cmd));
    if (!route) continue;
    const headers = curlHeaders(cmd);
    if (!isPaid(headers)) continue;
    judged++;
    const v = judge(route.slug, headers);
    ok(v.passed && v.status === null, `${f}:${line}: the paid ${route.path} example is accepted by its route (send Prefer: respond-async; got ${v.status ?? "accepted"})`);
  }
}
ok(judged >= 2, `paid examples to slow routes were found and judged (${judged})`);

console.log(`\n${fail ? "FAIL" : "PASS"} - ${pass} passed, ${fail} failed (page curl examples)`);
process.exit(fail ? 1 : 0);
