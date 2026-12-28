// Equivalence harness for a behavior-preserving move of code out of
// src/server.js (or any other refactor that must change nothing a caller or
// the process can see).
//
//   node scripts/split-equivalence.js --capture <out.json> [--root <tree>] [--quick] [--operator-reads]
//   node scripts/split-equivalence.js --compare <a.json> <b.json>
//   node scripts/split-equivalence.js --self-test        (what CI runs)
//
// A capture boots the tree at --root (default: this checkout) twice, from its
// own directory, on port 0 with its own stores, crawls and schedulers off:
//   * FREE_MODE: the route table and module evaluation order (from inside the
//     process, scripts/lib/split-equivalence-preload.js), the discovery
//     surfaces (/api/pricing, /openapi.json, /llms.txt, /llms-full.txt,
//     /.well-known/x402, /api/find on fixed queries), the status words of
//     /health and /api/gateway-status, /__operator/routes.json with and
//     without the operator token, and every proof-of-work tool's answer to its
//     own published example;
//   * paid (a local stub facilitator, no key, no network): the unpaid answer,
//     its status, body and decoded PAYMENT-REQUIRED header, of every paid route.
// Each HTTP read is made twice; a read whose two answers differ (a clock, a
// random id) is kept as its status and shape only and marked volatile. The
// tree's server source is kept too: serverSource() when the tree has
// scripts/lib/server-source.js (moved bodies inlined back), else the file.
//
// A compare reads two captures and lists every difference. Allowed, and
// printed as such: a src/server/ module only b loads, while every module both
// load keeps its evaluation order, and the source lines a move adds around a
// moved body (WRAPPER_ADDED: the module's import, its factory or register
// call, one-line hoisted wrappers, comments). Exit 1 on any other difference.
//
// Why CI runs --self-test and not a compare against main: a compare against
// main (or a committed baseline) fails on every intended change, a new route or
// a price, so it can only gate a batch that promises no change. The self-test
// proves the harness itself, offline: two captures of this checkout read clean,
// and a copy of the tree with two route registrations swapped, and one with a
// 402 field changed, are each caught. A split batch runs the compare against
// main by hand (the batch plan names it).
import { fetchFullOpenapi } from "./lib/full-openapi.js";
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ownStoreEnv } from "./lib/own-stores.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const PRELOAD = pathToFileURL(join(HERE, "lib", "split-equivalence-preload.js")).href;
const OP_TOKEN = "split-equivalence-operator-token-0123456789abcdef";
const FIND_QUERIES = ["hash a string", "convert currency", "extract article text", "qr code"];
const DISCOVERY = ["/api/pricing", "/openapi.json", "/openapi-full.json", "/llms.txt", "/llms-full.txt", "/.well-known/x402",
  ...FIND_QUERIES.map((q) => `/api/find?q=${encodeURIComponent(q)}`)];
const WORDS = ["/health", "/api/gateway-status"];

// ---------------------------------------------------------------- boot ----
const COMMON_ENV = {
  X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
  TWEET_QUEUE: "", AGENT402_OPERATOR_TOKEN: OP_TOKEN, NODE_ENV: "test",
  AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999",
};

async function boot(root, env, readyPath) {
  let log = "";
  let exited = null;
  const child = spawn(process.execPath, ["--import", PRELOAD, "src/server.js"], {
    cwd: root,
    env: { ...process.env, ...ownStoreEnv("split-eq"), ...COMMON_ENV, ...env, PORT: "0" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  child.on("exit", (code, signal) => { exited = { code, signal }; });
  const stop = async () => {
    if (exited) return;
    child.kill("SIGTERM");
    const t = setTimeout(() => { if (!exited) child.kill("SIGKILL"); }, 5000);
    await new Promise((r) => (exited ? r() : child.once("exit", r)));
    clearTimeout(t);
  };
  const deadline = Date.now() + 180_000;
  let port = 0;
  while (!port) {
    if (exited || Date.now() > deadline) { await stop(); throw new Error(`server did not listen (${JSON.stringify(exited)}):\n${log.slice(-2000)}`); }
    const m = /listening on :(\d+)/.exec(log);
    if (m) port = Number(m[1]); else await sleep(100);
  }
  const url = `http://127.0.0.1:${port}`;
  for (;;) {
    if (exited || Date.now() > deadline) { await stop(); throw new Error(`${readyPath} never answered 200:\n${log.slice(-2000)}`); }
    try { if ((await fetch(url + readyPath, { signal: AbortSignal.timeout(2000) })).status === 200) break; } catch { /* not yet */ }
    await sleep(200);
  }
  const dump = () => new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error("the preload did not answer the dump")), 10_000);
    child.once("message", (m) => { clearTimeout(t); res(m); });
    child.send("dump");
  });
  return { url, port, stop, dump, log: () => log };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The stub facilitator: every kind on every network the server asks about is
