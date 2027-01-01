// The seller's private check (POST /api/index/validate): a pasted manifest,
// OpenAPI document or 402 answer is read with the readers a registration
// uses, and the answer carries the same causes in the same words
// (src/crawl-error-cause.js). Nothing is fetched: the origin named is only
// the base that relative routes are read against, so a document for a
// localhost, http or testnet build can be checked before it is public.
// Nothing is listed, stored or logged.
//
// The readers are the index's own (normaliseManifestTools,
// normaliseOpenapiTools, openapiHasPaymentSignal) and the quote probe's
// (acceptsFromLive402, quoteFromAccepts, unfillableExtensionOf), so a document
// that passes here is read the same way by the crawl. What only a live read
// can show (the origin answering, robots.txt, a redirect, the paywall
// answering an unpaid request) is named in `notChecked`.
import { crawlErrorCause, CRAWL_ERROR_CAUSES } from "./crawl-error-cause.js";
import { normaliseManifestTools, normaliseOpenapiTools, openapiHasPaymentSignal } from "./x402-index.js";
import { acceptsFromLive402, challengeFromLive402, quoteFromAccepts, unfillableExtensionOf } from "./x402-live-quote.js";
import { isTestnetNetwork, testnetOnlyRow, TESTNET_ONLY_ERROR } from "./testnet-networks.js";
import { acceptsIn, documentVerdict, dollarsOf, dollarText, live402Verdict, looksLike402Body, rowWarnings, V1_NETWORKS, MAX_WARNINGS } from "./seller-accept-warnings.js";

export { INDEX_CHECK_PATH, INDEX_VALIDATE_PATH, VALIDATE_BODY_MAX_BYTES } from "./seller-validate-path.js";
/** Free-route limits, per caller. */
export const VALIDATE_PER_MIN = 20;
export const VALIDATE_PER_HOUR = 200;
/** Rows shown back per document. */
const SAMPLE_ROWS = 20;
// The base relative routes are read against when the caller names no origin
// (a reserved name: nothing is ever sent to it).
const PLACEHOLDER_ORIGIN = "https://your-api.invalid";

const NO_SURFACE = "no x402 surface found (manifest, OpenAPI, or Bazaar entry)";

/** A pasted document as an object: an object is taken as it is, a string is
 *  parsed. A parse failure names the cause a crawl would. */
function parseDoc(raw, label) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return { doc: raw };
  if (typeof raw !== "string") return { check: { ok: false, errorCause: "not-json", errorSummary: `${label} must be a JSON object, or its text` } };
  try {
    const doc = JSON.parse(raw);
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { check: { ok: false, errorCause: "not-json", errorSummary: `${label} parsed, but it is not a JSON object` } };
    return { doc };
  } catch (e) {
    const cause = crawlErrorCause(String(e?.message || e)) || { code: "not-json", summary: CRAWL_ERROR_CAUSES["not-json"] };
    // The start of the text decides HTML against other non-JSON, as the crawl's read does.
    const html = /^\s*<(?:!doctype|!--|html|head|body|\?xml)/i.test(raw);
    const code = html ? "returned-html" : cause.code === "returned-html" ? "returned-html" : "not-json";
    return { check: { ok: false, errorCause: code, errorSummary: CRAWL_ERROR_CAUSES[code], pasted: code === "returned-html" ? "what was pasted is an HTML page, not JSON: open the address yourself and copy the JSON it should answer" : "what was pasted is not valid JSON: check for a missing comma, quote or bracket" } };
  }
}

const rowView = (t) => ({
  // A verb the document does not give is not shown as one it does.
  method: t.methodInferred ? null : t.method || null,
  route: t.route || null,
  price: t.price ?? null,
  priced: t.price != null && t.price !== "",
  networks: Array.isArray(t.networks) ? t.networks : [],
  testnetOnly: testnetOnlyRow(t),
  ...(t.paid === false ? { paid: false } : {}),
});

