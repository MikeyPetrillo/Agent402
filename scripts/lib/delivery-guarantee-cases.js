// The delivery guarantee's limits (src/delivery-guarantee.js), run by one suite
// on the file store and by another on the state database. Each case starts from
// an empty record; "a restart" forgets this process's copy and keeps the store.
//
// Run directly it is one competing process: it tries to absorb `N` answers at
// once and prints how many it was given. With a base each answer is of its own
// seller (f<base>, f<base+1>, ...); without one they all are of one seller.
//   node scripts/lib/delivery-guarantee-cases.js <n> <usd> [base]
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createJsonDocument } from "../../src/json-document.js";
import { waitUntil } from "./wait-until.js";

const SELF = fileURLToPath(import.meta.url);
const W = (n) => "0x" + n.toString(16).padStart(40, "0");
const one = (over = {}) => ({ seller: "https://s1.example", payTo: W(1), payer: "0x" + "b".repeat(40), usd: 0.05, why: "empty", ...over });
/** An answer whose seller, wallet and buyer nobody else shares. */
const fresh = (i, over = {}) => one({ seller: `https://f${i}.example`, payTo: W(1000 + i), payer: `buyer-${i}`, ...over });

if (process.argv[1] === SELF) {
  const { absorbUselessAnswer } = await import("../../src/delivery-guarantee.js");
  const [n, usd, base] = process.argv.slice(2).map(Number);
  const out = await Promise.all(Array.from({ length: n }, (_, i) => absorbUselessAnswer(Number.isFinite(base) ? fresh(base + i, { usd }) : one({ usd }))));
  console.log(`absorbed=${out.filter((r) => r.absorbed).length}`);
  process.exit(0);
}
const compete = (...args) => new Promise((res, rej) => {
  const c = spawn(process.execPath, [SELF, ...args.map(String)], { env: process.env });
  let out = "";
  c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
  c.on("exit", () => { const m = /absorbed=(\d+)/.exec(out); m ? res(Number(m[1])) : rej(new Error(out.slice(0, 600))); });
});

let sale = 0;
/** One settled sale of this seller at this wallet to this buyer, old enough to count, that earned `usd`. */
export async function fundSeller({ seller, payTo, payer = one().payer }, usd = 100, over = {}) {
  const { creditSettledSale, FUND_WAIT_MS } = await import("../../src/delivery-guarantee.js");
  return creditSettledSale({ run: { kind: "external", delivered: true, sellerPaid: true, seller, paidTo: payTo, spentUsd: 1 }, payer, paidUsd: usd + 1, listUsd: usd + 1, tx: `test-sale-${process.pid}-${++sale}`, now: Date.now() - FUND_WAIT_MS - 60_000, ...over });
}

