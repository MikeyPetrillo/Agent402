// A short-lived x402 payment must outlive the run it pays for.
//
// x402 settles AFTER the handler. An EVM authorization carries its own
// validBefore, which a stock client signs 300 s ahead (src/evm-validity.js).
// Two other rails carry much shorter lives that nothing read before the run:
//
//   - SOLANA: a transaction lands only while its recent blockhash is valid,
//     about 60 to 90 s after the block that issued it, and the blockhash a
//     client reads is already older than its request. Counted from the
//     request's arrival, SVM_BLOCKHASH_LIFE_SECONDS is what is left.
//   - ALGORAND: a transaction is valid up to its lastValid round (algokit's
//     default window is about 28 s), read against the chain's current round
//     (src/avm-validity.js currentRoundEstimate).
//
// (A Tempo pull credential's transaction carries its own validBefore, which
// mppx signs 25 s ahead; the Tempo gate reads it beside the challenge's life,
// src/mpp-tempo.js and src/challenge-life.js.)
//
// A run that outlives its payment is done, its upstream cost is ours, and the
// settlement fails, so the buyer reads a 402 after the work. So, BEFORE the
// handler:
//
//   1. The payment's own expiry, less the settle allowance, is presented as
//      the end of the run's settleable window (presentRunWindow). The handlers
//      that read the window (the chat tiers' attempts, transcription, the image
//      links, the outside-seller routes) and the run's ceiling in the
//      dispatcher (src/run-window-ceiling.js) end the run by it: a run that
//      cannot finish ends uncharged instead of after its payment has lapsed.
//   2. A route whose run is FIXED cannot shorten itself to the window: on
//      Solana its measured run (railRunSecondsFor, EVM_RUN_SECONDS: the
//      reports, media, the large crawl, the premium image tier), on Algorand
//      the figure its guard always used (requiredSecondsFor, src/avm-validity.js;
//      20 s for a route it does not name, under algokit's default window). When the payment's
//      remaining life is shorter than that run plus the settle allowance, the
//      call is answered the route's own 402 (every accept it offers, exact
//      first, error PAYMENT_EXPIRES_BEFORE_RUN, and a body naming both
//      figures), before any work: nothing runs, nothing is charged, and no
//      breaker or guard counts it against the buyer (it is marked as a request
//      answered with a request for another payment, the mark the settle
//      breaker and the verify hint already skip).
//
// A NARROW RULE. It reads only a Solana or Algorand x402 payment. Every other
// request (an EVM payment, a Tempo, card or credits call, a free call, an
// unreadable payload) is answered exactly as before; an Algorand payment is
// held to the thresholds its guard always used (requiredSecondsFor), and only
// its refusal's shape changes, from a 422 to the route's own 402. Fail-open: a
// payload this cannot read, or an Algorand round it cannot learn, passes to
// the facilitator as before.
import { paymentHeaderOf } from "./payer.js";
import { decodePaymentHeader } from "./payment-header.js";
import { presentRunWindow, evmRunSecondsFor } from "./evm-validity.js";
import { lastValidFromPayload, currentRoundEstimate, requiredSecondsFor as avmRequiredSecondsFor, DEFAULT_REQUIRED_SECONDS as AVM_DEFAULT_REQUIRED_SECONDS, AVG_ROUND_SECONDS } from "./avm-validity.js";

/** Seconds a Solana payment's transaction can still land, counted from the
 *  request's arrival: a blockhash lasts 150 blocks (about 60 s), and the one a
 *  client signs with is already some seconds old when it reads it. */
export const SVM_BLOCKHASH_LIFE_SECONDS = 45;
/** Seconds kept after a run for the settlement to reach the chain. */
export const RAIL_SETTLE_ALLOWANCE_SECONDS = 6;
/** The error code of the route's own 402 this rule answers. */
export const PAYMENT_EXPIRES_BEFORE_RUN = "payment_expires_before_run";

/** A route's fixed run seconds on Solana: its measured run (EVM_RUN_SECONDS,
 *  packs summed: the reports, media, the large crawl and transcription tiers,
 *  the premium image tier), the run that cannot shorten itself to a window; 0
 *  for every other route, which ends by the presented window instead. */
export function railRunSecondsFor(slug) {
  return typeof slug === "string" ? Math.max(0, Number(evmRunSecondsFor(slug)) || 0) : 0;
}

/** The short-lived rail of a decoded x402 payload, or null. */
function railOf(payload) {
  const network = String(payload?.accepted?.network || payload?.network || "");
  if (network.startsWith("solana:")) return typeof payload?.payload?.transaction === "string" ? "svm" : null;
  if (network.startsWith("algorand:") || (!network && Array.isArray(payload?.payload?.paymentGroup))) return "avm";
  return null;
}

