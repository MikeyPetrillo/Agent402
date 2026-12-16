#!/usr/bin/env node
// Seller lookup on the search surfaces (src/seller-lookup.js).
//
// A query that names a seller (its host, a name, or a payTo address its routes
// advertise) and that no tool answers gets a `seller` block on /api/find,
// /.well-known/search and the connector's catalog.find and catalog.search:
// the verdict link and how to list one. Such a lookup records no find-miss
// wish. A host or address that names no indexed seller (a token contract, a
// mint, a site) gets no block: it is answered as any other query, its miss
// recorded and the outside-route check run. A tool query is answered as before (no block, same body),
// and the block carries nothing /api/index?seller= does not already serve.
//
// Part 1 is offline (the shape rule, the index, the block, a hostile corpus
// timed). Part 2 boots a free-mode server on port 0 over a warm-start cache of
// invented sellers, its own stores, no crawl and no outside request.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sellerLookupShape, sellerLookupBuildSteps, sellerLookupSlot, sellerBlock, sellerHint,
  SELLER_REGISTER_PATH, SELLER_MATCHES_MAX, _entryKeyBuildsForTest,
} from "../src/seller-lookup.js";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";
import { otherCaseBase58 } from "./lib/base58-case.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
// Timings in this suite read this thread's CPU, never wall time: a loaded host
// that takes the CPU away stretches wall time, not the work being bounded.
const threadCpuMs = () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1000; };
const run = (gen) => { let r = gen.next(), steps = 0; while (!r.done) { steps++; r = gen.next(); } return { value: r.value, steps }; };

const EVM_A = "0x5eA11e7000000000000000000000000000000a11";
const EVM_B = "0x5eA11e7000000000000000000000000000000b22";
const SOL_A = "7QvZtLk3fRpXy2mNb8cDw4hJs6aEu9gTq1VnKoPrS5Ld";
const UNKNOWN_EVM = "0x0000000000000000000000000000000000c0ffee";

// ------------------------------------------------------------ 1. the shape rule
{
  const s = sellerLookupShape;
  ok(s(EVM_A)?.kind === "address" && s(EVM_A).key === EVM_A.toLowerCase() && s(EVM_A).chain === "evm", "an EVM address is an address lookup, keyed lowercase");
  ok(s(SOL_A)?.kind === "address" && s(SOL_A).key === SOL_A && s(SOL_A).chain === "solana", "a base58 address is an address lookup, keyed exactly (never case-folded)");
  ok(s("Quillfeather")?.kind === "name" && s("Quillfeather").key === "quillfeather", "a single brand word is a name lookup");
  ok(s("Zantoro Pricing")?.key === "zantoropricing", "a two-word name compacts to one key");
  ok(s("https://api.quillfeather.example/v1/x?y=1")?.kind === "host" && s("https://api.quillfeather.example/v1/x?y=1").key === "api.quillfeather.example", "a URL reads as its host");
  ok(s("www.Quillfeather.example:8443")?.key === "quillfeather.example", "port and www are dropped from a host");
  for (const q of ["convert miles to kilometers", "get the weather in paris today", "", "   ", "api", "data", "weather", "1234", "ab", "x".repeat(200)]) {
    ok(s(q) === null || s(q).kind === "name", `"${q.slice(0, 30)}" is not an address or host lookup`);
  }
  ok(s("convert miles to kilometers") === null, "a four-word task is not a lookup");
  ok(s("api") === null && s("weather") === null, "a generic word is not a name lookup");
  ok(s("abcdefghijklmnopqrstuvwxyzabcdefghij") === null || s("abcdefghijklmnopqrstuvwxyzabcdefghij").kind === "name", "a long all-letter word is never read as a Solana address");
  ok(s(42) === null && s({ toString: 1 }) === null, "a value that is not text is no lookup");
}

