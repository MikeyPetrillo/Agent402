// The site's own pages, kept for when the load gate would refuse them.
//
// The load gate (src/load-shed.js, wired in server.js) answers free work 503
// while the event loop is saturated, so the thread stays free for paid calls.
// Just after a start the index is warming, and pages that render in a few
// milliseconds would be refused too. Sending a kept page costs the thread less
// than rendering it, so while the loop is saturated a visitor gets the copy.
//
// The server reads each page itself over the loopback, one at a time with a
// pause between, from the moment it listens (before the deploy healthcheck
// moves traffic to it), then again every REFRESH_MS. Only an answer to such a
// read is kept, never a visitor's: a copy therefore carries no ad placed for
// one reader and nothing drawn from a visitor's request. A thin page (its
// route called markThin, or its max-age is SHORT_MAX_AGE_S or less: a section
// still being read) is kept, as it is better than a refusal, and read again
// within RETRY_MS, on a saturated loop too, until it is whole. A page answered no-store, or with anything but
// a 200 of HTML, is not kept, and its last good copy stays.
//
// `stateOf()` names what a page may show that must not outlive its moment (the
// running ads): a copy is sent only while the answer is the one it was read
// under, so an ad that started, ended, was paused or changed its words is never
// contradicted by a copy, and the pages are read again within RETRY_MS.
import { request } from "node:http";
import { createDiscoverySnapshots } from "./discovery-snapshots.js";
import { isMcpLoopback, mcpLoopbackHeaders } from "./mcp-loopback.js";
import { requestHostName } from "./host-redirects.js";

export const KEPT_PAGE_REFRESH_MS = 10 * 60_000;
export const KEPT_PAGE_RETRY_MS = 60_000;
export const KEPT_PAGE_MAX_AGE_MS = 3600_000;
const SHORT_MAX_AGE_S = 30;
const GAP_MS = 50;
const READ_TIMEOUT_MS = 30_000;
const PAGE_MAX_BYTES = 2 * 1024 * 1024;
export const PAGE_HEADERS = ["content-type", "cache-control", "etag", "last-modified", "link", "vary", "x-robots-tag", "cdn-cache-control", "content-security-policy", "content-language"];

const thinAnswers = new WeakSet();
/** Say that this answer went out without a section it will have soon. */
export function markThin(res) { thinAnswers.add(res); }

