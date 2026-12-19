// What one outside seller may take in a day without delivering
// (src/seller-loss-guard.js): the bound itself and its use on the buy path.
// The count across replicas: test-seller-loss-guard-redis.js.
import "./lib/offline-stores.js";

process.env.SOR_WALLET_DAILY_MAX_USD = "off"; // the other bounds are not under test
process.env.EXTERNAL_MAX_UNSETTLED_GLOBAL_USD = "off";
delete process.env.SOR_SELLER_UNDELIVERED_DAILY_USD;
const G = await import("../src/seller-loss-guard.js");
const { reserveSellerSpend: reserve, closeSellerSpend: close, __resetSellerLossForTests: reset, SELLER_LOSS_WINDOW_MS } = G;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const S = "https://seller.example";
let buyer = 0; // each call is its own buyer unless one is named
const lose = async (o, lost) => { const r = await reserve({ payer: `b${buyer++}`, ...o }); if (r.ok) close(r.handle, lost); return r.ok; };

{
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
  const burst = (await Promise.all(Array.from({ length: 40 }, () => reserve({ seller: S, usd: 2 })))).filter((r) => r.ok);
  ok(burst.length === 5, `calls in flight together stay within twice the figure (${burst.length} of $2)`);
  for (const r of burst) { close(r.handle, 0); close(r.handle, 2); }
  ok((await reserve({ seller: S, usd: 2 })).ok, "a handle closes once");
  reset();
  await lose({ seller: S, usd: 2 }, 2);
  const after = (await Promise.all(Array.from({ length: 40 }, (_, i) => reserve({ seller: S, payer: `c${i}`, usd: 2 })))).filter((r) => r.ok);
  ok(after.length === 4, `after a loss, calls in flight together stay within twice the figure (${after.length} of $2)`);
}
reset();
{
  for (let i = 0; i < 3; i++) await lose({ seller: `https://h${i}.example`, payTo: "0xABABABABABABABABABABABABABABABABABABABAB", usd: 2 }, 2);
  ok(!(await reserve({ seller: "https://h9.example", payTo: "0xabababababababababababababababababababab", usd: 2 })).ok, "a seller moving to a new host under the same wallet stays held");
  ok((await reserve({ seller: "https://h9.example", payTo: "0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd", usd: 2 })).ok, "control: a new host with its own wallet is tried");
  for (let i = 0; i < 3; i++) await lose({ seller: `https://g${i}.example`, payTo: "So1Wallet", usd: 2 }, 2);
  ok(!(await reserve({ seller: "https://g9.example", payTo: "So1Wallet", usd: 2 })).ok && (await reserve({ seller: "https://g9.example", payTo: "so1wallet", usd: 2 })).ok, "a wallet on any chain is one seller, and its case is kept");
}
reset();
{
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
  ok(held.filter((r) => r.ok).length === 3 && held.at(-1).busy === true, "a refusal for calls in flight alone says so");
  reset();
  for (let i = 0; i < 2100; i++) await lose({ seller: `https://k${i}.example`, usd: 1, now: Date.now() - 2 * SELLER_LOSS_WINDOW_MS }, 0);
  for (let i = 0; i < 2100; i++) { const r = await reserve({ seller: `https://m${i}.example`, usd: 1 }); close(r.handle, 0.01, Date.now() - 2 * SELLER_LOSS_WINDOW_MS); }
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
  let served = 0;
  for (let i = 0; i < 25; i++) { const x = await run([listing(5)], () => paidAnswer({ ok: 1 }), 1500 + i); if (x.r?.receipt) served++; }
  ok(served === 25, `control: a seller that delivers is bought every time (${served})`);
  let unpaid = 0;
  for (let i = 0; i < 25; i++) { const x = await run([listing(6)], () => { throw Object.assign(new Error("unreachable"), { statusCode: 502 }); }, 1800 + i); unpaid += x.paid.length; }
  ok(unpaid === 25, "control: failures that cost nothing are not counted");
  const unshown = (answer) => () => { throw Object.assign(new Error("HTTP 404"), { statusCode: 502, sellerStatus: 404, committed: true, signedUsd: 0.5, attribution: "upstream", chargeShown: false, laterCharge: async () => answer }); };
  for (const answer of [false, null]) {
    reset();
    let input = 0;
    for (let i = 0; i < 25; i++) { const x = await run([listing(7)], unshown(answer), 2100 + i); input += x.paid.length; }
    ok(input === 25, `a failure with no charge shown, and none found later (${answer}), is not counted against the seller`);
  }
  reset();
  let late = 0;
  for (let i = 0; i < 25; i++) { const x = await run([listing(7)], unshown(true), 2200 + i); late += x.paid.length; }
  ok(late === 10, `a charge the chain shows later counts then (${late} calls of $0.50)`);
  reset();
  const never = () => { throw Object.assign(new Error("HTTP 404"), { statusCode: 502, committed: true, signedUsd: 0.5, chargeShown: false, laterCharge: () => new Promise(() => {}) }); };
  let waiting = 0, refusal;
  for (let i = 0; i < 25; i++) { const x = await run([listing(7)], never, 2300 + i); waiting += x.paid.length; refusal = x.r; }
  ok(waiting === 20 && refusal?.statusCode === 429 && refusal.retryAfter === 5, `calls the chain has not answered for stay within twice the figure, and the refusal names a short wait (${waiting} calls, ${refusal?.statusCode})`);
  reset();
  let one = 0;
  for (let i = 0; i < 25; i++) { const x = await run([listing(8)], failing, 2400); one += x.paid.length; }
  const other = await run([listing(8)], () => paidAnswer({ ok: 1 }), 2401);
  ok(one === 5 && other.r?.receipt, `one buyer's failed calls never take the seller from another buyer (${one} calls)`);
}

