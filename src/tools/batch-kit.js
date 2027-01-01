// batch-kit - `POST /api/batch`: one catalog tool run on many inputs for one
// payment. OFF unless BATCH_JOBS=on (exactly): unset, the tool is in no
// listing and its route answers a free 503 not-offered ahead of every gate.
//
// THE PRICE is quoted up front from the body, before anything runs: the named
// tool's own list price times the number of inputs, less the batch discount
// (BATCH_DISCOUNT_BPS, default 1000 = 10%) when the call holds at least
// BATCH_DISCOUNT_MIN_ITEMS inputs (default 10), rounded up to the tenth of a
// cent like the bundle products and never above the undiscounted total. A
// tool sold on the referral routes (REFERRAL_SLUGS, read by the one reader
// the /ref gate uses, src/referral-slugs.js) is batched at list price, so its
// marketplace copy is never undercut. The 402
// quotes the total (`quote`); the paywall prices each network's accept from
// it through `priceForNetwork` (the chain's premium and floor, as every
// per-request price), and the paid request is priced again from the same
// body, so a payment signed for less is a 402 at the true amount and nothing
// runs. A body the handler cannot read is quoted the list price and refused
// 400, uncharged. That includes an input the tool's own pre-payment check
// refuses (src/handler-input.js preValidateInput: its required fields and its
// own validateInput, the very checks its handler starts with, so a batch
// refuses nothing a direct call serves): every input is checked before ANY
// input runs. What a tool learns only by reading its source (an unknown
// ticker, a page that is not there) still fails when the input runs, and
// stops the batch. A tool whose handler checks its input declares
// validateInput (scripts/test-batch-kit.js holds the list of those that
// have nothing to check).
//
// WHAT IS CHARGED. A 200 carries every input's answer, complete. Any input
// that fails fails the call, the way a bundle product does
// (src/tools/bundle-kit.js): inputs the caller sent wrong answer one 422
// naming each of them, a failure on the source's side answers 502 or 503.
// Every rail settles only a final 200 (x402 runs the handler first and
// cancels settlement on a status of 400 or above; credits debit on a final
// 200; the card and Tempo pull gates capture after it), so there
// is no partial charge. One exception: a batch whose payment settled before
// all its inputs ran (UNPAID WORK, below) and that then fails is charged and owed
// back, or the same request sent again with the same payment runs free. The answer as a whole is bounded (BATCH_MAX_ANSWER_BYTES): past
// it the call is a 422 asking for fewer inputs.
//
// WHICH TOOLS. Any catalog tool with one fixed price above zero that is not
// free through proof of work (those stay free one call at a time), whose
// answer is JSON (no `mimeType`), and that is none of: priced per request
// (`quote`, `tierQuote`, metered), model-backed, settled first
// (SETTLE_FIRST_SLUGS, handed over by server.js), a slow or async route
// (`asyncProfileOf`) or long-running one, identity-bound, credits-only,
// x402-EVM-only, refusing unsettled wallets, paying another seller, charged
// for the share it reads, a skill pack (already priced as a bundle), or with
// an effect that outlives the answer (`hasLastingEffect`), or served only to
// this server's own pages (`ownOriginOnly`, src/own-origin-only.js: a batch
// route answers every origin). The list is
// decided once, when server.js hands over the catalog (`configureBatch`),
// and `eligibleBatchSlugs()` reads it. scripts/test-pricing-margin.js holds
// the discounted price of every batchable tool the cost table prices at or
// above its worst case.
//
// HOW AN INPUT RUNS. Through the tool's own handler, in process (its own
// validation, keys, pacing and source credits), as a step of the batch's
// answer (`runAsStep`: its own refusal makes no charge claim; the batch's
// refusal makes it once). At most BATCH_CONCURRENCY at once, all of them
// under one ceiling (BATCH_CEILING_MS, `withBudgetCeiling`: every upstream
// read is cut off by then). Once any input fails (a refusal, a source error,
// a rate limit), no further input is started; one refused as busy is first
// tried again where the batch was charged already or holds the lane. Each handler gets a request of
// its own with no payment on it (headers empty, the caller's address kept),
// so no item can touch the batch's own settlement. A contracted tool's answer
// (src/paid-answer-contract.js, while PAID_ANSWER_CONTRACT=on) is held to its
// contract per input, the one rule a direct call meets: an input whose answer
// misses it fails the batch 502.
//
// UNPAID WORK. A batch that fails after its inputs ran did upstream work and
// is not settled (a 4xx or 5xx), and the signed authorization stays usable,
// unless it was charged first (THE SETTLE POINT below): then its charge is owed.
// The handler marks the request once the first input starts
// (markSpentBeforeAnswer, src/composite-spend-guard.js), and the dispatcher
// puts batch under the composite spend guard's per-buyer bound
// (isSpendGuardedSlug): a buyer whose batches keep ending unsettled after
// running is refused before the next one runs. A batch of several inputs also
// starts only on a payment with BATCH_PAYMENT_LIFE_SECONDS of life, and
// every batch charged after its run ends by the moment its payment can last settle.
// What a batch that ends unpaid ran is added to the batch budget, a book of its
// own (src/settle-first-meter.js BATCH_LANE), at the tool's price for each
// input that answered, was refused or ran out the batch's time, not one the
// source failed. While that budget is spent a wallet that never settled is
// charged once its batch's first inputs have answered (one, or three for a
// long batch) and the rest clearly fits in its time. Nobody is refused for other buyers' unpaid runs.
//
// WHAT IS HELD. Each answer's bytes are counted as it arrives and an answer
// past the bound is dropped there, so a batch holds at most the bound plus
// the inputs in flight, and starts no further input.
import { mapLimit } from "./map-limit.js";
import { withBudgetCeiling } from "../upstream-deadline.js";
import { notChargedHere, runAsStep } from "../not-charged.js";
import { isComputePayable } from "../pow.js";
import { hasLastingEffect } from "../lasting-effect-slugs.js";
import { asyncProfileOf } from "../slow-routes.js";
import { isLongRunningSlug, spendsBeforeSettlement } from "../composite-spend-guard.js";
import { paysThirdParty } from "../third-party-routes.js";
import { x402EvmOnly } from "../rails.js";
import { isUnreadShareSlug } from "./crawl-large-price.js";
import { ceilMilli } from "../bundle-pricing.js";
import { packStepsOf } from "../pack-step-guards.js";
import { preValidateInput } from "../handler-input.js";
import { ownOriginOnlyRefusalOf } from "../own-origin-only.js";
import { referralSlugSet } from "../referral-slugs.js";
import { markSpentBeforeAnswer } from "../composite-spend-guard.js";
import { evmCredentialBudgetMs, evmCredentialExpiry, evmValidityMode, paymentSettleableUntil, EVM_VALIDITY_REFUSAL, SETTLE_RULE_SECONDS, SETTLE_MARGIN_SECONDS } from "../evm-validity.js";
import { currentRequestScope } from "../request-timing.js";
import { disarmSettleFirst, paymentExpiryBinds, settleBeforeUpstream, settleFirstWaiting, settledBeforeRun, markResendRanNothing } from "../settle-first.js";
import { noteRunUpstreamUsd } from "../settle-first-meter.js";
import { paymentHeaderOf } from "../payer.js";
import { decodePaymentHeader } from "../payment-header.js";
import { stellarPaymentExpiresAt } from "../stellar-validity.js";
import { markPaymentRefusal } from "../refusal-mark.js";
import { paidAnswerContractEnabled, paidAnswerContractOf, unmetFields, CONTRACT_UNMET_STATUS, CONTRACT_UNMET_HINT } from "../paid-answer-contract.js";
import { maxOf, minOf } from "../spread-safe.js";

