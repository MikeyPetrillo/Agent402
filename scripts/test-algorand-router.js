// Offline unit tests for the Algorand external router:
//   - pickPayableAccept: per-chain accept pinning (decoys, cross-chain confusion)
//   - rankAlgorandResources: GoPlausible-catalog ranking + gates
//   - route-execute chain matching: buyer's payment network -> settlement chain
//   - AVM buyer gating (503 without the mnemonic, configured flag)
// No network, no server boot.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import assert from "node:assert";
import { pickPayableAccept, avmBuyerConfigured, getUpstreamBuyerAvm, avmBuyerStatus, BUYER_CHAINS } from "../src/x402-buyer.js";
import { rankAlgorandResources, mergeCrawledResources, proveCrawledResources } from "../src/algorand-sellers.js";
import { buildRouteExecuteTool, EXTERNAL_CHAIN_BY_NETWORK } from "../src/tools/route-execute.js";
import { serverSource } from "./lib/server-source.js";

let passed = 0, failed = 0;
const ok = (cond, name) => { if (cond) { passed++; console.log(`ok - ${name}`); } else { failed++; console.log(`FAIL - ${name}`); } };

const ALGO_CAIP2 = "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k";
// The full-hash spelling a seller that predates the CAIP-2 reference advertises.
const ALGO_GENESIS_HASH_ID = "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

