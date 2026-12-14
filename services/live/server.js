// agent402-live: a read-only, separately deployed visualizer of x402 (Base)
// and MPP (Tempo) payments. It shares no process, database or key with the
// agent402 API; it reads public chain RPCs and public discovery data, fans the
// result out to browsers over one SSE stream, and serves a static page.
import http from "node:http";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startBase } from "./lib/base.js";
import { startTempo } from "./lib/tempo.js";
import { makeDirectory, INTERNAL_PAYERS, AGENT402_PAYTOS } from "./lib/directory.js";
import { makeLogoCache } from "./lib/logos.js";
import { makeStore } from "./lib/store.js";
import { BASE, TEMPO } from "./lib/chains.js";

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const MAX_CLIENTS = Number(process.env.LIVE_MAX_CLIENTS || 1000);
// Open event streams per client address, so one address cannot hold the
// whole MAX_CLIENTS budget. Behind one proxy hop (LIVE_TRUST_PROXY_HOPS), the
// address is the X-Forwarded-For entry that proxy appended.
const MAX_CLIENTS_PER_IP = Number(process.env.LIVE_MAX_CLIENTS_PER_IP || 8);
const TRUST_PROXY_HOPS = Number(process.env.LIVE_TRUST_PROXY_HOPS ?? 1);
const perIp = new Map();
export function clientIp(req, hops = TRUST_PROXY_HOPS) {
  const xff = String(req.headers["x-forwarded-for"] || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (hops > 0 && xff.length) return xff[Math.max(0, xff.length - hops)];
  return req.socket.remoteAddress || "";
}
const DIRECTORY_REFRESH_MS = Number(process.env.LIVE_DIRECTORY_REFRESH_MS || 30 * 60_000);
const OFFLINE = process.env.LIVE_OFFLINE === "1"; // tests: no network ingest

const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/mascot.svg": ["mascot.svg", "image/svg+xml"],
  "/walker.svg": ["walker.svg", "image/svg+xml"],
  "/brand.svg": ["brand.svg", "image/svg+xml"],
  "/ga-loader.js": ["ga-loader.js", "text/javascript; charset=utf-8"],
  ...Object.fromEntries(["geist-400-latin", "geist-500-latin", "geist-600-latin", "geist-mono-400-latin", "geist-mono-700-latin"].map((f) => [`/fonts/${f}.woff2`, [`fonts/${f}.woff2`, "font/woff2"]])),
};
const files = Object.fromEntries(Object.entries(STATIC).map(([p, [f, type]]) => [p, { body: readFileSync(join(here, "public", f)), type }]));
// The page references its script with a content hash, so a deploy is never
// served a stale cached script.
const appVersion = createHash("sha256").update(files["/app.js"].body).digest("hex").slice(0, 12);
files["/"].body = Buffer.from(files["/"].body.toString("utf8").replace('src="/app.js"', `src="/app.js?v=${appVersion}"`));
// /embed: the same page reduced to the scene and the LATEST bar, for the
// agent402.tools homepage hero. Only that site may frame it (EMBED_ANCESTORS);
// every other path keeps frame-ancestors 'none'.
const EMBED_CSS = `<style id="embed">
.status,nav,header.hero,.toolbar,.board,section.read,footer{display:none!important}
html,body{background:#0A0E14!important;overflow:hidden}
main.wrap{max-width:none!important;padding:0!important;margin:0!important}
.stage{border:0!important;border-radius:0!important;box-shadow:none!important}
.field{height:calc(100vh - 46px)!important}
.latest{height:46px;box-sizing:border-box}
</style>`;
files["/embed"] = { type: files["/"].type, body: Buffer.from(files["/"].body.toString("utf8").replace("</head>", `${EMBED_CSS}</head>`)) };
export const EMBED_ANCESTORS = "https://agent402.tools https://www.agent402.tools";

// Google Analytics 4 on "/" only, env-gated like the main site (the same
// GA_MEASUREMENT_ID, so both report into one property and share a visitor id
// across the two hostnames). /embed is built above, before this, so the
// homepage hero that frames it never counts a second page view.
const GA_ID = String(process.env.GA_MEASUREMENT_ID || "").trim();
export const GA_ENABLED = /^G-[A-Z0-9]{4,16}$/.test(GA_ID);
if (GA_ENABLED) {
  const loaderVersion = createHash("sha256").update(files["/ga-loader.js"].body).digest("hex").slice(0, 12);
  const island = `<script id="ga-config" type="application/json">${JSON.stringify({ id: GA_ID })}</script><script src="/ga-loader.js?v=${loaderVersion}"></script>`;
  files["/"].body = Buffer.from(files["/"].body.toString("utf8").replace("</head>", `${island}</head>`));
}

