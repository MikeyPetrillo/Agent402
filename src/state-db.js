// Shared state in Postgres: the stores that lived as files on the /data volume.
//
// A service with a volume cannot run two deployments at once, so every deploy
// is a window with no container. Moving the volume's stores into Postgres is
// what lets the old and the new container overlap. This module is the one
// connection and the four generic shapes the file stores map onto:
//
//   documents   one JSON body per name (the whole-file JSON stores)
//   records     one JSON body per (collection, id) (the one-file-per-record dirs)
//   log_lines   append-only lines per stream (the NDJSON logs)
//   leases      a named lease one process holds at a time (the scheduled loops,
//               which must not run twice while two containers overlap)
//
// STATE_DATABASE_URL names the database and is the switch: unset, every call
// reports `enabled: false` and the callers keep their file or in-memory
// behaviour, so a deploy of this code changes nothing until the operator sets
// it (to the same Postgres DATABASE_URL already points at, by design). There
// is deliberately no fallback to DATABASE_URL: the cutover is a variable the
// operator sets, never a merge. Tables live in the `state` schema
// (STATE_DB_SCHEMA; tests use one schema per run and drop it).
//
// TLS follows src/db-ssl.js: relaxed on Railway's private mesh, verified and
// fail-closed on any public host.
import pg from "pg";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, createHash } from "node:crypto";
import { dbSsl } from "./db-ssl.js";
import { runAsJob } from "./active-jobs.js";
import { envPositive as envMs } from "./env-num.js";
import { withLoopDeadline } from "./loop-deadline.js";

const { Pool } = pg;
const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,40}$/;
const NAME_MAX = 200;

export function stateDbUrl(env = process.env) {
  return String(env.STATE_DATABASE_URL || "").trim();
}
export function stateDbSchema(env = process.env) {
  const s = String(env.STATE_DB_SCHEMA || "state").trim();
  if (!SCHEMA_RE.test(s)) throw new Error(`STATE_DB_SCHEMA must match ${SCHEMA_RE}`);
  return s;
}
export function stateDbEnabled(env = process.env) {
  return Boolean(stateDbUrl(env));
}

let pool = null;
let ready = null;
let schemaName = null;
// lastError is the last failure of any kind (the operator's clue); connFault
// is a connection-class failure (refused, reset, terminated, timed out) or a
// failed schema setup since the last good statement, which is what turns the
// status word "degraded". A constraint violation is the caller's answer, not
// an outage, so it never flips the word.
let lastError = null;
let connFault = false;

const CONN_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "ECONNABORTED",
  "57P01", "57P02", "57P03", "57014", "53300", "25P03", "LEASE_ACQUIRE_TIMEOUT",
]);
const CONN_MSG = /Connection terminated|terminating connection|Query read timeout|timeout exceeded when trying to connect|encountered a connection error|not queryable|Connection ended/i;
/** True for a failure that says the database is unreachable, hung or cut off (not a refusal of the statement). */
export function isConnectionError(e) {
  if (!e) return false;
  const code = String(e.code || "");
  if (CONN_CODES.has(code) || /^08/.test(code)) return true;
  return CONN_MSG.test(String(e.message || e));
}
// A connection-class failure's class: the error code (a driver or Postgres
// code), else a short label for the message shape. Never the message itself,
// so no host, user or connection string can reach a status view.
const CONN_MSG_CLASSES = [
  [/timeout exceeded when trying to connect/i, "connect-timeout"],
  [/Query read timeout/i, "read-timeout"],
  [/Connection terminated|terminating connection/i, "terminated"],
  [/Connection ended/i, "ended"],
  [/not queryable/i, "not-queryable"],
  [/encountered a connection error/i, "connection-error"],
];
/** A failure's class for the operator view: a code, a message-shape label, "statement" or "other". Never the message. */
export function stateDbErrorClass(e) {
  if (!e) return "other";
  const code = String(e.code || "");
  if (CONN_CODES.has(code) || /^08/.test(code)) return code;
  const msg = String(e.message || e);
  for (const [re, label] of CONN_MSG_CLASSES) if (re.test(msg)) return label;
  if (/^[0-9A-Z]{5}$/.test(code)) return "statement";
  return "other";
}
let lastConnFault = null; // { class, at, source }: the cause of the last connection-class failure
function noteFailure(e, source = "statement") {
  lastError = String(e?.message || e).slice(0, 160);
  if (isConnectionError(e)) { lastConnFault = { class: stateDbErrorClass(e), at: Date.now(), source }; markConnFault(); }
}
// While a connection-class failure stands, one cheap read every
// STATE_DB_RECOVERY_PROBE_MS (default 2 s) finds the moment the database
// answers again, so the recovery below does not wait for some store's own
// timer to send the next statement. At most one check is in flight; the
// checks stop at the first good statement and when the pool closes.
let probeTimer = null;
let probing = false;
let probeRuns = 0;
/** Tests only: how many recovery checks have been sent. */
export function __recoveryProbeRuns() { return probeRuns; }
function markConnFault() {
  connFault = true;
  if (probeTimer || !pool) return;
  probeTimer = setInterval(() => {
    if (!connFault || !pool) { clearInterval(probeTimer); probeTimer = null; return; }
    if (probing) return;
    probing = true;
    probeRuns++;
    stateQuery("SELECT 1").catch(() => {}).finally(() => { probing = false; });
  }, envMs("STATE_DB_RECOVERY_PROBE_MS", 2_000));
  probeTimer.unref?.();
}
function noteSuccess() {
  if (!connFault) return;
  connFault = false;
  if (probeTimer) { clearInterval(probeTimer); probeTimer = null; }
  // The database answered again after a connection-class failure: wake the
  // stores that wait on a backoff (a held save, a background re-read), so
  // recovery does not wait out their longest delay.
  for (const fn of recoveryListeners) setImmediate(() => { try { fn(); } catch { /* a listener never breaks a query */ } });
}
const recoveryListeners = new Set();
/** Call `fn` (once per recovery, on the next turn) when a statement succeeds after a connection-class failure. Returns an unsubscribe. */
export function onStateDbRecovered(fn) {
  if (typeof fn !== "function") return () => {};
  recoveryListeners.add(fn);
  return () => recoveryListeners.delete(fn);
}
/** The last state-database failure message (any kind), or null. Never a value from a row. */
export function lastStateDbError() { return lastError; }

// Timeouts, so a database that hangs instead of refusing is detected rather
// than pinning every pooled connection: a server-side statement limit, a
// client-side read limit a little above it (a black-holed socket never
// answers the server's cancel), a limit on a transaction left idle, TCP
// keepalive, and a connect limit that also bounds waiting for a free client.
/** The statement limit for one statement carrying `bytes` of row data: the
 *  default limit plus STATE_DB_MS_PER_MB (500) for each megabyte past the
 *  first, at most STATE_DB_LARGE_ROW_MAX_MS (120 s). A row of tens of
 *  megabytes outlasts the default limit on a busy database. */
export function largeRowTimeoutMs(bytes) {
  const base = stateDbTimeouts().statementMs;
  const perMb = envMs("STATE_DB_MS_PER_MB", 500);
  const max = Math.max(base, envMs("STATE_DB_LARGE_ROW_MAX_MS", 120_000));
  const mb = Number.isFinite(bytes) ? Math.max(0, Math.ceil(bytes / 1_048_576) - 1) : Infinity;
  return Math.min(max, base + mb * perMb);
}
/** A statement or read limit ran out (the server's statement_timeout, or the client's read limit). */
export function isStatementTimeout(err) {
  return /statement timeout|Query read timeout/i.test(String(err?.message || err || ""));
}
export function stateDbTimeouts() {
  const statementMs = envMs("STATE_DB_STATEMENT_TIMEOUT_MS", 10_000);
  return {
    statementMs,
    queryMs: envMs("STATE_DB_QUERY_TIMEOUT_MS", statementMs + 2_000),
    idleTxMs: envMs("STATE_DB_IDLE_TX_TIMEOUT_MS", 30_000),
    connectMs: envMs("STATE_DB_CONNECT_TIMEOUT_MS", 10_000),
    leaseAcquireMs: envMs("STATE_DB_LEASE_ACQUIRE_MS", 10_000),
  };
}

