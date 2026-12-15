// Daily MPP reconciliation (src/mpp-reconcile.js) - offline.
//
// Stub chain feed + in-memory ledger rows, one case per mismatch category,
// then the things that make a reconciliation trustworthy rather than merely
// present: an unreadable chain is `unknown` (never `ok`), a partial read never
// asserts served_unpaid, day boundaries are soft, a rerun is idempotent, no
// payer address reaches any output, the public status carries words only, and
// the operator routes are operator-only on a booted server.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import {
  reconcileRecords, statusWordFor, createMppReconciler, fetchTransfersFromFeed, fetchTransfersFromRpc,
  CATEGORIES, MISMATCH_CATEGORIES, INFO_CATEGORIES, dayStartMs, EXPLAIN_NOTE_MAX,
} from "../src/mpp-reconcile.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const DAY = "2026-09-20";
const START = dayStartMs(DAY), END = START + 86_400_000;
const at = (h, m = 0) => START + h * 3600e3 + m * 60e3;
const USDCE = "0x20c000000000000000000000b9537d11c60e8b50";
const PATHUSD = "0x20c0000000000000000000000000000000000000";
const OTHER_TOKEN = "0x20c0000000000000000000000000000000000abc";
const RECIPIENT = "0x" + "ab".repeat(20);
const PAYER = "0x" + "cd".repeat(20);            // must never appear in any output
const BURNER = "0x" + "ee".repeat(20);
const h = (n) => "0x" + n.toString(16).padStart(64, "0");
const atomic = (usd) => String(Math.round(usd * 1e6));

const row = (id, o) => ({ id, ts: at(10), slug: "uuid", priceUsd: 0.001, quoteUsd: null, rail: "usdc", network: "tempo", payer: PAYER, tx: h(id), internal: false, wire: "mpp-tempo", ...o });
const xfer = (id, o) => ({ tx: h(id), token: USDCE, amountAtomic: atomic(0.001), decimals: 6, ts: at(10), recipient: RECIPIENT, sender: PAYER, ...o });

// --- one fixture that trips every category ----------------------------------
const ledgerRows = [
  row(1),                                                       // clean match
  row(2),                                                       // served_unpaid (no transfer)
  row(4, { priceUsd: 0.01 }),                                   // amount_mismatch (underpaid)
  row(5),                                                       // amount_mismatch (overpaid)
  row(6),                                                       // wrong_currency
  row(7), row(7, { id: 70 }),                                   // duplicate_tx
  row(8, { tx: null }),                                         // missing_tx
  row(9, { wire: "mpp", network: "eip155:8453" }),              // evm_unverified
  row(10, { wire: "mpp", network: "eip155:8453" }),             // evm verified
  row(11, { wire: "mpp-stripe", network: "stripe", tx: "pi_bad", priceUsd: 0.5 }),   // stripe_mismatch
  row(12, { wire: "mpp-stripe", network: "stripe", tx: "pi_good", priceUsd: 0.5 }),
  row(13, { internal: true }),                                  // internal served_unpaid
  row(14, { ts: END - 60_000 }),                                // booked 23:59, transfer lands 00:01 next day
  row(15, { priceUsd: 0.001, quoteUsd: 0.004 }),                // metered quote: paid the quote, tolerated
];
const transfers = { complete: true, source: "feed", rows: [
  xfer(1),
  xfer(3),                                                      // paid_unrecorded
  xfer(4, { amountAtomic: atomic(0.001) }),
  xfer(5, { amountAtomic: atomic(0.5) }),
  xfer(6, { token: OTHER_TOKEN }),
  xfer(7),
  xfer(20, { amountAtomic: atomic(50) }),                       // non_payment_transfer (informational)
  xfer(24, { amountAtomic: "1" }),                              // one base unit: below any price, informational
  xfer(25, { amountAtomic: atomic(0.001) }),                    // exactly the floor: still a lost sale
  xfer(21, { sender: BURNER }),                                 // paid_unrecorded, internal by sender
  xfer(22),                                                     // explained by a refund -> charged_failed only
  xfer(14, { ts: END + 60_000 }),
  xfer(15, { amountAtomic: atomic(0.004) }),
  xfer(99, { ts: START - 30 * 60_000 }),                        // previous day, outside the reported day
] };
const refunds = [
  { id: 1, evidence: h(22), slug: "hash", network: "tempo", priceUsd: 0.001, httpStatus: 500, synthetic: 0, status: "owed", createdAt: at(11), wire: "mpp-tempo" },
  { id: 2, evidence: h(23), slug: "hash", network: "eip155:8453", priceUsd: 0.001, httpStatus: 502, synthetic: 0, status: "owed", createdAt: at(11), wire: "x402" }, // not MPP: ignored
];
const evmChecks = new Map([[h(9), { checked: true, verified: false, reason: "transaction did not succeed on chain (status 0x0)" }], [h(10), { checked: true, verified: true }]]);
const stripeChecks = { configured: true, results: new Map([["pi_bad", { status: "requires_payment_method", amountCents: 0 }], ["pi_good", { status: "succeeded", amountCents: 50 }]]) };

const sum = reconcileRecords({ start: START, end: END, ledgerRows, transfers, refunds, evmChecks, stripeChecks, currencies: [USDCE, PATHUSD], isOwnWallet: (a) => a === BURNER });
const n = (k) => sum.counts[k].total;
const has = (k, id) => sum.mismatches.some((m) => m.category === k && String(m.tx).toLowerCase() === h(id));

