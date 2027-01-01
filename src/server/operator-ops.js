// Operator reads and runs: traffic, serving health, the route list, page
// meta, perf and heap reads, the decide index export, upstream and egress
// state, the search console, MPP reconciliation, backups, the refund
// backfills and list, sale repeats, the dataset snapshot, well-known
// documents, quote probes, seller load, successions and outbound
// destinations.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every limiter and environment read happens, in the same order as before.
// The moved lines keep their indentation, so every handler keeps its source
// text; scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import { pushAll } from "../spread-safe.js";
import { META_DESCRIPTION_MAX, META_TITLE_MAX, clampedTitles, cutDescriptions } from "../seo-meta.js";
import { NETWORKS as PAY_NETWORKS, facilitatorSupportReport, lateSettleBookForOperator, parseNetworkPremiums, svmSplitStatus } from "../payments.js";
import { acknowledgeBuyerTrend } from "../upstream-buyer-status.js";
import { activeJobs } from "../active-jobs.js";
import { backfillBrokenPackRefunds, backfillNamedSales } from "../refund-backfill.js";
import { backupPlan, backupStatus, runBackup } from "../backup.js";
import { brokenListingsSummary, indexMemoryFigures, listSuccessions, quoteProbeStatsSnapshot, revokeSuccession, warmRoutableSellerSummaries } from "../x402-index.js";
import { containedTurnsSummary } from "../contained-turn.js";
import { pageRenderCache } from "../page-render-cache.js";
import { correctServerLedger, summaryOf as saleRepeatsSummary, SALES_LOCK_BUSY } from "../sale-repeats-correction.js";
import { createMppReconciler, fetchTransfersFromFeed, fetchTransfersFromRpc } from "../mpp-reconcile.js";
import { mppSessionSettlements, SESSION_ESCROW } from "../mpp-sessions.js";
import { createSearchData } from "../search-data.js";
import { datasetRecorded, datasetStatus, runDatasetSnapshot } from "../dataset-snapshot.js";
import { decideIndexExportHandler } from "../decide/index-export.js";
import { egressReport } from "../egress-meter.js";
import { egressRefusalCounts } from "../egress-refusal-log.js";
import express from "express";
import { firstCallAllowanceStatus } from "../first-call-allowance.js";
import { firstPaidSaleAfterAsync, mppLedgerRows, salesByTx, salesLedgerFilePath } from "../sales-ledger.js";
import { saleSettledUsdFor, chargeSettledUsdFor } from "../refund-settled-amount.js";
import { hangupForgivenessStatus } from "../hangup-forgiveness.js";
import { heapSamplingReport } from "../boot-profile.js";
import { processMemoryRead } from "../process-memory.js";
import { powReplayStatus } from "../pow.js";
import { inFlightCount, responseCounts, routeTimings } from "../request-timing.js";
import { isGatewayWire } from "../gateway-wire.js";
import { isOwnCreditsKey } from "../own-sales.js";
import { listRefunds, refundTotals, refundsCreatedBetween, crawlRemainderBaseStatus, unreadShareUsdOf } from "../refund-ledger.js";
import { listWellKnown, registerWellKnown, removeWellKnown } from "../well-known-store.js";
import { longStallVerdict, loopLagStatus, recentStalls, resetLoopLag, stallAlarmMsFromEnv, stallsInWindow, bootStallsInWindow, stallVerdict, stallWarnMs } from "../loop-lag.js";
import { memoryStoreFigures } from "../memory-stores.js";
import { newStripeClient } from "../stripe-api-version.js";
import { operatorRoutesOf } from "../operator-routes.js";
import { operatorSearchPage } from "../operator-search.js";
import { outboundDestinationStore } from "../outbound-destinations.js";
import { paidPhaseSummary } from "../paid-phase-timing.js";
import { priceUsdOf } from "../price-usd.js";
import { publicNetworks } from "../public-networks.js";
import { quoteWarmerStatus } from "../tools/databento.js";
import { receiptStoreCounts } from "../receipt-store.js";
import { largeAnswerCounts } from "../idempotency-large.js";
import { svmStructureStatus } from "../svm-structure-check.js";
import { svmBlockhashLifeStatus } from "../svm-blockhash-life.js";
import { offerSigningCounts } from "../offer-signing.js";
import { recentSlowPaidCalls, slowPaidMsFromEnv, slowPaidVerdict } from "../slow-paid-calls.js";
import { redactSecrets } from "../tools/redact.js";
import { reputationStatus } from "../seller-reputation.js";
import { resetShedCounters, shedStatus, shedVerdict } from "../load-shed.js";
import { sellerRouteRefusedRecently as routeRefusedNow } from "../x402-buyer.js";
import { routerPoolStatus } from "../router-pool.js";
import { sellerLoad, sellerLoadStatus } from "../seller-load.js";
import { stateQueryStats } from "../state-db.js";
import { tempoDataKey } from "../tempo-transfers.js";
import { tempoDiscoveryInfo, tempoSelfRecipient } from "../mpp-tempo.js";
import { tempoRpc } from "../tempo-buyer.js";
import { upstreamKeyStatus } from "../upstream-key.js";
import { verifyInboundPayment } from "../payment-verify.js";
import { checkLateBindings } from "../bind-late.js";

