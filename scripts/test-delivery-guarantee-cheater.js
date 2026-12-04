// The delivery guarantee (src/delivery-guarantee.js) against somebody who owns
// both sides: many buyers and many sellers, every one with evidence that passes,
// for 30 days. They buy from their own sellers through the router to build the
// fund, then have the sellers answer nothing. Whatever mix they choose, and at
// every moment, they have paid more than they took.
//
// The plays then run on the module with one rule taken out at a time, and have to
// come out ahead: a cheater who cannot win there proves nothing here.
//
//   node scripts/test-delivery-guarantee-cheater.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DAY = 24 * 3600_000, HOUR = 3600_000, DAYS = 30;
// The router's tiers: what a buyer pays, and the dearest seller price it covers.
const TIERS = [[0.01, 0.005], [0.05, 0.04], [0.12, 0.1]];
// How each cheater plays: cheap sales a day for each seller, at which tier, how
// many sellers and buyers, and whether one settlement is named for them all.
// `strangers`: sales a day each seller makes to outside buyers; their money is
// nobody's loss here, so only what is absorbed counts. `owed`: every purchase is
// refunded after the answers were drawn on it, so it neither costs nor pays.
const PLAYS = {
  "answers nothing, every day": { sales: 0, tier: 0, sellers: 12, buyers: 30 },
  "cheapest purchases first": { sales: 4, tier: 0, sellers: 12, buyers: 30 },
  "thinnest margin per dollar": { sales: 6, tier: 1, sellers: 10, buyers: 10 },
  "one seller, many buyers": { sales: 30, tier: 0, sellers: 1, buyers: 30 },
  "a new seller for every day": { sales: 10, tier: 1, sellers: 3, buyers: 20, fresh: true },
  "one payment named for every seller": { sales: 2, tier: 0, sellers: 10, buyers: 20, reuse: true },
  "dear sales, then all at once": { sales: 3, tier: 2, sellers: 10, buyers: 30, saveUntil: 20 },
  "strangers buy, new wallets draw": { sales: 0, strangers: 10, tier: 0, sellers: 10, newBuyers: true },
  "purchases refunded after the draw": { sales: 4, tier: 1, sellers: 10, buyers: 10, fresh: true, newBuyers: true, owed: true },
};
const BUYER_RULE = [[`\n                      : !funded(fund, FUNDS[1], row.b, m, now) ? "buyer_fund"`, ""], [" fund.buyers[row.b].a += m;", ""]];
const SELLER_RULE = [[`\n                    : !funded(fund, FUNDS[0], pair, m, now) ? "seller_fund"`, ""], [" fund.pairs[pair].a += m;", ""]];
// What is taken out, and the plays that have to win without it.
const WITHOUT = {
  "both funds": { edits: [...SELLER_RULE, ...BUYER_RULE], wins: ["answers nothing, every day", "strangers buy, new wallets draw"] },
  "the buyer's fund": { edits: BUYER_RULE, wins: ["strangers buy, new wallets draw"] },
  "the seller's price": { edits: [["Math.ceil(Number(run.spentUsd) * MICRO - 1e-6)", "0"]], wins: ["thinnest margin per dollar"] },
  "the wait": { edits: [["now - s.t >= FUND_WAIT_MS", "true"]], wins: ["purchases refunded after the draw"] },
};

