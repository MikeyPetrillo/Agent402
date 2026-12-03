// The directory a file store falls back to when no variable of its own names
// a file: AGENT402_DATA_DIR when set, else the /data volume when mounted, else
// the shared temp directory (each container has its own; production keeps its
// state in the state database). A booted test server sets AGENT402_DATA_DIR
// to a directory of its own (scripts/lib/own-stores.js ownStoreEnv), so one
// local suite's stores are never another's. The modules that fell back to
// /tmp before scripts/test-stats-store-hygiene.js's rule read it here; a new
// store follows the state database or a *_FILE variable of its own instead.
import { existsSync } from "node:fs";

export function dataRoot(env = process.env) {
  const own = String(env.AGENT402_DATA_DIR || "").trim();
  if (own) return own;
  return existsSync("/data") ? "/data" : "/tmp";
}