export function registerOperatorOps(app, ctx) {
const { BASE_URL, CATALOG, DISCOVERY_SNAPSHOTS, QUOTE_TRUST, TRAFFIC, UNPAID_BUDGET, WALLET_ADDRESS, discoveryGateStatus, isOwnWallet, operatorAuthed, operatorHeavyLimited, operatorLedgerLimited, operatorNotFound, surfaceMemo, withDispatchFields } = ctx;
// Declared below the call in src/server.js; bound by bindLate() before the
// server listens, and read only by request handlers.
let chainSellerViewMemo, datasetSources, discoveryCpuBudget;
// @inline-begin
app.get("/__operator/traffic.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  // In-memory rollups (hashed ips, hashed payers, top-N per class) - cheap read.
  // unpaidQuoteBudget: counts only (clients seen this hour, throttled since boot), never an address.
  res.set("Cache-Control", "no-store").json({
    ...TRAFFIC.report({ days: Math.min(14, parseInt(req.query.days, 10) || 2), top: Math.min(100, parseInt(req.query.top, 10) || 15) }),
    unpaidQuoteBudget: UNPAID_BUDGET ? UNPAID_BUDGET.stats() : { budget: 0 },
    // Bucketed counts of addresses trusted after a paid call, never an address.
    paidQuoteTrust: QUOTE_TRUST.stats(),
    // AI agents and crawlers (src/ai-agents.js): the daily trend, per agent and
    // the pages they read most, over ?aiDays= days (default 30). Operator only.
    aiTraffic: TRAFFIC.aiReport({ days: Math.min(90, Math.max(1, parseInt(req.query.aiDays, 10) || 30)), top: Math.min(100, parseInt(req.query.top, 10) || 20) }),
  });
});
// Serving health for the heartbeat: one verdict plus the counts behind it,
// counts only. "degraded" when the event loop is lagging or stalling, paid
// calls or the whole server are answering 5xx, or the shared load-shed gate
// is refusing traffic (lag or in-flight). `reasons` holds only words that
// degrade; `info` holds words that do not, such as free-shedding (discovery
// or seller-view requests refused by their own bounds while serving is fine).
const SERVING = {
  loopP99Ms: Number(process.env.ALERT_LOOP_P99_MS) || 250,
  stalls1h: Number(process.env.ALERT_STALLS_PER_HOUR) || 6,
  paidErrorRate: Number(process.env.ALERT_PAID_ERROR_RATE) || 0.05,
  paidMin: 20,
  s5xxRate: Number(process.env.ALERT_5XX_RATE) || 0.05,
  totalMin: 100,
  shed1h: Number(process.env.ALERT_SHED_PER_HOUR) || 200,
  // One stall at least this long in the last hour degrades on its own
  // ("stall"), whatever the count; ALERT_STALL_MS=off disables it (0 here).
  stallMs: stallAlarmMsFromEnv(process.env.ALERT_STALL_MS),
  // One paid call whose handler ran this long in the last hour degrades
  // ("slow-paid"); a route declared slow is held to its own run budget
  // instead (src/slow-paid-calls.js). ALERT_SLOW_PAID_MS=off disables it.
  slowPaidMs: slowPaidMsFromEnv(process.env.ALERT_SLOW_PAID_MS),
};
function servingHealth() {
  const loop = loopLagStatus();
  const stalls = stallsInWindow(3600_000);
  const counts = responseCounts(60);
  const shed = shedStatus();
  const reasons = [];
  if ((loop.lastMinute?.p99 ?? 0) > SERVING.loopP99Ms) reasons.push("loop-p99");
  if (stalls.count > SERVING.stalls1h) reasons.push("stalls");
  // The routes and jobs named by the long stalls: names only, never a value.
  const longStall = longStallVerdict(SERVING.stallMs, 3600_000);
  if (longStall.degraded) reasons.push("stall");
  // The names and cause read from every stall the "stalls" reason counts (a
  // block of LOOP_LAG_WARN_MS or more), not only those of ALERT_STALL_MS: an
  // hour of one-second stalls named nothing when no single one reached five.
  const counted = stallVerdict(stallWarnMs(), 3600_000);
  // Paid calls whose handler ran past its bound while the loop may have been
  // fine: slugs only, never a payer or an amount.
  const slowPaid = slowPaidVerdict(3600_000, Date.now(), SERVING.slowPaidMs);
  if (slowPaid.degraded) reasons.push("slow-paid");
  if (counts.paid >= SERVING.paidMin && counts.paid5xx / counts.paid > SERVING.paidErrorRate) reasons.push("paid-errors");
  if (counts.total >= SERVING.totalMin && counts.s5xx / counts.total > SERVING.s5xxRate) reasons.push("5xx");
  const shedWords = shedVerdict(shed, SERVING.shed1h);
  pushAll(reasons, shedWords.reasons);
  const paidRoutes = routeTimings({ top: 200, minSamples: 5 }).filter((r) => Object.prototype.hasOwnProperty.call(CATALOG, r.route)).sort((a, b) => b.count - a.count).slice(0, 10)
    .map((r) => ({ route: r.route, count: r.count, p95Ms: r.totalMs.p95, computeP95Ms: r.computeMs.p95 }));
  return { status: reasons.length ? "degraded" : "ok", reasons, info: shedWords.info, thresholds: SERVING, loop: { p99LastMinuteMs: loop.lastMinute?.p99 ?? null, maxLastMinuteMs: loop.lastMinute?.max ?? null, stalls1h: stalls.count, maxStall1hMs: stalls.maxMs, bootStalls1h: bootStallsInWindow(3600_000) }, responses1h: counts, shed, paidRoutes, stallCulprits: counted.culprits, stallCause: counted.cause, stallCauses: counted.causes, longStallCause: longStall.cause, slowPaid, recentStalls: recentStalls(), recentSlowPaid: recentSlowPaidCalls() };
}
// The shed counter is cumulative since boot; reset hourly so "shed in the last
// hour" means that.
setInterval(() => { try { resetShedCounters(); } catch { /* best-effort */ } }, 3600_000).unref();
app.get("/__operator/serving-health.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  // powReplay: how proof-of-work redemptions were decided (src/pow.js): the
  // shared table's atomic claims won, refused and unanswered, the unanswered
  // ones refused instead of served, second servings, and the claim's wait.
  res.set("Cache-Control", "no-store").json({ ...servingHealth(), powReplay: powReplayStatus() });
});
// Counts-only latency and event-loop read: per-route p50/p95/p99 split into
// our compute and upstream wait, the last minute's event-loop percentiles,
// stall totals and in-flight count.
// Titles the meta clamp shortened since boot (src/seo-meta.js): a served
// page whose source title ran past the bar. scripts/test-title-clamp.js reads
// it after rendering every sitemap page and fails on any entry.
// Every route registered under /__operator, read from the router
// (src/operator-routes.js).
app.get("/__operator/routes.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store").json(operatorRoutesOf(app));
});
app.get("/__operator/seo-meta.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store").json({ titleMax: META_TITLE_MAX, clampedTitles: [...clampedTitles].map(([source, served]) => ({ source, served })), descriptionMax: META_DESCRIPTION_MAX, cutDescriptions: [...cutDescriptions].map(([source, served]) => ({ source, served })) });
});
app.get("/__operator/perf.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  // ?reset=1 clears the stall high-water mark first (the load test reads a fresh one per scenario).
  if (req.query.reset === "1") resetLoopLag();
  res.set("Cache-Control", "no-store").json({ stateQueries: stateQueryStats(), loop: loopLagStatus(), recentStalls: recentStalls(), activeJobs: activeJobs(), inFlight: inFlightCount(), shed: shedStatus(), chainSellerViews: chainSellerViewMemo.stats(), pageRenders: pageRenderCache.stats(), routerPool: routerPoolStatus(), discoveryCpuSpentMs: discoveryCpuBudget.spent(), discovery: discoveryGateStatus(), discoverySnapshots: DISCOVERY_SNAPSHOTS.status(), paidPhases: paidPhaseSummary(), slowPaid: { verdict: slowPaidVerdict(3600_000, Date.now(), SERVING.slowPaidMs), recent: recentSlowPaidCalls() }, stockQuoteWarmer: quoteWarmerStatus(), containedTurns: containedTurnsSummary(), brokenListings: brokenListingsSummary(),
    // Counts and labels only: the signed-receipt store's backend and its
    // stored, skipped, failed and dropped counts; the reputation pass's state;
    // the Solana facilitator split's health (null when it is not configured);
    // the Solana structure check's mode and counts;
    // the offer signer's cache hits, signatures, skips, failures
    // and cache size (counts only, never a key); the large-answer replay
    // store's kept, read, refused, busy and missing counts and its bytes.
    receiptStore: receiptStoreCounts(), largeAnswers: largeAnswerCounts(), reputation: reputationStatus(), solanaFacilitatorSplit: svmSplitStatus(), svmStructure: svmStructureStatus(), svmBlockhashLife: svmBlockhashLifeStatus(), offerSigning: offerSigningCounts(),
    routes: routeTimings({ top: Math.min(200, parseInt(req.query.top, 10) || 40), minSamples: Math.max(1, parseInt(req.query.min, 10) || 5) }) });
});
// One short CPU-profile window on demand (stall attribution without the
// per-minute cost of continuous profiling). Answers the longest busy run:
// function names and file lines only.
// Heap by V8 space plus what the index holds, counts only: sizes the next
// memory change from production instead of a fixture.
app.get("/__operator/heap.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const v8 = await import("node:v8");
  const mb = (n) => Math.round(n / 1048576);
  // ?gc=1 collects first when the process runs with --expose-gc (a test's
  // heap reading); without the flag it is ignored.
  if (req.query.gc === "1" && typeof globalThis.gc === "function") globalThis.gc();
  const mem = process.memoryUsage();
  // Every registered store, largest first, sampled and inside a time budget
  // (src/memory-stores.js); a store past the budget reads `skipped`.
  const storeRead = memoryStoreFigures({ budgetMs: 40 });
  res.set("Cache-Control", "no-store").json({
    heapUsedMb: mb(mem.heapUsed), heapTotalMb: mb(mem.heapTotal), rssMb: mb(mem.rss), externalMb: mb(mem.external), arrayBuffersMb: mb(mem.arrayBuffers),
    spaces: v8.getHeapSpaceStatistics().map((sp) => ({ space: sp.space_name, usedMb: mb(sp.space_used_size), sizeMb: mb(sp.space_size) })),
    stores: storeRead.stores,
    storesReadMs: storeRead.readMs,
    storesSkipped: storeRead.skipped,
    index: indexMemoryFigures({ sampleBytes: true }),
    // Page and API bodies held between rebuilds: a string by its length, an
    // array by its row count (never serialized here, some hold 200k rows).
    surfaceMemo: [...surfaceMemo].map(([key, hit]) => {
      const v = hit?.value;
      return { key, ...(typeof v === "string" ? { mb: Math.round((v.length / 1048576) * 10) / 10 } : Array.isArray(v) ? { rows: v.length } : { type: typeof v }), ageS: Math.round((Date.now() - (hit?.at || 0)) / 1000) };
    }),
  });
});
// Where the process's memory sits, counts only (src/process-memory.js): the
// process and V8 figures, every registered store's entry count, the pool
// workers' heaps and child processes' RSS. One step per store, no heap walk,
// sampler or snapshot, so it is safe to read on production after a deploy.
app.get("/__operator/memory.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  try {
    const out = await processMemoryRead({ extra: () => ({ index: indexMemoryFigures() }) });
    res.set("Cache-Control", "private, no-store").json(out);
  } catch (e) {
    res.status(500).set("Cache-Control", "private, no-store").json({ error: "memory read failed", detail: redactSecrets(String(e?.message || e)).slice(0, 120) });
  }
});
// Which code allocated the live heap (HEAP_SAMPLING=on; src/boot-profile.js):
// function names, file lines and megabytes only.
app.get("/__operator/heap-sampling.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  try { res.set("Cache-Control", "no-store").json(await heapSamplingReport({ top: Math.max(1, Math.min(100, parseInt(req.query.top, 10) || 40)) })); }
  catch (e) { res.status(500).json({ error: "heap sampling read failed", detail: redactSecrets(String(e?.message || e)).slice(0, 120) }); }
});
app.post("/__operator/stall-profile", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  try {
    const { profileOnce } = await import("../stall-profiler.js");
    const out = await profileOnce({ seconds: req.query.seconds });
    res.set("Cache-Control", "no-store").status(out.busy ? 409 : 200).json(out);
  } catch (e) {
    res.status(500).json({ error: "profile failed", detail: redactSecrets(String(e?.message || e)).slice(0, 120) });
  }
});
// Unified tool index for the decide service (src/decide/index-export.js):
// internal, token-gated, 404 without DECIDE_INTERNAL_TOKEN.
app.get("/__internal/decide/tools.ndjson", decideIndexExportHandler({
  getCatalog: () => CATALOG,
  baseUrl: BASE_URL,
  getNetworks: () => publicNetworks().map((n) => PAY_NETWORKS[n]).filter(Boolean),
  // The first outside row's verdict reads the seller summaries (and the alias
  // walk under them); after a crawl both are stale, so they are rebuilt here
  // in slices instead of in that row's turn.
  prepare: () => warmRoutableSellerSummaries(),
  // Execute pays outside steps on Base through route-execute-pro, so a row is
  // executable only when the router's Base verdict for it is eligible now.
  remoteExecutable: (t) => {
    const priceUsd = priceUsdOf(t?.price);
    // A route the router has benched for refusing our payment is not one a
    // run can pay right now (the resolver skips it), so plans do not lean on
    // it while the bench lasts (2026-10-01 prod checks: steps failed on
    // sellers that had just refused).
    const url = t?.url || t?.endpoint;
    if (url && routeRefusedNow(url, "base")) return false;
    return withDispatchFields({ ...t, priceUsd }, { rowLevel: true }).routerDispatchByChain?.base?.eligible === true;
  },
}));
// Calls made with a buyer's own upstream key are left out of the egress count
// (they are the buyer's calls): their outcomes per tool since boot are here.
// No key, payer or address (src/upstream-key.js).
app.get("/__operator/upstream-key.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store").json(upstreamKeyStatus());
});
app.get("/__operator/egress.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  // Cheap read of an in-memory counter - no upstream, so no heavy-route limiter.
  // `refusals`: destinations the address guard refused since boot, per class
  // (src/egress-refusal-log.js).
  res.set("Cache-Control", "no-store").json({ ...egressReport({ top: Math.min(200, parseInt(req.query.top, 10) || 60) }), refusals: egressRefusalCounts() });
});
// Offsite-backup status + inventory: what /data holds, what the last run
// did, held files, stored bytes. Read is local (fs stat only) - no heavy
// limiter; auth bound is operatorAuthed's own attempt limiter.
// Operator diagnostic: what each configured facilitator client ADVERTISES
// (getSupported kinds -> exact networks). Settles the "is CDP now settling
// Polygon/Arbitrum/Solana for us?" question without guessing from labels.
app.get("/__operator/facilitators.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res); // same shape as the other operator routes (no oracle)
  try {
    const facilitators = await facilitatorSupportReport();
    // First client advertising a network is the one @x402 tries first for it.
    const firstFor = {};
    for (const f of facilitators) for (const n of (f.networks || [])) if (!firstFor[n]) firstFor[n] = f.label;
    res.json({ generatedAt: new Date().toISOString(), facilitators, firstTriedFor: firstFor });
  } catch (e) {
    res.status(500).json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) });
  }
});
// Search-engine data (GSC + Bing). Operator only; no-op without credentials.
const searchData = createSearchData();
app.get("/__operator/search.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  searchData.summary().then(
    (r) => res.set("Cache-Control", "no-store").json(r),
    (e) => res.status(500).json({ error: redactSecrets(String(e.message)).slice(0, 200) })
  );
});
app.get("/__operator/search", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  searchData.summary().then(
    (r) => res.set("Cache-Control", "no-store").type("html").send(operatorSearchPage(BASE_URL, r)),
    (e) => res.status(500).type("html").send(`<p>${redactSecrets(String(e.message)).slice(0, 200).replace(/[<>&]/g, "")}</p>`)
  );
});
app.post("/__operator/search/run", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  searchData.runOnce().then((r) => res.json(r), (e) => res.status(500).json({ error: redactSecrets(String(e.message)) }));
});
app.post("/__operator/search/inspect", express.json({ limit: "32kb" }), (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  const urls = Array.isArray(req.body?.urls) ? req.body.urls : [];
  searchData.inspectUrls(urls).then((r) => res.json(r), (e) => res.status(500).json({ error: redactSecrets(String(e.message)) }));
});
app.post("/__operator/search/sitemaps/submit", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  searchData.submitSitemaps().then((r) => res.json(r), (e) => res.status(500).json({ error: redactSecrets(String(e.message)) }));
});
// Daily MPP reconciliation: chain transfers to our Tempo recipient vs the
// sales ledger vs the refund ledger, plus the MPP evm leg and Stripe SPT rows
// (read-only). Every source is injected here; the module is a leaf.
const MPP_EVM_VERIFY = {
  "eip155:8453": { asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", rpc: () => process.env.AGENT402_BASE_RPC || "https://mainnet.base.org" },
  "eip155:42220": { asset: (process.env.CELO_USDC_ADDRESS || "0xcebA9300f2b948710d2653dD7B07f33A8B32118C").trim(), rpc: () => "https://forno.celo.org" },
};
// Reasons that mean "we could not look", not "the chain disagrees".
const MPP_EVM_UNCHECKABLE = /could not read|no RPC|no token address|no EVM payTo|payer is not an EVM|no usable transaction hash|no live payTo/i;
let _stripeForReconcile = null;
const mppReconciler = createMppReconciler({
  ledgerRows: (since, until) => mppLedgerRows(since, until),
  refunds: (since, until) => refundsCreatedBetween(since, until),
  recipients: () => [tempoSelfRecipient()].filter(Boolean),
  currencies: () => tempoDiscoveryInfo()?.currencies || [],
  premiumUsd: () => (parseNetworkPremiums().get("eip155:4217") || 0) / 1e6,
  isOwnWallet,
  // The MPP session wire's settlements (src/mpp-sessions.js; null while off).
  sessionSettlements: (since, until) => mppSessionSettlements(since, until),
  sessionEscrow: SESSION_ESCROW,
  fetchTransfers: async ({ recipients, fromMs, toMs }) => {
    const rpcRead = () => fetchTransfersFromRpc({ rpcFn: (m, p) => tempoRpc(m, p, { timeoutMs: 20_000 }), recipients, fromMs, toMs });
    if (!tempoDataKey() || String(process.env.MPP_LB_SOURCE || "").toLowerCase() === "rpc") return rpcRead();
    const feed = await fetchTransfersFromFeed({ apiKey: tempoDataKey(), recipients, fromMs, toMs });
    if (feed.complete) return feed;
    console.warn(`[mpp-reconcile] transfer feed read incomplete (${feed.error}) - falling back to the RPC scan`);
    return rpcRead();
  },
  verifyEvm: async (row) => {
    const cfg = MPP_EVM_VERIFY[String(row.network || "")];
    if (!cfg) return { checked: false };
    const v = await verifyInboundPayment({
      network: row.network, payer: row.payer, amountUsd: row.priceUsd, tx: row.tx, createdAt: row.ts,
      acceptsFor: () => ({ asset: cfg.asset, payTo: WALLET_ADDRESS }),
      payToSetFor: () => [WALLET_ADDRESS, process.env.X402_UPSTREAM_BUYER_ADDRESS].filter(Boolean),
      rpcFor: () => cfg.rpc(),
    });
    if (v.verified) return { checked: true, verified: true };
    return MPP_EVM_UNCHECKABLE.test(String(v.reason || "")) ? { checked: false } : { checked: true, verified: false, reason: v.reason };
  },
  stripeLookup: (process.env.STRIPE_SECRET_KEY || "").trim() ? async (pi) => {
    if (!/^pi_[A-Za-z0-9]+$/.test(String(pi))) return { error: true };
    _stripeForReconcile ||= newStripeClient(process.env.STRIPE_SECRET_KEY.trim());
    const r = await _stripeForReconcile.paymentIntents.retrieve(pi);
    return { status: r.status, amountCents: r.amount_received ?? r.amount };
  } : null,
});
app.get("/__operator/mpp-reconcile.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store").json({ status: await mppReconciler.status({ full: true }).catch(() => null), ...mppReconciler.detail() });
});
// Manual run: reads the chain (feed or RPC) and optionally Stripe, so it takes
// the heavy limiter. ?day=YYYY-MM-DD reconciles that day instead of yesterday.
app.post("/__operator/mpp-reconcile/run", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.day || "")) ? String(req.query.day) : null;
  mppReconciler.runOnce({ day }).then((r) => res.json(r), (e) => res.status(500).json({ error: redactSecrets(String(e.message)).slice(0, 200) }));
});
// Mark ONE reconciliation item as explained ({tx, note}) or lift the mark
// ({tx, action:"restore"}). Writes only the explanations document, then
// re-runs the affected days (a chain read, so the heavy limiter). The note is
// stored as given and only ever served as JSON.
app.post("/__operator/mpp-reconcile/explain", express.json(), (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  const b = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  mppReconciler.explain({ tx: b.tx, note: b.note, action: b.action === undefined ? "explain" : b.action }).then(
    (r) => res.set("Cache-Control", "no-store").json(r),
    (e) => res.status(Number.isInteger(e?.statusCode) ? e.statusCode : 500).set("Cache-Control", "no-store").json({ error: redactSecrets(String(e?.message || e)).slice(0, 300) }),
  );
});
app.get("/__operator/backup.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store").json({ status: backupStatus(), plan: backupPlan() });
});
// Manual backup run - fans out to the bucket (third-party writes), so it
// takes the heavy-route limiter like the other upstream-reaching
// diagnostics. Fire-and-report: the run can take minutes on a cold day.
// Mint refund debts for buyers the charged-failure detector could not see: it
// mints only on a NON-200, and the packs that shipped broken all answered 200
// with an empty envelope. RECORDS ONLY - this sends nothing, and refund-run.js
// remains the sole payer (dry-run by default, capped, and it re-derives the
// inbound payment from the chain before every send). Dry by default here too:
// ?write=1 is what actually mints.
app.post("/__operator/refunds/backfill", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  try {
    res.json(await backfillBrokenPackRefunds({ write: String(req.query.write || "") === "1" }));
  } catch (e) {
    res.status(500).json({ error: redactSecrets(String(e.message)) });
  }
});
// Record refund debts for sales the operator names by settle transaction
// (src/refund-backfill.js backfillNamedSales): body {"txs":[...],"note":"why"},
// at most 100 values. Each tx must match exactly one external sale; the debt's
// payer, network, slug and price are that ledger row's, and any such field in
// the body is never read. RECORDS ONLY (refund-run.js stays the sole payer),
// dry unless ?write=1, idempotent on the settle tx.
// The body is the global JSON parser's (100kb).
app.post("/__operator/refunds/backfill-sales", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  res.set("Cache-Control", "private, no-store");
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    res.json(await backfillNamedSales({ txs: body.txs, note: body.note, write: String(req.query.write || "") === "1" }));
  } catch (e) {
    res.status(e?.statusCode === 400 ? 400 : 500).json({ error: redactSecrets(String(e?.message || e)).slice(0, 300) });
  }
});
// Sales rows that repeat a Solana settlement (src/sale-repeats.js): the dry
// run and the correction of scripts/sale-repeats.js, run against this
// server's own ledger (src/sale-repeats-correction.js, the same code). The
// answer is counts, dates and tools, never a payer or a settlement id. The
// correction runs only when `expect` equals the repeat-row count a dry run
// reads now, in one transaction under a lease; a second one moves nothing.
const saleRepeatsError = (res, e) => res.status(500).json({ error: redactSecrets(String(e?.message || e)).slice(0, 300) });
app.get("/__operator/sale-repeats.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  res.set("Cache-Control", "private, no-store");
  try {
    const r = await correctServerLedger({ filePath: salesLedgerFilePath });
    res.json({ dryRun: true, ...saleRepeatsSummary(r.plan), apply: { method: "POST", path: "/__operator/sale-repeats/apply", body: { expect: r.plan.rows } } });
  } catch (e) { saleRepeatsError(res, e); }
});
app.post("/__operator/sale-repeats/apply", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  res.set("Cache-Control", "private, no-store");
  const expect = req.body && typeof req.body === "object" ? req.body.expect : undefined;
  if (!Number.isInteger(expect) || expect < 0) return res.status(400).json({ error: "expect must be the repeat-row count the dry run answered (an integer)" });
  try {
    const r = await correctServerLedger({ filePath: salesLedgerFilePath, apply: true, expect });
    if (r.busy) return res.status(409).json({ error: r.busy === SALES_LOCK_BUSY ? "the sales table was busy and nothing was moved; send the correction again" : "a correction is already running", reason: r.busy });
    const summary = saleRepeatsSummary(r.plan);
    if (r.refused) return res.status(409).json({ error: `expect ${expect} but the ledger holds ${r.plan.rows} repeat row(s); read the dry run again`, applied: false, ...summary });
    res.json({ applied: true, moved: r.moved, ...summary, note: "a running server leaves the moved rows out of its own figures already; its in-memory copy drops them at its next restart, and they stay out after it (a boot never copies a moved row back from the ledger file)" });
  } catch (e) { saleRepeatsError(res, e); }
});
app.get("/__operator/dataset.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  // `status` is this process's memory and is wiped by every deploy; `recorded`
  // asks the bucket, which is the actual record. A health check must read the
  // second or it reports an outage after every deploy.
  datasetRecorded().then(
    (recorded) => res.set("Cache-Control", "no-store").json({ status: datasetStatus(), recorded }),
    (e) => res.set("Cache-Control", "no-store").json({ status: datasetStatus(), recorded: { error: redactSecrets(String(e.message)) } })
  );
});
// Write today's ecosystem snapshot by hand. Immutable: a day already recorded
// is skipped unless ?force=1, which is for repairing a run that half-failed
// and is recorded in that day's manifest.
app.post("/__operator/dataset/run", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  runDatasetSnapshot({
    ...datasetSources(),
    ...(String(req.query.day || "").match(/^\d{4}-\d{2}-\d{2}$/) ? { day: req.query.day } : {}),
    force: String(req.query.force || "") === "1",
  }).then(
    (r) => res.json(r),
    (e) => res.status(500).json({ error: redactSecrets(String(e.message)) })
  );
});
// "That fall was mine": re-baselines the Base spending wallet's high-water
// mark to its current balance and records when (src/upstream-buyer-status.js),
// so upstreamBuyer.trend reads ok on the next read and stays ok across a
// restart. Header token only. 503 when the state store did not take it (the
// process copy is re-baselined; send it again).
app.post("/__operator/upstream-buyer/acknowledge", async (req, res) => {
  if (!operatorAuthed(req, { headerOnly: true })) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  try {
    const r = await acknowledgeBuyerTrend();
    if (!r.configured) return res.status(409).json({ error: "no upstream buyer wallet is configured", status: r.status });
    res.status(r.stored === false ? 503 : 200).json(r);
  } catch (e) {
    res.status(500).json({ error: redactSecrets(String(e?.message || e)) });
  }
});
app.post("/__operator/backup/run", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  runBackup().then(
    (r) => res.json(r),
    (e) => res.status(500).json({ error: redactSecrets(String(e.message)) })
  );
});
// Publish/remove a /.well-known verification document at runtime. Local
// memory only (no upstream fan-out), so operatorAuthed's own per-IP
// wrong-credential limiter is the request-rate bound here; the store
// enforces path shape, byte cap, entry cap, and TTL.
app.post("/__operator/well-known", express.json({ limit: "32kb" }), (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const { path, body, contentType, remove } = req.body || {};
  try {
    if (remove === true) return res.json({ removed: removeWellKnown(String(path || "")), entries: listWellKnown() });
    const r = registerWellKnown(path, body, contentType || undefined);
    res.json({ ok: true, ...r, servedAt: `/.well-known/${r.path}`, entries: listWellKnown() });
  } catch (e) {
    res.status(e.statusCode || 500).json({ error: redactSecrets(e?.message) });
  }
});
// The refund ledger - who is owed money for a charged-but-failed call, and
// what happened to each debt. Local sqlite reads/writes only (no upstream),
// so no heavy-route limiter. Writes require the outbound tx (paid) or a note
// (void): repayment needs evidence, and a silent write-off is exactly what
// the ledger exists to prevent. The refund EXECUTOR (refund.yml -> scripts/
// refund-run.js) is the only thing that sends money, from its own keys in
// Actions secrets - this server never holds a spending key.
app.get("/__operator/refunds.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  // The real brute-force bound is operatorAuthed's own per-IP attempt limiter,
  // which charges budget only on a WRONG credential - CodeQL cannot see it
  // because it matches recognised middleware, not hand-rolled limiters
  // (js/missing-rate-limiting #84/#85). Added anyway rather than dismissed:
  // these are the money path's read and write, and a second bound on the
  // authorization check of a route that can void a debt is cheap.
  if (operatorLedgerLimited(req, res)) return;
  // "sending" must be listable: a row stranded mid-send is exactly what a human
  // has to resolve, and omitting it meant ?status=sending silently returned the
  // OWED list - the stuck rows were invisible except by paging status=all.
  const status = ["owed", "sending", "paid", "void", "blocked", "remitted", "unclaimed", "all"].includes(String(req.query.status)) ? String(req.query.status) : "owed";
  res.set("Cache-Control", "no-store").json({
    totals: refundTotals(),
    status,
    // A Circle Gateway batched debt names how it is proven: by Gateway's
    // transfer record when the row holds Gateway's transfer id (refund-run
    // holds it until Gateway reports the transfer confirmed), and held by
    // name when it holds none (scripts/refund-run.js GATEWAY_NO_ID_HOLD).
    // A large-crawl remainder row names its base row's status (baseStatus):
    // refund-run pays it only once the base is paid.
    // Each row names what its payment settled (saleSettledUsd, from the sale
    // it booked, less an unread-share row of the same settlement;
    // src/refund-settled-amount.js), or null: refund-run repays that amount,
    // or the row's booked price when it is null. chargeSettledUsd is the whole
    // sale behind the row (a part included), which caps a CASHCAT repayment.
    // A row whose payer is one of our own wallets or our own credits key (a
    // test purchase of ours, the CI burner) says so (ownPayer: true): the
    // refund monitor leaves it out of its age alarm (scripts/refund-monitor.js).
    // Nothing else reads the mark: the row is owed and repaid as any other.
    refunds: listRefunds({ status, limit: Math.min(500, parseInt(req.query.limit, 10) || 200) }).map((r) => (isOwnWallet(r?.payer) || isOwnCreditsKey(r?.payer) ? { ...r, ownPayer: true } : r)).map((r) => { const b = crawlRemainderBaseStatus(r); return b === null ? r : { ...r, baseStatus: b }; }).map((r) => ({ ...r, saleSettledUsd: saleSettledUsdFor(r, salesByTx, { unreadUsdOf: unreadShareUsdOf }), chargeSettledUsd: chargeSettledUsdFor(r, salesByTx) })).map((r) => (isGatewayWire(r?.wire)
      ? { ...r, settlement: "offchain", proof: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(r.evidence || "")) ? "circle-gateway-transfer (repaid once Gateway reports it confirmed or completed)" : "held: no Gateway transfer id recorded - resolve by hand from Gateway's transfer history" }
      : r)),
    // How much of the hang-up forgiveness budget is in use: once it is spent,
    // an abandoned run is charged and appears above as owed with httpStatus 499.
    hangupForgiveness: hangupForgivenessStatus(),
    // First-call allowance grants (src/first-call-allowance.js): switch,
    // caps, today's grants and list-price USD, refusals by reason, and
    // returnedPayers (granted wallets that later paid; cached, operator only).
    firstCallAllowance: await firstCallAllowanceStatus({ returned: firstPaidSaleAfterAsync }).catch(() => null),
    // Settle failures that named a transaction, open until the chain says
    // whether it landed (src/late-settlements.js); a landed one becomes an
    // owed row above.
    unconfirmedSettlements: await lateSettleBookForOperator().then((b) => b.operatorView()).catch(() => null),
  });
});
// Self-serve seller conversion/churn (2026-08-16). first_seen: when the
// origin first registered via POST /api/index/register. last_routable_seen:
// last crawl cycle it answered a live probe (advances only while the seller
// stays up - a stalled value IS the churn signal). last_settled_seen: last
// cycle its leaderboard row showed a real settled payment (conversion, not
// just liveness) - null means it has never been observed settling.
// Successions, and the lever to undo one. Retirement hides a seller from every
// ranked listing and from the paid routing pool, so "wrong once, wrong forever"
// is not an acceptable failure mode: the seller's own undo is removing their
// marker (the crawler re-verifies and drops it), and this is the operator's for
// the case where that is not available - a domain that changed hands, or a
// claim that should never have been recorded.
app.get("/__operator/quote-probes.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store").json(quoteProbeStatsSnapshot());
});
// What our own requests cost sellers' hosting: the revisit back-off, the
// per-host daily budget and the Retry-After holds (src/seller-load.js).
// Counts only, never an origin or a host; with ?host=<hostname>, the requests
// we sent that host per component and minute over the last two days, to check
// a seller's timestamps against.
app.get("/__operator/seller-load.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const host = typeof req.query.host === "string" ? req.query.host.trim().toLowerCase().slice(0, 253) : "";
  if (host) return res.set("Cache-Control", "no-store").json(await sellerLoad.requestLog(host).catch((e) => ({ host, error: redactSecrets(e?.message || String(e)).slice(0, 120) })));
  res.set("Cache-Control", "no-store").json(sellerLoadStatus());
});
app.get("/__operator/successions.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const rows = listSuccessions();
  res.set("Cache-Control", "no-store").json({ total: rows.length, successions: rows });
});
app.post("/__operator/successions/revoke", express.json(), (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const from = String(req.body?.from || "").trim();
  if (!from) return res.status(400).json({ error: 'pass {"from":"<the retired origin>"}' });
  const revoked = revokeSuccession(from);
  res.set("Cache-Control", "no-store").json({ revoked, from, note: revoked ? "the origin is listed again from the next read" : "no succession was recorded for that origin" });
});
// Every recipient our spending wallets paid for the first time inside the
// window, newest first, then the earlier ones (src/outbound-destinations.js).
// The addresses live here and nowhere public; /api/gateway-status carries the
// word. ?limit= caps the rows (default 100, at most 5000).
app.get("/__operator/outbound-destinations.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  const body = await outboundDestinationStore().list({ limit: parseInt(req.query.limit, 10) || 100 }).catch(() => null);
  if (!body) return res.status(503).json({ error: "the destination store could not be read" });
  res.set("Cache-Control", "no-store").json(body);
});
// @inline-end
return { searchData, mppReconciler, bindLate(late) { ({ chainSellerViewMemo, datasetSources, discoveryCpuBudget } = checkLateBindings("operatorOps", { chainSellerViewMemo: ["stats"], datasetSources: "function", discoveryCpuBudget: ["spent"] }, late)); } };
}