/**
 * The payment's own expiry and what the route needs, or null when the request
 * carries no Solana or Algorand payment this can read.
 * { rail, expiresAtMs, remainingSeconds, requiredSeconds }
 */
export async function railPaymentLife(req, slug, { nowMs = Date.now(), roundNow = currentRoundEstimate } = {}) {
  const header = paymentHeaderOf(req);
  if (!header) return null;
  let payload;
  try { payload = decodePaymentHeader(header); } catch { return null; }
  const rail = railOf(payload);
  if (!rail) return null;
  if (rail === "svm") {
    const arrived = Number(req?.__a402ArrivedAt);
    const from = Number.isFinite(arrived) && arrived > 0 && arrived <= nowMs ? arrived : nowMs;
    const expiresAtMs = from + SVM_BLOCKHASH_LIFE_SECONDS * 1000;
    const run = railRunSecondsFor(slug);
    return { rail, expiresAtMs, remainingSeconds: (expiresAtMs - nowMs) / 1000, requiredSeconds: run > 0 ? run + RAIL_SETTLE_ALLOWANCE_SECONDS : 0 };
  }
  const lastValid = lastValidFromPayload(payload);
  if (lastValid == null) return null;
  let round = null;
  try { round = await roundNow(); } catch { round = null; }
  if (round == null || !Number.isFinite(Number(round))) return null;
  const remainingSeconds = (Number(lastValid) - Number(round)) * AVG_ROUND_SECONDS;
  // A fixed run needs its settlement's time after it. The 20 s default already
  // holds it (such a run ends by the window), and algokit's default window,
  // about 28 s when signed, must still pass.
  const run = avmRequiredSecondsFor(slug);
  return { rail, expiresAtMs: nowMs + remainingSeconds * 1000, remainingSeconds, requiredSeconds: run > AVM_DEFAULT_REQUIRED_SECONDS ? run + RAIL_SETTLE_ALLOWANCE_SECONDS : run };
}

/** The 402 body: both figures, what to do, and that nothing was charged. */
export function railValidityBody(slug, life) {
  const remaining = Math.max(0, Math.floor(life.remainingSeconds));
  const what = life.rail === "svm" ? "This Solana payment's transaction lands only while its recent blockhash is valid" : "This Algorand payment's transaction is valid only up to its lastValid round";
  const fix = life.rail === "svm"
    ? `A Solana transaction cannot be signed to live that long: pay this route with another accept in this 402 (an EVM exact authorization is signed for the 300 s the offer names).`
    : `Sign the Algorand transaction with a longer validity window (for example algokit setDefaultValidityWindow(1000)), or pay with another accept in this 402.`;
  return {
    error: PAYMENT_EXPIRES_BEFORE_RUN,
    reason: PAYMENT_EXPIRES_BEFORE_RUN,
    tool: slug,
    charged: false,
    retry: "fresh-payment",
    paymentRemainingSeconds: remaining,
    requiredSeconds: life.requiredSeconds,
    hint: `${what}: about ${remaining} s remain, and ${slug} is settled after its work, which needs about ${life.requiredSeconds} s. It would expire before it could settle, so nothing ran and nothing was charged. ${fix}`,
  };
}

/**
 * The dispatcher's check, wired by server.js:
 *   answer(req, body)       the route's own 402 with `body` (or null)
 *   refusal(answer, text)   the error that sends that answer
 *   mark(req)               marks the request as answered with a request for
 *                           another payment (counted by nobody)
 * Presents the payment's window, then throws the refusal when the route's
 * fixed run cannot fit; a 422 with the same words when no 402 can be built.
 */
export function createRailValidityGuard({ answer, refusal, mark, lifeOf = railPaymentLife, log = console.warn } = {}) {
  return async function assertRailValidityCovers(req, slug) {
    let life = null;
    try { life = await lifeOf(req, slug); } catch { life = null; }
    if (!life) return;
    presentRunWindow(req, life.expiresAtMs - RAIL_SETTLE_ALLOWANCE_SECONDS * 1000);
    if (!(life.requiredSeconds > 0) || life.remainingSeconds >= life.requiredSeconds) return;
    const body = railValidityBody(slug, life);
    log(`[rail-validity] ${life.rail} payment for ${slug} answered 402 before the run: ${body.paymentRemainingSeconds} s of validity left, ${life.requiredSeconds} s needed`);
    let built = null;
    try { built = answer ? await answer(req, body) : null; } catch { built = null; }
    if (built) {
      try { mark?.(req); } catch { /* unmarked: counted as before */ }
      throw refusal(built, body.hint);
    }
    throw Object.assign(new Error(body.hint), { statusCode: 422 });
  };
}