const directory = makeDirectory();
const logos = makeLogoCache();
const store = makeStore({ internalPayers: INTERNAL_PAYERS });
const clients = new Set();
let pending = [];
const ingest = { base: null, tempo: null };

const shortAddr = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const hostOf = (u) => { try { return new URL(u).host; } catch { return null; } };

// A seller's logo URL is published only once the logo is cached: the route
// answers 404 for a seller with no usable icon, and every page that asked for
// it would log a failed request. An unknown one is fetched in the background
// and appears on the seller's next payment.
const sellerSource = new Map();
function logoFor(key) {
  const s = sellerSource.get(key);
  if (!s || s.agent402 || !s.listed) return null;
  const state = logos.known(key);
  if (state === "hit") return `/logo/v2/${encodeURIComponent(key)}`;
  if (state === null) void logos.get(key, s).catch(() => {});
  return null;
}
function sellerPublic(s) {
  sellerSource.set(s.key, s);
  return { key: s.key, name: s.name, host: hostOf(s.origin), agent402: s.agent402, listed: s.listed };
}
const sellerByKey = new Map();
function sellerInfo(key) {
  const p = sellerByKey.get(key);
  return p ? { ...p, logo: logoFor(key) } : { key, name: key.split(":")[1] ? shortAddr(key.split(":")[1]) : key, host: null, logo: null, agent402: false, listed: false };
}

function toPublic(ev) {
  return {
    id: ev.id, chain: ev.chain, ts: Math.round(ev.ts), amountUsd: ev.amountUsd,
    payer: shortAddr(ev.payer), tx: ev.tx, txUrl: (ev.chain === "mpp" ? TEMPO : BASE).txUrl(ev.tx),
    seller: sellerInfo(ev.seller.key),
    endpoint: ev.seller.endpoints?.length === 1 ? ev.seller.endpoints[0] : null,
    internal: INTERNAL_PAYERS.has(ev.payer) || undefined,
  };
}

// A signed USDC transfer on Base is how x402 settles, but other apps use the
// same mechanism, so by default a Base payment counts only when its payTo is
// a seller listed in public x402 discovery (or Agent402). Tempo is already
// limited to MPP recipients read from sellers' own 402s.
const INCLUDE_UNLISTED = process.env.LIVE_INCLUDE_UNLISTED === "1";
function onEvents(evs, { backfill = false } = {}) {
  for (const ev of evs) {
    const s = directory.lookup(ev.chain, ev.payTo);
    if (!s.listed && !INCLUDE_UNLISTED) continue;
    ev.seller = s;
    sellerByKey.set(s.key, sellerPublic(s));
    // Backfilled payments are history: they join the hour a page loads on
    // connect, never the live stream of walkers.
    if (store.add(ev) && !backfill) pending.push(ev);
  }
}

