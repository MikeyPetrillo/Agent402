// sellerFaults: one outside seller's failures spreading across many buyers.
//
// Since an outside seller's own failure relayed by the router counts as the
// `seller` class (never this tool failing), nothing recorded WHICH seller
// failed, so a seller that broke for every buyer at once read as noise. The
// failure monitor (src/tool-failure-monitor.js) now records each seller-class
// outcome under the seller's host (as the index lists it) with a keyed hash
// of the buyer, and reads an operator-only word: spreading once one seller's
// failures reached SELLER_FAULT_SPREAD_MIN_BUYERS (5) distinct buyers inside
// SELLER_FAULT_SPREAD_WINDOW_MS (an hour), ok again only once that seller's
// buyers in the window fall under SELLER_FAULT_SPREAD_CLEAR_BUYERS (3).
// Public answer: absent (no word, no host, no number). Offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createToolFailureMonitor, sellerHostKey, BUCKET_MS } from "../src/tool-failure-monitor.js";
import { buyerKeyOf, callerKeyOf } from "../src/request-timing.js";
import { STATUS_FIELD_WORDS, STATUS_WORD_LEGEND } from "../src/gateway-status-legend.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.error(`FAIL - ${name}: ${e?.stack || e}`); }
}
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const clock = (t = T0) => { const c = { t, now: () => c.t }; return c; };
const A = "seller-a.example", B = "seller-b.example";
const fault = (m, host, buyer, o = {}) => m.noteTool("route-execute-pro", 502, { sellerFault: true, sellerHost: host, buyer, rail: "x402", ...o });
const word = async (m) => (await m.status({ fresh: true, full: true })).sellerFaults;

await check("five buyers failed by one seller inside the hour read spreading; the operator view names the seller and counts", async () => {
  const c = clock();
  const m = createToolFailureMonitor({ now: c.now, env: {} });
  for (let i = 0; i < 5; i++) fault(m, A, `buyer${i}`);
  const w = await word(m);
  assert.equal(w.status, "spreading");
  assert.deepEqual(w.sellers, [{ seller: A, buyers: 5, failures: 5 }]);
  assert.equal(w.windowMinutes, 60);
  assert.equal(w.raiseBuyers, 5);
  assert.equal(w.clearBuyers, 3);
  // The tool word is not moved by any of it (a seller's failure is not ours).
  assert.equal((await m.status({ fresh: true })).toolFailures.status, "ok");
});

await check("the seller cap frees aged-out sellers: 200 old sellers, the clock past the day, then a new seller with five buyers reads spreading", async () => {
  const c = clock();
  const m = createToolFailureMonitor({ now: c.now, env: {} });
  for (let i = 0; i < 200; i++) fault(m, `old${i}.example`, "b0");
  c.t += 3 * 24 * 60 * MIN;
  for (let i = 0; i < 5; i++) fault(m, "new.example", `buyer${i}`);
  const w = await word(m);
  assert.equal(w.status, "spreading");
  assert.deepEqual(w.sellers, [{ seller: "new.example", buyers: 5, failures: 5 }]);
  // Control: inside the window 200 sellers that each failed five distinct buyers (at the raise mark) still hold their slots, and a new one is not counted.
  const c2 = clock();
  const full = createToolFailureMonitor({ now: c2.now, env: {} });
  for (let i = 0; i < 200; i++) for (let j = 0; j < 5; j++) fault(full, `old${i}.example`, `b${i}-${j}`);
  c2.t += 10 * MIN;
  for (let i = 0; i < 5; i++) fault(full, "new.example", `buyer${i}`);
  assert.ok(!(await word(full)).sellers.some((r) => r.seller === "new.example"), "the cap still holds while every slot is at the raise mark in the spread window");
});

