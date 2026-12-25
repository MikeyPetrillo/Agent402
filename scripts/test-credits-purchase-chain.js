// A credits top-up paid from a wallet: what the engine does with the chain's
// own word (src/credits-purchase.js, src/tempo-confirm.js tempoPullOutcome).
// Offline: real challenge mint and check, a memory store, a stub RPC.
// What it holds:
//   - "nothing was charged" is said only when the chain was READ and shows the
//     transaction can no longer land; a chain that cannot be read never ends a
//     purchase, and a transaction with no validity end is refused before it is sent;
//   - a transaction answered "not sent" is watched until it can no longer land,
//     and owed back if it lands;
//   - a transfer already sent books nothing unless it was sent against a
//     purchase challenge of this server, and then the amount and the sender
//     are the chain's, once;
//   - an owed row is priced at what arrived; a reservation never outlives its
//     purchase; the sweep reads only rows it has work on;
//   - the rate limiter is passed uncounted only by the paid retry of a purchase.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import express from "express";
import { Challenge, Credential } from "mppx";
import { keccak256, toBytes } from "viem";

const PAYTO = "0x000000000000000000000000000000000000dead";
const TOKEN = "0x2000000000000000000000000000000000000000", TOKEN_B = "0x2000000000000000000000000000000000000001";
process.env.TEMPO_API_KEY = "test-tempo-key";
process.env.TEMPO_RECIPIENT_ADDRESS = PAYTO;
process.env.TEMPO_CURRENCY = TOKEN;
const SECRET = "purchase-chain-secret", REALM = "test.local", BASE = "https://test.local";

const { mintTempoChallenge, tempoChallengeNotOurs } = await import("../src/mpp-tempo.js");
const { tempoPullOutcome, candidateTxIds, TRANSFER_WITH_MEMO_TOPIC } = await import("../src/tempo-confirm.js");
const P = await import("../src/credits-purchase.js");
const { creditsPurchaseHandlers, PAID_RETRY_PASSES, PURCHASE_BODY_MAX_BYTES } = await import("../src/credits-purchase-route.js");
const { createReplayGuard } = await import("../src/replay-guard.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const PACKS = { "credits-2": { cents: 200 }, "credits-10": { cents: 1000 }, "credits-100": { cents: 10000 } };
const TERMS = "2026-12-22";
const ADDR = "0x1111111111111111111111111111111111111111", LISTED = "0x2222222222222222222222222222222222222222", BUYER = "0x7777777777777777777777777777777777777777";
const SIGNED = `0x76${"ab".repeat(40)}`;
const TXID = candidateTxIds(SIGNED)[0];
const pad = (a) => `0x${"0".repeat(24)}${a.slice(2)}`;
const memoOf = (challengeId) => `0x${keccak256(toBytes("mpp")).slice(2, 10)}01${"0".repeat(40)}${keccak256(toBytes(challengeId)).slice(2, 16)}`;
const PLAIN_TRANSFER = keccak256(toBytes("Transfer(address,address,uint256)"));
const word = (v) => `0x${BigInt(v).toString(16).padStart(64, "0")}`;
const memoLog = (challengeId, value, { token = TOKEN, to = PAYTO, from = BUYER } = {}) => ({ address: token, topics: [TRANSFER_WITH_MEMO_TOPIC, pad(from), pad(to), memoOf(challengeId)], data: word(value) });

// ---- tempoPullOutcome: five words, never a guess -----------------------------------
{
  const ch = Challenge.deserialize(mintTempoChallenge({ priceUsd: 10, amountBaseUnits: 10_000_000n, description: "x", realm: REALM, secretKey: SECRET, currencies: [TOKEN], pullOnly: true }));
  const cred = Credential.serialize({ challenge: ch, payload: { signature: SIGNED, type: "transaction" } });
  // A stub chain: head time, finalized height, receipts by id; `down` names the calls that fail.
  const chain = { headSeconds: 1_800_000_000, finalized: 0x20, receipts: {}, down: new Set(), calls: [] };
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body);
    chain.calls.push(`${b.method}:${b.params[0]}`);
    if (chain.down.has(b.method) || chain.down.has(`${b.method}:${b.params[0]}`)) return new Response("no", { status: 502 });
    const result = b.method === "eth_getTransactionReceipt" ? chain.receipts[b.params[0]] ?? null : b.params[0] === "finalized" ? { number: `0x${chain.finalized.toString(16)}` } : { number: "0x30", timestamp: `0x${chain.headSeconds.toString(16)}` };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const read = (over = {}) => tempoPullOutcome(cred, { fetchImpl, rpcUrl: "http://rpc.invalid", rpcTimeoutMs: 500, currencies: [TOKEN, TOKEN_B], ...over });

  chain.down.add("eth_getBlockByNumber");
  ok((await read()).state === "unknown", "an RPC that does not answer is unknown, never 'not landed'");
  chain.down.clear(); chain.calls.length = 0;
  let o = await read();
  ok(o.state === "absent" && o.headTimeMs === chain.headSeconds * 1000 && chain.calls[0] === "eth_getBlockByNumber:latest", "no receipt on a chain that answered is absent, with the head block's own time read before the receipt");
  chain.down.add(`eth_getTransactionReceipt:${TXID}`);
  ok((await read()).state === "unknown", "a receipt read that failed is unknown, not absent");
  chain.down.clear();
  chain.receipts[TXID] = { status: "0x1", blockNumber: "0x21", logs: [memoLog(ch.id, 10_000_000n)] };
  ok((await read()).state === "pending", "a receipt in a block not yet finalized is pending");
  chain.finalized = 0x21;
  o = await read();
  ok(o.state === "final" && o.txId === TXID && o.amountAtomic === 10_000_000n && o.currency === TOKEN && o.bound === true && o.exact === true, "a finalized transfer of the challenge's token and amount under its memo is final and exact");
  chain.receipts[TXID] = { status: "0x1", blockNumber: "0x21", logs: [memoLog(ch.id, 9_999_999n)] };
  o = await read();
  ok(o.state === "final" && o.exact === false && o.bound === true && o.amountAtomic === 9_999_999n, "a smaller amount under the memo is final and not exact: money arrived, and how much");
  chain.receipts[TXID] = { status: "0x1", blockNumber: "0x21", logs: [memoLog(ch.id, 10_000_000n, { token: TOKEN_B })] };
  o = await read();
  ok(o.state === "final" && o.exact === false && o.currency === TOKEN_B, "another accepted token is final, not exact, and names the token that moved");
  chain.receipts[TXID] = { status: "0x1", blockNumber: "0x21", logs: [{ address: TOKEN, topics: [PLAIN_TRANSFER, pad(BUYER), pad(PAYTO)], data: word(10_000_000n) }] };
  o = await read();
  ok(o.state === "final" && o.bound === false && o.exact === false, "a transfer to the recipient with no memo of this challenge is final and unbound");
  chain.receipts[TXID] = { status: "0x1", blockNumber: "0x21", logs: [memoLog(ch.id, 10_000_000n, { to: ADDR })] };
  ok((await read()).state === "reverted", "a finalized transaction that moved nothing to the recipient can pay nothing");
  chain.receipts[TXID] = { status: "0x0", blockNumber: "0x21", logs: [] };
  ok((await read()).state === "reverted", "a finalized failure is reverted");
  chain.finalized = 0x20;
  ok((await read()).state === "pending", "and a failure not yet finalized is still pending");
  const push = Credential.serialize({ challenge: ch, payload: { hash: `0x${"e1".repeat(32)}`, type: "hash" } });
  ok((await tempoPullOutcome(push, { fetchImpl })).state === "unknown" && (await tempoPullOutcome("not a credential", { fetchImpl })).state === "unknown", "a transfer already sent, or no credential at all, is unknown; it never throws");
}

