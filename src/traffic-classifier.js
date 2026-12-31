// Who hits us, classed per request and rolled up per UTC day.
//
// Before this the only reads of our own traffic were PostHog rollups keyed by
// slug or by paywall attempt, and the raw Railway HTTP log. Neither answered
// "who is this": a scanner walking the catalog, an indexer we want fed, a
// buyer's first 402, a buyer's tenth settlement and a browser reading /docs
// all counted as requests. This classes each response as it finishes and
// keeps bounded per-day rollups (classes, top paths / user-agent product
// tokens / hashed client ips per class, the discovery surfaces indexers pull,
// and the crawler list), persisted under DATA_DIR/traffic and served to the
// operator at /__operator/traffic.json. O(1) per request, every map capped,
// never a raw ip or a payer address in the store.
//
// STORE: one JSON file per UTC day plus payers.json under the directory, or,
// when the state database is configured (STATE_DATABASE_URL), the `records`
// table there (collection "traffic", id = the day or "payers"), on the same
// 60 s persist cadence and the same retention. The first load with the
// database on imports the directory's files once (insert-if-absent) and
// records the import under the directory's basename. Without a database
// nothing here changes: the files are read and written as before.
import { dataRoot } from "./data-root.js";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { ensurePrivateDir, privateReadFile, privateWriteAtomic } from "./private-file.js";
import { basename, join } from "node:path";
import { railOf } from "./payment-rail.js";
import { importOnce, records, stateDbEnabled, stateDbSchema, stateQuery, trackStoreReady, withStateTx } from "./state-db.js";
import { retryingLoad } from "./store-retry.js";
import { responseOn } from "./response-events.js";
import { AI_AGENTS, AI_CLASS_OF_KIND, UA_SCAN_CHARS, aiAgentFor } from "./ai-agents.js";
export { aiAgentFor };

// Counts in a rollup that are a size or a high-water mark, not a sum: two
// containers' values merge by the larger one. Every other number adds.
const MAX_FIELDS = new Set(["distinctIps", "distinctPaths", "discovery"]);
const cloneJson = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
/**
 * The stored body plus what this process counted since `base` (the body it
 * last read or wrote): numbers add their difference (a high-water field takes
 * the larger value), objects merge key by key, anything else takes `cur`'s.
 * Exported for tests.
 */
