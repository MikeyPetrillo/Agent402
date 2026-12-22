#!/usr/bin/env node
// Offline unit tests for the seller-trust tool. No network: the crawler cache
// and settlement counts are injected.
//
// The invariants worth pinning are all HONESTY invariants — this tool reports on
// third parties, so every way it could overstate or understate evidence is a
// defect:
//   * an unknown origin is "no evidence", never a bad verdict
//   * advertised chains are never reported as proof of settlement
//   * the router gate reported here must match the router's real constants
//   * settled counts are a floor, and the caveats saying so must ship
//   * our own host is labelled self, not "untrustworthy"
//
//   node scripts/test-seller-trust.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { strict as assert } from "node:assert";
import { buildSellerTrustTool, assessSeller, WALLET_MISMATCH_NOTE } from "../src/tools/seller-trust.js";
import { dispatchEligibility } from "../src/dispatch-eligibility.js";
import { priceUsdOf } from "../src/price-usd.js";
import { EXEC_TIERS } from "../src/tools/route-execute.js";
import { routerLanes } from "../src/router-lanes.js";
import { baseUnprovenAllowanceUsd } from "../src/base-unproven.js";
// Tier expectations are derived from route-execute's own table, never typed.
const TIERS_ASC = [...EXEC_TIERS].sort((a, b) => a.underlyingMaxUsd - b.underlyingMaxUsd);
const tierFor = (usd) => TIERS_ASC.find((t) => usd <= t.underlyingMaxUsd) || null;
const HIGHEST = TIERS_ASC[TIERS_ASC.length - 1];

let passed = 0, failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`FAIL - ${name}\n      ${e.message}`); }
};

