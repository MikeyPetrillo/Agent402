// scripts/test-token-traders-kit.js
// Offline tests for src/tools/token-traders-kit.js (token-top-traders). fetch
// is STUBBED: no key, no network. Pins: no lane -> 503 before any fetch; bad
// input -> 400 before any fetch; Swap logs decoded with the pools' sign
// conventions (v3 signed deltas, v2 in/out) into per-wallet bought, sold and
// net rows keyed on the transaction's sender (not the log's router topics);
// USD values from stablecoin quotes and the reference pool's WETH price;
// first-seen blocks; the three ranks; the transaction cap trimming to whole
// newest blocks with the partial window in fields; a refused log range
// halved; the log-read cap flagged; reads counted and under the ceiling; a
// PublicNode override never read; lane failover; upstream text never relayed;
// the copy holds no rating words.

import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { TOKEN_TRADERS_TOOLS, NETWORKS, V2_SWAP_TOPIC, MAX_TXS, MAX_LOG_READS, CHUNK_BLOCKS, TX_BATCH,
  decodeSwap, decodeSymbol, trimToTxCap, rankTraders, readCeilingOf, lanesFor, isRangeRefusal } from "../src/tools/token-traders-kit.js";
import { V3_SWAP_TOPIC } from "../src/stock-swap-bars.js";
import { isHost } from "./lib/url-host.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { METERED_SLUGS } from "../src/metered-slugs.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
async function status(fn, code, m) {
  try { await fn(); fail++; console.error(`FAIL - ${m} (did not throw)`); return null; }
  catch (e) { ok(e.statusCode === code, `${m} (got ${e.statusCode}: ${e.message})`); return e; }
}

const tool = TOKEN_TRADERS_TOOLS.find((t) => t.slug === "token-top-traders");
const run = (i) => tool.handler(i);

// ---- fixtures ----------------------------------------------------------------
const B = NETWORKS.base;
const WETH = B.weth, USDC = B.quotes.find((q) => q.symbol === "USDC").address;
const TOKEN = "0x1111111111111111111111111111111111111111"; // sorts under WETH and USDC: token0 in both pools
const POOL_V3 = "0x00000000000000000000000000000000000000a3";
const POOL_V2 = "0x00000000000000000000000000000000000000b2";
const REF = "0x00000000000000000000000000000000000000ef";
const ROUTER = "0x00000000000000000000000000000000000000cc";
const W1 = "0x000000000000000000000000000000000000a001", W2 = "0x000000000000000000000000000000000000a002";
const HEAD = 1_000_000;

const pad = (h) => String(h).replace(/^0x/, "").toLowerCase().padStart(64, "0");
const int256 = (v) => pad((BigInt(v) < 0n ? (1n << 256n) + BigInt(v) : BigInt(v)).toString(16));
const hex = (n) => "0x" + n.toString(16);
const txh = (n) => "0x" + n.toString(16).padStart(64, "0");
const topicAddr = (a) => "0x" + pad(a);
// WETH (0x42..) < USDC (0x83..): WETH is token0 of the reference pool. A
// sqrtPriceX96 for 2000 USDC per WETH: sqrt(2000e6 / 1e18) * 2^96.
const SQRT_2000 = BigInt(Math.round(Math.sqrt(2000e6 / 1e18) * 2 ** 48)) * (1n << 48n);

/** A v3 Swap log: the pool's signed deltas (positive = the pool took it in). */
function v3Log({ block, tx, logIndex = 0, txIndex = 0, d0, d1, pool = POOL_V3 }) {
  return { address: pool, blockNumber: hex(block), transactionHash: tx, logIndex: hex(logIndex), transactionIndex: hex(txIndex), removed: false,
    topics: [V3_SWAP_TOPIC, topicAddr(ROUTER), topicAddr(ROUTER)], data: "0x" + int256(d0) + int256(d1) + pad("1") + pad("1") + int256(0) };
}
/** A v2 Swap log: amounts in and out. */
function v2Log({ block, tx, logIndex = 0, txIndex = 0, in0 = 0n, in1 = 0n, out0 = 0n, out1 = 0n, pool = POOL_V2 }) {
  return { address: pool, blockNumber: hex(block), transactionHash: tx, logIndex: hex(logIndex), transactionIndex: hex(txIndex), removed: false,
    topics: [V2_SWAP_TOPIC, topicAddr(ROUTER), topicAddr(ROUTER)], data: "0x" + [in0, in1, out0, out1].map((v) => pad(BigInt(v).toString(16))).join("") };
}

