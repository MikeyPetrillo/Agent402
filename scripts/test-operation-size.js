#!/usr/bin/env node
// An OpenAPI operation too large for its readers is recorded and not read, and
// every other operation is read exactly as before (src/operation-size.js).
//
// The per-operation readers (payment, resolveLocalRefs and the contracts, the
// probe example) read every key of every container they open in one crawl
// step: one operation of 600,000 keys held a step for about 600 ms. An
// operation that reaches a container of more than OPERATION_CONTAINER_MAX
// entries, in its own subtree or through its references, is oversized. This
// suite checks, on both parse paths (in place, and the off-loop builder):
//   - an operation at the cap is read, one entry past it is not, and the walk
//     counts it and logs one line naming the document by its hash;
//   - a large container reached only through a $ref chain (and through a
//     reference cycle) makes the operations that reach it oversized and no
//     other; one that no operation reaches, and the paths map itself, make
//     nothing oversized;
//   - the payment-signal, probe-example and annotation walks skip what the
//     rows walk skips, and read everything else as before;
//   - the off-loop builder lists every large container (the parser child opens
//     one it would otherwise send whole), so a document with none is decided
//     with no walk;
//   - the rows walk's longest step over an oversized operation is a fraction
//     of the one stretch its readers took.
// Byte-equal output for operations under the cap is also checked against the
// previous head on real seller documents (see the commit that added this).
// Offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/loopback-only-preload.js"; // nothing here reaches a real host
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { leastOurs, oursMs } from "./lib/ours-clock.js";

process.env.FREE_MODE = "true";
const idx = await import("../src/x402-index.js");
const { parseOffLoop, builtLargeOf, stopCrawlParse, LARGE_CONTAINER_OVER } = await import("../src/crawl-parse.js");
const { OPERATION_CONTAINER_MAX, OPERATION_CONTAINER_LARGEST_SEEN, OPERATION_TOO_LARGE, operationOversizedSteps } = await import("../src/operation-size.js");
const { resolveLocalRefs } = await import("../src/openapi-deref.js");
const { responseContractOf } = await import("../src/response-contract.js");
const { requestContractOf } = await import("../src/request-contract.js");

let passed = 0;
const ok = (name, fn) => { fn(); passed++; console.log(`  ok ${name}`); };
const okAsync = async (name, fn) => { await fn(); passed++; console.log(`  ok ${name}`); };
const ORIGIN = "https://seller.example";
const run = (gen) => { for (;;) { const r = gen.next(); if (r.done) return r.value; } };
const oversized = (op, doc) => run(operationOversizedSteps(op, doc));
const routesOf = (rows) => rows.map((r) => `${r.method} ${r.route}`).sort();
const keysObject = (n, prefix = "x-k") => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, 1]));
const capture = async (fn) => {
  const lines = [], was = console.warn;
  console.warn = (...a) => lines.push(a.join(" "));
  try { return { value: await fn(), lines }; } finally { console.warn = was; }
};
// Both parse paths for one document text: in place and through the builder.
async function bothParses(text) {
  const r = await parseOffLoop(text, {});
  assert.equal(r?.ok, true, `off-loop parse: ${r?.reason || "no answer"}`);
  return [["in place", JSON.parse(text)], ["off loop", r.value]];
}

console.log("cap and measurement");
ok("the cap is the builder's threshold, at least seven times the largest real container", () => {
  assert.equal(OPERATION_CONTAINER_MAX, LARGE_CONTAINER_OVER);
  assert.ok(OPERATION_CONTAINER_MAX >= 7 * OPERATION_CONTAINER_LARGEST_SEEN);
});

