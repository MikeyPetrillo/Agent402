// Algorand rail canary - buy EVERY tool in the catalog paying USDC on Algorand
// mainnet, and prove each one settles AND renders its payload.
//
// WHY THIS EXISTS (and how it differs from the two scripts next to it)
//   • scripts/paid-canary.js has ONE Algorand leg (/api/hash). It proves
//     the rail is alive; it cannot prove the rail works for the whole catalog.
//   • scripts/challenge-sweep.js buys every tool on Algorand but SKIPS anything
//     already in GoPlausible's catalog - it is a one-shot registration tool, so
//     on a second run it buys almost nothing and verifies almost nothing.
//   This canary is the recurring health check: no skip-set, every tool bought
//   every run, and each buy asserted end-to-end (402 → sign → settle → 200 →
//   non-empty payload). A tool that quietly stops offering the AVM accept, or
//   settles but 500s, shows up here and nowhere else.
//
// The tool handler is chain-agnostic (it never learns which rail settled), so
// what each row proves is the settlement→unlock→payload path for that tool on
// Algorand specifically.
//
// COST
//   Self-buys: burner -> our own revenue payTo, so the USDC recycles. The
//   burner still needs the full in-flight float before it comes back.
//
// SAFETY / CONTROL
//   • Pays ONLY on Algorand, ONLY to the accept the live 402 quotes. No EVM.
//   • Hard total-spend cap (CANARY_MAX_USD, default 15) - stops cleanly before
//     a buy that would exceed it. Per-tool cap (CANARY_TOOL_MAX_USD, default
//     0.25) skips the expensive skill packs by default.
//   • CANARY_DRY=1 / --dry reports what it WOULD buy, signs nothing.
//   • Carries the POW_SECRET-signed X-Heartbeat-Token when available, which
//     marks the traffic synthetic in our own analytics WITHOUT bypassing the
//     paywall (src/server.js isSyntheticRequest) - the payments are real, they
//     just don't masquerade as external demand.
//   • Signs a 1000-round validity window, never algokit's 10-round default:
//     settlement happens AFTER the handler, so a slow tool outlives the default
//     window and the facilitator rejects a dead txn (buyer refunded, our
//     upstream spend burned). See src/avm-validity.js for the server-side guard.
//
// EXIT CODE
//   0 when every attempted tool settled and returned a payload. 1 on any rail
//   failure (paid and still got a 402 - settlement rejected), tool failure
//   (the handler answered an error, which cancels settlement) or charge with
//   nothing delivered. Each is a real defect, so none is tolerated by a
//   threshold.
//
// THE RULE (nextStep, noAnswerVerdict and recheckVerdict in
// avm-canary-classify.js): NEVER EXIT 0 AFTER A POSSIBLE
//   CHARGE, and never sign again after one.
//
// A 200 WITH AN EMPTY OR UNREADABLE BODY
//   200 is the settled status, so the payment was taken and nothing was
//   delivered. The spend is counted, nothing is signed again (a retry that
//   answered would be a second charge with one counted), and the run fails as
//   charged with an empty answer, naming the tool and the transaction id when
//   the receipt header carries one. Only an HTTP error answer (>=400, which
//   cancels settlement) is retried on sight.
//
// A PAID REQUEST WITH NO HTTP ANSWER (a dropped connection, the 90 s deadline)
//   The server settles a connection that closes during its settle call, so a
//   request that threw may have been charged.
//   • After the pause, the signed payment's transaction id is looked up on
//     chain (algod and the indexers) BEFORE anything is signed again.
//   • It landed: the spend is counted, there is no retry, and the run fails as
//     charged without an answer, the defect this sweep exists to catch.
//   • The chain cannot be read, or the payment is still pooled: no retry, and
//     the run fails, because a charge cannot be ruled out.
//   • It is absent: one retry with a fresh signature. A tool whose LAST
//     attempt got no answer fails the run whatever the error (a connection-
//     level failure is labeled edge, and still exits 1): an unanswered paid
//     request to our own route that a retry did not clear is never booked as
//     somebody else's outage.
//   • Every payment that was absent is read again at the end of the run, no
//     sooner than CANARY_CHARGE_RECHECK_MS after its request failed: a server
//     still settling can broadcast after the first reading. One that landed
//     by then counts as spend and fails the run.
//   So a passing run holds a no-answer only where the first payment never
//   landed and the retry settled and returned its payload.
//
// Usage:
//   CANARY_DRY=1 node scripts/algorand-rail-canary.js                 # preview, no keys, no spend
//   ALGORAND_BURNER_MNEMONIC=… node scripts/algorand-rail-canary.js --out report.json
import { assertOwnPaidTarget, guardCappedSigning } from "./lib/buyer-guard.js";
import { ALGORAND_MAINNET_CAIP2, ALGORAND_MAINNET_LEGACY_CAIP2 } from "../src/avm-network.js";
import "../src/tls-distrust-boot.js"; // refuse TLS chains through a distrusted intermediate CA
import { disableVendorSpendControls } from "../src/x402-spend-controls.js";
import { writeFileSync } from "node:fs";
import { createHmac } from "node:crypto";
// The single source of truth for which routes legitimately advertise EVM rails
// only (security audit A402-03). Importing it means this canary can never drift
// from the server's own definition of an identity-bound route.
import { isIdentityBoundRoute } from "../src/payments.js";
import { isLongRunningSlug } from "../src/composite-spend-guard.js";
// The skill packs' step lists, so a pack with a long-running step reads as
// long-running here as it does on the server (src/pack-step-guards.js).
import "../src/tools/skill-runner.js";
import { railsReportSubcentPause } from "../src/avm-sponsorship.js";
import { openapiReader, resolveReplayableInput } from "./lib/replayable-example.js";

import { ALGORAND_INDEXERS } from "../src/payment-verify.js";

import { FAST_REJECT_MS, isThrottle, isUpstreamOutage, isOurSettleBreaker, outcomeOf, nextStep, transportAttempt, avmPaymentTxid, readPaymentOnChain, settledChainReading, noAnswerVerdict, recheckVerdict, subcentBudget, rotateSubcent, isBuyerNetworkError, errorText, failedClasses, isEdgeTimeout, isNoSellerMatched, isCatalogWarming, isChainNodeRefusal, nodeRing, nodePathFetch, withoutNodePaths, isCreditsOnlyRow, isUptoOnlyRow } from "./avm-canary-classify.js";

const TARGET = assertOwnPaidTarget((process.env.TARGET_URL || "https://agent402.tools").replace(/\/$/, ""), "algorand-rail-canary");
const AVM_CAIP2_PREFIX = "algorand:";

