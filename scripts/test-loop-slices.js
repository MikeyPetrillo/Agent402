// Background work holds the event loop in bounded slices, whatever one unit
// of it weighs. Production's "[loop-lag] event loop blocked" lines (1-2 s)
// came from three such jobs, each correct but taken in one turn:
//   (a) the decide index export yielded every 500 rows, and an outside row's
//       verdict is not a fixed cost, so 500 rows bounded nothing;
//   (b) a crawl normalised a large OpenAPI document in one turn, and the
//       crawl runs 25 sellers at once, so a setImmediate yield only handed the
//       loop to the next seller's slice in the same iteration; and the
//       crawls' document reads complete together, so every crawl parsed its
//       document in the same iteration before any slice ran;
//   (c) the persist of a large seller row is pinned in test-x402-index-pg.js
//       (it needs a real database).
// Each case asserts the longest loop gap and that the work still completes
// with the same output as the one-turn version. Offline: no network.
//
//   node scripts/test-loop-slices.js
process.env.X402_INDEX_CRAWL = "off";
process.env.ROUTER_WORKERS = "0";
process.env.DECIDE_INTERNAL_TOKEN = "t".repeat(32);
// The index under test is the one seeded here: a state database in the
// environment would load its own (empty) rows over it.
delete process.env.STATE_DATABASE_URL;
delete process.env.REDIS_URL;
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { oursMs, OURS_READING, blockingWaitVisible } from "./lib/ours-clock.js";
const DIR = mkdtempSync(join(tmpdir(), "loop-slices-"));
process.env.INDEX_CACHE_FILE = join(DIR, "x402-index-cache.json");
process.env.CRAWL_CYCLE_FILE = join(DIR, "crawl-cycle.json");

const idx = await import("../src/x402-index.js");
const ex = await import("../src/decide/index-export.js");
idx.loadRemovedOrigins?.();

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// Longest gap between 2 ms ticks while `fn` runs: the longest the loop was
// held by our code. A collector pause inside a gap is subtracted from that gap
// (and reported apart), as the production stall line and test-stall-routes.js
// count it: a full mark-compact of this file's 150k-tool heap measured 75-96 ms
// on a loaded host, landing in whichever slice was running, and no slicing of
// ours shortens it.
//
// A gap is also capped at the ours clock's advance inside it. On a host
// whose cores are taken (a parallel suite, a background QoS class) the process
// is descheduled for whole seconds inside one slice: 30 throttled runs measured
// gaps of 3,095 and 4,657 ms whose main thread ran a fraction of that, while
// every slice still yielded on time. That wait is the scheduler's, and no
// slicing of ours shortens it either; a slice that really holds the loop runs
// on the CPU for all of its gap and is counted whole (the control below burns
// CPU, not wall time, for that reason). A hold spent in a blocking call off
// the CPU is counted too (the ours clock reads it; a second control blocks).
const { PerformanceObserver } = await import("node:perf_hooks");
const gcPauses = [];
new PerformanceObserver((list) => { for (const e of list.getEntries()) gcPauses.push([e.startTime, e.startTime + e.duration]); }).observe({ entryTypes: ["gc"] });
// The main thread's own CPU when the runtime reports it (a helper thread's
// parallel marking is not loop time); the process's otherwise.
const threadCpu = typeof process.threadCpuUsage === "function" ? () => process.threadCpuUsage() : () => process.cpuUsage();
async function longestGap(fn) {
  const gaps = [];
  let last = performance.now();
  gcPauses.length = 0;
  // The ours clock (scripts/lib/ours-clock.js): the main thread's CPU, plus
  // its time blocked off the CPU (wall less run-queue wait on Linux; while
  // the host's cores sat idle elsewhere), so a hold spent in a blocking call
  // reads too.
  let lastOurs = oursMs();
  const cpuSince = () => { const c = oursMs(); const ms = c - lastOurs; lastOurs = c; return ms; };
  const iv = setInterval(() => { const now = performance.now(); gaps.push([last, now, cpuSince()]); last = now; }, 2);
  let out;
  // The gap still open when `fn` settles counts too: an `fn` that never
  // yields lets no tick fire at all.
  try { out = await fn(); gaps.push([last, performance.now(), cpuSince()]); } finally { clearInterval(iv); }
  // The observer delivers a pause on a later task: wait for one that ended the window.
  await new Promise((r) => setTimeout(r, 50));
  let worst = 0, raw = 0, gc = 0, cpu = 0, worstWall = 0, worstWallCpu = 0;
  for (const [a, b, c] of gaps) {
    let inGc = 0;
    for (const [s0, e0] of gcPauses) inGc += Math.max(0, Math.min(b, e0) - Math.max(a, s0));
    const held = Math.min(b - a - inGc, c) - 2;
    if (held > worst) { worst = held; raw = b - a - 2; gc = inGc; cpu = c; }
    if (b - a > worstWall) { worstWall = b - a; worstWallCpu = c; }
  }
  const r = { out, worst: Math.round(worst), raw: Math.round(raw), gc: Math.round(gc), cpu: Math.round(cpu) };
  r.desc = `wall ${r.raw} ms, collector ${r.gc} ms, ours ${r.cpu} ms (${OURS_READING}); longest wall gap ${Math.round(worstWall)} ms with ${Math.round(worstWallCpu)} ms ours`;
  return r;
}
const spin = (ms) => { const end = performance.now() + ms; while (performance.now() < end) { /* a costly verdict */ } };
// CPU, not wall time: a hold that is on the CPU for `ms` whatever the scheduler does.
const spinCpu = (ms) => { const start = threadCpu(); const used = () => { const c = threadCpu(); return (c.user + c.system - start.user - start.system) / 1000; }; while (used() < ms) { /* a costly one-turn job */ } };
const BOUND_MS = Number(process.env.LOOP_SLICE_BOUND_MS || 120);
const PAY = "0x000000000000000000000000000000000000dEaD";

