// The most accepts one 402 may carry, and how a list over it is trimmed.
// Shared by the paywall builder (src/payments.js) and the Lightning entry
// added after it (src/x402-lnbtc.js), so the final header is held to it.

// Coinbase's x402 validator (POST /platform/v2/x402/validate, the check the
// Bazaar listing runs, scripts/bazaar-validate.js) refuses a 402 whose
// `accepts` list holds more than 16 items: "payment-required OpenAPI
// validation failed: accepts: maximum number of items is 16". Every route's
// list is held to it (capAccepts below; scripts/test-accepts-cap.js).
export const MAX_ACCEPTS_PER_402 = 16;

/** The accepts a list over the cap gives up first, in order. Each one leaves
 *  the same way to pay on the 402 by another accept, and none takes a network
 *  off it:
 *    1. the Base channel (since 2026-12-14, when the channel and CASHCAT
 *       accepts stopped being withheld for a listing's room): the 402 keeps
 *       Base's exact accept, and its upto accept where the route offers one;
 *    2. the Gateway batched accept on Arc (since BNB Chain became a regular
 *       accept): the 402 keeps the Gateway batched accept on Base and Arc's
 *       exact accept. Reached only by a route that announces 18: upto, the
 *       channel, CASHCAT and the Lightning entry beside every plain accept
 *       (funding-screener).
 *  An entry with kind "gateway" names a Gateway batched accept; any other
 *  names a plain accept. Each other accept would take a whole way to pay off
 *  the route (a chain, a token, Lightning). Only when the list is still over
 *  the cap is the tail cut. */
export const CAP_DROP_FIRST = Object.freeze([
  Object.freeze({ scheme: "batch-settlement", network: "eip155:8453" }),
  Object.freeze({ scheme: "exact", network: "eip155:5042", kind: "gateway" }),
]);
const isGatewayAccept = (a) => !!(a?.extra?.verifyingContract || a?.extra?.name === "GatewayWalletBatched");
const matchesDrop = (a, d) => !!a && a.scheme === d.scheme && a.network === d.network && isGatewayAccept(a) === (d.kind === "gateway");
/** A CAP_DROP_FIRST entry's name, as acceptKey names the accept it removes. */
export const capDropKey = (d) => `${d.kind === "gateway" ? "gateway" : d.scheme}@${d.network}`;

/** A route's accepts held to MAX_ACCEPTS_PER_402. A list over the cap first
 *  loses the accepts named in CAP_DROP_FIRST, in order and only while it is
 *  still over, then its tail: every optional accept is built LAST (the
 *  Gateway batched accepts, the channel, CASHCAT), so a cut keeps every plain
 *  accept a stock client takes first. */
export function capAccepts(list, dropFirst = CAP_DROP_FIRST) {
  const max = capInForce();
  let out = list;
  for (const d of dropFirst) {
    if (out.length <= max) break;
    const i = out.findIndex((a) => matchesDrop(a, d));
    if (i >= 0) out = [...out.slice(0, i), ...out.slice(i + 1)];
  }
  return out.length > max ? out.slice(0, max) : out;
}

// A test seam, never read outside NODE_ENV=test: ACCEPTS_CAP_TEST_MAX (2 to
// 16) lowers the cap, so a paid-mode boot can show what a cut does with the
// rails a test can stand up (scripts/test-tailored-402.js). Read once.
let capMemo = null;
function capInForce() {
  if (capMemo !== null) return capMemo;
  const n = process.env.NODE_ENV === "test" ? Number(process.env.ACCEPTS_CAP_TEST_MAX) : NaN;
  capMemo = Number.isInteger(n) && n >= 2 && n < MAX_ACCEPTS_PER_402 ? n : MAX_ACCEPTS_PER_402;
  return capMemo;
}

// ---- What the cap removes, said out loud ------------------------------------
//
// capAccepts trims silently on the request path. The paywall computes, at boot
// and whenever it rebuilds a route's accepts (a rail restored), which accepts
// each route ANNOUNCES (its list before the cap, plus the Lightning entry a
// GET route gets when that rail is on) and which of them the cap removes, once
// per distinct list shape (summarizeCapDrops). The boot log names them
// ("cap-dropped: ..."), /api/gateway-status reads one word (capDropped) and
// the public network lists mark a network the cap removes from a route's 402
// (src/public-networks.js publicCapDroppedNetworks).

/** Tail cuts accepted on purpose: an accept named here (by acceptKey) may be
 *  cut by the cap without failing scripts/test-accepts-cap.js. Each one is a
 *  payment option some routes' 402 does not carry, so the list stays short. */
