const bad = (message, statusCode, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });

// Polite reads (page-images' `polite: true`, and the skill packs built on it).
// A caller reading many pages of one site asks for `polite: true`: its reads
// of one host start POLITE.gapMs apart (a read that would wait past
// POLITE.maxWaitMs is answered 429 at once, nothing sent), and once a host
// has said it refuses this server as a whole (a 429, a Retry-After, or a bot
// check on a polite read), polite reads of it stop: each is answered at once
// with that status, nothing sent, until its Retry-After or POLITE.stopMs has
// passed. A 401 or 403 on one path is that path's answer, never the host's:
// any caller can ask for a closed path, so it stops nobody else's reads.
// robots.txt is read before every read, polite or not. Kept in this process,
// per host, at most POLITE.maxHosts (the oldest leaves first).
export const POLITE = Object.freeze({ gapMs: 5_000, maxWaitMs: 10_000, stopMs: 15 * 60_000, maxHosts: 2_000 });
const politeHosts = new Map(); // host -> { nextAt, stopUntil, pageStatus, upstreamStatus }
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
 *  host-wide signal (a 429, a Retry-After, or a bot check met on a polite
 *  read). */
export function noteRefusal(hosts, pageStatus, upstreamStatus, retryAfter, { challenge = false, polite = false } = {}) {
  if (pageStatus !== "blocked" && pageStatus !== "rate_limited") return;
  if (!(Number(upstreamStatus) === 429 || retryAfter != null || (challenge === true && polite === true))) return;
  const until = politeNow() + (retryAfter != null ? retryAfter * 1000 : POLITE.stopMs);
  for (const h of new Set(hosts.filter(Boolean))) Object.assign(politeEntry(h), { stopUntil: until, pageStatus, upstreamStatus });
}
/** Wait for this host's turn, or answer now (nothing sent). */
async function politeTurn(host, signal) {
  const e = politeEntry(host);
  const now = politeNow();
  if (e.stopUntil > now) {
    const retryAfter = Math.ceil((e.stopUntil - now) / 1000);
    throw bad(`Polite mode: ${host} refused an earlier read (${e.upstreamStatus ? `HTTP ${e.upstreamStatus}` : "a bot check"}), so no request is sent to it for ${retryAfter} more second(s)`, 422,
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
export const politeTurnFor = (url, signal) => politeTurn(hostOfUrl(url), signal);

export const __test = {
  setNow(fn) { politeNow = typeof fn === "function" ? fn : () => Date.now(); },
  clear() { politeHosts.clear(); },
  host: (host) => politeHosts.get(host) || null,
};