export function mergeCountsDelta(row, base, cur, key = "") {
  if (typeof cur === "number") {
    if (MAX_FIELDS.has(key)) return Math.max(Number(row) || 0, cur);
    return (Number(row) || 0) + (cur - (Number(base) || 0));
  }
  if (cur && typeof cur === "object" && !Array.isArray(cur)) {
    const out = row && typeof row === "object" && !Array.isArray(row) ? { ...row } : {};
    for (const [k, v] of Object.entries(cur)) out[k] = mergeCountsDelta(out[k], base && typeof base === "object" ? base[k] : undefined, v, k);
    return out;
  }
  return cur === undefined ? row : cur;
}
const COLLECTION = "traffic";
const PAYERS_ID = "payers";
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// ai-agent: an assistant fetching a page for a person; ai-crawler: an AI
// search or training crawler. Both named from one list (src/ai-agents.js).
export const CLASSES = Object.freeze(["ours", "repeat-buyer", "paid", "pow", "payment-refused", "ai-agent", "ai-crawler", "known-indexer", "crawler", "challenge-only", "human", "other"]);
// Our own probes and sweeps, by the names they send (the signed heartbeat
// token is what marks them synthetic for money; this is only attribution).
export const OWN_UA = /^(agent402-(heartbeat|status-probe|paid-canary|ci-sweep|rail-canary|keepalive)|Agent402\/1\.0|Mozilla\/5\.0 \(compatible; Agent402-Router)/i;

// Indexers and bots we can name from the User-Agent. "wanted" says whether we
// want them fed complete metadata (an index that sends buyers) rather than
// merely tolerated. Matched on the whole UA, case-insensitive.
export const KNOWN_INDEXERS = Object.freeze([
  { name: "x402scan", re: /x402scan/i, wanted: true },
  { name: "x402pulse", re: /x402pulse/i, wanted: true },
  { name: "mako-pulse", re: /mako[-_ ]?pulse|\bmako\b/i, wanted: true },
  { name: "kkj-trust-index", re: /kkj/i, wanted: true },
  { name: "enclave402", re: /enclave402/i, wanted: true },
  { name: "sentinel402", re: /sentinel402/i, wanted: true },
  { name: "mpp32", re: /mpp32/i, wanted: true },
  { name: "x402-observer", re: /x402[-_ ]?observ/i, wanted: true },
  { name: "coinbase-bazaar", re: /coinbase|bazaar/i, wanted: true },
  { name: "mcp-registry", re: /modelcontextprotocol|mcp[-_ ]?registry|glama|smithery|pulsemcp|mcpqueen/i, wanted: true },
  { name: "uptime-trust", re: /uptime|payability|observatory|trust[-_ ]?(monitor|index)|stelar|nsgoods|ioi-indexer/i, wanted: true },
  { name: "search-bot", re: /Googlebot|Bingbot|DuckDuckBot|Applebot|YandexBot|Baiduspider/i, wanted: true },
  // Every AI agent and crawler src/ai-agents.js names (Applebot matches search-bot first).
  { name: "ai-crawler", re: { test: (ua) => aiAgentFor(ua) !== null }, wanted: true },
]);

// The surfaces an indexer pulls. A client that fetches two of these and no
// tool is discovery traffic whatever its User-Agent says.
export const DISCOVERY_PATHS = new Set([
  "/api/pricing", "/openapi.json", "/openapi-full.json", "/.well-known/x402", "/.well-known/x402.json", "/.well-known/x402-services.json",
  "/llms.txt", "/api/find", "/api/route", "/api/index", "/api/leaderboard", "/api/stats", "/health", "/api/reliability",
  "/.well-known/agent-card.json", "/.well-known/agent.json", "/.well-known/agent-registration.json", "/.well-known/api-catalog", "/.well-known/agent-skills/index.json", "/.well-known/ai-catalog.json", "/sitemap.xml", "/robots.txt",
]);

const HAS_DATA_DIR = existsSync("/data");
export const DEFAULTS = Object.freeze({
  dir: process.env.TRAFFIC_DIR || join(dataRoot(), "traffic"),
  crawlerDistinctPaths: Number(process.env.TRAFFIC_CRAWLER_PATHS || 25),   // distinct /api paths inside the window
  windowMs: Number(process.env.TRAFFIC_WINDOW_MS || 10 * 60 * 1000),
  persistMs: Number(process.env.TRAFFIC_PERSIST_MS || 60 * 1000),
  keyCap: 400,      // top-N keys kept per map; the rest fold into _other
  aiPathCap: 50,    // page paths kept per AI agent per day
  aiPagesCap: 300,  // page paths kept across every AI agent per day
  ipCap: 20_000,    // sliding-window ip rows
  payerCap: 50_000,
  // Daily rollups hold salted ip hashes; a day file older than this is deleted
  // (on load and on every persist). /privacy states the same figure.
  retentionDays: Math.max(1, Number(process.env.TRAFFIC_RETENTION_DAYS) || 90),
  salt: process.env.TRAFFIC_HASH_SALT || process.env.POW_SECRET || "traffic",
});

const h12 = (s, salt) => createHash("sha256").update(`${salt}|${s}`).digest("hex").slice(0, 12);
export const uaToken = (ua) => String(ua || "").trim().split(/\s+/)[0].slice(0, 60) || "-";
export const indexerFor = (ua) => KNOWN_INDEXERS.find((k) => k.re.test(String(ua || ""))) || null;
// A User-Agent that says its sender checks services (uptime, liveness, health,
// trust or reliability scores) rather than uses them: the two index rows above
// that name such checkers, or the words such tools call themselves by. A word
// that buyers use too ("monitor", "checker", "trust") counts only beside what
// it checks, so a price monitor, a fact checker or a wallet app is not one.
// Self-declared, so it is a label for our own counts and decides nothing.
const CHECKER_INDEXERS = new Set(["uptime-trust", "kkj-trust-index"]);
const CHECKER_UA_RE = /uptime|liveness|payability|observatory|pinger|prober|watchdog|heartbeat|health[-_ ]?(?:check(?!out)|probe|monitor)|(?:^|[^a-z])(?:probe|livecheck)(?![a-z])|(?:x402|mpp|402|api|endpoint|service|server|site|status|seller)[-_ ]?(?:monitor|check(?!out)|probe|verifier)|(?:trust|reliability|reputation)[-_ ]?(?:monitor|index|scor|check(?!out)|scan|rank|rating|probe|crawler|bot|oracle)/i;
export const isCheckerUa = (ua) => {
  const s = typeof ua === "string" ? ua.slice(0, UA_SCAN_CHARS) : "";
  return s !== "" && (CHECKER_INDEXERS.has(indexerFor(s)?.name) || CHECKER_UA_RE.test(s));
};
export const isBrowserUa = (ua) => /Mozilla\/5\.0/.test(String(ua || "")) && !/bot|crawl|spider|slurp|curl|python|node|go-http|java|okhttp|httpx|axios|fetch/i.test(String(ua || ""));

/** Path with its query dropped and long tails bounded; /api/<slug> keeps the slug
 *  (which tools get walked is the point), everything else keeps two segments. */
export function templatePath(url) {
  const p = String(url || "/").split("?")[0].slice(0, 200);
  const seg = p.split("/").filter(Boolean);
  if (seg[0] === "api" || seg[0] === "v1") return "/" + seg.slice(0, seg[1] === "skill" || seg[1] === "chain" || seg[1] === "memory" ? 3 : 2).join("/");
  if (seg[0] === ".well-known") return "/" + seg.slice(0, 2).join("/");
  return seg.length ? "/" + seg[0] + (seg.length > 1 ? "/*" : "") : "/";
}

/** Pure: one request's class from what the response knew. */
export function classify({ status, path, ua, accept, hadPayment, hadPow, paidReceipt, priorPayerCount, ipDistinctPaths, crawlerDistinctPaths = DEFAULTS.crawlerDistinctPaths }) {
  const s = Number(status) || 0;
  if (OWN_UA.test(String(ua || ""))) return "ours";
  // An AI agent that pays is a buyer first; any other request of its is its own class.
  const ai = aiAgentFor(ua);
  if (!ai && indexerFor(ua)) return "known-indexer";
  if (s < 300 && paidReceipt) return priorPayerCount > 0 ? "repeat-buyer" : "paid";
  if (s < 300 && hadPow) return "pow";
  if (s === 402 && hadPayment) return "payment-refused";
  if (ai) return AI_CLASS_OF_KIND[ai.kind];
  if ((ipDistinctPaths || 0) >= crawlerDistinctPaths) return "crawler";
  if (s === 402) return "challenge-only";
  const p = String(path || "");
  if (isBrowserUa(ua) && /text\/html/.test(String(accept || "")) && !p.startsWith("/api") && !p.startsWith("/v1") && !p.startsWith("/mcp")) return "human";
  return "other";
}

const bump = (map, key, cap) => {
  const k = String(key);
  if (Object.hasOwn(map, k)) { map[k] += 1; return; }
  if (Object.keys(map).length >= cap) { map._other = (map._other || 0) + 1; return; }
  map[k] = 1;
};
const topN = (map, n) => Object.entries(map || {}).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ key: k, n: v }));