// ---- a harness: the engine over stubs ------------------------------------------------
// A credential's transaction id is its own signed transaction's (TXID for the default one), as on the chain:
// a second signed transaction is a second id.
const txOf = (c) => { try { return candidateTxIds(Credential.deserialize(c).payload.signature)[0] || TXID; } catch { return TXID; } };
function harness(o = {}) {
  const h = { now: Date.now(), sent: [], owed: [], events: [], reserved: new Map(), credited: new Map(), balanceMicro: 5_000_000, chain: o.chain ?? { state: "final" }, screenVerdict: "clear", listed: new Set([LISTED]), keyClosed: false, broadcastResult: { ok: true, receipt: "rcpt" }, payer: ADDR, validBefore: 60_000, ledger: new Set(), sold: new Set(), pushCalls: 0, pushTransfer: null, billing: { country: "US", state: "CA" } };
  h.store = o.store || P.createMemoryPurchaseStore();
  h.guard = createReplayGuard();
  h.credits = {
    reserve: async (keyId, { id, cents }) => { if (h.credited.has(id)) return { ok: true, credited: true }; h.reserved.set(id, { keyId, cents, at: h.now }); return { ok: true }; },
    release: async (keyId, id) => h.reserved.delete(id),
    paid: async (keyId, { id, cents }) => { if (h.keyClosed) { h.reserved.delete(id); return { ok: false, why: "refund_requested" }; } if (h.credited.has(id)) return { ok: true, dup: true, balanceMicro: h.balanceMicro }; h.credited.set(id, cents); h.reserved.delete(id); h.balanceMicro += cents * 10_000; return { ok: true, balanceMicro: h.balanceMicro, billing: h.billing }; },
    reservations: async () => [...h.reserved].map(([id, r]) => ({ id, keyId: r.keyId, at: r.at, micro: r.cents * 10_000 })),
  };
  h.engine = P.createCreditsPurchase({
    secretKey: SECRET, realm: REALM, baseUrl: BASE, store: h.store, credits: h.credits, packs: () => PACKS, termsVersion: () => TERMS, termsHash: () => "hash-of-terms",
    tokens: () => [TOKEN, TOKEN_B], labelOf: (t) => (t === TOKEN_B ? "tokenB" : "pathUSD"), decimals: () => 6,
    mint: ({ amountBaseUnits, meta, description, credentialHeader, currencies }) => mintTempoChallenge({ priceUsd: Number(amountBaseUnits) / 1e6, amountBaseUnits, description, realm: REALM, secretKey: SECRET, timeoutSeconds: 300, meta, currencies: [TOKEN], credentialHeader, pullOnly: true }),
    ours: (ch) => tempoChallengeNotOurs(ch, { secretKey: SECRET, realm: REALM }),
    prove: async () => ({ status: "proven", address: h.payer, addresses: [h.payer], envelope: "secp256k1" }),
    screen: (addresses) => (h.screenVerdict === "unavailable" ? { verdict: "unavailable" } : addresses.some((a) => h.listed.has(a)) ? { verdict: "listed", address: addresses.find((a) => h.listed.has(a)), publishDate: "2026-12-20" } : { verdict: "clear", publishDate: "2026-12-20" }),
    validate: async () => ({ ok: true, validation: {} }),
    broadcast: async (c) => { h.sent.push(c); return h.broadcastResult; },
    // The chain as scripted: h.chain is one of tempoPullOutcome's answers ("absent" takes the harness clock as its head time unless one is set).
    confirm: async (c) => {
      h.reads = (h.reads || 0) + 1;
      const s = h.chain;
      if (s.state === "final") return { state: "final", txId: txOf(c), amountAtomic: s.amountAtomic ?? BigInt(Credential.deserialize(c).challenge.request.amount), currency: s.currency || TOKEN, bound: s.bound !== false, exact: s.exact };
      if (s.state === "absent") return { state: "absent", headTimeMs: s.headTimeMs ?? h.now };
      if (s.state === "throws") throw new Error("rpc down");
      return { ...s };
    },
    txHashOf: (c) => txOf(c), txIdsOf: (c) => [txOf(c)], validBeforeMs: () => (h.validBefore == null ? null : h.now + h.validBefore), highS: () => false,
    replayGuard: h.guard, recordOwed: async (row) => { if (h.owedFails) return "failed"; if (h.ledgerDedupes && h.owed.some((x) => x.tx === row.tx)) return "exists"; h.owed.push(row); return "minted"; },
    ledgerHolds: async (tx) => { if (h.holdsThrows) throw new Error("ledger read failed"); return Boolean(h.ledgerDedupes && h.owed.some((x) => x.tx === tx)); }, ledgerKnows: async (tx) => h.ledger.has(tx), saleOf: async (tx) => h.sold.has(tx),
    pushTransfer: async () => { h.pushCalls++; return h.pushTransfer; },
    recordSanctions: async (ev) => { h.events.push(ev); }, isEuUk: (c) => ["DE", "FR", "GB"].includes(c),
    confirmBoundMs: 30, now: () => h.now, log: () => {},
  });
  h.offer = (keyId = "key_1", packKey = "credits-10", idem = "idem-1") => {
    const id = h.engine.idOf(keyId, idem);
    const q = h.engine.quote({ keyId, packKey, cents: PACKS[packKey].cents, id });
    return { id, keyId, packKey, cents: PACKS[packKey].cents, header: q.header, challenge: Challenge.deserialize(q.header) };
  };
  h.cred = (offer, payload = { signature: SIGNED, type: "transaction" }) => Credential.serialize({ challenge: offer.challenge, payload });
  h.pay = (offer, credential = h.cred(offer), over = {}) => h.engine.pay({ keyId: offer.keyId, id: offer.id, packKey: offer.packKey, cents: offer.cents, credential, country: "US", ...over });
  return h;
}
const PAST = 60_000 + P.PURCHASE_LAND_MARGIN_MS + 1;

