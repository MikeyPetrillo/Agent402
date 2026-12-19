// What one outside seller may take in a day without delivering
// (src/seller-loss-guard.js): the bound itself and its use on the buy path.
// The count across replicas: test-seller-loss-guard-redis.js.
import "./lib/offline-stores.js";
import { isHost } from "./lib/url-host.js";

process.env.SOR_WALLET_DAILY_MAX_USD = "off"; // the other bounds are not under test
process.env.EXTERNAL_MAX_UNSETTLED_GLOBAL_USD = "off";
delete process.env.SOR_SELLER_UNDELIVERED_DAILY_USD;
const G = await import("../src/seller-loss-guard.js");
const { reserveSellerSpend: reserve, closeSellerSpend: close, __resetSellerLossForTests: reset, SELLER_LOSS_WINDOW_MS } = G;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const S = "https://seller.example";
let buyer = 0; // each call is its own buyer unless one is named
// A seller that has delivered enough here for the full figure.
const proven = async (o, usd = 5) => { const h = await reserve({ usd: 0.01, payer: "early", ...o }); close(h.handle, 0, { deliveredUsd: usd }); };
const lose = async (o, lost) => { const r = await reserve({ payer: `b${buyer++}`, ...o }); if (r.ok) close(r.handle, lost); return r.ok; };

