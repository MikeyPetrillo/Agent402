// The real wiring of a credits top-up paid from a wallet
// (src/credits-purchase-wiring.js createCreditsPurchaseService): the engine,
// the real challenge mint and credential readers, a real credits store and
// the real refund ledger (file backend), with only the calls that reach
// Tempo stubbed (validate, broadcast, the sender proof, the chain reads).
//   - a paid purchase is credited and its Payment-Receipt is a header a
//     client can read;
//   - an unread chain answers 202 and the sweep credits it later;
//   - a transfer already sent is owed at what the chain shows, once;
//   - the wind-down books one owed row per wallet payment, screened first,
//     and a share closes when its ledger row is paid;
//   - the operator view, the status word, the re-screen on a list refresh
//     and the retention pass.
// Offline: nothing reaches a chain, a relay or production.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const SCRATCH = mkdtempSync(join(tmpdir(), "test-credits-purchase-wiring-"));
const PAYTO = "0x2222222222222222222222222222222222222222";
process.env.REFUND_DB_DIR = join(SCRATCH, "refunds");
process.env.SALES_LEDGER_DB = join(SCRATCH, "sales.db");
process.env.MPP_SECRET_KEY = "wiring-test-secret-not-a-real-one";
process.env.TEMPO_API_KEY = "test-only";
process.env.TEMPO_RECIPIENT_ADDRESS = PAYTO;
process.env.TEMPO_CURRENCY = "usdc,pathusd";
delete process.env.CREDITS_MPP_PURCHASE;

const { Challenge, Credential, Receipt } = await import("mppx");
const { mintTempoTestCredential } = await import("./lib/tempo-test-credential.js");
const { createCredits, hashKey, CREDIT_PACKS } = await import("../src/credits.js");
const S = await import("../src/credits-sales.js");
const P = await import("../src/credits-purchase.js");
const W = await import("../src/credits-purchase-wiring.js");
const RL = await import("../src/refund-ledger.js");
const { runLedgerRetention, purchaseRecordDeps } = await import("../src/ledger-retention.js");
looseCreditsChecks?.();

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const SECRET = process.env.MPP_SECRET_KEY, REALM = "wiring.test", BASE = "https://wiring.test";
const TERMS = S.creditsTermsVersion();
const WALLET_A = "0x1111111111111111111111111111111111111111", WALLET_B = "0x3333333333333333333333333333333333333333", WALLET_C = "0x4444444444444444444444444444444444444444";
const USDC_E = "0x20c000000000000000000000b9537d11c60e8b50";

// ---- a Stripe stub and a real credits store ---------------------------------------
const sessions = {}, charges = {}, made = {};
let seq = 0;
const stripe = {
  checkout: { sessions: { retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } },
  paymentIntents: { retrieve: async (pi) => { const c = charges[pi]; return { id: pi, latest_charge: c ? { amount: c.amount, amount_refunded: c.amount_refunded, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } : null }; } },
  refunds: {
    create: async (a) => { const r = { id: `re_${++seq}`, amount: a.amount, status: "succeeded", payment_intent: a.payment_intent, metadata: a.metadata || {} }; made[r.id] = r; charges[a.payment_intent].amount_refunded += a.amount; return { ...r }; },
    retrieve: async (id) => ({ ...made[id] }),
    list: async ({ payment_intent }) => ({ data: Object.values(made).filter((r) => r.payment_intent === payment_intent).map((r) => ({ ...r })) }),
  },
};
const DIR = join(SCRATCH, "keys");
const loads = [];
let service = null;
const cr = createCredits({ stripe, baseUrl: BASE, storeDir: DIR, log: () => {}, onLoad: (l) => loads.push(l), walletRefundOwed: (part) => service.windDownOwed(part) });
const recOf = (key) => JSON.parse(readFileSync(join(DIR, `k_${hashKey(key)}.json`), "utf8"));
const buy = async (id, pack, pi, email, { state = "CA", postal = "94105", country = "US" } = {}) => {
  sessions[id] = { id, mode: "payment", payment_status: "paid", payment_intent: pi, customer_details: { email, address: { country, state, postal_code: postal } }, metadata: { credits_pack: pack, terms: S.CREDITS_PURCHASE_TERMS_DATE }, custom_fields: [{ key: "use", dropdown: { value: "business" } }, { key: "terms", dropdown: { value: "agreed" } }] };
  charges[pi] = { amount: CREDIT_PACKS[pack].cents, amount_refunded: 0 };
  return cr.claim(id);
};

