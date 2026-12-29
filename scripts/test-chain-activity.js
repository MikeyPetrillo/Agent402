// Offline unit tests for the 30-day activity scanners feeding /base /polygon
// /arbitrum /solana /robinhood — the pure record parsers (fixtures, no
// network) plus the honest "unavailable" shape each scanner returns when its
// data source is absent. Bucketing correctness is already covered by
// scripts/test-stellar-activity.js (bucketStellarActivity is chain-agnostic
// and reused here, not re-tested). Also covers the market-page render with a
// fixture non-null activity for one EVM chain.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import {
  parseEvmTransfer, evmActivity,
  parseSolanaTransfer, solanaActivity,
} from "../src/revenue-live.js";
import { spawnSync } from "node:child_process";
import { serverSource } from "./lib/server-source.js";
import { marketPage } from "../src/market-page.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

// --- parseEvmTransfer (Alchemy alchemy_getAssetTransfers record) -----------
const evmTransfer = {
  value: 0.001,
  from: "0xABF4FAbd7c416fB67202E5f9002389Fc75e2a9D0",
  to: "0xFEDA7403aAbe9A492ED70E810b396d8548a4A022",
  hash: "0xabc",
  metadata: { blockTimestamp: "2026-07-10T04:15:00.000Z" },
};
let e = parseEvmTransfer(evmTransfer);
ok(e && e.usd === 0.001 && e.when === "2026-07-10T04:15:00.000Z" && e.from === "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0",
  "parseEvmTransfer: value/blockTimestamp/from mapped correctly, from lowercased");
ok(parseEvmTransfer({ ...evmTransfer, value: 0 }) === null, "parseEvmTransfer: zero value rejected");
ok(parseEvmTransfer({ ...evmTransfer, value: -1 }) === null, "parseEvmTransfer: negative value rejected");
ok(parseEvmTransfer({ ...evmTransfer, value: "not-a-number" }) === null, "parseEvmTransfer: unparseable value rejected");
ok(parseEvmTransfer(null) === null, "parseEvmTransfer: null record rejected");

// --- parseSolanaTransfer (getTransaction result, mirrors
//     test-revenue-scan-solana.js's fixture style) --------------------------
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const OWNER = "AgentRevenueWa11etXXXXXXXXXXXXXXXXXXXXXXXXX";
const BUYER = "BuyerWa11etXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const bal = (owner, uiAmount, mint = USDC) => ({ owner, mint, uiTokenAmount: { uiAmount } });
const settleTxn = {
  blockTime: 1783780428,
  meta: {
    preTokenBalances: [bal(BUYER, 10), bal(OWNER, 1)],
    postTokenBalances: [bal(BUYER, 9.995), bal(OWNER, 1.005)],
  },
};
e = parseSolanaTransfer(settleTxn, OWNER);
ok(e && Math.abs(e.usd - 0.005) < 1e-9 && e.from === BUYER && e.when === "2026-07-11T14:33:48.000Z",
  "parseSolanaTransfer: delta/payer/blockTime decoded (reuses usdcDeltaForOwner/payerFromMeta)");
const outTxn = { blockTime: 1783780428, meta: { preTokenBalances: [bal(OWNER, 5)], postTokenBalances: [bal(OWNER, 3)] } };
ok(parseSolanaTransfer(outTxn, OWNER) === null, "parseSolanaTransfer: outgoing delta rejected");
ok(parseSolanaTransfer(null, OWNER) === null, "parseSolanaTransfer: null tx rejected");

// A token the provider holds no metadata for carries a null value and its atomic amount.
ok(parseEvmTransfer({ ...evmTransfer, value: null, rawContract: { value: "0x3e8" } }).usd === 0.001 && parseEvmTransfer({ ...evmTransfer, value: null, rawContract: { value: "0x38d7ea4c68000" } }, 18).usd === 0.001 && parseEvmTransfer({ ...evmTransfer, value: null }) === null,
  "parseEvmTransfer: a null value is read from the atomic amount, in the token's decimals");

// --- Unavailable shape: no data source, no network attempted --------------
// evmActivity: no ALCHEMY_API_KEY (ambient env in this sandbox/CI has none set).
delete process.env.ALCHEMY_API_KEY;
let a = await evmActivity("base", "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0");
ok(a.error != null && Array.isArray(a.buckets) && a.buckets.length === 0, "evmActivity: no ALCHEMY_API_KEY -> unavailable shape, no throw");
a = await evmActivity("notachain", "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0");
ok(a.error === "unsupported chain" && a.buckets.length === 0, "evmActivity: unsupported chain -> unavailable shape");
a = await evmActivity("base", null);
ok(a.error != null && a.buckets.length === 0, "evmActivity: no wallet -> unavailable shape");

