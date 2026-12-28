// A KEYLESS PUBLIC UPSTREAM'S OUTAGE IS READ AGAINST THE RUNNER.
//
// A tool that reads a keyless public upstream (NWS, USGS, Open-Meteo, the
// federal data APIs, ...) answers that upstream's failure in the shared fetch
// helper's words (src/tools/fetch-guard.js): a 502 "Source URL's host returned
// HTTP 5xx", or a 504 "Source URL did not respond within our N s limit" /
// "Could not connect to source URL". For a host the tool chose itself the same
// 504 says "A source this tool reads did not answer within our N s limit" (or
// "could not be reached"). A sweep excuses such an answer only when
// ALL of these hold, and fails it otherwise:
//
//   1. the answer is one of those upstream-error shapes (any other 5xx of ours,
//      a 500, a parse 502, a keyed refusal, never qualifies);
//   2. the booted server recorded a failed outbound request during that very
//      call (upstream-failure-log-preload.js), to a host the tool's own
//      definition names in src/tools/ (derived from the code, not typed here);
//   3. that request was keyless and a GET (no credential is ever re-sent, and
//      CI holds no production key);
//   4. the runner's own direct read of the same URL, right now, fails too (an
//      answer of 500 or above, a 429, or no answer). If the upstream answers
//      the runner, the tool failing is ours and it fails. For a host with a
//      content rule (RUNNER_SOURCE_READS `refuses`: crt.sh, whose degraded
//      front end answers 200 with an empty list) the read's content is
//      judged, not only its status: an answer the rule refuses (an empty
//      list) fails too, and a 200 with rows answers the runner.
//
// An access refusal is read the same way, by exact status: our answer that
// the host refused this server (a 422 naming HTTP 401 or 403, or a 503 naming
// a 429), a recorded request to a host the tool's definition names that got
// that same status during the call (keyless, a GET), and the runner's own
// direct read of that request getting that same status right now. A refusal
// the runner is not given (it reads 200, or a different status) fails.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promises as dnsPromises } from "node:dns";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function upstreamFailureLogPath() {
  return process.env.UPSTREAM_FAILURE_LOG || join(tmpdir(), "agent402-upstream-failures.jsonl");
}

const KEYED_NAME = /key|token|secret|sig|auth|passw|credential|session|cookie/i;
// Hosts whose credential rides in the URL PATH ("/v2/{key}"), which no
// parameter or header name shows.
const PATH_KEYED_HOSTS = ["g.alchemy.com"];
const SECRET_MIN_CHARS = 12;
/** The values of this process's credential-like environment variables
 *  (names as KEYED_NAME, values of SECRET_MIN_CHARS or more). */
function configuredSecrets(env) {
  const out = [];
  for (const [name, value] of Object.entries(env || {})) {
    if (KEYED_NAME.test(name) && typeof value === "string" && value.length >= SECRET_MIN_CHARS) out.push(value);
  }
  return out;
}
/** True when a request carries a credential: a key-like query parameter or
 *  header name, a host that takes its key in the path, or a configured
 *  credential's value anywhere in the URL (a key in a path segment). Such a
 *  request is never logged by URL nor re-read. */
