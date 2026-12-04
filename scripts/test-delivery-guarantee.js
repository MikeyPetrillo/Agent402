#!/usr/bin/env node
// The delivery guarantee on router purchases (src/delivery-guarantee.js,
// DELIVERY_GUARANTEE=on): a paid outside answer that answers nothing is not
// charged to the buyer, inside limits that bound what a buyer who owns the
// seller can take. The verdict's classes with their controls, the buy path on
// every chain the router pays from, decide-execute, and every limit on the file
// store (scripts/test-delivery-guarantee-pg.js runs those on the state
// database, scripts/test-delivery-guarantee-paid.js pays a booted server).
//
//   node scripts/test-delivery-guarantee.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serverSource } from "./lib/server-source.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const TMP = mkdtempSync(join(tmpdir(), "a402-guarantee-"));
const FILE = join(TMP, "delivery-guarantee.json");
for (const k of Object.keys(process.env)) if (k.startsWith("DELIVERY_GUARANTEE")) delete process.env[k];
Object.assign(process.env, { HANGUP_FORGIVE_SALT: "guarantee-test", DELIVERY_GUARANTEE_FILE: FILE, SOR_ROUTER_PURCHASES_FILE: join(TMP, "purchases.json"), WALLET_DAILY_LEDGER_FILE: join(TMP, "wallet-day.json") });
delete process.env.FREE_MODE;
const G = await import("../src/delivery-guarantee.js");
const { paidNonAnswerReason, markNotSellerBody } = await import("../src/response-observation.js");
const { readAfterSpend } = await import("../src/x402-buyer.js");
const { buildRouteExecuteTool, EXEC_TIERS } = await import("../src/tools/route-execute.js");
const guard = await import("../src/external-spend-guard.js");
const { fundSeller, runGuaranteeStoreCases } = await import("./lib/delivery-guarantee-cases.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log(`FAIL - ${m}`); } };
const show = (v) => { try { return JSON.stringify(v).slice(0, 90); } catch { return String(v); } };

// --- 1. The verdict ---------------------------------------------------------
// What a seller sent, read by the router's own post-payment reader.
const sent = (bytes, type = "application/json", max = 100_000) => readAfterSpend(new Response(bytes, { headers: { "content-type": type } }), max);
const CHALLENGE = { x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453" }], error: "payment required" };
const USELESS = [
  [await sent(""), [], "empty"], [await sent(" \n "), [], "empty"], [{}, [], "empty"],
  [CHALLENGE, [], "challenge"],
  [{ error: "upstream timed out" }, [], "error-shaped"], [{ error: { message: "x" }, code: 500, requestId: "r1" }, [], "error-shaped"],
  [{ success: false, error: "failed", data: null, results: [] }, ["results"], "error-shaped"],
  [{ errors: [{ message: "x" }], data: null }, [], "error-shaped"], [{ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "x" } }, [], "error-shaped"],
  [{ hello: "world" }, ["price", "data.symbol"], "missing-fields"],
  [markNotSellerBody({ text: '{"error":"x"}', truncated: false }, { kind: "text" }), [], "error-shaped"],
];
for (const [body, paths, want] of USELESS) ok(paidNonAnswerReason(body, paths) === want, `${show(body)} is ${want} (${paidNonAnswerReason(body, paths)})`);
const bigRows = { rows: Array.from({ length: 30_000 }, (_, i) => ({ i })) };
const ANSWERS = [
  // Empty lists, null results.
  [[], []], [[], ["price"]], [[{}], []], [null, []], [null, ["price"]], [{ results: [] }, []], [{ results: [], total: 0 }, ["results"]], [{ result: null }, []], [{ price: null }, ["price"]], [{ data: null }, []],
  // Scalars and text.
  [0, []], [false, []], ["", []], ["plain", ["price"]], [42, ["price"]],
  [await sent("the weather is fine", "text/plain"), []], [await sent("the weather is fine", "text/plain"), ["price"]], [await sent("a,b\n1,2", "text/csv"), ["price"]],
  // Binary, and bytes that only start blank.
  [await sent(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]), "image/png"), ["price"]], [await sent(new Uint8Array(64), "application/octet-stream"), []], [await sent(" ".repeat(5000) + "text", "text/plain"), []],
  // Large: whole, and cut at the read limit in every form a cut takes.
  [bigRows, ["price"]], [await sent(JSON.stringify(bigRows), "application/json", 500), ["price"]], [await sent("{}" + " ".repeat(900), "application/json", 500), ["price"]], [await sent("x".repeat(9000), "text/plain", 500), ["price"]],
  [markNotSellerBody({ relayError: "upstream body unreadable" }, { kind: "unreadable" }), ["price"]],
  // Verdicts a checker sells.
  [{ ok: false }, []], [{ valid: false, errors: ["line 1"] }, []], [{ errors: ["line 1: missing semicolon"] }, []], [{ ok: false, status: 503, reason: "down" }, []], [{ success: false, message: "not deliverable" }, []],
  [{ error: "no price today", price: 3 }, []], [{ error: "x", rows: [1] }, []], [{ error: null, message: "done" }, []], [{ error: "", status: "x" }, []], [{ error: 0, message: "ok" }, []], [{ error: "none", message: "sent" }, []], [{ error: "note", success: true }, []],
  [{ error: "stored" }, ["error"]], [{ data: null, errors: [{ message: "x" }] }, ["errors"]],
  // A tool whose answer IS a challenge, or holds one beside its own reading.
  [CHALLENGE, ["accepts"]], [{ ...CHALLENGE, payable: true }, []],
  // The promised fields under a wrapper, in another case, or still to come.
  [{ result: { symbol: "X", priceUsd: 1 } }, ["data.price_usd"]], [{ data: [{ Price: 1 }] }, ["price"]], [{ jobId: "j1", state: "running" }, ["text"]], [{ statusUrl: "https://s.example/1" }, ["text"]],
  [{ ok: true }, []],
];
for (const [body, paths] of ANSWERS) ok(paidNonAnswerReason(body, paths) === null, `control: ${show(body)} ${show(paths)} is an answer (${paidNonAnswerReason(body, paths)})`);

