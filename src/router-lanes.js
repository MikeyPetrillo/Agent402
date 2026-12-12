// The two lanes our router can pay an external seller through, summarised for
// one origin from the per-route dispatch verdicts the router itself acts on.
//
//   proven    a Base route whose verdict is `eligible` (the settlement floor,
//             breadth, wallet binding, EIP-712 domain and delivery memo all
//             clear) that some route-execute tier can pay: its price at or
//             under that tier's underlyingMaxUsd (EXEC_TIERS, handed in).
//   unproven  a Base route whose verdict carries `unprovenTier`: below the
//             floor with nothing else wrong, priced within the unproven
//             ceiling (src/base-unproven.js). Tried after every proven
//             candidate, at the wallet the seller's own live 402 names, up to
//             a rolling daily cap per seller, and flagged unproven on the
//             receipt.
//
// This module decides NOTHING about eligibility. Every boolean below is read
// off a verdict that dispatchEligibility produced for the route (the server's
// withDispatchFields, the same call /api/index?seller= and /api/route publish
// and the resolver's Base gate runs), so a seller tool cannot disagree with
// the router about a route. Pure; no state.
import { minOf } from "./spread-safe.js";
import { DISPATCH_REASONS, DISPATCH_DETAILS, unprovenLaneTerms } from "./dispatch-eligibility.js";
import { baseUnprovenSellerDailyUsd, baseUnprovenLaneDailyUsd, BASE_UNPROVEN_DEFAULT_USD, BASE_UNPROVEN_SELLER_DAILY_DEFAULT_USD, BASE_UNPROVEN_LANE_DAILY_DEFAULT_USD } from "./base-unproven.js";
import { priceUsdOf, isPricedAboveZero, usdFigure } from "./price-usd.js";

const reasonLine = (reason, detail) => {
  const base = DISPATCH_REASONS[reason] ? `${reason}: ${DISPATCH_REASONS[reason]}` : String(reason || "no verdict");
  return detail && Object.hasOwn(DISPATCH_DETAILS, detail) ? `${base} (${detail}: ${DISPATCH_DETAILS[detail]})` : base;
};

/**
 * @param {object[]} o.toolVerdicts  the seller's tool rows, each carrying its own
 *                                   routerDispatchByChain / routerDispatchReason
 *                                   (rowLevel verdicts, priced per route)
 * @param {number} o.unprovenMaxUsd  the unproven ceiling in force (0 = switched off)
 * @param {number|null} o.unprovenSellerDailyMaxUsd  the lane's rolling 24-hour cap per
 *                                   seller (null = switched off); read from env by default
 * @param {number|null} o.unprovenLaneDailyMaxUsd  the lane's rolling 24-hour total across
 *                                   every seller (null = switched off); read from env by default
 * @param {object[]} o.execTiers    route-execute's EXEC_TIERS ({ slug, underlyingMaxUsd });
 *                                   a route is payable by a tier when its price is at
 *                                   or under that tier's underlyingMaxUsd
 */
