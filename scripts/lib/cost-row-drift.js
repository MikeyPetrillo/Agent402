// The "stale high" half of the live cost-row check (scripts/test-gateway-model-ids.js).
//
// A private MODEL_COST row is graded against the dearest routable live
// endpoint of every servable model it OWNS (the models costFor() resolves to
// that row: its longest matching prefix). A row under that price lets the
// clamp through too many tokens (the guard's rule 4); a row well ABOVE it is
// the other failure: a metered quote priced at the row overcharges, and a
// flat tier whose bound sits under the row refuses a model it could serve.
//
// A catch-all family row ("vendor/") owns cheap and dear models alike, so it
// is graded against the DEAREST of them per unit: it is stale high only when
// it sits above every model it prices, never because one cheap member is far
// under it. A row that owns no servable model is not graded.
//
// Output is the row's key, the unit and the direction only: no rate and no
// percent, because a percent beside a public list price gives the row away
// and the workflow log and its issue are public.

import { maxOf } from "./spread-safe.js";
import { rowRateAt } from "../../src/upstream-costs.js";

/** Default tolerance: a row more than 15% above its dearest owned endpoint. */
export const STALE_HIGH_TOLERANCE = 0.15;

/** Record one servable model's dearest routable prices (per 1M tokens) under its row. */
export function noteOwnedPrice(owned, key, row, modelId, { prompt, completion }) {
  if (!key || !row) return;
  let e = owned.get(key);
  if (!e) { e = { row, models: new Set(), maxPrompt: -Infinity, maxCompletion: -Infinity }; owned.set(key, e); }
  e.models.add(modelId);
  if (Number.isFinite(prompt)) e.maxPrompt = Math.max(e.maxPrompt, prompt);
  if (Number.isFinite(completion)) e.maxCompletion = Math.max(e.maxCompletion, completion);
}

/**
 * Rows more than `tolerance` above the dearest endpoint of every servable
 * model they own, per unit. Returns [{ key, unit, pct, models }] where pct is
 * a whole percent above that price (null when the dearest owned price is 0).
 */
export function staleHighRows(owned, { tolerance = STALE_HIGH_TOLERANCE } = {}) {
  const out = [];
  for (const [key, e] of owned) {
    for (const [unit, max] of [["prompt", e.maxPrompt], ["completion", e.maxCompletion]]) {
      const row = Number(e.row?.[unit]);
      if (!Number.isFinite(row) || !Number.isFinite(max) || max < 0) continue;
      if (max === 0) { if (row > 0) out.push({ key, unit, pct: null, models: e.models.size }); continue; }
      if (row > max * (1 + tolerance) + 1e-9) out.push({ key, unit, pct: Math.round((row / max - 1) * 100), models: e.models.size });
    }
  }
  return out.sort((a, b) => a.key.localeCompare(b.key) || a.unit.localeCompare(b.unit));
}

// ---- the dearest price seen over a window ----------------------------------
// A model's endpoint list is not fixed: a provider leaves it for days and
// comes back (deepseek-v3.2, deepseek-chat-v3-0324 and deepseek-r1, 2026-11-25
// to 2026-12-06). Graded against one read, a row then has no stable value: set
// to cover the dear provider, it reads stale high while that provider is
// away; set to today's dearest, it reads under the day the provider returns,
// and #2080 opened and closed ten times. So rule 4b grades a row against the
// dearest price its owned models listed in any read of the last
// STALE_HIGH_WINDOW_DAYS (each run keeps its per-row maxima in the Actions
// cache, beside the paging state). A row is stale high only when it has sat
// above every price seen in that window. Rule 4 (a row under the live price)
// still reads the current list alone and pages at once.
//
// The history holds row keys and public list prices only, never a row's own
// rate. A history that is missing or malformed grades against this read
// alone, the stricter reading.

/** How long a listed price keeps a row from reading stale high. */
export const STALE_HIGH_WINDOW_DAYS = 14;
/** Reads kept per row key (four a day over the window, with slack). */
export const OWNED_HISTORY_MAX_READS = 64;

const finiteNonNeg = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0;

/** The usable reads of one row key from a saved history: [{ at, p, c }] inside the window, oldest first. */
function readsIn(history, key, { now, windowMs }) {
  const list = history && typeof history === "object" && history.rows && typeof history.rows === "object" && Object.hasOwn(history.rows, key) ? history.rows[key] : null;
  if (!Array.isArray(list)) return [];
  return list.filter((r) => r && typeof r === "object" && Number.isFinite(r.at) && r.at <= now + 60_000 && now - r.at <= windowMs
    && (finiteNonNeg(r.p) || finiteNonNeg(r.c))).sort((a, b) => a.at - b.at);
}

