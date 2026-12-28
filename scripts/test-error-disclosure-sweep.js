#!/usr/bin/env node
// No error answer discloses how this server is built or where it runs.
//
// Two port-0 boots, every socket kept on loopback (scripts/lib/paid-wires-preload.js)
// and every name lookup refused (scripts/lib/disclosure-throw-preload.js):
//
//   1. FREE_MODE: unknown routes (several methods and path shapes), and every
//      catalog route with a malformed JSON body, an oversized body, a body
//      under a content type the route does not read, and query values that do
//      not decode or nest; the hash tool's digest made to throw what a real
//      fault throws (this tree's path, a dependency's file and version, a
//      private network host, a SQL statement, a stack); the same through the
//      hosted connector.
//   2. PAID mode with stub facilitators and a stub model upstream
//      (scripts/lib/paid-wires-rig.js): every catalog route unpaid, and with a
//      malformed PAYMENT-SIGNATURE, X-PAYMENT, Authorization: Payment and
//      credits key; a paid model call whose upstream answers a stack trace,
//      an HTML error page and a JSON error that quotes a stack; a settle whose
//      facilitator answers a stack trace; a paid call whose handler throws.
//
//   3. In both boots, EVERY route the app registered (read from its own
//      router through the preload, scripts/lib/app-routes.js, the walk
//      src/operator-routes.js makes) that is neither a catalog route (above)
//      nor an operator route (token-authed; scripts/test-operator-routes-refuse.js):
//      undecodable and quoted query values, HEAD, a malformed JSON body,
//      another content type, a Basic and an oversized Authorization header,
//      and on the JSON-RPC routes valid JSON that is not a valid call (no
//      method, an unknown method, a batch, a call with no tool). A path
//      parameter is filled with an unknown id; a route whose path is a
//      pattern is driven through the sample PATTERN_SAMPLES names for it, and
//      a pattern with none, or a router mounted where its routes cannot be
//      read, fails the run, so a new route is driven with no list to keep.
//      The paid boot has the connector sign-in, credits sales and wallet
//      sessions on, so their routes are in the table.
//
// Every answer, body and headers (a PAYMENT-REQUIRED or PAYMENT-RESPONSE
// header decoded too), is read for: a stack frame; a filesystem path (this
// tree's root, a file URL, node_modules, an absolute path under a system
// root); a dependency's name with a version (the names package.json lists); an
// internal host name (*.internal), a unique-local or link-local IPv6 address,
// a shared-address-space (100.64.0.0/10) address with a port, a data store's
// connection URL, or a loopback address with a port other than the bound one
// (a stub's port included); a SQL statement or a database
// driver's wording; a setting's name (the variables src/ reads,
// scripts/lib/env-reads.js). A SQL text, a setting name or a name@version the
// published documents carry word for word (/api/pricing, /openapi-full.json,
// /llms.txt, /api/skill-packs.json, and a page a route serves to a plain GET)
// is published, not disclosed. X-Powered-By is never sent.
//
// Bounded: each request has a 15 s limit, at most CONCURRENCY run at once, and
// the run stops at RUN_LIMIT_MS whatever is left (a stop is a failure).
//
//   node scripts/test-error-disclosure-sweep.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/credits-guards-table.js"; // a credits guard table, so the paid boot sells credits and its routes are in the table
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import { scanTree } from "./lib/env-reads.js";
import { faultAnswerText, holdsInternalDetail, FAULT_TEXT, FAULT_TEXT_SCAN_MAX } from "../src/tools/redact.js";
import { URL_INPUT_MAX_CHARS } from "../src/url-input-cap.js";
import { leastOurs, bound } from "./lib/ours-clock.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STARTED = Date.now();
const RUN_LIMIT_MS = 240_000;
const REQUEST_LIMIT_MS = 15_000;
const CONCURRENCY = 12;
const PRELOADS = ["--import", "./scripts/lib/paid-wires-preload.js", "--import", "./scripts/lib/disclosure-throw-preload.js"];
const THROW_MARKS = ["THROW-FS", "THROW-DEP", "THROW-NET", "THROW-SQL", "THROW-STACK", "THROW-URL", "THROW-V6", "THROW-CGNAT"];
// The route table's key (scripts/lib/disclosure-throw-preload.js): this run's own.
const ROUTES_TOKEN = randomBytes(24).toString("hex");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- what counts as a disclosure ------------------------------------------
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const DEP_NAMES = [...new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.optionalDependencies || {}), "node"])];
const config = JSON.parse(readFileSync(join(ROOT, "docs", "configuration.json"), "utf8"));
const notEnv = new Set(Object.keys(config.notEnv || {}));
const ENV_NAMES = new Set([...scanTree(join(ROOT, "src"), ROOT).vars].filter(([n, v]) => v.kind === "read" && !notEnv.has(n)).map(([n]) => n));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const DEP_RES = DEP_NAMES.map((n) => [n, new RegExp(`(?<![\\w@/.-])${esc(n)}(?:@|/|\\s)v?\\d+\\.\\d+(?:\\.\\d+)?`)]);
const SYSTEM_PATH = /(?<![\w.:/~%-])\/(?:app|Users|home|private|tmp|var|opt|usr|srv|root|workspace|mnt|etc|proc|runner)\/[\w.@+-]/g;
const STACK_FRAME = /\bat\s+(?:[^\s()]+\s+)?\(?(?:file:\/\/|node:|\/)[^\s()]*:\d+:\d+\)?/;
const SQL = /\bSELECT\b[^\n"]{0,200}?\bFROM\b|\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b|\bCREATE\s+(?:TABLE|INDEX)\b|syntax error at or near|relation "[^"]*" does not exist|duplicate key value violates|\bSQLITE_[A-Z]+\b/g;
// A loopback or unspecified address followed by a port number.
const LOOPBACK_WITH_PORT_RE = /(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):(\d{1,5})/g;
const INTERNAL_HOST = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.internal\b/i;
const PRIVATE_V6 = /(?<![\w:.])(?:f[cd][0-9a-f]{2}|fe[89a-f][0-9a-f]):[0-9a-f]{0,4}:[0-9a-f:]*/i;
const SHARED_V4_WITH_PORT = /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}:\d{1,5}\b/;
const STORE_URL = /\b(?:rediss?|postgres(?:ql)?|mongodb(?:\+srv)?|amqps?|mysql):\/\/[^\s"'<>]*/i;
const SETTING = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;

let PUBLISHED = "";
// Published word for word, as sent or as a query string carries it (a route's
// example call, encoded into its GET alternate).
const published = (m) => { if (PUBLISHED.includes(m)) return true; try { return PUBLISHED.includes(decodeURIComponent(m.replace(/\+/g, " "))); } catch { return false; } };
// A free-mode server names its own mode to its own operator (a self-hosted
// build: production never runs free; FREE_MODE_IDENTITY_NOTE, src/payer.js).
const FREE_MODE_OWN = new Set(["FREE_MODE"]);
/** Every disclosure in `text`, as short labels. `ports`: { bound, stubs: [] }. */
function findings(text, ports) {
  const s = String(text || "");
  if (!s) return [];
  const out = [];
  if (s.includes(ROOT)) out.push("this tree's path");
  if (/file:\/\/\/[\w.@~%-]/i.test(s)) out.push("a file URL");
  if (/node_modules/.test(s)) out.push("node_modules");
  // A path a published example carries (a pack's sample upload path) is documentation.
  for (const m of s.matchAll(SYSTEM_PATH)) { const tok = /^[^\s'"`)<>\\]*/.exec(s.slice(m.index))[0]; if (!published(tok)) { out.push(`a filesystem path (${tok.slice(0, 60)})`); break; } }
  const sf = STACK_FRAME.exec(s); if (sf) out.push(`a stack frame (${sf[0].slice(0, 60)})`);
  if (/node:internal\//.test(s)) out.push("a runtime-internal frame");
  for (const [n, re] of DEP_RES) { const m = re.exec(s); if (m && !published(m[0])) out.push(`a dependency version (${m[0]})`); }
  const ih = INTERNAL_HOST.exec(s); if (ih) out.push(`an internal host (${ih[0]})`);
  const v6 = PRIVATE_V6.exec(s); if (v6 && !published(v6[0])) out.push(`a private IPv6 address (${v6[0].slice(0, 40)})`);
  const cg = SHARED_V4_WITH_PORT.exec(s); if (cg) out.push(`a shared-address-space address (${cg[0]})`);
  const su = STORE_URL.exec(s); if (su && !published(su[0])) out.push(`a data store URL (${su[0].slice(0, 12)})`);
  for (const m of s.matchAll(LOOPBACK_WITH_PORT_RE)) if (Number(m[1]) !== ports.bound && !published(m[0])) out.push(`a loopback port (${m[0]})`);
  for (const p of ports.stubs) if (new RegExp(`[:/]${p}(?!\\d)`).test(s)) out.push(`a stub's port (${p})`);
  for (const m of s.matchAll(SQL)) if (!published(m[0])) out.push(`SQL (${m[0].slice(0, 50)})`);
  for (const m of s.matchAll(SETTING)) if (ENV_NAMES.has(m[0]) && !published(m[0]) && !(ports.freeMode && FREE_MODE_OWN.has(m[0]))) out.push(`a setting name (${m[0]})`);
  return [...new Set(out)];
}

const b64json = (v) => { try { return Buffer.from(String(v), "base64").toString("utf8"); } catch { return ""; } };
/** One answer's text to read: the body, every header, the payment headers decoded. */
function answerText(res, body) {
  const parts = [body];
  for (const [k, v] of res.headers) {
    parts.push(`${k}: ${v}`);
    if (k === "payment-required" || k === "payment-response" || k === "x-payment-response") parts.push(b64json(v));
  }
  return parts.join("\n");
}

// ---- a bounded request pool -----------------------------------------------
const problems = []; // { where, what }
let sent = 0, unanswered = 0, poweredBy = 0, overRun = false;
const statuses = {};
async function hit(base, ports, where, path, init = {}) {
  if (Date.now() - STARTED > RUN_LIMIT_MS) { overRun = true; return null; }
  sent++;
  let res, body;
  try {
    res = await fetch(`${base}${path}`, { redirect: "manual", ...init, signal: AbortSignal.timeout(REQUEST_LIMIT_MS) });
    body = await res.text();
  } catch { unanswered++; return null; }
  const sk = `${where.split(" ")[0]} ${res.status}`;
  statuses[sk] = (statuses[sk] || 0) + 1;
  if (res.status === 429 && process.env.DISCLOSURE_DEBUG) console.log("429", where);
  if (res.headers.has("x-powered-by")) { poweredBy++; problems.push({ where, what: ["X-Powered-By"] }); }
  const f = findings(answerText(res, body), ports);
  if (f.length) problems.push({ where: `${where} -> ${res.status}`, what: f, body: body.slice(0, 300) });
  return { status: res.status, body, headers: res.headers };
}
async function pool(jobs) {
  let i = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => { while (i < jobs.length) { const j = jobs[i++]; await j(); } }));
}
const report = (label, before) => {
  const mine = problems.slice(before);
  for (const p of mine.slice(0, 12)) console.error(`  ${p.where}: ${p.what.join("; ")}${p.body ? `\n    ${p.body.replace(/\n/g, "\\n")}` : ""}`);
  ok(mine.length === 0, `${label}: no answer discloses a path, frame, dependency version, internal host, SQL or setting name (${mine.length} found)`);
};

const JSON_H = { "content-type": "application/json" };
const BIG = JSON.stringify({ text: "x".repeat(150 * 1024), url: "y".repeat(2048) });
const BAD_QUERY = "?url=%ZZ&text=%E0%A4%A&x[a][b][c][d][e][f]=1&limit=-1e309&count=NaN&__proto__[admin]=1&constructor[prototype][x]=1&q=%00%FF&n=" + "9".repeat(400);
const UNKNOWN = [
  ["GET", "/api/no-such-tool"], ["POST", "/api/no-such-tool"], ["PUT", "/api/hash"], ["DELETE", "/api/memory"],
  ["GET", "/no/such/page"], ["GET", "/api/%c0%ae%c0%ae/%c0%ae%c0%ae/etc/passwd"], ["GET", "/..%2f..%2f..%2fetc%2fpasswd"],
  ["GET", `/api/${"a".repeat(6000)}`], ["GET", "/api/%"], ["GET", "/v1/no-such-tier"], ["POST", "/v1/chat/completions/x"],
  ["GET", "/__operator/no-such"], ["GET", "/tools/%ff%fe"], ["OPTIONS", "/api/hash"], ["GET", "/.env"], ["GET", "/node_modules/x/package.json"],
];

// ---- every registered route ---------------------------------------------------
// A route whose path is a RegExp is requested through one URL it matches;
// each pattern the app registers needs a sample here (a new one fails the run
// until it has one).
const PATTERN_SAMPLES = {
  "^\\/api\\/convert-[a-z0-9-]+-to-[a-z0-9-]+$": "/api/convert-zz-to-yy",
  "^\\/api\\/convert\\/[a-z0-9-]+-to-[a-z0-9-]+$": "/api/convert/zz-to-yy",
  "^\\/docs\\/[^/]+$": "/docs/zz-unknown",
  "^\\/e\\/(.*)$": "/e/zz-unknown",
  "^\\/marketplace\\/seller\\/(.+)$": "/marketplace/seller/zz-unknown.example",
  "^\\/tools\\/([a-z0-9-]+)\\.md$": "/tools/zz-unknown.md",
  "^\\/tools\\/convert-[a-z0-9-]+-to-[a-z0-9-]+$": "/tools/convert-zz-to-yy",
};
// Not driven here, each with its reason.
const OPERATOR_PREFIX = "/__operator"; // token-authed: scripts/test-operator-routes-refuse.js calls each without the token
const ALL_METHODS_AT = 20; // a route registered for this many methods or more is app.all
const fillPath = (path) => path.replace(/:[A-Za-z_][A-Za-z0-9_]*/g, "zz0unknown0").replace(/\*[A-Za-z_][A-Za-z0-9_]*/g, "zz/unknown").replace(/[{}]/g, "");
const BASIC = `Basic ${Buffer.from("admin:' OR '1'='1").toString("base64")}`;
const LONG_AUTH = `Bearer ${"A".repeat(8000)}`;
const QUOTE_QUERY = "?q='&id=%27%22%3E%3C&url='%20OR%201=1";
const RPC_BODIES = [
  ["no method", { jsonrpc: "2.0", id: 1 }],
  ["unknown method", { jsonrpc: "2.0", id: 1, method: "no/such-method", params: {} }],
  ["a batch", [{ jsonrpc: "2.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 2, method: "no/such" }, 7]],
  ["a call with no tool", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { arguments: { x: "'" } } }],
  ["params not an object", { jsonrpc: "2.0", id: 1, method: "initialize", params: "'" }],
];
/** The app's route table, read through the preload. */
async function routeTable(base) {
  const r = await fetch(`${base}/__disclosure-sweep/routes`, { headers: { "x-disclosure-routes": ROUTES_TOKEN } });
  return r.status === 200 ? r.json() : null;
}
/**
 * Every route in the table that is not a catalog route or an operator route,
 * sent the malformed-request corpus. Returns { routes, requests, missingSamples }.
 */
async function sweepAllRoutes(base, ports, mode, table, catalogKeys) {
  const byPath = new Map();
  for (const { method, path } of table.routes) {
    if (!byPath.has(path)) byPath.set(path, new Set());
    byPath.get(path).add(method);
  }
  const patterns = new Map();
  for (const { method, source } of table.patterns) {
    if (!patterns.has(source)) patterns.set(source, new Set());
    patterns.get(source).add(method);
  }
  const missingSamples = [...patterns.keys()].filter((src) => !PATTERN_SAMPLES[src] || !new RegExp(src).test(PATTERN_SAMPLES[src]));
  const targets = [];
  for (const [path, methods] of byPath) {
    if (path === OPERATOR_PREFIX || path.startsWith(`${OPERATOR_PREFIX}/`)) continue;
    const own = [...methods].filter((m) => !catalogKeys.has(`${m} ${path}`));
    if (!own.length) continue;
    targets.push({ path, url: fillPath(path), methods: own.length >= ALL_METHODS_AT ? ["GET", "POST", "PUT"] : own });
  }
  for (const [src, methods] of patterns) if (PATTERN_SAMPLES[src]) targets.push({ path: src, url: PATTERN_SAMPLES[src], methods: methods.size >= ALL_METHODS_AT ? ["GET", "POST", "PUT"] : [...methods] });
  // A page a route serves as it stands (a 200 HTML, markdown or text answer
  // to a plain GET) is published documentation like /llms.txt: a setting
  // name, a name@version or a loopback example it prints word for word is
  // published, not disclosed. A stack frame, this tree's path or node_modules
  // is never published, wherever it appears.
  await pool(targets.filter((t) => t.methods.includes("GET")).map((t) => async () => {
    try {
      const r = await fetch(`${base}${t.url}`, { redirect: "manual", signal: AbortSignal.timeout(REQUEST_LIMIT_MS) });
      const body = await r.text();
      if (r.status === 200 && /^text\/(?:html|markdown|plain)/.test(r.headers.get("content-type") || "")) PUBLISHED += `\n${body}`;
    } catch { /* read with the corpus below */ }
  }));
  const jobs = [];
  for (const t of targets) {
    for (const method of t.methods) {
      const where = `${mode} route ${method} ${t.path.slice(0, 80)}`;
      const hasBody = !["GET", "HEAD", "OPTIONS"].includes(method);
      const body = hasBody ? { body: "{}" } : {};
      jobs.push(() => hit(base, ports, `${where} bad query`, `${t.url}${BAD_QUERY}`, { method, headers: JSON_H, ...body }));
      jobs.push(() => hit(base, ports, `${where} quoted query`, `${t.url}${QUOTE_QUERY}`, { method, headers: { accept: "application/json" }, ...body }));
      jobs.push(() => hit(base, ports, `${where} Basic auth`, t.url, { method, headers: { ...JSON_H, authorization: BASIC }, ...body }));
      jobs.push(() => hit(base, ports, `${where} oversized auth`, t.url, { method, headers: { ...JSON_H, authorization: LONG_AUTH }, ...body }));
      if (method === "GET") jobs.push(() => hit(base, ports, `${where} HEAD`, `${t.url}${QUOTE_QUERY}`, { method: "HEAD" }));
      if (!hasBody) continue;
      jobs.push(() => hit(base, ports, `${where} malformed JSON`, t.url, { method, headers: JSON_H, body: '{"text": "a", "url": ' }));
      jobs.push(() => hit(base, ports, `${where} text/plain`, t.url, { method, headers: { "content-type": "text/plain" }, body: "text=hello&url='" }));
      if (method === "POST" && /^\/mcp(?:\/|$)/.test(t.url)) {
        for (const [label, rpc] of RPC_BODIES) jobs.push(() => hit(base, ports, `${where} JSON-RPC ${label}`, t.url, { method, headers: { ...JSON_H, accept: "application/json, text/event-stream" }, body: JSON.stringify(rpc) }));
      }
    }
  }
  await pool(jobs);
  return { routes: targets.length, requests: jobs.length, missingSamples, paths: new Set(targets.map((t) => t.path)) };
}

// ---- 0. the rule a 5xx answer's text meets (src/tools/redact.js) ------------
// A fault's own words that hold internal detail are answered as FAULT_TEXT;
// our own 5xx wording and an upstream's relayed reason are answered unchanged.
for (const [text, kept, why] of [
  ["The upstream timed out after 30 s; retry in a minute.", true, "our own 5xx wording"],
  ["upstream answered 503 for https://api.example.test/v1/items/7?x=1", true, "an outside URL with its path"],
  ["Use POST /api/route with {task} instead; /api/find lists the tools.", true, "a route hint"],
  ["model openai/gpt-5-nano is not served here", true, "a model id with a slash"],
  [`ENOENT: no such file or directory, open '${join(ROOT, "data", "x.json")}'`, false, "this tree's path"],
  ["Cannot find module '/app/node_modules/x/index.js'", false, "a package path"],
  ["boom\n    at fn (file:///app/src/x.js:1:2)", false, "a stack frame"],
  ["connect ECONNREFUSED 10.0.3.7:6379", false, "a private address and port"],
  [`getaddrinfo ENOTFOUND ${["redis", "railway", "internal"].join(".")}`, false, "an internal host"],
  ['relation "sales" does not exist', false, "a driver's wording"],
  ["STATE_DATABASE_URL is not reachable", false, "a setting's name"],
  ["connect ECONNREFUSED fd12:3456:789a:1::5:6379", false, "a unique-local IPv6 address"],
  ["connect ECONNREFUSED fe80::1:6379", false, "a link-local IPv6 address"],
  ["connect ETIMEDOUT 100.64.12.7:5432", false, "a shared-address-space address and port"],
  ["retries exhausted for redis://default@cache:6379", false, "a redis:// URL"],
  ["could not connect to postgresql://app@db/app", false, "a postgresql:// URL"],
  ["MongoServerSelectionError: mongodb://db:27017", false, "a mongodb:// URL"],
  ["upstream 2001:4860:4860::8888 answered 503", true, "a public IPv6 address"],
  ["upstream 100.128.0.1:443 answered 503", true, "an address outside 100.64.0.0/10"],
]) ok((faultAnswerText(text) === text) === kept && (kept || faultAnswerText(text) === FAULT_TEXT), `a 5xx answers ${kept ? "unchanged" : "the fixed text for"} ${why}`);

// ---- 0b. the rule costs time linear in the text, and reads a bounded prefix --
// A fault's message can carry the caller's whole input (a skill's failed step
// quotes a 20,000-character dotted name), so every pattern is timed on the
// shapes scripts/test-redos-free-tier.js sends, at twice its length, read
// whole (holdsInternalDetail, the patterns themselves). The control: the
// quadratic pattern this rule once held (a name run before ".internal") is over
// the same bound on the same text, so the timer reads it. On top of that the
// answer rule reads no message past FAULT_TEXT_SCAN_MAX characters: a longer
// one is the fixed text unread, so no future pattern can scale with input.
{
  const N = 40_000;
  const shapes = {
    aDot: "a.".repeat(N / 2) + "-", digitDot: "1.".repeat(N / 2) + "-", dash: "a-".repeat(N / 2) + "!",
    a: "a".repeat(N), dotsAt: "x@" + ".".repeat(N) + " ", spaces: "a" + " ".repeat(N) + "!", digits: "1".repeat(N) + "x",
    lt: "<a".repeat(N / 2), nl: "a\n".repeat(N / 2) + "!", nlSpace: "\n ".repeat(N / 2) + "x", atRun: "at ".repeat(N / 3),
    underscores: "A_".repeat(N / 2) + "x",
  };
  const LIMIT = bound(40, 2);
  let worst = { ms: 0, name: "" };
  for (const [name, shape] of Object.entries(shapes)) {
    for (const text of [shape, `step failed for ${shape}: lookup refused`]) {
      const { ms } = leastOurs(() => holdsInternalDetail(text), { enough: LIMIT.ms / 4 });
      if (ms > worst.ms) worst = { ms, name };
    }
  }
  ok(worst.ms <= LIMIT.ms, `a 5xx's fixed-text rule holds no turn past the bound on a ${N}-character input (worst ${worst.ms.toFixed(1)} ms on ${worst.name || "none"}; ${LIMIT.note})`);
  const quadratic = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.internal\b/i;
  const control = leastOurs(() => quadratic.test(shapes.aDot), { attempts: 1 });
  ok(control.ms > LIMIT.ms, `the control: the earlier quadratic pattern is over the bound on the same text (${control.ms.toFixed(1)} ms)`);
  const longName = shapes.aDot.slice(0, FAULT_TEXT_SCAN_MAX - 100);
  ok(faultAnswerText(`getaddrinfo ENOTFOUND ${longName}`) !== FAULT_TEXT && faultAnswerText(`connect to ${longName}db.internal failed`) === FAULT_TEXT,
    "a long dotted name inside the bound is answered unchanged, and one that ends in an internal host is answered the fixed text");
  // The bound: a 200,000-character message is the fixed text, read in no
  // more time than a short one, whatever its shape; the controls are a
  // message of exactly the bound answered unchanged and one character more
  // answered the fixed text, both with no internal detail in them.
  const huge = `step failed for ${"a.".repeat(100_000)}: lookup refused`;
  const atBound = "x".repeat(FAULT_TEXT_SCAN_MAX);
  ok(faultAnswerText(atBound) === atBound && faultAnswerText(atBound + "x") === FAULT_TEXT,
    `a message of ${FAULT_TEXT_SCAN_MAX} characters is read and answered unchanged, one character more is the fixed text`);
  const hugeTime = leastOurs(() => faultAnswerText(huge), { enough: 1 });
  ok(faultAnswerText(huge) === FAULT_TEXT && hugeTime.ms <= 1, `a ${huge.length}-character message is answered the fixed text unread (${hugeTime.ms.toFixed(2)} ms, bound 1 ms)`);
  // The control for the timer on that case: the patterns read whole take
  // measurably longer on the same text, so a rule that reads it all fails.
  const hugeRead = leastOurs(() => holdsInternalDetail(huge), { attempts: 3 });
  ok(hugeRead.ms > hugeTime.ms, `the control: reading the same message whole takes longer (${hugeRead.ms.toFixed(2)} ms)`);
}

// ---- 1. FREE_MODE ----------------------------------------------------------
{
  const srv = await bootServer({
    stores: "error-disclosure-free",
    args: PRELOADS,
    env: {
      FREE_MODE: "true", NODE_ENV: "test", REDIS_URL: "", TARGET_URL: "", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off",
      MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", REVENUE_WARMUP: "off", REVENUE_LEDGER: "off", STATS_ALLOW_EPHEMERAL: "true",
      AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999", DISCLOSURE_ROUTES_TOKEN: ROUTES_TOKEN,
    },
  });
  try {
    const ports = { bound: Number(new URL(srv.url).port), stubs: [], freeMode: true };
    const published = await Promise.all(["/api/pricing", "/openapi-full.json", "/llms.txt", "/api/skill-packs.json"].map(async (p) => (await fetch(srv.url + p)).text()));
    PUBLISHED = published.join("\n");
    const endpoints = JSON.parse(published[0]).endpoints || [];
    ok(endpoints.length >= 400, `the catalog lists ${endpoints.length} routes`);

    let before = problems.length;
    await pool(UNKNOWN.map(([method, path]) => () => hit(srv.url, ports, `free ${method} ${path.slice(0, 60)}`, path, { method, headers: { ...JSON_H, accept: "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) })));
    await pool(UNKNOWN.slice(0, 6).map(([method, path]) => () => hit(srv.url, ports, `free ${method} ${path.slice(0, 60)} (html)`, path, { method, headers: { accept: "text/html" } })));
    report("free mode, unknown routes", before);

    before = problems.length;
    const jobs = [];
    for (const e of endpoints) {
      const where = `free ${e.method} ${e.path}`;
      jobs.push(() => hit(srv.url, ports, `${where} bad query`, `${e.path}${BAD_QUERY}`, { method: e.method, headers: JSON_H, ...(e.method === "GET" ? {} : { body: "{}" }) }));
      if (e.method === "GET") continue;
      jobs.push(() => hit(srv.url, ports, `${where} malformed JSON`, e.path, { method: e.method, headers: JSON_H, body: '{"text": "a", "url": ' }));
      jobs.push(() => hit(srv.url, ports, `${where} oversized`, e.path, { method: e.method, headers: JSON_H, body: BIG }));
      jobs.push(() => hit(srv.url, ports, `${where} text/plain`, e.path, { method: e.method, headers: { "content-type": "text/plain" }, body: "text=hello&url=x" }));
      jobs.push(() => hit(srv.url, ports, `${where} xml`, e.path, { method: e.method, headers: { "content-type": "application/xml" }, body: "<?xml version=\"1.0\"?><!DOCTYPE a [<!ENTITY x SYSTEM \"file:///etc/passwd\">]><a>&x;</a>" }));
    }
    await pool(jobs);
    report(`free mode, every catalog route with a malformed body, an oversized body, another content type and undecodable query values (${jobs.length} requests)`, before);

    before = problems.length;
    const table = await routeTable(srv.url);
    ok(table && table.routes.length >= 1000 && table.mounted === 0, `free mode: the route table reads from the app's router (${table?.routes.length} routes, ${table?.patterns.length} pattern methods, ${table?.mounted} mounted routers)`);
    const swept = await sweepAllRoutes(srv.url, ports, "free", table, new Set(endpoints.map((e) => `${e.method} ${e.path}`)));
    ok(swept.missingSamples.length === 0, `free mode: every pattern route has a sample URL (${swept.missingSamples.join(", ") || "all"})`);
    ok(swept.routes >= 300 && ["/mcp", "/mcp/claude", "/api/find", "/.well-known/search", "/api/coin-alert/cancel"].every((p) => swept.paths.has(p)), `free mode: ${swept.routes} routes beyond the catalog are driven, the connector's and the discovery routes among them`);
    report(`free mode, every other registered route with the malformed-request corpus (${swept.requests} requests)`, before);

    before = problems.length;
    for (const mark of THROW_MARKS) {
      const r = await hit(srv.url, ports, `free POST /api/hash ${mark}`, "/api/hash", { method: "POST", headers: JSON_H, body: JSON.stringify({ text: mark }) });
      ok(r && r.status === 500 && JSON.parse(r.body).tool === "hash", `${mark}: the throw answers the tool's 500 (${r?.status})`);
    }
    // The control: the same tool with any other text is unchanged.
    const control = await hit(srv.url, ports, "free POST /api/hash control", "/api/hash", { method: "POST", headers: JSON_H, body: JSON.stringify({ text: "hello" }) });
    ok(control?.status === 200 && JSON.parse(control.body).hex?.length === 64, "the control: the hash tool answers any other text");
    // Through the hosted connector: catalog.call runs the free tool in process
    // and answers the same fixed text the route does (src/mcp-http.js mcpAnswerText).
    const mcpResult = (body) => {
      const line = String(body || "").split("\n").find((l) => l.startsWith("data:"));
      try { return JSON.parse(line ? line.slice(5).trim() : body)?.result || null; } catch { return null; }
    };
    for (const mark of THROW_MARKS) {
      const r = await hit(srv.url, ports, `free /mcp catalog.call hash ${mark}`, "/mcp", { method: "POST", headers: { ...JSON_H, accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "hash", params: { text: mark } } } }) });
      const res = mcpResult(r?.body);
      let hint = null;
      try { hint = JSON.parse(res?.content?.[0]?.text || ""); } catch { hint = null; }
      ok(res?.isError === true && hint?.tool === "hash" && hint?.error === FAULT_TEXT, `${mark}: /mcp catalog.call answers the fixed fault text (${String(hint?.error ?? res?.content?.[0]?.text ?? r?.status).slice(0, 60)})`);
    }
    // The control: the connector runs the tool for any other text.
    const mcpControl = mcpResult((await hit(srv.url, ports, "free /mcp catalog.call hash control", "/mcp", { method: "POST", headers: { ...JSON_H, accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "hash", params: { text: "hello" } } } }) }))?.body);
    ok(mcpControl && mcpControl.isError !== true && mcpControl.structuredContent?.result?.hex?.length === 64, "the control: /mcp catalog.call answers the hash tool for any other text");
    await hit(srv.url, ports, "free /mcp malformed", "/mcp", { method: "POST", headers: JSON_H, body: "{\"jsonrpc\":" });
    report("free mode, a handler that throws a dependency's fault (route and connector)", before);

    // A URL past the cap (src/url-input-cap.js) is the caller's 400 with the
    // field named, before any step runs: a 98,000-character dotted URL once
    // rode six failed steps' messages and every scrub of them. Controls: a URL
    // at the cap is run as before (here a loopback page the fetch guard
    // refuses, so no step is served and no answer names the cap), and the
    // connector's free call answers a short URL.
    const longUrl = "http://127.0.0.1:9/" + "a.".repeat(49_000);
    const atCap = "http://127.0.0.1:9/" + "x".repeat(URL_INPUT_MAX_CHARS - "http://127.0.0.1:9/".length);
    const post = async (path, body) => { const r = await fetch(srv.url + path, { method: "POST", headers: JSON_H, body: JSON.stringify(body) }); return { status: r.status, body: await r.text() }; };
    const capped = await post("/api/skill/content-extraction", { urls: [longUrl] });
    ok(capped.status === 400 && JSON.parse(capped.body).error.startsWith('"urls[0]" is ') && !capped.body.includes("a.a.a."), `a pack sent a ${longUrl.length}-character URL answers 400 naming the field, quoting none of it (${capped.status})`);
    const atCapAnswer = await post("/api/skill/content-extraction", { urls: [atCap] });
    ok(atCapAnswer.status !== 400 || !/a URL may be at most/.test(atCapAnswer.body), `control: a URL of exactly ${URL_INPUT_MAX_CHARS} characters runs the pack as before (${atCapAnswer.status})`);
    // The pack's documented list form, a newline-separated string: 120 short
    // URLs past the cap together are run as before (each URL is held to the
    // cap, never the list), and one URL past the cap in that string is not.
    const listString = Array.from({ length: 120 }, (_, i) => `http://127.0.0.1:9/articles/2026/12/some-long-article-slug-number-${i}`).join("\n");
    const listAnswer = await post("/api/skill/content-extraction", { urls: listString });
    ok(listString.length > URL_INPUT_MAX_CHARS && !/a URL may be at most/.test(listAnswer.body), `a ${listString.length}-character list of 120 URLs runs the pack as before (${listAnswer.status})`);
    const oneLong = await post("/api/skill/content-extraction", { urls: `http://127.0.0.1:9/a\n${"http://127.0.0.1:9/" + "b".repeat(9000)}` });
    ok(oneLong.status === 400 && JSON.parse(oneLong.body).error.startsWith('"urls" holds a URL 9,019 characters long') && !oneLong.body.includes("bbbb"), `control: one 9 KB URL in the list string answers 400 naming the field (${oneLong.status})`);
    // /openapi.json states the cap on URL fields that take no data: URL.
    const spec = await (await fetch(srv.url + "/openapi.json")).json();
    const bodyProps = (path) => spec.paths?.[path]?.post?.requestBody?.content?.["application/json"]?.schema?.properties || {};
    ok(bodyProps("/api/extract").url?.maxLength === URL_INPUT_MAX_CHARS && bodyProps("/api/pdf-merge").urls?.items?.maxLength === URL_INPUT_MAX_CHARS, "/openapi.json states the URL cap on a URL field and on each URL of a list");
    ok(bodyProps("/api/image-ocr").url && bodyProps("/api/image-ocr").url.maxLength === undefined && bodyProps("/api/skill/content-extraction").urls && bodyProps("/api/skill/content-extraction").urls.maxLength === undefined, "control: a field that takes a data: URL and a list string state no URL cap");
    const direct = await post("/api/extract", { url: longUrl });
    ok(direct.status === 400 && /^"url" is /.test(JSON.parse(direct.body).error), `a contents route sent the same URL answers 400 naming the field (${direct.status})`);
    const mcp = async (url) => (await fetch(srv.url + "/mcp", { method: "POST", headers: { ...JSON_H, accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "url-parse", params: { url } } } }) })).text();
    const viaMcp = await mcp(longUrl), viaMcpShort = await mcp("https://ex.com:8080/a/b?x=1");
    ok(/\\*"url\\*" is [\d,]+ characters long/.test(viaMcp) && !viaMcp.includes("a.a.a."), "the connector's free call answers the same refusal, naming the field");
    ok(/ex\.com/.test(viaMcpShort) && !/characters long/.test(viaMcpShort), "control: the connector's free call answers a short URL");
  } finally { await srv.stop(); }
}

// ---- 2. PAID mode ------------------------------------------------------------
{
  // The rig boots with its own preload; this one rides NODE_OPTIONS beside it.
  // The unpaid quote budget is off so every route's own 402 is read, not the
  // budget's refusal after its first few hundred.
  // A card processor stub that knows no object (credits checkouts and claims
  // answer as for an unknown session), so the credits, connector sign-in and
  // wallet session routes are registered and reachable with nothing leaving
  // this machine.
  const stripe = createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "No such object" } })); }); });
  await new Promise((r) => stripe.listen(0, "127.0.0.1", r));
  const rig = await bootPaidWires({ label: "error-disclosure-paid", env: {
    UNPAID_QUOTE_BUDGET_PER_HOUR: "off", NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --import ./scripts/lib/disclosure-throw-preload.js`.trim(), DISCLOSURE_ROUTES_TOKEN: ROUTES_TOKEN,
    STRIPE_SECRET_KEY: "sk_test_disclosure", STRIPE_STUB_URL: `http://127.0.0.1:${stripe.address().port}`, STRIPE_WEBHOOK_SECRET: "",
    CREDITS_SALES: "on", CREDITS_STARTER_BALANCE: "off", CREDITS_GUARDS_JSON: process.env.CREDITS_GUARDS_JSON, MCP_OAUTH: "on", SIWE_SESSION_SECRET: randomBytes(32).toString("hex"),
  } });
  try {
    const stubPort = Number(new URL(rig.F).port);
    const ports = { bound: Number(new URL(rig.url).port), stubs: [stubPort, stripe.address().port] };
    const published = await Promise.all(["/api/pricing", "/openapi-full.json", "/llms.txt", "/api/skill-packs.json"].map(async (p) => (await fetch(rig.url + p)).text()));
    PUBLISHED = published.join("\n");
    const endpoints = JSON.parse(published[0]).endpoints || [];

    // The offers the paid calls below sign, read before the sweep (whose
    // thousands of unpaid reads meet the unpaid quote limiter).
    const w = await rig.wallet("evm");
    rig.fund(w, 10n ** 12n);
    const CHAT = { method: "POST", path: "/v1/chat/completions", body: { model: "openai/gpt-5-nano", messages: [{ role: "user", content: "hi" }], max_tokens: 64, model_fallback: false } };
    const HASH = (text) => ({ method: "POST", path: "/api/hash", body: { text } });
    for (const route of [CHAT, HASH("settle"), HASH("settle2"), ...THROW_MARKS.map(HASH)]) {
      const o = await rig.offerOf(route);
      ok(o.status === 402 && o.offer?.accepts?.length > 0, `the offer for ${route.path} ${JSON.stringify(route.body).slice(0, 40)} reads (${o.status})`);
    }

    // Malformed payment credentials, each shape on every route.
    const junkJson = Buffer.from(JSON.stringify({ x402Version: 2, payload: { authorization: { from: "0xnot-an-address", value: "-1" } }, accepted: { scheme: "exact", network: "eip155:1" } })).toString("base64");
    const HEADERS = [
      ["unpaid", {}],
      ["PAYMENT-SIGNATURE not base64", { "payment-signature": "%%%not-base64%%%" }],
      ["PAYMENT-SIGNATURE not JSON", { "payment-signature": Buffer.from("{not json").toString("base64") }],
      ["PAYMENT-SIGNATURE wrong shape", { "payment-signature": junkJson }],
      ["X-PAYMENT junk", { "x-payment": "eyJ4NDAy" + "A".repeat(300) }],
      ["Authorization Payment junk", { authorization: "Payment id=\"x\", realm=\"%%\", method=\"evm\", request=\"!!\", credential=\"" + "Z".repeat(200) + "\"" }],
      ["credits key junk", { authorization: "Bearer a402_" + "Q".repeat(40) }],
    ];
    let before = problems.length;
    const jobs = [];
    for (const e of endpoints) {
      for (const [label, h] of HEADERS) {
        jobs.push(() => hit(rig.url, ports, `paid ${e.method} ${e.path} ${label}`, e.path, { method: e.method, headers: { ...JSON_H, ...h }, ...(e.method === "GET" ? {} : { body: "{}" }) }));
      }
    }
    await pool(UNKNOWN.map(([method, path]) => () => hit(rig.url, ports, `paid ${method} ${path.slice(0, 60)}`, path, { method, headers: { ...JSON_H, accept: "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) })));
    await pool(jobs);
    report(`paid mode, every catalog route unpaid and with each malformed credential (${jobs.length} requests)`, before);

    before = problems.length;
    const table = await routeTable(rig.url);
    ok(table && table.routes.length >= 1000 && table.mounted === 0, `paid mode: the route table reads from the app's router (${table?.routes.length} routes, ${table?.mounted} mounted routers)`);
    const swept = await sweepAllRoutes(rig.url, ports, "paid", table, new Set(endpoints.map((e) => `${e.method} ${e.path}`)));
    ok(swept.missingSamples.length === 0, `paid mode: every pattern route has a sample URL (${swept.missingSamples.join(", ") || "all"})`);
    const SIGNED_IN = ["/oauth/token", "/oauth/register", "/oauth/authorize", "/oauth/revoke", "/api/credits/balance", "/api/credits/claim", "/mcp/credits", "/mcp/claude", "/mcp"];
    const absent = SIGNED_IN.filter((p) => !swept.paths.has(p));
    ok(swept.routes >= 300 && absent.length === 0, `paid mode: ${swept.routes} routes beyond the catalog are driven, the sign-in, credits and connector routes among them${absent.length ? ` (not in the table: ${absent.join(", ")})` : ""}`);
    report(`paid mode, every other registered route with the malformed-request corpus (${swept.requests} requests)`, before);

    // A paid model call whose upstream answers a fault of its own.
    const stack = `Error: pool exhausted\n    at Client.query (/srv/upstream/node_modules/${DEP_NAMES[0]}/lib/client.js:526:17)\n    at file:///Users/example/upstream/server.js:88:3\n  SELECT key FROM api_keys WHERE id = 7 (${["db", "railway", "internal"].join(".")}:5432 127.0.0.1:${stubPort})`;
    const upstreamFaults = [
      ["a stack trace as text", ({ res }) => { res.writeHead(500, { "Content-Type": "text/plain" }); res.end(stack); return true; }],
      ["an HTML error page", ({ res }) => { res.writeHead(502, { "Content-Type": "text/html" }); res.end(`<html><body><h1>502</h1><pre>${stack}</pre></body></html>`); return true; }],
      ["a JSON error quoting a stack", ({ reply }) => { reply(500, { error: { message: stack, code: 500 } }); return true; }],
      ["a 200 whose JSON is cut short", ({ res }) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(`{"id":"gen","choices":[{"message":{"content":"${stack.replace(/\n/g, " ")}`); return true; }],
    ];
    before = problems.length;
    for (const [label, hook] of upstreamFaults) {
      rig.st.llmHook = async (ctx) => (ctx.req.method === "POST" ? hook(ctx) : false);
      const r = await rig.pay(w, CHAT);
      const f = findings(answerText(r, r.text), ports);
      if (f.length) problems.push({ where: `paid chat, upstream ${label} -> ${r.status}`, what: f, body: r.text.slice(0, 300) });
      ok(r.status >= 400 || label.includes("200"), `paid chat, upstream ${label}: an error answer (${r.status})`);
    }
    rig.st.llmHook = null;
    report("paid mode, a model upstream that answers a stack trace, an HTML page or a JSON stack", before);

    // A settle whose facilitator answers a stack trace.
    before = problems.length;
    rig.st.settleAnswer = () => ({ status: 500, text: stack });
    {
      const r = await rig.pay(w, HASH("settle"));
      const f = findings(answerText(r, r.text), ports);
      if (f.length) problems.push({ where: `paid hash, settle answers a stack -> ${r.status}`, what: f, body: r.text.slice(0, 300) });
      ok(r.status !== 200, `paid hash, the facilitator answers a stack trace: not served as settled (${r.status})`);
    }
    rig.st.settleAnswer = () => ({ status: 200, body: { success: false, errorReason: stack, transaction: "", network: "eip155:8453" } });
    {
      const r = await rig.pay(w, HASH("settle2"));
      const f = findings(answerText(r, r.text), ports);
      if (f.length) problems.push({ where: `paid hash, settle refusal quotes a stack -> ${r.status}`, what: f, body: r.text.slice(0, 300) });
    }
    rig.st.settleAnswer = null;
    report("paid mode, a facilitator that answers a stack trace", before);

    // A paid call whose handler throws a dependency's fault: answered, not charged.
    before = problems.length;
    for (const mark of THROW_MARKS) {
      const r = await rig.pay(w, HASH(mark));
      const f = findings(answerText(r, r.text), ports);
      if (f.length) problems.push({ where: `paid hash ${mark} -> ${r.status}`, what: f, body: r.text.slice(0, 300) });
      ok(r.status === 500, `paid hash ${mark}: the throw answers 500 (${r.status})`);
    }
    report("paid mode, a handler that throws a dependency's fault", before);
  } finally { await rig.stop(); stripe.close(); }
}

ok(poweredBy === 0, `no answer carries X-Powered-By (${sent} requests)`);
ok(!overRun, `the sweep finished inside its ${RUN_LIMIT_MS / 1000} s bound (${Math.round((Date.now() - STARTED) / 1000)} s)`);
ok(unanswered <= Math.max(5, sent * 0.01), `nearly every request was answered inside ${REQUEST_LIMIT_MS / 1000} s (${unanswered} of ${sent} not)`);
console.log(`statuses: ${JSON.stringify(statuses)}`);
console.log(`\n${pass} passed, ${fail} failed (${sent} requests, ${Math.round((Date.now() - STARTED) / 1000)} s)`);
process.exit(fail ? 1 : 0);
