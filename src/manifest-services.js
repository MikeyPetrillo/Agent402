// The service manifest's top-level `payTo` and `services`: a few routes with
// their method and path, for a reader that takes the terms from the document
// alone. Each value is read off the accepts the route's own 402 is built from
// (acceptsForItem), on every serve, so the two cannot disagree. A short sample:
// `resources` still lists every address, and /api/pricing every route.
// scripts/test-payto-by-route.js.
import { FEATURED_TOOLS } from "./front-door-copy.js";
import { acceptsForItem, payToForRoute, priceForNetwork } from "./payments.js";

const plainExact = (a) => a.scheme === "exact" && !a.extra?.name?.startsWith?.("GatewayWallet");

/** `{ payTo, services }`, or {} when no route answers a 402 (FREE_MODE, or
 *  before the paywall is built). One route per featured group, at a fixed price,
 *  on the first network its 402 names. */
export function manifestServices({ catalog, baseUrl, rails }) {
  if (!rails) return {};
  const bySlug = new Map();
  for (const [key, item] of Object.entries(catalog)) if (item?.slug && !bySlug.has(item.slug)) bySlug.set(item.slug, [key, item]);
  const services = [];
  for (const [, slugs] of FEATURED_TOOLS) {
    for (const slug of slugs) {
      const [key, item] = bySlug.get(slug) || [];
      if (!item || item.quote || item.tierQuote || typeof item.price !== "string") continue;
      const accept = acceptsForItem(item, rails).find(plainExact);
      if (!accept?.payTo) continue;
      const [method, path] = key.split(" ");
      services.push({ method, path, resource: `${baseUrl}${path}`, price: priceForNetwork(item.price, accept.network), network: accept.network, payTo: accept.payTo });
      break;
    }
  }
  if (!services.length) return {};
  return { payTo: payToForRoute("", services[0].network, rails), services };
}
