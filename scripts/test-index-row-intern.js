#!/usr/bin/env node
// A stored seller's rows hold each repeated short text once (internRowTexts
// in src/x402-index.js), and nothing anyone reads changes:
//   - the seller detail, the index snapshot rows, route answers and the
//     persisted line of every seller are byte for byte the ones a store with
//     INDEX_ROW_INTERN=off gives (two module copies, one per setting);
//   - the heap the rows take is smaller: large production-shaped sellers
//     stored with the sharing take at least a tenth less than without
//     (measured in a child per setting, after full collections, with the
//     sharing settled and the route index over the rows finished in both);
//   - a frozen row, a non-plain object and a row whose field cannot be read
//     are left as they are; the sharing runs after the store, in slices.
// Offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { childJson } from "./lib/child-json.js";

const SELF = fileURLToPath(import.meta.url);
process.env.X402_INDEX_CRAWL = "off";
process.env.INDEX_CACHE_FILE = "/nonexistent-index-row-intern/x402-index-cache.json";

// Production-shaped large sellers: every row repeats the origin, the method,
// the networks, the payTo addresses, the tags and the EIP-712 domain.
const NETS = ["eip155:8453", "eip155:137", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"];
const WORDS = "fetch any url web scraping get raw content html json text images pdfs base64 multimodal input markdown final redirects status type size edge fallback".split(" ");
function sellerText(s, rows) {
  const o = `https://big-seller-${s}.example`;
  const tools = [];
  for (let i = 0; i < rows; i++) {
    let d = ""; for (let w = 0; w < 40; w++) d += WORDS[(i * 7 + w * 13 + s) % WORDS.length] + " ";
    tools.push({ seller: o, method: i % 2 ? "POST" : "GET", route: `/api/v1/tool-${i}`, slug: `tool_${i}`, name: `Tool ${i}`, description: d.trim(), category: "data", tags: ["web", "fetch", "json"], price: 0.003, priceKnown: true, paid: true, networks: NETS, source: "registry", declared: true,
      payToByNetwork: { [NETS[0]]: "0x1111111111111111111111111111111111111111", [NETS[2]]: "So1anaPayToAddr1111111111111111111111111111" },
      payToSourceByNetwork: { [NETS[0]]: "live", [NETS[2]]: "registry" },
      evmDomainByNetwork: { [NETS[0]]: { asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", name: "USD Coin", version: "2" } } });
  }
  return [o, JSON.stringify({ manifest: { name: o, homepage: o }, fetchedAt: 1_800_000_000_000, error: null, history: [1, 1], source: "manifest", tools })];
}

// ---- child: the heap one setting takes -------------------------------------
if (process.env.ROW_INTERN_CHILD === "1") {
  const idx = await import("../src/x402-index.js");
  console.log = () => {};
  const docs = Array.from({ length: 10 }, (_, s) => sellerText(s, 3000));
  const used = () => { globalThis.gc(); globalThis.gc(); return process.memoryUsage().heapUsed; };
  const base = used();
  for (const [o, text] of docs) idx._cacheForTests().set(o, JSON.parse(text));
  await idx._internSettledForTests();
  // Both settings are read in the same state: the route index drain runs
  // beside the sharing, so at the moment the sharing settles a share of the
  // rows is indexed with it on (how much is the runner's speed) and none with
  // it off. The index is finished here, in this turn, before any later pass.
  idx.warmRouteIndex();
  const st = idx._routeIndexStatsForTest();
  if (st.pending || st.partial || st.indexedTools !== 30000) throw new Error(`route index not settled: ${JSON.stringify(st)}`);
  const bytes = used() - base;
  // The store-time listing pass (servePrewarmIdle) runs after the sharing
  // and keeps no row's original strings: the saving holds once it is done.
  await idx.servePrewarmIdle();
  process.stdout.write(JSON.stringify({ bytes, afterPrewarm: used() - base, rows: idx._cacheForTests().size }) + "\n");
  process.exit(0);
}

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); process.stdout.write(`ok - ${m}\n`); };

// ---- every reader answers the same --------------------------------------------
{
  process.env.INDEX_ROW_INTERN = "off";
  const plain = await import("../src/x402-index.js?intern=off");
  delete process.env.INDEX_ROW_INTERN;
  const shared = await import("../src/x402-index.js?intern=on");
  const log = console.log; console.log = () => {};
  const docs = Array.from({ length: 6 }, (_, s) => sellerText(s, 400));
  for (const m of [plain, shared]) for (const [o, text] of docs) m._cacheForTests().set(o, JSON.parse(text));
  await shared._internSettledForTests();
  for (const m of [plain, shared]) { m.warmRouteIndex(); while (m._routeIndexStatsForTest().pending || m._routeIndexStatsForTest().partial) await new Promise((r) => setTimeout(r, 10)); }
  console.log = log;
  const { persistedEntryOf } = plain.__testSlices();
  const { persistedEntryOf: persistedShared } = shared.__testSlices();
  let same = 0;
  for (const [o] of docs) {
    assert.equal(JSON.stringify(shared.sellerDetail(o)), JSON.stringify(plain.sellerDetail(o)), `seller detail ${o}`);
    assert.equal(JSON.stringify([o, persistedShared(shared._cacheForTests().get(o))]), JSON.stringify([o, persistedEntryOf(plain._cacheForTests().get(o))]), `persisted line ${o}`);
    same++;
  }
  ok(same === docs.length, `the seller detail and the persisted line of every seller are the same with and without the sharing (${same} sellers)`);
  const ctx = { baseUrl: "https://agent402.tools", catalog: {}, prices: {}, network: "base", toolCount: 0, walletName: "w" };
  // The snapshot's own clock (asOf) and this host's own entry's read time are
  // the only fields read from the clock.
  const snap = (m) => JSON.stringify({ ...m.indexSnapshot(ctx), asOf: null }).replace(/"fetchedAt":\d+,"local":true/g, '"fetchedAt":0,"local":true');
  ok(snap(shared) === snap(plain), "the index snapshot is the same (the clock's fields aside)");
  let answers = 0, named = 0;
  for (const q of ["fetch json", "web scraping", "tool 17 markdown", "images base64"]) {
    const a = shared.routeQuery({ query: q, top: 10, include: "external", ...ctx }), b = plain.routeQuery({ query: q, top: 10, include: "external", ...ctx });
    assert.equal(JSON.stringify(a), JSON.stringify(b), `route answer for ${q}`);
    if (JSON.stringify(a).includes("big-seller-")) named++;
    answers++;
  }
  ok(answers === 4 && named > 0, `route answers are the same (${named} of them name the stored sellers)`);
  const frozen = Object.freeze({ seller: "https://f.example", source: "registry" });
  const other = Object.assign(Object.create({ inherited: true }), { seller: "https://f.example" });
  const rows = shared._internToolTextsForTests([{ seller: "https://f.example", source: "registry" }, frozen, other]);
  const poison = { seller: "https://f.example" };
  Object.defineProperty(poison, "source", { enumerable: true, get() { throw new TypeError("poison"); } });
  shared._internToolTextsForTests([{ source: "registry" }, poison]);
  ok(rows[1] === frozen && Object.isFrozen(rows[1]) && rows[2] === other && rows[0].seller === "https://f.example", "a frozen row and a non-plain object are left as they are; values never change");
}

// ---- the heap is smaller ------------------------------------------------------
{
  const run = (setting) => {
    const r = spawnSync(process.execPath, ["--expose-gc", SELF], { env: { ...process.env, ROW_INTERN_CHILD: "1", INDEX_ROW_INTERN: setting, NODE_OPTIONS: "" }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return childJson(r.stdout);
  };
  const off = run("off"), on = run("on");
  ok(off.rows === 10 && on.rows === 10, "control: both children stored the ten sellers");
  ok(on.bytes <= off.bytes * 0.9, `30,000 production-shaped rows take at least a tenth less heap with the sharing (${(on.bytes / 1048576).toFixed(1)} MB vs ${(off.bytes / 1048576).toFixed(1)} MB)`);
  ok(on.afterPrewarm <= off.afterPrewarm * 0.9, `...and still after the store-time listing pass has screened every large seller (${(on.afterPrewarm / 1048576).toFixed(1)} MB vs ${(off.afterPrewarm / 1048576).toFixed(1)} MB)`);
}
process.stdout.write(`# ${n} assertions passed\n`);
process.exit(0);
