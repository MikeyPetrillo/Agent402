// Gives a test process, and every child it spawns with `{ ...process.env }`,
// a stats store of its own.
//
// Why it exists: without /data, src/stats.js opens agent402-stats.db in the
// system temp directory unless STATS_DB_DIR names another one. Every suite that
// boots src/server.js (or imports a module that reaches src/stats.js) then
// writes one machine-wide file: its rows outlive the run, a suite reads counts
// another suite left, a table can sit at its row cap before the suite's first
// call, and two suites running side by side contend for one SQLite write lock.
// A fresh CI container starts with no file, so only a developer's machine or a
// runner shared by several lanes saw it.
//
// A side-effect import: when STATS_DB_DIR is unset it is pointed at a fresh
// temp directory, removed when this process exits (or is stopped by SIGTERM
// or SIGINT). A value the caller already
// exported (a parent suite's directory, a path the suite chose) is kept, so a
// suite and its children share one store, as they did on the default path.
// The state database is left as the caller has it: with one, the file is only
// an import source and the tally lives in the database.
//
// ./offline-stores.js and ./file-mode.js import this, so an offline suite has
// it already. A suite that runs on a real store imports it directly:
//   import "./lib/own-stats.js";
// ownStoreEnv() (./own-stores.js) and bootServer() (./boot-server.js) name
// their own directory for the server they boot and take precedence there.
// scripts/test-stats-store-hygiene.js keeps every suite on one of these.
import "./render-as-hosted.js"; // a suite renders as the hosted service unless it says otherwise (see the file)
import "./local-signature-check.js"; // stub facilitators take made-up signatures (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!String(process.env.STATS_DB_DIR || "").trim()) {
  const dir = mkdtempSync(join(tmpdir(), "a402-stats-"));
  process.env.STATS_DB_DIR = dir;
  const remove = () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } };
  process.on("exit", remove);
  // A suite stopped by SIGTERM or SIGINT never reaches "exit" on its own. When
  // nothing else listens for the signal, remove the directory and raise the
  // signal again with this listener gone, so the process ends exactly as it
  // would have (killed by that signal). When the suite has its own listener,
  // that listener decides how the process ends, and "exit" removes it.
  for (const sig of ["SIGTERM", "SIGINT"]) {
    const onSignal = () => {
      if (process.listenerCount(sig) > 1) return;
      remove();
      process.removeListener(sig, onSignal);
      process.kill(process.pid, sig);
    };
    process.on(sig, onSignal);
  }
}
// The sanctions events store and its journal (src/sanctions-events.js) have the
// same machine-wide default in the temp directory, and a journal left there is
// replayed into the next suite's store: a suite gets its own beside the stats
// store unless the caller named one.
if (!String(process.env.SANCTIONS_EVENTS_FILE || "").trim()) {
  process.env.SANCTIONS_EVENTS_FILE = join(process.env.STATS_DB_DIR, "sanctions-events.jsonl");
}
// The stores that fall back to the data root (src/data-root.js: followups,
// alerts, monitors, subscriptions, tasks, memory, PoW and the rest) share the
// temp directory the same way: a suite gets its own data root beside its
// stats store unless the caller named one. The local CI job runner
// (scripts/ci/run-test-job.js) names a data root for the whole job, as a
// runner's own /tmp, and marks it AGENT402_JOB_DATA_DIR: that root is the
// job's, not a choice this suite's caller made, so a suite still gets its own,
// exactly as it does on a CI runner where the variable is unset.
{
  const inherited = String(process.env.AGENT402_DATA_DIR || "").trim();
  const jobRoot = String(process.env.AGENT402_JOB_DATA_DIR || "").trim();
  if (!inherited || (jobRoot && inherited === jobRoot)) process.env.AGENT402_DATA_DIR = process.env.STATS_DB_DIR;
}
