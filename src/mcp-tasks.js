// mcp-tasks - the MCP Tasks extension (`io.modelcontextprotocol/tasks`) on the
// hosted connector, so the long-running report products are sellable over /mcp.
//
// WHY: /mcp is stateless (a fresh Server+transport per POST) with a 30s
// per-request deadline, and clients/intermediaries time out well before a
// research/dossier/ticker-pack run finishes (30s to 4 min). A blocking
// tools/call cannot hold that open, so the highest-value things we sell were
// effectively unsellable on the connector. Tasks replace the blocking wait with
// a durable handle the client polls.
//
// WIRE (verified against the AUTHORITATIVE source, not the SDK - see below):
//   spec: https://modelcontextprotocol.io/specification/2026-07-28/basic/utilities/tasks
//   schema: modelcontextprotocol/ext-tasks @ schema/draft/schema.ts
//   - extension id `io.modelcontextprotocol/tasks`; the client declares it
//     PER REQUEST in `params._meta["io.modelcontextprotocol/clientCapabilities"]
//     .extensions`, and the server MUST NOT return a task to a client that did
//     not declare it on that request;
//   - the server is the SOLE decider, per request. There is no client-side
//     "please make this a task" flag;
//   - CreateTaskResult is FLAT (`Result & Task`) with the discriminator
//     `resultType: "task"` - NOT nested under a `task` key;
//   - tasks/get returns a DetailedTask, flat, `resultType: "complete"`, with
//     `result` on completed and `error` on failed;
//   - tasks/update and tasks/cancel acknowledge with `{resultType:"complete"}`;
//   - durations are `ttlMs` / `pollIntervalMs` (millisecond-suffixed).
//
// The MCP SDK's own task helpers implement the EARLIER
// 2025-11-25 CORE tasks shape instead (`tasks/result` + `tasks/list`, nested
// `task`, `ttl`/`pollInterval`, per-request `params.task` opt-in). Those wires
// are mutually incompatible, so this module implements the 2026-07-28 extension
// by hand rather than bending the SDK's experimental helpers into a shape they
// do not speak. We own the Express route, so the shapes below are exactly what
// goes on the wire.
//
// PAYMENT (the part that must be right): settlement stays where it already is -
// on the paid loopback request, AFTER the handler, only on a <400. Creating a
// task does NOT settle anything. The loopback request simply outlives the MCP
// HTTP response that returned the handle. So a task that fails or dies with the
// process produced a non-200 (or no response at all) on the paid request, which
// CANCELS settlement: the buyer is not charged. A CANCELLED task only stops the
// connector waiting; the paid request may still settle, and a charge that never
// reached the buyer is recorded as owed (src/hangup-settlement.js). Nothing here can
// charge for nothing. The one residual case - a 200 that settled but whose
// result we then cannot retain - records a debt in the refund ledger, and only
// on the positive proof the ledger demands (`receiptProvesCharge`).
//
// DURABILITY: one atomic file per task under /data (tmp+rename), the same
// discipline as human-checkout.js. The RECORD survives a redeploy; the in-process
// RUN does not. A restart therefore resolves every orphaned task to a truthful
// terminal `failed` rather than leaving a handle that polls forever - and since
// the run died before delivering a 200, no payment was taken.
//
// STATE DATABASE: with STATE_DATABASE_URL set (src/state-db.js) the records
// live in the `records` table instead, one row per task under the collection
// named after the store directory ("mcp-tasks", "async-jobs"), and the
// directory is imported once at the first boot. Two containers then overlap
// during a deploy, so "a record owned by another boot" no longer means "its
// run died": each live store holds a renewed lease named after its boot id,
// and a working record is an orphan only when its owner's lease is gone. The
// sweep repeats on a timer for that reason (the old container dies after the
// new one booted). In that mode create/get/complete/fail/cancel/settle/sweep
// return promises (documented at each); atCapacity and activeCount stay
// synchronous and count this process's own live runs.
import { dataRoot } from "./data-root.js";
import { PUSH_EXCEPTION } from "./tempo-push-debts.js";
import { NOT_CHARGED } from "./not-charged.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { randomBytes } from "node:crypto";
import { unlinkSync, readdirSync, statSync } from "node:fs";
import { ensurePrivateDir, privateReadFile, privateWriteAtomic } from "./private-file.js";
import { basename, join, resolve, sep } from "node:path";
import { stateDbEnabled, stateDbSchema, stateQuery, records, leases, importOnce, trackStoreReady, largeRowTimeoutMs, isStatementTimeout } from "./state-db.js";
import { cleanPgText } from "./pg-text.js";
import { jsonWork, JSON_WORK_MIN_BYTES } from "./json-work.js";
import { retryingLoad } from "./store-retry.js";
import { positiveNum as num } from "./env-num.js";
import { taskRunMs } from "./run-limits.js";
import { noticeFinished, noticeForget } from "./job-notify.js";
import { jobResultCeilingBytes, JOB_ANSWER_MAX_BYTES, JOB_RECORD_ENVELOPE_BYTES, producedNoun } from "./job-result-ceiling.js";
import { refundStatusUrlOf } from "./payment-reject.js";
import { JsonTextOf, jsonBytesOf } from "./job-read-budget.js";
import { maxOf } from "./spread-safe.js";

/** The error of a finished run whose result the store could not keep. */
export const UNRETAINED = "Result could not be retained.";
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const CLIENT_CAPABILITIES_META = "io.modelcontextprotocol/clientCapabilities";

// JSON-RPC error codes the extension pins (ext-tasks "Error Handling").
export const TASK_INVALID_PARAMS = -32602;      // unknown/expired taskId
export const TASK_INTERNAL_ERROR = -32603;
export const TASK_MISSING_CAPABILITY = -32021;  // client did not declare the extension

const TASK_METHODS = new Set(["tasks/get", "tasks/update", "tasks/cancel"]);
export const isTaskMethod = (m) => TASK_METHODS.has(String(m || ""));

// A task id is a bearer capability: this connector is authless, so there is no
// authorization context to bind a task to. The spec's explicit instruction for
// that case is high-entropy ids plus a short TTL (and NOT offering task
// listing - the 2026-07-28 extension has no tasks/list, so there is nothing to
// leak by enumeration). 24 random bytes, same posture as /r/:sessionId.
const TASK_ID_BYTES = 24;
const TASK_ID_RE = /^[0-9a-f]{48}$/;
export const newTaskId = () => randomBytes(TASK_ID_BYTES).toString("hex");

// This process's identity. A task record claimed by a DIFFERENT boot is one
// whose run died with that process - pid alone can be recycled across restarts.
const BOOT_ID = randomBytes(8).toString("hex");

// The directory the file-backed stores live under: AGENT402_TASK_DATA_DIR when
// set, else the volume (/data), else /tmp. A file store's boot sweep resolves
// every working record another boot owns as failed (its run died with that
// process), so two live processes must never share one: each container has its
// own /tmp, and a local process that runs beside others (a test server) sets
// its own directory here. The state-database backend is unaffected: it keys
// orphans on renewed boot leases, not on the directory.
const DATA_ROOT = () => {
  const own = String(process.env.AGENT402_TASK_DATA_DIR || "").trim();
  if (own) return own;
  return dataRoot();
};
const DEFAULT_DIR = () => join(DATA_ROOT(), "mcp-tasks");
/** A sibling store directory on the same volume (the HTTP async jobs use "async-jobs"). */
export const taskDataDir = (name) => join(DATA_ROOT(), name);


/** Rollout switch. On by default; `AGENT402_MCP_TASKS=off` disarms the whole
 *  extension without a code change (capability is not advertised, task methods
 *  stop being handled, and every composite falls back to a blocking call). */
export function mcpTasksEnabled() {
  return String(process.env.AGENT402_MCP_TASKS || "").trim().toLowerCase() !== "off";
}

/** True when THIS request declared the tasks extension. The spec forbids
 *  returning a CreateTaskResult to a client that did not, so this is checked
 *  per request and never remembered. */
export function clientDeclaresTasks(params) {
  const ext = params?._meta?.[CLIENT_CAPABILITIES_META]?.extensions;
  return Boolean(ext && typeof ext === "object" && Object.hasOwn(ext, TASKS_EXTENSION));
}

/** The public Task fields, in the spec's shape. Internal bookkeeping (owner,
 *  slug, receipt, ...) never crosses the wire. */
function publicTask(rec) {
  const t = {
    taskId: rec.taskId,
    status: rec.status,
    createdAt: rec.createdAt,
    lastUpdatedAt: rec.lastUpdatedAt,
    ttlMs: rec.ttlMs ?? null,
  };
  if (rec.statusMessage) t.statusMessage = String(rec.statusMessage);
  if (rec.pollIntervalMs) t.pollIntervalMs = rec.pollIntervalMs;
  return t;
}

/** CreateTaskResult: `Result & Task` FLAT plus `resultType: "task"`. Returned in
 *  lieu of a CallToolResult. */
export function createTaskResult(rec) {
  return { resultType: "task", ...publicTask(rec) };
}