// The client-side read limit does not count time the event loop spent
// blocked. A timer and a reply that both come due during a block are handled
// in that order (timers run before the loop reads its sockets), so a plain
// timer turned every query in flight across a long block into a "Query read
// timeout" and a discarded connection, although each reply was already
// waiting in its socket. This timer, when it fires late, waits again for the
// time it was late (up to `ms` more in all), and its last check runs after
// the loop has read its sockets. A database that does not answer still fails
// within the limit plus any blocked time.
const STALL_SLACK_MS = 100;
/** Call `onTimeout` once `ms` of unblocked time has passed; returns cancel(). */
export function stallAwareTimeout(ms, onTimeout) {
  let timer = null, done = false, credit = 0, expected = 0;
  const arm = (d) => { expected = performance.now() + d; timer = setTimeout(fire, d); };
  function fire() {
    timer = null;
    if (done) return;
    const late = performance.now() - expected;
    if (late > STALL_SLACK_MS && credit < ms) {
      const extra = Math.min(late, ms - credit);
      credit += extra;
      arm(extra);
      return;
    }
    setImmediate(() => { if (!done) { done = true; onTimeout(); } });
  }
  arm(ms);
  return () => { done = true; if (timer) { clearTimeout(timer); timer = null; } };
}
const readTimeoutError = () => new Error("Query read timeout");
/** `run()`'s promise, rejected with "Query read timeout" after `ms` of unblocked time (`onTimeout(err)` runs first). */
function withReadTimeout(run, ms, onTimeout = () => {}) {
  if (!(ms > 0)) return run();
  return new Promise((resolve, reject) => {
    let settled = false;
    const cancel = stallAwareTimeout(ms, () => {
      if (settled) return;
      settled = true;
      const e = readTimeoutError();
      try { onTimeout(e); } catch { /* the timeout still answers */ }
      reject(e);
    });
    let p;
    try { p = run(); } catch (e) { settled = true; cancel(); reject(e); return; }
    Promise.resolve(p).then(
      (v) => { if (settled) return; settled = true; cancel(); resolve(v); },
      (e) => { if (settled) return; settled = true; cancel(); reject(e); },
    );
  });
}
/**
 * One statement on a pooled connection under the stall-aware read limit (the
 * pool's own query() with its plain timer, otherwise). Any failure discards
 * the connection, as the pool's query() does; a timeout discards it at once,
 * so the statement still running on it never holds a pooled slot.
 */
// Time spent in pooled queries, by statement shape. In memory and per process: it
// says which statements cost the most on this replica, read from /__operator/perf.json.
const QUERY_STATS = new Map();
const QUERY_STATS_MAX = 200;
function noteQuery(text, ms) {
  const key = String(text || "").replace(/\s+/g, " ").trim().slice(0, 120);
  let e = QUERY_STATS.get(key);
  if (!e) {
    if (QUERY_STATS.size >= QUERY_STATS_MAX) return;
    e = { count: 0, totalMs: 0, maxMs: 0 };
    QUERY_STATS.set(key, e);
  }
  e.count++; e.totalMs += ms; if (ms > e.maxMs) e.maxMs = ms;
}
/** The statements that cost the most time on this replica, highest total first. */
export function stateQueryStats(limit = 15) {
  return [...QUERY_STATS.entries()]
    .sort((x, y) => y[1].totalMs - x[1].totalMs)
    .slice(0, limit)
    .map(([statement, e]) => ({ statement, count: e.count, totalMs: Math.round(e.totalMs), maxMs: Math.round(e.maxMs), meanMs: Math.round(e.totalMs / e.count) }));
}

// ---- pool figures and per-read timing (measurement only) ---------------------
// Each connection taken from the pool for a statement notes how long it waited
// and how many waiters the pool held when it asked, in one-minute buckets kept
// POOL_WINDOW_MINUTES; the operator view of /api/gateway-status reads them
// (stateDbPoolFigures). A caller that wants to know where its own read spent
// its time runs it under measureStateDbRead: each statement inside it writes
// its connection wait, its query time and its phase into the caller's record.
// Figures only: never a statement's parameters, a row or a connection string.
const POOL_WINDOW_MINUTES = 5;
const poolBuckets = []; // { minute, maxConnectMs, maxWaiting, connects }
let maxWaitingEver = 0;
function poolBucket(now = Date.now()) {
  const minute = Math.floor(now / 60_000);
  let b = poolBuckets[poolBuckets.length - 1];
  if (!b || b.minute !== minute) {
    b = { minute, maxConnectMs: 0, maxWaiting: 0, connects: 0 };
    poolBuckets.push(b);
    while (poolBuckets.length && poolBuckets[0].minute <= minute - POOL_WINDOW_MINUTES) poolBuckets.shift();
  }
  return b;
}
const readTiming = new AsyncLocalStorage();
/** Run `fn` with a timing record its statements fill: { phase, statements, connectMs, queryMs, waitingAtConnect, errorClass }. The record is live: a caller that stops waiting reads the phase the read was in. */
export function measureStateDbRead(fn) {
  const timing = { phase: "pending", statements: 0, connectMs: 0, queryMs: 0, waitingAtConnect: 0, errorClass: null };
  let promise;
  try { promise = readTiming.run(timing, fn); } catch (e) { promise = Promise.reject(e); }
  return { promise: Promise.resolve(promise), timing };
}
/** p.connect() with its wait noted in the pool window and the caller's timing record. */
async function timedConnect(p) {
  const t = readTiming.getStore();
  const t0 = performance.now();
  if (t) { t.phase = "connect"; t.statements++; }
  const pending = p.connect();
  // pg-pool queues the request synchronously when no client is free.
  const waiting = Number(p.waitingCount) || 0;
  if (waiting > maxWaitingEver) maxWaitingEver = waiting;
  const b = poolBucket();
  if (waiting > b.maxWaiting) b.maxWaiting = waiting;
  if (t && waiting > t.waitingAtConnect) t.waitingAtConnect = waiting;
  try {
    const client = await pending;
    const ms = performance.now() - t0;
    const nb = poolBucket();
    nb.connects++;
    if (ms > nb.maxConnectMs) nb.maxConnectMs = ms;
    if (t) { t.connectMs += ms; t.phase = "query"; }
    return client;
  } catch (e) {
    if (t) { t.connectMs += performance.now() - t0; t.phase = "connect-failed"; t.errorClass = stateDbErrorClass(e); }
    throw e;
  }
}
/** The pool's figures and the last connection fault's class, for the operator view only. */
export function stateDbPoolFigures({ now = Date.now() } = {}) {
  const p = pool;
  const minute = Math.floor(now / 60_000);
  const recent = poolBuckets.filter((b) => b.minute > minute - POOL_WINDOW_MINUTES);
  return {
    max: p ? p.options?.max ?? null : null,
    totalCount: p ? p.totalCount : 0,
    idleCount: p ? p.idleCount : 0,
    waitingCount: p ? p.waitingCount : 0,
    windowMinutes: POOL_WINDOW_MINUTES,
    maxWaitingInWindow: recent.reduce((a, b) => Math.max(a, b.maxWaiting), 0),
    maxWaitingSinceBoot: maxWaitingEver,
    longestConnectWaitMs: Math.round(recent.reduce((a, b) => Math.max(a, b.maxConnectMs), 0)),
    connectsInWindow: recent.reduce((a, b) => a + b.connects, 0),
    connFault: Boolean(connFault),
    lastConnFault: lastConnFault ? { ...lastConnFault } : null,
  };
}
/** Tests only: clear the pool window and the last fault's cause. */
export function __resetPoolFigures() { poolBuckets.length = 0; maxWaitingEver = 0; lastConnFault = null; }

async function pooledQuery(p, text, values, ms = stateDbTimeouts().queryMs) {
  const client = await timedConnect(p);
  const timing = readTiming.getStore();
  let released = false;
  const release = (err) => {
    if (released) return;
    released = true;
    client.removeListener("error", onError);
    client.release(err);
  };
  let failWith = null;
  const onError = (err) => { failWith = failWith || err; release(err); };
  client.on("error", onError);
  try {
    const t0 = Date.now();
    const q0 = performance.now();
    let r;
    try { r = await withReadTimeout(() => client.query(text, values), ms, (e) => release(e)); }
    finally { if (timing) timing.queryMs += performance.now() - q0; }
    noteQuery(text, Date.now() - t0);
    if (failWith) throw failWith;
    release();
    if (timing) timing.phase = "answered";
    return r;
  } catch (e) {
    if (timing) { timing.phase = "query-failed"; timing.errorClass = stateDbErrorClass(e); }
    release(e instanceof Error ? e : new Error(String(e)));
    throw e;
  }
}

// ---- text Postgres refuses ----------------------------------------------------
// Postgres stores no NUL (U+0000) in text or jsonb, and jsonb refuses a lone
// UTF-16 surrogate written as an escape; SQLite and the JSON files took both.
// Every parameter is cleaned here, once, before it is sent: a raw NUL is
// dropped, a lone surrogate becomes U+FFFD, and in JSON text the escape
// \u0000 is dropped and an escaped lone surrogate becomes \ufffd. Escapes are
// read pairwise, so an escaped backslash followed by "u0000" is left alone.
const JSON_BAD_ESC = /\\u(?:0000|[dD][89a-fA-F][0-9a-fA-F]{2})/;
const JSON_ESC_TOKENS = /\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})|\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})|\\[\s\S]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
function cleanJsonEscapes(s) {
  return s.replace(JSON_ESC_TOKENS, (m, hi, _lo, bad) => {
    if (hi) return m; // an escaped surrogate pair is one valid character
    if (bad !== undefined) return bad === "0000" ? "" : "\\ufffd";
    return m;
  });
}
/** A string as Postgres will take it (see above). Exported for stores that build SQL text themselves.
 *  `json: false` leaves JSON escapes alone: a TEXT column stores the six characters \u0000 as typed. */
