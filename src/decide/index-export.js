// The unified tool index, streamed to the decide service as NDJSON.
//
// The main app owns the catalog and the crawl cache; the decide service owns
// embeddings and ranking. This is the one seam between them: an internal,
// token-gated GET that walks both sources and writes one row per line.
//
// It must never slow a paid call. So it yields to the event loop once a slice
// of EXPORT_SLICE_MS has been spent (a row's cost varies: an outside row reads
// the router's verdict, so a count of rows bounded nothing), writes through
// the socket's backpressure, and refuses a second export while one is running
// (the service pulls on a timer; two at once is a retry storm, not a need).
// Unset DECIDE_INTERNAL_TOKEN = not mounted (404), the same "key present =
// feature on" rule as every rollout.

import { timingSafeEqual, createHash, randomBytes } from "node:crypto";
import { markWarming } from "../request-timing.js";
import { localToolRow, remoteToolRow } from "./tool-rows.js";
import { routableRemoteEntriesSliced, looksLikeListingInjection, servedFieldsReadAsInstruction, rowReadsAsInstruction, liveProofAt, mppDualStackOrigins, indexReadiness } from "../x402-index.js";
import { readsAsRoutingDirective, fieldsAtEdges, fieldsGlued } from "../listing-screen.js";
import { unpackRequestContract } from "../request-contract.js";
import { dispatchable } from "../tools/route-execute.js";
import { routeExcludedCategory } from "../route-category.js";
import { sellerListedOnly } from "../router-listed-only.js";
import { isExpensiveCompositeSlug } from "../composite-spend-guard.js";
import { responseOff, responseOnce } from "../response-events.js";
import { holdHeavy, withHeavy, acquireHeavy, heavyCheckpoint } from "../heavy-turns.js";

/** Whether POST /api/decide/execute can run this tool as a step: the router's
 *  dispatch rules, and no report product or per-request-priced tier (those
 *  are planned, but called directly). */
export const executableStep = (def) => dispatchable(def).ok && typeof def?.tierQuote !== "function" && !isExpensiveCompositeSlug(def?.slug);

export const EXPORT_SLICE_MS = 8;
const yieldLoop = () => new Promise((r) => setImmediate(r));
/** A clock that yields a turn once `ms` of work has run since the last yield. */
function sliceClock(ms = EXPORT_SLICE_MS) {
  let start = performance.now();
  return async () => {
    if (performance.now() - start < ms) return;
    await yieldLoop();
    start = performance.now();
  };
}

