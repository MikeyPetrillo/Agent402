// Operator money reads: settlement reconciliation, itemized sales (by tool and
// by wallet), cohorts, returning buyers, the funnel, the weekly scoreboard,
// MPP agents, seller verification, evidence watch, North Carolina sales tax,
// router delivery and the margin view.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import express from "express";
import { childSafetyOperatorView, holdChildSafetyEvent, markChildSafetyEvent, recordChildSafetyEvent } from "../child-safety-events.js";
import { LOW_VOLUME_USD, evidenceWatchList } from "../evidence-watch.js";
import { firstCallAllowanceStatus } from "../first-call-allowance.js";
import { conversionBySource, noPaymentReasonsOf } from "../funnel-sources.js";
import { ARRIVALS as FUNNEL_ARRIVALS, emptyFunnelRow } from "../funnel.js";
import { getLeaderboardSnapshot } from "../leaderboard.js";
import { KEY_MATCH_WINDOW_MS, NC_TAXABLE_SLUGS, keyCreditsRowsFromHistory, monthBounds, ncTaxReport } from "../nc-sales-tax.js";
import { createOperatorResolver, payToOperatorOf } from "../payer-operators.js";
import { refundTotals } from "../refund-ledger.js";
import { FUNNEL_MAX_DAYS, badFeedback, externalDailyRevenue, externalSalesForSlugs, salesForBuyerCountries, feedbackByTool, firstPaidSaleAfterAsync, funnelLedgerAsync, mppAgentsThisWeek as mppAgentsThisWeekCount, mppAgentsWeekly, operatorSalesByOriginAsync, operatorSalesByToolAsync, operatorSalesByWalletAsync, operatorSalesRangeAsync, returningBuyersAsync, saleRepeatStats, salesCohorts, salesSummaryAsync, walletsByWeekAsync, scoreboardLedgerAsync } from "../sales-ledger.js";
import { composeScoreboard, summarizeOperators } from "../scoreboard.js";
import { recordSellerVerification, sellerVerificationStatus } from "../seller-verification.js";
import { reconcileSettlements } from "../settlement-reconcile.js";
import { getDailyUpstreamSpend } from "../stats.js";
import { newStripeClient } from "../stripe-api-version.js";
import { redactSecrets } from "../tools/redact.js";
import { VAT_COUNTRIES, VAT_STANDARD_RATES, quarterBounds, quarterOf, vatReport } from "../vat-report.js";
import { DELIVERY_FAIL_STRIKES_REQUIRED, deliveryFailTtlMsNow, sellerDeliveryMemoEntries } from "../x402-buyer.js";
import { allPayToOriginsAsync } from "../x402-index.js";

export function registerOperatorMoney(app, ctx) {
const { CATALOG, CATALOG_BY_SLUG_FOR_REFUSALS, FUNNEL, SOR_MIN_DISTINCT_PAYERS, SOR_MIN_SETTLED_TX, TRAFFIC, WALLET_ADDRESS, _credits, operatorAuthed, operatorNotFound, sharedPayToStore } = ctx;
// @inline-begin
// Token-gated ITEMIZED sales feed — per-call rows with payer + tx, the per-tool
// ranking, and repeat-buyer totals. Same posture as /__operator/wishes.json.
// Did the money we were told arrived actually arrive? Compares settlements
// recorded at serve time (with the tx the facilitator claimed) against
// transfers this node has seen on-chain. A facilitator reporting success for a
// payment that never lands is silent by construction — the buyer got their
// answer and nobody complains — so it needs a monitor, not a bug report.
// Operator-gated: it names our own revenue shortfall per rail.
app.get("/__operator/settlement-reconciliation.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store");
  try {
    const days = Math.min(Math.max(parseInt(req.query?.days, 10) || 7, 1), 60);
    res.json(await reconcileSettlements({ days }));
  } catch (err) {
    res.status(500).json({ error: redactSecrets(err?.message) });
  }
});
app.get("/__operator/sales.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store");
  try {
    // Feedback rides here because this is the page an operator already reads:
    // a bad verdict is a buyer reporting a fault and it must not need its own
    // habit to be seen. Counts for every tool, the actual complaints for the
    // bad ones (the words are operator-only and never published).
    // Distinct outside MPP agents this UTC week (partial week), a count only;
    // the series and method split live on /__operator/mpp-agents.json.
    let mppAgentsThisWeek = null;
    try { mppAgentsThisWeek = mppAgentsThisWeekCount(); } catch { /* count is optional */ }
    // The detailed summary walks the whole window: read across turns, never in line.
    const summary = await salesSummaryAsync({ detailed: true });
    // settlementRepeats: rows on the books that repeat an earlier row's
    // settlement (left out of every figure above) and the repeats the writer
    // refused since boot (src/sale-repeats.js). Operator only.
    res.json({ ...summary, mppAgentsThisWeek, settlementRepeats: saleRepeatStats(), feedback: { byTool: feedbackByTool({ days: 90 }), bad: badFeedback({ days: 30 }) } });
  } catch (err) {
    res.status(500).json({ error: redactSecrets(err?.message) });
  }
});

