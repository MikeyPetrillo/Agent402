// CDP kit — agent-wallet onboarding tools powered by the Coinbase Developer
// Platform, reusing the same CDP_API_KEY_ID / CDP_API_KEY_SECRET that already
// drive x402 settlement (no new secrets). Env-gated like llm-kit: missing
// keys → 503 at call time, never a boot failure.
//
//   wallet-balances  $0.002  ERC-20 + native (and SPL) balances for any address,
//                            read from our own RPC lanes (wallet-balances-rpc.js)
//   testnet-fund     $0.001  base-sepolia faucet (USDC/ETH) — one tenth of a
//                            cent buys 1 full testnet USDC to rehearse the
//                            x402 loop safely (wallet-only: the faucet spends
//                            a shared per-account CDP budget)
//   onramp-link      $0.001  single-use Coinbase Onramp URL that lets a human
//                            buy USDC on Coinbase's own page for an agent's wallet
//   onchain-sql      $0.030  read-only ClickHouse-dialect SQL over Coinbase's
//                            indexed DECODED chain data (Base events/txs/
//                            blocks/user-ops/builder-code attributions,
//                            Solana token instructions) — no indexer to run
//   onchain-sql-schema $0.002 the table/column schema for the above, served
//                            from the schema kept in onchain-sql-schema.js
//
// Auth: CDP REST uses a short-lived JWT (ES256 for PEM EC keys, EdDSA for
// base64 Ed25519 keys) with a per-request `uris` claim. Implemented on
// node:crypto — the @coinbase/cdp-sdk dependency tree (axios/viem/solana-kit)
// is far heavier than the three REST calls we make. Claim structure mirrors
// the SDK's auth/utils/jwt.ts exactly.
import { minOf } from "../spread-safe.js";
import { createPrivateKey, createSign, randomBytes, sign as edSign, createHash } from "node:crypto";
import { redactSecrets } from "./redact.js";
import { partialFields } from "../partial-answer.js";
import { unreadShare, listPriceUsdOf, unreadShareRule } from "../unread-share.js";
import { upstreamFetch, underBudgetAll, PAYMENT_WINDOW_BUDGET_MS, currentBudget, withBudget, isUpstreamFailure, OPTIONAL_READ_FLOOR_MS } from "../upstream-deadline.js";
import { paymentHeaderOf } from "../payer.js";
import { decodePaymentHeader } from "../payment-header.js";
import { isSvmNetwork } from "../svm-payer.js";
import { onFinalResponse, currentRequestScope } from "../request-timing.js";
import { clientGoneError, clientGoneBeforeFirstByte } from "../hangup-settlement.js";
import { noteSqlCall } from "../sql-query-stats.js";
import { ONCHAIN_SQL_SCHEMA, SCHEMA_UPDATED } from "./onchain-sql-schema.js";
import { readWalletBalances } from "./wallet-balances-rpc.js";
import { notChargedHere } from "../not-charged.js";
import { lightningAnyEnabled } from "../lightning-config.js";
const SCHEMA_NOTE = "Table and column names with their types, as this service maintains them; on Base Sepolia the base tables are read under the base_sepolia. prefix.";

const CDP_HOST = "api.cdp.coinbase.com";

const keyId = () => (process.env.CDP_API_KEY_ID || "").trim();
const keySecret = () => (process.env.CDP_API_KEY_SECRET || "").trim();
// The SQL API (query run and schema) may sign with a key pair of its own,
// CDP_SQL_API_KEY_ID + CDP_SQL_API_KEY_SECRET, so its request budget is the
// SQL key's and settlement (src/cdp-facilitator.js, the main pair only) never
// shares it. Both halves must be set: with either missing the SQL reads sign
// with the main pair whole, never one half of each. Read at call time; a key
// is never logged (the id rides the token's kid and sub, and redactSecrets
// scrubs both variables by name from any upstream text).
const sqlKeyId = () => (process.env.CDP_SQL_API_KEY_ID || "").trim();
const sqlKeySecret = () => (process.env.CDP_SQL_API_KEY_SECRET || "").trim();
const SQL_API_PATH_RE = /^\/platform\/v2\/data\/query\/(run|schema)$/;
/** The key pair a CDP call to `path` signs with: { apiKeyId, apiKeySecret,
 *  source } with source "sql" (the SQL API's own pair) or "main". */
export function cdpCredentialsFor(path) {
  const pathname = String(path ?? "").split("?")[0];
  if (SQL_API_PATH_RE.test(pathname) && sqlKeyId() && sqlKeySecret()) return { apiKeyId: sqlKeyId(), apiKeySecret: sqlKeySecret(), source: "sql" };
  return { apiKeyId: keyId(), apiKeySecret: keySecret(), source: "main" };
}

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");

/** Mint a CDP REST JWT for one request. Exported for the offline unit test.
 *  The uris claim signs the PATHNAME only — query strings are excluded
 *  (mirrors the SDK's url.pathname; signing the query yields HTTP 401). */
export async function mintCdpJwt({ method, path, apiKeyId = keyId(), apiKeySecret = keySecret(), host = CDP_HOST }) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    sub: apiKeyId,
    iss: "cdp",
    uris: [`${method} ${host}${path.split("?")[0]}`],
    iat: now,
    nbf: now,
    exp: now + 120,
  };
  let alg, key;
  if (apiKeySecret.includes("-----BEGIN")) {
    alg = "ES256";
    // ES256 is P-256 only: a PEM holding another curve or key type would sign
    // a token CDP refuses, so it is refused here, naming the type, never the key.
    const pk = createPrivateKey(apiKeySecret);
    const curve = pk.asymmetricKeyDetails?.namedCurve;
    if (pk.asymmetricKeyType !== "ec" || curve !== "prime256v1") {
      throw bad(`CDP key secret is a PEM ${pk.asymmetricKeyType}${curve ? ` (${curve})` : ""} key; ES256 needs an EC P-256 key`, 503);
    }
    key = { key: pk, dsaEncoding: "ieee-p1363" };
  } else {
    const decoded = Buffer.from(apiKeySecret, "base64");
    if (decoded.length !== 64) throw bad("CDP key secret is neither a PEM EC key nor a base64 Ed25519 key", 503);
    alg = "EdDSA";
    key = createPrivateKey({
      key: { kty: "OKP", crv: "Ed25519", d: decoded.subarray(0, 32).toString("base64url"), x: decoded.subarray(32).toString("base64url") },
      format: "jwk",
    });
  }
  const header = { alg, kid: apiKeyId, typ: "JWT", nonce: randomBytes(16).toString("hex") };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signature = alg === "ES256"
    ? createSign("SHA256").update(signingInput).sign(key)
    : edSign(null, Buffer.from(signingInput), key);
  return `${signingInput}.${b64url(signature)}`;
}

/** One authenticated CDP REST call with repo-standard error attribution.
 *
 * Retries transient failures with backoff and a fresh JWT per attempt: an
 * HTTP 5xx or a network error up to ATTEMPTS times, a 429 at most once
 * (honoring a short Retry-After). A request that may have taken effect (a
 * non-idempotent POST: faucet, onramp session) is never retried after a
 * transport timeout. Client errors fail fast; 401/403 is this server's
 * configuration and answers "not configured"; a final 429 is a 503 with no
 * upstream detail. Every refusal here is >= 400, so the buyer is not charged. */
const RETRY_AFTER_CAP_MS = 2000;
function retryAfterMs(res) {
  const raw = res?.headers?.get?.("retry-after");
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0) return Math.min(RETRY_AFTER_CAP_MS, n * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.min(RETRY_AFTER_CAP_MS, Math.max(0, at - Date.now())) : null;
}

// DEADLINES (src/upstream-deadline.js): each attempt runs under its own cap
// and the handler budget, and a retry (with its backoff) is started only while
// the budget can hold it, so the retry walk answers inside the payment window
// instead of running up to five full caps. An attempt that outlives its cap,
// or a host that cannot be reached, is a 503 naming the upstream and the step,
// attributed upstream, never a 504. Outside a handler (a scheduled read) an
// attempt keeps its own cap.
const CDP_READ_MS = 15_000;
let cdpReadMs = CDP_READ_MS;
export function _setCdpReadMsForTest(ms) { cdpReadMs = ms || CDP_READ_MS; }
// A 502 or 504 on a SQL query that took this long is the data API's answer
// to a query that ran past its time limit: resending the same query fails
// the same way, so it is answered once, with how to narrow it.
let slowQueryGatewayMs = 8_000;
export function _setSlowQueryGatewayMsForTest(ms) { slowQueryGatewayMs = ms; }
function cdpStep(path) {
  if (/\/faucet$/.test(path)) return "faucet";
  if (/\/token-balances\//.test(path)) return "token balances";
  if (/\/onramp\/sessions$/.test(path)) return "onramp session";
  if (/\/data\/query\/schema$/.test(path)) return "query schema";
  if (/\/data\/query\/run$/.test(path)) return "query";
  return "request";
}

/** An upstream body for a log line, with anything that may echo a buyer's
 *  query literal (quoted strings, hex, long numbers) replaced. */
export function redactLiterals(text) {
  return String(text || "").replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.){24,}"/g, "'…'").replace(/\b0x[0-9a-f]{6,}\b/gi, "0x…").replace(/\b\d{6,}\b/g, "#");
}

/** A query with every string literal's inside and every comment blanked,
 *  the same length as the query, so a keyword check reads only code and a
 *  position in it is a position in the query. One pass, so a quote inside a
 *  comment or a comment marker inside a string is read as what it is. In
 *  this dialect a string is single-quoted; double quotes and backticks quote
 *  identifiers and are kept. */
// A string that is never closed runs to the end (linear; a backtracking
// pattern was quadratic on an unclosed string of escaped quotes). An
// identifier in double quotes or backticks is one token, so a quote or a
// comment marker inside it is neither a string nor a comment.
// A literal that never closes runs to the end of input; a lone backslash as
// its last character is taken by the `\\?` so the run ends there too, else
// every quote position would rescan to the end (quadratic, measured 5 s on
// 60,000 characters of escaped quotes ending in a backslash).
// A heredoc ($$...$$ or $tag$...$tag$) is a string too, read to its own closing
// tag or the end, so a quote inside one opens nothing. (Its tag is the second
// group; the callbacks name it and pass it by.)
const SQL_TOKENS = /('(?:[^'\\]|\\.)*\\?(?:'|$)|\$(\w*)\$[\s\S]*?(?:\$\2\$|$))|("(?:[^"\\]|\\.)*\\?(?:"|$)|`(?:[^`\\]|\\.)*\\?(?:`|$))|(\/\*[\s\S]*?(?:\*\/|$)|--[^\n]*|#[^\n]*)/g;
export function sqlCode(sql) {
  return String(sql || "").replace(SQL_TOKENS, (m, str, _tag, ident) => (str ? "'" + "_".repeat(Math.max(0, m.length - 2)) + m[m.length - 1].replace(/[^']/, "'") : ident ? m : m.replace(/[^\n]/g, " ")));
}
/** sqlCode with identifier quotes removed, for keyword and table checks
 *  (`solana`.`instructions` and "block_time" read as the plain names). */
export function sqlNorm(sql) {
  return sqlCode(sql).replace(/[`"]/g, "");
}
/** sqlCode with the inside of every quoted identifier blanked too (its
 *  quotes kept, length kept), for reading clauses by position: a column
 *  named "a limit 5" is not a LIMIT and "(select" opens no subquery. */
function sqlClauses(sql) {
  return String(sql || "").replace(SQL_TOKENS, (m, str, _tag, ident) => {
    if (str) return "'" + "_".repeat(Math.max(0, m.length - 2)) + m[m.length - 1].replace(/[^']/, "'");
    if (ident) return m.length > 1 && m[m.length - 1] === m[0] ? m[0] + "_".repeat(m.length - 2) + m[0] : m[0] + "_".repeat(m.length - 1);
    return m.replace(/[^\n]/g, " ");
  });
}
/** The query with comments blanked and strings kept, for reading values. */
function sqlNoComments(sql) {
  return String(sql || "").replace(SQL_TOKENS, (m, str, _tag, ident) => (str || ident ? m : m.replace(/[^\n]/g, " ")));
}

/** A query's shape for a log line: length, tables, clauses. No literals. */
export function sqlShape(sql) {
  const s = sqlNorm(sql);
  const tables = [...new Set([...s.matchAll(/\b(?:from|join)\s+([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)/gi)].map((m) => m[1].toLowerCase()))].slice(0, 6);
  const has = (re) => (re.test(s) ? 1 : 0);
  return `len=${s.length},tables=${tables.join("+") || "-"},where=${has(/\bwhere\b/i)},limit=${has(/\blimit\b/i)},groupby=${has(/\bgroup\s+by\b/i)},orderby=${has(/\border\s+by\b/i)},joins=${(s.match(/\bjoin\b/gi) || []).length},timefilter=${has(/\bblock_(?:timestamp|number|time|slot)\b[^;]{0,400}?(?:>|<|between)/i)}`;
}

// The failure monitor skips a fetch carrying this key (src/tool-failure-monitor.js).
const NO_OUTCOME = Symbol.for("agent402.noOutcome");

// Whether the query service answers a known-good query, read only when a
// buyer's query fails slowly, so a query too heavy for the service is told
// apart from an outage of the service. The known-good query reads the table
// the buyer's query read, so a table that fails on its own is not read as
// the buyer's fault. Three verdicts:
//   "ok"       it answered 2xx: kept HEALTH_TTL_MS.
//   "failing"  it answered a 5xx: the service is failing; kept HEALTH_TTL_MS.
//   "unknown"  our own check timed out, could not reach the host, or got any
//              other answer: nothing is known about the service, so it is
//              never read as an outage. Kept HEALTH_UNKNOWN_TTL_MS only, so a
//              burst of slow failures sends one check, not one per call.
// The Solana check is bounded by block_time, the table's only pruning key
// (see solanaRangeRefusal), so it reads the newest rows and nothing else.
export const QUERY_HEALTH_SQL = Object.freeze({
  solana: "SELECT block_slot FROM solana.instructions WHERE block_time > now() - INTERVAL 1 DAY LIMIT 1",
  base: "SELECT block_number FROM base.blocks LIMIT 1",
});
export const HEALTH_TTL_MS = 5 * 60_000;
export const HEALTH_UNKNOWN_TTL_MS = 30_000;
// A "failing" reading is kept a minute, not five: one 5xx on the known-good
// query then speaks for at most a minute of buyers, while a real outage is
// re-read and still reported to every buyer after it.
export const HEALTH_FAILING_TTL_MS = 60_000;
// The service's gateway answers a query that runs past its window with a
// 502 at about 10 s, so a check given 12 s always gets the service's own
// answer (rows, or that 502) rather than our timeout, while a busy service
// still has its full window. The buyer's call is then at most CDP_READ_MS
// plus this, far inside the payment-window budget the handler runs under,
// which the check's cap also composes with.
export const HEALTH_TIMEOUT_MS = 12_000;
let healthTimeoutMs = HEALTH_TIMEOUT_MS;
const queryHealth = new Map(); // table -> { verdict, at }
const healthInflight = new Map(); // table -> promise
function healthTableOf(sql) { return /\bsolana\s*\.\s*instructions\b/i.test(sqlNorm(sql)) ? "solana" : "base"; }
const healthTtl = (verdict) => verdict === "unknown" ? HEALTH_UNKNOWN_TTL_MS : verdict === "failing" ? HEALTH_FAILING_TTL_MS : HEALTH_TTL_MS;
async function queryServiceHealth(sql = "", now = Date.now()) {
  const table = healthTableOf(sql);
  const known = queryHealth.get(table);
  if (known && now - known.at < healthTtl(known.verdict)) return known.verdict;
  if (!healthInflight.has(table)) {
    healthInflight.set(table, (async () => {
      let verdict = "unknown";
      // Its own cap, composed with the buyer's remaining budget: it runs on
      // an error path, after the buyer's call. Its outcome is logged here, as
      // our check's, never as the service's.
      const ctx = { label: "Coinbase Developer Platform", step: "query health", timeoutMs: healthTimeoutMs, tag: null };
      try {
        const path = SQL_QUERY_PATH;
        if (!(await takeSqlSendSlot(slotWaitMs()))) throw Object.assign(new Error("no send slot"), { upstreamFailure: "paced" });
        const jwt = await mintCdpJwt({ method: "POST", path });
        const r = await upstreamFetch(`https://${CDP_HOST}${path}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
          body: JSON.stringify({ sql: QUERY_HEALTH_SQL[table] }),
        }, ctx);
        await readBounded(r);
        verdict = r.ok ? "ok" : r.status >= 500 ? "failing" : "unknown";
        if (!r.ok) console.warn(`[cdp] query health: the known-good ${table} query answered HTTP ${r.status}: ${verdict === "failing" ? "the query service is failing" : "verdict unknown"}`);
      } catch (e) {
        verdict = "unknown";
        console.warn(e?.upstreamFailure === "deadline"
          ? `[cdp] query health: our check of the ${table} table timed out after ${ctx.cap ?? healthTimeoutMs} ms; verdict unknown (a timeout of our check, not a failure of the service)`
          : `[cdp] query health: our check of the ${table} table could not be sent (${e?.upstreamFailure || e?.name || "error"}); verdict unknown`);
      }
      queryHealth.set(table, { verdict, at: Date.now() });
      return verdict;
    })().finally(() => { healthInflight.delete(table); }));
  }
  return healthInflight.get(table);
}
/** true / false / "unknown" set a reading ("ok" / "failing" / "unknown"); null clears it. */
export function _setQueryHealthForTest(ok, table = null) {
  const tables = table ? [table] : Object.keys(QUERY_HEALTH_SQL);
  const verdict = ok === true ? "ok" : ok === false ? "failing" : ok;
  for (const t of tables) { if (ok === null) queryHealth.delete(t); else queryHealth.set(t, { verdict, at: Date.now() }); }
}
export function _setHealthTimeoutMsForTest(ms) { healthTimeoutMs = ms || HEALTH_TIMEOUT_MS; }
/** Moves every kept reading `ms` into the past (a later call, without waiting). */
export function _ageQueryHealthForTest(ms) { for (const v of queryHealth.values()) v.at -= ms; }

