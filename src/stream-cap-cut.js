// A committed stream that OUR OWN overall limit ended (the gateway's stream
// cap, STREAM_TIMEOUT_MS in src/tools/llm-gateway-kit.js): never charged for
// what it did not deliver.
//
// WHY. A stream commits its 200 on the first answer frame, and every rail
// settles a final 200. When the upstream is still generating at our cap, the
// relay aborts it and ends the stream with an error frame, so the answer the
// buyer paid for is cut short by a limit of ours, not theirs. The usage frame
// (the only place the upstream reports what the call cost) comes last, so at
// the cut it is almost never known.
//
// WHAT WAS DELIVERED. The delivered usage is the usage frame's cost when it
// arrived, else the relay's estimate of what it delivered (`estimatedUsd`:
// the prompt plus the answer text that reached the buyer, counted in tokens
// and priced at the private cost table's rate for the model; src/tools/llm-gateway-kit.js
// deliveredUsageEstimateUsd). A cut never charges zero for an answer it
// delivered: with neither figure (a model with no cost row), the call is
// charged as signed, the whole price, as a stream that ends normally is
// (mode "full"). The rule, per rail, decided at the cut (markStreamCapCut)
// and read where each rail charges, every figure held to the price signed:
//
//   - prepaid credits: debited the delivered usage (gateway-meter.js
//     meteredUsd, under the hold);
//   - an x402 upto payment or a payment channel voucher (the amount is ours to
//     name, and the x402 middleware still holds the response, so the settlement
//     override can be set): settled for the delivered usage, never under the
//     smallest amount the rail settles (METER_MIN_SETTLE_USD);
//   - a card (the MPP stripe gate, src/mpp-stripe.js): the gate buffers the
//     whole answer and captures only after it ends, so the cut is known before
//     the capture. It captures the delivered usage (cardCaptureCents), never
//     under the card minimum and never over the signed amount. A card row owed
//     for a cut would name no payer (a card buyer has no wallet), which the
//     refund run cannot repay; capturing less means no such row is booked;
//   - every rail whose amount was fixed before the run (an x402 exact payment on
//     any chain, the MPP evm wire, a Tempo pull, Lightning): settled as
//     signed, and the undelivered part (the charge less the delivered usage)
//     is booked owed in the refund ledger on the settled final 200 (server.js,
//     beside the sale). One row a settlement (the settlement's own evidence
//     key), repaid by the human-run refund job like every owed row.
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
 * attempt, when its usage frame arrived (else null). `estimatedUsd`: the
 * relay's estimate of the delivered usage, read when no usage was reported
 * (else null). `setOverrides`: the x402 settlement override setter
 * (@x402/express setSettlementOverrides, the default). Returns the decision:
 * { mode: "charge-less", chargedUsd }, { mode: "book", upstreamUsd },
 * { mode: "card-capture-less", upstreamUsd } or { mode: "full" } (nothing
 * known of the delivered usage: charged as signed). Idempotent: the first
 * mark stands.
 */
export function markStreamCapCut(req, res, { upstreamUsd = null, estimatedUsd = null, setOverrides = setSettlementOverrides } = {}) {
  if (!req || typeof req !== "object") return null;
  if (Object.hasOwn(req, CUT)) return req[CUT];
  const reported = known(upstreamUsd);
  const up = reported ? upstreamUsd : known(estimatedUsd) && estimatedUsd > 0 ? estimatedUsd : null;
  const basis = reported ? "reported" : up != null ? "estimated" : null;
  let decision;
  try {
    if (up == null) {
      // Nothing known of what was delivered: charged as signed, never zero.
      decision = { mode: "full" };
    } else if (req.stripeSettling === true && req.stripeSettled !== true) {
      // A card not yet captured: the gate captures after the answer ends and
      // reads this decision (cardCaptureCents) for the amount.
      decision = { mode: "card-capture-less", upstreamUsd: up };
    } else if (req.creditsSettled === true) {
      // A credits hold is debited on finish: the delivered usage.
      const amount = meteredUsd({ upstreamUsd: up, ceilingUsd: Number(req.creditsPriceUsd) });
      if (amount > 0) { req.__meteredUsageUsd = amount; decision = { mode: "charge-less", chargedUsd: amount }; }
      else decision = { mode: "full" };
    } else {
      const scheme = paymentSchemeOf(req);
      const overridable = (scheme === "upto" || scheme === "batch-settlement") && typeof setOverrides === "function" && !res?.headersSent;
      if (overridable) {
        const quoted = Number(req.__meteredQuoteUsd);
        const metered = Number.isFinite(quoted) && quoted > 0 ? meteredUsd({ upstreamUsd: up, ceilingUsd: quoted, settles: scheme === "upto" }) : null;
        if (metered != null && metered > 0) {
          const amount = usd6(Math.min(quoted, Math.max(metered, METER_MIN_SETTLE_USD)));
          setOverrides(res, { amount: `$${amount.toFixed(6)}` });
          res.setHeader?.("X-Charged-Usd", amount.toFixed(6));
          decision = { mode: "charge-less", chargedUsd: amount };
        } else {
          decision = { mode: "full" };
        }
      } else {
        decision = { mode: "book", upstreamUsd: up };
      }
    }
  } catch {
    // Whatever failed, the call is charged as signed, as a finished stream is.
    decision = { mode: "full" };
  }
  const value = Object.freeze({ ...decision, basis, at: Date.now() });
  try { Object.defineProperty(req, CUT, { value, enumerable: false, configurable: true }); } catch { return value; }
  return value;
}

