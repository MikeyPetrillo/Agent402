// batch-kit - `POST /api/batch`: one catalog tool run on many inputs for one
// payment. OFF unless BATCH_JOBS=on (exactly): unset, the tool is in no
// listing and its route answers a free 503 not-offered ahead of every gate.
//
// THE PRICE is quoted up front from the body, before anything runs: the named
// tool's own list price times the number of inputs (no discount, no premium),
// in whole micro-dollars. The 402 quotes it (`quote`), the paid request is
// priced again from the same body, so a payment signed for fewer inputs is a
// 402 at the true amount and nothing runs. A body the handler cannot read is
// quoted the list price and refused 400, uncharged.
//
// WHAT IS CHARGED. A 200 carries every input's answer, complete. Any input
// that fails fails the call, the way a bundle product does
// (src/tools/bundle-kit.js): inputs the caller sent wrong answer one 422
// naming each of them, a failure on the source's side answers 502 or 503.
// Every rail settles only a final 200 (x402 runs the handler first and
// cancels settlement on a status of 400 or above; credits debit on a final
// 200; the card and Tempo pull gates capture after it), so an input that was
// not delivered is never charged: there is no partial charge and so nothing
// to refund. The answer as a whole is bounded (BATCH_MAX_ANSWER_BYTES): past
// it the call is a 422 asking for fewer inputs, uncharged.
//
// WHICH TOOLS. Any catalog tool with one fixed price above zero that is not
// free through proof of work (those stay free one call at a time), whose
// answer is JSON (no `mimeType`), and that is none of: priced per request
// (`quote`, `tierQuote`, metered), model-backed, settled first
// (SETTLE_FIRST_SLUGS, handed over by server.js), a slow or async route
// (`asyncProfileOf`), identity-bound, credits-only, x402-EVM-only, refusing
// unsettled wallets, or with an effect that outlives the answer
// (`hasLastingEffect`). The list is decided once, when server.js hands over
// the catalog (`configureBatch`), and `eligibleBatchSlugs()` reads it.
//
// HOW AN INPUT RUNS. Through the tool's own handler, in process (its own
// validation, keys, pacing and source credits), as a step of the batch's
// answer (`runAsStep`: its own refusal makes no charge claim; the batch's
// refusal makes it once). At most BATCH_CONCURRENCY at once, all of them
// under one ceiling (BATCH_CEILING_MS, `withBudgetCeiling`: every upstream
// read is cut off by then). Once a source rate-limits one input, no further
// input is started. Each handler gets a request of its own with no payment
// on it (headers empty, the caller's address kept), so no item can touch the
// batch's own settlement.
import { mapLimit } from "./map-limit.js";
import { withBudgetCeiling } from "../upstream-deadline.js";
import { notChargedHere, runAsStep } from "../not-charged.js";
import { isComputePayable } from "../pow.js";
import { hasLastingEffect } from "../lasting-effect-slugs.js";
import { asyncProfileOf } from "../slow-routes.js";

export const BATCH_SLUG = "batch";
export const BATCH_ROUTE = "POST /api/batch";
export const BATCH_CONCURRENCY = 3;
export const BATCH_CEILING_MS = 45_000;
export const BATCH_MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/** The most inputs one call takes: BATCH_MAX_ITEMS (whole number, 1 to BATCH_ITEMS_CEILING), default 20. */
export const BATCH_ITEMS_DEFAULT = 20;
export const BATCH_ITEMS_CEILING = 100;
const LIST_PRICE = "$0.001";

/** True only for BATCH_JOBS=on exactly. */
export function batchJobsEnabled(env = process.env) { return String(env.BATCH_JOBS || "") === "on"; }
export function batchMaxItems(env = process.env) {
  const n = Number(env.BATCH_MAX_ITEMS);
  return Number.isInteger(n) && n >= 1 && n <= BATCH_ITEMS_CEILING ? n : BATCH_ITEMS_DEFAULT;
}
export function batchNotOffered() {
  return Object.assign(new Error("This tool is not currently offered on this server."), { statusCode: 503, notOffered: true });
}