{
  let first = 0;
  while (first < 50 && await lose({ seller: S, usd: 0.1 }, 0.1)) first++;
  ok(first === 10, `a seller that has not delivered yet is passed over past $1 (${first} calls of $0.10)`);
  reset();
  await proven({ seller: S }, 1);
  first = 0;
  while (first < 50 && await lose({ seller: S, usd: 0.1 }, 0.1)) first++;
  ok(first === 20, `...and its allowance grows by what it delivers (${first} calls)`);
  reset();
  await proven({ seller: S });
  let n = 0;
  while (n < 50 && await lose({ seller: S, usd: 2 }, 2)) n++;
  ok(n === 3, `a seller that never delivers is passed over past $5, across buyers (${n} calls of $2)`);
  ok((await reserve({ seller: "https://other.example", usd: 2 })).ok, "another seller is not affected");
  ok(!(await reserve({ seller: "https://SELLER.example/", usd: 0.01 })).ok, "the seller is its host, whatever the URL's form");
  ok((await reserve({ seller: S, usd: 2, now: Date.now() + SELLER_LOSS_WINDOW_MS + 1000 })).ok, "it is tried again once the losses are a day old");
}
reset();
{
  let n = 0;
  for (let i = 0; i < 200; i++) if (await lose({ seller: S, usd: 2 }, 0)) n++;
  ok(n === 200, "a seller that delivers is never held, however many calls");
  reset();
  await proven({ seller: S });
  const burst = (await Promise.all(Array.from({ length: 40 }, (_, i) => reserve({ seller: S, payer: `d${i}`, usd: 2 })))).filter((r) => r.ok);
  ok(burst.length === 5, `calls in flight together stay within twice the figure (${burst.length} of $2)`);
  for (const r of burst) { close(r.handle, 0); close(r.handle, 2); }
  ok((await reserve({ seller: S, usd: 2 })).ok, "a handle closes once");
  reset();
  const alone = (await Promise.all(Array.from({ length: 40 }, () => reserve({ seller: S, payer: "one", usd: 0.5 })))).filter((r) => r.ok);
  ok(alone.length === 6 && (await reserve({ seller: S, payer: "two", usd: 0.5 })).ok, `one buyer's open calls leave room for another's (${alone.length} of $0.50)`);
  reset();
  await proven({ seller: S });
  await lose({ seller: S, usd: 2 }, 2);
  const after = (await Promise.all(Array.from({ length: 40 }, (_, i) => reserve({ seller: S, payer: `c${i}`, usd: 2 })))).filter((r) => r.ok);
  ok(after.length === 4, `after a loss, calls in flight together stay within twice the figure (${after.length} of $2)`);
}
reset();
{
  for (let i = 0; i < 3; i++) await lose({ seller: `https://h${i}.example`, payTo: "0xABABABABABABABABABABABABABABABABABABABAB", usd: 2 }, 2);
  ok(!(await reserve({ seller: "https://h9.example", payTo: "0xabababababababababababababababababababab", usd: 2 })).ok, "a seller moving to a new host under the same wallet stays held");
  ok((await reserve({ seller: "https://h9.example", payTo: "0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd", usd: 2 })).ok, "control: an unrelated seller is tried");
  for (let i = 0; i < 3; i++) await lose({ seller: `https://g${i}.example`, payTo: "So1Wallet", usd: 2 }, 2);
  ok(!(await reserve({ seller: "https://g9.example", payTo: "So1Wallet", usd: 2 })).ok && (await reserve({ seller: "https://g9.example", payTo: "so1wallet", usd: 2 })).ok, "a wallet on any chain is one seller, and its case is kept");
}
reset();
{
  await proven({ seller: "https://good.example", payTo: "So1Good" }, 0.01);
  for (let i = 0; i < 6; i++) await lose({ seller: `https://bad${i}.example`, payTo: "So1Good", usd: 1 }, 1);
  ok((await reserve({ seller: "https://good.example", payTo: "So1Good", usd: 1 })).ok && !(await reserve({ seller: "https://bad9.example", payTo: "So1Good", usd: 1 })).ok, "one seller's losses do not hold another");
  reset();
  await proven({ seller: S });
  let n = 0;
  while (n < 50 && await lose({ seller: S, payer: "one", usd: 0.5 }, 0.5)) n++;
  ok(n === 5, `one buyer's failures pass the seller over for that buyer past half the figure (${n} calls of $0.50)`);
  ok((await reserve({ seller: S, payer: "two", usd: 0.5 })).ok, "...and for no other buyer");
  reset();
  await lose({ seller: S, payer: "one", usd: 3 }, 3);
  ok((await reserve({ seller: S, payer: "two", usd: 3 })).ok, "one large loss from one buyer does not pass it over for another");
  reset();
  for (const b of ["one", "two"]) await lose({ seller: S, payer: b, usd: 3 }, 3);
  ok(!(await reserve({ seller: S, payer: "three", usd: 0.01 })).ok, "two buyers' losses do");
}
reset();
{
  const at = (p) => ({ seller: `https://host.example/app/${p}`, url: `https://host.example/app/${p}/run` });
  for (let i = 0; i < 4; i++) await lose({ ...at("a"), usd: 2 }, 2);
  ok(!(await reserve({ ...at("a"), usd: 1 })).ok && (await reserve({ ...at("b"), usd: 1 })).ok, "sellers sharing a host are told apart by their own path");
}
reset();
{
  const held = [];
  for (let i = 0; i < 8; i++) held.push(await reserve({ seller: S, payer: `x${i}`, usd: 3 }));
  ok(held.filter((r) => r.ok).length === 2 && held.at(-1).busy === true, "a refusal for calls in flight alone says so");
  reset();
  for (let i = 0; i < 2100; i++) await lose({ seller: `https://k${i}.example`, usd: 1, now: Date.now() - 2 * SELLER_LOSS_WINDOW_MS }, 0);
  for (let i = 0; i < 2100; i++) { const r = await reserve({ seller: `https://m${i}.example`, usd: 1 }); close(r.handle, 0.01, { now: Date.now() - 2 * SELLER_LOSS_WINDOW_MS }); }
  ok(G.__sellerLossKeysForTests() < 2100, `expired sellers are swept (${G.__sellerLossKeysForTests()} held)`);
}
reset();
{
  process.env.SOR_SELLER_UNDELIVERED_DAILY_USD = "off";
  let n = 0;
  while (n < 20 && await lose({ seller: S, usd: 2 }, 2)) n++;
  ok(n === 20, "off disables it");
  process.env.SOR_SELLER_UNDELIVERED_DAILY_USD = "banana";
  ok(G.sellerLossCeilingUsd() === 5, "a malformed figure reads as the default");
  delete process.env.SOR_SELLER_UNDELIVERED_DAILY_USD;
}
reset();