// Outside sales per tool over ?days= (default 30, at most 365, or "all"):
// every slug with a sale (no cap), its sales, revenue at what the buyer paid,
// distinct payers, last sale and category; ?q= filters on slug or category.
// Our own traffic is left out as on /__operator/sales.json; a private rail's
// sales count, with no row detail. Operator only.
app.get("/__operator/sales-by-tool.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  try {
    const q = typeof req.query?.q === "string" ? req.query.q : "";
    res.json(await operatorSalesByToolAsync({ days: req.query?.days, q, categoryOf: (slug) => CATALOG_BY_SLUG_FOR_REFUSALS().get(slug)?.category ?? null }));
  } catch (err) {
    res.status(err?.statusCode === 400 ? 400 : 500).json({ error: redactSecrets(err?.message) });
  }
});
// One payer's outside sales (?payer=, ?days=): per slug (count, revenue,
// first and last), per rail and network, and a daily count; without ?payer,
// the top ?limit= payers (default 20, at most 100) by sales with their top 3
// slugs. An EVM address matches in any case; any other address only exactly
// as written. Operator only.
app.get("/__operator/sales-by-wallet.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  try {
    const payer = typeof req.query?.payer === "string" && req.query.payer.trim() ? req.query.payer.trim().slice(0, 128) : null;
    res.json(await operatorSalesByWalletAsync({ payer, days: req.query?.days, limit: req.query?.limit }));
  } catch (err) {
    res.status(err?.statusCode === 400 ? 400 : 500).json({ error: redactSecrets(err?.message) });
  }
});

// Outside sales per buyer origin over ?days= (default 30, at most 365, or
// "all"): per origin, sales, distinct paying wallets, new wallets (no outside
// sale before the window) and revenue at what the buyer paid. "marketplace"
// and "aws" are read from the row's rail and "connector" from its stored path
// (src/sales-ledger.js originOfSaleRow); a direct-route sale reads the label
// src/buyer-origin.js stored (BUYER_ORIGIN_SOURCES), "direct" when none
// matched and "unrecorded" when none was kept. Counts only, no address.
// Operator only.
app.get("/__operator/sales-by-origin.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  try {
    res.json(await operatorSalesByOriginAsync({ days: req.query?.days }));
  } catch (err) {
    res.status(err?.statusCode === 400 ? 400 : 500).json({ error: redactSecrets(err?.message) });
  }
});

// Itemized sales in [from, to) with each row's settle tx (at most 31 days per
// call; ?payer= ?slug= ?network= ?internal= ?limit= ?cursor=), so a charge
// named by date and payer can be found and then booked by tx; ?groupByPayer=1
// (with ?count= and ?sumUsd=) answers per payer counts and sums instead.
// Reads only (src/sales-ledger.js operatorSalesRangeAsync). Operator only.
app.get("/__operator/sales-range.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  try {
    res.json(await operatorSalesRangeAsync(req.query || {}));
  } catch (err) {
    const code = err?.statusCode;
    res.status(code === 400 || code === 503 ? code : 500).json({ error: redactSecrets(err?.message) });
  }
});

// Sweep and burst cohorts with an organic daily series beside the unadjusted
// one (operator-only; see salesCohorts in sales-ledger.js). Public revenue
// figures are never adjusted by it. ?days= (max 30), ?toolsPerDay=, ?callsPerHour=.
app.get("/__operator/cohorts.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store");
  try {
    res.json(salesCohorts({ days: req.query.days, toolsPerDay: req.query.toolsPerDay, callsPerHour: req.query.callsPerHour }));
  } catch (err) {
    res.status(500).json({ error: redactSecrets(err?.message) });
  }
});

