// What a Bazaar card of ours says, against what the live catalog offers.
//
// A card in the CDP discovery feed is harvested from the route's live 402 at a
// settlement the facilitator observes, and it does not change until the next
// one. So a card can keep an accept the route no longer offers: an amount that
// is no price at all (the uint256 sentinel an older CASHCAT accept carried), a
// network this server retired (src/rails.js RETIRED_RAILS) or no longer
// offers, an asset offered only above a price the route is under, or a scheme
// the route no longer offers (an `upto` beside a fixed price). The presence
// check (scripts/bazaar-presence.js) reads each card of ours here and sends a
// route whose card is stale to its existing buy, under the same caps, so the
// next settlement re-harvests the live 402.
//
// Pure, and read from /api/pricing alone (the document the presence check
// already reads); the imports beside the plan's are src/rails.js and
// src/bnb-rail.js, which import nothing that needs an install, so the check step runs it before the
// install, like the rest of the check.
//
// Classes, most urgent first (CLASS_RANK): "amount" (an amount that is not a
// whole number of base units, above HARD_CEILING_BASE_UNITS, or worth more
// than AMOUNT_BOUND times the most the route can quote on that network: the
// kind a buyer's spend policy refuses outright), then "asset" and "network",
// then "scheme".
import { RAILS, GATED_RAILS, RETIRED_RAILS, railKey } from "../../src/rails.js";
import { BNB_CAIP2, BNB_TOKENS } from "../../src/bnb-rail.js";
import { usdMicros } from "./keepalive-plan.js";
import { minOf } from "./spread-safe.js";

/** An amount worth more than this many times the route's most on its network is no price. */
export const AMOUNT_BOUND = 10;
/** Base units above this are no price in any asset (the uint256 sentinel is far above it). */
export const HARD_CEILING_BASE_UNITS = 10n ** 30n;
export const CLASS_RANK = Object.freeze({ amount: 0, asset: 1, network: 1, scheme: 2 });

const ALL_RAILS = [...RAILS, ...GATED_RAILS, ...RETIRED_RAILS];
const CAIP_BY_NAME = new Map(ALL_RAILS.map((r) => [railKey(r), r.caip2]));
const RETIRED = new Set(RETIRED_RAILS.map((r) => r.caip2));
// The stablecoin's decimals per network: Stellar's USDC carries 7, BNB Chain's
// dollar tokens 18, every other rail's 6.
const BNB_DECIMALS = Object.values(BNB_TOKENS)[0].decimals;
const decimalsOf = (caip2) => (String(caip2).startsWith("stellar:") ? 7 : caip2 === BNB_CAIP2 ? BNB_DECIMALS : 6);
const usdOf = (v) => usdMicros(v) / 1e6;

/** What the live catalog offers, from /api/pricing: { offered (a Set of
 *  CAIP-2 ids, or null when the document names none), schemes (CAIP-2 ->
 *  Set of schemes, or null), otherAssets (lower-cased asset -> { network,
 *  minPriceUsd }), premium and floor (CAIP-2 -> USD), uptoMarked (whether the
 *  rows mark the routes that offer upto), tierMaxUsd (the most a
 *  model-priced route can quote) }. */
export function offerFromPricing(pricing) {
  const pay = pricing && typeof pricing.payment === "object" && pricing.payment ? pricing.payment : {};
  const caipOf = (name) => CAIP_BY_NAME.get(String(name).toLowerCase()) || null;
  const offered = Array.isArray(pay.networks) ? new Set(pay.networks.map(caipOf).filter(Boolean)) : null;
  let schemes = null;
  if (pay.acceptKinds && typeof pay.acceptKinds === "object") {
    schemes = new Map();
    for (const [name, kinds] of Object.entries(pay.acceptKinds)) {
      const c = caipOf(name);
      // A kind is "<scheme>" or "<scheme>:<variant>" (exact:GatewayWalletBatched).
      if (c && Array.isArray(kinds)) schemes.set(c, new Set(kinds.map((k) => String(k).split(":")[0])));
    }
  }
  const otherAssets = new Map();
  for (const list of Object.values(pay.otherAssetsByNetwork && typeof pay.otherAssetsByNetwork === "object" ? pay.otherAssetsByNetwork : {})) {
    for (const a of Array.isArray(list) ? list : []) {
      if (a && typeof a.asset === "string") otherAssets.set(a.asset.toLowerCase(), { network: String(a.network || ""), minPriceUsd: Number(a.minPriceUsd) || 0 });
    }
  }
  const byCaip = (obj) => {
    const m = new Map();
    for (const [name, usd] of Object.entries(obj && typeof obj === "object" ? obj : {})) { const c = caipOf(name); if (c && Number.isFinite(Number(usd))) m.set(c, Number(usd)); }
    return m;
  };
  const rows = Array.isArray(pricing?.endpoints) ? pricing.endpoints : Array.isArray(pricing?.tools) ? pricing.tools : [];
  let tierMaxUsd = 0;
  for (const r of rows) {
    if (!r || (r.pricedByModel !== true && !String(r.path || "").startsWith("/v1/"))) continue;
    tierMaxUsd = Math.max(tierMaxUsd, usdOf(r.price), Number(r.quoteRange?.maxUsd) || 0);
  }
  return {
    offered, schemes, otherAssets,
    premium: byCaip(pay.premiumUsdByNetwork), floor: byCaip(pay.minPriceUsdByNetwork),
    // A server that marks its upto routes marks the /v1 chat wires at least:
    // with no row marked, a card's upto is judged by its network alone.
    uptoMarked: rows.some((r) => r && r.upto === true),
    tierMaxUsd,
  };
}

