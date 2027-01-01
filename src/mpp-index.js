// MPP Index — a live, independently-verified seller directory for the MPP
// payment protocol (the IETF-track "Payment" HTTP auth scheme -
// `Authorization: Payment` / `WWW-Authenticate: Payment`), parallel to the
// existing x402 crawler (src/x402-index.js) but for a different seller
// population - sellers that speak MPP, not necessarily x402.
//
// Discovery source: https://mpp.dev/api/services, the same registry mppx's own
// CLI (`services list`) reads (see node_modules/mppx/dist/cli/cli.js). It ships
// rich, structured per-service data (description, categories, tags, docs,
// priced endpoints) - unlike x402-index.js, which has to derive most of that
// itself from raw manifest/OpenAPI crawling, this only needs to independently
// VERIFY what the registry already claims.
//
// Verification is the honesty gate: a registry row is never shown as a seller
// until we've made a real, unpaid request to one of its actual endpoints and
// confirmed the response genuinely carries a `WWW-Authenticate: Payment`
// challenge (src/x402-index.js's own isMppChallenge(), reused here rather than
// duplicated). A registry's claimed count is not truth until independently
// probed - the same "crawled, not curated" discipline the x402 side already
// follows (see the registry-instance-inflation and scan-evidence-honesty
// lessons in project history).
//
// Same architecture as x402-index.js throughout, deliberately scoped down:
// one discovery source (not four), no Bazaar-style pagination, no per-path
// backoff matrix (one representative endpoint per seller, not four candidate
// manifest paths) - grow this only if a second real MPP registry surfaces.
import { createDocumentCache, SKIP_UPDATE } from "./json-document.js";
import { trackStoreReady, leased } from "./state-db.js";
// Each store is one JSON document: on the volume, or in the state database
// when one is configured (imported from the file once).
const { docs, docFor } = createDocumentCache();
import { timedSync } from "./boot-timing.js";
import { safeFetch, probePublicUrl } from "./tools/fetch-guard.js";
import { CRAWLER_UA } from "./user-agents.js";
import { sellerLoad, landingGate, RequestHeld, SLOW_READ_INTERVAL_MS, runAsRegistrant } from "./seller-load.js";
import { isSlowOrigin } from "./crawl-cadence.js";
import { validateOriginInput, isMppChallenge, mppDualStackOrigins, memoServeScreen, memoServeScreenKept, isRemovedOrigin, removalsKnown, onOriginRemoval, refreshRemovedOrigins, REMOVED_ORIGIN_ERROR, REMOVALS_NOT_LOADED_ERROR } from "./x402-index.js";
import { screenMppSellerText, mppSellerScreenInput, mppSellerScreenWork, mppSellerMeasured, MPP_SCREEN_WORK_MAX, MPP_SCREEN_ENDPOINTS_MAX } from "./mpp-seller-screen.js";
import { screenText } from "./listing-screen-offload.js";
import { contained } from "./contained-turn.js";
import { registerMemoryStore } from "./memory-stores.js";
import { fetchLlmsExamples, attachInputExamples } from "./mpp-input-examples.js";
import { sellerText, firstSellerText } from "./seller-text.js";

export { validateOriginInput };

const MPP_DISCOVERY_URL = process.env.MPP_DISCOVERY_URL || "https://mpp.dev/api/services";
// Second seed source (2026-08-19): MPPScan, the public MPP registry that
// aggregates sellers by origin (mpp.dev's own docs point sellers there for
// self-registration). It has no JSON API we could find; its server-rendered
// page embeds the origin list it renders, so we read that. Seeds only - every
// origin still has to pass OUR live probe before it is listed. Measured at
// launch: 223 origins there vs 99 usable from the mpp.dev registry.
const MPPSCAN_DISCOVERY_URL = process.env.MPPSCAN_DISCOVERY_URL || "https://www.mppscan.com/";
// MPPScan's tRPC list endpoint (found by watching the page's own network
// calls): `servers.list` with timeframeDays=0 is the all-time set (314 rows at
// launch vs 222 on the rendered page), 200 per page, each row carrying name /
// description / url / logoUrl. Primary source; the page scrape is the fallback.
const MPPSCAN_API_URL = process.env.MPPSCAN_API_URL || "https://www.mppscan.com/api/trpc/servers.list";
const MPPSCAN_PAGE_SIZE = 200;
const MPPSCAN_MAX_PAGES = 10;
// The MPP discovery format (mpp.dev/protocol/discovery): a seller's
// /openapi.json carries `x-payment-info` on paid operations. For origins the
// mpp.dev registry does not describe (MPPScan-only seeds, self-serve entries
// without a hint), that document is where a real priced path comes from, so
// the probe hits a paywalled endpoint instead of the bare root.
const MAX_DISCOVERY_DOC_BYTES = 2 * 1024 * 1024;
const DISCOVERY_DOC_TTL_MS = 60 * 60 * 1000;
const MPP_CRAWL_INTERVAL_MS = 30 * 60 * 1000; // 30 min - same politeness as the x402 crawler

/** Human label for the MPP crawl cadence, derived so served copy cannot drift. */
export function mppCrawlIntervalLabel() {
  const mins = Math.round(MPP_CRAWL_INTERVAL_MS / 60000);
  if (mins % 60 === 0 && mins >= 60) {
    const h = mins / 60;
    return h === 1 ? "every hour" : `every ${h} hours`;
  }
  return `every ${mins} minutes`;
}
const MPP_DISCOVERY_INTERVAL_MS = 60 * 60 * 1000; // 1 hr - registries don't change fast
const MPP_CRAWL_CONCURRENCY = 10; // ~150 known services total; no need for x402's 25
const MAX_REGISTRY_BYTES = 8 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 8000;

// Map<origin, sellerEntry> — verified + registry-sourced state, keyed by the
// service's actual API host (registry `serviceUrl`, or the submitted origin
// for self-serve entries with no registry backing).
const cache = new Map();
// Origins discovered from the mpp.dev registry.
const discoveredSeeds = new Set();

// --- self-serve listing (POST /api/mpp-index/register) ---------------------
export const MPP_SUBMITTED_SEEDS_FILE = process.env.MPP_SUBMITTED_SEEDS_FILE || "/data/mpp-submitted-seeds.json";
const submittedSeeds = new Set();
// Optional probe hint per self-submitted origin: { path, method }. MPP has no
// well-known discovery path (see pickProbeTarget), so a seller not yet in the
// registry can name the priced endpoint its 402 lives on instead of being
// probed at "/" only - the follow-up pickProbeTarget's comment asked for.
// Persisted with the seed; a hint is only ever recorded once it verified.
const submittedHints = new Map();
const DEFAULT_MAX_SUBMITTED_SEEDS = 2000; // same ceiling/reasoning as the x402 side
// A full list frees slots, as the x402 side does: a submitted origin whose
// last successful probe is older than MPP_RELEASE_AFTER_MS, and whose latest
// probe failed, gives its slot to a new registration. The last good probe
// rides in the stored seed row (okAt), written at most once a day per origin,
// so a restart keeps it. Released origins are remembered for this process so
// a merge with the stored row does not bring them back.
const MPP_RELEASE_AFTER_MS = (() => { const d = Number(process.env.INDEX_RELEASE_AFTER_DAYS); return (Number.isFinite(d) && d > 0 ? d : 30) * 86_400_000; })();
const OK_AT_WRITE_EVERY_MS = 86_400_000;
const submittedOkAt = new Map();
const releasedSeeds = new Set();

// REMOVAL: the operator's removed-origins list (POST /__operator/sellers/remove,
// src/x402-index.js removeOrigin) holds here too. It is read only through
// isRemovedOrigin, the x402 index's own accessor (same origin keys, the list
// it keeps in step with the state database), never copied. A removed origin
// is never seeded, probed or listed: every seed source and the stored listing
// skip it, the crawl and a registration send it nothing, and what is already
// held is dropped when the removal is purged (onOriginRemoval: an operator
// removal, a load, another container's removal) and again on every read.
// A restore lifts the block only: an origin a registry or our x402 crawl
// names is seeded again on that source's next read, a submitted one when its
// owner registers again, as on the x402 side.
/** Drop everything held for removed origins. Returns how many listings went. */
function dropRemovedMppOrigins() {
  let listings = 0, submitted = false;
  for (const o of [...cache.keys()]) if (isRemovedOrigin(o)) { cache.delete(o); listings++; }
  for (const o of [...discoveredSeeds]) if (isRemovedOrigin(o)) discoveredSeeds.delete(o);
  for (const o of [...submittedSeeds]) if (isRemovedOrigin(o)) { submittedSeeds.delete(o); submitted = true; }
  for (const m of [registryByOrigin, mppScanByOrigin, seedSource, submittedHints, submittedOkAt, discoveryDocCache, crawlBackoff]) {
    for (const o of [...m.keys()]) if (isRemovedOrigin(o)) m.delete(o);
  }
  if (submitted) persistSubmittedSeeds();
  if (listings) void persistMppIndexCacheMerged();
  return listings;
}
onOriginRemoval(() => { dropRemovedMppOrigins(); });