// --- 2. Who proved the seller -----------------------------------------------
const EVM = "0x" + "c1".repeat(20), SOLW = "PaQL1111111111111111111111111111111111119j3N";
const bought = (wallet, calls) => () => new Map([["https://s.example", new Map([[wallet, { calls, payers: 1 }]])]]);
const none = () => new Map();
{
  const e = (a) => G.guaranteeEvidence({ purchases: none, paidTo: EVM, chain: "base", ...a });
  ok(e({ ext: { evidenceWallets: [EVM.toUpperCase().replace("0X", "0x")] } }) === null, "Base: the wallet paid is one whose own history cleared the floor");
  ok(e({ ext: { evidenceWallets: [EVM], unproven: true } }) === "unproven" && e({ ext: {} }) === "no_evidence" && e({ ext: { evidenceWallets: ["0x" + "d2".repeat(20)] } }) === "no_evidence" && e({ ext: { evidenceWallets: [EVM] }, paidTo: null }) === "no_evidence", "Base: an unproven seller, one with no bound history, one paid at another wallet or at none is not covered");
  for (const chain of ["tempo", "solana"]) {
    const w = chain === "tempo" ? EVM : SOLW;
    ok(e({ ext: { settled: 900 }, chain, paidTo: w }) === "no_evidence" && e({ ext: {}, chain, paidTo: w, inbound: 20 }) === null, `${chain}: the count read at the wallet paid decides, never the listing's figure`);
    ok(e({ ext: {}, chain, paidTo: w, inbound: 20, purchases: bought(w, 20) }) === "own_purchases" && e({ ext: {}, chain, paidTo: w, inbound: 20, purchases: bought(w, 11) }) === "own_purchases" && e({ ext: {}, chain, paidTo: w, inbound: 20, purchases: bought(w, 10) }) === null, `${chain}: the router's own purchases are taken off it`);
  }
  ok(e({ ext: { settled: 60, provenPayTo: "ALGO" }, chain: "algorand", paidTo: "ALGO" }) === null && e({ ext: { settled: 60, provenPayTo: "OTHER" }, chain: "algorand", paidTo: "ALGO" }) === "no_evidence" && e({ ext: { settled: 60, provenPayTo: "ALGO" }, chain: "algorand", paidTo: "ALGO", purchases: bought("ALGO", 55) }) === "own_purchases", "algorand: the facilitator's count, at the address it was counted at, less our own");
  // Through the real binding: a seller whose Bazaar count is our buying.
  const { buildEvidenceBinding } = await import("../src/evidence-binding.js");
  const q = [["https://s.example", { calls30d: 70, payers30d: 4, payTos: [EVM], byPayTo: { [EVM]: { calls: 70, payers: 4 } } }]];
  const clears = (p) => [...buildEvidenceBinding({ bazaarQuality: q, routerPurchases: p(), minSettled: 50, minPayers: 3 }).get("https://s.example").clearing];
  ok(e({ ext: { evidenceWallets: clears(none) } }) === null && e({ ext: { evidenceWallets: clears(bought(EVM, 60)) } }) === "no_evidence", "Base: a history that is our own buying clears no wallet, so nothing is absorbed for it");
}