ok(has("served_unpaid", 2), "served_unpaid: a Tempo ledger row whose tx never reached our recipient");
ok(has("paid_unrecorded", 3), "paid_unrecorded: a transfer to our recipient with no ledger row");
ok(has("charged_failed", 22) && !has("paid_unrecorded", 22), "charged_failed: a refund-ledger debt explains its transfer (not double-reported as paid_unrecorded)");
ok(n("charged_failed") === 1, "a non-MPP (x402) refund row is not counted as an MPP charged-failure");
ok(sum.mismatches.some((m) => m.category === "amount_mismatch" && m.tx === h(4) && /underpaid/.test(m.explanation)), "amount_mismatch: underpaid against the booked price");
ok(sum.mismatches.some((m) => m.category === "amount_mismatch" && m.tx === h(5) && /overpaid/.test(m.explanation)), "amount_mismatch: overpaid beyond the tolerance");
ok(!has("amount_mismatch", 15), "a metered row paid at its quote is inside the tolerance");
ok(has("wrong_currency", 6), "wrong_currency: paid in a token we do not offer");
ok(has("duplicate_tx", 7) && n("duplicate_tx") === 1, "duplicate_tx: one hash on two ledger rows, reported once");
ok(sum.mismatches.some((m) => m.category === "missing_tx" && m.tx === null), "missing_tx: an MPP row with no settlement reference");
ok(has("evm_unverified", 9) && !has("evm_unverified", 10), "evm_unverified: only the evm row the chain disagrees with");
ok(sum.mismatches.some((m) => m.category === "stripe_mismatch" && m.tx === "pi_bad") && !sum.mismatches.some((m) => m.tx === "pi_good"), "stripe_mismatch: a PaymentIntent that did not succeed");
ok(sum.info.some((m) => m.category === "non_payment_transfer" && m.tx === h(20)) && !sum.mismatches.some((m) => m.tx === h(20)), "a large unmatched transfer is informational, never a mismatch");
ok(sum.info.some((m) => m.category === "non_payment_transfer" && m.tx === h(24) && /smallest price/.test(m.explanation)) && !sum.mismatches.some((m) => m.tx === h(24)), "a transfer below the smallest price (2026-09-28's one base unit) is informational, never a lost sale");
ok(has("paid_unrecorded", 25), "a transfer of exactly the smallest price is still a paid-but-unrecorded sale");
ok(!has("served_unpaid", 14) && !has("paid_unrecorded", 14), "soft day boundary: booked 23:59, landed 00:01 matches");
ok(!sum.mismatches.some((m) => m.tx === h(99)), "a transfer from another day is not reported in this day");
ok(sum.counts.served_unpaid.internal === 1 && sum.counts.served_unpaid.external === 1, "internal/external split on ledger rows");
ok(sum.mismatches.some((m) => m.tx === h(21) && m.side === "internal") && sum.mismatches.some((m) => m.tx === h(3) && m.side === "unattributed"), "chain-only transfers: internal when the sender is ours, otherwise unattributed");
ok(CATEGORIES.every((k) => k === "charged_failed" || n(k) >= 1), "every mismatch category is exercised by the fixture");
ok(sum.mismatchTotal === MISMATCH_CATEGORIES.reduce((a, k) => a + n(k), 0) && !MISMATCH_CATEGORIES.includes("charged_failed"), "charged_failed is itemized but does not by itself make a mismatch (its own alarm)");
ok(!JSON.stringify(sum).toLowerCase().includes(PAYER.slice(2)), "no payer address anywhere in the summary");
ok(statusWordFor({ ...sum, tempoConfigured: true }) === "mismatch", "status word: mismatch");

// --- clean day, unreadable chain, partial chain -----------------------------
const clean = reconcileRecords({ start: START, end: END, ledgerRows: [row(1)], transfers: { complete: true, source: "rpc", rows: [xfer(1)] }, currencies: [USDCE] });
ok(clean.mismatchTotal === 0 && statusWordFor({ ...clean, tempoConfigured: true }) === "ok", "clean day reads ok");
const blind = reconcileRecords({ start: START, end: END, ledgerRows: [row(1)], transfers: { complete: false, source: "rpc", rows: [], error: "unreadable" } });
ok(blind.mismatchTotal === 0 && statusWordFor({ ...blind, tempoConfigured: true }) === "unknown", "an unreadable chain is unknown, never ok");
ok(statusWordFor({ ...clean, tempoConfigured: true, sources: { chain: null } }) === "unknown", "no chain source at all is unknown");
const partial = reconcileRecords({ start: START, end: END, ledgerRows: [row(1), row(2)], transfers: { complete: false, source: "feed", rows: [xfer(1)] } });
ok(!partial.mismatches.some((m) => m.category === "served_unpaid"), "a partial chain read never asserts served_unpaid");
const blindButDup = reconcileRecords({ start: START, end: END, ledgerRows: [row(7), row(7, { id: 71 })], transfers: null });
ok(statusWordFor({ ...blindButDup, tempoConfigured: true }) === "mismatch", "ledger-internal checks still say mismatch when the chain is unreadable");
ok(statusWordFor({ ...clean, sources: { chain: { complete: false } }, tempoConfigured: false }) === "ok", "no Tempo recipient configured: nothing to read, the leg is not unknown");
ok(statusWordFor(null) === "unknown", "never run is unknown");
const noStripe = reconcileRecords({ start: START, end: END, ledgerRows: [row(11, { wire: "mpp-stripe", tx: "pi_x" })], transfers: { complete: true, rows: [] } });
{ // A card row is held to the cents the charge was minted for (src/base-units.js: $0.285 is 29 cents, as the mint rounds it), never the float product (28.499...).
  const edgeRows = [row(40, { wire: "mpp-stripe", network: "stripe", tx: "pi_edge_short", priceUsd: 0.285 }), row(41, { wire: "mpp-stripe", network: "stripe", tx: "pi_edge_full", priceUsd: 0.285 })];
  const edge = reconcileRecords({ start: START, end: END, ledgerRows: edgeRows, transfers: [], refunds: [], evmChecks: { configured: false, results: new Map() }, stripeChecks: { configured: true, results: new Map([["pi_edge_short", { status: "succeeded", amountCents: 28 }], ["pi_edge_full", { status: "succeeded", amountCents: 29 }]]) }, currencies: [USDCE, PATHUSD], isOwnWallet: () => false });
  ok(edge.mismatches.some((m) => m.category === "stripe_mismatch" && m.tx === "pi_edge_short") && !edge.mismatches.some((m) => m.tx === "pi_edge_full"), `a card charge one cent under the minted amount is a mismatch; the minted amount is not (${edge.counts.stripe_mismatch.total})`);
}
ok(noStripe.sources.stripe.checked === false && /not checked/.test(noStripe.sources.stripe.reason) && noStripe.counts.stripe_mismatch.total === 0, "no Stripe key: 'not checked', never a failure");