/** What a list of read rows means for a listing. */
function rowsVerdict(rows, { source, doc = null, base = null }) {
  const list = Array.isArray(rows) ? rows : [];
  const mainnet = list.filter((t) => !testnetOnlyRow(t));
  const out = {
    routes: list.length,
    listableRoutes: mainnet.length,
    pricedRoutes: list.filter((t) => t.price != null && t.price !== "").length,
    testnetOnlyRoutes: list.length - mainnet.length,
    sample: list.slice(0, SAMPLE_ROWS).map(rowView),
    ...(list.length > SAMPLE_ROWS ? { sampleNote: `the first ${SAMPLE_ROWS} of ${list.length} routes` } : {}),
  };
  if (!list.length) { const why = whyNoRoute(doc, base, source); return { ...out, ok: false, error: `${NO_SURFACE}: ${why.text}`, noRouteCause: why.cause, ...(why.hosts.length ? { hostsFound: why.hosts } : {}) }; }
  if (!mainnet.length) return { ...out, ok: false, error: TESTNET_ONLY_ERROR };
  return { ...out, ok: true };
}

const CATALOGUE_KEYS = ["tools", "resources", "endpoints", "services", "items", "resourceCatalog"];
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])(:\d+)?$/i;
/** The addresses a document writes its routes at, each once (bounded). */
function addressesIn(doc) {
  const out = new Map();
  const add = (v) => {
    const text = typeof v === "string" ? v : typeof v?.url === "string" ? v.url : null;
    if (!text || !/^https?:\/\//i.test(text) || out.size >= 20) return;
    try { const u = new URL(text); if (!out.has(u.host)) out.set(u.host, u); } catch { /* not a URL */ }
  };
  if (doc?.openapi || doc?.swagger) { for (const x of Array.isArray(doc.servers) ? doc.servers.slice(0, 100) : []) add(x); return out; }
  add(doc?.resource);
  for (const k of CATALOGUE_KEYS) for (const e of Array.isArray(doc?.[k]) ? doc[k].slice(0, 5000) : []) { if (typeof e === "string") add(e); else for (const f of ["resource", "url", "endpoint", "path"]) add(e?.[f]); }
  return out;
}
const hostList = (hosts) => { const shown = hosts.slice(0, 3).map((h) => h.slice(0, 120)); return `${shown.join(", ")}${hosts.length > 3 ? ` and ${hosts.length - 3} more` : ""}`; };
/** Why a document gave no route: { cause, text, hosts }. */
function whyNoRoute(doc, base, source) {
  const what = source === "manifest" ? "manifest" : "document";
  if (source === "manifest" && (doc?.openapi || doc?.swagger)) return { cause: "openapi-as-manifest", hosts: [], text: "this is an OpenAPI document, not a manifest. Send it as openapi" };
  const found = addressesIn(doc), hosts = [...found.keys()];
  const own = base?.named ? new URL(base.origin) : null;
  const others = own ? hosts.filter((h) => h.toLowerCase() !== own.host.toLowerCase()) : hosts;
  if (!own && hosts.length) return { cause: "no-address", hosts, text: `you gave no address, and the ${what} writes its routes at ${hostList(hosts)}. Send your API's address with it, such as ${found.get(hosts[0]).origin}` };
  if (others.length && others.every((h) => LOCAL_HOST.test(h))) return { cause: "localhost", hosts, text: `the ${what} still writes its routes at ${hostList(others)}, not at ${own.host}. Put your public address in its place` };
  if (others.length) return { cause: "other-host", hosts, text: `the ${what} writes its routes at ${hostList(others)}, and the address you gave is ${own.host}. Only routes on the address you register are listed. Correct the one that is wrong` };
  if (own && hosts.length && own.pathname !== "/") return { cause: "outside-path", hosts, text: `no route in the ${what} sits under ${own.pathname.slice(0, 80)}. Give the address your site starts at, such as ${own.origin}` };
  return { cause: "no-routes", hosts, text: source === "manifest" ? "the manifest names no route on this origin. List your routes under resources" : "the document names no paid operation on this origin" };
}

/** The rows a document leaves unpriced that `other` prices on the same route
 *  are not missing a price: a crawl reads the two documents as one. */
function pricedBy(rows, other) {
  const there = new Set((other || []).filter((t) => t.price != null && t.price !== "").map((t) => t.route));
  return there.size ? rows.filter((t) => (t.price != null && t.price !== "") || !there.has(t.route)) : rows;
}

function checkManifest(raw, base, openapiRows = null) {
  const origin = base.origin;
  const p = parseDoc(raw, "manifest");
  if (p.check) { const { pasted, ...check } = p.check; return { ...check, error: pasted || check.errorSummary }; }
  let rows;
  try { rows = normaliseManifestTools(p.doc, origin); } catch (e) { return { ok: false, error: `the manifest could not be read: ${String(e?.message || e).slice(0, 200)}` }; }
  const v = rowsVerdict(rows, { source: "manifest", doc: p.doc, base });
  if (!v.routes && looksLike402Body(p.doc)) return { ...v, error: "this looks like the 402 answer of a paid route, not a manifest. Send it as paymentRequired: { status: 402, body: <this> }. A manifest lists your routes under resources" };
  return withDocument(v, p.doc, rows, base, pricedBy(rows, openapiRows));
}

/** A verdict with what would stop a buyer from paying, the rows it was read
 *  from and whether a buyer can pay (all three kept for the comparisons
 *  below, and answered once for the whole check). */
const ROWS = Symbol("rows"), CAN_PAY = Symbol("canPay");
function withDocument(v, doc, rows, base, unsettled = rows) {
  const read = documentVerdict(doc);
  // A route with no payment options here says nothing of whether it can be paid.
  const canPay = read.canPay === true && rows.some((t) => !Object.keys(t.payToByNetwork || {}).length) ? null : read.canPay;
  const own = base.named ? new URL(base.origin).host.toLowerCase() : null;
  const others = own && rows.length ? [...addressesIn(doc).keys()].filter((h) => h.toLowerCase() !== own) : [];
  return withWarnings(v, [
    ...read.warnings,
    ...rowWarnings(rows, { prices: !acceptsIn(doc).length, unpricedOf: unsettled }),
    ...(others.length ? [{ field: "resource", message: `writes other routes at ${hostList(others)}. Those are not listed under ${own}`, stops: false }] : []),
  ], rows, canPay);
}
function withWarnings(v, warnings, rows = null, canPay = null) {
  const out = { ...v, ...(warnings.length ? { warnings: warnings.slice(0, MAX_WARNINGS), ...(warnings.length > MAX_WARNINGS ? { warningsNote: `the first ${MAX_WARNINGS} of ${warnings.length} warnings` } : {}) } : {}) };
  Object.defineProperty(out, ROWS, { value: rows, enumerable: false });
  Object.defineProperty(out, CAN_PAY, { value: canPay, enumerable: false, writable: true });
  return out;
}

const jsonOf = (v) => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return null; } };
const caip = (net) => (Object.hasOwn(V1_NETWORKS, net) ? V1_NETWORKS[net] : net);
const sameAddress = (a, b) => (/^0x/i.test(a) && /^0x/i.test(b) ? a.toLowerCase() === b.toLowerCase() : a === b);
const METHOD = /^(GET|POST|PUT|PATCH|DELETE|HEAD)$/;
/** The verb a pasted 402 says it answered: sent beside it, or written in it. */
function methodOf402(raw, challenge) {
  for (const m of [raw?.method, challenge?.extensions?.bazaar?.info?.input?.method, challenge?.accepts?.[0]?.outputSchema?.input?.method]) if (typeof m === "string" && METHOD.test(m.toUpperCase())) return m.toUpperCase();
  return null;
}
/** The listed row a pasted 402 belongs to: the route it names, or the only one
 *  listed. Null when neither is clear. */
