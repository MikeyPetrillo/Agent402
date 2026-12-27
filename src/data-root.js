// The directory a file store falls back to when no variable of its own names
// a file. In order:
//   1. AGENT402_DATA_DIR when set (a platform, a container or a test suite
//      that names its own directory is read exactly as before);
//   2. the /data volume when mounted;
//   3. under NODE_ENV=production, the temp directory, as before: the project's
//      container image sets NODE_ENV=production, a container's temp directory
//      is its own, and the hosted service keeps its state in the state
//      database;
//   4. otherwise `data/` inside this checkout, made 0700 on first use, so two
//      checkouts on one machine never open the same files. When the checkout
//      cannot be written, the temp directory as before.
//
// Why 4 exists: every checkout on a machine used to share /tmp. A SQLite
// store there is three files (the database, its -wal and its -shm); when one
// of them was removed under a running server (the system's temp cleaner
// removes the file it has not seen read for days, which is the database while
// every write sits in the -wal) the next server to open the path met a
// write-ahead index that described files that were gone, and its first read
// failed with SQLITE_IOERR_SHORT_READ at boot.
//
// State an earlier version left in the temp directory is never read or moved
// here: legacyTempState() names it and the server prints it at boot with the
// way to keep it (dataRootReport). A booted test server sets
// AGENT402_DATA_DIR to a directory of its own (scripts/lib/own-stores.js
// ownStoreEnv), so one local suite's stores are never another's. A new store
// follows the state database or a *_FILE variable of its own instead.
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensurePrivateDir } from "./private-file.js";

/** The temp directory every checkout shared before, and a container's own. */
export const LEGACY_TEMP_ROOT = "/tmp";
const CHECKOUT_ROOT = fileURLToPath(new URL("..", import.meta.url));
/** The default directory of a checkout run outside a container. */
export const checkoutDataDir = (root = CHECKOUT_ROOT) => join(root, "data");

// What an earlier version kept in the temp directory, by file or directory
// name. `paid` marks a store that holds money state: balances, sales,
// refunds owed, receipts, subscriptions, stored tool data a buyer paid for.
export const LEGACY_STORES = Object.freeze([
  { name: "credits", what: "prepaid credit balances", paid: true },
  { name: "human-checkout", what: "card report purchases", paid: true },
  { name: "agent402-sales.db", what: "the sales ledger", paid: true },
  { name: "agent402-refunds.db", what: "the refund ledger (refunds owed)", paid: true },
  { name: "agent402-revenue.db", what: "the revenue ledger", paid: true },
  { name: "agent402-receipts.db", what: "issued receipts", paid: true },
  { name: "agent402-decide.db", what: "the decision ledger", paid: true },
  { name: "agent402-referral-settlements.json", what: "open marketplace settlements", paid: true },
  { name: "mpp-subscriptions.json", what: "MPP subscriptions", paid: true },
  { name: "stripe-subscriptions.json", what: "card subscriptions", paid: true },
  { name: "agent402.db", what: "memory namespaces", paid: true },
  { name: "agent402-stats.db", what: "call statistics", paid: false },
  { name: "agent402-pow.db", what: "used proof-of-work challenges", paid: false },
  { name: "agent402-economy.db", what: "ecosystem history", paid: false },
  { name: "status.db", what: "status history", paid: false },
]);

const ownUid = () => (typeof process.getuid === "function" ? process.getuid() : null);

/** The stores of LEGACY_STORES present in `dir` and owned by this user (a
 *  link or another user's file is not this server's state). Names only: no
 *  file is opened. */
export function legacyTempState(dir = LEGACY_TEMP_ROOT) {
  const uid = ownUid();
  const found = [];
  for (const s of LEGACY_STORES) {
    try {
      const st = lstatSync(join(dir, s.name));
      if (!(st.isFile() || st.isDirectory()) || (uid != null && st.uid !== uid)) continue;
      if (st.isDirectory() && readdirSync(join(dir, s.name)).length === 0) continue;
      found.push(s);
    } catch { /* absent */ }
  }
  return found;
}

function decide(env, { checkoutRoot = CHECKOUT_ROOT, volume = existsSync("/data"), makeDir = ensurePrivateDir } = {}) {
  const own = String(env.AGENT402_DATA_DIR || "").trim();
  if (own) return { dir: own, source: "AGENT402_DATA_DIR" };
  if (volume) return { dir: "/data", source: "volume" };
  if (String(env.NODE_ENV || "") === "production") return { dir: LEGACY_TEMP_ROOT, source: "temp" };
  const dir = checkoutDataDir(checkoutRoot);
  try { makeDir(dir); return { dir, source: "checkout" }; }
  catch { return { dir: LEGACY_TEMP_ROOT, source: "temp-fallback" }; }
}

let memo = null;
/** The decision for this process's own environment, made once. */
const ownDecision = () => (memo ||= decide(process.env));

export function dataRoot(env = process.env) {
  return (env === process.env ? ownDecision() : decide(env)).dir;
}

/** Where state lives and why, for the boot line and the tests:
 *  { dir, source, lines } with `lines` ready to print. `source` is one of
 *  AGENT402_DATA_DIR, volume, temp, checkout, temp-fallback. Names of files
 *  and variables only. */
export function dataRootReport(env = process.env, seams = {}) {
  const d = env === process.env && !Object.keys(seams).length ? ownDecision() : decide(env, seams);
  const why = {
    AGENT402_DATA_DIR: "set by AGENT402_DATA_DIR",
    volume: "the /data volume",
    temp: "the temp directory, the default under NODE_ENV=production with no /data volume; set AGENT402_DATA_DIR or mount /data to keep state across restarts",
    checkout: "this checkout's own data directory; set AGENT402_DATA_DIR to move it",
    "temp-fallback": "the temp directory, because this checkout's data directory could not be created; set AGENT402_DATA_DIR to a directory this user can write",
  }[d.source];
  const lines = [`[state] file stores live in ${d.dir} (${why})`];
  if (d.source === "checkout") {
    const left = (seams.legacy || legacyTempState)(seams.legacyDir || LEGACY_TEMP_ROOT);
    if (left.length) {
      const paid = left.filter((s) => s.paid);
      lines.push(
        `[state] WARNING: an earlier version kept state in ${LEGACY_TEMP_ROOT} and this server does not read it: ${left.map((s) => s.name).join(", ")}.` +
        (paid.length ? ` These hold paid state (${paid.map((s) => s.what).join("; ")}).` : " None of these holds paid state.") +
        ` To keep using it, start with AGENT402_DATA_DIR=${LEGACY_TEMP_ROOT}; to move it, stop every server that has it open and move those files (each .db with its -wal and -shm) into ${d.dir}. Files another checkout or a test run left there can be deleted.`,
      );
    }
  }
  return { dir: d.dir, source: d.source, lines };
}