// A page read: a GET or HEAD of a page (HTML, or the markdown and text copies
// agents read) that was served. API, model, connector and operator routes,
// well-known files and static assets are not pages.
const NOT_PAGE_PREFIX = /^\/(?:api|v1|mcp|__operator|\.well-known|js|css|assets|fonts|og|img|images)(?:\/|$)/;
const ASSET_EXT = /\.(?:png|jpe?g|gif|webp|svg|ico|css|js|mjs|map|woff2?|ttf|json|xml|webmanifest|pdf|zip|wasm|mp[34]|webm)$/i;
const PAGE_PATH_MAX = 120;
/** The path a page read is counted under, or null when the request is not a page read. Exported for tests. */
export function pageReadPath(method, path, status) {
  const m = String(method || "").toUpperCase();
  if ((m !== "GET" && m !== "HEAD") || !(Number(status) >= 200 && Number(status) < 400)) return null;
  const p = String(path || "/").split("?")[0].split("#")[0];
  if (NOT_PAGE_PREFIX.test(p) || ASSET_EXT.test(p)) return null;
  // Only a plain path is a key (anything else counts, under one name).
  return p.length <= PAGE_PATH_MAX && /^\/[A-Za-z0-9._~\/-]*$/.test(p) ? p : "(other)";
}
const emptyDay = (day) => ({ day, total: 0, classes: Object.fromEntries(CLASSES.map((c) => [c, 0])), byClass: Object.fromEntries(CLASSES.map((c) => [c, { paths: {}, uas: {}, ips: {} }])), discovery: {}, indexers: {}, crawlers: {}, distinctIps: 0 });