// The returning-buyer baseline (operator only, counts only: no wallet,
// address or hash in the answer): paid days per outside wallet over 30 and 60
// days and the day-1 to day-2 return rate, per rail and by week, for every
// outside wallet and without the sweep and burst cohort (returningBuyers in
// sales-ledger.js).
app.get("/__operator/returning-buyers.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store");
  try {
    res.json(await returningBuyersAsync());
  } catch (err) {
    res.status(500).json({ error: redactSecrets(err?.message) });
  }
});

// The paid-call funnel and the weekly figures (operator only, counts only:
// no wallet, address or hash in the answer). Two halves per UTC day and
// arrival path: `requests` from the funnel counters (src/funnel.js, on the
// traffic store's day rollups: probes, 402s served, attempts, settlements,
// refusal classes, callers that never came back) and `sales` from the sales
// ledger (outside sales, dollars and paying wallets). `week` holds the
// scoreboard figures the ledger can compute. ?days= (default 14, max 30).
// Read once a minute per window at most; the ledger half yields between pages.
let funnelCache = null; // { key, at, value }
const FUNNEL_CACHE_MS = 60_000;
async function funnelView(days) {
  const now = Date.now();
  if (funnelCache && funnelCache.key === days && now - funnelCache.at < FUNNEL_CACHE_MS) return funnelCache.value;
  // A day of price readers that ended with no request since is closed first,
  // so its counts are on the rollups read below.
  try { FUNNEL?.closeDay?.(now); } catch { /* the split is optional */ }
  const ledger = await funnelLedgerAsync({ days, weekDays: 7, now });
  const counted = new Map(TRAFFIC.funnelDays(FUNNEL_MAX_DAYS + 1).map((r) => [r.day, r.funnel]));
  const sum = (rows) => rows.reduce((t, r) => {
    for (const [k, v] of Object.entries(r)) {
      if (typeof v === "number") t[k] = (t[k] || 0) + v;
      else for (const [kk, vv] of Object.entries(v || {})) { const g = t[k] || (t[k] = {}); g[kk] = (g[kk] || 0) + (Number(vv) || 0); }
    }
    return t;
  }, emptyFunnelRow());
  const rowOf = (f) => { const e = emptyFunnelRow(); for (const [k, v] of Object.entries(f || {})) { if (typeof v === "number") e[k] = v; else if (v && typeof v === "object") e[k] = { ...(e[k] || {}), ...v }; } return e; };
  const byDay = ledger.byDay.map((d) => {
    const f = counted.get(d.day) || {};
    const byArrival = Object.fromEntries(FUNNEL_ARRIVALS.filter((a) => a !== "unknown").map((a) => [a, rowOf(f[a])]));
    return { day: d.day, partial: d.partial, requests: { ...sum(Object.values(byArrival)), byArrival }, sales: { sales: d.sales, revenueUsd: d.revenueUsd, unknownShare: d.unknownShare, byArrival: d.byArrival } };
  });
  const conversion = {};
  for (const a of FUNNEL_ARRIVALS.filter((x) => x !== "unknown")) {
    const t = sum(byDay.map((d) => d.requests.byArrival[a]));
    const closed = t.probedCallers - t.untracked;
    conversion[a] = {
      probes: t.probes, challenges: t.challenges, attempts: t.attempts, settled: t.settled,
      settledPerProbe: t.probes ? +(t.settled / t.probes).toFixed(4) : null,
      probedCallers: t.probedCallers, paidAfterProbe: t.paidAfterProbe,
      callerConversion: closed > 0 ? +(t.paidAfterProbe / closed).toFixed(4) : null,
      neverRetried: t.neverRetried,
      noPayment: noPaymentReasonsOf(t),
      bySource: conversionBySource(t),
    };
  }
  const value = {
    generatedAt: new Date(now).toISOString(),
    window: ledger.window,
    countingSince: [...counted.keys()].sort()[0] || null,
    definitions: {
      arrival: "marketplace: /ref copies; mcp: the hosted connector or our MCP package; bazaar: a User-Agent naming the Bazaar; direct: every other request. A request carries no sign of where its caller found the URL, so a buyer who read a listing and calls with a plain client reads direct. unknown (sales only): a sale booked with no arrival path.",
      probes: "requests to a paid route with no payment credential and no proof of work",
      challenges: "402 answers served, to probes and to refused credentials",
      attempts: "requests that carried a payment credential",
      settled: "attempts answered 2xx with a settlement receipt",
      replays: "a payment sent again and answered from the stored first answer (X-Replayed-Answer or X-Idempotent-Replay): not an attempt and not a settlement",
      errorAnswered: "attempts answered a 4xx other than 402, or a 5xx (on a Tempo push credential the transfer was final before the call and is booked owed)",
      refusal: "why an attempt got a 402, read as the refusal record reads it (a gate's mark, the classifier, the receipt, the body): unfundedWallet (including a credits balance short of the price), wrongNetwork (including credential-not-read: a credential of a rail no gate on the route read), verifyRefused (payload or authorization faults), ourSide (not checked, quota, unconfirmed), unclassified, noReason; reasons holds each code, a gate's code in key form",
      noPayment: "why requests did not pay, per arrival over the window: noWalletHeader (a probe whose caller sent no credential inside the retry window), wrongNetwork, belowBalance (insufficient funds, no token account), malformed (the payment did not match the offer), timeout (not checked, settlement unconfirmed, an attempt answered 408 or 504), ourSide (facilitator quota), refused (every other refusal)",
      sources: "ua: the client family the User-Agent names; referrer: the kind of page the Referer names (none, self, search, code, social, assistant, other; never the host); found: the discovery document the same caller read last within 6 hours (llms, openapi, wellKnown, agentsMd, pricing, find, mcpCard, none), per replica; a document a cache served never reached us and reads none. Counted on probes, and on settlements as uaPaid, referrerPaid, foundPaid",
      priceReaders: "callers answered a 402 quote who did not pay that UTC day, counted when the day closes, per replica: likelyBuyer (tried to pay or named a wallet, or read at most 3 distinct prices), likelyCrawler (read 10 or more distinct prices, or 4 or more after a discovery document), unsure; untracked past the per-day cap. today holds the current day as it would close now",
      priceReaderPartials: "how many times a stopping process (a deploy) counted the open day's price readers early, as a partial day; a caller seen on both sides of the restart is counted on each side",
      buyerLeft: "why a likely buyer left: noFundedWallet, wrongNetwork, refused (another refusal), errorAnswered, neverTriedPayment; noCardOrCreditsTried counts those who never sent a credits key or an MPP credential",
      nextStep: "refused attempts whose wallet cannot cover the call, by the nextStep state their 402 carried (wallet-empty, wallet-below-price, wallet-short, no-token-account, gateway-deposit-short)",
      neverRetried: "callers whose first probe in a 30-minute window was followed by no credential from them inside it (per replica)",
      sales: "outside sales from the sales ledger (our own wallets and signed probes excluded), dollars at the buyer's price",
      week: "the 7 whole UTC days before today; wallets, not operators",
    },
    byDay,
    conversion,
    priceReadersToday: (() => { try { return FUNNEL?.priceReadersNow?.() ?? null; } catch { return null; } })(),
    week: ledger.week,
  };
  funnelCache = { key: days, at: now, value };
  return value;
}
app.get("/__operator/funnel.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.vary("X-Operator-Token");
  res.set("Cache-Control", "private, no-store");
  try {
    const days = Math.max(1, Math.min(FUNNEL_MAX_DAYS, parseInt(req.query.days, 10) || 14));
    res.json(await funnelView(days));
  } catch (err) {
    res.status(500).json({ error: redactSecrets(err?.message) });
  }
});

