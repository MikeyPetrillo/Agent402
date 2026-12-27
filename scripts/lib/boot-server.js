// Boot src/server.js on PORT=0 and read the port the kernel assigned back from
// its listening line.
//
// Why not getFreePort() + PORT=<n>: a port picked before the child binds it is
// free only at the moment it was picked. A test that reserves ports and boots
// a second server later (after the first finished a slow boot) leaves that
// port open for minutes, and another lane's outbound socket can take it
// (test-state-db-overlap, 2026-11-09: B's reserved port held by a socket while
// A booted). PORT=0 has no window: the port is the one the child bound.
// scripts/test-port-hygiene.js keeps new tests on this helper.
//
//   const srv = await bootServer({ env: { FREE_MODE: "true" } });
//   const r = await fetch(`${srv.url}/health`);
//   await srv.stop();
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ownStoreEnv } from "./own-stores.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const LISTENING = /listening on :(\d+)/;
/** Stands in for the operator's search key on a paid test boot; not a key. */
export const SEARCH_KEY_PLACEHOLDER = "placeholder-not-a-key";

/** Whether a boot gets the placeholder search key: a paid boot whose suite
 *  names no BRAVE_API_KEY of its own (any value, the empty one included) and
 *  whose caller's environment holds none. */
export function needsSearchKeyPlaceholder({ suiteEnv = {}, inherited = process.env, freeMode = "" } = {}) {
  if (/^(1|true|on|yes)$/i.test(String(freeMode || ""))) return false;
  if (Object.hasOwn(suiteEnv || {}, "BRAVE_API_KEY")) return false;
  return String(inherited?.BRAVE_API_KEY ?? "").trim() === "";
}

/**
 * Start a server and wait until it answers `readyPath`.
 *
 * @param {object} [o]
 * @param {Record<string,string>} [o.env]      merged over process.env (and the own stores); PORT is always "0"
 * @param {string[]} [o.unset]                 names left out of the child's environment (a key the
 *                                            parent holds that the child must not see at all)
 * @param {string|false} [o.stores]          a label: every file store goes to a fresh temp dir and the
 *                                            state database is off (ownStoreEnv); false keeps the caller's stores
 * @param {string} [o.entry]                   script to run, relative to the repo root
 * @param {string[]} [o.args]                  extra node arguments (before the entry)
 * @param {string} [o.readyPath]               polled until it answers 200 (null: the listening line is enough)
 * @param {number} [o.timeoutMs]               give up after this long
 * @param {boolean} [o.ipc]                    open an IPC channel to the child (child.send / child.on("message")),
 *                                            for a preload that reports from inside the server process
 * @returns {Promise<{ child, port: number, url: string, log: () => string, exited: () => object|null, stop: () => Promise<void> }>}
 *          rejects with the log tail when the child exits or never becomes ready
 */
export async function bootServer({ env = {}, unset = [], stores = "boot", entry = "src/server.js", args = [], readyPath = "/health", timeoutMs = 120_000, ipc = false } = {}) {
  let log = "";
  let exited = null;
  // PAYMENT_LOCAL_SIGNATURE_CHECK off unless the suite says otherwise
  // (scripts/lib/local-signature-check.js).
  // TEST_RENDER_AS_HOSTED: a suite's server listens on a loopback address, and
  // the suites assert what the hosted service serves (its legal pages, its
  // mailboxes, its claims), so a test boot renders as the hosted service
  // unless the suite says otherwise (`TEST_RENDER_AS_HOSTED: ""`, as the
  // self-host suites do). src/operator-identity.js reads it outside
  // NODE_ENV=production only.
  const childEnv = { ...process.env, PAYMENT_LOCAL_SIGNATURE_CHECK: process.env.PAYMENT_LOCAL_SIGNATURE_CHECK ?? "off", TEST_RENDER_AS_HOSTED: "1", ...(stores ? ownStoreEnv(stores) : {}), ...env, PORT: "0" };
  // A paid server with no search key answers its search tools a free 503 ahead
  // of the paywall (src/tool-requirements.js). Suites read those routes' 402 as
  // the hosted service sends it, so a paid boot gets a placeholder key unless
  // the suite names one (an empty value keeps the server keyless). An unpaid
  // call never reaches the handler, so the placeholder is never sent anywhere.
  // A blank value inherited from the caller's environment is no key and not a
  // suite's choice: a run with its secrets blank (a fork's CI run, the local
  // lane runner) exports BRAVE_API_KEY="" to every suite, and those suites
  // read the same 402s. Only the suite's own `env` keeps a server keyless.
  if (needsSearchKeyPlaceholder({ suiteEnv: env, inherited: process.env, freeMode: childEnv.FREE_MODE })) childEnv.BRAVE_API_KEY = SEARCH_KEY_PLACEHOLDER;
  for (const k of unset) if (k !== "PORT") delete childEnv[k];
  const child = spawn(process.execPath, [...args, entry], {
    cwd: ROOT,
    env: childEnv,
    stdio: ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  child.on("exit", (code, signal) => { exited = { code, signal }; });

  const stop = async () => {
    if (exited) return;
    child.kill("SIGTERM");
    const t = setTimeout(() => { if (!exited) child.kill("SIGKILL"); }, 5000);
    await new Promise((r) => (exited ? r() : child.once("exit", r)));
    clearTimeout(t);
  };
  const fail = async (why) => {
    await stop();
    throw new Error(`${entry} ${why}; log tail:\n${log.slice(-2000)}`);
  };

  const deadline = Date.now() + timeoutMs;
  let port = 0;
  while (!port) {
    if (exited) return fail(`exited before listening (${JSON.stringify(exited)})`);
    if (Date.now() > deadline) return fail(`printed no listening line within ${timeoutMs} ms`);
    const m = LISTENING.exec(log);
    if (m) port = Number(m[1]);
    else await new Promise((r) => setTimeout(r, 100));
  }
  const url = `http://127.0.0.1:${port}`;
  let lastReady = "none yet";
  while (readyPath) {
    if (exited) return fail(`exited before ${readyPath} answered (${JSON.stringify(exited)})`);
    if (Date.now() > deadline) return fail(`${readyPath} did not answer 200 within ${timeoutMs} ms (last answer: ${lastReady})`);
    try {
      const r = await fetch(url + readyPath, { signal: AbortSignal.timeout(2000) });
      const body = await r.text();
      if (r.status === 200) break;
      lastReady = `${r.status} ${body.slice(0, 300)}`;
    } catch (e) { lastReady = `no answer (${String(e?.cause?.code || e?.name || e?.message || e).slice(0, 80)})`; }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { child, port, url, log: () => log, exited: () => exited, stop };
}