// The later reading per chain: for this payment, or to this seller, alone.
{
  const algosdk = (await import("algosdk")).default;
  const { avmPaymentCharged, avmPaymentTxId } = await import("../src/avm-charge.js");
  const acct = algosdk.generateAccount();
  const txn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: acct.addr, receiver: acct.addr, assetIndex: 31566704, amount: 500000, suggestedParams: { fee: 1000, flatFee: true, firstValid: 1, lastValid: 1001, genesisHash: new Uint8Array(32).fill(1), genesisID: "mainnet-v1.0" } });
  const payload = { payload: { paymentGroup: [Buffer.from(txn.signTxn(acct.sk)).toString("base64")], paymentIndex: 0 } };
  ok(avmPaymentTxId(payload) === txn.txID() && avmPaymentTxId({}) === null, "an Algorand payment's id is read from what was signed");
  const asked = [];
  const ask = (answers) => avmPaymentCharged(payload, { indexers: ["https://idx.example"], maxWaitMs: 2, pollMs: 1, sleep: async () => {}, fetchImpl: async (u) => { asked.push(u); const r = answers.length > 1 ? answers.shift() : answers[0]; if (!r) throw new Error("down"); return r(); } });
  const absent = () => new Response("{}", { status: 404 }), landed = () => new Response(JSON.stringify({ transaction: { "confirmed-round": 5 } }), { status: 200 });
  ok(await ask([absent, landed]) === true && await ask([absent]) === false && await ask([null]) === null && asked.every((u) => u.endsWith(`/v2/transactions/${txn.txID()}`)), "confirmed, absent and unreadable are told apart, for that id alone");

  const { confirmSvmNotDebited } = await import("../src/solana-buyer.js");
  const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const bal = (owner, amount) => ({ mint: MINT, owner, uiTokenAmount: { amount: String(amount) } });
  const meta = { err: null, preTokenBalances: [bal("Us", 10), bal("SellerA", 0)], postTokenBalances: [bal("Us", 5), bal("SellerA", 5)] };
  const answers = { getTokenAccountsByOwner: { value: [{ pubkey: "ATA" }] }, getSignaturesForAddress: [{ signature: "sig", err: null, blockTime: 2_000_000_000 }], getTransaction: { meta } };
  const fetchImpl = async (_u, i) => { const b = JSON.parse(i.body); return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: answers[b.method] })); };
  const read = (onlyTo) => confirmSvmNotDebited({ wallet: "Us", sinceUnix: 1, graceMs: 0, onlyTo, fetchImpl, sleep: async () => {} });
  ok((await read("SellerA")).debited === true && (await read("SellerB")).debited === false && (await read(null)).debited === true, "a Solana debit that paid another seller is not this seller's");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