import { innerTool } from "../inner-tool.js";
export const BATCH_SLUG = "batch";
export const BATCH_ROUTE = "POST /api/batch";
export const BATCH_CONCURRENCY = 3;
export const BATCH_CEILING_MS = 45_000;
export const BATCH_MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/** The most inputs one call takes: BATCH_MAX_ITEMS (whole number, 1 to BATCH_ITEMS_CEILING), default 20. */
export const BATCH_ITEMS_DEFAULT = 20;
export const BATCH_ITEMS_CEILING = 100;
/** Seconds of life, past the settlement's own, a payment signed for minutes
 *  (an EVM authorization, a Stellar entry) must still have for a batch of
 *  several inputs to start. One input runs as the tool's own route does. */
export const BATCH_PAYMENT_LIFE_SECONDS = 15;
/** A read cut by the batch's clock can report a few ms before this reads the time. */
const CLOCK_SLACK_MS = 25;
/** When the request's own payment expires (epoch ms), for the rails that sign
 *  for minutes; null for any other payment, and once its money is taken. A
 *  caller's deadline is never read here: it is not the payment's. */
async function ownPaymentEndsAt(req, stellarExpiresAt) {
  if (!paymentExpiryBinds(req)) return null;
  const header = paymentHeaderOf(req);
  if (!header) return null;
  const evm = evmCredentialExpiry(header);
  if (evm) return evm.expiresAt * 1000;
  try { return await stellarExpiresAt(decodePaymentHeader(header)); } catch { return null; }
}
/** The latest moment (epoch ms) a batch due to be charged first can settle: its
 *  payment's own end, less the settle margin. Infinity when nothing says. */
async function settleByOf(req, { stellarExpiresAt = stellarPaymentExpiresAt } = {}) {
  let ends = paymentSettleableUntil(req) ?? Infinity;
  const header = paymentHeaderOf(req);
  if (header) { try { ends = Math.min(ends, ((await stellarExpiresAt(decodePaymentHeader(header))) ?? Infinity) - SETTLE_RULE_SECONDS * 1000); } catch { /* not a payment that names one */ } }
  return ends - SETTLE_MARGIN_SECONDS * 1000;
}
/** Milliseconds this batch may run before its payment can no longer settle or
 *  its caller has gone (null: neither bounds it). Throws the 422 when the
 *  payment is too near its expiry for several inputs, before any runs. */
