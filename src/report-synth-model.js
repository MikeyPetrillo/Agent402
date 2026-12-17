// The synthesis model of the report products, one decision for every kit.
//
// The kits write with REPORT_SYNTH_MODEL while the private cost table carries
// a row of that exact id (src/upstream-costs.js; a required row, so a table
// without it reads "partial"). The table's lookup is by longest prefix, so the
// prior model's row would answer for the newer id too; the gate therefore
// asks for the row by its own name. Without that row every kit keeps writing
// with REPORT_SYNTH_PRIOR_MODEL, the model it used before: a report is never
// run on a model whose cost this server cannot name.
//
// The table is read on each call, so a run reports the model it was sent to
// (`meta.synthesis_model`) and a table edit needs no code change.
import { upstreamCosts } from "./upstream-costs.js";

export const REPORT_SYNTH_MODEL = "anthropic/claude-opus-5.5";
export const REPORT_SYNTH_PRIOR_MODEL = "anthropic/claude-opus-5";

/** The grounded web search and read that the fund, dossier, token risk and
 *  research reports run before synthesis: one id for every kit, so a model
 *  change is one edit. gemini-3.8-flash since 2026-12-15 (gemini-3.6-flash
 *  carries an upstream expiration date, 2027-01-28). It reasons by default,
 *  so each search call passes reasoning:low. */
export const REPORT_GROUND_MODEL = "google/gemini-3.8-flash";

/** Both ids a kit may send a synthesis to, for the live-catalog guard. */
export const REPORT_SYNTH_MODELS = Object.freeze([REPORT_SYNTH_MODEL, REPORT_SYNTH_PRIOR_MODEL]);

/** True while the table has a row named exactly `id` (never a broader prefix). */
export function hasOwnCostRow(id) {
  const want = String(id || "").toLowerCase();
  return upstreamCosts().models.some(([prefix]) => prefix === want);
}

/** The model a report synthesis is sent to on this call. */
export function reportSynthModel() {
  return hasOwnCostRow(REPORT_SYNTH_MODEL) ? REPORT_SYNTH_MODEL : REPORT_SYNTH_PRIOR_MODEL;
}