// --- pickPayableAccept -------------------------------------------------------
{
  const baseAccept = { network: "eip155:8453", scheme: "exact", asset: USDC_BASE, amount: "5000" };
  const algoAccept = { network: ALGO_CAIP2, scheme: "exact", asset: "31566704", amount: "7000" };
  ok(pickPayableAccept([algoAccept, baseAccept], "base") === baseAccept, "base pin skips the Algorand entry");
  ok(pickPayableAccept([baseAccept, algoAccept], "algorand") === algoAccept, "algorand pin skips the Base entry");
  ok(pickPayableAccept([{ ...algoAccept, asset: "12345678" }], "algorand") === null, "wrong ASA id rejected");
  ok(pickPayableAccept([{ ...algoAccept, scheme: "deferred" }], "algorand") === null, "non-exact scheme rejected");
  ok(pickPayableAccept([{ ...algoAccept, network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe" }], "algorand") === null, "testnet-genesis network rejected");
  // Decoy ordering: a cheap non-USDC decoy first must not shadow the real entry.
  const decoy = { network: ALGO_CAIP2, scheme: "exact", asset: "999", amount: "1" };
  ok(pickPayableAccept([decoy, algoAccept], "algorand") === algoAccept, "cheap wrong-asset decoy first: real USDC accept still pinned");
  ok(pickPayableAccept([baseAccept], "nope") === null, "unknown chain -> null");
  ok(BUYER_CHAINS.algorand.caip2 === ALGO_CAIP2, "algorand CAIP-2 constant is the 32-character mainnet reference");
  const legacyAccept = { ...algoAccept, network: ALGO_GENESIS_HASH_ID };
  ok(pickPayableAccept([baseAccept, legacyAccept], "algorand") === legacyAccept, "a seller advertising mainnet as the full genesis hash is still payable");
  ok(EXTERNAL_CHAIN_BY_NETWORK[ALGO_GENESIS_HASH_ID] === "algorand", "and its row maps to the Algorand spending chain");
}

// --- rankAlgorandResources ---------------------------------------------------
{
  const rs = [
    { url: "https://a.example/price", origin: "https://a.example", path: "/pricecheck", method: "GET", description: "live crypto price check for any asset", amountAtomic: "5000", priceUsd: 0.005, verifs: 900 },
    { url: "https://b.example/telemetry", origin: "https://b.example", path: "/telemetry", method: "GET", description: "grid bot telemetry", amountAtomic: "5000", priceUsd: 0.005, verifs: 60 },
    { url: "https://c.example/price", origin: "https://c.example", path: "/price", method: "GET", description: "crypto price feed", amountAtomic: "900000", priceUsd: 0.9, verifs: 5000 },
    { url: "https://d.example/price", origin: "https://d.example", path: "/price", method: "GET", description: "crypto price feed", amountAtomic: "5000", priceUsd: 0.005, verifs: 3 },
  ];
  const ranked = rankAlgorandResources(rs, "crypto price check", { capUsd: 0.5, minVerifs: 50 });
  ok(ranked.length === 1 && ranked[0].origin === "https://a.example", "in-cap proven keyword match wins; over-cap and under-proven gated out");
  ok(rankAlgorandResources(rs, "crypto price", { capUsd: 0.5, minVerifs: 50, excludeOrigin: "https://a.example" }).every((r) => r.origin !== "https://a.example"), "excludeOrigin (self) is filtered");
  ok(rankAlgorandResources(rs, "quantum yodeling", { capUsd: 0.5, minVerifs: 50 }).length === 0, "no keyword overlap -> no candidates");
  ok(rankAlgorandResources(rs, "", { capUsd: 0.5 }).length === 0, "empty task -> no candidates");
}

// --- route-execute chain matching -------------------------------------------
{
  const CATALOG = {};
  const tier = { slug: "route-execute-max", execPriceUsd: 0.55, underlyingMaxUsd: 0.5 };
  const paymentReq = (network) => ({
    header: (n) => (String(n).toLowerCase() === "x-payment"
      ? Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network }, payload: {} })).toString("base64")
      : undefined),
  });
  const seller = { seller: "https://algo.example", slug: "pricecheck", url: "https://algo.example/pricecheck", method: "GET", price: "$0.005", networks: [ALGO_CAIP2] };
  let resolvedChain = null, paidChain = null;
  const tool = buildRouteExecuteTool({
    getCatalog: () => CATALOG, tier,
    resolveExternal: async (_task, { chain }) => { resolvedChain = chain; return chain === "algorand" ? seller : null; },
    payExternal: async (_url, { chain }) => { paidChain = chain; return { result: { ok: 1 }, quote: { usd: 0.005 }, receipt: { transaction: "ALGOTX" } }; },
    externalEnabled: () => true,
    externalChains: () => ["base", "algorand"],
  });

  // Algorand buyer + AVM wallet configured -> resolves and pays on algorand.
  const r = await tool.handler({ task: "crypto price check", include: "external" }, paymentReq(ALGO_CAIP2));
  ok(resolvedChain === "algorand" && paidChain === "algorand", "algorand payment routes resolve+pay on the algorand chain");
  ok(r.receipt.settleNetwork === ALGO_CAIP2 && r.receipt.settleTx === "ALGOTX", "receipt carries the AVM settle network + tx");
  ok(r.result.untrustedContent === true, "external result marked untrusted");

  // Algorand buyer but NO AVM wallet -> 409 naming the supported chain.
  const baseOnly = buildRouteExecuteTool({
    getCatalog: () => CATALOG, tier,
    resolveExternal: async () => seller, payExternal: async () => ({ result: {} }),
    externalEnabled: () => true, externalChains: () => ["base"],
  });
  let threw = null;
  try { await baseOnly.handler({ task: "crypto price check", include: "external" }, paymentReq(ALGO_CAIP2)); } catch (e) { threw = e; }
  ok(threw?.statusCode === 409 && /base \(eip155:8453\)/.test(threw.message), "algorand payment without AVM wallet: 409 names supported chains");

  // Unsupported chain (Solana) -> 409 even with AVM configured.
  threw = null;
  try { await tool.handler({ task: "x", include: "external" }, paymentReq("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp")); } catch (e) { threw = e; }
  ok(threw?.statusCode === 409, "solana payment: 409 (no spending wallet chain match)");

  // No payment header (free mode) -> defaults to the base path.
  resolvedChain = null;
  try { await tool.handler({ task: "crypto price check", include: "external" }, { header: () => undefined }); } catch { /* resolver returns null on base — 404 is fine */ }
  ok(resolvedChain === "base", "free-mode request defaults external resolution to base");

  ok(EXTERNAL_CHAIN_BY_NETWORK[ALGO_CAIP2] === "algorand" && EXTERNAL_CHAIN_BY_NETWORK["eip155:8453"] === "base", "network->chain map covers both rails");
}

// --- AVM buyer gating --------------------------------------------------------
{
  delete process.env.ALGORAND_UPSTREAM_BUYER_MNEMONIC;
  ok(avmBuyerConfigured() === false, "avmBuyerConfigured false without mnemonic");
  let threw = null;
  try { await getUpstreamBuyerAvm(); } catch (e) { threw = e; }
  ok(threw?.statusCode === 503 && /wallet not configured on this server/.test(threw.message) && !/MNEMONIC/.test(threw.message), "AVM buyer throws a self-explaining 503 when unconfigured, naming no setting");
  process.env.ALGORAND_UPSTREAM_BUYER_MNEMONIC = "x";
  ok(avmBuyerConfigured() === true, "avmBuyerConfigured true when set");
  delete process.env.ALGORAND_UPSTREAM_BUYER_MNEMONIC;
}

