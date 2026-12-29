// /api/gateway-status is PUBLIC and must publish verdicts, never figures.
//
// The rule was already written for the OpenRouter leg - "bucketed status,
// numbers never exposed" - and the spend counters added later did not honour
// it. Before this guard the unauthenticated response carried xDataSpend's
// capUsd and spentUsd, a second search provider's daily cap and funded and
// remaining dollars, and upstreamBudgets' exact daily ceiling for SEVEN
// vendors.
//
// Why that is worse than untidy: a published ceiling is an attack plan. A
// reader who sees `capUsd: 1` beside `spentUsd: 0.80` knows how few calls
// remain before a paid product refuses for the rest of the UTC day, and can
// spend pennies to get there. The seven vendor budgets are a map of which door
// is cheapest to push on.
//
// The operator still sees everything - the figures are needed to act - and an
// operator-authed read is never cached.
import "./lib/file-mode.js"; // file backends: never the caller's database or Redis
import { bootServer } from "./lib/boot-server.js";
import { createServer } from "node:http";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const TOKEN = "privacy-test-operator-token-0123456789";
// A watched funding wallet (src/funding-watch.js), read from a local stand-in
// for the Tempo RPC: an example address holding 7.5, line 5.
const WATCHED = "0x000000000000000000000000000000000000dEaD";
let watchReads = 0;
const rpcStub = createServer((req, res) => {
  let body = ""; req.on("data", (d) => { body += d; });
  req.on("end", () => {
    let j = {}; try { j = JSON.parse(body); } catch {}
    const mine = j.method === "eth_call" && String(j.params?.[0]?.data || "").toLowerCase().endsWith(WATCHED.slice(2).toLowerCase());
    if (mine) watchReads++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(mine ? { jsonrpc: "2.0", id: j.id, result: "0x" + (7_500_000).toString(16).padStart(64, "0") } : { jsonrpc: "2.0", id: j.id, error: { message: "not served" } }));
  });
});
await new Promise((r) => rpcStub.listen(0, "127.0.0.1", r));
const srv = await bootServer({
  stores: "gateway-status-privacy",
  timeoutMs: 60_000,
  env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false",
         AGENT402_OPERATOR_TOKEN: TOKEN, SOR_EVM_CHAINS: "", X_BEARER_TOKEN: "t",
         TEMPO_RPC_URL: `http://127.0.0.1:${rpcStub.address().port}`,
         FUNDING_WATCH_ADDRESSES: `canary-example:tempo:${WATCHED}:5` },
});
const base = srv.url;

const pub = await fetch(`${base}/api/gateway-status`);
const pubBody = await pub.json();
const opRes = await fetch(`${base}/api/gateway-status`, { headers: { "X-Operator-Token": TOKEN } });
const opBody = await opRes.json();

// --- the ledgers' local dead-letter: one word publicly, counts for the operator ---
ok(pubBody?.ledgerDeadLetter?.status === "off" && Object.keys(pubBody.ledgerDeadLetter).join(",") === "status", `ledgerDeadLetter publishes its word only (${JSON.stringify(pubBody?.ledgerDeadLetter)}; off without a state database)`);
ok(opBody?.ledgerDeadLetter?.status === "off" && typeof opBody?.ledgerDeadLetter?.sales?.onDisk === "number", "the operator view of ledgerDeadLetter carries the counts");
ok(["sales", "refunds", "checkoutFinals", "subscriptions", "decide", "outbound"].every((n) => typeof opBody?.ledgerDeadLetter?.[n]?.onDisk === "number"), `the operator view counts every local money journal (${Object.keys(opBody?.ledgerDeadLetter || {}).join(",")})`);

// --- first-time payment recipients: one word publicly, the window and counts for the operator, an address nowhere ---
ok(["ok", "new", "burst", "unknown"].includes(pubBody?.outboundDestinations?.status) && Object.keys(pubBody.outboundDestinations).join(",") === "status", `outboundDestinations publishes its word only (${JSON.stringify(pubBody?.outboundDestinations)})`);
ok(typeof opBody?.outboundDestinations?.windowHours === "number" && typeof opBody?.outboundDestinations?.burstOver === "number" && !JSON.stringify(opBody.outboundDestinations).match(/0x[0-9a-f]{40}/i), `the operator view of outboundDestinations carries the window and the threshold and no address (${JSON.stringify(opBody?.outboundDestinations)})`);

