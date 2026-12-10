// Operator reads: the returning-wallet price, Tempo gas sponsorship, sales by
// payer origin, the buyer split, router calls, judge timing, tool failures, onchain-sql
// queries, discovery refusals, people-data delivery bars, the direct upstream
// and the tweet queue.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import express from "express";
import { directUpstreamBalanceStatus, directUpstreamSpendStatus } from "../direct-upstream-spend.js";
import { discoveryRefusalsReport } from "../discovery-refusals.js";
import { directPriceBookReport } from "../gateway-direct-pricebook.js";
import { directUpstreamReport } from "../gateway-direct-upstream.js";
import { judgeTimingReport } from "../judge-timing.js";
import { ownWalletMatch } from "../own-wallets.js";
import { MAX_DAYS as PAYER_ORIGIN_MAX_DAYS, ourPayers, splitSalesByOrigin, windowOf as payerOriginWindow } from "../payer-origin.js";
import { robinhoodOrderView } from "../payments.js";
import { providerRegionsReport } from "../provider-regions.js";
import { openAiUpstreamReport } from "../tools/openai-upstream.js";
import { returningWalletStatus } from "../returning-wallet.js";
import { peopleDeliveryReport, unbarSellerForPeopleData } from "../router-people-delivery.js";
import { MAX_DAYS as ROUTER_CALLS_MAX_DAYS, routerCallStore, routerCallsReport, windowOf as routerCallsWindow } from "../router-calls.js";
import { externalReturnRateAsync, salesLedgerReady, x402SalesWindow, x402SalesSlugWindowAsync } from "../sales-ledger.js";
import { buyerSplitReportAsync } from "../buyer-split.js";
import { sqlQueryStatsReport } from "../sql-query-stats.js";
import { tempoGasSponsorshipReport } from "../tempo-charge-sponsor.js";
import { toolFailureMonitor } from "../tool-failure-monitor.js";
import { imageModerationStats } from "../tools/image-gen-kit.js";
import { redactSecrets } from "../tools/redact.js";
import { MAX_IMAGE_BYTES } from "../tweet-images.js";
import { sttUnmeasuredSinceBoot } from "../tools/stt-kit.js";
import { xSearchStatsReport } from "../x-search-stats.js";
import { chainRefusalHolds } from "../x402-buyer.js";

