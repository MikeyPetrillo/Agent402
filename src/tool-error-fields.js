// The machine-readable fields a tool error carries into its JSON answer,
// shared by every writer of a catalog error so none drops one.
import { coverReasonOf, spendRuleOf, sourceRefusalOf } from "./refusal-reason.js";
import { redactSecrets, faultAnswerText } from "./tools/redact.js";
import { isPageStatus, blockedReasonOf, BLOCKED_REASONS } from "./page-status.js";
import { paidBeforeRunHere } from "./settle-first.js";
const HINT_RE = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * The `retry` verbs a refused payment's body carries, in one sentence, for
 * the surfaces that document the 402 body (/openapi.json, /llms-full.txt,
 * /agents.md; the wiki's Paying with x402 page and the client README say the
 * same in their own words). same-payment: src/payment-reject.js not-checked
 * and the Gateway pending answer; watch-transaction and check-wallet: a
 * settlement that is not confirmed (src/payment-reject.js; only the answer
 * for a settle chain that ended unconfirmed names authorizationValidBefore
 * and refundStatusUrl, so the sentence says "when"); fresh-authorization;
 * other-network (a refusal scoped to one network, below); fund-wallet,
 * rebuild-payment and the classifier's others.
 */
export const PAYMENT_RETRY_VERBS_NOTE = "On a refused payment the body's retry field says what helps: same-payment means send the same payment again after Retry-After, with no new signature; watch-transaction (the body lists transactions) and check-wallet (it lists none) mean the settlement is not confirmed (reason settlement-unconfirmed) and the transfer may still land, so do not sign a new authorization for that call before the expiry the body names (authorizationValidBefore, lastValidRound or expirationLedger), or, when it names none, before the paying wallet shows whether the transfer landed, and read refundStatusUrl (a free refund lookup) when it is there; fresh-authorization means sign a new payment, and with reason settled-refund-owed the earlier transfer of that payment landed and is booked as owed to the paying wallet, repaid after on-chain proof (transactions names it, refundStatusUrl shows where the repayment stands), so that call was charged and not served; any other value (other-network, fund-wallet, rebuild-payment and the rest) names the change that helps.";

