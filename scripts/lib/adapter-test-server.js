// The server an adapter's own test.js reads: the one AGENT402_BASE_URL names,
// else a FREE_MODE server this repository boots on port 0 (bootServer), stopped
// when the suite's process ends. So `npm test` in an adapter folder needs no
// server started by hand and no fixed port.
//
// A checkout whose root dependencies are not installed cannot boot the server.
// There the suite ends with one SKIP line and exit 0, never a connection
// error; under CI that is a failure (a skipped suite is not coverage).
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** What stands between a checkout and a booted server; null when nothing does. */
export function bootBlocker({ root = ROOT, exists = existsSync } = {}) {
  if (!exists(join(root, "src", "server.js"))) return "this folder is not inside the Agent402 repository";
  if (!exists(join(root, "node_modules", "express"))) return "the repository's dependencies are not installed (run `npm ci` in the repository root)";
  return null;
}

/**
 * @param {string} label  the package under test, named in the SKIP line
 * @returns {Promise<{ base: string, own: boolean }>}
 */
export async function adapterTestServer(label) {
  if (process.env.AGENT402_BASE_URL) return { base: process.env.AGENT402_BASE_URL, own: false };
  const blocker = bootBlocker();
  if (blocker) {
    if (process.env.CI) { console.error(`FAIL - ${label}: no AGENT402_BASE_URL and no server can be booted: ${blocker} (under CI a suite is never skipped)`); process.exit(1); }
    console.log(`SKIP - ${label}: these checks read a FREE_MODE Agent402 server, and ${blocker}. Set AGENT402_BASE_URL to one (FREE_MODE=true PORT=3000 node src/server.js) to run them.`);
    process.exit(0);
  }
  const { bootServer } = await import("./boot-server.js");
  let srv;
  try {
    srv = await bootServer({ stores: `adapter-test-${String(label).replace(/[^a-z0-9-]/gi, "-")}`, env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off" } });
  } catch (e) {
    // One line that says the server is what failed, then the boot's own log tail.
    console.error(`FAIL - ${label}: the FREE_MODE server this suite boots did not start: ${String(e?.message || e).slice(0, 2500)}`);
    process.exit(1);
  }
  // The suite ends by running out of work or by process.exit: either way the
  // server goes with it, and it never holds the suite's process open.
  process.on("exit", () => { try { srv.child.kill("SIGKILL"); } catch { /* already gone */ } });
  // Its pipes stay open and read (a closed pipe would fail the server's own
  // writes); unref keeps them from holding this process open.
  srv.child.unref();
  srv.child.stdout?.unref?.();
  srv.child.stderr?.unref?.();
  return { base: srv.url, own: true };
}
