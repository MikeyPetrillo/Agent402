// The rendered pages that answer HTML or markdown by Accept (the tool,
// category, catalog, guide and doc pages; src/markdown-negotiation.js). Their
// HTML is sent `CDN-Cache-Control: no-store`, so the CDN no longer answers a
// burst of crawler reads of them and every read reaches this server. Each
// page's rendered text is kept here in memory for a short time, so a burst
// renders a page once:
//
//   - the key is the build, the negotiated type (html or markdown) and the
//     path: a deploy is a new build (and a new process), so nothing rendered
//     by an earlier build is ever served;
//   - an entry is fresh for PAGE_RENDER_TTL_MS (60 s), then rendered again;
//   - a request that carries a query string, a cookie, an Authorization header
//     or an operator token is never served from here and never stored: a page
//     that reads its query (the catalog's pay and phone choices) or a
//     signed-in or operator view is rendered for that request alone;
//   - a render that answers nothing (an unknown page) is not kept;
//   - memory is bounded: at most PAGE_RENDER_MAX_ENTRIES entries and
//     PAGE_RENDER_MAX_BYTES of text, the least recently used dropped first.
// scripts/test-page-render-cache.js.

export const PAGE_RENDER_TTL_MS = 60_000;
export const PAGE_RENDER_MAX_ENTRIES = 2000;
export const PAGE_RENDER_MAX_BYTES = 32 * 1024 * 1024;
const BUILD = (process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || "").slice(0, 12) || `boot-${Date.now().toString(36)}`;

/** True when this request may be answered from, and stored in, the cache. */
export function cacheableRequest(req) {
  const h = req?.headers || {};
  if (h.cookie !== undefined || h.authorization !== undefined || h["x-operator-token"] !== undefined) return false;
  const url = String(req?.originalUrl ?? req?.url ?? "");
  return !url.includes("?");
}

export function createPageRenderCache({ ttlMs = PAGE_RENDER_TTL_MS, maxEntries = PAGE_RENDER_MAX_ENTRIES, maxBytes = PAGE_RENDER_MAX_BYTES, build = BUILD, now = () => Date.now() } = {}) {
  const entries = new Map(); // key -> { at, text, bytes }
  let bytes = 0;
  const counts = { hits: 0, misses: 0, bypassed: 0 };
  const drop = (key) => { const e = entries.get(key); if (e) { bytes -= e.bytes; entries.delete(key); } };
  /**
   * The page's text for `type` ("html" or "markdown") at `path`: from the
   * cache when fresh and the request may read it, else `render()` (a string,
   * or null/undefined for no page), kept when the request may store it.
   */
  function rendered(req, type, path, render) {
    if (!cacheableRequest(req)) { counts.bypassed++; return render(); }
    const key = `${build}|${type}|${path}`;
    const hit = entries.get(key);
    const t = now();
    if (hit && t - hit.at < ttlMs) {
      counts.hits++;
      entries.delete(key); entries.set(key, hit); // most recently used last
      return hit.text;
    }
    if (hit) drop(key);
    counts.misses++;
    const text = render();
    if (typeof text !== "string") return text;
    const size = text.length * 2;
    if (size > maxBytes) return text;
    entries.set(key, { at: t, text, bytes: size });
    bytes += size;
    for (const k of entries.keys()) {
      if (entries.size <= maxEntries && bytes <= maxBytes) break;
      drop(k);
    }
    return text;
  }
  return { rendered, stats: () => ({ entries: entries.size, bytes, ...counts }), clear: () => { entries.clear(); bytes = 0; } };
}

/** The process's one cache. */
export const pageRenderCache = createPageRenderCache();