// ---- fetch stub --------------------------------------------------------------
const realFetch = globalThis.fetch;
let requests = [];
let world = null;
function defaultWorld() {
  return {
    decimals: 18, symbolHex: "0x" + pad("20") + pad("3") + Buffer.from("TKN").toString("hex").padEnd(64, "0"),
    pools: { [`v3:${WETH}:3000`]: POOL_V3, [`v2:${USDC}`]: POOL_V2 },
    ref: REF, refSqrt: SQRT_2000,
    logs: [], senders: {},
    getLogs: null, // optional (filter) -> logs | { error }
    httpFail: null, // optional (url) -> status
  };
}
function answer(req) {
  const { method, params } = req;
  if (method === "eth_blockNumber") return { result: hex(HEAD) };
  if (method === "eth_call") {
    const { to, data } = params[0];
    const sel = data.slice(0, 10);
    if (to === TOKEN && sel === "0x313ce567") return { result: world.decimals == null ? "0x" : "0x" + pad(world.decimals.toString(16)) };
    if (to === TOKEN && sel === "0x95d89b41") return { result: world.symbolHex };
    if (to === B.v3Factory && sel === "0x1698ee82") {
      const a = "0x" + data.slice(10 + 24, 74), b = "0x" + data.slice(74 + 24, 138), fee = Number(BigInt("0x" + data.slice(138, 202)));
      if (a === WETH && b === USDC && fee === 500) return { result: "0x" + pad(world.ref) };
      return { result: "0x" + pad(world.pools[`v3:${b}:${fee}`] || "0") };
    }
    if (to === B.v2Factory && sel === "0xe6a43905") { const b = "0x" + data.slice(74 + 24, 138); return { result: "0x" + pad(world.pools[`v2:${b}`] || "0") }; }
    if (to === world.ref && sel === "0x3850c7bd") return { result: "0x" + pad(world.refSqrt.toString(16)) + pad("0").repeat(6) };
    return { result: "0x" };
  }
  if (method === "eth_getLogs") {
    const f = params[0];
    if (world.getLogs) { const r = world.getLogs(f); if (r?.error) return { error: r.error }; return { result: r }; }
    const from = Number.parseInt(f.fromBlock, 16), to = Number.parseInt(f.toBlock, 16);
    const addrs = new Set(f.address);
    return { result: world.logs.filter((l) => addrs.has(l.address) && Number.parseInt(l.blockNumber, 16) >= from && Number.parseInt(l.blockNumber, 16) <= to) };
  }
  if (method === "eth_getTransactionByHash") { const from = world.senders[params[0]]; return { result: from ? { hash: params[0], from } : null }; }
  return { error: { code: -32601, message: "method not found" } };
}
function install() {
  requests = [];
  globalThis.fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    requests.push({ url: String(url), body });
    const st = world.httpFail?.(String(url));
    if (st) return { ok: false, status: st, json: async () => ({}), text: async () => "upstream secret detail 0xdeadbeef" };
    const one = (r) => ({ jsonrpc: "2.0", id: r.id, ...answer(r) });
    const out = Array.isArray(body) ? body.map(one) : one(body);
    return { ok: true, status: 200, json: async () => out, text: async () => JSON.stringify(out) };
  };
}
const calls = (method) => requests.flatMap((r) => (Array.isArray(r.body) ? r.body : [r.body])).filter((c) => c.method === method);
const KEY = "test-key-not-real";
process.env.ALCHEMY_API_KEY = KEY;
delete process.env.EVM_RPC_8453;
delete process.env.EVM_RPC_1;

// ---- 0. catalog shape and copy -------------------------------------------------
ok(tool && tool.route === "POST /api/token-top-traders" && tool.category === "crypto" && /^\$\d/.test(tool.price), "token-top-traders is a POST crypto tool with a price");
ok(WALLET_ONLY_SLUGS.has("token-top-traders"), "wallet-only (WALLET_ONLY_SLUGS): it reaches the network on its own example");
ok(METERED_SLUGS.has("token-top-traders"), "the catalog sweeps skip it (METERED_SLUGS): its reads need the keyed lane");
{
  const copy = [tool.name, tool.slug, tool.description, ...(tool.aliases || []), ...(tool.tags || [])].join(" ");
  ok(!/smart[\s-]?money|whale|alpha|\bkol\b|insider|influencer|signal|recommend(?!ation\b)|should buy|best trader/i.test(copy.replace(/not a rating or a recommendation/i, "")), "no rating or advice words in the name, slug, aliases, tags or description");
  ok(/not a rating or a recommendation/i.test(tool.description), "the description says the answer is amounts and counts, not a rating or a recommendation");
  ok(!/\$\d/.test(tool.description), "the description types no price");
  ok(Array.isArray(tool.upstreamHosts) && tool.upstreamHosts.every((h) => /\.g\.alchemy\.com$/.test(h)), "upstreamHosts names the keyed hosts only");
  ok(tool.discovery.input.token && tool.discovery.inputSchema.required.includes("token"), "the published example names a token");
}