// ---- the service, with the Tempo calls stubbed -------------------------------------
const held = new Map();
const replayGuard = {
  begin: async (k) => { if (held.has(k)) return held.get(k) === "settled" ? "replay" : "busy"; held.set(k, "held"); return "ok"; },
  release: async (k) => { if (held.get(k) === "held") held.delete(k); },
  settle: async (k) => { held.set(k, "settled"); },
};
const io = { payer: WALLET_A, chain: () => ({ state: "unknown" }), relay: null, push: null, broadcasts: 0 };
const events = [];
const lists = { listed: new Set(), unavailable: false, mark: "m1" };
const screen = {
  screen: (addresses) => {
    if (lists.unavailable) return { verdict: "unavailable" };
    const hit = (addresses || []).map((a) => String(a).toLowerCase()).find((a) => lists.listed.has(a));
    return hit ? { verdict: "listed", address: hit, publishDate: "2026-12-22" } : { verdict: "clear", publishDate: "2026-12-22", fetchedAt: 1 };
  },
  listsUnavailable: () => lists.unavailable,
  listsMark: () => lists.mark,
};
const store = P.createMemoryPurchaseStore();
const gets = [];
const spied = { ...store, get: async (id) => { gets.push(id); return store.get(id); } };
service = W.createCreditsPurchaseService({
  credits: cr, replayGuard, verifyOriginalKey: async () => true, secretKey: SECRET, realm: REALM, baseUrl: BASE, packs: () => CREDIT_PACKS,
  recordOwed: async (row) => (io.owedDown ? "failed" : RL.recordRefundOwedVerdict(row)),
  ledgerHolds: async (tx) => { const row = tx ? await RL.refundByEvidenceFresh(tx) : null; return Boolean(row && row.status !== "void"); },
  ledgerKnows: async (tx) => Boolean(tx && await RL.refundByEvidenceFresh(tx)),
  ledgerRowOf: (evidence) => RL.refundByEvidenceFresh(evidence),
  saleOf: async () => false,
  recordSanctions: async (ev) => { events.push(ev); return { id: events.length }; },
  termsText: () => "the terms", isOwnKey: () => false, rateLimited: () => false,
  isEuUk: (c) => ["DE", "FR", "GB"].includes(c),
  store: spied, screen, log: () => {},
  io: {
    validate: async () => ({ ok: true, validation: {} }),
    prove: async () => ({ status: "proven", address: io.payer, addresses: [io.payer] }),
    broadcast: async () => { io.broadcasts++; if (io.onBroadcast) await io.onBroadcast(); return io.relay || { ok: true, receipt: { method: "tempo", status: "success", timestamp: new Date().toISOString(), reference: `0x${"ab".repeat(32)}` } }; },
    pullOutcome: async () => io.chain(),
    pushTransfer: async () => (typeof io.push === "function" ? io.push() : io.push),
  },
});
ok(service && typeof service.engine.pay === "function" && typeof service.windDownOwed === "function" && typeof service.settleOwedByHand === "function" && typeof service.rescreenIfListsMoved === "function", "the service builds with the real mint, readers and ledger");

let n = 0;
/** One purchase through the engine: the real 402, a real signed transaction for it, then the paid request. */
async function purchase(K, packKey, { payer = WALLET_A, chain, country = null, region = null, token = null } = {}) {
  const cents = CREDIT_PACKS[packKey].cents;
  const id = service.engine.idOf(K.keyId, `idem-${++n}`);
  const offer = service.engine.quote({ keyId: K.keyId, packKey, cents, id, keyInAuthorization: false });
  const all = Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": offer.header }));
  const ch = token ? all.find((c) => String(c.request.currency).toLowerCase() === token) : all[0];
  const credential = mintTempoTestCredential(new Response(null, { status: 402, headers: { "WWW-Authenticate": Challenge.serialize(ch) } }), { validBefore: Math.floor(Date.now() / 1000) + 25 });
  const tx = service.engine.rowOf ? null : null;
  io.payer = payer;
  const ids = (() => { try { return Credential.deserialize(credential.replace(/^Payment /, "")); } catch { return null; } })();
  void ids; void tx;
  io.lastTx = null;
  io.chain = () => {
    const row = store._rows.get(id);
    io.lastTx = row?.tx || null;
    return typeof chain === "function" ? chain(row) : { state: "final", txId: row?.tx, amountAtomic: String(cents * 10_000), currency: row?.token, bound: true, exact: true };
  };
  const out = await service.engine.pay({ keyId: K.keyId, id, packKey, cents, credential, country, region, who: null, own: false, keyInAuthorization: false });
  return { id, out, offer, challenge: ch, credential, row: () => store._rows.get(id) };
}

// ---- 1. a paid purchase -------------------------------------------------------------
const K = await buy("cs_1", "credits-20", "pi_1", "a@x.com");
{
  const offerOnly = service.engine.quote({ keyId: K.keyId, packKey: "credits-10", cents: 1000, id: service.engine.idOf(K.keyId, "peek"), keyInAuthorization: false });
  const chs = Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": offerOnly.header }));
  ok(chs.length === 2 && chs.every((c) => c.method === "tempo" && c.intent === "charge" && c.request.amount === "10000000" && String(c.request.recipient).toLowerCase() === PAYTO), `the 402 carries one tempo charge challenge per accepted token, for exactly the pack, to our address (${chs.length})`);
  const p = await purchase(K, "credits-10", { country: "DE", region: "US-NY" });
  ok(p.out.http === 200 && p.out.body.status === "credited" && p.out.body.creditedUsd === "10.00", `a paid purchase is credited (${p.out.http} ${JSON.stringify(p.out.body).slice(0, 120)})`);
  const header = p.out.headers?.["Payment-Receipt"];
  let receipt = null;
  try { receipt = Receipt.deserialize(header); } catch { receipt = null; }
  ok(typeof header === "string" && !/object Object/.test(header) && receipt && receipt.method === "tempo" && receipt.status === "success", `the Payment-Receipt header is one a client can read (${String(header).slice(0, 30)})`);
  ok(typeof p.row().receipt === "string" && p.row().receipt === header && p.row().credential == null, "the row keeps the receipt for a replay and drops the signed transaction once credited");
  ok(recOf(K.key).balanceMicro === 30_000_000, "the key holds the card's $20 and the wallet's $10");
  const load = loads.find((l) => l.wallet);
  ok(load && load.wallet.tx === p.row().tx && load.priceUsd === 10 && load.keyId === K.keyId, "the pack is booked as a wallet prepayment under the transfer's hash");
  ok(p.row().billingCountry === "US" && p.row().billingState === "CA" && p.row().requestCountry === "DE" && !/US-NY|requestRegion|requestNewYork/.test(JSON.stringify(p.row())) && Array.isArray(p.row().flags) && p.row().flags.includes("request-country-eu-uk") && p.row().flags.includes("request-region-ny"), `the credited row carries where the key is billed, and flags a request from the EU or from New York without refusing it (${JSON.stringify(p.row().flags)})`);
  // The same Idempotency-Key again: the same purchase, the receipt again, no second broadcast.
  const sentBefore = io.broadcasts;
  const again = await service.engine.pay({ keyId: K.keyId, id: p.id, packKey: "credits-10", cents: 1000, credential: p.credential, who: null });
  ok(again.http === 200 && again.body.id === p.id && again.headers?.["Payment-Receipt"] === header && io.broadcasts === sentBefore && recOf(K.key).balanceMicro === 30_000_000, "the same Idempotency-Key returns the same purchase and its receipt, with nothing sent or credited twice");
}