async function runBudgetMs(req, items, { stellarExpiresAt = stellarPaymentExpiresAt } = {}) {
  if (process.env.FREE_MODE === "true") return null; // nothing is settled there
  const allowance = (SETTLE_RULE_SECONDS + SETTLE_MARGIN_SECONDS) * 1000;
  const ends = await ownPaymentEndsAt(req, stellarExpiresAt);
  const own = ends == null ? null : ends - Date.now() - allowance;
  if (own != null && items > 1 && own < BATCH_PAYMENT_LIFE_SECONDS * 1000) {
    const mode = evmValidityMode(), life = BATCH_PAYMENT_LIFE_SECONDS + allowance / 1000;
    const left = Math.max(0, Math.floor((own + allowance) / 1000));
    if (mode !== "off") console.warn(`[evm-validity] ${mode === "enforce" ? "refused" : "would refuse"} ${BATCH_SLUG}: ${left} s of validity left, ${life} s needed`);
    if (mode === "enforce") {
      markPaymentRefusal(req, EVM_VALIDITY_REFUSAL);
      throw bad(`The payment expires too soon: about ${left} s remain, and a batch of ${items} inputs needs about ${life} s to run and settle.${notChargedHere()} Nothing ran. Request a fresh 402 and sign a payment valid for 60 s or more.`, 422, { error: "payment_expires_before_run", hint: "payment-expires-before-run" });
    }
  }
  // The presented windows (a short-lived payment's own, a caller's deadline) shorten the run and refuse nothing.
  const presented = evmCredentialBudgetMs(req);
  return own == null ? presented : Math.min(own, presented ?? Infinity);
}
const LIST_PRICE = "$0.001";
/** The discount: BATCH_DISCOUNT_BPS basis points (0 to BATCH_DISCOUNT_BPS_CEILING, default 1000) off a call of at least BATCH_DISCOUNT_MIN_ITEMS inputs (2 to BATCH_ITEMS_CEILING, default 10). */
export const BATCH_DISCOUNT_BPS_DEFAULT = 1000;
export const BATCH_DISCOUNT_BPS_CEILING = 5000;
export const BATCH_DISCOUNT_MIN_ITEMS_DEFAULT = 10;
export function batchDiscountBps(env = process.env) {
  const raw = env.BATCH_DISCOUNT_BPS;
  if (raw === undefined || String(raw).trim() === "") return BATCH_DISCOUNT_BPS_DEFAULT;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= BATCH_DISCOUNT_BPS_CEILING ? n : BATCH_DISCOUNT_BPS_DEFAULT;
}
export function batchDiscountMinItems(env = process.env) {
  const n = Number(env.BATCH_DISCOUNT_MIN_ITEMS);
  return Number.isInteger(n) && n >= 2 && n <= BATCH_ITEMS_CEILING ? n : BATCH_DISCOUNT_MIN_ITEMS_DEFAULT;
}
/** The slugs sold on the referral routes, as the /ref gate reads them (src/referral-slugs.js). */
const referralSlugs = (env = process.env) => referralSlugSet(env);
/** The discount in words, from the settings ("" when it is off). */
export function batchDiscountText(env = process.env) {
  const bps = batchDiscountBps(env), min = batchDiscountMinItems(env);
  if (!bps || min > batchMaxItems(env)) return "";
  const pct = String(Number((bps / 100).toFixed(2)));
  return `${pct}% off the total when a call holds ${min} or more inputs, rounded up to the next $0.001`;
}
/** One call's price: { totalMicro, listMicro, discountBps } for `items` inputs of a tool at `unitMicro`. */
export function batchPriceOf(slug, unitMicro, items, env = process.env) {
  const listMicro = unitMicro * items;
  const bps = batchDiscountBps(env);
  if (!bps || items < batchDiscountMinItems(env) || referralSlugs(env).has(slug)) return { totalMicro: listMicro, listMicro, discountBps: 0 };
  const discounted = Math.round(ceilMilli((listMicro * (10_000 - bps)) / 10_000 / 1e6) * 1e6);
  const totalMicro = Math.min(listMicro, discounted);
  return { totalMicro, listMicro, discountBps: totalMicro < listMicro ? bps : 0 };
}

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
  if (packStepsOf(def.slug) || def.slug.startsWith("skill-")) return "a skill pack (already priced as a bundle)";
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
  if (def.x402EvmOnly || x402EvmOnly(def)) return "x402 EVM only";
  if (isLongRunningSlug(def.slug) || spendsBeforeSettlement(def)) return "a long-running route";
  if (paysThirdParty(def)) return "pays another seller";
  if (isUnreadShareSlug(def.slug)) return "charged for the share it reads";
  if (def.refusesUnsettledWallet) return "refuses unsettled wallets";
  if (hasLastingEffect(def.slug)) return "its effect outlives the answer";
  const ownOrigin = ownOriginOnlyRefusalOf(def);
  if (ownOrigin) return ownOrigin;
  return null;
}

let eligible = new Map(); // slug -> def
let refused = new Map(); // slug -> why it cannot be batched
let maxUnitMicro = 0;

/** server.js hands over the catalog once it is built (before the quote ranges are read). */
export function configureBatch({ catalog, settleFirst = new Set(), extraRefusal = null } = {}) {
  eligible = new Map();
  refused = new Map();
  for (const def of Object.values(catalog || {})) {
    const why = batchRefusalOf(def, { settleFirst }) ?? (typeof extraRefusal === "function" ? extraRefusal(def) : null);
    if (why === null) { if (!eligible.has(def.slug)) eligible.set(def.slug, def); } else if (typeof def?.slug === "string") refused.set(def.slug, why);
  }
  const units = [...eligible.values()].map((d) => microOf(d.price));
  maxUnitMicro = units.length ? maxOf(units) : 0;
  const minUnitMicro = units.length ? minOf(units) : microOf(LIST_PRICE);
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
  // Every input's own pre-payment check, before any input runs.
  const prepared = b.inputs.map((x) => itemInputOf(def, x));
  const refusedInputs = prepared.map((p, index) => (p.refusal ? { index, error: p.refusal } : null)).filter(Boolean);
  if (refusedInputs.length) {
    const named = refusedInputs.slice(0, 10).map((r) => `inputs[${r.index}] (${String(r.error).slice(0, 200)})`).join("; ");
    throw bad(`${refusedInputs.length} of ${b.inputs.length} input(s) would be refused by ${def.slug}: ${named}. Fix or remove them and send again; nothing ran.`, 400, { error: "invalid_inputs", tool: def.slug, failedInputs: refusedInputs.map((r) => r.index) });
  }
  const unitMicro = microOf(def.price);
  return { def, inputs: b.inputs, prepared: prepared.map((p) => p.input), unitMicro, ...batchPriceOf(def.slug, unitMicro, b.inputs.length, env) };
}