// --- the EVM spending wallet off Base: "off" with no chain in SOR_EVM_CHAINS, one word only ---
ok(pubBody?.upstreamBuyerEvm?.status === "off" && Object.keys(pubBody.upstreamBuyerEvm).join(",") === "status", `upstreamBuyerEvm reads off with no chain enabled (${JSON.stringify(pubBody?.upstreamBuyerEvm)})`);

// --- the Robinhood settler word: one word publicly; off without an order (no relayer key here) ---
ok(pubBody?.robinhoodSettler?.status === "off" && Object.keys(pubBody.robinhoodSettler).join(",") === "status", `robinhoodSettler publishes its word only (${JSON.stringify(pubBody?.robinhoodSettler)})`);
ok(opBody?.robinhoodSettler?.status === "off", `the operator view reads the same word without an order (${JSON.stringify(opBody?.robinhoodSettler)})`);
// --- the replay guard's shared-store word: one word publicly (ok with nothing missed), the counts for the operator ---
ok(pubBody?.replayStore?.status === "ok" && pubBody.replayStore.alert === "ok" && Object.keys(pubBody.replayStore).join(",") === "status,alert", `replayStore publishes its two words only (${JSON.stringify(pubBody?.replayStore)})`);
ok(opBody?.replayStore?.status === "ok" && typeof opBody?.replayStore?.pending === "number" && typeof opBody?.replayStore?.consumedWriteFailures === "number", `the operator view of replayStore carries the counts (${JSON.stringify(opBody?.replayStore)})`);
// --- the subscription renewal word:one word publicly; off with no wallet-billed subscription engine here ---
ok(pubBody?.subscriptionRenewals?.status === "off" && Object.keys(pubBody.subscriptionRenewals).join(",") === "status", `subscriptionRenewals publishes its word only (${JSON.stringify(pubBody?.subscriptionRenewals)})`);
ok(pubBody?.mppSubscriptions?.status === "off" && Object.keys(pubBody.mppSubscriptions).join(",") === "status", `mppSubscriptions publishes its word only, off without the engine configured (${JSON.stringify(pubBody?.mppSubscriptions)})`);
ok(pubBody?.openMeteo?.status === "off" && Object.keys(pubBody.openMeteo).join(",") === "status" && opBody?.openMeteo?.status === "off", `openMeteo publishes its word only, off without a key (${JSON.stringify(pubBody?.openMeteo)})`);
ok(pubBody?.xSearchAuthors?.status === "ok" && Object.keys(pubBody.xSearchAuthors).join(",") === "status", `xSearchAuthors publishes its word only (${JSON.stringify(pubBody?.xSearchAuthors)})`);
ok(opBody?.xSearchAuthors?.status === "ok" && typeof opBody?.xSearchAuthors?.authorReadsToday === "number" && typeof opBody?.xSearchAuthors?.alertAbove === "number", `the operator view of xSearchAuthors carries the day's count and the mark (${JSON.stringify(opBody?.xSearchAuthors)})`);
ok(opBody?.subscriptionRenewals?.status === "off", `the operator view reads the same word without a subscription engine (${JSON.stringify(opBody?.subscriptionRenewals)})`);
ok(pubBody?.directUpstream?.status === "off" && Object.keys(pubBody.directUpstream).join(",") === "status" && opBody?.directUpstream?.status === "off" && Object.keys(opBody.directUpstream).join(",") === "status", `directUpstream publishes its word only, on both views (${JSON.stringify(pubBody?.directUpstream)})`);
for (const k of ["directUpstreamSpend", "directUpstreamBalance"]) ok(pubBody?.[k]?.status === "off" && Object.keys(pubBody[k]).join(",") === "status" && opBody?.[k]?.status === "off", `${k} publishes its word only (${JSON.stringify(pubBody?.[k])})`);
// refundsOwed: the word and where the debt is (ledger, card), words only; the counts on the operator view.
ok(Object.keys(pubBody?.refundsOwed || {}).join(",") === "status,ledger,card" && Object.values(pubBody.refundsOwed).every((v) => typeof v === "string" && /^[a-z]+$/.test(v)) && typeof opBody?.refundsOwed?.cardPendingCount === "number", `refundsOwed publishes three words only; the operator view counts (${JSON.stringify(pubBody?.refundsOwed)})`);