// ---- 1. lanes ----------------------------------------------------------------------
{
  ok(lanesFor(B, {}).length === 0, "no key and no override: no lane");
  ok(lanesFor(B, { ALCHEMY_API_KEY: "k" })[0] === "https://base-mainnet.g.alchemy.com/v2/k", "Base reads the keyed lane");
  ok(lanesFor(NETWORKS.ethereum, { ALCHEMY_API_KEY: "k" })[0] === "https://eth-mainnet.g.alchemy.com/v2/k", "Ethereum reads the keyed lane");
  const pn = lanesFor(B, { ALCHEMY_API_KEY: "k", EVM_RPC_8453: "https://base-rpc.publicnode.com" });
  ok(pn.length === 1 && !pn.some((u) => /publicnode/.test(u)), "a PublicNode override is never a lane");
  ok(lanesFor(B, { EVM_RPC_8453: "https://rpc.example.test" })[0] === "https://rpc.example.test", "an operator's EVM_RPC_8453 is a lane");
}
world = defaultWorld(); install();
{
  const saved = process.env.ALCHEMY_API_KEY; delete process.env.ALCHEMY_API_KEY;
  await status(() => run({ token: TOKEN }), 503, "no lane: 503");
  ok(requests.length === 0, "no lane: nothing fetched");
  process.env.ALCHEMY_API_KEY = saved;
}

// ---- 2. input validation (no fetch) -------------------------------------------------
requests = [];
await status(() => run({}), 400, "missing token -> 400");
await status(() => run({ token: "0x12" }), 400, "short token -> 400");
await status(() => run({ token: TOKEN, network: "solana" }), 400, "unsupported network -> 400");
await status(() => run({ token: TOKEN, rank: "best" }), 400, "unknown rank -> 400");
await status(() => run({ token: TOKEN, blocks: 2 }), 400, "blocks under 10 -> 400");
await status(() => run({ token: TOKEN, limit: 0 }), 400, "limit 0 -> 400");
await status(() => run({ token: TOKEN, limit: { toString: null } }), 400, "a limit that cannot be read -> 400");
await status(() => run({ token: TOKEN, rank: { toString: null }, network: { valueOf: null } }), 400, "a rank or network that cannot be read -> 400");
ok(requests.length === 0, "input errors fetch nothing");

