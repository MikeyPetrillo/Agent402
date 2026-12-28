// The pre-payment check of the metered /v1 routes: a request that cannot be
// served is answered 400 BEFORE any payment gate, so the buyer is never quoted
// for it and never signs for it. One function reads every wire (OpenAI chat
// completions, Anthropic Messages, OpenAI Responses, Google generateContent):
// the model id against the upstream's live list (meteredModelVerdict), then
// the input against the model's character cap. A wire differs only in the
// three things its row below names: where its model id is, how its input is
// counted (each wire's own validation is the counter), and the error object
// its SDKs parse. server.js mounts the check ahead of the gates and records
// every refusal through one recorder (src/prepayment-refusal.js).
//
// It refuses nothing the handler would serve: both verdicts are the ones the
// handler's own validation throws, read earlier. It fails open (no fresh
// model list, a body another rule refuses, a throw): the gates and the
// handler then answer as they always have.
import { canonicalModel, meteredModelVerdict, meteredInputSizeRefusal, TIERS, crossTierHome, isPrivateModel, chatPrivateFitRefusal, warmQuoteTokenCounts } from "./tools/llm-gateway-kit.js";
import { meteredMessagesInputSizeRefusal, messagesPrivateFitRefusal, MESSAGES_PATH_BY_TIER } from "./tools/llm-messages-kit.js";
import { meteredResponsesInputSizeRefusal, responsesPrivateFitRefusal, RESPONSES_PATH_BY_TIER } from "./tools/llm-responses-kit.js";
import { meteredGeminiInputSizeRefusal, geminiPrivateFitRefusal, GEMINI_PATH_BY_TIER, modelOf as geminiModelOf } from "./tools/llm-gemini-kit.js";
import { toolErrorFields } from "./tool-error-fields.js";
import { NOT_CHARGED } from "./not-charged.js";

const TYPE = "invalid_request_error";
// OpenAI's error object (chat completions and Responses).
const openAiError = (code, message, fields) => ({ error: { message, type: TYPE, code, ...fields } });
// Anthropic's error envelope (Messages).
const anthropicError = (code, message, fields) => ({ type: "error", error: { type: TYPE, message, code, ...fields } });
// Google's error object (generateContent): a numeric code and a status word.
const googleError = (code, message, fields) => ({ error: { code: 400, message, status: "INVALID_ARGUMENT", reason: code, ...fields } });
const namedModel = (input) => canonicalModel(input?.model);

/** Catalog slug -> how that wire is read. Adding a metered wire is one row. */
export const PRE_PAYMENT_WIRES = Object.freeze({
  "v1-chat-metered": { modelOf: namedModel, sizeRefusal: meteredInputSizeRefusal, errorBody: openAiError },
  "v1-chat-metered-messages": { modelOf: namedModel, sizeRefusal: meteredMessagesInputSizeRefusal, errorBody: anthropicError },
  "v1-chat-metered-responses": { modelOf: namedModel, sizeRefusal: meteredResponsesInputSizeRefusal, errorBody: openAiError },
  // The Google-shaped path folds its model into the body before any gate.
  "v1-chat-metered-gemini": { modelOf: (input) => (input?.model ? geminiModelOf(input, "v1-chat-metered") : ""), sizeRefusal: meteredGeminiInputSizeRefusal, errorBody: googleError },
});

/**
 * The refusal for a metered body on the route `slug`, or null (servable, a
 * route this check does not read, or a body another rule refuses).
 * `{ status: 400, code, message, fields, suggestions, body }`: `fields` are
 * the machine-readable fields that ride on the answer (suggestions, and for
 * a size refusal maxInputChars, inputChars and hint), `body` the wire's own
 * error object carrying them. May throw on a body it cannot read; the caller
 * treats that as no refusal.
 */
