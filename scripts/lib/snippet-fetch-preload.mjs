// Test preload for a documentation snippet run (scripts/test-skill-snippets.js).
//
// A snippet is run exactly as printed, so it names the hosted site. This
// preload sends every fetch for SNIPPET_SITE_ORIGIN to SNIPPET_LOCAL_ORIGIN (a
// server booted by the suite), appends one line per request to
// SNIPPET_FETCH_LOG ({ method, path, status }), and fails any other host that
// is not loopback at once, with a message the suite reads as "the snippet
// reached a network step" rather than as a fault of the snippet.
import { appendFileSync } from "node:fs";

const SITE = process.env.SNIPPET_SITE_ORIGIN || "";
const LOCAL = process.env.SNIPPET_LOCAL_ORIGIN || "";
const LOG = process.env.SNIPPET_FETCH_LOG || "";
const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\]|::1)$/;
const realFetch = globalThis.fetch;

globalThis.fetch = async function snippetFetch(input, init) {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || String(input);
  let url;
  try { url = new URL(raw); } catch { return realFetch(input, init); }
  const toSite = SITE && url.origin === SITE;
  if (!toSite && !LOOPBACK.test(url.hostname)) throw new TypeError(`fetch failed (snippet run: network step reached at ${url.hostname})`);
  const target = toSite ? `${LOCAL}${url.pathname}${url.search}` : url.href;
  // A Request object carries its own method, headers and body: rebuild it on
  // the local address so nothing of the call changes but where it goes.
  const res = typeof input === "string" || input instanceof URL
    ? await realFetch(target, init)
    : await realFetch(new Request(target, input), init);
  if (LOG) {
    const method = (init?.method || (typeof input === "object" && !(input instanceof URL) ? input.method : "") || "GET").toUpperCase();
    try { appendFileSync(LOG, `${JSON.stringify({ method, path: url.pathname, status: res.status })}\n`); } catch { /* the log is the suite's, never the snippet's */ }
  }
  return res;
};