// ---- a chain that cannot be read never ends a purchase ----------------------------------
{
  const h = harness({ chain: { state: "unknown" } });
  const o = h.offer();
  let r = await h.pay(o);
  ok(r.http === 202 && h.sent.length === 1, "broadcast, the chain unreadable: 202");
  h.now += PAST;
  for (let i = 0; i < 3; i++) await h.engine.sweep();
  let row = await h.store.get(o.id);
  ok(row.state === "settling" && h.reserved.has(o.id) && row.credential, "past the transaction's validity with the chain still unreadable, the purchase is NOT called failed: it stays settling, its reservation and its transaction kept");
  ok((await h.engine.status(o.id, "key_1")).status === "processing", "and GET does not say nothing was charged");
  h.chain = { state: "throws" };
  await h.engine.sweep();
  ok((await h.store.get(o.id)).state === "settling", "a read that throws is the same: unknown");
  h.now += P.PURCHASE_STUCK_MS + 1;
  const view = await h.engine.operatorView();
  ok(view.open.stuckSettling === 1 && view.alarms.includes("settling-past-validity"), "long past its validity it is listed for a person (settling-past-validity)");
  // The chain comes back and shows the transfer final: credited, once.
  h.chain = { state: "final" };
  await h.engine.sweep(); await h.engine.sweep();
  row = await h.store.get(o.id);
  ok(row.state === "credited" && h.credited.get(o.id) === 1000 && h.balanceMicro === 15_000_000 && h.owed.length === 0, "when the chain can be read again and shows the transfer final, it is credited, once");
}
{
  // No receipt, but the head block's own time has not passed the transaction's validity: it can still land.
  const h = harness({ chain: { state: "absent" } });
  const o = h.offer();
  await h.pay(o);
  const validUntil = (await h.store.get(o.id)).validUntil;
  h.now += PAST;
  h.chain = { state: "absent", headTimeMs: validUntil - 1000 };
  await h.engine.sweep();
  ok((await h.store.get(o.id)).state === "settling", "no receipt on a chain whose head is still inside the transaction's validity is not 'not landed'");
  h.chain = { state: "pending" };
  await h.engine.sweep();
  ok((await h.store.get(o.id)).state === "settling", "a receipt not yet finalized keeps it settling");
  h.chain = { state: "absent", headTimeMs: validUntil + 1 };
  await h.engine.sweep();
  const row = await h.store.get(o.id);
  ok(row.state === "failed" && row.reason === "not_landed" && row.charged === false && h.reserved.size === 0 && !row.credential, "no receipt on a chain whose head is past the validity: failed, uncharged, the reservation released");
}
{
  const h = harness({ chain: { state: "reverted", txId: TXID } });
  const o = h.offer();
  const r = await h.pay(o);
  const row = await h.store.get(o.id);
  ok(r.http === 402 && r.challenge && row.state === "failed" && row.reason === "reverted" && h.reserved.size === 0, "a finalized failure ends the purchase at once, uncharged, with a fresh challenge");
}

// ---- a transaction with no validity end is refused before it is sent ----------------------
{
  const h = harness(); h.validBefore = null;
  const o = h.offer();
  let r = await h.pay(o);
  ok(r.http === 402 && r.challenge && r.problem.details.reason === "validity-window" && r.problem.details.charged === false && h.sent.length === 0 && h.reserved.size === 0 && !(await h.store.get(o.id)), "a signed transaction with no validBefore is refused before anything is sent, reserved or recorded");
  h.validBefore = 300_000 + P.PURCHASE_VALIDITY_SLACK_MS + 30_000;
  r = await h.pay(h.offer("key_1", "credits-10", "idem-late"));
  ok(r.http === 402 && r.problem.details.reason === "validity-window" && h.sent.length === 0, "and so is one valid long after its challenge expires");
  h.validBefore = 25_000;
  r = await h.pay(h.offer("key_1", "credits-10", "idem-ok"));
  ok(r.http === 200, "the validity a stock client signs (seconds, inside the challenge's life) pays");
}

// ---- answered "not sent": watched until it can no longer land ------------------------------
{
  const h = harness({ chain: { state: "absent" } }); h.broadcastResult = { ok: false, cls: "relay-unreachable", connectPhase: true };
  const o = h.offer();
  const r = await h.pay(o);
  const watchId = P.sideIdOf(TXID);
  let watch = await h.store.get(watchId);
  ok(r.http === 402 && (await h.store.get(o.id)).state === "failed" && h.reserved.size === 0 && watch?.kind === "watch" && watch.state === "watching" && watch.purchase === o.id && watch.payer === ADDR, "a broadcast that never left is answered at once, and its signed transaction is watched: it is still valid, and its holder can send it");
  // The same Idempotency-Key pays again with a fresh challenge and is credited.
  h.broadcastResult = { ok: true, receipt: "rcpt" }; h.chain = { state: "final" };
  const txBefore = (await h.store.get(o.id)).tx;
  // A fresh challenge is paid by a transaction of its own (its memo binds the challenge), so by another id.
  const fresh = h.offer();
  const again = await h.pay(fresh, h.cred(fresh, { signature: `0x76${"ac".repeat(40)}`, type: "transaction" }));
  ok(again.http === 200 && h.credited.get(o.id) === 1000 && txBefore === TXID && (await h.store.get(o.id)).tx !== TXID, "the purchase is then paid with the fresh challenge");
  // The first transaction lands after all (its holder sent it): owed back, never credited twice.
  await h.engine.sweep();
  watch = await h.store.get(watchId);
  ok(watch.state === "refund_owed" && watch.owedBooked === true && h.owed.length === 1 && h.owed[0].payer === ADDR && h.owed[0].priceUsd === 10 && h.owed[0].tx === TXID && h.owed[0].wire === "mpp-tempo-credits" && h.balanceMicro === 15_000_000, "a transaction answered as not sent that lands later is owed back to the wallet that signed it, and credited to nobody");
  await h.engine.sweep();
  ok(h.owed.length === 1, "and owed once");

  const h2 = harness({ chain: { state: "unknown" } }); h2.broadcastResult = { ok: false, relayStatus: 403 };
  const o2 = h2.offer();
  await h2.pay(o2);
  h2.now += PAST; h2.chain = { state: "absent" };
  await h2.engine.sweep();
  const w2 = await h2.store.get(watchId);
  ok(w2.state === "gone" && !w2.credential && h2.owed.length === 0, "a watched transaction the chain shows can no longer land is gone: nothing owed");

  const h3 = harness({ chain: { state: "absent" } }); h3.broadcastResult = { ok: false, connectPhase: true };
  await h3.pay(h3.offer());
  h3.chain = { state: "final" }; h3.listed.add(ADDR);
  await h3.engine.sweep();
  const w3 = await h3.store.get(watchId);
  ok(w3.state === "blocked" && h3.owed.length === 0 && h3.events.length === 1 && h3.events[0].kind === "blocked-payment" && h3.events[0].paymentRef === TXID, "if its sender is listed when it lands, it is held as blocked with a record for a person, and nothing is made owed");
}