// ---- 3. decoding ------------------------------------------------------------------------
{
  const p3 = { address: POOL_V3, version: "v3", quote: "WETH", tokenIsToken0: true };
  const buy = decodeSwap(v3Log({ block: 10, tx: txh(1), d0: -5n * 10n ** 18n, d1: 2n * 10n ** 17n }), p3);
  ok(buy && buy.boughtRaw === 5n * 10n ** 18n && buy.soldRaw === 0n && buy.quoteRaw === 2n * 10n ** 17n, "v3: the pool paying out the token (negative delta) is a buy of it");
  const sell = decodeSwap(v3Log({ block: 10, tx: txh(1), d0: 3n * 10n ** 18n, d1: -1n * 10n ** 17n }), p3);
  ok(sell && sell.soldRaw === 3n * 10n ** 18n && sell.boughtRaw === 0n && sell.quoteRaw === 10n ** 17n, "v3: the pool taking the token in is a sell of it");
  const as1 = decodeSwap(v3Log({ block: 10, tx: txh(1), d0: 2n * 10n ** 17n, d1: -5n * 10n ** 18n }), { ...p3, tokenIsToken0: false });
  ok(as1 && as1.boughtRaw === 5n * 10n ** 18n && as1.quoteRaw === 2n * 10n ** 17n, "v3: a token on the token1 side reads amount1");
  const p2 = { address: POOL_V2, version: "v2", quote: "USDC", tokenIsToken0: true };
  const v2sell = decodeSwap(v2Log({ block: 11, tx: txh(2), in0: 4n * 10n ** 18n, out1: 8_000_000n }), p2);
  ok(v2sell && v2sell.soldRaw === 4n * 10n ** 18n && v2sell.quoteRaw === 8_000_000n, "v2: amount0In is the token sold, amount1Out the quote");
  const v2buy = decodeSwap(v2Log({ block: 11, tx: txh(2), in1: 6_000_000n, out0: 3n * 10n ** 18n }), p2);
  ok(v2buy && v2buy.boughtRaw === 3n * 10n ** 18n && v2buy.quoteRaw === 6_000_000n, "v2: amount0Out is the token bought, amount1In the quote");
  ok(decodeSwap(v2Log({ block: 11, tx: txh(2), in0: 1n }), p3) === null, "a v2 topic on a v3 pool is not a swap of it");
  ok(decodeSwap({ ...v3Log({ block: 10, tx: txh(1), d0: -1n, d1: 1n }), removed: true }, p3) === null, "a removed log is skipped");
  ok(decodeSymbol("0x" + pad("20") + pad("4") + Buffer.from("cbBT").toString("hex").padEnd(64, "0")) === "cbBT", "an ABI string symbol");
  ok(decodeSymbol("0x" + Buffer.from("MKR").toString("hex").padEnd(64, "0")) === "MKR", "a bytes32 symbol");
  ok(isRangeRefusal({ rpcMessage: "Log response size exceeded. You can make eth_getLogs requests with up to a 2K block range" }) && !isRangeRefusal({ message: "execution reverted" }), "range refusals are told from other errors");
}

// ---- 4. the full path ------------------------------------------------------------------------
{
  world = defaultWorld();
  const tA = txh(0xa1), tB = txh(0xb2), tC = txh(0xc3);
  world.logs = [
    // W1 buys 10 TKN for 0.5 WETH through a router (the log's topics name the router).
    v3Log({ block: HEAD - 100, tx: tA, d0: -10n * 10n ** 18n, d1: 5n * 10n ** 17n }),
    // W2 sells 4 TKN for 900 USDC on the v2 pair.
    v2Log({ block: HEAD - 50, tx: tB, in0: 4n * 10n ** 18n, out1: 900_000_000n }),
    // W1 sells 2 TKN for 0.1 WETH later.
    v3Log({ block: HEAD - 10, tx: tC, d0: 2n * 10n ** 18n, d1: -1n * 10n ** 17n }),
  ];
  world.senders = { [tA]: W1, [tB]: W2, [tC]: W1 };
  install();
  const r = await run({ token: TOKEN.toUpperCase().replace("0X", "0x") });
  ok(r.network === "base" && r.token.symbol === "TKN" && r.token.decimals === 18, "token facts from the chain");
  ok(r.pools.length === 2 && r.pools.some((p) => p.version === "v3" && p.fee === 3000 && p.quote === "WETH") && r.pools.some((p) => p.version === "v2" && p.quote === "USDC"), "both pool versions found through their factories");
  ok(Math.abs(r.quotePricesUsd.WETH - 2000) < 0.01 && r.quotePricesUsd.USDC === 1, `WETH valued at the reference pool (${r.quotePricesUsd.WETH}), USDC at 1`);
  const w1 = r.traders.find((t) => t.address === W1), w2 = r.traders.find((t) => t.address === W2);
  ok(w1 && w2 && !r.traders.some((t) => t.address === ROUTER), "traders are the transactions' senders, never the router the logs name");
  ok(w1.boughtToken === 10 && w1.soldToken === 2 && w1.netToken === 8 && w1.trades === 2 && w1.transactions === 2, "W1: bought 10, sold 2, net 8 over two transactions");
  ok(w1.boughtUsd === 1000 && w1.soldUsd === 200 && w1.netUsd === 800 && w1.volumeUsd === 1200, `W1 USD: 1000 bought, 200 sold (got ${w1.boughtUsd}/${w1.soldUsd})`);
  ok(w1.firstSeenBlock === HEAD - 100 && w1.lastSeenBlock === HEAD - 10, "W1's first and last block in the window");
  ok(w2.soldToken === 4 && w2.soldUsd === 900 && w2.netUsd === -900 && w2.boughtToken === 0, "W2: sold 4 for 900 USDC");
  ok(r.traders[0].address === W1 && r.rank === "volume", "rank volume: the larger gross volume first");
  ok(r.totals.swaps === 3 && r.totals.transactions === 3 && r.totals.traders === 2 && r.totals.volumeUsd === 2100, "totals over the window");
  ok(r.window.complete === true && r.partial === false && r.window.coveredFromBlock === r.window.fromBlock && r.window.toBlock === HEAD - 2, "a whole window reads complete, up to two blocks under the head");
  ok(r.window.blocks === B.defaultBlocks && r.window.fromBlock === HEAD - 2 - B.defaultBlocks + 1, "the default window is the network's default block count");
  ok(r.returned === 2 && r.matched === 2 && r.complete === true && r.truncated === false, "the list states returned and matched (partialFields)");
  ok(calls("eth_getTransactionByHash").length === 3, "one transaction read per swapping transaction");
  ok(requests.every((q) => q.url === `https://base-mainnet.g.alchemy.com/v2/${KEY}`), "every read went to the keyed Base lane");
  ok(r.reads.httpRequests === requests.length && r.reads.rpcCalls === requests.reduce((a, q) => a + (Array.isArray(q.body) ? q.body.length : 1), 0), `reads counts what was sent (${r.reads.httpRequests} requests, ${r.reads.rpcCalls} calls)`);
  ok(r.reads.rpcCalls <= readCeilingOf(B) && r.reads.rpcCallCeiling === readCeilingOf(B), "reads stay under the published ceiling");
  ok(typeof r.method?.trader === "string" && /sender/.test(r.method.trader) && /router/.test(r.method.trader), "method states how a trader is credited");

  const bought = await run({ token: TOKEN, rank: "bought" });
  ok(bought.traders.length === 1 && bought.traders[0].address === W1 && bought.matched === 1, "rank bought: net buyers only");
  const sold = await run({ token: TOKEN, rank: "sold" });
  ok(sold.traders.length === 1 && sold.traders[0].address === W2, "rank sold: net sellers only");
  const one = await run({ token: TOKEN, limit: 1 });
  ok(one.traders.length === 1 && one.matched === 2 && one.truncated === true, "limit 1 of 2: truncated in fields");
  const big = await run({ token: TOKEN, limit: 500, blocks: 999999 });
  ok(big.requestedExceededMax === true && big.window.blocks === B.maxBlocks, "an over-large limit or window is clamped and says so");

  // A transaction that does not answer is left out and flagged.
  world.senders = { [tA]: W1, [tB]: W2 };
  install();
  const miss = await run({ token: TOKEN });
  ok(miss.partial === true && miss.partialReasons.some((s) => /did not answer/.test(s)) && miss.totals.swaps === 2, "an unanswered transaction is left out and flagged");
}

