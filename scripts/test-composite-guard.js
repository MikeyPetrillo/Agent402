// Unit test for the composite-spend guard (research/dossier upstream-drain
// protection). Offline, fast, in CI.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serverSource } from "./lib/server-source.js";
process.env.COMPOSITE_GUARD_MAX_FAILS = "3";
process.env.COMPOSITE_GUARD_WINDOW_MS = "60000";
process.env.COMPOSITE_GUARD_BLOCK_MS = "600";
process.env.COMPOSITE_GUARD_GLOBAL_MAX_FAILS = "6";
process.env.COMPOSITE_GUARD_GLOBAL_PAUSE_MS = "700";
process.env.COMPOSITE_GUARD_HARD_MAX = "6";

const g = await import("../src/composite-spend-guard.js");
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? "ok" : "NOT OK") + " - " + m); };

const P = "0xPayerAAA";
ok(!g.compositeGuardBlocked(P), "a clean payer is not blocked");
ok(!g.compositeGuardBlocked(null), "a null/unknown payer is never blocked (no false-positive)");

g.recordCompositeSpendFailure(P);
g.recordCompositeSpendFailure(P);
ok(!g.compositeGuardBlocked(P), "2 failures (under the threshold of 3) does NOT block");
g.recordCompositeSpendFailure(P);
ok(g.compositeGuardBlocked(P), "the 3rd spend-then-fail BLOCKS the payer");

// A settled run is an outcome in the window, not an eraser: a payer whose
// failures outnumber its settled runs is blocked at MAX_FAILS.
const Q = "0xPayerBBB";
g.recordCompositeSpendFailure(Q);
g.recordCompositeSpendFailure(Q);
g.recordCompositeSpendSuccess(Q); // a genuine paid success
g.recordCompositeSpendFailure(Q);
ok(g.compositeGuardBlocked(Q), "3 failures against 1 settled run block: a success does not erase the failures before it");
// An honest payer with many settled runs is not cut off by a few failures.
const H = "0xPayerHonest";
for (let i = 0; i < 10; i++) g.recordCompositeSpendSuccess(H);
for (let i = 0; i < 5; i++) g.recordCompositeSpendFailure(H);
ok(!g.compositeGuardBlocked(H), "5 failures against 10 settled runs do NOT block (failures are under half the outcomes)");
// Alternating one paid run and one unpaid run never passes the share, so the
// hard cap bounds it.
const A = "0xPayerAlternating";
let blockedAt = 0;
for (let i = 1; i <= 20 && !blockedAt; i++) {
  g.recordCompositeSpendSuccess(A);
  g.recordCompositeSpendFailure(A);
  if (g.compositeGuardBlocked(A)) blockedAt = i;
}
ok(blockedAt === 6, `alternating paid and unpaid runs 1:1 is blocked at the hard cap of 6 failures (blocked at ${blockedAt || "never"})`);

// EVERY composite that fans out to metered upstream must be guarded, or its
// agent path is an unguarded upstream-drain. Locks the class so a new expensive
// product can't ship outside the guard (token-risk spends REAL chain money).
const EXPECTED = [
  "research", "research-pro", "research-max", "dossier", "dossier-max",
  "fund-report", "fund-report-max", "domain-audit", "domain-audit-pro",
  "token-risk", "token-risk-pro",
  "recall-report", "contractor-report", "insider-report", "market-brief", "token-brief", "ticker-pack", "filing-report", "linkedin-article", "room-types-batch",
  "v1-images-fast", "v1-images-pro", "v1-images-edit", "v1-images-edit-pro", "v1-videos", "image-animate", "v1-videos-clip", "image-animate-clip", "v1-videos-clip-lite",
  "decide-execute",
];
ok(EXPECTED.every((s) => g.EXPENSIVE_COMPOSITE_SLUGS.has(s)), "every expensive composite slug (research/dossier/fund/domain/token-risk/recall/insider/market-brief) is covered");
ok(g.EXPENSIVE_COMPOSITE_SLUGS.size === EXPECTED.length, "the guard set matches the expected composites exactly (no drift)");
ok(!g.EXPENSIVE_COMPOSITE_SLUGS.has("uuid"), "cheap tools are NOT in the guard set");