function send(res, event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
// The batches the stream sent, numbered, for /api/poll: a network that holds
// an event stream back (a proxy that waits for a response to finish) gets the
// same batches over short requests. The cursor names this process, so a
// restart or another replica answers with a fresh hour instead of a gap.
const BOOT = createHash("sha256").update(`${process.pid}:${Date.now()}:${Math.random()}`).digest("hex").slice(0, 8);
const POLL_KEEP = Number(process.env.LIVE_POLL_KEEP_BATCHES || 300);
let seq = 0;
const batches = [];
const flush = setInterval(() => {
  if (!pending.length) return;
  const batch = pending.map(toPublic);
  pending = [];
  batches.push({ seq: ++seq, payments: batch });
  if (batches.length > POLL_KEEP) batches.shift();
  for (const c of clients) send(c, "payments", batch);
}, 1000);
flush.unref?.();
const statsTick = setInterval(() => { const st = statsNow(); for (const c of clients) send(c, "stats", st); }, 10_000);
statsTick.unref?.();
const keepAlive = setInterval(() => { for (const c of clients) c.write(": ping\n\n"); }, 20_000);
keepAlive.unref?.();

// A poll answers from these copies when they are under a few seconds old, so
// many polling pages cost one build of the hour and the stats. The hour is
// kept serialized and gzipped, and one address gets it at most
// POLL_HELLO_PER_MIN times a minute (a page asks once, on its first poll).
const POLL_CACHE_MS = 3000;
const POLL_HELLO_PER_MIN = Number(process.env.LIVE_POLL_HELLO_PER_MIN || 30);
let helloCache = null, statsCache = null;
const helloHits = new Map();
function cachedStats() {
  if (!statsCache || Date.now() - statsCache.at > POLL_CACHE_MS) statsCache = { at: Date.now(), stats: statsNow() };
  return statsCache.stats;
}
function helloAllowed(ip) {
  const now = Date.now(), h = helloHits.get(ip);
  if (!h || now - h.at >= 60_000) {
    if (helloHits.size > 10_000) for (const [k, v] of helloHits) if (now - v.at >= 60_000) helloHits.delete(k);
    helloHits.set(ip, { at: now, n: 1 }); return true;
  }
  return ++h.n <= POLL_HELLO_PER_MIN;
}
// The answer to a poll: { body, gzip } buffers, or null when this address has
// asked for the whole hour too often.
export function pollAnswer(cursor, ip = "") {
  const m = /^([0-9a-f]{8})\.(\d{1,12})$/.exec(String(cursor || ""));
  const after = m && m[1] === BOOT ? Number(m[2]) : -1;
  const oldest = batches.length ? batches[0].seq - 1 : seq;
  if (after >= oldest && after <= seq) {
    const body = Buffer.from(JSON.stringify({ cursor: `${BOOT}.${seq}`, payments: batches.filter((b) => b.seq > after).flatMap((b) => b.payments), stats: cachedStats() }));
    return { body, gzip: () => gzipSync(body) };
  }
  if (!helloAllowed(ip)) return null;
  if (!helloCache || helloCache.seq !== seq || Date.now() - helloCache.at > POLL_CACHE_MS) {
    const body = Buffer.from(JSON.stringify({ cursor: `${BOOT}.${seq}`, hello: true, now: Date.now(), payments: store.recent(4000).map(toPublic), stats: cachedStats() }));
    helloCache = { at: Date.now(), seq, body, gz: null };
  }
  const c = helloCache;
  return { body: c.body, gzip: () => (c.gz ??= gzipSync(c.body)) };
}

function statsNow() {
  return { ...store.stats(sellerInfo), ingest: { base: pick(ingest.base?.status), tempo: pick(ingest.tempo?.status) } };
}
function pick(s) { return s ? { live: !!s.lastOkAt && Date.now() - s.lastOkAt < 60_000, backfilled: s.backfilled } : null; }

// Every answer carries the apex's HSTS value (src/security-headers.js), so a
// first visit to this host cannot be held to plain http either. TLS ends at
// the edge, so it is sent whatever the request's scheme reads; a browser
// ignores it on an answer received over http (RFC 6797 section 8.1).
const HSTS = "max-age=63072000; includeSubDomains; preload";
const securityHeaders = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
};
// The page with analytics on: Google's tag script, and its collection calls,
// and the main site's consent-region read (one bit: whether this visitor is
// asked first). The JSON island is not executed, so no inline script is
// allowed.
const GA_HOSTS = "https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com";
const CONSENT_REGION_ORIGIN = "https://agent402.tools";
const gaHeaders = {
  ...securityHeaders,
  "content-security-policy": securityHeaders["content-security-policy"]
    .replace("default-src 'self';", "default-src 'self'; script-src 'self' https://www.googletagmanager.com;")
    .replace("img-src 'self' data:", `img-src 'self' data: ${GA_HOSTS}`)
    .replace("connect-src 'self'", `connect-src 'self' ${GA_HOSTS} ${CONSENT_REGION_ORIGIN}`),
};