// ---- 2. the chain cannot be read: never "not charged" --------------------------------
{
  const p = await purchase(K, "credits-5", { chain: () => ({ state: "unknown" }) });
  ok(p.out.http === 202 && p.out.body.status === "processing" && p.row().state === "settling", `an unread chain answers 202 and the row stays settling (${p.out.http} ${p.row().state})`);
  ok(recOf(K.key).balanceMicro === 30_000_000 && Object.keys(recOf(K.key).pendingLoads || {}).includes(p.id), "the room stays reserved while it settles");
  await service.sweep();
  ok(p.row().state === "settling", "a sweep that still cannot read the chain changes nothing");
  io.chain = () => ({ state: "final", txId: p.row().tx, amountAtomic: "5000000", currency: p.row().token, bound: true, exact: true });
  await service.sweep();
  ok(p.row().state === "credited" && recOf(K.key).balanceMicro === 35_000_000, "once the chain shows the payment final the sweep credits it");
}

// ---- 3. a transfer already sent against a purchase challenge -------------------------
{
  const id = service.engine.idOf(K.keyId, "idem-push");
  const offer = service.engine.quote({ keyId: K.keyId, packKey: "credits-10", cents: 1000, id, keyInAuthorization: false });
  const [ch] = Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": offer.header }));
  const hash = `0x${"c1".repeat(32)}`;
  const pushed = Credential.serialize({ challenge: ch, payload: { type: "hash", hash } });
  // The chain cannot be read: nothing is booked on the request's word.
  io.push = null;
  let v = await service.engine.refusedPush(pushed, ch);
  ok(v !== "owed" && !(await RL.refundByEvidenceFresh(hash)), `an unread transfer books nothing (${v})`);
  // The chain shows $7 from WALLET_C (the request said $10 and names no payer): owed $7 to WALLET_C.
  io.push = { from: WALLET_C, value: "7000000", currency: USDC_E };
  v = await service.engine.refusedPush(pushed, ch);
  const row = await RL.refundByEvidenceFresh(hash);
  ok(row && row.status === "owed" && Number(row.priceUsd) === 7 && String(row.payer).toLowerCase() === WALLET_C && row.wire === "mpp-tempo-credits" && row.network === "tempo", `the transfer is owed at the amount and to the sender the chain shows (${v}; ${row ? `$${row.priceUsd} to ${String(row.payer).slice(0, 6)}` : "no row"})`);
  ok(recOf(K.key).balanceMicro === 35_000_000, "and it is never credited");
  const again = await service.engine.refusedPush(pushed, ch);
  const all = (await RL.refundByEvidenceFresh(hash));
  ok(again !== "owed" && all && Number(all.priceUsd) === 7, `the same transfer again books nothing more (${again})`);
  // A challenge that is not a purchase challenge of ours is not this route's to book.
  const foreign = Challenge.from({ secretKey: "another", realm: REALM, method: "tempo", intent: "charge", request: { amount: "1000000", currency: USDC_E, recipient: PAYTO, methodDetails: { chainId: 4217 } } });
  const hash2 = `0x${"c2".repeat(32)}`;
  const v2 = await service.engine.refusedPush(Credential.serialize({ challenge: foreign, payload: { type: "hash", hash: hash2 } }), foreign);
  ok(v2 === "foreign" && !(await RL.refundByEvidenceFresh(hash2)), `a transfer against a challenge this server did not mint books nothing (${v2})`);
  // Nor one against a challenge of ours that was issued for a paid call, not a purchase.
  const { mintTempoChallenge } = await import("../src/mpp-tempo.js");
  const callHeader = mintTempoChallenge({ priceUsd: 2, description: "a paid call", realm: REALM, secretKey: SECRET });
  const [callCh] = Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": callHeader }));
  const hash3 = `0x${"c3".repeat(32)}`;
  const v3 = await service.engine.refusedPush(Credential.serialize({ challenge: callCh, payload: { type: "hash", hash: hash3 } }), callCh);
  ok(v3 === "foreign" && !(await RL.refundByEvidenceFresh(hash3)), `nor one against a challenge of ours issued for a paid call (${v3})`);
}

