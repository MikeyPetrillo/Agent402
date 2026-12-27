// Revenue by payment source: the one classification of a sales-ledger row into
// the source the operator view (/__operator/revenue-by-source.json) reads it
// under. Pure (no store, no network): src/sales-ledger.js salesBySource feeds
// it grouped rows. No public surface carries the breakdown: /api/revenue and
// /transparency show only the totals it adds up to, and /revenue reads one
// piece of it, Robinhood Chain's CASHCAT sales (sales and dollars at sale,
// never a token amount; publicChainAssetSplit), under that chain's row.
//
// The sources, in the order they are shown:
//   x402        payments over x402, split by chain. A chain that takes more
//               than one asset (Robinhood Chain: USDG, and CASHCAT while it is
//               accepted or has sales) carries per-asset sub-rows (`byAsset`)
//               that add up to the chain row; a chain with a single asset
//               carries none. A non-dollar token's sub-row (any entry of
//               src/non-dollar-assets.js NON_DOLLAR_ASSET_META) shows the
//               token amount the buyers paid, in whole tokens, and its dollar
//               value at the time of each sale (price_usd as booked)
//   mpp         payments over MPP (Tempo and the other MPP methods), by network
//   card        card checkout reports and paid subscription invoices
//   seller-ads  seller ads sold (slug seller-ad), paid by card or in USDC: both
//               are booked on rail "card" (src/server.js, the ads' recordSale).
//               Refunds, the net and free ads are put beside the line from the
//               ads' own records (src/seller-ad-income.js). Shown only while ads
//               are switched on, a record is held or one was sold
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
import { RAILS, GATED_RAILS, RETIRED_RAILS, railKey, chainDisplayName } from "./rails.js";
import { NON_DOLLAR_ASSET_META } from "./non-dollar-assets.js";
import { isCountedRail } from "./paid-rails.js";
import { cashcatAcceptOn } from "./cashcat-accept.js";
import { awsMarketplaceOffered } from "./aws-marketplace-gate.js";
import { sellerAdTextsServed } from "./sponsored-switch.js";

/** The rail a prepaid-credits pack purchase is booked on (never counted). */
export const PACK_RAIL = "card-prepaid";
/** The rail a pack bought from a wallet is booked on (src/credits-purchase.js): shown with the packs sold, never counted. */
export const WALLET_PACK_RAIL = "wallet-prepaid";
/** The wires a payment over MPP is booked under (src/server.js, src/mpp-*.js). */
export const MPP_WIRES = Object.freeze(["mpp", "mpp-tempo", "mpp-stripe", "mpp-lightning", "mpp-tempo-subscription", "mpp-session"]);
/** The card wire of a paid subscription invoice (src/stripe-subscriptions.js). */
export const CARD_SUBSCRIPTION_WIRE = "stripe-subscription";

/** The ledger slug of a seller ad sold (src/seller-ads.js SELLER_AD_SLUG). */
export const SELLER_AD_SALE_SLUG = "seller-ad";

/** Source keys in display order, with the label the operator view shows for each. */
export const SALE_SOURCES = Object.freeze([
  Object.freeze({ key: "x402", label: "x402 payments" }),
  Object.freeze({ key: "mpp", label: "MPP" }),
  Object.freeze({ key: "card", label: "Card reports and subscriptions" }),
  Object.freeze({ key: "seller-ads", label: "Seller ads" }),
  Object.freeze({ key: "credits", label: "Prepaid credits" }),
  Object.freeze({ key: "aws", label: "AWS Marketplace" }),
  Object.freeze({ key: "marketplace", label: "Marketplace listings" }),
]);

export const CREDITS_NOTE = "Prepaid credits count once, when they are spent: a pack sold is shown beside them and is not added to the total.";
// A non-dollar token (CASHCAT) has a sub-row under its chain only while its
// accept is on or the ledger holds a sale in it: a breakdown that saw one
// remembers it (sales are never removed). Keyed by the token's address.
const nonDollarSalesSeen = new Set();
/** The accept switch of each non-dollar token, by lowercased address. A new
 *  token adds its switch here; one with none reads as not accepted. */