// --- AVM buyer balance status ------------------------------------------------
{
  delete process.env.ALGORAND_UPSTREAM_BUYER_MNEMONIC;
  const s = await avmBuyerStatus();
  ok(s.configured === false && s.status === "unconfigured", "avmBuyerStatus unconfigured without mnemonic (never pages)");
}

// --- our own index as a second source ---------------------------------------
// GoPlausible's catalog was the ONLY source of both candidates and proof, so an
// Algorand seller we crawled ourselves could never be routed to however much it
// settled - the Base registry-dependence fixed the same day, one step worse,
// because here such a seller was not even a candidate. Both halves are pure and
// tested offline; the indexer read is injected.
{
  const facilitator = [
    { url: "https://known.example/api/a", origin: "https://known.example", path: "/api/a", method: "GET", description: "known", amountAtomic: "1000", priceUsd: 0.001, verifs: 120 },
  ];
  const crawled = [
    // Same resource the facilitator lists, plus the payTo only we know.
    { url: "https://known.example/api/a", method: "GET", description: "ours", amountAtomic: "1000", payTo: "A".repeat(58) },
    // A seller the facilitator has never seen.
    { url: "https://selfreg.example/v1/x", method: "POST", description: "self-registered", amountAtomic: "5000", payTo: "B".repeat(58) },
    { url: "http://insecure.example/v1/x", method: "GET", description: "plain http", amountAtomic: "5000", payTo: "C".repeat(58) },
    { url: "https://noprice.example/v1/x", method: "GET", description: "no price", amountAtomic: "", payTo: "D".repeat(58) },
  ];
  const { merged, added } = mergeCrawledResources(facilitator, crawled);
  ok(added === 1, `only the unseen https priced route is added (${added})`);
  const kept = merged.find((r) => r.url === "https://known.example/api/a");
  ok(kept.verifs === 120 && kept.description === "known", "a resource the facilitator lists keeps its witness count and wording");
  ok(kept.payTo === "A".repeat(58) && kept.source === "both", "and records the payTo only our crawl knew");
  const fresh = merged.find((r) => r.url === "https://selfreg.example/v1/x");
  ok(fresh && fresh.verifs === 0, "a crawl-only route starts UNPROVEN, so the router's gate still refuses it");
  ok(fresh.priceUsd === 0.005 && fresh.method === "POST", "its price and verb come from our own row");

  // Proof comes from the chain, asked once per payTo, and only a real count counts.
  let asked = [];
  await proveCrawledResources(merged, async (p) => { asked.push(p); return p === "B".repeat(58) ? 61 : 0; });
  ok(asked.length === 1 && asked[0] === "B".repeat(58), "the chain is asked once, only for the unproven crawl-only payTo");
  ok(merged.find((r) => r.url === "https://selfreg.example/v1/x").verifs === 61, "a real inbound count becomes its settlement evidence");
  ok(kept.verifs === 120, "the facilitator's own count is never overwritten by ours");

  // An unreadable chain must never read as activity.
  const two = mergeCrawledResources([], [{ url: "https://x.example/a", method: "GET", amountAtomic: "1000", payTo: "E".repeat(58) }]).merged;
  await proveCrawledResources(two, async () => { throw new Error("indexer down"); });
  ok(two[0].verifs === 0, "an indexer failure leaves the seller unproven, never trusted");
  await proveCrawledResources(two, async () => "not a number");
  ok(two[0].verifs === 0, "a junk count is refused too");
  ok(rankAlgorandResources(two, "anything", { capUsd: 1, minVerifs: 50 }).length === 0, "and the router's gate refuses an unproven crawl-only seller end to end");

  // A FAILED READ IS UNKNOWN, NEVER A COUNT. A failed read is marked unread
  // (not "0 payments"); a payTo with an earlier completed read keeps that
  // count through a failure; and a catalog holding an unread count is re-read
  // in minutes, not kept for the 30-minute TTL as if the count were known.
  const mod = await import("../src/algorand-sellers.js");
  mod.__resetKnownInboundForTest?.();
  ok(two[0].verifsUnknown === true, "an indexer failure marks the row's count unknown, not a count of 0");
  const payToK = "K".repeat(58);
  const rowsK = () => mergeCrawledResources([], [{ url: "https://k.example/a", method: "GET", amountAtomic: "1000", payTo: payToK }]).merged;
  const firstK = rowsK();
  await proveCrawledResources(firstK, async () => 75);
  ok(firstK[0].verifs === 75 && !firstK[0].verifsUnknown, "a completed read gives the count");
  const secondK = rowsK();
  await proveCrawledResources(secondK, async () => { throw new Error("indexer read did not complete"); });
  ok(secondK[0].verifs === 75 && !secondK[0].verifsUnknown, `a failed read keeps the last completed count (${secondK[0].verifs}), so a proven seller stays proven`);
  const zeroK = rowsK();
  mod.__resetKnownInboundForTest?.();
  await proveCrawledResources(zeroK, async () => 0);
  ok(zeroK[0].verifs === 0 && !zeroK[0].verifsUnknown, "a completed read of 0 is a definite 0");
  // The catalog cache: an unread count is retried within minutes.
  mod._resetForTest();
  mod.__resetKnownInboundForTest?.();
  const realFetch = globalThis.fetch;
  let builds = 0;
  globalThis.fetch = async (u) => { if (String(u).includes("/discovery/merchants")) builds++; return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "content-type": "application/json" } }); };
  mod.setAlgorandCrawlSources({ crawledResources: async () => [{ url: "https://u.example/a", method: "GET", amountAtomic: "1000", payTo: "U".repeat(58) }], countInbound: async () => { throw new Error("indexer read did not complete"); } });
  try {
    const cat = await mod.algorandCatalog();
    ok(cat.some((r) => r.verifsUnknown === true), "the catalog carries the unread count as unknown");
    const realNow = Date.now;
    Date.now = () => realNow() + 6 * 60_000; // six minutes on, inside the 30-minute TTL
    try { await mod.algorandCatalog(); } finally { Date.now = realNow; }
    // The re-read runs in the background: wait for it, with a deadline.
    for (const until = realNow() + 5000; builds < 2 && realNow() < until;) await new Promise((r) => setImmediate(r));
    ok(builds === 2, `a catalog holding an unread count is re-read after minutes, not kept 30 (${builds} builds)`);
  } finally { globalThis.fetch = realFetch; mod.setAlgorandCrawlSources({}); mod._resetForTest(); }
}
// The chain read the server injects (makeIndexerInboundCount), run with
// stubbed indexer answers: a 404 is a definite 0, a read that did not
// complete throws (unknown, never 0), and only inbound transfers from
// another account count.
{
  const mod = await import("../src/algorand-sellers.js");
  const PAY = "P".repeat(58), OTHER = "O".repeat(58);
  const read = (answer) => mod.makeIndexerInboundCount(async () => answer, ["https://indexer.example"]);
  const outcome = async (answer) => { try { return await read(answer)(PAY); } catch (e) { return `throws: ${e.message}`; } };
  ok(await outcome({ ok: true, status: 404, json: null }) === 0, "the indexer's 404 (no such account) is a definite 0");
  for (const [label, answer] of [["a failed read", { ok: false, status: 0 }], ["a 500", { ok: false, status: 500 }], ["a body with no transaction list", { ok: true, status: 200, json: {} }]]) {
    ok(await outcome(answer) === "throws: indexer read did not complete", `${label} throws (unknown), never answers 0`);
  }
  const txs = [
    { sender: OTHER, "asset-transfer-transaction": { receiver: PAY } },
    { sender: OTHER, "asset-transfer-transaction": { receiver: PAY } },
    { sender: PAY, "asset-transfer-transaction": { receiver: PAY } },
    { sender: OTHER, "asset-transfer-transaction": { receiver: OTHER } },
  ];
  ok(await outcome({ ok: true, status: 200, json: { transactions: txs } }) === 2, "only inbound transfers from another account count");
  let asked = null;
  await mod.makeIndexerInboundCount(async (bases, path) => { asked = { bases, path }; return { ok: true, status: 200, json: { transactions: [] } }; }, ["https://indexer.example"])(PAY);
  ok(asked?.path === `/v2/accounts/${PAY}/transactions?asset-id=${mod.ALGORAND_USDC_ASSET_ID}&tx-type=axfer&limit=200` && asked.bases[0] === "https://indexer.example", `it reads the payTo's USDC transfers (${asked?.path})`);
}