/** The decision markStreamCapCut made for this request, or null. */
export function streamCapCutOf(req) {
  return req && typeof req === "object" && Object.hasOwn(req, CUT) ? req[CUT] : null;
}

/** True when a credits hold must take nothing for a stream our limit cut.
 *  Never, now: a cut debits the delivered usage, or the hold as signed when
 *  nothing of it is known (markStreamCapCut). Kept so the credits gate's
 *  reader stays one call (src/credits.js). */
export function streamCapCutTakesNothing(req) {
  const cut = streamCapCutOf(req);
  return !!cut && cut.mode === "charge-less" && req?.creditsSettled === true && !(cut.chargedUsd > 0);
}

/**
 * What a fixed-amount payment that settled `paidUsd` is owed back for a stream
 * our limit cut: the charge less the delivered usage (the reported or the
 * estimated figure, metered as one settlement), never under zero. 0 when the
 * request was not marked, its rail already took less, or nothing of the
 * delivered usage is known (charged as signed, never booked whole).
 */
export function streamCapCutOwedUsd(req, paidUsd) {
  const cut = streamCapCutOf(req);
  const paid = Number(paidUsd);
  if (!cut || cut.mode !== "book" || !(paid > 0)) return 0;
  const delivered = cut.upstreamUsd == null ? null : meteredUsd({ upstreamUsd: cut.upstreamUsd, ceilingUsd: paid, settles: true });
  if (!(delivered > 0)) return 0;
  const owed = paid - delivered;
  return owed > 0 ? Math.round(owed * 1e6) / 1e6 : 0;
}

/**
 * The undelivered part when the settlement already holds a row: a debt a
 * served claim voided (a Tempo push transfer claimed on a retry and served, a
 * settle-first payment's resend served under its credit; src/idempotency.js
 * voidOwedForServe), whose evidence is the same settlement, so the part
 * cannot be a row of its own. That row is owed again at `priceUsd` instead
 * (`owePart`, refund-ledger owePartOfVoid: one guarded update on a VOID row
 * whose note is exactly the one given), trying `fromNotes` in order: the
 * first match owes it and changes the note, so no second booking matches.
 * An owed, sending or paid row is never touched (it already repays the whole
 * charge, or sent it). True when one note matched.
 */
export async function oweUndeliveredOnServedVoid(owePart, evidence, { fromNotes = [], priceUsd, note } = {}) {
  if (typeof owePart !== "function" || typeof evidence !== "string" || !evidence || !(Number(priceUsd) > 0)) return false;
  for (const from of fromNotes) {
    if (typeof from !== "string" || !from) continue;
    let owed = false;
    try { owed = (await owePart(evidence, { from, priceUsd: Number(priceUsd), note })) === true; } catch { owed = false; }
    if (owed) return true;
  }
  return false;
}

/**
 * The cents a card gate captures for a stream our limit cut, given the cents
 * the credential signed for and the card minimum: the delivered usage
 * (metered as one settlement, rounded up to a cent), never under `minCents`
 * (a card captures nothing less) and never above `amountCents`. `amountCents`
 * unchanged when the request was not marked for a card capture, or when the
 * delivered usage cannot be metered.
 */
export function cardCaptureCents(req, amountCents, minCents) {
  const cut = streamCapCutOf(req);
  const signed = Number(amountCents);
  if (!cut || cut.mode !== "card-capture-less" || !(signed > 0)) return signed;
  const delivered = cut.upstreamUsd == null ? null : meteredUsd({ upstreamUsd: cut.upstreamUsd, ceilingUsd: signed / 100, settles: true });
  if (!(delivered > 0)) return signed;
  const min = Number(minCents) > 0 ? Number(minCents) : 0;
  return Math.min(signed, Math.max(min, Math.ceil(delivered * 100 - 1e-9)));
}