// The weekly operator scoreboard (src/scoreboard.js; operator only, counts
// and shares only: no wallet, name, origin or hash in the answer). Paying
// wallets are resolved to operators on public evidence only
// (src/payer-operators.js: the one origin advertising the wallet as its payTo,
// or a forward-checked ENS or Base primary name), a few lookups at a time,
// waiting at most SCOREBOARD_RESOLVE_MS; the rest land in the resolver's
// cache for the next read. Built at most once per SCOREBOARD_CACHE_MS.
const SCOREBOARD_CACHE_MS = 5 * 60_000;
const SCOREBOARD_RESOLVE_MS = 8_000;
const SCOREBOARD_PAYTO_MS = 3600_000;
let scoreboardCache = null; // { at, value }
let scoreboardBuilding = null;
let scoreboardPayTo = { at: 0, map: null };
const PAYER_OPERATORS = createOperatorResolver({
  payTo: (addr) => payToOperatorOf(addr, scoreboardPayTo.map, { has: (w) => { try { return sharedPayToStore().has(w); } catch { return true; } } }),
});
async function buildScoreboard() {
  const now = Date.now();
  if (!scoreboardPayTo.map || now - scoreboardPayTo.at > SCOREBOARD_PAYTO_MS) {
    try { scoreboardPayTo = { at: now, map: await allPayToOriginsAsync("eip155:8453") }; } catch { /* the registry source is optional */ }
  }
  const [ledger, buyersByWeek, funnel, fca] = await Promise.all([
    scoreboardLedgerAsync({ days: 30, weekDays: 7, now }).catch(() => null),
    walletsByWeekAsync({ weeks: 8, now }).catch(() => null),
    funnelView(7).catch(() => null),
    firstCallAllowanceStatus({ returned: firstPaidSaleAfterAsync }).catch(() => null),
  ]);
  let operators = null;
  if (ledger) {
    try {
      const resolved = await PAYER_OPERATORS.resolveAll(ledger.weekPayers.map((p) => p.payer), { deadlineMs: SCOREBOARD_RESOLVE_MS });
      operators = summarizeOperators(ledger.weekPayers, resolved);
    } catch { operators = null; }
  }
  let refunds = null;
  try { refunds = refundTotals(); } catch { /* optional */ }
  return composeScoreboard({ now, ledger, buyersByWeek, funnelWeek: funnel?.week || null, operators, conversion: funnel?.conversion || null, firstCallAllowance: fca, refunds, catalogRoutes: Object.keys(CATALOG).length });
}
app.get("/__operator/scoreboard.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.vary("X-Operator-Token");
  res.set("Cache-Control", "private, no-store");
  try {
    if (!scoreboardCache || Date.now() - scoreboardCache.at > SCOREBOARD_CACHE_MS) {
      if (!scoreboardBuilding) scoreboardBuilding = buildScoreboard().then((value) => { scoreboardCache = { at: Date.now(), value }; return value; }).finally(() => { scoreboardBuilding = null; });
      await scoreboardBuilding;
    }
    res.json(scoreboardCache.value);
  } catch (err) {
    res.status(500).json({ error: redactSecrets(err?.message) });
  }
});