/** { upstreamStatus?, attribution?, retryAfterSeconds?, hint?, charged?, upstreamMs?, reason?, rule?, robotsTxt?, retry?, refusedNetwork?, otherNetworksFrom?, fix? } from a thrown error. */
export function toolErrorFields(err) {
  const upstreamStatus = Number.isInteger(err?.upstreamStatus) ? err.upstreamStatus : null;
  const attribution = typeof err?.attribution === "string" ? err.attribution : upstreamStatus ? "upstream" : null;
  return {
    ...(upstreamStatus ? { upstreamStatus } : {}),
    ...(attribution ? { attribution } : {}),
    ...(Number.isInteger(err?.retryAfter) ? { retryAfterSeconds: err.retryAfter } : {}),
    // What happened to the page a caller named (src/page-status.js): one fixed word.
    ...(isPageStatus(err?.pageStatus) ? { pageStatus: err.pageStatus } : {}),
    // Why a blocked page was refused: http_401, http_403, bot_check or robots_txt.
    ...(blockedReasonFieldOf(err) ? { blockedReason: blockedReasonFieldOf(err) } : {}),
    // The page that refused, when the read ended on another address than the
    // input's (a redirect): a bounded http(s) URL.
    ...(err?.pageStatus === "blocked" && pageUrlField(err?.refusedUrl) ? { refusedUrl: err.refusedUrl } : {}),
    // A short code the caller can branch on (e.g. "narrow-query").
    ...(typeof err?.hint === "string" && HINT_RE.test(err.hint) ? { hint: err.hint } : {}),
    // An uncharged answer that says so in a field, and the ms the upstream
    // took on the call (onchain-sql's narrow-query 422s). The field follows
    // the rail: a run whose payment settles after it (x402, a Tempo pull,
    // credits, a card) is not charged for a refusal, but one whose payment was
    // final before it ran (a claimed Tempo push transfer, a Lightning proof,
    // a payment settled first) was, and that failure is booked owed by its
    // rail; read from the request's own scope (src/settle-first.js).
    ...(err?.charged === false ? (paidBeforeRunHere() ? { charged: true, refundOwed: true } : { charged: false }) : {}),
    ...(isCount(err?.upstreamMs) ? { upstreamMs: err.upstreamMs } : {}),
    // Ids to retry with (a model refusal names the closest served ids), at
    // most three short strings.
    ...(suggestionsOf(err) ? { suggestions: suggestionsOf(err) } : {}),
    // An input over a size cap names the cap and the size it read.
    ...(isCount(err?.maxInputChars) ? { maxInputChars: err.maxInputChars } : {}),
    ...(isCount(err?.inputChars) ? { inputChars: err.inputChars } : {}),
    // An image over a pixel cap names the caps, its own size and the longest
    // side to downscale to.
    ...imageCaps(err),
    // A refusal scoped to one payment network (the settle breaker's 429,
    // src/gateway-settle-breaker.js): what to do (retry: other-network), the
    // network refused, and where the route lists the others.
    ...(typeof err?.refusedNetwork === "string" && NETWORK_RE.test(err.refusedNetwork) ? {
      ...(typeof err?.retry === "string" && HINT_RE.test(err.retry) ? { retry: err.retry } : {}),
      refusedNetwork: err.refusedNetwork,
      ...(typeof err?.otherNetworksFrom === "string" && FIX_RE.test(err.otherNetworksFrom) ? { otherNetworksFrom: err.otherNetworksFrom } : {}),
    } : {}),
    // The in-flight coverage refusal's class (src/inflight-cover.js), as a
    // fixed reason code a caller can branch on.
    ...(coverReasonOf(err) ? { reason: coverReasonOf(err) } : {}),
    // A spend ceiling of ours paused routing (src/external-spend-guard.js
    // SPEND_RULES): the fixed reason and the rule that refused.
    ...(spendRuleOf(err) ? { reason: "routing_paused", rule: spendRuleOf(err) } : {}),
    // A skill pack none of whose steps succeeded (src/tools/skill-runner.js):
    // the pack and each failed step, bounded.
    ...(packFailureOf(err) || {}),
    // The pages a multi-page tool could not read, each with its word and,
    // for a page the site refused, its blockedReason (policy-finder's
    // notReached, room-types-batch's pageStatuses): bounded, checked fields.
    ...pageListFieldsOf(err),
    // A caller-named URL its site's robots.txt disallows for our fetch token
    // (src/tools/robots-gate.js): the fixed reason, the rule that decided it
    // and the robots.txt it came from, both bounded printable text.
    ...(robotsFieldsOf(err) || {}),
    // A tool's own documented per-caller limit (a 429 whose error carries
    // callerLimit): the fixed reason, so the caller and the alarms can tell
    // it from a limit of ours (src/top-buyer-failures.js BUYER_LIMIT_REFUSALS).
    ...(err?.callerLimit === true && Number(err?.statusCode) === 429 ? { reason: "caller_limit" } : {}),
    // The provider's content filter stopped the output (a 422 whose error
    // carries contentFiltered, src/tools/llm-images-fast-kit.js).
    ...(err?.contentFiltered === true && Number(err?.statusCode) === 422 ? { reason: "content_filtered" } : {}),
    // No source this tool may read holds the place or range (a 422 whose
    // error carries sourceRefusal, src/tools/weather-energy-kit.js solar-history).
    ...(sourceRefusalOf(err) ? { reason: sourceRefusalOf(err) } : {}),
    // The tool's own source did not answer, or would not run a read it was
    // sent (a 502, 503 or 504 whose error carries sourceOutage): a field the
    // caller can branch on (retry later, the input is not at fault), and the
    // mark a catalog sweep grades by its own read of the tool's declared
    // source (scripts/lib/upstream-outage.js markedOutageVerdict).
    ...(err?.sourceOutage === true && [502, 503, 504].includes(Number(err?.statusCode)) ? { sourceOutage: true } : {}),
    // A v2 onchain-sql answer whose due column type read did not come back
    // (src/tools/cdp-kit.js typeReadRefusal): retry after Retry-After.
    ...(err?.columnTypesUnread === true && Number(err?.statusCode) === 503 ? { reason: "column_types_unread" } : {}),
    // A model its company does not serve in the buyer's place (src/provider-regions.js).
    ...(err?.providerRegion === true && Number(err?.statusCode) === 403 ? { reason: "provider_region" } : {}),
    // A buyer's own upstream key the upstream refused (src/upstream-key.js).
    ...(err?.upstreamKeyRefused === true && [401, 403].includes(Number(err?.statusCode)) ? { reason: "upstream_key_refused" } : {}),
    // The request fields a caller left out (route-execute's chat completion
    // check): at most eight field names.
    ...(missingFieldsOf(err) ? { missing: missingFieldsOf(err) } : {}),
    // The organizations a name fits when it fits several and none exactly
    // (a 422 with hint ambiguous-recipient, src/tools/contractor-report-kit.js),
    // or the organizations matched beside an individual the report is not
    // written on (hint individual-recipient): at most ten names, each with at
    // most five UEIs to ask again by.
    ...(candidatesOf(err) ? { candidates: candidatesOf(err) } : {}),
    // One plain sentence or two on how to recover (bounded, printable text).
    ...(typeof err?.fix === "string" && FIX_RE.test(err.fix) ? { fix: err.fix } : {}),
  };
}