export function createTrafficStore(opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const days = new Map();            // day -> rollup
  const ipWindow = new Map();        // ipHash -> { since, paths:Set, ua, requests, discovery:Set }
  const payers = new Map();          // payerHash -> settlements (all time, persisted)
  const dayIps = new Map();          // day -> Set(ipHash)
  let dirty = false;
  const dayOf = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
  const rollup = (day) => { if (!days.has(day)) days.set(day, emptyDay(day)); return days.get(day); };
  const expired = (day, now) => day < dayOf(now - o.retentionDays * 864e5);
  // The database backend, decided once at construction.
  const usePg = o.backend === "file" ? false : stateDbEnabled();
  const log = typeof o.log === "function" ? o.log : console.warn;
  const say = (m) => { try { log(`[traffic] ${m}`); } catch { /* logging never throws */ } };
  let ready = Promise.resolve();
  let pgFailedOnce = false;
  const RT = () => `${stateDbSchema()}.records`;
  // Drop rollups past retention, in memory and on disk.
  function prune(now = Date.now()) {
    for (const d of [...days.keys()]) if (expired(d, now)) days.delete(d);
    for (const d of [...dayIps.keys()]) if (expired(d, now)) dayIps.delete(d);
    if (usePg) {
      // The day rows past retention. Never the payers row: 'payers' sorts
      // after every date, and the guard says so outright.
      const cutoff = dayOf(now - o.retentionDays * 864e5);
      void stateQuery(`DELETE FROM ${RT()} WHERE collection = $1 AND id <> $2 AND id < $3`, [COLLECTION, PAYERS_ID, cutoff]).catch((e) => { if (!pgFailedOnce) { pgFailedOnce = true; say(`retention delete failed: ${String(e?.message || e).slice(0, 120)}`); } });
    }
    try {
      if (!existsSync(o.dir)) return;
      for (const f of readdirSync(o.dir)) {
        const m = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(f);
        if (m && expired(m[1], now)) { try { unlinkSync(join(o.dir, f)); } catch { /* retried next persist */ } }
      }
    } catch { /* unreadable dir */ }
  }

  /** Read the directory's files into memory (the file backend's load). */
  function loadFiles(now) {
    try {
      if (!existsSync(o.dir)) return;
      for (const f of readdirSync(o.dir)) {
        if (/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) { try { const d = JSON.parse(privateReadFile(join(o.dir, f))); if (d?.day && !expired(d.day, now)) days.set(d.day, d); } catch { /* a torn file is skipped */ } }
        if (f === "payers.json") { try { for (const [k, v] of Object.entries(JSON.parse(privateReadFile(join(o.dir, f))))) payers.set(k, Number(v) || 0); } catch { /* same */ } }
      }
    } catch { /* unreadable dir: start cold */ }
  }
  /** Copy the directory's files into the table, insert-if-absent (two containers booting at once are safe). */
  async function importDir(now) {
    let rows = 0, bytes = 0;
    if (!existsSync(o.dir)) return { rows, bytes };
    const put = async (id, body, file) => {
      await stateQuery(`INSERT INTO ${RT()} (collection, id, body) VALUES ($1, $2, $3::jsonb) ON CONFLICT (collection, id) DO NOTHING`, [COLLECTION, id, JSON.stringify(body)]);
      rows++; try { bytes += statSync(file).size; } catch { /* counted as zero */ }
    };
    for (const f of readdirSync(o.dir)) {
      const file = join(o.dir, f);
      if (/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) {
        let d; try { d = JSON.parse(privateReadFile(file)); } catch { continue; }
        if (d?.day && DAY_RE.test(d.day) && !expired(d.day, now)) await put(d.day, d, file);
      } else if (f === "payers.json") {
        let j; try { j = JSON.parse(privateReadFile(file)); } catch { continue; }
        if (j && typeof j === "object") await put(PAYERS_ID, j, file);
      }
    }
    return { rows, bytes };
  }
  async function loadPg(now) {
    const imp = await importOnce(basename(o.dir), { source: o.dir, run: () => importDir(now) });
    if (imp.imported && imp.rows) say(`imported ${imp.rows} file(s) from ${o.dir}`);
    const rows = await records.list(COLLECTION, { limit: 100_000 });
    for (const { id, body } of rows) {
      if (id === PAYERS_ID) {
        if (body && typeof body === "object") {
          // Counted here before the row arrived: a delta on top of it.
          for (const [k, v] of Object.entries(body)) payers.set(k, (Number(v) || 0) + (payers.get(k) || 0));
          savedBase.set(PAYERS_ID, cloneJson(body));
        }
        continue;
      }
      if (!DAY_RE.test(id) || expired(id, now) || !body?.day) continue;
      if (!days.has(id)) { days.set(id, body); savedBase.set(id, cloneJson(body)); }
      else { days.set(id, mergeCountsDelta(body, undefined, days.get(id))); savedBase.set(id, cloneJson(body)); }
    }
  }
  /**
   * Read the store. Synchronous on the files; with the database it returns a
   * promise (registered with the server's boot ordering) and fills memory
   * when it resolves. Both prune first.
   */
  // A failed first load (the one-time import included) is retried until it
  // lands (src/store-retry.js), never "started cold": a cold store's first
  // persist would write rollups that lack the files' counts, and the import
  // that never finished would then find its rows taken. Until it lands the
  // store is listed as unloaded and persists wait for it (they stay dirty).
  let loader = null;
  function load(now = Date.now()) {
    prune(now);
    if (!usePg) { loadFiles(now); return; }
    if (!loader) {
      loader = retryingLoad(`[traffic] ${basename(o.dir)} store`, () => loadPg(now), { log: say });
      trackStoreReady(loader.eventually, `traffic store (${basename(o.dir)})`);
      ready = loader.eventually;
    }
    return loader.ready().then(() => true, () => false);
  }
  // The file writes (the file backend's persist, and the database backend's
  // write-through while the volume is there so a rollback reads current files).
  function writeFiles(bodies) {
    // Payer keys: private to this user, never through a link (src/private-file.js).
    ensurePrivateDir(o.dir);
    for (const r of bodies.days) privateWriteAtomic(join(o.dir, `${r.day}.json`), JSON.stringify(r), { tmp: join(o.dir, `${r.day}.json.tmp`) });
    privateWriteAtomic(join(o.dir, "payers.json"), JSON.stringify(bodies.payers), { tmp: join(o.dir, "payers.json.tmp") });
  }
  const bodiesNow = (now) => {
    const today = dayOf(now);
    return { days: [today, dayOf(now - 864e5)].map((d) => days.get(d)).filter(Boolean), payers: Object.fromEntries(payers) };
  };
  // Database saves coalesce: one write in flight, the newest bodies waiting,
  // so persists issued back to back land in order and a burst costs one write.
  //
  // Two containers count the same day at once during a deploy, so a save is
  // never a put of this process's rollup over the row: under the row's lock
  // it adds what was counted here since the last save (the delta against
  // `savedBase`) onto the stored rollup, and this process then counts on
  // from the merged result.
  let inFlight = null;
  let pendingBodies = null;
  const savedBase = new Map(); // id -> the body this process last read or wrote for it
  async function mergeOne(id, snap) {
    return withStateTx(async (client) => {
      // A row that does not exist yet cannot be locked: create it empty first
      // (a second writer's insert waits on this one), then lock it.
      await client.query(`INSERT INTO ${RT()} (collection, id, body) VALUES ($1, $2, 'null'::jsonb) ON CONFLICT (collection, id) DO NOTHING`, [COLLECTION, id]);
      const cur = await client.query(`SELECT body FROM ${RT()} WHERE collection = $1 AND id = $2 FOR UPDATE`, [COLLECTION, id]);
      const merged = mergeCountsDelta(cur.rows[0]?.body ?? null, savedBase.get(id), snap);
      await client.query(
        `INSERT INTO ${RT()} (collection, id, body) VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()`,
        [COLLECTION, id, JSON.stringify(merged)],
      );
      return merged;
    });
  }
  function savePg(bodies) {
    pendingBodies = bodies;
    if (!inFlight) {
      inFlight = (async () => {
        while (pendingBodies) {
          const b = pendingBodies; pendingBodies = null;
          try {
            if (loader && !loader.isLoaded()) await loader.ready(); // throws until the first load lands: the rollup stays dirty
            const written = { days: [], payers: null };
            for (const r of b.days) {
              const snap = cloneJson(r);
              const merged = await mergeOne(r.day, snap);
              // Counted here while the write ran: carried on top of the merged rollup.
              const live = days.get(r.day);
              if (live) days.set(r.day, mergeCountsDelta(merged, snap, live));
              savedBase.set(r.day, cloneJson(merged));
              written.days.push(merged);
            }
            const psnap = cloneJson(b.payers);
            const pm = await mergeOne(PAYERS_ID, psnap);
            const livePayers = Object.fromEntries(payers);
            payers.clear();
            for (const [k, v] of Object.entries(mergeCountsDelta(pm, psnap, livePayers))) payers.set(k, Number(v) || 0);
            savedBase.set(PAYERS_ID, cloneJson(pm));
            written.payers = pm;
            pgFailedOnce = false;
            try { if (existsSync(o.dir)) writeFiles(written); } catch { /* best effort */ }
          } catch (e) {
            dirty = true; // the next persist retries with the newer rollup
            if (!pgFailedOnce) { pgFailedOnce = true; say(`persist failed: ${String(e?.message || e).slice(0, 120)}`); }
          }
        }
        inFlight = null;
      })();
    }
    return inFlight;
  }
  // `now` is injectable like record()'s: the test fixture records a fixed day,
  // and a wall-clock-only persist made it fail from the second day after.
  /** Write what changed. True when written (files) or queued (database). */
  function persist(now = Date.now()) {
    prune(now);
    if (!dirty) return false;
    if (usePg) { dirty = false; void savePg(bodiesNow(now)); return true; }
    try {
      writeFiles(bodiesNow(now));
      dirty = false; return true;
    } catch { return false; }
  }
  /** Resolves once no database write is in flight (tests and shutdown). */
  async function flush() { while (inFlight) await inFlight; }

  // Per AI agent per day: requests, page reads, markdown copies served,
  // 402 quotes, other answers of 400 and above, and the pages it read most; plus the pages
  // every AI agent read most. Keyed by the agent's listed name (a bounded
  // set) and the page path (capped per agent and per day), never an address.
  function recordAi(r, ai, { method, path, status, contentType }) {
    const day = r.ai || (r.ai = { agents: {}, pages: {} });
    const a = day.agents[ai.name] || (day.agents[ai.name] = { kind: ai.kind, requests: 0, pages: 0, markdown: 0, quotes: 0, errors: 0, paths: {} });
    a.requests += 1;
    if (Number(status) === 402) a.quotes = (Number(a.quotes) || 0) + 1;
    else if (Number(status) >= 400) a.errors += 1;
    if (/^text\/markdown/i.test(String(contentType || "")) && Number(status) < 400) a.markdown += 1;
    const page = pageReadPath(method, path, status);
    if (page) { a.pages += 1; bump(a.paths, page, o.aiPathCap); bump(day.pages, page, o.aiPagesCap); }
  }

  function record({ ip, ua, path, method, status, accept, hadPayment, hadPow, paidReceipt, payer, rail = null, powAccepted = false, contentType = null, now = Date.now() }) {
    const day = dayOf(now);
    const r = rollup(day);
    const ipHash = h12(ip || "-", o.salt);
    const tpath = templatePath(path);
    // sliding window per ip: distinct /api paths, discovery surfaces
    let w = ipWindow.get(ipHash);
    if (!w || now - w.since > o.windowMs) { w = { since: now, paths: new Set(), discovery: new Set(), ua: uaToken(ua), requests: 0 }; ipWindow.set(ipHash, w); if (ipWindow.size > o.ipCap) ipWindow.delete(ipWindow.keys().next().value); }
    w.requests += 1;
    const dpath0 = String(path || "").split("?")[0];
    // Discovery surfaces are not tools: an indexer that reads /api/pricing and
    // /openapi.json has walked no catalog, so they count toward `discovery`
    // and never toward the distinct-tool threshold.
    if (DISCOVERY_PATHS.has(dpath0)) w.discovery.add(dpath0);
    else if (tpath.startsWith("/api") || tpath.startsWith("/v1")) w.paths.add(tpath);
    // payer memory (hashed): a second settlement from the same payer is a repeat
    let priorPayerCount = 0;
    const payerHash = payer ? h12(String(payer), o.salt) : null;
    if (paidReceipt && payerHash) { priorPayerCount = payers.get(payerHash) || 0; if (payers.size < o.payerCap || payers.has(payerHash)) payers.set(payerHash, priorPayerCount + 1); }
    const cls = classify({ status, path: tpath, ua, accept, hadPayment, hadPow, paidReceipt, priorPayerCount, ipDistinctPaths: w.paths.size, crawlerDistinctPaths: o.crawlerDistinctPaths });
    // Per-rail outcome of every request that PRESENTED a payment credential:
    // attempts, paid, refused (402 again), errored (>= 500). Distinct payers
    // are salted hashes, never addresses; the set is capped per rail per day.
    if (rail) {
      const rails = r.rails || (r.rails = {});
      const x = rails[rail] || (rails[rail] = { attempts: 0, paid: 0, refused: 0, errored: 0, payers: {} });
      x.attempts += 1;
      if (paidReceipt || (rail === "pow" && powAccepted)) { x.paid += 1; if (payerHash && Object.keys(x.payers).length < 5000) x.payers[payerHash] = (x.payers[payerHash] || 0) + 1; }
      else if (status === 402) x.refused += 1;
      else if (status >= 500) x.errored += 1;
    }
    // A day rolled up before a class existed (read back from the store) gets it here.
    const classes = r.classes || (r.classes = {});
    const byClass = r.byClass || (r.byClass = {});
    r.total = (Number(r.total) || 0) + 1; classes[cls] = (Number(classes[cls]) || 0) + 1;
    const b = byClass[cls] || (byClass[cls] = { paths: {}, uas: {}, ips: {} });
    const ai = aiAgentFor(ua);
    if (ai && cls !== "ours") recordAi(r, ai, { method, path, status, contentType });
    bump(b.paths, `${method} ${tpath}`, o.keyCap); bump(b.uas, uaToken(ua), o.keyCap); bump(b.ips, ipHash, o.keyCap);
    const dpath = String(path || "").split("?")[0];
    if (DISCOVERY_PATHS.has(dpath)) bump(r.discovery, dpath, o.keyCap);
    const idx = indexerFor(ua);
    if (idx) bump(r.indexers, idx.name, o.keyCap);
    if (cls === "crawler" || idx || (w.discovery.size >= 2 && w.paths.size === 0)) {
      // Keyed by ip AND user-agent token: a shared address that carries a
      // named indexer and an unnamed walker is two callers, not one.
      const ck = `${ipHash}|${uaToken(ua)}`;
      const c = r.crawlers[ck] || (r.crawlers[ck] = { ip: ipHash, ua: uaToken(ua), requests: 0, distinctPaths: 0, discovery: 0, c402: 0, indexer: idx ? idx.name : null, wanted: idx ? idx.wanted : null });
      c.requests += 1; c.distinctPaths = Math.max(c.distinctPaths, w.paths.size); c.discovery = Math.max(c.discovery, w.discovery.size); if (status === 402) c.c402 += 1;
      if (Object.keys(r.crawlers).length > 2000) delete r.crawlers[Object.keys(r.crawlers)[0]];
    }
    if (!dayIps.has(day)) {
      // Only today's set is live (distinctIps is already saved on each day's
      // rollup); older sets used to be kept for the life of the process.
      for (const k of dayIps.keys()) if (k !== day) dayIps.delete(k);
      dayIps.set(day, new Set());
    }
    const di = dayIps.get(day); if (di.size < 200_000) di.add(ipHash); r.distinctIps = di.size;
    dirty = true;
    return cls;
  }

  // The paid-call funnel's counts (src/funnel.js), kept on the same day
  // rollup so they persist and merge across containers like every other
  // count. `field` is a counter name, or "group.key" for one level of
  // grouping (refusal classes, reasons). Counts only; the caller names the
  // fields from fixed vocabularies, and every map here is capped anyway.
  const FUNNEL_KEY_RE = /^[A-Za-z][A-Za-z0-9-]{0,39}$/;
  function bumpFunnel(day, arrival, field, n = 1, sub = null) {
    if (!DAY_RE.test(String(day)) || !FUNNEL_KEY_RE.test(String(arrival)) || expired(day, Date.now())) return false;
    const [group, key0] = String(field).split(".");
    const key = sub != null ? String(sub) : key0;
    if (!FUNNEL_KEY_RE.test(group) || (key !== undefined && !FUNNEL_KEY_RE.test(key))) return false;
    const r = rollup(day);
    const f = r.funnel || (r.funnel = {});
    if (!Object.hasOwn(f, arrival) && Object.keys(f).length >= 8) return false;
    const row = f[arrival] || (f[arrival] = {});
    const add = Number(n) || 0;
    if (key === undefined) row[group] = (Number(row[group]) || 0) + add;
    else {
      const g = row[group] && typeof row[group] === "object" ? row[group] : (row[group] = {});
      if (!Object.hasOwn(g, key) && Object.keys(g).length >= 64) return false;
      g[key] = (Number(g[key]) || 0) + add;
    }
    dirty = true;
    return true;
  }
  /** The funnel counts of the newest `n` days held, newest first: [{ day, funnel }]. */
  function funnelDays(n = 14) {
    return [...days.keys()].sort().reverse().slice(0, Math.max(1, n)).map((k) => ({ day: k, funnel: cloneJson(days.get(k).funnel || {}) }));
  }

  function report({ days: n = 2, top = 15 } = {}) {
    const keys = [...days.keys()].sort().reverse().slice(0, n);
    return {
      generatedAt: new Date().toISOString(),
      detection: { crawlerDistinctPaths: o.crawlerDistinctPaths, windowMs: o.windowMs, classes: CLASSES, note: "ips and payers are salted sha256 prefixes; never addresses" },
      payersKnown: payers.size,
      days: keys.map((k) => {
        const r = days.get(k);
        const crawlers = Object.values(r.crawlers).map((c) => ({ ...c, verdict: c.indexer ? (c.wanted ? "known-indexer (wanted)" : "known-bot") : c.distinctPaths >= o.crawlerDistinctPaths ? "catalog-walker" : "discovery-only" })).sort((a, b) => b.requests - a.requests).slice(0, top * 2);
        return {
          day: r.day, total: r.total, distinctIps: r.distinctIps, classes: r.classes,
          shares: Object.fromEntries(Object.entries(r.classes).map(([c, v]) => [c, r.total ? Number((v / r.total).toFixed(3)) : 0])),
          discovery: topN(r.discovery, top), indexers: topN(r.indexers, top),
          rails: railSummary(r.rails),
          byClass: Object.fromEntries(Object.entries(r.byClass).map(([c, b]) => [c, { paths: topN(b.paths, top), uas: topN(b.uas, top), ips: topN(b.ips, top) }])),
          crawlers,
        };
      }),
    };
  }
  /**
   * The AI agents' trend over the newest `days` days held (newest first):
   * per day the AI classes' requests and page reads by kind, per agent its
   * totals and daily series, and the pages read most over the window and by
   * each agent. Counts only. Operator view (/__operator/traffic.json).
   */
  function aiReport({ days: n = 30, top = 20 } = {}) {
    const keys = [...days.keys()].sort().reverse().slice(0, Math.max(1, n));
    const kinds = Object.keys(AI_CLASS_OF_KIND);
    const agents = new Map();
    const pages = {};
    const daily = keys.map((k) => {
      const r = days.get(k);
      const ai = r.ai || { agents: {}, pages: {} };
      const byKind = Object.fromEntries(kinds.map((x) => [x, { requests: 0, pages: 0 }]));
      for (const [name, a] of Object.entries(ai.agents || {})) {
        const kind = kinds.includes(a.kind) ? a.kind : "training";
        byKind[kind].requests += Number(a.requests) || 0; byKind[kind].pages += Number(a.pages) || 0;
        const t = agents.get(name) || { name, kind, requests: 0, pages: 0, markdown: 0, quotes: 0, errors: 0, paths: {}, series: [] };
        t.requests += Number(a.requests) || 0; t.pages += Number(a.pages) || 0; t.markdown += Number(a.markdown) || 0; t.quotes += Number(a.quotes) || 0; t.errors += Number(a.errors) || 0;
        for (const [p, v] of Object.entries(a.paths || {})) t.paths[p] = (t.paths[p] || 0) + (Number(v) || 0);
        t.series.push({ day: k, requests: Number(a.requests) || 0, pages: Number(a.pages) || 0 });
        agents.set(name, t);
      }
      for (const [p, v] of Object.entries(ai.pages || {})) pages[p] = (pages[p] || 0) + (Number(v) || 0);
      const classes = r.classes || {};
      const aiRequests = (Number(classes["ai-agent"]) || 0) + (Number(classes["ai-crawler"]) || 0);
      return {
        day: k, total: Number(r.total) || 0,
        aiAgent: Number(classes["ai-agent"]) || 0, aiCrawler: Number(classes["ai-crawler"]) || 0, human: Number(classes.human) || 0,
        aiShare: r.total ? Number((aiRequests / r.total).toFixed(3)) : 0,
        pages: Object.values(byKind).reduce((x, y) => x + y.pages, 0),
        byKind,
      };
    });
    return {
      window: { days: keys.length, from: keys.at(-1) || null, to: keys[0] || null },
      agentsListed: AI_AGENTS.length,
      note: "counts only, by listed agent name and page path; an agent is named from its User-Agent token, which a client can copy",
      daily,
      agents: [...agents.values()].sort((a, b) => b.requests - a.requests).map(({ paths, series, ...t }) => ({ ...t, topPages: topN(paths, Math.min(top, 10)), series })),
      topPages: topN(pages, top),
    };
  }
  const summaryLine = (day = dayOf(Date.now() - 864e5)) => { const r = days.get(day); if (!r) return null; const rails = railSummary(r.rails); return `[traffic] ${day} total=${r.total} ` + CLASSES.map((c) => `${c}=${Number(r.classes?.[c]) || 0}`).join(" ") + ` distinctIps=${r.distinctIps} crawlers=${Object.keys(r.crawlers).length}` + Object.entries(rails).map(([k, v]) => ` rail.${k}=${v.paid}/${v.attempts}paid,${v.distinctPayers}payers`).join(""); };
  return { record, report, aiReport, persist, load, summaryLine, flush, bumpFunnel, funnelDays, ready: () => ready, backend: usePg ? "pg" : "file", _days: days, _payers: payers };
}

