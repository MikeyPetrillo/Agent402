// The paid answer contract: what a successful answer of a listed tool holds,
// stated before the buyer pays and enforced before the answer is settled.
//
// Off unless PAID_ANSWER_CONTRACT=on (exactly). Off, nothing here is read: no
// 402, connector answer or handler changes. On:
//   - the 402 body of a listed route carries `answerContract` (the fields a
//     successful answer holds, and the rule for an answer that misses one),
//     the connector's catalog.find names it per tool and payment.info lists
//     every contract (src/mcp-http.js reads paidAnswerContractField and
//     paidAnswerContractsSummary);
//   - a listed tool's handler, called as a route (src/not-charged.js
//     isRouteCall: the route binder passes the request), that returns an
//     object missing a required field, or holding an empty value where the
//     contract asks for a non-empty one, answers 502 instead. Settlement runs
//     after the handler on x402, MPP evm, a Tempo pull, a card capture and
//     credits, and settles only an answer below 400 (src/refund-terms-doc.js
//     chargedOnErrorAnswer), so that answer is settled on none of them. The
//     same tool run as a step of another answer (a skill pack, decide) is
//     unchanged.
//
// The list is narrow and named: tools whose answer has a hand-written output
// schema (src/mcp-flagship.js FLAGSHIP_OUTPUT_SCHEMAS) and a fixed price, so
// the fields below are promised on every success. A route that may be paid
// before it runs (src/settle-first.js, `def.settlesFirst`) never carries a
// contract here: its payment settles before the answer exists.
// scripts/test-trust-surfaces.js holds each contract to its tool's own
// published example and proves every other tool answers as before.
import { notChargedOn, isRouteCall } from "./not-charged.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { REFUND_TERMS_PATH } from "./refund-terms-path.js";
import { lightningAnyEnabled } from "./lightning-config.js";

/** slug -> { required: top-level fields every successful answer holds (not
 *  null), nonEmpty: those of them that are never an empty string, list or
 *  object }. Named, never derived: a tool joins with a test case. */
export const PAID_ANSWER_CONTRACTS = Object.freeze({
  "weather-current": Object.freeze({ required: Object.freeze(["lat", "lon", "current"]), nonEmpty: Object.freeze(["current"]) }),
  "us-macro-series": Object.freeze({ required: Object.freeze(["seriesId", "observations"]), nonEmpty: Object.freeze(["seriesId", "observations"]) }),
  "pdf-to-markdown": Object.freeze({ required: Object.freeze(["pages", "markdown"]), nonEmpty: Object.freeze([]) }),
});

/** The status an answer that misses its contract is given. */
export const CONTRACT_UNMET_STATUS = 502;
/** The `hint` that answer carries (src/tool-error-fields.js). */
export const CONTRACT_UNMET_HINT = "answer-contract-unmet";

/** PAID_ANSWER_CONTRACT=on turns the contract on; anything else leaves it off. */
export function paidAnswerContractEnabled(env = process.env) {
  return String(env.PAID_ANSWER_CONTRACT || "").trim() === "on";
}

/** The contract of one catalog tool, or null (not listed, or paid before it runs). */
export function paidAnswerContractOf(def) {
  if (!def || typeof def !== "object" || def.settlesFirst === true) return null;
  return Object.prototype.hasOwnProperty.call(PAID_ANSWER_CONTRACTS, def.slug) ? PAID_ANSWER_CONTRACTS[def.slug] : null;
}

const isRecord = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isEmptyValue = (v) => (typeof v === "string" ? v.trim() === "" : Array.isArray(v) ? v.length === 0 : isRecord(v) ? Object.keys(v).length === 0 : false);

/** The contract fields an answer misses ([] when it meets the contract). A
 *  binary answer, or anything that is not a plain JSON object, is not read. */
export function unmetFields(contract, answer) {
  if (!contract) return [];
  if (!isRecord(answer) || answer.__binary !== undefined) return [];
  const missing = [];
  for (const k of contract.required) {
    const v = Object.prototype.hasOwnProperty.call(answer, k) ? answer[k] : undefined;
    if (v === undefined || v === null || (contract.nonEmpty.includes(k) && isEmptyValue(v))) missing.push(k);
  }
  return missing;
}

/**
 * The handler with its contract checked on a route call. `enabled` is read on
 * every call (a test flips the switch without re-importing). Returns the
 * handler unchanged for a tool with no contract.
 */
export function withPaidAnswerContract(def, handler, { enabled = () => paidAnswerContractEnabled() } = {}) {
  const contract = paidAnswerContractOf(def);
  if (!contract || typeof handler !== "function") return handler;
  const wrapped = async function contractChecked(...args) {
    const answer = await handler.apply(this, args);
    const req = args[1];
    if (!enabled() || !isRouteCall(req)) return answer;
    const missing = unmetFields(contract, answer);
    if (!missing.length) return answer;
    const err = new Error(`The answer did not hold what this tool promises before payment (${missing.join(", ")}), so it is answered as an error instead.${notChargedOn(req)}`);
    err.statusCode = CONTRACT_UNMET_STATUS;
    err.hint = CONTRACT_UNMET_HINT;
    err.missing = missing;
    throw err;
  };
  for (const k of Object.keys(handler)) wrapped[k] = handler[k];
  return wrapped;
}

/** The rule every contract states, with the settle-first sentence after it. */
export function contractRuleText() {
  // Lightning (any wire, x402 lnbtc among them) is paid before the run, so
  // "x402" is scoped to a stablecoin and Lightning is named while it is on.
  const finalBefore = lightningAnyEnabled()
    ? "a Tempo push transfer and a Lightning payment are final before the call and are repaid as the refund terms say (Lightning in sats)"
    : "a Tempo push transfer is final before the call and is repaid as the refund terms say";
  return `An answer missing a required field is answered ${CONTRACT_UNMET_STATUS}, and an answer of 400 or above is not charged on x402 with a stablecoin, MPP evm, a Tempo pull, a card capture or credits; ${finalBefore}.${SETTLE_FIRST_SENTENCE ? ` ${SETTLE_FIRST_SENTENCE}` : ""}`;
}

/** `{ answerContract }` for a listed tool while the switch is on, else {}.
 *  Carried in the 402 body and the connector's catalog.find answer. */
export function paidAnswerContractField(def, { baseUrl = "", env = process.env } = {}) {
  if (!paidAnswerContractEnabled(env)) return {};
  const c = paidAnswerContractOf(def);
  if (!c) return {};
  return {
    answerContract: {
      required: [...c.required],
      nonEmpty: [...c.nonEmpty],
      unmetStatus: CONTRACT_UNMET_STATUS,
      rule: contractRuleText(),
      refundTerms: `${String(baseUrl || "").replace(/(?<!\/)\/+$/, "")}${REFUND_TERMS_PATH}`,
    },
  };
}

/** Every contract, for payment.info: null while the switch is off. */
export function paidAnswerContractsSummary(catalog, { baseUrl = "", env = process.env } = {}) {
  if (!paidAnswerContractEnabled(env)) return null;
  const defs = Object.values(catalog || {}).filter((d) => paidAnswerContractOf(d));
  if (!defs.length) return null;
  return {
    rule: contractRuleText(),
    refundTerms: `${String(baseUrl || "").replace(/(?<!\/)\/+$/, "")}${REFUND_TERMS_PATH}`,
    tools: defs.map((d) => ({ slug: d.slug, required: [...PAID_ANSWER_CONTRACTS[d.slug].required], nonEmpty: [...PAID_ANSWER_CONTRACTS[d.slug].nonEmpty] })),
  };
}