// supported; nothing is ever verified or settled (no request is paid).
function stubFacilitator() {
  const srv = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
      if (req.url === "/rpc") return reply(200, { jsonrpc: "2.0", id: 1, result: "0x0" });
      return reply(404, {});
    });
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv)));
}

// ------------------------------------------------------------ normalize ----
const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g;
// Per-boot values: a static asset's version stamp and a process's random id.
const ASSET_STAMP = /\?v=[a-z0-9]{6,12}\b/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;
// A clock-hour key with no minutes (tweet-queue.json's currentHour.hour,
// "2026-11-30T23"): two captures either side of an hour boundary read it
// differently with nothing changed.
const ISO_HOUR = /\b\d{4}-\d{2}-\d{2}T\d{2}(?![\d:])/g;
function normText(s, port) {
  return String(s).split(`127.0.0.1:${port}`).join("127.0.0.1:PORT").replace(ISO, "<ts>").replace(ISO_HOUR, "<hour>").replace(ASSET_STAMP, "?v=<boot>").replace(UUID, "<uuid>");
}
function normValue(v, port) {
  if (typeof v === "string") return normText(v, port);
  if (typeof v === "number" && v > 1.5e12 && v < 2.5e12) return "<ms>";
  if (Array.isArray(v)) return v.map((x) => normValue(x, port));
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = normValue(v[k], port);
    return o;
  }
  return v;
}
function shapeOf(v) {
  if (Array.isArray(v)) return v.length ? [shapeOf(v[0])] : [];
  if (v && typeof v === "object") { const o = {}; for (const k of Object.keys(v).sort()) o[k] = shapeOf(v[k]); return o; }
  return v === null ? "null" : typeof v;
}
// Status words: strings and booleans kept, numbers reduced to their type.
function wordsOf(v) {
  if (Array.isArray(v)) return v.map(wordsOf);
  if (v && typeof v === "object") { const o = {}; for (const k of Object.keys(v).sort()) o[k] = wordsOf(v[k]); return o; }
  return typeof v === "number" ? "<n>" : v;
}
const digest = (s) => createHash("sha256").update(s).digest("hex").slice(0, 24);