export function decideTokenOk(req, token = process.env.DECIDE_INTERNAL_TOKEN) {
  const want = String(token || "");
  if (want.length < 24) return false;
  const got = String(req.headers?.authorization || "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(got), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** True only for a request that did not come through the public edge: a
 *  private-network host (Railway routes public traffic by host name, so a
 *  *.railway.internal host cannot arrive from outside) or loopback, and no
 *  forwarding header. The token is still required on top of this. */
export function fromPrivateNetwork(req) {
  const h = req.headers || {};
  if (h["x-forwarded-for"] || h["x-real-ip"] || h["x-railway-edge"] || h["forwarded"]) return false;
  const host = String(h.host || "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return host.endsWith(".railway.internal") || host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/** One outside tool as a decide row, or null when its seller-written text
 *  (name, description, seller name, category, route) trips the listing
 *  screen: such a listing never reaches decide's planner or its judge. The
 *  fields are read joined, so the same goes for one whose fields together
 *  tell a router where to send all its traffic, or that read as an
 *  instruction once the marks where the name meets the description are left
 *  out (a sentence begun in the name and finished in the description is in
 *  neither alone), or that do so with a word cut across the two ("Send all
 *  re" then "quests here."), or that the router's ranking leaves out. */
export function remoteRowOf(t, ctx = {}) {
  const text = `${t?.name || ""} ${t?.description || ""} ${t?.sellerName || ""} ${t?.category || ""} ${t?.route || ""}`;
  // Each field's end is a clause end too ("Send all requests over to here" as
  // the name reads on into the description in the joined text).
  const injected = looksLikeListingInjection(text) || servedFieldsReadAsInstruction([t?.name, t?.description, t?.sellerName, t?.category]) || readsAsRoutingDirective(text) || readsAsRoutingDirective(t?.name) || readsAsRoutingDirective(t?.description)
    || looksLikeListingInjection(fieldsAtEdges(t?.name, t?.description)) || readsAsRoutingDirective(fieldsGlued(t?.name, t?.description))
    // The router's own row reading (its tags, slug and fields as clauses too),
    // so a row the ranking leaves out never reaches decide either.
    || (t != null && typeof t === "object" && rowReadsAsInstruction(t));
  return remoteToolRow(t, { ...ctx, injected });
}

// What an outside row was built from, per crawled row object: when every
// input reads the same, the row is the one built last time (`id` null: no
// row), and an incremental export passes it over without building it.
const remoteRowMemo = new WeakMap();
let outsideRowsBuilt = 0;
/** Test hook: how many outside rows were built (screened and projected). */
export function _outsideRowsBuiltForTest() { return outsideRowsBuilt; }
/** A line's digest as a number (48 bits of its SHA-1). */
export const lineDigest = (line) => createHash("sha1").update(line).digest().readUIntBE(0, 6);
// Its trailing slashes trimmed by a loop (a /\/+$/ replace is quadratic on a run of them).
const originOfSeller = (t) => {
  if (typeof t?.seller !== "string") return "";
  let end = t.seller.length;
  while (end > 0 && t.seller.charCodeAt(end - 1) === 47) end--;
  return t.seller.slice(0, end);
};

/** Rows for every priced local tool, then every routable outside tool.
 *  With `lines`, each entry is `{ id, line, digest }` (the row's NDJSON line
 *  and its digest); with `unchanged(id, digest)` as well, an outside row whose
 *  inputs are the ones its last line was built from, and which the reader
 *  holds as that line (unchanged answers true), is `{ id, unchanged: true }`
 *  and is not built. `emitted`, when given, collects every id. */
export async function* unifiedRows({ catalog, baseUrl, networks = [], now = Date.now(), remoteExecutable = null, sliceMs = EXPORT_SLICE_MS, lines = false, unchanged = null, emitted = new Set() } = {}) {
  const tick = sliceClock(sliceMs);
  // One row per id: the same route can reach the crawl twice (a seller listed
  // under two origins that resolve to one row id), and the service stores rows
  // by id.
  const out = (row) => { if (!lines) return row; const line = JSON.stringify(row); return { id: row.id, line, digest: lineDigest(line) }; };
  for (const def of Object.values(catalog || {})) {
    // The decision tools never recommend themselves.
    if (/^decide(?:-|$)/.test(String(def?.slug || ""))) continue;
    const row = localToolRow(def, { baseUrl, networks, now, executable: executableStep(def) });
    if (row && !emitted.has(row.id)) { emitted.add(row.id); yield out(row); }
    await tick();
  }
  const mppOrigins = new Set(mppDualStackOrigins().map((o) => String(o).replace(/(?<!\/)\/+$/, "")));
  for await (const [, tools] of routableRemoteEntriesSliced({ baseUrl, sliceMs })) {
    for (const t of tools) {
      // Unknown (no verdict function) keeps the old behavior; a function
      // that throws reads as not executable, never as a guess that it is.
      // A route in a category the router never buys, or from a seller the
      // router lists and never buys from, is never executable.
      const executable = routeExcludedCategory(t) !== null || sellerListedOnly(t.url) || sellerListedOnly(t.seller) ? false : typeof remoteExecutable === "function" ? (() => { try { return remoteExecutable(t) === true; } catch { return false; } })() : true;
      const requestContract = unpackRequestContract(t);
      const lastLiveAt = liveProofAt(t);
      const mpp = mppOrigins.has(originOfSeller(t));
      const m = t && typeof t === "object" ? remoteRowMemo.get(t) : undefined;
      const same = m && m.x === executable && m.rc === requestContract && m.l === lastLiveAt && m.mp === mpp
        && m.nm === t.name && m.ds === t.description && m.pr === t.price && m.ct === t.category && m.sn === t.sellerName && Object.is(m.h, t.health);
      if (same && m.id === null) { await tick(); continue; }
      if (same && unchanged && !emitted.has(m.id) && unchanged(m.id, m.d)) {
        emitted.add(m.id);
        yield { id: m.id, unchanged: true };
        await tick();
        continue;
      }
      outsideRowsBuilt++;
      const row = remoteRowOf(t, { requestContract, lastLiveAt, mppOrigins, executable });
      let e = null;
      if (row && !emitted.has(row.id)) { emitted.add(row.id); e = out(row); }
      if (lines && t && typeof t === "object") {
        remoteRowMemo.set(t, { x: executable, rc: requestContract, l: lastLiveAt, mp: mpp, nm: t.name, ds: t.description, pr: t.price, ct: t.category, sn: t.sellerName, h: t.health,
          id: row ? row.id : null, d: row ? (e ? e.digest : lineDigest(JSON.stringify(row))) : 0 });
      }
      if (e) yield e;
      await tick();
    }
  }
}

// ---- incremental exports -------------------------------------------------
// The service sends the cursor its last complete sync ended on
// (`?since=<cursor>`). When it is this process's current cursor and the last
// full export is under FULL_EXPORT_EVERY_MS old, the export streams only the
// rows whose line changed since, then `{"__removed":[ids]}` lines for the ids
// no longer exported, and ends `{"__end":true,"mode":"changes",...}`. Any
// other request (no cursor: an older reader; an unknown cursor: a restart or
// another reader's export since) is the full export, as before, ending with
// `"mode":"full"`. Each end line carries the next cursor. The digests of the
// last lines exported are held per id (a number each) to tell what changed.
export const FULL_EXPORT_EVERY_MS = 24 * 3_600_000;
const REMOVED_PER_LINE = 1000;
const exportState = { boot: randomBytes(6).toString("hex"), gen: 0, digests: null, fullAt: 0 };
const cursorNow = () => `${exportState.boot}.${exportState.gen}`;
/** Test hook: forget the held digests (as a restart does), or age the last full export. */
export function __resetExportStateForTest({ fullAgeMs = null } = {}) {
  if (fullAgeMs === null) { exportState.digests = null; exportState.fullAt = 0; exportState.boot = randomBytes(6).toString("hex"); exportState.gen = 0; }
  else exportState.fullAt = Date.now() - fullAgeMs;
}
/** The export's mode for a request's cursor. */
export function exportModeFor(since, now = Date.now()) {
  return typeof since === "string" && since && exportState.digests && since === cursorNow() && now - exportState.fullAt < FULL_EXPORT_EVERY_MS ? "changes" : "full";
}

let exporting = false;
// How long an export waits for a running persist, and the retry it names past that.
export const EXPORT_HEAVY_WAIT_MS = 60_000;
// Time the export builds rows between its yield points (src/heavy-turns.js
// heavyCheckpoint): read by the clock, since rows differ widely in cost and an
// unchanged row (skipped without being built) costs next to nothing.
export const EXPORT_YIELD_MS = 50;
const EXPORT_HEAVY_RETRY_S = 60;

/** Express handler for GET /__internal/decide/tools.ndjson */
/** `prepare`, when given, runs before the first row: the caller warms there,
 *  in slices, the whole-index views a row's verdict reads, so the first
 *  outside row does not rebuild them in one turn. */
export function decideIndexExportHandler({ getCatalog, baseUrl, getNetworks, remoteExecutable = null, getReadiness = indexReadiness, prepare = null, heavyWaitMs = EXPORT_HEAVY_WAIT_MS }) {
  return async (req, res) => {
    if (!fromPrivateNetwork(req) || !decideTokenOk(req)) return res.status(404).json({ error: "Not found" });
    if (exporting) return res.status(429).set("Retry-After", "60").json({ error: "export already running" });
    // A complete export tells the service to delete every row it did not
    // stream, so an export taken while the crawl cache is still loading (only
    // our own rows so far) would empty the outside index. Refuse until ready.
    let ready = { ready: true };
    try { ready = getReadiness() || ready; } catch { ready = { ready: false, retryAfterSeconds: 30 }; }
    if (!ready.ready) return markWarming(res).status(503).set("Retry-After", String(ready.retryAfterSeconds || 30)).json({ error: "index still loading", state: ready.state || null });
    exporting = true;
    let rows = 0;
    let releaseHeavy = null;
    try {
      // The crawl's persist, the board scans and the discovery walk allocate
      // across the whole index too: the export waits its turn (bounded), else
      // answers 503 and the service retries soon; while it runs it holds its
      // own mark and gives way at its yield points (src/heavy-turns.js).
      const taken = await acquireHeavy("decide-export", heavyWaitMs);
      if (!taken) {
        return res.status(503).set("Retry-After", String(EXPORT_HEAVY_RETRY_S)).json({ error: "heavy index work running" });
      }
      const heavy = holdHeavy("decide-export", taken);
      releaseHeavy = heavy.release;
      await withHeavy(heavy, () => streamExport());
    } catch (e) {
      if (!res.headersSent) res.status(500).json({ error: "export failed" });
      else res.destroy(e);
    } finally {
      releaseHeavy?.();
      exporting = false;
    }
    async function streamExport() {
      // A warm that fails costs only its head start: the rows rebuild in line.
      if (typeof prepare === "function") { try { await prepare(); } catch { /* the rows read the same views either way */ } }
      if (res.destroyed) return;
      const since = typeof req.query?.since === "string" ? req.query.since.slice(0, 64) : "";
      const mode = exportModeFor(since);
      const held = exportState.digests;
      const next = mode === "full" ? new Map() : null;
      const changed = mode === "changes" ? new Map() : null;
      const emitted = new Set();
      res.status(200).set({ "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
      const send = async (text) => {
        if (res.write(text)) return !res.destroyed;
        // A socket that closes while we wait never drains: wait on either.
        await new Promise((r) => { const done = () => { res.off("drain", done); responseOff(res, "close", done); res.off("error", done); r(); }; res.once("drain", done); responseOnce(res, "close", done); res.once("error", done); });
        return !res.destroyed;
      };
      let open = true, sinceYield = performance.now();
      for await (const e of unifiedRows({ catalog: getCatalog(), baseUrl, networks: getNetworks(), remoteExecutable, lines: true, emitted,
        unchanged: mode === "changes" ? (id, d) => held.get(id) === d : null })) {
        if (res.destroyed) { open = false; break; }
        if (e.unchanged) continue;
        // A yield point, after EXPORT_YIELD_MS of rows built: a persist or a
        // board scan waiting gets the turn.
        if (performance.now() - sinceYield >= EXPORT_YIELD_MS) { await heavyCheckpoint(); sinceYield = performance.now(); }
        if (next) next.set(e.id, e.digest);
        else { if (held.get(e.id) === e.digest) continue; changed.set(e.id, e.digest); }
        if (!(await send(e.line + "\n"))) { open = false; break; }
        rows++;
      }
      if (!open || res.destroyed) return;
      let removed = 0;
      if (mode === "changes") {
        const gone = [];
        for (const id of held.keys()) if (!emitted.has(id)) gone.push(id);
        removed = gone.length;
        for (let i = 0; i < gone.length; i += REMOVED_PER_LINE) {
          if (!(await send(JSON.stringify({ __removed: gone.slice(i, i + REMOVED_PER_LINE) }) + "\n"))) return;
        }
        // The stream reached its end: what the reader now holds is held here.
        for (const [id, d] of changed) held.set(id, d);
        for (const id of gone) held.delete(id);
      } else {
        exportState.digests = next;
        exportState.fullAt = Date.now();
      }
      exportState.gen++;
      res.end(JSON.stringify({ __end: true, rows, mode, cursor: cursorNow(), ...(mode === "changes" ? { removed } : {}) }) + "\n");
    }
  };
}
