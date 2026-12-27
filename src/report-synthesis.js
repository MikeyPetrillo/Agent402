// Shared by the report kits: the chat call, a leg runner that never throws,
// and length handling. A synthesis call that stops for length ships a
// report cut mid-sentence. The model is asked once more to finish inside the
// budget; a second long stop is trimmed to its last complete block and says
// so, rather than ending on a half sentence.

import { fetchOpenRouter, throwUpstreamError, reasoningOffFor } from "./tools/llm-gateway-kit.js";
import { ATTRIBUTION, KIND, secondsOf } from "./upstream-deadline.js";
import { reportStepMs, reportTimeLeftMs, minStepFor } from "./report-deadline.js";

export const stoppedForLength = (d) => String(d?.choices?.[0]?.finish_reason || "").toLowerCase() === "length";
export const textOf = (d) => (d?.choices?.[0]?.message?.content || "").trim();
export const costOf = (d) => Number(d?.usage?.cost) || 0;

/** The `reasoning` field of a report call that wants the least reasoning
 *  the model allows (synthesis, planning): `{ enabled: false }` where the
 *  model can switch reasoning off, else its lowest listed effort (Claude Opus
 *  5.5, the report model, has reasoning mandatory and answers `enabled:
 *  false` with a 400). Low is the cheapest setting that model accepts;
 *  omitting the field runs it at its default (high), several times the
 *  reasoning tokens. Reasoning tokens count inside max_tokens there (no
 *  reasoningOutsideMaxTokens flag), so each tier's cap still bounds the
 *  run's worst case; the cap leaves room for the answer at low effort. */
export function reportReasoning(model) {
  return reasoningOffFor(model);
}

/** A body's `reasoning: { enabled: false }` made acceptable to its model
 *  (reportReasoning), so a call site that still writes the old field cannot
 *  send a mandatory-reasoning model a request it refuses. */
export function fitReportReasoning(body) {
  return body?.reasoning?.enabled === false ? { ...body, reasoning: reportReasoning(body.model) } : body;
}

/** One chat call for a report kit. usage.include returns `usage.cost`, which
 *  meters the run and never reaches the buyer; `user` scopes upstream abuse
 *  controls to the payer. A non-2xx answer throws the gateway's error.
 *  Inside a report run (src/report-deadline.js) the call's timeout is held to
 *  the time the run has left, and a call the run has no useful time left for
 *  is a 504 before anything is sent (and before the settle point). */
export async function reportChat(body, timeoutMs, user) {
  const ms = reportStepMs(timeoutMs);
  const res = await fetchOpenRouter({ ...fitReportReasoning(body), ...(user ? { user } : {}), usage: { include: true } }, { timeoutMs: ms });
  if (!res.ok) await throwUpstreamError(res);
  return res.json();
}

/** Run one data leg without throwing: { ok: true, data } or
 *  { ok: false, error, status, attribution?, hint? }. `work` is a promise or a
 *  function returning one (a function's synchronous throw is a failed leg
 *  too). Past `timeoutMs` the leg fails with a 504 naming OUR limit (its
 *  attribution "ours", kind our-deadline: our limit passing says nothing about
 *  the source); the timer is cleared either way. A failed leg carries the
 *  attribution and kind its error carried (src/upstream-deadline.js). */
export async function settleWithin(work, timeoutMs) {
  let timer = null;
  try {
    const p = typeof work === "function" ? work() : work;
    const data = timeoutMs
      ? await Promise.race([p, new Promise((_, r) => { timer = setTimeout(() => r(Object.assign(new Error(`our ${secondsOf(timeoutMs)} s limit for this step passed`), { statusCode: 504, attribution: ATTRIBUTION.OURS, hint: KIND.OUR_DEADLINE })), timeoutMs); })])
      : await p;
    return { ok: true, data };
  } catch (e) {
    return {
      ok: false, error: e?.message || String(e), status: Number.isInteger(e?.statusCode) ? e.statusCode : null,
      ...(typeof e?.attribution === "string" ? { attribution: e.attribution } : {}),
      ...(typeof e?.hint === "string" ? { hint: e.hint } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

export const lengthRetryNote = (words) =>
  `\n\nYour previous draft ran past the length budget and was cut off before its last section. Write the complete report again${words ? ` in under ${String(words).replace(/^~/, "")} words` : ", shorter"}: finish every numbered item and every section, and leave nothing half-written.`;

/** Drop a trailing block that does not end cleanly (a sentence, a table row,
 *  a list item, a fenced block), so a cut report ends at a boundary. */
export function trimToCompleteBlock(text) {
  const t = String(text || "").trimEnd();
  if (!t) return t;
  const lastLine = t.slice(t.lastIndexOf("\n") + 1).trim();
  if (/[.!?:)"'`|\]]$/.test(lastLine) || /^(```|---|\|.*\|)$/.test(lastLine)) return t;
  const cut = t.lastIndexOf("\n\n");
  return cut > 0 ? t.slice(0, cut).trimEnd() : t;
}

export const SHORTENED_NOTE = "_This report was shortened to fit its length budget; every section above is complete and the data appendix is whole._";

/**
 * run(note) performs the synthesis call with `note` appended to the prompt.
 * Returns { sd, calls, cutShort, tookMs }: `calls` carries every response (for
 * cost), `cutShort` is true when the final answer still stopped for length,
 * `tookMs` is how long the first call took (the rewrite of unsupported
 * figures, src/report-rewrite.js, runs only when the run has that long left).
 * Inside a report run (src/report-deadline.js) the re-run is made only when
 * the time left can hold another call as long as the first one took (and at
 * least a useful step): otherwise the first answer is trimmed to its last
 * complete block and marked, rather than paying for a call the run cannot
 * finish.
 */
export async function completeSynthesis(run, words, { now = Date.now } = {}) {
  const t0 = now();
  const first = await run("");
  const took = Math.max(0, now() - t0);
  if (!stoppedForLength(first)) return { sd: first, calls: [first], cutShort: false, tookMs: took };
  if (reportTimeLeftMs() < Math.max(took, minStepFor(took))) return { sd: first, calls: [first], cutShort: true, rerunSkipped: true, tookMs: took };
  const again = await run(lengthRetryNote(words));
  const sd = textOf(again) ? again : first;
  return { sd, calls: [first, again], cutShort: stoppedForLength(sd), tookMs: took };
}

/** Model prose with a leading level-one title removed. A kit that builds its
 *  own `# Title` header in code puts the prose under it, and the model often
 *  opens with its own title too, so the served report read the title twice.
 *  Only a first line that is a level-one heading goes (and the blank lines
 *  after it); a section heading (##) and every later line are kept. */
export function stripLeadingTitle(text) {
  const t = String(text ?? "").replace(/^\s+/, "");
  const m = /^#[ \t]+[^\n]*(?:\n|$)/.exec(t);
  return m ? t.slice(m[0].length).replace(/^\s+/, "") : t;
}

/** The prose to ship: trimmed and marked when the final answer was cut. */
export function proseOf(sd, cutShort) {
  const text = textOf(sd);
  if (!cutShort || !text) return text;
  return `${trimToCompleteBlock(text)}\n\n${SHORTENED_NOTE}`;
}