async function readOnce(url, init, port) {
  let r;
  try { r = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(30_000) }); } catch (e) { return { error: String(e?.cause?.code || e?.name || e) }; }
  const ct = r.headers.get("content-type") || "";
  const text = await r.text();
  const out = { status: r.status, type: ct.split(";")[0] };
  const pr = r.headers.get("payment-required");
  if (pr) { try { out.paymentRequired = normValue(JSON.parse(Buffer.from(pr, "base64").toString("utf8")), port); } catch { out.paymentRequired = normText(pr, port); } }
  if (ct.includes("json")) { try { out.json = normValue(JSON.parse(text), port); } catch { out.text = normText(text, port); } }
  else out.text = normText(text, port);
  return out;
}
// Two passes over every read, at least a second apart (a per-second clock
// moves between them); equal answers are kept whole (text as a digest past
// 4 KB), unequal ones as their status and shape, marked volatile.
function settle(a, b, words) {
  const proj = (x) => (words && x.json !== undefined ? { ...x, json: wordsOf(x.json) } : x);
  const pa = proj(a), pb = proj(b);
  if (JSON.stringify(pa) === JSON.stringify(pb)) {
    if (pa.text && pa.text.length > 4096) return { ...pa, text: undefined, textDigest: digest(pa.text), textLines: pa.text.split("\n").length };
    return pa;
  }
  return { volatile: true, status: a.status, type: a.type, shape: a.json !== undefined ? shapeOf(a.json) : (a.text !== undefined ? "text" : a.error), paymentRequired: a.paymentRequired ? shapeOf(a.paymentRequired) : undefined };
}
async function readAll(reads, port, into) {
  const pass = () => pool(reads, 6, (r) => readOnce(r.url, r.init || {}, port));
  const first = await pass();
  await sleep(1100);
  const second = await pass();
  reads.forEach((r, i) => { into[r.key] = settle(first[i], second[i], r.words); });
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

function getUrl(base, path, op) {
  const qs = new URLSearchParams();
  for (const p of op?.parameters ?? []) if (p.in === "query" && p.example !== undefined) qs.set(p.name, typeof p.example === "string" ? p.example : JSON.stringify(p.example));
  return `${base}${path}${[...qs].length ? `?${qs}` : ""}`;
}
async function exampleRequest(root, base, spec, method, path) {
  const { requestExampleOf, MULTIPART_TYPE } = await import(pathToFileURL(join(root, "src", "openapi-request.js")).href);
  const op = spec.paths?.[path]?.[method.toLowerCase()];
  if (method.toUpperCase() === "GET") return { url: getUrl(base, path, op), init: {} };
  const published = requestExampleOf(op);
  if (published?.contentType === MULTIPART_TYPE) return { url: `${base}${path}`, init: { method: "POST" } };
  return { url: `${base}${path}`, init: { method: method.toUpperCase(), headers: { "Content-Type": "application/json" }, body: JSON.stringify(published?.example ?? {}) } };
}

// -------------------------------------------------------------- capture ----
async function serverSourceOf(root) {
  const helper = join(root, "scripts", "lib", "server-source.js");
  if (existsSync(helper)) {
    const m = await import(pathToFileURL(helper).href);
    return { via: "serverSource", text: m.serverSource() };
  }
  return { via: "file", text: readFileSync(join(root, "src", "server.js"), "utf8") };
}

// Operator reads left out of --operator-reads: a heap snapshot or a sampling
// profile costs seconds and answers differently every time, and the alert and
// follow-up stores live at a fixed /tmp path every local server writes to, so
// their counts move between two captures for reasons outside the tree.
const OPERATOR_READ_SKIP = new Set(["/__operator/heap.json", "/__operator/heap-sampling.json", "/__operator/alerts.json", "/__operator/followups.json"]);

export async function capture(root, { quick = false, operatorReads = false, log = () => {} } = {}) {
  const out = { root: undefined, quick };
  // FREE_MODE boot.
  const free = await boot(root, { FREE_MODE: "true" }, "/health");
  try {
    await sleep(1500); // let late registrations land before the table is read
    const d = await free.dump();
    out.routes = d.routes;
    out.evalOrder = d.evalOrder;
    const port = free.port;
    out.http = {};
    const reads = [
      ...DISCOVERY.map((p) => ({ key: `GET ${p}`, url: free.url + p })),
      ...WORDS.map((p) => ({ key: `GET ${p} (words)`, url: free.url + p, words: true })),
      { key: "GET /__operator/routes.json (no token)", url: free.url + "/__operator/routes.json" },
      { key: "GET /__operator/routes.json (token)", url: free.url + "/__operator/routes.json", init: { headers: { "X-Operator-Token": OP_TOKEN } } },
    ];
    // Every proof-of-work tool's own example.
    const { FREE_TIER_SLUGS } = await import(pathToFileURL(join(root, "src", "free-tier.js")).href);
    const { WALLET_ONLY_SLUGS } = await import(pathToFileURL(join(root, "src", "pow.js")).href);
    const pricing = await (await fetch(free.url + "/api/pricing")).json();
    const spec = await fetchFullOpenapi(free.url);
    let tools = pricing.endpoints.filter((e) => FREE_TIER_SLUGS.has(e.slug) && !WALLET_ONLY_SLUGS.has(e.slug));
    if (quick) tools = tools.filter((_, i) => i % 10 === 0);
    log(`free tool examples: ${tools.length}`);
    for (const e of tools) reads.push({ key: `${e.method} ${e.path} (example)`, ...(await exampleRequest(root, free.url, spec, e.method, e.path)) });
    // --operator-reads: every operator GET route without a path parameter,
    // with the token (a moved handler that lost a name answers 500 here).
    // Off by default and in the self-test: some of them read upstream state.
    if (operatorReads) {
      const listed = (await (await fetch(free.url + "/__operator/routes.json", { headers: { "X-Operator-Token": OP_TOKEN } })).json()).routes || [];
      const gets = listed.filter((r) => r.method === "GET" && !r.path.includes(":") && !OPERATOR_READ_SKIP.has(r.path));
      log(`operator reads: ${gets.length}`);
      for (const r of gets) reads.push({ key: `GET ${r.path} (operator)`, url: free.url + r.path, init: { headers: { "X-Operator-Token": OP_TOKEN } } });
    }
    await readAll(reads, port, out.http);
  } finally { await free.stop(); }

  // Paid boot: every paid route's unpaid answer.
  const fac = await stubFacilitator();
  const facPort = fac.address().port;
  const paid = await boot(root, {
    FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base",
    FACILITATOR_URL: `http://127.0.0.1:${facPort}`, AGENT402_BASE_RPC: `http://127.0.0.1:${facPort}/rpc`,
    CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYMENT_NETWORKS: "base", MPP_SECRET_KEY: "", POW_DIFFICULTY: "12",
  }, "/api/pow");
  try {
    const pricing = await (await fetch(paid.url + "/api/pricing")).json();
    const spec = await fetchFullOpenapi(paid.url);
    let eps = pricing.endpoints;
    if (quick) eps = eps.filter((_, i) => i % 10 === 0);
    log(`paid routes: ${eps.length}`);
    const reads = [];
    for (const e of eps) reads.push({ key: `${e.method} ${e.path} (unpaid)`, ...(await exampleRequest(root, paid.url, spec, e.method, e.path)) });
    await readAll(reads, paid.port, out.http);
  } finally { await paid.stop(); fac.close(); }

  const src = await serverSourceOf(root);
  out.serverSource = { via: src.via, lines: src.text.split("\n") };
  return out;
}

// -------------------------------------------------------------- compare ----
// The lines a move adds to server.js around a moved body: the module's import,
// its factory or register call, the names it hands back, the bindLate call
// that hands it names declared further down, one-line hoisted wrappers that
// delegate to it, and comments.
const WRAPPER_ADDED = [
  /^import \{ [\w, ]+ \} from "\.\/server\/[\w-]+\.js";$/,
  /^const \w+ = create\w+\(\{ [\w$, ]+ \}\);$/,
  /^const \{ [\w$, ]+ \} = \w+;$/,
  /^(?:const \w+ = )?register\w+\(app, \{ [\w$, ]+ \}\);$/,
  // Names server.js declares below the call, handed over before it listens.
  /^\w+\.bindLate\(\{ [\w$, ]+ \}\);$/,
  /^(?:export )?(?:async )?function \w+\(([\w, ={}]*)\) \{ return \w+\.\w+\([\w, ]*\); \}$/,
  /^\s*\/\/ /,
  /^\s*$/,
];

/** Line diff of two texts (git's own diff, so a far-apart pair of changes in
 *  a long file is two small hunks): the [lineNumber, text] pairs only in a,
 *  and only in b. */
function lineDiff(a, b) {
  const dir = mkdtempSync(join(tmpdir(), "split-eq-diff-"));
  try {
    writeFileSync(join(dir, "a"), a.join("\n") + "\n");
    writeFileSync(join(dir, "b"), b.join("\n") + "\n");
    let out = "";
    try { out = execFileSync("git", ["diff", "--no-index", "--no-color", "--unified=0", "a", "b"], { cwd: dir, maxBuffer: 1 << 28 }).toString(); }
    catch (e) { if (e.status !== 1) throw e; out = e.stdout.toString(); }
    const removed = [], added = [];
    let na = 0, nb = 0;
    for (const line of out.split("\n")) {
      const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (h) { na = Number(h[1]); nb = Number(h[2]); continue; }
      if (line.startsWith("---") || line.startsWith("+++")) continue;
      if (line.startsWith("-")) removed.push([na++, line.slice(1)]);
      else if (line.startsWith("+")) added.push([nb++, line.slice(1)]);
    }
    return { removed, added };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function compare(a, b) {
  const problems = [];
  const allowed = [];
  // Route table: same registrations, same order, same handler sources.
  const ra = a.routes.map((r) => JSON.stringify(r)), rb = b.routes.map((r) => JSON.stringify(r));
  if (ra.length !== rb.length) problems.push(`route table: ${ra.length} registrations in a, ${rb.length} in b`);
  for (let i = 0; i < Math.max(ra.length, rb.length); i++) {
    if (ra[i] !== rb[i]) {
      problems.push(`route table differs from registration #${i}:\n    a: ${ra[i] ?? "(none)"}\n    b: ${rb[i] ?? "(none)"}`);
      break;
    }
  }
  // Module evaluation order: the modules both captures load evaluate in the
  // same order. A module only b loads is allowed anywhere: its place follows
  // from the import graph (a module that waits on a top-level await elsewhere
  // evaluates later), and a src/server/ module has no import-time effect to
  // reorder (scripts/test-server-source-readers.js holds its shape).
  const inA = new Set(a.evalOrder), inB = new Set(b.evalOrder);
  const sharedB = b.evalOrder.filter((m) => inA.has(m));
  const sharedA = a.evalOrder.filter((m) => inB.has(m));
  const gone = a.evalOrder.filter((m) => !inB.has(m));
  if (gone.length) problems.push(`modules no longer loaded: ${gone.join(", ")}`);
  if (JSON.stringify(sharedA) !== JSON.stringify(sharedB)) {
    const k = sharedA.findIndex((m, i) => m !== sharedB[i]);
    problems.push(`module evaluation order differs at #${k}: a ${sharedA[k]}, b ${sharedB[k]}`);
  }
  for (const [i, m] of b.evalOrder.entries()) {
    if (inA.has(m)) continue;
    (/^src\/server\/[\w-]+\.js$/.test(m) ? allowed : problems).push(`new module ${m} evaluates at #${i}, after ${b.evalOrder[i - 1]}; every shared module keeps its order`);
  }
  // HTTP answers.
  const keys = new Set([...Object.keys(a.http), ...Object.keys(b.http)]);
  for (const k of [...keys].sort()) {
    const x = JSON.stringify(a.http[k]), y = JSON.stringify(b.http[k]);
    if (x === y) continue;
    problems.push(`${k}:\n    a: ${String(x).slice(0, 600)}\n    b: ${String(y).slice(0, 600)}`);
  }
  // Server source (moved bodies inlined back when the tree can).
  if (a.serverSource && b.serverSource) {
    const { removed, added } = lineDiff(a.serverSource.lines, b.serverSource.lines);
    const addedText = new Set(added.map(([, l]) => l));
    // An `export` the moved code cannot carry inside its factory: the line
    // returns without it, and server.js keeps the export as a wrapper.
    // A dynamic import of a sibling module, one directory down: "./x.js" reads "../x.js".
    const importMoved = (l) => /\bimport\("\.\/[\w-]+\.js"\)/.test(l) && addedText.has(l.replace(/\bimport\("\.\/([\w-]+\.js)"\)/g, 'import("../$1")'));
    const exportMoved = (l) => (l.startsWith("export ") && addedText.has(l.slice("export ".length))) || importMoved(l);
    const movedExports = new Set(removed.filter(([, l]) => exportMoved(l)).map(([, l]) => (importMoved(l) ? l.replace(/\bimport\("\.\/([\w-]+\.js)"\)/g, 'import("../$1")') : l.slice("export ".length))));
    for (const [n, l] of removed) (exportMoved(l) ? allowed : problems).push(`server source a:${n} only in a: ${l.slice(0, 200)}`);
    for (const [n, l] of added) (movedExports.has(l) || WRAPPER_ADDED.some((re) => re.test(l)) ? allowed : problems).push(`server source b:${n} only in b: ${l.slice(0, 200)}`);
  }
  return { problems, allowed };
}

// ------------------------------------------------------------ self-test ----
// A copy of the tree as a commit of it would hold it: tracked files and new
// ones git does not ignore, node_modules a link to this checkout's.
function copyTree(label) {
  const dir = mkdtempSync(join(tmpdir(), `split-eq-${label}-`));
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, maxBuffer: 1 << 28 }).toString().split("\0").filter(Boolean);
  execFileSync("tar", ["-cf", join(dir, ".t.tar"), "--null", "-T", "-"], { cwd: ROOT, input: files.filter((f) => existsSync(join(ROOT, f))).join("\0"), maxBuffer: 1 << 28 });
  execFileSync("tar", ["-xf", ".t.tar"], { cwd: dir });
  rmSync(join(dir, ".t.tar"));
  execFileSync("ln", ["-s", join(ROOT, "node_modules"), join(dir, "node_modules")]);
  return dir;
}
function mutate(dir, file, from, to) {
  const p = join(dir, file);
  const text = readFileSync(p, "utf8");
  if (!text.includes(from)) throw new Error(`self-test mutation target not found in ${file}: ${from.slice(0, 80)}`);
  writeFileSync(p, text.replace(from, to));
}

// Two adjacent route registrations in src/server.js, each one line long and
// on distinct paths, swapped.
function swapTwoRegistrations(dir) {
  const p = join(dir, "src", "server.js");
  const lines = readFileSync(p, "utf8").split("\n");
  const one = /^app\.get\("(\/[^"]+)", .*\);\s*$/;
  for (let i = 0; i < lines.length - 1; i++) {
    const m1 = one.exec(lines[i]), m2 = one.exec(lines[i + 1]);
    if (m1 && m2 && m1[1] !== m2[1]) {
      [lines[i], lines[i + 1]] = [lines[i + 1], lines[i]];
      writeFileSync(p, lines.join("\n"));
      return `${m1[1]} <-> ${m2[1]}`;
    }
  }
  throw new Error("self-test: no two adjacent one-line app.get registrations to swap");
}

