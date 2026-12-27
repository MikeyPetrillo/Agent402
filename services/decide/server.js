// The decide service: a separate Railway service that owns the decision
// index and (from phase 2) plan building. It never settles a payment and
// never sits in the paid-call path of any other route: the main app verifies
// payment, then calls this service over the private network with a timeout.
//
// Env:
//   PORT                     listen port
//   DECIDE_INTERNAL_TOKEN    shared secret with the main app (both directions)
//   DECIDE_SOURCE_URL        main app base, e.g. http://agent402.railway.internal:8080
//   DECIDE_DATABASE_URL      Postgres (falls back to DATABASE_URL); unset = memory only
//   OPENAI_API_KEY           embeddings
//   TYPESAFE_API_KEY         fit judging by the judgment model (DECIDE_TYPESAFE_API_KEY wins)
//   DECIDE_SYNC_MS           index sync period (default 30 min)
//   DECIDE_SYNC_RETRY_MS     first wait before a sync is run again while the index cannot serve yet
//                            (default 30 s; it doubles to at most 5 min)

import http from "node:http";
import pg from "pg";
import { createHash, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ToolIndex } from "./tool-index.js";
import { withSellerProvidedNote } from "../../src/listing-text.js";
import { PgToolStore, MemoryToolStore } from "./tool-store.js";
import { migrate, whileConnecting } from "./migrations.js";
import { syncIndex, loadIndex } from "./sync.js";
import { embedTexts, embedBudgetStatus, EMBED_MODEL } from "./embed.js";
import { companyOfModel } from "../../src/provider-regions.js";
import { runGoogleCloudOnly } from "../../src/google-cloud-only.js";
import { decideConfig } from "../../src/decide/config.js";
import { makeLlm, judgeText, plannerVersion } from "./llm.js";
import { planShape } from "../../src/decide/plan-shape.js";
import { dbSsl } from "../../src/db-ssl.js";
import { makeJevJudge } from "./jev.js";
import { buildDecision, parseDecideInput, cacheKeyFor } from "./planner.js";
import { MemoryDecisionStore, PgDecisionStore, makeGate, makeDecisionCache } from "./decision-store.js";
import { randomUUID } from "node:crypto";
import { Reliability, persistReliability } from "./reliability.js";

const PORT = Number(process.env.PORT) || 8090;
const TOKEN = String(process.env.DECIDE_INTERNAL_TOKEN || "");
const SOURCE = String(process.env.DECIDE_SOURCE_URL || "").replace(/\/+$/, "");
const DB_URL = process.env.DECIDE_DATABASE_URL || process.env.DATABASE_URL || "";
const SYNC_MS = Number(process.env.DECIDE_SYNC_MS) || 30 * 60_000;
const SYNC_RETRY_MS = Number(process.env.DECIDE_SYNC_RETRY_MS) || 30_000;
const MAX_BODY = 16 * 1024;

export const state = { index: new ToolIndex(), store: null, pool: null, lastSync: null, syncing: false, bootedAt: Date.now(), loadedRows: 0,
  // While the boot load runs: { since, rows }. Null before it starts and once it has finished.
  loading: null,
  decisions: new MemoryDecisionStore(), reliability: new Reliability(), llm: null, jev: null, gate: makeGate(Number(process.env.DECIDE_MAX_CONCURRENT) || 4, Number(process.env.DECIDE_MAX_QUEUE) || 16),
  cache: makeDecisionCache(decideConfig().cacheTtlMs),
  // The prompt templates and model ids that write plans, hashed once at boot.
  plannerVersion: plannerVersion(decideConfig()) };

const newDecisionId = () => `dec_${randomUUID().replace(/-/g, "").slice(0, 24)}`;

/** Build (or reuse from cache) a decision. A cache hit is a new decision with
 *  its own id: the caller paid for it, so it is recorded like any other. */
/** Ready once the index has loaded rows or completed a sync, and never while
 *  the boot load is still running: before that a decision would be an empty or
 *  partial plan sold as an answer. */
export const isReady = () => !state.loading && (state.loadedRows > 0 || state.lastSync?.complete === true);
/** The refusal every route that reads the index gives until it can serve: a
 *  503 with a Retry-After, marked `loading` so the main app can say why. The
 *  main app answers its buyer 503, not charged. */
export const LOADING_RETRY_AFTER_S = 30;
const stillLoading = () => Object.assign(new Error("the decision index is still loading - retry shortly"), { statusCode: 503, retryAfter: LOADING_RETRY_AFTER_S, loading: true });