// Weekly OUTSIDE MPP agents vs all rails (operator-only, counts only, never
// payer addresses). See mppAgentsWeekly in sales-ledger.js.
app.get("/__operator/mpp-agents.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store");
  try {
    res.json(mppAgentsWeekly({ weeks: Number(req.query.weeks) || 12 }));
  } catch (err) {
    res.status(500).json({ error: redactSecrets(err?.message) });
  }
});

// Operator-only margin view: external revenue vs recorded upstream spend,
// per UTC day. Deliberately NOT public - net margin is competitive
// information (the operator, 2026-09-01). Revenue = the sales ledger's
// external rows on money rails; spend = the server-side daily_upstream_spend
// meter (gateway = OpenRouter cost measured per call, composite = report
// pipelines' own accounting, x402-buyer / tempo-buyer = settled quotes our
// spending wallets paid external sellers). Two honesty notes carried in the
// payload: composite can overlap gateway when a report invokes a /v1 handler
// in-process, and the meter only sees THIS process - local audit boots and
// card/Stripe fees are not in it.
// What our router saw the last time it PAID each external seller and got
// nothing back. The public rows carry the verdict (routerDispatchReason
// delivery_failing) and deliberately not the evidence: "they answered HTTP 500
// after 120 seconds" is a specific adverse claim about a named third party,
// and everything else we publish is a count, a gate verdict, or something the
// seller advertises about itself. Operator-only, so the claim exists where it
// is useful to us and nowhere it is a public accusation.
// The seller sweep posts what it observed; we keep it. Operator-authed, and
// the WORKFLOW never touches the bucket - its own credentials are a funded
// spending key, and widening that job's reach to our dataset storage would buy
// nothing. Same split as POST /api/status/probe.
app.post("/__operator/seller-verification", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  try {
    const out = await recordSellerVerification(req.body);
    res.set("Cache-Control", "no-store").json(out);
  } catch (e) {
    res.status(e?.statusCode || 500).json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) });
  }
});
// Settlement evidence that clears the router floor but looks staged
// (src/evidence-watch.js). For review only: no verdict reads it.
app.get("/__operator/evidence-watch.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const snap = getLeaderboardSnapshot();
  const self = new Set([WALLET_ADDRESS].filter(Boolean).map((w) => String(w).toLowerCase()));
  const { clearing, listed } = evidenceWatchList(snap?.leaderboard || [], { minSettled: SOR_MIN_SETTLED_TX, minPayers: SOR_MIN_DISTINCT_PAYERS, self });
  res.set("Cache-Control", "no-store").json({
    note: "wallets that clear the router floor on the leaderboard's own figures while no payer of theirs pays any other seller, plus at least one more signal; for review, nothing here changes a verdict",
    snapshotBuiltAt: snap?.asOf || null,
    floor: { minSettled: SOR_MIN_SETTLED_TX, minPayers: SOR_MIN_DISTINCT_PAYERS, lowVolumeUsd: LOW_VOLUME_USD },
    signals: {
      lowVolume: `under $${LOW_VOLUME_USD} settled in the leaderboard window`,
      isolatedPayers: "no payer of this wallet pays any other seller",
      topPayerCarries: "the floor is not met without the busiest payer",
      singlePayerShare: "one payer made most of the calls",
    },
    clearing,
    listed: listed.length,
    rows: listed,
  });
});
// Child-safety events (src/child-safety-events.js): the private rows, the
// operator's intake of an abuse report or anything an operator saw, and the
// mark (reported with the report id, which blocks the payer wallet or
// freezes the payer's credits key, or
// not-reportable with a reason). Token-authed; never on a public surface.
app.get("/__operator/child-safety-events.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  try { res.set("Cache-Control", "private, no-store").json(await childSafetyOperatorView(Date.now(), { credits: _credits })); }
  catch (e) { res.status(503).set("Cache-Control", "private, no-store").json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) }); }
});
app.post("/__operator/child-safety-events", express.json({ limit: "64kb" }), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const b = req.body || {};
  const kind = String(b.kind || "abuse-report");
  if (kind !== "abuse-report" && kind !== "operator") return res.status(400).json({ error: "kind must be abuse-report or operator" });
  const row = await recordChildSafetyEvent({ kind, route: b.route ?? null, payer: b.payer ?? null, clientIp: b.clientIp ?? null, tx: b.tx ?? null, input: typeof b.input === "string" || (b.input && typeof b.input === "object") ? b.input : null, note: b.note ?? null });
  if (!row) return res.status(503).json({ error: "the event was not recorded (see the server log)" });
  res.set("Cache-Control", "private, no-store").json({ ok: true, id: row.id });
});
app.post("/__operator/child-safety-events/mark", express.json(), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const { id, status, reportId = null, reason = null, reviewer = null } = req.body || {};
  try {
    const row = await markChildSafetyEvent(String(id || ""), { status, reportId, reason, reviewer }, { credits: _credits });
    if (!row) return res.status(404).json({ error: "no event with that id" });
    res.set("Cache-Control", "private, no-store").json({ ok: true, id: row.id, status: row.status, blockedWallet: row.blockedWallet || null, frozenCreditsKey: row.frozenCreditsKey || null, enforcement: row.enforcement || null });
  } catch (e) { res.status(Number(e?.statusCode) || 503).json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) }); }
});
// A legal hold on one child-safety row ({ id, until, reason } or
// { id, release: true, reason }): the daily prune keeps a held row past its
// preserve date. Status and the wallet block are not touched.
app.post("/__operator/child-safety-events/hold", express.json(), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const { id, until = null, reason = null, release = false, reviewer = null } = req.body || {};
  try {
    const row = await holdChildSafetyEvent(String(id || ""), { until, reason, release, reviewer });
    if (!row) return res.status(404).json({ error: "no event with that id" });
    res.set("Cache-Control", "private, no-store").json({ ok: true, id: row.id, legalHold: row.legalHold || null });
  } catch (e) { res.status(Number(e?.statusCode) || 503).json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) }); }
});
// EU and UK VAT on consumer sales (src/vat-report.js): card and wallet sales
// by buyer country and calendar quarter, tax-included gross and the tax in
// it at the standard rate. ?quarter=YYYY-Qn (default: this quarter and last).
app.get("/__operator/vat.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const now = Date.now();
  const thisQ = quarterOf(now);
  const [thisStart] = quarterBounds(thisQ);
  const lastQ = quarterOf(thisStart - 1);
  const asked = quarterBounds(req.query.quarter) ? String(req.query.quarter) : null;
  const [since] = quarterBounds(asked || lastQ);
  const [, until] = quarterBounds(asked || thisQ);
  try {
    const report = vatReport(salesForBuyerCountries(VAT_COUNTRIES, since, until));
    res.set("Cache-Control", "private, no-store").json({
      note: "Consumer sales by buyer country: card report and monitor sales by billing country, wallet sales by the country the network reports for the request, and credits calls by the key's billing country unless its VAT number is verified (reverse charged); the credits pack itself, marketplace sales and our own traffic are not included. Gross is tax-included; taxUsd = gross x r / (1 + r) at the standard rate r (check the rates against the current table before filing). A card buyer that gave a verified VAT number is reverse charged and is taken out by hand.",
      rates: VAT_STANDARD_RATES,
      quarters: report.quarters,
    });
  } catch (e) {
    res.status(503).json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) });
  }
});
// North Carolina sales tax on card-funded sales of the taxable routes (NC_TAXABLE_SLUGS),
// by month and billing ZIP, for filing (src/nc-sales-tax.js). Built from the
// sales ledger; ?month=YYYY-MM (default: this month and last).
app.get("/__operator/nc-sales-tax.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const now = new Date();
  const thisMonth = now.toISOString().slice(0, 7);
  const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const months = /^\d{4}-\d{2}$/.test(String(req.query.month || "")) ? [String(req.query.month)] : [lastMonth, thisMonth];
  try {
    const [since] = monthBounds(months[0]);
    const [, until] = monthBounds(months[months.length - 1]);
    let rows = externalSalesForSlugs(Object.keys(NC_TAXABLE_SLUGS), since, until);
    // A credits sale booked without its key: given the key only where the
    // keys' own charge records prove which one made it (one walk of the keys,
    // and only when such a row exists).
    if (_credits && rows.some((r) => r.rail === "credits" && !r.creditsKey)) {
      const charges = await _credits.chargesBetween(since - KEY_MATCH_WINDOW_MS, until + KEY_MATCH_WINDOW_MS).catch(() => []);
      rows = keyCreditsRowsFromHistory(rows, charges).rows;
    }
    const keyIds = [...new Set(rows.filter((r) => r.rail === "credits" && r.creditsKey).map((r) => r.creditsKey))];
    const keyBilling = _credits ? await _credits.billingByKeyId(keyIds) : new Map();
    const stripeClient = process.env.STRIPE_SECRET_KEY ? newStripeClient(process.env.STRIPE_SECRET_KEY) : null;
    const paymentBilling = new Map();
    const report = await ncTaxReport(rows, {
      billingForKey: (id) => keyBilling.get(id) || null,
      billingForPayment: async (pi) => {
        if (paymentBilling.has(pi)) return paymentBilling.get(pi);
        let b = null;
        try {
          const p = stripeClient ? await stripeClient.paymentIntents.retrieve(pi, { expand: ["latest_charge"] }) : null;
          const a = p?.latest_charge?.billing_details?.address;
          if (a?.country) b = { country: String(a.country).toUpperCase(), state: a.state ? String(a.state).toUpperCase() : null, postal: a.postal_code || null };
        } catch { /* counted as without an address */ }
        paymentBilling.set(pi, b);
        return b;
      },
    });
    res.set("Cache-Control", "no-store").json({
      note: "gross receipts are tax-included: card-funded sales (credits keys and per-call card payments) of the taxable routes, billed to a North Carolina address. Tax in a tax-included amount = gross x r / (1 + r) at the combined state and county rate r for each billing ZIP's county. Wallet payments carry no address: walletSalesFromNc counts wallet sales of the taxable routes whose proven network region is US-NC (treated as NC-sourced, tax remitted from net); walletSalesWithoutRegion counts those with no proven region (unsourced). usCardFundedSalesWithoutState counts card-funded sales billed in the US whose payment carries no state or ZIP code (a payment by bank or stablecoin may carry only the country): unsourced, never dropped. creditsSalesWithoutKey lists, by month, credits sales the ledger booked without their key and with no proven link to one (no address can source them; they are also inside cardFundedSalesWithoutAddress); creditsSalesKeyedFromHistory counts the ones given their key from that key's own charge record.",
      taxableRoutes: NC_TAXABLE_SLUGS,
      months: report.months,
      cardFundedSalesWithoutAddress: report.cardFundedSalesWithoutAddress,
      creditsSalesWithoutKey: report.creditsSalesWithoutKey,
      creditsSalesKeyedFromHistory: report.creditsSalesKeyedFromHistory,
      walletSalesFromNc: report.walletSalesFromNc,
      walletSalesWithoutRegion: report.walletSalesWithoutRegion,
      usCardFundedSalesWithoutState: report.usCardFundedSalesWithoutState,
    });
  } catch (e) {
    res.status(503).json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) });
  }
});
app.get("/__operator/seller-verification.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store").json({
    note: "the newest sweep this process recorded. The durable record is one dated object per sweep in the dataset bucket; this is only what THIS process last wrote, and a restart clears it.",
    ...sellerVerificationStatus(),
  });
});