function blockedReasonFieldOf(err) {
  if (err?.pageStatus !== "blocked") return null;
  if (typeof err?.blockedReason === "string" && BLOCKED_REASONS.includes(err.blockedReason)) return err.blockedReason;
  return blockedReasonOf(err);
}
const FIELD_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const UEI_RE = /^[A-Z0-9]{12}$/;
// The two refusals that list organizations to ask again by: a name that fits
// several, and a search that resolved to an individual (organizations only).
const CANDIDATE_HINTS = new Set(["ambiguous-recipient", "individual-recipient"]);
function candidatesOf(err) {
  if (Number(err?.statusCode) !== 422 || !CANDIDATE_HINTS.has(err?.hint) || !Array.isArray(err?.candidates)) return null;
  const out = err.candidates.slice(0, 10).filter((c) => c && typeof c.name === "string" && c.name).map((c) => ({
    name: c.name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 200),
    ueis: (Array.isArray(c.ueis) ? c.ueis : []).filter((u) => typeof u === "string" && UEI_RE.test(u)).slice(0, 5),
  }));
  return out.length ? out : null;
}
function missingFieldsOf(err) {
  const m = err?.missing;
  if (Number(err?.statusCode) !== 400 || !Array.isArray(m) || !m.length || m.length > 8) return null;
  return m.every((f) => typeof f === "string" && FIELD_NAME_RE.test(f)) ? [...m] : null;
}
const ROBOTS_RULE_RE = /^(Allow|Disallow): [\x20-\x7e]{0,190}$/;
const ROBOTS_URL_RE = /^https?:\/\/[\x21-\x7e]{1,300}\/robots\.txt$/;
function robotsFieldsOf(err) {
  if (err?.robotsDisallowed !== true) return null;
  return {
    reason: "robots_disallowed",
    ...(typeof err.robotsRule === "string" && ROBOTS_RULE_RE.test(err.robotsRule) ? { rule: err.robotsRule } : {}),
    ...(typeof err.robotsUrl === "string" && ROBOTS_URL_RE.test(err.robotsUrl) ? { robotsTxt: err.robotsUrl } : {}),
  };
}
const PAGE_LIST_MAX = 50;
const PAGE_WORD_RE = /^[a-z][a-z0-9_-]{0,39}$/;
/** A page address an answer may carry: an http(s) URL of printable ASCII, at most 2048 characters. */
function pageUrlField(u) {
  if (typeof u !== "string" || u.length > 2048 || !/^https?:\/\/[\x21-\x7e]+$/.test(u)) return null;
  return u;
}
function pageEntryOf(e, wordKey) {
  if (!e || typeof e !== "object") return null;
  const url = pageUrlField(e.url);
  if (!url || typeof e[wordKey] !== "string" || !PAGE_WORD_RE.test(e[wordKey])) return null;
  return { url, [wordKey]: e[wordKey], ...(BLOCKED_REASONS.includes(e.blockedReason) ? { blockedReason: e.blockedReason } : {}) };
}
function pageListFieldsOf(err) {
  const out = {};
  if (Number(err?.statusCode) !== 422) return out;
  for (const [field, wordKey] of [["notReached", "reason"], ["pageStatuses", "pageStatus"]]) {
    if (!Array.isArray(err?.[field])) continue;
    const list = err[field].slice(0, PAGE_LIST_MAX).map((e) => pageEntryOf(e, wordKey)).filter(Boolean);
    if (list.length) out[field] = list;
  }
  return out;
}
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
function stepFieldError(s) {
  const text = String(redactSecrets(String(s.error ?? "")) ?? "");
  return Number(s.statusCode) >= 500 ? faultAnswerText(text) : text;
}
const PACK_STEPS_MAX = 40;
/** The most characters of one failed step's message a pack's answer carries. */
export const PACK_STEP_ERROR_CHARS = 400;
const ATTRIBUTION_RE = /^[a-z][a-z-]{0,23}$/;
/**
 * { pack, failedSteps } of a skill pack's all-steps-failed error, or null.
 * Each step: { slug, as?, statusCode, error, attribution?, upstreamStatus?, pageStatus?, blockedReason?, url? (a blocked step's page),
 * blocked?, starved?, after? }. `attribution` is the step's tool's own word
 * for whose failure it was (src/upstream-deadline.js). A step whose input was
 * mapped from the output of earlier steps of the chain that had failed
 * (`after`) is `blocked` when that input could not be built, so its handler
 * was never called, and `starved` when the handler was called with what
 * could be built and did not serve it. Text is bounded and slugs are checked, so
 * nothing but what the step's own answer would carry rides here.
 */