function rowOf402(raw, challenge, method, rows, basePath) {
  if (!Array.isArray(rows)) return null;
  const named = [raw?.url, challenge?.resource?.url, challenge?.resource, challenge?.accepts?.[0]?.resource].find((x) => typeof x === "string" && x);
  let path = null;
  if (named) { try { path = new URL(named, PLACEHOLDER_ORIGIN).pathname; } catch { /* not a URL */ } }
  if (!path) return rows.length === 1 ? rows[0] : null;
  if (basePath !== "/" && path.startsWith(`${basePath}/`)) path = path.slice(basePath.length);
  const onPath = rows.filter((t) => t.route === path);
  return onPath.find((t) => t.method === method) || onPath[0] || null;
}
/** Where a pasted 402 differs from what the document lists for its route. */
function mismatchesOf402(row, method, quote) {
  const out = [], route = String(row.route).slice(0, 200);
  const say = (field, message) => out.push({ route, field, message, stops: false });
  const listed = dollarsOf(row.price);
  if (listed != null && quote.price != null && Math.abs(listed - quote.price) >= 1e-9) say("amount", `the 402 asks ${dollarText(quote.price)} and your document lists ${dollarText(listed)}. Make them the same: a price above the listed one counts against the seller`);
  const here = new Map(Object.entries(quote.payToByNetwork || {}).map(([k, v]) => [caip(k), v]));
  const there = new Map(Object.entries(row.payToByNetwork || {}).map(([k, v]) => [caip(k), v]));
  for (const [net, to] of here) if (there.has(net) && !sameAddress(to, there.get(net))) say("payTo", `the 402 pays ${String(to).slice(0, 80)} and your document lists ${String(there.get(net)).slice(0, 80)} on ${net.slice(0, 80)}. Make sure both are yours, and make them the same`);
  const nets = [...new Set((quote.networks || []).map(caip))], listedNets = [...new Set((row.networks || []).map(caip))];
  if (nets.length && listedNets.length && (nets.some((x) => !listedNets.includes(x)) || listedNets.some((x) => !nets.includes(x)))) say("network", `the 402 takes ${hostList(nets)} and your document lists ${hostList(listedNets)}. Make them the same`);
  if (method && row.method && !row.methodInferred && method !== row.method) say("method", `the 402 answered ${method} and your document lists ${row.method}. Make them the same`);
  return out;
}