/** `fresh` plans without reading the cache (a re-plan is bought to see current
 *  prices and reliability); its result still refreshes the cache. */
export async function decide(body, { now = Date.now(), fresh = false } = {}) {
  if (!isReady()) throw stillLoading();
  const input = parseDecideInput(body);
  // The caller's own deadline: past it the main app has already answered (503,
  // not charged), so any work still queued here would be spend for nothing.
  const callerDeadline = Number.isFinite(Number(body?.deadlineAt)) ? Number(body.deadlineAt) : Infinity;
  const late = () => Object.assign(new Error("decision deadline passed"), { statusCode: 503 });
  if (Date.now() >= callerDeadline) throw late();
  const cfg = decideConfig();
  // Companies whose models the caller's place is not served (the main app
  // names them): the plan is made without them and kept apart from the others.
  const avoid = ["openai", "anthropic"].filter((c) => Array.isArray(body?.avoidModelsOf) && body.avoidModelsOf.includes(c));
  const usable = (model) => !avoid.includes(companyOfModel(model));
  const models = [cfg.model, cfg.modelFallback];
  const key = cacheKeyFor(input.task, input.constraints, input.depth) + avoid.map((c) => `:${c}`).join("");
  let result = fresh ? null : state.cache.get(key, now);
  let cached = false;
  const meter = [];
  const t0 = Date.now();
  if (result) {
    result = { ...structuredClone(result), decisionId: newDecisionId() };
    cached = true;
  } else {
    const llm = state.llm || (state.llm = makeLlm({ models }));
    // Entered inside the gate: a queued plan starts in another call's scope.
    const held = body?.googleCloudOnly === true ? runGoogleCloudOnly : (fn) => fn();
    result = await state.gate.run(() => Date.now() >= callerDeadline - 500 ? Promise.reject(late()) : held(() => buildDecision(input, {
      index: state.index,
      embed: (t, o) => (usable(EMBED_MODEL) ? embedTexts(t, o) : Promise.reject(new Error("the embedding model is not served where the caller is"))),
      meter,
      llm: avoid.length ? { call: (s, u, o = {}) => llm.call(s, u, { ...o, only: (o.only || models).filter(usable) }) } : llm,
      judge: (state.jev || (state.jev = makeJevJudge())).judge,
      choose: (t, items, o) => state.jev.choose(t, items, { ...o, textOf: judgeText }),
      checkParams: (t, items, o) => state.jev.checkParams(t, items, { ...o, textOf: judgeText }),
      reliability: (id) => state.reliability.get(id),
      cfg: usable(cfg.modelFallback) ? cfg : { ...cfg, modelFallback: "" }, now,
      deadline: Math.min(now + cfg.budgetMs[input.depth], callerDeadline - 500),
    })));
    if (!result.partial) state.cache.set(key, result, now);
  }
  const { _rankingLog, _shapeMeta, ...pub } = result;
  const cost = summarizeCost(meter, { cached, depth: input.depth, ms: Date.now() - t0, partial: !!result.partial });
  // The plan's shape (no text) and the planner version: kept past the task
  // text's retention, and handed to the main app for its run records.
  const shape = planShape(pub.plan, { gaps: pub.gaps, ...(_shapeMeta || {}) });
  const synthetic = body.synthetic === true;
  // The planner version names the harness that built this plan.
  const pv = `${state.plannerVersion}:${pub.harness?.id || "base"}`;
  await state.decisions.save(pub, { constraints: input.constraints, cacheKey: key, payer: body.payer || null, rail: body.rail || null, priceUsd: Number(body.priceUsd) || 0, rankingLog: _rankingLog || [], cost, plannerVersion: pv, shape, synthetic });
  return { ...pub, cached, plannerVersion: pv, shape };
}

/** The private network, loopback, or an explicit sslmode=disable: no TLS. */
export function plainDbConnection(url) {
  try {
    const u = new URL(url);
    return /\.railway\.internal$/.test(u.hostname) || ["localhost", "127.0.0.1", "::1", "[::1]"].includes(u.hostname) || u.searchParams.get("sslmode") === "disable";
  } catch { return false; }
}

/** pg `ssl` option for the decide database: no TLS on the private network or
 *  loopback (plainDbConnection), otherwise the main app's rule (src/db-ssl.js):
 *  a public host must present a verified certificate. */
export function decideDbSsl(url) {
  return plainDbConnection(url) ? false : dbSsl(url);
}

/** One decision's serving cost, from the meter. Kept with the decision in the
 *  service's own store; never part of the response the main app forwards. */