const args = process.argv.slice(2);
const arg = (n, d = null) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const OUT = arg("--out");
const MAX_USD = Number(arg("--max-usd", process.env.CANARY_MAX_USD || "15"));
const TOOL_MAX_USD = Number(process.env.CANARY_TOOL_MAX_USD || "0.25");
const LIMIT = Number(arg("--limit", process.env.CANARY_LIMIT || "0")) || Infinity;
// 250ms was too aggressive for the Algorand facilitator specifically: run
// 32006536872 (2026-08-17) settled 415 real Algorand purchases cleanly, then
// every subsequent call failed instantly (55-85ms, far too fast to have ever
// reached the chain - genuine settlements in the same run took 5s+) until the
// run ended, with one lone success mixed back in. That shape - fast local
// rejection after a volume threshold, not a structural defect (identical
// accept payloads either side of the cutoff) - is the facilitator throttling
// this wallet, not the rail breaking. Slower default pacing to stay further
// under whatever threshold it enforces; see isFastReject below for the
// classification half of this fix.
const DELAY_MS = Number(process.env.CANARY_DELAY_MS || "1000");
// A sweep that buys ~500 tools at 250ms is not representative load: it hits
// every OpenAI-backed tool back to back, and the upstream throttles. The
// 2026-08-03 run booked 7 of those as "tool failures" - tts, tts-hd,
// transcribe, transcribe-pro, embed, embed-large, moderate - when the rail was
// perfect (0 rail failures, 486 settled) and the handlers were fine.
//
// An alarm that reports our own burst as a product defect is worse than no
// alarm, because the next real defect arrives in a file people have learned to
// skim. So a throttle gets ONE retry after a real pause, and only a throttle
// that survives that is reported - as its own class, not as a broken tool.
const THROTTLE_BACKOFF_MS = Number(process.env.CANARY_THROTTLE_BACKOFF_MS || "8000");
// OUR OWN settle-failure breaker opens for GATEWAY_SETTLE_BREAKER_WINDOW_MS,
// which is 15 minutes. An 8-second backoff cannot clear it, so before this the
// sweep answered a 15-minute refusal with an 8-second pause, failed, and did it
// again for every remaining tool. Honour the Retry-After the refusal carries,
// bounded, and only then give up on that tool.
const BREAKER_MAX_WAIT_MS = Number(process.env.CANARY_BREAKER_MAX_WAIT_MS || "120000");
// ...and stop entirely once it is clear nothing more can be measured. On
// 2026-09-21 an upstream facilitator failed 14 minutes in, after 145 clean
// settlements, and the sweep spent a further 71 minutes of attempts
// on tools it could not observe, reporting 346 of them as somebody else's
// throttle. Consecutive is the right trigger rather than a total: an isolated
// failure among successes is exactly what this alarm exists to catch, while an
// unbroken run of them means the rail or the breaker is the only thing being
// measured.
const ABORT_AFTER_CONSECUTIVE = Number(process.env.CANARY_ABORT_AFTER_CONSECUTIVE || "12");
// A payment whose request got no answer is read on chain again at the end of
// the run, no sooner than this long after the request failed: the server may
// still have been inside its handler or its settle call at the first reading.
const CHARGE_RECHECK_MS = Number(process.env.CANARY_CHARGE_RECHECK_MS || "120000");
// The nodes a payment is prepared through, in order. One refusing the runner
// (403, 429, 5xx) hands the sweep to the next (isChainNodeRefusal). The second
// is set on the deployment (ALGORAND_ALGOD_BACKUP_URL, an Actions secret since
// it can hold a key) and has to be another operator's: nodely.dev and
// algonode.cloud are one service with one allowance a caller. Unset, there is
// one node, and a sweep it refuses fails as untested.
const NODES = nodeRing([process.env.ALGORAND_ALGOD_URL || "https://mainnet-api.4160.nodely.dev", process.env.ALGORAND_ALGOD_BACKUP_URL || ""]);
globalThis.fetch = nodePathFetch(NODES.list, globalThis.fetch);
const cleanText = (t) => withoutNodePaths(t, NODES.list);
// A node's error text can repeat the path it was asked under, which can hold
// the account's key: every line this run prints leaves it out, before any cut.
for (const k of ["log", "warn", "error"]) { const write = console[k].bind(console); console[k] = (...a) => write(...a.map((x) => (typeof x === "string" ? withoutNodePaths(x, NODES.list) : x))); }
// A genuine settlement rejection means the facilitator actually attempted (and
// failed) an on-chain broadcast - real Algorand round trips through this
// script measured 5s+. A 402 that comes back in under this window never
// reached the chain, which is the AVM-specific shape of the same throttle
// class isThrottle() catches for 429/503 (see DELAY_MS above for the incident
// this was found from). Threshold sits well above the ~85ms observed fast
// rejections and well below genuine ~5s settlements, so it can't misclassify
// a real slow rejection as a throttle.

const ONLY = String(arg("--slugs", process.env.CANARY_SLUGS || "")).split(",").map((s) => s.trim()).filter(Boolean);
const DRY = process.env.CANARY_DRY === "1" || args.includes("--dry");

const die = (m) => { console.error("ABORT:", m); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Exit code when the sweep's OWN wallet could not pay: the workflow files it
// as funding (a different issue), never as a rail failure.
const EXIT_UNFUNDED = 3;

// Marks our own traffic synthetic in analytics. Does NOT bypass payment.
const secret = (process.env.POW_SECRET || "").trim();
const heartbeatHeaders = () =>
  secret
    ? { "X-Heartbeat-Token": createHmac("sha256", secret).update(`heartbeat:${Math.floor(Date.now() / 60_000)}`).digest("base64url").slice(0, 32) }
    : {};

// ── Algorand signer (skipped in dry mode - quoting needs no key) ──────────────
let client, http, payerAddress = "(dry)", useNode = async () => {};
if (!DRY) {
  const mnemonic = (process.env.ALGORAND_BURNER_MNEMONIC || "").trim();
  if (!mnemonic) die("ALGORAND_BURNER_MNEMONIC not set (or use CANARY_DRY=1 to preview)");
  const { x402Client, x402HTTPClient } = await import("@x402/core/client");
  const [{ ExactAvmScheme }, { toClientAvmSigner }, algosdk] = await Promise.all([
    import("@x402/avm/exact/client"), import("@x402/avm"), import("algosdk"),
  ]);
  const account = algosdk.mnemonicToSecretKey(mnemonic);
  const signer = toClientAvmSigner(Buffer.from(account.sk).toString("base64"));
  const { AlgorandClient } = await import("@algorandfoundation/algokit-utils/algorand-client");
  useNode = async (algodUrl) => {
    const algorandClient = AlgorandClient.fromConfig({ algodConfig: { server: algodUrl, token: "" } })
      .setDefaultValidityWindow(1000);
    client = disableVendorSpendControls(new x402Client());
    client.register("algorand:*", new ExactAvmScheme(signer, { algorandClient }));
    // Algorand mainnet USDC only, and no single payment above the per-tool cap.
    guardCappedSigning(client, { maxUsd: TOOL_MAX_USD, networks: [ALGORAND_MAINNET_CAIP2, ALGORAND_MAINNET_LEGACY_CAIP2] });
    http = new x402HTTPClient(client);
  };
  await useNode(NODES.current);
  payerAddress = account.addr.toString();
  // The wallet's USDC holding, read before anything is bought. A wallet that
  // runs dry mid-sweep used to read as a string of rail failures on whichever
  // tools came next (2026-10-12: fourteen skill packs). An empty wallet stops
  // the run here with the funding exit code; a wallet below the run cap is
  // noted, and the first refusal for the balance stops the run the same way
  // (isBuyerUnfunded). The figure itself is never printed.
  try {
    const r = await fetch(`${NODES.current}/v2/accounts/${payerAddress}/assets/31566704`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15000) });
    const holding = r.status === 404 ? 0 : r.ok ? Number((await r.json())?.["asset-holding"]?.amount ?? 0) / 1e6 : null;
    if (holding !== null && holding <= 0) {
      console.error("ABORT: the sweep wallet holds no USDC on Algorand. Fund it and re-run; this is funding, not the rail.");
      process.exit(EXIT_UNFUNDED);
    }
    if (holding !== null && holding < MAX_USD) console.log(`NOTE: the sweep wallet holds less USDC than the $${MAX_USD} run cap; the run stops with exit ${EXIT_UNFUNDED} if it runs short.`);
  } catch (e) { console.warn(`USDC holding read failed (${String(e?.message || e).slice(0, 80)}); the sweep finds out by buying`); }
} else {
  const { x402Client, x402HTTPClient } = await import("@x402/core/client");
  client = disableVendorSpendControls(new x402Client());
  http = new x402HTTPClient(client);
}

// ── Catalog ───────────────────────────────────────────────────────────────────
function walkTools(o) {
  const out = [];
  const rec = (x) => {
    if (Array.isArray(x)) x.forEach(rec);
    else if (x && typeof x === "object") {
      if (x.price && (x.path || x.route) && x.method) out.push(x);
      else Object.values(x).forEach(rec);
    }
  };
  rec(o);
  return out;
}