// Global burst alarm: unsettled runs across every key are counted and
// reported (the unsettledReports word, a log line). It refuses nobody.
g._compositeGuardReset();
ok(!g.compositeGuardGlobalAlarm() && (await g.compositeGuardAlarmStatus()).status === "ok", "the alarm starts clear: the word reads ok");
for (let i = 0; i < 5; i++) g.recordCompositeSpendFailure(`0xRotating${i}`);
ok(!g.compositeGuardGlobalAlarm() && (await g.compositeGuardAlarmStatus()).status === "ok", "5 failures across 5 keys: below the global threshold of 6");
{
  const warned = [], warn0 = console.warn;
  console.warn = (...a) => { warned.push(a.join(" ")); };
  try { g.recordCompositeSpendFailure(null); } finally { console.warn = warn0; } // an unkeyed failure still counts globally
  ok(g.compositeGuardGlobalAlarm(), "the 6th spend-then-fail (any key, even unkeyed) raises the alarm");
  ok(warned.length === 1 && /\[composite-guard\] 6 unsettled report or media run\(s\) inside .* unsettledReports reads burst until .*no request is refused/.test(warned[0]) && !/0x/.test(warned[0]), `one log line says what was counted and that nothing is refused, with no key (${warned[0]})`);
}
const pubWord = await g.compositeGuardAlarmStatus(), opWord = await g.compositeGuardAlarmStatus({ full: true });
ok(JSON.stringify(pubWord) === JSON.stringify({ status: "burst" }), `publicly the word only (${JSON.stringify(pubWord)})`);
ok(opWord.status === "burst" && opWord.threshold === 6 && opWord.trips === 1 && typeof opWord.until === "string" && !/0x/.test(JSON.stringify(opWord)), `the operator read adds counts, never a key (${JSON.stringify(opWord)})`);
// While the alarm is up: a buyer with no failures of its own is not blocked,
// and (the control) a buyer with three of its own is.
ok(!g.compositeGuardBlocked("0xFreshDuringAlarm"), "during the alarm a buyer with no failures of its own is not blocked");
for (let i = 0; i < 3; i++) g.recordCompositeSpendFailure("0xOwnFailures");
ok(g.compositeGuardBlocked("0xOwnFailures"), "control: during the alarm the per-buyer rule still blocks a buyer with three failures of its own");
await new Promise((r) => setTimeout(r, 750));
ok(!g.compositeGuardGlobalAlarm() && (await g.compositeGuardAlarmStatus()).status === "ok", "the word returns to ok after its window");
// Plan execution keeps the per-buyer bound and does not feed the report alarm.
g._compositeGuardReset();
ok(g.OWN_GLOBAL_BOUND_SLUGS.has("decide-execute"), "decide-execute carries its own global bound");
for (let i = 0; i < 20; i++) g.recordCompositeSpendFailure(`0xExec${i}`, { global: false });
ok(!g.compositeGuardGlobalAlarm(), "20 decide-execute failures from 20 wallets do NOT raise the report alarm");
for (let i = 0; i < 3; i++) g.recordCompositeSpendFailure("0xExecOne", { global: false });
ok(g.compositeGuardBlocked("0xExecOne"), "...but one wallet failing repeatedly is still blocked per key");
g._compositeGuardReset();

// Usage telemetry accumulates per slug.
g.recordCompositeUsage({ slug: "research", upstreamUsd: 0.25, ok: true, priceUsd: 5 });
g.recordCompositeUsage({ slug: "research", upstreamUsd: 0, ok: false, priceUsd: 5 });
const st = g._compositeGuardState();
ok(st.usage.runs === 2 && st.usage.ok === 1 && st.usage.bySlug.research.upstreamUsd === 0.25, "composite usage telemetry counts runs/outcomes/upstream per slug");

// Long-running composites are advertised on EVM exact ONLY (settle-after-handler
// on SVM/AVM/Tempo fails by construction: blockhash / round / credential expiry).
const { acceptsForItem } = await import("../src/payments.js");
const rails = { evmCaip2: ["eip155:8453"], svmCaip2: ["solana:mainnet"], stellarCaip2: ["stellar:pubnet"], avmCaip2: ["algorand:mainnet"], uptoCaip2: [], walletAddress: "0x" + "1".repeat(40), solanaWallet: "So1", stellarWallet: "GST", algorandWallet: "ALG" };
const slow = acceptsForItem({ slug: "research", price: "$5", longRunning: true }, rails);
const fast = acceptsForItem({ slug: "uuid", price: "$0.001" }, rails);
ok(slow.every((a) => a.network.startsWith("eip155:")) && slow.length === 1, "a longRunning composite advertises EVM exact only");
const onlyBase = acceptsForItem({ slug: "decide-execute", price: "$0.01", longRunning: true, onlyNetworks: ["eip155:8453"] }, { ...rails, evmCaip2: ["eip155:8453", "eip155:137"] });
ok(onlyBase.length === 1 && onlyBase[0].network === "eip155:8453", "a tool naming onlyNetworks is offered on those networks alone");
ok(fast.some((a) => a.network.startsWith("solana:")) && fast.some((a) => a.network.startsWith("algorand:")), "a normal tool still advertises every configured rail");

