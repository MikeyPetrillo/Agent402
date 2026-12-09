// The amount a refund repays: what the buyer's payment actually settled, read
// from the sale the payment booked (src/sales-ledger.js price_usd: the amount
// signed on an EVM rail, a chain's premium and floor applied, a returning
// wallet's discount taken; src/paid-price.js), not the debt's booked price.
//
// The operator's refund list (GET /__operator/refunds.json) carries it on each
// row as `saleSettledUsd`, and scripts/refund-run.js repays it, held to the
// same caps and proven on chain for at least that amount before anything is
// sent. A row it cannot be read for carries null, and the run repays the
// debt's booked price and says so in its plan.
//
// Read only when the sale is unambiguously the debt's payment: the row's
// evidence is the settle transaction itself (no part suffix, no fallback key),
// exactly one public sale is booked under it, for the same route and the same
// payer (an EVM address compared without case, every other address exactly).
// Never for a debt that is a PART of its charge (the large crawl's rows split
// one settlement into two debts), and never on the Lightning rail (the server
// repays a Lightning debt at the amount it decides).
//
// An unread-share route (funding-screener, onchain-sql) books the pages a
// payment paid for and the run never read as a second debt, `<tx>#unread`,
// and lowers the settlement's own row by it. That row's settled amount is the
// sale less every unread row of the same settlement that is not void, read
// through `unreadUsdOf(tx)`; without that read (or when it fails) it is null,
// so the run repays the booked share and never the whole charge twice.
//
// chargeSettledUsdFor is the whole sale behind any row, a part included: the
// refund run scales a CASHCAT payment's units to the row's share of it.
import { CRAWL_LARGE_SLUG, isUnreadShareSlug, CRAWL_UNREAD_SUFFIX, CRAWL_REMAINDER_SUFFIX } from "./tools/crawl-large-price.js";

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const EVM_TX = /^0x[0-9a-fA-F]{64}$/;

function samePayer(a, b) {
  const x = typeof a === "string" ? a.trim() : "";
  const y = typeof b === "string" ? b.trim() : "";
  if (!x || !y) return false;
  if (EVM_ADDRESS.test(x) && EVM_ADDRESS.test(y)) return x.toLowerCase() === y.toLowerCase();
  return x === y;
}

/**
 * The USD the debt's payment settled, from its sale, or null. `salesByTx(tx)`
 * returns the public sales booked under a settle transaction (as stored).
 * Pure apart from that read; never throws.
 */
export function saleSettledUsdFor(row, salesByTx, { unreadUsdOf = null } = {}) {
  try {
    if (!row || typeof salesByTx !== "function") return null;
    const evidence = typeof row.evidence === "string" ? row.evidence.trim() : "";
    if (!evidence || evidence.includes("#") || evidence.includes("|")) return null;
    if (row.slug === CRAWL_LARGE_SLUG) return null;
    const usd = saleUsdOf(row, evidence, salesByTx);
    if (usd === null || !isUnreadShareSlug(row.slug)) return usd;
    if (typeof unreadUsdOf !== "function") return null;
    const unread = Number(unreadUsdOf(evidence));
    if (!Number.isFinite(unread) || unread < 0) return null;
    const rest = Math.round((usd - unread) * 1e6) / 1e6;
    return rest > 0 ? rest : null;
  } catch { return null; }
}

/**
 * The whole sale behind a row, a part of its charge included (`<tx>#unread`,
 * `<tx>#undelivered`), by the same rules, or null. Never throws.
 */
export function chargeSettledUsdFor(row, salesByTx) {
  try {
    if (!row || typeof salesByTx !== "function") return null;
    let evidence = typeof row.evidence === "string" ? row.evidence.trim() : "";
    for (const suffix of [CRAWL_UNREAD_SUFFIX, CRAWL_REMAINDER_SUFFIX]) if (evidence.endsWith(suffix)) evidence = evidence.slice(0, -suffix.length);
    if (!evidence || evidence.includes("#") || evidence.includes("|")) return null;
    return saleUsdOf(row, evidence, salesByTx);
  } catch { return null; }
}

function saleUsdOf(row, evidence, salesByTx) {
  if (String(row.network || "").trim().toLowerCase() === "lightning") return null;
  // An EVM hash is hex: the ledger keys it in lowercase, a sale keeps the
  // receipt's spelling, so both spellings are read (one sale either way).
  const spellings = EVM_TX.test(evidence) ? [...new Set([evidence, evidence.toLowerCase()])] : [evidence];
  const byId = new Map();
  for (const tx of spellings) for (const s of salesByTx(tx) || []) if (s && s.id != null) byId.set(s.id, s);
  if (byId.size !== 1) return null;
  const sale = [...byId.values()][0];
  if (sale.slug !== row.slug || !samePayer(sale.payer, row.payer)) return null;
  const usd = Number(sale.priceUsd);
  return Number.isFinite(usd) && usd > 0 ? Math.round(usd * 1e6) / 1e6 : null;
}