// ---- a transfer already sent: nothing booked on the request's word ----------------------------
{
  const h = harness();
  const HASH = `0x${"e1".repeat(32)}`;
  // A challenge for a paid call (no purchase mark), paid by a transfer the buyer sent and already served by the gate.
  const catalog = Challenge.deserialize(mintTempoChallenge({ priceUsd: 2.5, description: "a paid call", realm: REALM, secretKey: SECRET, currencies: [TOKEN] }));
  h.pushTransfer = { from: BUYER, value: "2500000", currency: TOKEN };
  const o = h.offer("key_1", "credits-2", "idem-push");
  let r = await h.pay(o, Credential.serialize({ challenge: catalog, payload: { hash: HASH, type: "hash" } }));
  ok(r.http === 402 && h.pushCalls === 0 && h.owed.length === 0 && h.store._rows.size === 0 && r.problem.details.reason !== "push-not-accepted", "a transfer sent against a paid call's challenge books nothing on this route: no chain read, no owed row, no record");

  // A purchase challenge for the $2 pack, paid by a transfer already sent; the request names the $100 pack.
  const small = h.offer("key_1", "credits-2", "idem-2");
  const push = Credential.serialize({ challenge: small.challenge, payload: { hash: HASH, type: "hash" } });
  h.pushTransfer = { from: BUYER, value: "2000000", currency: TOKEN };
  const big = { keyId: "key_1", id: small.id, packKey: "credits-100", cents: 10000 };
  r = await h.engine.pay({ ...big, credential: push });
  ok(r.http === 402 && r.problem.details.reason === "push-not-accepted" && h.owed.length === 1 && h.owed[0].priceUsd === 2 && h.owed[0].payer === BUYER && h.owed[0].tx === HASH && h.owed[0].wire === "mpp-tempo-credits" && h.credited.size === 0, `a transfer sent against a purchase challenge is owed back for what the chain shows it moved ($2), to the address the chain shows, whatever pack the request names (${JSON.stringify(h.owed.map((x) => x.priceUsd))})`);
  const side = await h.store.get(P.sideIdOf(HASH));
  ok(side.kind === "push" && side.state === "refund_owed" && side.owedBooked === true && side.landedAtomic === "2000000", "one record per transfer, at its end");
  ok(/recorded and will be repaid by hand/.test(r.problem.details.note), "the buyer is told of the repayment once it is on record");
  r = await h.engine.pay({ ...big, credential: push });
  ok(/on record here/.test(r.problem.details.note) && !/repaid/.test(r.problem.details.note), "presented again, the buyer is told it is on record");
  await h.engine.pay({ keyId: "key_1", id: small.id, packKey: "credits-2", cents: 200, credential: push }); await h.engine.sweep();
  ok(h.owed.length === 1 && h.pushCalls === 1, "presented again, it books nothing more and reads nothing more");

  const fresh = (idem, hash) => { const of = h.offer("key_1", "credits-2", idem); return { of, cred: Credential.serialize({ challenge: of.challenge, payload: { hash, type: "hash" } }) }; };
  const H2 = `0x${"e2".repeat(32)}`, H3 = `0x${"e3".repeat(32)}`, H4 = `0x${"e4".repeat(32)}`, H5 = `0x${"e5".repeat(32)}`, H6 = `0x${"e6".repeat(32)}`;
  h.ledger.add(H2);
  let f = fresh("idem-l", H2);
  await h.pay(f.of, f.cred);
  ok(h.owed.length === 1 && !(await h.store.get(P.sideIdOf(H2))), "a transfer the refund ledger already holds a row for, in any state, books nothing new");
  h.sold.add(H3);
  f = fresh("idem-s", H3);
  await h.pay(f.of, f.cred);
  ok(h.owed.length === 1 && !(await h.store.get(P.sideIdOf(H3))), "a transfer a sale was paid by books nothing");
  h.pushTransfer = null;
  f = fresh("idem-n", H4);
  r = await h.pay(f.of, f.cred);
  ok(/^No transfer was recorded/.test(r.problem.details.note) && !/repaid/.test(r.problem.details.note), "a transfer nothing was recorded for is said to be so: no repayment is promised");
  const claim = `credits-purchase:${f.of.id}`;
  await h.guard.begin(claim);
  h.pushTransfer = { from: BUYER, value: "2000000", currency: TOKEN };
  const inFlight = await h.engine.pay({ keyId: f.of.keyId, id: f.of.id, packKey: f.of.packKey, cents: f.of.cents, credential: f.cred });
  await h.guard.release(claim); h.pushTransfer = null;
  ok(/^No transfer was recorded/.test(inFlight.problem.details.note) && h.owed.length === 1, "...and so when another request holds the purchase");
  ok(h.owed.length === 1 && !(await h.store.get(P.sideIdOf(H4))), "a transfer the chain does not show paying this server books nothing");
  // A listed sender: held, never owed.
  h.pushTransfer = { from: LISTED, value: "2000000", currency: TOKEN };
  f = fresh("idem-x", H5);
  r = await h.pay(f.of, f.cred);
  ok(/on record here/.test(r.problem.details.note) && !/repaid|blocked|list/.test(r.problem.details.note), "a held transfer is answered as on record, with nothing promised and nothing said of why");
  ok(h.owed.length === 1 && (await h.store.get(P.sideIdOf(H5))).state === "blocked" && h.events.some((e) => e.kind === "blocked-payment" && e.paymentRef === H5 && e.amountUsd === 2), "a transfer from a listed address is held as blocked, with a record, and nothing owed");
  // The lists cannot be read: nothing is booked until they can.
  h.pushTransfer = { from: BUYER, value: "2000000", currency: TOKEN }; h.screenVerdict = "unavailable";
  f = fresh("idem-u", H6);
  await h.engine.refusedPush(f.cred, f.of.challenge);
  ok(h.owed.length === 1 && (await h.store.get(P.sideIdOf(H6))).state === "watching", "while the lists cannot be read, a transfer is recorded and nothing is made owed");
  h.screenVerdict = "clear";
  await h.engine.sweep();
  ok(h.owed.length === 2 && (await h.store.get(P.sideIdOf(H6))).state === "refund_owed", "and the sweep books it once they can");
  // The purchase's own transaction, presented as a transfer already sent, is the resolver's, not a second debt.
  const h2 = harness({ chain: { state: "unknown" } });
  const own = h2.offer();
  await h2.pay(own);
  h2.pushTransfer = { from: ADDR, value: "10000000", currency: TOKEN };
  await h2.engine.refusedPush(Credential.serialize({ challenge: own.challenge, payload: { hash: TXID, type: "hash" } }), own.challenge);
  ok(h2.owed.length === 0 && h2.pushCalls === 0 && !(await h2.store.get(P.sideIdOf(TXID))), "the purchase's own transaction is never booked a second time as a transfer already sent");
}