export function summarizeCost(meter, { cached = false, depth = "", ms = 0, partial = false } = {}) {
  const llm = meter.filter((m) => m.stage !== "embed_query");
  const emb = meter.filter((m) => m.stage === "embed_query");
  const sum = (a, k) => a.reduce((t, m) => t + (Number(m[k]) || 0), 0);
  return {
    depth, cached, partial, ms,
    modelCalls: llm.filter((m) => m.outcome !== "skipped_no_budget").length,
    fallbackUsed: llm.some((m) => m.attempt > 0 && m.outcome === "ok"),
    failedAttempts: llm.filter((m) => m.outcome !== "ok" && m.outcome !== "skipped_no_budget").map((m) => `${m.stage}:${m.model}:${m.outcome}`),
    promptTokens: sum(llm, "promptTokens"), completionTokens: sum(llm, "completionTokens"), cachedTokens: sum(llm, "cachedTokens"),
    modelUsd: Math.round(sum(llm, "costUsd") * 1e8) / 1e8,
    modelUsdUnknown: llm.some((m) => m.outcome === "ok" && m.costUsd === null),
    embedTokens: sum(emb, "tokens"),
    calls: meter,
  };
}

function tokenOk(req) {
  if (TOKEN.length < 24) return false;
  // Both sides hashed first, so the compare's time says nothing about either length.
  const digest = (v) => createHash("sha256").update(String(v)).digest();
  return timingSafeEqual(digest(String(req.headers.authorization || "").replace(/^Bearer\s+/i, "")), digest(TOKEN));
}

// The shared token is only ever sent over TLS or the private network.
export function safeInternalUrl(u) {
  try {
    const x = new URL(u);
    if (x.protocol === "https:") return true;
    return x.protocol === "http:" && (/\.railway\.internal$/.test(x.hostname) || x.hostname === "127.0.0.1" || x.hostname === "localhost");
  } catch { return false; }
}

