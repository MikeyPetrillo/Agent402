// Sales ledger — offline unit tests. Throwaway DB via SALES_LEDGER_DB (set
// BEFORE import), no network: exercises the internal/external classification
// (synthetic flag, heartbeat rail, burner payer), the revenue math (money
// rails only — PoW counts as usage, never revenue), the merchant summary
// shape, and the settle-receipt tx parser.
//
// The accounting tests read the ITEMIZED shape (detailed:true) because that is
// where the per-tool and per-payer rows live. The last block is a LEAK test on
// the DEFAULT (public) shape - it must stay aggregate-only.
//
//   node scripts/test-sales-ledger.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFile } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childJson } from "./lib/child-json.js";

const dir = mkdtempSync(join(tmpdir(), "a402-sales-"));
process.env.SALES_LEDGER_DB = join(dir, "test-sales.db");
const { recordSale, salesSummary, externalByNetwork, topByBuyers, txFromPaymentResponse, mppTxHashes, mppSales, cardSales } = await import("../src/sales-ledger.js");
const { OUR_EVM_WALLETS } = await import("../src/revenue-live.js");

let passed = 0, failed = 0;
const ok = (cond, msg) => {
  if (cond) { passed++; console.log(`ok - ${msg}`); }
  else { failed++; console.error(`FAIL - ${msg}`); }
};

const BUYER = "0xDeaDBeef00000000000000000000000000000001"; // checksummed on purpose — must match lowercased
const BURNER = [...OUR_EVM_WALLETS][0];

// --- empty ledger ----------------------------------------------------------------
let s = salesSummary({ detailed: true });
ok(s.totals.external.sales === 0 && s.topExternal.length === 0 && s.recordingSince === null, "empty ledger → zero totals, null since");

// --- external USDC sale ------------------------------------------------------------
recordSale({ slug: "code-run-pro", priceUsd: 0.05, rail: "usdc", network: "base", payer: BUYER, tx: "0xabc", synthetic: false });
s = salesSummary({ detailed: true });
ok(s.totals.external.sales === 1 && s.totals.external.revenueUsd === 0.05, `external usdc sale counts as revenue (got $${s.totals.external.revenueUsd})`);
ok(s.topExternal[0]?.slug === "code-run-pro" && s.topExternal[0]?.sales === 1, "top external names the slug");
ok(s.recentExternal[0]?.payer === BUYER.toLowerCase() && s.recentExternal[0]?.tx === "0xabc", "recent sale keeps lowercased payer + settle tx");

// --- internal classification: synthetic, heartbeat rail, burner payer -------------
recordSale({ slug: "hash", priceUsd: 0.001, rail: "usdc", network: "base", payer: BUYER, tx: null, synthetic: true });
recordSale({ slug: "hash", priceUsd: 0.001, rail: "heartbeat", network: null, payer: null, tx: null, synthetic: false });
recordSale({ slug: "stock-quote", priceUsd: 0.01, rail: "usdc", network: "base", payer: BURNER.toUpperCase().replace("0X", "0x"), tx: "0xdef", synthetic: false });
s = salesSummary({ detailed: true });
ok(s.totals.internal.sales === 3, `synthetic + heartbeat + burner-payer all classify internal (got ${s.totals.internal.sales})`);
ok(s.totals.external.sales === 1, "none of them leaked into external");
ok(!s.topExternal.some((r) => r.slug === "stock-quote"), "burner (canary-style) buy never appears in top external");

// --- PoW is usage, not revenue ------------------------------------------------------
recordSale({ slug: "qr", priceUsd: 0.001, rail: "pow", network: null, payer: null, tx: null, synthetic: false });
s = salesSummary({ detailed: true });
ok(s.totals.external.sales === 2 && s.totals.external.revenueUsd === 0.05, "pow adds a sale but not revenue");
ok(!s.topExternal.some((r) => r.slug === "qr"), "topExternal is money rails only");
ok(s.totals.byRail["external:pow"] === 1, "rail split exposes pow usage");

// --- marketplace rail is revenue ----------------------------------------------------
recordSale({ slug: "search", priceUsd: 0.02, rail: "marketplace", network: null, payer: null, tx: null, synthetic: false });
s = salesSummary({ detailed: true });
ok(s.totals.external.revenueUsd === 0.07, `marketplace revenue counts (got $${s.totals.external.revenueUsd})`);

// --- repeat buyers ------------------------------------------------------------------
recordSale({ slug: "tts", priceUsd: 0.05, rail: "usdc", network: "base", payer: BUYER, tx: "0x123", synthetic: false });
s = salesSummary({ detailed: true });
ok(s.repeatBuyers[0]?.payer === BUYER.toLowerCase() && s.repeatBuyers[0]?.sales === 2 && s.repeatBuyers[0]?.revenueUsd === 0.1,
  `repeat buyer aggregates by wallet (got ${JSON.stringify(s.repeatBuyers[0])})`);

// --- never throws on garbage --------------------------------------------------------
recordSale({});
recordSale({ slug: null, priceUsd: NaN, rail: undefined, payer: 42, tx: {}, synthetic: null });
s = salesSummary({ detailed: true });
ok(true, "garbage input never throws");
ok(s.totals.external.sales >= 2, "ledger still readable after garbage rows");

