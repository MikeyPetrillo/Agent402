// scripts/test-steady-buyers.js
// Steady outside buyers (src/sales-ledger.js steadyExternalPayers, served
// operator-only on /__operator/steady-buyers.json): outside wallets that paid
// on at least two distinct days in each of the last two weeks, in all and by
// rail, and the routes those wallets paid (byRoute). Offline, on the suite's
// own ledger. Controls: a wallet with two days
// in one week only, one day a week, our own wallet, an internal sale and the
// free tier never count.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { randomBytes } from "node:crypto";
import { serverSource } from "./lib/server-source.js";

const L = await import("../src/sales-ledger.js");
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

const day = 86_400_000;
const now = Math.floor(Date.now() / day) * day + 12 * 3_600_000; // noon UTC today
const realNow = Date.now;
const tag = randomBytes(2).toString("hex");
const evm = (n) => "0x" + tag + String(n).repeat(36).slice(0, 36);
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const base58 = (buf) => { let n = BigInt("0x" + buf.toString("hex")), out = ""; while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; } return out; };
const SOL = base58(Buffer.concat([Buffer.from([7]), randomBytes(31)]));
const sale = (payer, daysAgo, { network = "eip155:8453", rail = "usdc", internal = false, slug = "hash" } = {}) => {
  Date.now = () => now - daysAgo * day;
  try {
    L.recordSale({ slug, priceUsd: 0.001, rail, network, payer, tx: rail === "pow" ? null : "0x" + randomBytes(32).toString("hex"), synthetic: internal, wire: "x402" });
  } finally { Date.now = realNow; }
};