console.log("at the cap, one past it");
{
  const doc = {
    openapi: "3.1.0",
    paths: {
      "/at-cap": { post: { summary: "at cap", "x-price": "0.01", ...keysObject(OPERATION_CONTAINER_MAX - 2) } },
      "/past-cap": { post: { summary: "past cap", "x-price": "0.02", ...keysObject(OPERATION_CONTAINER_MAX - 1, "x-pay-") } },
      "/enum-at": { get: { summary: "enum at", "x-price": "0.03", parameters: [{ name: "q", in: "query", required: true, schema: { type: "string", enum: Array.from({ length: OPERATION_CONTAINER_MAX }, (_, i) => `v${i}`) } }] } },
      "/enum-past": { get: { summary: "enum past", "x-price": "0.04", parameters: [{ name: "q", in: "query", required: true, schema: { type: "string", enum: Array.from({ length: OPERATION_CONTAINER_MAX + 1 }, (_, i) => `v${i}`) } }] } },
      "/plain": { get: { summary: "plain", "x-price": "0.05" } },
    },
  };
  const text = JSON.stringify(doc);
  for (const [path, parsed] of await bothParses(text)) {
    await okAsync(`${path}: an operation at the cap is read, one past it is not, counted and named`, async () => {
      assert.equal(Object.keys(parsed.paths["/at-cap"].post).length, OPERATION_CONTAINER_MAX);
      assert.equal(Object.keys(parsed.paths["/past-cap"].post).length, OPERATION_CONTAINER_MAX + 1);
      const before = idx.crawlDerivationStats().operationsTooLarge;
      const { value: rows, lines } = await capture(() => idx.normaliseOpenapiTools(parsed, ORIGIN));
      assert.deepEqual(routesOf(rows), ["GET /enum-at", "GET /plain", "POST /at-cap"]);
      assert.equal(rows.find((r) => r.route === "/at-cap").price, "$0.01");
      assert.deepEqual(rows.find((r) => r.route === "/enum-at").requestContract !== undefined, true);
      assert.equal(idx.crawlDerivationStats().operationsTooLarge - before, 2);
      const named = lines.filter((l) => l.includes(OPERATION_TOO_LARGE));
      assert.equal(named.length, 1, lines.join("\n"));
      const hash = createHash("sha256").update(ORIGIN).digest("hex").slice(0, 8);
      assert.match(named[0], new RegExp(`crawl walk rows ${hash} openapi: 2 operations not read \\(${OPERATION_TOO_LARGE}`));
      assert.ok(!named[0].includes("seller.example"), "never the host");
    });
    ok(`${path}: the other walks skip the same operations`, () => {
      const examples = idx.openapiProbeExamples(parsed, ORIGIN, new Map());
      assert.ok(examples instanceof Map);
      // The at-cap operation's keys holding "402" are scanned; the past-cap
      // operation's "x-pay-" keys, which the scan would flag, are not.
      const unknown = idx.unknownPaymentishKeys(parsed);
      assert.ok(unknown.includes("x-k402"));
      assert.ok(!unknown.some((k) => k.startsWith("x-pay-")));
      assert.equal(idx.openapiHasPaymentSignal(parsed), true);
    });
  }
}