// A deliberate regression: a one-turn hold of twice the bound fails the same
// measurement, whatever the collector did around it.
{
  const r = await longestGap(async () => { await new Promise((ok) => setImmediate(ok)); spinCpu(2 * BOUND_MS); });
  ok(r.worst >= BOUND_MS, `a deliberate ${2 * BOUND_MS} ms hold measures past the ${BOUND_MS} ms bound (measured ${r.worst} ms: ${r.desc})`);
  // A hold off the CPU: the thread blocked in a synchronous wait.
  if (blockingWaitVisible()) {
    const w = await longestGap(async () => { await new Promise((ok) => setImmediate(ok)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2 * BOUND_MS); });
    ok(w.worst >= BOUND_MS, `a deliberate ${2 * BOUND_MS} ms blocking wait measures past the ${BOUND_MS} ms bound (measured ${w.worst} ms: ${w.desc})`);
  } else console.log("# the host's cores are saturated: a blocking wait cannot be told from a run-queue wait now, so the blocking-wait control does not run");
}

// ---------------------------------------------------------------- (a) the export
{
  const sellers = [];
  for (let s = 0; s < 4; s++) {
    const origin = `https://slices-${s}.example`;
    const tools = Array.from({ length: 400 }, (_, i) => ({ seller: origin, method: "POST", route: `/api/t${i}`, slug: `t${i}`, name: `Tool ${i}`, description: "Returns a value.", category: "data", tags: [], price: 0.002, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": PAY } }));
    sellers.push([origin, { manifest: { name: `Seller ${s}`, homepage: origin }, tools, fetchedAt: Date.now(), error: null, history: [1, 1, 1] }]);
  }
  idx.__testSeedCache(sellers);
  // A verdict that costs 0.5 ms a row: 500 rows of it were 250 ms in one turn.
  let verdicts = 0, prepared = 0;
  const remoteExecutable = (t) => { verdicts++; spin(0.5); return t.route.length % 2 === 0; };
  const run = async (handler) => {
    const chunks = [];
    const res = { headersSent: false, destroyed: false, status() { return res; }, set() { return res; }, json(b) { chunks.push(JSON.stringify(b)); return res; }, write(c) { chunks.push(c); return true; }, end(c) { if (c) chunks.push(c); return res; }, on() { return res; }, once() { return res; }, off() { return res; }, destroy() {} };
    const req = { headers: { host: "agent402.railway.internal", authorization: "Bearer " + "t".repeat(32) } };
    const { worst, desc } = await longestGap(() => handler(req, res));
    return { worst, desc, body: chunks.join("") };
  };
  const base = { getCatalog: () => ({}), baseUrl: "https://agent402.tools", getNetworks: () => [], getReadiness: () => ({ ready: true }), remoteExecutable };
  const { worst, desc, body } = await run(ex.decideIndexExportHandler({ ...base, prepare: async () => { prepared++; } }));
  const rows = body.trim().split("\n");
  ok(prepared === 1 && verdicts === 1600 && rows.length === 1601 && JSON.parse(rows.at(-1)).rows === 1600, `the export streams every row once after its prepare step (${rows.length - 1} rows, ${verdicts} verdicts)`);
  ok(worst < BOUND_MS, `with a 0.5 ms verdict per row the export never holds the loop past ${BOUND_MS} ms (longest ${worst} ms: ${desc})`);
  // The same bytes as the rows read in one turn.
  const all = [];
  for await (const r of ex.unifiedRows({ catalog: {}, baseUrl: "https://agent402.tools", remoteExecutable, sliceMs: Infinity })) all.push(JSON.stringify(r));
  ok(all.join("\n") === rows.slice(0, -1).join("\n"), "the sliced export's rows are byte-identical to the rows taken in one turn");
  for (const [o] of sellers) idx._cacheForTests().delete(o);
}

// ---------------------------------------------------------------- (b) the crawl
{
  // A FastAPI-shaped document: every operation's request and response read
  // through local $refs, the work resolveLocalRefs does twice per operation.
  const openapiFor = (o, n) => {
    const paths = {}, schemas = {};
    for (let i = 0; i < n; i++) {
      schemas[`In${i}`] = { type: "object", required: ["q", "limit"], properties: { q: { type: "string" }, limit: { type: "integer" }, filter: { $ref: "#/components/schemas/Filter" } } };
      schemas[`Out${i}`] = { type: "object", required: ["items"], properties: { items: { type: "array", items: { $ref: "#/components/schemas/Item" } }, next: { type: "string" } } };
      paths[`/api/op${i}`] = { post: { operationId: `op${i}`, summary: `Operation ${i}`, description: "Looks something up.", tags: ["data"], "x-payment-info": { price: { mode: "fixed", currency: "USD", amount: "0.002" } },
        requestBody: { content: { "application/json": { schema: { $ref: `#/components/schemas/In${i}` } } } },
        responses: { 200: { description: "ok", content: { "application/json": { schema: { $ref: `#/components/schemas/Out${i}` } } } } } } };
    }
    schemas.Filter = { type: "object", properties: { from: { type: "string" }, to: { type: "string" }, tags: { type: "array", items: { type: "string" } } } };
    schemas.Item = { type: "object", required: ["id"], properties: { id: { type: "string" }, score: { type: "number" }, meta: { $ref: "#/components/schemas/Filter" } } };
    return { openapi: "3.1.0", info: { title: "Big seller" }, servers: [{ url: o }], paths, components: { schemas } };
  };
  const OPS = Number(process.env.LOOP_SLICE_OPS || 1500);
  const origins = Array.from({ length: 12 }, (_, i) => `https://big-doc-${i}.example`);
  const served = new Map();
  const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "2000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
  for (const o of origins) {
    served.set(`${o}/.well-known/x402`, JSON.stringify({ x402Version: 2, name: "Big seller", resources: [{ resource: `${o}/api/op0`, method: "POST", description: "Operation 0", price: "$0.002", accepts }] }));
    served.set(`${o}/openapi.json`, JSON.stringify(openapiFor(o, OPS)));
  }
  // Which loop iteration read each OpenAPI body: a counter the check phase
  // advances once per iteration, read when the body is turned into text to
  // parse (a String object whose toString notes the read).
  let iteration = 0, counting = true;
  const advance = () => { iteration++; if (counting) setImmediate(advance); };
  const docReads = [];
  class NotedBody extends String { toString() { docReads.push(iteration); return super.toString(); } }
  idx.__setCrawlFetchForTest(async (url) => {
    await new Promise((r) => setTimeout(r, 1)); // a network read ends a turn
    const hit = served.get(url);
    if (hit === undefined) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422 });
    return { html: url.endsWith("/openapi.json") ? new NotedBody(hit) : hit, finalUrl: url, validators: null };
  });
  idx.__setProbeFetchForTest(async () => { throw new Error("no quote probes offline"); });
  const doc = openapiFor(origins[0], OPS);
  const t0 = oursMs();
  const direct = idx.normaliseOpenapiTools(doc, origins[0]);
  const oneTurnMs = Math.round(oursMs() - t0);
  setImmediate(advance);
  const { worst, desc: crawlDesc } = await longestGap(() => Promise.all(origins.map((o) => idx.__crawlSellerForTest(o))));
  counting = false;
  // The reads all complete in one timers phase here, as concurrent network
  // reads do; each document is parsed in a lane turn of its own.
  ok(docReads.length === origins.length && new Set(docReads).size === docReads.length, `the ${origins.length} concurrent crawls parse their documents in ${new Set(docReads).size} different loop iterations, one each (${docReads.length} parses)`);
  const cache = idx._cacheForTests();
  const crawled = origins.map((o) => cache.get(o));
  ok(crawled.every((e) => e && !e.error && e.tools.length >= OPS), `every concurrent crawl lands with its ${OPS} operations (${crawled.map((e) => e?.tools?.length).join(",")})`);
  // Relative to this machine: one and a half one-turn normalises. In one turn
  // each, the twelve crawls held the loop for seven to eleven of them; with the
  // documents parsed back to back in the iteration their reads completed in,
  // for about two (all twelve parses). Through the lane an iteration holds at
  // most one parse or one slice.
  const crawlBound = Math.max(60, Math.round(1.5 * oneTurnMs));
  ok(worst < crawlBound, `${origins.length} concurrent crawls of ${OPS}-operation documents (one normalise is ${oneTurnMs} ms in one turn) never hold the loop past ${crawlBound} ms (longest ${worst} ms: ${crawlDesc})`);
  // The rows the crawl derived are the rows the one-turn normaliser derives.
  const rowsOf = (tools) => JSON.stringify(tools.filter((t) => t.route !== "/api/op0").map(({ seller, method, route, slug, name, description, price, requestContract, responseContract }) => ({ seller, method, route, slug, name, description, price, requestContract, responseContract })));
  ok(rowsOf(crawled[0].tools) === rowsOf(direct), "the sliced normaliser's rows equal the one-turn normaliser's");
  idx.__setCrawlFetchForTest(null);
  idx.__setProbeFetchForTest(null);
}

// ------------------------------------------------- (d) one very large entry
// One seller lists over 100k tools (a 35 MB row). Its projection, line,
// hash and parse each ran as one call of 50-370 ms on the persist and pull
// paths; the across-turns forms must equal the one-call forms exactly.
{
  const S = idx.__testSlices();
  const N = Number(process.env.LOOP_SLICE_TOOLS || 150_000);
  const odd = ["say \"hi\"", "back\\slash\\", "\\\"", "]}{[", "日本語の説明", "emoji 😀 pair", "lone \ud800 high", "nul \u0000 byte", "tab\tnew\nline"];
  // An own "__proto__" key, as JSON.parse makes one (an object literal would set the prototype instead).
  const PROTO_KEYED = JSON.parse('{"__proto__": {"x": 1}}');
  const tools = Array.from({ length: N }, (_, i) => ({
    route: `/api/r${i}`, slug: `r${i}`, name: odd[i % odd.length] + i, price: i % 3 ? "$0.001" : 0.0015,
    description: "日".repeat(20 + (i % 7)) + "x".repeat(i % 500 === 0 ? 900 : 10), tags: i % 1000 === 0 ? Array.from({ length: 12 }, (_, k) => `t${k}`) : ["a"],
    inputSchema: { type: "object", properties: { q: { type: "string" } } }, nested: [[1, 2.5, -0, 1e21], PROTO_KEYED], ok: i % 2 === 0, none: null,
  }));
  tools[7] = undefined; // a hole-like element serialises as null
  const v = { manifest: { name: "Huge seller", description: "d", capabilities: { tools: N } }, tools, fetchedAt: 1700000000123, error: null, source: "crawl", history: [1, 0, 1], paywall: null, updatedAt: 1700000000999 };
  const origin = "https://huge.example";
  const tick = S.sliceClock();

  const t0 = oursMs();
  const e1 = S.persistedEntryOf(v);
  const line1 = JSON.stringify([origin, e1]);
  const oneProjectAndLine = oursMs() - t0;
  const { out: e2, worst: wProject, cpu: cProject, desc: dProject } = await longestGap(() => S.persistedEntryOfSliced(v, tick));
  ok(JSON.stringify([origin, e2]) === line1, "the sliced projection of a large entry equals the one-call projection");
  const { out: pieces, worst: wPieces, cpu: cPieces } = await longestGap(() => S.linePieces(origin, e1, tick));
  ok(pieces.join("") === line1, `the line built in ${pieces.length} pieces is byte-identical to JSON.stringify([origin, entry]) (${(line1.length / 1048576).toFixed(0)} MB)`);
  const { out: h2, worst: wHash, cpu: cHash } = await longestGap(() => S.hashPieces(pieces, tick));
  ok(h2 === S.lineHash(line1), "hashing the pieces in order gives the hash of the joined line (no piece splits a character)");
  ok((await S.persistedHashSliced(origin, v, tick)) === S.persistedHashOf(origin, v), "the sliced persisted hash equals the one-call persisted hash");

  // The pull parses a row as the database renders it ("key": value, ", ").
  const rendered = JSON.stringify(e1).replace(/("(?:[^"\\]|\\.)*")|([:,])/g, (m, str, punct) => (str ? str : punct + " "));
  const t1 = oursMs();
  const direct = JSON.parse(rendered);
  const oneParse = oursMs() - t1;
  const { out: parsed, worst: wParse, cpu: cParse } = await longestGap(() => S.parseJsonSliced(rendered, tick));
  ok(JSON.stringify(parsed) === JSON.stringify(direct) && Object.keys(parsed).join() === Object.keys(direct).join(), "the sliced parse of a large rendered row equals JSON.parse (values and key order)");
  ok(Object.prototype.hasOwnProperty.call(parsed.tools[0].nested[1], "__proto__") && Object.getPrototypeOf(parsed.tools[0].nested[1]) === Object.prototype, "a \"__proto__\" key stays an own data property, as JSON.parse leaves it");
  const proto = JSON.stringify({ a: 1, ["__proto__"]: Array.from({ length: 70_000 }, (_, i) => ({ i, s: "x".repeat(10) })), z: [] });
  const protoParsed = await S.parseJsonSliced(proto, tick);
  ok(JSON.stringify(protoParsed) === proto && Array.isArray(Object.getOwnPropertyDescriptor(protoParsed, "__proto__")?.value) && Object.getPrototypeOf(protoParsed) === Object.prototype, "a large top-level \"__proto__\" array is put back as an own property");
  let threw = null;
  try { await S.parseJsonSliced(rendered.slice(0, -2), tick); } catch (err) { threw = err; }
  ok(threw instanceof SyntaxError, "a truncated large text throws a SyntaxError, as JSON.parse does");
  const dup = `{"tools": [${'{"a": 1}, '.repeat(120_000)}{"a": 2}], "tools": [3]}`;
  ok(JSON.stringify(await S.parseJsonSliced(dup, tick)) === JSON.stringify(JSON.parse(dup)), "a text with a repeated key is parsed by JSON.parse whole (last key wins)");
  // An array then a scalar under one key: the array put back after the
  // skeleton parse would overwrite the scalar that JSON.parse keeps.
  const dupScalar = `{"tools": [${"1, ".repeat(600_000)}1], "tools": 5}`;
  const dupScalarParsed = await S.parseJsonSliced(dupScalar, tick);
  ok(dupScalar.length >= 1_048_576 && dupScalarParsed.tools === 5 && JSON.stringify(dupScalarParsed) === JSON.stringify(JSON.parse(dupScalar)), `a large array then a scalar under one key reads the scalar, as JSON.parse does (got ${Array.isArray(dupScalarParsed.tools) ? `an array of ${dupScalarParsed.tools.length}` : JSON.stringify(dupScalarParsed.tools)})`);

  // Bounded: each sliced step holds the loop for a slice, not for the whole entry.
  const sliceBound = Math.max(60, Math.min(BOUND_MS, oneProjectAndLine / 2, oneParse / 2));
  const worstAll = Math.max(wProject, wPieces, wHash, wParse);
  ok(worstAll < sliceBound, `projection, line, hash and parse of the large entry never hold the loop past ${Math.round(sliceBound)} ms (one-call projection+line ${Math.round(oneProjectAndLine)} ms, parse ${Math.round(oneParse)} ms; longest ${worstAll} ms: ${wProject}/${wPieces}/${wHash}/${wParse}; main-thread CPU in each longest gap ${cProject}/${cPieces}/${cHash}/${cParse} ms; projection ${dProject})`);
}

console.log(`\ntest-loop-slices: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