// --- days window: old rows age out of the aggregations ------------------------------
{
  const Database = (await import("better-sqlite3")).default;
  const raw = new Database(process.env.SALES_LEDGER_DB);
  raw.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal) VALUES (?,?,?,?,?,?,?,0)")
    .run(Date.now() - 40 * 86_400_000, "ancient-tool", 0.9, "usdc", "base", "0x" + "1".repeat(40), "0xold");
  raw.close();
  s = salesSummary({ days: 30, detailed: true });
  ok(!s.topExternal.some((r) => r.slug === "ancient-tool"), "40-day-old sale is outside the 30d window");
  const wide = salesSummary({ days: 90, detailed: true });
  ok(wide.topExternal.some((r) => r.slug === "ancient-tool"), "…but inside a 90d window");
}

// --- topByBuyers: distinct verified wallets per tool (the /index demand widget) -----
{
  const P1 = "0x1111111111111111111111111111111111111111";
  const P2 = "0x2222222222222222222222222222222222222222";
  recordSale({ slug: "dns-lookup", priceUsd: 0.005, rail: "usdc", network: "base", payer: P1, tx: "0xa1", synthetic: false });
  recordSale({ slug: "dns-lookup", priceUsd: 0.005, rail: "usdc", network: "base", payer: P1, tx: "0xa2", synthetic: false }); // repeat: same wallet
  recordSale({ slug: "dns-lookup", priceUsd: 0.005, rail: "usdc", network: "base", payer: P2, tx: "0xa3", synthetic: false });
  recordSale({ slug: "dns-lookup", priceUsd: 0.005, rail: "usdc", network: "base", payer: BURNER, tx: "0xa4", synthetic: false }); // internal: must not count
  const buyers = topByBuyers({ days: 30, limit: 8 });
  const dns = buyers.find((r) => r.slug === "dns-lookup");
  ok(dns && dns.buyers === 2 && dns.sales === 3, `distinct buyers counts unique wallets, excludes burner (got ${JSON.stringify(dns)})`);
  ok(buyers[0]?.slug === "dns-lookup", "ranked by distinct buyers desc (dns-lookup leads with 2)");
  ok(!buyers.some((r) => r.buyers === 0), "no zero-buyer rows");
  ok(!buyers.some((r) => r.slug === "search" || r.slug === "qr"), "payer-null sales (marketplace/pow) excluded from the buyer ranking");
}

// --- MPP wire -> tx hashes (the join key for the revenue chart's wire filter) -------
{
  const MPP_PAYER = "0x1111111111111111111111111111111111111111";
  const H_MPP = "0xAbCdEf0000000000000000000000000000000000000000000000000000000001"; // mixed-case hex, as an explorer renders it
  const H_SOL = "5Kd3NBUAdUnhyzhWCbNCcMzTPFtLBUAdUnhyzhWCbNCc"; // base58: case-SENSITIVE, must stay verbatim
  recordSale({ slug: "uuid", priceUsd: 0.001, rail: "usdc", network: "base", payer: MPP_PAYER, tx: H_MPP, synthetic: false, wire: "mpp" });
  recordSale({ slug: "uuid", priceUsd: 0.001, rail: "usdc", network: "solana", payer: null, tx: H_SOL, synthetic: false, wire: "mpp" });
  recordSale({ slug: "uuid", priceUsd: 0.001, rail: "usdc", network: "base", payer: MPP_PAYER, tx: "0x0402", synthetic: false, wire: "x402" });
  recordSale({ slug: "uuid", priceUsd: 0.001, rail: "usdc", network: "base", payer: MPP_PAYER, tx: "0x0f00", synthetic: false });
  const hashes = mppTxHashes();
  ok(hashes.has(H_MPP) && hashes.has(H_SOL), "MPP-wire sales expose their tx hashes");
  ok(!hashes.has("0x0402"), "x402-wire sales are excluded");
  ok(!hashes.has("0x0f00"), "sales recorded before the wire column (null wire) are excluded");
  // EVM hex is case-insensitive, so both forms join; base58 is NOT, so it is
  // never case-folded (a lowercased Solana signature is a different signature).
  ok(hashes.has(H_MPP.toLowerCase()), "EVM hashes are carried in lowercase form too");
  ok(!hashes.has(H_SOL.toLowerCase()), "base58 signatures are never lowercased");
  ok(mppSales({ limit: 10 }).count === 2, "mppSales agrees with the hash set");
}