await check("the seller cap frees sellers idle past the spread window: 200 sellers that failed two hours ago, then a new seller with eight buyers reads spreading", async () => {
  const c = clock();
  const m = createToolFailureMonitor({ now: c.now, env: {} });
  for (let i = 0; i < 200; i++) fault(m, `filler${i}.example`, "k-filler", { at: T0 - 120 * MIN });
  for (let i = 0; i < 8; i++) fault(m, "real-outage.example", `buyer${i}`);
  const w = await word(m);
  assert.equal(w.status, "spreading");
  assert.deepEqual(w.sellers, [{ seller: "real-outage.example", buyers: 8, failures: 8 }]);
  // Control: 200 sellers that failed five distinct buyers 30 minutes ago (inside the window) keep their slots.
  const busy = createToolFailureMonitor({ now: c.now, env: {} });
  for (let i = 0; i < 200; i++) for (let j = 0; j < 5; j++) fault(busy, `filler${i}.example`, `k${i}-${j}`, { at: T0 - 30 * MIN });
  for (let i = 0; i < 8; i++) fault(busy, "real-outage.example", `buyer${i}`);
  assert.ok(!(await word(busy)).sellers.some((r) => r.seller === "real-outage.example"), "a slot at the raise mark inside the window is kept");
});

await check("the seller cap is not held by fillers a few buyer keys fail: 200 sellers each failed by two keys ten minutes ago, then a seller failing eight buyers reads spreading", async () => {
  const c = clock();
  // Every filler its own registrable domain, and every filler a tenant of one hosting name.
  for (const host of [(i) => `filler${i}.example`, (i) => `s${i}.workers.dev`]) {
    const m = createToolFailureMonitor({ now: c.now, env: {} });
    for (let i = 0; i < 200; i++) for (const k of ["k-a", "k-b"]) fault(m, host(i), k, { at: T0 - 10 * MIN });
    for (let i = 0; i < 8; i++) fault(m, "real-outage.example", `buyer${i}`);
    const w = await word(m);
    assert.equal(w.status, "spreading", host(0));
    assert.ok(w.sellers.some((r) => r.seller === "real-outage.example" && r.buyers === 8), JSON.stringify(w.sellers));
  }
  // Fillers with four distinct keys each (under the raise mark) give way too.
  const m = createToolFailureMonitor({ now: c.now, env: {} });
  for (let i = 0; i < 200; i++) for (let j = 0; j < 4; j++) fault(m, `filler${i}.example`, `k${i}-${j}`, { at: T0 - 10 * MIN });
  for (let i = 0; i < 8; i++) fault(m, "real-outage.example", `buyer${i}`);
  assert.equal((await word(m)).status, "spreading", "four-buyer fillers yield their slots to a new seller");
  // One key opens entries for at most eight sellers in the window.
  const k = createToolFailureMonitor({ now: c.now, env: {} });
  for (let i = 0; i < 50; i++) fault(k, `filler${i}.example`, "k-one");
  const snap = k.snapshot(c.t);
  assert.equal(Object.keys(snap.sellerFaults).length, 8, "a key's sellers are capped");
});

await check("the seller cap gives a one-buyer seller's slot to a new seller: 200 sellers one key failed once each ten minutes ago, then a seller failing eight buyers reads spreading", async () => {
  const c = clock();
  for (const host of [(i) => `filler${i}.example`, (i) => `s${i}.wild-seller.example`]) {
    const m = createToolFailureMonitor({ now: c.now, env: {} });
    for (let i = 0; i < 200; i++) fault(m, host(i), "k-filler", { at: T0 - 10 * MIN });
    for (let i = 0; i < 8; i++) fault(m, "real-outage.example", `buyer${i}`);
    const w = await word(m);
    assert.equal(w.status, "spreading", host(0));
    assert.deepEqual(w.sellers, [{ seller: "real-outage.example", buyers: 8, failures: 8 }]);
  }
  // A seller with more buyers keeps its slot over a one-buyer one.
  const m = createToolFailureMonitor({ now: c.now, env: {} });
  for (let i = 0; i < 4; i++) fault(m, "early-outage.example", `buyer${i}`, { at: T0 - 10 * MIN });
  for (let i = 0; i < 400; i++) fault(m, `filler${i}.example`, "k-filler", { at: T0 - 5 * MIN });
  fault(m, "early-outage.example", "buyer9");
  assert.equal((await word(m)).status, "spreading", "a seller with four buyers is never evicted for one-buyer sellers");
});