// ---- 5. the transaction cap ---------------------------------------------------------------
{
  world = defaultWorld();
  const n = MAX_TXS + 30;
  for (let k = 0; k < n; k++) {
    const t = txh(0x1000 + k);
    world.logs.push(v3Log({ block: HEAD - 2 - Math.floor(k / 3), tx: t, txIndex: k % 3, d0: -(10n ** 18n), d1: 10n ** 16n }));
    world.senders[t] = "0x" + (0xb000 + (k % 40)).toString(16).padStart(40, "0");
  }
  install();
  const r = await run({ token: TOKEN });
  const keptBlocks = Math.floor(MAX_TXS / 3);
  ok(r.window.complete === false && r.partial === true && r.partialReasons.some((s) => /transactions/.test(s)), "more transactions than the cap: partial, in fields");
  ok(r.window.coveredFromBlock === HEAD - 2 - keptBlocks + 1, `the newest whole blocks that fit are covered (from ${r.window.coveredFromBlock})`);
  ok(r.totals.transactions === MAX_TXS && calls("eth_getTransactionByHash").length === MAX_TXS, `exactly ${MAX_TXS} transactions read`);
  ok(requests.filter((q) => Array.isArray(q.body) && q.body.some((c) => c.method === "eth_getTransactionByHash")).every((q) => q.body.length <= TX_BATCH + 1), `transaction reads go ${TX_BATCH} to a request`);
  ok(r.reads.rpcCalls <= readCeilingOf(B), "the capped run stays under the read ceiling");

  const t = trimToTxCap([{ tx: "a", block: 9, txIndex: 0 }, { tx: "b", block: 9, txIndex: 1 }, { tx: "c", block: 9, txIndex: 2 }], 2, 1);
  ok(t.firstBlockPartial === true && t.txsKept === 2 && t.coveredFromBlock === 9 && t.kept.every((s) => s.tx !== "a"), "one block over the cap: its latest transactions, flagged");
}