export function nonDollarAcceptDefaults() {
  const out = {};
  for (const [addr, m] of Object.entries(NON_DOLLAR_ASSET_META)) out[addr] = m.symbol === "CASHCAT" ? cashcatAcceptOn() : false;
  return out;
}
/** Whether a non-dollar token's sub-row is shown: its accept is on, or a sale in it is on the books. */
export function nonDollarAssetShown(address, { accept = false, sales = 0 } = {}) {
  const a = String(address || "").toLowerCase();
  if (Number(sales) > 0) nonDollarSalesSeen.add(a);
  return Boolean(accept) || Number(sales) > 0 || nonDollarSalesSeen.has(a);
}
/** Test hook: forget the non-dollar sales seen by an earlier breakdown. */
export function _forgetNonDollarSalesForTest() { nonDollarSalesSeen.clear(); }
// AWS Marketplace is named the same way: its row shows only while the AWS gate is offered (src/aws-marketplace-gate.js) or the
// ledger holds an AWS sale, remembered once seen.
let awsSalesSeen = false;
/** Whether the AWS Marketplace source is shown: the gate is offered, or an AWS sale is on the books. */
export function awsSourceShown({ offered = awsMarketplaceOffered(), sales = 0 } = {}) {
  if (Number(sales) > 0) awsSalesSeen = true;
  return Boolean(offered) || Number(sales) > 0 || awsSalesSeen;
}
/** Test hook: forget an AWS sale seen by an earlier breakdown. */
export function _forgetAwsSalesForTest() { awsSalesSeen = false; }
export const SOURCES_NOTE = "Each sale is counted once, under one source, at the price its buyer paid; the total is the same sales total /api/sales reports for the window.";

// Retired rails stay here so a past sale on one still maps to its chain.
const ALL_RAILS = [...RAILS, ...GATED_RAILS, ...RETIRED_RAILS];
const RAIL_BY_CAIP = new Map(ALL_RAILS.map((r) => [String(r.caip2 || "").toLowerCase(), r]));
const RAIL_BY_KEY = new Map(ALL_RAILS.map((r) => [railKey(r), r]));

/** The chain key a recorded network names ("eip155:8453", "base",
 *  "robinhood (USDG)" -> "base" / "robinhood"); an unknown one passes through
 *  lowercased, an empty one is "unknown". Pure. */
export function chainKeyOfNetwork(network) {
  const s = String(network || "").slice(0, 200).trim().toLowerCase();
  if (!s) return "unknown";
  const byCaip = RAIL_BY_CAIP.get(s);
  if (byCaip) return railKey(byCaip);
  const bare = s.replace(/\s*\(.*\)\s*$/, "");
  return bare || "unknown";
}

/** The lowercased address of the non-dollar token a row was paid in (read by
 *  address or by symbol), else null. */
export function nonDollarAddressOf(asset) {
  const a = String(asset || "").toLowerCase();
  if (!a) return null;
  if (NON_DOLLAR_ASSET_META[a]) return a;
  return Object.keys(NON_DOLLAR_ASSET_META).find((k) => NON_DOLLAR_ASSET_META[k].symbol.toLowerCase() === a) || null;
}
/** The non-dollar token a row was paid in ({ symbol, decimals, network }), else null. */
export function nonDollarAssetOf(asset) {
  const a = nonDollarAddressOf(asset);
  return a ? NON_DOLLAR_ASSET_META[a] : null;
}

/**
 * The source of one sales row: { source, part?, chain?, token? }, or null for a row
 * no figure counts (proof of work, a trial, a heartbeat, an unknown rail).
 * A pack sold reads { source: "credits", part: "packs" } and is never counted.
 */