/** Validate a submitter-supplied probe path/method. Pure; exported for tests. */
export function validateProbeHint({ path, method } = {}) {
  const out = {};
  if (path !== undefined && path !== null && path !== "") {
    const p = String(path).trim();
    if (p.length > 200) return { error: "path too long (max 200 chars)" };
    if (!p.startsWith("/")) return { error: "path must start with /" };
    if (/[?#\s]/.test(p) || p.includes("..") || /[^A-Za-z0-9._~!$&'()*+,;=:@%\/-]/.test(p)) return { error: "path may only contain URL path characters (no query, fragment, whitespace or ..)" };
    out.path = p;
  }
  if (method !== undefined && method !== null && method !== "") {
    const m = String(method).trim().toUpperCase();
    if (m !== "GET" && m !== "POST") return { error: "method must be GET or POST" };
    out.method = m;
  }
  return out;
}
let submittedSeedsCap = DEFAULT_MAX_SUBMITTED_SEEDS;

/** Test hook: set (or, with no arg, reset) the submission cap. */
export function __testSetSubmittedCap(n) {
  submittedSeedsCap = typeof n === "number" && n >= 0 ? n : DEFAULT_MAX_SUBMITTED_SEEDS;
}

export function loadSubmittedSeeds() {
  const d = docFor(MPP_SUBMITTED_SEEDS_FILE);
  if (d.backend === "pg") {
    // A submission made while the load is still reading the row is refused
    // by the document (it would replace a body nobody read); it is kept in
    // memory and saved merged with the stored list once the row is read,
    // now or by the document's background re-read.
    return trackStoreReady(d.load(null, { onLoad: (arr) => { applySubmittedSeeds(arr); if (submittedUnsaved) { submittedUnsaved = false; persistSubmittedSeeds(); } } }));
  }
  applySubmittedSeeds(d.loadSync(null));
  return Promise.resolve();
}
function applySubmittedSeeds(arr) {
  try {
    for (const o of Array.isArray(arr) ? arr : []) {
      if (submittedSeeds.size >= submittedSeedsCap) break;
      // Two on-disk shapes: the original bare origin string, and (since the
      // probe hint landed) { origin, path?, method? }. Both load.
      if (typeof o === "string") { if (releasedSeeds.has(o) || isRemovedOrigin(o)) continue; submittedSeeds.add(o); discoveredSeeds.add(o); continue; }
      if (o && typeof o.origin === "string") {
        if (releasedSeeds.has(o.origin) || isRemovedOrigin(o.origin)) continue;
        submittedSeeds.add(o.origin); discoveredSeeds.add(o.origin);
        const at = Number(o.okAt);
        if (Number.isFinite(at) && at > (submittedOkAt.get(o.origin) || 0)) submittedOkAt.set(o.origin, at);
        const h = validateProbeHint(o);
        if (!h.error && (h.path || h.method)) submittedHints.set(o.origin, h);
      }
    }
  } catch { /* absent file / no volume - in-memory only */ }
}

let submittedUnsaved = false;
const seedOriginOf = (row) => (typeof row === "string" ? row : row && typeof row.origin === "string" ? row.origin : null);
/** The stored list with this container's submissions merged in: a seed (or
 *  hint) another container stored is kept, never replaced by this one's set. */
export function mergeSubmittedSeedRows(stored, local, released = new Set()) {
  const out = new Map();
  for (const row of Array.isArray(stored) ? stored : []) { const o = seedOriginOf(row); if (o && !released.has(o) && !out.has(o)) out.set(o, row); }
  for (const row of local) {
    const o = seedOriginOf(row); if (!o) continue;
    const held = out.get(o);
    // The later last-good-probe stamp wins, whichever container wrote it.
    const okAt = Math.max(Number(held?.okAt) || 0, Number(row?.okAt) || 0);
    if (!held || typeof row !== "string") out.set(o, okAt && typeof row === "object" ? { ...row, okAt } : row);
  }
  return [...out.values()];
}
/** Submitted origins a full list may release (pure; exported for tests): the
 *  latest probe failed and the last good one (the stored okAt, or the probe
 *  stamp the cache holds) is older than the window. Nothing is released while
 *  most submitted origins' latest probes failed (the failure is likely ours),
 *  or for an origin the cache does not hold (not probed since boot). */
export function selectReleasableMppSeeds({ submitted, entryOf, okAtOf, now = Date.now(), maxIdleMs = MPP_RELEASE_AFTER_MS }) {
  let probed = 0, okNow = 0;
  for (const o of submitted) { const e = entryOf(o); if (e && e.lastProbeAt) { probed++; if (e.lastProbeOk) okNow++; } }
  if (!probed || okNow / probed < 0.5) return [];
  const out = [];
  for (const o of submitted) {
    const e = entryOf(o);
    if (!e || !e.lastProbeAt || e.lastProbeOk) continue;
    const lastOk = Math.max(Number(okAtOf(o)) || 0, Number(e.verifiedAt) || 0);
    if (lastOk && now - lastOk >= maxIdleMs) out.push(o);
  }
  return out;
}
function releaseOneMppSeed() {
  const [o] = selectReleasableMppSeeds({ submitted: submittedSeeds, entryOf: (x) => cache.get(x), okAtOf: (x) => submittedOkAt.get(x) });
  if (!o) return false;
  submittedSeeds.delete(o); submittedHints.delete(o); submittedOkAt.delete(o); releasedSeeds.add(o);
  return true;
}
// Saves started without a caller waiting on them (a registration's seed and
// listing, a crawl's merged save). mppIndexSavesSettled() resolves once every
// save started so far has finished, so a reader that must see them waits on
// the saves themselves rather than on a guessed delay.
const pendingSaves = new Set();
function trackSave(p) {
  const done = Promise.resolve(p).catch(() => {}).finally(() => pendingSaves.delete(done));
  pendingSaves.add(done);
  return p;
}
export async function mppIndexSavesSettled() {
  while (pendingSaves.size) await Promise.all([...pendingSaves]);
}
function persistSubmittedSeeds() {
  try {
    const rows = [...submittedSeeds].map((origin) => {
      const hint = submittedHints.get(origin), okAt = submittedOkAt.get(origin);
      return hint || okAt ? { origin, ...(hint || {}), ...(okAt ? { okAt } : {}) } : origin;
    });
    const d = docFor(MPP_SUBMITTED_SEEDS_FILE);
    if (d.backend === "pg" && (d.loadState === "loading" || d.loadState === "failed")) { submittedUnsaved = true; return; }
    // A read-modify-write of the row: two containers taking submissions at
    // once each keep the other's.
    void trackSave(d.update((stored) => mergeSubmittedSeedRows(stored, rows, releasedSeeds).filter((row) => !isRemovedOrigin(seedOriginOf(row))), { fallback: [] }).then((r) => { if (!r.ok) submittedUnsaved = true; else applySubmittedSeeds(r.body); }));
  } catch { /* best-effort - no volume in local/dev */ }
}

/** Test hook: clear submitted-seed state between test cases. */
export function __testResetSubmitted() { submittedSeeds.clear(); submittedHints.clear(); submittedOkAt.clear(); releasedSeeds.clear(); }

// ---------------------------------------------------------------------------
// Registry discovery
// ---------------------------------------------------------------------------

/** Fetch the mpp.dev services registry and index it by origin (serviceUrl).
 *  Never throws - a discovery failure just means no NEW seeds this cycle;
 *  already-discovered origins keep crawling on their existing schedule.
 *
 *  KNOWN GAP (measured 2026-08-17): 42 of 141 live registry entries are
 *  hosted as per-tenant PATHS on one shared gateway domain
 *  (mpp.orthogonal.com/<tenant>, e.g. /apollo, /tavily, /serper - real,
 *  distinct businesses, just multi-tenant-hosted rather than each on its own
 *  subdomain). validateOriginInput() requires a bare origin (no path) - the
 *  same rule the x402 side uses, where "one origin = one seller" is a safe
 *  assumption for self-serve registration. It is NOT a safe assumption for
 *  THIS registry's gateway-hosted tenants, so they are silently excluded from
 *  discovery today (99 of 141 make it through). This is a deliberate,
 *  documented scope limit for the first pass, not a silent drop: fixing it
 *  needs an origin+base-path seller key for discovery-sourced entries only
 *  (self-serve registration should keep requiring a bare origin from the
 *  submitter) - left for a follow-up if gateway-hosted MPP sellers turn out
 *  to be a meaningful share of the ecosystem going forward. */
export const discoverMppRegistry = leased("mpp-index-discover-registry", { ttlMs: 10 * 60_000, failOpen: true }, discoverMppRegistryUnleased);
async function discoverMppRegistryUnleased() {
  try {
    const { html } = await safeFetch(MPP_DISCOVERY_URL, { maxBytes: MAX_REGISTRY_BYTES, headers: { Accept: "application/json" }, userAgent: CRAWLER_UA });
    const parsed = JSON.parse(html);
    const services = Array.isArray(parsed?.services) ? parsed.services : [];
    let added = 0, skippedPathScoped = 0, skippedRemoved = 0;
    for (const svc of services) {
      const raw = firstSellerText(svc?.serviceUrl, svc?.url);
      const v = validateOriginInput(raw);
      if (v.error) { skippedPathScoped++; continue; }
      if (isRemovedOrigin(v.origin)) { skippedRemoved++; continue; }
      registryByOrigin.set(v.origin, svc);
      if (!discoveredSeeds.has(v.origin)) added++;
      discoveredSeeds.add(v.origin);
    }
    discoveryStatus = { url: MPP_DISCOVERY_URL, fetchedAt: Date.now(), services: services.length, added, skippedPathScoped, ...(skippedRemoved ? { skippedRemoved } : {}), error: null };
    return discoveryStatus;
  } catch (e) {
    discoveryStatus = { url: MPP_DISCOVERY_URL, fetchedAt: Date.now(), services: 0, added: 0, skippedPathScoped: 0, error: String(e?.message || e).slice(0, 200) };
    return discoveryStatus;
  }
}

// Raw registry rows, keyed by origin - the source of the rich display fields
// (description, categories, tags, docs, endpoints) a verification probe alone
// can't produce. Map<origin, registryServiceObject>.
const registryByOrigin = new Map();
let discoveryStatus = { url: MPP_DISCOVERY_URL, fetchedAt: null, services: 0, added: 0, error: null };

/** Pull the origin list MPPScan renders server-side. Pure; exported for tests.
 *  Tolerates both the raw HTML (JSON is escaped inside a script payload) and
 *  an already-unescaped body. Only https origins that pass validateOriginInput
 *  come back, de-duplicated. */
export function parseMppScanOrigins(html) {
  const text = String(html || "").replace(/\\"/g, '"');
  const out = new Set();
  // One parse per list item: `\s*(?:,\s*)?` - never two adjacent `\s*` with an
  // optional comma between them, which backtracks polynomially on a long
  // whitespace run with no closing bracket (third-party page = attacker-shaped
  // input; 30k spaces took ~1s before, 0ms now). Pinned in test-mpp-index.
  const re = /"originUrls":\s*\[((?:"https?:\/\/[^"]+"\s*(?:,\s*)?)+)\]/g;
  let m;
  while ((m = re.exec(text))) {
    for (const u of m[1].match(/"https?:\/\/[^"]+"/g) || []) {
      const v = validateOriginInput(u.slice(1, -1));
      if (!v.error) out.add(v.origin);
    }
  }
  return [...out];
}

let mppScanStatus = { url: MPPSCAN_API_URL, fetchedAt: null, origins: 0, added: 0, error: null };
const seedSource = new Map(); // origin -> "registry" | "mppscan" | "submitted"
// MPPScan's own metadata per origin (name/description/url/logo) - the display
// fields for sellers the mpp.dev registry does not describe. Third-party
// content: rendered only through esc()/safeHref() like registry fields.
const mppScanByOrigin = new Map();

/** Parse one MPPScan `servers.list` response into {total, rows[{origin,name,
 *  description,url,logoUrl}]}. Pure; exported for tests. Rows whose url is
 *  not a valid bare https origin are dropped (same rule as the registry). */
export function parseMppScanList(body) {
  const j = typeof body === "string" ? JSON.parse(body) : body;
  const r = j?.result?.data?.json ?? (Array.isArray(j) ? j[0]?.result?.data?.json : null);
  const list = Array.isArray(r?.origins) ? r.origins : [];
  const rows = [];
  for (const o of list) {
    const v = validateOriginInput(sellerText(o?.url));
    if (v.error) continue;
    rows.push({
      origin: v.origin,
      name: typeof o.name === "string" ? o.name.slice(0, 120) : null,
      description: typeof o.description === "string" ? o.description.slice(0, 600) : null,
      url: v.origin,
      logoUrl: typeof o.logoUrl === "string" && /^https:\/\//.test(o.logoUrl) ? o.logoUrl.slice(0, 300) : null,
      resourceCount: Number.isFinite(Number(o.resourceCount)) ? Number(o.resourceCount) : null,
    });
  }
  return { total: Number.isFinite(Number(r?.total)) ? Number(r.total) : rows.length, rows };
}

/** Third seed source: origins OUR OWN x402 crawl already saw answering with
 *  an MPP challenge (dual-stack sellers). Automatic detection - no registry,
 *  no submission. Pure over the injected list; exported for tests. */
export function seedFromOrigins(origins, source = "x402-crawl") {
  let added = 0;
  for (const raw of origins || []) {
    const v = validateOriginInput(String(raw || ""));
    if (v.error || isRemovedOrigin(v.origin)) continue;
    if (!discoveredSeeds.has(v.origin)) { added++; if (!seedSource.has(v.origin)) seedSource.set(v.origin, source); }
    discoveredSeeds.add(v.origin);
  }
  return added;
}
let x402CrawlSeedStatus = { fetchedAt: null, origins: 0, added: 0 };
export function discoverFromX402Crawl(origins = mppDualStackOrigins()) {
  const added = seedFromOrigins(origins, "x402-crawl");
  x402CrawlSeedStatus = { fetchedAt: Date.now(), origins: origins.length, added };
  return x402CrawlSeedStatus;
}

function mppScanListUrl(page) {
  const input = encodeURIComponent(JSON.stringify({ json: { page, pageSize: MPPSCAN_PAGE_SIZE, sorting: { desc: true, id: "tx_count" }, timeframeDays: 0 } }));
  return `${MPPSCAN_API_URL}?input=${input}`;
}

/** Discover seeds from MPPScan: the tRPC list (all pages), falling back to
 *  the rendered page's origin list if the API fails or changes shape. Never
 *  throws. */
export const discoverMppScan = leased("mpp-index-discover-scan", { ttlMs: 10 * 60_000, failOpen: true }, discoverMppScanUnleased);
async function discoverMppScanUnleased() {
  const seen = new Set();
  let added = 0, total = 0, error = null, source = "api";
  try {
    for (let page = 0; page < MPPSCAN_MAX_PAGES; page++) {
      const { html } = await safeFetch(mppScanListUrl(page), { maxBytes: MAX_REGISTRY_BYTES, headers: { Accept: "application/json" }, userAgent: CRAWLER_UA });
      const { total: t, rows } = parseMppScanList(html);
      total = t;
      for (const row of rows) {
        if (isRemovedOrigin(row.origin)) continue;
        seen.add(row.origin);
        mppScanByOrigin.set(row.origin, row);
        if (!discoveredSeeds.has(row.origin)) { added++; if (!seedSource.has(row.origin)) seedSource.set(row.origin, "mppscan"); }
        discoveredSeeds.add(row.origin);
      }
      if (!rows.length || (page + 1) * MPPSCAN_PAGE_SIZE >= total) break;
    }
    if (!seen.size) throw new Error("servers.list returned no usable origins");
  } catch (e) {
    // Fallback: the rendered page's originUrls list (no metadata, but seeds).
    source = "page";
    error = String(e?.message || e).slice(0, 200);
    try {
      const { html } = await safeFetch(MPPSCAN_DISCOVERY_URL, { maxBytes: MAX_REGISTRY_BYTES, headers: { Accept: "text/html" }, userAgent: CRAWLER_UA });
      for (const o of parseMppScanOrigins(html)) {
        if (isRemovedOrigin(o)) continue;
        seen.add(o);
        if (!discoveredSeeds.has(o)) { added++; if (!seedSource.has(o)) seedSource.set(o, "mppscan"); }
        discoveredSeeds.add(o);
      }
      if (seen.size) error = `api: ${error}; page fallback used`;
      else error = `api: ${error}; page: no originUrls found`;
    } catch (e2) {
      error = `api: ${error}; page: ${String(e2?.message || e2).slice(0, 120)}`;
    }
  }
  mppScanStatus = { url: MPPSCAN_API_URL, source, fetchedAt: Date.now(), origins: seen.size, total, added, error };
  return mppScanStatus;
}

/** From an MPP discovery document (OpenAPI 3.1 with x-payment-info), pick a
 *  paid operation to probe: prefer GET, then POST; the path must be a plain
 *  path (no templates). Pure; exported for tests. Returns null when nothing
 *  priced is declared. */
export function probeTargetFromDiscovery(doc) {
  const paths = doc && typeof doc === "object" && doc.paths && typeof doc.paths === "object" ? doc.paths : null;
  if (!paths) return null;
  const candidates = [];
  for (const [path, item] of Object.entries(paths)) {
    if (typeof path !== "string" || !path.startsWith("/") || /[{}:*]/.test(path) || item == null || typeof item !== "object") continue;
    for (const method of ["get", "post"]) {
      const op = item[method];
      if (op && typeof op === "object" && (op["x-payment-info"] || item["x-payment-info"])) candidates.push({ method: method.toUpperCase(), path });
    }
  }
  return candidates.find((c) => c.method === "GET") || candidates[0] || null;
}

const discoveryDocCache = new Map(); // origin -> { at, target|null }

// The same load controls as the x402 crawl (src/seller-load.js). A crawl's
// request (`gate`) waits while the seller's host is held by a Retry-After or
// past its day's budget, and is counted when sent; a request the seller asked
// for (a registration) is counted on a day count of its own, never the one the
// crawl reads, and never held by the host's hold. A 429 or 503 to a crawl's
// request holds the host; one to a registration's read holds only that
// registrant's later registration reads of that origin.
class MppRequestHeld extends Error {
  constructor(reason) { super(`not sent: ${reason}`); this.sellerLoadSkip = reason; }
}
async function loadGate(url, kind, gate) {
  if (gate) {
    const refusal = await sellerLoad.probeRefusal(url, kind);
    if (refusal) throw new MppRequestHeld(refusal);
  } else {
    const b = await sellerLoad.takeBudget(url, kind, { essential: true, unscheduled: true });
    if (b?.ok === false && b.heldBy) throw new RequestHeld(b.heldBy, b.retryAfterSeconds);
  }
}
function noteHold(url, status, retryAfter, gate) {
  if (status === 429 || status === 503) void Promise.resolve().then(() => sellerLoad.noteThrottle(url, status, retryAfter, { unscheduled: !gate })).catch(() => {});
}
// A redirect hop is counted before it is sent, and one onto another operator's
// host is not sent past that host's landed allowance (landingGate).
const fetchDiscoveryDoc = (url, { unscheduled = false } = {}) => safeFetch(url, { maxBytes: MAX_DISCOVERY_DOC_BYTES, headers: { Accept: "application/json" }, timeoutMs: PROBE_TIMEOUT_MS, userAgent: CRAWLER_UA, beforeRedirect: landingGate(url, "mpp-crawler", { unscheduled }) });

/** Fetch `${origin}/openapi.json` (guarded, capped, cached 1h) and derive a
 *  probe target. null on any failure; throws only when the load controls held
 *  the request back (nothing was asked, so nothing is cached). */
async function discoveryProbeTarget(origin, { gate = false, fetchDoc = fetchDiscoveryDoc } = {}) {
  const hit = discoveryDocCache.get(origin);
  if (hit && Date.now() - hit.at < DISCOVERY_DOC_TTL_MS) return hit.target;
  const url = `${origin}/openapi.json`;
  await loadGate(url, "mpp-crawler", gate);
  let target = null;
  try {
    const { html } = await fetchDoc(url, { unscheduled: !gate });
    const t = probeTargetFromDiscovery(JSON.parse(html));
    if (t) target = { method: t.method, url: `${origin}${t.path}` };
  } catch (e) {
    // A hop that was not sent is no answer: nothing is cached.
    if (e?.requestHeld) throw e;
    if (e?.landingHeld) throw new MppRequestHeld("budget");
    noteHold(url, Number(e?.upstreamStatus), e?.retryAfter ?? e?.upstreamRetryAfter ?? null, gate);
    target = null;
  }
  discoveryDocCache.set(origin, { at: Date.now(), target });
  return target;
}

// ---------------------------------------------------------------------------
// Backoff (per origin - one representative endpoint per seller, unlike the
// x402 side's per-origin+path matrix, since MPP verification only ever probes
// one URL per seller).
// ---------------------------------------------------------------------------
const CRAWL_BACKOFF_STEPS_MS = [0, 0, 0, 0, 30 * 60 * 1000, 2 * 60 * 60 * 1000, 6 * 60 * 60 * 1000];
const crawlBackoff = new Map(); // origin -> { fails, nextAt }

export function probeDue(origin, now = Date.now()) {
  const b = crawlBackoff.get(origin);
  return !b || now >= b.nextAt;
}
function noteProbeOutcome(origin, ok, now = Date.now()) {
  if (ok) { crawlBackoff.delete(origin); return; }
  const fails = (crawlBackoff.get(origin)?.fails || 0) + 1;
  const step = CRAWL_BACKOFF_STEPS_MS[Math.min(fails, CRAWL_BACKOFF_STEPS_MS.length - 1)];
  crawlBackoff.set(origin, { fails, nextAt: now + step });
}

// ---------------------------------------------------------------------------
// Live verification - the honesty gate
// ---------------------------------------------------------------------------

/** Pick a real, priced endpoint to probe from a registry row - prefer GET (no
 *  body to guess). Falls back to the bare origin root for self-serve entries
 *  with no registry backing and no hint; resolveProbeTarget then tries the
 *  paid operation the seller's own /openapi.json names before that root. MPP
 *  has no well-known discovery path, so a seller none of the three describes
 *  is verified at its root only, and reads unverified when its paywall sits on
 *  its API paths. */
export function pickProbeTarget(origin, svc, hint = submittedHints.get(origin)) {
  const endpoints = Array.isArray(svc?.endpoints) ? svc.endpoints : [];
  const priced = endpoints.filter((e) => e && typeof e.path === "string" && e.path.startsWith("/"));
  const verbOf = (e) => (firstSellerText(e.method) || "GET").toUpperCase();
  const pick = priced.find((e) => verbOf(e) === "GET") || priced[0];
  if (pick) return { method: verbOf(pick), url: `${origin}${pick.path}` };
  // No registry endpoints: the submitter's own hint (validated at submission),
  // else the bare origin root (the caller may first try the seller's own MPP
  // discovery document - see resolveProbeTarget).
  if (hint && (hint.path || hint.method)) return { method: hint.method || "GET", url: `${origin}${hint.path || ""}` };
  return { method: "GET", url: origin };
}

/** Full target resolution: registry endpoints > submitted hint > the seller's
 *  /openapi.json x-payment-info operation > bare root. */
async function resolveProbeTarget(origin, svc, opts = {}) {
  const t = pickProbeTarget(origin, svc);
  if (t.url !== origin) return t;
  return (await discoveryProbeTarget(origin, opts)) || t;
}

/** Make one unpaid request to `target` and confirm a genuine MPP challenge.
 *  It sends no seller example (a bare GET, `{}` otherwise; /crawler says so).
 *  As x402-index.js's probePaywall() does, it goes through probePublicUrl() (assertPublicUrl
 *  + ssrfDispatcher, no redirect followed), NOT safeFetch() - safeFetch() throws on the 401/402 this
 *  probe is specifically trying to observe, and doesn't expose headers. */
async function probeMppChallenge({ method, url }) {
  try {
    const res = await probePublicUrl(url, {
      method,
      headers: { Accept: "application/json", ...(method !== "GET" ? { "Content-Type": "application/json" } : {}) },
      ...(method !== "GET" ? { body: "{}" } : {}),
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    const challenge = res.headers.get("www-authenticate");
    const mpp = isMppChallenge(challenge);
    // A genuine MPP challenge rides a 401 or 402 - either is a live, healthy
    // "payment required" answer; anything else (200, 404, 5xx) is not.
    const statusOk = res.status === 401 || res.status === 402;
    const offers = mpp ? await parseOffers(challenge) : [];
    return { ok: mpp && statusOk, status: res.status, url, at: Date.now(), offers, retryAfter: res.headers.get("retry-after"), error: mpp ? null : "no WWW-Authenticate: Payment challenge on the probed endpoint" };
  } catch (e) {
    // Not sent by our own limit (the address's day): no answer, so no verdict.
    if (e?.requestHeld) throw e;
    return { ok: false, status: 0, url, at: Date.now(), offers: [], error: String(e?.message || e).slice(0, 160) };
  }
}

/** The payment methods a live challenge actually offers - method/intent,
 *  recipient, currency, chain, quoted amount - parsed with mppx's own codec
 *  (never a hand-rolled header parser; the wire shape is mppx's, see
 *  src/mpp-tempo.js). This is what turns "verified" into rankable: the
 *  tempo/charge recipient is the address the seller is PAID at, and inbound
 *  transfers to it on Tempo are the on-chain settlement signal
 *  (src/mpp-leaderboard.js). Never throws; an unparseable header yields []
 *  and the seller stays verified on the raw-prefix check above - a leaderboard
 *  gap must not demote a listing. Exported for tests. */
export async function parseOffers(wwwAuth) {
  try {
    const { Challenge } = await import("mppx");
    const list = Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": String(wwwAuth) }));
    return list.map((c) => {
      const r = c?.request || {};
      const recipient = typeof r.recipient === "string" && /^0x[0-9a-fA-F]{40}$/.test(r.recipient) ? r.recipient.toLowerCase() : null;
      const chainId = r.methodDetails?.chainId;
      return {
        method: String(c?.method || ""), intent: String(c?.intent || ""),
        recipient,
        // An EVM token address is lower-cased (readers compare hex without
        // case); every other currency is kept as written: a Solana mint is
        // base58 and a Stellar issuer is base32, never case-folded.
        currency: typeof r.currency === "string" ? (/^0x[0-9a-fA-F]{40}$/.test(r.currency) ? r.currency.toLowerCase() : r.currency) : null,
        chainId: Number.isFinite(Number(chainId)) ? Number(chainId) : null,
        amount: typeof r.amount === "string" || typeof r.amount === "number" ? String(r.amount) : null,
      };
    }).slice(0, 8);
  } catch { return []; }
}

const HEALTH_WINDOW = 5;

// A listing's lists as kept: at most MPP_SCREEN_ENDPOINTS_MAX + 1 endpoints,
// tags and categories each (one past the bound, so the screen sees it was
// passed); `listingCut` when any list was longer. The screen serves a cut
// listing as oversized (src/mpp-seller-screen.js).
const LIST_KEEP = MPP_SCREEN_ENDPOINTS_MAX + 1;
function capListing({ endpoints, tags, categories }) {
  const list = (v) => (Array.isArray(v) ? v : []);
  const e = list(endpoints), t = list(tags), c = list(categories);
  const listingCut = e.length > LIST_KEEP || t.length > LIST_KEEP || c.length > LIST_KEEP;
  return { endpoints: e.slice(0, LIST_KEEP), tags: t.slice(0, LIST_KEEP), categories: c.slice(0, LIST_KEEP), listingCut };
}
// A stored entry (a warm start or a pull), capped the same way.
function capStored(v) {
  const c = capListing(v || {});
  if (!c.listingCut) return { ...v };
  return { ...v, endpoints: c.endpoints, tags: c.tags, categories: c.categories, listingCut: true };
}

/** Verify one origin (registry-sourced or self-submitted). Updates `cache`
 *  in place. Never throws - a failed probe just leaves `verified: false` with
 *  the reason recorded, same posture as x402-index.js's crawlSeller().
 *  `probe` and `fetchText` are injectable for tests (the guarded network
 *  primitives refuse a local stub); production passes neither. */
export async function verifyMppSeller(origin, { probe, fetchText, fetchDoc, gate = false } = {}) {
  // A removed origin is sent nothing (its discovery document, its probe, its
  // llms.txt) and anything held for it goes.
  if (isRemovedOrigin(origin)) { dropRemovedMppOrigins(); return null; }
  const svc = registryByOrigin.get(origin) || null;
  let result;
  let target;
  try {
    target = await resolveProbeTarget(origin, svc, { gate, ...(fetchDoc ? { fetchDoc } : {}) });
    await loadGate(target.url, "mpp-probe", gate);
    result = await (probe || probeMppChallenge)(target);
  } catch (e) {
    // Held back by the load controls: nothing was asked, so the entry stays
    // exactly as the last completed probe left it. A registration's read held
    // by the host's hourly ceiling goes back to the registration.
    if (e?.requestHeld && !gate) throw e;
    if (e?.sellerLoadSkip || e?.requestHeld) return cache.get(origin) || null;
    throw e;
  }
  noteHold(target.url, Number(result?.status), result?.retryAfter ?? null, gate);
  noteProbeOutcome(origin, result.ok);
  // A submitted origin's last good probe, kept in its stored seed row (written
  // at most once a day per origin) so a full list can release a dead one.
  if (result.ok && submittedSeeds.has(origin)) {
    const at = Number(result.at) || Date.now();
    const was = submittedOkAt.get(origin) || 0;
    if (at > was) { submittedOkAt.set(origin, at); if (at - was >= OK_AT_WRITE_EVERY_MS) persistSubmittedSeeds(); }
  }
  const prior = cache.get(origin);
  const history = [...(prior?.history || []), result.ok ? 1 : 0].slice(-HEALTH_WINDOW);
  const scan = svc ? null : mppScanByOrigin.get(origin) || null;
  // Request-example key shapes from the seller's llms.txt, read only for a
  // seller that just verified and lists endpoints (src/mpp-input-examples.js:
  // guarded fetch, capped, cached an hour; key names and shapes only).
  // Capped at ingest (capListing): a row past the screen's endpoint bound is
  // kept at MPP_SCREEN_ENDPOINTS_MAX + 1 and marked cut, so it is served
  // oversized and no serving path walks the rest.
  const listed = capListing({ endpoints: svc?.endpoints, tags: svc?.tags, categories: svc?.categories });
  let endpoints = listed.endpoints;
  if (result.ok && endpoints.length) endpoints = attachInputExamples(endpoints, await fetchLlmsExamples(origin, { timeoutMs: PROBE_TIMEOUT_MS, ...(fetchText ? { fetchText } : {}) }));
  const entry = {
    origin,
    name: svc?.name || scan?.name || origin.replace(/^https?:\/\//, ""),
    url: svc?.url || scan?.url || origin,
    serviceUrl: origin,
    description: svc?.description || scan?.description || null,
    categories: listed.categories,
    tags: listed.tags,
    ...(listed.listingCut ? { listingCut: true } : {}),
    docs: svc?.docs || null,
    icon: svc?.icon || scan?.logoUrl || null,
    realm: svc?.realm || null,
    provider: svc?.provider || null,
    endpoints,
    probedUrl: target.url,
    // Live-observed payment offers (see parseOffers). Kept from the last
    // SUCCESSFUL probe so a transient probe failure does not blank the
    // recipient the leaderboard ranks on.
    offers: result.ok ? (result.offers || []) : (prior?.offers || []),
    verified: result.ok,
    verifiedAt: result.ok ? result.at : (prior?.verified ? prior.verifiedAt : null),
    lastProbeAt: result.at,
    lastProbeOk: result.ok,
    lastProbeError: result.error,
    history,
    fromRegistry: !!svc,
    fromSubmission: submittedSeeds.has(origin),
    fromMppScan: seedSource.get(origin) === "mppscan",
    fromX402Crawl: seedSource.get(origin) === "x402-crawl",
  };
  // Removed while the probe was out: its answer is not kept.
  if (isRemovedOrigin(origin)) { dropRemovedMppOrigins(); return null; }
  cache.set(origin, entry);
  queueMppSellerScreen(entry);
  return entry;
}

// ---------------------------------------------------------------------------
// Self-serve registration
// ---------------------------------------------------------------------------

/** Probe + list a submitted origin. `verify` is injectable for tests; defaults
 *  to the real verifyMppSeller. Successful probes persist the origin as a seed. */
export async function registerMppOrigin(origin, { registrant = null, ...opts } = {}) {
  // Its reads are counted for the registrant (src/seller-load.js), so one
  // caller's registrations never spend another's allowance on a host.
  return runAsRegistrant(registrant, () => registerMppOriginNow(origin, opts));
}
async function registerMppOriginNow(origin, { verify, path, method } = {}) {
  // Until the removal list is read, any origin could be one the operator
  // removed: nothing is sent or listed (the x402 registration's rule). Asked
  // first, since asking starts the list's load when nothing else has.
  if (!removalsKnown()) return { listed: false, origin, notLoaded: true, error: REMOVALS_NOT_LOADED_ERROR };
  if (isRemovedOrigin(origin)) return { listed: false, origin, removed: true, error: REMOVED_ORIGIN_ERROR };
  const existing = cache.get(origin);
  if (existing?.verified) return { listed: true, origin, seller: await mppSellerSummaryScreened(existing) };
  if (!submittedSeeds.has(origin) && submittedSeeds.size >= submittedSeedsCap && !releaseOneMppSeed()) {
    return { listed: false, origin, error: `submission list is full - a slot frees up ${Math.round(MPP_RELEASE_AFTER_MS / 86400000)} days after a listed origin's last successful probe; register again after a slot frees up` };
  }
  const hint = validateProbeHint({ path, method });
  if (hint.error) return { listed: false, origin, error: hint.error };
  // One registrant sends a host at most an hour's ceiling of registration
  // reads (src/seller-load.js): past it that registrant is told when to retry.
  const heldFor = await sellerLoad.registrationHeldFor(origin);
  if (heldFor > 0) return mppRegistrationHeld(origin, heldFor);
  // Stage the hint so this verification probes it; keep it only if it verifies
  // (a wrong hint must not stick to an origin for the crawler to re-probe forever).
  const priorHint = submittedHints.get(origin);
  if (hint.path || hint.method) submittedHints.set(origin, hint);
  const doVerify = verify || verifyMppSeller;
  let entry;
  try { entry = await doVerify(origin); } catch (e) {
    if (e?.requestHeld) {
      if (priorHint) submittedHints.set(origin, priorHint); else submittedHints.delete(origin);
      return mppRegistrationHeld(origin, e.retryAfterSeconds || 60, e.heldBy);
    }
    entry = { verified: false, lastProbeError: String(e?.message || e) };
  }
  if (isRemovedOrigin(origin)) { submittedHints.delete(origin); dropRemovedMppOrigins(); return { listed: false, origin, removed: true, error: REMOVED_ORIGIN_ERROR }; }
  if (!entry?.verified) { if (priorHint) submittedHints.set(origin, priorHint); else submittedHints.delete(origin); }
  // Own the cache write here rather than relying on doVerify's own side effect
  // (the real verifyMppSeller() already writes it; an injected test verifier
  // does not, and the snapshot/crawl-rotation contract must hold either way -
  // "registerMppOrigin succeeded" must always mean "the snapshot can see it").
  cache.set(origin, { ...entry, origin });
  if (entry?.verified) {
    releasedSeeds.delete(origin);
    submittedSeeds.add(origin);
    submittedOkAt.set(origin, Number(entry.verifiedAt) || Date.now());
    discoveredSeeds.add(origin);
    persistSubmittedSeeds();
    // The listing itself reaches the other container's pull now, not after
    // the next crawl (merged by origin: nothing the other one stored is lost).
    void persistMppIndexCacheMerged();
    return { listed: true, origin, seller: await mppSellerSummaryScreened(cache.get(origin)) };
  }
  return { listed: false, origin, error: entry?.lastProbeError || "no MPP challenge (WWW-Authenticate: Payment) found on the probed endpoint" };
}

// The registration answer waits for the seller's screen in the pool, so it
// is served from the kept verdict (mppSellerForServe).
async function mppSellerSummaryScreened(v) {
  try { await screenMppSellerOffThread(v); } catch { /* served without its text (textPending) */ }
  return mppSellerSummary(v);
}

function mppRegistrationHeld(origin, secs, heldBy = "registration-hour") {
  const why = heldBy === "seller-retry-after" ? "this origin answered this caller's last registration read with a Retry-After"
    : "this caller has had this hour's registration reads of this host";
  return { listed: false, origin, held: true, retryAfterSeconds: secs, error: `${why}; nothing was listed or changed, register again in ${secs} s` };
}

// The register answer is envelope-only, as /api/mpp-index serves the seller
// (screenMppSellerForServe): its host as the name, and its own words, with
// any marker, only in sellerProvided.
function mppSellerSummary(v) {
  const s = mppSellerForServe(v) || {};
  return {
    name: s.name ?? null,
    description: null,
    categories: [],
    ...(s.contentFinding ? { untrustedContent: true, contentFinding: s.contentFinding, ...(s.contentWithheld ? { contentWithheld: s.contentWithheld } : {}) } : {}),
    ...(s.sellerProvided ? { sellerProvided: s.sellerProvided } : {}),
    verified: v.verified,
    verifiedAt: v.verifiedAt ? new Date(v.verifiedAt).toISOString() : null,
  };
}

// ---------------------------------------------------------------------------
// Crawl loop
// ---------------------------------------------------------------------------
let crawlInFlight = false;
let crawlerTimer = null;
let discoveryTimer = null;

async function runPool(items, limit, worker) {
  const queue = items.slice();
  const n = Math.min(Math.max(limit, 1), queue.length);
  const workers = Array.from({ length: n }, async () => {
    while (queue.length) {
      const item = queue.shift();
      try { await worker(item); } catch { /* verifyMppSeller already catches; belt+braces */ }
    }
  });
  await Promise.all(workers);
}

// An origin its operator asked us to read less often (CRAWL_SLOW_ORIGINS) is
// probed on the slow cycle, as the x402 crawl reads it: by the clock, from its
// last probe (the cache's lastProbeAt) or its last scheduled read recorded in
// the shared store (src/seller-load.js slowWaiting), whichever is later, so a
// boot whose stored listing has not loaded yet does not probe it early.
const SLOW_MPP_INTERVAL_MS = SLOW_READ_INTERVAL_MS;
/** The seeds a crawl cycle probes: past their failure back-off, and a slow
 *  origin only once its slow interval has passed since its last probe. */
export function mppCrawlDue(seeds, now = Date.now()) {
  return seeds.filter((o) => !isRemovedOrigin(o) && probeDue(o, now)
    && !(isSlowOrigin(o) && (now - (Number(cache.get(o)?.lastProbeAt) || 0) < SLOW_MPP_INTERVAL_MS || sellerLoad.slowWaiting(o, "mpp", now))));
}

export const runMppCrawl = leased("mpp-index-crawl", { ttlMs: 30 * 60_000, failOpen: true }, runMppCrawlUnleased);
async function runMppCrawlUnleased() {
  if (crawlInFlight) return;
  // Until the removal list is read no origin is probed: any could be removed.
  if (!removalsKnown()) return { skipped: "removals-not-loaded" };
  crawlInFlight = true;
  try {
    // Every cycle, fold in whatever the x402 crawler has detected as
    // dual-stack since last time (its cache keeps moving between our runs).
    discoverFromX402Crawl();
    const listed = mppCrawlDue([...discoveredSeeds]);
    await sellerLoad.prefetch(listed);
    // The prefetch brings in the slow origins' last scheduled read from every
    // container; one read since then waits.
    const due = listed.filter((o) => !sellerLoad.slowWaiting(o, "mpp"));
    await runPool(due, MPP_CRAWL_CONCURRENCY, (o) => { sellerLoad.noteSlowRead(o, "mpp"); return verifyMppSeller(o, { gate: true }); });
    lastCrawlAt = Date.now();
  } finally {
    crawlInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// Persistence - plain JSON, no DB, same pattern as x402-index.js's warm-start
// ---------------------------------------------------------------------------
export const MPP_INDEX_CACHE_FILE = process.env.MPP_INDEX_CACHE_FILE || "/data/mpp-index-cache.json";

// Two containers share the stored listing. A save is a merge by origin, the
// newer probe winning (lastProbeAt): an origin only the other container has is
// kept, and a newer probe that failed drops the stored verified copy. Only the
// container whose leased crawl ran saves after a crawl; the other pulls.
const probeStamp = (v) => (Number.isFinite(Number(v?.lastProbeAt)) ? Number(v.lastProbeAt) : Number.isFinite(Number(v?.verifiedAt)) ? Number(v.verifiedAt) : 0);
/** Merge this container's entries into a stored body. Pure; exported for tests. */
export function mergeMppIndexEntries(stored, local) {
  const out = new Map();
  for (const e of Array.isArray(stored?.entries) ? stored.entries : []) if (Array.isArray(e) && typeof e[0] === "string" && e[1]) out.set(e[0], e[1]);
  for (const [origin, v] of local) {
    const prev = out.get(origin);
    if (prev && probeStamp(prev) > probeStamp(v)) continue;
    if (v?.verified) out.set(origin, v); else if (prev) out.delete(origin);
  }
  return { savedAt: Date.now(), entries: [...out.entries()] };
}
export function persistMppIndexCacheMerged(file = MPP_INDEX_CACHE_FILE) {
  try {
    if (cache.size === 0) return Promise.resolve(false);
    const local = [...cache.entries()];
    if (!local.some(([, v]) => v.verified)) return Promise.resolve(false);
    const d = docFor(file);
    if (d.backend === "pg" && (d.loadState === "loading" || d.loadState === "failed")) return Promise.resolve(false);
    return trackSave(d.update((stored) => {
      const next = mergeMppIndexEntries(stored, local);
      // When a crawl last finished, on any container, and the candidates known
      // then: a restart reads both (mppFirstRunDelayMs, mppIndexSnapshot).
      const crawledAt = Math.max(Number(stored?.crawledAt) || 0, lastCrawlAt);
      if (crawledAt > 0) next.crawledAt = crawledAt;
      const discovered = discoveryWhole() ? discoveredSeeds.size : Math.max(discoveredSeeds.size, wholeCount(stored?.discovered), keptDiscovered);
      if (discovered > 0) next.discovered = discovered;
      // A removed origin leaves the stored listing too, whichever container wrote it.
      next.entries = next.entries.filter(([o]) => !isRemovedOrigin(o));
      return next.entries.length || (Array.isArray(stored?.entries) && stored.entries.length) ? next : SKIP_UPDATE;
    }, { fallback: null }).then((r) => r.ok).catch(() => false));
  } catch { return Promise.resolve(false); }
}
/** Save after a crawl. Returns false without saving when the crawl did not
 *  run here (another container holds its lease): this copy is older. */
export function persistMppIndexCache(file = MPP_INDEX_CACHE_FILE, crawlResult = undefined) {
  if (crawlResult && typeof crawlResult === "object" && crawlResult.skipped) return false;
  if (cache.size === 0 || ![...cache.values()].some((v) => v.verified)) return false;
  void persistMppIndexCacheMerged(file);
  return true;
}
/** Pull what the other container stored: newer entries and submitted seeds. Resolves the count taken. */
export async function pullMppIndexChanges(file = MPP_INDEX_CACHE_FILE) {
  let n = 0;
  try {
    const r = await docFor(file).read({ quiet: true });
    if (r.ok && r.exists) {
      for (const e of Array.isArray(r.body?.entries) ? r.body.entries : []) {
        if (!Array.isArray(e) || typeof e[0] !== "string" || !e[1]) continue;
        const [origin, v] = e;
        if (isRemovedOrigin(origin)) continue;
        const cur = cache.get(origin);
        if (cur && probeStamp(cur) >= probeStamp(v)) continue;
        cache.set(origin, cur ? capStored(v) : { ...capStored(v), warmStarted: true });
        queueMppSellerScreen(cache.get(origin));
        discoveredSeeds.add(origin);
        n++;
      }
    }
    const s = await docFor(MPP_SUBMITTED_SEEDS_FILE).read({ quiet: true });
    if (s.ok && s.exists) { const before = submittedSeeds.size; applySubmittedSeeds(s.body); n += submittedSeeds.size - before; }
  } catch { /* the next pull tries again */ }
  return n;
}
const MPP_PULL_INTERVAL_MS = Math.max(5_000, Number(process.env.MPP_INDEX_PULL_MS) || 60_000);
let pullTimer = null;
let firstRunTimer = null;

export function loadPersistedMppIndexCache(file = MPP_INDEX_CACHE_FILE) {
  return timedSync("MPP index warm-start", file, () => _loadPersistedMppIndexCache(file));
}
function _loadPersistedMppIndexCache(file = MPP_INDEX_CACHE_FILE) {
  const d = docFor(file);
  if (d.backend === "pg") {
    // The row arrives after boot: warm the cache when it does.
    // onLoad also runs when a failed load's background re-read lands.
    trackStoreReady(d.load(null, { onLoad: (parsed) => { const n = applyMppIndexCache(parsed); if (n) console.log(`[mpp-index] warm-started ${n} sellers from the state database`); } }));
    return 0;
  }
  return applyMppIndexCache(d.loadSync(null));
}
function applyMppIndexCache(parsed) {
  try {
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    // A body an earlier build stored names no crawl: the time it was saved stands in.
    const stamp = Number(parsed?.crawledAt) || Number(parsed?.savedAt) || 0;
    if (Number.isFinite(stamp) && stamp > keptCrawledAt && stamp <= Date.now() + 60_000) keptCrawledAt = stamp;
    keptDiscovered = Math.max(keptDiscovered, wholeCount(parsed?.discovered));
    let n = 0;
    for (const [origin, v] of entries) {
      if (typeof origin !== "string" || !origin || cache.has(origin) || isRemovedOrigin(origin)) continue;
      // Warm-started rows are shown as last-known-verified, never re-labelled
      // fresh - the next crawl cycle re-probes and either confirms or corrects
      // this within one interval, same posture as the x402 side's warmStarted flag.
      cache.set(origin, { ...capStored(v), warmStarted: true });
      queueMppSellerScreen(cache.get(origin));
      discoveredSeeds.add(origin);
      n++;
    }
    return n;
  } catch { return 0; }
}

// The first discovery and crawl wait until the seller index has warmed when a
// stored copy already answers readers: both read many documents on the one
// thread, and a deploy's first minutes are the index's. Without a stored copy
// they start after a short look, as there is nothing to serve.
//
// The wait is taken only while the stored copy's last crawl is younger than one
// crawl interval. Each restart begins the wait again, so restarts less than the
// wait apart put the first crawl off every time: past one interval with no
// crawl finished anywhere, the next start crawls after the short look.
const FIRST_RUN_LOOK_MS = 15_000;
const FIRST_RUN_AFTER_WARM_MS = 5 * 60_000;
// When a crawl last finished: here (lastCrawlAt), or as the stored copy this
// process warm-started from says (keptCrawledAt). keptDiscovered: the candidate
// origins that copy counted.
let lastCrawlAt = 0, keptCrawledAt = 0, keptDiscovered = 0;
const wholeCount = (v) => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : 0);
/** Both discovery sources have answered this process in full. */
const discoveryWhole = () => Boolean(discoveryStatus.fetchedAt && !discoveryStatus.error && mppScanStatus.fetchedAt && mppScanStatus.origins > 0);
/** How long the first discovery and crawl wait after the short look: `held`
 *  (a stored copy answers readers), `crawledAt` (when a crawl last finished, 0
 *  for never). Pure; exported for tests. */
export function mppFirstRunDelayMs({ held, crawledAt = 0, now = Date.now() } = {}) {
  if (!held) return 0;
  if (!(crawledAt > 0) || now - crawledAt >= MPP_CRAWL_INTERVAL_MS) return 0;
  return FIRST_RUN_AFTER_WARM_MS - FIRST_RUN_LOOK_MS;
}
/** The first run's wait as this process stands now. */
export const mppFirstRunWaitNow = (now = Date.now()) => mppFirstRunDelayMs({ held: cache.size > 0, crawledAt: Math.max(lastCrawlAt, keptCrawledAt), now });
export function startMppCrawler() {
  if (crawlerTimer) return;
  removalsKnown(); // starts the removal list's load when the x402 crawler has not
  loadSubmittedSeeds();
  const warmed = loadPersistedMppIndexCache();
  if (warmed) console.log(`[mpp-index] warm-started ${warmed} sellers from ${MPP_INDEX_CACHE_FILE}`);
  const firstRun = () => { firstRunTimer = null; Promise.all([discoverMppRegistry(), discoverMppScan()]).then(() => runMppCrawl()).then((r) => persistMppIndexCache(MPP_INDEX_CACHE_FILE, r)).catch(() => {}); };
  const later = (ms, fn) => { firstRunTimer = setTimeout(fn, ms); firstRunTimer.unref?.(); };
  later(FIRST_RUN_LOOK_MS, () => {
    const wait = mppFirstRunWaitNow();
    if (wait > 0) later(wait, firstRun); else firstRun();
  });
  crawlerTimer = setInterval(() => { runMppCrawl().then((r) => persistMppIndexCache(MPP_INDEX_CACHE_FILE, r)).catch(() => {}); }, MPP_CRAWL_INTERVAL_MS);
  if (docFor(MPP_INDEX_CACHE_FILE).backend === "pg") {
    // The removal list is re-read first (the x402 crawler's pull may be off):
    // a removal or restore another container recorded holds here before the
    // listing is pulled.
    pullTimer = setInterval(() => { void refreshRemovedOrigins().catch(() => {}).then(() => pullMppIndexChanges()); }, MPP_PULL_INTERVAL_MS);
    pullTimer.unref?.();
  }
  discoveryTimer = setInterval(() => { discoverMppRegistry(); discoverMppScan(); }, MPP_DISCOVERY_INTERVAL_MS);
  if (typeof crawlerTimer.unref === "function") crawlerTimer.unref();
  if (typeof discoveryTimer.unref === "function") discoveryTimer.unref();
}

/** Stop the crawler (used by tests to keep the process exitable). */
export function stopMppCrawler() {
  if (firstRunTimer) { clearTimeout(firstRunTimer); firstRunTimer = null; }
  if (crawlerTimer) { clearInterval(crawlerTimer); crawlerTimer = null; }
  if (discoveryTimer) { clearInterval(discoveryTimer); discoveryTimer = null; }
  if (pullTimer) { clearInterval(pullTimer); pullTimer = null; }
}

/** Test-only: hold or drop one verified entry in the cache. */
export function __testSeedMppEntry(origin, entry) { if (entry) cache.set(origin, entry); else cache.delete(origin); }
/** Test-only: hold one registry row, as discoverMppRegistry() would. */
export function __testSetRegistryRow(origin, svc) { registryByOrigin.set(origin, svc); }

/** Test-only: fully reset in-memory state between test cases. */
export function __testReset() {
  cache.clear();
  discoveredSeeds.clear();
  registryByOrigin.clear();
  seedSource.clear();
  discoveryDocCache.clear();
  mppScanByOrigin.clear();
  x402CrawlSeedStatus = { fetchedAt: null, origins: 0, added: 0 };
  mppScanStatus = { url: MPPSCAN_API_URL, fetchedAt: null, origins: 0, added: 0, error: null };
  submittedSeeds.clear();
  crawlBackoff.clear();
  discoveryStatus = { url: MPP_DISCOVERY_URL, fetchedAt: null, services: 0, added: 0, error: null };
  lastCrawlAt = 0; keptCrawledAt = 0; keptDiscovered = 0;
  stopMppCrawler();
}

// ---------------------------------------------------------------------------
// Snapshot - what the market page and nav panel consume
// ---------------------------------------------------------------------------

/** Synchronous, always-honest snapshot: only VERIFIED sellers count toward the
 *  headline number - never the raw registry size (mpp.dev claims 141 today;
 *  what we show is only what we've independently confirmed still answers with
 *  a real MPP challenge). Discovered-but-unverified origins are surfaced
 *  separately so the gap is visible, never silently dropped or silently
 *  counted. */
/** One verified seller as /api/mpp-index serves it: ENVELOPE ONLY. The
 *  visible fields carry values we measured: `name` is the host of the origin
 *  we probed, `url` and `probedUrl` that origin, an endpoint's method, and the
 *  offers our probe read
 *  (tokens and amounts); the description, tags, categories, realm, docs,
 *  provider, icon and every endpoint's path, description, payment and input
 *  example are null or empty. The
 *  seller's own text (cleaned and capped) rides only in `sellerProvided`, and a
 *  seller whose text trips the listing screen is marked with the finding and
 *  its envelope withholds the description, tags and endpoint descriptions. The
 *  cache entry and the snapshot the router and leaderboard read are
 *  unchanged. */
export function screenMppSellerForServe(s) {
  if (!s || typeof s !== "object") return s;
  // The screened fields are memoized on the cache entry (memoServeScreen), so
  // a repeated /api/mpp-index read does no screening work; every other field
  // is spread from the entry as it is now.
  const screened = memoServeScreen(s, MPP_SCREEN_SLOT, mppScreenInputs(s), () => screenMppSellerText(s));
  return { ...s, ...screened };
}
const MPP_SCREEN_SLOT = "mppSeller";
// What the kept screen is compared on: a seller edited in place is read again.
function mppScreenInputs(s) {
  const endpoints = Array.isArray(s.endpoints) ? s.endpoints : [];
  const tags = Array.isArray(s.tags) ? s.tags : [];
  const categories = Array.isArray(s.categories) ? s.categories : [];
  return [s.name, s.description, s.origin, s.url, s.icon, s.realm, s.docs, s.provider, s.probedUrl, s.listingCut, tags, categories, endpoints,
    endpoints.map((e) => e?.description), endpoints.map((e) => e?.method), endpoints.map((e) => e?.path), endpoints.map((e) => e?.payment), endpoints.map((e) => e?.inputExample), s.offers];
}

// SERVED FROM THE KEPT SCREEN. The serving paths (/api/mpp-index, the market
// page and the registration answer) never read a long listing on the request
// path: a seller is screened when it is listed (a crawl's verify, a
// registration, a warm start or a pull) in the listing screen's pool
// (screenMppSellerOffThread), and served from the kept verdict. A seller
// whose screen is not kept yet is read inline only while its work, and the
// work of every seller read inline in the same answer, is within
// MPP_SERVE_INLINE_WORK; any other is served with none of its text
// (mppSellerMeasured, textPending) and its screen is started.
export const MPP_SERVE_INLINE_WORK = 4096;
const MPP_SCREEN_RETRY_MS = 10 * 60_000;
const screenInFlight = new WeakMap();
const screenFailedAt = new WeakMap();
/** One seller as a serving path answers it (see above); `turn.left` is the
 *  inline work this answer may still spend. */
export function mppSellerForServe(s, turn = { left: MPP_SERVE_INLINE_WORK }) {
  if (!s || typeof s !== "object") return s;
  const inputs = mppScreenInputs(s);
  const kept = memoServeScreenKept(s, MPP_SCREEN_SLOT, inputs);
  if (kept !== undefined) return { ...s, ...kept };
  const work = mppSellerScreenWork(s);
  // Past the budget the screen reads nothing (the oversized answer).
  if (work > MPP_SCREEN_WORK_MAX) return screenMppSellerForServe(s);
  if (work <= turn.left) { turn.left -= work; return screenMppSellerForServe(s); }
  // Started in a turn of its own: a serving path never screens, not even
  // the inline part of the pool's call (screenTexts reads short work inline).
  setImmediate(contained("mpp-seller-screen-start", () => { screenMppSellerOffThread(s).catch(() => {}); }));
  return { ...s, ...mppSellerMeasured(s), textPending: true };
}
/** Screen one seller in the listing screen's pool and keep the verdict on the
 *  entry (memoServeScreen); resolves the served seller. One job per entry at
 *  a time; a failed one is tried again after MPP_SCREEN_RETRY_MS (one the
 *  pool refused as busy, on the next read). */
export function screenMppSellerOffThread(s) {
  if (!s || typeof s !== "object") return Promise.resolve(s);
  const inputs = mppScreenInputs(s);
  if (memoServeScreenKept(s, MPP_SCREEN_SLOT, inputs) !== undefined) return Promise.resolve(screenMppSellerForServe(s));
  const running = screenInFlight.get(s);
  if (running) return running;
  const failed = screenFailedAt.get(s);
  if (failed && Date.now() - failed < MPP_SCREEN_RETRY_MS) return Promise.reject(Object.assign(new Error("the seller's screen failed on our side; it is read again later"), { statusCode: 503 }));
  const job = screenText("mppSellerScreen", mppSellerScreenInput(s)).then((screened) => {
    // Kept under the inputs it was read from: an entry edited since is read again.
    memoServeScreen(s, MPP_SCREEN_SLOT, inputs, () => screened);
    return { ...s, ...screenMppSellerForServe(s) };
  }, (e) => {
    // The pool busy is no failure of this seller's screen: it is started
    // again on the next read. Only a screen that failed waits.
    if (!/busy/i.test(String(e?.message || ""))) screenFailedAt.set(s, Date.now());
    throw e;
  }).finally(() => screenInFlight.delete(s));
  screenInFlight.set(s, job);
  return job;
}
// Listed sellers screened one at a time in the background, in the order they
// were listed, so a crawl or a warm start holds one pool job at a time.
const screenQueue = [];
let screenDraining = false;
function queueMppSellerScreen(s) {
  if (!s?.verified || typeof s !== "object") return;
  screenQueue.push(s);
  if (screenDraining) return;
  screenDraining = true;
  void (async () => {
    try {
      while (screenQueue.length) {
        const v = screenQueue.shift();
        if (cache.get(v.origin) !== v) continue;
        try { await screenMppSellerOffThread(v); } catch { /* served without its text; read again on a later listing or read */ }
      }
    } finally { screenDraining = false; }
  })();
}
/** Test-only: resolves once the background screens have drained. */
export async function __testMppScreensDrained() {
  while (screenDraining || screenQueue.length) await new Promise((r) => setTimeout(r, 5));
}
// The screen itself (screenMppSellerText, its helpers and its work budget)
// lives in src/mpp-seller-screen.js, pure, so the listing screen's pool runs it.
export { MPP_LABEL_FIELDS_MAX, MPP_DOCS_FIELDS, MPP_PROVIDER_FIELDS, mppMethodForServe, mppVisiblePath, mppPathForServe, MPP_OFFER_METHODS, MPP_OFFER_INTENTS, MPP_OFFER_CURRENCY_CODES, MPP_SCREEN_WORK_MAX, MPP_SCREEN_READINGS, MPP_SCREEN_ENDPOINTS_MAX, mppSellerScreenWork } from "./mpp-seller-screen.js";

export function mppIndexSnapshot() {
  // Every reader (/api/mpp-index, search, find, the router, llms, the counts)
  // is built from this: a removed origin is dropped before it is read.
  // Every write path already refuses one and a purge drops it at once; this
  // is the backstop, a scan of the listing only (cheap: nothing when the list
  // is empty), dropping the rest of what is held when it finds one.
  for (const o of cache.keys()) if (isRemovedOrigin(o)) { dropRemovedMppOrigins(); break; }
  const all = [...cache.values()];
  const verified = all.filter((v) => v.verified);
  return {
    verifiedSellers: verified.length,
    // Until both discovery sources have answered this process, the stored
    // copy's count stands when it is the larger: after a restart the seeds held
    // are only the verified and submitted origins.
    discoveredTotal: discoveryWhole() ? discoveredSeeds.size : Math.max(discoveredSeeds.size, keptDiscovered),
    sellers: verified,
    discovery: discoveryStatus,
    discoveryMppScan: mppScanStatus,
    discoveryX402Crawl: x402CrawlSeedStatus,
    generatedAt: Date.now(),
  };
}

/** The snapshot as every public reader serves it (mppSellerForServe). */
export function mppIndexServed() {
  const snap = mppIndexSnapshot();
  const turn = { left: MPP_SERVE_INLINE_WORK };
  return { ...snap, sellers: snap.sellers.map((v) => mppSellerForServe(v, turn)) };
}

// Operator heap read (/__operator/heap.json `stores`).
registerMemoryStore("mpp-index.entries", () => cache, { note: "crawled MPP seller entries" });
registerMemoryStore("mpp-index.registry", () => registryByOrigin, { note: "registry rows by origin" });
registerMemoryStore("mpp-index.scan", () => mppScanByOrigin, { note: "MPP scan rows by origin" });
registerMemoryStore("mpp-index.discoveryDocs", () => discoveryDocCache, { note: "discovery documents read" });
registerMemoryStore("mpp-index.docs", () => docs, { note: "state documents held by the MPP index" });