const bad = (message, statusCode = 400, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const statusOf = (e) => (Number.isInteger(e?.statusCode) ? e.statusCode : 502);
const microOf = (price) => { const n = Number(String(price ?? "").replace(/[^0-9.]/g, "")); return Number.isFinite(n) && n > 0 ? Math.round(n * 1e6) : 0; };
const usdOfMicro = (m) => m / 1e6;

/** Why a catalog def cannot be batched, or null when it can. `settleFirst`: the settle-first slugs. */
export function batchRefusalOf(def, { settleFirst = new Set() } = {}) {
  if (!def || typeof def !== "object" || typeof def.slug !== "string") return "not a tool";
  if (def.slug === BATCH_SLUG) return "the batch itself";
  if (typeof def.handler !== "function") return "no handler";
  if (typeof def.quote === "function" || typeof def.tierQuote === "function" || def.metered) return "priced per request";
  if (!microOf(def.price)) return "no fixed price above zero";
  if (isComputePayable(def)) return "free through proof of work: call it directly";
  if (def.mimeType && !/json/i.test(String(def.mimeType))) return "answers bytes";
  if (def.modelBacked) return "model-backed";
  if (settleFirst.has(def.slug)) return "settled before its upstream work";
  if (asyncProfileOf(def)) return "a slow route";
  if (def.identityBound) return "identity-bound";
  if (def.creditsOnly) return "credits only";
  if (def.x402EvmOnly) return "x402 EVM only";
  if (def.refusesUnsettledWallet) return "refuses unsettled wallets";
  if (hasLastingEffect(def.slug)) return "its effect outlives the answer";
  return null;
}

let eligible = new Map(); // slug -> def
let refused = new Map(); // slug -> why it cannot be batched
let maxUnitMicro = 0;

/** server.js hands over the catalog once it is built (before the quote ranges are read). */
export function configureBatch({ catalog, settleFirst = new Set() } = {}) {
  eligible = new Map();
  refused = new Map();
  for (const def of Object.values(catalog || {})) {
    const why = batchRefusalOf(def, { settleFirst });
    if (why === null) { if (!eligible.has(def.slug)) eligible.set(def.slug, def); } else if (typeof def?.slug === "string") refused.set(def.slug, why);
  }
  const units = [...eligible.values()].map((d) => microOf(d.price));
  maxUnitMicro = units.length ? Math.max(...units) : 0;
  const minUnitMicro = units.length ? Math.min(...units) : microOf(LIST_PRICE);
  for (const t of BATCH_TOOLS_ALL) {
    t.quoteMinUsd = usdOfMicro(minUnitMicro);
    t.quoteMaxUsd = usdOfMicro(maxUnitMicro * batchMaxItems());
  }
  return eligible.size;
}
export const eligibleBatchSlugs = () => [...eligible.keys()].sort();

/** The batch a body names: { def, inputs, unitMicro, totalMicro } or a 400. */
export function readBatch(body, { env = process.env, refusalOf = (slug) => refused.get(slug) || null } = {}) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const slug = typeof b.slug === "string" ? b.slug.trim() : "";
  if (!slug) throw bad('"slug" is required: the catalog tool to run on every input');
  const def = eligible.get(slug);
  if (!def) {
    const why = typeof refusalOf === "function" ? refusalOf(slug) : null;
    throw bad(`"${slug.slice(0, 80)}" cannot run as a batch${why ? ` (${why})` : ""}; a batch runs a tool with one fixed price that answers JSON`, 400, { error: "not_batchable" });
  }
  const max = batchMaxItems(env);
  if (!Array.isArray(b.inputs) || !b.inputs.length) throw bad('"inputs" is required: a list of the inputs to run the tool on, each an object');
  if (b.inputs.length > max) throw bad(`"inputs" holds at most ${max} inputs in one batch`);
  for (const [i, x] of b.inputs.entries()) if (!x || typeof x !== "object" || Array.isArray(x)) throw bad(`"inputs[${i}]" must be an object of the tool's own input fields`);
  const unitMicro = microOf(def.price);
  return { def, inputs: b.inputs, unitMicro, totalMicro: unitMicro * b.inputs.length };
}

/** The quote: inputs times the tool's list price; a body that cannot be read quotes the list price (the handler refuses it, uncharged). */
export function batchQuote(body) {
  try { return usdOfMicro(readBatch(body).totalMicro); } catch { return usdOfMicro(microOf(LIST_PRICE)); }
}

const itemRequestOf = (req) => ({ headers: {}, query: {}, ip: req && typeof req === "object" ? req.ip : undefined, batchItem: true });

