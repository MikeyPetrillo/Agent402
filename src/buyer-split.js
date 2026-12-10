// The buyer split: who our x402 settled sales came from over a window (30 days
// by default, the window outside explorers show). Operator only
// (/__operator/buyer-split.json); no public surface reads it.
//
//   ours       sales our own wallets made (the ledger's internal mark, or a
//              payer on the internal wallet lists, src/payer-origin.js rules)
//   single     outside payers with exactly one sale in the window
//   repeat     outside payers with two or more, and their sales per payer
//   perTool    per slug: outside buyers and sales, and the 7-day return: of
//              the outside buyers whose first sale of that tool in the window
//              was at least 7 days before its end, how many bought the same
//              tool again within 7 days of that first sale
//
// Counts only: no address, amount or transaction leaves this module. A sale
// whose payer the server could not see is counted apart (it names no buyer).
// When the internal wallet lists cannot be read the caller refuses the split
// (payer-origin's ourPayers returns null), so no sale of ours is read as
// outside.

import { partialFields } from "./partial-answer.js";

export const RETURN_WINDOW_MS = 7 * 86_400_000;
export const PER_TOOL_MAX = 50;

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const round2 = (n) => Math.round(n * 100) / 100;

/**
 * @param {Array<{ts:number, payer:string|null, internal:number|boolean, slug:string}>} rows
 * @param {Set<string>} ours payers that are ours
 * @param {{days:number, fromMs:number, toMs:number}} window
 */
export function buyerSplitReport(rows, ours, window, opts = {}) {
  const gen = buyerSplitSteps(rows, ours, window, opts);
  let r = gen.next();
  while (!r.done) r = gen.next();
  return r.value;
}

/** The same report, its pass over the rows spread across event-loop turns
 *  (a turn ends after SLICE_MS), so a 90-day window never holds the loop. */
export async function buyerSplitReportAsync(rows, ours, window, opts = {}) {
  const gen = buyerSplitSteps(rows, ours, window, opts);
  let start = performance.now();
  let r = gen.next();
  while (!r.done) {
    if (performance.now() - start >= SLICE_MS) { await new Promise((ok) => setImmediate(ok)); start = performance.now(); }
    r = gen.next();
  }
  return r.value;
}
const SLICE_MS = 8;
const ROWS_PER_STEP = 2000;

function* buyerSplitSteps(rows, ours, window, { perToolMax = PER_TOOL_MAX } = {}) {
  const oursBuyers = new Set();
  let oursSales = 0, withoutPayer = 0;
  const perPayer = new Map(); // outside payer -> sales
  const perTool = new Map(); // slug -> { sales, payers: Map(payer -> [ts...]) }
  let n = 0;
  for (const r of rows || []) {
    if (++n % ROWS_PER_STEP === 0) yield;
    const ts = Number(r.ts);
    if (!(ts >= window.fromMs && ts < window.toMs)) continue;
    const payer = typeof r.payer === "string" && r.payer ? r.payer : null;
    const marked = Number(r.internal) === 1 || r.internal === true;
    if (marked || (payer !== null && ours.has(payer))) {
      oursSales++;
      if (payer) oursBuyers.add(payer);
      continue;
    }
    const slug = typeof r.slug === "string" && r.slug ? r.slug : "unknown";
    let t = perTool.get(slug);
    if (!t) perTool.set(slug, (t = { sales: 0, payers: new Map() }));
    t.sales++;
    if (!payer) { withoutPayer++; continue; }
    perPayer.set(payer, (perPayer.get(payer) || 0) + 1);
    const list = t.payers.get(payer);
    if (list) list.push(ts); else t.payers.set(payer, [ts]);
  }
  const counts = [...perPayer.values()];
  const singles = counts.filter((n) => n === 1);
  const repeats = counts.filter((n) => n >= 2);
  const eligibleBy = window.toMs - RETURN_WINDOW_MS;
  const tools = [];
  for (const [slug, t] of perTool) {
    yield;
    let eligible = 0, returned = 0;
    for (const list of t.payers.values()) {
      list.sort((a, b) => a - b);
      const first = list[0];
      if (first > eligibleBy) continue;
      eligible++;
      if (list.length > 1 && list[1] - first <= RETURN_WINDOW_MS) returned++;
    }
    tools.push({
      slug,
      outsideBuyers: t.payers.size,
      outsideSales: t.sales,
      returnEligibleBuyers: eligible,
      returnedWithin7Days: returned,
      returnRate7d: eligible ? round2(returned / eligible) : null,
    });
  }
  tools.sort((a, b) => b.outsideBuyers - a.outsideBuyers || b.outsideSales - a.outsideSales || a.slug.localeCompare(b.slug));
  return {
    window: { days: window.days, from: new Date(window.fromMs).toISOString(), to: new Date(window.toMs).toISOString() },
    rails: "x402",
    ours: { sales: oursSales, buyers: oursBuyers.size },
    outside: {
      buyers: perPayer.size,
      sales: counts.reduce((a, b) => a + b, 0) + withoutPayer,
      salesWithoutPayer: withoutPayer,
      singleCall: { buyers: singles.length, sales: singles.length },
      repeat: {
        buyers: repeats.length,
        sales: repeats.reduce((a, b) => a + b, 0),
        salesPerBuyerMedian: median(repeats),
        salesPerBuyerMean: repeats.length ? round2(repeats.reduce((a, b) => a + b, 0) / repeats.length) : null,
      },
    },
    perTool: tools.slice(0, perToolMax),
    perToolList: partialFields(tools.length, Math.min(tools.length, perToolMax)),
    returnRule: "Of the outside buyers whose first sale of a tool in the window was at least 7 days before its end, the share that bought the same tool again within 7 days of that first sale.",
  };
}