// The halves only matter if the catalog build reaches them and the server
// supplies both: a pure-function test passes either way.
{
  const { readFileSync } = await import("node:fs");
  const mod = readFileSync(new URL("../src/algorand-sellers.js", import.meta.url), "utf8");
  ok(/mergeCrawledResources\(out, await sources\.crawledResources\(\)\)/.test(mod), "the catalog build folds in our crawled resources");
  ok(/proveCrawledResources\(out, sources\.countInbound\)/.test(mod), "and proves them from the injected chain read");
  ok(/catch \{ out = resources; \}/.test(mod), "a failure in either half falls back to the facilitator catalog untouched");
  const srv = serverSource();
  ok(/setAlgorandCrawlSources\(\{[\s\S]{0,1600}countInbound:/.test(srv), "the server supplies both halves");
  ok(/countInbound: makeIndexerInboundCount\(getJsonAcross, ALGORAND_INDEXER_BASES\)/.test(srv), "the server's chain read is makeIndexerInboundCount (its behavior is checked above)");
}

// THE ADDRESS THAT EARNED PROVEN-NESS MUST BE THE ADDRESS BEING PAID
// (2026-09-18, security review of the change above). A crawl-only row's count
// is measured on the payTo the SELLER ADVERTISES, which is an assertion and
// not a proof of control - so without a binding an origin could name any busy
// Algorand USDC address, inherit its whole history, and then serve a 402
// naming its own address, which is the one we sign for (pickPayableAccept
// binds network + scheme + asset, never payTo). This is the Base binding of
// 2026-09-03, one chain over.
{
  const { provenPayToMatches } = await import("../src/settlement-proof.js");
  const A = "W4GZHN36X35LGSJTTLNZNFPGSSBLMJKFLCMZK4NBLQGUS6PYPPCDB67UOE";
  const B = "AAAAHN36X35LGSJTTLNZNFPGSSBLMJKFLCMZK4NBLQGUS6PYPPCDB67UOE";
  const f = (livePayTo) => provenPayToMatches({ provenPayTo: A, livePayTo, family: "algorand" }).verdict;
  ok(f(A) === "match", "an Algorand seller paid at the address it earned on is a match");
  ok(f(B) === "mismatch", "a different live address is a positive mismatch");
  ok(f(null) === "unknown", "an unreadable live payTo is unknown, which never blocks an honest seller");
  // Algorand addresses are uppercase base32 with a checksum. Folding case
  // would compare two strings that are not addresses (the base58/strkey rule,
  // one chain over), so a folded address is NOT the family's shape and reads
  // unknown. Nothing is lost: an address in that form cannot receive money,
  // so the payment fails at signing rather than reaching a wrong wallet.
  ok(f(A.toLowerCase()) === "unknown", "an Algorand address is never case-folded into a match");
  // The EVM default is untouched by the family split.
  ok(provenPayToMatches({ provenPayTo: "0xAbC0000000000000000000000000000000000001", livePayTo: "0xabc0000000000000000000000000000000000001" }).verdict === "match",
     "the EVM default still folds hex case");
  ok(provenPayToMatches({ provenPayTo: A, livePayTo: A }).verdict === "unknown",
     "and an Algorand address handed to the EVM default is unknown, never a silent match");
}

// Both ends of the binding, pinned from source: a probe-only check is defeated
// by a seller that serves a clean address to the probe and any address to the
// payer, so the resolver refuses on the probe AND the address travels to
// payX402, which re-checks the one accept it is about to sign.
{
  const { readFileSync } = await import("node:fs");
  const srv = serverSource();
  ok(/algorandRouterCandidates\(catalog\.resources, task,/.test(srv),
     "every Algorand candidate carries the address its proof was counted at (test-algorand-payto-proof.js drives it)");
  // The whole guard, not just its shape: `if (false && ...)` keeps every token
  // a looser pattern matches while disabling the refusal entirely, and that
  // mutation survived the first cut of this test.
  ok(/if \(live && chain === "algorand" && r\.chainProvenPayTo\) \{/.test(srv),
     "the resolver binds the Algorand candidate to its live 402, and the guard is live");
  ok(/family: "algorand",\n\s*\}\);\n\s*if \(verdict\.verdict === "mismatch"\) \{\n\s*console\.warn[^\n]*\n\s*live = false;/.test(srv),
     "a mismatch takes the candidate out of the running, as an Algorand address");
  ok(/provenPayToByOrigin\?\.get\(norm\(r\.seller\)\) \|\| r\.chainProvenPayTo/.test(srv),
     "the address travels with the resolved candidate to the spend");
  const buyer = readFileSync(new URL("../src/x402-buyer.js", import.meta.url), "utf8");
  ok(/family: chain === "algorand" \? "algorand" : "evm"/.test(buyer),
     "payX402's own re-check reads the family from the chain it is paying on");
}

console.log(`\ntest-algorand-router: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
