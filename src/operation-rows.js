// ONE OPERATION, ONE ROW. A seller's listing is merged from its manifest, its
// OpenAPI and the registries, and two of those can describe one operation in
// ways the merges do not meet on:
//   - a template spelled differently: "/v1/block/{id}", "/v1/block/:id" and
//     "/v1/block/%7Bid%7D" are one route to a buyer;
//   - a registry row that names no verb (it is guessed as POST) on a route
//     whose document declares GET and POST: the guess joins neither, and the
//     POST is then listed twice, at the registry's price and the seller's.
// foldOperationRows runs where every entry is stored (IndexCache.set), so a
// crawl, a warm start and a pull all hold one row per operation, and an entry
// an earlier build stored comes out right without a new read of the seller.
//
// What stays apart: another verb, another query ("?plan=pro" and
// "?plan=starter" are two products), a template of another name, a route the
// seller's own documents give two prices, and several
// tools sold on one endpoint (a registry that records one URL with several
// prices or descriptions: POST /mcp), which no rule here may merge.
//
// The folded row keeps the seller's own spelling and words, the registry's
// settlement history (`quality`, `provenance`), up to 64 networks and payees, and
// the newest reading of each kind. Price, in the index's own order: a live
// 402, then the seller's declared price, then the registry's. A registry price
// that differs is kept beside it as `priceConflict` with both observations, as
// the OpenAPI merge does. No price is made up: it is always one of the rows'.
import { createHash } from "node:crypto";
import { priceToMicroUsd } from "./price-usd.js";

const MAY_RESPELL = /%7[Bb]|\/:|\/(?:\?|$)/;
const TEMPLATE_SEGMENT = /^(?:\{([^{}/]{1,200})\}|:([A-Za-z_][A-Za-z0-9_]*)|%7[Bb]([^%/]{1,200})%7[Dd])$/;
/** One route as operations are compared: every template segment as "{name}",
 *  an escaped brace as a brace, no trailing slash, the query as written. */
export function operationRoute(route) {
  const r = typeof route === "string" ? route : "";
  if (!MAY_RESPELL.test(r)) return r;
  const q = r.indexOf("?");
  const path = q < 0 ? r : r.slice(0, q);
  const out = path.split("/").map((s) => {
    const m = TEMPLATE_SEGMENT.exec(s);
    return m ? `{${m[1] ?? m[2] ?? m[3]}}` : s.replace(/%7[Bb]/g, "{").replace(/%7[Dd]/g, "}");
  }).join("/");
  return (out.length > 1 && out.endsWith("/") ? out.slice(0, -1) : out) + (q < 0 ? "" : r.slice(q));
}
const verbOf = (t) => String(t.method || "GET").toUpperCase();
const isRegistry = (t) => t.provenance === "bazaar";
const micro = (t) => priceToMicroUsd(t.price) ?? null;
// What a document says of the price: the amount, that it varies by request, or nothing.
const says = (t) => micro(t) ?? (t.pricing !== undefined ? "varies" : null);
const priced = (t) => micro(t) > 0;
// A price the seller's own 402 gave: one carried to fill a gap has no age.
const liveQuote = (t) => t.quoteSource === "live-402" && priced(t) && Number(t.quoteObservedAt) > 0 && t.quoteCarriedForward !== true;
const empty = (v) => v === undefined || v === null || v === "" || (typeof v === "object" && (Array.isArray(v) ? v.length === 0 : Object.keys(v).length === 0));
const wordsOf = (t) => String(t.description || "").trim();
// Very long strings of one length can share a hash inside a Map, which then
// compares them one by one: a long text is keyed by its digest.
const wordsKey = (s) => (s.length > 1_000 ? `${s.length} ${createHash("sha256").update(s).digest("hex")}` : `: ${s}`);
const named = (t) => typeof t.name === "string" && t.name !== "" && t.name !== t.route && !t.name.startsWith("/");
const payToSource = (t, net) => {
  const s = t.payToSourceByNetwork?.[net];
  return s === "live" || s === "origin" || s === "registry" ? s : isRegistry(t) ? "registry" : "origin";
};
/** The most networks a folded row holds. A fold reads what the rows before it
 *  gathered, so without a bound a document that spells one route many ways,
 *  each on networks of its own, costs the square of its rows. */
export const MAX_FOLDED_NETWORKS = 64;
const PAYEE_RANK = { registry: 0, origin: 1, live: 2 };