// --- 3. The buy path, on every chain ----------------------------------------
const ALGO = "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=";
const RAILS = {
  base: { network: "eip155:8453", payTo: EVM },
  solana: { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", payTo: SOLW, inbound: 20 },
  algorand: { network: ALGO, payTo: "ALGOWALLET", ext: { settled: 60, provenPayTo: "ALGOWALLET" } },
  tempo: { network: "eip155:4217", payTo: EVM, inbound: 40, req: { mppTempoCredential: {}, mppTempoSender: "0x" + "e5".repeat(20) } },
};
let seq = 0;
const reqOn = (rail, over = {}) => ({ ip: `198.51.100.${++seq % 250}`, headers: {}, ...(RAILS[rail].req || { header: (n) => (n === "payment-signature" ? Buffer.from(JSON.stringify({ network: RAILS[rail].network, payload: {} })).toString("base64") : undefined) }), ...over });
const cand = (rail, n, over = {}) => ({ seller: `https://s${n}.example`, slug: "x", url: `https://s${n}.example/x`, route: "/x", method: "POST", price: "$0.03", networks: [RAILS[rail].network], evidenceWallets: [RAILS[rail].payTo], ...RAILS[rail].ext, ...over });
const PLUS = EXEC_TIERS.find((t) => t.slug === "route-execute-mid");
const buyerOf = (req) => `buyer-${req.ip}`; // the wallet each request's payment proved (its own suite reads real ones: -paid.js)
/** One router purchase; `result` is what each paid seller answers. */
async function buy({ rail = "base", list, result, req = reqOn(rail), usd = 0.03, paid = {}, params = {}, earned = 10 }) {
  const pays = [];
  if (earned && process.env.DELIVERY_GUARANTEE === "on") for (const c of list) await fundSeller({ seller: c.seller, payTo: paid.paidTo || RAILS[rail].payTo, payer: buyerOf(req) }, earned);
  const tool = buildRouteExecuteTool({
    getCatalog: () => ({}), tier: PLUS, externalEnabled: () => true, externalChains: () => [rail], spendingWalletStatus: () => null, judgePeople: async () => null, recordPurchase: () => true, provenPayer: async (r) => buyerOf(r),
    resolveExternal: async () => list,
    payExternal: async (url) => { pays.push(url); return { result: typeof result === "function" ? result(url) : result, quote: { usd }, receipt: { transaction: "0xab" }, paidTo: RAILS[rail].payTo, ...(RAILS[rail].inbound ? { sellerInbound: RAILS[rail].inbound } : {}), ...paid }; },
  });
  const r = await tool.handler({ task: "t", include: "external", params }, req).then((out) => ({ status: 200, out }), (e) => ({ status: e.statusCode, e, message: e.message }));
  return { ...r, pays, req };
}
const clear = async () => { rmSync(FILE, { force: true }); G.__forgetForTest(); guard.__reset(); };
const JUNK = { error: "upstream timed out" };

process.env.DELIVERY_GUARANTEE = "";
for (const rail of Object.keys(RAILS)) {
  const r = await buy({ rail, list: [cand(rail, 1)], result: JUNK });
  ok(r.status === 200 && r.out.result.error === JUNK.error, `${rail}: off (the default), a useless paid answer is delivered and charged`);
}
ok((await G.deliveryGuaranteeReport()).days.length === 0, "off, nothing is recorded");
process.env.DELIVERY_GUARANTEE = "on";
for (const rail of Object.keys(RAILS)) {
  await clear();
  const before = guard.walletDailySpentUsd(rail);
  const r = await buy({ rail, list: [cand(rail, 1), cand(rail, 2)], result: JUNK });
  ok(r.status === 502 && /not usable \(error-shaped\).*Nothing was charged\./.test(r.message), `${rail}: on, the buyer gets a 502 that says so (${r.status} ${r.message})`);
  ok(r.pays.length === 1 && r.e.committed === true && r.e.signedUsd === 0.03 && !("charged" in r.e), `${rail}: no second seller is paid, and what left the wallet stays on the error`);
  ok(Math.abs(guard.walletDailySpentUsd(rail) - before - 0.03) < 1e-9 && guard.globalExposureUsd() === 0, `${rail}: the chain wallet's day keeps it, and no buyer's ceiling does`);
  const good = await buy({ rail, list: [cand(rail, 3)], result: { price: 1 } });
  ok(good.status === 200 && good.out.result.price === 1 && good.out.receipt.underlyingPriceUsd === 0.03, `${rail}: control: an ordinary answer is delivered and charged`);
}
await clear();
for (const [result, paths] of ANSWERS.filter(([b]) => b !== bigRows)) {
  const r = await buy({ list: [cand("base", 1, { guaranteedPaths: paths })], result });
  ok(r.status === 200, `control: delivered and charged: ${show(result)} (${r.status} ${r.message || ""})`);
}
ok((await G.deliveryGuaranteeReport()).days.length === 0, "and none of them is recorded as a failure");
for (const [m, over, extra] of [
  ["an unproven seller", { unproven: true }], ["a seller with no history at the wallet paid", { evidenceWallets: null }],
  ["a seller price over the per-answer ceiling", {}, { usd: 0.06 }],
  ["a call that left out a field the seller requires", { requestContract: { required: { body: ["q"] } } }],
  ["a HEAD request", { method: "HEAD" }],
]) {
  await clear();
  const r = await buy({ list: [cand("base", 1, over)], result: JUNK, ...extra });
  ok(r.status === 200, `${m}: delivered and charged as before (${r.status} ${r.message || ""})`);
}
{ // The seller's own sales pay for it, and the run notes what that takes.
  await clear();
  const r = await buy({ list: [cand("base", 1)], result: JUNK, earned: 0 });
  ok(r.status === 200, "a seller nothing was earned on: delivered and charged as before");
  const good = await buy({ list: [cand("base", 1)], result: { price: 1 }, earned: 0 });
  const note = good.req.__routerRun;
  ok(note.paidTo === EVM && note.sellerPaid === true && note.spentUsd === 0.03, `a delivered purchase notes the wallet paid and the price (${show(note)})`);
  ok(await G.creditSettledSale({ run: note, payer: "b", paidUsd: 0.12, listUsd: 0.12, tx: "0x77" }) === true, "and that note is a sale the fund takes");
}
{ // A request that carries no payment is owed no guarantee.
  await clear();
  const r = await buy({ list: [cand("base", 1)], result: JUNK, req: { ip: "198.51.100.9", headers: {} } });
  ok(r.status === 200, "an unpaid (free mode) call is answered as before");
}
{ // No store that keeps a record: nothing is absorbed.
  await clear(); writeFileSync(FILE, "not json");
  const r = await buy({ list: [cand("base", 1)], result: JUNK });
  ok(r.status === 200, "a record that cannot be read absorbs nothing");
}

// --- 4. The theft: the buyer owns the seller --------------------------------
{
  await clear();
  const mine = cand("base", 66);
  const req = () => reqOn("base", { ip: "198.51.100.66" });
  let taken = 0, refused = 0, charged = 0;
  for (let i = 0; i < 12; i++) {
    const r = await buy({ list: [mine], result: JUNK, params: { i }, req: req() });
    if (r.status === 502) taken += 0.03; else if (r.status === 200) charged++; else refused++;
  }
  ok(taken <= 0.1 + 1e-9 && taken > 0, `one buyer with one seller takes at most $0.10 in a day ($${taken.toFixed(2)})`);
  ok(refused === 0 && charged > 0 && !G.deliveryHeld(mine.seller), `past that it is charged, never refused, and it alone does not move the seller (${charged} charged, ${refused} refused)`);
  // Three buyers that had bought from it before: asked last, never left out.
  for (const n of [1, 2]) await buy({ list: [mine], result: JUNK, req: reqOn("base", { ip: `192.0.2.${n}` }) });
  ok(G.deliveryHeld(mine.seller), "three buyers' failures hold it");
  const next = await buy({ list: [mine, cand("base", 67)], result: { price: 1 }, req: req() });
  ok(next.status === 200 && next.pays[0] === "https://s67.example/x", "the next seller is then asked first");
  const down = (url) => { if (url !== mine.url) throw Object.assign(new Error("unreachable"), { statusCode: 502 }); return { price: 2 }; };
  const last = await buy({ list: [mine, ...[70, 71, 72, 73].map((n) => cand("base", n))], result: down, req: req() });
  ok(last.status === 200 && last.out.result.price === 2 && last.pays.length === 4, `and with three others down it is still asked (${last.status} ${last.pays})`);
  // A seller the hold has not reached: past the money limit it is charged.
  await clear();
  process.env.DELIVERY_GUARANTEE_SELLER_FAILURES = "1000";
  const runs = [];
  for (let i = 0; i < 8; i++) runs.push((await buy({ list: [mine], result: JUNK, params: { i }, req: req() })).status);
  ok(runs.join() === "502,502,502,200,200,200,200,200", `past the limit every further answer is charged, and nobody is refused (${runs})`);
  // Every identity new each time: the whole service's day is the bound.
  await clear();
  let total = 0;
  for (let i = 0; i < 60; i++) if ((await buy({ list: [cand("base", 1000 + i, { evidenceWallets: ["0x" + (i + 1).toString(16).padStart(40, "0")] })], result: JUNK, req: reqOn("base", { ip: `203.0.113.${i}` }), paid: { paidTo: "0x" + (i + 1).toString(16).padStart(40, "0") } })).status === 502) total += 0.03;
  ok(total > 0.9 && total <= 1, `with new wallets, sellers and buyers every time, at most $1 in a day ($${total.toFixed(2)})`);
  delete process.env.DELIVERY_GUARANTEE_SELLER_FAILURES;
}

// --- 5. decide-execute ------------------------------------------------------
{
  await clear();
  const { openDecideLedger } = await import("../src/decide/ledger.js");
  const kit = await import("../src/tools/decide-kit.js");
  const ledger = openDecideLedger(join(TMP, "decide.db"));
  const pays = [];
  let answer = JUNK;
  const router = buildRouteExecuteTool({
    getCatalog: () => ({}), tier: EXEC_TIERS.find((t) => t.slug === "route-execute-pro"), externalEnabled: () => true, externalChains: () => ["base"], spendingWalletStatus: () => null, judgePeople: async () => null, recordPurchase: () => true, provenPayer: async () => "planner",
    resolveExternal: async (_t, { onlyUrl }) => [cand("base", 1, { seller: new URL(onlyUrl).origin, url: onlyUrl })],
    payExternal: async (url) => { pays.push(url); return { result: answer, quote: { usd: 0.03 }, receipt: { transaction: "0xab" }, paidTo: EVM }; },
  });
  const own = { slug: "own", route: "POST /api/own", price: "$0.01", discovery: { bodyType: "json" }, handler: async () => ({ ok: 1 }) };
  const t = (id, over) => ({ id, slug: id, name: id, seller: "agent402.tools", firstParty: true, endpoint: `https://agent402.tools/api/${id}`, priceUsd: 0.01, exampleParams: {}, ...over });
  const ext = (n) => t(`e${n}`, { firstParty: false, seller: `d${n}.example`, endpoint: `https://d${n}.example/x`, priceUsd: 0.03 });
  const run = async (id, plan) => {
    const now = Date.now();
    await ledger.saveDecision({ decisionId: id, depth: "plan", priceUsd: 0.02, plan, costViaUsd: 0.05, now });
    await ledger.markDecisionSettled(id);
    const c = ledger.mintCredit({ decisionId: id, amountUsd: 0.05, ttlMs: 3600_000, now }); ledger.activateCredit(c.hash);
    const req = { ...reqOn("base"), on() {}, __meteredQuoteUsd: 0.2 };
    const exec = kit.makeExecuteHandler({ ledger, getCatalog: () => ({ router, own }), spendingWalletStatus: async () => ({ status: "ok" }) });
    const r = await exec({ decisionId: id, creditToken: c.token, budgetUsd: 0.2 }, req).then((out) => ({ out }), (e) => ({ e }));
    return { ...r, req, credit: ledger.creditState(c.token).state };
  };
  const step = (n, tool, fallbacks = []) => ({ step: n, purpose: "x", tool, fallbacks, dependsOn: [] });
  for (const n of [1, 3]) await fundSeller({ seller: `https://d${n}.example`, payTo: EVM, payer: "planner" });
  const part = await run("dPart", [step(1, ext(1), [ext(2)]), step(2, t("own"))]);
  const a = part.out?.steps?.[0]?.attempts?.[0];
  ok(part.out?.status === "partial" && pays.length === 1 && a?.notCharged === true && a.bookedUsd === 0.03, `a useless leg fails its step, no fallback is paid, and what was paid is on the attempt (${show(part.out?.steps?.[0] || part.e?.message)})`);
  ok(part.out && Math.abs(part.out.spentUsd - 0.01) < 1e-9, `the buyer pays for the other step only (${part.out?.spentUsd})`);
  const all = await run("dAll", [step(1, ext(3))]);
  ok(all.e?.statusCode === 502 && all.credit !== "redeemed" && all.req.__deliveryGuaranteeFailed === true, `a run that was only that leg is a 502, its credit comes back, and it is marked for the failed-run breaker (${all.e?.statusCode} ${all.credit})`);
  answer = { price: 1 };
  const good = await run("dGood", [step(1, ext(4))]);
  ok(good.out?.status === "complete" && good.out.spentUsd > 0.03, `control: a usable leg is charged (${good.out?.spentUsd ?? good.e?.message})`);
  ok(/__deliveryGuaranteeFailed"\)\) return;[\s\S]{0,2500}recordCompositeSpendFailure\(guardKey/.test(serverSource()), "the breaker that could refuse this buyer reads the mark before it counts a failure");
}

// --- 6. Every limit on the file store ---------------------------------------
await runGuaranteeStoreCases({ ok, clear });

rmSync(TMP, { recursive: true, force: true });
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