// ------------------------------------------------------------ 2. the index
const now = Date.now();
const tool = (origin, payTo, extra = {}) => ({ seller: origin, route: "/v1/thing", slug: "thing", name: "Thing", description: "A thing.", method: "GET", price: "$0.01", networks: ["eip155:8453"], payToByNetwork: payTo, ...extra });
const entry = (origin, { name, payTo = {}, routable = true, tools } = {}) => [origin, {
  manifest: { name: name ?? origin.replace(/^https:\/\//, ""), homepage: origin }, fetchedAt: now, source: "manifest", error: null,
  history: routable ? [1, 1, 1] : [0, 0, 0], ...(routable ? {} : { originResponded: false }),
  tools: tools || [tool(origin, payTo)],
}];
const QUILL = "https://api.quillfeather.example";
const ZANT = "https://zantoro-labs.example";
const DORM = "https://dormant-merlow.example";
const SOLS = "https://solseller-brindle.example";
const EXCL = "https://api.seller-hushed.example";
const SELF = "https://ourselves.example";
const PAIRS = [
  entry(QUILL, { payTo: { "eip155:8453": EVM_A } }),
  entry(ZANT, { name: "Zantoro Pricing", payTo: { "eip155:8453": EVM_B } }),
  entry(DORM, { routable: false }),
  entry(SOLS, { payTo: { "solana:5eykt4usfv8p8njdtrepy1vzqkqzkvdp": SOL_A } }),
  entry(EXCL, { payTo: { "eip155:8453": EVM_B } }),
  entry(SELF, { payTo: { "eip155:8453": EVM_A } }),
];
{
  const skip = (origin) => origin === SELF;
  const { value: idx } = run(sellerLookupBuildSteps(PAIRS, { skip }));
  const slot = (q) => sellerLookupSlot(idx, sellerLookupShape(q));
  ok(idx.sellers === PAIRS.length - 1, `every held seller but the skipped one is indexed (${idx.sellers})`);
  ok(slot("quillfeather")?.origins[0] === QUILL, "a host label finds its seller");
  ok(slot("Zantoro Pricing")?.origins[0] === ZANT, "the seller's own name finds it");
  ok(slot("zantoro labs")?.origins[0] === ZANT, "the hyphenated label, as words, finds it");
  ok(slot("quillfeather.example")?.origins[0] === QUILL, "the registrable host finds its api host");
  ok(slot("api.quillfeather.example")?.origins[0] === QUILL, "the exact host finds it");
  ok(slot(EVM_A.toUpperCase().replace("0X", "0x"))?.origins.join() === QUILL, "an EVM payTo finds its seller whatever its case, and the skipped seller is not among them");
  ok(slot(EVM_B)?.count === 2 && [...slot(EVM_B).origins].sort().join(" ") === [ZANT, EXCL].sort().join(" "), "a payTo two sellers share finds both, and only them");
  ok(slot(SOL_A)?.origins[0] === SOLS, "a Solana payTo finds its seller");
  // Another casing that is still a base58 address (SOL_A lower-cased holds an "l", which is
  // not base58, so it would miss as a non-address whatever the index did with case).
  const solOtherCase = otherCaseBase58(SOL_A);
  ok(sellerLookupShape(solOtherCase)?.kind === "address" && solOtherCase !== SOL_A, "CONTROL: another casing of the Solana payTo is still an address lookup");
  ok(slot(solOtherCase) === null, "a base58 address in another casing does not: it is another address");
  ok(slot("dormant merlow")?.origins[0] === DORM, "a seller that is not routable is found too (it is held and ?seller= answers it)");
  ok(slot("ourselves") === null, "our own host is never a match");
  ok(slot("nonexistentbrand") === null && slot(UNKNOWN_EVM) === null, "an unknown name or address finds nothing");

  // Keys are kept per entry object: a rebuild over the same entries walks no tools.
  const before = _entryKeyBuildsForTest();
  run(sellerLookupBuildSteps(PAIRS, { skip }));
  ok(_entryKeyBuildsForTest() === before, "a rebuild over unchanged entries builds no keys");
  const changed = PAIRS.map(([o, v]) => (o === QUILL ? [o, { ...v }] : [o, v]));
  run(sellerLookupBuildSteps(changed, { skip }));
  ok(_entryKeyBuildsForTest() === before + 1, "a replaced entry is the only one rebuilt");

  // A seller with a long tool list is walked in steps.
  const many = Array.from({ length: 10_000 }, (_, i) => tool("https://bulky-ostrander.example", { "eip155:8453": `0x${String(i).padStart(40, "0")}` }));
  const { value: big, steps } = run(sellerLookupBuildSteps([entry("https://bulky-ostrander.example", { tools: many })]));
  ok(steps >= 4, `a 10,000-row seller is walked in steps (${steps})`);
  ok(sellerLookupSlot(big, sellerLookupShape(`0x${String(9999).padStart(40, "0")}`))?.count === 1, "its last row's payTo is held");
  // A seller with 60,000 payTo addresses: its keys are added to the index in
  // steps as well, on a rebuild that reuses the kept keys (no tool walk) too.
  {
    const O = "https://wide-payto.example";
    const rows = Array.from({ length: 60_000 }, (_, i) => tool(O, { "eip155:8453": `0x${(i + 1).toString(16).padStart(40, "0")}` }));
    const wide = entry(O, { tools: rows });
    run(sellerLookupBuildSteps([wide])); // the first build walks the tools and keeps the keys
    const keysBefore = _entryKeyBuildsForTest();
    const gen = sellerLookupBuildSteps([wide]);
    let r, steps = 0, longest = 0;
    for (;;) {
      const t0 = threadCpuMs();
      r = gen.next();
      longest = Math.max(longest, threadCpuMs() - t0);
      if (r.done) break;
      steps++;
    }
    ok(_entryKeyBuildsForTest() === keysBefore, "the rebuild reuses the kept keys (no tool walk)");
    ok(steps >= 60_000 / 2000 - 1, `the 60,000 addresses are added in steps of 2,000 (${steps} steps)`);
    ok(longest < 25, `no single step holds the loop 25 ms of CPU or more (longest ${longest.toFixed(1)} ms)`);
    ok(sellerLookupSlot(r.value, sellerLookupShape(`0x${(60_000).toString(16).padStart(40, "0")}`))?.count === 1, "the last address is held");
  }

  // ------------------------------------------------------------ 3. the block
  const B = "https://agent402.test";
  const listed = sellerBlock({ shape: sellerLookupShape("Zantoro Pricing"), slot: slot("Zantoro Pricing"), baseUrl: B });
  ok(listed.listed === true && listed.host === "zantoro-labs.example" && listed.verdict === `${B}/api/index?seller=zantoro-labs.example`, "a listed block names the host and its verdict link");
  ok(listed.matches.length === 1 && listed.returned === 1 && listed.matched === 1 && listed.complete === true && listed.truncated === false, "it carries the partial-answer fields");
  ok(listed.submit.url === `${B}${SELLER_REGISTER_PATH}` && listed.submit.method === "POST" && listed.submit.body.origin === "https://zantoro-labs.example", "it says how a seller is listed");
  ok(!JSON.stringify(listed).includes("Zantoro Pricing"), "the seller's own display text is matched, never echoed");
  const shared = sellerBlock({ shape: sellerLookupShape(EVM_B), slot: slot(EVM_B), baseUrl: B });
  ok(shared.listed && shared.matched === 2 && shared.matches.length === 2, "a shared payTo lists both sellers");
  const crowd = { count: 40, origins: Array.from({ length: 20 }, (_, i) => `https://s${i}.crowd-pelican.example`) };
  const capped = sellerBlock({ shape: sellerLookupShape("crowd-pelican.example"), slot: crowd, baseUrl: B });
  ok(capped.matches.length === SELLER_MATCHES_MAX && capped.matched === 40 && capped.truncated === true, "a capped block says so in fields");
  // Only a held seller gets a block: an unmatched address, host or name is
  // left to the tool answer and the miss rule (no "not listed" block).
  ok(sellerBlock({ shape: sellerLookupShape(UNKNOWN_EVM), slot: null, baseUrl: B }) === null, "an unknown address has no block");
  ok(sellerBlock({ shape: sellerLookupShape("nobody-here.example"), slot: null, baseUrl: B }) === null, "an unknown host has no block");
  ok(sellerBlock({ shape: sellerLookupShape(SOL_A), slot: { count: 0, origins: [] }, baseUrl: B }) === null, "an empty slot has no block");
  ok(sellerBlock({ shape: sellerLookupShape("nonexistentbrand"), slot: null, baseUrl: B }) === null, "an unmatched name has no block (a word is left to the tool answer)");
  ok(/verdict/.test(sellerHint(listed)) && !/submit|no seller/i.test(sellerHint(listed)), "the hint points at the verdict");
  const path = sellerBlock({ shape: { kind: "name", key: "pathy" }, slot: { count: 1, origins: ["https://multi-host.example/sellers/pathy"] }, baseUrl: B });
  ok(path.verdict === `${B}/api/index?seller=${encodeURIComponent("https://multi-host.example/sellers/pathy")}`, "a path seller's verdict link names its prefixed origin");
}

// ------------------------------------------------------------ 4. bounded on hostile input
{
  const corpus = [
    "a".repeat(100_000), `${"a.".repeat(60)}`, `${"a-".repeat(60)}a.example`, `0x${"f".repeat(100_000)}`,
    "1".repeat(119), `${"ab.".repeat(39)}co`, `https://${"x".repeat(115)}`, " ".repeat(50_000), `${"a ".repeat(60)}`,
    `${"-".repeat(118)}.e`, `${"a".repeat(61)}-.${"b".repeat(50)}`,
  ];
  let longest = 0;
  for (const q of corpus) {
    const t = threadCpuMs();
    for (let i = 0; i < 200; i++) sellerLookupShape(q);
    longest = Math.max(longest, (threadCpuMs() - t) / 200);
  }
  ok(longest < 2, `the shape rule takes under 2 ms of CPU on every hostile string (longest ${longest.toFixed(3)} ms)`);
}

// ------------------------------------------------------------ 4b. the index module's reader
{
  const idx = await import("../src/x402-index.js");
  idx.__testResetSubmitted();
  idx.__testSeedCache(PAIRS.filter(([o]) => o !== SELF));
  ok(idx.sellerLookupBlock("Zantoro Pricing", { baseUrl: "https://b.test" }) === null, "before the first build the reader says nothing (never a false not-listed)");
  await idx.warmSellerLookup({ force: true });
  ok(idx.sellerLookupBlock("Zantoro Pricing", { baseUrl: "https://b.test" })?.host === "zantoro-labs.example", "after a build a name is found");
  ok(idx.sellerLookupBlock("Zantoro Pricing", { baseUrl: "https://b.test", miss: false }) === null, "a name is not read when the tools answered");
  ok(idx.sellerLookupBlock(EVM_A, { baseUrl: "https://b.test", miss: false })?.listed === true, "an address is read whatever the tools answered");
  ok(idx.sellerLookupBlock("convert miles to kilometers", { baseUrl: "https://b.test" }) === null, "a task is no lookup");
  // A seller dropped after the build is not named by the old index.
  idx.__testResetSubmitted();
  const stale = idx.sellerLookupBlock(EVM_A, { baseUrl: "https://b.test" });
  ok(stale === null, `a seller the cache no longer holds is not named before the next build (${JSON.stringify(stale)})`);
  ok(idx.sellerLookupBlock(UNKNOWN_EVM, { baseUrl: "https://b.test" }) === null && idx.sellerLookupBlock("nobody-here.example", { baseUrl: "https://b.test" }) === null, "an address or host no seller holds gets no block");
  idx.__testResetSubmitted();
}

// ------------------------------------------------------------ 5. a booted server
{
  const dir = mkdtempSync(join(tmpdir(), "a402-seller-lookup-"));
  const h = (s) => createHash("sha256").update(s).digest("hex").slice(0, 20);
  const TOKEN = "seller-lookup-test-token-0123456789";
  const lines = [JSON.stringify({ savedAt: now, format: "ndjson-v1", origins: PAIRS.length - 1 }), ...PAIRS.filter(([o]) => o !== SELF).map((p) => JSON.stringify(p))];
  writeFileSync(join(dir, "x402-index-cache.ndjson"), lines.join("\n") + "\n");
  const srv = await bootServer({
    stores: "seller-lookup",
    readyPath: `/api/index?seller=${encodeURIComponent(QUILL)}`,
    timeoutMs: 90_000,
    env: {
      FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, ROUTER_EXCLUDED_SELLER_HASHES: h("seller-hushed.example"),
      INDEX_CACHE_FILE: join(dir, "x402-index-cache.json"), INDEX_FIRST_CRAWL_DELAY_MS: "999999999", X402_INDEX_CRAWL: "on",
      X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", ROUTER_WORKERS: "0", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
      AGENT402_MCP_MAX_PER_MIN: "100000", AGENT402_MCP_MAX_PER_HOUR: "1000000",
    },
  });
  const base = srv.url;
  const find = async (q) => (await fetch(`${base}/api/find?q=${encodeURIComponent(q)}`)).json();
  const mcp = async (name, args) => {
    const r = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const text = await r.text();
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    const msg = JSON.parse(line ? line.slice(5) : text);
    return msg.result?.structuredContent ?? JSON.parse(msg.result?.content?.[0]?.text || "{}");
  };
  const wishes = async () => {
    const r = await fetch(`${base}/__operator/wishes.json?limit=500`, { headers: { "X-Operator-Token": TOKEN } });
    return new Set(((await r.json()).clusters || []).map((c) => c.text));
  };
  try {
    // The lookup is built in slices after the warm start; wait for it.
    // Each read varies k, so no answer cache serves an earlier miss again.
    let first = null, reads = 0;
    await waitUntil(async () => {
      first = await (await fetch(`${base}/api/find?q=${encodeURIComponent("Zantoro Pricing")}&k=${(reads++ % 5) + 1}`)).json();
      return !!first?.seller;
    }, { stepMs: 500 });
    ok(first?.seller?.listed === true && first.seller.host === "zantoro-labs.example", `/api/find answers a seller's name with its seller block (${JSON.stringify(first?.seller)?.slice(0, 160)})`);
    ok(first.seller.verdict === `${base.replace(/\/$/, "")}/api/index?seller=zantoro-labs.example` || first.seller.verdict.endsWith("/api/index?seller=zantoro-labs.example"), "the block's verdict link is the ?seller= drill-down");
    const verdict = await fetch(first.seller.verdict.replace(/^https?:\/\/[^/]+/, base));
    ok(verdict.status === 200, `the verdict link answers (${verdict.status})`);
    const submit = await fetch(`${base}${new URL(first.seller.submit.url).pathname}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    ok(submit.status === 400, `the submit link is the mounted registration route (an empty body is refused 400, not 404: ${submit.status})`);
    ok(/seller lookup/.test(first.hint || ""), `its hint points at the block (${first.hint})`);

    const addr = await find(EVM_A);
    ok(addr.seller?.listed === true && addr.seller.lookup === "address" && addr.seller.matches.map((m) => m.origin).join() === QUILL, "a payTo address finds its seller");
    // An address or host no indexed seller holds (a token contract, a mint, a
    // site) is answered as any other query: no seller block, the miss hint.
    const unknown = await find(UNKNOWN_EVM);
    ok(!("seller" in unknown) && /POST \/api\/wish|routeAcross/.test(String(unknown.hint || "")), `an unknown address gets no seller block and the miss answer (${unknown.hint})`);
    const nohost = await find("nobody-here.example");
    ok(!("seller" in nohost) && !/seller lookup|seller\.submit/.test(String(nohost.hint || "")), `an unknown host gets no seller block (${JSON.stringify({ count: nohost.count, top: nohost.results?.[0]?.score, rare: nohost.rarestTermCovered, plan: !!nohost.plan, hint: nohost.hint })})`);
    const dorm = await find("dormant merlow");
    ok(dorm.seller?.listed === true && dorm.seller.host === "dormant-merlow.example", "a held seller that is not routable is found");
    const excl = await find("seller-hushed");
    ok(excl.seller?.listed === true, "a seller the router lists and does not buy from is found, as /api/index?seller= shows it");
    ok(!/listed_only|exclud|reason|routerDispatch/i.test(JSON.stringify(excl.seller)), "...and its block carries no dispatch word or reason");
    const SAFE = new Set(["lookup", "chain", "listed", "host", "verdict", "matches", "returned", "matched", "complete", "truncated", "submit", "note"]);
    ok(Object.keys(addr.seller).every((k) => SAFE.has(k)) && addr.seller.matches.every((m) => Object.keys(m).every((k) => ["host", "origin", "listed", "verdict"].includes(k))), "a block holds only its own fields (no settlement, payer or reputation figure)");

    const wk = await (await fetch(`${base}/.well-known/search?q=${encodeURIComponent(EVM_A)}`)).json();
    ok(wk.seller?.listed === true && wk.seller.host === "api.quillfeather.example", "/.well-known/search carries the block");
    const md = await (await fetch(`${base}/.well-known/search?q=${encodeURIComponent(UNKNOWN_EVM)}`, { headers: { Accept: "text/markdown" } })).text();
    ok(!/No seller in the index matches this/.test(md) && !/List a seller:/.test(md), "its Markdown for an unknown address names no seller and offers no listing");

    const cf = await mcp("catalog.find", { task: "Zantoro Pricing" });
    ok(cf.seller?.listed === true && cf.seller.host === "zantoro-labs.example" && /seller lookup/.test(cf.hint || ""), `catalog.find carries the block (${JSON.stringify(cf).slice(0, 160)})`);
    const cs = await mcp("catalog.search", { query: UNKNOWN_EVM });
    ok(!("seller" in cs) && Array.isArray(cs.results), "catalog.search gives an unknown address no seller block");
    const cs2 = await mcp("catalog.search", { query: EVM_A });
    ok(cs2.seller?.listed === true && cs2.seller.host === "api.quillfeather.example", "CONTROL: catalog.search carries the block for an indexed seller's address");
    const cfu = await mcp("catalog.find", { task: UNKNOWN_EVM });
    ok(!("seller" in cfu), "catalog.find gives an unknown address no seller block");

    // Controls: a tool query has no block, and its answer is the one it was.
    for (const q of ["convert miles to kilometers", "base64 encode", "hash a string with sha256", "validate an email address"]) {
      const r = await find(q);
      ok(!("seller" in r) && r.count > 0, `the tool query "${q}" carries no seller block`);
      const m = await mcp("catalog.find", { task: q });
      ok(!("seller" in m), `catalog.find "${q}" carries no seller block`);
    }

    // The demand board: a lookup is not a wish; a real miss still is.
    const GAP = "knit a woolen scarf for my grandmother";
    await find(GAP);
    await mcp("catalog.find", { task: "dormant merlow" });
    const seen = await wishes();
    ok(seen.has(GAP), "a capability miss still records a wish (control)");
    for (const q of ["Zantoro Pricing", EVM_A, "dormant merlow", "seller-hushed"]) ok(!seen.has(q), `the lookup "${q.slice(0, 24)}" records no wish`);
    ok(seen.has(UNKNOWN_EVM), "an address no seller holds is a miss like any other and records its wish");
  } finally { srv.child.kill("SIGTERM"); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