export function saleSourceOf({ rail, network, wire, asset, ad } = {}) {
  const r = String(rail || "");
  if (r === PACK_RAIL || r === WALLET_PACK_RAIL) return { source: "credits", part: "packs" };
  if (!isCountedRail(r)) return null;
  if (ad) return { source: "seller-ads" };
  if (r === "aws") return { source: "aws" };
  if (r === "referral" || r === "marketplace") return { source: "marketplace" };
  if (r === "credits") return { source: "credits", part: "spent" };
  if (r === "card") return { source: "card", part: wire === CARD_SUBSCRIPTION_WIRE ? "subscriptions" : "reports" };
  // rail "usdc": every on-chain or MPP payment.
  if (MPP_WIRES.includes(String(wire || ""))) return { source: "mpp", chain: chainKeyOfNetwork(network) };
  const token = nonDollarAddressOf(asset);
  if (token) return { source: "x402", chain: chainKeyOfNetwork(network), token };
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

const chainName = (key) => (key === "unknown" ? "Unknown" : key === "stripe" ? "Card" : key === "lightning" ? "Lightning" : chainDisplayName(key));
const chainAsset = (key) => RAIL_BY_KEY.get(key)?.asset || null;

/**
 * One window's breakdown from grouped ledger rows.
 *   groups: [{ rail, network, wire, asset, ad, n, nano }] (external rows only; `ad`: a seller ad sold)
 *   tokens: [{ asset, units }] (external non-dollar rows' token_amount, base units)
 * Returns { sales, usd, sources: [...], note, creditsNote }: `sales` and `usd`
 * add every counted source, never a pack sold.
 * An x402 chain row carries `byAsset` only when more than one asset is shown
 * on it: the chain's dollar asset first, then each shown non-dollar token; the
 * sub-rows add up to the chain row. A chain with one asset carries `asset`
 * and no sub-rows.
 */
export function buildSourceBreakdown(groups = [], tokens = [], { nonDollarAccept = nonDollarAcceptDefaults(), awsOffered = awsMarketplaceOffered(), adsShown = sellerAdTextsServed() } = {}) {
  const blank = () => ({ sales: 0, nano: 0 });
  const acc = new Map(SALE_SOURCES.map((s) => [s.key, { sales: 0, nano: 0, chains: new Map(), parts: new Map() }]));
  let totalSales = 0, totalNano = 0;
  for (const g of Array.isArray(groups) ? groups : []) {
    const src = saleSourceOf(g);
    if (!src) continue;
    const n = Number(g.n) || 0, nano = Number(g.nano) || 0;
    const a = acc.get(src.source);
    if (src.part) {
      const p = a.parts.get(src.part) || blank();
      p.sales += n; p.nano += nano; a.parts.set(src.part, p);
    }
    if (src.part === "packs") continue; // shown, never counted
    a.sales += n; a.nano += nano;
    totalSales += n; totalNano += nano;
    if (src.chain) {
      const c = a.chains.get(src.chain) || { ...blank(), assets: new Map() };
      c.sales += n; c.nano += nano;
      const k = src.token || "";
      const s = c.assets.get(k) || blank();
      s.sales += n; s.nano += nano; c.assets.set(k, s);
      a.chains.set(src.chain, c);
    }
  }
  // Each non-dollar token's whole-token amount (BigInt: 18 decimals do not fit a float).
  const units = new Map();
  for (const t of Array.isArray(tokens) ? tokens : []) {
    const addr = nonDollarAddressOf(t?.asset);
    if (!addr || !/^[0-9]{1,78}$/.test(String(t?.units ?? ""))) continue;
    units.set(addr, (units.get(addr) || 0n) + BigInt(t.units));
  }
  // A shown non-dollar token keeps a sub-row on its chain, at zero when it has no sales.
  const x = acc.get("x402");
  const accept = nonDollarAccept && typeof nonDollarAccept === "object" ? nonDollarAccept : {};
  for (const [addr, meta] of Object.entries(NON_DOLLAR_ASSET_META)) {
    const chain = chainKeyOfNetwork(meta.network);
    const sold = x.chains.get(chain)?.assets.get(addr)?.sales || 0;
    if (!nonDollarAssetShown(addr, { accept: accept[addr], sales: sold })) continue;
    const c = x.chains.get(chain) || { ...blank(), assets: new Map() };
    if (!c.assets.has(addr)) c.assets.set(addr, blank());
    x.chains.set(chain, c);
  }
  const part = (a, k) => { const p = a.parts.get(k) || blank(); return { sales: p.sales, usd: nanoToUsd4(p.nano) }; };
  const assetRows = (key, c) => {
    const dollar = chainAsset(key);
    const rows = [];
    if (c.assets.has("")) rows.push({ asset: dollar || "unknown", sales: c.assets.get("").sales, usd: nanoToUsd4(c.assets.get("").nano) });
    for (const addr of Object.keys(NON_DOLLAR_ASSET_META)) {
      const s = c.assets.get(addr);
      if (!s) continue;
      const meta = NON_DOLLAR_ASSET_META[addr];
      rows.push({ asset: meta.symbol, sales: s.sales, usd: nanoToUsd4(s.nano), tokenAmount: tokenUnitsToDecimal(units.get(addr) || 0n, meta.decimals), usdBasis: "at sale" });
    }
    return rows;
  };
  const chains = (a, { split = false } = {}) => [...a.chains.entries()]
    .sort(([ka, x], [kb, y]) => y.nano - x.nano || y.sales - x.sales || (ka < kb ? -1 : ka > kb ? 1 : 0))
    .map(([key, c]) => {
      const row = { chain: key, name: chainName(key) };
      const byAsset = split ? assetRows(key, c) : [];
      if (byAsset.length > 1) { row.sales = c.sales; row.usd = nanoToUsd4(c.nano); row.byAsset = byAsset; return row; }
      const only = byAsset[0]?.asset || chainAsset(key);
      if (only) row.asset = only;
      row.sales = c.sales; row.usd = nanoToUsd4(c.nano);
      if (byAsset[0]?.tokenAmount !== undefined) { row.tokenAmount = byAsset[0].tokenAmount; row.usdBasis = "at sale"; }
      return row;
    });
  const showAws = awsSourceShown({ offered: awsOffered, sales: acc.get("aws").sales });
  const sources = SALE_SOURCES.filter(({ key }) => (key !== "aws" || showAws) && (key !== "seller-ads" || adsShown || acc.get(key).sales > 0)).map(({ key, label }) => {
    const a = acc.get(key);
    const line = { source: key, label, sales: a.sales, usd: nanoToUsd4(a.nano) };
    if (key === "x402") line.byChain = chains(a, { split: true });
    if (key === "mpp") line.byNetwork = chains(a);
    if (key === "card") { line.reports = part(a, "reports"); line.subscriptions = part(a, "subscriptions"); }
    if (key === "credits") { line.spent = part(a, "spent"); line.packsSold = part(a, "packs"); line.counted = "spent"; }
    return line;
  });
  return { sales: totalSales, usd: nanoToUsd4(totalNano), sources, note: SOURCES_NOTE, creditsNote: CREDITS_NOTE };
}

/**
 * The one piece of the breakdown /revenue shows (owner decision 2026-12-09):
 * one chain's sales in its non-dollar tokens (CASHCAT on Robinhood Chain) in
 * the all-time window, as the operator page reads them, with sales and
 * dollars at sale only (never a token amount). The chain's own row on
 * /revenue reads its dollar token's transfers from the chain, which a
 * non-dollar token is never part of, so only the non-dollar lines are handed
 * out: a dollar-token line from the sale records would sit under a row read
 * from another source and not add up to it. Null when the chain carries no
 * split (CASHCAT appears only while its accept is on or a sale in it is on
 * the books). Pure.
 */
export function publicChainAssetSplit(bySource, chain = "robinhood") {
  const x = (bySource?.allTime?.sources || []).find((s) => s?.source === "x402");
  const row = (x?.byChain || []).find((c) => c?.chain === chain);
  if (!row || !Array.isArray(row.byAsset) || row.byAsset.length < 2) return null;
  const nonDollar = new Set(Object.values(NON_DOLLAR_ASSET_META).map((m) => m.symbol));
  const lines = row.byAsset.filter((a) => nonDollar.has(String(a?.asset))).map((a) => ({
    asset: String(a.asset),
    sales: Number(a.sales) || 0,
    usd: Number(a.usd) || 0,
    usdBasis: "at sale",
  }));
  return lines.length ? lines : null;
}
