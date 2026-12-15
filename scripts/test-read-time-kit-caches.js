// A kit that keeps what it reads reports its reads (src/read-time.js).
//
// A live answer's `fetchedAt` is the time its data was read from the source,
// and a kept answer keeps its original read time with `cached: true`. The
// catalog can only know that when a kit with an in-process TTL cache calls
// noteSourceRead (when it reads, and again when it answers from the kept
// copy); without it, a kept answer is stamped with the time it was served.
//
// This guard reads every module under src/tools/ for a TTL freshness test on
// a kept entry (`now - entry.at < SOME_TTL_MS` and its variants) and fails a
// module that has one, calls no noteSourceRead and is not named below with
// the reason its cache holds no answer data. Controls: the pattern matches a
// synthetic TTL cache and the two shapes fixed in this change, does not match
// a module with no cache, and every exemption still names a module that
// matches (a stale entry fails, so the list only shrinks).
//
//   node scripts/test-read-time-kit-caches.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOOLS = path.join(ROOT, "src", "tools");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// `<clock> - <entry>.<at|fetchedAt|ts|time|readAt> <cmp> <NAME_TTL|_CACHE|_MS>`:
// a kept entry judged fresh or stale by its age.
const TTL_TEST = /(?:\bnow\(\)|Date\.now\(\)|nowFn\(\)|\bnow|\bt)\s*-\s*[A-Za-z_$][\w$.?]*\.(?:at|fetchedAt|ts|time|readAt)\b\s*[<>]=?\s*[A-Z][A-Z0-9_]*(?:TTL|CACHE|MS)\b/;
const REPORTS = /\bnoteSourceRead\s*\(/;

// Modules whose TTL cache holds no answer data, each with its reason.
const EXEMPT = new Map([
  ["alchemy-data-kit.js", "token metadata (names, symbols, decimals) that labels the live read; the balances and transfers are read per call"],
  ["cdp-kit.js", "the column types of one SQL text (names and type names, no rows), used to label the rows the query reads per call"],
  ["crypto-markets-kit.js", "the reference-rate table is a dated publication the answer names by referenceDate; the market data goes through coingecko-cache.js, which reports its reads"],
  ["crypto-signals-kit.js", "the Hyperliquid coin-name listing used to resolve an input; the market data goes through hyperliquid-shared.js, which reports its reads"],
  ["derivatives-kit.js", "the Hyperliquid coin-name listing used to resolve an input; the market data goes through hyperliquid-shared.js, which reports its reads"],
  ["kit.js", "the RDAP bootstrap map (which server answers a TLD), not the domain record the answer reads"],
  ["llm-gateway-kit.js", "model tiers: token-count warmups, prompt caching and the credits balance, not a source read"],
  ["llm-images-fast-kit.js", "the model endpoint listing for a model-backed tool, not a source read"],
]);

// ---- controls -----------------------------------------------------------------
ok(TTL_TEST.test("if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;"), "control: a kept entry judged by Date.now() - hit.at < CACHE_TTL_MS is a TTL cache");
ok(TTL_TEST.test("if (!force && indexCache.rows && Date.now() - indexCache.at < INDEX_TTL_MS) return indexCache.rows;"), "control: the SEC 13F listing's index cache shape is matched");
ok(TTL_TEST.test("if (now() - e.at > SUGGEST_CACHE_TTL_MS) { cache.delete(key); return null; }"), "control: the suggest prefix cache's expiry shape is matched");
ok(!TTL_TEST.test("const startedAt = Date.now(); const took = Date.now() - startedAt;"), "control: a duration measurement is not a TTL cache");
ok(!TTL_TEST.test("if (Date.now() - started > 5000) throw timeout;"), "control: a deadline on a local start time is not a TTL cache");
ok(REPORTS.test("noteSourceRead(hit.at);") && !REPORTS.test("// noteSourceRead is the helper"), "control: a call to noteSourceRead counts, a mention does not");

// ---- the scan -----------------------------------------------------------------
const files = fs.readdirSync(TOOLS).filter((f) => f.endsWith(".js")).sort();
const matched = new Set();
for (const f of files) {
  const src = fs.readFileSync(path.join(TOOLS, f), "utf8");
  if (!TTL_TEST.test(src)) continue;
  matched.add(f);
  if (EXEMPT.has(f)) continue;
  ok(REPORTS.test(src), `src/tools/${f} keeps reads under a TTL and reports them with noteSourceRead`);
}
ok(matched.size >= 10, `the scan finds the kits that keep data (${matched.size} modules)`);
for (const f of ["edgar-13f-datasets.js", "wikipedia-suggest.js", "weather-kit.js", "cve-kit.js"]) {
  ok(matched.has(f) && !EXEMPT.has(f), `control: src/tools/${f} is scanned and held to the rule`);
}
for (const [f, why] of EXEMPT) {
  ok(matched.has(f), `exemption src/tools/${f} still names a module with a TTL cache (${why.slice(0, 40)}...)`);
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