export function registerOperatorMisc(app, ctx) {
const { _tweetQueue, operatorAuthed, operatorNotFound } = ctx;
// @inline-begin
// Per-tool and per-upstream failure detail (src/tool-failure-monitor.js):
// slugs, classes, last messages, upstream outcomes, facilitator refusals.
// onchainSqlQueries: per UTC day, how many upstream queries onchain-sql calls
// sent, by how each call ended, and the budget refusals (counts only;
// src/sql-query-stats.js; also at /__operator/onchain-sql-queries.json). xSearchAuthors: per UTC day, how many distinct
// authors and posts x-search-recent calls that answered a final 200 returned,
// bucketed, plus the day's author reads on every billed page whatever the
// answer (counts only; src/x-search-stats.js). transcriptionUnmeasured:
// transcription files this process could not measure by decoding since boot
// (a busy or slow decode, no ffmpeg), which the cap then read from the
// declared length or the byte floor (src/tools/stt-kit.js; a count only).
// imageGenModeration: image-gen renders and content-check refusals by the
// moderation level sent, and requests sent again without the parameter, since
// boot (src/tools/image-gen-kit.js; counts only).
// The returning-wallet price (src/returning-wallet.js): the settings in
// force, this process's counts (hints seen, discounted quotes and payments,
// payments from another wallet) and the outside payers' return rate over the
// last 60 days from the sales ledger (wallets by distinct paid days).
app.get("/__operator/returning-wallets.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const cfg = returningWalletStatus();
  let returnRate = null;
  try { await salesLedgerReady(); returnRate = await externalReturnRateAsync({ days: 60, minPaidDays: cfg.minPaidDays }); } catch (e) { returnRate = { error: redactSecrets(String(e?.message || e)).slice(0, 120) }; }
  res.set("Cache-Control", "private, no-store").json({ ...cfg, returnRate });
});
// Tempo gas sponsorship for per-call payments (src/tempo-charge-sponsor.js):
// the settings, why it is paused, the 24 h sum of sponsored fee bounds, counts
// and the latest bookings (payer addresses shortened).
app.get("/__operator/tempo-gas-sponsorship.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store").json(await tempoGasSponsorshipReport());
});
// Judge timing (src/judge-timing.js): p50 and p95 per backend read and per
// whole walk, outcomes, and how often a fallback answered. This process's own
// samples; no payer, input or answer.
// Our x402 settled sales split into our own wallets and outside wallets, per
// UTC day (src/payer-origin.js): counts only, from the ledger, read-only.
// A 503 while the internal wallet lists cannot be read (never a guess).
app.get("/__operator/sales-by-payer-origin.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  let w;
  try { w = payerOriginWindow({ days: req.query?.days ?? 7 }); } catch { return res.status(400).json({ error: `days must be a whole number from 1 to ${PAYER_ORIGIN_MAX_DAYS}` }); }
  const rows = x402SalesWindow(w.fromMs, w.toMs);
  const ours = await ourPayers(rows.map((r) => r.payer), (p) => ownWalletMatch(p)).catch(() => null);
  if (!ours) return res.status(503).json({ error: "the internal wallet lists could not be read; no sale is classified" });
  res.json(splitSalesByOrigin(rows, ours, w));
});
// The buyer split over ?days= (default 30, at most 90; src/buyer-split.js):
// our own wallets, single-call and repeat outside payers, and the 7-day
// return per tool. Counts only, read-only; a 503 while the internal wallet
// lists cannot be read (never a guess).
app.get("/__operator/buyer-split.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  let w;
  try { w = payerOriginWindow({ days: req.query?.days ?? 30 }); } catch { return res.status(400).json({ error: `days must be a whole number from 1 to ${PAYER_ORIGIN_MAX_DAYS}` }); }
  try { await salesLedgerReady(); } catch { /* read what is loaded */ }
  // Read a page of row ids per turn and reported in slices (as the steady
  // buyers view reads), so a 90-day window never holds the loop.
  const rows = await x402SalesSlugWindowAsync(w.fromMs, w.toMs);
  const ours = await ourPayers(rows.map((r) => r.payer), (p) => ownWalletMatch(p)).catch(() => null);
  if (!ours) return res.status(503).json({ error: "the internal wallet lists could not be read; no sale is classified" });
  res.json(await buyerSplitReportAsync(rows, ours, w));
});
// Each paid router call over ?days= (default 30, at most 90): what it was
// charged and by whom (ours or outside, the payer truncated), what the run
// did (our own tool, an outside seller bought, no seller, refused, failed)
// and, for an outside purchase, the seller host, the chain, what our wallet
// paid and whether it delivered; totals per outcome and per seller
// (src/router-calls.js). Operator only.
app.get("/__operator/router-calls.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  let w;
  try { w = routerCallsWindow({ days: req.query?.days }); } catch { return res.status(400).json({ error: `days must be a whole number from 1 to ${ROUTER_CALLS_MAX_DAYS}` }); }
  let rows;
  try { rows = await routerCallStore().rows(); } catch { return res.status(503).json({ error: "the router call records could not be read" }); }
  const payers = [...new Set(rows.filter((r) => r && r.at >= w.fromMs && !r.internal && r.payer).map((r) => r.payer))];
  const ours = new Map();
  for (const p of payers) { try { ours.set(p, await ownWalletMatch(p)); } catch { ours.set(p, null); } }
  res.json(routerCallsReport(rows, w, (p) => (ours.has(p) ? ours.get(p) : null)));
});
app.get("/__operator/judge-timing.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store").json(judgeTimingReport());
});
app.get("/__operator/tool-failures.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const onchainSqlQueries = await sqlQueryStatsReport().catch(() => null);
  const xSearchAuthors = await xSearchStatsReport().catch(() => null);
  res.set("Cache-Control", "private, no-store").json({ ...(await toolFailureMonitor().report()), robinhoodOrder: robinhoodOrderView(), chainRefusalHolds: chainRefusalHolds(), onchainSqlQueries, xSearchAuthors, transcriptionUnmeasured: { sinceBoot: sttUnmeasuredSinceBoot() }, imageGenModeration: imageModerationStats() });
});
// Upstream queries per onchain-sql call (src/sql-query-stats.js): per UTC day,
// calls by the queries each sent (0 to the call budget) and by how the call
// ended (charged, free, uncharged), totals, and queries per charged call.
// Counts only: no SQL text, no request field, no payer.
app.get("/__operator/onchain-sql-queries.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const report = await sqlQueryStatsReport().catch(() => null);
  res.set("Cache-Control", "private, no-store").json(report || { error: "unavailable" });
});
// Who the free search routes refuse (src/discovery-refusals.js): per UTC day,
// refusals by route and rule, distinct refused clients, the top clients by
// refusals (a keyed digest and a User-Agent family, never an address) with
// what each went on to do, and the share the top 1, 5 and 20 hold. 8 days.
app.get("/__operator/discovery-refusals.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store").json(await discoveryRefusalsReport());
});
// Outside sellers whose answer, bought by route-and-execute, held a person's
// data (src/router-people-delivery.js): each barred seller's host, when and
// which pattern, and the recent events (host, route path, chain, pattern;
// never an answer).
app.get("/__operator/people-delivery.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store").json(peopleDeliveryReport());
});
// Lift a people-data delivery bar: {seller, note}. Recorded with who (the
// header token or the browser session), when and the note.
app.post("/__operator/people-delivery/unbar", express.json({ limit: "8kb" }), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const { seller, note } = req.body || {};
  if (typeof seller !== "string" || !seller.trim()) return res.status(400).set("Cache-Control", "no-store").json({ error: 'pass {"seller":"https://seller.example","note":"why"}' });
  const by = req.get("x-operator-token") || /^bearer\s/i.test(req.get("authorization") || "") ? "operator-token" : "operator-session";
  const r = await unbarSellerForPeopleData({ seller, note: typeof note === "string" ? note : "", by });
  if (r.error && !r.lift) return res.status(400).set("Cache-Control", "no-store").json({ error: r.error });
  return res.status(r.ok ? 200 : 503).set("Cache-Control", "private, no-store").json(r);
});
// Calls refused and calls moved to another company's model because OpenAI or
// Anthropic does not serve the buyer's country, by country, since boot (counts
// only), with each list's page and the day it was read (src/provider-regions.js).
app.get("/__operator/provider-regions.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store").json(providerRegionsReport());
});
// OpenAI's models by route since boot: over OpenRouter, fallen back, direct, and
// the last refusal of the direct key or account (src/tools/openai-upstream.js).
app.get("/__operator/openai-upstream.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store").json(openAiUpstreamReport());
});
// Direct-upstream A/B (src/gateway-direct-upstream.js): attempts, failures by
// bucket and p50/p90 latency per upstream for the listed model ids.
app.get("/__operator/direct-upstream.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store").json({ ...directUpstreamReport(), priceBook: directPriceBookReport(), spend: directUpstreamSpendStatus({ full: true }), balance: directUpstreamBalanceStatus({ full: true }) });
});
app.get("/__operator/tweet-queue.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  await _tweetQueue.refreshImages();
  res.set("Cache-Control", "no-store").json(_tweetQueue.status());
});
// Store the image a queue item names (src/tweet-images.js): the body is the
// PNG or JPEG itself. The body is read only after the token check.
const tweetImageBody = express.raw({ type: () => true, limit: MAX_IMAGE_BYTES, inflate: false });
app.post("/__operator/tweet-images/:id", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  const unread = await new Promise((resolve) => tweetImageBody(req, res, resolve));
  if (unread) return res.status(unread.status === 413 ? 413 : 400).json({ ok: false, error: unread.status === 413 ? `an image is at most ${MAX_IMAGE_BYTES} bytes` : "the body could not be read" });
  const { status, ...answer } = await _tweetQueue.storeImage(req.params.id, req.body);
  return res.status(status).json(answer);
});
// @inline-end
}