/** The field a stored text block carries in place of its text: the path, in
 *  the result's structuredContent, of the value the text is the pretty JSON
 *  of ("" for structuredContent itself, "result" for its `result`). A tool
 *  result's text block repeats its structuredContent, so a record keeps the
 *  value once and the text is made from it when the result is read
 *  (storedResultView). Never on the wire. */
export const STORED_TEXT_OF = "org.agent402/textOf";

/** A tool result as it is stored: a text block that is the pretty JSON of
 *  structuredContent (or of its `result`) keeps only the path, beside an
 *  empty `text`. The empty text keeps the block a valid text block for a
 *  build that does not know the marker (the previous build in a deploy's
 *  overlap, or a rollback, reading the shared task store): its MCP SDK
 *  refuses a text block with no `text`, and it serves this one with its
 *  structuredContent, which holds the answer whole
 *  (scripts/test-mcp-tasks.js reads one with main's module). */
export function storedJsonResult({ content, structuredContent, ...rest }, path) {
  return { ...rest, content: [{ type: "text", text: "", [STORED_TEXT_OF]: path }, ...content.slice(1)], structuredContent };
}

/** A stored result as a caller reads it: each stored text block is the text
 *  again (a JsonTextOf, written from the value when the answer is sent;
 *  src/job-read-budget.js). Any other result is answered as it is. */
export function storedResultView(result) {
  if (!result || typeof result !== "object" || !Array.isArray(result.content)) return result;
  if (!result.content.some((b) => b && typeof b === "object" && Object.hasOwn(b, STORED_TEXT_OF))) return result;
  const sc = result.structuredContent;
  const content = result.content.map((b) => {
    if (!b || typeof b !== "object" || !Object.hasOwn(b, STORED_TEXT_OF)) return b;
    const path = b[STORED_TEXT_OF];
    const value = path === "" ? sc : path === "result" && sc && typeof sc === "object" ? sc.result : undefined;
    const { [STORED_TEXT_OF]: _drop, ...block } = b;
    return { ...block, text: new JsonTextOf(value) };
  });
  return { ...result, content };
}

/** GetTaskResult: the DetailedTask variant for the current status, FLAT, plus
 *  `resultType: "complete"`. `result` on completed, `error` on failed. */
export function detailedTask(rec) {
  const out = { resultType: "complete", ...publicTask(rec) };
  if (rec.status === "completed") out.result = storedResultView(rec.result ?? {});
  if (rec.status === "failed") out.error = rec.error || { code: TASK_INTERNAL_ERROR, message: "Task failed." };
  // input_required would carry `inputRequests` here. This connector never
  // elicits (it is stateless and authless), so a task never enters that state.
  return out;
}

// A run's end that says in our own words that nothing was charged: a failed
// job's message (src/async-jobs.js failedRunSummary, src/credits-jobs.js), or
// the connector's error result for a route's own refusal (src/mcp-http.js).
const NOTHING_TAKEN_RE = /^Agent402 \([^)]{1,100}\) HTTP \d{3} - not charged: /;
const saysNothingTaken = (status, result, message) => (status === "failed"
  ? String(message || "").includes(NOT_CHARGED)
  : status === "completed" && result?.isError === true && NOTHING_TAKEN_RE.test(String(result.content?.[0]?.text || "").slice(0, 200)));

/** The ack shape shared by tasks/update and tasks/cancel. */
export const taskAck = () => ({ resultType: "complete" });

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
export const isTerminal = (s) => TERMINAL.has(String(s || ""));

function readJson(path) {
  try { return JSON.parse(privateReadFile(path)); } catch { return null; }
}

// AN INTERRUPTED RUN'S PAYMENT. A run that dies with its process almost
// always dies before its answer, and an answer that never came is never
// settled. But the paid loopback may settle its 200 and book the sale just
// before the process dies, before the task record is written: that buyer WAS
// charged. So the words an orphan is resolved with are read from the sales
// ledger (read only here), by the run's own key: each run names a random key
// (newRunKey) on its record and on its loopback, and the route books it on
// the sale it makes for that loopback (src/sale-path.js saleRunKeyOf), so a
// sale is the run's only when it carries the run's key, never because of its
// wallet, tool or time.
//   - a sale under the run's key: charged; the debt goes to onChargedFailure
//     on the sale's proof (its transaction and the payer the gate verified),
//     and the words name the transaction;
//   - none under the key, and no sale of the tool in the run's window that
//     names no run: not charged, in the words this always had;
//   - otherwise (a sale of the tool in the window that names no run, which a
//     path that books no key may have made for this run; a record made
//     before runs named a key, whose found sale cannot be tied to it; a
//     ledger that could not be read): neither claim is made and nothing is
//     booked.
// The ledger is read only once it has loaded (database mode: the first pull,
// then a pull of what other containers wrote), so an empty mirror is never
// read as "no sale"; until then the answer is ORPHAN_LEDGER_UNLOADED.
const RUN_KEY_RE = /^[0-9a-f]{32}$/;
/** A run's key: 16 random bytes of hex, internal (never on the wire). */
export const newRunKey = () => randomBytes(16).toString("hex");
export const isRunKey = (v) => typeof v === "string" && RUN_KEY_RE.test(v);
/** salesLedgerChargeOf's answer while the sales ledger has not loaded. */
export const ORPHAN_LEDGER_UNLOADED = "ledger-unloaded";
const LEDGER_WAIT_MS = 10_000;
const LEDGER_FRESH_MS = 5_000;
// One wait serves every orphan a sweep reads in a row (a sweep of many
// orphans waits once, not once per orphan).
let ledgerPull = null, ledgerPulledAt = 0;
async function loadedSalesLedger() {
  const ledger = await import("./sales-ledger.js");
  if (!ledgerPull || (ledgerPulledAt && Date.now() - ledgerPulledAt > LEDGER_FRESH_MS)) {
    ledgerPulledAt = 0;
    ledgerPull = (async () => {
      let timer = null;
      const wait = new Promise((r) => { timer = setTimeout(r, LEDGER_WAIT_MS); timer.unref?.(); });
      // The first load, then what other containers wrote since the last pull.
      try { await Promise.race([Promise.resolve(ledger.salesLedgerRefresh?.()).catch(() => 0), wait]); } finally { clearTimeout(timer); ledgerPulledAt = Date.now(); }
    })();
  }
  await ledgerPull;
  return ledger.salesLedgerLoaded?.() === false ? null : ledger;
}
/** The sale an interrupted run made, from the sales ledger: { tx, network,
 *  priceUsd, payer } when the run's key names exactly one, null when none
 *  could be the run's, undefined when that cannot be said, and
 *  ORPHAN_LEDGER_UNLOADED while the ledger has not loaded. `payer` is read
 *  only for a record with no key (one made before runs named a key): a sale
 *  found for it cannot be tied to it (undefined), none is null. */
export async function salesLedgerChargeOf({ slug, runKey = null, payer = null, sinceMs, untilMs } = {}) {
  if (typeof slug !== "string" || !slug) return undefined;
  const keyed = isRunKey(runKey);
  if (!keyed && (typeof payer !== "string" || !payer)) return undefined;
  try {
    const ledger = await loadedSalesLedger();
    if (!ledger) return ORPHAN_LEDGER_UNLOADED;
    if (!keyed) {
      const rows = ledger.payerSalesOfTool(payer, slug, { fromMs: sinceMs, toMs: untilMs, limit: 1 });
      if (!Array.isArray(rows)) return undefined;
      return rows.length ? undefined : null;
    }
    const own = ledger.salesOfRun(runKey, { limit: 2 });
    if (!Array.isArray(own)) return undefined;
    const mine = own.filter((x) => x?.slug === slug);
    if (mine.length > 1 || mine.length !== own.length) return undefined;
    const row = mine[0];
    if (row) {
      if (row.internal) return undefined; // our own wallet: no debt to book
      return { tx: typeof row.tx === "string" && row.tx ? row.tx : null, network: row.network || null, priceUsd: row.priceUsd, payer: row.payer || null };
    }
    // None under the key. A sale of the tool in the window that names no run
    // was made on a path that books no key (or for another call): it could
    // be this run's, so neither claim.
    const LIMIT = 20;
    const near = ledger.toolSalesInWindow(slug, { fromMs: sinceMs, toMs: untilMs, limit: LIMIT });
    if (!Array.isArray(near) || near.length >= LIMIT) return undefined;
    return near.some((x) => !x?.runKey) ? undefined : null;
  } catch { return undefined; }
}
// How far before its record a run's sale may be booked (the connector starts
// its loopback before the record is written; a run that answers inside the
// gate window gets no record at all), and how long after its run bound.
const ORPHAN_SALE_LEAD_MS = 1_000;
const ORPHAN_SALE_TAIL_MS = 60_000;