app.get("/__operator/router-delivery.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store");
  // Read the MAP, never the index. An origin that is not in our crawl can
  // still hold a memo, and those are exactly the ones worth seeing - the first
  // version iterated routableSellerSummaries() and so was blind to anything
  // outside the index while reporting a confident count.
  const rows = sellerDeliveryMemoEntries().map((e) => ({
    origin: e.origin, chain: e.chain,
    at: new Date(e.at).toISOString(), firstAt: new Date(e.firstAt).toISOString(),
    strikes: e.strikes, actionable: e.actionable, status: e.status, ms: e.ms,
  })).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  res.json({
    note: `sellers OUR ROUTER paid (never a caller-named target) and that answered 5xx with no settle receipt. A row becomes actionable at ${DELIVERY_FAIL_STRIKES_REQUIRED} strikes; below that it is recorded and changes nothing. Timeouts are never recorded - the caller supplies the seller's request body, so a stall proves nothing about the seller. In memory only: a restart clears it, and this host deploys often. The public rows carry the verdict, never these fields.`,
    strikesRequired: DELIVERY_FAIL_STRIKES_REQUIRED,
    ttlHours: Math.round((deliveryFailTtlMsNow() / 3600000) * 10) / 10,
    enabled: deliveryFailTtlMsNow() > 0,
    count: rows.length,
    rows,
  });
});

