// A paid run whose settleable window was presented ends its upstream work by it.
//
// Some payments and callers name a moment past which a run's answer can no
// longer be settled or delivered, and present it on the request
// (presentRunWindow, src/evm-validity.js): the connector's own deadline for
// its loopback replay (src/mcp-loopback.js), a short-lived payment's own
// expiry (src/rail-validity.js: a Solana blockhash, an Algorand lastValid
// round, a Tempo pull transaction's validBefore), a challenge's life
// (src/challenge-life.js), the referral gate's clock. The handlers that read
// the window themselves (the chat tiers, the outside-seller routes, transcription)
// already end by it. This runs every other handler under a run's ceiling
// (src/run-ceiling.js) at the same moment, less the settle margin: every read
// through the fetch guard or a budgeted handler is cut there (a 504, never an
// answer, so nothing settles) and none starts after it.
//
// A request with no presented window (an EVM payment sent straight to a
// route, which is what nearly every call is) runs exactly as before: no
// ceiling at all.
import { runWindowEndsAt, SETTLE_MARGIN_SECONDS } from "./evm-validity.js";
import { withRunCeiling } from "./run-ceiling.js";

/** Milliseconds a run's ceiling gets for this request, or null when it has no presented window. */
export function runWindowCeilingMs(req, { nowMs = Date.now() } = {}) {
  const endsAt = runWindowEndsAt(req);
  if (endsAt == null) return null;
  return Math.max(1, Math.floor(endsAt - nowMs - SETTLE_MARGIN_SECONDS * 1000));
}

/** Run `fn` under the ceiling this request's presented window sets, or as is with none. */
export function withRunWindowCeiling(req, fn) {
  const ms = runWindowCeilingMs(req);
  return ms == null ? fn() : withRunCeiling(ms, fn);
}
