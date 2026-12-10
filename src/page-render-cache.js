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
//     PAGE_RENDER_MAX_BYTES of text, counted as the bytes the engine holds (one
//     per character for a Latin-1 text, two otherwise);
//   - a full cache never drops a page that was served from it to keep another:
//     a crawl that reads every page once in turn fills the bound once and the
//     pages past it are rendered for their reader and not kept, so the pages it
//     holds are served on the crawl's next pass and nothing is kept only to be
//     dropped. A page read a second time inside the window while the cache is
//     full may take the place of a page never served from it, the least
//     recently used first; a page read once is only noted (its key and time,
//     PAGE_RENDER_MAX_NOTED keys at most).
// scripts/test-page-render-cache.js.

export const PAGE_RENDER_TTL_MS = 60_000;
export const PAGE_RENDER_MAX_ENTRIES = 2000;
export const PAGE_RENDER_MAX_BYTES = 32 * 1024 * 1024;
export const PAGE_RENDER_MAX_NOTED = 8000;
const BUILD = (process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || "").slice(0, 12) || `boot-${Date.now().toString(36)}`;

/** True when this request may be answered from, and stored in, the cache. */
export function cacheableRequest(req) {
  const h = req?.headers || {};
  if (h.cookie !== undefined || h.authorization !== undefined || h["x-operator-token"] !== undefined) return false;
  const url = String(req?.originalUrl ?? req?.url ?? "");
  return !url.includes("?");
}

// The bytes the engine holds for a text: one per character when every
// character is Latin-1, two otherwise.
export function textBytes(text) {
  return /[^\u0000-ÿ]/.test(text) ? text.length * 2 : text.length;
}

export function createPageRenderCache({ ttlMs = PAGE_RENDER_TTL_MS, maxEntries = PAGE_RENDER_MAX_ENTRIES, maxBytes = PAGE_RENDER_MAX_BYTES, maxNoted = PAGE_RENDER_MAX_NOTED, build = BUILD, now = () => Date.now() } = {}) {
  const entries = new Map(); // key -> { at, text, bytes, served }, least recently used first
  const noted = new Map(); // key -> time of a read not kept, oldest first
  let bytes = 0;
  const counts = { hits: 0, misses: 0, bypassed: 0, notKept: 0 };
  const drop = (key) => { const e = entries.get(key); if (e) { bytes -= e.bytes; entries.delete(key); } };
  const fits = (size) => entries.size < maxEntries && bytes + size <= maxBytes;
  const dropExpired = (t) => { for (const [k, e] of entries) if (t - e.at >= ttlMs) drop(k); };
  // Room for `size` by dropping pages never served from the cache, least
  // recently used first; false (nothing dropped) when they cannot make it.
  function roomFromCold(size) {
    let freeBytes = maxBytes - bytes, freeEntries = maxEntries - entries.size;
    const cold = [];
    for (const [k, e] of entries) {
      if (freeBytes >= size && freeEntries >= 1) break;
      if (e.served) continue;
      cold.push(k); freeBytes += e.bytes; freeEntries++;
    }
    if (freeBytes < size || freeEntries < 1) return false;
    for (const k of cold) drop(k);
    return true;
  }
  function note(key, t) {
    noted.delete(key);
    noted.set(key, t);
    while (noted.size > maxNoted) noted.delete(noted.keys().next().value);
  }
  /**
   * The page's text for `type` ("html" or "markdown") at `path`: from the
   * cache when fresh and the request may read it, else `render()` (a string,
   * or null/undefined for no page), kept when the request may store it and
   * the bound allows it.
   */
  function rendered(req, type, path, render) {
    if (!cacheableRequest(req)) { counts.bypassed++; return render(); }
    const key = `${build}|${type}|${path}`;
    const hit = entries.get(key);
    const t = now();
    if (hit && t - hit.at < ttlMs) {
      counts.hits++;
      hit.served = true;
      entries.delete(key); entries.set(key, hit); // most recently used last
      return hit.text;
    }
    if (hit) drop(key);
    counts.misses++;
    const text = render();
    if (typeof text !== "string") return text;
    const size = textBytes(text);
    if (size > maxBytes) return text;
    if (!fits(size)) dropExpired(t);
    let keep = fits(size);
    if (!keep) {
      const seen = noted.get(key);
      keep = seen !== undefined && t - seen < ttlMs && roomFromCold(size);
    }
    if (!keep) { counts.notKept++; note(key, t); return text; }
    noted.delete(key);
    entries.set(key, { at: t, text, bytes: size, served: false });
    bytes += size;
    return text;
  }
  return { rendered, stats: () => ({ entries: entries.size, bytes, noted: noted.size, ...counts }), clear: () => { entries.clear(); noted.clear(); bytes = 0; } };
}

/** The process's one cache. */
export const pageRenderCache = createPageRenderCache();