// --- tool and upstream failure words: one word each publicly, rows for the operator ---
for (const k of ["toolFailures", "upstreamHealth"]) {
  ok(["ok", "degraded", "failing", ...(k === "upstreamHealth" ? ["unanswered"] : [])].includes(pubBody?.[k]?.status) && Object.keys(pubBody[k]).join(",") === "status", `${k} publishes its word only (${JSON.stringify(pubBody?.[k])})`);
}
ok(["ok", "low", "unknown", "refused", "demoted"].includes(pubBody?.facilitatorFunds?.status) && Object.keys(pubBody.facilitatorFunds).join(",") === "status,alert" && ["ok", "sustained"].includes(pubBody.facilitatorFunds.alert), `facilitatorFunds publishes its word and its alert word only (${JSON.stringify(pubBody?.facilitatorFunds)})`);
ok(Array.isArray(opBody?.toolFailures?.tools) && Array.isArray(opBody?.upstreamHealth?.upstreams) && typeof opBody?.facilitatorFunds?.refusals1h === "number", "the operator view of the failure words carries the rows and counts");
ok(["ok", "low", "empty", "unknown", "off"].includes(pubBody?.solanaFeePayer?.status) && Object.keys(pubBody.solanaFeePayer).join(",") === "status", `solanaFeePayer publishes its word only (${JSON.stringify(pubBody?.solanaFeePayer)})`);
ok(Array.isArray(opBody?.solanaFeePayer?.feePayers), `the operator view of solanaFeePayer carries the fee payer rows (${JSON.stringify(opBody?.solanaFeePayer)})`);
ok(["ok", "degraded"].includes(pubBody?.toolAnswers?.status) && Object.keys(pubBody.toolAnswers).join(",") === "status", `toolAnswers publishes its word only (${JSON.stringify(pubBody?.toolAnswers)})`);
ok(Array.isArray(opBody?.toolAnswers?.tools), "the operator view of toolAnswers carries its rows");
ok(["ok", "repeating"].includes(pubBody?.containedTurns?.status) && Object.keys(pubBody.containedTurns).join(",") === "status", `containedTurns publishes its word only (${JSON.stringify(pubBody?.containedTurns)})`);
ok(Array.isArray(opBody?.containedTurns?.repeating) && ["ok", "repeating"].includes(opBody?.containedTurns?.status), "the operator view of containedTurns carries the repeating names");
ok(pubBody?.brokenListings?.status === "ok" && Object.keys(pubBody.brokenListings).join(",") === "status", `brokenListings publishes its word only (${JSON.stringify(pubBody?.brokenListings)})`);
ok(["ok", "starting", "stuck", "off"].includes(pubBody?.directorySaving?.status) && Object.keys(pubBody.directorySaving).join(",") === "status" && opBody?.directorySaving?.status === pubBody.directorySaving.status, `directorySaving publishes its word only (${JSON.stringify([pubBody?.directorySaving, opBody?.directorySaving])})`);
ok(["ok", "low", "full", "unknown"].includes(pubBody?.submissionSlots?.status) && [pubBody, opBody].every((b) => Object.keys(b?.submissionSlots || {}).join(",") === "status"), `submissionSlots publishes its word only, on both views (${JSON.stringify([pubBody?.submissionSlots, opBody?.submissionSlots])})`);
ok(opBody?.brokenListings?.status === "ok" && typeof opBody.brokenListings.origins === "number" && typeof opBody.brokenListings.indexedOrigins === "number" && typeof opBody.brokenListings.widespreadMin === "number" && !/https?:\/\//.test(JSON.stringify(opBody.brokenListings)), `the operator view of brokenListings carries the window's counts and rule, never an origin (${JSON.stringify(opBody?.brokenListings)})`);
// FREE_MODE verifies no payment, so nothing is watched: the word reads off on both views.
ok(pubBody?.topBuyerFailures?.status === "off" && Object.keys(pubBody.topBuyerFailures).join(",") === "status" && opBody?.topBuyerFailures?.status === "off", `topBuyerFailures publishes its word only, off in FREE_MODE (${JSON.stringify(pubBody?.topBuyerFailures)})`);
ok(pubBody?.onchainSqlBusy?.status === "off" && Object.keys(pubBody.onchainSqlBusy).join(",") === "status" && opBody?.onchainSqlBusy?.status === "off", `onchainSqlBusy publishes its word only, off in FREE_MODE (${JSON.stringify(pubBody?.onchainSqlBusy)})`);
ok(["ok", "refusing"].includes(pubBody?.buyerRefusals?.status) && Object.keys(pubBody.buyerRefusals).join(",") === "status", `buyerRefusals publishes its word only (${JSON.stringify(pubBody?.buyerRefusals)})`);
ok(typeof opBody?.buyerRefusals?.refusalsWindow === "number" && typeof opBody?.buyerRefusals?.refusals24h === "number", "the operator view of buyerRefusals carries the counts");
ok([pubBody, opBody].every((x) => x?.unpaidBatches?.status === "ok" && Object.keys(x.unpaidBatches).join(",") === "status"), `unpaidBatches publishes its word only (${JSON.stringify(pubBody?.unpaidBatches)})`);
for (const w of ["settleFailures", "unsettledReports"]) {
  ok(pubBody?.[w]?.status === "ok" && Object.keys(pubBody[w]).join(",") === "status", `${w} publishes its word only (${JSON.stringify(pubBody?.[w])})`);
  ok(opBody?.[w]?.status === "ok" && typeof opBody[w].threshold === "number" && typeof opBody[w].trips === "number", `the operator view of ${w} carries the counts (${JSON.stringify(opBody?.[w])})`);
}
// --- balance reads behind the in-flight coverage check: its word and the pagers' second word publicly; the counts are the operator's inflightCover ---
ok(["ok", "off"].includes(pubBody?.coverageReads?.status) && Object.keys(pubBody.coverageReads).join(",") === "status,alert" && pubBody.coverageReads.alert === "ok" && !("inflightCover" in pubBody), `coverageReads publishes its two words only, and no counts (${JSON.stringify(pubBody?.coverageReads)})`);
ok(opBody?.coverageReads?.status === pubBody?.coverageReads?.status && Object.keys(opBody.coverageReads).join(",") === "status,alert" && typeof opBody?.inflightCover?.runsInFlight === "number", `the operator view reads the same words, with the counts under inflightCover (${JSON.stringify(opBody?.coverageReads)})`);

// --- the late-settlement book: one word publicly, on both views ---
ok(["ok", "near_capacity", "full", "unresolved"].includes(pubBody?.lateSettlements?.status) && Object.keys(pubBody.lateSettlements).join(",") === "status" && Object.keys(opBody?.lateSettlements || {}).join(",") === "status", `lateSettlements publishes its word only (${JSON.stringify(pubBody?.lateSettlements)})`);

// --- the CDN origin secret: one word publicly (off without CDN_PROXY), counts and the secret's presence for the operator ---
ok(pubBody?.cdnOrigin?.status === "off" && Object.keys(pubBody.cdnOrigin).join(",") === "status", `cdnOrigin publishes its word only (${JSON.stringify(pubBody?.cdnOrigin)})`);
ok(opBody?.cdnOrigin?.status === "off", "the operator view of cdnOrigin carries the same word while the resolver is off");

// --- the Tempo direct-mode screen word appears only while direct mode is mounted ---
ok(!("sanctionsScreen" in pubBody) && !("sanctionsScreen" in opBody), "no sanctionsScreen field without Tempo direct mode (scripts/test-sanctions-screen.js covers the direct-mode words)");

// --- Redis persistence: one word publicly, the INFO fields for the operator ---
ok(pubBody?.redisPersistence?.status === "unknown" && Object.keys(pubBody.redisPersistence).join(",") === "status", `redisPersistence publishes its word only (${JSON.stringify(pubBody?.redisPersistence)}; unknown without REDIS_URL)`);
ok(opBody?.redisPersistence?.status === "unknown" && opBody?.redisPersistence?.reason === "no_redis_url" && "fields" in (opBody?.redisPersistence || {}), `the operator view of redisPersistence carries the reason and the fields (${JSON.stringify(opBody?.redisPersistence)})`);
ok(opBody?.ledgerDeadLetter?.journalRedis && typeof opBody.ledgerDeadLetter.journalRedis.backend === "string" && "reason" in opBody.ledgerDeadLetter.journalRedis, `the operator view of ledgerDeadLetter says where a new journal entry lands and why (${JSON.stringify(opBody?.ledgerDeadLetter?.journalRedis)})`);

// --- Solana history reads: one word publicly, per-lane counts for the operator ---
ok(typeof pubBody?.solanaHistory?.status === "string" && Object.keys(pubBody.solanaHistory).join(",") === "status", `solanaHistory publishes its word only (${JSON.stringify(pubBody?.solanaHistory)})`);
ok(opBody?.solanaHistory && typeof opBody.solanaHistory.lanes === "object" && "publicShare" in opBody.solanaHistory, "the operator view of solanaHistory carries the per-lane counts");
ok(typeof opBody?.solanaHistory?.backgroundShare?.budget === "number" && typeof opBody.solanaHistory.heldForBudget === "number" && typeof opBody.solanaHistory.activity?.scans === "number" && typeof opBody.solanaHistory.activityStore?.waiting === "number",
  `the operator view of solanaHistory carries the background share, the held reads and the activity scan and store counts (${JSON.stringify(opBody?.solanaHistory?.backgroundShare)})`);
{
  // The on-chain data provider's budget row: the day's count with where it was read, its callers, and a week of days. Operator only.
  const a = opBody?.upstreamBudgets?.upstreams?.alchemy;
  ok(a && typeof a.processCallsToday === "number" && typeof a.shared === "boolean" && a.callersToday && typeof a.callersToday === "object" && Array.isArray(a.history) && a.history.length === 8 && a.history.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.day) && typeof d.calls === "number"),
    `the operator view of upstreamBudgets carries the provider's callers today and today plus seven days of history (${a?.history?.length} days)`);
  ok(!/callersToday|processCallsToday|"history"|backgroundShare|activityStore/.test(JSON.stringify(pubBody)), "the public response carries none of them");
}
ok(typeof pubBody?.evmLogs?.status === "string" && Object.keys(pubBody.evmLogs).join(",") === "status", `evmLogs publishes its word only (${JSON.stringify(pubBody?.evmLogs)})`);
ok(opBody?.evmLogs && typeof opBody.evmLogs.callers === "object" && typeof opBody.evmLogs.leaderboardLogCache === "object" && typeof opBody.evmLogs.activityScan === "object", "the operator view of evmLogs carries the per-caller counts, the board's log cache and the activity scans");

