// One automatic rewrite of a report whose fact-check found figures it could
// not trace (src/report-grounding.js verdict "unsupported_numbers").
//
// Every report kit that runs the check calls rewriteUnsupported() once, after
// its first check. The writer is shown its own draft, told which figures the
// check did not find, and asked to write the report again with each of them
// corrected from the material or removed; the rewrite is checked the same
// way, and the kit ships whichever of the two the check finds fewer
// untraceable figures in. The report is never withheld for it: a rewrite that
// fails, is cut short, comes back gutted, drops a section or is no better leaves the first
// draft in place, and the report's `grounding` field (and the sentence a
// person reads, groundingNote) says how many figures could not be confirmed.
//
// BOUNDS. One rewrite per run, never a second. It is made only when both
// hold, and skipped otherwise:
//   - cost: what the run has spent so far plus the most the rewrite can cost
//     (rewriteCostBoundUsd) is within the tier's own upstream ceiling
//     (`maxUpstreamUsd`). The buyer's price never changes; the ceiling the
//     price was set against holds.
//   - time: the report run's deadline (src/report-deadline.js) has room for
//     another call as long as the first one took, the rule the length re-run
//     follows (completeSynthesis).
// A rewrite call that throws (an upstream error, a limit of ours) is
// swallowed: on a run whose payment settled before its work, the report that
// was already written is the answer. Only a buyer who hung up is rethrown.
//
// THE COST BOUND reads the first call's own usage (prompt tokens P,
// completion tokens C, cost c) and assumes only that a prompt token costs no
// more than a completion token. The rewrite sends A prompt tokens (the first
// prompt, the draft and the note) and may write at most B (its max_tokens,
// rewriteMaxTokens), so it costs at most
//     c * max(B / C, (A + B) / (P + C))
// (the two ends of every price pair that explains c), times a margin. A
// first call that reports no token counts or no cost gives no bound, and the
// rewrite is skipped.
//
// REPORT_REWRITE=off turns the rewrite off (every report then ships its
// first draft, as before); the check and its field are unchanged.
//
// What each run records (the `rewrite` object on its `grounding` field):
//   state: "not_needed" | "kept" | "discarded" | "skipped" | "failed"
//   firstVerdict, firstUnsupportedCount, finalVerdict, finalUnsupportedCount,
//   derivedSupported (figures the final check cleared by a derivation).
// Why a rewrite was skipped is counted here (rewriteStats) and logged, and
// is not part of the answer.
import { reportTimeLeftMs, minStepFor } from "./report-deadline.js";
import { neutralizeQuoteMarkers } from "./report-grounding.js";
import { proseOf, textOf } from "./report-synthesis.js";

export const REWRITE_COST_MARGIN = 1.15;
export const REWRITE_OUTPUT_GROWTH = 1.25;   // the rewrite may write this much of the first answer's tokens
export const REWRITE_OUTPUT_FLOOR = 1024;    // and never fewer than this, the tier's cap allowing
export const REWRITE_OUTPUT_PAD = 256;
export const REWRITE_CHARS_PER_TOKEN = 2.5;  // a low figure, so the added prompt is counted high
export const REWRITE_MIN_KEEP_SHARE = 0.6;   // a rewrite shorter than this share of the draft is gutted
export const REWRITE_FIGURES_NAMED = 25;

export function reportRewriteEnabled(env = process.env) {
  return String(env.REPORT_REWRITE || "").trim().toLowerCase() !== "off";
}

const stats = { runs: 0, not_needed: 0, kept: 0, discarded: 0, failed: 0, skipped: 0, skippedBy: { off: 0, cost: 0, time: 0, no_usage: 0, no_cap: 0, cut_short: 0 } };
/** Counts of what the rewrite did since the process started. */
export function rewriteStats() { return JSON.parse(JSON.stringify(stats)); }
export function resetRewriteStatsForTest() { for (const k of Object.keys(stats)) { if (k === "skippedBy") for (const r of Object.keys(stats.skippedBy)) stats.skippedBy[r] = 0; else stats[k] = 0; } }