await check("one seller's subdomains share one entry, under its registrable domain", async () => {
  const c = clock();
  const m = createToolFailureMonitor({ now: c.now, env: {} });
  for (let i = 0; i < 5; i++) fault(m, `s${i}.wild-seller.example`, `buyer${i}`);
  const w = await word(m);
  assert.equal(w.status, "spreading");
  assert.deepEqual(w.sellers, [{ seller: "wild-seller.example", buyers: 5, failures: 5 }]);
  assert.equal(sellerHostKey("a.b.wild-seller.example"), "wild-seller.example");
  // Tenants of one hosting name share its entry (names that cost nothing to mint cannot fill the table);
  // a country's second level keeps the registered name under it; an IP address is whole.
  assert.equal(sellerHostKey("one.vercel.app"), "vercel.app");
  assert.equal(sellerHostKey("one.vercel.app"), sellerHostKey("two.vercel.app"));
  assert.equal(sellerHostKey("api.shop.co.uk"), "shop.co.uk");
  assert.notEqual(sellerHostKey("api.shop.co.uk"), sellerHostKey("api.other.co.uk"));
  assert.equal(sellerHostKey("203.0.113.7"), "203.0.113.7");
});

await check("controls: four buyers, one buyer many times, and five buyers across two sellers read ok", async () => {
  const c = clock();
  const four = createToolFailureMonitor({ now: c.now, env: {} });
  for (let i = 0; i < 4; i++) fault(four, A, `buyer${i}`);
  assert.equal((await word(four)).status, "ok");
  const one = createToolFailureMonitor({ now: c.now, env: {} });
  for (let i = 0; i < 40; i++) fault(one, A, "same-buyer");
  assert.equal((await word(one)).status, "ok", "one buyer failing many times is not a spread");
  const split = createToolFailureMonitor({ now: c.now, env: {} });
  for (let i = 0; i < 3; i++) fault(split, A, `buyer${i}`);
  for (let i = 3; i < 5; i++) fault(split, B, `buyer${i}`);
  assert.equal((await word(split)).status, "ok", "the count is per seller");
});

await check("controls: synthetic outcomes, our own 5xx and a seller fault with no readable host are not counted", async () => {
  const c = clock();
  const m = createToolFailureMonitor({ now: c.now, env: {} });
  for (let i = 0; i < 6; i++) fault(m, A, `buyer${i}`, { synthetic: true });
  for (let i = 0; i < 6; i++) m.noteTool("route-execute-pro", 502, { sellerHost: A, buyer: `own${i}` });
  for (let i = 0; i < 6; i++) fault(m, null, `nohost${i}`);
  for (let i = 0; i < 6; i++) fault(m, "not a host!", `bad${i}`);
  const w = await word(m);
  assert.equal(w.status, "ok");
  assert.deepEqual(w.sellers, []);
  assert.equal(sellerHostKey("Seller-A.Example."), A, "a host is read lowercased, its trailing dot dropped");
  assert.equal(sellerHostKey("https://x.example/p"), null, "a URL is not a host");
});