// ---- 4. the wind-down: one owed row per wallet payment, screened, closed when paid ---
{
  const K2 = await buy("cs_2", "credits-20", "pi_2", "b@x.com");
  const a = await purchase(K2, "credits-10", { payer: WALLET_A });
  const b = await purchase(K2, "credits-5", { payer: WALLET_B, token: "0x20c0000000000000000000000000000000000000" });
  ok(a.out.http === 200 && b.out.http === 200 && recOf(K2.key).balanceMicro === 35_000_000, "a key with $20 by card, $10 from one wallet and $5 from another");
  const txA = a.row().tx, txB = b.row().tx;
  // The standalone booking refuses what the purchase record does not back.
  const book = W.createWalletCreditWindDown({ store, screen, recordOwed: async () => "minted" });
  ok(await book({ keyId: K2.keyId, purchase: a.id, tx: `0x${"ee".repeat(32)}`, cents: 1000 }) === "no_record" && await book({ keyId: K.keyId, purchase: a.id, tx: txA, cents: 1000 }) === "no_record" && await book({ keyId: K2.keyId, purchase: a.id, tx: txA, cents: 1001 }) === "no_record" && await book({ keyId: K2.keyId, purchase: "cp_nope", tx: txA, cents: 1000 }) === "no_record", "a share is booked only for the key, the transaction and at most the amount the purchase record holds");
  // The screen-only read books nothing; a share is booked once; a payment the ledger already holds is never booked beside it.
  const minted = [];
  const known = new Set();
  const book2 = W.createWalletCreditWindDown({ store, screen, recordOwed: async (r) => { minted.push(r); return "minted"; }, ledgerKnows: async (e) => known.has(e) });
  ok(await book2({ keyId: K2.keyId, purchase: a.id, tx: txA, cents: 1000, screenOnly: true }) === "clear" && minted.length === 0, "the screen-only read answers clear and books nothing");
  known.add(W.windDownOwedEvidence(txA));
  ok(await book2({ keyId: K2.keyId, purchase: a.id, tx: txA, cents: 1000 }) === "exists" && minted.length === 0, "a share already on the books under <tx>:credits-refund is not booked twice");
  known.clear(); known.add(txA);
  ok(await book2({ keyId: K2.keyId, purchase: a.id, tx: txA, cents: 1000 }) === "already_owed" && minted.length === 0, "a payment the refund ledger already holds under its own hash is not booked beside it, and is not called booked");
  known.clear();
  // The lists are unreadable at the first pass: nothing leaves the key.
  lists.unavailable = true;
  const waited = await cr.windDownRefund(K2.keyId);
  ok(waited.status === "waiting" && !(await RL.refundByEvidenceFresh(W.windDownOwedEvidence(txA))) && !recOf(K2.key).refundRequest && charges.pi_2.amount_refunded === 0 && recOf(K2.key).balanceMicro === 35_000_000, `with the lists unreadable nothing is booked, nothing goes to the card and the balance stays (${waited.status})`);
  lists.unavailable = false;
  await cr.windDownRefund(K2.keyId);
  const owedA = await RL.refundByEvidenceFresh(W.windDownOwedEvidence(txA)), owedB = await RL.refundByEvidenceFresh(W.windDownOwedEvidence(txB));
  ok(owedA && owedA.status === "owed" && Number(owedA.priceUsd) === 10 && String(owedA.payer).toLowerCase() === WALLET_A && owedA.wire === "mpp-tempo-credits" && owedA.evidence === `${txA}:credits-refund`, `the unspent share of the first wallet payment is owed to the wallet that paid, under <tx>:credits-refund (${owedA ? `$${owedA.priceUsd}` : "no row"})`);
  ok(owedB && owedB.status === "owed" && Number(owedB.priceUsd) === 5 && String(owedB.payer).toLowerCase() === WALLET_B, "and the second wallet's share to the second wallet");
  const parts = recOf(K2.key).refundRequest.parts;
  ok(parts.find((p) => p.session === a.id).booked === true && parts.find((p) => p.session === b.id).booked === true, "the key shows both shares booked");
  ok(charges.pi_2.amount_refunded === 2000 && recOf(K2.key).balanceMicro === 0, "the card's share went back to the card and the balance left the key");
  // A second pass books nothing new.
  await cr.windDownRefund(K2.keyId);
  ok(Number((await RL.refundByEvidenceFresh(W.windDownOwedEvidence(txA))).priceUsd) === 10 && (await cr.walletTopup.owedParts()).length === 2, "a second pass books nothing more");
  // Not paid yet: the share stays open.
  ok((await service.settleOwedByHand()).closed === 0 && (await cr.walletTopup.owedParts()).length === 2, "while the ledger rows are owed the shares stay open");
  // A person repays it (the refund job's own marks): the share closes with the sending transaction.
  const paidTx = `0x${"d1".repeat(32)}`;
  ok(await RL.claimRefundForSend(owedA.id, "test") === true && await RL.markRefundPaid(owedA.id, paidTx, "sent") === true, "the ledger row is claimed and marked paid, as the refund job does");
  const closed = await service.settleOwedByHand();
  const part = recOf(K2.key).refundRequest.parts.find((p) => p.session === a.id);
  ok(closed.closed === 1 && part.state === "done" && part.paidByHand === true && part.paidTx === paidTx && (await cr.walletTopup.owedParts()).length === 1, `the share closes once the ledger shows it paid (${JSON.stringify(closed)})`);
  ok((await service.settleOwedByHand()).closed === 0, "and closes once");
}

// ---- 5. the operator view and the status word ----------------------------------------
{
  const view = await service.operatorView();
  ok(view.switch === false && view.selling === false && view.screen === "ok", "the view says the switch is off and the screen is readable");
  ok(view.totals["purchase:credited"] === 4 && view.totals["push:refund_owed"] === 1 && view.counts.credited === 4, `totals by kind and state, and this process's own counts (${JSON.stringify(view.totals)})`);
  ok(view.cover.usd === 15 && view.cover.keys === 1 && view.cover.byToken["USDC.e"] === 15, `the cover view is the unspent wallet-bought credit by token, in dollars (${JSON.stringify(view.cover)})`);
  ok(view.open.settling === 0 && view.open.refundOwedUnbooked === 0 && Array.isArray(view.alarms) && view.alarms.length === 0, `nothing is open and no alarm stands (${JSON.stringify(view.open)} ${JSON.stringify(view.alarms)})`);
  ok(!JSON.stringify(view).includes(WALLET_A.slice(2)) && !JSON.stringify(view).includes(K.keyId) && !/0x[0-9a-f]{64}/.test(JSON.stringify(view)), "the view carries no address, key id or transaction");
  const tally = view.tally12m;
  ok(tally && JSON.stringify(tally).includes("CA") && view.retentionYears === 10, `the 12-month totals are by billing place (${JSON.stringify(tally).slice(0, 160)})`);
  ok(await service.statusWord() === "off", "the status word reads off while the route does not sell");
  // A key frozen for a listed wallet is held apart from the cover figure.
  await cr.walletTopup.freezeListed(K.keyId);
  const frozen = await service.operatorView();
  ok(frozen.cover.usd === 0 && frozen.heldForListedWallet.usd === 15 && frozen.heldForListedWallet.keys === 1, `a frozen key's credit is reported as held, never inside the cover figure (${JSON.stringify(frozen.heldForListedWallet)})`);
}