export function cleanPgText(s, { json = true } = {}) {
  if (typeof s !== "string") return s;
  let out = s;
  if (out.indexOf("\u0000") !== -1) out = out.replaceAll("\u0000", "");
  if (typeof out.isWellFormed === "function" ? !out.isWellFormed() : LONE_SURROGATE.test(out)) {
    out = typeof out.toWellFormed === "function" ? out.toWellFormed() : out.replace(LONE_SURROGATE, "\ufffd");
  }
  if (json && out.indexOf("\\u") !== -1 && JSON_BAD_ESC.test(out)) {
    const c = out.trimStart()[0];
    if (c === "{" || c === "[" || c === "\"") out = cleanJsonEscapes(out);
  }
  return out;
}
/** Whether cleanPgText could change this JSON text (false: it returns the text
 *  as given). Conservative: a candidate escape that cleaning would keep still
 *  reads true. A caller that checks a long text in pieces cuts it never
 *  between the two halves of a surrogate pair, and overlaps each piece with
 *  the five characters before it (an escape is six). */
export function pgJsonTextMayChange(s) {
  if (typeof s !== "string") return true;
  if (s.indexOf("\u0000") !== -1) return true;
  if (typeof s.isWellFormed === "function" ? !s.isWellFormed() : LONE_SURROGATE.test(s)) return true;
  return s.indexOf("\\u") !== -1 && JSON_BAD_ESC.test(s);
}
/** One query parameter cleaned; arrays element-wise, plain objects as the JSON text pg would send. */
export function cleanPgParam(v, { json = true } = {}) {
  if (typeof v === "string") return cleanPgText(v, { json });
  if (Array.isArray(v)) {
    let changed = null;
    for (let i = 0; i < v.length; i++) {
      const c = cleanPgParam(v[i], { json });
      if (c !== v[i]) { if (!changed) changed = v.slice(); changed[i] = c; }
    }
    return changed || v;
  }
  if (v && typeof v === "object" && !(v instanceof Date) && !Buffer.isBuffer(v) && !ArrayBuffer.isView(v) && typeof v.toPostgres !== "function") {
    return cleanPgText(JSON.stringify(v));
  }
  return v;
}
// JSON escapes are cleaned only in a parameter the statement casts to json/jsonb
// ($n::jsonb, $n::jsonb[], $n::json): any other string may be a TEXT value.
const JSON_CAST = /\$(\d+)\s*::\s*jsonb?\b/gi;
function jsonParamIndexes(text) {
  const out = new Set();
  if (typeof text !== "string") return out;
  for (const m of text.matchAll(JSON_CAST)) out.add(Number(m[1]) - 1);
  return out;
}
const cleanParams = (params, text) => {
  if (!Array.isArray(params)) return params;
  const js = jsonParamIndexes(text);
  let changed = null;
  for (let i = 0; i < params.length; i++) {
    const v = params[i];
    const c = v && typeof v === "object" && !Array.isArray(v) ? cleanPgParam(v) : cleanPgParam(v, { json: js.has(i) });
    if (c !== v) { if (!changed) changed = params.slice(); changed[i] = c; }
  }
  return changed || params;
};

function schema() {
  if (!schemaName) schemaName = stateDbSchema();
  return schemaName;
}
function getPool() {
  if (!stateDbEnabled()) return null;
  if (pool) return pool;
  const url = stateDbUrl();
  const t = stateDbTimeouts();
  pool = new Pool({
    connectionString: url,
    ssl: dbSsl(url),
    // Ten: every store's first load runs at boot, a few holding a connection
    // for a transaction, and the serving path needs connections meanwhile.
    max: Number(process.env.STATE_DB_POOL_MAX) || 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: t.connectMs,
    statement_timeout: t.statementMs,
    // The client-side read limit is applied per statement by pooledQuery and
    // withStateTx (stallAwareTimeout above), not by the driver's plain timer.
    idle_in_transaction_session_timeout: t.idleTxMs,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    // An idle connection never holds the process open. A statement sent after
    // closeStateDb (a store's first load still in flight, an unref'd refresh
    // timer) opens a new pool; without this, its idle connection kept a script
    // that ended on closeStateDb alive, and a timer reusing it every few
    // seconds kept it alive for good. A server stays up by its listener.
    allowExitOnIdle: true,
  });
  pool.on("error", (err) => { noteFailure(err); console.error("[state-db] pool error:", lastError); });
  return pool;
}