/** One input as the tool's own route would serve it (src/handler-input.js:
 *  envelopes unwrapped, accepted aliases filled), with the route's own
 *  pre-payment refusal of it: { input, refusal } (refusal null, or its text). */
function itemInputOf(def, one) {
  const path = String(def.route || "").split(" ").pop() || `/api/${def.slug}`;
  const fake = { method: "POST", path, headers: {}, query: {}, body: one };
  let refusal = null;
  try { refusal = preValidateInput(def, fake, { anyThrow: true }); }
  catch (e) { refusal = { body: { error: String(e?.message || "invalid input") } }; }
  if (refusal) return { input: null, refusal: String(refusal.body?.error || "invalid input") };
  return { input: fake.__handlerInput || one, refusal: null };
}

/** The quote: inputs times the tool's list price; a body that cannot be read quotes the list price (the handler refuses it, uncharged). */
export function batchQuote(body) {
  try { return usdOfMicro(readBatch(body).totalMicro); } catch { return usdOfMicro(microOf(LIST_PRICE)); }
}

const itemRequestOf = (req) => ({ headers: {}, query: {}, ip: req && typeof req === "object" ? req.ip : undefined, batchItem: true });

// A charged batch's input refused as busy: how often it is tried again, and the least wait between.
// (A limit of ours passes; a source that refuses is asked twice more at most.)
const BUSY_RETRIES = 5, SOURCE_RETRIES = 2, BUSY_WAIT_MS = 1_000;
// A column-type read that did not come back is the source's, though it is shed.
const oursBusy = (e) => e?.attribution !== "upstream" && e?.columnTypesUnread !== true && (e?.shed === true || /^(?:source-)?busy$/.test(e?.hint || ""));
// A batch is not charged first with less time than this left to settle and run the rest.
const SETTLE_ROOM_MS = 5_000;
// How much slower than the quickest so far the rest may be in that estimate.
const CHARGE_MARGIN = 1.25;
// The first input runs alone this long at most before others join it: a batch
// that needs nearly all its time has none to lose.
const JOIN_AFTER_MS = 1_000;
// Kept free beside the pace before a batch is charged first: one that fits only just is not charged.
const CHARGE_SPARE_MS = 3_000;
// What a settlement at the payment's last moment is given beside the run's own time.
const SETTLE_SPARE_MS = 1_000;
// THE PACE LANE. A tool whose queries this server sends at a pace of its own
// (src/tools/cdp-kit.js) cannot finish several large batches at once. So
// batches run one at a time on such a tool once its pace is known, each started, or charged, only
// with time left for the rest of its inputs at that pace (behind another batch,
// twice it, for other buyers' queries between them, where the ceiling has room); one that cannot
// have that is refused as busy, or told it is too large, and not charged for
// it. The free rerun of a charged batch
// and a batch charged after its run take the lane too, so one refused for it has
// run nothing. A holder none of whose inputs ends for LANE_STALL_MS, or that has
// had twice the time its pace needs, gives the lane up and runs on: the pace is
// not what holds it.
const LANE_STALL_MS = 8_000;
const LANE_RETRY_S = 15;
const paceOf = new Map(); // slug -> the gap its queries were last sent at, ms
const lane = { held: false, waiting: [] };
function takeLane(maxWaitMs) {
  if (!lane.held) { lane.held = true; return Promise.resolve(true); }
  if (!(maxWaitMs > 0)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const w = { resolve, timer: setTimeout(() => { lane.waiting.splice(lane.waiting.indexOf(w), 1); resolve(false); }, maxWaitMs) };
    lane.waiting.push(w);
  });
}
function leaveLane() {
  const w = lane.waiting.shift();
  if (w) { clearTimeout(w.timer); w.resolve(true); } else lane.held = false;
}
/** The time `queries` sends need, `gapMs` apart, under a ceiling. */
export const paceNeedMs = (queries, gapMs, ceilingMs) => Math.min(2 * queries * gapMs, Math.max(paceLeastMs(queries, gapMs), 0.85 * ceilingMs));
/** The least they can take: what a batch with no other waiting is held to. */
export const paceLeastMs = (queries, gapMs) => 1.1 * queries * gapMs;
/** The hint of a 422 that names the inputs a tool refused while the batch ran. */
export const BATCH_INPUT_REFUSED_HINT = "batch-input-refused";

/** Is a batch that ended at `status` unpaid work for the batch budget? Not a
 *  402: the settle breaker's listener counts a refused settlement. */
export const unpaidBatchMetered = ({ slug, status, spent }) => slug === BATCH_SLUG && status >= 400 && status !== 402 && Boolean(spent);

const cutShort = new WeakSet();
/** Did a limit of ours end this batch after it had run inputs unpaid? */
export const batchCutShortByUs = (req) => Boolean(req && typeof req === "object" && cutShort.has(req));
const refusedByUs = new WeakSet();
const oursRefused = (req) => { if (req && typeof req === "object") refusedByUs.add(req); };
/** Did this batch end on a limit of ours (our query rate, a busy pool, more
 *  inputs than that rate fits in its time before any ran, or that
 *  time itself) with no more than a first input run unpaid? The per-buyer
 *  guard does not count it. */
export const batchRefusedByUs = (req) => Boolean(req && typeof req === "object" && refusedByUs.has(req));
const inputsFailed = new WeakSet();
const inputsFailedIn = (req) => { if (req && typeof req === "object") inputsFailed.add(req); };
/** Did this batch end on its own inputs: one refused as it ran, answers too
 *  large together, too many for the pace once one had run, or too slow
 *  with no limit of ours met? */
export const batchInputsFailed = (req) => Boolean(req && typeof req === "object" && inputsFailed.has(req));

