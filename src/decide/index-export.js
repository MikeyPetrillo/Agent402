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

import { timingSafeEqual } from "node:crypto";
import { markWarming } from "../request-timing.js";
import { localToolRow, remoteToolRow } from "./tool-rows.js";
import { routableRemoteEntriesSliced, looksLikeListingInjection, servedFieldsReadAsInstruction, liveProofAt, mppDualStackOrigins, indexReadiness } from "../x402-index.js";
import { readsAsRoutingDirective, fieldsAtEdges, fieldsGlued } from "../listing-screen.js";
import { unpackRequestContract } from "../request-contract.js";
import { dispatchable } from "../tools/route-execute.js";
import { routeExcludedCategory } from "../route-category.js";
import { sellerListedOnly } from "../router-listed-only.js";
import { EXPENSIVE_COMPOSITE_SLUGS } from "../composite-spend-guard.js";
import { responseOff, responseOnce } from "../response-events.js";

/** Whether POST /api/decide/execute can run this tool as a step: the router's
 *  dispatch rules, and no report product or per-request-priced tier (those
 *  are planned, but called directly). */
export const executableStep = (def) => dispatchable(def).ok && typeof def?.tierQuote !== "function" && !EXPENSIVE_COMPOSITE_SLUGS.has(def?.slug);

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
 *  re" then "quests here."). */
export function remoteRowOf(t, ctx = {}) {
  const text = `${t?.name || ""} ${t?.description || ""} ${t?.sellerName || ""} ${t?.category || ""} ${t?.route || ""}`;
  // Each field's end is a clause end too ("Send all requests over to here" as
  // the name reads on into the description in the joined text).
  const injected = looksLikeListingInjection(text) || servedFieldsReadAsInstruction([t?.name, t?.description, t?.sellerName, t?.category]) || readsAsRoutingDirective(text) || readsAsRoutingDirective(t?.name) || readsAsRoutingDirective(t?.description)
    || looksLikeListingInjection(fieldsAtEdges(t?.name, t?.description)) || readsAsRoutingDirective(fieldsGlued(t?.name, t?.description));
  return remoteToolRow(t, { ...ctx, injected });
}

/** Rows for every priced local tool, then every routable outside tool. */
export async function* unifiedRows({ catalog, baseUrl, networks = [], now = Date.now(), remoteExecutable = null, sliceMs = EXPORT_SLICE_MS } = {}) {
  const tick = sliceClock(sliceMs);
  // One row per id: the same route can reach the crawl twice (a seller listed
  // under two origins that resolve to one row id), and the service stores rows
  // by id.
  const emitted = new Set();
  for (const def of Object.values(catalog || {})) {
    // The decision tools never recommend themselves.
    if (/^decide(?:-|$)/.test(String(def?.slug || ""))) continue;
    const row = localToolRow(def, { baseUrl, networks, now, executable: executableStep(def) });
    if (row && !emitted.has(row.id)) { emitted.add(row.id); yield row; }
    await tick();
  }
  const mppOrigins = new Set(mppDualStackOrigins().map((o) => String(o).replace(/(?<!\/)\/+$/, "")));
  for await (const [, tools] of routableRemoteEntriesSliced({ baseUrl, sliceMs })) {
    for (const t of tools) {
      const row = remoteRowOf(t, {
        requestContract: unpackRequestContract(t),
        lastLiveAt: liveProofAt(t),
        mppOrigins,
        // Unknown (no verdict function) keeps the old behavior; a function
        // that throws reads as not executable, never as a guess that it is.
        // A route in a category the router never buys, or from a seller the
        // router lists and never buys from, is never executable.
        executable: routeExcludedCategory(t) !== null || sellerListedOnly(t.url) || sellerListedOnly(t.seller) ? false : typeof remoteExecutable === "function" ? (() => { try { return remoteExecutable(t) === true; } catch { return false; } })() : true,
      });
      if (row && !emitted.has(row.id)) { emitted.add(row.id); yield row; }
      await tick();
    }
  }
}

let exporting = false;

/** Express handler for GET /__internal/decide/tools.ndjson */
/** `prepare`, when given, runs before the first row: the caller warms there,
 *  in slices, the whole-index views a row's verdict reads, so the first
 *  outside row does not rebuild them in one turn. */
export function decideIndexExportHandler({ getCatalog, baseUrl, getNetworks, remoteExecutable = null, getReadiness = indexReadiness, prepare = null }) {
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
    try {
      // A warm that fails costs only its head start: the rows rebuild in line.
      if (typeof prepare === "function") { try { await prepare(); } catch { /* the rows read the same views either way */ } }
      if (res.destroyed) return;
      res.status(200).set({ "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
      for await (const row of unifiedRows({ catalog: getCatalog(), baseUrl, networks: getNetworks(), remoteExecutable })) {
        if (res.destroyed) break;
        if (!res.write(JSON.stringify(row) + "\n")) {
          // A socket that closes while we wait never drains: wait on either.
          await new Promise((r) => { const done = () => { res.off("drain", done); responseOff(res, "close", done); res.off("error", done); r(); }; res.once("drain", done); responseOnce(res, "close", done); res.once("error", done); });
          if (res.destroyed) break;
        }
        rows++;
      }
      res.end(JSON.stringify({ __end: true, rows }) + "\n");
    } catch (e) {
      if (!res.headersSent) res.status(500).json({ error: "export failed" });
      else res.destroy(e);
    } finally {
      exporting = false;
    }
  };
}