// ---- 6. a refused log range is halved; the log-read cap ---------------------------------------
{
  world = defaultWorld();
  const t1 = txh(0xd1); world.logs = [v3Log({ block: HEAD - 1000, tx: t1, d0: -(10n ** 18n), d1: 10n ** 16n })]; world.senders = { [t1]: W1 };
  let refused = 0;
  const base = answer;
  world.getLogs = (f) => {
    const span = Number.parseInt(f.toBlock, 16) - Number.parseInt(f.fromBlock, 16) + 1;
    if (span > 1000) { refused++; return { error: { code: -32602, message: "Log response size exceeded. You can make eth_getLogs requests with up to a 1,000 block range" } }; }
    const saved = world.getLogs; world.getLogs = null; const out = base({ method: "eth_getLogs", params: [f] }).result; world.getLogs = saved; return out;
  };
  install();
  const r = await run({ token: TOKEN, blocks: 1800 });
  ok(refused === 1 && r.window.complete === true && r.traders.length === 1, `a refused range is halved and the window still covered (refused ${refused})`);
  ok(calls("eth_getLogs").every((c) => Array.isArray(c.params[0].address) && c.params[0].topics[0].includes(V3_SWAP_TOPIC) && c.params[0].topics[0].includes(V2_SWAP_TOPIC)), "one getLogs filter reads both Swap topics over every pool");

  world.getLogs = (f) => {
    const span = Number.parseInt(f.toBlock, 16) - Number.parseInt(f.fromBlock, 16) + 1;
    return span > 300 ? { error: { message: "query returned more than 10000 results" } } : [];
  };
  install();
  const capped = await run({ token: TOKEN, blocks: 7200 });
  ok(calls("eth_getLogs").length === MAX_LOG_READS && capped.partial === true && capped.partialReasons.some((s) => /log reads/.test(s)) && capped.window.coveredFromBlock > capped.window.fromBlock, `the log reads stop at ${MAX_LOG_READS} and the partial window says so`);
  ok(CHUNK_BLOCKS >= 1000, "chunks are sized for the keyed lane's range");

  // A busy token's log answer runs past 16 MB (12 swaps a block) and is served;
  // one past the scan cap (64 MB) is read again in halves, on the same lane.
  for (const [perBlock, reads] of [[12, 1], [50, 2]]) {
    world = defaultWorld();
    let most = 0;
    world.getLogs = (f) => {
      const out = [];
      for (let b = Number.parseInt(f.fromBlock, 16); b <= Number.parseInt(f.toBlock, 16); b++) for (let k = 0; k < perBlock; k++) {
        const tx = txh(b * 100 + k); world.senders[tx] = W1;
        out.push({ ...v3Log({ block: b, tx, logIndex: k, d0: -(10n ** 18n), d1: 10n ** 16n }), blockHash: txh(b), blockTimestamp: hex(b) });
      }
      most = Math.max(most, JSON.stringify(out).length);
      return out;
    };
    install();
    const busy = await run({ token: TOKEN, blocks: 2000 }).catch((e) => e);
    ok(most > (perBlock === 12 ? 16e6 : 64e6) && busy.traders?.length === 1 && calls("eth_getLogs").length === reads, `${perBlock} swaps a block over 2,000 blocks (${(most / 1e6).toFixed(1)} MB) is served in ${reads} log read(s) (${busy.statusCode ?? 200} ${busy.message ?? ""})`);
  }
}