// Buyer queries in flight at once. The query service rate-limits the
// project (its documented default is 2 queries a second), whose keys also
// sign facilitator calls, so the RATE of queries sent is held by the send
// pacer below, and this cap bounds what a burst holds on this server: a
// query and its answer (the service sends at most about 1 MB; SQL_SEND_LIMIT_BYTES)
// in memory, and one parse of it on the event loop. Measured 2026-11-18 on a
// local boot, every query answered 1,000 rows (about 1 MB) after 1.5 s: a
// burst of 60 calls at once held the longest event-loop turn near 50 ms at
// cap 2, 8 and 16 alike (the burst's own arrival, not the cap); 6 calls a
// second for 15 s held it at 23 ms with RSS peaking 87 MB over idle at cap 8
// (37 MB at cap 2, 126 MB at 16). At cap 2 a query that takes 1.5 s caps the
// server at 1.3 queries a second, and a slower one far lower, under the
// project's rate; at 8 the pacer is what holds the rate.
// ONCHAIN_SQL_INFLIGHT_MAX overrides it (1 to 16). Past the cap a query
// waits for a place, first come first served, as far out as a send slot may
// be (the slot reach, within the handler budget): a place that comes free is
// handed to the first waiting query. Past that it is refused (429, never
// charged) and told when to retry.
const intIn = (v, def, lo, hi) => { const n = Number(v); return v != null && v !== "" && Number.isInteger(n) && n >= lo && n <= hi ? n : def; };
export const BUYER_QUERY_INFLIGHT_DEFAULT = 8;
export const BUYER_QUERY_INFLIGHT_MAX = intIn(process.env.ONCHAIN_SQL_INFLIGHT_MAX, BUYER_QUERY_INFLIGHT_DEFAULT, 1, 16);
let buyerQueriesInflight = 0;
export function _buyerQueriesInflightForTest() { return buyerQueriesInflight; }
const placeWaiters = []; // first come first served: { resolve, timer }
/** Takes an in-flight place, waiting up to maxWaitMs for one; false when none came. */
function takeBuyerPlace(maxWaitMs) {
  if (buyerQueriesInflight < BUYER_QUERY_INFLIGHT_MAX && placeWaiters.length === 0) { buyerQueriesInflight++; return Promise.resolve(true); }
  if (!(maxWaitMs > 0)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const w = { resolve, timer: null };
    w.timer = setTimeout(() => { const i = placeWaiters.indexOf(w); if (i >= 0) placeWaiters.splice(i, 1); resolve(false); }, maxWaitMs);
    placeWaiters.push(w);
  });
}
/** Gives a place back: to the first waiting query, else to the count. */
function releaseBuyerPlace() {
  const w = placeWaiters.shift();
  if (w) { clearTimeout(w.timer); w.resolve(true); return; }
  buyerQueriesInflight--;
}

// The send pacer: every query this server sends to the query service (a
// buyer's query, its retry and recovery runs, the health check, the
// revenue reads) takes the next send slot first, slots CDP_SQL_SEND_GAP_MS
// apart on each replica (default 625 ms times RATE_LIMIT_REPLICAS: under 2
// a second across the project in any one-second window). A send waits for
// its slot up to SQL_SLOT_WAIT_MS (3 s) or SQL_SLOT_WAIT_SLOTS gaps,
// whichever is longer: as many slots out as 3 s holds at the default gap
// (four), so a wider gap (more replicas) leaves a query the same number of
// sends ahead of it, never fewer. A send whose slot is further off than that
// (or than the handler budget less a read) takes no slot and is refused as
// busy. At one replica two sends may go back to back (SQL_SEND_BURST): a send
// waits only for the send two before it plus two gaps, the same long-run
// rate, at most two sends in any two gaps (under 2 a second at the default
// gap), and never a later slot than one gap per send would give, so a pair
// of calls never waits. At more replicas each keeps one gap per send: a pair
// on every replica would add up past the project's rate. This server's own reads (ownSqlQuery) take a slot only when no
// other query is waiting for one (a wait of at most one gap: the spacing
// after the last send), so they never queue ahead of a buyer's query.
export const SQL_QUERY_PATH = "/platform/v2/data/query/run";
export const SQL_SLOT_WAIT_MS = 3_000;
export const SQL_SEND_GAP_DEFAULT_MS = 625;
export const SQL_SLOT_WAIT_SLOTS = Math.floor(SQL_SLOT_WAIT_MS / SQL_SEND_GAP_DEFAULT_MS);
export const SQL_SEND_GAP_MIN_MS = 100;
/** How far off a send's slot may be for it to wait, at a gap in force of `gapMs`. */
export function sqlSlotWaitMs(gapMs) { return Math.max(SQL_SLOT_WAIT_MS, SQL_SLOT_WAIT_SLOTS * gapMs); }
// The widest gap a replica runs, whatever the knob and the replica count
// multiply to: at it a send waits at most SQL_SLOT_WAIT_SLOTS gaps (10 s) for
// its slot, well inside the handler budget. Held there, more than four
// replicas at the default gap reach the service's documented 2 a second
// between them: its own 429 then answers (retried once, then the uncharged
// 503), and the boot line names the setting.
export const SQL_SEND_GAP_MAX_MS = 2_500;
export const SQL_SEND_BURST = 2;
/** The send gap in force, and what was not taken as set (logged at boot by
 *  name, never by value): CDP_SQL_SEND_GAP_MS when it is not a whole number
 *  of at least SQL_SEND_GAP_MIN_MS (`invalid`: the default is used), and the
 *  gap times the replicas when it is past SQL_SEND_GAP_MAX_MS (`over`: held
 *  there), named by the settings that made it. */
export function sqlSendGapConfig(env = process.env) {
  const rejected = [];
  const raw = env.CDP_SQL_SEND_GAP_MS;
  const set = raw != null && raw !== "";
  const asked = Number(raw);
  const valid = set && Number.isInteger(asked) && asked >= SQL_SEND_GAP_MIN_MS;
  if (set && !valid) rejected.push({ name: "CDP_SQL_SEND_GAP_MS", why: "invalid" });
  const replicas = Math.max(1, Math.floor(Number(env.RATE_LIMIT_REPLICAS)) || 1);
  const product = (valid ? asked : SQL_SEND_GAP_DEFAULT_MS) * replicas;
  if (product > SQL_SEND_GAP_MAX_MS) rejected.push({ name: [valid ? "CDP_SQL_SEND_GAP_MS" : null, replicas > 1 ? "RATE_LIMIT_REPLICAS" : null].filter(Boolean).join(" times "), why: "over" });
  return { gapMs: Math.min(product, SQL_SEND_GAP_MAX_MS), burst: replicas > 1 ? 1 : SQL_SEND_BURST, rejected };
}
export function sqlSendGapMs(env = process.env) { return sqlSendGapConfig(env).gapMs; }
/** One line per setting not taken as set: its name and the gap in force. */
export function sqlSendGapWarnings(env = process.env) {
  const { gapMs, rejected } = sqlSendGapConfig(env);
  return rejected.map(({ name, why }) => (why === "invalid"
    ? `[cdp] ${name} is not a whole number of milliseconds of at least ${SQL_SEND_GAP_MIN_MS} and is not used`
    : `[cdp] the send gap set by ${name} is past ${SQL_SEND_GAP_MAX_MS} ms (a send waits up to ${SQL_SLOT_WAIT_SLOTS} gaps for its slot) and is held there`)
    + `; queries to the query service are sent ${gapMs} ms apart`);
}
// The slots given out last (at most sqlSendBurst of them, ascending).
let lastSqlSlots = [];
let sqlSendGap = sqlSendGapMs();
let sqlSendBurst = sqlSendGapConfig().burst;
for (const line of sqlSendGapWarnings()) console.warn(line);
// The pacer's clock and its wait, replaceable in a test so a schedule is
// read as the slot times it gave, not as timer firings on a loaded machine.
// A monotonic clock: a wall clock stepped back (or forward) never moves the
// slots already given out.
const realPacerClock = { now: () => performance.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
let pacerClock = realPacerClock;
export function _setSqlPacerClockForTest(clock = null) { pacerClock = clock ? { ...realPacerClock, ...clock } : realPacerClock; }
export function _resetSqlPacerForTest(gapMs = null, burst = null) { lastSqlSlots = []; sqlSendGap = gapMs ?? sqlSendGapMs(); sqlSendBurst = burst ?? sqlSendGapConfig().burst; }
/** The next send slot at `now`: after the last slot given, and the burst-th
 *  slot back plus that many gaps. */
function nextSqlSlot(now) {
  const n = lastSqlSlots.length;
  let at = n ? Math.max(now, lastSqlSlots[n - 1]) : now;
  if (n >= sqlSendBurst) at = Math.max(at, lastSqlSlots[n - sqlSendBurst] + sqlSendBurst * sqlSendGap);
  return at;
}
/** Waits for the next send slot; resolves false (no slot taken) when it is further off than maxWaitMs. */
export async function takeSqlSendSlot(maxWaitMs = sqlSlotWaitMs(sqlSendGap), now = pacerClock.now()) {
  const at = nextSqlSlot(now);
  if (at - now > Math.max(0, maxWaitMs)) return false;
  lastSqlSlots.push(at);
  if (lastSqlSlots.length > sqlSendBurst) lastSqlSlots.splice(0, lastSqlSlots.length - sqlSendBurst);
  if (at > now) await pacerClock.sleep(at - now);
  return true;
}
function slotWaitMs() {
  const budget = currentBudget();
  const reach = sqlSlotWaitMs(sqlSendGap);
  return budget ? Math.min(reach, budget.remaining() - OPTIONAL_READ_FLOOR_MS) : reach;
}
// The busy refusal (429, shed, never charged): no in-flight place within
// reach, or a buyer's first send with no slot in reach. Retry-After is 4 s
// plus a random 0 to 2 s, so callers refused together (a burst, or two
// replicas' worth) do not all come back in the same second. The request is
// marked so
// server.js counts the refusal by caller once its response has ended
// (src/sql-query-stats.js noteSqlBusy) and a top payer's feeds
// onchainSqlBusy (src/top-buyer-failures.js).
export const SQL_BUSY_RETRY_AFTER_MIN_S = 4;
export const SQL_BUSY_RETRY_AFTER_SPREAD_S = 2;
function sqlBusyRefusal(text) {
  const e = bad(`${text}${notChargedHere()}`, 429);
  e.retryAfter = SQL_BUSY_RETRY_AFTER_MIN_S + Math.floor(Math.random() * (SQL_BUSY_RETRY_AFTER_SPREAD_S + 1));
  e.hint = "busy"; e.shed = true; // a capacity refusal, not a tool failure
  try { const scope = currentRequestScope(); if (scope) scope.onchainSqlBusy = true; } catch { /* bookkeeping only */ }
  return e;
}

// One [cdp] 5xx line per status and query shape a minute: a buyer resending
// the same failing query does not repeat it.
const loggedAt = new Map();
function logOnce(key, now = Date.now()) {
  const last = loggedAt.get(key);
  if (last && now - last < 60_000) return false;
  if (loggedAt.size > 500) loggedAt.clear();
  loggedAt.set(key, now);
  return true;
}
export function _resetCdpLogThrottleForTest() { loggedAt.clear(); }

// The text of a buyer's query the query service could not answer, in the
// operational log (operator-only) so the exact query can be run again by
// hand: the shape alone does not say what in it reads past the service's
// limits. Once per distinct query a minute; the owner approved this on
// 2026-11-03, and /privacy names it.
// The lines are bounded by bytes a minute (FAILED_QUERY_LOG_BYTES_PER_MIN):
// a buyer whose every query fails can send a distinct 60 KB query per call,
// and "once per distinct query" alone would let it write that much log per
// refusal. Past the budget the line keeps the query's head, length and hash.
export const FAILED_QUERY_LOG_BYTES_PER_MIN = 256 * 1024;
const FAILED_QUERY_LOG_HEAD = 1024;
let failedQueryLogWindow = 0, failedQueryLogBytes = 0;
export function _resetFailedQueryLogBudgetForTest() { failedQueryLogWindow = 0; failedQueryLogBytes = 0; }
// The budget's wall clock, replaceable in a test so a run of lines is read
// inside one minute, or across one, by choice and not by when it ran.
let failedQueryLogNow = () => Date.now();
export function _setFailedQueryLogClockForTest(now = null) { failedQueryLogNow = now || (() => Date.now()); }
function logFailedBuyerQuery(status, tookMs, sql, now = failedQueryLogNow()) {
  const text = String(sql || "");
  if (!text) return;
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  if (!logOnce(`sql|${hash}`, now)) return;
  const minute = Math.floor(now / 60_000);
  if (minute !== failedQueryLogWindow) { failedQueryLogWindow = minute; failedQueryLogBytes = 0; }
  const whole = failedQueryLogBytes + text.length <= FAILED_QUERY_LOG_BYTES_PER_MIN;
  failedQueryLogBytes += whole ? text.length : FAILED_QUERY_LOG_HEAD;
  console.warn(`[cdp] failed buyer query (HTTP ${status} after ${tookMs}ms${whole ? "" : `, ${text.length} chars, sha256 ${hash}, head only: the minute's log budget is spent`}): ${JSON.stringify(whole ? text : text.slice(0, FAILED_QUERY_LOG_HEAD))}`);
}
export function _cdpLogThrottleSizeForTest() { return loggedAt.size; }
export function _cdpLogOnceForTest(key, now) { return logOnce(key, now); }

// A buyer's SQL query (onchain-sql): the query service answers a 5xx when a
// result is too large to return (an instant 500; a wide table's slow 502),
// and the same query fails the same way, so it is tried twice at most, a
// slow 502/504 once, and the answer says how to narrow it.
const QUERY_ATTEMPTS = 2;
// A slow 502/504 is this query running past the service's time window
// unless a known-good query is answered with a 5xx too: the caller's to
// narrow, answered 422 so one buyer's heavy query is a buyer outcome, not a
// tool failure, also when our check of the service could not finish. With
// the known-good query failing too, or an instant 500 (twice), it stays a
// 502, so an outage of the service still reads as one.
function narrowQueryError(status, tookMs, sql = "", answerStatus = 502) {
  const solana = /\bsolana\./i.test(sql);
  const days = solana ? blockTimeRangeDays(sql) : null;
  const span = days === null ? null : days < 1 ? `${Math.max(1, Math.round(days * 24))} hours` : `${Math.round(days)} days`;
  const covered = span ? ` This query covers about ${span} of solana.instructions; what it reads depends on its columns and filters (measured: a day answers in seconds, a week does for some filters and not others).` : "";
  const range = solana ? "a shorter block_time range (start at a day, e.g. WHERE block_time > now() - INTERVAL 1 DAY, and cover a longer period in steps)" : "a block_number range or an address filter";
  const e = bad(`CDP's query service could not return this result (HTTP ${status} after ${(tookMs / 1000).toFixed(1)} s). It answers this way when a query runs past its answer window of about 10 s, reads more than its 100 GB per-query limit, or returns a result too large to send.${covered} Narrow it: select fewer columns, add ${range}, or lower the LIMIT; resending it unchanged fails the same way.${notChargedHere()}`, answerStatus);
  e.hint = "narrow-query";
  return e;
}

// The query service answers an instant 500 (its generic internal error)
// when a result is too large to send: measured 2026-11-03 on a buyer's
// query whose rows were about 40 KB each: 50 rows and more failed every
// time, 25 rows (about 1 MB) answered about three runs in four, 10 to 20
// rows (0.4 to 0.8 MB) nearly always; the same query counted in 0.3 s. So
// the edge is about 1 MB with some noise under it: the capped re-run asks
// for 10 rows, is tried again while the call's query budget holds, and the
// LIMIT it suggests keeps an answer under about 500 KB. Resending the query
// unchanged fails the same way.
export const SQL_RECOVER_ROWS = 10;
export const SQL_SEND_LIMIT_BYTES = 500_000;
// Queries one call may send to the query service, the buyer's own included:
// every query is metered upstream, and the recovery of a result the service
// could not send (the row-size measure, the filtered run, the small re-run)
// could reach six per call. The budget is one counter on the call, spent
// where a query is sent (cdpFetch), so no path can send a fifth; with it
// spent the recovery answers the uncharged narrow-query 422. The health
// probe (queryServiceHealth) is not counted: it runs at most once per table
// every HEALTH_TTL_MS (HEALTH_UNKNOWN_TTL_MS for an unknown verdict) across
// every call, under its own memo and timeout. A plain row select whose whole
// range ran past the service's window is read one day at a time
// (dayWindowAnswer) inside the same budget: the days spend what the
// whole-range send left, and the answer marks the rest as not read.
export const SQL_QUERY_BUDGET = 3;
// Queries a call that is read one day at a time may send in all, the
// whole-range send included. scripts/test-pricing-margin.js holds this many
// queries plus a settlement inside onchain-sql's margin bound at its price.
export const SQL_WINDOW_MAX_QUERIES = SQL_QUERY_BUDGET;
const SQL_WINDOW_DAYS_PER_CALL = SQL_WINDOW_MAX_QUERIES - 1;
// The per-call limit as the tool's descriptions state it.
// How the v1 routes give 64-bit and wider integer columns (narrower ones
// arrive as JSON numbers), in the words both descriptions use.
const SQL_V1_TEXT = "Integer columns of 64 bits or wider (counts, sums of integers, block numbers) come back as JSON strings, as the query service sends them; onchain-sql-v2 gives them as JSON numbers.";
// The lean tier's form of it.
const SQL_V1_LEAN_TEXT = "Integer columns of 64 bits or wider (counts, sums of integers, block numbers) come back as JSON strings, as the query service sends them; onchain-sql-lean-v2 gives them as JSON numbers.";
// The payments final before the call, as an uncharged answer's exception: a
// Tempo push, and a Lightning payment while a Lightning wire is on (the rail
// pays before the run and offers every priced route of these tools).
const SQL_PREPAID_OWED = lightningAnyEnabled()
  ? "(a Tempo push or Lightning payment is final before the call and is booked as owed)"
  : "(a Tempo push payment is final before the call and is booked as owed)";
// What the v2 routes do differently, in the words both descriptions use.
const SQL_V2_NUMBERS = "Integer columns the query service types as integers (counts, sums of integers, block numbers) come back as JSON numbers, named in integerColumns; a column holding any value too large for an exact JSON number (past 2^53-1) comes back as exact text in every row and is named in integersAsText. Columns the service types as text, such as value, transaction hashes and addresses, stay text.";
// How the v2 routes learn the column types (the query service answers rows
// only), in the words the descriptions use.
const SQL_V2_TYPE_READ = `The query service sends rows without column types, so when a row holds integer-looking text one more query inside the call's query budget reads them without reading any rows; a WITH query or a query with a subquery serves the rows as sent with columnTypesRead false. A failed or timed-out type read answers 503 with Retry-After and is not charged ${SQL_PREPAID_OWED}.`;
// onchain-sql-v2's own exception (the lean tier always holds its one type
// read): a call that spent its query budget has no query left for one.
const SQL_V2_BUDGET_EXCEPTION = "A call that uses its whole query budget, such as a solana.instructions day walk, may return integer columns as text with columnTypesRead false.";
// The column types of one query text are kept this long (sqlColumnTypes).
const SQL_TYPE_CACHE_HOURS = 6;
export const SQL_TYPE_CACHE_MS = SQL_TYPE_CACHE_HOURS * 60 * 60 * 1000;
const SQL_WINDOW_SENTENCE = `A plain row select on solana.instructions over more than a day whose whole range runs past the query service's time window is read one UTC day at a time and merged in order, at most ${SQL_WINDOW_MAX_QUERIES} queries per call including the whole-range send, so up to ${SQL_WINDOW_DAYS_PER_CALL} ${SQL_WINDOW_DAYS_PER_CALL === 1 ? "day" : "days"} per call; windowed.stoppedBy and the note give the next block_time range to send.`;
// What a day-by-day read is charged, stated wherever a buyer reads before buying.
// The page's short form of the rule (the full one is in the description).
export const SQL_WALK_CHARGE_SHORT = "A walk that ends early owes back the days it did not read (unreadShare, owedUsd).";
export const SQL_WALK_CHARGE = `A walk that read at least one day is a served answer, also when it holds no rows. ${unreadShareRule("days")} A walk that read no day answers 422 and is not charged ${SQL_PREPAID_OWED}.`;
// The budget also carries how the call's sends are paced: `own` (this
// server's own read) and `callerGone` (the buyer's connection closed before
// any byte of the answer).
// `ms` is the time the call's sends spent at the query service, named on
// its uncharged 422 (upstreamMs) so an agent reads the number, not only the
// sentence.
function newQueryBudget({ own = false, callerGone = () => false } = {}) { return { sent: 0, max: SQL_QUERY_BUDGET, own, callerGone, ms: 0, left() { return this.max - this.sent; } }; }
/** The machine fields of an uncharged answer to narrow the query. */
function unchargedFields(e, queries) {
  e.charged = false;
  if (queries && Number.isFinite(queries.ms)) e.upstreamMs = Math.max(0, Math.round(queries.ms));
  return e;
}
// Wraps the onchain-sql handler so every run inside a request is counted once
// its response has ENDED (src/sql-query-stats.js): the queries it sent (0 for
// a refusal before any query), by the response's final status and what the
// server read from it (charged, free or neither), never by what the handler
// returned. A call outside a request (the economy panel's refresh) is not
// counted, nor is this server's own read made inside one. Counting never
// changes or fails the call.
// This server's own reads (the economy snapshot, src/x402-economy.js) run
// the same handler through ownSqlQuery below. The mark is private to this
// module, so no request can carry it: an own read takes a send slot only
// when no other query is waiting for one (never queueing ahead of a buyer's
// query; refused 429 otherwise, and its caller tries again later), and it
// takes no place in the buyers' in-flight cap and is never refused by it.
const OWN_READ = Symbol("own sql read");
// A call paid on Solana runs under SVM_SQL_BUDGET_MS, not the EVM payment
// window the routes are wrapped with: its signed transaction lands only while
// its recent blockhash is valid (about 60 s from the blockhash, which the
// stock client fetches some seconds before it signs), so an answer later
// than that is work whose payment can no longer settle. Measured 2026-11-19:
// the slowest served call took about 14 s end to end. Read from the payment
// header the paywall verified; an EVM payment keeps its own window.
export const SVM_SQL_BUDGET_MS = 40_000;
function paidOnSolana(req) {
  const header = paymentHeaderOf(req);
  if (!header || header.length > 65_536) return false;
  try { const p = decodePaymentHeader(header); return isSvmNetwork(String(p?.accepted?.network || p?.network || "")); } catch { return false; }
}
/** Runs `fn` under the Solana payment's budget when the request paid on Solana. */
function underPaymentLife(req, fn) {
  if (!paidOnSolana(req)) return fn();
  const budget = currentBudget();
  const left = budget ? budget.remaining() : SVM_SQL_BUDGET_MS;
  return withBudget(fn, Math.max(1, Math.floor(Math.min(left, SVM_SQL_BUDGET_MS))));
}
function countedSqlCall(run, { histogram = true } = {}) {
  return async (input, ctx, mark) => {
    const own = mark === OWN_READ;
    const call = { queries: newQueryBudget({ own, callerGone: own ? () => false : () => clientGoneBeforeFirstByte(ctx) }), budgetSpent: false, own, req: own ? null : ctx };
    try { return await (own ? run(input, call) : underPaymentLife(ctx, () => run(input, call))); }
    catch (e) { if (e?.queryBudgetSpent) call.budgetSpent = true; throw e; }
    finally {
      // The query histogram is onchain-sql's (src/sql-query-stats.js): a
      // buyer's calls only. This server's own read is never one, also when
      // it runs inside a request (a page that refreshes the economy
      // snapshot), where it would be counted under that page's status.
      // onchain-sql-lean sends one query at most and is not counted there.
      if (!own && histogram) try {
        const used = call.queries.sent, budgetSpent = call.budgetSpent;
        onFinalResponse((status, scope) => noteSqlCall({ status, queries: used, budgetSpent, synthetic: !!scope?.synthetic, sale: status === 200 && typeof scope?.saleOutcome === "function" ? scope.saleOutcome() : null }));
      } catch { /* bookkeeping only */ }
    }
  };
}
let maxQueriesPerCall = 0;
export function _maxQueriesPerCallForTest() { return maxQueriesPerCall; }
function queryBudgetSpentError(queries = null) {
  const e = bad(`This query could not be answered inside the ${SQL_QUERY_BUDGET} queries a call may send to the query service (the query itself and its recovery runs): narrow it (fewer or narrower columns, a smaller range or LIMIT) and send it again.${notChargedHere()}`, 422);
  e.hint = "narrow-query"; e.queryBudgetSpent = true;
  return unchargedFields(e, queries);
}
// The query service refuses to send a result that holds a row over 64 KB
// (measured 2026-11-03: a 65,520-byte row is sent, a 65,540-byte row answers
// its internal error; ten 30 KB rows, 300 KB in all, are sent). The rows are
// measured in SQL (length(toString(tuple(*))), close to the JSON size) and
// the rows that fit are served with the omitted ones counted. The filter
// threshold sits under the limit for the difference between the two forms.
export const SQL_ROW_LIMIT_BYTES = 65_536;
export const SQL_ROW_FILTER_CHARS = 64_000;
const ROW_SIZE = "length(toString(tuple(*)))";
/** On the service's internal error for a wrapped query: the rows under the
 *  per-row limit, served with the count of those over it; null when the
 *  measure cannot be made or finds no row over the limit (then the re-run
 *  with a small cap decides). One extra subquery level, so only a query
 *  under the depth limit (wrapped) takes it. */
async function rowsThatFit(body, inner, queries) {
  let agg;
  try {
    // The rewritten SQL is ours, so a refusal of it is never logged as the
    // buyer's failed query.
    agg = await cdpFetch("POST", "/platform/v2/data/query/run", { ...body, sql: `SELECT count() AS n, countIf(${ROW_SIZE} > ${SQL_ROW_FILTER_CHARS}) AS big, max(${ROW_SIZE}) AS maxRow FROM (\n${inner}\n)` }, { idempotent: true, buyerQuery: true, attempts: 1, lineOffset: 1, rewritten: true, ownColumns: true, queries });
  } catch { return null; }
  const row = (agg?.result ?? agg?.rows ?? agg?.data ?? [])[0];
  const big = Number(row?.big), n = Number(row?.n), maxRow = Number(row?.maxRow);
  if (!(big > 0)) return null;
  let res;
  try {
    res = await cdpFetch("POST", "/platform/v2/data/query/run", { ...body, sql: `SELECT * FROM (\n${inner}\n) WHERE ${ROW_SIZE} <= ${SQL_ROW_FILTER_CHARS} LIMIT ${SQL_MAX_ROWS + 1}` }, { idempotent: true, buyerQuery: true, attempts: 1, lineOffset: 1, rewritten: true, queries });
  } catch { return null; } // any refusal of the rewritten SQL is not the buyer's to read: the re-run decides
  const all = res?.result ?? res?.rows ?? res?.data ?? res;
  if (!Array.isArray(all)) return null;
  // Every matching row over the limit: nothing to serve, so no 200 (the
  // re-run ends in the uncharged answer that says to narrow the columns).
  if (!all.length) return null;
  const list = all.length > SQL_MAX_ROWS ? all.slice(0, SQL_MAX_ROWS) : all;
  const cut = all.length > list.length;
  const kb = (v) => Math.max(1, Math.round(v / 1024));
  // `matched` counts every row, the omitted ones too, so the answer reads
  // incomplete; `truncated` follows the shared rule (src/partial-answer.js).
  // The counts come from the measure and the rows from a second run: a
  // query with no fixed order can show the two a different set, so the
  // match count is never below what was served plus what was omitted, and
  // an answer whose two runs disagree says so.
  const counted = Number.isFinite(n) ? n : 0;
  const matched = Math.max(counted, list.length + big);
  const twoRuns = !cut && Number.isFinite(n) && n !== list.length + big;
  return {
    rows: list, rowCount: list.length, maxRows: SQL_MAX_ROWS, recovered: "row-size",
    rowsOmitted: big, omittedReason: "row-size", rowLimitBytes: SQL_ROW_LIMIT_BYTES, maxRowBytes: Number.isFinite(maxRow) ? maxRow : null,
    ...partialFields(matched, list.length), ...(twoRuns ? { countsFromSeparateRun: true } : {}),
    note: `${big} row(s) of this result are over the query service's ${kb(SQL_ROW_LIMIT_BYTES)} KB per-row limit (${Number.isFinite(maxRow) ? `the largest is about ${kb(maxRow)} KB; ` : ""}array and map columns are the usual cause) and are omitted; the ${list.length} rows that fit are served${cut ? ` (cut at ${SQL_MAX_ROWS})` : ""}.${twoRuns ? ` The counts come from a separate run of the query, which saw a different set of rows (add an ORDER BY for a fixed one).` : ""} To get the omitted rows, select fewer or narrower columns or arraySlice the long arrays.`,
  };
}
/** The rule the query service applies, for the texts that explain its instant
 *  internal error: a row over the per-row limit is never sent, and a whole
 *  answer under the send limit usually is. */
function sendRuleText() {
  return `a row over ${Math.round(SQL_ROW_LIMIT_BYTES / 1024)} KB is never sent, and a whole answer under about ${Math.round(SQL_SEND_LIMIT_BYTES / 1e3)} KB usually is`;
}
function resultTooLargeError(status, tookMs) {
  const e = bad(`CDP's query service failed inside this query (HTTP ${status}, its internal error), which it answers when a result cannot be sent (${sendRuleText()}): lower the LIMIT or select fewer or narrower columns.${notChargedHere()}`, 502);
  e.hint = "narrow-query"; e.resultTooLarge = true; e.cdpStatus = status; e.tookMs = tookMs;
  return e;
}

/** A 2xx from the query service with no readable JSON body: an upstream failure to retry, never an empty result. */
function unreadableAnswerError() {
  return bad(`CDP upstream error: the query service's answer could not be read (cut off, empty or not JSON); retry shortly.${notChargedHere()}`, 502);
}

// Bytes read from the query service's answer at most. Its own sends fail
// past a few megabytes (measured 2026-11-03: about 2 MB answered, 5,000 rows
// failed), and the row cap keeps a wrapped query far under that, but a query
// sent as written (WITH, SETTINGS, a UNION) carries no row cap, and up to
// BUYER_QUERY_INFLIGHT_MAX answers are held at once. Past the bound the read
// stops (the rest is never buffered) and the call ends 502, uncharged.
export const SQL_READ_MAX_BYTES = 16 * 1024 * 1024;
function answerTooLargeError() {
  const e = bad(`CDP's query service sent an answer larger than this server reads (${Math.round(SQL_READ_MAX_BYTES / (1024 * 1024))} MB), so it was not read: lower the LIMIT or select fewer or narrower columns.${notChargedHere()}`, 502);
  e.hint = "narrow-query";
  return e;
}
/** The body as text, read up to `maxBytes`: `{ text }`, or `{ over: true }`
 *  once more arrives (the stream is cancelled there). A read that fails (cut
 *  off, our deadline) is the empty text, read by the caller as unreadable. */
async function readBounded(res, maxBytes = SQL_READ_MAX_BYTES) {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) { try { await res.body?.cancel?.(); } catch { /* already closed */ } return { over: true }; }
  const body = res.body;
  if (!body || typeof body.getReader !== "function") {
    const text = await res.text().catch(() => "");
    return Buffer.byteLength(text, "utf8") > maxBytes ? { over: true } : { text };
  }
  const reader = body.getReader();
  const chunks = [];
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > maxBytes) { reader.cancel().catch(() => {}); return { over: true }; }
      chunks.push(value);
    }
  } catch { return { text: "" }; }
  return { text: Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8") };
}