/** `clear()` empties the store. */
export async function runGuaranteeStoreCases({ ok, clear }) {
  const G = await import("../../src/delivery-guarantee.js");
  // The cases below are about the other limits: every seller and buyer has earned enough.
  const paidFor = new Set();
  const absorb = async (a) => {
    const k = `${a.seller} ${a.payTo} ${a.payer}`;
    if (a.payTo && !paidFor.has(k)) { paidFor.add(k); await fundSeller(a); }
    return G.absorbUselessAnswer(a);
  };
  const begin = async () => { await clear(); G.__forgetForTest(); paidFor.clear(); };
  const spent = async () => (await G.deliveryGuaranteeReport()).last24h;

  await begin();
  ok((await absorb(one())).absorbed === true, "a proven seller's useless answer inside every limit is absorbed");
  ok((await absorb(one({ usd: 0.051, seller: "https://s9.example", payTo: W(9), payer: "p9" }))).rule === "answer_limit", "one answer over the per-answer ceiling is left to the buyer");
  for (const evidence of ["unproven", "no_evidence"]) ok((await absorb(fresh(evidence, { evidence }))).rule === evidence, `a seller that is ${evidence} is never absorbed`);
  for (const gone of ["payTo", "payer"]) ok((await absorb(fresh(gone, { [gone]: null }))).rule === "unattributed", `an answer with no ${gone} is never absorbed`);
  ok((await absorb(fresh("nan", { usd: NaN }))).rule === "unattributed" && (await absorb(fresh("neg", { usd: -1 }))).rule === "unattributed", "nor one whose price is not a figure over zero");

  // Each limit alone: the other identities change on every call.
  for (const [rule, same] of [["buyer_limit", "payer"], ["wallet_limit", "payTo"], ["seller_limit", "seller"]]) {
    await begin();
    const held = { [same]: { payer: "P", payTo: W(7), seller: "https://one.example" }[same] };
    const got = [];
    for (let i = 0; i < 3; i++) got.push(await absorb(fresh(i, held)));
    ok(got[0].absorbed && got[1].absorbed && got[2].rule === rule, `${rule}: two at $0.05 are absorbed and the third is left to the buyer (${got.map((g) => g.rule || "absorbed")})`);
    const other = await absorb(fresh(99));
    ok(other.absorbed, `${rule}: control: everybody else is still covered`);
  }
  await begin();
  await absorb(fresh(1, { payTo: "0x" + "AB".repeat(20) })); await absorb(fresh(2, { payTo: "0x" + "ab".repeat(20) }));
  ok((await absorb(fresh(3, { payTo: "0x" + "aB".repeat(20) }))).rule === "wallet_limit", "an EVM payout wallet is one wallet however it is cased");
  ok((await absorb(fresh(4, { payTo: "SoLcase" }))).absorbed && (await absorb(fresh(5, { payTo: "SoLcase" }))).absorbed && (await absorb(fresh(6, { payTo: "solcase" }))).absorbed, "a base58 wallet is never case-folded");

  // The service limit, with every identity new: what one attacker can take.
  await begin();
  let n = 0, last = null;
  for (let i = 0; i < 30; i++) { last = await absorb(fresh(i)); if (last.absorbed) n++; }
  const day = await spent();
  ok(n === 20 && last.rule === "day_limit" && day.absorbedUsd === 1 && day.leftUsd === 0, `with a new wallet, seller and buyer every time the most taken is $1 (${n} answers, $${day.absorbedUsd})`);
  G.__forgetForTest();
  ok((await absorb(fresh(50))).rule === "day_limit", "a restart does not refill it");
  const t = Date.now();
  ok((await absorb(fresh(51, { now: t + 23 * 3600_000 }))).rule === "day_limit", "nor does a new calendar day inside 24 hours");
  ok((await absorb(fresh(52, { now: t + 25 * 3600_000 }))).absorbed, "control: it clears once the rows are a day old");

  // Several processes at once on one store.
  await begin();
  for (let i = 0; i < 48; i++) await fundSeller(fresh(i));
  const each = await Promise.all([0, 12, 24, 36].map((base) => compete(12, 0.05, base)));
  const total = each.reduce((a, b) => a + b, 0);
  ok(total > 0 && total <= 20 && (await spent()).absorbedUsd <= 1, `four processes asking for 48 answers at once never pass $1 between them (${each})`);

  // --- The fund: what the seller's own sales earned -------------------------
  const raw = (a) => G.absorbUselessAnswer(a);
  await begin();
  ok((await raw(one())).rule === "seller_fund", "a seller nothing was earned on is never absorbed");
  await fundSeller(one(), 0.1);
  ok((await raw(one({ payTo: W(2) }))).rule === "seller_fund" && (await raw(one({ seller: "https://s2.example" }))).rule === "seller_fund", "what one host and wallet earned together covers no other wallet and no other host");
  ok((await raw(one())).absorbed && (await raw(one({ usd: 0.001 }))).rule === "seller_fund", "half of what was earned is absorbed, and not a tenth of a cent more");
  ok((await raw(one({ usd: 0.001, now: Date.now() + 40 * 24 * 3600_000 }))).rule === "seller_fund", "nor forty days later: the total never ages out");
  await begin();
  for (let i = 0; i < 20; i++) await fundSeller(one({ payer: `stranger-${i}` }), 1);
  ok((await raw(one({ payer: "new-wallet", usd: 0.001 }))).rule === "buyer_fund", "what other buyers paid for a seller covers no buyer that never paid");
  await fundSeller(one({ seller: "https://s2.example", payTo: W(2), payer: "0x" + "AA".repeat(20) }), 0.04);
  const aa = one({ payer: "0x" + "aa".repeat(20), usd: 0.02 });
  ok((await raw(aa)).absorbed && (await raw({ ...aa, usd: 0.001 })).rule === "buyer_fund", "a buyer is covered up to half of what its own purchases earned, from any seller");
  await begin();
  await fundSeller(one(), 0.1); await raw(one());
  const fund = async () => (await G.deliveryGuaranteeReport()).fund;
  const f1 = await fund();
  ok(f1.earnedUsd === 0.1 && f1.absorbedUsd === 0.05, `the operator view holds both totals (${JSON.stringify(f1)})`);

  const run = { kind: "external", delivered: true, sellerPaid: true, seller: "https://s1.example", paidTo: W(1), spentUsd: 0.004 };
  const old = Date.now() - 2 * 3600_000;
  const credit = (over = {}, tx = "0xAB") => G.creditSettledSale({ run, payer: one().payer, paidUsd: 0.01, listUsd: 0.01, tx, now: old, ...over });
  await begin();
  for (const [what, over, tx] of [["own tool", { run: { ...run, kind: "own" } }], ["answer not delivered", { run: { ...run, delivered: false } }], ["seller that was not paid", { run: { ...run, sellerPaid: false } }], ["purchase with no wallet", { run: { ...run, paidTo: null } }], ["sale with no settlement", {}, ""], ["sale to a buyer no payment proved", { payer: null }], ["price that is not a figure", { paidUsd: undefined }]]) ok((await credit(over, tx)) === false, `no credit for a ${what}`);
  ok((await credit({ paidUsd: 1e6 })) === true && (await fund()).earnedUsd === 0.006, "a paid figure over the list price credits the list price");
  ok((await credit({}, "0xab")) === false && (await credit({ run: { ...run, seller: "https://s2.example" } })) === false && (await fund()).earnedUsd === 0.006, "one settlement is one sale, whatever its case and whoever it is said to have bought from");
  await credit({ now: Date.now() }, "0x2");
  ok((await fund()).earnedUsd === 0.006, "a sale does not count in its first hour");
  await G.uncreditSale("0xAb");
  ok((await fund()).earnedUsd === 0, "a sale whose payment is owed back counts for nothing");
  await G.uncreditSale("0x3");
  ok((await credit({}, "0x3")) === false, "also when the debt was booked before the sale");
  // A push transfer's debt names a hash the sender typed.
  await begin();
  await credit({}, "0x5");
  const debt = (over) => G.uncreditOwedSale({ slug: "route-execute", tx: "0x5", network: "tempo", payer: null, ...over });
  await debt(); await debt({ payer: "0x" + "cc".repeat(20) }); await debt({ slug: "weather", payer: one().payer });
  ok((await fund()).earnedUsd === 0.006, "as the ledger books it: a Tempo debt with no proven sender, another sender's, or another route's takes no sale off");
  await debt({ network: "base" });
  ok((await fund()).earnedUsd === 0, "control: a debt its receipt proved does");
  const mark = (tx, payer, now) => G.uncreditSale(tx, { named: true, payer, ...(now ? { now } : {}) });
  await begin();
  await credit({}, "0x5");
  await mark("0x5", null); await mark("0x5", "0x" + "cc".repeat(20));
  ok((await fund()).earnedUsd === 0.006, "a debt for a payment somebody else made leaves the sale as it is");
  await mark("0x6", "0x" + "cc".repeat(20));
  ok(await credit({}, "0x6"), "also when that debt was booked first");
  await mark("0x5", one().payer);
  ok((await fund()).earnedUsd === 0.006, "control: the sender's own debt takes its sale off");
  await begin();
  const refusedAt = Date.now() - 10_000;
  await mark("0x7", one().payer, refusedAt);
  ok((await credit({}, "0x7")) === false && (await credit({ claimedAt: refusedAt - 1 }, "0x7")) === false && (await credit({ claimedAt: refusedAt + 1 }, "0x7")) === true, "a transfer refused first and served after counts; one owed back during its run does not");
  // Two other buyers, where the chain proves none.
  await begin();
  await fundSeller(one(), 1);
  await fundSeller(one({ payer: "other-1" }), 1);
  ok((await raw(one({ evidence: "by_sales" }))).rule === "no_evidence", "by_sales: one other buyer is not enough, nor does the buyer itself count");
  await fundSeller(one({ payer: "other-2" }), 1, { now: Date.now() });
  ok((await raw(one({ evidence: "by_sales" }))).rule === "no_evidence", "by_sales: nor one whose purchase is not an hour old");
  await fundSeller(one({ payer: "other-2" }), 1);
  ok((await raw(one({ evidence: "by_sales" }))).absorbed, "by_sales: two are");
  await begin();
  ok((await credit({ paidUsd: 0.001 }, "0x4")) && (await fund()).earnedUsd === -0.003, "a sale made at a loss counts against the seller");

  // Nobody takes everybody's room in the recent sales.
  const DAY = 24 * 3600_000, recent = async () => (await store.read()).body;
  const store = createJsonDocument({ file: process.env.DELIVERY_GUARANTEE_FILE, log: () => {} });
  const put = async (body) => { G.__forgetForTest(); return store.update(() => body, { fallback: {} }); };
  const hex = (p, i) => p + String(i).padStart(15, "0");
  const full = (n, row) => {
    const sales = Array.from({ length: n }, (_, i) => ({ i: hex("f", i), m: 5_000, ...row(i) }));
    const set = (f) => Object.fromEntries([...new Set(sales.map((s) => s[f]))].map((k) => [k, { e: 0, a: 0, t: Date.now() }]));
    return { v: 1, rows: [], sellers: {}, days: {}, sales, pairs: set("k"), buyers: set("b") };
  };
  await begin();
  for (let i = 0; i < 1_010; i += 101) await Promise.all(Array.from({ length: 101 }, (_, j) => G.uncreditSale(`void-${i + j}`, { waits: [] })));
  ok((await fundSeller(one())) && (await recent()).sales.length === 1 && (await recent()).voids.length <= 1_000, "refunded payments take no sale's room, and their own list is bounded");
  // One buyer bought all it can hold from everybody, an hour ago.
  const before = Date.now() - 2 * 3600_000;
  await put(full(2_000, (i) => ({ t: before + i, k: hex("k", i % 50), b: i < 1_990 ? "burst" : hex("b", i) })));
  ok(await fundSeller(one()), "a full table refuses no sale");
  let at = await recent();
  ok(at.sales.length === 2_000 && at.sales.filter((s) => s.b !== "burst").length === 11, "the room is the burst's own: no other buyer's sale went");
  // A buyer's own share: its oldest goes, and a day-old one is kept in its totals.
  await begin();
  await fundSeller(one(), 1); await raw(one());
  const base1 = await recent(), [bk1] = Object.keys(base1.buyers), [pk1] = Object.keys(base1.pairs);
  await put({ ...base1, sales: Array.from({ length: 100 }, (_, i) => ({ t: Date.now() - (i ? 3600_000 * 2 : 2 * DAY), i: hex("g", i), k: pk1, b: bk1, m: 700 })) });
  await fundSeller(one(), 1);
  at = await recent();
  ok(at.sales.length === 100 && !at.sales.some((s) => s.i === hex("g", 0)) && at.buyers[bk1].e === 700 && at.pairs[pk1].e === 700 && at.buyers[bk1].a === 50_000 && at.pairs[pk1].a === 50_000, `a buyer keeps its latest hundred, an older one moves into the totals, and what was absorbed stays (${at.sales.length}, ${JSON.stringify(at.buyers[bk1])})`);
  await fundSeller(one(), 1);
  at = await recent();
  ok(at.sales.length === 100 && at.buyers[bk1].e === 700, "one under a day old goes uncounted");
  // A seller's share, filled by one buyer's purchases.
  await put({ ...full(400, (i) => ({ t: before + i, k: pk1, b: i < 5 ? hex("h", i) : `x${i % 5}` })), pairs: { [pk1]: { e: 0, a: 0, t: 1 } } });
  await fundSeller(one(), 1);
  at = await recent();
  ok(at.sales.length === 400 && at.sales.filter((s) => s.b.startsWith("h")).length === 5, "a seller keeps its share, and the buyers with the most of it make the room");

  // Old records. A pair goes whole or not at all.
  await begin();
  await fundSeller(one(), 0.1); await raw(one());
  const cur = (await store.read()).body, [mine] = Object.keys(cur.pairs), [buyer] = Object.keys(cur.buyers);
  const crowd = () => Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`p${i}`, { e: 10, a: 0, t: Date.now() }]));
  await put({ ...cur, pairs: { ...cur.pairs, ...crowd() } });
  await fundSeller(fresh(1), 1, { now: Date.now() });
  let b = (await store.read()).body;
  ok(!Object.hasOwn(b.pairs, mine) && Object.keys(b.pairs).length === 2_000 && b.sales.every((s) => s.k !== mine) && b.sales.some((s) => s.k === "" && s.b === buyer), "past the cap the seller sold longest ago is dropped, and its recent sales with it");
  await fundSeller(one(), 0.01);
  ok((await raw(one({ usd: 0.02 }))).rule === "seller_fund", "so a dropped seller comes back with nothing");
  await put({ ...cur, sales: [], pairs: { [mine]: { e: 0, a: 50_000, t: 1 }, ...crowd() } });
  await fundSeller(fresh(1), 1, { now: Date.now() });
  ok((await store.read()).body.pairs[mine]?.a === 50_000, "one that absorbed more than its share is never dropped");
  // The buyers have a cap of their own.
  const other = fresh(1);
  await put({ ...cur, buyers: { ...cur.buyers, ...crowd() } });
  await fundSeller(other, 1, { now: Date.now() });
  b = (await store.read()).body;
  ok(!Object.hasOwn(b.buyers, buyer) && Object.keys(b.buyers).length === 2_000 && Object.hasOwn(b.pairs, mine) && (await raw(one({ usd: 0.001 }))).rule === "seller_fund", "past the buyers' own cap the buyer that bought longest ago goes, and no seller does");
  await fundSeller(one({ payer: "someone" }), 1);
  ok((await raw(one({ usd: 0.001 }))).rule === "buyer_fund", "and it comes back with nothing");
  await put({ ...cur, sales: [], buyers: { [buyer]: { e: 0, a: 50_000, t: 1 }, ...crowd() } });
  await fundSeller(other, 1, { now: Date.now() });
  ok((await store.read()).body.buyers[buyer]?.a === 50_000, "a buyer over its share is never dropped");
  // The most this record can hold, and a new seller credited: the event loop is not held.
  const many = (n, p) => Object.fromEntries(Array.from({ length: n }, (_, i) => [p + String(i).padStart(15, "0"), { e: 10_000, a: 0, t: Date.now() - i }]));
  const pairs = many(2_000, "p"), buyers = many(2_000, "b"), pk = Object.keys(pairs), bk = Object.keys(buyers);
  await put({ v: 1, rows: [], sellers: {}, days: {}, pairs, buyers, sales: Array.from({ length: 1_990 }, (_, i) => ({ t: Date.now() - 1000, i: String(i).padStart(16, "0"), k: pk[i % 2_000], b: bk[i % 2_000], m: 5_000 })) });
  const holds = [];
  for (let i = 0; i < 5; i++) {
    let turn = performance.now(), longest = 0, on = true;
    const tick = () => { const n = performance.now(); longest = Math.max(longest, n - turn); turn = n; if (on) setImmediate(tick); };
    setImmediate(tick);
    await fundSeller(fresh(70 + i), 1, { now: Date.now() });
    await new Promise((r) => setImmediate(r));
    on = false; holds.push(longest);
  }
  holds.sort((x, y) => x - y);
  ok(Object.keys((await store.read()).body.pairs).length === 2_000, "a full record stays at its caps");
  ok(holds[0] < 100, `and crediting a new seller does not hold the event loop (${holds.map((h) => h.toFixed(0))} ms)`);

  await put({ ...cur, pairs: {} });
  ok((await raw(one({ usd: 0.001 }))).rule === "seller_fund", "a lost pair leaves no earnings behind");
  await put({ ...cur, pairs: { [mine]: { e: 1e9, t: 1 } } });
  ok((await raw(one({ usd: 0.001 }))).rule === "seller_fund", "nor does one whose absorbed total is gone");
  await put({ ...cur, sales: cur.sales.map((s) => ({ ...s, t: Date.now() - 8 * 24 * 3600_000 })) });
  await fundSeller(fresh(1));
  b = (await store.read()).body;
  ok(b.sales.length === 1 && b.pairs[mine].e === 100_000 && b.pairs[mine].a === 50_000, "a sale past a week moves into the pair's total");

  // What is past its time goes, with nothing else to write.
  await put({ ...cur, rows: [{ t: 1, m: 1, s: "s", w: "w", b: "b" }], sellers: { "https://gone.example": { f: [[1, "i", "b"]] } } });
  await G.loadDeliveryGuarantee();
  await waitUntil(async () => !(await store.read()).body.rows.length, { stepMs: 20 });
  b = (await store.read()).body;
  ok(b.rows.length === 0 && Object.keys(b.sellers).length === 0 && b.pairs[mine].a === 50_000, "a read removes rows and failures past their time, and keeps the fund");
  ok(!/"(i|b|w|s)":"(?![0-9a-f]{16}")/.test(JSON.stringify(cur)) && !JSON.stringify(cur).includes(W(1)), "the record holds digests of buyers, wallets and settlements, never the values");

  // Several processes and one fund that covers three of the 48 answers.
  await begin();
  await fundSeller(one(), 0.03);
  const race = await Promise.all([1, 2, 3, 4].map(() => compete(12, 0.005)));
  const won = race.reduce((x, y) => x + y, 0);
  ok(won > 0 && won <= 3 && (await fund()).absorbedUsd <= 0.015, `four processes never spend one fund twice (${race})`);

  // --- Two limits of their own ----------------------------------------------
  await begin();
  const tenant = [];
  for (let i = 0; i < 3; i++) tenant.push(await absorb(fresh(i, { seller: `https://one.example/tenant-${i}` })));
  ok(tenant[0].absorbed && tenant[1].absorbed && tenant[2].rule === "seller_limit", `sellers on one host share the host's limit (${tenant.map((x) => x.rule || "absorbed")})`);
  await begin();
  await fundSeller(one());
  const rowsOf = (n) => Array.from({ length: n }, () => ({ t: Date.now(), m: 1, s: "s", w: "w", b: "b" }));
  const base = (await store.read()).body;
  await put({ ...base, rows: rowsOf(5_000) });
  ok((await raw(one({ usd: 0.001 }))).rule === "day_limit", "a record that is full absorbs nothing more, whatever money is left");
  await put({ ...base, rows: rowsOf(4_999) });
  ok((await raw(one({ usd: 0.001 }))).absorbed, "control: one row short of full does");

  // A hold another process wrote.
  await begin(); await G.loadDeliveryGuarantee();
  await store.update(() => ({ v: 1, sellers: { "https://theirs.example": { f: [], g: [], until: Date.now() + 3600_000 } } }), { fallback: {} });
  ok(G.deliveryHeldCount() === 0, "control: a copy just read is not read again");
  G.__staleForTest();
  const first = G.deliveryHeldCount();
  await waitUntil(() => G.deliveryHeldCount() !== 0, { stepMs: 20 });
  ok(first === 0 && G.deliveryHeldCount() === 1 && G.deliveryHeld("https://theirs.example"), "a hold another process wrote is counted once this copy is stale, and no caller waits for the read");

  // The seller is held.
  await begin();
  // `absorb` gives each buyer an earlier settled purchase of that seller; `raw` does not.
  const S = "https://bad.example/tenant", fails = (seller, payer, how = absorb) => how(one({ seller, usd: 3, payer }));
  for (let i = 0; i < 2; i++) await fails(S, `buyer-${i}`);
  ok(!G.deliveryHeld(S), "two buyers' failures do not hold a seller");
  await fails(S, "buyer-2");
  ok(G.deliveryHeld(S) && G.deliveryHeldCount() === 1 && !G.deliveryHeld("https://bad.example/other") && !G.deliveryHeld("https://s1.example"), "a third buyer's does, absorbed or not, and it holds nobody else");
  G.__forgetForTest(); await G.loadDeliveryGuarantee();
  ok(G.deliveryHeld(S), "the hold survives a restart");
  ok(!G.deliveryHeld(S, Date.now() + 25 * 3600_000), "and ends on its own");
  process.env.DELIVERY_GUARANTEE = "off";
  ok(!G.deliveryHeld(S) && G.deliveryHeldCount() === 0, "with the switch off no seller is held");
  process.env.DELIVERY_GUARANTEE = "on";
  const L = "https://lone.example";
  for (let i = 0; i < 30; i++) await fails(L, "one-buyer");
  ok(!G.deliveryHeld(L), "one buyer never holds a seller, however often it fails");
  process.env.DELIVERY_GUARANTEE_SELLER_FAILURES = "1";
  await fails(L, "one-buyer");
  ok(!G.deliveryHeld(L), "nor with the setting at one");
  delete process.env.DELIVERY_GUARANTEE_SELLER_FAILURES;
  const M = "https://minted.example";
  for (let i = 0; i < 30; i++) await fails(M, `minted-${i}`, raw);
  ok(!G.deliveryHeld(M), "nor do thirty wallets that never bought from it");
  for (let i = 0; i < 5; i++) { await fundSeller(one({ payer: `elsewhere-${i}` })); await fails(M, `elsewhere-${i}`, raw); }
  ok(!G.deliveryHeld(M), "nor buyers that only ever bought from other sellers");
  for (let i = 0; i < 5; i++) { await fundSeller(one({ seller: M, payer: `now-${i}` }), 1, { now: Date.now() }); await fails(M, `now-${i}`, raw); }
  ok(!G.deliveryHeld(M), "nor ones whose purchase is not an hour old");
  const H = "https://honest.example";
  for (let i = 0; i < 2; i++) await fails(H, `buyer-${i}`);
  for (let i = 0; i < 3; i++) await G.noteUsableAnswer(H);
  await fails(H, "buyer-2");
  ok(!G.deliveryHeld(H), "a seller whose usable answers are not outnumbered is not held");
  ok(G.noteUsableAnswer("https://never-failed.example") === null, "a usable answer writes nothing for a seller with no failures");
  const rep = await G.deliveryGuaranteeReport();
  ok(rep.on && rep.held.length === 1 && rep.days[0].charged.answer_limit > 0 && rep.days[0].reasons.empty > 0 && !JSON.stringify(rep).includes("0xb"), "the operator view counts them, names the sellers held and no buyer");
}