/** Counts only: attempts, paid, refused, errored, distinct payers and paid
 *  calls per payer, per rail. Never the payer hashes themselves. */
export function railSummary(rails) {
  const out = {};
  for (const [k, v] of Object.entries(rails || {})) {
    const distinctPayers = Object.keys(v.payers || {}).length;
    out[k] = { attempts: v.attempts, paid: v.paid, refused: v.refused, errored: v.errored, distinctPayers, paidPerPayer: distinctPayers ? Number((v.paid / distinctPayers).toFixed(2)) : null, paidRate: v.attempts ? Number((v.paid / v.attempts).toFixed(3)) : null };
  }
  return out;
}

/** Express middleware: classes every response as it finishes. `payerOf(req, res)`
 *  returns the paying wallet when the response settled (used only hashed). */
export function trafficMiddleware(store, { payerOf = () => null, log = console.log } = {}) {
  let lastDay = new Date().toISOString().slice(0, 10);
  const timer = setInterval(() => {
    store.persist();
    const today = new Date().toISOString().slice(0, 10);
    if (today !== lastDay) { const line = store.summaryLine(lastDay); if (line) log(line); lastDay = today; }
  }, DEFAULTS.persistMs);
  timer.unref?.();
  return (req, res, next) => {
    responseOn(res, "finish", () => {
      try {
        const hadPayment = !!(req.headers["payment-signature"] || req.headers["x-payment"] || /^(Payment|Bearer a402_)/i.test(String(req.headers.authorization || "")));
        const hadPow = !!req.headers["x-pow-solution"];
        // A starter balance's call (src/credits-starter.js) is promotional credit, never a paid receipt.
        const paidReceipt = res.statusCode < 300 && req.creditsStarter !== true && !!(res.getHeader("payment-response") || res.getHeader("payment-receipt") || res.getHeader("x-credits-balance") || req.creditsSettled || req.mppTempoCredential || req.stripeSettled || req.lightningSettled);
        let payer = null; try { payer = paidReceipt ? payerOf(req, res) : null; } catch { payer = null; }
        store.record({ ip: req.ip, ua: req.headers["user-agent"], path: req.originalUrl || req.url, method: req.method, status: res.statusCode, accept: req.headers.accept, hadPayment, hadPow, paidReceipt, payer, rail: railOf(req), powAccepted: res.getHeader("x-pow-accepted") === "true", contentType: res.getHeader("content-type") });
      } catch { /* classification never breaks a response */ }
    });
    next();
  };
}
