// The tailored 402: a buyer whose wallet names its network gets a 402 that
// leads with that network's accepts.
//
// x402 has no request header for a client's network preference (the client
// picks from the server's `accepts`), so this server reads its own:
// `X-Agent402-Network: <CAIP-2 id or rail key>` (for example `eip155:42161`
// or `arbitrum`). A query parameter is not read: many tools take a `network`
// input of their own, and the resource URL a 402 names stays the route's.
//
// What it changes, and only that: the ORDER of one route's accepts, and,
// where the MAX_ACCEPTS_PER_402 cap cuts an accept the route announces on the
// hinted network, which accepts the cap keeps (the hinted network's lead, the
// tail gives way). It never adds a network the route does not announce, so a
// retired rail (src/rails.js RETIRED_RAILS) or a gated rail that is off is
// never offered, and it never changes a price, a payee or a field of any
// accept. A hint is a preference, never an identity: it is not read for
// pricing, attribution or anything a payment decides. A hint that is absent,
// malformed, too long, retired or names a network the route does not offer is
// ignored, and the 402 is the standard one, byte for byte (the same options
// array goes to the builder).
//
// The paid retry: the requirements a payment is matched against are built per
// request from the same options, so a payment on a hinted network the cap
// would cut must find its accept there too. A paid request with no hint whose
// route announces a network its standard 402 cuts reads the network its
// payment names (bounded decode) as the hint, so verify sees the same list
// the tailored 402 offered. Nothing is cut with production's switches today
// (src/accepts-cap.js), so that read never runs there.
//
// Caching: every response carrying PAYMENT-REQUIRED varies on this header
// (src/payment-required-compact.js NETWORK_HINT_VARY), so a shared cache never
// hands one wallet's tailored 402 to another. The offer signer keys its cache
// on the header value, which differs per tailored list.
import { RAILS, GATED_RAILS, railKey } from "./rails.js";
import { capAccepts } from "./accepts-cap.js";

/** The request header a wallet names its network in. */
export const NETWORK_HINT_HEADER = "X-Agent402-Network";
/** The longest hint read; a longer value is ignored whole. */
export const NETWORK_HINT_MAX_CHARS = 80;
/** The longest payment header decoded for the paid retry's implicit hint. */
const PAYMENT_HEADER_MAX_CHARS = 32 * 1024;

// Rail key -> CAIP-2, live and gated rails only (a gated rail is offered only
// while its switch is on, which the route's own announced list decides).
const KEY_TO_CAIP2 = new Map([...RAILS, ...GATED_RAILS].map((r) => [railKey(r), r.caip2]));

// Characters a CAIP-2 id or a rail key is made of. Read char by char: no
// pattern, so the read is one pass whatever the value holds.
const isHintChar = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 58 || c === 45 || c === 95;

/** The raw hint a request carries (its first value), or null. Bounded. */
export function networkHintRaw(req) {
  const h = req?.headers?.[NETWORK_HINT_HEADER.toLowerCase()];
  const v = Array.isArray(h) ? h[0] : h;
  if (typeof v !== "string" || !v || v.length > NETWORK_HINT_MAX_CHARS + 16) return null;
  const t = v.trim();
  if (!t || t.length > NETWORK_HINT_MAX_CHARS) return null;
  for (let i = 0; i < t.length; i++) if (!isHintChar(t.charCodeAt(i))) return null;
  return t;
}

/** The CAIP-2 id a hint names, when it is one of `offered` (an iterable of
 *  CAIP-2 ids: the networks the route announces), else null. A rail key is
 *  read without case; a CAIP-2 id's namespace without case, its reference
 *  exactly (base58 is case-sensitive). */
export function resolveNetworkHint(raw, offered) {
  if (typeof raw !== "string" || !raw) return null;
  const nets = offered instanceof Set ? offered : new Set(offered || []);
  const colon = raw.indexOf(":");
  let caip2;
  if (colon < 0) caip2 = KEY_TO_CAIP2.get(raw.toLowerCase()) || null;
  else caip2 = `${raw.slice(0, colon).toLowerCase()}${raw.slice(colon)}`;
  return caip2 && nets.has(caip2) ? caip2 : null;
}

/** The network a request's x402 payment names (v2 `accepted.network`, v1
 *  `network`), or null. Bounded; never throws. */
export function paymentNetworkOf(req) {
  const h = req?.headers || {};
  const v = h["payment-signature"] ?? h["x-payment"];
  const s = Array.isArray(v) ? v[0] : v;
  if (typeof s !== "string" || !s || s.length > PAYMENT_HEADER_MAX_CHARS) return null;
  try {
    const p = JSON.parse(Buffer.from(s, "base64").toString("utf8"));
    const n = p?.accepted?.network ?? p?.network;
    return typeof n === "string" && n.length <= NETWORK_HINT_MAX_CHARS ? n : null;
  } catch { return null; }
}

const bytesOf = (list) => { try { return JSON.stringify(list).length; } catch { return 0; } };