/**
 * Grade over the window: returns { graded, history, held, earlierReads }.
 * `graded` is `owned` with each row's maxima raised to the dearest price
 * seen in the window (for staleHighRows); `history` is the saved state with
 * this read added and anything outside the window dropped; `held` lists
 * [{ key, unit }] that this read alone would call stale high and the window
 * does not; `earlierReads` counts the earlier reads the window used.
 */
export function gradeOverWindow(previous, owned, { now = Date.now(), windowDays = STALE_HIGH_WINDOW_DAYS, tolerance = STALE_HIGH_TOLERANCE, maxReads = OWNED_HISTORY_MAX_READS } = {}) {
  const windowMs = windowDays * 86_400_000;
  const graded = new Map();
  const rows = {};
  let earlierReads = 0;
  for (const [key, e] of owned) {
    const earlier = readsIn(previous, key, { now, windowMs });
    earlierReads += earlier.length;
    const pastP = Math.max(-Infinity, maxOf(earlier.map((r) => r.p).filter(finiteNonNeg)));
    const pastC = Math.max(-Infinity, maxOf(earlier.map((r) => r.c).filter(finiteNonNeg)));
    graded.set(key, { ...e, maxPrompt: Math.max(e.maxPrompt, pastP), maxCompletion: Math.max(e.maxCompletion, pastC) });
    const mine = { at: now };
    if (finiteNonNeg(e.maxPrompt)) mine.p = e.maxPrompt;
    if (finiteNonNeg(e.maxCompletion)) mine.c = e.maxCompletion;
    rows[key] = [...earlier, ...(mine.p !== undefined || mine.c !== undefined ? [mine] : [])].slice(-maxReads);
  }
  // A row key this read did not grade keeps its reads until they age out.
  if (previous && typeof previous === "object" && previous.rows && typeof previous.rows === "object") {
    for (const key of Object.keys(previous.rows)) {
      if (owned.has(key)) continue;
      const earlier = readsIn(previous, key, { now, windowMs });
      if (earlier.length) rows[key] = earlier.slice(-maxReads);
    }
  }
  const now1 = new Set(staleHighRows(owned, { tolerance }).map((f) => `${f.key}|${f.unit}`));
  const win = new Set(staleHighRows(graded, { tolerance }).map((f) => `${f.key}|${f.unit}`));
  const held = [...now1].filter((k) => !win.has(k)).sort().map((k) => { const i = k.lastIndexOf("|"); return { key: k.slice(0, i), unit: k.slice(i + 1) }; });
  return { graded, history: { v: 1, rows }, held, earlierReads };
}

/** One public line per held finding: row key, unit and direction, no rate, percent or date. */
export function describeHeld(f) {
  return `${f.key} ${f.unit}: above this read's dearest endpoint, inside the dearest seen in the last ${STALE_HIGH_WINDOW_DAYS} days (held)`;
}

/** One public line per finding: key, unit and direction, no rate or percent. */
export function describeStaleHigh(f) {
  return `${f.key} ${f.unit}: stale high, above the dearest live endpoint of every servable model it owns (${f.models} model(s))`;
}

// ---- long-context tiers ---------------------------------------------------
// Some endpoints bill a higher price once a prompt passes a size (the live
// endpoint list carries it as pricing.overrides[{ min_prompt_tokens, prompt,
// completion }]). A private row prices that with its optional `tiers`
// (src/upstream-costs.js); a row without them prices every long prompt at its
// base rate, under what the upstream bills. Both functions below take prices
// per 1M tokens and return names and token counts only.

// ---- time-of-day prices ----------------------------------------------------
// Some endpoints bill by the hour of the day (pricing.overrides entries with
// utc_start/utc_end/utc_days and no prompt size), and the listed price is the
// one of the hour it is read in. Graded on that alone, a row under the dear
// hours failed in the morning and passed in the afternoon, every day (#2080).

/** One endpoint's prices for its other hours, per 1M tokens: [{ prompt, completion }].
 *  A unit a window does not name keeps the listed price. */
export function timeWindowPrices(pricing) {
  const list = Array.isArray(pricing?.overrides) ? pricing.overrides : [];
  const unit = (o, k) => Number(o[k] ?? pricing[k]) * 1e6;
  return list.filter((o) => o && typeof o === "object" && !(Number(o.min_prompt_tokens) > 0) && (o.utc_start !== undefined || o.utc_end !== undefined || o.utc_days !== undefined))
    .map((o) => ({ prompt: unit(o, "prompt"), completion: unit(o, "completion") }))
    .filter((o) => finiteNonNeg(o.prompt) && finiteNonNeg(o.completion));
}