// solanaActivity: no wallet -> unavailable, no network attempted.
a = await solanaActivity(null);
ok(a.error === "the Solana receiving wallet is not configured on this server" && a.buckets.length === 0 && a.totals.tx === 0,
  "solanaActivity: no wallet -> unavailable shape, no throw");

// Robinhood Chain is read as every other EVM chain page is: USDG transfers from
// the keyed RPC, never the explorer, which answers automated reads with a 403.
// In a child: the RPC list takes the key when the module loads.
{
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const asked = [];
    globalThis.fetch = async (url, init) => {
      const u = new URL(String(url)); const q = init?.body ? JSON.parse(init.body) : null;
      asked.push({ host: u.hostname, method: q?.method, p: q?.params?.[0] });
      if (u.hostname !== "robinhood-mainnet.g.alchemy.com") return new Response("<html>Just a moment...</html>", { status: 403 });
      const at = (h) => new Date(Date.now() - h * 3600_000).toISOString();
      return Response.json({ jsonrpc: "2.0", id: q.id, result: { transfers: [
        { value: null, rawContract: { value: "0x7d0" }, from: "0x00000000000000000000000000000000000000aa", uniqueId: "b", blockNum: "0x20", metadata: { blockTimestamp: at(1) } },
        { value: 0.001, from: "0x00000000000000000000000000000000000000bb", uniqueId: "a", blockNum: "0x10", metadata: { blockTimestamp: at(30) } },
      ] } });
    };
    const { evmActivity } = await import("./src/revenue-live.js");
    const a = await evmActivity("robinhood", ${JSON.stringify("0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0")});
    console.log("OUT" + JSON.stringify({ a, asked }));
    process.exit(0);
  `], { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 30_000, env: { ...process.env, ALCHEMY_API_KEY: "k" } });
  const { a: rh, asked } = JSON.parse((child.stdout.match(/^OUT(.*)$/m) || [])[1] || "{}");
  ok(rh?.error === null && rh.totals.tx === 2 && Math.abs(rh.totals.usd - 0.003) < 1e-9 && rh.totals.buyers === 2 && rh.buckets.length === 30, `evmActivity("robinhood"): the window's USDG transfers are counted (${JSON.stringify(rh?.totals || child.stderr.slice(-300))})`);
  ok(asked?.length === 1 && asked[0].method === "alchemy_getAssetTransfers" && asked[0].p.contractAddresses[0].toLowerCase() === "0x5fc5360d0400a0fd4f2af552add042d716f1d168", "one read of the chain, for USDG alone");
  const server = serverSource();
  const scan = server.slice(server.indexOf("async function scanActivity("), server.indexOf("async function getActivityForChain("));
  ok(scan.includes("return evmActivity(chainKey, wallet, { prior })") && !/robinhood|blockscout/i.test(scan) && !/chainKey !== "robinhood"/.test(server), "the Robinhood Chain page's chart takes that scan, with its kept state, like the other EVM pages");
}

// --- Market-page render: fixture non-null activity shows the cards --------
const LOCAL = { origin: "self", displayName: "Agent402.Tools", homepage: "https://agent402.tools", local: true, toolCount: 2, tools: [{ slug: "hash", name: "Hash", category: "encoding", price: 0.001 }] };
const buckets = Array.from({ length: 30 }, (_, i) => ({ date: `2026-06-${String(i + 11).padStart(2, "0")}`, tx: i === 29 ? 3 : 0, usd: i === 29 ? 0.006 : 0, buyers: i === 29 ? 2 : 0 }));
const fixtureActivity = { rail: "Base", wallet: "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0", days: 30, truncated: false, error: null, buckets, totals: { tx: 3, usd: 0.006, buyers: 2, internalTx: 1, internalUsd: 0.001 } };
let html = marketPage("base", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, rail: null, activity: fixtureActivity, wallet: fixtureActivity.wallet });
ok(html.includes("TRANSACTIONS") && html.includes("VOLUME") && html.includes("BUYERS"), "market-page: fixture activity renders the Transactions/Volume/Buyers cards");
ok(html.includes(">3<") && html.includes("$0.006") && html.includes(">2<"), "market-page: activity totals rendered as given, never invented");
html = marketPage("base", "https://agent402.tools", { snapshot: { sellers: [LOCAL] }, rail: null, activity: null, wallet: fixtureActivity.wallet });
ok(html.includes("activity scan temporarily unavailable"), "market-page: null activity renders the honest unavailable line");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