export function meteredPrePaymentRefusal(slug, input) {
  const wire = Object.hasOwn(PRE_PAYMENT_WIRES, slug) ? PRE_PAYMENT_WIRES[slug] : null;
  if (!wire || !input || typeof input !== "object") return null;
  const refusal = (code, message, fields) => ({ status: 400, code, message, fields, suggestions: fields.suggestions || [], body: wire.errorBody(code, message, fields) });
  // An id the live list does not carry: named, with the closest served ids.
  const model = wire.modelOf(input);
  const verdict = model ? meteredModelVerdict(model) : null;
  if (verdict) return refusal("unknown_model", verdict.message, verdict.suggestions?.length ? { suggestions: verdict.suggestions } : {});
  // An input over the model's character cap: the cap, the size read and
  // models whose window takes it.
  const tooLarge = wire.sizeRefusal(input);
  if (tooLarge) return refusal("input_too_large", tooLarge.message, toolErrorFields(tooLarge));
  return null;
}

/** The same refusal for a request whose payment was final before it arrived (a
 *  Lightning proof): `sentence` in place of "Nothing was charged.", in the
 *  message and in the wire's own error object. */
export function restateNotCharged(refusal, sentence) {
  const say = (text) => (typeof text === "string" ? text.replaceAll(NOT_CHARGED, sentence) : text);
  const error = refusal.body?.error;
  return { ...refusal, message: say(refusal.message), body: { ...refusal.body, ...(error && typeof error === "object" ? { error: { ...error, message: say(error.message) } } : {}) } };
}

// ---- a ":tee" model on a flat route -------------------------------------------
// A private model is never swapped for another, so an input that leaves it no
// room for an answer at the flat price can only be refused. The size is in the
// body, so the refusal is answered here, before the buyer signs anything, with
// the metered route that takes it. Only a body that names a ":tee" id is read.
const flatTiers = (paths) => Object.keys(paths).filter((t) => TIERS[t] && !TIERS[t].metered && !TIERS[t].lockedModel);
/** Catalog slug -> { tier, fitRefusal, errorBody } for every flat chat route. */
export const PRIVATE_FIT_WIRES = Object.freeze(Object.fromEntries([
  ["", TIERS, chatPrivateFitRefusal, openAiError],
  ["-messages", MESSAGES_PATH_BY_TIER, messagesPrivateFitRefusal, anthropicError],
  ["-responses", RESPONSES_PATH_BY_TIER, responsesPrivateFitRefusal, openAiError],
  ["-gemini", GEMINI_PATH_BY_TIER, geminiPrivateFitRefusal, googleError],
].flatMap(([suffix, paths, fitRefusal, errorBody]) => flatTiers(paths).map((tier) => [`${tier}${suffix}`, { tier, fitRefusal, errorBody }]))));

/** True when a flat route's body names a ":tee" model: cheap, no tokenizer. */
export function namesPrivateModel(slug, input) {
  return Object.hasOwn(PRIVATE_FIT_WIRES, slug) && typeof input?.model === "string" && isPrivateModel(input.model.replace(/^models\//, ""));
}
/** The refusal for a flat body naming a ":tee" model that does not fit the
 *  price it would be quoted at, or null. The same shape as
 *  meteredPrePaymentRefusal. A long text is counted in pieces that yield the
 *  loop first, as a metered quote's is. */
export async function privateFitRefusal(slug, input) {
  if (!namesPrivateModel(slug, input)) return null;
  const wire = PRIVATE_FIT_WIRES[slug];
  const tier = crossTierHome(wire.tier, input.model.replace(/^models\//, "")) || wire.tier;
  await warmQuoteTokenCounts(() => wire.fitRefusal(input, tier));
  const e = wire.fitRefusal(input, tier);
  if (!e) return null;
  const fields = e.meteredRoute ? { meteredRoute: e.meteredRoute } : {};
  const message = `${e.message} ${NOT_CHARGED}`;
  return { status: 400, code: "input_over_flat_price", message, fields, suggestions: [], body: wire.errorBody("input_over_flat_price", message, fields) };
}