// Empty: with production's switches every 402 fits the cap (2026-12-14).
export const ACCEPTED_TAIL_CUTS = Object.freeze([]);

/** A stable name for one accept: `<kind>@<network>`, where kind is the scheme,
 *  `gateway` for a Gateway batched accept, or `cashcat` for the CASHCAT accept
 *  (told apart by the caller's isCashcat, since that accept is a route option
 *  whose price is a function). */
export function acceptKey(a, { isCashcat = () => false } = {}) {
  if (!a || typeof a !== "object") return "unknown";
  const kind = isCashcat(a) ? "cashcat" : isGatewayAccept(a) ? "gateway" : String(a.scheme || "unknown");
  return `${kind}@${String(a.network || "unknown")}`;
}

const isDropFirst = (a) => CAP_DROP_FIRST.some((d) => matchesDrop(a, d));

/** The accepts the cap removes from one announced list, in list order, each
 *  marked byOrder (a CAP_DROP_FIRST entry) or not (a tail cut). Pure. */
export function capDropsOf(list) {
  if (!Array.isArray(list)) return [];
  const kept = new Set(capAccepts(list));
  return list.filter((a) => !kept.has(a)).map((a) => ({ accept: a, byOrder: isDropFirst(a) }));
}

/** The cap's effect over many routes: entries are { route, announced,
 *  offered } (the list before the cap, and the one the 402 carries; offered
 *  defaults to capAccepts(announced)). Computed once per distinct shape.
 *  Returns { status, routes, routesCut, shapes, byOrder, tail, networksCut,
 *  routeNetworksCut }: byOrder and tail are [{ key, network, routes }] (a
 *  tail row adds accepted: named in ACCEPTED_TAIL_CUTS); networksCut maps a
 *  network to the number of routes whose 402 lost every accept it announced
 *  on it; routeNetworksCut maps a route to those networks. status: none |
 *  by-order | tail-cut. */
export function summarizeCapDrops(entries, { isCashcat = () => false, acceptedTail = ACCEPTED_TAIL_CUTS } = {}) {
  const shapes = new Map();
  const byKey = new Map();
  const networksCut = new Map();
  const routeNetworksCut = new Map();
  const keyOf = (a) => acceptKey(a, { isCashcat });
  let routes = 0, routesCut = 0;
  for (const { route, announced, offered } of entries || []) {
    if (!Array.isArray(announced)) continue;
    routes++;
    const out = Array.isArray(offered) ? offered : capAccepts(announced);
    const shapeKey = `${announced.map(keyOf).join(" ")}|${out.map(keyOf).join(" ")}`;
    let shape = shapes.get(shapeKey);
    if (!shape) {
      const left = new Map();
      for (const a of out) { const k = keyOf(a); left.set(k, (left.get(k) || 0) + 1); }
      const drops = [];
      for (const a of announced) {
        const k = keyOf(a);
        if (left.get(k) > 0) { left.set(k, left.get(k) - 1); continue; }
        drops.push({ key: k, network: String(a?.network || ""), byOrder: isDropFirst(a) });
      }
      const keptNets = new Set(out.map((a) => String(a?.network || "")));
      const lostNets = [...new Set(drops.map((d) => d.network))].filter((n) => !keptNets.has(n));
      shape = { drops, lostNets };
      shapes.set(shapeKey, shape);
    }
  if (!shape.drops.length) continue;
    routesCut++;
    for (const d of shape.drops) {
      const row = byKey.get(d.key) || { key: d.key, network: d.network, byOrder: d.byOrder, routes: 0, accepted: !d.byOrder && acceptedTail.includes(d.key) };
      row.routes++;
      byKey.set(d.key, row);
    }
    if (shape.lostNets.length) {
      routeNetworksCut.set(route, shape.lostNets);
      for (const n of shape.lostNets) networksCut.set(n, (networksCut.get(n) || 0) + 1);
    }
  }
  const rows = [...byKey.values()];
  const byOrder = rows.filter((r) => r.byOrder).map(({ byOrder: _b, accepted: _a, ...r }) => r);
  const tail = rows.filter((r) => !r.byOrder).map(({ byOrder: _b, ...r }) => r);
  const status = tail.length ? "tail-cut" : byOrder.length ? "by-order" : "none";
  return { status, routes, routesCut, shapes: shapes.size, byOrder, tail, networksCut, routeNetworksCut };
}

let lastReport = null;
/** Set by the paywall each time it computes the report (boot, rail restored). */
export function setCapDropReport(report) { lastReport = report && typeof report === "object" ? report : null; }
/** The last report, or null before the paywall built one (FREE_MODE). */
export function capDropReport() { return lastReport; }