// ---- one transfer, one outcome: presented as a transfer already sent AND as the purchase's own ----
// The buyer sent the signed transaction itself, presented its hash, then presented the same transaction
// as the pull. The two records meet in the purchase store, not only in the refund ledger.
{
  const world = (o) => { const h = harness(o); h.ledgerDedupes = true; h.pushTransfer = { from: ADDR, value: "10000000", currency: TOKEN }; const of = h.offer(); return { h, of, push: Credential.serialize({ challenge: of.challenge, payload: { hash: TXID, type: "hash" } }) }; };
  const sideOf = (h) => h.store.get(P.sideIdOf(TXID));
  const owedFor = (h) => h.owed.filter((x) => x.tx === TXID);
  // The lists cannot be read at the push: its record waits, unbooked.
  let w = world();
  w.h.screenVerdict = "unavailable";
  await w.h.pay(w.of, w.push);
  ok((await sideOf(w.h)).state === "watching" && w.h.owed.length === 0, "the case: a transfer already sent, recorded while the lists cannot be read, is not booked yet");
  w.h.screenVerdict = "clear";
  let r = await w.h.pay(w.of);
  ok(r.http === 409 && r.body.status === "refund_owed" && (await w.h.store.get(w.of.id)).reason === "already_owed" && w.h.credited.size === 0, `the same transaction presented as the pull is not credited while its side record waits (${r.http} ${r.body?.status})`);
  await w.h.engine.sweep();
  ok(w.h.credited.size === 0 && owedFor(w.h).length === 1 && owedFor(w.h)[0].priceUsd === 10 && (await sideOf(w.h)).owedBooked === true, `after the sweep the transfer has one outcome: owed back once, never credited (${owedFor(w.h).length} owed row)`);
  // The owed write failed once at the push: the side record is owed, not yet on the books.
  w = world();
  w.h.owedFails = true;
  await w.h.pay(w.of, w.push);
  ok((await sideOf(w.h)).state === "refund_owed" && (await sideOf(w.h)).owedBooked !== true && w.h.owed.length === 0, "the case: a side record owed, its ledger write failed");
  w.h.owedFails = false;
  r = await w.h.pay(w.of);
  await w.h.engine.sweep();
  ok(r.http === 409 && w.h.credited.size === 0 && owedFor(w.h).length === 1 && (await sideOf(w.h)).owedBooked === true, `the pull of that transaction is not credited either, and it is owed once (${r.http}, ${owedFor(w.h).length} owed row)`);
  // The push is on the books; the refund ledger cannot be read at the credit step.
  w = world();
  await w.h.pay(w.of, w.push);
  w.h.holdsThrows = true;
  r = await w.h.pay(w.of);
  ok(r.http === 409 && w.h.credited.size === 0 && owedFor(w.h).length === 1, `with the ledger unreadable, the side record alone keeps the pull from being credited (${r.http})`);
  // No side record at all, and the ledger read fails: nothing is credited on a failed read; the sweep credits once it answers.
  w = world();
  w.h.holdsThrows = true;
  r = await w.h.pay(w.of);
  ok(r.http === 202 && (await w.h.store.get(w.of.id)).state === "settled" && w.h.credited.size === 0 && w.h.owed.length === 0, `a refund ledger that cannot be read credits nothing and owes nothing: the purchase waits (${r.http})`);
  w.h.holdsThrows = false;
  await w.h.engine.sweep();
  ok((await w.h.store.get(w.of.id)).state === "credited" && w.h.credited.size === 1 && w.h.owed.length === 0, "and the sweep credits it once the ledger answers");
  // A purchase record that cannot be read at that step credits nothing either.
  w = world();
  const get = w.h.store.get;
  let failSide = true;
  w.h.store.get = async (id) => { if (failSide && id === P.sideIdOf(TXID)) throw new Error("store read failed"); return get(id); };
  r = await w.h.pay(w.of).catch((e) => ({ threw: String(e?.message || e) }));
  ok(!r.threw && w.h.credited.size === 0 && (await get(w.of.id)).state === "settled", `a side record that cannot be read credits nothing (${JSON.stringify(r.threw || r.http)})`);
  failSide = false;
  await w.h.engine.sweep();
  ok(w.h.credited.size === 1, "and is credited by the sweep once it can");

  // The other order: the purchase was credited from the transaction, and a side record of it is still unbooked.
  const side = (h, id, state) => h.store.insert(P.sideIdOf(TXID), { kind: "push", state, purchase: id, keyId: "key_1", pack: "credits-10", tx: TXID, payer: ADDR, payers: [ADDR], landedAtomic: "10000000", decimals: 6, token: TOKEN, tokenLabel: "pathUSD", createdAt: h.now, ...(state === "refund_owed" ? { owedAt: h.now } : {}) });
  for (const state of ["watching", "refund_owed"]) {
    w = world();
    await w.h.pay(w.of);
    await side(w.h, w.of.id, state);
    await w.h.engine.sweep(); await w.h.engine.sweep();
    const after = await sideOf(w.h);
    ok(w.h.credited.size === 1 && w.h.owed.length === 0 && after.state === "gone" && after.reason === "credited_by_purchase" && !(await w.h.store.listOpen()).some((x) => x.id === after.id), `a ${state} side record of a transaction its purchase was credited from is closed, nothing owed (${after.state}, ${w.h.owed.length} owed)`);
  }
  // The purchase names the transaction and is not at an end: the side record waits for it.
  w = world({ chain: { state: "unknown" } });
  await w.h.pay(w.of);
  await side(w.h, w.of.id, "watching");
  await w.h.engine.sweep();
  ok((await w.h.store.get(w.of.id)).state === "settling" && (await sideOf(w.h)).state === "watching" && w.h.owed.length === 0, "while the purchase that names the transaction is still settling, its side record books nothing");
  w.h.chain = { state: "final" };
  await w.h.engine.sweep(); await w.h.engine.sweep();
  ok(w.h.credited.size === 0 && owedFor(w.h).length === 1 && (await w.h.store.get(w.of.id)).state === "refund_owed" && (await sideOf(w.h)).owedBooked === true, `once the chain is read, that transfer ends owed once and uncredited (${owedFor(w.h).length} owed, ${w.h.credited.size} credited)`);
  // A sale paid by the transaction since the record was written: nothing owed.
  w = world();
  await side(w.h, "cp_000000000000000000000000", "watching");
  w.h.sold.add(TXID);
  await w.h.engine.sweep();
  ok(w.h.owed.length === 0 && (await sideOf(w.h)).state === "gone", "a side record of a transaction a sale was paid by is closed, nothing owed");
  // A read that fails books nothing.
  w = world();
  await side(w.h, "cp_000000000000000000000000", "refund_owed");
  const realGet = w.h.store.get;
  w.h.store.get = async (id) => { if (id === "cp_000000000000000000000000") throw new Error("store read failed"); return realGet(id); };
  await w.h.engine.sweep();
  ok(w.h.owed.length === 0 && (await sideOf(w.h)).state === "refund_owed", "a purchase record that cannot be read books nothing on its side record");
  w.h.store.get = realGet;
  // Control: a side record whose purchase is another transaction's, or has no record, is booked as before.
  await w.h.engine.sweep();
  ok(owedFor(w.h).length === 1 && (await sideOf(w.h)).owedBooked === true, "control: with nothing credited from it and no sale, the sweep books the side record as before");
}

