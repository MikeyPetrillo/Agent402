// x402-kit tests. Strict on deterministic logic (transfer-authorization typed
// data + input validation); live RPC reads are tolerant of upstream flake.
// Fails only on a real assertion break or if EVERY live RPC call fails.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { X402_TOOLS } from "../src/tools/x402-kit.js";

const h = (slug) => X402_TOOLS.find((t) => t.slug === slug).handler;
let assertFail = 0, liveOk = 0, liveErr = 0;
const ok = (c, m) => { if (c) console.log(`ok - ${m}`); else { assertFail++; console.error(`ASSERT FAIL - ${m}`); } };

// --- transfer-authorization: pure CPU, fully deterministic ---
const ta = h("transfer-authorization")({ from: "0x1111111111111111111111111111111111111111", to: "0x2222222222222222222222222222222222222222", amount: 0.01 });
ok(ta.typedData.domain.chainId === 8453, "transfer-auth chainId 8453");
ok(ta.typedData.message.value === "10000", "transfer-auth 0.01 USDC -> 10000 atomic");
ok(/^0x[0-9a-f]{64}$/.test(ta.typedData.message.nonce), "transfer-auth 32-byte nonce");
ok(ta.typedData.primaryType === "TransferWithAuthorization", "transfer-auth primaryType");

// --- multi-chain: transfer-auth picks the right chainId + USDC per network ---
const taPoly = h("transfer-authorization")({ from: "0x1111111111111111111111111111111111111111", to: "0x2222222222222222222222222222222222222222", amount: 1, network: "polygon" });
ok(taPoly.typedData.domain.chainId === 137, "transfer-auth polygon chainId 137");
ok(taPoly.typedData.domain.verifyingContract === "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359", "transfer-auth polygon USDC");
const taArb = h("transfer-authorization")({ from: "0x1111111111111111111111111111111111111111", to: "0x2222222222222222222222222222222222222222", amount: 1, network: "arbitrum" });
ok(taArb.typedData.domain.chainId === 42161, "transfer-auth arbitrum chainId 42161");

// --- EIP-712 domain NAME per chain: Circle's standard deployments sign "USD
// Coin", but Monad/Celo/Sei's native USDC reports "USDC" on-chain instead
// (same fact src/payments.js's settlement path relies on). Signing the wrong
// name produces a validly-shaped but wrong-domain signature that a
// facilitator's exact/EIP-3009 verify silently rejects - added 2026-08-11
// after this toolkit was found not to cover these four chains at all, with
// the domain name hardcoded to "USD Coin" for every network.
for (const [network, chainId, usdc, name] of [
  ["monad", 143, "0x754704Bc059F8C67012fEd69BC8A327a5aafb603", "USDC"],
  ["celo", 42220, "0xcebA9300f2b948710d2653dD7B07f33A8B32118C", "USDC"],
  ["avalanche", 43114, "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", "USD Coin"],
  ["sei", 1329, "0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392", "USDC"],
]) {
  const t = h("transfer-authorization")({ from: "0x1111111111111111111111111111111111111111", to: "0x2222222222222222222222222222222222222222", amount: 1, network });
  ok(t.typedData.domain.chainId === chainId, `transfer-auth ${network} chainId ${chainId}`);
  ok(t.typedData.domain.verifyingContract === usdc, `transfer-auth ${network} USDC address`);
  ok(t.typedData.domain.name === name, `transfer-auth ${network} EIP-712 domain name is "${name}" (got "${t.typedData.domain.name}")`);
}