const pricing = await (await fetch(`${TARGET}/api/pricing`)).json();
const readOpenapi = openapiReader(TARGET);
let tools = walkTools(pricing).map((t) => ({
  method: String(t.method).toUpperCase(),
  path: t.path || (t.route || "").replace(/^[A-Z]+\s+/, ""),
  slug: t.slug,
  category: t.category,
  paymentMethods: t.paymentMethods,
  x402Schemes: t.x402Schemes,
  priceUsd: Number(String(t.price).replace("$", "")),
}));
const seen = new Set();
tools = tools.filter((t) => { const k = `${t.method} ${t.path}`; if (seen.has(k)) return false; seen.add(k); return true; });
if (ONLY.length) tools = tools.filter((t) => ONLY.includes(t.slug));

// SUB-CENT BUDGET. The facilitator's sponsored sub-cent settlements are
// capped per payTo; see subcentBudget/rotateSubcent in avm-canary-classify.js.
// Read the live quota, keep a reserve for real buyers, cap this run, and rotate which
// sub-cent tools get it so the catalog is still covered over a month. Tools at
// or above $0.01 are unlimited and never budgeted. An explicit --slugs run
// (re-verifying a fix) is exempt: it is a handful of tools by definition.
// 50 a run and a 500 reserve (2026-10-01, were 150 and 300): September's
// 1,015 sponsored sub-cent settlements were 1,006 of ours, two uncapped sweeps
// alone 841. At 50 a week our testing spends about 230 of the monthly 1,000,
// the daily paid canary proves the rail itself, and every tool is also swept
// on Base, so the rotation through sub-cent tools only takes longer.
const SUBCENT_MAX = Math.max(0, Number(process.env.CANARY_SUBCENT_MAX ?? "50"));
const SUBCENT_RESERVE = Math.max(0, Number(process.env.CANARY_SUBCENT_RESERVE ?? "500"));
const FACILITATOR_URL = (process.env.ALGORAND_FACILITATOR_URL || "https://facilitator.goplausible.xyz").replace(/\/$/, "");
// While the allowance is spent the SERVER withdraws Algorand from sub-cent
// 402s (src/avm-sponsorship.js) and says so on /api/rails. A sub-cent tool
// with no Algorand accept is then the server behaving as designed, not a rail
// that silently stopped being offered - so the sweep asks, and remembers a yes
// for the rest of the run.
let subcentWithdrawnSeen = false;
async function subcentWithdrawnNow() {
  if (subcentWithdrawnSeen) return true;
  try {
    const rails = await (await fetch(`${TARGET}/api/rails`, { signal: AbortSignal.timeout(15000) })).json();
    subcentWithdrawnSeen = railsReportSubcentPause(rails);
  } catch { /* unreadable: nothing is excused */ }
  return subcentWithdrawnSeen;
}
let subcentPlan = { budget: Infinity, source: "slugs-run", remaining: null };
if (!ONLY.length) {
  let status = null, payTo = null;
  try {
    // The payTo is read from a ONE-CENT route: a sub-cent 402 carries no
    // Algorand accept at all while the allowance is spent.
    const r = await fetch(`${TARGET}/api/solidity-scan`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: AbortSignal.timeout(15000) });
    const pr = JSON.parse(Buffer.from(r.headers.get("payment-required") || "", "base64").toString("utf8"));
    payTo = (pr.accepts || []).find((a) => String(a.network || "").startsWith(AVM_CAIP2_PREFIX))?.payTo || null;
    if (payTo) {
      const st = await (await fetch(`${FACILITATOR_URL}/sponsorship/status?wallet=${payTo}`, { signal: AbortSignal.timeout(15000) })).json();
      status = (st.chains || []).find((c) => c.chain === "algorand") || null;
    }
  } catch (e) { console.warn(`sub-cent quota read failed (${String(e.message).slice(0, 80)}) - applying the fixed cap alone`); }
  subcentPlan = (await subcentWithdrawnNow())
    ? { budget: 0, source: "withdrawn by the server", remaining: 0 }
    : subcentBudget({ status, max: SUBCENT_MAX, reserve: SUBCENT_RESERVE });
  const week = Math.floor(Date.now() / (7 * 24 * 3600 * 1000));
  tools = rotateSubcent(tools, { week, cap: subcentPlan.budget });
  const subTotal = tools.filter((t) => t.priceUsd < 0.01).length;
  console.log(`sub-cent budget: ${subcentPlan.budget} of ${subTotal} sub-cent tools this run (${subcentPlan.source}${status ? `; month ${status.usedMonth}/${status.quota} used, SU ${status.suBalance}, reserve ${SUBCENT_RESERVE} kept for buyers` : ""}; window rotates weekly)`);
}

console.log(`Algorand rail canary · target ${TARGET} · payer ${payerAddress}`);
console.log(`catalog: ${tools.length} routes · dry=${DRY} · total cap $${MAX_USD} · per-tool cap $${TOOL_MAX_USD}\n`);

// ── Sweep ─────────────────────────────────────────────────────────────────────
// ok          settled on Algorand and returned a non-empty payload
// railFail    we paid and still got a 402 AFTER a genuine (slow) settlement
//             attempt - settlement was actually refused (RAIL DEFECT)
// rateLimited a 402 that came back too fast to have reached the chain, and
//             survived one backoff-and-retry - the facilitator throttling
//             this wallet, not a rail defect (see FAST_REJECT_MS above)
// toolFail    the handler answered an error twice (a >=400 cancels settlement)
// chargedEmpty a 200 (settled) whose body was empty or unreadable: charged,
//             nothing delivered, never signed again (the header rule)
// noAvm       the live 402 offers no algorand:* accept for this tool
// skipped     over the per-tool price cap, or the total cap was reached
// unfunded    the sweep's own wallet held less USDC than the price: the run
//             stops there and exits EXIT_UNFUNDED (funding, not the rail)
const report = {
  target: TARGET, payer: payerAddress, dry: DRY,
  ok: [], railFail: [], rateLimited: [], toolFail: [], throttled: [], upstreamFail: [], noAvm: [], skipped: [], unfunded: [],
  // The runner could not reach the chain to prepare a payment, twice: no paid
  // request was sent, nothing was charged. Printed, does not fail the run.
  buyerNetwork: [],
  // Every chain node asked refused to prepare the payment (403, 429, 5xx):
  // nothing was sent or charged, and nothing was measured about the tool, so
  // it is no tool failure and no pass either. Fails the run.
  nodeRefused: [],
  // Paid requests that got no HTTP answer (see the header rule). All three
  // fail the run: the payment landed; a charge could not be ruled out; the
  // tool's last attempt got no answer with nothing charged.
  chargedNoAnswer: [], chargeUnverified: [], noAnswer: [],
  // A 200 with an empty or unreadable body: counted in the spend, fails the run.
  chargedEmpty: [],
  // A router tier found no outside seller doing its task on Algorand (a 4xx,
  // nothing settled): the seller set, not the rail. Printed, does not fail.
  noSeller: [],
  // A router tier whose seller list for Algorand was still loading after a
  // restart (a 503 before any seller was tried; nothing settled). Printed,
  // does not fail.
  catalogWarming: [],
  // Refused by OUR OWN breaker before the handler ran: nothing was measured
  // about these tools, so they are neither a pass nor a failure.
  blocked: [], aborted: null,
  spentUsd: 0, startedAt: new Date().toISOString(),
};
let processed = 0;
let capped = false;
// Runs of outcomes that observed nothing about the tool under test.
let consecutiveBlind = 0;
// Payments absent on chain when their request got no answer, read again at the
// end of the run; and the transaction ids that answered 200.
const absentPayments = [];
const deliveredTxids = new Set();
// Read at the first node whatever the sweep signs through now: the second
// serves the params read alone, and an unreadable chain fails the run.
const chainReading = (txid) => settledChainReading({ read: () => readPaymentOnChain({ txid, algodUrl: NODES.list[0], indexers: ALGORAND_INDEXERS }), sleep });