// The readings after a failure: how many run, when, and what an unreadable chain does.
{
  reset();
  const calls = [];
  const sleep = async (ms) => { calls.push(ms); };
  const book = async (p) => (await reserve({ seller: S, payer: p, usd: 0.5 })).handle;
  let tries = 0;
  ok(await G.failSellerSpend(await book("a"), 0.5, { later: async () => (++tries < 3 ? null : true), sleep }) === true && tries === 3, "an unreadable chain is asked again, and the charge it then shows counts");
  ok(await G.failSellerSpend(await book("b"), 0.5, { later: async () => { throw new Error("down"); }, sleep }) === null, "an unreadable chain leaves no loss");
  ok((await reserve({ seller: S, payer: "a", usd: 0.1 })).ok === false && (await reserve({ seller: S, payer: "b", usd: 0.1 })).ok, "...for the buyers concerned");
  calls.length = 0;
  await G.failSellerSpend(await book("c"), 0.5, { later: Object.assign(async () => false, { notBefore: Date.now() + 60_000 }), sleep });
  ok(calls.length === 1 && calls[0] > 59_000, "the first reading waits for the payment's end");
  reset();
  let now = 0, most = 0;
  const slow = async () => { most = Math.max(most, ++now); await new Promise((f) => setTimeout(f, 40)); now--; return false; };
  await Promise.all(Array.from({ length: 300 }, async (_, i) => G.failSellerSpend((await reserve({ seller: `https://r${i}.example`, usd: 0.001 })).handle, 0.001, { later: slow, sleep })));
  const left = G.__sellerReadsForTests();
  ok(most === 20 && left.pending === 0 && left.reading === 0, `300 readings run 20 at a time (${most}) and all end`);
}

reset();

// The buy path, each call from its own buyer.
{
  const { buildRouteExecuteTool } = await import("../src/tools/route-execute.js");
  const tier = { slug: "route-execute-max", execPriceUsd: 0.55, underlyingMaxUsd: 0.5 };
  const listing = (n) => ({ seller: `https://s${n}.example`, slug: `zk-${n}`, name: `ZK prove ${n}`, url: `https://s${n}.example/api/zk`, route: "/api/zk", method: "POST", price: "$0.5", networks: ["eip155:8453"] });
  const WALLET = Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`https://s${n}.example/api/zk`, `0x${String(n).repeat(40)}`]));
  const run = async (list, pay, i) => {
    const paid = [];
    const tool = buildRouteExecuteTool({ getCatalog: () => ({}), tier, externalEnabled: () => true, judgePeople: async () => null, resolveExternal: async () => list, payExternal: async (url, o) => { await o.admit({ usd: 0.5, payTo: WALLET[url] }); paid.push(url); return pay(url); } });
    const r = await tool.handler({ task: "zk proof", include: "external" }, { ip: `198.51.${100 + (i >> 8)}.${i & 255}` }).catch((e) => e);
    return { r, paid };
  };
  const paidAnswer = (result) => ({ result, quote: { usd: 0.5, network: "eip155:8453" }, receipt: { transaction: "0xTX", network: "eip155:8453" } });
  const failing = () => { throw Object.assign(new Error("HTTP 500"), { statusCode: 502, committed: true, signedUsd: 0.5, attribution: "upstream", chargeShown: true }); };
  const withheld = () => paidAnswer({ filler: "x".repeat(6_000_000) });
  for (const [name, pay, host] of [["takes payment and fails", failing, 1], ["is paid for an answer the router withholds", withheld, 2]]) {
    let n = 0, last;
    for (let i = 0; i < 25; i++) { last = await run([listing(host)], pay, i + host * 300); if (!last.paid.length) break; n++; }
    ok(n > 0 && n <= 10 && last.paid.length === 0 && last.r?.statusCode === 409 && !last.r.committed, `a seller that ${name} is stopped after ${n} calls of $0.50; the next buyer is refused before anything is spent (${last.r?.statusCode})`);
    const next = await run([listing(host), listing(9)], () => paidAnswer({ ok: 1 }), 900 + host);
    ok(next.paid.length === 1 && next.paid[0] === listing(9).url && next.r?.receipt?.seller === listing(9).seller, "...and the next seller is bought instead");
  }
  reset();
  for (const n of [1, 2]) await run([listing(3)], withheld, 1300 + n);
  ok((await reserve({ seller: listing(3).seller, payer: "fresh", usd: 0.5 })).busy === false, "an answer withheld is booked as a loss");
  let served = 0;
  for (let i = 0; i < 25; i++) { const x = await run([listing(5)], () => paidAnswer({ ok: 1 }), 1500 + i); if (x.r?.receipt) served++; }
  ok(served === 25, `control: a seller that delivers is bought every time (${served})`);
  let unpaid = 0;
  for (let i = 0; i < 25; i++) { const x = await run([listing(6)], () => { throw Object.assign(new Error("unreachable"), { statusCode: 502 }); }, 1800 + i); unpaid += x.paid.length; }
  ok(unpaid === 25, "control: failures that cost nothing are not counted");
  const unshown = (answer) => () => { throw Object.assign(new Error("HTTP 404"), { statusCode: 502, sellerStatus: 404, committed: true, signedUsd: 0.5, attribution: "upstream", chargeShown: false, laterCharge: async () => answer }); };
  for (const answer of [false]) {
    reset();
    let input = 0;
    for (let i = 0; i < 25; i++) { const x = await run([listing(7)], unshown(answer), 2100 + i); input += x.paid.length; }
    ok(input === 25, `a failure with no charge shown, and none found later (${answer}), is not counted against the seller`);
  }
  reset();
  let late = 0;
  for (let i = 0; i < 25; i++) { const x = await run([listing(7)], unshown(true), 2200 + i); late += x.paid.length; await new Promise((f) => setTimeout(f, 5)); }
  reset();
  {
    const { walletDailySpentUsd } = await import("../src/external-spend-guard.js");
    const before = walletDailySpentUsd("base");
    for (let i = 0; i < 4; i++) await run([listing(7)], unshown(false), 2250 + i);
    await new Promise((f) => setTimeout(f, 20));
    ok(Math.abs(walletDailySpentUsd("base") - before) < 1e-9, "a payment shown never taken leaves the chain's day");
    reset();
    for (let i = 0; i < 10; i++) await run([listing(4)], () => paidAnswer({ ok: 1 }), 2260 + i);
    let after = 0;
    for (let i = 0; i < 25; i++) { const x = await run([listing(4)], failing, 2280 + i); after += x.paid.length; }
    ok(after === 10, `what a seller delivered raises its allowance (${after} calls of $0.50, 2 without)`);
  }
  ok(late === 2, `a charge the chain shows later counts then (${late} calls of $0.50)`);
  reset();
  const never = () => { throw Object.assign(new Error("HTTP 404"), { statusCode: 502, committed: true, signedUsd: 0.5, chargeShown: false, laterCharge: () => new Promise(() => {}) }); };
  let waiting = 0, refusal;
  for (let i = 0; i < 25; i++) { const x = await run([listing(7)], never, 2300 + i); waiting += x.paid.length; refusal = x.r; }
  ok(waiting === 12 && refusal?.statusCode === 429 && refusal.retryAfter === 60, `calls the chain has not answered for stay within the allowance and the figure, and the refusal names a wait (${waiting} calls, ${refusal?.statusCode})`);
  reset();
  let one = 0;
  for (let i = 0; i < 25; i++) { const x = await run([listing(8)], failing, 2400); one += x.paid.length; }
  const other = await run([listing(8)], () => paidAnswer({ ok: 1 }), 2401);
  ok(one === 1 && other.r?.receipt, `one buyer's failed calls never take the seller from another buyer (${one} calls)`);
}