/** Where the OpenAPI document differs from the manifest on one route. */
function rowMismatches(manifestRows, openapiRows) {
  const out = [];
  const byRoute = new Map();
  for (const t of manifestRows) { if (!byRoute.has(t.route)) byRoute.set(t.route, []); byRoute.get(t.route).push(t); }
  const openapiMethods = new Map();
  for (const t of openapiRows) { if (!openapiMethods.has(t.route)) openapiMethods.set(t.route, new Set()); openapiMethods.get(t.route).add(t.method); }
  for (const t of openapiRows) {
    const listed = byRoute.get(t.route);
    if (!listed) continue;
    const route = String(t.route).slice(0, 200);
    const say = (field, message) => out.push({ route, field, message, stops: false });
    let row = listed.find((x) => x.method === t.method);
    if (!row) {
      // The manifest's verb is on neither side of this route: one of them is wrong.
      row = listed.find((x) => x.method && !openapiMethods.get(t.route).has(x.method));
      if (!row) continue;
      if (t.method && !row.methodInferred) say("method", `is ${t.method} here and ${row.method} in your manifest. Make them the same`);
    }
    const m = dollarsOf(row.price), o = dollarsOf(t.price);
    if (m != null && o != null && Math.abs(m - o) >= 1e-9) say("price", `is ${dollarText(o)} here and ${dollarText(m)} in your manifest. Make them the same, and the same as the route's 402`);
    const here = Object.entries(t.payToByNetwork || {});
    for (const [net, to] of here) { const other = row.payToByNetwork?.[net]; if (other && !sameAddress(to, other)) say("payTo", `is ${String(to).slice(0, 80)} here and ${String(other).slice(0, 80)} in your manifest on ${net.slice(0, 80)}. Make them the same`); }
    const a = [...new Set((t.networks || []).map(caip))], b = [...new Set((row.networks || []).map(caip))];
    if (a.length && b.length && (a.some((x) => !b.includes(x)) || b.some((x) => !a.includes(x)))) say("network", `is ${hostList(a)} here and ${hostList(b)} in your manifest. Make them the same`);
  }
  return out;
}