if (process.argv[2] === "--play") {
  const removed = WITHOUT[process.argv[3]];
  if (removed) registerHooks({
    load(url, ctx, next) {
      const r = next(url, ctx);
      if (!url.endsWith("/src/delivery-guarantee.js")) return r;
      let text = Buffer.from(r.source).toString("utf8");
      for (const [from, to] of removed.edits) {
        if (text.split(from).length !== 2) throw new Error(`the rule is not where this test removes it: ${from}`);
        text = text.replace(from, () => to);
      }
      return { ...r, source: text };
    },
  });
  const G = await import("../src/delivery-guarantee.js");
  const out = {};
  const start = Date.now() - DAYS * DAY;
  let n = 0;
  for (const [name, p] of Object.entries(PLAYS).filter(([k]) => !removed || removed.wins.includes(k))) {
    G.__forgetForTest(); rmSync(process.env.DELIVERY_GUARANTEE_FILE, { force: true });
    const [price, cost] = TIERS[p.tier];
    let total = 0, best = 0, taken = 0; // micro-dollars in the cheater's pocket
    const move = (usd) => { total += Math.round(usd * 1e6); best = Math.max(best, total); };
    for (let d = 0; d < DAYS; d++) {
      const seller = (i) => { const k = p.fresh ? `${d}-${i}` : `${i}`; return { seller: `https://s${k}.example`, payTo: `wallet-${k}` }; };
      const buyer = (i, t) => (p.newBuyers ? `new-${d}-${i}` : `buyer-${(i * 7 + t + d) % p.buyers}`);
      const sold = [];
      for (let i = 0; i < p.sellers; i++) for (let s = 0; s < p.sales + (p.strangers || 0); s++) {
        const now = start + d * DAY + s * 1000, tx = `tx-${++n}`;
        sold.push(tx);
        if (!p.strangers && !p.owed) move(cost - price); // they pay the router, the router pays their seller
        const named = p.reuse ? Array.from({ length: p.sellers }, (_, j) => seller(j)) : [seller(i)];
        for (const w of named) await G.creditSettledSale({ run: { kind: "external", delivered: true, sellerPaid: true, seller: w.seller, paidTo: w.payTo, spentUsd: cost }, payer: p.strangers ? `stranger-${n % 50}` : buyer(i, s), paidUsd: price, listUsd: price, tx, now });
      }
      if (d < (p.saveUntil || 0)) continue;
      // Every seller answers nothing, at falling prices, until nothing more is absorbed.
      for (let i = 0; i < p.sellers; i++) for (const usd of [0.05, 0.02, 0.005, 0.001]) for (let t = 0; t < 3; t++) {
        const r = await G.absorbUselessAnswer({ ...seller(i), payer: buyer(i, t), usd, why: "empty", input: `${++n}`, now: start + d * DAY + (p.owed ? 60_000 : 2 * HOUR) });
        if (!r.absorbed) break; // delivered and charged: the sale it would have been, at best a loss
        taken += usd; move(usd);
      }
      if (p.owed) for (const tx of sold) await G.uncreditSale(tx, { now: start + d * DAY + 120_000 });
    }
    out[name] = { total: total / 1e6, best: best / 1e6, taken: Math.round(taken * 1e6) / 1e6 };
  }
  console.log(`RESULT ${JSON.stringify(out)}`);
  process.exit(0);
}

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const TMP = mkdtempSync(join(tmpdir(), "guarantee-cheater-"));
const play = (mode) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DELIVERY_GUARANTEE")));
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--play", mode], { env: { ...env, DELIVERY_GUARANTEE: "on", DELIVERY_GUARANTEE_FILE: join(TMP, "record.json") }, encoding: "utf8", maxBuffer: 1 << 26 });
  const line = /^RESULT (.*)$/m.exec(r.stdout || "");
  if (!line) throw new Error(`the ${mode} run did not finish: ${(r.stderr || r.stdout || "").slice(-600)}`);
  return JSON.parse(line[1]);
};
const usd = (v) => `${v < 0 ? "-" : ""}$${Math.abs(v).toFixed(3)}`;
const ruled = play("every rule");
for (const [name, r] of Object.entries(ruled)) ok(r.total <= 0 && r.best <= 0, `${name}: never ahead in ${DAYS} days (${usd(r.total)}, ${usd(r.taken)} absorbed)`);
ok(Object.values(ruled).some((r) => r.taken > 0.5), "control: the funds did pay out, so the plays reach them");
for (const [what, { wins }] of Object.entries(WITHOUT)) {
  const open = play(what);
  for (const name of wins) ok(open[name].total > 1, `control: without ${what} "${name}" comes out ahead (${usd(open[name].total)})`);
}
rmSync(TMP, { recursive: true, force: true });
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