// --- read lanes: the removed public endpoints serve no chain; a chain left
// with no lane says so for that chain before any read ---
{
  const { x402ReadLaneHosts } = await import("../src/tools/x402-kit.js");
  const lanes = x402ReadLaneHosts();
  const hosts = Object.values(lanes).flat().join(" ");
  ok(!/drpc\.org|cloudflare-eth|mainnet\.optimism\.io|monad\.xyz|chain\.robinhood\.com|api\.avax\.network/.test(hosts), `no removed public endpoint in a read lane (${hosts})`);
  for (const k of ["base", "polygon", "arbitrum", "optimism", "ethereum", "celo", "avalanche", "sei", "arc"]) ok(lanes[k]?.length >= 1, `${k} keeps a read lane`);
  ok(lanes.monad.length === 0, "monad has no read lane");
  const realFetch = globalThis.fetch; let egress = 0;
  globalThis.fetch = async () => { egress++; throw new Error("no egress expected"); };
  try {
    for (const [slug, args] of [["usdc-balance", { address: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0", network: "monad" }], ["gas-estimate", { network: "monad" }], ["tx-status", { hash: "0x" + "1".repeat(64), network: "monad" }]]) {
      let e = null; try { await h(slug)(args); } catch (x) { e = x; }
      ok(e?.statusCode === 400 && /Monad chain reads are not supported/.test(e.message), `${slug} on monad: 400 that says Monad has no lane (${e?.message?.slice(0, 70)})`);
    }
    if (!process.env.ALCHEMY_API_KEY) {
      let e = null; try { await h("gas-estimate")({ network: "robinhood" }); } catch (x) { e = x; }
      ok(e?.statusCode === 503 && /Robinhood Chain reads need the keyed RPC lane/.test(e.message), `gas-estimate on robinhood with no key: 503 naming the missing lane (${e?.message?.slice(0, 70)})`);
    }
    ok(egress === 0, "a chain with no lane is refused before any read");
  } finally { globalThis.fetch = realFetch; }
}

// --- validation (deterministic) ---
for (const [slug, args, label] of [
  ["usdc-balance", { address: "nope" }, "usdc-balance rejects bad address"],
  ["tx-status", { hash: "0x123" }, "tx-status rejects bad hash"],
  ["x402-verify", { hash: "deadbeef" }, "x402-verify rejects bad hash"],
  ["transfer-authorization", { from: "bad", to: "0x2222222222222222222222222222222222222222", amount: 1 }, "transfer-auth rejects bad from"],
  ["x402-quote", { url: "https://example.com", method: "DELETE" }, "x402-quote rejects bad method"],
  ["usdc-balance", { address: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0", network: "solana" }, "usdc-balance rejects unknown network"],
  ["ens-resolve", { name: "notanensname" }, "ens-resolve rejects non-ENS input"],
]) {
  try { await h(slug)(args); ok(false, label); }
  catch (e) { ok(e.statusCode === 400, label + ` (got ${e.statusCode})`); }
}

// --- market pulse: our own row is decided by wallet only. A seller writes its
// homepage and origins, so a host that merely contains our name
// (agent402.tools.attacker.example) is an outside row, named as one, and our
// real row (WALLET_ADDRESS) still carries isSelf at its true rank.
{
  const lb = await import("../src/leaderboard.js");
  const OURS = "0xabf4000000000000000000000000000000a9d0";
  const prevWallet = process.env.WALLET_ADDRESS;
  process.env.WALLET_ADDRESS = OURS;
  lb._setLeaderboardSnapshotForTests({ asOf: new Date().toISOString(), leaderboard: [
    { wallet: "0x1111111111111111111111111111111111111111", name: "Spoof", homepage: "https://agent402.tools.attacker.example", origins: ["https://agent402.tools.attacker.example"], totalUsd: 900, callsSettled: 9000, uniqueBuyers: 300 },
    { wallet: "0xABF4000000000000000000000000000000A9D0", name: "Ours", homepage: "https://agent402.tools", origins: ["https://agent402.tools"], totalUsd: 10, callsSettled: 100, uniqueBuyers: 5 },
    { wallet: "0x2222222222222222222222222222222222222222", name: "Other", homepage: "https://agent402.tools", origins: ["https://agent402.tools"], totalUsd: 5, callsSettled: 50, uniqueBuyers: 2 },
  ] });
  const pulse = await h("x402-market-pulse")({ top: 1 });
  const rows = pulse.topProviders;
  ok(rows[0].provider !== "Agent402.Tools" && !rows[0].isSelf, "market pulse: a host containing our name is not our row");
  ok(rows.filter((r) => r.isSelf).length === 1 && rows.find((r) => r.isSelf).rank === 2 && rows.find((r) => r.isSelf).outsideTop === true, "market pulse: our wallet's row is kept at its true rank");
  ok(rows.filter((r) => r.provider === "Agent402.Tools").length === 1, "market pulse: only our wallet's row is named as ours");
  const all = await h("x402-market-pulse")({ top: 3 });
  ok(all.topProviders.filter((r) => r.isSelf).length === 1 && all.topProviders[2].provider !== "Agent402.Tools", "market pulse: an outside row listing our homepage is not ours");
  if (prevWallet === undefined) delete process.env.WALLET_ADDRESS; else process.env.WALLET_ADDRESS = prevWallet;
  lb._setLeaderboardSnapshotForTests(null);
}

// --- live RPC reads (tolerant of upstream flake) ---
async function live(slug, args, check, label) {
  try {
    const r = await h(slug)(args);
    if (check(r)) { liveOk++; console.log(`ok - ${label}: ${JSON.stringify(r).slice(0, 140)}`); }
    else { assertFail++; console.error(`ASSERT FAIL - ${label}: ${JSON.stringify(r).slice(0, 200)}`); }
  } catch (e) { liveErr++; console.warn(`warn - ${label}: upstream (${e.statusCode || "?"}) ${e.message} — tolerated`); }
}
await live("usdc-balance", { address: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0" }, (r) => typeof r.usdc === "string" && r.token === "USDC", "usdc-balance revenue wallet");
await live("gas-estimate", {}, (r) => typeof r.gasPriceWei === "string" && r.network === "base", "gas-estimate base");
await live("tx-status", { hash: "0x" + "0".repeat(64) }, (r) => r.status === "not_found", "tx-status zero hash -> not_found");
await live("x402-verify", { hash: "0x" + "0".repeat(64) }, (r) => r.settled === false, "x402-verify zero hash -> not settled");
await live("x402-quote", { url: "https://agent402.tools/api/hash", method: "POST" }, (r) => r.status === 402 && r.paymentRequired === true, "x402-quote our own 402");
// multi-chain live reads (tolerant)
await live("usdc-balance", { address: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0", network: "polygon" }, (r) => r.network === "polygon" && typeof r.usdc === "string", "usdc-balance on polygon");
await live("gas-estimate", { network: "arbitrum" }, (r) => r.network === "arbitrum" && typeof r.gasPriceWei === "string", "gas-estimate on arbitrum");
await live("ens-resolve", { name: "vitalik.eth" }, (r) => r.found === true && r.address?.toLowerCase() === "0xd8da6bf26964af9d7eed9e03e53415d37aa96045", "ens-resolve vitalik.eth");

console.log(`\nasserts failed: ${assertFail} | live ok: ${liveOk} | live upstream-errors (tolerated): ${liveErr}`);
if (assertFail > 0 || liveOk === 0) { console.error("x402-kit: FAILED"); process.exit(1); }
console.log("x402-kit: OK");