// ---- owed at what arrived ---------------------------------------------------------------------
{
  const h = harness({ chain: { state: "final", amountAtomic: 9_999_999n, exact: false } });
  const o = h.offer();
  const r = await h.pay(o);
  const row = await h.store.get(o.id);
  ok(r.http === 409 && row.state === "refund_owed" && row.reason === "amount_mismatch" && row.landedAtomic === "9999999" && h.owed.length === 1 && h.owed[0].priceUsd === 9.999999 && h.credited.size === 0, `a transfer that is not exactly the pack's amount is owed back at the amount that arrived, not at the pack's price (${h.owed[0]?.priceUsd})`);
  const h2 = harness({ chain: { state: "final", currency: TOKEN_B, exact: false } });
  const o2 = h2.offer();
  await h2.pay(o2);
  const row2 = await h2.store.get(o2.id);
  ok(row2.state === "refund_owed" && row2.reason === "token_mismatch" && row2.landedToken === TOKEN_B && /token tokenB/.test(h2.owed[0].note) && h2.credited.size === 0, "a transfer in another token is never credited, and the owed row names the token that moved");
  const h3 = harness({ chain: { state: "final", bound: false } });
  const o3 = h3.offer();
  await h3.pay(o3);
  ok((await h3.store.get(o3.id)).reason === "memo_mismatch" && h3.credited.size === 0 && h3.owed.length === 1, "a transfer that is not under the challenge's memo is never credited: owed back");
}

// ---- a reservation never outlives its purchase ---------------------------------------------------
{
  const store = P.createMemoryPurchaseStore();
  const insert = store.insert;
  let blips = 1;
  store.insert = async (...a) => { if (blips-- > 0) throw new Error("state db blip"); return insert(...a); };
  const h = harness({ store });
  const o = h.offer();
  let threw = null;
  try { await h.pay(o); } catch (e) { threw = e; }
  ok(threw && /blip/.test(threw.message) && h.sent.length === 0 && !(await store.get(o.id)) && h.reserved.size === 0, "a record that cannot be written sends nothing, and the room it reserved is given back at once");
  const r = await h.pay(h.offer());
  ok(r.http === 200, "the same purchase then pays");

  // A request that stopped between reserving and writing (a crash): the reservation has no row behind it.
  const h2 = harness();
  h2.reserved.set(P.purchaseIdOf(SECRET, "key_1", "lost"), { keyId: "key_1", cents: 1000, at: h2.now });
  ok((await h2.engine.releaseOrphans()) === 0 && h2.reserved.size === 1, "a young reservation is left alone (its request may still be running)");
  h2.now += P.PURCHASE_ORPHAN_RESERVATION_MS + 1;
  ok((await h2.engine.releaseOrphans()) === 1 && h2.reserved.size === 0, "an old reservation with no purchase behind it is released");
  const h3 = harness({ chain: { state: "unknown" } });
  const o3 = h3.offer();
  await h3.pay(o3);
  h3.now += P.PURCHASE_ORPHAN_RESERVATION_MS + 1;
  ok((await h3.engine.releaseOrphans()) === 0 && h3.reserved.has(o3.id), "a reservation whose purchase is still settling is never released by that pass");
}

// ---- the sweep reads only rows it has work on ------------------------------------------------------
{
  const h = harness();
  for (let i = 0; i < 4; i++) await h.pay(h.offer("key_1", "credits-10", `done-${i}`), h.cred(h.offer("key_1", "credits-10", `done-${i}`)));
  const listed = [];
  const list = h.store.list;
  h.store.list = async (states) => { listed.push(states.join()); return list(states); };
  ok((await h.store.listOpen()).length === 0 && (await h.engine.sweep()) === 0 && listed.length === 0, "with nothing open the sweep reads no row at an end (credited, failed and released, owed and booked)");
  h.keyClosed = true; h.owedFails = true;
  const o = h.offer("key_1", "credits-10", "owed-1");
  await h.pay(o);
  ok((await h.store.listOpen()).map((r) => r.id).join() === o.id, "an owed row not yet on the books is open");
  h.owedFails = false;
  await h.engine.sweep();
  ok((await h.store.listOpen()).length === 0 && h.owed.length === 1, "and closed once booked");
  const by = await h.store.countByState();
  ok(by["purchase:credited"] === 4 && by["purchase:refund_owed"] === 1, "the store counts rows by kind and state");
}