// --- the money fields, by name ---------------------------------------------
const MONEY = /"(capUsd|spentUsd|budget|callsToday|fundedUsd|remainingUsd|spentSinceRestartUsd|refusedToday|lowBelowFraction)":\s*-?[0-9]/;
ok(!MONEY.test(JSON.stringify(pubBody)),
  `the PUBLIC response carries no spend, cap, budget or balance figure${MONEY.test(JSON.stringify(pubBody)) ? ` (found ${JSON.stringify(pubBody).match(MONEY)[0]})` : ""}`);
ok(MONEY.test(JSON.stringify(opBody)), "the OPERATOR response still carries them - the figures are what you act on");

// --- the verdict survives, or the alarm is useless -------------------------
for (const k of ["xDataSpend", "upstreamBudgets"]) {
  ok(typeof pubBody?.[k]?.status === "string", `${k} still publishes its status word publicly`);
}
// Heartbeat reads only .status, so bucketing must not break paging.
ok(typeof pubBody?.upstreamBudgets?.status === "string", "upstreamBudgets keeps the top-level status the heartbeat reads");

// --- the router's per-minute spend word: the word alone publicly ---------------
ok(Object.keys(pubBody?.routerSpendWindow || {}).join(",") === "status" && ["ok", "over", "capped", "off"].includes(pubBody.routerSpendWindow.status), `routerSpendWindow publishes one word only (${JSON.stringify(pubBody?.routerSpendWindow)})`);
ok(/^[0-9]+$/.test(opBody?.routerSpendWindow?.alarmAtomic || "") && /^[0-9]+$/.test(opBody?.routerSpendWindow?.hardAtomic || ""), "the OPERATOR view of routerSpendWindow carries the two ceilings");

