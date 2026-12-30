// The receipt log's switch and settings (src/receipt-log.js).
//
// RECEIPT_LOG=on turns the log on: a receipt this server signs is added,
// by its hash only, to the tree of its UTC day, each finished day gets one
// root, and the list and the proof route are served. Unset (the default) or
// any other value: nothing is recorded, no route is registered and no page or
// document names the log. It also needs receipt signing (RECEIPT_SIGNING_KEY),
// so it is never on in FREE_MODE.
//
// The server publishes no root itself and sends no transaction. A daily job
// outside the server (scripts/receipt-log-publish-job.js, run by
// .github/workflows/receipt-log-publish.yml) reads each sealed root from the
// public list and writes it to the public repository, on the branch
// RECEIPT_LOG_DATA_BRANCH, and, with that job's own switch, to RECEIPT_LOG_CHAIN.
const on = (v) => String(v ?? "").trim().toLowerCase() === "on";
const num = (name, dflt, lo, hi, env) => {
  const n = Number(String(env[name] ?? "").trim() || NaN);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

/** True only with RECEIPT_LOG=on (trimmed, any case). */
export function receiptLogEnabled(env = process.env) { return on(env.RECEIPT_LOG); }

/** The chain the daily job sends a root on. */
export const RECEIPT_LOG_CHAIN = Object.freeze({ name: "Base", network: "eip155:8453", chainId: 8453 });
/** The branch of the public repository the daily job writes entries to. Nothing else is ever on it. */
export const RECEIPT_LOG_DATA_BRANCH = "receipt-log-data";

/** How long after a UTC day ends its tree is built, in milliseconds. */
export function closeGraceMs(env = process.env) { return Math.round(num("RECEIPT_LOG_CLOSE_GRACE_MINUTES", 15, 1, 720, env) * 60_000); }
/** The most receipts one process adds to one day's tree (four processes at the top value still fit a day's tree). */
export function maxLeavesPerDay(env = process.env) { return Math.floor(num("RECEIPT_LOG_MAX_LEAVES_PER_DAY", 250_000, 1, 500_000, env)); }

/** The public paths (registered only while the log is on). */
export const RECEIPT_LOG_PAGE_PATH = "/receipt-log";
export const RECEIPT_LOG_LIST_PATH = "/api/receipt-log";
export const RECEIPT_LOG_PROOF_PATH = "/api/receipt-log/proof";
/** Where a day's entry lives on the data branch: one file a day, written once. */
export function repoEntryPath(day) { return `receipt-log/${day.slice(0, 4)}/${day}.json`; }
/** Where the record of a day's transaction lives on the data branch: one file a day, written once, before the transaction is sent. */
export function repoChainRecordPath(day) { return `receipt-log/${day.slice(0, 4)}/${day}.chain.json`; }
/**
 * The date of the receipt log's /privacy text (src/receipt-log-legal.js): the
 * ONE place that date is written. Move it with any change to that text.
 */
export const RECEIPT_LOG_LEGAL_DATE = "2026-12-30";
/** Is the log's page named in the sitemap and /llms.txt? Only while the log is on and receipts are signed (the caller passes that). */
export function receiptLogListed(receiptsSigned, env = process.env) { return receiptLogEnabled(env) && !!receiptsSigned; }