/** One endpoint's long-context overrides, per 1M tokens: [{ minPromptTokens, prompt, completion }].
 *  A unit an override does not name is NaN (not overridden). */
export function overridesOf(pricing) {
  const list = Array.isArray(pricing?.overrides) ? pricing.overrides : [];
  return list.map((o) => ({ minPromptTokens: Number(o?.min_prompt_tokens), prompt: Number(o?.prompt) * 1e6, completion: Number(o?.completion) * 1e6 }))
    .filter((o) => Number.isFinite(o.minPromptTokens) && o.minPromptTokens > 0 && (Number.isFinite(o.prompt) || Number.isFinite(o.completion)));
}

/**
 * Where a row's tiers fall short of the upstream's long-context prices, for
 * prompts up to `admittedTokens` (the largest prompt the tier serving it can
 * admit). Checked at every upstream threshold, the live price there being the
 * dearest override any endpoint applies at that size; a step function only
 * changes at its thresholds, so that covers every size. Returns at most one
 * finding per unit, at the smallest size it starts:
 * [{ unit, kind: "missing" | "under", aboveTokens }]. "missing": the row has
 * no tiers at all; "under": its tiers do not reach the live price there.
 */
export function longContextGaps(row, overrides, admittedTokens = Infinity) {
  if (!row || !Array.isArray(overrides) || !overrides.length) return [];
  const sizes = [...new Set(overrides.map((o) => o.minPromptTokens))].filter((n) => n <= admittedTokens).sort((a, b) => a - b);
  const out = [];
  for (const unit of ["prompt", "completion"]) {
    for (const n of sizes) {
      const live = maxOf(overrides.filter((o) => o.minPromptTokens <= n).map((o) => o[unit]).filter(Number.isFinite));
      if (!Number.isFinite(live)) continue;
      const ours = Number(rowRateAt(row, n)?.[unit]);
      if (!(ours >= live - 1e-9)) {
        out.push({ unit, kind: Array.isArray(row.tiers) && row.tiers.length ? "under" : "missing", aboveTokens: n });
        break;
      }
    }
  }
  return out;
}

/** One public line per long-context finding: row key, unit, direction and the
 *  prompt size it starts at. No rate and no percent. */
export function describeLongContext(key, f) {
  return f.kind === "missing"
    ? `${key} ${f.unit}: long-context tier missing, upstream bills more from ${f.aboveTokens} prompt tokens`
    : `${key} ${f.unit}: under at >=${f.aboveTokens} prompt tokens (long-context tier below the upstream price)`;
}

// ---- price sort on a flat tier (rule 4) --------------------------------------
// A tier's `priceSortModels` (src/tools/llm-gateway-kit.js) names the models
// with a live endpoint inside the tier's bound and above their cost row.

/** What to do about a flat-tier model with an endpoint above its row. `reasons`
 *  are flatRowFit's, `listed` whether the tier's list already names the model.
 *  Names ids only: no rate, so the line may go in a public log. */
export function describeDearEndpoint({ tierSlug, id, reasons = [], listed = false }) {
  if (!reasons.length) return "its row is under the live listing: read the endpoints and correct the row";
  const other = reasons.filter((r) => r !== "not_sorted");
  if (other.length) return `${other.join(", ")}: a price sort cannot help, no endpoint this call needs fits its row; it needs a cost row of its own`;
  if (listed) return "listed in priceSortModels but the price sort is not sent (OPENROUTER_PROVIDER_SORT)";
  return `to accept it, add { id: "${id.split(":")[0]}", dearEndpoint: "<endpoint tag>", read: "<today>" } to priceSortModels of "${tierSlug}" in src/tools/llm-gateway-kit.js (cheaper hosts are then preferred), or correct its cost row`;
}

/** The `priceSortModels` entries a tier no longer needs: no live model under
 *  the id (or a tagged variant) has an endpoint above its row there. `readings`
 *  are `{ id, read, above }`, one per live model the tier admits; an entry with
 *  a model whose endpoints could not be read is never called removable. */
export function removablePriceSorts(entries, readings) {
  return (entries || []).filter((e) => {
    const mine = (readings || []).filter((r) => r.id.split(":")[0] === e.id);
    return mine.every((r) => r.read === true && r.above !== true);
  });
}