// ---- 7. no pool, not a token, failures ------------------------------------------------------------
{
  world = defaultWorld(); world.pools = {}; install();
  await status(() => run({ token: TOKEN }), 404, "no Uniswap pool: 404 (not charged)");
  world = defaultWorld(); world.decimals = null; install();
  await status(() => run({ token: TOKEN }), 404, "no decimals answer: not a token, 404");
  world = defaultWorld(); world.httpFail = () => 500; install();
  const e = await status(() => run({ token: TOKEN }), 502, "an upstream 500: 502");
  ok(e && !/secret|deadbeef/.test(e.message), "the upstream body is never relayed");
  world = defaultWorld(); world.httpFail = () => 429; install();
  await status(() => run({ token: TOKEN }), 503, "an upstream 429: 503");

  // Failover: the operator's lane fails, the keyed lane answers.
  process.env.EVM_RPC_8453 = "https://rpc.operator.test";
  world = defaultWorld(); world.httpFail = (u) => (isHost(u, "rpc.operator.test") ? 502 : null); install();
  const r = await run({ token: TOKEN });
  ok(r.network === "base" && requests.some((q) => isHost(q.url, "base-mainnet.g.alchemy.com")), "a failing lane moves to the next one");
  delete process.env.EVM_RPC_8453;

  // Ethereum: three quotes, its own factories, its own ceiling.
  world = defaultWorld(); install();
  const eth = await status(() => run({ token: TOKEN, network: "ethereum" }), 404, "ethereum: the Base fixture pools are not on Ethereum's factories");
  ok(eth && requests.every((q) => isHost(q.url, "eth-mainnet.g.alchemy.com")) && /USDT/.test(eth.message), "ethereum reads its keyed lane and its three quotes");
  ok(readCeilingOf(NETWORKS.ethereum) > readCeilingOf(B), "the ceiling counts each network's quote lookups");
}

// ---- 7b. the tool's share of the keyed ceiling ------------------------------------------------
{
  const caps = await import("../src/upstream-hard-caps.js");
  const { secondsToNextUtcDay, KEYED_SHARE } = await import("../src/tools/token-traders-kit.js");
  const share = caps.HARD_CAP_SHARES.find((x) => x.name === "token-top-traders");
  ok(share && share.of === "alchemy" && share.env === "TOKEN_TOP_TRADERS_KEYED_DAILY_MAX" && share.fraction === 0.15 && KEYED_SHARE === share.name, "token-top-traders holds a bounded share (0.15) of the keyed ceiling");
  ok(caps.hardCapShareOf(share, {}) === Math.floor(300000 * 0.15) && caps.hardCapShareOf(share, { TOKEN_TOP_TRADERS_KEYED_DAILY_MAX: "999999999" }) === 150000, "default fifteen hundredths; a set value held to half the ceiling");
  const saved = process.env.TOKEN_TOP_TRADERS_KEYED_DAILY_MAX;
  const tA = txh(0xe1);
  const fresh = () => { world = defaultWorld(); world.logs = [v3Log({ block: HEAD - 5, tx: tA, d0: -(10n ** 18n), d1: 10n ** 16n })]; world.senders = { [tA]: W1 }; install(); };

  // A whole call takes one unit per JSON-RPC call: a batch counts each call,
  // on the share and on the shared ceiling (the fetch hook counts the HTTP
  // request; the batch's other calls are taken by the kit).
  caps._resetHardCaps(); delete process.env.TOKEN_TOP_TRADERS_KEYED_DAILY_MAX; fresh();
  const r = await run({ token: TOKEN });
  const batchSizes = requests.map((q) => (Array.isArray(q.body) ? q.body.length : 1));
  ok(r.reads.rpcCalls > r.reads.httpRequests && batchSizes.some((n) => n > 1), `the call sends batches (${r.reads.rpcCalls} calls in ${r.reads.httpRequests} requests)`);
  ok(caps.hardCapShareStatus()["token-top-traders"].usedToday === r.reads.rpcCalls && r.reads.httpRequests === requests.length, `one share unit per JSON-RPC call, a batch counted per call (${caps.hardCapShareStatus()["token-top-traders"].usedToday} of ${r.reads.rpcCalls})`);
  ok(caps.hardCapStatus().upstreams.alchemy.usedToday >= r.reads.rpcCalls - r.reads.httpRequests, `the shared ceiling takes each batch's other calls (${caps.hardCapStatus().upstreams.alchemy.usedToday} of ${r.reads.rpcCalls - r.reads.httpRequests})`);

  // Spent: 503 before any read, Retry-After at the next UTC day, the reason in the body.
  caps._resetHardCaps(); process.env.TOKEN_TOP_TRADERS_KEYED_DAILY_MAX = "0"; fresh();
  const e = await status(() => run({ token: TOKEN }), 503, "share spent: 503");
  ok(requests.length === 0, "share spent: nothing fetched");
  ok(e && Number.isInteger(e.retryAfter) && Math.abs(e.retryAfter - secondsToNextUtcDay()) <= 2 && e.retryAfter <= 86400, `share spent: Retry-After is the next UTC day (${e?.retryAfter}s)`);
  ok(e && /daily share/.test(e.message) && /00:00 UTC/.test(e.message) && e.hardCap !== true, "share spent: the reason in the body, not the whole ceiling's refusal");
  ok(caps.takeHardCap("alchemy") === true && caps.takeHardCapShare("stock-swap-reader", "alchemy") === true, "other tools' keyed reads are unaffected by this share");
  ok(caps.hardCapShareStatus()["token-top-traders"].status === "spent" && caps.hardCapShareStatus()["token-top-traders"].refusedToday === 1, "the refusal is counted on the share");

  // Spent mid-call: the call still ends 503 (charges nothing), no further read.
  caps._resetHardCaps(); process.env.TOKEN_TOP_TRADERS_KEYED_DAILY_MAX = String(batchSizes[0] + batchSizes[1]); fresh();
  await status(() => run({ token: TOKEN }), 503, "share spent mid-call: 503");
  ok(requests.length === 2, `share spent mid-call: no read past the share (${requests.length})`);
  // A batch larger than what is left of the share is refused whole.
  caps._resetHardCaps(); process.env.TOKEN_TOP_TRADERS_KEYED_DAILY_MAX = String(batchSizes[0] - 1); fresh();
  await status(() => run({ token: TOKEN }), 503, "a batch past the share's rest: 503");
  ok(requests.length === 0 || batchSizes[0] === 1, `a batch of ${batchSizes[0]} calls is not sent on a share of ${batchSizes[0] - 1} (${requests.length} sent)`);

  // An operator's own lane is not the keyed host: not counted against the share.
  caps._resetHardCaps(); process.env.TOKEN_TOP_TRADERS_KEYED_DAILY_MAX = "0"; process.env.EVM_RPC_8453 = "https://rpc.operator.test"; fresh();
  const op = await run({ token: TOKEN });
  ok(op.traders.length === 1 && requests.every((q) => isHost(q.url, "rpc.operator.test")), "an operator's lane is not held to the keyed share");
  delete process.env.EVM_RPC_8453;
  if (saved === undefined) delete process.env.TOKEN_TOP_TRADERS_KEYED_DAILY_MAX; else process.env.TOKEN_TOP_TRADERS_KEYED_DAILY_MAX = saved;
  caps._resetHardCaps();
}