export function isKeyedRequest(u, headers, env = process.env) {
  for (const name of u.searchParams.keys()) if (KEYED_NAME.test(name)) return true;
  if (u.username || u.password) return true;
  const host = u.hostname.toLowerCase();
  if (PATH_KEYED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return true;
  let href = u.href;
  try { href = `${href}\n${decodeURIComponent(u.href)}`; } catch { /* the raw form is still read */ }
  if (configuredSecrets(env).some((v) => href.includes(v) || href.includes(encodeURIComponent(v)))) return true;
  let names = [];
  if (headers && typeof headers.keys === "function") names = [...headers.keys()];
  else if (Array.isArray(headers)) names = headers.map((h) => h?.[0]);
  else if (headers && typeof headers === "object") names = Object.keys(headers);
  return names.some((n) => KEYED_NAME.test(String(n)));
}

const UPSTREAM_SHAPES = [
  [502, /^Source URL's host returned HTTP 5\d\d\b/],
  [504, /^Source URL did not respond within our \d+ s limit/],
  [504, /^Could not connect to source URL: /],
  // The same two for a host this server chose (fetchUpstream, ownUpstream).
  // Its own failed DNS lookup (a 503 in the same words) is ours, never this.
  [504, /^A source this tool reads (?:did not answer within our \d+ s limit|could not be reached: (?!this server's DNS lookup))/],
  // cert-transparency reads its log with its own GET (src/tools/network-kit2.js)
  // and answers the log's deadline and 5xx or 429 in its own words, as a 502.
  [502, /^The upstream cert transparency logs? did not respond within \d+ s\b/],
  [502, /^crt\.sh returned HTTP (?:5\d\d|429)\b/],
  [502, /^The certificate log returned an empty list it may not have finished\b/],
];
const OWN_SOURCE_LIMIT = /^A source this tool reads (?:did not answer within our (\d+) s limit|could not be reached: )/;
/** For the shared helper's answer about a source this server chose: the bound,
 *  in ms, the runner's read of the same request is held to (the limit the
 *  answer names, else 15 s); null for any other answer. The deadline is OURS,
 *  so the server's record of its own abort proves nothing about the source:
 *  only the runner's read, held to the same limit, can. */
export function ownSourceReadMs(error) {
  const m = OWN_SOURCE_LIMIT.exec(String(error || ""));
  return m ? (Number(m[1]) || 15) * 1000 : null;
}
/** True for the shared fetch helper's upstream-failure answers, and the few
 *  tools' own words for the same failure listed above. */
export function isUpstreamErrorShape(status, body) {
  const msg = String(body?.error || "");
  return UPSTREAM_SHAPES.some(([st, re]) => st === status && re.test(msg));
}

const ACCESS_SHAPES = [
  [422, /^The host refused this server's request \(HTTP (401|403)\)/],
  [503, /^The host rate-limited or timed out this server \(HTTP (429)\)/],
];
/** The upstream status our access-refusal answer names (401, 403 or 429), else null. */
export function accessRefusalStatus(status, body) {
  const msg = String(body?.error || "");
  for (const [st, re] of ACCESS_SHAPES) {
    const m = st === status ? re.exec(msg) : null;
    if (m) return Number(m[1]);
  }
  return null;
}
/** The statuses the failure-log preload records besides 500 and above. */
export const ACCESS_STATUSES = new Set([401, 403, 429]);

const PACK_RUNNER_FILE = "skill-runner.js";
let kitTexts = null;
function kits(root) {
  if (!kitTexts || kitTexts.root !== root) {
    const dir = join(root, "src", "tools");
    // The pack runner defines no tool: it names tools as steps, and a pack's
    // own host list there is read by packUpstreamHosts, never as a tool's.
    kitTexts = { root, files: readdirSync(dir).filter((f) => f.endsWith(".js") && f !== PACK_RUNNER_FILE).map((f) => readFileSync(join(dir, f), "utf8")) };
  }
  return kitTexts.files;
}
// A URL literal's host, or a quoted bare host name (a kit's host table:
// `host: "api.open-meteo.com"`); a bare name must end in a letter TLD, so a
// version string never reads as a host.
const HOST_LITERAL = /https?:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)|["'`]((?:[a-z0-9-]+\.)+[a-z]{2,})["'`]/gi;
// A DNS source's names (`upstreamDns: [...]`) are zones the tool queries, never
// hosts it reads over HTTP: they are left out of every host list.
const hostsIn = (s) => new Set([...s.replace(DECLARED_DNS_ALL, "").matchAll(HOST_LITERAL)].map((m) => (m[1] || m[2]).toLowerCase()));
/** A tool's definition text in src/tools/ (from its `route: "` to the next
 *  one) and its kit file's, or null when the slug is not defined there. */
function definitionOf(slug, root) {
  const marker = `slug: "${slug}"`;
  for (const text of kits(root)) {
    // The definition, not a reference (a skill step also says `slug: "x"`):
    // the marker sits in the same object as a `route: "` just before it.
    for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + 1)) {
      const start = text.lastIndexOf('route: "', at);
      if (start < 0 || at - start > 400) continue;
      // The route is this slug's own, not the previous definition's.
      if (text.slice(start, at).includes('slug: "')) continue;
      const next = text.indexOf('route: "', at);
      return { own: text.slice(start, next < 0 ? text.length : next), kit: text };
    }
  }
  // A definition built by a factory writes no route literal beside its slug
  // (`route: \`GET /api/${slug}\``): the call that names the slug, up to the
  // next one, is the definition.
  for (const text of kits(root)) {
    const at = text.indexOf(marker);
    if (at < 0) continue;
    const next = text.indexOf('slug: "', at + marker.length);
    return { own: text.slice(at, next < 0 ? text.length : next), kit: text };
  }
  return null;
}
/** The upstream hosts a tool's definition names, read from src/tools/: the
 *  hosts in the tool's own definition, or, when that names none (a kit-wide
 *  base URL), every host in its kit file. Empty when the slug is not defined
 *  there. */
export function upstreamHostsForSlug(slug, root = ROOT) {
  const def = definitionOf(slug, root);
  if (!def) return new Set();
  const declared = DECLARED_HOSTS.exec(def.own);
  if (declared) return declaredHosts(declared, root);
  const own = hostsIn(def.own);
  return own.size ? own : hostsIn(def.kit);
}
// A definition that reads its upstream through another module (a shared read
// helper, or other tools' handlers) writes the hosts it reads as a literal
// list: `upstreamHosts: ["api.example.org"]`. Where it is written, it is the
// whole answer: a host the definition only cites or shows in an example is
// not one it reads.
// A source whose hosts one module alone may name is declared by that module's
// exported list instead (`upstreamHosts: CG_API_HOSTS`): the list's literal,
// `const CG_API_HOSTS = Object.freeze([...])` in src/tools/, is read the same way.
const DECLARED_HOSTS = /\bupstreamHosts:\s*(?:\[([^\]]*)\]|([A-Z][A-Z0-9_]*)\b)/;
const SPREAD_NAME = /\.\.\.([A-Z][A-Z0-9_]*)\b/g;
/** The hosts a DECLARED_HOSTS match names: a literal list, which may spread
 *  named ones (`[...CG_API_HOSTS, "x.example"]`), or a named list. */
function declaredHosts(declared, root) {
  return hostsIn(declared[1] !== undefined ? declared[1].replace(SPREAD_NAME, (_, name) => namedHostList(name, root)) : namedHostList(declared[2], root));
}
function namedHostList(name, root) {
  const re = new RegExp(`\\bconst ${name}\\s*=\\s*(?:Object\\.freeze\\()?\\[([^\\]]*)\\]`);
  for (const text of kits(root)) { const m = re.exec(text); if (m) return m[1]; }
  return "";
}
/** True when the tool's own definition declares the hosts it reads. */
export function declaresUpstreamHosts(slug, root = ROOT) {
  const def = definitionOf(slug, root);
  return Boolean(def && DECLARED_HOSTS.test(def.own) && upstreamHostsForSlug(slug, root).size);
}

// A BUNDLE PRODUCT'S FAILURE IS ITS LEG'S. A bundle runs other catalog tools
// (its legs) in process and answers a leg's source-side failure in its own
// words, naming the first unit, the leg and the leg's message:
//   "N of M unit(s) could not be completed on the source's side (first:
//    <unit>, <leg>: <the leg's message>). Nothing was charged. Retry later."
//   (src/tools/bundle-kit.js; the charge sentence only inside a route call)
// as a 502, 503 or 504. That answer is read as the leg's own answer, by the
// same rule: excused only when the leg's message is one of the shared fetch
// helper's upstream answers, a failed request to a host the bundle declares
// was recorded during the call, and the runner's direct read of that request
// fails the same way. Any other answer of a bundle is not read here.
const BUNDLE_FAILURE = /^\d+ of \d+ unit\(s\) could not be completed on the source's side \(first: ([^]*)\)\.(?: Nothing was charged\.)? Retry later\.$/;
/** The leg answer inside a bundle's source-side failure: { leg, status, body }
 *  for a leg in `legs`, else null. */
export function bundleLegAnswer(status, body, legs) {
  if (![502, 503, 504].includes(status) || !Array.isArray(legs) || !legs.length) return null;
  const m = BUNDLE_FAILURE.exec(String(body?.error || ""));
  if (!m) return null;
  let best = null;
  for (const leg of legs) {
    const at = m[1].indexOf(`, ${leg}: `);
    if (at >= 0 && (!best || at < best.at)) best = { at, leg };
  }
  if (!best) return null;
  return { leg: best.leg, status, body: { error: m[1].slice(best.at + best.leg.length + 4) } };
}
/** The verdict on a bundle's failed answer: null when it is not a leg's
 *  upstream answer (the caller grades it by its other rules), else the outage
 *  verdict, final either way, with the leg named. The failed request must be
 *  to a host the BUNDLE declares, in the shape the leg's definition builds. */
export async function bundleOutageVerdict({ slug, legs, status, body, ...rest }) {
  const inner = bundleLegAnswer(status, body, legs);
  if (!inner) return null;
  const refused = legRefusalStatus(inner.status, inner.body);
  if (!refused && !isUpstreamErrorShape(inner.status, inner.body)) return null;
  const v = await upstreamOutageVerdict({ ...rest, slug, shapeSlug: inner.leg, status: inner.status, body: inner.body, refused });
  return { ...v, leg: inner.leg };
}
// A leg that reads through its own helper says its source's rate limit in
// that helper's words (src/tools/crypto-markets-kit.js), a 503 like the
// shared fetch helper's: read as the same refusal, the source's 429.
const LEG_RATE_LIMIT_SHAPES = [
  [503, /^Market data upstream rate-limited this request\b/],
];
/** The upstream status a leg's refusal names: the shared fetch helper's
 *  (401, 403, 429), or 429 for a leg helper's own rate-limit answer; else null. */
export function legRefusalStatus(status, body) {
  const named = accessRefusalStatus(status, body);
  if (named) return named;
  const msg = String(body?.error || "");
  return LEG_RATE_LIMIT_SHAPES.some(([st, re]) => st === status && re.test(msg)) ? 429 : null;
}

// The static path a definition writes before its first interpolation: after
// a URL literal's host ("https://api.weather.gov/alerts/active?area=${...}"
// gives /alerts/active), or after a base constant ("${DEXSCREENER}/token-pairs/v1/solana/${mint}").
const URL_PATH_LITERAL = /https?:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?(\/[^\s"'`$?#]*)?/gi;
const BASE_PATH_LITERAL = /\$\{[A-Za-z_][\w.]*\}(\/[^\s"'`$?#]*)/g;
// What an interpolation of a missing or unshaped value leaves in a URL.
const URL_RESIDUE = /(?:^|[/=,&:;])(?:undefined|null|NaN)(?=$|[/,&;?#])|\[object(?:%20| )Object\]|%5Bobject%20Object%5D/i;
/** Does the failed request have the shape the tool's definition builds? A
 *  URL with an interpolation's residue in it (undefined, null, NaN, an
 *  object's string form) or an empty path segment is a URL we built wrong,
 *  and so is one whose path starts with none of the static paths the
 *  definition writes for it (when it writes any). A wrong URL's 5xx is ours,
 *  whatever the upstream answers the runner. */
export function requestMatchesDefinition(slug, url, root = ROOT) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (/\/\//.test(u.pathname) || URL_RESIDUE.test(u.pathname) || URL_RESIDUE.test(u.search)) return false;
  const def = definitionOf(slug, root);
  if (!def) return false;
  const host = u.hostname.toLowerCase();
  const prefixes = new Set();
  const read = (text) => {
    for (const m of text.matchAll(URL_PATH_LITERAL)) if (m[1].toLowerCase() === host && m[2] && m[2].length > 1) prefixes.add(m[2]);
    for (const m of text.matchAll(BASE_PATH_LITERAL)) if (m[1].length > 1) prefixes.add(m[1]);
  };
  read(def.own);
  if (!prefixes.size) read(def.kit);
  if (!prefixes.size) return true;
  return [...prefixes].some((p) => u.pathname.startsWith(p));
}

/** The log rows recorded in [t0, t1]. */
export function failuresBetween(t0, t1, logPath = upstreamFailureLogPath()) {
  if (!existsSync(logPath)) return [];
  const rows = [];
  for (const line of readFileSync(logPath, "utf8").split("\n")) {
    if (!line) continue;
    try { const r = JSON.parse(line); if (r.t >= t0 && r.t <= t1) rows.push(r); } catch { /* a torn line is no evidence */ }
  }
  return rows;
}

const RUNNER_UA = "Mozilla/5.0 (compatible; Agent402/1.0; +https://agent402.tools)";
/** The runner's own direct GET of `url`: its status, or 0 for no answer
 *  within `deadlineMs` (10 s). Sent with the fetch helper's identity and the request's own
 *  Accept header when the log recorded one. */
export async function directReadStatus(url, { accept = "application/json,*/*", deadlineMs = 10_000 } = {}) {
  let ua = RUNNER_UA;
  try { ua = (await import("../../src/tools/fetch-guard.js")).USER_AGENT || ua; } catch { /* the default identity */ }
  try {
    const res = await fetch(url, { headers: { "User-Agent": ua, Accept: accept }, signal: AbortSignal.timeout(deadlineMs) });
    try { await res.arrayBuffer(); } catch { /* status is the evidence */ }
    return res.status;
  } catch {
    return 0;
  }
}
/** The runner's own direct GET of `url`: true when it FAILS (500 or above,
 *  429, or no answer within 10 s). */
export async function directReadFails(url, opts) {
  const st = await directReadStatus(url, opts);
  return st === 0 || st >= 500 || st === 429;
}

/** The failed request the booted server recorded in [t0, t1] to one of
 *  `hosts` (conditions 2 and 3 above): { row } for the latest keyless GET of
 *  the shape `shapeSlug`'s definition builds, else { reason }. Of the class
 *  the answer names: with `refused` (an access status) a row of that exact
 *  status, otherwise no answer at all or an answer of 500 and above. A 4xx
 *  the upstream gave our request (a URL or input we built wrong) is never of
 *  either class. */
export function loggedUpstreamFailure({ shapeSlug, refused = null, hosts, t0, t1, logPath = upstreamFailureLogPath(), root = ROOT }) {
  const ofClass = (r) => (refused ? r.status === refused : (r.error || r.status >= 500));
  const rows = failuresBetween(t0, t1, logPath).filter((r) => hosts.has(String(r.host).toLowerCase()) && ofClass(r));
  if (!rows.length) return { reason: refused ? `no request refused with HTTP ${refused} recorded during the call` : "no failed upstream request recorded during the call" };
  // The log is the whole server's: a tool beside this one that reads the
  // same host and fails in the same window records its own rows, so the row
  // read is the latest one of this tool's own shape. With none of that shape,
  // the latest row is the one judged (and fails below).
  const row = rows.findLast((r) => !r.keyed && r.url && r.method === "GET" && requestMatchesDefinition(shapeSlug, r.url, root)) || rows[rows.length - 1];
  if (row.keyed || !row.url || row.method !== "GET") return { reason: `the failed request to ${row.host} is keyed or not a GET` };
  if (!requestMatchesDefinition(shapeSlug, row.url, root)) return { reason: `the failed request to ${row.host} is not the shape the tool's definition builds (a URL we built wrong is ours)` };
  return { row };
}

/** A read's content in a few words for a verdict line: ", an empty list",
 *  ", N rows", ", not JSON", or nothing for a read with no 200 body. */
export function readContentWords(status, text) {
  if (status !== 200) return "";
  try {
    const j = JSON.parse(text);
    if (Array.isArray(j)) return j.length ? `, ${j.length} row${j.length === 1 ? "" : "s"}` : ", an empty list";
    return j && typeof j === "object" ? ", an object, not a list" : "";
  } catch { return ", not JSON"; }
}

// A MARKED SOURCE OUTAGE IS READ BY A CALL OF THE RUNNER'S OWN.
// A tool that answers its own source's failure in its own words (a JSON-RPC
// node that did not answer, an API that would not run a read it was sent)
// marks that answer with a field, `sourceOutage: true` (set on the thrown
// error, written by src/tool-error-fields.js on a 502, 503 or 504 only). The
// words are never read. Such an answer is excused only when ALL of these
// hold, and fails otherwise:
//
//   1. the answer is a 502, 503 or 504 that carries `sourceOutage: true`;
//   2. the tool's own definition declares its hosts (a literal
//      `upstreamHosts`), and a declared host has a read in
//      MARKED_SOURCE_READS;
//   3. the host is known: the one declared host the runner can read, or,
//      when the tool declares several, a declared host the booted server
//      recorded a failed request to (no answer, a 429, 500 and above) during
//      the call (upstream-failure-log-preload.js), so a tool that reads one
//      of many lanes is never excused by another lane being down;
//   4. the runner's own keyless read of that host (a fixed, cheap request the
//      host answers when it is up, never the tool's own request, so a request
//      we built wrong is never excused by the host refusing it), right now,
//      fails: no answer within 10 s, a 429, 500 and above, or an answer the
//      entry's `answers` rule does not accept.
//
// If the source answers the runner, the tool failing is ours and it fails.
// An answer without the mark is graded by the other rules here. A keyed
// source (a provider's keyed lane) has no keyless read: a keyless read of a
// keyed host is refused by design. It is read only with a key of the
// runner's OWN (keyedMarkedSourceReads below: OUTAGE_READ_ALCHEMY_API_KEY,
// OUTAGE_READ_COINGECKO_API_KEY), never the server's; without one, a tool
// whose only declared hosts are keyed is never excused by its mark.
const jsonOf = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
/** A keyless EVM lane's read: a JSON-RPC eth_chainId POSTed to the lane, which
 *  any EVM node answers with the chain's id. */
const evmLaneRead = (url) => ({
  url,
  method: "POST",
  body: { jsonrpc: "2.0", id: 1, method: "eth_chainId" },
  answers: (text) => /^0x[0-9a-f]+$/i.test(String(jsonOf(text)?.result ?? "")),
});
// The keyless EVM lanes the chain, x402 and token tools read
// (src/tools/chain-kit.js PUBLIC_RPCS, src/tools/x402-kit.js x402RpcLanes,
// src/tools/token-facts.js tokenRpcLanes; scripts/test-upstream-outage.js
// holds this list equal to theirs).
export const EVM_LANE_URLS = Object.freeze([
  "https://ethereum-rpc.publicnode.com", "https://base-rpc.publicnode.com", "https://polygon-bor-rpc.publicnode.com",
  "https://arbitrum-one-rpc.publicnode.com", "https://optimism-rpc.publicnode.com", "https://bsc-rpc.publicnode.com",
  "https://gnosis-rpc.publicnode.com", "https://avalanche-c-chain-rpc.publicnode.com", "https://sei-evm-rpc.publicnode.com",
  "https://mainnet.base.org", "https://arb1.arbitrum.io/rpc", "https://forno.celo.org", "https://evm-rpc.sei-apis.com",
  "https://rpc.mainnet.arc.io", "https://bsc-dataseed.bnbchain.org", "https://rpc.gnosischain.com",
]);
// The EAS indexers eas-attestations reads (src/tools/onchain-identity-kit.js
// EAS_INDEXERS; scripts/test-source-outage-marks.js holds this list equal to
// theirs): one attestation id, POSTed to the indexer's GraphQL endpoint.
export const EAS_INDEXER_URLS = Object.freeze([
  "https://easscan.org/graphql", "https://base.easscan.org/graphql", "https://optimism.easscan.org/graphql",
  "https://arbitrum.easscan.org/graphql", "https://sepolia.easscan.org/graphql",
]);
const easIndexerRead = (url) => ({
  url,
  method: "POST",
  body: { query: "query { attestations(take: 1) { id } }" },
  answers: (text) => Array.isArray(jsonOf(text)?.data?.attestations),
});
// The MediaWiki API's busy codes (src/tools/licensed-media-kit.js isBusyCode;
// scripts/test-upstream-outage.js holds the two equal on a list of codes).
export function isCommonsBusyCode(code) {
  const c = String(code ?? "").toLowerCase();
  return c === "ratelimited" || c === "maxlag" || (/^cirrussearch-[a-z-]+$/.test(c) && c.includes("busy"));
}
export const MARKED_SOURCE_READS = Object.freeze({
  ...Object.fromEntries(EVM_LANE_URLS.map((u) => [new URL(u).hostname, evmLaneRead(u)])),
  ...Object.fromEntries(EAS_INDEXER_URLS.map((u) => [new URL(u).hostname, easIndexerRead(u)])),
  // search-suggest's opensearch API (src/tools/wikipedia-suggest.js): one title.
  "en.wikipedia.org": {
    url: "https://en.wikipedia.org/w/api.php?action=opensearch&format=json&formatversion=2&namespace=0&limit=1&search=light",
    method: "GET",
    answers: (text) => { const j = jsonOf(text); return Array.isArray(j) && Array.isArray(j[1]); },
  },
  // The ECB reference rates fx-dashboard and fx-rate read (src/tools/frankfurter.js ratesUrl).
  "api.frankfurter.dev": {
    url: "https://api.frankfurter.dev/v2/rates?providers=ecb&base=USD&quotes=EUR",
    method: "GET",
    answers: (text) => { const j = jsonOf(text); return Array.isArray(j) && j.some((r) => typeof r?.rate === "number"); },
  },
  // The Treasury's par yield curve archive (src/tools/us-macro-series.js
  // treasuryArchiveUrl): the closed 2020-2023 file, which the host serves as
  // is, never the current year's file it builds on request.
  "home.treasury.gov": {
    url: "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rate-archives/par-yield-curve-rates-2020-2023.csv",
    method: "GET",
    answers: (text) => /^\s*"?date"?\s*,/i.test(text),
  },
  // The SDN export's host (src/ofac-sdn.js): its latest delta file, small,
  // served through the same redirect to the same storage as the export.
  "sanctionslistservice.ofac.treas.gov": {
    url: "https://sanctionslistservice.ofac.treas.gov/changes/latest",
    method: "GET",
    answers: (text) => /<sanctionsData\b/.test(text),
  },
  // CoinGecko's keyless host (src/tools/coingecko-endpoint.js CG_DEMO_BASE):
  // its ping. The keyed host has no read (see above).
  "api.coingecko.com": {
    url: "https://api.coingecko.com/api/v3/ping",
    method: "GET",
    answers: (text) => typeof jsonOf(text)?.gecko_says === "string",
  },
  // The publishers us-macro-series reads (src/tools/us-macro-series.js). BLS
  // and the New York Fed: the reads RUNNER_SOURCE_READS makes, judged the
  // same way; the others, one small fixed read each.
  "api.bls.gov": {
    url: "https://api.bls.gov/publicAPI/v1/timeseries/data/LNS14000000",
    method: "GET",
    answers: (text) => jsonOf(text)?.status === "REQUEST_SUCCEEDED",
  },
  "markets.newyorkfed.org": {
    url: `https://markets.newyorkfed.org/api/rates/unsecured/effr/search.json?startDate=2000-01-01&endDate=${new Date().toISOString().slice(0, 10)}`,
    method: "GET",
    answers: (text) => !nyFedRefuses(200, text),
  },
  "api.fiscaldata.treasury.gov": {
    url: "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny?sort=-record_date&page%5Bsize%5D=1",
    method: "GET",
    answers: (text) => { const d = jsonOf(text)?.data; return Array.isArray(d) && d.length > 0; },
  },
  "www.federalreserve.gov": {
    url: "https://www.federalreserve.gov/releases/h15/",
    method: "GET",
    answers: (text) => /\bH\.15\b/.test(text),
  },
  "apps.bea.gov": {
    url: "https://apps.bea.gov/national/Release/TXT/TablesRegister.txt",
    method: "GET",
    answers: (text) => /^\s*TableId,TableTitle/.test(text),
  },
  // The public Solana lane sol-price reads with no key (src/rpc-terms.js
  // PUBLICNODE_RPCS.solana): a JSON-RPC getSlot, POSTed to the node's root.
  "solana-rpc.publicnode.com": {
    url: "https://solana-rpc.publicnode.com",
    method: "POST",
    body: { jsonrpc: "2.0", id: 1, method: "getSlot" },
    answers: (text) => { try { return Number.isInteger(JSON.parse(text)?.result); } catch { return false; } },
  },
  // The Commons API licensed-media-search reads (src/tools/enrich-kit.js
  // COMMONS_API): one file search, one row, read through its search backend.
  // Its search is busy one moment and answers the next (an HTTP 200 whose
  // `error` is a busy code), so a busy read is judged apart (`busy`, below).
  "commons.wikimedia.org": {
    url: "https://commons.wikimedia.org/w/api.php?action=query&list=search&srnamespace=6&srsearch=lighthouse&srlimit=1&format=json&formatversion=2",
    method: "GET",
    answers: (text) => { try { const j = JSON.parse(text); return !j?.error && Array.isArray(j?.query?.search); } catch { return false; } },
    busy: (text) => isCommonsBusyCode(jsonOf(text)?.error?.code),
  },
});

// THE KEYED LANES' READS. The keyed provider's lanes the tools declare
// (wallet-balances' EVM and Solana lanes, src/tools/wallet-balances-rpc.js;
// the chain and x402 tools' keyed EVM lanes; scripts/test-source-outage-marks.js
// holds this list to every keyed lane a converted tool declares) and
// CoinGecko's keyed host (src/tools/coingecko-endpoint.js
// CG_PRO_BASE) are read with a key the RUNNER holds under a name of its own,
// so no sweep reads a server's key and a runner without one reads nothing
// here. The read is the same fixed request as a keyless lane's (eth_chainId,
// getSlot, the ping); the key rides in the URL path or a header, and a
// verdict names the host and the kind of read only, never the URL
// (markedReadWords), as the failure log does for every keyed request.
export const ALCHEMY_KEYED_LANES = Object.freeze({
  ...Object.fromEntries(["base-mainnet", "eth-mainnet", "base-sepolia", "polygon-mainnet", "arb-mainnet", "opt-mainnet",
    "celo-mainnet", "avax-mainnet", "sei-mainnet", "arc-mainnet", "robinhood-mainnet"].map((sub) => [`${sub}.g.alchemy.com`, "evm"])),
  "solana-mainnet.g.alchemy.com": "svm", "solana-devnet.g.alchemy.com": "svm",
});
const solanaSlotRead = (url) => ({
  url,
  method: "POST",
  body: { jsonrpc: "2.0", id: 1, method: "getSlot" },
  answers: (text) => Number.isInteger(jsonOf(text)?.result),
});
const KEY_SHAPE = /^[A-Za-z0-9_-]{8,128}$/;
/** The keyed lanes' reads the runner can make with its own keys (none
 *  without them; a key of another shape reads nothing). */
export function keyedMarkedSourceReads(env = process.env) {
  const out = {};
  const alchemy = String(env.OUTAGE_READ_ALCHEMY_API_KEY || "").trim();
  if (KEY_SHAPE.test(alchemy)) {
    for (const [host, kind] of Object.entries(ALCHEMY_KEYED_LANES)) {
      const url = `https://${host}/v2/${alchemy}`;
      out[host] = { ...(kind === "evm" ? evmLaneRead(url) : solanaSlotRead(url)), keyed: true };
    }
  }
  const cg = String(env.OUTAGE_READ_COINGECKO_API_KEY || "").trim();
  if (KEY_SHAPE.test(cg)) {
    out["pro-api.coingecko.com"] = {
      url: "https://pro-api.coingecko.com/api/v3/ping",
      method: "GET",
      headers: { "x-cg-pro-api-key": cg },
      keyed: true,
      answers: (text) => typeof jsonOf(text)?.gecko_says === "string",
    };
  }
  return Object.freeze(out);
}
/** Every marked source's read this runner can make: the keyless ones and,
 *  with the runner's own keys, the keyed lanes'. */
export function markedSourceReads(env = process.env) {
  return Object.freeze({ ...MARKED_SOURCE_READS, ...keyedMarkedSourceReads(env) });
}
const MARKED_STATUSES = new Set([502, 503, 504]);
/** True when the answer is a 502, 503 or 504 that marks its source's outage. */
export function isMarkedOutage(status, body) {
  return MARKED_STATUSES.has(status) && body?.sourceOutage === true;
}
/** True when the marked outage says its source was busy (hint source-busy,
 *  src/tools/licensed-media-kit.js): a source that is busy one moment and
 *  answers the next. */
export function isBusyMarkedOutage(status, body) {
  return isMarkedOutage(status, body) && body?.hint === "source-busy";
}
// A BUSY SOURCE IS READ AROUND THE CALL. A source whose entry has a `busy`
// rule refuses one read as busy and answers the next, so one runner read
// made after the call says nothing about the moment the tool read it. A sweep
// reads such a host beside each of the tool's calls and once more after a
// call that answered busy (busyPairEntries, the reads kept per host as
// `busyReads`), and the verdict judges those reads:
//   - a busy answer (isBusyMarkedOutage) is excused when any read around the
//     call is busy or fails, and fails when every one answers with rows;
//   - any other marked answer is excused only by a read that fails: a busy
//     read is the source answering, never evidence of another failure.
// With no reads kept (a caller that makes none), one read is made now.
/** [host, entry] of `slug`'s declared marked hosts that have a `busy` rule. */
export function busyPairEntries(slug, root = ROOT, markedReads = MARKED_SOURCE_READS) {
  if (!declaresUpstreamHosts(slug, root)) return [];
  return [...upstreamHostsForSlug(slug, root)].filter((h) => Object.hasOwn(markedReads, h) && typeof markedReads[h].busy === "function").map((h) => [h, markedReads[h]]);
}
/** What one runner read of a marked source shows: "fails" (no answer, a 429,
 *  500 and above, another status, or an answer `answers` refuses that is not
 *  busy), "busy" (the entry's `busy` rule) or "answers". */
export function markedReadState(entry, read) {
  const status = Number(read?.status) || 0;
  const text = String(read?.text ?? "");
  if (status !== 200) return "fails";
  if (typeof entry?.busy === "function" && entry.busy(text)) return "busy";
  return entry.answers(text) ? "answers" : "fails";
}
/** What the runner's read is, for a verdict's words. */
const markedReadWords = (entry) => `${entry.keyed ? "keyed " : ""}${entry.body?.method ? `JSON-RPC ${entry.body.method} call` : `${entry.method || "GET"} read`}`;
/** The runner's own read of a marked source (keyless, or keyed with the
 *  runner's own key; its error is never printed): true when it FAILS (no
 *  answer within 10 s, 429, 500 and above, or an answer `answers` refuses). */
export async function directMarkedReadFails(entry) {
  return markedReadState(entry, await directMarkedReadAnswer(entry)) === "fails";
}
/** The runner's own read of a marked source: { status, text }, status 0 for
 *  no answer within 10 s (its error is never printed). */
export async function directMarkedReadAnswer(entry) {
  try {
    const post = entry.method === "POST";
    const res = await fetch(entry.url, { method: post ? "POST" : "GET", headers: { "User-Agent": RUNNER_UA, Accept: "application/json", ...(post ? { "Content-Type": "application/json" } : {}), ...(entry.headers || {}) }, ...(post ? { body: JSON.stringify(entry.body) } : {}), signal: AbortSignal.timeout(10_000) });
    let text = "";
    try { text = await res.text(); } catch { /* the status is still evidence */ }
    return { status: res.status, text };
  } catch {
    return { status: 0, text: "" };
  }
}
/** The declared hosts the booted server recorded a failed request to in
 *  [t0, t1]: no answer, a 429, or 500 and above (keyed or not: the host is
 *  the evidence, the runner's read is its own). */
function failedHostsBetween(t0, t1, logPath) {
  if (!Number.isFinite(t0) || !Number.isFinite(t1)) return new Set();
  return new Set(failuresBetween(t0, t1, logPath).filter((r) => r.error || r.status >= 500 || r.status === 429).map((r) => String(r.host).toLowerCase()));
}
async function markedOutageVerdict({ slug, root, readMarkedFails, readMarkedAnswer = directMarkedReadAnswer, markedReads, t0, t1, logPath, busy = false, busyReads = null }) {
  if (!declaresUpstreamHosts(slug, root)) return { verdict: "fail", reason: `${slug} marks a source outage but declares no upstream host` };
  let hosts = [...upstreamHostsForSlug(slug, root)].filter((h) => Object.hasOwn(markedReads, h));
  if (!hosts.length) return { verdict: "fail", reason: `${slug} marks a source outage but declares no host the runner can read` };
  if (hosts.length > 1) {
    // Several sources the runner can read: only one the call failed on.
    const failed = failedHostsBetween(t0, t1, logPath);
    hosts = hosts.filter((h) => failed.has(h));
    if (!hosts.length) return { verdict: "fail", reason: `${slug} marks a source outage, but no failed request to a declared host the runner can read was recorded during the call` };
  }
  const seen = [];
  for (const h of hosts) {
    const entry = markedReads[h];
    if (typeof entry.busy === "function") {
      const kept = busyReads?.get?.(h);
      const around = Array.isArray(kept) && kept.length > 0;
      const states = (around ? kept : [await readMarkedAnswer(entry)]).map((r) => markedReadState(entry, r));
      const where = around ? `, read ${states.length} time${states.length === 1 ? "" : "s"} around the call` : "";
      if (busy && states.some((x) => x !== "answers")) return { verdict: "upstream", hosts: [h], evidence: `${slug} answers its source busy and declares ${h}, which ${states.includes("busy") ? "answers the runner's own" : "fails the runner's own"} ${markedReadWords(entry)}${states.includes("busy") ? " busy" : ""} too${where}` };
      if (!busy && states.includes("fails")) return { verdict: "upstream", hosts: [h], evidence: `${slug} marks its source's outage and declares ${h}, which fails the runner's own ${markedReadWords(entry)} too${where}` };
      seen.push(`${h} answers the runner's own ${markedReadWords(entry)}${states.includes("busy") ? (busy ? "" : " (busy, which is the source answering)") : " with rows"}${where}`);
      continue;
    }
    if (await readMarkedFails(entry)) return { verdict: "upstream", hosts: [h], evidence: `${slug} marks its source's outage and declares ${h}, which fails the runner's own ${markedReadWords(entry)} too` };
    seen.push(`${h} answers the runner's own ${markedReadWords(entry)}`);
  }
  return { verdict: "fail", reason: `${slug} marks a source outage, but ${seen.join(", ")}` };
}

/** The status the server wrote: a 502 or 504 that reached the caller through
 *  the CDN as 503 says which in its body's `originalStatus`
 *  (src/cdn-status-remap.js), and every verdict here reads that one. */
export function statusAsWritten(status, body) {
  const o = body && typeof body === "object" ? body.originalStatus : null;
  return status === 503 && (o === 502 || o === 504) ? o : status;
}

/** The verdict on a failed answer: { verdict: "upstream", evidence } when the
 *  conditions above hold (an outage, or an access refusal the runner is given
 *  too), else { verdict: "fail", reason }. */
export async function upstreamOutageVerdict(args) {
  const st = statusAsWritten(args?.status, args?.body);
  return verdictAsWritten(st === args?.status ? args : { ...args, status: st });
}
async function verdictAsWritten({ slug, shapeSlug = slug, status, body, refused = accessRefusalStatus(status, body), t0, t1, logPath = upstreamFailureLogPath(), readFails = directReadFails, readStatus = directReadStatus, readAnswer = directReadAnswer, root = ROOT, reads = RUNNER_SOURCE_READS, readMarkedFails = directMarkedReadFails, readMarkedAnswer = directMarkedReadAnswer, markedReads = markedSourceReads(), busyReads = null }) {
  if (!refused && isMarkedOutage(status, body)) return markedOutageVerdict({ slug, root, readMarkedFails, readMarkedAnswer, markedReads, t0, t1, logPath, busy: isBusyMarkedOutage(status, body), busyReads });
  if (!refused && !isUpstreamErrorShape(status, body)) return { verdict: "fail", reason: "not an upstream-error answer" };
  const hosts = upstreamHostsForSlug(slug, root);
  if (!hosts.size) return { verdict: "fail", reason: "no upstream host in the tool's definition" };
  const logged = loggedUpstreamFailure({ shapeSlug, refused, hosts, t0, t1, logPath, root });
  if (logged.reason) return { verdict: "fail", reason: logged.reason };
  const { row } = logged;
  const heldTo = refused ? null : ownSourceReadMs(body?.error);
  const opts = row.accept || heldTo ? { ...(row.accept ? { accept: row.accept } : {}), ...(heldTo ? { deadlineMs: heldTo } : {}) } : undefined;
  if (refused) {
    const got = await readStatus(row.url, opts);
    if (got !== refused) return { verdict: "fail", reason: `${row.host} refused the server HTTP ${refused} but answers the runner's direct read of the same request ${got || "nothing"}` };
    return { verdict: "upstream", evidence: `${row.host} refused the server HTTP ${refused} and refuses the runner's direct read of the same request with HTTP ${refused} too` };
  }
  // A host with a content rule: the runner's read is judged by what it holds.
  const rule = Object.hasOwn(reads, String(row.host).toLowerCase()) ? reads[String(row.host).toLowerCase()] : null;
  if (rule?.refuses) {
    const { status: got, text } = await readAnswer(row.url);
    const what = readContentWords(got, text);
    if (got !== 0 && !rule.refuses(got, text)) return { verdict: "fail", reason: `${row.host} answers the runner's direct read of the same request (HTTP ${got}${what})` };
    return { verdict: "upstream", evidence: `${row.host} answered the server ${row.status || row.error} and refuses the runner's direct read of the same request too (HTTP ${got || "none"}${what})` };
  }
  if (!(await readFails(row.url, opts))) return { verdict: "fail", reason: `${row.host} answers the runner's direct read of the same request` };
  return { verdict: "upstream", evidence: `${row.host} answered the server ${row.status || row.error} and refuses the runner's direct read of the same request too` };
}

// A SPENT SOURCE ALLOWANCE IS OURS UNLESS THE SOURCE REFUSES THE RUNNER TOO.
// A tool that counts its reads of a source a day answers, past its own
// budget, a fixed sentence without reading the source (us-macro-series' BLS
// day: src/tools/us-macro-series.js). When the source itself refuses the
// server's read (BLS answering its daily threshold to the server's key as a
// body whose status is not REQUEST_SUCCEEDED, or not answering), the tool
// answers a second fixed sentence. Either may be ours (our budget, our key's
// allowance, a request we built wrong), so such an answer is excused only
// when ALL of these hold, and fails otherwise:
//
//   1. the answer is one of the source's fixed sentences (anchored);
//   2. the tool's own definition declares the source's host;
//   3. the runner's own keyless direct GET of the source on that host, right
//      now, fails (no answer, 429, or 500 and above) or is answered with the
//      source's own refusal (BLS answers its daily threshold as a body whose
//      status is not REQUEST_SUCCEEDED).
//
// If the source answers the runner, the spent budget is ours and it fails.
export const SOURCE_ALLOWANCES = Object.freeze([
  {
    source: "BLS",
    // The server's own budget spent, or BLS refusing or not answering the
    // server's read (us-macro-series' `busy` sentence for BLS).
    message: /^The U\.S\. Bureau of Labor Statistics (?:daily query allowance of this server is used up;|API did not answer or refused the read \(the publisher's own limit or outage\);)/,
    host: "api.bls.gov",
    // The keyless v1 read the tool makes without a key (one series, GET).
    url: "https://api.bls.gov/publicAPI/v1/timeseries/data/LNS14000000",
    refuses: (status, text) => {
      if (status === 0 || status === 429 || status >= 500) return true;
      if (status !== 200) return false;
      try { return JSON.parse(text)?.status !== "REQUEST_SUCCEEDED"; } catch { return false; }
    },
  },
]);
/** A New York Fed Markets Data read the tool would refuse: no answer, 429,
 *  5xx, or a 200 that is not JSON or holds no rate rows. */
export function nyFedRefuses(status, text) {
  if (status === 0 || status === 429 || status >= 500) return true;
  if (status !== 200) return false;
  try { const rows = JSON.parse(text)?.refRates; return !Array.isArray(rows) || rows.length === 0; } catch { return true; }
}
/** The runner's own keyless direct GET of `url`: { status, text }, status 0
 *  for no answer within 10 s. */
export async function directReadAnswer(url) {
  try {
    const res = await fetch(url, { headers: { "User-Agent": RUNNER_UA, Accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
    let text = "";
    try { text = await res.text(); } catch { /* the status is still evidence */ }
    return { status: res.status, text };
  } catch {
    return { status: 0, text: "" };
  }
}
/** The runner's own keyless direct GET of `url` held to `deadlineMs`, the
 *  bound the tool's own read of it has: { status, text, ms }, status 0 when
 *  no whole answer arrived inside the deadline (or none at all). */
export async function directReadWithin(url, deadlineMs, { accept = "application/json" } = {}) {
  const started = Date.now();
  try {
    const res = await fetch(url, { headers: { "User-Agent": RUNNER_UA, Accept: accept }, signal: AbortSignal.timeout(deadlineMs) });
    const text = await res.text();
    return { status: res.status, text, ms: Date.now() - started };
  } catch {
    return { status: 0, text: "", ms: Date.now() - started };
  }
}
/** The verdict on a step's spent-allowance answer: null when `error` is no
 *  source's allowance sentence (the caller grades it by its other rules),
 *  else { verdict: "upstream", evidence } or { verdict: "fail", reason }. */
export async function sourceAllowanceVerdict({ slug, error, read = directReadAnswer, root = ROOT }) {
  const a = SOURCE_ALLOWANCES.find((x) => x.message.test(String(error || "")));
  if (!a) return null;
  if (!upstreamHostsForSlug(slug, root).has(a.host)) return { verdict: "fail", reason: `${slug} does not declare ${a.host}` };
  const { status, text } = await read(a.url);
  if (!a.refuses(status, text)) return { verdict: "fail", reason: `${slug} answered ${a.source}'s refusal or spent allowance, but ${a.host} answers the runner's direct read (HTTP ${status || "none"})` };
  let said = "";
  try { said = status === 200 ? `, status ${String(JSON.parse(text)?.status).slice(0, 40)}` : ""; } catch { /* the HTTP status is the evidence */ }
  return { verdict: "upstream", hosts: [a.host], evidence: `${a.host} refuses the runner's direct read too (HTTP ${status || "none"}${said})` };
}

// A HOLLOW EXAMPLE IS OURS UNLESS THE UPSTREAM IS HOLLOW FOR THE RUNNER TOO.
// A published example that answers 200 with an empty documented array fails
// a sweep (scripts/sweep-shape.js). For a tool listed here, that answer is
// excused, and named in the log, only when ALL of these hold:
//
//   1. the tool has an entry below (per-tool opt-in: a tool with no entry is
//      never excused, whatever its upstream answers);
//   2. the tool's own definition declares the entry's host;
//   3. the runner's own keyless direct GET of the same request the tool
//      builds for the example input, right now, is empty or fails (`hollow`).
//
// If the upstream answers the runner with rows while the tool answered none,
// the empty answer is ours and it fails.
export const HOLLOW_READS = Object.freeze({
  // The crt.sh query certTransparencyHandler builds (src/tools/network-kit2.js).
  "cert-transparency": {
    host: "crt.sh",
    url: (input) => {
      const domain = String(input?.domain ?? "").trim().toLowerCase();
      if (!domain) return null;
      return `https://crt.sh/?q=${encodeURIComponent("%." + domain)}&output=json${input?.includeExpired === true ? "" : "&exclude=expired"}`;
    },
    // crt.sh answers a JSON list; a 404 is its front end's mislabelled backend
    // failure. Anything but a non-empty list is hollow or failed.
    hollow: (status, text) => {
      if (status !== 200) return true;
      try { const rows = JSON.parse(text); return !Array.isArray(rows) || rows.length === 0; } catch { return true; }
    },
  },
});
/** The verdict on an example's empty documented arrays: null when the tool
 *  has no HOLLOW_READS entry (the caller fails it), else
 *  { verdict: "upstream", evidence } or { verdict: "fail", reason }. */
export async function hollowAnswerVerdict({ slug, input, read = directReadAnswer, root = ROOT, reads = HOLLOW_READS }) {
  const h = Object.hasOwn(reads, slug) ? reads[slug] : null;
  if (!h) return null;
  if (!upstreamHostsForSlug(slug, root).has(h.host)) return { verdict: "fail", reason: `${slug} does not declare ${h.host}` };
  const url = h.url(input);
  if (!url) return { verdict: "fail", reason: `no direct read of ${h.host} can be built from the example input` };
  const { status, text } = await read(url);
  if (!h.hollow(status, text)) return { verdict: "fail", reason: `${h.host} answers the runner's direct read of the same request with rows (HTTP ${status}) while the tool answered none` };
  return { verdict: "upstream", evidence: `${h.host} answers the runner's direct read of the same request empty or failed too (HTTP ${status || "none"})` };
}

// A DECLARED SOURCE'S STATE IS READ, NEVER INFERRED FROM WORDING.
// A tool whose own definition declares its hosts (`upstreamHosts`), every one
// of them a source the runner can read for itself below, is graded by that
// read alone when it fails: excused when the runner's own direct read of a
// declared host is refused or fails right now, and failed when every one
// answers. The failure's words never decide the verdict (a timeout's words
// choose only the read made, below), so the same source
// state gets the same verdict in every pack and sweep that reaches the tool.
// One read of each source a run (the caller's `read` keeps it). A tool that
// declares no host, or a host with no read here, is not graded by this rule
// (null): the caller's other rules grade it.
//
// A TIMEOUT IS COMPARED WITH A READ HELD TO THE SAME DEADLINE. A host's entry
// may name the words its tool answers when its own read of the host ran past
// its deadline (`timeout`, a pattern whose first group is that deadline in
// seconds, as the tool states it). For that answer the run's kept read is not
// the evidence: the runner makes a fresh direct read of the same request,
// held to the tool's own deadline (`readWithin`), and the tool is excused
// only when that read also gets no whole answer inside it, or is refused.
// A host that answers the runner inside the deadline still fails the tool.
// A source whose latency differs request to request (one query answers in
// under a second, the next runs past any deadline) is only compared at the
// same moment: a sweep starts the runner's read beside each of the tool's own
// calls (pairedReadUrls) and grades the last call by the read made beside it
// (pairedReadWithin), never by a read made after the call ended. The same
// read beside the call grades the tool's other failures too (its 404 or 502):
// crt.sh's front end refuses one request and answers the next, so a kept read
// made after the call would grade the tool against a different moment.
export const RUNNER_SOURCE_READS = Object.freeze({
  // The keyless BLS read SOURCE_ALLOWANCES makes, judged the same way.
  "api.bls.gov": { url: SOURCE_ALLOWANCES[0].url, refuses: SOURCE_ALLOWANCES[0].refuses },
  // The New York Fed's EFFR read fed-funds and the EFFR series build
  // (src/tools/us-macro-series.js: the whole history to today, the same
  // request): no answer, a 429 or 5xx, a non-JSON answer or one with no rate
  // rows is refused, as the tool answers its own `busy` sentence for each.
  "markets.newyorkfed.org": { url: `https://markets.newyorkfed.org/api/rates/unsecured/effr/search.json?startDate=2000-01-01&endDate=${new Date().toISOString().slice(0, 10)}`, refuses: nyFedRefuses },
  // The crt.sh query cert-transparency builds for its published example
  // (HOLLOW_READS): a 404 (its front end's mislabelled backend failure), a
  // 5xx, a non-JSON or a non-list answer, or no rows, is refused.
  // Its timeout answer names the call's window (certLogTimeoutMessage in
  // src/tools/network-kit2.js).
  "crt.sh": { url: HOLLOW_READS["cert-transparency"].url({ domain: "agent402.tools" }), refuses: HOLLOW_READS["cert-transparency"].hollow,
    timeout: /^The upstream cert transparency logs? did not respond within (\d+(?:\.\d+)?) s\b/ },
});
/** The read URLs of `slug`'s declared hosts that have timeout words: the
 *  requests a sweep makes beside each of the tool's own calls (pairedReadWithin). */
export function pairedReadUrls(slug, root = ROOT, reads = RUNNER_SOURCE_READS) {
  if (!declaresUpstreamHosts(slug, root)) return [];
  return [...upstreamHostsForSlug(slug, root)].filter((h) => Object.hasOwn(reads, h) && reads[h].timeout).map((h) => reads[h].url);
}
/** A `readWithin` over reads made at the same moment as the tool's call
 *  (Map url -> { status, text, ms }): a read that took longer than the
 *  deadline is no answer within it. A URL with no paired read is read fresh. */
export function pairedReadWithin(paired, fresh = directReadWithin) {
  return async (url, deadlineMs) => {
    const p = paired?.get?.(url);
    if (!p) return fresh(url, deadlineMs);
    return p.status === 0 || Number(p.ms) > deadlineMs ? { status: 0, text: "", ms: p.ms, paired: true } : { ...p, paired: true };
  };
}
/** The deadline (ms) a source's timeout words name, else null. */
export function timeoutDeadlineMs(entry, error) {
  const m = entry?.timeout?.exec(String(error || ""));
  const s = m ? Number(m[1]) : NaN;
  return Number.isFinite(s) && s > 0 ? Math.round(s * 1000) : null;
}
/** The verdict on a failed answer of a tool that declares its sources: null
 *  when the rule does not apply (see above), else
 *  { verdict: "upstream", evidence } or { verdict: "fail", reason }.
 *  `paired` (Map url -> { status, text, ms }): the runner's reads made beside
 *  the graded call (pairedReadUrls). A source that fails one request and
 *  answers the next (crt.sh's front end) is compared at the same moment for
 *  every answer, not only a timeout: a host with a read beside the call is
 *  graded by that read, never by the run's kept read made at another time. */
export async function declaredSourceVerdict({ slug, error = null, read = directReadAnswer, readWithin = directReadWithin, root = ROOT, reads = RUNNER_SOURCE_READS, paired = null }) {
  if (!declaresUpstreamHosts(slug, root)) return null;
  const hosts = [...upstreamHostsForSlug(slug, root)];
  if (!hosts.length || !hosts.every((h) => Object.hasOwn(reads, h))) return null;
  const seen = [];
  for (const h of hosts) {
    const deadline = timeoutDeadlineMs(reads[h], error);
    if (deadline) {
      const { status, text, ms, paired = false } = await readWithin(reads[h].url, deadline);
      const secs = `${+(deadline / 1000).toFixed(1)} s`;
      // A source that takes nine tenths of the window for one bare read is over it
      // for a tool that shares the window with its own work: too slow, not our defect.
      if (status >= 200 && status < 400 && Number(ms) >= deadline * 0.9) {
        return { verdict: "upstream", hosts: [h], evidence: `${slug} declares ${h}, which takes ${(Number(ms) / 1000).toFixed(1)} s of the tool's ${secs} to answer the runner's direct read of the same request${paired ? ", read beside the call" : ""}` };
      }
      if (status === 0 || reads[h].refuses(status, text)) {
        return { verdict: "upstream", hosts: [h], evidence: `${slug} declares ${h}, which ${status === 0 ? "gives the runner's direct read of the same request no answer within" : `refuses the runner's direct read of the same request (HTTP ${status}) within`} the tool's ${secs} too${paired ? ", read beside the call" : ""}` };
      }
      seen.push(`${h} HTTP ${status} in ${+(Number(ms || 0) / 1000).toFixed(1)} s, inside the tool's ${secs}${paired ? ", read beside the call" : ""}`);
      continue;
    }
    const beside = paired?.get?.(reads[h].url);
    if (beside) {
      if (beside.status === 0 || reads[h].refuses(beside.status, beside.text)) {
        return { verdict: "upstream", hosts: [h], evidence: `${slug} declares ${h}, which ${beside.status === 0 ? "gives no answer to" : `refuses (HTTP ${beside.status})`} the runner's direct read of the same request too, read beside the call` };
      }
      seen.push(`${h} HTTP ${beside.status}${readContentWords(beside.status, beside.text)}, read beside the call`);
      continue;
    }
    const { status, text } = await read(reads[h].url);
    if (reads[h].refuses(status, text)) {
      let said = "";
      try { const j = status === 200 ? JSON.parse(text) : null; said = j && !Array.isArray(j) && j.status ? `, status ${String(j.status).slice(0, 40)}` : (Array.isArray(j) && !j.length ? ", an empty list" : ""); } catch { said = status === 200 ? ", not JSON" : ""; }
      return { verdict: "upstream", hosts: [h], evidence: `${slug} declares ${h}, which refuses the runner's direct read too (HTTP ${status || "none"}${said})` };
    }
    seen.push(`${h} HTTP ${status}${readContentWords(status, text)}`);
  }
  return { verdict: "fail", reason: `${slug}'s declared source answers the runner's direct read (${seen.join(", ")})` };
}

// A DNS SOURCE IS READ BY THE SAME QUERY THROUGH THE SAME RESOLVERS.
// A tool whose upstream is a DNS zone it queries for data declares the zone's
// names in its own definition as a literal list: `upstreamDns: ["zone.example"]`.
// A tool that looks up a name its caller chooses (src/tools/dns-resolve.js)
// declares the zone its published example looks up, the one name a sweep asks. Its failed answer is graded
// by the runner's own read of that zone alone, and excused only when ALL of
// these hold:
//
//   1. the answer names a resolver failure, in node's words
//      (`query<Type> <CODE> <name>`, CODE one of DNS_RESOLVER_FAILURES); a
//      parse error, a 500 or any other answer of such a tool is ours;
//   2. the answer names the failed query, and it is a declared name or a
//      name under one (an answer that names no query fails);
//   3. the runner's own read of that query, right now, through the resolvers
//      the tool asks (the host's own resolver and the public ones,
//      RUNNER_PUBLIC_RESOLVERS), each held to DNS_READ_MS, gets a resolver
//      failure or no answer from every one of them.
//
// An answer from any resolver (records, or an authoritative "no such name"
// or "no data") means the zone answers: the failure is ours and it fails.
const DECLARED_DNS = /\bupstreamDns:\s*\[([^\]]*)\]/;
const DECLARED_DNS_ALL = new RegExp(DECLARED_DNS.source, "g");
export const DNS_RESOLVER_FAILURES = Object.freeze(new Set(["ETIMEOUT", "ESERVFAIL", "ECONNREFUSED", "EREFUSED"]));
// The public resolvers the DNS-sourced tools ask beside the host's own
// (asn-info's fallback, src/tools/network-kit2.js, and the shared lookup,
// src/tools/dns-resolve.js; a test holds the three equal).
export const RUNNER_PUBLIC_RESOLVERS = Object.freeze(["8.8.8.8", "9.9.9.9", "1.1.1.1"]);
export const DNS_READ_MS = 5_000;
const DNS_QUERY_ERROR = /\bquery(A|Aaaa|Any|Caa|Cname|Mx|Naptr|Ns|Ptr|Soa|Srv|Txt) (E[A-Z]+) ([A-Za-z0-9_.-]{1,253})\b/;
const DNS_CODE = /\b(E[A-Z]{4,})\b/;
const DNS_ANSWERED = new Set(["ENOTFOUND", "ENODATA"]);
/** The DNS names a tool's own definition declares (`upstreamDns`), lowercased. */
export function upstreamDnsForSlug(slug, root = ROOT) {
  const def = definitionOf(slug, root);
  const m = def ? DECLARED_DNS.exec(def.own) : null;
  return new Set(m ? [...m[1].matchAll(/["'`]([A-Za-z0-9_.-]+)["'`]/g)].map((x) => x[1].toLowerCase().replace(/\.$/, "")) : []);
}
/** True when the tool's own definition declares a DNS source. */
export const declaresUpstreamDns = (slug, root = ROOT) => upstreamDnsForSlug(slug, root).size > 0;
/** The runner's own read of `type name`, asked of the host's resolver and
 *  each of `servers` at once, each held to `ms`: one row per resolver,
 *  { via, answered, code } (code null for records, "no answer" past `ms`). */
export async function runnerDnsRead({ type, name, servers = RUNNER_PUBLIC_RESOLVERS, ms = DNS_READ_MS }) {
  const ask = (server) => new Promise((resolve) => {
    const via = server || "host resolver";
    const r = server ? new dnsPromises.Resolver({ timeout: ms, tries: 1 }) : new dnsPromises.Resolver();
    if (server) r.setServers([server]);
    let done = false;
    const end = (row) => { if (done) return; done = true; clearTimeout(timer); try { r.cancel(); } catch { /* already settled */ } resolve(row); };
    const timer = setTimeout(() => end({ via, answered: false, code: "no answer" }), ms);
    r.resolve(name, type).then(() => end({ via, answered: true, code: null }), (e) => end({ via, answered: DNS_ANSWERED.has(e?.code), code: String(e?.code || "error") }));
  });
  return Promise.all([ask(null), ...servers.map(ask)]);
}
const readFailed = (row) => !row.answered && (row.code === "no answer" || DNS_RESOLVER_FAILURES.has(row.code));
/** The verdict on a failed answer of a tool that declares a DNS source: null
 *  when it declares none (the caller's other rules grade it), else
 *  { verdict: "upstream", dns, evidence } or { verdict: "fail", reason }. */
export async function dnsSourceVerdict({ slug, error = null, resolve = runnerDnsRead, root = ROOT }) {
  const zones = upstreamDnsForSlug(slug, root);
  if (!zones.size) return null;
  const msg = String(error || "");
  const q = DNS_QUERY_ERROR.exec(msg);
  const code = q ? q[2] : DNS_CODE.exec(msg)?.[1];
  if (!code || !DNS_RESOLVER_FAILURES.has(code)) return { verdict: "fail", reason: `${slug} declares a DNS source and its answer is no resolver failure (ours): ${msg.slice(0, 100)}` };
  // A resolver failure that names no query cannot be tied to the declared
  // source: the tool names the query it made in every failure it reports, so
  // a bare code is some other lookup's (ours), and it fails.
  if (!q) return { verdict: "fail", reason: `${slug} declares a DNS source and its ${code} names no query, so it is not read as that source's failure (ours): ${msg.slice(0, 100)}` };
  const type = q[1].toUpperCase();
  const name = q[3].toLowerCase().replace(/\.$/, "");
  const zone = [...zones].find((z) => name === z || name.endsWith(`.${z}`)) || null;
  if (!zone) return { verdict: "fail", reason: `the failed query ${name} is under no DNS source ${slug} declares` };
  const queries = [{ name, zone }];
  const seen = [];
  for (const { name: n, zone: z } of queries) {
    const rows = await resolve({ type, name: n });
    const said = rows.map((r) => `${r.via} ${r.answered ? (r.code || "answered") : r.code}`).join(", ");
    if (!rows.length || !rows.every(readFailed)) return { verdict: "fail", reason: `${slug}'s ${type} query ${n} failed ${code} on the server, and the runner's own read of it answers (${said})` };
    seen.push({ n, z, said });
  }
  const zs = [...new Set(seen.map((x) => x.z))];
  return { verdict: "upstream", dns: zs, evidence: `${slug} declares the DNS source ${zs.join(", ")}; the server's ${type} query failed ${code}, and the runner's own read of ${seen.map((x) => `${x.n} (${x.said})`).join("; ")} fails too` };
}

// A PACK STEP'S UPSTREAM FAILURE IS READ FROM THE SERVER'S OWN RECORD.
// A source can fail the server's read and answer the runner's read a minute
// later (a flap): the runner's read alone then calls the step ours. A failed
// pack step is also excused when the booted server's failure log
// (upstream-failure-log-preload.js) holds the failure itself, by the strict
// sweep's rule for a call (loggedUpstreamFailure above), that is ALL of:
//
//   1. the step answered one of the upstream-error shapes (isUpstreamErrorShape),
//      or a source's rate limit (a 429, legRefusalStatus); our own 500, a
//      validation error, a 4xx the tool relays, an access refusal (401, 403)
//      never qualify;
//   2. a failed request to a host the step's tool names (upstreamHostsForSlug),
//      and the pack declares where it declares any, was recorded inside the
//      step's call window, of the class the answer names: no answer or 500
//      and above for an upstream error, the exact 429 for a rate limit;
//   3. that request was keyless, a GET, and the shape the tool's definition
//      builds.
//
// No window, an empty log, another host's row, a 4xx row, or a row outside
// the window excuses nothing.
/** The verdict on a failed pack step from the server's failure log: null when
 *  no window is given (no record to read), else
 *  { verdict: "upstream", hosts, evidence } or { verdict: "fail", reason }. */
export function serverLogStepVerdict({ slug, statusCode, error, packHosts = null, t0, t1, logPath = upstreamFailureLogPath(), root = ROOT }) {
  if (!Number.isFinite(t0) || !Number.isFinite(t1)) return null;
  // The DNS case. The log's rows are HTTP reads, and a DNS-sourced tool's source
  // is a zone it queries: no row speaks for it, whatever host its kit names. Its
  // failure is judged by the runner's read of the query its error names
  // (dnsSourceVerdict); an error that names no query is refused here, never
  // read against the zone's top name or a host row.
  if (declaresUpstreamDns(slug, root)) {
    const q = DNS_QUERY_ERROR.exec(String(error || ""));
    return { verdict: "fail", reason: q
      ? `server log not read: ${slug} declares a DNS source, so its ${q[2]} on ${q[3]} is judged by the runner's read of that query (dnsSourceVerdict)`
      : `${slug} declares a DNS source and its error names no query: refused, never read against the zone's top name or a host the server log holds` };
  }
  const body = { error: String(error || "") };
  const status = Number(statusCode);
  const shaped = isUpstreamErrorShape(status, body);
  // A rate limit is read by its exact status: the shared helper's or a leg
  // helper's refusal, or a tool's own upstream answer that names HTTP 429.
  const refused = legRefusalStatus(status, body) === 429 || (shaped && /\bHTTP 429\b/.test(body.error)) ? 429 : null;
  if (!refused && !shaped) return { verdict: "fail", reason: `server log not read: the step's answer (${status || "no status"}) is not an upstream-error answer` };
  let hosts = upstreamHostsForSlug(slug, root);
  if (packHosts?.size) hosts = new Set([...hosts].filter((h) => packHosts.has(h)));
  if (!hosts.size) return { verdict: "fail", reason: `server log not read: ${slug} names no upstream host${packHosts?.size ? " the pack declares" : ""}` };
  const logged = loggedUpstreamFailure({ shapeSlug: slug, refused, hosts, t0, t1, logPath, root });
  if (logged.reason) return { verdict: "fail", reason: `server log: ${logged.reason}` };
  const { row } = logged;
  // Our own limit passing (or a connection of ours failing) on a source this
  // server chose: the log's row is our abort, so the runner reads it too.
  const readMs = ownSourceReadMs(error);
  if (readMs) return { verdict: "read", row, readMs, hosts: [row.host], reason: `server log: the read of ${row.host} ended ${row.status ? `HTTP ${row.status}` : row.error}; the runner's own read of it decides` };
  return { verdict: "upstream", hosts: [row.host], evidence: `server log: ${row.host} answered the server ${row.status ? `HTTP ${row.status}` : row.error} during the step (a keyless GET of the request ${slug}'s definition builds)` };
}

/** serverLogStepVerdict with the runner's read made where the log alone does
 *  not decide: excused only when the runner's own keyless GET of the very
 *  request the server recorded, held to the same limit, gets no answer, a 429
 *  or a 5xx too. A source that answers the runner makes the failure ours. */
export async function serverLogStepReadVerdict({ readWithin = directReadWithin, ...args }) {
  const v = serverLogStepVerdict(args);
  if (v?.verdict !== "read") return v;
  const { row, readMs, hosts } = v;
  const got = await readWithin(row.url, readMs, row.accept ? { accept: row.accept } : undefined);
  const said = got.status ? `HTTP ${got.status} in ${got.ms} ms` : `no answer within ${readMs / 1000} s`;
  if (got.status === 0 || got.status === 429 || got.status >= 500) return { verdict: "upstream", hosts, evidence: `${row.host} gave the server ${row.status ? `HTTP ${row.status}` : row.error} and fails the runner's direct read of the same request too (${said})` };
  return { verdict: "fail", reason: `${row.host} answers the runner's direct read of the same request (${said}), so the server not getting it is ours` };
}

// A SKILL PACK'S FAILURE IS ITS STEPS'. A pack runs other catalog tools (its
// steps) in process. When none of them succeeds it answers a 502 that names
// each failed step, in its message and in fields (src/tools/skill-runner.js,
// src/tool-error-fields.js packFailureOf): `pack` and `failedSteps`, each
// step with its slug, status and message. A step whose input was mapped from
// the output of earlier steps that had failed (`after`) is `blocked` (the
// input could not be built; its handler was never called) or `starved` (the
// handler was called with what could be built). That answer is excused only
// when ALL of these hold, and fails otherwise:
//
//   1. it carries those fields for the pack that was called;
//   2. every failed step that ran is excused by a rule above for a single
//      tool, read from the step's own answer: its tool declares sources the
//      runner reads for itself (declaredSourceVerdict), or it answered a
//      source's fixed sentence (sourceAllowanceVerdict), and the runner's own
//      direct read of that source is refused too, or the server's own
//      failure log holds the step's upstream failure inside the call's window
//      (serverLogStepReadVerdict: where that failure is our own limit on a
//      source we chose, the runner's read of the same request must fail too);
//   3. the host so read is one the PACK declares (a literal `upstreamHosts`
//      in its entry in src/tools/skill-runner.js);
//   4. at least one step is excused that way, and every other failed step
//      had its input mapped from an excused step's missing output, directly
//      or through another such step: it never ran (`blocked`), or it ran and
//      refused that input as input (`starved` with a 4xx). A starved step
//      that answered 500 or above is judged like any step that ran.
//
// A step that failed for any other reason (a tool with no declared source, an
// error of ours, a source that answers the runner) fails the pack, whatever
// the other steps say.
/** The hosts a pack declares, read from its entry in the pack runner. */
export function packUpstreamHosts(pack, root = ROOT) {
  let text = "";
  try { text = readFileSync(join(root, "src", "tools", PACK_RUNNER_FILE), "utf8"); } catch { return new Set(); }
  const at = text.indexOf(`\n  ${JSON.stringify(String(pack))}: {`);
  if (at < 0) return new Set();
  const steps = text.indexOf("steps:", at);
  const declared = DECLARED_HOSTS.exec(text.slice(at, steps < 0 ? at + 400 : steps));
  return declared ? declaredHosts(declared, root) : new Set();
}
/** The verdict on a pack's all-steps-failed answer: null when the answer is
 *  not one (the caller grades it by its other rules), else
 *  { verdict: "upstream", evidence } or { verdict: "fail", reason }. */
export async function packOutageVerdict(args) {
  const st = statusAsWritten(args?.status, args?.body);
  return packVerdictAsWritten(st === args?.status ? args : { ...args, status: st });
}
async function packVerdictAsWritten({ pack, status, body, read = directReadAnswer, readWithin = directReadWithin, root = ROOT, t0, t1, logPath = upstreamFailureLogPath() }) {
  const steps = body?.failedSteps;
  if (![502, 503, 504].includes(status) || typeof body?.pack !== "string" || !Array.isArray(steps) || !steps.length) return null;
  if (body.pack !== pack) return { verdict: "fail", reason: `the answer names the pack ${String(body.pack).slice(0, 40)}, not ${pack}` };
  const declared = packUpstreamHosts(pack, root);
  if (!declared.size) return { verdict: "fail", reason: `the pack ${pack} declares no upstream host` };
  const evidence = [];
  // The steps judged on their own answer first: every one that is not fed by
  // a failed step, and a starved one that did not answer a 4xx.
  const fed = (s) => s?.blocked === true || (s?.starved === true && Number(s?.statusCode) >= 400 && Number(s?.statusCode) < 500);
  const excusedKeys = new Set();
  for (const s of steps) {
    const slug = String(s?.slug || "");
    if (fed(s)) continue;
    let v = (await declaredSourceVerdict({ slug, error: s?.error, read, readWithin, root })) || (await sourceAllowanceVerdict({ slug, error: s?.error, read, root }));
    // The runner's read answers (or there is none): the server's own record
    // of the failure during this call is the other input.
    const logged = v?.verdict === "upstream" ? null : await serverLogStepReadVerdict({ readWithin, slug, statusCode: s?.statusCode, error: s?.error, packHosts: declared, t0, t1, logPath, root });
    if (logged?.verdict === "upstream") v = logged;
    const also = logged ? `; ${logged.reason}` : "";
    if (!v) return { verdict: "fail", reason: `step ${slug} failed for a reason that is no declared source's refusal (ours): ${String(s?.error || "").slice(0, 120)}${also}` };
    if (v.verdict !== "upstream") return { verdict: "fail", reason: `step ${slug}: ${v.reason}${also}` };
    const undeclared = (v.hosts || []).filter((h) => !declared.has(h));
    if (!v.hosts?.length || undeclared.length) return { verdict: "fail", reason: `step ${slug} read ${undeclared.join(", ") || "a host"} the pack ${pack} does not declare` };
    evidence.push(`${slug}: ${v.evidence}`);
    excusedKeys.add(String(s?.as || slug));
  }
  if (!evidence.length) return { verdict: "fail", reason: "no failed step was judged on its own answer: nothing to read the source against" };
  // A fed step is the source's only when what it lacked is an excused step's
  // output, or the output of a fed step already accepted (in chain order).
  for (const s of steps) {
    if (!fed(s)) continue;
    const after = Array.isArray(s.after) ? s.after.map(String) : [];
    if (!after.length || !after.every((k) => excusedKeys.has(k))) return { verdict: "fail", reason: `step ${String(s?.slug)} was fed by no step whose failure is its source's (after: ${after.join(", ") || "none"})` };
    excusedKeys.add(String(s?.as || s?.slug));
  }
  const rest = steps.filter(fed).map((s) => s.slug);
  return { verdict: "upstream", evidence: `every step judged on its own answer failed on its source's side (${evidence.join("; ")})${rest.length ? `; fed by them and not served: ${[...new Set(rest)].join(", ")}` : ""}` };
}