export function makeBatchHandler(deps = {}) {
  const enabled = deps.enabled || batchJobsEnabled;
  return async (input, req) => {
    if (!enabled()) throw batchNotOffered();
    const { def, inputs, unitMicro, totalMicro } = readBatch(input, deps.refusalOf ? { refusalOf: deps.refusalOf } : {});
    let refusing = false;
    const results = await withBudgetCeiling(deps.ceilingMs || BATCH_CEILING_MS, () => mapLimit(inputs, BATCH_CONCURRENCY, async (one, index) => {
      if (refusing) return { ok: false, notStarted: true, index };
      try {
        const value = await runAsStep(() => def.handler(structuredClone(one), itemRequestOf(req)));
        if (value && typeof value === "object" && value.__binary) return { ok: false, index, error: bad("the tool answered bytes", 502) };
        return { ok: true, index, value };
      } catch (e) {
        if (e?.throttled === true || e?.upstreamStatus === 429 || statusOf(e) === 429) refusing = true;
        return { ok: false, index, error: e };
      }
    }));
    const notDone = results.filter((r) => !r.ok);
    if (notDone.length) {
      const failed = notDone.filter((r) => !r.notStarted);
      const callers = failed.filter((r) => statusOf(r.error) < 500 && statusOf(r.error) !== 429);
      if (callers.length) {
        const named = callers.slice(0, 10).map((r) => `inputs[${r.index}] (${String(r.error?.message || "refused").slice(0, 200)})`).join("; ");
        throw bad(`${callers.length} of ${inputs.length} input(s) could not be run: ${named}. Fix or remove them and send again; a batch is answered whole or not at all.${notChargedHere()}`, 422, { attribution: "caller", failedInputs: callers.map((r) => r.index) });
      }
      const worst = failed.map((r) => statusOf(r.error)).sort((a, b) => b - a)[0] || 503;
      const retryAfter = failed.map((r) => r.error?.retryAfter).filter(Number.isInteger).sort((a, b) => b - a)[0];
      throw bad(`${notDone.length} of ${inputs.length} input(s) could not be completed on the source's side; a batch is answered whole or not at all.${notChargedHere()} Retry later.`, worst === 429 ? 503 : worst >= 500 ? worst : 502, { attribution: "upstream", ...(Number.isInteger(retryAfter) ? { retryAfter } : {}) });
    }
    const answer = {
      slug: def.slug,
      items: inputs.length,
      complete: true,
      pricing: { perItemUsd: usdOfMicro(unitMicro), items: inputs.length, priceUsd: usdOfMicro(totalMicro), rule: "the tool's list price times the inputs" },
      results: results.map((r) => ({ index: r.index, answer: r.value })),
    };
    if (Buffer.byteLength(JSON.stringify(answer), "utf8") > (deps.maxAnswerBytes || BATCH_MAX_ANSWER_BYTES)) {
      throw bad(`The answers to these ${inputs.length} inputs are larger than one batch answer holds; send fewer inputs per batch.${notChargedHere()}`, 422, { error: "batch_answer_too_large" });
    }
    return answer;
  };
}

const example = { slug: "archive-snapshot", inputs: [{ url: "https://example.com" }, { url: "https://example.org" }] };

const def = {
  route: BATCH_ROUTE,
  name: "Batch (one tool, many inputs)",
  slug: BATCH_SLUG,
  category: "agent",
  price: LIST_PRICE,
  quote: batchQuote,
  quoteBasis: (body) => { try { const r = readBatch(body); return { tool: r.def.slug, items: r.inputs.length }; } catch { return null; } },
  quoteFormula: "the named tool's list price times the number of inputs",
  description: `Run one catalog tool on up to ${BATCH_ITEMS_DEFAULT} inputs for one payment: name the tool's slug and send its inputs as a list. Priced up front from the body: the tool's own list price times the number of inputs, quoted in the 402 before anything runs. Answered whole: every input's answer in input order, or, when any input fails, one error naming the failed inputs, and a failed batch is not charged. For tools with one fixed price that answer JSON; tools free through proof of work, priced per request, model-backed or with a lasting effect are called one at a time.`,
  tags: ["batch", "bulk", "many inputs", "one payment", "jobs"],
  discovery: {
    bodyType: "json",
    inputSchema: {
      type: "object",
      required: ["slug", "inputs"],
      properties: {
        slug: { type: "string", description: "The catalog tool to run on every input (its slug, as /api/pricing lists it)." },
        inputs: { type: "array", minItems: 1, maxItems: BATCH_ITEMS_DEFAULT, items: { type: "object" }, description: "The inputs, each an object of the tool's own input fields." },
      },
    },
    input: example,
    example,
    startingInput: { slug: "archive-snapshot", inputs: [{ url: "https://example.com" }] },
  },
  handler: makeBatchHandler(),
};

export const BATCH_TOOLS_ALL = [def];
/** The tools this server lists: none unless BATCH_JOBS=on. */
export function batchToolsEnabled(env = process.env) { return batchJobsEnabled(env) ? BATCH_TOOLS_ALL : []; }