// --- the budget group is ONE word publicly ----------------------------------
// The per-upstream rows name the upstreams and carry their daily ceilings;
// together they are a map of where to push, so they stay on the operator view.
ok(Object.keys(pubBody?.upstreamHardCaps || {}).join(",") === "status", `upstreamHardCaps publishes its word only (${JSON.stringify(pubBody?.upstreamHardCaps)})`);
ok(Object.keys(pubBody?.externalSpendGlobal || {}).join(",") === "status" && ["ok", "near", "refusing", "off", "unknown"].includes(pubBody.externalSpendGlobal.status), `externalSpendGlobal publishes one word only (${JSON.stringify(pubBody?.externalSpendGlobal)})`);
ok(Object.keys(opBody?.upstreamHardCaps?.upstreams || {}).length > 0, "the OPERATOR view keeps the hard-ceiling rows");
ok(Object.keys(pubBody?.upstreamBudgets || {}).join(",") === "status", `upstreamBudgets publishes its word only (${JSON.stringify(pubBody?.upstreamBudgets)})`);
ok(Object.keys(opBody?.upstreamBudgets?.upstreams || {}).length > 0 && Object.values(opBody.upstreamBudgets.upstreams).every((v) => typeof v.callsToday === "number"),
  "the OPERATOR view keeps the per-upstream rows with their counts");