const tokensOf = (d, k) => { const n = Number(d?.usage?.[k]); return Number.isFinite(n) && n > 0 ? n : null; };
const costOfCall = (d) => { const n = Number(d?.usage?.cost); return Number.isFinite(n) && n > 0 ? n : null; };

/** The most tokens the rewrite may write: a little more than the first answer
 *  took (its reasoning included), inside the tier's own cap. */
export function rewriteMaxTokens(first, tierMaxTokens) {
  const cap = Math.max(1, Math.trunc(Number(tierMaxTokens) || 0));
  const c = tokensOf(first, "completion_tokens");
  if (c == null) return cap;
  return Math.min(cap, Math.max(REWRITE_OUTPUT_FLOOR, Math.ceil(c * REWRITE_OUTPUT_GROWTH) + REWRITE_OUTPUT_PAD));
}

/** The most the rewrite can cost (see the header), or null when the first
 *  call's usage gives no bound. `addedChars` is the draft and the note. */
export function rewriteCostBoundUsd(first, { addedChars = 0, maxTokens } = {}) {
  const c = costOfCall(first), p = tokensOf(first, "prompt_tokens"), out = tokensOf(first, "completion_tokens");
  const b = Number(maxTokens);
  if (c == null || p == null || out == null || !(b > 0)) return null;
  const a = p + Math.ceil(Math.max(0, Number(addedChars) || 0) / REWRITE_CHARS_PER_TOKEN) + 64;
  return c * Math.max(b / out, (a + b) / (p + out)) * REWRITE_COST_MARGIN;
}

/** What the writer is told: the figures the check did not find, each with the
 *  words around it, and what to do with them. */
export function rewriteNote(grounding) {
  const list = (Array.isArray(grounding?.unsupported) ? grounding.unsupported : []).slice(0, REWRITE_FIGURES_NAMED)
    .map((u, i) => `${i + 1}. ${neutralizeQuoteMarkers(String(u?.text || "")).slice(0, 60)}${u?.context ? ` (in: "${neutralizeQuoteMarkers(String(u.context)).replace(/"/g, "'").slice(0, 160)}")` : ""}`);
  const n = Number(grounding?.unsupportedCount) || list.length;
  return `An automatic check compared every figure in your draft with the material you were given and could not find ${n === 1 ? "this figure" : `these ${n} figures`} there${n > list.length ? ` (the first ${list.length} are listed)` : ""}:
${list.join("\n")}

Write the complete report again, in the same format, with the same sections and the same citations, and change only what these figures need. For each one: if the material gives the figure you meant, write that figure exactly as the material gives it; otherwise remove the figure and say the point in words with no number. Use ONLY the material you were given. Do not calculate a new figure (no average, total, difference, percentage or rounded value of your own), and do not add any figure the material does not write. Leave every other sentence as it is. Do not mention this check or the rewrite.`;
}