export function packFailureOf(err) {
  if (typeof err?.pack !== "string" || !HINT_RE.test(err.pack) || !Array.isArray(err?.failedSteps) || !err.failedSteps.length) return null;
  const slugOk = (v) => typeof v === "string" && HINT_RE.test(v);
  const failedSteps = err.failedSteps.slice(0, PACK_STEPS_MAX).filter((s) => s && slugOk(s.slug)).map((s) => ({
    slug: s.slug,
    ...(slugOk(s.as) ? { as: s.as } : {}),
    ...(Number.isInteger(s.statusCode) ? { statusCode: s.statusCode } : {}),
    // Scrubbed like the answer's own message (src/tools/redact.js); a step's
    // 5xx is the fixed text when it holds internal detail, as its route answers.
    error: stepFieldError(s).slice(0, PACK_STEP_ERROR_CHARS),
    ...(typeof s.attribution === "string" && ATTRIBUTION_RE.test(s.attribution) ? { attribution: s.attribution } : {}),
    ...(Number.isInteger(s.upstreamStatus) ? { upstreamStatus: s.upstreamStatus } : {}),
    ...(isPageStatus(s.pageStatus) ? { pageStatus: s.pageStatus } : {}),
    ...(s.pageStatus === "blocked" && BLOCKED_REASONS.includes(s.blockedReason) ? { blockedReason: s.blockedReason, ...(pageUrlField(s.url) ? { url: s.url } : {}) } : {}),
    ...(s.blocked === true || s.starved === true ? { [s.blocked === true ? "blocked" : "starved"]: true, after: (Array.isArray(s.after) ? s.after : []).filter(slugOk).slice(0, 8) } : {}),
  }));
  return failedSteps.length ? { pack: err.pack, failedSteps } : null;
}
const isAmount = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
const NETWORK_RE = /^[a-z0-9]{3,8}:[A-Za-z0-9._=-]{1,64}$/; // CAIP-2
const FIX_RE = /^[\x20-\x7e]{1,400}$/;
// Each field is read by its own name, never by a computed key, so nothing an
// error carries beyond these numbers (its message, its stack) can reach the
// answer through this copy.
function imageCaps(err) {
  const read = {
    maxMegapixels: err?.maxMegapixels, maxSide: err?.maxSide, maxPixels: err?.maxPixels,
    width: err?.width, height: err?.height, megapixels: err?.megapixels,
    downscaleToLongestSide: err?.downscaleToLongestSide,
  };
  const out = {};
  for (const [k, v] of Object.entries(read)) if (isAmount(v)) out[k] = v;
  return out;
}
const SUGGESTION_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
function suggestionsOf(err) {
  const s = Array.isArray(err?.suggestions) ? err.suggestions.filter((x) => typeof x === "string" && SUGGESTION_RE.test(x)).slice(0, 3) : [];
  return s.length ? s : null;
}