for (const k of ["xDataSpend", "jevSpend"]) {
  ok(!("note" in (pubBody?.[k] || {})) && !("reason" in (pubBody?.[k] || {})), `${k} publishes no note or reason text (written for the operator, names the upstream)`);
}

// --- no upstream name and no money-shaped field anywhere on the public view --
// The names list is hashed (scripts/data/vendor-name-hashes.json): a key or a
// string value on the public response that names an upstream is a finding, as
// is any field named for a cost or a dollar amount, whatever its value.
{
  const { loadVendorData, vendorHits } = await import("./lib/vendor-names.js");
  const { vendors } = loadVendorData();
  // `upstreamCosts` is the status word of the private cost TABLE (loaded,
  // partial, missing): the heartbeat pages on it and it carries no amount.
  const MONEY_NAMED_BY_DESIGN = new Set(["upstreamCosts"]);
  const named = [], money = [];
  (function walk(o, path) {
    if (o && typeof o === "object") {
      for (const [k, v] of Object.entries(o)) {
        const p = path ? `${path}.${k}` : k;
        if (vendorHits(p, "key", k, vendors).length) named.push(p);
        if (/cost|usd|dollar/i.test(k) && !MONEY_NAMED_BY_DESIGN.has(p)) money.push(p);
        walk(v, p);
      }
    } else if (typeof o === "string" && vendorHits(path, "value", o, vendors).length) named.push(`${path}="${o.slice(0, 40)}"`);
  })(pubBody, "");
  ok(vendorHits("x", "key", "databento", vendors).length === 1, "control: the vendor list is read and catches a known upstream name");
  ok(named.length === 0, `no key or string on the PUBLIC response names an upstream${named.length ? `: ${named.join(", ")}` : ""}`);
  ok(money.length === 0, `no field on the PUBLIC response is named for a cost or a dollar amount${money.length ? `: ${money.join(", ")}` : ""}`);
  ok(Object.keys(pubBody?.upstreamCosts || {}).join(",") === "status", "upstreamCosts is the table's status word and nothing else");
  const opNamed = [];
  (function walk(o, path) { if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { const p = path ? `${path}.${k}` : k; if (vendorHits(p, "key", k, vendors).length) opNamed.push(p); walk(v, p); } })(opBody, "");
  ok(opNamed.length > 0, `the same sweep names ${opNamed.length} upstream key(s) on the OPERATOR response (sanity: it is not blind)`);
}