function checkOpenapi(raw, base) {
  const origin = base.origin;
  const p = parseDoc(raw, "openapi");
  if (p.check) { const { pasted, ...check } = p.check; return { ...check, error: pasted || check.errorSummary }; }
  let signal = false, rows;
  try { signal = openapiHasPaymentSignal(p.doc); rows = normaliseOpenapiTools(p.doc, origin); } catch (e) { return { ok: false, error: `the OpenAPI document could not be read: ${String(e?.message || e).slice(0, 200)}` }; }
  const paid = (Array.isArray(rows) ? rows : []).filter((t) => t.paid !== false);
  const v = rowsVerdict(paid, { source: "openapi", doc: p.doc, base });
  if (!signal) return { ...v, ok: false, paymentAnnotation: false, error: "no operation in this OpenAPI document carries a payment annotation, so on its own it lists nothing; it is read only when a manifest or a public x402 registry already names the origin" };
  return withDocument({ ...v, paymentAnnotation: true }, p.doc, paid, base);
}

const headerOf = (headers, name) => {
  if (!headers || typeof headers !== "object") return null;
  for (const [k, v] of Object.entries(headers)) if (String(k).toLowerCase() === name) return typeof v === "string" ? v : Array.isArray(v) && typeof v[0] === "string" ? v[0] : null;
  return null;
};

const STATUS_LINE = /^HTTP\/\d(?:\.\d)? (\d{3})(?: |$)/i;
const HEADER_LINE = /^([A-Za-z0-9-]{1,100}):(.*)$/;
/** More heads than this in one paste (redirects, "100 Continue") are not read. */
const MAX_HEADS = 10;
/** A pasted raw HTTP answer, as `curl -i` or `curl -v` prints it (a header line
 *  alone counts too), as { status, headers, body }; null for other text. What
 *  stands before the first status line (a prompt, curl's "* " and "> " lines)
 *  is skipped, and so are curl's own lines after it. The last answer in the
 *  paste is the one read. Bounded by the route's body cap. */
