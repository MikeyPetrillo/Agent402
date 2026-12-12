// scripts/test-mev-and-l2-kit.js
// Offline tests for src/tools/mev-and-l2-kit.js. No keys, no network by default.
// Live calls are opt-in via MEV_LIVE_TEST=1; Alchemy paths additionally need
// ALCHEMY_API_KEY.

import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { MEV_AND_L2_TOOLS, __test } from "../src/tools/mev-and-l2-kit.js";

const { weiToEth, hexToInt, hexToBigNumber, shortPubkey, pickNetwork, NETWORKS, IS_L2 } = __test;

const h = (slug) => MEV_AND_L2_TOOLS.find((t) => t.slug === slug).handler;
let fail = 0, pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`ASSERT FAIL - ${m}`); } };

// ----------------------------------------------------------------------------
// Catalog envelope
// ----------------------------------------------------------------------------
ok(MEV_AND_L2_TOOLS.length === 4, `4 tools exported (got ${MEV_AND_L2_TOOLS.length})`);

const expectedSlugs = ["mev-recent-blocks", "mev-builder-share", "mev-block-payment", "l2-gas-comparison"];
for (const slug of expectedSlugs) {
  ok(!!MEV_AND_L2_TOOLS.find((t) => t.slug === slug), `slug present: ${slug}`);
}

