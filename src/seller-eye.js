// THE SELLER'S-EYE CHECK. A seller reads its own record (GET /api/index?seller=,
// the reputation summary on it, the seller tools that read the same rows) and
// compares it with the documents it published. Most of what sellers reported to
// us in the last two months was found exactly that way: a route listed on a
// testnet the seller does not serve, a dropped documentation link, a price
// missing, a per-request price shown as fixed, a route the seller withdrew
// still listed, a free GET carrying the POST's price, a template route listed
// twice, a settled history read at a wallet the scan never covered, a paywall
// probe that did not send the seller's own example. This check does the same
// reading on a schedule, before a seller has to.
//
// It compares two things this server already holds, and makes NO request to a
// seller: the record as the seller is served it (the ?seller= answer, built by
// the same code, a part per turn) and what the crawl kept of the seller's own
// documents (src/x402-index.js sellerEyeEvidence: the packed manifest a
// validator-sending seller's entry keeps, derived again by the crawl's reader;
// the OpenAPI rows derived from its document; the published examples; the gone
// and withdrawn marks), plus the MPP challenges the MPP index kept.
//
// Each rule is named (SELLER_EYE_RULES) and reads only those two inputs. A
// mismatch is counted per seller and rule on the operator route
// (/__operator/seller-eye.json); /api/gateway-status carries one word,
// `sellerEye`: attention when one seller's mismatches were found on two checks
// of it in a row, ok otherwise, idle before the first check, off when switched
// off. No figure is public. SELLER_EYE_RULES_OFF (a comma list of rule names)
// keeps a rule counted on the operator route and out of the word.
//
// The pass runs in slices of the index's shared background turn
// (backgroundSliceUntil), a seller's record read SELLER_EYE_CHUNK_ROWS rows per
// slice, and stops when its CPU budget for the run (SELLER_EYE_RUN_CPU_MS) is
// spent; the next run starts where it stopped.
import { performance } from "node:perf_hooks";
import { priceToMicroUsd } from "./price-usd.js";
import { contained } from "./contained-turn.js";
import { pushAll } from "./spread-safe.js";
import { operationRoute } from "./operation-rows.js";
import { unescapeTemplateSegments } from "./template-path.js";

/** Rule -> the sentence the operator route prints beside its count. */
export const SELLER_EYE_RULES = Object.freeze({
  "route-malformed": "a served route is not a path the seller could have written (no leading slash, white space, or an unparsed value such as [object Object])",
  "route-escaped-template": "a served route holds an escaped template segment (%7B...%7D) instead of the seller's {name}",
  "route-duplicate": "two served rows describe one operation (one verb, one route once templates are read alike, one query); several tools a registry records on one URL, each with its own price or words, are several offers",
  "route-missing": "a route the seller's own document declares is not served, and no gone or withdrawn mark, tool cap or listing rule explains it",
  "route-withdrawn-listed": "a served row carries a gone or withdrawn mark that takes it out of the listing",
  "declared-unbacked": "a served row says declared while none of the seller's held documents names its route",
  "price-differs": "a served price is none of the prices the seller's own documents (or its own latest live 402) state for that verb",
  "price-borrowed": "a served row the seller prices nowhere carries the price the seller states for another verb on the same path",
  "pricing-per-request": "the seller declares the route priced per request and the served row reads as a fixed price",
  "network-missing": "a network the seller's own document names for a route is not among the served row's networks",
  "docs-dropped": "the seller's OpenAPI documentation link for a route is not served on an unflagged row",
  "text-garbage": "served text holds an unparsed value ([object Object], undefined, null, NaN) the seller's own text does not",
  "verdict-network-unknown": "a row reads network_unknown while the seller's document or its live 402 names networks",
  "verdict-payto-unmeasured": "a row reads evidence_payto_mismatch while the wallet its live 402 names was never measured (a wallet the settlement scan read and found unpaid is measured)",
  "paywall-example-unsent": "the paywall reading is probe_malformed from a request without the example the seller publishes for that route",
  "recheck-measured-without-verdict": "the reputation re-check reads measured while no paywall verdict was ever taken",
  "mpp-offers-differ": "an MPP seller's served payment offers differ from the challenge the MPP index read",
});
export const SELLER_EYE_RULE_NAMES = Object.freeze(Object.keys(SELLER_EYE_RULES));
/** The CPU one seller's comparison may take in a run. */
export const SELLER_EYE_SELLER_CPU_MS = 3_000;
/** The examples kept per seller on the operator route. */
export const SELLER_EYE_EXAMPLES_MAX = 5;

