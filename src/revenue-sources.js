// Revenue by payment source: the one classification of a sales-ledger row into
// the source a reader of /revenue and /api/revenue sees it under. Pure (no
// store, no network): src/sales-ledger.js salesBySource feeds it grouped rows,
// and the page and the JSON both render what it returns, so the two can never
// name a sale differently.
//
// The sources, in the order they are shown:
//   x402        stablecoin payments over x402 (USDC, and USDG on Robinhood
//               Chain), split by chain
//   cashcat     CASHCAT on Robinhood Chain: the token amount the buyers paid
//               and its dollar value at the time of each sale (the route's
//               list price on that chain, booked as price_usd)
//   mpp         payments over MPP (Tempo and the other MPP methods), by network
//   card        card checkout reports and paid subscription invoices
//   credits     prepaid credits: SPENT is counted (rail "credits"); a pack
//               SOLD (rail "card-prepaid") is shown beside it and never added,
//               so a pack is counted once, when it is spent (src/paid-rails.js)
//   aws         sales through the AWS Marketplace listing: a count and dollars,
//               never a payment id or any buyer detail; shown only while the
//               AWS gate is offered or an AWS sale is on the books
//   marketplace sales through other marketplace listings (the private
//               "referral" rail and the "marketplace" rail), at what the
//               buyer paid, under the public name "marketplace"
//
// Every counted row (src/paid-rails.js COUNTED_RAILS) lands in exactly one
// source, so the breakdown's total is the public sales total
// (salesSummary's external revenueUsd) for the same window.
import { RAILS, GATED_RAILS, railKey, chainDisplayName } from "./rails.js";
import { NON_DOLLAR_ASSET_META } from "./non-dollar-assets.js";
import { isCountedRail } from "./paid-rails.js";
import { cashcatAcceptOn } from "./cashcat-accept.js";
import { awsMarketplaceOffered } from "./aws-marketplace-gate.js";

/** The rail a prepaid-credits pack purchase is booked on (never counted). */
export const PACK_RAIL = "card-prepaid";
/** The wires a payment over MPP is booked under (src/server.js, src/mpp-*.js). */
export const MPP_WIRES = Object.freeze(["mpp", "mpp-tempo", "mpp-stripe", "mpp-tempo-subscription"]);
/** The card wire of a paid subscription invoice (src/stripe-subscriptions.js). */
export const CARD_SUBSCRIPTION_WIRE = "stripe-subscription";

/** Source keys in display order, with the label the page shows for each. */
export const SALE_SOURCES = Object.freeze([
  Object.freeze({ key: "x402", label: "x402 stablecoins" }),
  Object.freeze({ key: "cashcat", label: "CASHCAT on Robinhood Chain" }),
  Object.freeze({ key: "mpp", label: "MPP" }),
  Object.freeze({ key: "card", label: "Card reports and subscriptions" }),
  Object.freeze({ key: "credits", label: "Prepaid credits" }),
  Object.freeze({ key: "aws", label: "AWS Marketplace" }),
  Object.freeze({ key: "marketplace", label: "Marketplace listings" }),
]);

