// scripts/test-compression-kit.js
// Direct handler tests for src/tools/compression-kit.js. No server needed.
// Covers: happy paths, every algorithm round-trips, error contracts
// (statusCode=400 on bad input), the zip-bomb guard, and the
// "each tool answers its own example" invariant the CI suite cares about.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { gzipSync, brotliCompressSync } from "node:zlib";
import * as compressionKit from "../src/tools/compression-kit.js";
const { COMPRESSION_TOOLS } = compressionKit;

let passed = 0;
let failed = 0;
function ok(cond, msg) {
  if (cond) {
    console.log("ok -", msg);
    passed++;
  } else {
    console.error("FAIL -", msg);
    failed++;
  }
}
async function throws(fn, statusCode, msg) {
  try {
    await fn();
    console.error("FAIL -", msg, "(expected throw, got none)");
    failed++;
  } catch (e) {
    if (statusCode && e.statusCode !== statusCode) {
      console.error("FAIL -", msg, `(expected statusCode=${statusCode}, got ${e.statusCode})`);
      failed++;
    } else {
      console.log("ok -", msg);
      passed++;
    }
  }
}

const bySlug = Object.fromEntries(COMPRESSION_TOOLS.map((t) => [t.slug, t]));

// ============================================================================
// gzip + gunzip — round-trip both text and binary.
// ============================================================================
const gzip = bySlug["gzip"];
const gunzip = bySlug["gunzip"];

const text = "the quick brown fox jumps over the lazy dog";
const compressed = await gzip.handler({ input: text });
ok(compressed.algorithm === "gzip", "gzip: algorithm field present");
ok(compressed.inputBytes === Buffer.byteLength(text), "gzip: inputBytes matches");
ok(compressed.outputBytes > 0, "gzip: outputBytes > 0");
ok(typeof compressed.output === "string" && compressed.output.length > 0, "gzip: output is a string");

const round = await gunzip.handler({ input: compressed.output });
ok(round.output === text, "gzip→gunzip: round-trip preserves text");
ok(round.outputBytes === compressed.inputBytes, "gunzip: outputBytes matches original");

// Compression level honored.
const lvl1 = await gzip.handler({ input: text.repeat(20), level: 1 });
const lvl9 = await gzip.handler({ input: text.repeat(20), level: 9 });
ok(lvl9.outputBytes <= lvl1.outputBytes, "gzip: level=9 ratio ≤ level=1 ratio");

// Binary round-trip via base64.
const binary = Buffer.from([0x00, 0xff, 0x10, 0x20, 0x7f, 0x80, 0xaa, 0x55]).toString("base64");
const compBin = await gzip.handler({ input: binary, inputFormat: "base64" });
const roundBin = await gunzip.handler({ input: compBin.output, outputFormat: "base64" });
ok(roundBin.output === binary, "gzip→gunzip: binary round-trip preserves bytes");

// Hex input also works.
const hexCompressed = await gzip.handler({ input: "deadbeef", inputFormat: "hex" });
const hexRound = await gunzip.handler({ input: hexCompressed.output, outputFormat: "hex" });
ok(hexRound.output === "deadbeef", "gzip→gunzip: hex round-trip");

// ============================================================================
// brotli round-trip.
// ============================================================================
const bro = bySlug["brotli-compress"];
const broDec = bySlug["brotli-decompress"];

const broCompressed = await bro.handler({ input: text });
ok(broCompressed.algorithm === "brotli", "brotli: algorithm field present");
ok(broCompressed.outputBytes > 0, "brotli: outputBytes > 0");
const broRound = await broDec.handler({ input: broCompressed.output });
ok(broRound.output === text, "brotli→brotli-decompress: round-trip preserves text");

// brotli quality honored.
const q0 = await bro.handler({ input: text.repeat(10), quality: 0 });
const q11 = await bro.handler({ input: text.repeat(10), quality: 11 });
ok(q11.outputBytes <= q0.outputBytes, "brotli: quality=11 ratio ≤ quality=0 ratio");