async function selfTest() {
  const opts = { quick: true, log: (m) => console.log(`  ${m}`) };
  let fails = 0;
  const check = (cond, msg) => { console.log(`${cond ? "ok" : "FAIL"} - ${msg}`); if (!cond) fails++; };
  // Two reads either side of an hour boundary normalize the same; a full
  // timestamp still masks as one, and a date alone is left as data.
  const tq = (hour) => normValue({ currentHour: { hour, used: false, id: null }, lastTickAt: `${hour}:59:59.000Z`, day: "2026-11-30" }, 0);
  check(JSON.stringify(tq("2026-11-30T23")) === JSON.stringify(tq("2026-12-01T00")), "a clock-hour key is masked, so an hour boundary is no difference");
  check(tq("2026-11-30T23").currentHour.hour === "<hour>" && tq("2026-11-30T23").lastTickAt === "<ts>" && tq("2026-11-30T23").day === "2026-11-30", "the hour mask leaves full timestamps to <ts> and dates as they are");
  console.log("capture 1 of this checkout");
  const c1 = await capture(ROOT, opts);
  console.log("capture 2 of this checkout");
  const c2 = await capture(ROOT, opts);
  const same = compare(c1, c2);
  for (const p of same.problems) console.log(`  ${p}`);
  check(same.problems.length === 0 && same.allowed.length === 0, "two captures of one tree read clean");
  check(c1.routes.length > 400 && c1.evalOrder.length > 100 && Object.keys(c1.http).length > 50, `the capture holds the table (${c1.routes.length} registrations, ${c1.evalOrder.length} modules, ${Object.keys(c1.http).length} reads)`);

  const swapDir = copyTree("swap");
  try {
    const what = swapTwoRegistrations(swapDir);
    const c3 = await capture(swapDir, opts);
    const r = compare(c1, c3);
    check(r.problems.some((p) => p.startsWith("route table differs")), `two swapped registrations are caught (${what})`);
  } finally { rmSync(swapDir, { recursive: true, force: true }); }

  const fieldDir = copyTree("402");
  try {
    // One field of every unpaid answer's body: the terms note's key.
    mutate(fieldDir, "src/payment-required-body.js", "TERMS_NOTE_KEY = \"termsNote\"", "TERMS_NOTE_KEY = \"termsNotes\"");
    const c4 = await capture(fieldDir, opts);
    const r = compare(c1, c4);
    check(r.problems.some((p) => / \(unpaid\):/.test(p)), "a changed 402 field is caught");
  } finally { rmSync(fieldDir, { recursive: true, force: true }); }
  if (fails) { console.error(`${fails} self-test check(s) failed`); process.exit(1); }
  console.log("split-equivalence self-test: all checks passed");
}

// ------------------------------------------------------------------ cli ----
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] === "--capture") {
  const out = args[1];
  const root = resolve(flag("--root") || ROOT);
  const c = await capture(root, { quick: args.includes("--quick"), operatorReads: args.includes("--operator-reads"), log: (m) => console.log(m) });
  writeFileSync(out, JSON.stringify(c));
  console.log(`captured ${c.routes.length} registrations, ${c.evalOrder.length} modules, ${Object.keys(c.http).length} reads -> ${out}`);
} else if (args[0] === "--compare") {
  const a = JSON.parse(readFileSync(args[1], "utf8")), b = JSON.parse(readFileSync(args[2], "utf8"));
  const { problems, allowed } = compare(a, b);
  for (const l of allowed) console.log(`allowed: ${l}`);
  for (const p of problems) console.log(`DIFF: ${p}`);
  console.log(problems.length ? `${problems.length} difference(s)` : "equivalent");
  process.exit(problems.length ? 1 : 0);
} else if (args[0] === "--self-test" || !args.length) {
  await selfTest();
} else {
  console.error("usage: --capture <out.json> [--root <tree>] [--quick] [--operator-reads] | --compare <a.json> <b.json> | --self-test");
  process.exit(2);
}
