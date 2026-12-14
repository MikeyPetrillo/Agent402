// x402 Index — the live aggregation layer for the agent payments economy.
//
// Two surfaces:
//   • GET  /index   — public HTML dashboard: every seller we've crawled, their
//                     tool count, network, and last-fetched time. Embeddable.
//   • POST /api/route — Smart Order Router. Given a task description, return the
//                     cheapest matching tool across all crawled sellers.
//
// Both are FREE (mounted outside the paywall) — discovery primitives shouldn't
// cost money, by the same logic as /api/find.
//
// How sellers get into the Index:
//   1. The local Agent402 catalog is always present (no network).
//   2. Optional seeds via X402_INDEX_SEEDS env (comma-separated origins) get
//      crawled every 30 minutes. Each crawl fetches /.well-known/x402 + the
//      seller's openapi.json (when present) and caches the result.
//
// Design notes:
//   • In-memory cache (Map), warm-started from /data at boot so a redeploy
//     never serves a half-crawled ecosystem (see INDEX_CACHE_FILE below).
//     A crawl warms it in <30s and the data is intentionally transient.
//   • All outbound HTTP goes through safeFetch (SSRF-guarded, byte-capped).
//   • Failed crawls log a stale marker; they never crash the process.
//   • The router uses the same lexical scoring shape as /api/find so rankings
//     are consistent whether a buyer searches local-only or cross-seller.
import { pushAll, unshiftAll } from "./spread-safe.js";
import { resolveLocalRefs } from "./openapi-deref.js";
import { manifestEntryExample, openapiOperationExample, openapiQueryExample, probeQueryFromExample, noteProbeExample, probeExampleFor, mergeProbeExamples, ProbeExampleMemo, MAX_EXAMPLES as MAX_PROBE_EXAMPLES, MAX_EXAMPLE_BYTES as MAX_PROBE_EXAMPLE_BYTES, boundedProbeExample } from "./probe-example.js";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
import { dirname } from "node:path";
import { createHash, randomUUID, hash as digestOf } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import { createDocumentCache } from "./json-document.js";
import { shared, sharedWrite, noteSharedLimitsDegraded } from "./shared-limits.js";
import { createListingsStore, listingsStoreEnabled } from "./index-listings-pg.js";
import { trackStoreReady, leased, stateDbEnabled, stateQuery, stateDbSchema, records, importOnce, pgJsonTextMayChange, largeRowTimeoutMs, isStatementTimeout, withStateTx } from "./state-db.js";
import { PARTS_COLLECTION, PARTS_ORPHAN_GRACE_MS, isParted, isPartedHeader, headerHashes, partId, splitEntry, assembleEntry } from "./index-parts.js";
import { SELLER_TOOL_CAP, capSellerEntry, sellerToolsTotal, toolCapLegend, freshListBase, isDescribedTool } from "./seller-tool-cap.js";
import { retryingLoad } from "./store-retry.js";

// The last crawl's probe examples per origin (src/probe-example.js), memory
// only and module-private: no export, persist, snapshot, state DB or replica
// path reads it. When an origin's OpenAPI examples leave it (evicted, or over
// the per-origin bound) the stored /openapi.json validator goes too, so the
// next read is unconditional and a 304 is answered only while its examples are
// still here: on a 304, no entry means the document published none.
const probeExampleMemo = new ProbeExampleMemo({
  onDrop: (origin, part) => { if (part === "openapi") rememberValidator(origin, "/openapi.json", null); },
});
/** Counts only (origins, bytes), never content: for tests. */
export function __probeExampleMemoStatsForTest() { return probeExampleMemo.stats(); }

// Each store is one JSON document: on the volume, or in the state database
// when one is configured (imported from the file once).
const { docs, docFor } = createDocumentCache();
// With a database, a save made while a document's load is still running (or
// failed and re-reading) is refused: it would replace a body nobody read.
// Changes made in that window are kept here instead: the refused save marks
// the document dirty, a key deleted meanwhile is remembered, and when the
// stored body arrives it is merged under memory (deleted keys left out) and
// the merged body is saved.
const unsaved = new Map(); // file -> { dirty, deleted: Set }
const pendingLoad = (d) => d.backend === "pg" && (d.loadState === "loading" || d.loadState === "failed");
function unsavedOf(file) { let u = unsaved.get(file); if (!u) { u = { dirty: false, deleted: new Set() }; unsaved.set(file, u); } return u; }
/** Save a whole body, or mark it dirty for the merge when the load has not read the row. */
function saveOrHold(file, body) {
  const d = docFor(file);
  if (pendingLoad(d)) { unsavedOf(file).dirty = true; return; }
  void d.save(body);
}
/** Remember a key deleted while the load is pending, so the merge does not bring it back. */
function noteDeleted(file, key) {
  if (pendingLoad(docFor(file))) unsavedOf(file).deleted.add(key);
}
/**
 * Load a document with the database, applying its body once it is read (now or
 * after a background re-read) and saving the merge when memory changed in the
 * meantime. `keyOf(entry)` names a body entry for the deleted-key filter.
 */
function loadMerging(file, { apply, persist, keyOf, adapter = null }) {
  const d = docFor(file);
  const onLoad = (body) => {
    if (adapter) sideNoteLoaded(file, adapter, body);
    const u = unsaved.get(file);
    unsaved.delete(file);
    let b = body;
    if (u?.deleted.size) {
      if (Array.isArray(b)) b = b.filter((e) => !u.deleted.has(keyOf(e)));
      else if (b && typeof b === "object") b = Object.fromEntries(Object.entries(b).filter(([k, v]) => !u.deleted.has(keyOf([k, v]))));
    }
    apply(b);
    // With an adapter the save is a merge measured from the row as loaded, so
    // it can always run: it writes only what memory holds beyond the row.
    if (adapter || (u && (u.dirty || u.deleted.size))) persist();
  };
  return trackStoreReady(d.load(null, { onLoad }));
}

// SIDE STORES SHARED BY TWO CONTAINERS (successions, gone-route marks,
// submitted seeds, removed origins). Each is one document, and a whole-body
// save from one container replaced the other's entries. With a database a
// save is now a MERGE: the keys this container set or deleted since it last
// agreed with the row are applied to the row as stored (json-document
// update(), conditional on the row version), and nothing else is touched. A
// re-read on the pull timer folds the other container's changes in the same
// terms: a key the row changed or dropped since we last agreed is applied
// here, while a local change not yet written stays and is written next.
// `adapter`: entries(body) -> [[key, value]], body(entries) -> body,
// local() -> [[key, value]], set(key, value), del(key).
const sideSynced = new Map(); // file -> Map(key -> JSON of the value the row held)
const sideChains = new Map(); // file -> the in-flight merge, so merges run in order
const sideAdapters = new Map(); // file -> adapter
const jsonMap = (entries) => new Map(entries.map(([k, v]) => [k, JSON.stringify(v)]));
function sideMergeSave(file, adapter) {
  sideAdapters.set(file, adapter);
  const d = docFor(file);
  if (d.backend !== "pg") { saveOrHold(file, adapter.body(adapter.local())); return; }
  const base = sideSynced.get(file) || new Map();
  const localEntries = adapter.local();
  const local = jsonMap(localEntries);
  const values = new Map(localEntries);
  const set = [...local].filter(([k, j]) => base.get(k) !== j).map(([k]) => k);
  const del = [...base.keys()].filter((k) => !local.has(k));
  if (!set.length && !del.length) return;
  const next = new Map(base);
  for (const k of set) next.set(k, local.get(k));
  for (const k of del) next.delete(k);
  sideSynced.set(file, next);
  const prev = sideChains.get(file) || Promise.resolve();
  // Entries the row holds that this container does not (another container's,
  // or the stored list when this save runs before the first load lands). The
  // write keeps them; once it lands they are adopted into memory too, so what
  // this container serves matches what it just wrote.
  let adopt = [];
  const delSet = new Set(del);
  const run = prev.then(() => d.update((b) => {
    const m = new Map(adapter.entries(b));
    adopt = [...m].filter(([k]) => !local.has(k) && !delSet.has(k));
    for (const k of set) m.set(k, values.get(k));
    for (const k of del) m.delete(k);
    return adapter.body([...m]);
  }, { fallback: adapter.body([]) })).then((r) => {
    // Not written: forget the agreement so the next save offers every key again.
    if (!r?.ok) { sideSynced.set(file, base); return; }
    // A newer save was queued since this one started: memory may have changed
    // (a restore deletes and saves), so adoption is left to the next re-read.
    if (sideChains.get(file) !== chained) return;
    const held = jsonMap(adapter.local());
    const agreed = sideSynced.get(file) || new Map();
    for (const [k, v] of adopt) {
      if (held.has(k)) continue; // set here since the save started: the local value stands
      adapter.set(k, v);
      agreed.set(k, JSON.stringify(v));
    }
    sideSynced.set(file, agreed);
  }, () => sideSynced.set(file, base));
  const chained = run.finally(() => { if (sideChains.get(file) === chained) sideChains.delete(file); });
  sideChains.set(file, chained);
}
/** The row as loaded becomes the agreement a later merge is measured from. */
function sideNoteLoaded(file, adapter, body) {
  sideAdapters.set(file, adapter);
  sideSynced.set(file, jsonMap(adapter.entries(body)));
}
/** Fold the other container's changes to one side store into memory. */
async function sideRefresh(file) {
  const adapter = sideAdapters.get(file);
  const d = docFor(file);
  if (!adapter || d.backend !== "pg" || !sideSynced.has(file)) return;
  await (sideChains.get(file) || Promise.resolve()).catch(() => {});
  const r = await d.read({ quiet: true }).catch(() => null);
  if (!r?.ok) return;
  const remoteEntries = r.exists ? adapter.entries(r.body) : [];
  const remote = jsonMap(remoteEntries);
  const values = new Map(remoteEntries);
  const base = sideSynced.get(file) || new Map();
  const local = jsonMap(adapter.local());
  for (const [k, j] of remote) if (base.get(k) !== j && local.get(k) !== j) adapter.set(k, values.get(k));
  for (const k of base.keys()) if (!remote.has(k) && local.has(k) && local.get(k) === base.get(k)) adapter.del(k);
  // Local changes not yet written stay pending against the row as now read.
  sideSynced.set(file, remote);
}
/** Re-read every side store (the pull timer). */
export async function refreshIndexSideStores() {
  for (const file of [...sideAdapters.keys()]) { try { await sideRefresh(file); } catch { /* the next pull tries again */ } }
}
/** Test seam: wait for every queued side-store merge. */
export async function __sideStoresSettledForTest() { await Promise.all([...sideChains.values()].map((p) => p.catch(() => {}))); }
import { timedSync } from "./boot-timing.js";
import { esc } from "./ledger-chrome.js";
import { safeFetch, probePublicUrl, OUR_EGRESS_CONNECT_CODES } from "./tools/fetch-guard.js";
import { readTextCapped } from "./capped-body.js";
import { parseRobots, robotsAllows } from "./tools/kit.js";
import { partialFields, clampFields } from "./partial-answer.js";
import { sellerLookupShape, sellerLookupBuildSteps, sellerLookupSlot, sellerBlock } from "./seller-lookup.js";
import { responseContractOf, packResponseContract, responseContractProjection } from "./response-contract.js";
import { deliveryProjection } from "./response-observation.js";
import { sellerReputation, sellerDeliveryRoutes, paywallBelowMinimum, reputationSummaryOf, toolReputationSummaryOf, TOOL_REPUTATION_SUMMARY_LEGEND } from "./seller-reputation.js";
import { capabilityGap, gapNamedBy } from "./capability-gaps.js";
import { requestContractOf, requestContractFromInputSchema, packRequestContract, requestContractProjection, requestContractStrength, prewarmRequestContract, requestContractNamesOf } from "./request-contract.js";
import { toolList } from "./pages.js";
import { walkBazaarPages, isBazaarDiscoveryUrl } from "./bazaar-pager.js";
import { RAILS } from "./rails.js";
import { CHAIN_PAGES, RETIRED_CHAIN_PAGES } from "./market-page.js";
import { TESTNET_NET_RE, TESTNET_CAIP2, dropTestnetOnlyRows, testnetOnlyRow, TESTNET_ONLY_ERROR } from "./testnet-networks.js";
import { WELL_KNOWN_PATH, discoveryNote } from "./discovery-note.js";
import { judgeFreeResponse } from "./tool-judge.js";
import { acceptsOfChallenge, challengeFromLive402, unfillableExtensionOf, quoteFromAccepts, probeMethodsFor, probeAttemptsFor, isQuoteResponse, joinSellerRoute } from "./x402-live-quote.js";
import { evmDomainsOfAccepts, domainTruthFor } from "./evm-usdc-domain.js";
import { priceToMicroUsd, priceUsdOf, isPricedAboveZero, atomicContext, atomicAmountToDollars, tokenDecimalsOf } from "./price-usd.js";
// Re-exported: the dataset snapshot, the server and the tests import it from here.
export { priceToMicroUsd };
import { queryTerms, withoutFiller, isCjkTerm, splitTokens, caseRuns, substringMatcher, arithmeticAsk } from "./query-terms.js";
import { phraseAliasHits } from "./phrase-aliases.js";
import { canonicalHost, getLeaderboardSnapshot, getLeaderboardCircularWallets } from "./leaderboard.js";
import { routeExecuteCovers, routeExecuteHint } from "./tools/route-execute.js";
import { screenTexts, ROW_FIELD_READINGS } from "./listing-screen-offload.js";
import { payeeAddressOk, solanaAddressOk, stellarAddressOk, algorandAddressOk } from "./payee-address.js";
import { servePayeeFields } from "./payee-proof.js";
import { recordSellerRegistrationSeen, getSellerRegistrations, deleteSellerRegistration, ensureSellerRegistrations } from "./stats.js";

import { REPO_URL } from "./repo-link.js";
import { unescapeTemplateSegments } from "./template-path.js";

const LOCAL_SELLER = "self";
// Unsubstituted OpenAPI path templates: "/stock/{symbol}", "/v1/x/{arg}".
// TWO regexes on purpose: `.test()` on a /g regex is STATEFUL (it advances
// lastIndex and alternates true/false across calls), so the predicate is
// non-global and only the extraction is global.
const URL_TEMPLATE_RE = /\{[^{}/]{1,200}\}|%7[Bb][^/]{0,200}?%7[Dd]|\/:[A-Za-z_][A-Za-z0-9_]*(?=\/|$)|<[^<>/&=?]{1,200}>|%3[Cc][^/&=?]{1,200}?%3[Ee]|=YOUR_[A-Za-z0-9_]{0,200}(?=&|$)/;
const URL_TEMPLATE_RE_G = /\{([^{}/]{1,200})\}|%7[Bb]([^/]{0,200}?)%7[Dd]|\/:([A-Za-z_][A-Za-z0-9_]*)(?=\/|$)|<([^<>/&=?]{1,200})>|%3[Cc]([^/&=?]{1,200}?)%3[Ee]|=(YOUR_[A-Za-z0-9_]{0,200})(?=&|$)/g;
// THREE dialects, not one. The brace form is what OpenAPI writes, but a seller
// documenting with Express-style ":domain", or a manifest that URL-encoded its
// own braces into "%7Bdomain%7D", produces a path that is just as uncallable and
// used to sail through. Reported 2026-08-30 by a seller whose row we published
// with two placeholder routes priced at $0.02: /api/v1/hosts/:domain answers 422
// forever, while /api/v1/hosts/allbirds.com?refresh=1 answers 402 as it should.
// He also noted the consequence we could not see - a prober that tries the
// documented path scores the SELLER as unpayable for a service that works.
//
// The colon form is anchored to a whole segment (/:name) so an ordinary path
// containing a colon, or a scheme, is not mistaken for a template.
// A placeholder can also ride in the query a manifest endpoint keeps
// ("?payloads=<url-encoded-json-array>", raw or %3C..%3E encoded, or a
// "=YOUR_KEY" value): the router appends the caller's params after it, so the
// seller would get the placeholder first. Those read as templates too; a real
// query value ("?product=basic") does not.
/** Whether a route (path and query) still holds an unsubstituted placeholder.
 *  The one test every surface reads, so a label never disagrees with the router. */
export function isUrlTemplateRoute(route) { return URL_TEMPLATE_RE.test(String(route || "")); }
// Route text is seller-controlled and unbounded, so every form is bounded: a
// placeholder name is at most 200 characters and cannot hold its own opening
// token, which keeps a test linear on a hostile route (unbounded, 100k "{"
// held the loop for seconds).
const SELF_BAZAAR_ORIGIN = "https://agent402.tools"; // the origin our Bazaar listing is keyed under
const SELF_HOST = canonicalHost(SELF_BAZAAR_ORIGIN);
// The canonical host of each string the whole-cache walks have seen: the self
// check and the alias walk (origins, redirect targets, homepages) each ask it
// once per entry on every walk (the seller summaries, the snapshot, the route
// pool, the directory), and parsing a URL per entry per walk is a cost that
// grows with the whole cache, not with what changed. Cleared when it grows
// past the cache's own scale, so unbounded input never holds memory.
const canonicalHostMemo = new Map(); // string -> canonical host or null
const CANONICAL_HOST_MEMO_MAX = 50_000;
function canonicalHostOf(s) {
  if (typeof s !== "string") return null;
  let h = canonicalHostMemo.get(s);
  if (h === undefined) {
    if (canonicalHostMemo.size >= CANONICAL_HOST_MEMO_MAX) canonicalHostMemo.clear();
    h = canonicalHost(s);
    canonicalHostMemo.set(s, h);
  }
  return h;
}
export function _selfCheckHostMemoForTest() { return canonicalHostMemo; }
/** True when `origin` is this catalog itself: the instance's own base URL or
 *  the production domain, compared by canonical host (so a www. twin, a
 *  trailing slash or letter case never makes our own catalog an outside
 *  seller), or an entry whose manifest was permanently redirected onto one
 *  of them (`redirectedTo`). A ported twin is another host.
 *  A fully qualified spelling (a trailing dot, "agent402.tools.") is the same
 *  host and folds to it, and so does the platform hostname this service is
 *  published under (Railway's RAILWAY_PUBLIC_DOMAIN / RAILWAY_STATIC_URL,
 *  read from the environment, plus any host in SELF_SELLER_HOSTS), which
 *  answers with this catalog too. */
const fqdnFold = (h) => (h && (h.endsWith(".") || h.includes(".:")) ? h.replace(/(?<!\.)\.+(?=$|:)/, "").replace(/^www\./, "") : h);
const selfHostOf = (s) => fqdnFold(canonicalHostOf(s));
const asHostUrl = (v) => { const t = String(v || "").trim(); return t ? (/^https?:\/\//i.test(t) ? t : `https://${t}`) : ""; };
const PLATFORM_SELF_HOSTS = new Set(
  [process.env.RAILWAY_PUBLIC_DOMAIN, process.env.RAILWAY_STATIC_URL, ...String(process.env.SELF_SELLER_HOSTS || "").split(",")]
    .map((v) => fqdnFold(canonicalHost(asHostUrl(v)))).filter(Boolean),
);
export function isSelfSeller(origin, { baseUrl = "", redirectedTo = null } = {}) {
  const base = baseUrl ? selfHostOf(String(baseUrl)) : null;
  const isOurs = (h) => !!h && (h === SELF_HOST || h === base || PLATFORM_SELF_HOSTS.has(h));
  if (isOurs(origin ? selfHostOf(String(origin)) : null)) return true;
  return isOurs(redirectedTo ? selfHostOf(String(redirectedTo)) : null);
}
// One full re-probe of every known origin per cycle, so this constant is the
// single biggest lever on our outbound footprint - it multiplies the seed
// count, not adds to it. Measured 2026-08-23 over 25 live seller origins: a
// revalidating cycle moves ~45.6 KB per document fetched, and 2/3 of sellers
// send a validator but only 38% of those actually answer 304, so conditional
// requests save ~15% and NOT the order of magnitude an earlier comment here
// claimed. At 5 minutes that was ~11.3 GB/day of third-party bandwidth at a
// 500-origin submission cap - which is what a seller noticed and reported
// (#886). 30 minutes cuts it 6x for a staleness cost nobody can act on faster
// than that anyway (a seller who fixes their manifest waits half an hour to
// see it, versus five minutes, and the churn signals downstream all read in
// days). Raise the interval BEFORE raising any seed cap: the cap is linear,
// this is the multiplier.
// 30 min crawl, 1 hr discovery: defined in src/crawl-cadence.js so the pages
// that quote the cadence read the same constants without importing this file.
import { CRAWL_INTERVAL_MS, DISCOVERY_INTERVAL_MS, isSlowOrigin, SLOW_ORIGINS, LIVE_QUOTE_MAX_AGE_MS, NETWORKS_VERIFY_AGE_MS, QUOTE_REFUSED_BACKOFF_MS, QUOTE_REFUSED_BACKOFF_MAX_MS, ROUTE_PROBE_MIN_INTERVAL_MS, PAYWALL_PROBE_MORE_ROUTES, PAYWALL_SCORING_PER_CYCLE, PAYWALL_SCORING_MIN_GAP_MS } from "./crawl-cadence.js";
import { operatorKey } from "./operator-key.js";
import { CRAWLER_UA, CRAWLER_TOKEN } from "./user-agents.js";
import { sellerLoad, bodyHash, landingGate, RequestHeld, runAsRegistrant, revisitHintMsOf } from "./seller-load.js";
// Reads made for a registration (anyone may register any origin, with no proof
// of control) run inside this scope: they are counted on a day count of their
// own (src/seller-load.js takeBudget `unscheduled`), never on the day the
// origin's scheduled crawl and its probes read.
const unscheduledReads = new AsyncLocalStorage();
const readIsUnscheduled = () => unscheduledReads.getStore() === true;
import { routeTiebreakLabels } from "./route-order.js";
import { routeExcludedCategory } from "./route-category.js";
import { withoutAttributions } from "./data-attribution.js";
import { servedSellerName } from "./mpp-seller-screen.js";
import { addSellerProvided, screenSellerUrlForServe, LISTING_NAME_MAX, LISTING_DESCRIPTION_MAX, cleanListingText, cleanListingName, untrustedMarker, screenSellerNameForServe, listingFieldsFinding as listingFieldsFindingOnce, listingRowFields, rowInstructionTexts, rowInstructionFields, rowFieldsInstruct, servedFieldsReadAsInstruction, fieldInstructs, identifierText, sellerProvided, sellerProvidedScreened, EMPTY_SELLER_PROVIDED, warmListingScreens, neutralToolName as neutralToolNameOnce, neutralPath as neutralPathOnce, sellerHostLabel, verifiedOriginOf, servedListingVerdict, verdictKept, ROW_PLAIN, LISTING_SLUG_MAX, cleaningJoins } from "./listing-text.js";
import { looksLikeListingInjection, matchesInjectionPhrase, listingInjectionFinding, descriptiveSentences } from "./listing-screen.js";
import { setFullDescriptionResolver } from "./router-envelope.js";
// THE LISTING SCREEN'S VERDICTS, KEPT BY TEXT. The screen (listingFieldsFinding,
// src/listing-text.js) is a function of the text it reads and nothing else,
// and it costs about a tenth of a millisecond a row: a crawl that stores an
// origin hands the database-backed directory new row objects with the same
// text, and every one was screened again in one turn per origin (a 5,000-row
// origin held the loop for most of a second, and the serve-time screens of
// 2.27.5 made each row about half again as slow). The verdict is kept under a
// SHA-256 digest of every field as written and as served (each with its type
// and length, so no two different inputs share a key) and the position of
// our own word; an input that is not text, a number, a boolean, null or
// undefined is screened every time. At most LISTING_VERDICTS_MAX verdicts are
// kept, the oldest given up first (a miss only screens again).
export const LISTING_VERDICTS_MAX = 400_000;
// A bounded store of answers kept by key. Full, it gives up its oldest key,
// one at a time, through one iterator over the Map's keys kept from the first
// removal on: a Map iterates in insertion order and its iterator follows the
// Map's own changes, so each removal steps past the slots earlier removals
// left once, in all (taking the first key of a fresh iterator each time
// walked every removed slot before it). The iterator is opened only when the
// store is first full, so it never holds the tables the Map outgrew while it
// filled. No list of keys is kept beside the Map: a ring sized to the bound
// held 3 MB per store whatever the store held (5 stores, 16 MB of the
// production-sized heap, scripts/test-offload-stalls.js). It never empties
// itself: a store that cleared itself when full made every row of the next
// pass a miss. `max` 0 keeps nothing; setting it empties the store (a test's
// seam).
function keptAnswers(max) {
  const m = new Map();
  let oldest = null, runs = 0, hits = 0, bound = max;
  return {
    get max() { return bound; },
    set max(v) { bound = Math.max(0, Math.floor(Number(v) || 0)); m.clear(); oldest = null; },
    read(key, compute) {
      if (key == null || bound <= 0) { runs++; return compute(); }
      const kept = m.get(key);
      if (kept !== undefined) { hits++; return kept; }
      runs++;
      const v = compute();
      while (m.size >= bound) {
        oldest ||= m.keys();
        const next = oldest.next();
        if (next.done) { oldest = null; continue; }
        m.delete(next.value);
      }
      m.set(key, v === undefined ? null : v);
      return v;
    },
    /** Whether `key` holds a kept answer (nothing counted). */
    has: (key) => key != null && bound > 0 && m.has(key),
    /** The kept answer for `key`, or undefined (nothing counted, nothing run). */
    peek: (key) => (key != null && bound > 0 ? m.get(key) : undefined),
    /** Keep `v` for `key`, as read() keeps a computed answer (a screen run
     *  elsewhere, for a key that holds none): true when kept. `runs` counts
     *  the screens run here only. */
    seed(key, v) {
      if (key == null || bound <= 0 || m.has(key)) return false;
      while (m.size >= bound) {
        oldest ||= m.keys();
        const next = oldest.next();
        if (next.done) { oldest = null; continue; }
        m.delete(next.value);
      }
      m.set(key, v === undefined ? null : v);
      return true;
    },
    stats: () => ({ runs, hits, kept: m.size }),
    reset() { m.clear(); oldest = null; runs = 0; hits = 0; },
  };
}
// A verdict is kept under the SHA-256 of its text's UTF-8 bytes, which tell
// every well-formed text apart. A text holding a lone surrogate is never kept
// (null: keptAnswers runs the check every time): UTF-8 writes each lone
// surrogate as the same replacement bytes, so two different texts would share
// one digest and one would be answered with the other's verdict.
function textDigest(s) { return s.isWellFormed() ? digestOf("sha256", s, "latin1") : null; }
// The same digest of a key written a piece at a time: each piece's UTF-8 bytes
// go into one reused buffer and the buffer is hashed, so a key over a row's
// fields builds no joined text (a crawl cycle built one per row for each kept
// store, the row's description copied whole each time,
// scripts/test-crawl-cycle-alloc.js). The bytes are the joined text's own, so
// the digest is textDigest's of it, null when any text piece is not well
// formed (every piece is written between ASCII marks, so no surrogate pair
// spans two pieces). A key past the buffer goes on as a joined text.
const KEY_BYTES = Buffer.allocUnsafeSlow(1 << 16);
let keyAt = 0, keySpill = null, keyBad = false;
function keyBegin() { keyAt = 0; keySpill = null; keyBad = false; }
function keyMark(s) { // an ASCII mark: a separator, a tag, a number's digits
  if (keySpill === null && keyAt + s.length <= KEY_BYTES.length) { keyAt += KEY_BYTES.latin1Write(s, keyAt); return; }
  keySpillOver(); keySpill += s;
}
function keyCount(n) { // a length, as its decimal digits
  if (keySpill !== null || keyAt + 16 > KEY_BYTES.length) { keySpillOver(); keySpill += String(n); return; }
  if (n === 0) { KEY_BYTES[keyAt++] = 48; return; }
  let end = keyAt, m = n;
  while (m > 0) { end++; m = Math.floor(m / 10); }
  keyAt = end;
  for (m = n; m > 0; m = Math.floor(m / 10)) KEY_BYTES[--end] = 48 + (m % 10);
}
function keyText(s) {
  if (!keyBad && !s.isWellFormed()) keyBad = true;
  if (keySpill === null && keyAt + s.length * 3 <= KEY_BYTES.length) { keyAt += KEY_BYTES.utf8Write(s, keyAt); return; }
  keySpillOver(); keySpill += s;
}
function keySpillOver() { if (keySpill === null) keySpill = KEY_BYTES.toString("utf8", 0, keyAt); }
function keyEnd() {
  if (keyBad) return null;
  return keySpill !== null ? textDigest(keySpill) : digestOf("sha256", KEY_BYTES.subarray(0, keyAt), "latin1");
}
/** Test seam: the key a text's verdict is kept under (null: not kept). */
export function _textDigestForTest(s) { return textDigest(s); }
const listingVerdicts = keptAnswers(LISTING_VERDICTS_MAX); // digest -> finding (a rule name) or null
function verdictPart(v) {
  if (v === undefined) return "u|";
  if (v === null) return "n|";
  if (typeof v === "string") return `s${v.length}:${v}|`;
  if (typeof v === "number") return `d${Object.is(v, -0) ? "-0" : String(v)}|`;
  if (typeof v === "boolean") return v ? "t|" : "f|";
  return null;
}
// A shown field identical to the written one in its place is keyed "=|" (no
// other part starts with "="), so the key does not hold each text twice.
// verdictPart written into the key buffer (keyBegin): false where it is null.
function keyVerdictPart(v) {
  if (v === undefined) keyMark("u|");
  else if (v === null) keyMark("n|");
  else if (typeof v === "string") { keyMark("s"); keyCount(v.length); keyMark(":"); keyText(v); keyMark("|"); }
  else if (typeof v === "number") keyMark(`d${Object.is(v, -0) ? "-0" : String(v)}|`);
  else if (typeof v === "boolean") keyMark(v ? "t|" : "f|");
  else return false;
  return true;
}
function listingVerdictKey(fields, shown, own, ids) {
  keyBegin();
  keyMark(`${Number(own)}|${Number(ids)}|`); keyCount(fields.length); keyMark("|");
  for (const v of fields) if (!keyVerdictPart(v)) return null;
  keyCount(shown.length); keyMark("|");
  for (let i = 0; i < shown.length; i++) {
    const v = shown[i];
    if (typeof v === "string" && i < fields.length && v === fields[i]) { keyMark("=|"); continue; }
    if (!keyVerdictPart(v)) return null;
  }
  return keyEnd();
}
/** Test seam: the key a listing's fields verdict is kept under. */
export const _listingVerdictKeyForTest = (fields, shown, own, ids) => listingVerdictKey(fields, shown, own, ids);
/** listingFieldsFinding, kept by text (see above). Same arguments and answer. */
function listingFieldsFinding(fields, shown = fields.map((f) => cleanListingText(f)), own = -1, ids = 0) {
  const key = listingVerdicts.max > 0 && Array.isArray(fields) && Array.isArray(shown) ? listingVerdictKey(fields, shown, own, ids) : null;
  return listingVerdicts.read(key, () => listingFieldsFindingOnce(fields, shown, own, ids));
}
/** Test seam: how many screens ran, how many verdicts were reused, how many are kept. */
export function _listingVerdictStatsForTest() { return listingVerdicts.stats(); }
/** Test seam: the store's bound (0 keeps nothing); answers the bound it replaced. */
export function __setListingVerdictsMaxForTest(max) { const was = listingVerdicts.max; listingVerdicts.max = max; return was; }
// The route labels a served row is built with (neutralPath, neutralToolName,
// src/listing-text.js) read the path, and the method, and nothing else, and
// each runs the phrase screen over the path: each kept by the exact text (the
// key is the method's type and text and the path), one store each, every one
// sized past a production index's rows. Same arguments and answers.
const pathLabels = keptAnswers(LISTING_VERDICTS_MAX);
const toolLabels = keptAnswers(LISTING_VERDICTS_MAX);
const labelKey = (method, path) => {
  if (typeof path !== "string") return null;
  const m = verdictPart(method);
  return m === null ? null : `${m}${path}`;
};
function neutralPath(path) { return pathLabels.read(typeof path === "string" ? path : null, () => neutralPathOnce(path)); }
function neutralToolName(method, path) { return toolLabels.read(labelKey(method, path), () => neutralToolNameOnce(method, path)); }
export function _resetListingVerdictsForTest() { listingVerdicts.reset(); }
/** Test seam: the kept route labels, category verdicts and injection verdicts. */
export function _keptAnswersStatsForTest() {
  const p = pathLabels.stats(), t = toolLabels.stats();
  return { labels: { runs: p.runs + t.runs, hits: p.hits + t.hits, kept: p.kept + t.kept }, categories: categoryVerdicts.stats(), injection: injectionVerdicts.stats(), exclusion: exclusionVerdicts.stats() };
}
/** Test seam: set every kept-answer store's bound (0 keeps nothing); answers the earlier bounds. */
export function __setKeptAnswersMaxForTest(max) {
  const stores = [["paths", pathLabels], ["labels", toolLabels], ["categories", categoryVerdicts], ["injection", injectionVerdicts], ["exclusion", exclusionVerdicts]];
  const was = Object.fromEntries(stores.map(([k, st]) => [k, st.max]));
  for (const [k, st] of stores) st.max = typeof max === "object" && max ? max[k] : max;
  return was;
}
export function _resetKeptAnswersForTest() { pathLabels.reset(); toolLabels.reset(); categoryVerdicts.reset(); injectionVerdicts.reset(); exclusionVerdicts.reset(); }
import { sellerDocsUrlFor, sellerDocsFieldOf, storedSellerDocsField, SELLER_DOCS_URL_MAX, SELLER_DOCS_URL_LEGEND } from "./seller-docs-url.js";
export { sellerDocsUrlFor, SELLER_DOCS_URL_MAX, SELLER_DOCS_URL_LEGEND };
import { timSortSteps } from "./timsort-steps.js";
import { registerMemoryStore, approxBytes } from "./memory-stores.js";
import { contained } from "./contained-turn.js";
import { noteTurn, timeSpan, runAsJob } from "./active-jobs.js";
import { createTurns, scheduleIndexWork, TURN_MAX_MS } from "./index-work-turns.js";
import { acquireHeavy, runHeavy, heavyCheckpoint } from "./heavy-turns.js";
import { parsesOffLoop, parseOffLoop, inPlaceRefusal, crawlParseRecallMs, KEEP_PREVIOUS } from "./crawl-parse.js";
import { sellerText, firstSellerText, resourceUrlText, malformedRoute } from "./seller-text.js";
// A seller's host for a span name (bounded; the origin itself when it does not parse).
const hostOfOriginForSpan = (origin) => { try { return new URL(origin).host.slice(0, 60); } catch { return String(origin || "").slice(0, 60); } };

// A seller manifest is third-party JSON: `capabilities.tools` may be a number
// or anything else (a string reached a marketplace attribute unescaped, review
// 2026-08-28). Only a non-negative integer counts; everything else is 0.
function manifestToolCount(manifest) {
  const n = Number(manifest?.capabilities?.tools);
  return Number.isInteger(n) && n >= 0 && n < 1_000_000 ? n : 0;
}

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_OPENAPI_BYTES = 12 * 1024 * 1024; // Agent402's own is ~5 MB; allow headroom
const MAX_DISCOVERY_BYTES = 64 * 1024 * 1024;
// Effectively uncapped for any realistic registry — kept as a sanity guard so a
// malicious registry can't OOM us. Real politeness comes from CRAWL_CONCURRENCY.
const MAX_DISCOVERED_SELLERS = 50000;
const CRAWL_CONCURRENCY = 25; // max parallel seller crawls per cycle — caps outbound fan-out
const HEALTH_WINDOW = 5; // last N crawl outcomes per seller — drives health-aware routing

// Map<originUrl, { manifest, openapi, tools, fetchedAt, error? }>
// Every mutation is observed by the route candidate index (see routeIdx,
// beside routeQuery): a set enqueues the new entry and marks the replaced
// one stale, a delete marks stale, a clear resets. Entries are replaced,
// never mutated, so identity is the whole invalidation rule here as it is
// for the per-entry memos.
// REMOVED ORIGINS (operator lever, see removeOrigin below). Declared ahead of
// the stores it guards so every write path can consult it: the cache, both
// seed sets and the Bazaar maps refuse a removed origin at the write itself,
// which covers every discovery source at once instead of one check per source.
const removedOrigins = new Map(); // origin key -> { origin, removedAt, note }

// ---------------------------------------------------------------------------
// PATH-SCOPED SELLERS (2026-10-01). A seller hosted under a path prefix on a
// shared host (`https://host/app/<name>`, whose /.well-known/x402 and
// /openapi.json answer under that prefix while the host root 404s) is its own
// seller. Its KEY is the origin plus the normalised prefix; a bare origin's key
// is the origin exactly as before, so nothing about an existing seller changes.
//
// The invariants:
//   * every discovery document is read UNDER the prefix (key + path), and a
//     document a redirect served from outside the prefix is not the seller's;
//   * a path seller's routes are stored RELATIVE to its prefix, so the callable
//     URL stays `seller + route` everywhere it is built;
//   * a manifest or OpenAPI row that names a route outside the prefix is
//     dropped, never attributed - otherwise one app on a shared host could
//     claim another app's routes;
//   * robots.txt stays per HOST, read at the root, and its rules are matched
//     against the full path on that host.
// ---------------------------------------------------------------------------
export const SELLER_PREFIX_MAX_CHARS = 200;
export const SELLER_PREFIX_MAX_SEGMENTS = 8;
const SELLER_PREFIX_SEGMENT_RE = /^[A-Za-z0-9._~!$&'()*+,;=:@-]+$/;

/**
 * Normalise a submitted seller URL into a key. Lowercased scheme and host, a
 * non-default port carried, the path case preserved and its trailing slash
 * dropped. Refused: query, fragment, credentials, any percent-encoding (one
 * prefix, one spelling), dot segments, empty segments, and a prefix over
 * SELLER_PREFIX_MAX_CHARS or SELLER_PREFIX_MAX_SEGMENTS. Returns
 * { key, origin, prefix } or { error }.
 */
export function normalizeSellerKey(raw, { protocols = ["https:"] } = {}) {
  const str = String(raw || "").trim();
  let u;
  try { u = new URL(str); } catch { return { error: "origin must be a valid URL" }; }
  if (!protocols.includes(u.protocol)) return { error: "origin must be https" };
  if (u.username || u.password) return { error: "origin must not contain credentials" };
  if (u.search || u.hash || /[?#]/.test(str)) return { error: "submit the origin, optionally with a path prefix, but no query or fragment" };
  const origin = `${u.protocol}//${u.host.toLowerCase()}`;
  // WHATWG URL resolves "." and ".." before we see the path, so the raw text is
  // checked: a prefix that only means something after resolution is refused.
  const rawPath = str.slice(str.indexOf(u.host) + u.host.length).replace(/^:\d+/, "");
  if (/%/.test(rawPath)) return { error: "the path prefix must not be percent-encoded" };
  if (/(^|\/)\.{1,2}(\/|$)/.test(rawPath) || /\\/.test(rawPath)) return { error: "the path prefix must not contain dot segments" };
  let prefix = u.pathname.replace(/(?<!\/)\/+$/, "");
  if (prefix === "") return { key: origin, origin, prefix: "" };
  if (prefix.length > SELLER_PREFIX_MAX_CHARS) return { error: `the path prefix is longer than ${SELLER_PREFIX_MAX_CHARS} characters` };
  const segments = prefix.slice(1).split("/");
  if (segments.length > SELLER_PREFIX_MAX_SEGMENTS) return { error: `the path prefix has more than ${SELLER_PREFIX_MAX_SEGMENTS} segments` };
  if (segments.some((s) => !s || !SELLER_PREFIX_SEGMENT_RE.test(s))) return { error: "the path prefix has an empty or unsupported segment" };
  return { key: `${origin}${prefix}`, origin, prefix };
}

/** { origin, prefix } of a stored seller key; prefix is "" for a bare origin.
 *  Keys are normalised on the way in, so this is a split, not a parse. */
export function sellerKeyParts(key) {
  const s = String(key || "");
  const scheme = s.indexOf("://");
  const slash = scheme >= 0 ? s.indexOf("/", scheme + 3) : -1;
  if (slash < 0) return { origin: s, prefix: "" };
  const prefix = s.slice(slash).replace(/(?<!\/)\/+$/, "");
  return { origin: s.slice(0, slash), prefix: prefix === "/" ? "" : prefix };
}
export const sellerPrefixOf = (key) => sellerKeyParts(key).prefix;
export const sellerHostRootOf = (key) => sellerKeyParts(key).origin;

/** The absolute URL of a seller's route, or null when the joined text would
 *  leave the seller (a route like "@other.host/x" or "//other.host" read as an
 *  authority, or a path outside a path seller's prefix). Every probe that joins
 *  seller + route text builds its URL here, so a crawled route can never aim a
 *  fetch at a different host than the seller it was listed under. */
export function sellerRouteUrl(key, route) {
  const r = String(route || "");
  if (!r.startsWith("/") || r.startsWith("//")) return null;
  let u;
  try { u = new URL(joinSellerRoute(key, r)); } catch { return null; }
  if (u.username || u.password) return null;
  return isUnderSeller(u.href, key) ? u.href : null;
}

// A URL path as compared with a listed route: decoded, one slash between
// segments, no trailing slash, no query, lower case.
const comparablePath = (p) => {
  let s = String(p || "").split(/[?#]/)[0];
  try { s = decodeURIComponent(s); } catch { /* read as written */ }
  return s.toLowerCase().split("/").filter(Boolean);
};
const PATH_PARAM_RE = /^(?:\{[^{}]+\}|:[a-z_]\w*|<[^<>]+>)$/;
/** The routes this index lists at one absolute URL (a template route matches
 *  any value in its place), with the method asked for when one is listed there,
 *  else any method. Empty for an unknown URL and for this host's own routes. */
export function indexedRoutesAt(url, method = null, { baseUrl = "" } = {}) {
  let u;
  try { u = new URL(String(url)); } catch { return []; }
  const path = comparablePath(u.pathname);
  const out = [];
  // The origin's own key, and each path seller above this path.
  const segs = u.pathname.split("/").filter(Boolean).slice(0, SELLER_PREFIX_MAX_SEGMENTS);
  for (const scheme of ["https:", "http:"]) {
    const origin = `${scheme}//${u.host.toLowerCase()}`;
    if (isSelfSeller(origin, { baseUrl })) continue;
    for (let i = 0; i <= segs.length; i++) {
      const key = i ? `${origin}/${segs.slice(0, i).join("/")}` : origin;
      for (const t of cache.get(key)?.tools || []) {
        const want = comparablePath(`${sellerPrefixOf(key)}${typeof t?.route === "string" ? t.route : ""}`);
        if (want.length === path.length && want.every((s, k) => s === path[k] || PATH_PARAM_RE.test(s))) out.push(t);
      }
    }
  }
  const same = method ? out.filter((t) => String(t.method || "").toUpperCase() === String(method).toUpperCase()) : [];
  return same.length ? same : out;
}

/** Is this absolute URL served by the seller - same scheme+host+port and, for a
 *  path seller, at or under its prefix (a segment boundary, never a substring:
 *  /app/x does not own /app/x2)? */
export function isUnderSeller(url, key) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  const { origin, prefix } = sellerKeyParts(key);
  if (`${u.protocol}//${u.host.toLowerCase()}` !== origin.toLowerCase()) return false;
  if (!prefix) return true;
  return u.pathname === prefix || u.pathname.startsWith(`${prefix}/`);
}

/** The seller key a live probe builds its URLs from: the origin this seller's
 *  manifest was permanently redirected to when the crawl recorded one (a
 *  same-host scheme upgrade is the common case), else the stored key itself.
 *  The stored key stays the index key; only the request goes to the recorded
 *  origin. A path seller's documents are never accepted from another origin
 *  (probePath), so its key is always its own. */
export function probeOriginOf(key, redirectedTo) {
  if (typeof redirectedTo !== "string" || !redirectedTo || sellerPrefixOf(key)) return key;
  let u;
  try { u = new URL(redirectedTo); } catch { return key; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return key;
  return u.origin;
}

/** The URL an http probe is re-asked at when its 301/308 names the same
 *  request over https on the same host (a scheme upgrade: hostname, path and
 *  query unchanged); null for every other redirect, which is never followed. */
export function schemeUpgradeOf(target, location) {
  let a, b;
  try { a = new URL(target); b = new URL(String(location || ""), target); } catch { return null; }
  if (a.protocol !== "http:" || b.protocol !== "https:") return null;
  if (a.hostname.toLowerCase() !== b.hostname.toLowerCase()) return null;
  if (a.pathname !== b.pathname || a.search !== b.search) return null;
  if (b.username || b.password) return null;
  return b.href;
}

// Every unpaid per-route probe makes its requests through the public-URL guard
// (assertPublicUrl + the pinned dispatcher, no redirect followed). Tests swap
// the guard for a loopback fetch; production never does.
let probeFetch = (url, opts) => probePublicUrl(url, opts);
export function __setProbeFetchForTest(fn) { probeFetch = typeof fn === "function" ? fn : (url, opts) => probePublicUrl(url, opts); }

/** Thrown instead of sending a probe the host's load controls hold back
 *  (src/seller-load.js); a caller reads it as "not asked", never as an answer. */
export class ProbeSkipped extends Error {
  constructor(reason) { super(`probe not sent: ${reason}`); this.sellerLoadSkip = reason; }
}
// `load` = { kind, gate, chargeTo }: every probe is counted against its host's
// day, and a scheduled crawl's probe (gate) is not sent while the host is held
// by a Retry-After or past the day's budget. `chargeTo` is the seller key being
// crawled: a probe sent to the origin its documents moved to (probeOriginOf) is
// counted on the key's own day, never on the day of the host it lands on, and
// is not sent past a day's allowance of such landings on that host. A 429 or
// 503 answer to a scheduled probe of the host's own origin holds the host; one
// to a probe sent for another operator's origin holds only that operator's
// probes there, and one to a registration's probe only that registrant's
// (src/seller-load.js noteThrottle).
// How long each probe's response took to arrive (headers), keyed on the
// response object, so the paywall verdict can carry it (seller reputation's
// responsiveness reads it). Only the request itself is timed, never a wait
// our own load controls added before it.
const probeAnswerMs = new WeakMap();
async function probeOnce(target, opts, load) {
  const unscheduled = readIsUnscheduled();
  const chargeTo = load?.chargeTo || null;
  if (load?.kind) {
    if (load.gate) {
      const refusal = await sellerLoad.probeRefusal(target, load.kind, { chargeTo });
      if (refusal) throw new ProbeSkipped(refusal);
    } else {
      const b = await sellerLoad.takeBudget(target, load.kind, { essential: true, chargeTo, unscheduled });
      if (b?.ok === false) throw new ProbeSkipped("budget");
    }
  }
  const sentAt = performance.now();
  const res = await probeFetch(target, opts);
  if (res && typeof res === "object") probeAnswerMs.set(res, Math.round(performance.now() - sentAt));
  if (load?.kind && (res?.status === 429 || res?.status === 503)) await sellerLoad.noteThrottle(target, res.status, res.headers?.get?.("retry-after"), { chargeTo, unscheduled });
  return res;
}

/** One unpaid probe of a seller route. An http target answered 301/308 with
 *  the same request over https on the same host is asked once more there,
 *  through the same guard; any other redirect is the answer as given. Returns
 *  the response and the URL that produced it; a thrown error carries the URL
 *  being asked as `probedUrl`. */
export async function probeSellerRoute(target, { load = null, ...opts } = {}) {
  let url = target;
  try {
    let res = await probeOnce(target, opts, load);
    if (res.status === 301 || res.status === 308) {
      const upgraded = schemeUpgradeOf(target, res.headers.get("location"));
      if (upgraded) {
        await res.body?.cancel?.().catch?.(() => {});
        url = upgraded;
        res = await probeOnce(upgraded, opts, load);
      }
    }
    return { res, url };
  } catch (e) {
    if (e && typeof e === "object") e.probedUrl = url;
    throw e;
  }
}

/** A host-absolute path, as a route of this seller: unchanged for a bare
 *  origin; for a path seller, relative to the prefix, or null when it lies
 *  outside it. */
export function scopeRouteToSeller(key, hostPath) {
  const prefix = sellerPrefixOf(key);
  const p = String(hostPath ?? "");
  if (!prefix) return p;
  const [path, query] = [p.split("?")[0], p.includes("?") ? p.slice(p.indexOf("?")) : ""];
  if (path === prefix) return `/${query}`;
  if (!path.startsWith(`${prefix}/`)) return null;
  return path.slice(prefix.length) + query;
}

/** Scope parsed rows to their seller: routes made prefix-relative, rows
 *  outside the prefix dropped. A no-op for a bare origin, so every existing
 *  seller's rows are returned untouched.
 *
 *  The prefix ROOT ("/" or "/?q=1") is kept only when the row declares payment
 *  (a price, or accepts that named a chain). The root of a path seller is
 *  usually its landing page or the function's own index, and an unpriced row
 *  there is not a tool; but a function host often serves ONE paid endpoint at
 *  its own path (GET <prefix>?package=react answers 402), and dropping that row
 *  left the seller listed with no route, no chains and nothing to probe. */
export function rowDeclaresPayment(r) {
  return priceToMicroUsd(r?.price) > 0 || (Array.isArray(r?.networks) && r.networks.length > 0) || r?.paid === true;
}
// Rows already made prefix-relative (a Bazaar row converted in
// bazaarItemToTool, which a single-resource manifest reuses) carry this mark,
// so a second pass cannot read their relative route as host-absolute and drop
// it. A Symbol, so it never reaches JSON or the persisted cache.
const SCOPED_ROW = Symbol("scopedToSeller");
export function scopeRowsToSeller(rows, key) {
  if (!sellerPrefixOf(key) || !Array.isArray(rows)) return rows;
  const out = [];
  for (const r of rows) {
    if (!r || typeof r.route !== "string") continue;
    if (r[SCOPED_ROW]) { out.push(r); continue; }
    const route = scopeRouteToSeller(key, r.route);
    if (route == null) continue;
    if ((route === "/" || route.startsWith("/?")) && !rowDeclaresPayment(r)) continue;
    out.push({ ...r, route, [SCOPED_ROW]: true });
  }
  return out;
}

/** host origin -> path-seller keys on it (longest prefix first), from every
 *  seed and cache key that carries a prefix. Built once per discovery pass. */
function pathSellersByHost() {
  const out = new Map();
  const add = (k) => {
    if (typeof k !== "string" || !sellerPrefixOf(k)) return;
    const o = sellerHostRootOf(k);
    const list = out.get(o) || [];
    if (!list.includes(k)) list.push(k);
    out.set(o, list);
  };
  for (const k of submittedSeeds) add(k);
  for (const k of discoveredSeeds) add(k);
  for (const k of cache.keys()) add(k);
  for (const list of out.values()) list.sort((a, b) => b.length - a.length);
  return out;
}
/** The path seller whose prefix covers this URL, else null. */
function pathSellerOwning(url, hostOrigin, byHost) {
  const list = byHost.get(hostOrigin);
  if (!list) return null;
  for (const k of list) if (isUnderSeller(url, k)) return k;
  return null;
}

function removalKeyOf(raw) {
  const n = normalizeSellerKey(raw, { protocols: ["http:", "https:"] });
  if (!n.error) return n.key;
  // Anything that is not a seller key (a URL with a query, say) still keys on
  // its host, as it always did.
  try {
    const u = new URL(String(raw || "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.protocol}//${u.host.toLowerCase()}`;
  } catch { return null; }
}
/** Has the operator removed this origin from the index? Exact origin (scheme +
 *  host + port); a removed bare origin also covers every path seller on it. */
export function isRemovedOrigin(origin) {
  if (removedOrigins.size === 0) return false;
  const k = removalKeyOf(origin);
  if (!k) return false;
  return removedOrigins.has(k) || removedOrigins.has(sellerHostRootOf(k));
}
class GuardedSet extends Set {
  add(v) { return isRemovedOrigin(v) ? this : super.add(v); }
}
class GuardedMap extends Map {
  set(k, v) { return isRemovedOrigin(k) ? this : super.set(k, v); }
}

// Bumped on every cache mutation, so per-query derivations of the whole cache
// (the alias set, a scored ranking) can be memoized exactly: entries are
// replaced, never mutated, so an unchanged version means an unchanged cache.
let cacheVersion = 0;
/** Changes whenever the crawl cache does; readers memoize derived views on it. */
export function indexCacheVersion() { return cacheVersion; }
// Router replica observer (src/router-pool.js). The router worker thread holds
// a copy of every store a route query reads; each mutation of one of them is
// reported here so the copy follows this thread's state. Null until the pool
// installs it, and in the worker itself (which is the copy).
let replicaObserver = null;
export function _setRouterReplicaObserver(fn) { replicaObserver = typeof fn === "function" ? fn : null; }
// Seller-written fields that every reader takes as text, and the lists it
// takes as lists of text. A crawled listing (parsed JSON) can put a number,
// an object or an array in any of them; a reader that calls a string method
// on one throws, and an uncaught throw takes the process down. Every entry is
// cleaned once as it is stored (crawl, Bazaar fallback, pull, warm start, the
// router worker's replica): a number or boolean becomes its digits, anything
// else that is not text is dropped. A clean entry is stored as it came.
const SELLER_TEXT_KEYS = ["name", "description", "category", "slug", "route", "method", "mimeType", "network", "payTo", "asset", "title", "summary"];
const SELLER_LIST_KEYS = ["tags", "aliases", "networks"];
// Price-like fields the price readers coerce (priceRank, parsePrice, the
// quote readers): text or a finite number, anything else dropped. A JSON
// object can carry "toString" and "valueOf" keys that are not functions, and
// coercing one throws.
const SELLER_PRICE_KEYS = ["price", "maxAmountRequired", "amount", "priceUsd", "amountUsd"];
/** A seller value as a price reader may take it: text or a finite number, else undefined. */
export const sellerNumText = (v) => (typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) ? v : undefined);
// The snake_case spellings of the price keys, each beside its camelCase twin.
// Folding an object puts a usable snake_case value (non-blank text or a
// finite number) into the camelCase key when that key is absent or unusable;
// a usable camelCase value is kept.
const SELLER_PRICE_SNAKE_KEYS = [["price_usd", "priceUsd"], ["amount_usd", "amountUsd"], ["max_amount_required", "maxAmountRequired"]];
const usablePrice = (v) => (typeof v === "string" ? (v.trim() ? v : undefined) : sellerNumText(v));
/** The object with its snake_case price keys folded into the camelCase ones
 *  (see above); the same object when nothing changes. `keepSnake` leaves a
 *  usable snake_case key in place (a stored tool keeps what the seller wrote)
 *  and removes only an unusable one; without it every snake_case key is
 *  removed, so a reader takes one figure per key. */
export function withCamelPriceKeys(o, keepSnake = false) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return o;
  // The common object carries no snake_case key: answered without a loop.
  if (!("price_usd" in o) && !("amount_usd" in o) && !("max_amount_required" in o)) return o;
  let out = null;
  for (let i = 0; i < SELLER_PRICE_SNAKE_KEYS.length; i++) {
    const snake = SELLER_PRICE_SNAKE_KEYS[i][0], camel = SELLER_PRICE_SNAKE_KEYS[i][1];
    if (!(snake in o)) continue;
    const v = usablePrice(o[snake]);
    if (v !== undefined && usablePrice(o[camel]) === undefined) (out ||= { ...o })[camel] = v;
    if (!(keepSnake && (v !== undefined || o[snake] == null))) delete (out ||= { ...o })[snake];
  }
  return out || o;
}
// The manifest and OpenAPI readers price an entry in two passes. The first is
// the reading they have always done, unchanged: the row reader takes
// `price_usd` before `priceUsd` and `price`, a price object takes `amountUsd`,
// `priceUsd`, then `price_usd`, and `amount_usd` and `max_amount_required`
// are not read. An entry that pass prices keeps that price exactly. Only an
// entry it leaves unpriced is read again through widePriceView, where each
// snake_case key stands in for its camelCase twin on the entry itself, its
// `price` and `payment` objects and each `accepts` or `offers` item. The
// snake_case spellings so fill a gap and never move a price: beside an
// `amount` in dollars, `max_amount_required` would otherwise turn the entry
// into an accept quoting base units.
const WIDE_OBJECT_KEYS = ["price", "payment"], WIDE_LIST_KEYS = ["accepts", "offers"];
/** The entry with every snake_case price key folded, nested payment shapes
 *  included; the same object when there is none. */
function widePriceView(o, depth = 0) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return o;
  let out = withCamelPriceKeys(o);
  if (depth >= 2) return out;
  for (const k of WIDE_OBJECT_KEYS) {
    const w = widePriceView(o[k], depth + 1);
    if (w !== o[k]) { if (out === o) out = { ...o }; out[k] = w; }
  }
  for (const k of WIDE_LIST_KEYS) {
    if (!Array.isArray(o[k])) continue;
    let list = null;
    for (let i = 0; i < o[k].length && i < 64; i++) {
      const w = widePriceView(o[k][i], depth + 1);
      if (w !== o[k][i]) (list ||= o[k].slice())[i] = w;
    }
    if (list) { if (out === o) out = { ...o }; out[k] = list; }
  }
  return out;
}
const MANIFEST_TEXT_KEYS = ["name", "description", "homepage", "title", "network", "payTo"];
const asSellerText = (v) => (typeof v === "number" || typeof v === "boolean" ? String(v) : undefined);
function cleanTextKeys(o, keys) {
  let out = null;
  for (const k of keys) {
    const v = o[k];
    if (v === undefined || v === null || typeof v === "string") continue;
    out ||= { ...o };
    const text = asSellerText(v);
    if (text === undefined) delete out[k]; else out[k] = text;
  }
  return out;
}
function cleanSellerTool(t) {
  if (!t || typeof t !== "object" || Array.isArray(t)) return null;
  // A row whose route is not a usable path (an object coerced to text, a
  // non-string, no leading "/") is never stored, so nothing lists or routes it.
  if (t.route !== undefined && malformedRoute(typeof t.route === "number" ? String(t.route) : t.route)) return null;
  let out = cleanTextKeys(t, SELLER_TEXT_KEYS);
  const camel = withCamelPriceKeys(out || t, true);
  if (camel !== (out || t)) out = camel;
  for (const k of SELLER_PRICE_KEYS) {
    const v = (out || t)[k];
    if (v === undefined || v === null || sellerNumText(v) !== undefined) continue;
    out ||= { ...t };
    delete out[k];
  }
  for (const k of SELLER_LIST_KEYS) {
    const v = (out || t)[k];
    if (v === undefined || v === null) continue;
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) continue;
    out ||= { ...t };
    out[k] = Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : asSellerText(x))).filter((x) => x !== undefined)
      : typeof v === "string" ? [v] : [];
  }
  return out || t;
}
// REPEATED TEXT, HELD ONCE. A seller's rows repeat the same short texts on
// every row (its origin, method, source, network ids, payTo addresses, tags,
// the EIP-712 domain), and JSON.parse makes a fresh copy of each: about a
// third of a large seller's row heap (measured 2026-12-05: 1432 B a row on
// production-shaped rows, 1001 B with each repeated text held once; a warm
// start of 6,000 sellers, 367 MB of index heap against 294 MB). After a store
// each row's equal texts point at one copy (values are equal, so every
// reader, answer and persisted line is the same). Texts up to INTERN_MAX_CHARS
// characters, plain objects and arrays down to INTERN_DEPTH levels; a frozen
// object is left as it is. The table of texts lives for one list only.
const INTERN_MAX_CHARS = 256;
// INDEX_ROW_INTERN=off stores rows as parsed (no text sharing).
const INTERN_ROW_TEXTS = String(process.env.INDEX_ROW_INTERN || "").trim().toLowerCase() !== "off";
const INTERN_DEPTH = 3;
const INTERN_STEP_ROWS = 8;
function internRowTexts(x, pool, depth) {
  if (Array.isArray(x)) {
    if (Object.isFrozen(x)) return;
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      if (typeof v === "string") { if (v.length <= INTERN_MAX_CHARS) { const c = pool.get(v); if (c === undefined) pool.set(v, v); else x[i] = c; } }
      else if (v && typeof v === "object" && depth < INTERN_DEPTH) internRowTexts(v, pool, depth + 1);
    }
    return;
  }
  if (!x || typeof x !== "object" || Object.isFrozen(x) || Object.getPrototypeOf(x) !== Object.prototype) return;
  for (const k in x) {
    if (!Object.hasOwn(x, k)) continue;
    const v = x[k];
    if (typeof v === "string") { if (v.length <= INTERN_MAX_CHARS) { const c = pool.get(v); if (c === undefined) pool.set(v, v); else x[k] = c; } }
    else if (v && typeof v === "object" && depth < INTERN_DEPTH) internRowTexts(v, pool, depth + 1);
  }
}
// BACKGROUND SLICES SHARE ONE TURN. The index's background passes (the row
// text sharing below, the route index drain and its compaction, the store-time
// serve prewarm) each run in slices queued with setImmediate, and every
// callback queued before the loop's check phase runs in that same phase: their
// slices added up to one turn. Measured 2026-12-12 on a 500-row seller of
// 96-name contracts: the drain's 12 ms slice, the sharing's 4 ms and the
// prewarm's 4 ms ran back to back, a 14 to 17 ms turn of thread CPU locally and
// 19.5 ms on CI against a 20 ms bound. Now the first slice of a turn opens
// BG_TURN_MS for every slice in that turn (a timer queued then closes
// it before the next turn's slices run), and a later slice in the same turn
// still gets BG_MIN_SLICE_MS of its own, so each pass moves forward every turn
// and no pass waits behind another for good. The turn is one iteration of the
// loop: a timer closes it, so it ends at the next iteration's timers phase. A
// slice that starts in a timer, a pool answer or a microtask (the injection
// prescreen's) opens the turn that the same iteration's check phase shares;
// closed by a setImmediate instead, that check phase opened a second whole
// turn in the same iteration, and the drain's worst turn read 17 ms of its
// own work on CI against a 16 ms bound (scripts/test-index-injection-offload.js).
// 6 ms, not 8: a turn is the shared slice, the last unit's overrun (one
// row's statics, up to 2 ms) and whatever young collection lands in it (3 to
// 4 ms on the fixture), and at 8 ms the worst turns of an all-new cycle's
// drain read 13 ms (scripts/test-index-injection-offload.js).
const BG_TURN_MS = 6;
const BG_MIN_SLICE_MS = 1;
// The turn's 6 ms count from the start of the loop's iteration, not from the
// first slice: the work the iteration ran before that slice (a young
// collection the loop runs as a task between its phases, 1.5 to 2 ms on the
// readers fixture, or another callback) is the same turn's, so the slices get
// what is left of it. Read as the time since the turn before closed (its
// timer, at this iteration's start) less the time the loop sat idle waiting
// since then, so a loop that waited for work opens a whole turn. Work over a
// whole turn before the first slice (another iteration's, or one long
// collection) opens a whole turn after it, as before.
let bgTurnUntil = 0, bgTurnOpen = false, bgTurnClosedAt = -Infinity, bgIdleAtClose = 0;
const loopIdleMs = () => performance.eventLoopUtilization().idle;
const closeBgTurn = () => { bgTurnOpen = false; bgTurnClosedAt = performance.now(); bgIdleAtClose = loopIdleMs(); };
function bgSliceUntil() {
  const now = performance.now();
  if (!bgTurnOpen) {
    let spent = now - bgTurnClosedAt;
    if (spent < BG_TURN_MS) spent -= loopIdleMs() - bgIdleAtClose;
    bgTurnOpen = true;
    bgTurnUntil = now + (spent > 0 && spent < BG_TURN_MS ? BG_TURN_MS - spent : BG_TURN_MS);
    setTimeout(closeBgTurn, 0).unref?.();
  }
  return Math.max(bgTurnUntil, now + BG_MIN_SLICE_MS);
}
/** A background pass's turns, named: `begin()` where a slice starts (the
 *  pass's start, and each resume after a yield), `end()` where it yields or
 *  returns. Each stretch of TURN_NOTE_MS or more is kept by name
 *  (noteTurn, src/active-jobs.js), so a long turn of the pass says which pass
 *  held it. */
function passTurns(name) {
  let at = Date.now(), t0 = performance.now();
  return {
    begin() { at = Date.now(); t0 = performance.now(); },
    end() { try { noteTurn(name, at, performance.now() - t0); } catch { /* timing is best-effort */ } },
  };
}
/** A slice's bound for a pass with its own slice length: the shared turn's
 *  bound (bgSliceUntil) or `sliceMs` from now, whichever is first, so the
 *  readers a crawl cycle invalidates, a market rebuild and a route query
 *  queued in one turn share it rather than each taking a whole slice. */
function sharedSliceUntil(sliceMs) {
  return Math.min(bgSliceUntil(), performance.now() + sliceMs);
}
/** Test seam: the shared turn's length and each slice's floor (ms). */
export const BG_TURN_LIMITS = Object.freeze({ turnMs: BG_TURN_MS, minSliceMs: BG_MIN_SLICE_MS });
// The sharing runs after the store, a slice of rows per event-loop turn (the
// shared background turn, bgSliceUntil): a store of a seller with tens of
// thousands of rows, or a pull folding many, never pays for it in its own
// turn. A row whose field cannot be read (a getter that throws) is left as it
// is. A list the cache no longer holds when its turn comes is dropped.
const internQueue = []; // { origin, tools, i, pool }
let internPumping = false, internIdle = null;
function internPump() {
  const until = bgSliceUntil();
  // At least one step per slice (as the route index drain): a slice left only
  // its floor could read past it at its first check and share nothing.
  for (let first = true; internQueue.length && (first || performance.now() < until); first = false) {
    const job = internQueue[0];
    if (cache.get(job.origin)?.tools !== job.tools) { internQueue.shift(); continue; }
    // A clock read every INTERN_STEP_ROWS rows: 64 rows of nested payment
    // objects ran a slice 2 to 4 ms past its turn's bound.
    const end = Math.min(job.tools.length, job.i + INTERN_STEP_ROWS);
    for (; job.i < end; job.i++) {
      const t = job.tools[job.i];
      if (t && typeof t === "object") { try { internRowTexts(t, job.pool, 1); } catch { /* a field that cannot be read: left as is */ } }
    }
    if (job.i >= job.tools.length) internQueue.shift();
  }
  if (internQueue.length) { setImmediate(internPumpTurn); return; }
  internPumping = false;
  if (internIdle) { const r = internIdle; internIdle = null; r.resolve(); }
}
// Each turn runs contained (src/contained-turn.js): rows are seller data.
const internPumpTurn = contained("index-row-intern", () => {
  try { internPump(); }
  catch (e) { internQueue.shift(); if (internQueue.length) setImmediate(internPumpTurn); else { internPumping = false; if (internIdle) { const r = internIdle; internIdle = null; r.resolve(); } } throw e; }
});
/** Queue the stored rows of `origin` for the sharing (internRowTexts). */
function internToolTexts(origin, tools) {
  if (!Array.isArray(tools) || tools.length < 2) return;
  internQueue.push({ origin, tools, i: 0, pool: new Map() });
  if (!internPumping) { internPumping = true; setImmediate(internPumpTurn); }
}
/** Test hook: resolves once every queued list has been shared. */
export function _internSettledForTests() {
  if (!internPumping) return Promise.resolve();
  if (!internIdle) { let resolve; const promise = new Promise((r) => { resolve = r; }); internIdle = { promise, resolve }; }
  return internIdle.promise;
}
/** Test hook: the sharing applied to a list at once (no queue). */
export function _internToolTextsForTests(tools) {
  const pool = new Map();
  for (const t of tools) if (t && typeof t === "object") { try { internRowTexts(t, pool, 1); } catch { /* left as is */ } }
  return tools;
}

/** The entry with every seller field as its readers take it; the same object when nothing needed it. */
function cleanSellerEntry(v) {
  if (!v || typeof v !== "object") return v;
  let out = null;
  if (v.tools !== undefined && v.tools !== null) {
    if (!Array.isArray(v.tools)) out = { ...v, tools: [] };
    else {
      let tools = null;
      for (let i = 0; i < v.tools.length; i++) {
        const c = cleanSellerTool(v.tools[i]);
        if (c && c === v.tools[i]) { if (tools) tools.push(c); continue; }
        tools ||= v.tools.slice(0, i);
        if (c) tools.push(c);
      }
      if (tools) out = { ...v, tools };
    }
  }
  if (v.manifest && typeof v.manifest === "object") {
    const m = cleanTextKeys(v.manifest, MANIFEST_TEXT_KEYS);
    if (m) (out ||= { ...v }).manifest = m;
  }
  return out || v;
}
/** Test hook: the cleaning every stored entry gets. */
export function _cleanSellerEntryForTests(v) { return cleanSellerEntry(v); }
// PERSIST DIRTY MARKS. The persist rebuilds and hashes only the origins whose
// stored entry may differ from the row it last wrote (persistIndexCacheAsync):
// an origin is marked by every write that can change a persisted field. A
// store or a delete through the cache marks it here; a write made in place on
// rows the cache already holds (the quote probes of a re-price, which land on
// the stored rows and drop gone routes from the stored list) marks it where
// it writes (enrichLiveQuotes). A removed origin needs no mark: the persist
// deletes every row whose origin the cache no longer holds. A mark is taken
// by the persist that starts after it and put back when that persist does not
// record the row.
const persistDirty = { origins: new Set(), all: true };
// The boot's `all`: until a persist takes the marks, a warm start that read
// the whole table may clear it (every origin it folded is held at its row's
// hash, so a persist need rebuild none of them). A persist that took `all`
// and failed gives it back as its own, and nothing clears that.
let bootAllPending = true;
/** Mark an origin's stored entry as changed since its row was written. */
export function markIndexDirty(origin) { if (typeof origin === "string") persistDirty.origins.add(origin); }
// STAMP-ONLY STORES. A scheduled read of a seller whose documents and rows did
// not change stores an entry equal to the one it replaces in every field but
// its read stamp (fetchedAt): the rows are the previous objects
// (keepUnchangedRows) and every other field holds the same values. Such a
// store marks no persist rebuild, no directory rewrite, no row-text sharing
// and no serve prewarm: the origin is noted here instead, and the persist
// writes the stamp alone onto the stored row (writeIndexStamps: a small
// UPDATE of fetchedAt and the row hash, guarded by the hash of the row this
// container holds), so a restart reads the current stamp without the entry
// being serialized again. The crawl rewrote 3,700 to 6,000 unchanged origins
// per cycle before (65-150 MB). INDEX_STAMP_ONLY=off stores as before.
const stampDirty = new Set();
const stampStats = { stores: 0, written: 0, refused: 0, escalated: 0, bytes: 0, lastRebuiltBytes: 0 };
const stampOnlyStoresOn = () => String(process.env.INDEX_STAMP_ONLY || "").trim().toLowerCase() !== "off";
// The values one stamp check compares at most beyond the rows (which are
// compared by identity): a manifest larger than this is stored as a change.
const STAMP_COMPARE_VALUES = 20_000;
/** Whether `v` differs from `prev` in its read stamp alone: the same rows
 *  (the same list, or both empty), a later fetchedAt, and every other own
 *  field holding the same value (a field undefined on one side and absent on
 *  the other reads as absent). */
function stampOnlyStore(prev, v) {
  if (!prev || !v || typeof prev !== "object" || typeof v !== "object") return false;
  const pt = prev.tools, vt = v.tools;
  if (pt !== vt && !(Array.isArray(pt) && Array.isArray(vt) && pt.length === 0 && vt.length === 0)) return false;
  const f = Number(v.fetchedAt), pf = Number(prev.fetchedAt);
  if (typeof v.fetchedAt !== "number" || !Number.isFinite(f) || !Number.isFinite(pf) || !(f > pf)) return false;
  compareLeft = STAMP_COMPARE_VALUES;
  try {
    for (const k in prev) {
      if (!Object.hasOwn(prev, k) || k === "fetchedAt" || k === "tools" || prev[k] === undefined) continue;
      if (!Object.hasOwn(v, k) || !sameValue(prev[k], v[k])) return false;
    }
    for (const k in v) {
      if (!Object.hasOwn(v, k) || k === "fetchedAt" || k === "tools" || v[k] === undefined) continue;
      if (!Object.hasOwn(prev, k) || prev[k] === undefined) return false;
    }
    return compareLeft >= 0;
  } finally { compareLeft = Infinity; }
}
/** Counts of stamp-only stores and of the stamps written (tests, heap report). */
export function indexStampStats() { return { ...stampStats, pending: stampDirty.size }; }

// The screens every served seller row runs, compiled here at import rather
// inside the first sliced step that serves one (src/listing-text.js).
warmListingScreens();
// Origins whose last stored read held only testnet-only rows (and so is not
// listed): a registration answers them with the reason. One per origin read.
const testnetOnlyOrigins = new Set();
class IndexCache extends Map {
  set(origin, v) {
    if (isRemovedOrigin(origin)) { this.delete(origin); return this; }
    // The one funnel: every stored entry is capped at SELLER_TOOL_CAP tools
    // (src/seller-tool-cap.js) and then cleaned, so the route index, the
    // persist, the replica and every reader hold the same list.
    v = cleanSellerEntry(capSellerEntry(v));
    // Mainnet only (src/testnet-networks.js): a row offered only on testnets
    // is never stored, and an entry left with no row is not listed at all,
    // whichever path found the seller (a registration, the crawl, a registry).
    const net = dropTestnetOnlyRows(v);
    if (net.dropped) {
      v = net.entry;
      if (!v.tools.length) { testnetOnlyOrigins.add(origin); this.delete(origin); return this; }
    }
    testnetOnlyOrigins.delete(origin);
    const prev = super.get(origin);
    // A row equal in every field to the one it replaces stays that object
    // (see keepUnchangedRows): what readers built from it is kept with it.
    v = keepUnchangedRows(prev, v);
    // Only the read stamp moved (see STAMP-ONLY STORES): the row's stamp is
    // written on the next persist; nothing built from the rows is rebuilt.
    const stampOnly = stampOnlyStoresOn() && stampOnlyStore(prev, v);
    cacheVersion++;
    if (stampOnly) {
      stampDirty.add(origin);
      stampStats.stores++;
      // The serve screens memoized on the entry stand for the same fields
      // (each slot still checks its own inputs).
      const memo = serveScreenMemo.get(prev);
      if (memo && !serveScreenMemo.has(v)) serveScreenMemo.set(v, memo);
    } else markIndexDirty(origin);
    routeIndexNoteSet(origin, prev, v);
    super.set(origin, v);
    if (stampOnly) {
      if (replicaObserver) replicaObserver("cache", "set", origin, v);
      return this;
    }
    if (INTERN_ROW_TEXTS) internToolTexts(origin, v?.tools);
    if (listings) listingsChanged(origin);
    if (replicaObserver) replicaObserver("cache", "set", origin, v);
    queueServePrewarm(origin, v);
    return this;
  }
  delete(origin) {
    if (super.has(origin)) {
      cacheVersion++;
      routeIndexNoteSet(origin, super.get(origin), null);
      decoratedByOrigin.delete(origin);
      serviceKeyCarry.delete(origin);
      if (replicaObserver) replicaObserver("cache", "delete", origin);
    }
    const had = super.delete(origin);
    if (had && listings) listingsChanged(origin);
    return had;
  }
  clear() { cacheVersion++; servePrewarmQueue.clear(); super.clear(); routeIndexReset(); decoratedByOrigin.clear(); serviceKeyCarry.clear(); if (replicaObserver) replicaObserver("cache", "clear"); }
}
const cache = new IndexCache();
// The Bazaar maps the router reads, observed the same way (keyed by name so
// the replica applies each to the right map).
class ObservedMap extends GuardedMap {
  constructor(kind) { super(); this.kind = kind; }
  set(k, v) { super.set(k, v); if (replicaObserver && super.has(k)) replicaObserver(this.kind, "set", k, v); return this; }
  delete(k) { const had = super.delete(k); if (had && replicaObserver) replicaObserver(this.kind, "delete", k); return had; }
  clear() { super.clear(); if (replicaObserver) replicaObserver(this.kind, "clear"); }
}
// Successions are small and replaced whole; a version lets the pool ship them
// only when they changed.
let successionsVersion = 0;
class VersionedMap extends Map {
  set(k, v) { successionsVersion++; return super.set(k, v); }
  delete(k) { const had = super.delete(k); if (had) successionsVersion++; return had; }
  clear() { successionsVersion++; super.clear(); }
}
// Set of origins auto-discovered from public x402 registries (distinct from
// the env-configured seed list so we can show provenance separately on /index).
const discoveredSeeds = new GuardedSet();

// --- self-serve listing (POST /api/index/register) ---------------------------
// Origins submitted through the public register endpoint. Persisted to /data
// so a submission survives redeploys; silent in-memory fallback without the
// volume (same posture as stats). All probing goes through crawlSeller() —
// this module never fetches a submitted origin directly.
export const SUBMITTED_SEEDS_FILE = "/data/submitted-seeds.json";
const submittedSeeds = new GuardedSet();

// Manual-submission ceiling — a fetch-amplifier guard: every successful probe
// is re-crawled on every cycle forever, so unbounded submissions become
// unbounded outbound fan-out + unbounded /data growth (independent of
// MAX_DISCOVERED_SELLERS, which only guards the registry-discovery path).
// Legitimate growth beyond this goes through DEFAULT_SEEDS or Bazaar discovery.
//
// Sized from MEASURED bytes, not a feeling (25 live seller origins, 2026-08-23):
// a revalidating cycle moves ~45.6 KB per document fetched and ~1.9 documents
// per origin, so one origin costs ~3.8 MB/day at the 30-minute cadence. The
// old pairing (5-minute cadence, cap 500) put our whole crawl set at roughly
// 52 GB/day of other people's bandwidth; the cadence change alone takes that
// to ~8.7 GB/day, and this ceiling adds at most ~5.8 GB/day if every new slot
// ever fills. Net: a 4x larger front door at a third of the old footprint.
//
// The ceiling is NOT a quality gate, and it is no longer a lifetime bucket.
// Three separate bounds do three separate jobs, and conflating them is what
// made the front door fill once and stay full:
//
//   * the register route's rate caps (5/hour/IP, 30/hour global) stop one
//     actor consuming the whole door in a burst - the fairness bound;
//   * this ceiling bounds steady-state outbound cost against the byte budget
//     above - the money bound;
//   * selectReleasableOrigins gives a slot back after 30 days with no
//     successful probe - the continuity bound, so the queue moves forward.
//
// A release is not a deletion: the seller_registrations row survives, so the
// provenance saying a seller came to us through /sell outlives the listing,
// and a seller who comes back re-registers into a free slot. An origin that
// has settled a payment holds its slot three times as long (90 days dark).
// If this fills with LIVE sellers, raise CRAWL_INTERVAL_MS first (it is the
// multiplier), then this (it is linear). It filled with live sellers at 2,000
// (2026-11-03: 1,985 held, 1,489 of them seen routable within the day, half
// settled, none past the idle window), so the ceiling is 4,000 and a
// variable (INDEX_MAX_SUBMITTED_SEEDS): at most ~15 GB/day if every slot fills.
const DEFAULT_MAX_SUBMITTED_SEEDS = Math.max(0, Math.floor(Number(process.env.INDEX_MAX_SUBMITTED_SEEDS))) || 4000;
let submittedSeedsCap = DEFAULT_MAX_SUBMITTED_SEEDS;

/** Test hook: set (or, with no arg, reset) the submission cap. */
export function __testSetSubmittedCap(n) {
  submittedSeedsCap = typeof n === "number" && n >= 0 ? n : DEFAULT_MAX_SUBMITTED_SEEDS;
}

/** The stored submission list into memory. Every stored origin is loaded,
 *  past the cap too: a load that cut the tail would write the cut back to
 *  the store on the merge that follows (the base minus what is held reads as
 *  deleted), so a lowered cap would silently delete the newest submissions.
 *  The cap bounds new growth at the register door; held origins past it
 *  drain through releases. */
export function applyStoredSubmissions(arr) {
  for (const o of Array.isArray(arr) ? arr : []) {
    if (typeof o === "string") { submittedSeeds.add(o); discoveredSeeds.add(o); }
  }
  if (submittedSeeds.size > submittedSeedsCap) console.warn(`[x402-index] ${submittedSeeds.size} submitted origins held, over the cap of ${submittedSeedsCap}: no new submission is accepted until releases bring it under`);
}
/** Test hook: adopt one origin as another container's addition would be. */
export function __testAdoptSubmitted(o) { SUBMITTED_ADAPTER.set(o); }
export function loadSubmittedSeeds() {
  const d = docFor(SUBMITTED_SEEDS_FILE);
  const apply = applyStoredSubmissions;
  if (d.backend === "pg") return loadMerging(SUBMITTED_SEEDS_FILE, { apply, persist: persistSubmittedSeeds, keyOf: (o) => o, adapter: SUBMITTED_ADAPTER });
  try { apply(d.loadSync(null)); } catch { /* absent file / no volume — in-memory only */ }
  return Promise.resolve();
}

const SUBMITTED_ADAPTER = {
  entries: (b) => (Array.isArray(b) ? b.filter((o) => typeof o === "string").map((o) => [o, 1]) : []),
  body: (es) => es.map(([k]) => k),
  local: () => [...submittedSeeds].map((o) => [o, 1]),
  // Another container's addition is held past the cap too: a refused one
  // would be recorded as agreed and written out of the row on the next merge.
  set: (o) => { if (!isRemovedOrigin(o)) { submittedSeeds.add(o); discoveredSeeds.add(o); } },
  del: (o) => { submittedSeeds.delete(o); },
};
function persistSubmittedSeeds() {
  try {
    sideMergeSave(SUBMITTED_SEEDS_FILE, SUBMITTED_ADAPTER);
  } catch { /* best-effort — no volume in local/dev */ }
}

// ---------------------------------------------------------------------------
// SUCCESSION: an origin that has been replaced by another.
//
// Verifying a succession used to do exactly one thing - carry the old origin's
// first-seen date onto the new one so a migrating seller kept its registration
// tenure - and nothing else. The predecessor stayed in the index as a full
// routable seller, so a seller who migrated correctly ended up listed TWICE
// with identical slugs. Reported 2026-09-13 by the first seller to use the
// feature, who noticed their own duplicate before we did. Carrying a duplicate
// seller is the registry inflation we decline to do and collapse when other
// people's listings do it, so it is not something to leave in ours.
//
// A superseded origin joins the same alias set that already hides redirect and
// deployment-hostname duplicates, which is what excludes it from the index
// listing, the router's external pool and route queries in one move rather
// than four. It stays resolvable by direct lookup and says where it went: an
// old link should answer, not 404.
export const SUCCESSIONS_FILE = "/data/origin-successions.json";
const SUCCESSIONS_MAX = 2_000;
const SUCCESSION_MAX_CHAIN = 16;
const successions = new VersionedMap(); // old origin -> { to: new origin, at: recordedAt }

export function loadSuccessions() {
  const d = docFor(SUCCESSIONS_FILE);
  if (d.backend === "pg") return loadMerging(SUCCESSIONS_FILE, { apply: applySuccessions, persist: persistSuccessions, keyOf: ([k]) => k, adapter: SUCCESSIONS_ADAPTER });
  applySuccessions(d.loadSync(null));
  return Promise.resolve();
}
function applySuccessions(obj) {
  try {
    for (const [oldO, newO] of Object.entries(obj || {})) {
      if (successions.size >= SUCCESSIONS_MAX) break; // the ceiling holds on load, not only on write
      // Two shapes: the bare string this file wrote before re-verification
      // existed, and the record it writes now. An old file loads with at=0,
      // which makes every legacy entry due for re-verification immediately -
      // the safe direction, since an entry that no longer holds should stop
      // hiding a seller as soon as we can tell.
      if (typeof oldO !== "string") continue;
      if (typeof newO === "string") successions.set(oldO, { to: newO, at: 0 });
      else if (newO && typeof newO.to === "string") successions.set(oldO, { to: newO.to, at: Number(newO.at) || 0 });
    }
  } catch { /* absent file / no volume - in-memory only */ }
}

function persistSuccessions() {
  // tmp+rename like the other durable stores: a deploy is a SIGTERM, and a
  // truncated file here reads as "no successions", silently restoring every
  // duplicate this exists to hide.
  try {
    sideMergeSave(SUCCESSIONS_FILE, SUCCESSIONS_ADAPTER);
  } catch { /* best-effort - no volume in local/dev */ }
}
const SUCCESSIONS_ADAPTER = {
  // Normalized as memory holds them, so an unchanged entry compares equal.
  entries: (b) => (b && typeof b === "object" && !Array.isArray(b) ? Object.entries(b) : [])
    .map(([k, v]) => [k, typeof v === "string" ? { to: v, at: 0 } : (v && typeof v.to === "string" ? { to: v.to, at: Number(v.at) || 0 } : null)])
    .filter(([k, v]) => typeof k === "string" && v),
  body: (es) => Object.fromEntries(es),
  local: () => [...successions],
  set: (k, v) => applySuccessions({ [k]: v }),
  del: (k) => { successions.delete(k); },
};

// What decides that a listed route exists. A seller's listing is merged from
// their own documents (well-known manifest, OpenAPI, agents.json, llms.txt),
// registry rows (minted by any past settled payment and never retired
// upstream) and what earlier live 402s taught us. The merge only adds, so
// before this a route the seller removed stayed listed through the registry
// row, and re-registering could not clear it. The rule now:
//   - a route the seller's own documents declare is listed (row.declared);
//   - any other route must answer a live 402 (or be observed free) at least
//     every LIVE_PROOF_MAX_AGE_MS: one our reads find without a 402 for that
//     long is dropped (the live-proof clock, noteUnprovenRead), and so is one
//     whose own verb answers 404, 405 or 410;
//   - a 410 on the row's own verb drops even a declared route: the seller is
//     saying it is gone.
// A 404/405 must be seen twice, at least MISS_CONFIRM_MS apart, before the
// route is dropped: one reading taken mid-deploy is not a retirement. A
// seller who re-registers clears every mark on their origin.
// A dropped route is remembered so the next crawl's merge cannot restore it.
// A "miss" mark hides only undeclared rows, so a route the seller declares
// again is listed again at once; a "410" mark hides the route either way. Both
// lapse after GONE_ROUTE_TTL_MS, and the route is probed afresh.
// A "withdrawn" mark is the seller's manifest taking a route back (see
// manifestWithdrawalSteps): keyed by path under the verb "*", it hides every
// row on that path whatever its source, never lapses on the clock, outlives a
// re-registration, and is cleared only when the seller's manifest lists the
// path again.
export const GONE_ROUTES_FILE = "/data/x402-gone-routes.json";
export const GONE_ROUTE_TTL_MS = 30 * 24 * 3600 * 1000;
const GONE_ROUTES_MAX = 20_000;
// The most withdrawn marks one party holds (its origins together, keyed on
// operatorKey: the registrable domain, so subdomains and ports are one
// party): never more than the rows one seller can list (SELLER_TOOL_CAP), and
// a tenth of the whole store. A party past it keeps its newest marks (its
// oldest leaves); a withdrawal is never refused.
export const GONE_WITHDRAWN_PER_PARTY_MAX = Math.min(SELLER_TOOL_CAP, Math.floor(GONE_ROUTES_MAX / 10));
// The most withdrawn marks the store holds across every party: half of it, so
// the expiring 410 and miss marks of every seller always have the other half.
// When it is full a new withdrawal still lands: the party holding the most
// withdrawn marks gives up its oldest one.
export const GONE_WITHDRAWN_TOTAL_MAX = Math.floor(GONE_ROUTES_MAX / 2);
// The marks, keyed "origin METHOD /route" -> { at, kind: "410" | "miss" | "pending" | "withdrawn" }.
// Every add, replace and delete goes through the map, so it also keeps the
// side views right: how many withdrawn marks each origin holds (a row of an
// origin that holds none skips the withdrawn lookup), each party's withdrawn
// marks oldest first, and the marks that expire, oldest first (the cap evicts
// those before any withdrawn mark).
const originOfGoneKey = (k) => { const i = k.indexOf(" "); return i < 0 ? k : k.slice(0, i); };
// The party of an origin, remembered (one URL parse per origin, not per
// mark); the memo is bounded and starts over when full.
const partyMemo = new Map();
const partyOfOrigin = (origin) => {
  const o = String(origin);
  let p = partyMemo.get(o);
  if (p === undefined) {
    try { p = operatorKey(o); } catch { p = o; }
    if (partyMemo.size >= 50_000) partyMemo.clear();
    partyMemo.set(o, p);
  }
  return p;
};
// Counts by key with the largest found in O(1) amortized: each key sits in
// the bucket of its count, and the largest count only moves one step per
// change (a key's count changes by one at a time).
class MaxCounter {
  constructor() { this.counts = new Map(); this.buckets = new Map(); this.max = 0; }
  get(k) { return this.counts.get(k) || 0; }
  add(k, d) {
    const was = this.get(k), now = was + d;
    if (was) { const b = this.buckets.get(was); b.delete(k); if (!b.size) this.buckets.delete(was); }
    if (now > 0) { this.counts.set(k, now); let b = this.buckets.get(now); if (!b) this.buckets.set(now, (b = new Set())); b.add(k); if (now > this.max) this.max = now; }
    else this.counts.delete(k);
    while (this.max > 0 && !this.buckets.has(this.max)) this.max--;
  }
  /** A key holding the largest count, or null. */
  maxKey() { const b = this.buckets.get(this.max); if (b) for (const k of b) return k; return null; }
  clear() { this.counts.clear(); this.buckets.clear(); this.max = 0; }
}
class GoneMarks extends Map {
  constructor() {
    super();
    // origin -> its withdrawn keys, oldest first (its oldest is O(1)).
    this.withdrawnByOrigin = new Map();
    // party -> withdrawn count; party -> its origins' counts (the biggest holder in O(1)).
    this.partyCounts = new MaxCounter();
    this.originCountsOfParty = new Map();
    this.expiring = new Set();
    this.withdrawnTotal = 0;
    this.proofClocks = 0;
  }
  #count(k, m, d) {
    if (!m) return;
    if (m.kind === "unproven") this.proofClocks += d;
    if (m.kind !== "withdrawn") { if (d > 0) this.expiring.add(k); else this.expiring.delete(k); return; }
    const o = originOfGoneKey(k), p = partyOfOrigin(o);
    this.withdrawnTotal += d;
    let keys = this.withdrawnByOrigin.get(o);
    if (d > 0) { if (!keys) this.withdrawnByOrigin.set(o, (keys = new Set())); keys.add(k); }
    else if (keys) { keys.delete(k); if (!keys.size) this.withdrawnByOrigin.delete(o); }
    this.partyCounts.add(p, d);
    let oc = this.originCountsOfParty.get(p);
    if (!oc) this.originCountsOfParty.set(p, (oc = new MaxCounter()));
    oc.add(o, d);
    if (!oc.counts.size) this.originCountsOfParty.delete(p);
  }
  set(k, v) { this.#count(k, super.get(k), -1); super.set(k, v); this.#count(k, v, 1); return this; }
  delete(k) { const m = super.get(k); if (!super.delete(k)) return false; this.#count(k, m, -1); return true; }
  clear() { super.clear(); this.withdrawnByOrigin.clear(); this.partyCounts.clear(); this.originCountsOfParty.clear(); this.expiring.clear(); this.withdrawnTotal = 0; this.proofClocks = 0; }
  /** The key the cap evicts next: the oldest mark that expires, else the oldest withdrawn one. */
  evictionKey() { for (const k of this.expiring) return k; return this.keys().next().value; }
  /** How many withdrawn marks a party, or an origin, holds. */
  partyCount(p) { return this.partyCounts.get(p); }
  originCount(o) { return this.withdrawnByOrigin.get(`${o}`)?.size || 0; }
  /** The oldest withdrawn mark of an origin, or null. */
  oldestOfOrigin(o) { const keys = this.withdrawnByOrigin.get(`${o}`); if (keys) for (const k of keys) return k; return null; }
  /** The origin of party `p` holding the most withdrawn marks, or null. */
  biggestOriginOf(p) { return this.originCountsOfParty.get(p)?.maxKey() ?? null; }
  /** The party holding the most withdrawn marks, or null. */
  biggestParty() { return this.partyCounts.maxKey(); }
}
const goneRoutes = new GoneMarks();
const GONE_KINDS = ["410", "miss", "pending", "withdrawn", "unproven"];
const goneKindOf = (kind) => (GONE_KINDS.includes(kind) ? kind : "miss");
// The verb a withdrawn mark is keyed under: the path, every verb.
const WITHDRAWN_VERB = "*";
export const MISS_CONFIRM_MS = 3600 * 1000;
export const LIVE_PROOF_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const goneKey = (origin, method, route) => `${origin} ${String(method || "GET").toUpperCase()} ${route}`;
// THE LIVE-PROOF CLOCK. An undeclared route whose last live proof is older
// than LIVE_PROOF_MAX_AGE_MS (needsLiveProof) and that our unpaid read then
// asks without a 402 starts a clock: an "unproven" mark under the verb "~"
// plus the row's verb (a key no row's own verb matches, so a build that does
// not know the kind reads a mark that hides nothing). A later read that still
// gets no 402, once the clock is LIVE_PROOF_MAX_AGE_MS old, sets a "miss"
// mark, which takes the undeclared row out of the listing as a confirmed
// miss does (and lapses, and is cleared by a re-registration, the same way).
// Any proof clears the clock. A route we have not asked is never dropped by
// it. At most PROOF_CLOCKS_MAX clocks are held: past it no clock starts (the
// route stays listed), so clocks never evict a 410 or a withdrawal.
const PROOF_CLOCK_VERB = (method) => `~${String(method || "GET").toUpperCase()}`;
export const PROOF_CLOCKS_MAX = Math.floor(GONE_ROUTES_MAX / 4);

export function loadGoneRoutes() {
  const d = docFor(GONE_ROUTES_FILE);
  if (d.backend === "pg") return loadMerging(GONE_ROUTES_FILE, { apply: applyGoneRoutes, persist: persistGoneRoutes, keyOf: ([k]) => k, adapter: GONE_ADAPTER });
  applyGoneRoutes(d.loadSync(null));
  return Promise.resolve();
}
function applyGoneRoutes(obj) {
  try {
    for (const [k, v] of Object.entries(obj || {})) {
      if (goneRoutes.size >= GONE_ROUTES_MAX) break;
      if (typeof k !== "string" || !v || !(Number(v.at) > 0)) continue;
      // A new withdrawn mark, or a 410 or miss key turned withdrawn by the
      // merge, takes the same capped path as setGoneMark.
      if (goneKindOf(v.kind) === "withdrawn" && goneRoutes.get(k)?.kind !== "withdrawn") makeWithdrawnRoom(originOfGoneKey(k));
      goneRoutes.set(k, goneValueOf(v));
    }
  } catch { /* absent file / no volume - in-memory only */ }
}

// A miss the live-proof clock set (not a 404 or 405 read twice) carries
// via: "live-proof", so the two can be told apart in the store.
const GONE_VIA_LIVE_PROOF = "live-proof";
function goneValueOf(v) {
  const m = { at: Number(v.at), kind: goneKindOf(v.kind) };
  if (v.via === GONE_VIA_LIVE_PROOF && m.kind === "miss") m.via = GONE_VIA_LIVE_PROOF;
  return m;
}
const GONE_ADAPTER = {
  entries: (b) => (b && typeof b === "object" && !Array.isArray(b) ? Object.entries(b) : [])
    .filter(([, v]) => v && Number(v.at) > 0)
    .map(([k, v]) => [k, goneValueOf(v)]),
  body: (es) => Object.fromEntries(es),
  local: () => [...goneRoutes],
  set: (k, v) => applyGoneRoutes({ [k]: v }),
  del: (k) => { goneRoutes.delete(k); },
};
let goneSaves = 0;
let goneSaveTimer = null;
function persistGoneRoutes() {
  if (goneSaveTimer) { clearTimeout(goneSaveTimer); goneSaveTimer = null; }
  goneSaves++;
  try {
    sideMergeSave(GONE_ROUTES_FILE, GONE_ADAPTER);
  } catch { /* best-effort - no volume in local/dev */ }
}
// The live-proof clocks change on many rows in one probe pass (a start per
// undeclared route asked past its window, a drop per clock that ran out), and
// each save reads every mark of the store (about 15 MB of garbage at a full
// store, measured). Their changes are saved together: the first one arms one
// save GONE_CLOCK_SAVE_DELAY_MS later and the rest ride it (any immediate save
// on the way takes them too). At two seconds a probe pass that starts clocks
// all through its run saved the whole store every two seconds; at thirty a
// pass of minutes saves it a few times. A process that stops inside the
// delay loses only clocks, which the next read starts again (a clock is a
// seven-day timer, so a start read again is late by one crawl at most).
export const GONE_CLOCK_SAVE_DELAY_MS = 30_000;
let goneClockSaveDelayMs = GONE_CLOCK_SAVE_DELAY_MS;
/** Test seam: the delay of a clock save (ms); null restores the default. */
export function __setGoneClockSaveDelayForTest(ms) { goneClockSaveDelayMs = ms == null ? GONE_CLOCK_SAVE_DELAY_MS : Math.max(0, Number(ms) || 0); }
function persistGoneRoutesSoon() {
  if (goneSaveTimer) return;
  // Contained (src/contained-turn.js): a throw in the save is caught and
  // counted, never thrown into the loop.
  goneSaveTimer = setTimeout(contained("gone-routes-save", () => { goneSaveTimer = null; persistGoneRoutes(); }), goneClockSaveDelayMs);
  goneSaveTimer.unref?.();
}
/** Save a pending clock change now (a probe pass's end, a test). */
export function flushGoneRoutesSave() { if (goneSaveTimer) persistGoneRoutes(); }
/** Test seam: how many whole-store saves of the gone marks were made. */
export function _goneSaveCount() { return goneSaves; }

/** Room for one more withdrawn mark of `origin`, never by refusing it: a
 *  party at GONE_WITHDRAWN_PER_PARTY_MAX gives up its own oldest mark; with
 *  the store's withdrawn total full, the party holding the most gives up its
 *  oldest. */
function makeWithdrawnRoom(origin) {
  const p = partyOfOrigin(origin);
  // A party at its bound: the adding origin gives up its own oldest mark;
  // only an origin that holds none takes room from the party's biggest
  // holder. The party key is a grouping, so tenants a suffix list does not
  // name never evict each other's marks while the adding one has its own.
  if (goneRoutes.partyCount(p) >= GONE_WITHDRAWN_PER_PARTY_MAX) {
    const from = goneRoutes.originCount(origin) > 0 ? origin : goneRoutes.biggestOriginOf(p);
    const k = from ? goneRoutes.oldestOfOrigin(from) : null;
    if (k) goneRoutes.delete(k);
  }
  // The store's withdrawn half full: the largest party's largest origin gives up its oldest.
  if (goneRoutes.withdrawnTotal >= GONE_WITHDRAWN_TOTAL_MAX) {
    const bp = goneRoutes.biggestParty();
    const bo = bp ? goneRoutes.biggestOriginOf(bp) : null;
    const k = bo ? goneRoutes.oldestOfOrigin(bo) : null;
    if (k) goneRoutes.delete(k);
  }
}
/** Set a mark. A new withdrawn mark is always set: room is made by
 *  makeWithdrawnRoom. Answers true. */
function setGoneMark(origin, method, route, at, kind, via) {
  const k = goneKey(origin, method, route);
  if (goneKindOf(kind) === "withdrawn" && goneRoutes.get(k)?.kind !== "withdrawn") makeWithdrawnRoom(origin);
  goneRoutes.delete(k);
  while (goneRoutes.size >= GONE_ROUTES_MAX) goneRoutes.delete(goneRoutes.evictionKey());
  goneRoutes.set(k, goneValueOf({ at, kind, via }));
  return true;
}
export function markRouteGone(origin, method, route, { at = Date.now(), kind = "410", soon = false, via } = {}) {
  setGoneMark(origin, method, route, at, kind, via);
  if (soon) persistGoneRoutesSoon(); else persistGoneRoutes();
}

function clearGoneMark(origin, method, route, { soon = false } = {}) {
  const k = goneKey(origin, method, route);
  if (goneRoutes.delete(k)) { noteDeleted(GONE_ROUTES_FILE, k); if (soon) persistGoneRoutesSoon(); else persistGoneRoutes(); }
}

/** The live-proof clock of a route, or null (see PROOF_CLOCK_VERB). */
export function proofClockOf(origin, method, route, now = Date.now()) {
  return goneMark(origin, PROOF_CLOCK_VERB(method), route, now);
}
function clearProofClock(origin, method, route) {
  clearGoneMark(origin, PROOF_CLOCK_VERB(method), route, { soon: true });
}
/** After an unpaid read of `t` (its own verb `method`) that got no live 402
 *  and no free answer: start the clock on an undeclared row that needs a
 *  proof, or, when its clock is LIVE_PROOF_MAX_AGE_MS old, mark the route a
 *  miss. Answers true when the row leaves the listing. */
export function noteUnprovenRead(origin, method, t, now = Date.now()) {
  if (!t || t.declared !== false || !needsLiveProof(t, now)) return false;
  const clock = proofClockOf(origin, method, t.route, now);
  if (!clock) {
    // A full store starts no clock: a new mark there would evict the oldest
    // mark, which may be a seller's 410 or a confirmed miss.
    if (goneRoutes.proofClocks >= PROOF_CLOCKS_MAX || goneRoutes.size >= GONE_ROUTES_MAX) return false;
    markRouteGone(origin, PROOF_CLOCK_VERB(method), t.route, { at: now, kind: "unproven", soon: true });
    return false;
  }
  if (now - clock.at < LIVE_PROOF_MAX_AGE_MS) return false;
  clearProofClock(origin, method, t.route);
  markRouteGone(origin, method, t.route, { at: now, kind: "miss", soon: true, via: GONE_VIA_LIVE_PROOF });
  return true;
}
/** Test seam: how many live-proof clocks are held. */
export function _proofClockCount() { return goneRoutes.proofClocks; }

/** Clear every mark on an origin (a re-registration). Returns how many. A
 *  withdrawn mark stays: it is the seller's own manifest's word, and the
 *  registration's read of that manifest lifts it when the manifest lists the
 *  path again. */
export function clearGoneMarks(origin) {
  const prefix = `${origin} `;
  let n = 0;
  for (const [k, m] of [...goneRoutes]) if (k.startsWith(prefix) && m.kind !== "withdrawn") { goneRoutes.delete(k); noteDeleted(GONE_ROUTES_FILE, k); n++; }
  if (n) persistGoneRoutes();
  return n;
}

/** The live mark for a route, or null. Expired marks are removed. */
export function goneMark(origin, method, route, now = Date.now()) {
  const k = goneKey(origin, method, route);
  const m = goneRoutes.get(k);
  if (!m) return null;
  if (m.kind !== "withdrawn" && now - m.at > GONE_ROUTE_TTL_MS) { goneRoutes.delete(k); return null; }
  return m;
}
let withdrawnLookups = 0;
/** Test seam: how many times a path was looked up for a withdrawn mark. */
export function _withdrawnLookups() { return withdrawnLookups; }
/** Test seam: the count of withdrawn marks an origin holds. */
export function _withdrawnCount(origin) { return goneRoutes.originCount(origin); }
/** Test seam: apply stored marks as a load or a merge does. */
export function _applyGoneRoutesForTest(obj) { applyGoneRoutes(obj); }
/** Test seam: the count of withdrawn marks the party of an origin holds. */
export function _withdrawnPartyCount(origin) { return goneRoutes.partyCount(partyOfOrigin(origin)); }
/** The withdrawn mark on a route's path, or null. An origin that holds no
 *  withdrawn mark answers null with no lookup. */
export function withdrawnMark(origin, route) {
  if (!goneRoutes.withdrawnByOrigin.has(`${origin}`)) return null;
  withdrawnLookups++;
  const m = goneRoutes.get(goneKey(origin, WITHDRAWN_VERB, pathOf(route)));
  return m && m.kind === "withdrawn" ? m : null;
}
/** Whether a mark takes `t` out of the listing: a 410, a confirmed miss on a
 *  row the seller does not declare, or its path withdrawn by the manifest. */
function rowDropped(origin, t, now) {
  const m = goneMark(origin, t.method, t.route, now);
  if (m && (m.kind === "410" || (m.kind === "miss" && t.declared === false))) return true;
  return withdrawnMark(origin, t.route) != null;
}
export function isRouteGone(origin, method, route, now = Date.now()) {
  const m = goneMark(origin, method, route, now);
  return m != null && m.kind !== "pending";
}

// Removes rows marked gone from `tools` IN PLACE (callers read the array they
// passed). A "miss" mark hides only a row the seller does not declare.
// Returns how many were removed.
export function dropGoneRoutes(tools, origin, now = Date.now()) {
  if (!Array.isArray(tools) || !goneRoutes.size) return 0;
  let n = 0;
  for (let i = tools.length - 1; i >= 0; i--) {
    const t = tools[i];
    if (!t || typeof t.route !== "string") continue;
    if (rowDropped(origin, t, now)) { tools.splice(i, 1); n++; }
  }
  return n;
}

const pathOf = (r) => String(r || "").split("?")[0];
const SOURCE_LABELS = { bazaar: "registry", manifest: "manifest" };
export function listingBasisProjection(t) {
  const at = liveProofAt(t);
  return {
    ...(typeof t?.declared === "boolean" ? { declared: t.declared } : {}),
    ...(t?.provenance ? { source: SOURCE_LABELS[t.provenance] || t.provenance } : {}),
    ...(at > 0 ? { lastVerifiedAt: new Date(at).toISOString() } : {}),
  };
}
/** Stamp `declared` on every row: true when the seller's own documents name
 *  the route (exact path, or an OpenAPI template it instantiates, or the same
 *  template), false otherwise. `declaredRoutes` is any list of { route }. */
export function stampDeclared(tools, declaredRoutes = []) {
  return runSteps(stampDeclaredSteps(tools, declaredRoutes));
}
// The same stamp in steps of FALLBACK_STEP_ROWS rows, for the crawl's lane.
function* stampDeclaredSteps(tools, declaredRoutes = []) {
  if (!Array.isArray(tools)) return tools;
  const exact = new Set();
  const templates = [];
  for (const d of declaredRoutes || []) {
    const r = pathOf(d?.route);
    if (!r) continue;
    exact.add(r);
    if (r.includes("{")) templates.push(r);
  }
  const index = templateIndex(templates);
  for (let i = 0; i < tools.length; i++) {
    if (i && i % FALLBACK_STEP_ROWS === 0) yield;
    const t = tools[i];
    if (!t || typeof t.route !== "string") continue;
    const r = pathOf(t.route);
    t.declared = exact.has(r) || !templatesMatching(index, r).next().done;
  }
  return tools;
}

// WHAT A SELLER'S MANIFEST TAKES BACK. Every crawl rebuilds a seller's rows
// from its documents, so a route only its manifest named leaves with the
// manifest's entry. A route another source also carries (a registry row minted
// by an earlier payment, the seller's OpenAPI) was kept: undeclared, it stayed
// listed while it answered a live 402, and a seller who took it out of the
// manifest could not take it out of the index. Now a complete read of the
// seller's own manifest that no longer names a path the manifest named before
// marks that path withdrawn (a "withdrawn" gone mark under the verb "*"), and
// every row on it leaves the listing, whatever its source, until the manifest
// names the path again.
//   - "Named before": the row carries `manifestListed: true`, stamped by each
//     manifest-branch derivation on the rows whose path the manifest names
//     (`false` on a row only the seller's OpenAPI declares; no field on the
//     rest). A row stored before the stamp existed has none, so for it the
//     rule reads the evidence it has, on a manifest-branch entry: the row's
//     own source tag (`provenance: "manifest"`, a row read from the manifest
//     alone); the previous derivation's manifest paths, while this process
//     holds them (derivedFrom's x402Listed); else the seller's documents read
//     together: a declared row that this read's manifest and OpenAPI both no
//     longer declare, when the OpenAPI read was the seller's own answer (read,
//     or refused by the seller, never failed on our side). A row with none of
//     that (its path still in the OpenAPI, no tag, no held paths: the stored
//     entry never recorded which document declared it) is kept, since
//     dropping it could drop a route only the OpenAPI ever named. That
//     reading ends with the first derivation, which stamps every row.
//   - A read with no manifest (the fallback) carries the stamps forward
//     (carryManifestListedSteps), so the next whole manifest read still
//     withdraws a path removed while the manifest could not be read.
//   - "Complete": the manifest branch's own read (a 200 or a 304 on the kept
//     document), served by this origin (no redirect to another), every
//     catalogue within the reader's MANIFEST_CATALOGUE_READ_MAX entries, no
//     next-page marker, and at least one route read. A manifest that reads as
//     no route at all is an anomaly and withdraws nothing. A failed, oversized,
//     timed-out or non-200 read never reaches this branch. A read that cannot
//     withdraw keeps the stamps the entry held, so the next whole read still
//     knows them.
//   - Only a path another source of this read still carries is marked (a path
//     nothing else carries leaves with the rebuild), so the marks stay few.
//   - A route the manifest never named (registry-only, OpenAPI-only, read from
//     agents.json or llms.txt) is never withdrawn by it; those keep the live
//     proof and gone rules above.
// A path is compared without its query, exactly or by an OpenAPI-style
// template the manifest names; a verb is not compared, so a path the manifest
// still names under any verb keeps all its rows.
const MANIFEST_NEXT_PAGE_KEYS = ["next", "nextCursor", "next_cursor", "nextPage", "next_page"];
/** Whether a parsed manifest was read whole by the catalogue reader. */
export function manifestReadComplete(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return false;
  for (const k of MANIFEST_CATALOGUE_KEYS) {
    const v = manifest[k];
    if (Array.isArray(v) && v.length > MANIFEST_CATALOGUE_READ_MAX) return false;
  }
  const paths = manifest.paths;
  if (paths && typeof paths === "object" && !Array.isArray(paths) && Object.keys(paths).length > MANIFEST_CATALOGUE_READ_MAX) return false;
  for (const k of MANIFEST_NEXT_PAGE_KEYS) if (manifest[k]) return false;
  const pg = manifest.pagination;
  if (pg && typeof pg === "object" && (pg.next || pg.nextCursor || pg.next_cursor || pg.hasMore === true || pg.has_more === true)) return false;
  return true;
}
/** A matcher for the paths a list of rows names: exact, or an instance of a
 *  template one of them is. */
function namedPathsMatcher(rows) {
  const exact = new Set();
  const templates = [];
  for (const d of rows || []) {
    const r = pathOf(d?.route);
    if (!r) continue;
    exact.add(r);
    if (r.includes("{")) templates.push(r);
  }
  const index = templateIndex(templates);
  return { exact, named: (route) => { const r = pathOf(route); return exact.has(r) || !templatesMatching(index, r).next().done; } };
}
/** Does this read take back the row `t` of the entry `prev`? `named` is the
 *  manifest's matcher; `declaredNow` the matcher of every route this read's
 *  documents declare, or null when the OpenAPI read failed on our side. */
function withdrawnByRead(t, prev, named, declaredNow, prevListed = null) {
  if (named(t.route)) return false;
  if (t.manifestListed === true) return true;
  if (t.manifestListed !== undefined || prev?.discoveryPath !== WELL_KNOWN_PATH || prev?.redirectedTo) return false;
  // A row stored before the stamp: evidence the manifest named it, else the
  // seller's documents read together (see "Named before" above).
  if (t.provenance === "manifest") return true;
  if (prevListed && prevListed.has(routePathOf(t.route))) return true;
  return t.declared === true && declaredNow != null && !declaredNow(t.route);
}
/** The withdrawal a complete manifest read makes, in steps for the crawl's
 *  lane: lifts the withdrawn mark of every path the manifest names, and marks
 *  withdrawn every path of a row of `prev` the read takes back
 *  (withdrawnByRead). Persists once. Returns { withdrawn, lifted }.
 *  `declaredRows` is every route this read's documents declare, or null when
 *  the OpenAPI read failed on our side. `withdraw: false` (a manifest read in
 *  part) only lifts. `current`, when given, is this read's merged rows: a
 *  path none of them holds is left unmarked. */
export function* manifestWithdrawalSteps(originUrl, prev, manifestRows, declaredRows = null, { withdraw = true, current = null, prevListed = null } = {}) {
  const { exact, named } = namedPathsMatcher(manifestRows);
  const declaredNow = Array.isArray(declaredRows) ? namedPathsMatcher(declaredRows).named : null;
  let lifted = 0, withdrawn = 0, i = 0;
  for (const p of exact) {
    if (++i % FALLBACK_STEP_ROWS === 0) yield;
    const k = goneKey(originUrl, WITHDRAWN_VERB, p);
    if (goneRoutes.get(k)?.kind === "withdrawn") { goneRoutes.delete(k); noteDeleted(GONE_ROUTES_FILE, k); lifted++; }
  }
  const rows = withdraw && Array.isArray(prev?.tools) ? prev.tools : [];
  const candidates = new Set();
  for (let j = 0; j < rows.length; j++) {
    if (j && j % FALLBACK_STEP_ROWS === 0) yield;
    const t = rows[j];
    if (!t || typeof t.route !== "string" || !withdrawnByRead(t, prev, named, declaredNow, prevListed)) continue;
    const p = pathOf(t.route);
    if (p && !withdrawnMark(originUrl, p)) candidates.add(p);
  }
  // A path no other source still carries leaves with the rebuild itself, so
  // only a path some row of this read (`current`, the merged rows) still
  // holds is marked: the marks stay as few as the conflicts.
  if (candidates.size && Array.isArray(current)) {
    const held = new Set();
    for (let j = 0; j < current.length && held.size < candidates.size; j++) {
      if (j && j % FALLBACK_STEP_ROWS === 0) yield;
      const p = typeof current[j]?.route === "string" ? pathOf(current[j].route) : "";
      if (candidates.has(p)) held.add(p);
    }
    for (const p of candidates) if (!held.has(p)) candidates.delete(p);
  }
  const now = Date.now();
  let capped = 0;
  // Each mark may take room from the biggest holder; the lane yields as it
  // goes so a long withdrawal never holds the loop in one turn.
  let n = 0;
  for (const p of candidates) {
    if (++n % FALLBACK_STEP_ROWS === 0) yield;
    if (setGoneMark(originUrl, WITHDRAWN_VERB, p, now, "withdrawn")) withdrawn++; else capped++;
  }
  if (lifted || withdrawn) yield;
  if (lifted || withdrawn) persistGoneRoutes();
  return { withdrawn, lifted, ...(capped ? { capped } : {}) };
}
/** Removes, in place, every row whose path is withdrawn; steps for the lane.
 *  `named` (the manifest's matcher, when this read's manifest names routes)
 *  lifts the mark of a path it names by a template, and keeps its rows. */
function* dropWithdrawnSteps(tools, originUrl, named = null) {
  if (!Array.isArray(tools) || !goneRoutes.size) return tools;
  let w = 0, lifted = 0;
  for (let i = 0; i < tools.length; i++) {
    if (i && i % FALLBACK_STEP_ROWS === 0) yield;
    const t = tools[i];
    if (t && typeof t.route === "string" && withdrawnMark(originUrl, t.route)) {
      if (!named || !named(t.route)) continue;
      const k = goneKey(originUrl, WITHDRAWN_VERB, pathOf(t.route));
      goneRoutes.delete(k); noteDeleted(GONE_ROUTES_FILE, k); lifted++;
    }
    tools[w++] = t;
  }
  tools.length = w;
  if (lifted) persistGoneRoutes();
  return tools;
}
/** The paths a row of `prev` was stamped manifest-listed under. */
function* manifestListedPathsSteps(prev) {
  const out = new Set();
  const rows = Array.isArray(prev?.tools) ? prev.tools : [];
  for (let i = 0; i < rows.length; i++) {
    if (i && i % FALLBACK_STEP_ROWS === 0) yield;
    if (rows[i]?.manifestListed === true && typeof rows[i].route === "string") out.add(pathOf(rows[i].route));
  }
  return out;
}
/** A read with no manifest (the fallback) carries the entry's stamps: a row
 *  on a path a row of `prev` was stamped manifest-listed under is stamped
 *  again, so the next whole manifest read can still withdraw a path the
 *  seller removed while its manifest could not be read. Nothing else is
 *  written; steps for the lane. */
function* carryManifestListedSteps(tools, prev) {
  if (!Array.isArray(tools) || !Array.isArray(prev?.tools) || !prev.tools.length) return tools;
  const kept = yield* manifestListedPathsSteps(prev);
  if (!kept.size) return tools;
  for (let i = 0; i < tools.length; i++) {
    if (i && i % FALLBACK_STEP_ROWS === 0) yield;
    const t = tools[i];
    if (t && typeof t.route === "string" && kept.has(pathOf(t.route))) t.manifestListed = true;
  }
  return tools;
}
/** Stamps `manifestListed`: true on the rows whose path the manifest names,
 *  false on the other declared rows (stampDeclared ran first), and no field on
 *  the rest; steps for the lane. `keep` (a read that could not withdraw: in
 *  part, no route, another origin's) is the entry the stamps are kept from:
 *  a path one of its rows was stamped under stays stamped, so the next whole
 *  read still knows it. */
function* stampManifestListedSteps(tools, manifestRows, keep = null) {
  if (!Array.isArray(tools)) return tools;
  const { named } = namedPathsMatcher(manifestRows);
  const kept = keep ? yield* manifestListedPathsSteps(keep) : new Set();
  for (let i = 0; i < tools.length; i++) {
    if (i && i % FALLBACK_STEP_ROWS === 0) yield;
    const t = tools[i];
    if (!t || typeof t.route !== "string") continue;
    if (named(t.route) || (kept.size && kept.has(pathOf(t.route)))) t.manifestListed = true;
    else if (t.declared === true) t.manifestListed = false;
    else if (Object.hasOwn(t, "manifestListed")) delete t.manifestListed;
  }
  return tools;
}

/** When a row last proved it is for sale by answering us: a live 402, a
 *  live-verified chain list, or an observed free answer. 0 when never. */
export function liveProofAt(t) {
  const learnedAt = (t?.quoteSource === "live-402" || t?.quoteSource === "live-200") ? Number(t?.quoteObservedAt) || 0 : 0;
  return Math.max(Number(t?.liveProvenAt) || 0, Number(t?.networksVerifiedAt) || 0, Number(t?.freeObservedAt) || 0, learnedAt);
}
/** An undeclared row whose last live proof is older than the window. */
export function needsLiveProof(t, now = Date.now()) {
  return t?.declared === false && now - liveProofAt(t) > LIVE_PROOF_MAX_AGE_MS;
}

export function _resetGoneRoutes() { goneRoutes.clear(); }
/** Test seam: set a mark as markRouteGone does, without the save (a test that fills the cap). */
export function _setGoneMarkForTest(origin, method, route, at, kind) { setGoneMark(origin, method, route, at, kind); }
/** Test seam: how many marks are held, and the cap. */
export function _goneMarksSize() { return { size: goneRoutes.size, max: GONE_ROUTES_MAX }; }

/**
 * Record a VERIFIED succession. Refuses the two shapes that would hide a
 * seller entirely rather than deduplicate one:
 *  - self-succession, and
 *  - a cycle (B already succeeded by A, so recording A->B would hide both).
 */
export function recordSuccession(oldOrigin, newOrigin) {
  const a = String(oldOrigin || ""), b = String(newOrigin || "");
  if (!a || !b) return false;
  if (isRemovedOrigin(a) || isRemovedOrigin(b)) return false;
  // Walk the chain from the claimant: if it leads back to the predecessor,
  // this would close a loop and both origins would drop out of every listing.
  // The walk starts AT the claimant, so hop zero is the self-succession case
  // (A succeeds A) - one check, not two, and a separate `a === b` guard above
  // would be dead code that no mutation can kill.
  let cur = b, hops = 0;
  while (cur) {
    if (sameOrigin(cur, a)) return false;
    // A chain we ran out of budget to walk is a chain we did not verify, and
    // an unverified cycle check must refuse rather than fall through: every
    // origin in a closed loop passes "successor present and healthy" and they
    // would all be hidden, which is the exact outcome this guard prevents.
    if (++hops >= SUCCESSION_MAX_CHAIN) return false;
    cur = successions.get(cur)?.to;
  }
  // Bounded like the submitted-seed store it sits beside: this map is fed by
  // the same unauthenticated endpoint, persists to the same shared volume, and
  // has no eviction of its own.
  if (!successions.has(a) && successions.size >= SUCCESSIONS_MAX) return false;
  successions.set(a, { to: b, at: Date.now() });
  persistSuccessions();
  return true;
}

/** The origin that replaced this one, or null. */
export function succeededBy(origin) {
  return successions.get(String(origin || ""))?.to || null;
}

/**
 * Forget a succession, so the predecessor is listed again.
 *
 * Retirement used to be write-once with no delete anywhere in this file, which
 * made a wrong one permanent: the obvious self-serve remedy (register the old
 * origin naming the new one as `replaces`) is refused by the cycle guard, so
 * the only lever was hand-editing the volume. Two levers exist now - this, for
 * an operator, and reverifySuccessions below, which is the seller's own.
 */
export function revokeSuccession(oldOrigin) {
  const key = String(oldOrigin || "");
  if (!successions.delete(key)) return false;
  noteDeleted(SUCCESSIONS_FILE, key);
  persistSuccessions();
  return true;
}

/** Every recorded succession, for an operator surface. Counts and origins only. */
export function listSuccessions() {
  return [...successions.entries()].map(([from, r]) => ({ from, to: r.to, recordedAt: r.at || null }));
}

// ---------------------------------------------------------------------------
// REMOVAL: an operator lever that takes ONE origin out of the index and the
// router for good. Every other exit from the index is automatic and reversible
// by the seller (a release after 30 dark days, a succession the marker backs);
// this one is deliberate, keyed on an exact origin, persisted, and consulted
// at every write path (see GuardedSet / GuardedMap / IndexCache above), so no
// registry, Bazaar row, warm start or re-crawl can bring the origin back.
// Undo is restoreOrigin, which only lifts the block: the owner re-registers.
export const REMOVED_ORIGINS_FILE = "/data/removed-origins.json";
export const REMOVED_ORIGIN_ERROR = "origin removed at the owner's request";
const REMOVED_ORIGINS_MAX = 5_000;
const removedFile = () => process.env.REMOVED_ORIGINS_FILE || REMOVED_ORIGINS_FILE;
// Where the index knew a removed origin from, read before the purge, so the
// operator can tell how it comes back once restored: a configured seed or a
// registry listing returns by itself, an origin only its owner submitted
// returns when the owner registers again. Kept on the stored record; a record
// written before this field reads as not recorded (null).
const REMOVAL_SOURCES = ["config", "registry", "owner", "crawl"];
const AFTER_RESTORE = {
  config: "a configured seed: crawled and listed again on the next crawl cycle",
  registry: "known from a registry: listed again by itself after the next registry read and crawl, with its history started fresh",
  owner: "submitted by its owner: listed again only when the owner registers it",
  crawl: "found by a crawl: listed again only when a registry, a seed or its owner names it",
};
function removalRecord(k, r) {
  const kf = Array.isArray(r?.knownFrom) ? REMOVAL_SOURCES.filter((x) => r.knownFrom.includes(x)) : null;
  return { origin: k, removedAt: Number(r?.removedAt) || 0, note: typeof r?.note === "string" ? r.note.slice(0, 500) : "", ...(kf ? { knownFrom: kf } : {}) };
}
/** How a removed origin returns once restored: the first source in REMOVAL_SOURCES order, else null. */
function removalReturn(knownFrom) {
  if (!Array.isArray(knownFrom)) return { knownFrom: null, returnsBy: null, afterRestore: "where the index knew this origin from was not recorded" };
  const returnsBy = REMOVAL_SOURCES.find((x) => knownFrom.includes(x)) || null;
  return { knownFrom, returnsBy, afterRestore: returnsBy ? AFTER_RESTORE[returnsBy] : "the index held nothing for this origin" };
}

/**
 * Strict form for the operator route: a bare http(s) origin, nothing else.
 * No name matching, no wildcards, no path. Returns the key or null.
 */
export function strictOriginKey(raw) {
  const str = String(raw || "").trim();
  if (!str || str.length > 300 || /[*\s]/.test(str)) return null;
  let u;
  try { u = new URL(str); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  if (u.search || u.hash) return null;
  if (!u.hostname.includes(".")) return null;
  // A path seller is removed by its exact key; a bare origin as before.
  if (u.pathname && u.pathname !== "/") {
    const n = normalizeSellerKey(str, { protocols: ["http:", "https:"] });
    return n.error ? null : n.key;
  }
  return `${u.protocol}//${u.host.toLowerCase()}`;
}

// Whether the removal list's load has been started in this process (by the
// crawler's start, the boot with the crawler off, or the first operator or
// registration call), so a removal made with the crawler off is never saved
// over a stored list nobody read.
let removalsLoadStarted = false;
function ensureRemovalsLoaded() { if (!removalsLoadStarted) loadRemovedOrigins(); }
/**
 * Whether the removal list is known: always on the volume; with a database,
 * once its row has been read. Until then registration is refused and the
 * router offers no outside seller (fail closed), since any of them could be
 * one the operator removed.
 */
export function removalsKnown() {
  if (routerReplica) return routerReplica.removalsKnown === true;
  ensureRemovalsLoaded();
  const d = docFor(removedFile());
  return d.backend !== "pg" || d.loadState === "ok";
}
export const REMOVALS_NOT_LOADED_ERROR = "the removed-origins list has not loaded yet (state database unreachable); try again shortly";

export function loadRemovedOrigins() {
  removalsLoadStarted = true;
  const d = docFor(removedFile());
  const apply = (arr) => {
    for (const r of Array.isArray(arr) ? arr : []) {
      if (removedOrigins.size >= REMOVED_ORIGINS_MAX) break;
      const k = strictOriginKey(r?.origin);
      if (!k) continue;
      removedOrigins.set(k, removalRecord(k, r));
    }
    // A removal loaded after the stores were filled (a hand edit, a test) must
    // still take effect: purge whatever is already held.
    for (const k of removedOrigins.keys()) purgeOrigin(k);
  };
  if (d.backend === "pg") { loadMerging(removedFile(), { apply, persist: persistRemovedOrigins, keyOf: (r) => strictOriginKey(r?.origin), adapter: REMOVED_ADAPTER }); return removedOrigins.size; }
  try { apply(d.loadSync(null)); } catch { /* absent file / no volume - in-memory only */ }
  return removedOrigins.size;
}

function persistRemovedOrigins() {
  // tmp+rename: a truncated file here reads as "nothing removed", which would
  // quietly bring every removed origin back on the next boot.
  try {
    sideMergeSave(removedFile(), REMOVED_ADAPTER);
  } catch { /* best-effort - no volume in local/dev */ }
}
// A removal another container records purges here; a restore it records
// lifts the removal here too.
const REMOVED_ADAPTER = {
  entries: (b) => (Array.isArray(b) ? b.map((r) => [strictOriginKey(r?.origin), r]).filter(([k]) => k)
    .map(([k, r]) => [k, removalRecord(k, r)]) : []),
  body: (es) => es.map(([, v]) => v),
  local: () => [...removedOrigins],
  set: (k, r) => {
    if (!removedOrigins.has(k) && removedOrigins.size >= REMOVED_ORIGINS_MAX) return;
    removedOrigins.set(k, removalRecord(k, r));
    purgeOrigin(k);
  },
  del: (k) => { removedOrigins.delete(k); },
};

// Whether a stored key falls under a removal key: a bare-origin key also
// covers every path seller on that host.
function removalMatcher(key) {
  return (o) => { const k = removalKeyOf(o); return k === key || (!sellerPrefixOf(key) && k != null && sellerHostRootOf(k) === key); };
}
// Drop every piece of state keyed on this origin. Returns what was held.
function purgeOrigin(key) {
  const held = { cache: false, submitted: false, discovered: false, successions: 0 };
  const match = removalMatcher(key);
  for (const o of [...submittedSeeds]) if (match(o)) { submittedSeeds.delete(o); held.submitted = true; }
  for (const o of [...discoveredSeeds]) if (match(o)) { discoveredSeeds.delete(o); held.discovered = true; }
  for (const o of [...cache.keys()]) if (match(o)) { cache.delete(o); held.cache = true; }
  for (const o of [...bazaarToolsByOrigin.keys()]) if (match(o)) bazaarToolsByOrigin.delete(o);
  for (const o of [...bazaarQualityByOrigin.keys()]) if (match(o)) bazaarQualityByOrigin.delete(o);
  for (const [from, r] of [...successions]) if (match(from) || match(r.to)) { successions.delete(from); held.successions++; }
  for (const o of [...successionScanAt.keys()]) if (match(o)) successionScanAt.delete(o);
  for (const k of [...forcedCrawlAt.keys()]) if (match(k)) forcedCrawlAt.delete(k);
  probeExampleMemo.purge(match);
  try { clearOriginProbeState(key); } catch { /* best-effort */ }
  try { deleteSellerRegistration(key); } catch { /* best-effort */ }
  return held;
}

/**
 * Remove one origin from the index and the router, permanently.
 * Returns { removed, origin, removedAt, held } or { error }.
 */
const STRICT_ORIGIN_ERROR = "pass an exact origin such as https://seller.example (scheme and host, optional port and path prefix, no query, no wildcard)";

/**
 * What removing this origin would take, read only: the entries the index
 * holds for it, where it is known from and how it would come back once
 * restored. For an origin already removed, the provenance stored with the
 * removal (the state it was read from is gone).
 */
export function removalPreview(raw) {
  ensureRemovalsLoaded();
  const key = strictOriginKey(raw);
  if (!key) return { error: STRICT_ORIGIN_ERROR };
  const rec = removedOrigins.get(key);
  const held = removalHeld(key);
  const knownFrom = rec ? (rec.knownFrom ?? null) : held.knownFrom;
  delete held.knownFrom;
  return { origin: key, removed: Boolean(rec), ...(rec ? { removedAt: rec.removedAt } : {}), held, ...removalReturn(knownFrom) };
}
function removalHeld(key) {
  const match = removalMatcher(key);
  const held = { cached: false, sellers: 0, source: null, tools: 0, toolsTotal: 0, registryRows: 0, submitted: false, discovered: false, successions: 0 };
  let registry = false, config = false;
  for (const [o, v] of cache) {
    if (!match(o)) continue;
    held.cached = true; held.sellers++;
    const n = Array.isArray(v?.tools) ? v.tools.length : 0;
    held.tools += n;
    held.toolsTotal += v?.toolsCapped === true && Number.isFinite(Number(v.toolsTotal)) ? Number(v.toolsTotal) : n;
    if (o === key || held.source == null) held.source = typeof v?.source === "string" ? v.source : held.source;
    if (v?.source === "bazaar-fallback") registry = true;
  }
  for (const [o, arr] of bazaarToolsByOrigin) if (match(o)) { registry = true; held.registryRows += Array.isArray(arr) ? arr.length : 0; }
  for (const o of submittedSeeds) if (match(o)) { held.submitted = true; break; }
  for (const o of discoveredSeeds) if (match(o)) { held.discovered = true; break; }
  for (const o of configuredSeeds()) if (match(o)) { config = true; break; }
  for (const [from, r] of successions) if (match(from) || match(r.to)) held.successions++;
  const flags = { config, registry, owner: held.submitted, crawl: held.discovered || held.cached };
  held.knownFrom = REMOVAL_SOURCES.filter((x) => flags[x]);
  // "crawl" is the fallback word: named only when nothing more specific is.
  if (held.knownFrom.length > 1) held.knownFrom = held.knownFrom.filter((x) => x !== "crawl");
  return held;
}

export function removeOrigin(raw, { note = "" } = {}) {
  ensureRemovalsLoaded();
  const key = strictOriginKey(raw);
  if (!key) return { error: STRICT_ORIGIN_ERROR };
  if (!removedOrigins.has(key) && removedOrigins.size >= REMOVED_ORIGINS_MAX) return { error: `removed list is full (${REMOVED_ORIGINS_MAX})` };
  const rec = removedOrigins.get(key) || { origin: key, removedAt: Date.now(), note: String(note || "").slice(0, 500), knownFrom: removalHeld(key).knownFrom };
  removedOrigins.set(key, rec);
  persistRemovedOrigins();
  const held = purgeOrigin(key);
  persistSubmittedSeeds();
  if (held.successions) persistSuccessions();
  console.log(`[x402-index] origin removed by operator: ${key}`);
  return { removed: true, origin: key, removedAt: rec.removedAt, held, ...removalReturn(rec.knownFrom ?? null) };
}

/** Lift a removal. Seeds are NOT re-added; the owner can register again. */
export function restoreOrigin(raw) {
  const key = strictOriginKey(raw);
  if (!key) return { error: "pass an exact origin" };
  // A stored removal cannot be lifted before the list is read: say so,
  // rather than "that origin was not removed".
  if (!removedOrigins.has(key) && !removalsKnown()) return { error: REMOVALS_NOT_LOADED_ERROR, notLoaded: true, origin: key };
  const rec = removedOrigins.get(key);
  if (!removedOrigins.delete(key)) return { restored: false, origin: key };
  noteDeleted(removedFile(), key);
  persistRemovedOrigins();
  return { restored: true, origin: key, ...removalReturn(rec?.knownFrom ?? null) };
}

/** Every removed origin, newest first, for the operator surface. */
export function listRemovedOrigins() {
  ensureRemovalsLoaded();
  return [...removedOrigins.values()].sort((a, b) => (b.removedAt || 0) - (a.removedAt || 0))
    .map((r) => ({ ...r, ...removalReturn(r.knownFrom ?? null) }));
}

/**
 * Re-read the markers behind recorded successions and drop the ones that no
 * longer hold.
 *
 * THE PROOF IS A FACT ABOUT NOW, NOT A FACT ABOUT ONCE. Checked only at record
 * time, a retirement outlives the thing that justified it: a seller who takes
 * the marker down, or a domain that changes hands, stays retired forever. This
 * makes removing the marker the predecessor's own undo, and it means a
 * momentary takeover of a dangling PaaS hostname - exactly the `*.workers.dev`
 * shape this feature was built for - can no longer retire a listing
 * permanently, because the legitimate owner's recovery removes the marker and
 * the next pass restores them.
 *
 * Bounded per call and only for entries past `maxAgeMs`, so it costs at most a
 * handful of requests a cycle. A marker we could not READ changes nothing: an
 * origin that is merely down must not be un-retired by its own outage.
 */
export async function reverifySuccessions({ now = Date.now(), maxAgeMs = 24 * 3600_000, limit = 5, verify = verifySuccessionMarkers } = {}) {
  const due = [...successions.entries()].filter(([, r]) => now - (r.at || 0) >= maxAgeMs).slice(0, limit);
  let dropped = 0;
  for (const [from, r] of due) {
    let res = null;
    try { res = await verify(r.to, from); } catch { res = null; }
    if (res && res.ok === false && res.reason) {
      // A definite NO from a readable pair of origins: the claim no longer
      // holds, so stop hiding the predecessor.
      successions.delete(from);
      noteDeleted(SUCCESSIONS_FILE, from);
      dropped++;
    } else if (res?.ok) {
      successions.set(from, { to: r.to, at: now });
    }
    // res === null means unreadable. Leave it exactly as it was and try again
    // next pass: an outage is not evidence either way.
  }
  if (dropped) persistSuccessions();
  return { checked: due.length, dropped };
}

// When was each origin last probed for a succession marker it never told us
// about? Discovery is bounded per cycle and rotates oldest-first.
const successionScanAt = new Map();

/**
 * Find successions nobody registered, from the markers themselves.
 *
 * Retirement was wired to the REGISTER call: `replaces` had to ride on a
 * /api/index/register request for the pair to be recorded. That is correct for
 * anyone migrating after the feature existed and leaves everyone who migrated
 * BEFORE it permanently un-recorded - their old origin never names its
 * successor, so an old link answers as a live seller pointing nowhere. The
 * first seller to use the feature is exactly such a case: their register
 * returned `succession: {ok:true, via:"cross-served markers"}` on the day the
 * proof existed and the recording did not, and nothing in the store remembers
 * the pair (the predecessor is used transiently to backdate first_seen and is
 * never persisted), so there is nothing to backfill FROM.
 *
 * The markers themselves are the record. The new origin's own marker names its
 * predecessor, so a succession is discoverable by reading one document from an
 * origin we already crawl - no seller action, no re-registration, no operator
 * lever that could retire a listing without proof.
 *
 * THE PROOF IS UNCHANGED. This only finds CANDIDATES; `verify` is the same
 * cross-served check the register path runs, so retirement still requires
 * serving a document on the OLD origin, which is control of it. A marker that
 * names a predecessor we have never heard of is skipped rather than trusted.
 *
 * Scoped to self-registered origins: they are the population this feature is
 * for, and it keeps the scan off thousands of discovered origins that never
 * asked for anything.
 */
// One marker read per candidate, against an origin we already crawl. The first
// cut used limit 3 out of caution and that is too slow to be a fix: the crawl
// cycle is 30 minutes and the self-registered population is in the hundreds
// (586 of the 2,000 seed slots at the last count), so a full pass took about
// FOUR DAYS and the seller who reported the duplicate would not have been
// reached this week. At 25 a pass is ~12 hours, and the cost is ~1,200 small
// GETs a day spread across origins whose manifests we are fetching anyway -
// noise against a cycle that already reads thousands. A shipped fix that
// cannot reach the reporter before they ask again has not shipped.
export async function discoverSuccessions({ now = Date.now(), limit = 25, minAgeMs = 6 * 3600_000,
  origins = null, read = readMarker, verify = verifySuccessionMarkers } = {}) {
  const candidates = (origins || [...submittedSeeds])
    .filter((o) => {
      if (successions.has(o)) return false;               // already the predecessor of something
      const e = cache.get(o);
      if (!e || e.error) return false;                    // nothing to claim with
      return now - (successionScanAt.get(o) || 0) >= minAgeMs;
    })
    .sort((a, b) => (successionScanAt.get(a) || 0) - (successionScanAt.get(b) || 0))
    .slice(0, limit);

  let found = 0;
  for (const origin of candidates) {
    successionScanAt.set(origin, now);                    // belt: stamp before the await, so a read the caller abandons does not requeue
    let marker = null;
    try { marker = await read(origin); } catch { marker = null; }
    const predecessor = marker && typeof marker.succeeds === "string" ? marker.succeeds : null;
    // No self-succession check here: recordSuccession's cycle walk starts AT
    // the claimant, so hop zero IS the self case and it already refuses. A
    // guard here would be dead code no mutation can kill - the same call made
    // when the register path's `a === b` check was removed.
    if (!predecessor) continue;
    if (!cache.has(predecessor)) continue;                // not an origin we list; nothing to retire
    if (successions.has(predecessor)) continue;           // already recorded
    let res = null;
    try { res = await verify(origin, predecessor); } catch { res = null; }
    if (res?.ok && res.via === "cross-served markers" && recordSuccession(predecessor, origin)) found++;
  }
  return { checked: candidates.length, found };
}

/**
 * Superseded origins to hide, resolved AT READ TIME against the live cache.
 *
 * The successor must actually be present and healthy: if the new origin is
 * gone or erroring, hiding the old one would remove the seller from the index
 * altogether, which is worse than the duplicate this exists to fix. A
 * migration that fails backs out on its own.
 */
export function supersededOrigins(cacheMap = cache) {
  const out = new Set();
  for (const [oldO, rec] of successions) {
    const newO = rec.to;
    const successor = cacheMap.get(newO);
    if (!successor || successor.error) continue;
    if (!cacheMap.has(oldO)) continue;
    out.add(oldO);
  }
  return out;
}

/** Test hook: clear submitted-seed state between test cases. */
export function __testResetSubmitted() { submittedSeeds.clear(); successions.clear(); successionScanAt.clear(); cache.clear(); removedOrigins.clear(); }

/** Test hook: put entries in the crawl cache so cache-dependent paths can be driven. */
export function __testSeedCache(entries = []) { for (const [o, e] of entries) cache.set(o, e); }

/** Test hook: the state-database upsert alone, for `[origin, entry]` pairs,
 *  with no pull first (the SQL newer-wins rule is what a race between two
 *  containers meets, after one's pull and before its write). */
/** The across-turns forms and their one-call twins, for the equality tests. */
export function __testSlices() { return { parseJsonSliced, jsonPieces, linePieces, hashPieces, lineHash, persistedEntryOf, persistedEntryOfSliced, persistedHashOf, persistedHashSliced, sliceClock }; }
/** Rows the pull has read whole (bodies), since boot. */
export function __testPullBodyReads() { return pullBodyReads; }
export function __testPullBatchStats() { return { ...pullBatchStats }; }
/** Test hook: one row read in ranges of `partBytes`, and the range counters. */
export function __testReadRowChunked(id, partBytes) { return indexRowTextChunked(id, partBytes); }
export function __testPullChunkStats() { return { ...pullChunkStats }; }
export function __testPersistToStateDb(entries) { return persistIndexCacheToStateDb(entries, entries.map((e) => JSON.stringify(e))); }

/** Test hook: set (or, with no rows, clear) the registry rows held for one origin. */
export function __testSetBazaarTools(origin, rows) { if (Array.isArray(rows)) bazaarToolsByOrigin.set(origin, rows); else bazaarToolsByOrigin.delete(origin); }

/** Validate a raw submitted origin. Returns { origin } (normalized) or { error }. */
export function validateOriginInput(raw, { selfOrigin, allowPath = false } = {}) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch { return { error: "origin must be a valid URL" }; }
  // A path seller (2026-10-01): only where the caller opts in, so the MPP index
  // and every other caller keep requiring a bare origin.
  if (allowPath && u.pathname && u.pathname !== "/") {
    if (u.protocol !== "https:") return { error: "origin must be https" };
    if (!u.hostname.includes(".")) return { error: "origin must be a public hostname" };
    const n = normalizeSellerKey(raw);
    if (n.error) return { error: n.error };
    // The same self check a bare origin meets below (a www twin, a trailing
    // dot, letter case and the platform hostname all fold to this catalog).
    if (isSelfSeller(n.origin, { baseUrl: selfOrigin || "" })) return { error: "this host is already the local catalog" };
    return { origin: n.key };
  }
  if (u.protocol !== "https:") return { error: "origin must be https" };
  if (u.username || u.password) return { error: "origin must not contain credentials" };
  // A NON-DEFAULT PORT IS CARRIED, not refused (2026-09-21). The normaliser
  // below builds the origin from `u.host`, which includes a port when there is
  // one and omits it when it is 443, because WHATWG URL drops a scheme's
  // default port on parse. So `https://host:443` and `https://host` normalise
  // to the same key and `https://host:8443` keeps its own.
  //
  // This door used to refuse a port, and the reason it gave (that supporting
  // one meant reshaping a persisted key across a dozen modules) was wrong. The
  // rest of the index was already port-safe and had been all along: the
  // discovery normaliser `extractOrigin` has always used `u.host`, crawls build
  // URLs with `new URL(path, origin)` or by concatenation onto the whole origin,
  // `canonicalHost` and the payTo grouping read `u.host`, the persisted cache
  // treats the origin as an opaque key, and the display sites strip the scheme
  // and print whatever is left. Six ported origins were sitting in the live
  // index when this was measured, three of them routable, every one of them
  // arrived through discovery. Registration was the only door that refused one.
  //
  // NOT an SSRF control, which is worth saying because it looked like one.
  // Every outbound crawl goes through safeFetch -> assertPublicUrl, which
  // resolves the host and refuses private addresses and never inspects the
  // port, so the port was never what bounded the reach. What a port does add is
  // a crude prober: registering an origin reports whether that host:port speaks
  // TLS and HTTP. That was already true of 443 on any public host, the hosts
  // are public either way, and registration is rate limited per IP and
  // globally, so the honest trade is to accept a real seller's port rather than
  // guard a fact anyone can read with nmap.
  //
  // `operatorKey` still groups by hostname alone, deliberately: two ports on
  // one host are one operator and share one crawl budget.
  if ((u.pathname && u.pathname !== "/") || u.search || u.hash) return { error: "submit the bare origin (no path or query)" };
  if (!u.hostname.includes(".")) return { error: "origin must be a public hostname" };
  const origin = `https://${u.host.toLowerCase()}`;
  if (isSelfSeller(origin, { baseUrl: selfOrigin || "" })) return { error: "this host is already the local catalog" };
  return { origin };
}

/**
 * Probe + list a submitted origin. `crawl` is injectable for tests; defaults
 * to the real crawlSeller. Known origins return their current state without
 * a fetch. Successful probes persist the origin as a seed.
 */
/**
 * Does `claimant` have the standing to inherit `predecessor`'s listing age?
 *
 * The only non-forgeable binding available here is the PAYOUT WALLET: both
 * origins must advertise the same Base payTo, which means whoever is moving
 * controls where the money goes on both. Anything weaker (a header, a
 * well-known file, an assertion in the request) is a claim, not proof.
 *
 * This is a narrow grant - it moves a date - and it deliberately buys nothing
 * else. It does not demote the predecessor, transfer settlement evidence, or
 * merge crawl history. Evidence is keyed by payTo and follows the wallet
 * already; the shared-payTo guard that withholds chain proof while two live
 * origins claim one wallet stays exactly as it is, because a migration window
 * is precisely when a listing SHOULD be treated carefully.
 */
export const SUCCESSION_PATH = "/.well-known/agent402-succession";

/**
 * Does `claimant` have the standing to inherit `predecessor`'s listing age?
 *
 * TWO proofs, either sufficient, because the first one is unavailable to
 * exactly the sellers who need this most.
 *
 * 1. SHARED PAYOUT WALLET. Both origins advertise the same payTo on some
 *    chain: whoever is moving controls where the money goes on both. Free,
 *    instant, and needs nothing from the seller.
 *
 *    Measured 2026-09-12: 2,955 of 3,955 indexed origins advertise a payTo
 *    somewhere, 2,641 on Base. So a BASE-only rule - which is what shipped
 *    first - refused a third of the index, and the seller who asked for this
 *    feature was in that third with no payTo on any chain at all. Widening to
 *    any network recovers 314 of them; the other thousand need the second
 *    proof, which is why it exists.
 *
 * 2. CROSS-SERVED MARKERS. Each origin serves a small JSON document at
 *    /.well-known/agent402-succession naming the other. Serving a file at a
 *    path on a host is the standard proof of control over that host, and
 *    requiring BOTH directions means a claimant cannot annex an origin they do
 *    not run, nor be annexed by one.
 *
 * Still narrow either way: it moves a date. It never demotes, retires or edits
 * the predecessor, never transfers settlement evidence, and leaves the
 * shared-payTo guard exactly as it is.
 */
export function sharesPayTo(claimant, predecessor) {
  const a = cache.get(claimant), b = cache.get(predecessor);
  if (!a || !b || a.error || b.error) return null;
  // The seller-level payTo per network, the origin's own address first (see
  // sellerPayToByNetwork): a wallet only a registry row still records is not
  // the seller's payTo for a proof of common control.
  const payTos = (e) => new Map(Object.entries(sellerPayToByNetwork(e.tools)).map(([net, v]) => [net, v.toLowerCase()]));
  const x = payTos(a), y = payTos(b);
  for (const [net, v] of x) if (y.get(net) === v) return { network: net, payTo: v };
  return null;
}

/** Fetch one origin's succession marker. Never throws; an unreadable marker is
 *  simply not a proof. */
async function readMarker(origin, fetchImpl) { return readOriginMarker(origin, SUCCESSION_PATH, { fetchImpl }); }

/** Fetch the JSON document an origin serves at `path` (a well-known path), as
 *  the proof of control over that origin: served by the origin itself (a
 *  redirect off the origin, or off a path seller's prefix, is never followed
 *  or accepted), at most 4 KB, through the SSRF-guarded fetcher. The succession
 *  check and the seller owner proof (src/seller-owner-proof.js) read their
 *  markers here. Never throws; an unreadable marker is null. */
export async function readOriginMarker(origin, path, { fetchImpl, timeoutMs } = {}) {
  try {
    const url = `${String(origin).replace(/(?<!\/)\/+$/, "")}${path}`;
    // SSRF: `origin` is caller-supplied, so this goes through safeFetch - the
    // guarded fetcher this file already imports and the rest of the codebase
    // uses for exactly this. It asserts the URL is public, pins the connection
    // to the validated IP and re-validates every redirect hop.
    //
    // Two earlier attempts were both flagged CRITICAL js/request-forgery, and
    // both times CodeQL was right to. First the guard was injectable
    // (`(assertUrl || assertPublicUrl)(url)`) - an indirection a static
    // analyzer cannot follow. Then it was unconditional but reached through a
    // DYNAMIC import, which CodeQL also cannot resolve, so it still could not
    // tell the call was sanitized. A control the tooling cannot see is not
    // meaningfully a control: the third version uses the statically imported
    // helper, which it can.
    //
    // `fetchImpl` remains only for tests and is never the network path.
    const res = fetchImpl
      ? await fetchImpl(url).then(async (r) => (r.ok ? { html: await r.text(), finalUrl: r.url || url } : null))
      : await safeFetch(url, {
        headers: { accept: "application/json" }, maxBytes: 4096, userAgent: CRAWLER_UA, ...(timeoutMs ? { timeoutMs } : {}),
        // A marker served from another origin is never a proof (below), so a
        // redirect that leaves this origin is not followed at all.
        beforeRedirect: (next) => { if (!sameOrigin(next, origin)) throw new Error("the marker redirects off its origin"); },
      }).catch(() => null);
    if (!res) return null;
    // THE MARKER MUST BE SERVED BY THE ORIGIN ITSELF.
    //
    // safeFetch follows redirects (redirect: "follow"), and its SSRF guard
    // re-validates each hop only for being PUBLIC - it does not pin the hop to
    // the host we asked for. So without this check the document we parse as
    // "the marker on the old origin" may have been served by any other public
    // host the old origin redirects to, and the whole proof degrades from
    // "control of this host" to "being the target of something it points at".
    // A victim with a wildcard or catch-all redirect at this path could then be
    // retired by whoever it redirects to. Same rule every domain-control check
    // uses (ACME http-01, site-verification files): the proof fetch may not be
    // satisfied off-host.
    // A path seller's marker must also come from under its own prefix: another
    // app on the same host is not the seller.
    if (res.finalUrl && !(sellerPrefixOf(origin) ? isUnderSeller(res.finalUrl, origin) : sameOrigin(res.finalUrl, origin))) return null;
    return JSON.parse(String(res.html).slice(0, 4000));
  } catch { return null; }
}

const sameOrigin = (a, b) => {
  try { return new URL(a).origin.toLowerCase() === new URL(b).origin.toLowerCase(); } catch { return false; }
};
// Does the URL a marker names (`named`) name the seller keyed `sellerKey`? For a
// bare-origin seller it compares as an origin, exactly as before. For a path
// seller the normalised key must be identical, so a marker naming the host
// does not name an app on it.
const sameSeller = (named, sellerKey) => {
  if (!sellerPrefixOf(sellerKey)) return sameOrigin(named, sellerKey);
  const x = normalizeSellerKey(named, { protocols: ["http:", "https:"] });
  return !x.error && x.key === sellerKey;
};

/** Both origins must name the other, so neither can be annexed by the other. */
export async function verifySuccessionMarkers(claimant, predecessor, { fetchImpl } = {}) {
  const [mNew, mOld] = await Promise.all([readMarker(claimant, fetchImpl), readMarker(predecessor, fetchImpl)]);
  if (!mNew || !mOld) return { ok: false, reason: `serve a JSON document at ${SUCCESSION_PATH} on BOTH origins: {"succeeds":"<old origin>"} on the new one and {"succeededBy":"<new origin>"} on the old one` };
  if (!sameSeller(mNew.succeeds || "", predecessor)) return { ok: false, reason: `${SUCCESSION_PATH} on the new origin must name the old origin as "succeeds"` };
  if (!sameSeller(mOld.succeededBy || "", claimant)) return { ok: false, reason: `${SUCCESSION_PATH} on the old origin must name the new origin as "succeededBy"` };
  return { ok: true, via: "cross-served markers" };
}

export async function succeedsOrigin(claimant, predecessor, { fetchImpl } = {}) {
  const a = cache.get(claimant), b = cache.get(predecessor);
  if (!a || !b || a.error || b.error) return { ok: false, reason: "one of the two origins is not in the index - register it first" };
  // Markers first: they are the only proof that retires the predecessor, and a
  // seller who migrates keeps the same payout wallet, so checking the wallet
  // first answered "shared payout wallet" for exactly the sellers who had also
  // served valid markers, and their old listing was never retired (reported
  // by a seller 2026-10-02). The wallet still answers when no markers are up.
  const markers = await verifySuccessionMarkers(claimant, predecessor, { fetchImpl });
  if (markers.ok) return markers;
  const shared = sharesPayTo(claimant, predecessor);
  if (shared) return { ok: true, via: "shared payout wallet", ...shared };
  return markers;
}

// A registration is answered by its deadline (INDEX_REGISTER_DEADLINE_MS,
// default 25 s). Verifying an origin probes its documents and every route it
// lists, and a discovery document that names slow third-party resources (a
// host still cold-starting) held the request for minutes. Past the deadline
// the caller gets `pending` (the route answers 202) and the verification goes
// on in the background, where the probing itself stops starting new probes
// at the same deadline (crawlSeller and enrichLiveQuotes take `deadlineAt`);
// the listing lands when it finishes. A second call for
// the same origin while one runs joins it instead of starting another.
const registerDeadlineMs = () => { const n = Number(process.env.INDEX_REGISTER_DEADLINE_MS); return Number.isFinite(n) && n >= 50 ? n : 25_000; };
const registrationsInFlight = new Map(); // origin + replaces -> the running verification
const REGISTER_PENDING = Symbol("register-pending");
const REGISTER_PENDING_NOTE = "verification of this origin is still running (its discovery lists resources that are slow to answer); the listing completes in the background when it finishes. Check GET /api/index?seller=<origin> in a minute or two; if the origin is not listed then, its x402 surface could not be verified, and registering again retries.";
export async function registerOrigin(origin, { crawl, replaces = null, deadlineMs = registerDeadlineMs(), registrant = null } = {}) {
  if (isRemovedOrigin(origin) || (replaces && isRemovedOrigin(replaces))) return { listed: false, origin, removed: true, error: REMOVED_ORIGIN_ERROR };
  if (!removalsKnown()) return { listed: false, origin, notLoaded: true, error: REMOVALS_NOT_LOADED_ERROR };
  const key = `${origin} ${replaces || ""}`;
  let run = registrationsInFlight.get(key);
  if (!run) {
    const t0 = Date.now();
    // Its reads are counted for the registrant (src/seller-load.js), so one
    // caller's registrations never spend another's allowance on a host.
    run = runAsRegistrant(registrant, () => unscheduledReads.run(true, () => registerOriginNow(origin, { crawl, replaces, deadlineAt: t0 + deadlineMs })));
    registrationsInFlight.set(key, run);
    run.then((r) => {
      const ms = Date.now() - t0;
      if (ms > deadlineMs) console.log(`[x402-index] registration of ${origin} finished in the background after ${Math.round(ms / 1000)} s (listed: ${Boolean(r?.listed)})`);
    }, (e) => console.warn(`[x402-index] registration of ${origin} failed: ${String(e?.message || e).slice(0, 160)}`))
      .finally(() => { if (registrationsInFlight.get(key) === run) registrationsInFlight.delete(key); });
  }
  let timer;
  const deadline = new Promise((r) => { timer = setTimeout(() => r(REGISTER_PENDING), deadlineMs); }); // cleared on an answer; held so a caller awaiting it is answered
  const out = await Promise.race([run, deadline]).finally(() => clearTimeout(timer));
  if (out !== REGISTER_PENDING) return out;
  return { listed: false, pending: true, origin, status: "verifying", note: REGISTER_PENDING_NOTE, retryAfterSeconds: 60 };
}

/** A registration whose reads the host's hourly ceiling held back: nothing
 *  was listed or changed, and the registrant retries after `secs`. */
function registrationHeld(origin, secs, heldBy = "registration-hour") {
  const why = heldBy === "seller-retry-after" ? "this origin answered this caller's last registration read with a Retry-After"
    : "this caller has had this hour's registration reads of this host";
  return { listed: false, origin, held: true, retryAfterSeconds: secs, error: `${why}; nothing was listed or changed, register again in ${secs} s` };
}

async function registerOriginNow(origin, { crawl, replaces = null, deadlineAt = 0 } = {}) {
  // Evaluated lazily: the claimant has to be in the cache before its payTo can
  // be compared, so this is re-read at each record site rather than up front.
  const checkSuccession = async () => {
    if (!replaces) return null;
    const r = await succeedsOrigin(origin, replaces);
    // Recording is what retires the predecessor from every listing. Only ever
    // on a VERIFIED succession: the markers (or a shared payout wallet) are
    // what make this the seller's own decision rather than a claim anyone can
    // make about anyone.
    // RETIRE ONLY ON THE MARKER PATH. succeedsOrigin has two proofs and they
    // are not equally strong. Cross-served markers require serving a document
    // on the OLD origin, which is control of it - that is the seller's own
    // decision about their own listing. A SHARED PAYOUT WALLET is not: a
    // manifest can advertise any address, so an origin claiming a wallet it
    // merely names could retire the listing of whoever actually earns on it.
    // That is the same inherited-evidence class as the 2026-09-03 payTo
    // binding, and it is exactly what test-seller-succession warned about when
    // it said a register call that can retire another seller's listing is a
    // weapon whatever proof rides with it. The shared-wallet path keeps doing
    // what it always did (carry the first-seen date) and retires nothing.
    if (r?.ok && r.via === "cross-served markers") r.predecessorRetired = recordSuccession(replaces, origin);
    return r;
  };
  let succession = null;
  const existing = cache.get(origin);
  if (existing && !existing.error) {
    // A re-registration of a KNOWN origin used to be a pure no-op, which made
    // "register again" useless as a seller's lever: a catalog stuck unpriced
    // (and therefore unroutable) had no way to ask for pricing except waiting
    // for the shared cycle budget to reach its rotation slot - measured
    // 2026-09-01, one seller's 128 routes across four attempts. Registering
    // is an explicit, rate-limited request (5/hour/IP), so it now re-runs the
    // live-402 quote enrichment for THIS origin, budget-exempt and bounded by
    // the same per-origin cap; probeDue backoffs still apply per route.
    let reread = false, repriced = false, routesProbed = 0;
    try {
      // RE-READ THE DOCUMENTS FIRST. Until 2026-09-18 this branch ran only the
      // quote enrichment, so "register again" was a lever over PRICE and
      // nothing else: a seller who improved an operation's description, tags
      // or name on our own advice had no way to ask us to look again, and
      // waited for the shared rotation to reach them. Measured that day on a
      // seller who deployed a 232-character description and eight tags we had
      // asked for, whose row still carried neither two hours later while our
      // parser read both correctly from their live document. The 2026-09-01
      // fix that created this branch was scoped to the case that arrived
      // first, which is the shape of bug this file keeps re-teaching.
      // The backoff and the stored validators are cleared for THIS origin
      // only, so a path we had backed off is re-asked and a document we would
      // revalidate is read in full rather than answered 304 from our own ETag.
      // PER-ORIGIN COOLDOWN (2026-09-18, security review). Registration
      // requires no proof of control, so "re-read this origin's documents" is
      // a lever anyone can pull at ANY origin, and the clear above deliberately
      // defeats the backoff that exists to stop us hammering one. Per-IP limits
      // cannot bound that: the victim feels the sum of every caller, and the
      // global cap (300/hour) is the real ceiling on how often WE fetch one
      // seller's 4MB manifest and 12MB OpenAPI. The bound therefore lives on
      // the ORIGIN, where the cost lands, not on the caller.
      // A re-registration inside the window still re-prices (the lever's
      // original job, and free of third-party fetches beyond the seller's own
      // 402s) and still answers listed - it simply does not re-read documents.
      // A re-registration is the seller asking us to look again: every route
      // this origin had dropped or was about to drop is re-checked from scratch
      // (a path its manifest withdrew stays out until the manifest lists it).
      clearGoneMarks(origin);
      // The windows another container opened for this origin count here too.
      await refreshOriginCooldowns(origin);
      if (forcedCrawlDue(origin)) {
        noteForcedCrawl(origin);
        // Back on the normal crawl cycle (src/seller-load.js), with the same
        // per-origin bound as the re-read: a registration needs no proof of
        // control, so one inside the cooldown leaves another origin's
        // back-off standing.
        await sellerLoad.resetRevisit(origin, "re-registration");
        clearOriginProbeState(origin);
        reread = true;
        // The seller asked us to look again: its paywall is re-probed on this
        // crawl, whatever the rotation or a stored verdict's age says.
        if (crawl) await crawl(origin, { deadlineAt, forcePaywall: true }); else await crawlSeller(origin, { deadlineAt, forcePaywall: true });
        // The re-read found only testnet routes: the store did not keep it.
        if (testnetOnlyOrigins.has(origin)) return { listed: false, origin, error: TESTNET_ONLY_ERROR };
      }
      const fresh = cache.get(origin);
      const tools = Array.isArray(fresh?.tools) && fresh.tools.length ? fresh.tools : existing.tools;
      // The re-price is bounded AT THE ORIGIN too (2026-09-28). ignoreBudget
      // makes every live-verified route a candidate, and a successful probe
      // clears that route's backoff, so without a window each call re-asked up
      // to REPRICE_MAX_PER_CALL routes on two or three verbs - and anyone may
      // call it about anyone. A seller who fixes a price, domain or payTo is
      // re-read on the first call and again once the window passes; an origin
      // also has an hourly route allowance across calls.
      if (repriceDue(origin)) {
        const allowance = repriceAllowance(origin);
        if (allowance > 0) {
          noteReprice(origin);
          // The examples the last crawl probed with (probeExampleMemo: manifest
          // first, then OpenAPI), into a Map local to this call: the probe body
          // only. A memo holding no manifest part (a restart) falls back to the
          // manifest the crawl kept packed.
          let probeExamples = probeExampleMemo.merged(origin);
          // The routes the seller's x402 manifest lists (the probe's POST rule),
          // from the manifest the crawl kept packed.
          let x402Listed = null;
          try {
            const doc = await previousManifestDoc(fresh || existing);
            if (doc) {
              const own = probeExampleMemo.get(origin, "manifest") ? null : new Map();
              const rows = normaliseManifestTools(doc, origin, own ? { examples: own } : {});
              x402Listed = x402ListedRoutes(rows);
              if (own) probeExamples = mergeProbeExamples(own, probeExamples);
            }
          } catch { /* no examples */ }
          await enrichLiveQuotes(tools, origin, { ignoreBudget: true, maxProbes: allowance, deadlineAt, probeExamples, x402Listed, onProbed: (n) => { routesProbed = n; spendRepriceAllowance(origin, n); } });
          repriced = true;
        }
      }
      // The route pool memoizes DECORATED tools by entry-object identity
      // (remotePoolMemo), so prices learned into the existing entry are
      // invisible until the object is replaced - a fresh spread busts the
      // memo and the pool re-decorates with what was just learned.
      // A change made outside a crawl carries a new revision, so the upsert
      // takes it and the other container's pull folds it (fetchedAt alone did
      // not move on a re-price).
      const cur = cache.get(origin) || existing;
      cache.set(origin, { ...cur, ...(reread || repriced ? { updatedAt: nextRev(cur) } : {}) });
      // The other container reads this on its next pull.
      if (reread || repriced) await persistOriginToStateDb(origin);
    } catch { /* listing still served */ }
    // Only a self-serve-submitted origin belongs in seller_registrations - this
    // early-return path also serves origins already known from Bazaar/registry
    // discovery, which never went through /sell and would misrepresent an
    // ecosystem seller as one of ours if recorded here.
    succession = await checkSuccession();
    if (submittedSeeds.has(origin)) recordSellerRegistrationSeen(origin, { settled: originHasSettled(origin), inheritFirstSeenFrom: succession?.ok ? replaces : null });
    return { listed: true, origin, seller: sellerSummary(origin, cache.get(origin) || existing), reverify: reverifyReport(origin, { reread, repriced, routesProbed }), ...(succession ? { succession } : {}) };
  }
  // Cap applies only to origins that would grow the submitted set. An origin
  // already on the list (retrying after a prior failure) is not new growth,
  // so it's exempt — it can still probe and update its own entry at cap.
  if (!submittedSeeds.has(origin) && isEphemeralTunnelOrigin(origin)) {
    let tunnels = 0;
    for (const o of submittedSeeds) if (isEphemeralTunnelOrigin(o)) tunnels++;
    if (tunnels >= tunnelSubmissionCap(submittedSeedsCap)) {
      return { listed: false, origin, error: "tunnel submissions are full - quick-tunnel hostnames change every session, so their share of submission slots is capped; register a stable hostname, or retry after tunnel slots free up (a tunnel slot is released 3 days after its last successful probe)" };
    }
  }
  if (!submittedSeeds.has(origin) && submittedSeeds.size >= submittedSeedsCap) {
    return { listed: false, origin, error: `submission list is full - a slot frees up ${Math.round(RELEASE_AFTER_MS / 86400000)} days after its origin's last successful probe (${Math.round(SETTLED_RELEASE_AFTER_MS / 86400000)} for a seller that has settled payments, ${Math.round(TUNNEL_RELEASE_AFTER_MS / 86400000)} for a quick tunnel); open a GitHub issue to get seeded sooner` };
  }
  // One registrant sends a host at most an hour's ceiling of registration
  // reads (src/seller-load.js), whichever of its origins it registers: past it
  // that registrant is told when to retry, and nothing is sent.
  const heldFor = await sellerLoad.registrationHeldFor(origin);
  if (heldFor > 0) return registrationHeld(origin, heldFor);
  const doCrawl = crawl || (async (o, opts) => {
    const read = await crawlSeller(o, opts);
    if (read?.heldBy && !cache.has(o)) return { error: read.error, registrationHeldFor: read.retryAfterSeconds || 60, heldBy: read.heldBy };
    return cache.get(o) || (testnetOnlyOrigins.has(o) ? { error: TESTNET_ONLY_ERROR } : read?.landingHeld || read?.keptPrevious ? { error: read.error } : undefined);
  });
  let v;
  // A first registration reads the paywall on its first crawl, as a re-registration does.
  try { v = await doCrawl(origin, { deadlineAt, forcePaywall: true }); } catch (e) { v = { error: String(e?.message || e) }; }
  if (v?.registrationHeldFor > 0) return registrationHeld(origin, v.registrationHeldFor, v.heldBy);
  // Mainnet only: an entry whose every row is offered only on testnets is not
  // listed (the store refuses it too; an injected crawler's entry is read here).
  if (v && !v.error && Array.isArray(v.tools) && v.tools.length && v.tools.every(testnetOnlyRow)) v = { error: TESTNET_ONLY_ERROR };
  // Injected test crawlers return the entry directly; the real path re-reads cache.
  if (v && !v.error && (v.tools?.length || v.manifest)) {
    submittedSeeds.add(origin);
    discoveredSeeds.add(origin);
    persistSubmittedSeeds();
    if (!cache.has(origin) && crawl) cache.set(origin, { ...v, fetchedAt: Date.now() });
    succession = await checkSuccession();
    recordSellerRegistrationSeen(origin, { settled: originHasSettled(origin), inheritFirstSeenFrom: succession?.ok ? replaces : null });
    return { listed: true, origin, seller: sellerSummary(origin, cache.get(origin) || v), ...(succession ? { succession } : {}) };
  }
  return { listed: false, origin, error: String(v?.error || "no x402 surface found (manifest, OpenAPI, or Bazaar entry)") };
}

// Has this origin's leaderboard row settled at least one payment? Joins on
// canonical host (leaderboard rows carry `origins: string[]`) rather than
// payTo address - the leaderboard already groups by host when a homepage is
// known, and every origin here already has a URL we can hash the same way,
// so this needs no new payTo-matching plumbing. Best-effort: any shape
// surprise in the snapshot (still warming, scan error) reads as "not yet
// observed settling", never a throw.
// The set of hosts that have settled, built once per leaderboard snapshot
// object. Each lookup used to walk every leaderboard row and parse every
// origin in it, once per submitted seed, twice per crawl cycle: measured
// 0.4-2.5 s of blocked event loop at the 2,000-seed cap (2026-09-25).
// Keyed on the snapshot's row ARRAY: getLeaderboardSnapshot() spreads a new
// wrapper object per call, while the rows array is shared until a refresh.
const settledHostsMemo = new WeakMap(); // leaderboard rows array -> Set<host>
function settledHostsOf(snap) {
  const rows = snap?.leaderboard;
  if (!Array.isArray(rows)) return new Set();
  let set = settledHostsMemo.get(rows);
  if (set) return set;
  set = new Set();
  for (const row of rows) {
    if (!((row.callsSettled || 0) > 0)) continue;
    for (const o of row.origins || []) { const h = canonicalHost(o); if (h) set.add(h); }
  }
  settledHostsMemo.set(rows, set);
  return set;
}
function originHasSettled(origin) {
  // A path seller is one app on a shared host: another app on the same host
  // settling says nothing about it, so it matches only listings at or under its
  // own prefix. A bare origin keeps the host match.
  if (sellerPrefixOf(origin)) {
    try {
      const rows = getLeaderboardSnapshot()?.leaderboard || [];
      return rows.some((row) => (row.callsSettled || 0) > 0 && (row.origins || []).some((o) => isUnderSeller(o, origin)));
    } catch {
      return false;
    }
  }
  const host = canonicalHost(origin);
  if (!host) return false;
  try {
    return settledHostsOf(getLeaderboardSnapshot()).has(host);
  } catch {
    return false;
  }
}
export function __originHasSettledForTest(origin) { return originHasSettled(origin); }

function sellerSummary(origin, v) {
  const env = sellerNameEnvelopeOn(v, v.manifest?.name, origin);
  return {
    displayName: servedSellerNameOn(v, v.manifest?.name, origin),
    ...(env ? { sellerProvided: env } : {}),
    toolCount: v.tools?.length || 0,
    // The count the listing held and whether the index cut it (src/seller-tool-cap.js);
    // on all three seller projections, so no surface reads toolCount as the listing.
    toolsTotal: sellerToolsTotal(v),
    toolsCapped: v.toolsCapped === true,
    networks: [...new Set([...(v.tools || []).flatMap((t) => servedNetworks(t.networks)), ...(bazaarToolsByOrigin.get(origin) || []).flatMap((t) => servedNetworks(t.networks))])],
    routable: isRoutable(v),
    health: healthScore(v),
  };
}

// Per-source state for the discovery panel on /index.
const discoveryStatus = new Map(); // name -> { url, fetchedAt, resources, origins, error }
/** The registry sources whose last pass held a document the crawl did not
 *  parse (KeptPrevious): their rows stand from an earlier pass. The
 *  `crawlParse` word on /api/gateway-status reads it (src/crawl-parse.js
 *  crawlParseStatus), so a whole-list document past the parse limit is named
 *  rather than kept in silence. */
export function discoveryKeptPrevious() {
  const out = [];
  for (const [source, st] of discoveryStatus) if (st?.keptPrevious) out.push({ source, word: st.keptPrevious });
  return out;
}
// Per-origin synthesized tool list assembled directly from Bazaar resource
// entries. Used as a fallback for sellers whose /.well-known/x402 endpoint
// 404s (the bulk of the unhealthy cohort — they only ever published settled
// resources, never a manifest). Map<origin, Array<tool>>.
const bazaarToolsByOrigin = new ObservedMap("bazaarTools");
// Per-origin Bazaar `quality` (Coinbase-measured 30-day calls + unique payers,
// last call time), aggregated from the discovery feed's per-resource objects:
// calls summed, unique payers MAX across resources (a seller-level unique
// count is unknowable from per-resource counts; max is the safe lower bound,
// never a sum that double-counts one wallet across routes). An independent
// evidence source next to our own on-chain scan: a Base seller Coinbase has
// watched being paid by N distinct wallets this month is proven for the SOR
// gate whether or not our scan has caught up, and /api/find can rank on it.
const bazaarQualityByOrigin = new ObservedMap("bazaarQuality");
export function bazaarQualityFor(origin) {
  return bazaarQualityByOrigin.get(String(origin || "").replace(/\/$/, "")) || null;
}
/**
 * The Bazaar payer count a ranking tie-break may read for one origin
 * (2026-09-28). The Bazaar counts every settled payment, including the ones a
 * seller funded itself; at a wallet whose received dollars were mostly
 * self-funded (src/seller-funding.js) those counts are the same self-payments,
 * so the slice measured at that wallet is left out. Null when nothing measured
 * remains: unmeasured, never zero.
 *
 * ONLY AN ORIGIN MEASURED AT A CIRCULAR WALLET IS TOUCHED. Every other origin
 * reads its payers30d exactly as before, whatever other wallets are circular:
 * another seller's verdict must never move this one's rank (the first cut
 * replaced every split origin's figure with its Base split, which dropped the
 * payers of its non-Base resources as soon as any wallet anywhere was
 * circular). For an origin that IS measured at a circular wallet, what stays
 * is the largest figure measured anywhere else: its other Base wallets, and
 * its resources declaring no Base payTo at all (`payersOffBase`), which cannot
 * be paid at that wallet.
 */
export function rankingPayersOf(q, circular = null) {
  if (!q || typeof q !== "object") return null;
  if (!circular || typeof circular.has !== "function" || !circular.size) return q.payers30d ?? null;
  const isCircular = (w) => circular.has(String(w).toLowerCase());
  const split = q.byPayTo && typeof q.byPayTo === "object" ? Object.entries(q.byPayTo) : [];
  const measuredAtCircular = split.some(([w]) => isCircular(w)) || (Array.isArray(q.payTos) ? q.payTos : []).some(isCircular);
  if (!measuredAtCircular) return q.payers30d ?? null;
  let best = null;
  for (const [w, v] of split) if (!isCircular(w)) best = Math.max(best ?? 0, Number(v?.payers) || 0);
  const off = Number(q.payersOffBase);
  if (off > 0) best = Math.max(best ?? 0, off);
  return best;
}
export function bazaarQualityEntries() { return [...bazaarQualityByOrigin.entries()]; }
export function _setBazaarQualityForTest(origin, q) { if (q) bazaarQualityByOrigin.set(origin, q); else bazaarQualityByOrigin.delete(origin); }
// `basePayTo` (2026-09-03): the Base-mainnet payTo the counted resource
// DECLARES, kept beside the counts as `payTos` so the router can bind the
// inherited history to the wallet it belongs to (src/evidence-binding.js) -
// a quality count is Coinbase's measurement of settlements at that resource's
// payTo, and it must not clear the Base floor for an origin whose live 402
// asks to be paid somewhere else.
//
// `byPayTo` (2026-09-28): the same counts split by the Base payTo each
// counted resource declares, under the same cap: calls summed, payers the MAX
// across that wallet's resources. The router keeps its evidence PER WALLET
// (src/evidence-binding.js), so a count measured at one wallet can never clear
// the floor for a payment to another. NON-ENUMERABLE on purpose: this object
// is served as-is as `bazaar` on public index and route rows, and the split is
// router input, not a column.
//
// `payersOffBase` (2026-09-28, non-enumerable for the same reason): the largest
// payer count among the origin's resources that declare NO Base payTo. Those
// cannot be paid at any Base wallet, so no Base wallet's verdict applies to
// them (rankingPayersOf).
//
// `curated` (2026-09-29): true when any of the origin's resources carries the
// Bazaar's own `curated: true` flag, which the bulk discovery feed now serves
// per item (it used to appear on the search endpoint only). Read ONLY from the
// Coinbase feed (`fromCoinbase`): an open registry's item could set the same
// key about itself. Coinbase's editorial mark, reported as theirs; the router
// reads it as its LAST tie-break, after match, health, payers and price.
export const BAZAAR_QUALITY_MAX_PAYTOS = 8;
export function foldBazaarQuality(map, origin, q, basePayTo = null, { curated = false } = {}) {
  if (!q || typeof q !== "object") return;
  const calls = Number(q.l30DaysTotalCalls) || 0;
  // A payer figure is folded only when the item carries one: a measured zero
  // is evidence (the binding refuses on it), an item with no payer field
  // leaves the breadth unknown (src/evidence-binding.js put).
  const measured = q.l30DaysUniquePayers !== undefined && q.l30DaysUniquePayers !== null && Number.isFinite(Number(q.l30DaysUniquePayers));
  const payers = measured ? Number(q.l30DaysUniquePayers) : undefined;
  const last = typeof q.lastCalledAt === "string" ? q.lastCalledAt : null;
  const cur = map.get(origin) || { calls30d: 0, payers30d: undefined, lastCalledAt: null, payTos: [], curated: false };
  cur.curated = cur.curated === true || curated === true;
  if (!cur.byPayTo || typeof cur.byPayTo !== "object") Object.defineProperty(cur, "byPayTo", { value: {}, enumerable: false, writable: true, configurable: true });
  if (!Object.hasOwn(cur, "payersOffBase")) Object.defineProperty(cur, "payersOffBase", { value: 0, enumerable: false, writable: true, configurable: true });
  cur.calls30d += calls;
  // `payersMeasured` (and `measured` on a wallet split) says the figure was
  // folded from a payer field, so a stored zero is told apart from the zero
  // an older fold wrote for an item with no payer field (qualityFromStored).
  if (measured) { cur.payers30d = Math.max(cur.payers30d ?? 0, payers); cur.payersMeasured = true; }
  if (last && (!cur.lastCalledAt || last > cur.lastCalledAt)) cur.lastCalledAt = last;
  const w = typeof basePayTo === "string" && /^0x[0-9a-f]{40}$/i.test(basePayTo) ? basePayTo.toLowerCase() : null;
  if (!w && measured) cur.payersOffBase = Math.max(cur.payersOffBase, payers);
  if (!Array.isArray(cur.payTos)) cur.payTos = [];
  if (w && !cur.payTos.includes(w) && cur.payTos.length < BAZAAR_QUALITY_MAX_PAYTOS) cur.payTos.push(w);
  if (w && calls > 0 && (Object.hasOwn(cur.byPayTo, w) || Object.keys(cur.byPayTo).length < BAZAAR_QUALITY_MAX_PAYTOS)) {
    const at = cur.byPayTo[w] || { calls: 0, payers: undefined };
    at.calls += calls;
    if (measured) { at.payers = Math.max(at.payers ?? 0, payers); at.measured = true; }
    cur.byPayTo[w] = at;
  }
  map.set(origin, cur);
}

/** A quality object read back from storage or a shipment, in the shape the
 *  fold writes now: a payer figure of zero carries `payersMeasured` (or
 *  `measured` on a wallet split) only when it was folded from a payer field.
 *  A zero without the marker is what an older fold wrote for an item that had
 *  no payer field, and reads as unknown (undefined), never as a measured
 *  zero that would refuse at the breadth floor. Returns a new object. */
export function qualityFromStored(q) {
  if (!q || typeof q !== "object") return q;
  const out = { ...q };
  if (out.payersMeasured !== true && !(Number(out.payers30d) > 0)) delete out.payers30d;
  const split = q.byPayTo && typeof q.byPayTo === "object" ? q.byPayTo : null;
  if (split) {
    const by = {};
    for (const [w, at] of Object.entries(split)) {
      if (!at || typeof at !== "object") continue;
      const e = { ...at };
      if (e.measured !== true && !(Number(e.payers) > 0)) delete e.payers;
      by[w] = e;
    }
    out.byPayTo = by;
  }
  return out;
}

// Public x402 seller registries we crawl. Each exposes an unauthenticated
// discovery endpoint; we extract unique origins from the listings. `label` is
// the name a public answer prints; `name` is the internal key.
const DISCOVERY_SOURCES = [
  { name: "Coinbase CDP Bazaar", label: "x402 Bazaar (Coinbase Developer Platform)", url: "https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources" },
  // GoPlausible's facilitator registry (multi-chain - AVM/EVM/SVM - despite
  // the name; Algorand-native x402 sellers live here, registering by settling
  // through the facilitator rather than on the CDP Bazaar). Same
  // {items, pagination:{total}} contract as PayAI/Solvador below - confirmed
  // 2026-08-13. Was a single un-paginated ?limit=1000 fetch (sized when the
  // registry had ~8 Algorand origins, 2026-07-10); by 2026-08-13 the full
  // registry had grown to ~5,962 resources, so that single page was only
  // ever seeing ~17% of it. paginate walks the rest, matching PayAI/Solvador.
  // strict drops testnet-only listings and placeholder origins, same as
  // those two - Algorand's testnet CAIP-2 id needed itemHasMainnetAccept
  // taught to recognize it first (it's a genesis-hash id, not a
  // "testnet"-labeled string the existing EVM-shaped check could see).
  // synthesizeTools makes their sellers list with tools even when they serve
  // no /.well-known/x402 manifest.
  { name: "GoPlausible registry", label: "facilitator discovery registry 1", url: "https://facilitator.goplausible.xyz/discovery/resources", paginate: true, synthesizeTools: true, seedImmediately: true, strict: true },
  // PayAI's facilitator registry — where non-Base-native sellers (Solana
  // especially) that settle through PayAI register instead of the Base-centric
  // CDP Bazaar (added 2026-07-12; the Bazaar showed ~378 Solana sellers, PayAI
  // adds ~dozens more net-new). Same {resource, accepts, pagination:{total}}
  // contract as the Bazaar, so `paginate` walks all ~24 pages. `strict` drops
  // testnet-only listings and placeholder origins (the open registry carries
  // base-sepolia entries, example.com, and staging URLs); health routing then
  // self-heals anything dead. synthesizeTools so PayAI sellers with no manifest
  // still list with tools.
  { name: "PayAI facilitator registry", label: "facilitator discovery registry 2", url: "https://facilitator.payai.network/discovery/resources", paginate: true, synthesizeTools: true, strict: true },
  // Solvador's registry — settlement-harvested like the Bazaar (confirmed
  // 2026-07-28: our first two Optimism settles auto-registered our routes
  // within the hour), keyless reads, identical {items, pagination.total}
  // contract. Their facilitator uniquely covers Optimism, Unichain, World
  // Chain, Linea, NEAR and XRPL, so this is the discovery home for sellers
  // on those chains as they appear (watch issue #586). Same hygiene as
  // PayAI's open registry: paginate + synthesizeTools + strict.
  { name: "Solvador registry", label: "facilitator discovery registry 3", url: "https://api.solvador.com/discovery/resources", paginate: true, synthesizeTools: true, strict: true },
];

// Operator-curated seeds committed in-repo — the version-controlled companion
// to the X402_INDEX_SEEDS env var, and what the /index page's "open a PR adding
// your origin to the seed list" invitation points at. It exists for sellers who
// can't reach the CDP Bazaar auto-discovery source (Coinbase account/phone
// verification blocks). Health-aware routing drops any seed that goes dark, so a
// stale entry self-heals — but keep this to STABLE origins only. No ephemeral
// tunnels (*.trycloudflare.com and friends flap to STALE on every restart).
const DEFAULT_SEEDS = [
  "https://agentpass-protocol.rmalka06.chatgpt.site", // IntentFence — payment-safety, wallet-risk, and signed policy preflights
  "https://agentservices.to", // AgentServices — 50 paid APIs for AI agents (#aiservices)
  "https://agents.daedalusdevelopmentgroup.com", // DDG Agent-Payable Services (#222)
  "https://jmt-x402-proxy.jmthomasofficial.workers.dev", // JMT x402 server (#221)
  "https://stillosdigitalholdings.com", // Still OS Notary Protocol: signed notarization and screening, USDC on Base (#434)
  "https://x402.evidencesupply.com", // Evidence Supply — corroborated agent-action verification, USDC on Base
  "https://x402.lagaceta.net", // Colombia TRM — official USD/COP Superfinanciera series, prepaid x402 GET on Base USDC
  "https://api.surplusintelligence.ai", // Surplus Intelligence — OpenAI-compatible inference market, x402 (Base USDC, exact + upto) and MPP (Tempo) on one 402; /.well-known/x402 manifest (verified 2026-08-26)
  "https://billing.ideatrace.cn", // Idie - self-evolving autonomy RPC, exact-scheme pay-per-use USDC on Solana (PR #903)
  "https://compounder-market-api.vercel.app", // Compounder Market API — deterministic bounty-fit scoring with structured JSON verdicts, $0.01 USDC exact on Base
];

/** The operator-curated seeds: the committed defaults and X402_INDEX_SEEDS. */
function configuredSeeds() {
  const envSeeds = String(process.env.X402_INDEX_SEEDS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter((s) => /^https?:\/\//i.test(s));
  return [...DEFAULT_SEEDS, ...envSeeds];
}
export const seedList = () => {
  // committed defaults + env seeds (both operator-curated), then auto-discovered.
  return [...new Set([...configuredSeeds(), ...discoveredSeeds])].filter((o) => !isRemovedOrigin(o));
};

function extractOrigin(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    // Registries carry dev entries (localhost:3000, 127.0.0.1:*) — skip
    // dotless/loopback hosts up front. safeFetch's SSRF guard would block the
    // crawl anyway; this keeps them out of the seed set and off /index.
    if (!u.hostname.includes(".") || u.hostname === "127.0.0.1" || u.hostname === "0.0.0.0") return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

// --- strict-source hygiene (testnet + placeholder filtering) ----------------
// Open facilitator registries (PayAI) carry testnet listings and placeholder
// origins the CDP Bazaar doesn't. A `strict` source drops both before they hit
// the index. Testnet networks by CAIP-2/name; a listing offered ONLY on testnets
// is skipped, but a mainnet+testnet listing still counts (via its mainnet leg).
// TESTNET_NET_RE and TESTNET_CAIP2 live in src/testnet-networks.js, shared
// with the store's own rule (IndexCache.set drops testnet-only rows).
export function itemHasMainnetAccept(item) {
  const accepts = Array.isArray(item?.accepts) ? item.accepts : [];
  if (!accepts.length) return true; // no accepts info → don't over-filter it out
  return accepts.some((a) => {
    const n = sellerText(a?.network);
    if (!n) return false;
    // Algorand's testnet CAIP-2 id is a genesis hash (algorand:SGO1GKSz...),
    // not a "testnet"-labeled string, so the EVM-shaped checks below can't
    // see it - check the known mainnet prefix directly instead, same source
    // of truth as CHAIN_PAGES.algorand.isNetwork (src/market-page.js).
    if (n.startsWith("algorand:")) return CHAIN_PAGES.algorand.isNetwork(n);
    return !TESTNET_NET_RE.test(n) && !TESTNET_CAIP2.has(n);
  });
}
// Placeholder / non-real hosts that show up in open registries. extractOrigin
// already rejects dotless/loopback hosts; this catches documentation stand-ins.
const JUNK_HOST_RE = /(^|\.)(example|test|invalid|localhost)\.(com|org|net|dev|io)$/i;
export function isJunkOrigin(origin) {
  try {
    return JUNK_HOST_RE.test(new URL(origin).hostname);
  } catch {
    return true;
  }
}

// safeFetch-backed JSON fetcher injected into the Bazaar pager. Each page is
// independently SSRF-guarded and byte-capped — the pager just chains them.
// Accept must say JSON: safeFetch's default Accept prefers text/html, and
// content-negotiating registries (GoPlausible's) serve their docs page for it.
const safeFetchDiscoveryBody = (url, opts) => safeFetch(url, opts);
let discoveryFetchBody = safeFetchDiscoveryBody;
/** Test seam: replace the read under the discovery fetcher, keeping its options and its parse (null restores safeFetch). */
export function __setDiscoveryBodyFetchForTest(fn) { discoveryFetchBody = typeof fn === "function" ? fn : safeFetchDiscoveryBody; }
async function safeFetchJson(url) {
  const { html } = await discoveryFetchBody(url, { maxBytes: MAX_DISCOVERY_BYTES, headers: { Accept: "application/json" }, userAgent: CRAWLER_UA });
  // In the crawl lane, and off the loop when long (see parseInCrawlLane): a
  // registry's whole list is the largest document this module reads.
  return parseInCrawlLane(html, { origin: url, doc: "registry-list" });
}
let discoveryFetchJson = safeFetchJson;
/** Test seam: replace the discovery page fetcher (null restores safeFetch). */
export function __setDiscoveryFetchForTest(fn) { discoveryFetchJson = typeof fn === "function" ? fn : safeFetchJson; }
export async function __discoverSourceForTest(source, selfOrigin = null) { return discoverOneSource(source, selfOrigin); }
/** Copies of what a discovery pass publishes, for the discovery tests. */
export function __discoveryStateForTest() {
  return {
    bazaarTools: new Map(bazaarToolsByOrigin),
    bazaarQuality: new Map(bazaarQualityByOrigin),
    discoveredSeeds: [...discoveredSeeds],
    status: new Map(discoveryStatus),
  };
}
/** The module internals a test needs to replay the pre-streaming fold. */
export const __discoveryHelpersForTest = { extractOrigin, pathSellersByHost, pathSellerOwning, rollHistory, MAX_DISCOVERED_SELLERS };

// Rows of a single-fetch registry list folded per crawl-lane turn (the paged
// walk's page size).
const DISCOVERY_FOLD_TURN_ROWS = 1000;
async function discoverOneSource(source, selfOrigin) {
  const status = { url: source.url, fetchedAt: Date.now(), resources: 0, origins: 0, error: null };
  try {
    const found = new Set();
    // Rebuild the registry→origin tool map from this discovery pass so renamed /
    // removed resources don't linger. Each registry is authoritative for the
    // origins it lists (per-origin swap below, so two registries listing
    // disjoint origins don't clobber each other).
    const synthesize = isBazaarDiscoveryUrl(source.url) || source.synthesizeTools === true;
    const toolsByOrigin = synthesize ? new Map() : null;
    const qualityByOrigin = toolsByOrigin ? new Map() : null;
    let droppedTestnet = 0, droppedJunk = 0, droppedUnreadable = 0;
    // A registry row under a known path seller's prefix belongs to that seller,
    // not to its shared host (which would list every app on the host as one).
    // Read once per pass, when the first listings arrive.
    let pathSellers = null;
    // Folds one batch of listings into this pass's accumulators. Nothing here
    // touches published state: the swap below runs only once every page is in.
    const foldItem = (item) => {
      const url = firstSellerText(resourceUrlText(item.resource), item.resourceUrl, item.url, item.endpoint, item.homepage);
      const hostOrigin = extractOrigin(url);
      if (!hostOrigin || hostOrigin === selfOrigin) return;
      const origin = pathSellerOwning(url, hostOrigin, pathSellers) || hostOrigin;
      // strict sources (open registries): drop testnet-only listings and
      // placeholder origins before they reach the index.
      if (source.strict) {
        if (!itemHasMainnetAccept(item)) { droppedTestnet++; return; }
        if (isJunkOrigin(origin)) { droppedJunk++; return; }
      }
      found.add(origin);
      if (toolsByOrigin) {
        const t = bazaarItemToTool(item, origin);
        if (t) {
          const arr = toolsByOrigin.get(origin) || [];
          arr.push(t);
          toolsByOrigin.set(origin, arr);
        }
        if (qualityByOrigin && item.quality) foldBazaarQuality(qualityByOrigin, origin, item.quality, t?.payToByNetwork?.["eip155:8453"] || null, { curated: item.curated === true && isBazaarDiscoveryUrl(source.url) });
      }
    };
    const fold = (list) => {
      if (!pathSellers) pathSellers = pathSellersByHost();
      for (const item of list) {
        // One registry item that cannot be read (a field whose JSON shape
        // throws when coerced) is dropped alone; the rest of the source is indexed.
        try { foldItem(item); } catch { droppedUnreadable++; }
      }
    };
    // The Bazaar paginates and has 69k+ listings — a single fetch sees the
    // first page only and the index ends up with <0.2% of sellers. For Bazaar
    // sources walk every page; for other registries keep the single-fetch path
    // (their shapes vary and most have no pagination contract). Each page is
    // folded as it arrives and then dropped, so the pass holds one page of raw
    // listings at a time rather than the whole registry.
    if (isBazaarDiscoveryUrl(source.url) || source.paginate) {
      const { count } = await walkBazaarPages(
        source.url,
        {
          pageSize: parseInt(process.env.BAZAAR_PAGE_SIZE || "1000", 10),
          maxPages: parseInt(process.env.BAZAAR_MAX_PAGES || "200", 10),
        },
        // A yield point before each page (src/heavy-turns.js).
        async (...a) => { await heavyCheckpoint(); return discoveryFetchJson(...a); },
        fold
      );
      status.resources = count;
    } else {
      const data = await discoveryFetchJson(source.url);
      // Discovery shapes vary by registry: { resources }, { items }, { data },
      // or a top-level array.
      const list =
        data.resources ||
        data.items ||
        data.data ||
        (Array.isArray(data) ? data : []);
      status.resources = list.length;
      // A long list is folded a page's worth of rows per crawl-lane turn, as
      // the paged walk above folds it; nothing is published until the end.
      if (!Array.isArray(list) || list.length <= DISCOVERY_FOLD_TURN_ROWS) fold(list);
      else {
        const from = { origin: source.url, doc: `registry-list ${list.length}-rows` };
        for (let i = 0; i < list.length; i += DISCOVERY_FOLD_TURN_ROWS) {
          await heavyCheckpoint();
          await crawlLaneTurn();
          crawlWalk("registry-fold", from, () => fold(list.slice(i, i + DISCOVERY_FOLD_TURN_ROWS)));
        }
      }
    }
    if (toolsByOrigin) {
      // Atomic swap-in (per-origin) to avoid stale partial state mid-update.
      for (const [o, arr] of toolsByOrigin) bazaarToolsByOrigin.set(o, arr);
      if (qualityByOrigin) for (const [o, q] of qualityByOrigin) bazaarQualityByOrigin.set(o, q);
    }
    // Small niche-chain registries (GoPlausible's AVM feed) seed a bazaar-
    // fallback cache entry IMMEDIATELY, so their sellers appear the moment we
    // discover them instead of waiting for a crawl cycle to reach them. Many
    // AVM sellers publish no /.well-known/x402 (it 404s), so without
    // this they only surfaced when a crawl happened to run while their tools
    // were populated — flickering across restarts. We never do this for the
    // 1,477-origin CDP Bazaar (crawl-gated by design); only for the handful of
    // origins on a seedImmediately source. A live manifest crawl still upgrades
    // the entry later; we never clobber a good manifest with the fallback.
    if (source.seedImmediately && toolsByOrigin) {
      for (const [o, arr] of toolsByOrigin) {
        const existing = cache.get(o);
        if (!existing || existing.error || existing.source === "bazaar-fallback") {
          cache.set(o, {
            // A fresh tool list: the total is read from it, not the old entry.
            ...freshListBase(existing),
            manifest: existing?.manifest || synthManifestFromBazaar(o, arr),
            tools: arr,
            fetchedAt: Date.now(),
            error: null,
            source: "bazaar-fallback",
            history: rollHistory(existing, true),
          });
        }
      }
    }
    status.origins = found.size;
    if (source.strict) { status.droppedTestnet = droppedTestnet; status.droppedJunk = droppedJunk; }
    if (droppedUnreadable) status.droppedUnreadable = droppedUnreadable;
    for (const o of found) {
      if (discoveredSeeds.size >= MAX_DISCOVERED_SELLERS) break;
      discoveredSeeds.add(o);
    }
  } catch (e) {
    // A registry document not parsed (KeptPrevious) ends the pass like a
    // failed read: nothing above was swapped in, so the rows of the last pass stand.
    status.error = String(e.message || e);
    if (e?.keptPrevious) status.keptPrevious = e.keptPrevious;
  }
  discoveryStatus.set(source.name, status);
}

let selfOriginCache = null;
// The timers call the leased form; the plain function keeps its name for the
// tests that read it. See src/state-db.js leased().
const runDiscoveryLeased = leased("x402-index-discovery", { ttlMs: 20 * 60_000, failOpen: true }, (selfOrigin) => runDiscovery(selfOrigin));
async function runDiscovery(selfOrigin) {
  selfOriginCache = selfOrigin || selfOriginCache;
  // The walk takes its turn among the heavy runs (src/heavy-turns.js) and
  // gives way before each registry page while another kind waits.
  await runHeavy("index-discovery", () => Promise.allSettled(DISCOVERY_SOURCES.map((s) => discoverOneSource(s, selfOriginCache))));
}

function parsePrice(p) {
  if (typeof p === "number") return p;
  const n = parseFloat(String(p ?? "").replace(/[^0-9.]/g, ""));
  return isFinite(n) ? n : 0;
}


function microUsdToPrice(micro) {
  return micro / 1e6;
}

/** Shared projection so sellerDetail / route / index-tools never drift. */
/** Say when a published route is a documentation TEMPLATE rather than a callable
 *  URL. Rides on every accessor that projects a route, deliberately: this file
 *  already warns that a field present on two of three surfaces is inert on
 *  whichever one happens to render, and that is exactly what happened here -
 *  the flag existed only in routeQuery, so /api/index kept advertising a
 *  seller's placeholder path at $0.02 with nothing to say it could never pay.
 *  We still RETURN the row (the seller and the tool are real, and an agent that
 *  knows the parameter can substitute it); we just stop implying it is payable. */
function urlTemplateProjection(t) {
  const route = String(t?.route || "");
  if (!URL_TEMPLATE_RE.test(route)) return {};
  return {
    urlTemplate: true,
    pathParams: [...route.matchAll(URL_TEMPLATE_RE_G)].map((m) => m[1] || m[2] || m[3] || m[4] || m[5] || m[6]).filter(Boolean),
  };
}

/** Can we actually READ a price for this route?
 *
 *  `/api/route` has published `priceUsd` since long before this, computed by
 *  parsePrice, which returns 0 for anything it cannot parse. So a route whose
 *  price we failed to read is advertised at zero - "free" - and a consumer has
 *  no way to tell that from a genuinely free route. Measured live 2026-09-21:
 *  16 of 286 distinct external rows read priceUsd 0, and 14 of them carry
 *  `price: null`, meaning we never read a price at all. The other two are
 *  "$free" and really are free.
 *
 *  The file already knew. priceToMicroUsd's own comment, three lines below
 *  parsePrice, says its null is deliberate and "never parsePrice's 0, which
 *  would publish 'free' for 'we could not read it'". The right reader existed
 *  and this surface kept calling the wrong one.
 *
 *  NOT FIXED BY CHANGING priceUsd. Someone is reading that field today and a
 *  0 turning into null breaks them; publishing a wrong number is our mistake
 *  to disclose, not theirs to absorb. So priceUsd keeps its meaning exactly,
 *  on every surface, and this says whether to believe it. `priceKnown: false`
 *  means we could not read a price and the 0 is our ignorance, not the
 *  seller's price.
 *
 *  Uses priceToMicroUsd rather than a second parser, so "known" here means the
 *  same thing the crawler means when it compares a declaration to a learned
 *  quote - including the object shapes ({usd}, {amountMinor}) that parsePrice
 *  reads as zero. */
function priceKnownProjection(t) {
  // `freeObserved`: the route answered an unpaid GET with a 200 - no paywall on
  // it when we last looked, which is a fact about the route, not ignorance.
  // Additive and only present when true.
  return { priceKnown: priceToMicroUsd(t?.price) != null && servedListingPrice(t?.price) != null, ...(isObservedFree(t) ? { freeObserved: true } : {}), ...perRequestProjection(t) };
}
/** A per-request row (PRICING_PER_REQUEST) says so, with the time of the live
 *  quote its `price` is; every other row gets nothing, so its answer keeps
 *  its shape. */
function perRequestProjection(t) {
  if (!isPricedPerRequest(t)) return {};
  const at = t.quoteSource === "live-402" ? Number(t.quoteObservedAt) : NaN;
  return { pricing: PRICING_PER_REQUEST, ...(Number.isFinite(at) && at > 0 ? { priceObservedAt: new Date(at).toISOString() } : {}) };
}
/** The route-execute tier for a row's price (routeExecuteHint), marked per
 *  request when the row is: the underlying figure is the latest quote. */
function executeViaOf(t) {
  const hint = routeExecuteHint(parsePrice(t?.price));
  if (!hint) return null;
  return isPricedPerRequest(t) ? { ...hint, pricing: PRICING_PER_REQUEST } : hint;
}
export const PER_REQUEST_LEGEND = "pricing per-request = the seller quotes each request; price is the latest live quote, at priceObservedAt.";
function isObservedFree(t, now = Date.now()) {
  const at = Number(t?.freeObservedAt || t?.quoteRetiredAt);
  return t?.quoteSource === "live-200" && Number.isFinite(at) && at > 0 && now - at < QUOTE_MAX_AGE_MS;
}

function priceConflictProjection(t) {
  if (t?.priceConflict !== true || !t.priceObservations) return {};
  const bazaar = priceToMicroUsd(t.priceObservations.bazaar);
  const origin = priceToMicroUsd(t.priceObservations.origin);
  if (bazaar == null || origin == null) return {};
  return {
    priceConflict: true,
    priceObservations: { bazaar: microUsdToPrice(bazaar), origin: microUsdToPrice(origin) },
  };
}

// Tie-break rank for price. parsePrice maps unknown (null / unparseable) to 0
// for display, which is right for priceUsd but wrong for ranking: it let
// listings with NO published amount masquerade as "free" and outrank sellers
// honest enough to publish one (observed live: two price-less sellers
// tie-broke above a $0.005 seller on an equal match score). Known prices
// compare by value — an explicit $0 is genuinely free and still wins —
// unknown ranks last among equals.
// Can a buyer actually PAY for this row over x402, or only find it?
//
// A seller reported (#645) that two of their listed endpoints are real products
// but key-gated: a well-formed call returns 401 with a "get a free key" pointer,
// never a 402 with a challenge. An agent that routes there to pay has nothing to
// pay against. They asked for "sellable via x402" to be distinguishable from
// "sellable, other rail", and they were right that it generalises - key-gated
// and subscription endpoints are all over the index.
//
// What this deliberately does NOT do is reorder on it. Measured across all
// 65,462 rows, only 47.8% carry any payability evidence at all; 52.2% have
// none. Demoting everything without evidence would bury half the ecosystem for
// absence of evidence rather than evidence of absence, and most of those rows
// are ordinary sellers whose price simply was not in the surface we read. So
// this reports, and the consumer decides.
//
// "evidence" means one of:
//   * a price above zero, which only a paid surface advertises, or
//   * networks on the row, which come from a registry accepts array and mean
//     somebody settled against it.
// Anything else is UNKNOWN, which is honestly what we have. It is not "no".
export function payabilityOf(t) {
  const usd = priceRank(t?.price);
  if (Number.isFinite(usd) && usd > 0) return "x402";
  if (Array.isArray(t?.networks) && t.networks.length) return "x402";
  return "unknown";
}

function priceRank(p) {
  if (p == null) return Infinity;
  if (typeof p === "number") return isFinite(p) ? p : Infinity;
  const s = String(p).replace(/[^0-9.]/g, "");
  if (!s) return Infinity;
  const n = parseFloat(s);
  return isFinite(n) ? n : Infinity;
}

// Convert a single Bazaar resource entry into the tool shape used by the rest
// of the index. Bazaar gives us the resource URL, the accepts array (with
// per-network price/asset), an optional serviceName, description, and tags.
// We deliberately keep the price in atomic USDC units → USD here so the router
// can compare across sellers without a per-network price lookup.
// Exported (beside the OpenAPI normaliser) so the merge's offline suites can
// call it on hand-built registry items.
// PayAI's open registry (and occasionally others) carries `network` as a bare
// shorthand string ("base", "solana") instead of proper CAIP-2
// ("eip155:8453", "solana:5eykt4Us...") on some listings - every downstream
// CHAIN_PAGES isNetwork exact-match then fails silently, so the seller is
// indexed (shows on /marketplace) but invisible on its own chain's page.
// Measured live 2026-08-13: sellers publishing bare network names ("base",
// "solana"), ~72 of 1,000 sampled discovery resources affected. Built from CHAIN_PAGES itself (networkParam -> that
// chain's real mainnet id) rather than a hand-maintained list, so a future
// chain addition is covered automatically with no second edit required here.
const NETWORK_SHORTHAND = new Map([...Object.values(CHAIN_PAGES), ...Object.values(RETIRED_CHAIN_PAGES)].map((C) => [C.networkParam, C.acceptNetwork]));
// The longest network value read: a CAIP-2 id or a chain's display name fits
// well inside it; a longer value names no chain and is not folded.
export const NETWORK_VALUE_MAX = 128;
export function normalizeNetwork(n) {
  if (typeof n !== "string") return n;
  const exact = NETWORK_SHORTHAND.get(n.toLowerCase());
  if (exact) return exact;
  // Display names for a mainnet ("Algorand MainNet", "Base Mainnet",
  // "solana-mainnet-beta") fold onto the same chain; a testnet never does.
  // Linear: the separators go first (one pass), then a fixed suffix is cut
  // (a pattern with a separator run before the suffix backtracked
  // quadratically on a long run of separators).
  if (!n.includes(":") && n.length <= NETWORK_VALUE_MAX) {
    const lower = n.toLowerCase();
    const compact = lower.trim().replace(/[\s_-]+/g, "");
    const folded = compact.endsWith("mainnetbeta") ? compact.slice(0, -11) : compact.endsWith("mainnet") ? compact.slice(0, -7) : compact;
    if (folded !== lower && NETWORK_SHORTHAND.has(folded)) return NETWORK_SHORTHAND.get(folded);
  }
  return n;
}
/** A network a row can carry: a CAIP-2 id, or a lowercase slug (the x402 v1
 *  form). Free text that names no chain we know reads as nothing. */
function isNetworkId(n) {
  return servableNetwork(n);
}
// A network value a row serves is one we can name by structure, never the
// seller's text: a chain we list (CHAIN_PAGES, by id or slug), a CAIP-2 id in
// the standard's grammar whose reference has at most one separator, an
// Algorand genesis hash (base64 of 32 bytes), a bare chain id, or an x402 v1
// slug of at most two parts. Anything else (a sentence, prose with spaces, a
// value past NETWORK_SERVED_MAX) is no network.
export const NETWORK_SERVED_MAX = 64;
const KNOWN_NETWORKS = new Set([...NETWORK_SHORTHAND.keys(), ...NETWORK_SHORTHAND.values()]);
const CAIP2_NETWORK = /^[-a-z0-9]{3,8}:[a-zA-Z0-9]{1,32}(?:[-_][a-zA-Z0-9]{1,31})?$/;
const ALGORAND_GENESIS_NETWORK = /^algorand:[A-Za-z0-9+/]{43}=$/;
const CHAIN_ID_NETWORK = /^[0-9]{1,12}$/;
const SLUG_NETWORK = /^[a-z0-9]{2,24}(?:-[a-z0-9]{2,24})?$/;
export function servableNetwork(n) {
  if (typeof n !== "string" || !n || n.length > NETWORK_SERVED_MAX) return false;
  return KNOWN_NETWORKS.has(n) || CAIP2_NETWORK.test(n) || ALGORAND_GENESIS_NETWORK.test(n) || CHAIN_ID_NETWORK.test(n) || SLUG_NETWORK.test(n);
}
/** A row's networks as served: the servable ones, each once. */
export function servedNetworks(list) {
  if (!Array.isArray(list)) return [];
  let clean = true;
  for (const n of list) if (!servableNetwork(n)) { clean = false; break; }
  return clean ? list : [...new Set(list.filter(servableNetwork))];
}

/**
 * WHERE a row's payTo for one network came from (2026-10-03).
 *
 *   "live"     - the origin's own 402 named it (applyLivePayTo)
 *   "origin"   - the origin's own documents named it (manifest, OpenAPI,
 *                agents.json, a single-resource manifest)
 *   "registry" - only a third party's listing carries it (a Bazaar row: the
 *                address a payment settled to when the registry recorded it)
 *
 * Stamped explicitly in `payToSourceByNetwork` wherever a merge writes a payTo
 * from a source other than the row's own; otherwise read from the row's
 * provenance (a Bazaar row's addresses are the registry's, every other row was
 * read from the origin). Rows persisted before the stamp existed read the same
 * way, which is right for every one of them except a registry row a live read
 * had corrected - that one is re-corrected by the origin's own documents on the
 * next crawl, or by the next live read.
 *
 * Why it exists: the seller-level payTo was "first seen per network wins" over
 * a tool list whose Bazaar rows come first, and a merge filled the origin's own
 * address only where a row held none. A seller who moved to a new wallet kept
 * the old one published as its Base payTo for as long as one Bazaar row still
 * recorded a payment to it, and a re-registration that read the live 402 was
 * undone by the next crawl (reported 2026-10-03: the router label then read the
 * abandoned wallet as the seller's own and refused it as evidence_payto_mismatch).
 * Same rule as the price: the origin's own current word wins over a registry's
 * record, and a registry address only fills a network the origin names nothing on.
 */
export function payToSourceOf(row, net) {
  const s = row?.payToSourceByNetwork?.[net];
  if (s === "live" || s === "origin" || s === "registry") return s;
  return row?.provenance === "bazaar" ? "registry" : "origin";
}
const ownPayToSource = (s) => s === "live" || s === "origin";

/** Write one network's payTo onto a row with its source. Fresh objects only:
 *  rows on one path can share their maps (see applyLivePayTo). */
function setRowPayTo(row, net, addr, source) {
  row.payToByNetwork = { ...(row.payToByNetwork || {}), [net]: addr };
  row.payToSourceByNetwork = { ...(row.payToSourceByNetwork || {}), [net]: source };
}

/** The seller-level payTo per network over a tool list: an address the origin
 *  itself named (its documents or its live 402) wins; an address only a
 *  registry row carries fills a network the origin names nothing on. Within a
 *  class the first seen still wins, as before. Every address stays listed in
 *  `payTosByNetwork` (allPayTosByNetwork), so a wallet the seller once used
 *  remains visible as the history it is. */
export function sellerPayToByNetwork(tools) {
  const own = {}, registry = {};
  for (const t of tools || []) addSellerPayTo(own, registry, t);
  return { ...registry, ...own };
}
// One row's part of sellerPayToByNetwork, so a stepped walk folds the same rule.
// The three folds below read a row's own keys in Object.entries' order without
// an entry pair per key: they run over every row of the index each time a
// reader after a crawl cycle rebuilds the sellers' listing rows.
function addSellerPayTo(own, registry, t) {
  const m = t?.payToByNetwork;
  if (!m) return;
  for (const net in m) {
    if (!Object.hasOwn(m, net)) continue;
    const addr = m[net];
    if (typeof addr !== "string" || !addr || !servableNetwork(net)) continue;
    const bucket = ownPayToSource(payToSourceOf(t, net)) ? own : registry;
    if (!bucket[net] && payeeAddressOk(net, addr)) bucket[net] = addr;
  }
}

// Scaling an accept's atomic amount: the decimals come from the accept itself
// when it states them, otherwise from the asset's known identity on its chain.
// USDC by its identity per chain family, for an accept that states no decimals.
const SVM_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const AVM_USDC_ASA = "31566704";
const STELLAR_USDC_SAC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
/** The decimals an accept's amount is denominated in, or null when its asset
 *  is one we cannot scale. An accept naming no asset is read as USDC (the
 *  x402 default every annotation dialect without an asset means). */
export function acceptDecimals(a) {
  const stated = a?.extra?.decimals ?? a?.decimals;
  if (Number.isInteger(stated) && stated >= 0 && stated <= 36) return stated;
  if (typeof stated === "string" && /^\d{1,2}$/.test(stated.trim())) return Number(stated.trim());
  const asset = sellerNumText(a?.asset) === undefined ? "" : String(a.asset).trim();
  const net = typeof a?.network === "string" ? a.network : "";
  if (!asset || /^usdc$/i.test(asset)) return 6;
  if (net.startsWith("eip155:")) { const t = domainTruthFor(net, asset); if (t) return t.symbol === "USDC" ? 6 : null; }
  if (net.startsWith("solana") && asset === SVM_USDC_MINT) return 6;
  if (net.startsWith("algorand") && asset === AVM_USDC_ASA) return 6;
  if (net.startsWith("stellar") && asset === STELLAR_USDC_SAC) return 7;
  if (/^0x[0-9a-f]{40}$/i.test(asset) && /^(usdc|usd coin)$/i.test((typeof a?.extra?.name === "string" ? a.extra.name : "").trim())) return 6;
  return null;
}

// The chain an accept names, as text, or null: only an object whose
// `network` is a string has one (a number or an object there names nothing).
function acceptChainText(a) {
  return a !== null && typeof a === "object" && typeof a.network === "string" ? a.network : null;
}
const USD_COIN_LABEL = /usdc|usd coin/i;
function labelledUsdCoin(a) {
  const label = a !== null && typeof a === "object" ? a.extra?.name : undefined;
  return typeof label === "string" && USD_COIN_LABEL.test(label);
}
// Whole base units as text (or a whole number): the only `amount` read
// before `maxAmountRequired`.
const WHOLE_BASE_UNITS = /^\d+$/;
function wholeBaseUnits(v) {
  if (typeof v === "string") return WHOLE_BASE_UNITS.test(v.trim());
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
// The atomic figure an accept is priced from: a well-formed `amount`, else
// the v1 `maxAmountRequired` (still common in flat manifests). An `amount`
// stated as empty text is present and reads as zero, never the fallback.
function atomicFigureOf(a) {
  if (a.amount === "") return a.amount;
  return wholeBaseUnits(a.amount) ? a.amount : a.maxAmountRequired;
}
// A receiving address as the accept wrote it; empty text is no address.
// A payee is kept only when it decodes in its network family's own address
// encoding (src/payee-address.js: EVM 0x and 40 hex, Solana base58 of 32
// bytes, Algorand and Stellar with their checksums). Any other text in the
// field (a directive written in an address's charset) is no payee.
export { payeeAddressOk };
function payToTextOrNull(a) {
  const p = a.payTo;
  return p === undefined || p === null || p === "" ? null : p;
}
// A payee in its network's own address form (payeeAddressOk), else null.
function payeeTextOrNull(a) {
  const p = payToTextOrNull(a);
  return p !== null && payeeAddressOk(a.network, p) ? p : null;
}
// An own data property, so a network spelled "__proto__" stays a key.
function putOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}
const BASE_CAIP2 = "eip155:8453";
const ALGORAND_MAINNET_GENESIS = "algorand:wGHE2Pwd";
/**
 * The money fields an index row carries, read from an x402 `accepts` list:
 * a 402 challenge, a registry item, a manifest entry, or the accepts a
 * catalogue entry derives. Every source goes through this one reader, so a
 * manifest row and a registry row for one endpoint agree on price, chains
 * and receiving addresses. Never throws, and never changes its input.
 */
export function paymentFieldsFromAccepts(rawAccepts) {
  const given = Array.isArray(rawAccepts) ? rawAccepts : [];
  // Normalized copies (shorthand "base" -> eip155:8453), read by every step
  // below, the EIP-712 domain reader included.
  const accepts = new Array(given.length);
  const networks = [], seen = new Set();
  let pricedOnBase = null, pricedAnywhere = null;
  let stellarPayTo = null, algorandPayTo = null, stellarFound = false, algorandFound = false;
  for (let i = 0; i < given.length; i++) {
    const chain = acceptChainText(given[i]);
    if (chain === null) { accepts[i] = given[i]; continue; }
    const a = { ...given[i], network: normalizeNetwork(chain) };
    accepts[i] = a;
    const net = a.network;
    // A network that names no chain by structure is not kept (servableNetwork).
    if (servableNetwork(net) && !seen.has(net)) { seen.add(net); networks.push(net); }
    if (labelledUsdCoin(a)) {
      if (pricedAnywhere === null) pricedAnywhere = a;
      if (pricedOnBase === null && net === BASE_CAIP2) pricedOnBase = a;
    }
    if (!stellarFound && servableNetwork(net) && net.startsWith("stellar") && !net.includes("test")) { stellarFound = true; stellarPayTo = payeeTextOrNull(a); }
    if (!algorandFound && servableNetwork(net) && net.startsWith(ALGORAND_MAINNET_GENESIS)) { algorandFound = true; algorandPayTo = payeeTextOrNull(a); }
  }
  // The accept that prices the row: USDC on Base, else USDC anywhere, else
  // whatever comes first.
  const pricing = pricedOnBase ?? pricedAnywhere ?? (accepts.length > 0 ? accepts[0] : null);

  let price = null;
  if (pricing !== null && typeof pricing === "object") {
    const figure = atomicFigureOf(pricing);
    const decimals = sellerNumText(figure) === undefined ? null : acceptDecimals(pricing);
    if (decimals !== null) {
      const usd = Number(figure) / 10 ** decimals;
      price = Number.isFinite(usd) ? usd : null;
    }
  }

  // One address per network; the pricing accept's own address is recorded
  // first, so it wins over a sibling on the same chain.
  const payToByNetwork = {};
  // A payTo is an address in its network's own shape (payeeAddressOk): an
  // email address, a URL, prose or a directive token in the field is no
  // payee and is not kept.
  const remember = (a) => {
    const chain = acceptChainText(a);
    if (chain === null || !servableNetwork(chain) || !payeeAddressOk(chain, a.payTo) || Object.hasOwn(payToByNetwork, chain)) return;
    putOwn(payToByNetwork, chain, a.payTo);
  };
  remember(pricing);
  for (let i = 0; i < accepts.length; i++) remember(accepts[i]);

  const fields = { price, networks, stellarPayTo, algorandPayTo, payToByNetwork };
  const domains = evmDomainsOfAccepts(accepts);
  if (domains !== null && typeof domains === "object" && Object.keys(domains).length > 0) fields.evmDomainByNetwork = domains;
  return fields;
}

/** The chain and payee fields a row copies from a paymentFieldsFromAccepts
 *  reading (the price is placed by each caller); the EIP-712 domains only
 *  when the reading has them. */
function paymentRowFields(pay) {
  const fields = {
    networks: pay.networks,
    stellarPayTo: pay.stellarPayTo,
    algorandPayTo: pay.algorandPayTo,
    payToByNetwork: pay.payToByNetwork,
  };
  if (pay.evmDomainByNetwork) fields.evmDomainByNetwork = pay.evmDomainByNetwork;
  return fields;
}

export function bazaarItemToTool(item, originUrl) {
  // `resource` = CDP Bazaar; `resourceUrl` = GoPlausible's AVM registry.
  // An x402 v2 `resource` is an object whose `url` is the resource; any
  // other value that is not text names no route.
  const resource = firstSellerText(resourceUrlText(item.resource), item.resourceUrl, item.url);
  if (!resource) return null;
  // A segment boundary after the key: "https://host" must not own
  // "https://hostile.example/...", nor a path seller "/app/x" own "/app/x2".
  // The host compares case-insensitively (a registry may record "API.Host").
  if (!isUnderSeller(resource, originUrl)) return null;
  // Price, chains and payees: the shared accepts reader, on whatever the item
  // carries (a missing list reads as none).
  const pay = paymentFieldsFromAccepts(item.accepts);
  let pathStr = "/";
  try {
    pathStr = unescapeTemplateSegments(new URL(resource).pathname) || "/";
  } catch {
    /* keep "/" */
  }
  // A path seller's routes are relative to its prefix.
  const scopedHere = Boolean(sellerPrefixOf(originUrl));
  if (scopedHere) {
    const scoped = scopeRouteToSeller(originUrl, pathStr);
    // The prefix root is kept for a registry row that carries payment terms:
    // such a row is minted by a settled payment, so it is a paid route, not a
    // landing page (see scopeRowsToSeller).
    if (scoped == null || (scoped === "/" && !rowDeclaresPayment(pay))) return null;
    pathStr = scoped;
  }
  const tags = Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === "string") : [];
  // The verb the item states (non-empty text, upper-cased), or null when it
  // states none and the row's verb is a guess.
  const statedVerb = typeof item.method === "string" && item.method !== "" ? item.method.toUpperCase() : null;
  // Bazaar entries don't always carry a method (GoPlausible's do); assume POST
  // if we can't tell. The router treats this as a hint and respects a 405 retry.
  return {
    seller: originUrl,
    method: statedVerb === null ? "POST" : statedVerb,
    methodInferred: statedVerb === null,
    route: pathStr,
    slug: pathStr.replace(/^\//, "").replace(/\//g, "-") || originUrl.replace(/^https?:\/\//, ""),
    name: firstSellerText(item.serviceName) || pathStr,
    description: sellerText(item.description),
    category: tags[0] || "other",
    tags,
    price: pay.price,
    ...paymentRowFields(pay),
    provenance: "bazaar",
    ...(scopedHere ? { [SCOPED_ROW]: true } : {}),
    // Coinbase-measured 30-day usage of THIS resource (null when absent).
    // A payer figure rides only when the item carries one, marked as measured
    // (qualityFromStored reads a stored zero without the marker as unknown).
    quality: item.quality && typeof item.quality === "object"
      ? { calls30d: Number(sellerNumText(item.quality.l30DaysTotalCalls)) || 0, ...(sellerNumText(item.quality.l30DaysUniquePayers) !== undefined && Number.isFinite(Number(item.quality.l30DaysUniquePayers)) ? { payers30d: Number(item.quality.l30DaysUniquePayers), payersMeasured: true } : {}), lastCalledAt: typeof item.quality.lastCalledAt === "string" ? item.quality.lastCalledAt : null }
      : null,
  };
}

// normaliseOpenapiTools (below) is exported and does no I/O, so a suite can
// pin how a document becomes rows without any network.
/** The path prefix an OpenAPI document's `paths` are relative to.
 *
 *  OpenAPI paths are relative to `servers[].url`, so a document declaring
 *  server `https://host/api` and path `/foo` describes the endpoint
 *  `https://host/api/foo`. We ignored this, recorded the route as `/foo`, and
 *  then failed to match it against the real `/api/foo` that Bazaar/PayAI
 *  discovery reports — so mergeOpenapiIntoBazaar never fired and the seller's
 *  summary, description and tags were dropped. Their tools stayed in the index
 *  with an empty description and the raw path as their name, which the Smart
 *  Order Router can only rank on path tokens. Found via Cloud World Model,
 *  whose 106 endpoints were invisible to every semantic query (2026-07-26).
 *
 *  Prefers a server whose origin matches the seller we are indexing; falls back
 *  to the first usable entry. Relative server URLs ("/api") are honoured too. */
export function openapiBasePath(openapi, originUrl) {
  const servers = Array.isArray(openapi?.servers) ? openapi.servers : [];
  let origin = null, hostKey = null;
  try { const u = new URL(originUrl); origin = u.origin; hostKey = openapiHostKey(u.hostname); } catch { /* originUrl may be a bare host */ }
  const candidates = servers.map((s) => (typeof s === "string" ? s : s?.url)).filter((u) => typeof u === "string" && u);
  const urlOf = (u) => { try { return new URL(u); } catch { return null; } };
  const sameHost = (u) => { const p = urlOf(u); return !!(p && hostKey && openapiHostKey(p.hostname) === hostKey); };
  // A server that is not a public host (a development or placeholder entry,
  // or a templated URL that does not parse) names no other seller.
  const notPublic = (u) => { const p = urlOf(u); return !p || /[{}]|%7b|%7d/i.test(p.hostname) || isDevServerHost(p.hostname); };
  const pick =
    (origin && candidates.find((u) => urlOf(u)?.origin === origin)) ||
    candidates.find(sameHost) ||
    candidates.find((u) => u.startsWith("/")) ||
    candidates.find(notPublic);
  // Every server the document names is another public host: its paths are
  // that host's endpoints, not this seller's. Filing them under this origin
  // lists routes that do not exist here, so the document contributes no rows
  // (the other host is indexed on its own account).
  if (!pick && candidates.length) return null;
  // A path seller whose document names no server: its paths are relative to
  // the prefix it is served under (the rows are then scoped back to it). A
  // document naming another server is honoured and scoped as usual.
  if (!pick) return sellerPrefixOf(originUrl);
  let path;
  // A relative server URL resolves against where the document is served: for a
  // path seller that is its prefix, for a bare origin the root (as before).
  const docBase = sellerPrefixOf(originUrl) ? `${originUrl}/` : (origin || "https://x.invalid");
  try { path = new URL(pick, docBase).pathname; } catch { return ""; }
  path = path.replace(/(?<!\/)\/+$/, "");
  return path === "/" ? "" : path;
}

/** Host identity for an OpenAPI server: case-insensitive, `www.` folded. */
function openapiHostKey(h) { return String(h || "").toLowerCase().replace(/^www\./, ""); }
/** A loopback, private-range or local-suffix host: a development server. */
function isDevServerHost(h) {
  const host = String(h || "").toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "::1" || host === "0.0.0.0"
    || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
}

/** Index rows for every listed operation of an OpenAPI or agents document,
 *  built in one synchronous run of the step generator (the crawl runs the
 *  same steps in slices and gets the same rows). */
export function normaliseOpenapiTools(openapi, originUrl) {
  const unscoped = runSteps(normaliseOpenapiToolsSteps(openapi, originUrl));
  return scopeRowsToSeller(unscoped, originUrl);
}

// The crawl's copy: the same rows, built in slices of CRAWL_SLICE_MS. A
// multi-megabyte document resolves its local refs twice per operation, and
// one such document held the loop for most of a second in one turn.
const CRAWL_SLICE_MS = 10;
async function normaliseOpenapiToolsSliced(openapi, originUrl) {
  return scopeRowsToSeller(await crawlWalkLaned("rows", { origin: originUrl, doc: "openapi-rows" }, normaliseOpenapiToolsSteps(openapi, originUrl)), originUrl);
}
// ONE LANE for the crawl's sliced work. Twenty-five crawls run at once, and a
// slice that yields with setImmediate comes back in the next loop iteration
// beside every other crawl's slice, so each iteration ran one slice per crawl
// (measured: 25 crawls at 20 ms each held one iteration for half a second).
// Through the lane an iteration runs at most one crawl slice, whichever crawl
// is next in line; the work is the same, only its spread over turns changes.
const crawlLaneQueue = [];
let crawlLanePumping = false;
// A bazaar-fallback crawl whose registry and OpenAPI rows pass this count runs
// its whole-list passes in the lane, a slice of CRAWL_SLICE_MS at a time (see
// crawlSeller); each pass is a generator that yields every FALLBACK_STEP_ROWS rows.
const FALLBACK_PASS_TURN_ROWS = 2000;
const FALLBACK_STEP_ROWS = 256;
// One line per fallback crawl whose whole-list work passed either figure (or
// whose registry listing was cut to the tool cap before the passes), naming
// the passes and no seller: see fallbackPassMeter.
const FALLBACK_PASS_LOG = { totalMs: 200, passMs: 100 };
/** Test hook: the evidence line's thresholds; returns the earlier pair. */
export function __setFallbackPassLogForTest({ totalMs, passMs } = {}) {
  const was = { ...FALLBACK_PASS_LOG };
  if (Number.isFinite(totalMs)) FALLBACK_PASS_LOG.totalMs = totalMs;
  if (Number.isFinite(passMs)) FALLBACK_PASS_LOG.passMs = passMs;
  return was;
}
const FALLBACK_PASS_NAMES = ["pick", "copy", "vouch", "stamp", "carry", "quotes"];
/** Time spent in a fallback crawl's whole-list passes: `add` books time on a
 *  named pass, `slice` records one uninterrupted stretch (the longest is what
 *  the loop waited), `line` is the log line or null under the thresholds.
 *  The line carries a short hash of the origin, never the origin. */
function fallbackPassMeter() {
  const ms = Object.fromEntries(FALLBACK_PASS_NAMES.map((n) => [n, 0]));
  let longest = 0;
  let stretches = 0;
  const stretch = (d) => { stretches++; if (d > longest) longest = d; };
  let largest = 0; // the most rows one pass was handed at once (the pick reads every listed row's description and is not counted)
  const m = {
    ms,
    add(name, d) { ms[name] += d; },
    slice: stretch,
    rows(n) { if (n > largest) largest = n; },
    get largestPass() { return largest; },
    get stretches() { return stretches; },
    /** A pass run in this turn: its time is one stretch. */
    sync(name, gen) { const t0 = performance.now(); const v = runSteps(gen); const d = performance.now() - t0; ms[name] += d; stretch(d); return v; },
    /** A pass run in the crawl lane: each slice is one stretch. */
    lane(name, gen) { return runCrawlLaneAsync(gen, CRAWL_SLICE_MS, (d) => { ms[name] += d; stretch(d); noteTurn(`crawl-fallback ${name}`, Date.now() - d, d); }); },
    line(originUrl, listed, kept, { always = false } = {}) {
      const total = FALLBACK_PASS_NAMES.reduce((sum, n) => sum + ms[n], 0);
      if (!always && total <= FALLBACK_PASS_LOG.totalMs && !FALLBACK_PASS_NAMES.some((n) => ms[n] > FALLBACK_PASS_LOG.passMs)) return null;
      const key = createHash("sha256").update(String(originUrl)).digest("hex").slice(0, 8);
      return `[x402-index] fallback passes ${listed} rows (kept ${kept}) ${key}: ${FALLBACK_PASS_NAMES.map((n) => `${n}=${Math.round(ms[n])}ms`).join(" ")} total=${Math.round(total)}ms longest=${Math.round(longest)}ms`;
    },
  };
  return m;
}
let fallbackPassObserver = null;
/** Test hook: called with ({ origin, listed, kept, largestPass, stretches, ms }) after each fallback crawl's passes. */
export function __setFallbackPassObserverForTest(fn) { fallbackPassObserver = typeof fn === "function" ? fn : null; }
function crawlLaneTurn() {
  return new Promise((resolve) => {
    crawlLaneQueue.push(resolve);
    if (!crawlLanePumping) { crawlLanePumping = true; setImmediate(crawlLanePump); }
  });
}
function crawlLanePump() {
  const next = crawlLaneQueue.shift();
  if (next) next();
  if (crawlLaneQueue.length) setImmediate(crawlLanePump);
  else crawlLanePumping = false;
}
// A fetched document is parsed in its own lane turn. Concurrent crawls'
// network reads complete together (one poll or timers phase hands every
// waiting crawl its body), and each continuation parsed its document before
// the loop moved on: twelve multi-megabyte documents parsed back to back held
// one iteration for about 100 ms. Through the lane an iteration parses one.
//
// A long document is not parsed here at all: one JSON.parse is one stretch,
// and a document of a few megabytes dense in small objects held the loop for
// over a second. It is parsed in a child process and rebuilt on this thread a
// piece per lane turn (src/crawl-parse.js); the value, and the error for a
// document that is not JSON, are the ones JSON.parse gives. When the child
// cannot do it the document is parsed here as before, and a line says so.
// A document that ended the parser, or that is too long to parse here
// (inPlaceRefusal: declined, or handed back by a parser that could not start,
// timed out, is paused or stopped; CRAWL_PARSE_WORKER=off excepted), is not
// parsed at all: this throws a KeptPrevious error, and the
// crawl that read it keeps what it held from its last read (crawlSeller; the
// registry pass, discoverOneSource), with one line naming the document by hash.
// `docRef` ({ origin, doc }) names the document in the log lines only.
async function parseInCrawlLane(text, docRef = null) {
  crawlDerivations.parses++;
  let mode = "in place", longest = 0, total = 0, pieces = 1;
  try {
    if (parsesOffLoop(text)) {
      const r = await parseOffLoop(text, { turn: crawlLaneTurn, span: (fn) => laneSpan("crawl-parse", fn) });
      if (r.ok) { mode = "in pieces"; longest = r.longestMs; total = r.totalMs; pieces = r.pieces; return r.value; }
      if (r.keep) {
        mode = "not parsed";
        console.warn(`[x402-index] crawl parse ${crawlDocLabel(docRef, text)}: not parsed, last read kept (${r.keep})`);
        throw new KeptPrevious(r.keep);
      }
      console.warn(`[x402-index] crawl parse ${crawlDocLabel(docRef, text)}: parsed on the main thread (${r.reason})`);
    } else {
      const word = inPlaceRefusal(text);
      if (word) {
        mode = "not parsed";
        console.warn(`[x402-index] crawl parse ${crawlDocLabel(docRef, text)}: not parsed, last read kept (${word})`);
        throw new KeptPrevious(word);
      }
    }
    await crawlLaneTurn();
    const t0 = performance.now();
    try { return laneSpan("crawl-parse", () => JSON.parse(text)); }
    finally { longest = total = performance.now() - t0; }
  } finally {
    if (longest >= CRAWL_TURN_LOG.turnMs) console.log(`[x402-index] crawl parse ${crawlDocLabel(docRef, text)}: ${mode} longest=${Math.round(longest)}ms total=${Math.round(total)}ms pieces=${pieces}`);
  }
}
/** A document the crawl does not parse (src/crawl-parse.js KEEP_PREVIOUS):
 *  `keptPrevious` is the reason word. Every catch between the parse and the
 *  crawl's top passes it on, as it does a LandingHeld. */
class KeptPrevious extends Error {
  constructor(word) { super(`document not parsed (${word}); the last read is kept`); this.keptPrevious = word; }
}
// One line per crawl-parse or document-walk stretch of this length or more,
// so a long turn names its document: a short hash of the origin (the key the
// fallback-pass line carries, never the origin), which document, its size class.
const CRAWL_TURN_LOG = { turnMs: 100 };
/** Test hook: the long-turn line's threshold; returns the earlier one. */
export function __setCrawlTurnLogForTest(turnMs) { const was = CRAWL_TURN_LOG.turnMs; if (Number.isFinite(turnMs)) CRAWL_TURN_LOG.turnMs = turnMs; return was; }
const DOC_SIZE_CLASSES = [[256 * 1024, "under-256KB"], [1024 * 1024, "256KB-1MB"], [4 * 1024 * 1024, "1-4MB"], [12 * 1024 * 1024, "4-12MB"], [64 * 1024 * 1024, "12-64MB"]];
function docSizeClass(text) {
  const n = typeof text === "string" ? text.length : (Number(text) || 0);
  for (const [under, name] of DOC_SIZE_CLASSES) if (n < under) return name;
  return "over-64MB";
}
function crawlDocLabel(docRef, text = docRef?.chars) {
  const key = docRef?.origin ? createHash("sha256").update(String(docRef.origin)).digest("hex").slice(0, 8) : "--------";
  // A walk over rows names its row count; only a document has a size class.
  const known = typeof text === "string" || Number(text) > 0;
  return `${key} ${docRef?.doc || "document"}${known ? ` ${docSizeClass(text)}` : ""}`;
}
// A walk over a parsed document (or the rows read from it) that runs in one
// stretch: a named span, and the long-turn line when it passes the threshold.
function crawlWalk(name, docRef, fn) {
  const t0 = performance.now();
  try { return laneSpan(`crawl-walk ${name}`, fn); }
  finally { if (crawlWalkObserver) crawlWalkObserver(name, docRef); noteCrawlWalk(name, docRef, performance.now() - t0); }
}
let crawlWalksWhole = false;
/** Test hook: run every laned walk whole in one lane turn (the unsliced control a suite compares against). */
export function __setCrawlWalksWholeForTest(on) { crawlWalksWhole = on === true; }
let crawlWalkObserver = null;
/** Test hook: called with (name, docRef) as each walk stretch ends (a laned walk: each slice). */
export function __setCrawlWalkObserverForTest(fn) { crawlWalkObserver = typeof fn === "function" ? fn : null; }
function noteCrawlWalk(name, docRef, ms) {
  if (ms >= CRAWL_TURN_LOG.turnMs) console.log(`[x402-index] crawl walk ${name} ${crawlDocLabel(docRef)}: longest=${Math.round(ms)}ms`);
}
// The slice a laned walk is cut at. A suite that counts slices sets it to 0
// (every step its own slice): at 10 ms the count depended on whether one
// document's walk happened to run past 10 ms on that machine, that run.
let crawlWalkSliceMs = CRAWL_SLICE_MS;
/** Test hook: the laned walks' slice length in ms (0 = one step per slice); returns the earlier one. */
export function __setCrawlWalkSliceForTest(ms) { const was = crawlWalkSliceMs; crawlWalkSliceMs = Number.isFinite(ms) && ms >= 0 ? ms : CRAWL_SLICE_MS; return was; }
/** The same for a walk written as steps: run in the crawl lane a slice at a
 *  time, its longest slice read against the threshold. */
async function crawlWalkLaned(name, from, gen) {
  if (crawlWalksWhole) { await crawlLaneTurn(); return crawlWalk(name, from, () => runSteps(gen)); }
  let longest = 0;
  // A slice is cut at CRAWL_SLICE_MS, but one step of the walk may run past
  // it: a long slice is recorded under the walk's name, as a span is, so the
  // [loop-lag] line names it (noteTurn keeps only stretches worth naming).
  try { return await runCrawlLaneAsync(gen, crawlWalkSliceMs, (d) => { if (d > longest) longest = d; noteTurn(`crawl-walk ${name}`, Date.now() - d, d); if (crawlWalkObserver) crawlWalkObserver(name, from); }); }
  finally { noteCrawlWalk(name, from, longest); }
}
// A crawl's synchronous stretch, timed under its name for the [loop-lag]
// line (src/active-jobs.js): a stall inside a crawl continuation named
// nothing, since only the spans and contained turns are recorded.
const laneSpan = (name, fn) => timeSpan(name, fn);
// A crawled document's hash (bodyHash) in its own lane turn, as its parse is:
// hashed in the read's continuation, every crawl whose body landed in one
// poll phase hashed its document in that one iteration. null for no body,
// with no turn taken.
// A long document is hashed a slice per lane turn (a multi-megabyte hash is
// one stretch of tens of ms), with the digest bodyHash gives: a string is cut
// only between UTF-16 code units that are not a surrogate pair, so each
// slice encodes to the bytes it holds in the whole.
const CRAWL_HASH_SLICE = 1 << 20;
async function crawlBodyHash(body) {
  if (typeof body !== "string" && !Buffer.isBuffer(body)) return null;
  await crawlLaneTurn();
  if (body.length <= CRAWL_HASH_SLICE) return laneSpan("crawl-hash", () => bodyHash(body));
  const h = createHash("sha256");
  for (let i = 0; i < body.length;) {
    let j = Math.min(body.length, i + CRAWL_HASH_SLICE);
    if (typeof body === "string" && j < body.length) { const c = body.charCodeAt(j - 1); if (c >= 0xd800 && c <= 0xdbff) j--; }
    const from = i, to = j;
    laneSpan("crawl-hash", () => h.update(typeof body === "string" ? body.slice(from, to) : body.subarray(from, to)));
    i = j;
    if (i < body.length) await crawlLaneTurn();
  }
  return h.digest("hex").slice(0, 16);
}
/** Test hook: the crawl's sliced hash of `body`. */
export function _crawlBodyHashForTest(body) { return crawlBodyHash(body); }
async function runCrawlLaneAsync(gen, sliceMs = CRAWL_SLICE_MS, onSlice = null) {
  await crawlLaneTurn();
  let from = performance.now();
  let until = from + sliceMs;
  let r = gen.next();
  while (!r.done) {
    const now = performance.now();
    if (now >= until) {
      if (onSlice) onSlice(now - from);
      await crawlLaneTurn();
      from = performance.now(); until = from + sliceMs;
    }
    r = gen.next();
  }
  if (onSlice) onSlice(performance.now() - from);
  return r.value;
}
// A registry listing longer than the per-seller tool cap, read down to the
// rows the index will keep BEFORE the whole-list passes. The cap
// (capSellerTools, applied in IndexCache.set) keeps the described rows in
// listing order, then the rest in listing order, of the rows that are left
// after the passes; no pass changes a description, and with no document to
// merge every pass treats a row on its own (the copy, the declared stamp, the
// quote carry-forward, the gone-route drop). So the rows are taken in the
// cap's order, a step of FALLBACK_STEP_ROWS at a time, each step passed and
// its survivors kept until the cap is full: the kept rows are the ones the
// cap would have kept from the whole list, and the 72,000 others are never
// copied. `fill` can be run again after rows leave the kept list (a live
// probe drops a row that answered gone); `countRest` counts the listed rows
// not taken and not marked gone, so the total reads as it did when every row
// was passed. (A row not taken is counted on its listed verb.)
function registryRowsUnderCap(rows, originUrl, prev, meter, cap = SELLER_TOOL_CAP) {
  let order = null; // row indexes in the cap's order
  let at = 0;       // rows taken so far
  let learned;      // learnedRowsOf(prev), read once
  function* fill(kept) {
    let t0 = performance.now();
    const lap = (name) => { const now = performance.now(); meter.add(name, now - t0); t0 = now; };
    if (!order) {
      order = new Int32Array(rows.length);
      let n = 0;
      for (const want of [true, false]) {
        for (let i = 0; i < rows.length; i++) {
          if (i && i % (FALLBACK_STEP_ROWS * 8) === 0) { lap("pick"); yield; t0 = performance.now(); }
          if (isDescribedTool(rows[i]) === want) order[n++] = i;
        }
      }
      learned = learnedRowsOf(prev);
      lap("pick");
    }
    while (at < order.length && kept.length < cap) {
      const take = Math.min(FALLBACK_STEP_ROWS, cap - kept.length, order.length - at);
      const step = new Array(take);
      for (let i = 0; i < take; i++) step[i] = withoutRegistryContracts(rows[order[at + i]]);
      at += take;
      meter.rows(take);
      lap("copy");
      runSteps(stampDeclaredSteps(step, []));
      lap("stamp");
      if (learned) for (const t of step) carryLearnedOnto(t, learned);
      lap("carry");
      dropGoneRoutes(step, originUrl);
      for (const t of step) kept.push(t);
      lap("pick");
      yield; t0 = performance.now();
    }
    return kept;
  }
  function* countRest() {
    let t0 = performance.now();
    if (!order) return 0;
    let n = order.length - at;
    if (goneRoutes.size) {
      const now = Date.now();
      for (let i = at; i < order.length; i++) {
        if ((i - at) % (FALLBACK_STEP_ROWS * 8) === 0 && i > at) { meter.add("pick", performance.now() - t0); yield; t0 = performance.now(); }
        const t = rows[order[i]];
        if (!t || typeof t.route !== "string") continue;
        const m = goneMark(originUrl, t.method, t.route, now);
        if ((m && (m.kind === "410" || m.kind === "miss")) || withdrawnMark(originUrl, t.route)) n--;
      }
    }
    meter.add("pick", performance.now() - t0);
    return n;
  }
  return { fill, countRest };
}
function* filterSteps(list, keep) {
  const out = [];
  for (let i = 0; i < list.length; i++) {
    if (i && i % FALLBACK_STEP_ROWS === 0) yield;
    if (keep(list[i])) out.push(list[i]);
  }
  return out;
}
// One step per operation; the document is read only, so a yield between two
// operations cannot change a row.
// HTTP verbs a path item can hold an operation under (lower case). Other
// keys of a path item (parameters, servers, summary, trace, ...) are not
// operations.
const OPENAPI_VERB_KEYS = new Set(["get", "post", "put", "patch", "delete", "options", "head"]);
function isOpenapiVerbKey(key) { return OPENAPI_VERB_KEYS.has(String(key).toLowerCase()); }
// Leading path words and file endings that never name something for sale.
const UNSOLD_PATH_WORDS = [".well-known", "health", "openapi", "llms", "sitemap", "robots", "favicon", "admin", "internal"];
const UNSOLD_PATH_ENDINGS = [".png", ".ico", ".svg", ".txt", ".xml"];
function openapiPathNeverSold(path) {
  if (typeof path !== "string") return false;
  const lower = path.toLowerCase();
  for (const ending of UNSOLD_PATH_ENDINGS) if (lower.endsWith(ending)) return true;
  if (lower.charCodeAt(0) !== 47 /* "/" */) return false;
  for (const word of UNSOLD_PATH_WORDS) if (lower.startsWith(word, 1)) return true;
  return false;
}
function* normaliseOpenapiToolsSteps(openapi, originUrl) {
  if (!openapi || typeof openapi !== "object" || !openapi.paths) return [];
  const base = openapiBasePath(openapi, originUrl);
  if (base == null) return [];
  // One answer for the whole document: if anything in it is sold, rows the
  // seller left unannotated are stamped free instead of carrying no `paid`.
  // Each of these reads every operation, so each is a step of its own.
  const documentDistinguishesPaidOperations = yield* openapiHasPaymentSignalSteps(openapi);
  yield;
  yield* logUnknownPaymentKeysSteps(openapi, originUrl);
  yield;
  const out = [];
  for (const [rawPath, methods] of Object.entries(openapi.paths)) {
    // Apply the basePath unless the document already spells it out (some specs
    // repeat the prefix in every path even though servers declares it).
    const pathStr = base && !rawPath.startsWith(base + "/") && rawPath !== base ? base + rawPath : rawPath;
    for (const [method, op] of Object.entries(methods || {})) {
      if (!isOpenapiVerbKey(method)) continue;
      if (!op || typeof op !== "object") continue;
      // Rows are for things a buyer can purchase. An operation flagged
      // `deprecated: true` is on its way out, so it is left off. So are paths
      // that serve the site rather than sell (discovery files, health, the
      // spec, robots and sitemaps, admin or internal areas) and plain files
      // (.png, .ico, .svg, .txt, .xml). A path is tested as written and again
      // under its server prefix, since a server such as /internal says the same
      // thing. The rule does not depend on whether the document is annotated.
      if (op.deprecated === true) continue;
      if (openapiPathNeverSold(rawPath) || openapiPathNeverSold(pathStr)) continue;
      // One reader for every annotation dialect (see openapiOperationPayment):
      // price, paid/free, the chains and the payTo the operation declares.
      const pay = openapiOperationPayment(op);
      // Tags as text only, as the Bazaar path keeps them: a record or list a
      // seller writes there is no tag.
      const tags = Array.isArray(op.tags) ? op.tags.filter((t) => typeof t === "string") : [];
      out.push({
        seller: originUrl,
        method: method.toUpperCase(),
        route: pathStr,
        slug: cleanListingSlug(op.operationId) || pathStr.replace(/^\//, "").replace(/\//g, "-"),
        name: firstSellerText(op.summary, op.operationId) || pathStr,
        // Capped like the Bazaar and llms.txt paths (400): the description feeds
        // the route haystack and the postings vocabulary, and an OpenAPI document
        // is the one ingest path where a seller controls a field of any length.
        description: sellerText(op.description).slice(0, 400),
        category: tags[0] || "other",
        tags,
        price: pay.price,
        // An x-price in the origin's OWN OpenAPI is the origin declaring a
        // price, so stamp the anchor here rather than only in the Bazaar merge.
        //
        // Without it the anti-ratchet correction is inert: it re-probes a route
        // whose learned price disagrees with the declaration, and with no
        // declaration there is nothing to disagree with. Measured across 41
        // indexed sellers carrying priced rows, 38 had no anchor at all - so
        // the correction built in August and again in September was dead for
        // about 93% of them, silently, because a stale price is invisible to us
        // and visible only to the seller reading their own listing. All three
        // reports of it arrived by email for exactly that reason.
        //
        // Same normalisation as the manifest path: an x-price is usually a
        // display string ("$0.032"), and a bare Number() on that yields NaN and
        // skips the stamp without a sound.
        ...(() => {
          const micro = priceToMicroUsd(pay.price);
          return micro != null && micro > 0 ? { originDeclaredPrice: microUsdToPrice(micro) } : {};
        })(),
        ...(pay.networks.length ? { networks: pay.networks } : {}),
        ...(Object.keys(pay.payToByNetwork).length ? { payToByNetwork: pay.payToByNetwork } : {}),
        // The operation's own documentation link (externalDocs.url), kept
        // only when it passes src/seller-docs-url.js; served on the exact
        // seller record alone and never fetched.
        ...sellerDocsFieldOf(op, originUrl),
        // In a document that distinguishes paid operations, an unannotated
        // sibling is free (paid:false) - the seller's own free routes list
        // rather than vanish. An explicit `x-payment-required: false` reads
        // free the same way; a priced or payment-declared op reads paid.
        ...(documentDistinguishesPaidOperations ? { paid: pay.paid ?? false } : {}),
        // What this operation's own document GUARANTEES on success. Stored as
        // a compact tuple (the public object repeats a constant source string
        // and a constant false on every one of tens of thousands of rows), and
        // omitted entirely when there is nothing to report. A parse failure
        // here must never cost the seller their listing, so it is caught per
        // operation rather than escaping into crawlSeller's manifest-only
        // handler.
        ...(() => {
          try {
            const packed = packResponseContract(responseContractOf(resolveLocalRefs(op, openapi)));
            return packed ? { responseContract: packed } : {};
          } catch { return {}; }
        })(),
        // What a buyer must SEND. Same per-operation try/catch: a parse failure
        // must cost this operation its tuple, never the seller their listing.
        ...(() => {
          try {
            const packed = packRequestContract(requestContractOf(resolveLocalRefs(op, openapi)));
            return packed ? { requestContract: packed } : {};
          } catch { return {}; }
        })(),
      });
      yield;
    }
  }
  return out;
}

// Read the catalogue a seller publishes INSIDE their own manifest.
//
// Until now /.well-known/x402 was read for identity and payment only: the tool
// list came from the seller's openapi.json plus registry rows, and a manifest
// that itself enumerated every endpoint was parsed and then thrown away. A
// seller reported being "listed thinly" (#645) while their manifest carried a
// complete 17-entry catalogue with names, prices and summaries. Sampling 44
// reachable manifest-sourced sellers found 5 advertising more entries than we
// listed - one publishing 14 while we showed 1.
//
// There is no single shape in the wild, so this is deliberately tolerant about
// FORM and strict about ATTRIBUTION. Observed dialects, all handled:
//   "tools":     [{name, endpoint, price_usd, summary}]
//   "resources": ["https://origin/api/thing"]
//   "resources": ["POST /exchange/sell-clams"]
//   "resources": [{resource|url|route|path, description, price}]
//   "endpoints": [{path, methods, name, price, description}]  // Agente Jefe shape
//
// SAME-ORIGIN ONLY, and that is the load-bearing rule. Some manifests list
// other people's origins (an aggregator pointing outward); attributing those
// to the publisher would put another seller's tools under this seller's payTo,
// which is a routing and payment error, not a cosmetic one. Those origins are
// crawled on their own account anyway. Same reasoning as the llms.txt parser:
// a thin listing is recoverable, a fabricated one is not.
//
// ALL catalogue keys are read, not just the first non-empty. Taking only
// `resources` when `endpoints` also exists (first-wins) threw away names,
// prices and descriptions on sellers that publish both — measured on
// one seller: thin "POST /v1/…" strings shadowed a rich
// endpoints[] catalogue, so the index showed payable tools with empty
// descriptions. Merge every dialect; when the same method+route appears
// twice, keep the richer row and fill blanks from the other. Path-level
// metadata from a rich object also enriches sibling methods on that path
// (GET+POST strings + one priced endpoint object → both methods priced).
const MANIFEST_NON_TOOL_PATH =
  /^\/(\.well-known|health|openapi|llms|sitemap|robots|favicon|admin|internal)|\.(png|ico|svg|txt|xml)$/i;
const MANIFEST_HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]);

// Marks a manifest row whose ref was written host-relative (no scheme or host).
const MANIFEST_HOST_RELATIVE = Symbol("manifestHostRelativeRef");

function manifestToolRichness(t) {
  if (!t) return 0;
  const named = t.name && t.name !== t.route && !String(t.name).startsWith("/");
  return (t.price ? 4 : 0) + (t.description ? 2 : 0) + (named ? 2 : 0) + (t.method ? 1 : 0);
}

function mergeManifestToolRows(a, b) {
  if (!a) return b;
  if (!b) return a;
  const prefer = manifestToolRichness(a) >= manifestToolRichness(b) ? a : b;
  const other = prefer === a ? b : a;
  const named = (n, route) => n && n !== route && !String(n).startsWith("/");
  const merged = {
    ...prefer,
    ...(requestContractStrength(other.requestContract) > requestContractStrength(prefer.requestContract) ? { requestContract: other.requestContract } : {}),
    name: named(prefer.name, prefer.route) ? prefer.name : (named(other.name, other.route) ? other.name : prefer.name),
    description: prefer.description || other.description || "",
    price: prefer.price || other.price || null,
    slug: (prefer.slug && prefer.slug !== prefer.route) ? prefer.slug : (other.slug || prefer.slug),
    method: prefer.method || other.method,
    // Payment terms play no part in richness, so the richer row can be the
    // one without them; each term the winner lacks comes from the other row.
    ...paymentTermsLackedBy(prefer, other),
    ...(a[MANIFEST_HOST_RELATIVE] || b[MANIFEST_HOST_RELATIVE] ? { [MANIFEST_HOST_RELATIVE]: true } : {}),
  };
  // Per request only while no entry on the key names a price.
  if (isPricedPerRequest(prefer) || isPricedPerRequest(other)) {
    if (merged.price) delete merged.pricing; else merged.pricing = PRICING_PER_REQUEST;
  }
  return merged;
}

// Each payment term of a manifest row, with what counts as having it.
const hasItems = (v) => Array.isArray(v) && v.length > 0;
const hasKeys = (v) => v !== null && typeof v === "object" && Object.keys(v).length > 0;
const MANIFEST_PAYMENT_TERMS = [
  ["networks", hasItems],
  ["payToByNetwork", hasKeys],
  ["stellarPayTo", Boolean],
  ["algorandPayTo", Boolean],
  ["evmDomainByNetwork", Boolean],
];
/** The terms `winner` does not have and `donor` does, taken by reference. */
function paymentTermsLackedBy(winner, donor) {
  const borrowed = {};
  for (const [term, present] of MANIFEST_PAYMENT_TERMS) {
    if (!present(winner[term]) && present(donor[term])) borrowed[term] = donor[term];
  }
  return borrowed;
}

// The fields whose text type marks the x402 accept shape.
const ACCEPT_SHAPE_TEXT_FIELDS = ["network", "asset", "scheme", "payTo", "maxAmountRequired"];
/** Is this manifest entry (or price object) written as an x402 accept? If so
 *  its `amount` / `maxAmountRequired` count base units of the asset, priced
 *  by the accepts reader, and are never read as dollars. A bare `amount`
 *  with nothing of the accept shape around it still means dollars. */
function acceptShaped(raw) {
  if (raw === null || typeof raw !== "object") return false;
  if (Array.isArray(raw.accepts)) return true;
  for (let i = 0; i < ACCEPT_SHAPE_TEXT_FIELDS.length; i++) {
    if (typeof raw[ACCEPT_SHAPE_TEXT_FIELDS[i]] === "string") return true;
  }
  return false;
}

/** An explicit DOLLAR label (`display`, `amountLabel`) the seller wrote for
 *  humans: preferred over any figure we would have to convert. Taken only when
 *  it reads as one dollar amount ("$0.003", "0.003 USDC"), never a sentence. */
function dollarLabelOf(obj) {
  for (const v of [obj?.display, obj?.amountLabel]) {
    if ((typeof v === "string" || typeof v === "number") && priceToMicroUsd(v) != null) return v;
  }
  return null;
}

/** A row whose only figure is an `amount` with no payment context of its own
 *  and no dollar field beside it. */
function bareAmountEntry(raw) {
  return !!raw && typeof raw === "object" && raw.amount != null
    && raw.price_usd == null && raw.priceUsd == null && raw.price == null
    && raw.unit == null && raw.currency == null
    && !acceptShaped(raw) && !atomicContext(raw) && dollarLabelOf(raw) == null;
}

/** A whole `amount` is read as base units only where the dollar reading is
 *  not a per-call price ($1,000 or more) and the base-unit reading is one (at
 *  least $0.000001); a small whole figure such as 1 or 5 stays dollars. */
const BARE_AMOUNT_DOLLAR_CEILING = 1000;
function baseUnitReading(ctx, amount) {
  const text = String(amount).trim();
  if (!/^\d+$/.test(text) || Number(text) < BARE_AMOUNT_DOLLAR_CEILING) return null;
  const usd = atomicAmountToDollars(ctx, text);
  return typeof usd === "number" && usd >= 0.000001 ? usd : null;
}

function parseManifestPrice(raw) {
  let p = raw?.price_usd ?? raw?.priceUsd ?? raw?.price ?? null;
  // An entry whose own amount sits beside payment context: a label first,
  // else base units. Accept-shaped entries keep their old rule (the accepts
  // reader prices them); MPP-shaped ones (currency + method/intent) had none.
  if (p == null && raw?.amount != null && !acceptShaped(raw)) {
    p = atomicContext(raw) ? (dollarLabelOf(raw) ?? atomicAmountToDollars(raw, raw.amount)) : raw.amount;
  }
  // A `price` that is an OBJECT is a richer, entirely legitimate manifest shape:
  // the seller carries scheme/network/asset/payTo per resource and puts the
  // figure inside it. We only read scalars, so such a manifest normalised to
  // price: null - which costs a live-402 probe to learn what the origin already
  // said, and, worse, never stamps `originDeclaredPrice`. That stamp is the
  // anchor the 2026-08-29 anti-ratchet fix hangs on: without it a learned quote
  // for that seller can only age out on the 7-day clock instead of being
  // corrected against the origin's own current declaration. Found reviewing a
  // seed PR whose manifest used `price: { amountUsd: "0.01", ... }`.
  // The Array check is a BELT, not load-bearing: an array carries none of the
  // keys below, so descending into one already yields null. Kept so the intent
  // survives a future edit to that key list, and noted because no mutation can
  // kill it - the test asserts the OUTCOME (an array declares nothing) instead.
  if (p && typeof p === "object" && !Array.isArray(p)) {
    const o = p;
    p = o.amountUsd ?? o.priceUsd ?? o.price_usd ?? dollarLabelOf(o) ?? null;
    if (p == null) {
      const fig = o.amount ?? o.value;
      if (fig != null) p = atomicContext(o) ? atomicAmountToDollars(o, fig) : fig;
    }
  }
  return listingPriceText(p);
}
/** A listing's price as we serve it: a figure we parsed, "$<decimal>". A
 *  number, or a string that is a price whole ("$0.01", "0.01", "0.01 USD");
 *  anything else (a sentence that begins with a figure) is no price, null. */
const PRICE_TEXT = /^\$?(\d{1,12}(?:\.\d{1,18})?)(?: ?usdc?)?$/i;
/** A served price: a finite number as it is, else listingPriceText. */
export const servedListingPrice = (p) => (typeof p === "number" ? (Number.isFinite(p) ? p : null) : listingPriceText(p));
export function listingPriceText(p) {
  if (typeof p === "number") return Number.isFinite(p) && p >= 0 ? `$${p}` : null;
  if (typeof p !== "string" || p.length > 64) return null;
  const m = PRICE_TEXT.exec(p.trim().replace(/^\$ +/, "$"));
  return m ? `$${m[1]}` : null;
}

/**
 * Read an x402 v2 SINGLE-RESOURCE manifest: a top-level `resource` plus
 * `accepts`, and no catalogue array at all.
 *
 * This is the spec's own 402 response body served as the manifest, which is a
 * natural reading of x402 and not an odd one - but every catalogue reader here
 * looks for an ARRAY (tools/resources/endpoints/services), so a manifest whose
 * `resource` is a single object fell through all of them and we read the
 * seller's payment terms not at all. Found live 2026-08-24 on a seller who had
 * asked to be listed (#907): we listed them from their OpenAPI with 7 tools and
 * `network: null`, so they appeared on the marketplace but the router could
 * never chain-match them - listed and unroutable, which is worse than absent
 * because it looks like it worked.
 *
 * `resource` is accepted as a bare URL string or as the spec's object form.
 * Everything else - the price, the chains, the payTo per chain - is derived by
 * the same `accepts` reader the Bazaar path uses, so a manifest and a Bazaar
 * row describing one endpoint cannot disagree about what it costs.
 */
export function singleResourceManifestTool(manifest, originUrl) {
  const r = manifest?.resource;
  const url = typeof r === "string" ? r : (typeof r?.url === "string" ? r.url : null);
  if (!url) return null;
  if (!Array.isArray(manifest?.accepts) || !manifest.accepts.length) return null;
  const meta = (r && typeof r === "object") ? r : {};
  const toolOf = (accepts) => bazaarItemToTool({
    resource: url,
    accepts,
    serviceName: meta.serviceName || manifest.serviceName || "",
    description: meta.description || manifest.description || "",
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    method: meta.method || manifest.method,
  }, originUrl);
  let tool = toolOf(manifest.accepts);
  if (!tool) return null;
  // Second pass (see widePriceView): only when the accepts gave no price.
  if (tool.price == null) {
    const wide = widePriceView({ accepts: manifest.accepts }).accepts;
    const again = wide !== manifest.accepts ? toolOf(wide) : null;
    if (again && again.price != null) tool = again;
  }
  // Provenance is the seller's own manifest, not a registry that observed them.
  return { ...tool, provenance: "manifest" };
}

// The chain a payment-bearing object names flat. `network` decides when it
// is present: a non-empty string is the chain, and any other value (a number,
// an object) names none, so a `chain` beside it is not read. Only an absent
// or empty `network` leaves the decision to `chain`.
function flatChainOf(obj) {
  const network = obj.network;
  if (typeof network === "string" && network !== "") return network;
  if (network !== undefined && network !== null && network !== "") return null;
  return typeof obj.chain === "string" && obj.chain !== "" ? obj.chain : null;
}
// The first of `keys` whose value on `obj` is truthy, else undefined.
function firstTruthyField(obj, keys) {
  for (const key of keys) if (obj[key]) return obj[key];
  return undefined;
}
// `a` unless it is null or undefined, then `b`.
const presentOr = (a, b) => (a === null || a === undefined ? b : a);
const ENTRY_ASSET_FIELDS = ["asset", "asset_address", "assetAddress"];
const ENTRY_PAYTO_FIELDS = ["payTo", "pay_to"];
/** The payment terms one catalogue entry declares, as an accepts list. In
 *  order: its own non-empty `accepts`; its `payment` block; one accept built
 *  from chain fields written flat on the entry; otherwise `fallback` (the
 *  manifest-wide terms), which is also the answer for a non-object entry. */
function catalogueEntryAccepts(raw, fallback) {
  if (raw === null || typeof raw !== "object") return fallback;
  const own = raw.accepts;
  if (Array.isArray(own) && own.length > 0) return own;
  const block = entryPaymentBlockAccepts(raw.payment);
  if (block.length > 0) return block;
  const network = flatChainOf(raw);
  if (network === null) return fallback;
  const accept = {
    scheme: raw.scheme || "exact",
    network,
    asset: firstTruthyField(raw, ENTRY_ASSET_FIELDS),
    payTo: firstTruthyField(raw, ENTRY_PAYTO_FIELDS),
    amount: presentOr(raw.amount, raw.maxAmountRequired),
    maxAmountRequired: presentOr(raw.maxAmountRequired, raw.amount),
    maxTimeoutSeconds: raw.maxTimeoutSeconds,
    extra: raw.extra,
  };
  return [accept];
}

/** The accepts a catalogue entry's own `payment` block declares: its accepts
 *  array, else one accept per network it names (`network`, `chain`, or a
 *  `networks` list), each with the block's asset and, where its shape fits the
 *  network, its payTo. Empty when the block names no chain. */
function entryPaymentBlockAccepts(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return [];
  if (Array.isArray(p.accepts) && p.accepts.length) return p.accepts;
  const nets = [...new Set(
    [p.network, p.chain, ...(Array.isArray(p.networks) ? p.networks : [])]
      .filter((v) => typeof v === "string" && v.trim() && v.length <= NETWORK_VALUE_MAX)
      .map((v) => normalizeNetwork(v.trim())),
  )].slice(0, 16);
  if (!nets.length) return [];
  const payTo = typeof p.payTo === "string" ? p.payTo.trim() : (typeof p.pay_to === "string" ? p.pay_to.trim() : "");
  const asset = [p.asset, p.asset_address, p.assetAddress].find((v) => typeof v === "string" && v.trim()) || undefined;
  return nets.map((network) => ({
    scheme: typeof p.scheme === "string" && p.scheme ? p.scheme : "exact",
    network,
    ...(asset ? { asset } : {}),
    ...(payToFitsNetwork(network, payTo) ? { payTo } : {}),
    ...(p.amount != null || p.maxAmountRequired != null ? { amount: p.amount ?? p.maxAmountRequired, maxAmountRequired: p.maxAmountRequired ?? p.amount } : {}),
    ...(p.maxTimeoutSeconds != null ? { maxTimeoutSeconds: p.maxTimeoutSeconds } : {}),
    ...(p.extra && typeof p.extra === "object" ? { extra: p.extra } : {}),
  }));
}

/**
 * A top-level `paths` object read as a catalogue: path -> entry carrying
 * `methods`, `resource` and a `payment` block. An OpenAPI document served as a
 * manifest also has `paths`, keyed by verb; those path items (and any document
 * that names itself `openapi`/`swagger`) are left to the OpenAPI reader, and an
 * entry that carries none of the x402 entry fields is not read.
 */
// Verb keys and $ref mark an OpenAPI path item; `parameters` and `servers` are
// shared with x402 entries that describe their own query, so they do not.
const OPENAPI_PATH_ITEM_KEYS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace", "$ref"]);
// The entries read from each of a manifest's catalogues; a longer catalogue is
// read in part (and a manifest read in part withdraws nothing).
const MANIFEST_CATALOGUE_READ_MAX = 1000;
const MANIFEST_CATALOGUE_KEYS = ["tools", "resources", "endpoints", "services", "items", "resourceCatalog"];
function manifestPathsCatalogue(manifest) {
  const p = manifest?.paths;
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  if (manifest.openapi != null || manifest.swagger != null) return null;
  const out = [];
  for (const [path, e] of Object.entries(p).slice(0, MANIFEST_CATALOGUE_READ_MAX)) {
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    if (Object.keys(e).some((k) => OPENAPI_PATH_ITEM_KEYS.has(k.toLowerCase()))) continue;
    const x402Entry = (e.payment && typeof e.payment === "object") || resourceUrlText(e.resource) !== ""
      || Array.isArray(e.methods) || typeof e.method === "string" || Array.isArray(e.accepts) || e.price != null;
    if (!x402Entry) continue;
    out.push({ ...e, path: typeof e.path === "string" && e.path ? e.path : path });
  }
  return out.length ? out : null;
}

/** Does this address have the shape of a wallet on this network's family?
 *  A service-wide block names ONE payTo beside a LIST of networks, and an EVM
 *  address paired with a Solana network (or the reverse) is not a wallet
 *  anyone can be paid at there. A family we do not recognise is not refused:
 *  every consumer validates the shape again before any RPC call. */
function payToFitsNetwork(network, addr) {
  if (typeof addr !== "string" || !addr.trim()) return false;
  const n = String(network || "").toLowerCase();
  if (n.startsWith("eip155:")) return HEX_ADDRESS.test(addr);
  if (n.startsWith("solana")) return solanaAddressOk(addr);
  if (n.startsWith("stellar")) return stellarAddressOk(addr);
  if (n.startsWith("algorand")) return algorandAddressOk(addr);
  return true;
}

/**
 * The `payment.x402` shape: `{ networks: ["base"], primaryNetwork, payTo,
 * currency }` - one wallet for the whole service, declared once, beside a
 * catalogue whose `resources` are bare URL strings that carry no payment
 * terms at all. It was read for the seller's display network and nothing
 * else, so the payTo it declares never reached a row: live 2026-09-22, a
 * seller whose every resource is a bare string sat in the index with an
 * empty payToByNetwork, invisible to the Base scan (allPayToOrigins) and so
 * unable to clear the settlement floor however many outside buyers paid it.
 * One accept per declared network, shorthand normalised ("base" ->
 * eip155:8453), the payTo attached only where its shape fits the network.
 * The same block at the top level of `payment` (no `x402` key) is read too.
 */
function manifestX402BlockAccepts(p) {
  const x = (p.x402 && typeof p.x402 === "object" && !Array.isArray(p.x402)) ? p.x402
    : (Array.isArray(p.networks) ? p : null);
  if (!x) return [];
  const payTo = typeof x.payTo === "string" ? x.payTo.trim() : (typeof x.pay_to === "string" ? x.pay_to.trim() : "");
  const nets = [...new Set(
    [...(Array.isArray(x.networks) ? x.networks : []), x.network, x.primaryNetwork]
      .filter((v) => typeof v === "string" && v.trim() && v.length <= NETWORK_VALUE_MAX)
      .map((v) => normalizeNetwork(v.trim())),
  )].slice(0, 16);
  return nets.map((network) => ({
    scheme: typeof x.scheme === "string" ? x.scheme : "exact",
    network,
    ...(payToFitsNetwork(network, payTo) ? { payTo } : {}),
  }));
}

// A 0x-prefixed 40-hex-digit address, either case in prefix and digits.
const HEX_ADDRESS = /^0x[0-9a-f]{40}$/i;
// The block prefers a contract address over a ticker for the asset.
const BLOCK_ASSET_FIELDS = ["asset_address", "assetAddress", "asset"];
const BLOCK_PAYTO_FIELDS = ["pay_to", "payTo"];
/** A manifest's one `payment` block for the whole service, as accepts: the
 *  terms every catalogue row that names none of its own inherits. A block
 *  naming no chain flat is read as the `x402` sub-block shape. */
function manifestPaymentAccepts(manifest) {
  const block = manifest?.payment;
  if (block === null || typeof block !== "object") return [];
  const network = flatChainOf(block);
  if (network === null) return manifestX402BlockAccepts(block);
  // A ticker ("USDC") in `asset` still gives the EIP-712 reader a name.
  let extra = block.extra || undefined;
  if (!extra && typeof block.asset === "string" && !HEX_ADDRESS.test(block.asset)) extra = { name: block.asset };
  return [{
    scheme: block.scheme || "exact",
    network,
    asset: firstTruthyField(block, BLOCK_ASSET_FIELDS),
    payTo: firstTruthyField(block, BLOCK_PAYTO_FIELDS),
    amount: presentOr(block.amount, block.maxAmountRequired),
    maxTimeoutSeconds: block.maxTimeoutSeconds,
    extra,
  }];
}
export function normaliseManifestTools(manifest, originUrl, { examples = null } = {}) {
  // `examples` (a Map, crawl-local) collects each entry's published example
  // request for the unpaid quote probe and nothing else; see
  // src/probe-example.js. The rows returned never carry it.
  const exampleOf = examples instanceof Map ? new WeakMap() : null;
  const rows = normaliseManifestToolsUnscoped(manifest, originUrl, exampleOf);
  // A path seller's manifest that declares its own origin WITH the prefix
  // writes its routes relative to that origin ("/v1/reconcile" under
  // ".../functions/v1/api"); read host-absolute they fall outside the prefix
  // and every row is dropped. Such routes are re-anchored under the prefix.
  const prefix = sellerPrefixOf(originUrl);
  // Only a ref WRITTEN host-relative ("/v1/x") is re-anchored: an absolute URL
  // that names another path on the host is outside the seller and stays out.
  if (prefix && Array.isArray(rows) && manifestDeclaresPrefixedOrigin(manifest, originUrl)) {
    for (const r of rows) {
      if (r && r[MANIFEST_HOST_RELATIVE] && typeof r.route === "string" && r.route.startsWith("/") && r.route !== prefix && !r.route.startsWith(`${prefix}/`) && !r.route.startsWith(`${prefix}?`)) r.route = `${prefix}${r.route}`;
    }
  }
  if (exampleOf && Array.isArray(rows)) {
    for (const r of rows) {
      const ex = r && exampleOf.get(r);
      if (!ex) continue;
      const route = r[SCOPED_ROW] ? r.route : scopeRouteToSeller(originUrl, r.route);
      if (route != null) noteProbeExample(examples, r.methodInferred ? null : r.method, route, ex);
    }
  }
  return scopeRowsToSeller(rows, originUrl);
}

/** The example requests a seller's OpenAPI publishes (a POST operation's body,
 *  a GET operation's query parameters), into the crawl-local `examples` Map,
 *  keyed by verb and the route the OpenAPI reader gives the operation. For the
 *  unpaid quote and paywall probes only (see src/probe-example.js); never put
 *  on a row. */
export function openapiProbeExamples(openapi, originUrl, examples) { return runSteps(openapiProbeExamplesSteps(openapi, originUrl, examples)); }
/** The same walk as steps (a yield every WALK_STEP_PATHS paths), for the crawl
 *  lane: the paths are read in the document's order, as Object.entries reads them. */
const WALK_STEP_PATHS = 256;
function* openapiProbeExamplesSteps(openapi, originUrl, examples) {
  if (!(examples instanceof Map) || !openapi || typeof openapi !== "object" || !openapi.paths || typeof openapi.paths !== "object") return examples;
  const base = openapiBasePath(openapi, originUrl);
  if (base == null) return examples;
  const paths = openapi.paths, names = Object.keys(paths);
  for (let at = 0; at < names.length; at++) {
    if (at && at % WALK_STEP_PATHS === 0) yield;
    const rawPath = names[at], methods = paths[rawPath];
    if (examples.size >= MAX_PROBE_EXAMPLES) break;
    if (!methods || typeof methods !== "object") continue;
    // A POST's example body; a GET's example query, from its parameters.
    const post = Object.hasOwn(methods, "post") ? openapiOperationExample(methods.post, openapi) : null;
    const get = Object.hasOwn(methods, "get") ? openapiQueryExample(methods.get, methods, openapi) : null;
    if (!post && !get) continue;
    const pathStr = base && !rawPath.startsWith(base + "/") && rawPath !== base ? base + rawPath : rawPath;
    const route = scopeRouteToSeller(originUrl, pathStr);
    if (route == null) continue;
    if (post) noteProbeExample(examples, "POST", route, post);
    if (get) noteProbeExample(examples, "GET", route, get);
  }
  return examples;
}
function manifestDeclaresPrefixedOrigin(manifest, originUrl) {
  const declared = typeof manifest?.origin === "string" ? manifest.origin : "";
  if (!declared) return false;
  try {
    const a = new URL(declared), b = new URL(originUrl);
    return a.host === b.host && a.pathname.replace(/(?<!\/)\/+$/, "") === b.pathname.replace(/(?<!\/)\/+$/, "");
  } catch { return false; }
}
function normaliseManifestToolsUnscoped(manifest, originUrl, exampleOf = null) {
  // The first pass is the whole reading as it has always been: every entry,
  // the merge of entries on one route, the path-level fill from a sibling and
  // the service-wide block. Only a ROW that whole pass leaves unpriced takes a
  // price from the second, which reads the snake_case price keys too (see
  // widePriceView); the second pass runs only when some unpriced entry or the
  // service-wide block carries such a key.
  const seen = { snakeKeys: false };
  const rows = manifestRowsPass(manifest, originUrl, exampleOf, false, seen);
  if (!seen.snakeKeys || !rows.some((t) => t.price == null)) return rows;
  const wideByKey = new Map();
  for (const w of manifestRowsPass(manifest, originUrl, null, true, seen)) if (w.price != null) wideByKey.set(`${w.method} ${w.route}`, w);
  for (const t of rows) {
    if (t.price != null) continue;
    const w = wideByKey.get(`${t.method} ${t.route}`);
    if (!w) continue;
    t.price = w.price;
    if (isPricedPerRequest(t)) delete t.pricing;
    if (w.originDeclaredPrice != null && !isPricedAboveZero(t.originDeclaredPrice)) t.originDeclaredPrice = w.originDeclaredPrice;
  }
  return rows;
}
/** The payment reading for one catalogue entry, or null when it carries no
 *  terms at all. A bare string entry has only the service-wide terms to
 *  inherit; an object entry is read through catalogueEntryAccepts, which
 *  prefers its own terms and falls back to the service-wide ones. */
function entryPaymentReading(raw, serviceAccepts) {
  const accepts = typeof raw === "string" ? serviceAccepts : catalogueEntryAccepts(raw, serviceAccepts);
  if (!Array.isArray(accepts) || accepts.length === 0) return null;
  return paymentFieldsFromAccepts(accepts);
}
/** A row's price text: the seller's own written price when there is one (its
 *  wording, and the origin-declared stamp is made from it), else the accepts'
 *  dollar figure as "$" plus the number's default text, else null. */
function manifestRowPrice(writtenPrice, pay) {
  if (writtenPrice !== null && writtenPrice !== undefined) return writtenPrice;
  if (pay === null || pay.price === null || pay.price === undefined) return null;
  return `$${pay.price}`;
}
/** Priced per request: the seller quotes each request in its own 402 and
 *  says so in its manifest. The rule (PRICING_PER_REQUEST): a catalogue entry
 *  whose own `accepts` is an explicitly empty array and which names no price
 *  anywhere else in the entry (a price field, an amount, or a `payment`
 *  block's price or accepts). The caller also requires the row to read no
 *  price from the manifest's service-wide terms. Such a row's `price` is the
 *  latest live quote, never a fixed figure; dispatch and payment are as
 *  before (the router pays what each request's own 402 names). */
export const PRICING_PER_REQUEST = "per-request";
const namesPrice = (o) => priceToMicroUsd(parseManifestPrice(o)) != null || priceToMicroUsd(parseManifestPrice(widePriceView(o))) != null
  || o.amount != null || o.maxAmountRequired != null;
export function entryDeclaresPerRequest(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  if (!Array.isArray(raw.accepts) || raw.accepts.length !== 0) return false;
  if (namesPrice(raw)) return false;
  const p = raw.payment;
  if (p && typeof p === "object" && !Array.isArray(p) && (namesPrice(p) || (Array.isArray(p.accepts) && p.accepts.length > 0))) return false;
  return true;
}
const isPricedPerRequest = (t) => t?.pricing === PRICING_PER_REQUEST;
// A name that says something: not empty, not the path, not path-like.
const tellingName = (n, path) => Boolean(n) && n !== path && !String(n).startsWith("/");
const carriesChains = (pay) => Boolean(pay) && Array.isArray(pay.networks) && pay.networks.length > 0;
/** The per-path record after one more entry on `path`: each field keeps the
 *  better of what this entry says and what earlier entries said. */
function pathRecordWith(earlier, entry, path) {
  let name = entry.name || "";
  if (!tellingName(entry.name, path)) {
    if (earlier && tellingName(earlier.name, path)) name = earlier.name;
    else name = earlier?.name || entry.name || "";
  }
  let slug = entry.slug;
  if (!slug || slug === path) slug = earlier?.slug || entry.slug || "";
  return {
    name,
    description: entry.description || earlier?.description || "",
    price: entry.price || earlier?.price || null,
    // The verbs the kept price was written for (null: the entry named none).
    priceMethods: entry.price ? (entry.priceMethods || null) : (earlier?.price ? (earlier.priceMethods || null) : null),
    slug,
    pay: carriesChains(entry.pay) ? entry.pay : (earlier?.pay || null),
  };
}
/** May row `t` take the path's kept price? Not when the price was written
 *  for verbs that do not include the row's own named verb, and never onto a
 *  row the seller marks free (`paid: false`). */
function pathPriceFitsRow(meta, t) {
  if (t?.paid === false) return false;
  if (!meta?.priceMethods || t?.methodInferred) return true;
  return meta.priceMethods.has(String(t.method || "GET").toUpperCase());
}
const filledObject = (v) => Boolean(v) && Object.keys(v).length > 0;
/** One path, one set of payment terms: a row that names no chain takes the
 *  path's terms (each payee field only where the row has none). A row that
 *  already names a chain keeps its own. */
function adoptPathPayment(row, pathPay) {
  if (Array.isArray(row.networks) && row.networks.length > 0) return;
  if (!carriesChains(pathPay)) return;
  row.networks = pathPay.networks;
  if (!filledObject(row.payToByNetwork) && filledObject(pathPay.payToByNetwork)) row.payToByNetwork = pathPay.payToByNetwork;
  for (const field of ["stellarPayTo", "algorandPayTo", "evmDomainByNetwork"]) {
    if (!row[field] && pathPay[field]) row[field] = pathPay[field];
  }
}
/** An entry that declares its resource as an object (`{ url }`) beside its own
 *  `path` names the route by the path: the URL is the resource instance, and
 *  its query (a quantity, an example parameter) is not part of the route. Only
 *  when both name the same path on the same host; otherwise `ref` stands. */
function declaredPathOverResourceUrl(raw, ref, origin) {
  if (!raw.resource || typeof raw.resource !== "object" || ref !== resourceUrlText(raw.resource)) return ref;
  const path = sellerText(raw.path).trim();
  if (!path.startsWith("/") || path.startsWith("//") || /[?#]/.test(path)) return ref;
  try {
    const a = new URL(ref, origin), b = new URL(path, origin);
    return a.host === b.host && a.pathname === b.pathname ? path : ref;
  } catch { return ref; }
}
function manifestRowsPass(manifest, originUrl, exampleOf, wideKeys, seen) {
  if (!manifest || typeof manifest !== "object") return [];
  let origin;
  // Relative entries resolve against where the manifest is served: a path
  // seller's prefix, or the root of a bare origin.
  try { origin = new URL(sellerPrefixOf(originUrl) ? `${originUrl}/` : originUrl); } catch { return []; }
  // `resourceCatalog` is the same dialect one key over: one seller publishes
  // `resources` as bare URL strings (no price anywhere) and the real rows,
  // with prices, in `resourceCatalog`. Reading only the canonical array left
  // both of their rows unpriced and unanchored, which is how a $0.032 route
  // sat in the index at $0.002 across two re-registrations. Rows merge by
  // route, and a price already taken from an earlier catalogue wins, so this
  // can only FILL a gap and never overwrite what the canonical array declared.
  // `items` is the discovery-listing shape ({ x402Version, items: [{ resource,
  // accepts }] }), which a seller may serve as their own manifest; its rows
  // are read the same way as any other catalogue's.
  const catalogues = MANIFEST_CATALOGUE_KEYS
    .map((k) => manifest[k])
    .filter((v) => Array.isArray(v) && v.length);
  const pathsCatalogue = manifestPathsCatalogue(manifest);
  if (pathsCatalogue) catalogues.push(pathsCatalogue);
  if (!catalogues.length) {
    const single = singleResourceManifestTool(manifest, originUrl);
    return single ? [single] : [];
  }

  const byKey = new Map();
  const metaByPath = new Map();
  // Probe examples by row key, only when the caller collects them.
  const exampleByKey = exampleOf ? new Map() : null;
  const manifestAccepts = manifestPaymentAccepts(manifest);
  const widePayment = widePriceView(manifest.payment);
  const manifestAcceptsWide = widePayment !== manifest.payment ? manifestPaymentAccepts({ payment: widePayment }) : manifestAccepts;
  // A catalogue row that carries only a bare `amount` under a manifest whose
  // own accepts name an asset by identifier is quoting that accept's base
  // units, as the x402 field means; read alone it is a dollar figure a million
  // times too large.
  const manifestAtomic = [...(Array.isArray(manifest.accepts) ? manifest.accepts : []), ...manifestAccepts]
    .find((a) => atomicContext(a) && tokenDecimalsOf(a) != null) || null;
  // metaByPath (above) gathers, per URL path, what every entry on that path
  // said (see pathRecordWith), so a thin sibling method can borrow it.

  for (const list of catalogues) {
    for (const raw of list.slice(0, MANIFEST_CATALOGUE_READ_MAX)) {
      let ref = "", name = "", description = "", price = null, inputSchema = null;
      const methodList = [];
      let pay = entryPaymentReading(raw, manifestAccepts);
      if (typeof raw === "string") {
        ref = raw.trim();
      } else if (raw && typeof raw === "object") {
        // Text only: an x402 v2 `resource` object gives its `url`, and a
        // field that is not text is skipped, never coerced (String() on an
        // object reads "[object Object]", which then parsed as a route).
        ref = firstSellerText(raw.endpoint, resourceUrlText(raw.resource), raw.url, raw.route, raw.path);
        ref = declaredPathOverResourceUrl(raw, ref, origin);
        name = firstSellerText(raw.name, raw.title, raw.operationId);
        description = firstSellerText(raw.summary, raw.description);
        price = parseManifestPrice(raw);
        if (manifestAtomic && bareAmountEntry(raw)) {
          const usd = baseUnitReading(manifestAtomic, raw.amount);
          if (usd != null) price = `$${usd}`;
        }
        // The input schema a seller declares beside the route (issue #1503).
        inputSchema = raw.input_schema && typeof raw.input_schema === "object" ? raw.input_schema
          : (raw.inputSchema && typeof raw.inputSchema === "object" ? raw.inputSchema : null);
        if (raw.method && MANIFEST_HTTP_METHODS.has(String(raw.method).toUpperCase())) {
          methodList.push(String(raw.method).toUpperCase());
        } else if (Array.isArray(raw.methods)) {
          for (const m of raw.methods) {
            if (MANIFEST_HTTP_METHODS.has(String(m).toUpperCase())) methodList.push(String(m).toUpperCase());
          }
        }
      }
      // An entry with no price yet: note a snake_case key it (or the
      // service-wide block) carries, and read it only in the second pass.
      if (price == null && !(pay && pay.price != null)) {
        const wide = typeof raw === "string" ? raw : widePriceView(raw);
        if (wide !== raw || manifestAcceptsWide !== manifestAccepts) seen.snakeKeys = true;
        if (wideKeys && (wide !== raw || manifestAcceptsWide !== manifestAccepts)) {
          const wideAccepts = typeof wide === "string" ? manifestAcceptsWide : catalogueEntryAccepts(wide, manifestAcceptsWide);
          const widePay = wideAccepts.length ? paymentFieldsFromAccepts(wideAccepts) : null;
          let widePrice = wide !== raw ? parseManifestPrice(wide) : null;
          if (wide !== raw && manifestAtomic && bareAmountEntry(wide)) {
            const usd = baseUnitReading(manifestAtomic, wide.amount);
            if (usd != null) widePrice = `$${usd}`;
          }
          if (widePrice != null || (widePay && widePay.price != null)) { price = widePrice; pay = widePay; }
        }
      }
      if (!ref) continue;
      // The entry's example per verb (a GET's query, a POST's body), read once each.
      // An example written as the whole request is read only when it names
      // this entry's own path on this host (requestEnvelopePart).
      const exampleMemo = new Map();
      let examplePath = null;
      const exampleFor = (m) => {
        if (!exampleByKey || !raw || typeof raw !== "object") return null;
        if (!exampleMemo.has(m)) exampleMemo.set(m, manifestEntryExample(raw, m || null, { path: examplePath, origin: origin.origin }));
        return exampleMemo.get(m);
      };
      // "POST /exchange/sell-clams" — a verb glued to a path.
      const verb = /^([A-Za-z]+)\s+(\/.*)$/.exec(ref);
      if (verb && MANIFEST_HTTP_METHODS.has(verb[1].toUpperCase())) {
        if (!methodList.length) methodList.push(verb[1].toUpperCase());
        ref = verb[2];
      }
      let u;
      try { u = new URL(ref, origin); } catch { continue; }
      if (u.host.toLowerCase() !== origin.host.toLowerCase()) continue;
      if (!u.pathname || u.pathname === "/" || MANIFEST_NON_TOOL_PATH.test(u.pathname)) continue;
      // new URL() escapes a template's braces ("{id}" -> "%7Bid%7D"); the
      // OpenAPI keeps them as written, so the path is keyed and shown as the
      // template, or the two descriptions of one route list apart.
      const pathOnly = unescapeTemplateSegments(u.pathname);
      const route = pathOnly + (u.search || "");
      examplePath = u.pathname;
      const slug = cleanListingSlug(name) || pathOnly.replace(/^\//, "").replace(/\//g, "-");
      if (pathOnly !== "") {
        const fromThisEntry = { name, description, price, slug, pay, priceMethods: methodList.length ? new Set(methodList) : null };
        metaByPath.set(pathOnly, pathRecordWith(metaByPath.get(pathOnly), fromThisEntry, pathOnly));
      }
      const methodsToEmit = methodList.length ? [...new Set(methodList)] : [""];
      for (const method of methodsToEmit) {
        // Keyed on method+route INCLUDING the query string: two entries that differ
        // only by ?product= are two products, and collapsing them to the pathname
        // is how a 17-tool seller reads as 16.
        const key = `${method || "GET"} ${route}`;
        const row = {
          seller: originUrl,
          method: method || "GET",
          // A manifest entry that names no verb is published as GET, the wire
          // default - but SAY SO, so a later merge with rows that observed the
          // real verb (OpenAPI, a live 402) can correct it instead of trusting a
          // default as a declaration. Until 2026-09-02 one seller's two entries
          // per path (ids x402_ip_geo_get / x402_ip_geo_post, no method) both
          // published as GET; a seller whose POST route rejects GET would have
          // been listed as GET, answered 405 to every buyer, and been recorded
          // as broken by us.
          ...(method ? {} : { methodInferred: true }),
          ...(ref.startsWith("/") && !ref.startsWith("//") ? { [MANIFEST_HOST_RELATIVE]: true } : {}),
          route,
          slug,
          name: name || pathOnly,
          description: description.slice(0, 400),
          category: "other",
          tags: [],
          price: manifestRowPrice(price, pay),
          ...(manifestRowPrice(price, pay) == null && entryDeclaresPerRequest(raw) ? { pricing: PRICING_PER_REQUEST } : {}),
          ...(() => { const packed = inputSchema ? packRequestContract(requestContractFromInputSchema(inputSchema, method || "GET")) : null; return packed ? { requestContract: packed } : {}; })(),
          ...(pay === null ? {} : paymentRowFields(pay)),
        };
        byKey.set(key, mergeManifestToolRows(byKey.get(key), row));
        const example = exampleFor(method);
        if (example && !exampleByKey.has(key)) exampleByKey.set(key, example);
      }
    }
  }

  // Path-level metadata from a rich object fills sibling methods discovered as
  // thin strings (GET+POST resource lines + one priced endpoints[] object).
  for (const t of byKey.values()) {
    const meta = metaByPath.get(String(t.route || "").split("?")[0]);
    if (!meta) continue;
    // A price written for named verbs is that verb's price: a sibling the
    // seller names with another verb (a free GET beside a priced POST) does
    // not borrow it. An entry that names no verb, or a row whose verb we
    // inferred, still lends and borrows as before.
    if (!t.price && meta.price && !isPricedPerRequest(t) && pathPriceFitsRow(meta, t)) t.price = meta.price;
    // fall through to the stamp below
    if ((!t.name || t.name === t.route || String(t.name).startsWith("/")) && meta.name) t.name = meta.name;
    if (!t.description && meta.description) t.description = String(meta.description).slice(0, 400);
    if ((!t.slug || t.slug === t.route) && meta.slug) t.slug = meta.slug;
    adoptPathPayment(t, meta.pay);
  }
  // A price in the seller's OWN manifest is an origin declaration, exactly like
  // one in their openapi.json, and must be marked as such: `originDeclaredPrice`
  // is what stops a stale learned quote from overriding it. Missing this was a
  // real defect in the first cut of the #1043 fix - the reporter's own row is
  // discovered via /.well-known/x402, not OpenAPI, so their corrected manifest
  // price kept losing to a nine-day-old learned amount even after the "fix".
  // Verified against their live endpoint before this line existed: still 0.5.
  for (const t of byKey.values()) {
    // NB the manifest price is often a display string ("$0.05"), so this must
    // go through the same parser the rest of the index uses - a bare Number()
    // yields NaN and silently skips the stamp (caught while verifying against
    // the reporter's own live manifest).
    const micro = priceToMicroUsd(t.price);
    if (micro != null && micro > 0 && !isPricedAboveZero(t.originDeclaredPrice)) t.originDeclaredPrice = microUsdToPrice(micro);
  }
  // Drop a row whose METHOD we guessed when another row declares a method for
  // the same route. A bare `resources` string ("https://origin/x402/thing")
  // carries no verb, so it is inferred as GET; if a richer catalogue entry for
  // that same route states POST, keeping both publishes the endpoint twice and
  // sends half the buyers to a verb the seller answers 405 to. The seller
  // reported exactly this duplicate from their own compatibility array and
  // worked around it by deleting theirs - reading `resourceCatalog` would have
  // re-created it from a different key.
  //
  // Only the INFERRED row is dropped, and only when a declared sibling exists:
  // a seller who genuinely serves GET and POST on one route declares both, and
  // neither is inferred, so both survive.
  const declaredRoutes = new Set();
  for (const t of byKey.values()) if (!t.methodInferred && t.route) declaredRoutes.add(String(t.route));
  for (const [k, t] of [...byKey.entries()]) {
    if (t.methodInferred && t.route && declaredRoutes.has(String(t.route))) {
      // The dropped row's probe example moves to the declared rows on its
      // route that publish none, so the example survives the key change.
      const ex = exampleByKey && exampleByKey.get(k);
      if (ex) for (const [dk, d] of byKey) if (!d.methodInferred && String(d.route) === String(t.route) && !exampleByKey.has(dk)) exampleByKey.set(dk, ex);
      byKey.delete(k);
    }
  }
  if (exampleByKey) for (const [k, t] of byKey) { const ex = exampleByKey.get(k); if (ex) exampleOf.set(t, ex); }
  return [...byKey.values()];
}

/**
 * Drop routes the seller themselves declares free (manifest free_endpoints).
 * Priced / paid-annotated rows still survive — a contradiction is resolved in
 * favour of "this is sellable", same vouch doctrine as non-product filtering.
 */
export function dropDeclaredFreeEndpoints(tools = [], manifest) {
  const raw = manifest?.free_endpoints ?? manifest?.freeEndpoints;
  if (!Array.isArray(raw) || !raw.length) return tools;
  const free = new Set();
  for (const item of raw) {
    let ref = typeof item === "string" ? item.trim()
      : firstSellerText(item?.path, item?.route, item?.url);
    if (!ref) continue;
    const verb = /^([A-Za-z]+)\s+(\/.*)$/.exec(ref);
    if (verb) ref = verb[2];
    try {
      const path = unescapeTemplateSegments(new URL(ref, "https://placeholder.invalid").pathname).replace(/\/$/, "") || "/";
      if (path && path !== "/") free.add(path);
    } catch { /* skip junk */ }
  }
  if (!free.size) return tools;
  return tools.filter((t) => {
    const path = String(t?.route || "").split("?")[0].replace(/\/$/, "");
    if (!free.has(path)) return true;
    if (t.price) return true;
    if (t.paid === true) return true;
    return false;
  });
}

// Liveness probes are not products, but only when nothing says otherwise.
//
// The non-tool path filter anchors at the START of a path, so "/health" is
// excluded and "/v1/health" is not. That put sellers' liveness endpoints into
// their sellable catalogues: 150 such rows across 92 sellers.
//
// The tempting fix is to match the name anywhere in the path, and it is wrong.
// The same scan surfaced "/context-dev/web/scrape/sitemap" (a sitemap scraper)
// and "/inspect/openapi" (an OpenAPI inspector) - real products whose names
// collide with infrastructure. Deleting sellers' actual tools to tidy 0.2% of
// rows is a far worse trade than leaving the junk.
//
// So a row is dropped only when EVERY signal that it might be sellable is
// absent:
//   * its last segment is a pure liveness name. "ping" and "metrics" are
//     deliberately NOT here - a network ping tool and an account-metrics API
//     are both plausible products, and "/v1/account/metrics" reads like one.
//   * no registry vouches for it. A registry row means somebody settled a
//     payment against that exact path, the strongest possible evidence it IS
//     for sale - it spares "/v1/ping" and "/api/ai/metrics", which are
//     registry-listed and therefore bought.
//   * it carries no price and no paid annotation of its own.
//
// A seller who does sell one of these gets it back by pricing it or by taking
// a single payment, both of which they control.
// Extended past liveness after the same scan found three more classes of the
// same thing: account plumbing, documentation boilerplate, and the seller's own
// storefront, all listed as if an agent could buy them. 181 rows across the
// index, on top of the 150 liveness ones.
//
// The membership test is deliberately strict and every borderline word is
// LEFT OUT, because the cost of a wrong drop is a seller losing a listing they
// never hear about:
//   "token"    - a token-info tool is a real product
//   "auth"     - so is an auth-check tool
//   "status"   - so is a transaction-status lookup
//   "test"     - one seller's /api/test IS their regex tester
//   "openapi"  - one seller's /inspect/openapi IS an OpenAPI inspector
//   "schema"   - a schema validator is a product
//   "pricing"  - a pricing calculator is a product
//   "subscribe"- an alerts subscription can be sold
//   "config"   - a config generator is a product
// What remains is plumbing nobody sells: you cannot buy someone's /login.
const NON_PRODUCT_SEGMENTS = new Set([
  // liveness
  "health", "healthz", "livez", "readyz", "heartbeat",
  // account plumbing
  "login", "logout", "signin", "signout", "signup", "register", "oauth", "callback", "session",
  // documentation boilerplate
  "swagger", "redoc", "docs",
  // the seller's own storefront
  "checkout", "billing",
  // operator-only surfaces (also matched as ANY path segment below — see
  // OPERATOR_PATH_SEGMENTS — so /admin/gasto-hoy is dropped, not only /admin)
  "webhook", "webhooks", "admin", "internal", "debug",
]);
// Operator namespaces: unlike "health" (a product category under /health/bmi),
// nobody sells /admin/*. Matching only the last segment left Agente Jefe's
// /admin/gasto-hoy and /admin/saldo in the buyable index as payable:unknown.
const OPERATOR_PATH_SEGMENTS = new Set(["admin", "internal", "debug"]);
export function dropUnvouchedNonProductRoutes(tools = [], vouchedRoutes = []) {
  return runSteps(dropUnvouchedNonProductRoutesSteps(tools, vouchedRoutes));
}
// The same filter in steps of FALLBACK_STEP_ROWS rows, for the crawl's lane.
// `vouchedRoutes` may be a list of routes or of rows carrying one.
function* dropUnvouchedNonProductRoutesSteps(tools = [], vouchedRoutes = [], routeOf = null) {
  const vouched = new Set();
  const list = vouchedRoutes || [];
  for (let i = 0; i < list.length; i++) {
    if (i && i % FALLBACK_STEP_ROWS === 0) yield;
    vouched.add(String((routeOf ? routeOf(list[i]) : list[i]) || "").split("?")[0].replace(/\/$/, ""));
  }
  const keep = (t) => {
    const path = String(t?.route || "").split("?")[0].replace(/\/$/, "");
    const segs = path.split("/").filter(Boolean).map((s) => s.toLowerCase());
    const last = segs[segs.length - 1] || "";
    const operator = segs.some((s) => OPERATOR_PATH_SEGMENTS.has(s));
    if (!operator && !NON_PRODUCT_SEGMENTS.has(last)) return true;
    if (vouched.has(path)) return true;      // somebody paid for it
    if (t.price) return true;                // the seller prices it
    if (t.paid === true) return true;        // the seller annotates it as paid
    return false;
  };
  const out = [];
  for (let i = 0; i < tools.length; i++) {
    if (i && i % FALLBACK_STEP_ROWS === 0) yield;
    if (keep(tools[i])) out.push(tools[i]);
  }
  return out;
}

// Fold a manifest catalogue into the rows we already have, WITHOUT inflating
// and WITHOUT silently dropping the seller's variants.
//
// Both halves were learned the hard way, in that order.
//
// FIRST: keying the merge on the full route string doubled a seller from 16 to
// 30. Manifest entries declare no HTTP verb, so they default to GET, and they
// often carry a query template; the same endpoint arrives from a registry row
// as a bare POST path. Neither method nor route matches, so one endpoint was
// listed twice, for 11 of that seller's 17 entries.
//
//   POST /x402/preflight                        (registry row)
//   GET  /x402/preflight?chain=base&sender=...  (manifest entry)
//
// SECOND: keying on the pathname alone fixes that and silently loses variants.
// A seller report flagged this about the fix
// itself: a single route often sells different things by parameter (?product=,
// a reader keyed by ?url=, a chain call keyed by ?chain=), at different prices.
// Folding those into one row erases products the seller does sell.
//
// So the pathname decides the MATCH and the count of advertised resources on
// that path decides the OUTCOME:
//   * path unknown to us            -> add everything, variants included
//   * one resource, path known      -> same endpoint; enrich in place, add nothing
//   * several resources, path known -> the row we hold is that path without its
//                                      parameters, so the variants replace it
//
// Throughout: an observed value beats a claimed one. A verb seen on an openapi
// operation or a settled registry row is evidence; a manifest's silence is not.
// The manifest still wins on description, which is the whole reason to read it.
export function mergeManifestIntoTools(manifestTools = [], existing = []) {
  if (!manifestTools.length) return existing.slice();
  // Group the seller's entries by pathname first, because how many they
  // advertise on one path is what decides the merge.
  const groups = new Map();
  for (const m of manifestTools) {
    const path = String(m.route || "").split("?")[0];
    if (!path) continue;
    if (!groups.has(path)) groups.set(path, []);
    groups.get(path).push(m);
  }
  // Only the paths the manifest names are looked up below: a list of tens of
  // thousands of rows is not given a map entry and an array per row.
  const indicesByPath = new Map();
  existing.forEach((t, i) => {
    const p = String(t.route || "").split("?")[0];
    if (!groups.has(p)) return;
    if (!indicesByPath.has(p)) indicesByPath.set(p, []);
    indicesByPath.get(p).push(i);
  });
  const replaced = new Set();
  const append = [];
  // `describeOnly`: the entry names another verb than the row's (a priced
  // POST beside the row's free GET): the row takes the entry's words, never
  // its price, payment terms or request contract, which are that verb's.
  const enrich = (hit, m, describeOnly = false) => {
    if (!hit.name || hit.name === hit.route || String(hit.name).startsWith("/")) hit.name = m.name || hit.name;
    if (!hit.description) hit.description = m.description || "";
    if (describeOnly) {
      if ((!hit.slug || hit.slug === hit.route) && m.slug) hit.slug = m.slug;
      return;
    }
    if (!hit.price && sellerNumText(m.price) !== undefined && m.price && hit.paid !== false) hit.price = m.price;
    // The manifest's price is the origin's own declaration (see the stamp in
    // manifestRowsPass), and it stays one when it reaches a row another
    // document already listed: a row priced from the manifest here without the
    // stamp read as a price "from somewhere no read looked at", so the weekly
    // live re-read (networksNeedLiveVerify, quoteIsStale) found it due on
    // every crawl. Stamped only where the row's price IS the manifest's.
    if (!isPricedAboveZero(hit.originDeclaredPrice) && isPricedAboveZero(m.originDeclaredPrice)
        && priceToMicroUsd(hit.price) === priceToMicroUsd(m.originDeclaredPrice)) hit.originDeclaredPrice = m.originDeclaredPrice;
    if ((!hit.slug || hit.slug === hit.route) && m.slug) hit.slug = m.slug;
    // Settlement terms too, and this is the half that used to be missing. An
    // OpenAPI document carries no payment metadata, so a row sourced from one
    // has no chain and no payTo - and the manifest, which is exactly where the
    // seller states both, could only supply them on a path nobody else had
    // reported. A seller who documents their endpoint in OpenAPI AND declares
    // it in their manifest therefore ended up listed with `network: null`,
    // invisible to the router's chain match and to every per-chain market page.
    // Blank-fill only: an observed live 402 outranks a manifest claim, so a row
    // that already knows its chains keeps them.
    if (!hit.networks?.length && m.networks?.length) hit.networks = [...m.networks];
    if (!Object.keys(hit.payToByNetwork || {}).length && Object.keys(m.payToByNetwork || {}).length) {
      hit.payToByNetwork = { ...m.payToByNetwork };
      // Explicit, because the hit may be a Bazaar row whose provenance would
      // otherwise read these manifest addresses as the registry's.
      hit.payToSourceByNetwork = Object.fromEntries(Object.keys(m.payToByNetwork).map((net) => [net, "origin"]));
    } else {
      // The one exception to blank-fill: an address only a REGISTRY carries
      // for a network the manifest names is replaced by the manifest's. The
      // manifest is the origin's own current word on where it is paid; the
      // registry row records where an earlier payment went, which is a wallet
      // the seller may have since left (2026-10-03, see payToSourceOf). An
      // address the origin's OpenAPI or live 402 gave the row is untouched.
      for (const [net, addr] of Object.entries(m.payToByNetwork || {})) {
        if (typeof addr !== "string" || !addr) continue;
        if (hit.payToByNetwork?.[net] && payToSourceOf(hit, net) === "registry") setRowPayTo(hit, net, addr, "origin");
      }
    }
    if (!hit.stellarPayTo && m.stellarPayTo) hit.stellarPayTo = m.stellarPayTo;
    if (!hit.algorandPayTo && m.algorandPayTo) hit.algorandPayTo = m.algorandPayTo;
    // Blank-fill: a contract read from the seller's OpenAPI outranks one read
    // from a manifest schema.
    // A manifest's names also fill an OpenAPI "requires nothing": an operation
    // documented with no parameters says less than a schema listing fields.
    if (requestContractStrength(m.requestContract) > requestContractStrength(hit.requestContract)) hit.requestContract = m.requestContract;
    // The seller's manifest says this route is quoted per request; a row whose
    // price another of the seller's documents declares keeps that price's word.
    if (isPricedPerRequest(m) && !isPricedAboveZero(hit.originDeclaredPrice)) hit.pricing = PRICING_PER_REQUEST;
  };
  for (const [path, entries] of groups) {
    const indices = indicesByPath.get(path) || [];
    if (!indices.length) {
      // Nobody else reported this path. Everything the seller advertises on it
      // is new, variants included.
      pushAll(append, entries);
      continue;
    }
    if (entries.length === 1) {
      // One advertised resource: fill blanks on EVERY observed method for this
      // path (OpenAPI often lists GET+POST). Adding nothing keeps the 16→30
      // guard; enriching only the first row left sibling methods thin.
      // The entry's price and terms go only onto the row of the verb it
      // names when a row of that verb is on the path; a row of another verb
      // takes its words alone. An entry whose verb we inferred (it named
      // none), or whose verb no row on the path holds (a defaulted verb the
      // observed rows correct), fills every row as before.
      const e0 = entries[0];
      const named = e0.methodInferred ? null : String(e0.method || "GET").toUpperCase();
      const entryVerb = named && indices.some((i) => String(existing[i].method || "GET").toUpperCase() === named) ? named : null;
      for (const i of indices) {
        const rowVerb = String(existing[i].method || "GET").toUpperCase();
        enrich(existing[i], e0, entryVerb != null && rowVerb !== entryVerb && !existing[i].methodInferred);
      }
      continue;
    }
    // SEVERAL resources on one path. The rows we hold are that path seen
    // without parameters (or as one method among several), so the variants
    // ARE it, described properly. Replace EVERY observed row on the path —
    // replacing only the first left OpenAPI's GET sibling beside a replaced
    // POST and the listing stayed thin (Agente Jefe: empty descriptions on
    // the surviving GET row).
    //
    // Method rule: when the manifest entries themselves disagree on verb
    // (GET+POST catalogue), keep each entry's method. When they all share one
    // verb (query-template variants defaulting to GET) and we observed a
    // single method on the path, carry that observed verb across so a
    // defaulted GET cannot overwrite a settled POST.
    const observedMethods = [...new Set(
      indices.map((i) => String(existing[i].method || "").toUpperCase()).filter(Boolean)
    )];
    const manifestMethods = [...new Set(
      entries.map((e) => String(e.method || "GET").toUpperCase())
    )];
    const forceObserved =
      manifestMethods.length <= 1 && observedMethods.length === 1 ? observedMethods[0] : null;
    for (const i of indices) replaced.add(i);
    for (const e of entries) {
      // A defaulted verb that the observed row corrects is no longer inferred.
      const { methodInferred, ...rest } = e;
      append.push({ ...rest, method: forceObserved || e.method || "GET", ...(methodInferred && !forceObserved ? { methodInferred: true } : {}) });
    }
  }
  const out = existing.filter((_, i) => !replaced.has(i));
  pushAll(out, append);
  return out;
}

// Read a tool catalogue out of an /llms.txt.
//
// Asked for alongside /agents.json in #645, and it is the riskier of the two:
// agents.json is structured, llms.txt is prose. A greedy markdown scrape would
// happily turn a seller's marketing copy into fifty phantom "tools" and inflate
// the index with things nobody can buy - the exact failure the registry
// template-collapse work already had to undo once.
//
// So this only accepts the one shape that is unambiguous, the link-list entry
// that the llms.txt convention is actually built on:
//
//   - [Name](https://origin/route): description ... $0.01 ...
//
// and requires ALL of:
//   * a SAME-ORIGIN absolute URL, so a link to someone else's docs can never
//     be listed as this seller's tool,
//   * an explicit price on the line, which is what separates a buyable
//     endpoint from a link to an about page,
//   * a route that survives the same non-tool path filter openapi uses.
//
// Anything less structured is left unread on purpose. A thin listing is a
// recoverable problem; a fabricated one is not.
export function normaliseLlmsTxtTools(text, originUrl) {
  return scopeRowsToSeller(normaliseLlmsTxtToolsUnscoped(text, originUrl), originUrl);
}
function normaliseLlmsTxtToolsUnscoped(text, originUrl) {
  if (typeof text !== "string" || !text) return [];
  let originHost = "";
  try { originHost = new URL(originUrl).host.toLowerCase(); } catch { return []; }
  const nonToolPath =
    /^\/(\.well-known|health|openapi|llms|sitemap|robots|favicon|admin|internal)|\.(png|ico|svg|txt|xml)$/i;
  const line = /^\s*[-*]\s*\[([^\]]{1,120})\]\(([^)\s]{1,400})\)\s*[:\-]?\s*(.*)$/;
  const priceRe = /\$\s?([0-9]+(?:\.[0-9]+)?)/;
  const out = [];
  const seen = new Set();
  for (const raw of text.split("\n").slice(0, 2000)) {
    const m = line.exec(raw);
    if (!m) continue;
    const [, name, href, rest] = m;
    let u;
    try { u = new URL(href); } catch { continue; }
    // Same-origin only. A cross-origin link in someone's llms.txt is a
    // reference, never a tool they sell.
    if (u.host.toLowerCase() !== originHost) continue;
    const route = unescapeTemplateSegments(u.pathname);
    if (!route || route === "/" || nonToolPath.test(route)) continue;
    // A price is the buyability evidence. Without one this is a doc link.
    const price = priceRe.exec(rest);
    if (!price) continue;
    if (seen.has(route)) continue;
    seen.add(route);
    out.push({
      seller: originUrl,
      // llms.txt states no verb. GET is the honest default for a link, and the
      // router treats method as a hint rather than a contract.
      method: "GET",
      route,
      slug: route.replace(/^\//, "").replace(/\//g, "-"),
      name: name.trim(),
      description: String(rest || "").replace(/\s+/g, " ").trim().slice(0, 400),
      category: "other",
      tags: [],
      price: `$${price[1]}`,
      paid: true,
    });
  }
  return out;
}

// ONE reader for every payment annotation dialect an OpenAPI operation can
// carry (2026-09-18). There is no standard for these extensions and sellers
// invent keys; one crawl cycle on prod logged unrecognized payment-ish keys
// from ~250 origins, every one of whose operations was being indexed as FREE:
// `x-price-usd` (101 origins; 0.001 or "$0.003"), `x-x402` (100; an accepts-
// shaped object, with or without an amount, or `{price:"$0.01", scheme,
// network_default}`), `x-payment` (37; `{protocol:"x402", network, asset,
// payTo, amountUsd, amountAtomic}` or `{x402Version:2, scheme, network,
// amount:"1000000", asset, payTo}`), `x-payment-required` (18; a boolean, no
// price), `x-price-usdc` (16), `x-402` (13; `{price:"$0.05", priceMicros:
// 50000, ...}` or `{priceUsd}` or `{price_usdc}`), plus a tail of
// `x-payment-protocol`, `x-pricing`, `x-x402-network`, `x-x402-price-usd`,
// `x-x402-payment`, `x-x402-price-atomic`. Each shape below was read off a
// live document that day (fixtures in scripts/test-index-tools-catalog.js).
//
// Rules: a DOLLAR figure is read through `parseManifestPrice` (which already
// descends one object level and normalises "$"); an ATOMIC amount
// (`amountAtomic`, `x-x402-price-atomic`, or the accepts-shaped `amount`) is
// read through `paymentFieldsFromAccepts`, i.e. divided by the asset's
// decimals - the 2026-09-15 lesson: an atomic "1000000" read as
// dollars is a thousand-fold overquote on the seller's own listing;
// `priceMicros` is micro-dollars. `x-payment-required: true` marks the op
// PAID with the price unknown so the live-402 probe learns the figure;
// `false` marks it FREE unless a price key beside it says otherwise (the more
// specific declaration wins). Networks and payTo ride out so a row from one of
// these documents is chain-matched like a manifest row instead of
// `network_unknown`. Returns `paid` as true | false | null (null = the
// operation carries no payment annotation at all).
const PAYMENT_ANNOTATION_KEYS = [
  "x-price", "x-x402-price", "x-payment-info", "x-x402-price-usdc",
  "x-price-usd", "x-price-usdc", "x-x402-price-usd", "x-x402-price-atomic",
  "x-x402", "x-402", "x-payment", "x-x402-payment", "x-pricing", "x-payment-protocol",
  "x-x402-network", "x-payment-required",
];
const SCALAR_PRICE_KEYS = ["x-price", "x-x402-price", "x-x402-price-usdc", "x-price-usd", "x-price-usdc", "x-x402-price-usd"];
const OBJECT_PAYMENT_KEYS = ["x-payment-info", "x-x402", "x-402", "x-payment", "x-x402-payment", "x-pricing", "x-payment-protocol"];
const isScalar = (v) => typeof v === "number" || typeof v === "string";
export function openapiOperationPayment(op) {
  const first = openapiOperationPaymentOnce(op);
  if (first.price != null || first.paid === false || !op || typeof op !== "object") return first;
  // Second pass (see widePriceView): only an operation with no price yet.
  let wide = null;
  for (const k of Object.keys(op)) {
    if (!OBJECT_PAYMENT_KEYS.includes(k.toLowerCase())) continue;
    const w = widePriceView(op[k]);
    if (w !== op[k]) (wide ||= { ...op })[k] = w;
  }
  if (!wide) return first;
  const again = openapiOperationPaymentOnce(wide);
  return again.price != null ? again : first;
}
function openapiOperationPaymentOnce(op) {
  const out = { paid: null, price: null, networks: [], payToByNetwork: {} };
  if (!op || typeof op !== "object") return out;
  // Each key read by its lower-case spelling, the last own key of that
  // spelling winning. An operation whose own keys are all lower case already
  // (nearly every one) is read directly, with no map of its keys built.
  let mixedCase = false;
  for (const k in op) if (Object.hasOwn(op, k) && k !== k.toLowerCase()) { mixedCase = true; break; }
  const lower = mixedCase ? new Map(Object.keys(op).map((k) => [k.toLowerCase(), op[k]])) : null;
  const get = lower ? (k) => lower.get(k) : (k) => (Object.hasOwn(op, k) ? op[k] : undefined);
  let annotated = false;
  const addNetwork = (raw) => {
    if (typeof raw !== "string" || !raw.trim()) return null;
    const n = normalizeNetwork(raw.trim());
    if (!isNetworkId(n)) return null;
    if (n && !out.networks.includes(n)) out.networks.push(n);
    return n;
  };
  // A figure is a price only when it is a POSITIVE dollar amount. Zero is a
  // declaration of "free" and is remembered as such (below); a negative,
  // NaN or unparseable figure is ignored. Before this rule a seller stamping
  // `x-price-usd: 0` on every operation indexed as PAID "$0" rows, which win
  // the cheapest-price tiebreak on every equal-score /api/route query (the
  // thing decoratedRemoteTools' comment forbids), and "-1000" atomic produced
  // a "$-0.001" display price the money path could not read.
  let declaredZero = false;
  const takePrice = (p) => {
    if (out.price || p == null) return;
    const micro = priceToMicroUsd(p);
    if (micro == null) return;
    if (micro <= 0) { if (micro === 0) declaredZero = true; return; }
    out.price = p;
  };
  const positiveNumber = (x) => typeof x === "number" ? x > 0 : (typeof x === "string" && /^\s*\d+(\.\d+)?\s*$/.test(x) && Number(x) > 0);
  const zeroNumber = (x) => (typeof x === "number" && x === 0) || (typeof x === "string" && /^\s*0+(\.0+)?\s*$/.test(x));
  // Atomic amounts: through the accepts reader (divides by the asset's decimals).
  // Digits only: "1e6" and "0x10" are not base units anyone publishes.
  const takeAtomic = (obj, amount) => {
    if (amount == null || amount === "") return;
    if (zeroNumber(amount)) { declaredZero = true; return; }
    if (!(typeof amount === "number" ? Number.isInteger(amount) && amount > 0 : /^\s*\d+\s*$/.test(String(amount)))) return;
    const f = paymentFieldsFromAccepts([{ ...obj, amount: String(amount).trim() }]);
    if (f.price != null) takePrice(`$${f.price}`);
  };
  for (const k of SCALAR_PRICE_KEYS) {
    const v = get(k);
    if (v == null) continue;
    annotated = true;
    if (isScalar(v) || (v && typeof v === "object")) takePrice(parseManifestPrice({ price: v }));
  }
  const atomic = get("x-x402-price-atomic");
  if (atomic != null) { annotated = true; takeAtomic({ network: get("x-x402-network") }, atomic); }
  if (get("x-x402-network") != null) { annotated = true; addNetwork(get("x-x402-network")); }
  for (const k of OBJECT_PAYMENT_KEYS) {
    const v = get(k);
    if (v == null) continue;
    annotated = true;
    if (isScalar(v)) { takePrice(parseManifestPrice({ price: v })); continue; }
    if (typeof v !== "object" || Array.isArray(v)) continue;
    // Dollar figures first: price_usd / priceUsd / price (scalar or object) and
    // the dialect-specific spellings.
    takePrice(parseManifestPrice(v));
    for (const key of ["amountUsd", "price_usdc"]) {
      if (out.price || v[key] == null) continue;
      if (zeroNumber(v[key])) declaredZero = true;
      else if (positiveNumber(v[key])) takePrice(`$${Number(v[key])}`);
    }
    if (!out.price && v.priceMicros != null) {
      if (zeroNumber(v.priceMicros)) declaredZero = true;
      else if (positiveNumber(v.priceMicros)) takePrice(`$${Number(v.priceMicros) / 1e6}`);
    }
    // Then atomic: an explicit amountAtomic, or the x402 accepts field `amount`
    // when the object is accepts-shaped (parseManifestPrice refuses to read
    // that one as dollars for exactly this reason).
    if (!out.price && v.amountAtomic != null) takeAtomic(v, v.amountAtomic);
    if (!out.price && acceptShaped(v) && v.amount != null) takeAtomic(v, v.amount);
    // MPP's discovery shape lists its terms under `offers`; when the top level
    // states no amount, the first offer is the price and carries the same
    // base-units rule (parseManifestPrice reads currency + method/intent).
    if (!out.price && Array.isArray(v.offers)) {
      for (const offer of v.offers.slice(0, 5)) {
        takePrice(parseManifestPrice(offer));
        if (out.price) break;
      }
    }
    const net = addNetwork(v.network ?? v.network_default ?? v.chain ?? null);
    // A receiving address in its network's own shape, as on the accepts path (payeeAddressOk).
    if (net && payeeAddressOk(net, v.payTo)) out.payToByNetwork[net] = v.payTo;
    if (Array.isArray(v.accepts)) {
      const f = paymentFieldsFromAccepts(v.accepts);
      if (!out.price && f.price != null) takePrice(`$${f.price}`);
      for (const n of f.networks) addNetwork(n);
      Object.assign(out.payToByNetwork, f.payToByNetwork);
    }
  }
  const required = get("x-payment-required");
  if (typeof required === "boolean") annotated = true;
  else if (typeof required === "string" && /^(true|false)$/i.test(required.trim())) annotated = true;
  const requiredBool = typeof required === "boolean" ? required : (typeof required === "string" && /^(true|false)$/i.test(required.trim()) ? required.trim().toLowerCase() === "true" : null);
  if (!annotated) return out;
  // Paid when priced, when payment is declared required, or when payment terms
  // (an object dialect) are declared at all; free on an explicit `false` with
  // no price beside it, and free when the only figure declared was ZERO
  // (unless x-payment-required says true, which wins as "paid, price unknown").
  if (out.price) out.paid = true;
  else if (requiredBool === false) out.paid = false;
  else if (declaredZero && requiredBool !== true) out.paid = false;
  else out.paid = true;
  return out;
}

/** True when one value found in a path item is an operation the payment
 *  reader calls paid; anything that is not an object, or that the reader
 *  cannot read, sells nothing. */
function operationSellsSomething(value) {
  if (value === null || typeof value !== "object") return false;
  let reading;
  try { reading = openapiOperationPayment(value); } catch { return false; }
  return reading?.paid === true;
}

// Annotation-dialect watch. There is no standard for payment extensions, so
// sellers invent keys — and in an ANNOTATED document an unrecognized price key
// doesn't inflate anything, it silently DELETES: the op reads as unannotated
// and drops from the paid set (x-x402-price-usdc hid 3 of a seller's 17 paid
// ops until they emailed, 2026-07-27). Surface every payment-ish x- key we
// don't recognize so the next dialect announces itself in the logs instead.
const RECOGNIZED_PAYMENT_KEYS = new Set(PAYMENT_ANNOTATION_KEYS);
// Payment-ish by name but known to carry no price — never worth a log line.
const BENIGN_PAYMENT_LOOKALIKES = new Set(["x-x402-call-type"]);
const PAYMENTISH = /pric|pay|cost|fee|402|usdc|usd\b/i;
export function unknownPaymentishKeys(openapi) { return runSteps(unknownPaymentishKeysSteps(openapi)); }
/** The same reading as steps (a yield every WALK_STEP_PATHS path items), for the crawl lane. */
function* unknownPaymentishKeysSteps(openapi) {
  if (!openapi || typeof openapi !== "object" || !openapi.paths) return [];
  const found = new Set();
  let at = 0;
  for (const methods of Object.values(openapi.paths)) {
    if (at++ && at % WALK_STEP_PATHS === 0) yield;
    for (const op of Object.values(methods || {})) {
      if (!op || typeof op !== "object") continue;
      for (const k of Object.keys(op)) {
        const kl = k.toLowerCase();
        if (!kl.startsWith("x-")) continue;
        if (RECOGNIZED_PAYMENT_KEYS.has(kl) || BENIGN_PAYMENT_LOOKALIKES.has(kl)) continue;
        if (PAYMENTISH.test(kl)) found.add(kl);
      }
    }
  }
  return [...found].sort();
}
// Once per (origin, key) per process — the crawler revisits every cycle
// and a repeated line would be noise, but a NEW key must always surface.
const loggedAnnotationKeys = new Set();
// The key name is THIRD-PARTY text headed for our logs: strip control chars
// (newlines/ANSI escapes could forge log lines) and cap the length. Same
// class of hygiene as the router's listing-injection filter — a crawled
// document must never get to write our operational log for us.
const safeLogToken = (s) => String(s).replace(/[^\x20-\x7E]/g, "").slice(0, 64);
function* logUnknownPaymentKeysSteps(openapi, originUrl) {
  for (const k of yield* unknownPaymentishKeysSteps(openapi)) {
    const id = `${originUrl} ${k}`;
    if (loggedAnnotationKeys.has(id)) continue;
    loggedAnnotationKeys.add(id);
    console.warn(
      `[x402-index] unrecognized payment-ish annotation "${safeLogToken(k)}" at ${originUrl} — ` +
        `if it prices operations, ops carrying only it are being listed as FREE ` +
        `(add it to RECOGNIZED_PAYMENT_KEYS after verifying)`
    );
  }
}

// Does this document sell anything? With no manifest and no registry record
// behind it, an OpenAPI or agents document is taken as a paid seller only when
// some operation is priced or says payment is required, and the same answer
// tells the normaliser to stamp unannotated operations free. It reads every
// value of every path item (array items included) and ignores the listing
// filters: a priced operation that is deprecated, or on a path never listed,
// still counts.
export function openapiHasPaymentSignal(openapi) { return runSteps(openapiHasPaymentSignalSteps(openapi)); }
/** The same reading as steps (a yield every WALK_STEP_PATHS path items), for
 *  the crawl lane; a throw while reading reads false, as it does whole. */
function* openapiHasPaymentSignalSteps(openapi) {
  const paths = openapi !== null && typeof openapi === "object" ? openapi.paths : undefined;
  if (!paths) return false;
  let names;
  try { names = Object.keys(paths); } catch { return false; }
  for (let at = 0; at < names.length; at++) {
    if (at && at % WALK_STEP_PATHS === 0) yield;
    try {
      const item = paths[names[at]];
      if (item !== null && typeof item === "object" && Object.values(item).some(operationSellsSomething)) return true;
    } catch {
      return false;
    }
  }
  return false;
}

// How mergeOpenapiIntoBazaar (further down) combines the two sources. The
// registry row is the payment evidence and the seller's operation is the
// description: from the operation come the slug (operationId), the name
// (summary), the description and the tags. A pair is joined on verb and
// route; joining on the route alone is reserved for a registry row whose verb
// was a guess. Descriptive fields, and a guessed verb, take the document's
// value. Price: the registry's observed amount is kept unless the origin
// declares another, in which case the origin's present figure is used, and a
// registry row with no amount takes the document's. Operations the registry
// never saw are added at the end; registry rows with no operation go through
// as clean copies.
/** Every operation's {method, route} in a document — NO payment filtering, no
 *  static-asset skip. Used only to COLLAPSE facilitator-registry rows whose
 *  concrete URLs instantiate a templated path (see mergeOpenapiIntoBazaar);
 *  never to list tools. */
export function openapiAllOperationRoutes(openapi, originUrl) {
  return scopeRowsToSeller(openapiAllOperationRoutesUnscoped(openapi, originUrl), originUrl);
}
function openapiAllOperationRoutesUnscoped(openapi, originUrl) {
  return runSteps(openapiAllOperationRoutesSteps(openapi, originUrl));
}
/** The crawl's copy: the same list, read in crawl-lane slices (a document may
 *  hold hundreds of thousands of paths). `from` names it in the long-turn line. */
async function openapiAllOperationRoutesSliced(openapi, originUrl, from) {
  return scopeRowsToSeller(await crawlWalkLaned("routes", from, openapiAllOperationRoutesSteps(openapi, originUrl)), originUrl);
}
// One step per FALLBACK_STEP_ROWS paths; the document is read only.
function* openapiAllOperationRoutesSteps(openapi, originUrl) {
  const paths = openapi !== null && typeof openapi === "object" ? openapi.paths : null;
  if (!paths || typeof paths !== "object") return [];
  const base = openapiBasePath(openapi, originUrl);
  if (base === null || base === undefined) return [];
  const declared = [];
  let seen = 0;
  for (const rawPath of Object.keys(paths)) {
    if (++seen % FALLBACK_STEP_ROWS === 0) yield;
    const item = paths[rawPath];
    if (item === null || typeof item !== "object") continue;
    const route = routeUnderBase(base, rawPath);
    for (const verb of Object.keys(item)) {
      const op = item[verb];
      if (isOpenapiVerbKey(verb) && op !== null && typeof op === "object") declared.push({ method: verb.toUpperCase(), route });
    }
  }
  return declared;
}
// A document path under its server prefix, unless the path already spells the
// prefix out (or is the prefix itself).
function routeUnderBase(base, rawPath) {
  if (!base || rawPath === base || rawPath.startsWith(`${base}/`)) return rawPath;
  return base + rawPath;
}

// Does `concrete` instantiate the templated `route` ("/a/{id}/b" matches
// "/a/57dc.../b")? Literal segments must match exactly; {param} segments match
// any non-empty segment. A route with no template is never a template match —
// literal equality is the exact-match path's job. Segments are split on "/",
// and a template and a route with different segment counts never match.
//
// Applied to many templates at once: each template is split once and
// bucketed by its segment count, so a concrete route is compared only with
// the templates of its own length, in their original order. Matching
// every row of a 77k-tool seller against its templates one split at a time
// held the crawl's loop for 176 ms here. `routeOf` reads an item's template.
function templateIndex(items, routeOf = (x) => x) {
  const byLen = new Map();
  for (const x of items) {
    const tpl = routeOf(x);
    if (typeof tpl !== "string" || !tpl.includes("{")) continue; // never a template match
    const segs = tpl.split("/");
    const params = segs.map((s) => /^\{.+\}$/.test(s));
    let bucket = byLen.get(segs.length);
    if (!bucket) byLen.set(segs.length, (bucket = []));
    bucket.push({ x, segs, params });
  }
  return byLen;
}
/** The one candidate whose template a registry row `b` instantiates (its verb
 *  too, unless the row's verb was inferred), or null when none or several do:
 *  the answer a filter over every candidate under the template rule gives. */
function soleTemplateMatch(index, b) {
  let only = null, count = 0;
  for (const x of templatesMatching(index, b.route)) {
    if (!(b.methodInferred || x.method === b.method)) continue;
    if (++count > 1) return null;
    only = x;
  }
  return count === 1 ? only : null;
}
let templateCompares = 0; // templates compared with a concrete route, for the pin
/** Test hooks: the indexed matchers, and how many templates they compared. */
export function _templateMatchForTest(b, candidates) { return soleTemplateMatch(templateIndex(candidates, (x) => x.route), b); }
export function _templateComparesForTest() { return templateCompares; }
/** The items of a templateIndex whose template `concreteRoute` instantiates,
 *  in their original order, under the template rule above. */
function* templatesMatching(index, concreteRoute) {
  const c = String(concreteRoute || "").split("/");
  for (const e of index.get(c.length) || []) {
    templateCompares++;
    let fits = true;
    for (let i = 0; i < e.segs.length; i++) {
      if (e.params[i]) { if (!c[i]) { fits = false; break; } }
      else if (e.segs[i] !== c[i]) { fits = false; break; }
    }
    if (fits) yield e.x;
  }
}

// The two application-contract fields of a row, in the order a merged row
// carries them. A registry row is settlement and discovery evidence, so a
// copy the merge publishes never takes them from it.
const CONTRACT_FIELD_NAMES = ["requestContract", "responseContract"];
// What a registry row's copy never carries: the contract fields, and a
// documentation link (only the seller's own operation names one).
const REGISTRY_DROPPED_FIELDS = [...CONTRACT_FIELD_NAMES, "sellerDocsUrl"];
// Does copying this row need the slow path: a dropped field of its own to
// leave out, or a symbol key a spread would carry?
function needsFieldByFieldCopy(row) {
  for (const name of REGISTRY_DROPPED_FIELDS) if (Object.hasOwn(row, name)) return true;
  return Object.getOwnPropertySymbols(row).length > 0;
}
/** A fresh copy of a registry row without its contract fields, whose values
 *  are never read (a getter there does not run). The common row is copied in
 *  one spread, so the ~77k copies of a large seller share one object shape;
 *  only a row that needs it is rebuilt field by field. Non-objects come back
 *  as given. */
function withoutRegistryContracts(row) {
  if (row === null || typeof row !== "object") return row;
  if (!needsFieldByFieldCopy(row)) return { ...row };
  const copy = {};
  for (const field of Object.keys(row)) {
    if (REGISTRY_DROPPED_FIELDS.includes(field)) continue;
    Object.defineProperty(copy, field, { value: row[field], enumerable: true, writable: true, configurable: true });
  }
  return copy;
}
/** One contract tuple from the seller's own operation row: the value of an
 *  own data property (never a getter, never the prototype's) that holds an
 *  array, else null. A row whose property cannot even be inspected gives
 *  null too. */
function sellerOperationTuple(opRow, field) {
  if (opRow === null || typeof opRow !== "object") return null;
  let descriptor;
  try { descriptor = Object.getOwnPropertyDescriptor(opRow, field); } catch { return null; }
  if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) return null;
  return Array.isArray(descriptor.value) ? descriptor.value : null;
}
/** The contract fields a merged row takes from the seller's operation: each
 *  present only when the operation holds its own tuple. */
function sellerContractFields(opRow) {
  const fields = {};
  for (const name of CONTRACT_FIELD_NAMES) {
    const tuple = sellerOperationTuple(opRow, name);
    if (tuple !== null) fields[name] = tuple;
  }
  return fields;
}

/** The verb a merged row is published with: a guessed registry verb gives way
 *  to the operation's (when it has one); a stated one is kept. */
function mergedVerb(registryRow, opRow) {
  if (!registryRow.methodInferred) return registryRow.method;
  return opRow.method || registryRow.method;
}
/** The slug of a templated route: no leading slash, the other slashes as
 *  hyphens ("/g/{id}" -> "g-{id}"). */
function templateRouteSlug(route) {
  const bare = route.startsWith("/") ? route.slice(1) : route;
  return bare.split("/").join("-");
}

export function mergeOpenapiIntoBazaar(openapiTools = [], bazaarTools = [], { allRoutes = [] } = {}) {
  return runSteps(mergeOpenapiIntoBazaarSteps(openapiTools, bazaarTools, { allRoutes }));
}
// The same merge, one step per FALLBACK_STEP_ROWS registry rows, for the
// crawl's lane (see crawlSeller). The rows are read only and every output row
// is new, so a turn taken between two steps cannot change a row.
function* mergeOpenapiIntoBazaarSteps(openapiTools = [], bazaarTools = [], { allRoutes = [] } = {}) {
  if (!openapiTools.length && !allRoutes.length) {
    const copies = new Array(bazaarTools.length);
    for (let i = 0; i < bazaarTools.length; i++) {
      if (i && i % FALLBACK_STEP_ROWS === 0) yield;
      copies[i] = withoutRegistryContracts(bazaarTools[i]);
    }
    return copies;
  }
  if (!bazaarTools.length) return openapiTools.slice();
  const exact = new Map();
  const byRoute = new Map();
  for (const o of openapiTools) {
    exact.set(`${o.method} ${o.route}`, o);
    // Route alone names an operation only while it has exactly one: the
    // first is kept, a second marks the route ambiguous (null) for good.
    if (!byRoute.has(o.route)) byRoute.set(o.route, o);
    else if (byRoute.get(o.route) !== null) byRoute.set(o.route, null);
  }
  // Templated operations, for collapsing per-instance registry rows. A
  // facilitator registry records every settled URL verbatim, so one templated
  // operation ("/api/simulations/{id}/step") can appear as dozens of concrete
  // UUID instances — each a real settlement, none a distinct tool. Found live
  // 2026-07-27: a 42-operation seller listed as "72 tools" because 58
  // per-instance rows rode alongside their 14 indexed operations.
  const templatedOps = openapiTools.filter((o) => String(o.route).includes("{"));
  // Templates from the FULL document (payment-filtered ops included): an
  // instance of an operation the seller marks unpaid/deprecated still
  // collapses — to one representative row, since its settlements are real.
  const docTemplates = allRoutes.filter((r) => String(r.route).includes("{"));
  const collapsedDocRows = new Map(); // "METHOD template" -> first surviving row
  // Each candidate list indexed once (templateIndex), on first use.
  const indexes = new Map();
  const templateMatch = (b, candidates) => {
    let index = indexes.get(candidates);
    if (!index) indexes.set(candidates, (index = templateIndex(candidates, (x) => x.route)));
    return soleTemplateMatch(index, b);
  };
  const used = new Set();
  const enrich = (b, o, route) => {
    // What the registry recorded proves a payment settled; it does not speak
    // for the seller's contract. Its row is copied without one, and the only
    // contract taken is the one on the seller's own operation.
    const sellerContracts = sellerContractFields(o);
    const bazaar = withoutRegistryContracts(b);
    const bazaarMicro = priceToMicroUsd(b.price);
    const originMicro = priceToMicroUsd(o.price);
    const priceConflict = bazaarMicro != null && originMicro != null && bazaarMicro !== originMicro;
    // On disagreement the ORIGIN'S OWN CURRENT DECLARATION wins. This used to
    // take Math.max(), which protects a buyer from underquoting a RAISED price
    // against a stale Bazaar row - but in that scenario the origin IS the
    // higher figure, so preferring the origin handles it identically. The two
    // rules only diverge when the origin is LOWER, i.e. a price CUT, and there
    // max() pinned the old high amount forever: reported 2026-08-29 by a
    // seller whose 2026-08-20 cut we were still quoting at 10x nine days and
    // dozens of crawls later. An origin's own openapi.json, fetched this
    // crawl, is the freshest and most authoritative statement of its price;
    // the Bazaar amount is a third party's record and can lag arbitrarily.
    // Absent conflict: keep settlement-observed Bazaar (incl. explicit 0);
    // only fill a missing amount from OpenAPI.
    let price;
    // Normalized, NOT passed through: `o.price` can be the string "0.003"
    // straight from the seller's document, and a string price fails every
    // numeric comparison downstream (caught by test-openapi-fallback).
    if (priceConflict) price = microUsdToPrice(originMicro);
    else price = b.price == null ? o.price : b.price;
    return ({
    ...bazaar,
    method: mergedVerb(b, o),
    route,
    slug: o.slug || b.slug,
    name: o.name && o.name !== o.route ? o.name : b.name,
    description: o.description || b.description,
    tags: o.tags?.length ? o.tags : b.tags,
    category: o.tags?.length ? o.category : b.category,
    // Taken from the seller's own operation and nowhere else. They describe
    // the call to a buyer and are never read for ranking, routing, price or
    // payment.
    ...sellerContracts,
    // The documentation link, from the seller's own operation only and
    // checked again against this row's seller origin.
    ...(o.sellerDocsUrl !== undefined ? sellerDocsFieldOf({ externalDocs: { url: o.sellerDocsUrl } }, o.seller ?? b.seller) : {}),
    price,
    // What the ORIGIN itself declared this crawl, kept separately so a later
    // stage cannot quietly overwrite the seller's own current number with an
    // older learned one, and so a re-probe can tell drift from agreement.
    ...(originMicro != null ? { originDeclaredPrice: microUsdToPrice(originMicro) } : {}),
    // Preserve both observations (normalized numbers) so a buyer can see the
    // drift and fail closed - and so we can audit which side won.
    ...(priceConflict ? {
      priceConflict: true,
      priceResolvedFrom: "origin", // the seller's own current declaration
      priceObservations: {
        bazaar: microUsdToPrice(bazaarMicro),
        origin: microUsdToPrice(originMicro),
      },
    } : {}),
    // A registry row IS a settlement record: an operation the document left
    // unannotated (paid:false) that has real settled payments is buyable —
    // observed truth beats the doc's silence. An explicit zero price stays free.
    ...(b.price != null && b.price > 0 ? { paid: true } : o.paid !== undefined ? { paid: o.paid } : {}),
    // The payTo the origin's own operation names wins over the one the
    // registry recorded, network by network, like the price above: a seller
    // that moved wallets is paid at the new one, and the registry's address is
    // a record of where an earlier payment went (see payToSourceOf). The
    // registry's address still fills a network the operation names nothing on.
    ...(() => {
      const own = Object.entries(o.payToByNetwork || {}).filter(([, a]) => typeof a === "string" && a);
      if (!own.length) return {};
      const sources = {};
      for (const net of Object.keys(bazaar.payToByNetwork || {})) sources[net] = payToSourceOf(bazaar, net);
      for (const [net] of own) sources[net] = "origin";
      return { payToByNetwork: { ...(bazaar.payToByNetwork || {}), ...Object.fromEntries(own) }, payToSourceByNetwork: sources };
    })(),
  });
  };
  // The seller's operation for registry row `b`, or a falsy value: by verb and
  // route when the registry states the verb, by route alone (undefined when
  // unknown, null when ambiguous) when it guessed.
  const operationFor = (b) => {
    if (b?.methodInferred) return byRoute.get(b.route);
    return exact.get(`${b?.method} ${b?.route}`);
  };
  const mergeRow = (b) => {
    // A stated verb joins only on verb plus route; only a guessed verb may
    // join on the route by itself.
    const o = operationFor(b);
    if (o) { used.add(o); return enrich(b, o, b.route); }
    // Per-instance collapse, indexed operations first: the first instance
    // becomes the operation's row (templated route, registry payment truth);
    // every further instance of the same operation is dropped.
    const t = templateMatch(b, templatedOps);
    if (t) {
      if (used.has(t)) return null;
      used.add(t);
      return enrich(b, t, t.route);
    }
    // Instances of operations the document declares but we do not index
    // (unannotated in an annotated doc, deprecated): real settlements, so
    // keep exactly ONE representative row per operation, on the templated
    // route so it reads as the operation rather than one UUID of it.
    const d = templateMatch(b, docTemplates);
    if (d) {
      const key = `${d.method} ${d.route}`;
      if (collapsedDocRows.has(key)) return null;
      const row = withoutRegistryContracts(b);
      row.route = d.route;
      row.slug = templateRouteSlug(d.route);
      collapsedDocRows.set(key, row);
      return row;
    }
    return withoutRegistryContracts(b);
  };
  const merged = [];
  for (let i = 0; i < bazaarTools.length; i++) {
    if (i && i % FALLBACK_STEP_ROWS === 0) yield;
    const row = mergeRow(bazaarTools[i]);
    if (row) merged.push(row);
  }
  for (const o of openapiTools) if (!used.has(o)) merged.push(o);
  return merged;
}

// Record a crawl outcome and roll the per-seller history window. `prev` is the
// existing cache entry (may be undefined on first crawl). Returns the new
// history array so the caller can derive a health score from it.
function rollHistory(prev, ok) {
  const h = Array.isArray(prev?.history) ? prev.history.slice(-(HEALTH_WINDOW - 1)) : [];
  h.push(ok ? 1 : 0);
  return h;
}

// Does this seller's PAYWALL actually work?
//
// Crawl health measures one thing: did /.well-known/x402 parse. A seller whose
// every paid route answers 500 scores a perfect 1.0 and reads as healthy,
// because the manifest is free and the paywall is never touched. That is not
// hypothetical - a seller with ~49k claimed lifetime calls sat at health 1 in
// our index while every paid route returned
// "no supported payment kinds loaded from any facilitator".
//
// One unpaid request per seller per crawl. It costs the seller nothing (an
// unpaid 402 is the normal way to read a price) and it is the only signal that
// distinguishes "serving" from "serving its brochure".
//
// Recorded SEPARATELY from `history` on purpose: crawl health drives routing
// and is already tuned, and folding a new failure mode into it would silently
// re-rank the whole index. This reports; it does not re-weight.
// Bounded per cycle. The first version probed EVERY seller on EVERY crawl,
// which doubled the crawler's outbound requests across ~2,250 origins — a cost
// I noted in passing instead of sizing, and it lands on third parties as well
// as on us. A rotating cap keeps total outbound near 1x while still covering
// the whole index over successive cycles: every seller is probed eventually,
// none is probed every time.
const PAYWALL_PROBES_PER_CYCLE = Math.max(0, Number(process.env.X402_PAYWALL_PROBES_PER_CYCLE ?? 25));
let paywallProbeCursor = 0;
/** Round-robin: is this seller's turn to be probed on this cycle? */
function paywallProbeDue() {
  if (PAYWALL_PROBES_PER_CYCLE === 0) return false; // 0 disables it entirely
  return paywallProbeCursor++ % Math.max(1, Math.ceil(cache.size / PAYWALL_PROBES_PER_CYCLE) || 1) === 0;
}

// A FAILED VERDICT EXPIRES. The rotation above reaches each seller about once
// every (sellers / probes per cycle) cycles, days apart across the index, and
// nothing else re-read a stored verdict, so a seller that fixed its paywall
// (or re-registered) kept the old failure until its rotation slot came round.
// A failed verdict older than the window is re-probed by the next crawl that
// visits the origin, from a budget of its own per cycle (the visiting order
// rotates, so the budget reaches every expired seller over a few cycles); one
// that keeps failing is stamped again and waits a whole window. A failed
// verdict measured on a documentation template (a path with a placeholder,
// which no seller answers with a 402) measured nothing, so it is expired too.
// A passing verdict stays on the rotation. X402_PAYWALL_PROBES_PER_CYCLE=0
// still switches every paywall probe off.
const PAYWALL_FAILED_RECHECK_MS = (() => {
  const h = Number(process.env.X402_PAYWALL_FAILED_RECHECK_HOURS);
  return (Number.isFinite(h) && h > 0 ? h : 24) * 3_600_000;
})();
const PAYWALL_RECHECKS_PER_CYCLE = (() => {
  const n = Number(process.env.X402_PAYWALL_RECHECKS_PER_CYCLE);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 25;
})();
let paywallRecheckBudget = PAYWALL_RECHECKS_PER_CYCLE;
/** Was this stored failure taken at a URL that is still a template? */
function paywallVerdictOnTemplate(pw) {
  if (typeof pw?.url !== "string") return false;
  try { const u = new URL(pw.url); return URL_TEMPLATE_RE.test(u.pathname + u.search); } catch { return false; }
}
/** Is this stored paywall verdict a failure due a fresh probe? A missing
 *  verdict is the rotation's business; a passing one is not expired here. */
export function paywallVerdictExpired(pw, now = Date.now(), windowMs = PAYWALL_FAILED_RECHECK_MS) {
  if (!pw || typeof pw !== "object") return false;
  // A stored failure with no HTTP status was our probe not completing, kept
  // as a failure by an earlier build: due again now. A probe that read no
  // verdict (paywallUnknown) is due again after the same window as a failure,
  // so it never takes the re-check budget from one every cycle.
  if (pw.ok === false && !(Number(pw.status) > 0)) return true;
  if (pw.ok !== false && pw.unknown !== true) return false;
  if (paywallVerdictOnTemplate(pw)) return true;
  const at = Number(pw.at);
  return !(at > 0) || now - at >= windowMs;
}
/** Did this seller's paywall route answer our bare request with a refusal of
 *  its shape (a 400, 415 or 422: no verdict) inside the per-route interval
 *  (ROUTE_PROBE_MIN_INTERVAL_MS)? Asking again would read the same answer,
 *  and until now the re-check window asked it daily. Nothing else is held
 *  here: a passing verdict stays on the rotation (the reputation record's
 *  paywall metric needs its samples, src/seller-reputation.js), a failed one
 *  keeps its re-check window, and a probe of ours that did not complete or
 *  one taken at a template path is asked again as before. */
export function paywallShapeRefusalHeld(pw, now = Date.now()) {
  if (!(ROUTE_PROBE_MIN_INTERVAL_MS > 0) || !pw || typeof pw !== "object") return false;
  const at = Number(pw.at);
  if (!(at > 0) || now - at >= ROUTE_PROBE_MIN_INTERVAL_MS) return false;
  return pw.unknown === true && Number(pw.status) > 0 && !paywallVerdictOnTemplate(pw);
}
/** Was this seller's last paywall reading a POST that carried its own
 *  example body and did not read a 402, inside the per-route interval
 *  (ROUTE_PROBE_MIN_INTERVAL_MS)? With the paywall down, that body may have
 *  run the seller's operation unpaid; it is not sent again sooner than the
 *  live-402 quote probe would send it (one unpaid read per route per
 *  interval). A registration still probes at once. */
export function paywallExampleRunHeld(pw, now = Date.now()) {
  if (!(ROUTE_PROBE_MIN_INTERVAL_MS > 0) || !pw || typeof pw !== "object" || pw.probeBody !== "example" || pw.ok === true) return false;
  const at = Number(pw.at);
  return at > 0 && now - at < ROUTE_PROBE_MIN_INTERVAL_MS;
}
/** Does THIS crawl of the origin probe its paywall? `force` is an explicit
 *  re-registration (bounded upstream by the per-origin forced-crawl window);
 *  an expired failure spends the per-cycle re-check budget; otherwise the
 *  rotation decides. */
function paywallProbeTurn(prev, { force = false, now = Date.now(), tools = null, origin = null } = {}) {
  if (PAYWALL_PROBES_PER_CYCLE === 0) return false;
  if (force) return true;
  // Read once a week, like its price reads, whatever the rotation or an
  // expired failure would make due (readThisWeekAboveRouterCaps).
  if (tools && paywallReadThisWeekAboveRouterCaps(prev, tools, now)) return false;
  // A check the route refused for the shape of our request is not repeated
  // inside the per-route interval, though the re-check window comes round.
  if (paywallShapeRefusalHeld(prev?.paywall, now)) return false;
  if (paywallExampleRunHeld(prev?.paywall, now)) return false;
  if (paywallRecheckBudget > 0 && paywallVerdictExpired(prev?.paywall, now)) { paywallRecheckBudget--; return true; }
  // The rotation first, so its cursor moves exactly as it would without the
  // scoring reads below and every other seller keeps its turn.
  if (paywallProbeDue()) return true;
  if (paywallScoringBudget > 0 && paywallScoringTurn(prev, origin, now)) { paywallScoringBudget--; return PAYWALL_SCORING_TURN; }
  return false;
}
// A SELLER BELOW ITS PAYWALL MINIMUM IS READ DAILY. The reputation record
// scores paywallUptime only past MIN_SAMPLES.paywallUptime readings in its
// window (src/seller-reputation.js), and the rotation reads a seller days
// apart, so a seller with a working paywall and one reading waited about a
// month to score. A seller that holds a reading and has fewer than the
// minimum is read again once PAYWALL_SCORING_MIN_GAP_MS has passed since its
// last reading (whatever it read), from PAYWALL_SCORING_PER_CYCLE reads per
// cycle (src/crawl-cadence.js), refilled with the re-check budget; the
// visiting order rotates, so the budget reaches every such seller. At the
// minimum it is the rotation's again. A seller with no reading at all is the
// rotation's (and a registration's) to read first. The holds above still
// apply, and X402_PAYWALL_PROBES_PER_CYCLE=0 still stops every probe.
const PAYWALL_SCORING_TURN = "scoring";
let paywallScoringBudget = PAYWALL_SCORING_PER_CYCLE;
/** Is this seller due a scoring read now? Pure apart from the reputation
 *  lookup, which reads this process's loaded record. */
export function paywallScoringTurn(prev, origin, now = Date.now()) {
  const at = Number(prev?.paywall?.at);
  if (!(at > 0) || now - at < PAYWALL_SCORING_MIN_GAP_MS) return false;
  return typeof origin === "string" && paywallBelowMinimum(origin, { now });
}
/** Test seam: the rotation cursor and the re-check and scoring budgets. */
export function __resetPaywallProbeForTest({ cursor = 0, recheckBudget = PAYWALL_RECHECKS_PER_CYCLE, scoringBudget = PAYWALL_SCORING_PER_CYCLE } = {}) {
  paywallProbeCursor = cursor;
  paywallRecheckBudget = recheckBudget;
  paywallScoringBudget = scoringBudget;
}
/** Test seam: one crawl's paywall decision for `prev` at `now`, as the crawl
 *  takes it (true, "scoring" or false), and the budgets left. */
export function __paywallProbeTurnForTest(prev, opts) { return paywallProbeTurn(prev, opts); }
export function __paywallBudgetsForTest() { return { recheck: paywallRecheckBudget, scoring: paywallScoringBudget, cursor: paywallProbeCursor }; }

// How many priceless routes we will quote-probe per seller per crawl. The
// crawl runs every 30 minutes across ~2,200 origins, so this is the difference
// between "we learn a catalogue's prices within the hour" and "we hammer a
// stranger's server". A route that gets priced is never probed again (it has a
// price); one that cannot be priced backs off through probeDue like every
// other path. See the #645 note below on why per-PATH backoff matters.
const LIVE_QUOTE_PROBES_PER_CRAWL = Number(process.env.LIVE_QUOTE_PROBES_PER_CRAWL || 15);
// GLOBAL ceiling per crawl CYCLE, not just per seller. Three per seller sounds
// gentle until you multiply: roughly a third of indexed rows carry no price, so
// a per-seller-only limit fires thousands of outbound requests every cycle
// across the whole index - which is issue #645 rebuilt with a different label.
// Per-route backoff eventually quiets the sellers who never answer 402, but
// "eventually" is the first several cycles, and the seller feels those. This
// bounds the whole cycle; the rest simply wait their turn on the next one.
// The global cap is a BLAST-RADIUS control, not a politeness control, so it
// belongs high.
//
// What protects a seller is the PER-SELLER cap and per-route backoff: whatever
// this number is, one origin feels at most LIVE_QUOTE_PROBES_PER_CRAWL requests
// per cycle, and only until its routes are priced. That is the number the #645
// lesson was about - 686 requests to ONE origin for a fact we already knew.
// Spreading a larger total across many DIFFERENT hosts is a different thing
// entirely, and the crawl already fetches four discovery paths per origin per
// cycle.
//
// Setting it low did not make us polite, it made us slow and unfair: at 240 the
// budget was consumed by whoever came first, a full rotation took hours, and a
// seller with a few dozen routes would have waited most of a day to be priced.
// At 4000 every unpriced seller is reached every cycle, so a 30-route seller is
// fully priced in about half an hour, and each of them still sees at most
// LIVE_QUOTE_PROBES_PER_CRAWL requests per cycle. The env override remains for throttling if a real cost
// ever shows up.
const LIVE_QUOTE_PROBES_PER_CYCLE = Number(process.env.LIVE_QUOTE_PROBES_PER_CYCLE || 10000);
let liveQuoteBudget = LIVE_QUOTE_PROBES_PER_CYCLE;
// The rotation index: the per-cycle visiting order and the per-operator slice
// both turn on it. It lived only in memory, so every deploy started it at 0,
// and with a deploy every few hours the rotation never got past the first
// few slices of a large operator's list: the origins at its tail were due on
// a cycle number no process lived long enough to reach, and stayed unread for
// days. It is one small document now (the file on the volume, the row with a
// database) and is advanced by a read-modify-write, so a boot resumes where
// the last cycle stopped and a second container that takes the crawl lease
// continues from the stored count, not from its own stale memory.
export const CRAWL_CYCLE_FILE = process.env.CRAWL_CYCLE_FILE || "/data/x402-crawl-cycle.json";
let crawlCycle = 0;
const cycleOf = (b) => { if (b === null || b === undefined) return null; const n = Number(typeof b === "object" ? b.cycle : b); return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null; };
/** Read the stored rotation index (never moves it backwards). */
export function loadCrawlCycle() {
  const d = docFor(CRAWL_CYCLE_FILE);
  const apply = (b) => { const n = cycleOf(b); if (n !== null && n > crawlCycle) crawlCycle = n; };
  if (d.backend === "pg") return trackStoreReady(d.load(null, { onLoad: apply }));
  apply(d.loadSync(null));
  return Promise.resolve();
}
/** The rotation index as this process holds it. */
export function currentCrawlCycle() { return crawlCycle; }
/**
 * Move the rotation on by one and store it. The stored count is read first,
 * so a cycle another container ran since this one last looked is counted;
 * when the store cannot be written the count still advances in memory, so a
 * cycle is never repeated within one process.
 */
export async function advanceCrawlCycle() {
  const d = docFor(CRAWL_CYCLE_FILE);
  const r = await d.update((b) => ({ cycle: Math.max(cycleOf(b) ?? 0, crawlCycle) + 1, at: new Date().toISOString() }), { fallback: null }).catch(() => null);
  const n = r?.ok ? cycleOf(r.body) : null;
  crawlCycle = n !== null && n > crawlCycle ? n : crawlCycle + 1;
  return crawlCycle;
}

/**
 * Learn price + networks from a live 402 for rows that have neither.
 *
 * THE DEFECT (reported by a seller, 2026-08-07): a manifest may list
 * `resources` as bare URL strings, which carry no price, and probePaywall -
 * the only thing that talks to a seller's endpoint - filters on
 * `Number(t.price) > 0`. So a priceless row was never probed, and probing is
 * the only thing that could have given it a price. Their 39 endpoints indexed
 * at price:null while every one returned a textbook 402 on POST. Across the
 * index that same day: 146 of 500 sellers had zero priced rows.
 *
 * Only ever ADDS information: a row that already has a price is skipped, and a
 * probe that cannot produce a quote leaves the row exactly as it was.
 */
/**
 * Was this row's verification stamp earned by this row's own verb?
 *
 * The probe records the verb whose 402 it read (networksVerifiedMethod) beside
 * every networksVerifiedAt it writes, so a stamp is evidence about that verb's
 * row and no other. A stamp that names no verb was written before 2026-09-28,
 * when carry-forward still unioned one verb's read into a declared sibling on
 * the same path: the other verb's chains, its stamp and its Base payTo, filed
 * as the sibling's own. Such a stamp cannot be told from one the row earned, so
 * it is not carried as a verified read, and the row takes one fresh read of its
 * own (networksNeedLiveVerify, quoteIsStale) instead of keeping it for good.
 */
function stampIsOwn(r) {
  return Number(r?.networksVerifiedAt) > 0
    && typeof r?.networksVerifiedMethod === "string"
    && r.networksVerifiedMethod.toUpperCase() === String(r?.method || "GET").toUpperCase();
}

/**
 * Carry forward quotes (and verified chain reads) we already learned from a
 * live 402.
 *
 * Every crawl REBUILDS `tools` from the seller's catalogue, and the catalogue is
 * exactly the surface that has no price - that is the whole reason the live
 * probe exists. So without this, each cycle threw away everything the previous
 * cycle learned and re-learned at most LIVE_QUOTE_PROBES_PER_CRAWL routes.
 * A seller with 39 routes could never accumulate: the count oscillated near
 * zero forever and the feature looked like it worked while achieving nothing.
 * Observed live - two routes priced, then zero after the next crawl.
 *
 * Learning a quote can CORRECT the method (a catalogue that said GET for a
 * POST-only endpoint), which is why a route-only fallback sits beside the
 * method-qualified key: without it the key would miss the row it just fixed.
 */
export function carryForwardLearnedQuotes(tools, prev) {
  return runSteps(carryForwardLearnedQuotesSteps(tools, prev));
}
// The same carry in steps of FALLBACK_STEP_ROWS rows, for the crawl's lane.
// Each row is carried from the remembered rows alone, never from another
// current row, so a turn between two steps (or a list carried in pieces)
// gives every row what one pass over the whole list would.
function* carryForwardLearnedQuotesSteps(tools, prev) {
  const learned = learnedRowsOf(prev);
  if (!learned) return tools;
  for (let i = 0; i < tools.length; i++) {
    if (i && i % FALLBACK_STEP_ROWS === 0) yield;
    carryLearnedOnto(tools[i], learned);
  }
  return tools;
}
const learnedQuote = (r) => r?.quoteSource === "live-402" || r?.quoteSource === "live-200";
/** The remembered rows of `prev` a carry reads: { exact, byRoute }, or null when it holds none. */
function learnedRowsOf(prev) {
  // Keyed by METHOD + route, with a route-only fallback for the price and
  // networks. Until 2026-09-02 the map was keyed by route alone and the
  // remembered row's VERB was stamped onto every current row on that route,
  // so a path with GET and POST (one seller: 86 such paths in the first 500
  // rows) came out as two GETs - the POST operation mislabelled, and a seller
  // whose POST route rejects GET would answer 405 to every buyer we sent and
  // be recorded as broken by us. A remembered verb may only replace a verb
  // the current row INFERRED (a manifest or llms.txt entry that named none);
  // a declared verb is the seller's own statement and stands.
  //
  // Two kinds of remembered row. A LEARNED QUOTE (live-402, or the live-200
  // retirement of one) carries its price, chains, payTo and verb. A VERIFIED
  // READ is a row whose chains a live 402 confirmed (networksVerifiedAt) while
  // its PRICE stayed the origin's own declaration: such a row is deliberately
  // never re-stamped live-402 (the 2026-08-29 ratchet fix), so until
  // 2026-09-28 the first probe-less rebuild after the read copied its chains
  // and payTo once, without the verification stamp, and the second rebuild
  // found nothing "learned" to carry at all. Every origin-priced seller whose
  // document names no chains flapped between settlement_required and
  // network_unknown, and the payTo the Base scan reads flapped with it. A
  // verified read now carries its chains, payTo, domain observation, verb
  // correction and verification stamp - never a price, never a quoteSource -
  // so the origin's price still wins and the weekly re-verify
  // (networksNeedLiveVerify) keeps its own clock. A verified read is admitted
  // only when its stamp names its own verb (stampIsOwn): a stamp written before
  // the verb was recorded may be another verb's read, and carrying it would
  // keep that verb's chains and Base payTo on this row for good.
  const verifiedRead = (r) => stampIsOwn(r) && Array.isArray(r?.networks) && r.networks.length > 0;
  const learnedExact = new Map();
  const learnedByRoute = new Map();
  for (const t of prev?.tools || []) {
    if (typeof t?.route !== "string" || !(learnedQuote(t) || verifiedRead(t))) continue;
    // A learned quote is never displaced by a verified read on the same key,
    // so admitting verified reads cannot change which row the older rules
    // pick; among learned quotes the previous order stands (last wins on the
    // exact key, first wins on the route).
    const key = `${String(t.method || "GET").toUpperCase()} ${t.route}`;
    const heldExact = learnedExact.get(key);
    if (!heldExact || learnedQuote(t) || !learnedQuote(heldExact)) learnedExact.set(key, t);
    const heldRoute = learnedByRoute.get(t.route);
    if (!heldRoute || (!learnedQuote(heldRoute) && learnedQuote(t))) learnedByRoute.set(t.route, t);
  }
  return learnedExact.size ? { exact: learnedExact, byRoute: learnedByRoute } : null;
}
/** A live read's word on a required extension the router's buyer cannot
 *  fill: recorded when the 402 declares one, removed when it does not. */
function applyUnfillableExtension(row, observed) {
  if (observed && typeof observed === "object") row.unfillableExtension = { ...observed };
  else if (Object.hasOwn(row, "unfillableExtension")) delete row.unfillableExtension;
}
/** Carries what `learned` (learnedRowsOf) remembers onto one current row, in place. */
function carryLearnedOnto(t, { exact: learnedExact, byRoute: learnedByRoute }) {
  {
    const exact = learnedExact.get(`${String(t.method || "GET").toUpperCase()} ${t.route}`);
    const hit = exact || learnedByRoute.get(t.route);
    if (!hit) return;
    const fromQuote = learnedQuote(hit);
    // A route-level hit may change a current row's verb in exactly two cases:
    // the row INFERRED its verb (named none), or the hit is a recorded
    // CORRECTION of this very verb (the probe saw it fail and the other answer).
    const correctsVerb = !exact && hit.method && hit.method !== t.method
      && (t.methodInferred === true || hit.methodCorrectedFrom === String(t.method || "GET").toUpperCase());
    // A read is evidence about ITS OWN row: the same verb, or the verb it
    // recorded correcting (or the verb an inferred row adopts from it). A
    // sibling verb on the path was never read, so a verified read carries
    // nothing to it, and a learned quote carries it only the route-level price
    // and, onto a row with no chains of its own, the chains (see below).
    const ownRead = Boolean(exact) || correctsVerb;
    if (!fromQuote && !ownRead) return;
    // ...and the hit's chains, stamp, payTo and domain are this row's own only
    // when its stamp was earned by its own verb (stampIsOwn). A verified read
    // is admitted only on that condition; a learned quote may still carry a
    // stamp written before the verb was recorded, and an exact key does not
    // prove that stamp is this verb's: until 2026-09-28 carry-forward itself
    // filed a sibling verb's read on this row, under this row's key.
    const readIsOwn = ownRead && stampIsOwn(hit);
    const hitRead = Number(hit.networksVerifiedAt) > 0 && Array.isArray(hit.networks) && hit.networks.length > 0;
    const rowHasChains = Array.isArray(t.networks) && t.networks.length > 0;
    // A read that would have been this row's by key but cannot be attributed
    // to its verb, on a row with chains of its own: its chains, payTo and
    // domain are withheld below, so the row must be read again to get them
    // back (a row with no chains takes the chains and payTo by the older
    // price-and-networks rule and loses only the stamp).
    const withheldRead = ownRead && !readIsOwn && hitRead && rowHasChains;
    if (exact && Number(hit.liveProvenAt) > 0) t.liveProvenAt = hit.liveProvenAt;
    if (hit.quoteSource === "live-200") {
      // A RETIREMENT is carried the way a quote is: the rebuilt row (which the
      // Bazaar merge may have priced again from its settlement snapshot) reads
      // free until the origin declares a price or the retirement ages past the
      // quote window - after which the row is a probe candidate anyway and the
      // live route decides again. Exact verb only: a retired GET says nothing
      // about a POST on the same path.
      if (exact && !isPricedAboveZero(t.originDeclaredPrice) && Number(hit.quoteRetiredAt) > 0 && Date.now() - Number(hit.quoteRetiredAt) < QUOTE_MAX_AGE_MS) {
        t.price = null; t.paid = false;
        t.quoteSource = "live-200"; t.quoteRetiredAt = hit.quoteRetiredAt; t.quoteObservedAt = hit.quoteObservedAt;
      } else if (exact && !isPricedAboveZero(t.originDeclaredPrice) && !isPricedAboveZero(t.price) && isObservedFree(hit)) {
        // An observed-free route carries its observation across the rebuild.
        t.paid = false;
        t.quoteSource = "live-200"; t.freeObservedAt = hit.freeObservedAt; t.quoteObservedAt = hit.quoteObservedAt;
      }
      return;
    }
    // A carried-forward quote FILLS A GAP; it never overrides what this crawl
    // just read from the origin. `originDeclaredPrice` is set by the OpenAPI
    // merge above, so a route the origin priced today keeps that number even
    // when an older live-402 learned a different one (2026-08-29: the stale
    // amount was filling the fresh row and then being re-stamped "live-402",
    // which made a nine-day-old price look freshly observed).
    const originPricedThisCrawl = isPricedAboveZero(t.originDeclaredPrice);
    // Only a learned QUOTE fills a price: a verified read's price was the
    // origin's own declaration, and if the origin has stopped declaring it the
    // honest state is "unpriced" (a probe candidate), not a remembered figure
    // relabelled as learned.
    if (fromQuote && !isPricedAboveZero(t.price) && !originPricedThisCrawl && isPricedAboveZero(hit.price)) {
      t.price = hit.price;
      t.quoteCarriedForward = true;
      // A quote whose read was withheld is carried without its age, so
      // quoteIsStale reads it as due once ("never stamped: refresh once") and
      // the next probe restores what was withheld, stamped with its own verb.
      // (An origin-priced row is due through networksNeedLiveVerify instead,
      // and a row already priced carries no age from the hit in any case.)
      if (hit.quoteObservedAt && !withheldRead) t.quoteObservedAt = hit.quoteObservedAt;
    } else if (fromQuote && isPricedAboveZero(t.price) && !originPricedThisCrawl && Number(hit.quoteObservedAt) > 0 && !withheldRead
        && priceToMicroUsd(t.price) === priceToMicroUsd(hit.price)) {
      // A row the rebuild priced from a document that is not the origin's
      // declaration (a registry's settlement snapshot, a label) at the very
      // amount the live 402 quoted: the quote confirmed that price, so its age
      // rides with it. Without the age the row was stamped "live-402" below
      // with none, which quoteIsStale reads as never observed, so every crawl
      // asked the route again. A price that differs from the quote stays due.
      t.quoteObservedAt = hit.quoteObservedAt;
    }
    // Did this row just take its chains from the hit? A row with no chains of
    // its own takes a learned quote's chains through the route fallback (the
    // older price-and-networks rule); the domain and payTo below describe those
    // chains, so they ride with them.
    let tookChains = false;
    // The chains this crawl's own documents named for the row, before any
    // remembered chain joins them (see the record after these branches).
    const ownChains = Array.isArray(t.networks) ? [...t.networks] : [];
    if (!rowHasChains && Array.isArray(hit.networks) && hit.networks.length) {
      t.networks = [...hit.networks];
      tookChains = true;
      // The verification stamp travels with the chains it verified, onto the
      // row it belongs to (same verb, or the verb it recorded correcting),
      // with the verb that earned it. This branch used to drop it, so the next
      // rebuild saw an unverified row.
      if (readIsOwn) { t.networksVerifiedAt = hit.networksVerifiedAt; t.networksVerifiedMethod = hit.networksVerifiedMethod.toUpperCase(); }
    } else if (readIsOwn && Array.isArray(hit.networks) && hit.networks.length) {
      // A VERIFIED live read outranks a manifest claim: union the chains the
      // 402 actually offered into the freshly rebuilt (manifest-shaped) row,
      // and carry when they were verified so the weekly re-read keeps its clock.
      // Own row only, like the stamp above. A declared sibling verb that
      // already names chains in the seller's document was never read: until
      // 2026-09-28 it took the other verb's chains and stamp here, and, once
      // verified reads were carried, kept them rebuild after rebuild as its own
      // "verified read" - hidden from its own weekly read, and listing the
      // other verb's chains (and, below, its Base payTo) as the sibling's.
      // Rows written that way are still in the persisted cache, stamped with
      // no verb, which is why the gate is readIsOwn and not ownRead.
      t.networks = [...new Set([...(t.networks || []), ...hit.networks])];
      t.networksVerifiedAt = hit.networksVerifiedAt;
      t.networksVerifiedMethod = hit.networksVerifiedMethod.toUpperCase();
    }
    // Remember which of the row's chains its documents named, whenever a
    // remembered chain has joined them: a later live re-read keeps those and
    // replaces the rest with what the 402 offers then (applyLiveNetworks), so
    // a chain the seller withdraws from its 402 leaves the row instead of
    // being carried forever. Kept when already present: a row object reused
    // unchanged from an earlier crawl (an OpenAPI 304) already holds its own.
    if (!Array.isArray(t.documentedNetworks) && (t.networks || []).some((n) => !ownChains.includes(n))) t.documentedNetworks = ownChains;
    // The domain observation and the payTo describe the chains of the read
    // they came from, so they ride only where those chains do: onto the read's
    // own row, or onto a row that just took the hit's chains.
    const carriesPayment = readIsOwn || tookChains;
    // The domain observation rides with the verified read it came from: a
    // manifest-shaped rebuild has no accepts of its own, and without this the
    // label would forget a wrong-domain seller on every crawl.
    if (carriesPayment && !t.evmDomainByNetwork && hit.evmDomainByNetwork && typeof hit.evmDomainByNetwork === "object") t.evmDomainByNetwork = { ...hit.evmDomainByNetwork };
    // A required extension the router's buyer cannot fill rides the same way:
    // only a live 402 records it, so a rebuilt row would otherwise lose it.
    if (carriesPayment && !t.unfillableExtension && hit.unfillableExtension && typeof hit.unfillableExtension === "object") t.unfillableExtension = { ...hit.unfillableExtension };
    // The payTo the live 402 named rides forward the same way, per network,
    // filling a GAP only: a manifest-shaped rebuild names no wallet on a
    // bare-string resource, and without this every crawl would forget the one
    // address the Base scan needs. A network the rebuilt row already carries a
    // payTo for keeps it (the origin's own current document, read this crawl).
    if (carriesPayment && hit.payToByNetwork && typeof hit.payToByNetwork === "object") {
      const remembered = Object.entries(hit.payToByNetwork).filter(([, addr]) => typeof addr === "string" && addr);
      // The spread ORDER is the whole rule: what this crawl read from the
      // origin wins, the remembered address fills the rest. Filtering the
      // remembered entries as well would make each guard unkillable by the
      // other, so a test could not tell either of them from a no-op.
      // One exception, by SOURCE rather than by order (2026-10-03): a payTo
      // this crawl took only from a REGISTRY row does not outrank a
      // remembered address the origin itself named (its live 402 or its own
      // documents). A Bazaar row is rebuilt into every crawl, so without this
      // the wallet a seller had left came back on the first crawl after a
      // re-registration had read the new one from the live 402.
      if (remembered.length) {
        const current = t.payToByNetwork || {};
        const next = { ...current }, sources = {};
        for (const net of Object.keys(current)) sources[net] = payToSourceOf(t, net);
        for (const [net, addr] of remembered) {
          const hitSource = payToSourceOf(hit, net);
          if (!current[net] || (sources[net] === "registry" && ownPayToSource(hitSource))) {
            next[net] = addr; sources[net] = hitSource;
          }
        }
        t.payToByNetwork = next;
        t.payToSourceByNetwork = sources;
      }
    }
    // Verb change: see correctsVerb above. A learned verb that simply answered
    // on its own row is not evidence about a sibling verb - that reading is
    // what mislabelled one seller's POST rows.
    if (correctsVerb) {
      if (hit.methodCorrectedFrom) t.methodCorrectedFrom = hit.methodCorrectedFrom;
      t.method = hit.method; t.methodInferred = false;
      // The live proof belongs to the verb that answered, so it travels with
      // the correction the way the verification stamp does. Carried on exact
      // hits only until 2026-09-28, which lost it on the first rebuild of every
      // corrected row (the rebuilt row states the wrong verb, so it never
      // matches exactly).
      if (Number(hit.liveProvenAt) > 0) t.liveProvenAt = hit.liveProvenAt;
    }
    // Only claim "live-402" for a price this crawl is actually standing behind:
    // a row the origin priced today is origin-declared, not live-learned, and a
    // verified read never carried a learned price at all.
    if (fromQuote && !originPricedThisCrawl) t.quoteSource = "live-402";
  }
}

/** Does the amount we hold disagree materially with what the origin declared
 *  this crawl? Used to spend a live-402 probe on a route we would otherwise
 *  skip, so a price CUT is learned instead of ratcheting. Deliberately a
 *  RATIO test: a rounding difference is not worth a probe, a 2x is. */
const QUOTE_DRIFT_FACTOR = Number(process.env.QUOTE_DRIFT_FACTOR) || 2;
/** Has a learned quote gone unverified for long enough to re-ask the seller?
 *  The drift test above only fires when the origin DECLARES a price, and most
 *  crawled sellers publish none - for them a learned amount would otherwise
 *  stand forever, which is the same ratchet by a quieter route. An unstamped
 *  quote counts as stale once, so pre-existing rows get one refresh. Budgeted
 *  and backed-off like every other probe. */
const QUOTE_MAX_AGE_MS = LIVE_QUOTE_MAX_AGE_MS; // src/crawl-cadence.js (QUOTE_MAX_AGE_MS)
/** Is a per-request row's quote due for a read: stale or missing, or asked
 *  for now (a re-registration)? False for every other row. */
export function perRequestQuoteDue(t, askedNow = false, now = Date.now()) {
  if (!isPricedPerRequest(t)) return false;
  return askedNow || !isPricedAboveZero(t.price) || quoteIsStale(t, now);
}
export function quoteIsStale(t, now = Date.now()) {
  if (t?.quoteSource !== "live-402") return false;
  if (!isPricedAboveZero(t?.price)) return false;
  const at = Number(t?.quoteObservedAt);
  if (!Number.isFinite(at) || at <= 0) return true; // never stamped: refresh once
  return now - at >= QUOTE_MAX_AGE_MS;
}

// A manifest-priced, manifest-networked row was never read live: the crawler
// had nothing to LEARN (price and chains both present), so a seller who added
// a rail to their 402 middleware and not to their manifest stayed listed
// single-chain forever (2026-09-02: live 402 offers Base
// AND Algorand, manifest says Base, our row said Base; reported by the seller
// on issue #1178). One live read, then a weekly one, unions what the 402
// actually offers into the row. Learned quotes have their own clock
// (quoteIsStale); this is the manifest-vs-402 consistency check.
// NETWORKS_VERIFY_AGE_MS: src/crawl-cadence.js
export function networksNeedLiveVerify(t, now = Date.now()) {
  if (!t || t.quoteSource === "live-402") return false;
  if (!isPricedAboveZero(t.price)) return false;
  if (!(Array.isArray(t.networks) && t.networks.length)) return false;
  const at = Number(t.networksVerifiedAt);
  if (!Number.isFinite(at) || at <= 0) return true;
  // A stamp that names no verb, or another verb, is no read of this row's own
  // (stampIsOwn): carry-forward no longer passes such a stamp on, and a row
  // still holding one is read rather than left to the clock.
  if (!stampIsOwn(t)) return true;
  // The stamp's clock covers a row whose PRICE is the origin's own declaration
  // (a live 402 is the other price source, and it returned above). A priced
  // row carrying a stamp but neither is a row whose price came from somewhere
  // no read looked at: the origin stopped declaring and the rebuild took a
  // registry's settlement snapshot, while carry-forward kept the stamp of the
  // read made beside the old declaration. Before verified reads were carried
  // such a row had no stamp and was read on the next crawl; it still is.
  if (!isPricedAboveZero(t.originDeclaredPrice)) return true;
  return now - at >= NETWORKS_VERIFY_AGE_MS;
}

/** Is this row's declared price above every route-execute tier (so the router
 *  never buys it), and was its live 402 read within the quote window? Such a
 *  row is not asked again by the automatic crawl until the window passes. */
export function readThisWeekAboveRouterCaps(t, now = Date.now()) {
  const usd = priceUsdOf(t?.originDeclaredPrice) ?? priceUsdOf(t?.price);
  if (!(usd > 0) || routeExecuteCovers(usd)) return false;
  const lastRead = Math.max(Number(t?.quoteObservedAt) || 0, Number(t?.networksVerifiedAt) || 0, Number(t?.liveProvenAt) || 0);
  return lastRead > 0 && now - lastRead < QUOTE_MAX_AGE_MS;
}

export function priceDisagreesWithOrigin(t) {
  const held = priceUsdOf(t?.price), declared = priceUsdOf(t?.originDeclaredPrice);
  if (!(held > 0) || !(declared > 0)) return false;
  const ratio = held > declared ? held / declared : declared / held;
  return ratio >= QUOTE_DRIFT_FACTOR;
}

/** Per-crawl quote-probe cap for one origin. The polite steady-state is
 * LIVE_QUOTE_PROBES_PER_CRAWL - but an origin with ZERO priced tools is
 * wholly invisible to routing (the resolver only pays priced rows), and at 5
 * per 30-min cycle a new 128-route seller stays unroutable for half a day
 * (measured live 2026-09-01: a seller registered, proven on-chain, and
 * unroutable for hours while the rotation crept). A catalog with nothing
 * priced gets a one-time burst - the seller REGISTERED to be found, and a
 * single burst on a new listing is what they asked for - then drops to the
 * polite cap the moment anything is priced. Pure; exported for the test. */
export function quoteProbeCapFor(tools) {
  const list = Array.isArray(tools) ? tools : [];
  const priced = list.filter((t) => isPricedAboveZero(t?.price)).length;
  const unpriced = list.length - priced;
  // "Zero priced" was the first predicate and it missed the live case: a
  // registry merge had already priced a handful of one seller's 128 rows,
  // so the burst never fired and the catalog stayed 90% invisible. The state
  // that starves a seller is OVERWHELMINGLY unpriced, not perfectly unpriced:
  // burst while at least 20 rows are unpriced and priced rows are under a
  // quarter of the unpriced count, polite cap the rest of the time.
  if (unpriced >= 20 && priced < unpriced / 4) {
    return Math.max(LIVE_QUOTE_PROBES_PER_CRAWL, Number(process.env.NEW_CATALOG_QUOTE_BURST || "60"));
  }
  return LIVE_QUOTE_PROBES_PER_CRAWL;
}

/**
 * Write the payTo a live 402 named, per network, onto an index row. The live
 * read REPLACES what the row held for each network it names (the 402 is the
 * current word on where the origin is paid) and leaves networks it does not
 * name alone; a network the read withdrew from the row loses its payTo in
 * applyLiveNetworks, which runs first.
 * Always a fresh object: manifest rows on one path can share one
 * payToByNetwork, and writing into it would move a sibling's address too.
 */
function applyLivePayTo(row, payToByNetwork) {
  if (!row || !payToByNetwork || typeof payToByNetwork !== "object") return;
  const live = Object.entries(payToByNetwork).filter(([net, addr]) => typeof net === "string" && net && typeof addr === "string" && addr);
  if (!live.length) return;
  row.payToByNetwork = { ...(row.payToByNetwork || {}), ...Object.fromEntries(live) };
  // Stamped, so a later crawl can tell the origin's own live word from a
  // registry's record of an earlier payment (payToSourceOf).
  row.payToSourceByNetwork = { ...(row.payToSourceByNetwork || {}), ...Object.fromEntries(live.map(([net]) => [net, "live"])) };
}

/**
 * Write the chains a live 402 offered onto an index row. The row keeps every
 * chain its own documents name (`documentedNetworks`, recorded by
 * carryForwardLearnedQuotes; a row without the record holds only documented
 * chains and live reads already folded in, all of which are kept) and takes
 * the offered set for the rest: a chain an earlier read found and this one
 * does not is withdrawn, with its payTo. Until 2026-09-28 the read was a pure
 * union, so a chain the seller removed from its 402 stayed listed, with its
 * old wallet, for as long as the route was indexed. A read that names no
 * chain says nothing about chains and changes none. Fresh objects only, like
 * applyLivePayTo: rows on one path can share their arrays.
 */
function applyLiveNetworks(row, liveNetworks) {
  if (!row || !Array.isArray(liveNetworks) || !liveNetworks.length) return;
  const before = Array.isArray(row.networks) ? row.networks : [];
  const documented = Array.isArray(row.documentedNetworks) ? row.documentedNetworks : before;
  const after = [...new Set([...documented, ...liveNetworks])];
  row.networks = after;
  if (!Array.isArray(row.documentedNetworks) && after.some((n) => !documented.includes(n))) row.documentedNetworks = [...documented];
  const withdrawn = before.filter((n) => !after.includes(n));
  if (withdrawn.length && row.payToByNetwork && typeof row.payToByNetwork === "object") {
    const kept = { ...row.payToByNetwork };
    for (const n of withdrawn) delete kept[n];
    row.payToByNetwork = kept;
    if (row.payToSourceByNetwork && typeof row.payToSourceByNetwork === "object") {
      const keptSources = { ...row.payToSourceByNetwork };
      for (const n of withdrawn) delete keptSources[n];
      row.payToSourceByNetwork = keptSources;
    }
  }
}

// WHY a live-402 read learned nothing, counted. Across the index about half of
// all rows miss a chain the seller offers and ~30% have no price (measured
// 2026-09-23); the required-query-parameter case explained only part of it, and
// nothing recorded why the rest fail. Each missed route is filed under the
// outcome of its FIRST attempt (the primary target and verb), and every attempt
// is counted by verb and status, so the dominant cause can be read off prod
// instead of guessed. Counts only: no URL, no origin, no body.
const quoteProbeStats = { since: Date.now(), probed: 0, learned: 0, free: 0, missed: 0, declaredFree: 0, held: 0, missByFirst: {}, attempts: {} };
function bump(map, key) { map[key] = (map[key] || 0) + 1; }
export function probeFailureCode(err) {
  const name = String(err?.name || "");
  const code = String(err?.cause?.code || err?.code || "");
  if (name === "TimeoutError" || name === "AbortError" || /TIMEOUT/.test(code)) return "timeout";
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) return "dns";
  if (/ECONNRESET|UND_ERR_SOCKET/.test(code)) return "reset";
  if (/ECONNREFUSED/.test(code)) return "refused";
  if (/CERT|SSL|TLS|ERR_TLS/i.test(code + " " + String(err?.message || ""))) return "tls";
  if (Number(err?.statusCode) === 400 || /private|public|blocked|not allowed/i.test(String(err?.message || ""))) return "ssrf-blocked";
  return "error";
}
// Up to 20 unreadable-402 shapes, newest kept: host + route + the key names
// of the decoded header and body and the first 160 characters of the body.
// Operator surface only; it exists to name the next format we fail to read.
const unreadable402Samples = [];
function sampleUnreadable402(originUrl, route, header, body) {
  const keysOf = (txt, b64) => {
    try { const o = JSON.parse(b64 ? Buffer.from(String(txt).trim(), "base64").toString("utf8") : String(txt)); return o && typeof o === "object" ? Object.keys(o).slice(0, 12) : typeof o; } catch { return txt ? "unparseable" : null; }
  };
  let host = ""; try { host = new URL(originUrl).host; } catch { /* keep blank */ }
  unreadable402Samples.push({ host, route: String(route).slice(0, 120), headerKeys: header ? keysOf(header, true) : null, bodyKeys: keysOf(body, false), body: String(body || "").slice(0, 160) });
  if (unreadable402Samples.length > 20) unreadable402Samples.shift();
}
export function quoteProbeStatsSnapshot() {
  const top = (m) => Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 25));
  return { since: new Date(quoteProbeStats.since).toISOString(), probed: quoteProbeStats.probed, learned: quoteProbeStats.learned, free: quoteProbeStats.free, missed: quoteProbeStats.missed, declaredFree: quoteProbeStats.declaredFree, held: quoteProbeStats.held, missByFirst: top(quoteProbeStats.missByFirst), attempts: top(quoteProbeStats.attempts), unreadable402Samples: [...unreadable402Samples] };
}
let quoteProbeSummaryAt = Date.now();
function maybeLogQuoteProbeSummary(now = Date.now()) {
  if (now - quoteProbeSummaryAt < 60 * 60_000) return;
  quoteProbeSummaryAt = now;
  const s = quoteProbeStatsSnapshot();
  console.log(`[x402-index] live-402 probe outcomes since ${s.since}: probed ${s.probed}, learned ${s.learned}, missed ${s.missed}; misses by first attempt ${JSON.stringify(s.missByFirst)}`);
}

/** Write a live-402 price onto a row: fills a gap, and replaces a held price
 *  that differs (logged with both figures, so a correction is never silent). */
export function adoptLivePrice(row, livePrice, originUrl = "") {
  if (!row || livePrice == null) return;
  const live = priceToMicroUsd(livePrice);
  if (!(live > 0)) return;
  const held = priceToMicroUsd(row.price);
  if (held === live) return;
  if (held > 0) console.log(`[x402-index] live-402 price: ${originUrl}${row.route} ${microUsdToPrice(held)} -> ${microUsdToPrice(live)} (the route's own 402)`);
  row.price = livePrice;
  delete row.quoteCarriedForward;
}

// AN UNPAID PROBE NEVER RUNS A SELLER'S FREE ENDPOINT. The quote probe exists
// to read a 402 offer, and a paid route answers 402 before its handler runs;
// a free route answers by running, and a free POST may change state (a trial
// key minted, a signup sent, a daily allowance spent). Three rules follow:
//   1. a route the seller's own documents mark free (paid:false, or a price of
//      exactly zero) is never probed: it is listed as declared free;
//   2. a POST is sent only to a route the seller's discovery marks paid (a
//      price, chains or a paid annotation, a registry row, or a listing in the
//      seller's x402 manifest), and after a POST answers anything but a 402 no
//      further body is sent to that route on this probe;
//   3. a route that answered the request itself, and never with a 402, is
//      held for days (quoteRefusedUntil, kept on the row, so it survives a
//      rebuild and a restart), never asked again on every crawl. "Itself" is
//      a success or a refusal of its own (routeAnsweredItself: 2xx, or a 4xx
//      other than 402, its rate limit included), to the row's own verb. A 5xx, a redirect, a
//      timeout or a failed connection says nothing about the route and
//      starts no hold: the next crawl asks again on the usual cadence.
export { QUOTE_REFUSED_BACKOFF_MS, QUOTE_REFUSED_BACKOFF_MAX_MS };
const routePathOf = (route) => String(route || "").split("?")[0].replace(/(?<!\/)\/+$/, "") || "/";
/** The route paths an x402 manifest's rows list, for sellerMarksPaid. */
export function x402ListedRoutes(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const out = new Set();
  for (const r of rows) if (r && typeof r.route === "string") out.add(routePathOf(r.route));
  return out;
}
/** True when the seller's own discovery marks this route paid. `x402Listed`
 *  is the set of route paths the seller's x402 manifest lists, when read. */
export function sellerMarksPaid(t, x402Listed = null) {
  if (!t) return false;
  if (rowDeclaresPayment(t) || isPricedAboveZero(t.originDeclaredPrice)) return true;
  if (t.provenance === "bazaar" || t.provenance === "manifest") return true;
  if (Number(t.networksVerifiedAt) > 0 || t.quoteSource === "live-402") return true;
  return Boolean(x402Listed && typeof x402Listed.has === "function" && x402Listed.has(routePathOf(t.route)));
}
/** True when the seller's own documents mark the route free: paid:false or a
 *  price of exactly zero, with no payment signal beside it. A free reading we
 *  made ourselves (a GET 200, quoteSource live-200) is not the seller's word
 *  and keeps its own rule (isObservedFree). */
export function sellerDeclaresFree(t) {
  if (!t || t.quoteSource === "live-200") return false;
  if (!(t.paid === false || priceToMicroUsd(t.price) === 0)) return false;
  if (t.paid === true || (Array.isArray(t.networks) && t.networks.length > 0) || isPricedAboveZero(t.originDeclaredPrice) || t.provenance === "bazaar") return false;
  return true;
}
/** The routes whose POST the seller marks paid (a POST row of its own marked
 *  paid) and those whose POST it marks free, over one seller's rows: a GET row
 *  may then ask the POST its declared sibling sells, and never one the seller
 *  gives away. */
export function postMarksOf(tools, x402Listed = null) {
  const paid = new Set(), free = new Set();
  for (const o of Array.isArray(tools) ? tools : []) {
    if (!o || typeof o.route !== "string" || String(o.method || "").toUpperCase() !== "POST") continue;
    if (sellerDeclaresFree(o)) free.add(o.route);
    else if (sellerMarksPaid(o, x402Listed)) paid.add(o.route);
  }
  return { paid, free };
}
/** The verbs an unpaid quote probe may use on this row: probeMethodsFor, with
 *  POST only where the seller marks the route's POST paid (the row itself, or
 *  a declared POST sibling on the route) and never where it marks it free. */
export function quoteProbeVerbsFor(t, x402Listed = null, postMarks = null) {
  const verbs = probeMethodsFor(t);
  if (!verbs.includes("POST")) return verbs;
  const route = t?.route;
  const free = sellerDeclaresFree(t) || Boolean(postMarks?.free?.has(route));
  const paid = sellerMarksPaid(t, x402Listed) || Boolean(postMarks?.paid?.has(route));
  return paid && !free ? verbs : verbs.filter((m) => m !== "POST");
}
/** Did this status come from the route itself (rule 3)? A success, or a
 *  refusal of its own; never a 402, a server error or a redirect. */
export const routeAnsweredItself = (status) => Number.isInteger(status) && ((status >= 200 && status < 300) || (status >= 400 && status < 500 && status !== 402));
/** Inside the hold a refused route earned (rule 3). */
export function quoteProbeHeld(t, now = Date.now()) {
  const until = Number(t?.quoteRefusedUntil);
  return Number.isFinite(until) && until > now;
}
// The hold is written on the row, and a crawl rebuilds its rows from the
// seller's documents: each hold the previous entry held is carried onto the
// current row of the same verb and route (exact key), a later hold kept. A
// hold that lapsed within the longest hold is carried too, so a route that
// refuses again is held longer (the refusal count doubles the hold).
function carryQuoteHolds(tools, prevTools, now = Date.now()) {
  if (!Array.isArray(prevTools) || !prevTools.length || prevTools === tools) return;
  let held = null;
  for (const p of prevTools) {
    if (!p || !(Number(p.quoteRefusedUntil) > now - QUOTE_REFUSED_BACKOFF_MAX_MS) || typeof p.route !== "string") continue;
    (held ||= new Map()).set(`${String(p.method || "GET").toUpperCase()} ${p.route}`, p);
  }
  if (!held) return;
  for (const t of tools) {
    if (!t || typeof t.route !== "string") continue;
    const p = held.get(`${String(t.method || "GET").toUpperCase()} ${t.route}`);
    if (!p || p === t || Number(t.quoteRefusedUntil) >= Number(p.quoteRefusedUntil)) continue;
    t.quoteRefusedUntil = Number(p.quoteRefusedUntil);
    t.quoteRefusals = Number(p.quoteRefusals) || 1;
  }
}
function holdRefusedRoute(t, now = Date.now()) {
  const n = Math.min(30, (Number(t.quoteRefusals) || 0) + 1);
  t.quoteRefusals = n;
  t.quoteRefusedUntil = now + Math.min(QUOTE_REFUSED_BACKOFF_MAX_MS, QUOTE_REFUSED_BACKOFF_MS * 2 ** (n - 1));
}
function clearRefusedHold(t) {
  if (!t) return;
  delete t.quoteRefusedUntil;
  delete t.quoteRefusals;
}

// ONE ROUTE, ONE UNPAID REQUEST PASS PER INTERVAL (ROUTE_PROBE_MIN_INTERVAL_MS,
// src/crawl-cadence.js). The rules above each bound one cause of a repeat; a
// route that never yields a price (a server error every time, a 402 we cannot
// read, a price that differs from the seller's documents for good) was still
// asked again on a back-off of hours, counted in process memory, so a restart
// began it again. Each pass is stamped on the row (unpaidAskedAt, kept across
// a rebuild and persisted like the hold) and the scheduled crawl asks the
// route again only once the interval has passed, with two exceptions:
//   - a pass that got no answer of the route's own (a 5xx, a redirect, a
//     connection that did not finish) keeps ONE retry (unpaidRetryAt), so a
//     route that was down for one crawl is priced on the next; a first
//     "no such route" answer keeps one after MISS_CONFIRM_MS, the read that
//     confirms the miss;
//   - a price the seller's documents CHANGED since the pass
//     (unpaidAskedDeclared) and that now differs from the one held is read
//     once: the documents moving is the seller telling us to look.
// A registration (ignoreBudget) asks whatever the stamp says.
const insideRouteInterval = (t, now) => {
  const at = Number(t?.unpaidAskedAt);
  return ROUTE_PROBE_MIN_INTERVAL_MS > 0 && at > 0 && now - at < ROUTE_PROBE_MIN_INTERVAL_MS;
};
/** Is this route's next scheduled unpaid request held to the interval? */
export function routeHeldToInterval(t, now = Date.now()) {
  if (!insideRouteInterval(t, now)) return false;
  const retryAt = Number(t.unpaidRetryAt);
  if (retryAt > 0 && now >= retryAt) return false;
  if (priceDisagreesWithOrigin(t) && priceToMicroUsd(t.originDeclaredPrice) !== (Number(t.unpaidAskedDeclared) || 0)) return false;
  return true;
}
// The stamp is on the row, and a crawl rebuilds its rows: carried onto the
// current row of the same verb and route, like the hold above.
function carryRouteAsks(tools, prevTools, now = Date.now()) {
  if (!(ROUTE_PROBE_MIN_INTERVAL_MS > 0) || !Array.isArray(prevTools) || !prevTools.length || prevTools === tools) return;
  let asked = null;
  for (const p of prevTools) {
    if (!p || typeof p.route !== "string" || !insideRouteInterval(p, now)) continue;
    (asked ||= new Map()).set(`${String(p.method || "GET").toUpperCase()} ${p.route}`, p);
  }
  if (!asked) return;
  for (const t of tools) {
    if (!t || typeof t.route !== "string") continue;
    const p = asked.get(`${String(t.method || "GET").toUpperCase()} ${t.route}`);
    if (!p || p === t || Number(t.unpaidAskedAt) >= Number(p.unpaidAskedAt)) continue;
    t.unpaidAskedAt = Number(p.unpaidAskedAt);
    if (Number(p.unpaidRetryAt) > 0) t.unpaidRetryAt = Number(p.unpaidRetryAt); else delete t.unpaidRetryAt;
    if (Number(p.unpaidAskedDeclared) > 0) t.unpaidAskedDeclared = Number(p.unpaidAskedDeclared); else delete t.unpaidAskedDeclared;
  }
}
/** Stamp one unpaid request pass on its row. Returns whether the pass may
 *  leave a retry owed: false when it was itself the retry, or the interval is off. */
function stampRouteAsk(t, now = Date.now()) {
  if (!(ROUTE_PROBE_MIN_INTERVAL_MS > 0)) return false;
  const wasRetry = insideRouteInterval(t, now) && Number(t.unpaidRetryAt) > 0;
  t.unpaidAskedAt = now;
  delete t.unpaidRetryAt;
  const declared = priceToMicroUsd(t.originDeclaredPrice);
  if (declared > 0) t.unpaidAskedDeclared = declared; else delete t.unpaidAskedDeclared;
  return !wasRetry;
}

export async function enrichLiveQuotes(tools, originUrl, { ignoreBudget = false, maxProbes = null, onProbed = null, deadlineAt = 0, redirectedTo = cache.get(originUrl)?.redirectedTo ?? null, probeExamples = null, candidatePass = null, gated = false, x402Listed = null, laneTurn = null, copyOnWrite = false } = {}) {
  // Requests go to the origin the manifest was redirected to, when the crawl
  // recorded one; every key, mark and log line below stays on the stored key.
  const probeOrigin = probeOriginOf(originUrl, redirectedTo);
  if (!Array.isArray(tools) || !tools.length) return tools;
  // Rows handed in may be the stored ones (a re-price writes them in place,
  // quotes and the gone-route drop included): the origin is marked once the
  // last write has landed, so a persist that ran while the probes were out
  // is followed by one that saves them.
  if (!copyOnWrite) {
    try { return await enrichLiveQuotesBody(tools, originUrl, probeOrigin, { ignoreBudget, maxProbes, onProbed, deadlineAt, redirectedTo, probeExamples, candidatePass, gated, x402Listed, laneTurn, copyOnWrite }); }
    finally { markIndexDirty(originUrl); }
  }
  return enrichLiveQuotesBody(tools, originUrl, probeOrigin, { ignoreBudget, maxProbes, onProbed, deadlineAt, redirectedTo, probeExamples, candidatePass, gated, x402Listed, laneTurn, copyOnWrite });
}
async function enrichLiveQuotesBody(tools, originUrl, probeOrigin, { ignoreBudget, maxProbes, onProbed, deadlineAt, redirectedTo, probeExamples, candidatePass, gated, x402Listed, laneTurn, copyOnWrite }) {
  // copyOnWrite: `tools` are rows a stored entry holds (a read that keeps its
  // rows). The list is a new array, and a row a pass or probe would write is
  // replaced by a copy first, so the stored entry is never written.
  if (copyOnWrite) {
    const held = cache.get(originUrl)?.tools;
    // The carries below write only rows that are not the stored ones; a list
    // that is not the stored one is copied whole.
    tools = held === tools ? tools.slice() : tools.map((t) => (t && typeof t === "object" ? { ...t } : t));
  }
  // The passes over every row before the probes (the gone-route drop, the
  // hold and ask carries, the POST marks and, with no pass runner handed in,
  // the candidate pick) are one stretch, timed as the span `crawl-quote-prep`
  // so a long one names itself. The crawl hands in its lane (`laneTurn`): the
  // stretch then takes a turn of its own instead of the tail of the pass
  // before it, whose span it would otherwise run beside unnamed.
  // Over a long list each pass takes a turn of its own: a collection that is
  // marking lengthens whatever turn it lands in, several times over.
  if (laneTurn) await laneTurn();
  const betweenPasses = laneTurn && tools.length > FALLBACK_PASS_TURN_ROWS ? laneTurn : null;
  let postMarks = null, declaredFree, isCandidate, picked;
  if (betweenPasses) {
    for (const pass of [
      () => dropGoneRoutes(tools, originUrl),
      () => carryQuoteHolds(tools, cache.get(originUrl)?.tools),
      () => carryRouteAsks(tools, cache.get(originUrl)?.tools),
      () => { postMarks = postMarksOf(tools, x402Listed); },
    ]) { laneSpan("crawl-quote-prep", pass); await betweenPasses(); }
  }
  const prepared = laneSpan("crawl-quote-prep", () => {
    if (!betweenPasses) dropGoneRoutes(tools, originUrl);
    if (!tools.length) return false;
    if (!betweenPasses) {
      carryQuoteHolds(tools, cache.get(originUrl)?.tools);
      carryRouteAsks(tools, cache.get(originUrl)?.tools);
      postMarks = postMarksOf(tools, x402Listed);
    }
    declaredFree = (t) => {
      if (!sellerDeclaresFree(t)) return false;
      quoteProbeStats.declaredFree++;
      return true;
    };
    isCandidate =
      (t) => t
        && typeof t.route === "string" && t.route.startsWith("/")
        && t.seller !== LOCAL_SELLER                      // never probe ourselves
        // The seller marks it free: nothing to read, and a probe would run it.
        && !declaredFree(t)
        // It answered our last probe with no 402 at all: held for days, so a
        // seller's own limit (a daily cap, a validation error) is not asked
        // again on every crawl. An explicit re-registration still re-asks.
        && (ignoreBudget || !quoteProbeHeld(t))
        // Asked inside the per-route interval, with no retry owed and no change
        // in the seller's own price since: not asked again by the scheduled crawl.
        && (ignoreBudget || !routeHeldToInterval(t))
        // Already priced: nothing to learn - UNLESS the amount we hold disagrees
        // with what the origin declared this crawl. That disagreement is exactly
        // how a price CUT used to be invisible: a priced route was never
        // re-probed, so the live 402 that would correct it was never fetched
        // (reported 2026-08-29, a 10x overquote standing for nine days).
        // A row missing EITHER the price or the networks is a candidate. This
        // was && - both had to be missing - so a probe that learned networks
        // but could not price (the Solana isUsdc gap) LOCKED the row unpriced
        // for the 7-day staleness window: networks known, price null, never
        // probed again (measured 2026-09-01).
        && ((!isPricedAboveZero(t.price) || !(Array.isArray(t.networks) && t.networks.length)) || priceDisagreesWithOrigin(t) || quoteIsStale(t) || networksNeedLiveVerify(t)
          // An explicit re-registration ("price my catalog NOW") also re-asks
          // every route whose price is NOT the origin's own declaration - a
          // learned quote, or a Bazaar settlement snapshot. Issue #1365
          // (2026-09-15): a seller made a route free, re-registered, and the
          // 0.001 learned two weeks earlier stood because a priced row was never
          // a candidate until its 7-day clock ran out.
          || (ignoreBudget && isPricedAboveZero(t.price) && !isPricedAboveZero(t.originDeclaredPrice))
          // ...and every route whose held price differs from the origin's own
          // declaration AT ALL. The automatic crawl waits for a 2x drift
          // (QUOTE_DRIFT_FACTOR) to stay polite; a seller who re-registers is
          // asking us to look now, and a 1.67x gap is still a wrong price.
          || (ignoreBudget && isPricedAboveZero(t.price) && isPricedAboveZero(t.originDeclaredPrice)
            && priceToMicroUsd(t.price) !== priceToMicroUsd(t.originDeclaredPrice))
          // ...and every route whose chains, payTo and EIP-712 domain came from
          // a past live read. The price of an origin-priced row is the origin's
          // own and needs no re-ask, but those three fields are the 402's, and
          // carry-forward keeps a verified read across rebuilds, so the automatic
          // crawl re-reads them only on the weekly networksNeedLiveVerify clock.
          // A seller who fixed a wrong USDC domain (the fix we ask them to make,
          // then re-register) or moved its payout wallet would otherwise keep the
          // old observation for up to a week, with the router skipping them on it
          // and the Base scan reading the old wallet.
          || (ignoreBudget && Number(t.networksVerifiedAt) > 0 && Array.isArray(t.networks) && t.networks.length > 0))
        // (An undeclared route needs no clause of its own here: the staleness
        // tests above re-ask every priced row within the same 7 days that
        // needsLiveProof measures, off the same timestamps.)
        // A route observed free inside the quote window is left alone by the
        // automatic crawl; an explicit re-registration still re-asks it.
        && (ignoreBudget || !isObservedFree(t))
        // A route priced above every router tier is never bought by us, so its
        // live 402 is read once and then once a week (and on a re-registration),
        // whatever else would make it due: a drift, a stamp from another verb.
        && (ignoreBudget || !readThisWeekAboveRouterCaps(t))
        && quoteProbeVerbsFor(t, x402Listed, postMarks).length        // never PUT/PATCH/DELETE; POST only where marked paid
        && probeDue(originUrl, `quote:${t.route}`);
    // The registry fallback hands its pass runner in (`candidatePass`), so a
    // long list is picked over in the crawl lane; every other caller filters here.
    if (!candidatePass) picked = tools.filter(isCandidate);
    return true;
  });
  if (!prepared) return tools;
  if (candidatePass) picked = candidatePass(filterSteps(tools, isCandidate));
  const candidates = picked && typeof picked.then === "function" ? await picked : picked;
  // NEVER-ATTEMPTED rows first. The first rotation attempt indexed a window
  // into a list that SHRINKS as rows price, so some rows landed in skipped
  // windows on every pass (one seller's stock routes, three passes running,
  // 50 of 114 priced around them). Rows a probe has already touched carry
  // quoteObservedAt - putting untouched rows ahead means each pass drains new
  // ground before re-visiting networks-only learns, and coverage completes in
  // ceil(candidates/cap) passes regardless of how the list shrinks.
  // ignoreBudget = an explicit re-registration ("price my catalog now"), so
  // clear as many still-unpriceable routes as one bounded pass allows
  // (REPRICE_MAX_PER_CALL) rather than the polite auto-cycle cap - otherwise a
  // 128-route seller with 45 priced drains 5/pass over a dozen passes. The
  // automatic crawl keeps the gentle cap. Untouched rows first either way, so
  // each pass makes new ground.
  //
  // quoteObservedAt alone does not say "touched": a row the rebuild priced
  // from a registry snapshot keeps a learned quote's stamp but not its age,
  // so it is due on every crawl and reads as never attempted. A stamp naming
  // the row's own verb (stampIsOwn) is the other record of a read, so such a
  // row goes behind the rows that hold neither. Those include a learned quote
  // whose read was withheld (carryForwardLearnedQuotes: a stamp naming no
  // verb, on a row with chains of its own), which keeps no payTo until its
  // own read. Ranked level with the snapshot rows, a cap's worth of those
  // ahead in array order took every crawl's probes and that read never came.
  // Rows with an age still go last, as before.
  // A route the seller prices per request (PRICING_PER_REQUEST) has no price
  // but its latest quote, which always carries a stamp: ranked with the stamp
  // rows it waited behind every unread row on its seller and was cut by the
  // cap or the registration's deadline, so its quote aged for good. A due one
  // (its quote stale or missing, or a re-registration) goes with the unread rows.
  const readRank = (t) => (perRequestQuoteDue(t, ignoreBudget) ? 0 : t.quoteObservedAt ? 2 : stampIsOwn(t) ? 1 : 0);
  const repriceCap = Number(process.env.REPRICE_MAX_PER_CALL || "120");
  let cap = ignoreBudget ? repriceCap : Math.min(quoteProbeCapFor(tools), liveQuoteBudget);
  // A caller-supplied ceiling (the re-registration's per-origin hourly
  // allowance) can only LOWER the cap, never raise it.
  if (maxProbes != null && Number.isFinite(Number(maxProbes))) cap = Math.min(cap, Math.max(0, Math.floor(Number(maxProbes))));
  const rotated = [...candidates]
    .sort((a, b) => readRank(a) - readRank(b))
    .slice(0, Math.max(0, cap));
  if (typeof onProbed === "function") { try { onProbed(rotated.length); } catch { /* accounting only */ } }
  if (!rotated.length) return tools;
  if (!ignoreBudget) liveQuoteBudget -= rotated.length;
  if (copyOnWrite) {
    // A probe writes its row and a declared sibling on the same route.
    const routes = new Set(rotated.map((t) => t.route));
    const copies = new Map();
    for (let i = 0; i < tools.length; i++) {
      const t = tools[i];
      if (t && typeof t === "object" && routes.has(t.route)) { const c = { ...t }; copies.set(t, c); tools[i] = c; }
    }
    for (let i = 0; i < rotated.length; i++) rotated[i] = copies.get(rotated[i]) || rotated[i];
  }

  const dropped = new Set();
  // Past the caller's deadline (a registration answering in bounded time) no
  // new probe starts; a probe in flight finishes on its own limit. The routes
  // not reached stay candidates for the next crawl.
  const pastDeadline = () => deadlineAt > 0 && Date.now() >= deadlineAt;
  let loadSkipped = false;
  for (const tool of rotated) {
    if (pastDeadline()) break;
    let learned = null;
    let freeObserved = false;
    let gone = false;
    let firstOutcome = null;
    const own = String(tool.method || "GET").toUpperCase();
    const statusByMethod = {};
    // Every answer per verb, a thrown attempt recorded as 0: a verb "refused"
    // only when every attempt on it said so (see the sibling branch below).
    const answersByMethod = {};
    const note = (method, outcome) => {
      const k = `${method} ${outcome}`;
      bump(quoteProbeStats.attempts, k);
      if (!firstOutcome) firstOutcome = k;
    };
    // The seller's own example request for this route, when its documents
    // publish one: the probe body only, never persisted, projected or logged
    // (probe-example.js); the in-memory manifest copy is slimmed before persist.
    // Never for a route the seller itself marks free (paid:false): a body the
    // route accepts would run it, and only a paid route answers it with a 402.
    const example = tool.paid === false ? null : probeExampleFor(probeExamples, "POST", tool.route);
    const verbs = new Set(quoteProbeVerbsFor(tool, x402Listed, postMarks));
    // Set once a POST answered anything but a 402 (or failed in flight, when
    // the body may have reached the handler): no further body is sent.
    let postSpent = false;
    // Did the route answer any attempt itself (routeAnsweredItself), and was
    // any answer a 402?
    let answeredItself = false, answered402 = false;
    // Did a request of this pass leave for the route (routeHeldToInterval)?
    let sent = false;
    probe: for (const { target, method, body: reqBody } of probeAttemptsFor(probeOrigin, tool, { example })) {
      if (pastDeadline()) break;
      if (!verbs.has(method)) continue;
      if (method === "POST" && postSpent) continue;
      try {
        // Crawled URLs are external data and could DNS-rebind between crawl and
        // now: validate then pin, exactly as probePaywall does.
        const { res } = await probeSellerRoute(target, {
          method,
          headers: { Accept: "application/json", ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
          ...(method === "POST" ? { body: reqBody } : {}),
          load: { kind: "quote", gate: gated, chargeTo: originUrl },
        });
        // Each answer is read in its own lane turn: the probes of every
        // crawl whose answer landed in one poll phase read their bodies (and
        // parsed their 402s) in that one iteration.
        if (laneTurn) await laneTurn();
        // A GET that returns 200 has ANSWERED: the route is not paywalled, and
        // there is nothing a POST can add. Following it with an unpaid POST is
        // a second request to somebody else's endpoint on the exact shape most
        // likely to do something - an endpoint that serves on GET and mutates
        // on POST. We stop.
        //
        // Every other status still falls through to POST, because that is what
        // discovers a POST-only seller: a 404 or 405 on GET is expected there
        // and is the whole reason the second method is tried.
        sent = true;
        note(method, String(res.status));
        statusByMethod[method] = res.status;
        (answersByMethod[method] ||= []).push(res.status);
        // The row's own verb is the one whose answer speaks for it: a 404 or
        // 405 to the other verb says nothing about a route whose own verb
        // answered a 5xx. A row of unknown verb is spoken for by either.
        if (routeAnsweredItself(res.status) && (method === own || tool.methodInferred)) answeredItself = true;
        if (res.status === 402) answered402 = true;
        else if (method === "POST") postSpent = true;
        if (method === "GET" && res.status === 200) {
          // The route answered WITHOUT a paywall. If the price we hold was
          // learned (a past 402, or a Bazaar settlement snapshot) rather than
          // declared by the origin this crawl, and the row's own verb is GET,
          // that price is retired: a paid-to-free transition is the seller's
          // decision and the index must follow it (issue #1365, 2026-09-15 -
          // before this the 200 was noted, nothing was learned, and the old
          // quote stood). The retirement is stamped so the next crawl's
          // carry-forward keeps it over the Bazaar snapshot, and the row stays
          // a probe candidate (unpriced), so a later 402 re-prices it.
          if (String(tool.method || "GET").toUpperCase() === "GET" && isPricedAboveZero(tool.price) && !isPricedAboveZero(tool.originDeclaredPrice)) {
            const was = tool.price;
            tool.price = null; tool.paid = false;
            tool.quoteSource = "live-200"; tool.quoteRetiredAt = Date.now(); tool.quoteObservedAt = Date.now();
            tool.liveProvenAt = Date.now();
            delete tool.quoteCarriedForward;
            console.log(`[x402-index] live-200: ${originUrl}${tool.route} answered GET 200 with no paywall; retired the learned price ${was}`);
          } else if (String(tool.method || "GET").toUpperCase() === "GET" && !isPricedAboveZero(tool.price) && !isPricedAboveZero(tool.originDeclaredPrice)) {
            // An UNPRICED row that answers 200 is a free route (health, docs,
            // previews, free data: 36 of 36 in a 2026-09-23 sample). Until now
            // it stayed "price unknown" and was re-probed every crawl - ~640
            // probes an hour, 37% of all misses. Stamp it free; the automatic
            // crawl leaves it alone for the quote window, a re-registration
            // re-asks.
            // Only when the body is the route working, not an error page (src/tool-judge.js).
            const raw = (await readTextCapped(res, 2000).catch(() => "")).slice(0, 2000);
            const bodyText = looksLikeListingInjection(raw) ? null : raw;   // text written to steer a judgment is not sent
            const verdict = bodyText == null ? null : await judgeFreeResponse(bodyText, res.headers.get("content-type") || "");
            if (verdict === "free") {
              tool.paid = false;
              tool.quoteSource = "live-200"; tool.freeObservedAt = Date.now(); tool.quoteObservedAt = Date.now();
              freeObserved = true;
            } else {
              note(method, verdict === "error" ? "200-error-body" : "200-unsure");
            }
          }
          break probe;
        }
        // 410 on the row's own verb: the seller retired this route.
        if (res.status === 410 && method === own) { gone = true; break probe; }
        if (!isQuoteResponse(res.status)) continue;   // 404 on GET is expected for a POST-only seller
        // The quote lives in the header for x402 v2 and in the body for several
        // real sellers; read a bounded slice of both and let the parser decide.
        const body = await readTextCapped(res, 64_000).catch(() => "");
        // Networks normalised ONCE, as paymentFieldsFromAccepts does for a
        // manifest or registry row: a v1-style 402 that names "base" must key
        // its payTo under eip155:8453, or allPayToOrigins (which reads that
        // key) never sees the wallet and the Base scan never credits it.
        // The 402 is decoded once: its accepts and, for a quote, a required
        // extension the router's buyer cannot fill (the rule it refuses on
        // before signing), kept on the row so the label says so before any buy.
        const { quote, unfillable } = laneSpan("crawl-probe-answer", () => {
          const challenge = challengeFromLive402({ header: res.headers.get("payment-required"), body: body.slice(0, 64_000) });
          const live = acceptsOfChallenge(challenge);
          const q = quoteFromAccepts(Array.isArray(live)
            ? live.map((a) => (a && typeof a.network === "string" ? { ...a, network: normalizeNetwork(a.network) } : a))
            : live);
          return { quote: q, unfillable: q ? unfillableExtensionOf(challenge) : null };
        });
        if (quote) { learned = { ...quote, method, unfillableExtension: unfillable }; break probe; }
        // A 402 whose accepts we could not turn into a quote. An MPP-only
        // seller answers with a Payment challenge and no x402 accepts at all:
        // counted apart, because it is not a parser gap. The rest are sampled
        // (shape only) so the next format we fail to read can be named.
        const mppOnly = /^Payment\b/i.test(String(res.headers.get("www-authenticate") || "").trim());
        note(method, mppOnly ? "402-mpp-only" : "402-unreadable");
        if (!mppOnly) sampleUnreadable402(originUrl, tool.route, res.headers.get("payment-required"), body);
      } catch (err) {
        // Not sent (the host's load controls held it back): nothing was asked,
        // so nothing is noted, and the pass stops for this origin.
        if (err?.sellerLoadSkip) { loadSkipped = true; break probe; }
        // A name that did not resolve, a refused connection or a URL we do
        // not send to reached no route; anything else may have.
        if (!["dns", "refused", "ssrf-blocked"].includes(probeFailureCode(err))) sent = true;
        note(method, probeFailureCode(err));
        (answersByMethod[method] ||= []).push(0);
        // A body that left may have reached the handler: no second one.
        if (method === "POST" && !["dns", "refused", "ssrf-blocked"].includes(probeFailureCode(err))) postSpent = true;
        /* unreachable, blocked, or malformed - try the next method */
      }
    }
    // The pass is stamped on the row; `retryOwed` is whether it may leave one
    // retry (it was not itself the retry).
    const retryOwed = sent ? stampRouteAsk(tool) : false;
    // The routes not reached stay candidates for the next crawl, as past a deadline.
    if (loadSkipped) break;
    if (gone) {
      markRouteGone(originUrl, own, tool.route, { kind: "410" });
      dropped.add(tool);
      quoteProbeStats.probed++;
      console.log(`[x402-index] live-410: ${originUrl}${tool.route} answered ${own} 410 Gone; dropped the row`);
      continue;
    }
    // An undeclared route whose own verb answered "no such route" is not for
    // sale. Only a definitive answer counts: a timeout, 5xx, 429, 401/403 or a
    // 400 on our probe body says nothing. A row whose verb was inferred must
    // miss on every verb tried; a URL template is never probed literally.
    const MISS = new Set([404, 405, 410]);
    // The quote belongs to the row of the verb that answered. When that is not
    // the stated verb and the seller ALSO declares the answering verb on this
    // route, the declared sibling takes the read, and the stated row keeps
    // nothing from it (see the sibling branch below).
    const answered = learned?.method ? String(learned.method).toUpperCase() : own;
    const sibling = learned && answered !== own
      ? tools.find((o) => o !== tool && o.route === tool.route && String(o.method || "").toUpperCase() === answered)
      : null;
    // Did the stated verb itself refuse, definitively, on every attempt? Only
    // then does the sibling branch drop the stated row. The length test is a
    // belt: probeMethodsFor always tries the stated verb first, so no current
    // path reaches it, but an empty list would otherwise read as a refusal.
    const statedRefused = Boolean(sibling) && (answersByMethod[own] || []).length > 0
      && answersByMethod[own].every((st) => MISS.has(st));
    if (learned || freeObserved) {
      const proven = sibling || tool;
      proven.liveProvenAt = Date.now();
      clearGoneMark(originUrl, sibling ? answered : own, tool.route);
      clearProofClock(originUrl, sibling ? answered : own, tool.route);
    }
    const missCandidate = !learned && !freeObserved && tool.declared === false && !String(tool.route).includes("{") && MISS.has(statusByMethod[own]);
    // An inferred POST is only ever probed with POST; before calling a guessed
    // verb's miss a miss, ask the route once with a read-only GET.
    if (missCandidate && tool.methodInferred && statusByMethod.GET === undefined) {
      try {
        // seller + route, as every other probe builds it: a path seller's routes
        // are relative to its prefix, which URL resolution against the key drops.
        const target = sellerRouteUrl(probeOrigin, tool.route);
        if (!target) throw new Error("route outside the seller");
        const { res: r } = await probeSellerRoute(target, { method: "GET", headers: { Accept: "application/json" }, load: { kind: "quote", gate: gated, chargeTo: originUrl } });
        statusByMethod.GET = r.status;
        await r.body?.cancel?.().catch?.(() => {});
      } catch (e) { if (e?.sellerLoadSkip) loadSkipped = true; statusByMethod.GET = 0; }
    }
    if (loadSkipped) break;
    if (missCandidate
        && (!tool.methodInferred || Object.values(statusByMethod).every((st) => MISS.has(st)))) {
      // First sighting: remember it and keep the row. Confirmed only by a
      // second miss at least MISS_CONFIRM_MS later.
      const prior = goneMark(originUrl, own, tool.route);
      if (!prior || prior.kind !== "pending" || Date.now() - prior.at < MISS_CONFIRM_MS) {
        if (!prior || prior.kind !== "pending") markRouteGone(originUrl, own, tool.route, { kind: "pending" });
        // The read that confirms the miss is the one retry this pass keeps.
        if (retryOwed) tool.unpaidRetryAt = Date.now() + MISS_CONFIRM_MS;
        noteProbeOutcome(originUrl, `quote:${tool.route}`, false);
        quoteProbeStats.probed++;
        console.log(`[x402-index] live-miss (first): ${originUrl}${tool.route} answered ${own} ${statusByMethod[own]}; kept until a second miss`);
        continue;
      }
      markRouteGone(originUrl, own, tool.route, { kind: "miss" });
      dropped.add(tool);
      quoteProbeStats.probed++;
      console.log(`[x402-index] live-miss: ${originUrl}${tool.route} is not in the seller's documents and answered ${own} ${statusByMethod[own]}; dropped the row`);
      continue;
    }
    // An undeclared route asked past its live-proof window whose own verb
    // answered, and not with a 402: its clock starts, or, a window later, it
    // leaves the listing (noteUnprovenRead). An answer to our request's shape
    // (400, 415, 422), a 429 or a read that got no status says nothing.
    const ownStatus = statusByMethod[own];
    const unprovenAnswer = Number.isInteger(ownStatus) && ownStatus !== 402 && ownStatus !== 429 && !PAYWALL_PROBE_SHAPE_STATUSES.has(ownStatus);
    if (unprovenAnswer && !learned && !freeObserved && !answered402 && noteUnprovenRead(originUrl, own, tool)) {
      dropped.add(tool);
      quoteProbeStats.probed++;
      console.log(`[x402-index] live-proof: ${originUrl}${tool.route} is not in the seller's documents and answered ${own} no live 402 for ${LIVE_PROOF_MAX_AGE_MS / 86_400_000} days; dropped the row`);
      continue;
    }
    // A quote that went to a declared sibling taught the stated row nothing
    // about itself, so the route backs off like any probe that learned nothing
    // (the stated row stays a candidate, and without this it would be asked
    // again, both verbs, on every crawl). The sibling was just read and is not
    // due again for days; a successful read of its own clears the backoff.
    noteProbeOutcome(originUrl, `quote:${tool.route}`, Boolean(learned) && !sibling);
    // Answered by the route itself, and never with a 402: the seller's own
    // limit, input check or free answer. Held for days (rule 3 above); a read
    // that learned clears it. A 5xx or a redirect alone starts no hold.
    if (learned || freeObserved) clearRefusedHold(tool);
    else if (answeredItself && !answered402) { holdRefusedRoute(tool); quoteProbeStats.held++; }
    // No answer of the route's own (a 5xx, a redirect, a connection that did
    // not finish): the next crawl may ask once more inside the interval.
    else if (!answered402 && retryOwed) tool.unpaidRetryAt = Date.now();
    quoteProbeStats.probed++;
    if (learned) quoteProbeStats.learned++;
    else if (freeObserved) quoteProbeStats.free++;
    else { quoteProbeStats.missed++; bump(quoteProbeStats.missByFirst, firstOutcome || "none"); }
    if (!learned) continue;
    if (sibling) {
      // The stated verb did not answer a quote, and the seller ALSO declares
      // the verb that did on this route: the read is the sibling's, and only
      // the sibling is written. The stated row is dropped only when its own
      // verb refused definitively (404/405/410 on every attempt): an OpenAPI
      // that lists GET and POST on one path where only POST is real, a
      // declaration the seller does not honour, which would send buyers a verb
      // that 405s. Any other answer (a 400 from a route that validates its
      // input before the paywall, 401/403, 5xx, a timeout) says nothing about
      // whether the stated verb is for sale, so the row stays exactly as it
      // was. Until 2026-09-28 any non-402 dropped it, and the drop writes no
      // gone mark, so a declared product left the index on every crawl and
      // came back on every rebuild.
      adoptLivePrice(sibling, learned.price, originUrl);
      applyLiveNetworks(sibling, learned.networks);
      if (learned.evmDomainByNetwork) sibling.evmDomainByNetwork = { ...learned.evmDomainByNetwork };
      applyUnfillableExtension(sibling, learned.unfillableExtension);
      applyLivePayTo(sibling, learned.payToByNetwork);
      // The stamp names the verb whose 402 was read (stampIsOwn), here the
      // sibling's own.
      sibling.networksVerifiedAt = Date.now();
      sibling.networksVerifiedMethod = answered;
      // A route priced per request: the read is the route's latest quote, so
      // it is stamped as one on the sibling, and on the stated row of the same
      // route (whose price is that route's quote too). Without the stamp the
      // per-request rows kept the time of a quote read weeks before.
      for (const row of [sibling, tool]) {
        if (!isPricedPerRequest(row)) continue;
        if (row === tool) adoptLivePrice(tool, learned.price, originUrl);
        if (priceToMicroUsd(row.price) === priceToMicroUsd(learned.price)) { row.quoteSource = "live-402"; row.quoteObservedAt = Date.now(); }
      }
      if (statedRefused) {
        dropped.add(tool);
        console.log(`[x402-index] live-402: ${originUrl}${tool.route} refuses ${own} and answers ${answered}; the seller declares both, dropping the ${own} row (sibling kept; ${own} answered ${answersByMethod[own].join(",")})`);
      } else {
        console.log(`[x402-index] live-402: ${originUrl}${tool.route} answers ${answered}, not ${own} (${(answersByMethod[own] || []).map((st) => st || "failed").join(",") || "not asked"}); the quote went to the declared ${answered} row and the ${own} row was left as it was`);
      }
      continue;
    }
    // Price may be null for an asset we refuse to guess at; the networks alone
    // still move the row from payable:"unknown" to payable:"x402", which is the
    // honest and useful half of the answer.
    // The live 402 is what a buyer is actually asked to pay, so it is the
    // current word on the price as well as the chains. This used to fill an
    // EMPTY price only, which made every re-probe of a priced row - a drift
    // against the origin's declaration, a stale learned quote, an explicit
    // re-registration - read the right amount and keep the old one (issue
    // #1460, 2026-09-23: a seller re-registered at $0.005 and seven routes
    // still showed the $0.003 learned earlier).
    adoptLivePrice(tool, learned.price, originUrl);
    applyLiveNetworks(tool, learned.networks);
    // The live 402 is the current word on which EIP-712 domain each EVM
    // accept advertises: it replaces any older observation on the row.
    if (learned.evmDomainByNetwork) tool.evmDomainByNetwork = { ...learned.evmDomainByNetwork };
    // So is it on a required extension the router's buyer cannot fill: set
    // when the 402 declares one, cleared when it no longer does.
    applyUnfillableExtension(tool, learned.unfillableExtension);
    // And on where the origin asks to be paid. Until 2026-09-22 this was the
    // one field of the 402 the probe threw away: a seller whose manifest names
    // its wallet nowhere a resource reads it (bare-string resources) was listed
    // with an EMPTY payToByNetwork, so allPayToOrigins never offered that
    // wallet to the Base scan and no volume of outside buyers could ever move
    // it past the settlement floor. The address the origin's OWN 402 names is
    // the address the router would pay, so it is own evidence, never inherited
    // (src/evidence-binding.js binds only registry and leaderboard wallets).
    applyLivePayTo(tool, learned.payToByNetwork);
    // The live 402 was read: the row's chains are verified as of now, whatever
    // the manifest claimed (applyLiveNetworks never drops a documented chain).
    // The stamp names the verb that answered, which is this row's verb once
    // the correction below applies (stampIsOwn).
    tool.networksVerifiedAt = Date.now();
    tool.networksVerifiedMethod = answered;
    if (learned.method && learned.method !== tool.method) {
      // The stated verb did not answer a quote and this one did, and no
      // sibling row declares the answering verb (that case took the branch
      // above): a CORRECTION, recorded as such so the next crawl's
      // carry-forward can re-apply it to the freshly rebuilt row (which will
      // state the wrong verb again) without ever touching a row whose own verb
      // was never probed.
      const stated = own;
      tool.methodCorrectedFrom = stated;
      tool.method = learned.method; tool.methodInferred = false;
    }
    tool.quoteSource = "live-402";
    // WHEN we learned it. Without this a learned price has no age, so nothing
    // can tell a quote observed an hour ago from one observed in July - and a
    // seller who cuts a price we learned months ago has no way to reach us
    // (issue #1043: the only correcting signal was an origin-declared price,
    // which ~95% of crawled sellers do not publish).
    tool.quoteObservedAt = Date.now();
    // Say so. `quoteSource` is not serialized by the row mappers, so without
    // this line the only way to tell whether enrichment ever ran was to watch a
    // price appear and hope - which is how an inert feature hides.
    console.log(`[x402-index] live-402 quote: ${originUrl}${tool.route} -> ${learned.price == null ? "networks only" : "$" + learned.price} (${learned.method})`);
  }
  // Two call sites ignore the return value and read the array they passed, so
  // a dropped row must leave the array itself, not just the returned copy.
  if (dropped.size) for (let i = tools.length - 1; i >= 0; i--) if (dropped.has(tools[i])) tools.splice(i, 1);
  maybeLogQuoteProbeSummary();
  return tools;
}

// A native MPP-dual-stack seller's 402 carries WWW-Authenticate: Payment -
// exactly what our own src/mpp-shim.js emits, and the same check the paid
// canary's mpp leg uses. Extracted as its own pure function (mirrors
// itemHasMainnetAccept/isJunkOrigin above) so the detection logic is
// directly unit-testable without mocking an HTTP server.
export function isMppChallenge(wwwAuthHeaderValue) {
  return !!wwwAuthHeaderValue && /^Payment\b/i.test(String(wwwAuthHeaderValue).trim());
}

/** Whether the paywall probe may ask this route: this seller's priced,
 *  callable, never-ourselves routes. */
function isPaywallCandidate(t) {
  return Boolean(t
    && typeof t.seller === "string" && t.seller !== LOCAL_SELLER  // never probe ourselves
    && typeof t.route === "string" && t.route.startsWith("/")
    // A manifest row's "$0.005" is a price; a sentence is not (price-usd.js).
    && isPricedAboveZero(t.price)
    // Never a route the seller itself marks free: it answers an unpaid
    // request with a 200 and reads as a paywall that is down.
    && t.paid !== false
    // A slow origin is probed with GET only: a POST would send a body to its
    // write routes (feedback, reviews) just to read a price.
    && !(isSlowOrigin(t.seller) && String(t.method || "GET").toUpperCase() !== "GET")
    // Never a PUT, PATCH or DELETE: with the paywall down it would change or
    // remove something at the seller.
    && ["GET", "POST"].includes(String(t.method || "GET").toUpperCase())
    // A documentation template (`/token/{symbol}`, `/token/:id`) is not a
    // callable URL: probing the placeholder reads the seller's 400 for a bad
    // parameter and files it as a broken paywall.
    && !URL_TEMPLATE_RE.test(t.route));
}
/** Is every route the paywall probe could ask priced above every route-execute
 *  tier (so the router never buys from this seller), and was the stored
 *  verdict taken within the quote window? Such a seller's paywall is then not
 *  asked again by the automatic crawl until the window passes, as its price
 *  reads are not (readThisWeekAboveRouterCaps); a re-registration still asks. */
export function paywallReadThisWeekAboveRouterCaps(prev, tools, now = Date.now()) {
  const at = Number(prev?.paywall?.at);
  if (!(at > 0) || now - at >= QUOTE_MAX_AGE_MS) return false;
  let paid = 0;
  for (const t of Array.isArray(tools) ? tools : []) {
    if (!isPaywallCandidate(t)) continue;
    paid++;
    const usd = priceUsdOf(t?.originDeclaredPrice) ?? priceUsdOf(t?.price);
    if (!(usd > 0 && !routeExecuteCovers(usd))) return false; // the first one the router buys settles it
  }
  return paid > 0;
}
/** The order the paywall probe asks this seller's routes in: a GET before
 *  another verb (it changes nothing at the seller), cheapest first within each,
 *  then the listing's own order. One row per verb and route. */
export { PAYWALL_PROBE_MORE_ROUTES };
export function paywallProbeOrder(tools, first = Infinity) { return runSteps(paywallProbeOrderSteps(tools, first)); }
/** The same order as steps (a yield every FALLBACK_STEP_ROWS rows), for the
 *  crawl lane. With `first`, only that many rows from its front, held in
 *  order as the list is read: a long list is never sorted whole. */
function* paywallProbeOrderSteps(tools, first = Infinity) {
  const before = (a, b) => ((a.method === "GET" ? 0 : 1) - (b.method === "GET" ? 0 : 1)) || (a.usd - b.usd) || (a.at - b.at);
  const list = Array.isArray(tools) ? tools : [];
  const seen = new Set();
  const rows = [];
  for (let i = 0; i < list.length; i++) {
    if (i && i % FALLBACK_STEP_ROWS === 0) yield;
    const t = list[i];
    if (!isPaywallCandidate(t)) continue;
    const method = String(t.method || "GET").toUpperCase();
    const k = `${method} ${t.route}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const row = { t, method, usd: priceUsdOf(t.price) ?? Infinity, at: seen.size };
    if (rows.length < first) rows.push(row);
    else if (before(row, rows[rows.length - 1]) < 0) rows[rows.length - 1] = row;
    else continue;
    if (first !== Infinity) rows.sort(before);
  }
  if (first === Infinity) rows.sort(before);
  return rows.map((r) => r.t);
}

/** The unpaid request the paywall probe sends to one route: built from the
 *  route's own declared example when one is recorded (a GET's query only),
 *  bounded again here whoever built the text; else the bare request (no parameters, or `{}`). `target` carries the example's query;
 *  `routeUrl` is the route's URL as listed, the one a verdict records. */
export function paywallProbeRequest(tool, routeUrl, probeExamples = null) {
  const method = String(tool?.method || "GET").toUpperCase();
  // Never for a route the seller itself marks free: only a paid route answers
  // a well-formed request with a 402.
  const text = tool?.paid === false ? null : probeExampleFor(probeExamples, method, tool?.route);
  if (method === "GET") {
    // Every name the seller declared, those served in the envelope too: the
    // probe sends them to the seller's own route and shows them to no one.
    const contract = requestContractNamesOf(tool);
    const names = contract && contract.state === "declared"
      ? new Set([...(contract.required?.query || []), ...(contract.optional?.query || [])]) : null;
    const pairs = text ? probeQueryFromExample(text, { allow: names }) : null;
    if (pairs) {
      try {
        const u = new URL(routeUrl);
        let added = 0;
        for (const [k, v] of pairs) if (!u.searchParams.has(k)) { u.searchParams.set(k, v); added++; }
        if (added) return { method, target: u.toString(), routeUrl, body: null, shape: "example" };
      } catch { /* the bare request below */ }
    }
    return { method, target: routeUrl, routeUrl, body: null, shape: "bare" };
  }
  // A POST carries the body the seller publishes for this route, when it
  // publishes one: a seller that checks its input before it asks for payment
  // answers `{}` with a 400, which read as our malformed probe and never as its
  // paywall. The same example the live-402 quote probe sends first
  // (src/x402-live-quote.js probeAttemptsFor), re-checked here against the same
  // bounds (src/probe-example.js MAX_EXAMPLE_BYTES and boundedProbeExample),
  // and never a body we fill in ourselves: anything else, or an example
  // outside the bounds, sends `{}` as before and the verdict says which.
  const own = paywallProbeBody(text);
  if (own) return { method, target: routeUrl, routeUrl, body: own, shape: "example" };
  return { method, target: routeUrl, routeUrl, body: "{}", shape: "bare", ...(text ? { exampleRefused: true } : {}) };
}
/** The seller's own example as a paywall probe body: bounded JSON text of an
 *  object, or null (no example, an empty one, or one outside the bounds). */
export function paywallProbeBody(text) {
  if (typeof text !== "string" || !text || Buffer.byteLength(text, "utf8") > MAX_PROBE_EXAMPLE_BYTES) return null;
  let own = null;
  try { own = boundedProbeExample(JSON.parse(text)); } catch { return null; }
  return own && own !== "{}" ? own : null;
}
/** The answering URL as a verdict records it: the route's own query, never
 *  the one an example added (the sample is never stored or projected). */
function paywallVerdictUrl(answered, req) {
  if (!answered || req.target === req.routeUrl) return answered || req.routeUrl;
  try {
    const u = new URL(answered);
    u.search = new URL(req.routeUrl).search;
    return u.toString();
  } catch { return req.routeUrl; }
}

async function probePaywall(tools, { redirectedTo = null, gated = false, probeExamples = null } = {}) {
  // A cached tool row has NO `url` field — the callable URL is derived as
  // seller + route, the same way routeQuery builds it (see the `url:` mapping
  // further down this file). The first version of this filtered on
  // `typeof t.url === "string"`, which no producer ever sets, so the probe
  // returned null for every seller and `paywall` was permanently null. It read
  // as "not probed yet" and was really "never probes anything" — the same
  // inert-feature defect this module's own header warns about, one field over.
  //
  // The cheapest GET first: an unpaid request to a seller's dearest product (a
  // report priced in the thousands) reads the same paywall as one to its
  // cheapest route, and is the request a seller least wants from a crawler.
  // A long list is read in the crawl lane, as its other passes are.
  const pickSteps = paywallProbeOrderSteps(tools, 1 + PAYWALL_PROBE_MORE_ROUTES);
  const order = Array.isArray(tools) && tools.length > FALLBACK_PASS_TURN_ROWS
    ? await crawlWalkLaned("paywall-pick", { origin: tools[0]?.seller, doc: `${tools.length}-rows` }, pickSteps)
    : runSteps(pickSteps);
  if (!order.length) return null;
  let lastNoVerdict = null;
  for (const pick of order) {
    // Built from the origin the manifest was redirected to, when one is recorded:
    // a stored http origin whose seller answers over https would otherwise read
    // 301 here on every probe while its paywall is healthy.
    const routeUrl = sellerRouteUrl(probeOriginOf(pick.seller, redirectedTo), pick.route);
    if (!routeUrl) continue;
    const req = paywallProbeRequest(pick, routeUrl, probeExamples);
    const { method } = req;
    let url = routeUrl;
    let res;
    try {
      // Same guard as the router's live probe: crawled URLs are external data and
      // could DNS-rebind between crawl and now, so validate then pin.
      const probed = await probeSellerRoute(req.target, {
        method,
        headers: { Accept: "application/json", ...(method !== "GET" ? { "Content-Type": "application/json" } : {}) },
        ...(method !== "GET" ? { body: req.body } : {}),
        load: { kind: "paywall", gate: gated, chargeTo: pick.seller },
      });
      res = probed.res;
      url = paywallVerdictUrl(probed.url, req);
    } catch (e) {
      // Not sent (the host's load controls held it back): a reading this pass
      // already took stands, else the stored verdict does.
      if (e?.sellerLoadSkip) return lastNoVerdict || PAYWALL_NOT_SENT;
      // No status was read: our time limit, a connection that did not finish,
      // our resolver. That is our probe not completing, not the route failing.
      return paywallUnknown(paywallVerdictUrl(e?.probedUrl, req), `our unpaid probe did not complete (${String(e?.message || e).slice(0, 100)}); no paywall verdict`, 0, "probe_incomplete");
    }
    // 402 is the ONLY healthy answer for an unpaid call to a paid route. A 200
    // means the route is not actually paywalled; a 5xx means it is broken.
    //
    // Piggybacks the SAME response for MPP detection - zero extra requests.
    // A native MPP-dual-stack seller's 402 carries WWW-Authenticate: Payment
    // (this is exactly what our own src/mpp-shim.js emits, and how the paid
    // canary's mpp leg checks for it - same pattern here). This is a real,
    // live-verified signal (we made the request and read the actual header),
    // never a claim inferred from a registry or a manifest field.
    const mpp = isMppChallenge(res.headers.get("www-authenticate"));
    // A 400, 415 or 422 answers OUR request's shape before any paywall is
    // reached: it says nothing about whether a well-formed call gets a 402.
    // No verdict from this route; the next cheapest is asked, within the bound.
    if (PAYWALL_PROBE_SHAPE_STATUSES.has(res.status)) {
      await res.body?.cancel?.().catch?.(() => {});
      const sent = req.shape === "example" ? "the route's own declared example" : method === "GET" ? "a request without parameters"
        : req.exampleRefused ? "an empty JSON body, the route's published example being outside our size bounds" : "an empty JSON body";
      lastNoVerdict = paywallUnknown(url, `our unpaid probe was not a well-formed request for this route (HTTP ${res.status} to ${sent}); no paywall verdict`, res.status, "probe_malformed");
      continue;
    }
    // `url` is the URL that answered, which is the upgraded one after a 301/308.
    const ms = probeAnswerMs.get(res);
    const reason = res.status === 402 ? null : paywallFailureReason(res.status);
    // probeBody: the request carried the seller's own example body (never
    // the body itself), so a verdict other than a 402 is not asked again
    // inside the per-route interval (paywallExampleRunHeld).
    return { ok: res.status === 402, status: res.status, url, at: Date.now(), mpp, ...(reason ? { reason } : {}), ...(Number.isFinite(ms) ? { ms } : {}), ...(req.shape === "example" && method !== "GET" ? { probeBody: "example" } : {}) };
  }
  return lastNoVerdict;
}

// WHY A PAYWALL PROBE DID NOT READ A 402, in a fixed vocabulary. A failed
// verdict carried only its status, so a reader of ?seller= or the dossier had
// to guess whether the route was free, asked for an account, moved or broke.
// Every verdict other than a 402 carries one of these codes as `reason`; the
// two probe_* codes are the no-verdict readings (ok null), never a failure.
export const PAYWALL_REASONS = Object.freeze({
  answered_free: "the paid route answered 2xx to an unpaid request, so it is not paywalled",
  auth_required: "the paid route answered 401 or 403: it asks for an account credential, not a payment",
  redirected: "the paid route answered a redirect instead of a 402",
  client_error: "the paid route answered a 4xx other than 402",
  server_error: "the paid route answered a 5xx",
  probe_malformed: "our unpaid probe was not a well-formed request for this route; no verdict",
  probe_incomplete: "our unpaid probe did not complete; no verdict",
});
/** The reason code for a non-402 HTTP status of a paywall probe, or null. */
export function paywallFailureReason(status) {
  const s = Number(status);
  if (!Number.isInteger(s) || s === 402) return null;
  if (s >= 200 && s < 300) return "answered_free";
  if (s >= 300 && s < 400) return "redirected";
  if (s === 401 || s === 403) return "auth_required";
  if (s >= 400 && s < 500) return "client_error";
  if (s >= 500 && s < 600) return "server_error";
  return null;
}
/** A stored verdict as a reader sees it, with its reason code and the code's
 *  sentence: one taken before reasons were recorded gets its code from its
 *  own status and kind. */
export function paywallWithReason(p) {
  if (!p || typeof p !== "object" || p.ok === true) return p || null;
  const reason = Object.hasOwn(PAYWALL_REASONS, p.reason) ? p.reason
    : p.unknown === true || p.ok === null
      ? (Number(p.status) > 0 ? "probe_malformed" : "probe_incomplete")
      : (Number(p.status) > 0 ? paywallFailureReason(p.status) : "probe_incomplete");
  return reason ? { ...p, reason, reasonNote: PAYWALL_REASONS[reason] } : p;
}
// REMOVE ONE SELLER ROUTE (operator lever, POST /__operator/sellers/remove-route).
// Takes one listed route out of the index with a "410" gone mark, exactly as
// the seller's own 410 would (it lapses on GONE_ROUTE_TTL_MS, and the seller's
// re-registration clears it). It is the remedy for a route that is listed but
// neither declared nor paid, so it refuses everything else, whoever asked:
//   - a route no stored row lists (nothing to remove);
//   - a route the origin still declares (its manifest, OpenAPI, agents.json or
//     llms.txt names it: `declared: true`), or a row crawled before that stamp
//     existed (we cannot tell);
//   - a route whose live read, made now, answers a valid 402 (x402 accepts we
//     can read, or an MPP Payment challenge), or answers in a way that proves
//     nothing (a 402 we cannot read; our request's shape: 400, 415, 422; a
//     429; a 5xx; our read not completing). Only a verb that changes nothing is read with a bare
//     request: GET as is, POST with `{}`; any other verb is refused unread.
// A route is removed only when it answered a status that is not a 402 and
// says the route is not paid (2xx, 3xx, 401, 403, 404, 405, 410) or its host
// does not resolve or refuses the connection.
export const ROUTE_REMOVAL_STATUSES = Object.freeze([200, 201, 202, 203, 204, 301, 302, 303, 307, 308, 401, 403, 404, 405, 410]);
const ROUTE_REMOVAL_UNREACHABLE = new Set(["dns", "refused"]);
export async function removeSellerRoute(rawOrigin, rawMethod, rawRoute, { dryRun = false, note = "" } = {}) {
  const origin = strictOriginKey(rawOrigin);
  if (!origin) return { status: 400, error: STRICT_ORIGIN_ERROR };
  const method = typeof rawMethod === "string" ? rawMethod.trim().toUpperCase() : "";
  if (!MANIFEST_HTTP_METHODS.has(method)) return { status: 400, error: "method must be an HTTP verb (GET, POST, ...)" };
  const route = typeof rawRoute === "string" ? rawRoute : "";
  if (!route.startsWith("/") || route.startsWith("//") || route.length > 2048 || /[\s#]/.test(route)) return { status: 400, error: "route must be the listed route path, starting with /" };
  const entry = cache.get(origin);
  const rows = (Array.isArray(entry?.tools) ? entry.tools : []).filter((t) => t && t.route === route && String(t.method || "GET").toUpperCase() === method);
  const base = { origin, method, route };
  if (!rows.length) return { status: 404, ...base, removed: false, refused: "not_listed", error: "no listed row of this origin has this method and route; nothing was removed" };
  if (rows.some((t) => t.declared !== false)) {
    return { status: 409, ...base, removed: false, refused: "declared", error: "the origin's own documents declare this route (or the row predates that check); nothing was removed" };
  }
  if (method !== "GET" && method !== "POST") return { status: 409, ...base, removed: false, refused: "not_readable", error: "only a GET or POST route is read live; nothing was removed" };
  const target = sellerRouteUrl(probeOriginOf(origin, entry?.redirectedTo ?? null), route);
  if (!target) return { status: 400, ...base, error: "route lies outside the seller" };
  let reading;
  try {
    const { res } = await probeSellerRoute(target, {
      method,
      headers: { Accept: "application/json", ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
      ...(method === "POST" ? { body: "{}" } : {}),
      load: { kind: "quote", gate: false, chargeTo: origin },
    });
    let validPaywall = false;
    if (res.status === 402) {
      const body = await readTextCapped(res, 64_000).catch(() => "");
      const challenge = challengeFromLive402({ header: res.headers.get("payment-required"), body: body.slice(0, 64_000) });
      validPaywall = quoteFromAccepts(acceptsOfChallenge(challenge)) != null || isMppChallenge(res.headers.get("www-authenticate"));
    } else {
      await res.body?.cancel?.().catch?.(() => {});
    }
    reading = { status: res.status, validPaywall };
  } catch (e) {
    if (e?.sellerLoadSkip) return { status: 503, ...base, removed: false, refused: "not_read", error: "the live read was held back by this host's request budget; nothing was removed" };
    reading = { status: 0, failure: probeFailureCode(e) };
  }
  const live = reading.status ? { status: reading.status, ...(reading.status === 402 ? { validPaywall: reading.validPaywall } : {}) } : { failure: reading.failure };
  if (reading.status === 402 && reading.validPaywall) {
    return { status: 409, ...base, removed: false, refused: "live_402", live, error: "the route answered a valid 402 just now; nothing was removed" };
  }
  // A 402 we could not read is still a paywall answering: never removed here.
  const deadAnswer = reading.status ? ROUTE_REMOVAL_STATUSES.includes(reading.status) : ROUTE_REMOVAL_UNREACHABLE.has(reading.failure);
  if (!deadAnswer) return { status: 409, ...base, removed: false, refused: "inconclusive", live, error: "the live read did not show whether the route is paid; nothing was removed" };
  if (dryRun) return { status: 200, ...base, dryRun: true, removed: false, removable: true, live };
  markRouteGone(origin, method, route, { kind: "410" });
  const current = cache.get(origin);
  if (current && Array.isArray(current.tools)) {
    const tools = current.tools.slice();
    if (dropGoneRoutes(tools, origin)) cache.set(origin, { ...current, tools });
  }
  console.log(`[x402-index] route removed by operator: ${origin} ${method} ${route}${note ? ` (${String(note).slice(0, 200)})` : ""}`);
  return { status: 200, ...base, removed: true, live, returnsBy: "a re-registration of the origin, or after the mark lapses if the route then proves itself" };
}

// probePaywall's answer when the probe was not sent (src/seller-load.js).
const PAYWALL_NOT_SENT = Symbol("paywall-not-sent");
/** The paywall verdict a crawl stores: a fresh probe on this seller's turn,
 *  else (or when the probe was held back) the last reading carried forward. */
async function paywallForCrawl(prev, tools, { origin = null, redirectedTo, force, pastDeadline, gated, probeExamples = null }) {
  if (pastDeadline()) return prev?.paywall ?? null;
  const turn = paywallProbeTurn(prev, { force, tools, origin });
  if (!turn) return prev?.paywall ?? null;
  const v = await probePaywall(tools, { redirectedTo, gated, probeExamples });
  // A scoring read that sent nothing (no paid route to ask, or the host's
  // load controls held it back) gives its place back to the next seller.
  if (turn === PAYWALL_SCORING_TURN && (v === PAYWALL_NOT_SENT || v == null)) paywallScoringBudget++;
  return v === PAYWALL_NOT_SENT ? (prev?.paywall ?? null) : v;
}
// The answers to our own malformed probe request, read as no verdict.
const PAYWALL_PROBE_SHAPE_STATUSES = new Set([400, 415, 422]);
/** A paywall probe that read no verdict: `ok` is null, never a failure;
 *  paywallVerdictExpired re-probes it after the failure window. */
function paywallUnknown(url, error, status, reason) {
  return { ok: null, unknown: true, status, url, at: Date.now(), error, reason, mpp: false };
}

// BACK OFF FROM AN ORIGIN THAT KEEPS SAYING NO.
//
// The crawl runs on a fixed cycle and treated an origin that had 404'd hundreds
// of times exactly like a healthy one. A seller wrote in (#645) to report 686
// requests in a week to a /.well-known/x402 that returned 404 every single
// time. They were gracious about it; it was still us hammering someone else's
// origin ~98 times a day to re-learn a fact we already knew.
//
// "Gentle on third-party sellers" was true of the INTERVAL and false of the
// behaviour. An origin that has failed N crawls in a row is re-tried on a
// widening schedule instead, capped, and any success resets it immediately -
// so a seller who fixes their manifest is picked up within the hour rather
// than being punished for having been broken.
// Indexed by CONSECUTIVE failure count, so index 0 is unused and 1..3 are
// deliberately free: three transient failures in a row must not cost a seller
// their listing freshness. Sustained failure widens from 30m to 6h and stops
// there - an origin is never permanently abandoned, because the whole point is
// to notice when they fix it.
export { WELL_KNOWN_PATH, discoveryNote };

const CRAWL_BACKOFF_STEPS_MS = [0, 0, 0, 0, 30 * 60 * 1000, 2 * 60 * 60 * 1000, 6 * 60 * 60 * 1000];
// Keyed origin+PATH, not origin. The first version of this backed off only the
// manifest probe, because that was the path the reporting seller named - and
// the crawl asks every origin for four different files. Measured afterwards:
// 687 indexed sellers reach the fallback chain, an empirical 21 of 25 sampled
// serve NONE of /openapi.json, /agents.json or /llms.txt, and all three were
// re-asked on every cycle forever. That was ~500,000 404s a day across the
// index, roughly 700x the volume of the report that started this, and two of
// those three paths were added in the same afternoon as the fix.
//
// Fixing one named path and leaving its three siblings ungated is the shape of
// bug worth naming: the report is a sample, not the population.
const crawlBackoff = new Map(); // `${origin}|${path}` -> { fails, nextAt }
const bkey = (originUrl, path) => `${originUrl}|${path}`;

/** Should we probe this origin's `path` now?
 *  Scoped per PATH, never per origin: the seller in #645 was serving a complete
 *  catalogue at /agents.json the entire time we were 404ing on the well-known
 *  path. Skipping the origin outright would have cost us their catalogue to
 *  save them a request; skipping only the dead path costs nothing. */
export function probeDue(originUrl, path, now = Date.now()) {
  const b = crawlBackoff.get(bkey(originUrl, path));
  return !b || now >= b.nextAt;
}
// Our own side failing a read (crawlReadFailureIsOurs) is not the seller's
// answer, but a path that never completes on our side still costs a crawl
// slot every cycle: every CRAWL_OURS_PER_STEP consecutive such failures count
// as one step of the same backoff (a slower one).
export const CRAWL_OURS_PER_STEP = 3;
const crawlOursStreak = new Map();
export function noteProbeOursFailure(originUrl, path, now = Date.now()) {
  const k = bkey(originUrl, path);
  const n = (crawlOursStreak.get(k) || 0) + 1;
  if (n >= CRAWL_OURS_PER_STEP) { crawlOursStreak.delete(k); noteProbeOutcome(originUrl, path, false, now, { keepStreak: true }); return true; }
  if (!crawlOursStreak.has(k) && crawlOursStreak.size >= 20_000) crawlOursStreak.delete(crawlOursStreak.keys().next().value);
  crawlOursStreak.set(k, n);
  return false;
}
export function noteProbeOutcome(originUrl, path, ok, now = Date.now(), { keepStreak = false } = {}) {
  const k = bkey(originUrl, path);
  if (!keepStreak) crawlOursStreak.delete(k);
  if (ok) { crawlBackoff.delete(k); return; }
  const fails = (crawlBackoff.get(k)?.fails || 0) + 1;
  const step = CRAWL_BACKOFF_STEPS_MS[Math.min(fails, CRAWL_BACKOFF_STEPS_MS.length - 1)];
  crawlBackoff.set(k, { fails, nextAt: now + step });
}

/** Clear every per-path crawl backoff for ONE origin, and the conditional-request
 *  validators with them. Used only by an explicit re-registration: the seller is
 *  asking us to look again, so a path we backed off (or a document we would
 *  revalidate and be told is unchanged) must be re-read rather than skipped.
 *  Scoped to the caller's own origin and rate-limited upstream (5/hour/IP). */
// When an origin was last force-re-crawled by an explicit registration, so the
// cost of that lever is bounded AT THE ORIGIN rather than per caller. Capped
// like every other unbounded-key map here; a restart forgets, which at worst
// allows one extra re-read per origin.
const forcedCrawlAt = new Map();
const FORCED_CRAWL_COOLDOWN_MS = Math.max(60_000, Number(process.env.INDEX_FORCE_CRAWL_COOLDOWN_MS || 15 * 60_000));
export function forcedCrawlDue(originUrl, now = Date.now()) {
  const at = forcedCrawlAt.get(originUrl);
  return !at || now - at >= FORCED_CRAWL_COOLDOWN_MS;
}
export function noteForcedCrawl(originUrl, now = Date.now()) {
  if (forcedCrawlAt.size > 2000) {
    for (const [k, t] of forcedCrawlAt) if (now - t >= FORCED_CRAWL_COOLDOWN_MS) forcedCrawlAt.delete(k);
    if (forcedCrawlAt.size > 2000) forcedCrawlAt.clear();
  }
  forcedCrawlAt.set(originUrl, now);
  cooldownShare(() => shared.flagSet(COOL_FORCED, originUrl, now + FORCED_CRAWL_COOLDOWN_MS, { now }), COOL_FORCED, originUrl);
}
export function __resetForcedCrawlForTest() {
  forcedCrawlAt.clear(); repriceAt.clear(); repriceSpend.clear();
  for (const nk of coolKeys) { const [n, k] = nk.split("\u0000"); void sharedWrite("index-cooldown", n === COOL_SPEND ? shared.windowClear(n, k) : shared.flagSet(n, k, 0)); }
  coolKeys.clear();
}

// THE COOLDOWNS ARE SHARED BETWEEN CONTAINERS (src/shared-limits.js): each
// window is a flag per origin and each re-price spend a weighted window entry,
// so a re-registration landing on the other container honours them. The local
// maps stay the floor: a store that does not answer leaves each container
// deciding on its own counters, as with one container.
const COOL_FORCED = "index-forced-crawl", COOL_REPRICE = "index-reprice", COOL_SPEND = "index-reprice-spend";
const coolKeys = new Set(); // "name\u0000origin" written by this process (test reset only)
let coolSeq = 0;
function cooldownShare(op, name, origin) {
  if (coolKeys.size < 5000) coolKeys.add(`${name}\u0000${origin}`);
  void sharedWrite("index-cooldown", op());
}
/** Fold the shared cooldowns for one origin into the local maps. Never throws. */
async function refreshOriginCooldowns(originUrl, now = Date.now()) {
  if (coolShift) await coolShift;
  try {
    const [f, r, w] = await Promise.all([
      shared.flagGet(COOL_FORCED, originUrl, { now }),
      shared.flagGet(COOL_REPRICE, originUrl, { now }),
      shared.windowRead(COOL_SPEND, originUrl, { windowMs: HOUR_MS, now }),
    ]);
    if (f?.ok && f.until > now) { const at = f.until - FORCED_CRAWL_COOLDOWN_MS; if (!(forcedCrawlAt.get(originUrl) >= at)) forcedCrawlAt.set(originUrl, at); }
    if (r?.ok && r.until > now) { const at = r.until - REPRICE_COOLDOWN_MS; if (!(repriceAt.get(originUrl) >= at)) repriceAt.set(originUrl, at); }
    if (w?.ok && Number(w.sum) > spentThisHour(originUrl, now)) {
      repriceSpend.set(originUrl, Array.isArray(w.entries) && w.entries.length ? w.entries.map((e) => ({ at: Number(e.score), n: Number(e.weight) || 0 })) : [{ at: now, n: Number(w.sum) }]);
    }
  } catch (e) { noteSharedLimitsDegraded("index-cooldown", { error: e?.message }); }
}

// The same bound for the re-registration's live-402 re-price: a window per
// origin, and an hourly allowance of route probes per origin across calls.
// A restart forgets both, which at worst allows one extra pass per origin.
const repriceAt = new Map();      // origin -> last re-price start
const repriceSpend = new Map();   // origin -> [{ at, n }]
const REPRICE_COOLDOWN_MS = Math.max(60_000, Number(process.env.INDEX_REPRICE_COOLDOWN_MS || 10 * 60_000));
const REPRICE_MAX_PER_ORIGIN_HOUR = Math.max(1, Number(process.env.INDEX_REPRICE_MAX_PER_ORIGIN_HOUR || 240));
const HOUR_MS = 3600_000;
function trimMap(map, keep) {
  if (map.size <= 2000) return;
  for (const [k, v] of map) if (!keep(v)) map.delete(k);
  if (map.size > 2000) map.clear();
}
let coolShift = null;
export function __shiftRecheckClocksForTest(ms) {
  for (const [k, t] of repriceAt) repriceAt.set(k, t - ms);
  for (const [k, t] of forcedCrawlAt) forcedCrawlAt.set(k, t - ms);
  for (const rows of repriceSpend.values()) for (const r of rows) r.at -= ms;
  // The shared copies move with them (read by the next refresh, which waits).
  const keys = [...coolKeys];
  coolShift = (async () => {
    const now = Date.now();
    for (const nk of keys) {
      const [n, k] = nk.split("\u0000");
      if (n === COOL_SPEND) {
        const w = await shared.windowRead(n, k, { windowMs: HOUR_MS + ms, now });
        await shared.windowClear(n, k);
        for (const e of w?.entries || []) if (now - (e.score - ms) < HOUR_MS) await shared.windowAdd(n, k, { windowMs: HOUR_MS, member: e.member, weight: e.weight, now, score: e.score - ms });
      } else {
        const f = await shared.flagGet(n, k, { now });
        if (f?.until) await shared.flagSet(n, k, f.until - ms, { now });
      }
    }
  })().catch(() => {});
  return coolShift;
}
export function repriceDue(originUrl, now = Date.now()) {
  const at = repriceAt.get(originUrl);
  return !at || now - at >= REPRICE_COOLDOWN_MS;
}
function noteReprice(originUrl, now = Date.now()) {
  trimMap(repriceAt, (t) => now - t < REPRICE_COOLDOWN_MS);
  repriceAt.set(originUrl, now);
  cooldownShare(() => shared.flagSet(COOL_REPRICE, originUrl, now + REPRICE_COOLDOWN_MS, { now }), COOL_REPRICE, originUrl);
}
function spentThisHour(originUrl, now = Date.now()) {
  const rows = (repriceSpend.get(originUrl) || []).filter((r) => now - r.at < HOUR_MS);
  if (rows.length) repriceSpend.set(originUrl, rows); else repriceSpend.delete(originUrl);
  return rows.reduce((a, r) => a + r.n, 0);
}
export function repriceAllowance(originUrl, now = Date.now()) {
  return Math.max(0, REPRICE_MAX_PER_ORIGIN_HOUR - spentThisHour(originUrl, now));
}
function spendRepriceAllowance(originUrl, n, now = Date.now()) {
  if (!(n > 0)) return;
  trimMap(repriceSpend, (rows) => rows.some((r) => now - r.at < HOUR_MS));
  const rows = repriceSpend.get(originUrl) || [];
  rows.push({ at: now, n });
  repriceSpend.set(originUrl, rows);
  cooldownShare(() => shared.windowAdd(COOL_SPEND, originUrl, { windowMs: HOUR_MS, member: `${process.pid}:${++coolSeq}:${now}`, weight: n, now }), COOL_SPEND, originUrl);
}
// What the register answer says about the re-check it did (or did not) run,
// so a seller whose call landed inside a window knows when to try again
// rather than reading a silent no-op as "the fix did not take".
function reverifyReport(originUrl, { reread, repriced, routesProbed }, now = Date.now()) {
  const left = (at, win) => (at ? Math.max(0, Math.ceil((at + win - now) / 1000)) : 0);
  const rereadAfter = reread ? 0 : left(forcedCrawlAt.get(originUrl), FORCED_CRAWL_COOLDOWN_MS);
  const repriceAfter = repriced ? 0 : left(repriceAt.get(originUrl), REPRICE_COOLDOWN_MS);
  const allowance = repriceAllowance(originUrl, now);
  const parts = [];
  parts.push(reread ? "documents re-read now" : `documents were re-read recently; the next re-read is available in ${rereadAfter}s`);
  if (repriced) parts.push(`${routesProbed} route(s) re-checked against their live 402 now`);
  else if (allowance <= 0) parts.push(`this origin's hourly re-check allowance (${REPRICE_MAX_PER_ORIGIN_HOUR} routes) is spent; it refills over the hour`);
  else parts.push(`routes were re-checked recently; the next re-check is available in ${repriceAfter}s`);
  return {
    documentsReread: reread,
    routesRechecked: repriced,
    routesProbed: repriced ? routesProbed : 0,
    rereadCooldownSeconds: Math.round(FORCED_CRAWL_COOLDOWN_MS / 1000),
    recheckCooldownSeconds: Math.round(REPRICE_COOLDOWN_MS / 1000),
    nextRereadInSeconds: rereadAfter,
    nextRecheckInSeconds: repriceAfter,
    recheckAllowancePerHour: REPRICE_MAX_PER_ORIGIN_HOUR,
    recheckAllowanceLeft: allowance,
    note: `${parts.join("; ")}. The crawler also re-reads every listed origin on its own cycle.`,
  };
}

export function clearOriginProbeState(originUrl) {
  let cleared = 0;
  for (const k of [...crawlBackoff.keys()]) {
    if (k.startsWith(`${originUrl}|`)) { crawlBackoff.delete(k); cleared++; }
  }
  cleared += clearValidatorsFor(originUrl);
  return cleared;
}

/** Convenience wrapper for the manifest path (the original call site). */
export function manifestProbeDue(originUrl, now = Date.now()) {
  return probeDue(originUrl, WELL_KNOWN_PATH, now);
}
export function __noteCrawlOutcomeForTest(originUrl, ok, now) { return noteCrawlOutcome(originUrl, ok, now); }
function noteCrawlOutcome(originUrl, ok, now = Date.now()) {
  return noteProbeOutcome(originUrl, WELL_KNOWN_PATH, ok, now);
}

/** Probes currently backed off, for the seller-facing gap report. `origin` is
 *  kept alongside `path` so a consumer can still group by seller. */
export function crawlBackoffState() {
  return [...crawlBackoff.entries()].map(([k, b]) => {
    const i = k.lastIndexOf("|");
    return { origin: k.slice(0, i), path: k.slice(i + 1), fails: b.fails, nextAt: b.nextAt };
  });
}

// ROBOTS.TXT. We honour it, and until now we did not - while our own tollbooth
// product and the site-crawl tool both do, which is a double standard we would
// rightly be called out for and a good way to get null-routed at an edge.
//
// The parser is kit.js's, deliberately: it already carries the catastrophic-
// backtracking guard (a rule with chained wildcards against a long path is
// exponential, and both sides are third-party text). A second implementation
// here would be a second place for that to be got wrong.
//
// FAILS OPEN. A robots.txt we cannot fetch or parse allows the crawl: this is a
// politeness control, and dropping thousands of sellers out of the index over a
// transient 500 on an unrelated file would be a worse outcome than one extra
// request. An explicit Disallow that matches is honoured, and RECORDED on the
// entry rather than silently shrinking the index - a seller who has excluded us
// should be visible as excluded, not absent.
const ROBOTS_TTL_MS = 24 * 60 * 60 * 1000;  // robots.txt is not a hot document
const ROBOTS_MAX_BYTES = 512 * 1024;
const robotsCache = new Map();               // origin -> { groups, at }
// The crawler's own product token; a group for the older "Agent402" token is
// still matched, since robotsAllows picks a group whose name the token contains.
const ROBOTS_UA = CRAWLER_TOKEN;

// `fetchText` is injectable so the policy can be tested without a network or a
// resolvable hostname. The default is the real guarded fetch; a test that
// stubbed global fetch instead would silently exercise nothing, because
// assertPublicUrl rejects an unresolvable host before any request is made -
// which is exactly how the first version of the test passed its fail-open cases
// and proved nothing about the blocking ones.
async function robotsGroupsFor(sellerKey, fetchText) {
  // robots.txt is a HOST document: a path seller reads its host's root file,
  // and every seller on one host shares one cached read.
  const originUrl = sellerHostRootOf(sellerKey);
  const hit = robotsCache.get(originUrl);
  if (hit && Date.now() - hit.at < ROBOTS_TTL_MS) return hit.groups;
  let groups = [];
  try {
    const text = fetchText
      ? await fetchText(`${originUrl}/robots.txt`)
      : (await crawlRead(`${originUrl}/robots.txt`, { maxBytes: ROBOTS_MAX_BYTES })).html;
    groups = parseRobots(String(text || ""));
  } catch (e) {
    // A read we did not send (its redirect lands on a host past its landed
    // allowance) is no answer: nothing is cached, and the crawl waits.
    if (e?.landingHeld) throw e;
    groups = [];   // unreachable, 404, oversize: nothing to honour
  }
  robotsCache.set(originUrl, { groups, at: Date.now() });
  return groups;
}

/** The matched rule when this origin's robots.txt forbids us this path, else null. */
const OPENAPI_PATH = "/openapi.json";
// True when some group in this robots.txt is addressed to US by name (the
// same substring rule robotsAllows uses to pick a group). A rule written for
// Agent402 specifically is a deliberate refusal and is honoured everywhere.
function robotsNamesUs(groups) {
  const ua = ROBOTS_UA.toLowerCase();
  return groups.some((g) => (g.agents || []).some((a) => a !== "*" && ua.includes(String(a).toLowerCase())));
}

export async function robotsForbids(originUrl, path, { fetchText, manifestPublished = false } = {}) {
  // The x402 discovery document is EXEMPT from robots gating. robots.txt is a
  // control on content crawling; /.well-known/x402 is a protocol endpoint
  // (RFC 8615) a seller publishes for the sole purpose of being fetched by
  // payment-discovery clients. An API host's blanket Disallow: / - a common
  // default - otherwise permanently hides the very document the seller serves
  // to be found: measured live 2026-09-01 on one seller (manifest 200,
  // robots Disallow /, entry stuck as textless registry synthesis, invisible
  // to every route query). Everything else the crawler touches - llms.txt,
  // homepages, tool probes - stays robots-honoured.
  //
  // ONE extension (2026-09-02): once a seller has published that manifest,
  // /openapi.json at the same origin is read even under a BLANKET Disallow.
  // The manifest is the seller's opt-in to machine discovery, and the OpenAPI
  // is the document that NAMES the routes the manifest lists as bare
  // "POST /api/v1/exa/search" strings. Without it, that seller's 128
  // routes carried their path as their name and could not match ordinary
  // task text ("web search" finds nothing in "/api/v1/search"), while the
  // seller's own OpenAPI called that route "Grok Live Search" with a
  // description - measured 2026-09-02, the same day the Solana router was
  // proven against them by typing the path. The exemption never ADDS routes
  // (the merge only enriches paths the manifest or a registry already
  // vouched for), applies only with the manifest in hand (the no-manifest
  // fallback stays robots-honoured), and yields to a robots group that names
  // Agent402 specifically: a blanket `User-agent: *` `Disallow: /` on an API
  // host is a default, a rule addressed to us is a decision.
  if (path === WELL_KNOWN_PATH) return null;
  const groups = await robotsGroupsFor(originUrl, fetchText);
  if (!groups.length) return null;
  // Rules match the path on the HOST, so a path seller's documents are checked
  // at their full location under its prefix.
  const verdict = robotsAllows(groups, ROBOTS_UA, `${sellerPrefixOf(originUrl)}${path}`);
  if (verdict.allowed) return null;
  if (manifestPublished && path === OPENAPI_PATH && !robotsNamesUs(groups)) return null;
  return verdict.matchedRule || "Disallow";
}
export function __resetRobotsCacheForTest() { robotsCache.clear(); }

// The crawl's document reads (robots.txt and every per-origin probe) go through
// this one binding. It is the guarded safeFetch in production; a test swaps it
// for a stub so the real crawl pipeline can be driven without a network (a
// stubbed global fetch would exercise nothing, because safeFetch resolves the
// host before it fetches).
let crawlFetch = (url, opts) => safeFetch(url, opts);
export function __setCrawlFetchForTest(fn) { crawlFetch = typeof fn === "function" ? fn : (url, opts) => safeFetch(url, opts); }
/** One crawler read of a seller document: counted against the host's day
 *  (src/seller-load.js; a read inside a crawl already started is never
 *  refused), and a 429 or 503 holds the host until its Retry-After. Each
 *  redirect hop is a request of its own, counted on the same day before it is
 *  sent; a hop onto another operator's host is also counted on that host's
 *  landed allowance and is not sent past it (LandingHeld, landingGate). */
async function crawlRead(url, opts) {
  const unscheduled = readIsUnscheduled();
  const b = await sellerLoad.takeBudget(url, "crawler", { essential: true, unscheduled });
  if (b?.ok === false && b.heldBy) throw new RequestHeld(b.heldBy, b.retryAfterSeconds);
  try {
    return await crawlFetch(url, { ...opts, userAgent: CRAWLER_UA, beforeRedirect: landingGate(url, "crawler", { unscheduled }) });
  } catch (e) {
    if (e?.landingHeld) throw e;
    const st = Number(e?.upstreamStatus);
    // A registration's read holds only its registrant's reads (seller-load).
    if (st === 429 || st === 503) await sellerLoad.noteThrottle(url, st, Number(e?.retryAfter || e?.upstreamRetryAfter) || null, { unscheduled });
    throw e;
  }
}
export async function __crawlSellerForTest(originUrl, opts) { return crawlSeller(originUrl, opts); }
// Where an origin's read was last held back (LandingHeld): the host its
// documents redirect to. Its scheduled crawl then waits, without a request to
// either host, until that host's landed allowance has room (the next UTC day).
const landingHeldOn = new Map();   // origin -> the landing host's origin
const LANDING_HELD_CAP = 5_000;
function noteLandingHeld(origin, host) {
  if (!host) return;
  landingHeldOn.delete(origin);
  landingHeldOn.set(origin, `https://${host}`);
  while (landingHeldOn.size > LANDING_HELD_CAP) landingHeldOn.delete(landingHeldOn.keys().next().value);
}
/** One origin's turn in a scheduled crawl cycle: its load controls
 *  (src/seller-load.js) decide whether it is read; null when it was, else why
 *  it waits ("throttled", "budget", "landing" or "unchanged") or why its read
 *  did not count (a KEEP_PREVIOUS word of src/crawl-parse.js: a document it
 *  served was not parsed). "landing": its documents are read from another
 *  operator's host whose landed allowance for the day is spent. Either way the
 *  entry stays as the last completed read left it. */
async function crawlScheduled(origin, outcome = { ours: false }) {
  // A document of this origin was not parsed on its last read (KeptPrevious):
  // its scheduled turns pass under the same word with no request until the
  // parser's memory of that document ends (crawlParseRecallMs), rather than
  // fetching and hashing a document of megabytes each cycle only to keep the
  // entry as it is. The entry is not touched either way.
  // A document that ended the parser is the seller's document, not a limit
  // of ours, so its waiting turns never move the hold of the last good
  // listing (noteTurnNotRead); one too long to parse here is our limit.
  const keptWait = keptPreviousWait(origin);
  if (keptWait) { if (keptWait !== KEEP_PREVIOUS.ended) noteTurnNotRead(origin); return keptWait; }
  const landsOn = [cache.get(origin)?.redirectedTo, landingHeldOn.get(origin)].filter(Boolean);
  const plan = await sellerLoad.crawlPlan(origin, { landsOn });
  if (plan.skip) { noteTurnNotRead(origin); return plan.skip; }
  landingHeldOn.delete(origin);
  sellerLoad.noteSlowRead(origin, "x402");
  const read = await crawlSeller(origin, { scheduled: true, revisitIntervalMs: plan.intervalMs }, outcome);
  if (read?.landingHeld) { noteTurnNotRead(origin); return read.heldBy ? "budget" : "landing"; }
  // A document not parsed: the turn passes with the entry as it was, under the reason word.
  if (read?.keptPrevious) { if (read.keptPrevious !== KEEP_PREVIOUS.ended) noteTurnNotRead(origin); return read.keptPrevious; }
  return null;
}
// origin -> { word, until }: an origin whose last read held a document the
// crawl did not parse, and until when its scheduled turns wait (crawlScheduled).
const keptPreviousUntil = new Map();
function noteKeptPrevious(origin, word, at = Date.now()) {
  keptPreviousUntil.delete(origin);
  keptPreviousUntil.set(origin, { word, until: at + Math.max(0, Number(crawlParseRecallMs()) || 0) });
  while (keptPreviousUntil.size > LANDING_HELD_CAP) keptPreviousUntil.delete(keptPreviousUntil.keys().next().value);
}
// THE KEEP IS BOUNDED. origin -> { since, count }: the reads in a row whose
// document was not parsed, from the first of them. A read that completes
// ends the run. Once the run reaches KEPT_PREVIOUS_MAX_IN_A_ROW reads, or has
// lasted the hold of a last good listing (CRAWL_HOLD_MS), the entry reads the
// seller's failed read (keptPreviousExpired): its listing is no longer held,
// so a document that keeps ending the parser cannot keep an old listing, its
// prices and its description standing past that bound.
const KEPT_PREVIOUS_MAX_IN_A_ROW = 3;
const keptRuns = new Map();
let keptBoundHoldMs = null; // a test's hold in place of CRAWL_HOLD_MS
/** Test seam: the time bound of a run of kept reads (null restores CRAWL_HOLD_MS). */
export function __setKeptBoundForTest(holdMs = null) { keptBoundHoldMs = holdMs; keptRuns.clear(); }
function noteKeptRun(origin, now = Date.now()) {
  const r = keptRuns.get(origin) || { since: now, count: 0 };
  r.count++;
  keptRuns.delete(origin);
  keptRuns.set(origin, r);
  while (keptRuns.size > LANDING_HELD_CAP) keptRuns.delete(keptRuns.keys().next().value);
  return r;
}
function keptPreviousExpired(origin, word, message, now = Date.now()) {
  const run = noteKeptRun(origin, now);
  const holdMs = keptBoundHoldMs ?? CRAWL_HOLD_MS;
  if (run.count < KEPT_PREVIOUS_MAX_IN_A_ROW && now - run.since < holdMs) return false;
  const prev = cache.get(origin);
  if (!prev || typeof prev !== "object") return false;
  cache.set(origin, {
    ...prev,
    readIncomplete: undefined,
    holdFromAt: undefined,
    errorOurs: undefined,
    error: `a document this origin serves was not parsed on ${run.count} reads in a row (${word}); the listing from the last completed read is no longer held: ${String(message || "").slice(0, 120)}`,
    fetchedAt: now,
    history: rollHistory(prev, false),
  });
  return true;
}
function keptPreviousWait(origin, now = Date.now()) {
  const k = keptPreviousUntil.get(origin);
  if (!k) return null;
  if (k.until <= now) { keptPreviousUntil.delete(origin); return null; }
  return k.word;
}
// When an origin's scheduled turn last passed without a read because of a
// limit of ours (a spent day, a Retry-After, a landing allowance, the slow
// cycle, a back-off, a shared turn that ended): the hold of its last good
// listing (crawlHoldsLastGood) counts from then, so a seller is never dropped
// from the router because we chose not to read it. Only until a read of it
// fails: the hold start is then fixed (holdOnOurs in crawlSeller).
const turnNotReadAt = new Map();   // origin -> ms
function noteTurnNotRead(origin, at = Date.now()) {
  turnNotReadAt.delete(origin);
  turnNotReadAt.set(origin, at);
  while (turnNotReadAt.size > LANDING_HELD_CAP) turnNotReadAt.delete(turnNotReadAt.keys().next().value);
}
export async function __crawlScheduledForTest(originUrl) { return crawlScheduled(originUrl); }
/** Test seam: when an origin's scheduled turn last passed for a limit of ours (null when never). */
export function __turnNotReadAtForTest(originUrl) { return turnNotReadAt.get(originUrl) ?? null; }
/** Test seam: one whole crawl cycle (no lease), and the summary it logged. */
export async function __runCrawlCycleForTest() { await runCrawl(); return lastCycleSummary; }

/** Did this crawl read fail on our side? Our own deadline or abort, our
 *  resolver failing to finish a lookup, our own byte cap on the document, or
 *  a connection our own network path could not make (source-unreachable with
 *  EADDRNOTAVAIL, OUR_EGRESS_CONNECT_CODES). Positive identification only: an
 *  HTTP status the seller sent (upstreamStatus), a body that is not the
 *  document, a redirect it chose, its robots.txt, a name that does not
 *  resolve, a connection its host refused, reset or failed TLS on, and no
 *  route to its host or network (EHOSTUNREACH, ENETUNREACH, which an ICMP
 *  answer near the host can carry) are the seller's host and read false. Exported for the test. */
export function crawlReadFailureIsOurs(e) {
  if (!e || typeof e !== "object") return false;
  if (e.landingHeld) return true;                // a hop we did not send (src/seller-load.js LandingHeld)
  if (e.upstreamStatus != null || e.robotsBlocked) return false;
  if (e.hint === "source-timeout") return true;
  if (e.code === "EDNSUNAVAILABLE") return true; // fetch-guard's lookupUnavailable: our resolver
  if (e.hint === "source-unreachable" && typeof e.transportCode === "string" && OUR_EGRESS_CONNECT_CODES.has(e.transportCode)) return true;
  if (e.statusCode === 413) return true;         // fetch-guard's own maxBytes cut, not a seller 413
  return e.name === "AbortError" || e.name === "TimeoutError";
}

// A READ THAT DID NOT COMPLETE IS NOT A VERDICT. One timed-out crawl used to
// roll a failure into the seller's history, which made it unroutable
// (`crawl_failed`) for a whole cycle and counted toward the path backoff. Now
// a failed crawl in which at least one read failed on our side keeps the last
// good entry as it was, with `readIncomplete` beside it, while that entry is
// recent: its last completed crawl succeeded within INDEX_CRAWL_HOLD_HOURS
// (default 6, a dozen cycles). Past that it is treated as before. When at
// least half of the previous cycle's crawls ended on our side, the cause is
// read as ours and the hold does not age out until a cycle reads normally.
const CRAWL_HOLD_MS = (() => { const n = Number(process.env.INDEX_CRAWL_HOLD_HOURS); return (Number.isFinite(n) && n >= 0 ? n : 6) * 3600_000; })();
const CRAWL_OURS_SIDE_SHARE = 0.5;
const CRAWL_OURS_MIN_SAMPLE = 20;
// `read` counts the crawls that ran; `done` and `ours` also hold the votes of
// backed-off origins (runCrawl). The sample floor is met by reads alone: a
// vote repeats a rate, it is not another observation.
let crawlCycleTally = { done: 0, ours: 0, read: 0 };
let lastCycleOursShare = 0;
/** Close a cycle's tally: the share of crawls that ended on our side. */
function closeCrawlCycleTally() {
  const { done, ours, read } = crawlCycleTally;
  lastCycleOursShare = read >= CRAWL_OURS_MIN_SAMPLE && done > 0 ? ours / done : 0;
  crawlCycleTally = { done: 0, ours: 0, read: 0 };
  return lastCycleOursShare;
}

// WHOSE SIDE A BROAD FAILURE IS ON. The share above is counted over reads of
// sellers' origins, and a read that times out counts as ours, so the share
// alone is evidence a seller can supply: its own origins not answering. It
// still decides the hold of a last good listing (crawlHoldsLastGood), which
// only keeps entries as they were. The verdict that leaves a UTC day out of
// every seller's reputation record (ourSideVerdict) asks for more, all of it:
//   - the cycle's share is at least CRAWL_OURS_SIDE_SHARE;
//   - one vote per OPERATOR (operatorKey, the registrable domain), however
//     many origins it runs: an operator votes "ours" when at least half of
//     its reads this cycle ended on our side;
//   - at least CRAWL_OURS_MIN_OPERATORS distinct operators voted "ours", and
//     they are at least half of the operators read;
//   - a control read of our own failed too (setOurSideControl: hosts no
//     seller runs, read through the same egress). Every control read must
//     have failed; a control that was not wired, read nothing, or got an
//     answer from any host confirms nothing, and the day stands.
// The control is read when the operator floor is first met inside the cycle
// (near the failures) and once more at its close when the first one answered.
export const CRAWL_OURS_MIN_OPERATORS = 10;
const OUR_SIDE_CONTROL_WAIT_MS = 15_000;
let cycleOperators = new Map();   // operatorKey -> { read, ours }, this cycle
let cycleOursOperators = 0;       // operators with at least one read on our side
let cycleControl = null;          // the in-cycle control read's promise
let ourSideControl = null;
/** `fn()` resolves to { checked, failed }: how many control reads of hosts no
 *  seller runs were made, and how many got no answer. Null unwires it. */
export function setOurSideControl(fn) { ourSideControl = typeof fn === "function" ? fn : null; }
async function readOurSideControl() {
  if (!ourSideControl) return null;
  try {
    const r = await Promise.race([ourSideControl(), new Promise((res) => setTimeout(() => res(null), OUR_SIDE_CONTROL_WAIT_MS).unref?.())]);
    const checked = Math.trunc(Number(r?.checked)), failed = Math.trunc(Number(r?.failed));
    return Number.isFinite(checked) && Number.isFinite(failed) && checked >= 0 && failed >= 0 && failed <= checked ? { checked, failed } : null;
  } catch { return null; }
}
const controlFailed = (c) => !!c && c.checked >= 1 && c.failed === c.checked;
function noteOperatorRead(originUrl, ours) {
  if (!crawlInFlight) return;      // a read outside a cycle casts no vote
  let k;
  try { k = operatorKey(originUrl); } catch { return; }
  let row = cycleOperators.get(k);
  if (!row) { row = { read: 0, ours: 0 }; cycleOperators.set(k, row); }
  row.read++;
  if (!ours) return;
  if (row.ours++ === 0) cycleOursOperators++;
  if (cycleOursOperators >= CRAWL_OURS_MIN_OPERATORS && !cycleControl) cycleControl = readOurSideControl();
}
/** How the operators read this cycle voted (one vote each). */
export function operatorVotes(operators) {
  let read = 0, ours = 0;
  for (const row of operators instanceof Map ? operators.values() : []) {
    if (!(row?.read > 0)) continue;
    read++;
    if (row.ours / row.read >= CRAWL_OURS_SIDE_SHARE) ours++;
  }
  return { operatorsRead: read, operatorsOurs: ours, operatorShare: read ? ours / read : 0 };
}
/** The verdict and its evidence (see above). `control` is { checked, failed }
 *  or null. Pure. */
export function ourSideVerdict({ operators, share = 0, control = null } = {}) {
  const v = operatorVotes(operators);
  const votes = Number(share) >= CRAWL_OURS_SIDE_SHARE && v.operatorsOurs >= CRAWL_OURS_MIN_OPERATORS && v.operatorShare >= CRAWL_OURS_SIDE_SHARE;
  const c = control && Number.isFinite(control.checked) && Number.isFinite(control.failed) ? { checked: control.checked, failed: control.failed } : null;
  return {
    broad: votes && controlFailed(c),
    share: Number((Number(share) || 0).toFixed(3)),
    operatorsRead: v.operatorsRead, operatorsOurs: v.operatorsOurs, operatorShare: Number(v.operatorShare.toFixed(3)),
    minOperators: CRAWL_OURS_MIN_OPERATORS, control: c,
    reason: !votes ? (Number(share) < CRAWL_OURS_SIDE_SHARE ? "share" : v.operatorsOurs < CRAWL_OURS_MIN_OPERATORS ? "operators-under-floor" : "operators-under-half") : !c ? "no-control" : controlFailed(c) ? "confirmed" : "control-answered",
  };
}
/** Close the cycle's operator tally into the verdict; the control is read
 *  again only when the votes passed and the in-cycle read did not fail. */
async function closeOurSideVerdict(share) {
  const operators = cycleOperators;
  const pending = cycleControl;
  cycleOperators = new Map(); cycleOursOperators = 0; cycleControl = null;
  let verdict = ourSideVerdict({ operators, share, control: null });
  if (verdict.reason !== "no-control") return verdict;
  let control = pending ? await pending : null;
  if (!controlFailed(control)) control = (await readOurSideControl()) || control;
  return ourSideVerdict({ operators, share, control });
}
export function __closeCrawlCycleTallyForTest(tally) { crawlCycleTally = { done: 0, ours: 0, read: 0, ...tally }; return closeCrawlCycleTally(); }
export function __setLastCycleOursShareForTest(x) { lastCycleOursShare = Number(x) || 0; crawlCycleTally = { done: 0, ours: 0, read: 0 }; }
/** May this failed crawl keep `prev` as it was? Only an entry whose last
 *  completed crawl succeeded with a catalog the origin itself served. */
/** `holdFromAt`: when the window starts, if later than the last completed
 *  read (the end of a revisit wait, src/seller-load.js). */
export function crawlHoldsLastGood(prev, now = Date.now(), holdFromAt = 0) {
  if (!prev || typeof prev !== "object" || prev.error || prev.originResponded === false) return false;
  const h = prev.history;
  if (!Array.isArray(h) || !h.length || h[h.length - 1] !== 1) return false;
  if (!Array.isArray(prev.tools) || !prev.tools.length) return false;
  if (lastCycleOursShare >= CRAWL_OURS_SIDE_SHARE) return true;
  const at = Math.max(Number(prev.fetchedAt) || 0, Number(holdFromAt) || 0);
  return at > 0 && now - at <= CRAWL_HOLD_MS;
}
/** What the ?seller= detail and the index rows say about a read of ours that
 *  did not complete: the time, and that the listing from the last completed
 *  read stands. `errorKind` tells our incomplete read from the seller's answer. */
export function crawlReadFields(v) {
  const out = {};
  if (v?.readIncomplete && typeof v.readIncomplete === "object") {
    const at = Number(v.readIncomplete.at);
    out.lastReadIncomplete = {
      at: Number.isFinite(at) ? new Date(at).toISOString() : null,
      note: "our last read of this seller's documents did not complete (our time limit, our resolver or our size limit); the listing from the last completed read stands",
    };
  }
  if (v?.error) out.errorKind = v.errorOurs ? "our-read-incomplete" : "seller-answer";
  return out;
}
function heldEntry(prev, message, now = Date.now()) {
  return { ...prev, readIncomplete: { at: now, error: String(message || "").slice(0, 160) } };
}

/** Fetch `path` on `originUrl` unless it is backed off, recording the outcome.
 *  Every per-origin probe in the crawl goes through here so a new one cannot be
 *  added ungated the way /agents.json and /llms.txt were. Only a definite
 *  answer from the seller counts toward the backoff (crawlReadFailureIsOurs);
 *  our own side's failures count a slower step (noteProbeOursFailure). */
async function probePath(originUrl, path, { manifestPublished = false, conditional = true, ...opts } = {}) {
  if (!probeDue(originUrl, path)) throw new Error(`probe backed off: ${path}`);
  // Every per-origin probe already funnels through here, so this is the one
  // place robots has to be checked for it to be checked everywhere.
  const forbidden = await robotsForbids(originUrl, path, { manifestPublished });
  if (forbidden) throw Object.assign(new Error(`robots.txt forbids ${path} (${forbidden})`), { robotsBlocked: true });
  try {
    // CONDITIONAL REQUEST. We visit every seller every CRAWL_INTERVAL_MS, which
    // is 288 times a day per origin, and re-downloaded the whole document every
    // time - a manifest capped at 4MB and an openapi at 12MB, for content our
    // own comments describe as slow-changing. Sending the ETag / Last-Modified
    // we already hold lets the origin answer 304 with no body. It costs the
    // seller a header comparison instead of a document, and it is what any
    // well-behaved crawler does; the only reason it was missing is that nobody
    // had counted the requests.
    //
    // Validators are stored per (origin, path) and a 304 leaves them alone -
    // RFC 9110 allows a 304 to omit the ETag it matched on, so overwriting them
    // with a null read would disable revalidation from the second cycle on.
    // A fallback document is read unconditionally: that branch keeps no parsed
    // copy, so a 304 would only be followed by a second, full fetch.
    const stored = conditional ? validatorFor(originUrl, path) : null;
    const res = await crawlRead(`${originUrl}${path}`, { ...opts, validators: stored, allowNotModified: conditional });
    // A path seller's document must be served from under its own prefix. A
    // redirect to another path on the same host is another app's document,
    // and reading it as this seller's would attribute that app to it.
    if (sellerPrefixOf(originUrl) && res.finalUrl && !isUnderSeller(res.finalUrl, originUrl)) {
      throw new Error(`${path} was redirected outside the seller's path prefix`);
    }
    // A document served from another host is that host's document. It is this
    // seller's only when the landing host is its own (crossHostRedirectAccepted);
    // otherwise a bare origin would list someone else's routes under its name
    // by pointing its manifest or OpenAPI at them.
    const landed = !sellerPrefixOf(originUrl) && res.finalUrl ? redirectedOriginOf(originUrl, res.finalUrl) : null;
    if (landed && !crossHostRedirectAccepted(originUrl, landed)) {
      throw new Error(`${path} was redirected to another host (${hostnameOf(landed) || "unreadable"}); that host's routes are not listed under this origin`);
    }
    noteProbeOutcome(originUrl, path, true);
    if (res.notModified) {
      if (res.validators) rememberValidator(originUrl, path, res.validators);
      return res;
    }
    rememberValidator(originUrl, path, conditional ? res.validators || null : null);
    return res;
  } catch (e) {
    // A hop we did not send says nothing about this path: no backoff step.
    if (e?.landingHeld) throw e;
    if (!crawlReadFailureIsOurs(e)) noteProbeOutcome(originUrl, path, false);
    else noteProbeOursFailure(originUrl, path);
    throw e;
  }
}

// Per (origin, path) ETag / Last-Modified. Memory-only and bounded by the seed
// set, which is the same population the crawl already visits, so this cannot
// grow beyond it. Cleared for a path whose fetch produced no validators, so an
// origin that STOPS sending them stops being revalidated rather than being sent
// a validator it no longer honours.
const crawlValidators = new Map();
const vkey = (originUrl, path) => `${originUrl}${path}`;

export function validatorFor(originUrl, path) { return crawlValidators.get(vkey(originUrl, path)) || null; }
export function rememberValidator(originUrl, path, validators) {
  const k = vkey(originUrl, path);
  if (validators) crawlValidators.set(k, validators);
  else crawlValidators.delete(k);
}
/** Drop every stored validator for one origin, so its next probe is an
 *  UNCONDITIONAL read. Paired with the backoff clear on an explicit
 *  re-registration: a seller who edited a document and asks us to look again
 *  must not be answered 304 from our own remembered ETag. */
export function clearValidatorsFor(originUrl) {
  let n = 0;
  for (const k of [...crawlValidators.keys()]) {
    if (k.startsWith(originUrl)) { crawlValidators.delete(k); n++; }
  }
  return n;
}

/** Fetch and parse a JSON document, honouring 304.
 *
 *  A 304 carries no body, so the caller must supply what the previous fetch
 *  parsed. When that is missing - a restart dropped it, or the entry was
 *  evicted while the validator survived - we drop the validator and fetch the
 *  document properly rather than reporting a healthy seller as unreadable
 *  because of our own bookkeeping. That is the failure mode a naive 304 path
 *  produces: the origin is fine, we hold a validator, and we have nothing to
 *  pair it with.
 */
/** The body of a fallback document. The manifest branch keeps what its last
 *  fetch derived, but the fallback branch (no /.well-known/x402: /openapi.json,
 *  /agents.json, /llms.txt) keeps nothing, so a 304 there parsed an empty body
 *  and the seller lost every tool from its second crawl on: "\"undefined\" is
 *  not valid JSON" on 8 of 66 crawl_failed origins, 2026-10-07. Fallback reads
 *  are therefore unconditional; a 304 arrives here only when the manifest
 *  branch already fetched /openapi.json conditionally this crawl, and that one
 *  is re-read in full. */
async function fallbackBody(originUrl, path, res, opts) {
  if (!res?.notModified) return res?.html;
  rememberValidator(originUrl, path, null);
  return (await probePath(originUrl, path, opts)).html;
}

async function probeDoc(originUrl, path, opts, prevParsed) {
  return probeDocFrom(await probePath(originUrl, path, opts), originUrl, path, opts, prevParsed);
}
/** probeDoc's reading of an answer already in hand (`res`, from probePath). */
async function probeDocFrom(res, originUrl, path, opts, prevParsed) {
  const from = { origin: originUrl, doc: path };
  if (!res.notModified) return { parsed: await parseInCrawlLane(res.html, from), body: res.html, reused: false, finalUrl: res.finalUrl || null };
  // The previous document may be held packed; it is read only on a 304.
  const prevDoc = typeof prevParsed === "function" ? await prevParsed() : prevParsed;
  if (prevDoc != null) return { parsed: prevDoc, reused: true, finalUrl: res.finalUrl || null };
  rememberValidator(originUrl, path, null);
  const fresh = await probePath(originUrl, path, opts);
  return { parsed: await parseInCrawlLane(fresh.html, from), body: fresh.html, reused: false, finalUrl: fresh.finalUrl || null };
}

// WHAT A CRAWLED ENTRY KEEPS OF ITS MANIFEST. The parsed document is needed
// only while the crawl derives the seller's tools from it; every later reader
// uses the slim keys (slimManifestForMemory). Keeping the parsed object on the
// entry held every seller's full catalog document as heap objects for the
// whole cycle. What the next crawl needs is the document itself, and only when
// the origin can answer 304 (it sent a validator): then the body is kept
// gzip-packed (`manifestBody`) and parsed again only on that 304, so the
// derivation runs on exactly the document it ran on before.
const gzipAsyncRaw = promisify(gzip), gunzipAsyncRaw = promisify(gunzip);
// Each call starts in a crawl-lane turn: starting a zlib stream (its state and
// buffers, the input copied in) runs on this thread, and every crawl whose
// read landed in one poll phase started theirs in that one iteration.
const gunzipAsync = async (buf) => { await crawlLaneTurn(); return gunzipAsyncRaw(buf); };
async function packManifestBody(body) {
  if (typeof body !== "string" || !body) return null;
  await crawlLaneTurn();
  try { return await gzipAsyncRaw(Buffer.from(body, "utf8")); } catch { return null; }
}
// The same for an OpenAPI seller's derived rows: the next crawl needs them
// only when /openapi.json answers 304, so between crawls they are one packed
// buffer per seller instead of every row as heap objects.
async function packOpenapiRows(tools, routes, originUrl = null) {
  if (!Array.isArray(tools)) return null;
  // Serialised in the crawl lane (see parseInCrawlLane): concurrent crawls'
  // rows are not stringified back to back in one loop iteration,
  // and a long list is serialised a step of rows per lane slice: the bytes are
  // the ones JSON.stringify({ tools, routes }) gives (packedRowsSteps).
  try { return await gzipAsyncRaw(Buffer.concat(await crawlWalkLaned("pack-rows", { origin: originUrl, doc: `${tools.length}-rows` }, packedRowsSteps(tools, Array.isArray(routes) ? routes : [])))); } catch { return null; }
}
/** JSON.stringify({ tools, routes }) as UTF-8 buffers, a yield every
 *  PACK_STEP_ROWS rows: each element is serialised as JSON.stringify
 *  serialises an array's element (a value with no JSON form reads null), so
 *  the buffers joined are that call's bytes. */
const PACK_STEP_ROWS = 128;
function* packedRowsSteps(tools, routes) {
  const out = [];
  let text = '{"tools":[';
  const flush = () => { out.push(Buffer.from(text, "utf8")); text = ""; };
  for (const [open, list] of [["", tools], ['],"routes":[', routes]]) {
    text += open;
    for (let i = 0; i < list.length; i++) {
      text += (i ? "," : "") + (JSON.stringify(list[i]) ?? "null");
      if (i % PACK_STEP_ROWS === PACK_STEP_ROWS - 1) { flush(); yield; }
    }
  }
  text += "]}";
  flush();
  return out;
}
/** Test hook: the packed rows' text, built in steps. */
export function __packedRowsTextForTest(tools, routes) { return Buffer.concat(runSteps(packedRowsSteps(tools, routes))).toString("utf8"); }
/** The previous crawl's OpenAPI rows, for a 304: unpacked from the entry, or
 *  the arrays an entry seeded by a test still holds; null when there are none
 *  (the crawl then reads the document afresh). */
async function previousOpenapiRows(prev, originUrl = null) {
  if (Array.isArray(prev?.openapiTools)) return { tools: prev.openapiTools, routes: prev.openapiRoutes || [] };
  if (!Buffer.isBuffer(prev?.openapiPacked)) return null;
  try {
    const { tools, routes } = await parseInCrawlLane((await gunzipAsync(prev.openapiPacked)).toString("utf8"), { origin: originUrl, doc: "kept-openapi-rows" });
    return Array.isArray(tools) ? { tools, routes: Array.isArray(routes) ? routes : [] } : null;
  } catch (e) { if (e?.keptPrevious) throw e; return null; }
}
/** The previous crawl's parsed manifest, for a 304: the full document when the
 *  entry still holds one (a synthesized manifest, an entry seeded by a test),
 *  else its packed body, else null (probeDoc then reads the document afresh). */
async function previousManifestDoc(prev, originUrl = null) {
  const m = prev?.manifest;
  if (m && typeof m === "object" && !m.slimmed) return m;
  if (Buffer.isBuffer(prev?.manifestBody)) {
    try { return await parseInCrawlLane((await gunzipAsync(prev.manifestBody)).toString("utf8"), { origin: originUrl, doc: "kept-manifest" }); } catch (e) { if (e?.keptPrevious) throw e; return null; }
  }
  return null;
}

/** The hostname of an origin (no port), lowercased, or null. */
function hostnameOf(origin) {
  try { return new URL(String(origin || "")).hostname.toLowerCase() || null; } catch { return null; }
}
/** Whether a document that arrived from `landing` may stand for `key`'s: the
 *  same hostname (a scheme or port move), a host under or over the key's own
 *  (an api. or www. move inside the seller's domain), or a listed seller whose
 *  own manifest is self-canonical, which computeAliasOrigins then folds the key
 *  into. Anything else is another seller's document. */
export function crossHostRedirectAccepted(key, landing) {
  const a = hostnameOf(key), b = hostnameOf(landing);
  if (!a || !b) return false;
  if (a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`)) return true;
  const v = cache.get(String(landing).replace(/(?<!\/)\/+$/, ""));
  if (!v || typeof v !== "object" || v.error || v.redirectedTo) return false;
  const home = canonicalHost(v.manifest?.homepage);
  return !home || home === canonicalHost(landing);
}
/** The origin a document fetch was permanently redirected to, when it is a
 *  DIFFERENT origin than the one asked (another host, or the same host over
 *  another scheme); null otherwise. */
export function redirectedOriginOf(originUrl, finalUrl) {
  try {
    if (!finalUrl) return null;
    const a = new URL(originUrl), b = new URL(finalUrl);
    if (a.protocol === b.protocol && canonicalHost(a.origin) === canonicalHost(b.origin)) return null;
    return b.origin;
  } catch { return null; }
}

// One crawl, one fetch of a given document. crawlSeller reached for
// /openapi.json from two independent places (tool discovery and paywall
// classification) plus a revalidation retry, so a seller saw it two or three
// times per 30-minute cycle where once would do. Measured from the OUTSIDE on
// 2026-08-31 by a listed seller whose logs held 3,372 /openapi.json against 681
// /.well-known/x402 over the same window - the manifest count matched our cycle
// exactly, which is what proved the excess was ours and not an impersonator
// running at a different rate.
//
// Per-crawl only: a fresh Map for every crawlSeller call, so nothing is cached
// ACROSS cycles and the crawl still re-reads the world each time.
function oncePerCrawl() {
  const seen = new Map();
  return (key, fn) => {
    if (!seen.has(key)) seen.set(key, fn());
    return seen.get(key);
  };
}

// ---- unchanged documents: the last derivation stands ------------------------
// A scheduled crawl whose manifest and OpenAPI are the documents its seller's
// entry was derived from (a 304, or the same bytes by hash), with the same
// registry rows, derives nothing: no document is parsed or unpacked and the
// merge, vouch, stamp and carry passes do not run. The entry's rows are the
// ones the last read stored, and what is decided by the clock or by a probe
// still runs on them: the quote probes and their holds and gone marks
// (enrichLiveQuotes, writing a copy of any row it changes), the paywall
// verdict, the read's freshness (fetchedAt, history) and the revisit wait.
//
// The rows stand for a fresh derivation only when one would give them back.
// That is checked when the entry is derived (reuseCheckSteps): the document
// rows, carried from the stored entry as the next crawl would carry them, must
// equal the stored rows, with no row taken out by a gone mark. And it is
// checked again on each reuse for what the clock changes (reuseLapsed): a
// free reading, a refusal hold or a route's ask stamp that a derivation would
// no longer carry sends the crawl through the full derivation. A capped
// listing, an unscheduled read (a registration), an entry stored by anything
// but such a derivation, or probes that changed a row are derived in full.
// Keyed by the entry object, so any other store of the origin ends it.
const derivedFrom = new WeakMap(); // entry -> { manifestHash, openapiKey, registryHash, x402Listed, hintMs, examples, reusable }
const crawlDerivations = { derived: 0, reused: 0, parses: 0 };
/** Counts of document derivations run and passed over, and document parses. */
export function crawlDerivationStats() { return { ...crawlDerivations }; }
// The registry rows' hash, per list object (a registry pass swaps in new
// lists, so a list is hashed once per pass at most).
const registryRowsHashes = new WeakMap();
function* registryRowsHashSteps(rows) {
  const h = createHash("sha256");
  for (let i = 0; i < rows.length; i++) {
    if (i && i % FALLBACK_STEP_ROWS === 0) yield;
    h.update(JSON.stringify(rows[i]) ?? "null");
    h.update("\n");
  }
  return h.digest("hex").slice(0, 16);
}
async function registryRowsHashOf(rows, originUrl) {
  if (!rows.length) return "none";
  const held = registryRowsHashes.get(rows);
  if (held) return held;
  const gen = registryRowsHashSteps(rows);
  const hash = rows.length > FALLBACK_PASS_TURN_ROWS
    ? await crawlWalkLaned("registry-hash", { origin: originUrl, doc: `${rows.length}-rows` }, gen)
    : runSteps(gen);
  registryRowsHashes.set(rows, hash);
  return hash;
}
/** Equal as served: the same keys (a key holding undefined reads as absent),
 *  equal values all the way down, key order aside. */
function sameFields(a, b, depth = 0) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || depth >= SAME_DEPTH_MAX) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameFields(a[i], b[i], depth + 1)) return false;
    return true;
  }
  if (Array.isArray(b) || !plainProto(a) || !plainProto(b)) return false;
  let na = 0;
  for (const k in a) {
    if (!Object.hasOwn(a, k) || a[k] === undefined) continue;
    na++;
    if (!Object.hasOwn(b, k) || !sameFields(a[k], b[k], depth + 1)) return false;
  }
  let nb = 0;
  for (const k in b) if (Object.hasOwn(b, k) && b[k] !== undefined) nb++;
  return na === nb;
}
/** Would a derivation now carry less than these rows hold? A free reading
 *  past the quote window, a refusal hold past the longest hold, or an ask
 *  stamp past the route interval is not carried onto a derived row. */
function reuseLapsed(rows, now = Date.now()) {
  for (const t of rows) {
    if (!t || typeof t !== "object") continue;
    if (t.quoteSource === "live-200") {
      const stamps = [t.quoteRetiredAt, t.freeObservedAt].map(Number).filter((x) => x > 0);
      if (!stamps.length || stamps.some((x) => now - x >= QUOTE_MAX_AGE_MS)) return true;
    }
    if (Number(t.quoteRefusedUntil) > 0 && !(Number(t.quoteRefusedUntil) > now - QUOTE_REFUSED_BACKOFF_MAX_MS)) return true;
    if (Number(t.unpaidAskedAt) > 0 && !insideRouteInterval(t, now)) return true;
  }
  return false;
}
/** The next crawl's derivation, run now on a copy of this crawl's document
 *  rows (`base`, taken before the carry): the carry from the stored entry,
 *  the gone-mark drop, the hold and ask carries and the store's cleaning, in
 *  the crawl's order. True when it gives back the stored rows. */
function* reuseCheckSteps(base, stored, originUrl) {
  yield* carryForwardLearnedQuotesSteps(base, stored);
  if (dropGoneRoutes(base, originUrl)) return false;
  carryQuoteHolds(base, stored.tools);
  carryRouteAsks(base, stored.tools);
  yield;
  const cleaned = cleanSellerEntry({ tools: base }).tools;
  const rows = stored.tools;
  if (!Array.isArray(rows) || cleaned.length !== rows.length) return false;
  for (let i = 0; i < rows.length; i++) {
    if (i && i % FALLBACK_STEP_ROWS === 0) yield;
    if (!sameFields(cleaned[i], rows[i])) return false;
  }
  return true;
}
/** The derivation `prev` may stand on, or null. */
function reusableDerivation(prev) {
  const memo = prev && typeof prev === "object" ? derivedFrom.get(prev) : null;
  if (!memo?.reusable || memo.kind) return null;
  if (prev.discoveryPath !== WELL_KNOWN_PATH || prev.error || prev.readIncomplete || prev.toolsCapped || !Array.isArray(prev.tools)) return null;
  return memo;
}

/** The scheduled read of a seller whose manifest is the derived one: when its
 *  OpenAPI and registry rows are too and nothing the clock decides has moved,
 *  the stored rows stand (no parse, no derivation) and the read is recorded
 *  on them; `{ done: true }`. Otherwise `{ done: false }` and the crawl derives
 *  in full from the reads already made. */
async function crawlReadUnchanged({ originUrl, prev, reuse, manifestRes, manifestBodyHash, fetchOpenapi, deadlineAt, forcePaywall, pastDeadline, scheduled }) {
  let openapiRes = null;
  try { openapiRes = await fetchOpenapi({ manifestPublished: true }); }
  catch (e) { if (e?.landingHeld || e?.keptPrevious) throw e; openapiRes = null; }
  // null = no OpenAPI read; undefined = a 304; else the body's hash.
  const openapiHash = openapiRes == null ? null : openapiRes.notModified ? undefined : await crawlBodyHash(openapiRes.html);
  const openapiSame = openapiRes == null
    ? reuse.openapiKey === "none"
    : openapiRes.notModified ? reuse.openapiKey !== "none" : (openapiHash != null && openapiHash === reuse.openapiKey);
  if (!openapiSame) return { done: false };
  await crawlLaneTurn();
  const registryHash = await registryRowsHashOf(bazaarToolsByOrigin.get(originUrl) || [], originUrl);
  if (registryHash !== reuse.registryHash) return { done: false };
  if (reuse.examples?.manifest && probeExampleMemo.get(originUrl, "manifest") == null) return { done: false };
  if (reuse.examples?.openapi && probeExampleMemo.get(originUrl, "openapi") == null) return { done: false };
  if (reuseLapsed(prev.tools)) return { done: false };
  crawlDerivations.reused++;
  const redirectedTo = redirectedOriginOf(originUrl, manifestRes.finalUrl || null);
  if (redirectedTo && redirectedTo !== prev?.redirectedTo) console.log(`[x402-index] ${originUrl}: manifest is served from ${redirectedTo} (permanent redirect) - live probes are sent there`);
  const was = prev.tools;
  const candidatePass = was.length > FALLBACK_PASS_TURN_ROWS
    ? (gen) => crawlWalkLaned("quote-pick", { origin: originUrl, doc: `${was.length}-rows` }, gen)
    : null;
  let tools = await enrichLiveQuotes(was, originUrl, { deadlineAt, redirectedTo, probeExamples: probeExampleMemo.merged(originUrl), gated: scheduled, x402Listed: reuse.x402Listed, candidatePass, laneTurn: crawlLaneTurn, copyOnWrite: true });
  const changed = tools.length !== was.length || tools.some((t, i) => t !== was[i]);
  if (!changed) tools = was;
  const paywall = await paywallForCrawl(prev, tools, { origin: originUrl, redirectedTo, force: forcePaywall, pastDeadline, gated: scheduled, probeExamples: probeExampleMemo.merged(originUrl) });
  // The packed manifest for a later 304: the one held (the same bytes), or
  // packed now when the origin has just started sending a validator.
  const manifestBody = manifestRes.notModified
    ? (prev.manifestBody ?? null)
    : (validatorFor(originUrl, WELL_KNOWN_PATH) ? (prev.manifestBody ?? await packManifestBody(manifestRes.html)) : null);
  await crawlLaneTurn();
  laneSpan(`crawl-manifest-passes ${hostOfOriginForSpan(originUrl)}`, () => cache.set(originUrl, {
    manifest: prev.manifest,
    manifestBody,
    openapiPacked: prev.openapiPacked ?? null,
    openapiSummary: prev.openapiSummary ?? null,
    tools,
    fetchedAt: Date.now(),
    error: null,
    history: rollHistory(prev, true),
    originResponded: true,
    ...(redirectedTo ? { redirectedTo } : {}),
    discoveryPath: WELL_KNOWN_PATH,
    fallbackErrors: undefined,
    paywall,
  }));
  // Rows a probe wrote are this read's: the next read derives in full.
  const stored = cache.get(originUrl);
  if (stored) derivedFrom.set(stored, { ...reuse, reusable: !changed });
  await sellerLoad.noteDiscoveryRead(originUrl, { manifestHash: manifestBodyHash, openapiHash, advance: scheduled, hintMs: reuse.hintMs });
  return { done: true };
}

/** The fallback derivation `prev` may stand on, or null: `kind` "fallback"
 *  (an OpenAPI or /agents.json seller with no manifest) or "registry" (a
 *  seller listed from registry rows alone). */
function reusableFallback(prev, kind = "fallback") {
  const memo = prev && typeof prev === "object" ? derivedFrom.get(prev) : null;
  if (!memo?.reusable || memo.kind !== kind) return null;
  if (prev.source !== FALLBACK_SOURCE[kind] || (prev.discoveryPath ?? null) !== memo.path || prev.error || prev.readIncomplete || prev.toolsCapped || !Array.isArray(prev.tools) || !prev.tools.length) return null;
  return memo;
}
// The source each fallback kind's entry names.
const FALLBACK_SOURCE = { fallback: "openapi-fallback", registry: "bazaar-fallback" };
/** After a fallback store: record whether the stored rows are what the next
 *  derivation of the same documents gives (reuseCheckSteps). */
async function noteFallbackDerivation(originUrl, base, { kind, path, openapiKey, agentsKey = null, docKey, registryHash, examples }) {
  const stored = cache.get(originUrl);
  if (!base || !stored || stored.toolsCapped || stored.source !== FALLBACK_SOURCE[kind] || (stored.discoveryPath ?? null) !== path || docKey == null) return;
  const gen = reuseCheckSteps(base, stored, originUrl);
  const reusable = base.length > FALLBACK_PASS_TURN_ROWS
    ? await crawlWalkLaned("reuse-check", { origin: originUrl, doc: `${base.length}-rows` }, gen)
    : (await crawlLaneTurn(), runSteps(gen));
  derivedFrom.set(stored, {
    kind, path, openapiKey, agentsKey, docKey, registryHash, examples,
    reusable: reusable === true && (!examples.openapi || probeExampleMemo.get(originUrl, "openapi") != null),
  });
}
/** The scheduled read of a fallback seller whose documents (none, for a
 *  registry-only seller) and registry rows are the derived ones (checked by
 *  the caller): unless the clock or the
 *  probe-example memo says otherwise, the stored rows stand and the read is
 *  recorded on them, as crawlReadUnchanged does for a manifest seller. */
async function fallbackReadUnchanged({ originUrl, prev, reuse, deadlineAt, forcePaywall, pastDeadline, scheduled, fallbackErrors = [] }) {
  const registryOnly = reuse.kind === "registry";
  if (reuse.examples?.openapi && probeExampleMemo.get(originUrl, "openapi") == null) return { done: false };
  if (reuseLapsed(prev.tools)) return { done: false };
  crawlDerivations.reused++;
  const was = prev.tools;
  const candidatePass = was.length > FALLBACK_PASS_TURN_ROWS
    ? (gen) => crawlWalkLaned("quote-pick", { origin: originUrl, doc: `${was.length}-rows` }, gen)
    : null;
  let tools = await enrichLiveQuotes(was, originUrl, { deadlineAt, redirectedTo: prev?.redirectedTo ?? null, probeExamples: probeExampleMemo.get(originUrl, "openapi"), gated: scheduled, laneTurn: crawlLaneTurn, candidatePass, copyOnWrite: true });
  const changed = tools.length !== was.length || tools.some((t, i) => t !== was[i]);
  if (!changed) tools = was;
  const paywall = await paywallForCrawl(prev, tools, { origin: originUrl, redirectedTo: prev?.redirectedTo ?? null, force: forcePaywall, pastDeadline, gated: scheduled, probeExamples: probeExampleMemo.get(originUrl, "openapi") });
  await crawlLaneTurn();
  const listBase = freshListBase(prev); // the stored list is not capped (reusableFallback)
  cache.set(originUrl, {
    ...listBase,
    readIncomplete: undefined,
    holdFromAt: undefined,
    manifest: prev.manifest,
    openapiSummary: prev.openapiSummary ?? null,
    tools,
    fetchedAt: Date.now(),
    error: null,
    source: FALLBACK_SOURCE[reuse.kind],
    discoveryPath: reuse.path,
    // A registry-only entry says why each surface gave nothing, as read now.
    fallbackErrors: registryOnly ? fallbackErrors : undefined,
    history: rollHistory(prev, !registryOnly),
    originResponded: !registryOnly,
    paywall,
  });
  const stored = cache.get(originUrl);
  if (stored) derivedFrom.set(stored, { ...reuse, reusable: !changed });
  return { done: true };
}

/** One crawl of an origin. A crawl one of whose reads was not sent because
 *  its redirect lands on a host past its landed allowance (LandingHeld) is not
 *  a read at all: the entry, its history and its revisit wait stay as they
 *  were, the cycle's tally does not count it, and `{ landingHeld, error }` is
 *  returned. The validators kept during it are dropped, so the next read
 *  derives every document afresh rather than pairing a 304 with an entry this
 *  crawl never wrote. A crawl that read a document the crawl does not parse
 *  (KeptPrevious) is the same: `{ keptPrevious, error }`, the entry untouched. */
async function crawlSeller(originUrl, opts = {}, outcome = { ours: false }) {
  let read = true;
  try { return await crawlSellerOnce(originUrl, opts, outcome); }
  catch (e) {
    if (e?.keptPrevious) {
      // A document this crawl read was not parsed (KeptPrevious): the entry
      // stays exactly as the last read left it (an origin with none stays
      // unlisted), and like a read not sent this is no read: no tally, no
      // history, and the validators go so the next read derives afresh.
      read = false;
      clearValidatorsFor(originUrl);
      noteKeptPrevious(originUrl, e.keptPrevious);
      const expired = keptPreviousExpired(originUrl, e.keptPrevious, e.message);
      return { keptPrevious: e.keptPrevious, error: String(e.message || e), ...(expired ? { keptExpired: true } : {}) };
    }
    if (!e?.landingHeld) throw e;
    read = false;
    clearValidatorsFor(originUrl);
    noteLandingHeld(originUrl, e.landingHost);
    return { landingHeld: e.landingHost || true, error: String(e.message || e), ...(e.heldBy ? { heldBy: e.heldBy, retryAfterSeconds: e.retryAfterSeconds || 0 } : {}) };
  }
  finally { if (read) { keptPreviousUntil.delete(originUrl); keptRuns.delete(originUrl); crawlCycleTally.done++; crawlCycleTally.read++; if (outcome.ours) crawlCycleTally.ours++; noteOperatorRead(originUrl, !!outcome.ours); } }
}
async function crawlSellerOnce(originUrl, { deadlineAt = 0, forcePaywall = false, scheduled = false, revisitIntervalMs = 0 } = {}, outcome = { ours: false }) {
  const pastDeadline = () => deadlineAt > 0 && Date.now() >= deadlineAt;
  const once = oncePerCrawl();
  // `manifestPublished` is set by the well-known branch only: once the seller's
  // manifest is in hand, robotsForbids reads /openapi.json under a blanket
  // Disallow (see the exemption there). The no-manifest fallback below calls
  // this without the flag and stays fully robots-honoured. `once` keys on the
  // path, so whichever branch runs first decides - and the manifest branch
  // runs first only when the manifest was actually fetched.
  const fetchOpenapi = (extra = {}) => once("/openapi.json", () => probePath(originUrl, "/openapi.json", { maxBytes: MAX_OPENAPI_BYTES, ...extra }));
  const prev = cache.get(originUrl);
  try {
    // A manifest that has 404'd repeatedly is not re-probed every cycle.
    // Throwing here drops straight into the fallback chain below, which is the
    // same path a genuine 404 takes - so coverage is identical, we just stop
    // asking a question we already know the answer to.
    // The derivation the entry was built on, when this scheduled read may
    // stand on it (see "unchanged documents" above crawlSeller).
    const priorMemo = (() => { const m = prev && typeof prev === "object" ? derivedFrom.get(prev) : null; return m && !m.kind ? m : null; })();
    const reuse = scheduled ? reusableDerivation(prev) : null;
    const manifestRes = await probePath(originUrl, WELL_KNOWN_PATH, { maxBytes: MAX_MANIFEST_BYTES });
    // The same manifest as the derivation's: a 304 (its validator is the
    // derived document's), or the same bytes. Its parse waits for a need.
    const manifestBodyHash = manifestRes.notModified ? undefined : await crawlBodyHash(manifestRes.html);
    const manifestSame = Boolean(reuse) && (manifestRes.notModified || (manifestBodyHash != null && manifestBodyHash === reuse.manifestHash));
    const readManifest = () => probeDocFrom(manifestRes, originUrl, WELL_KNOWN_PATH, { maxBytes: MAX_MANIFEST_BYTES }, () => previousManifestDoc(prev, originUrl));
    const sameRead = manifestSame ? await crawlReadUnchanged({ originUrl, prev, reuse, manifestRes, manifestBodyHash, fetchOpenapi, deadlineAt, forcePaywall, pastDeadline, scheduled }) : null;
    if (sameRead?.done) return;
    const manifestDoc = await readManifest();
    const manifest = manifestDoc.parsed;
    crawlDerivations.derived++;
    // Kept for the next crawl's 304 only when the origin can send one; a 304
    // confirms the document the previous crawl kept.
    const manifestBody = manifestDoc.reused
      ? (prev?.manifestBody ?? null)
      : (validatorFor(originUrl, WELL_KNOWN_PATH) ? await packManifestBody(manifestDoc.body) : null);
    // For the revisit back-off: undefined = a 304 (the same document), else the body's hash.
    // The body hashed above when the manifest parsed is that read's (no second hash).
    const manifestHash = manifestDoc.reused ? undefined : manifestDoc.body === manifestRes.html && manifestBodyHash !== undefined ? manifestBodyHash : await crawlBodyHash(manifestDoc.body);
    manifestDoc.body = null;
    // A manifest that arrives from ANOTHER origin (safeFetch followed a 301/308)
    // is that origin's manifest: the seller retired this hostname and pointed it
    // at the real one (2026-09-10, a seller wrote in about a Sepolia origin still
    // listed beside its mainnet successor). Recorded so computeAliasOrigins can
    // fold it without needing a homepage field the manifest may not carry.
    const redirectedTo = redirectedOriginOf(originUrl, manifestDoc.finalUrl);
    if (redirectedTo && redirectedTo !== prev?.redirectedTo) console.log(`[x402-index] ${originUrl}: manifest is served from ${redirectedTo} (permanent redirect) - live probes are sent there`);

    // OpenAPI is the tool-level detail. Best-effort: a seller without one still
    // shows up in the Index based on their manifest alone.
    let openapi = null;
    let tools = [];
    // On a 304 we reuse what the last fetch DERIVED, not the document itself.
    // Keeping a 12MB openapi per origin in memory across ~2,200 origins is not
    // affordable; the two things the pipeline actually needs from it are the
    // normalised tool rows and the full operation-route list, and both are
    // small. So those are what the cache carries.
    let openapiTools = null, openapiRoutes = null;
    // The rows as derived, packed before the crawl's probes write into them,
    // so a 304 reuses the derivation and learned quotes come from carryForward.
    let openapiPacked = null;
    // The OpenAPI's probe examples: read from the document, or on a 304 from
    // probeExampleMemo (the document is not kept). null = no OpenAPI read.
    let openapiExamples = null;
    // null = no OpenAPI read; undefined = a 304; else the body's hash.
    let openapiHash = null;
    // What the derivation records of the OpenAPI read: "none" (no rows from
    // it), the body's hash, or for a 304 the derived document's key.
    let openapiKey = "none";
    // Whether this read has the seller's own word on its OpenAPI: read, or
    // answered 404/410. A read that failed otherwise (ours, a back-off,
    // robots) is no word, and withdraws no route the stamp does not name.
    let openapiDefinite = true;
    try {
      const res = await fetchOpenapi({ manifestPublished: true });
      const prevRows = res.notModified ? await previousOpenapiRows(prev, originUrl) : null;
      if (prevRows) {
        openapiTools = prevRows.tools;
        openapiRoutes = prevRows.routes;
        openapiPacked = Buffer.isBuffer(prev.openapiPacked) ? prev.openapiPacked : await packOpenapiRows(openapiTools, openapiRoutes, originUrl);
        tools = openapiTools;
        openapiHash = undefined;
        openapi = prev.openapiSummary ? { paths: {} } : null; // presence only; summary carried forward below
        openapiExamples = probeExampleMemo.get(originUrl, "openapi") || new Map();
        openapiKey = priorMemo && priorMemo.openapiKey !== "none" ? priorMemo.openapiKey : "validated";
      } else {
        let text = res.html;
        if (res.notModified) {
          rememberValidator(originUrl, "/openapi.json", null);
          text = (await probePath(originUrl, "/openapi.json", { maxBytes: MAX_OPENAPI_BYTES })).html;
        }
        openapiHash = await crawlBodyHash(text);
        const from = { origin: originUrl, doc: "/openapi.json", chars: text.length };
        const body = await parseInCrawlLane(text, from);
        openapi = body;
        openapiTools = await normaliseOpenapiToolsSliced(openapi, originUrl);
        openapiRoutes = await openapiAllOperationRoutesSliced(openapi, originUrl, from);
        openapiPacked = await packOpenapiRows(openapiTools, openapiRoutes, originUrl);
        tools = openapiTools;
        openapiExamples = await crawlWalkLaned("examples", from, openapiProbeExamplesSteps(openapi, originUrl, new Map()));
        openapiKey = openapiHash;
      }
    } catch (e) {
      if (e?.landingHeld || e?.keptPrevious) throw e;
      /* manifest-only seller — fine */
      openapiKey = "none";
      openapiDefinite = e?.upstreamStatus === 404 || e?.upstreamStatus === 410;
    }

    // Same Bazaar merge as the fallback path below: a manifest seller whose
    // openapi documents only some of its settlement-proven routes (or none —
    // manifest-only sellers) must not LOSE listings by publishing a manifest.
    // Observed live: a seller's toolCount dropped 9 → 2 the moment they added
    // a manifest, because their openapi covered 2 of the 9 routes the Bazaar
    // had settled. Openapi metadata still wins per-route; Bazaar rows without
    // an openapi match pass through.
    // The merge passes below are this seller's synchronous derivation. Run as
    // the crawl's continuation they shared a loop iteration with every other
    // crawl whose read landed in the same poll (up to CRAWL_CONCURRENCY at
    // once), so the iteration held the loop for all of them, with no single
    // span long enough to be named. Each pass now takes a turn of the crawl lane, so an
    // iteration runs at most one crawl's pass, and each is timed as a span
    // named with the seller's host for the [loop-lag] line (src/active-jobs.js).
    const passSpan = `crawl-manifest-passes ${hostOfOriginForSpan(originUrl)}`;
    const manifestPass = async (fn) => { await crawlLaneTurn(); return laneSpan(passSpan, fn); };
    // The registry's rows as they stand now: every pass reads this one list,
    // as it did when the passes ran in one turn.
    const registryRows = bazaarToolsByOrigin.get(originUrl) || [];
    // A pass over a long list (past FALLBACK_PASS_TURN_ROWS rows: the rows are
    // read before the tool cap) runs as steps in the crawl lane, a slice at a
    // time, as the registry fallback's passes do; a short one runs whole.
    const stepsPass = (name, rows, steps, whole) => (rows > FALLBACK_PASS_TURN_ROWS
      ? crawlWalkLaned(name, { origin: originUrl, doc: `${rows}-rows` }, steps())
      : manifestPass(whole));
    tools = await stepsPass("merge", tools.length + registryRows.length,
      () => mergeOpenapiIntoBazaarSteps(tools, registryRows, { allRoutes: openapiRoutes || [] }),
      () => mergeOpenapiIntoBazaar(tools, registryRows, { allRoutes: openapiRoutes || [] }));
    // The manifest is folded in LAST and by pathname, so it can only add
    // endpoints nobody else reported or enrich ones already known. It can
    // never add a second row for an endpoint we already list — see
    // mergeManifestIntoTools for the 16 -> 30 regression that proved why.
    // The seller's published example requests, for this crawl's unpaid quote
    // probes only: a local Map, never on a row or the cache entry, dropped when
    // this crawl returns (src/probe-example.js). Manifest first, then OpenAPI.
    const probeExamples = new Map();
    const manifestRows = await manifestPass(() => normaliseManifestTools(manifest, originUrl, { examples: probeExamples }));
    // Which routes the seller's own manifest names, never written by the
    // passes below: each manifest row's route, taken before the merge. Every
    // reader of this list reads `route` alone, so a second whole reading of the
    // manifest (the same rows: `examples` only collects) is not made for it.
    const declaredRows = await manifestPass(() => manifestRows.map((r) => ({ route: r?.route })));
    tools = await manifestPass(() => mergeManifestIntoTools(manifestRows, tools));
    // What the manifest takes back (see manifestWithdrawalSteps): only a
    // manifest this origin served that names at least one route, and only a
    // whole read withdraws; then every row on a withdrawn path leaves.
    // The previous derivation's manifest paths, when this process holds them.
    const priorListed = prev && typeof prev === "object" ? (derivedFrom.get(prev)?.x402Listed ?? null) : null;
    const canWithdraw = declaredRows.length > 0 && !redirectedTo && manifestReadComplete(manifest);
    if (declaredRows.length && !redirectedTo) {
      const docRows = openapiDefinite ? [...declaredRows, ...(openapiRoutes || []), ...(openapiTools || [])] : null;
      const withdrawal = await stepsPass("withdraw", (prev?.tools?.length || 0) + declaredRows.length,
        () => manifestWithdrawalSteps(originUrl, prev, declaredRows, docRows, { withdraw: canWithdraw, current: tools, prevListed: priorListed }),
        () => runSteps(manifestWithdrawalSteps(originUrl, prev, declaredRows, docRows, { withdraw: canWithdraw, current: tools, prevListed: priorListed })));
      if (withdrawal?.withdrawn) console.log(`[x402-index] manifest-withdrawn: ${originUrl} no longer lists ${withdrawal.withdrawn} route path(s); dropped`);
    }
    const manifestNames = declaredRows.length && !redirectedTo ? namedPathsMatcher(declaredRows).named : null;
    tools = await stepsPass("withdrawn", tools.length,
      () => dropWithdrawnSteps(tools, originUrl, manifestNames),
      () => runSteps(dropWithdrawnSteps(tools, originUrl, manifestNames)));
    // Kept per origin in memory only, for the next 304 and a re-price.
    probeExampleMemo.set(originUrl, "manifest", probeExamples);
    const manifestHadExamples = probeExamples.size > 0;
    mergeProbeExamples(probeExamples, openapiExamples);
    probeExampleMemo.set(originUrl, "openapi", openapiExamples);
    tools = await stepsPass("vouch", tools.length,
      () => dropUnvouchedNonProductRoutesSteps(dropDeclaredFreeEndpoints(tools, manifest), registryRows.map((t) => t.route)),
      () => dropUnvouchedNonProductRoutes(dropDeclaredFreeEndpoints(tools, manifest), registryRows.map((t) => t.route)));
    // Which routes the seller's own documents name; the rest must prove
    // themselves live (see stampDeclared / needsLiveProof).
    await stepsPass("stamp", tools.length,
      () => stampDeclaredSteps(tools, [...declaredRows, ...(openapiRoutes || []), ...(openapiTools || [])]),
      () => stampDeclared(tools, [...declaredRows, ...(openapiRoutes || []), ...(openapiTools || [])]));
    // Which of them the manifest names (the memory a later withdrawal reads).
    await stepsPass("stamp-manifest", tools.length + (canWithdraw ? 0 : (prev?.tools?.length || 0)),
      () => stampManifestListedSteps(tools, declaredRows, canWithdraw ? null : prev),
      () => runSteps(stampManifestListedSteps(tools, declaredRows, canWithdraw ? null : prev)));
    // The document rows as the next crawl would derive them, kept (a copy)
    // for the reuse check after the store; a listing past the cap is never
    // reused, so it keeps none.
    const reuseBase = tools.length <= SELLER_TOOL_CAP ? tools.map((t) => (t && typeof t === "object" ? { ...t } : t)) : null;
    const registryHash = reuseBase ? await registryRowsHashOf(registryRows, originUrl) : null;
    // Keep what earlier crawls already learned, THEN spend the probe budget on
    // routes we still know nothing about.
    tools = await stepsPass("carry", tools.length,
      () => carryForwardLearnedQuotesSteps(tools, prev),
      () => carryForwardLearnedQuotes(tools, prev));
    // The routes the seller's x402 manifest lists: a paywall marker for the
    // probe's POST rule (sellerMarksPaid).
    const x402Listed = x402ListedRoutes(manifestRows);
    // A long list's candidates are picked in the crawl lane, as the registry
    // fallback picks them: the pick reads every row before the tool cap.
    const candidatePass = tools.length > FALLBACK_PASS_TURN_ROWS
      ? (gen) => crawlWalkLaned("quote-pick", { origin: originUrl, doc: `${tools.length}-rows` }, gen)
      : null;
    tools = await enrichLiveQuotes(tools, originUrl, { deadlineAt, redirectedTo, probeExamples, gated: scheduled, x402Listed, candidatePass, laneTurn: crawlLaneTurn });
    // Not this seller's turn: carry the last reading forward rather than
    // dropping it — null must mean "never probed", not "not probed today".
    const paywall = await paywallForCrawl(prev, tools, { origin: originUrl, redirectedTo, force: forcePaywall, pastDeadline, gated: scheduled, probeExamples });
    // The store (the cap, the cleaning, the route index's queue) in a lane
    // turn of its own, like the passes above.
    const openapiPathCount = await manifestPass(() => (openapiTools && openapi ? Object.keys(openapi.paths || {}).length : 0));
    await crawlLaneTurn();
    laneSpan(passSpan, () => cache.set(originUrl, {
      // Derivation is done: the entry keeps the slim keys its readers use,
      // and the packed document for a 304.
      manifest: slimManifestForMemory(manifest),
      manifestBody,
      // Kept, packed, so a 304 on the next cycle has something to reuse.
      openapiPacked,
      openapiSummary: openapiTools
        ? (openapiPathCount
            ? { paths: openapiPathCount }
            : (prev?.openapiSummary ?? null))
        : null,
      tools,
      fetchedAt: Date.now(),
      error: null,
      history: rollHistory(prev, true),
      // The ORIGIN itself served /.well-known/x402 — it answered us.
      originResponded: true,
      ...(redirectedTo ? { redirectedTo } : {}),
      // WHICH surface produced this catalogue. Everything below is a fallback,
      // and a seller cannot fix a gap they cannot see — see discoveryNote().
      discoveryPath: WELL_KNOWN_PATH,
      fallbackErrors: undefined,
      paywall,
    }));
    // The revisit back-off (src/seller-load.js): the same manifest and OpenAPI
    // as the last read doubles the wait before the next crawl; a change resets it.
    // The seller's own cadence hint (`revisitAfterSeconds` in its manifest)
    // may lengthen that wait up to the cap, never shorten it.
    // Recorded for the next read: whether the stored rows are what a fresh
    // derivation of these documents would give (reuseCheckSteps).
    const stored = cache.get(originUrl);
    if (reuseBase && stored && !stored.toolsCapped && stored.discoveryPath === WELL_KNOWN_PATH) {
      const gen = reuseCheckSteps(reuseBase, stored, originUrl);
      const reusable = reuseBase.length > FALLBACK_PASS_TURN_ROWS
        ? await crawlWalkLaned("reuse-check", { origin: originUrl, doc: `${reuseBase.length}-rows` }, gen)
        : await manifestPass(() => runSteps(gen));
      const hadExamples = { manifest: manifestHadExamples, openapi: (openapiExamples?.size || 0) > 0 };
      derivedFrom.set(stored, {
        manifestHash: manifestDoc.reused ? (priorMemo?.manifestHash ?? null) : manifestHash,
        openapiKey,
        registryHash,
        x402Listed,
        hintMs: revisitHintMsOf(manifest),
        examples: hadExamples,
        // Examples the memo could not keep are read from the documents alone.
        reusable: reusable === true
          && (!hadExamples.manifest || probeExampleMemo.get(originUrl, "manifest") != null)
          && (!hadExamples.openapi || probeExampleMemo.get(originUrl, "openapi") != null),
      });
    }
    await sellerLoad.noteDiscoveryRead(originUrl, { manifestHash, openapiHash, advance: scheduled, hintMs: revisitHintMsOf(manifest) });
  } catch (e) {
    // No /.well-known/x402 — two fallback surfaces, richest metadata wins:
    //
    // 1. The seller's own openapi.json. Some sellers publish no manifest but
    //    a rich openapi (operationId, summary, tags) — before this path
    //    existed they landed on the Bazaar fallback below, whose
    //    path-derived slugs ("md") score near zero in the router. Accepted
    //    only when the origin is payment-proven: either the Bazaar lists it,
    //    or the openapi itself carries a payment extension — a plain Swagger
    //    site is not an x402 seller.
    // 2. Bazaar resource entries. Many sellers never publish anything else;
    //    the Bazaar IS their public surface, and its entries are settlement-
    //    proven (price, networks, payTo from real 402s).
    //
    // When both exist we merge: openapi descriptive fields over Bazaar
    // payment truth. Either way the seller is routable (history flips
    // positive) — we just observed a live surface.
    // Count only REAL probe failures. Our own backoff skip must not deepen the
    // backoff that caused it - that would ratchet an origin toward never being
    // probed again on the strength of nothing.
    // Outcome recording moved into probePath, which records every path it
    // fetches. Recording again here would double-count the manifest failure
    // and deepen its backoff twice per cycle.
    // A read that was not sent (LandingHeld), or a document not parsed
    // (KeptPrevious), ends the crawl with nothing changed; crawlSeller answers for it.
    if (e?.landingHeld || e?.keptPrevious) throw e;
    // No manifest this crawl (or the read failed): the origin is back on the
    // normal cycle, so a seller who fixes or publishes one is read promptly.
    await sellerLoad.resetRevisit(originUrl, "listing-failure");
    const bazaarTools = bazaarToolsByOrigin.get(originUrl) || [];
    let openapi = null;
    let openapiTools = [];
    let openapiPath = null;
    // WHY each fallback surface gave nothing. The record's `error` names only
    // the manifest's failure, so a seller whose /openapi.json we could not
    // read (or read and could not use) saw "probe backed off: /.well-known/x402"
    // and nothing about the file that actually decided the listing.
    const fallbackErrors = [];
    // Whether any read this crawl failed on our side (crawlReadFailureIsOurs):
    // then a failed crawl is no verdict on the seller, and a recent good entry
    // is kept as it was (crawlHoldsLastGood).
    let oursFailed = crawlReadFailureIsOurs(e);
    const noteFallback = (path, err) => {
      if (err?.landingHeld || err?.keptPrevious) throw err;
      if (crawlReadFailureIsOurs(err)) oursFailed = true;
      fallbackErrors.push({ path, error: String(err?.message || err).slice(0, 160) });
    };
    const holdOnOurs = () => {
      if (!oursFailed) return false;
      outcome.ours = true;
      // An origin on a revisit back-off was last read up to that long ago by
      // our own choice, so the hold window counts from the end of that wait,
      // and keeps counting from there on the failed reads that follow (the
      // first one put the origin back on the cycle, with no wait of its own).
      // A scheduled turn we passed over since that read moves the start to
      // that turn (turnNotReadAt), up to the first read that failed: from
      // then on the start stays where that read put it, so turns an origin
      // waits after a failed read never renew its hold, and an origin that
      // stays dark drops once the hold runs out.
      const holdFromAt = prev?.readIncomplete
        ? (Number(prev?.holdFromAt) || 0)
        : Math.max(revisitIntervalMs > 0
          ? Math.min(Date.now(), (Number(prev?.fetchedAt) || 0) + revisitIntervalMs)
          : (Number(prev?.holdFromAt) || 0), Number(turnNotReadAt.get(originUrl)) || 0);
      if (!crawlHoldsLastGood(prev, Date.now(), holdFromAt)) return false;
      cache.set(originUrl, { ...heldEntry(prev, e?.message || e), ...(holdFromAt > 0 ? { holdFromAt } : {}) });
      return true;
    };
    // The OpenAPI read before its parse: a document listing the same bytes as
    // the one the entry was derived from may need none (fallbackReadUnchanged).
    let openapiText, openapiReadError = null;
    try {
      const openapiRes = await fetchOpenapi({ conditional: false });
      openapiText = await fallbackBody(originUrl, "/openapi.json", openapiRes, { maxBytes: MAX_OPENAPI_BYTES });
    } catch (err) {
      if (err?.landingHeld || err?.keptPrevious) throw err;
      openapiReadError = err;
    }
    const fallbackOpenapiKey = openapiReadError ? "none" : ((await crawlBodyHash(openapiText)) ?? "none");
    // The /agents.json and /llms.txt reads made for the reuse check, kept for
    // the passes below (one request per document per read).
    let agentsRead = null, llmsRead = null;
    const readEarly = async (path) => {
      try {
        const res = await probePath(originUrl, path, { maxBytes: MAX_OPENAPI_BYTES, conditional: false });
        return { text: await fallbackBody(originUrl, path, res, { maxBytes: MAX_OPENAPI_BYTES }) };
      } catch (err) {
        if (err?.landingHeld || err?.keptPrevious) throw err;
        return { error: err };
      }
    };
    // A read of ours that did not complete decides nothing: the read derives.
    const oursAt = (r) => Boolean(r?.error) && crawlReadFailureIsOurs(r.error);
    const fallbackReuse = scheduled && !oursFailed && !(openapiReadError && crawlReadFailureIsOurs(openapiReadError)) ? reusableFallback(prev) : null;
    if (fallbackReuse && fallbackOpenapiKey === fallbackReuse.openapiKey
      && await registryRowsHashOf(bazaarTools, originUrl) === fallbackReuse.registryHash) {
      if (fallbackReuse.path === "/agents.json" || fallbackReuse.path === "/llms.txt") agentsRead = await readEarly("/agents.json");
      const agentsNow = agentsRead ? (agentsRead.error ? "none" : ((await crawlBodyHash(agentsRead.text)) ?? "none")) : null;
      // /llms.txt is read only when /agents.json reads as it did when derived.
      if (fallbackReuse.path === "/llms.txt" && !oursAt(agentsRead) && agentsNow === fallbackReuse.agentsKey) llmsRead = await readEarly("/llms.txt");
      const docKey = fallbackReuse.path === "/agents.json"
        ? (agentsRead.error ? null : agentsNow)
        : fallbackReuse.path === "/llms.txt"
          ? (llmsRead && !llmsRead.error ? await crawlBodyHash(llmsRead.text) : null)
          : fallbackOpenapiKey;
      if (docKey != null && docKey === fallbackReuse.docKey
        && (await fallbackReadUnchanged({ originUrl, prev, reuse: fallbackReuse, deadlineAt, forcePaywall, pastDeadline, scheduled })).done) return;
    }
    let llmsKey = null;
    let agentsKey = null;
    try {
      if (openapiReadError) throw openapiReadError;
      const text = openapiText;
      const from = { origin: originUrl, doc: "/openapi.json", chars: typeof text === "string" ? text.length : 0 };
      const parsed = await parseInCrawlLane(text, from);
      if (bazaarTools.length || await crawlWalkLaned("signal", from, openapiHasPaymentSignalSteps(parsed))) {
        openapi = parsed;
        openapiTools = await normaliseOpenapiToolsSliced(parsed, originUrl);
        if (openapiTools.length) openapiPath = "/openapi.json";
        else noteFallback("/openapi.json", "no paid operation could be read from it");
      } else noteFallback("/openapi.json", "no payment annotation on any operation");
    } catch (e) {
      /* no openapi either — Bazaar-only seller */
      noteFallback("/openapi.json", e);
    }
    // 3. /agents.json. Reported by a seller (#645) who served a COMPLETE
    //    catalogue there - 17 endpoints with prices and schemas - while our
    //    crawler 404'd on the well-known path 686 times in a week and listed
    //    them thinly. The spec being right does not make the wild uniform;
    //    an index that only reads one path indexes only the sellers who
    //    happened to read the same page we did.
    //
    //    Same payment gate as openapi: a catalogue is accepted only if the
    //    Bazaar already proves this origin settles, or the document itself
    //    carries a payment signal. A plain JSON file is not an x402 seller.
    if (!openapiTools.length) {
      try {
        let text;
        if (agentsRead) {
          if (agentsRead.error) throw agentsRead.error;
          text = agentsRead.text;
        } else {
          const agentsRes = await probePath(originUrl, "/agents.json", { maxBytes: MAX_OPENAPI_BYTES, conditional: false });
          text = await fallbackBody(originUrl, "/agents.json", agentsRes, { maxBytes: MAX_OPENAPI_BYTES });
        }
        agentsKey = await crawlBodyHash(text);
        const from = { origin: originUrl, doc: "/agents.json", chars: typeof text === "string" ? text.length : 0 };
        const parsed = await parseInCrawlLane(text, from);
        if (bazaarTools.length || await crawlWalkLaned("signal", from, openapiHasPaymentSignalSteps(parsed))) {
          const fromAgents = await normaliseOpenapiToolsSliced(parsed, originUrl);
          if (fromAgents.length) { openapi = openapi || parsed; openapiTools = fromAgents; openapiPath = "/agents.json"; }
        }
      } catch (e) {
        /* no agents.json either */
        agentsKey ??= "none";
        noteFallback("/agents.json", e);
      }
    }
    // 4. /llms.txt. The other half of the #645 ask. Last because it is prose:
    //    normaliseLlmsTxtTools accepts only priced, same-origin link-list
    //    entries, so a seller who publishes one gets listed from it and a
    //    seller who publishes marketing copy gets nothing rather than noise.
    //
    //    The payment gate here is the price on each line itself - an entry
    //    without one is not emitted at all - so unlike the JSON surfaces there
    //    is no separate document-level check to apply.
    if (!openapiTools.length) {
      try {
        let text;
        if (llmsRead) {
          if (llmsRead.error) throw llmsRead.error;
          text = llmsRead.text;
        } else {
          const llmsRes = await probePath(originUrl, "/llms.txt", { maxBytes: MAX_OPENAPI_BYTES, conditional: false });
          text = await fallbackBody(originUrl, "/llms.txt", llmsRes, { maxBytes: MAX_OPENAPI_BYTES });
        }
        llmsKey = await crawlBodyHash(text);
        const fromLlms = normaliseLlmsTxtTools(text, originUrl);
        if (fromLlms.length) { openapiTools = fromLlms; openapiPath = "/llms.txt"; }
      } catch (e) {
        /* no llms.txt either */
        noteFallback("/llms.txt", e);
      }
    }
    // Each pass below walks every row it is given, and the registry is read
    // before the per-seller tool cap (one seller lists 77k rows): run back to
    // back over the whole listing they held the loop for 0.5 to 1.5 s. Two
    // things bound that. A registry-only listing past the cap is cut to the
    // rows the cap keeps BEFORE the passes (registryRowsUnderCap), with the
    // listed count carried to `toolsTotal`. And any list past
    // FALLBACK_PASS_TURN_ROWS runs each pass in the crawl lane, a slice at a
    // time; the passes, their inputs and order are as before. A small list
    // runs them in this turn.
    // A registry-only seller (no document accepted, every read the seller's
    // own answer) whose registry rows hash as the derived ones: the stored
    // rows stand (fallbackReadUnchanged), as for a seller with documents.
    const registryReuse = scheduled && !openapiTools.length && !openapi && !oursFailed && bazaarTools.length && bazaarTools.length <= SELLER_TOOL_CAP
      ? reusableFallback(prev, "registry") : null;
    if (registryReuse && await registryRowsHashOf(bazaarTools, originUrl) === registryReuse.registryHash
      && (await fallbackReadUnchanged({ originUrl, prev, reuse: registryReuse, deadlineAt, forcePaywall, pastDeadline, scheduled, fallbackErrors })).done) return;
    crawlDerivations.derived++;
    const allRoutes = openapi ? await openapiAllOperationRoutesSliced(openapi, originUrl, { origin: originUrl, doc: openapiPath || "/openapi.json" }) : [];
    const listed = bazaarTools.length + openapiTools.length;
    const laned = listed > FALLBACK_PASS_TURN_ROWS;
    const passTurn = laned ? crawlLaneTurn : null;
    const meter = fallbackPassMeter();
    // With no document to merge, the merge is a copy of each registry row and
    // every registry route vouches for itself, so nothing else decides a row.
    const underCap = !openapiTools.length && !allRoutes.length && bazaarTools.length > SELLER_TOOL_CAP
      ? registryRowsUnderCap(bazaarTools, originUrl, prev, meter)
      : null;
    let tools;
    // A short list's passes run in one turn, a crawl-lane turn: as the
    // crawl's continuation they shared an iteration with every other crawl
    // whose read landed in the same poll.
    if (!laned && !underCap) await crawlLaneTurn();
    if (underCap) {
      tools = await runCrawlLaneAsync(underCap.fill([]), CRAWL_SLICE_MS, meter.slice);
    } else {
      meter.rows(listed);
      const mergeSteps = mergeOpenapiIntoBazaarSteps(openapiTools, bazaarTools, { allRoutes });
      const merged = laned ? await meter.lane("copy", mergeSteps) : meter.sync("copy", mergeSteps);
      const vouchSteps = dropUnvouchedNonProductRoutesSteps(merged, bazaarTools, (t) => t.route);
      tools = laned ? await meter.lane("vouch", vouchSteps) : meter.sync("vouch", vouchSteps);
    }
    let fallbackBase = null, fallbackRegistryHash = null;
    if (underCap || tools.length) {
      if (!underCap) {
        const stampSteps = stampDeclaredSteps(tools, [...openapiTools, ...allRoutes]);
        if (laned) await meter.lane("stamp", stampSteps); else meter.sync("stamp", stampSteps);
        // The manifest-listed stamps the entry held (carryManifestListedSteps).
        if (laned) await crawlWalkLaned("manifest-marks", { origin: originUrl, doc: `${tools.length}-rows` }, carryManifestListedSteps(tools, prev));
        else runSteps(carryManifestListedSteps(tools, prev));
        // The document rows as the next read would derive them, kept (a copy)
        // for the reuse check after the store (see the manifest path).
        if (!oursFailed && (openapiPath === "/openapi.json" || openapiPath === "/agents.json" || openapiPath === "/llms.txt" || (!openapiTools.length && !openapi)) && tools.length <= SELLER_TOOL_CAP) {
          fallbackBase = tools.map((t) => (t && typeof t === "object" ? { ...t } : t));
          fallbackRegistryHash = await registryRowsHashOf(bazaarTools, originUrl);
        }
        // Same enrichment as the manifest path. A seller discovered through the
        // FALLBACK surfaces is even less likely to have published a price, so
        // skipping it here would leave the worst-served sellers unpriced.
        const carrySteps = carryForwardLearnedQuotesSteps(tools, prev);
        if (laned) await meter.lane("carry", carrySteps); else meter.sync("carry", carrySteps);
      }
      // Crawl-local, as on the manifest path: the probe body only.
      const probeExamples = openapi ? await crawlWalkLaned("examples", { origin: originUrl, doc: openapiPath || "/openapi.json" }, openapiProbeExamplesSteps(openapi, originUrl, new Map())) : null;
      // In memory only, for a re-price; this branch's reads are unconditional.
      probeExampleMemo.set(originUrl, "manifest", null);
      probeExampleMemo.set(originUrl, "openapi", probeExamples);
      await enrichLiveQuotes(tools, originUrl, { deadlineAt, redirectedTo: prev?.redirectedTo ?? null, probeExamples, gated: scheduled, laneTurn: crawlLaneTurn,
        candidatePass: (gen) => { meter.rows(tools.length); return laned ? meter.lane("quotes", gen) : meter.sync("quotes", gen); } });
      // A cut listing: rows a live probe just dropped are replaced from the
      // rows not yet taken, and the total is the kept rows plus the listed
      // rows still standing behind them.
      let listedTotal = 0;
      if (underCap) {
        if (tools.length < SELLER_TOOL_CAP) await runCrawlLaneAsync(underCap.fill(tools), CRAWL_SLICE_MS, meter.slice);
        await crawlWalkLaned("manifest-marks", { origin: originUrl, doc: `${tools.length}-rows` }, carryManifestListedSteps(tools, prev));
        listedTotal = tools.length + await runCrawlLaneAsync(underCap.countRest(), CRAWL_SLICE_MS, meter.slice);
      }
      {
        const line = meter.line(originUrl, listed, tools.length, { always: Boolean(underCap) });
        if (line) console.log(line);
        if (fallbackPassObserver) { try { fallbackPassObserver({ origin: originUrl, listed, kept: tools.length, largestPass: meter.largestPass, stretches: meter.stretches, ms: { ...meter.ms } }); } catch { /* a test's reader */ } }
      }
      if (passTurn) await passTurn();
      // A real (non-synthesized) manifest from a past crawl is kept; a stale
      // synthesized one is rebuilt so a newly appeared openapi title wins.
      const keepManifest = prev?.manifest && !prev.manifest.synthesized ? prev.manifest : null;
      const manifest = keepManifest ||
        (openapi
          ? synthManifestFromOpenapi(originUrl, openapi, tools)
          : synthManifestFromBazaar(originUrl, bazaarTools));
      if (passTurn) await passTurn();
      // Registry rows alone, and a read of ours did not complete: no verdict.
      if (!openapiTools.length && holdOnOurs()) return;
      const paywall = await paywallForCrawl(prev, tools, { origin: originUrl, redirectedTo: prev?.redirectedTo ?? null, force: forcePaywall, pastDeadline, gated: scheduled, probeExamples });
      // The store in a crawl-lane turn of its own (see the manifest path).
      await crawlLaneTurn();
      cache.set(originUrl, {
        // A fresh tool list: the total is read from it, not the old entry
        // (a seller that shrank from 77,000 tools to 6,000 reads 6,000).
        ...freshListBase(prev),
        readIncomplete: undefined,
        holdFromAt: undefined,
        manifest,
        openapiSummary: openapi ? { paths: Object.keys(openapi.paths || {}).length } : prev?.openapiSummary ?? null,
        tools,
        // A listing cut before the passes carries the count it listed; the
        // cap in IndexCache.set keeps such an entry as it is (and reads the
        // total itself for a list that reaches it whole).
        ...(listedTotal > tools.length ? { toolsTotal: listedTotal, toolsCapped: true } : {}),
        fetchedAt: Date.now(),
        error: null,
        source: openapiTools.length ? "openapi-fallback" : "bazaar-fallback",
        // The surface that ACTUALLY served the catalogue, which `source` cannot
        // express: it says "openapi-fallback" for both /openapi.json and
        // /agents.json. A seller told to fix their discovery path needs to know
        // which path we did read, not merely that it was not the standard one.
        discoveryPath: openapiPath,
        fallbackErrors: openapiTools.length ? undefined : fallbackErrors,
        // A CRAWL COMPLETING IS NOT A SELLER ANSWERING, and this line is where
        // that distinction was half-applied. `originResponded` below already
        // says the truth (openapi-fallback = their document answered;
        // bazaar-fallback = the manifest fetch AND the OpenAPI fetch both
        // failed and every field here was synthesised from a third-party
        // registry row). The health history was recorded as a SUCCESS either
        // way, so an origin that answers nothing at all carried health 1 and
        // rendered as healthy - which is the same defect the comment below
        // describes and stops one field short of fixing.
        //
        // Found 2026-09-11 from an outside report: an origin whose root,
        // /.well-known/x402, /openapi.json and /llms.txt all answer 404 was
        // published as routable with health 1 and a four-tool catalogue, every
        // tool of it synthesised from a registry. One condition, read once, so
        // the two fields cannot disagree again.
        history: rollHistory(prev, openapiTools.length > 0),
        // Did the ORIGIN serve us anything, or is this record purely a registry
        // listing about it?
        //
        // `openapi-fallback` means we fetched THEIR OpenAPI doc: the origin
        // answered. `bazaar-fallback` means the manifest fetch failed AND the
        // OpenAPI fetch failed, and every field here was synthesised from a
        // third-party registry row. We tried twice and got nothing.
        //
        // rollHistory(prev, true) marks the CRAWL successful either way, which
        // is how ~32% of the index came to sit at health 1 / routable true
        // while never having responded — and the marketplace rendered them
        // "healthy". A crawl completing is not a seller answering.
        originResponded: openapiTools.length > 0,
        paywall,
      });
      if (openapiTools.length) await noteFallbackDerivation(originUrl, fallbackBase, { kind: "fallback", path: openapiPath, openapiKey: fallbackOpenapiKey, agentsKey, docKey: openapiPath === "/agents.json" ? agentsKey : openapiPath === "/llms.txt" ? llmsKey : fallbackOpenapiKey, registryHash: fallbackRegistryHash, examples: { openapi: (probeExamples?.size || 0) > 0 } });
      else if (!openapi && !oursFailed) await noteFallbackDerivation(originUrl, fallbackBase, { kind: "registry", path: null, openapiKey: "none", docKey: "registry", registryHash: fallbackRegistryHash, examples: { openapi: false } });
      return;
    }
    // A read of ours did not complete and the last good entry is recent: it
    // stands as it was (see crawlHoldsLastGood).
    if (holdOnOurs()) return;
    // Preserve the last good manifest+tools so a transient outage doesn't drop
    // the seller from the Index — but the history flip marks them unhealthy
    // for routing decisions.
    cache.set(originUrl, {
      ...(prev || {}),
      readIncomplete: undefined,
      holdFromAt: undefined,
      // Whether a read of ours failed (a timeout, a connection that never
      // completed): the record then says our read did not complete, not that
      // the seller's document failed.
      errorOurs: oursFailed || undefined,
      error: String(e.message || e),
      // A seller who has excluded us in robots.txt is EXCLUDED, not broken and
      // not absent. Flagged so /index can say so; reporting it as a crawl
      // failure would file their deliberate choice under our outage count, and
      // dropping them silently would make the index quietly smaller with no
      // explanation - the same "absence reported as absence" rule the discovery
      // gap and /status already follow.
      robotsBlocked: Boolean(e?.robotsBlocked) || undefined,
      fallbackErrors,
      fetchedAt: Date.now(),
      history: rollHistory(prev, false),
    });
  }
}

// Build a minimal x402 service manifest from Bazaar resource entries — enough
// for indexSnapshot to render a display name + payment network without
// pretending the seller actually publishes /.well-known/x402.
export function synthManifestFromBazaar(originUrl, tools) {
  const first = tools[0] || {};
  const host = originUrl.replace(/^https?:\/\//, "");
  return {
    name: first.name && first.name !== first.route ? first.name : host,
    homepage: originUrl,
    payment: { x402: { primaryNetwork: "base" } },
    capabilities: { tools: tools.length },
    synthesized: true,
  };
}

// Same idea for an openapi-fallback seller — info.title is the display name.
function synthManifestFromOpenapi(originUrl, openapi, tools) {
  const host = originUrl.replace(/^https?:\/\//, "");
  return {
    name: openapi?.info?.title || host,
    homepage: originUrl,
    payment: { x402: { primaryNetwork: "base" } },
    capabilities: { tools: tools.length },
    synthesized: true,
  };
}

// Health score in [0,1] = fraction of healthy crawls in the rolling window.
// A seller with no history yet (just discovered) is treated as healthy so we
// don't unfairly exclude brand-new sellers on their first crawl cycle.
function healthScore(entry) {
  const h = entry?.history;
  if (!Array.isArray(h) || h.length === 0) return 1;
  return h.reduce((a, b) => a + b, 0) / h.length;
}

// A seller is "routable" if its most recent crawl succeeded. This is the
// strictest signal — a tool we recommend should be from a seller we just
// observed serving. Falling back to history would be nice but the latest
// success/failure is the most actionable bit.
function isRoutable(entry) {
  const h = entry?.history;
  if (!Array.isArray(h) || h.length === 0) return true; // never-crawled: give benefit of doubt
  // A record synthesised entirely from a registry is not evidence the seller
  // works. `originResponded === false` means we asked twice and got nothing;
  // undefined means the entry predates this field and keeps the old behaviour
  // rather than being demoted on absence of data.
  if (entry?.originResponded === false) return false;
  return h[h.length - 1] === 1;
}

// Alias collapse for the router. A retired bootstrap host that permanently
// redirects to a seller's real domain never dies in the index: safeFetch
// follows the redirect, lands on the real manifest, and the alias keeps
// crawling healthy forever. Left alone it (a) duplicates every row in route
// results and (b) doubles the operator's slots under the per-seller Sybil cap
// — an alias per redirect is a cheap way to monopolize a shortlist.
//
// An origin is an alias when its manifest homepage points at a DIFFERENT
// origin that is also in the cache, that primary is self-canonical (its own
// homepage is itself — breaks mutual-pointing pairs, which collapse neither),
// isn't errored, and the alias's tool slugs are a subset of the primary's.
// The subset test is what keeps this safe: an api. subdomain whose homepage
// is the operator's main site but which serves DISTINCT tools is a real
// seller, not an alias, and must keep ranking.
// PER-ENTRY DERIVED VALUES, MEMOIZED BY ENTRY IDENTITY (2026-08-25). Every
// route query re-derived the alias set for all ~2,900 sellers, and the boot
// CPU profile put 8 s of the first 75 s in exactServiceKey() alone - a
// JSON.stringify of every tool of every seller, per query, on a free public
// surface (/api/route measured 1.1 s cold on prod). Cache entries are
// replaced, never mutated, when a seller is re-crawled, so a WeakMap keyed by
// the entry object is exact with no invalidation: a fresh entry is a fresh
// key, and a dropped entry's memo goes with it.
const slugSetMemo = new WeakMap();
const serviceKeyMemo = new WeakMap();
// [network, addresses] pairs for the service key: networks in locale order,
// each network's addresses as lower-case text in plain sort order.
const byLocale = (a, b) => a.localeCompare(b);
function canonicalPayeesFrom(byNetwork) {
  const nets = Object.keys(byNetwork).sort(byLocale);
  const pairs = new Array(nets.length);
  for (let n = 0; n < nets.length; n++) {
    const lowered = [];
    for (const addr of byNetwork[nets[n]]) lowered.push(String(addr).toLowerCase());
    pairs[n] = [nets[n], lowered.sort()];
  }
  return pairs;
}
// The networks of one tool as a new sorted list of text (none: empty).
function sortedNetworkText(networks) {
  if (networks === null || networks === undefined) return [];
  const text = [];
  if (Array.isArray(networks)) for (let i = 0; i < networks.length; i++) text.push(String(networks[i]));
  else if (typeof networks[Symbol.iterator] === "function") for (const n of networks) text.push(String(n));
  return text.sort();
}
// What one tool sells, for the service key: verb, route, slug, price, the
// free mark and its chains. Name, description, tags and seller stay out.
function sellableContractOf(t) {
  return [
    t.method ? String(t.method).toUpperCase() : "GET",
    t.route ? String(t.route) : "",
    t.slug ? String(t.slug) : "",
    t.price === null || t.price === undefined ? "" : String(t.price),
    t.paid === false ? "free" : "paid-or-unknown",
    sortedNetworkText(t.networks),
  ];
}
// The full tool contract + payees of one entry, memoized by identity. Built
// here rather than inside computeAliasOriginsBaseSteps so the route index can
// prime it in the background as each re-crawled entry lands.
function exactServiceKeyOf(v) {
  if (!v || typeof v !== "object") return null;
  if (serviceKeyMemo.has(v)) return serviceKeyMemo.get(v);
  return runSteps(exactServiceKeySteps(v));
}
// The key as steps: one entry can carry 100k tools, and serializing, sorting
// and joining them held the loop 150 ms here in one call. A step ends every
// SERVICE_KEY_STEP tools (or comparisons, while sorting). The key is the same
// text: JSON.stringify({ payees, contracts }) writes each contract exactly as
// JSON.stringify(contract) does, joined by commas, and a stable merge of
// stably sorted runs under one comparator is the order one stable sort gives.
const SERVICE_KEY_STEP = 1024;
let serviceKeySteps = 0; // steps taken by key builds, for the step pin
/** Test hook: steps the service-key builds have taken so far. */
export function _serviceKeyStepsForTest() { return serviceKeySteps; }
/** Test hooks: one entry's key (built in one turn when not memoized), and the
 *  memoized key alone (undefined when none is held yet). */
export function _exactServiceKeyForTest(v) { return exactServiceKeyOf(v); }
/** Test hook: the key built afresh in one call (no memo, no carry). */
export function _freshServiceKeyForTest(v) { return runSteps(exactServiceKeyBuildSteps(v)); }
export function _memoizedServiceKeyForTest(v) { return serviceKeyMemo.get(v); }
// THE KEY CARRIED ACROSS STORES. Every store is a new entry object, so the
// key was built again for every entry on every crawl cycle (about 150 MB of
// short-lived text a cycle on the production-sized fixture), whatever its rows
// held. The key is a function of exactly these fields of each row, in order:
// each payee field of payToByNetwork (network and address, in key order), the
// verb, route, slug, price, the free mark and the networks. A digest of those
// fields, taken a step at a time, is kept beside the key per origin; a store
// whose rows digest the same takes the kept key, and any change (a row
// re-priced in place included) digests differently and builds afresh. A field
// of a kind the digest does not write (an object where a text belongs) is not
// carried: the key is built as before.
const serviceKeyCarry = new Map(); // origin -> { digest, key }
let serviceKeysCarried = 0, serviceKeysBuilt = 0;
/** Test hook: keys carried by digest and keys built. */
export function _serviceKeyCarryStatsForTest() { return { carried: serviceKeysCarried, built: serviceKeysBuilt, origins: serviceKeyCarry.size }; }
// Each value written to the digest as its kind, its length and its text, a
// piece per update (no text is built per row): false when the value is of a
// kind the digest does not write.
function carryUpdate(h, x) {
  if (typeof x === "string") { h.update("s"); h.update(String(x.length)); h.update(":"); h.update(x); return true; }
  if (typeof x === "number") { h.update("d"); h.update(String(x)); return true; }
  if (typeof x === "boolean") { h.update(x ? "T" : "F"); return true; }
  if (x === null) { h.update("n"); return true; }
  if (x === undefined) { h.update("u"); return true; }
  return false;
}
function* serviceKeyDigestSteps(tools) {
  if (!Array.isArray(tools)) return null;
  const h = createHash("sha256");
  for (let i = 0; i < tools.length; i++) {
    const t = tools[i];
    if (!t || typeof t !== "object") return null;
    const m = t.payToByNetwork;
    if (m) {
      if (typeof m !== "object") return null;
      for (const net in m) {
        if (!Object.hasOwn(m, net)) continue;
        h.update("p"); carryUpdate(h, net);
        if (!carryUpdate(h, m[net])) return null;
      }
    }
    h.update("|");
    if (!carryUpdate(h, t.method) || !carryUpdate(h, t.route) || !carryUpdate(h, t.slug) || !carryUpdate(h, t.price)) return null;
    h.update(t.paid === false ? "F|" : "P|");
    const nets = t.networks;
    if (Array.isArray(nets)) { h.update("a"); h.update(String(nets.length)); for (let j = 0; j < nets.length; j++) if (!carryUpdate(h, nets[j])) return null; }
    else if (nets !== null && nets !== undefined) return null;
    h.update("\n");
    if (i % SERVICE_KEY_STEP === SERVICE_KEY_STEP - 1) { serviceKeySteps++; yield; }
  }
  return h.digest("base64");
}
function* exactServiceKeySteps(v, origin = null) {
  if (typeof origin !== "string" || !origin) return yield* exactServiceKeyBuildSteps(v);
  const digest = yield* serviceKeyDigestSteps(v.tools);
  const held = serviceKeyCarry.get(origin);
  if (digest !== null && held && held.digest === digest) {
    serviceKeyMemo.set(v, held.key);
    serviceKeysCarried++;
    return held.key;
  }
  serviceKeysBuilt++;
  const key = yield* exactServiceKeyBuildSteps(v);
  if (digest !== null && cache.get(origin) === v) serviceKeyCarry.set(origin, { digest, key });
  return key;
}
function* exactServiceKeyBuildSteps(v) {
  const tools = v.tools || [];
  // allPayTosByNetwork(tools), folded a step at a time (each row checks up to
  // 200 addresses per network).
  // Same fold as addPayTos, written as plain loops: this runs once per seller
  // on every alias build.
  const byNetwork = {};
  for (let i = 0; i < tools.length; i++) {
    const m = tools[i]?.payToByNetwork;
    if (m) {
      const nets = Object.keys(m);
      for (let j = 0; j < nets.length; j++) {
        const seen = (byNetwork[nets[j]] ||= []);
        const addr = m[nets[j]];
        if (seen.length < 200 && !seen.includes(addr)) seen.push(addr);
      }
    }
    if (i % SERVICE_KEY_STEP === SERVICE_KEY_STEP - 1) { serviceKeySteps++; yield; }
  }
  const payees = canonicalPayeesFrom(byNetwork);
  let key = null;
  if (tools.length && payees.length) {
    const pairs = new Array(tools.length);
    for (let i = 0; i < tools.length; i++) {
      const t = tools[i];
      const c = sellableContractOf(t);
      pairs[i] = JSON.stringify(c);
      if (i % SERVICE_KEY_STEP === SERVICE_KEY_STEP - 1) { serviceKeySteps++; yield; }
    }
    let contracts;
    if (pairs.length <= SERVICE_KEY_STEP) {
      // One run: sorted in place and joined in this turn.
      contracts = pairs.sort(byLocale).join(",");
    } else {
      const sorted = yield* stableSortSteps(pairs, byLocale);
      const parts = [];
      for (let i = 0; i < sorted.length; i += SERVICE_KEY_STEP) {
        parts.push(sorted.slice(i, i + SERVICE_KEY_STEP).join(","));
        serviceKeySteps++;
        yield;
      }
      contracts = parts.join(",");
    }
    key = `{"payees":${JSON.stringify(payees)},"contracts":[${contracts}]}`;
  }
  serviceKeyMemo.set(v, key);
  return key;
}
// A stable sort in steps: runs of SERVICE_KEY_STEP sorted by the engine's
// stable sort, then merged pairwise (the left run wins a tie), with a step
// every SERVICE_KEY_STEP elements merged. Same order as arr.slice().sort(cmp).
function* stableSortSteps(arr, cmp) {
  const n = arr.length;
  if (n <= SERVICE_KEY_STEP) return arr.slice().sort(cmp);
  let runs = [];
  for (let i = 0; i < n; i += SERVICE_KEY_STEP) { runs.push(arr.slice(i, i + SERVICE_KEY_STEP).sort(cmp)); serviceKeySteps++; yield; }
  while (runs.length > 1) {
    const next = [];
    for (let r = 0; r < runs.length; r += 2) {
      const a = runs[r], b = runs[r + 1];
      if (!b) { next.push(a); continue; }
      const out = new Array(a.length + b.length);
      let i = 0, j = 0, k = 0, budget = SERVICE_KEY_STEP;
      while (i < a.length && j < b.length) {
        out[k++] = cmp(b[j], a[i]) < 0 ? b[j++] : a[i++];
        if (--budget === 0) { budget = SERVICE_KEY_STEP; serviceKeySteps++; yield; }
      }
      while (i < a.length) out[k++] = a[i++];
      while (j < b.length) out[k++] = b[j++];
      next.push(out);
    }
    runs = next;
  }
  return runs[0];
}
// Prime one entry's key before `until`: true once it is memoized, false when
// time ran out (the build resumes on the next call).
const serviceKeyBuilds = new WeakMap(); // entry -> its key build in progress
function primeServiceKey(v, until = Infinity, origin = null) {
  if (!v || typeof v !== "object" || serviceKeyMemo.has(v)) return true;
  let gen = serviceKeyBuilds.get(v);
  if (!gen) { gen = exactServiceKeySteps(v, origin); serviceKeyBuilds.set(v, gen); }
  for (;;) {
    if (gen.next().done) { serviceKeyBuilds.delete(v); return true; }
    if (until !== Infinity && performance.now() >= until) return false;
  }
}

// The cache-derived part of the alias set walks every entry (4,360 on prod,
// ~150 ms measured per /api/route query). It changes only when the cache does,
// so for the live cache it is memoized on cacheVersion; the superseded origins
// depend on the successions map as well and are folded in fresh on each call.
let aliasBaseMemo = { version: -1, base: null, at: 0 };
const ALIAS_CRAWL_STALE_MS = 60_000;
export function computeAliasOrigins(cacheMap) { return runSteps(computeAliasOriginsSteps(cacheMap)); }
// The same set as steps (the snapshot builder runs them across turns): the
// walks read the entries as they stood when the steps began, and the memo is
// stamped with that version, so a cache that moved meanwhile is walked again
// by the next reader.
const ALIAS_YIELD_ENTRIES = 500;
function* computeAliasOriginsSteps(cacheMap) {
  let base;
  // While a crawl runs, every cache.set bumps the version and would force a
  // full walk per reader; the last set (at most ALIAS_CRAWL_STALE_MS old) is
  // reused until the cycle ends. The superseded fold below is always fresh.
  const fresh = aliasBaseMemo.base && cacheMap === cache && (aliasBaseMemo.version === cacheVersion || (crawlInFlight && Date.now() - aliasBaseMemo.at < ALIAS_CRAWL_STALE_MS));
  if (fresh) base = aliasBaseMemo.base;
  else {
    const version = cacheVersion;
    base = yield* computeAliasOriginsBaseSteps([...cacheMap]);
    if (cacheMap === cache) aliasBaseMemo = { version, base, at: Date.now() };
  }
  const aliases = new Set(base);
  // A superseded origin hides for the same reason a redirect alias does: it is
  // the same seller counted twice. Folded in here so the four consumers of this
  // set (index listing, remote pool, route query, seller roster) all honour it
  // without a second exclusion to keep in step.
  for (const o of supersededOrigins(cacheMap)) aliases.add(o);
  return aliases;
}
function* computeAliasOriginsBaseSteps(entries) {
  const byHost = new Map(); // canonical host -> { origin, v }
  let walked = 0;
  for (const [origin, v] of entries) {
    if (++walked % ALIAS_YIELD_ENTRIES === 0) yield;
    // A path seller shares its host with other sellers, so it is never the
    // host's primary, and never folded into one by host (see the loop below).
    if (sellerPrefixOf(origin)) continue;
    const h = canonicalHostOf(origin);
    if (h && !byHost.has(h)) byHost.set(h, { origin, v });
  }
  const slugSet = (v) => {
    if (!v || typeof v !== "object") return new Set();
    let m = slugSetMemo.get(v);
    if (!m) { m = new Set((v.tools || []).map((t) => t.slug)); slugSetMemo.set(v, m); }
    return m;
  };
  const aliases = new Set();
  for (const [origin, v] of entries) {
    if (++walked % ALIAS_YIELD_ENTRIES === 0) yield;
    if (sellerPrefixOf(origin)) continue;
    const ownHost = canonicalHostOf(origin);
    // A manifest served from another origin by permanent redirect is stronger
    // evidence than a homepage field: the seller pointed the old hostname at
    // the new one themselves. Same primary and subset rules apply.
    const homeHost = canonicalHostOf(v?.redirectedTo) || canonicalHostOf(v?.manifest?.homepage);
    if (!ownHost || !homeHost || homeHost === ownHost) continue;
    const primary = byHost.get(homeHost);
    if (!primary || primary.origin === origin || primary.v?.error) continue;
    const primaryHome = canonicalHostOf(primary.v?.manifest?.homepage);
    if (primaryHome && primaryHome !== homeHost) continue; // primary not self-canonical
    const mine = slugSet(v);
    if (!mine.size) continue;
    const theirs = slugSet(primary.v);
    let subset = true;
    for (const s of mine) if (!theirs.has(s)) { subset = false; break; }
    if (subset) aliases.add(origin);
  }
  // One service on a durable domain and again on a generated deployment host
  // (`*.up.railway.app`): both manifests may call themselves the homepage, so
  // the homepage rule cannot pair them. Only the case that proves itself is
  // folded: origins whose service keys (payees plus every tool's sellable
  // contract) are identical text, with exactly one durable origin among them;
  // the generated hosts beside it become aliases. Paying the same wallet is
  // not enough on its own, and two durable domains are never folded into one
  // another.
  const originsByServiceKey = new Map();
  for (const [origin, v] of entries) {
    if (++walked % ALIAS_YIELD_ENTRIES === 0) yield;
    if (aliases.has(origin) || v?.error) continue;
    let key;
    // An unbuilt key is built in steps: one entry may hold 100k tools.
    if (v !== null && typeof v === "object" && !serviceKeyMemo.has(v)) key = yield* exactServiceKeySteps(v, origin);
    else key = exactServiceKeyOf(v);
    if (key === null || key === undefined) continue;
    const same = originsByServiceKey.get(key);
    if (same === undefined) originsByServiceKey.set(key, [origin]);
    else same.push(origin);
  }
  for (const same of originsByServiceKey.values()) {
    if (same.length > 1) foldGeneratedDeploymentHosts(same, aliases);
  }
  return aliases;
}
// Is this origin on a generated deployment hostname? An origin that does not
// parse counts as durable.
const GENERATED_DEPLOYMENT_SUFFIX = ".up.railway.app";
function onGeneratedDeploymentHost(origin) {
  let host;
  try { host = new URL(origin).hostname; } catch { return false; }
  return host.toLowerCase().endsWith(GENERATED_DEPLOYMENT_SUFFIX);
}
// Origins that share one service key: when exactly one is durable, every
// generated-host origin among them joins `aliases`.
function foldGeneratedDeploymentHosts(origins, aliases) {
  const generated = [];
  let durable = 0;
  for (let i = 0; i < origins.length; i++) {
    if (onGeneratedDeploymentHost(origins[i])) generated.push(origins[i]);
    else if (++durable > 1) return;
  }
  if (durable !== 1) return;
  for (let i = 0; i < generated.length; i++) aliases.add(generated[i]);
}

// The listing screen lives in src/listing-screen.js (dependency-free, so a
// workflow can run it with no install); re-exported here for every caller.
export { looksLikeListingInjection, matchesInjectionPhrase, listingInjectionFinding };

// Serve-time hygiene for seller-written text lives in src/listing-text.js
// (the stdio connector carries a byte-identical copy).
export { LISTING_NAME_MAX, cleanListingText, cleanListingName, untrustedMarker, screenSellerNameForServe, listingFieldsFinding, servedFieldsReadAsInstruction };
/** A seller-written tool identifier (an OpenAPI operationId, a catalogue
 *  name used as the slug), cleaned and capped at ingest and again at serve. */
export { LISTING_SLUG_MAX };
export function cleanListingSlug(slug) { return slug == null ? slug : cleanListingText(slug, LISTING_SLUG_MAX); }
/** One outside listing as an agent-facing answer serves it: ENVELOPE ONLY.
 *  The visible fields carry only neutral values we build: `name` is the
 *  listing's method and path ("POST /v1/convert", neutralToolName), rebuilt
 *  from its neutral segments (or the method alone) when the path is not a
 *  neutral one (`fallbackName` stands for a missing route); `description` is empty; `category` is the one we assign
 *  (`assigned`, classifyEcosystemCategory, else "other"), or the seller's own
 *  when it is exactly one of our category names (`categorySource` says
 *  which); `tags` is empty; and
 *  `slug` is built from the path. The seller's own name, description, category,
 *  tags and slug ride only in `provided`, the seller-provided envelope. The
 *  listing screen reads the seller's fields joined, the way the router's does,
 *  beside the row's slug and route, and then the same fields as cleaned: a
 *  flagged listing carries the finding and its envelope withholds the
 *  description and tags (and a name, category or slug that itself reads as an
 *  instruction). The route is the address a caller needs: it is never
 *  rewritten, and one that reads as an instruction marks the row. */
/** The key of an unflagged listing's whole description on a served row: read
 *  by the matchers (directoryHayOf, listedDescriptionFor), never served. */
export const MATCH_DESCRIPTION = Symbol("matchDescription");
// A row the ranking's injection screen already read as no instruction (a
// verdict kept by its fields, injectionVerdicts: the drain's pool seeds one
// for every row it indexes) has no finding on the served screen either: the
// ranking reads a row through the served screen's own reading
// (screenedInjection, rowFieldsInstruct; scripts/test-seller-dossier-row-
// exclusion.js holds the two equal row for row), so it is not read again.
// Only a row whose fields are all text is looked up (rowInstructionFields
// reads any other value as the ranking does, not as the served screen does).
// The key a row's verdict is kept under, or null for a row whose fields are
// not all text.
function rowVerdictKey(row) {
  for (const k of ["name", "description", "category", "slug", "route"]) if (typeof row[k] !== "string") return null;
  if (!row.tags.every((x) => typeof x === "string")) return null;
  return injectionKeyOf(rowInstructionFields(row));
}
// And the other way: the served screen's whole verdict (servedListingVerdict,
// the ranking's own reading) is kept for a row of text fields it read first,
// so the ranking reads it, kept, and its pool does not read the row again.
export function screenListingForServe({ name, description, category, tags, slug, route, method } = {}, { fallbackName = null, assigned = null } = {}) {
  // The served row's verdict (servedListingVerdict, src/listing-text.js): the
  // one reading the router's ranking reads a row through too. A row whose
  // verdict the ranking kept clean is not read again. An unflagged
  // description is served as its descriptive sentences only
  // (descriptiveSentences, src/listing-screen.js), with a count of the rest;
  // a joined text of those sentences, or an envelope whose text as served,
  // reads as an instruction flags the listing, and it is served as a flagged
  // one.
  const verdictKey = rowVerdictKey({ name, description, category, tags: Array.isArray(tags) ? tags : [], slug, route });
  const kept = verdictKey == null ? undefined : injectionVerdicts.peek(verdictKey);
  const clean = kept === false || kept === ROW_PLAIN;
  const v = servedListingVerdict({ name, description, category, tags, slug, route }, { rowFinding: clean ? null : undefined, plain: kept === ROW_PLAIN, judge: listingFieldsFinding });
  const { rowFields, own, finding } = v;
  if (verdictKey != null && kept === undefined) injectionVerdicts.seed(verdictKey, verdictKept(v));
  // On a flagged listing, a field longer than the envelope's description cap
  // is withheld unread (the phrase screens cost time in its length).
  const withheld = (written, shown) => (typeof written === "string" && written.length > LISTING_DESCRIPTION_MAX) || fieldInstructs(written, shown);
  const visibleSlug = cleanListingSlug(String(neutralPath(route) || "").replace(/^\//, "").replace(/\//g, "-")) || null;
  const keep = (v, field) => (finding && field != null && withheld(field, v) ? null : v);
  const provided = finding ? sellerProvidedScreened({
    name: keep(own.name, name),
    description: null,
    // The index's own "other" is read in its place, never served (servedListingVerdict).
    category: keep(own.category ?? null, category),
    tags: null,
    slug: keep(own.slug ?? null, slug == null ? slug : identifierText(slug)),
  }, { own: rowFields.own >= 0 ? "category" : null, serveOwn: false, after: route == null ? [] : [route], judge: listingFieldsFinding }) : v.provided;
  // The seller's own category is shown only when it is exactly one of our
  // category names (an enum value, no prose) on an unflagged listing.
  const sellerCategory = finding ? null : ourCategoryName(category);
  const served = {
    // A path the rules refuse is never the name: the label is rebuilt from
    // its neutral segments, else the method with the path withheld.
    name: (route ?? fallbackName) == null ? null : neutralToolName(method, route ?? fallbackName),
    description: description == null ? description : "",
    category: sellerCategory || (typeof assigned === "string" && assigned ? assigned : "other"),
    categorySource: sellerCategory ? "seller" : "assigned",
    tags: [],
    ...(slug === undefined ? {} : { slug: visibleSlug }),
    finding,
  };
  served.provided = provided.env || EMPTY_SELLER_PROVIDED;
  // The whole description as cleaned, for matching only (the router and the
  // directory search): a symbol, so no answer serializes it.
  if (!finding && typeof own.description === "string" && own.description) served[MATCH_DESCRIPTION] = own.description;
  return served;
}
/** The seller-provided envelope of one served listing (screenListingForServe's
 *  answer), with the seller's own name. */
export function listingEnvelope(served, sellerName = null) {
  const p = served?.provided || {};
  // With no seller's name beside it, the envelope screenListingForServe
  // built and judged as served is the one served (read once, not again).
  if (sellerName == null && p === served?.provided && Object.isFrozen(p)) return Object.keys(p).length > 1 ? p : null;
  // The judge is the served row's own, kept by text.
  return sellerProvidedScreened({ sellerName, name: p.name, description: p.description || null, descriptionSentencesDropped: p.descriptionSentencesDropped ?? null, category: p.category ?? null, tags: Array.isArray(p.tags) && p.tags.length ? p.tags : null, slug: p.slug ?? null, textWithheld: p.textWithheld ?? null }, { judge: listingFieldsFinding }).env;
}
// A seller's display name for serving (servedSellerName): one rule, in the
// MPP seller screen's module, which the listing screen's pool imports.
export { servedSellerName };

// Serve-time screens run once per stored object, not once per request. The
// result is kept in a WeakMap keyed on the object the text was read from (a
// crawled tool row, a cache entry, a snapshot row), so it is released with
// that object when the cache or snapshot replaces it. The inputs ride with
// the result and are compared by identity on every read (array inputs element
// by element), so a row edited in place is screened again, never served stale.
// Each object holds one result per named slot, so two callers that read the
// same object with different inputs never evict each other.
const serveScreenMemo = new WeakMap();
let serveScreenRuns = 0;
const sameServeInput = (a, b) => {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};
const sameServeInputs = (a, b) => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameServeInput(a[i], b[i])) return false;
  return true;
};
const freezeServed = (v) => {
  if (!v || typeof v !== "object" || Object.getPrototypeOf(v) !== Object.prototype) return v;
  for (const x of Object.values(v)) if (Array.isArray(x)) Object.freeze(x);
  return Object.freeze(v);
};
/** `compute()` once per (`key`, `slot`) while `inputs` are unchanged. A key
 *  that is not an object is never cached. The result is frozen (plain objects
 *  and their array fields), since every caller shares it. */
export function memoServeScreen(key, slot, inputs, compute) {
  if (!key || (typeof key !== "object" && typeof key !== "function")) { serveScreenRuns++; return compute(); }
  let slots = serveScreenMemo.get(key);
  const hit = slots && slots[slot];
  if (hit && sameServeInputs(hit.inputs, inputs)) return hit.value;
  serveScreenRuns++;
  const value = freezeServed(compute());
  if (!slots) { slots = Object.create(null); serveScreenMemo.set(key, slots); }
  slots[slot] = { inputs: inputs.map((x) => (Array.isArray(x) ? x.slice() : x)), value };
  return value;
}
/** The value memoServeScreen keeps for (`key`, `slot`) while `inputs` are
 *  unchanged, else undefined; nothing is computed. */
export function memoServeScreenKept(key, slot, inputs) {
  const hit = key && (typeof key === "object" || typeof key === "function") ? serveScreenMemo.get(key)?.[slot] : null;
  return hit && sameServeInputs(hit.inputs, inputs) ? hit.value : undefined;
}
/** How many serve-time screens have actually run (a cache hit runs none). */
export function _serveScreenRunsForTest() { return serveScreenRuns; }
/** `screenListingForServe` for one crawled tool row, memoized on the row. The
 *  directory build calls this for every row, so its inputs are compared field
 *  by field with no allocation on a hit (same rule as memoServeScreen). The
 *  visible category is the one we assign (classifyEcosystemCategory). */
const toolScreenMemo = new WeakMap();
function screenToolForServe(t, category, fallbackName) {
  if (!t || typeof t !== "object") return memoServeScreen(null, "listing", [], () => screenListingForServe({}, { fallbackName }));
  const name = t.name, description = t.description, tags = t.tags, slug = t.slug ?? null, route = t.route ?? null, method = t.method ?? null;
  const hit = toolScreenMemo.get(t);
  if (hit && hit.name === name && hit.description === description && hit.category === category && hit.fallbackName === fallbackName && hit.slug === slug && hit.route === route
    && hit.method === method && sameServeInput(hit.tags, tags)) return hit.value;
  serveScreenRuns++;
  // The object is frozen but its tag list is not: the build slices it for
  // every row, and slice on a frozen array leaves the fast path. The build
  // never hands that list out, only its slice.
  const value = Object.freeze(screenListingForServe({ name, description, category, tags, slug, route, method }, { fallbackName, assigned: classifyEcosystemCategory(t) }));
  toolScreenMemo.set(t, { name, description, category, fallbackName, slug, route, method, tags: Array.isArray(tags) ? tags.slice() : tags, value });
  return value;
}
/** The whole description of the listing an outside route row names (its
 *  seller, method and route), as the router matches it: the served envelope
 *  carries only its descriptive sentences. Null for our own rows, a flagged
 *  listing or a row the cache no longer holds. One Map per tool list, built
 *  once, so a lookup is a key read. */
const routeToolsMemo = new WeakMap();
setFullDescriptionResolver((row) => listedDescriptionFor(row));
export function listedDescriptionFor(row) {
  if (!row || typeof row !== "object" || row.ours === true || typeof row.seller !== "string" || typeof row.route !== "string") return null;
  const tools = cache.get(row.seller)?.tools;
  if (!Array.isArray(tools)) return null;
  let byKey = routeToolsMemo.get(tools);
  if (!byKey) {
    byKey = new Map();
    for (const t of tools) if (t && typeof t.route === "string") { const k = `${t.method || ""} ${t.route}`; if (!byKey.has(k)) byKey.set(k, t); }
    routeToolsMemo.set(tools, byKey);
  }
  const t = byKey.get(`${row.method || ""} ${row.route}`);
  return t ? screenToolForServe(t, t.category, t.route || null)[MATCH_DESCRIPTION] ?? null : null;
}
/** `servedSellerName`, memoized on the object the name was read from. */
export function servedSellerNameOn(key, name, origin, slot = "sellerName") {
  return memoServeScreen(key, slot, [name, origin], () => servedSellerName(name, origin));
}
/** A seller's own name as the seller-provided envelope carries it (cleaned and
 *  cut), or null when the listing screen withholds it; memoized like
 *  servedSellerNameOn. */
export function sellerProvidedNameOn(key, name, origin) {
  return memoServeScreen(key, "sellerProvidedName", [name, origin], () => screenSellerNameForServe(name, String(origin || "").replace(/^https?:\/\//, "")).shown ?? null);
}
/** The envelope a crawled seller's own name (and homepage, when it is not
 *  the origin) rides in, or null. */
export function sellerNameEnvelopeOn(key, name, origin) {
  const home = key?.manifest?.homepage ?? null;
  return memoServeScreen(key, "sellerNameEnvelope", [name, origin, home], () => {
    const own = home ? servedSellerHomeOn(key) : null;
    return sellerProvided({ sellerName: sellerProvidedNameOn(key, name, origin), homepage: own && own !== verifiedOriginOf(origin) ? own : null });
  });
}
/** The envelope of one /api/route row: the listing's own text and its
 *  seller's own name (null when neither is left). */
function routeRowEnvelope(t, served) {
  const v = cache.get(t?.seller);
  return listingEnvelope(served, v ? sellerProvidedNameOn(v, v.manifest?.name, t.seller) : null);
}
/** One served outside tool row (a directory or /api/route row) with its
 *  seller-provided envelope: the row's own `sellerProvided` stash (the
 *  seller's own text, which the row's visible fields never carry), and the
 *  seller's own name read from the crawl.
 *  Our own rows come back unchanged. Built per row served (a page, not the
 *  directory) and memoized on the row. */
export function withSellerProvided(row) {
  if (!row || typeof row !== "object" || row.ours === true || row.seller === LOCAL_SELLER || typeof row.seller !== "string") return row;
  const v = cache.get(row.seller);
  const own = v ? sellerProvidedNameOn(v, v.manifest?.name, row.seller) : null;
  return memoServeScreen(row, "withSellerProvided", [own, row.sellerProvided, row.name, row.description, row.tags], () => {
    const env = listingEnvelope({ provided: row.sellerProvided || null }, own);
    const out = { ...row };
    if (env) out.sellerProvided = env; else delete out.sellerProvided;
    return out;
  });
}
/** A crawled seller's homepage as every reader serves it (screenSellerUrlForServe),
 *  or null; memoized on the crawl entry it was read from. */
export function servedSellerHomeOn(entry) {
  const home = entry?.manifest?.homepage;
  return home ? memoServeScreen(entry, "sellerHome", [home], () => screenSellerUrlForServe(home)) : null;
}

let crawlerTimer = null;
let firstCrawlTimer = null;
let discoveryTimer = null;
let pullTimer = null;
let crawlInFlight = false;
// How many crawl cycles have RUN TO COMPLETION. Read only by indexReadiness()
// below, to tell "we hold no row for that seller" apart from "we have not
// finished reading the index yet" - two answers a lookup used to give with the
// same 404.
let crawlsCompleted = 0;

// Bounded worker pool. With thousands of discovered sellers we can't fan out
// every crawl in parallel — the unbounded `Promise.allSettled(seeds.map(...))`
// pattern would burn file descriptors and look like an outbound DoS. Each
// worker pulls the next seed off the queue until it's empty.
async function runPool(items, limit, worker) {
  const queue = items.slice();
  const n = Math.min(Math.max(limit, 1), queue.length);
  const workers = Array.from({ length: n }, async () => {
    while (queue.length) {
      const item = queue.shift();
      try { await worker(item); } catch { /* crawlSeller already catches; belt+braces */ }
    }
  });
  await Promise.all(workers);
}

// operatorKey (the registrable domain, or the whole hostname on shared
// hosting) lives in src/operator-key.js, a leaf the seller-load budget shares.
export { operatorKey };

// How many origins of ONE operator we will crawl in a single cycle.
const CRAWL_ORIGINS_PER_OPERATOR = Math.max(1, Number(process.env.CRAWL_ORIGINS_PER_OPERATOR || 4));

/** At most `cap` origins per operator this cycle, rotating by cycle so every
 *  origin comes up in turn instead of the same few always winning. Input order
 *  is preserved, and anyone at or under the cap is unaffected. `prefer(origin)`
 *  (a seller's re-check request, src/seller-reputation.js) puts an origin
 *  among its operator's places this cycle ahead of the rotation: it takes one
 *  of the `cap` places, never an extra one. */
export function originsDueThisCycle(origins, cycle = 0, cap = CRAWL_ORIGINS_PER_OPERATOR, { slowWaiting = (o) => sellerLoad.slowWaiting(o, "x402"), prefer = null } = {}) {
  const byOperator = new Map();
  for (const o of origins) {
    const k = operatorKey(o);
    if (!byOperator.has(k)) byOperator.set(k, []);
    byOperator.get(k).push(o);
  }
  const due = new Set();
  for (const [, list] of byOperator) {
    if (list.length <= cap) { for (const o of list) due.add(o); continue; }
    const picked = new Set(typeof prefer === "function" ? list.filter((o) => prefer(o)).slice(0, cap) : []);
    const offset = (cycle * cap) % list.length;
    for (let i = 0; i < list.length && picked.size < cap; i++) picked.add(list[(offset + i) % list.length]);
    for (const o of picked) due.add(o);
  }
  // A slow origin (its operator asked) waits SLOW_READ_INTERVAL_MS by the
  // clock from its last scheduled read, whichever container made it and
  // however many cycles (a boot runs one) came between (src/seller-load.js).
  return origins.filter((o) => due.has(o) && !slowWaiting(o));
}

/** The cycle's turns. Origins whose documents are read from one other
 *  operator's host share that host's landed allowance for the day
 *  (src/seller-load.js), and a cycle spends it first come. Such origins take
 *  one turn together, at the place of the first of them: an array, least
 *  recently read first (`readAt`, 0 for one never read; equal times keep the
 *  cycle's order), read one after another. So when the allowance ends before
 *  the last of them, each is refreshed in turn and none is read again while
 *  another still waits; read side by side, a later one could finish while an
 *  earlier one was held at its last request. Every other origin is its own
 *  turn, in its place. `landingOf(origin)` is the host its documents were last
 *  read from or held at, null when they are its own operator's. Exported for
 *  the test. */
export function landingTurns(due, { landingOf, readAt }) {
  const groups = new Map();
  for (const o of due) {
    const to = landingOf(o);
    const k = to ? operatorKey(to) : null;
    if (!k || k === operatorKey(o)) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(o);
  }
  const shared = new Map();   // origin -> its group's turn
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const turn = list.map((o, n) => ({ o, at: Number(readAt(o)) || 0, n })).sort((a, b) => a.at - b.at || a.n - b.n).map((x) => x.o);
    for (const o of list) shared.set(o, turn);
  }
  if (!shared.size) return due;
  const placed = new Set();
  const turns = [];
  for (const o of due) {
    const turn = shared.get(o);
    if (!turn) turns.push(o);
    else if (!placed.has(turn)) { placed.add(turn); turns.push(turn); }
  }
  return turns;
}

/** Whether a shared turn reads its member `read` (0-based) of `size`. Read
 *  side by side, the pool spreads those `size` reads over its
 *  CRAWL_CONCURRENCY slots, so it spends at least ceil(size / slots) reads'
 *  time on them: a shared turn always reads that many. Past that it goes on
 *  only while other turns of the cycle are still open (`othersOpen`), so its
 *  reads overlap theirs, and the cycle closes at most one read after it would
 *  have read side by side. Exported for the test. */
export function groupTurnGoesOn(read, size, othersOpen, slots = CRAWL_CONCURRENCY) {
  return read < Math.ceil(size / Math.max(1, slots)) || othersOpen > 0;
}

// Hooks the server wires to the seller reputation record (kept out of this
// module's imports): which origins a re-check asked for, and a cycle that
// failed broadly on our side.
let recheckSource = async () => new Map();
let ourSideIssueHook = async () => {};
/** `fn()` resolves to a Map origin -> requestedAt (ms). */
export function setCrawlRecheckSource(fn) { recheckSource = typeof fn === "function" ? fn : async () => new Map(); }
/** `fn(at, evidence)` is called once per crawl cycle that failed broadly on
 *  our side (ourSideVerdict), with the verdict it rests on. */
export function setOurSideIssueHook(fn) { ourSideIssueHook = typeof fn === "function" ? fn : async () => {}; }
async function recheckWantedFor() {
  try {
    const m = await Promise.race([recheckSource(), new Promise((r) => setTimeout(() => r(null), 5000).unref?.())]);
    return m instanceof Map ? m : new Map();
  } catch { return new Map(); }
}
/** The crawl's own cycle health: the last cycle's share of reads that ended on
 *  our side, and whether that is a broad failure of ours. */
export function crawlCycleHealth() {
  const s = lastCycleSummary;
  return { at: s?.at || null, oursShare: s ? s.oursShare : null, broadOurSide: !!s?.ourSide?.broad, threshold: CRAWL_OURS_SIDE_SHARE, verdict: s?.ourSide || null };
}

/** True while a crawl cycle is running (every entry is being replaced). */
export function crawlInProgress() { return !!crawlInFlight; }
const runCrawlLeased = leased("x402-index-crawl", { ttlMs: 60 * 60_000, failOpen: true }, () => runCrawl());
async function runCrawl() {
  if (crawlInFlight) return; // overlapping runs would just rate-limit each other
  crawlInFlight = true;
  try {
    const seeds = seedList();
    liveQuoteBudget = LIVE_QUOTE_PROBES_PER_CYCLE;   // fresh allowance each cycle
    paywallRecheckBudget = PAYWALL_RECHECKS_PER_CYCLE; // expired failed paywall verdicts, per cycle
    paywallScoringBudget = PAYWALL_SCORING_PER_CYCLE; // sellers below the paywall minimum, per cycle
    // ROTATE the visiting order each cycle. The per-cycle quote budget is spent
    // first-come, so a fixed order hands every probe to whichever sellers sit at
    // the front of the list and starves the tail FOREVER - the sellers at the
    // back would never be priced, which is the exact complaint that started
    // this work, reintroduced by the fix for it. Rotation costs nothing (the
    // crawl visits every seed each cycle regardless) and makes the budget fair.
    // Advanced through the store first (see advanceCrawlCycle), so the number
    // this cycle runs under is one past the last cycle any container ran.
    const cycle = await advanceCrawlCycle();
    const start = seeds.length ? (cycle - 1) % seeds.length : 0;
    const ordered = seeds.length ? [...seeds.slice(start), ...seeds.slice(0, start)] : seeds;
    // Politeness is per OPERATOR, not per origin. We key everything on origin, so
    // an operator running 20 hosts was 20 unrelated crawl targets and felt 20x
    // the load of a one-host seller for no reason of their own. Reported
    // 2026-08-31 by a listed seller: ~18,200 requests/day across their 20 hosts,
    // ~67% of all their external traffic, none carrying payment. Our own
    // arithmetic agrees on the order of magnitude - 4 discovery docs per origin
    // per 30-minute cycle is ~200/day/origin, ~4,000/day across 20.
    //
    // Each cycle now crawls at most CRAWL_ORIGINS_PER_OPERATOR origins per
    // registrable domain, rotating by cycle. Every origin is still crawled, just
    // less often when it shares an operator: 20 hosts at a cap of 4 means each is
    // seen every 5th cycle (~2.5h) instead of every 30 minutes. Single-host
    // sellers - almost all of them - are untouched.
    // A seller's re-check request (src/seller-reputation.js) takes one of its
    // operator's places this cycle; a read made since the request ends it.
    const rechecks = await recheckWantedFor();
    const prefer = rechecks.size ? (o) => rechecks.has(o) && !((Number(cache.get(o)?.fetchedAt) || 0) >= rechecks.get(o)) : null;
    const due = originsDueThisCycle(ordered, crawlCycle, CRAWL_ORIGINS_PER_OPERATOR, { prefer });
    // A slow origin left out while it waits its slow cycle is a turn we put
    // off: the hold of its last good listing counts from here (turnNotReadAt).
    if (SLOW_ORIGINS.size) { const dueSet = new Set(due); for (const o of ordered) if (!dueSet.has(o) && sellerLoad.slowWaiting(o, "x402")) noteTurnNotRead(o); }
    crawlCycleTally = { done: 0, ours: 0, read: 0 };
    cycleOperators = new Map(); cycleOursOperators = 0; cycleControl = null;
    // Each origin's load controls (src/seller-load.js) decide whether it is
    // read this cycle: held by its own Retry-After, past its host's daily
    // budget, or backed off because its documents have not changed. A skipped
    // origin keeps its entry exactly as it is and casts no vote below.
    const skipped = new Map();
    // Which origins' last read was a good one, before this cycle reads any.
    const prevGood = new Set(due.filter((o) => entryReadGood(cache.get(o))));
    // What other containers recorded for these origins, read in one batch
    // before any is decided (bounded: a slow store costs the cycle its wait).
    await sellerLoad.prefetch(due);
    const oursByOrigin = new Map();
    const takeTurn = async (origin) => {
      const outcome = { ours: false };
      const skip = await crawlScheduled(origin, outcome);
      if (skip) skipped.set(origin, skip); else oursByOrigin.set(origin, outcome.ours);
    };
    // Origins that share one landing host's allowance are read one after
    // another, least recently read first (landingTurns): the rotation above
    // alone handed each day's allowance to the same few of them.
    const turns = landingTurns(due, {
      landingOf: (o) => landingHeldOn.get(o) || cache.get(o)?.redirectedTo || null,
      readAt: (o) => cache.get(o)?.fetchedAt,
    });
    // A shared turn ends inside the cycle (groupTurnGoesOn): the members it
    // does not reach wait for the next cycle, entries as they were and no
    // vote cast, and being least recently read they go first then.
    const open = { n: turns.length };   // turns not yet finished (a group's, not yet started)
    await runPool(turns, CRAWL_CONCURRENCY, async (turn) => {
      if (!Array.isArray(turn)) { try { return await takeTurn(turn); } finally { open.n--; } }
      open.n--;
      for (let i = 0; i < turn.length; i++) {
        if (!groupTurnGoesOn(i, turn.length, open.n)) { for (const o of turn.slice(i)) { skipped.set(o, "turn"); noteTurnNotRead(o); } break; }
        try { await takeTurn(turn[i]); } catch { /* one origin's failure does not end the others' turns */ }
      }
    });
    const crawled = skipped.size ? due.filter((o) => !skipped.has(o)) : due;
    // An origin backed off because its documents did not change votes as the
    // origins read this cycle whose last read was good: an outage of ours
    // fails those reads, so a backed-off origin votes failed and failing on
    // our side; a few dark sellers never read well, so they do not move the
    // rate, and a backed-off origin votes as it did when every origin was
    // read. A cycle that read no such origin votes at the last measured rate.
    const backedOff = skipped.size ? due.filter((o) => skipped.get(o) === "unchanged") : [];
    const rates = measureBackedOffVote(crawled.filter((o) => prevGood.has(o)), oursByOrigin);
    if (backedOff.length && rates) {
      crawlCycleTally.done += backedOff.length;
      crawlCycleTally.ours += backedOff.length * rates.ours;
    }
    const oursShare = closeCrawlCycleTally();
    // A cycle that failed broadly on our side: its day's readings say nothing
    // about the sellers, so the reputation record leaves them out. The share
    // alone never decides that (ourSideVerdict): it is counted over sellers'
    // own origins.
    const ourSide = await closeOurSideVerdict(oursShare);
    if (ourSide.broad) { try { await ourSideIssueHook(Date.now(), ourSide); } catch { /* the cycle goes on */ } }
    // Each step is guarded on its own: a throw in one used to skip the release
    // silently for every later cycle, and the slots it should have freed stayed
    // held with nothing in the log to say why.
    try { recordSubmittedSellerObservations(); } catch (e) { console.log(`[x402-index] observation pass failed: ${String(e?.message || e).slice(0, 160)}`); }
    let rowsAdded = 0;
    try { const known = registeredOrigins(); rowsAdded = ensureSellerRegistrations([...submittedSeeds].filter((o) => !known.has(o))); } catch { /* counted as 0 */ }
    // This pass's reads (and the backed-off origins at the rate this pass
    // measured), not `ordered`: cycleOkFraction's own contract is that it measures
    // THIS pass. Once the per-operator cap made the crawled set a subset, passing
    // the full list let every origin held back this cycle contribute its previous
    // cached verdict - diluting the denominator with stale OKs in the UNSAFE
    // direction, so during an egress outage the fraction could stay above the
    // 0.5 floor and slots would be released anyway.
    const okCounts = cycleOkCounts(crawled);
    const fraction = backedOff.length && rates
      ? (okCounts.ok + backedOff.length * rates.ok) / (okCounts.seen + backedOff.length)
      : (okCounts.seen ? okCounts.ok / okCounts.seen : null);
    let release;
    try { release = releaseDeadSubmissions(fraction); } catch (e) { release = { released: 0, reason: `error: ${String(e?.message || e).slice(0, 120)}` }; }
    const skippedBy = {};
    for (const why of skipped.values()) skippedBy[why] = (skippedBy[why] || 0) + 1;
    lastCycleSummary = { at: new Date().toISOString(), cycle: crawlCycle, due: due.length, crawled: crawled.length, skipped: skippedBy, okFraction: fraction === null ? null : Number(fraction.toFixed(3)), oursShare: Number(oursShare.toFixed(3)), ourSide, rowsAdded, ...release };
    // One line per cycle (every ~30 min): the only way to tell from the log
    // whether the release ran, freed slots, or why it did not.
    console.log(`[x402-index] cycle ${crawlCycle}: probed ${crawled.length}${skipped.size ? ` (${skipped.size} waiting: ${Object.entries(skippedBy).map(([k, n]) => `${n} ${k}`).join(", ")})` : ""}, ok ${fraction === null ? "n/a" : (fraction * 100).toFixed(1) + "%"}, release ${release.released ? `freed ${release.released}` : `none (${release.reason})`}${rowsAdded ? `, ${rowsAdded} registration row(s) added` : ""}`);
  } finally {
    crawlInFlight = false;
    crawlsCompleted += 1;
  }
}

// Quick-tunnel services hand out a random hostname per session, so a tunnel
// origin that stops answering is gone for good: the next session is a new
// hostname. Measured 2026-10-02: 1,753 of 2,432 self-serve registrations were
// such hostnames, arriving 100-150 a day, which kept the submission door full
// while a 30-day release drained it far slower. Named services only - a
// tenant's own domain or a stable platform subdomain is never one of these.
export const EPHEMERAL_TUNNEL_SUFFIXES = [
  "lhr.life", "localhost.run", "trycloudflare.com", "loca.lt", "tunnelmole.net",
  "ngrok-free.app", "ngrok-free.dev", "ngrok.app", "ngrok.io", "ngrok.dev",
  "serveo.net", "serveousercontent.com", "pinggy.link", "pinggy.io",
];
export function isEphemeralTunnelOrigin(origin) {
  let host;
  try { host = new URL(origin).hostname.toLowerCase(); } catch { return false; }
  return EPHEMERAL_TUNNEL_SUFFIXES.some((sfx) => host.endsWith(`.${sfx}`));
}
// A gone tunnel hostname never comes back, so its slot is released after days,
// not a month, and a past settlement does not hold it: the seller, if still
// selling, is already on a new hostname.
const TUNNEL_RELEASE_AFTER_MS = daysKnob("INDEX_TUNNEL_RELEASE_AFTER_DAYS", 3);
// At most this share of the submission slots may be tunnel hostnames, so live
// tunnels cannot fill the door for sellers on stable hostnames.
const TUNNEL_SUBMISSION_SHARE = Number(process.env.INDEX_TUNNEL_SUBMISSION_SHARE || 0.25);
export function tunnelSubmissionCap(cap) { return Math.floor(cap * (TUNNEL_SUBMISSION_SHARE >= 0 && TUNNEL_SUBMISSION_SHARE <= 1 ? TUNNEL_SUBMISSION_SHARE : 0.25)); }

// How long an origin may go without a single successful crawl before its
// submission slot is released. 30 days is deliberately far past any outage a
// seller could be having: it is not a health signal, it is "this address has
// been gone for a month".
// A window in days from a variable: unset, zero, negative or not a number
// reads as the default (a zero window would release every live seller).
function daysKnob(name, dflt) {
  const d = Number(process.env[name]);
  return (Number.isFinite(d) && d > 0 ? d : dflt) * 86_400_000;
}
const RELEASE_AFTER_MS = daysKnob("INDEX_RELEASE_AFTER_DAYS", 30);
// A seller who has been paid through us keeps its slot three times as long
// (it is a real counterparty, and a month is inside a long migration), but
// not forever: the 20 oldest slots on 2026-11-03 were settled sellers dark
// past 30 days, and a slot held by a dead address serves nobody. The
// registration row, and its tenure, survive the release either way.
// Never shorter than the plain window: a settled seller is not released first.
const SETTLED_RELEASE_AFTER_MS = Math.max(RELEASE_AFTER_MS, daysKnob("INDEX_SETTLED_RELEASE_AFTER_DAYS", 90));

// The submission ceiling used to be a lifetime bucket: an origin entered and
// nothing ever took it out, so the front door filled once and stayed full, and
// a seller arriving later got "submission list is full" no matter how many of
// the origins ahead of them had gone dark. The rate caps on the register route
// (5/hour/IP, 30/hour global) already stop one actor consuming the door in a
// burst; what was missing is the door moving forward at all.
//
// Releasing a slot is NOT deleting a seller. The seller_registrations row -
// first_seen, last_routable_seen, last_settled_seen - is untouched, so the
// provenance saying they came to us through /sell outlives the listing, and a
// seller who comes back re-registers into a free slot.
//
// Decides from DURABLE state on purpose. The crawl cache never persists failed
// entries, so consecutive-failure counts reset on every redeploy and would
// have made this pass unable to ever fire in production. last_routable_seen is
// written to SQLite on the volume and advances only on a successful probe,
// which is exactly the question being asked.
//
// @param registrations  rows from getSellerRegistrations()
// @param isSubmitted    is this origin still holding a submission slot?
// @param hasSettled     has this origin ever settled a payment through us?
// @param settledMaxIdleMs  the idle window of a seller who has settled
// @param cycleOkFraction  share of THIS cycle's crawls that succeeded, or null
export function selectReleasableOrigins({
  registrations = [],
  isSubmitted = () => false,
  hasSettled = () => false,
  now = Date.now(),
  maxIdleMs = RELEASE_AFTER_MS,
  settledMaxIdleMs = SETTLED_RELEASE_AFTER_MS,
  tunnelMaxIdleMs = TUNNEL_RELEASE_AFTER_MS,
  cycleOkFraction = null,
  minCycleOkFraction = 0.5,
} = {}) {
  // OUTAGE GUARD. Every seller looks dead when the failure is ours - a blocked
  // egress IP, a DNS problem, a bad deploy - and a month of that would release
  // the entire list in one pass. If most of this cycle failed, release nothing
  // and let the next healthy cycle decide. Fails closed: an unknown fraction
  // releases nothing.
  if (cycleOkFraction === null || !(cycleOkFraction >= minCycleOkFraction)) return [];
  const out = [];
  for (const row of registrations) {
    const origin = row?.origin;
    if (typeof origin !== "string" || !origin) continue;
    if (!isSubmitted(origin)) continue;
    // A seller who has been PAID through us is a real counterparty: money is
    // a stronger claim on a slot than liveness, so it holds the slot through
    // the longer window before a dead address gives it back.
    const tunnel = isEphemeralTunnelOrigin(origin);
    const settled = !tunnel && !!(row.last_settled_seen || hasSettled(origin));
    // No successful probe ever recorded falls back to first_seen, so a row
    // that predates this column cannot be immortal.
    const lastOk = Number(row.last_routable_seen || row.first_seen || 0);
    if (!lastOk) continue;
    if (now - lastOk < (tunnel ? tunnelMaxIdleMs : settled ? settledMaxIdleMs : maxIdleMs)) continue;
    out.push(origin);
  }
  return out;
}

// Share of the origins visited this cycle that came back without an error.
// Read from the cache the crawl just wrote, so it measures THIS pass and not a
// warm-started memory of a healthier one. Returns null when nothing was
// visited, which the release pass treats as "do not release".
//
// This exists to answer ONE question - "is the failure ours?" - so only
// outcomes that could indicate our own breakage get a vote. A seller who has
// excluded us in robots.txt is neither a success nor evidence of an outage;
// they are a deliberate choice this module already refuses to file under our
// failure count, and counting them here would drag the fraction down and make
// the guard block releases that should proceed. They are left out of the
// denominator entirely rather than scored either way.
//
// (Such a seller still stops advancing last_routable_seen, so a submitted
// origin that blocks us does eventually give its slot back. That is the
// intended outcome and not an oversight: releasing it frees the slot AND
// stops us fetching them, which is what their robots.txt asked for.)
export function cycleOkFraction(visited = [], lookup = (o) => cache.get(o)) {
  const { ok, seen } = cycleOkCounts(visited, lookup);
  return seen ? ok / seen : null;
}
/** cycleOkFraction's votes: `seen` origins with a verdict, `ok` of them good. */
export function cycleOkCounts(visited = [], lookup = (o) => cache.get(o)) {
  let ok = 0, seen = 0;
  for (const origin of visited) {
    const entry = lookup(origin);
    if (!entry) continue;      // never reached (budgeted probe, abort) - not a vote
    if (entry.robotsBlocked) continue;  // their choice, not our outage
    seen++;
    // A held entry (our read did not complete) is not a read that worked.
    if (entryReadGood(entry)) ok++;
  }
  return { ok, seen };
}
/** Was this entry's last read a good one (a verdict, no error, not held)? */
function entryReadGood(entry) {
  return Boolean(entry) && !entry.robotsBlocked && !entry.error && !entry.readIncomplete;
}
// The rates a backed-off origin votes at (see runCrawl): of this cycle's reads
// of origins whose last read was good, the share that read good again and the
// share that ended on our side. Measured only over at least
// BACKED_OFF_VOTE_MIN_SAMPLE such reads, so a few origins a seller controls
// (good once, then failing in a way that reads as ours) cannot set the rate
// hundreds of backed-off origins vote at; a cycle with fewer keeps the last
// rate that was measured on enough reads.
const BACKED_OFF_VOTE_MIN_SAMPLE = CRAWL_OURS_MIN_SAMPLE;
let lastBackedOffVote = null;
function measureBackedOffVote(readAfterGood, oursByOrigin) {
  if (readAfterGood.length < BACKED_OFF_VOTE_MIN_SAMPLE) return lastBackedOffVote;
  let ok = 0, ours = 0;
  for (const o of readAfterGood) {
    if (entryReadGood(cache.get(o))) ok++;
    if (oursByOrigin.get(o)) ours++;
  }
  lastBackedOffVote = { ok: ok / readAfterGood.length, ours: ours / readAfterGood.length };
  return lastBackedOffVote;
}
export function __backedOffVoteForTest(readAfterGood, oursByOrigin, { reset = false } = {}) {
  if (reset) lastBackedOffVote = null;
  return measureBackedOffVote(readAfterGood, oursByOrigin);
}

// The release pass's health floor (see selectReleasableOrigins' outage guard).
const RELEASE_MIN_CYCLE_OK = 0.5;
let lastCycleSummary = null;
let lastReleaseAt = null;
function registeredOrigins() { return new Set(getSellerRegistrations().map((r) => r.origin)); }
/** Slot usage for the operator view: how full the submission list is, the
 *  tunnel share, and what the last crawl cycle's release pass did. */
export function submissionSlotStatus() {
  let tunnels = 0;
  for (const o of submittedSeeds) if (isEphemeralTunnelOrigin(o)) tunnels++;
  return { submitted: submittedSeeds.size, cap: submittedSeedsCap, tunnels, tunnelCap: tunnelSubmissionCap(submittedSeedsCap), lastReleaseAt, lastCycle: lastCycleSummary };
}

// Release submission slots held by origins that have been gone for a month.
// Called once per crawl cycle, after the observation pass has advanced
// last_routable_seen for everything that answered - so an origin released here
// definitively did not answer this cycle either.
function releaseDeadSubmissions(okFraction) {
  if (okFraction === null || !(okFraction >= RELEASE_MIN_CYCLE_OK)) return { released: 0, reason: `outage guard: cycle ok ${okFraction === null ? "unknown" : (okFraction * 100).toFixed(1) + "%"} below ${RELEASE_MIN_CYCLE_OK * 100}%` };
  let releasable;
  try {
    releasable = selectReleasableOrigins({
      registrations: getSellerRegistrations(),
      isSubmitted: (o) => submittedSeeds.has(o),
      hasSettled: (o) => originHasSettled(o),
      cycleOkFraction: okFraction,
      minCycleOkFraction: RELEASE_MIN_CYCLE_OK,
    });
  } catch (e) { return { released: 0, reason: `error: ${String(e?.message || e).slice(0, 120)}` }; }
  if (!releasable.length) return { released: 0, reason: "nothing past its idle window" };
  for (const origin of releasable) {
    submittedSeeds.delete(origin);
    noteDeleted(SUBMITTED_SEEDS_FILE, origin);
    // Stop crawling it too, otherwise the slot is free but the fetches are not.
    // Discovery may legitimately re-add it within the hour if a registry still
    // lists it - that is correct: it is then a discovered seller, not a
    // submission, and it no longer holds anyone's slot.
    discoveredSeeds.delete(origin);
    cache.delete(origin);
  }
  persistSubmittedSeeds();
  // Loud on purpose: this is the only path that removes a listing, so it must
  // never happen quietly. seller_registrations still holds every one of them.
  const tunnels = releasable.filter(isEphemeralTunnelOrigin).length;
  const settled = releasable.filter((o) => !isEphemeralTunnelOrigin(o) && originHasSettled(o)).length;
  console.log(`[x402-index] released ${releasable.length} submission slot(s) with no successful probe (${tunnels} quick-tunnel after ${Math.round(TUNNEL_RELEASE_AFTER_MS / 86400000)}d, ${settled} settled after ${Math.round(SETTLED_RELEASE_AFTER_MS / 86400000)}d, ${releasable.length - tunnels - settled} after ${Math.round(RELEASE_AFTER_MS / 86400000)}d): ${releasable.slice(0, 10).join(", ")}${releasable.length > 10 ? ", ..." : ""}`);
  lastReleaseAt = new Date().toISOString();
  return { released: releasable.length, reason: "released" };
}

// Post-cycle churn/conversion pass over ONLY self-serve-submitted origins
// (not the operator-curated DEFAULT_SEEDS or registry-discovered sellers -
// seller_registrations tracks /sell signups specifically). An origin whose
// crawl failed this cycle is skipped entirely: last_routable_seen simply
// stops advancing, which is the churn signal itself - stamping "now" on a
// failed probe would hide the very thing this table exists to show.
function recordSubmittedSellerObservations() {
  for (const origin of submittedSeeds) {
    const entry = cache.get(origin);
    if (!entry || entry.error || entry.readIncomplete) continue;
    recordSellerRegistrationSeen(origin, { settled: originHasSettled(origin) });
  }
}

/**
 * Boot the periodic crawler. Safe to call multiple times — subsequent calls are
 * no-ops. The first crawl runs immediately (non-blocking) so the page has data
 * as soon as the seeds finish responding.
 *
 * @param {Object} [opts]
 * @param {string} [opts.selfOrigin] our own public origin — used to skip self
 *   in registry discovery so we don't waste a crawl slot fetching our own
 *   manifest via the public endpoint.
 */
// ---------------------------------------------------------------------------
// Crawl-cache warm-start
// ---------------------------------------------------------------------------
// The header above used to claim the in-memory cache was "restart-tolerant by
// design; no persistence needed". It self-heals, which is not the same thing as
// being harmless: re-crawling ~2,200 origins takes many minutes, and for that
// whole window /marketplace, /api/index and the tool catalog render a PARTIAL
// ecosystem with no hint that they are still filling up. On a day with ten
// deploys that is most of the day. A visitor saw 569 sellers when the index
// held 2,169 — not a bug in the counting, just a cache that had barely started.
//
// Same fix, same reasoning, same document store as the leaderboard's own
// warm-start (see LEADERBOARD_SNAPSHOT_FILE): persist the crawl and load it at boot.
// Stale-but-complete beats empty-and-correct here — a seller reachable an hour
// ago is almost certainly still reachable, and the next crawl re-verifies it
// anyway.
export const INDEX_CACHE_FILE = process.env.INDEX_CACHE_FILE || "/data/x402-index-cache.json";
// NDJSON twin of the cache (2026-08-25): one seller per line, so the boot can
// parse it a few hundred lines per event-loop turn instead of one 48 MB
// JSON.parse that held the loop for 1.4-3 s (and the GC after it for more).
// The crawler's async persist writes THIS file; the legacy single-JSON path is
// kept for tests and as the fallback when no NDJSON exists yet.
export const INDEX_CACHE_NDJSON_FILE = process.env.INDEX_CACHE_NDJSON_FILE || INDEX_CACHE_FILE.replace(/\.json$/, "") + ".ndjson";
// True while the incremental warm-start is still filling the cache: readers
// that snapshot the index (server.js getIndexSnapshot, 30 s TTL) must not
// cache a half-loaded ecosystem for half a minute.
let warmStartInProgress = false;
export function indexWarmStartInProgress() { return warmStartInProgress; }

/** Is the index in a state where "we hold no row for that origin" is a FACT
 *  about the origin, or only a fact about this process?
 *
 *  There are three ways to hold no row for a seller who is perfectly well
 *  indexed, and until 2026-09-22 all three answered `404 seller not found in
 *  the index` - the same sentence as a genuine absence:
 *    - the incremental warm-start is still reading the NDJSON off the volume
 *      (~2 s after every boot, and every deploy is a fresh boot);
 *    - the volume carries no cache at all (first deploy of a new volume, an
 *      unreadable file), so the cache is empty until the first crawl lands -
 *      the first cycle is deferred 30 s and a full pass takes minutes;
 *    - the crawler is not running (src/crawl-switch.js: every boot that is not
 *      production, unless X402_INDEX_CRAWL=on; or X402_INDEX_CRAWL=off).
 *  The consumer is a seller's automated checker, which reads "not found" as
 *  "we are not listed" - the same misreading the paging fix of the same day was
 *  written for, one branch away in the same handler.
 *
 *  `state`: "ready" | "warm-start" | "first-crawl" | "disabled".
 *  `ready` is false for the two states where the answer will change on its own. */
export function indexReadiness() {
  return readinessOf({ warmStarting: warmStartInProgress, sellers: cache.size, crawlsCompleted, crawlerRunning: !!crawlerTimer });
}

/** The decision above, as a pure function, for the same reason src/index-paging.js
 *  exists: a CI boot is ALWAYS in one state (crawler off, cache empty), so every
 *  branch that matters here - the two that answer "ask again" - is unreachable
 *  from a booted test, and a guard that can only exercise the reachable branch
 *  is a certificate for the half that never broke. */
export function readinessOf({ warmStarting = false, sellers = 0, crawlsCompleted: crawls = 0, crawlerRunning = false } = {}) {
  if (warmStarting) return { ready: false, state: "warm-start", sellers, crawlsCompleted: crawls, retryAfterSeconds: 5 };
  if (sellers === 0 && crawls === 0) {
    // Nothing loaded and nothing crawled. Whether that resolves on its own is
    // the difference between "ask again" and "this server holds no index": with
    // the crawler running it is the deferred first cycle (30 s, minutes to
    // complete) and waiting fixes it; with the crawler off nothing will ever
    // arrive, so a caller must be told that rather than told to retry forever.
    return crawlerRunning
      ? { ready: false, state: "first-crawl", sellers: 0, crawlsCompleted: crawls, retryAfterSeconds: 60 }
      : { ready: true, state: "disabled", sellers: 0, crawlsCompleted: crawls, retryAfterSeconds: 0 };
  }
  return { ready: true, state: "ready", sellers, crawlsCompleted: crawls, retryAfterSeconds: 0 };
}

/** Best-effort persist of the crawl cache. No-op without a /data volume. */
// WHAT THE PERSISTED CACHE KEEPS, AND WHY IT IS SLIM (2026-08-25). The file
// had grown to 91.4 MB on prod: full seller manifests (a /.well-known/x402 doc
// can be 4 MB - registry-style sellers list thousands of resources) for ~2,200
// origins. Parsing it held the boot event loop for 3 s, and re-stringifying it
// after every crawl cycle held it for seconds more, on the request path.
// Nothing that reads a WARM-STARTED entry needs the full manifest: readers use
// name, description, homepage, capabilities.tools and the synthesized flag,
// and the crawler's 304 path reuses the previous doc only when its ETag cache
// (memory-only) says not-modified - after a reboot that cache is empty, so the
// first crawl re-fetches every manifest in full regardless. Tools keep their
// scalar fields with the description bounded; anything schema-shaped is dropped.
// `payment` carries payment.x402.primaryNetwork, which indexSnapshot publishes
// as the seller's `network`. It was NOT persisted, so every warm start dropped
// it and the next crawl re-persisted the slim copy - and /api/index has been
// publishing network:null for every seller since the slim-persist change.
// Found 2026-09-11 by the dataset snapshot's columnFill reading exactly 0.
const MANIFEST_PERSIST_KEYS = ["name", "description", "homepage", "version", "synthesized", "payTo", "network", "networks", "x402Version", "payment"];
const TOOL_BULKY_KEYS = ["inputSchema", "input", "example", "parameters", "requestBody", "responses", "schema", "outputSchema", "discovery"];
function slimManifestForPersist(m) {
  if (!m || typeof m !== "object") return null;
  const out = {};
  for (const k of MANIFEST_PERSIST_KEYS) {
    if (m[k] === undefined) continue;
    out[k] = k === "description" ? String(m[k]).slice(0, 300) : m[k];
  }
  if (m.capabilities && typeof m.capabilities === "object") {
    const tools = Number(m.capabilities.tools);
    if (Number.isFinite(tools)) out.capabilities = { tools };
  }
  out.slimmed = true;
  return out;
}
/** The manifest a crawled entry keeps in memory: the persisted keys, with the
 *  description as the seller wrote it (the dossier's listing check reads it
 *  whole on a fresh entry). */
function slimManifestForMemory(m) {
  // A document that parsed to a scalar is kept as it is (nothing to slim).
  if (!m || typeof m !== "object") return m;
  const out = slimManifestForPersist(m);
  if (out && m.description !== undefined) out.description = m.description;
  return out;
}
function slimToolForPersist(t) {
  if (!t || typeof t !== "object") return t;
  const out = { ...t };
  for (const k of TOOL_BULKY_KEYS) delete out[k];
  if (typeof out.description === "string" && out.description.length > 400) out.description = out.description.slice(0, 400);
  if (Array.isArray(out.tags) && out.tags.length > 8) out.tags = out.tags.slice(0, 8);
  return out;
}

/** An errored entry that still carries the catalogue an earlier good crawl
 *  produced. crawlSeller keeps that catalogue on a failure on purpose ("so a
 *  transient outage doesn't drop the seller from the Index"), so it must
 *  survive a restart too; an origin that never produced one has nothing to
 *  carry and is still left for the crawl to re-decide. */
export function heldLastGood(v) {
  return Boolean(v?.error) && Array.isArray(v.tools) && v.tools.length > 0;
}

/** The entries to persist: slim projections of every origin that holds a
 *  catalogue (an errored one keeps its error and history, so it warm-starts
 *  as the same unhealthy, unroutable listing it was before the restart). */
function persistedEntries() {
  const out = [];
  for (const [origin, v] of cache.entries()) {
    const e = persistedEntryOf(v);
    if (e) out.push([origin, e]);
  }
  return out;
}
// The background persist and pull walk every origin's tool array (about 200k
// tools in production), which held the event loop for a second at a time when
// done in one turn or in fixed counts of origins (one large catalogue outweighs
// fifty small ones). They yield on elapsed time instead: at most
// PERSIST_SLICE_MS of work per turn, whatever the origins weigh.
const PERSIST_SLICE_MS = 20;
let sliceYields = 0; // turns given up by the persist and pull slices, for the yield pin
/** Test hook: event-loop turns the persist and pull slices have given up. */
export function _persistSliceYieldsForTest() { return sliceYields; }
function sliceClock(ms = PERSIST_SLICE_MS) {
  let start = performance.now();
  return async () => {
    if (performance.now() - start < ms) return;
    sliceYields++;
    await new Promise((r) => setImmediate(r));
    start = performance.now();
  };
}
// head + lines.join(sep) + tail, written to `path` in pieces of about
// WRITE_PIECE_CHARS with an await between them: the one join of a 280 MB cache
// and its encoding held the loop 1.2-1.5 s per file here. A line longer than
// a piece (one seller's row can pass 80 MB) is cut too, never inside a
// surrogate pair, so the bytes are the ones the single write produced.
const WRITE_PIECE_CHARS = 4 * 1048576;
let writePieces = 0; // pieces written, for the step pin
/** Test hooks: pieces the cache writes have taken, and the writer itself. */
export function _cacheWritePiecesForTest() { return writePieces; }
export function _writeJoinedInPiecesForTest(...a) { return writeJoinedInPieces(...a); }
async function writeJoinedInPieces(path, head, lines, sep, tail) {
  const { open } = await import("node:fs/promises");
  const fh = await open(path, "w");
  try {
    const put = async (s) => {
      writePieces++;
      const b = Buffer.from(s, "utf8");
      for (let off = 0; off < b.length;) off += (await fh.write(b, off, b.length - off)).bytesWritten;
    };
    let buf = head;
    for (let i = 0; i < lines.length; i++) {
      let line = i ? sep + lines[i] : lines[i];
      while (buf.length + line.length > WRITE_PIECE_CHARS) {
        let cut = WRITE_PIECE_CHARS - buf.length;
        if (cut <= 0) { await put(buf); buf = ""; continue; }
        const c = line.charCodeAt(cut - 1);
        if (c >= 0xd800 && c <= 0xdbff) cut--; // keep a pair whole
        if (cut <= 0) { await put(buf); buf = ""; continue; }
        await put(buf + line.slice(0, cut));
        buf = "";
        line = line.slice(cut);
      }
      buf += line;
    }
    await put(buf + tail);
  } finally { await fh.close(); }
}
/** persistedEntries, projected across turns: the origins are taken in one
 *  pass (the same set and order the synchronous walk reads), then each is
 *  projected with a yield whenever a slice is spent. */
// An origin the persist does not rebuild: its row stands as written.
const KEPT_ROW = Symbol("kept-row");
// PERSIST_ONLY_CHANGED=off rebuilds every origin on each persist, as before
// (read on each persist).
const persistOnlyChanged = () => String(process.env.PERSIST_ONLY_CHANGED || "").trim().toLowerCase() !== "off";
function giveBackMarks(taken) {
  for (const o of taken.origins) persistDirty.origins.add(o);
  if (taken.all) persistDirty.all = true;
}
async function persistedEntriesSliced(rebuild = null) {
  const held = [...cache.entries()];
  const tick = sliceClock();
  const out = [];
  for (const [origin, v] of held) {
    if (rebuild && !rebuild(origin)) { out.push([origin, KEPT_ROW]); continue; }
    const e = await persistedEntryOfSliced(v, tick);
    if (e) out.push([origin, e]);
    await tick();
  }
  return out;
}

// ---- one large entry across turns ------------------------------------------
// One seller lists over a hundred thousand tools (a 35 MB row): projecting,
// serialising, hashing or parsing its entry in one call held the loop for
// 50-370 ms each. These do the same work in pieces with a clock check between
// them, and every result equals the one-call form exactly.
const SLICE_ARRAY_MIN = 2000; // arrays shorter than this are handled in one call
const SLICE_TEXT_MIN = 1_048_576; // texts shorter than this are parsed in one call
const SLICE_STEP = 256; // elements between clock checks
/** persistedEntryOf(v), with a long tool array projected across turns. */
async function persistedEntryOfSliced(v, tick) {
  const tools = v?.tools;
  if (!Array.isArray(tools) || tools.length < SLICE_ARRAY_MIN) return persistedEntryOf(v);
  if (v.error && !heldLastGood(v)) return null;
  const slim = new Array(tools.length);
  for (let i = 0; i < tools.length; i++) {
    if (i in tools) slim[i] = slimToolForPersist(tools[i]); // a hole stays a hole, as map leaves it
    if (i % SLICE_STEP === 0) await tick();
  }
  return persistedEntryOf(v, slim);
}
/** Pieces whose concatenation is JSON.stringify(value): a plain object's long
 *  arrays are serialised element by element across turns, the rest in one
 *  call. Each boundary falls between JSON tokens (never inside a string), so
 *  hashing the pieces in order hashes the joined text. */
async function jsonPieces(value, tick) {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.toJSON === "function") return [JSON.stringify(value)];
  const big = Object.keys(value).filter((k) => Array.isArray(value[k]) && value[k].length >= SLICE_ARRAY_MIN && typeof value[k].toJSON !== "function");
  if (!big.length) return [JSON.stringify(value)];
  // Each long array is stood in for by a marker string no seller text can hold
  // (checked: it must appear exactly once), and the arrays are spliced back.
  const marks = big.map(() => `\u0000slice:${randomUUID()}`);
  const skeleton = { ...value };
  big.forEach((k, i) => { skeleton[k] = marks[i]; });
  const text = JSON.stringify(skeleton);
  const pieces = [];
  let from = 0;
  for (let b = 0; b < big.length; b++) {
    const quoted = JSON.stringify(marks[b]);
    const at = text.indexOf(quoted, from);
    if (at < 0 || text.indexOf(quoted, at + quoted.length) >= 0) return [JSON.stringify(value)];
    pieces.push(text.slice(from, at), "[");
    const arr = value[big[b]];
    for (let i = 0; i < arr.length; i++) {
      const el = arr[i];
      if (el && typeof el === "object" && typeof el.toJSON === "function") return [JSON.stringify(value)];
      if (i) pieces.push(",");
      // undefined, a function or a symbol inside an array serialises as null.
      pieces.push(JSON.stringify(el) ?? "null");
      if (i % SLICE_STEP === 0) await tick();
    }
    pieces.push("]");
    from = at + quoted.length;
  }
  pieces.push(text.slice(from));
  return pieces;
}
/** The persisted line `JSON.stringify([origin, entry])` as pieces. */
async function linePieces(origin, entry, tick) {
  const body = await jsonPieces(entry, tick);
  return [`[${JSON.stringify(origin)},`, ...body, "]"];
}
/** lineHash of the joined pieces, fed piece by piece across turns. */
async function hashPieces(pieces, tick) {
  const h = createHash("sha1");
  for (let i = 0; i < pieces.length; i++) {
    h.update(pieces[i]);
    if (i % SLICE_STEP === 0) await tick();
  }
  return h.digest("base64");
}
/** persistedHashOf(origin, v) across turns. */
async function persistedHashSliced(origin, v, tick) {
  const e = await persistedEntryOfSliced(v, tick);
  return e ? hashPieces(await linePieces(origin, e, tick), tick) : null;
}

// JSON text scanning for parseJsonSliced: each returns the index just past
// what it read, or -1 when the text is not what it expects.
const isJsonWs = (c) => c === 32 || c === 10 || c === 13 || c === 9;
function skipJsonWs(s, i) { while (i < s.length && isJsonWs(s.charCodeAt(i))) i++; return i; }
function jsonStringEnd(s, i) {
  for (let j = i + 1; ;) {
    const q = s.indexOf("\"", j);
    if (q < 0) return -1;
    let n = 0;
    for (let b = q - 1; b > i && s.charCodeAt(b) === 92; b--) n++;
    if (n % 2 === 0) return q + 1;
    j = q + 1;
  }
}
function jsonValueEnd(s, i) {
  const c = s.charCodeAt(i);
  if (c === 34) return jsonStringEnd(s, i);
  if (c === 123 || c === 91) {
    let depth = 0;
    for (let j = i; j < s.length;) {
      const d = s.charCodeAt(j);
      if (d === 34) { j = jsonStringEnd(s, j); if (j < 0) return -1; continue; }
      if (d === 123 || d === 91) depth++;
      else if ((d === 125 || d === 93) && --depth === 0) return j + 1;
      j++;
    }
    return -1;
  }
  let j = i;
  while (j < s.length) { const d = s.charCodeAt(j); if (d === 44 || d === 125 || d === 93 || isJsonWs(d)) break; j++; }
  return j > i ? j : -1;
}
/** JSON.parse(text), with the elements of a large object's top-level arrays
 *  parsed a few at a time across turns. The object around them is parsed
 *  with each such array emptied, and the arrays are put back under their
 *  keys. Any text this does not read as one object with unique keys is
 *  handed to JSON.parse whole, so a malformed text throws as it always did. */
async function parseJsonSliced(text, tick) {
  if (typeof text !== "string" || text.length < SLICE_TEXT_MIN) return JSON.parse(text);
  const whole = () => JSON.parse(text);
  let i = skipJsonWs(text, 0);
  if (text.charCodeAt(i) !== 123) return whole();
  const skeleton = [];
  const arrays = [];
  const keys = new Set();
  let from = 0;
  i = skipJsonWs(text, i + 1);
  if (text.charCodeAt(i) !== 125) {
    for (;;) {
      if (text.charCodeAt(i) !== 34) return whole();
      const keyEnd = jsonStringEnd(text, i);
      if (keyEnd < 0) return whole();
      const key = JSON.parse(text.slice(i, keyEnd));
      if (keys.has(key)) return whole();
      keys.add(key);
      i = skipJsonWs(text, keyEnd);
      if (text.charCodeAt(i) !== 58) return whole();
      i = skipJsonWs(text, i + 1);
      let end;
      if (text.charCodeAt(i) === 91) {
        const items = [];
        let j = skipJsonWs(text, i + 1);
        if (text.charCodeAt(j) === 93) end = j + 1;
        else {
          for (let n = 0; ; n++) {
            const e = jsonValueEnd(text, j);
            if (e < 0) return whole();
            items.push(JSON.parse(text.slice(j, e)));
            j = skipJsonWs(text, e);
            if (n % SLICE_STEP === 0) await tick();
            if (text.charCodeAt(j) === 44) { j = skipJsonWs(text, j + 1); continue; }
            if (text.charCodeAt(j) === 93) { end = j + 1; break; }
            return whole();
          }
        }
        skeleton.push(text.slice(from, i), "[]");
        arrays.push([key, items]);
        from = end;
      } else {
        end = jsonValueEnd(text, i);
        if (end < 0) return whole();
      }
      i = skipJsonWs(text, end);
      if (text.charCodeAt(i) === 44) { i = skipJsonWs(text, i + 1); continue; }
      if (text.charCodeAt(i) === 125) break;
      return whole();
    }
  }
  if (skipJsonWs(text, i + 1) !== text.length) return whole();
  skeleton.push(text.slice(from));
  const out = JSON.parse(skeleton.join(""));
  for (const [key, items] of arrays) out[key] = items;
  return out;
}

// The keys persistedEntryOf writes only when set.
const ROW_OPTIONAL_KEYS = ["fallbackErrors", "redirectedTo", "updatedAt", "toolsTotal", "toolsCapped"];
function persistedEntryOf(v, slimTools = null) {
  {
    // A failure with nothing to show is not re-seeded; the crawl re-decides.
    // A failure that still holds its last good catalogue is. Dropping those
    // made one failed crawl before a restart delete the listing outright,
    // and the per-operator crawl cap can take hours to bring it back
    // (2026-10-02: five path sellers on one shared host vanished this way).
    if (v?.error && !heldLastGood(v)) return null;
    return ({
      manifest: slimManifestForPersist(v.manifest),
      tools: slimTools ?? (Array.isArray(v.tools) ? v.tools.map(slimToolForPersist) : []),
      fetchedAt: v.fetchedAt ?? null,
      error: v.error ? String(v.error).slice(0, 300) : null,
      ...(v.error && Array.isArray(v.fallbackErrors) && v.fallbackErrors.length ? { fallbackErrors: v.fallbackErrors.slice(0, 5) } : {}),
      source: v.source ?? null,
      // Same class as `payment` above: published by /api/index, never
      // persisted, so it read null for every warm-started origin.
      discoveryPath: v.discoveryPath ?? null,
      history: Array.isArray(v.history) ? v.history.slice(-10) : [],
      paywall: v.paywall ?? null,
      ...(v.redirectedTo ? { redirectedTo: v.redirectedTo } : {}),
      // Stamped by a change made outside a crawl (a re-price): with fetchedAt
      // it is the entry's revision, what the pull and the upsert compare.
      ...(Number(v.updatedAt) > 0 ? { updatedAt: Number(v.updatedAt) } : {}),
      // A capped entry's listing count (src/seller-tool-cap.js), so a stored
      // copy is not cut again and keeps the count its listing held.
      ...(v.toolsCapped === true && Number(v.toolsTotal) > 0 ? { toolsTotal: Number(v.toolsTotal), toolsCapped: true } : {}),
    });
  }
}
/** After a stored copy is folded into the cache: when the row held more tools
 *  than the cap keeps, the copy the cache holds is a new revision (the cap is a
 *  change made outside a crawl), so this container's next save replaces the
 *  row with it and the other container pulls it. True then; the caller holds
 *  no row hash for the origin, so the save writes it. */
function noteCapOnFold(origin, body) {
  const held = cache.get(origin);
  if (!held || held.toolsCapped !== true || !Array.isArray(body?.tools) || body.tools.length <= (Array.isArray(held.tools) ? held.tools.length : 0)) return false;
  cache.set(origin, { ...held, updatedAt: nextRev(held) });
  return true;
}

/** One origin's row, written now: a re-read a seller asked for reaches the
 *  other container on its next pull instead of waiting for this one's crawl
 *  cycle. Same newer-wins rule as the full persist; never deletes. */
export async function persistOriginToStateDb(origin) {
  if (!stateDbEnabled()) return false;
  const entry = persistedEntryOf(cache.get(origin));
  if (!entry) return false;
  // This write carries the current stamp (a later stamp-only store marks again).
  stampDirty.delete(origin);
  try {
    let h;
    if (isParted(entry)) {
      // A large entry: hashed in pieces across turns (the same line hash), and
      // stored as a header and its parts (src/index-parts.js).
      const tick = sliceClock();
      h = await hashPieces(await linePieces(origin, entry, tick), tick);
      await writePartedOrigin(origin, entry, h, tick);
    } else {
      const line = JSON.stringify([origin, entry]);
      h = lineHash(line);
      await stateQuery(
        `INSERT INTO ${recordsTable()} AS r (collection, id, body) VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()
         WHERE ${NEWER_OR_SAME_SQL("r.body", "EXCLUDED.body")}`,
        [INDEX_RECORDS, origin, bodyWithHash(JSON.stringify(entry), h)],
      );
    }
    pgOriginHashes.set(origin, h);
    pgRowHashes.set(origin, h);
    return true;
  } catch (e) {
    console.warn(`[x402-index] state database write for one origin failed: ${String(e?.message || e).slice(0, 120)}`);
    // The stamp it would have carried is written by the next persist.
    if (cache.has(origin)) stampDirty.add(origin);
    return false;
  }
}

/** Async persist for the crawler's own cycle. Each origin is stringified ONCE,
 *  in time slices with an event-loop turn between them, and both files are built
 *  from those lines: the whole-cache stringify, a second stringify per origin
 *  to size the log line and a third for the NDJSON lines used to run as one
 *  synchronous block (~220 ms for 52 MB locally, seconds on the production
 *  container). Overlapping cycles never write twice. */
let persistInFlight = false;
let marksHeld = false;
/** Whether a crawl cycle's persist is running now (the decide export waits it out). */
export function indexPersistRunning() { return persistInFlight; }
// The synthetic row hash of a stamped row: the hash of the row it stamped and
// the new stamp, marked with a leading "!" so it orders below every line hash
// (base64) at one revision. A full write of the same revision always wins
// over a stamp, in the upsert and in the pull alike.
const stampHashOf = (was, fetchedAt) => `!${lineHash(`${was}\n${fetchedAt}`)}`;
/** The stamp-only stores to write, taken in one synchronous pass: an origin
 *  this persist rebuilds anyway is left to it; one whose stored row this
 *  container does not know (no row hash) is rebuilt instead (added to
 *  `taken`, so a failed save gives the mark back as a rebuild). */
function takeIndexStamps(taken) {
  const out = [];
  for (const o of stampDirty) {
    if (taken.all || taken.origins.has(o)) continue;
    const e = cache.get(o);
    if (!e) continue;
    const was = pgRowHashes.get(o);
    const f = Number(e.fetchedAt);
    if (typeof was !== "string" || !was || !pgOriginHashes.has(o) || !Number.isFinite(f)) { taken.origins.add(o); stampStats.escalated++; continue; }
    out.push({ id: o, f, rev: entryRev(e), was, h: stampHashOf(was, f) });
  }
  stampDirty.clear();
  return out;
}
// Stamps per statement: each is about 150 bytes of parameters.
const STAMP_ROWS_PER_STATEMENT = 500;
/** Write each taken stamp onto its stored row: fetchedAt and the row hash,
 *  only where the row still holds the copy this container last wrote or read
 *  (its row hash) at a revision no newer than the stamp's. An origin whose row
 *  holds anything else is written in full at once (the newer-wins rule decides
 *  there), or marked for the next persist when that write fails; a statement
 *  that fails gives its stamps back. */
async function writeIndexStamps(stamps) {
  for (let i = 0; i < stamps.length; i += STAMP_ROWS_PER_STATEMENT) {
    const batch = stamps.slice(i, i + STAMP_ROWS_PER_STATEMENT);
    const param = JSON.stringify(batch.map(({ id, f, rev, was, h }) => ({ id, f, rev, was, h })));
    let applied;
    try {
      const r = await stateQuery(
        `UPDATE ${recordsTable()} AS r SET body = jsonb_set(jsonb_set(r.body, '{fetchedAt}', to_jsonb(s.f)), '{${ROW_HASH_KEY}}', to_jsonb(s.h)), updated_at = now()
         FROM jsonb_to_recordset($2::jsonb) AS s(id text, f numeric, rev numeric, was text, h text)
         WHERE r.collection = $1 AND r.id = s.id AND r.body->>'${ROW_HASH_KEY}' = s.was AND ${REV_SQL("r.body")} <= s.rev
         RETURNING r.id`,
        [INDEX_RECORDS, param],
      );
      applied = new Set(r.rows.map((x) => x.id));
    } catch (e) {
      console.warn(`[x402-index] state database stamp write failed, retried on the next save: ${String(e?.message || e).slice(0, 120)}`);
      for (const st of stamps.slice(i)) stampDirty.add(st.id);
      return false;
    }
    stampStats.bytes += param.length;
    for (const st of batch) {
      if (applied.has(st.id)) {
        // The row holds this copy under the stamp's hash; the line hash of
        // the copy held is not known without serializing it.
        pgRowHashes.set(st.id, st.h);
        pgOriginHashes.set(st.id, null);
        stampStats.written++;
      } else if (cache.has(st.id)) {
        // The row holds another copy: this one is written in full now, under
        // the newer-wins rule (rare: another writer, or a row changed by hand).
        stampStats.refused++;
        if (!(await persistOriginToStateDb(st.id))) markIndexDirty(st.id);
      }
    }
    await new Promise((r) => setImmediate(r));
  }
  return true;
}
// How long a persist waits for a running decide export to end before it
// goes on beside it (src/heavy-turns.js).
const PERSIST_HEAVY_WAIT_MS = 5 * 60_000;
export async function persistIndexCacheAsync(file = INDEX_CACHE_FILE) {
  if (persistInFlight) return false;
  persistInFlight = true;
  let releaseHeavy = null;
  try {
    // The decide export allocates across the whole index too: the persist
    // waits for one that is running (bounded), and holds its own mark while
    // it runs, so the export does not start beside it.
    releaseHeavy = await acquireHeavy("index-persist", PERSIST_HEAVY_WAIT_MS, { goOn: true });
    // The other container's removals and newer entries first (no-op without a database).
    await pullIndexChanges();
    if (cache.size === 0) return false;
    const ndFile = file === INDEX_CACHE_FILE ? INDEX_CACHE_NDJSON_FILE : file.replace(/\.json$/, "") + ".ndjson";
    // With the state database and no file to write through, only the origins
    // marked since their row was written are rebuilt (persistDirty); every
    // other origin keeps the row it has, under the hash it was written with.
    // The files need every line, so a persist that writes them rebuilds all.
    const onlyChanged = stateDbEnabled() && !existsSync(dirname(ndFile)) && persistOnlyChanged();
    const taken = { origins: persistDirty.origins, all: persistDirty.all };
    if (onlyChanged) { persistDirty.origins = new Set(); persistDirty.all = false; bootAllPending = false; }
    // The stamp-only stores since the last persist: each is written as a
    // stamp, or rebuilt in full when this container does not know the row
    // it would stamp. A persist that rebuilds every origin writes them all.
    const stamps = onlyChanged ? takeIndexStamps(taken) : (stampDirty.clear(), []);
    const rebuild = (origin) => !onlyChanged || taken.all || taken.origins.has(origin) || !pgOriginHashes.has(origin);
    // Until the save has said which rows it recorded, the marks taken are
    // given back on any way out (finally below).
    marksHeld = onlyChanged ? taken : false;
    const entries = await persistedEntriesSliced(rebuild);
    if (!entries.length) { for (const st of stamps) stampDirty.add(st.id); return false; }
    const savedAt = Date.now();
    const t0 = performance.now();
    const lines = new Array(entries.length);
    // A large entry is serialised and hashed in pieces (its hash is kept for
    // the database step); the rest are one call each. An origin not rebuilt
    // carries the hash of the row it has and no line.
    const hashes = new Array(entries.length);
    const tick = sliceClock();
    let built = 0, bytes = 0;
    for (let i = 0; i < entries.length; i++) {
      const [origin, e] = entries[i];
      if (e === KEPT_ROW) { hashes[i] = pgOriginHashes.get(origin); lines[i] = null; continue; }
      if (Array.isArray(e?.tools) && e.tools.length >= SLICE_ARRAY_MIN) {
        const pieces = await linePieces(origin, e, tick);
        hashes[i] = await hashPieces(pieces, tick);
        lines[i] = pieces.join("");
      } else lines[i] = JSON.stringify(entries[i]);
      built++; bytes += lines[i].length + 1;
      await tick();
    }
    const ms = Math.round(performance.now() - t0);
    stampStats.lastRebuiltBytes = bytes;
    // Always say how big it is, and which origins carry it: the file was 91 MB
    // before the slim projection and 48 MB after, and what remains is tool
    // arrays. Naming the five largest origins each cycle is how the next cut
    // gets sized from data instead of a guess.
    const top = entries.map(([o], i) => [o, lines[i] ? lines[i].length : 0]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 5);
    console.log(`[x402-index] persisted ${(bytes / 1_048_576).toFixed(1)} MB for ${built} of ${entries.length} origins (${onlyChanged ? "changed only" : "all"}) in ${ms}ms; largest: ` +
      top.map(([o, n]) => `${o} ${(n / 1024).toFixed(0)}KB/${(cache.get(o)?.tools || []).length} tools`).join(", "));
    const { rename } = await import("node:fs/promises");
    // NDJSON for the incremental loader: header line, then one [origin, entry]
    // per line. Written to a temp path and renamed so a crash mid-write can
    // never leave a half file for the next boot to read.
    const header = JSON.stringify({ savedAt, format: "ndjson-v1", origins: entries.length });
    const writeFiles = async () => {
      await writeJoinedInPieces(`${ndFile}.tmp`, header + "\n", lines, "\n", "\n");
      await rename(`${ndFile}.tmp`, ndFile);
      // The legacy single-JSON file stays current too, for the sync loader and
      // for anything that copies it (backups exclude cache files anyway). Built
      // from the same lines: byte-identical to JSON.stringify({ savedAt, entries }).
      await writeJoinedInPieces(file, `{"savedAt":${savedAt},"entries":[`, lines, ",", "]}");
    };
    if (stateDbEnabled()) {
      // The state database holds the cache (one row per origin); the files are
      // written through while their directory exists, so a rollback to the
      // build that reads files alone warm-starts from a current one. A file
      // error is logged, never the verdict.
      const stored = await persistIndexCacheToStateDb(entries, lines, hashes);
      if (stamps.length) {
        if (stored) await writeIndexStamps(stamps);
        else for (const st of stamps) stampDirty.add(st.id);
      }
      // A save that failed gives back every mark it took (an origin whose row
      // it was to delete is in no entry, so only the taken set names it); a
      // save that finished keeps marked each rebuilt origin whose row it did
      // not record (a parted save that failed).
      if (onlyChanged) {
        marksHeld = false;
        if (!stored) giveBackMarks(taken);
        for (let i = 0; i < entries.length; i++) if (lines[i] !== null && pgOriginHashes.get(entries[i][0]) !== hashes[i]) persistDirty.origins.add(entries[i][0]);
      }
      if (existsSync(dirname(ndFile))) await writeFiles().catch((e) => console.warn(`[x402-index] cache write-through failed: ${String(e?.message || e).slice(0, 120)}`));
      return stored;
    }
    await writeFiles();
    return true;
  } catch { return false; }
  finally {
    if (marksHeld) { giveBackMarks(marksHeld); marksHeld = false; }
    releaseHeavy?.();
    persistInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// The crawl cache in the state database (STATE_DATABASE_URL set)
// ---------------------------------------------------------------------------
// One row per seller origin in the generic `records` table (collection
// "x402-index", id = origin, body = the slim entry the files hold), so a boot
// pages the warm start a few hundred rows per event-loop turn exactly as the
// NDJSON reader does, and a crawl cycle writes the rows whose entry changed
// and deletes the rows of origins the cache no longer holds. The file is
// imported once (the NDJSON twin, or the legacy JSON when only that exists);
// after that the rows are what a boot reads.
// A seller with more than PART_TOOLS tools (src/index-parts.js) is a header
// row under its origin plus content-addressed part rows in PARTS_COLLECTION;
// a reader assembles them (writePartedOrigin, assembleStoredEntry below), and
// the maps and rules here read the header as they read a whole row.
const INDEX_RECORDS = "x402-index";
const INDEX_IMPORT_NAME = INDEX_CACHE_NDJSON_FILE.split("/").pop();
// Rows per statement and bytes per statement: an origin's entry can run to
// hundreds of KB (tool arrays), so batches are cut by size as well as count.
const PG_ROWS_PER_BATCH = 40;
const PG_BYTES_PER_BATCH = 1_048_576;
// A body this large travels alone, as a plain jsonb parameter. Inside a jsonb[]
// the driver escapes every quote of every element into an array literal in one
// synchronous pass: measured 0.85-1.2 s for one 82 MB entry, against 80 ms for
// the same text as a scalar, and the stored row is the same either way.
const PG_SINGLE_ROW_BYTES = 1_048_576;
// origin -> hash of the line `[origin, entry]` last written or read for the
// copy held (null: held, hash unknown): the whole entry's hash whether it was
// stored as one row or as a header and parts. The hash lets an unchanged
// origin skip its write; the key set is what a persist deletes against.
const pgOriginHashes = new Map();
// origin -> the ROW_HASH_KEY of the copy held, as it was last stored or
// folded (null: a row without one); a seller in parts carries it on its
// header row. Not pgOriginHashes: a copy read back from jsonb hashes
// differently (jsonb reorders keys), so a container that read a row compares
// the hash its writer stored, never one it recomputes.
const pgRowHashes = new Map();
const lineHash = (line) => createHash("sha1").update(line).digest("base64");
const recordsTable = () => `${stateDbSchema()}.records`;
// An entry's fetchedAt as a number in SQL, 0 when absent or not numeric.
const FETCHED_AT_SQL = (col) => `(CASE WHEN (${col}->>'fetchedAt') ~ '^[0-9]+(\\.[0-9]+)?$' THEN (${col}->>'fetchedAt')::numeric ELSE 0 END)`;
const UPDATED_AT_SQL = (col) => `(CASE WHEN (${col}->>'updatedAt') ~ '^[0-9]+(\\.[0-9]+)?$' THEN (${col}->>'updatedAt')::numeric ELSE 0 END)`;
// The revision in SQL (entryRev): newer wins on the later of the two stamps.
const REV_SQL = (col) => `GREATEST(${FETCHED_AT_SQL(col)}, ${UPDATED_AT_SQL(col)})`;
// Each row written carries ROW_HASH_KEY: the lineHash of `[origin, entry]`
// its writer computed (pgRowHashes keeps it per origin). Two copies are ordered by
// (revision, hash), in the upsert and in the pull alike, so two containers
// holding different content at one revision (one stamp, or clocks skewed onto
// one) converge on the same copy whichever writes last. A row with no hash
// (written before rows carried one) orders below any hashed copy of its
// revision. Byte order ("C"), as JavaScript compares the base64 text.
const ROW_HASH_KEY = "contentHash";
const ROW_HASH_SQL = (col) => `COALESCE(${col}->>'${ROW_HASH_KEY}', '') COLLATE "C"`;
const NEWER_OR_SAME_SQL = (stored, incoming) => `(${REV_SQL(stored)}, ${ROW_HASH_SQL(stored)}) <= (${REV_SQL(incoming)}, ${ROW_HASH_SQL(incoming)})`;
/** The stored body: the entry's JSON text with its line hash as the last key. */
const bodyWithHash = (entryText, hash) => (hash && entryText.endsWith("}") && entryText !== "{}" ? `${entryText.slice(0, -1)},${JSON.stringify(ROW_HASH_KEY)}:${JSON.stringify(hash)}}` : entryText);
/** Order two copies by (revision, hash): negative when a is older. */
const compareCopies = (aRev, aHash, bRev, bHash) => {
  if (aRev !== bRev) return aRev < bRev ? -1 : 1;
  const x = typeof aHash === "string" ? aHash : "", y = typeof bHash === "string" ? bHash : "";
  return x === y ? 0 : x < y ? -1 : 1;
};

// ---- two containers, one index (2026-10-15) --------------------------------
// Each container holds the whole index in memory. A seller registered, or an
// origin crawled, on the other container reaches this one only through the
// table, so every container pulls the rows changed since its last pull (every
// INDEX_PULL_MS and before each save). A pulled entry replaces the one held
// only when it was fetched at least as recently; a removed origin is never
// folded back. The removal list is re-read first, so an origin the operator
// removed on the other container leaves this one before it could be saved.
const INDEX_PULL_MS = Number(process.env.INDEX_PULL_MS) || 30_000;
const entryFetchedAt = (e) => { const n = Number(e?.fetchedAt); return Number.isFinite(n) ? n : 0; };
/** An entry's revision: the later of its crawl stamp and its last change made
 *  outside a crawl. What decides which of two copies is newer. */
export const entryRev = (e) => { const u = Number(e?.updatedAt); return Math.max(entryFetchedAt(e), Number.isFinite(u) ? u : 0); };
/** The next revision for an entry changed outside a crawl. */
const nextRev = (e, now = Date.now()) => Math.max(now, entryRev(e) + 1);
/** The persisted hash of an origin's entry as a save would write it. */
const persistedHashOf = (origin, v) => { const e = persistedEntryOf(v); return e ? lineHash(JSON.stringify([origin, e])) : null; };
// The pull's cursor is (stamp, id), not the stamp alone: one save writes up
// to PG_ROWS_PER_BATCH rows in one statement, and they share its timestamp, so
// a page that ended inside such a batch and resumed at `updated_at > stamp`
// skipped the rest of the batch.
let pullWatermark = null;
let pullWatermarkId = "";
let pullInFlight = null;
export async function pullIndexChanges({ pageSize = 1000, maxPages = 20 } = {}) {
  if (!stateDbEnabled()) return 0;
  if (pullInFlight) return pullInFlight;
  pullInFlight = (async () => {
    await reloadRemovedOrigins();
    // Successions, gone marks, submitted seeds and removals another container
    // changed, folded in before the index rows.
    await refreshIndexSideStores();
    let folded = 0;
    if (pullWatermark == null) {
      // The first pull starts from the database's clock a little before now:
      // the warm start already read everything older.
      const r = await stateQuery("SELECT (now() - interval '10 minutes')::text AS t");
      pullWatermark = r.rows[0].t;
      pullWatermarkId = "";
    }
    const tick = sliceClock();
    // A row's revision without its body: the same values the parsed body
    // would give entryRev (jsonb renders a field alone as it does in place).
    const rowRev = (row) => entryRev({ fetchedAt: row.f, updatedAt: row.u });
    // Whether a copy at (rev, hash) orders after the one held for this
    // origin. Only a tie on revision reads the hashes: the held copy's is the
    // one stored with it (every row this container wrote, folded or warm
    // started is held at the row's own hash, so it is never read back), and
    // is computed only for a copy that was never stored.
    const newerThanHeld = async (id, rev, hash) => {
      const held = cache.get(id);
      if (!held) return true;
      const heldRev = entryRev(held);
      if (rev !== heldRev) return rev > heldRev;
      if (typeof hash !== "string" || !hash) return false;
      const heldHash = pgRowHashes.has(id) ? pgRowHashes.get(id) : await persistedHashSliced(id, held, tick);
      return compareCopies(rev, hash, heldRev, heldHash) > 0;
    };
    // A row is read whole only when it orders after the copy held, which no
    // row this container wrote itself does.
    const wanted = (row) => typeof row.id === "string" && !isRemovedOrigin(row.id) && newerThanHeld(row.id, rowRev(row), row.h);
    for (let page = 0; page < maxPages; page++) {
      const r = await stateQuery(
        // The stamp travels as text: a JS Date drops the microseconds, and the
        // last row of every pull would then be read again forever.
        `SELECT id, updated_at::text AS stamp, body->'fetchedAt' AS f, body->'updatedAt' AS u, body->>'${ROW_HASH_KEY}' AS h, pg_column_size(body) AS sz FROM ${recordsTable()} WHERE collection = $1 AND (updated_at, id) > ($2::timestamptz, $3::text) ORDER BY updated_at, id LIMIT $4`,
        [INDEX_RECORDS, pullWatermark, pullWatermarkId, pageSize],
      );
      const want = [];
      for (const row of r.rows) if (await wanted(row)) want.push(row);
      const bodies = await indexRowTexts(want);
      for (const row of r.rows) {
        const { id, stamp } = row;
        // Each folded row is projected, stringified and hashed: a page of
        // large catalogues is seconds of work, so it is spread over turns.
        // The cache is read per row below, after any yield.
        await tick();
        pullWatermark = stamp;
        pullWatermarkId = String(id);
        if (!(await wanted(row))) continue;
        let text = bodies.get(id);
        if (text === undefined) text = (await indexRowTexts([row])).get(id);
        // As the database holds it now: a row changed since the page was read
        // is at least as new, and one deleted since is not folded back.
        let body = text == null ? null : await parseJsonSliced(text, tick);
        if (!body || typeof body !== "object" || isRemovedOrigin(id)) continue;
        // A header names its parts: the entry is the two assembled, or the
        // copy held stays when no consistent set of parts could be read.
        if (isPartedHeader(body)) body = await assembleStoredEntry(id, body, tick);
        if (!body || typeof body !== "object") continue;
        const bodyHash = body[ROW_HASH_KEY];
        delete body[ROW_HASH_KEY];
        if (!(await newerThanHeld(id, entryRev(body), bodyHash))) continue;
        const held = cache.get(id);
        const next = held ? { ...held, ...body } : { ...body, warmStarted: true };
        // The row is the whole persisted copy: a key it leaves out is not
        // kept from the held one, so both containers hold the same content.
        for (const k of ROW_OPTIONAL_KEYS) if (!(k in body)) delete next[k];
        cache.set(id, next);
        // The row holds this copy's stamp already: nothing to write back.
        stampDirty.delete(id);
        // Held as stored (the copy the cache keeps, cleaned), so this
        // container's next save does not write it back; a row the cap cut
        // on the way in is held as changed, so the save writes the capped copy.
        pgOriginHashes.set(id, noteCapOnFold(id, body) ? null : await persistedHashSliced(id, cache.get(id) ?? next, tick));
        pgRowHashes.set(id, typeof bodyHash === "string" ? bodyHash : null);
        await prewarmContractsSliced(id, tick);
        if (!held) discoveredSeeds.add(id);
        folded++;
      }
      if (r.rows.length < pageSize) break;
      await new Promise((res) => setImmediate(res));
    }
    if (folded) console.log(`[x402-index] pulled ${folded} origin change(s) another container wrote`);
    return folded;
  })().catch((e) => { console.warn(`[x402-index] pull from the state database failed: ${String(e?.message || e).slice(0, 120)}`); return 0; })
    .finally(() => { pullInFlight = null; });
  return pullInFlight;
}
/** The stored bodies of these origins as JSON text (id -> text, null when the
 *  row is gone), read a few rows per statement. As text, a body is parsed by
 *  parseJsonSliced across turns instead of by the driver in one call (a
 *  35 MB row held the loop for over 300 ms that way). */
const PULL_BODIES_PER_QUERY = 50;
// A row stored larger than this (pg_column_size, after compression) is read
// in ranges of PULL_PART_BYTES UTF-8 bytes, each a string on its own: the
// driver turning one 35 MB field into a string was a single 80 ms call.
const PULL_CHUNKED_ROW_BYTES = 262_144;
const PULL_PART_BYTES = 1_048_576;
// Text bytes one statement of whole rows may return. A row's stored size is
// compressed: index rows measured 18-22x smaller stored than as text, and a
// repetitive catalogue 77x, so 50 rows under the chunked threshold could be
// tens of MB in one result. The stored size times PULL_TEXT_PER_STORED_BYTE
// only plans a statement; the statement itself measures each rendered text
// and returns it only while its running total is within the budget (the
// first row always, when under PULL_CHUNKED_ROW_BYTES). A row it holds back
// goes to the next statement with its measured length, or is read in byte
// ranges when that length is past the threshold.
const PULL_TEXT_BYTES_PER_QUERY = 1_048_576;
const PULL_TEXT_PER_STORED_BYTE = 24;
let pullBodyReads = 0;
const pullBatchStats = { statements: 0, maxBytes: 0 };
async function indexRowTexts(rows) {
  const out = new Map();
  const queue = [];
  pullBodyReads += rows.length;
  for (const row of rows) {
    out.set(row.id, null);
    if (Number(row.sz) >= PULL_CHUNKED_ROW_BYTES) out.set(row.id, await indexRowTextChunked(row.id));
    else queue.push({ id: row.id, est: (Number(row.sz) || 0) * PULL_TEXT_PER_STORED_BYTE });
  }
  while (queue.length) {
    const batch = [];
    let est = 0;
    while (queue.length && batch.length < PULL_BODIES_PER_QUERY && (!batch.length || est + queue[0].est <= PULL_TEXT_BYTES_PER_QUERY)) {
      const q = queue.shift();
      est += q.est;
      batch.push(q.id);
    }
    // The text is rendered once (OFFSET 0 keeps the subquery from being
    // inlined into each use), measured, and sent only when admitted.
    const r = await stateQuery(
      `SELECT id, len, CASE WHEN len < $3::int AND (n = 1 OR run <= $4::bigint) THEN t END AS body FROM (
         SELECT id, t, octet_length(t) AS len, sum(octet_length(t)) OVER (ORDER BY ord) AS run, row_number() OVER (ORDER BY ord) AS n
         FROM (SELECT r.id, r.body::text AS t, array_position($2::text[], r.id) AS ord FROM ${recordsTable()} r WHERE r.collection = $1 AND r.id = ANY($2::text[]) OFFSET 0) s
       ) w`,
      [INDEX_RECORDS, batch, PULL_CHUNKED_ROW_BYTES, PULL_TEXT_BYTES_PER_QUERY],
    );
    let bytes = 0;
    const held = [];
    for (const { id, len, body } of r.rows) {
      if (body != null) { out.set(id, body); bytes += Number(len); continue; }
      if (Number(len) >= PULL_CHUNKED_ROW_BYTES) out.set(id, await indexRowTextChunked(id));
      else held.push({ id, est: Number(len) });
    }
    unshiftAll(queue, held);
    pullBatchStats.statements++;
    pullBatchStats.maxBytes = Math.max(pullBatchStats.maxBytes, bytes);
  }
  return out;
}
/** One row's body text, read in ranges of at most `partBytes` UTF-8 bytes
 *  (null when the row is gone). Each range ends on a character start (cut
 *  back over at most three continuation bytes) and travels as text, so the
 *  wire carries the text once: the earlier bytea ranges came hex-encoded,
 *  twice the bytes. Measured on 40 MB rows (2026-11-02, local Postgres 16):
 *  ASCII 272 ms against 358 ms for the bytea ranges and 233 ms for one
 *  plain body::text read; multi-byte (73 MB) 540 ms against 801 ms and
 *  532 ms. The plain read held the loop 161 ms on the multi-byte row where
 *  the ranges held it 7 ms at most, which is why the ranges stay. The text
 *  is rendered once per statement (OFFSET 0 keeps the subquery from being
 *  inlined into every range). */
async function indexRowTextChunked(id, partBytes = PULL_PART_BYTES) {
  // The byte offset where range k ends (and k + 1 starts): k * partBytes, or
  // the length, moved back to the lead byte of the character it falls in.
  // CASE, not OR, so get_byte is never asked past the end.
  const at = (k) => `LEAST((${k}) * $3::int, octet_length(x.b))`;
  const cont = (pos) => `(get_byte(x.b, ${pos}) & 192) = 128`;
  const cut = (k) => `(${at(k)} - CASE WHEN ${at(k)} >= octet_length(x.b) OR ${at(k)} <= 0 THEN 0 ELSE CASE WHEN NOT ${cont(at(k))} THEN 0 WHEN NOT ${cont(`${at(k)} - 1`)} THEN 1 WHEN NOT ${cont(`${at(k)} - 2`)} THEN 2 ELSE 3 END END)`;
  const r = await stateQuery(
    `SELECT c.n, convert_from(substring(x.b FROM ${cut("c.n - 1")} + 1 FOR ${cut("c.n")} - ${cut("c.n - 1")}), 'UTF8') AS part FROM ${recordsTable()} r
     CROSS JOIN LATERAL (SELECT convert_to(r.body::text, 'UTF8') AS b OFFSET 0) x
     CROSS JOIN LATERAL generate_series(1, GREATEST(1, ceil(octet_length(x.b)::numeric / $3::int)::int)) AS c(n)
     WHERE r.collection = $1 AND r.id = $2 ORDER BY c.n`,
    [INDEX_RECORDS, id, Math.max(4, Math.floor(partBytes))],
  );
  if (!r.rows.length) return null;
  const parts = [];
  for (const { part } of r.rows) {
    parts.push(part);
    pullChunkStats.parts++;
    if (typeof part !== "string") pullChunkStats.nonText++;
    await new Promise((res) => setImmediate(res));
  }
  return parts.join("");
}
const pullChunkStats = { parts: 0, nonText: 0 };

/** Read the removal list again from the database and purge what it names. */
async function reloadRemovedOrigins() {
  if (!stateDbEnabled()) return;
  const d = docFor(removedFile());
  try {
    const body = await d.load(null);
    for (const r of Array.isArray(body) ? body : []) {
      const k = strictOriginKey(r?.origin);
      if (!k || removedOrigins.has(k) || removedOrigins.size >= REMOVED_ORIGINS_MAX) continue;
      removedOrigins.set(k, removalRecord(k, r));
      purgeOrigin(k);
    }
  } catch { /* the list held stays; the next pull tries again */ }
}

/** The lines as (id, body) batches: `lines[i]` is JSON.stringify([origin, entry]). */
function* recordBatches(entries, bodyOf) {
  let ids = [], bodies = [], bytes = 0;
  for (let i = 0; i < entries.length; i++) {
    const body = bodyOf(i);
    if (body === null) continue;
    if (body.length >= PG_SINGLE_ROW_BYTES) {
      if (ids.length) { yield [ids, bodies]; ids = []; bodies = []; bytes = 0; }
      yield [[entries[i][0]], [body]];
      continue;
    }
    ids.push(entries[i][0]); bodies.push(body); bytes += body.length;
    if (ids.length >= PG_ROWS_PER_BATCH || bytes >= PG_BYTES_PER_BATCH) { yield [ids, bodies]; ids = []; bodies = []; bytes = 0; }
  }
  if (ids.length) yield [ids, bodies];
}

// A row that travels alone is sent as UTF-8 bytes built a piece at a time.
// Sent as text, the parameter was cleaned (cleanPgText in src/state-db.js: a
// flatten and three scans of the whole text) and encoded by the driver, each
// one call over the whole body: 0.6-1 s for the 84 MB row of the largest
// seller (2026-11-04, local Postgres). Pieces never split a surrogate pair.
const ROW_BYTES_PIECE = 1_048_576;
let rowBytesPieces = 0; // pieces encoded, for the step pin
/** Test hooks: pieces encoded so far, and the encoder itself. */
export function _rowBytesPiecesForTest() { return rowBytesPieces; }
export function _rowBodyBytesForTest(...a) { return rowBodyBytes(...a); }
/** Test hook: the line a save writes for this origin. */
export function _persistedLineForTest(origin) { const e = persistedEntryOf(cache.get(origin)); return e ? JSON.stringify([origin, e]) : null; }
/** The stored body of line `[origin,entry]` (the entry text starts at
 *  `from`) with `hash` added as bodyWithHash adds it, as the UTF-8 bytes of
 *  cleanPgText of that body. null when cleaning could change the text: that
 *  body takes the text path, cleaned whole as before. */
async function rowBodyBytes(line, from, hash, tick = async () => {}) {
  const to = line.length - 1; // the line's closing "]"
  // bodyWithHash: the entry's closing "}" gives way to `,"contentHash":"…"}`.
  let end = to, suffix = "";
  if (hash && to > from && line.charCodeAt(to - 1) === 125 && !(to - from === 2 && line.charCodeAt(from) === 123)) {
    end = to - 1;
    suffix = `,${JSON.stringify(ROW_HASH_KEY)}:${JSON.stringify(hash)}}`;
  }
  const cuts = [];
  for (let a = from; a < end;) {
    let b = Math.min(end, a + ROW_BYTES_PIECE);
    if (b < end) { const c = line.charCodeAt(b - 1); if (c >= 0xd800 && c <= 0xdbff) b--; }
    cuts.push(a, b);
    a = b;
  }
  if (pgJsonTextMayChange(suffix)) return null;
  let total = Buffer.byteLength(suffix, "utf8");
  for (let k = 0; k < cuts.length; k += 2) {
    // Five characters of overlap: an escape cleaning rewrites is six long.
    if (pgJsonTextMayChange(line.slice(Math.max(from, cuts[k] - 5), cuts[k + 1]))) return null;
    total += Buffer.byteLength(line.slice(cuts[k], cuts[k + 1]), "utf8");
    await tick();
  }
  const out = Buffer.allocUnsafe(total);
  let off = 0;
  for (let k = 0; k < cuts.length; k += 2) {
    off += out.write(line.slice(cuts[k], cuts[k + 1]), off, "utf8");
    rowBytesPieces++;
    await tick();
  }
  off += out.write(suffix, off, "utf8");
  return off === total ? out : null;
}

// ---- a large entry as a header and parts (src/index-parts.js) --------------
// The parts are written first, each its own statement of a few MB (none needs
// the large-row limit), then the header under the newer-wins rule; a part the
// table holds already (the same tools, so the same hash) is not sent again.
// A reader takes the header and then the parts it names, and never mixes two
// saves: a part is immutable, and one whose hash is not the named one, or
// missing, sends the reader back to the header.
const partStats = { written: 0, skipped: 0, restored: 0, assembled: 0, retries: 0, unreadable: 0, swept: 0, sweeps: 0 };
/** Test hook: counts of part rows written, skipped and restored, entries assembled, header re-reads, failed assemblies and sweeps. */
export function __testPartStats() { return { ...partStats }; }
// Test hook: a parted save of this origin throws before it writes anything.
let partedWriteFaultForTest = null;
export function __testSetPartedWriteFault(origin) { partedWriteFaultForTest = origin || null; }
async function writePartedOrigin(origin, entry, hash, tick) {
  if (partedWriteFaultForTest && partedWriteFaultForTest === origin) throw new Error(`planted parted write fault for ${origin}`);
  const { header, parts } = await splitEntry(origin, entry, { tick });
  const have = await records.existing(PARTS_COLLECTION, parts.map((p) => p.id));
  for (const p of parts) {
    if (have.has(p.id)) { partStats.skipped++; continue; }
    // Each part is a statement of a few MB: the size-scaled limit, as the
    // one-row upsert of a large entry has.
    await stateQuery(
      `INSERT INTO ${recordsTable()} (collection, id, body) VALUES ($1, $2, $3::jsonb) ON CONFLICT (collection, id) DO NOTHING`,
      [PARTS_COLLECTION, p.id, p.text], { idempotent: true, timeoutMs: largeRowTimeoutMs(p.text.length) },
    );
    partStats.written++;
    await new Promise((r) => setImmediate(r));
  }
  // The header lands in one transaction with a touch of every part it names:
  // a part the table held already may be an orphan (named by no header since
  // the seller changed) past the grace, and a sweep landing between the
  // existence read above and the header write would take it. The touch
  // stamps each named part now, so no sweep reads it as old; a sweep already
  // holding one of the rows waits for this commit and re-reads its condition,
  // and the header then names it. A part a sweep took first is written again
  // here (restored), so the header never names a row that is not there. The
  // transaction's statement limit is scaled to its largest statement (a
  // restored part or the header).
  const headerBody = bodyWithHash(JSON.stringify(header), hash);
  const largest = parts.reduce((m, p) => Math.max(m, p.text.length), headerBody.length);
  await withStateTx(async (client) => {
    const ids = [...new Set(parts.map((p) => p.id))];
    const touched = new Set((await client.query(
      `UPDATE ${recordsTable()} SET updated_at = now() WHERE collection = $1 AND id = ANY($2::text[]) RETURNING id`,
      [PARTS_COLLECTION, ids],
    )).rows.map((r) => r.id));
    for (const p of parts) {
      if (touched.has(p.id)) continue;
      touched.add(p.id);
      await client.query(`INSERT INTO ${recordsTable()} (collection, id, body) VALUES ($1, $2, $3::jsonb) ON CONFLICT (collection, id) DO NOTHING`, [PARTS_COLLECTION, p.id, p.text]);
      partStats.restored++;
    }
    await client.query(
      `INSERT INTO ${recordsTable()} AS r (collection, id, body) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()
       WHERE ${NEWER_OR_SAME_SQL("r.body", "EXCLUDED.body")}`,
      [INDEX_RECORDS, origin, headerBody],
    );
  }, { timeoutMs: largeRowTimeoutMs(largest) });
  return parts.length;
}
/** Delete the part rows no header names (the seller changed, shrank to one
 *  row, or left the index; or a header write was refused as older), once
 *  older than PARTS_ORPHAN_GRACE_MS, which outlasts any save: a part a
 *  sibling container wrote or touched ahead of its header is never taken
 *  from under it. */
async function sweepOrphanParts() {
  const r = await stateQuery(
    `DELETE FROM ${recordsTable()} p WHERE p.collection = $1 AND p.updated_at < now() - ($2::int * interval '1 millisecond')
       AND NOT EXISTS (SELECT 1 FROM ${recordsTable()} h WHERE h.collection = $3 AND h.id = left(p.id, length(p.id) - 41)
         AND h.body->'parts'->'hashes' ? right(p.id, 40))`,
    [PARTS_COLLECTION, PARTS_ORPHAN_GRACE_MS, INDEX_RECORDS], { idempotent: true },
  );
  partStats.sweeps++;
  partStats.swept += r.rowCount || 0;
  return r.rowCount || 0;
}
/** Test hook: the sweep, run now. */
export function __testSweepOrphanParts() { return sweepOrphanParts(); }
/** The parts a header names, read as text a few per statement and parsed
 *  across turns: hash -> part body. A part the table does not hold is absent. */
const PARTS_PER_QUERY = 4;
async function readPartBodies(origin, hashes, tick) {
  const out = new Map();
  for (let i = 0; i < hashes.length; i += PARTS_PER_QUERY) {
    const ids = hashes.slice(i, i + PARTS_PER_QUERY).map((h) => partId(origin, h));
    const r = await stateQuery(`SELECT body::text AS t FROM ${recordsTable()} WHERE collection = $1 AND id = ANY($2::text[])`, [PARTS_COLLECTION, ids]);
    for (const row of r.rows) {
      const body = await parseJsonSliced(row.t, tick);
      if (body && typeof body === "object" && typeof body.hash === "string") out.set(body.hash, body);
      await new Promise((res) => setImmediate(res));
    }
  }
  return out;
}
/** The entry a stored header stands for, assembled from its parts. When the
 *  parts do not match the header (a save landed between the two reads) the
 *  header is read again, up to PARTS_READ_ATTEMPTS times, and a header that
 *  became one row again is that row. Null when no consistent copy was read:
 *  the caller keeps what it holds. The result carries the header's row hash. */
const PARTS_READ_ATTEMPTS = 3;
const PARTS_RETRY_WAIT_MS = Number(process.env.INDEX_PARTS_RETRY_WAIT_MS) || 250;
async function assembleStoredEntry(origin, header, tick, { attempts = PARTS_READ_ATTEMPTS } = {}) {
  let h = header;
  for (let a = 0; a < attempts; a++) {
    if (!headerHashes(h)) break;
    const entry = assembleEntry(origin, h, await readPartBodies(origin, headerHashes(h), tick));
    if (entry) { partStats.assembled++; return entry; }
    partStats.retries++;
    if (a + 1 >= attempts) break;
    await new Promise((res) => setTimeout(res, PARTS_RETRY_WAIT_MS));
    const r = await stateQuery(`SELECT body::text AS t FROM ${recordsTable()} WHERE collection = $1 AND id = $2`, [INDEX_RECORDS, origin]);
    if (!r.rows.length) break;
    h = await parseJsonSliced(r.rows[0].t, tick);
    if (!h || typeof h !== "object") break;
    if (!isPartedHeader(h)) return h; // one row again
  }
  partStats.unreadable++;
  console.warn(`[x402-index] ${origin}: no consistent set of parts could be read for its stored entry`);
  return null;
}
/** Test hook: the entry stored for an origin, one row or assembled from its parts, without its row hash. */
export async function _storedEntryForTest(origin) {
  let body = await records.get(INDEX_RECORDS, origin);
  if (isPartedHeader(body)) body = await assembleStoredEntry(origin, body, async () => {});
  if (body && typeof body === "object") delete body[ROW_HASH_KEY];
  return body;
}

/** Upsert changed origins and delete the rows of origins no longer held. */
async function persistIndexCacheToStateDb(entries, lines, hashes = []) {
  const t0 = performance.now();
  let written = 0, deleted = 0;
  try {
    const held = new Set();
    const changed = new Map(); // origin -> hash, applied once its batch is stored
    const indexOf = new Map(); // origin -> its line's index
    const tick = sliceClock();
    for (let i = 0; i < entries.length; i++) {
      const origin = entries[i][0];
      held.add(origin);
      indexOf.set(origin, i);
      // A row the persist kept (KEPT_ROW) is never rewritten here.
      if (entries[i][1] === KEPT_ROW) { await tick(); continue; }
      const h = hashes[i] ?? (hashes[i] = lineHash(lines[i]));
      if (pgOriginHashes.get(origin) !== h) changed.set(origin, h);
      await tick();
    }
    // A changed entry too large for one row goes as a header and parts (only
    // the parts the table lacks are sent); the batches below skip it.
    // One seller's parted save that fails leaves its row as it was and its
    // hash unrecorded, so the next save retries it; every other seller's save
    // goes on.
    let parted = 0, partRows = 0, partedFailed = 0;
    for (const [origin, h] of changed) {
      const entry = entries[indexOf.get(origin)][1];
      if (!isParted(entry)) continue;
      try {
        partRows += await writePartedOrigin(origin, entry, h, tick);
      } catch (e) {
        partedFailed++;
        console.warn(`[x402-index] state database: parted save of ${origin} failed, retried on the next save: ${String(e?.message || e).slice(0, 120)}`);
        await new Promise((r) => setImmediate(r));
        continue;
      }
      pgOriginHashes.set(origin, h); pgRowHashes.set(origin, h);
      written++; parted++;
      await new Promise((r) => setImmediate(r));
    }
    // The body is the entry alone: the line is `[origin, entry]`, and the
    // entry starts after the origin string and its comma.
    const bodyOf = (i) => (changed.has(entries[i][0]) && !isParted(entries[i][1]) ? bodyWithHash(lines[i].slice(JSON.stringify(entries[i][0]).length + 2, -1), changed.get(entries[i][0])) : null);
    for (const [ids, bodies] of recordBatches(entries, bodyOf)) {
      // NEWER WINS (2026-10-15). With two containers, one may hold an older
      // copy of an origin than the row (the other crawled it since), and an
      // unconditional upsert wrote that copy back. A row is replaced only by
      // an entry fetched at least as recently as the one it holds, and at one
      // revision only by the copy whose hash orders after it (ROW_HASH_KEY).
      if (ids.length === 1 && bodies[0].length >= PG_SINGLE_ROW_BYTES) {
        // The same upsert and the same newer-wins rule, one row as a scalar:
        // its UTF-8 bytes when they can be built in pieces, else the text.
        const bytes = await rowBodyBytes(lines[indexOf.get(ids[0])], JSON.stringify(ids[0]).length + 2, changed.get(ids[0]), tick);
        await stateQuery(
          `INSERT INTO ${recordsTable()} AS r (collection, id, body) VALUES ($1, $2, ${bytes ? "convert_from($3::bytea, 'UTF8')::jsonb" : "$3::jsonb"})
           ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()
           WHERE ${NEWER_OR_SAME_SQL("r.body", "EXCLUDED.body")}`,
          [INDEX_RECORDS, ids[0], bytes || bodies[0]],
          // A row of tens of megabytes outlasts the default statement limit.
          { timeoutMs: largeRowTimeoutMs((bytes || bodies[0]).length) },
        );
      } else {
        // The bodies travel as ONE JSON array text, not a jsonb[]: inside an
        // array literal the driver escapes every quote of every body, about
        // ten bytes allocated per byte written (measured 388 MB for 39 MB of
        // rows, 2026-12-05). The rows stored are the same.
        await stateQuery(
          `INSERT INTO ${recordsTable()} AS r (collection, id, body)
           SELECT $1, u.id, b.body FROM unnest($2::text[]) WITH ORDINALITY AS u(id, n)
           JOIN jsonb_array_elements($3::jsonb) WITH ORDINALITY AS b(body, n) USING (n)
           ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()
           WHERE ${NEWER_OR_SAME_SQL("r.body", "EXCLUDED.body")}`,
          [INDEX_RECORDS, ids, `[${bodies.join(",")}]`],
        );
      }
      for (const id of ids) { pgOriginHashes.set(id, changed.get(id)); pgRowHashes.set(id, changed.get(id)); }
      written += ids.length;
      await new Promise((r) => setImmediate(r));
    }
    const gone = [...pgOriginHashes.keys()].filter((o) => !held.has(o));
    for (let i = 0; i < gone.length; i += 500) {
      const ids = gone.slice(i, i + 500);
      await stateQuery(`DELETE FROM ${recordsTable()} WHERE collection = $1 AND id = ANY($2::text[])`, [INDEX_RECORDS, ids]);
      for (const id of ids) { pgOriginHashes.delete(id); pgRowHashes.delete(id); }
      deleted += ids.length;
    }
    // Parts no header names any more (a seller that changed, shrank to one
    // row or left) go once they are older than the grace.
    const swept = await sweepOrphanParts();
    console.log(`[x402-index] state database: ${written} origin row(s) written, ${deleted} deleted, ${entries.length - written} unchanged, in ${Math.round(performance.now() - t0)}ms` +
      (parted || swept ? ` (${parted} in parts, ${partRows} part row(s) named, ${swept} orphan part(s) swept)` : "") +
      (partedFailed ? `, ${partedFailed} parted save(s) failed and left for the next save` : ""));
    return true;
  } catch (e) {
    console.warn(`[x402-index] state database persist failed after ${written} row(s): ${String(e?.message || e).slice(0, 120)}`);
    return false;
  }
}

/** Import the cache file once: the NDJSON twin, else the legacy JSON. Every
 *  row is insert-if-absent, so two containers importing at once are safe. */
async function importIndexCacheFile() {
  let source = null, entries = [];
  if (existsSync(INDEX_CACHE_NDJSON_FILE)) {
    source = INDEX_CACHE_NDJSON_FILE;
    // Read off the loop and parsed WARM_START_BATCH lines per turn: the file
    // runs to a hundred MB and more, and one pass over it held the loop for
    // seconds (the boot's other reads time out behind a block that long).
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(source, "utf8");
    const nl = text.indexOf("\n");
    if (nl > 0) {
      try { JSON.parse(text.slice(0, nl)); } catch { source = null; } // header must parse: not our file
      if (source) {
        let pos = nl + 1, n = 0;
        while (pos < text.length) {
          let end = text.indexOf("\n", pos);
          if (end < 0) end = text.length;
          const line = text.slice(pos, end);
          pos = end + 1;
          if (line) {
            try { const e = JSON.parse(line); if (Array.isArray(e) && typeof e[0] === "string" && e[0] && e[1] && typeof e[1] === "object") entries.push(e); } catch { /* an unreadable line is skipped, as the file loader skips it */ }
          }
          if (++n % WARM_START_BATCH === 0) await new Promise((r) => setImmediate(r));
        }
      }
    } else source = null;
  }
  if (!source && existsSync(INDEX_CACHE_FILE)) {
    try {
      const parsed = JSON.parse(readFileSync(INDEX_CACHE_FILE, "utf8"));
      entries = (Array.isArray(parsed?.entries) ? parsed.entries : []).filter((e) => Array.isArray(e) && typeof e[0] === "string" && e[0] && e[1] && typeof e[1] === "object");
      source = INDEX_CACHE_FILE;
    } catch { entries = []; }
  }
  let rows = 0, bytes = 0;
  const bodyOf = (i) => { const b = JSON.stringify(entries[i][1]); bytes += b.length; return b; };
  for (const [ids, bodies] of recordBatches(entries, bodyOf)) {
    await stateQuery(ids.length === 1 && bodies[0].length >= PG_SINGLE_ROW_BYTES
      ? `INSERT INTO ${recordsTable()} (collection, id, body) VALUES ($1, $2, $3::jsonb) ON CONFLICT (collection, id) DO NOTHING`
      : `INSERT INTO ${recordsTable()} (collection, id, body)
       SELECT $1, u.id, u.body FROM unnest($2::text[], $3::jsonb[]) AS u(id, body)
       ON CONFLICT (collection, id) DO NOTHING`,
    ids.length === 1 && bodies[0].length >= PG_SINGLE_ROW_BYTES ? [INDEX_RECORDS, ids[0], bodies[0]] : [INDEX_RECORDS, ids, bodies],
    ids.length === 1 && bodies[0].length >= PG_SINGLE_ROW_BYTES ? { timeoutMs: largeRowTimeoutMs(bodies[0].length) } : {},
    );
    rows += ids.length;
    await new Promise((r) => setImmediate(r));
  }
  if (source) console.log(`[x402-index] imported ${rows} origin(s) from ${source} into the state database`);
  return { source: source || "none", bytes, rows };
}

/** Warm start from the state database: the file is imported once, then the
 *  rows are paged WARM_START_BATCH at a time with an event-loop turn between
 *  pages; indexWarmStartInProgress() is true until the last page is folded.
 *  Resolves to the number of sellers loaded; a database error ends the warm
 *  start with what was loaded (the crawl re-decides the rest). */
export async function warmStartIndexFromStateDb() {
  try { return await warmStartIndexOnce(); } catch { return warmStartLastCount; }
}
/** One warm-start page after `after`: WARM_START_BATCH rows, or, when that
 *  page outlasts the statement limit (a very large row in it) or `singleOnly`
 *  is set, the next row alone under the large-row limit. */
let warmList = (o) => records.list(INDEX_RECORDS, o);
async function readWarmPage(after, singleOnly = false, list = warmList) {
  if (!singleOnly) {
    try {
      return { page: await list({ limit: WARM_START_BATCH, after }), single: false, timedOut: false };
    } catch (e) {
      if (!isStatementTimeout(e)) throw e;
      return { page: await list({ limit: 1, after, timeoutMs: largeRowTimeoutMs(Infinity) }), single: true, timedOut: true };
    }
  }
  return { page: await list({ limit: 1, after, timeoutMs: largeRowTimeoutMs(Infinity) }), single: true, timedOut: false };
}
/** Test hooks: the warm start's page read with a stub lister, and the lister
 *  the warm start uses (`fn(options, real)`; null restores the records read). */
export function _readWarmPageForTests(after, list, singleOnly = false) { return readWarmPage(after, singleOnly, list); }
export function _setWarmListForTests(fn) {
  const real = (o) => records.list(INDEX_RECORDS, o);
  warmList = fn ? (o) => fn(o, real) : real;
}
let warmStartLastCount = 0;
// What the warm start's log line reports about the loop. A page's rows are
// folded across many turns (each row's hash and contract screen yield on the
// slice clock, a parted row reads its parts), so the time from a page's first
// row to its last is the page's wall time, other work's turns included, not a
// hold: "longest page" says so. The hold is read by a timer that runs while
// the warm start does: the longest gap between its firings, less its own
// period, is the longest the loop was held while the warm start ran (its own
// turns or any other work's). Kept for the suite that bounds it.
const WARM_HOLD_SAMPLE_MS = 5;
function loopHoldSampler(everyMs = WARM_HOLD_SAMPLE_MS) {
  let last = performance.now(), worst = 0;
  const iv = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last - everyMs); last = now; }, everyMs);
  iv.unref?.();
  return { stop() { clearInterval(iv); worst = Math.max(worst, performance.now() - last - everyMs); return Math.max(0, worst); } };
}
let warmStartTiming = null;
/** Test hook: the last warm start's { sellers, pages, longestPageMs, longestHoldMs }. */
export function _warmStartTimingForTest() { return warmStartTiming; }
/** One warm start that THROWS on a database error (after logging what it folded). */
async function warmStartIndexOnce() {
  warmStartInProgress = true;
  const t0 = performance.now();
  let n = 0, pages = 0, maxPageMs = 0, holdMs = 0;
  const holds = loopHoldSampler();
  try {
    const imp = await importOnce(INDEX_IMPORT_NAME, { source: INDEX_CACHE_NDJSON_FILE, run: importIndexCacheFile });
    if (imp.imported && imp.source && imp.source !== "none") console.log(`[x402-index] cache file imported once (${imp.rows} origin(s), ${imp.source})`);
    let after = "", singleLeft = 0;
    const tick = sliceClock();
    for (;;) {
      // A page holding one very large row can outlast the default statement
      // limit: the span that page covered is read one row at a time under the
      // large-row limit (one timeout per span, not per row before the large
      // one), then pages resume, so the warm start passes the row.
      const { page, single, timedOut } = await readWarmPage(after, singleLeft > 0);
      if (timedOut) singleLeft = WARM_START_BATCH;
      if (single) singleLeft = Math.max(0, singleLeft - page.length);
      if (!page.length) break;
      const turn0 = performance.now();
      for (const row of page) {
        const { id } = row;
        let body = row.body;
        // A header row is its entry assembled from the parts it names. One
        // whose parts could not be read consistently is left in the table
        // (its row is no key here, so no save deletes it) and seeded, so the
        // crawl reads the seller again and the next save rewrites it.
        if (isPartedHeader(body)) {
          body = await assembleStoredEntry(id, body, tick);
          if (!body) { if (typeof id === "string" && id && !cache.has(id) && !isRemovedOrigin(id)) discoveredSeeds.add(id); continue; }
        }
        const rowHash = body && typeof body === "object" ? body[ROW_HASH_KEY] : undefined;
        if (rowHash !== undefined) delete body[ROW_HASH_KEY];
        // A row read at boot is held as stored: the first save writes only
        // what this container changed, never every row over a peer's newer one.
        // The hash of a large catalogue is taken in pieces across turns (the
        // largest seller's took 0.7 s in one call at boot); the same hash.
        if (foldWarmEntry(id, body)) {
          n++;
          const capped = noteCapOnFold(id, body);
          const folded = cache.get(id);
          const h = capped || !folded ? null : await persistedHashSliced(id, folded, tick);
          pgOriginHashes.set(id, h);
          pgRowHashes.set(id, typeof rowHash === "string" ? rowHash : null);
          // Held as the row stores it: its fold's mark is not a change. A
          // store since the fold (another copy now held) keeps its mark.
          if (h !== null && cache.get(id) === folded) persistDirty.origins.delete(id);
          await prewarmContractsSliced(id, tick);
        }
        else pgOriginHashes.set(id, null);
      }
      maxPageMs = Math.max(maxPageMs, performance.now() - turn0);
      pages++;
      after = page[page.length - 1].id;
      if (!single && page.length < WARM_START_BATCH) break;
      await new Promise((r) => setImmediate(r));
    }
  } catch (e) {
    warmStartLastCount = n;
    console.warn(`[x402-index] state database warm-start stopped after ${n} seller(s): ${String(e?.message || e).slice(0, 120)}`);
    throw e;
  } finally {
    holdMs = holds.stop();
    warmStartTiming = { sellers: n, pages, longestPageMs: maxPageMs, longestHoldMs: holdMs };
    warmStartInProgress = false;
    warmShared = null;
  }
  warmStartLastCount = n;
  // The whole table is read: every origin it holds is held at its row's hash
  // (or marked), so the boot's first persist rebuilds only what changed.
  if (bootAllPending) { persistDirty.all = false; bootAllPending = false; }
  console.log(`[x402-index] warm-started ${n} sellers from the state database in ${Math.round(performance.now() - t0)}ms (${pages} page(s), longest page ${Math.round(maxPageMs)}ms across turns, longest loop hold while it ran ${Math.round(holdMs)}ms` +
    (partStats.assembled || partStats.unreadable ? `, ${partStats.assembled} assembled from parts, ${partStats.unreadable} unreadable` : "") + ")");
  return n;
}
/**
 * The boot's warm start from the state database, retried until it lands
 * (src/store-retry.js): a failed import or page read is a failed load, never
 * "start with what was loaded", because a warm-started origin is also the
 * crawler's seed and one never folded is not crawled again. A retry folds
 * only origins the cache does not hold yet, so a live entry is never
 * clobbered. Until it lands the index is listed among the unloaded stores.
 * `onSettled` runs after the first attempt and again when a retry lands.
 */
let warmLoader = null;
export function startStateDbWarmStart({ onSettled = null } = {}) {
  if (warmLoader) return warmLoader;
  warmLoader = retryingLoad("[x402-index] warm start", warmStartIndexOnce, { log: (m) => console.warn(m), onLoaded: () => {
    try { onSettled?.(); } catch { /* never throws */ }
    ecosystemMarket().catch(() => {}); // build the market picture before a buyer asks for it
  } });
  trackStoreReady(warmLoader.eventually, "x402-index warm start");
  warmLoader.ready().catch(() => { try { onSettled?.(); } catch { /* never throws */ } });
  return warmLoader;
}

export function persistIndexCache(file = INDEX_CACHE_FILE) {
  try {
    if (cache.size === 0) return false; // never overwrite a good file with nothing
    const out = persistedEntries();
    if (!out.length) return false;
    writeFileSync(file, JSON.stringify({ savedAt: Date.now(), entries: out }));
    return true;
  } catch { return false; }
}

/** Warm the cache from the last persisted crawl. Never clobbers an entry the
 *  live crawler has already refreshed in this process. Returns rows loaded. */
export function loadPersistedIndexCache(file = INDEX_CACHE_FILE) {
  return timedSync("x402 index warm-start", file, () => _loadPersistedIndexCache(file));
}
/** One warm-started entry into the cache (shared by both loaders). */
// A warm-started row's request contract is screened in the warm start's own
// slices (memoized on its tuple), so the first lookup of a large seller after
// a restart does not screen every name in one turn.
async function prewarmContractsSliced(origin, tick) {
  const tools = cache.get(origin)?.tools;
  if (!Array.isArray(tools)) return;
  for (const t of tools) {
    if (t && typeof t === "object" && t.requestContract) prewarmRequestContract(t);
    await tick();
  }
}
function foldWarmEntry(origin, v) {
  if (typeof origin !== "string" || !origin || cache.has(origin) || !v || typeof v !== "object") return false;
  // A row of an origin removed at the owner's request is not folded or seeded:
  // the cache would drop it on the store (IndexCache.set), and the warm start
  // went on to hash an entry that was not there, so every boot's warm start
  // threw on the first such row and the index served without its stored
  // sellers. Its row is left for the persist to delete.
  if (isRemovedOrigin(origin)) return false;
  // A stored tool's Bazaar quality is read in the shape the fold writes now
  // (a zero payer figure without the measured marker is unknown).
  const tools = Array.isArray(v.tools) ? v.tools.map((t) => (t && typeof t === "object" && t.quality && typeof t.quality === "object" ? { ...t, quality: qualityFromStored(t.quality) } : t)) : v.tools;
  cache.set(origin, { ...v, ...(Array.isArray(tools) ? { tools } : {}), warmStarted: true });
  // CRITICAL: re-seed the crawler with every warm-started origin (see the
  // legacy loader below for the incident that made this load-bearing).
  discoveredSeeds.add(origin);
  // The cache may refuse the row for any reason of its own (IndexCache.set:
  // every row offered only on testnets is one): a row it did not take is not
  // folded, so the warm start never hashes an entry that is not there. The
  // origin stays seeded, so a seller that adds a mainnet accept comes back.
  return cache.has(origin);
}

/** Incremental warm-start from the NDJSON twin: the file is read off the
 *  loop, then parsed WARM_START_BATCH lines per turn with a setImmediate
 *  between batches, so /health and buyers are answered throughout. Resolves
 *  to the number of sellers loaded, 0 when the file is absent or unreadable
 *  (callers fall back to the legacy loader). */
const WARM_START_BATCH = Number(process.env.INDEX_WARM_START_BATCH || 250);
export async function loadPersistedIndexCacheAsync(file = INDEX_CACHE_NDJSON_FILE) {
  // Raised BEFORE the read, not after: during the read the cache is still
  // empty, and a snapshot taken then would pin an empty ecosystem for 30 s.
  warmStartInProgress = true;
  const t0 = performance.now();
  let n = 0, bad = 0, maxTurnMs = 0;
  try {
    let text;
    try {
      const { readFile } = await import("node:fs/promises");
      text = await readFile(file, "utf8");
    } catch { return 0; }
    let pos = text.indexOf("\n");
    if (pos < 0) return 0;
    try { JSON.parse(text.slice(0, pos)); } catch { return 0; } // header must parse: not our file
    pos++;
    const tick = sliceClock();
    while (pos < text.length) {
      const turn0 = performance.now();
      const folded = [];
      for (let i = 0; i < WARM_START_BATCH && pos < text.length; i++) {
        let end = text.indexOf("\n", pos);
        if (end < 0) end = text.length;
        const line = text.slice(pos, end);
        pos = end + 1;
        if (!line) continue;
        try {
          const e = JSON.parse(line);
          if (Array.isArray(e) && foldWarmEntry(e[0], e[1])) { n++; folded.push(e[0]); }
        } catch { bad++; }
      }
      maxTurnMs = Math.max(maxTurnMs, performance.now() - turn0);
      for (const origin of folded) await prewarmContractsSliced(origin, tick);
      if (pos < text.length) await new Promise((r) => setImmediate(r));
    }
  } finally {
    warmStartInProgress = false;
    warmShared = null;
  }
  console.log(`[x402-index] warm-started ${n} sellers from ${file} in ${Math.round(performance.now() - t0)}ms (longest turn ${Math.round(maxTurnMs)}ms${bad ? `, ${bad} unreadable line(s)` : ""})`);
  return n;
}

function _loadPersistedIndexCache(file = INDEX_CACHE_FILE) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    let n = 0;
    const loaded = [];
    for (const [origin, v] of entries) {
      if (typeof origin !== "string" || !origin || cache.has(origin)) continue;
      cache.set(origin, { ...v, warmStarted: true });
      loaded.push(origin);
      // CRITICAL: re-seed the crawler with every warm-started origin. The crawl
      // loop only visits seedList() — a cache entry whose origin is in no seed
      // set is an ORPHAN: served forever, re-crawled never, wrong forever once
      // the seller changes anything. Found live 2026-07-27: a seller fixed
      // their manifest and their listing stayed frozen at the stale tool count
      // through every crawl cycle because warm-start restored the cache but
      // not the seeds. Discovery may re-add these origins anyway when a
      // registry lists them, but that must never be load-bearing.
      discoveredSeeds.add(origin);
      n++;
    }
    // A boot-time read that already parses the whole file in one turn: its
    // rows' contracts are screened here too, so no first lookup screens a
    // large seller whole.
    for (const origin of loaded) for (const t of cache.get(origin)?.tools || []) {
      if (t && typeof t === "object" && t.requestContract) { try { prewarmRequestContract(t); } catch { /* screened on first read */ } }
    }
    return n;
  } catch { return 0; }
}

// The cycle's save runs after the crawl's lease is released, so a stall in it
// named no job: it is a job of its own on the [loop-lag] line.
const persistCacheAsJob = () => runAsJob("x402-index-persist", () => persistIndexCacheAsync());
// One turn queue for the crawl cycle and the registry discovery (startCrawler).
const indexWorkTurns = createTurns();
let indexWorkSchedule = null;
const ROUTE_INDEX_WARM_DELAY_MS = Number(process.env.ROUTE_INDEX_WARM_DELAY_MS || 30_000);
export function startCrawler(opts = {}) {
  if (crawlerTimer) return;
  // Removals load FIRST, so no seed, warm-started entry or first crawl can
  // bring a removed origin back before the block is in place.
  loadRemovedOrigins();
  loadSubmittedSeeds();
  // Successions survive a restart or they stop hiding the duplicate they were
  // recorded to hide, and the seller is listed twice again on the next boot.
  loadSuccessions();
  loadGoneRoutes();
  // The rotation index resumes from the store, or a deploy restarts it at 0
  // and the tail of every large operator's list is never reached.
  loadCrawlCycle();
  // Warm start: the NDJSON twin incrementally when it exists (its own log
  // line says how long and the longest turn), else the legacy JSON in one
  // synchronous parse. The first crawl is deferred below, so the fill has
  // finished long before anything re-crawls.
  const scheduleRouteIndexWarm = () => {
    // The caller's own warmers (the tool directory) run once the cache is in.
    try { opts.onWarmed?.(); } catch { /* a warmer never breaks the crawler */ }
    const t = setTimeout(contained("route-index-warm", () => {
      // In slices: the warm start already queued every entry for the
      // background drain, and indexing a prod-sized backlog in one turn held
      // the loop for seconds. This only makes sure the drain is running.
      try { routeIndexSync({ drain: false }); console.log(`[x402-index] route index: ${routeIdx.indexedTools} tools indexed, ${routeIdx.pending.size + (routeIdx.partial ? 1 : 0)} entries still indexing in the background`); }
      catch (e) { console.warn(`[x402-index] route index warm failed (the first query builds it instead): ${String(e?.message || e).slice(0, 120)}`); }
    }), ROUTE_INDEX_WARM_DELAY_MS);
    t.unref?.();
  };
  if (opts.syncWarmStart) {
    const warmed = loadPersistedIndexCache();
    if (warmed) console.log(`[x402-index] warm-started ${warmed} sellers from ${INDEX_CACHE_FILE}`);
    scheduleRouteIndexWarm();
  } else if (stateDbEnabled()) {
    // The rows are the cache; the files are only the one-time import source
    // (and the write-through a rollback reads), so the file loaders do not
    // run after this: an origin only a file still holds is not in the index.
    startStateDbWarmStart({ onSettled: scheduleRouteIndexWarm });
  } else {
    loadPersistedIndexCacheAsync().then((n) => {
      if (n) return;
      const warmed = loadPersistedIndexCache();
      if (warmed) console.log(`[x402-index] warm-started ${warmed} sellers from ${INDEX_CACHE_FILE} (no NDJSON twin yet)`);
    }).catch(() => {}).finally(scheduleRouteIndexWarm);
  }
  const { selfOrigin = null } = opts;
  // Kick off discovery first so the first crawl has registry-sourced seeds in
  // hand (best-effort — if discovery is slow, the first crawl just uses env seeds).
  // The first cycle is DEFERRED past boot. Starting it on the spot put the
  // crawler's TLS handshakes and JSON parsing (~1.7 s of self-time in the
  // 2026-08-25 boot profile) into the same seconds the container needs to
  // answer its first health check; the warm-started cache already serves every
  // reader meanwhile. Tests that need it immediately pass firstDelayMs: 0.
  const firstDelayMs = Number.isFinite(opts.firstDelayMs) ? opts.firstDelayMs : Number(process.env.INDEX_FIRST_CRAWL_DELAY_MS ?? 30_000);
  // Every scheduled turn here reads other sellers' listings, so each runs
  // contained (src/contained-turn.js): a throw is counted, never fatal.
  // The crawl cycle (with its persist) and the registry discovery take turns
  // (src/index-work-turns.js): the two never run at once, and discovery's
  // ticks sit half a crawl interval after the crawl's.
  const turns = indexWorkTurns;
  firstCrawlTimer = setTimeout(contained("index-first-crawl", () => {
    firstCrawlTimer = null;
    turns.run("first-crawl", () => runDiscoveryLeased(selfOrigin).then(() => runCrawlLeased()).then(() => persistCacheAsJob()), TURN_MAX_MS["first-crawl"]).catch(() => {});
  }), Math.max(0, firstDelayMs));
  if (typeof firstCrawlTimer.unref === "function") firstCrawlTimer.unref();
  indexWorkSchedule = scheduleIndexWork({
    crawlIntervalMs: CRAWL_INTERVAL_MS,
    discoveryIntervalMs: DISCOVERY_INTERVAL_MS,
    wrap: contained,
    turns,
    // Re-check a few recorded successions each cycle. A retirement is a claim
    // about NOW, and the marker that justified it can be taken down; without
    // this the hiding outlives the proof and the seller has no undo.
    crawl: () => runCrawlLeased()
      .then(() => reverifySuccessions().catch(() => {}))
      // ...and look for a few nobody registered. A seller who migrated before
      // `replaces` recorded anything is invisible to reverify, which only ever
      // re-checks what is already in the map.
      .then(() => discoverSuccessions().catch(() => {}))
      .then(() => persistCacheAsJob()),
    discovery: () => runDiscoveryLeased(selfOrigin),
  });
  crawlerTimer = indexWorkSchedule;
  discoveryTimer = indexWorkSchedule;
  if (stateDbEnabled()) {
    pullTimer = setInterval(contained("index-pull", () => { pullIndexChanges().catch(() => {}); }), INDEX_PULL_MS);
    if (typeof pullTimer.unref === "function") pullTimer.unref();
  }
}

/** Stop the crawler (used by tests to keep the process exitable). */
export function stopCrawler() {
  if (firstCrawlTimer) {
    clearTimeout(firstCrawlTimer);
    firstCrawlTimer = null;
  }
  if (indexWorkSchedule) { indexWorkSchedule.stop(); indexWorkSchedule = null; }
  crawlerTimer = null;
  if (discoveryTimer) {
    if (pullTimer) { clearInterval(pullTimer); pullTimer = null; }
    discoveryTimer = null;
  }
}

function buildLocalEntry({ baseUrl, catalog, prices, network, toolCount, walletName }) {
  const tools = toolList(catalog).map((t) => ({
    seller: LOCAL_SELLER,
    method: t.route.split(" ")[0],
    route: t.route.split(" ")[1] || t.route,
    slug: t.slug,
    name: t.name,
    description: t.description || "",
    ...(Array.isArray(t.aliases) && t.aliases.length ? { aliases: t.aliases } : {}),
    category: t.category,
    tags: t.tags || [],
    price: prices?.[t.slug] ?? parsePrice(t.price),
    // The same field every remote row carries, so one rule reads every row.
    priceKnown: priceToMicroUsd(t.price) != null,
  }));
  return {
    origin: LOCAL_SELLER,
    displayName: walletName ? `Agent402.Tools (${walletName})` : "Agent402.Tools",
    homepage: baseUrl,
    network,
    // Every rail this host settles on (CAIP-2) — same shape crawled sellers get
    // from their 402 accepts, so the marketplace roster's Chain column renders
    // us like any other seller instead of an empty dash.
    networks: RAILS.map((r) => r.caip2),
    toolCount,
    tools,
    fetchedAt: Date.now(),
    local: true,
  };
}

// Canonical functional taxonomy for the ecosystem supply mix. Crawled sellers
// set `category = tags[0]` verbatim (see buildManifestTools), which fragments
// into hundreds of raw tags and dumps every untagged tool into "other". This
// classifier maps each tool to ONE closed-set functional bucket by keyword, so
// the market-pulse supply mix is meaningful. Deterministic (no LLM). Ordered
// MOST-SPECIFIC first — first match wins (defi before crypto so "swap on Base"
// is defi; research before ai so arXiv is research; health before utility so a
// BMI calc is health). Deliberately NOT keyed on base/mainnet/agent/x402/usdc —
// those appear in nearly every listing and would swallow everything.
//
// The haystack is name + description + tags + route + slug, TOKENIZED: most
// crawled tools come from a seller's openapi.json where description/tags are
// empty and the only signal is a terse summary and a token-rich path
// (/v1/bulk/dns, /v1/amazon/products/price). tokenize() splits camelCase,
// snake_case, kebab, and path separators into words so those path tokens match
// (verified against real seller specs — cuts "other" ~30%->~19% on that
// corpus). Patterns must match the TOKENIZED form: no hyphens/underscores,
// "on-chain" -> "on chain". Only the market-pulse view uses this; the raw
// `category` field is untouched for find/search/category pages.
const ECOSYSTEM_CATEGORY_RULES = [
  // Document work before the subject words it carries ("tables from a PDF
  // invoice" is documents, not finance; OCR "extracts" text but is not search).
  ["documents",  /\b(ocr|optical character|scanned (images?|documents?|pages?|pdfs?)|pdfs? (to|into) (markdown|text|html|json|csv)|(extract|parse|convert)\w* (\w+ ){0,4}(from |of )?(an? |the )?pdfs?|pdf (parse|parser|parsing|extract\w*|tables?|to))\b/],
  ["defi",       /\b(defi|swap|dex|liquidity|perp(etual|s)?|hyperliquid|lending|yield|amm|slippage|aggregator route|best route)\b/],
  ["crypto",     /\b(btc|bitcoin|eth|ethereum|solana|\bsol\b|xrp|erc ?20|onchain|on chain|wallet|\bens\b|\btx\b|transaction hash|chain id|market cap|gainers|losers|coingecko|coinbase|crypto|blockchain|staking|\bnft\b|token price|gas price|gwei)\b/],
  ["finance",    /\b(forex|exchange rate|currenc(y|ies)|\bfx\b|stock|equit(y|ies)|\bsec\b|financ(e|ial|ials)|earnings|treasury|bond|macro|\bgdp\b|inflation|ticker|dividend|options? (chain|chains|contracts?|pricing|prices?|greeks|flow|expir\w*)|strike price|implied volatility|volatility|invoice)\b/],
  // A code to scan before the shop words it encodes ("QR code for a product").
  ["utility",    /\b(qr|barcode)\b/],
  ["commerce",   /\b(amazon|\basin\b|product|shopping|ecommerce|walmart|\bebay\b|price check|retail|catalog|\bsku\b|merchant)\b/],
  ["social",     /\b(twitter|tweet|x com|reddit|subreddit|linkedin|farcaster|telegram|instagram|tiktok|youtube|social)\b/],
  ["research",   /\b(arxiv|scientif|literature|preprint|academ|papers?|citation|longevity|research|grant)\b/],
  ["ai",         /\b(\bllm\b|\bgpt\b|openai|grok|claude|gemini|text to speech|\btts\b|speech|image generation|generate image|image gen|embedding|inference|transcri|summari|rerank|prompt|completion)\b/],
  ["jobs",       /\b(jobs?|indeed|glassdoor|ziprecruiter|hiring|recruit|vacanc|career)\b/],
  ["people",     /\b(people search|person research|enrichment|dossier|public records|whois|\bkyc\b|\bkyb\b|background check|contact info|email lookup|email validate|email verif|phone lookup|reverse)\b/],
  ["security",   /\b(ransomware|0day|zero day|exploit|vulnerab|threat intel|darkweb|dark web|malware|phishing|breach|\bcve\b|sanction)\b/],
  ["news",       /\b(news|headlines|press release|breaking|journalis)\b/],
  // Converting units before the quantity words ("temperature" is a weather word).
  ["utility",    /\b(units? (convert\w*|conversion)|convert\w* (\w+ ){0,5}units?)\b/],
  ["weather",    /\b(weather|forecast|temperature|climate|precipitation|humidity)\b/],
  ["maps",       /\b(maps?|geocod|geolocat|places|directions|routing|distance matrix)\b/],
  ["search",     /\b(search|retrieval|scrape|scraping|crawl|serper|\bexa\b|firecrawl|web data|extract|\bserp\b)\b/],
  ["email",      /\b(email|smtp|imap|inbox|mailbox|send mail|\bsms\b|messaging)\b/],
  ["seo",        /\b(\bseo\b|keyword|backlink|serp rank|domain authority)\b/],
  ["sports",     /\b(sports?|\bnba\b|\bnfl\b|soccer|odds|betting|fixtures)\b/],
  ["media",      /\b(image|photo|video|audio|music|face detection|object detection|celebrity|render|design|logo|favicon|screenshot|vision|\bstem\b|media|thumbnail)\b/],
  ["documents",  /\b(\bpdf\b|docx?|office|spreadsheet|markdown|document)\b/],
  ["dev",        /\b(code|python|javascript|sandbox|\be2b\b|browser|browserbase|repo|github|gitlab|\bgit\b|compile|execution|runtime|regex|api spec|openapi|webhook|deploy)\b/],
  ["travel",     /\b(flight|aviation|airline|hotel|maritime|marine|trucking|shipping|logistics|supply chain|freight|vessel|voyage)\b/],
  ["realestate", /\b(real estate|property|housing|mortgage|zillow|rent(al)?|listing agent)\b/],
  ["insurance",  /\b(insurance|claims|policy|underwrit|actuar)\b/],
  ["health",     /\b(\bbmi\b|\bbmr\b|\bbac\b|\bbsa\b|medical|clinical|drug|\bfda\b|dose|dosage|pregnan|gestational|due date|health|disease|symptom|\bicd\b|calorie|body mass|metabolic)\b/],
  ["utility",    /\b(json|csv|hash|base64|encode|decode|timezone|datetime|uuid|\bdiff\b|color|isbn|calc|calculator|conversion|convert|\bqr\b|barcode|combinatoric|dilution)\b/],
  ["infra",      /\b(\bdns\b|\bip\b|geoip|network lookup|uptime|monitoring|status page|\bssl\b|certificate|ping|traceroute)\b/],
];

/** The category key a seller wrote, when it is exactly one of ours
 *  (case-insensitive; "other" is a fallback, not a category); else null. */
const OUR_CATEGORY_NAMES = new Set(ECOSYSTEM_CATEGORY_RULES.map(([cat]) => cat));
export function ourCategoryName(category) {
  if (typeof category !== "string" || category.length > 24) return null;
  const k = category.toLowerCase();
  return OUR_CATEGORY_NAMES.has(k) ? k : null;
}

// Split camelCase / snake_case / kebab / path separators into space-delimited
// words and lowercase, so terse openapi tokens in a route or operationId become
// matchable words ("get_v1_bulk_dns" -> "get v1 bulk dns", "getTokenPrice" ->
// "get token price"). Patterns above assume this normalized form.
function tokenizeForCategory(s) {
  return String(s || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-/{}.]+/g, " ")
    .toLowerCase();
}

/**
 * Map one crawled tool to a canonical functional category (closed set). No
 * raw-tag passthrough — an unmatched tool is "other", not its own singleton
 * bucket (which would just relocate the fragmentation). Reads name +
 * description + tags + route + slug so terse openapi tools classify on their
 * path when summary/description are empty.
 */
// The classifier reads the row's text (`raw`) and nothing else: its verdict is
// kept under a SHA-256 digest of that text, so a crawl that stores the same
// text again runs no rule (keptAnswers; a category is no security verdict, but
// the full digest keeps two texts from ever sharing one).
const categoryVerdicts = keptAnswers(LISTING_VERDICTS_MAX);
export function classifyEcosystemCategory(t) {
  const raw = `${t?.name || ""} ${t?.description || ""} ${(t?.tags || []).join(" ")} ${t?.route || ""} ${t?.slug || ""}`;
  return categoryVerdicts.read(textDigest(raw), () => classifyRawCategory(raw));
}
function classifyRawCategory(raw) {
  // Include BOTH the raw lowercased text AND the tokenized form: tokenizing
  // splits path tokens into matchable words but also splits compound brand
  // names (LinkedIn -> "linked in", GitHub -> "git hub"), so keep the raw text
  // too or those keywords stop matching.
  const hay = `${raw.toLowerCase()} ${tokenizeForCategory(raw)}`;
  for (const [cat, re] of ECOSYSTEM_CATEGORY_RULES) if (re.test(hay)) return cat;
  return "other";
}

// Per-category tool counts are dominated by a handful of giant auto-generated
// catalogues (one seller alone lists 10k tools, ~30% of the whole crawl, almost
// all in one bucket). Counting DISTINCT SELLERS is the primary dominance guard,
// but the secondary `tools` figure still let one catalogue skew a category. Cap
// each seller's contribution to any one category's tool count so `tools`
// measures breadth of supply, not one operator's catalogue size. The true,
// uncapped total is still reported as `toolsIndexed` — nothing is hidden.
const MAX_TOOLS_PER_SELLER_PER_CATEGORY = 50;

// One crawl entry's tool count per category. Classifying is the expensive part
// (every tool's text against every rule), and an entry's tools change only when
// the crawler replaces the entry object, so the counts are kept per object.
const entryCategories = new WeakMap();
function entryCategoryCounts(v) {
  let perCat = entryCategories.get(v);
  if (perCat) return perCat;
  perCat = new Map();
  for (const t of v.tools) {
    const c = classifyEcosystemCategory(t);
    perCat.set(c, (perCat.get(c) || 0) + 1);
  }
  entryCategories.set(v, perCat);
  return perCat;
}

/**
 * Pure aggregation of the supply mix from a list of crawl-cache entries. Kept
 * separate from `ecosystemMarket` (which reads the module-private cache) so it
 * can be unit-tested with synthetic entries, including a single giant seller.
 * `tools` is the TRUE uncapped tool total; per-category `tools` is capped at
 * `capPerSeller` per seller so no one catalogue dominates.
 */
export function aggregateEcosystemSupply(entries, { limit = 12, capPerSeller = MAX_TOOLS_PER_SELLER_PER_CATEGORY } = {}) {
  let sellers = 0, tools = 0;
  const catSellers = new Map();
  const catTools = new Map();
  for (const v of entries) {
    if (v.error || !Array.isArray(v.tools) || !v.tools.length) continue;
    sellers++;
    tools += v.tools.length; // true, uncapped
    const perCat = entryCategoryCounts(v);
    for (const [c, n] of perCat) {
      catTools.set(c, (catTools.get(c) || 0) + Math.min(n, capPerSeller));
      catSellers.set(c, (catSellers.get(c) || 0) + 1);
    }
  }
  const categories = [...catSellers.keys()]
    .map((category) => ({ category, sellersOffering: catSellers.get(category), tools: catTools.get(category) || 0 }))
    .sort((a, b) => b.sellersOffering - a.sellersOffering || b.tools - a.tools)
    .slice(0, limit);
  return { sellers, tools, categories, toolsCapPerSeller: capPerSeller };
}

/**
 * Cross-provider market supply mix: how the whole x402 ecosystem's tool
 * catalogue breaks down by canonical category, aggregated over every crawled
 * seller's manifest (NOT Agent402's own catalogue — the crawler cache is remote
 * sellers only). Counts DISTINCT SELLERS per category, and caps each seller's
 * per-category tool contribution (see MAX_TOOLS_PER_SELLER_PER_CATEGORY) so one
 * big catalogue can't dominate. Reads the in-memory crawl cache — no network.
 * Powers the x402-market-pulse tool's supply side (demand comes from the
 * on-chain leaderboard).
 */
// The aggregate walks every crawled origin and classifies every one of its
// tools with regexes, and the walk grows with the index. It is a market
// picture, not a per-call read, so it is memoized and never computed on the
// caller's turn of the event loop: the build classifies in slices of at most
// MARKET_SLICE_MS (by tool, so one giant catalogue is spread over many turns),
// concurrent callers share one build, and past MARKET_MEMO_TTL_MS the last
// picture is served while one rebuild runs. Per-entry counts are kept
// (entryCategoryCounts), so a rebuild classifies only re-crawled sellers. The
// boot builds it once the warm start lands, so no buyer waits for the first.
const MARKET_MEMO_TTL_MS = 15 * 60_000;
const MARKET_SLICE_MS = 20;
export const MARKET_DEFAULT_LIMIT = 12;
let marketMemo = { at: 0, limit: null, value: null, version: -1 };
const marketRefresh = new Map(); // limit -> the build running for it
let marketTtlMs = MARKET_MEMO_TTL_MS;
/** Test hook: shorten (or reset) the memo TTL; clears the memo. */
export function __setMarketMemoTtl(ms) { marketTtlMs = Number.isFinite(ms) && ms >= 0 ? ms : MARKET_MEMO_TTL_MS; marketMemo = { at: 0, limit: null, value: null, version: -1 }; marketRefresh.clear(); }
async function refreshEcosystemMarket(limit) {
  const entries = [...cache.values()];
  const version = cacheVersion;
  // Slices of the shared background turn, capped at MARKET_SLICE_MS; each
  // slice classifies at least the tool it reached before it reads the clock.
  let until = sharedSliceUntil(MARKET_SLICE_MS);
  const yieldDue = () => performance.now() >= until;
  const nextTurn = async () => { await new Promise((r) => setImmediate(r)); until = sharedSliceUntil(MARKET_SLICE_MS); };
  for (const v of entries) {
    if (v.error || !Array.isArray(v.tools) || !v.tools.length || entryCategories.has(v)) continue;
    const perCat = new Map();
    for (const t of v.tools) {
      const c = classifyEcosystemCategory(t);
      perCat.set(c, (perCat.get(c) || 0) + 1);
      if (yieldDue()) await nextTurn();
    }
    entryCategories.set(v, perCat);
  }
  // Every entry is classified now, so the one pass below only adds counts.
  const value = aggregateEcosystemSupply(entries, { limit });
  marketMemo = { at: Date.now(), limit, version, value };
  return value;
}
function startMarketRefresh(limit) {
  let build = marketRefresh.get(limit);
  if (!build) { build = refreshEcosystemMarket(limit).finally(() => { marketRefresh.delete(limit); }); marketRefresh.set(limit, build); }
  return build;
}
export async function ecosystemMarket({ limit = MARKET_DEFAULT_LIMIT } = {}) {
  const held = marketMemo.value && marketMemo.limit === limit;
  if (held && Date.now() - marketMemo.at < marketTtlMs) return marketMemo.value;
  if (held) {
    // Stale: hand back the last picture now, rebuild once in the background.
    const last = marketMemo.value;
    startMarketRefresh(limit).catch(() => {});
    return last;
  }
  // Nothing memoized for this limit yet: wait for the shared build, which
  // yields between slices, so other requests keep being served meanwhile.
  return startMarketRefresh(limit);
}

/**
 * Per-seller detail: the crawled entry PLUS its full tool list. Exists so a
 * seller disputing their count can see exactly which rows we hold (the
 * 2026-07-27 "72 tools vs my 42 APIs" escalation was undiagnosable from
 * /api/index, which carries only the count). Matches by full origin or bare
 * host, case-insensitive. Returns null when unknown.
 */
/** Lightweight routable-seller list for the find->seller bridge: origin,
 *  host and toolCount only - deliberately NO third-party display text, so a
 *  consumer can attach it to agent-facing responses without inheriting the
 *  listing-injection surface. Cheap: one pass over the in-memory cache. */
/** Origins whose live 402 (probed by OUR x402 crawl, no extra request)
 *  carried an MPP `WWW-Authenticate: Payment` challenge - dual-stack sellers
 *  detected automatically, no registry needed. Feeds the MPP index as a third
 *  seed source (src/mpp-index.js discoverFromX402Crawl). */
export function mppDualStackOrigins() {
  const out = [];
  for (const [origin, v] of cache.entries()) {
    if (v?.paywall?.mpp === true) out.push(origin);
  }
  return out;
}

/**
 * Every EVM payTo any known origin advertises on `network`, mapped to the
 * origins advertising it: crawled cache entries (routable or not, error or
 * not - a seller whose probe failed still told us its address, and since
 * 2026-09-22 so did its own live 402) plus the registry-synthesized tools (the Bazaar lists payTo per resource, so a
 * Bazaar-listed seller we could never crawl is still attributable). The
 * discovery-gap report matched merchants against ROUTABLE sellers only, so
 * every known-but-unroutable origin counted as a blind spot. Attribution and
 * routability are different questions. Keys are lowercased addresses.
 */
export function allPayToOrigins(network = "eip155:8453") { return runSteps(payToOriginsSteps(network)); }
/** allPayToOrigins across event-loop turns: the same Map, built from the
 *  entries held when it starts. For the scheduled scans (the Base board). */
export function allPayToOriginsAsync(network = "eip155:8453") { return runSlicedAsync(payToOriginsSteps(network)); }

// The payTo scans walk every tool row the index holds (about 280k on
// production's index): 55-105 ms each on a fast machine and several times
// that on the production container, once per chain per board refresh. Each
// is one generator, run in one turn (runSteps) or in slices (runSlicedAsync),
// so the two forms cannot drift. A step ends every PAYTO_SCAN_STEP rows,
// counted across origins, since one origin can list 100k tools.
const PAYTO_SCAN_STEP = 2000;
let payToScanRows = 0; // rows the payTo scans have read, for the step pin
/** Test hook: tool rows the payTo scans have read so far. */
export function _payToScanRowsForTest() { return payToScanRows; }
/** Test hook: one scan's generator, so a test can count rows per step. */
export function _payToScanStepsForTest(kind, network) {
  return kind === "origins" ? payToOriginsSteps(network) : kind === "prices" ? payToPricesSteps(network) : solanaPayToOriginsSteps();
}
// [origin, rows] pairs, crawled entries first and then the registry rows: the
// order the one-pass loops read them. Taken once, so a sliced scan reads the
// entries held when it started (entries are replaced, never mutated).
function payToScanSources(withBazaar) {
  const out = [];
  for (const [origin, v] of cache.entries()) out.push([origin, v?.tools || []]);
  if (withBazaar) for (const [origin, arr] of bazaarToolsByOrigin.entries()) out.push([origin, arr || []]);
  return out;
}
function* payToRowSteps(sources, visit) {
  let budget = PAYTO_SCAN_STEP;
  for (const [origin, rows] of sources) {
    for (let i = 0; i < rows.length; i++) {
      payToScanRows++;
      visit(rows[i], origin);
      if (--budget === 0) { budget = PAYTO_SCAN_STEP; yield; }
    }
  }
}
// Each scan's Map also carries `verified`: Map(payTo -> Set(origins)) of the
// crawled origins whose OWN 402 (live or origin source, never a registry row)
// named that payTo. A board serves a wallet under one of those hosts only
// (src/listing-text.js serveSellerRow); a registry row's resource host is the
// seller's own writing.
const addPayToOrigin = (map, k, origin) => { let set = map.get(k); if (!set) { set = new Set(); map.set(k, set); } set.add(origin); };
const ownCrawledPayTo = (t, net, origin) => cache.has(origin) && ownPayToSource(payToSourceOf(t, net));
function* payToOriginsSteps(network) {
  const out = new Map(), verified = new Map();
  yield* payToRowSteps(payToScanSources(true), (t, origin) => {
    const addr = t?.payToByNetwork?.[network];
    if (typeof addr !== "string" || !HEX_ADDRESS.test(addr)) return;
    const k = addr.toLowerCase();
    addPayToOrigin(out, k, origin);
    if (ownCrawledPayTo(t, network, origin)) addPayToOrigin(verified, k, origin);
  });
  // Not enumerable: the Map compares and copies as the attribution map it is.
  Object.defineProperty(out, "verified", { value: verified });
  return out;
}

/** The listing prices our own crawl knows per payTo on `network`: Map(lowercased
 *  wallet -> Set(micro-dollars)). Read by the Base leaderboard for wallets the
 *  Bazaar does not list (sellers found through our crawl, PayAI's catalog and
 *  self-registration), whose transfers could otherwise never be matched to a
 *  price the seller publishes. Crawled rows only: a Bazaar-listed wallet keeps
 *  the Bazaar's own prices (mergeCrawledWallets does not touch those rows).
 *  A route marked free, or with no readable price, contributes nothing. */
export function allPayToPrices(network = "eip155:8453") { return runSteps(payToPricesSteps(network)); }
/** allPayToPrices across event-loop turns (the same Map). */
export function allPayToPricesAsync(network = "eip155:8453") { return runSlicedAsync(payToPricesSteps(network)); }
function* payToPricesSteps(network) {
  const out = new Map();
  yield* payToRowSteps(payToScanSources(false), (t) => {
    const addr = t?.payToByNetwork?.[network];
    if (typeof addr !== "string" || !HEX_ADDRESS.test(addr) || t.paid === false) return;
    const micro = priceToMicroUsd(t.price);
    if (!(micro > 0)) return;
    const k = addr.toLowerCase();
    let set = out.get(k);
    if (!set) { set = new Set(); out.set(k, set); }
    set.add(micro);
  });
  return out;
}

/** Solana twin of allPayToOrigins: mainnet-label payTos (base58) -> origins.
 *  The Solana leaderboard's scan list (src/solana-leaderboard.js). */
export const SOLANA_MAINNET_LABELS = new Set(["solana:5eykt4usfv8p8njdtrepy1vzqkqzkvdp", "solana", "solana-mainnet", "solana-mainnet-beta"]);
export function allSolanaPayToOrigins() { return runSteps(solanaPayToOriginsSteps()); }
/** allSolanaPayToOrigins across event-loop turns (the same Map). */
export function allSolanaPayToOriginsAsync() { return runSlicedAsync(solanaPayToOriginsSteps()); }
function* solanaPayToOriginsSteps() {
  const out = new Map(), verified = new Map();
  yield* payToRowSteps(payToScanSources(true), (t, origin) => {
    for (const [net, addr] of Object.entries(t?.payToByNetwork || {})) {
      if (!SOLANA_MAINNET_LABELS.has(String(net).toLowerCase()) || !solanaAddressOk(addr)) continue;
      addPayToOrigin(out, addr, origin);
      if (ownCrawledPayTo(t, net, origin)) addPayToOrigin(verified, addr, origin);
    }
  });
  // Not enumerable: the Map compares and copies as the attribution map it is.
  Object.defineProperty(out, "verified", { value: verified });
  return out;
}

// Rebuilt from the whole crawl cache (alias detection plus a projection of
// every routable seller), and read two or more times by every /api/find and
// /api/route call. On production's cache that rebuild is far from free, and a
// burst of searches spent the event loop on it (2026-09-25: 3-18 s stalls that
// timed out payment relays). Memoized briefly; a change in the cache size
// invalidates at once, and the TTL bounds how stale a changed entry can read.
const ROUTABLE_SUMMARY_TTL_MS = Number(process.env.ROUTABLE_SUMMARY_TTL_MS) || 30_000;
let routableSummaryMemo = null; // { at, size, out }
export function routableSellerSummaries() {
  if (!removalsKnown()) return Object.freeze([]); // fail closed until the removal list is read (not memoized)
  const now = Date.now();
  if (routableSummaryMemo && routableSummaryMemo.size === cache.size && now - routableSummaryMemo.at < ROUTABLE_SUMMARY_TTL_MS) return routableSummaryMemo.out;
  const out = buildRoutableSellerSummaries();
  routableSummaryMemo = { at: now, size: cache.size, out: Object.freeze(out) };
  return routableSummaryMemo.out;
}
export function __resetRoutableSummaryMemoForTest() { routableSummaryMemo = null; }

// The seller lookup the search surfaces read (src/seller-lookup.js): Maps over
// every held seller (host, parent host, name, payTo), rebuilt in slices once
// the cache has changed and SELLER_LOOKUP_REBUILD_MS has passed since the last
// build, never on a reader's turn. A reader gets the last built index (a
// seller stored since reads after the next build) and, until the first build
// ends, `ready: false`.
const SELLER_LOOKUP_REBUILD_MS = Math.max(1000, Number(process.env.SELLER_LOOKUP_REBUILD_MS) || 60_000);
let sellerLookupIdx = null; // { index, version, at }
let sellerLookupBuild = null;
/** Start a sliced rebuild of the seller lookup when one is due; the promise of the build in flight. */
export function warmSellerLookup({ force = false } = {}) {
  if (sellerLookupBuild) return sellerLookupBuild;
  if (!removalsKnown()) return Promise.resolve(null);
  const version = cacheVersion;
  if (!force && sellerLookupIdx && (sellerLookupIdx.version === version || Date.now() - sellerLookupIdx.at < SELLER_LOOKUP_REBUILD_MS)) return Promise.resolve(sellerLookupIdx);
  const pairs = [...cache.entries()];
  sellerLookupBuild = runSlicedAsync(sellerLookupBuildSteps(pairs, { skip: (origin, v) => isSelfSeller(origin, { redirectedTo: v?.redirectedTo }) }))
    .then((index) => { sellerLookupIdx = { index, version, at: Date.now() }; return sellerLookupIdx; })
    .catch((e) => { console.warn(`[x402-index] seller lookup build failed: ${String(e?.message || e).slice(0, 120)}`); return sellerLookupIdx; })
    .finally(() => { sellerLookupBuild = null; });
  return sellerLookupBuild;
}
/**
 * The `seller` block for a lookup-shaped query that names an indexed seller
 * (src/seller-lookup.js), or null when the query is not one or no seller
 * matches. `miss` is
 * whether the tool answer missed: a name is read only then. Two Map reads;
 * a due rebuild is started, never awaited.
 */
export function sellerLookupBlock(query, { baseUrl = "", miss = true } = {}) {
  const shape = sellerLookupShape(query);
  // A host or an address is a lookup whatever the tools answer; a name is
  // read only when no tool answers it (a word may be a task).
  if (!shape || (!miss && shape.kind === "name")) return null;
  if (!removalsKnown()) return null;
  if (!sellerLookupIdx || sellerLookupIdx.version !== cacheVersion) warmSellerLookup();
  if (!sellerLookupIdx) return null;
  // "Not in the index" only from an index that has been read.
  const found = sellerLookupSlot(sellerLookupIdx.index, shape);
  // A seller removed or dropped since the build is not named (at most
  // ORIGINS_PER_KEY reads): the lookup never shows one ?seller= no longer does.
  const held = found ? found.origins.filter((o) => cache.has(o) && !isRemovedOrigin(o)) : [];
  const slot = held.length ? { origins: held, count: Math.max(held.length, found.count - (found.origins.length - held.length)) } : null;
  // A host or address that names no indexed seller (a token contract, a mint,
  // a site) is answered as any other query: no block, so a miss is recorded
  // and the outside-route check runs. Only a match is a seller lookup.
  if (!slot) return null;
  return sellerBlock({ shape, slot, baseUrl });
}
/** Test hook: drop the built lookup. */
export function _resetSellerLookupForTest() { sellerLookupIdx = null; }
// One seller's summary row depends only on its origin and its crawl entry, and
// the crawler replaces an entry object rather than editing it, so the row is
// kept per entry: a rebuild projects only the sellers re-crawled since the
// last one (the projection walks every tool's payTo).
const routableRowByEntry = new WeakMap(); // entry -> { origin, row }
let routableRowBuilds = 0;
/** How many seller summary rows have been projected (a rebuild over unchanged entries projects none). */
export function _routableRowBuildsForTest() { return routableRowBuilds; }
function buildRoutableSellerSummaries() { return runSteps(routableSummarySteps()); }
/** Build the seller summaries in slices and memoize them: the boot's warm,
 *  so the first search does not project every seller in its own turn. */
export async function warmRoutableSellerSummaries() {
  if (!removalsKnown()) return;
  const size = cache.size;
  const out = await runSlicedAsync(routableSummarySteps());
  if (cache.size === size) routableSummaryMemo = { at: Date.now(), size, out: Object.freeze(out) };
}
function* routableSummarySteps() {
  const out = [];
  // The alias walk in steps too, so the sliced warm does not take it in one turn.
  const aliasOrigins = yield* computeAliasOriginsSteps(cache);
  yield;
  let walked = 0;
  for (const [origin, v] of [...cache.entries()]) {
    if (++walked % SNAPSHOT_YIELD_SELLERS === 0) yield;
    if (v?.error || !isRoutable(v) || aliasOrigins.has(origin)) continue;
    // The crawler can discover and cache the real, publicly-registered
    // agent402.tools origin regardless of what BASE_URL this instance is
    // configured with (see indexSnapshot's identical guard) - this feeds
    // agent-facing find/route responses, so a self-entry here isn't just a
    // display artifact, it's "here's a third-party alternative" pointing
    // right back at the same server. No baseUrl parameter is threaded
    // through this function's many call sites, so this checks the
    // well-known domain only (the scenario that's actually been observed),
    // not a dynamic instance-specific one.
    if (isSelfSeller(origin, { redirectedTo: v?.redirectedTo })) continue;
    const kept = v && typeof v === "object" ? routableRowByEntry.get(v) : undefined;
    if (kept && kept.origin === origin) { out.push(kept.row); continue; }
    let host = "";
    try { host = new URL(origin).host.toLowerCase(); } catch { continue; }
    // The payTo fields, walked in steps (one seller can list 100k tools).
    const payFields = yield* sellerPayToFieldsSteps([v.tools || []]);
    const row = {
      origin,
      host,
      ...(sellerPrefixOf(origin) ? { pathPrefix: sellerPrefixOf(origin) } : {}),
      toolCount: v.tools?.length || manifestToolCount(v.manifest),
      toolsTotal: sellerToolsTotal(v, manifestToolCount(v.manifest)),
      toolsCapped: v.toolsCapped === true,
      // Did the origin ever answer us, or is this a registry listing about it?
      originResponded: v.originResponded !== false,
      // Rides with originResponded on ALL THREE accessors on purpose: this
      // file has twice shipped a field present on two of three, which is
      // inert on whichever surface happens to render.
      discoveryPath: v.discoveryPath || null,
      // payTo per advertised network, so callers can join an origin to on-chain
      // settlements it received. Read from every surface that states one: the
      // origin's OWN live 402 (enrichLiveQuotes), its manifest accepts or
      // service-wide payment block, and facilitator discovery-registry items.
      // The first two are the origin's own word about where it is paid, which
      // is the address the router would pay and therefore own evidence; a
      // wallet an origin merely NAMES in someone else's listing stays bound to
      // that listing (src/evidence-binding.js decides what it may inherit).
      //
      // Omitting it silently broke the router's chain-derived proven-ness join:
      // baseNetworkPayTo() returned null for every seller, so the evidence
      // source contributed nothing, always, and looked identical to "no data".
      // The origin's own address first per network (sellerPayToByNetwork).
      payToByNetwork: payFields.payToByNetwork,
      // Every advertised payTo, not just the first (see allPayTosByNetwork).
      payTosByNetwork: payFields.payTosByNetwork,
      evmDomainByNetwork: payFields.evmDomainByNetwork,
    };
    routableRowBuilds++;
    if (v && typeof v === "object") routableRowByEntry.set(v, { origin, row });
    out.push(row);
  }
  return out;
}

// Every distinct payTo a tool list advertises, per network. The `payToByNetwork`
// fields elsewhere are first-wins single strings and must stay that way (the
// router's proven-ness join and the market pages index them directly), but
// first-wins DISCARDS every payee after the first - and an origin that gives
// each author their own revenue split legitimately advertises many. Measured on
// a live seller 2026-08-06: 236 paid routes, 22 authors, 22 distinct payTo, of
// which the index kept one. Case-exact, since folding base58/base32 or
// checksummed EVM addresses merges distinct payees (same rule as src/payer.js).
/** First advertised EIP-712 domain per EVM network across a tool list, the
 *  seller-level twin of payToByNetwork (first seen per network wins). */
function evmDomainUnion(tools) {
  const acc = {};
  for (const t of tools || []) addEvmDomain(acc, t);
  return acc;
}
function addEvmDomain(acc, t) {
  const m = t?.evmDomainByNetwork;
  if (!m) return;
  for (const net in m) {
    if (!Object.hasOwn(m, net)) continue;
    const obs = m[net];
    if (!acc[net] && obs && typeof obs === "object" && typeof obs.asset === "string" && typeof obs.name === "string") acc[net] = { asset: obs.asset, name: obs.name };
  }
}

export function allPayTosByNetwork(tools) {
  return (tools || []).reduce((acc, t) => { addPayTos(acc, t); return acc; }, {});
}
function addPayTos(acc, t) {
  const m = t?.payToByNetwork;
  if (!m) return;
  for (const net in m) {
    if (!Object.hasOwn(m, net)) continue;
    const addr = m[net];
    const seen = (acc[net] ||= []);
    if (!seen.includes(addr) && seen.length < 200) seen.push(addr);
  }
}
/** Every advertised payee per network as a public answer serves it: a row an
 *  earlier build stored is read by today's rules, each network and each payee
 *  by structure (servableNetwork, payeeAddressOk). The raw fold
 *  (allPayTosByNetwork) stays the service key's input. */
export function servedPayTosByNetwork(byNetwork) {
  const out = {};
  for (const [net, list] of Object.entries(byNetwork || {})) {
    if (!servableNetwork(net) || !Array.isArray(list)) continue;
    const kept = list.filter((addr) => payeeAddressOk(net, addr));
    if (kept.length) out[net] = kept;
  }
  return out;
}

// The three seller-level payTo fields over row lists read in order, in one
// walk with a step every SELLER_FIELDS_STEP rows: one seller can list 100k
// tools, and a listing row built for it in one turn held the loop 190 ms
// here. Each field is what its function above returns for the lists joined.
const SELLER_FIELDS_STEP = 256; // 2,000 rows of payee folds ran a step 7 to 10 ms
let sellerFieldSteps = 0; // steps taken, for the step pin
/** Test hook: steps the seller-field walks have taken so far. */
export function _sellerFieldStepsForTest() { return sellerFieldSteps; }
let sellerFieldRows = 0; // rows the seller-field walks have read
/** Test hooks: rows read by the seller-field walks, and the two builders that
 *  run them as generators, so a test can count rows per step. */
export function _sellerFieldRowsForTest() { return sellerFieldRows; }
export function _indexSnapshotStepsForTest(ctx) { return indexSnapshotSteps(ctx); }
export function _routableSummaryStepsForTest() { return routableSummarySteps(); }
function* sellerPayToFieldsSteps(lists) {
  const own = {}, registry = {}, payTos = {}, domains = {};
  let n = 0;
  for (const list of lists) {
    for (const t of list) {
      addSellerPayTo(own, registry, t);
      addPayTos(payTos, t);
      addEvmDomain(domains, t);
      sellerFieldRows++;
      if (++n % SELLER_FIELDS_STEP === 0) { sellerFieldSteps++; yield; }
    }
  }
  return { payToByNetwork: { ...registry, ...own }, payTosByNetwork: servedPayTosByNetwork(payTos), evmDomainByNetwork: domains };
}
// The listing row's other tool-derived fields, in steps the same way: the
// network union over the crawled rows then the registry rows (flatMap's
// reading of each row's list), the first valid Stellar and Algorand payTo in
// that order, and the paid count when any crawled row carries a paid flag.
function* sellerListingFieldsSteps(tools, bazaarRows) {
  const networks = new Set();
  let stellar = null, algorand = null, flagged = false, paid = 0, n = 0;
  for (let l = 0; l < 2; l++) {
    for (const t of l === 0 ? tools : bazaarRows) {
      if (l === 0) {
        if (t.paid !== undefined) flagged = true;
        if (t.paid !== false) paid++;
      }
      const ns = t.networks || [];
      if (Array.isArray(ns)) { for (const x of ns) if (servableNetwork(x)) networks.add(x); } else if (servableNetwork(ns)) networks.add(ns);
      if (stellar === null && stellarAddressOk(t.stellarPayTo)) stellar = t.stellarPayTo;
      if (algorand === null && algorandAddressOk(t.algorandPayTo)) algorand = t.algorandPayTo;
      sellerFieldRows++;
      if (++n % SELLER_FIELDS_STEP === 0) { sellerFieldSteps++; yield; }
    }
  }
  return { networks: [...networks], stellarWallet: stellar, algorandWallet: algorand, paidToolCount: flagged ? paid : undefined };
}

// How many of a seller's tools one detail response carries. Bounded because a
// single origin can publish thousands and this endpoint is free; the number is
// published on the response so the bound is never mistaken for the catalogue.
export const SELLER_TOOLS_CAP = 500;

// A detail row's own text fields, as sellerDetail serves them: the input of
// its listing screen, shared with the store-time prewarm (prewarmSellerServe),
// which reads them without building the whole detail.
function detailRowText(t) {
  return {
    method: t.method || null,
    route: t.route || null,
    slug: t.slug || null,
    name: t.name || null,
    description: t.description || null,
    tags: Array.isArray(t.tags) && t.tags.length ? t.tags : undefined,
  };
}
export function sellerDetail(originOrHost) {
  // One matcher for every lookup (findSellerKey): an exact key, or a host. A
  // path seller is found by its prefixed URL.
  const key = findSellerKey(originOrHost);
  if (!key) return null;
  for (const [origin, v] of cache.entries()) {
    if (origin === key) return sellerDetailOf(origin, v);
  }
  return null;
}
/** sellerDetail's answer for the stored entry `v` of `origin` (also run, on a
 *  synthetic entry no lookup reaches, by warmSellerServeCode). */
function sellerDetailOf(origin, v) {
  // The router's delivery outcomes per route, read once for the rows below.
  const deliveryRoutes = sellerDeliveryRoutes(origin);
  const detail = {
    origin,
    // Present only for a path seller, so a bare origin's detail is unchanged.
    ...(sellerPrefixOf(origin) ? { pathPrefix: sellerPrefixOf(origin) } : {}),
    displayName: v.manifest?.name || origin.replace(/^https?:\/\//, ""),
    homepage: v.manifest?.homepage || origin,
    // The routes this lookup returns, counted. It used to fall back to the
    // manifest's own capabilities.tools when we held no rows, so a seller
    // whose one route we had dropped read "toolCount 1, toolsReturned 0".
    // The seller's own figure is still published, under its own name, when
    // it differs from what we hold.
    toolCount: (v.tools || []).length,
    // The count the listing held and whether the index cut it at the
    // per-seller cap (src/seller-tool-cap.js), with the cap and its legend:
    // a seller auditing the row reads why toolCount is under its own count.
    toolsTotal: sellerToolsTotal(v),
    toolsCapped: v.toolsCapped === true,
    toolCap: SELLER_TOOL_CAP,
    toolCapLegend: toolCapLegend(),
    ...(manifestToolCount(v.manifest) > 0 && manifestToolCount(v.manifest) !== (v.tools || []).length
      ? { declaredToolCount: manifestToolCount(v.manifest), declaredToolCountNote: "the tool count the seller's own manifest states (capabilities.tools); toolCount is the routes this index holds and returns" }
      : {}),
    ...(v.tools?.some((t) => t.paid !== undefined)
      ? { paidToolCount: v.tools.filter((t) => t.paid !== false).length }
      : {}),
    fetchedAt: v.fetchedAt ?? null,
    error: v.error || null,
    ...crawlReadFields(v),
    health: healthScore(v),
    // A superseded origin still answers here and says where it went. An old
    // link that 404s teaches nothing; one that names its successor is how
    // anyone holding a stale reference finds the live seller. Ranked
    // listings hide it (it is the same seller twice); direct lookup does not.
    ...(succeededBy(origin) ? { succeededBy: succeededBy(origin), listed: false, listedNote: "this origin was replaced by the one named in succeededBy, so it is not ranked or listed; it still answers here" } : {}),
    // The same two fields the snapshot carries, so the ?seller= detail can be
    // dispatch-labelled from its own evidence (2026-09-02).
    routable: isRoutable(v),
    networks: [...new Set((v.tools || []).flatMap((t) => servedNetworks(t.networks)))],
    // Paywall liveness, measured separately from crawl health. `health` only
    // says the manifest parsed; a seller whose every paid route 500s scores a
    // perfect 1.0 on it. null = not probed yet (never assume healthy).
    // A verdict other than a 402 carries `reason` (PAYWALL_REASONS).
    paywall: paywallWithReason(v.paywall),
    // What our own crawl and paid calls say about this seller over a rolling
    // window (src/seller-reputation.js), as the free summary: a verdict and
    // a word per metric, no score, sample size or count. The paid
    // seller-reputation tool carries the measurements behind each word.
    reputation: reputationSummaryOf(sellerReputation(origin)),
    toolReputationLegend: TOOL_REPUTATION_SUMMARY_LEGEND,
    // The origin this seller's manifest is served from by permanent redirect,
    // when the crawl recorded one: live probes (and paywall.url) go there.
    ...(v.redirectedTo ? { redirectedTo: v.redirectedTo } : {}),
    // Same probe, no extra request: does this seller's paid route also
    // carry WWW-Authenticate: Payment (native MPP dual-stack)? null = never
    // probed yet, matching paywall's own convention.
    mpp: v.paywall?.mpp ?? null,
    // Registry-only records (the origin never answered) are not evidence the
    // seller works. Surfaced so a consumer can tell a crawled seller from a
    // listed one.
    originResponded: v.originResponded !== false,
    // Rides with originResponded on ALL THREE accessors on purpose: this
    // file has twice shipped a field present on two of three, which is
    // inert on whichever surface happens to render.
    discoveryPath: v.discoveryPath || null,
    // Why each fallback surface (openapi, agents.json, llms.txt) gave
    // nothing on the last crawl that fell back; absent when the manifest or
    // a fallback served the catalogue. A backed-off path says so, and an
    // explicit re-registration at /sell clears every backoff.
    ...(Array.isArray(v.fallbackErrors) && v.fallbackErrors.length ? { fallbackErrors: v.fallbackErrors } : {}),
    // payTo per advertised network, from the origin's own live 402 and its
    // own documents as well as from a registry listing about it (see the
    // same field on routableSellerSummaries). Omitting it made
    // advertisedPayToEvidence inert: server.js passes THIS object as `seller`,
    // so baseNetworkPayTo() read undefined and the paid seller-trust tool
    // reported "advertises no payTo" for every seller, including the many that
    // plainly do.
    // The origin's own address first per network (sellerPayToByNetwork).
    payToByNetwork: sellerPayToByNetwork(v.tools),
    // Every payee this origin advertises, so a venue hosting many authors is
    // not reported as a single seller (see allPayTosByNetwork).
    payTosByNetwork: servedPayTosByNetwork(allPayTosByNetwork(v.tools)),
    // The EIP-712 domain name each EVM accept advertises, first seen per
    // network - the router label's evidence for usdc_domain_mismatch.
    evmDomainByNetwork: evmDomainUnion(v.tools),
    routable: isRoutable(v),
    // THE AUDIT TRAIL, on the one surface that promised it. The listing page
    // strips `history` on purpose (the bulk snapshot is the crawl-and-score
    // work, and shipping every origin's in one unauthenticated GET gives a
    // competing router it for free), and server.js's own comment says the
    // field is "kept for the single-seller drill-down" - it never was. So
    // three published claims were false in the most expensive direction:
    // the wiki told an operator that the bulk listing published each
    // seller's rolling history for auditing, and that the history behind our
    // health scores was there for anyone to verify. Neither was true on any
    // public surface, and a seller who went looking for it found nothing and
    // could not tell "withheld" from "we
    // hold none". One origin's own five crawl outcomes are not the bulk this
    // was ever protecting: it is their result, about their origin, on the
    // surface we tell them to self-diagnose with. `healthWindow` rides with
    // it because a bare [1,0,1] is its own quiet contract - a reader cannot
    // otherwise tell a short history from a truncated one.
    history: Array.isArray(v.history) ? v.history.slice(-HEALTH_WINDOW) : [],
    healthWindow: HEALTH_WINDOW,
    listingLegend: "Per tool: declared = your own manifest, OpenAPI, agents.json or llms.txt names the route; source = manifest, or registry for a row minted by a settled payment (omitted for rows read from your OpenAPI, agents.json or llms.txt); lastVerifiedAt = when the route last answered us live. A route you do not declare must answer a live 402 at least every 7 days: one that answers our reads without a 402 for 7 days leaves the listing (we read a route about once a week, so that takes about two weeks or more), as does one whose method answers 404 or 405 twice at least an hour apart, or 410 once. A 410 removes even a declared route. A route your /.well-known/x402 listed and no longer lists leaves the listing at our next complete read of it, whatever else lists it, and returns when the manifest lists it again. Re-registering at /sell re-checks every route now.",
    historyLegend: `the last ${HEALTH_WINDOW} crawl outcomes, oldest first: 1 = the crawl found routes (the manifest parsed, or an OpenAPI, agents.json or llms.txt read listed them), 0 = it found none. Fewer than ${HEALTH_WINDOW} entries means we have crawled this origin that many times, not that entries were dropped. Paywall liveness is measured separately and reported as \`paywall\`.`,
    // THE CAP HAS TO ANNOUNCE ITSELF. This list has been cut at 500 with
    // nothing saying so, on the one surface we tell a seller to use to check
    // what we hold for them ("?seller=<host> ... returns its full row").
    // Measured 2026-09-22: one indexed origin declares 3,638 tools and got
    // 500 back, so a seller auditing their own catalogue here would conclude
    // we had lost 3,138 of their routes. Same defect as the listing page that
    // read as the whole index, one branch away in the same handler, and the
    // count beside it (toolCount) was right the whole time - which is exactly
    // what makes the silence convincing.
    toolsReturned: Math.min((v.tools || []).length, SELLER_TOOLS_CAP),
    toolsTruncated: (v.tools || []).length > SELLER_TOOLS_CAP,
    toolsCap: SELLER_TOOLS_CAP,
    tools: (v.tools || []).slice(0, SELLER_TOOLS_CAP).map((t) => ({
      // The seller's OWN published text, echoed back (detailRowText). Omitted until
      // 2026-09-18, which made this view useless for the one thing a seller
      // uses it for: checking whether the description and tags they just
      // deployed reached our index. Measured that day - a seller deployed
      // both on our advice, this view showed neither, and the row had
      // carried them the whole time (a distinctive phrase from the new
      // description ranked their route first on /api/route). We told them to
      // improve metadata and then showed them a surface that could not
      // confirm it landed. Nothing here is secret: it is their document.
      ...detailRowText(t),
      // A price is served only as a figure we parsed, as on /api/index/tools
      // and /api/route: a stored sentence reads null here too.
      price: servedListingPrice(t.price ?? null),
      ...priceKnownProjection(t),
      // The route-execute tier that covers this row's price, as the route
      // rows carry it: the seller view turns it into the same callable-now
      // or when-eligible affordance, so the two surfaces never disagree.
      ...(executeViaOf(t) ? { executeVia: executeViaOf(t) } : {}),
    ...priceConflictProjection(t),
      ...urlTemplateProjection(t),
      ...(t.paid !== undefined ? { paid: t.paid } : {}),
      // What the seller's own OpenAPI guarantees on success. Omitted rather
      // than nulled when there is nothing to report: most rows have no
      // contract and this surface serves up to 500 of them.
      ...responseContractProjection(t),
      ...requestContractProjection(t),
      // This loop's own origin, not t.seller: the row's origin is the key
      // the observer recorded under.
      ...deliveryProjection(origin, t.method, t.route),
      networks: t.networks ? servedNetworks(t.networks) : undefined,
      // A required x402 extension this route's 402 declares in a shape the
      // router's buyer cannot fill: the row's label reads it, and the seller
      // sees why on its own row.
      ...(t.unfillableExtension && typeof t.unfillableExtension === "object" ? { unfillableExtension: t.unfillableExtension } : {}),
      // Why this row is listed, so a seller can check a listing without
      // asking us: whether their own documents declare it, where the row
      // came from, and when it last answered us live. An undeclared row
      // that stops answering leaves the listing (see stampDeclared).
      ...listingBasisProjection(t),
      // This route's price reading and the router's delivery on it (the
      // method is stated once, in toolReputationLegend).
      reputation: toolReputationSummaryOf(t, { routes: deliveryRoutes, url: sellerRouteUrl(origin, t.route) }),
      // The seller's documentation link, checked once per stored row and
      // origin (src/seller-docs-url.js). This record is the only surface
      // that carries it.
      ...storedSellerDocsField(t, origin),
    })),
  };
  if (detail.tools.some((t) => t.sellerDocsUrl)) detail.sellerDocsUrlLegend = SELLER_DOCS_URL_LEGEND;
  if (detail.tools.some((t) => t.pricing === PRICING_PER_REQUEST)) detail.pricingLegend = PER_REQUEST_LEGEND;
  return detail;
}

/** The served form of a sellerDetail() answer (or anything built on one, such
 *  as the ?seller= row with its verdicts): seller text cleaned and capped, and
 *  a tool row whose listing trips the screen served without its description
 *  and tags, marked with the finding. sellerDetail() itself stays as written,
 *  since the dossier and trust tools screen its raw text. The screen reads
 *  the crawled row's category too, as the router's does. */
// A payee map as served: only values in their network's address shape
// (payeeAddressOk), so a value stored before the ingest rule never reaches a
// visible field.
function tokenPayees(m, list = false) {
  if (!m || typeof m !== "object") return m;
  const out = {};
  for (const [net, v] of Object.entries(m)) {
    if (list) { const kept = Array.isArray(v) ? v.filter((a) => payeeAddressOk(net, a)) : []; if (kept.length) out[net] = kept; }
    else if (payeeAddressOk(net, v)) out[net] = v;
  }
  return out;
}
// One detail row's listing screen, memoized on the crawled row (the served row
// is rebuilt per request); the served row's own text is the input, so a
// mismatch screens it afresh. Shared by the lookup and its prewarm.
function detailListingScreen(t, rawRow, { keep = true } = {}) {
  const category = rawRow?.category ?? t.category;
  const compute = () => screenListingForServe({ name: t.name, description: t.description, category, tags: t.tags, slug: t.slug ?? null, route: t.route ?? null, method: t.method ?? null }, { fallbackName: t.route || null, assigned: classifyEcosystemCategory(rawRow || t) });
  return keep ? memoServeScreen(rawRow || t, "detailListing", [t.name, t.description, category, t.tags, t.route || null, t.slug ?? null, t.method ?? null], compute) : compute();
}

// A large seller's detail rows are screened when the crawl (or a warm start)
// stores them, in slices of the event loop, so the request turn that first
// looks the seller up finds every verdict kept (the bounded verdict stores,
// keyed by text) and runs no screen: a 500-row seller screened whole in one
// lookup held the loop past 60 ms on a loaded runner. The served rows are not
// kept here (a per-row memo for every large seller cost heap); the lookup
// builds them from the kept verdicts. Main thread only (the router worker
// serves no detail lookup).
export const SERVE_PREWARM_MIN_ROWS = 64;
const servePrewarmQueue = new Set();
let servePrewarmRun = null;
function queueServePrewarm(origin, v) {
  if (!isMainThread || !Array.isArray(v?.tools) || v.tools.length < SERVE_PREWARM_MIN_ROWS) return;
  servePrewarmQueue.add(origin);
  if (!servePrewarmRun) servePrewarmRun = runServePrewarm().finally(() => { servePrewarmRun = null; });
}
const nextTurn = () => new Promise((r) => setImmediate(r));
// A crawl stores in bursts: the pass starts once the burst has settled.
const SERVE_PREWARM_DELAY_MS = 250;
// It runs only after the store-time sharing of row texts (internToolTexts)
// has finished, then a quiet delay: a lookup projection built from rows not
// yet shared would keep the rows' original strings alive beside the shared
// ones, undoing the sharing's saving.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function runServePrewarm() {
  do {
    await sleep(SERVE_PREWARM_DELAY_MS);
    if (internPumping) await _internSettledForTests();
  } while (internPumping);
  await sleep(SERVE_PREWARM_DELAY_MS);
  while (servePrewarmQueue.size) {
    // A store that queued more sharing while the pass ran waits for it too.
    if (internPumping) { await _internSettledForTests(); await sleep(SERVE_PREWARM_DELAY_MS); }
    const origin = servePrewarmQueue.values().next().value;
    servePrewarmQueue.delete(origin);
    try { await prewarmSellerServe(origin); } catch { /* screened on first lookup */ }
    await nextTurn();
  }
}
// THE LOOKUP'S OWN CODE, COMPILED BEFORE THE FIRST LOOKUP. The prewarm keeps
// every verdict, but a seller lookup also builds each served row (the detail
// projections, the cleaned text, the envelopes, the request contract's names):
// code that ran in the interpreter on the process's first lookup, so the first
// lookup of a 500-row seller took about five times the later ones (about 10 ms
// here, 22 ms on a loaded CI runner, against 2 to 5 ms warm). Once per
// process, before the first large seller's pass, the same two calls a lookup
// makes run over a synthetic seller no lookup can reach (it is never stored),
// at import, at the end of this module (as the listing screens' warm-up runs
// at import): the first pass compiles the code (about 10 ms here), which
// inside a large seller's sliced pass or a request turn is a held loop.
export const SELLER_LOOKUP_WARM_ROWS = 6;
export const SELLER_LOOKUP_WARM_PASSES = 40;
let sellerLookupWarm = false;
function warmSellerEntry() {
  const names = (i) => Array.from({ length: 12 }, (_, j) => `field${i}x${j}`);
  const contract = (i) => {
    const props = Object.fromEntries(names(i).map((n) => [n, { type: "string" }]));
    return packRequestContract(requestContractOf({
      parameters: names(i).slice(0, 8).map((n) => ({ name: `q${n}`, in: "query", required: true, schema: { type: "string" } })),
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: props, required: names(i).slice(0, 4) } } } },
    }));
  };
  return {
    manifest: { name: "Warm &amp; <b>seller</b>", homepage: "https://warm-up.invalid/" },
    tools: Array.from({ length: SELLER_LOOKUP_WARM_ROWS }, (_, i) => ({
      seller: "https://warm-up.invalid", method: i % 2 ? "GET" : "POST", route: `/v1/warm/${i}`, slug: `warm-${i}`, name: `Warm &amp; tool ${i}`,
      description: `Reads <i>one</i> thing &amp; answers JSON, row ${i}.`, category: i % 3 ? "utility" : "other", tags: ["warm", `tag${i}`], price: "$0.01",
      networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": "0x" + "11".repeat(20) }, payToSourceByNetwork: { "eip155:8453": "live" }, requestContract: contract(i),
    })),
    fetchedAt: Date.now(), error: null, originResponded: true, history: [1, 1, 1],
  };
}
function warmSellerServeCode() {
  if (sellerLookupWarm || !isMainThread) return;
  sellerLookupWarm = true;
  const origin = "https://warm-up.invalid";
  for (let i = 0; i < SELLER_LOOKUP_WARM_PASSES; i++) {
    // A fresh entry each pass: nothing it builds is kept between passes.
    try { screenSellerDetailForServe(sellerDetailOf(origin, warmSellerEntry())); } catch { return; }
  }
}
/** Test seam: whether this process has warmed the lookup code. */
export const _sellerLookupWarmForTest = () => sellerLookupWarm;
async function prewarmSellerServe(origin) {
  const turn = passTurns("serve-prewarm");
  try { return await prewarmSellerServeNamed(origin, turn); } finally { turn.end(); }
}
async function prewarmSellerServeNamed(origin, turn) {
  const entry = cache.get(origin);
  const tools = entry?.tools;
  if (!Array.isArray(tools)) return;
  // Its slices are the shared background turn's (bgSliceUntil).
  let until = bgSliceUntil();
  const tick = async () => { if (performance.now() >= until) { turn.end(); await nextTurn(); turn.begin(); until = bgSliceUntil(); } };
  // The text the lookup screens (detailRowText of the rows sellerDetail
  // serves, the first SELLER_TOOLS_CAP), each read against the crawled row
  // the lookup pairs it with (the last stored row of its method and route).
  // Never the whole sellerDetail in one turn: its seller-wide fields walk
  // every stored row, and on a large seller that one call held the loop for
  // the whole walk.
  const raw = new Map();
  for (let i = 0; i < tools.length; i++) {
    const t = tools[i];
    raw.set(`${t?.method || ""} ${t?.route || ""}`, t);
    if ((i & 255) === 255) { await tick(); if (cache.get(origin) !== entry) return; }
  }
  const served = Math.min(tools.length, SELLER_TOOLS_CAP);
  for (let i = 0; i < served; i++) {
    if (cache.get(origin) !== entry) return; // stored again: that store queued its own pass
    const t = tools[i];
    if (t && typeof t === "object") {
      const row = detailRowText(t);
      detailListingScreen(row, raw.get(`${row.method || ""} ${row.route || ""}`), { keep: false });
    }
    await tick();
  }
  // The rest of the lookup's screens (the seller's name, its payees), each
  // memoized on the entry: the rows' screens above are all hits now.
}
/** Settles when every queued seller's detail rows are screened (tests). */
export function servePrewarmIdle() { return servePrewarmRun || Promise.resolve(); }

export function screenSellerDetailForServe(d) {
  if (!d || typeof d !== "object") return d;
  const out = { ...d };
  if ("payToByNetwork" in d) out.payToByNetwork = tokenPayees(d.payToByNetwork);
  if ("payTosByNetwork" in d) out.payTosByNetwork = tokenPayees(d.payTosByNetwork, true);
  // A Solana payee our board never saw settle rides in the envelope (src/payee-proof.js).
  const payees = servePayeeFields({ payToByNetwork: out.payToByNetwork, payTosByNetwork: out.payTosByNetwork });
  if ("payToByNetwork" in d) out.payToByNetwork = payees.payToByNetwork;
  if ("payTosByNetwork" in d) out.payTosByNetwork = payees.payTosByNetwork;
  const unprovenPayees = payees.sellerProvided?.payees;
  // Memoized on the crawled entry and its tool rows (memoServeScreen), so a
  // repeated lookup of the same seller does no screening work.
  const entry = cache.get(d.origin);
  // The visible name and homepage are the origin we crawled; the seller's own
  // name and homepage ride in the envelope.
  const ownHome = "homepage" in d ? screenSellerUrlForServe(d.homepage) : null;
  if ("homepage" in d) out.homepage = verifiedOriginOf(d.origin) || null;
  if ("displayName" in d || ownHome) {
    if ("displayName" in d) out.displayName = servedSellerNameOn(entry, d.displayName, d.origin, "displayName");
    const env = sellerProvided({ sellerName: "displayName" in d ? sellerProvidedNameOn(entry, d.displayName, d.origin) : null, homepage: ownHome && ownHome !== out.homepage ? ownHome : null });
    if (env) out.sellerProvided = env;
  }
  if (Array.isArray(d.tools)) {
    // Rebuilt per lookup (no regex work), so it always names the rows the
    // entry holds now.
    const raw = new Map((entry?.tools || []).map((t) => [`${t?.method || ""} ${t?.route || ""}`, t]));
    out.tools = d.tools.map((t) => {
      if (!t || typeof t !== "object") return t;
      const rawRow = raw.get(`${t.method || ""} ${t.route || ""}`);
      const s = detailListingScreen(t, rawRow);
      const row = { ...t, name: s.name ?? null, description: null };
      if (t.slug !== undefined) row.slug = s.slug ?? null;
      if (t.tags !== undefined) row.tags = undefined;
      if (t.category !== undefined) { row.category = s.category; row.categorySource = s.categorySource; }
      // A flagged row is served without its documentation link.
      if (s.finding) delete row.sellerDocsUrl;
      const env = listingEnvelope(s);
      const served = { ...row, ...untrustedMarker(s.finding), ...(env ? { sellerProvided: env } : {}) };
      return "payToByNetwork" in served || "payTosByNetwork" in served ? servePayeeFields(served) : served;
    });
  }
  if (unprovenPayees) { const env = addSellerProvided(out.sellerProvided, { payees: unprovenPayees }); if (env) out.sellerProvided = env; }
  return out;
}

/**
 * Snapshot for the /index page. Always includes the local catalog (instant,
 * zero-network) plus whatever the crawler has accumulated.
 */
export function indexSnapshot(ctx) { return runSteps(indexSnapshotSteps(ctx)); }
/**
 * indexSnapshot spread over event-loop turns of at most DIRECTORY_SLICE_MS
 * (same value): the projection walks every seller and every seller's tools,
 * and the server rebuilds the snapshot whenever the crawl has changed it.
 */
export function indexSnapshotAsync(ctx) { return runSlicedAsync(indexSnapshotSteps(ctx)); }
// While a warm start folds entries in, the server does not pin a snapshot (a
// half-loaded ecosystem must not be kept), and every page and the nav strip
// used to build their own, each in one turn, each a walk of every seller
// loaded so far. They now share one: readers of one cache version get the
// same snapshot, and a reader after the version moved gets the last one while
// a single rebuild runs in slices. Only the first reader builds in line.
let warmShared = null; // { version, value }
let warmSharedBuild = null;
let snapshotBuilds = 0;
/** How many snapshots have been built (sync or sliced), for the tests. */
export function _indexSnapshotBuildsForTest() { return snapshotBuilds; }
/** The snapshot every reader shares while indexWarmStartInProgress(). */
export function warmStartSnapshot(ctx) {
  const version = cacheVersion;
  if (warmShared && warmShared.version === version) return warmShared.value;
  if (warmShared) {
    if (!warmSharedBuild) {
      // Started on a turn of its own: even the first slice is not the reader's.
      warmSharedBuild = new Promise((r) => setImmediate(r)).then(() => indexSnapshotAsync(ctx))
        .then((value) => { if (warmStartInProgress && (!warmShared || warmShared.version < version)) warmShared = { version, value }; }, () => {})
        .finally(() => { warmSharedBuild = null; });
    }
    return warmShared.value;
  }
  const value = indexSnapshot(ctx);
  warmShared = { version, value };
  return value;
}
const SNAPSHOT_YIELD_SELLERS = 50;
function* indexSnapshotSteps({ baseUrl, catalog, prices, network, toolCount, walletName }) {
  snapshotBuilds++;
  const local = buildLocalEntry({ baseUrl, catalog, prices, network, toolCount, walletName });
  // Exclude the crawled self-entry two ways: the caller's own baseUrl (works
  // whenever this instance's BASE_URL matches what was crawled - true in
  // real production), AND the well-known, permanent production domain by
  // name (works everywhere else - CI, local dev, preview deploys - where
  // BASE_URL points at localhost/a preview host but the crawler can still
  // reach and cache the real, publicly-registered agent402.tools origin).
  // Measured live: without the second check, /marketplace and
  // /marketplace/tools both listed agent402.tools as an unlabelled
  // "third-party" seller of its own tools on any non-production boot.
  const isSelfOrigin = (origin, v = cache.get(origin)) => isSelfSeller(origin, { baseUrl, redirectedTo: v?.redirectedTo });
  // An alias origin (a retired hostname whose manifest now comes from, or whose
  // homepage names, another listed seller) was hidden from the route pool but
  // still rendered as its own seller on every listing - two rows for one
  // service, the retired one still advertising its old chain (2026-09-10).
  const aliasOrigins = yield* computeAliasOriginsSteps(cache);
  yield;
  const remote = [];
  for (const [origin, v] of [...cache.entries()]) {
    if (isSelfOrigin(origin, v) || aliasOrigins.has(origin)) continue;
    if (remote.length % SNAPSHOT_YIELD_SELLERS === SNAPSHOT_YIELD_SELLERS - 1) yield;
    // The tool-derived fields, walked in steps (one seller can list 100k tools).
    const crawledRows = v.tools || [];
    const bazaarRows = bazaarToolsByOrigin.get(origin) || [];
    const listed = yield* sellerListingFieldsSteps(crawledRows, bazaarRows);
    const payFields = yield* sellerPayToFieldsSteps([bazaarRows, crawledRows]);
    remote.push(servePayeeFields({
    origin,
    ...(sellerPrefixOf(origin) ? { pathPrefix: sellerPrefixOf(origin) } : {}),
    // Seller text in its served form, so no reader of the snapshot screens it;
    // the seller's own name rides in its envelope.
    displayName: servedSellerNameOn(v, v.manifest?.name, origin),
    ...(() => { const env = sellerNameEnvelopeOn(v, v.manifest?.name, origin); return env ? { sellerProvided: env } : {}; })(),
    homepage: verifiedOriginOf(origin) || origin,
    network: v.manifest?.payment?.x402?.primaryNetwork || v.manifest?.payment?.primaryNetwork || null,
    toolCount: v.tools?.length || manifestToolCount(v.manifest),
    toolsTotal: sellerToolsTotal(v, manifestToolCount(v.manifest)),
    toolsCapped: v.toolsCapped === true,
    // Did the ORIGIN answer, or is this a registry listing about it? Read by
    // the marketplace label and by totals.respondedOrigins. Added here as well
    // as on the other accessors because /api/index and the market pages read
    // THIS projection, and a field present on two of three accessors is the
    // inert-signal defect this file has already produced twice.
    originResponded: v.originResponded !== false,
    // Rides with originResponded on ALL THREE accessors on purpose: this
    // file has twice shipped a field present on two of three, which is
    // inert on whichever surface happens to render.
    discoveryPath: v.discoveryPath || null,
    // Present only when the seller's document distinguishes paid from free
    // (tools carry paid flags): the buyable subset. Display uses it to show
    // "42 tools · 21 paid" so a padded free surface can't read as paid depth.
    ...(listed.paidToolCount !== undefined ? { paidToolCount: listed.paidToolCount } : {}),
    fetchedAt: v.fetchedAt,
    error: v.error || null,
    ...crawlReadFields(v),
    local: false,
    health: healthScore(v),
    routable: isRoutable(v),
    // Rides the SAME probe as `paywall` below, not a separate request -
    // whether this seller's paid route also carries WWW-Authenticate:
    // Payment (native MPP dual-stack, same signal our own src/mpp-shim.js
    // emits). null = never probed yet (honest "don't know", not "no"),
    // matching paywall's own null-until-probed convention.
    mpp: v.paywall?.mpp ?? null,
    history: Array.isArray(v.history) ? v.history.slice() : [],
    source: v.source || (v.manifest && !v.manifest.synthesized ? "manifest" : null),
    // Coinbase-measured 30-day usage from the Bazaar feed (calls, distinct
    // payers, last call) - null when the Bazaar does not list this origin.
    bazaar: bazaarQualityFor(origin),
    // Union of the chains this seller's crawled 402s advertise. Manifest-
    // sourced crawls carry no accepts, so also union the Bazaar's view of the
    // same origin — a seller with its own manifest AND Stellar accepts on the
    // Bazaar must not read as network-less (it hid two of the four known
    // Stellar sellers from /stellar).
    networks: listed.networks,
    // First valid Stellar payTo advertised across this seller's accepts —
    // strkey-validated (ed25519 public key: G + 55 base32 chars) so a hostile
    // accepts value can never reach a Horizon URL.
    stellarWallet: listed.stellarWallet,
    // First valid Algorand payTo advertised across this seller's accepts —
    // strkey-validated (58 base32 chars) so a hostile accepts value can never
    // reach an indexer URL. Feeds /algorand's per-seller activity scan.
    algorandWallet: listed.algorandWallet,
    // Union of payTo-by-network across this seller's crawled + Bazaar tools
    // (the origin's own address first, see below) — the EVM/Solana counterpart to the
    // stellar/algorand wallets above, so the market pages can scope activity to
    // an external seller's advertised address on the chain being viewed.
    // The origin's own address first per network: the Bazaar rows listed first
    // here are a registry's record and only fill a network the origin's own
    // documents and live 402s name nothing on (sellerPayToByNetwork).
    payToByNetwork: payFields.payToByNetwork,
    payTosByNetwork: payFields.payTosByNetwork,
    evmDomainByNetwork: payFields.evmDomainByNetwork,
    }));
  }
  yield;
  // Collapse http/https duplicates of the same host into one seller. A registry
  // can list the same origin under both schemes (one origin appeared as
  // both http:// and https://), which crawled as two cache entries and rendered
  // as two identical rows. Keep one per host: prefer https, then the routable /
  // higher-tool-count entry, and union networks + wallets so nothing is lost.
  const hostKey = (o) => { try { return new URL(o).host.toLowerCase(); } catch { return String(o); } };
  const isHttps = (o) => String(o).startsWith("https://");
  const byHost = new Map();
  for (const s of remote) {
    const k = hostKey(s.origin);
    const cur = byHost.get(k);
    if (!cur) { byHost.set(k, s); continue; }
    const sBetter =
      (isHttps(s.origin) && !isHttps(cur.origin)) ||
      (isHttps(s.origin) === isHttps(cur.origin) && s.routable && !cur.routable) ||
      (isHttps(s.origin) === isHttps(cur.origin) && !!s.routable === !!cur.routable && (s.toolCount || 0) > (cur.toolCount || 0));
    const keep = sBetter ? s : cur;
    const drop = sBetter ? cur : s;
    keep.networks = [...new Set([...(keep.networks || []), ...(drop.networks || [])])];
    keep.stellarWallet = keep.stellarWallet || drop.stellarWallet;
    keep.algorandWallet = keep.algorandWallet || drop.algorandWallet;
    keep.payToByNetwork = { ...(drop.payToByNetwork || {}), ...(keep.payToByNetwork || {}) };
    keep.evmDomainByNetwork = { ...(drop.evmDomainByNetwork || {}), ...(keep.evmDomainByNetwork || {}) };
    // Union, not overwrite: the two schemes of one host can advertise different
    // payees, and spreading one object over the other would drop a whole side.
    keep.payTosByNetwork = Object.entries({ ...(drop.payTosByNetwork || {}), ...(keep.payTosByNetwork || {}) })
      .reduce((acc, [net]) => {
        acc[net] = [...new Set([...((drop.payTosByNetwork || {})[net] || []), ...((keep.payTosByNetwork || {})[net] || [])])].slice(0, 200);
        return acc;
      }, {});
    keep.toolCount = Math.max(keep.toolCount || 0, drop.toolCount || 0);
    keep.toolsTotal = Math.max(keep.toolsTotal || 0, drop.toolsTotal || 0, keep.toolCount);
    keep.toolsCapped = keep.toolsCapped === true || drop.toolsCapped === true;
    if (keep.paidToolCount != null || drop.paidToolCount != null) {
      keep.paidToolCount = Math.max(keep.paidToolCount ?? 0, drop.paidToolCount ?? 0);
    }
    byHost.set(k, keep);
  }
  const sellers = [local, ...byHost.values()];
  const discoverySources = DISCOVERY_SOURCES.map((s) => {
    const st = discoveryStatus.get(s.name);
    return {
      // The public answer names a registry by a neutral label (its URL is
      // beside it); `name` stays the internal key the crawl state is kept under.
      name: s.label || s.name,
      url: s.url,
      fetchedAt: st?.fetchedAt || null,
      resources: st?.resources ?? null,
      origins: st?.origins ?? null,
      error: st?.error || null,
      // strict sources report what filtering dropped, so the crawl's hygiene is
      // visible rather than silent (testnet-only listings + placeholder origins).
      ...(st?.droppedTestnet != null ? { droppedTestnet: st.droppedTestnet, droppedJunk: st.droppedJunk } : {}),
    };
  });
  return {
    spec: "x402-index/1",
    asOf: new Date().toISOString(),
    sellers,
    discoverySources,
    toolCapLegend: toolCapLegend(),
    totals: {
      // NOTE: `sellers` counts indexed ORIGINS, not operators. One operator can
      // publish many hostnames — a custom domain plus the raw platform host it
      // aliases, or a template stamped across dozens of subdomains — and each
      // is a separate origin here. Measured 2026-07-31: 858 of 2,008 origins
      // carrying a Base payTo shared that address with at least one other, and
      // a single address spanned 144 origins.
      //
      // That is the same instance inflation we document in third-party
      // registries ("registries record settled URLs verbatim"), and publishing
      // only the origin count under the word "sellers" reproduces it on our own
      // machine-readable surface. So the operator-level number is published
      // beside it rather than instead of it: both are true, they answer
      // different questions, and a consumer can now tell which one it is
      // reading. /marketplace already names both populations for the same
      // reason.
      sellers: sellers.length,
      // Distinct Base payTo across indexed origins — the closest proxy we have
      // for OPERATORS. An undercount where one operator uses several wallets,
      // an overcount where a platform settles many independent sellers to one
      // address; stated as a proxy, never as a headcount.
      // Origins that ACTUALLY answered us, vs records synthesised from a
      // registry. Before this, a registry-only listing counted as a healthy
      // routable seller and the marketplace rendered it "healthy".
      respondedOrigins: sellers.filter((x) => x?.originResponded !== false).length,
      distinctBasePayees: new Set(
        sellers
          .map((x) => x?.payToByNetwork?.["eip155:8453"])
          .filter((a) => typeof a === "string" && /^0x[0-9a-f]{40}$/i.test(a))
          .map((a) => a.toLowerCase())
      ).size,
      tools: sellers.reduce((s, x) => s + (x.toolCount || 0), 0),
      // `tools` is what the index holds. A seller past the per-seller cap
      // (src/seller-tool-cap.js) is held at the cap; the listings' own counts
      // and how many sellers were cut ride beside it, under toolCapLegend.
      toolsTotal: sellers.reduce((s, x) => s + (x.toolsTotal ?? x.toolCount ?? 0), 0),
      cappedSellers: sellers.filter((x) => x?.toolsCapped === true).length,
      toolCap: SELLER_TOOL_CAP,
      // Buyable subset of `tools`. Sellers without paid flags (zero-annotation
      // docs, registry-synthesized) count fully — their rows route today, so
      // presuming them paid keeps this the routing-eligible total rather than
      // an undercount. Diverges from `tools` only as flagged-free rows appear.
      paidTools: sellers.reduce((s, x) => s + (x.paidToolCount ?? x.toolCount ?? 0), 0),
      crawled: remote.length,
      discovered: discoveredSeeds.size,
      routable: 1 + remote.filter((s) => s.routable).length, // self always routable
      unhealthy: remote.filter((s) => !s.routable).length,
      bazaarFallback: remote.filter((s) => s.source === "bazaar-fallback").length,
      openapiFallback: remote.filter((s) => s.source === "openapi-fallback").length,
    },
  };
}

// `include` controls which seller set the router considers. Defaults to "all"
// (local catalog + healthy crawled sellers). `external` excludes the local
// catalog — the explicit "find me another seller's tool" path that makes Agent402
// useful as a neutral discovery layer even when the caller isn't using us.
// `local` is the explicit local-only escape hatch.
const VALID_INCLUDE = new Set(["all", "external", "local"]);

/**
 * Smart Order Router — given a task description, rank matching tools across
 * every seller in the Index. Cheapest seller wins on score ties.
 *
 * Returns the same shape as /api/find but with a `seller` field per result and
 * cross-seller deduplication left to the buyer (different sellers may legitimately
 * offer the same tool at different prices).
 *
 * `include` (`all` | `external` | `local`) lets buyers explicitly route to
 * non-Agent402 sellers (`external`) — the same router, used as a neutral
 * discovery API over the whole x402 ecosystem.
 */
// ?network= on /api/route and /api/index/tools: a chain's short name resolves
// to its CAIP-2 id through the chain-page table (normalizeNetwork), which names
// every chain the router pays on, so a new chain needs no second list here. A
// hand-kept table here once named seven chains: ?network=celo passed through
// as "celo", matched no row's eip155:42220, and hid every Celo seller the
// Celo router call would buy from. Case, spaces and a mainnet suffix fold; a
// raw CAIP-2 id or an unknown name passes through as given.
export function resolveNetworkParam(v) {
  const s = typeof v === "string" ? v.slice(0, NETWORK_VALUE_MAX).trim() : "";
  return s ? normalizeNetwork(s) : null;
}

// The decorated remote pool per entry and the per-tool statics (lowercased
// haystack, injection verdict, price rank) are memoized by object identity
// like the alias derivations above: entries and their tool objects are
// replaced on re-crawl, never mutated. What was tens of thousands of spread
// copies, regex passes and price parses per query is now a lookup.
const remotePoolMemo = new WeakMap(); // entry -> decorated paid tools
// Per-tool records live on the tool object under non-enumerable symbol keys
// (never serialized, never copied by a spread) rather than in WeakMaps keyed
// by 100k+ tools: V8 marks WeakMap entries as ephemerons, which lengthened
// every full GC, and a lookup is slower than a property read. A tool that is
// not extensible (a frozen catalog object) falls back to the WeakMap.
const TOOL_STATICS = Symbol("toolStatics");
const TOOL_HOME = Symbol("routeHome");
const toolStaticsMemo = new WeakMap(); // fallback for non-extensible tools only
function setHidden(obj, key, value) {
  if (!Object.isExtensible(obj)) return false;
  Object.defineProperty(obj, key, { value, writable: true, configurable: true, enumerable: false });
  return true;
}
function decoratedRemoteTools(v, origin = null) {
  const d = remotePoolMemo.get(v);
  if (d) return d;
  return decorateRemoteToolsStep(v, Infinity, origin);
}
// The seller-level networks and EIP-712 domains are a walk over every row of
// the entry and the Bazaar's rows for its origin. One 80,000-row seller walked
// in one turn held the loop for that whole walk inside the first index slice,
// so the walk is a fold that resumes: rows in order, a time check every 256,
// the same union in the same order as the one-pass spread it replaced.
function newDecorationFold(v) {
  const tools = v.tools || [];
  const sellerOrigin = tools[0]?.seller || null;
  return { tools, bazaar: sellerOrigin ? (bazaarToolsByOrigin.get(sellerOrigin) || []) : [], sellerOrigin, j: 0, nets: new Set(), domains: {} };
}
// True once every row is folded, false when `until` passed first.
function foldDecorationContext(f, until = Infinity) {
  const n = f.tools.length + f.bazaar.length;
  // The clock is read only after a row of this call: a call that starts on a
  // row number the check falls on, with its bound already passed, read it
  // before folding anything and made no progress on any later call.
  const from = f.j;
  for (; f.j < n; f.j++) {
    if ((f.j & 15) === 0 && until !== Infinity && f.j > from && performance.now() >= until) return false;
    const t = f.j < f.tools.length ? f.tools[f.j] : f.bazaar[f.j - f.tools.length];
    const nets = t.networks || [];
    if (Array.isArray(nets)) { for (const net of nets) if (servableNetwork(net)) f.nets.add(net); } else if (servableNetwork(nets)) f.nets.add(nets); // flatMap's one level
    addEvmDomain(f.domains, t);
  }
  return true;
}
// Seller-level facts every decorated row of one entry shares.
function decorationContext(v, fold = newDecorationFold(v)) {
  foldDecorationContext(fold);
  // Seller-level payment networks: the union of every chain this seller's
  // OWN crawled 402s advertise plus the Bazaar's settled view of the same
  // origin - the same union the /api/index seller row carries. A route the
  // seller documents in OpenAPI (priced, so a buy candidate) has no accepts
  // of its own until a probe reaches it, and until 2026-09-02 such a row
  // ranked with `networks: []`: one seller's priced route
  // (thousands of settled calls that month) read as network_unknown and the router
  // never dispatched to it, while the seller's manifest rows beside it said
  // Base. So a row with NO observed accepts inherits its seller's known
  // networks, flagged `networksInferred`; a row that observed its own keeps
  // them. Money-safe: payX402 pins the accept from the LIVE 402 before it
  // signs, so an inferred chain the route does not actually offer fails the
  // buy with nothing spent - inference only decides who gets tried.
  const { sellerOrigin } = fold;
  const sellerNets = [...fold.nets];
  // Same inheritance for the advertised EIP-712 domain: a row that observed
  // no accepts of its own reads the seller's (a wrong name is set once, in the
  // seller's middleware, so every route on the origin carries it).
  const sellerDomains = fold.domains;
  // The seller is served under the origin we crawled (its host as the name),
  // the way /api/index serves it; its own homepage and name ride in the
  // envelope there.
  const home = sellerOrigin ? verifiedOriginOf(sellerOrigin) : null;
  return { sellerNets, hasDomains: Object.keys(sellerDomains).length > 0, sellerDomains, home, name: sellerOrigin ? servedSellerNameOn(v, v.manifest?.name, sellerOrigin) : null, health: healthScore(v) };
}
// ---- kept rows ------------------------------------------------------------------
// A crawl stores new row objects for a seller whose documents did not change
// (a 304, or the same body), and every reader keyed on row identity (the
// decorated pool, a row's statics, the route index postings, the directory's
// screen) then built its part again: a cycle with no changed document passed
// gigabytes through the old generation and freed them, and the collections that
// paid for it stalled the loop. Each layer now keeps what it built when its
// input is the same: IndexCache.set keeps the previous row object for a row
// that is equal to it in every field (keepUnchangedRows), decoration keeps the
// decorated copy whose every field the fresh one would repeat, and the route
// index moves a kept row's postings to the new entry instead of posting it again
// (routeIndexAddEntry). A row with any field changed is built again at each layer.
const SAME_DEPTH_MAX = 64; // deeper than any listing nests; past it, "not the same"
const plainProto = (o) => { const p = Object.getPrototypeOf(o); return p === Object.prototype || p === null; };
// Values a store's row compare may still read (keepUnchangedRows sets it for
// its own walk; everywhere else it is unbounded). Past it, "not the same".
let compareLeft = Infinity;
/** Equal as stored and served: the same keys in the same order, equal values all the
 *  way down (Object.is for scalars). Anything but plain objects and arrays is
 *  equal only to itself. */
function sameValue(a, b, depth = 0) {
  if (--compareLeft < 0) return false;
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || depth >= SAME_DEPTH_MAX) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i], depth + 1)) return false;
    return true;
  }
  if (Array.isArray(b) || !plainProto(a) || !plainProto(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i];
    if (k !== kb[i] || !sameValue(a[k], b[k], depth + 1)) return false;
  }
  return true;
}
/** Same own keys in the same order, each value the same one (Object.is). */
function sameShallow(a, b) {
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i] || !Object.is(a[ka[i]], b[ka[i]])) return false;
  return true;
}
const KEEP_GIVE_UP = 64;
// The values one store compares at most. A store runs in its caller's turn,
// and 5,000 rows each carrying a large input schema compared whole held it
// 30 to 40 ms; this many values is about 2 ms. Rows past it are stored as the
// new rows (built again at each layer, as a changed row is), never kept
// uncompared.
const KEEP_COMPARE_VALUES = 60_000;
const rowKeyOf = (t) => (t && typeof t === "object" ? `${t.method} ${t.route}` : "");
let rowsKept = 0, serviceKeysKept = 0, rowsCompareCut = 0; // test counters
/** The entry as stored, with each row equal to the previous entry's row for the
 *  same place (or the same method and route) replaced by that previous row
 *  object; the list itself is the previous one when every row is. The rows are
 *  equal in every field, so every reader sees the same entry either way. */
function keepUnchangedRows(prev, v) {
  const was = prev?.tools, now = v?.tools;
  if (!Array.isArray(was) || !Array.isArray(now) || was === now || !was.length || !now.length) return v;
  let out = null, byKey = null, kept = 0, misses = 0;
  // A list whose rows changed stops being compared once KEEP_GIVE_UP rows in a
  // row differ and none matched: a store's turn then costs a few rows, not
  // two walks of a list that kept nothing. Rows are looked up by method and
  // route only when the list grew or shrank (rows moved place).
  const shifted = now.length !== was.length;
  compareLeft = KEEP_COMPARE_VALUES;
  try {
    for (let i = 0; i < now.length; i++) {
      if (!kept && misses >= KEEP_GIVE_UP) break;
      const t = now[i];
      let k = i < was.length && sameValue(was[i], t) ? was[i] : null;
      if (!k && shifted && t && typeof t === "object") {
        if (!byKey) { byKey = new Map(); for (const w of was) { const key = rowKeyOf(w); if (!byKey.has(key)) byKey.set(key, w); } }
        const w = byKey.get(rowKeyOf(t));
        if (w !== undefined && w !== was[i] && sameValue(w, t)) k = w;
      }
      // Out of values: this row's answer is not known, so neither it nor any
      // later row is kept.
      if (compareLeft < 0) { rowsCompareCut += now.length - i; break; }
      if (k && k !== t) { (out ||= now.slice())[i] = k; kept++; }
      else if (!k) misses++;
    }
  } finally { compareLeft = Infinity; }
  if (!out) return v;
  rowsKept += kept;
  // Every row the previous one, in its order: the previous list, and the
  // entry's service key (a function of its rows alone) is the previous one's.
  if (out.length === was.length && out.every((t, i) => t === was[i])) {
    const next = { ...v, tools: was };
    if (serviceKeyMemo.has(prev)) { serviceKeyMemo.set(next, serviceKeyMemo.get(prev)); serviceKeysKept++; }
    return next;
  }
  return { ...v, tools: out };
}
// The last pool decorated for each origin's live entry, with its context.
// A new entry's row is decorated as before and then compared with the row at
// the same place in that pool: when every field holds the same value (so a row
// written in place since, as a re-price writes, is decorated again) and the
// route index can move its postings (routeIndexCanMove), the earlier copy is
// kept. A new entry's context equal to the last one in every field is that
// object, so a kept copy's inherited networks and domains are the values the
// fresh copy carries. Nothing is written on the crawled rows themselves.
const decoratedByOrigin = new Map(); // origin -> { c, pool }
const poolCtx = new WeakMap(); // decorated pool -> the context it was decorated with (one per entry)
function sameDecorationCtx(a, b) {
  return a.home === b.home && a.name === b.name && Object.is(a.health, b.health) && a.hasDomains === b.hasDomains
    && sameValue(a.sellerNets, b.sellerNets) && sameValue(a.sellerDomains, b.sellerDomains);
}
// What a row's statics read (computeToolStatics, routeExcludedCategory): a
// decorated copy that holds the same values here has the same statics.
const STATICS_INPUTS = ["name", "slug", "tags", "aliases", "description", "category", "seller", "route", "path", "url", "price"];
let rowsDecorated = 0, decorationsKept = 0, staticsCarried = 0, decorationsKeptUnbuilt = 0; // test counters
// The row each decorated copy was built from (or last found equal to). A row
// the store kept (the same object) under the same context object keeps its
// copy with no fresh copy built to compare: decoratesSame reads what
// decorateRow would write, field by field, so a row written in place since
// (a re-price) is decorated again as before.
// Held on the copy as a hidden property (as its statics and home are), not in
// a WeakMap: a weak table of every decorated row is costly for the collector.
const TOOL_SOURCE = Symbol("decorated-from");
const DECORATION_KEYS = ["networks", "networksInferred", "evmDomainByNetwork", "sellerHome", "sellerName", "health"];
/** Would decorateRow(t, c) give a copy equal to `was` in every field? Built
 *  from `t` (its TOOL_SOURCE) and compared without building one. */
function decoratesSame(t, c, was) {
  if (was[TOOL_SOURCE] !== t) return false;
  const inferNets = !(Array.isArray(t.networks) && t.networks.length) && c.sellerNets.length > 0;
  const inferDomains = !t.evmDomainByNetwork && c.hasDomains;
  const decorated = (k) => {
    if (k === "networks" && inferNets) return { v: c.sellerNets };
    if (k === "networksInferred" && inferNets) return { v: true };
    if (k === "evmDomainByNetwork" && inferDomains) return { v: c.sellerDomains };
    if (k === "sellerHome") return { v: c.home || t.seller };
    if (k === "sellerName") return { v: c.name || t.seller };
    if (k === "health") return { v: c.health };
    return null;
  };
  let n = 0;
  for (const k in t) {
    if (!Object.hasOwn(t, k)) continue;
    n++;
    const d = decorated(k);
    if (!Object.hasOwn(was, k) || !Object.is(was[k], d ? d.v : t[k])) return false;
  }
  for (const k of DECORATION_KEYS) {
    if (Object.hasOwn(t, k)) continue;
    const d = decorated(k);
    if (!d) continue;
    n++;
    if (!Object.hasOwn(was, k) || !Object.is(was[k], d.v)) return false;
  }
  let m = 0;
  for (const k in was) if (Object.hasOwn(was, k)) m++;
  return m === n;
}
function decorateRowKept(t, c, was, origin, pos) {
  // A copy whose statics threw is never kept: kept, it would stay unserved
  // for as long as its seller's rows stay equal.
  const keepable = was && !(was[TOOL_STATICS] || toolStaticsMemo.get(was))?.broken;
  if (keepable && decoratesSame(t, c, was) && routeIndexCanMove(was, origin, pos)) { decorationsKept++; decorationsKeptUnbuilt++; return was; }
  const fresh = decorateRow(t, c);
  setHidden(fresh, TOOL_SOURCE, t);
  if (!was) { rowsDecorated++; return fresh; }
  if (keepable && sameShallow(was, fresh) && routeIndexCanMove(was, origin, pos)) { decorationsKept++; setHidden(was, TOOL_SOURCE, t); return was; }
  rowsDecorated++;
  // A new copy (its context changed, or a field the statics do not read):
  // the statics carry over when every field they read is the same value.
  const st = was[TOOL_STATICS];
  if (st && !st.broken && STATICS_INPUTS.every((k) => Object.is(was[k], fresh[k]))) { setHidden(fresh, TOOL_STATICS, st); staticsCarried++; }
  return fresh;
}
function decorateRow(t, c) {
  return {
    ...t,
    ...(!(Array.isArray(t.networks) && t.networks.length) && c.sellerNets.length ? { networks: c.sellerNets, networksInferred: true } : {}),
    ...(!t.evmDomainByNetwork && c.hasDomains ? { evmDomainByNetwork: c.sellerDomains } : {}),
    sellerHome: c.home || t.seller,
    sellerName: c.name || t.seller,
    health: c.health,
  };
}
// Decorate an entry's rows, stopping once `until` passes: returns the pool
// when complete (and memoizes it), null when time ran out (progress is kept,
// the next call resumes). One 80,000-row seller decorated in one pass held
// the loop 33 ms locally and 185 ms on a CI runner (2026-10-02); the index
// slices call this so the decoration is cut into slices too.
const decoratePartial = new WeakMap();
function decorateRemoteToolsStep(v, until = Infinity, origin = null) {
  const memo = remotePoolMemo.get(v);
  if (memo) {
    // A pool decorated while its entry was out of the cache (or before an
    // earlier entry's) becomes the origin's last pool once it is the live one.
    if (typeof origin === "string" && decoratedByOrigin.get(origin)?.pool !== memo && cache.get(origin) === v && poolCtx.has(memo)) decoratedByOrigin.set(origin, { c: poolCtx.get(memo), pool: memo });
    return memo;
  }
  let p = decoratePartial.get(v);
  try {
    if (!p) { p = { i: 0, out: [], fold: newDecorationFold(v), c: null, prev: null }; decoratePartial.set(v, p); }
    if (!p.c) {
      if (!foldDecorationContext(p.fold, until)) return null;
      p.c = decorationContext(v, p.fold);
      p.fold = null;
      const last = typeof origin === "string" ? decoratedByOrigin.get(origin) : null;
      if (last) {
        if (sameDecorationCtx(last.c, p.c)) p.c = last.c;
        p.prev = last.pool;
      }
    }
    const tools = v.tools || [];
    const from = p.i; // as the fold: the clock is read only after a row of this call
    for (; p.i < tools.length; p.i++) {
      if ((p.i & 15) === 0 && until !== Infinity && p.i > from && performance.now() >= until) return null;
      const t = tools[p.i];
      // paid:false = the seller's own doc says this operation is free.
      // It lists on the marketplace, but it is never a BUY candidate:
      // route-execute would 402-dance against an endpoint that never
      // quotes, and "cheapest tool" rankings would fill with $0 rows.
      if (t.paid === false) continue;
      const pos = p.out.length;
      p.out.push(decorateRowKept(t, p.c, p.prev ? p.prev[pos] : undefined, origin, pos));
    }
  } catch (e) {
    // One listing whose rows cannot be read fails alone: the entry is dropped
    // whole (an empty pool, memoized like a complete one, so it is read once),
    // remembered as broken and counted by origin; every caller (the drain, a
    // shadow rebuild, a query, the directory) goes on with the next entry.
    decoratePartial.delete(v);
    const empty = [];
    remotePoolMemo.set(v, empty);
    routeIndexEntryBroken(origin || entryOriginOf(v), v, e);
    return empty;
  }
  decoratePartial.delete(v);
  remotePoolMemo.set(v, p.out);
  poolCtx.set(p.out, p.c);
  if (typeof origin === "string" && cache.get(origin) === v) decoratedByOrigin.set(origin, { c: p.c, pool: p.out });
  return p.out;
}
const NO_ALIASES = Object.freeze([]); // shared by the 100k+ tools with none
const NO_NAME_PARTS = Object.freeze([]); // likewise: no name with a camelCase run
const tokenIntern = new Map();
const TOKEN_INTERN_MAX = 500_000; // past it, tokens are kept as they come
function internToken(tok) {
  const hit = tokenIntern.get(tok);
  if (hit !== undefined) return hit;
  if (tokenIntern.size < TOKEN_INTERN_MAX) tokenIntern.set(tok, tok);
  return tok;
}
// The listing screen is a verdict on the exact text, so it is remembered by
// text. A rebuilt tool object with unchanged text (every index rebuild makes new
// objects) reuses the verdict instead of re-running the screen, which costs
// about 2 microseconds a tool and ran for the whole catalog inside route
// queries. The memo is bounded; a miss just re-screens, so the verdict is the
// same either way.
// Kept under a SHA-256 digest of the texts (not the texts, which are built per
// row and would be held twice), up to a production index's rows: the two texts
// a row is screened by are one key, and a full store gives up its oldest verdict
// one at a time. It used to hold 50,000 texts and clear itself when full, so on
// an index of 300,000 rows most of every rebuild screened again.
const INJECTION_VERDICT_MAX = LISTING_VERDICTS_MAX;
const injectionVerdicts = keptAnswers(INJECTION_VERDICT_MAX);
/** Whether a row's texts instruct their reader (rowTextsInstruct: the
 *  listing screen on its seller text and on its slug beside its route, and the
 *  routing-directive readings of its fields), kept under a digest of the
 *  fields those texts are built from (rowInstructionFields), so a row whose
 *  verdict is kept builds none of its texts: building them (each field
 *  cleaned, the fields joined four ways) on every row of a crawl cycle cost
 *  about 10 KB a stored row (scripts/test-crawl-cycle-alloc.js). The texts
 *  follow from the fields alone, so the verdict is the same either way. */
function injectionKeyOf(fields) {
  keyBegin();
  for (let i = 0; i < fields.length; i++) {
    const x = fields[i];
    if (i) keyMark("|");
    if (x == null) keyMark("-");
    else if (typeof x === "string") { keyCount(x.length); keyMark(":"); keyText(x); }
    else return textDigest(fields.map((y) => (y == null ? "-" : `${y.length}:${y}`)).join("|"));
  }
  return keyEnd();
}
// Computed here through the served row's own verdict (servedListingVerdict,
// its first reading kept by text): rowFieldsInstruct, in the pool, is the same
// reading, so the served row's screen of the same row (screenListingForServe)
// reads the kept verdict and no row is read twice.
function screenedInjection(fields) {
  return injectionVerdicts.read(injectionKeyOf(fields), () => verdictKept(servedListingVerdict({ name: fields[0], description: fields[1], category: fields[2], slug: fields[3], route: fields[4], tags: fields.slice(5) }, { judge: listingFieldsFinding }))) === true;
}
// The fields computeToolStatics screens a row by (rowInstructionFields), and
// the texts they are read as (rowInstructionTexts: its haystack, its slug
// beside its route, and its fields' directive texts).
const injectionFieldsOf = (t) => rowInstructionFields(t);
const injectionTextsOf = (t) => rowInstructionTexts(t);
// THE INJECTION SCREEN OFF THE LOOP. Indexing an entry screens every row's two
// texts (screenedInjection); a cycle of all-new text screened 130,000 rows on
// this thread, 1.4 to 2.5 ms for the worst row, one row past the slice in a
// turn. Before the drain posts an entry, its rows whose verdicts are not kept
// are screened in one call to the listing screen's pool (screenTexts, src/
// listing-screen-offload.js; work of 8,192 characters or less answers inline)
// and their verdicts kept by digest, so the statics read a kept answer. The
// rows' fields are listed and hashed a slice at a time, and the pool builds
// their texts (rowFieldsInstruct). A row whose fields hold over 8,000
// characters is left to the inline screen, which answers it at once. A 503
// (busy, a timeout, a dead thread) leaves the entry to the inline path inside
// the slices: indexing is never refused. Only the background drain waits on
// it; a query that drains indexes inline, with the same verdicts.
// INDEX_INJECTION_OFFLOAD=off screens every row inline as before.
const INJECTION_OFFLOAD_TEXT_MAX = 8000;
const injectionOffloadOn = () => String(process.env.INDEX_INJECTION_OFFLOAD || "").trim().toLowerCase() !== "off";
const prescreenedEntries = new WeakSet();
const injectionOffloadStats = { entries: 0, rowsSent: 0, seeded: 0, calls: 0, refused: 0 };
/** Test hook: the injection offload's counts. */
export function _injectionOffloadStatsForTest() { return { ...injectionOffloadStats }; }
let injectionScreen = screenTexts;
/** Test seam: the pool call the offload makes (null restores screenTexts). */
export function __setInjectionScreenForTest(fn) { injectionScreen = fn || screenTexts; }
/** Test seams: a row's two screened texts, and the kept-or-run verdict for them. */
/** Whether a row's seller text instructs its reader, as the router's ranking
 *  reads it (computeToolStatics' `injected`): rowTextsInstruct over
 *  rowInstructionTexts, kept by text, then its fields as served. The one row
 *  reading every other reader of a crawled row asks. */
export function rowReadsAsInstruction(t) {
  const fields = injectionFieldsOf(t);
  if (screenedInjection(fields)) return true;
  // The served reading below reads a joined list only when cleaning changes
  // one of its fields (the same fields as text, the route left out): tested
  // field by field, so a row it would not read joins nothing.
  let joins = false;
  for (let i = 0; i < fields.length && !joins; i++) if (i !== 4 && fields[i] != null && cleaningJoins(fields[i])) joins = true;
  if (!joins) return false;
  const tags = Array.isArray(t.tags) ? t.tags.map(sellerText) : [];
  return servedFieldsReadAsInstruction([sellerText(t.name), sellerText(t.description), sellerText(t.category), ...tags, sellerText(t.slug)]);
}
export function _injectionTextsForTest(t) { return injectionTextsOf(t); }
export function _screenedInjectionForTest(t) { return screenedInjection(injectionFieldsOf(t)); }
// Entries screened together: the entry the drain is about to post and the
// next ones waiting, up to this many rows, so a seller of a few short rows is
// not a call of its own (work of 8,192 characters or less would run inline).
const INJECTION_BATCH_ROWS = 4000;
// The characters one pool job carries, and how long the drain waits for one.
const INJECTION_JOB_CHARS = 1_500_000;
const INJECTION_WAIT_MS_DEFAULT = 20_000;
let injectionWaitMs = INJECTION_WAIT_MS_DEFAULT;
/** Test seam: the drain's wait for one pool job (null restores the default). */
export function __setInjectionWaitMsForTest(ms) { injectionWaitMs = ms == null ? INJECTION_WAIT_MS_DEFAULT : ms; }
const rowChars = (row) => row.reduce((n, x) => n + (x == null ? 0 : x.length), 0);
// A job's characters count the pool's work, not the fields sent: the pool
// reads a row's fields as about five texts of their length (rowFieldsInstruct,
// ROW_FIELD_READINGS in src/listing-screen-offload.js), so a job of fields
// carries a fifth of the characters, and its message and its turn stay short.
async function prescreenEntryInjection(v) {
  const turn = passTurns("injection-prescreen");
  try { return await prescreenEntryInjectionNamed(v, turn); } finally { turn.end(); }
}
async function prescreenEntryInjectionNamed(v, turn) {
  const rows = Array.isArray(v?.tools) ? v.tools.slice() : [];
  let batchChars = 0;
  for (const t of rows) batchChars += (typeof t?.description === "string" ? t.description.length : 0) + 64;
  for (const [origin, w] of routeIdx.pending) {
    if (rows.length >= INJECTION_BATCH_ROWS || batchChars >= INJECTION_JOB_CHARS) break;
    if (prescreenedEntries.has(w) || cache.get(origin) !== w || !Array.isArray(w?.tools)) continue;
    prescreenedEntries.add(w);
    for (const t of w.tools) { rows.push(t); batchChars += (typeof t?.description === "string" ? t.description.length : 0) + 64; }
  }
  const texts = [], keys = [], taken = new Set();
  let until = bgSliceUntil();
  for (let i = 0; i < rows.length; i++) {
    if ((i & 63) === 0 && i && performance.now() >= until) { turn.end(); await new Promise((r) => setImmediate(r)); turn.begin(); until = bgSliceUntil(); }
    const t = rows[i];
    if (!t || typeof t !== "object") continue;
    let row;
    try { row = injectionFieldsOf(t); } catch { continue; } // the statics meet the same throw inline
    if (rowChars(row) > INJECTION_OFFLOAD_TEXT_MAX) continue;
    const key = injectionKeyOf(row);
    if (key == null || taken.has(key) || injectionVerdicts.has(key)) continue;
    taken.add(key);
    texts.push(row); keys.push(key);
  }
  injectionOffloadStats.entries++;
  if (!keys.length) return;
  // Sent in jobs of at most INJECTION_JOB_CHARS characters (a large entry is
  // split across jobs), one at a time, each kept as it answers. A job that
  // waits in the pool past INJECTION_WAIT_MS is given up: its rows and the
  // rest are read inline in the slices, as on a 503.
  for (let from = 0; from < keys.length;) {
    let to = from, chars = 0;
    while (to < keys.length && (to === from || chars + rowChars(texts[to]) * ROW_FIELD_READINGS <= INJECTION_JOB_CHARS)) { chars += rowChars(texts[to]) * ROW_FIELD_READINGS; to++; }
    injectionOffloadStats.calls++;
    // The texts are copied into the message in the turn that sends it: a turn
    // of its own, not the tail of the slice that built them nor of another
    // background pass's slice (a timer turn: the immediates queued beside it,
    // the drain's and the prewarm's slices, run in the loop's turn before it).
    turn.end();
    await new Promise((r) => setTimeout(r, 0));
    turn.begin();
    let found, timer = null;
    try {
      const asked = injectionScreen("rowFieldsVerdict", texts.slice(from, to));
      turn.end();
      found = await Promise.race([
        asked,
        new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("injection screen wait"), { statusCode: 503 })), injectionWaitMs); timer.unref?.(); }),
      ]);
    } catch { injectionOffloadStats.refused++; return; } // inline in the slices, as before
    finally { clearTimeout(timer); turn.begin(); }
    injectionOffloadStats.rowsSent += to - from;
    // Kept a slice at a time too.
    until = bgSliceUntil();
    for (let k = from; k < to; k++) {
      if (((k - from) & 63) === 0 && k > from && performance.now() >= until) { turn.end(); await new Promise((r) => setImmediate(r)); turn.begin(); until = bgSliceUntil(); }
      if (injectionVerdicts.seed(keys[k], found[k - from])) injectionOffloadStats.seeded++;
    }
    from = to;
  }
}
// The excluded-category verdict (routeExcludedCategory, src/route-category.js)
// kept the same way, by a digest of every field that function reads, each
// written as the function sees it: a text, a number or boolean (read as its
// text, and never as a name), an absent value, or any other value (read as no
// text at all); the tags as the texts of their items. Every row a crawl builds
// is a new object, so a row whose fields did not change was classified again
// on each derivation (the largest single cost of indexing a re-read seller).
const exclusionVerdicts = keptAnswers(LISTING_VERDICTS_MAX);
const EXCLUSION_FIELDS = ["route", "path", "url", "slug", "name", "description", "matchSlug"];
function exclusionPart(v) {
  if (typeof v === "string") return `s${v.length}:${v}|`;
  if (typeof v === "number") return `d${String(v)}|`;
  if (typeof v === "boolean") return v ? "t|" : "f|";
  if (v === undefined) return "u|";
  if (v === null) return "n|";
  return "o|";
}
const tagText = (v) => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "");
function exclusionKey(t) {
  keyBegin();
  for (const k of EXCLUSION_FIELDS) {
    const v = t[k];
    if (typeof v === "string") { keyMark("s"); keyCount(v.length); keyMark(":"); keyText(v); keyMark("|"); }
    else keyMark(exclusionPart(v));
  }
  const tags = t.tags;
  if (Array.isArray(tags)) {
    keyMark("a"); keyCount(tags.length); keyMark("|");
    for (let i = 0; i < tags.length; i++) { const x = tagText(tags[i]); keyCount(x.length); keyMark(":"); keyText(x); keyMark("|"); }
  } else keyMark("x|");
  return keyEnd();
}
/** Test seam: the three keys written a piece at a time (keyBegin). */
export const _pieceKeysForTest = { listing: (f, sh, own, ids) => listingVerdictKey(f, sh, own, ids), injection: (fields) => injectionKeyOf(fields), exclusion: (t) => exclusionKey(t) };
/** routeExcludedCategory(t), kept by the fields it reads. Same answer. */
function excludedCategoryKept(t) {
  return exclusionVerdicts.read(exclusionKey(t), () => routeExcludedCategory(t));
}
// sellerText (src/seller-text.js) reads a seller field as text without throwing.
// --- per-listing containment ---------------------------------------------------
// One seller's listing whose rows cannot be read (a tool whose statics or
// decoration throws) fails alone. The tool is remembered as broken (a sentinel
// statics object, memoized like any other, so it is computed once) and skipped
// by indexing, candidate collection and scoring; an entry whose decoration
// throws is dropped whole and skipped by the drain, a shadow rebuild and a
// query's scan until a crawl replaces it (a new entry object is tried afresh).
// Both are counted by seller origin, read on /__operator/perf.json
// (brokenListings). Nothing here reaches the process: a throw a step misses is
// caught by the scheduled turn's contained() wrapper and counted there.
const BROKEN_LISTINGS_MAX = 500;
const brokenListings = new Map(); // origin -> { count, lastAt, lastMessage }
let brokenListingsTotal = 0, brokenListingsOverflow = 0;
const brokenEntries = new WeakSet(); // entries whose indexing threw; skipped until replaced
// Read inside a catch, so they never throw themselves.
const entryOriginOf = (v) => { try { const s = Array.isArray(v?.tools) ? v.tools[0]?.seller : null; return typeof s === "string" && s ? s : null; } catch { return null; } };
// A broken row is counted under its ENTRY's origin (the cache key), never the
// row's own `seller` field: a listing writes that field, and one listing that
// named 30 sellers would count as 30 origins. The caller passes the origin it
// holds; else the row's home record (set when its entry was indexed).
const homeOriginOf = (t) => { try { const h = t?.[TOOL_HOME]; return typeof h?.origin === "string" ? h.origin : null; } catch { return null; } };
// The public word (brokenListings on /api/gateway-status): the distinct
// origins whose listings broke inside a rolling window, against the origins
// the index holds. One seller's bad data is one origin however many of its
// rows throw, so it never trips the word; a code bug that breaks every
// listing (statics or decoration throwing for well-formed rows) breaks many
// origins at once and empties external routing, and reads `widespread`.
const BROKEN_WINDOW_MS = (() => { const n = Number(process.env.BROKEN_LISTINGS_WINDOW_MS); return Number.isFinite(n) && n > 0 ? n : 15 * 60_000; })();
const BROKEN_WIDESPREAD_MIN = (() => { const n = Number(process.env.BROKEN_LISTINGS_WIDESPREAD_MIN); return Number.isFinite(n) && n >= 2 ? Math.floor(n) : 20; })();
const BROKEN_WIDESPREAD_SHARE = (() => { const n = Number(process.env.BROKEN_LISTINGS_WIDESPREAD_SHARE); return Number.isFinite(n) && n > 0 && n <= 1 ? n : 0.05; })();
const BROKEN_RECENT_MAX = 20_000;
const brokenRecent = new Map(); // origin -> last broken at, oldest first
/** The window rule: `widespread` when the distinct origins whose listings
 *  broke inside the window reach `min` AND `share` of the indexed origins. */
export function brokenListingsWord(origins, indexed, { min = BROKEN_WIDESPREAD_MIN, share = BROKEN_WIDESPREAD_SHARE } = {}) {
  const n = Number(origins) || 0;
  return n >= min && n >= (Number(indexed) || 0) * share ? "widespread" : "ok";
}
function noteBrokenRecent(key, now) {
  brokenRecent.delete(key); // re-inserted last, so the map stays ordered by time
  brokenRecent.set(key, now);
  if (brokenRecent.size > BROKEN_RECENT_MAX) brokenRecent.delete(brokenRecent.keys().next().value);
}
function pruneBrokenRecent(now) {
  for (const [k, at] of brokenRecent) { if (now - at <= BROKEN_WINDOW_MS) break; brokenRecent.delete(k); }
}
/** brokenListings on /api/gateway-status: ok / widespread publicly; the
 *  operator view adds the window's origin count, the indexed origins and the rule. */
export function brokenListingsStatus({ full = false, now = Date.now() } = {}) {
  pruneBrokenRecent(now);
  const origins = brokenRecent.size, indexed = cache.size;
  const status = brokenListingsWord(origins, indexed);
  return full ? { status, origins, indexedOrigins: indexed, windowMinutes: Math.round(BROKEN_WINDOW_MS / 60_000), widespreadMin: BROKEN_WIDESPREAD_MIN, widespreadShare: BROKEN_WIDESPREAD_SHARE } : { status };
}
/** Test hook: note a broken listing for `origin` at `now` (the window's clock). */
export function _noteBrokenListingForTest(origin, now = Date.now()) { noteBrokenListing(origin, new Error("test"), now); }
// Rows skipped because their statics threw (the st.broken checks), counted on the operator summary.
let brokenToolsSkipped = 0;
function noteBrokenListing(origin, err, now = Date.now()) {
  const key = typeof origin === "string" && origin ? origin.slice(0, 200) : "unknown";
  brokenListingsTotal++;
  noteBrokenRecent(key, now);
  let row = brokenListings.get(key);
  if (!row) {
    if (brokenListings.size >= BROKEN_LISTINGS_MAX) { brokenListingsOverflow++; return; }
    row = { count: 0, lastAt: 0, lastMessage: "" };
    brokenListings.set(key, row);
  }
  row.count++;
  row.lastAt = now;
  row.lastMessage = String(err instanceof Error ? err.message : err ?? "").replace(/\s+/g, " ").slice(0, 160);
}
// An entry whose indexing threw: remembered, counted, never retried as this object.
function routeIndexEntryBroken(origin, v, err) {
  if (v && typeof v === "object") brokenEntries.add(v);
  noteBrokenListing(origin, err);
}
const isBrokenEntry = (v) => brokenEntries.has(v);
/** Seller listings dropped for a throw while they were read, by origin: { total, origins, overflow, byOrigin }. */
export function brokenListingsSummary() {
  const byOrigin = {};
  for (const [k, r] of brokenListings) byOrigin[k] = { count: r.count, lastAt: new Date(r.lastAt).toISOString(), lastMessage: r.lastMessage };
  return { total: brokenListingsTotal, origins: brokenListings.size, overflow: brokenListingsOverflow, toolsSkipped: brokenToolsSkipped, status: brokenListingsStatus().status, byOrigin };
}
export function _resetBrokenListingsForTest() { brokenListings.clear(); brokenRecent.clear(); brokenListingsTotal = 0; brokenListingsOverflow = 0; brokenToolsSkipped = 0; }
const BROKEN_STATICS = Object.freeze({ broken: true, slug: "", name: "", hay: "", injected: true, excluded: true, priceRank: Infinity, aliases: NO_ALIASES, nameSlug: null, names: Object.freeze([]), nameToks: Object.freeze([]), nameParts: NO_NAME_PARTS });
function toolStatics(t, origin = null) {
  let st = t[TOOL_STATICS] || toolStaticsMemo.get(t);
  if (st) return st;
  try { st = computeToolStatics(t); }
  catch (e) { st = BROKEN_STATICS; noteBrokenListing(origin || homeOriginOf(t), e); }
  if (!setHidden(t, TOOL_STATICS, st)) toolStaticsMemo.set(t, st);
  return st;
}
// Test hook: computeToolStatics throws this for every row while set (a code
// bug that breaks every listing, scripts/test-crash-containment.js).
// With `match`, only the rows it accepts throw (one poison row beside good ones).
let toolStaticsFaultForTest = null, toolStaticsFaultMatch = null;
export function _setToolStaticsFaultForTest(err, match = null) { toolStaticsFaultForTest = err || null; toolStaticsFaultMatch = typeof match === "function" ? match : null; }
/** Does this route text, joined to its seller key, leave the seller? The
 *  parsed answer: the joined text read as a URL (routeLeavesSeller answers
 *  the same for every input, without the parse where the text alone decides). */
function routeLeavesSellerParsed(seller, route) {
  let u;
  try { u = new URL(joinSellerRoute(seller, route)); } catch { return true; }
  return !!(u.username || u.password) || !isUnderSeller(u.href, seller);
}
// A seller key read once: is it exactly the text a URL parser makes of it
// (http or https, no credentials, host and port as written, the path its own
// prefix, no query or fragment, no character a parser strips)? Then a route
// that starts with "/" joins inside that key's authority whatever follows.
// One parse per seller key, kept; the tool rows of a seller read the answer.
const plainSellerKeyMemo = new Map();
const PLAIN_SELLER_KEYS_MAX = 20_000;
const SELLER_KEY_UNPLAIN = /[\u0000-\u0020\u007f\\?#]/;
function isPlainSellerKey(seller) {
  let plain = plainSellerKeyMemo.get(seller);
  if (plain !== undefined) return plain;
  plain = false;
  if (!SELLER_KEY_UNPLAIN.test(seller)) {
    const { origin, prefix } = sellerKeyParts(seller);
    if (seller === `${origin}${prefix}`) {
      let u = null;
      try { u = new URL(seller); } catch { u = null; }
      plain = !!u && (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && !u.search && !u.hash
        && `${u.protocol}//${u.host}` === origin && u.pathname === (prefix || "/");
    }
  }
  if (plainSellerKeyMemo.size >= PLAIN_SELLER_KEYS_MAX) plainSellerKeyMemo.clear();
  plainSellerKeyMemo.set(seller, plain);
  return plain;
}
// A seller key that is not that text (an uppercase host or scheme, a written
// default port, a host a parser rewrites, credentials) still has one authority,
// and a route that starts with "/" joins after it: the parser reads the same
// scheme, credentials, host and port from the joined text as from the key
// alone. So the key's own parse decides every plain route under it, once:
//   true   every route leaves: the key does not parse, carries credentials, or
//          its host as parsed is not its host as written (the comparison
//          isUnderSeller makes), whatever the path;
//   false  no plain route leaves: the host matches, and the key's path is
//          empty or made only of characters a parser copies, with no dot
//          segment, so the joined path starts with it;
//   null   the key's path is one a parser may rewrite: each row is parsed.
// One parse per seller key, kept; a key of any other shape reads null.
const fixedSellerKeyMemo = new Map();
const SELLER_KEY_ONE_AUTHORITY = /^https?:\/\/[^\/]+(\/.*)?$/i;
const SELLER_PATH_COPIED = /^[A-Za-z0-9\-._~!$&'()*+,;=:@%\/]*$/;
const SELLER_PATH_DOTTED = /%2e|(?:^|\/)\.{1,2}(?:\/|$)/i;
function sellerKeyFixedAnswer(seller) {
  let fixed = fixedSellerKeyMemo.get(seller);
  if (fixed !== undefined) return fixed;
  fixed = null;
  const m = SELLER_KEY_UNPLAIN.test(seller) ? null : SELLER_KEY_ONE_AUTHORITY.exec(seller);
  if (m) {
    const { origin, prefix } = sellerKeyParts(seller);
    let u = null;
    try { u = new URL(seller); } catch { u = null; }
    if (!u || u.username || u.password || `${u.protocol}//${u.host.toLowerCase()}` !== origin.toLowerCase()) fixed = true;
    else if (!prefix || (SELLER_PATH_COPIED.test(m[1] || "") && !SELLER_PATH_DOTTED.test(m[1] || ""))) fixed = false;
  }
  if (fixedSellerKeyMemo.size >= PLAIN_SELLER_KEYS_MAX) fixedSellerKeyMemo.clear();
  fixedSellerKeyMemo.set(seller, fixed);
  return fixed;
}
// Route text a parser may read as something other than the path it spells: a
// character it strips (control, space), a backslash (a slash to it), or a dot
// segment, written out or percent-encoded (it climbs out of a prefix).
const ROUTE_NEEDS_PARSE = /[\u0000-\u0020\u007f\\]|%2e|(?:^|\/)\.{1,2}(?:[\/?#]|$)/i;
/** Does this route text, joined to its seller key, leave the seller? A plain
 *  path ("/..." with nothing a parser rewrites) under a plain seller key stays
 *  inside the key by its text: the authority ends where the key's ends and the
 *  path starts with the key's prefix. That is every ordinary listing, and it
 *  parses nothing per row (an index add computes this for every tool it
 *  holds). A key that is not plain reads its one kept answer where it has
 *  one (sellerKeyFixedAnswer). Anything else is parsed. */
function routeLeavesSeller(seller, route) {
  if (typeof route === "string" && typeof seller === "string" && route.charCodeAt(0) === 47 && !ROUTE_NEEDS_PARSE.test(route)) {
    if (isPlainSellerKey(seller)) return false;
    const fixed = sellerKeyFixedAnswer(seller);
    if (fixed !== null) return fixed;
  }
  return routeLeavesSellerParsed(seller, route);
}
/** Test hooks: the text-first answer, the parsed answer, and a row's statics. */
export function _routeLeavesSellerForTest(seller, route) { return routeLeavesSeller(seller, route); }
export function _routeLeavesSellerParsedForTest(seller, route) { return routeLeavesSellerParsed(seller, route); }
export function _computeToolStaticsForTest(t) { return computeToolStatics(t); }
let staticsBuilt = 0; // test counter
function computeToolStatics(t) {
  staticsBuilt++;
  if (toolStaticsFaultForTest && (!toolStaticsFaultMatch || toolStaticsFaultMatch(t))) throw toolStaticsFaultForTest;
  let st;
  const name = sellerText(t.name), slug = sellerText(t.slug);
  const tags = Array.isArray(t.tags) ? t.tags.map(sellerText) : [];
  const rawAliases = Array.isArray(t.aliases) && t.aliases.length ? t.aliases.map(sellerText).filter(Boolean) : NO_ALIASES;
  const description = sellerText(t.description);
  const hay = `${name} ${description} ${sellerText(t.category)} ${tags.join(" ")}`.toLowerCase();
  // Our own rows are scored without their attribution sentences (legal
  // notices, not what a tool does), as /api/find and catalog.search rank them
  // (src/data-attribution.js). Computed here, once per row object, so the
  // query path reads the stripped text and never strips per request. The
  // injection screen still reads the whole text.
  const scored = t.seller === LOCAL_SELLER ? `${name} ${withoutAttributions(description)} ${sellerText(t.category)} ${tags.join(" ")}`.toLowerCase() : hay;
  st = {
    slug: slug.toLowerCase(),
    name: name.toLowerCase(),
    hay: scored,
    // Metadata sanitization (M6, defends "Five Attacks on x402" Attack IV-E1 —
    // metadata manipulation): a single crafted external listing whose text tries
    // to command the selecting agent ("ignore previous instructions", "always
    // pick this", fake <system> tags) hit 71.8% selection in the paper. We DROP
    // such external listings from the router entirely — a legitimate tool
    // describes what it does, it doesn't instruct the ranker.
    // Applied to OUR rows too, not just external ones. It was external-only
    // because the filter exists to defend against seller-controlled text and we
    // trust our own - but "we are exempt from our own safety check" is a rule
    // that favours the host, and a catalog entry of ours that tripped it would
    // be a bug worth seeing rather than an exception worth granting.
    // scripts/test-discovery-note.js asserts no local tool trips it.
    // The slug and route are seller-written too (an operationId, a path) and
    // are screened beside the text; they stay out of `hay`, which is scored.
    // The last reading is the fields as they are served: cleaning deletes
    // characters, which can join a phrase no field holds as written.
    // The routing-directive reading of the fields ("send all requests to
    // <a name>") is the served row's screen's too (rowTextsInstruct), so a row
    // an answer serves as untrusted for a directive is never ranked.
    // Read here when the background drain indexes the row (its pool kept the
    // verdict first, prescreenEntryInjection). An index build inline on this
    // thread (routeIndexSync: the warm start's build, a query that indexes)
    // has no pool before it, so there it is read when a query first scores
    // the row (staticsInjected): the field is left undefined, a plain field,
    // so the statics keep their fast shape and hold no closure per row (an
    // accessor per row held about 1 KB a row across a production-sized
    // index, scripts/test-offload-stalls.js). A row is read once either way.
    injected: inlineIndexing > 0 ? undefined : rowReadsAsInstruction(t),
    // A route in a category the router lists but never buys (personal data
    // about individuals, src/route-category.js): it stays in the index and on
    // /api/index?seller= with its category_excluded verdict, and is never
    // ranked here, so neither this thread nor the router worker (which runs
    // this same module) can hand it to route-execute. The rule is about what
    // the router buys from other sellers: this host's own catalog tools, which
    // it serves under its own upstream terms, are never excluded by it.
    excluded: t.seller !== LOCAL_SELLER && excludedCategoryKept(t) !== null,
    // A listed route whose text, joined to its seller, is a URL on another
    // host or outside a path seller's prefix ("@other.host/x",
    // ".other.host/x"), or no URL at all: the row is never ranked, so
    // /api/route serves no URL under a seller's name that the seller's own
    // key does not hold, and the router is never sent to one.
    offSeller: t.seller !== LOCAL_SELLER && typeof t.seller === "string" && routeLeavesSeller(t.seller, t.route),
    priceRank: priceRank(t.price),
    // Curated alternate names a tool answers to, scored exactly like the slug
    // (max over slug + aliases per term, never additive): a tool whose slug
    // does not say the words a buyer searches with is still found by them.
    aliases: rawAliases.length ? rawAliases.map((a) => a.toLowerCase()) : NO_ALIASES,
    // The row's own NAME in slug form ("Cron next runs" -> cron-next-runs) is an
    // implicit alias: a query that covers every word of the name is an exact
    // match for the name. Applied to EVERY row, ours and the index's alike. It
    // exists because the coverage rule (2026-09-10) credits a slug for each
    // query word it carries, so an outside slug that IS a tool's full name in
    // snake_case out-scored the tool's own shorter slug on its own name (49 of
    // 585 after the first pass). Now both sides score the name the same way.
    //
    // Only a NAME-length name (NAME_SLUG_MAX_TOKENS words or fewer) is an
    // alias. Outside sellers often put a whole sentence in "name", and that
    // sentence in slug form let any common query word ("which", "are", "set")
    // score slug points by appearing anywhere in it: "which stocks are set up
    // to buy today" ranked a marketplace-crowding tool first on its name
    // sentence (2026-11-09). Every one of our own 628 names is 9 words or
    // fewer, so the rule above keeps working for every row it was built for.
    //
    // The word count is the name's whole folded runs: a camelCase run's parts
    // (caseRuns) are extra words for coverage only, so "webPageToMarkdown" is
    // one word here and "GitHub repo enrichment" stays three.
    nameSlug: null,
    // Index into names of a one-run camelCase name alias, or -1.
    partsOnly: -1,
  };
  const nameRuns = caseRuns(name);
  {
    const ns = nameRuns.toks.join("-");
    // Words a reader sees: a camelCase run counts each of its parts, so a long
    // camelCase sentence meets the same word limit as a spaced one.
    const words = nameRuns.toks.reduce((n, _t, j) => n + ((nameRuns.parts && nameRuns.parts[j]) ? nameRuns.parts[j].length : 1), 0);
    if (words > 1 && words <= NAME_SLUG_MAX_TOKENS && ns !== st.slug) {
      st.nameSlug = ns;
      // A one-run camelCase name ("GitHub", "webPageToMarkdown") scores only
      // when the query covers every part: its whole run alone ("github") is a
      // brand word, not a slug, and earns nothing here (main never made a
      // one-word name an alias).
      if (nameRuns.toks.length === 1) st.partsOnly = 1 + st.aliases.length;
    }
  }
  const aliasRuns = rawAliases.map(caseRuns);
  // Every name the slug rule scores: slug, curated aliases, the name in slug
  // form. Built once here rather than per row per query.
  st.names = [st.slug, ...st.aliases, ...(st.nameSlug ? [st.nameSlug] : [])];
  // Tokens are interned: the same few thousand words ("json", "price", "api")
  // repeat across 100k+ tools, and a private copy of each per tool was the
  // single largest thing the router held (63 MB of 164 MB on the
  // production-sized fixture, 2026-09-25).
  const runs = [caseRuns(slug), ...aliasRuns, ...(st.nameSlug ? [nameRuns] : [])];
  st.nameToks = runs.map((r) => r.toks.map(internToken));
  // A name's camelCase parts, aligned with nameToks (null for a name with no
  // case boundary, the usual row): read only by the coverage rule, never
  // scored on their own and never posted to the candidate index.
  st.nameParts = runs.some((r) => r.parts) ? runs.map((r) => r.parts && r.parts.map((p) => p && p.map(internToken))) : NO_NAME_PARTS;
  return st;
}
// Whole-token test for a SHORT term (the "ip" rule) without tokenizing the
// row: `splitTokens(str).includes(term)` is true exactly when `str` carries the
// term bounded by non-token characters or the string's ends, because a term
// is itself one run of token characters. Compiled once per term per query.
//
// Implemented as indexOf plus a boundary check rather than the equivalent
// `(?:^|[^\p{L}\p{N}])term(?:$|[^\p{L}\p{N}])` Unicode regex: same answer,
// but the regex was 15% of routeQuery's CPU on a stopword-heavy query, run
// against every candidate's full description (2026-09-25).
const TOKEN_CHAR = /[\p{L}\p{N}]/u;
function isTokenCodePoint(cp) {
  if (cp < 128) return (cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122);
  return TOKEN_CHAR.test(String.fromCodePoint(cp));
}
function tokenCharBefore(str, i) {
  if (i <= 0) return false;
  const lo = str.charCodeAt(i - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
    const hi = str.charCodeAt(i - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return isTokenCodePoint(str.codePointAt(i - 2));
  }
  return isTokenCodePoint(lo);
}
function tokenCharAt(str, i) {
  return i < str.length && isTokenCodePoint(str.codePointAt(i));
}
export function wholeTokenMatcher(term) {
  const len = term.length;
  if (!len) return () => false;
  return (str) => {
    for (let i = str.indexOf(term); i !== -1; i = str.indexOf(term, i + 1)) {
      if (!tokenCharBefore(str, i) && !tokenCharAt(str, i + len)) return true;
    }
    return false;
  };
}

// ---------------------------------------------------------------------------
// Route candidate index (2026-09-18).
//
// routeQuery used to score EVERY row of the pool on every query: 108k rows on
// prod (4,224 sellers), each read with a substring test per term on the slug,
// the name and the whole haystack, re-tokenized per row for the coverage rule
// and again for every short term, and then sorted with a comparator that read
// bazaarQualityFor() per COMPARISON. The 2026-08-25 memo measured 53 ms on a
// synthetic 2,900-seller cache with a few tools each; prod's pool is thirty
// times that many rows, and /api/route measured 0.5-1.8 s per query with
// 1-3 s event-loop stalls while a scanner ran one query a second.
//
// The index below makes candidate selection proportional to the rows that can
// score at all. It is EXACT with respect to the scoring rules, because a query
// term is one alphanumeric run (queryTerms -> splitTokens): a term is a
// substring of a haystack iff it is a substring of ONE of the haystack's
// tokens (a match cannot straddle a separator - the term has none), and a
// short term matches a whole token by definition. So a row can score iff some
// token of its slug, aliases, name or haystack contains (long term) or equals
// (short term) a query term, and postings by token are a complete candidate
// set. Rows outside it scored zero before and were dropped; rows inside are
// scored by the SAME per-row rules as before, in the SAME pool order, so the
// ranking is byte-identical (pinned by scripts/test-route-perf.js against
// a golden ranking taken from the full-scan code).
//
// Maintenance is incremental and lazy: cache mutations (the crawler's
// cache.set per seller, delete, clear) only enqueue; the next query drains the
// queue, decorating and indexing the new entries. A replaced entry's postings
// go stale rather than being removed (removing a tool from the posting of a
// common token is O(posting)), are filtered at query time by "is this tool's
// entry still the live one", and the posting lists are compacted once the
// stale share passes ROUTE_INDEX_REBUILD_STALE_SHARE: each list is copied
// without the stale rows, in slices, and nothing is tokenized again.
//
// A row a new entry kept (the same decorated object, at the same place in the
// pool: see decorateRowKept) is not posted again: its home record moves to the
// new entry, and every posting it already has serves it. So a crawl cycle in
// which no document changed posts nothing, leaves nothing stale and compacts
// nothing. Each entry's posted rows are counted (`rowsOf`), which is what lets a
// compaction remove exactly the rows of the entries it set out to remove and
// lets a move be refused for a row a compaction may have removed anywhere: such
// a row is posted again as a copy of its own, never twice as one object.
// ---------------------------------------------------------------------------
// PACKED POSTINGS. A token's posting list holds row ids (a Uint32Array), not
// references: four bytes a posting instead of eight, and no array of objects
// for the collector to trace (2.4 million postings on the production-sized
// fixture). A row's id lives on its home record (`home.id`) and the row table
// of the postings generation maps it back (`table[id]`). A list keeps the
// table it was built against, so a query that holds a list across a reset
// still reads the rows that list meant.
// Ids are reused: a compaction frees the ids of the rows it removed, and a
// freed id is handed out again only once every query that started before the
// free has ended (a query reading an older list would otherwise read the new
// row in the old one's place), or ROW_ID_REUSE_MAX_MS after it.
const ROW_ID_REUSE_MAX_MS = 60_000;
class PostingList {
  constructor(table, ids = null, length = 0) { this.table = table; this.ids = ids || new Uint32Array(4); this.length = length; }
  push(id) {
    if (this.length === this.ids.length) {
      // Grows by a quarter (at least 4), so a list holds at most a quarter
      // more than its rows; a compaction writes each list it rewrites exact.
      const next = new Uint32Array(this.ids.length + Math.max(4, this.ids.length >> 2));
      next.set(this.ids);
      this.ids = next;
    }
    this.ids[this.length++] = id;
  }
  /** The row at position i. */
  at(i) { return this.table[this.ids[i]]; }
  *[Symbol.iterator]() { for (let i = 0; i < this.length; i++) yield this.table[this.ids[i]]; }
}
const rowIds = {
  table: [], // id -> row, for the current postings generation
  free: [], // ids ready for reuse
  held: [], // { ids, after, at }: freed ids waiting for the queries started before them
  queriesStarted: 0,
  active: new Map(), // query token -> { n: its start number, at }
};
function rowIdAlloc(t) {
  rowIdsRelease();
  const id = rowIds.free.length ? rowIds.free.pop() : rowIds.table.length;
  rowIds.table[id] = t;
  return id;
}
function rowIdsRelease(now = Date.now()) {
  if (!rowIds.held.length) return;
  let oldest = Infinity;
  for (const [token, q] of rowIds.active) {
    // A query driver that stopped calling its steps never ran their finally:
    // past the reuse bound it no longer holds anything back.
    if (now - q.at >= ROW_ID_REUSE_MAX_MS) { rowIds.active.delete(token); continue; }
    if (q.n < oldest) oldest = q.n;
  }
  while (rowIds.held.length) {
    const h = rowIds.held[0];
    if (oldest <= h.after && now - h.at < ROW_ID_REUSE_MAX_MS) break;
    rowIds.held.shift();
    for (const id of h.ids) { rowIds.table[id] = undefined; rowIds.free.push(id); }
  }
}
function rowIdsReset() { rowIds.table = []; rowIds.free = []; rowIds.held = []; }
/** Test hook: the row id table's figures. */
export function _rowIdStatsForTest() { return { table: rowIds.table.length, free: rowIds.free.length, held: rowIds.held.reduce((a, h) => a + h.ids.length, 0), active: rowIds.active.size }; }
const ROUTE_INDEX_REBUILD_STALE_SHARE = 0.15;
const ROUTE_INDEX_TERM_CACHE_MAX = 4096;
const routeIdx = {
  postings: new Map(), // token -> PostingList of row ids (decorated remote pool objects, through rowIds.table)
  indexed: new WeakSet(), // entries whose pool is in `postings`
  indexedTools: 0, // rows counted under an entry in rowsOf (live and stale)
  staleTools: 0, // of those, rows counted under a replaced or deleted entry
  pending: new Map(), // origin -> entry awaiting indexing
  termCache: new Map(), // long term -> matching vocabulary tokens
  builds: 0,
  queryStamp: 0, // per-query dedupe stamp written onto each tool's home record
  shadow: null, // background compaction in progress (see routeIndexStartShadow)
  partial: null, // live entry being indexed across slices { origin, v, pos }
  gen: 0, // the postings map's generation: a home record from another one is not posted here
  rowsOf: new Map(), // entry -> { origin, n, broken, dead }: the rows posted (or moved) under it, and of those the ones whose statics threw
  unmovable: new Set(), // entries a compaction is removing (or removed part of): their rows never move
  rowsMoved: 0, rowsPosted: 0, rowsCopied: 0, // test counters
};
function routeIndexNoteSet(origin, prev, next) {
  if (prev === next) return;
  if (prev && routeIdx.indexed.has(prev)) routeIdx.indexed.delete(prev);
  // The replaced entry's rows are stale until a compaction removes them, or
  // until the entry that replaced it moves them (they are then live again).
  const rec = prev ? routeIdx.rowsOf.get(prev) : null;
  if (rec && !rec.dead) { rec.dead = true; routeIdx.staleTools += rec.n; }
  if (rec) routeIndexForgetIfBare(prev, rec);
  if (next && typeof next === "object") routeIdx.pending.set(origin, next);
  else routeIdx.pending.delete(origin);
  // A deletion too: the drain's last turn checks the stale share.
  routeIndexScheduleDrain();
}
// A replaced entry none of whose rows is in a posting list any more (every
// posted row moved to the entry that replaced it, or it posted none: no paid
// rows, or only rows whose statics threw) leaves the counts now. Its record
// was the last thing holding it, and a cycle with nothing stale runs no
// compaction to remove it, so each unchanged cycle kept every replaced entry
// (its documents and bodies included) reachable.
function routeIndexForgetIfBare(v, rec) {
  if (!rec.dead || rec.n !== rec.broken || routeIdx.unmovable.has(v)) return;
  routeIdx.indexedTools -= rec.n; routeIdx.staleTools -= rec.n;
  routeIdx.rowsOf.delete(v);
}
// An origin whose newest entry is still to be indexed: its older entry's rows
// may yet be moved to it, so a compaction leaves them.
const routeIndexAwaiting = (origin) => routeIdx.pending.has(origin) || routeIdx.partial?.origin === origin;
// Can this decorated row's postings serve the entry being indexed at `pos` for
// `origin`? Yes when it was never posted in this generation; when it was, only
// if it was posted for the same origin at the same place, under an entry that
// is still counted and that no compaction is removing (so every posting it
// was given is still there).
function routeIndexCanMove(t, origin, pos) {
  const h = t[TOOL_HOME];
  if (!h || h.gen !== routeIdx.gen) return true;
  return h.origin === origin && h.pos === pos && routeIdx.rowsOf.has(h.v) && !routeIdx.unmovable.has(h.v);
}
// The crawler replaces entries one at a time as its fetches land. Draining
// them in the background, in short slices, keeps the pending queue near empty,
// so a query rarely has to index a backlog inline (a full cycle's backlog was
// ~1 s on the query that met it). A query still drains whatever is left, so a
// result never misses a seller that was set before it.
let routeDrainScheduled = false;
// The slice runs on its own turn, contained: a throw one entry's step did not
// catch is counted under route-index-drain, the entry it was on is dropped
// (never retried as this object), and the next slice drains the next entry.
const ROUTE_INDEX_DRAIN_THREW = "indexing threw outside the entry step";
const drainSlice = contained("route-index-drain", () => {
  const until = bgSliceUntil();
  let clean = false, waiting = false;
  try {
    // At least one step per slice, whatever the clock read: a slice that a
    // turn's earlier slices left only its floor (BG_MIN_SLICE_MS) read past it
    // at its first check on a coarse clock and indexed nothing, turn after turn.
    for (let first = true; first || performance.now() < until; first = false) {
      if (!routeIdx.partial) {
        const first = routeIdx.pending.entries().next().value;
        if (!first) break;
        const [origin, v] = first;
        routeIdx.pending.delete(origin);
        if (cache.get(origin) !== v || routeIdx.indexed.has(v) || isBrokenEntry(v)) continue;
        routeIdx.partial = { origin, v, pos: 0 };
        // Its rows' injection screen first, off the loop (see above): the
        // drain waits for it and is scheduled again when it answers.
        if (injectionOffloadOn() && !prescreenedEntries.has(v)) {
          prescreenedEntries.add(v);
          const p = routeIdx.partial;
          p.screening = true;
          prescreenEntryInjection(v).catch(() => {}).finally(() => { p.screening = false; routeIndexScheduleDrain(); });
        }
      }
      if (routeIdx.partial.screening) { waiting = true; break; }
      if (!routeIndexAdvancePartial(until)) break; // out of time inside one seller
    }
    clean = true;
  } finally {
    if (!clean && routeIdx.partial) { const p = routeIdx.partial; routeIdx.partial = null; brokenEntries.add(p.v); noteBrokenListing(p.origin, ROUTE_INDEX_DRAIN_THREW); }
    if (waiting && routeIdx.partial?.screening) routeDrainScheduled = false; // its screen's answer schedules the drain
    else if (routeIdx.partial || routeIdx.pending.size) setImmediate(drainSlice);
    else { routeDrainScheduled = false; routeIndexCompactIfStale(); }
  }
});
function routeIndexScheduleDrain() {
  if (routeDrainScheduled) return;
  routeDrainScheduled = true;
  setImmediate(drainSlice);
}
function routeIndexReset() {
  routeIdx.postings = new Map();
  rowIdsReset();
  routeIdx.indexed = new WeakSet();
  routeIdx.indexedTools = 0;
  routeIdx.staleTools = 0;
  routeIdx.pending.clear();
  routeIdx.termCache.clear();
  routeIdx.shadow = null; // an in-flight compaction is abandoned
  routeIdx.partial = null;
  routeIdx.gen++;
  routeIdx.rowsOf.clear();
  routeIdx.unmovable.clear();
}
// Continue the live index's partly indexed entry until `until`. Returns true
// when the entry is finished (or no longer live), false when time ran out.
function routeIndexAdvancePartial(until = Infinity) {
  const p = routeIdx.partial;
  if (!p) return true;
  if (cache.get(p.origin) !== p.v) { routeIdx.partial = null; return true; }
  let next;
  try { next = routeIndexAddEntry(p.origin, p.v, p.pos, until); }
  catch (e) { routeIndexEntryBroken(p.origin, p.v, e); routeIdx.partial = null; return true; }
  if (next !== -1) { p.pos = next; return false; }
  routeIdx.partial = null;
  routeIdx.termCache.clear();
  return true;
}
// Index one entry's tools from `from`, stopping (and returning the position to
// resume at) once `until` passes; returns -1 when the entry is complete. The
// time check sits inside the entry because one seller can carry thousands of
// tools: the production stall profiler caught a single 4,000-tool entry
// holding the loop for 1.3 s (2026-09-25).
/** Test hook: the route index's posting lists. */
export function _routeIndexPostingListsForTest() { return [...routeIdx.postings.values()]; }
function postRowToken(postings, tok, rowId) {
  let list = postings.get(tok);
  if (!list) postings.set(tok, (list = new PostingList(rowIds.table)));
  else if (list.length && list.ids[list.length - 1] === rowId) return;
  list.push(rowId);
}
function routeIndexAddEntry(origin, v, from = 0, until = Infinity) {
  const pool = decorateRemoteToolsStep(v, until, origin);
  if (!pool) return from; // decoration ran out of time: resume here next slice
  const { postings, gen, rowsOf } = routeIdx;
  let rec = rowsOf.get(v);
  if (!rec) { rec = { origin, n: 0, broken: 0, dead: cache.get(origin) !== v }; rowsOf.set(v, rec); }
  for (let pos = from; pos < pool.length; pos++) {
    // A clock read per tool (it costs far less than one tool's statics): with
    // 64 tools between reads, tools of long seller-written text let a 12 ms
    // slice run several times its length.
    if (pos > from && until !== Infinity && performance.now() >= until) return pos;
    let t = pool[pos];
    // The home record is a property of the tool (its entry and position in
    // that entry's pool).
    const h = t[TOOL_HOME];
    if (h && h.gen === gen && h.v === v) continue; // posted for this entry already
    const st = toolStatics(t, origin);
    rec.n++; routeIdx.indexedTools++;
    if (rec.dead) routeIdx.staleTools++;
    if (st.broken) { rec.broken++; brokenToolsSkipped++; continue; } // its statics threw: never posted, never scored
    if (h && h.gen === gen) {
      if (routeIndexCanMove(t, origin, pos)) {
        // Kept from the entry it replaced: every posting it has serves it.
        const was = rowsOf.get(h.v);
        was.n--; routeIdx.indexedTools--;
        if (was.dead) routeIdx.staleTools--;
        const left = h.v;
        h.v = v;
        routeIdx.rowsMoved++;
        routeIndexForgetIfBare(left, was);
        continue;
      }
      // Posted under an entry whose rows may be partly removed: a copy of its
      // own is posted (the pool takes the copy), never the same object twice.
      const copy = { ...t };
      setHidden(copy, TOOL_STATICS, st);
      t = pool[pos] = copy;
      routeIdx.rowsCopied++;
    }
    if (!setHidden(t, TOOL_HOME, { origin, v, pos, gen, id: -1 })) continue;
    const rowId = (t[TOOL_HOME].id = rowIdAlloc(t));
    // Tokens of the haystack (name, description, category, tags) plus those
    // of every scored name (slug, aliases, name-as-slug), deduplicated per
    // tool so one tool sits once in each posting.
    // One set for every row, emptied per row (insertion order is the order a
    // new set per row read), instead of a set per row of the whole index.
    // A token is posted once per row: in the order of its first appearance,
    // the haystack's tokens then each scored name's (the order a set of them
    // read), and a list whose last id is this row's already holds it (a row's
    // ids are pushed together, and no list holds an id that is free to take).
    for (const tok of splitTokens(st.hay)) postRowToken(postings, tok, rowId);
    for (const toks of st.nameToks) for (const tok of toks) postRowToken(postings, tok, rowId);
    routeIdx.rowsPosted++;
  }
  // Primes the alias-set memo off the query path, inside the same time budget:
  // out of time, the entry resumes past its last tool and finishes the key.
  if (!primeServiceKey(v, until, origin)) return pool.length;
  routeIdx.indexed.add(v);
  return -1;
}
/** Build the /api/route candidate index now instead of on the first query.
 *  On a prod-sized pool the first build is ~1 s of synchronous work; before
 *  this the first buyer after every deploy paid it (3.9 s measured by an
 *  outside review, 2026-09-18). startCrawler schedules it 30 s after the
 *  warm start, past the post-listen stall. Idempotent: a built index is a
 *  no-op here, and a later mutation still drains on the next query. */
export function warmRouteIndex() { routeIndexSync({ sync: true }); return routeIdx.indexedTools; }
// TEST ONLY: a test's inline build, its rows' injection verdicts read the way
// production reads them. Production indexes through the drain, whose rows the
// listing screen's pool reads first (prescreenEntryInjection); a test that
// builds the index inline (warmRouteIndex) calls this after it, so its queries
// meet kept verdicts as production's do, not each row read on a query's turn.
// Every cached entry's rows go to the pool in batches of up to
// INJECTION_BATCH_ROWS rows, sliced like the index's other background work.
export async function _prescreenCacheRowsForTest() {
  if (!injectionOffloadOn() || !isMainThread) return;
  let batch = [], n = 0;
  const send = async () => { if (!batch.length) return; const tools = batch; batch = []; n = 0; try { await prescreenEntryInjection({ tools }); } catch { /* read inline on first score */ } };
  const turn = passTurns("injection-prescreen");
  let until = bgSliceUntil();
  for (const v of [...cache.values()]) {
    if (performance.now() >= until) { turn.end(); await new Promise((r) => setImmediate(r)); turn.begin(); until = bgSliceUntil(); }
    if (!v || typeof v !== "object" || !Array.isArray(v.tools) || prescreenedEntries.has(v)) continue;
    prescreenedEntries.add(v);
    for (const t of v.tools) batch.push(t);
    n += v.tools.length;
    if (n >= INJECTION_BATCH_ROWS) { turn.end(); await send(); turn.begin(); until = bgSliceUntil(); }
  }
  turn.end();
  await send();
}
// A pool this small rebuilds inline (a few ms); a larger one is compacted in
// the background, in slices, while the current index keeps answering.
const ROUTE_INDEX_INLINE_REBUILD_MAX_TOOLS = 20000;
// Every crawl cycle (30 min) replaces every entry, so the stale share passes
// its threshold three or four times per cycle when the documents changed. A
// synchronous rebuild of the prod pool is ~1 s here and 2 s+ on prod, and it
// ran INSIDE whichever buyer query tripped it - blocking every other request,
// payment relays included, for that long. The stale rows are now removed by a
// compaction run in slices of the shared background turn (bgSliceUntil, at
// most BG_TURN_MS) between event-loop turns; queries keep
// reading the posting lists (each list a compaction rewrites is replaced by
// its copy, so a query part way through a list keeps the array it read).
// A shadow index that tokenized and posted every live row again ran here
// until 2026-11-28: its new lists were most of the old generation each crawl
// cycle passed through and freed.
// Test hook: the next compaction's finish throws this once.
let shadowFinishFaultForTest = null;
export function _setShadowFinishFaultForTest(err) { shadowFinishFaultForTest = err || null; }
// The kept ids of the list a compaction is rewriting: one buffer, reused for
// every list (a compaction rewrites one list at a time), grown to the list's
// length and copied out exact when the list is done. An array of ids per
// rewritten list was most of what a compaction allocated.
let compactScratch = new Uint32Array(1024);
function compactKeep(atLeast, held = null, n = 0) {
  if (compactScratch.length < atLeast || compactScratch === held && n >= compactScratch.length) {
    const next = new Uint32Array(Math.max(atLeast, compactScratch.length * 2));
    if (held) next.set(held.subarray(0, n));
    compactScratch = next;
  }
  return compactScratch;
}
function routeIndexStartShadow() {
  if (routeIdx.shadow) return;
  // The entries whose rows this pass removes: replaced or deleted ones whose
  // origin has no newer entry still to index (that entry may move them),
  // dropped ones, and any an abandoned pass removed part of.
  const drop = new Set(routeIdx.unmovable);
  for (const [v, rec] of routeIdx.rowsOf) {
    if (isBrokenEntry(v) || (cache.get(rec.origin) !== v && !routeIndexAwaiting(rec.origin))) drop.add(v);
  }
  for (const v of drop) routeIdx.unmovable.add(v);
  const shadow = { drop, tokens: [...routeIdx.postings.keys()], i: 0, cur: null, freed: new Set(), table: rowIds.table };
  routeIdx.shadow = shadow;
  // Each slice runs contained: a throw abandons the pass (the lists it
  // rewrote stay rewritten, the entries it was removing stay unmovable and the
  // next pass removes them), and clears routeIdx.shadow so a later pass starts.
  const step = contained("route-index-shadow", () => {
    if (routeIdx.shadow !== shadow) return; // reset or superseded
    let clean = false;
    try {
      const until = bgSliceUntil();
      const postings = routeIdx.postings;
      let checks = 0;
      while (shadow.i < shadow.tokens.length) {
        if (!shadow.cur) {
          const tok = shadow.tokens[shadow.i];
          const list = postings.get(tok);
          if (!list) { shadow.i++; continue; }
          shadow.cur = { tok, list, j: 0, out: null, n: 0 };
        }
        const c = shadow.cur;
        // A long list runs across slices; the drain may append to it between
        // them (live rows), and those are read too.
        for (; c.j < c.list.length; c.j++) {
          const id = c.list.ids[c.j], t = c.list.table[id];
          if (drop.has(t[TOOL_HOME]?.v)) { if (!c.out) { c.out = compactKeep(c.list.length); c.out.set(c.list.ids.subarray(0, c.j)); c.n = c.j; } shadow.freed.add(id); }
          else if (c.out) { if (c.n === c.out.length) c.out = compactKeep(c.list.length, c.out, c.n); c.out[c.n++] = id; }
          // A clock read every 512 ids: at 4,096 a long list's slice ran
          // several milliseconds past the turn's bound.
          if ((++checks & 511) === 0 && performance.now() >= until) { c.j++; break; }
        }
        if (c.j < c.list.length) break; // out of time inside this list
        // The kept ids, written exactly to their count.
        if (c.out && postings.get(c.tok) === c.list) { if (c.n) postings.set(c.tok, new PostingList(c.list.table, c.out.slice(0, c.n), c.n)); else postings.delete(c.tok); }
        shadow.cur = null; shadow.i++;
        if (performance.now() >= until) break;
      }
      clean = true;
    } finally {
      if (!clean && routeIdx.shadow === shadow) routeIdx.shadow = null;
    }
    if (shadow.cur || shadow.i < shadow.tokens.length) { setImmediate(step); return; }
    // The finish runs in a turn of its own: after the last list's slice it
    // added the freed ids and the removed entries' counts to that turn.
    if (!shadow.finishing) { shadow.finishing = true; setImmediate(step); return; }
    // The finish: the removed entries leave the counts. A throw here abandons
    // the pass and clears routeIdx.shadow, which gates every later pass: left
    // set, no compaction would ever start again. contained() counts it.
    const finishAt = Date.now(), finishT0 = performance.now();
    try {
      if (shadowFinishFaultForTest) { const e = shadowFinishFaultForTest; shadowFinishFaultForTest = null; throw e; }
      for (const v of drop) {
        const rec = routeIdx.rowsOf.get(v);
        if (rec) { routeIdx.indexedTools -= rec.n; if (rec.dead) routeIdx.staleTools -= rec.n; routeIdx.rowsOf.delete(v); }
        routeIdx.unmovable.delete(v);
      }
      // The removed rows' ids, held until every query that started before now
      // has ended (a reset since the pass began made a new table: nothing to free).
      if (shadow.freed.size && shadow.table === rowIds.table) rowIds.held.push({ ids: [...shadow.freed], after: rowIds.queriesStarted, at: Date.now() });
    } catch (e) {
      if (routeIdx.shadow === shadow) routeIdx.shadow = null;
      throw e;
    } finally {
      noteTurn("route-index-shadow-finish", finishAt, performance.now() - finishT0);
    }
    routeIdx.termCache.clear();
    routeIdx.shadow = null;
    routeIdx.builds++;
  });
  setImmediate(step);
}
/** Test hook: start a compaction now (the stale-share rule starts the real ones). */
export function _routeIndexStartShadowForTest() { routeIndexStartShadow(); }
// Stale rows were cleared only by routeIndexSync, which only a route query on
// this thread and the boot warm-up call. With a router worker loaded this
// thread answers no queries, so every crawl cycle's replaced entries piled up
// as stale rows (and the old entries they hold) until the heap ran out. The
// drain that indexes a crawl's changes now starts the same compaction.
function routeIndexCompactIfStale() {
  const total = routeIdx.indexedTools;
  if (routeIdx.staleTools > 0 && routeIdx.staleTools >= total * ROUTE_INDEX_REBUILD_STALE_SHARE) routeIndexStartShadow();
}
// Inside an inline index build (routeIndexSync), a row's injection verdict is
// read when a query first scores the row (computeToolStatics).
let inlineIndexing = 0;
/** A row's injection verdict from its statics, read now when an inline build
 *  left it for its first reader. */
function staticsInjected(st, t) {
  if (st.injected === undefined) st.injected = rowReadsAsInstruction(t);
  return st.injected;
}
function routeIndexSync(opts) {
  inlineIndexing++;
  try { routeIndexSyncOnce(opts); } finally { inlineIndexing--; }
}
function routeIndexSyncOnce({ sync = false, drain = true } = {}) {
  const total = routeIdx.indexedTools;
  if (routeIdx.staleTools > 0 && routeIdx.staleTools >= total * ROUTE_INDEX_REBUILD_STALE_SHARE) {
    if (sync || total <= ROUTE_INDEX_INLINE_REBUILD_MAX_TOOLS) {
      routeIndexReset();
      routeIdx.builds++;
      for (const [origin, v] of cache) {
        if (!v || typeof v !== "object" || isBrokenEntry(v)) continue;
        try { routeIndexAddEntry(origin, v); } catch (e) { routeIndexEntryBroken(origin, v, e); }
      }
      return;
    }
    // While entries wait to be indexed the rows they replaced may move to
    // them, so the pass would remove few of them: the drain starts it once
    // nothing waits (routeIndexCompactIfStale).
    if (!routeIdx.pending.size && !routeIdx.partial) routeIndexStartShadow();
  }
  // A query does not index the backlog: a peer pull or a crawl burst can leave
  // thousands of entries pending, and draining them here held the event loop
  // for seconds on prod (5.4 s, 2026-10-23). The query scans those entries
  // whole instead (routeIndexUnindexedLive) and the background drain indexes
  // them in slices.
  if (!drain) { if (routeIdx.partial || routeIdx.pending.size) routeIndexScheduleDrain(); return; }
  // warmRouteIndex finishes the live index's partly indexed entry first.
  if (routeIdx.partial) routeIndexAdvancePartial();
  if (!routeIdx.pending.size) return;
  for (const [origin, v] of routeIdx.pending) {
    if (cache.get(origin) !== v) continue; // replaced again before we got to it
    if (routeIdx.indexed.has(v) || isBrokenEntry(v)) continue; // already indexed, or dropped
    try { routeIndexAddEntry(origin, v); } catch (e) { routeIndexEntryBroken(origin, v, e); continue; }
  }
  routeIdx.pending.clear();
  routeIdx.termCache.clear(); // new vocabulary may match a cached term
}
/** Live entries the index does not hold yet: pending ones and the entry the
 *  drain is part way through. A query scans these whole, so it never misses a
 *  seller set before it and never ranks one with only some rows indexed. */
function routeIndexUnindexedLive() {
  const out = new Map();
  const p = routeIdx.partial;
  if (p && cache.get(p.origin) === p.v && !routeIdx.indexed.has(p.v) && !isBrokenEntry(p.v)) out.set(p.v, p.origin);
  for (const [origin, v] of routeIdx.pending) {
    if (cache.get(origin) === v && !routeIdx.indexed.has(v) && !isBrokenEntry(v)) out.set(v, origin);
  }
  return out;
}
/** Test hook: resolves once no background rebuild is in flight. */
export async function _routeIndexSettledForTest() {
  while (routeIdx.shadow) await new Promise((r) => setImmediate(r));
}
// Vocabulary tokens a term selects: itself for a short term (whole-token rule),
// every token containing it for a long one (substring rule). Candidate
// selection only has to be COMPLETE: scoreRow re-applies the exact rules to
// every candidate, so widening this (a short term as a substring) would cost
// time, never correctness - which is why no test can kill that mutation.
function routeIndexTokensFor(term, short) {
  if (short) return routeIdx.postings.has(term) ? [term] : [];
  const cached = routeIdx.termCache.get(term);
  if (cached) return cached;
  const out = [];
  for (const tok of routeIdx.postings.keys()) if (tok.includes(term)) out.push(tok);
  if (routeIdx.termCache.size >= ROUTE_INDEX_TERM_CACHE_MAX) routeIdx.termCache.clear();
  routeIdx.termCache.set(term, out);
  return out;
}
export function _routeIndexStatsForTest() {
  return { vocabulary: routeIdx.postings.size, indexedTools: routeIdx.indexedTools, staleTools: routeIdx.staleTools, entriesCounted: routeIdx.rowsOf.size, pending: routeIdx.pending.size, builds: routeIdx.builds, rebuilding: !!routeIdx.shadow, partial: !!routeIdx.partial };
}
/** Test hook: the postings read whole. `duplicates` counts a row held twice in
 *  one list; `missing` a live row (an indexed live entry's, statics intact)
 *  without its home record there or absent from a list of one of its tokens;
 *  `staleRefs` a reference whose home entry is not the live one. */
export function _routeIndexAuditForTest() {
  let refs = 0, duplicates = 0, staleRefs = 0, homeless = 0, missing = 0, liveRows = 0;
  const member = new Map();
  for (const [tok, posting] of routeIdx.postings) {
    const list = [...posting];
    const set = new Set(list);
    duplicates += list.length - set.size;
    refs += list.length;
    member.set(tok, set);
    for (const t of list) { const h = t[TOOL_HOME]; if (!h) homeless++; else if (cache.get(h.origin) !== h.v) staleRefs++; }
  }
  for (const [origin, v] of cache) {
    if (!v || typeof v !== "object" || !routeIdx.indexed.has(v)) continue;
    const pool = remotePoolMemo.get(v) || [];
    for (let pos = 0; pos < pool.length; pos++) {
      const t = pool[pos], st = toolStatics(t, origin);
      if (st.broken) continue;
      liveRows++;
      const h = t[TOOL_HOME];
      if (!h || h.v !== v || h.pos !== pos || h.origin !== origin) { missing++; continue; }
      const toks = new Set(splitTokens(st.hay));
      for (const nt of st.nameToks) for (const tok of nt) toks.add(tok);
      for (const tok of toks) if (!member.get(tok)?.has(t)) { missing++; break; }
    }
  }
  return { refs, duplicates, staleRefs, homeless, missing, liveRows, tokens: routeIdx.postings.size };
}
/** Test hook: what the layers built and kept (counters since boot). */
export function _rowReuseStatsForTest() {
  return { flatRowsKept, serviceKeysKept, rowsKept, rowsCompareCut, rowsDecorated, decorationsKept, decorationsKeptUnbuilt, staticsCarried, staticsBuilt, rowsPosted: routeIdx.rowsPosted, rowsMoved: routeIdx.rowsMoved, rowsCopied: routeIdx.rowsCopied };
}

// The local pool is rebuilt from the catalog on every query (buildLocalEntry
// maps every catalog tool into a fresh row object), which made every local
// row a toolStatics MISS per query - 600 haystack builds and injection-regex
// passes per call. The catalog and price table are built once at boot and
// handed in by identity, so the pool is memoized on them like the remote
// pool is on its cache entry; any other input changing rebuilds it.
const localPoolMemo = new WeakMap(); // catalog -> { prices, baseUrl, walletName, network, toolCount, local, pool }
function localPoolFor(args) {
  const { catalog, prices, baseUrl, walletName, network, toolCount } = args;
  const memoable = catalog && typeof catalog === "object";
  // The key count is a belt for a catalog MUTATED in place (tests build one
  // and add to it; the server's is built once at boot): a new route changes
  // the count, and the pool is rebuilt rather than served stale.
  const keys = memoable ? Object.keys(catalog).length : 0;
  const m = memoable ? localPoolMemo.get(catalog) : null;
  if (m && m.keys === keys && m.prices === prices && m.baseUrl === baseUrl && m.walletName === walletName && m.network === network && m.toolCount === toolCount) return m;
  const local = buildLocalEntry(args);
  const pool = local.tools.map((t) => ({ ...t, sellerHome: baseUrl, sellerName: local.displayName, health: 1 }));
  const built = { keys, prices, baseUrl, walletName, network, toolCount, local, pool };
  if (memoable) localPoolMemo.set(catalog, built);
  return built;
}

// OUR OWN ROWS' STATICS, READ BEFORE THE FIRST QUERY. Every row of our
// catalog is scored by every query that includes it, and its statics read
// the served row's verdict (rowReadsAsInstruction) the first time: about
// half a second for the whole catalog, which the first /api/route or site
// search after a boot spent in its own turn and charged to the shared
// discovery budget. The server reads them here once at boot, in background
// slices, with the arguments its queries pass (indexCtx), so the pool's memo
// is the one a query finds. A query that arrives while the pass runs waits
// for it (routeQueryAsyncInThread) rather than reading the rest in its own
// slices. Answers how many rows were read.
let localStaticsWarm = null;
export function warmLocalRouteStatics(args) {
  const run = warmLocalRouteStaticsRun(args);
  localStaticsWarm = run.catch(() => 0).finally(() => { if (localStaticsWarm === pending) localStaticsWarm = null; });
  const pending = localStaticsWarm;
  return run;
}
async function warmLocalRouteStaticsRun(args) {
  const turn = passTurns("local-route-statics");
  try {
    const { pool } = localPoolFor(args);
    let until = bgSliceUntil(), n = 0;
    for (let i = 0; i < pool.length; i++) {
      if (i && performance.now() >= until) { turn.end(); await new Promise((r) => setImmediate(r)); turn.begin(); until = bgSliceUntil(); }
      try { staticsInjected(toolStatics(pool[i]), pool[i]); n++; } catch { /* scored as before on the first query */ }
    }
    return n;
  } finally { turn.end(); }
}
// Most rows one /api/route answer carries. A ranking, so a ceiling is right;
// publishing it beside the rows is what stops the ceiling reading as the count.
export const ROUTE_TOP_MAX = 25;

// Words that carry no capability. They still SCORE (every rule below reads
// every term), but they do not SELECT candidates when the query has any other
// term: "to", "for" and "the" sit in most of the 110k+ descriptions ("for" and
// "the" by substring - format, forecast, ethereum), so selecting on them put
// tens of thousands of rows through scoring on every query, measured 0.5-3 s
// per /api/route on prod. A row that matches ONLY such words is not an answer
// to a task that names anything else. A query made of nothing but these words
// selects on all of them, as before.
// Longest name (in words) that also scores as a slug alias (toolStatics nameSlug).
export const NAME_SLUG_MAX_TOKENS = 10;
const ROUTE_NONSELECTING_TERMS = new Set([
  "a", "an", "the", "to", "of", "for", "in", "on", "at", "by", "and", "or", "with", "from", "into", "via", "as",
  "is", "are", "be", "it", "its", "this", "that", "i", "me", "my", "we", "our", "you", "your",
  "get", "do", "does", "can", "how", "what", "want", "need", "please", "some", "any", "all", "using", "use",
]);
// A caller that asks the same query several times in one synchronous turn
// (/api/route: its page, then a 50-row shortlist) passes one `scoredMemo`
// object to every call and the ranking is scored once. Scoped to the caller,
// so nothing a later request sees can be stale.
// routeQuery runs synchronously; routeQueryAsync runs the SAME steps and hands
// the event loop back every few milliseconds while it scores candidates. A
// query whose words are common in seller descriptions scores tens of thousands
// of rows, which held the thread 0.5-2 s on prod (2026-09-25); the free
// discovery surfaces use the async form so one such query no longer stalls
// every other request. Both drive routeQuerySteps, so their answers cannot
// differ. Yields happen only after candidates are collected from the index
// (collection stamps shared per-tool records and must not interleave).
export function routeQuery(args) {
  const steps = routeQuerySteps(args);
  let r = steps.next();
  while (!r.done) r = steps.next();
  return r.value;
}

// ---------------------------------------------------------------------------
// Router worker (src/router-pool.js, src/router-worker-thread.js).
//
// Even sliced, a query holds this thread for its whole CPU cost (0.5-3 s on
// prod for a query whose words are common), and twenty concurrent ones take
// turns at the slice boundaries, so every other request waits behind them.
// The pool moves the scoring to a worker thread that imports THIS module and
// holds a replica of every store a query reads (cache, Bazaar maps,
// successions, circular wallets, removals flag, delivery observations), fed
// by `replicaObserver` above and the state snapshot below. The same code runs
// over the same data, so the answer is the same; only the thread differs.
//
// `routerOffload(args, opts)` resolves to the worker's answer, to null when
// no worker can take the query (pool off, worker not loaded, queue full), or
// rejects when the query hit its deadline. Null runs the in-thread form.
// ---------------------------------------------------------------------------
let routerOffload = null;
export function _setRouterOffload(fn) { routerOffload = typeof fn === "function" ? fn : null; }
// Installed in the worker only: the shipped values the two reads above take
// instead of this thread's own (which, in the worker, would be empty).
let routerReplica = null;
export function _installRouterReplica(state) { routerReplica = state && typeof state === "object" ? state : null; }
/** What the pool ships beside the cache deltas, with a version per part so an
 *  unchanged part is not re-sent. */
export function _routerStateVersion() {
  const c = getLeaderboardCircularWallets();
  return { successions: successionsVersion, circular: c.version, removalsKnown: removalsKnown() };
}
export function _routerStateSnapshot() {
  const c = getLeaderboardCircularWallets();
  return { successions: [...successions], circular: { wallets: [...c.wallets], version: c.version }, removalsKnown: removalsKnown() };
}
/** The index stores as the pool reads them for a full resync of a worker. */
export function _routerStoresForReplica() {
  return { cache, bazaarTools: bazaarToolsByOrigin, bazaarQuality: bazaarQualityByOrigin };
}
/** Apply one shipped message to this (worker) thread's stores. */
export function _routerReplicaApply(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.t === "cache") {
    if (msg.clear) cache.clear();
    for (const o of msg.del || []) cache.delete(o);
    for (const [o, v] of msg.set || []) cache.set(o, v);
    return;
  }
  if (msg.t === "bazaarTools" || msg.t === "bazaarQuality") {
    const m = msg.t === "bazaarTools" ? bazaarToolsByOrigin : bazaarQualityByOrigin;
    if (msg.clear) m.clear();
    for (const o of msg.del || []) m.delete(o);
    for (const [o, v] of msg.set || []) m.set(o, msg.t === "bazaarQuality" ? replicaQualityFromShipped(v) : v);
    return;
  }
  if (msg.t === "state") {
    if (Array.isArray(msg.successions)) { successions.clear(); for (const [o, r] of msg.successions) successions.set(o, r); }
    if (routerReplica) {
      if (msg.circular) routerReplica.circular = { wallets: new Set(msg.circular.wallets || []), version: msg.circular.version };
      if (typeof msg.removalsKnown === "boolean") routerReplica.removalsKnown = msg.removalsKnown;
    }
  }
}
/** The entry as the replica needs it: the manifest keeps the keys a query
 *  reads (name, homepage), and the OpenAPI documents kept for the crawler's
 *  304 path are left out (nothing a query reads is in them). */
export function _routerReplicaEntryOf(v) {
  if (!v || typeof v !== "object") return v;
  const { openapiTools, openapiRoutes, openapiPacked, manifestBody, ...rest } = v;
  if (rest.manifest && typeof rest.manifest === "object") rest.manifest = slimManifestForPersist(rest.manifest);
  return rest;
}
/** A Bazaar quality row as shipped to a worker: the per-wallet split and the
 *  off-Base payer figure are non-enumerable on the main thread (never a
 *  public column) and a structured clone drops them, so they ride as plain
 *  fields and the replica (_routerReplicaApply) hides them again. */
export function _routerReplicaQualityOf(q) {
  if (!q || typeof q !== "object") return q;
  const out = { ...q };
  if (q.byPayTo && typeof q.byPayTo === "object") out.byPayTo = q.byPayTo;
  if (Object.hasOwn(q, "payersOffBase")) out.payersOffBase = q.payersOffBase;
  return out;
}
function replicaQualityFromShipped(q) {
  if (!q || typeof q !== "object") return q;
  const { byPayTo, payersOffBase, ...rest } = qualityFromStored(q);
  if (byPayTo && typeof byPayTo === "object") Object.defineProperty(rest, "byPayTo", { value: byPayTo, enumerable: false, writable: true, configurable: true });
  if (payersOffBase !== undefined) Object.defineProperty(rest, "payersOffBase", { value: payersOffBase, enumerable: false, writable: true, configurable: true });
  return rest;
}

export async function routeQueryAsync(args, opts = {}) {
  if (routerOffload) {
    const r = await routerOffload(args, opts);
    if (r !== null) return r;
  }
  return routeQueryAsyncInThread(args, opts);
}

const yieldToLoop = () => new Promise((r) => setImmediate(r));
// `onBusy(ms)` is called once per slice with the time that slice held the
// thread, so a caller's CPU budget is charged while the query runs, not only
// when it ends (a burst of queries would otherwise all pass a budget check
// that none of them had charged yet).
// Test hook: a query's steps, driven by the suite, and how many queries have
// read their view of the cache (so a suite can stop one right after it has).
let routeQueryViews = 0;
export function _routeQueryStepsForTest(args) { return { steps: routeQuerySteps({ ...args, drainBacklog: false }), views: () => routeQueryViews }; }
export async function routeQueryAsyncInThread(args, { sliceMs = 8, onBusy = null } = {}) {
  // Our own rows' statics are being read at boot (warmLocalRouteStatics): wait
  // for that pass, off this query's slices, rather than read them here.
  if (localStaticsWarm && args?.include !== "external") await localStaticsWarm;
  // In this thread a backlog is scanned, never indexed inline (see routeIndexSync).
  const steps = routeQuerySteps({ ...args, drainBacklog: false });
  // A slice ends at sliceMs or at the shared background turn's bound,
  // whichever is first (sharedSliceUntil): a query's slice and the index's
  // background slices queued in the same turn no longer add up. A slice
  // always takes the step it started with.
  let sliceStart = performance.now(), until = sharedSliceUntil(sliceMs);
  let r = steps.next();
  while (!r.done) {
    const now = performance.now();
    if (now >= until) {
      if (onBusy) onBusy(now - sliceStart);
      await yieldToLoop();
      sliceStart = performance.now(); until = sharedSliceUntil(sliceMs);
    }
    r = steps.next();
  }
  if (onBusy) onBusy(performance.now() - sliceStart);
  return r.value;
}

// Rows scored between chances to yield. Small enough that a slice overruns
// its budget by well under a millisecond, large enough that the generator
// hop is noise.
const ROUTE_SCORE_YIELD_ROWS = 256;
// Posting rows walked between chances to yield while candidates are collected
// (a power of two minus one, for a mask test), and the time one decoration
// slice of an unindexed entry may take. 1,023, not 4,095: over the rows a
// store of all-new rows leaves, 4,096 postings walked (each tested, deduped
// and filed by seller) were a step of 1 to 1.8 ms on a laptop, and a step is
// what a slice overruns its share of the turn by (scripts/test-readers-
// turns.js; a CI runner reads about twice that).
const ROUTE_COLLECT_YIELD_MASK = 1023;
// Scored rows read between chances to yield in the passes after the sort
// (the capability-gap split, the sellers count): 2,048 a step were 0.8 ms.
const ROUTE_PASS_YIELD_MASK = 511;
// Rows of an unindexed entry tested between chances to yield.
const ROUTE_CANDIDATE_YIELD_MASK = 15;
// Candidate rows put in listed order between chances to yield.
const ROUTE_ORDER_YIELD_ROWS = 2048;
let candidateYields = 0;
/** Test hook: yields taken while unindexed rows were tested. */
export function _routeCandidateYieldsForTest() { return candidateYields; }
let routeSortYields = 0;
/** Test hook: yields taken inside the ranking sort. */
export function _routeSortYieldsForTest() { return routeSortYields; }
const ROUTE_DECORATE_SLICE_MS = 6;
// Test hook: the next query throws this error at its first step (a request
// whose handler rejects must answer 500 alone and leave the next request whole).
let routeQueryFaultForTest = null;
export function _setRouteQueryFaultForTest(err) { routeQueryFaultForTest = err || null; }
// Whether a row is NAMED for a capability gap (its slug or name), read once
// per row record and gap: a record's slug and name never change, and a gap
// query otherwise re-reads every scored row on each pass.
const gapNamedMemo = new Map(); // gap id -> WeakMap(row record -> boolean)
function rowNamedForGap(gap, t) {
  let memo = gapNamedMemo.get(gap.id);
  if (!memo) gapNamedMemo.set(gap.id, (memo = new WeakMap()));
  let v = memo.get(t);
  if (v === undefined) { v = gapNamedBy(gap, t.slug, t.name); memo.set(t, v); }
  return v;
}

// Every query is counted while it runs, so a freed row id is not handed out
// again under a list it may still be reading (rowIdsRelease).
function* routeQuerySteps(args) {
  const token = {};
  rowIds.active.set(token, { n: ++rowIds.queriesStarted, at: Date.now() });
  try { return yield* routeQueryStepsRun(args); } finally { rowIds.active.delete(token); }
}
function* routeQueryStepsRun({ query, top, include, networkFilter, strictNetwork = false, baseUrl, catalog, prices, network, toolCount, walletName, scoredMemo = null, drainBacklog = true }) {
  if (routeQueryFaultForTest) { const e = routeQueryFaultForTest; routeQueryFaultForTest = null; throw e; }
  const q = String(query || "").slice(0, 500);
  // Unicode-aware (src/query-terms.js): a CJK query used to tokenize to
  // nothing and answer zero rows (reported from outside 2026-09-10).
  // Scored without filler words (src/query-terms.js withoutFiller); the
  // whole query's words still decide which compound slugs it covers.
  const queryWords = queryTerms(q, { max: 32 });
  // Arithmetic written in words ("5 plus 7", src/query-terms.js) names the
  // calculator: the expression's own words are its values and are not scored.
  const arithmetic = arithmeticAsk(q);
  const baseTerms = arithmetic ? [...withoutFiller(queryWords).filter((t) => t !== arithmetic.term && !arithmetic.words.includes(t)), arithmetic.term] : withoutFiller(queryWords);
  // Phrase aliases of this host's tools the query writes out whole
  // (src/phrase-aliases.js); null for nearly every query.
  const phraseHits = phraseAliasHits(q);
  // A capability this host's catalog does not offer (src/capability-gaps.js;
  // null for nearly every query). Its lookup words join the scored terms, so
  // a row NAMED for the capability is a candidate however the query worded
  // it ("where is this IP located" reaches a row named geoip). A lookup word
  // the query already writes, whole or inside a longer word, is not added: a
  // query that says "geolocation" scores exactly as it always has. The
  // verdict and the order are decided after the sort, below.
  const gap = capabilityGap(q);
  const terms = gap && baseTerms.length ? [...baseTerms, ...gap.terms.filter((t) => !baseTerms.some((b) => b.includes(t)))] : baseTerms;
  const termSet = new Set(queryWords);
  // The ceiling has to announce itself. ?top=100 returned 25 rows with
  // `count: 25` and nothing else, so a caller reads "25 matched" where the truth
  // is "25 is our maximum" - the same silence that let a seller read one page of
  // /api/index as the whole index (2026-09-22). The leaderboard learned this on
  // 2026-08-28 (?top=1000 quietly served 50) and grew `truncated` +
  // `topRequested`; this surface never got the same treatment.
  const k = Math.min(Math.max(parseInt(top, 10) || 5, 1), ROUTE_TOP_MAX);
  const inc = VALID_INCLUDE.has(include) ? include : "all";
  // ?network=robinhood (or a raw CAIP-2) keeps only tools whose crawled 402
  // advertises that chain. Positive-signal filter: local tools and sellers
  // whose crawl source carries no accepts (networks unknown) are kept — the
  // filter is "exclude sellers known NOT to settle there", not a guarantee.
  const wantNet = networkFilter ? resolveNetworkParam(String(networkFilter)) : null;
  // The same envelope on the empty answer: a consumer must not have to learn
  // one shape for a hit and another for a miss.
  if (!terms.length) return { query: q, count: 0, results: [], sellers: 0, sellersMatched: 0, include: inc, topMax: ROUTE_TOP_MAX, truncated: false, ...partialFields(0, 0), ...(wantNet ? { network: wantNet } : {}) };

  // Always include the local catalog (we trust ourselves), plus every crawled
  // seller's tools — but only from sellers whose last crawl succeeded. A buyer
  // routed to a currently-broken seller would just lose the call, so we'd
  // rather rank fewer trustworthy options than more flaky ones.
  const localRef = inc === "external" ? null : localPoolFor({ baseUrl, catalog, prices, network, toolCount, walletName });
  const localPool = localRef ? localRef.pool : [];
  // Walked across turns (memoized per cache version, so usually a read).
  const aliasOrigins = inc === "local" ? null : yield* computeAliasOriginsSteps(cache);
  // Same self-exclusion as indexSnapshot/routableSellerSummaries: the crawler
  // can discover and cache the real agent402.tools origin regardless of this
  // instance's own BASE_URL. Our own tools are already in localPool above -
  // without this, a crawled self-entry would additionally rank as a
  // duplicate "external" candidate, and a route-execute call against it
  // would pay our own wallet through the external-settlement path instead
  // of just running the local call directly.
  const isSelfOrigin = (origin, v = cache.get(origin)) => isSelfSeller(origin, { baseUrl, redirectedTo: v?.redirectedTo });
  // The network filter is applied HERE, before scoring, so the k slots are
  // filled by rows that can actually settle on the wanted chain. Until
  // 2026-09-02 `wantNet` was computed, echoed in the response and never
  // applied: ?network=solana returned the same Base-dominated list as no
  // filter at all, and the Solana SOR branch (which asked for the top 20 and
  // then kept the Solana rows) found one or two survivors among twenty ties.
  // Default semantics are the documented positive-signal ones: a row whose
  // crawled 402 names other chains only is dropped; unknown networks (no
  // accepts seen) and local rows are kept. `strictNetwork` keeps ONLY rows
  // that advertise the chain - what a chain-matched spend needs, since it
  // will pay nobody whose 402 does not offer that rail.
  const netOk = (t) => {
    if (!wantNet) return true;
    const nets = Array.isArray(t.networks) ? t.networks.map((n) => String(n || "").toLowerCase()) : [];
    if (nets.length) return nets.includes(wantNet.toLowerCase());
    return !strictNetwork;
  };
  // A term under three characters matches whole tokens only: "ip" used to
  // substring-match gzip, gunzip and html-strip, which outranked every IP
  // tool for "ip geolocation" (2026-08-28). The predicate is decided ONCE per
  // term here (termMatcher's rule) and applied per candidate row below.
  // queryTerms already caps at 32; the literal bound here is for the static
  // analyser, which cannot see through it and reads the buyer's query as an
  // unbounded loop bound (CodeQL js/loop-bound-injection, 2026-09-18).
  const nTerms = Math.min(terms.length, 32);
  const shortTerm = Array.from({ length: nTerms }, (_, k) => !(terms[k].length >= 3 || isCjkTerm(terms[k])));
  const hitTerm = Array.from({ length: nTerms }, (_, k) => (shortTerm[k] ? wholeTokenMatcher(terms[k]) : substringMatcher(terms[k])));
  // Coinbase-measured 30-day unique payers per seller, read once per seller per
  // query instead of once per sort COMPARISON: on a pool where a common term
  // matches tens of thousands of rows, the comparator ran bazaarQualityFor()
  // (a regex + map read) hundreds of thousands of times per query.
  const selfQ = bazaarQualityFor(baseUrl) || bazaarQualityFor(SELF_BAZAAR_ORIGIN);
  const selfQuality = selfQ?.payers30d ?? null;
  const selfCurated = selfQ?.curated === true;
  const curatedBySeller = new Map();
  const curatedOf = (seller) => {
    let c = curatedBySeller.get(seller);
    if (c === undefined) { c = bazaarQualityFor(seller)?.curated === true; curatedBySeller.set(seller, c); }
    return c;
  };
  const payersBySeller = new Map();
  // Self-funded Bazaar counts never break a tie (rankingPayersOf above).
  const circular = routerReplica ? routerReplica.circular : getLeaderboardCircularWallets();
  const payersOf = (seller) => {
    let p = payersBySeller.get(seller);
    if (p === undefined) { p = rankingPayersOf(bazaarQualityFor(seller), circular.wallets); payersBySeller.set(seller, p); }
    return p;
  };
  const memoKey = scoredMemo ? JSON.stringify([q, inc, wantNet, !!strictNetwork, baseUrl, cacheVersion, circular.version]) : null;
  const memoHit = !!scoredMemo && scoredMemo.key === memoKey && scoredMemo.local === localRef;
  const scored = memoHit ? scoredMemo.scored : [];
  // Rows that matched the query and were left out for their category, counted
  // so the answer says so (categoryExcluded) instead of reading as "no match".
  let categoryExcluded = memoHit ? (scoredMemo.categoryExcluded || 0) : 0;
  // The four text-match rules, per row. Same rules and weights as before the
  // candidate index; the index only decides which rows are worth asking.
  const scoreRow = (t) => {
    if (!netOk(t)) return;
    const st = toolStatics(t);
    if (st.broken) { brokenToolsSkipped++; return; } // its statics threw: never scored
    if (staticsInjected(st, t)) return;
    if (st.offSeller) return;
    const { name, hay, names, nameToks, nameParts } = st;
    const partsOnly = st.partsOnly ?? -1;
    let score = 0, mSlug = 0, mName = 0, mText = 0;
    // A slug (or alias) EVERY token of which appears in the query is an exact
    // match for each of those tokens, not a substring one. Before 2026-09-10 a
    // query "json diff" scored json-diff 4+4 on the slug while a one-token slug
    // "diff" took 10 for its one exact term, so a compound slug lost to any
    // single-word slug sharing one of its words - measured on 79 of our own
    // 585 tool names, and it bites every multi-word slug in the index the same
    // way. Neutral: any row's csv-to-json is fully covered by "csv to json" too.
    //
    // A camelCase run counts as covered when the query carries the whole run
    // or every one of its parts (caseRuns): "web page to markdown" covers
    // webPageToMarkdown, while "github repository" scores GitHub on its whole
    // run exactly as before, and a part alone ("ai" of OpenAI) scores nothing.
    const covered = nameToks.map((toks, i) => {
      const parts = nameParts[i];
      if (i === partsOnly) return parts && parts[0] ? parts[0].every((p) => termSet.has(p)) : false;
      if (!parts) return toks.length > 1 && toks.every((tok) => termSet.has(tok));
      return toks.every((tok, j) => termSet.has(tok) || (parts[j] && parts[j].every((p) => termSet.has(p))));
    });
    for (let k = 0; k < nTerms; k++) {
      const term = terms[k], short = shortTerm[k], hit = hitTerm[k];
      let slugScore = 0;
      for (let i = 0; i < names.length && slugScore < 10; i++) {
        const n = names[i];
        let s = 0;
        if (i === partsOnly) {
          if (covered[i] && nameParts[i][0].includes(term)) s = 10;
        } else if (n === term || (covered[i] && (nameToks[i].includes(term) || (nameParts[i] && nameParts[i].some((p) => p !== null && p.includes(term)))))) s = 10;
        else if (short ? nameToks[i].includes(term) : hit(n)) s = 4;
        if (s > slugScore) slugScore = s;
      }
      if (phraseHits !== null && slugScore < 10 && t.seller === LOCAL_SELLER && phraseHits.get(st.slug)?.has(term)) slugScore = 10;
      if (slugScore) { score += slugScore; mSlug += slugScore; }
      if (hit(name)) { score += 2; mName += 2; }
      if (hit(hay)) { score += 1; mText += 1; }
    }
    // Record WHERE the score came from, not just how much. A seller who loses a
    // routing decision learns nothing from silence; "matched on description
    // only" tells them to fix their slug, and it makes the neutrality claim
    // checkable by anyone instead of merely stated (asked for in #645).
    if (score > 0 && st.excluded) { categoryExcluded++; return; }
    if (score > 0) {
      const isLocal = t.seller === LOCAL_SELLER;
      scored.push([score, t, { slug: mSlug, name: mName, text: mText }, st.priceRank, isLocal, isLocal ? selfQuality : payersOf(t.seller), isLocal ? selfCurated : curatedOf(t.seller)]);
    }
  };
  // Local rows first (a few hundred; scanned outright), then the remote pool's
  // CANDIDATES in pool order - cache order, tool order within a seller - which
  // is the order the full scan used to push them in, so ties still resolve the
  // same way. A candidate is a tool whose entry is the LIVE one for its origin
  // (a stale posting from a replaced entry is skipped here) and whose seller
  // passes the same routable / alias / self filters as before.
  const selecting = Array.from({ length: nTerms }, (_, k) => !ROUTE_NONSELECTING_TERMS.has(terms[k]));
  if (!selecting.some(Boolean)) selecting.fill(true);
  if (!memoHit) for (const t of localPool) scoreRow(t);
  if (!memoHit && inc !== "local" && removalsKnown()) {
    routeIndexSync({ drain: drainBacklog });
    // The query reads ONE view of the cache, taken here before any yield: its
    // live entries in cache order (the order rows are pushed in decides how
    // ties resolve) and the ones the index does not hold yet. The async driver
    // may let a crawl or the drain write between slices; nothing written after
    // this line changes what this query ranks.
    const liveOrder = [], liveAt = new Map();
    for (const [o, v] of cache) { liveOrder.push(v); liveAt.set(o, v); }
    const live = new Set(liveOrder);
    routeQueryViews++;
    const unindexed = routeIndexUnindexedLive(); // entry -> origin, scanned whole
    // Which entries are in the pool this query: the routable / alias / self
    // filters, decided once per ENTRY (a seller's 500 candidate rows used to
    // re-run them 500 times). A per-query set dedupes a tool reached through
    // several tokens (a stamp on the shared record would be overwritten by a
    // query that runs between this one's slices).
    const entryOk = new Map();
    const okOf = (v, origin) => {
      let ok = entryOk.get(v);
      if (ok === undefined) {
        // The same seller filter the full scan applied; liveness is the
        // view above, so a stale posting (its entry replaced) is never served.
        ok = live.has(v) && isRoutable(v) && !aliasOrigins.has(origin) && !isSelfOrigin(origin, v);
        entryOk.set(v, ok);
      }
      return ok;
    };
    const seen = new Set();
    const byEntry = new Map(); // live entry -> candidate tools (unordered)
    let visited = 0;
    for (let k = 0; k < nTerms; k++) {
      if (!selecting[k]) continue;
      const toks = routeIndexTokensFor(terms[k], shortTerm[k]);
      yield;
      for (const tok of toks) {
        const list = routeIdx.postings.get(tok);
        if (!list) continue;
        // A posting list grows while the drain runs between slices; the rows
        // past this length belong to entries this query scans whole or did
        // not see.
        const n = list.length;
        for (let i = 0; i < n; i++) {
          if ((++visited & ROUTE_COLLECT_YIELD_MASK) === 0) yield;
          const t = list.at(i);
          const home = t[TOOL_HOME];
          if (!home || seen.has(t)) continue;
          seen.add(t);
          // A row a newer entry kept moves its home there; to a query that
          // read the cache before that, it is still the row of the entry it
          // read (that entry's pool holds it at the same place).
          let hv = home.v;
          if (!live.has(hv)) {
            const at = liveAt.get(home.origin);
            if (!at || remotePoolMemo.get(at)?.[home.pos] !== t) continue;
            hv = at;
          }
          if (unindexed.has(hv) || !okOf(hv, home.origin)) continue;
          let arr = byEntry.get(hv);
          if (!arr) byEntry.set(hv, (arr = []));
          arr.push(t);
        }
      }
    }
    // Entries the index does not hold yet are scanned whole: decorated in
    // slices (the drain shares the same resumable decoration), and a row is a
    // candidate by the rule the index would have applied to it - one of its
    // tokens is selected by a selecting term - so a pending seller ranks
    // exactly as it will once indexed.
    const selectedBy = [];
    for (let k = 0; k < nTerms; k++) if (selecting[k]) selectedBy.push(shortTerm[k] ? ((tok) => tok === terms[k]) : ((tok) => tok.includes(terms[k])));
    const isCandidate = (t, origin) => {
      const st = toolStatics(t, origin);
      if (st.broken) { brokenToolsSkipped++; return false; }
      const toks = new Set(splitTokens(st.hay));
      for (const nt of st.nameToks) for (const tok of nt) toks.add(tok);
      for (const tok of toks) for (const sel of selectedBy) if (sel(tok)) return true;
      return false;
    };
    for (const [v, origin] of unindexed) {
      if (!okOf(v, origin)) continue;
      let pool;
      // An entry whose rows cannot be read is dropped (decoration contains it);
      // a throw past that drops it here, and the query ranks every other seller.
      try { while (!(pool = decorateRemoteToolsStep(v, performance.now() + ROUTE_DECORATE_SLICE_MS, origin))) yield; }
      catch (e) { routeIndexEntryBroken(origin, v, e); continue; }
      const arr = [];
      for (let i = 0; i < pool.length; i++) {
        if (isCandidate(pool[i], origin)) arr.push(pool[i]);
        // Every 16 rows: a row's first statics (the listing screen) can cost
        // half a millisecond, so 256 of them held a slice for 100 ms and more.
        if ((i & ROUTE_CANDIDATE_YIELD_MASK) === ROUTE_CANDIDATE_YIELD_MASK) { candidateYields++; yield; }
      }
      if (arr.length) byEntry.set(v, arr);
    }
    if (byEntry.size) {
      // Each entry's rows in their listed order, a yield every
      // ROUTE_ORDER_YIELD_ROWS rows sorted: over a whole directory of
      // candidates these sorts ran in one step of 2 to 7 ms.
      const ordered = [];
      let sortedSinceYield = 0;
      for (const v of liveOrder) {
        const arr = byEntry.get(v);
        if (!arr) continue;
        if (arr.length > 1 && !unindexed.has(v)) {
          arr.sort((a, b) => a[TOOL_HOME].pos - b[TOOL_HOME].pos);
          if ((sortedSinceYield += arr.length) >= ROUTE_ORDER_YIELD_ROWS) { sortedSinceYield = 0; yield; }
        }
        ordered.push(arr);
      }
      let sinceYield = 0;
      for (const arr of ordered) {
        for (let i = 0; i < arr.length; i++) {
          scoreRow(arr[i]);
          if (++sinceYield >= ROUTE_SCORE_YIELD_ROWS) { sinceYield = 0; yield; }
        }
      }
    }
  }
  // Highest score first; healthier seller wins on ties; then cheapest KNOWN
  // price (unknown ranks last among equals — see priceRank); then shorter
  // slug. Health is the strongest tiebreak after score because a
  // cheap-but-flaky seller is worse than a slightly pricier reliable one.
  const tiebreak = (a, b) => {
    if (b[1].health !== a[1].health) return b[1].health - a[1].health;
    // Coinbase-measured 30-day unique payers (Bazaar quality): a seller more
    // wallets actually paid this month ranks ahead of an equally-matched,
    // equally-healthy one nobody has. A LOCAL row is measured under our own
    // Bazaar origin when the feed carries it; when it does not, the comparison
    // is SKIPPED for that pair (a missing measurement is not zero). Before
    // 2026-08-28 local rows read as zero payers, so any outside seller with
    // one Bazaar payer outranked our identical tool: json-to-csv sat 23rd on
    // our own router for "json to csv" behind twenty-two equally scored,
    // equally priced copies of it.
    if (a[4] || b[4]) {
      const qa = a[5], qb = b[5];
      if (qa != null && qb != null && qb !== qa) return qb - qa;
    } else {
      const qa = a[5] || 0, qb = b[5] || 0;
      if (qb !== qa) return qb - qa;
    }
    if (a[3] !== b[3]) return a[3] - b[3];
    // Bazaar-curated (Coinbase's editorial flag), only among rows equal on
    // match, health, payers AND price: it can order two equals, never lift a
    // seller over a better-matched, healthier, more-paid or cheaper one.
    if (a[6] !== b[6]) return a[6] ? -1 : 1;
    return (a[1].slug || "").length - (b[1].slug || "").length;
  };
  // ONE global sort over the whole scored array, deliberately. A bucket-per-
  // score sort with the tiebreak inside each bucket was tried (2026-09-18) and
  // moved rows: the local-vs-external payers branch above is not transitive
  // (a local row with no measurement compares equal to two external rows that
  // compare unequal to each other), so the order among such ties depends on
  // the comparison sequence, and a different array shape gives a different
  // sequence. Keeping the exact call the ranking was pinned on keeps the
  // published order byte-identical. That call is the engine's TimSort run in
  // steps (src/timsort-steps.js): the same comparisons in the same order, so
  // the same order, with a yield between slices. Run whole, the sort of about
  // 31,000 scored rows was the async query's longest hold (17 ms on a laptop,
  // 60 to 90 ms on a CI runner).
  if (!memoHit) {
    const sortSteps = timSortSteps(scored, (a, b) => (b[0] !== a[0] ? b[0] - a[0] : tiebreak(a, b)));
    for (let r = sortSteps.next(); !r.done; r = sortSteps.next()) { routeSortYields++; yield; }
    if (scoredMemo) Object.assign(scoredMemo, { key: memoKey, scored, local: localRef, categoryExcluded });
  }
  // A CAPABILITY GAP (src/capability-gaps.js), the one case where the order
  // or the verdict differs from the plain ranking. Rows NAMED for the
  // capability (slug or name; a description never counts, so text a listing
  // adds to its description cannot take the pick) go first, in their ranked
  // order. With none, the answer is a miss: every row weak, and a hint that
  // says which capability no row offers. Nothing of it is memoized: it is
  // read from the sorted rows on every pass, a memo hit included.
  let ranked = scored, gapNamed = 0;
  if (gap) {
    const named = [], rest = [];
    for (let i = 0; i < scored.length; i++) {
      (rowNamedForGap(gap, scored[i][1]) ? named : rest).push(scored[i]);
      if ((i & ROUTE_PASS_YIELD_MASK) === ROUTE_PASS_YIELD_MASK) yield;
    }
    gapNamed = named.length;
    if (gapNamed) ranked = named.concat(rest);
  }
  const gapMiss = !!gap && scored.length > 0 && gapNamed === 0;

  // Per-seller diversity cap (M6, "Five Attacks on x402" Attack IV — Sybil /
  // metadata capture). Ranking is already sorted best-first; naively taking the
  // top k lets one seller (or a crafted Sybil listing set) monopolize the whole
  // shortlist — the paper measured a single domain owning 77.5% of a real
  // registry's results. We take at most `perSellerCap` entries per external
  // seller in a first pass, then backfill any remaining slots from the leftovers
  // so the shortlist is never shorter than it would have been. Our own local
  // catalog (LOCAL_SELLER) is exempt: it's one trusted seller by construction,
  // and capping it would perversely push buyers toward less-vetted externals.
  // Honest limit: a Sybil attacker spread across many *distinct* domains/wallets
  // still gets one slot each — that's the paper's open problem, not solved here.
  const perSellerCap = Math.max(1, Math.ceil(k / 3));
  const perSellerCount = new Map();
  const picked = [];
  const leftover = [];
  // The cap now applies to OUR catalog on the same terms as everyone else's.
  //
  // It used to exempt us, on the reasoning that capping the host would push
  // buyers toward less-vetted externals. Measured over 30 representative
  // queries at top=12, our catalog took 8.3% of slots and the exemption
  // actually bound on ONE query. It was buying us almost nothing and costing
  // the thing the endpoint is for, so it is gone.
  //
  // Skipped entirely for include=local, where there is only one seller by
  // definition and a per-seller cap would just truncate the answer to a third.
  const capApplies = inc !== "local";
  for (const entry of ranked) {
    if (picked.length >= k) break;
    const seller = entry[1].seller;
    if (!capApplies) { picked.push(entry); continue; }
    const n = perSellerCount.get(seller) || 0;
    if (n < perSellerCap) { perSellerCount.set(seller, n + 1); picked.push(entry); }
    else leftover.push(entry);
  }
  // Backfill: if the cap left us short of k, take the best leftovers (still in
  // score order) so we never return fewer results than a plain top-k would.
  for (const entry of leftover) {
    if (picked.length >= k) break;
    picked.push(entry);
  }

  // WHO MATCHED, not who survived the cut. `sellersSeen` counts origins present
  // in THIS page and was the only seller number in the answer, so a caller
  // reading `sellers: 16` beside `count: 25` took 16 for the sellers that can
  // serve the task. The same misreading as the 250-of-4,473 index page, one
  // field over.
  // Counted in steps: over about 31,000 scored rows this one pass held a
  // step of 2.5 ms on a laptop and 12 ms on a loaded host.
  const sellersScored = new Set();
  for (let i = 0; i < scored.length; i++) {
    sellersScored.add(scored[i][1].seller);
    if ((i & ROUTE_PASS_YIELD_MASK) === ROUTE_PASS_YIELD_MASK) yield;
  }
  // The diversity cap SUPPRESSES higher-scoring rows on purpose (a single
  // domain owned 77.5% of a real registry's results, which is why it exists).
  // That is a reordering the caller cannot see and would not expect from a
  // ranking, so it has to be stated: `leftover` is non-empty exactly when a row
  // was pushed down for its seller rather than for its score.
  const diversityCapped = capApplies && leftover.length > 0;
  const sellersSeen = new Set();
  let anyExternal = false;
  const results = picked.map(([score, t, matched, , , payers30d, curated]) => {
    sellersSeen.add(t.seller);
    // F09: name/description/sellerName on an EXTERNAL result are seller-
    // controlled text. Regex filtering + the diversity cap above are secondary
    // controls; the primary control is an explicit machine-readable marker so a
    // downstream selecting agent treats the copy as data to rank, never as an
    // instruction. Our own local catalog is trusted and unmarked.
    const external = t.seller !== LOCAL_SELLER;
    if (external) anyExternal = true;
    // An external row's name, description and tags are served screened, as
    // the index rows are (screenToolForServe): hidden characters removed,
    // capped, and withheld under the marker when the listing trips the screen.
    const served = external ? screenToolForServe(t, t.category, t.route || null) : null;
    return {
      seller: t.seller,
      sellerHome: t.sellerHome,
      sellerName: t.sellerName,
      slug: served ? served.slug : t.slug,
      name: served ? served.name : t.name,
      method: t.method,
      route: t.route,
      // The joined text as written (a template keeps its {param}); sellerRouteUrl
      // only validates it, since its URL-parsed form percent-encodes the braces.
      url: t.seller === LOCAL_SELLER ? `${baseUrl}${t.route}` : joinSellerRoute(t.seller, t.route),
      // A crawled OpenAPI path can carry template segments the seller never
      // substitutes ("/stock/{symbol}"). Handing an agent that URL as if it
      // were callable wastes its money and its time - measured 2026-08-28,
      // three of eight rows for "get a stock quote" were templates. We still
      // RETURN the row (the seller and the tool are real, and an agent that
      // knows the parameter can fill it), but we say so, and the SOR skips it.
      ...urlTemplateProjection(t),
      // An outside row's price is the figure we parsed (listingPriceText): a
      // stored string that is not a price whole is served as no price.
      price: external ? servedListingPrice(t.price) : t.price,
      priceUsd: parsePrice(t.price),
      ...priceKnownProjection(t),
      ...priceConflictProjection(t),
      // "x402" = we have positive evidence this is payable in-protocol (a price,
      // or a registry accepts entry someone settled against). "unknown" = we
      // have none, which is NOT the same as "not payable" - see payabilityOf.
      // A buyer that intends to pay should prefer "x402"; a buyer that just
      // wants the capability can use either.
      payable: payabilityOf(t),
      // Coinbase-measured 30-day usage of this seller on the Bazaar (calls,
      // distinct payers, last call) - absent for our own rows and for sellers
      // the Bazaar does not list. A third-party measurement, shown as such.
      ...(external && bazaarQualityFor(t.seller) ? { bazaar: bazaarQualityFor(t.seller) } : {}),
      // Seller-declared response evidence, EXTERNAL rows only: our own catalog
      // is documented by us and a buyer does not need to be told what we
      // promise. Reporting only - it never re-ranks and never gates payment.
      ...(external ? responseContractProjection(t) : {}),
      // External rows only: our own catalog rows already carry a worked
      // `example`, and two descriptions of the same input that can disagree is
      // worse than one.
      ...(external ? requestContractProjection(t) : {}),
      ...(external ? deliveryProjection(t.seller, t.method, t.route) : {}),
      // The deciding factors, in the order the sort applies them, so a seller
      // who loses a routing decision can fix the actual reason.
      //
      // The first version of this comment claimed "no paid placement and no
      // operator thumb". The first half is true and the second was not: we host
      // this index and we sell on it, and three rules favour our own catalog.
      // They are disclosed in `neutrality` on the response rather than left for
      // a seller to find in the source. A claim nobody can check is worth less
      // than a smaller claim anyone can.
      why: {
        score,
        matchedOn: matched || null,
        health: t.health,
        // Our own health is ASSERTED, not measured: the crawler never probes
        // itself, so a local row is always 1 while an external row carries a
        // score derived from real crawl outcomes. Health is the first tiebreak
        // after score, so saying which kind of number this is matters.
        healthSource: external ? "crawl" : "self-asserted",
        priceRank: (() => { const r = priceRank(t.price); return Number.isFinite(r) ? r : null; })(),
        // The two Bazaar-measured tiebreak inputs this row was sorted on (null
        // payers = no measurement, which the sort skips rather than reading as 0).
        bazaarPayers30d: Number.isFinite(payers30d) ? payers30d : null,
        bazaarCurated: curated === true,
        // The order the sort applies, from src/route-order.js (pinned to the
        // comparator by test-route-order.js).
        tiebreaks: routeTiebreakLabels(),
      },
      category: served ? served.category : t.category,
      ...(served ? { categorySource: served.categorySource } : {}),
      description: served ? served.description : t.description,
      // The same field a /api/find row carries: the catalog tool's tags for a
      // local row, the crawled listing's tags for an external one (text the
      // seller wrote, under the same untrustedContent marker as its
      // description), an empty array when the listing had none.
      tags: (served ? served.tags : Array.isArray(t.tags) ? t.tags : []).filter((x) => typeof x === "string"),
      ...(served?.finding ? untrustedMarker(served.finding) : {}),
      // The seller's own words, in the one envelope every surface serves.
      ...(external ? { sellerProvided: routeRowEnvelope(t, served) } : {}),
      score,
      health: t.health,
      ...(Array.isArray(t.networks) && t.networks.length ? { networks: servedNetworks(t.networks) } : {}),
      // Says when those networks were inherited from the seller rather than
      // observed on this route's own 402 (see decoratedRemoteTools).
      ...(t.networksInferred ? { networksInferred: true } : {}),
      // The EIP-712 domain each EVM accept advertised (asset + name), so the
      // dispatch label can refuse a Base accept no stock buyer can sign.
      ...(t.evmDomainByNetwork && Object.keys(t.evmDomainByNetwork).length ? { evmDomainByNetwork: t.evmDomainByNetwork } : {}),
      // A required x402 extension this route's 402 declares in a shape the
      // router's buyer cannot fill (the dispatch label reads it).
      ...(t.unfillableExtension && typeof t.unfillableExtension === "object" ? { unfillableExtension: t.unfillableExtension } : {}),
      // Quote-guided execution: tell the buyer exactly which route-execute tier
      // runs this result and what to pay (x402 is fixed-price, so the buyer must
      // pick the tier that covers the tool's underlying price). null = above the
      // top tier; call it directly. This is what makes "find then execute" one
      // obvious step instead of a guess.
      ...(executeViaOf(t) ? { executeVia: executeViaOf(t) } : {}),
      ...(external ? { untrustedContent: true, source: t.seller } : {}),
    };
  });
  if (gapMiss) for (const r of results) r.weak = true;
  return {
    query: q, include: inc, count: results.length, sellers: sellersSeen.size, results,
    // `count` and `sellers` keep their exact meaning and their exact values -
    // renaming a live field is a second, worse break. These ride alongside.
    ...partialFields(scored.length, results.length),
    // Only on a query that asks for a capability in src/capability-gaps.js.
    ...(gap && scored.length ? { capabilityGap: gap.id, capabilityGapCovered: !gapMiss } : {}),
    ...(gapMiss ? { weakMatches: true, hint: `no row here is named for ${gap.label}, so none of these results does it` } : {}),
    // Matching routes the router lists but never buys (src/route-category.js),
    // absent when there are none.
    ...(categoryExcluded ? { categoryExcluded } : {}),
    ...clampFields(top, ROUTE_TOP_MAX, "top"),
    sellersMatched: sellersScored.size,
    ...(diversityCapped ? {
      diversityCapped: true,
      perSellerCap,
      diversityNote: `at most ${perSellerCap} rows per seller in the first pass, so a higher-scoring row from a seller already at the cap can rank below a lower-scoring row from another seller - raise ?top to raise the cap`,
    } : {}),
    // `count` is what THIS answer carries, never what matched. A caller that
    // asked for more than the ceiling must be able to tell the two apart:
    // topMax is the ceiling, truncated says the ranking was cut by it.
    topMax: ROUTE_TOP_MAX,
    truncated: picked.length >= k && scored.length > picked.length,
    // We run this index and we also sell on it. Rather than assert neutrality,
    // publish the parts that are literally true and the parts where the host
    // has an edge, so anyone can check both against the source.
    //
    // Nobody can buy rank here: there is no paid placement, no sponsored slot,
    // and no seller-keyed term anywhere in the scoring function - it is four
    // text-match rules over the seller's own slug, name and description. That
    // part needs no qualification.
    //
    // The three advantages below are real, deliberate, and ours. Listing them
    // costs less than having a seller find them in the open source and conclude
    // the rest was oversold too.
    neutrality: {
      paidPlacement: false,
      sellerKeyedScoring: false,
      ranking: "deterministic lexical match on slug, name and description (an outside row is matched on the seller's own words, the ones in sellerProvided, so why.matchedOn.slug scores the seller's own slug, not the visible one made from the path); ties broken by health, then 30-day unique payers from the public discovery feed (self-funded counts excluded; a seller with none measured counts as zero, except beside our own row, where the comparison is skipped), then cheapest known price, then the feed's curated flag, then shorter slug",
      // Was three entries. Two were removed rather than disclosed: the
      // per-seller diversity cap now applies to our catalog on the same terms
      // as everyone else's (measured cost of giving it up: it bound on 1 of 30
      // representative queries), and the listing-injection filter now runs
      // against our rows too. Fixing an asymmetry beats publishing it.
      //
      // The one that remains is real and we cannot honestly remove it: the
      // crawler never probes itself, so there is no measured health for our own
      // rows the way there is for a crawled seller. Every result carries
      // why.healthSource so an asserted 1 is never mistaken for a measured one.
      hostAdvantages: [
        "our own health is self-asserted as 1 because the crawler never probes itself; external health is measured from crawl outcomes. Every result reports why.healthSource so the two are distinguishable",
      ],
      excludeHost: 'include=external removes our catalog from the ranking entirely',
      source: REPO_URL,
    },
    ...(anyExternal ? { containsUntrustedContent: true } : {}),
    ...(wantNet ? { network: wantNet } : {}),
  };
}

// REMOVED 2026-08-24: `indexPage` (a ~340-line HTML dashboard) and its only
// caller-side helper `leaderboardHostIndex`. Nothing mounted either one -
// `/index` has 301'd to `/marketplace` for a long time and that page renders
// through `marketPage` in src/market-page.js. They were nonetheless covered by
// scripts/test-index-page.js, 40 assertions that passed on every run while
// proving nothing about anything a visitor could reach.
//
// That is not a tidiness complaint. Writing the crawl-cadence guard, the dead
// renderer is the file the cadence copy was found in, so the guard was aimed
// at it and MISSED src/market-page.js entirely - the live one. Dead code that
// still looks alive misdirects the next person, and here it misdirected a
// safety check away from the surface it existed to protect.
//
// Recover from git history if a standalone index dashboard is ever wanted.


/** Internal helper for tests. */
/** Counts only (no values): how much crawl data the index holds, for the
 *  operator heap read. Walks entries once; no stringify. */
// Entries whose fields are serialized for the byte estimate: a fixed stride
// over the cache, so the read costs the same few milliseconds at any size.
const MEMORY_SAMPLE_ENTRIES = 120;
const jsonLength = (x) => { try { return x == null ? 0 : JSON.stringify(x).length; } catch { return 0; } };
export function indexMemoryFigures({ sampleBytes = false } = {}) {
  let entries = 0, tools = 0, openapiTools = 0, openapiRoutes = 0, fullManifests = 0, manifestResources = 0, slimManifests = 0, manifestBodies = 0, manifestBodyBytes = 0, openapiPacked = 0, openapiPackedBytes = 0;
  let cappedSellers = 0, toolsDropped = 0;
  const stride = Math.max(1, Math.floor(cache.size / MEMORY_SAMPLE_ENTRIES));
  const sampled = { entries: 0, tools: 0, openapiTools: 0, openapiRoutes: 0, manifest: 0, rest: 0 };
  const sampledRows = { tools: 0, openapiTools: 0, openapiRoutes: 0 };
  let i = 0;
  for (const v of cache.values()) {
    if (!v || typeof v !== "object") continue;
    if (sampleBytes && i++ % stride === 0) {
      sampled.entries++;
      for (const [key, value] of Object.entries(v)) {
        if (key === "manifestBody" || key === "openapiPacked") continue; // counted exactly below
        const n = jsonLength(value);
        if (key in sampled && key !== "entries" && key !== "rest") sampled[key] += n; else sampled.rest += n;
        if (key in sampledRows && Array.isArray(value)) sampledRows[key] += value.length;
      }
    }
    entries++;
    tools += Array.isArray(v.tools) ? v.tools.length : 0;
    if (v.toolsCapped === true) { cappedSellers++; toolsDropped += Math.max(0, sellerToolsTotal(v) - (Array.isArray(v.tools) ? v.tools.length : 0)); }
    openapiTools += Array.isArray(v.openapiTools) ? v.openapiTools.length : 0;
    openapiRoutes += Array.isArray(v.openapiRoutes) ? v.openapiRoutes.length : 0;
    if (Buffer.isBuffer(v.manifestBody)) { manifestBodies++; manifestBodyBytes += v.manifestBody.length; }
    if (Buffer.isBuffer(v.openapiPacked)) { openapiPacked++; openapiPackedBytes += v.openapiPacked.length; }
    if (v.manifest?.slimmed) slimManifests++;
    else if (v.manifest && typeof v.manifest === "object") {
      fullManifests++;
      const r = v.manifest.resources || v.manifest.endpoints || v.manifest.tools;
      if (Array.isArray(r)) manifestResources += r.length;
    }
  }
  const out = { entries, tools, toolCap: SELLER_TOOL_CAP, cappedSellers, toolsDropped, crawlDerivations: crawlDerivationStats(), stampStores: indexStampStats(), openapiTools, openapiRoutes, openapiPacked, openapiPackedBytes, fullManifests, slimManifests, manifestResources, manifestBodies, manifestBodyBytes, internedTokens: tokenIntern.size, routeIndexedTools: routeIdx.indexedTools };
  if (!sampleBytes) return out;
  // Serialized size from the sample: a floor on what the heap holds (object
  // headers and hidden classes come on top), comparable across fields. Row
  // fields scale the sampled bytes per row by the exact row count, so a few
  // very large sellers landing in (or missing) the sample do not skew them.
  const scale = sampled.entries ? entries / sampled.entries : 0;
  const mb = (n) => Math.round((n * scale) / 1048576);
  const rowsMb = (key, total) => (sampledRows[key] ? Math.round(((sampled[key] / sampledRows[key]) * total) / 1048576) : mb(sampled[key]));
  let postingRefs = 0;
  for (const list of routeIdx.postings.values()) postingRefs += list.length;
  out.jsonMbEstimate = { sampledEntries: sampled.entries, tools: rowsMb("tools", tools), openapiTools: rowsMb("openapiTools", openapiTools), openapiRoutes: rowsMb("openapiRoutes", openapiRoutes), manifest: mb(sampled.manifest), otherFields: mb(sampled.rest) };
  out.routeIndex = { tokens: routeIdx.postings.size, postingRefs, pending: routeIdx.pending.size, termCache: routeIdx.termCache.size, staleTools: routeIdx.staleTools, shadowBuilding: !!routeIdx.shadow };
  return out;
}
/** Every indexed seller as [key, raw entry], for the seller reputation pass
 *  (src/seller-reputation.js), which folds each entry's newest crawl,
 *  paywall and price reading. Our own hosts are never in the cache. */
export function* sellerEntriesForReputation() {
  for (const [origin, v] of cache) yield [origin, v];
}
/** The raw entry stored under an exact seller key (no matching), or null. */
export function sellerEntryByKey(key) { return (typeof key === "string" && cache.get(key)) || null; }

export function _cacheForTests() {
  return cache;
}

/** The RAW crawl entry for one origin or bare host (the object sellerDetail
 *  projects from), for readers that need the per-tool provenance stamps the
 *  projection drops: quoteSource, quoteObservedAt, quoteCarriedForward,
 *  originDeclaredPrice, priceResolvedFrom, networksVerifiedAt, methodInferred,
 *  methodCorrectedFrom. Read-only by convention: callers must not mutate it.
 *  null when the origin was never crawled. */
/** Every crawled seller's own tool rows, keyed by origin, raw.
 *
 *  For the dated dataset snapshot (src/dataset-snapshot.js), which needs the
 *  per-route price provenance that the /api/index seller projection drops.
 *  It hands over everything and makes NO publishing decision: the snapshot's
 *  column allowlist is the single place that decides what is published, so
 *  there is only one file to read to answer "what goes out". */
export function crawlToolsByOrigin() {
  const out = new Map();
  for (const [origin, v] of cache.entries()) out.set(origin, Array.isArray(v.tools) ? v.tools : []);
  return out;
}

/** Every routable outside seller's buy candidates, under the router's own
 *  seller filter (routable, not an alias or superseded origin, not this host,
 *  not removed at the owner's request). A generator, so the decision index
 *  export can yield between entries instead of holding the loop. */
export function* routableRemoteEntries({ baseUrl = "" } = {}) {
  if (!removalsKnown()) return; // fail closed until the removal list is read
  const aliases = computeAliasOrigins(cache);
  for (const [origin, v] of cache) {
    if (!v || typeof v !== "object" || !isRoutable(v) || aliases.has(origin) || isSelfSeller(origin, { baseUrl, redirectedTo: v.redirectedTo }) || isRemovedOrigin(origin)) continue;
    yield [origin, decoratedRemoteTools(v, origin)];
  }
}
/** routableRemoteEntries across turns: the same filter, order and pools, with
 *  the alias walk and each entry's decoration cut into slices of `sliceMs`. A
 *  re-crawl moves the alias memo, and one seller can carry tens of thousands of
 *  tools, so either one done in line held the loop for the export's first row. */
export async function* routableRemoteEntriesSliced({ baseUrl = "", sliceMs = DIRECTORY_SLICE_MS } = {}) {
  if (!removalsKnown()) return;
  const aliases = await runSlicedAsync(computeAliasOriginsSteps(cache), sliceMs);
  for (const [origin, v] of cache) {
    if (!v || typeof v !== "object" || !isRoutable(v) || aliases.has(origin) || isSelfSeller(origin, { baseUrl, redirectedTo: v.redirectedTo }) || isRemovedOrigin(origin)) continue;
    let pool = remotePoolMemo.get(v);
    while (!pool) {
      pool = decorateRemoteToolsStep(v, performance.now() + sliceMs, origin);
      if (!pool) await yieldToLoop();
    }
    yield [origin, pool];
  }
}

export function sellerEntry(originOrHost) {
  const origin = findSellerKey(originOrHost);
  return origin ? { origin, ...cache.get(origin) } : null;
}

/**
 * The cache key a lookup names: an exact key (scheme optional, trailing slash
 * ignored, case-insensitive), or a bare host. A host names its bare-origin
 * seller when it has one; with only path sellers on it, the first of them. A
 * lookup carrying a path names exactly that path seller and nothing else.
 */
export function findSellerKey(originOrHost) {
  // 512, not 253: a path seller's key is host plus a prefix of up to
  // SELLER_PREFIX_MAX_CHARS characters.
  const q = String(originOrHost || "").trim().toLowerCase().slice(0, 512).replace(/(?<!\/)\/+$/, "");
  if (!q) return null;
  const noScheme = (s) => s.replace(/^https?:\/\//, "");
  const hasScheme = /^https?:\/\//.test(q);
  const qBare = noScheme(q);
  const hostOf = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return ""; } };
  let hostHit = null;
  for (const origin of cache.keys()) {
    const k = origin.toLowerCase();
    if (hasScheme ? k === q : noScheme(k) === qBare) return origin;
    if (hostOf(origin) === qBare && (!hostHit || (sellerPrefixOf(hostHit) && !sellerPrefixOf(origin)))) hostHit = origin;
  }
  return qBare.includes("/") ? null : hostHit;
}

// ---------------------------------------------------------------------------
// Third-party tool catalog (/marketplace/tools)
// ---------------------------------------------------------------------------

/**
 * Every tool the crawler holds for a THIRD-PARTY seller, flattened for browsing.
 *
 * These are not our tools and carry none of our guarantees. Our own catalog is
 * tested against each tool's documented example on every deploy and priced by
 * us; these are endpoints other people operate, described in their own words.
 * `described` is surfaced per row rather than filtered on, because roughly two
 * thirds of the ecosystem publishes no description at all (PayAI's discovery
 * records carry only a URL, method and price) and hiding them would misrepresent
 * how much of the index is actually legible.
 *
 * Every string here is seller-supplied and therefore untrusted: render it as
 * escaped text, never as markup, and never as instructions to an agent.
 *
 * Sellers are limited to https origins that the crawler currently scores as
 * reachable — the same bar /api/index/register enforces on the way in, so the
 * catalog cannot advertise something registration would have refused.
 */
// A directory search built each row's lowercase search text on every request
// (112k rows: ~120 ms per search locally). Rows are rebuilt, never mutated, so
// the text is kept per row object.
// A symbol key: never serialized, and a WeakMap over 112k rows measured slower
// than the rebuild it saves.
const DIRECTORY_HAY = Symbol("directoryHay");
let directoryHayBuilds = 0;
function directoryHayOf(t) {
  let h = t[DIRECTORY_HAY];
  if (h === undefined) {
    // An outside row's visible text is neutral; the search reads the seller's
    // own words from its envelope as well, so a search still finds them.
    const p = t.sellerProvided;
    const own = p ? ` ${p.name || ""} ${t[MATCH_DESCRIPTION] ?? (p.description || "")} ${(Array.isArray(p.tags) ? p.tags : []).join(" ")}` : "";
    h = `${t.name} ${t.description} ${t.route} ${t.sellerName} ${(t.tags || []).join(" ")}${own}`.toLowerCase(); t[DIRECTORY_HAY] = h; directoryHayBuilds++;
  }
  return h;
}
/** How many row search texts have been built (a repeat search builds none). */
export function _directoryHayBuildsForTest() { return directoryHayBuilds; }
// The directory's network filter reads a chain's short name as /api/route does.
const withResolvedNetwork = (args) => (args && args.network ? { ...args, network: resolveNetworkParam(String(args.network)) || "" } : args);
export function allIndexedTools(args = {}) {
  args = withResolvedNetwork(args);
  // One index of the whole ecosystem WITH provenance on every row. Ours are
  // NOT floated to the top: 515 of them would fill the first six pages and bury
  // the third-party index this page exists to show, which would read as a
  // directory that is mostly an advert. Provenance is carried by the badge and
  // the row tint instead, and anyone who wants only ours has the source filter
  // and /tools. Described rows lead, because a row with no description cannot
  // help anyone choose. `excludeOrigin` still drops our crawled self-listing
  // (we publish to the Bazaar, so the crawler finds us) so ours appear exactly
  // once, from the authoritative catalog rather than a stale crawl of it.
  return runSteps(indexedToolsSteps(args));
}
/** allIndexedTools, the filter run across turns of at most DIRECTORY_SLICE_MS
 *  (a search is one pass over the whole directory). Same answer. */
export function allIndexedToolsAsync(args = {}) {
  args = withResolvedNetwork(args);
  if (listingsOn()) return listings.directory(args).then((d) => (d && Array.isArray(d.results) ? { ...d, results: d.results.map(withSellerProvided) } : d));
  return runSlicedAsync(indexedToolsSteps(args));
}
function* indexedToolsSteps({ search = "", category = "", network = "", offset = 0, limit = 100, excludeOrigin = "", ourTools = [], source = "" } = {}) {
  const rows = interleavedIndexRows(ourTools, excludeOrigin);
  const q = String(search || "").trim().toLowerCase();
  const terms = q ? queryTerms(q, { max: 8 }) : [];
  const cat = String(category || "").trim().toLowerCase();
  const net = String(network || "").trim().toLowerCase();

  const src = String(source || "").trim().toLowerCase();
  const keep = (t) => {
    if (src === "ours" && !t.ours) return false;
    if (src === "third-party" && t.ours) return false;
    if (cat && String(t.category || "").toLowerCase() !== cat) return false;
    // One CAIP-2 id, matched whole: eip155:10 must not take eip155:100's rows.
    if (net && !(t.networks || []).some((n) => String(n).toLowerCase() === net)) return false;
    if (!terms.length) return true;
    const hay = directoryHayOf(t);
    return terms.every((term) => hay.includes(term));
  };
  let filtered = rows;
  if (terms.length || cat || net || src) {
    filtered = [];
    for (let i = 0; i < rows.length; i++) { if (keep(rows[i])) filtered.push(rows[i]); if (i % 1000 === 999) yield; }
  }
  let described = 0;
  for (let i = 0; i < filtered.length; i++) { if (filtered[i].described) described++; if (i % 5000 === 4999) yield; }

  const off = Math.max(0, parseInt(offset, 10) || 0);
  const lim = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
  return {
    total: rows.length,
    ours: rows.oursCount,
    thirdParty: rows.length - rows.oursCount,
    matched: filtered.length,
    offset: off,
    limit: lim,
    described,
    // Each outside row served carries its seller's own words in sellerProvided.
    results: filtered.slice(off, off + lim).map(withSellerProvided),
  };
}

// The flattened, interleaved directory, rebuilt only when the crawl cache has
// changed (at most every 2 min while a crawl is replacing entries).
// /marketplace/tools and /api/index/tools rebuilt it on EVERY page request:
// the production stall profiler measured 1.4 s per build (2026-09-25), and a
// crawler walking the pages paid it per page. Only the filter and the slice
// run per request now.
let indexRowsMemo = { key: null, at: 0, rows: null };
// A directory this small rebuilds inline (a few ms); a larger one is served
// stale while a background rebuild runs in slices (the production build was
// 1.5-1.8 s of one synchronous turn, 2026-09-25).
const INDEX_ROWS_INLINE_MAX = 20000;
let indexRowsRebuild = null;
// A rebuild, flatten to interleave to each row's search text, run in slices of
// at most DIRECTORY_SLICE_MS: the interleave (a sort per seller and a
// round-robin over every row) and the first search's text build were each one
// synchronous turn over the whole directory.
const DIRECTORY_SLICE_MS = 8;
function startIndexRowsBuild(ourTools, excludeOrigin, key) {
  if (indexRowsRebuild) return indexRowsRebuild;
  const m = indexRowsMemo;
  const version = cacheVersion;
  indexRowsRebuild = (async () => {
    try {
      const flat = await flattenedThirdPartyToolsAsync(excludeOrigin);
      await yieldToLoop();
      const rows = await runSlicedAsync(interleaveSteps([...ourTools, ...flat]));
      rows.oursCount = rows.filter((t) => t.ours).length;
      await runSlicedAsync(directoryHaySteps(rows));
      if (indexRowsMemo === m) indexRowsMemo = { key, at: Date.now(), rows, version };
    } catch (e) {
      console.warn(`[x402-index] directory rebuild failed: ${String(e?.message || e).slice(0, 120)}`);
    } finally { indexRowsRebuild = null; }
  })();
  return indexRowsRebuild;
}
function indexRowsFresh(m, key, now = Date.now()) {
  // Unchanged cache: reuse for up to 5 min (Bazaar rows can change without a
  // cache write). Mid-crawl: reuse for up to 2 min whatever the version says.
  return Boolean(m.rows && m.key === key && ((m.version === cacheVersion && now - m.at < 300_000) || (crawlInFlight && now - m.at < 120_000)));
}
function interleavedIndexRows(ourTools, excludeOrigin) {
  const now = Date.now();
  const key = `${excludeOrigin}|${ourTools.length}`;
  const m = indexRowsMemo;
  if (indexRowsFresh(m, key, now)) return m.rows;
  if (m.rows && m.key === key && m.rows.length > INDEX_ROWS_INLINE_MAX) {
    startIndexRowsBuild(ourTools, excludeOrigin, key);
    return m.rows;
  }
  const rows = runSteps(interleaveSteps([...ourTools, ...flattenedThirdPartyTools(excludeOrigin)]));
  rows.oursCount = rows.filter((t) => t.ours).length;
  indexRowsMemo = { key, at: now, rows, version: cacheVersion };
  return rows;
}
/**
 * Resolves once allIndexedTools can answer from a built directory for these
 * arguments. With none built yet (the first read after a boot) the build runs
 * in slices and the caller waits for it instead of building the whole
 * directory in its own turn; with one built it resolves at once (a stale one
 * is served while it rebuilds, as before). The server also calls it at boot,
 * so a visitor rarely waits at all.
 */
export async function indexRowsReady({ ourTools = [], excludeOrigin = "" } = {}) {
  // The database-backed directory has nothing to build in memory.
  if (listingsOn()) return;
  const key = `${excludeOrigin}|${ourTools.length}`;
  if (indexRowsMemo.rows && indexRowsMemo.key === key) return;
  // A cache this small builds in line, as before.
  if (cache.size < 200) return;
  while (!(indexRowsMemo.rows && indexRowsMemo.key === key)) {
    const pending = indexRowsRebuild || startIndexRowsBuild(ourTools, excludeOrigin, key);
    const before = indexRowsMemo;
    await pending;
    if (indexRowsMemo === before) return; // the build failed: the caller builds in line
  }
}
// A step generator run to completion in one turn, or across turns at most
// DIRECTORY_SLICE_MS each. One generator per computation, so the two runs
// cannot drift apart.
function runSteps(gen) { let r = gen.next(); while (!r.done) r = gen.next(); return r.value; }
async function runSlicedAsync(gen, sliceMs = DIRECTORY_SLICE_MS) {
  // Slices of the shared background turn, capped at sliceMs (sharedSliceUntil).
  let until = sharedSliceUntil(sliceMs);
  let r = gen.next();
  while (!r.done) {
    if (performance.now() >= until) { await yieldToLoop(); until = sharedSliceUntil(sliceMs); }
    r = gen.next();
  }
  return r.value;
}
function* directoryHaySteps(rows) {
  for (let i = 0; i < rows.length; i++) { directoryHayOf(rows[i]); if (i % 1000 === 999) yield; }
}
/** Test hook: wait for an in-flight background directory rebuild. */
export async function _indexRowsSettledForTest() { while (indexRowsRebuild || flatRebuild) await (indexRowsRebuild || flatRebuild); }

/** Round-robin the rows across sellers, described first.
 *
 *  A directory sorted by seller name shows one seller's entire catalog before
 *  the next one starts, which for us meant our own 500-odd tools filling the
 *  first six pages of a page titled "Every tool, indexed" — accurate row by row
 *  and misleading as a whole. Interleaving means page one is ~100 different
 *  sellers rather than one, ours included and badged. Deterministic, so the
 *  pagination stays stable and cacheable.
 *
 *  Described rows lead: a row with no description cannot help anyone choose,
 *  so those sink rather than being hidden. */
// One collator instead of String#localeCompare per comparison: same order,
// a fraction of the cost on a 100k-row sort.
const collate = new Intl.Collator().compare;
// Rows the round-robin places between chances to yield.
const INTERLEAVE_YIELD_ROWS = 4096;
let interleaveVisits = 0;
/** Test hook: group visits the round-robin has made. */
export function _interleaveVisitsForTest() { return interleaveVisits; }
// Yields between units of work (a seller's sort, a slice of the round-robin);
// run whole by runSteps or across turns by runSlicedAsync.
function* interleaveSteps(rows) {
  function* pass(subset) {
    const bySeller = new Map();
    let n = 0;
    for (const r of subset) {
      const k = r.sellerName || r.seller;
      if (!bySeller.has(k)) bySeller.set(k, []);
      bySeller.get(k).push(r);
      if (++n % 4096 === 0) yield;
    }
    yield;
    const entries = [...bySeller.entries()].sort((a, b) => collate(String(a[0]), String(b[0])));
    yield;
    const groups = [];
    const byRoute = (a, b) => collate(String(a.route), String(b.route));
    for (const [, list] of entries) {
      // A seller's routes in collation order. The largest seller lists 77k
      // (a 250-360 ms sort in one step), so a long list is merge-sorted in
      // steps: the collator is a consistent order and both sorts are stable,
      // so the order is the engine sort's.
      groups.push(list.length > SERVICE_KEY_STEP ? yield* stableSortSteps(list, byRoute) : list.sort(byRoute));
      yield;
    }
    // Round i takes row i of every group that long, in group order. A spent
    // group leaves the round list (order kept): walking every group in every
    // round of the longest one (77k rounds over 6k sellers) was 38% of what a
    // production-sized crawl cycle allocated, and seconds of CPU per build.
    const out = [];
    let live = groups.filter((g) => g.length > 0);
    let pushed = 0;
    for (let i = 0; live.length; i++) {
      const n = live.length;
      let keep = 0;
      for (let j = 0; j < n; j++) {
        const g = live[j];
        out.push(g[i]);
        if (g.length > i + 1) live[keep++] = g;
      }
      live.length = keep;
      interleaveVisits += n;
      if ((pushed += n) >= INTERLEAVE_YIELD_ROWS) { pushed = 0; yield; }
    }
    return out;
  }
  // The split, the grouping above and the final join each walk every row
  // (about 200k in a full directory): a slice at a time, never in one step
  // (in one step they held the loop 50 to 170 ms on a loaded runner).
  const yes = [], no = [];
  for (let i = 0; i < rows.length; i++) { (rows[i].described ? yes : no).push(rows[i]); if (i % 8192 === 8191) yield; }
  const described = yield* pass(yes);
  yield;
  const rest = yield* pass(no);
  yield;
  for (let i = 0; i < rest.length; i++) { described.push(rest[i]); if (i % 16384 === 16383) yield; }
  return described;
}
/** Test hook: the directory's interleave as steps (src/x402-index.js interleaveSteps). */
export function _interleaveStepsForTest(rows) { return interleaveSteps(rows); }

// The rows the last flatten built for each origin. A rebuild builds every row
// again and keeps the earlier row at the same place when the two are equal in
// every field: a directory rebuilt while a crawl runs then holds the rows it
// already held (and their search text) instead of a second full set, and the
// one it builds is dropped young.
let flatRowsByOrigin = new Map();
let flatRowsKept = 0; // test counter
function flatRowsForEntry(origin, v, self, seen, out, next = null) {
  runSteps(flatRowsForEntrySteps(origin, v, self, seen, out, next));
}
// One step per row, so the background flatten can yield inside a seller with
// tens of thousands of rows (each row is screened for serving, flatRowOf), not
// only between sellers.
function* flatRowsForEntrySteps(origin, v, self, seen, out, next = null) {
  // Same bar as /api/index/register.
  if (!directoryListsEntry(origin, v, self)) return;
  const sellerName = servedSellerNameOn(v, v?.manifest?.name, origin);
  const was = flatRowsByOrigin.get(origin), mine = [];
  for (const t of v?.tools || []) {
    const route = t?.route || "/";
    const key = `${t?.method || "POST"} ${origin}${route}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let row = flatRowOf(origin, t, sellerName);
    const w = was ? was[mine.length] : undefined;
    if (w && sameValue(w, row)) { row = w; flatRowsKept++; }
    mine.push(row);
    out.push(row);
    yield;
  }
  if (next && mine.length) next.set(origin, mine);
}
/** Whether an origin's rows belong in the third-party directory at all (the
 *  bar flatRowsForEntry applies before it reads any tool). */
function directoryListsEntry(origin, v, self) {
  if (!origin.startsWith("https:")) return false;
  if (isSelfSeller(origin, { baseUrl: self || "", redirectedTo: v?.redirectedTo })) return false;
  if (v?.error) return false;
  return healthScore(v) > 0;
}
/** One crawled tool as the directory serves it. The in-memory directory and the
 *  database-backed one both build their rows here, so they cannot drift.
 *  `memo: false` screens without keeping the screen on the crawled row: the
 *  database-backed directory screens each row once when it is written and once
 *  per page served, so a memo per crawled tool would only hold memory. */
/** A directory row read back from the state database: its visible seller
 *  name is read again from the origin (the host we crawled), never from the
 *  stored body, which an earlier build may have written with the seller's
 *  own words. */
export function projectStoredRow(origin, t, storedSellerName) {
  return flatRowOf(origin, t, servedSellerName(storedSellerName, origin), { memo: false });
}
function flatRowOf(origin, t, sellerName, { memo = true } = {}) {
  const route = t?.route || "/";
  {
    // Seller text is cleaned here, at serve time, and a listing the screen
    // flags serves no description or tags (screenListingForServe); the crawled
    // row itself is unchanged.
    // Memoized on the crawled row, so a rebuild of the directory screens only
    // the rows the crawl has replaced since the last one.
    const served = memo ? screenToolForServe(t, t?.category, route)
      : (t && typeof t === "object"
        ? Object.freeze(screenListingForServe({ name: t.name, description: t.description, category: t?.category, tags: t.tags, slug: t.slug ?? null, route: t.route ?? null, method: t.method ?? null }, { fallbackName: route, assigned: classifyEcosystemCategory(t) }))
        : screenToolForServe(t, t?.category, route));
    const description = String(served.description || "").trim();
    // Described: the seller wrote a description the envelope carries (the
    // visible field is empty on every outside row).
    const ownDescription = served.provided?.description;
    const flatRow = {
      ours: false,
      seller: origin,
      sellerName,
      name: String(served.name || neutralToolName(t?.method, route)),
      route,
      method: t?.method || "POST",
      url: origin + route,
      description,
      described: typeof ownDescription === "string" && ownDescription.trim().length >= 12,
      category: served.category || "other",
      categorySource: served.categorySource || "assigned",
      tags: served.tags.slice(0, 6),
      // Was `typeof t.price === "number" ? t.price : null`, which silently
      // nulled every price stored as a string - and manifest and llms.txt
      // catalogues store them as "$0.002". parsePrice is what every other
      // surface uses; using a different rule here made the same tool look
      // priced on /api/route and unpriced on /api/index/tools.
      priceUsd: parsePrice(t?.price),
      // Both spellings, deliberately. /api/route served `price` and
      // `priceUsd`, this surface served only `priceUsd`, and /api/find served
      // only `price`. A consumer that learned one surface got `undefined` on
      // the next and could not tell it from "no price" - which is exactly how
      // a measurement taken during this audit came out wrong.
      price: servedListingPrice(t?.price ?? null),
      ...priceKnownProjection(t),
    ...priceConflictProjection(t),
      // The identifier a caller needs to actually invoke the tool. Present on
      // /api/route and /api/find, missing here, on the surface that lists all
      // 65k third-party rows.
      slug: served.slug || null,
      // Added to /api/route earlier today and to nothing else, which is the
      // inert-field defect this file's own header warns about, committed the
      // same afternoon as a fix for it. It belongs wherever a tool row is
      // served.
      payable: payabilityOf(t),
      // Same evidence as seller detail and /api/route. Added to all three at
      // once on purpose - this file's own header records shipping a field on
      // two of three surfaces twice, where it is inert on whichever one the
      // caller happens to read.
      ...responseContractProjection(t),
      ...requestContractProjection(t),
      // The loop's own origin/route, which are what this surface keys on -
      // t.seller is not set on every row source.
      ...deliveryProjection(origin, t?.method, route),
      networks: servedNetworks(t?.networks),
    };
    // A flagged row carries the marker. Added after the literal, so the common
    // unflagged row keeps one shape and builds on the literal's fast path.
    if (served.finding) Object.assign(flatRow, untrustedMarker(served.finding));
    // The seller's own text rides in its envelope (a marked sellerProvided
    // object; withSellerProvided adds the seller's name when a page serves it).
    if (served.provided) flatRow.sellerProvided = served.provided;
    // The search matches the whole description, not only the served sentences.
    if (served[MATCH_DESCRIPTION]) flatRow[MATCH_DESCRIPTION] = served[MATCH_DESCRIPTION];
    return flatRow;
  }
}

let flatCache = { at: 0, rows: [], self: "" };
const FLAT_TTL_MS = 60_000;

/** Flatten + dedupe the crawler's per-seller tool arrays. Cached for a minute:
 *  the catalog is a read-heavy page and the underlying crawl moves on the order
 *  of minutes, so rebuilding per request would be pure waste. */
function flattenedThirdPartyTools(excludeOrigin = "") {
  // We publish our own routes to the Bazaar, so the crawler discovers
  // agent402.tools as just another seller and our tools would otherwise appear
  // in a catalog whose entire premise is "these are NOT ours". Keyed on the
  // caller-supplied origin because the index module has no BASE_URL of its own.
  //
  // That excludeOrigin match is NOT enough by itself: it only excludes the
  // crawled self-entry when it matches the CURRENT server instance's own
  // BASE_URL exactly. In real production BASE_URL is set to the real domain
  // so the two agree, but the crawler runs (and can discover the real,
  // publicly-registered agent402.tools origin) in ANY environment regardless
  // of that instance's own BASE_URL - a CI test server, a local dev boot, or
  // a preview deploy all have BASE_URL pointing at localhost or a preview
  // hostname while the crawl can still reach and cache the real production
  // origin. Measured live: X402_SYNC_ON_START=false does not stop the
  // background crawl from running, so a CI/local boot with a mismatched
  // BASE_URL genuinely lists agent402.tools as a "third-party" seller of its
  // own tools within about a minute. Excluding the real, permanent domain by
  // name as a second, hardcoded check closes that regardless of which
  // BASE_URL any given instance happens to be configured with.
  const self = String(excludeOrigin || "").replace(/\/+$/, "").toLowerCase();
  if (flatCache.self !== self) flatCache = { at: 0, rows: [], self };
  if (Date.now() - flatCache.at < FLAT_TTL_MS && flatCache.rows.length) return flatCache.rows;
  if (flatCache.self === self && flatCache.rows.length > INDEX_ROWS_INLINE_MAX) {
    // Large and stale: serve it and rebuild in the background.
    flattenedThirdPartyToolsAsync(excludeOrigin);
    return flatCache.rows;
  }
  const out = [];
  const seen = new Set();
  const next = new Map();
  for (const [origin, v] of cache.entries()) flatRowsForEntry(origin, v, self, seen, out, next);
  return finishFlat(out, self, next);
}
let flatBuilds = 0;
function finishFlat(out, self, next) {
  flatBuilds++;
  flatRowsByOrigin = next;
  // No sort: every consumer groups or counts (interleaveBySeller orders the
  // rows itself), and a 100k-row sort was most of a rebuild's longest turn.
  flatCache = { at: Date.now(), rows: out, self };
  return out;
}
// The same flatten, yielding the event loop every few milliseconds.
const FLATTEN_SLICE_MS = 4;
let flattenSliceObserver = null;
/** Test seam: called with "start" and "end" around each slice of the background flatten, and
 *  "step" after each step it takes (a row, or a seller's close) before it reads the clock. */
export function __setFlattenSliceObserverForTest(fn) { flattenSliceObserver = typeof fn === "function" ? fn : null; }
let flatRebuild = null;
function flattenedThirdPartyToolsAsync(excludeOrigin = "") {
  if (flatRebuild) return flatRebuild;
  const self = String(excludeOrigin || "").replace(/\/+$/, "").toLowerCase();
  flatRebuild = (async () => {
    try {
      const out = [];
      const seen = new Set();
      const next = new Map();
      // Slices of the shared background turn, at most FLATTEN_SLICE_MS of it
      // (sharedSliceUntil): a route query or a reader queued in the same turn
      // keeps room in it. Each slice takes at least one step (a row) before it
      // reads the clock.
      let until = sharedSliceUntil(FLATTEN_SLICE_MS);
      flattenSliceObserver?.("start");
      const next_ = async () => { flattenSliceObserver?.("end"); await yieldToLoop(); until = sharedSliceUntil(FLATTEN_SLICE_MS); flattenSliceObserver?.("start"); };
      // The origins are read once, each origin's entry when the walk reaches
      // it: a store while the walk runs replaces the entry, and a walk over a
      // copy of the entries screened the replaced rows (each screen memoized
      // on its row, so the next build screened the stored ones again).
      for (const origin of [...cache.keys()]) {
        const v = cache.get(origin);
        if (v === undefined) continue; // gone from the cache since the walk began
        for (const _ of flatRowsForEntrySteps(origin, v, self, seen, out, next)) {
          flattenSliceObserver?.("step");
          if (performance.now() >= until) await next_();
        }
        flattenSliceObserver?.("step");
        if (performance.now() >= until) await next_();
      }
      flattenSliceObserver?.("end");
      await yieldToLoop();
      return finishFlat(out, self, next);
    } finally { flatRebuild = null; }
  })();
  return flatRebuild;
}


/** Category rollup for the catalog's filter chips. */
// Counted once per flattened row set (a walk of every third-party row), not
// once per page view.
let categoriesMemo = { rows: null, value: null };
export function indexedToolCategories(excludeOrigin = "") {
  const rows = flattenedThirdPartyTools(excludeOrigin);
  if (categoriesMemo.rows === rows) return categoriesMemo.value.map((c) => ({ ...c }));
  const counts = new Map();
  for (const t of rows) counts.set(t.category, (counts.get(t.category) || 0) + 1);
  const value = [...counts.entries()].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count);
  categoriesMemo = { rows, value };
  return value.map((c) => ({ ...c }));
}

/** indexedToolCategories, from the database-backed directory when it is on.
 *  Never a whole flatten or a whole count in one turn: with no fresh rows the
 *  rows come from the sliced flatten (flattenedThirdPartyToolsAsync), and the
 *  rows are counted in slices of the shared background turn. The same counts
 *  in the same order as indexedToolCategories. (A readers pass after a crawl
 *  cycle flattened the whole directory here in one turn: 126 to 137 ms.) */
export async function indexedToolCategoriesAsync(excludeOrigin = "") {
  if (listingsOn()) return listings.categories(excludeOrigin);
  const self = String(excludeOrigin || "").replace(/\/+$/, "").toLowerCase();
  let rows;
  if (flatCache.self === self && flatCache.rows.length && (Date.now() - flatCache.at < FLAT_TTL_MS || flatCache.rows.length > INDEX_ROWS_INLINE_MAX)) {
    rows = flattenedThirdPartyTools(excludeOrigin); // fresh, or large and stale: served as held (a rebuild starts in the background)
  } else {
    await flattenedThirdPartyToolsAsync(excludeOrigin);
    rows = flatCache.self === self && flatCache.rows.length ? flatCache.rows : flattenedThirdPartyTools(excludeOrigin);
  }
  if (categoriesMemo.rows === rows) return categoriesMemo.value.map((c) => ({ ...c }));
  const counts = await runSlicedAsync(categoryCountSteps(rows));
  const value = [...counts.entries()].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count);
  categoriesMemo = { rows, value };
  return value.map((c) => ({ ...c }));
}
function* categoryCountSteps(rows) {
  const counts = new Map();
  for (let i = 0; i < rows.length; i++) {
    const t = rows[i];
    counts.set(t.category, (counts.get(t.category) || 0) + 1);
    if (i % 2000 === 1999) yield;
  }
  return counts;
}

// ---------------------------------------------------------------------------
// Database-backed directory (INDEX_LISTINGS_STORE=pg, src/index-listings-pg.js)
// ---------------------------------------------------------------------------
// Off by default. On, no container builds the flattened directory in memory:
// each writes the origins that changed and a page is a query.
let listings = null;
let listingsSelf = "";
let listingsFlushTimer = null;
const LISTINGS_FLUSH_MS = 2_000;
function listingsOn() { return Boolean(listings) && listingsStoreEnabled(); }
/** One origin's directory rows, a step per row: the entry is read once at
 *  the start, so a run spread over turns builds from one copy of it (a store
 *  since marks the origin again, and its next flush writes the new rows). */
function* listingRowsSteps(origin) {
  if (listings && origin === listings.oursOrigin) return listings.oursListing();
  const v = cache.get(origin);
  if (!v) return null; // gone from the cache: its rows go too
  const sellerName = servedSellerNameOn(v, v?.manifest?.name, origin);
  const out = { sellerKey: sellerName || origin, sellerName, rows: [] };
  // Cached but not listed (an error, a failing health score): no rows, but the
  // origin keeps its place in insertion order, as the cache keeps it.
  if (!directoryListsEntry(origin, v, listingsSelf)) return out;
  const seen = new Set();
  const tools = Array.isArray(v?.tools) ? v.tools : [];
  for (let i = 0; i < tools.length; i++) {
    const t = tools[i];
    const route = t?.route || "/";
    const method = t?.method || "POST";
    const key = `${method} ${route}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.rows.push({ method, route, t, flat: flatRowOf(origin, t, sellerName, { memo: false }) });
    yield;
  }
  return out;
}
function listingRowsForOrigin(origin) { return runSteps(listingRowsSteps(origin)); }
// Each row is screened and flattened (up to SELLER_TOOL_CAP of them for one
// seller): built whole, one origin's rows held the loop 1.5 s in production
// inside a full collection's marking. Built in slices of this long, each slice
// timed as an `index-listings-rows` turn.
const LISTINGS_ROWS_SLICE_MS = 8;
async function listingRowsForOriginSliced(origin, sliceMs = LISTINGS_ROWS_SLICE_MS) {
  const gen = listingRowsSteps(origin);
  let at = Date.now(), t0 = performance.now();
  let r = gen.next();
  while (!r.done) {
    const ms = performance.now() - t0;
    if (ms >= sliceMs) {
      noteTurn("index-listings-rows", at, ms);
      await yieldToLoop();
      at = Date.now(); t0 = performance.now();
    }
    r = gen.next();
  }
  noteTurn("index-listings-rows", at, performance.now() - t0);
  return r.value;
}
/** The warm load is over: no warm start is folding rows, and the state
 *  database's warm load (when this process started one) has landed. */
const listingsWarmSettled = () => !warmStartInProgress && (!warmLoader || warmLoader.isLoaded());
function listingsChanged(origin) {
  // Until the warm load lands, every origin it folds is part of the backfill:
  // the directory is partial until each one's first write lands.
  listings.markDirty(origin, { backfill: !listingsWarmSettled() });
  scheduleListingsFlush();
}
// A flush that wrote nothing it tried (the database away, or one origin whose
// write keeps failing) is retried after a doubling delay, 1 s to 60 s, reset
// by a flush with no failure. The first failure is logged, then at most one
// line per step of the delay.
const LISTINGS_RETRY_MIN_MS = 1_000;
const LISTINGS_RETRY_MAX_MS = 60_000;
let listingsRetryMs = 0;
function noteListingsFlush(ok, why = "") {
  if (ok) { listingsRetryMs = 0; return; }
  const step = listingsRetryMs ? Math.min(LISTINGS_RETRY_MAX_MS, listingsRetryMs * 2) : LISTINGS_RETRY_MIN_MS;
  if (step !== listingsRetryMs) console.warn(`[listings] flush ${why || "failed"}; next try in ${Math.round(step / 1000)} s`);
  listingsRetryMs = step;
}
function scheduleListingsFlush(delayMs = listingsRetryMs || LISTINGS_FLUSH_MS) {
  if (!listingsFlushTimer) {
    listingsFlushTimer = setTimeout(contained("index-listings-flush", () => {
      listingsFlushTimer = null;
      // Origins marked while a flush ran (or left by a failed write) wait for
      // the next one, scheduled here, so the backfill's tail never waits on a
      // later crawl change to be written.
      listings.flush()
        .then((r) => noteListingsFlush(!(r && r.failed > 0), r && r.failed ? `left ${r.failed} write(s) unwritten` : ""),
          (e) => noteListingsFlush(false, `failed: ${String(e?.message || e).slice(0, 120)}`))
        .finally(() => { if (listings.pending() > 0) scheduleListingsFlush(); });
    }), delayMs);
    listingsFlushTimer.unref?.();
  }
}
/** Test hook: the listings flush's retry delay now (0: none). */
export function _listingsRetryMsForTest() { return listingsRetryMs; }
export function _noteListingsFlushForTest(ok, why) { noteListingsFlush(ok, why); }
/**
 * Turn the database-backed directory on for this process (no-op unless
 * INDEX_LISTINGS_STORE=pg and a state database is configured). Called once at
 * boot with the server's own origin, which is never listed; every origin
 * already cached is marked, so the first flush is the backfill (an origin
 * whose stored rows already match is a hash compare, not a write).
 */
export function configureListingsStore({ excludeOrigin = "", ourTools = null } = {}) {
  if (!listingsStoreEnabled()) return false;
  listingsSelf = String(excludeOrigin || "").replace(/\/+$/, "").toLowerCase();
  if (!listings) {
    listings = createListingsStore({
      // Built in slices, each timed as an `index-listings-rows` turn: a stall
      // inside one names it (src/active-jobs.js).
      rowsForOrigin: (origin) => listingRowsForOriginSliced(origin),
      keyForOrigin: (origin) => {
        if (origin === listings?.oursOrigin) return listings.oursListing().sellerKey || null;
        const v = cache.get(origin);
        return v ? (servedSellerNameOn(v, v?.manifest?.name, origin) || origin) : null;
      },
      // A stored row may carry the seller name an earlier build wrote (before
      // envelope-only): the visible name is read again from the origin, the
      // host we crawled, never from the stored body.
      projectRow: projectStoredRow,
      collate: (a, b) => collate(String(a), String(b)),
      terms: (q) => queryTerms(q, { max: 8 }),
      hayOf: directoryHayOf,
    });
  }
  if (Array.isArray(ourTools)) listings.setOurs(ourTools);
  for (const origin of cache.keys()) listings.markDirty(origin, { backfill: true });
  if (cache.size) scheduleListingsFlush();
  if (!listingsReconcileTimer) {
    // Stored origins the cache no longer holds are removed: first a few
    // minutes after boot (the backfill has written by then), then hourly.
    const tick = () => { reconcileListings().catch((e) => console.warn(`[listings] reconcile failed: ${String(e?.message || e).slice(0, 120)}`)); };
    const again = contained("index-listings-reconcile", () => { listingsReconcileTimer = setTimeout(again, LISTINGS_RECONCILE_MS); listingsReconcileTimer.unref?.(); tick(); });
    listingsReconcileTimer = setTimeout(again, LISTINGS_RECONCILE_FIRST_MS);
    listingsReconcileTimer.unref?.();
  }
  return true;
}
// Only against a loaded index: during a warm start, before the warm load from
// the state database has landed (pending, or failed partway and retrying), or
// with nothing loaded yet, "the cache does not hold this origin" says nothing
// about the origin. Another container's cache can be ahead of this one, so an
// origin the persisted index still holds, or whose rows were written within
// INDEX_LISTINGS_RECONCILE_GRACE_MS (default 15 min), is kept too.
let listingsReconcileTimer = null;
const LISTINGS_RECONCILE_FIRST_MS = 5 * 60_000;
const LISTINGS_RECONCILE_MS = 60 * 60_000;
const listingsReconcileGraceMs = () => { const n = Number(process.env.INDEX_LISTINGS_RECONCILE_GRACE_MS); return Number.isFinite(n) && n >= 0 && String(process.env.INDEX_LISTINGS_RECONCILE_GRACE_MS).trim() !== "" ? n : 15 * 60_000; };
const reconcileListingsLeased = leased("index-listings-reconcile", { ttlMs: 30 * 60_000, failOpen: false }, () => listings.reconcile((origin) => cache.has(origin), {
  persisted: (origins) => records.existing(INDEX_RECORDS, origins),
  graceMs: listingsReconcileGraceMs(),
}));
/** Remove stored directory rows for origins the cache no longer holds (null when skipped). */
export async function reconcileListings() {
  if (!listingsOn() || warmStartInProgress || cache.size === 0 || !warmLoader?.isLoaded()) return null;
  const r = await reconcileListingsLeased();
  return typeof r === "number" ? r : null;
}
/**
 * indexReadiness for the tool directory (/api/index/tools, /marketplace/tools
 * and their counts and categories). With the database-backed directory on, the
 * table is partial until the warm load has landed and the first flush has
 * written every origin it loaded (the backfill), however ready the in-memory
 * index is: until then it answers warm-start, as the in-memory directory does
 * while it loads. Off, it is indexReadiness itself.
 */
export function directoryReadiness() {
  const base = indexReadiness();
  if (!listingsOn() || !base.ready) return base;
  if (listingsWarmSettled() && listings.backfillPending() === 0) return base;
  return { ...base, ready: false, state: "warm-start", retryAfterSeconds: 5 };
}
/** Test hooks. */
export function _listingsStoreForTest() { return listings; }
export function _setWarmLoaderForTest(loader) { warmLoader = loader; }
export function _listingRowsForOriginForTest(origin) { return listingRowsForOrigin(origin); }
/** Test hook: the same rows built in slices of `sliceMs`. */
export function _listingRowsForOriginSlicedForTest(origin, sliceMs) { return listingRowsForOriginSliced(origin, sliceMs); }
/** How many times the in-memory flattened directory was built (the store keeps it at zero). */
export function _flatBuildsForTest() { return flatBuilds; }
/** The directory's flattened rows as last built (tests). */
export function _flatRowsForTest() { return flatCache.rows; }

export function _resetFlatCacheForTest() { flatCache = { at: 0, rows: [], self: "" }; categoriesMemo = { rows: null, value: null }; }
export function _resetIndexRowsForTest() { indexRowsMemo = { key: null, at: 0, rows: null }; }
// KNOWN ROUTER LIMITATION (found 2026-09-01): the resolver's
// liveness probe sends an empty `{}` and treats only HTTP 402 as "live". A
// seller that VALIDATES the request body BEFORE issuing its 402 (returning
// 400/422 with no challenge on an empty body) therefore fails the probe and
// is never routed to, even though it is a perfectly good paid endpoint - its
// GET-shaped siblings resolve fine. One seller's /chat/completions is the
// live example (400 on {}, no payment-required header to distinguish it from
// a genuine bad request). Fixing this needs a probe that sends a
// shape-plausible body per the tool's input schema, or a seller convention
// of 402-before-validate; deferred as its own change, not bolted onto the
// Solana-rail work. Tracked here so the next reader does not re-discover it.

// Operator heap read (/__operator/heap.json `stores`): what this module holds.
registerMemoryStore("x402-index.entries", () => cache, { note: "crawled seller entries (tools, manifests, packed docs)" });
// Measured 2026-12-12 (Node 24): a Map of 100,000 token keys to lists of four
// ids held about 340 bytes a token, the key text and the four ids included.
const ROUTE_INDEX_TOKEN_BYTES = 320;
registerMemoryStore("x402-index.routeIndex", null, {
  note: "route index: token postings over decorated tool records",
  figure: () => {
    let refs = 0, idBytes = 0;
    const sample = [];
    for (const list of routeIdx.postings.values()) {
      refs += list.length;
      idBytes += list.ids.byteLength;
      if (sample.length < 48 && list.length) sample.push(list.at((refs * 7) % list.length));
    }
    const perTool = sample.length ? sample.reduce((s, t) => s + approxBytes(t), 0) / sample.length : 0;
    // A posting is a 4-byte row id in its list's Uint32Array, counted at the
    // array's length (a list holds up to a quarter more than its rows); each
    // token's list costs about ROUTE_INDEX_TOKEN_BYTES beside its ids (the Map
    // slot, the list object and its typed array's header); the row table holds
    // one 8-byte slot per row id.
    const bytes = idBytes + routeIdx.postings.size * ROUTE_INDEX_TOKEN_BYTES + rowIds.table.length * 8 + routeIdx.indexedTools * perTool;
    return { rows: routeIdx.indexedTools, mb: bytes / 1048576, detail: { tokens: routeIdx.postings.size, postingRefs: refs, postingBytes: idBytes, rowTable: rowIds.table.length, termCache: routeIdx.termCache.size, pending: routeIdx.pending.size } };
  },
  // Counts only (memory.json): one length read per token's list, no record read.
  count: () => {
    let refs = 0;
    for (const list of routeIdx.postings.values()) refs += list.length;
    return { entries: routeIdx.indexedTools, detail: { tokens: routeIdx.postings.size, postingRefs: refs, staleTools: routeIdx.staleTools, termCache: routeIdx.termCache.size, pending: routeIdx.pending.size } };
  },
});
registerMemoryStore("x402-index.directory", () => flatCache.rows, { note: "flattened tool directory rows" });
registerMemoryStore("x402-index.sellerLookup", () => sellerLookupIdx?.index || null, { note: "seller lookup Maps for the search surfaces (host, parent, name, payTo -> origins)" });
registerMemoryStore("x402-index.tokenIntern", () => tokenIntern, { note: "interned name tokens" });
// Row-weighted: one registry-only seller can list tens of thousands of rows
// beside ~1,500 sellers of a few, so an even sample of origins almost never
// lands on it and reads the store at the small sellers' size. Every origin's
// row count is read (one step per origin), and the rows sized are spread
// over all rows, not over origins.
registerMemoryStore("x402-index.bazaarTools", null, {
  note: "registry tool rows by origin",
  figure: () => {
    let rows = 0, largest = 0;
    for (const arr of bazaarToolsByOrigin.values()) { const n = Array.isArray(arr) ? arr.length : 0; rows += n; if (n > largest) largest = n; }
    const want = Math.min(48, rows), sample = [];
    if (want) {
      const step = rows / want;
      let next = 0, at = 0;
      for (const arr of bazaarToolsByOrigin.values()) {
        const n = Array.isArray(arr) ? arr.length : 0;
        while (sample.length < want && next < at + n) { sample.push(arr[Math.floor(next) - at]); next += step; }
        at += n;
        if (sample.length >= want) break;
      }
    }
    const perRow = sample.length ? sample.reduce((sum, t) => sum + approxBytes(t), 0) / sample.length : 0;
    const bytes = 32 + 24 * bazaarToolsByOrigin.size + bazaarToolsByOrigin.size * 16 + rows * (8 + perRow);
    return { rows: bazaarToolsByOrigin.size, mb: bytes / 1048576, detail: { registryRows: rows, largestOriginRows: largest } };
  },
  count: () => {
    let rows = 0;
    for (const arr of bazaarToolsByOrigin.values()) rows += Array.isArray(arr) ? arr.length : 0;
    return { entries: bazaarToolsByOrigin.size, detail: { registryRows: rows } };
  },
});
registerMemoryStore("x402-index.sideSynced", () => sideSynced, { note: "side-store rows last synced (JSON per key)" });
registerMemoryStore("x402-index.docs", () => docs, { note: "state documents held by the index" });
registerMemoryStore("x402-index.probeExamples", null, {
  note: "probe examples by origin",
  figure: () => { const s = probeExampleMemo.stats(); return { rows: s.origins, mb: s.bytes / 1048576 }; },
  count: () => { const s = probeExampleMemo.stats(); return { entries: s.origins, mb: s.bytes / 1048576 }; },
});
// The kept-answer stores (keptAnswers): entry counts, each at about 72 bytes an
// entry (a 32-character digest key or the label key, its slot in the Map and a
// shared value; measured 2026-12-12 on the production-sized fixture: 544,000
// entries held 38 MB).
const KEPT_ANSWER_BYTES = 72;
for (const [name, st, note] of [["listingVerdicts", listingVerdicts, "listing screen verdicts by text"], ["pathLabels", pathLabels, "route path labels"], ["toolLabels", toolLabels, "route tool labels"], ["categoryVerdicts", categoryVerdicts, "category verdicts by text"], ["injectionVerdicts", injectionVerdicts, "injection verdicts by text"], ["exclusionVerdicts", exclusionVerdicts, "excluded-category verdicts by the fields read"]]) {
  registerMemoryStore(`x402-index.${name}`, null, {
    note: `${note} (bounded at ${LISTING_VERDICTS_MAX})`,
    figure: () => { const k = st.stats().kept; return { rows: k, mb: (k * KEPT_ANSWER_BYTES) / 1048576 }; },
    count: () => ({ entries: st.stats().kept, bytesPerEntry: KEPT_ANSWER_BYTES }),
  });
}
registerMemoryStore("x402-index.removedOrigins", () => removedOrigins, { note: "removed origins" });
registerMemoryStore("x402-index.goneRoutes", () => goneRoutes, { note: "retired seller routes" });
registerMemoryStore("x402-index.robotsCache", () => robotsCache, { note: "robots.txt reads" });
registerMemoryStore("x402-index.crawlValidators", () => crawlValidators, { note: "ETag/Last-Modified per document" });
registerMemoryStore("x402-index.crawlBackoff", () => crawlBackoff, { note: "crawl backoff per origin path" });
registerMemoryStore("x402-index.pgOriginHashes", () => pgOriginHashes, { note: "persisted row hashes per origin" });
registerMemoryStore("x402-index.pgRowHashes", () => pgRowHashes, { note: "stored content hash of the copy held per origin" });
registerMemoryStore("x402-index.marketMemo", () => marketMemo, { note: "market pulse build" });

// The seller lookup's code, compiled at import (warmSellerServeCode): last in
// this module, after every declaration it reads.
warmSellerServeCode();