// --- the MPP session wire (src/mpp-sessions.js) -----------------------------
{
  const ESCROW = "0x4d50500000000000000000000000000000000000";
  const sess = (id, o) => row(id, { wire: "mpp-session", tx: null, ...o });
  const settle = (id, usd, o) => ({ tx: h(id), channel: h(900 + id), deltaAtomic: atomic(usd), decimals: 6, trigger: "settle", at: at(11), ...o });
  const fromEscrow = (id, usd, o) => xfer(id, { amountAtomic: atomic(usd), sender: ESCROW, ts: at(11), ...o });
  // Five calls sold on sessions, collected by one settlement of their sum.
  const good = reconcileRecords({ start: START, end: END, ledgerRows: [1, 2, 3, 4, 5].map((i) => sess(500 + i)), transfers: { complete: true, source: "rpc", rows: [fromEscrow(60, 0.005)] }, currencies: [USDCE], sessionSettlements: [settle(60, 0.005)], sessionEscrow: ESCROW });
  ok(good.mismatchTotal === 0 && statusWordFor({ ...good, tempoConfigured: true }) === "ok", `session sales with no transaction of their own and one matched settlement read ok (${JSON.stringify(good.mismatches.map((m) => m.category))})`);
  ok(good.counts.missing_tx.total === 0 && good.counts.duplicate_tx.total === 0, "a session sale is never missing_tx or duplicate_tx");
  ok(good.sources.sessions && good.sources.sessions.ledgerRows === 5 && good.sources.sessions.soldUsd === 0.005 && good.sources.sessions.settlementsMatched === 1 && good.sources.sessions.settledUsd === 0.005, `the day's session totals are in the summary (${JSON.stringify(good.sources.sessions)})`);
  // The chain paid less than the record says; a recorded settlement never landed; an escrow transfer nobody recorded.
  const bad = reconcileRecords({ start: START, end: END, ledgerRows: [sess(510)], transfers: { complete: true, source: "rpc", rows: [fromEscrow(61, 0.004), fromEscrow(63, 0.002)] }, currencies: [USDCE], sessionSettlements: [settle(61, 0.005), settle(62, 0.003)], sessionEscrow: ESCROW });
  const cat = (tx) => bad.mismatches.filter((m) => m.tx === h(tx)).map((m) => m.category);
  ok(cat(61).includes("amount_mismatch"), "a settlement whose chain amount differs from the record is amount_mismatch");
  ok(cat(62).includes("served_unpaid"), "a recorded settlement the chain does not show is served_unpaid");
  ok(cat(63).includes("paid_unrecorded") && /session channel escrow/.test(bad.mismatches.find((m) => m.tx === h(63)).explanation), "an escrow transfer with no settlement record is paid_unrecorded, named as such");
  ok(bad.mismatches.filter((m) => [61, 62, 63].map(h).includes(m.tx)).every((m) => m.wire === "mpp-session"), "each session item names the session wire");
  // A partial chain read asserts no served_unpaid on a recorded settlement.
  const partialS = reconcileRecords({ start: START, end: END, ledgerRows: [], transfers: { complete: false, source: "feed", rows: [] }, sessionSettlements: [settle(64, 0.001)], sessionEscrow: ESCROW });
  ok(partialS.counts.served_unpaid.total === 0, "a partial read never asserts a recorded settlement unpaid");
  // Off: no session source, the summary has no session leg and reads as before.
  const offS = reconcileRecords({ start: START, end: END, ledgerRows: [row(1)], transfers: { complete: true, source: "rpc", rows: [xfer(1)] }, currencies: [USDCE] });
  ok(!("sessions" in offS.sources) && JSON.stringify(offS) === JSON.stringify(clean), "with sessions off the summary is byte for byte the one before");
  ok(!JSON.stringify(good).toLowerCase().includes(PAYER.slice(2)) && !JSON.stringify(bad).toLowerCase().includes(PAYER.slice(2)), "no payer address in a session summary");
}

// --- the reconciler: idempotence, persistence, status views -----------------
const dir = mkdtempSync(join(tmpdir(), "mpp-rec-"));
const file = join(dir, "state.json");
let chainReads = 0;
const mkRec = (overrides = {}) => createMppReconciler({
  file, log: () => {}, now: () => END + 5 * 3600e3,
  ledgerRows: (a, b) => ledgerRows.filter((r) => r.ts >= a && r.ts < b),
  refunds: (a, b) => refunds.filter((r) => r.createdAt >= a && r.createdAt < b),
  recipients: () => [RECIPIENT], currencies: () => [USDCE, PATHUSD], isOwnWallet: (a) => a === BURNER,
  fetchTransfers: async () => { chainReads++; return transfers; },
  verifyEvm: async (r) => evmChecks.get(String(r.tx).toLowerCase()) || { checked: false },
  stripeLookup: async (pi) => stripeChecks.results.get(pi),
  ...overrides,
});
const rec = mkRec();
const r1 = await rec.runOnce();
ok(r1.ok && r1.day === DAY, "runOnce reconciles the PREVIOUS UTC day by default");
ok(chainReads === 1, "one chain read covers the day and the 7-day window");
const snap1 = JSON.stringify(r1.summary.counts);
const r2 = await rec.runOnce();
ok(JSON.stringify(r2.summary.counts) === snap1 && Object.keys(rec._state().days).length === 1, "idempotent: a rerun replaces the day with the same answer, nothing accumulates");
const [c1, c2] = await Promise.all([rec.runOnce(), rec.runOnce()]);
ok(c1 === c2, "concurrent runs share one run");
ok(existsSync(file) && JSON.parse(readFileSync(file, "utf8")).days[DAY], "state persisted atomically to the store file");
ok(!readFileSync(file, "utf8").toLowerCase().includes(PAYER.slice(2)), "no payer address in the persisted store");
const reloaded = mkRec();
ok(reloaded._state().days[DAY]?.mismatchTotal === r1.summary.mismatchTotal, "a new process warm-starts from the store");