/** The page paths of a sitemap document on this site: no API or manifest address, and none in `except`. */
export function pathsOfSitemap(xml, baseUrl, except = new Set()) {
  const out = [];
  for (const [, loc] of String(xml || "").matchAll(/<loc>([^<]+)<\/loc>/g)) {
    if (!loc.startsWith(baseUrl)) continue;
    const path = loc.slice(baseUrl.length) || "/";
    if (path.startsWith("/") && !/[?&#]/.test(path) && !/^\/(api|\.well-known)\//.test(path) && !except.has(path)) out.push(path);
  }
  return [...new Set(out)];
}

/** Whether the visitor would take the HTML page (an agent asking for markdown or JSON is not sent it). */
function takesHtml(req) {
  try { return req.accepts(["text/html", "text/markdown", "application/json"]) === "text/html"; } catch { return false; }
}

/** `host`: the canonical host name; a request sent to any other goes to its route, which redirects it. */
export function createKeptPages({ host, stateOf = () => "", now = Date.now } = {}) {
  const paths = new Set();
  const store = createDiscoverySnapshots({ paths, now, maxAgeMs: KEPT_PAGE_MAX_AGE_MS, maxBytes: PAGE_MAX_BYTES, keepHeaders: PAGE_HEADERS });
  const copies = new Map(); // path -> { cacheControl, state, thin }: what the kept copy was read under
  const stateAtStart = new WeakMap(); // answer -> the state as its render began
  /** The state now, or null (which matches no copy) when it cannot be read. */
  const stateNow = () => { try { return String(stateOf()); } catch { return null; } };
  const current = (path) => { const c = copies.get(path), s = stateNow(); return c && s !== null && c.state === s ? c : null; };
  let timer = null, stopped = false;

  /** Express middleware, after the compressor: keeps the answer to our own read. */
  function capture(req, res, next) {
    if (!paths.has(req.path) || !isMcpLoopback(req)) return next();
    stateAtStart.set(res, stateNow());
    return store.capture(req, res, next);
  }
  const worthKeeping = (res) => /^text\/html/i.test(String(res.getHeader("content-type") || "")) && !/no-store/i.test(String(res.getHeader("cache-control") || ""));
  store.keepOnly((path, res) => {
    const state = stateNow();
    if (!worthKeeping(res) || state === null || stateAtStart.get(res) !== state) return false;
    const cacheControl = String(res.getHeader("cache-control") || ""), maxAge = /max-age=(\d+)/.exec(cacheControl);
    copies.set(path, { cacheControl, state, thin: thinAnswers.has(res) || (maxAge !== null && Number(maxAge[1]) <= SHORT_MAX_AGE_S) });
    return true;
  });

  /** Answer from the copy; false when there is none for this request. With
   *  `sharedOnly`, a copy the page marked private (one an ad may ride on) is
   *  left to its route. Our own read always goes to the route. */
  function serve(req, res, { sharedOnly = false } = {}) {
    if (!paths.has(req.path) || isMcpLoopback(req) || !takesHtml(req)) return false;
    if (requestHostName(req) !== host) return false;
    const copy = current(req.path);
    if (!copy || (sharedOnly && !/^public\b/i.test(copy.cacheControl))) return false;
    return store.serve(req, res);
  }

  /** The page has a copy that may be sent and is whole. */
  const settled = (path) => current(path)?.thin === false;
  /** Read one page; resolves true when it was answered. */
  function read(port, path) {
    return new Promise((resolve) => {
      const req = request({ host: "127.0.0.1", port, path, agent: false, timeout: READ_TIMEOUT_MS, headers: { ...mcpLoopbackHeaders(), Accept: "text/html", "User-Agent": "agent402-status-probe (kept pages)" } }, (res) => {
        res.resume();
        res.on("error", () => resolve(false));
        res.on("end", () => resolve(res.statusCode === 200));
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(false));
      req.end();
    });
  }

  /** Read every page now, then keep reading them; one in `later` is first read
   *  with the first refresh, once the boot's own work is done. `busy()` true
   *  skips a page that already has a whole copy: a saturated loop is not given
   *  more to render. */
  function start({ port, list, later = [], busy = () => false, refreshMs = KEPT_PAGE_REFRESH_MS, retryMs = KEPT_PAGE_RETRY_MS, gapMs = GAP_MS }) {
    for (const p of [...list, ...later]) paths.add(p);
    const wait = (ms) => new Promise((r) => { timer = setTimeout(r, ms); timer.unref?.(); });
    const round = async (some) => {
      const again = [];
      for (const path of some) {
        if (stopped) return again;
        if (busy() && settled(path)) { again.push(path); continue; }
        if (!(await read(port(), path)) || !settled(path)) again.push(path);
        await wait(gapMs);
      }
      return again;
    };
    return (async () => {
      let again = await round(list);
      const first = copies.size;
      void (async () => {
        for (let sinceFull = 0; !stopped;) {
          await wait(retryMs);
          sinceFull += retryMs;
          const full = sinceFull >= refreshMs;
          if (full) sinceFull = 0;
          const outdated = [...copies.keys()].filter((p) => !current(p));
          again = await round(full ? [...list, ...later] : [...new Set([...again, ...outdated])]);
        }
      })().catch(() => {});
      return first;
    })();
  }
  function stop() { stopped = true; if (timer) clearTimeout(timer); }
  return { capture, serve, start, stop, status: store.status };
}