// ---- 6. the re-screen runs when a list is refreshed -----------------------------------
{
  const K3 = await buy("cs_3", "credits-20", "pi_3", "c@x.com");
  const a = await purchase(K3, "credits-10", { payer: WALLET_C });
  const b = await purchase(K3, "credits-5", { payer: WALLET_C });
  ok(a.out.http === 200 && b.out.http === 200, "a key with two top-ups from one wallet");
  let r = await service.rescreenIfListsMoved();
  ok(r.ran === true && r.hits === 0, "the first check screens (nothing listed)");
  gets.length = 0;
  r = await service.rescreenIfListsMoved();
  ok(r.ran === false && gets.length === 0, "with neither list refreshed the next check reads nothing");
  // A refresh that lists the wallet.
  lists.listed.add(WALLET_C);
  lists.mark = "m2";
  const before = events.length;
  gets.length = 0;
  r = await service.rescreenIfListsMoved();
  const mine = events.slice(before).filter((e) => e.kind === "blocked-credit");
  ok(r.ran === true && mine.length === 1 && mine[0].address === WALLET_C && mine[0].amountUsd === 15 && mine[0].via === "credits-purchase-rescreen", `a refreshed list runs the re-screen at the next check: one record for the $15 that wallet still funds (${JSON.stringify(mine.map((e) => e.amountUsd))})`);
  ok(recOf(K3.key).disabledReason === "wallet-listed", "and the key is frozen");
  ok(gets.length > 0 && gets.every((id) => [a.id, b.id].includes(id) || store._rows.get(id)?.state === "credited") && !gets.some((id) => String(id).startsWith("cx_")), `only the purchases of keys that still hold wallet-bought credit are read (${gets.length} rows)`);
  r = await service.rescreenIfListsMoved();
  ok(r.ran === false, "the same lists are not screened twice");
  lists.mark = "m3";
  const again = events.length;
  r = await service.rescreenIfListsMoved();
  ok(r.ran === true && events.length === again, "a later refresh screens again and records nothing twice for a purchase already marked");
  lists.unavailable = true;
  lists.mark = "m4";
  ok((await service.rescreenIfListsMoved()).ran === false, "while a list is unavailable nothing is screened");
  ok(await service.statusWord() === "off", "the status word stays off while the route does not sell");
  const view = await service.operatorView();
  ok(view.screen === "unavailable" && !view.alarms.includes("screen-unavailable"), "the view names an unreadable screen, and alarms on it only while selling");
  lists.unavailable = false;
  lists.listed.clear();
}

// ---- 7. the retention pass ------------------------------------------------------------
{
  const year = 365.25 * 86_400_000;
  const old = Date.now() - 11 * year;
  store._rows.set("cp_old_done", { id: "cp_old_done", state: "credited", keyId: "aaaaaaaaaaaa", cents: 200, creditedAt: old, createdAt: old, updatedAt: old });
  store._rows.set("cp_old_blocked", { id: "cp_old_blocked", state: "blocked", keyId: "aaaaaaaaaaaa", cents: 200, createdAt: old, updatedAt: old });
  store._rows.set("cp_old_open", { id: "cp_old_open", state: "settling", keyId: "aaaaaaaaaaaa", cents: 200, createdAt: old, updatedAt: old, validUntil: Date.now() + 60_000, landBy: Date.now() + 120_000 });
  const size = store._rows.size;
  const dry = await P.prunePurchaseRecords(store, { apply: false });
  ok(dry.due === 1 && dry.removed === 0 && store._rows.size === size, `a dry run counts the one record past 10 years and removes nothing (${JSON.stringify(dry)})`);
  const stores = () => ({ credits: null, reports: null, creditPurchases: { pruneRetention: (o) => P.prunePurchaseRecords(store, o) } });
  const deps = { sales: async () => ({ due: 0, removed: 0 }), refunds: async () => ({ due: 0, removed: 0 }), sanctions: async () => ({ due: 0, removed: 0 }), refusals: async () => ({ due: 0, removed: 0 }), ...purchaseRecordDeps(stores) };
  let outRun = await runLedgerRetention({ env: {}, deps, log: () => {} });
  ok(outRun.parts.creditPurchases?.due === 1 && outRun.parts.creditPurchases.removed === 0 && store._rows.has("cp_old_done"), "the daily pass counts it in a dry run");
  outRun = await runLedgerRetention({ env: { LEDGER_RETENTION: "off" }, deps, log: () => {} });
  ok(outRun.parts.creditPurchases === undefined, "LEDGER_RETENTION=off skips it with the other money records");
  outRun = await runLedgerRetention({ env: { LEDGER_RETENTION: "apply" }, deps, log: () => {} });
  ok(outRun.parts.creditPurchases?.removed === 1 && !store._rows.has("cp_old_done") && store._rows.has("cp_old_blocked") && store._rows.has("cp_old_open") && store._rows.size === size - 1, "applied, the ended record past 10 years is removed; a blocked one and an open one never are");
  const none = purchaseRecordDeps(() => ({}));
  ok((await none.creditPurchases({ apply: true })).skipped === "store off", "with no store the part reports itself off");
}

// ---- 8. the books: a pack a wallet paid for is in the by-state figures ------------------
{
  const sl = await import("../src/sales-ledger.js");
  const { WALLET_PREPAID_RAIL, WALLET_PREPAID_WIRE } = P;
  const sale = (o) => sl.recordSale({ network: "stripe", payer: null, tx: null, buyerCountry: "US", buyerRegion: "US-CA", ...o });
  sale({ slug: "credits:credits-20", priceUsd: 20, rail: "card-prepaid", tx: "pi_books_1", wire: "stripe-checkout" });
  sale({ slug: "credits:credits-10", priceUsd: 10, rail: WALLET_PREPAID_RAIL, network: "tempo", tx: `0x${"b1".repeat(32)}`, wire: WALLET_PREPAID_WIRE });
  sale({ slug: "credits:credits-5", priceUsd: 5, rail: WALLET_PREPAID_RAIL, network: "tempo", tx: `0x${"b2".repeat(32)}`, wire: WALLET_PREPAID_WIRE, buyerCountry: "DE", buyerRegion: "DE-BY" });
  sale({ slug: "whois", priceUsd: 0.01, rail: "credits", wire: "credits" });
  await new Promise((res) => setTimeout(res, 200));
  const rows = sl.creditsSalesByState().map((x) => ({ ...x }));
  const ca = rows.find((x) => x.state === "CA");
  ok(rows.length === 1 && ca && ca.packs === 2 && ca.packsUsd === 30 && ca.calls === 1 && ca.callsUsd === 0.01, `the by-state figures count a pack however it was paid, and only US billing (${JSON.stringify(rows)})`);
}

