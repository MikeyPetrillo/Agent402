// Unit tests for the discovery & trust surfaces (/.well-known/x402 and
// /api/reliability). These are what make an agent PICK this seller, so the
// contract — required fields present, links well-formed, counts coherent —
// must not silently regress. Offline, no server, no secrets.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serviceManifest, reliabilityReport, settlementFacilitatorsPublic } from "../src/discovery.js";
import { serverSource } from "./lib/server-source.js";

const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
const ok = (c, m) => { if (!c) fail(m); };

const BASE = "https://agent402.tools";
const WALLET = "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0";

// Minimal catalog spanning a few real categories, with one compute-payable slug.
const CATALOG = {
  "POST /api/extract": { name: "Extract", slug: "extract", category: "web", price: "$0.005", description: "x" },
  "POST /api/hash": { name: "Hash", slug: "hash", category: "encoding", price: "$0.001", description: "x" },
  "GET /api/dns": { name: "DNS", slug: "dns", category: "network", price: "$0.002", description: "x" },
};
const PRICES = { extract: 0.005, hash: 0.001, dns: 0.002 };
const POW = new Set(["hash"]); // only hash is compute-payable

// ---- serviceManifest ----
const m = serviceManifest({
  baseUrl: BASE, network: "base", networks: ["base", "polygon"],
  wallet: WALLET, walletName: "agent402.base.eth", catalog: CATALOG,
  toolCount: Object.keys(CATALOG).length, powSlugs: POW, powDifficulty: 20, prices: PRICES,
});

ok(m.spec === "agent402-service-manifest/1", "manifest spec tag");
{
  // `resources` lists each address once and `capabilities.tools` counts
  // routes: the manifest says by which routes the two differ.
  ok(m.resourceCount === m.resources.length && m.resourceCount === 3 && m.capabilities.tools === 3 && Array.isArray(m.resourcesSharedByRoutes) && m.resourcesSharedByRoutes.length === 0, "a catalog with one route per address: the counts agree and no shared address is listed");
  const shared = { ...CATALOG, "GET /api/memory": { name: "Memory read", slug: "memory-read", category: "memory", price: "$0.001", description: "x" }, "POST /api/memory": { name: "Memory write", slug: "memory-write", category: "memory", price: "$0.002", description: "x" } };
  const ms = serviceManifest({ baseUrl: BASE, network: "base", networks: ["base"], wallet: WALLET, walletName: null, catalog: shared, toolCount: Object.keys(shared).length, powSlugs: POW, powDifficulty: 20, prices: PRICES });
  ok(ms.capabilities.tools === 5 && ms.resources.length === 4 && ms.resourceCount === 4 && JSON.stringify(ms.resourcesSharedByRoutes) === JSON.stringify([{ url: `${BASE}/api/memory`, methods: ["GET", "POST"] }]), `two routes at one address: listed once, counted, and named with both methods (${JSON.stringify(ms.resourcesSharedByRoutes)})`);
  ok(ms.capabilities.tools - ms.resourceCount === ms.resourcesSharedByRoutes.reduce((n, r) => n + r.methods.length - 1, 0), "the shared addresses account for the whole difference between the two counts");
  ok(m.routesPaidFromCreditsOnly === undefined && ms.routesPaidFromCreditsOnly === undefined, "control: no credits-only route, no credits-only field");
  // A route sold from a credits key only is counted as a tool and is not an
  // x402 resource (server.js hands the manifest the x402 catalog and the full
  // tool count): the manifest names that part of the difference too.
  const mc = serviceManifest({ baseUrl: BASE, network: "base", networks: ["base"], wallet: WALLET, walletName: null, catalog: shared, toolCount: Object.keys(shared).length + 1, powSlugs: POW, powDifficulty: 20, prices: PRICES });
  ok(mc.routesPaidFromCreditsOnly?.count === 1 && /paymentMethods/.test(mc.routesPaidFromCreditsOnly.note), `a credits-only route is counted by name of its class (${JSON.stringify(mc.routesPaidFromCreditsOnly)})`);
  ok(mc.capabilities.tools - mc.resourceCount === mc.resourcesSharedByRoutes.reduce((n, r) => n + r.methods.length - 1, 0) + mc.routesPaidFromCreditsOnly.count, "shared addresses plus credits-only routes account for the whole difference");
}
ok(m.name === "Agent402.Tools", "manifest name");
ok(m.openSource === true && m.selfHostable === true && m.license === "AGPL-3.0-or-later", "wedge flags");
ok(Array.isArray(m.differentiators) && m.differentiators.length >= 3, "differentiators present");
ok(m.twoSided?.tollbooth?.npm === "agent402-tollbooth", "tollbooth advertised");