// --- an operator read must not land in a shared cache ----------------------
ok(/no-store/.test(opRes.headers.get("cache-control") || ""), "an operator-authed read is private, no-store");
ok(/max-age/.test(pub.headers.get("cache-control") || ""), "the public read is still cacheable");


// --- the operator-auth brute-force oracle ----------------------------------
// {failures1h, threshold} on a public surface is a live tuning aid against the
// operator token: the threshold says how many wrong tokens per hour stay under
// the alarm, and the counter confirms in real time that a grind is being
// counted - so an attacker can pace themselves and WATCH the alarm stay quiet.
{
  ok(typeof pubBody?.operatorAuth?.status === "string", "operatorAuth still publishes its verdict publicly");
  ok(!("failures1h" in (pubBody.operatorAuth || {})), "the PUBLIC view carries no live failure counter");
  ok(JSON.stringify(pubBody.backup) === JSON.stringify({ status: "off" }), `the offsite backup is one word, off without a bucket (${JSON.stringify(pubBody.backup)})`);
  ok(!("threshold" in (pubBody.operatorAuth || {})), "and never the alarm threshold");
  ok(typeof opBody?.operatorAuth?.failures1h === "number" && typeof opBody?.operatorAuth?.threshold === "number",
     "the OPERATOR view keeps both - you cannot act on a verdict alone");
}

// --- the CLASS, not the two instances --------------------------------------
// The money regex above matches BALANCE-shaped names and could never have seen
// ttlMs, maxResponses or worstMs: those are schedules and durations. Scoping a
// guard to the shape that leaked last is how the next one gets through, so the
// rule is now positional rather than nominal - ANY number on the public
// response is a finding until it is named here with a reason. Adding a number
// to this endpoint is then a deliberate act with an argument attached.
{
  const ALLOWED_PUBLIC_NUMBERS = new Set([
    // none today. A verdict endpoint has no honest use for a figure; if one
    // earns its place, name the path here and say why a stranger may read it.
  ]);
  const nums = [];
  (function walk(o, path) {
    if (o && typeof o === "object") {
      for (const [k, v] of Object.entries(o)) walk(v, path ? `${path}.${k}` : k);
    } else if (typeof o === "number") nums.push(path);
  })(pubBody, "");
  const unexplained = nums.filter((p) => !ALLOWED_PUBLIC_NUMBERS.has(p));
  ok(unexplained.length === 0,
     `the PUBLIC response publishes no unexplained number${unexplained.length ? `: ${unexplained.join(", ")}` : ""}`);
  // ...and the sweep must be able to SEE one, or it certifies an empty object.
  const opNums = [];
  (function walk(o, path) {
    if (o && typeof o === "object") { for (const [k, v] of Object.entries(o)) walk(v, path ? `${path}.${k}` : k); }
    else if (typeof o === "number") opNums.push(path);
  })(opBody, "");
  ok(opNums.length >= 5, `the same sweep finds ${opNums.length} numbers on the OPERATOR response (sanity: it is not blind)`);
}