// ============================================================================
// compress-compare reports all three algorithms.
// ============================================================================
const cmp = bySlug["compress-compare"];
const cmpRes = await cmp.handler({ input: text.repeat(5) });
ok(cmpRes.inputBytes === Buffer.byteLength(text.repeat(5)), "compress-compare: inputBytes correct");
ok(Array.isArray(cmpRes.results) && cmpRes.results.length === 3, "compress-compare: three results");
const algos = new Set(cmpRes.results.map((r) => r.algorithm));
ok(algos.has("gzip") && algos.has("brotli") && algos.has("deflate"), "compress-compare: all three algos present");
ok(["gzip", "brotli", "deflate"].includes(cmpRes.best), "compress-compare: best is a known algorithm");
// Best should be the smallest output (sorted asc).
ok(cmpRes.results[0].outputBytes <= cmpRes.results[1].outputBytes, "compress-compare: results sorted ascending");
ok(cmpRes.results[0].algorithm === cmpRes.best, "compress-compare: best matches first result");

// ============================================================================
// Error contracts — every failure mode returns statusCode=400, never 500.
// ============================================================================
await throws(() => gzip.handler({}), 400, "gzip: missing input → 400");
await throws(() => gzip.handler({ input: 42 }), 400, "gzip: non-string input → 400");
await throws(() => gzip.handler({ input: "hi", level: 0 }), 400, "gzip: level=0 out of range → 400");
await throws(() => gzip.handler({ input: "hi", level: 10 }), 400, "gzip: level=10 out of range → 400");
await throws(() => gzip.handler({ input: "hi", inputFormat: "wat" }), 400, "gzip: bad inputFormat → 400");
await throws(() => gzip.handler({ input: "not!base64!", inputFormat: "base64" }), 400, "gzip: invalid base64 → 400");
await throws(() => gzip.handler({ input: "not-hex-zzz", inputFormat: "hex" }), 400, "gzip: invalid hex → 400");

await throws(() => gunzip.handler({}), 400, "gunzip: missing input → 400");
await throws(() => gunzip.handler({ input: Buffer.from("this is not gzipped").toString("base64") }), 400, "gunzip: non-gzip bytes → 400");

await throws(() => bro.handler({}), 400, "brotli-compress: missing input → 400");
await throws(() => bro.handler({ input: "hi", quality: -1 }), 400, "brotli-compress: quality=-1 → 400");
await throws(() => bro.handler({ input: "hi", quality: 12 }), 400, "brotli-compress: quality=12 → 400");

await throws(() => broDec.handler({}), 400, "brotli-decompress: missing input → 400");
await throws(() => broDec.handler({ input: Buffer.from("not brotli").toString("base64") }), 400, "brotli-decompress: non-brotli bytes → 400");

await throws(() => cmp.handler({}), 400, "compress-compare: missing input → 400");

// ============================================================================
// Zip-bomb guard — verify the 10MB cap rejects oversize inputs.
// (We don't fabricate an actual bomb; we just confirm the limit is enforced
// on the input side, which is what stops a malicious caller burning CPU.)
// ============================================================================
const oversize = "a".repeat(11 * 1024 * 1024);
await throws(() => gzip.handler({ input: oversize }), 400, "gzip: oversize input rejected (>10MB)");
await throws(() => bro.handler({ input: oversize }), 400, "brotli-compress: oversize input rejected (>10MB)");