app.get("/__operator/margin.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store");
  try {
    const days = Math.max(1, Math.min(365, parseInt(req.query.days, 10) || 60));
    const revenue = externalDailyRevenue({ days });
    const spendRows = getDailyUpstreamSpend();
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const byDay = new Map();
    for (const r of revenue) byDay.set(r.day, { day: r.day, revenueUsd: r.revenueUsd, sales: r.sales, upstream: {}, upstreamUsd: 0 });
    for (const r of spendRows) {
      if (r.day < cutoff) continue;
      const row = byDay.get(r.day) || { day: r.day, revenueUsd: 0, sales: 0, upstream: {}, upstreamUsd: 0 };
      const usd = r.usd_micro / 1e6;
      row.upstream[r.source] = +( (row.upstream[r.source] || 0) + usd ).toFixed(6);
      row.upstreamUsd = +(row.upstreamUsd + usd).toFixed(6);
      byDay.set(r.day, row);
    }
    const daysOut = [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1))
      .map((r) => ({ ...r, netUsd: +(r.revenueUsd - r.upstreamUsd).toFixed(6) }));
    const totals = daysOut.reduce((t, r) => ({
      revenueUsd: +(t.revenueUsd + r.revenueUsd).toFixed(6),
      upstreamUsd: +(t.upstreamUsd + r.upstreamUsd).toFixed(6),
      sales: t.sales + r.sales,
    }), { revenueUsd: 0, upstreamUsd: 0, sales: 0 });
    res.json({
      days,
      totals: { ...totals, netUsd: +(totals.revenueUsd - totals.upstreamUsd).toFixed(6) },
      byDay: daysOut,
      notes: [
        "composite spend can overlap gateway spend when a report runs a /v1 handler in-process (linkedin-article image legs)",
        "spend is metered in THIS process only: local audit boots, Stripe card fees and gas are not included",
        "spend recording started 2026-09-01 - earlier days show revenue with no spend, which is a recording gap, not free serving",
      ],
    });
  } catch (err) {
    res.status(500).json({ error: redactSecrets(err?.message) });
  }
});
// @inline-end
}