export function parseRawAnswer(text) {
  let rest = String(text).replace(/^\s+/, ""), out = null;
  const start = rest.search(/^(?:< )?HTTP\/\d(?:\.\d)? \d{3}(?: |\r?$)/im);
  if (start > 0) rest = rest.slice(start);
  const verbose = rest.startsWith("< ");
  if (verbose) {
    rest = rest.split("\n").filter((l) => !/^(?:[*>] |>\r?$|[{}] \[\d+ bytes data\])/.test(l)).join("\n");
    // A body with no newline at its end has curl's closing line behind it.
    const left = rest.lastIndexOf("* Connection #");
    if (left > 0 && /^\* Connection #\d+ to host \S+ left intact\s*$/.test(rest.slice(left, left + 400)) && rest.length - left <= 400) rest = rest.slice(0, left);
  }
  for (let n = 0; n < MAX_HEADS; n++) {
    if (out && !STATUS_LINE.test(rest.slice(0, rest.indexOf("\n") < 0 ? 200 : rest.indexOf("\n")).replace(/^< /, ""))) break;
    let at = 0, status, headers = null;
    while (at < rest.length) {
      let end = rest.indexOf("\n", at);
      if (end < 0) end = rest.length;
      const line = rest.slice(at, end).replace(/^<(?: |$)/, "").trim();
      const first = status === undefined && !headers, started = first ? line.match(STATUS_LINE) : null;
      const head = started || !line ? null : line.match(HEADER_LINE);
      if (line && !started && !head) { if (first) return out; break; }
      at = end + 1;
      if (!line) break;
      if (started) { status = Number(started[1]); headers = {}; }
      else (headers ||= {})[head[1].toLowerCase()] = head[2].trim();
    }
    if (!headers) return out;
    rest = rest.slice(at).replace(/^\s+/, "");
    out = { ...(status === undefined ? {} : { status }), headers };
  }
  if (out && rest.trim()) out.body = rest;
  return out;
}

const QUOTE = Symbol("quote");
function checkPaymentRequired(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "paymentRequired must be an object: { status, headers, body } as your route answered an unpaid request, or that whole answer as text with its headers" };
  const status = raw.status === undefined ? 402 : Number(raw.status);
  if (status !== 402) return { ok: false, status, error: `the answer's status is ${Number.isFinite(status) ? status : "not a number"}: a paid route answers an unpaid request with 402` };
  const header = headerOf(raw.headers, "payment-required");
  const body = jsonOf(raw.body);
  const from = { header: header || undefined, body: body && typeof body === "object" ? body : undefined };
  let accepts = null, challenge = null;
  try { accepts = acceptsFromLive402(from); challenge = challengeFromLive402(from); } catch { /* unreadable */ }
  if (!Array.isArray(accepts) || !accepts.length) {
    if (!header && from.body && CATALOGUE_KEYS.some((k) => Array.isArray(from.body[k]))) return { ok: false, status, readFrom: null, error: "this looks like a manifest, not the 402 answer of a paid route. Send it as manifest" };
    return { ok: false, status, readFrom: null, error: `the 402 carries no payment requirements this index can read: none in the PAYMENT-REQUIRED header (base64 JSON), none in the body's accepts${raw.body !== undefined && from.body === undefined ? "; the body is not JSON" : ""}` };
  }
  const quote = quoteFromAccepts(accepts);
  const networks = Array.isArray(quote?.networks) ? quote.networks : [];
  const mainnet = networks.filter((n) => !isTestnetNetwork(n));
  const unfillable = challenge ? unfillableExtensionOf(challenge) : null;
  const out = {
    status,
    readFrom: header && acceptsFromLive402({ header }) ? "PAYMENT-REQUIRED header" : "body",
    accepts: accepts.length,
    price: quote?.price ?? null,
    priced: quote?.price != null,
    networks,
    mainnetNetworks: mainnet,
    payTo: quote?.payTo ?? null,
    ...(unfillable ? { requiredExtension: unfillable } : {}),
  };
  const headersKnown = Boolean(raw.headers && typeof raw.headers === "object" && Object.keys(raw.headers).length > 0);
  const { canPay, warnings: found, bodyOnly } = live402Verdict({ ...from, headersKnown });
  if (!networks.length) return withWarnings({ ...out, ok: false, error: "no payment option in this 402 names its network" }, found, null, false);
  if (!mainnet.length) return withWarnings({ ...out, ok: false, error: "every payment option in this 402 is on a testnet network, and the index lists mainnet payments only" }, found, null, canPay);
  const notes = [];
  if (quote?.price == null) notes.push("the amount could not be priced in US dollars, so the route would be listed with no price");
  if (unfillable) notes.push("the 402 requires an extension the router cannot fill, so the route is listed and buyers pay it directly");
  if (bodyOnly) notes.push("in x402 version 2 a buyer reads this answer from the PAYMENT-REQUIRED header, as base64 JSON, so check that your route sends it there");
  const checked = withWarnings({ ...out, ok: true, ...(notes.length ? { notes } : {}) }, found, null, canPay);
  Object.defineProperty(checked, QUOTE, { value: { quote, challenge }, enumerable: false });
  return checked;
}