/** The query service's 408 (its documented answer for a query cut off at its
 *  time limit, `timed_out`): the caller's query to narrow, never resent. */
function timedOutQueryError(tookMs, sql = "") {
  const e = narrowQueryError(408, tookMs, sql, 422);
  e.message = e.message.replace(/^CDP's query service could not return this result \(HTTP 408 after ([\d.]+) s\)\. It answers this way when[^.]*\./, "CDP's query service cut this query off at its time limit (HTTP 408 timed_out after $1 s).");
  e.hint = "timed-out";
  return e;
}

/** Test seam: the CDP transport itself, for the read-handling cases no
 *  tool's GET reaches now (wallet-balances reads our own RPC). */
export function _cdpFetchForTest(...args) { return cdpFetch(...args); }
async function cdpFetch(method, path, body, { idempotent = method === "GET", buyerQuery = false, attempts = null, lineOffset = 0, rewritten = false, ownColumns = false, queries = null } = {}) {
  // A query the handler rewrote (the row-size measure and filter) is ours:
  // its failure is never logged as the buyer's query.
  const logFailed = (status, tookMs) => { if (!rewritten) logFailedBuyerQuery(status, tookMs, body?.sql); };
  if (!cdpCredentialsFor(path).apiKeyId || !cdpCredentialsFor(path).apiKeySecret) {
    throw bad("This tool is temporarily unavailable: this tool's upstream is not configured on this server.", 503);
  }
  // Ride out a transient CDP-side blip (a 5xx from their indexer, a timeout)
  // rather than surfacing it to the caller: up to 5 attempts with exponential +
  // jittered backoff (~0.4s, 0.8s, 1.6s, 3.2s, capped 4s).
  const ATTEMPTS = attempts || (buyerQuery ? QUERY_ATTEMPTS : 5);
  let lastErr;
  let rateLimited = 0;
  let waitMs = null;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (attempt > 0) {
      const backoff = waitMs ?? (Math.min(4000, 400 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250));
      waitMs = null;
      // A retry is started only while the handler budget can hold the wait
      // and a read after it; otherwise the last failure is the answer.
      const budget = currentBudget();
      if (budget && budget.remaining() - backoff < OPTIONAL_READ_FLOOR_MS) throw lastErr;
      await new Promise((r) => setTimeout(r, backoff));
    }
    // Every query sent takes a send slot (the pacer above). A buyer's first
    // send with no slot in reach is the busy refusal; a later one (a retry
    // or a recovery run) ends on the service-busy answer, uncharged. This
    // server's own read takes a slot only when no other query is waiting for
    // one: its slot is at most one gap off.
    const own = queries?.own === true;
    // A buyer who left while its first query waited for an in-flight place
    // takes no send slot: the slot would push every query behind it later.
    if (path === SQL_QUERY_PATH && buyerQuery && queries && queries.sent === 0 && queries.callerGone?.()) {
      throw clientGoneError(`The connection closed before the query took its send slot, so it was not sent.${notChargedHere()}`);
    }
    if (path === SQL_QUERY_PATH && !(await takeSqlSendSlot(own ? sqlSendGap : slotWaitMs()))) {
      if (own && queries.sent === 0) throw Object.assign(bad("Queries are waiting for the query service, so this server's own read is tried again later.", 429), { retryAfter: 5 });
      if (buyerQuery && queries && queries.sent === 0) throw sqlBusyRefusal("The query service is taking this server's queries as fast as its rate limit allows; retry in a few seconds.");
      throw lastErr ?? bad(`Coinbase Developer Platform is busy right now - retry shortly.${notChargedHere()}`, 503);
    }
    // A buyer who left while its first query waited for its slot: nothing
    // could be delivered, so the query is not sent and the call ends 499,
    // which cancels settlement (as for a buyer gone before the call started).
    if (path === SQL_QUERY_PATH && buyerQuery && queries && queries.sent === 0 && queries.callerGone?.()) {
      throw clientGoneError(`The connection closed while the query waited for its send slot, so it was not sent.${notChargedHere()}`);
    }
    // A buyer's call sends at most SQL_QUERY_BUDGET queries, retries
    // included: the budget is spent here, where the query goes out.
    if (queries) {
      if (queries.left() <= 0) throw queryBudgetSpentError(queries);
      queries.sent++;
    }
    // Read per attempt, so a pair set or cleared between attempts is honored.
    const { apiKeyId, apiKeySecret } = cdpCredentialsFor(path);
    const jwt = await mintCdpJwt({ method, path, apiKeyId, apiKeySecret });
    const started = Date.now();
    let res;
    try {
      res = await upstreamFetch(`https://${CDP_HOST}${path}`, {
        method,
        headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
        // Whether a buyer's query answers depends on the query, so it is
        // not counted in the upstream's health lane; the health probe below
        // and the service's own reads are.
        ...(buyerQuery ? { [NO_OUTCOME]: true } : {}),
      }, { label: "Coinbase Developer Platform", step: cdpStep(path), timeoutMs: cdpReadMs, tag: "[cdp]" });
    } catch (e) {
      if (queries) queries.ms += Date.now() - started;
      lastErr = e;
      // The request may have reached CDP and taken effect: never resend it.
      if (!idempotent) throw lastErr;
      continue; // network error / timeout: retry while the budget holds
    }
    const isQuery = /\/data\/query\//.test(path);
    const read = isQuery ? await readBounded(res) : { text: await res.text().catch(() => "") };
    if (queries) queries.ms += Date.now() - started;
    if (read.over) throw answerTooLargeError();
    const text = read.text;
    let json = {}, parsed = false;
    try { if (text) { json = JSON.parse(text); parsed = true; } } catch { /* a gateway's HTML page */ }
    // A 2xx from the query service whose body was cut off, stalled past the
    // read limit, empty or not JSON is not an answer: read as one it is a
    // complete result with no rows (or an empty schema), served and charged.
    // A real answer with no rows is JSON and is served as before.
    if (res.ok && !parsed && /\/data\/query\//.test(path)) throw unreadableAnswerError();
    // The column types the query service names with a result (schema.columns:
    // name and ClickHouse type) are kept on the call, in send order, for the
    // routes that read integers as numbers (numberedSqlAnswer). Kept only;
    // no route's answer reads them unless it asks. A query whose result has
    // columns of its own (the row-size measure) keeps none: its types are
    // never the buyer's, and with no row to match against they would be read
    // as if they were.
    if (res.ok && queries && isQuery && !ownColumns && Array.isArray(json?.schema?.columns)) (queries.schemas ||= []).push(json.schema.columns);
    if (res.ok) return json;
    // A 5xx is logged with what identifies it on both sides: the attempt's
    // time, CDP's request id, the start of its body, and the query's shape
    // (tables and clauses, never its literals).
    if (res.status >= 500 && logOnce(`${res.status}|${body?.sql ? sqlShape(body.sql) : path}`)) {
      const rid = res.headers.get("x-request-id") || res.headers.get("x-correlation-id") || res.headers.get("cf-ray") || "-";
      console.warn(`[cdp] ${cdpStep(path)} HTTP ${res.status} after ${Date.now() - started}ms (attempt ${attempt + 1}/${ATTEMPTS}) rid=${rid} body=${JSON.stringify(redactLiterals(redactSecrets(text).slice(0, 4000).replace(/\s+/g, " ")).slice(0, 160))}${body?.sql ? ` sql=${sqlShape(body.sql)}` : ""}`);
    }
    if (res.status === 401 || res.status === 403) {
      throw bad("This tool is temporarily unavailable: Coinbase Developer Platform access is not configured on this deployment.", 503);
    }
    if (res.status === 429) {
      lastErr = bad(`Coinbase Developer Platform is busy right now - retry shortly.${notChargedHere()}`, 503);
      if (++rateLimited > 1) throw lastErr;
      waitMs = retryAfterMs(res);
      continue;
    }
    // Redact any configured secret from the upstream error text before echoing
    // it — the request's JWT carries CDP_API_KEY_ID as its issuer/subject, so a
    // "key <id> not found"-style upstream message could otherwise reflect it.
    const detail = redactSecrets(String(json?.errorMessage || json?.message || json?.errorType || res.statusText)).slice(0, 200)
      // A position the service names is on the query it received; the row-cap
      // wrapper puts the buyer's query one line and a few characters down.
      .replace(/\bline (\d+)\b/, (m, n) => `line ${Math.max(1, Number(n) - lineOffset)}`)
      .replace(/\b(position (?:start|end): )(\d+)/g, (m, k, n) => `${k}${Math.max(0, Number(n) - lineOffset * SQL_WRAP_HEAD.length)}`);
    if (res.status === 400 || res.status === 404 || res.status === 422) {
      const nestingTooDeep = /nesting too deep/i.test(detail);
      // The wrapper's own depth refusal is the handler's to recover, not a
      // failed buyer query.
      if (buyerQuery && !(nestingTooDeep && lineOffset > 0)) logFailed(res.status, Date.now() - started);
      const e = bad(`CDP rejected the request: ${detail}`, 422);
      if (nestingTooDeep) e.nestingTooDeep = true;
      throw e;
    }
    const tookMs = Date.now() - started;
    // The service's documented answer to a query cut off at its time limit
    // (408 timed_out): the buyer's to narrow, answered once.
    if (buyerQuery && res.status === 408) {
      logFailed(res.status, tookMs);
      throw Object.assign(unchargedFields(timedOutQueryError(tookMs, body?.sql), queries), { pastTimeWindow: true });
    }
    if (buyerQuery && res.status >= 500) {
      if ((res.status === 502 || res.status === 504) && tookMs >= slowQueryGatewayMs) {
        logFailed(res.status, tookMs);
        // The query, or the service? Only a known-good query that the
        // service answers with a 5xx makes this an outage; answered, or not
        // known (our check timed out), a query at the gateway's time limit
        // is the common cause and is the buyer's to narrow.
        if (await queryServiceHealth(body?.sql) !== "failing") throw Object.assign(unchargedFields(narrowQueryError(res.status, tookMs, body?.sql, 422), queries), { pastTimeWindow: true });
        throw bad(`CDP's query service is failing (HTTP ${res.status} after ${(tookMs / 1000).toFixed(1)} s, and a known-good query failed too); retry later.${notChargedHere()}`, 502);
      }
      // An instant 500 is the result too large to send: never resent as is
      // (the handler re-runs it with a small row cap instead).
      if (res.status === 500) { logFailed(res.status, tookMs); throw resultTooLargeError(res.status, tookMs); }
      // A 503 is the service being unavailable, not the query: retried, and
      // answered as an upstream error to retry, never "narrow it". So is a
      // 502 or 504 that came back before the service's time window could
      // have run out: the query did not run into it.
      lastErr = res.status === 503
        ? bad(`CDP upstream error (HTTP 503): the query service is unavailable; retry shortly.${notChargedHere()}`, 502)
        : res.status === 502 || res.status === 504
          ? bad(`CDP upstream error (HTTP ${res.status} after ${(tookMs / 1000).toFixed(1)} s, too soon to be a query that ran past the service's time limit): retry shortly.${notChargedHere()}`, 502)
          : narrowQueryError(res.status, tookMs, body?.sql);
      if (attempt + 1 >= ATTEMPTS) { logFailed(res.status, tookMs); throw lastErr; }
      continue;
    }
    lastErr = bad(`CDP upstream error (HTTP ${res.status}): ${detail}`, 502);
    if (res.status < 500) throw lastErr; // other non-5xx - not retryable
    // 5xx — fall through to retry
  }
  throw lastErr;
}

/** True when CDP credentials are configured (cdpSql/cdpFetch can run). Cheap
 *  pre-check so hot paths can fall back without triggering cdpFetch's 503 throw. */
export function cdpConfigured() { const c = cdpCredentialsFor(SQL_QUERY_PATH); return !!(c.apiKeyId && c.apiKeySecret); }
/** How often, and how far apart (times the attempt), one of this server's own reads is tried when buyers' queries hold the send slots. */
const OWN_SQL_ATTEMPTS = 3;
const OWN_SQL_RETRY_WAIT_MS = 2_000;

/** Run a read-only ClickHouse SELECT over Coinbase's indexed, decoded chain data
 *  (base.events, base.transactions, …) and return the result rows as an array.
 *  Reuses cdpFetch (JWT + retry). Throws a 503 (via cdpFetch) when creds are unset
 *  and surfaces CDP's own 4xx on a bad query — callers in latency-sensitive paths
 *  should cdpConfigured()-gate and/or catch to fall back. `cacheSeconds` (≤900)
 *  sets CDP's server-side result cache. */
export async function cdpSql(sql, { cacheSeconds, retryWaitMs = OWN_SQL_RETRY_WAIT_MS } = {}) {
  const body = { sql: String(sql) };
  if (Number.isFinite(cacheSeconds) && cacheSeconds > 0) {
    body.cache = { maxAgeMs: Math.min(Math.floor(cacheSeconds), 900) * 1000 };
  }
  // One of this server's own reads (the revenue page, src/revenue-live.js):
  // like ownSqlQuery it takes a send slot only when no other query is
  // waiting for one, so it never moves a buyer's query later. Refused that
  // way it is tried again a little later, a bounded number of times; the
  // caller reads the last refusal as any other failure.
  let res;
  for (let attempt = 1; ; attempt++) {
    try { res = await cdpFetch("POST", SQL_QUERY_PATH, body, { idempotent: true, queries: newQueryBudget({ own: true }) }); break; }
    catch (e) {
      if (!(e?.statusCode === 429 && e.retryAfter && attempt < OWN_SQL_ATTEMPTS && retryWaitMs > 0)) throw e;
      await new Promise((r) => setTimeout(r, retryWaitMs * attempt));
    }
  }
  const rows = res?.result ?? res?.rows ?? res?.data ?? res;
  return Array.isArray(rows) ? rows : [];
}

// Rows a buyer's query returns at most. The query service fails a result of
// a few megabytes (measured 2026-11-03: 2,000 solana.instructions rows, about
// 2 MB, returned; 5,000 failed; base.transactions failed from 5,000 to 10,000
// rows), so a plain SELECT is wrapped with an outer LIMIT one past the cap,
// which also says whether the result was cut.
export const SQL_MAX_ROWS = 1000;
// Characters a buyer's SQL may run to. The query service took 48,000-character
// queries without complaint (measured 2026-11-03: the buyer's 8 KB query
// padded to 23, 28 and 48 KB all answered in 4 s), while this cap at 10,000
// refused five of one buyer's queries (12 to 44 KB) in its last half hour.
// The JSON body is bounded by the server's 100 KB parser, so the cap sits
// under it with room for escaping; the masks that read a query are linear.
export const SQL_MAX_CHARS = 60_000;
// solana.instructions is pruned by block_time only: a query that filters,
// groups, orders or aggregates it without a block_time bound scans its whole
// history and never finishes inside the query service's ~10 s window
// (measured 2026-11-03: every such query, filtered to a single signer or
// account, to one block_slot, to a slot range or to one tx_id, a 502 at 10 s
// or the service's own scan-limit refusal; the same query over one day,
// seconds). It is refused before the call with what to add.
export function solanaRangeRefusal(sql) {
  const s = sqlNorm(sql);
  if (!/\bsolana\s*\.\s*instructions\b/i.test(s)) return null;
  // A clause that makes it scan, or an aggregate call other than a bare
  // count (answered from metadata at once, measured 0.2 s); countIf and the
  // other -If combinators read rows.
  const clause = /\b(where|prewhere|group\s+by|order\s+by|having|join|distinct|sample|limit\s+\d+\s+by)\b/i.test(s);
  const aggregate = /\b(?:countif|(?:sum|avg|min|max|uniq\w*|any\w*|arg(?:min|max)\w*|group\w*array\w*|quantile\w*|median\w*|top_?k\w*|stddev\w*|var(?:pop|samp)\w*|corr\w*|covar\w*)(?:if)?)\s*\(/i.test(s);
  if (!clause && !aggregate) return null;
  // A range is block_time in a comparison or BETWEEN, not the column named
  // elsewhere (selected, ordered by, or an alias).
  if (/\bblock_time\s*(?:>=?|<=?|=|between\b)|(?:>=?|<=?|=)\s*block_time\b/i.test(s)) return null;
  return `A query on solana.instructions that filters, groups, orders or aggregates needs a block_time range: add, for example, WHERE block_time > now() - INTERVAL 1 DAY (a day answers in seconds; the full history does not finish within the query service's limit).${notChargedHere()}`;
}

// What the query service refuses whatever the data, read before the query is
// sent, so a query that cannot run costs no upstream query (each one sent is
// metered, answered or refused). From the service's own documentation: one
// SELECT statement (its grammar ends at an optional `;`), at most
// SQL_MAX_JOINS joins, and every table named with its network prefix, from
// the tables it lists (src/tools/onchain-sql-schema.js; base_sepolia. holds
// the base tables). Every item of a FROM list is read, after FROM, JOIN or a
// comma. Sent as written: a CTE's name (also an unqualified one), a subquery,
// a table function that only generates rows (PURE_TABLE_FUNCTION), FROM
// inside EXTRACT, TRIM, SUBSTRING, OVERLAY or IS DISTINCT FROM, and the
// column list of an ARRAY JOIN. Any other table function (file, url, remote,
// s3 and the rest name a file, an address or another server) and a quoted
// name this reader cannot read are refused: no table the service holds is
// either.
export const SQL_MAX_JOINS = 12;
const SQL_TABLES_BY_NETWORK = (() => {
  const base = new Set(), solana = new Set();
  for (const t of ONCHAIN_SQL_SCHEMA.tables) {
    const [net, name] = String(t.name).toLowerCase().split(".");
    if (net === "base") base.add(name); else if (net === "solana") solana.add(name);
  }
  return new Map([["base", base], ["base_sepolia", base], ["solana", solana]]);
})();
const SQL_TABLE_LIST = ONCHAIN_SQL_SCHEMA.tables.map((t) => t.name).join(", ");
// Functions whose arguments may hold FROM (a FROM there is no table).
const FROM_TAKING_CALL = /(?:^|[^\w.])(?:extract|trim|substring|substr|overlay)\s*$/i;
// A function whose arguments may hold IN (POSITION(needle IN haystack)).
const IN_TAKING_CALL = /(?:^|[^\w.])position\s*$/i;
const SQL_IDENT = String.raw`(?:"([A-Za-z_][\w]*)"|\x60([A-Za-z_][\w]*)\x60|([A-Za-z_][\w]*))`;
const TABLE_AFTER = new RegExp(String.raw`\s*` + SQL_IDENT + String.raw`(?:\s*\.\s*` + SQL_IDENT + ")?" + String.raw`(?![\w"\x60.])(\s*\()?`, "y");
// Table functions that generate rows and read nothing: no file, address, table or server is named in them.
const PURE_TABLE_FUNCTION = /^(?:numbers(?:_mt)?|zeros(?:_mt)?|generate_?series|values)$/i;
// Words that end a FROM list (where a comma no longer separates tables). A JOIN,
// ARRAY JOIN or FROM starts its own reading.
const FROM_LIST_END = new Set("where prewhere group order limit having union intersect except settings format window qualify into offset select join array from using".split(" "));

/** The refusal for the FROM item at `at` (after FROM, JOIN or a comma), or null. */
function fromItemRefusal(code, at, ctes) {
  TABLE_AFTER.lastIndex = at;
  const m = TABLE_AFTER.exec(code);
  if (!m) {
    // A subquery is read by its own FROM; a quoted name this reader cannot read names no table the service holds.
    const quoted = /^\s*(["\x60])/.exec(code.slice(at, at + 200));
    if (!quoted) return null;
    return `"sql" reads a quoted table name this reader cannot read: name a table plainly, with its network prefix (${SQL_TABLE_LIST}; Base Sepolia under base_sepolia.). onchain-sql-schema lists each table's columns.${notChargedHere()}`;
  }
  const first = String(m[1] || m[2] || m[3]);
  const second = m[4] || m[5] || m[6] ? String(m[4] || m[5] || m[6]) : null;
  if (m[7]) {
    if (!second && PURE_TABLE_FUNCTION.test(first)) return null;
    return `"sql" reads from the table function "${second ? `${first}.${second}` : first}()", which this tool does not send: read the query service's tables by name (${SQL_TABLE_LIST}; Base Sepolia under base_sepolia.). onchain-sql-schema lists each table's columns.${notChargedHere()}`;
  }
  if (!second) {
    if (ctes.has(first.toLowerCase())) return null;
    return `"sql" reads the table "${first}", which has no network prefix: the query service names every table with its network (${SQL_TABLE_LIST}; Base Sepolia under base_sepolia.). onchain-sql-schema lists each table's columns.${notChargedHere()}`;
  }
  const tables = SQL_TABLES_BY_NETWORK.get(first.toLowerCase());
  if (tables && tables.has(second.toLowerCase())) return null;
  return `"sql" reads the table "${first}.${second}", which the query service does not hold. Its tables: ${SQL_TABLE_LIST} (Base Sepolia under base_sepolia.). onchain-sql-schema lists each table's columns.${notChargedHere()}`;
}

export function sqlStatementRefusal(sql) {
  const code = sqlCode(sql); // strings and comments blanked, quoted names kept
  const clauses = sqlClauses(sql); // quoted names blanked too: keywords only
  if (/;\s*\S/.test(clauses)) return `"sql" holds more than one statement: send one SELECT (or WITH … SELECT) per call.${notChargedHere()}`;
  const joins = (clauses.match(/\bjoin\b/gi) || []).length;
  if (joins > SQL_MAX_JOINS) return `"sql" has ${joins} JOINs; the query service runs at most ${SQL_MAX_JOINS} per query. Split it into smaller queries.${notChargedHere()}`;
  // Names a CTE takes: `name AS (` and `name(col, ...) AS (`.
  const ctes = new Set();
  for (const m of code.matchAll(/(?:"([A-Za-z_]\w*)"|\x60([A-Za-z_]\w*)\x60|\b([A-Za-z_]\w*))\s*(?:\([^()]{0,2000}\)\s*)?as\s*(?:(?:not\s+)?materialized\s*)?\(/gi)) ctes.add(String(m[1] || m[2] || m[3]).toLowerCase());
  // Which open parenthesis is a call whose arguments may hold FROM, and where each closes.
  const fnParen = [];
  const closeOf = new Map(), open = [];
  for (let i = 0; i < clauses.length; i++) {
    if (clauses[i] === "(") open.push(i);
    else if (clauses[i] === ")" && open.length) closeOf.set(open.pop(), i);
  }
  const isAlias = (at) => /\bas\s+$/i.test(clauses.slice(Math.max(0, at - 20), at)); // the service takes a keyword as one
  // The items after the first in a FROM list, each after a comma at the list's
  // own depth; a parenthesis is passed whole, so each level is read once.
  const listRefusal = (from) => {
    const word = /[(),;]|[A-Za-z_]\w*/g;
    word.lastIndex = from;
    for (let w; (w = word.exec(clauses));) {
      const t = w[0];
      if (t === "(") { const end = closeOf.get(w.index); if (end === undefined) return null; word.lastIndex = end + 1; continue; }
      if (t === ")" || t === ";") return null;
      if (t === ",") { const refused = fromItemRefusal(code, w.index + 1, ctes); if (refused) return refused; continue; }
      if (/[\w"`.$]/.test(clauses[w.index - 1] ?? "") || /\.\s*$/.test(clauses.slice(Math.max(0, w.index - 8), w.index))) continue;
      const lower = t.toLowerCase();
      if (!FROM_LIST_END.has(lower) || isAlias(w.index)) continue;
      if (lower === "from" && /\b(?:distinct|fill)\s+$/i.test(clauses.slice(Math.max(0, w.index - 20), w.index))) continue; // IS DISTINCT FROM in a JOIN's ON
      if (lower === "using" && /^\s*\(/.test(clauses.slice(w.index + 5, w.index + 200))) continue; // USING (a, b) and the list goes on
      return null;
    }
    return null;
  };
  for (let i = 0; i < clauses.length; i++) {
    const c = clauses[i];
    if (c === "(") { const call = clauses.slice(Math.max(0, i - 40), i); fnParen.push(FROM_TAKING_CALL.test(call) ? "from" : IN_TAKING_CALL.test(call) ? "in" : null); continue; }
    if (c === ")") { fnParen.pop(); continue; }
    if (!"fFjJiI".includes(c) || (i > 0 && /[\w"`.$]/.test(clauses[i - 1]))) continue;
    const kw = /^(from|join|in)\b/i.exec(clauses.slice(i, i + 5));
    if (!kw) continue;
    const inCall = fnParen.length ? fnParen[fnParen.length - 1] : null;
    if (kw[1].toLowerCase() === "in") {
      // x IN db.table reads the table; a name with no dot may be a CTE or an alias, a call an expression.
      if (inCall === "in" || /\.\s*$/.test(clauses.slice(Math.max(0, i - 8), i))) continue;
      TABLE_AFTER.lastIndex = i + 2;
      const m = TABLE_AFTER.exec(code);
      if (!m || m[7] || !(m[4] || m[5] || m[6])) continue;
      const refused = fromItemRefusal(code, i + 2, ctes);
      if (refused) return refused;
      continue;
    }
    if (inCall === "from") continue;
    const before = clauses.slice(Math.max(0, i - 20), i);
    if (isAlias(i)) continue;
    if (kw[1].toLowerCase() === "from" && /\b(?:distinct|fill)\s+$/i.test(before)) continue;
    if (kw[1].toLowerCase() === "join" && /\barray\s+$/i.test(before)) continue;
    const refused = fromItemRefusal(code, i + kw[1].length, ctes) || listRefusal(i + kw[1].length);
    if (refused) return refused;
  }
  return null;
}

// The query service reads at most 100 GB per query (its documented limit;
// its own refusal names about 93 GiB). What a solana.instructions query
// reads depends on its columns and filters, not its range alone (measured
// 2026-11-03: a week answered for an executing_account filter and was
// refused for a tx_signer filter; 14 and 30 days were refused; a day
// answered in seconds every time). So a ranged query is sent and judged by
// the service, and the answer to a refusal names the days it covered and a
// day as the range to start from.
const UNIT_DAYS = { second: 1 / 86400, minute: 1 / 1440, hour: 1 / 24, day: 1, week: 7, month: 30, quarter: 91, year: 365 };
const RANGE_DAY_MS = 86_400_000;
// One side of a block_time comparison, as a time in ms, or null when it is a
// form this reader does not know (then no range is read: the safe direction).
function timeBoundMs(expr, now) {
  let e = String(expr || "").trim();
  // Drop only an outer pair of parentheses that wraps the whole expression.
  while (e.startsWith("(") && e.endsWith(")")) {
    let depth = 0, wraps = true;
    for (let i = 0; i < e.length - 1; i++) { if (e[i] === "(") depth++; else if (e[i] === ")") depth--; if (depth === 0) { wraps = false; break; } }
    if (!wraps) break;
    e = e.slice(1, -1).trim();
  }
  let m;
  if ((m = /^(?:now|today)\s*\(\s*\)$/i.exec(e))) return now;
  if ((m = /^(?:now|today)\s*\(\s*\)\s*-\s*interval\s+'?(\d+)'?\s*(second|minute|hour|day|week|month|quarter|year)s?$/i.exec(e))) return now - Number(m[1]) * UNIT_DAYS[m[2].toLowerCase()] * RANGE_DAY_MS;
  if ((m = /^today\s*\(\s*\)\s*-\s*(\d+)$/i.exec(e))) return now - Number(m[1]) * RANGE_DAY_MS;
  if ((m = /^subtract(seconds|minutes|hours|days|weeks|months|quarters|years)\s*\(\s*(?:now|today)\s*\(\s*\)\s*,\s*(\d+)\s*\)$/i.exec(e))) return now - Number(m[2]) * UNIT_DAYS[m[1].toLowerCase().replace(/s$/, "")] * RANGE_DAY_MS;
  if ((m = /^(?:to(?:date|datetime|datetime64)\s*\(\s*)?'(\d{4}-\d{2}-\d{2})(?:[ T]\d{2}:\d{2}(?::\d{2})?)?'/i.exec(e))) { const t = Date.parse(`${m[1]}T00:00:00Z`); return Number.isFinite(t) ? t : null; }
  return null;
}
/** The block_time span a query covers in days (named in a refusal), read from its block_time
 *  comparisons only (an INTERVAL elsewhere, a subquery on another table or a
 *  value in a comment is not a range), or null when it cannot be read. */
export function blockTimeRangeDays(sql, now = Date.now()) {
  const b = blockTimeBounds(sql, now);
  if (!b) return null;
  const days = ((b.hi === null ? now : b.hi) - b.lo) / RANGE_DAY_MS;
  return days >= 0 ? days : null; // reversed bounds: no readable range
}
/** The block_time bounds a query states, as ms: `{ lo, hi }` (hi null when
 *  the range runs to now), or null when no lower bound can be read. Read the
 *  same way as blockTimeRangeDays (which is built on it). */
export function blockTimeBounds(sql, now = Date.now()) {
  const q = sqlNoComments(sql).replace(/[`"]/g, "");
  if (!/\bblock_time\b/i.test(q)) return null;
  // Any OR in the query: a bound may not narrow it, so no range is read.
  if (/\bor\b/i.test(sqlCode(sql))) return null;
  // Each piece is bounded in length, so the reads stay linear on a query at the cap.
  const OPERAND = String.raw`('(?:[^'\\]|\\.){0,80}'|[^'()\s,]{1,60}(?:\s*\(\s*\)\s*-\s*interval\s+'?\d{1,9}'?\s*[a-z]{1,10}|\s{0,8}\((?:[^()]|\([^()]{0,80}\)){0,120}\))?(?:\s*-\s*\d{1,9})?|\((?:[^()]|\([^()]{0,80}\)){0,160}\))`;
  let lo = null, hi = null;
  const take = (which, v) => { if (v === null) return; if (which === "lo") lo = lo === null ? v : Math.max(lo, v); else hi = hi === null ? v : Math.min(hi, v); };
  // An operand must end where the expression ends: a longer expression this
  // reader does not know (now() - toIntervalDay(7)), or a lower bound
  // followed by OR (which does not narrow), is no bound at all.
  const END = String.raw`(?=\s*(?:$|\)|;|\b(?:and|group|order|limit|having|union|settings|format|prewhere)\b))`;
  for (const m of q.matchAll(new RegExp(String.raw`\bblock_time\s*(>=|<=|>|<)\s*` + OPERAND + "(?:" + END + "|(?<tail>))", "gi"))) {
    if (m.groups?.tail !== undefined) { if (m[1].startsWith(">")) return null; continue; }
    take(m[1].startsWith(">") ? "lo" : "hi", timeBoundMs(m[2], now));
  }
  for (const m of q.matchAll(new RegExp(OPERAND + String.raw`\s*(>=|<=|>|<)\s*block_time\b`, "gi"))) take(m[2].startsWith(">") ? "hi" : "lo", timeBoundMs(m[1], now));
  for (const m of q.matchAll(new RegExp(String.raw`\bblock_time\s+between\s+` + OPERAND + String.raw`\s+and\s+` + OPERAND, "gi"))) { take("lo", timeBoundMs(m[1], now)); take("hi", timeBoundMs(m[2], now)); }
  if (lo === null) return null;
  return { lo, hi };
}

/** Whether a query orders its own result: an ORDER BY outside every
 *  parenthesis (one inside a subquery orders only that subquery). */
export function hasOuterOrderBy(sql) {
  const s = sqlNorm(sql);
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && /[oO]/.test(c) && /^order\s+by\b/i.test(s.slice(i, i + 12)) && (i === 0 || /\W/.test(s[i - 1]))) return true;
  }
  return false;
}

// The query service allows two levels of subquery (measured 2026-11-03: a
// query with two nested FROM (SELECT ...) levels answers; the same query
// inside the row-cap wrapper is refused "subquery nesting too deep (max: 2)").
export const SQL_NEST_MAX = 2;
/** How deep a query nests subqueries: a parenthesis opening a SELECT or WITH,
 *  read on the masked query (one inside a string, a comment or a quoted
 *  identifier is not a subquery). */
export function subqueryDepth(sql) {
  const s = sqlClauses(sql);
  const opensSubquery = /\(\s*(?:select|with)\b/iy;
  let depth = 0, max = 0;
  const stack = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "(") {
      opensSubquery.lastIndex = i;
      const sub = opensSubquery.test(s);
      stack.push(sub);
      if (sub) max = Math.max(max, ++depth);
    } else if (c === ")" && stack.length && stack.pop()) depth--;
  }
  return max;
}
/** Whether a clause the sticky pattern names stands outside every
 *  parenthesis of the clause mask (the pattern is tried at each word start,
 *  on the whole string, so a gap of any length inside it is read). */
function outerClause(masked, re) {
  let depth = 0;
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i];
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && /[a-z]/i.test(c) && (i === 0 || /[^\w"`.]/.test(masked[i - 1]))) { re.lastIndex = i; if (re.test(masked)) return true; }
  }
  return false;
}
/** The query's own outer LIMIT (outside every parenthesis): where its row
 *  count stands in the text and what it is; null when there is none; and
 *  `{ unreadable: true }` for a count this reader cannot lower (an
 *  expression such as `LIMIT (5000)`). `LIMIT n BY expr` is a per-group cap,
 *  not a row cap, so it does not count. */
function outerLimit(code) {
  const count = /limit\s+(\d+)(?:\s*,\s*(\d+))?(?![\w.])(?!\s+by\b)/iy;
  const perGroup = /limit\s+\d+(?:\s*,\s*\d+)?\s+by\b/iy;
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (c === "l" || c === "L") && (i === 0 || /[^\w"`.]/.test(code[i - 1])) && /^limit\b/i.test(code.slice(i, i + 6))) {
      count.lastIndex = i;
      const m = count.exec(code);
      if (!m) {
        perGroup.lastIndex = i;
        if (perGroup.test(code)) continue;
        return { unreadable: true };
      }
      // LIMIT m, n: n is the count. The number's own position in the text.
      const numText = m[2] ?? m[1];
      const numStart = i + m[0].lastIndexOf(numText);
      return { numStart, numEnd: numStart + numText.length, value: Number(numText) };
    }
  }
  return null;
}

/** Where a query's final ";" starts (nothing but ";" and spaces follow it), or -1. */
function finalSemicolon(code) {
  let end = code.length;
  while (end > 0 && /[\s;]/.test(code[end - 1])) end--;
  return code.indexOf(";", end);
}

/** The query sent upstream with the row cap: a plain SELECT wrapped in an
 *  outer LIMIT; a query already at the service's subquery depth gets the cap
 *  in its own outer LIMIT instead (the number lowered, or a LIMIT appended),
 *  since the wrapper would be one level too many. A query opening with WITH,
 *  carrying SETTINGS or FORMAT, or with a UNION outside every parenthesis
 *  cannot take either and is sent as written. `limitTo(n)` is the same query
 *  under another cap, for the result-size recovery; `lineOffset` is how many
 *  lines the wrapper adds before the query, so a syntax error the service
 *  places by line can be named on the query as written. */
// What the wrapper puts before the query: one line, and this many characters,
// which a position the service names is moved back by.
const SQL_WRAP_HEAD = "SELECT * FROM (\n";
export function cappedSql(sql, { wrap = null } = {}) {
  // A final `;` and any comments after it are dropped; the query sits on its
  // own lines inside the wrapper, so a trailing line comment ends before ")".
  const raw = String(sql || "").trim();
  // Read on the masked query (a `;` inside a string is not the end).
  const tail = finalSemicolon(sqlCode(raw));
  const s = (tail >= 0 ? raw.slice(0, tail) : raw).trim();
  const code = sqlNorm(s);
  const asWritten = { sql: s, capped: false, inner: s, limitTo: null, lineOffset: 0 };
  if (/^\s*with\b/i.test(code) || /\b(settings|format)\b/i.test(code)) return asWritten;
  const wrapped = wrap ?? subqueryDepth(s) < SQL_NEST_MAX;
  if (wrapped) {
    const limitTo = (n) => `${SQL_WRAP_HEAD}${s}\n) LIMIT ${n}`;
    return { sql: limitTo(SQL_MAX_ROWS + 1), capped: true, inner: s, limitTo, lineOffset: 1 };
  }
  // At the depth limit: the cap goes in the query's own outer LIMIT. A UNION
  // outside every parenthesis has no outer LIMIT of its own. Read on the
  // clause mask (quoted identifiers blanked, length kept, so a position on
  // it is a position on the query): "union" is a column.
  const masked = sqlClauses(s);
  let depth = 0;
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i];
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (c === "u" || c === "U") && /^union\b/i.test(masked.slice(i, i + 6)) && (i === 0 || /[^\w"`.]/.test(masked[i - 1]))) return asWritten;
  }
  const lim = outerLimit(masked);
  // An outer LIMIT this reader cannot lower (an expression) is left alone,
  // and so is an outer OFFSET or FETCH with no LIMIT before it: a LIMIT
  // appended behind either would be a syntax error the buyer did not write.
  if (lim?.unreadable) return asWritten;
  if (!lim && outerClause(masked, /(?:offset\s*(?:\d|\()|fetch\s+(?:first|next)\b)/iy)) return asWritten;
  const limitTo = (n) => (lim ? s.slice(0, lim.numStart) + String(Math.min(lim.value, n)) + s.slice(lim.numEnd) : `${s}\nLIMIT ${n}`);
  return { sql: limitTo(SQL_MAX_ROWS + 1), capped: true, inner: s, limitTo, lineOffset: 0 };
}

// DAY WINDOWS. The query service ends a query at about 10 s (a slow 502 or
// its 408) and has no asynchronous mode, so a plain row select over a long
// block_time range of solana.instructions (pruned by block_time only) that
// runs past that window is read again one UTC day at a time: each day is its
// own query, sent in order (oldest first, or newest first under ORDER BY
// block_time DESC), and the rows are merged until the row cap or the
// buyer's own LIMIT is reached. Only a query the whole-range send could not
// answer is split, so a query that answers today is sent and charged as
// before. The base tables are read by block_number and an address filter,
// not pruned by time, so they are not split.
//
// Split only when the rows of the whole query are exactly the rows of its
// days, in order: one table (solana.instructions), no subquery, join, union,
// WITH, SETTINGS or FORMAT; no aggregate, GROUP BY, DISTINCT, HAVING, LIMIT
// BY, window function, SAMPLE, FINAL, PREWHERE, OFFSET or LIMIT m, n; an
// ORDER BY only when its first key is block_time; a lower block_time bound
// the range reader can read, over more than a day and at most
// SQL_WINDOW_MAX_DAYS. Every other query (an aggregate above all) is
// answered as before. The buyer's WHERE is kept whole and each day's bound is
// ANDed to it; the first and the last day are open at their outer end, so
// the buyer's own bounds (read on the service's clock) decide the edges.
export const SQL_WINDOW_MAX_DAYS = 31;
// A day's query is not started with less than this left in the call's budget:
// a day answers in seconds (measured 2026-11-03), and one that runs into the
// service's window takes about 10 s and ends the run.
export const SQL_WINDOW_MIN_LEFT_MS = 4_000;
// How the route reads a windowed query: its query limit.
const SQL_ROUTE = Object.freeze({ maxQueries: SQL_WINDOW_MAX_QUERIES });
// onchain-sql-v2 reads a windowed query the same way; a walk's unread share is
// booked under its own slug (src/tools/crawl-large-price.js).
const SQL_ROUTE_V2 = Object.freeze({ maxQueries: SQL_WINDOW_MAX_QUERIES, slug: "onchain-sql-v2" });
// An aggregate or window function, read one call name at a time: each
// `name(` is found by one linear scan and its name tested whole against the
// list (a pattern that searched for the names inside the query backtracked
// quadratically on a long identifier). A name longer than any function's is
// treated as one, so the query is not split.
const AGGREGATE_NAME = /^(?:count\w*|sum\w*|avg\w*|min|max|(?:min|max)\w+|any\w*|arg(?:min|max)\w*|uniq\w*|group\w*|quantile\w*|median\w*|top_?k\w*|stddev\w*|var(?:pop|samp)\w*|covar\w*|corr\w*|skew\w*|kurt\w*|entropy\w*|simplelinearregression\w*|stochastic\w*|histogram\w*|sequence\w*|windowfunnel\w*|retention\w*|deltasum\w*|boundingratio\w*|\w+test\w*|rankcorr\w*|exponentialmovingaverage\w*|intervallengthsum\w*|sparkbar\w*|first_value|last_value|nth_value|row_number|rank|dense_rank|percent_rank|cume_dist|ntile|lag\w*|lead\w*)$/i;
const CALL_NAME_MAX = 64;
function hasAggregateCall(code) {
  const re = /\b(\w+)\s*\(/g;
  let m;
  while ((m = re.exec(code))) {
    if (m[1].length > CALL_NAME_MAX || AGGREGATE_NAME.test(m[1])) return true;
  }
  return false;
}
const NOT_SPLIT = /\b(?:group\s+by|having|distinct|join|union|intersect|except|over|window|qualify|sample|final|prewhere|offset|fetch|settings|format|into|array\s+join)\b/i;
const utcText = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
/** Positions of the outer clauses a plain select may carry, on the clause mask. */
function outerKeyword(masked, re) {
  let depth = 0;
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i];
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && /[a-z]/i.test(c) && (i === 0 || /[^\w"`.]/.test(masked[i - 1]))) { re.lastIndex = i; const m = re.exec(masked); if (m) return { at: i, end: i + m[0].length }; }
  }
  return null;
}
/** How a query is read one day at a time, or null when it is not split. */
export function dayWindowPlan(sql, now = Date.now()) {
  const raw = String(sql || "").trim();
  const tail = finalSemicolon(sqlCode(raw));
  const s = (tail >= 0 ? raw.slice(0, tail) : raw).trim();
  const norm = sqlNorm(s);
  const masked = sqlClauses(s);
  if (!/^select\b/i.test(norm) || subqueryDepth(s) > 0) return null;
  if (NOT_SPLIT.test(norm) || hasAggregateCall(norm)) return null;
  // Positions are read on one string the length of the query: the code with
  // identifier quotes blanked to spaces (not removed), so FROM, WHERE, ORDER
  // BY and its first key are all at the query's own positions.
  const code = sqlCode(s).replace(/[`"]/g, " ");
  const froms = norm.match(/\bfrom\b/gi) || [];
  if (froms.length !== 1) return null;
  const from = /\bfrom\s+solana\s*\.\s*instructions\b/i.exec(code);
  if (!from) return null;
  const where = outerKeyword(masked, /where\b/iy);
  if (!where || where.at < from.index) return null;
  // Between the table and WHERE only an alias: a comma would be a second table.
  if (/[,(]/.test(masked.slice(from.index + from[0].length, where.at))) return null;
  const order = outerKeyword(masked, /order\s+by\b/iy);
  const limitAt = outerKeyword(masked, /limit\b/iy);
  let direction = "asc";
  if (order) {
    // The first key must be block_time itself; anything else is not split.
    const key = /^\s*block_time\b(?:\s+(asc|desc)\b)?\s*(?:,|$|limit\b)/i.exec(code.slice(order.end));
    if (!key) return null;
    if (key[1] && key[1].toLowerCase() === "desc") direction = "desc";
  }
  let limit = null;
  if (limitAt) {
    const m = /^limit\s+(\d+)\s*$/i.exec(masked.slice(limitAt.at).trim());
    if (!m) return null; // LIMIT m, n, an expression or anything after it
    limit = Number(m[1]);
    if (!(limit > 0)) return null;
  }
  const clauseEnds = [order?.at, limitAt?.at].filter((v) => Number.isInteger(v) && v > where.at);
  const whereEnd = clauseEnds.length ? minOf(clauseEnds) : s.length;
  const bounds = blockTimeBounds(s, now);
  if (!bounds) return null;
  const hi = bounds.hi === null ? now : bounds.hi;
  const days = (hi - bounds.lo) / RANGE_DAY_MS;
  if (!(days > 1) || days > SQL_WINDOW_MAX_DAYS) return null;
  // UTC midnights strictly inside the range split it into days.
  const cuts = [];
  for (let t = Math.floor(bounds.lo / RANGE_DAY_MS) * RANGE_DAY_MS + RANGE_DAY_MS; t < hi; t += RANGE_DAY_MS) cuts.push(t);
  if (!cuts.length) return null;
  const spans = [];
  for (let i = 0; i <= cuts.length; i++) spans.push({ from: i === 0 ? null : cuts[i - 1], to: i === cuts.length ? null : cuts[i] });
  if (direction === "desc") spans.reverse();
  const head = s.slice(0, where.end), cond = s.slice(where.end, whereEnd), rest = s.slice(whereEnd);
  const windowSql = (span) => {
    const parts = [];
    if (span.from !== null) parts.push(`block_time >= toDateTime('${utcText(span.from)}', 'UTC')`);
    if (span.to !== null) parts.push(`block_time < toDateTime('${utcText(span.to)}', 'UTC')`);
    return `${head} (\n${cond.trim()}\n) AND ${parts.join(" AND ")}\n${rest}`.trim();
  };
  return { spans, direction, limit, lo: bounds.lo, hi, windowSql };
}

/** Reads a query one day at a time after its whole-range send ran past the
 *  service's window (`whole` is that uncharged error). Answers the merged
 *  rows with what was read in fields, or throws `whole` when no row came. */
async function dayWindowAnswer(plan, body, queries, whole, route = SQL_ROUTE, req = null) {
  const target = plan.limit !== null && plan.limit <= SQL_MAX_ROWS ? plan.limit : SQL_MAX_ROWS + 1;
  // Each day is one more query, inside the windowed call's query limit.
  queries.max = Math.max(queries.sent, Math.min(queries.sent + plan.spans.length, route.maxQueries));
  const rows = [];
  let read = 0, stopped = null;
  for (const span of plan.spans) {
    if (rows.length >= target) break;
    // A buyer who left gets no more days sent. The queries already sent
    // stand, so the days read are answered and the settlement and hang-up
    // rules decide the charge (a 499 here would make every walk a free run
    // for a caller who hangs up); with no day read it is the uncharged 422.
    if (queries.callerGone?.()) { stopped = "caller-gone"; break; }
    if (queries.left() <= 0) { stopped = "query-limit"; break; }
    const budget = currentBudget();
    if (budget && budget.remaining() < SQL_WINDOW_MIN_LEFT_MS) { stopped = "time"; break; }
    const sql = cappedSql(plan.windowSql(span), { wrap: true }).limitTo(target - rows.length);
    let res;
    try { res = await cdpFetch("POST", SQL_QUERY_PATH, { ...body, sql }, { idempotent: true, buyerQuery: true, attempts: 1, rewritten: true, queries }); }
    catch (e) {
      if (e?.clientGone || e?.statusCode === 499) throw e;
      stopped = e?.pastTimeWindow ? "day-past-window" : "day-failed";
      break;
    }
    const got = res?.result ?? res?.rows ?? res?.data ?? res;
    if (!Array.isArray(got)) { stopped = "day-failed"; break; }
    read++;
    for (const r of got) { if (rows.length >= target) break; rows.push(r); }
  }
  // Nothing delivered only when no day was read: that is the uncharged 422.
  // Days read with no rows in them are an answer (no rows, partial, with the
  // range left), the same as days read with rows.
  if (!read) throw whole;
  const allRead = read === plan.spans.length;
  const reachedCap = rows.length >= target;
  const list = rows.length > SQL_MAX_ROWS ? rows.slice(0, SQL_MAX_ROWS) : rows;
  const cut = rows.length > list.length;
  // Complete: every day was read, or the rows the query asks for were all found.
  const complete = !cut && (allRead || reachedCap);
  const iso = (ms) => new Date(ms).toISOString();
  // The part of the range the days read cover (oldest first: from its start;
  // newest first: up to its end).
  const last = read ? plan.spans[read - 1] : null;
  const covered = !last ? null : plan.direction === "asc"
    ? { from: iso(plan.lo), to: iso(last.to ?? plan.hi) }
    : { from: iso(last.from ?? plan.lo), to: iso(plan.hi) };
  const why = stopped === "caller-gone" ? "the connection closed" : stopped === "query-limit" ? `the call's limit of ${route.maxQueries} queries was reached` : stopped === "time" ? "the call's time ran out" : stopped === "day-past-window" ? "one day of it also ran past the service's window" : stopped ? "the query service did not answer one day of it" : null;
  const note = cut
    ? `The whole range ran past the query service's window of about 10 s, so it was read one day at a time (${read} of ${plan.spans.length} days, ${plan.direction === "desc" ? "newest" : "oldest"} first); more than ${SQL_MAX_ROWS} rows matched and the first ${SQL_MAX_ROWS} are returned. This partial answer was charged; sending the rest of the range is a new call.`
    : complete
      ? `The whole range ran past the query service's window of about 10 s, so it was read one day at a time (${read} of ${plan.spans.length} days, ${plan.direction === "desc" ? "newest" : "oldest"} first) and the rows merged in order.`
      : `The whole range ran past the query service's window of about 10 s, so it was read one day at a time, ${plan.direction === "desc" ? "newest" : "oldest"} first, and ${why} after ${read} of ${plan.spans.length} days: ${list.length ? "these rows cover" : "no rows matched; the days read cover"} ${covered.from} to ${covered.to}. unreadShare and owedUsd say what is owed back for the days not read; sending the rest of the range is a new call. Send the query again with block_time from ${plan.direction === "desc" ? iso(plan.lo) : covered.to} to ${plan.direction === "desc" ? covered.from : iso(plan.hi)} for the rest.`;
  const answer = {
    rows: list, rowCount: list.length, maxRows: SQL_MAX_ROWS,
    // A partial answer's matched is a floor: the rows found so far, or (with
    // none found) zero, never complete.
    ...(complete ? partialFields(list.length, list.length) : list.length ? { ...partialFields(list.length + 1, list.length), matchedIsLowerBound: true } : { returned: 0, matched: 0, complete: false, truncated: true, matchedIsLowerBound: true }),
    windowed: { by: "day", days: plan.spans.length, daysRead: read, order: plan.direction, from: iso(plan.lo), to: iso(plan.hi), ...(covered && !complete ? { coveredFrom: covered.from, coveredTo: covered.to } : {}), ...(why && !complete ? { stoppedBy: stopped } : {}) },
    note,
  };
  // A walk that ended early (not one cut at the row cap, which read what it
  // returns) owes back the days it did not read (src/unread-share.js), with
  // or without rows in the days it read.
  // The share is measured against the days ONE call can read (at most
  // SQL_WINDOW_DAYS_PER_CALL), never the range the buyer named: a long range
  // read to the per-call limit was served what the price buys, so it owes
  // nothing back, and a walk stopped early owes the days of that limit it did
  // not reach.
  if (complete || cut) return answer;
  const ofDays = Math.min(plan.spans.length, SQL_WINDOW_DAYS_PER_CALL);
  const slug = route.slug || "onchain-sql";
  const { fields, apply } = await unreadShare(req, { slug, listPriceUsd: listPriceUsdOf(CDP_TOOLS.find((t) => t.slug === slug)?.price), read: Math.min(read, ofDays), of: ofDays, unit: "days", note: `walk stopped by ${stopped || "?"}` });
  return apply({ ...answer, ...fields });
}

const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const SOL_ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const BALANCE_NETWORKS = new Set(["base", "ethereum", "base-sepolia", "solana", "solana-devnet"]);
const FAUCET_NETWORKS = new Set(["base-sepolia", "solana-devnet"]);
const FAUCET_TOKENS = { "base-sepolia": new Set(["usdc", "eth"]), "solana-devnet": new Set(["usdc", "sol"]) };
const ONRAMP_NETWORKS = new Set(["base", "ethereum", "polygon", "arbitrum", "optimism", "solana"]);

// Local faucet gate on top of CDP's own rolling-24h caps (1 USDC/request,
// 10 USDC/day per address AND per CDP account — the account cap is shared by
// everyone using this endpoint, so we spread it: 2 requests/address/day, 8
// total/day). In-memory on purpose: worst case a restart resets the local
// count and CDP's server-side caps still hold the line.
const faucetLog = { byAddress: new Map(), all: [] };
const DAY_MS = 24 * 60 * 60 * 1000;
export function faucetGate(address, now = Date.now()) {
  const prune = (arr) => arr.filter((t) => now - t < DAY_MS);
  faucetLog.all = prune(faucetLog.all);
  const forAddr = prune(faucetLog.byAddress.get(address) || []);
  faucetLog.byAddress.set(address, forAddr);
  // The documented per-address cap is a limit on the caller's own asks
  // (callerLimit: its answer's reason is caller_limit, src/refusal-reason.js),
  // not a failed answer of ours; the shared budget below is ours and is not.
  if (forAddr.length >= 2) return { ok: false, callerLimit: true, reason: "This address already received 2 faucet drips in the last 24h. CDP also enforces its own per-address caps - try again tomorrow." };
  if (faucetLog.all.length >= 8) return { ok: false, reason: "The shared faucet budget for this service is exhausted for the next 24h (CDP caps faucet volume per account). Try again later." };
  forAddr.push(now);
  faucetLog.all.push(now);
  // A drip that did not happen gives its slot back.
  const release = () => {
    const a = faucetLog.byAddress.get(address);
    const i = a ? a.lastIndexOf(now) : -1;
    if (i >= 0) a.splice(i, 1);
    const j = faucetLog.all.lastIndexOf(now);
    if (j >= 0) faucetLog.all.splice(j, 1);
  };
  return { ok: true, release };
}

const SHARED_TAGS = ["wallet", "onboarding", "x402", "agent-wallet"];

/** The onchain-sql handler body, for the route's way of reading a windowed
 *  query (SQL_ROUTE). */
// The checks every buyer query passes before any query is sent, shared by
// onchain-sql and onchain-sql-lean so the two routes refuse the same inputs.
// Returns the query and the request body (the cache window read here).
function sqlCallInput(input) {
  const sql = String(input?.sql || "").trim();
  if (!sql) throw bad('"sql" is required');
  if (sql.length > SQL_MAX_CHARS) throw bad(`"sql" too long (${sql.length} chars, max ${SQL_MAX_CHARS.toLocaleString("en-US")})`);
  if (!/^\s*(select|with)\b/i.test(sqlNorm(sql))) throw bad('"sql" must be a read-only SELECT (or WITH … SELECT) statement');
  const unbounded = solanaRangeRefusal(sql);
  if (unbounded) { const e = bad(unbounded); e.hint = "add-block-time"; throw e; }
  // A query the service refuses whatever the data is answered here, before
  // a query is sent (each one sent is metered).
  const refused = sqlStatementRefusal(sql);
  if (refused) { const e = bad(refused); e.hint = "fix-query"; throw e; }
  const body = { sql };
  const cacheSeconds = Number(input?.cacheSeconds);
  if (Number.isFinite(cacheSeconds) && cacheSeconds > 0) {
    body.cache = { maxAgeMs: Math.min(Math.floor(cacheSeconds), 900) * 1000 };
  }
  return { sql, body };
}

function sqlRun(route) {
  return async (input, call) => {
    const { sql, body } = sqlCallInput(input);
    let capped = cappedSql(sql);
    body.sql = capped.sql;
    if (!call.own && !(await takeBuyerPlace(slotWaitMs()))) {
      throw sqlBusyRefusal(`The query service is answering ${BUYER_QUERY_INFLIGHT_MAX} queries from this server already; retry in a few seconds.`);
    }
    // One query budget for the call: the buyer's query, its retry, and
    // every recovery run spend it where they are sent.
    const queries = call.queries;
    let res;
    try {
      try {
        try { res = await cdpFetch("POST", "/platform/v2/data/query/run", body, { idempotent: true, buyerQuery: true, lineOffset: capped.lineOffset, queries }); }
        catch (e) {
          // A subquery the depth reader did not see: the wrapper was one
          // level too many, so the cap goes in the query's own LIMIT.
          if (!(e?.nestingTooDeep && capped.lineOffset > 0)) throw e;
          capped = cappedSql(sql, { wrap: false });
          body.sql = capped.sql;
          res = await cdpFetch("POST", "/platform/v2/data/query/run", body, { idempotent: true, buyerQuery: true, queries });
        }
      }
      catch (e) {
        // The whole range ran past the service's window: a plain row
        // select over a solana.instructions range is read one day at a
        // time (dayWindowPlan); anything else answers as before.
        if (e?.pastTimeWindow && !call.own) {
          const plan = dayWindowPlan(sql);
          if (plan) return await dayWindowAnswer(plan, body, queries, e, route, call.req);
        }
        if (!(e?.resultTooLarge && capped.capped)) throw e;
        // A row over the service's per-row limit is the usual cause: the
        // rows that fit are served with the rest counted. A query at the
        // subquery depth limit cannot take the measure's extra level.
        if (capped.lineOffset > 0) {
          const fit = await rowsThatFit(body, capped.inner, queries);
          if (fit) return fit;
        }
        // Otherwise the result was too large to send: the same query
        // again with a small outer row cap, tried again while the call's
        // query budget holds (a small result of this kind still fails now
        // and then), served marked truncated, with the row size measured
        // so the caller can pick a LIMIT. The original is resent only when
        // the measured rows show its size was not the cause (below); a
        // large result resent as written fails the same way.
        const small = { ...body, sql: capped.limitTo(SQL_RECOVER_ROWS) };
        let res2 = null, tries = 0, last = null;
        while (res2 === null) {
          if (queries.left() <= 0) {
            const text = tries
              ? `Even ${SQL_RECOVER_ROWS} rows of this query could not be sent by the query service${tries > 1 ? `, ${tries} times` : ""} (it answers its internal error, HTTP ${last.cdpStatus}; ${sendRuleText()}): select fewer or narrower columns (map and array columns are the usual cause).${notChargedHere()}`
              : queryBudgetSpentError().message;
            if (await queryServiceHealth(sql) !== "failing") { const e3 = bad(text, 422); e3.hint = "narrow-query"; e3.queryBudgetSpent = true; throw unchargedFields(e3, queries); }
            throw bad(`CDP's query service is failing (HTTP ${last?.cdpStatus ?? 500} on this query and on a known-good query); retry later.${notChargedHere()}`, 502);
          }
          tries++;
          try { res2 = await cdpFetch("POST", "/platform/v2/data/query/run", small, { idempotent: true, buyerQuery: true, attempts: 1, lineOffset: capped.lineOffset, queries }); }
          catch (e2) { if (!e2?.resultTooLarge) throw e2; last = e2; }
        }
        const got = res2?.result ?? res2?.rows ?? res2?.data ?? res2;
        if (!Array.isArray(got)) throw bad(`CDP upstream error: the query service answered without a result list.${notChargedHere()}`, 502);
        // Fewer rows than the cap: that is the whole result, so the 500 was
        // not its size; served as a complete answer.
        if (got.length < SQL_RECOVER_ROWS) { res = res2; }
        else {
          const list = got;
          const rowBytes = Math.round(Buffer.byteLength(JSON.stringify(list), "utf8") / list.length);
          const fits = Math.max(1, Math.floor(SQL_SEND_LIMIT_BYTES / rowBytes));
          const ordered = hasOuterOrderBy(capped.inner);
          // Rows this small cannot have made the whole result too large,
          // so the service's error was not its size: the original is sent
          // once more while the call's query budget holds (one attempt,
          // counted in the budget) and served whole. Refused again, or with
          // no query left, the small rows are served marked truncated and
          // the note says which, never that the error was a one-off.
          const rowsSmall = rowBytes * (SQL_MAX_ROWS + 1) < SQL_SEND_LIMIT_BYTES / 2;
          let refusedAgain = false, resent = false;
          if (rowsSmall && queries.left() > 0) {
            resent = true;
            try { res = await cdpFetch("POST", "/platform/v2/data/query/run", body, { idempotent: true, buyerQuery: true, attempts: 1, lineOffset: capped.lineOffset, queries }); }
            catch (e3) { if (!e3?.resultTooLarge) throw e3; refusedAgain = true; }
          }
          if (!resent || refusedAgain) {
            const kb = Math.round(SQL_SEND_LIMIT_BYTES / 1e3);
            const sizeText = rowsSmall
              ? `so the whole answer fits under about ${kb} KB${refusedAgain ? `, yet the query service refused the full result twice (it answered its internal error both times): set a LIMIT and page with an ORDER BY and OFFSET, or send the query again later.` : `, and the call's query budget of ${SQL_QUERY_BUDGET} queries left no room to send the full query again: set a LIMIT and page with an ORDER BY and OFFSET.`}`
              : `so a LIMIT of ${Math.min(fits, SQL_MAX_ROWS)} usually keeps an answer under about ${kb} KB: set that, or select fewer or narrower columns, and page with an ORDER BY and OFFSET.`;
            return {
              rows: list, rowCount: list.length, maxRows: SQL_RECOVER_ROWS, recovered: "result-size", rowBytes,
              ...partialFields(list.length, list.length), complete: false, truncated: true, matchedIsLowerBound: true,
              ...(resent ? { resent: true, refusedAgain: true } : {}),
              note: `The full result ${rowsSmall ? "was not sent by the query service (it answered its internal error" : `was too large for the query service to send (it answers its internal error`}; ${sendRuleText()}), so the query was run again with LIMIT ${SQL_RECOVER_ROWS} and these are ${ordered ? "its first" : "an arbitrary"} ${list.length} rows${ordered ? "" : " (it has no ORDER BY)"}. A row of this result is about ${Math.max(1, Math.round(rowBytes / 1024))} KB, ${sizeText}`,
            };
          }
        }
      }
    } finally {
      if (!call.own) releaseBuyerPlace();
      if (queries.sent > maxQueriesPerCall) maxQueriesPerCall = queries.sent;
    }
    const rows = res?.result ?? res?.rows ?? res?.data ?? res;
    const all = Array.isArray(rows) ? rows : [];
    const list = all.length > SQL_MAX_ROWS ? all.slice(0, SQL_MAX_ROWS) : all;
    const cut = all.length > list.length;
    return {
      rows: list, rowCount: list.length, maxRows: SQL_MAX_ROWS,
      ...partialFields(all.length, list.length),
      ...(cut ? { ...(capped.capped ? { matchedIsLowerBound: true } : {}), note: `More than ${SQL_MAX_ROWS} rows matched; the first ${SQL_MAX_ROWS} are returned. Add ORDER BY with a LIMIT, a block_number range or an aggregate to get the rows you need.` } : {}),
      ...(capped.capped ? {} : { rowCapApplied: false }),
      ...(Array.isArray(rows) ? {} : { raw: res }),
    };
  };
}

// onchain-sql-lean: the same query handling, held to ONE query sent to the
// service and SQL_LEAN_MAX_ROWS rows. No recovery run, no retry and no day
// windows: a query that would need any of them is answered 422 with what to
// change (or to send it to onchain-sql). Its price is held to the
// cost floor rule for one query (scripts/test-pricing-margin.js).
export const SQL_LEAN_MAX_ROWS = 100;
export const SQL_LEAN_PRICE = "$0.015";
// onchain-sql-lean-v2 sends the buyer's query once and, like onchain-sql-v2,
// one type read when its rows hold integer-looking text, so its price is held
// to two queries plus a settlement (scripts/test-pricing-margin.js).
export const SQL_LEAN_V2_PRICE = "$0.030";
const leanRefusal = (why, queries, names = LEAN_V1) => {
  const e = bad(`${why} ${names.self} sends one query and returns at most ${SQL_LEAN_MAX_ROWS} rows: narrow the query (a LIMIT, fewer or narrower columns, a shorter block_time range), or send it to ${names.full}, which can recover a large result and read a long solana.instructions range a day at a time.${notChargedHere()}`, 422);
  e.hint = "narrow-query"; e.leanLimit = true;
  return unchargedFields(e, queries);
};
const LEAN_V1 = Object.freeze({ self: "onchain-sql-lean", full: "onchain-sql" });
const LEAN_V2 = Object.freeze({ self: "onchain-sql-lean-v2", full: "onchain-sql-v2" });
function sqlLeanRun(names = LEAN_V1) {
  return async (input, call) => {
    const { sql, body } = sqlCallInput(input);
    const capped = cappedSql(sql);
    body.sql = capped.capped ? capped.limitTo(SQL_LEAN_MAX_ROWS + 1) : capped.sql;
    const queries = call.queries;
    queries.max = 1;
    if (!call.own && !(await takeBuyerPlace(slotWaitMs()))) {
      throw sqlBusyRefusal(`The query service is answering ${BUYER_QUERY_INFLIGHT_MAX} queries from this server already; retry in a few seconds.`);
    }
    let res;
    try {
      res = await cdpFetch("POST", "/platform/v2/data/query/run", body, { idempotent: true, buyerQuery: true, attempts: 1, lineOffset: capped.lineOffset, queries });
    } catch (e) {
      if (e?.pastTimeWindow) throw leanRefusal("This query ran past the query service's time window.", queries, names);
      if (e?.resultTooLarge) throw leanRefusal("This result was too large for the query service to send.", queries, names);
      if (e?.nestingTooDeep) throw leanRefusal("This query nests subqueries one level too deep for the row cap.", queries, names);
      if (e?.queryBudgetSpent) throw leanRefusal("This query needs more than one send.", queries, names);
      throw e;
    } finally {
      if (!call.own) releaseBuyerPlace();
      if (queries.sent > maxQueriesPerCall) maxQueriesPerCall = queries.sent;
    }
    const rows = res?.result ?? res?.rows ?? res?.data ?? res;
    const all = Array.isArray(rows) ? rows : [];
    const list = all.length > SQL_LEAN_MAX_ROWS ? all.slice(0, SQL_LEAN_MAX_ROWS) : all;
    const cut = all.length > list.length;
    return {
      rows: list, rowCount: list.length, maxRows: SQL_LEAN_MAX_ROWS,
      ...partialFields(all.length, list.length),
      ...(cut ? { ...(capped.capped ? { matchedIsLowerBound: true } : {}), note: `More than ${SQL_LEAN_MAX_ROWS} rows matched; the first ${SQL_LEAN_MAX_ROWS} are returned. Add ORDER BY with a LIMIT, a block_number range or an aggregate, or send the query to ${names.full} for up to ${SQL_MAX_ROWS} rows.` } : {}),
      ...(capped.capped ? {} : { rowCapApplied: false }),
      ...(Array.isArray(rows) ? {} : { raw: res }),
    };
  };
}


// INTEGERS AS NUMBERS (onchain-sql-v2, onchain-sql-lean-v2). The query
// service sends a 64-bit or wider integer column (a count(), a sum of
// integers, a block number) as JSON text, so a count arrives as "123456".
// The v2 routes read the column types (schema.columns when the service
// names them with a result; it did not as of 2026-12-14, so a type read,
// sqlColumnTypes below) and give each value of an integer-typed column as a JSON
// number when it is a safe integer (at most 2^53 - 1 either side). A column
// holding any value past that is given whole as exact text, every row of it
// (never numbers in one row and text in the next), and is named in
// integersAsText.
// A column the service types as text (value, hashes, addresses) is never
// read, whatever its digits. With no column types for the rows, nothing is
// read and columnTypesRead is false. The v1 routes keep their answers as
// they are (src/repeat-use-tools.js: a shape never changes in place).
const SQL_INTEGER_TYPE = /^u?int(?:8|16|32|64|128|256)$/i;
const SQL_INTEGER_TEXT = /^-?\d{1,80}$/;
/** A ClickHouse type with Nullable(...) and LowCardinality(...) taken off. */
function sqlBaseType(type) {
  let t = String(type ?? "").trim();
  for (let i = 0; i < 4; i++) {
    const m = /^(?:nullable|lowcardinality)\((.*)\)$/i.exec(t);
    if (!m) break;
    t = m[1].trim();
  }
  return t;
}
/** The integer columns of the latest schema that names every row key, or
 *  null when no schema the call received does (a recovery's own measure
 *  query has columns of its own and does not cover the buyer's rows). */
function sqlIntegerColumns(rows, schemas) {
  if (!Array.isArray(schemas) || !schemas.length) return null;
  const keys = new Set();
  for (const r of rows) if (r && typeof r === "object" && !Array.isArray(r)) for (const k of Object.keys(r)) keys.add(k);
  for (let i = schemas.length - 1; i >= 0; i--) {
    const cols = schemas[i].filter((c) => c && typeof c.name === "string");
    const names = new Set(cols.map((c) => c.name));
    let covers = true;
    for (const k of keys) if (!names.has(k)) { covers = false; break; }
    if (covers) return cols.filter((c) => SQL_INTEGER_TYPE.test(sqlBaseType(c.type))).map((c) => c.name);
  }
  return null;
}
/** An onchain-sql answer with its integer columns read as numbers, and the
 *  fields that say what was read (integerColumns, integersAsText,
 *  columnTypesRead). Every other field is kept as it is. */
export function numberedSqlAnswer(answer, schemas) {
  if (!answer || typeof answer !== "object" || !Array.isArray(answer.rows)) return answer;
  const ints = sqlIntegerColumns(answer.rows, schemas);
  if (ints === null) return { ...answer, integerColumns: [], integersAsText: [], columnTypesRead: false };
  // First pass: a column with any value past a safe integer is read whole as
  // text, so a column is never numbers in one row and text in the next.
  const asText = new Set();
  const isRow = (r) => r && typeof r === "object" && !Array.isArray(r);
  for (const r of answer.rows) {
    if (!isRow(r)) continue;
    for (const c of ints) {
      if (asText.has(c)) continue;
      const v = r[c];
      if (typeof v === "string" && SQL_INTEGER_TEXT.test(v) && !Number.isSafeInteger(Number(v))) asText.add(c);
    }
  }
  const rows = ints.length ? answer.rows.map((r) => {
    if (!isRow(r)) return r;
    let out = r;
    for (const c of ints) {
      const v = r[c];
      if (asText.has(c)) {
        // A value the service already sent as a JSON number is given as its text too.
        if (typeof v === "number" && Number.isInteger(v)) { if (out === r) out = { ...r }; out[c] = String(v); }
        continue;
      }
      if (typeof v !== "string" || !SQL_INTEGER_TEXT.test(v)) continue;
      if (out === r) out = { ...r };
      out[c] = Number(v);
    }
    return out;
  }) : answer.rows;
  return { ...answer, rows, integerColumns: ints, integersAsText: ints.filter((c) => asText.has(c)), columnTypesRead: true };
}
// THE COLUMN TYPES. The query service answers rows only (metadata and
// result, no column types), so a v2 route learns them from the service itself with a
// second query that names each row key's ClickHouse type, sent only when a
// row holds integer-looking text (the one case a type changes the answer).
// It reads no rows
// (SELECT toTypeName(anyLast(`k`)) ... FROM (SELECT * FROM (q) LIMIT 0)),
// which needs two subquery levels of the service's two, so it is written
// only for a query that nests no subquery: a type read that ran the buyer's
// query again (FROM (q) LIMIT 1) would double the call's work, and a slow
// query would pass the read's time bound and be refused 503 after two
// metered queries, every time it is sent. It is sent inside the call's query budget, after the buyer's query answered
// (never for a refused one), under the same send pacer and in-flight cap,
// bounded in time so the served answer is never put at risk. A type read
// that was due and did not come back (its reply failed, or the call's time,
// an in-flight place or the caller ran out before it could be sent) refuses
// the call 503 before settlement (typeReadRefusal): the route never sends
// integers as text in place of numbers. A type read that cannot be written
// (a WITH query, a subquery) or has no query left in the call's
// budget (a day walk, a recovery run) leaves columnTypesRead false: the same
// query takes the same path. Nothing is inferred from values: a
// column the service types as String stays text whatever its digits.
// The types of one query text are kept for SQL_TYPE_CACHE_MS (set with the
// description text), so a polled query reads them once.
export const SQL_TYPE_READ_MS = 6_000;
const SQL_TYPE_CACHE_MAX = 500;
const SQL_TYPE_READ_MAX_COLUMNS = 200;
const SQL_TYPE_ALIAS = "agent402_type_";
// onchain-sql-lean-v2 sends this many type reads beyond its one query: the
// one type read sqlColumnTypes sends for onchain-sql-v2. Its price is held to
// that count (SQL_LEAN_V2_PRICE, scripts/test-pricing-margin.js), so a change
// here is a price decision.
export const SQL_LEAN_V2_TYPE_READS = 1;
const sqlTypeCache = new Map(); // digest -> { at, columns }
export function _clearSqlTypeCacheForTest() { sqlTypeCache.clear(); }
/** The row keys in column order (the first row's order, then any others). */
function sqlRowKeys(rows) {
  const keys = [];
  const seen = new Set();
  for (const r of rows) if (r && typeof r === "object" && !Array.isArray(r)) for (const k of Object.keys(r)) if (!seen.has(k)) { seen.add(k); keys.push(k); }
  return keys;
}
/** True when some row holds integer-looking text: the only case a type read can change the answer. */
function sqlHasIntegerText(rows) {
  for (const r of rows) if (r && typeof r === "object" && !Array.isArray(r)) for (const v of Object.values(r)) if (typeof v === "string" && SQL_INTEGER_TEXT.test(v)) return true;
  return false;
}
/** The query that reads the types of `keys` in the result of `sql`, or null
 *  when it cannot be written within the service's grammar and limits. */
export function sqlTypeQuery(sql, keys) {
  const capped = cappedSql(sql);
  const inner = capped.inner;
  const code = sqlNorm(inner);
  // A CTE is the top-level query's alone (the grammar holds no WITH inside a
  // subquery); SETTINGS and FORMAT are not its to wrap either.
  if (!inner || /^\s*with\b/i.test(code) || /\b(settings|format)\b/i.test(code)) return null;
  if (!keys.length || keys.length > SQL_TYPE_READ_MAX_COLUMNS) return null;
  // A backquoted identifier with `` for a backquote; a backslash or a control
  // character reads differently in the grammar and the engine, so not sent.
  if (keys.some((k) => /[\\\u0000-\u001f]/.test(k) || k.toLowerCase().startsWith(SQL_TYPE_ALIAS))) return null;
  const cols = keys.map((k) => `\`${k.replace(/`/g, "``")}\``);
  // Only the LIMIT 0 form, which reads no rows: a query that nests a
  // subquery has no room for it and is served with columnTypesRead false.
  if (subqueryDepth(inner) + 2 <= SQL_NEST_MAX) return `SELECT ${cols.map((c, i) => `toTypeName(anyLast(${c})) AS ${SQL_TYPE_ALIAS}${i}`).join(", ")} FROM (SELECT * FROM (\n${inner}\n) LIMIT 0)`;
  return null;
}
/** The column types of the rows `sql` answered, as [{ name, type }], from
 *  the kept types or one type read; null when they cannot be read. */
async function sqlColumnTypes(sql, rows, call, { send }) {
  const keys = sqlRowKeys(rows);
  const q = sqlTypeQuery(sql, keys);
  if (!q) { call.typeRead = "unwritable"; return null; }
  const digest = createHash("sha256").update(q).digest("hex");
  const kept = sqlTypeCache.get(digest);
  if (kept && Date.now() - kept.at < SQL_TYPE_CACHE_MS) { call.typeRead = "kept"; return kept.columns; }
  if (kept) sqlTypeCache.delete(digest);
  const queries = call.queries;
  if (!sqlHasIntegerText(rows)) { call.typeRead = "unneeded"; return null; }
  if (!send || call.own || !queries) return null;
  if (queries.left() <= 0) { call.typeRead = "spent"; return null; }
  // From here the type read is due: a miss below refuses the call (typeReadRefusal).
  if (queries.callerGone?.()) { call.typeRead = "late"; return null; }
  const budget = currentBudget();
  const ms = Math.floor(Math.min(SQL_TYPE_READ_MS, budget ? budget.remaining() - OPTIONAL_READ_FLOOR_MS : SQL_TYPE_READ_MS));
  if (!(ms >= 1000)) { call.typeRead = "late"; return null; }
  if (!(await takeBuyerPlace(Math.min(ms, slotWaitMs())))) { call.typeRead = "late"; return null; }
  let res;
  try {
    call.typeRead = "sent";
    res = await withBudget(() => cdpFetch("POST", SQL_QUERY_PATH, { sql: q, cache: { maxAgeMs: 900_000 } }, { idempotent: true, buyerQuery: true, attempts: 1, rewritten: true, queries }), ms);
  } catch { call.typeRead = "failed"; return null; }
  finally {
    releaseBuyerPlace();
    if (queries.sent > maxQueriesPerCall) maxQueriesPerCall = queries.sent;
  }
  const row = (res?.result ?? res?.rows ?? res?.data ?? [])[0];
  const columns = [];
  for (let i = 0; i < keys.length; i++) {
    const t = row?.[`${SQL_TYPE_ALIAS}${i}`];
    if (typeof t !== "string" || !t) { call.typeRead = "failed"; return null; }
    columns.push({ name: keys[i], type: t });
  }
  sqlTypeCache.set(digest, { at: Date.now(), columns });
  while (sqlTypeCache.size > SQL_TYPE_CACHE_MAX) sqlTypeCache.delete(sqlTypeCache.keys().next().value);
  call.typeRead = "read";
  return columns;
}
// The refusal of a call whose due type read did not come back (it failed,
// or time, an in-flight place or the caller ran out first): 503 with
// Retry-After, before settlement, so it is never charged on a rail that
// settles after the call (charged: false; a payment final before the call
// is booked owed by its rail, src/tool-error-fields.js). It refuses an
// optional second read after the buyer's query answered, so it is counted
// as shed, not as a tool failure (src/tool-failure-monitor.js); the type
// read's own upstream failure is counted on the upstream lane by the egress
// meter, and the reason field (column_types_unread) names it to the caller.
const SQL_TYPE_READ_MISSES = new Set(["failed", "late"]);
export const SQL_TYPE_READ_RETRY_AFTER_S = 5;
function typeReadRefusal(queries) {
  const e = bad(`This answer's column types could not be read, so its integer columns cannot be given as JSON numbers; send the query again after Retry-After.${notChargedHere()}`, 503);
  e.retryAfter = SQL_TYPE_READ_RETRY_AFTER_S;
  e.shed = true;
  e.columnTypesUnread = true;
  return unchargedFields(e, queries);
}
/** A SQL run whose answer reads integer columns as numbers. `typeReads` is
 *  how many type reads the call may send past what its run's budget holds
 *  (null: the run's own budget decides). */
function numberedSqlRun(run, { typeReads = null } = {}) {
  return async (input, call) => {
    const answer = await run(input, call);
    let schemas = call.queries?.schemas;
    if (answer && typeof answer === "object" && Array.isArray(answer.rows) && answer.rows.length && sqlIntegerColumns(answer.rows, schemas) === null) {
      if (typeReads != null && call.queries) call.queries.max = call.queries.sent + typeReads;
      const columns = await sqlColumnTypes(String(input?.sql ?? ""), answer.rows, call, { send: typeReads !== 0 });
      if (columns) schemas = [...(schemas || []), columns];
      else if (SQL_TYPE_READ_MISSES.has(call.typeRead)) throw typeReadRefusal(call.queries);
    }
    return numberedSqlAnswer(answer, schemas);
  };
}

export const CDP_TOOLS = [
  {
    route: "GET /api/wallet-balances",
    name: "Wallet token balances (indexed)",
    slug: "wallet-balances",
    // Its keyed lanes (src/tools/wallet-balances-rpc.js; the Solana lane is
    // SOLANA_RPC_URL, the keyed provider's by default). A sweep excuses its
    // marked outage only with a runner key of its own for the lanes
    // (OUTAGE_READ_ALCHEMY_API_KEY, scripts/lib/upstream-outage.js).
    upstreamHosts: ["base-mainnet.g.alchemy.com", "eth-mainnet.g.alchemy.com", "base-sepolia.g.alchemy.com", "solana-mainnet.g.alchemy.com", "solana-devnet.g.alchemy.com"],
    category: "wallet",
    price: "$0.001",
    description:
      "All token balances for any address in one call, read from this service's own chain RPC: ERC-20 + native on EVM, SPL and Token-2022 + SOL on Solana; no per-token contract calls, no RPC wrangling. Networks: base, ethereum, base-sepolia, solana, solana-devnet. Symbols/decimals populated for listed tokens (USDC always included); other rows carry the contract and raw amount.",
    tags: [...SHARED_TAGS, "balances", "erc-20", "spl", "base", "ethereum", "solana", "portfolio"],
    discovery: {
      input: { address: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0", network: "base" },
      inputSchema: {
        properties: {
          address: { type: "string", description: "Wallet address - EVM 0x… or Solana base58, matching the network" },
          network: { type: "string", description: "base (default) | ethereum | base-sepolia | solana | solana-devnet" },
        },
        required: ["address"],
      },
      output: {
        example: {
          address: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0",
          network: "base",
          balances: [{ symbol: "USDC", name: "USD Coin", contract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", amount: "8.655", raw: "8655000", decimals: 6 }],
          count: 1,
        },
      },
    },
    handler: async (input) => {
      const address = String(input?.address || "").trim();
      const network = String(input?.network || "base").trim().toLowerCase();
      if (!BALANCE_NETWORKS.has(network)) throw bad(`"network" must be one of: ${[...BALANCE_NETWORKS].join(", ")}`);
      const isSolana = network.startsWith("solana");
      if (isSolana ? !SOL_ADDR_RE.test(address) : !EVM_ADDR_RE.test(address)) {
        throw bad(isSolana ? '"address" must be a Solana address (base58)' : '"address" must be an EVM address (0x + 40 hex chars)');
      }
      // Our own RPC reads (src/tools/wallet-balances-rpc.js), never an
      // indexed data API.
      const { balances, truncated } = await readWalletBalances(isSolana ? address : address.toLowerCase(), network);
      return { address, network, balances, count: balances.length, ...(truncated ? { truncated: true } : {}) };
    },
  },
  {
    route: "POST /api/testnet-fund",
    name: "Testnet faucet (try x402 free)",
    slug: "testnet-fund",
    category: "wallet",
    price: "$0.001",
    description:
      "Fund any address with testnet money from a testnet faucet: USDC (1) or ETH (0.0001) on Base Sepolia, USDC (1) or SOL on Solana devnet, everything an agent needs to rehearse the complete x402 payment loop safely before moving real money. A tenth of a cent buys a full testnet dollar. Limits: 2 drips per address per day; the faucet enforces its own rolling caps on top.",
    tags: [...SHARED_TAGS, "faucet", "testnet", "base-sepolia", "solana-devnet", "getting-started"],
    discovery: {
      bodyType: "json",
      input: { address: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0", token: "usdc" },
      inputSchema: {
        properties: {
          address: { type: "string", description: "Address to fund - EVM 0x… or Solana base58, matching the network" },
          network: { type: "string", description: "base-sepolia (default) | solana-devnet" },
          token: { type: "string", description: "usdc (default, 1 USDC) | eth (0.0001, base-sepolia) | sol (solana-devnet)" },
        },
        required: ["address"],
      },
      output: {
        example: { funded: true, network: "base-sepolia", token: "usdc", transactionHash: "0xabc123…", explorer: "https://sepolia.basescan.org/tx/0xabc123…" },
      },
    },
    handler: async (input) => {
      const network = String(input?.network || "base-sepolia").trim().toLowerCase();
      if (!FAUCET_NETWORKS.has(network)) throw bad(`"network" must be one of: ${[...FAUCET_NETWORKS].join(", ")}`);
      const isSolana = network === "solana-devnet";
      const address = String(input?.address || "").trim();
      if (isSolana ? !SOL_ADDR_RE.test(address) : !EVM_ADDR_RE.test(address)) {
        throw bad(isSolana ? '"address" must be a Solana address (base58)' : '"address" must be an EVM address (0x + 40 hex chars)');
      }
      const token = String(input?.token || "usdc").trim().toLowerCase();
      if (!FAUCET_TOKENS[network].has(token)) throw bad(`"token" must be one of: ${[...FAUCET_TOKENS[network]].join(", ")} on ${network}`);
      const gate = faucetGate(isSolana ? address : address.toLowerCase());
      // Both faucet caps run over the last 24 hours.
      if (!gate.ok) throw Object.assign(bad(gate.reason, 429), { retryAfter: 86400 }, gate.callerLimit ? { callerLimit: true } : {});
      let res;
      try {
        res = isSolana
          ? await cdpFetch("POST", "/platform/v2/solana/faucet", { address, token })
          : await cdpFetch("POST", "/platform/v2/evm/faucet", { address, network, token });
      } catch (e) {
        // A read that ended without an answer (its deadline, or a transport
        // failure after the request may have left) may still have dripped:
        // keep the slot. Any failure with an answer did not.
        if (!isUpstreamFailure(e)) gate.release();
        throw e;
      }
      const tx = res?.transactionHash || res?.transactionSignature || null;
      if (!tx) {
        gate.release();
        throw bad(`The faucet did not return a transaction - retry shortly.${notChargedHere()}`, 502);
      }
      return {
        funded: true,
        network,
        token,
        transactionHash: tx,
        explorer: tx ? (isSolana ? `https://solscan.io/tx/${tx}?cluster=devnet` : `https://sepolia.basescan.org/tx/${tx}`) : null,
        note: isSolana
          ? "Devnet funds on Solana. Point your x402 SVM client at a solana-devnet seller (or run the open-source Agent402 server locally with a devnet config) to rehearse the payment loop."
          : "Testnet funds on Base Sepolia. Point your x402 client at a base-sepolia seller (or run the open-source Agent402 server locally with NETWORK=base-sepolia) to rehearse the full payment loop.",
      };
    },
  },
  {
    route: "POST /api/onramp-link",
    name: "Onramp link (fund a wallet)",
    slug: "onramp-link",
    // Mints an Onramp session on this server's key: answered to no page on
    // another site, on any surface (src/own-origin-only.js).
    ownOriginOnly: true,
    category: "wallet",
    price: "$0.001",
    description:
      "Generate a single-use link to the onramp provider's own page where a person buys USDC for any wallet, to fund an agent's wallet. Payment methods vary by country, the provider may ask the buyer to sign in, and it charges its own fees. Returns the ready-to-open URL, and a fee-inclusive quote when the provider gives one. Networks: base, ethereum, polygon, arbitrum, optimism, solana.",
    tags: [...SHARED_TAGS, "onramp", "fiat", "usdc", "fund-wallet", "buy-usdc"],
    discovery: {
      bodyType: "json",
      input: { address: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0", network: "base", amount: "10" },
      inputSchema: {
        properties: {
          address: { type: "string", maxLength: 64, description: "Destination wallet address (EVM 0x… or Solana base58, matching the network)" },
          network: { type: "string", description: "base (default) | ethereum | polygon | arbitrum | optimism | solana" },
          asset: { type: "string", description: "Ticker to purchase (default USDC)" },
          amount: { type: "string", description: "Crypto amount the wallet should receive (default 10)" },
          country: { type: "string", description: "Buyer's ISO 3166-1 country code (default US)" },
          subdivision: { type: "string", description: "US state code (e.g. NY) - required for US buyers by some payment methods" },
          redirectUrl: { type: "string", description: "Optional URL to send the buyer to after checkout" },
        },
        required: ["address"],
      },
      output: {
        example: {
          onrampUrl: "https://pay.coinbase.com/…single-use…",
          singleUse: true,
          note: "Open the URL in a browser to complete the purchase - it is single-use and expires after first visit.",
        },
        // `quote` ({paymentTotal, paymentSubtotal, paymentCurrency, purchaseAmount,
        // purchaseCurrency, destinationNetwork, exchangeRate}) rides alongside
        // WHEN Coinbase returns one. It is deliberately not in the example: it
        // is not always there, and an example is read as a promise.
      },
    },
    handler: async (input) => {
      const address = String(input?.address || "").trim();
      if (!address || address.length < 26 || address.length > 64) throw bad('"address" must be a wallet address on the chosen network');
      const network = String(input?.network || "base").trim().toLowerCase();
      if (!ONRAMP_NETWORKS.has(network)) throw bad(`"network" must be one of: ${[...ONRAMP_NETWORKS].join(", ")}`);
      if (network !== "solana" && !EVM_ADDR_RE.test(address)) throw bad(`"address" must be an EVM address (0x + 40 hex) for network ${network}`);
      const asset = String(input?.asset || "USDC").trim().toUpperCase().slice(0, 12);
      const amount = String(input?.amount || "10").trim();
      if (!/^\d{1,7}(\.\d{1,6})?$/.test(amount)) throw bad('"amount" must be a positive decimal string (e.g. "10")');
      const country = String(input?.country || "US").trim().toUpperCase().slice(0, 2);
      const body = {
        purchaseCurrency: asset,
        destinationNetwork: network,
        destinationAddress: address,
        purchaseAmount: amount,
        country,
      };
      if (input?.subdivision) body.subdivision = String(input.subdivision).trim().toUpperCase().slice(0, 2);
      if (input?.redirectUrl) {
        const r = String(input.redirectUrl).trim();
        if (!/^https:\/\/[^\s]{1,300}$/.test(r)) throw bad('"redirectUrl" must be an https URL');
        body.redirectUrl = r;
      }
      const res = await cdpFetch("POST", "/platform/v2/onramp/sessions", body);
      const url = res?.session?.onrampUrl || null;
      if (!url) throw bad("CDP did not return an onramp URL", 502);
      return {
        onrampUrl: url,
        singleUse: true,
        ...(res?.quote ? { quote: {
          paymentTotal: res.quote.paymentTotal,
          paymentSubtotal: res.quote.paymentSubtotal,
          paymentCurrency: res.quote.paymentCurrency,
          purchaseAmount: res.quote.purchaseAmount,
          purchaseCurrency: res.quote.purchaseCurrency,
          destinationNetwork: res.quote.destinationNetwork,
          exchangeRate: res.quote.exchangeRate,
        } } : {}),
        note: "Open the URL in a browser to complete the purchase - it is single-use and expires after first visit.",
      };
    },
  },
  {
    route: "POST /api/onchain-sql",
    name: "Onchain SQL (query Base with SQL)",
    slug: "onchain-sql",
    category: "wallet",
    price: "$0.030",
    description:
      `Run read-only SQL against indexed, DECODED blockchain data: base.events (decoded logs with parameters), base.transactions, base.blocks, base.decoded_user_operations, base.transaction_attributions (builder codes), plus solana.instructions (filter it by block_time). ClickHouse-dialect SELECTs, server-side grammar validation, up to 1,000 rows per call (a larger result is cut at 1,000 and says so). ${SQL_V1_TEXT} ${SQL_WINDOW_SENTENCE} ${SQL_WALK_CHARGE} Ask Base anything (token flows, event analytics, gas studies) in one call, no indexer to run.`,
    pageSummary:
      `Run read-only SQL against indexed, decoded Base and Solana data: base.events, base.transactions, base.blocks, base.decoded_user_operations, base.transaction_attributions and solana.instructions (filter by block_time). ClickHouse-dialect SELECTs, up to 1,000 rows per call (a larger result is cut and says so). A solana.instructions row select spanning more than a day is read one UTC day at a time, at most ${SQL_WINDOW_MAX_QUERIES} queries per call (${SQL_WINDOW_MAX_QUERIES - 1} days); windowed.stoppedBy names the next range. ${SQL_WALK_CHARGE_SHORT}`,
    tags: [...SHARED_TAGS, "sql", "analytics", "onchain-data", "base", "events", "clickhouse", "data-science", "solana", "instructions"],
    discovery: {
      bodyType: "json",
      input: { sql: "SELECT COUNT(*) AS txs FROM base.transactions WHERE block_number > 0 LIMIT 1" },
      inputSchema: {
        properties: {
          sql: { type: "string", maxLength: 60000, description: `Read-only SELECT (ClickHouse dialect, max ${SQL_MAX_CHARS.toLocaleString("en-US")} chars). Tables: base.events, base.transactions, base.blocks, base.encoded_logs, base.decoded_user_operations, base.transaction_attributions, base_sepolia.*, solana.instructions (a query that filters, groups or aggregates it needs a block_time range; a day answers in seconds, and a longer range may read past the query service's 100 GB per-query limit). Returns up to 1,000 rows; a larger result is cut and marked truncated. ${SQL_WINDOW_SENTENCE} windowed names the days read; a walk that ends early is served partial and marked so. ${SQL_WALK_CHARGE} A result the query service cannot send is served in part and says so: rows over its ${Math.round(SQL_ROW_LIMIT_BYTES / 1024)} KB per-row limit are omitted and counted (recovered "row-size", rowsOmitted, omittedReason, rowLimitBytes, maxRowBytes, note), and a result too large as a whole is re-run with LIMIT ${SQL_RECOVER_ROWS} (recovered "result-size", rowBytes, a note with the LIMIT that fits).` },
          cacheSeconds: { type: "number", description: "Accept cached results up to this old (max 900). Cheaper + faster for repeated analytics." },
        },
        required: ["sql"],
      },
      output: {
        example: { rows: [{ txs: "123456" }], rowCount: 1, maxRows: 1000, returned: 1, matched: 1, complete: true, truncated: false },
      },
    },
    // The checks every query passes before one is sent, run before payment
    // too (src/handler-input.js preValidateInput) and on each batch input.
    validateInput: (input) => { sqlCallInput(input); },
    handler: countedSqlCall(sqlRun(SQL_ROUTE)),
  },
  {
    route: "POST /api/onchain-sql-lean",
    name: "Onchain SQL, lean (one query, 100 rows)",
    slug: "onchain-sql-lean",
    category: "wallet",
    price: SQL_LEAN_PRICE,
    description:
      `The lean tier of onchain-sql for queries that run all day: the same read-only SQL over indexed, decoded Base and Solana data (base.events, base.transactions, base.blocks, base.decoded_user_operations, base.transaction_attributions, solana.instructions filtered by block_time), held to one query sent to the query service and up to ${SQL_LEAN_MAX_ROWS} rows per call (a larger result is cut at ${SQL_LEAN_MAX_ROWS} and says so). No recovery runs and no day windows: a query that would need one is answered 422 with what to change. ${SQL_V1_LEAN_TEXT} For larger results or long solana.instructions ranges, use onchain-sql.`,
    tags: [...SHARED_TAGS, "sql", "analytics", "onchain-data", "base", "solana", "clickhouse", "lean"],
    discovery: {
      bodyType: "json",
      input: { sql: "SELECT COUNT(*) AS txs FROM base.transactions WHERE block_number > 0 LIMIT 1" },
      inputSchema: {
        properties: {
          sql: { type: "string", maxLength: 60000, description: `Read-only SELECT (ClickHouse dialect, max ${SQL_MAX_CHARS.toLocaleString("en-US")} chars), the same tables and rules as onchain-sql (fetch onchain-sql-schema once). Returns up to ${SQL_LEAN_MAX_ROWS} rows; a larger result is cut and marked truncated. One query is sent: a result the service cannot send, or a range past its time window, is answered 422 with what to change.` },
          cacheSeconds: { type: "number", description: "Accept cached results up to this old (max 900)." },
        },
        required: ["sql"],
      },
      output: {
        example: { rows: [{ txs: "123456" }], rowCount: 1, maxRows: SQL_LEAN_MAX_ROWS, returned: 1, matched: 1, complete: true, truncated: false },
      },
    },
    // The checks every query passes before one is sent, run before payment
    // too (src/handler-input.js preValidateInput) and on each batch input.
    validateInput: (input) => { sqlCallInput(input); },
    handler: countedSqlCall(sqlLeanRun(), { histogram: false }),
  },
  {
    route: "POST /api/onchain-sql-v2",
    name: "Onchain SQL v2 (integer columns as numbers)",
    slug: "onchain-sql-v2",
    category: "wallet",
    price: "$0.030",
    description:
      `Version 2 of onchain-sql: the same read-only SQL over indexed, decoded Base and Solana data, with integer columns given as JSON numbers. ${SQL_V2_NUMBERS} ${SQL_V2_TYPE_READ} ${SQL_V2_BUDGET_EXCEPTION} Tables: base.events, base.transactions, base.blocks, base.decoded_user_operations, base.transaction_attributions and solana.instructions (filter it by block_time). ClickHouse-dialect SELECTs, up to 1,000 rows per call (a larger result is cut at 1,000 and says so). ${SQL_WINDOW_SENTENCE} ${SQL_WALK_CHARGE}`,
    pageSummary:
      `Version 2 of onchain-sql: the same read-only SQL over decoded Base and Solana data, with integer columns such as counts given as JSON numbers. A column holding a value too large for an exact JSON number comes back as exact text in every row and is named in integersAsText; text columns such as value stay text. Up to 1,000 rows per call; a long solana.instructions row select is read a day at a time. ${SQL_WALK_CHARGE_SHORT}`,
    tags: [...SHARED_TAGS, "sql", "analytics", "onchain-data", "base", "events", "clickhouse", "data-science", "solana", "instructions", "v2"],
    discovery: {
      bodyType: "json",
      input: { sql: "SELECT COUNT(*) AS txs FROM base.transactions WHERE block_number > 0 LIMIT 1" },
      inputSchema: {
        properties: {
          sql: { type: "string", maxLength: 60000, description: `Read-only SELECT (ClickHouse dialect, max ${SQL_MAX_CHARS.toLocaleString("en-US")} chars), the same tables and rules as onchain-sql (fetch onchain-sql-schema once). Returns up to 1,000 rows; a larger result is cut and marked truncated. Integer columns come back as JSON numbers (integerColumns names them); a column holding a value past 2^53-1 comes back as exact text in every row (integersAsText names it).` },
          cacheSeconds: { type: "number", description: "Accept cached results up to this old (max 900). Cheaper + faster for repeated analytics." },
        },
        required: ["sql"],
      },
      output: {
        example: { rows: [{ txs: 123456 }], rowCount: 1, maxRows: 1000, returned: 1, matched: 1, complete: true, truncated: false, integerColumns: ["txs"], integersAsText: [], columnTypesRead: true },
      },
    },
    // The checks every query passes before one is sent, run before payment
    // too (src/handler-input.js preValidateInput) and on each batch input.
    validateInput: (input) => { sqlCallInput(input); },
    handler: countedSqlCall(numberedSqlRun(sqlRun(SQL_ROUTE_V2))),
  },
  {
    route: "POST /api/onchain-sql-lean-v2",
    name: "Onchain SQL lean v2 (integer columns as numbers)",
    slug: "onchain-sql-lean-v2",
    category: "wallet",
    price: SQL_LEAN_V2_PRICE,
    description:
      `Version 2 of onchain-sql-lean: the query sent once to the query service and up to ${SQL_LEAN_MAX_ROWS} rows per call, with integer columns given as JSON numbers. ${SQL_V2_NUMBERS} ${SQL_V2_TYPE_READ} The same read-only SQL over indexed, decoded Base and Solana data (base.events, base.transactions, base.blocks, base.decoded_user_operations, base.transaction_attributions, solana.instructions filtered by block_time); a larger result is cut at ${SQL_LEAN_MAX_ROWS} and says so. No recovery runs and no day windows: a query that would need one is answered 422 with what to change. For larger results or long solana.instructions ranges, use onchain-sql-v2.`,
    tags: [...SHARED_TAGS, "sql", "analytics", "onchain-data", "base", "solana", "clickhouse", "lean", "v2"],
    discovery: {
      bodyType: "json",
      input: { sql: "SELECT COUNT(*) AS txs FROM base.transactions WHERE block_number > 0 LIMIT 1" },
      inputSchema: {
        properties: {
          sql: { type: "string", maxLength: 60000, description: `Read-only SELECT (ClickHouse dialect, max ${SQL_MAX_CHARS.toLocaleString("en-US")} chars), the same tables and rules as onchain-sql (fetch onchain-sql-schema once). Returns up to ${SQL_LEAN_MAX_ROWS} rows; a larger result is cut and marked truncated. The query is sent once, with no recovery run. Integer columns come back as JSON numbers (integerColumns names them); a column holding a value past 2^53-1 comes back as exact text in every row (integersAsText names it).` },
          cacheSeconds: { type: "number", description: "Accept cached results up to this old (max 900)." },
        },
        required: ["sql"],
      },
      output: {
        example: { rows: [{ txs: 123456 }], rowCount: 1, maxRows: SQL_LEAN_MAX_ROWS, returned: 1, matched: 1, complete: true, truncated: false, integerColumns: ["txs"], integersAsText: [], columnTypesRead: true },
      },
    },
    // The checks every query passes before one is sent, run before payment
    // too (src/handler-input.js preValidateInput) and on each batch input.
    validateInput: (input) => { sqlCallInput(input); },
    handler: countedSqlCall(numberedSqlRun(sqlLeanRun(LEAN_V2), { typeReads: SQL_LEAN_V2_TYPE_READS }), { histogram: false }),
  },
  {
    route: "GET /api/onchain-sql-schema",
    name: "Onchain SQL schema",
    slug: "onchain-sql-schema",
    category: "wallet",
    price: "$0.002",
    description:
      "The table + column schema for the onchain-sql tool: every queryable table (base.events, base.transactions, base.blocks, base.decoded_user_operations, base.transaction_attributions, solana.instructions, …) with its columns and types, as this service maintains it (updated names the date it was last checked). Fetch once, then write SQL with confidence.",
    tags: [...SHARED_TAGS, "sql", "schema", "onchain-data", "reference"],
    discovery: {
      input: {},
      inputSchema: { properties: {}, required: [] },
      output: { example: { schema: { tables: [{ name: "base.events", columns: [{ name: "log_id", type: "String" }, { name: "block_number", type: "UInt64" }] }] }, tableCount: 8, updated: SCHEMA_UPDATED, note: SCHEMA_NOTE } },
    },
    // Served from the schema kept in src/tools/onchain-sql-schema.js: no
    // upstream read.
    handler: async () => ({ schema: ONCHAIN_SQL_SCHEMA, tableCount: ONCHAIN_SQL_SCHEMA.tables.length, updated: SCHEMA_UPDATED, note: SCHEMA_NOTE }),
  },
];

// Every handler runs under one budget (src/upstream-deadline.js).
underBudgetAll(CDP_TOOLS, PAYMENT_WINDOW_BUDGET_MS);

/** One of this server's own reads through the onchain-sql handler: the same
 *  query handling and send pacing, outside the buyers' in-flight cap. */
export function ownSqlQuery(input) {
  return CDP_TOOLS.find((t) => t.slug === "onchain-sql").handler(input, undefined, OWN_READ);
}