// --- MPP wire includes "mpp-tempo" too (regression lock: qMppRecent/qMppTx
// originally hardcoded wire = 'mpp' only, silently excluding every real
// Tempo settlement from /api/revenue/mpp — caught in the post-launch Tempo
// audit, 2026-08-17) -------------------------------------------------------
{
  const TEMPO_PAYER = "0x2222222222222222222222222222222222222222";
  const H_TEMPO = "0xTempo000000000000000000000000000000000000000000000000000000001";
  const before = mppSales({ limit: 100 }).count;
  recordSale({ slug: "uuid", priceUsd: 0.001, rail: "usdc", network: "tempo", payer: TEMPO_PAYER, tx: H_TEMPO, synthetic: false, wire: "mpp-tempo" });
  const hashes = mppTxHashes();
  ok(hashes.has(H_TEMPO), "a mpp-tempo settlement's tx hash is exposed alongside evm-translated mpp ones");
  const after = mppSales({ limit: 100 });
  ok(after.count === before + 1, "mppSales count includes the mpp-tempo settlement");
  ok(after.byNetwork.tempo === 1, "mppSales byNetwork breaks out the tempo settlement by its own network label");
  // The public view built across event-loop turns (src/server.js revenueAllTime)
  // is the one-turn view, value for value, and the detailed view is untouched.
  const { mppSalesAsync } = await import("../src/sales-ledger.js");
  const stepped = await mppSalesAsync();
  ok(JSON.stringify(stepped) === JSON.stringify(mppSales({ detailed: false })) && stepped.count === before + 1 && Array.isArray(stepped.txs), "mppSalesAsync answers what mppSales answers in public");
  ok(mppSales({ detailed: true, limit: 100 }).returned >= 1 && !("settlements" in stepped), "the operator's detailed rows are not in the public view");
  const serverSrc = (await import("./lib/server-source.js")).serverSource();
  ok(/const mpp = await mppSalesAsync\(\); await revenueTurn\(\);/.test(serverSrc) && !/memoSurfaceAsync\("revenue:allTime"[^]{0,400}mppSales\(\{/.test(serverSrc), "the all-time revenue figures read the MPP totals on turns of their own");
}

// --- Public MPP aggregate is ALL-TIME and external-first, never "the 30 newest
// rows" (cost audit 2026-08-19: the Tempo volume runner settles ~1,000 internal
// buys/day, so the 30 newest rows are always ours and the public view read
// "externalCount 0" with only our hashes on the Tempo card) ------------------
{
  const base = mppSales({ limit: 30 });
  for (let i = 0; i < 40; i++) recordSale({ slug: "uuid", priceUsd: 0.001, rail: "usdc", network: "tempo", payer: null, tx: `0xInternal${String(i).padStart(56, "0")}`, synthetic: true, wire: "mpp-tempo" });
  const pub = mppSales({ limit: 30 });
  ok(pub.count === base.count + 40 && pub.internalCount === (base.internalCount || 0) + 40, `count is all-time incl. the 40 internal rows (${pub.count}), internalCount names them (${pub.internalCount})`);
  ok(pub.externalCount === base.externalCount, `externalCount is unchanged by 40 newer internal rows (${pub.externalCount})`);
  ok(pub.rails.tempo.external === base.rails.tempo.external && pub.rails.tempo.internal === (base.rails.tempo.internal || 0) + 40, "the tempo rail card keeps its external count and gains an internal count");
  ok(pub.rails.tempo.externalUsd === base.rails.tempo.externalUsd && pub.rails.tempo.externalUsd >= 0.001, `the tempo rail's external dollars count outside money only (${pub.rails.tempo.externalUsd})`);
  ok(Object.values(pub.rails).every((r) => typeof r.externalUsd === "number"), "every rail carries an externalUsd aggregate");
  // A tx hash resolves to its payer on chain, so the public view lists OUR
  // OWN settlements only, and never an outside buyer's hash.
  ok(!pub.rails.tempo.txs.includes("0xTempo000000000000000000000000000000000000000000000000000000001") && pub.rails.tempo.txsInternal === true, "the tempo rail lists our own hashes, never the external settlement's");
  ok(pub.rails.tempo.txs.length > 0 && pub.rails.tempo.txs.every((t) => /^0xInternal/.test(t)), "the tempo rail's hashes are all internal");
  ok(pub.txs.every((t) => /^0xInternal|^0x/.test(t)) && !pub.txs.includes("0xTempo000000000000000000000000000000000000000000000000000000001") && pub.txsInternal === true, "the flat txs list is own-settlements only");
  const det = mppSales({ limit: 100, detailed: true });
  ok(det.settlements.filter((r) => r.internal).length >= 40, `operator view still lists the internal rows (${det.settlements.length} rows)`);
}

// --- A tempo/subscription charge is a Tempo settlement too: the /revenue
// throughput band (mppSales rails.tempo) and the chart's Tempo lane count it.
{
  const { tempoDailyRevenue } = await import("../src/sales-ledger.js");
  const railBefore = mppSales({ limit: 100 }).rails.tempo.count;
  const laneBefore = tempoDailyRevenue().reduce((n, d) => n + d.extTx, 0);
  recordSale({ slug: "domain-monitor", priceUsd: 5, rail: "usdc", network: "tempo", payer: "0x2222222222222222222222222222222222222222", tx: "0xsubcharge1", wire: "mpp-tempo-subscription" });
  ok(mppSales({ limit: 100 }).rails.tempo.count === railBefore + 1, "a tempo/subscription charge is on the tempo rail");
  ok(tempoDailyRevenue().reduce((n, d) => n + d.extTx, 0) === laneBefore + 1, "and on the chart's Tempo lane");
}

// --- settle receipt tx parser --------------------------------------------------------
const rcpt = Buffer.from(JSON.stringify({ transaction: "0xfeed", network: "eip155:8453" })).toString("base64");
ok(txFromPaymentResponse(rcpt) === "0xfeed", "tx extracted from PAYMENT-RESPONSE receipt");
ok(txFromPaymentResponse("not-base64-json") === null && txFromPaymentResponse("") === null && txFromPaymentResponse(undefined) === null,
  "garbage receipts parse to null");

// --- PUBLIC SHAPE: aggregate only, no customer list, no per-tool ranking -------
// /api/sales is public. Three things must never appear in the default shape:
// payer addresses (a customer list, however public the chain is - the /revenue
// Buyers metric is counts-only for the same reason), per-call rows, and the
// per-tool ranking (that is what the PAID bestsellers tool sells; serving it
// free undercut our own product). This is a leak test, so it asserts on the
// SERIALIZED payload, not just the field names - a nested address would slip
// past a key check.
{
  const BUYER = "0x1111111111111111111111111111111111111111";
  const SVM_BUYER = "TeStKWyNre9PW8XbLfvuBm9f6EnTBYqS5GXTzciCnHw";
  recordSale({ slug: "leak-probe", priceUsd: 0.002, rail: "usdc", network: "base", payer: BUYER, tx: "0xleak1", synthetic: false });
  recordSale({ slug: "leak-probe", priceUsd: 0.002, rail: "usdc", network: "solana", payer: SVM_BUYER, tx: "sigleak", synthetic: false });

  const pub = salesSummary();
  const json = JSON.stringify(pub);
  ok(!json.includes(BUYER) && !json.includes(BUYER.toLowerCase()), "public summary leaks no EVM payer address");
  ok(!json.includes(SVM_BUYER), "public summary leaks no base58 payer address");
  ok(!/0x[0-9a-f]{40}/i.test(json), "public summary contains no EVM-address-shaped string anywhere");
  for (const field of ["recentExternal", "recentInternal", "repeatBuyers", "topExternal"]) {
    ok(!(field in pub), `public summary omits ${field}`);
  }
  ok(!json.includes("0xleak1") && !json.includes("sigleak"), "public summary leaks no settlement tx hashes");
  ok(!json.includes("leak-probe"), "public summary names no individual tool");
  // What it SHOULD carry: proof the market is real, in counts and totals.
  ok(pub.totals?.external?.sales >= 2, "public summary still reports external sale totals");
  ok(pub.distinctExternalBuyers >= 2, `public summary reports a distinct-buyer COUNT (got ${pub.distinctExternalBuyers})`);
  ok(pub.distinctToolsSoldExternal >= 1, "public summary reports a distinct-tools-sold count");
  ok(pub.recordingSince !== undefined, "public summary still states when recording began");

  // Operator mode keeps everything - the itemized view still has to work.
  const op = salesSummary({ detailed: true });
  ok(Array.isArray(op.repeatBuyers) && op.repeatBuyers.some((r) => r.payer === BUYER), "detailed mode still itemizes repeat buyers");
  ok(op.repeatBuyers.some((r) => r.payer === SVM_BUYER), "detailed mode never case-folds a base58 payer");
  ok(Array.isArray(op.topExternal) && op.topExternal.some((r) => r.slug === "leak-probe"), "detailed mode still ranks tools");
  ok(op.recentExternal.some((r) => r.tx === "0xleak1"), "detailed mode still carries per-call rows");
  // Counts must agree across modes, or the public beacon is lying.
  ok(op.repeatBuyers.length === pub.distinctExternalBuyers, "the public buyer COUNT equals the detailed roster length");
  ok(op.topExternal.length === pub.distinctToolsSoldExternal, "the public tool count equals the detailed ranking length");
}

// --- mppSales is PUBLIC: no payer, ever -------------------------------------
// /api/revenue/mpp and the /revenue MPP section render this. It shipped a payer
// address on every settlement row, which is the same customer-list leak the
// salesSummary contract above refuses - found only after the sales fix, because
// nothing asserted the rule across surfaces. Seeded here so the assertion is
// real even on an empty database, where the HTTP-level gate is vacuous.
{
  const MPPW = "0x5555555555555555555555555555555555555555";
  recordSale({ slug: "uuid", priceUsd: 0.001, rail: "usdc", network: "base", payer: MPPW, tx: "0xmpp1", synthetic: false, wire: "mpp" });
  // PUBLIC view: adoption evidence, never a purchase feed. Dropping the payer
  // was not sufficient - a row pairing slug with priceUsd is itself a per-call
  // purchase list, which is what salesSummary was reduced for.
  const feed = mppSales({ limit: 10 });
  const blob = JSON.stringify(feed);
  ok(feed.count > 0, "public mpp feed still reports that settlements exist");
  ok(feed.settlements === undefined, "public mpp feed carries NO per-settlement rows");
  ok(!/"slug"/.test(blob) && !/"priceUsd"/.test(blob), "public mpp feed pairs no tool name with a price");
  ok(Array.isArray(feed.txs) && !feed.txs.includes("0xmpp1") && !blob.includes("0xmpp1"), "an outside buyer's settlement tx is not published (the hash names the payer on chain)");
  ok(!blob.includes(MPPW) && !blob.includes(MPPW.toLowerCase()), "mpp feed carries no payer address");
  ok(!/0x[0-9a-f]{40}(?![0-9a-f])/i.test(blob), "mpp feed contains no EVM-address-shaped value");

  // OPERATOR view: the itemized rows survive, still without a payer.
  const opFeed = mppSales({ limit: 100, detailed: true });
  const opBlob = JSON.stringify(opFeed);
  ok(Array.isArray(opFeed.settlements) && opFeed.settlements.length > 0, "operator mpp feed keeps the per-settlement rows");
  ok(opFeed.settlements.every((r) => !("payer" in r)), "no mpp settlement row has a payer field at all, even for the operator");
  ok(!/0x[0-9a-f]{40}(?![0-9a-f])/i.test(opBlob), "operator mpp feed contains no EVM-address-shaped value either");
  ok(Boolean(opFeed.settlements.find((r) => r.tx === "0xmpp1")), "the seeded settlement is present in the operator view");
}

// --- EVERY paying rail counts, not just the busy one --------------------------------
// The paying set lives in src/paid-rails.js and this module's nine queries now
// interpolate it, so a new rail cannot be added to some readers and forgotten
// in others. That only holds if this suite notices when a rail LEAVES the set,
// and it did not: dropping "marketplace" was mutation-tested and every
// assertion here stayed green while the ledger silently stopped counting that
// revenue. Silent under-counting of real money is the worse direction of this
// bug, so the quiet rail gets an explicit assertion.
//
// Deliberately last, with its own payer: an earlier draft inserted this in the
// middle of the fixture and moved a downstream repeat-buyer total, which is a
// good reminder that this file's assertions share one accumulating ledger.
// Asserted as a DELTA for the same reason - an absolute total would break the
// next time a sale is added above.
{
  const MKT_BUYER = "0x1111111111111111111111111111111111111111";
  const before = salesSummary({ detailed: true }).totals.external.revenueUsd;
  recordSale({ slug: "extract", priceUsd: 0.02, rail: "marketplace", network: "base", payer: MKT_BUYER, tx: "0x777", synthetic: false });
  const after = salesSummary({ detailed: true });
  ok(Math.abs((after.totals.external.revenueUsd - before) - 0.02) < 1e-9,
    `a marketplace sale adds revenue like usdc does (delta $${(after.totals.external.revenueUsd - before).toFixed(3)}, want $0.020)`);
  ok(after.topExternal.some((r) => r.slug === "extract"), "a marketplace sale reaches top external");
}

// cardSales: the /revenue card line reads external card + credits sales only.
const cardBefore = cardSales({ days: 30 });
recordSale({ slug: "domain-audit", priceUsd: 2, rail: "card", network: "stripe", payer: null, tx: "pi_test_card", synthetic: false, wire: "stripe-checkout" });
recordSale({ slug: "domain-audit", priceUsd: 2, rail: "card", network: "stripe", payer: null, tx: "pi_test_internal", synthetic: true, wire: "stripe-checkout" });
const cardAfter = cardSales({ days: 30 });
ok(cardAfter.count === cardBefore.count + 1 && cardAfter.allTimeCount === cardBefore.allTimeCount + 1, "cardSales counts the external card sale and not the internal one");
ok(Math.abs(cardAfter.usd - cardBefore.usd - 2) < 1e-9, "cardSales adds its dollars");
ok(/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(cardAfter.lastAt || ""), "cardSales lastAt is hour-truncated ISO");

rmSync(dir, { recursive: true, force: true });

// externalByNetwork (2026-08-28): per-rail external settlements + distinct buyers, internal rows never counted, CAIP ids collapsed
{
  const nowTs = Date.now();
  recordSale({ slug: "hash", priceUsd: 0.001, rail: "usdc", network: "eip155:8453", payer: "0x" + "a".repeat(40), tx: "0xnetA1", synthetic: false });
  recordSale({ slug: "hash", priceUsd: 0.001, rail: "usdc", network: "base", payer: "0x" + "a".repeat(40), tx: "0xnetA2", synthetic: false });
  recordSale({ slug: "hash", priceUsd: 0.001, rail: "usdc", network: "solana", payer: "SoLPayer111", tx: "solnet1", synthetic: false });
  recordSale({ slug: "hash", priceUsd: 0.001, rail: "usdc", network: "base", payer: "0x" + "b".repeat(40), tx: "0xnetInt", synthetic: true });
  const m = externalByNetwork({ days: 1 });
  ok(m.base && m.base.settlements >= 2 && m.solana && m.solana.settlements >= 1, `per-network external settlements (base ${m.base?.settlements}, solana ${m.solana?.settlements})`);
  ok(!Object.keys(m).includes("eip155:8453"), "CAIP-2 ids collapse onto the rail key");
  const before = m.base.settlements;
  recordSale({ slug: "hash", priceUsd: 0.001, rail: "usdc", network: "base", payer: "0x" + "c".repeat(40), tx: "0xnetInt2", synthetic: true });
  ok(externalByNetwork({ days: 1 }).base.settlements === before, "an internal sale never moves the per-network external count");
}

// A COUNT must never be the length of a ranked, LIMITed list.
//
// `distinctToolsSoldExternal` was `qExtBySlug.all(since).length` and that query
// carries LIMIT 20; `distinctExternalBuyers` was `qExtByPayer.all(since).length`
// with LIMIT 10. So both were min(actual, limit) and could never report more,
// however many tools sold or buyers paid. Both are PUBLISHED (host-entry.js ->
// /marketplace, /leaderboard, every chain page, /api/index), and the capped
// figure "20 of 627 priced tools had any external use" was the measurement that
// justified retiring 40 tools and 29 skill packs on 2026-08-25. Eleven of those
// packs had real outside buyers inside the window.
//
// A ceiling that looks like a count is worse than no count: it reads as a
// finding. Source-level, because a fixture small enough to unit-test would sit
// under both limits and pass either way - which is exactly why nothing caught it.
{
  const src = await readFile(new URL("../src/sales-ledger.js", import.meta.url), "utf8");
  const summary = src.slice(src.indexOf("const distinctExternalBuyers ="), src.indexOf("const distinctExternalBuyers =") + 400);
  ok(!/\.all\([^)]*\)\.length/.test(summary),
    "neither published count is the .length of a query result list");
  // The window is read a page at a time, so each count is the size of a set
  // gathered from a dedicated SELECT DISTINCT over every page.
  ok(/= extPayers\.size;/.test(summary) && /= extSlugs\.size;/.test(summary),
    "both counts are the sizes of sets, never added across pages");
  ok(/qExtDistinctPayersPage\.all\([^)]*\)\) extPayers\.add\(/.test(src) && /qExtDistinctSlugsPage\.all\([^)]*\)\) extSlugs\.add\(/.test(src),
    "each set is fed only by its dedicated DISTINCT page query");
  for (const q of ["qExtDistinctSlugsPage", "qExtDistinctPayersPage"]) {
    const decl = src.slice(src.indexOf(`const ${q} = `), src.indexOf(`const ${q} = `) + 260);
    ok(/SELECT DISTINCT/.test(decl), `${q} uses SELECT DISTINCT`);
    ok(!/LIMIT/i.test(decl), `${q} carries no LIMIT`);
  }
}