async function source(cursor = null) {
  if (!safeInternalUrl(SOURCE)) throw new Error("DECIDE_SOURCE_URL must be https or a private-network address");
  // The cursor of the last complete sync: the main app answers with the rows
  // changed since (or the whole index when it does not know the cursor).
  const since = typeof cursor === "string" && cursor ? `?since=${encodeURIComponent(cursor)}` : "";
  const res = await fetch(`${SOURCE}/__internal/decide/tools.ndjson${since}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
    signal: AbortSignal.timeout(10 * 60_000),
  });
  if (!res.ok) throw Object.assign(new Error(`index source HTTP ${res.status}`), { status: res.status, retryAfterS: Number(res.headers.get("retry-after")) || null });
  return res.body;
}

/** The wait before a sync is run again while the index cannot serve yet: `base`
 *  after the first one that left it so, doubling to at most 5 minutes. */
export const syncRetryMs = (tries, base = SYNC_RETRY_MS) => Math.min(300_000, base * 2 ** Math.min(Math.max(0, tries - 1), 10));
// One pending early sync at a time: a later one replaces it.
let againTimer = null, notReadyTries = 0;
function syncAgainIn(ms) {
  clearTimeout(againTimer);
  againTimer = setTimeout(runSync, ms);
  againTimer.unref();
}

export async function runSync() {
  // Never beside the boot load: a sync reads and writes the index the load is still filling.
  if (state.loading || state.syncing || !SOURCE || TOKEN.length < 24) return null;
  state.syncing = true;
  let again = null;
  try {
    state.lastSync = await syncIndex({ index: state.index, store: state.store, source, embed: (t) => embedTexts(t), cursor: state.cursor || null });
    // Kept only from a sync that completed (store writes included); any other
    // outcome sends no cursor next time, so the next export is the whole index.
    state.cursor = state.lastSync.complete ? state.lastSync.cursor : null;
    console.log("[decide] sync", JSON.stringify(state.lastSync));
  } catch (e) {
    state.lastSync = { error: String(e?.message || e).slice(0, 200), at: Date.now() };
    // The source refused before it streamed anything (still loading, or busy):
    // nothing was read, so the cursor of the last complete sync still holds.
    // Any other failure sends no cursor next time (the whole index).
    if (!(e?.status === 503 || e?.status === 429)) state.cursor = null;
    console.warn("[decide] sync failed:", state.lastSync.error);
    // The main app answers 503 while its index is still loading: try again
    // soon rather than at the next full period (bounded, at most 5 minutes).
    if (e?.status === 503 || e?.status === 429) again = Math.min(300, Math.max(15, e.retryAfterS || 30)) * 1000;
  } finally {
    state.syncing = false;
  }
  // A first boot on an empty store has nothing to serve until one sync
  // completes. One that failed (the main app restarting in the same deploy)
  // or was cut short is run again soon, not at the next full period.
  if (isReady()) notReadyTries = 0;
  else again ??= syncRetryMs(++notReadyTries);
  if (again !== null) syncAgainIn(again);
  return state.lastSync;
}

function send(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  // A plan that carries outside tools' envelopes states their note once (src/listing-text.js).
  res.end(JSON.stringify(withSellerProvidedNote(obj)));
}

async function readJson(req) {
  let n = 0; const chunks = [];
  for await (const c of req) { n += c.length; if (n > MAX_BODY) throw Object.assign(new Error("body too large"), { statusCode: 413 }); chunks.push(c); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { throw Object.assign(new Error("invalid JSON"), { statusCode: 400 }); }
}

// Process memory in MB, so the health output shows where the footprint goes.
const memoryMb = () => { const u = process.memoryUsage(); return { rssMb: Math.round(u.rss / 1048576), heapUsedMb: Math.round(u.heapUsed / 1048576), externalMb: Math.round(u.external / 1048576), arrayBuffersMb: Math.round(u.arrayBuffers / 1048576) }; };
export const routes = {
  // Public health says only that the service is up; details need the token.
  // Liveness by default; `?ready=1` answers 503 until the index can serve.
  "GET /health": async (req) => (/[?&]ready=1\b/.test(req.url) && !isReady() ? Promise.reject(Object.assign(new Error("not ready"), { statusCode: 503 })) : tokenOk(req)
    ? { ok: true, ready: isReady(), loading: state.loading ? { rows: state.loading.rows, seconds: Math.round((Date.now() - state.loading.since) / 1000) } : null, rows: state.index.size, vectors: state.index.vectors.count, lastSync: state.lastSync, memory: memoryMb(), embed: embedBudgetStatus(), db: !!state.pool, gate: state.gate.stats(), llm: state.llm?.stats() || null, cached: state.cache.size() }
    : { ok: true }),
  "POST /internal/search": async (req) => {
    const b = await readJson(req);
    if (state.loading) throw stillLoading(); // a search of a part of the index is not an answer
    const query = String(b.query || "").slice(0, 500);
    if (!query) throw Object.assign(new Error('"query" is required'), { statusCode: 400 });
    let queryVec = null;
    try { [queryVec] = await embedTexts([query]); } catch { /* lexical-only */ }
    const r = state.index.search({ query, queryVec, constraints: b.constraints || {}, k: Math.min(50, Number(b.k) || 20) });
    return { mode: r.mode, candidates: r.candidates, hits: r.hits.map((h) => ({ id: h.id, rrf: h.rrf, slug: h.row.slug, seller: h.row.seller, firstParty: h.row.firstParty, priceUsd: h.row.priceUsd, name: h.row.name })) };
  },
  "POST /internal/sync": async () => runSync(),
  "POST /internal/decide": async (req) => decide(await readJson(req)),
  // Observations from the main app: execute outcomes (source "execution") and
  // buyer reports (source "feedback", already bound to the buyer's token).
  "POST /internal/observations": async (req) => {
    const b = await readJson(req);
    const list = Array.isArray(b.observations) ? b.observations.slice(0, 64) : [];
    let accepted = 0;
    for (const o of list) if (state.reliability.record({ toolId: o?.toolId, ok: o?.ok === true, latencyMs: Number(o?.latencyMs), source: o?.source, by: typeof o?.by === "string" ? o.by : null })) accepted++;
    return { accepted };
  },
  "POST /internal/decision-cost": async (req) => {
    const b = await readJson(req);
    return { decisionId: String(b.decisionId || ""), cost: await state.decisions.getCost(String(b.decisionId || "")) };
  },
  // A saved decision planned again on its own task, constraints and depth
  // (POST /api/decide/execute with replan): a new decision with its own id,
  // recorded like any other. The task text never leaves this service.
  "POST /internal/replan": async (req) => {
    const b = await readJson(req);
    const saved = await state.decisions.get(String(b.decisionId || ""));
    if (!saved?.result?.task) throw Object.assign(new Error("unknown decision"), { statusCode: 404 });
    return decide({ task: saved.result.task, constraints: saved.constraints || {}, depth: saved.result.depth, payer: b.payer, rail: b.rail, priceUsd: b.priceUsd, synthetic: b.synthetic === true, avoidModelsOf: b.avoidModelsOf, googleCloudOnly: b.googleCloudOnly, deadlineAt: b.deadlineAt }, { fresh: true });
  },
  "POST /internal/decision": async (req) => {
    const b = await readJson(req);
    const d = await state.decisions.get(String(b.decisionId || ""));
    if (!d) throw Object.assign(new Error("unknown decision"), { statusCode: 404 });
    return d;
  },
};

export function handler(req, res) {
  const key = `${req.method} ${req.url.split("?")[0]}`;
  // Own keys only: a request must never reach an inherited property.
  const fn = Object.hasOwn(routes, key) && typeof routes[key] === "function" ? routes[key] : null;
  if (!fn) return send(res, 404, { error: "Not found" });
  if (key !== "GET /health" && !tokenOk(req)) return send(res, 404, { error: "Not found" });
  fn(req).then((out) => send(res, 200, out)).catch((e) => {
    if (e.retryAfter) res.setHeader("Retry-After", String(e.retryAfter));
    if (!e.statusCode) console.warn("[decide] handler error:", String(e?.stack || e).slice(0, 400));
    send(res, e.statusCode || 500, { error: e.statusCode ? e.message : "internal error", ...(e.statusCode && e.loading === true ? { loading: true } : {}) });
  });
}

/** The service listens or fails within this long of the process starting:
 *  inside the 90 s Railway waits for this service's /health (a setting on the
 *  service, not in .railway/railway.ts). The database setup has to finish
 *  inside it, so a boot that cannot reach its database fails the deploy and
 *  the previous build keeps serving. The index load does not have to: see
 *  LISTEN_BEFORE_END_MS. */
export const BOOT_MS = 75_000;
/** A load that finishes in time is waited for, so the service listens with
 *  its index and the previous build serves until then (no gap in a deploy).
 *  A load still running this long before the boot's end stops being waited
 *  for: the service listens, /health answers, every route that reads the
 *  index answers 503 "still loading" with a Retry-After, and the load runs on
 *  for as long as it takes. On 2026-12-25 a load of 242,492 rows needed more
 *  than the 72 s it was given and failed the deploy, though the same load
 *  finished on the next boot. */
export const LISTEN_BEFORE_END_MS = 5_000;
/** The least time the load is waited for, whatever the steps before it used
 *  (and never past a second before the boot's end): a database that answered
 *  late still gets its read, so an empty or small store is loaded before the
 *  service listens. */
export const BOOT_LOAD_MIN_MS = 5_000;
/** The boot load reads the whole table, a page at a time, and can meet a cold
 *  or busy database: each page gets longer than the pool's statement limit,
 *  and another try. There is no limit on the whole load: a page that keeps
 *  failing ends it (and the process, with why), a slow one does not. */
export const BOOT_LOAD = Object.freeze({ statementMs: 25_000, tries: 3, pageRows: 1000 });
/** One progress line per this long while the load runs, never one per row. */
export const LOAD_PROGRESS_MS = 10_000;

/** Listen by `endAt`, or reject naming the step it was on. Resolves once the
 *  service listens, with `{ server, loaded }`: `loaded` settles when the index
 *  load does (already settled when the load finished before `listenAt`), and
 *  rejects with the load's own failure. Past `endAt` with nothing listening,
 *  nothing listens. */
export async function boot({ endAt = Date.now() + BOOT_MS, listenAt = endAt - LISTEN_BEFORE_END_MS, loadLimits = BOOT_LOAD, progressMs = LOAD_PROGRESS_MS } = {}) {
  const at = { step: "starting" };
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the service did not finish booting in time (${at.step})`)), Math.max(0, endAt - Date.now()));
  });
  try { return await Promise.race([bootSteps(endAt, at, { listenAt, loadLimits, progressMs }), late]); } finally { clearTimeout(timer); }
}