export function makeBatchHandler(deps = {}) {
  const enabled = deps.enabled || batchJobsEnabled;
  return async (input, req) => {
    if (!enabled()) throw batchNotOffered();
    const { def, inputs, prepared, unitMicro, totalMicro, listMicro, discountBps } = readBatch(input, deps.refusalOf ? { refusalOf: deps.refusalOf } : {});
    const contract = (deps.contractEnabled || paidAnswerContractEnabled)() ? paidAnswerContractOf(def) : null;
    const msLeft = async (ceiling) => Math.max(1, Math.floor(Math.min(ceiling, (await runBudgetMs(req, inputs.length, deps)) ?? Infinity)));
    // One input is charged after its run, as the tool's own route is, so its
    // payment's expiry still bounds it.
    if (inputs.length === 1 && settleFirstWaiting(req)) disarmSettleFirst(req);
    let runMs = await msLeft(deps.ceilingMs || BATCH_CEILING_MS);
    let endsAt = Date.now() + runMs;
    const answer = {
      slug: def.slug,
      items: inputs.length,
      complete: true,
      pricing: { perItemUsd: usdOfMicro(unitMicro), items: inputs.length, listUsd: usdOfMicro(listMicro), discountBps, priceUsd: usdOfMicro(totalMicro), rule: discountBps ? "the tool's list price times the inputs, less the batch discount" : "the tool's list price times the inputs" },
      results: [],
    };
    const maxBytes = deps.maxAnswerBytes || BATCH_MAX_ANSWER_BYTES;
    let heldBytes = Buffer.byteLength(JSON.stringify(answer), "utf8"), tooLarge = false;
    // Any failure stops the batch: no further input is started after it.
    let refusing = false, hitOurs = false, answered = 0, laned = false;
    const beganAt = Date.now();
    const ourWaits = () => currentRequestScope()?.queryWaitMs || 0; // src/tools/cdp-kit.js
    const ourSends = () => currentRequestScope()?.querySends || 0;
    let triedAt = beganAt, waitedBefore = 0, sentBefore = 0; // the latest try of an input, our waits and queries before it
    const runOne = async (one, index, tries = 0) => {
      if (refusing) return { ok: false, notStarted: true, index };
      if (Date.now() >= endsAt) { refusing = true; return { ok: false, index, error: bad("the batch ran out of time", 503, { outOfTime: true }) }; }
      // From here this batch has done work a refusal leaves unpaid.
      markSpentBeforeAnswer(req);
      // What this input adds to the batch budget if the batch ends unpaid.
      const metered = () => noteRunUpstreamUsd(unitMicro / 1e6);
      try {
        triedAt = Date.now(); waitedBefore = ourWaits(); sentBefore = ourSends();
        const value = await runAsStep(() => innerTool(def)(structuredClone(one), itemRequestOf(req)));
        metered();
        if (value && typeof value === "object" && value.__binary) { refusing = true; return { ok: false, index, error: bad("the tool answered bytes", 502) }; }
        const missing = unmetFields(contract, value);
        if (missing.length) { refusing = true; return { ok: false, index, error: bad(`the answer did not hold what ${def.slug} promises before payment (${missing.join(", ")})`, CONTRACT_UNMET_STATUS, { hint: CONTRACT_UNMET_HINT, missing }) }; }
        // Counted now, so answers that cannot be sent are never held.
        heldBytes += Buffer.byteLength(JSON.stringify({ index, answer: value }), "utf8") + (index ? 1 : 0);
        if (heldBytes > maxBytes) { refusing = tooLarge = true; return { ok: false, notStarted: true, index }; }
        answered++;
        return { ok: true, index, value };
      } catch (e) {
        // Cut off by the batch's own clock, whatever the read said of it.
        if (Date.now() >= endsAt - CLOCK_SLACK_MS) { refusing = true; metered(); return { ok: false, index, error: bad("the batch ran out of time", 503, { outOfTime: true }) }; }
        // A source that failed or refused is not the buyer's doing.
        if (statusOf(e) < 500 && statusOf(e) !== 429) metered();
        // Charged already, or holding the lane: an input refused as busy waits and is tried again
        // while the batch has time, so a pace of ours is not a charged failure.
        else if ([429, 503].includes(statusOf(e)) && (settledBeforeRun(req) || (laned && oursBusy(e))) && tries < (oursBusy(e) ? BUSY_RETRIES : SOURCE_RETRIES)) {
          if (oursBusy(e)) hitOurs = true;
          const wait = Math.max(deps.busyWaitMs ?? BUSY_WAIT_MS, (Number.isInteger(e?.retryAfter) ? e.retryAfter : 0) * (deps.busyWaitMs ?? 1000));
          if (Date.now() + wait < endsAt - CLOCK_SLACK_MS) {
            await new Promise((done) => setTimeout(done, wait));
            return runOne(one, index, tries + 1);
          }
        }
        refusing = true;
        return { ok: false, index, error: e };
      }
    };
    let results, stall = null;
    const leftMs = () => Math.max(1, endsAt - Date.now()); // less any wait for the lane
    const leave = () => { clearTimeout(stall); if (laned) { laned = false; leaveLane(); } };
    // With answers already had and no payment, the guard is told so (batchCutShortByUs).
    const endedByUs = () => { if (!answered || settledBeforeRun(req)) oursRefused(req); else if (req && typeof req === "object") cutShort.add(req); };
    const stallMs = deps.laneStallMs ?? LANE_STALL_MS;
    let holdUntil = 0, settleBy = Infinity, dueTimer = null;
    const holdFor = (items) => { holdUntil = Date.now() + Math.max(stallMs, 2 * items * (paceOf.get(def.slug) || 0)); };
    // Something of this batch ended: it keeps the lane for another stretch.
    const moved = () => { clearTimeout(stall); if (laned) { stall = setTimeout(leave, Math.max(0, Math.min(stallMs, holdUntil - Date.now()))); stall.unref?.(); } };
    const tooManyForPace = () => bad(`These ${inputs.length} inputs do not fit the time this call has, at the rate this tool's queries are sent.${notChargedHere()} ${settledBeforeRun(req) ? "Or send fewer inputs per batch, with a new payment." : "Send fewer inputs per batch."}`, 422, { error: "batch_out_of_time", hint: "batch-out-of-time", attribution: "caller" });
    // Waits for the lane while the rest would still fit after it; else busy, uncharged.
    const enterLane = async (queries) => {
      const gap = paceOf.get(def.slug);
      if (!gap || laned) return;
      const left = endsAt - Date.now(), orFewer = `Or send fewer inputs per batch${settledBeforeRun(req) ? ", with a new payment" : ""}.`;
      // One input at most has run for a batch still to be charged first.
      const refuse = () => { if (!answered || settleFirstWaiting(req)) oursRefused(req); if (!answered) markResendRanNothing(req); };
      // No wait helps this one: it is too large for the time it has.
      if (left < paceLeastMs(queries, gap)) { refuse(); throw tooManyForPace(); }
      const room = Math.min(left - paceNeedMs(queries, gap, deps.ceilingMs || BATCH_CEILING_MS), settleFirstWaiting(req) ? settleBy - Date.now() : Infinity);
      laned = await takeLane(Math.max(0, room));
      holdFor(queries);
      moved();
      if (!laned) refuse();
      if (!laned) throw bad(`Other batches are using this tool's query rate right now, so this one was not completed.${notChargedHere()} Retry in about ${LANE_RETRY_S} seconds. ${orFewer}`, 503, { hint: "busy", shed: true, attribution: "ours", retryAfter: LANE_RETRY_S });
    };
    try {
    if (settleFirstWaiting(req) && prepared.length > 1) {
      settleBy = await settleByOf(req, deps);
      await enterLane(prepared.length);
      // THE SETTLE POINT (src/settle-first.js): after the first inputs answered,
      // as one call of the tool would be served. What would fail every input
      // (a limit of ours, a source that is down) is met before any payment.
      results = new Array(prepared.length);
      const running = new Set(), pacedBy = () => currentRequestScope()?.queryPaceMs || 0;
      const sentAtStart = ourSends();
      let next = 0, due = false, sends = 1, charging = null, stopped = null, noLane = false, waitingOut = false, startedWaiting = 0, waitingSince = 0;
      const took = []; // how long each answered input ran
      const outSince = new Map(); // input still out -> when it started
      // One answer says little of a long batch: three are heard before it is
      // charged. Its turn at a paced tool is taken from the first all the same.
      const enough = prepared.length > 2 * BATCH_CONCURRENCY ? 3 : 1;
      // What an input still to run is taken to need: the slowest seen until
      // three have answered, so one quick answer does not stand for the rest.
      const second = (times) => [...times].sort((a, b) => b - a)[1] ?? 0;
      const typical = () => (took.length < 3 ? maxOf(took) : took.reduce((a, b) => a + b, 0) / took.length);
      // Before an early charge: never less than an input still out has already taken.
      const cautious = () => { const now = Date.now(); return Math.max(typical(), maxOf([0, ...[...outSince.values()].map((from) => now - from)])); };
      // What the inputs still out need to end: a charge waits for them, and no other input starts meanwhile.
      const outNeedMs = (each) => { const now = Date.now(); return maxOf([0, ...[...outSince.values()].map((from) => each - (now - from))]); };
      const start = () => {
        const i = next++, from = Date.now();
        outSince.set(i, from);
        const p = withBudgetCeiling(leftMs(), () => runOne(prepared[i], i)).then((r) => {
          results[i] = r;
          outSince.delete(i);
          if (!r.ok) return;
          // An input's own time: the first's is its last try, less what that try waited for our pace.
          took.push(i === 0 && !helped ? Math.max(0, Date.now() - triedAt - (ourWaits() - waitedBefore)) : Date.now() - from);
          // Likewise its queries; beside others, what each started input sent so far.
          sends = Math.max(1, i === 0 && !helped ? ourSends() - sentBefore : helped ? Math.ceil((ourSends() - sentAtStart) / next) : sends);
          // Not charged yet, it keeps its turn for all the queries now known to come.
          if (laned && took.length <= enough && settleFirstWaiting(req)) holdFor((prepared.length - next) * sends);
          chargeIfDue(); // the last inputs may all be out already
        }).finally(() => { running.delete(p); outSince.delete(i); moved(); });
        running.add(p);
        return p;
      };
      // How long the batch takes from here: the inputs not started go, one by
      // one, to whichever is free first. One slow input does not stand for
      // them; two of the latest, or two still out, do.
      const endsInMs = () => {
        const now = Date.now(), each = Math.max(typical(), second(took.slice(-3)), second([...outSince.values()].map((from) => now - from))), busy = [...outSince.values()].map((from) => Math.max(0, each - (now - from)));
        while (busy.length < BATCH_CONCURRENCY) busy.push(0);
        for (let i = next, total = Math.min(prepared.length, batchMaxItems()); i < total; i++) { busy.sort((a, b) => a - b); busy[0] += each; }
        return maxOf(busy);
      };
      // Charged only once the inputs not yet started would end in the time left.
      const fits = () => {
        const each = cautious(), left = endsAt - Date.now() - outNeedMs(each), rest = prepared.length - next, gap = pacedBy();
        return left >= Math.max(SETTLE_ROOM_MS, (Math.ceil(rest / BATCH_CONCURRENCY) + 1) * CHARGE_MARGIN * each)
          // An input can send more than one query, and the last one sent has to end too.
          && (!(gap > 0) || left >= paceLeastMs(rest * sends, gap) + each + (deps.chargeSpareMs ?? CHARGE_SPARE_MS));
      };
      // The payment can wait no longer: is the batch, as it has gone so far,
      // one that ends in its time, with room for the settlement itself? An
      // input still out needs what is left of its own.
      const onCourse = () => {
        const left = endsAt - Date.now(), gap = pacedBy();
        return left >= endsInMs() + (deps.settleSpareMs ?? SETTLE_SPARE_MS) && (!(gap > 0) || left >= paceLeastMs((prepared.length - next) * sends, gap));
      };
      let sayDue = null;
      const dueNow = new Promise((done) => { sayDue = done; });
      const charge = async () => {
        // An input still out could fail: it is heard first, while the payment
        // can wait. One out for over a second, and twice the typical input,
        // does not leave the free lanes idle: they run one more round, no more,
        // and those are not waited for: like any later input, one that fails
        // after the charge is owed back.
        waitingOut = running.size > 0; startedWaiting = 0; waitingSince = Date.now();
        await Promise.race([Promise.all(running), dueNow]);
        waitingOut = false;
        if (refusing || answered >= prepared.length) return;
        if (!due && (next >= prepared.length || !fits())) return;
        if (due && !onCourse()) {
          // Run on, it could only end with a payment that no longer settles.
          if (hitOurs) endedByUs(); else inputsFailedIn(req);
          throw bad(`This payment expires before ${inputs.length} inputs this slow can be answered.${notChargedHere()} Send fewer inputs per batch, or sign a payment valid for longer.`, 422, { error: "batch_out_of_time", hint: "batch-out-of-time", attribution: "caller" });
        }
        const gap = pacedBy();
        if (gap > 0 && !noLane) {
          paceOf.set(def.slug, gap);
          try { await enterLane((prepared.length - next) * sends); } catch (e) {
            if (answered < 2) throw e;
            // More than one has run: it goes on without the lane, not charged first.
            refusedByUs.delete(req); noLane = true;
            if (Date.now() < settleBy) return;
            due = true;
          }
        }
        if (!due && took.length < enough) return; // it has its turn, and is charged later
        const left = endsAt - Date.now();
        // The lane is kept while it settles, however long that takes: given up
        // here, a batch already paid for could find the pace taken.
        clearTimeout(stall);
        await settleBeforeUpstream(req);
        holdFor((prepared.length - next) * sends);
        moved();
        // The time settling took is the caller's, not the inputs': their wait still binds.
        runMs = await msLeft(left);
        endsAt = Date.now() + runMs;
      };
      // The first input runs alone. One slow enough to put the rest in doubt
      // is joined by others, so a batch that would end in its time still does:
      // until it clearly fits it runs as any batch not charged first does, and
      // is charged after its run when it never did.
      let helped = false, waitHelp = null;
      const help = new Promise((done) => { waitHelp = setTimeout(() => { helped = true; done(); }, Math.max(1, Math.min(deps.joinAfterMs ?? JOIN_AFTER_MS, leftMs() / (4 * Math.ceil(prepared.length / BATCH_CONCURRENCY))))); });
      const tryCharge = () => { charging = charge().catch((e) => { stopped = e; }).finally(() => { charging = null; }); };
      const chargeIfDue = () => { if (due && answered && !charging && !stopped && settleFirstWaiting(req)) tryCharge(); };
      // A payment about to expire is taken now if the batch is on course, and
      // otherwise the batch ends here, uncharged. With no answer yet, the first decides.
      if (settleBy < endsAt) {
        dueTimer = setTimeout(() => { due = true; sayDue(); chargeIfDue(); }, Math.max(0, settleBy - Date.now()));
        dueTimer.unref?.();
      }
      const first = start();
      await Promise.race([first, help]);
      clearTimeout(waitHelp);
      // More queries than the time left can send, whatever happens: an input not
      // started is counted at one query, the least it can send.
      const neverFits = () => {
        const gap = pacedBy(), sentSoFar = ourSends() - sentAtStart;
        const shortMs = (prepared.length - next) * gap - (endsAt - Date.now());
        if (!(gap > 0) || shortMs <= 0) return false;
        if ((prepared.length - next + sentSoFar) * gap < endsAt - beganAt) return false; // only our own wait made it late
        inputsFailedIn(req);
        stopped = tooManyForPace();
        return true;
      };
      const total = Math.min(prepared.length, batchMaxItems()); // readBatch refused more
      const worker = async () => {
        while (next < total && !refusing && !stopped) {
          if (settleFirstWaiting(req) && answered && neverFits()) break;
          if (settleFirstWaiting(req) && answered && !charging && (due || (!noLane && (took.length >= enough || (pacedBy() > 0 && !laned)) && fits()))) tryCharge();
          if (charging && waitingOut && startedWaiting < BATCH_CONCURRENCY) {
            const after = () => Math.max(deps.joinAfterMs ?? JOIN_AFTER_MS, 2 * typical()), nap = Math.max(1, waitingSince + after() - Date.now());
            let napping = null;
            await Promise.race([charging, new Promise((done) => { napping = setTimeout(done, nap); })]);
            clearTimeout(napping);
            if (charging && waitingOut && startedWaiting < BATCH_CONCURRENCY && next < total && Date.now() - waitingSince >= after()) { startedWaiting++; await start(); }
            continue;
          }
          if (charging) { await charging; continue; }
          await start();
        }
      };
      await Promise.all(Array.from({ length: BATCH_CONCURRENCY }, (_, i) => (i ? worker() : first.then(worker))));
      if (charging) await charging;
      if (stopped) throw stopped;
      for (let i = next; i < total; i++) results[i] = { ok: false, notStarted: true, index: i };
      if (pacedBy() > 0) paceOf.set(def.slug, pacedBy());
    } else {
      if (prepared.length > 1) await enterLane(prepared.length);
      results = await withBudgetCeiling(leftMs(), () => mapLimit(prepared, BATCH_CONCURRENCY, (one, index) => runOne(one, index).finally(moved)));
      const gap = currentRequestScope()?.queryPaceMs;
      if (gap > 0) paceOf.set(def.slug, gap);
    }
    } finally { clearTimeout(dueTimer); leave(); }
    if (tooLarge) inputsFailedIn(req);
    if (tooLarge) throw bad(`The answers to these ${inputs.length} inputs are larger than one batch answer holds; send fewer inputs per batch.${notChargedHere()}`, 422, { error: "batch_answer_too_large", hint: "batch-answer-too-large" });
    const notDone = results.filter((r) => !r.ok);
    if (notDone.length) {
      const failed = notDone.filter((r) => !r.notStarted);
      const notStarted = notDone.length - failed.length;
      const unstarted = notStarted ? ` ${notStarted} later input(s) were not started.` : "";
      const callers = failed.filter((r) => statusOf(r.error) < 500 && statusOf(r.error) !== 429);
      if (callers.length) {
        inputsFailedIn(req);
        const named = callers.slice(0, 10).map((r) => `inputs[${r.index}] (${String(r.error?.message || "refused").slice(0, 200)})`).join("; ");
        throw bad(`${callers.length} of ${inputs.length} input(s) could not be run: ${named}.${unstarted} Fix or remove them and send again; a batch is answered whole or not at all.${notChargedHere()}`, 422, { hint: BATCH_INPUT_REFUSED_HINT, attribution: "caller", failedInputs: callers.map((r) => r.index) });
      }
      const timedOut = failed.length > 0 && failed.every((r) => r.error?.outOfTime);
      // Out of time after waits on a limit of ours is ours; else its inputs were slow.
      if (timedOut && hitOurs) endedByUs();
      else if (timedOut) inputsFailedIn(req);
      if (timedOut) throw bad(`The batch ran out of time with ${notDone.length} of ${inputs.length} input(s) not answered; a batch is answered whole or not at all.${notChargedHere()} ${inputs.length > 1 ? settledBeforeRun(req) ? "Or send fewer inputs per batch, with a new payment." : "Send fewer inputs per batch." : `Call ${def.slug} directly.`}`, 422, { error: "batch_out_of_time", hint: "batch-out-of-time", attribution: "caller" });
      const worst = failed.map((r) => statusOf(r.error)).sort((a, b) => b - a)[0] || 503;
      const retryAfter = failed.map((r) => r.error?.retryAfter).filter(Number.isInteger).sort((a, b) => b - a)[0];
      const unmet = failed.find((r) => r.error?.hint === CONTRACT_UNMET_HINT);
      const why = unmet ? ` inputs[${unmet.index}]: ${String(unmet.error.message).slice(0, 200)}.` : "";
      // Our limit, with the batch's clock running out beside it, is ours too.
      const ours = failed.some((r) => oursBusy(r.error)) && failed.every((r) => oursBusy(r.error) || r.error?.outOfTime);
      if (ours) endedByUs();
      throw bad(`${notDone.length} of ${inputs.length} input(s) could not be completed ${ours ? "because this server is busy" : "on the source's side"};${why} a batch is answered whole or not at all.${notChargedHere()} Retry later.`, worst === 429 ? 503 : worst >= 500 ? worst : 502, { attribution: ours ? "ours" : "upstream", ...(unmet ? { hint: CONTRACT_UNMET_HINT, missing: unmet.error.missing } : {}), ...(Number.isInteger(retryAfter) ? { retryAfter } : {}) });
    }
    answer.results = results.map((r) => ({ index: r.index, answer: r.value }));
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
  // One input, quoted at the list price: what the listing keep-alive buys.
  fromInput: { slug: "dns", inputs: [{ name: "example.com", type: "A" }] },
  quoteBasis: (body) => { try { const r = readBatch(body); return { tool: r.def.slug, items: r.inputs.length, discountBps: r.discountBps }; } catch { return null; } },
  quoteFormula: "the named tool's list price times the number of inputs, less the batch discount on a large call",
  // The gates that check input before payment (src/handler-input.js
  // preValidateInput) refuse a body the handler would refuse, every input's
  // own check included, before any payment is taken.
  validateInput: (body) => { readBatch(body); },
  description: `Run one catalog tool on up to ${batchMaxItems()} inputs for one payment: name the tool's slug and send its inputs as a list. Priced up front from the body: the tool's own list price times the number of inputs${batchDiscountText() ? `, ${batchDiscountText()} (a few tools are always batched at list price)` : ""}, the total quoted in the 402 before anything runs. Every input passes the tool's own input checks before any input runs. Answered whole: every input's answer in input order, or, when any input fails, one error naming the failed inputs, with no partial answer and no further input started. For tools with one fixed price that answer JSON; tools free through proof of work, priced per request, model-backed or with a lasting effect are called one at a time.`,
  tags: ["batch", "bulk", "many inputs", "one payment", "jobs"],
  discovery: {
    bodyType: "json",
    inputSchema: {
      type: "object",
      required: ["slug", "inputs"],
      properties: {
        slug: { type: "string", description: "The catalog tool to run on every input (its slug, as /api/pricing lists it)." },
        inputs: { type: "array", minItems: 1, maxItems: batchMaxItems(), items: { type: "object" }, description: "The inputs, each an object of the tool's own input fields." },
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