// --- decideSales: the /revenue decide monitor -----------------------------------
{
  const { decideSales } = await import("../src/sales-ledger.js");
  const before = decideSales({ days: 30 });
  const B1 = "0x4444444444444444444444444444444444444444", B2 = "0x5555555555555555555555555555555555555555";
  recordSale({ slug: "decide", priceUsd: 0.02, rail: "usdc", network: "eip155:8453", payer: B1, tx: "0xD1", synthetic: false });
  recordSale({ slug: "decide", priceUsd: 0.05, rail: "usdc", network: "eip155:8453", payer: B2, tx: "0xD2", synthetic: false });
  recordSale({ slug: "decide", priceUsd: 0.02, rail: "usdc", network: "eip155:8453", payer: B1, tx: "0xD3", synthetic: false });
  recordSale({ slug: "decide", priceUsd: 0.02, rail: "usdc", network: "eip155:8453", payer: null, tx: "0xD4", synthetic: true });
  recordSale({ slug: "decide-execute", priceUsd: 0.1, rail: "usdc", network: "eip155:8453", payer: B2, tx: "0xD5", synthetic: false });
  recordSale({ slug: "decide", priceUsd: 0.02, rail: "pow", network: null, payer: null, tx: null, synthetic: false });
  recordSale({ slug: "uuid", priceUsd: 0.001, rail: "usdc", network: "eip155:8453", payer: B1, tx: "0xD6", synthetic: false });
  const d = decideSales({ days: 30 });
  const dd = (k) => d.allTime[k].external - (before.allTime[k].external || 0);
  ok(dd("decide") === 3 && d.allTime.decide.internal - before.allTime.decide.internal === 1, "decide: three outside settlements, our own counted apart");
  ok(Math.abs(d.allTime.decide.externalUsd - before.allTime.decide.externalUsd - 0.09) < 1e-9, "decide: outside dollars sum what outside buyers paid");
  ok(d.window.decide.externalBuyers - before.window.decide.externalBuyers === 2, "decide: buyers are DISTINCT payers (B1 twice counts once)");
  ok(dd("decide-execute") === 1 && Math.abs(d.allTime["decide-execute"].externalUsd - before.allTime["decide-execute"].externalUsd - 0.1) < 1e-9, "execute is its own row");
  ok(/T\d\d:00:00\.000Z$/.test(d.allTime.decide.lastExternalAt || ""), "the last outside buy is published to the hour, never the second");
  ok(!JSON.stringify(d).includes(B1.toLowerCase()) && !JSON.stringify(d).includes("0xD1"), "no payer and no tx in the aggregate");
  const { decideSection } = await import("../src/revenue-live.js");
  const html = decideSection(d);
  ok(/Plans/.test(html) && /Runs/.test(html) && /\/api\/revenue\/decide/.test(html), "the /revenue section renders both routes and links its API");
  ok(decideSection(null) === "", "no data renders nothing, never a zero table");
}