for (const t of MEV_AND_L2_TOOLS) {
  ok(typeof t.slug === "string" && t.slug.length > 0, `${t.slug}: has slug`);
  ok(t.route?.startsWith("POST /api/"), `${t.slug}: POST /api/ route`);
  ok(t.category === "crypto", `${t.slug}: category=crypto`);
  ok(typeof t.price === "string" && /^\$\d/.test(t.price), `${t.slug}: priced (${t.price})`);
  ok(typeof t.handler === "function", `${t.slug}: has handler`);
  const d = t.discovery;
  ok(d && d.input && d.inputSchema && d.output?.example, `${t.slug}: full discovery envelope`);
  ok(d.bodyType === "json", `${t.slug}: bodyType=json`);
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------
ok(weiToEth("1000000000000000000") === 1, "weiToEth: 1e18 wei → 1 ETH");
ok(weiToEth("500000000000000000") === 0.5, "weiToEth: 5e17 wei → 0.5 ETH");
ok(weiToEth("0") === 0, "weiToEth: 0 → 0");
ok(weiToEth(null) === null, "weiToEth: null → null");
ok(weiToEth("not-a-number") === null, "weiToEth: bad string → null");

ok(hexToInt("0x10") === 16, "hexToInt: 0x10 → 16");
ok(hexToInt("0xff") === 255, "hexToInt: 0xff → 255");
ok(hexToInt("0x0") === 0, "hexToInt: 0x0 → 0");
ok(hexToInt("nope") === null, "hexToInt: bad prefix → null");
ok(hexToInt(null) === null, "hexToInt: null → null");

ok(hexToBigNumber("0x10") === 16n, "hexToBigNumber: 0x10 → 16n");
ok(hexToBigNumber("0xde0b6b3a7640000") === 1000000000000000000n, "hexToBigNumber: 0xde0b6b3a7640000 → 1e18");
ok(hexToBigNumber("nope") === null, "hexToBigNumber: bad prefix → null");

ok(shortPubkey("0x" + "a".repeat(96)) === "0xaaaaaaaa…aaaaaa", `shortPubkey: 96-char a's → 0xaaaaaaaa…aaaaaa (got ${shortPubkey("0x" + "a".repeat(96))})`);
ok(shortPubkey(null) === null, "shortPubkey: null passthrough");
ok(shortPubkey("0xshort") === "0xshort", "shortPubkey: too short → passthrough");

// pickNetwork
ok(pickNetwork("base").chainId === 8453, "pickNetwork: base → 8453");
ok(pickNetwork("ETHEREUM").chainId === 1, "pickNetwork: case-insensitive");
ok(pickNetwork(undefined).chainId === 1, "pickNetwork: default → ethereum");

try { pickNetwork("solana"); fail++; console.error("ASSERT FAIL - pickNetwork: bad network should throw"); }
catch (e) { if (e.statusCode === 400) { pass++; console.log("ok - pickNetwork: bad network → 400"); } else { fail++; console.error("ASSERT FAIL - bad statusCode"); } }

ok(IS_L2.has("base"), "IS_L2: base is L2");
ok(IS_L2.has("arbitrum"), "IS_L2: arbitrum is L2");
ok(!IS_L2.has("ethereum"), "IS_L2: ethereum is NOT L2");

// ----------------------------------------------------------------------------
// Input validation
// ----------------------------------------------------------------------------
async function throws(promise, status, label) {
  try { await promise; fail++; console.error(`ASSERT FAIL - ${label} (did not throw)`); }
  catch (e) {
    if (e.statusCode === status) { pass++; console.log(`ok - ${label} → ${status}`); }
    else { fail++; console.error(`ASSERT FAIL - ${label}: expected ${status}, got ${e.statusCode} (${e.message})`); }
  }
}

// mev-block-payment requires one of slot/blockNumber
await throws(h("mev-block-payment")({}), 400, "mev-block-payment: missing slot+blockNumber");
await throws(h("mev-block-payment")({ slot: "not-a-number", blockNumber: "also-not" }), 400, "mev-block-payment: non-numeric inputs");

// l2-gas-comparison requires Alchemy key (or empty network filter)
await throws(h("l2-gas-comparison")({ networks: ["solana", "tezos"] }), 400, "l2-gas-comparison: all-bad networks → 400");

// Alchemy 503 path for l2-gas-comparison
const stashedKey = process.env.ALCHEMY_API_KEY;
delete process.env.ALCHEMY_API_KEY;
await throws(h("l2-gas-comparison")({ networks: ["base"] }), 503, "l2-gas-comparison: 503 without ALCHEMY_API_KEY");
if (stashedKey) process.env.ALCHEMY_API_KEY = stashedKey;

// ----------------------------------------------------------------------------
// Every relay answer names the relay that answered: `relay` and `source`.
// Stubbed fetch: the first relay refuses, the second answers.
// ----------------------------------------------------------------------------
{
  const realFetch = globalThis.fetch;
  const row = { slot: "100", block_number: "200", block_hash: "0xbh", builder_pubkey: "0x" + "b".repeat(96), proposer_pubkey: "0x" + "c".repeat(96), value: "1000000000000000000", gas_used: "1", gas_limit: "2", num_tx: "3" };
  const asked = [];
  globalThis.fetch = async (url) => {
    const host = new URL(String(url)).host; asked.push(host);
    if (host === "boost-relay.flashbots.net") return new Response("rate limited", { status: 429 });
    return new Response(JSON.stringify([row]), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    for (const [slug, input] of [["mev-recent-blocks", { limit: 1 }], ["mev-builder-share", { window: 10 }], ["mev-block-payment", { slot: 100 }]]) {
      asked.length = 0;
      const r = await h(slug)(input);
      ok(r.relay === "ultrasound" && r.source === "relay.ultrasound.money", `${slug}: names the relay that answered (relay=${r.relay}, source=${r.source}; asked ${asked.join(", ")})`);
    }
    globalThis.fetch = async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    const miss = await h("mev-block-payment")({ slot: 1 });
    ok(miss.found === false && miss.relay === "flashbots" && miss.source === "boost-relay.flashbots.net", "mev-block-payment not found: names the relay asked");
  } finally { globalThis.fetch = realFetch; }
  for (const slug of ["mev-recent-blocks", "mev-builder-share", "mev-block-payment"]) {
    const ex = MEV_AND_L2_TOOLS.find((t) => t.slug === slug).discovery.output.example;
    ok(typeof ex.source === "string" && ex.relay, `${slug}: published example carries relay and source`);
  }
}

// ----------------------------------------------------------------------------
// A relay's `limit` is an upper bound: the Flashbots relay answers only its own
// recent range (17 rows for window=20 failed the corpus on 2026-12-11). A short
// answer walks on to the next relay; the fullest single relay's answer is
// served, and the partial-answer fields say when no relay held the window.
// ----------------------------------------------------------------------------
{
  const realFetch = globalThis.fetch;
  const mk = (n, base) => Array.from({ length: n }, (_, i) => ({ slot: String(base + i), block_number: String(base + i), block_hash: `0x${base + i}`, builder_pubkey: "0x" + (i % 2 ? "b" : "d").repeat(96), proposer_pubkey: "0x" + "c".repeat(96), value: "1000000000000000000", gas_used: "1", gas_limit: "2", num_tx: "3" }));
  const stub = (counts, { keep = false } = {}) => {
    if (!keep) __test.resetRelayMemory();
    const asked = [];
    globalThis.fetch = async (url, init) => {
      const u = new URL(String(url)); asked.push(u.host);
      const n = counts[u.host];
      if (n === "fail") return new Response("down", { status: 500 });
      if (n === "hang") return new Promise((_, rej) => { const sg = init?.signal; if (sg) sg.addEventListener("abort", () => rej(sg.reason || new Error("aborted"))); });
      const lim = Number(u.searchParams.get("limit")) || 0;
      return new Response(JSON.stringify(mk(Math.min(n, lim), 1000)), { status: 200, headers: { "content-type": "application/json" } });
    };
    return asked;
  };
  try {
    let asked = stub({ "boost-relay.flashbots.net": 17, "relay.ultrasound.money": 200, "agnostic-relay.net": 200 });
    let r = await h("mev-builder-share")({ window: 20 });
    ok(r.windowBlocks === 20 && r.relay === "ultrasound" && r.complete === true && r.truncated === false && r.matched === 20 && r.requestedWindow === 20, `short first relay: the next relay's full window is served (windowBlocks=${r.windowBlocks}, relay=${r.relay}, complete=${r.complete}; asked ${asked.join(", ")})`);
    asked = stub({ "boost-relay.flashbots.net": 200, "relay.ultrasound.money": 200, "agnostic-relay.net": 200 });
    r = await h("mev-builder-share")({ window: 20 });
    ok(r.windowBlocks === 20 && r.relay === "flashbots" && r.complete === true && asked.length === 1, `control: a full first relay is served with no other relay asked (asked ${asked.join(", ")})`);
    asked = stub({ "boost-relay.flashbots.net": 17, "relay.ultrasound.money": 12, "agnostic-relay.net": "fail" });
    r = await h("mev-builder-share")({ window: 20 });
    ok(r.windowBlocks === 17 && r.relay === "flashbots" && r.complete === false && r.truncated === true && r.matched === 20 && r.returned === 17, `no relay holds the window: the fullest relay is served and says complete:false (windowBlocks=${r.windowBlocks}, relay=${r.relay}, returned=${r.returned}/${r.matched})`);
    asked = stub({ "boost-relay.flashbots.net": 3, "relay.ultrasound.money": 200, "agnostic-relay.net": 200 });
    const rb = await h("mev-recent-blocks")({ limit: 5 });
    ok(rb.count === 5 && rb.relay === "ultrasound" && rb.complete === true && rb.matched === 5, `mev-recent-blocks: a short relay walks on too (count=${rb.count}, relay=${rb.relay})`);
    asked = stub({ "boost-relay.flashbots.net": 3, "relay.ultrasound.money": 2, "agnostic-relay.net": 1 });
    const rs = await h("mev-recent-blocks")({ limit: 5 });
    ok(rs.count === 3 && rs.complete === false && rs.matched === 5 && rs.returned === 3, `mev-recent-blocks: all short serves the fullest with complete:false (count=${rs.count})`);
    asked = stub({ "boost-relay.flashbots.net": 0, "relay.ultrasound.money": 0, "agnostic-relay.net": 0 });
    const miss = await h("mev-block-payment")({ slot: 1 });
    ok(miss.found === false && asked.length === 1, `control: a slot lookup asks for no row count and stops at the first answer (asked ${asked.join(", ")})`);

    // The walk after a short answer has its own short budget: a later relay
    // that hangs costs SHORT_WALK_BUDGET_MS in all, not one 12 s read each.
    // (upstreamFetch's deadline timer is unref'd; hold the loop open meanwhile.)
    const keepAlive = setInterval(() => {}, 1000);
    asked = stub({ "boost-relay.flashbots.net": 46, "relay.ultrasound.money": "hang", "agnostic-relay.net": 46 });
    let t0 = performance.now();
    r = await h("mev-builder-share")({ window: 100 });
    let ms = performance.now() - t0;
    clearInterval(keepAlive);
    ok(r.windowBlocks === 46 && r.complete === false && ms < __test.SHORT_WALK_BUDGET_MS + 1000, `a hung relay after a short answer: served within the walk budget, complete:false (${Math.round(ms)} ms, asked ${asked.join(", ")})`);
    // Remembered: the hung relay is not read again; the relay the budget did
    // not reach is read once, then remembered too, so a later call makes one read.
    asked = stub({ "boost-relay.flashbots.net": 46, "relay.ultrasound.money": "hang", "agnostic-relay.net": 46 }, { keep: true });
    t0 = performance.now();
    r = await h("mev-builder-share")({ window: 100 });
    ms = performance.now() - t0;
    ok(!asked.includes("relay.ultrasound.money") && r.windowBlocks === 46 && r.complete === false && ms < 1000, `a relay that hung after a short answer is not walked to again (asked ${asked.join(", ")}, ${Math.round(ms)} ms)`);
    asked = stub({ "boost-relay.flashbots.net": 46, "relay.ultrasound.money": "hang", "agnostic-relay.net": 46 }, { keep: true });
    r = await h("mev-builder-share")({ window: 100 });
    ok(asked.length === 1 && r.windowBlocks === 46 && r.complete === false && r.truncated === true, `remembered short relays are not walked again: one read, still complete:false (asked ${asked.join(", ")})`);
    // Control: a want a remembered relay held still walks to it.
    asked = stub({ "boost-relay.flashbots.net": 46, "relay.ultrasound.money": 46, "agnostic-relay.net": 46 });
    await h("mev-builder-share")({ window: 100 });
    asked = stub({ "boost-relay.flashbots.net": 3, "relay.ultrasound.money": 200, "agnostic-relay.net": 46 }, { keep: true });
    r = await h("mev-builder-share")({ window: 40 });
    ok(r.windowBlocks === 40 && r.complete === true && asked.join(",") === "boost-relay.flashbots.net,relay.ultrasound.money", `control: a remembered relay is skipped only for a want above what it answered (asked ${asked.join(", ")}, relay=${r.relay})`);
    // Control: a call whose first relay fails still reads a remembered relay
    // (no answer is held yet).
    asked = stub({ "boost-relay.flashbots.net": 46, "relay.ultrasound.money": 10, "agnostic-relay.net": 10 });
    await h("mev-builder-share")({ window: 100 });
    asked = stub({ "boost-relay.flashbots.net": "fail", "relay.ultrasound.money": 10, "agnostic-relay.net": 100 }, { keep: true });
    r = await h("mev-builder-share")({ window: 100 });
    ok(r.windowBlocks === 10 && r.relay === "ultrasound" && r.complete === false && asked.includes("relay.ultrasound.money"), `control: with no answer held the walk reads a remembered relay (asked ${asked.join(", ")})`);
    // The memory ends after SHORT_MEMORY_MS: the walk is made again.
    asked = stub({ "boost-relay.flashbots.net": 46, "relay.ultrasound.money": 10, "agnostic-relay.net": 10 });
    await h("mev-builder-share")({ window: 100 });
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + __test.SHORT_MEMORY_MS + 1;
      asked = stub({ "boost-relay.flashbots.net": 46, "relay.ultrasound.money": 10, "agnostic-relay.net": 10 }, { keep: true });
      await h("mev-builder-share")({ window: 100 });
      ok(asked.length === 3, `after SHORT_MEMORY_MS the walk is made again (asked ${asked.join(", ")})`);
    } finally { Date.now = realNow; }
  } finally { globalThis.fetch = realFetch; }
}

// ----------------------------------------------------------------------------
// Live tests (opt-in)
// ----------------------------------------------------------------------------
if (process.env.MEV_LIVE_TEST === "1") {
  console.log("\n--- live tests ---");
  try {
    const recent = await h("mev-recent-blocks")({ limit: 3 });
    ok(typeof recent.count === "number" && recent.count > 0, `live mev-recent-blocks: count=${recent.count}`);
    ok(Array.isArray(recent.blocks), "live mev-recent-blocks: blocks array");
    if (recent.blocks[0]) {
      ok(typeof recent.blocks[0].blockNumber === "number", "live mev-recent-blocks: blockNumber numeric");
      ok(typeof recent.blocks[0].builderPubkey === "string", "live mev-recent-blocks: builderPubkey string");
    }

    const share = await h("mev-builder-share")({ window: 50 });
    ok(typeof share.uniqueBuilders === "number" && share.uniqueBuilders > 0, `live mev-builder-share: uniqueBuilders=${share.uniqueBuilders}`);
    ok(Array.isArray(share.builders), "live mev-builder-share: builders array");

    if (process.env.ALCHEMY_API_KEY) {
      const gas = await h("l2-gas-comparison")({ networks: ["base", "arbitrum"] });
      ok(Array.isArray(gas.networks), "live l2-gas-comparison: networks array");
      ok(typeof gas.queriedAt === "string", "live l2-gas-comparison: queriedAt");
    }
  } catch (e) {
    console.error(`LIVE ERR: ${e.message}`);
    fail++;
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