export const CREDITS_NOTE = "Prepaid credits count once, when they are spent: a pack sold is shown beside them and is not added to the total.";
// CASHCAT is named (its row, its note, the explainer's clause) only while the
// CASHCAT accept is on or the ledger holds a CASHCAT sale: a breakdown that
// saw one remembers it for the explainer (sales are never removed).
let cashcatSalesSeen = false;
/** Whether the CASHCAT source is shown: the accept is on, or a CASHCAT sale is on the books. */
export function cashcatSourceShown({ accept = cashcatAcceptOn(), sales = 0 } = {}) {
  if (Number(sales) > 0) cashcatSalesSeen = true;
  return Boolean(accept) || Number(sales) > 0 || cashcatSalesSeen;
}
/** Test hook: forget a CASHCAT sale seen by an earlier breakdown. */
export function _forgetCashcatSalesForTest() { cashcatSalesSeen = false; }
// AWS Marketplace is named the same way: its row and the explainer's clauses
// show only while the AWS gate is offered (src/aws-marketplace-gate.js) or the
// ledger holds an AWS sale, remembered once seen.
let awsSalesSeen = false;
/** Whether the AWS Marketplace source is shown: the gate is offered, or an AWS sale is on the books. */
export function awsSourceShown({ offered = awsMarketplaceOffered(), sales = 0 } = {}) {
  if (Number(sales) > 0) awsSalesSeen = true;
  return Boolean(offered) || Number(sales) > 0 || awsSalesSeen;
}
/** Test hook: forget an AWS sale seen by an earlier breakdown. */
export function _forgetAwsSalesForTest() { awsSalesSeen = false; }
const CASHCAT_CLAUSE = " CASHCAT on Robinhood Chain (its token amount, with dollars at the time of each sale),";
const AWS_LIST_CLAUSE = ", AWS Marketplace and other marketplace listings.";
const AWS_SENTENCE = " AWS Marketplace sales are counted as a number of sales and dollars, with no buyer detail and no payment id.";
/** The /transparency#revenue-figures sentence on the breakdown (plain text, no markup). */
export function bySourceExplainer({ cashcat = cashcatSourceShown(), aws = awsSourceShown() } = {}) {
  let s = BY_SOURCE_EXPLAINER;
  if (!cashcat) s = s.replace(CASHCAT_CLAUSE, "");
  if (!aws) s = s.replace(AWS_LIST_CLAUSE, " and marketplace listings.").replace(AWS_SENTENCE, "");
  return s;
}
export const BY_SOURCE_EXPLAINER = "By payment source splits the same sales total by how each sale was paid: x402 stablecoins by chain, CASHCAT on Robinhood Chain (its token amount, with dollars at the time of each sale), MPP, card reports and subscriptions, prepaid credits, AWS Marketplace and other marketplace listings. Prepaid credits are counted once, when they are spent; a pack sold is shown beside them and never added. AWS Marketplace sales are counted as a number of sales and dollars, with no buyer detail and no payment id.";
export const SOURCES_NOTE ="Each sale is counted once, under one source, at the price its buyer paid; the total is the same sales total /api/sales reports for the window.";

const ALL_RAILS = [...RAILS, ...GATED_RAILS];
const RAIL_BY_CAIP = new Map(ALL_RAILS.map((r) => [String(r.caip2 || "").toLowerCase(), r]));
const RAIL_BY_KEY = new Map(ALL_RAILS.map((r) => [railKey(r), r]));

/** The chain key a recorded network names ("eip155:8453", "base",
 *  "robinhood (USDG)" -> "base" / "robinhood"); an unknown one passes through
 *  lowercased, an empty one is "unknown". Pure. */
export function chainKeyOfNetwork(network) {
  const s = String(network || "").trim().toLowerCase();
  if (!s) return "unknown";
  const byCaip = RAIL_BY_CAIP.get(s);
  if (byCaip) return railKey(byCaip);
  const bare = s.replace(/\s*\(.*\)\s*$/, "");
  return bare || "unknown";
}

/** The non-dollar token a row was paid in ({ symbol, decimals }), else null. */
export function nonDollarAssetOf(asset) {
  const a = String(asset || "").toLowerCase();
  if (!a) return null;
  if (NON_DOLLAR_ASSET_META[a]) return NON_DOLLAR_ASSET_META[a];
  return Object.values(NON_DOLLAR_ASSET_META).find((m) => m.symbol.toLowerCase() === a) || null;
}

/**
 * The source of one sales row: { source, part?, chain? }, or null for a row
 * no figure counts (proof of work, a trial, a heartbeat, an unknown rail).
 * A pack sold reads { source: "credits", part: "packs" } and is never counted.
 */
export function saleSourceOf({ rail, network, wire, asset } = {}) {
  const r = String(rail || "");
  if (r === PACK_RAIL) return { source: "credits", part: "packs" };
  if (!isCountedRail(r)) return null;
  if (r === "aws") return { source: "aws" };
  if (r === "referral" || r === "marketplace") return { source: "marketplace" };
  if (r === "credits") return { source: "credits", part: "spent" };
  if (r === "card") return { source: "card", part: wire === CARD_SUBSCRIPTION_WIRE ? "subscriptions" : "reports" };
  // rail "usdc": every on-chain or MPP payment.
  if (MPP_WIRES.includes(String(wire || ""))) return { source: "mpp", chain: chainKeyOfNetwork(network) };
  if (nonDollarAssetOf(asset)) return { source: "cashcat", chain: chainKeyOfNetwork(network) };
  return { source: "x402", chain: chainKeyOfNetwork(network) };
}

// Money is added as integer nano-dollars (the ledger's own rule, so a total
// does not depend on the order its rows are added in), then shown at four
// decimals, half up, as salesSummary shows its total.
const NANO_PER_USD = 1e9;
export function nanoToUsd4(nano) {
  const unit = NANO_PER_USD / 1e4;
  let q = Math.floor(Number(nano || 0) / unit);
  if ((Number(nano || 0) - q * unit) * 2 >= unit) q += 1;
  return q / 1e4;
}