// Fields that stand or fall together: the folded row takes each group whole
// from one row, never one row's price with another's reading of it.
const PRICE_FIELDS = ["price", "pricing", "quoteSource", "quoteObservedAt", "quoteCarriedForward", "quoteRetiredAt", "freeObservedAt"];
const NETWORK_READ = ["networksVerifiedAt", "networksVerifiedMethod"];
const ASK_FIELDS = ["unpaidAskedAt", "unpaidRetryAt", "unpaidAskedDeclared"];
const HOLD_FIELDS = ["quoteRefusedUntil", "quoteRefusals"];
const CONTRACT_FIELDS = ["requestContract", "responseContract", "sellerDocsUrl"];
const takeGroup = (out, fields, from) => { for (const k of fields) { if (from[k] === undefined) delete out[k]; else out[k] = from[k]; } };
const later = (a, b, k) => ((Number(b[k]) || 0) > (Number(a[k]) || 0) ? b : a);

/** One row for two rows of one operation: `own` is the seller's (or the first
 *  of two), `other` the one folded into it. Neither input is changed.
 *  `lent`: the other's price belongs to another verb of the route. */
function foldTwo(own, other, lent = false) {
  const registry = isRegistry(other) && !isRegistry(own);
  const out = { ...other };
  // What a registry records never speaks for the seller's contract or links.
  if (registry) for (const k of CONTRACT_FIELDS) delete out[k];
  for (const k of Object.keys(own)) if (!empty(own[k]) || !Object.hasOwn(out, k)) out[k] = own[k];
  // `provenance` says a settled payment is on record; it stays, as on every row the OpenAPI merge joins.
  if (isRegistry(other)) out.provenance = other.provenance;
  if (!named(own) && named(other)) out.name = other.name;
  if (empty(own.tags) && !empty(other.tags)) out.category = other.category;
  // The seller's own spelling: the brace form when either row has it.
  const braces = [own, other].find((t) => !/%7[Bb]|\/:/.test(t.route) && !/.\/(?:\?|$)/.test(t.route));
  const spelt = braces || own;
  out.route = spelt.route;
  if (!named(out)) out.name = spelt.name;
  if (typeof spelt.slug === "string" && /%7[Bb]|(^|-):/.test(String(out.slug))) out.slug = spelt.slug;
  if (!own.methodInferred || !other.methodInferred) delete out.methodInferred;
  if (own.declared === true || other.declared === true) out.declared = true;
  if (own.manifestListed === true || other.manifestListed === true) out.manifestListed = true;

  // Price.
  const a = micro(own), b = lent ? null : micro(other);
  const live = (lent ? [own] : [own, other]).filter(liveQuote).sort((x, y) => (Number(y.quoteObservedAt) || 0) - (Number(x.quoteObservedAt) || 0))[0];
  const from = live || (a != null || (own.pricing !== undefined && !registry) || b == null ? own : other);
  takeGroup(out, PRICE_FIELDS, from);
  if (out.price === undefined) out.price = null;
  const paid = own.paid ?? other.paid;
  if (priced(out) && (registry || paid !== undefined)) out.paid = true;
  else if (paid !== undefined) out.paid = paid;
  if (registry && a != null && b != null && a !== b) {
    out.priceConflict = true;
    out.priceResolvedFrom = live ? "live" : "origin";
    out.priceObservations = { bazaar: b / 1e6, origin: a / 1e6 };
  }

  // Networks and payees.
  const verified = later(own, other, "networksVerifiedAt");
  takeGroup(out, NETWORK_READ, verified);
  // A verb the live read covered offers what its 402 offered: a chain only
  // the registry still records is one the seller has since left.
  const ownNets = Array.isArray(own.networks) ? own.networks : [], otherNets = Array.isArray(other.networks) ? other.networks : [];
  const ownRead = registry && ownNets.length > 0 && Number(own.networksVerifiedAt) > 0 && String(own.networksVerifiedMethod || "").toUpperCase() === verbOf(own);
  const nets = (ownRead ? ownNets : [...new Set([...ownNets, ...otherNets])]).slice(0, MAX_FOLDED_NETWORKS);
  if (nets.length) out.networks = nets;
  const payTo = {}, sources = {};
  let payees = 0;
  for (const t of [own, other]) {
    for (const [net, addr] of Object.entries(t.payToByNetwork || {})) {
      const s = payToSource(t, net), known = Object.hasOwn(payTo, net);
      if (!known && payees >= MAX_FOLDED_NETWORKS) continue;
      if (!known) payees++;
      if (!known || PAYEE_RANK[s] > PAYEE_RANK[sources[net]]) { payTo[net] = addr; sources[net] = s; }
    }
  }
  if (Object.keys(payTo).length) { out.payToByNetwork = payTo; out.payToSourceByNetwork = sources; }

  // The newest reading of each other kind.
  takeGroup(out, ASK_FIELDS, later(own, other, "unpaidAskedAt"));
  takeGroup(out, HOLD_FIELDS, later(own, other, "quoteRefusedUntil"));
  takeGroup(out, ["liveProvenAt"], later(own, other, "liveProvenAt"));
  takeGroup(out, ["quality"], (Number(other.quality?.calls30d) || 0) > (Number(own.quality?.calls30d) || 0) || !own.quality ? other : own);
  return out;
}

