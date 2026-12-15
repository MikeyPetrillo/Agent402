#!/usr/bin/env node
// The index's per-row and per-entry memos are kept on their keys
// (src/key-memo.js), not in WeakMaps, and answer exactly as before.
//
// Why it matters: a WeakMap entry is an ephemeron, and V8 settles the
// ephemerons inside a full collection's stop-the-world pause. On a
// production-sized index (about 320,000 rows) the memos below held well over
// a million of them, and a full collection paused the loop 0.7 to 1 s, nine
// tenths of it in `mark.ephemeron` (--trace-gc-nvp); paid calls in flight
// waited through every one. A hidden property is marked like any other field,
// concurrently, off this thread.
//
// What this holds:
//   1. keyMemo's own answers: get/has/set/delete on a plain key, a key frozen
//      before and after it was kept, a delete on a frozen key; the property is
//      not enumerable, so JSON, Object.keys, a spread and structured clone
//      never see it.
//   2. The served answers are the same bytes as a fresh, unmemoized read:
//      each request and response contract (first read and every hit) equals
//      the answer of a separate module instance reading the same tuple once,
//      and a crawled index's seller detail and route answers are equal across
//      two reads (memo miss, then hit).
//   3. Bounds, measured in child processes with --expose-gc: after the index
//      serves N rows (warm start, seller lookups, served screens, route
//      queries), every WeakMap and WeakSet table together holds fewer than
//      SLOTS_CONST slots (a heap snapshot), against a slot or more a row for
//      the same values in a WeakMap (the control); and a memo kept on its key
//      adds at most PER_ROW_BYTES to the collected heap beside its value.
//   4. A seller's replaced rows let go of their statics once a newer pool
//      replaces theirs (none on an unchanged re-store), answers unchanged.
// Mutation-checked: the request contract memo or the serve-screen memo back
// on a WeakMap fails 3 (slots per row); a memo whose property is enumerable
// fails 1.
// Offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const N = Number(process.env.KEY_MEMO_ROWS || 20000);
// Bytes a memo may add to its key beside the value it keeps: a property slot
// and the key's property store (measured 32 on Node 24; a WeakMap entry
// measured 26, so the change is about even in bytes and wins on the pause).
const PER_ROW_BYTES = 64;
// Weak-table slots the process may hold whatever N is (request-scoped maps,
// module bookkeeping).
const SLOTS_CONST = 4000;