ok(m.payment.x402.version === 2 && m.payment.x402.currency === "USDC", "x402 payment shape");
ok(JSON.stringify(m.payment.x402.networks) === JSON.stringify(["base", "polygon"]), "networks passed through");
ok(m.payment.x402.payTo === WALLET, "payTo is the wallet");
{
  const m2 = serviceManifest({ baseUrl: BASE, network: "base", networks: ["base", "stellar", "solana"], wallet: WALLET, walletName: "agent402.base.eth", catalog: CATALOG, toolCount: Object.keys(CATALOG).length, powSlugs: POW, powDifficulty: 20, prices: PRICES, payToByNetwork: { evm: WALLET, stellar: "GDNJXCKW7ZM7EXAMPLE", solana: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" } });
  ok(m2.payment.x402.payToByNetwork.stellar === "GDNJXCKW7ZM7EXAMPLE" && m2.payment.x402.payToByNetwork.evm === WALLET, "payToByNetwork lists each rail's own address beside the EVM payTo");
  ok(!("payToByNetwork" in m.payment.x402), "no per-network map when none is given (manifest shape unchanged)");
}
ok(m.payment.x402.priceRange === "$0.001–$0.005", `price range derived (got ${m.payment.x402.priceRange})`);
ok(m.payment.proofOfWork.difficultyBits === 20, "pow difficulty");
ok(m.payment.proofOfWork.eligibleTools === 1, "pow eligible count");
ok(m.payment.dataHandling?.readsAnnotationFields === false && m.payment.dataHandling?.retainsPaymentMetadata === false && !("readsPaymentMetadata" in m.payment.dataHandling),
  "dataHandling says the annotation fields are not read, beside the list of fields that are");
// The fields read off a payment are named in full. The list once named only
// authorization.from while the server also reads the payment-identifier
// extension, the Solana transaction's signers, the Tempo credential source and
// the payer in the facilitator's settlement receipt, and keeps the payer per sale.
{
  const reads = (m.payment.dataHandling?.readsOnly || []).join(" | ");
  for (const [needle, what] of [["authorization.from", "the EIP-3009 payer"], ["payment-identifier", "the idempotency extension"], ["Solana", "the Solana signers"], ["Tempo", "the Tempo credential source"], ["settlement receipt", "the facilitator receipt payer"]]) {
    ok(reads.includes(needle), `dataHandling.readsOnly names ${what}`);
  }
  // The settled replay mark's hold, from the guard's own constants: the hour,
  // or the authorization's validBefore plus the margin, bounded after the call.
  const rg = await import("../src/replay-guard.js");
  const hold = `or until the authorization's own validBefore plus ${Math.round(rg.CONSUMED_VALIDITY_MARGIN_MS / 60000)} minutes when that is later;`;
  ok(reads.includes(hold), `dataHandling.readsOnly states the settled replay mark's validBefore hold (${hold})`);
  ok(/payer/.test(String(m.payment.dataHandling?.retains || "")), "dataHandling says the sales ledger keeps the payer of a sale");
  // An unconfirmed settlement's reads (src/payments.js markUnconfirmedStop,
  // src/idempotency.js): the authorization booked for the late-landing read
  // at the book's own bounds, the expiry each rail's payment names, and the
  // stored answer with the payer's signature digest and its hold.
  const ls = await import("../src/late-settlements.js");
  for (const [needle, what] of [
    ["an EIP-3009 authorization on an EVM chain whose settlement was answered unconfirmed, with its payer, nonce, route, amount and validBefore", "the booked authorization"],
    [`at least ${Math.round(ls.WINDOW_MS / 60000)} minutes, and never before its validBefore has passed; one still open after ${Math.round(ls.MAX_AGE_MS / 3600000)} hours`, "the book's hold, from its constants"],
    ["a Permit2 deadline, an Algorand transaction's lastValid round, the expiration ledger of a Stellar payer's signed authorization entries", "the expiry each rail names"],
    ["the 402 answer and settle receipt of an x402 payment whose settlement was answered unconfirmed", "the stored unconfirmed answer"],
    ["with a digest of the payer's signature", "the stored signature digest"],
    [`at most ${rg.settledValidityHoldText()}), or a day for a payment off an EVM chain`, "the stored answer's hold and its bound"],
  ]) ok(reads.includes(needle), `dataHandling.readsOnly names ${what}`);
}
// The heartbeat figure is the interval of the observer that actually keeps it:
// the Cloudflare cron in workers/status-probe/wrangler.toml. It said 15, the
// GitHub schedule's REQUEST, which GitHub delivers far less often.
{
  const { readFileSync } = await import("node:fs");
  const toml = readFileSync(new URL("../workers/status-probe/wrangler.toml", import.meta.url), "utf8");
  const cron = toml.match(/crons\s*=\s*\["\*\/(\d+) \* \* \* \*"\]/);
  ok(cron, "the status-probe worker declares a minute-interval cron");
  ok(m.trust?.productionHeartbeatMinutes === Number(cron[1]), `productionHeartbeatMinutes matches the worker cron (${m.trust?.productionHeartbeatMinutes} vs ${cron[1]})`);
  // The crawl cadence is the crawler's timer, not a typed figure ("crawl: 300"
  // stood here while the crawler ran every 1800 s).
  const { CRAWL_INTERVAL_SECONDS } = await import("../src/crawl-cadence.js");
  ok(m.discovery?.refreshSeconds?.crawl === CRAWL_INTERVAL_SECONDS && CRAWL_INTERVAL_SECONDS > 300, `refreshSeconds.crawl is the crawler's own interval (${m.discovery?.refreshSeconds?.crawl} vs ${CRAWL_INTERVAL_SECONDS})`);
}

ok(m.capabilities.tools === 3, "capability tool count");
const webCat = m.capabilities.categories.find((c) => c.key === "web");
const encCat = m.capabilities.categories.find((c) => c.key === "encoding");
ok(webCat && webCat.tools === 1 && webCat.computePayable === false, "web category rollup");
ok(encCat && encCat.computePayable === true, "encoding category is compute-payable (hash)");

ok(m.mcp.remoteConnector === `${BASE}/mcp`, "mcp connector url");
ok(m.machineReadable.reliability === `${BASE}/api/reliability`, "links to reliability");
ok(m.trust.onchainRevenueProof.includes("basescan.org") && m.trust.onchainRevenueProof.includes(WALLET), "onchain proof url");
ok(/not charged on x402/.test(m.trust.failedCalls || "") && /Tempo/.test(m.trust.failedCalls || "") && !("failedCallsNeverCharged" in m.trust),
  "manifest states the failed-call rule as a sentence that names the Tempo exception, not as an absolute field");
// The chain list and its note name only the networks this instance enabled.
ok(JSON.stringify(m.ecosystem.chains) === JSON.stringify(["Base", "Polygon"]), `ecosystem.chains follows the enabled networks (got ${JSON.stringify(m.ecosystem.chains)})`);
ok(/Base, Polygon/.test(m.ecosystem.note) && !/Solana|Stellar|Robinhood/.test(m.ecosystem.note), `ecosystem.note names only the enabled rails (got ${m.ecosystem.note})`);
// Price ranges read as money: cents at a cent or more, a third decimal below.
{
  const big = serviceManifest({ baseUrl: BASE, network: "base", networks: ["base"], wallet: WALLET, walletName: null, catalog: CATALOG, toolCount: 3, powSlugs: POW, powDifficulty: 20, prices: { a: 0.001, b: 3.3 } });
  ok(big.payment.x402.priceRange === "$0.001–$3.30", `price range shows cents ($0.001–$3.30, got ${big.payment.x402.priceRange})`);
  // Sub-cent prices are shown exactly, never rounded to a third decimal.
  const fine = serviceManifest({ baseUrl: BASE, network: "base", networks: ["base"], wallet: WALLET, walletName: null, catalog: CATALOG, toolCount: 3, powSlugs: POW, powDifficulty: 20, prices: { a: 0.0005, b: 0.0125, "v1-chat-nano": 0.0025 } });
  ok(fine.payment.x402.priceRange === "$0.0005–$0.0125", `sub-cent range is exact (got ${fine.payment.x402.priceRange})`);
  ok(JSON.stringify(fine).includes("chat from $0.0025/call"), "a sub-cent price in prose is exact ($0.0025, not $0.003)");
}
// No payment facilitator, vendor or host-product names in the manifest's own prose.
{
  const prose = JSON.stringify({ d: m.discovery, t: m.trust, mcp: m.mcp });
  for (const name of ["Coinbase", "CDP", "Cloudflare", "GitHub", "ChatGPT", "Copilot"]) ok(!prose.includes(name), `manifest prose does not name ${name}`);
}

// The settlement block carries role words, never a facilitator label: a label
// is configuration (a vendor, or the hostname of a facilitator this deployment
// runs), and the manifest is public.
{
  const labels = { "eip155:8453": "Zzvendor", "stellar:pubnet": "https://zz-facilitator.up.railway.app", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "#2" };
  const b = settlementFacilitatorsPublic(labels);
  const text = JSON.stringify(b);
  ok(b.settlementFacilitators && b.settlementFacilitators.count === 3, `settlementFacilitators counts the networks with a facilitator (got ${b.settlementFacilitators?.count})`);
  ok(Object.values(b.settlementFacilitators.byNetwork).every((v) => v === "primary"), "byNetwork carries the role word only");
  ok(!/Zzvendor|zz-facilitator|railway|#2/.test(text), "no facilitator label, hostname or index reaches the block");
  ok(/primary/.test(b.settlementFacilitators.note) && /fallback/.test(b.settlementFacilitators.note), "the note explains the roles");
  // The `facilitator` field: the per-network form, the same role words as
  // settlementFacilitators and one fixed note. No count, and nothing that
  // shows which networks share a facilitator.
  const NOTE = "Settlement facilitators are set per network and are not named here. To pay over x402, a buyer pays the address in the 402 and needs no facilitator address.";
  ok(b.facilitator && b.facilitator.selection === "per-network", "facilitator states that the choice is per network");
  ok(JSON.stringify(Object.keys(b.facilitator).sort()) === JSON.stringify(["byNetwork", "note", "selection"]) && !("distinct" in b.facilitator), `facilitator carries selection, byNetwork and note only (${Object.keys(b.facilitator).join(", ")})`);
  ok(JSON.stringify(b.facilitator.byNetwork) === JSON.stringify(b.settlementFacilitators.byNetwork), "facilitator.byNetwork is what settlementFacilitators already lists, nothing more");
  ok(b.facilitator.note === NOTE, `facilitator carries the one note (${b.facilitator.note})`);
  const shared = settlementFacilitatorsPublic({ "eip155:8453": "Zzvendor", "eip155:137": "Zzvendor" }).facilitator;
  const apart = settlementFacilitatorsPublic({ "eip155:8453": "Zzvendor", "eip155:137": "Zzother" }).facilitator;
  ok(JSON.stringify(shared) === JSON.stringify(apart) && shared.note === NOTE, "two networks at one facilitator and at two read the same: no count, no grouping");
  ok(JSON.stringify(settlementFacilitatorsPublic({})) === "{}" && JSON.stringify(settlementFacilitatorsPublic(null)) === "{}", "no probe yet: no block, never a fabricated one");
}

// Sepolia + no-wallet edge cases must not throw or fabricate proof links.
const mTest = serviceManifest({
  baseUrl: BASE, network: "base-sepolia", networks: ["base-sepolia"],
  wallet: null, walletName: null, catalog: CATALOG, toolCount: 3,
  powSlugs: POW, powDifficulty: 20, prices: PRICES,
});
ok(mTest.payment.x402.payTo === null, "null wallet -> null payTo");
ok(mTest.trust.onchainRevenueProof === null, "no wallet -> no proof link");

// Whole thing must serialize (it's served as JSON).
JSON.parse(JSON.stringify(m));

// ---- reliabilityReport ----
const stats = {
  servingSince: "2026-01-01T00:00:00.000Z",
  processUptimeSeconds: 12345,
  toolCallsServed: { total: 100, viaUSDC: 60, viaProofOfWork: 40 },
};
const r = reliabilityReport({ baseUrl: BASE, network: "base", wallet: WALLET, stats });
// `status` MIRRORS what the outside observers measured (/api/status overall),
// it is not this endpoint's own opinion: the two surfaces contradicted each
// other in the same minute before 2026-08-28. With no observation passed it
// says "serving" - never "operational", which would be a claim we cannot make
// about ourselves from inside the process.
ok(r.service === "Agent402.Tools" && r.status === "serving" && r.statusMeasuredFrom === `${BASE}/api/status`, `reliability identity + measured status (got ${r.status})`);
ok(reliabilityReport({ baseUrl: BASE, network: "base", wallet: WALLET, stats, observedStatus: "degraded" }).status === "degraded", "an observed degraded state is reported, never overwritten with operational");
ok(r.processUptimeSeconds === 12345 && r.toolCallsServed.total === 100, "reliability pulls live stats");
ok(r.onchain.revenueProof.includes(WALLET), "reliability onchain proof");
ok(Array.isArray(r.guarantees) && r.guarantees.length >= 5, "guarantees listed");
ok(r.guarantees.every((g) => typeof g.claim === "string" && (g.verify || g.evidence)), "every guarantee has a claim + a verify/evidence link");
ok(r.endpoints.manifest === `${BASE}/.well-known/x402`, "reliability points back to manifest");
ok(!JSON.stringify(r.guarantees).match(/Cloudflare|GitHub schedule|\$0\.001 USDC purchase/), "reliability guarantees name no vendor and quote no stale canary price");
JSON.parse(JSON.stringify(r));

// No-wallet reliability must not fabricate a proof link.
const r2 = reliabilityReport({ baseUrl: BASE, network: "base", wallet: null, stats });
ok(r2.onchain.revenueProof === null, "no wallet -> null reliability proof");

// ---- the CI guarantee's metered count is derived, never typed ----
{
  const { meteredSkip, METERED_SLUGS } = await import("../src/metered-slugs.js");
  const { readFileSync } = await import("node:fs");
  const metered = [...METERED_SLUGS][0];
  const cat = {
    "POST /api/a": { slug: "a", price: "$0.001" },
    [`POST /api/${metered}`]: { slug: metered, price: "$0.02" },
    "POST /api/skill/pk": { slug: "skill-pk", price: "$0.01" },
    "POST /api/skill/clean": { slug: "skill-clean", price: "$0.01" },
    "GET /api/free": { slug: "free", price: "$0" },
  };
  const packs = [{ slug: "pk", toolSlugs: ["a", metered] }, { slug: "clean", toolSlugs: ["a"] }];
  const ms = meteredSkip(cat, packs);
  ok(ms.metered === 2 && ms.total === 4, `meteredSkip counts the metered slug and the pack reaching it, over priced routes only (got ${JSON.stringify(ms)})`);
  const claim = reliabilityReport({ baseUrl: BASE, network: "base", wallet: WALLET, stats, meteredSkip: ms }).guarantees[0].claim;
  ok(/2 of this server's 4 priced routes/.test(claim), `the CI guarantee states the derived count (${claim})`);
  ok(!/\$\{/.test(claim), "no unrendered template in the claim");
  const server = serverSource();
  ok(/meteredSkip: meteredSkip\(CATALOG, SKILL_PACKS\)/.test(server), "/api/reliability passes the live catalog's count");
  const sweep = readFileSync(new URL("./test-non-metered-examples.js", import.meta.url), "utf8");
  const flatM = JSON.stringify(m);
  ok(/0 of 3 priced routes here/.test(flatM), "the manifest's testedBeforeEveryDeploy carries the derived metered count");
  const salesWas = process.env.CREDITS_SALES;
  delete process.env.CREDITS_SALES;
  const off = JSON.stringify(serviceManifest({ baseUrl: BASE, network: "base", networks: ["base"], wallet: WALLET, catalog: CATALOG, toolCount: 3, powSlugs: POW, prices: PRICES }));
  process.env.CREDITS_SALES = "on";
  const on = JSON.stringify(serviceManifest({ baseUrl: BASE, network: "base", networks: ["base"], wallet: WALLET, catalog: CATALOG, toolCount: 3, powSlugs: POW, prices: PRICES }));
  if (salesWas === undefined) delete process.env.CREDITS_SALES; else process.env.CREDITS_SALES = salesWas;
  ok(/credits \(not on sale; issued keys still spend\)/.test(off) && /credits \(sold at \/credits\)/.test(on), "nonCustodial states the credit sales state from creditsSalesEnabled()");
  ok(/import \{ METERED_SLUGS, meteredPackSlugs \} from "\.\.\/src\/metered-slugs\.js"/.test(sweep) && !/METERED_SLUGS = new Set\(/.test(sweep), "the sweep reads the same list (no second copy in scripts/)");
}

console.log("test-discovery: OK");
