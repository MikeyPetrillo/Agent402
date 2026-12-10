// Our x402 settled sales split by who paid: our own wallets or outside ones.
// Operator only (scripts/sales-by-payer-origin.js and
// /__operator/sales-by-payer-origin.json); no public surface reads it.
//
// A sale is OURS on positive provenance only, never on a pattern: the ledger
// marked it internal when it was written (a signed heartbeat token, a
// synthetic call, a payer on the internal wallet lists), or its payer is one
// of our wallets by src/own-wallets.js (the per-rail payTo and spending
// addresses from the environment, and the internal wallet sets
// src/revenue-live.js holds: treasury, spending wallets, burners, test
// buyers). Every other sale is OUTSIDE, whatever else its wallet bought; a
// sale whose payer the server could not see is outside and counted apart,
// since it names no buyer. When the wallet lists cannot be read the split is
// refused rather than guessed, so no sale of ours is ever read as outside.
//
// Counts only: sales and distinct buyers per UTC day and for the window. No
// amount, no address leaves this module.
import { oneSaleScopeSql } from "./sale-repeats.js";

/** The wires an x402 settlement is booked under (src/server.js x402WireOf):
 *  the plain exact wire, Circle Gateway batched and the batch-settlement
 *  channel. A row from before the wire column has none and is read as x402
 *  unless it settled on Tempo (an MPP push). */
export const X402_SALE_WIRES = Object.freeze(["x402", "gateway-batched", "x402-batch"]);
export const MAX_DAYS = 90;
const DAY_MS = 86_400_000;

/** SQL (SQLite and Postgres alike) for the x402 settled sales in [$from, $to):
 *  ts, payer and the ledger's internal mark, each Solana settlement once
 *  (src/sale-repeats.js). `ph(i)` writes the i-th placeholder; `slug` adds
 *  the sale's slug (the buyer split, src/buyer-split.js). */
export function x402SalesSql(table = "sales", ph = () => "?", { slug = false, idRange = false } = {}) {
  const wires = X402_SALE_WIRES.map((w) => `'${w}'`).join(", ");
  const once = `NOT EXISTS (SELECT 1 FROM ${table} f WHERE f.tx = s.tx AND f.id < s.id AND ${oneSaleScopeSql("f")})`;
  // idRange (SQLite only): one page of row ids, kept on the rowid range (NOT
  // INDEXED), as the ledger's window pages are; an index would walk the whole
  // window once per page.
  return `SELECT s.ts, s.payer, s.internal${slug ? ", s.slug" : ""} FROM ${table} s${idRange ? " NOT INDEXED" : ""}
    WHERE s.rail = 'usdc' AND s.ts >= ${ph(1)} AND s.ts < ${ph(2)}
      AND (s.wire IN (${wires}) OR (s.wire IS NULL AND (s.network IS NULL OR s.network NOT LIKE 'tempo%')))
      AND (NOT (${oneSaleScopeSql("s")}) OR ${once})${idRange ? `
      AND s.id >= ${ph(3)} AND s.id < ${ph(4)}` : ""}
    ORDER BY s.ts`;
}

/** The window a request names: `days` back from `now` (1 to MAX_DAYS, default 7). */
export function windowOf({ days = 7, now = Date.now() } = {}) {
  const n = Math.floor(Number(days));
  if (!Number.isFinite(n) || n < 1 || n > MAX_DAYS) {
    throw Object.assign(new Error(`days must be a whole number from 1 to ${MAX_DAYS}`), { statusCode: 400 });
  }
  const toMs = Math.floor(Number(now));
  return { days: n, fromMs: toMs - n * DAY_MS, toMs };
}

/**
 * Which distinct payers are ours. `match(addr)` answers true, false, or null
 * when the wallet lists cannot be read (src/own-wallets.js ownWalletMatch);
 * a null anywhere refuses the split.
 * @returns {Promise<Set<string>|null>} the payers that are ours, or null
 */
export async function ourPayers(payers, match) {
  const ours = new Set();
  for (const p of new Set(payers)) {
    if (!p) continue;
    const m = await match(p);
    if (m === null || m === undefined) return null;
    if (m === true) ours.add(p);
  }
  return ours;
}

const dayOf = (ts) => new Date(Number(ts)).toISOString().slice(0, 10);
const bucket = () => ({ sales: 0, buyers: new Set(), unattributed: 0 });
const shown = (b) => ({ sales: b.sales, buyers: b.buyers.size, ...(b.unattributed ? { salesWithoutPayer: b.unattributed } : {}) });

/**
 * The split itself.
 * @param {Array<{ts:number, payer:string|null, internal:number|boolean}>} rows  x402SalesSql rows
 * @param {Set<string>} ours  payers that are ours (ourPayers)
 * @param {{days:number, fromMs:number, toMs:number}} window
 */
export function splitSalesByOrigin(rows, ours, window) {
  const total = { ours: bucket(), outside: bucket() };
  const days = new Map();
  let markedOurs = 0, walletOurs = 0;
  for (const r of rows || []) {
    const ts = Number(r.ts);
    if (!(ts >= window.fromMs && ts < window.toMs)) continue;
    const payer = typeof r.payer === "string" && r.payer ? r.payer : null;
    const marked = Number(r.internal) === 1 || r.internal === true;
    const isOurs = marked || (payer !== null && ours.has(payer));
    if (isOurs) { if (marked) markedOurs++; else walletOurs++; }
    const side = isOurs ? "ours" : "outside";
    const d = dayOf(ts);
    if (!days.has(d)) days.set(d, { ours: bucket(), outside: bucket() });
    for (const b of [total[side], days.get(d)[side]]) {
      b.sales++;
      if (payer) b.buyers.add(payer); else b.unattributed++;
    }
  }
  return {
    window: { days: window.days, from: new Date(window.fromMs).toISOString(), to: new Date(window.toMs).toISOString() },
    rails: "x402",
    ours: { ...shown(total.ours), markedInLedger: markedOurs, byWalletList: walletOurs },
    outside: shown(total.outside),
    daily: [...days.keys()].sort().map((d) => ({ day: d, ours: shown(days.get(d).ours), outside: shown(days.get(d).outside) })),
  };
}