// The reading per chain: this payment alone, and "no" only once it cannot settle.
{
  const algosdk = (await import("algosdk")).default;
  const C = await import("../src/charge-readers.js");
  const acct = algosdk.generateAccount();
  const txn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: acct.addr, receiver: acct.addr, assetIndex: 31566704, amount: 500000, suggestedParams: { fee: 1000, flatFee: true, firstValid: 1, lastValid: 151, genesisHash: new Uint8Array(32).fill(1), genesisID: "mainnet-v1.0" } });
  const payload = { payload: { paymentGroup: [Buffer.from(txn.signTxn(acct.sk)).toString("base64")], paymentIndex: 0 } };
  ok(C.avmPaymentOf(payload).id === txn.txID() && C.avmChargeReader({ payload: {}, validRounds: 150 }) === null, "an Algorand payment is read from what was signed");
  const avm = (round, found) => C.avmChargeReader({ payload, validRounds: 150, indexers: ["https://idx.example/"], fetchImpl: async (u) => { if (round === null) throw new Error("down"); return u.endsWith("/health") ? Response.json({ round }) : u === `https://idx.example/v2/transactions/${txn.txID()}` && found ? Response.json({ transaction: { "confirmed-round": 5 } }) : new Response("{}", { status: 404 }); } })();
  ok(await avm(20, true) === true && await avm(152, false) === false && await avm(151, false) === null && await avm(null) === null, "confirmed, past its last round, still valid and unreadable are told apart");
  const two = (b) => C.avmChargeReader({ payload, validRounds: 150, indexers: ["https://a.example", "https://b.example"], fetchImpl: async (u) => (u.endsWith("/health") ? Response.json({ round: isHost(u, "a.example") ? 152 : b }) : new Response("{}", { status: 404 })) })();
  ok(await two(152) === false && await two(100) === null, "no only when every indexer says no");
  const { readFileSync } = await import("node:fs");
  const buyer = readFileSync(new URL("../src/x402-buyer.js", import.meta.url), "utf8");
  ok(/laterCharge = chain === "solana"\s*\? svmChargeReader\(\{ mark: payload\?\.mark, sentAtUnix \}\)\s*: chain === "algorand"\s*\? avmChargeReader\(\{ payload, validRounds: AVM_VALID_ROUNDS \}\)/.test(buyer), "the payer asks each rail's own reader");

  const sent = 1_800_000_000;
  const row = (signature, o = {}) => ({ signature, err: null, blockTime: sent + 5, memo: "[7] order-1", ...o });
  const svmReader = (list, { time = sent + 151, txs = {}, nonce = null, newest = sent + 160 } = {}) => C.svmChargeReader({ gapMs: 0, mark: { account: "ATA", signature: "ours", memoBytes: 7, nonce }, sentAtUnix: sent, rpcCall: async (m, p) => ({ getSlot: 9, getBlockTime: time, getSignaturesForAddress: p[0] === "ATA" ? list : [{ signature: "z", blockTime: newest }], getTransaction: p[0] in txs ? { transaction: { signatures: ["payer", txs[p[0]]] } } : null })[m] });
  // "No" takes two readings.
  const svm = async (...a) => { const read = svmReader(...a), v = await read(); return v === null ? read() : v; };
  ok(await svmReader([row("a", { memo: "[4] abcd" })], { nonce: "zzzz" })() === null && await svm([row("a", { memo: "[4] abcd" })], { nonce: "zzzz" }) === false && await svm([row("a", { memo: null })], { nonce: "zzzz" }) === null, "no is said twice, and never from a list that shows no memos");
  ok(await svm([row("a"), row("b")], { txs: { a: "other", b: "ours" } }) === true, "a Solana payment is found by our own signature");
  ok(await svm([row("a"), row("b", { err: {} })], { txs: { a: "other", b: "ours" } }) === false, "another payment to the same seller under the same memo, and a failed transaction, are not this one");
  ok(await svm([row("a", { memo: "[4] abcd" })], { nonce: "abcd" }) === true && await svm([row("a", { blockTime: sent - 500 })], { txs: { a: "ours" } }) === false, "our own nonce finds it with no further read; an older payment is not read");
  ok(await svm([], { time: sent + 100 }) === null && await svm([row("a")]) === null && await svm([row("b", { blockTime: null })], { txs: { b: "ours" } }) === true && await svm([], { newest: sent + 10 }) === null, "no answer while it can still land, or when a row cannot be read; a row with no time is read");
  ok(await svm([...Array(400).fill(row("a", { memo: "[3] abc" })), row("b")], { txs: { b: "ours" } }) === true, "other transfers to our account do not hide it");
  {
    const many = Array.from({ length: 700 }, (_, i) => row(`m${i}`)), txs = Object.fromEntries(many.map((r) => [r.signature, "other"]));
    const last = svmReader([...many.slice(0, 200), row("b")], { txs: { ...txs, b: "ours" } });
    ok(await last() === null && await last() === true, "a reading goes on where the last one stopped");
    const full = svmReader(many, { txs }), seen = [];
    for (let i = 0; i < 4; i++) seen.push(await full());
    ok(seen.join() === ",,,true" && await svm(Array(1000).fill(row("a"))) === true, "an account that cannot be read in full is answered as charged");
    {
      // A node that answers 40 reads a try, with more rows than five tries reach.
      let n = 0;
      const slowNode = (nonce, cap) => C.svmChargeReader({ gapMs: 0, mark: { account: "ATA", signature: "ours", memoBytes: 7, nonce }, sentAtUnix: sent, rpcCall: async (m, p) => { if (m === "getSlot") n = 0; if (m === "getTransaction" && ++n > cap) throw new Error("429"); return { getSlot: 9, getBlockTime: sent + 151, getSignaturesForAddress: p[0] === "ATA" ? many : [{ blockTime: sent + 160 }], getTransaction: { transaction: { signatures: ["other"] } } }[m]; } });
      const ask = (read) => G.failSellerSpend(null, 0.5, { later: read, sleep: async () => {} });
      ok(await ask(slowNode(null, 40)) === true && await ask(slowNode(null, 0)) === null, "an account not read in full by the last try is answered as charged, a node that is down is not");
    }
    const cut = new AbortController(); let asked = 0;
    const slow = C.svmChargeReader({ gapMs: 0, mark: { account: "ATA", signature: "ours", memoBytes: 7, nonce: null }, sentAtUnix: sent, rpcCall: async (m, p) => { if (m === "getTransaction" && ++asked === 3) cut.abort(); return { getSlot: 9, getBlockTime: sent + 151, getSignaturesForAddress: many, getTransaction: { transaction: { signatures: ["other"] } } }[m]; } });
    ok(await slow(cut.signal) === null && asked === 3, "a reading past its time makes no further calls");
    {
      // The guard's own time limit reaches the reader it calls.
      const signals = [], awake = setInterval(() => {}, 1000); // the guard's own timers do not keep Node running
      const v = await G.failSellerSpend(null, 0.5, { later: (signal) => { signals.push(signal); return new Promise(() => {}); }, sleep: async () => {}, maxMs: 5 });
      clearInterval(awake);
      ok(v === null && signals.length === 5 && signals.every((s) => s?.aborted === true), `a reading past its time is told to stop, and asked again (${signals.length})`);
      let last = new AbortController();
      const late = C.svmChargeReader({ gapMs: 0, mark: { account: "ATA", signature: "ours", memoBytes: 7, nonce: null }, sentAtUnix: sent, rpcCall: async (m, p) => { if (m === "getSignaturesForAddress" && p[0] !== "ATA") last?.abort(); return { getSlot: 9, getBlockTime: sent + 151, getSignaturesForAddress: p[0] === "ATA" ? [] : [{ blockTime: sent + 160 }] }[m]; } });
      const cutShort = await late(last.signal); last = null;
      ok(cutShort === null && await late() === null && await late() === false, "a no that came after its time is not one of the two");
      const page = Array.from({ length: 1000 }, (_, i) => row(`p${i}`, { memo: "[4] abcd" }));
      const cutOff = C.svmChargeReader({ gapMs: 0, mark: { account: "ATA", signature: "ours", memoBytes: 32, nonce: "mine" }, sentAtUnix: sent, rpcCall: async (m, p) => ({ getSlot: 9, getBlockTime: sent + 151, getSignaturesForAddress: p[0] === "ATA" ? page : [{ blockTime: sent + 160 }] })[m] });
      ok(await cutOff() === null && await cutOff() === null && await cutOff() === null, "a list cut off before the payment was signed is never a no");
    }
    const flood = Array.from({ length: 1000 }, (_, i) => row(`f${i}`));
    const own = C.svmChargeReader({ gapMs: 0, mark: { account: "ATA", signature: "ours", memoBytes: 32, nonce: "mine" }, sentAtUnix: sent, rpcCall: async (m, p) => ({ getSlot: 9, getBlockTime: sent + 151, getSignaturesForAddress: p[0] !== "ATA" ? [{ blockTime: sent + 160 }] : p[1].before ? [row("old", { blockTime: sent - 900 })] : flood })[m] });
    const short = (txs, n = 1, accountKeys = ["payer", "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"]) => { const read = C.svmChargeReader({ gapMs: 0, mark: { account: "ATA", signature: "ours", memoBytes: 32, nonce: "mine" }, sentAtUnix: sent, rpcCall: async (m, p) => ({ getSlot: 9, getBlockTime: sent + 151, getSignaturesForAddress: p[0] !== "ATA" ? [{ blockTime: sent + 160 }] : [row("old", { blockTime: sent - 900 }), ...Array.from({ length: n }, (_, i) => row(`s${i}`, { memo: null }))], getTransaction: { transaction: { signatures: ["payer", txs], message: { accountKeys } } } })[m] }); return read; };
    const other = short("other"), many9 = short("other", 700), answers = [];
    for (let i = 0; i < 5; i++) answers.push(await many9());
    ok(await short("ours")() === true && await other() === null && await other() === false && answers.slice(0, 4).join() === ",,,", "our payment listed without its memo is still found, by signature");
    const plain = short("other", 700, ["payer", "token"]);
    ok(await plain() === null && await plain() === false, "many rows that truly have no memo do not stop the answer");
    ok(await own() === null && await own() === false, "other rows on our account do not read as our payment");
  }

  const evm = (v) => C.evmChargeReader({ chain: "base", token: "t", from: "f", nonce: "n", untilUnix: sent, check: async () => v })();
  ok(await evm({ debited: true }) === true && await evm({ debited: false, expired: true }) === false && await evm({ debited: false, expired: false }) === null, "an EVM payment is read by its own nonce");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