/** The attribution an error carries: its own `attribution`, else "upstream"
 *  when it carries the upstream's status, else null (the vocabulary is in
 *  src/upstream-deadline.js: upstream | upstream-access | caller | ours | unknown). */
export function attributionOf(err) {
  if (typeof err?.attribution === "string") return err.attribution;
  return Number.isInteger(err?.upstreamStatus) ? "upstream" : null;
}

/** True when the failure is not the caller's input: an error attributed to
 *  anyone but the caller, or any 5xx. Such an answer never echoes the input
 *  schema back as a fix. */
export function notCallersInput(err, status) {
  const a = attributionOf(err);
  return (a !== null && a !== "caller") || status >= 500;
}

const NO_CHARGE_FREE = "this free call presented no payment, so there was nothing to charge";
/**
 * Whose fault, and the next step that can work, for a free call's error that
 * is not the caller's input (notCallersInput). A third party is named as
 * failing only when the error is attributed "upstream" or "upstream-access",
 * which only a definite answer from it sets; our own limit, budget,
 * resolver, key, allowance or defect says so; a URL the caller supplied that
 * gave no answer gets "check the URL, or retry".
 */
export function faultAdvice(err, status) {
  const a = attributionOf(err);
  const kind = typeof err?.hint === "string" ? err.hint : null;
  const say = (whose, nextStep) => ({ whoseFault: `${whose}; ${NO_CHARGE_FREE}`, nextStep });
  if (a === "upstream") return say("not your input - a third party this tool depends on refused or failed our request", "retry the SAME call later; changing the input will not help");
  if (a === "upstream-access") return say("not your input - a third party this tool depends on refused this server's access", "this resource is not reachable by this server; a different source may be, but the same call will keep failing");
  if ((kind === "source-timeout" || kind === "source-unreachable") && err?.ownSource !== true) {
    return say(`the URL you supplied ${kind === "source-timeout" ? "did not answer within our time limit" : "could not be connected to from this server"}; nothing shows whether the URL or the path to it is at fault`, "check that the URL is correct and publicly reachable, or retry the SAME call");
  }
  if (kind === "smaller-input") return say("our time limit for this call passed on an input this long; the input is valid, but it is long enough to outlast the limit", "send a shorter input");
  if (kind === "our-deadline" || kind === "budget-spent") return say("not your input - our own time limit for this call passed before an answer came back, which shows nothing about the source", "retry the SAME call");
  if (kind === "our-egress") return say("not your input - this server could not look up the source's host (its own DNS lookup failed)", "retry the SAME call shortly");
  if (kind === "our-pacing") return say("not your input - this server's own request pacing for the source has no room this moment", "retry the SAME call in a few seconds");
  if (kind === "our-key" || kind === "our-allowance") return say("not your input - this server's own key or allowance with the source refused the call", "retry the SAME call later; changing the input will not help");
  if (a === "unknown") return say("not your input - the source could not be reached from this server, and nothing shows which side failed", "retry the SAME call later");
  if (a === "ours" || status === 500) return say("not your input as far as this server can tell - an internal error on our side", "retry the SAME call once; if it fails the same way, the defect is ours");
  return say("not your input - this call could not be completed", "retry the SAME call later");
}