/** The most a route can ask, in USD, before a network's floor and premium:
 *  its list price, its quote range's top, the dearest tier on a model-priced
 *  route. 0 when unpriced (no amount bound then; the hard ceiling holds). */
export function routeMaxUsd(row, offer) {
  let m = Math.max(usdOf(row?.price), Number(row?.quoteRange?.maxUsd) || 0);
  if (row?.pricedByModel === true) m = Math.max(m, offer?.tierMaxUsd || 0);
  return m;
}

/** One card's findings against its catalog row: [{ cls, field, why }], empty
 *  when the card says only what the route offers. `item` is a feed row
 *  ({ accepts: [...] }), `row` the route's /api/pricing row. */
export function cardFindings(item, row, offer) {
  const out = [];
  const seen = new Set();
  const add = (cls, field, why) => { const k = `${cls}|${field}|${why}`; if (!seen.has(k)) { seen.add(k); out.push({ cls, field, why }); } };
  const max = routeMaxUsd(row, offer);
  const price = usdOf(row?.price);
  for (const a of Array.isArray(item?.accepts) ? item.accepts : []) {
    if (!a || typeof a !== "object") continue;
    const net = String(a.network || "");
    const scheme = String(a.scheme || "");
    const at = `accepts[${net} ${scheme}]`.replace(/[^\w:[\] .-]/g, "");
    const other = typeof a.asset === "string" ? offer.otherAssets.get(a.asset.toLowerCase()) : undefined;
    // (a) the amount
    // An accept with no amount field is not judged on it (a feed shape this
    // check cannot read is no finding); one that is there must be a price.
    const raw = String(a.amount ?? a.maxAmountRequired ?? "");
    if (raw === "") { /* not judged */ } else if (!/^\d{1,100}$/.test(raw)) add("amount", `${at}.amount`, "not a whole number of base units");
    else {
      const units = BigInt(raw);
      if (units > HARD_CEILING_BASE_UNITS) add("amount", `${at}.amount`, "above the hard ceiling");
      else if (!other && max > 0) {
        // A token beside the stablecoin (CASHCAT) has no fixed dollar rate: only the hard ceiling holds it.
        const usd = Number(units) / 10 ** decimalsOf(net);
        const most = (Math.max(max, offer.floor.get(net) || 0) + (offer.premium.get(net) || 0)) * AMOUNT_BOUND;
        if (usd > most) add("amount", `${at}.amount`, "above the bound on the route's price");
      }
    }
    // (b) the network and the asset
    if (RETIRED.has(net)) add("network", `${at}.network`, "a retired network");
    else if (offer.offered && !offer.offered.has(net)) add("network", `${at}.network`, "a network not offered");
    else if (Array.isArray(row?.networks) && !row.networks.includes(net)) add("network", `${at}.network`, "a network this route does not offer");
    if (other && (other.network && other.network !== net)) add("asset", `${at}.asset`, "an asset not offered on this network");
    else if (other && price < other.minPriceUsd) add("asset", `${at}.asset`, "an asset not offered under its minimum price");
    // (c) the scheme, judged only on a network still offered
    if (!RETIRED.has(net) && offer.schemes && offer.schemes.has(net) && !offer.schemes.get(net).has(scheme)) add("scheme", `${at}.scheme`, "a scheme not offered on this network");
    else if (scheme === "upto" && offer.uptoMarked && row?.upto !== true) add("scheme", `${at}.scheme`, "upto on a route that offers exact only");
  }
  return out;
}

/** The method a card was harvested for, upper-cased, or "". */
const cardMethod = (it) => String(it?.extensions?.bazaar?.info?.input?.method || it?.method || "").toUpperCase();

/** The routes whose card is stale. `catalog` is catalogRows' entries,
 *  `passes` walkAgreed's (each with `items`, our feed rows). A route is stale
 *  when every pass that holds its card finds it stale (a pass that read a
 *  fresh card clears it), judged on the last such pass. A path two catalog
 *  rows share is matched by the card's method; one with no readable method is
 *  not judged. MCP tool listings (a URL with a fragment) are not judged here.
 *  Returns [{ ...entry, findings, cls, rank }] ordered most urgent first,
 *  then by key. */
export function staleCardRoutes(catalog, passes, offer) {
  const byPath = new Map();
  for (const c of catalog || []) { if (!byPath.has(c.path)) byPath.set(c.path, []); byPath.get(c.path).push(c); }
  const verdicts = new Map(); // key -> { entry, findings, fresh }
  for (const p of passes || []) {
    const perKey = new Map();
    for (const it of Array.isArray(p.items) ? p.items : []) {
      let u;
      try { u = new URL(String(it?.resource)); } catch { continue; }
      if (u.hash) continue;
      const rows = byPath.get(u.pathname);
      if (!rows) continue;
      const m = cardMethod(it);
      const entry = rows.length === 1 ? rows[0] : rows.find((r) => r.method === m);
      if (!entry) continue;
      perKey.set(entry.key, { entry, findings: cardFindings(it, entry.row, offer) });
    }
    for (const [k, v] of perKey) {
      const prev = verdicts.get(k);
      verdicts.set(k, { entry: v.entry, findings: v.findings, fresh: (prev?.fresh || false) || v.findings.length === 0 });
    }
  }
  const out = [];
  for (const { entry, findings, fresh } of verdicts.values()) {
    if (fresh || !findings.length) continue;
    const rank = minOf(findings.map((f) => CLASS_RANK[f.cls] ?? 9));
    const cls = findings.find((f) => (CLASS_RANK[f.cls] ?? 9) === rank).cls;
    out.push({ ...entry, findings, cls, rank });
  }
  return out.sort((a, b) => a.rank - b.rank || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