/** Base units (a decimal string or bigint) as a whole-token decimal string. */
export function tokenUnitsToDecimal(units, decimals) {
  let v;
  try { v = BigInt(units); } catch { return "0"; }
  const d = Math.max(0, Math.floor(Number(decimals) || 0));
  if (d === 0) return v.toString();
  const s = v.toString().padStart(d + 1, "0");
  const whole = s.slice(0, s.length - d), frac = s.slice(s.length - d).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

const chainName = (key) => (key === "unknown" ? "Unknown" : key === "stripe" ? "Card" : chainDisplayName(key));
const chainAsset = (key) => RAIL_BY_KEY.get(key)?.asset || null;

/**
 * One window's breakdown from grouped ledger rows.
 *   groups: [{ rail, network, wire, asset, n, nano }] (external rows only)
 *   tokens: [{ asset, units }] (external CASHCAT rows' token_amount, base units)
 * Returns { sales, usd, sources: [...], note, creditsNote }: `sales` and `usd`
 * add every counted source, never a pack sold.
 */
export function buildSourceBreakdown(groups = [], tokens = [], { cashcatAccept = cashcatAcceptOn(), awsOffered = awsMarketplaceOffered() } = {}) {
  const acc = new Map(SALE_SOURCES.map((s) => [s.key, { sales: 0, nano: 0, chains: new Map(), parts: new Map() }]));
  let totalSales = 0, totalNano = 0;
  for (const g of Array.isArray(groups) ? groups : []) {
    const src = saleSourceOf(g);
    if (!src) continue;
    const n = Number(g.n) || 0, nano = Number(g.nano) || 0;
    const a = acc.get(src.source);
    if (src.part) {
      const p = a.parts.get(src.part) || { sales: 0, nano: 0 };
      p.sales += n; p.nano += nano; a.parts.set(src.part, p);
    }
    if (src.part === "packs") continue; // shown, never counted
    a.sales += n; a.nano += nano;
    totalSales += n; totalNano += nano;
    if (src.chain) {
      const c = a.chains.get(src.chain) || { sales: 0, nano: 0 };
      c.sales += n; c.nano += nano; a.chains.set(src.chain, c);
    }
  }
  const part = (a, k) => { const p = a.parts.get(k) || { sales: 0, nano: 0 }; return { sales: p.sales, usd: nanoToUsd4(p.nano) }; };
  const chains = (a) => [...a.chains.entries()]
    .sort(([ka, x], [kb, y]) => y.nano - x.nano || y.sales - x.sales || (ka < kb ? -1 : ka > kb ? 1 : 0))
    .map(([key, c]) => ({ chain: key, name: chainName(key), ...(chainAsset(key) ? { asset: chainAsset(key) } : {}), sales: c.sales, usd: nanoToUsd4(c.nano) }));
  const showCashcat = cashcatSourceShown({ accept: cashcatAccept, sales: acc.get("cashcat").sales });
  const showAws = awsSourceShown({ offered: awsOffered, sales: acc.get("aws").sales });
  const sources = SALE_SOURCES.filter(({ key }) => (key !== "cashcat" || showCashcat) && (key !== "aws" || showAws)).map(({ key, label }) => {
    const a = acc.get(key);
    const line = { source: key, label, sales: a.sales, usd: nanoToUsd4(a.nano) };
    if (key === "x402") line.byChain = chains(a);
    if (key === "mpp") line.byNetwork = chains(a);
    if (key === "card") { line.reports = part(a, "reports"); line.subscriptions = part(a, "subscriptions"); }
    if (key === "credits") { line.spent = part(a, "spent"); line.packsSold = part(a, "packs"); line.counted = "spent"; }
    if (key === "cashcat") {
      const meta = Object.values(NON_DOLLAR_ASSET_META)[0];
      let units = 0n;
      for (const t of Array.isArray(tokens) ? tokens : []) {
        if (!nonDollarAssetOf(t?.asset) || !/^[0-9]{1,78}$/.test(String(t?.units ?? ""))) continue;
        units += BigInt(t.units);
      }
      line.token = meta.symbol;
      line.tokenAmount = tokenUnitsToDecimal(units, meta.decimals);
      line.usdBasis = "at sale";
    }
    return line;
  });
  return { sales: totalSales, usd: nanoToUsd4(totalNano), sources, note: SOURCES_NOTE, creditsNote: CREDITS_NOTE };
}
