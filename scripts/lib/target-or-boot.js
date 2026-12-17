// The server a page or route suite reads: TARGET_URL when the caller gives one
// (a CI step that already booted the server for its lane), else a free-mode
// server this suite boots itself on port 0 (bootServer, the port read back).
//
// A suite that fell back to a fixed address (http://localhost:3000) when
// TARGET_URL was unset read whatever answered there: nothing on a developer's
// machine (the suite failed for want of a server), another lane's server in a
// local full run, or any other app on the port. scripts/test-port-hygiene.js
// fails a suite that falls back to a fixed local address.
//
//   const target = await targetOrBoot("my-suite");
//   const r = await fetch(`${target.url}/health`);
//   await target.stop();
import { bootServer } from "./boot-server.js";

/**
 * @param {string} label   the own stores' label (ownStoreEnv)
 * @param {object} [o]
 * @param {Record<string,string>} [o.env]   merged over the free-mode env of an own boot
 * @param {number} [o.timeoutMs]
 * @returns {Promise<{ url: string, booted: boolean, stop: () => Promise<void>, log: () => string }>}
 */
export async function targetOrBoot(label, { env = {}, timeoutMs = 120_000 } = {}) {
  const given = String(process.env.TARGET_URL || "").trim().replace(/(?<!\/)\/+$/, "");
  if (given) return { url: given, booted: false, stop: async () => {}, log: () => "" };
  const srv = await bootServer({ stores: label, timeoutMs, env: { FREE_MODE: "true", ...env } });
  return { url: srv.url, booted: true, stop: () => srv.stop(), log: () => srv.log() };
}