// ---- 8. rank helper is stable ---------------------------------------------------------------------
{
  const rows = [{ address: "0xb", volumeUsd: 5, netUsd: 1 }, { address: "0xa", volumeUsd: 5, netUsd: 1 }, { address: "0xc", volumeUsd: 9, netUsd: -3 }];
  const v = rankTraders(rows, "volume").map((r) => r.address).join();
  ok(v === "0xc,0xa,0xb", `volume rank breaks ties by address (${v})`);
}

// The published output example: the tool's own method fields and read
// ceiling, a real pool whose quote it prices, and figures that agree.
{
  const { TOKEN_TRADERS_TOOLS, NETWORKS, readCeilingOf } = await import("../src/tools/token-traders-kit.js");
  const ex = TOKEN_TRADERS_TOOLS[0].discovery.output.example;
  (await import("../src/upstream-hard-caps.js"))._resetHardCaps(); delete process.env.TOKEN_TOP_TRADERS_KEYED_DAILY_MAX;
  world = defaultWorld(); install();
  const live = await run({ token: TOKEN }).catch(() => null);
  ok(live && JSON.stringify(ex.method) === JSON.stringify(live.method), "the example's method fields are the tool's own");
  ok(ex.reads.rpcCallCeiling === readCeilingOf(NETWORKS.base) && ex.reads.rpcCalls <= ex.reads.rpcCallCeiling, "the example's read ceiling is the tool's own");
  ok(ex.pools.every((p) => /^0x[0-9a-f]{40}$/.test(p.address) && p.quote in ex.quotePricesUsd), "the example's pools are full addresses whose quote is priced");
  const price = ex.totals.volumeUsd / ex.totals.tokenVolume;
  const t = ex.traders[0];
  ok(Math.abs(t.boughtUsd / t.boughtToken - price) / price < 0.01 && Math.abs(t.soldUsd / t.soldToken - price) / price < 0.01 && Math.abs(t.volumeUsd - (t.boughtUsd + t.soldUsd)) < 0.02 && Math.abs(t.netUsd - (t.boughtUsd - t.soldUsd)) < 0.02, "the example's trader figures agree with its totals' price");
}

globalThis.fetch = realFetch;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