const pub = await rec.status({ full: false });
ok(pub.status === "mismatch" && pub.categories.served_unpaid === "mismatch" && pub.categories.missing_tx === "mismatch", "public status: words per category");
ok(pub.chargedFailedStatus === "charged_failed", "public status: charged-but-failed word from the live refund read");
const nums = []; (function walk(o, p) { if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) walk(v, `${p}.${k}`); else if (typeof o === "number") nums.push(p); })(pub, "");
ok(nums.length === 0, `public status carries no number${nums.length ? `: ${nums.join(",")}` : ""}`);
const op = await rec.status({ full: true });
ok(op.counts.served_unpaid.total === 2 && op.chargedFailed24h.total >= 0 && typeof op.mismatches === "number", "operator status carries the counts and the split");
const d = rec.detail();
ok(Array.isArray(d.day.mismatches) && d.day.mismatches.every((m) => !("payer" in m)), "operator detail itemizes mismatches (tx, slug, amount, category) without a payer field");

const cleanFile = createMppReconciler({ file: join(dir, "clean.json"), log: () => {}, now: () => END + 3600e3, recipients: () => [RECIPIENT], currencies: () => [USDCE], ledgerRows: () => [row(1)], refunds: () => [], fetchTransfers: async () => ({ complete: true, source: "rpc", rows: [xfer(1)] }) });
await cleanFile.runOnce();
ok((await cleanFile.status()).status === "ok" && (await cleanFile.status()).chargedFailedStatus === "ok", "clean run: ok / ok");
ok((await createMppReconciler({ file: join(dir, "none.json"), log: () => {} }).status()).status === "unknown", "never run: unknown");
const staleRec = createMppReconciler({ file: join(dir, "clean.json"), log: () => {}, now: () => END + 60 * 3600e3, refunds: () => [] });
ok((await staleRec.status()).status === "unknown" && (await staleRec.status()).stale === true, "an ok older than 36h reads unknown (stale)");
// The run word: stale once a reconciler that has run before is past its gap,
// ok inside it, unknown before a first run, off with the switch off.
ok((await staleRec.status()).run === "stale" && (await cleanFile.status()).run === "ok", "run reads stale past 36 h since the last run, ok inside it");
ok((await createMppReconciler({ file: join(dir, "none.json"), log: () => {} }).status()).run === "unknown", "...unknown before a first run");
{
  const before = process.env.MPP_RECONCILE;
  process.env.MPP_RECONCILE = "off";
  try { ok((await staleRec.status()).run === "off" && (await staleRec.status()).stale === true, "...and off with MPP_RECONCILE=off, whatever its age"); }
  finally { if (before === undefined) delete process.env.MPP_RECONCILE; else process.env.MPP_RECONCILE = before; }
}
// A run that throws is not a run: lastRunAt stays on the last one that
// finished, so a reconciler failing for days reads stale, and each failure
// logs once.
{
  let clock = END + 3600e3, fail = false;
  const lines = [];
  const R = createMppReconciler({
    file: join(dir, "failing.json"), log: (l) => lines.push(l), now: () => clock, recipients: () => [RECIPIENT], currencies: () => [USDCE],
    ledgerRows: () => [row(1)], refunds: () => [],
    fetchTransfers: async () => { if (fail) throw new Error("chain read refused"); return { complete: true, source: "rpc", rows: [xfer(1)] }; },
  });
  await R.runOnce();
  const finishedAt = (await R.status()).lastRunAt;
  fail = true;
  for (let h = 1; h <= 3; h++) { clock = END + 3600e3 + h * 13 * 3600e3; await R.runOnce(); }
  const st = await R.status();
  ok(st.lastRunAt === finishedAt && R.detail().lastError === "chain read refused", `a run that throws leaves lastRunAt on the last finished run (${st.lastRunAt})`);
  ok(st.run === "stale" && st.status === "unknown" && st.stale === true, `39 h of failing runs read stale, not ok (run ${st.run}, status ${st.status})`);
  ok(lines.filter((l) => /run failed: chain read refused/.test(l)).length === 3, "each failed run logs once");
  fail = false; await R.runOnce();
  ok((await R.status()).run === "ok" && R.detail().failingSince === null, "a finished run reads ok again");
  // Never finished one: unknown inside the gap, stale past it, counted from the first failure.
  let c2 = END + 3600e3;
  const N = createMppReconciler({ file: join(dir, "never.json"), log: () => {}, now: () => c2, recipients: () => [RECIPIENT], ledgerRows: () => [row(1)], refunds: () => [], fetchTransfers: async () => { throw new Error("down"); } });
  await N.runOnce();
  ok((await N.status()).run === "unknown" && (await N.status()).lastRunAt === null, "a reconciler whose only run failed reads unknown inside the gap");
  c2 += 37 * 3600e3; await N.runOnce();
  ok((await N.status()).run === "stale", "...and stale once it has failed for longer than the gap");
}
// From start() until the first check after boot has finished, a stored run
// older than the gap reads unknown (the pagers neither open nor close on it):
// the switch was just lifted, or the service was stopped for days.
{
  let clock = END + 60 * 3600e3, fail = false;
  const mk = (file) => createMppReconciler({
    file: join(dir, file), log: () => {}, now: () => clock, recipients: () => [RECIPIENT], currencies: () => [USDCE], ledgerRows: () => [row(1)], refunds: () => [],
    fetchTransfers: async () => { if (fail) throw new Error("down"); return { complete: true, source: "rpc", rows: [xfer(1)] }; },
  });
  const tick = () => new Promise((r) => setTimeout(r, 60));
  const { copyFileSync } = await import("node:fs");
  copyFileSync(join(dir, "clean.json"), join(dir, "boot-a.json")); copyFileSync(join(dir, "clean.json"), join(dir, "boot-b.json")); copyFileSync(join(dir, "clean.json"), join(dir, "boot-c.json"));
  const A = mk("boot-a.json");
  ok((await A.status()).run === "stale", "a stored run older than the gap reads stale on a reconciler that was never started");
  A.start({ firstDelayMs: 20, everyMs: 3600e3 });
  ok((await A.status()).run === "unknown", "...and unknown from start() until the first check");
  await tick();
  ok((await A.status()).run === "ok", "the first check ran and finished: ok");
  A.stop();
  fail = true;
  const B = mk("boot-b.json");
  B.start({ firstDelayMs: 20, everyMs: 3600e3 });
  ok((await B.status()).run === "unknown", "a second boot waits the same way");
  await tick();
  ok((await B.status()).run === "stale", "the first check ran and failed: stale");
  B.stop();
  // A first run that never ends stops being waited for once a run's time has passed.
  let release; const hang = new Promise((r) => { release = r; });
  const C = createMppReconciler({ file: join(dir, "boot-c.json"), log: () => {}, now: () => clock, recipients: () => [RECIPIENT], ledgerRows: () => [row(1)], refunds: () => [], fetchTransfers: () => hang.then(() => { throw new Error("late"); }) });
  C.start({ firstDelayMs: 20, everyMs: 3600e3 });
  await tick();
  ok((await C.status()).run === "unknown", "a first run still in flight reads unknown");
  clock += 21 * 60_000;
  ok((await C.status()).run === "stale", "...and stale once the time one run may take has passed");
  C.stop(); release(); await tick();
  fail = false;
}
const blindRec = createMppReconciler({ file: join(dir, "blind.json"), log: () => {}, now: () => END + 3600e3, recipients: () => [RECIPIENT], ledgerRows: () => [row(1)], refunds: () => [], fetchTransfers: async () => ({ complete: false, source: "rpc", rows: [], error: "unreadable" }) });
await blindRec.runOnce();
ok((await blindRec.status()).status === "unknown", "reconciler with an unreadable chain reports unknown");
const offRec = createMppReconciler({ file: join(dir, "off.json"), log: () => {}, now: () => END + 3600e3, recipients: () => [], ledgerRows: () => [], refunds: () => [], fetchTransfers: async () => { throw new Error("must not read the chain"); } });
const offRun = await offRec.runOnce();
ok(offRun.ok && (await offRec.status()).status === "ok", "Tempo not configured: no chain read, the day is ok");
process.env.MPP_RECONCILE = "off";
ok(rec.start() === null, "MPP_RECONCILE=off disarms the timer");
delete process.env.MPP_RECONCILE;