await check("hysteresis: once spreading, three buyers in the window keep the word; two clear it; four from ok do not raise it", async () => {
  const c = clock();
  const m = createToolFailureMonitor({ now: c.now, env: {} });
  for (let i = 0; i < 5; i++) fault(m, A, `first${i}`);
  assert.equal((await word(m)).status, "spreading");
  // An hour and two buckets later the first five are out of the window.
  c.t += 60 * MIN + 2 * BUCKET_MS;
  for (let i = 0; i < 3; i++) fault(m, A, `second${i}`);
  assert.equal((await word(m)).status, "spreading", "three buyers: under the raise mark, at the clear mark, held");
  c.t += 60 * MIN + 2 * BUCKET_MS;
  for (let i = 0; i < 2; i++) fault(m, A, `third${i}`);
  assert.equal((await word(m)).status, "ok", "two buyers: under the clear mark, cleared");
  for (let i = 0; i < 2; i++) fault(m, A, `fourth${i}`);
  assert.equal((await word(m)).status, "ok", "four buyers from ok: under the raise mark, stays ok");
  fault(m, A, "fifth");
  assert.equal((await word(m)).status, "spreading", "five: raised again");
});

await check("thresholds come from the environment", async () => {
  const c = clock();
  const m = createToolFailureMonitor({ now: c.now, env: { SELLER_FAULT_SPREAD_MIN_BUYERS: "2", SELLER_FAULT_SPREAD_CLEAR_BUYERS: "9", SELLER_FAULT_SPREAD_WINDOW_MS: String(10 * MIN) } });
  fault(m, A, "x"); fault(m, A, "y");
  const w = await word(m);
  assert.equal(w.status, "spreading");
  assert.equal(w.clearBuyers, 2, "the clear mark is never above the raise mark");
  assert.equal(w.windowMinutes, 10);
});

await check("replicas: buyers merge across snapshots, so five buyers over two replicas read spreading", async () => {
  const c = clock();
  const snaps = new Map();
  const store = {
    async publish(id, json) { snaps.set(id, json); return { ok: true }; },
    async readAll() { return { ok: true, snapshots: [...snaps].map(([id, j]) => ({ id, ...JSON.parse(j) })) }; },
  };
  const a = createToolFailureMonitor({ now: c.now, env: {}, store, replicaId: "a" });
  const b = createToolFailureMonitor({ now: c.now, env: {}, store, replicaId: "b" });
  for (let i = 0; i < 3; i++) fault(a, A, `buyer${i}`);
  for (let i = 2; i < 5; i++) fault(b, A, `buyer${i}`);
  await a.publish(); await b.publish();
  await a.refreshRemote(c.t, { maxAgeMs: 0 });
  const w = (await a.status({ fresh: true, full: true })).sellerFaults;
  assert.equal(w.status, "spreading");
  assert.deepEqual(w.sellers, [{ seller: A, buyers: 5, failures: 6 }]);
  // Buyer keys outside the window are not published, only the counts.
  c.t += 3 * 60 * MIN;
  const snap = a.snapshot(c.t);
  const rows = Object.values(snap.sellerFaults[A]);
  assert.ok(rows.length && rows.every((r) => r.n > 0 && r.bk.length === 0), `old buckets carry their count and no buyer key (${JSON.stringify(rows)})`);
});

await check("the public answer carries no sellerFaults; the operator endpoint lists the seller", async () => {
  const c = clock();
  const m = createToolFailureMonitor({ now: c.now, env: {} });
  for (let i = 0; i < 5; i++) fault(m, A, `buyer${i}`);
  const pub = await m.status({ fresh: true });
  assert.ok(!("sellerFaults" in pub), "absent publicly");
  assert.ok(!JSON.stringify(pub).includes(A), "no host publicly");
  const rep = await m.report({ t: c.t });
  assert.equal(rep.sellerFaults.status, "spreading");
  assert.deepEqual(rep.issueSummary.sellers, [`${A} (spreading)`]);
});