/** The index load, started and not waited for. Its progress is on
 *  `state.loading` while it runs and logged once per `progressMs`. */
function startLoad(loadLimits, progressMs) {
  const loading = state.loading = { since: Date.now(), rows: 0 };
  const every = setInterval(() => console.log(`[decide] loading the index: ${loading.rows} rows after ${Math.round((Date.now() - loading.since) / 1000)} s`), progressMs);
  every.unref();
  const done = loadIndex({ index: state.index, store: state.store, limits: { ...loadLimits, totalMs: Infinity }, progress: loading }).then((n) => {
    state.loadedRows = n;
    state.loading = null;
    console.log(`[decide] loaded ${n} rows, ${state.index.vectors.count} vectors in ${Math.round((Date.now() - loading.since) / 1000)} s`);
    return n;
  });
  // The interval ends either way. A failed load leaves `state.loading` set, so
  // nothing reads the part that loaded in the moment before the process ends.
  done.then(() => clearInterval(every), () => clearInterval(every));
  return done;
}

async function bootSteps(endAt, at, { listenAt, loadLimits, progressMs }) {
  at.step = "opening the database";
  if (DB_URL) {
    // A statement that runs long here holds a connection on a database the
    // main app shares, so every statement is bounded
    // (the boot load's pages by BOOT_LOAD).
    state.pool = new pg.Pool({ connectionString: DB_URL, max: 5, connectionTimeoutMillis: 20_000, statement_timeout: 15_000, ssl: decideDbSsl(DB_URL) });
    // An idle connection the database drops is replaced on the next use.
    state.pool.on("error", (e) => console.warn("[decide] database connection lost:", String(e?.message || e).slice(0, 120)));
    // A database restarting or not reachable yet is tried again, inside endAt.
    await whileConnecting(() => migrate(state.pool), endAt);
    state.store = new PgToolStore(state.pool);
    state.decisions = new PgDecisionStore(state.pool);
  } else {
    state.store = new MemoryToolStore();
    console.warn("[decide] no database configured: index lives in memory only");
  }
  if (state.pool) {
    const { rows } = await whileConnecting(() => state.pool.query({ text: "SELECT tool_id, successes, failures, fb_successes, fb_failures, latency_p95_ms, last_success_at FROM decide_tool_reliability", query_timeout: 20_000 }), endAt);
    state.reliability.load(rows);
    setInterval(() => {
      const dirty = state.reliability.takeDirty();
      if (dirty.length) persistReliability(state.pool, dirty).catch((e) => console.warn("[decide] reliability flush failed:", String(e?.message || e).slice(0, 120)));
    }, 60_000).unref();
    // Retention: decisions carry task text and payer ids. Keep 30 days.
    const prune = () => state.decisions.prune(30).then((r) => { if (r.decisions || r.feedback) console.log("[decide] pruned", JSON.stringify(r)); }).catch((e) => console.warn("[decide] prune failed:", String(e?.message || e).slice(0, 120)));
    setTimeout(prune, 60_000).unref();
    setInterval(prune, 24 * 3_600_000).unref();
  }
  at.step = "loading the index";
  const loaded = startLoad(loadLimits, progressMs);
  loaded.catch(() => {}); // handled by whoever awaits `loaded`; never an unhandled rejection
  // The load, or the moment to stop waiting for it, whichever is first. A load
  // that fails while it is waited for fails the boot: nothing listens.
  let wait;
  const waitTo = Math.max(listenAt, Math.min(Date.now() + BOOT_LOAD_MIN_MS, endAt - 1_000));
  const inTime = await Promise.race([loaded.then(() => true), new Promise((r) => { wait = setTimeout(r, Math.max(0, waitTo - Date.now()), false); })]);
  clearTimeout(wait);
  if (Date.now() >= endAt) return null; // boot() has already failed
  at.step = "listening";
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(PORT, resolve); });
  console.log(inTime ? `[decide] listening on ${PORT}` : `[decide] listening on ${PORT} while the index loads (${state.loading?.rows ?? 0} rows so far): requests are answered 503 with a Retry-After until it has`);
  // An index with rows serves them while the first sync waits a moment; an
  // empty one (a first boot) has nothing to serve, so it fills itself at once.
  // Either way the first sync follows the load, never beside it.
  loaded.then((n) => { setTimeout(runSync, n > 0 ? 15_000 : 0).unref(); }, () => {});
  setInterval(runSync, SYNC_MS).unref();
  return { server, loaded };
}

/** Boot as the process does: a boot that fails, and a load that fails after
 *  the service listens, both end the process with why. */
export function start(opts) {
  return boot(opts).then(
    (b) => b.loaded.then(() => b, (e) => { console.error("[decide] the index load failed, so the service stops:", e); process.exit(1); }),
    (e) => { console.error("[decide] boot failed:", e); process.exit(1); },
  );
}

const isMain = (() => { try { return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url; } catch { return false; } })();
if (isMain) {
  // The health wait runs from the container's start, so the bound counts from
  // the process's, imports included.
  start({ endAt: Date.now() - Math.round(process.uptime() * 1000) + BOOT_MS });
}