// ---- the row is the tally; a request from elsewhere is flagged, never refused ------------------------
{
  const h = harness();
  const o = h.offer();
  await h.pay(o, undefined, { country: "DE", region: null });
  let row = await h.store.get(o.id);
  ok(row.state === "credited" && row.billingCountry === "US" && row.billingState === "CA" && row.requestCountry === "DE" && JSON.stringify(row.flags) === '["request-country-eu-uk"]', "credited, the row carries where the key is billed; a request from an EU or UK country other than the billing country is flagged for a person");
  const o2 = h.offer("key_1", "credits-10", "idem-ny");
  await h.pay(o2, h.cred(o2), { country: "US", region: "US-NY" });
  row = await h.store.get(o2.id);
  ok(row.state === "credited" && JSON.stringify(row.flags) === '["request-region-ny"]', "a request from New York for a key billed elsewhere is credited and flagged, not refused");
  ok(!/US-NY|requestRegion|requestNewYork/.test(JSON.stringify(row)), "a purchase at an end keeps the flag and no region");
  const hw = harness({ chain: { state: "unknown" } });
  for (const [idem, region, kept] of [["idem-r1", "US-CA", null], ["idem-r2", "US-NY", true]]) {
    const w = hw.offer("key_1", "credits-10", idem);
    await hw.pay(w, hw.cred(w, { signature: `0x76${(kept ? "ad" : "ae").repeat(40)}`, type: "transaction" }), { country: "US", region });
    const open = await hw.store.get(w.id);
    ok(open.state === "settling" && (open.requestNewYork ?? null) === kept && !JSON.stringify(open).includes(region), `while it settles the record says only whether the request came from New York (${region}: ${open.requestNewYork ?? null})`);
  }
  const o3 = h.offer("key_1", "credits-10", "idem-plain");
  await h.pay(o3, h.cred(o3), { country: "US", region: "US-CA" });
  ok((await h.store.get(o3.id)).flags === undefined, "a request from where the key is billed carries no flag");
  let view = await h.engine.operatorView();
  ok(view.tally12m.californiaUsd === 30 && view.tally12m.byPlace[0].place === "US-CA" && view.tally12m.byPlace[0].purchases === 3 && view.tally12m.flaggedForReview === 2 && !view.alarms.includes("california-12-month-total"), "the rolling 12-month tally counts each credited top-up once, by place, with California's total");
  // Our own keys are left out; a top-up older than 12 months is left out; at the alarm figure it alarms.
  await h.store.insert("cp_" + "1".repeat(24), { state: "credited", cents: 5000, creditedAt: h.now, billingCountry: "US", billingState: "CA", own: true });
  await h.store.insert("cp_" + "2".repeat(24), { state: "credited", cents: 5000, creditedAt: h.now - 366 * 86_400_000, billingCountry: "US", billingState: "CA" });
  await h.store.insert("cp_" + "3".repeat(24), { state: "credited", cents: 700, creditedAt: h.now, billingCountry: "DE", billingState: null });
  view = await h.engine.operatorView();
  ok(view.tally12m.californiaUsd === 30 && view.tally12m.byPlace.some((x) => x.place === "DE" && x.usd === 7), "our own keys and top-ups older than 12 months are not in it; other countries are, by country");
  await h.store.insert("cp_" + "4".repeat(24), { state: "credited", cents: (P.PURCHASE_CA_ALARM_USD - 30) * 100, creditedAt: h.now, billingCountry: "US", billingState: "CA" });
  view = await h.engine.operatorView();
  ok(P.PURCHASE_CA_ALARM_USD === 25_000 && view.tally12m.californiaUsd === 25_000 && view.alarms.includes("california-12-month-total"), "at $25,000 of California top-ups in 12 months the operator view raises the alarm");
}

// ---- the receipt is kept for the replay ----------------------------------------------------------------
{
  const h = harness();
  const o = h.offer();
  const cred = h.cred(o);
  const first = await h.pay(o, cred);
  const again = await h.pay(o, cred);
  ok(first.headers["Payment-Receipt"] === "rcpt" && again.headers["Payment-Receipt"] === "rcpt" && again.headers["X-Idempotent-Replay"] === "true", "the replay of a credited purchase carries the same Payment-Receipt");
}

// ---- records are removed only at an end, never while open or held ------------------------------------------
{
  const s = P.createMemoryPurchaseStore();
  const old = Date.parse("2016-01-01T00:00:00Z"), cutoff = Date.parse("2016-12-23T00:00:00Z");
  await s.insert("cp_" + "a".repeat(24), { state: "credited", createdAt: old, creditedAt: old });
  await s.insert("cp_" + "b".repeat(24), { state: "blocked", createdAt: old, blockedAt: old });
  await s.insert("cp_" + "c".repeat(24), { state: "refund_owed", createdAt: old, owedAt: old });
  await s.insert("cp_" + "d".repeat(24), { state: "refund_owed", createdAt: old, owedAt: old, owedBooked: true });
  await s.insert("cp_" + "e".repeat(24), { state: "settling", createdAt: old });
  await s.insert("cp_" + "f".repeat(24), { state: "credited", createdAt: Date.now(), creditedAt: Date.now() });
  ok((await s.prune(cutoff)) === 2 && s._rows.size === 6, "a dry run counts the rows past the period and removes none");
  ok((await s.prune(cutoff, { apply: true })) === 2 && s._rows.size === 4 && s._rows.has("cp_" + "b".repeat(24)) && s._rows.has("cp_" + "c".repeat(24)) && s._rows.has("cp_" + "e".repeat(24)) && s._rows.has("cp_" + "f".repeat(24)), "applied, only rows at an end go: a blocked row, an owed row not yet booked, an open row and a recent one all stay");
}

