const bad = (message, statusCode, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });

// Polite reads (page-images' `polite: true`, and the skill packs built on it).
// A caller reading many pages of one site asks for `polite: true`: its reads
// of one host start POLITE.gapMs apart (a read that would wait past
// POLITE.maxWaitMs is answered 429 at once, nothing sent), and once a host
// has said it refuses this server as a whole (a 429 or a Retry-After),
// polite reads of it stop: each is answered at once with that status, nothing
// sent, until its Retry-After or POLITE.stopMs has passed. A bot check met on
// a polite read stops polite reads of that one page (its full address:
// origin, path and query) for POLITE.stopMs, never the host or the same path
// with another query: any caller picks the page, and a contact form's
// captcha widget or a title that echoes a query reads as one. A 401 or
// 403 on one path is that path's answer and stops nothing.
// robots.txt is read before every read, polite or not. Kept in this process,
// per host, at most POLITE.maxHosts (the oldest leaves first).
export const POLITE = Object.freeze({ gapMs: 5_000, maxWaitMs: 10_000, stopMs: 15 * 60_000, maxHosts: 2_000 });
const politeHosts = new Map(); // host -> { nextAt, stopUntil, pageStatus, upstreamStatus }
const politePages = new Map(); // origin + path + query -> { stopUntil, pageStatus }, at most POLITE.maxHosts
export const pageOfUrl = (u) => { try { const x = new URL(u); return `${x.origin.toLowerCase()}${x.pathname}${x.search}`; } catch { return ""; } };
let politeNow = () => Date.now();
export const hostOfUrl = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } };
function politeEntry(host) {
  let e = politeHosts.get(host);
  if (e) { politeHosts.delete(host); politeHosts.set(host, e); return e; }
  while (politeHosts.size >= POLITE.maxHosts) politeHosts.delete(politeHosts.keys().next().value);
  e = { nextAt: 0, stopUntil: 0, pageStatus: null, upstreamStatus: null };
  politeHosts.set(host, e);
  return e;
}
/** A host refused a read: polite reads of it stop for a while, only on a
 *  host-wide signal (a 429 or a Retry-After). A bot check met on a polite
 *  read stops polite reads of the pages it was met on (`urls`) only. */
export function noteRefusal(hosts, pageStatus, upstreamStatus, retryAfter, { challenge = false, polite = false, urls = [] } = {}) {
  if (pageStatus !== "blocked" && pageStatus !== "rate_limited") return;
  if (!(Number(upstreamStatus) === 429 || retryAfter != null)) {
    if (challenge !== true || polite !== true) return;
    const until = politeNow() + POLITE.stopMs;
    for (const k of new Set(urls.map(pageOfUrl).filter(Boolean))) {
      politePages.delete(k);
      while (politePages.size >= POLITE.maxHosts) politePages.delete(politePages.keys().next().value);
      politePages.set(k, { stopUntil: until, pageStatus });
    }
    return;
  }
  const until = politeNow() + (retryAfter != null ? retryAfter * 1000 : POLITE.stopMs);
  for (const h of new Set(hosts.filter(Boolean))) Object.assign(politeEntry(h), { stopUntil: until, pageStatus, upstreamStatus });
}
/** Wait for this host's turn, or answer now (nothing sent). */
async function politeTurn(host, signal, page = "") {
  const now = politeNow();
  const p = page ? politePages.get(page) : null;
  if (p && p.stopUntil <= now) politePages.delete(page);
  else if (p) {
    const retryAfter = Math.ceil((p.stopUntil - now) / 1000);
    throw bad(`Polite mode: this page answered a bot check on an earlier read, so no request is sent to it for ${retryAfter} more second(s); other pages of ${host} are read as usual`, 422,
      { pageStatus: p.pageStatus, attribution: "upstream", hint: "polite-stop", retryAfter });
  }
  const e = politeEntry(host);
  if (e.stopUntil > now) {
    const retryAfter = Math.ceil((e.stopUntil - now) / 1000);
    throw bad(`Polite mode: ${host} refused an earlier read (${e.upstreamStatus ? `HTTP ${e.upstreamStatus}` : "a Retry-After"}), so no request is sent to it for ${retryAfter} more second(s)`, 422,
      { pageStatus: e.pageStatus, attribution: "upstream", hint: "polite-stop", retryAfter, ...(e.upstreamStatus ? { upstreamStatus: e.upstreamStatus } : {}) });
  }
  const wait = Math.max(0, e.nextAt - now);
  if (wait > POLITE.maxWaitMs) throw bad(`Polite mode: reads of ${host} are spaced ${POLITE.gapMs / 1000} seconds apart and its next turn is ${Math.ceil(wait / 1000)} seconds away, so nothing was sent`, 429, { hint: "polite-wait", retryAfter: Math.ceil(wait / 1000) });
  e.nextAt = Math.max(now, e.nextAt) + POLITE.gapMs;
  if (!wait) return;
  await new Promise((resolve, reject) => {
    const t = setTimeout(done, wait);
    function done() { signal?.removeEventListener?.("abort", stop); resolve(); }
    function stop() { clearTimeout(t); reject(bad("The caller left before the read started", 499)); }
    if (signal?.aborted) return stop();
    signal?.addEventListener?.("abort", stop, { once: true });
  });
}
/** A polite caller's turn at a URL's host (a pack's second read of the same page waits it too). */
export const politeTurnFor = (url, signal) => politeTurn(hostOfUrl(url), signal, pageOfUrl(url));

export const __test = {
  setNow(fn) { politeNow = typeof fn === "function" ? fn : () => Date.now(); },
  clear() { politeHosts.clear(); politePages.clear(); },
  page: (url) => politePages.get(pageOfUrl(url)) || null,
  host: (host) => politeHosts.get(host) || null,
};