// ---- 9. one transaction presented both ways at once: signed, and as its own hash ---------
// The transfer-already-sent reader holds the purchase's own claim, so the paid
// request of that purchase cannot write its record, broadcast and credit
// between that reader's checks and its chain read.
{
  const { candidateTxIds } = await import("../src/tempo-confirm.js");
  const Kr = await buy("cs_9", "credits-20", "pi_9", "r@x.com");
  const packKey = "credits-10", cents = CREDIT_PACKS[packKey].cents;
  const offerOf = (idem) => {
    const id = service.engine.idOf(Kr.keyId, idem);
    const offer = service.engine.quote({ keyId: Kr.keyId, packKey, cents, id, keyInAuthorization: false });
    const [ch] = Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": offer.header }));
    const pull = mintTempoTestCredential(new Response(null, { status: 402, headers: { "WWW-Authenticate": Challenge.serialize(ch) } }), { validBefore: Math.floor(Date.now() / 1000) + 25 });
    const hash = candidateTxIds(Credential.deserialize(pull).payload.signature)[0];
    return { id, ch, pull, hash, push: Credential.serialize({ challenge: ch, payload: { type: "hash", hash } }) };
  };
  const usd = () => recOf(Kr.key).balanceMicro / 1e6;
  io.payer = WALLET_A;
  io.relay = null;
  // (a) The hash first: its chain read is in the air when the signed request arrives.
  {
    const a = offerOf("idem-both-a");
    let landed = false;
    io.onBroadcast = () => { landed = true; };
    io.chain = () => (landed ? { state: "final", txId: a.hash, amountAtomic: String(cents * 10_000), currency: USDC_E, bound: true, exact: true } : { state: "absent", headTimeMs: Date.now() });
    let releaseRead, readStarted;
    const gate = new Promise((r) => { releaseRead = r; }), started = new Promise((r) => { readStarted = r; });
    io.push = async () => { readStarted(); await gate; return landed ? { from: WALLET_A, value: String(cents * 10_000), currency: USDC_E } : null; };
    const sentBefore = io.broadcasts, before = usd();
    const pushReq = service.engine.pay({ keyId: Kr.keyId, id: a.id, packKey, cents, credential: a.push, who: null });
    await started;
    const pullOut = await service.engine.pay({ keyId: Kr.keyId, id: a.id, packKey, cents, credential: a.pull, who: null });
    releaseRead();
    const pushOut = await pushReq;
    ok(pullOut.http === 409 && pullOut.body?.code === "idempotent_request_in_flight" && io.broadcasts === sentBefore && !store._rows.get(a.id) && usd() === before, `while the transfer-already-sent request reads the chain, the signed request of the same purchase waits: nothing is sent or credited (${pullOut.http} ${pullOut.body?.code || pullOut.body?.status})`);
    ok(pushOut.http === 402 && pushOut.problem?.details?.reason === "push-not-accepted" && !(await RL.refundByEvidenceFresh(a.hash)) && !store._rows.get(P.sideIdOf(a.hash)), "and that request books nothing: the chain shows no transfer");
    // The signed request again, as its 409 asks: credited once, and its hash is then the purchase's own.
    io.push = async () => ({ from: WALLET_A, value: String(cents * 10_000), currency: USDC_E });
    const again = await service.engine.pay({ keyId: Kr.keyId, id: a.id, packKey, cents, credential: a.pull, who: null });
    const v = await service.engine.refusedPush(a.push, a.ch);
    ok(again.http === 200 && again.body.status === "credited" && usd() === before + cents / 100 && v === "own" && !(await RL.refundByEvidenceFresh(a.hash)) && !store._rows.get(P.sideIdOf(a.hash)), `sent again the signed request is credited, and its hash presented afterwards is the purchase's own: credited, never also owed (${again.http} ${v})`);
  }
  // (b) The signed request first: the hash arrives while the transaction is being broadcast.
  {
    const b = offerOf("idem-both-b");
    let landed = false, during = null;
    io.push = async () => (landed ? { from: WALLET_A, value: String(cents * 10_000), currency: USDC_E } : null);
    io.onBroadcast = async () => { landed = true; during = await service.engine.refusedPush(b.push, b.ch); };
    io.chain = () => (landed ? { state: "final", txId: b.hash, amountAtomic: String(cents * 10_000), currency: USDC_E, bound: true, exact: true } : { state: "absent", headTimeMs: Date.now() });
    const before = usd();
    const out = await service.engine.pay({ keyId: Kr.keyId, id: b.id, packKey, cents, credential: b.pull, who: null });
    io.onBroadcast = null;
    const after = await service.engine.refusedPush(b.push, b.ch);
    ok(out.http === 200 && usd() === before + cents / 100 && during === "busy" && after === "own" && !(await RL.refundByEvidenceFresh(b.hash)) && !store._rows.get(P.sideIdOf(b.hash)), `a hash presented while its purchase is being paid reads nothing, and afterwards is the purchase's own (${out.http}, during ${during}, after ${after})`);
  }
  // (d) One signed transaction presented for two purchases, while the payment check and the relay accept it for both:
  // its transfer carries one purchase's memo, and only that purchase may take it. Whatever the order, one outcome.
  for (const order of ["its own first", "the other first", "the other while its owed row cannot be written"]) {
    const mine = offerOf(`idem-two-${order}-a`), other = offerOf(`idem-two-${order}-b`);
    const signature = Credential.deserialize(mine.pull).payload.signature, foreign = Credential.serialize({ challenge: other.ch, payload: { type: "transaction", signature } });
    const pay = async (o, credential) => {
      io.chain = () => ({ state: "final", txId: mine.hash, amountAtomic: String(cents * 10_000), currency: USDC_E, bound: o === mine, exact: o === mine });
      return service.engine.pay({ keyId: Kr.keyId, id: o.id, packKey, cents, credential, who: null });
    };
    const before = usd(), sent = io.broadcasts;
    if (/^its own/.test(order)) await pay(mine, mine.pull);
    if (/written/.test(order)) io.owedDown = true;
    const out = await pay(other, foreign);
    if (!/^its own/.test(order)) await pay(mine, mine.pull);
    io.owedDown = false;
    await service.sweep();
    const owed = await RL.refundByEvidenceFresh(mine.hash);
    ok(usd() === before + cents / 100 && !owed && out.http === 402 && out.problem?.details?.charged === false && io.broadcasts === sent + 1 && !store._rows.get(other.id), `one transaction presented for two purchases is credited to its own and refused for the other before anything is sent (${order}: $${usd() - before} credited, ${owed ? `$${owed.priceUsd} owed` : "nothing owed"}, ${out.http})`);
  }
  // The memo is read from the transaction's own bytes: every transfer in it is under this challenge's memo, or none is taken.
  {
    const { pullMemoBound } = await import("../src/tempo-confirm.js");
    const { tempoTransferCall } = await import("./lib/tempo-test-credential.js");
    const { Attribution } = await import("mppx/tempo");
    const a = offerOf("idem-memo-a"), b = offerOf("idem-memo-b");
    const call = (o) => tempoTransferCall({ recipient: PAYTO, amount: cents * 10_000, memo: Attribution.encode({ challengeId: o.ch.id, serverId: o.ch.realm }) });
    const withCalls = (calls) => mintTempoTestCredential(new Response(null, { status: 402, headers: { "WWW-Authenticate": Challenge.serialize(a.ch) } }), { override: { calls } });
    ok(pullMemoBound(a.pull) && pullMemoBound(withCalls([call(a)])) && !pullMemoBound(withCalls([call(b)])) && !pullMemoBound(withCalls([call(a), call(b)])) && !pullMemoBound(withCalls([{ to: USDC_E, data: "0x" }])) && !pullMemoBound(a.push) && !pullMemoBound("x"), "a transaction is this challenge's only when every memo in it is");
  }
  // (c) A transfer the buyer sent themselves against the same purchase's challenge is still put on record, once.
  {
    const c = offerOf("idem-both-c");
    const hash = `0x${"c9".repeat(32)}`;
    const pushed = Credential.serialize({ challenge: c.ch, payload: { type: "hash", hash } });
    io.push = { from: WALLET_C, value: String(cents * 10_000), currency: USDC_E };
    const v = await service.engine.refusedPush(pushed, c.ch);
    const row = await RL.refundByEvidenceFresh(hash);
    ok(v === "refund_owed" && row && row.status === "owed" && Number(row.priceUsd) === cents / 100 && String(row.payer).toLowerCase() === WALLET_C && !store._rows.get(c.id), `a transfer sent by its holder against a purchase challenge is still owed to its sender, with both claims released (${v})`);
    ok(![...held.entries()].some(([k, st]) => st === "held" && (k === `credits-purchase:${c.id}` || k === `credits-purchase-push:${hash}`)), "neither claim is left held");
  }
  io.push = null;
}