// --- decideSales: a catalog sweeper is still an outside buyer; sweeps is information -----------------------------------
{
  const { decideSales, SWEEP_DISTINCT_TOOLS_PER_DAY } = await import("../src/sales-ledger.js");
  const { decideSection } = await import("../src/revenue-live.js");
  const before = decideSales({ days: 30 });
  const S = "0x6666666666666666666666666666666666666666";
  for (let i = 0; i < SWEEP_DISTINCT_TOOLS_PER_DAY - 1; i++) recordSale({ slug: `sweep-tool-${i}`, priceUsd: 0.001, rail: "usdc", network: "eip155:8453", payer: S, tx: `0xS${i}`, synthetic: false });
  recordSale({ slug: "decide", priceUsd: 0.005, rail: "usdc", network: "eip155:8453", payer: S, tx: "0xSD", synthetic: false });
  const d = decideSales({ days: 30 });
  ok(d.allTime.decide.external - before.allTime.decide.external === 1 && d.allTime.decide.externalBuyers - before.allTime.decide.externalBuyers === 1 && Math.abs(d.allTime.decide.externalUsd - before.allTime.decide.externalUsd - 0.005) < 1e-9, "a wallet that swept the catalog is still an outside buyer: its plan counts as external");
  ok(d.allTime.decide.sweeps.count - before.allTime.decide.sweeps.count === 1 && d.allTime.decide.sweeps.buyers - before.allTime.decide.sweeps.buyers === 1 && Math.abs(d.allTime.decide.sweeps.usd - before.allTime.decide.sweeps.usd - 0.005) < 1e-9, "its plan is counted under sweeps instead");
  ok(d.allTime.decide.count - before.allTime.decide.count === 1, "the settlement still counts in the total");
  ok(/distinct tools/.test(d.sweepRule) && new RegExp(String(SWEEP_DISTINCT_TOOLS_PER_DAY)).test(d.sweepRule), "the rule is stated on the surface");
  ok(!/sweep/.test(decideSection(d)), "the /revenue section shows the outside count alone, no sweep annotation");
  ok(/sweepers included/.test(d.sweepRule) || /count as external/.test(d.sweepRule), "the rule says sweepers count as external");
  const S2 = "0x7777777777777777777777777777777777777777";
  for (let i = 0; i < SWEEP_DISTINCT_TOOLS_PER_DAY - 2; i++) recordSale({ slug: `few-tool-${i}`, priceUsd: 0.001, rail: "usdc", network: "eip155:8453", payer: S2, tx: `0xF${i}`, synthetic: false });
  recordSale({ slug: "decide", priceUsd: 0.005, rail: "usdc", network: "eip155:8453", payer: S2, tx: "0xFD", synthetic: false });
  const d3 = decideSales({ days: 30 });
  ok(d3.allTime.decide.external - d.allTime.decide.external === 1 && d3.allTime.decide.sweeps.count === d.allTime.decide.sweeps.count, "one tool under the line (the plan itself counts as a distinct tool) is still an outside buyer");
}