for (const t of tools) {
  if (processed >= LIMIT) break;
  const key = `${t.method} ${t.path}`;
  if (t.priceUsd > TOOL_MAX_USD) { report.skipped.push({ key, slug: t.slug, reason: `price $${t.priceUsd} > per-tool cap $${TOOL_MAX_USD}` }); continue; }
  // Outside this week's sub-cent window: recorded, never bought, never a
  // failure. It is measured next time its window comes round.
  if (t.subcentSkip) { report.skipped.push({ key, slug: t.slug, reason: "sub-cent tool outside this week's budget window (facilitator's free sponsored quota reserved for buyers)" }); continue; }

  // Paid from a prepaid credits key only (form-inbox): its 402 carries no x402
  // offer on any network, so this rail has nothing to buy.
  if (isCreditsOnlyRow(t)) { report.skipped.push({ key, slug: t.slug, reason: "paid from a credits key only: its 402 offers no x402 payment" }); continue; }

  // A bare request yields the 402 challenge, which carries BOTH the live
  // accepts and the tool's own canonical example input (the paywall precedes
  // the handler, so no valid input is needed to get it).
  let paymentRequired, exampleInput;
  try {
    const bareFetch = () => fetch(`${TARGET}${t.path}`, {
      method: t.method,
      headers: { "Content-Type": "application/json", Accept: "application/json", ...heartbeatHeaders() },
      ...(t.method === "POST" ? { body: "{}" } : {}),
      signal: AbortSignal.timeout(30000),
    });
    let bare = await bareFetch();
    // Single-retry doctrine (same as the heartbeat prober): a bare request that
    // lands inside a deploy's container switch answers 502 from the edge for
    // ~1-2 minutes. Measured 2026-08-19 run 32288638827: 16 "tool failures"
    // between 19:19:32 and 19:21:28, the deploy job ending at 19:21:19 - every
    // one a 502 on the bare request, none a tool defect. One re-probe after
    // 20s: a real outage fails both and records exactly as before.
    if (bare.status !== 402) {
      await bare.arrayBuffer().catch(() => {});
      await new Promise((r) => setTimeout(r, 20_000));
      bare = await bareFetch();
    }
    if (bare.status !== 402) {
      // A bare (UNPAID) probe that still is not a 402 after the retry: a 502/
      // 503/504 here is the edge/infra IN FRONT of the tool (the handler only
      // ever answers 402 when unpaid), never a handler defect - same
      // third-party/edge class as a paid upstream outage, so it is reported but
      // does NOT fail the run (the paid path already does this; the bare path
      // missed it, which opened #842 on a transient edge 502 for nft-holdings
      // while it was 402ing fine seconds later). Any OTHER status (400/404/500
      // with a body) is a real problem and still fails.
      const bucket = isUpstreamOutage(bare.status, "") ? report.upstreamFail : report.toolFail;
      bucket.push({ key, slug: t.slug, reason: `bare request HTTP ${bare.status} (expected 402) - twice, 20s apart` });
      console.log(`${bucket === report.upstreamFail ? "UPSTREAM" : "FAIL"} ${key.padEnd(bucket === report.upstreamFail ? 41 : 46)} bare HTTP ${bare.status} (expected 402)`);
      continue;
    }
    const bareBody = await bare.json().catch(() => undefined);
    paymentRequired = http.getPaymentRequiredResponse((n) => bare.headers.get(n), bareBody);
    // A long string in the 402's example is a placeholder (the challenge's
    // byte budget); the full example comes from /openapi.json.
    const replayable = await resolveReplayableInput(paymentRequired?.extensions?.bazaar?.info?.input || {}, { method: t.method, path: t.path, readOpenapi });
    if (!replayable) {
      report.toolFail.push({ key, slug: t.slug, reason: "the 402's example input is shortened and /openapi.json carries no full example for this route" });
      console.log(`FAIL ${key.padEnd(46)} shortened example with no full example on /openapi.json`);
      continue;
    }
    exampleInput = replayable;
    // A function-priced route (the metered tiers) quotes its 402 from the
    // BODY: the bare `{}` request above quoted the floor, the paid retry
    // below sends the example body, and the accept echoed with the payment
    // then names an amount the gate no longer derives - "requirements-
    // mismatch", filed as a rail failure for two weeks running on
    // /v1/metered/messages and /v1/metered/responses (2026-08-31, 09-07)
    // while the chat wire passed only because its example quotes the floor
    // too. So once the example is known, ask for the 402 AGAIN with the body
    // that will actually be paid, and sign against that quote. One more
    // unpaid request per POST tool; a flat-priced route quotes the same.
    if (t.method === "POST" && exampleInput.body && Object.keys(exampleInput.body).length) {
      const quoted = await fetch(`${TARGET}${t.path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", ...heartbeatHeaders() },
        body: JSON.stringify(exampleInput.body),
        signal: AbortSignal.timeout(30000),
      });
      const quotedBody = await quoted.json().catch(() => undefined);
      if (quoted.status === 402) paymentRequired = http.getPaymentRequiredResponse((n) => quoted.headers.get(n), quotedBody);
    }
  } catch (e) { report.toolFail.push({ key, slug: t.slug, reason: `challenge: ${String(e.message).slice(0, 120)}` }); continue; }

  const accepts = (paymentRequired.accepts || []).filter((a) => String(a.network || "").startsWith(AVM_CAIP2_PREFIX));
  // TWO reasons a tool legitimately advertises no AVM accept, and both are
  // imported from the server rather than restated here, so neither can drift:
  //
  //  - IDENTITY-BOUND (the memory family, my-usage) derives the caller from the
  //    signed EIP-3009 authorization, which is EVM-only.
  //  - LONG-RUNNING (the report composites and media tiers) takes 40 to 240
  //    seconds, which outlives the default AVM validity window. Settlement runs
  //    after the handler, so offering the rail would mean the work is done and
  //    the buyer is never charged.
  //
  // Anything ELSE missing the accept means the rail silently stopped being
  // offered, which is a real regression. This sweep reported three media tiers
  // as exactly that on 2026-08-24: it was right to ask, and the answer lived in
  // a local const inside server.js that it could not reach.
  // A MULTIPART ROUTE CANNOT BE DRIVEN FROM HERE, and pretending otherwise
  // manufactures a defect. The two /v1/*/audio/transcriptions routes declare
  // `bodyType: "form-data"` and a placeholder `file` part; this sweep posts
  // JSON, so the handler correctly refuses with a self-explaining 400 and the
  // sweep booked it as "settled path fine, handler did not deliver". The
  // handler was right and the sweep was wrong. Read from the seller's own
  // declaration in the challenge rather than a slug list, so a new multipart
  // route is covered the day it ships.
  //
  // It does mean the rail goes unmeasured on those routes. That is the honest
  // trade: an unmeasured route is recorded as skipped, where a fabricated
  // failure would have to be explained away every week until someone stopped
  // reading the report.
  if (String(exampleInput.bodyType || "").toLowerCase() === "form-data") {
    report.skipped.push({ key, slug: t.slug, reason: "multipart route (bodyType form-data): this sweep can only post JSON, so a 400 here would be ours" });
    continue;
  }

  //  - UPTO-ONLY (policy-finder, room-types-batch) charges for the pages it read,
  //    so its 402 offers the upto scheme alone, and upto is EVM only. The
  //    catalog row says so (x402Schemes, src/server.js), and the 402 has to
  //    agree: an offer holding any other scheme is not excused.
  const uptoOnly = isUptoOnlyRow(t) && (paymentRequired.accepts || []).length > 0 && paymentRequired.accepts.every((a) => a.scheme === "upto");
  const expectedNoAvm = isIdentityBoundRoute(t) || isLongRunningSlug(t.slug) || uptoOnly;
  if (!accepts.length) {
    // THIRD reason, and a temporary one: a sub-cent route while the server has
    // withdrawn Algorand for the facilitator's spent sub-cent allowance (it can
    // start mid-sweep, on the first refused settle, so it is asked here).
    const withdrawn = !expectedNoAvm && t.priceUsd < 0.01 && (await subcentWithdrawnNow());
    report.noAvm.push({ key, slug: t.slug, expected: expectedNoAvm || withdrawn, ...(withdrawn ? { why: "sub-cent allowance spent" } : {}) });
    continue;
  }

  const usd = Number(accepts[0].amount ?? accepts[0].maxAmountRequired) / 1e6;
  if (report.spentUsd + usd > MAX_USD) {
    capped = true;
    report.skipped.push({ key, slug: t.slug, reason: `total cap $${MAX_USD} reached` });
    continue;
  }

  if (DRY) { report.ok.push({ key, slug: t.slug, usd, dry: true }); report.spentUsd += usd; processed++; continue; }

  // Replay the tool's own documented example so a 200 means a real payload.
  const reqInit = {
    method: t.method,
    headers: { "Content-Type": "application/json", Accept: "application/json" },
  };
  let url = `${TARGET}${t.path}`;
  if (t.method === "POST") reqInit.body = JSON.stringify(exampleInput.body || {});
  else if (exampleInput.queryParams) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(exampleInput.queryParams)) if (v != null && typeof v !== "object") qs.set(k, String(v));
    const s = qs.toString();
    if (s) url += (url.includes("?") ? "&" : "?") + s;
  }

  // One complete buy: fresh signature, fresh request. Extracted so a throttled
  // attempt can be repeated after a backoff. Each call MUST sign again - an AVM
  // authorization is single-use, so replaying the first payload would be
  // refused by the replay guard rather than retried.
  const signOnce = async () => {
    const payload = await client.createPaymentPayload({ ...paymentRequired, accepts });
    const payHeaders = http.encodePaymentSignatureHeader(payload);
    // The deadline is per attempt: one signal shared by both attempts left the
    // retry of a timed-out first attempt already aborted.
    const send = () => fetch(url, {
      ...reqInit,
      signal: AbortSignal.timeout(90000),
      headers: { ...reqInit.headers, ...payHeaders, ...heartbeatHeaders(), "Access-Control-Expose-Headers": "PAYMENT-RESPONSE,X-PAYMENT-RESPONSE" },
    });
    // The signed payment's id: what the chain is asked for when the request
    // gets no answer.
    return { send, txid: avmPaymentTxid(payload) };
  };

  // One buy = up to TWO fresh attempts. Every attempt SIGNS AGAIN (an AVM
  // authorization is single-use, and a >=400 cancels settlement, so a retried
  // payment costs nothing unless it succeeds; a request with NO answer cancels
  // nothing, and is retried only once its payment is read absent on chain; a
  // 200 with an empty body is a charge and is never retried: the header rule).
  // This sweep makes ~500 sequential
  // paid buys over ~55 min; on the way, three NON-defects each fail the whole
  // weekly gate if judged on first sight (measured across runs 2026-08-19):
  //   - an edge 502 "upstream error" (Railway swapping a container mid-sweep;
  //     it hits pure-CPU tools like xml-validate too, which have no upstream);
  //   - a THIRD-PARTY upstream 5xx/timeout (Blockscout/GLEIF/OpenRouter, or a
  //     router "Seller rejected the paid retry") - their outage, buyer NOT
  //     charged (>=400 cancels settlement);
  //   - a 409 "authorization already used": two equal-priced AVM buys inside
  //     one ~50-min validity window can sign to the same txid, so the second
  //     trips the replay guard. A fresh signature in a later round is a new
  //     txid, so the retry clears it.
  // So: classify only what SURVIVES a fresh retry, and a persistent third-party
  // outage is reported but does NOT fail the run (same posture as the external
  // buyer - "a failed third-party buy never pages"). A persistent failure from
  // OUR OWN handler still fails the run.
  const attempt = async () => {
    const startedMs = Date.now();
    // A throw from the request (no HTTP answer) is shaped as an attempt that
    // carries its payment's id, so the chain can be asked what became of it. A
    // throw from SIGNING is not caught here and stays a failure on first sight.
    let signed;
    try { signed = await signOnce(); } catch (e) { if (isBuyerNetworkError(e) || isChainNodeRefusal(e)) e.buyerSide = true; throw e; }
    let paid;
    try { paid = await signed.send(); } catch (e) { return transportAttempt(e, Date.now() - startedMs, signed.txid); }
    if (paid.status === 200 && signed.txid) deliveredTxids.add(signed.txid);
    const elapsedMs = Date.now() - startedMs;
    const receiptHdr = paid.headers.get("payment-response") || paid.headers.get("x-payment-response");
    let tx = null;
    if (receiptHdr) { try { tx = JSON.parse(Buffer.from(receiptHdr, "base64").toString("utf8")).transaction; } catch { /* best-effort */ } }
    // A body that cannot be read is an empty one: on a 200 both are a charge
    // with nothing delivered.
    let unreadable = false;
    const body = await paid.text().catch(() => { unreadable = true; return ""; });
    const retryAfterS = Number(paid.headers.get("retry-after"));
    return { status: paid.status, body, unreadable, tx, txid: signed.txid, elapsedMs, retryAfterMs: Number.isFinite(retryAfterS) && retryAfterS > 0 ? retryAfterS * 1000 : null };
  };
  // What became of the payment behind an unanswered request (the header rule).
  // Returns "retry" only for a first attempt whose payment is absent on chain;
  // every other verdict is recorded here and fails the run.
  // `edge`: the attempt was an edge timeout (isEdgeTimeout), an HTTP answer
  // from the edge, not from us. Its payment is read the same way; absent on
  // the last attempt it is left to the outage split (and the recheck below).
  const settleNoAnswer = async (x, wasRetry, { edge = false } = {}) => {
    const chain = x.txid ? await chainReading(x.txid) : "unreadable";
    const verdict = noAnswerVerdict({ chain, retried: wasRetry });
    const row = { key, slug: t.slug, usd, txid: x.txid, kind: edge ? `edge-${x.status}` : x.kind, reason: `${x.body.slice(0, 140)}${wasRetry ? " (on the retry)" : ""}` };
    if (verdict === "charged") {
      report.chargedNoAnswer.push(row);
      report.spentUsd += usd;
      console.log(`FAIL ${key.padEnd(46)} CHARGED with no answer: the payment landed on chain · tx ${String(x.txid).slice(0, 10)}…`);
    } else if (verdict === "unverified") {
      report.chargeUnverified.push({ ...row, chain });
      console.log(`FAIL ${key.padEnd(46)} no answer, and the payment could not be ruled out on chain (${chain}); nothing signed again`);
    } else {
      absentPayments.push({ ...row, failedAt: Date.now(), retry: wasRetry });
      if (verdict === "no-answer" && !edge) {
        report.noAnswer.push({ ...row, edge: x.kind === "connection" });
        console.log(`FAIL ${key.padEnd(46)} no HTTP answer on the last attempt (${x.kind === "connection" ? "connection-level, edge" : x.kind}); its payment is not on chain`);
      }
    }
    return verdict;
  };
  // A throw before the paid request left (the runner could not reach the
  // chain to prepare the payment) gets one retry after a pause, and is logged
  // with its cause; a persisting one is the runner's network (buyerNetwork).
  const attemptOnce = async () => {
    try { return await attempt(); } catch (e) {
      if (!e?.buyerSide) throw e;
      console.log(`WAIT ${key.padEnd(46)} could not prepare the payment (${errorText(e, 140, cleanText)}); no paid request was sent - retrying in ${THROTTLE_BACKOFF_MS}ms`);
      if (NODES.list.length > 1) { const url = NODES.next(); await useNode(url); console.log(`NODE ${key.padEnd(46)} preparing payments through ${new URL(url).host}`); }
      await sleep(THROTTLE_BACKOFF_MS);
      return await attempt();
    }
  };
  try {
    let a = await attemptOnce();
    let out = outcomeOf(a);
    let retried = false;
    // The sweep's own wallet could not pay (isBuyerUnfunded): no retry, since
    // the same wallet cannot pass, and nothing after this can be measured.
    const unfunded = () => {
      report.unfunded.push({ key, slug: t.slug, usd, reason: String(a.body).slice(0, 160) });
      report.aborted = { afterTools: processed + 1, unmeasured: tools.length - processed - 1, consecutive: 0, why: "the sweep wallet holds less USDC than the price - nothing after this could be measured" };
      console.log(`UNFUNDED ${key.padEnd(41)} the sweep wallet holds less USDC than $${usd} - stopping; this is funding, not the rail`);
    };
    if (out === "unfunded") { unfunded(); break; }
    // An HTTP error answer gets ONE fresh retry after a real pause.
    // fast-402/throttle already meant "our own burst"; slow-402 and other
    // non-200s get the same benefit of the doubt - a rail/edge/upstream blip
    // mid-sweep must not fail a weekly gate on first sight. Only a problem
    // that SURVIVES the retry is real. A 200 with an empty body is not in this
    // block: it was charged, so nothing is signed again (nextStep).
    // An edge timeout is an answer from the edge, not from us: the origin may
    // still have settled, so the chain is read before anything is signed again.
    const step = isEdgeTimeout(a.status) ? "read-chain" : nextStep(out);
    // Set once a payment behind an edge timeout is recorded as charged or not
    // ruled out: that row is the verdict for this tool.
    let chargeRecorded = false;
    if (step === "retry" || step === "read-chain") {
      const why = out === "breaker" ? `HTTP 429 from OUR OWN settle breaker (not the seller, not a vendor)`
        : out === "fast-402" ? `HTTP 402 in ${a.elapsedMs}ms (too fast to be a settlement)`
        : out === "throttle" ? `HTTP ${a.status} (upstream throttle)`
          : out === "slow-402" ? `HTTP 402 after ${a.elapsedMs}ms`
              : out === "no-answer" ? `no HTTP answer (${a.kind}); the payment is looked up on chain before anything is signed again`
              : isEdgeTimeout(a.status) ? `HTTP ${a.status} from the edge (our origin may still have settled); the payment is looked up on chain before anything is signed again`
              : `HTTP ${a.status}: ${a.body.slice(0, 100)}`;
      // The breaker's window is minutes, so it gets the pause IT asks for
      // rather than the burst pause. Bounded, because a long Retry-After on a
      // ~500-tool sweep would otherwise run for hours.
      const waitMs = out === "breaker" ? Math.min(a.retryAfterMs ?? BREAKER_MAX_WAIT_MS, BREAKER_MAX_WAIT_MS)
        : isCatalogWarming(a.status, a.body) ? Math.min(a.retryAfterMs ?? 30_000, 60_000) : THROTTLE_BACKOFF_MS;
      console.log(`WAIT ${key.padEnd(46)} ${why} - ${step === "read-chain" ? "reading the chain" : "retrying"} in ${waitMs}ms`);
      await sleep(waitMs);
      // No answer, or an edge timeout: the payment's fate decides whether
      // anything is signed again.
      const first = out === "no-answer" ? await settleNoAnswer(a, false)
        : step === "read-chain" ? await settleNoAnswer(a, false, { edge: true })
          : "retry";
      if (first !== "retry") chargeRecorded = out !== "no-answer";
      if (first === "retry") {
        a = await attemptOnce();
        out = outcomeOf(a);
        retried = true;
        if (out === "unfunded") { unfunded(); break; }
        // The retry got no answer: the same reading, and no third attempt.
        if (out === "no-answer") { await sleep(THROTTLE_BACKOFF_MS); await settleNoAnswer(a, true); }
        else if (isEdgeTimeout(a.status)) {
          await sleep(THROTTLE_BACKOFF_MS);
          chargeRecorded = (await settleNoAnswer(a, true, { edge: true })) !== "no-answer";
        }
      }
    }

    if (out === "no-answer" || chargeRecorded) {
      // Recorded by settleNoAnswer: charged without an answer, a charge that
      // cannot be ruled out, or no answer on the last attempt. Each fails the run.
    } else if (out === "ok") {
      report.ok.push({ key, slug: t.slug, usd, tx: a.tx || null, bytes: a.body.length, ...(retried ? { recovered: true } : {}) });
      report.spentUsd += usd;
      console.log(`OK   ${key.padEnd(46)} $${usd}${a.tx ? ` · tx ${a.tx.slice(0, 10)}…` : " · (no receipt header)"}${retried ? " · recovered on retry" : ""}  [${report.ok.length}]`);
    } else if (out === "breaker") {
      // NOT a verdict about this tool. Our own breaker refused the request
      // before the handler ran, so the sweep observed nothing - recording it as
      // a throttle blamed a vendor, and recording it as a failure would blame a
      // handler that was never reached.
      report.blocked.push({ key, slug: t.slug, reason: `refused by our own settle breaker: ${String(a.body).slice(0, 140)}` });
      console.log(`BLOCKED ${key.padEnd(42)} our own settle breaker (nothing measured)`);
    } else if (out === "fast-402" || out === "throttle") {
      // Survived a real pause and is STILL the fast/throttle shape -> the
      // facilitator is rate-limiting THIS wallet's volume, not a rail defect.
      report.throttled.push({ key, slug: t.slug, reason: `HTTP ${a.status} after ${THROTTLE_BACKOFF_MS}ms backoff: ${String(a.body).slice(0, 120)}` });
      console.log(`THROTTLED ${key.padEnd(40)} still limited after backoff`);
    } else if (out === "slow-402") {
      // Took real time (>= FAST_REJECT_MS) TWICE, so the facilitator genuinely
      // attempted and refused settlement - the rail (facilitator, accept,
      // validity window, opt-in) is the fault.
      report.railFail.push({ key, slug: t.slug, usd, reason: `settlement rejected after ${a.elapsedMs}ms, twice: ${a.body.slice(0, 140) || "(empty body)"}` });
      console.log(`FAIL ${key.padEnd(46)} HTTP 402 (settlement refused, twice)`);
    } else if (out === "empty") {
      // Charged, nothing delivered (the header rule): counted, never re-signed.
      report.chargedEmpty.push({ key, slug: t.slug, usd, tx: a.tx || null, txid: a.txid || null, reason: `200 with ${a.unreadable ? "a body that could not be read" : "an empty body"}${retried ? " (on the retry)" : ""}` });
      report.spentUsd += usd;
      console.log(`FAIL ${key.padEnd(46)} CHARGED, empty answer: 200 with ${a.unreadable ? "an unreadable" : "an empty"} body · ${t.slug}${a.tx ? ` · tx ${a.tx}` : " · (no receipt header)"}; nothing signed again`);
    } else if (isCatalogWarming(a.status, a.body)) {
      report.catalogWarming.push({ key, slug: t.slug, reason: `HTTP ${a.status}: ${a.body.slice(0, 160)}${retried ? " (twice)" : ""}` });
      console.log(`WARMING ${key.padEnd(42)} HTTP ${a.status}: the server's Algorand seller list was still loading (not charged; no seller tried)`);
    } else if (isNoSellerMatched(a.status, a.body)) {
      report.noSeller.push({ key, slug: t.slug, reason: `HTTP ${a.status}: ${a.body.slice(0, 160)}${retried ? " (twice)" : ""}` });
      console.log(`NO SELLER ${key.padEnd(40)} HTTP ${a.status}: no outside seller does this task on Algorand (not charged; the seller set, not the rail)`);
    } else if (isUpstreamOutage(a.status, a.body)) {
      // Persistent third-party / edge failure: their outage, not our defect,
      // and a >=400 cancelled settlement so the buyer was never charged.
      // Reported, does NOT fail the run.
      report.upstreamFail.push({ key, slug: t.slug, reason: `HTTP ${a.status}: ${a.body.slice(0, 140)}` });
      console.log(`UPSTREAM ${key.padEnd(41)} HTTP ${a.status} (third-party/edge, not charged, twice)`);
    } else {
      // A >=400 cancels settlement (x402 settles after the handler), so we
      // were NOT charged - our own handler is the fault, the rail is fine.
      report.toolFail.push({ key, slug: t.slug, reason: `HTTP ${a.status}: ${a.body.slice(0, 160)} (twice)` });
      console.log(`FAIL ${key.padEnd(46)} HTTP ${a.status} (twice)`);
    }
    // Consecutive unmeasurable outcomes: the rail is refusing everything, or
    // our own breaker is, and either way the remaining tools tell us nothing.
    // An `ok` anywhere resets it, so an isolated failure among successes - the
    // thing this alarm exists to catch - never trips it.
    if (out === "ok") consecutiveBlind = 0;
    else if (out === "breaker" || out === "slow-402" || out === "fast-402") consecutiveBlind++;
    else consecutiveBlind = 0;
  } catch (e) {
    if (e?.buyerSide) {
      // Refused by every node asked: kept apart, since it fails the run.
      (isChainNodeRefusal(e) ? report.nodeRefused : report.buyerNetwork).push({ key, slug: t.slug, reason: `prepare: ${errorText(e, 160, cleanText)} (twice; no paid request sent)` });
      console.log(`BUYER ${key.padEnd(44)} the runner could not prepare the payment, twice (${errorText(e, 100, cleanText)}); nothing sent, nothing charged`);
      // Nothing was measured: a run of these ends the sweep as unfinished,
      // which fails it, never as a pass over tools nobody bought.
      consecutiveBlind++;
    } else {
      report.toolFail.push({ key, slug: t.slug, reason: `pay: ${errorText(e, 160, cleanText)}` });
      console.log(`FAIL ${key.padEnd(46)} pay: ${errorText(e, 120, cleanText)}`);
    }
  }

  processed++;
  if (consecutiveBlind >= ABORT_AFTER_CONSECUTIVE) {
    report.aborted = {
      afterTools: processed,
      unmeasured: tools.length - processed,
      consecutive: consecutiveBlind,
      why: "settlement, our own breaker or every chain node refused each attempt in a row - the remaining tools could not be observed",
    };
    console.log(`\nABORTED after ${processed} tools: ${consecutiveBlind} consecutive attempts measured nothing.`);
    console.log(`${report.aborted.unmeasured} tools were NOT tested. This is not a verdict about them.`);
    break;
  }
  await sleep(DELAY_MS);
}

// ── Payments that were absent when their request got no answer ───────────────
// Read again, no sooner than CHARGE_RECHECK_MS after each request failed: a
// server still inside its handler or its settle call at the first reading may
// have broadcast since. One that landed is spend, and fails the run.
for (const p of absentPayments) {
  const waitMs = p.failedAt + CHARGE_RECHECK_MS - Date.now();
  if (waitMs > 0) await sleep(waitMs);
  const delivered = deliveredTxids.has(p.txid);
  const chain = delivered ? "landed" : await chainReading(p.txid);
  const verdict = recheckVerdict({ chain, delivered });
  if (verdict === "clear") continue;
  const { failedAt, retry, ...row } = p;
  if (verdict === "charged") {
    report.chargedNoAnswer.push({ ...row, late: true });
    report.spentUsd += p.usd;
    console.log(`FAIL ${p.key.padEnd(46)} CHARGED with no answer: the payment landed after its request failed · tx ${String(p.txid).slice(0, 10)}…`);
  } else {
    report.chargeUnverified.push({ ...row, chain, late: true });
    console.log(`FAIL ${p.key.padEnd(46)} the payment behind an unanswered request could not be read again (${chain})`);
  }
}

// ── Verdict ───────────────────────────────────────────────────────────────────
report.finishedAt = new Date().toISOString();
const unexpectedNoAvm = report.noAvm.filter((n) => !n.expected);

console.log(`\n=== Algorand rail canary ===`);
const recovered = report.ok.filter((o) => o.throttledFirst).length;
if (report.chargedNoAnswer.length + report.chargeUnverified.length + report.noAnswer.length) console.log(`no HTTP answer: ${report.chargedNoAnswer.length} charged · ${report.chargeUnverified.length} not ruled out · ${report.noAnswer.length} unanswered on the last attempt (each fails the run)`);
if (report.chargedEmpty.length) console.log(`charged with an empty answer: ${report.chargedEmpty.length} (each fails the run)`);
console.log(`settled+payload: ${report.ok.length} · rail failures: ${report.railFail.length} · rate-limited: ${report.rateLimited.length} · tool failures: ${report.toolFail.length} · upstream throttles: ${report.throttled.length} · third-party outages: ${report.upstreamFail.length} · no seller for the task: ${report.noSeller.length}${recovered ? ` (${recovered} recovered on retry)` : ""}`);
if (report.blocked.length) console.log(`blocked by OUR OWN settle breaker (nothing measured, neither pass nor fail): ${report.blocked.length}`);
if (report.aborted) console.log(`ABORTED: ${report.aborted.unmeasured} tools never tested (${report.aborted.why})`);
if (report.unfunded.length) console.log(`SWEEP WALLET UNFUNDED at ${report.unfunded[0].key}: the wallet holds less USDC than the price (funding, not a rail verdict)`);
console.log(`no AVM accept: ${report.noAvm.length} (${report.noAvm.length - unexpectedNoAvm.length} expected: identity-bound, long-running, upto-only, or sub-cent while the facilitator's sub-cent allowance is spent (${report.noAvm.filter((n) => n.why).length}); ${unexpectedNoAvm.length} unexpected) · skipped: ${report.skipped.length}`);
if (capped) console.log("[TOTAL CAP REACHED]");

if (report.railFail.length) {
  console.log(`\nRAIL FAILURES (Algorand settlement refused after a genuine, slow attempt):`);
  for (const f of report.railFail) console.log(`  ${f.key} - ${f.reason}`);
}
if (report.chargedNoAnswer.length) {
  console.log(`\nCHARGED WITH NO ANSWER (the request got no HTTP answer and its payment is on chain; counted in the spend):`);
  for (const f of report.chargedNoAnswer) console.log(`  ${f.key} - $${f.usd} · tx ${f.txid}${f.late ? " (landed after the request failed)" : ""} - ${f.reason}`);
}
if (report.chargedEmpty.length) {
  console.log(`\nCHARGED, EMPTY ANSWER (a 200 whose body was empty or unreadable: the payment settled and nothing was delivered; counted in the spend, never signed again):`);
  for (const f of report.chargedEmpty) console.log(`  ${f.key} (${f.slug}) - $${f.usd} · tx ${f.tx || "(no receipt header)"} - ${f.reason}`);
}
if (report.chargeUnverified.length) {
  console.log(`\nNO ANSWER, CHARGE NOT RULED OUT (the chain could not be read for the payment, so nothing was signed again):`);
  for (const f of report.chargeUnverified) console.log(`  ${f.key} - $${f.usd} · tx ${f.txid || "(unreadable)"} · chain ${f.chain} - ${f.reason}`);
}
if (report.noAnswer.length) {
  console.log(`\nNO HTTP ANSWER ON THE LAST ATTEMPT (its payment is not on chain; our own route did not answer a paid request and the retry did not clear it):`);
  for (const f of report.noAnswer) console.log(`  ${f.key} - ${f.edge ? "connection-level (edge)" : f.kind} - ${f.reason}`);
}
if (report.blocked.length) {
  console.log(`\nBLOCKED BY OUR OWN SETTLE BREAKER (nothing was measured about these tools):`);
  for (const f of report.blocked.slice(0, 15)) console.log(`  ${f.key}`);
  if (report.blocked.length > 15) console.log(`  … ${report.blocked.length - 15} more (see the report artifact)`);
  console.log(`  This is OUR gate, not a vendor and not the seller: a wallet whose payments`);
  console.log(`  verified and then failed to settle is refused for GATEWAY_SETTLE_BREAKER_WINDOW_MS.`);
  console.log(`  It FOLLOWS real settle failures, so read the rail failures above for the cause;`);
  console.log(`  these rows are the consequence, and they are neither a pass nor a failure.`);
}
if (report.rateLimited.length) {
  console.log(`\nRATE-LIMITED (fast 402s that survived a backoff - likely the facilitator throttling this wallet's volume, not a rail defect):`);
  for (const f of report.rateLimited) console.log(`  ${f.key} - ${f.reason}`);
  console.log(`  NOTE: this sweep buys ~500 tools back to back, which no real buyer does.`);
  console.log(`  Raise CANARY_DELAY_MS or CANARY_THROTTLE_BACKOFF_MS if this recurs.`);
}
if (report.toolFail.length) {
  console.log(`\nTOOL FAILURES (settled path fine, handler did not deliver):`);
  for (const f of report.toolFail.slice(0, 40)) console.log(`  ${f.key} - ${f.reason}`);
  if (report.toolFail.length > 40) console.log(`  … ${report.toolFail.length - 40} more (see the report artifact)`);
}
if (report.throttled.length) {
  console.log(`\nUPSTREAM THROTTLES (handler fine, vendor refused us even after a backoff):`);
  for (const f of report.throttled) console.log(`  ${f.key} - ${f.reason}`);
  console.log(`  NOTE: this sweep buys every tool back to back, which no real buyer does.`);
  console.log(`  Raise CANARY_DELAY_MS or CANARY_THROTTLE_BACKOFF_MS if this recurs.`);
}
if (report.upstreamFail.length) {
  console.log(`\nTHIRD-PARTY / EDGE OUTAGES (an HTTP error answer that persisted through a fresh retry; a >=400 cancels settlement, so the buyer was NOT charged - their outage or an edge blip, not our rail/tool defect, so these do NOT fail the run):`);
  for (const f of report.upstreamFail) console.log(`  ${f.key} - ${f.reason}`);
}
if (report.catalogWarming.length) {
  console.log(`\nSELLER LIST STILL LOADING (a router tier's 503 before any seller was tried, after waiting its Retry-After once; nothing was settled, so these do NOT fail the run):`);
  for (const f of report.catalogWarming) console.log(`  ${f.key} - ${f.reason}`);
}
if (report.noSeller.length) {
  console.log(`\nNO OUTSIDE SELLER FOR THE TASK (a router tier's 4xx: nothing in the index does its task on Algorand; nothing was settled, and the seller set is not a rail defect, so these do NOT fail the run):`);
  for (const f of report.noSeller) console.log(`  ${f.key} - ${f.reason}`);
}
if (unexpectedNoAvm.length) {
  console.log(`\nUNEXPECTED: these tools offer no algorand accept and are not identity-bound:`);
  for (const n of unexpectedNoAvm) console.log(`  ${n.key} (${n.slug})`);
}

if (report.buyerNetwork.length) {
  console.log(`\nRUNNER NETWORK (the runner could not reach the chain to prepare a payment, twice; no paid request was sent and nothing was charged, so these do NOT fail the run):`);
  for (const f of report.buyerNetwork) console.log(`  ${f.key} - ${f.reason}`);
}
if (report.nodeRefused.length) {
  console.log(`\nCHAIN NODES REFUSED THE SWEEP (every node asked refused to prepare the payment; nothing sent, nothing charged, and these tools were NOT tested):`);
  for (const f of report.nodeRefused.slice(0, 15)) console.log(`  ${f.key} - ${f.reason}`);
  if (report.nodeRefused.length > 15) console.log(`  … ${report.nodeRefused.length - 15} more (see the report artifact)`);
}
// The classes that fail the run, by name, for the alert's text.
report.failedClasses = failedClasses(report, unexpectedNoAvm);
// The report is kept as a run artifact, which is public: the run's spend total stays out of it.
if (OUT) { const { spentUsd: _spent, ...kept } = report; writeFileSync(OUT, withoutNodePaths(JSON.stringify(kept, null, 2), NODES.list)); console.log(`\nwrote ${OUT}`); }

// Rail failures and tool failures are both real defects. Unexpected missing
// accepts mean the rail silently stopped being offered, which is the exact
// regression this canary exists to catch - all three fail the run.
//
// Upstream throttles deliberately do NOT. This sweep buys ~500 tools back to
// back and hits one vendor repeatedly; no real buyer produces that shape, so a
// 429 under it is our own load, not a product defect. The 2026-08-03 run failed
// on exactly this: 7 OpenAI-backed tools reported as broken while the rail was
// perfect and the handlers were fine.
//
// An alarm that reports our own burst as a defect is worse than no alarm,
// because the next real failure lands in a report people have learned to skim.
// They are still printed, and a throttle that survives a real backoff is worth
// reading - it just does not page.
// Third-party/edge outages (report.upstreamFail) are deliberately excluded:
// each is an HTTP error ANSWER that persisted through a fresh retry, so the
// buyer was never charged and the fault is a vendor or the edge, not our rail
// or handler - same doctrine as the external buyer. They are printed above so
// a spike is still visible. A request with NO answer is never in that bucket:
// charged, not ruled out, or unanswered on the last attempt, it fails the run
// (header rule). So does a 200 with an empty body: it was charged.
const noAnswerBad = report.chargedNoAnswer.length + report.chargeUnverified.length + report.noAnswer.length;
const bad = report.railFail.length + report.toolFail.length + unexpectedNoAvm.length + noAnswerBad + report.chargedEmpty.length + report.nodeRefused.length;
// The sweep's own wallet ran short: a real defect seen before that still fails
// the run; otherwise the run exits EXIT_UNFUNDED, which the workflow files as
// funding and never as a rail failure.
if (report.unfunded.length && !bad) {
  console.error(`\nUNFUNDED: the sweep wallet holds less USDC than ${report.unfunded[0].key} costs; ${report.aborted?.unmeasured ?? 0} of ${tools.length} tools were never tested. Fund the wallet and re-run. This is not a rail verdict.`);
  process.exit(EXIT_UNFUNDED);
}
// A sweep that aborted measured only part of the catalog. Saying "pass" over a
// partial sweep is the flattering failure this whole script exists to avoid, so
// an abort fails the run whether or not it also recorded a defect.
if (report.aborted && !bad) {
  console.error(`\nFAIL: the sweep could not be completed - ${report.aborted.unmeasured} of ${tools.length} tools were never tested.`);
  process.exit(1);
}
if (bad) { console.error(`\nFAIL: ${bad} problem(s) on the Algorand rail.${report.aborted ? ` Sweep ABORTED with ${report.aborted.unmeasured} tools never tested.` : ""}`); process.exit(1); }
// A pass says something was bought: a run whose every payment failed to be
// prepared, for whatever reason, measured nothing.
if (!DRY && !report.ok.length) {
  console.error(`\nFAIL: nothing was bought (${report.buyerNetwork.length} payment(s) could not be prepared, ${report.skipped.length} tool(s) skipped, ${report.noAvm.length} without an Algorand offer), so nothing was tested.`);
  process.exit(1);
}
console.log(`\nPASS: every attempted tool settled on Algorand and returned a payload.${report.buyerNetwork.length ? ` ${report.buyerNetwork.length} were not tested (the runner's network).` : ""}`);