// --- operator explanations: one item marked understood, never hidden -------
{
  ok(INFO_CATEGORIES.includes("explained") && !MISMATCH_CATEGORIES.includes("explained"), "explained is informational, never a mismatch category");
  const pure = reconcileRecords({ start: START, end: END, ledgerRows, transfers, refunds, evmChecks, stripeChecks, currencies: [USDCE, PATHUSD], isOwnWallet: (a) => a === BURNER,
    explained: new Map([[h(4), { note: "known", at: "2026-09-21T00:00:00.000Z" }], [h(22), { note: "not a mismatch", at: null }]]) });
  ok(pure.info.some((m) => m.category === "explained" && m.tx === h(4) && m.explainedCategory === "amount_mismatch" && m.note === "known") && !pure.mismatches.some((m) => m.tx === h(4)), "pure: an explained amount_mismatch moves to explained with its original category and note");
  ok(pure.mismatches.some((m) => m.category === "charged_failed" && m.tx === h(22)), "pure: a charged_failed debt is not explainable (it is not a mismatch)");
  ok(pure.mismatchTotal === sum.mismatchTotal - 1, "pure: the mismatch total drops by exactly the explained item");

  const xdir = mkdtempSync(join(tmpdir(), "mpp-rec-x-"));
  const DEV_TX = h(3);
  const xRows = [row(1)];
  const xTransfers = { complete: true, source: "feed", rows: [xfer(1), xfer(3, { sender: BURNER })] };
  const snapRows = JSON.stringify(xRows), snapXfers = JSON.stringify(xTransfers);
  let xReads = 0;
  const mkX = (o = {}) => createMppReconciler({
    file: join(xdir, "state.json"), explainedFile: join(xdir, "explained.json"), log: () => {}, now: () => END + 5 * 3600e3,
    ledgerRows: (a, b) => xRows.filter((r) => r.ts >= a && r.ts < b), refunds: () => [],
    recipients: () => [RECIPIENT], currencies: () => [USDCE], isOwnWallet: (a) => a === BURNER,
    fetchTransfers: async () => { xReads++; return xTransfers; }, ...o,
  });
  const X = mkX();
  await X.runOnce();
  ok((await X.status()).status === "mismatch" && (await X.status()).window7d === "mismatch", "before: the dev-test transfer holds the day and the window at mismatch");
  const responses = [];
  const readsBefore = xReads;
  const e1 = await X.explain({ tx: DEV_TX.toUpperCase().replace("0X", "0x"), note: "own dev-test transfer <b>not a sale</b>" });
  responses.push(e1);
  ok(e1.ok && e1.matched === true && e1.changed === true && e1.tx === DEV_TX, "explain: accepted, matched the item, reference stored case-folded");
  ok(e1.status.status === "ok" && e1.status.window7d === "ok" && e1.reran.length >= 1 && e1.reran.every((r) => r.ok) && xReads > readsBefore, "explain re-runs at once: day and window read ok");
  const det = X.detail();
  ok(det.day.info.some((m) => m.category === "explained" && m.tx === DEV_TX && m.explainedCategory === "paid_unrecorded" && m.note === "own dev-test transfer <b>not a sale</b>") && !det.day.mismatches.some((m) => m.tx === DEV_TX), "operator rows: the item is under explained with its original category and the note as given");
  ok(det.window.info.some((m) => m.category === "explained" && m.tx === DEV_TX), "operator rows: the window carries it as explained too");
  ok((await X.status({ full: true })).counts.explained.total === 1, "operator counts: explained is counted");
  const pubX = await X.status({ full: false });
  const pubS = JSON.stringify(pubX);
  ok(!pubS.includes(DEV_TX.slice(2)) && !pubS.includes("dev-test") && !("explained" in pubX.categories) && !/"note"|"tx"/.test(pubS), "public status: no tx, no note, no new field");
  ok(JSON.stringify(xRows) === snapRows && JSON.stringify(xTransfers) === snapXfers, "explaining never alters ledger rows or chain evidence");
  const stored = JSON.parse(readFileSync(join(xdir, "explained.json"), "utf8"));
  ok(stored.entries.length === 1 && Object.keys(stored.entries[0]).sort().join() === "at,note,tx", "explanations persist as {tx, note, at} only");
  ok(mkX().detail().explained.some((e) => e.tx === DEV_TX), "a new process reads the explanations back");

  const r1x = await X.explain({ tx: DEV_TX, action: "restore" });
  responses.push(r1x);
  ok(r1x.ok && r1x.changed && r1x.status.status === "mismatch" && r1x.status.window7d === "mismatch", "restore: the day and window read mismatch again");
  ok(X.detail().day.mismatches.some((m) => m.tx === DEV_TX && m.category === "paid_unrecorded"), "restore: the item is back in its original category");
  const r2x = await X.explain({ tx: DEV_TX, action: "restore" });
  ok(r2x.ok && r2x.changed === false && r2x.reran.length === 0, "restoring a reference that is not explained changes nothing");

  const u = await X.explain({ tx: h(0xabcdef), note: "explained ahead of time" });
  responses.push(u);
  ok(u.ok && u.matched === false && /no reconciliation item/.test(u.matchNote) && u.status.status === "mismatch", "an unknown but well-shaped reference is kept, reported as matching no item");
  const pi = await X.explain({ tx: "pi_3MtwBwLkdIwHu7ix28a3tqPa", note: "stripe test" });
  ok(pi.ok && pi.tx === "pi_3MtwBwLkdIwHu7ix28a3tqPa", "a PaymentIntent id is an accepted reference shape (kept exact)");

  const refuse = async (input, code, m) => { try { await X.explain(input); ok(false, m); } catch (e) { responses.push({ error: e.message }); ok(e.statusCode === code, `${m} (${e.statusCode})`); } };
  await refuse({ tx: PAYER, note: "x" }, 400, "a 20-byte address is refused as a reference");
  await refuse({ tx: "0x" + "ab".repeat(31), note: "x" }, 400, "a short hash is refused");
  await refuse({ tx: ` ${DEV_TX}`, note: "x" }, 400, "a padded reference is refused");
  await refuse({ tx: "pi_bad", note: "x" }, 400, "a too-short PaymentIntent id is refused");
  await refuse({ tx: 12345, note: "x" }, 400, "a non-string reference is refused");
  await refuse({ tx: DEV_TX }, 400, "explain without a note is refused");
  await refuse({ tx: DEV_TX, note: "   " }, 400, "a blank note is refused");
  await refuse({ tx: DEV_TX, note: "x".repeat(EXPLAIN_NOTE_MAX + 1) }, 400, "an oversize note is refused");
  await refuse({ tx: DEV_TX, note: "line\nbreak" }, 400, "a note with a control character is refused");
  await refuse({ tx: DEV_TX, note: "zero\u200bwidth" }, 400, "a note with an invisible character is refused");
  await refuse({ tx: DEV_TX, note: "x", action: "delete" }, 400, "an unknown action is refused");
  ok((await X.explain({ tx: DEV_TX, note: "x".repeat(EXPLAIN_NOTE_MAX) })).ok, "a note at the length bound is accepted");

  const C = createMppReconciler({ file: join(xdir, "cap.json"), explainedFile: join(xdir, "cap-explained.json"), maxExplained: 2, log: () => {}, now: () => END + 3600e3, refunds: () => [] });
  await C.explain({ tx: h(501), note: "a" }); await C.explain({ tx: h(502), note: "b" });
  await (async () => { try { await C.explain({ tx: h(503), note: "c" }); ok(false, "cap"); } catch (e) { ok(e.statusCode === 409 && /at most 2/.test(e.message), "the explained entries are capped; one past the cap is refused"); } })();
  ok((await C.explain({ tx: h(502), note: "b2" })).ok && C.detail().explained.length === 2, "re-explaining an entry at the cap updates its note");
  ok(!JSON.stringify(responses).toLowerCase().includes(PAYER.slice(2)) && !readFileSync(join(xdir, "explained.json"), "utf8").toLowerCase().includes(PAYER.slice(2)), "nothing payer-shaped in any explain response or the stored explanations");
}