await check("replicas: buyers keyed per process are counted per process, so two buyers seen by three replicas are not six", async () => {
  const c = clock();
  const snaps = new Map();
  const store = {
    async publish(id, json) { snaps.set(id, json); return { ok: true }; },
    async readAll() { return { ok: true, snapshots: [...snaps].map(([id, j]) => ({ id, ...JSON.parse(j) })) }; },
  };
  const mons = ["a", "b", "c"].map((replicaId) => createToolFailureMonitor({ now: c.now, env: {}, store, replicaId }));
  // No shared secret: each process gives a buyer a key of its own, marked with the process.
  mons.forEach((m, i) => { for (const buyer of ["one", "two"]) fault(m, A, `${buyer}${i}@proc000${i}`); });
  for (const m of mons) await m.publish();
  await mons[0].refreshRemote(c.t, { maxAgeMs: 0 });
  const w = (await mons[0].status({ fresh: true, full: true })).sellerFaults;
  assert.equal(w.status, "ok", "two buyers a replica is under the five-buyer bar");
  // (control) five buyers seen by one process still read spreading.
  for (let i = 0; i < 5; i++) fault(mons[0], A, `more${i}@proc0000`);
  assert.equal((await mons[0].status({ fresh: true, full: true })).sellerFaults.status, "spreading");
});

await check("buyer keys: a payer is hashed (one key per EVM address in any case), else the client address", () => {
  const req = { ip: "203.0.113.9" };
  const p = "0x" + "Ab".repeat(20);
  const k1 = buyerKeyOf(req, p), k2 = buyerKeyOf(req, p.toLowerCase());
  // This process holds no shared secret, so the key carries its process mark.
  assert.ok(/^[0-9a-f]{12}@[0-9a-f]{8}$/.test(k1) && k1 === k2 && !k1.includes("ab".repeat(4)));
  assert.equal(k1.split("@")[1], callerKeyOf(req).split("@")[1], "a buyer key and a caller key carry one process mark");
  assert.notEqual(buyerKeyOf(req, "0x" + "cd".repeat(20)), k1, "two payers, two keys");
  assert.equal(buyerKeyOf(req, null), callerKeyOf(req), "no payer: the client address's key");
  const sol = "So1anaAddre55CaseMatters";
  assert.notEqual(buyerKeyOf(req, sol), buyerKeyOf(req, sol.toLowerCase()), "a non-EVM address is never case-folded");
});

await check("callers: route-execute names the seller's host on a seller fault, and the server hands it and the buyer to the monitor", () => {
  const re = readFileSync(new URL("../src/tools/route-execute.js", import.meta.url), "utf8");
  const marks = re.match(/sellerFault: true[^}]*\}/g) || [];
  assert.ok(marks.length >= 2 && marks.every((x) => /sellerHost: hostOf\(ext\.seller \|\| ext\.url\) \|\| null/.test(x)), `every seller-fault mark names the host (${marks.length})`);
  const src = serverSource();
  assert.match(src, /if \(err\?\.sellerFault === true && status >= 500 && typeof err\.sellerHost === "string"\) res\.locals\.sellerHost = err\.sellerHost;/, "the catch keeps the seller's host from the error");
  assert.match(src, /noteTool\(slug, status, \{[^}]*sellerHost: sellerFaultHostOf\(res\), buyer: sellerFaultBuyerOf\(req, res\)/, "the close hook hands the host and the buyer to noteTool");
  const fn = src.slice(src.indexOf("function sellerFaultBuyerOf("), src.indexOf("function noteToolOutcomeOnClose("));
  assert.match(fn, /if \(res\.locals\?\.sellerFault !== true\) return null;\s*try \{ return buyerKeyOf\(req, payerFromRequest\(req\)\); \}/, "the buyer is keyed on the payer, read only for a seller fault");
  assert.match(src, /\.\.\.\(full \? \{ sellerFaults: \{ status: "unknown" \} \} : \{\}\)/, "the fallback names the word only on the operator view");
});

await check("the legend names the word and its sentence", () => {
  assert.deepEqual(STATUS_FIELD_WORDS.sellerFaults, { status: ["ok", "spreading", "unknown"] });
  assert.ok(typeof STATUS_WORD_LEGEND.spreading === "string" && !/\d/.test(STATUS_WORD_LEGEND.spreading));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