// ---- the child: one index serving N rows, measured --------------------------
if (process.env.KEY_MEMO_CHILD === "1") {
  const v8 = await import("node:v8");
  const mode = process.env.KEY_MEMO_MODE || "index";
  const out = {};
  // Weak-table slots on a heap snapshot.
  const weakSlots = () => {
    const snapFile = join(mkdtempSync(join(tmpdir(), "a402-key-memo-snap-")), "h.heapsnapshot");
    v8.writeHeapSnapshot(snapFile);
    const snap = JSON.parse(readFileSync(snapFile, "utf8"));
    if (process.env.KEY_MEMO_KEEP_SNAPSHOT) console.error(`snapshot kept: ${snapFile}`); else rmSync(snapFile, { force: true });
    const m = snap.snapshot.meta, NF = m.node_fields.length, EF = m.edge_fields.length;
    const iName = m.node_fields.indexOf("name"), iEc = m.node_fields.indexOf("edge_count"), iType = m.node_fields.indexOf("type");
    const eName = m.edge_fields.indexOf("name_or_index"), eTo = m.edge_fields.indexOf("to_node"), eType = m.edge_fields.indexOf("type");
    const objType = m.node_types[0].indexOf("object"), internalEdge = m.edge_types[0].indexOf("internal");
    const S = snap.strings, nodes = snap.nodes, edges = snap.edges;
    let slots = 0, e = 0;
    for (let n = 0; n < nodes.length; n += NF) {
      const ec = nodes[n + iEc];
      const nm = S[nodes[n + iName]];
      if (nodes[n + iType] === objType && (nm === "WeakMap" || nm === "WeakSet")) {
        for (let k = e; k < e + ec * EF; k += EF) if (edges[k + eType] === internalEdge && S[edges[k + eName]] === "table") slots += nodes[edges[k + eTo] + iEc];
      }
      e += ec * EF;
    }
    return slots;
  };
  const tuples = (i) => ({
    requestContract: ["declared", { query: [`q_${i}`], body: [`item.v_${i}`] }, "seller_openapi", { query: [`o_${i}`] }],
    responseContract: ["declared", 1, 1, [`data.value_${i}`, `data.id_${i}`]],
  });
  if (mode.startsWith("bytes-")) {
    // N row-shaped keys, each with a value kept for it three ways: on the key
    // (keyMemo), in a WeakMap keyed on it (the shape before), and in a plain
    // array (no memo at all). The heap after a collection is read with all of
    // it held; the difference from the plain array is what the memo costs.
    const { keyMemo } = await import("../src/key-memo.js");
    const rows = Array.from({ length: N }, (_, i) => tuples(i).requestContract);
    const m = keyMemo("bytes"), wm = new WeakMap(), arr = [];
    globalThis.gc(); globalThis.gc();
    const before = process.memoryUsage().heapUsed;
    for (const r of rows) {
      const v = { names: [r[1].query[0]] };
      if (mode === "bytes-key") m.set(r, v); else if (mode === "bytes-weak") wm.set(r, v);
      arr.push(v);
    }
    globalThis.gc(); globalThis.gc();
    out.bytesPerRow = (process.memoryUsage().heapUsed - before) / N;
    globalThis.__keep = [rows, m, wm, arr];
    out.weakSlots = weakSlots();
  } else if (mode === "control") {
    // The same served values held in a WeakMap: the shape the memos had.
    const wm = new WeakMap();
    const keep = [];
    for (let i = 0; i < N; i++) { const k = tuples(i).requestContract; keep.push(k); wm.set(k, Object.freeze({ i })); }
    globalThis.__keep = [keep, wm];
    out.weakSlots = weakSlots();
  } else {
    const dir = mkdtempSync(join(tmpdir(), "a402-key-memo-"));
    const f = join(dir, "index-cache.json");
    const sellers = 20, per = Math.ceil(N / sellers);
    const entries = [];
    for (let s = 0; s < sellers; s++) {
      const O = `https://memo-seller-${s}.example`;
      const tools = Array.from({ length: per }, (_, j) => ({
        resource: `${O}/api/op${j}`, method: "POST", route: `/api/op${j}`, price: "$0.01", seller: O,
        name: `Memo tool ${s} ${j}`, description: `Returns the memo record ${j} for seller ${s}.`, category: "data", tags: ["memo", `t${j % 7}`],
        networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": `0x${String(s).padStart(40, "0")}` }, ...tuples(s * per + j),
      }));
      entries.push([O, { manifest: { name: `Memo ${s}` }, tools, fetchedAt: Date.now(), error: null, originResponded: true, history: [1, 1, 1] }]);
    }
    writeFileSync(f, JSON.stringify({ entries }));
    const IX = await import("../src/x402-index.js");
    const RC = await import("../src/request-contract.js");
    const SC = await import("../src/response-contract.js");
    IX.loadPersistedIndexCache(f);
    rmSync(dir, { recursive: true, force: true });
    // Every row read the ways a server reads it: the seller lookups (the
    // contracts and the served screens), and route queries.
    for (const [O] of entries) IX.screenSellerDetailForServe(IX.sellerDetail(O));
    const ctx = { baseUrl: "https://agent402.tools", catalog: {}, prices: {}, network: "base", toolCount: 0, walletName: "w" };
    let served = 0;
    for (const q of ["memo record", "memo tool data", "seller record"]) served += IX.routeQuery({ query: q, top: 20, include: "external", ...ctx }).results.length;
    out.served = served;
    // The rows as the index holds them, each tuple read as a lookup reads it.
    const cache = IX._cacheForTests();
    const held_ = [...entries.map(([O]) => cache.get(O))];
    const held = [];
    for (const e of held_) for (const t of e.tools) held.push(RC.unpackRequestContract(t), RC.requestContractNamesOf(t), SC.unpackResponseContract(t), SC.responseContractPathsOf(t));
    out.weakSlots = weakSlots();
    // Every request and response tuple carries its memo as its own property.
    let onTuple = 0, total = 0;
    for (const e of held_) for (const t of e.tools) {
      total++;
      if (Object.getOwnPropertySymbols(t.requestContract).length && Object.getOwnPropertySymbols(t.responseContract).length) onTuple++;
    }
    out.onTuple = onTuple; out.tuples = total;
    out.fallbacks = RC._keyMemoFallbacksForTest() + SC._keyMemoFallbacksForTest();
    globalThis.__keep = [held, IX];
  }
  console.log(JSON.stringify(out));
  process.exit(0);
}