// Text answers go out gzipped when the client accepts it: the static files
// are compressed once, on first use; a JSON answer per request.
const COMPRESSIBLE = /^(text\/|application\/(javascript|json)|image\/svg)/;
const gzCache = new Map();
const wantsGzip = (req) => /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""));
function gzOf(path) {
  if (!gzCache.has(path)) gzCache.set(path, gzipSync(files[path].body));
  return gzCache.get(path);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const path = url.pathname;
  res.setHeader("strict-transport-security", HSTS);
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, { allow: "GET, HEAD" }); return res.end(); }
  if (files[path]) {
    const headers = path === "/embed"
      ? { ...securityHeaders, "content-security-policy": securityHeaders["content-security-policy"].replace("frame-ancestors 'none'", `frame-ancestors ${EMBED_ANCESTORS}`) }
      : path === "/" && GA_ENABLED ? gaHeaders : securityHeaders;
    const gz = COMPRESSIBLE.test(files[path].type) && wantsGzip(req);
    res.writeHead(200, { "content-type": files[path].type, "cache-control": path === "/" || path === "/embed" ? "no-cache" : url.searchParams.has("v") || path.startsWith("/fonts/") ? "public, max-age=31536000, immutable" : "public, max-age=300", ...(COMPRESSIBLE.test(files[path].type) ? { vary: "accept-encoding" } : {}), ...(gz ? { "content-encoding": "gzip" } : {}), ...headers });
    return res.end(req.method === "HEAD" ? undefined : gz ? gzOf(path) : files[path].body);
  }
  if (path === "/health") {
    // Ready only once both chains have their last hour: the deploy keeps the
    // previous instance serving until then, so a page is never empty.
    const ready = OFFLINE || (ingest.base?.status.backfilled && ingest.tempo?.status.backfilled);
    res.writeHead(ready ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" });
    return res.end(JSON.stringify({ ok: !!ready, warming: !ready, events1h: store.size(), clients: clients.size, directory: directory.status(), base: ingest.base?.status || null, tempo: ingest.tempo?.status || null }));
  }
  if (path === "/api/stats") {
    const body = Buffer.from(JSON.stringify(statsNow()));
    const gz = wantsGzip(req);
    res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=10", "access-control-allow-origin": "*", vary: "accept-encoding", ...(gz ? { "content-encoding": "gzip" } : {}) });
    return res.end(gz ? gzipSync(body) : body);
  }
  if (path === "/api/poll") {
    const a = pollAnswer(url.searchParams.get("after"), clientIp(req));
    if (!a) { res.writeHead(429, { "retry-after": "60", "content-type": "text/plain", "cache-control": "no-store" }); return res.end("too many full-hour polls from this address"); }
    const gz = wantsGzip(req);
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", vary: "accept-encoding", ...(gz ? { "content-encoding": "gzip" } : {}) });
    return res.end(req.method === "HEAD" ? undefined : gz ? a.gzip() : a.body);
  }
  if (path === "/events") {
    if (clients.size >= MAX_CLIENTS) { res.writeHead(503, { "retry-after": "30" }); return res.end(); }
    const ip = clientIp(req);
    if ((perIp.get(ip) || 0) >= MAX_CLIENTS_PER_IP) { res.writeHead(429, { "retry-after": "30", "content-type": "text/plain" }); return res.end("too many open event streams from this address"); }
    perIp.set(ip, (perIp.get(ip) || 0) + 1);
    let released = false;
    req.on("close", () => { if (released) return; released = true; const n = (perIp.get(ip) || 1) - 1; if (n > 0) perIp.set(ip, n); else perIp.delete(ip); });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    send(res, "hello", { now: Date.now(), payments: store.recent(4000).map(toPublic), stats: statsNow() });
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }
  // v2: the image body is checked before it is cached (an error page served
  // as an icon is skipped); the new path skips browsers' copies of v1.
  const lm = /^\/logo\/v2\/((?:x402|mpp)%3A0x[0-9a-f]{40})$/i.exec(path);
  if (lm) {
    const key = decodeURIComponent(lm[1]).toLowerCase();
    const [chain, payTo] = key.split(":");
    const s = directory.lookup(chain, payTo);
    const hit = s.listed && !s.agent402 ? await logos.get(key, s) : null;
    if (!hit) { res.writeHead(404, { "cache-control": "public, max-age=3600" }); return res.end(); }
    res.writeHead(200, { "content-type": hit.type, "cache-control": "public, max-age=21600", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" });
    return res.end(hit.body);
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
});

server.listen(PORT, () => {
  console.log(`[live] listening on :${server.address().port}`);
  if (OFFLINE) return;
  directory.refresh().catch((e) => console.warn(`[live:directory] ${e.message}`)).finally(() => {
    ingest.base = startBase({ onEvents, sellers: AGENT402_PAYTOS });
    ingest.tempo = startTempo({ onEvents, recipients: () => directory.mppRecipients() });
  });
  const t = setInterval(() => directory.refresh().catch(() => {}), DIRECTORY_REFRESH_MS);
  t.unref?.();
});

for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { for (const c of clients) c.end(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });

export { server, onEvents, store, directory };