/**
 * Durable task store + lifecycle.
 *
 * @param {object} [opts]
 * @param {string} [opts.dir]                 store directory (tests override)
 * @param {()=>number} [opts.now]
 * @param {(s:string)=>void} [opts.log]
 * @param {(info:object)=>void} [opts.onChargedFailure]  called ONLY with positive
 *        proof of a settled charge we could not deliver; wired to the refund ledger.
 * @param {(q:{slug:string,runKey:string|null,payer:string|null,sinceMs:number,untilMs:number})=>any} [opts.chargeOf]
 *        the sale behind an interrupted run (default: the sales ledger, read
 *        only; salesLedgerChargeOf above). Sync or a promise.
 * @param {string} [opts.bootId]  this process's identity. Defaults to the
 *        module-level BOOT_ID (one value per process, which is what makes "a
 *        record claimed by another boot" mean "its run died"). Overridable so a
 *        test can simulate a restart without forking a process.
 * @param {boolean} [opts.freeMode]  this process serves with payments off
 *        (FREE_MODE). Stamped on each record it creates; a store that is not
 *        free mode answers such a record as unknown, so a result a FREE_MODE
 *        sibling produced unpaid in a shared directory or database is never
 *        served by a paid instance.
 */
/** The shipped retention of a task or async-job record and the largest result
 *  one keeps (the env overrides below move the server, and /privacy and
 *  /terms print what the server runs with: taskRetentionPublic()). */