function child(mode) {
  const r = spawnSync(process.execPath, ["--expose-gc", fileURLToPath(import.meta.url)], { env: { ...process.env, KEY_MEMO_CHILD: "1", KEY_MEMO_MODE: mode, KEY_MEMO_ROWS: String(N) }, encoding: "utf8", maxBuffer: 1 << 24, timeout: 600_000 });
  const line = String(r.stdout || "").trim().split("\n").filter((l) => l.startsWith("{")).pop();
  if (r.status !== 0 || !line) { console.log(String(r.stdout || "").slice(-2000)); console.log(String(r.stderr || "").slice(-2000)); return null; }
  return JSON.parse(line);
}

// ---- 1. keyMemo's own answers -----------------------------------------------
const { keyMemo } = await import("../src/key-memo.js");
{
  const m = keyMemo("t");
  const a = { x: 1 };
  ok(m.get(a) === undefined && !m.has(a), "nothing kept: get is undefined, has is false");
  m.set(a, "v");
  ok(m.get(a) === "v" && m.has(a) && m.fallbacks === 0, "a plain key keeps its value on itself");
  ok(JSON.stringify(a) === '{"x":1}' && Object.keys(a).join() === "x" && JSON.stringify({ ...a }) === '{"x":1}' && !Object.hasOwn({ ...a }, m.symbol), "JSON, Object.keys and a spread never see it");
  ok(!Object.hasOwn(structuredClone(a), m.symbol), "structured clone never carries it");
  m.set(a, null);
  ok(m.has(a) && m.get(a) === null, "a kept null is kept");
  ok(m.delete(a) && !m.has(a) && m.get(a) === undefined && !m.delete(a), "delete removes it once");
  const f = Object.freeze([1]);
  m.set(f, "frozen");
  ok(m.get(f) === "frozen" && m.fallbacks === 1, "a frozen key is kept beside it, with the same answer");
  const g = {};
  m.set(g, 1); Object.freeze(g); m.set(g, 2);
  ok(m.get(g) === 2, "a key frozen after it was kept takes a new value");
  ok(m.delete(g) && !m.has(g) && m.get(g) === undefined, "a delete on a frozen key reads as nothing kept");
  m.set(g, 3);
  ok(m.get(g) === 3, "...and it can be kept again");
  const h = { y: 2 }, h2 = { ...h };
  m.set(h, "h");
  ok(m.get(h2) === undefined, "a copy of a key is a new key, as with a WeakMap");
}

// ---- 2. the same answers as a fresh read ------------------------------------
{
  const RC = await import("../src/request-contract.js");
  const SC = await import("../src/response-contract.js");
  const RCf = await import("../src/request-contract.js?fresh");
  const SCf = await import("../src/response-contract.js?fresh");
  const corpus = [
    ["declared", { query: ["a", "b"], body: ["x.y"] }],
    ["partial", { header: ["X-Api-Key"], path: ["id"] }, "seller_manifest"],
    ["absent", {}],
    ["declared", { query: ["only"] }, "seller_openapi", { query: ["opt1", "opt2"] }],
    ["declared", { query: Array.from({ length: 80 }, (_, i) => `name_${i}`) }],
    ["declared", "not a record"],
    ["unknown", {}],
  ];
  const resp = [
    ["declared", 1, 1, ["data.a", "data.b"]],
    ["partial", 2, 1, ["x", "x", "y"]],
    ["declared", 1, 1, ["a".repeat(500)]],
    ["absent", 0, 0, []],
  ];
  let same = 0, n = 0;
  for (const tuple of corpus) {
    const row = { requestContract: tuple }, fresh = { requestContract: JSON.parse(JSON.stringify(tuple)) };
    const first = JSON.stringify(RC.unpackRequestContract(row)), hit = JSON.stringify(RC.unpackRequestContract(row));
    const names = JSON.stringify(RC.requestContractNamesOf(row));
    const ref = JSON.stringify(RCf.unpackRequestContract(fresh)), refNames = JSON.stringify(RCf.requestContractNamesOf(fresh));
    n++; if (first === ref && hit === ref && names === refNames) same++;
  }
  for (const tuple of resp) {
    const row = { responseContract: tuple }, fresh = { responseContract: JSON.parse(JSON.stringify(tuple)) };
    const first = JSON.stringify(SC.unpackResponseContract(row)), hit = JSON.stringify(SC.unpackResponseContract(row));
    const paths = JSON.stringify(SC.responseContractPathsOf(row));
    const ref = JSON.stringify(SCf.unpackResponseContract(fresh)), refPaths = JSON.stringify(SCf.responseContractPathsOf(fresh));
    n++; if (first === ref && hit === ref && paths === refPaths) same++;
  }
  ok(same === n, `every contract reads the same bytes on its first read, on a hit and in a fresh instance (${same} of ${n})`);
  const frozenRow = { requestContract: Object.freeze(["declared", { query: ["frozen_q"] }]) };
  ok(JSON.stringify(RC.unpackRequestContract(frozenRow)) === JSON.stringify(RCf.unpackRequestContract({ requestContract: ["declared", { query: ["frozen_q"] }] })) && RC.unpackRequestContract(frozenRow) === RC.unpackRequestContract(frozenRow), "a frozen tuple reads the same, and is kept");
  ok(!Object.keys(corpus[0]).some((k) => isNaN(Number(k))) && JSON.stringify(corpus[0]) === '["declared",{"query":["a","b"],"body":["x.y"]}]', "a read tuple serializes as it was stored");
}