// ---- the HTTP shape: who passes the rate limiter uncounted, and the body's size ---------------------------
{
  const h = harness();
  const KEY = `a402_${"k".repeat(40)}`, KEY2 = `a402_${"j".repeat(40)}`;
  let limited = false;
  const limiterCalls = [];
  const credits = { walletTopup: { keyOf: async (k) => (k === KEY ? { status: "ok", keyId: "key_1" } : k === KEY2 ? { status: "ok", keyId: "key_2" } : { status: "unknown" }), eligibility: async () => ({ ok: true }) }, badKeyHeld: async () => false, noteBadKey: () => {}, badKeyRetryAfter: () => 30 };
  const handlers = creditsPurchaseHandlers({
    engine: h.engine, credits, selling: () => true, served: () => true, rateLimited: (req) => { limiterCalls.push(req.path); return { limited, retryAfterSeconds: 7 }; },
    credentialVerifies: (text) => { try { return tempoChallengeNotOurs(Credential.deserialize(text).challenge, { secretKey: SECRET, realm: REALM }) == null; } catch { return false; } },
    packs: () => PACKS, termsVersion: () => TERMS, screenUnavailable: () => null, baseUrl: BASE, warn: () => {},
  });
  const app = express();
  app.post("/api/credits/purchases", express.json({ limit: "100kb" }), handlers.post);
  app.get("/api/credits/purchases/:id", handlers.get);
  const server = await new Promise((resolve) => { const sv = app.listen(0, "127.0.0.1", () => resolve(sv)); });
  const B = `http://127.0.0.1:${server.address().port}`;
  const post = (headers = {}, b = { pack: "credits-10", terms: TERMS }) => fetch(`${B}/api/credits/purchases`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(b) });
  const K = { "X-Api-Key": KEY, "Idempotency-Key": "lim-1" };

  // A challenge for a paid call costs nothing to get: its credential is counted like any request.
  const catalog = Challenge.deserialize(mintTempoChallenge({ priceUsd: 0.01, description: "a paid call", realm: REALM, secretKey: SECRET, currencies: [TOKEN] }));
  const catalogCred = Credential.serialize({ challenge: catalog, payload: { signature: SIGNED, type: "transaction" } });
  limited = true;
  let r = await post({ ...K, Authorization: catalogCred });
  ok(r.status === 429 && limiterCalls.length === 1, "a credential for a paid call's challenge does not pass the rate limiter on this route");
  // A purchase challenge issued for another key, presented with this key: counted.
  limited = false;
  const other = await post({ "X-Api-Key": KEY2, "Idempotency-Key": "lim-1" });
  const otherCred = Credential.serialize({ challenge: Challenge.deserialize(other.headers.get("www-authenticate")), payload: { signature: SIGNED, type: "transaction" } });
  limiterCalls.length = 0; limited = true;
  r = await post({ ...K, Authorization: otherCred });
  ok(r.status === 429 && limiterCalls.length === 1, "a purchase challenge issued for another key is counted too");
  // One issued to this key for another purchase pays this one no more than any other: counted.
  {
    limited = false;
    const another = await post({ ...K, "Idempotency-Key": "lim-another" });
    const cred = Credential.serialize({ challenge: Challenge.deserialize(another.headers.get("www-authenticate")), payload: { signature: SIGNED, type: "transaction" } });
    limiterCalls.length = 0; limited = true;
    r = await post({ ...K, Authorization: cred });
    ok(r.status === 429 && limiterCalls.length === 1, `a purchase challenge of this key's other purchase is counted too (${r.status}, ${limiterCalls.length})`);
  }
  // A purchase challenge does not lift the count off a request refused before its purchase is known.
  {
    const headers = { ...K, Authorization: Credential.serialize({ challenge: Challenge.deserialize(other.headers.get("www-authenticate")), payload: { signature: SIGNED, type: "transaction" } }), "X-Api-Key": KEY2 };
    const body = { pack: "credits-10", terms: TERMS };
    for (const [what, send] of Object.entries({
      "a pack not on sale": () => post(headers, { ...body, pack: "nope" }), "other terms": () => post(headers, { ...body, terms: "x" }),
      "no Idempotency-Key": () => post({ "X-Api-Key": KEY2, Authorization: headers.Authorization }),
      "a key in the URL": () => fetch(`${B}/api/credits/purchases?api_key=x`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }),
    })) {
      limiterCalls.length = 0; limited = false;
      const allowed = (await send()).status;
      limited = true;
      const held = (await send()).status;
      ok(allowed === 400 && held === 429 && limiterCalls.length === 2, `a paid request with ${what} is refused and counted once (${allowed}, ${held}, ${limiterCalls.length})`);
    }
  }
  // The paid retry of this key's own purchase passes uncounted, a bounded number of times per challenge.
  limited = false;
  const mine = await post(K);
  const myChallenge = Challenge.deserialize(mine.headers.get("www-authenticate"));
  const myCred = Credential.serialize({ challenge: myChallenge, payload: { signature: SIGNED, type: "transaction" } });
  h.screenVerdict = "unavailable"; // the paid path answers 503 before anything moves, so the same credential can be sent again
  limiterCalls.length = 0; limited = true;
  const seen = [];
  for (let i = 0; i < PAID_RETRY_PASSES + 2; i++) seen.push((await post({ ...K, Authorization: myCred })).status);
  ok(seen.slice(0, PAID_RETRY_PASSES).every((s) => s === 503) && seen.slice(PAID_RETRY_PASSES).every((s) => s === 429) && limiterCalls.length === 2, `its own paid retry passes uncounted ${PAID_RETRY_PASSES} times per challenge, then is counted like any request (${seen.join(",")})`);
  h.screenVerdict = "clear"; limited = false;
  r = await post({ ...K, Authorization: myCred });
  ok(r.status === 200 && (await r.json()).status === "credited", "and it still pays (a limiter that allows the request changes nothing)");
  limiterCalls.length = 0; limited = true;
  r = await post({ ...K, Authorization: myCred });
  ok(r.status === 200 && r.headers.get("x-idempotent-replay") === "true" && limiterCalls.length === 0, "a purchase already on record is answered from its row, uncounted");
  // ISOLATION: another key reading this key's purchase gets what an id nothing was paid under gets, and nothing of the purchase.
  {
    const paid = (await r.json()).id;
    const read = async (id, key) => { const x = await fetch(`${B}/api/credits/purchases/${id}`, { headers: { "X-Api-Key": key } }); return { status: x.status, text: (await x.text()).split(id).join("<id>") }; };
    const own = await read(paid, KEY), theirs = await read(paid, KEY2), unknownId = await read(`cp_${"0".repeat(24)}`, KEY2);
    ok(own.status === 200 && /"credited"/.test(own.text), "the key that paid reads its purchase");
    ok(theirs.status === 200 && theirs.status === unknownId.status && theirs.text === unknownId.text && /awaiting_payment/.test(theirs.text) && !/credited|balance|"tx"|0x[0-9a-f]{40}/i.test(theirs.text), `another key's read of that id answers byte for byte as an id nothing was paid under (${theirs.status} ${theirs.text.slice(0, 80)})`);
  }
  // The body is a pack and a terms version.
  limited = false;
  r = await post({ ...K, "Idempotency-Key": "big" }, { pack: "credits-10", terms: TERMS, filler: "x".repeat(PURCHASE_BODY_MAX_BYTES) });
  ok(r.status === 413 && (await r.json()).code === "body_too_large", "a body past 4 kB is refused whatever parser ran before the route");
  server.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