export const TASK_TTL_DEFAULT_MS = 60 * 60_000;                 // 1h
export const TASK_MAX_RESULT_DEFAULT_BYTES = 8 * 1024 * 1024;
/** How many result sizes a store remembers for its read budget (the oldest go first: unknown again). */
const RESULT_SIZE_HINTS_MAX = 20_000;
export function taskRetentionPublic() {
  const ttlMs = num(process.env.AGENT402_MCP_TASK_TTL_MS, TASK_TTL_DEFAULT_MS);
  const maxBytes = num(process.env.AGENT402_MCP_TASK_MAX_RESULT_BYTES, TASK_MAX_RESULT_DEFAULT_BYTES);
  const minutes = Math.round(ttlMs / 60_000);
  const keptFor = minutes % 60 === 0 ? `${minutes / 60} hour${minutes === 60 ? "" : "s"}` : `${minutes} minutes`;
  // A route that answers a video or an image inline keeps up to its own
  // worst case (src/job-result-ceiling.js).
  const mediaMaxBytes = Math.max(maxBytes, maxOf(Object.values(JOB_ANSWER_MAX_BYTES).map((b) => b + JOB_RECORD_ENVELOPE_BYTES)));
  const mb = (b) => `${Math.round(b / (1024 * 1024))} MB`;
  return { ttlMs, maxBytes, keptFor, maxSize: mb(maxBytes), mediaMaxBytes, mediaMaxSize: mb(mediaMaxBytes) };
}
// What a record taken down early no longer holds.
const REMOVED_FIELDS = ["result", "error", "statusMessage", "payment"];
// A file record's state file (createFileTaskStore readMeta), and its format.
const META_SUFFIX = ".meta";
const META_VERSION = 1;
export function createTaskStore({ dir, now = () => Date.now(), log = console.log, onChargedFailure = null, chargeOf = salesLedgerChargeOf, bootId = BOOT_ID, limits = {}, label = "mcp-tasks", freeMode = process.env.FREE_MODE === "true", resultCeilingOf = jobResultCeilingBytes, origin = "" } = {}) {
  const root = dir || DEFAULT_DIR();
  try { ensurePrivateDir(root); } catch { /* writes fail loudly below */ }

  // Bounds. TTL is deliberately short: with no auth context the id IS the
  // credential, so the exposure window is part of the security posture.
  const TTL_MS = num(limits.ttlMs ?? process.env.AGENT402_MCP_TASK_TTL_MS, TASK_TTL_DEFAULT_MS);
  const POLL_MS = num(limits.pollMs ?? process.env.AGENT402_MCP_TASK_POLL_MS, 5_000);
  const RUN_TIMEOUT_MS = taskRunMs(limits.runMs);   // > the 4 min worst case (src/run-limits.js)
  const MAX_ACTIVE = num(limits.maxActive ?? process.env.AGENT402_MCP_TASK_MAX_ACTIVE, 64);
  const MAX_RESULT_BYTES = num(limits.maxResultBytes ?? process.env.AGENT402_MCP_TASK_MAX_RESULT_BYTES, TASK_MAX_RESULT_DEFAULT_BYTES);
  // How long an orphan stays working while the sales ledger has not loaded
  // (database mode), before it is worded with neither claim.
  const ORPHAN_LEDGER_WAIT_MS = num(limits.ledgerWaitMs, 5 * 60_000);

  const runs = new Map(); // taskId -> AbortController for the live loopback
  // taskId -> the bytes of the result its record holds, as far as this
  // process knows: a record it created (none yet) or settled, or one a sweep
  // read (its stored resultBytes). What a read of it reserves from the read
  // budget before it reads the record (src/job-read-budget.js). Bounded;
  // resultBytesHint answers null for a record it does not know (a restart's
  // older record, a run on another process, one pushed out), and that read
  // takes a provisional hold of the largest record (largestResultBytes).
  const resultSizes = new Map();
  const noteResultSize = (id, bytes) => {
    const n = Number(bytes);
    if (typeof id !== "string" || !id || !Number.isFinite(n) || n < 0) return;
    resultSizes.delete(id);
    resultSizes.set(id, n);
    while (resultSizes.size > RESULT_SIZE_HINTS_MAX) resultSizes.delete(resultSizes.keys().next().value);
  };
  const forgetResultSize = (id) => { resultSizes.delete(String(id || "")); };
  const resultBytesHint = (id) => { const n = resultSizes.get(String(id || "")); return n === undefined ? null : n; };
  // The size a record's stored resultBytes says (a sweep's read, the result
  // itself left out), or null when it does not say.
  const storedResultBytesOf = (rec) => {
    if (!rec || typeof rec !== "object") return null;
    if (rec.removed || rec.status === "failed" || rec.status === "cancelled") return 0;
    if (rec.status !== "completed") return null;
    const n = Number(rec.resultBytes);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  // A record as getMeta answers it: everything but its result.
  const withoutResult = (rec) => {
    if (!rec || typeof rec !== "object") return rec;
    const { result: _result, ...rest } = rec;
    return rest;
  };
  /** The largest record this store keeps: a read of a record whose size it
   *  does not know holds this much until the record is read. */
  const largestResultBytes = Math.max(MAX_RESULT_BYTES, maxOf(Object.values(JOB_ANSWER_MAX_BYTES).map((b) => b + JOB_RECORD_ENVELOPE_BYTES)));
  const expired = (rec) => rec.ttlMs != null && now() - (rec.createdAtMs || 0) > rec.ttlMs;
  // No sale under the run's key. The words state what the books hold, not
  // what the chain holds: a settlement sent just before the restart can land
  // with its sale never booked, so they also say where a payment is checked.
  const ORPHAN_MESSAGE = `This run did not survive a server restart and was not completed. No charge for it is on our books: payment settles only on a delivered result${PUSH_EXCEPTION}. If your wallet shows a payment for this call, check it, free, by its transaction at GET /api/refunds/lookup?tx=<hash>. ${SETTLE_FIRST_SENTENCE} Please call again.`.replace("  ", " ");
  const ORPHAN_ERROR = () => ({ code: TASK_INTERNAL_ERROR, message: `Task run interrupted by a server restart; no charge on our books${PUSH_EXCEPTION}.` });
  // Charged before the restart (a sale on the books for this run).
  const ORPHAN_CHARGED_MESSAGE = (tx) => `This run did not survive a server restart and was not completed, but its payment settled before the restart${tx ? ` (transaction ${tx})` : ""}. The charge is recorded as owed in our refund ledger and repaid after review.${tx ? ` Check it, free, at GET /api/refunds/lookup?tx=${tx}.` : ""} A new call is a new paid call.`;
  const ORPHAN_CHARGED_ERROR = () => ({ code: TASK_INTERNAL_ERROR, message: "Task run interrupted by a server restart after its payment settled; the charge is recorded as owed and repaid after review." });
  // The sales ledger could not say.
  const ORPHAN_UNREAD_MESSAGE = `This run did not survive a server restart and was not completed. Payment settles only on a delivered result${PUSH_EXCEPTION}; if a payment for this call did settle, check it, free, by its settlement transaction at GET /api/refunds/lookup?tx=<hash>. ${SETTLE_FIRST_SENTENCE} Please call again.`.replace("  ", " ");
  const ORPHAN_UNREAD_ERROR = () => ({ code: TASK_INTERNAL_ERROR, message: "Task run interrupted by a server restart." });
  // The words and error for an orphan, from the sales ledger's answer.
  const orphanWords = (sale) => (sale ? { statusMessage: ORPHAN_CHARGED_MESSAGE(sale.tx), error: ORPHAN_CHARGED_ERROR() }
    : sale === null ? { statusMessage: ORPHAN_MESSAGE, error: ORPHAN_ERROR() }
      : { statusMessage: ORPHAN_UNREAD_MESSAGE, error: ORPHAN_UNREAD_ERROR() });
  // The sale behind an orphan: an object (charged), null (none), undefined
  // (unread, or a sale that cannot be tied to this run), or
  // ORPHAN_LEDGER_UNLOADED (the ledger has not loaded yet). A sale counts as
  // the run's only under the run's own key: a record with no key (made
  // before runs named one) is never worded charged.
  async function orphanSale(rec) {
    const keyed = isRunKey(rec?.runKey);
    const payer = typeof rec?.payer === "string" && rec.payer ? rec.payer : null;
    if ((!keyed && !payer) || typeof chargeOf !== "function") return undefined;
    const since = Number(rec.createdAtMs) - ORPHAN_SALE_LEAD_MS;
    const until = Math.min(now(), Number(rec.createdAtMs) + RUN_TIMEOUT_MS + ORPHAN_SALE_TAIL_MS);
    if (!Number.isFinite(since) || !Number.isFinite(until)) return undefined;
    let s;
    try { s = await chargeOf({ slug: rec.slug, runKey: keyed ? rec.runKey : null, payer: keyed ? null : payer, sinceMs: since, untilMs: until }); } catch { return undefined; }
    if (s === null || s === ORPHAN_LEDGER_UNLOADED) return s;
    if (!s || typeof s !== "object" || !keyed) {
      log(`[${label}] interrupted ${rec.slug} run: its sale cannot be tied to the run (no sale under its key, and the ledger could not say, or holds a sale of the tool in its window that names no run); worded with neither claim, nothing booked`);
      return undefined;
    }
    return s;
  }
  // A charged orphan's debt, on the sale's proof (the ledger booked it once
  // its settle succeeded, to the payer the gate verified). A sale with no
  // transaction is keyed on the run, so a second sweep of the same run books
  // no second debt. Never throws.
  function bookOrphanCharge(rec, sale) {
    try { onChargedFailure?.({ slug: rec.slug, receipt: { success: true, transaction: sale.tx, network: sale.network, payer: sale.payer ?? null }, priceUsd: sale.priceUsd, requestId: `task-${rec.taskId}` }); } catch { /* never break the sweep */ }
    log(`[${label}] interrupted ${rec.slug} run had settled before the restart${sale.tx ? ` (tx ${String(sale.tx).slice(0, 18)})` : ""}; recorded for refund review`);
  }
  const CANCEL_MESSAGE = "Canceled at your request. The run may still have completed and been charged; if it was, the charge is recorded as owed in our refund ledger and repaid after review. Do not retry blindly: a retry is a new paid call.";

  // `runKey`: the run's key (newRunKey), which its loopback sends and the
  // route books on the sale it makes for it, so an orphan's payment is read
  // by that key. Internal: never on the wire (publicTask). No payer is
  // recorded: the one a sale carries is the one the gate verified. `extra`:
  // the caller's own internal fields (src/credits-jobs.js).
  const newRecord = (slug, runKey = null, extra = null) => {
    const iso = new Date(now()).toISOString();
    const taskId = newTaskId();
    noteResultSize(taskId, 0); // created here: no result until this process settles it
    return {
      taskId,
      status: "working",
      statusMessage: `Running ${slug}. This usually takes 30 seconds to a few minutes.`,
      createdAt: iso,
      lastUpdatedAt: iso,
      createdAtMs: now(),
      ttlMs: TTL_MS,
      pollIntervalMs: POLL_MS,
      slug: String(slug || ""),
      // Progress (src/job-progress.js): queued until the paid handler starts.
      phase: "queued",
      owner: bootId,
      pid: process.pid,
      ...(freeMode ? { freeMode: true } : {}),
      ...(isRunKey(runKey) ? { runKey } : {}),
      ...(extra || {}),
    };
  };
  // A record made by a FREE_MODE process is not this paid store's to serve.
  const servedHere = (rec) => freeMode || rec?.freeMode !== true;

  /** Merge a progress patch into a WORKING record in memory; false when the
   *  record is terminal (a terminal record never changes again). */
  function applyProgress(rec, patch = {}) {
    if (!rec || rec.status !== "working") return false;
    if (patch.phase === "running" && rec.phase !== "running") { rec.phase = "running"; rec.startedAtMs = now(); }
    if (typeof patch.stage === "string" && patch.stage) rec.stage = patch.stage.slice(0, 60);
    if (Number.isInteger(patch.total) && patch.total > 0 && Number.isInteger(patch.done)) { rec.done = patch.done; rec.total = patch.total; }
    if (Number.isFinite(patch.progress)) rec.progress = Math.max(0, Math.min(1, patch.progress));
    if (typeof patch.statusMessage === "string" && patch.statusMessage) rec.statusMessage = patch.statusMessage.slice(0, 500);
    return true;
  }

  /** The route's own ceiling: a job that answers a video or an image keeps
   *  up to its worst case (src/job-result-ceiling.js), never less than the store's. */
  function resultCapOf(slug) {
    try { return Math.max(MAX_RESULT_BYTES, Number(resultCeilingOf(slug, MAX_RESULT_BYTES)) || 0); } catch { return MAX_RESULT_BYTES; }
  }

  /**
   * Apply a terminal transition to a record in memory. Returns
   * { rec, retain } where `retain` is the body that must be stored for the
   * transition to count, or null when the result could not be retained (the
   * record is then already rewritten as failed, and `charged` says a debt may
   * be owed). `measured` ({ bytes }) is the result's size when a worker has
   * already read it. Shared by both backends so the money rule is written once.
   */
  function transition(rec, { status, result, error, statusMessage }, measured = null) {
    rec.status = status;
    rec.endedAtMs = now();
    if (statusMessage) rec.statusMessage = String(statusMessage).slice(0, 500);
    else delete rec.statusMessage;
    if (saysNothingTaken(status, result, statusMessage)) rec.nothingTaken = true;
    if (status === "completed") {
      const body = result ?? {};
      let bytes = Infinity;
      try { bytes = measured ? measured.bytes : Buffer.byteLength(JSON.stringify(body)); } catch { /* unserialisable: stays Infinity */ }
      const cap = resultCapOf(rec.slug);
      // The size is kept beside the result, so a sweep after a restart
      // knows it without reading the result (storedResultBytesOf).
      if (bytes <= cap) { rec.result = body; rec.resultBytes = bytes; noteResultSize(rec.taskId, bytes); return { bytes, fits: true }; }
      noteResultSize(rec.taskId, 0); // not kept (markUnretained)
      return { bytes, fits: false };
    }
    if (status === "failed") rec.error = error || { code: TASK_INTERNAL_ERROR, message: "Task failed." };
    noteResultSize(rec.taskId, 0);
    return { bytes: 0, fits: true };
  }
  // A paid result that could not be kept: what was produced, and, on a
  // receipt that proves the charge (the refund ledger's own test), that the
  // payment is booked to be repaid, with its free refund lookup: the fields
  // the settle-first failure body uses (src/settle-first-body.js).
  function markUnretained(rec, receipt = null) {
    delete rec.result;
    rec.status = "failed";
    const noun = producedNoun(rec.slug);
    const charged = !!receipt && typeof receipt === "object" && receipt.success === true;
    const tx = charged && typeof receipt.transaction === "string" ? receipt.transaction : null;
    const refundStatusUrl = tx ? refundStatusUrlOf(origin, tx) : null;
    rec.statusMessage = charged
      ? `The ${noun} was produced and the payment settled, but the ${noun} could not be stored for delivery. The payment is booked in our refund ledger to be repaid${refundStatusUrl ? `; its status, and the refund transaction once it is sent, are at ${refundStatusUrl}` : ""}.`
      : `The ${noun} was produced but could not be stored for delivery.`;
    const payment = charged ? { charged: true, refundOwed: true, ...(tx ? { transaction: tx } : {}), ...(refundStatusUrl ? { refundStatusUrl } : {}) } : null;
    rec.error = { code: TASK_INTERNAL_ERROR, message: UNRETAINED, ...(payment ? { data: payment } : {}) };
    if (payment) rec.payment = payment;
  }
  function reportCharged(rec, bytes, receipt, priceUsd, why = null, onLost = null) {
    // We hold a delivered 200 we cannot hand over (it cannot be retained, or
    // the task was closed elsewhere). These are the ONLY paths here that can
    // leave a buyer charged for nothing, so they are the only ones that record
    // a debt - and only on the ledger's positive proof of charge.
    // `onLost`: the caller books it itself (src/credits-jobs.js, whose answer
    // may have been delivered in the call).
    try { if (onLost) onLost(); else onChargedFailure?.({ slug: rec.slug, receipt, priceUsd }); } catch { /* never break the path */ }
    log(`[${label}] result for ${rec.slug} could not be ${why ? `delivered (${why})` : `retained (${bytes} bytes)`}; recorded for refund review`);
  }

  if (stateDbEnabled()) return createPgTaskStore();
  return createFileTaskStore();

  // ---------------------------------------------------------------------------
  // File backend: one atomic file per task, every method synchronous.
  function createFileTaskStore() {
    // THE ID IS VALIDATED HERE, at the one place a path is built from it, not at
    // each caller. Every current caller does check first, so this changes no
    // behaviour - but "every caller checks" is an invariant maintained by hand,
    // and the next caller is the one that forgets. A task id is 48 hex characters
    // and nothing else, so anything that could traverse (a slash, a dot, "..")
    // cannot be one, and a mistake here is ours rather than a request's.
    const recPath = (id) => {
      if (!TASK_ID_RE.test(id)) throw new Error("refusing to build a task path from a non-task id");
      return join(root, `${id}.json`);
    };

    const read = (id) => (TASK_ID_RE.test(id) ? readJson(recPath(id)) : null);

    // THE RECORD'S STATE, APART FROM ITS RESULT. Beside each record file a
    // small state file (`<id>.meta`) holds the record without its result,
    // and the size of the record file it was written with. It is written
    // after the record, so a state file is the record's own only while it
    // is no older than the record file and names that file's size: then a
    // read of the state (getMeta, tasks/cancel, tasks/update, a credits
    // replay's link, the sweep and the live count) never parses the result.
    // Anything else (no state file, a record from before them, a write cut
    // between the two files) reads the record once and writes its state.
    const metaPath = (id) => {
      if (!TASK_ID_RE.test(id)) throw new Error("refusing to build a task path from a non-task id");
      return join(root, `${id}${META_SUFFIX}`);
    };
    let metaReads = 0, metaRebuilds = 0;
    function writeMeta(rec, recordBytes) {
      const meta = withoutResult(rec);
      // A finished record with no stored size (one from before them): its result is measured once, here.
      if (meta.status === "completed" && storedResultBytesOf(meta) === null) meta.resultBytes = jsonBytesOf(rec.result ?? null);
      const p = metaPath(rec.taskId);
      try { privateWriteAtomic(p, JSON.stringify({ v: META_VERSION, recordBytes, meta })); }
      catch { try { unlinkSync(p); } catch { /* a stale state file is not read: its size or age differs */ } }
      return meta;
    }
    // Every record's state as this process last wrote or swept it, without its
    // result: the live count and the timed prune read this, never the directory.
    const known = new Map(); // id -> state
    // `refused`: the run's payment was refused (401, 402, 429), so nothing can
    // be owed on it. A job's error names the status itself, a connector task's
    // in its JSON-RPC `data` (src/mcp-http.js).
    // `nothingTaken`: it ended with no answer and its record says nothing was
    // charged (transition). One that may have been charged (cut off,
    // canceled, interrupted) is neither.
    const stateOf = (meta) => {
      const status = Number(meta.error?.httpStatus ?? meta.error?.data?.httpStatus);
      const refused = meta.status === "failed" && !meta.payment && [401, 402, 429].includes(status);
      return { ...meta, error: undefined, refused, nothingTaken: meta.nothingTaken === true && !meta.payment };
    };
    const FILE_RECORDS_MAX = num(limits.maxRecords, 5000);
    const unlinkRecord = (id) => {
      known.delete(id);
      for (const p of [recPath(id), metaPath(id)]) {
        if (resolve(p).startsWith(resolve(root) + sep)) { try { unlinkSync(p); } catch { /* gone */ } }
      }
    };
    /** The record without its result, from its state file when that is the
     *  record's own, else from the record (read once, its state written). */
    function readMeta(id) {
      if (!TASK_ID_RE.test(id)) return null;
      let rs, ms = null;
      try { rs = statSync(recPath(id)); } catch { return null; }
      try { ms = statSync(metaPath(id)); } catch { /* none yet */ }
      if (ms && ms.mtimeMs >= rs.mtimeMs) {
        const m = readJson(metaPath(id));
        if (m && m.v === META_VERSION && m.recordBytes === rs.size && m.meta && typeof m.meta === "object" && m.meta.taskId === id) { metaReads++; return m.meta; }
      }
      const rec = read(id);
      if (!rec || typeof rec !== "object" || rec.taskId !== id) return null;
      metaRebuilds++;
      return writeMeta(rec, rs.size);
    }

    function write(rec) {
      rec.lastUpdatedAt = new Date(now()).toISOString();
      let text;
      try { text = JSON.stringify(rec); } catch { return false; }
      try { privateWriteAtomic(recPath(rec.taskId), text); } catch { return false; } // private to this user, never through a link (src/private-file.js)
      // What this process alone knows of the record (never written): whether
      // its result was handed to a reader, and who started it.
      const prev = known.get(rec.taskId);
      known.set(rec.taskId, { ...stateOf(writeMeta(rec, Buffer.byteLength(text))), ...(prev?.read && rec.status === "completed" ? { read: true } : {}), ...(prev?.by ? { by: prev.by } : {}) });
      return true;
    }

    /** Boot sweep + TTL prune. Runs once at construction, BEFORE any tasks/get can
     *  be served, so a client never sees a stale `working` handle from a dead run. */
    // The last sweep's sales-ledger read of its orphans (tests await it).
    let orphansChecked = Promise.resolve(0);
    /** Re-word orphans resolved with the unread words once the sales ledger
     *  has answered for each (charged, or not charged). Resolves the count
     *  re-worded; never rejects. */
    async function checkOrphans(ids) {
      let n = 0;
      for (const id of ids) {
        try {
          const rec = read(id);
          if (!rec || rec.status !== "failed" || rec.statusMessage !== ORPHAN_UNREAD_MESSAGE) continue;
          const sale = await orphanSale(rec);
          if (sale === undefined || sale === ORPHAN_LEDGER_UNLOADED) continue;
          const again = read(id);
          if (!again || again.status !== "failed" || again.statusMessage !== ORPHAN_UNREAD_MESSAGE) continue;
          Object.assign(again, orphanWords(sale));
          if (!write(again)) continue;
          n++;
          if (sale) bookOrphanCharge(again, sale);
        } catch { /* the unread words stand */ }
      }
      return n;
    }
    function sweep() {
      let orphaned = 0, pruned = 0;
      let files = [];
      const orphans = [];
      try { files = readdirSync(root); } catch { return { orphaned, pruned }; }
      const names = new Set(files);
      for (const f of files) {
        // A state file whose record is gone.
        if (f.endsWith(META_SUFFIX)) {
          const id = f.slice(0, -META_SUFFIX.length);
          if (TASK_ID_RE.test(id) && !names.has(`${id}.json`)) { try { unlinkSync(join(root, f)); } catch { /* gone */ } }
          continue;
        }
        if (!f.endsWith(".json")) continue;
        const id = f.slice(0, -5);
        if (!TASK_ID_RE.test(id)) continue;
        // The record's state, never its result (readMeta).
        const meta = readMeta(id);
        if (!meta || !meta.taskId) { unlinkRecord(id); continue; }
        if (expired(meta)) { forgetResultSize(id); unlinkRecord(id); pruned++; continue; }
        // The size a read of it reserves (an older record's is measured once, by readMeta).
        noteResultSize(meta.taskId, storedResultBytesOf(meta) ?? 0);
        const rec = meta.status === "working" && meta.owner !== bootId && !runs.has(meta.taskId) ? read(id) : null; // a working record holds no result
        if (rec && rec.status === "working") {
          // The run died with its process: failed, rather than a handle that
          // polls forever. Whether its payment settled first is read from the
          // sales ledger (orphanSale); until it answers, the words claim
          // neither (this sweep runs before the first tasks/get).
          rec.status = "failed";
          Object.assign(rec, orphanWords(undefined));
          if (write(rec)) orphans.push(rec.taskId);
          orphaned++;
        } else known.set(id, stateOf(meta));
      }
      if (orphaned || pruned) log(`[${label}] boot sweep: ${orphaned} interrupted run(s) resolved as failed, ${pruned} expired task(s) pruned`);
      if (orphans.length) orphansChecked = checkOrphans(orphans);
      return { orphaned, pruned };
    }

    /** Live (non-terminal, unexpired) task count - the disk/abuse bound. */
    function activeCount() {
      let n = 0;
      for (const rec of known.values()) if (rec.status === "working" && !expired(rec)) n++;
      return n;
    }
    const atCapacity = () => activeCount() >= MAX_ACTIVE;

    // Records past their life go on a timer, as the state database's do.
    function pruneExpired() {
      let n = 0;
      for (const [id, rec] of known) if (expired(rec) && !runs.has(id)) { forgetResultSize(id); unlinkRecord(id); n++; }
      return n;
    }
    const pruneTimer = setInterval(pruneExpired, 60_000);
    pruneTimer.unref?.();
    /** Room for one more record. Past FILE_RECORDS_MAX the oldest ones whose
     *  payment was refused go first, then the oldest that ended with no
     *  answer and nothing charged, so calls that cost nothing cannot fill the
     *  store for everyone. Then the oldest finished answers a reader already
     *  took (noteRead). Last, the finished records of whoever holds the most
     *  of them (the caller that started them, as far as this process knows;
     *  else the tool they ran): that holder's records with no answer first,
     *  oldest first, then its oldest unread answers, so one party filling the
     *  store gives up its own records before anyone else's. A record still
     *  working never goes, so a store refuses only when every record in it
     *  is a live run. */
    const oldestFirst = (a, b) => (a[1].createdAtMs || 0) - (b[1].createdAtMs || 0);
    const evict = (id, rec) => {
      // A finished answer nobody read: if its run was paid for (a sale under
      // the run's own key), the charge is booked for refund review.
      if (rec.status === "completed" && !rec.read && !rec.removed && !rec.nothingTaken && isRunKey(rec.runKey) && typeof chargeOf === "function") {
        const sinceMs = Number(rec.createdAtMs) - ORPHAN_SALE_LEAD_MS, untilMs = Math.min(now(), Number(rec.createdAtMs) + RUN_TIMEOUT_MS + ORPHAN_SALE_TAIL_MS);
        void Promise.resolve().then(() => chargeOf({ slug: rec.slug, runKey: rec.runKey, payer: null, sinceMs, untilMs })).then((sale) => {
          if (!sale || typeof sale !== "object") return;
          try { onChargedFailure?.({ slug: rec.slug, receipt: { success: true, transaction: sale.tx, network: sale.network, payer: sale.payer ?? null }, priceUsd: sale.priceUsd, requestId: `task-${id}` }); } catch { /* never break a create */ }
          log(`[${label}] an unread ${rec.slug} answer gave way to a new record in a full store; its payment is recorded for refund review`);
        }).catch(() => {});
      }
      forgetResultSize(id);
      unlinkRecord(id);
    };
    function makeRoom() {
      if (known.size < FILE_RECORDS_MAX) return true;
      pruneExpired();
      for (const goes of [(rec) => rec.refused, (rec) => rec.nothingTaken]) {
        for (const [id, rec] of known) {
          if (known.size < FILE_RECORDS_MAX) return true;
          if (goes(rec) && !runs.has(id)) { forgetResultSize(id); unlinkRecord(id); }
        }
      }
      if (known.size < FILE_RECORDS_MAX) return true;
      const done = [...known].filter(([id, rec]) => isTerminal(rec.status) && !runs.has(id)).sort(oldestFirst);
      for (const [id, rec] of done) {
        if (known.size < FILE_RECORDS_MAX) return true;
        if (rec.status === "completed" && rec.read) evict(id, rec);
      }
      while (known.size >= FILE_RECORDS_MAX) {
        const held = new Map();
        for (const e of done) { if (!known.has(e[0])) continue; const who = e[1].by ? `by:${e[1].by}` : `tool:${e[1].slug}`; if (!held.has(who)) held.set(who, []); held.get(who).push(e); }
        // The holder of the most; between equals, one with a record that
        // holds no answer, then the one whose record is oldest.
        const spare = (list) => list.find(([, r]) => r.status !== "completed") || null;
        let most = null;
        for (const list of held.values()) if (!most || list.length > most.length || (list.length === most.length && spare(list) && !spare(most))) most = list;
        if (!most) break;
        const [id, rec] = spare(most) || most[0];
        evict(id, rec);
      }
      return known.size < FILE_RECORDS_MAX;
    }
    /** A finished answer was handed to a reader (tasks/get, a job poll). */
    function noteRead(id) {
      const rec = known.get(String(id || ""));
      if (rec && rec.status === "completed") rec.read = true;
    }

    /**
     * Durably create a task. The spec forbids returning a CreateTaskResult before
     * a tasks/get for that id would resolve, so this writes to disk FIRST and
     * reports failure rather than handing out a handle that does not exist.
     */
    /* `caller`: who started the run, as the caller's own limiter key. Kept
     * in this process's memory only (never in the record or its state file),
     * for makeRoom's last tier. */
    function create({ slug, controller = null, runKey = null, extra = null, caller = null } = {}) {
      if (!makeRoom()) return null;
      const rec = newRecord(slug, runKey, extra);
      if (!write(rec)) return null;             // fail closed: no handle without durability
      if (typeof caller === "string" && caller) known.get(rec.taskId).by = caller.slice(0, 120);
      if (controller) runs.set(rec.taskId, controller);
      return rec;
    }

    /** Read for the wire. Returns null for unknown, "expired" for a TTL'd id. */
    function get(id) {
      const rec = read(id);
      if (!rec || !servedHere(rec)) return null;
      // `rec` exists, so read() already matched TASK_ID_RE - recPath cannot throw
      // here, and the catch covers the file being gone either way.
      if (expired(rec)) {
        // The record's own id (48 hex characters, matched by read()) names the
        // files, and each resolved path must still sit under the store root.
        unlinkRecord(rec.taskId);
        return "expired";
      }
      return rec.removed ? "expired" : rec;
    }
    /** As get, without the result, which is never read: a caller that needs
     *  the record's state, not its answer (tasks/cancel, a replayed call's
     *  link). */
    function getMeta(id) {
      const rec = readMeta(String(id || ""));
      if (!rec || !servedHere(rec)) return null;
      if (expired(rec)) { unlinkRecord(rec.taskId); return "expired"; }
      return rec.removed ? "expired" : rec;
    }
    /** The bytes a read of the record's result takes, before it is read: the
     *  size this store knows, else the file's own size (the record whole, so
     *  never less than its result); 0 when there is no file. */
    function resultSizeOf(id) {
      const known = resultBytesHint(id);
      if (known !== null) return known;
      if (!TASK_ID_RE.test(String(id || ""))) return 0;
      try { return statSync(recPath(String(id))).size; } catch { return 0; }
    }

    /** Terminal transition. A terminal task NEVER transitions again (spec), so a
     *  late-arriving result can not overwrite a cancellation. */
    function settle(id, { status, result, error, statusMessage, receipt, priceUsd, onLost = null } = {}) {
      // A terminal record never changes: its state says so without its result.
      const meta = readMeta(String(id || ""));
      if (!meta) return false;
      runs.delete(id);
      if (isTerminal(meta.status)) return false;
      const rec = read(id);
      if (!rec || isTerminal(rec.status)) return false;
      const t = transition(rec, { status, result, error, statusMessage });
      if (status === "completed") {
        const retained = t.fits && write(rec);
        if (!retained) {
          markUnretained(rec, receipt);
          write(rec);
          reportCharged(rec, t.bytes, receipt, priceUsd, null, onLost);
        }
      } else write(rec);
      // A job-done notice, when the caller asked for one (src/job-notify.js).
      void noticeFinished(id, rec.status);
      return true;
    }

    /** Delete a finished record's content now: its id then reads "expired".
     *  Answers "removed", "working" (nothing to delete yet) or null (unknown). */
    function remove(id) {
      // The state alone: the result is one of the fields removed.
      const rec = getMeta(id);
      if (!rec || rec === "expired") return rec ? "removed" : null;
      if (!isTerminal(rec.status)) return "working";
      for (const k of REMOVED_FIELDS) delete rec[k];
      if (!write({ ...rec, removed: true })) throw new Error("the record could not be written");
      noteResultSize(rec.taskId, 0);
      return "removed";
    }

    const complete = (id, result, opts = {}) => settle(id, { status: "completed", result, ...opts });
    const fail = (id, error, statusMessage) => settle(id, { status: "failed", error, statusMessage });

    /** Progress on a working record (stage, steps, fraction); false when it
     *  is unknown or already terminal. Advisory: never a state transition. */
    function update(id, patch) {
      // Only a working record takes progress, and it holds no result.
      const meta = readMeta(String(id || ""));
      if (!meta || meta.status !== "working") return false;
      const rec = read(id);
      if (!applyProgress(rec, patch)) return false;
      return write(rec);
    }

    /** tasks/cancel. Cooperative and eventually consistent (spec): we stop
     *  waiting on the live run, which closes its loopback request. A paid
     *  request whose connection closes before the first response byte is not
     *  settled while it holds a hang-up forgiveness ticket
     *  (src/hangup-settlement.js); without one, or for a close that lands while
     *  the settle call itself is in flight, it is charged and that charge is
     *  owed in the refund ledger. */
    function cancel(id) {
      // The state first: a finished record's result is never read here.
      const meta = readMeta(String(id || ""));
      if (!meta) return false;
      const ctl = runs.get(id);
      if (ctl) { try { ctl.abort(); } catch { /* already aborted */ } }
      runs.delete(id);
      noticeForget(id);
      if (isTerminal(meta.status)) return true;   // ack anyway; terminal states are immutable
      const rec = read(id);                         // working: no result
      if (!rec || isTerminal(rec.status)) return true;
      rec.status = "cancelled";
      // The paid request has already cleared the paywall. Cancelling closes its
      // loopback, and a request closed before its first byte is not settled
      // while it holds a forgiveness ticket (src/hangup-settlement.js), but one
      // without a ticket, or caught mid-settlement, is: that charge is recorded
      // as owed and refunded after review. Which one happened is not known here, so the
      // message cannot promise "not charged".
      rec.statusMessage = CANCEL_MESSAGE;
      write(rec);
      return true;
    }

    sweep();

    return {
      create, get, remove, complete, fail, cancel, settle, sweep, update,
      activeCount, atCapacity, isRunning: (id) => runs.has(id), resultBytesHint, largestResultBytes, getMeta, resultSizeOf,
      /** Makes room for one more record now (makeRoom); false only when every record is a live run. */
      hasRoom: makeRoom, noteRead,
      orphansChecked: () => orphansChecked,
      /** How many state reads came from a state file, and how many read the record and wrote one. */
      metaStats: () => ({ reads: metaReads, rebuilds: metaRebuilds }),
      backend: "file", ready: () => Promise.resolve(), close: () => clearInterval(pruneTimer), pruneExpired, records: () => known.size,
      bootId, TTL_MS, POLL_MS, RUN_TIMEOUT_MS, MAX_ACTIVE, MAX_RESULT_BYTES, dir: root,
      _reset() { runs.clear(); known.clear(); try { for (const f of readdirSync(root)) if (f.endsWith(".json") || f.endsWith(META_SUFFIX)) unlinkSync(join(root, f)); } catch { /* nothing to clear */ } },
    };
  }

  // ---------------------------------------------------------------------------
  // State-database backend: one row per task in `records`, collection named
  // after the directory. Every durable method returns a promise.
  function createPgTaskStore() {
    const collection = basename(root);
    const LEASE = `${collection}:boot:${bootId}`;
    const LEASE_TTL_MS = 90_000;
    const SWEEP_EVERY_MS = 60_000;
    const T = (t) => `${stateDbSchema()}.${t}`;
    const largestRecordBytes = largestResultBytes;
    // Records this process created or settled: the synchronous capacity view.
    const mine = new Map(); // taskId -> rec
    const unloadedSince = new Map(); // orphan taskId -> when a sweep first found the sales ledger unloaded
    const timers = [];
    let closed = false;

    // A record holding a generated video or image is tens of megabytes
    // (src/job-result-ceiling.js): its write runs under the large-row limit
    // for its size, and a read the default limit cut is asked once more under
    // the limit for the largest record, so a kept answer is never lost to a
    // statement limit.
    const rowOf = async (id) => {
      if (!TASK_ID_RE.test(id)) return null;
      try { return await records.get(collection, id); } catch (e) {
        if (!isStatementTimeout(e)) throw e;
        const r = await stateQuery(`SELECT body FROM ${T("records")} WHERE collection = $1 AND id = $2`, [collection, id], { timeoutMs: largeRowTimeoutMs(largestRecordBytes) });
        return r.rows[0] ? r.rows[0].body : null;
      }
    };
    // The row without its result: what a caller that needs the record's
    // state reads (its status, owner, progress), never the answer it holds.
    const metaRowOf = async (id) => {
      if (!TASK_ID_RE.test(id)) return null;
      const r = await stateQuery(`SELECT body - 'result' AS body FROM ${T("records")} WHERE collection = $1 AND id = $2`, [collection, id], { timeoutMs: largeRowTimeoutMs(largestRecordBytes) });
      return r.rows[0] ? r.rows[0].body : null;
    };
    const stamp = (rec) => { rec.lastUpdatedAt = new Date(now()).toISOString(); return rec; };
    const putRow = async (rec, resultJson = null) => {
      // A terminal record never transitions again, so the write is conditional
      // on the status we read: a row another container already closed keeps
      // its own terminal state.
      // `resultJson`: the result's JSON, made by a worker (resultOffThread); the
      // row is then sent as jsonb's binary form (a version byte, then the
      // text), so the text is never built or encoded on this thread.
      const text = resultJson === null ? JSON.stringify(rec)
        : Buffer.concat([Buffer.from([1]), Buffer.from(`${cleanPgText(JSON.stringify(withoutResult(rec))).slice(0, -1)},"result":`), resultJson, Buffer.from("}")]);
      const r = await stateQuery(
        `INSERT INTO ${T("records")} (collection, id, body) VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()
         WHERE ${T("records")}.body->>'status' NOT IN ('completed', 'failed', 'cancelled')
         RETURNING id`,
        [collection, rec.taskId, text],
        text.length > MAX_RESULT_BYTES ? { timeoutMs: largeRowTimeoutMs(text.length) } : {},
      );
      return r.rowCount > 0;
    };
    /** A large result serialized, sized and cleaned for Postgres in a worker
     *  (src/json-work.js): 64 MB took 70 to 80 ms of the event loop here.
     *  Null for a small one, or when the worker could not: it is done in place. */
    const resultOffThread = async (slug, result) => {
      if (!(jsonBytesOf(result) >= JSON_WORK_MIN_BYTES)) return null;
      try { return await jsonWork("result", { result, cap: resultCapOf(slug) }); }
      catch (e) { log(`[${label}] a ${slug} result was serialized in place: ${String(e?.message || e).slice(0, 120)}`); return null; }
    };
    const delRow = (id) => records.del(collection, id).catch(() => false);

    /** The directory, once, into the table (insert-if-absent: two booting containers are safe). */
    async function importDirectory() {
      let files = [];
      try { files = readdirSync(root); } catch { return { rows: 0, bytes: 0 }; }
      let rows = 0, bytes = 0;
      for (const f of files) {
        if (!f.endsWith(".json")) continue;
        const id = f.slice(0, -5);
        if (!TASK_ID_RE.test(id)) continue;
        const rec = readJson(join(root, f));
        if (!rec || rec.taskId !== id || expired(rec)) continue;
        const text = JSON.stringify(rec);
        await stateQuery(
          `INSERT INTO ${T("records")} (collection, id, body) VALUES ($1, $2, $3::jsonb) ON CONFLICT (collection, id) DO NOTHING`,
          [collection, id, text],
          text.length > MAX_RESULT_BYTES ? { timeoutMs: largeRowTimeoutMs(text.length) } : {},
        );
        rows++; bytes += Buffer.byteLength(text);
      }
      if (rows) log(`[${label}] imported ${rows} task record(s) from ${root} into the state database`);
      return { rows, bytes };
    }

    /**
     * Sweep: expired rows are deleted; a working row owned by another boot
     * whose lease is gone is an orphan (its run died with its process; the
     * paid loopback never returned a 200, so the buyer was NOT charged).
     * Returns { orphaned, pruned }; never throws.
     */
    const abortRun = (id, rec = null) => {
      const ctl = runs.get(id);
      runs.delete(id);
      if (ctl) { try { ctl.abort(); } catch { /* already aborted */ } }
      if (rec) mine.set(id, rec); // the capacity view reads the row's terminal state
    };
    async function sweep() {
      let orphaned = 0, pruned = 0, cancelled = 0, waiting = 0;
      try {
        const rows = await records.list(collection, { limit: 100_000, omit: "result" });
        const alive = new Map(); // owner -> boolean
        for (const { id, body: rec } of rows) {
          if (!rec || rec.taskId !== id) { forgetResultSize(id); await delRow(id); continue; }
          if (expired(rec)) { forgetResultSize(id); if (await delRow(id)) pruned++; continue; }
          // The size a read of it reserves: a finished row's stored size (a
          // working row of another process stays unknown: it may finish there).
          const known = storedResultBytesOf(rec);
          if (known !== null) noteResultSize(id, known);
          // A cancel written by another container (tasks/cancel reached the
          // replica that does not run the task): the live run here observes it
          // on this sweep and stops, as a cancel on this container would have.
          if (rec.status === "cancelled" && runs.has(id)) { abortRun(id, rec); cancelled++; continue; }
          if (rec.status !== "working" || rec.owner === bootId || runs.has(id)) continue;
          if (!alive.has(rec.owner)) {
            let holder = null;
            try { holder = await leases.holder(`${collection}:boot:${rec.owner}`); } catch { holder = undefined; }
            if (holder === undefined) continue; // the database could not say: not an orphan verdict
            alive.set(rec.owner, Boolean(holder));
          }
          if (alive.get(rec.owner)) continue;
          // Charged or not, read from the sales ledger before the words are
          // written (orphanSale; see salesLedgerChargeOf). A ledger that has
          // not loaded yet leaves the row working for a later sweep (these
          // words are written once), up to ORPHAN_LEDGER_WAIT_MS from the
          // first sweep that found it; past that it reads unread.
          let sale = await orphanSale(rec);
          if (sale === ORPHAN_LEDGER_UNLOADED) {
            const first = unloadedSince.get(id) ?? now();
            unloadedSince.set(id, first);
            if (now() - first < ORPHAN_LEDGER_WAIT_MS) { waiting++; continue; }
            sale = undefined;
          }
          unloadedSince.delete(id);
          rec.status = "failed";
          Object.assign(rec, orphanWords(sale));
          if (await putRow(stamp(rec))) { orphaned++; if (sale) bookOrphanCharge(rec, sale); }
        }
      } catch (e) {
        log(`[${label}] sweep could not read the state database: ${String(e?.message || e).slice(0, 120)}`);
        return { orphaned, pruned, cancelled, waiting };
      }
      if (orphaned || pruned || cancelled) log(`[${label}] sweep: ${orphaned} interrupted run(s) resolved as failed, ${pruned} expired task(s) pruned, ${cancelled} run(s) stopped on a cancel from another container`);
      if (waiting) log(`[${label}] sweep: ${waiting} interrupted run(s) left working until the sales ledger has loaded`);
      return { orphaned, pruned, cancelled, waiting };
    }

    /**
     * Keep this boot's lease: renew it, and when the renew updated no row (the
     * boot acquire failed, or the row lapsed after missed renews) take it again,
     * so another container's sweep never reads a live run as an orphan for long.
     */
    async function renewLease() {
      if (closed) return false;
      let renewed = false;
      try { renewed = await leases.renew(LEASE, { owner: bootId, ttlMs: LEASE_TTL_MS }); } catch { renewed = false; }
      if (renewed) return true;
      try { return await leases.acquire(LEASE, { owner: bootId, ttlMs: LEASE_TTL_MS }); } catch { return false; }
    }
    // The one-time import of the directory is retried until it lands (a
    // failed import is a failed load, never "nothing to import"): the store
    // is listed as unloaded meanwhile, and the boot goes on with the rows the
    // table already holds (the import is insert-if-absent, so it can land later).
    const importer = retryingLoad(`[${label}] import from ${basename(root)}`, () => importOnce(collection, { source: root, run: importDirectory }), { log });
    trackStoreReady(importer.eventually, `${label} import (${collection})`);
    async function boot() {
      try { await importer.ready(); }
      catch (e) { log(`[${label}] import from ${root} failed: ${String(e?.message || e).slice(0, 120)}; retrying in the background`); }
      // A failed boot acquire is retried shortly in the background (never
      // holding up the boot), then by the renew timer.
      let held = false;
      try { held = await leases.acquire(LEASE, { owner: bootId, ttlMs: LEASE_TTL_MS }); }
      catch (e) { log(`[${label}] boot lease not held yet: ${String(e?.message || e).slice(0, 120)}; retrying`); }
      if (!held) {
        void (async () => {
          for (const wait of [500, 2000, 5000]) {
            await new Promise((r) => { const t = setTimeout(r, wait); t.unref?.(); });
            if (closed || (await renewLease())) return;
          }
        })();
      }
      const beat = setInterval(() => { void renewLease(); }, Math.floor(LEASE_TTL_MS / 3));
      beat.unref?.(); timers.push(beat);
      await sweep();
      const again = setInterval(() => { if (!closed) void sweep(); }, SWEEP_EVERY_MS);
      again.unref?.(); timers.push(again);
    }
    const ready = trackStoreReady(boot());

    /** This process's live runs (the capacity bound is per container). */
    function activeCount() {
      let n = 0;
      for (const rec of mine.values()) if (rec.status === "working" && !expired(rec)) n++;
      return n;
    }
    const atCapacity = () => activeCount() >= MAX_ACTIVE;

    /** Resolves the record once its row is stored, or null (fail closed). */
    async function create({ slug, controller = null, runKey = null, extra = null } = {}) {
      await ready;
      const rec = newRecord(slug, runKey, extra);
      try { if (!(await putRow(rec))) return null; }
      catch { return null; }
      mine.set(rec.taskId, rec);
      if (controller) runs.set(rec.taskId, controller);
      return rec;
    }

    /** Resolves the record, null for unknown, "expired" for a TTL'd id. Throws on a database error. */
    async function get(id) {
      await ready;
      const rec = await rowOf(String(id || ""));
      if (!rec || !servedHere(rec)) return null;
      if (expired(rec)) { await delRow(id); mine.delete(id); return "expired"; }
      return rec.removed ? "expired" : rec;
    }
    /** As get, without the result (read without it: the table answers the rest). */
    async function getMeta(id) {
      await ready;
      const rec = await metaRowOf(String(id || ""));
      if (!rec || !servedHere(rec)) return null;
      if (expired(rec)) { await delRow(id); mine.delete(id); return "expired"; }
      return rec.removed ? "expired" : rec;
    }
    /** The bytes a read of the record's result takes, before it is read: the
     *  size this store knows, else the row's status and stored size, read
     *  without the result (an older row with no stored size is measured in
     *  the table); 0 for a row that is not there, not finished or removed. */
    async function resultSizeOf(id) {
      const known = resultBytesHint(id);
      if (known !== null) return known;
      const key = String(id || "");
      if (!TASK_ID_RE.test(key)) return 0;
      await ready;
      const r = await stateQuery(
        `SELECT body->>'status' AS status, (body ? 'removed') AS removed,
                CASE WHEN jsonb_typeof(body->'resultBytes') = 'number' THEN (body->>'resultBytes')::bigint
                     WHEN body ? 'result' THEN length((body->'result')::text) ELSE 0 END AS bytes
         FROM ${T("records")} WHERE collection = $1 AND id = $2`,
        [collection, key], { timeoutMs: largeRowTimeoutMs(largestRecordBytes) },
      );
      const row = r.rows[0];
      if (!row) return 0;
      const bytes = row.status === "completed" && !row.removed ? Math.max(0, Number(row.bytes) || 0) : 0;
      if (isTerminal(row.status)) noteResultSize(key, bytes);
      return bytes;
    }

    /** As the file store's: one UPDATE, so every replica reads it at once. */
    async function remove(id) {
      const rec = await get(id);
      if (!rec || rec === "expired") return rec ? "removed" : null;
      const r = await stateQuery(
        `UPDATE ${T("records")} SET body = (body - $3::text[]) || '{"removed": true}', updated_at = now()
         WHERE collection = $1 AND id = $2 AND body->>'status' IN ('completed', 'failed', 'cancelled')`,
        [collection, id, REMOVED_FIELDS],
      );
      if (r.rowCount) noteResultSize(id, 0);
      return r.rowCount ? "removed" : "working";
    }

    async function settle(id, { status, result, error, statusMessage, receipt, priceUsd, onLost = null } = {}) {
      await ready;
      let rec;
      try { rec = await rowOf(String(id || "")); } catch { rec = mine.get(id) || null; }
      if (!rec) return false;
      runs.delete(id);
      if (isTerminal(rec.status)) {
        mine.delete(id);
        // Closed elsewhere (another container resolved it as an orphan, or a
        // cancel), yet the run delivered a settled 200: the buyer may have
        // paid for a result they will not get, so the debt is recorded (on
        // the ledger's positive proof of charge, like reportCharged).
        if (status === "completed" && rec.status !== "completed") reportCharged(rec, 0, receipt, priceUsd, `the task was already ${rec.status}`, onLost);
        return false;
      }
      const made = status === "completed" ? await resultOffThread(rec.slug, result ?? {}) : null;
      const t = transition(rec, { status, result, error, statusMessage }, made);
      let stored = false;
      if (status === "completed") {
        if (t.fits) { try { stored = await putRow(stamp(rec), made ? Buffer.from(made.data.buffer, made.data.byteOffset, made.data.byteLength) : null); } catch { stored = false; } }
        if (!stored) {
          markUnretained(rec, receipt);
          try { await putRow(stamp(rec)); } catch { /* the row keeps its last state */ }
          reportCharged(rec, t.bytes, receipt, priceUsd, null, onLost);
        }
      } else {
        try { stored = await putRow(stamp(rec)); } catch { stored = false; }
        if (!stored) log(`[${label}] could not store the ${status} state of a ${rec.slug} task`);
      }
      mine.delete(id); // the row holds the result; a copy here outlived it
      void noticeFinished(id, rec.status);
      return true;
    }
    const complete = (id, result, opts = {}) => settle(id, { status: "completed", result, ...opts });
    const fail = (id, error, statusMessage) => settle(id, { status: "failed", error, statusMessage });

    /** Progress on a working row. The write is conditional on a non-terminal
     *  row (putRow), so a late progress write never reopens a closed job. */
    async function update(id, patch) {
      await ready;
      let rec;
      // A working row holds no result, and a finished one is not updated:
      // its state is read without the result.
      try { rec = await metaRowOf(String(id || "")); } catch { return false; }
      // The run's own progress write is the earliest point it reads the row:
      // a cancel another container wrote stops it here, ahead of the sweep.
      if (rec?.status === "cancelled" && runs.has(id)) { abortRun(id, rec); return false; }
      if (!applyProgress(rec, patch)) return false;
      try { return await putRow(stamp(rec)); } catch { return false; }
    }

    async function cancel(id) {
      await ready;
      let rec;
      // Read without the result: a finished row is only acknowledged, and a
      // working one holds none (its write is conditional on it still working).
      try { rec = await metaRowOf(String(id || "")); } catch { rec = mine.get(id) || null; }
      if (!rec) return false;
      abortRun(id);
      noticeForget(id);
      if (isTerminal(rec.status)) return true;
      rec.status = "cancelled";
      rec.statusMessage = CANCEL_MESSAGE;
      try { await putRow(stamp(rec)); } catch { /* the run's own close still ends it */ }
      mine.set(id, rec);
      return true;
    }

    async function close() {
      closed = true;
      for (const t of timers) clearInterval(t);
      await leases.release(LEASE, { owner: bootId }).catch(() => {});
    }

    return {
      create, get, remove, complete, fail, cancel, settle, sweep, update,
      activeCount, atCapacity, isRunning: (id) => runs.has(id), resultBytesHint, largestResultBytes, getMeta, resultSizeOf,
      backend: "pg", collection, ready: () => ready, close, _renewLease: renewLease,
      bootId, TTL_MS, POLL_MS, RUN_TIMEOUT_MS, MAX_ACTIVE, MAX_RESULT_BYTES, dir: root,
      async _reset() {
        runs.clear(); mine.clear();
        await ready;
        await stateQuery(`DELETE FROM ${T("records")} WHERE collection = $1`, [collection]).catch(() => {});
      },
    };
  }
}