// ---------------------------------------------------------------- reading routes
const TEMPLATE_ESCAPED = /%7B|%7D/i;
const GARBAGE_TEXT = /\[object [A-Za-z]+\]/;
const GARBAGE_WHOLE = new Set(["undefined", "null", "nan"]);
const GARBAGE_SEGMENT = /(^|\/)(undefined|null|NaN)(\/|$)/;
/** A route path as the check compares it: no query, no trailing slash, an
 *  escaped {name} segment read as written, and every template segment
 *  ({name} or :name) as "{}" so two spellings of one template meet. */
export function routeKey(route) {
  let p = String(route ?? "").split("?")[0].split("#")[0];
  p = p.replace(/%7B([A-Za-z0-9_-]{1,40})%7D/gi, "{$1}");
  const segs = p.split("/").map((s) => (/^\{[^{}/]*\}$/.test(s) || /^:[A-Za-z_][A-Za-z0-9_]*$/.test(s) ? "{}" : s));
  let out = segs.join("/");
  if (out.length > 1) out = out.replace(/(?<!\/)\/+$/, "");
  return out || "/";
}
/** Whether two route keys name one route: equal, or every segment equal or a
 *  template on either side. */
export function keysMeet(a, b) {
  if (a === b) return true;
  const x = a.split("/"), y = b.split("/");
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i] && x[i] !== "{}" && y[i] !== "{}") return false;
  return true;
}
// Work between two steps, in compared keys (a long key counts for more): well
// under a millisecond.
const STEP_WORK = 500;
const runWhole = (steps) => { for (;;) { const r = steps.next(); if (r.done) return r.value; } };
/** Route keys with their items, looked up by a key in one pass over the items
 *  that can meet it: the exact key, and the keys with a template segment of
 *  the same length (a lookup key with a template reads every key of its length). */