// A rewrite that lost a section of the draft (or is an answer about the
// report, not the report) is not kept.
const headingsIn = (text) => (String(text || "").match(/^#{1,6}[ \t]+\S/gm) || []).length;

/**
 * The one rewrite. Resolves { kept, spentUsd, rewrite, ...result } where
 * `result` is what `finish` answered for the text that ships.
 *
 *   first        the first draft's finished form: { prose, grounding, ... }
 *   draftText    the writer's own text of that draft (the assistant turn)
 *   sd           the model response that draft came from (its usage and cost)
 *   tookMs       how long that call took (completeSynthesis `tookMs`)
 *   prompt       the first prompt (the user turn)
 *   spentUsd     what the run has spent upstream so far
 *   capUsd       the tier's upstream ceiling (maxUpstreamUsd), less anything
 *                the run still has to spend after this step
 *   maxTokens    the tier's synthesis cap
 *   timeoutMs    the synthesis call's own timeout
 *   call(messages, max_tokens)  one chat call, resolving the response
 *   finish(text) the kit's own steps from a model text to { prose, grounding }
 *                (or null/throws when the text cannot be used)
 *   slug         for the log line
 */
export async function rewriteUnsupported({ first, draftText, sd, tookMs = null, prompt, spentUsd = 0, capUsd = null, maxTokens, timeoutMs = null, call, finish, slug = "report", env = process.env, log = console.log } = {}) {
  const g0 = first?.grounding;
  const record = (state, final = g0) => ({
    state, firstVerdict: g0?.verdict ?? "unchecked", firstUnsupportedCount: Number(g0?.unsupportedCount) || 0,
    finalVerdict: final?.verdict ?? "unchecked", finalUnsupportedCount: Number(final?.unsupportedCount) || 0, derivedSupported: Number(final?.derivedSupported) || 0,
  });
  const done = (state, result, added, why = null) => {
    stats.runs++; stats[state]++;
    if (state === "skipped" && why) stats.skippedBy[why] = (stats.skippedBy[why] || 0) + 1;
    const rewrite = record(state, result?.grounding);
    if (state !== "not_needed") { try { log(`[report-rewrite] ${slug} ${state}${why ? ` (${why})` : ""}: ${rewrite.firstUnsupportedCount} -> ${rewrite.finalUnsupportedCount} figures not found`); } catch { /* a log never fails a report */ } }
    if (result?.grounding && typeof result.grounding === "object") result.grounding.rewrite = rewrite;
    return { ...result, kept: state === "kept", spentUsd: added, rewrite };
  };
  if (!g0 || g0.verdict !== "unsupported_numbers" || !(Number(g0.unsupportedCount) > 0)) return done("not_needed", first, 0);
  if (!reportRewriteEnabled(env)) return done("skipped", first, 0, "off");
  // A draft that was cut for length is not written a third time.
  if (String(sd?.choices?.[0]?.finish_reason || "").toLowerCase() === "length") return done("skipped", first, 0, "cut_short");
  const cap = Number(capUsd);
  if (!(cap > 0)) return done("skipped", first, 0, "no_cap");
  const note = rewriteNote(g0);
  const max = rewriteMaxTokens(sd, maxTokens);
  const bound = rewriteCostBoundUsd(sd, { addedChars: String(draftText || "").length + note.length, maxTokens: max });
  if (bound == null) return done("skipped", first, 0, "no_usage");
  if ((Number(spentUsd) || 0) + bound > cap) return done("skipped", first, 0, "cost");
  const took = Number(tookMs) > 0 ? Number(tookMs) : 0;
  if (reportTimeLeftMs() < Math.max(took, minStepFor(took || timeoutMs))) return done("skipped", first, 0, "time");
  let again = null, added = 0;
  try {
    again = await call([{ role: "user", content: prompt }, { role: "assistant", content: String(draftText || "") }, { role: "user", content: note }], max);
    added = costOfCall(again) || 0;
    const text = String(again?.choices?.[0]?.message?.content || "").trim();
    const cut = String(again?.choices?.[0]?.finish_reason || "").toLowerCase() === "length";
    const second = text && !cut ? await finish(text) : null;
    const g1 = second?.grounding;
    const usable = second && second.prose && g1 && g1.verdict !== "unchecked"
      && String(second.prose).length >= REWRITE_MIN_KEEP_SHARE * String(first.prose || "").length
      && headingsIn(second.prose) >= headingsIn(first.prose)
      && (Number(g1.unsupportedCount) || 0) < (Number(g0.unsupportedCount) || 0);
    return usable ? done("kept", second, added) : done("discarded", first, added);
  } catch (e) {
    // The buyer hung up and the charge was cancelled (src/hangup-settlement.js):
    // that is the run's answer, not a failed rewrite.
    if (e?.clientGone === true || Number(e?.statusCode) === 499) throw e;
    return done("failed", first, added);
  }
}

/**
 * A report kit's prose step, whole: the first draft finished and checked
 * (`finish`), a draft with nothing in it thrown as the kit's own error
 * (`empty()`), then the one rewrite above. Resolves what `finish` answered
 * for the text that ships, with `spentUsd` (the rewrite's own cost, to add to
 * the run's) and `rewrite` (the record).
 */
export async function checkedReportProse({ sd, cutShort = false, tookMs = null, prompt, finish, empty, ...rest }) {
  const first = await finish(proseOf(sd, cutShort));
  if (!first?.prose) throw empty();
  return rewriteUnsupported({ first, draftText: textOf(sd), sd, tookMs, prompt, finish, ...rest });
}