// --- the paged window walk: its last page, and money added across pages ---------------
// The summaries read the window a page of 2000 row ids at a time, from the
// window's first id through the last id on the books. Each case runs in its own
// process on its own ledger so the row ids are ours to place: the window spans
// exactly two pages, so its last row is the only row of a third page that starts
// on the last id, and a walk that stopped one page early would drop it. Each row
// sits on its own page, so the revenue is added across pages; it must be the
// exact sum rounded half up at the fourth decimal, the same in every page order.
{
  const { execFileSync } = await import("node:child_process");
  const moduleUrl = new URL("../src/sales-ledger.js", import.meta.url).href;
  const child = `
    const Database = (await import("node:module")).createRequire(${JSON.stringify(moduleUrl)})("better-sqlite3");
    const m = await import(${JSON.stringify(moduleUrl)});
    const raw = new Database(process.env.SALES_LEDGER_DB);
    const ins = raw.prepare("INSERT INTO sales (id, ts, slug, price_usd, rail, network, payer, tx, internal) VALUES (?,?,?,?,?,?,?,?,0)");
    const prices = JSON.parse(process.env.PRICES);
    prices.forEach((p, i) => ins.run(1 + i * 2000, Date.now() - 1000, "tool-" + i, p, "usdc", "net-" + i, "0x" + String(i + 1).repeat(40).slice(0, 40), "0xpage" + i));
    raw.close();
    const pick = (s) => ({ sales: s.totals.external.sales, usd: s.totals.external.revenueUsd, buyers: s.distinctExternalBuyers, tools: s.distinctToolsSoldExternal });
    const net = (n) => Object.keys(n).sort().map((k) => k + "=" + n[k].settlements + "/" + n[k].buyers).join(",");
    console.log(JSON.stringify({ sync: pick(m.salesSummary({ days: 1 })), async: pick(await m.salesSummaryAsync({ days: 1 })), net: net(m.externalByNetwork({ days: 1 })), netAsync: net(await m.externalByNetworkAsync({ days: 1 })) }));
  `;
  for (const prices of [[0.03, 0.00005, 0.1], [0.1, 0.00005, 0.03]]) {
    const sub = mkdtempSync(join(tmpdir(), "a402-sales-pages-"));
    let got = null;
    try {
      got = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", child], {
        env: { ...process.env, SALES_LEDGER_DB: join(sub, "pages.db"), STATE_DATABASE_URL: "", REDIS_URL: "", PRICES: JSON.stringify(prices) },
        encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
      }));
    } catch (e) { ok(false, `page-walk child ran (${String(e?.message || e).slice(0, 120)})`); } finally { rmSync(sub, { recursive: true, force: true }); }
    if (!got) continue;
    const want = { sales: 3, usd: 0.1301, buyers: 3, tools: 3 };
    ok(isDeepStrictEqualJson(got.sync, want) && isDeepStrictEqualJson(got.async, want),
      `ids 1, 2001, 4001 at ${prices.join(" + ")}: all three rows counted, the last on its own page, and $0.13005 rounds half up to $0.1301 (sync ${JSON.stringify(got.sync)}, async ${JSON.stringify(got.async)})`);
    ok(got.net === "net-0=1/1,net-1=1/1,net-2=1/1" && got.netAsync === got.net, `externalByNetwork reads the last page too (${got.net}; async ${got.netAsync})`);
  }
}
// --- a private-rail sale's net is corrected in place ---------------------------------
{
  const { amendPrivateRailSaleNet, privateRailSaleByTx, payerReceipts, saleByTx } = await import("../src/sales-ledger.js");
  const P = "0x" + "c4".repeat(20);
  recordSale({ slug: "hash", priceUsd: 0.0009, quoteUsd: 0.001, rail: "referral", wire: "referral", network: "base", payer: P, tx: "0xamend1", synthetic: false });
  recordSale({ slug: "hash", priceUsd: 0.001, quoteUsd: 0.001, rail: "usdc", network: "base", payer: P, tx: "0xamend2", synthetic: false });
  const before = privateRailSaleByTx("0xamend1", "referral");
  const external = salesSummary({ detailed: true }).totals.external;
  const changed = amendPrivateRailSaleNet("0xamend1", "referral", 0.00075, P);
  const again = amendPrivateRailSaleNet("0xamend1", "referral", 0.00075, P);
  const after = privateRailSaleByTx("0xamend1", "referral");
  ok(changed === true && again === false && before.netUsd === 0.0009 && after.netUsd === 0.00075 && after.id === before.id && after.grossUsd === 0.001 && payerReceipts(P.toLowerCase()).rows.filter((r) => r.settlementTx === "0xamend1").length === 1, `a private-rail sale's net is corrected in place: the same row, once, and the buyer's receipts list one row (${before.netUsd} -> ${after.netUsd})`);
  ok(amendPrivateRailSaleNet("0xamend1", "referral", 0.002, P) === false && amendPrivateRailSaleNet("0xamend1", "referral", 0, P) === false && amendPrivateRailSaleNet("0xamend2", "usdc", 0.0005, P) === false && amendPrivateRailSaleNet("0xamend2", "referral", 0.0005, P) === false && amendPrivateRailSaleNet("0xnone", "referral", 0.0005, P) === false && privateRailSaleByTx("0xamend1", "referral").netUsd === 0.00075 && saleByTx("0xamend2").priceUsd === 0.001, "never above the quoted gross, never zero, never a paying rail's row, never a row that is not there");
  // Two payers' payments settled in ONE transaction: each has its own row, and each is corrected on its own.
  {
    const { privateRailSaleStands, payerReceipts: receiptsOf } = await import("../src/sales-ledger.js");
    const A = "0x" + "d1".repeat(20), B = "0x" + "d2".repeat(20);
    recordSale({ slug: "big-tool", priceUsd: 0.45, quoteUsd: 0.5, rail: "referral", wire: "referral", network: "base", payer: A, tx: "0xbatch", synthetic: false });
    const bBefore = privateRailSaleStands("0xbatch", "referral", B);
    recordSale({ slug: "small-tool", priceUsd: 0.018, quoteUsd: 0.02, rail: "referral", wire: "referral", network: "base", payer: B, tx: "0xbatch", synthetic: false });
    const changedB = amendPrivateRailSaleNet("0xbatch", "referral", 0.015, B.toUpperCase().replace("0X", "0x"));
    const netOf = (who) => receiptsOf(who).rows.filter((r) => r.settlementTx === "0xbatch").length;
    const newest = privateRailSaleByTx("0xbatch", "referral");
    const rowsB = [{ price_usd: amendPrivateRailSaleNet("0xbatch", "referral", 0.45, A) === false ? 0.45 : null }, { price_usd: newest?.netUsd, slug: newest?.slug }];
    ok(privateRailSaleStands("0xbatch", "referral", A) === true && bBefore === false && privateRailSaleStands("0xbatch", "referral", B) === true && changedB === true && rowsB[0].price_usd === 0.45 && rowsB[1].price_usd === 0.015 && rowsB[1].slug === "small-tool" && netOf(A) === 1 && netOf(B) === 1 && amendPrivateRailSaleNet("0xbatch", "referral", 0.01) === false && amendPrivateRailSaleNet("0xbatch", "referral", 0.01, "0x" + "d3".repeat(20)) === false, `a sale stands per payer under a transaction, and a correction touches only that payer's row (never without a payer, never another payer's) (${JSON.stringify(rowsB)})`);
  }
  const externalAfter = salesSummary({ detailed: true }).totals.external;
  // The two sales booked since count once each at what their buyers paid (0.5 + 0.02); the net
  // corrections moved no public total (the figures never read the net).
  ok(externalAfter.sales === external.sales + 2 && Math.abs(externalAfter.revenueUsd - (external.revenueUsd + 0.52)) < 1e-9, `and the public totals count each private-rail sale once at the gross, whatever its net reads (${external.sales} -> ${externalAfter.sales}, $${external.revenueUsd} -> $${externalAfter.revenueUsd})`);
}
function isDeepStrictEqualJson(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