function addWarnings(check, more) {
  if (more.length) check.warnings = [...(check.warnings || []), ...more].slice(0, MAX_WARNINGS);
}
/** Drop a document's "confirm in the 402" warnings for a route whose 402 was
 *  pasted and can be paid. */
function settleConfirmed(doc, row, basePath) {
  const full = basePath === "/" ? row.route : `${basePath}${row.route === "/" ? "" : row.route}`;
  const pathOf = (r) => { try { return new URL(r, PLACEHOLDER_ORIGIN).pathname; } catch { return null; } };
  const only = doc[ROWS].length === 1;
  const left = (doc.warnings || []).filter((w) => !w.confirm || !(only || pathOf(w.route) === full));
  if (left.length) doc.warnings = left; else delete doc.warnings;
  if (doc[CAN_PAY] === null && only) doc[CAN_PAY] = true;
}
/** Whether buyers can pay what was pasted: true, false, or null when it rests
 *  on a 402 that was not pasted. */
function buyersVerdict(checks) {
  const live = checks.paymentRequired?.[CAN_PAY], docs = [checks.manifest, checks.openapi].filter((d) => d && d[ROWS]).map((d) => d[CAN_PAY]);
  if ([live, ...docs].includes(false)) return false;
  return docs.length ? (docs.includes(true) ? true : null) : live ?? null;
}

/** The origin relative routes are read against: an https, http or bare host
 *  value, never fetched. */
function baseOrigin(raw) {
  if (raw === undefined || raw === null || raw === "") return { origin: PLACEHOLDER_ORIGIN, named: false };
  if (typeof raw !== "string" || raw.length > 512) return { error: "origin must be a URL of at most 512 characters" };
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`); } catch { return { error: "origin must be a valid URL (it is only the base your routes are read against; nothing is fetched)" }; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { error: "origin must be an http or https URL" };
  // Read as https: the readers key on an https origin, and nothing is sent.
  return { origin: `https://${u.host}${u.pathname && u.pathname !== "/" ? noTrailingSlash(u.pathname) : ""}`, named: true, ...(u.protocol === "http:" ? { note: "read as its https form; registration itself takes https origins only" } : {}) };
}

function noTrailingSlash(path) {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47) end--;
  return path.slice(0, end);
}

/**
 * Run the checks on what was pasted.
 * @param {{ origin?: string, manifest?: unknown, openapi?: unknown, paymentRequired?: unknown }} input
 * @returns {{ status: number, body: object }}
 */