export class KeyIndex {
  #exact = new Map();
  #templated = new Map(); // segment count -> [[key, item]]
  #byLength = new Map(); // segment count -> [[key, item]]
  add(key, item) {
    const n = key.split("/").length;
    const push = (m) => { let l = m.get(n); if (!l) { l = []; m.set(n, l); } l.push([key, item]); };
    let l = this.#exact.get(key);
    if (!l) { l = []; this.#exact.set(key, l); }
    l.push(item);
    if (key.includes("{}")) push(this.#templated);
    push(this.#byLength);
  }
  #pool(key) { const n = key.split("/").length; return (key.includes("{}") ? this.#byLength.get(n) : this.#templated.get(n)) || []; }
  /** Every item whose key meets `key` (keysMeet), each once. */
  meeting(key) { return runWhole(this.meetingSteps(key)); }
  /** The same in steps: a lookup may read every key of its length. */
  *meetingSteps(key) {
    const out = new Set(this.#exact.get(key) || []);
    let work = 0;
    for (const [k, item] of this.#pool(key)) {
      if ((work += 1 + k.length / 100) >= STEP_WORK) { work = 0; yield; }
      if (k !== key && keysMeet(k, key)) out.add(item);
    }
    return [...out];
  }
  has(key) { return runWhole(this.hasSteps(key)); }
  *hasSteps(key) {
    if (this.#exact.has(key)) return true;
    let work = 0;
    for (const [k] of this.#pool(key)) {
      if ((work += 1 + k.length / 100) >= STEP_WORK) { work = 0; yield; }
      if (keysMeet(k, key)) return true;
    }
    return false;
  }
}
const pathOnly = (route) => route.split("?")[0];
/** The query of a route as written, "" without one. */
const queryOf = (route) => { const i = String(route ?? "").indexOf("?"); return i < 0 ? "" : String(route).slice(i + 1); };
/** The declared rows that speak for a served route, of those on its path: the
 *  ones that name this very query, else the path with no query on one side or
 *  the other, else a template it fits. Two queries are two products, and a
 *  path the seller names itself is not its neighbor's "{id}". */
function speaksFor(rows, key, query) {
  const onKey = rows.filter((x) => x.key === key);
  if (!onKey.length) return rows;
  const exact = onKey.filter((x) => x.query === query);
  return exact.length ? exact : onKey.filter((x) => !x.query || !query);
}
/** The distinct offers (price and words) among the registry's rows of one operation. */
function registryOffers(rows) {
  const out = new Set();
  for (const s of rows || []) if (s.source === "registry") out.add(`${priceToMicroUsd(s.price) ?? null} ${s.sellerProvided?.description ?? s.description ?? ""}`);
  return out;
}
/** How many of the rows served for one operation are one too many. Rows the
 *  registry records on one URL at their own price or in their own words (the
 *  tools of one MCP endpoint) are offers of their own, beside the endpoint's
 *  own row; so are the prices one of the seller's documents itself gives one
 *  route (`statedPrices`, how many). Two prices from two sources are not. */
function extraRows(rows, statedPrices = 1, statedNames = 1) {
  if (rows.length < 2) return 0;
  const priceOf = (s) => priceToMicroUsd(s.price) ?? null;
  const offers = registryOffers(rows), docs = rows.filter((s) => s.source !== "registry");
  const prices = new Set(docs.map(priceOf));
  const own = !docs.length ? 0 : new Set(docs.map((s) => s.route)).size === 1 && !prices.has(null) ? Math.min(prices.size, Math.max(1, statedPrices)) : 1;
  return rows.length - Math.max(1, Math.min(statedNames, new Set(docs.map((s) => operationRoute(s.route))).size), offers.size > 1 || own > 1 ? offers.size + own : 1);
}
const upper = (m) => (typeof m === "string" ? m.toUpperCase() : "");
const garbageText = (v) => typeof v === "string" && (GARBAGE_TEXT.test(v) || GARBAGE_WHOLE.has(v.trim().toLowerCase()));
function malformedRoute(route) {
  if (typeof route !== "string" || !route.startsWith("/")) return true;
  if (/\s/.test(route)) return true;
  return /\[object|%5Bobject|object%20/i.test(route) || GARBAGE_SEGMENT.test(route.split("?")[0]);
}
function servedTexts(row) {
  const out = [row.name, row.description, row.slug];
  const env = row.sellerProvided;
  if (env && typeof env === "object") for (const v of Object.values(env)) if (typeof v === "string") out.push(v);
  return out.filter((v) => typeof v === "string");
}

/**
 * One seller's record (`view`: the ?seller= answer as served) against what the
 * crawl holds of its documents (`evidence`: sellerEyeEvidence's answer, or
 * null when nothing is held), with the router's settlement evidence for the
 * seller (`binding`, its `byWallet` Map, or null) and `measured(wallet)`,
 * whether the settlement scan read that wallet (one it found unpaid holds no
 * evidence in the binding). Answers the mismatches as
 * [{ rule, method, route }]. Pure: reads only its arguments.
 */
export function checkSellerView(args) { return runWhole(checkSellerSteps(args)); }
/** checkSellerView in steps, for the scheduled run. */
export function* checkSellerSteps({ view, evidence = null, binding = null, measured = null } = {}) {
  const out = [];
  const add = (rule, method = null, route = null) => out.push({ rule, method: method || null, route: typeof route === "string" ? route.slice(0, 200) : null });
  if (!view || typeof view !== "object") return out;
  const served = Array.isArray(view.tools) ? view.tools.filter((t) => t && typeof t === "object") : [];
  const ev = evidence && typeof evidence === "object" ? evidence : null;
  let at = 0;
  const pause = () => ++at % 200 === 0;
  const declaredKeyed = []; // each declared row with its keys
  for (const doc of ev ? [ev.manifestRows, ev.openapiRows] : []) for (const d of doc || []) {
    if (pause()) yield;
    if (d && typeof d.route === "string") declaredKeyed.push({ d, key: routeKey(d.route), query: queryOf(d.route), method: upper(d.method) });
  }
  // The stored rows, by verb and path as stored (the served row names the same).
  const stored = new Map();
  for (const r of ev?.stored || []) { if (pause()) yield; if (r && typeof r.route === "string") stored.set(`${upper(r.method)} ${r.route}`, r); }
  // Declared rows by key, verb-exact first.
  const declaredIdx = new KeyIndex();
  for (const x of declaredKeyed) { if (pause()) yield; declaredIdx.add(x.key, x); }
  const declaredRouteIdx = new KeyIndex();
  if (ev) {
    for (const x of declaredKeyed) { if (pause()) yield; declaredRouteIdx.add(x.key, x.key); }
    for (const r of ev.openapiRoutes || []) { if (pause()) yield; const k = routeKey(r); declaredRouteIdx.add(k, k); }
  }

  // What the registries record, by verb and route: a price found there is the registry's own word.
  const registryPrices = new Set((ev?.registryRows || []).map((r) => `${upper(r.method)} ${operationRoute(r.route)} ${r.micro}`));
  const operations = new Map(); // verb, route and query -> the rows served for it
  const operationOf = (s) => `${upper(s.method)} ${routeKey(operationRoute(s.route))}?${queryOf(s.route)}`;
  for (const s of served) { if (pause()) yield; const k = operationOf(s), rows = operations.get(k); if (rows) rows.push(s); else operations.set(k, [s]); }
  const servedIdx = new KeyIndex();
  for (const s of served) {
    if (pause()) yield;
    const method = upper(s.method);
    const route = s.route;
    if (malformedRoute(route)) add("route-malformed", method, route);
    if (typeof route === "string" && unescapeTemplateSegments(pathOnly(route)) !== pathOnly(route)) add("route-escaped-template", method, route);
    const key = routeKey(route);
    servedIdx.add(key, key);
    // The declared rows on this path (any verb), the verb's own first.
    const onPath = ev ? yield* declaredIdx.meetingSteps(key) : [];
    const query = queryOf(route);
    const ownVerb = speaksFor(onPath.filter((x) => x.method === method), key, query);
    // One of several offers a registry records on this endpoint: its price is its own.
    const oneOffer = s.source === "registry" && registryOffers(operations.get(operationOf(s))).size > 1;
    const raw = typeof route === "string" ? stored.get(`${method} ${route}`) : null;
    const ownText = raw ? raw.texts.join("\n") : "";
    if (servedTexts(s).some((v) => garbageText(v) && !ownText.includes(v.trim()))) add("text-garbage", method, route);
    if (!ev) continue;
    if (typeof route === "string" && typeof ev.leaves === "function" && ev.leaves(method, route, s.declared !== false)) add("route-withdrawn-listed", method, route);
    if (ev.documentsHeld && s.declared === true && !(yield* declaredRouteIdx.hasSteps(key))) add("declared-unbacked", method, route);
    const own = ownVerb.map((x) => x.d);
    const servedMicro = priceToMicroUsd(s.price) ?? null;
    // Every price the seller states for this verb: its manifest may name the
    // route bare and its OpenAPI price it, or the two may disagree.
    // An entry for this very query that states no price leaves it to the path's.
    let stated = new Set(own.map((x) => x.micro).filter((m) => m != null));
    if (!stated.size && query) stated = new Set(onPath.filter((x) => x.method === method && x.key === key && !x.query && x.d.micro != null).map((x) => x.d.micro));
    if (own.length) {
      if (!stated.size && own.some((x) => x.perRequest)) {
        if (s.pricing !== "per-request") add("pricing-per-request", method, route);
      } else if (s.priceConflict !== true && !oneOffer) {
        // The seller's latest live 402 is its own newer word on this verb's
        // price; otherwise its documents are.
        const expected = raw?.live ? new Set(raw.micro != null ? [raw.micro] : []) : stated;
        if (expected.size && !expected.has(0) && !expected.has(servedMicro)) add("price-differs", method, route);
      }
      const have = new Set(Array.isArray(s.networks) ? s.networks : []);
      // A live 402 this verb gave is the seller's newer word on its chains.
      if (!raw?.networksRead && own.some((x) => x.networks.some((n) => !have.has(n)))) add("network-missing", method, route);
    }
    // A documentation link any of the seller's documents gives this verb.
    if (!s.sellerDocsUrl && s.untrustedContent !== true && ownVerb.some((x) => x.d.docsUrl)) add("docs-dropped", method, route);
    // A price the seller states for another verb on this path, on a row whose
    // own verb the seller prices nowhere and no live 402 priced.
    // Not a borrowed price: one the registry records for this verb, and one the
    // seller gives a route without naming a verb (it speaks for every verb).
    if (servedMicro != null && servedMicro > 0 && !raw?.live && !registryPrices.has(`${method} ${operationRoute(route)} ${servedMicro}`) && !stated.size && !own.some((x) => x.perRequest)) {
      const lenders = speaksFor(onPath.filter((x) => x.method !== method), key, query).filter((x) => x.d.micro === servedMicro);
      if (lenders.length && !lenders.some((x) => x.d.verbInferred) && ownVerb.length) add("price-borrowed", method, route);
    }
    if (s.routerDispatchReason === "network_unknown" && (own.some((x) => x.networks.length) || (raw && raw.networks.length))) add("verdict-network-unknown", method, route);
    const byChain = s.routerDispatchByChain && typeof s.routerDispatchByChain === "object" ? s.routerDispatchByChain : {};
    if (byChain.base?.detail === "evidence_payto_mismatch") {
      const live = String(raw?.payToBase || view.payToByNetwork?.["eip155:8453"] || "").toLowerCase();
      const wallets = binding?.byWallet instanceof Map ? [...binding.byWallet.keys()].map((w) => String(w).toLowerCase()) : [];
      if (live && !wallets.includes(live) && !(typeof measured === "function" && measured(live))) add("verdict-payto-unmeasured", method, route);
    }
  }

  // What ONE of the seller's documents says of an operation served twice: its
  // prices, and how many template names it gives the route (it sells that many
  // things there; two names from two documents are one route). Each document is
  // read once.
  const stated = new Map(); // operation -> { prices, names }, the larger of the two documents' counts
  for (const [k, rows] of operations) { if (pause()) yield; if (rows.length > 1) stated.set(k, { prices: 0, names: 1 }); }
  if (stated.size) for (const doc of [ev?.manifestRows, ev?.openapiRows]) {
    const said = new Map();
    for (const d of doc || []) {
      if (pause()) yield;
      if (!d || typeof d.route !== "string") continue;
      const k = operationOf(d);
      if (!stated.has(k)) continue;
      let x = said.get(k);
      if (!x) { x = { prices: new Set(), names: new Set() }; said.set(k, x); }
      if (d.micro != null) x.prices.add(d.micro);
      x.names.add(operationRoute(d.route));
    }
    for (const [k, x] of said) { if (pause()) yield; const o = stated.get(k); o.prices = Math.max(o.prices, x.prices.size); o.names = Math.max(o.names, x.names.size); }
  }
  for (const [k, rows] of operations) {
    if (pause()) yield;
    if (rows.length < 2) continue;
    const { prices, names } = stated.get(k);
    for (let n = extraRows(rows, prices, names); n > 0; n--) add("route-duplicate", upper(rows[rows.length - n].method), rows[rows.length - n].route);
  }

  if (ev) {
    // Every declared route is served, unless the listing's own rules leave it
    // out: a capped or truncated list, the seller's gone or withdrawn marks.
    if (!view.toolsTruncated && !view.toolsCapped && !ev.redirected) {
      const reported = new Set();
      // What the crawl itself left out by a listing rule, as it was read then:
      // the manifest that said so (its free endpoints, a testnet) may not be held.
      const leftOut = new Set(Array.isArray(ev.leftOut) ? ev.leftOut : []);
      for (const { d, key, method } of declaredKeyed) {
        if (leftOut.has(`${method} ${pathOnly(d.route)}`)) continue;
        if (pause()) yield;
        if (d.optional === true || (yield* servedIdx.hasSteps(key))) continue;
        if (typeof ev.leaves === "function" && ev.leaves(method, d.route, true)) continue;
        const k = `${method} ${key}`;
        if (reported.has(k)) continue;
        reported.add(k);
        add("route-missing", method, d.route);
      }
    }
    // The paywall reading said our request was malformed, from a request that
    // did not carry the example the seller publishes for that route.
    const pw = ev.paywall;
    if (pw && pw.reason === "probe_malformed" && typeof pw.error === "string" && !/declared example|outside our size bounds/.test(pw.error)) {
      let path = null;
      try { path = new URL(String(pw.url)).pathname; } catch { path = null; }
      const row = path ? served.find((s) => typeof s.route === "string" && (path === s.route || path.endsWith(s.route))) : null;
      if (row && typeof ev.hasExample === "function" && ev.hasExample(upper(row.method), row.route)) add("paywall-example-unsent", upper(row.method), row.route);
    }
    const rep = view.reputation;
    const noVerdict = !pw || (pw.ok !== true && pw.ok !== false);
    if (rep?.recheck?.status === "measured" && !rep.metrics?.paywallUptime?.lastMeasuredAt && noVerdict) add("recheck-measured-without-verdict");
  }
  return out;
}

/** An MPP seller as served (`served`) against the entry the MPP index kept
 *  (`stored`): the payment offers read from its challenge, and the served text. */
export function checkMppSeller({ stored, served } = {}) {
  const out = [];
  if (!stored || typeof stored !== "object" || !served || typeof served !== "object") return out;
  const offerKey = (o) => [o?.method, o?.intent, o?.amount, o?.chainId, o?.currency, o?.recipient].map((x) => String(x ?? "")).join("|");
  const a = (Array.isArray(stored.offers) ? stored.offers : []).map(offerKey).sort();
  const b = (Array.isArray(served.offers) ? served.offers : []).map(offerKey).sort();
  if (a.join("\n") !== b.join("\n")) out.push({ rule: "mpp-offers-differ", method: null, route: null });
  const own = [stored.name, stored.description].filter((x) => typeof x === "string").join("\n");
  const texts = [served.name, served.description];
  const env = served.sellerProvided;
  if (env && typeof env === "object") for (const v of Object.values(env)) if (typeof v === "string") texts.push(v);
  if (texts.some((v) => garbageText(v) && !own.includes(String(v).trim()))) out.push({ rule: "text-garbage", method: null, route: null });
  return out;
}

// ---------------------------------------------------------------- the pass
const envNum = (name, dflt, min = 0) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min && String(process.env[name] ?? "").trim() !== "" ? n : dflt;
};
export const SELLER_EYE_CHUNK_ROWS = 50;
const mutedFromEnv = () => new Set(String(process.env.SELLER_EYE_RULES_OFF || "").split(",").map((s) => s.trim()).filter((s) => Object.hasOwn(SELLER_EYE_RULES, s)));

/**
 * The check's state and pass. `deps`:
 *   origins()                       the index's origins
 *   evidence(origin)                sellerEyeEvidence (async)
 *   head(origin)                    the ?seller= detail with no rows (sellerDetailRange(o, 0, 0))
 *   rows(origin, from, to)          { tools } of the detail's rows from..to (only)
 *   view(detail)                    the ?seller= answer as served for a detail
 *   binding(origin)                 the router's settlement evidence for the origin, or null
 *   measured(wallet)                whether the settlement scan read that wallet (lower case)
 *   mppSellers()                    the MPP index's verified entries
 *   mppServed(entry)                one MPP seller as /api/mpp-index serves it
 *   sliceUntil()                    the end of this slice (performance.now() clock)
 *   nextTurn()                      resolves on a later turn
 */
export function createSellerEye(deps = {}, { cpuBudgetMs = envNum("SELLER_EYE_RUN_CPU_MS", 60_000, 1), chunkRows = SELLER_EYE_CHUNK_ROWS, muted = mutedFromEnv(), log = (m) => console.log(m) } = {}) {
  const sliceUntil = typeof deps.sliceUntil === "function" ? deps.sliceUntil : () => performance.now() + 4;
  const nextTurn = typeof deps.nextTurn === "function" ? deps.nextTurn : () => new Promise((r) => setImmediate(r));
  const bySeller = new Map(); // key -> { at, counts, examples, streak, documents }
  // Operator acknowledgements, per seller: key -> { fingerprint, note, at }.
  // An acknowledged seller leaves the word while its findings stay the ones
  // acknowledged; a change (a new rule, another count) or a clean check
  // drops the acknowledgement, so one seller cannot hold the pager open and
  // a new mismatch still pages. In memory, like the streaks it reads.
  const acks = new Map();
  const fingerprintOf = (counts) => JSON.stringify(Object.keys(counts || {}).filter((rule) => !muted.has(rule)).sort().map((rule) => [rule, counts[rule]]));
  const state = { runs: 0, lastRunAt: 0, lastRunMs: 0, lastRunCpuMs: 0, lastRunSellers: 0, cursor: null, running: null, passes: 0, longestSliceMs: 0, notChecked: 0, notCheckedSellers: [] };

  function record(key, found, documents) {
    const counts = {};
    for (const f of found) counts[f.rule] = (counts[f.rule] || 0) + 1;
    const prev = bySeller.get(key);
    const live = found.some((f) => !muted.has(f.rule));
    bySeller.set(key, { at: Date.now(), counts, examples: found.slice(0, SELLER_EYE_EXAMPLES_MAX), streak: live ? (prev?.streak || 0) + 1 : 0, documents });
    const ack = acks.get(key);
    if (ack && (!live || ack.fingerprint !== fingerprintOf(counts))) acks.delete(key);
  }
  const acknowledged = (key, r) => { const a = acks.get(key); return Boolean(a && a.fingerprint === fingerprintOf(r.counts)); };
  /** Acknowledge one seller's current findings: { ok, seller } or { ok: false, error }. */
  function acknowledge(key, note) {
    const r = bySeller.get(String(key || ""));
    const why = String(note ?? "").trim();
    if (why.length < 3 || why.length > 200) return { ok: false, error: "a note of 3 to 200 characters says what was checked" };
    if (!r || !(r.streak >= 1)) return { ok: false, error: "no seller with current findings under that key" };
    acks.set(String(key), { fingerprint: fingerprintOf(r.counts), note: why, at: Date.now() });
    return { ok: true, seller: String(key) };
  }

  async function runOnce() {
    if (state.running) return state.running;
    state.running = (async () => {
      const t0 = Date.now();
      let cpu = 0, start = performance.now(), until = sliceUntil(), sellers = 0, longest = 0, tooLarge = 0;
      const unread = [];
      const close = () => { const d = performance.now() - start; cpu += d; if (d > longest) longest = d; };
      const open = () => { start = performance.now(); until = sliceUntil(); };
      const tick = async () => { if (performance.now() >= until) { close(); await nextTurn(); open(); } };
      const spent = () => cpu + (performance.now() - start) >= cpuBudgetMs;
      const keys = (deps.origins?.() || []).filter((k) => typeof k === "string").sort();
      await tick();
      const present = new Set(keys);
      for (const k of bySeller.keys()) if (!k.startsWith("mpp:") && !present.has(k)) bySeller.delete(k);
      let i = state.cursor ? keys.findIndex((k) => k > state.cursor) : 0;
      if (i < 0) i = 0;
      let wrapped = false;
      for (let n = 0; n < keys.length && !spent(); n++, i++) {
        if (i >= keys.length) { i = 0; wrapped = true; }
        const origin = keys[i];
        try {
          close();
          const evidence = deps.evidence ? await deps.evidence(origin) : null;
          open();
          const head = deps.head?.(origin);
          if (!head) { state.cursor = origin; continue; }
          await tick();
          const total = Math.max(0, Number(head.toolsReturned) || 0);
          const tools = [];
          let first = null;
          for (let from = 0; from < total; from += chunkRows) {
            const part = deps.rows?.(origin, from, Math.min(total, from + chunkRows));
            const served = deps.view({ ...head, tools: Array.isArray(part?.tools) ? part.tools : [] });
            if (!first) first = served;
            if (Array.isArray(served?.tools)) pushAll(tools, served.tools);
            await tick();
          }
          const view = { ...(first || deps.view({ ...head, tools: [] })), tools };
          const steps = checkSellerSteps({ view, evidence, binding: deps.binding?.(origin) ?? null, measured: deps.measured ?? null });
          // In slices, with a bound per seller: past it the seller keeps no
          // result and the run goes on to the next.
          const from = cpu + (performance.now() - start);
          let step = steps.next();
          while (!step.done && cpu + (performance.now() - start) - from < SELLER_EYE_SELLER_CPU_MS) { await tick(); step = steps.next(); }
          if (!step.done) { tooLarge++; unread.push(origin); bySeller.delete(origin); // an old result that can no longer clear is not kept
            log("[seller-eye] a seller's documents are too large to compare inside its share of a run; it was not checked"); state.cursor = origin; await tick(); continue; }
          const found = step.value;
          record(origin, found, evidence ? { manifest: evidence.manifestRows !== null, openapi: evidence.openapiRows !== null } : null);
          sellers++;
        } catch (e) {
          log(`[seller-eye] a seller's check threw and was skipped: ${String(e?.message || e).slice(0, 120)}`);
        }
        state.cursor = origin;
        await tick();
      }
      if (keys.length && (wrapped || state.cursor === keys[keys.length - 1])) state.passes++;
      // The MPP index's sellers: small entries, read whole.
      if (!spent() && typeof deps.mppSellers === "function") {
        const mpp = deps.mppSellers() || [];
        const live = new Set();
        for (const s of mpp) {
          if (!s || typeof s !== "object" || typeof s.origin !== "string") continue;
          const key = `mpp:${s.origin}`;
          live.add(key);
          try { record(key, checkMppSeller({ stored: s, served: deps.mppServed ? deps.mppServed(s) : s }), null); } catch { /* skipped */ }
          await tick();
        }
        for (const k of bySeller.keys()) if (k.startsWith("mpp:") && !live.has(k)) bySeller.delete(k);
      }
      close();
      state.runs++;
      state.lastRunAt = Date.now();
      state.lastRunMs = Date.now() - t0;
      state.lastRunCpuMs = Math.round(cpu);
      state.lastRunSellers = sellers;
      state.notChecked = tooLarge;
      state.notCheckedSellers = unread.slice(0, 20);
      state.longestSliceMs = Math.round(longest * 10) / 10;
      const sum = summary();
      log(`[seller-eye] run: checked=${sellers} flagged=${sum.sellersFlagged} repeating=${sum.sellersRepeating} notChecked=${tooLarge} cpuMs=${state.lastRunCpuMs} longestSliceMs=${state.longestSliceMs}`);
    })().finally(() => { state.running = null; });
    return state.running;
  }

  function summary() {
    let flagged = 0, repeating = 0, withManifest = 0, withOpenapi = 0, checked = 0;
    const byRule = {};
    for (const [k, r] of bySeller) {
      checked++;
      if (r.documents?.manifest) withManifest++;
      if (r.documents?.openapi) withOpenapi++;
      if (Object.keys(r.counts).length) flagged++;
      if (r.streak >= 2 && !acknowledged(k, r)) repeating++;
      for (const [rule, n] of Object.entries(r.counts)) byRule[rule] = (byRule[rule] || 0) + n;
      void k;
    }
    return { sellersChecked: checked, sellersFlagged: flagged, sellersRepeating: repeating, withManifest, withOpenapi, byRule };
  }
  /** The word: attention when one seller's mismatches (rules not muted) were
   *  found on its last two checks and the operator has not acknowledged
   *  them as they stand; ok; idle before any seller is checked. */
  function word() {
    if (!bySeller.size) return "idle";
    for (const [k, r] of bySeller) if (r.streak >= 2 && !acknowledged(k, r)) return "attention";
    return "ok";
  }
  function report() {
    const sellers = {};
    for (const [k, r] of [...bySeller].sort((a, b) => b[1].streak - a[1].streak || a[0].localeCompare(b[0]))) {
      if (!Object.keys(r.counts).length) continue;
      const a = acknowledged(k, r) ? acks.get(k) : null;
      sellers[k] = { checkedAt: new Date(r.at).toISOString(), mismatches: r.counts, checksInARow: r.streak, examples: r.examples, documents: r.documents, ...(a ? { acknowledged: { at: new Date(a.at).toISOString(), note: a.note } } : {}) };
    }
    return {
      status: word(),
      runs: state.runs,
      passes: state.passes,
      lastRunAt: state.lastRunAt ? new Date(state.lastRunAt).toISOString() : null,
      lastRunMs: state.lastRunMs,
      lastRunCpuMs: state.lastRunCpuMs,
      lastRunSellers: state.lastRunSellers,
      notChecked: state.notChecked, // too large to compare, in the last run
      notCheckedSellers: state.notCheckedSellers,
      longestSliceMs: state.longestSliceMs,
      cpuBudgetMs,
      mutedRules: [...muted],
      ...summary(),
      rules: SELLER_EYE_RULES,
      sellers,
    };
  }
  return { runOnce, word, report, summary, acknowledge, state, _bySeller: bySeller };
}

// ---------------------------------------------------------------- the schedule
let instance = null;
let enabledFlag = false;
let timer = null;
/** Start the scheduled check (once per process). `enabled` false leaves it off
 *  (the word reads off). First run SELLER_EYE_FIRST_MS after the index is
 *  ready, then every SELLER_EYE_INTERVAL_MS. */
export function startSellerEye({ enabled = false, ready = () => true, ...deps } = {}, opts = {}) {
  if (instance) return instance;
  enabledFlag = Boolean(enabled);
  instance = createSellerEye(deps, opts);
  if (!enabledFlag) return instance;
  const first = envNum("SELLER_EYE_FIRST_MS", 30 * 60_000, 0);
  const every = envNum("SELLER_EYE_INTERVAL_MS", 6 * 3600_000, 60_000);
  const tick = contained("seller-eye", () => {
    timer = setTimeout(tick, every);
    timer.unref?.();
    if (!ready()) return;
    instance.runOnce().catch((e) => console.log(`[seller-eye] run failed: ${String(e?.message || e).slice(0, 160)}`));
  });
  timer = setTimeout(tick, first);
  timer.unref?.();
  return instance;
}
export function stopSellerEye() { if (timer) clearTimeout(timer); timer = null; }
/** sellerEye on /api/gateway-status: the word publicly; the counts (never a
 *  seller) on the operator view. */
export function sellerEyeStatus({ full = false } = {}) {
  if (!instance || !enabledFlag) return { status: "off" };
  const status = instance.word();
  if (!full) return { status };
  const s = instance.summary();
  return { status, sellersChecked: s.sellersChecked, sellersFlagged: s.sellersFlagged, sellersRepeating: s.sellersRepeating, runs: instance.state.runs };
}
/** The operator route's answer (/__operator/seller-eye.json). */
export function sellerEyeReport() {
  if (!instance) return { status: "off", enabled: false };
  return { enabled: enabledFlag, ...instance.report(), ...(enabledFlag ? {} : { status: "off" }) };
}
/** The operator's acknowledgement of one seller's current findings
 *  (POST /__operator/seller-eye). */
export function acknowledgeSellerEye(seller, note) {
  if (!instance) return { ok: false, error: "the seller's-eye check is not running" };
  return instance.acknowledge(seller, note);
}
/** Test seam: forget the process's instance. */
export function _resetSellerEyeForTest() { stopSellerEye(); instance = null; enabledFlag = false; }
