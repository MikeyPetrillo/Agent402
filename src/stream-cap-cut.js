// A committed stream that OUR OWN overall limit ended (the gateway's stream
// cap, STREAM_TIMEOUT_MS in src/tools/llm-gateway-kit.js): never charged for
// what it did not deliver.
//
// WHY. A stream commits its 200 on the first answer frame, and every rail
// settles a final 200. When the upstream is still generating at our cap, the
// relay aborts it and ends the stream with an error frame, so the answer the
// buyer paid for is cut short by a limit of ours, not theirs. The usage frame
// (the only place the upstream reports what the call cost) comes last, so at
// the cut it is almost never known. The rule, per rail, decided at the cut
// (markStreamCapCut) and read where each rail charges:
//
//   - prepaid credits: debited the delivered usage when the usage was reported
//     (gateway-meter.js meteredUsd, under the hold), else nothing at all: the
//     hold goes back (src/credits.js reads streamCapCutTakesNothing);
//   - an x402 upto payment or a payment channel voucher (the amount is ours to
//     name, and the x402 middleware still holds the response, so the settlement
//     override can be set): settled for the delivered usage, else at the
//     smallest amount the rail settles (METER_MIN_SETTLE_USD);
//   - every rail whose amount was fixed before the run (an x402 exact payment on
//     any chain, the MPP evm wire, a Tempo pull, a card, Lightning): settled as
//     signed, and the undelivered part is booked owed in the refund ledger on
//     the settled final 200 (server.js, beside the sale): the whole charge when
//     the usage was not reported, else the charge less the delivered usage.
//     One row a settlement (the settlement's own evidence key), repaid by the
//     human-run refund job like every owed row.
//
// A stream the buyer left, or one the upstream dropped, is not this rule: only
// our own limit firing after the 200 was committed marks the request.
import { paymentSchemeOf } from "./payer.js";
import { meteredUsd, METER_MIN_SETTLE_USD } from "./gateway-meter.js";
import { setSettlementOverrides } from "@x402/express";

/** The note class of an owed row this rule books. */
export const STREAM_CAP_CUT_NOTE = "stream-time-limit";
const CUT = "__a402StreamCapCut";
const usd6 = (n) => Math.ceil(n * 1e6 - 1e-9) / 1e6;
const known = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0;

/**
 * Mark this request's committed stream as cut by our own limit and decide what
 * its rail takes. `upstreamUsd`: the cost the upstream reported for the
 * attempt, when its usage frame arrived (else null). `setOverrides`: the x402
 * settlement override setter (@x402/express setSettlementOverrides, the default).
 * Returns the decision: { mode: "charge-less", chargedUsd } or { mode: "book",
 * upstreamUsd|null }. Idempotent: the first mark stands.
 */
export function markStreamCapCut(req, res, { upstreamUsd = null, setOverrides = setSettlementOverrides } = {}) {
  if (!req || typeof req !== "object") return null;
  if (Object.hasOwn(req, CUT)) return req[CUT];
  const up = known(upstreamUsd) ? upstreamUsd : null;
  let decision;
  try {
    if (req.creditsSettled === true) {
      // A credits hold is debited on finish: the delivered usage, or nothing.
      const amount = up == null ? null : meteredUsd({ upstreamUsd: up, ceilingUsd: Number(req.creditsPriceUsd) });
      if (amount > 0) { req.__meteredUsageUsd = amount; decision = { mode: "charge-less", chargedUsd: amount }; }
      else { delete req.__meteredUsageUsd; decision = { mode: "charge-less", chargedUsd: 0 }; }
    } else {
      const scheme = paymentSchemeOf(req);
      const overridable = (scheme === "upto" || scheme === "batch-settlement") && typeof setOverrides === "function" && !res?.headersSent;
      if (overridable) {
        const quoted = Number(req.__meteredQuoteUsd);
        const metered = up != null && Number.isFinite(quoted) && quoted > 0 ? meteredUsd({ upstreamUsd: up, ceilingUsd: quoted, settles: scheme === "upto" }) : null;
        const amount = usd6(metered != null && metered > 0 ? metered : METER_MIN_SETTLE_USD);
        setOverrides(res, { amount: `$${amount.toFixed(6)}` });
        res.setHeader?.("X-Charged-Usd", amount.toFixed(6));
        decision = { mode: "charge-less", chargedUsd: amount };
      } else {
        decision = { mode: "book", upstreamUsd: up };
      }
    }
  } catch {
    // Whatever failed, the charge is booked back in full on a settled 200.
    decision = { mode: "book", upstreamUsd: null };
  }
  const value = Object.freeze({ ...decision, at: Date.now() });
  try { Object.defineProperty(req, CUT, { value, enumerable: false, configurable: true }); } catch { return value; }
  return value;
}

/** The decision markStreamCapCut made for this request, or null. */
export function streamCapCutOf(req) {
  return req && typeof req === "object" && Object.hasOwn(req, CUT) ? req[CUT] : null;
}

/** True when a credits hold must take nothing: our limit cut the stream and
 *  no usage was reported for it. */
export function streamCapCutTakesNothing(req) {
  const cut = streamCapCutOf(req);
  return !!cut && cut.mode === "charge-less" && req?.creditsSettled === true && !(cut.chargedUsd > 0);
}

/**
 * What a fixed-amount payment that settled `paidUsd` is owed back for a stream
 * our limit cut: the whole charge when the usage was not reported, else the
 * charge less the delivered usage (never under zero). 0 when the request was
 * not marked, or its rail already took less.
 */
export function streamCapCutOwedUsd(req, paidUsd) {
  const cut = streamCapCutOf(req);
  const paid = Number(paidUsd);
  if (!cut || cut.mode !== "book" || !(paid > 0)) return 0;
  const delivered = cut.upstreamUsd == null ? null : meteredUsd({ upstreamUsd: cut.upstreamUsd, ceilingUsd: paid, settles: true });
  const owed = delivered != null && delivered > 0 ? paid - delivered : paid;
  return owed > 0 ? Math.round(owed * 1e6) / 1e6 : 0;
}

/** The owed row's note. */
export function streamCapCutNote(req) {
  const cut = streamCapCutOf(req);
  return `${STREAM_CAP_CUT_NOTE}: our stream limit ended the answer; ${cut?.upstreamUsd == null ? "usage not reported, the whole charge" : "the undelivered part"} is owed`;
}