// A 402 from a FACILITATOR billing refusal COUNTS here. A composite is EVM
// exact only (above), so the Algorand sub-cent refusal the offer gate
// withdraws (src/avm-sponsorship.js) never reaches it, and on an EVM rail
// nothing withdraws a refused offer: the guard's per-payer bound stops one
// buyer's run of served, never-charged reports, and its alarm reports a lapse
// that reaches many buyers. The predicate itself is pinned too, since the settle breaker words
// its 429 with it.
{
  const { isBillingRefusalReceipt } = await import("../src/payment-reject.js");
  ok(isBillingRefusalReceipt({ success: false, errorReason: "free_tier_exhausted" }), "a free_tier_exhausted receipt is a billing refusal");
  ok(isBillingRefusalReceipt({ success: false, errorReason: "subcent_quota_exceeded" }), "so is subcent_quota_exceeded");
  ok(isBillingRefusalReceipt({ success: false, errorReason: "unexpected_settle_error", errorMessage: "Facilitator settle failed (403): payment required: buy more credits" }), "so is a credits wall named only in the message of a generic reason");
  ok(!isBillingRefusalReceipt({ success: false, errorReason: "insufficient_funds" }), "insufficient_funds is the buyer's");
  ok(!isBillingRefusalReceipt({ success: false, errorReason: "transaction_failed", errorMessage: "rpc quota exceeded" }), "a payment verdict (transaction_failed) is never relabelled by words in its message");
  ok(!isBillingRefusalReceipt({ success: true, errorReason: "free_tier_exhausted" }) && !isBillingRefusalReceipt(null), "a settled or absent receipt is never one");
  const { readFileSync } = await import("node:fs");
  const server = serverSource();
  const from = server.indexOf("if (await compositeGuardBlocked(guardKey))");
  const listener = server.slice(from, server.indexOf("let cacheKey = null;", from));
  ok(/else if \(st === 402 \|\| st >= 500 \|\| \(st >= 400 && spentBeforeAnswer\(req\)\)\) recordCompositeSpendFailure\(guardKey, \{ global: !ownGlobalBound \}\);/.test(listener), "the composite finish listener counts every 402 and 5xx, billing refusals included, and a 4xx after the run spent upstream (a batch input refused mid-run)");
  ok(!/compositeGuardGlobalPaused|compositeGuardGlobalAlarm\(|Premium report generation is briefly paused/.test(server), "the dispatcher consults no global pause or alarm and carries no pause message: no buyer is refused for other buyers' unsettled runs");
  ok(/unsettledReports: await compositeGuardAlarmStatus\(\{ full \}\)/.test(server), "the alarm is read by /api/gateway-status only");
  const guardSrc = readFileSync(new URL("../src/composite-spend-guard.js", import.meta.url), "utf8");
  ok(!/flag(Set|Get)\("cg-pause"/.test(guardSrc), "the guard neither writes nor reads the earlier build's pause flag");
  ok(!/isBillingRefusalReceipt|isWithdrawnSubcentRefusal/.test(listener), "...with no billing exemption anywhere in it");
}

await new Promise((r) => setTimeout(r, 700));
ok(!g.compositeGuardBlocked(P), "the block lifts after BLOCK_MS (temporary, not permanent)");

{
  const { readFileSync } = await import("node:fs");
  const server = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
  const a = server.indexOf("if (st === 200 && (req.__externalSpends || []).some((h) => h?.withheld === true)) recordCompositeSpendFailure(guardKey");
  ok(a > 0 && server.indexOf("else if (st === 200) recordCompositeSpendSuccess(guardKey)") > a, "a 200 whose run paid for a withheld answer counts as unpaid spend, never as a success");
}
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