const before = L.steadyExternalPayers({ now });
const STEADY_BASE = evm(1), STEADY_SOL = SOL, ONE_WEEK = evm(2), ONE_DAY_EACH = evm(3), POW = evm(4), INTERNAL = evm(5), MIXED = evm(6);
for (const d of [1, 3, 8, 10]) sale(STEADY_BASE, d);                                        // 2 days in each week, Base
for (const d of [2, 4, 9, 12]) sale(STEADY_SOL, d, { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }); // the same on Solana
for (const d of [1, 2, 3]) sale(ONE_WEEK, d);                                               // the latest week only
for (const d of [2, 9]) sale(ONE_DAY_EACH, d);                                              // one day a week
for (const d of [1, 3, 8, 10]) sale(POW, d, { rail: "pow" });                               // the free tier
for (const d of [1, 3, 8, 10]) sale(INTERNAL, d, { internal: true });                       // our own probes
// The CI burner (a public address in src/revenue-live.js) paying as if from outside: still ours.
const BURNER = "0x902dcf34e53695bdea2ffb354b1a2e58bd598256";
for (const d of [1, 3, 8, 10]) sale(BURNER, d);
// Two days a week in all, but split across rails: steady in all, on no single rail.
sale(MIXED, 1); sale(MIXED, 3, { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }); sale(MIXED, 8); sale(MIXED, 10, { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" });
// Routes: the Base wallet also polls a perp route on two days; the Solana
// wallet buys it once. Controls: wallets that are not steady (one week only,
// one day a week), the free tier, our own probes and the burner pay their own
// routes, which byRoute never lists.
const PERP = `perp-funding-${tag}`, NOT_STEADY = `not-steady-${tag}`, OURS = `ours-${tag}`;
sale(STEADY_BASE, 1, { slug: PERP }); sale(STEADY_BASE, 8, { slug: PERP });
sale(STEADY_SOL, 4, { slug: PERP, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" });
sale(ONE_WEEK, 2, { slug: NOT_STEADY }); sale(ONE_DAY_EACH, 9, { slug: NOT_STEADY });
sale(POW, 1, { rail: "pow", slug: OURS }); sale(INTERNAL, 1, { internal: true, slug: OURS }); sale(BURNER, 1, { slug: OURS });
await L.salesLedgerFlush();

const after = L.steadyExternalPayers({ now });
ok(after.steadyPayers - before.steadyPayers === 3, `three steady outside wallets: one on Base, one on Solana, one across both (got ${after.steadyPayers - before.steadyPayers})`);
const railDelta = (k) => (after.byRail[k] || 0) - (before.byRail[k] || 0);
const baseKey = Object.keys(after.byRail).find((k) => /base/i.test(k));
const solKey = Object.keys(after.byRail).find((k) => k === "solana");
ok(baseKey && railDelta(baseKey) === 1 && solKey && railDelta(solKey) === 1, `by rail: one on Base and one on Solana; the split wallet is steady on neither (${JSON.stringify(after.byRail)})`);
ok(after.weeks === 2 && after.minDaysPerWeek === 2, "defaults: two weeks, two days a week");
const async = await L.steadyExternalPayersAsync({ now });
ok(JSON.stringify(async) === JSON.stringify(after), "the spread read answers the same");
const routeOf = (r, slug) => (r.byRoute || []).find((x) => x.slug === slug);
const perp = routeOf(after, PERP);
ok(perp && perp.steadyPayers === 2 && perp.calls === 3, `byRoute: the perp route paid by two steady wallets in three calls (${JSON.stringify(perp)})`);
const hashBefore = routeOf(before, "hash") || { steadyPayers: 0, calls: 0 }, hashAfter = routeOf(after, "hash");
ok(hashAfter && hashAfter.steadyPayers - hashBefore.steadyPayers === 3 && hashAfter.calls - hashBefore.calls === 12, `byRoute: hash paid by the three steady wallets in twelve calls (${JSON.stringify(hashAfter)})`);
ok(!routeOf(after, NOT_STEADY) && !routeOf(after, OURS), "control: routes only wallets that are not steady, the free tier, our own probes and the burner paid are not listed");
ok(Array.isArray(after.byRoute) && after.byRoute.every((r) => Object.keys(r).join() === "slug,steadyPayers,calls" && r.steadyPayers > 0 && r.calls >= r.steadyPayers), "byRoute rows carry the slug and two counts, nothing else");
const text = JSON.stringify(after);
ok(![STEADY_BASE, STEADY_SOL, MIXED, BURNER].some((a) => text.toLowerCase().includes(a.toLowerCase())), "no wallet address anywhere in the answer");
ok(after.byRoute.every((r, i, a) => i === 0 || a[i - 1].steadyPayers > r.steadyPayers || (a[i - 1].steadyPayers === r.steadyPayers && a[i - 1].calls >= r.calls)), "byRoute is ordered by wallets, then calls");
const looseRoutes = L.steadyExternalPayers({ now, minDays: 1 });
ok(routeOf(looseRoutes, NOT_STEADY)?.steadyPayers === 1, "control: at one day a week the one-day-a-week wallet is steady, so its route is listed");
const loose = L.steadyExternalPayers({ now, minDays: 1 });
ok(loose.steadyPayers - before.steadyPayers >= 4, "control: at one day a week, the one-day-a-week wallet counts too");
const odd = L.steadyExternalPayers({ now, weeks: { a: 1 }, minDays: "x" });
ok(odd.weeks === 2 && odd.minDaysPerWeek === 2, "unreadable query values fall back to the defaults");

// The route is operator only: registered on the app behind operatorAuthed.
const src = serverSource();
const at = src.indexOf('app.get("/__operator/steady-buyers.json"');
ok(at > 0 && /if \(!operatorAuthed\(req\)\) return operatorNotFound\(req, res\);/.test(src.slice(at, at + 300)) && /private, no-store/.test(src.slice(at, at + 400)), "served only to the operator, never cached");
ok((src.match(/steadyExternalPayersAsync/g) || []).length === 2 && (src.match(/steady-buyers/g) || []).length === 1, "no other surface reads it (the import and the operator route only)");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