/**
 * Pure: a route's accepts tailored to one network. `standard` is the list the
 * standard 402 carries (after the cap), `announced` the route's list before
 * the cap. The hinted network's accepts (from `announced`, so one the cap cut
 * is back) lead, the standard list's others follow in their order, then the
 * cap; the tailored list is never larger in bytes than the standard one (the
 * tail gives way first, never a hinted accept), so every header budget the
 * standard list was fitted to holds. The output schema the standard list's
 * first accept declares moves to the tailored first accept. Returns
 * `standard` itself when the network has no accept or already leads it.
 */
export function tailorAccepts(standard, announced, network) {
  if (!Array.isArray(standard) || !network) return standard;
  const src = Array.isArray(announced) ? announced : standard;
  const hinted = src.filter((a) => a && a.network === network);
  if (!hinted.length) return standard;
  const inStandard = standard.filter((a) => a && a.network === network).length;
  if (inStandard === hinted.length && standard.slice(0, inStandard).every((a) => a && a.network === network)) return standard;
  const schema = standard[0]?.outputSchema;
  const bare = (a) => { if (a?.outputSchema === undefined) return a; const { outputSchema: _s, ...rest } = a; return rest; };
  let out = capAccepts([...hinted.map(bare), ...standard.filter((a) => a && a.network !== network).map(bare)]);
  const budget = bytesOf(standard);
  const withSchema = (list) => (schema !== undefined && list.length ? [{ ...list[0], outputSchema: schema }, ...list.slice(1)] : list);
  while (bytesOf(withSchema(out)) > budget) {
    let i = out.length - 1;
    while (i >= 0 && out[i]?.network === network) i--;
    if (i < 0) break;
    out = [...out.slice(0, i), ...out.slice(i + 1)];
  }
  return withSchema(out);
}

// ---- The route's options, tagged by the paywall -----------------------------
// The paywall tags each route's accepts array (the object the vendor reads
// per request) with how to build the route's announced list. A rail restored
// after boot rebuilds the arrays, so the tags and their memos go with them.
const SOURCES = new WeakMap();

/** Tag a route's accepts array with its announced-list builder. Returns the array. */
export function tagTailorSource(accepts, announcedOf) {
  if (Array.isArray(accepts) && typeof announcedOf === "function") SOURCES.set(accepts, { announcedOf, announced: null, offered: null, cut: null, tailored: new Map() });
  return accepts;
}

function sourceState(src, standard) {
  if (!src.announced) {
    let a;
    try { a = src.announcedOf(); } catch { a = null; }
    src.announced = Array.isArray(a) ? a : standard;
    src.offered = new Set(src.announced.map((x) => x?.network).filter((n) => typeof n === "string"));
    const kept = new Set(standard.map((x) => x?.network));
    src.cut = new Set([...src.offered].filter((n) => !kept.has(n)));
  }
  return src;
}

/** The options one request's requirements are built from: `options` itself
 *  unless the request names (or, on a paid retry, pays on) a network the
 *  route offers that the standard list does not lead with. Records the
 *  network on the request (req.__a402NetworkHint) when it tailors. */
export function tailoredOptionsFor(options, req) {
  const src = Array.isArray(options) ? SOURCES.get(options) : null;
  if (!src || !req || typeof req !== "object") return options;
  const raw = networkHintRaw(req);
  let network = null;
  if (raw) network = resolveNetworkHint(raw, sourceState(src, options).offered);
  else {
    const h = req.headers || {};
    if (h["payment-signature"] === undefined && h["x-payment"] === undefined) return options;
    const st = sourceState(src, options);
    if (!st.cut.size) return options;
    const paid = paymentNetworkOf(req);
    network = paid && st.cut.has(paid) ? paid : null;
  }
  if (!network) return options;
  let out = src.tailored.get(network);
  if (!out) { out = tailorAccepts(options, src.announced, network); src.tailored.set(network, out); }
  if (out !== options) { try { req.__a402NetworkHint = network; } catch { /* a frozen request keeps the standard read */ } }
  return out;
}

const PATCHED = Symbol.for("agent402.networkHintTailor");
/** Wrap the resource server's option builder with the tailoring above. Install
 *  it LAST (outermost), so the option filters installed before it (CASHCAT,
 *  BNB Chain, the Algorand sub-cent gate) see the tailored list. Idempotent. */
export function installNetworkHintTailor(ResourceServerClass) {
  const proto = ResourceServerClass?.prototype;
  if (!proto || typeof proto.buildPaymentRequirementsFromOptions !== "function") return false;
  if (proto.buildPaymentRequirementsFromOptions[PATCHED]) return false;
  const orig = proto.buildPaymentRequirementsFromOptions;
  const build = async function buildPaymentRequirementsFromOptions(paymentOptions, context) {
    let opts = paymentOptions;
    try { opts = tailoredOptionsFor(paymentOptions, context?.adapter?.req); } catch { opts = paymentOptions; }
    return orig.call(this, opts, context);
  };
  for (const sym of Object.getOwnPropertySymbols(orig)) build[sym] = orig[sym];
  build[PATCHED] = true;
  proto.buildPaymentRequirementsFromOptions = build;
  return true;
}