// --- the reported day and window never move backwards ----------------------
// explain() re-runs the latest day and the older days that carry the
// reference; a re-run that fails must never leave an older day (or its
// window) reported as the current one.
{
  const ldir = mkdtempSync(join(tmpdir(), "mpp-rec-ld-"));
  const D1 = "2026-10-03", D2 = "2026-10-04";
  const d1 = dayStartMs(D1), d2 = d1 + 86_400_000;
  const OLD_TX = h(0x3003), NEW_TX = h(0x4004);
  let calls = 0;
  const failOn = new Set(); // read numbers that fail
  const L = createMppReconciler({
    file: join(ldir, "state.json"), explainedFile: join(ldir, "explained.json"), log: () => {}, now: () => d2 + 86_400_000 + 5 * 3600e3,
    ledgerRows: () => [], refunds: () => [], recipients: () => [RECIPIENT], currencies: () => [USDCE],
    fetchTransfers: async () => {
      if (failOn.has(++calls)) throw new Error("chain read down");
      return { complete: true, source: "feed", rows: [xfer(0x4004, { amountAtomic: "2000000", ts: d2 + 36e6, sender: "0x" + "dd".repeat(20) }), xfer(0x3003, { ts: d1 + 36e6, sender: BURNER })] };
    },
  });
  await L.ready();
  await L.runOnce({ day: D1 });
  await L.runOnce({ day: D2 });
  const before = await L.status();
  ok(before.day === D2 && before.window7d === "mismatch", "back-step: the latest day is reported, its window at mismatch");
  // A direct re-run of an older day stores it but never makes it the reported day.
  const older = await L.runOnce({ day: D1 });
  const afterOlder = await L.status();
  ok(older.ok && afterOlder.day === D2 && L.detail().lastDay === D2 && L.detail().window.to === D2, "back-step: re-running an older day keeps the latest day and its window reported");
  // Shape A: the latest-day re-run fails, the older one succeeds.
  failOn.add(calls + 1); // the first re-run (the latest day) fails, the older one succeeds
  const e = await L.explain({ tx: OLD_TX, note: "own test transfer" });
  const failed = e.reran.filter((r) => !r.ok).map((r) => r.day);
  ok(e.reran.length === 2 && failed.join() === D2 && e.reran.find((r) => r.day === D1)?.ok === true, `back-step: the latest re-run failed, the older one ran, and reran says so (${JSON.stringify(e.reran)})`);
  ok(e.status.day === D2 && e.status.window7d === "mismatch" && L.detail().lastDay === D2 && L.detail().window.to === D2,
    `back-step: with the latest re-run failed the status stays on the latest day and its mismatch (${JSON.stringify(e.status)})`);
  // Shape B (the review repro): the older re-run succeeds, the latest fails, whichever runs first.
  await L.explain({ tx: OLD_TX, action: "restore" });
  await L.runOnce({ day: D2 });
  failOn.add(calls + 2); // the first re-run reads fine, the second fails
  const e2 = await L.explain({ tx: OLD_TX, note: "own test transfer" });
  ok(e2.reran.some((r) => !r.ok) && e2.status.day === D2 && e2.status.window7d === "mismatch" && L.detail().window.to === D2,
    `back-step: one re-run failed and the reported day and window are still the latest (${JSON.stringify(e2.status)})`);
  ok(!JSON.stringify(e2).includes(NEW_TX.slice(2)), "back-step: the explain answer carries no unrelated reference");
}

