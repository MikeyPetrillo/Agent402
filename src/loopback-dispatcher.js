// The HTTP dispatcher for this process's requests to its own routes (the MCP
// connector's loopback and the async job runner's).
//
// A paid route's 402 carries every rail's offer in its headers, and Node's
// fetch refuses a response whose header block passes 16 KB (undici's default
// maxHeaderSize, http.maxHeaderSize). An outside buyer's client keeps that
// limit, and the 402 is held under it (scripts/test-402-header-budget.js);
// our own loopback reads the 402 to relay the offer, so it must never be the
// first reader to fail when the block grows. It reads with a larger limit, on
// a socket to our own listener only. Nothing else uses this dispatcher.
// The request is made with the undici package's own fetch: Node's built-in
// fetch refuses a dispatcher from another undici major.
import { Agent, fetch as undiciFetch } from "undici";
import { loopbackDispatcherTimeoutMs } from "./run-limits.js";

/** The header block size the loopback reads: 256 KiB. */
export const LOOPBACK_MAX_HEADER_BYTES = 256 * 1024;

let agent = null;
/** The one dispatcher every loopback request rides (made on first use). Its
 *  header and body waits outlast the longest replay any caller makes
 *  (src/run-limits.js), so the caller's own bound, never undici's 300 s
 *  default, is what ends a long run. */
export function loopbackDispatcher() {
  agent ??= new Agent({ maxHeaderSize: LOOPBACK_MAX_HEADER_BYTES, allowH2: false, ...loopbackDispatcherWaits() });
  return agent;
}
/** The dispatcher's header and body waits (ms). */
export function loopbackDispatcherWaits() {
  const ms = loopbackDispatcherTimeoutMs();
  return { headersTimeout: ms, bodyTimeout: ms };
}

/** fetch for a loopback request: the undici package's fetch on the loopback
 *  dispatcher (a dispatcher the caller passes wins). */
export function loopbackFetch(url, init = {}) {
  return undiciFetch(url, { dispatcher: loopbackDispatcher(), ...init });
}