// ============================================================================
// The answer as JSON writes it. 10 MiB of NUL bytes gzip to about 10 KB and
// were answered as 60 MB of JSON (each NUL is written \u0000), a 13.6 KB free
// call turned into a 63 MB answer. utf8 text is held to the 10 MB cap as JSON
// writes it (413, before the answer is built); base64 still answers.
// ============================================================================
{
  const nul = Buffer.alloc(10 * 1024 * 1024 - 1);
  const cases = [
    ["gunzip", gunzip, gzipSync(nul, { level: 9 }).toString("base64")],
    ["brotli-decompress", broDec, brotliCompressSync(nul).toString("base64")],
  ];
  for (const [slug, tool, input] of cases) {
    let answer = null, err = null;
    try { answer = await tool.handler({ input, outputFormat: "utf8" }); } catch (e) { err = e; }
    const bytes = answer ? Buffer.byteLength(JSON.stringify(answer)) : 0;
    ok(err?.statusCode === 413 && /base64/.test(err.message), `${slug}: ${Math.round(input.length / 1024)} KB of compressed NUL bytes as utf8 is refused 413 (got ${err ? `${err.statusCode} ${err.message.slice(0, 80)}` : `an answer of ${bytes} bytes`})`);
    const b64 = await tool.handler({ input, outputFormat: "base64" });
    ok(b64.outputBytes === nul.length && Buffer.from(b64.output, "base64").equals(nul), `${slug}: the same payload as base64 still answers`);
  }
  // Controls: text at the cap answers as before, and text whose escapes would
  // carry it past the cap is the only text refused.
  const prose = Buffer.from("The quick brown fox.\n".repeat(400_000)); // 8.4 MB, 9 MB as JSON
  const proseOut = await gunzip.handler({ input: gzipSync(prose).toString("base64") });
  ok(proseOut.output === prose.toString("utf8"), "gunzip: 8 MB of prose with line breaks still answers as utf8");
  const ctrl = Buffer.alloc(2 * 1024 * 1024, 1); // 2 MB of U+0001, 12 MB as JSON
  await throws(() => broDec.handler({ input: brotliCompressSync(ctrl).toString("base64") }), 413, "brotli-decompress: 2 MB of control characters (12 MB as JSON) is refused");
  const ctrlSmall = Buffer.alloc(1024 * 1024, 1); // 6 MB as JSON
  ok((await broDec.handler({ input: brotliCompressSync(ctrlSmall).toString("base64") })).output.length === ctrlSmall.length, "brotli-decompress: 1 MB of control characters (6 MB as JSON) still answers as utf8");
  // The count is the length JSON.stringify writes, escape by escape.
  const samples = ["", "plain", "q\"b\\s", "\u0000\u0001\u001f\b\t\n\f\r", "é€😀", "\ud800x", "x\udc00", "\u007f  ", Buffer.from([0xff, 0xfe, 0xc3]).toString("utf8")];
  for (const s of samples) ok(typeof compressionKit.jsonTextBytes === "function" && compressionKit.jsonTextBytes(s) === Buffer.byteLength(JSON.stringify(s)), `jsonTextBytes(${JSON.stringify(s)}) equals the bytes JSON.stringify writes`);
}

// The work runs off the event loop: 90 KB through brotli's top quality held it
// about 150 ms.
{
  const { gapMeter } = await import("./lib/ours-clock.js");
  const text = JSON.stringify(Array.from({ length: 30_000 }, (_, i) => i * 7919));
  for (const tool of [bro, cmp]) {
    const g = gapMeter(2, { lessCollector: true });
    await new Promise((r) => setTimeout(r, 10));
    await tool.handler({ input: text });
    await new Promise((r) => setTimeout(r, 10));
    const { worstLessCollector: worst } = g.stop();
    ok(worst < 40, `${tool.slug}: ${Math.round(text.length / 1024)} KB holds the event loop ${worst.toFixed(0)} ms at most (bound 40)`);
  }
}

// ============================================================================
// "Answers its own example" invariant — the same check CI runs against the
// full catalog. Each tool's discovery.input must be a valid call.
// ============================================================================
for (const tool of COMPRESSION_TOOLS) {
  try {
    const result = await tool.handler(tool.discovery.input);
    ok(result && typeof result === "object", `${tool.slug}: example input returns an object`);
  } catch (e) {
    ok(false, `${tool.slug}: example input throws (${e.message})`);
  }
}

// ============================================================================
// Pricing consistency.
// ============================================================================
for (const tool of COMPRESSION_TOOLS) {
  ok(tool.price === "$0.001", `${tool.slug}: priced at $0.001`);
  ok(tool.category === "data", `${tool.slug}: category=data`);
}

// ============================================================================
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