// ---- 10. the wind-down finds a paying wallet listed: nothing of the key is sent -----------
{
  const K4 = await buy("cs_10", "credits-20", "pi_10", "d@x.com");
  const a = await purchase(K4, "credits-10", { payer: WALLET_A });
  const b = await purchase(K4, "credits-5", { payer: WALLET_B, token: "0x20c0000000000000000000000000000000000000" });
  ok(a.out.http === 200 && b.out.http === 200 && recOf(K4.key).balanceMicro === 35_000_000, "a key with $20 by card, $10 from one wallet and $5 from another");
  const txA = a.row().tx, txB = b.row().tx;
  lists.listed.add(WALLET_B);
  const before = events.length;
  const out = await cr.windDownRefund(K4.keyId);
  const rec = recOf(K4.key);
  ok(out.status === "blocked" && rec.disabled === true && rec.disabledReason === "wallet-listed", `the key is frozen for the listed wallet (${JSON.stringify(out)})`);
  ok(charges.pi_10.amount_refunded === 0 && rec.balanceMicro === 35_000_000 && !rec.refundRequest, "nothing goes to the card, no request is made and the balance stays on the key");
  ok(!(await RL.refundByEvidenceFresh(W.windDownOwedEvidence(txA))) && !(await RL.refundByEvidenceFresh(W.windDownOwedEvidence(txB))), "nothing is owed to either wallet, the one that is not listed included");
  const heldEv = events.slice(before).filter((e) => e.kind === "blocked-credit");
  ok(heldEv.length === 1 && heldEv[0].address === WALLET_B && heldEv[0].amountUsd === 5 && heldEv[0].paymentRef === txB && heldEv[0].via === "credits-purchase-winddown", `the listed wallet's share is recorded as held, once, for a person (${JSON.stringify(heldEv.map((e) => e.amountUsd))})`);
  ok(b.row().listedAt > 0 && !a.row().listedAt, "the purchase it paid carries the mark the re-screen reads");
  // Another pass, and the re-screen after it, send and record nothing more.
  const again = await cr.windDownRefund(K4.keyId);
  lists.mark = "m10";
  const re = await service.rescreenIfListsMoved();
  ok(again.status === "blocked" && re.ran === true && events.slice(before).filter((e) => e.kind === "blocked-credit").length === 1 && charges.pi_10.amount_refunded === 0, "a later pass and the re-screen send nothing and record nothing twice");
  ok((await cr.windDownPlan()).find((k) => k.keyId === K4.keyId)?.cls === "skipped", "the wind-down plan reads the key as skipped");
  lists.listed.clear();
}