export function routerLanes({ toolVerdicts = [], unprovenMaxUsd = 0, unprovenSellerDailyMaxUsd = baseUnprovenSellerDailyUsd(), unprovenLaneDailyMaxUsd = baseUnprovenLaneDailyUsd(), execTiers = [] } = {}) {
  const tiersAsc = (Array.isArray(execTiers) ? execTiers : [])
    .filter((t) => t && t.slug && Number(t.underlyingMaxUsd) > 0)
    .map((t) => ({ slug: t.slug, underlyingMaxUsd: Number(t.underlyingMaxUsd) }))
    .sort((a, b) => a.underlyingMaxUsd - b.underlyingMaxUsd);
  const highest = tiersAsc[tiersAsc.length - 1] || null;
  // The cheapest tier whose underlying cap covers a price (null = none can).
  const tierFor = (usd) => (usd == null ? null : tiersAsc.find((t) => usd <= t.underlyingMaxUsd) || null);
  const ceiling = Number(unprovenMaxUsd) > 0 ? Number(unprovenMaxUsd) : 0;
  const paid = (Array.isArray(toolVerdicts) ? toolVerdicts : [])
    .filter((t) => t && t.paid !== false && isPricedAboveZero(t.price))
    .map((t) => ({ usd: priceUsdOf(t.price), base: t.routerDispatchByChain?.base || null, reason: t.routerDispatchReason || null }));
  const onBase = paid.filter((t) => t.base);
  const cheapest = (rows) => (rows.length ? minOf(rows.map((t) => t.usd)) : null);

  // ---- proven
  const provenAny = onBase.filter((t) => t.base.eligible === true);
  // Each tier that can pay at least one proven route, with the cheapest it covers.
  const tiers = tiersAsc.map((t) => {
    const covered = provenAny.filter((r) => r.usd <= t.underlyingMaxUsd);
    return covered.length ? { slug: t.slug, underlyingMaxUsd: t.underlyingMaxUsd, routeCount: covered.length, cheapestUsd: cheapest(covered) } : null;
  }).filter(Boolean);
  const provenTools = provenAny.filter((t) => tierFor(t.usd));
  const provenBlockers = [];
  if (!provenTools.length) {
    if (!paid.length) provenBlockers.push("no paid resource is indexed for this origin");
    else if (!onBase.length) provenBlockers.push(reasonLine(paid.find((t) => t.reason)?.reason || "no_supported_route"));
    else if (provenAny.length) provenBlockers.push(highest
      ? `its proven Base routes are all priced above the highest route-execute tier's ${usdFigure(highest.underlyingMaxUsd)} underlying cap (${highest.slug}; cheapest route ${usdFigure(cheapest(provenAny))})`
      : "no route-execute tier is configured to pay it");
    else for (const line of new Set(onBase.map((t) => reasonLine(t.base.reason, t.base.detail)))) provenBlockers.push(line);
  }
  const proven = {
    eligible: tiers.length > 0,
    chain: "base",
    toolCount: provenTools.length,
    cheapestUsd: cheapest(provenTools),
    cheapestTier: tiers[0]?.slug || null,
    tiers,
    blockers: provenBlockers,
  };

  // ---- unproven
  const tiered = onBase.filter((t) => t.base.unprovenTier === true);
  const floorOnly = onBase.filter((t) => t.base.reason === "settlement_required" && !Object.hasOwn(DISPATCH_DETAILS, t.base.detail || ""));
  let reason = null;
  if (!ceiling) reason = "the Base unproven ceiling is switched off on this host, so no seller below the settlement floor is tried";
  else if (tiered.length) reason = null;
  else if (proven.eligible || provenAny.length) reason = "this seller clears the Base settlement floor, so the router pays it as a proven seller; the Base unproven lane serves sellers below that floor";
  else if (!paid.length) reason = "no paid resource is indexed for this origin";
  else if (!onBase.length) reason = "this lane summary reads Base, and this seller has no Base route the router can pay";
  else if (floorOnly.length) reason = `every Base route held back only by the floor is priced above the ${usdFigure(ceiling)} unproven ceiling (cheapest ${usdFigure(cheapest(floorOnly))})`;
  else reason = `every Base route is held back by something other than the settlement floor: ${[...new Set(onBase.map((t) => reasonLine(t.base.reason, t.base.detail)))].join("; ")}`;
  const sellerDaily = Number(unprovenSellerDailyMaxUsd) > 0 ? Number(unprovenSellerDailyMaxUsd) : null;
  const laneDaily = Number(unprovenLaneDailyMaxUsd) > 0 ? Number(unprovenLaneDailyMaxUsd) : null;
  const unproven = {
    eligible: Boolean(ceiling) && tiered.length > 0,
    chain: "base",
    maxUsd: ceiling,
    sellerDailyMaxUsd: ceiling && sellerDaily ? sellerDaily : null,
    toolCount: ceiling ? tiered.length : 0,
    cheapestUsd: ceiling ? cheapest(tiered) : null,
    // The lane is bounded by its own ceiling; this names the cheapest tier a
    // buyer can call to reach its cheapest route.
    cheapestTier: ceiling && tiered.length ? (tierFor(cheapest(tiered))?.slug || null) : null,
    note: unprovenLaneNote({ ceiling, sellerDaily, laneDaily }),
    ...(reason ? { reason } : {}),
  };
  return { proven, unproven };
}

// The lane's sentence with its figures: the terms name only the caps that are
// on, and the parenthesis quotes the same caps, each through usdFigure.
function unprovenLaneNote({ ceiling, sellerDaily, laneDaily }) {
  const terms = unprovenLaneTerms({ sellerDailyUsd: sellerDaily, laneDailyUsd: laneDaily });
  const figures = ceiling
    ? ` (${[`${usdFigure(ceiling)} per call`, sellerDaily ? `at most ${usdFigure(sellerDaily)} a day per seller` : "", laneDaily ? `${usdFigure(laneDaily)} a day in all` : ""].filter(Boolean).join(", ")})`
    : "";
  return `${terms[0].toUpperCase()}${terms.slice(1)}${figures}.`;
}

/**
 * The unproven lane a published example shows: one Base route at `priceUsd`
 * held back only by the floor, read through routerLanes under the shipped
 * defaults (ceiling, per-seller cap, lane total), so an example's figures and
 * note are the ones the tool answers with on a default host, never typed.
 */
export function exampleUnprovenLane({ priceUsd, execTiers = [] } = {}) {
  return routerLanes({
    toolVerdicts: [{ price: priceUsd, routerDispatchReason: "settlement_required", routerDispatchByChain: { base: { eligible: false, reason: "settlement_required", unprovenTier: true } } }],
    unprovenMaxUsd: BASE_UNPROVEN_DEFAULT_USD,
    unprovenSellerDailyMaxUsd: BASE_UNPROVEN_SELLER_DAILY_DEFAULT_USD,
    unprovenLaneDailyMaxUsd: BASE_UNPROVEN_LANE_DAILY_DEFAULT_USD,
    execTiers,
  }).unproven;
}