/** The rows of one operation as listed: one row, or the rows as they came
 *  when they are different offers. */
function foldGroup(rows, pricedElsewhere) {
  const docs = [], offers = [], offerAt = new Map();
  for (const t of rows) {
    if (!isRegistry(t)) { docs.push(t); continue; }
    const offer = `${micro(t)} ${wordsKey(wordsOf(t))}`, same = offerAt.get(offer);
    if (same === undefined) { offerAt.set(offer, offers.length); offers.push(t); } else offers[same] = foldTwo(offers[same], t);
  }
  let own = null;
  const apart = [];
  for (const t of docs) {
    // The seller's two documents name one route, spelled alike or not: one
    // operation. At two prices both stay listed, since neither is known to be
    // the one asked and a buyer should see both.
    if (!own) own = t;
    else if (says(own) === says(t) || says(own) == null || says(t) == null) own = foldTwo(own, t);
    else apart.push(t);
  }
  if (own && !apart.length && offers.length === 1) {
    // A guessed verb whose price the seller asks on another verb of the route:
    // the settled call was that one's, and the free verb stays free.
    const reg = offers[0];
    return [foldTwo(own, reg, reg.methodInferred === true && own.paid === false && micro(own) == null && pricedElsewhere(own))];
  }
  return [...(own ? [own] : []), ...apart, ...offers];
}

/** `tools` with one row per operation; the same list when every row already is one. */
export function foldOperationRows(tools) {
  if (!Array.isArray(tools) || tools.length < 2) return tools;
  const first = new Map(); // operation -> index, or the list of indexes
  let groups = null;
  for (let i = 0; i < tools.length; i++) {
    const t = tools[i];
    if (!t || typeof t !== "object" || typeof t.route !== "string") continue;
    const key = `${verbOf(t)} ${operationRoute(t.route)}`;
    const at = first.get(key);
    if (at === undefined) first.set(key, i);
    else if (typeof at === "number") { const g = [at, i]; first.set(key, g); (groups ||= []).push(g); }
    else at.push(i);
  }
  if (!groups) return tools;
  let pricedVerbs = null; // route -> the verbs the seller prices on it, read once, for a doubtful group only
  const pricedElsewhere = (own) => {
    if (!pricedVerbs) {
      pricedVerbs = new Map();
      for (const t of tools) if (t && typeof t === "object" && typeof t.route === "string" && !isRegistry(t) && priced(t)) {
        const r = operationRoute(t.route);
        if (!pricedVerbs.has(r)) pricedVerbs.set(r, new Set());
        pricedVerbs.get(r).add(verbOf(t));
      }
    }
    return [...(pricedVerbs.get(operationRoute(own.route)) || [])].some((v) => v !== verbOf(own));
  };
  const at = new Map(), gone = new Set(); // index -> the rows listed there
  for (const g of groups) {
    const rows = g.map((i) => tools[i]);
    // A row that cannot be read is left for the reader that contains it.
    let kept;
    try { kept = foldGroup(rows, pricedElsewhere); } catch { continue; }
    if (kept.length === rows.length) continue;
    at.set(g[0], kept);
    for (const i of g) gone.add(i);
  }
  if (!at.size) return tools;
  const out = [];
  for (let i = 0; i < tools.length; i++) {
    const kept = at.get(i);
    if (kept) for (const t of kept) out.push(t);
    else if (!gone.has(i)) out.push(tools[i]);
  }
  return out;
}