// ---- 11. the route closed with records behind it --------------------------------------------
{
  // Nothing on record: nothing is built, and the store is read once.
  let reads = 0, built = 0;
  const none = await W.keptCreditsPurchase({ records: async () => { reads++; return {}; }, build: () => { built++; return {}; } });
  ok(none.service === null && none.records === 0 && reads === 1 && built === 0, "a server with no purchase record builds nothing for a closed route");
  const some = await W.keptCreditsPurchase({ records: () => store.countByState(), build: () => { built++; return service; } });
  ok(some.service === service && some.records > 0 && built === 1, `with records on file the service is built to finish and watch them (${some.records} records)`);
  let threw = null;
  try { await W.keptCreditsPurchase({ records: async () => { throw new Error("store down"); }, build: () => ({}) }); } catch (e) { threw = e; }
  ok(threw && /store down/.test(threw.message), "a store that does not answer is the caller's to ask again, never read as no records");

  // A purchase left settling when the route closed: the word is not "off" while it needs a person.
  ok(S.creditsApiPurchaseOn() === false && await service.statusWord() === "off", "the route does not sell and nothing stands: the word reads off");
  const Kc = await buy("cs_11", "credits-20", "pi_11", "k@x.com");
  const p = await purchase(Kc, "credits-5", { chain: () => ({ state: "unknown" }) });
  ok(p.out.http === 202 && p.row().state === "settling", "a purchase is settling when the route closes");
  ok(await service.statusWord() === "off", "while it is inside its window the word still reads off");
  store._rows.get(p.id).landBy = Date.now() - 16 * 60_000;
  store._rows.get(p.id).validUntil = Date.now() - 18 * 60_000;
  const view = await service.operatorView();
  ok(view.selling === false && view.alarms.includes("settling-past-validity") && await service.statusWord() === "attention", `past its window with the chain unread, the word reads attention though nothing is sold (${JSON.stringify(view.alarms)})`);
  // The kept sweep gives it its outcome: the payment landed, so it is credited, and the word reads off again.
  io.chain = () => ({ state: "final", txId: p.row().tx, amountAtomic: "5000000", currency: p.row().token, bound: true, exact: true });
  await some.service.sweep();
  ok(p.row().state === "credited" && recOf(Kc.key).balanceMicro === 25_000_000 && await service.statusWord() === "off", "the sweep of the closed route credits the payment that landed, and the word reads off again");
}

// The terms digest a purchase keeps: of the terms text alone, in a named form.
{
  const T = await import("../src/terms.js");
  const BASE_T = "https://agent402.tools";
  const keep = { POSTHOG_API_KEY: process.env.POSTHOG_API_KEY, CREDITS_DAILY_MAX_USD: process.env.CREDITS_DAILY_MAX_USD };
  delete process.env.POSTHOG_API_KEY;
  const page0 = T.termsPage(BASE_T), text0 = T.termsText(BASE_T), d0 = P.termsHashOf(text0);
  ok(new RegExp(`^${P.TERMS_DIGEST_FORM}:[0-9a-f]{64}$`).test(d0) && P.termsDigestForm(d0) === "text-v2" && P.termsHashOf("") === null, "the digest is written with its form in front");
  ok(/Governing law/.test(text0) && /last updated \d{4}-\d{2}-\d{2}/.test(text0) && !/[<>]/.test(text0.replace(/[<>]=?\s?\$?\d/g, "")) && !/<nav\b|<style\b|<script\b|<footer\b/.test(text0) && /<nav\b/.test(page0), "the text is the terms, with no markup and nothing of the page around them");
  // The chrome changes (a public analytics setting puts a script in every page's head): the page moves, the digest does not.
  process.env.POSTHOG_API_KEY = "phc_wiring_test_public_value";
  const page1 = T.termsPage(BASE_T);
  ok(page1 !== page0 && page1.includes("phc_wiring_test_public_value") && !T.termsText(BASE_T).includes("phc_wiring_test_public_value") && P.termsHashOf(T.termsText(BASE_T)) === d0, "a change to the page around the terms leaves the digest as it was");
  delete process.env.POSTHOG_API_KEY;
  // The navigation itself: the same terms inside another page give the same text, so the same digest.
  // (the site's own navigation is the first on the page; the terms carry a list of their sections further down)
  const nav = (page) => page.replace(/<nav\b[\s\S]*?<\/nav>/, "<nav><a href=\"/elsewhere\">Another link</a></nav>");
  // The page's text, less the mark the shell puts after a link that leaves the site.
  const textIn = (page) => page.replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]+>/g, " ").replace(/&#160;\u2197/g, " ").replace(/\s+/g, " ");
  ok(nav(page0) !== page0 && textIn(nav(page0)).includes(text0) && textIn(page0).includes(text0), "the same terms text stands in the page under another navigation, so its digest is the same");
  // A sentence of the terms changes (the purchase limit they print): the digest changes.
  process.env.CREDITS_DAILY_MAX_USD = "37";
  const text2 = T.termsText(BASE_T);
  ok(text2 !== text0 && P.termsHashOf(text2) !== d0 && P.termsDigestMatches(d0, text2) === false && P.termsDigestMatches(d0, text0) === true, "a changed sentence of the terms gives another digest");
  for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  // A record written before the form was named: a bare digest of the page as served then. It is read as that, never as a mismatch.
  const { createHash } = await import("node:crypto");
  const old = createHash("sha256").update(page0).digest("hex");
  ok(P.termsDigestForm(old) === "page-v1" && P.termsDigestMatches(old, text0) === null && P.termsDigestForm("nonsense") === null && P.termsDigestForm(null) === null, "an earlier record's page digest is known for what it is and never reported as different terms");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