// The answer text a data frame carries, on every wire the relay serves: the
// chat wire's delta (content, reasoning, a tool call's arguments), Messages'
// content_block_delta (text, thinking, partial_json) and the Responses
// events whose delta is the text itself. A delta's content sent as an array
// of parts ({ type: "text", text }) counts each part's text, and its
// reasoning_details count each item's text and summary. An encrypted
// reasoning item's data is the model's reasoning the buyer received, billed
// as completion tokens, sent as base64: it counts the bytes it encodes
// (three for every four characters), the nearest figure to the reasoning
// text it carries that the relay can read. The same sealed reasoning is
// counted where the other two wires carry it: a Messages redacted_thinking
// block and a finished Responses reasoning item's encrypted_content.
// Reasoning the buyer asked not to be sent (reasoning.exclude) is read by the
// relay and taken out of the stream (hideReasoning), so it counts as it was
// produced. Reasoning a provider bills and never sends in any form is not
// counted: nothing in the stream says how much there was, so the buyer is not
// billed a guess for it.
// One reasoning text sent under more than one name (reasoning, its alias
// reasoning_content, and again as reasoning_details) counts once.
const DELTA_TEXT_KEYS = ["content", "text", "thinking", "partial_json", "refusal", "summary"];
const MAX_PARTS = 256;
const sealedBytes = (data) => (typeof data === "string" ? Math.floor((data.length * 3) / 4) : 0);
function readDelta(d, into, depth = 0) {
  if (typeof d === "string") { into.texts.push(d); return; }
  if (!d || typeof d !== "object" || depth > 2) return;
  for (const k of DELTA_TEXT_KEYS) if (typeof d[k] === "string") into.texts.push(d[k]);
  for (const k of ["content", "summary"]) if (Array.isArray(d[k])) for (const p of d[k].slice(0, MAX_PARTS)) readDelta(p, into, depth + 1);
  const before = into.texts.length;
  if (Array.isArray(d.reasoning_details)) {
    for (const r of d.reasoning_details.slice(0, MAX_PARTS)) {
      readDelta(r, into, depth + 1);
      into.sealed += sealedBytes(r?.data);
    }
  }
  const reasoning = [d.reasoning, d.reasoning_content].find((r) => typeof r === "string" && r);
  if (reasoning && into.texts.length === before) into.texts.push(reasoning);
  if (Array.isArray(d.tool_calls)) for (const t of d.tool_calls) if (typeof t?.function?.arguments === "string") into.texts.push(t.function.arguments);
}
/** What a stream delivered so far: `texts` in the order they were written,
 *  `sealed` the bytes of encrypted reasoning. */
export const newDelivered = () => ({ texts: [], sealed: 0 });
/**
 * Add to `into` the answer text the SSE text `out` carries (whole lines, as
 * the relay writes them). A line that is not a parsable data frame adds
 * nothing. The relay collects what reached the buyer, for the delivered
 * estimate; an answer is bounded by the model's output cap.
 */
export function collectDelivered(out, into = newDelivered()) {
  if (typeof out !== "string" || !out.includes("data:")) return into;
  for (const line of out.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const raw = line.slice(5).trim();
    if (!raw || raw === "[DONE]" || raw[0] !== "{") continue;
    let f;
    try { f = JSON.parse(raw); } catch { continue; }
    if (Array.isArray(f?.choices)) for (const c of f.choices) { readDelta(c?.delta, into); readDelta(c?.message, into); }
    if (f?.delta !== undefined) readDelta(f.delta, into);
    if (f?.type === "content_block_start" && f.content_block?.type === "redacted_thinking") into.sealed += sealedBytes(f.content_block.data);
    if (f?.type === "response.output_item.done" && f.item?.type === "reasoning") into.sealed += sealedBytes(f.item.encrypted_content);
  }
  return into;
}
const REASONING_KEYS = ["reasoning", "reasoning_content", "reasoning_details"];
/**
 * The SSE text `out` (whole lines) without the reasoning its chat deltas carry,
 * which is added to `into`. A frame that held nothing else is dropped, as an
 * upstream told to exclude reasoning sends none; every other line is unchanged.
 */
export function hideReasoning(out, into) {
  if (typeof out !== "string" || !out.includes('"reasoning')) return out;
  const kept = [];
  let dropped = false;
  for (const line of out.split("\n")) {
    if (dropped && line.trim() === "") { dropped = false; continue; }
    dropped = false;
    let f = null;
    if (line.startsWith("data:") && line.includes('"reasoning')) { try { f = JSON.parse(line.slice(5)); } catch { f = null; } }
    if (!Array.isArray(f?.choices)) { kept.push(line); continue; }
    let said = Boolean(f.usage || f.error), found = false;
    for (const c of f.choices) {
      const d = c?.delta;
      if (d && typeof d === "object") {
        const hidden = {};
        for (const k of REASONING_KEYS) if (Object.hasOwn(d, k)) { hidden[k] = d[k]; delete d[k]; found = true; }
        readDelta(hidden, into);
      }
      if (c?.finish_reason || c?.error || Object.entries(d || {}).some(([k, v]) => k !== "role" && v != null && v !== "")) said = true;
    }
    if (!found) kept.push(line);
    else if (said) kept.push(`data: ${JSON.stringify(f)}`);
    else dropped = true;
  }
  return kept.join("\n");
}
/** The characters collectDelivered reads in `out`, sealed bytes included. */
export function deliveredTextChars(out) {
  const d = collectDelivered(out);
  return d.texts.reduce((n, t) => n + t.length, d.sealed);
}

/** The owed row's note. */
export function streamCapCutNote(req) {
  const cut = streamCapCutOf(req);
  return `${STREAM_CAP_CUT_NOTE}: our stream limit ended the answer; the undelivered part is owed (delivered usage ${cut?.basis === "reported" ? "reported" : "estimated"})`;
}