const DDL = (s) => `
  CREATE SCHEMA IF NOT EXISTS ${s};
  CREATE TABLE IF NOT EXISTS ${s}.documents (
    name        TEXT PRIMARY KEY,
    body        JSONB NOT NULL,
    version     BIGINT NOT NULL DEFAULT 1,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS ${s}.records (
    collection  TEXT NOT NULL,
    id          TEXT NOT NULL,
    body        JSONB NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (collection, id)
  );
  CREATE TABLE IF NOT EXISTS ${s}.log_lines (
    id          BIGSERIAL PRIMARY KEY,
    stream      TEXT NOT NULL,
    at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    body        JSONB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS log_lines_stream_id ON ${s}.log_lines (stream, id);
  -- A line restored from the volume file by reconcileLogFile carries a stable
  -- key, so two containers restoring the same line add it once. Lines written
  -- by append have none.
  ALTER TABLE ${s}.log_lines ADD COLUMN IF NOT EXISTS line_key TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS log_lines_stream_key ON ${s}.log_lines (stream, line_key) WHERE line_key IS NOT NULL;
  CREATE TABLE IF NOT EXISTS ${s}.leases (
    name        TEXT PRIMARY KEY,
    owner       TEXT NOT NULL,
    expires_at  TIMESTAMPTZ NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ${s}.imports (
    name        TEXT PRIMARY KEY,
    source      TEXT NOT NULL,
    bytes       BIGINT NOT NULL DEFAULT 0,
    imported_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;

/** The pool with the schema in place, or null when no database is configured. */
export async function stateDb() {
  const p = getPool();
  if (!p) return null;
  if (!ready) {
    ready = setupSchema(p).then(() => p).catch((e) => {
      ready = null; noteFailure(e, "setup");
      if (!isConnectionError(e)) lastConnFault = { class: stateDbErrorClass(e), at: Date.now(), source: "setup" };
      markConnFault(); throw e;
    });
  }
  return ready;
}
// The base DDL runs in one transaction under a transaction-scoped advisory
// lock keyed on the schema, so two containers booting at once never race on
// the same catalog rows (CREATE ... IF NOT EXISTS is not safe concurrently).
// The key pair (4020402, hashtext(schema)) is the one every schema change in
// this database takes.
export const SCHEMA_LOCK_KEY = 4020402;
async function setupSchema(p) {
  const client = await p.connect();
  let broken = null;
  const onError = (err) => { broken = broken || err; };
  client.on("error", onError);
  try {
    const q = (text, values) => withReadTimeout(() => client.query(text, values), stateDbTimeouts().queryMs, (e) => { broken = broken || e; });
    await q("BEGIN");
    await q("SELECT pg_advisory_xact_lock($1, hashtext($2))", [SCHEMA_LOCK_KEY, schema()]);
    await q(DDL(schema()));
    await q("COMMIT");
  } catch (e) {
    if (!broken) { try { await client.query("ROLLBACK"); } catch (re) { broken = re; } }
    throw e;
  } finally {
    if (broken) client.release(broken); else { client.removeListener("error", onError); client.release(); }
  }
}

// A pooled connection whose socket died while idle (a Postgres restart, a
// network reset) fails the first statement sent on it, before the server
// ever sees that statement. Such a failure is retried once on a fresh
// connection, but only where running the statement twice is harmless: a
// SELECT, or a caller-marked idempotent statement. Never inside withStateTx,
// and never after a timeout (the statement may still be running).
// The pool does not know which of its idle clients died the same way (a
// socket that went silent is found only by writing to it), so before the
// retry every client idle at that moment is taken and discarded: the retry,
// and the statements after it, run on new connections.
const DEAD_CONN_CODES = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED", "57P01", "57P02", "57P03"]);
const DEAD_CONN_MSG = /Connection terminated|terminating connection|not queryable|Connection ended|encountered a connection error/i;
function isDeadConnection(e) {
  if (!e) return false;
  const code = String(e.code || "");
  if (code === "57014" || /timeout/i.test(String(e.message || ""))) return false;
  return DEAD_CONN_CODES.has(code) || /^08/.test(code) || DEAD_CONN_MSG.test(String(e.message || e));
}
const READ_ONLY = /^\s*SELECT\b/i;
async function discardIdleClients(p) {
  // connect() hands out idle clients first; each one taken is closed instead
  // of returned. Bounded by the idle count read once, so it never waits on a
  // busy pool or opens connections only to close them.
  for (let n = p.idleCount; n > 0 && p.idleCount > 0; n--) {
    let c;
    try { c = await p.connect(); } catch { return; }
    try { c.release(true); } catch { /* already gone */ }
  }
}

/**
 * Run one statement against the state database. Throws when no database is
 * configured. `{ idempotent: true }` marks a write that is safe to send twice
 * (see the retry note above); a SELECT is retried without it.
 */
export async function stateQuery(text, params = [], { idempotent = false, timeoutMs = 0 } = {}) {
  // A longer limit for one statement (a very large row): its own transaction
  // with SET LOCAL statement_timeout and a read limit to match.
  if (timeoutMs > stateDbTimeouts().statementMs) return withStateTx((client) => client.query(text, params), { timeoutMs });
  const p = await stateDb();
  if (!p) throw new Error("state database not configured");
  const values = cleanParams(params, text);
  try {
    const r = await pooledQuery(p, text, values);
    noteSuccess(); // the status word reads "on" again after a good query
    return r;
  } catch (e) {
    if (isDeadConnection(e)) await discardIdleClients(p);
    if (isDeadConnection(e) && (idempotent || (typeof text === "string" && READ_ONLY.test(text)))) {
      try {
        const r = await pooledQuery(p, text, values);
        noteSuccess();
        return r;
      } catch (e2) { noteFailure(e2); throw e2; }
    }
    noteFailure(e); // and "degraded" after a connection-class failure
    throw e;
  }
}

const checkName = (name, what = "name") => {
  const n = String(name ?? "");
  if (!n || n.length > NAME_MAX) throw new Error(`${what} must be 1-${NAME_MAX} characters`);
  return n;
};
const T = (table) => `${schema()}.${table}`;

export const documents = {
  async get(name) {
    const r = await stateQuery(`SELECT body, version, updated_at FROM ${T("documents")} WHERE name = $1`, [checkName(name)]);
    return r.rows[0] ? { body: r.rows[0].body, version: Number(r.rows[0].version), updatedAt: new Date(r.rows[0].updated_at) } : null;
  },
  /** The body as JSON text (Postgres renders it; nothing is parsed here), or null when no row exists. */
  async getText(name) {
    const r = await stateQuery(`SELECT body::text AS text, version FROM ${T("documents")} WHERE name = $1`, [checkName(name)]);
    return r.rows[0] ? { text: r.rows[0].text, version: Number(r.rows[0].version) } : null;
  },
  /** Upsert the whole body. */
  async put(name, body) {
    return documents.putText(name, JSON.stringify(body ?? null));
  },
  /** Upsert the whole body from its JSON text (a caller that serialized it across turns). */
  async putText(name, text) {
    const r = await stateQuery(
      `INSERT INTO ${T("documents")} (name, body) VALUES ($1, $2::jsonb)
       ON CONFLICT (name) DO UPDATE SET body = EXCLUDED.body, version = ${T("documents")}.version + 1, updated_at = now()
       RETURNING version`,
      [checkName(name), String(text)],
    );
    return Number(r.rows[0].version);
  },
  /** Insert only when no row exists (the import path). Resolves true when this call created the row. */
  async putIfAbsent(name, body) {
    const r = await stateQuery(
      `INSERT INTO ${T("documents")} (name, body) VALUES ($1, $2::jsonb) ON CONFLICT (name) DO NOTHING RETURNING version`,
      [checkName(name), JSON.stringify(body ?? null)],
    );
    return r.rowCount > 0;
  },
  /** Shallow-merge object keys into the body; `dropKeys` are removed. The body is created as {} when absent. */
  async mergeKeys(name, patch = {}, dropKeys = []) {
    const r = await stateQuery(
      `INSERT INTO ${T("documents")} (name, body) VALUES ($1, $2::jsonb)
       ON CONFLICT (name) DO UPDATE SET body = (${T("documents")}.body || $2::jsonb) - $3::text[], version = ${T("documents")}.version + 1, updated_at = now()
       RETURNING body, version`,
      [checkName(name), JSON.stringify(patch ?? {}), dropKeys.map(String)],
    );
    return { body: r.rows[0].body, version: Number(r.rows[0].version) };
  },
  async del(name) {
    const r = await stateQuery(`DELETE FROM ${T("documents")} WHERE name = $1`, [checkName(name)]);
    return r.rowCount > 0;
  },
  async list(prefix = "") {
    // The prefix is literal: backslash, percent and underscore are escaped, with the escape character named.
    const r = await stateQuery(`SELECT name, version, updated_at FROM ${T("documents")} WHERE name LIKE $1 ESCAPE '\\' ORDER BY name`, [`${String(prefix).replace(/[\\%_]/g, "\\$&")}%`]);
    return r.rows.map((x) => ({ name: x.name, version: Number(x.version), updatedAt: x.updated_at }));
  },
};

export const records = {
  async get(collection, id) {
    const r = await stateQuery(`SELECT body FROM ${T("records")} WHERE collection = $1 AND id = $2`, [checkName(collection, "collection"), checkName(id, "id")]);
    return r.rows[0] ? r.rows[0].body : null;
  },
  async put(collection, id, body) {
    await stateQuery(
      `INSERT INTO ${T("records")} (collection, id, body) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()`,
      [checkName(collection, "collection"), checkName(id, "id"), JSON.stringify(body ?? null)],
      { idempotent: true },
    );
    return true;
  },
  async del(collection, id) {
    const r = await stateQuery(`DELETE FROM ${T("records")} WHERE collection = $1 AND id = $2`, [checkName(collection, "collection"), checkName(id, "id")]);
    return r.rowCount > 0;
  },
  /** `omit` leaves one top-level field out of each body (a large one the caller does not read). */
  async list(collection, { limit = 1000, after = "", timeoutMs = 0, omit = "" } = {}) {
    const r = await stateQuery(
      `SELECT id, ${omit ? "body - $4::text AS body" : "body"} FROM ${T("records")} WHERE collection = $1 AND id > $2 ORDER BY id LIMIT $3`,
      [checkName(collection, "collection"), String(after), Math.max(1, Math.min(100_000, Number(limit) || 1000)), ...(omit ? [String(omit)] : [])],
      { timeoutMs },
    );
    return r.rows.map((x) => ({ id: x.id, body: x.body }));
  },
  async count(collection) {
    const r = await stateQuery(`SELECT count(*)::bigint AS n FROM ${T("records")} WHERE collection = $1`, [checkName(collection, "collection")]);
    return Number(r.rows[0].n);
  },
  /** The ids among `ids` that have a row in `collection`, as a Set. */
  async existing(collection, ids) {
    const list = [...new Set((Array.isArray(ids) ? ids : []).map(String))];
    if (!list.length) return new Set();
    const r = await stateQuery(`SELECT id FROM ${T("records")} WHERE collection = $1 AND id = ANY($2::text[])`, [checkName(collection, "collection"), list]);
    return new Set(r.rows.map((x) => x.id));
  },
};

export const logLines = {
  async append(stream, body) {
    const r = await stateQuery(`INSERT INTO ${T("log_lines")} (stream, body) VALUES ($1, $2::jsonb) RETURNING id`, [checkName(stream, "stream"), JSON.stringify(body ?? null)]);
    return Number(r.rows[0].id);
  },
  /**
   * Append a line whose body is unique on its own (it carries a random ref),
   * keyed the way reconcileLogFile keys the same line restored from the file
   * (content hash, first occurrence): a retried append, a journal replay and
   * the boot reconcile add it once. Resolves true when this call added it,
   * false when the stream already held it.
   */
  async appendOnce(stream, body) {
    const clean = JSON.parse(cleanPgText(JSON.stringify(body ?? null)));
    const r = await stateQuery(
      `INSERT INTO ${T("log_lines")} (stream, body, line_key) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (stream, line_key) WHERE line_key IS NOT NULL DO NOTHING`,
      [checkName(stream, "stream"), JSON.stringify(clean), logLineKey(clean)],
      { idempotent: true },
    );
    return r.rowCount > 0;
  },
  /** Lines after `afterId`, oldest first. */
  async read(stream, { afterId = 0, limit = 1000 } = {}) {
    const r = await stateQuery(
      `SELECT id, at, body FROM ${T("log_lines")} WHERE stream = $1 AND id > $2 ORDER BY id LIMIT $3`,
      [checkName(stream, "stream"), Number(afterId) || 0, Math.max(1, Math.min(100_000, Number(limit) || 1000))],
    );
    return r.rows.map((x) => ({ id: Number(x.id), at: x.at, body: x.body }));
  },
  /** The newest lines, newest first. */
  async tail(stream, limit = 100) {
    const r = await stateQuery(
      `SELECT id, at, body FROM ${T("log_lines")} WHERE stream = $1 ORDER BY id DESC LIMIT $2`,
      [checkName(stream, "stream"), Math.max(1, Math.min(100_000, Number(limit) || 100))],
    );
    return r.rows.map((x) => ({ id: Number(x.id), at: x.at, body: x.body }));
  },
  async count(stream) {
    const r = await stateQuery(`SELECT count(*)::bigint AS n FROM ${T("log_lines")} WHERE stream = $1`, [checkName(stream, "stream")]);
    return Number(r.rows[0].n);
  },
};

/**
 * Roll-forward for an append log: the file on the volume is written through
 * on every line, so after a rollback (the old build appends to the file only)
 * it holds lines the stream lacks. When the file holds more valid lines than
 * the stream, each file line is matched to the stream by content (key order
 * and the cleaning above do not matter; a repeated line is counted by
 * occurrence), and every line the stream lacks is added once: it carries a
 * stable key (content hash plus occurrence), so two containers restoring the
 * same gap at once add it once. A restored line lands at the stream's end.
 * Returns how many were added.
 */
const sortKeys = (v) => {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") { const o = {}; for (const k of Object.keys(v).sort()) o[k] = sortKeys(v[k]); return o; }
  return v;
};
const lineHash = (body) => createHash("sha256").update(JSON.stringify(sortKeys(body))).digest("hex").slice(0, 32);
/** The key reconcileLogFile gives the first occurrence of a (cleaned) body; logLines.appendOnce uses the same. */
export function logLineKey(body) { return `${lineHash(body)}:1`; }
export async function reconcileLogFile(stream, file, { maxBytes = 64 * 1024 * 1024, log = console.log } = {}) {
  if (!file) return 0;
  let text;
  try {
    // The log file is private (src/private-file.js): a link, or a file another user owns, is never read as ours.
    const { fstatSync, readFileSync, closeSync } = await import("node:fs");
    const { privateOpen } = await import("./private-file.js");
    const fd = privateOpen(file);
    try {
      if (fstatSync(fd).size > maxBytes) return 0; // a file that large is not a rollback window; left for the operator
      text = readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
  } catch { return 0; }
  // Count the file's VALID lines against the stream: an unparseable line was
  // never a row, so it must not shift the comparison.
  const recs = [];
  for (const line of text.split("\n").filter(Boolean)) {
    let rec; try { rec = JSON.parse(line); } catch { continue; }
    if (rec && typeof rec === "object") recs.push(rec);
  }
  const have = await logLines.count(stream);
  if (recs.length <= have) return 0;
  // What the stream holds, by content.
  const inStream = new Map();
  for (let after = 0; ;) {
    const page = await logLines.read(stream, { afterId: after, limit: 5000 });
    for (const row of page) inStream.set(lineHash(row.body), (inStream.get(lineHash(row.body)) || 0) + 1);
    if (page.length < 5000) break;
    after = page[page.length - 1].id;
  }
  const seen = new Map();
  let n = 0;
  for (const rec of recs) {
    // The body as it will be stored (cleaned), so the match is against the row.
    const body = JSON.parse(cleanPgText(JSON.stringify(rec)));
    const h = lineHash(body);
    const k = (seen.get(h) || 0) + 1;
    seen.set(h, k);
    if ((inStream.get(h) || 0) >= k) continue;
    const r = await stateQuery(
      `INSERT INTO ${T("log_lines")} (stream, body, line_key) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (stream, line_key) WHERE line_key IS NOT NULL DO NOTHING`,
      [checkName(stream, "stream"), JSON.stringify(body), `${h}:${k}`],
    );
    n += r.rowCount;
  }
  if (n) log(`[state-db] ${stream}: added ${n} line(s) the file held and the stream lacked (written while rolled back)`);
  return n;
}

export const imports = {
  async done(name) {
    const r = await stateQuery(`SELECT source, bytes, imported_at FROM ${T("imports")} WHERE name = $1`, [checkName(name)]);
    return r.rows[0] ? { source: r.rows[0].source, bytes: Number(r.rows[0].bytes), importedAt: r.rows[0].imported_at } : null;
  },
  async mark(name, { source, bytes = 0 } = {}) {
    await stateQuery(
      `INSERT INTO ${T("imports")} (name, source, bytes) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING`,
      [checkName(name), String(source || "file"), Math.max(0, Number(bytes) || 0)],
      { idempotent: true },
    );
    return true;
  },
};

// ---- leases -----------------------------------------------------------------
// One row per lease name. Acquire wins when the row is absent, expired, or
// already ours; release deletes only our own row. A holder that dies leaves a
// row that expires on its own, so a lease is never stuck past its ttl.
// The owner carries a random per-boot nonce: a replica id and pid can repeat
// across deployments (pid 1 in every container), and two processes that
// shared an owner would each take and release the other's lease.
const bootNonce = randomBytes(4).toString("hex");
const leaseOwnerDefault = `${process.env.RAILWAY_REPLICA_ID || process.env.RAILWAY_DEPLOYMENT_ID || "local"}:${process.pid}:${bootNonce}`;
export function leaseOwnerId() { return leaseOwnerDefault; }

export const leases = {
  async acquire(name, { owner = leaseOwnerDefault, ttlMs = 60_000 } = {}) {
    const r = await stateQuery(
      `INSERT INTO ${T("leases")} (name, owner, expires_at) VALUES ($1, $2, now() + ($3::bigint * interval '1 millisecond'))
       ON CONFLICT (name) DO UPDATE SET owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at
       WHERE ${T("leases")}.expires_at < now() OR ${T("leases")}.owner = EXCLUDED.owner
       RETURNING owner`,
      [checkName(name), String(owner), Math.max(1000, Number(ttlMs) || 60_000)],
    );
    return r.rowCount > 0;
  },
  /** Extend our own row. Resolves false when the row is gone or another owner has it (the lease is lost). */
  async renew(name, { owner = leaseOwnerDefault, ttlMs = 60_000 } = {}) {
    const r = await stateQuery(
      `UPDATE ${T("leases")} SET expires_at = now() + ($3::bigint * interval '1 millisecond') WHERE name = $1 AND owner = $2`,
      [checkName(name), String(owner), Math.max(1000, Number(ttlMs) || 60_000)],
      { idempotent: true },
    );
    return r.rowCount > 0;
  },
  async release(name, { owner = leaseOwnerDefault } = {}) {
    const r = await stateQuery(`DELETE FROM ${T("leases")} WHERE name = $1 AND owner = $2`, [checkName(name), String(owner)], { idempotent: true });
    return r.rowCount > 0;
  },
  async holder(name) {
    const r = await stateQuery(`SELECT owner, expires_at FROM ${T("leases")} WHERE name = $1 AND expires_at >= now()`, [checkName(name)]);
    return r.rows[0] ? { owner: r.rows[0].owner, expiresAt: r.rows[0].expires_at } : null;
  },
};

// The leases this process holds or is acquiring, keyed by owner and name. It
// is the in-process re-entry guard (a second call for a name already running
// here answers "busy" and never touches the row, so it can never release the
// first call's lease), the fencing state a running tick reads, and the list
// shutdown releases.
const heldLeases = new Map();
const leaseKey = (owner, name) => `${owner}\u0001${name}`;
// Runs in progress here with no state database (no lease row), same keys.
const localRuns = new Set();
let leasesStopped = false;
// A release that failed (the database unreachable as the tick ended) is not
// forgotten: left alone, the row would hold its loop against every container
// until the ttl. The entry waits here, the delete is re-sent every few
// seconds while the row can still be live, and once more at shutdown. A
// later tick of the same name in this process owns that same row (the owner
// matches) and releases it when it ends, so a waiting entry never deletes a
// row a running tick holds.
const unreleased = new Map();
let unreleasedTimer = null;
const leaseReleaseRetryMs = () => Math.max(100, Number(process.env.LEASE_RELEASE_RETRY_MS) || 5_000);
const rowMayBeLive = (entry) => Date.now() < entry.confirmedAt + entry.ttlMs;
function releaseEntry(entry) {
  if (entry.releasing) return entry.releasing;
  const key = leaseKey(entry.owner, entry.name);
  entry.released = true;
  entry.releasing = (async () => {
    try {
      const gone = await leases.release(entry.name, { owner: entry.owner });
      unreleased.delete(key);
      return gone ? 1 : 0;
    } catch (e) {
      if (rowMayBeLive(entry)) {
        const first = !unreleased.has(key);
        unreleased.set(key, entry);
        if (first) { try { entry.log(`[state-db] lease ${entry.name}: release failed (${String(e?.message || e).slice(0, 80)}); re-sent until it lands`); } catch { /* logging never throws here */ } }
        scheduleUnreleasedRetry();
      }
      return 0;
    } finally { entry.releasing = null; }
  })();
  return entry.releasing;
}
function scheduleUnreleasedRetry() {
  if (unreleasedTimer || leasesStopped || !unreleased.size) return;
  unreleasedTimer = setTimeout(retryUnreleased, leaseReleaseRetryMs());
  unreleasedTimer.unref?.();
}
async function retryUnreleased() {
  unreleasedTimer = null;
  for (const [key, entry] of [...unreleased]) {
    if (heldLeases.has(key) || !rowMayBeLive(entry)) { unreleased.delete(key); continue; } // a live tick here owns the row now, or it expired on its own
    await releaseEntry(entry);
  }
  scheduleUnreleasedRetry();
}
const TRIVIAL_CTX = Object.freeze({ signal: new AbortController().signal, stillHeld: () => true });

function entryHeld(e) {
  if (!e || e.lost || e.released || e.controller.signal.aborted) return false;
  if (e.failOpen) return true;
  // Held while the last confirmed acquire or renew is within its ttl: past
  // that, another container may have taken the row even if no renew failed yet.
  return e.acquired && Date.now() < e.confirmedAt + e.ttlMs;
}
/**
 * Whether this process still holds the named lease. A loop calls it right
 * before an external effect (a send, a charge, a post) and stops when it
 * reads false. Without a database the lease is held trivially.
 */
export function leaseStillHeld(name, { owner = leaseOwnerDefault } = {}) {
  if (!stateDbEnabled()) return true;
  return entryHeld(heldLeases.get(leaseKey(owner, String(name))));
}

/**
 * Run `fn(ctx)` only while holding the named lease. Without a database the
 * lease is held trivially (one process, as before). When another holder has
 * it the call returns `{ ran: false, reason: "held" }`; when this process is
 * already running it, `{ ran: false, reason: "busy" }` (the row is not
 * touched); after shutdown began, `reason: "shutdown"`; a database error or a
 * timed-out acquire skips the run (`reason: "db"`) rather than running twice.
 * The lease is renewed on a timer while `fn` runs and released after.
 *
 * Fencing: `ctx.signal` aborts and `ctx.stillHeld()` (or `leaseStillHeld(name)`)
 * reads false once the lease is lost: a renew finds the row gone or taken, or
 * no renew has succeeded for a full ttl. The run's answer then carries
 * `lost: true`. `fn` should check before every external effect.
 */
// Fail-open is opt-in (`failOpen: true`), for loops whose effects stay
// inside our own state (crawls, leaderboards, the revenue tail, backups):
// when the database cannot answer, a container up for longer than a
// deploy's overlap is the only container (one replica; the overlap is
// seconds), so it runs its tick as it did before the database existed. A
// young container defers: it may be the new half of a deploy whose old half
// is still running. STATE_DB_LEASE_FAILOPEN_MS sets the age. A loop with
// external effects (mail, posts, charges, reports) never opts in.
export function leaseFailOpenMs(env = process.env) {
  const n = Number(env.STATE_DB_LEASE_FAILOPEN_MS);
  return Number.isFinite(n) && n >= 0 ? n : 10 * 60_000;
}
// "The only container" holds for one replica only. With more than one
// configured (STATE_DB_REPLICAS, else RATE_LIMIT_REPLICAS), an old container
// is not alone, so a fail-open tick may run on every replica at once. That is
// fine for a loop whose rerun only repeats a read or an idempotent write (a
// crawl, a leaderboard, a cache warmer), and not for a singleton whose second
// run is a second artifact or a second report: those fail CLOSED whenever
// more than one replica is configured. The singletons are named here (and in
// STATE_DB_LEASE_SINGLETONS, comma-separated) or by `singleton: true`.
export const FAIL_CLOSED_SINGLETONS = Object.freeze(["backup-nightly", "mpp-reconcile-run"]);
/** The configured replica count (at least 1). */
export function leaseReplicas(env = process.env) {
  const explicit = Number(env.STATE_DB_REPLICAS);
  if (Number.isFinite(explicit) && explicit >= 1) return Math.floor(explicit);
  const n = Number(env.RATE_LIMIT_REPLICAS);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}
/** Whether this lease may fail open on a database error (before the age check). */
export function leaseMayFailOpen(name, { failOpen = false, singleton = false } = {}, env = process.env) {
  if (!failOpen) return false;
  if (leaseReplicas(env) <= 1) return true;
  if (singleton) return false;
  const extra = String(env.STATE_DB_LEASE_SINGLETONS || "").split(",").map((x) => x.trim()).filter(Boolean);
  return !FAIL_CLOSED_SINGLETONS.includes(String(name)) && !extra.includes(String(name));
}
async function acquireWithin(name, owner, ttlMs, limitMs) {
  let timer;
  let timedOut = false;
  const attempt = leases.acquire(name, { owner, ttlMs });
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const e = new Error(`lease acquire timed out after ${limitMs} ms`);
      e.code = "LEASE_ACQUIRE_TIMEOUT";
      reject(e);
    }, limitMs);
    timer.unref?.();
  });
  // An acquire that lands after we gave up is handed back at once, so the
  // row does not sit unused until its ttl. The owner id is the process's, so
  // a later call for the same lease running here may own that same row: it
  // is left to that call, which releases it when it ends. While the hand-back
  // is in flight the name is reserved, so a call starting meanwhile answers
  // busy instead of acquiring a row the release is about to delete.
  attempt.then((won) => {
    if (!timedOut || !won) return;
    const key = leaseKey(owner, String(name));
    if (heldLeases.has(key)) return;
    const releasing = { name: String(name), owner, ttlMs, controller: new AbortController(), acquired: true, confirmedAt: Date.now(), lost: false, released: false, failOpen: false, log: () => {} };
    heldLeases.set(key, releasing);
    releaseEntry(releasing).finally(() => { if (heldLeases.get(key) === releasing) heldLeases.delete(key); });
  }, () => {});
  try { return await Promise.race([attempt, deadline]); }
  catch (e) { if (timedOut) noteFailure(e); throw e; }
  finally { clearTimeout(timer); }
}
export async function withLease(name, opts = {}, fn) {
  if (typeof opts === "function" && fn === undefined) { fn = opts; opts = {}; }
  if (typeof fn !== "function") throw new Error("withLease needs a function");
  const {
    ttlMs = 120_000, owner = leaseOwnerDefault, log = console.warn, uptimeMs = process.uptime() * 1000,
    failOpen: failOpenOpt = false, singleton = false, acquireTimeoutMs = stateDbTimeouts().leaseAcquireMs,
  } = opts || {};
  const failOpen = leaseMayFailOpen(name, { failOpen: failOpenOpt, singleton });
  if (!stateDbEnabled()) {
    // No lease row to take, but the same in-process guard: a tick whose last
    // run is still going answers busy, so two runs of one loop never
    // interleave over the same entries.
    const key = leaseKey(owner, String(name));
    if (localRuns.has(key)) return { ran: false, reason: "busy" };
    localRuns.add(key);
    try { return { ran: true, result: await runAsJob(name, () => fn(TRIVIAL_CTX)) }; }
    finally { localRuns.delete(key); }
  }
  if (leasesStopped) return { ran: false, reason: "shutdown" };
  const key = leaseKey(owner, String(name));
  if (heldLeases.has(key)) return { ran: false, reason: "busy" };
  const controller = new AbortController();
  const entry = { name: String(name), owner, ttlMs: Math.max(1000, Number(ttlMs) || 120_000), controller, acquired: false, confirmedAt: 0, lost: false, released: false, failOpen: false, log };
  const ctx = Object.freeze({ signal: controller.signal, stillHeld: () => entryHeld(entry) });
  heldLeases.set(key, entry); // reserved before the first await, so a concurrent call here reads busy
  try {
    const startedAt = Date.now();
    let held = false;
    const acquiring = acquireWithin(entry.name, owner, entry.ttlMs, acquireTimeoutMs);
    entry.acquiring = acquiring.then(() => {}, () => {}); // shutdown waits for this before it releases
    try { held = await acquiring; }
    catch (e) {
      const why = String(e?.message || e).slice(0, 120);
      if (failOpen && uptimeMs >= leaseFailOpenMs()) {
        log(`[state-db] lease ${name}: acquire failed (${why}); running without it as the only container (up ${Math.round(uptimeMs / 60_000)} min)`);
        entry.failOpen = true;
        return { ran: true, result: await runAsJob(name, () => fn(ctx)), reason: "db-failopen" };
      }
      log(`[state-db] lease ${name}: acquire failed (${why}); this tick is skipped${failOpen ? ` (container up ${Math.round(uptimeMs / 1000)} s, under the fail-open age)` : failOpenOpt ? " (a singleton with more than one replica configured fails closed)" : ""}`);
      return { ran: false, reason: "db" };
    }
    if (!held) return { ran: false, reason: "held" };
    entry.acquired = true;
    if (leasesStopped) { await releaseEntry(entry); return { ran: false, reason: "shutdown" }; }
    entry.confirmedAt = startedAt; // the row's expiry counts from no earlier than this
    let renewing = false;
    const beat = setInterval(async () => {
      if (renewing || entry.lost || entry.released) return;
      renewing = true;
      const t = Date.now();
      try {
        if (await leases.renew(entry.name, { owner, ttlMs: entry.ttlMs })) entry.confirmedAt = t;
        else markLeaseLost(entry, "another holder has it");
      } catch (e) {
        if (Date.now() >= entry.confirmedAt + entry.ttlMs) markLeaseLost(entry, `no renew for a full ttl (${String(e?.message || e).slice(0, 80)})`);
      } finally { renewing = false; }
    }, Math.max(250, Math.floor(entry.ttlMs / 3)));
    beat.unref?.();
    try {
      const result = await runAsJob(name, () => fn(ctx));
      if (!entry.lost && !entry.released && Date.now() >= entry.confirmedAt + entry.ttlMs) markLeaseLost(entry, "the ttl passed with no renew");
      return entry.lost ? { ran: true, result, lost: true } : { ran: true, result };
    } finally {
      clearInterval(beat);
      if (!entry.released) await releaseEntry(entry);
    }
  } finally { heldLeases.delete(key); }
}
/** Tests only: forget the runs in progress here with no state database, as a restart would. */
export function __forgetLocalLeaseRunsForTest() { localRuns.clear(); }
function markLeaseLost(entry, why) {
  if (entry.lost) return;
  entry.lost = true;
  try { entry.log(`[state-db] lease ${entry.name}: lost (${why}); the running tick is told to stop`); } catch { /* logging never throws here */ }
  entry.controller.abort(new Error(`lease ${entry.name} lost`));
}

/**
 * Shutdown, first step: no new leased tick starts in this process, and every
 * running one is told (its signal aborts, stillHeld() reads false). The rows
 * stay until releaseHeldLeases, so another container does not start the same
 * tick while this one is still finishing.
 */
export function stopLeases() {
  leasesStopped = true;
  for (const e of heldLeases.values()) if (!e.controller.signal.aborted) e.controller.abort(new Error("shutting down"));
}
/**
 * Shutdown, last step: release every lease this process holds (bounded by
 * `timeoutMs`), so a container stopped mid-tick does not hold its loops to
 * their ttl. Resolves how many rows were released.
 */
export async function releaseHeldLeases({ timeoutMs = 3_000 } = {}) {
  stopLeases();
  if (!stateDbEnabled()) return 0;
  if (unreleasedTimer) { clearTimeout(unreleasedTimer); unreleasedTimer = null; }
  const seen = new Set();
  const work = [];
  for (const [key, e] of [...heldLeases, ...unreleased]) {
    if (seen.has(key)) continue;
    seen.add(key);
    work.push((async () => {
      if (e.acquiring) await e.acquiring; // an acquire in flight lands (and is then released here) or fails first
      if (e.releasing) return e.releasing; // a release in flight is awaited, never doubled
      if (!e.acquired) return 0;
      if (e.released && !unreleased.has(key)) return 0;
      return releaseEntry(e);
    })());
  }
  // Loop time (src/loop-deadline.js): a release answered while the loop was
  // held is counted, not left for the lease's own expiry.
  const r = await withLoopDeadline(Promise.all(work), timeoutMs, null);
  return Array.isArray(r) ? r.reduce((a, b) => a + b, 0) : 0;
}

// ---- boot ordering --------------------------------------------------------
// Each store registers the promise of its first load; the server awaits them
// all before it listens, so no request sees a store that is still empty
// because its row has not arrived yet. A store is "loaded" when that promise
// resolves, "failed" when it rejects. A store that retries its own load calls
// markStoreLoaded(name) when a retry succeeds; a store whose first-load
// promise resolves even though the load failed calls markStoreFailed(name).
// After the boot wait, any store not loaded reads "degraded".
const readyPromises = new Set();
const storeStates = new Map();
let anonStores = 0;
let bootWaitDone = false;
export function trackStoreReady(p, name) {
  if (!p || typeof p.then !== "function") return p;
  const n = name ? String(name) : `store-${++anonStores}`;
  storeStates.set(n, "loading");
  const wrapped = Promise.resolve(p).then(
    () => { if (storeStates.get(n) === "loading") storeStates.set(n, "loaded"); },
    () => { if (storeStates.get(n) === "loading") storeStates.set(n, "failed"); },
  );
  readyPromises.add(wrapped);
  wrapped.finally(() => readyPromises.delete(wrapped));
  return p;
}
export function markStoreLoaded(name) { storeStates.set(String(name), "loaded"); }
export function markStoreFailed(name) { storeStates.set(String(name), "failed"); }
// Other registries of unloaded stores are consulted too (each a function
// returning a list of labels, under its own key: the retrying loads, every
// json-document whose body has not been read); stateDbStatus and
// stateStoresLoaded read them all. A null fn removes that key's probe.
const unloadedProbes = new Map();
export function setUnloadedStoresProbe(fn, key = "default") {
  if (typeof fn === "function") unloadedProbes.set(String(key), fn); else unloadedProbes.delete(String(key));
}
// Stores holding a write that has not reached the database yet (a whole-body
// save that failed and is being re-sent): each a function returning labels.
// Any label turns the status word degraded, boot wait or not.
const unsavedProbes = new Map();
export function setUnsavedStoresProbe(fn, key = "default") {
  if (typeof fn === "function") unsavedProbes.set(String(key), fn); else unsavedProbes.delete(String(key));
}
/** Labels of the stores with a write that has not landed yet. */
export function unsavedStateStores() {
  const out = [];
  for (const probe of unsavedProbes.values()) {
    try { for (const n of probe() || []) out.push(String(n)); } catch { /* a probe never breaks the status */ }
  }
  return [...new Set(out)];
}
/** Labels of the stores whose first load has not succeeded (this registry plus the probes). */
export function unloadedStateStores() {
  const out = [];
  for (const [n, s] of storeStates) if (s !== "loaded") out.push(n);
  for (const probe of unloadedProbes.values()) {
    try { for (const n of probe() || []) out.push(String(n)); } catch { /* a probe never breaks the status */ }
  }
  return [...new Set(out)];
}
/** Whether every registered store has loaded. Always true without a database. */
export function stateStoresLoaded() {
  if (!stateDbEnabled()) return true;
  return unloadedStateStores().length === 0;
}
/**
 * Resolves when every registered store has settled its first load (bounded
 * by `timeoutMs`): "ready" when all loaded, "failed" when one rejected,
 * "timeout" when the bound was reached first.
 */
export async function stateStoresReady({ timeoutMs = 15_000 } = {}) {
  const all = Promise.all([...readyPromises]);
  let timer;
  // Not unref'd: during boot this timer is what keeps the process alive while every
  // store retries on unref'd timers; it is cleared as soon as the race settles.
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), timeoutMs); });
  const r = await Promise.race([all.then(() => "settled"), deadline]);
  clearTimeout(timer);
  bootWaitDone = true;
  if (r === "timeout") return r;
  return stateStoresLoaded() ? "ready" : "failed";
}

/**
 * Run `fn(client)` inside one transaction on a dedicated connection; commits
 * on return, rolls back on throw. The client's query() is the pg client's,
 * with its parameters cleaned as stateQuery's are.
 *
 * While the client is checked out it carries an `error` listener: pg emits
 * `error` on a connection that drops between statements, and the pool only
 * listens while the client is idle, so without one a Postgres restart or a
 * network reset mid-transaction is an uncaught exception. A client whose
 * connection broke is released with the error, so the pool discards it.
 * `timeoutMs` raises the statement limit for this transaction (a large import).
 */
export async function withStateTx(fn, { timeoutMs = 0 } = {}) {
  const p = await stateDb();
  if (!p) throw new Error("state database not configured");
  let client;
  try { client = await p.connect(); }
  catch (e) { noteFailure(e); throw e; }
  let broken = null;
  const onError = (err) => { broken = broken || err || new Error("connection error"); noteFailure(err); };
  client.on("error", onError);
  const hadOwnQuery = Object.prototype.hasOwnProperty.call(client, "query");
  const ownQuery = client.query;
  // The read limit per statement: the raised statement limit plus a margin,
  // else the default. Promise-style statements get the stall-aware timer
  // (a timeout breaks the connection, so it is discarded below); a
  // callback-style one keeps the driver's own timer.
  const readMs = timeoutMs > 0 ? timeoutMs + 2_000 : stateDbTimeouts().queryMs;
  const timed = (run) => withReadTimeout(run, readMs, (e) => { broken = broken || e; noteFailure(e); });
  client.query = function cleanedQuery(config, values, cb) {
    const callback = typeof values === "function" ? values : typeof cb === "function" ? cb : null;
    if (typeof config === "string") {
      const v = typeof values === "function" ? undefined : cleanParams(values, config);
      if (callback) return ownQuery.call(this, { text: config, values: v, query_timeout: readMs }, callback);
      return timed(() => ownQuery.call(this, config, v));
    }
    if (config && typeof config === "object" && typeof config.submit !== "function") {
      const c = { ...config };
      if (Array.isArray(c.values)) c.values = cleanParams(c.values, c.text);
      const v = typeof values === "function" || values === undefined ? undefined : cleanParams(values, c.text);
      if (callback) { if (!c.query_timeout) c.query_timeout = readMs; return ownQuery.call(this, c, v, callback); }
      return timed(() => (v === undefined ? ownQuery.call(this, c) : ownQuery.call(this, c, v)));
    }
    return ownQuery.call(this, config, values, cb);
  };
  try {
    await client.query("BEGIN");
    if (timeoutMs > 0) await client.query(`SET LOCAL statement_timeout = ${Math.floor(Number(timeoutMs))}`);
    const out = await fn(client);
    await client.query("COMMIT");
    noteSuccess();
    return out;
  } catch (e) {
    noteFailure(e);
    // A connection that dropped or hung cannot roll back; the pool discards
    // it below and Postgres rolls the transaction back when the session ends.
    if (!broken && isConnectionError(e) && e?.code !== "57014") broken = e;
    if (!broken) { try { await client.query("ROLLBACK"); } catch (re) { broken = re || e; } }
    throw e;
  } finally {
    if (hadOwnQuery) client.query = ownQuery; else delete client.query;
    if (broken) {
      // The listener stays on a discarded client: it may still emit while it closes.
      client.release(broken instanceof Error ? broken : true);
    } else {
      client.removeListener("error", onError);
      client.release();
    }
  }
}

/**
 * One statement outside any transaction, on a pooled connection that is
 * closed afterwards, with its own statement limit (`statementMs`, 0 for none):
 * for CREATE or DROP INDEX CONCURRENTLY, which Postgres refuses inside a
 * transaction block and which can run longer than the pool's statement limit.
 * The session setting dies with the connection, so it never reaches another
 * caller. Takes no lock of this module's (the caller decides who runs it).
 */
export async function stateStatementOutsideTx(text, { statementMs = 0 } = {}) {
  const p = await stateDb();
  if (!p) throw new Error("state database not configured");
  let client;
  try { client = await p.connect(); }
  catch (e) { noteFailure(e); throw e; }
  let broken = null;
  const onError = (err) => { broken = broken || err || new Error("connection error"); };
  client.on("error", onError);
  try {
    await client.query(`SET statement_timeout = ${Math.max(0, Math.floor(Number(statementMs) || 0))}`);
    return await client.query(text);
  } catch (e) {
    broken = broken || e;
    throw e;
  } finally {
    client.release(broken instanceof Error ? broken : true);
  }
}

// ---- one-time imports share a few slots ----------------------------------------
// A first boot with the database on imports every store's file at once, and a
// large import holds its pooled connection for as long as it takes to send.
// Unbounded, the imports took every connection and the reads queued behind
// them (other stores' loads, the first buyer calls) timed out waiting for one.
// Imports therefore run STATE_DB_IMPORT_CONCURRENCY (default 2) at a time,
// which leaves the rest of the pool to serving. Waiting for a slot holds no
// connection, so it is not bounded by the connect timeout. A slot holder that
// starts another import (nested) runs it inside its own slot.
const importSlotScope = new AsyncLocalStorage();
let importSlotsBusy = 0;
const importSlotWaiters = [];
const importSlots = () => Math.max(1, Math.floor(Number(process.env.STATE_DB_IMPORT_CONCURRENCY) || 2));
/** Run `fn` holding one of the import slots (see above). */
export async function withImportSlot(fn) {
  if (importSlotScope.getStore()) return fn();
  if (importSlotsBusy >= importSlots()) await new Promise((r) => importSlotWaiters.push(r));
  else importSlotsBusy++;
  try { return await importSlotScope.run(true, fn); }
  finally {
    const next = importSlotWaiters.shift();
    if (next) next(); else importSlotsBusy--;
  }
}

/**
 * Run an import exactly once per name (the imports table remembers it):
 * `run()` is called when no mark exists and the mark is written after it
 * returns, so a crash mid-import runs it again at the next boot. Two
 * containers booting at once both see no mark; `run` must therefore be
 * idempotent (insert-if-absent), which the SQLite-to-table imports are.
 */
export async function importOnce(name, { source = "", run }) {
  if (typeof run !== "function") throw new Error("importOnce needs run()");
  if (await imports.done(name)) return { imported: false };
  return withImportSlot(async () => {
    const out = await run();
    await imports.mark(name, { source, bytes: Number(out?.bytes) || 0 });
    return { imported: true, ...(out && typeof out === "object" ? out : {}) };
  });
}

/**
 * Wrap a scheduled tick so it runs under a lease: `leased(name, opts, fn)`
 * returns a function with fn's signature that answers `{ skipped: "leased" }`
 * when another holder has the lease, this process is already running it
 * (`reason: "busy"`), or the database could not say; fn's own result
 * otherwise. Without a database it is fn. `failOpen: true` only for loops
 * with no external effects (see withLease). Inside fn, `leaseStillHeld(name)`
 * is the fencing check before an external effect. While fn runs its name is
 * an active job (src/active-jobs.js), so a [loop-lag] stall line names it.
 */
export function leased(name, { ttlMs = 120_000, log = console.warn, failOpen = false, singleton = false, uptimeMs } = {}, fn) {
  if (typeof fn !== "function") throw new Error("leased needs a function");
  return async (...args) => {
    const r = await withLease(name, { ttlMs, log, failOpen, singleton, ...(uptimeMs !== undefined ? { uptimeMs } : {}) }, () => fn(...args));
    return r.ran ? r.result : { skipped: "leased", reason: r.reason };
  };
}

/** For /api/gateway-status: one word, never a number. */
export function stateDbStatus() {
  if (!stateDbEnabled()) return "off";
  if (connFault) return "degraded"; // a connection-class failure or a failed setup, until the next good statement
  if (bootWaitDone && !stateStoresLoaded()) return "degraded"; // a store whose first load never landed
  if (unsavedStateStores().length) return "degraded"; // a save that failed and has not landed yet
  if (!ready) return "idle";
  return "on";
}

/** Tests only: drop the configured schema and close the pool. */
export async function __dropStateSchema() {
  const p = getPool();
  if (!p) return;
  // A test's background writes can still hold row locks when it tears down;
  // DROP ... CASCADE then deadlocks with them (40P01). Retry the drop briefly.
  for (let attempt = 0; ; attempt++) {
    try { await p.query(`DROP SCHEMA IF EXISTS ${schema()} CASCADE`); return; }
    catch (e) { if (e?.code !== "40P01" || attempt >= 4) throw e; await new Promise((r) => setTimeout(r, 100 * (attempt + 1))); }
  }
}
export async function closeStateDb() {
  if (probeTimer) { clearInterval(probeTimer); probeTimer = null; }
  const p = pool;
  pool = null; ready = null;
  if (p) await p.end().catch(() => {});
}

/**
 * Run `fn(client)` in one transaction that holds a transaction-scoped
 * advisory lock for this schema, so the CREATE ... IF NOT EXISTS statements
 * of two containers booting at once on an empty schema run one after the
 * other instead of racing on the catalog. Commits on return, rolls back on
 * throw; the lock is released with the transaction.
 */
//
// Within one process the callers queue here first, so a store waiting for the
// lock does not hold a pooled connection while it waits: at boot a dozen
// stores create their tables at once, and each waiter used to hold one of the
// pool's connections idle in a lock wait while the other stores' reads queued
// for a connection. The advisory lock still orders two containers.
const schemaLockScope = new AsyncLocalStorage();
let schemaLockTail = Promise.resolve();
export async function withSchemaLock(fn, { timeoutMs = 0 } = {}) {
  const run = () => withStateTx(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [SCHEMA_LOCK_KEY, schema()]);
    return schemaLockScope.run(true, () => fn(client));
  }, { timeoutMs });
  if (schemaLockScope.getStore()) return run(); // nested: the outer holder already has the lock
  const prev = schemaLockTail;
  let done;
  schemaLockTail = new Promise((r) => { done = r; });
  try { await prev; return await run(); }
  finally { done(); }
}