console.log("a large container reached only by reference");
{
  const big = Array.from({ length: OPERATION_CONTAINER_MAX + 50 }, (_, i) => i);
  const doc = {
    openapi: "3.1.0",
    paths: {
      "/reaches": { post: { summary: "reaches", "x-price": "0.01", requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Mid" } } } } } },
      "/cycle": { post: { summary: "cycle", "x-price": "0.02", requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/A" } } } } } },
      "/clean-cycle": { post: { summary: "clean cycle", requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/C" } } } } } },
      "/clean": { get: { summary: "clean", parameters: [{ name: "id", in: "query", required: true, schema: { $ref: "#/components/schemas/Small" } }] } },
      "/also-reaches": { get: { summary: "also", "x-price": "0.03", responses: { 200: { content: { "application/json": { schema: { $ref: "#/components/schemas/B" } } } } } } },
    },
    components: {
      schemas: {
        Mid: { type: "object", properties: { v: { $ref: "#/components/schemas/Big" } } },
        Big: { type: "integer", enum: big },
        A: { type: "object", properties: { b: { $ref: "#/components/schemas/B" } } },
        B: { type: "object", properties: { a: { $ref: "#/components/schemas/A" }, v: { $ref: "#/components/schemas/Mid" } } },
        C: { type: "object", properties: { d: { $ref: "#/components/schemas/D" } } },
        D: { type: "object", properties: { c: { $ref: "#/components/schemas/C" } } },
        Small: { type: "string" },
        Unreached: { type: "integer", enum: big },
      },
    },
  };
  for (const [path, parsed] of await bothParses(JSON.stringify(doc))) {
    await okAsync(`${path}: operations that reach it (chain and cycle) are oversized, the rest are read`, async () => {
      const { value: rows } = await capture(() => idx.normaliseOpenapiTools(parsed, ORIGIN));
      assert.deepEqual(routesOf(rows), ["GET /clean", "POST /clean-cycle"]);
      // No operation that is read is priced, so the document does not
      // distinguish paid operations: no row carries `paid`.
      assert.ok(rows.every((r) => !("paid" in r)));
      for (const [p, verb, want] of [["/reaches", "post", true], ["/cycle", "post", true], ["/also-reaches", "get", true], ["/clean-cycle", "post", false], ["/clean", "get", false]]) {
        assert.equal(oversized(parsed.paths[p][verb], parsed), want, p);
      }
    });
  }
  // The same document without the reachable one: a large container remains
  // (Unreached) that no operation reaches. Its rows equal those of the
  // document with no large container at all, where no operation is walked.
  const clean = structuredClone(doc);
  clean.components.schemas.Big = { type: "integer", enum: [1, 2, 3] };
  const none = structuredClone(clean);
  none.components.schemas.Unreached = { type: "integer", enum: [1, 2, 3] };
  const [[, noneParsed]] = await bothParses(JSON.stringify(none));
  const want = JSON.stringify(idx.normaliseOpenapiTools(noneParsed, ORIGIN));
  for (const [path, parsed] of await bothParses(JSON.stringify(clean))) {
    await okAsync(`${path}: a large container no operation reaches makes nothing oversized`, async () => {
      const { value: rows, lines } = await capture(() => idx.normaliseOpenapiTools(parsed, ORIGIN));
      assert.equal(rows.length, 5);
      assert.equal(JSON.stringify(rows), want);
      assert.ok(!lines.some((l) => l.includes(OPERATION_TOO_LARGE)));
    });
  }
  const manyPaths = { openapi: "3.1.0", paths: Object.fromEntries(Array.from({ length: OPERATION_CONTAINER_MAX + 10 }, (_, i) => [`/p${i}`, { get: { summary: `p${i}`, "x-price": "0.01" } }])) };
  for (const [path, parsed] of await bothParses(JSON.stringify(manyPaths))) {
    await okAsync(`${path}: the paths map past the cap is not an operation's container`, async () => {
      const { value: rows, lines } = await capture(() => idx.normaliseOpenapiTools(parsed, ORIGIN));
      assert.equal(rows.length, OPERATION_CONTAINER_MAX + 10);
      assert.ok(!lines.some((l) => l.includes(OPERATION_TOO_LARGE)));
    });
  }
}

console.log("the builder lists large containers");
await okAsync("a light array past the cap is opened by the child and listed; a document with none lists none", async () => {
  // Small numbers: under the largest piece weight, the child would send it whole.
  const filler = Array.from({ length: 4000 }, (_, i) => ({ name: `n${i}`, value: "v".repeat(60) }));
  const enumArr = Array.from({ length: OPERATION_CONTAINER_MAX + 1 }, () => 0);
  const withLarge = JSON.stringify({ openapi: "3.1.0", filler, paths: { "/a": { get: { parameters: [{ name: "q", in: "query", schema: { enum: enumArr } }] } } } });
  assert.ok(withLarge.length >= 256 * 1024);
  const r = await parseOffLoop(withLarge, {});
  assert.equal(r.ok, true);
  const listed = builtLargeOf(r.value);
  assert.equal(listed.length, 1);
  assert.equal(listed[0], r.value.paths["/a"].get.parameters[0].schema.enum);
  const without = JSON.stringify({ openapi: "3.1.0", filler, paths: { "/a": { get: { summary: "a" } } } });
  const r2 = await parseOffLoop(without, {});
  assert.deepEqual(builtLargeOf(r2.value), []);
  assert.equal(builtLargeOf(JSON.parse(without)), undefined, "an in-place parse has no list (it is scanned)");
});

console.log("the step an oversized operation costs");
await okAsync("the rows walk's longest step is a fraction of the readers' one stretch", async () => {
  const n = 120_000;
  const doc = { openapi: "3.1.0", paths: { "/huge": { get: { summary: "huge", "x-price": "0.01", ...keysObject(n) } }, "/plain": { get: { summary: "plain", "x-price": "0.01" } } } };
  for (const [path, parsed] of await bothParses(JSON.stringify(doc))) {
    const op = parsed.paths["/huge"].get;
    // The stretch the readers took for this operation before (the control).
    const control = leastOurs(() => {
      idx.openapiOperationPayment(op);
      responseContractOf(resolveLocalRefs(op, parsed));
      requestContractOf(resolveLocalRefs(op, parsed));
    }).ms;
    // The longest step of the rows walk, the least of three walks (each on a
    // fresh parse in place, so nothing is remembered between them).
    let longest = Infinity;
    for (let k = 0; k < 3; k++) {
      const fresh = path === "off loop" ? (await parseOffLoop(JSON.stringify(doc), {})).value : JSON.parse(JSON.stringify(doc));
      const gen = idx._normaliseOpenapiToolsStepsForTest(fresh, ORIGIN);
      let worst = 0;
      const was = console.warn; console.warn = () => {};
      try {
        for (;;) {
          const t = oursMs();
          const r = gen.next();
          worst = Math.max(worst, oursMs() - t);
          if (r.done) { assert.deepEqual(routesOf(r.value), ["GET /plain"]); break; }
        }
      } finally { console.warn = was; }
      longest = Math.min(longest, worst);
    }
    assert.ok(longest * 3 < control, `${path}: longest step ${longest.toFixed(1)} ms against the readers' ${control.toFixed(1)} ms`);
    console.log(`    ${path}: longest step ${longest.toFixed(1)} ms, readers' stretch ${control.toFixed(1)} ms`);
  }
});

stopCrawlParse();
console.log(`\n${passed} passed`);
process.exit(0);