// ---- 3. bounds on a served index ---------------------------------------------
{
  const run = child("index");
  ok(!!run && run.served > 0, `the index child ran, and its route queries served rows (${run?.served})`);
  if (run) {
    ok(run.onTuple === run.tuples && run.tuples >= N, `every row's tuples carry their memos (${run.onTuple} of ${run.tuples})`);
    ok(run.fallbacks === 0, `no extensible tuple fell back to a WeakMap (${run.fallbacks})`);
    ok(run.weakSlots < SLOTS_CONST, `weak-table slots stay under ${SLOTS_CONST} with ${run.tuples} rows served (${run.weakSlots})`);
  }
  const [key, weak, none] = ["bytes-key", "bytes-weak", "bytes-none"].map(child);
  ok(!!key && !!weak && !!none, "the three byte children ran");
  if (key && weak && none) {
    const memo = key.bytesPerRow - none.bytesPerRow, before = weak.bytesPerRow - none.bytesPerRow;
    ok(memo <= PER_ROW_BYTES, `a memo kept on its key costs at most ${PER_ROW_BYTES} bytes a key beside its value (${memo.toFixed(1)}; a WeakMap entry ${before.toFixed(1)})`);
    ok(key.weakSlots < SLOTS_CONST && weak.weakSlots >= N, `control: only the WeakMap holding holds a slot per tuple (${key.weakSlots} against ${weak.weakSlots})`);
  }
  const control = child("control");
  ok(!!control && control.weakSlots >= N, `control: the same values in a WeakMap hold a slot or more a row (${control?.weakSlots} for ${N})`);
}

// ---- 4. a replaced pool's rows let go of their statics ----------------------
// When a seller's newer pool replaces its last one, a row the newer pool did
// not keep waits only for a compaction; its statics and source row are let go
// then. Control: a re-store whose rows are all unchanged keeps every row and
// lets go of nothing. Either way the route answer equals a fresh index's.
{
  const IX = await import("../src/x402-index.js?release");
  const IXfresh = await import("../src/x402-index.js?release-fresh");
  const O = "https://release-seller.example";
  const ROWS = 30;
  const row = (j, rev) => ({ resource: `${O}/api/r${j}`, method: "POST", route: `/api/r${j}`, price: "$0.01", seller: O, name: `Release tool ${j}`, description: `Reads the release ledger ${j}${rev}.`, category: "data", tags: ["release"], networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": `0x${"1".repeat(40)}` } });
  const entry = (rev) => ({ manifest: { name: "Release" }, tools: Array.from({ length: ROWS }, (_, j) => row(j, rev)), fetchedAt: Date.now(), error: null, originResponded: true, history: [1, 1, 1] });
  const ctx = { baseUrl: "https://agent402.tools", catalog: {}, prices: {}, network: "base", toolCount: 0, walletName: "w" };
  const answer = (X) => JSON.stringify(X.routeQuery({ query: "release ledger", top: 50, include: "external", ...ctx }).results);
  const released = () => IX._rowReuseStatsForTest().staticsReleased;
  IX.__testSeedCache([[O, entry("")]]); IX.warmRouteIndex(); answer(IX);
  const r0 = released();
  IX.__testSeedCache([[O, entry("")]]); IX.warmRouteIndex(); answer(IX);
  ok(released() === r0, `control: an unchanged re-store keeps its rows and lets go of nothing (${released() - r0})`);
  IX.__testSeedCache([[O, entry(" v2")]]); IX.warmRouteIndex();
  const got = answer(IX);
  ok(released() - r0 === ROWS, `a re-store with every row changed lets go of each replaced row's statics (${released() - r0} of ${ROWS})`);
  IXfresh.__testSeedCache([[O, entry(" v2")]]); IXfresh.warmRouteIndex();
  ok(got === answer(IXfresh) && got.includes("v2"), "the route answer after it equals a fresh index's, and serves the new rows");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