export function validateSellerDocuments(input) {
  const b = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const has = (k) => b[k] !== undefined && b[k] !== null;
  if (!has("manifest") && !has("openapi") && !has("paymentRequired")) {
    return { status: 400, body: {
      ok: false,
      error: "paste at least one of: manifest (your /.well-known/x402 document), openapi (your OpenAPI document), paymentRequired (a 402 answer: { status, headers, body })",
      example: {
        origin: "https://<your-api-host>",
        manifest: { x402Version: 2, name: "Your API", resources: [{ resource: "https://<your-api-host>/v1/quote", method: "POST", description: "What the route answers", accepts: [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: "<the token contract>", payTo: "<your wallet>", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] }] },
        paymentRequired: { status: 402, headers: { "payment-required": "<base64 JSON>" }, body: {} },
      },
    } };
  }
  const base = baseOrigin(b.origin);
  if (base.error) return { status: 400, body: { ok: false, error: base.error } };
  const checks = {};
  const openapi = has("openapi") ? checkOpenapi(b.openapi, base) : null;
  if (has("manifest")) checks.manifest = checkManifest(b.manifest, base, openapi?.[ROWS]);
  if (openapi) checks.openapi = openapi;
  const pasted402 = typeof b.paymentRequired === "string" ? parseRawAnswer(b.paymentRequired) : b.paymentRequired;
  if (has("paymentRequired")) checks.paymentRequired = checkPaymentRequired(pasted402);
  const basePath = base.named ? new URL(base.origin).pathname : "/";
  const paid = checks.paymentRequired?.[QUOTE];
  if (paid) {
    const method = methodOf402(pasted402, paid.challenge);
    const said = new Set();
    for (const doc of [checks.manifest, checks.openapi]) {
      const row = rowOf402(pasted402, paid.challenge, method, doc?.[ROWS], basePath);
      if (!row) continue;
      // The manifest speaks first: the OpenAPI document's own difference from
      // it is named below.
      const found = mismatchesOf402(row, method, paid.quote).filter((w) => !said.has(w.field));
      for (const w of found) said.add(w.field);
      addWarnings(checks.paymentRequired, found);
      // What this document left to the route's 402 is answered by a 402 a buyer can pay.
      if (checks.paymentRequired[CAN_PAY] === true) settleConfirmed(doc, row, basePath);
    }
  }
  if (checks.manifest?.[ROWS] && checks.openapi?.[ROWS]) addWarnings(checks.openapi, rowMismatches(checks.manifest[ROWS], checks.openapi[ROWS]));
  const docs = [checks.manifest, checks.openapi].filter(Boolean);
  // A registration lists an origin when one document names a mainnet route.
  const wouldList = docs.length ? docs.some((d) => d.ok) : null;
  const errors = Object.entries(checks).filter(([, c]) => !c.ok).map(([k, c]) => `${k}: ${c.error}`);
  const ok = errors.length === 0;
  // An origin that is one of the routes: every route would be read under it.
  const originWarnings = [];
  if (base.note) originWarnings.push({ field: "origin", message: "is an http address. A registration takes https only", stops: false });
  if (basePath !== "/" && docs.length) {
    const root = new URL(base.origin).origin, shown = basePath.slice(0, 80);
    const rows = docs.flatMap((d) => d[ROWS] || []);
    if (rows.length && rows.every((t) => t.route === "/" || t.route === basePath)) originWarnings.push({ field: "origin", message: `ends in "${shown}", which looks like one of your routes. Give the address your site starts at, such as ${root}`, stops: false });
    else originWarnings.push({ field: "origin", message: `has the path "${shown}", so a registration looks for your manifest at ${root}${shown}/.well-known/x402. If yours is at ${root}/.well-known/x402, give ${root}`, stops: false });
  }
  const warnings = originWarnings.concat(Object.entries(checks).flatMap(([document, c]) => (c.warnings || []).map((w) => ({ document, ...w }))));
  const canPay = buyersVerdict(checks);
  return { status: 200, body: {
    ok,
    fetched: false,
    listed: false,
    origin: base.named ? base.origin : null,
    ...(base.note ? { originNote: base.note } : {}),
    ...(base.named ? {} : { originNote: "no origin was named, so relative routes were read against a placeholder; send origin to check that every route sits on your own host" }),
    ...(wouldList === null ? {} : { documentsWouldList: wouldList }),
    // Listing asks less than being paid does: a route can be listed and still
    // be one no buyer can pay, so that is answered on its own.
    // null: the documents leave it to a 402 that was not pasted.
    ...(ok || canPay === false ? { buyersCanPay: canPay } : {}),
    ...(ok && canPay === null ? { buyersCanPayNote: "paste the 402 of a paid route here too: it is what a buyer signs, so it shows whether buyers can pay" } : {}),
    ...(warnings.length ? { warnings } : {}),
    checks,
    ...(ok ? {} : { error: errors.join(" | ").slice(0, 1200) }),
    notChecked: ["the origin answering over https at a public address", "its robots.txt", "redirects", "each paid route answering an unpaid request with its 402"],
    note: "Read from the text you pasted, with the readers a registration uses. Nothing was fetched, listed or stored.",
  } };
}