const PROVEN = {
  origin: "https://proven.example",
  displayName: "Proven Seller",
  homepage: "https://proven.example",
  toolCount: 3,
  fetchedAt: 1785000000000,
  error: null,
  health: 1,
  routable: true,
  tools: [
    { method: "POST", route: "/a", slug: "a", name: "A", price: 0.002, paid: true, networks: ["eip155:8453"] },
    { method: "POST", route: "/b", slug: "b", name: "B", price: 0.04, paid: true, networks: ["eip155:8453"] },
    { method: "GET", route: "/free", slug: "free", name: "Free", price: null, paid: false },
  ],
};
const SOLANA_ONLY = { ...PROVEN, origin: "https://svm.example", tools: [{ route: "/x", slug: "x", price: 0.002, paid: true, networks: ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"] }] };
const PRICEY = { ...PROVEN, origin: "https://pricey.example", tools: [{ route: "/x", slug: "x", price: 0.5, paid: true, networks: ["eip155:8453"] }] };

// Per-route verdicts from the REAL dispatchEligibility, built the way the
// server's sellerToolVerdicts builds them (row-level: price and template
// known). The server wiring itself is proven by test-seller-trust-lanes.js.
const verdictsVia = (settled, { payers, unprovenMaxUsd = 0.01 } = {}) => (detail) => (detail.tools || []).map((t) => {
  const p = priceUsdOf(t.price);
  const v = dispatchEligibility({
    routable: detail.routable !== false,
    networks: Array.isArray(t.networks) && t.networks.length ? t.networks : (detail.networks || []),
    settled: settled[detail.origin] || 0, payers: payers?.[detail.origin],
    priceUsd: p != null && p > 0 ? p : null, urlTemplate: /[{}]/.test(String(t.route || "")),
    spendChains: ["base"], minSettled: 50, minPayers: 3, unprovenMaxUsd,
  });
  return { ...t, routerDispatchEligible: v.eligible, routerDispatchReason: v.reason, routerDispatchByChain: v.chains };
});
const build = (details, settled, extra = {}) => buildSellerTrustTool({
  getSellerDetail: (host) => details.find((d) => d.origin.replace("https://", "") === host) || null,
  getSettledCalls: (origin) => settled[origin] || 0,
  getToolVerdicts: verdictsVia(settled, extra),
  getUnprovenMaxUsd: () => extra.unprovenMaxUsd ?? 0.01,
  execTiers: EXEC_TIERS,
  sorThreshold: 50,
  sorCap: 0.005,
  settlementNetwork: "eip155:8453",
  ...extra,
});

// --- unknown origin: absence of evidence, never a bad verdict ----------------
check("an unindexed origin returns listed:false with a stated reason", () => {
  const t = build([], {});
  const r = t.handler({ origin: "nobody.example" });
  assert.equal(r.listed, false);
  assert.match(r.reason, /never crawled|no evidence/i, "must say we hold no evidence");
  assert.ok(r.howToList, "must tell an honest seller how to get listed");
  assert.ok(!("healthScore" in r), "must not invent a health score for an origin we never saw");
});

check("an unindexed origin is not described as untrustworthy", () => {
  const t = build([], {});
  const r = JSON.stringify(t.handler({ origin: "nobody.example" }));
  assert.ok(!/scam|fraud|untrust|unsafe|malicious/i.test(r), `verdict language leaked: ${r}`);
});

// --- the gate must mirror the router's real behaviour ------------------------
check("a proven in-cap Base seller is routable", () => {
  const t = build([PROVEN], { "https://proven.example": 120 });
  const r = t.handler({ origin: "proven.example" });
  assert.equal(r.routableByOurRouter, true, JSON.stringify(r.blockers));
  assert.equal(r.settledCallsObserved, 120);
  assert.deepEqual(r.blockers, []);
});

check("under the settlement threshold is not proven, carries the figure in routerGate (never in the blocker text), and is routable through the unproven lane", () => {
  const t = build([PROVEN], { "https://proven.example": 49 });
  const r = t.handler({ origin: "proven.example" });
  assert.equal(r.routableAsProven, false);
  assert.equal(r.routerGate.meetsSettlementThreshold, false);
  assert.equal(r.routerGate.settlementThreshold, 50);
  assert.ok(r.provenBlockers.some((b) => /below the router's settlement floor \(routerGate\.settlementThreshold\)/.test(b)) && !r.provenBlockers.some((b) => /\b50\b/.test(b)), `expected the blocker to name the field and not the figure, got ${r.provenBlockers}`);
  assert.ok(r.lanes.proven.blockers.some((b) => /below the router's settlement floor/.test(b)));
  // the $0.002 route is below the floor with nothing else wrong: unproven lane
  assert.equal(r.lanes.unproven.eligible, true);
  assert.equal(r.routableByOurRouter, true);
  assert.equal(r.routableVia, "unproven");
});

check("a proven seller with too few distinct payers is not proven: the router's verdict, not only the count", () => {
  const t = build([PROVEN], { "https://proven.example": 120 }, { payers: { "https://proven.example": 1 } });
  const r = t.handler({ origin: "proven.example" });
  assert.equal(r.routerGate.meetsSettlementThreshold, true, "the bare count clears");
  assert.equal(r.routableAsProven, false, "but the router's breadth rule refuses it as proven");
  assert.ok(r.lanes.proven.blockers.some((b) => /settlement_required/.test(b)), JSON.stringify(r.lanes.proven.blockers));
});

check("advertising a chain is never treated as proof of settling on it", () => {
  const t = build([SOLANA_ONLY], { "https://svm.example": 5000 });
  const r = t.handler({ origin: "svm.example" });
  assert.equal(r.routableByOurRouter, false, "a Solana-only seller must not be Base-routable on advertised chains alone");
  assert.equal(r.lanes.unproven.eligible, false, "the unproven lane is Base only");
  assert.equal(r.routerGate.advertisesSettlementNetwork, false);
  assert.ok(r.caveats.some((c) => /not proof/i.test(c)), "the advertised-vs-settles caveat must ship");
});

check("a seller priced above the cheapest tier's cap reads false on the old gate field, and a higher tier pays it", () => {
  const t = build([PRICEY], { "https://pricey.example": 999 });
  const r = t.handler({ origin: "pricey.example" });
  assert.equal(r.routerGate.hasToolWithinRouterCap, false);
  assert.equal(r.routerGate.routerUnderlyingCapUsd, 0.005);
  assert.equal(r.routerGate.cheapestPaidToolUsd, 0.5);
  assert.equal(r.lanes.proven.cheapestTier, tierFor(0.5).slug, "a higher tier pays it, and the lane names that tier");
  assert.equal(r.routableAsProven, true);
});

// --- counts are a floor, and the response must say so -----------------------
check("settled counts are labelled a floor, not a total", () => {
  const t = build([PROVEN], { "https://proven.example": 120 });
  const r = t.handler({ origin: "proven.example" });
  assert.ok(r.caveats.some((c) => /floor, not a total/i.test(c)), "the floor caveat must ship");
  assert.ok(r.caveats.some((c) => /no liveness probe/i.test(c)), "must disclose there is no call-time probe");
});

// --- free tools never inflate the paid picture ------------------------------
check("free resources are excluded from paid counts and price range", () => {
  const t = build([PROVEN], { "https://proven.example": 60 });
  const r = t.handler({ origin: "proven.example" });
  assert.equal(r.paidToolCount, 2, "the free resource must not count as paid");
  assert.deepEqual(r.priceRangeUsd, { min: 0.002, max: 0.04 });
});

// --- self ---------------------------------------------------------------------
check("our own host is labelled self rather than reading as a bad seller", () => {
  const t = build([{ ...PROVEN, origin: "https://agent402.tools" }], {}, { selfHost: "agent402.tools" });
  const r = t.handler({ origin: "agent402.tools" });
  assert.equal(r.self, true);
  assert.match(r.note, /never routes to itself/i);
  assert.ok(r.blockers.some((b) => /local catalog/.test(b)), "self blocker must explain, not accuse");
  assert.deepEqual(r.provenBlockers, ["this host is the local catalog"], "the published example (our own host) never answers an empty provenBlockers list");
});

// --- input handling ----------------------------------------------------------
check("a full URL and a bare host resolve identically", () => {
  const t = build([PROVEN], { "https://proven.example": 60 });
  const a = t.handler({ origin: "https://proven.example/some/path" });
  const b = t.handler({ origin: "proven.example" });
  assert.equal(a.origin, b.origin);
  assert.equal(a.routableByOurRouter, b.routableByOurRouter);
});

check("missing or non-host input is a 400, never a guess", () => {
  const t = build([PROVEN], {});
  for (const bad of [undefined, "", "   ", "localhost", "not-a-host"]) {
    let code = null;
    try { t.handler({ origin: bad }); } catch (e) { code = e.statusCode; }
    assert.equal(code, 400, `expected 400 for ${JSON.stringify(bad)}`);
  }
});

check("the tool answers its own declared example", () => {
  const t = build([{ ...PROVEN, origin: "https://agent402.tools" }], {}, { selfHost: "agent402.tools" });
  const r = t.handler(t.discovery.example);
  assert.ok(r && typeof r === "object" && r.origin, "example input must produce a real answer");
});

// --- assessSeller purity -----------------------------------------------------
check("assessSeller is pure and tolerates a detail with no tools", () => {
  const a = assessSeller({ origin: "https://x.example", detail: { tools: [] }, settledCalls: 0, sorThreshold: 50, sorCap: 0.005, requireNetwork: "eip155:8453" });
  assert.deepEqual(a.advertisedNetworks, []);
  assert.equal(a.priceRangeUsd, null);
  assert.equal(a.routableByOurRouter, false);
});

// --- health is NOT paywall liveness -----------------------------------------
// Crawl health only says the manifest parsed. A seller whose every paid route
// 500s scores a perfect 1.0 on it — one live seller sat at health 1 in our
// index while every paid route returned a facilitator error. The tool must
// report paywall liveness SEPARATELY so a reader cannot mistake one for the
// other.
const DEAD_PAYWALL = {
  origin: "https://dead.example", displayName: "Dead", health: 1, toolCount: 3,
  fetchedAt: Date.now(), error: null,
  paywall: { ok: false, status: 500, url: "https://dead.example/api/x", at: Date.now() },
  tools: [{ price: 0.002, paid: true, networks: ["eip155:8453"] }],
};

check("a broken paywall is reported separately from a perfect health score", () => {
  const t = build([DEAD_PAYWALL], { "https://dead.example": 999 });
  const r = t.handler({ origin: "dead.example" });
  assert.equal(r.healthScore, 1, "health stays 1 — that is precisely the trap");
  assert.ok(r.paywall, "paywall liveness must be present");
  assert.equal(r.paywall.ok, false);
  assert.equal(r.paywall.status, 500);
  assert.ok(
    r.caveats.some((c) => /healthScore measures whether the manifest parsed/.test(c)),
    "caveats must state what healthScore does and does not mean"
  );
});

check("an unprobed paywall is null — absence, never a pass", () => {
  const t = build([{ ...DEAD_PAYWALL, paywall: null }], { "https://dead.example": 999 });
  assert.equal(t.handler({ origin: "dead.example" }).paywall, null);
});

check("the advertised payTo carries its own on-chain evidence", () => {
  const t = build([DEAD_PAYWALL], { "https://dead.example": 999 }, {
    getPayToEvidence: () => ({
      advertisedPayTo: "0x" + "a".repeat(40), checked: true,
      settlementsObserved: 0, observedAtAdvertisedAddress: false, note: "n",
    }),
  });
  const r = t.handler({ origin: "dead.example" });
  assert.ok(r.advertisedPayTo, "must surface the advertised-address evidence");
  assert.equal(r.advertisedPayTo.observedAtAdvertisedAddress, false);
});

check("without a payTo-evidence source the field is omitted, not faked", () => {
  const t = build([DEAD_PAYWALL], { "https://dead.example": 999 });
  assert.ok(!("advertisedPayTo" in t.handler({ origin: "dead.example" })));
});

// --- both lanes on REAL row shapes ---------------------------------------------
// Rows built by the crawler's own manifest reader (dollar LABELS, "$0.005") and
// read back through sellerDetail, as the server hands them to the tool.
{
  process.env.X402_INDEX_CRAWL = "off";
  const x = await import("../src/x402-index.js");
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const PAYTO = "0x9fb365E4E9385E2a39FeBAd70368267e6f571d9A";
  const seed = (origin, prices) => {
    const accepts = [{ scheme: "exact", network: "eip155:8453", payTo: PAYTO, amount: "5000", asset: BASE_USDC, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }];
    const rows = x.normaliseManifestTools({ x402Version: 2, accepts, resources: prices.map((p, i) => ({ resource: `${origin}/api/r${i}`, method: "POST", price: p, name: `R${i}`, accepts })) }, origin)
      .map((r) => ({ ...r, networks: ["eip155:8453"] }));
    return [origin, { tools: rows, manifest: { name: origin }, fetchedAt: Date.now(), error: null, history: [1], originResponded: true }];
  };
  const NEW = "https://example.com", PRICEY2 = "https://example.org", PROVEN2 = "https://example.net";
  x.__testResetSubmitted();
  const MID = "https://example.edu", BIG = "https://example.info", HUGE = "https://example.biz";
  const OVER_TOP = Number((HIGHEST.underlyingMaxUsd * 1.2).toFixed(4));
  x.__testSeedCache([seed(NEW, ["$0.005"]), seed(PRICEY2, ["$0.02"]), seed(PROVEN2, ["$0.005"]), seed(MID, ["$0.04"]), seed(BIG, ["$0.60"]), seed(HUGE, [`$${OVER_TOP}`]), seed("https://example.co", ["$0.01"])]);
  const realBuild = (settled, extra = {}) => buildSellerTrustTool({
    getSellerDetail: (host) => x.sellerDetail(host),
    getSettledCalls: (origin) => settled[origin] || 0,
    getToolVerdicts: verdictsVia(settled, extra),
    getUnprovenMaxUsd: () => extra.unprovenMaxUsd ?? 0.01,
    execTiers: EXEC_TIERS,
    sorThreshold: 50, sorCap: 0.005, settlementNetwork: "eip155:8453",
  });

  check("real rows: the crawler stores label prices", () => {
    const d = x.sellerDetail("example.com");
    assert.ok(d && d.tools.length === 1 && d.tools[0].price === "$0.005", JSON.stringify(d?.tools?.map((t) => t.price)));
  });

  check("real rows: a seller below the floor with a $0.005 route is not proven but routable through the unproven lane", () => {
    const r = realBuild({ [NEW]: 3 }).handler({ origin: "example.com" });
    assert.equal(r.lanes.proven.eligible, false);
    assert.equal(r.routableAsProven, false);
    assert.equal(r.lanes.unproven.eligible, true, JSON.stringify(r.lanes.unproven));
    assert.equal(r.lanes.unproven.maxUsd, 0.01);
    assert.equal(r.lanes.unproven.toolCount, 1);
    assert.equal(r.lanes.unproven.cheapestUsd, 0.005);
    assert.equal(r.lanes.unproven.cheapestTier, tierFor(0.005).slug, "the unproven lane names the cheapest tier covering its cheapest route");
    assert.match(r.lanes.unproven.note, /only at the wallet its own live 402 names/);
    assert.doesNotMatch(r.lanes.unproven.note, /after every proven|\$\d/, "the note states neither the router's order nor a figure");
    assert.match(r.lanes.unproven.note, /flagged unproven on the buyer's receipt/);
    assert.equal(r.routableByOurRouter, true);
    assert.equal(r.routableVia, "unproven");
    assert.deepEqual(r.blockers, []);
  });

  check("real rows: a $0.02-only seller below the floor is routable through neither lane, and the ceiling is named by its field, never its figure", () => {
    const r = realBuild({ [PRICEY2]: 3 }).handler({ origin: "example.org" });
    assert.equal(r.lanes.proven.eligible, false);
    assert.equal(r.lanes.unproven.eligible, false);
    assert.equal(r.routableByOurRouter, false);
    assert.equal(r.routableVia, null);
    assert.match(r.lanes.unproven.reason, /above the unproven ceiling \(cheapest \$0\.02; the ceiling is maxUsd\)/);
    assert.equal(r.lanes.unproven.maxUsd, 0.01);
    assert.ok(r.blockers.some((b) => /^unproven lane: /.test(b)), JSON.stringify(r.blockers));
  });

  check("real rows: with the unproven ceiling switched off the lane is ineligible and says why", () => {
    const r = realBuild({ [NEW]: 3 }, { unprovenMaxUsd: 0 }).handler({ origin: "example.com" });
    assert.equal(r.lanes.unproven.eligible, false);
    assert.equal(r.lanes.unproven.maxUsd, 0);
    assert.match(r.lanes.unproven.reason, /switched off/);
    assert.equal(r.routableByOurRouter, false);
  });

  check("real rows: a proven seller is routable as proven, and the unproven lane says it does not apply", () => {
    const r = realBuild({ [PROVEN2]: 120 }, { payers: { [PROVEN2]: 10 } }).handler({ origin: "example.net" });
    assert.equal(r.lanes.proven.eligible, true, JSON.stringify(r.lanes.proven));
    assert.equal(r.routableAsProven, true);
    assert.equal(r.routableByOurRouter, true);
    assert.equal(r.routableVia, "proven");
    assert.equal(r.lanes.unproven.eligible, false);
    assert.match(r.lanes.unproven.reason, /proven seller/);
    assert.deepEqual(r.blockers, []);
    assert.equal(r.lanes.proven.cheapestTier, tierFor(0.005).slug);
    assert.deepEqual(r.lanes.proven.tiers.map((t) => t.slug), TIERS_ASC.map((t) => t.slug), "every tier covers a $0.005 route");
  });

  check("real rows: an unproven $0.01 route names the cheapest tier whose cap covers it, not the cheapest tier", () => {
    const r = realBuild({ "https://example.co": 3 }).handler({ origin: "example.co" });
    assert.equal(r.lanes.unproven.eligible, true, JSON.stringify(r.lanes.unproven));
    assert.equal(r.lanes.unproven.cheapestTier, tierFor(0.01).slug);
    assert.notEqual(r.lanes.unproven.cheapestTier, TIERS_ASC[0].slug, "the cheapest tier's cap is below $0.01");
  });

  const proven = (o) => realBuild({ [o]: 120 }, { payers: { [o]: 10 } });
  check("real rows: a proven seller at $0.04 is paid via route-execute-plus, not via route-execute", () => {
    const r = proven(MID).handler({ origin: "example.edu" });
    assert.equal(r.routableAsProven, true, JSON.stringify(r.lanes.proven));
    assert.equal(r.lanes.proven.cheapestTier, "route-execute-plus");
    assert.equal(tierFor(0.04).slug, "route-execute-plus", "the table still puts $0.04 in the plus tier");
    assert.ok(!r.lanes.proven.tiers.some((t) => t.slug === "route-execute"), "the $0.005 tier cannot pay a $0.04 route");
    assert.deepEqual(r.lanes.proven.tiers[0], { slug: "route-execute-plus", underlyingMaxUsd: tierFor(0.04).underlyingMaxUsd, routeCount: 1, cheapestUsd: 0.04 });
    assert.equal(r.routerGate.hasToolWithinRouterCap, false, "the old cheapest-tier field still reads false");
    assert.deepEqual(r.blockers, []);
  });

  check("real rows: a proven seller at $0.60 is paid by the first tier whose cap covers it (route-execute-max cannot)", () => {
    const r = proven(BIG).handler({ origin: "example.info" });
    const want = tierFor(0.6);
    assert.ok(!r.lanes.proven.tiers.some((t) => t.slug === "route-execute-max"), "max's cap is below $0.60");
    assert.equal(r.routableAsProven, Boolean(want));
    assert.equal(r.lanes.proven.cheapestTier, want ? want.slug : null);
  });

  check("real rows: a proven seller above every tier's cap is not routable, and the highest tier's cap is named", () => {
    const r = proven(HUGE).handler({ origin: "example.biz" });
    assert.equal(r.routableAsProven, false);
    assert.equal(r.routableByOurRouter, false);
    assert.deepEqual(r.lanes.proven.tiers, []);
    assert.equal(r.lanes.proven.cheapestTier, null);
    const line = r.lanes.proven.blockers.find((b) => /highest route-execute tier/.test(b));
    assert.ok(line && line.includes(`$${HIGHEST.underlyingMaxUsd}`) && line.includes(HIGHEST.slug), JSON.stringify(r.lanes.proven.blockers));
    assert.ok(r.blockers.includes(line));
  });
}

// The published example's unproven lane is what the tool answers on a default
// host for the same route: figures and note read through routerLanes, never typed.
check("the example's unproven lane equals the live lane under the default env", () => {
  const keys = ["SOR_BASE_UNPROVEN_MAX_USD", "SOR_BASE_UNPROVEN_SELLER_DAILY_USD", "SOR_BASE_UNPROVEN_DAILY_USD"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  try {
    const ex = build([], {}).discovery.output.example;
    const u = ex.lanes.unproven;
    const live = routerLanes({
      toolVerdicts: [{ price: u.cheapestUsd, routerDispatchByChain: { base: { eligible: false, reason: "settlement_required", unprovenTier: true } } }],
      unprovenMaxUsd: baseUnprovenAllowanceUsd(), execTiers: EXEC_TIERS,
    }).unproven;
    assert.deepEqual(u, live);
    assert.match(u.note, /lane's daily total/);
    assert.doesNotMatch(u.note, /\$\d|a day in all/, "the example's note quotes no cap figure");
    assert.equal(u.cheapestTier, TIERS_ASC.find((t) => u.cheapestUsd <= t.underlyingMaxUsd).slug);
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

// --- routerGate names the wallet its figures were measured at ---------------
{
  const W_OLD = "0x" + "5".repeat(40), W_LIVE = "0x" + "6".repeat(40);
  const moved = { ...PROVEN, origin: "https://moved.example", payToByNetwork: { "eip155:8453": W_LIVE.toUpperCase().replace("0X", "0x") } };
  const evidence = { wallet: W_OLD, settled: 145, byWallet: new Map([[W_OLD, { settled: 145, payers: 12 }], [W_LIVE, { settled: 4, payers: 2 }]]) };
  const tool = (ev, details) => build(details, { [details[0].origin]: ev?.settled || 0 }, { getGateEvidence: () => ev });
  check("mismatch: routerGate names both wallets, the crawled payTo's own calls and the note; figures and verdict unchanged", () => {
    const withWallet = tool(evidence, [moved]).handler({ origin: "moved.example" });
    const without = build([moved], { [moved.origin]: 145 }).handler({ origin: "moved.example" });
    const g = withWallet.routerGate;
    assert.equal(g.measuredAtWallet, W_OLD);
    assert.equal(g.crawledPayTo, W_LIVE);
    assert.equal(g.measuredAtCrawledPayTo, false);
    assert.equal(g.crawledPayToSettledCalls, 4);
    assert.ok(!("livePayToPayers" in g) && !("crawledPayToPayers" in g), "no per-wallet payer count is published");
    assert.equal(g.walletNote, WALLET_MISMATCH_NOTE);
    assert.ok(/a wallet other than the payTo this seller's 402 named at our last crawl/.test(g.walletNote) && !/your 402/.test(g.walletNote), "the note is written for a reader vetting a seller");
    for (const k of Object.keys(without.routerGate)) assert.deepEqual(g[k], without.routerGate[k], `routerGate.${k} unchanged`);
    for (const k of ["routableByOurRouter", "routableAsProven", "routableVia", "blockers", "provenBlockers", "lanes"]) assert.deepEqual(withWallet[k], without[k], `${k} unchanged`);
  });
  check("match: routerGate gains the wallet fields and no note", () => {
    const same = { ...PROVEN, origin: "https://same.example", payToByNetwork: { "eip155:8453": W_OLD } };
    const g = tool({ wallet: W_OLD, settled: 145, byWallet: new Map([[W_OLD, { settled: 145, payers: 12 }]]) }, [same]).handler({ origin: "same.example" }).routerGate;
    assert.equal(g.measuredAtWallet, W_OLD);
    assert.equal(g.measuredAtCrawledPayTo, true);
    assert.equal(g.crawledPayToSettledCalls, 145);
    assert.ok(!("walletNote" in g));
  });
  check("the gate's own payer count is shown, with whether it is enough and never the figure it is held to", () => {
    const small = { ...PROVEN, origin: "https://small.example", payToByNetwork: { "eip155:8453": W_LIVE } };
    const ask = (payers, settled = 5) => build([small], { [small.origin]: settled }, { sorMinPayers: 3, getGateEvidence: () => ({ wallet: W_LIVE, settled, payers, byWallet: new Map([[W_LIVE, { settled, payers }]]) }) }).handler({ origin: "small.example" });
    const one = ask(1);
    assert.equal(one.routerGate.distinctPayers, 1);
    assert.equal(one.routerGate.meetsPayerThreshold, false);
    assert.ok(!Object.keys(one.routerGate).some((k) => /min.*payer|payerThreshold$/i.test(k) && k !== "meetsPayerThreshold"), "the floor's figure is not a field");
    assert.ok(one.provenBlockers.some((b) => /payer floor/.test(b)), "a payer shortfall is named among the blockers");
    assert.equal(ask(3).routerGate.meetsPayerThreshold, true);
    assert.ok(!ask(3).provenBlockers.some((b) => /payer floor/.test(b)));
    const unknown = ask(undefined).routerGate;
    assert.ok(unknown.distinctPayers === null && unknown.meetsPayerThreshold === null, "an unread payer count is null, not zero");
  });
  check("the advertised payTo's figure never contradicts the gate's own count at that wallet", () => {
    const small = { ...PROVEN, origin: "https://small.example", payToByNetwork: { "eip155:8453": W_LIVE } };
    const scan = { advertisedPayTo: W_LIVE, checked: true, settlementsObserved: 0, observedAtAdvertisedAddress: false, note: "we have observed no settlements" };
    const ask = (s, wallet = W_LIVE) => build([small], { [small.origin]: 5 }, { getPayToEvidence: () => s, getGateEvidence: () => ({ wallet, settled: 5, payers: 1, byWallet: new Map([[wallet, { settled: 5, payers: 1 }]]) }) }).handler({ origin: "small.example" }).advertisedPayTo;
    assert.equal(ask(scan).settlementsObserved, 5);
    assert.equal(ask(scan).observedAtAdvertisedAddress, true);
    assert.doesNotMatch(ask(scan).note, /no settlements/);
    assert.ok(ask({ advertisedPayTo: W_LIVE, checked: false, reason: "no on-chain merchant scan available" }).checked === true, "the gate's count stands in for a scan not run");
    assert.deepEqual(ask(scan, W_OLD), scan, "payments counted at another wallet change nothing");
    assert.deepEqual(ask({ ...scan, settlementsObserved: 9 }), { ...scan, settlementsObserved: 9 }, "a larger scan figure stands");
  });
  check("no evidence, or no readable payTo: nothing is claimed", () => {
    const g = tool(null, [moved]).handler({ origin: "moved.example" }).routerGate;
    assert.equal(g.measuredAtWallet, null);
    assert.equal(g.measuredAtCrawledPayTo, null);
    assert.ok(!("walletNote" in g));
    const g2 = tool(evidence, [{ ...PROVEN, origin: "https://nopay.example" }]).handler({ origin: "nopay.example" }).routerGate;
    assert.equal(g2.crawledPayTo, null);
    assert.equal(g2.measuredAtCrawledPayTo, null);
    assert.equal(g2.crawledPayToSettledCalls, null);
  });
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