// --- chain readers ---------------------------------------------------------
{
  const page = (data, nextCursor = null) => ({ ok: true, status: 200, json: async () => ({ data, nextCursor }) });
  const t = (hash, rcpt = RECIPIENT) => ({ id: hash, transactionHash: hash, timestamp: new Date(at(10)).toISOString(), recipient: rcpt, sender: PAYER, sourceToken: { address: USDCE, decimals: 6 }, sourceAmount: { baseUnits: "1000" } });
  const urls = [];
  const f1 = await fetchTransfersFromFeed({ apiKey: "k", recipients: [RECIPIENT], fromMs: START, toMs: END, fetchImpl: async (u) => { urls.push(u); return urls.length === 1 ? page([t(h(1))], "c2") : page([t(h(2))]); } });
  ok(f1.complete && f1.rows.length === 2 && f1.rows[0].amountAtomic === "1000", "feed reader pages by cursor to the end");
  ok(/recipient=0x/.test(urls[0]) && /timestamp\.from=/.test(urls[0]) && /timestamp\.to=/.test(urls[0]) && /cursor=c2/.test(urls[1]), "feed reader filters by recipient and time window");
  let calls = 0;
  const f2 = await fetchTransfersFromFeed({ apiKey: "k", recipients: [RECIPIENT], fromMs: START, toMs: END, fetchImpl: async () => { calls++; return page([t(h(1), "0x" + "11".repeat(20))], "more"); } });
  ok(!f2.complete && /not honoured/.test(f2.error) && calls === 1, "a feed that ignores the recipient filter is abandoned after ONE page (caller falls back)");
  const f3 = await fetchTransfersFromFeed({ apiKey: "k", recipients: [RECIPIENT], fromMs: START, toMs: END, fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
  ok(!f3.complete && /401/.test(f3.error), "feed HTTP error is incomplete, not empty-and-complete");
  const f4 = await fetchTransfersFromFeed({ recipients: [RECIPIENT], fromMs: START, toMs: END });
  ok(!f4.complete, "no data key: incomplete");

  // RPC: 1 block per second from ts 0, latest block = END/1000 + 100.
  const latest = Math.floor(END / 1000) + 100;
  const getLogs = [];
  const rpcFn = async (m, p) => {
    if (m === "eth_blockNumber") return "0x" + latest.toString(16);
    if (m === "eth_getBlockByNumber") return { timestamp: "0x" + parseInt(p[0], 16).toString(16) };
    if (m === "eth_getLogs") { getLogs.push(p[0]); return getLogs.length === 1 ? [{ transactionHash: h(1), address: USDCE, data: "0x3e8", blockNumber: "0x" + Math.floor(at(10) / 1000).toString(16), topics: [p[0].topics[0], "0x" + PAYER.slice(2).padStart(64, "0"), "0x" + RECIPIENT.slice(2).padStart(64, "0")] }] : []; }
    throw new Error(m);
  };
  const r = await fetchTransfersFromRpc({ rpcFn, recipients: [RECIPIENT], fromMs: START, toMs: END, chunk: 40_000 });
  ok(r.complete && r.rows.length === 1 && r.rows[0].amountAtomic === "1000" && r.rows[0].ts === at(10), "RPC reader: block range from timestamps, amount + time decoded");
  ok(getLogs.length === 3 && getLogs.every((q) => !q.address && Array.isArray(q.topics[2])), "RPC reader chunks under the cap and applies NO token filter (so a wrong currency is visible)");
  const bad = await fetchTransfersFromRpc({ rpcFn: async () => { throw new Error("rpc down"); }, recipients: [RECIPIENT], fromMs: START, toMs: END });
  ok(!bad.complete && /unreadable/.test(bad.error), "RPC failure is incomplete, never a clean empty read");
}

// --- source pins: the debts the reconciler counts must actually be recorded --
{
  const src = serverSource();
  // Every rail charges only a final 200 (src/chargeable-answer.js), so the
  // debt branch opens on any answer that is not chargeable, a >= 400 among them.
  const at = src.indexOf("} else if ((req.tempoSettled || req.stripeSettled) && !isChargeableAnswer(res.statusCode)");
  const branch = at >= 0 ? src.slice(at) : "";
  ok(branch.length > 0 && /recordRefundOwed\(\{[\s\S]{0,600}wire: req\.tempoSettled \? "mpp-tempo" : "mpp-stripe"/.test(branch.slice(0, 3000)),
    "server.js records a refund debt (wire mpp-tempo / mpp-stripe) when a Tempo/Stripe settle is followed by an answer that is not a final 200");
  ok(/function x402WireOf\(req\) \{[\s\S]{0,160}return req\.mppCredential \? "mpp" : "x402";/.test(src) && (src.match(/wire: x402WireOf\(req\)/g) || []).length >= 2, "server.js tags x402-path debts with the wire (x402WireOf), so MPP evm charged-failures are countable");
  ok(/mppReconcile: await mppReconciler\.status\(\{ full \}\)/.test(src), "gateway-status passes the operator flag (public view is words only)");
  ok(/createMppReconciler\(\{[\s\S]{0,2000}sessionSettlements: \(since, until\) => mppSessionSettlements\(since, until\),\s*sessionEscrow: SESSION_ESCROW,/.test(src), "the reconciler is handed the session wire's settlement record and the channel escrow");
}

// --- booted server: operator auth + the public view -------------------------
{
  const TOKEN = "mpp-reconcile-test-operator-token-0123456789";
  const srv = await bootServer({
    stores: "mpp-reconcile",
    timeoutMs: 60_000,
    env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", AGENT402_OPERATOR_TOKEN: TOKEN, MPP_RECONCILE_FILE: join(dir, "server.json"), MPP_RECONCILE_EXPLAINED_FILE: join(dir, "server-explained.json"), MPP_RECONCILE: "off" },
  });
  const base = srv.url;
  ok(true, "server booted");
  const noAuth = await fetch(`${base}/__operator/mpp-reconcile.json`);
  ok(noAuth.status === 404, "GET /__operator/mpp-reconcile.json without the token: 404");
  const noAuthRun = await fetch(`${base}/__operator/mpp-reconcile/run`, { method: "POST" });
  ok(noAuthRun.status === 404, "POST /__operator/mpp-reconcile/run without the token: 404");
  const authed = await fetch(`${base}/__operator/mpp-reconcile.json`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const aBody = await authed.json().catch(() => ({}));
  ok(authed.status === 200 && aBody.status && "lastRunAt" in aBody, "operator GET answers the detail");
  const run = await fetch(`${base}/__operator/mpp-reconcile/run`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } });
  const runBody = await run.json().catch(() => ({}));
  ok(run.status === 200 && runBody.ok === true, "operator POST runs a reconciliation");
  const gs = await (await fetch(`${base}/api/gateway-status`)).json();
  ok(typeof gs.mppReconcile?.status === "string" && typeof gs.mppReconcile?.chargedFailedStatus === "string", "public /api/gateway-status carries mppReconcile status words");
  ok(!("counts" in gs.mppReconcile) && !("chargedFailed24h" in gs.mppReconcile), "...and no counts");
  const X_TX = h(0x5eed);
  const post = (body, auth = true) => fetch(`${base}/__operator/mpp-reconcile/explain`, { method: "POST", headers: { "content-type": "application/json", ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}) }, body: JSON.stringify(body) });
  const xNo = await post({ tx: X_TX, note: "dev test" }, false);
  ok(xNo.status === 404, "POST /__operator/mpp-reconcile/explain without the token: 404");
  ok(!existsSync(join(dir, "server-explained.json")), "...and nothing was stored");
  const xBad = await post({ tx: PAYER, note: "dev test" });
  ok(xBad.status === 400, "operator explain with an address-shaped tx: 400");
  const xBadNote = await post({ tx: X_TX, note: "y".repeat(EXPLAIN_NOTE_MAX + 1) });
  ok(xBadNote.status === 400, "operator explain with an oversize note: 400");
  const xOk = await post({ tx: X_TX, note: "<script>dev test</script>" });
  const xBody = await xOk.json().catch(() => ({}));
  ok(xOk.status === 200 && /application\/json/.test(xOk.headers.get("content-type") || "") && xBody.ok === true && xBody.tx === X_TX && xBody.matched === false && typeof xBody.status?.status === "string", "operator explain: 200 JSON with the new status words, unmatched reference reported");
  const det2 = await (await fetch(`${base}/__operator/mpp-reconcile.json`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  ok(det2.explained?.some((e) => e.tx === X_TX && e.note === "<script>dev test</script>"), "operator detail lists the explanation, note stored as given");
  const gs2 = JSON.stringify((await (await fetch(`${base}/api/gateway-status`)).json()).mppReconcile);
  ok(!gs2.includes(X_TX.slice(2)) && !gs2.includes("dev test"), "public mppReconcile carries neither the tx nor the note");
  const xRestore = await post({ tx: X_TX, action: "restore" });
  const rBody = await xRestore.json().catch(() => ({}));
  ok(xRestore.status === 200 && rBody.changed === true && rBody.explainedCount === 0, "operator restore lifts the mark");
  // The detail's day rows come from this machine's local sales ledger (other suites' fixtures), so only the explain answers and the stored explanations are checked here.
  ok(!JSON.stringify([xBody, rBody, det2.explained]).toLowerCase().includes(PAYER.slice(2)), "no payer address in any explain response or the listed explanations");
  srv.child.kill();
}

console.log(`\ntest-mpp-reconcile: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
