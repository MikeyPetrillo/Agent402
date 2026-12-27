#!/usr/bin/env node
// Print the digest that clears one seller, or one route, for the router's
// licensed market data rule (src/licensed-market-data.js).
//
// For the operator, by hand, after reading the seller's data license. It
// reads its arguments and prints: it sends nothing, writes nothing and reads
// no setting. The server has no route that does this.
//
//   node scripts/market-data-clearance-hash.js seller <host or origin>
//   node scripts/market-data-clearance-hash.js route <url> [METHOD]
//
// seller  the digest of the host given, for
//         ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES. An entry clears that host
//         AND every subdomain of it, so each parent domain is printed below
//         it with what it would clear: never add the digest of a shared
//         hosting domain, which would clear every seller hosted there.
// route   the digest of one route ("<METHOD> <origin><path>", GET when no
//         method is given, the query left out), for
//         ROUTER_MARKET_DATA_CLEARED_ROUTE_HASHES. It clears that route and
//         no other route of the seller.
//
// Both settings take a comma-separated list. A listing named for an exchange
// in a country under comprehensive sanctions is never cleared by either.
import { pathToFileURL } from "node:url";
import { hostOf } from "../src/router-listed-only.js";
import { MARKET_DATA_CLEARED_ENV, MARKET_DATA_CLEARED_ROUTES_ENV, marketDataRouteKey, marketDataRouteDigest, __digestForTests as digest } from "../src/licensed-market-data.js";

const USAGE = "usage: node scripts/market-data-clearance-hash.js seller <host or origin>\n       node scripts/market-data-clearance-hash.js route <url> [METHOD]";

/** The lines to print for the arguments, or null when they cannot be read. */
export function clearanceLines(args) {
  const [kind, ref, method] = args;
  if (kind === "seller" && ref && args.length === 2) {
    const host = hostOf(ref);
    const labels = host.split(".");
    if (!host || labels.length < 2 || labels.some((l) => !l)) return null;
    const out = [`${digest(host)}  ${host}  (this host and every subdomain of it)`];
    for (let i = 1; i <= labels.length - 2; i++) {
      const parent = labels.slice(i).join(".");
      out.push(`${digest(parent)}  ${parent}  (a parent domain: clears EVERY host under ${parent})`);
    }
    out.push(`Add one digest to ${MARKET_DATA_CLEARED_ENV} (comma separated).`);
    return out;
  }
  if (kind === "route" && ref && args.length <= 3) {
    const key = marketDataRouteKey(ref, method);
    if (!key) return null;
    return [`${marketDataRouteDigest(ref, method)}  ${key}`, `Add the digest to ${MARKET_DATA_CLEARED_ROUTES_ENV} (comma separated). It clears this route only.`];
  }
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const lines = clearanceLines(process.argv.slice(2));
  if (!lines) { console.error(USAGE); process.exit(2); }
  console.log(lines.join("\n"));
}