// --- the two remaining knobs, bucketed 2026-09-14 --------------------------
// Found by re-reading the live public response after the spend fields were
// bucketed: these were the only numbers left, and both describe a schedule
// rather than a balance, which is why the money regex above could never see
// them. `ttlMs` + `maxResponses` are the wrong-domain hold's LAPSE SCHEDULE -
// a client told the hold ends after N responses knows when challenges return.
// loopLag is a live "how blocked is the event loop" readout, a timing signal
// for anyone probing for a window, that nobody outside ever acted on.
{
  const f = pubBody?.mppEvmDomainFallback || {};
  ok(typeof f.enabled === "boolean",
     "the fallback still says whether it is armed - a probe learns that from one wrong-domain credential anyway, and hiding a measurable fact is theatre");
  ok(!("ttlMs" in f) && !("maxResponses" in f), "...but never the hold's lapse schedule");
  ok(!("suppressedClients" in f), "and never a live count of our own traffic");
  ok(typeof opBody?.mppEvmDomainFallback?.ttlMs === "number" && typeof opBody?.mppEvmDomainFallback?.maxResponses === "number"
     && typeof opBody?.mppEvmDomainFallback?.suppressedClients === "number",
     "the OPERATOR view keeps all three");

  const l = pubBody?.loopLag || {};
  ok(l.watching === true || l.watching === false, "loopLag still publishes THAT we watch, which is the claim");
  ok(!("worstMs" in l) && !("stalls" in l) && !("lastStallMs" in l) && !("worstAt" in l) && !("lastStallAt" in l),
     "...and none of the measurements");
  ok(typeof opBody?.loopLag?.worstMs === "number" && typeof opBody?.loopLag?.stalls === "number",
     "the OPERATOR view keeps the figures - they are what you read after a bad deploy");
}
// crawlParse: the document parser's word (src/crawl-parse.js crawlParseStatus).
{
  const c = pubBody?.crawlParse || {};
  ok(["ok", "fallback", "paused", "registry-kept", "off"].includes(c.status) && Object.keys(c).join() === "status",
     `crawlParse publishes one word and nothing else (${JSON.stringify(c)})`);
  const o = opBody?.crawlParse || {};
  ok(o.status === c.status && typeof o.fallbacks === "number" && typeof o.died === "number" && typeof o.kept === "number" && Array.isArray(o.registriesKept),
     "the OPERATOR view keeps the parser's counters and the registry sources held from an earlier pass");
}

// --- NOT hidden, and the reason is worth keeping -------------------------
// The wish board's qualification constants stay public. An attempt to hide
// them was reverted within the hour: the PAID demand-radar ($0.05) states the
// same three figures, so hiding them on the free beacon protected nothing an
// attacker would not buy for a quarter, while breaking the cross-surface
// check that both surfaces state one bar. Obscurity you can purchase is not a
// control; the per-caller dedupe and the distinct-caller minimum are, and they
// work in plain sight.
{
  const w = await (await fetch(`${base}/api/wishes`)).json();
  ok(typeof w.threshold === "number",
     "the wish qualification bar stays published - the paid radar states it too, so hiding it here would be theatre");
}

// --- a watched funding wallet: on the operator's runway, nowhere public ---
{
  // The public reads above started its balance read; it is never awaited by an answer.
  let w = null, op = null;
  const read = await waitUntil(async () => {
    op = await (await fetch(`${base}/api/gateway-status`, { headers: { "X-Operator-Token": TOKEN } })).json();
    w = op?.fundingRunway?.wallets?.["watch:canary-example"];
    return w?.readings >= 1;
  }, { stepMs: 100 });
  ok(read, "the watched wallet's balance read lands inside the 60 s deadline");
  ok(w?.readings === 1 && w.line === 5 && w.unit === "USD" && w.status === "unknown", `the OPERATOR runway carries the watched wallet's reading with its own line (${JSON.stringify(w)})`);
  for (let i = 0; i < 5; i++) await fetch(`${base}/api/gateway-status`);
  ok(watchReads === 1, `status reads inside the sample interval read the watched wallet once (${watchReads} reads)`);
  const pubNow = await (await fetch(`${base}/api/gateway-status`)).json();
  const pubText = JSON.stringify(pubNow).toLowerCase();
  ok(!("fundingRunway" in pubNow) && !pubText.includes("watch:") && !pubText.includes("canary-example") && !pubText.includes(WATCHED.toLowerCase()), "the PUBLIC response carries no runway, no watched label and no address");
  ok(Object.keys(pubNow).sort().join() === Object.keys(pubBody).sort().join() && Object.keys(op).filter((k) => !(k in pubNow)).includes("fundingRunway"), "the PUBLIC response has the keys it had before the watched read");
  ok(!JSON.stringify(op).toLowerCase().includes(WATCHED.toLowerCase()), "the OPERATOR view names the label, not the address");
}
srv.child.kill();
rpcStub.close();

console.log(`\ntest-gateway-status-privacy: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