/** /api/gateway-status `capDropped`: one word publicly (none, by-order,
 *  tail-cut; off before a paywall computed it, as in FREE_MODE); the operator
 *  view adds what is cut, by network and kind, with route counts. */
export function capDroppedStatus({ full = false, nameOf = (n) => n } = {}) {
  const r = lastReport;
  if (!r) return { status: "off" };
  if (!full) return { status: r.status };
  const named = (x) => ({ ...x, name: nameOf(x.network) });
  return { status: r.status, routes: r.routes, routesCut: r.routesCut, shapes: r.shapes, byOrder: r.byOrder.map(named), tail: r.tail.map(named) };
}

// ---- What the listing budget withholds, said out loud ------------------------
//
// Before the cap, the paywall may leave a configured accept off a route for
// its listing's room (upto past the first network, the Gateway batched accepts
// past the default networks; never a chain's plain accept: BNB Chain's was
// left off this way on most routes until it became a regular accept). The paywall compares,
// per route, the accepts its switches configure with the ones it announces
// (summarizeWithheld); /api/gateway-status reads one word (acceptsWithheld:
// none or withheld) and the boot log names what is left off. The channel and
// CASHCAT accepts were left off this way, silently, until 2026-12-14.

/** Configured against announced, per route: entries are { route,
 *  configured, announced }. Returns { status, routes, routesWithheld, kinds:
 *  [{ key, network, routes }] }. Pure. */
export function summarizeWithheld(entries, { isCashcat = () => false } = {}) {
  const byKey = new Map();
  const keyOf = (a) => acceptKey(a, { isCashcat });
  let routes = 0, routesWithheld = 0;
  for (const { configured, announced } of entries || []) {
    if (!Array.isArray(configured) || !Array.isArray(announced)) continue;
    routes++;
    const left = new Map();
    for (const a of announced) { const k = keyOf(a); left.set(k, (left.get(k) || 0) + 1); }
    const missing = [];
    for (const a of configured) {
      const k = keyOf(a);
      if (left.get(k) > 0) { left.set(k, left.get(k) - 1); continue; }
      missing.push({ key: k, network: String(a?.network || "") });
    }
    if (!missing.length) continue;
    routesWithheld++;
    for (const m of missing) {
      const row = byKey.get(m.key) || { ...m, routes: 0 };
      row.routes++;
      byKey.set(m.key, row);
    }
  }
  const kinds = [...byKey.values()];
  return { status: kinds.length ? "withheld" : "none", routes, routesWithheld, kinds };
}

let lastWithheld = null;
/** Set by the paywall with the cap report. */
export function setWithheldReport(report) { lastWithheld = report && typeof report === "object" ? report : null; }
/** The last report, or null before the paywall built one. */
export function withheldReport() { return lastWithheld; }

/** /api/gateway-status `acceptsWithheld`: one word publicly (none,
 *  withheld; off before a paywall computed it); the operator view adds the
 *  kinds left off and on how many routes. */
export function acceptsWithheldStatus({ full = false, nameOf = (n) => n } = {}) {
  const r = lastWithheld;
  if (!r) return { status: "off" };
  if (!full) return { status: r.status };
  return { status: r.status, routes: r.routes, routesWithheld: r.routesWithheld, kinds: r.kinds.map((k) => ({ ...k, name: nameOf(k.network) })) };
}

/** The boot log's clause for it: "withheld: none" or "withheld: base upto (3 of 600 routes), ...". */
export function withheldLogClause(report, nameOf = (n) => n) {
  if (!report || !report.kinds.length) return "withheld: none";
  return `withheld: ${report.kinds.map((k) => `${nameOf(k.network)} ${k.key.split("@")[0]} (${k.routes} of ${report.routes} routes)`).join(", ")}`;
}

/** The boot log's clause: "cap-dropped: optimism exact (412 routes by order), ..." or "cap-dropped: none". */
export function capDroppedLogClause(report, nameOf = (n) => n) {
  if (!report) return "cap-dropped: none";
  const rows = [...report.byOrder.map((r) => ({ ...r, why: "by order" })), ...report.tail.map((r) => ({ ...r, why: r.accepted ? "tail, accepted" : "TAIL CUT" }))];
  if (!rows.length) return "cap-dropped: none";
  return `cap-dropped: ${rows.map((r) => `${nameOf(r.network)} ${r.key.split("@")[0]} (${r.routes} of ${report.routes} routes, ${r.why})`).join(", ")}`;
}
