// Route-and-execute — the Smart Order Router's first EXECUTING surface.
//
// /api/route and /api/find recommend a tool; this endpoint runs it. The buyer
// pays ONE flat x402 price and describes the task (or names a slug); the
// router resolves the best match from the live catalog and dispatches it
// internally, returning the tool result plus a receipt that itemizes the
// underlying price vs. what was paid.
//
// Scope: a tool from this host's own catalog runs internally; with include
// "external" the router picks a proven outside seller from the index, buys
// the result with our own spending wallet for our own account, and resells
// it. The buyer never names the seller, a payee or an amount past the tier's
// ceiling (scripts/test-third-party-routes.js), and no buyer value is held or
// forwarded: the buyer pays us, and we pay the seller from our own funds.
//
// Economics: each tier is a flat price that covers any underlying tool up to
// its ceiling. The spread is our margin as the reseller, published as
// `resaleMarginUsd` (our price less the seller's price, not a fee for moving
// the buyer's money); `routingFeeUsd` carries the same figure for one release
// as a deprecated alias. Tools above the cap return a self-correcting 409
// that names the tool and its direct route, so the buyer can call it at list
// price instead.
import { limiterKey } from "../rate-limit.js";
import { maxOf } from "../spread-safe.js";
import { isOwnPayoutAddress } from "../own-wallets.js";
import { sellerListedOnly, hostOf } from "../router-listed-only.js";
import { scanPersonData, peopleDataBarred, barSellerForPeopleData, peopleDataExcluded, PAIR_EXCLUDE_MS, unscannedHeld, noteUnscannedAnswer, excludedSellerCount, unscannedHeldCount, weakHeld, weakHeldCount, noteDeliveredAnswer } from "../router-people-delivery.js";
import { createHash } from "node:crypto";
import { paymentHeaderOf, payerFromRequest } from "../payer.js";
import { decodePaymentHeader } from "../payment-header.js";
import { maySpend, noteSpend, adjustSpend, reserveSpend } from "../external-spend-guard.js";
import { reserveSellerSpend, closeSellerSpend, failSellerSpend } from "../seller-loss-guard.js";
import { spendRefusalFields, spendRuleOf } from "../refusal-reason.js";
import { FILLER_TERMS } from "../query-terms.js";
import { nonEvmPayerFromRequest } from "../non-evm-payer.js";
import { ALGORAND_MAINNET_CAIP2, ALGORAND_MAINNET_LEGACY_CAIP2 } from "../avm-network.js";
import { findTools } from "../find.js";
import { capabilityGap, gapNamedBy, capabilityGapLabel, handOffGap, handOffFamilyOf } from "../capability-gaps.js";
import { judgeTool, decide, orderByJudgment, judgePeopleData, peopleJudgeEnabled, PEOPLE_REFUSE_PROBABILITY, CRITERION_NAME_MAX, CRITERION_DESC_MAX, CRITERION_TAG_MAX, CRITERION_TAGS_MAX } from "../tool-judge.js";
import { routeExcludedCategory, peopleAdjacent } from "../route-category.js";
import { marketDataDirectoryNote } from "../licensed-market-data.js";
/** The words the directory link searches for a licensed family (its label,
 *  without a leading article or a possessive). */
const directoryQueryOf = (family) => ({ "stock-price": "stock price", "stock-price-history": "stock price history" })[family?.id] || "market data";
import { judgeReadableListing, looksLikeListingInjection } from "../listing-screen.js";
import { stripHiddenCharacters } from "../hidden-chars.js";
import { observeDelivery, unpaidNonAnswerReason, pendingOnlyAnswer } from "../response-observation.js";
import { isIdentityBoundRoute } from "../payments.js";
import { evmCredentialBudgetMs, sellerSettleableMs, evmSellerSignBy, EVM_SELLER_ALLOWANCE_MS, sellerWindowEndsAt } from "../evm-validity.js";
import { cdnSyncLeftMs } from "../cdn-sync-window.js";
import { PAY_X402_TIMEOUT_MS, PAY_X402_MIN_LEG_MS } from "../buyer-timeouts.js";
import { spendsBeforeSettlement } from "../composite-spend-guard.js";
import { upstreamBuyerStatus, evmBuyerChainStatus } from "../upstream-buyer-status.js";
import { EVM_BUYER_CHAINS, EVM_BUYER_CHAIN_BY_NETWORK, isEvmBuyerChain, evmBuyerChainEnabled, enabledEvmBuyerChains } from "../evm-buyer-chains.js";
import { recordRouterPurchase, retractRouterPurchase } from "../router-purchases.js";
import { adaptParamsToExample } from "../mpp-input-examples.js";
import { boundRequestUrl, isQueryMethod, BOUND_URL_MAX_CHARS } from "../bound-request-url.js";
import { runAsCallerOf } from "../dispatch-caller.js";
import { ownOriginOnlyRefusalOf } from "../own-origin-only.js";
import { notChargedOn, runAsStep } from "../not-charged.js";
import { requestContractFields } from "../request-contract.js";

import { innerTool } from "../inner-tool.js";
// Why a buyer reads no eligible seller when one is paused for them
// (peopleDataExcluded, PAIR_EXCLUDE_MS).
const PAUSED_FOR_PAYER = ` A matching seller is paused for you: an answer from it was withheld because it appeared to hold personal data about an individual, and the router does not send a buyer back to that seller for up to ${Math.round(PAIR_EXCLUDE_MS / 86_400_000)} days. You can still pay it directly.`;

// The external leg's default budget for a Solana payer, less a settle margin
// so the facilitator's broadcast after the handler still lands.
// SOR_SVM_BUDGET_MS overrides it. The payment's own window ends it sooner: the
// life its blockhash has left (src/rail-validity.js presents it), about 32 s
// in all while slots take 0.21 s. A seller paid past it is paid for an answer
// whose own payment can no longer settle.
export const SVM_BUDGET_MS_DEFAULT = 40_000;
export function svmLegBudgetMs(req, { nowMs = Date.now(), env = process.env } = {}) {
  const own = Number(env.SOR_SVM_BUDGET_MS) || SVM_BUDGET_MS_DEFAULT;
  const endsAt = sellerWindowEndsAt(req);
  return endsAt == null ? own : Math.max(0, Math.min(own, endsAt - nowMs));
}

// The execution tiers, all from buildRouteExecuteTool, cheapest first. The
// tier a buyer needs is quoted by /api/route (routeExecuteHint below), so
// there's no guessing: each row is a flat price covering internal and external
// tools up to its underlying cap.
// External dispatch is the marketable half: run the task on OUR tool if we have
// one, else pay the best EXTERNAL seller over x402 and relay — one call either
// way. Spend is bounded (external only when we lack the tool) and gated on
// SOR_EXTERNAL_ENABLED until a real external buy proves it.
export const EXEC_TIERS = [
  { slug: "route-execute", execPriceUsd: 0.01, underlyingMaxUsd: 0.005 },
  // Proportional middle tier (2026-07-29): the curve had exactly two points,
  // so a mid-priced external tool could only ride the max tier. This tier
  // keeps the fee proportional and unlocks mid-priced external inventory.
  { slug: "route-execute-plus", execPriceUsd: 0.05, underlyingMaxUsd: 0.04 },
  // The band between plus and max: a tool priced just over the plus cap rode
  // the max tier at several times its own price. Below max, so the per-payer
  // debt ceiling (sized against the top tier) is unchanged.
  { slug: "route-execute-mid", execPriceUsd: 0.12, underlyingMaxUsd: 0.1, externalExample: true },
  { slug: "route-execute-max", execPriceUsd: 0.55, underlyingMaxUsd: 0.5, externalExample: true },
  // 2026-08-07: the $0.50 underlying ceiling excluded every indexed tool priced
  // above it, so the router could only answer those with a 409 pointing at the
  // seller's own direct route. The fee curve stays proportional rather than
  // punishing size.
  //
  // This tier is only safe because of the per-payer debt ceiling in
  // external-spend-guard.js. Settlement runs AFTER the handler, so raising the
  // cap raises exactly one exposure: what a buyer whose payment verifies and
  // then fails to settle can make us spend before we stop them. Keep
  // EXTERNAL_MAX_UNSETTLED_USD sized against THIS tier's underlying cap.
  { slug: "route-execute-pro", execPriceUsd: 3.3, underlyingMaxUsd: 3.0, externalExample: true },
];
// The published example of a tier marked externalExample: a task the router
// buys from a proven outside seller (include:"external"), which is what those
// tiers exist for. Their old example resolved to one of this host's own
// tools, so a registry showed the tier's flat price for a lookup the catalog
// sells directly, and buying the example never exercised the external leg.
// The params match the request contract the top-ranked outside weather
// sellers publish (lat and lon); the coordinates are a public city center.
export const EXTERNAL_EXAMPLE_INPUT = Object.freeze({ task: "weather forecast", include: "external", params: Object.freeze({ lat: 40.7128, lon: -74.006 }) });
const EXEC_SLUGS = new Set(EXEC_TIERS.map((t) => t.slug));
/** Our margin as the reseller, under its name and its deprecated alias
 *  (routingFeeUsd, kept for one release). */
export const resaleMarginFields = (usd) => { const v = Number(Number(usd).toFixed(6)); return { resaleMarginUsd: v, routingFeeUsd: v }; };
/** Which execution tier (if any) can run a tool at `underlyingUsd`, and the
 *  price to pay it. Used by /api/route to quote the buyer the exact tier.
 *  `underlyingPriceUsd` is the seller's price for the result we buy;
 *  `resaleMarginUsd` is our resale price less it (our margin as the
 *  reseller); `routingFeeUsd` is the same figure, a deprecated alias kept
 *  for one release. */
/** Whether some execution tier runs a tool at `underlyingUsd`: exactly when
 *  routeExecuteHint answers a tier, without building the quote (the crawl
 *  asks this of every row on every cycle). */
export function routeExecuteCovers(underlyingUsd) {
  for (const t of EXEC_TIERS) if (underlyingUsd <= t.underlyingMaxUsd) return true;
  return false;
}
export function routeExecuteHint(underlyingUsd) {
  const tier = EXEC_TIERS.find((t) => underlyingUsd <= t.underlyingMaxUsd);
  return tier ? { tool: tier.slug, price: `$${tier.execPriceUsd.toFixed(2)}`, underlyingPriceUsd: underlyingUsd, ...resaleMarginFields(tier.execPriceUsd - underlyingUsd) } : null;
}

// Optional recomputable call identity (issue #282): callRef = "sha256:" + hex
// digest over the canonical preimage JSON.stringify({nonce, slug, ts}) — keys
// in that (alphabetical) order, all values strings. The EIP-3009 authorization
// nonce is the high-entropy per-dispatch pseudonym: buyer and seller each hold
// it already (the buyer signed it, the seller read it from X-PAYMENT), so both
// re-derive the same reference offline from the receipt's slug + ts — while
// outsiders cannot brute-force the caller from the hash. Absent (null) when the
// call carried no EVM payment authorization (free mode, non-EIP-3009 rails).
// The CAIP-2 network the buyer signed their payment for (from the X-PAYMENT
// authorization), or null when unreadable (free/PoW mode, malformed header).
// Used to CHAIN-MATCH external routing (pay the seller on the chain the buyer paid us on). Never throws.
export function buyerPaymentNetwork(req) {
  try {
    // An MPP/tempo credential is validated by the tempo gate (src/mpp-tempo.js)
    // and carries no x402 header at all; the gate marks the request instead.
    if (req?.mppTempoCredential) return "eip155:4217";
    const header = paymentHeaderOf(req);   // the header settlement reads — see src/payer.js
    if (!header) return null;
    const p = decodePaymentHeader(header);
    // v1 payloads carry `network` top-level; v2 payloads carry the CHOSEN
    // accept under `accepted` (shape: {x402Version:2, accepted, payload}) with
    // the network inside it. Reading only the v1 spot 409'd every v2 Base
    // buyer out of external routing (found by the first paid demo after the
    // fail-closed check shipped — the canary's route-exec leg is internal-only
    // and never walked this path).
    // The paywall reads one of the two by the payload's version. A header
    // that names two different networks is not one this can attribute to a
    // chain, so it names none (the caller refuses external routing then).
    const v1 = typeof p?.network === "string" ? p.network : null;
    const v2 = typeof p?.accepted?.network === "string" ? p.accepted.network : null;
    if (v1 && v2 && v1 !== v2) return null;
    return v2 || v1;
  } catch { return null; }
}

export function callRefFrom(req, slug, ts) {
  try {
    const header = paymentHeaderOf(req);   // the header settlement reads — see src/payer.js
    if (!header) return null;
    const payload = decodePaymentHeader(header);
    const nonce = payload?.payload?.authorization?.nonce;
    if (typeof nonce !== "string" || !nonce) return null;
    return "sha256:" + createHash("sha256").update(JSON.stringify({ nonce, slug, ts })).digest("hex");
  } catch {
    return null;
  }
}

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}
// The wait can be long, so what it holds is these five values, not the request.
function askLaterIfPaid(booked, sellerSpend, usd, shown, later) {
  void failSellerSpend(sellerSpend, usd, { shown, later })
    .then((charged) => { if (charged === false && usd > 0) adjustSpend(booked, 0); })
    .catch(() => {});
}
// Body fields the seller's published request contract (src/request-contract.js,
// projected on each external candidate) requires that `params` does not carry,
// or null. Names come from the contract's sellerProvided envelope
// (requestContractFields), each held to the identifier charset. A field inside
// an object ("query.text") is asked for by the object's name alone.
export function contractFieldsMissing(ext, params) {
  const required = requestContractFields(ext?.requestContract).required.body;
  if (!Array.isArray(required) || !required.length) return null;
  const have = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  const missing = required.filter((k) => typeof k === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(k) && !Object.hasOwn(have, k) && !Object.hasOwn(have, k.split(".")[0]));
  return missing.length ? missing.slice(0, 8) : null;
}

const toUsd = (price) => Number(String(price ?? "").replace(/[^0-9.]/g, "")) || 0;
// A chat completion seller cannot answer without its chat fields: a call that
// leaves one out is the caller's input, known before any seller is paid.
//
// A seller is a chat completion only by a real signal: its route ends
// /chat/completions; or it ends /messages AND its listing says chat (its
// category on a POST route, or a declared request contract on one that names
// `messages` or `model`). A bare /messages suffix is also a mailbox or an SMS route, which
// takes other fields and is never asked for these.
//
// The fields asked for are the seller's own when it declares them: the chat
// fields (model, messages, prompt, input) its request contract requires, so
// a seller that requires only `prompt` is not asked for `messages`, and one
// with a default model is not asked for `model`. With no declared body
// fields, an OpenAI-shaped route needs `model` and `messages`. Null when
// nothing is missing or the route is not a chat completion.
const CHAT_COMPLETIONS_PATH_RE = /\/chat\/completions\/?$/i;
const MESSAGES_PATH_RE = /\/messages\/?$/i;
// A model category, never the bare word "chat": a chat room's message list
// and a route that posts to a chat channel carry that word too.
const CHAT_CATEGORY_RE = /^(?:llm|llms|chat[ _-]completions?|inference|language[ _-]models?|text[ _-]generation)$/i;
const CHAT_FIELDS = ["model", "messages", "prompt", "input"];
const topField = (k) => (typeof k === "string" ? k.split(/[.[]/)[0] : "");
export function chatFieldsMissing(ext, params) {
  let path = "";
  try { path = new URL(String(ext?.url || "")).pathname; } catch { return null; }
  const contract = requestContractFields(ext?.requestContract);
  const requiredBody = Array.isArray(contract.required.body) ? contract.required.body.map(topField).filter(Boolean) : [];
  const optionalBody = Array.isArray(contract.optional.body) ? contract.optional.body.map(topField).filter(Boolean) : [];
  let chat = CHAT_COMPLETIONS_PATH_RE.test(path);
  // The Messages wire is a POST: a GET at /messages reads a list.
  if (!chat && MESSAGES_PATH_RE.test(path) && String(ext?.method || "POST").toUpperCase() === "POST") {
    chat = CHAT_CATEGORY_RE.test(String(ext?.category || "").trim())
      || (Array.isArray(ext?.tags) && ext.tags.some((t) => typeof t === "string" && CHAT_CATEGORY_RE.test(t.trim())))
      || [...requiredBody, ...optionalBody].some((k) => k === "messages" || k === "model");
  }
  if (!chat) return null;
  const have = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  const present = (f) => (f === "messages" ? Array.isArray(have.messages) && have.messages.length > 0
    : f === "model" ? typeof have.model === "string" && !!have.model.trim()
    : Object.hasOwn(have, f) && have[f] != null && have[f] !== "");
  const wanted = requiredBody.length ? CHAT_FIELDS.filter((f) => requiredBody.includes(f)) : ["model", "messages"];
  const missing = wanted.filter((f) => !present(f));
  return missing.length ? missing : null;
}

// Tools the executor refuses to dispatch regardless of price:
// - identity-bound (memory* AND my-usage): wallet-keyed — the tool reads the
//   SIGNED payment identity off the Express request (payerFromRequest / the
//   memory namespace). The executor invokes handlers as `def.handler(params)`
//   with no request, so the identity is absent: memory would key the wrong
//   namespace and my-usage would 502 on `req.header` — AFTER the buyer already
//   paid for route-execute. Worse, route-execute advertises all eight rails
//   while identity-bound tools are EVM-only, so even threading the request
//   through would break the identity contract. These MUST be called directly.
//   Guarded by isIdentityBoundRoute (the single source of truth in payments.js)
//   so this holds on a raw catalog, independent of server.js's flag mutation.
// - route-execute itself (no recursion).
// - tools that spend before settlement (spendsOwnWallet, long-running): the
//   executor runs them with no request, so the buyer's own credential bounds
//   and spend keying never reach them.
// - non-JSON bodies (binary/multipart uploads don't fit the {params} envelope).
export function dispatchable(def) {
  if (!def || typeof def.handler !== "function") return { ok: false, why: "tool has no internal handler" };
  // ANY execution tier, not just the base slug: before 2026-07-29 the max
  // tier could dispatch route-execute itself (nested routing fees on one
  // payment) because only the literal base slug was blocked.
  if (EXEC_SLUGS.has(def.slug)) return { ok: false, why: "cannot dispatch to another route-execute tier" };
  if (def.identityBound || isIdentityBoundRoute(def)) {
    return { ok: false, why: "identity-bound tools are wallet-keyed - call them directly so the signed payment identity is preserved" };
  }
  // Mints on this server's own key (src/own-origin-only.js): served only on
  // its own route, where a page on another site is refused.
  if (ownOriginOnlyRefusalOf(def)) return { ok: false, why: "this tool mints a one-time link on this server's key - call it directly" };
  if (spendsBeforeSettlement(def)) return { ok: false, why: "this tool spends before settlement or runs long - call it directly so its own payment checks apply" };
  const bodyType = def.discovery?.bodyType;
  if (bodyType && bodyType !== "json") return { ok: false, why: `bodyType "${bodyType}" is not dispatchable through the JSON params envelope` };
  // Per-request-priced tools (the metered gateway routes): their price is a
  // quote of the body, which no flat routing fee can cover, and the executor
  // invokes handlers with no request, so the quote/belt never run (review
  // 2026-08-27: $0.01 bought an uncapped Opus call through here).
  if (typeof def.quote === "function") return { ok: false, why: "per-request-priced tools are quoted from the body - call them directly so the 402 carries their real price" };
  return { ok: true };
}

export { isOwnPayoutAddress };
/** The first of a candidate's payout addresses that is ours, or null: the
 *  address it will be paid at (provenPayTo, the one the payer re-checks the
 *  signed accept against) and the wallets its evidence was measured at. */
export async function ownPayoutOf(ext, opts = {}) {
  const addrs = [ext?.provenPayTo, ext?.payTo, ...(Array.isArray(ext?.evidenceWallets) ? ext.evidenceWallets : [])];
  for (const a of addrs) if (await isOwnPayoutAddress(a, opts)) return String(a);
  return null;
}

// A JUDGED PICK NEEDS LEXICAL SUPPORT. The seller judge reads seller-written
// text, so a listing worded to win the judge could otherwise be bought ahead
// of the top-ranked seller on wording alone. The judge may reorder outside
// candidates only toward one whose own match score against the task meets a
// floor drawn from the index ranker's weights (src/x402-index.js routeQuery:
// 10 per query term that is a whole slug word, 4 per partial slug hit, 1 per
// description or tag hit). The name hit (2 per term) is left out of this
// score: the name is a free-text field the seller writes, and the index
// reads it into its description text too, so a name stuffed with task words
// would otherwise carry an override on its own. Every candidate is scored
// here the same way (the index's own `score` includes the name), and a pick
// needs:
//   - at least JUDGED_OVERRIDE_MIN_SCORE (4): one slug hit, or four task
//     terms in its description and tags;
//   - at least JUDGED_OVERRIDE_MIN_SHARE (half) of the best such score among
//     the candidates, so a pick far below the closest match is not taken.
// Below the floor the lexical order stands (the judge's answer is kept on the
// receipt).
export const JUDGED_OVERRIDE_MIN_SCORE = 4;
export const JUDGED_OVERRIDE_MIN_SHARE = 0.5;
// Task words that carry the task: three letters or more and not a function
// word, so a slug made of "an" and "to" cannot meet the judged-pick floor.
const SCORE_STOP_WORDS = new Set(["the", "and", "for", "with", "from", "into", "onto", "that", "this", "these", "those", "are", "was", "were", "has", "have", "had", "can", "use", "using", "get", "via", "per", "out", "all", "any", "its", "our", "your", "you", "not", "but", "how", "what", "which", "who", "when", "where", "why", "please", "then", "than", "also", "some", "each", "one", "two", "new"]);
// Filler ("tool", "api": src/query-terms.js) carries no task either.
const scoreTerms = (task) => [...new Set(String(task || "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 3 && !SCORE_STOP_WORDS.has(t) && !FILLER_TERMS.has(t)))].slice(0, 32);
export function lexicalScoreOf(task, row, { name = true } = {}) {
  if (name && Number.isFinite(row?.score)) return row.score;
  const terms = scoreTerms(task);
  // An outside row's own slug (matchSlug: the router reads the seller's text
  // as data) where the resolver kept it; the served slug otherwise.
  const slugWords = String(row?.matchSlug ?? row?.slug ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const nameText = String(row?.name || "").toLowerCase();
  const hay = `${row?.description || ""} ${Array.isArray(row?.tags) ? row.tags.join(" ") : ""}`.toLowerCase();
  let s = 0;
  for (const t of terms) {
    if (slugWords.includes(t)) s += 10; else if (slugWords.some((w) => w.includes(t))) s += 4;
    if (name && nameText.includes(t)) s += 2;
    if (hay.includes(t)) s += 1;
  }
  return s;
}
/** The match a judged pick is held to: slug, description and tags, never the name. */
export const overrideScoreOf = (task, row) => lexicalScoreOf(task, row, { name: false });
export function judgedOverrideAllowed(task, candidates, chosen) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (!chosen || chosen === list[0]) return { ok: true };
  const scoreOf = (r) => overrideScoreOf(task, r);
  const best = Math.max(0, maxOf(list.map(scoreOf)));
  const score = scoreOf(chosen);
  const floor = Math.max(JUDGED_OVERRIDE_MIN_SCORE, best * JUDGED_OVERRIDE_MIN_SHARE);
  return score >= floor ? { ok: true, score, floor } : { ok: false, score, floor, best };
}

// A PURCHASE NEEDS A MATCH, NOT ONLY VOLUME. The resolver ordered gated
// candidates by settled count alone, so a high-volume seller whose listing
// shares one word with the task was bought ahead of the seller that does the
// task. Before anything is probed or paid, every candidate is held to the
// match floor (the judged pick's own score, overrideScoreOf: slug,
// description and tags, never the name):
//   - below ROUTE_MATCH_MIN_SCORE, or below one point per task term when the
//     task has fewer terms than that, it is not bought at all;
//   - below JUDGED_OVERRIDE_MIN_SHARE of the best candidate's score it is
//     kept only as a fallback, after every candidate that meets the share.
// Within each band the incoming order stands (most settled first on EVM
// chains), and `group` keeps bands inside groups (proven before unproven).
// No candidate left is the judged_no_match refusal: nothing is spent.
export const ROUTE_MATCH_MIN_SCORE = JUDGED_OVERRIDE_MIN_SCORE;
export function routeMatchOrder(task, candidates, { group = () => 0 } = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const terms = scoreTerms(task).length;
  const floor = Math.min(ROUTE_MATCH_MIN_SCORE, Math.max(1, terms));
  const rows = list.map((r, i) => ({ r, i, s: overrideScoreOf(task, r), g: Number(group(r)) || 0 }));
  const kept = rows.filter((x) => x.s >= floor);
  const best = Math.max(0, maxOf(kept.map((x) => x.s)));
  const share = best * JUDGED_OVERRIDE_MIN_SHARE;
  kept.sort((a, b) => (a.g - b.g) || ((a.s >= share ? 0 : 1) - (b.s >= share ? 0 : 1)) || (a.i - b.i));
  return { items: kept.map((x) => x.r), dropped: rows.length - kept.length, floor, best, share };
}

// A GAP TASK BUYS ONLY A ROW NAMED FOR IT. A task that asks for a capability
// on the gap list (src/capability-gaps.js) is a miss on /api/find and
// /api/route unless a row is named for the capability, slug or name. The
// external leg holds the same rule: of the outside candidates for such a
// task, only one named for the capability may be judged, probed or bought,
// whatever a judge or a description says. Any other task: the list as given
// (the same array), so nothing else changes.
export function gapNamedCandidates(task, candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  const gap = capabilityGap(task);
  if (!gap) return { items: list, dropped: 0, gap: null };
  const items = list.filter((c) => gapNamedBy(gap, c?.slug, c?.name));
  return { items, dropped: list.length - items.length, gap };
}

/** What the outside-seller judge reads of one candidate: the seller's host,
 *  slug, description and tags through the shared judge screen
 *  (judgeReadableListing in src/listing-screen.js, the one decide's judge
 *  reads). A listing the listing screen flags whole reaches the judge with no
 *  description or tags; every sentence written to the reader is dropped from
 *  the rest; the host, slug and tags are screened each alone and read
 *  together, so a sentence split across tags is read whole, and the name,
 *  description and tags are read side by side as the judge's object writes
 *  them, bounded as it bounds them, so a sentence cut across two fields is
 *  read whole too. */
export function sellerJudgeListing(r) {
  const raw = String(r?.description || r?.name || "");
  const clean = !looksLikeListingInjection(raw);
  let host;
  try { host = new URL(r?.seller || r?.url).host; } catch { host = String(r?.seller || r?.url || ""); }
  return judgeReadableListing({
    host,
    slug: String(r?.slug || ""),
    description: clean ? raw : "",
    tags: clean && Array.isArray(r?.tags) ? r.tags.filter((t) => typeof t === "string") : [],
  }, { links: false, max: CRITERION_DESC_MAX, nameMax: CRITERION_NAME_MAX, tagMax: CRITERION_TAG_MAX, shownTags: CRITERION_TAGS_MAX });
}
/** Whether the router may buy this outside listing, as people data goes.
 *  The rule (src/route-category.js) decides first: a listing it refuses is
 *  refused (`by: "rule"`) and no model is asked. A listing it passes whose
 *  words touch people (peopleAdjacent) is asked of the people-data judge
 *  (src/tool-judge.js judgePeopleData) over the screened listing
 *  (sellerJudgeListing); a probability at or over PEOPLE_REFUSE_PROBABILITY
 *  refuses it (`by: "judge"`). No judgment (unavailable, over the ceiling,
 *  timed out, unreadable) leaves the rule's pass standing (`judged: false`):
 *  the judge only ever adds a refusal, so seller text that steers it can at
 *  most give back the rule's own verdict. Never throws. */
export async function peopleDataVerdict(ext, { judge = judgePeopleData, timeoutMs } = {}) {
  if (routeExcludedCategory(ext)) return { refuse: true, by: "rule" };
  if (!peopleAdjacent(ext)) return { refuse: false, by: "rule" };
  let j = null;
  try { j = await judge(sellerJudgeListing(ext), { timeoutMs }); } catch { j = null; }
  const p = j && typeof j.personal === "number" && Number.isFinite(j.personal) ? j.personal : null;
  if (p == null) return { refuse: false, by: "rule", judged: false };
  if (p >= PEOPLE_REFUSE_PROBABILITY()) return { refuse: true, by: "judge", p };
  return { refuse: false, by: "judge", p };
}
/** What /api/route's judge reads of one row: the same screened listing
 *  (sellerJudgeListing; our own rows under the host "agent402"), and the
 *  price as a figure we format from the parsed number (priceUsd), never the
 *  row's price string: a manifest may declare any text as its price, and
 *  nothing is added to a screened field after the screen ran. Every field
 *  reaches the judge inside its one JSON object (src/tool-judge.js
 *  criteriaFor). */
export function routeJudgeListing(r) {
  const seen = sellerJudgeListing(r?.seller === "self" ? { ...r, seller: "https://agent402" } : r);
  const usd = typeof r?.priceUsd === "number" && Number.isFinite(r.priceUsd) && r.priceUsd >= 0 ? r.priceUsd : null;
  const price = usd == null ? "" : ` ($${Number(usd.toPrecision(6))})`;
  return { name: `${seen.name}${price}`.trim(), description: seen.description, tags: seen.tags };
}
/** The judged order over gated outside candidates (src/tool-judge.js
 *  orderByJudgment, reading sellerJudgeListing). A judged reorder stands only
 *  when its pick's own match score meets the floor (judgedOverrideAllowed);
 *  below it the lexical order is kept and the judge's answer rides on the
 *  selection. A pinned target was already chosen and is not judged here. */
export async function judgeSellerOrder(task, input, opts = {}) {
  // The match floor first (routeMatchOrder): a candidate below it is never
  // judged or bought, and none left is a refusal before any judge call.
  const floored = routeMatchOrder(task, input, { group: (r) => (r?.unproven ? 1 : 0) });
  if (!floored.items.length) return { items: [], refused: true, selection: { method: "lexical", reason: "below_match_floor", floor: floored.floor, dropped: floored.dropped } };
  const candidates = floored.items;
  let ordered = await orderByJudgment(task, candidates, sellerJudgeListing, opts);
  if (!ordered.refused && ordered.items?.[0] && ordered.items[0] !== candidates[0]
    && (ordered.selection?.method === "judged" || ordered.selection?.method === "judged-tie")) {
    const gate = judgedOverrideAllowed(task, candidates, ordered.items[0]);
    if (!gate.ok) ordered = { ...ordered, items: candidates, selection: { method: "lexical", judged: { ...ordered.selection }, overrideRefused: { reason: "below_lexical_floor", score: gate.score, floor: gate.floor } } };
  }
  return ordered;
}

// THE EVM SPENDING WALLET'S LAST READING ON A CHAIN, for a refusal before
// signing. One key, one balance per chain: Base reads upstreamBuyerStatus and
// every other EVM buyer chain evmBuyerChainStatus, each with its own 5 min
// cache (the one /api/gateway-status fills), so a warm reading lands within
// one event-loop turn; a cold one finishes in the background and this call
// goes ahead on what was known.
const walletStatusSeen = new Map(); // chain -> last reading
const walletStatusReading = new Map(); // chain -> in-flight read
export async function cachedSpendingWalletStatus(chain = "base") {
  const c = isEvmBuyerChain(chain) ? chain : "base";
  if (!walletStatusReading.has(c)) {
    walletStatusReading.set(c, Promise.resolve()
      .then(() => (c === "base" ? upstreamBuyerStatus() : evmBuyerChainStatus(c)))
      .then((st) => { walletStatusSeen.set(c, st || null); }, () => {})
      .finally(() => { walletStatusReading.delete(c); }));
  }
  await new Promise((r) => setImmediate(r));
  return walletStatusSeen.get(c) ?? null;
}
/** True only when the chain's reading says the wallet is low. Unknown never blocks. */
export async function spendingWalletReadsLow(read = cachedSpendingWalletStatus, chain = "base") {
  try { return (await read(chain))?.status === "low"; } catch { return false; }
}
/** `text` ending as a sentence: as written when it already does, else cut
 *  back to its last whole word and closed with an ellipsis (three dots).
 *  One pass from the end, so its time is linear in the text's length. */
export function closedSentence(text) {
  const s = String(text ?? "").trim();
  if (!s || ".!?".includes(s[s.length - 1])) return s;
  const isSpace = (c) => c.trim() === "";
  let end = s.length;
  while (end > 0 && !isSpace(s[end - 1])) end--; // the cut word
  while (end > 0 && (isSpace(s[end - 1]) || ".,;:-".includes(s[end - 1]))) end--; // what joined it
  return `${end > 0 ? s.slice(0, end) : s}...`;
}

/** The refusal while the spending wallet reads low; the charge sentence on a
 *  route call only (src/not-charged.js). */
export const walletLowMessage = (req) => `Paying outside sellers is temporarily unavailable.${notChargedOn(req)} Retry later.`;
/** A cold seller list (the first catalog build after a restart) is waited on
 *  for at most the payment window's remaining time less this reserve: the 4 s
 *  the run needs after resolution (the budget check below) plus one bound
 *  probe (3 s) of the candidates the list yields. */
export const CATALOG_WAIT_RESERVE_MS = 7000;
export const CATALOG_WARMING_RETRY_AFTER_S = 30;
/** The uncharged refusal while a chain's seller list is still loading. */
export const catalogWarmingMessage = (req, chain) => `The list of outside sellers on ${chain} is still loading after a restart, so no seller was tried. Nothing was spent.${notChargedOn(req)} Retry in about ${CATALOG_WARMING_RETRY_AFTER_S} seconds.`;

// Buyer payment network (CAIP-2) -> the external settlement chain it can fund.
// External routing is SELF-FUNDING per chain: the buyer's settlement lands on
// our payTo for that chain, and we pay the seller from the SAME chain's
// spending wallet — so the chain the buyer paid on decides where we spend.
export const EXTERNAL_CHAIN_BY_NETWORK = {
  "eip155:8453": "base",
  // Both spellings of Algorand mainnet (src/avm-network.js): the 402 carries
  // the CAIP-2 form, and a payment naming the full-hash form is folded to it
  // before the paywall, but a seller row may still carry either.
  [ALGORAND_MAINNET_CAIP2]: "algorand",
  [ALGORAND_MAINNET_LEGACY_CAIP2]: "algorand",
  // Solana buyers fund the SVM spending wallet, which pays Solana sellers
  // (src/solana-buyer.js). Mainnet genesis only - devnet never maps.
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "solana",
  // MPP/tempo buyers (Authorization: Payment, tempo/charge) fund the Tempo
  // spending wallet, which pays MPP sellers on Tempo (src/tempo-buyer.js).
  "eip155:4217": "tempo",
};
// The other EVM chains the same spending wallet pays on (src/evm-buyer-chains.js),
// each its own leg: a buyer who paid on Polygon is routed to Polygon sellers.
// Kept OUT of the static map above, which the public pages read as the chains
// the router pays on: an EVM chain joins only while SOR_EVM_CHAINS lists it.
/** The chains the router pays outside sellers on right now: every chain in
 *  the static map, plus each EVM chain SOR_EVM_CHAINS lists. What the public
 *  pages name, so they neither under- nor over-state the set. */
export function routerPayChains() {
  return [...new Set([...Object.values(EXTERNAL_CHAIN_BY_NETWORK), ...enabledEvmBuyerChains().filter((c) => c !== "base")])];
}
/** The external chain a buyer's payment network routes to, or undefined. */
export function externalChainOfNetwork(net) {
  const fixed = EXTERNAL_CHAIN_BY_NETWORK[net];
  if (fixed) return fixed;
  const evm = EVM_BUYER_CHAIN_BY_NETWORK[net];
  return evm && evmBuyerChainEnabled(evm) ? evm : undefined;
}
// Which external chains a buyer on `payNet` may be routed to, in order. The
// buyer's own chain first (self-funding). Base buyers may ALSO fall through
// to Tempo/MPP sellers when the operator opts in (SOR_TEMPO_FROM_BASE=true):
// that spends the Tempo wallet against Base revenue, so it is a treasury
// float decision, not a default.
export function externalChainsFor(payNet, supported, { tempoFromBase = process.env.SOR_TEMPO_FROM_BASE === "true" } = {}) {
  // An EVM chain the operator has not listed in SOR_EVM_CHAINS maps to no
  // chain at all, so it is never dispatched, whatever `supported` says.
  const own = externalChainOfNetwork(payNet);
  const chains = [];
  if (own && supported.includes(own)) chains.push(own);
  if (own === "base" && tempoFromBase && supported.includes("tempo")) chains.push("tempo");
  return chains;
}
// Chain -> the id we advertise and book under: the first one listed for it
// above (a chain with an alias lists its canonical id first).
const EXTERNAL_CHAIN_CAIP2 = {};
for (const [caip2, chain] of Object.entries(EXTERNAL_CHAIN_BY_NETWORK)) EXTERNAL_CHAIN_CAIP2[chain] ??= caip2;
for (const c of Object.values(EVM_BUYER_CHAINS)) EXTERNAL_CHAIN_CAIP2[c.name] ??= c.caip2;

// TRAJECTORY SEAM: one listener that hears each step of the external leg (the
// candidates resolved, each seller tried or skipped, each outcome), so
// scripts/test-golden-trajectories.js can grade every step and not only the
// answer. No listener is set in production, where every call is a no-op.
let trajectoryListener = null;
export function setTrajectoryListenerForTest(fn) {
  if (process.env.NODE_ENV === "production") throw new Error("the trajectory listener is a test seam");
  trajectoryListener = typeof fn === "function" ? fn : null;
}
const traceStep = (req, step, data) => {
  if (!trajectoryListener) return;
  try { trajectoryListener(req, step, data); } catch { /* a listener never changes a payment */ }
};

// What this run did, noted on the request for the operator's router-call
// report (src/router-calls.js, recorded by server.js once the settlement is
// decided): our own tool and whether it answered, or the outside seller last
// tried, its chain, what our wallet signed over the run and whether the
// seller delivered. Never the task text, the params or an answer.
export function noteRouterRun(req, patch) {
  if (!req || typeof req !== "object") return;
  try {
    const cur = req.__routerRun && typeof req.__routerRun === "object" ? req.__routerRun : {};
    const next = { ...cur, ...patch };
    if (patch.kind === "external") {
      next.attempts = (Number(cur.attempts) || 0) + 1;
      next.spentUsd = (Number(cur.spentUsd) || 0) + (Number(patch.spentUsd) || 0);
      // Each seller bought from and delivered: a decide run has several.
      if (patch.delivered === true && patch.sellerPaid === true) next.legs = [...(cur.legs || []), { seller: patch.seller, chain: patch.chain }].slice(0, 50);
    }
    req.__routerRun = next;
  } catch { /* a note never changes a payment */ }
}

export function buildRouteExecuteTool({ getCatalog, baseUrl = "", tier = EXEC_TIERS[0], resolveExternal = null, payExternal = null, externalEnabled = () => false, externalChains = () => ["base"], spendingWalletStatus = cachedSpendingWalletStatus, recordPurchase = recordRouterPurchase, retractPurchase = retractRouterPurchase, signPurchase = null, judgePeople = judgePeopleData }) {
  const EXEC_PRICE_USD = tier.execPriceUsd;
  const UNDERLYING_MAX_USD = tier.underlyingMaxUsd;
  const routeSuffix = tier.slug.replace("route-execute", "");
  return {
    route: `POST /api/route/execute${routeSuffix}`,
    name: routeSuffix ? `Route and execute (${routeSuffix.slice(1)} tier)` : "Route and execute",
    slug: tier.slug,
    category: "agent",
    price: `$${EXEC_PRICE_USD.toFixed(2)}`,
    // Read by /guides/smart-order-router to render the tier table from the catalog.
    underlyingMaxUsd: UNDERLYING_MAX_USD,
    // Pays an outside seller from one of this server's own wallets inside the
    // handler, i.e. before the buyer's own payment settles. Read by
    // spendsBeforeSettlement (composite-spend-guard.js).
    spendsOwnWallet: true,
    // Buys from an outside seller with our wallet: sold for a wallet payment only,
    // never for prepaid credits or a card (src/third-party-routes.js).
    paysThirdPartySeller: true,
    // Chooses among shortlisted tools with a judgment model (src/tool-judge.js)
    // when one is configured; the tool page says so (src/pages.js).
    judgedChoice: true,
    description:
      `Describe a task (or name a slug) and the Smart Order Router resolves the best-matching tool and RUNS it in the same call, for a flat $${EXEC_PRICE_USD.toFixed(2)} covering any tool listed at $${UNDERLYING_MAX_USD} or less, from THIS host's catalog or any external seller in the open index: an x402 seller, or an MPP seller on Tempo (Agent402 buys the result over x402 or MPP and sells it to you). One payment, one request, result + receipt. When this server signs receipts, an outside purchase's receipt also carries purchaseReceipt, a signed record of what the router bought (seller URL, price, chain, settlement transaction, request and result digests) that anyone can check at /api/receipts/verify. /api/route quotes which tier a task needs; pricier tools return a self-correcting 409 with their direct route.`,
    // Tags are the discoverability surface: a tag hit scores +3 in the ranker
    // (vs +1 for a description substring), and an audit on 2026-07-28 found
    // the natural phrasings agents actually use - "buy a tool from another
    // seller", "pay an external api on my behalf" - resolved to unrelated
    // tools because none of those words were tags. Each word below is a term
    // a buyer would type for THIS capability, not a synonym grab.
    tags: ["router", "sor", "execute", "dispatch", "meta", "agent", "x402",
      "buy", "purchase", "seller", "external", "resell", "source", "third-party",
      "outsource", "marketplace", "cross-seller",
      ...(routeSuffix ? [`${routeSuffix.slice(1)}-tier`] : [])],
    discovery: {
      bodyType: "json",
      // A wallet-only tool resolved from a task: the router's use. A pure-CPU
      // tool such as hash runs free with proof-of-work, so it would teach the
      // dearest way to run a free tool.
      input: tier.externalExample
        ? { task: EXTERNAL_EXAMPLE_INPUT.task, include: EXTERNAL_EXAMPLE_INPUT.include, params: { ...EXTERNAL_EXAMPLE_INPUT.params } }
        : { task: "look up the DNS records of a domain", params: { name: "example.com", type: "A" } },
      inputSchema: {
        properties: {
          task: { type: "string", description: "Task description, e.g. \"look up the DNS records of a domain\" - resolved via the same ranker as /api/find. Provide task OR slug." },
          slug: { type: "string", description: "Exact tool slug to execute (skips ranking). Provide task OR slug." },
          params: { type: "object", description: "Input for the resolved tool, matching its inputSchema (default {})" },
          include: { type: "string", description: 'Where to route: default runs a tool from THIS host\'s catalog; "external" routes to the best-matching x402 seller in the OPEN index, buys the result from it and sells it to you (marked untrustedContent). Requires task (not slug).' },
          maxUsd: { type: "number", description: `Refuse tools listed above this underlying price (default and ceiling: $${UNDERLYING_MAX_USD})` },
        },
      },
      output: {
        example: tier.externalExample ? {
          receipt: { slug: "weather", route: "POST https://seller.example/weather", underlyingPriceUsd: 0.002, paidUsd: EXEC_PRICE_USD, ...resaleMarginFields(EXEC_PRICE_USD - 0.002), seller: "https://seller.example", external: true, settleTx: "0x…", settleNetwork: "eip155:8453", wire: "x402", resolvedBy: "task-external", ts: "2026-07-10T00:00:00.000Z", callRef: "sha256:…  (recomputable: sha256 of {\"nonce\":<payment authorization nonce>,\"slug\":…,\"ts\":…} - null on nonce-less calls)" },
          result: { forecast: ["…"], untrustedContent: true },
        } : {
          receipt: { "slug": "dns", route: "GET /api/dns", underlyingPriceUsd: 0.001, paidUsd: EXEC_PRICE_USD, ...resaleMarginFields(EXEC_PRICE_USD - 0.001), seller: "internal", resolvedBy: "task", ts: "2026-07-10T00:00:00.000Z", callRef: "sha256:…  (recomputable: sha256 of {\"nonce\":<payment authorization nonce>,\"slug\":…,\"ts\":…} - null on nonce-less calls)" },
          result: { name: "example.com", type: "A", records: ["…"] },
        },
      },
    },
    handler: async (input, req) => {
      if (input == null || typeof input !== "object") throw bad("Request body must be a JSON object");
      const catalog = getCatalog();
      const params = input.params != null ? input.params : {};
      if (typeof params !== "object" || Array.isArray(params)) throw bad('"params" must be an object matching the resolved tool\'s inputSchema');
      const cap = Math.min(Number(input.maxUsd) > 0 ? Number(input.maxUsd) : UNDERLYING_MAX_USD, UNDERLYING_MAX_USD);
      // `target` pins the external leg to ONE endpoint (the decide executor
      // runs a planned step this way). It only narrows: the endpoint must still
      // be a candidate the resolver would have chosen from, so every gate
      // (proven seller, cap, chain, live probe, refusal memos) still applies.
      let target = null;
      if (input.target != null) {
        if (input.include !== "external") throw bad('"target" applies only with include:"external"');
        try { const u = new URL(String(input.target)); if (u.protocol !== "https:" || String(input.target).length > BOUND_URL_MAX_CHARS) throw 0; target = u.href; }
        catch { throw bad('"target" must be one https URL from the index'); }
      }

      // Resolve: explicit slug wins; otherwise rank the task with the same
      // lexical ranker behind /api/find and walk down until a dispatchable,
      // in-budget tool is found (the top hit may be excluded or over-cap).
      let def = null;
      let resolvedBy;
      let selection = null; // how a task-resolved internal tool was chosen (receipt)
      const bySlug = new Map(Object.values(catalog).map((d) => [d.slug, d]));
      if (input.slug != null) {
        resolvedBy = "slug";
        def = bySlug.get(String(input.slug)) || null;
        if (!def) throw bad(`Unknown slug ${JSON.stringify(stripHiddenCharacters(String(input.slug).slice(0, 640)).slice(0, 80))} - resolve one with /api/find?q=<task>`, 404);
        const d = dispatchable(def);
        if (!d.ok) throw bad(`Tool "${def.slug}" is not dispatchable here: ${d.why}`, 409);
        if (toUsd(def.price) > cap) {
          const up = routeExecuteHint(toUsd(def.price));
          throw bad(`Tool "${def.slug}" is listed at $${toUsd(def.price)} - above this endpoint's $${cap} underlying cap.${up && up.tool !== tier.slug ? ` Use ${up.tool} (${up.price}) to run it through the router, or call` : " Call"} it directly: ${def.route}${baseUrl ? ` on ${baseUrl}` : ""}`, 409);
        }
      } else if (typeof input.task === "string" && input.task.trim()) {
        resolvedBy = "task";
        // A task is searched for a seller: a 404 from here on is "no seller".
        noteRouterRun(req, { searched: true });

        // EXPLICIT external routing (include:"external") — the marketable path:
        // "run this on a tool from the OPEN x402 ecosystem, not our catalog."
        // First-class, not a fallback: with 500+ internal tools a loose ranker
        // always matches SOMETHING, so external must be a deliberate buyer
        // choice to fire reliably. We resolve the best external Base-payable
        // seller, buy from it via x402, and resell the result.
        // Spend stays bounded to when the buyer asked for it. Gated on
        // SOR_EXTERNAL_ENABLED until a real external buy proves it live.
        if (input.include === "external") {
          if (!externalEnabled() || !resolveExternal) throw bad("External routing is not enabled on this host", 409);
          // CHAIN-MATCHED external settlement: we pay the seller from the same
          // chain the buyer paid US on, so external routing funds itself per
          // chain (buyer settles to our payTo on chain X, we spend from the
          // chain-X spending wallet). Refuse chains without a configured
          // spending wallet (a 4xx cancels the buyer's settlement — they are
          // not charged). Internal routing stays available on every chain.
          // Fail CLOSED for a PAID request: if a payment header is present but
          // its network doesn't map to a supported chain, refuse (a genuine
          // buyer always has a readable network; an unreadable one on a paying
          // request is the only residual bypass of the chain-match rule). No
          // payment header at all (free/PoW mode) defaults to the Base path —
          // external can't run there without a wallet anyway.
          const supported = externalChains();
          const payNet = buyerPaymentNetwork(req);
          const hasPayment = !!paymentHeaderOf(req) || !!req?.mppTempoCredential;
          const chains = hasPayment ? externalChainsFor(payNet, supported) : (supported.includes("base") ? ["base"] : []);
          if (!chains.length) {
            const offer = supported.map((c) => `${c} (${EXTERNAL_CHAIN_CAIP2[c]})`).join(" or ");
            throw bad(`External routing settles on ${offer} - this request paid on ${payNet || "an unreadable network"}. Pay on a supported chain for include:"external", or use internal routing (works on every chain).`, 409);
          }
          // First chain that resolves a candidate wins: the buyer's own chain,
          // then (opt-in) Tempo/MPP sellers for Base buyers.
          // TEMPO TIME BUDGET. A Tempo buyer's credential is a signed tx the
          // CLIENT bounded in time (mppx signs validBefore = now + ~25s), and
          // our settlement broadcasts AFTER the handler. An external buy that
          // outlives that window is work done and an upstream seller paid,
          // then a refused settle: the buyer sees 402 and we ate the seller's
          // price (measured 2026-08-27: a 69s external scrape was lost, a 23s
          // one settled). So on Tempo the external leg runs
          // under a budget: refuse BEFORE spending when resolution ate it,
          // and hand the seller call a timeout that keeps the whole handler
          // inside the window. A 504 cancels settlement; the only loss is the
          // bounded seller price on a seller that answered too slowly.
          const tempoBudgetMs = req?.mppTempoCredential ? (Number(process.env.SOR_TEMPO_BUDGET_MS) || 16000) : null;
          // AVM payments are signed for a short round window by default, so the
          // external leg runs under a budget there too.
          const avmBudgetMs = tempoBudgetMs == null && String(payNet || "").startsWith("algorand:") ? (Number(process.env.SOR_AVM_BUDGET_MS) || 16000) : null;
          // An SVM payment is a transaction signed against a recent blockhash,
          // and the facilitator broadcasts it after the handler: the leg ends
          // a settle margin inside what that blockhash has left, as the chain
          // reads it (svmLegBudgetMs), the same rule as above.
          const svmBudgetMs = tempoBudgetMs == null && String(payNet || "").startsWith("solana:") ? svmLegBudgetMs(req) : null;
          const windowBudgetMs = tempoBudgetMs ?? avmBudgetMs ?? svmBudgetMs;
          const startedAt = Date.now();
          const remainingMs = () => (windowBudgetMs == null ? null : windowBudgetMs - (Date.now() - startedAt));
          // REQUEST-SCOPED BOUND for the buyer's refusal wait. After a refused
          // paid retry payX402 waits for the credential it sent to EXPIRE before
          // it will treat "no debit" as proof and fall through to the next
          // seller (up to ~90 s on Solana, the refusal window on Base). That
          // wait must never outlive this request: every chain gets a deadline
          // (a short rail's budget where one exists, else SOR_EXTERNAL_DEADLINE_MS,
          // under the 300 s our own 402 advertises), and the remaining budget
          // rides into payExternal as refusalMaxWaitMs. A wait cut short keeps
          // the hold (nothing falls through), so the bound is money-safe. An
          // EVM buyer's own authorization bounds the wait too when it ends
          // sooner (its validBefore less the facilitator's settle rule and a
          // margin, src/evm-validity.js): a wait past that point could only
          // end in a second seller paid for a payment that cannot settle.
          const defaultDeadlineMs = Math.max(30_000, Number(process.env.SOR_EXTERNAL_DEADLINE_MS) || 240_000);
          const credentialMs = windowBudgetMs == null ? evmCredentialBudgetMs(req) : null;
          const ownDeadlineMs = windowBudgetMs ?? (credentialMs != null && credentialMs < defaultDeadlineMs ? Math.max(0, credentialMs) : defaultDeadlineMs);
          // Through the CDN proxy the answer must also start inside the
          // proxy's wait (src/cdn-sync-window.js); a shorter wait keeps the
          // hold, as above, so the nearer bound is money-safe.
          // Through the CDN the seller call shares that wait too: past it the
          // proxy has cut the connection and an answer reaches nobody, so the
          // payer's own timeout is narrowed to what is left (never under 3 s).
          const cdnLeftMs = cdnSyncLeftMs(req);
          const externalDeadlineMs = cdnLeftMs != null ? Math.max(0, Math.min(ownDeadlineMs, cdnLeftMs - 5_000)) : ownDeadlineMs;
          const refusalBudgetMs = () => Math.max(0, externalDeadlineMs - (Date.now() - startedAt));
          // THE SELLER CALL'S OWN DEADLINE, where this request has one: a
          // short rail's budget, or the proxy's wait. It rides into the payer
          // as `deadlineMs`, the budget for the whole purchase (the unpaid
          // request, the signature and the paid request together), so a seller
          // slow on both requests is not paid after the buyer's own payment
          // has lapsed or after the answer can reach nobody. Null = neither
          // applies, and the payer keeps its per-request timeout alone.
          const callBudgetLeftMs = () => (windowBudgetMs != null ? remainingMs() : cdnLeftMs != null ? refusalBudgetMs() : null);
          // FALLTHROUGH ON A SELLER 5xx. Resolve up to SOR_MAX_CANDIDATES live
          // sellers (ranked, settled-desc) for the first chain that has any, so
          // a seller whose OWN upstream is down (a seller's Pyth feed,
          // 2026-09-01) does not fail a route another seller can serve. Only a
          // 5xx from the PAID leg advances - a 4xx cancels settlement and means
          // our request is wrong, and a receipt means we already paid.
          const MAX_CANDIDATES = Math.max(1, Number(process.env.SOR_MAX_CANDIDATES || "3"));
          // Bound the number of SIGNED payments ONE request may cause. Each attempt is
          // already amount-capped and the per-payer / per-chain ceilings bound the
          // aggregate, but nothing bounded the COUNT inside a single call: a caller
          // quoted one price could cause several signatures by choosing a task whose
          // candidates all take payment and then fail.
          //
          // Only attempts that actually SIGNED count - a candidate skipped at
          // resolution (over cap, wrong chain, no model) costs nothing and must not
          // consume the budget. Malformed reads as 1, never as unlimited.
          // A belt only: a committed or unanswered leg never falls through, so
          // a second signed attempt in one request cannot happen.
          const MAX_PAID_ATTEMPTS = (() => {
            const raw = String(process.env.SOR_MAX_PAID_ATTEMPTS ?? "").trim();
            if (!raw) return 1;
            const n = Number(raw);
            return Number.isInteger(n) && n >= 1 && n <= 10 ? n : 1;
          })();
          // The requested model rides into resolution so a chat seller that
          // publishes a model list without it is skipped before anything is
          // probed or paid (a seller can charge on the 400 it answers).
          const wantModel = typeof input.params?.model === "string" && input.params.model.trim() ? input.params.model.trim() : null;
          let candidateList = []; let chain = chains[0]; let lastDrops = null; let lastNoMatch = null; let warmingChain = null;
          // Candidates set aside because the task asks for a capability none
          // of them is named for (gapNamedCandidates), here or in the resolver.
          let gapSetAside = 0; let gapAsked = null;
          // A hand-off-only job (src/capability-gaps.js `handOff`: messages,
          // calls or mail to people, data whose source bars resale) is never
          // bought: refused before any seller is resolved, judged or probed,
          // and before any booking, signature or spend reservation.
          const handOff = handOffGap(input.task);
          if (handOff) {
            traceStep(req, "hand_off_only", { gap: handOff.id });
            // A personal-data family's sellers are also left out of /api/route
            // (src/route-category.js), so no pointer there is given for one.
            // Licensed market data points to the directory page instead,
            // where a buyer pays a listed seller directly.
            throw bad(`The router lists outside sellers for ${capabilityGapLabel(handOff.id)} and does not buy them: ${handOff.handOff}. A buyer can pay one directly. Nothing was bought.${notChargedOn(req)}${handOff.licensed ? ` ${marketDataDirectoryNote(directoryQueryOf(handOff))}` : handOff.routeListed === false ? "" : " Try /api/route?q=<task>&include=external to see them."}`, 404);
          }
          // The payer this call spends for (keyed as the debt ceiling below
          // keys it), read once before resolution: a seller this payer is
          // excluded from (its answer there held a person's data) or one held
          // out for unscanned answers is filtered out of the candidates, and
          // the resolver is asked for that many more, so the buyer is served
          // by the next eligible seller as if the filtered one were not
          // listed. With no exclusion and no hold the call is unchanged.
          const routePayer = payerFromRequest(req)
            || (req?.mppTempoSender ? `tempo:${req.mppTempoSender}` : null)
            || (req ? await nonEvmPayerFromRequest(req) : null)
            || (req?.creditsSettled === true && typeof req.creditsKeyId === "string" && req.creditsKeyId ? `credits:${req.creditsKeyId}` : null)
            || (req?.ip ? `ip:${limiterKey(String(req.ip))}` : null);
          const excludedForPayer = (c) => peopleDataExcluded(c?.url, routePayer) || peopleDataExcluded(c?.seller, routePayer);
          const notForThisPayer = (c) => excludedForPayer(c) || unscannedHeld(c?.url) || unscannedHeld(c?.seller) || weakHeld(c?.url) || weakHeld(c?.seller);
          const extraCandidates = Math.min(5, excludedSellerCount(routePayer) + unscannedHeldCount() + weakHeldCount());
          let filteredForPayer = 0, pausedForPayer = false;
          for (const c of chains) {
            // A seller list still loading (a cold catalog) is waited on for
            // at most what this payment's window has left less the reserve
            // the rest of the run needs; null (no window) waits as before.
            const catalogWaitMs = windowBudgetMs != null ? Math.max(0, remainingMs() - CATALOG_WAIT_RESERVE_MS) : null;
            const found = await resolveExternal(input.task, { cap, baseUrl, chain: c, limit: MAX_CANDIDATES + extraCandidates, wantModel, params, catalogWaitMs, ...(target ? { onlyUrl: target } : {}) });
            if (found && found.__gateDrops?.byReason?.catalog_warming) warmingChain = warmingChain || c;
            const named = gapNamedCandidates(input.task, Array.isArray(found) ? found : (found ? [found] : []));
            let list = named.items;
            if (extraCandidates > 0) {
              const kept = list.filter((x) => !notForThisPayer(x)).slice(0, MAX_CANDIDATES);
              filteredForPayer += list.filter(notForThisPayer).length;
              pausedForPayer ||= list.some(excludedForPayer);
              if (list.__gateDrops) kept.__gateDrops = list.__gateDrops;
              list = kept;
            }
            if (named.gap) { gapAsked = named.gap; gapSetAside += named.dropped + Number(found?.__gateDrops?.byReason?.capability_gap || 0); }
            // Keep the tally from the LAST chain tried even when it resolved
            // nothing, or an all-empty run would report no reason at all.
            if (found && found.__gateDrops) lastDrops = found.__gateDrops;
            if (found && found.__judgedNoMatch) lastNoMatch = found.__judgedNoMatch;
            if (list.length) { candidateList = list; chain = c; break; }
          }
          // The seller list for this chain is still loading after a restart:
          // nothing was tried and nothing spent. Answered at once, uncharged,
          // with a short Retry-After, never as a spent time budget.
          if (!candidateList.length && warmingChain) {
            throw Object.assign(bad(catalogWarmingMessage(req, warmingChain), 503), { retryAfter: CATALOG_WARMING_RETRY_AFTER_S, attribution: "ours", warming: true });
          }
          if ((avmBudgetMs != null || svmBudgetMs != null) && remainingMs() < 4000) {
            throw bad(`Resolving an external seller used this payment's time budget. Nothing was spent.${notChargedOn(req)} Retry with a fresh payment, or pay this route over an EVM rail.`, 504);
          }
          if (tempoBudgetMs != null && remainingMs() < 4000) {
            throw bad(`Resolving an external seller used the Tempo time budget (${tempoBudgetMs}ms). Nothing was spent.${notChargedOn(req)} Tempo credentials expire about 25s after signing, so retry with a fresh credential or pay this route over an EVM rail.`, 504);
          }
          // A gap task with outside matches and none of them named for the
          // capability: the uncharged 404 the own-catalog path answers, before
          // any booking, signature or spend reservation.
          if (!candidateList.length && gapAsked && gapSetAside > 0) {
            traceStep(req, "capability_gap", { gap: gapAsked.id, setAside: gapSetAside });
            throw bad(`No outside seller here does that task: ${gapSetAside} matched those words and none of them is named for ${capabilityGapLabel(gapAsked.id)}. Nothing was bought.${notChargedOn(req)} Try /api/route?q=<task>&include=external to see them.`, 404);
          }
          const chainCaip2 = EXTERNAL_CHAIN_CAIP2[chain];
          traceStep(req, "candidates", { chain, list: candidateList.map((c) => ({ origin: c.seller, url: c.url, lane: c.unproven ? "unproven" : "proven", price: c.price })) });
          // Name WHICH world this is. The resolver tallies candidates it dropped at
          // the dispatch gate, so "nothing does this task" and "plenty do, all of
          // them below the settlement floor" stop sharing one message. They call
          // for opposite responses, and until now telemetry classified both as
          // "other".
          const drops = candidateList.__gateDrops || lastDrops || { total: 0, byReason: {} };
          const gatedOut = Number(drops.byReason?.settlement_required || 0);
          if (!candidateList.length && Number(drops.byReason?.judged_no_match || 0) > 0) {
            // Below the match floor (routeMatchOrder): no judge was asked.
            if (lastNoMatch?.reason === "below_match_floor") throw bad(`${drops.byReason.judged_no_match} outside seller(s) matched those words on ${chain}, and none of them does that task (matched too few of the task's words to buy). Nothing was spent.${notChargedOn(req)} Try /api/route?q=<task>&include=external to see them.`, 404);
            throw bad(`${drops.byReason.judged_no_match} outside seller(s) matched those words on ${chain}, and none of them does that task (judged). Nothing was spent.${notChargedOn(req)} Try /api/route?q=<task>&include=external to see them.`, 404);
          }
          if (!candidateList.length && gatedOut > 0) {
            throw bad(`No external seller is eligible for this task on ${chain} right now: ${gatedOut} matched it and all of them are below our settlement gate. Nothing was spent.${notChargedOn(req)}`, 409);
          }
          // Every candidate fell under the match floor (routeMatchOrder in the
          // resolver): the same refusal as a judged no-match, nothing spent.
          const flooredOut = Number(drops.byReason?.below_match_floor || 0);
          if (!candidateList.length && flooredOut > 0) {
            throw bad(`${flooredOut} outside seller(s) matched those words on ${chain}, and none of them does that task (matched too few of the task's words to buy). Nothing was spent.${notChargedOn(req)} Try /api/route?q=<task>&include=external to see them.`, 404);
          }
          // Sellers the router lists but never buys from
          // (src/router-listed-only.js).
          const listedOnlyOut = Number(drops.byReason?.listed_only || 0);
          if (!candidateList.length && listedOnlyOut > 0) {
            throw bad(`${listedOnlyOut} outside route(s) matched that task on ${chain}, and the matching outside routes are listed only: the router does not buy from them. A buyer can pay them directly. Nothing was spent.${notChargedOn(req)}`, 404);
          }
          // Listings named for a hand-off-only job (src/capability-gaps.js).
          const handOffOut = Number(drops.byReason?.hand_off_only || 0);
          if (!candidateList.length && handOffOut > 0) {
            const licensedOut = Number(drops.licensedMarketData || 0);
            throw bad(`${handOffOut} outside route(s) matched that task on ${chain}, and the router does not buy them: they are named for a job it hands off (messages, calls or mail to people, or data whose source does not allow resale${licensedOut > 0 ? ", or market data from a seller whose data license the router has not read and cleared" : ""}). A buyer can pay one directly. Nothing was spent.${notChargedOn(req)}${licensedOut > 0 ? ` ${marketDataDirectoryNote("market data")}` : ""}`, 404);
          }
          // Routes the router lists but never buys (src/route-category.js).
          const excludedOut = Number(drops.byReason?.category_excluded || 0);
          if (!candidateList.length && excludedOut > 0) {
            throw bad(`${excludedOut} outside route(s) matched that task on ${chain}, and the router does not buy them: routes that sell personal data about individuals are listed but not bought by the router. Nothing was spent.${notChargedOn(req)}`, 404);
          }
          // Every GET candidate the caller's params cannot ride a query to
          // (a nested value, an oversized URL) was set aside before its probe:
          // the caller's input, said as the builder words it (the resolver
          // builds it request-less, so the charge sentence is added here).
          // The resolver keeps a bounded length of it (the builder bounds the
          // param name it quotes), so a refusal that was still cut is closed
          // at its last whole word first.
          if (!candidateList.length && Number(drops.byReason?.params_unbindable || 0) > 0 && drops.paramsRefusal) throw bad(`${closedSentence(drops.paramsRefusal)}${notChargedOn(req)}`, 400);
          // Every matching seller was one this payer is not routed to: the
          // same uncharged answer as a run with no eligible seller, and why
          // when an answer withheld for this buyer is the reason.
          if (!candidateList.length && filteredForPayer > 0) throw bad(`No external seller is eligible for this task on ${chain} right now. Nothing was spent.${notChargedOn(req)}${pausedForPayer ? PAUSED_FOR_PAYER : ""}`, 409);
          if (!candidateList.length) throw bad(`No external ${chains.includes("tempo") && chains.length > 1 ? "x402 or MPP" : chains[0] === "tempo" ? "MPP" : "x402"} seller matched that task${chains[0] !== "base" || chains.length > 1 ? ` on ${chains.join("/")}` : ""}. Explore /api/route?q=<task>&include=external.`, 404);
          // Nothing is signed from an EVM wallet that reads low on the chain it
          // would pay from (a cached reading, never awaited on the network).
          if (isEvmBuyerChain(chain) && await spendingWalletReadsLow(spendingWalletStatus, chain)) throw bad(walletLowMessage(req), 503);
          // Try candidates in order; keep the last error so an all-fail run
          // reports something real. A 5xx from a seller's paid leg -> next
          // candidate; anything else stops (return on success, throw otherwise).
          let lastErr = null;
          let __paidAttempts = 0;
          for (let __i = 0; __i < candidateList.length; __i++) {
          const ext = candidateList[__i];
          const hasNext = __i < candidateList.length - 1;
          // No seller is started with less of the call's budget left than one
          // seller request needs: refused before any booking or signature.
          if (callBudgetLeftMs() != null && callBudgetLeftMs() < PAY_X402_MIN_LEG_MS) {
            throw lastErr || bad(`Finding an external seller used this request's time budget. Nothing was spent.${notChargedOn(req)} Retry${windowBudgetMs != null ? " with a fresh payment, or pay this route over an EVM rail" : ""}.`, 504);
          }
          const extUsd = toUsd(ext.price);
          if (!(extUsd > 0 && extUsd <= cap)) {
            const up = routeExecuteHint(extUsd);
            traceStep(req, "skip", { origin: ext.seller, reason: "over_cap" });
            lastErr = bad(`Best external match "${ext.slug}" is ${ext.price} - over this tier's $${cap} cap.${up && up.tool !== tier.slug ? ` Use ${up.tool} (${up.price}).` : " No tier covers that price - call the seller directly."}`, 409);
            if (hasNext) continue; throw lastErr;
          }
          // Any spelling of the chain's id on the seller's row counts.
          if (!(ext.url && Array.isArray(ext.networks) && ext.networks.some((n) => (EXTERNAL_CHAIN_BY_NETWORK[n] || EVM_BUYER_CHAIN_BY_NETWORK[n]) === chain))) {
            traceStep(req, "skip", { origin: ext.seller, reason: "wrong_chain" });
            lastErr = bad(`External seller "${ext.seller}" does not offer ${chain} settlement - cannot pay it from the ${chain} spending wallet.`, 409);
            if (hasNext) continue; throw lastErr;
          }
          // Never a seller the router lists and never buys from
          // (src/router-listed-only.js), read here at buy time whatever
          // label the candidate carried: refused before any booking or
          // signature, and the next candidate is tried.
          // Never a listing named for a hand-off-only job, read here at buy
          // time whatever brought it up (the resolver drops them too).
          const extHandOff = handOffFamilyOf(ext, target ? "" : input.task);
          if (extHandOff) {
            traceStep(req, "skip", { origin: ext.seller, reason: "hand_off_only" });
            // Market data points to the directory page (src/licensed-market-data.js).
            const pointer = extHandOff.licensed ? ` ${marketDataDirectoryNote(directoryQueryOf(extHandOff))}` : "";
            lastErr = bad(`The router lists that outside seller and does not buy from it: ${extHandOff.handOff}. A buyer can pay it directly. Nothing was spent.${notChargedOn(req)}${pointer}`, 409);
            if (hasNext) continue; throw lastErr;
          }
          if (sellerListedOnly(ext.url) || sellerListedOnly(ext.seller)) {
            traceStep(req, "skip", { origin: ext.seller, reason: "listed_only" });
            lastErr = bad(`The router lists that outside seller and does not buy from it; a buyer can pay it directly. Nothing was spent.${notChargedOn(req)}`, 409);
            if (hasNext) continue; throw lastErr;
          }
          // Never a seller whose answer, bought by this router, held a
          // person's data (src/router-people-delivery.js).
          if (peopleDataBarred(ext.url) || peopleDataBarred(ext.seller)) {
            traceStep(req, "skip", { origin: ext.seller, reason: "people_data_delivered" });
            lastErr = bad(`The router lists that outside seller and does not buy from it: an answer it bought there held personal data about an individual. A buyer can pay it directly. Nothing was spent.${notChargedOn(req)}`, 409);
            if (hasNext) continue; throw lastErr;
          }
          // A seller filtered out above that became so while this call ran
          // (another call's hit or hold landed): passed over the same way.
          if (notForThisPayer(ext)) {
            traceStep(req, "skip", { origin: ext.seller, reason: "not_for_payer" });
            lastErr = bad(`No external seller is eligible for this task on ${chain} right now. Nothing was spent.${notChargedOn(req)}${excludedForPayer(ext) ? PAUSED_FOR_PAYER : ""}`, 409);
            if (hasNext) continue; throw lastErr;
          }
          // Never a listing that sells personal data about a person
          // (peopleDataVerdict: the rule, then the people-data judge for a
          // people-adjacent listing the rule passed), read here at buy time
          // before any booking or signature; the next candidate is tried. The
          // judge waits at most what this call can spare beyond one seller
          // leg; with no judgment the rule's verdict stands.
          {
            const left = callBudgetLeftMs();
            const judgeMs = left == null ? undefined : Math.max(0, left - PAY_X402_MIN_LEG_MS);
            const people = await peopleDataVerdict(ext, { judge: judgeMs === 0 ? async () => null : judgePeople, timeoutMs: judgeMs });
            if (people.judged === false && (judgePeople !== judgePeopleData || peopleJudgeEnabled())) console.warn(`[sor] people-data judge gave no answer for ${chain} candidate ${ext.seller}; the rule's pass stands`);
            if (people.refuse) {
              if (people.by === "judge") console.warn(`[sor] refusing ${chain} candidate ${ext.seller}: judged to sell personal data about individuals (p=${people.p.toFixed(2)})`);
              traceStep(req, "skip", { origin: ext.seller, reason: "category_excluded", by: people.by });
              noteRouterRun(req, { peopleDataRefused: people.by });
              lastErr = bad(`The router lists that outside seller and does not buy from it: routes that sell personal data about individuals are listed but not bought by the router. A buyer can pay it directly. Nothing was spent.${notChargedOn(req)}`, 409);
              if (hasNext) continue; throw lastErr;
            }
          }
          // Never our own wallet (ownPayoutOf above): refused before any
          // booking or signature, and the next candidate is tried.
          const ownPayout = await ownPayoutOf(ext);
          if (ownPayout) {
            console.warn(`[sor] refusing ${chain} candidate ${ext.seller}: it is paid at this host's own wallet ${ownPayout.slice(0, 10)}…`);
            traceStep(req, "skip", { origin: ext.seller, reason: "own_wallet" });
            lastErr = bad(`External seller "${ext.seller}" is paid at one of this host's own wallets; the router never pays itself. Nothing was spent.${notChargedOn(req)}`, 409);
            if (hasNext) continue; throw lastErr;
          }
          // A chat completion seller asked without the chat fields it needs
          // (chatFieldsMissing): the caller's input, known before any booking
          // or signature. The next candidate is tried; with none left the
          // answer is 400 naming the fields (nothing bought, nothing charged).
          const chatMissing = chatFieldsMissing(ext, params);
          if (chatMissing) {
            traceStep(req, "skip", { origin: ext.seller, reason: "chat_fields_missing" });
            lastErr = Object.assign(bad(`That task routes to a chat completion, which needs ${chatMissing.map((f) => `params.${f}`).join(" and ")}; this call did not send ${chatMissing.length > 1 ? "them" : "it"}. Nothing was spent.${notChargedOn(req)} Add ${chatMissing.length > 1 ? "them" : "it"} and retry.`, 400), { missing: chatMissing });
            if (hasNext) continue; throw lastErr;
          }
          // A field the seller's own published contract requires is asked for
          // before it is paid: a seller may keep the payment for a request it
          // then refuses.
          const unsent = isQueryMethod((ext.method || "POST").toUpperCase()) ? null : contractFieldsMissing(ext, params);
          if (unsent) {
            traceStep(req, "skip", { origin: ext.seller, reason: "required_fields_missing" });
            lastErr = bad(`External seller "${ext.seller}" requires ${unsent.length >= 8 ? "at least " : ""}${unsent.length} field${unsent.length > 1 ? "s" : ""} this call did not send; the names are the seller's, in the route's request contract (sellerProvided.fields on /api/route). Nothing was spent.${notChargedOn(req)} Add ${unsent.length > 1 ? "them" : "it"} and retry.`, 400);
            if (hasNext) continue; throw lastErr;
          }
          const extWire = ext.wire || "x402";
          // GET sellers take their input as query params — an HTTP GET cannot
          // carry a body (undici refuses it outright). Only primitives can ride
          // a query string; a nested param against a GET seller is the caller's
          // input mismatch, said plainly instead of a wire error.
          const extMethod = (ext.method || "POST").toUpperCase();
          let extUrl = ext.url;
          let extBody = params;
          // An MPP seller's index row has no input schema; when its llms.txt
          // documents a request example, a scalar url/query/id it takes as a
          // one-element plural list (or the reverse) is reshaped to it, and
          // nothing else (src/mpp-input-examples.js). x402 rows never carry
          // an example, so their bodies are the buyer's params as before.
          let paramsAdapted = [];
          if (extWire === "mpp" && ext.inputExample && extMethod !== "GET" && extMethod !== "HEAD") {
            const shaped = adaptParamsToExample(params, ext.inputExample);
            if (shaped.adapted.length) { extBody = shaped.params; paramsAdapted = shaped.adapted; }
          }
          // The resolver probed this same URL (src/bound-request-url.js), so
          // the seller that answered 402 to the caller's query is the one paid
          // at it.
          if (isQueryMethod(extMethod)) {
            extUrl = boundRequestUrl(ext.url, { method: extMethod, params, slug: ext.slug, req });
            extBody = undefined;
          }
          // AN EVM BUYER'S AUTHORIZATION MUST STILL SETTLE AFTER THE SELLER
          // ANSWERS. The facilitator settles only while validBefore is at
          // least 6 s ahead (src/evm-validity.js), so a seller is paid only
          // while at least EVM_SELLER_ALLOWANCE_MS more remains; below that
          // the buy is refused here, before any booking or signature, 504 and
          // uncharged. The same bound is handed to the payer as `signBy`, which
          // re-checks it at the moment of signing, so a slow bare 402 from the
          // seller cannot push the signature past it. The seller call itself
          // keeps the payer's own timeout: once the payment header has gone out
          // a shorter cut prevents no payment, it only discards the answer. A
          // stock client (300 s) never meets this.
          if (tempoBudgetMs == null) {
            const settleableMs = sellerSettleableMs(req);
            if (settleableMs != null && settleableMs < EVM_SELLER_ALLOWANCE_MS) {
              throw bad(`Too little of your payment authorization's life is left for a seller to answer and this payment to settle (EVM credentials expire at their validBefore, and must still be valid 6 s after the answer). Nothing was spent.${notChargedOn(req)} Retry with a fresh authorization: a stock client signs 300 s ahead.`, 504);
            }
          }
          // PER-PAYER DEBT CEILING. Everything above bounds WHAT we pay (the
          // canonical-USDC asset pin, this tier's cap re-checked against the
          // live 402, the 50-settlement reliability floor). Nothing bounds
          // WHETHER WE GET PAID: settlement runs AFTER this handler, so a
          // payment that verifies and then fails to settle leaves us having
          // spent real USDC upstream for a buyer who is charged nothing.
          // Self-dealt - one wallet listing the seller and buying from it -
          // every drained dollar returns to the attacker, bounded per call only
          // by `cap`. A 4xx here cancels the buyer's settlement, so refusing
          // costs an honest buyer nothing.
          // Keyed like the composite guard (server.js): the signed x402 payer
          // first, else the Tempo credential's payer (the tempo gate strips
          // the x402 headers on acceptance, so payerFromRequest is null for an
          // MPP/Tempo buyer and an unkeyed payer was exempt from the ceiling -
          // found in the 2026-08-27 review, the first day the Tempo leg
          // resolved anything), else the client IP so nobody is unkeyed. The
          // Tempo key is the sender the gate VERIFIED, not the credential's
          // client-supplied `source`: a caller naming a fresh source per
          // request would get a fresh ceiling each time. A Tempo pull
          // credential reaches this handler only with a verified sender (the
          // gate refuses it otherwise; see spendsBeforeSettlement).
          // A Solana, Algorand or Stellar x402 buyer is keyed on the signer
          // its verified payload names (src/non-evm-payer.js), so a buyer on
          // those rails keeps one ceiling across IPs. The global ceiling in
          // external-spend-guard.js bounds every payer key together.
          // A credits caller is keyed on its credits key id (one buyer across
          // IPs, never two buyers behind one IP). Read once above.
          const spendPayer = routePayer;
          // Book the WORST CASE this call could cost, not the seller's declared
          // price. `cap` is what payExternal will refuse to exceed, so it is the
          // real exposure; the declared price is one seller-controlled document
          // and would otherwise let them set our own debt ceiling (see
          // adjustSpend). Corrected down to the actual quote below.
          // `chain` is the wallet the spend leaves from, so the same call also
          // books against that wallet's rolling 24 h ceiling (external-spend-
          // guard.js). A `wallet_daily_ceiling` refusal is a GLOBAL pause on
          // that chain and is worded so, not as this buyer's own limit.
          // Check and book in one step (reserveSpend), so two calls in flight
          // cannot both pass a ceiling that has room for one.
          const allowed = await reserveSpend(spendPayer, cap, { chain });
          if (!allowed.ok) {
            // Each refusal names its rule as a code (spendRule), with
            // attribution "ours", a hint and a next step: this server's own
            // ceiling, never the caller's input (src/tool-error-fields.js).
            // A rule without its own wait still names one (Retry-After on every 429).
            const ruled = (e) => Object.assign(e, { retryAfter: 30 }, spendRefusalFields(allowed));
            if (allowed.code === "global_unsettled_ceiling") throw ruled(bad(`External routing is paused for everyone right now, not for this wallet in particular: ${allowed.reason}${notChargedOn(req)}`, 429));
            if (allowed.code === "wallet_daily_ceiling" || allowed.code === "spend_ledger_unreadable") throw ruled(bad(`External routing on ${chain} is paused for everyone right now, not for this wallet in particular: ${allowed.reason}${notChargedOn(req)}`, 429));
            throw ruled(bad(`External routing is paused for this wallet: ${allowed.reason}`, 429));
          }
          const spendHandle = allowed.handle;
          // Handed to server.js on the REQUEST, because a tool handler is called
          // as handler(input, req) and never receives `res`. The first draft
          // registered res.on("finish") here, where `res` is undefined - a guard
          // that installs nothing and reports no error, which is the exact shape
          // of defect this session keeps finding. server.js resolves it on the
          // FINAL response (post-settlement), never on handler success.
          if (spendHandle && req && typeof req === "object") {
            req.__externalSpend = spendHandle;
            // A request that runs several external legs (decide execute) keeps every handle.
            (req.__externalSpends ||= []).push(spendHandle);
          }
          let paid;
          // THE ROUTER'S OWN PURCHASE is recorded by the payer the moment it
          // signs (`onSigned`), under this seller and the address the signed
          // payment names, and taken back by the payer only when that payment
          // provably moved nothing. It does not wait for an outcome and does
          // not need the index to have held a wallet for the seller.
          let signedPurchase = null;
          const onSigned = (p) => {
            const rec = { origin: ext.seller, payTo: p?.payTo, chain, at: Date.now() };
            let stored = false;
            try { stored = !!recordPurchase(rec); } catch { /* best effort */ }
            signedPurchase = { ...rec, stored };
            return stored ? () => { try { retractPurchase(rec); } catch { /* best effort */ } } : null;
          };
          // The seller's own bound (src/seller-loss-guard.js), asked by the payer
          // right before it signs: one that took its daily figure without
          // delivering is refused there, nothing spent, and the next is tried.
          let sellerSpend = null;
          const admit = async ({ usd, payTo }) => {
            const r = await reserveSellerSpend({ seller: ext.seller, url: extUrl, payTo, payer: spendPayer, usd });
            if (r.ok) { sellerSpend = r.handle; return; }
            traceStep(req, "skip", { origin: ext.seller, reason: r.busy ? "seller_busy" : "seller_undelivered_ceiling" });
            throw Object.assign(new Error("The router is not buying from this seller right now"), { statusCode: 409, sellerHeld: true, sellerBusy: r.busy === true });
          };
          // A payer that reported no signature and may still have paid: the
          // purchase is recorded at the outcome, under the address the payer
          // names, else the one the index held.
          const recordUnreported = (paidTo) => {
            if (signedPurchase) return;
            try { recordPurchase({ origin: ext.seller, payTo: paidTo || ext.provenPayTo, chain }); } catch { /* best effort */ }
          };
          try {
            // provenPayTo: the address this seller's reliability evidence was
            // computed FROM. The resolver already refused a probe whose 402
            // named a different one, but the spend below is a SECOND request
            // and the seller answers both, so the check has to happen again
            // against the accept actually signed. Null = no chain-derived
            // address on record, which is not a failure - see provenPayToMatches.
            // evidenceWallets: the wallets the seller's INHERITED settlement
            // history belongs to, when that binding made it eligible. Same
            // reason: the resolver checked the probe's 402, and the payer must
            // check the one it signs. Null = nothing inherited decided it.
            // sellerKey: the index's key for this seller (an origin, or an
            // origin plus a path prefix). The payer writes its delivery memo
            // under it, which is the key the resolver reads, and the
            // unproven lane keys its per-seller cap on it.
            if (ext.unproven) console.warn(`[sor] paying UNPROVEN ${chain} seller ${ext.seller} (${ext.price}) - every proven candidate was exhausted; loss bounded by the unproven allowance`);
            if (__paidAttempts >= MAX_PAID_ATTEMPTS) {
              // Not a fall-through: the next candidate would be a SECOND signature,
              // which is the thing being bounded.
              throw lastErr || bad(`Tried ${__paidAttempts} paid seller(s) for this task without a delivered answer. Refusing to sign another payment for one request.`, 502);
            }
            traceStep(req, "attempt", { origin: ext.seller, lane: ext.unproven ? "unproven" : "proven" });
            paid = await payExternal(extUrl, { method: extMethod, body: extBody, maxAtomic: BigInt(Math.round(cap * 1e6)), chain, provenPayTo: ext.provenPayTo || null, evidenceWallets: ext.evidenceWallets || null, allowUnproven: ext.unproven === true, ...(ext.seller ? { sellerKey: ext.seller } : {}), ...(spendPayer ? { payer: spendPayer } : {}), refusalMaxWaitMs: refusalBudgetMs(), ...(tempoBudgetMs == null && evmSellerSignBy(req) != null ? { signBy: evmSellerSignBy(req) } : {}), ...(windowBudgetMs != null ? { timeoutMs: Math.max(3000, remainingMs()) } : cdnLeftMs != null ? { timeoutMs: Math.max(3000, Math.min(PAY_X402_TIMEOUT_MS, refusalBudgetMs())) } : {}), ...(callBudgetLeftMs() != null ? { deadlineMs: Math.max(0, callBudgetLeftMs()) } : {}), onSigned, admit });
            // A SELLER THAT ANSWERED WITHOUT TAKING PAYMENT (a 200 on the
            // unpaid request) spent nothing, and that 200 is resold at this
            // tier's price: a body that answers nothing (empty, a payment
            // challenge sent as a 200, error-shaped, or none of the paths the
            // seller guaranteed) is a failed upstream, not a sale. Thrown here
            // so the catch below books it like any pre-payment failure:
            // nothing committed, nothing spent, the next candidate is tried,
            // and with none left the buyer gets a 502: not charged on x402,
            // credits or card, while a Tempo push payment (finalized before
            // the handler) is recorded as owed and refunded after review.
            if (paid && !paid.quote && !paid.receipt) {
              const why = unpaidNonAnswerReason(paid.result, ext.guaranteedPaths);
              // Observed like any delivery against what the seller guaranteed
              // (a missed promise), so a seller that keeps answering this way
              // is seen as not keeping its contract. Recording only; it moves
              // no money and decides nothing here.
              if (why && ext.guaranteedPaths?.length && ext.route) {
                observeDelivery({ origin: ext.seller, method: ext.method || "POST", route: ext.route, guaranteedPaths: ext.guaranteedPaths, body: paid.result });
              }
              if (why) throw Object.assign(bad(`Seller answered without taking payment and the answer is not usable (${why})`, 502), { attribution: "upstream", unpaidNonAnswer: why });
            }
          } catch (e) {
            // WHAT STAYS BOOKED IS WHAT MAY HAVE LEFT THE WALLET. The payer
            // stamps `committed:true` on every failure after the payment
            // header left us (a seen response, or a request that got no
            // answer) unless the chain showed the credential expired unused,
            // and `signedUsd` with the amount that credential carries: the
            // most it can move. Those bookings are lowered to that amount, per
            // payer and on the chain's 24 h ledger (the tier cap only when no
            // amount came back). Anything else provably spent nothing - the
            // seller was unreachable, its 402 was unusable or over the cap,
            // nothing was signed, or the chain said so - and is lowered to $0
            // below, so failed candidates cannot fill the chain's day.
            // A payer 402 (seller quote over the cap) would reach the buyer as a
            // 402 with no challenge, and a payer 400 (seller URL not public,
            // payer misuse) is never the buyer's input: neither is relayed as is.
            const rawSc = e?.statusCode && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 502;
            // No "you were not charged" here: a direct caller is not (a 4xx
            // cancels its settlement), but decide-execute relays this text into
            // a plan whose leg may have paid the seller (it books that from the
            // committed stamp, not from this message).
            const sc = rawSc === 402 ? 409 : rawSc === 400 ? 502 : rawSc;
            lastErr =
              // The seller is named as failing only on its own answer
              // (attribution "upstream": a status, a redirect); our limit,
              // our spend budget, our RPC or an unanswered request is not
              // the seller's failure, so it is worded as a purchase that did
              // not complete, with the payer's own reason after it.
              bad(`${e?.attribution === "upstream" ? `External seller "${ext.seller}" failed` : `The purchase from external seller "${ext.seller}" did not complete`}: ${String(e?.message || e).slice(0, 200)}${e?.paidUnanswered === true ? "; no other seller is tried for this request" : ""}`, sc);
            // Our own bound on the seller, not its failure: said as no seller
            // eligible, or as busy with a short wait.
            if (e?.sellerHeld === true) {
              lastErr = e.sellerBusy
                ? Object.assign(bad(`The router is not buying from the outside seller for this task on ${chain} right now: earlier purchases from it are not confirmed yet. Nothing was spent.${notChargedOn(req)} Retry later.`, 429), { retryAfter: 60, attribution: "ours" })
                : bad(`No external seller is eligible for this task on ${chain} right now. Nothing was spent.${notChargedOn(req)}`, 409);
            }
            // FALL THROUGH TO THE NEXT SELLER only on a 5xx (their own upstream
            // or gateway failed), and only when the error carries NO settle
            // receipt - a payExternal throw that includes a receipt means the
            // authorization went out and we may have paid, so retrying another
            // seller would be a second, uncorrelated spend. A 4xx never falls
            // through: it cancels the buyer's settlement and means our request
            // was wrong, which the next seller would reject the same way.
            // FALL THROUGH ONLY WHEN THE AUTHORIZATION WAS NEVER SENT.
            // payX402 stamps `committed:true` on every throw AFTER it has
            // signed and sent the payment header - at which point we cannot
            // prove we were not charged, so retrying another seller would risk
            // a second, uncorrelated spend. A PRE-commit failure (seller
            // unreachable, unparseable 402, no payable accept, quote over cap)
            // provably spent nothing, so it is safe to try the next candidate.
            // The seller's HTTP status is NOT a safe signal here: a seller can
            // settle our transfer and THEN return 5xx, so "5xx = not charged"
            // is a false assumption the seller controls. `committed` is set by
            // OUR buyer code from whether the header was sent, which the seller
            // cannot influence. Tempo follows the
            // same rule (payTempo stamps `committed` the same way; see below).
            // A pre-payment failure (unreachable, over cap, SSRF refusal) signed
            // NOTHING, so it must not consume the paid-attempt budget - counting
            // it would let two cheap misses starve a legitimate retry. `committed`
            // is payX402's own stamp for "the authorization left".
            const spentMaybe = e?.committed === true;
            traceStep(req, "outcome", { origin: ext.seller, ok: false, status: e?.statusCode ?? null, committed: spentMaybe, paidUnanswered: e?.paidUnanswered === true, signedUsd: Number.isFinite(Number(e?.signedUsd)) ? Number(e.signedUsd) : null });
            noteRouterRun(req, { kind: "external", seller: ext.seller, chain: chainCaip2, delivered: false, sellerPaid: spentMaybe, spentUsd: spentMaybe && Number.isFinite(Number(e?.signedUsd)) ? Number(e.signedUsd) : 0 });
            // A payment that left is the router's purchase whatever the seller
            // answered: recorded against the seller's wallet so its
            // third-party counts are reduced by it (src/router-purchases.js).
            if (spentMaybe) recordUnreported(e?.paidTo);
            // A paid request that got no answer is never followed by another
            // seller in the same request, even once the chain shows it unused.
            // "No answer" is the outcome a caller's own params can produce (a
            // scrape seller handed a URL that never responds), and waiting
            // for the chain's answer has already spent most of the request's
            // time. The chain's answer decides the booking, not a fallthrough.
            const unanswered = e?.paidUnanswered === true;
            if (spentMaybe || unanswered) __paidAttempts++;
            const signedUsd = Number(e?.signedUsd);
            // Carry the payer's own stamps onto the error a caller sees: an
            // in-process caller (the decide executor) must know a payment may
            // have left, or it would treat the leg as unpaid and pay another.
            // A spend rule of ours that refused inside the payer (its
            // per-minute window) keeps its rule fields on the rewrapped error.
            if (spendRuleOf(e)) Object.assign(lastErr, spendRefusalFields({ code: spendRuleOf(e) }));
            // The seller's own answer failed (attribution "upstream": its
            // status, an unparseable 402): marked as the seller's fault, so
            // the tool-failure monitor counts it apart from this tool's own
            // 5xx and never pages on it (src/tool-failure-monitor.js). A
            // missing-input 400 stays the caller's.
            // The seller is named by its host as the index lists it, so the
            // monitor can tell one seller failing many buyers (sellerFaults).
            if (e?.attribution === "upstream") Object.assign(lastErr, { attribution: "upstream", sellerFault: true, sellerHost: hostOf(ext.seller || ext.url) || null });
            if (spentMaybe) lastErr.committed = true;
            if (unanswered) lastErr.paidUnanswered = true;
            if (spentMaybe && Number.isFinite(signedUsd) && signedUsd >= 0) lastErr.signedUsd = signedUsd;
            const leftUsd = spentMaybe ? (e?.signedUsd != null && Number.isFinite(signedUsd) && signedUsd >= 0 ? signedUsd : cap) : 0;
            adjustSpend(spendHandle, leftUsd);
            // Not awaited: the chain may be asked again after this request.
            // A payment shown never to have settled leaves the chain's day too.
            askLaterIfPaid(spendHandle, sellerSpend, leftUsd, e?.chargeShown === true, e?.laterCharge);
            // A Solana refusal is proven only after waiting out the credential,
            // which spends most of the buyer's own window: no second seller.
            // A Tempo refusal is proven the same way (the chain's head past
            // the credential's validBefore), so it ends the request too.
            const waitedOnRefusal = (chain === "solana" || chain === "tempo") && e?.refused === true;
            // TEMPO FALLS THROUGH LIKE EVERY OTHER RAIL when nothing left the
            // wallet: a failure before the credential was handed to the seller
            // (unreachable, a bad or over-cap challenge, the proven-seller
            // gate, a credential not minted) carries no committed stamp, and
            // each candidate is paid with its own freshly signed credential,
            // so the next one cannot be a second charge for this one. A Tempo
            // buyer's own window still bounds it: with under 4 s of that
            // budget left, no further seller is started.
            const tempoOutOfTime = chain === "tempo" && windowBudgetMs != null && remainingMs() < 4000;
            // No sanctions list held: every candidate would get the same
            // refusal before signing, so the first one ends the request.
            const screenUnavailable = e?.screenUnavailable === true;
            if (screenUnavailable) lastErr.screenUnavailable = true;
            if (hasNext && !spentMaybe && !unanswered && !tempoOutOfTime && !waitedOnRefusal && !screenUnavailable) {
              console.warn(e?.refused
                ? `[sor] seller ${ext.seller} refused the payment and the chain shows no debit - trying next candidate, nothing spent`
                : `[sor] seller ${ext.seller} failed pre-payment (${sc}) - trying next candidate, nothing spent`);
              continue;
            }
            throw lastErr;
          }
          // THE ANSWER IS READ BEFORE IT IS HANDED ON. An answer holding a
          // person's data (src/router-people-delivery.js scanPersonData) is
          // not delivered: the event is recorded (never the answer), and the
          // buyer gets the failure a failed seller gets, a 502, so an x402
          // buyer's settlement is cancelled and nobody is charged. Only the
          // seller's own content is read: what the router sent it (the
          // params, the URL's query) is an echo, never a hit. The seller is
          // never bought from again for people data once answers to two
          // distinct payers held a hit (or three hits from any payers), so
          // one buyer cannot bar it on one hit, and the payer is not routed
          // to that seller again after its first hit. An unscanned answer the
          // router paid for is counted against the seller. Money
          // that left for it stays booked as spent; no other seller is tried
          // after a paid one, and an unpaid one is passed over like a failed
          // one.
          {
            const hit = scanPersonData(paid.result, { sent: [params, extBody, extUrl] });
            if (hit) {
              const unpaidHit = !paid.quote && !paid.receipt;
              const spentUsd = unpaidHit ? 0 : (paid.quote ? paid.quote.usd : extUsd);
              const sellerRef = ext.seller || ext.url;
              // An answer too large to read in full is withheld, never a
              // reason to bar the seller for people data (it may hold nothing
              // personal); a paid one counts toward holding the seller out.
              if (hit.unscanned) {
                console.warn(`[sor] ${chain} seller ${ext.seller} answer could not be read in full for personal data: not delivered`);
                if (!unpaidHit) void noteUnscannedAnswer({ seller: sellerRef }).catch(() => {});
              } else void barSellerForPeopleData({ seller: sellerRef, route: ext.route || ext.url, pattern: hit.pattern, chain: chainCaip2, payer: spendPayer, weak: hit.weak === true })
                .then((r) => console.warn(`[sor] ${chain} seller ${ext.seller} delivered personal data (${hit.pattern}): not delivered${r?.barred ? ", seller barred" : ""}`))
                .catch(() => {});
              traceStep(req, "outcome", { origin: ext.seller, ok: false, peopleData: hit.pattern, servedUnpaid: unpaidHit });
              if (!unpaidHit) recordUnreported(paid.paidTo);
              adjustSpend(spendHandle, spentUsd);
              closeSellerSpend(sellerSpend, spentUsd);
              noteRouterRun(req, { kind: "external", seller: ext.seller, chain: chainCaip2, delivered: false, sellerPaid: !unpaidHit, spentUsd, peopleDataRefused: "delivery" });
              lastErr = Object.assign(bad(`External seller "${ext.seller}" failed: ${hit.unscanned ? "its answer was too large to check in full for personal data about an individual, so the router does not hand it on" : "its answer held personal data about an individual, which the router does not hand on"}. The answer was not delivered${unpaidHit ? "" : "; no other seller is tried for this request"}.`, 502), { attribution: "upstream", sellerFault: true, sellerHost: hostOf(ext.seller || ext.url) || null, peopleData: hit.pattern });
              lastErr.withheld = true; // decide/execute does not charge a withheld step
              // Nobody pays for it, whatever the whole run answers, so it stays
              // unpaid exposure in the spend guard (resolveSpend).
              if (!unpaidHit && spendHandle) spendHandle.withheld = true;
              if (!unpaidHit) { lastErr.committed = true; if (Number.isFinite(Number(spentUsd))) lastErr.signedUsd = Number(spentUsd); __paidAttempts++; }
              if (unpaidHit && hasNext) continue;
              throw lastErr;
            }
            // Handed on: the seller's standing weak hits no longer count
            // toward holding it out (one map read when it has none).
            void noteDeliveredAnswer({ seller: ext.seller || ext.url }).catch(() => {});
          }
          const ts = new Date().toISOString();
          // RUNTIME VERIFICATION. The seller's OpenAPI told us what a success
          // guarantees; this is the only moment anyone finds out whether that
          // was true, because we just paid for the answer. Records the verdict
          // only - never the payload, which is what the buyer paid for.
          // Never throws, and runs after the money has moved either way.
          if (ext.guaranteedPaths?.length && ext.route) {
            observeDelivery({
              // The SAME (origin, method, route) triple the index projects on,
              // taken from the resolver's own row. Keying this by slug instead
              // would record observations nothing could ever read back, since
              // every reader has the route.
              origin: ext.seller,
              method: ext.method || "POST",
              route: ext.route,
              guaranteedPaths: ext.guaranteedPaths,
              body: paid.result,
            });
          }
          // A seller that answered the unpaid request with a 200 was never
          // paid (no quote, no receipt): nothing left the wallet, so nothing is
          // booked against it.
          const servedUnpaid = !paid.quote && !paid.receipt;
          // A 200 whose whole body says the result is still pending, with
          // nothing to collect it by, delivers nothing (pendingOnlyAnswer). The
          // buyer gets the failure a failed seller gets, so nobody is charged;
          // what left for the seller stays booked as spent with nothing
          // delivered (closeSellerSpend, so the seller's own allowance runs
          // down), and no other seller is tried after a paid one.
          if (pendingOnlyAnswer(paid.result, { guaranteedPaths: ext.guaranteedPaths, lookup: { route: ext.route || ext.url, slug: ext.slug, name: ext.name, description: ext.about || ext.description, params } })) {
            const spentUsd = servedUnpaid ? 0 : (paid.quote ? paid.quote.usd : extUsd);
            console.warn(`[sor] ${chain} seller ${ext.seller} answered 200 with only a pending notice: not delivered`);
            traceStep(req, "outcome", { origin: ext.seller, ok: false, pendingOnly: true, servedUnpaid });
            if (!servedUnpaid) recordUnreported(paid.paidTo);
            adjustSpend(spendHandle, spentUsd);
            closeSellerSpend(sellerSpend, spentUsd);
            noteRouterRun(req, { kind: "external", seller: ext.seller, chain: chainCaip2, delivered: false, sellerPaid: !servedUnpaid, spentUsd });
            lastErr = Object.assign(bad(`External seller "${ext.seller}" failed: it answered only that the result is still pending, with no result and nothing to collect it by${servedUnpaid ? "" : "; no other seller is tried for this request"}.`, 502), { attribution: "upstream", sellerFault: true, sellerHost: hostOf(ext.seller || ext.url) || null });
            lastErr.withheld = true; // decide/execute does not charge a withheld step
            if (!servedUnpaid) {
              if (spendHandle) spendHandle.withheld = true;
              lastErr.committed = true;
              if (Number.isFinite(Number(spentUsd))) lastErr.signedUsd = Number(spentUsd);
              __paidAttempts++;
            }
            if (servedUnpaid && hasNext) continue;
            throw lastErr;
          }
          traceStep(req, "outcome", { origin: ext.seller, ok: true, servedUnpaid, signedUsd: paid.quote ? paid.quote.usd : null });
          // The router's own purchase, recorded against the wallet it paid so
          // the seller's third-party counts are reduced by it.
          if (!servedUnpaid) recordUnreported(paid.paidTo);
          const underlyingUsd = servedUnpaid ? 0 : (paid.quote ? paid.quote.usd : extUsd);
          // Now the real figure is known, so the ceiling stops counting the
          // worst case against this payer.
          adjustSpend(spendHandle, underlyingUsd);
          closeSellerSpend(sellerSpend, 0, { deliveredUsd: underlyingUsd });
          noteRouterRun(req, { kind: "external", seller: ext.seller, chain: chainCaip2, delivered: true, sellerPaid: !servedUnpaid, spentUsd: underlyingUsd });
          // External result is attacker-influenceable content - mark it.
          const relayed = (paid.result && typeof paid.result === "object" && !Array.isArray(paid.result)) ? { ...paid.result, untrustedContent: true } : paid.result;
          // A signed receipt of the purchase itself (src/receipt-signing.js
          // createPurchaseReceipt), when this server signs receipts and the
          // seller was paid with a settlement on record: anyone holding the
          // answer can check it at the receipt verifier without trusting us.
          // Never fails the answer: the purchase already happened.
          let purchaseReceipt = null;
          const settleTx = paid.receipt?.transaction || null;
          if (!servedUnpaid && settleTx && typeof signPurchase === "function") {
            try { purchaseReceipt = signPurchase({ method: extMethod, url: extUrl, slug: ext.slug || null, requestBody: isQueryMethod(extMethod) ? null : extBody, result: relayed, priceUsd: underlyingUsd, network: chainCaip2, settlement: settleTx, payTo: paid.paidTo || null }) || null; } catch { purchaseReceipt = null; }
          }
          return {
            receipt: {
              slug: ext.slug,
              route: `${ext.method || "POST"} ${ext.url}`,
              underlyingPriceUsd: underlyingUsd,
              paidUsd: EXEC_PRICE_USD,
              ...resaleMarginFields(EXEC_PRICE_USD - underlyingUsd),
              seller: ext.seller,
              external: true,
              settleTx: paid.receipt?.transaction || null,
              settleNetwork: chainCaip2,
              ...(servedUnpaid ? { sellerPaid: false } : {}),
              wire: extWire,
              ...(paramsAdapted.length ? { paramsAdapted } : {}),
              resolvedBy: "task-external",
              ...(ext.selection ? { selection: ext.selection } : {}),
              // A buyer should know when the seller that served them had no
              // settlement history on this chain when we paid it.
              ...(ext.unproven ? { sellerProof: "unproven" } : {}),
              ts,
              ...(callRefFrom(req, ext.slug, ts) ? { callRef: callRefFrom(req, ext.slug, ts) } : {}),
              ...(purchaseReceipt ? { purchaseReceipt } : {}),
            },
            result: relayed,
          };
          } // end candidate loop
          // Every candidate failed with a fall-through-eligible error.
          throw lastErr || bad("No external seller could serve that task.", 502);
        }

        // Default: resolve the best in-budget tool from THIS host's catalog.
        const found = findTools(catalog, input.task, { k: 10, baseUrl });
        const { results } = found;
        // A capability this catalog does not offer (src/capability-gaps.js,
        // the list /api/find and /api/route read) and no matching tool is
        // named for: nothing is run, so a buyer is never sold a tool that
        // only shares the task's common words ("ip geolocation" is not
        // ip-info's). The same uncharged 404 as the judged refusal below;
        // every other task goes on exactly as before.
        if (found.capabilityGap && found.capabilityGapCovered === false) {
          const hasExternal = externalEnabled() && !!resolveExternal;
          const handOffFamily = handOffGap(input.task);
          throw bad(`No tool in this catalog does that task: none of them offers ${capabilityGapLabel(found.capabilityGap)}. Nothing was run.${notChargedOn(req)} ${handOffFamily ? `The router does not buy it from an outside seller either: ${handOffFamily.handOff}.${handOffFamily.licensed ? ` ${marketDataDirectoryNote(directoryQueryOf(handOffFamily))}` : handOffFamily.routeListed === false ? "" : " /api/route?q=<task>&include=external lists the sellers a buyer can pay directly."}` : hasExternal ? `With include:"external" an outside x402 seller is bought for it only when one is named for ${capabilityGapLabel(found.capabilityGap)}: /api/route?q=<task>&include=external lists them.` : "Try /api/find?q=<task>."}`, 404);
        }
        // find's eligible candidates, in find's order (top 5 go to the judge).
        const eligible = [];
        for (const r of results) {
          const candidate = bySlug.get(r.slug);
          if (!candidate) continue;
          if (!dispatchable(candidate).ok) continue;
          if (toUsd(candidate.price) > cap) continue;
          eligible.push(candidate);
          if (eligible.length >= 5) break;
        }
        const decision = decide(eligible, await judgeTool(input.task, eligible));
        selection = decision.selection;
        if (decision.action === "refuse") {
          // Nothing affordable fits: point at a pricier tool that does (409, uncharged).
          const pricier = [];
          for (const r of results) {
            const c = bySlug.get(r.slug);
            if (c && dispatchable(c).ok && toUsd(c.price) > cap) pricier.push(c);
            if (pricier.length >= 5) break;
          }
          const alt = pricier.length ? decide(pricier, await judgeTool(input.task, pricier)) : null;
          if (alt?.action === "run" && (alt.selection.method === "judged" || alt.selection.method === "judged-tie") && alt.def) {
            const up = routeExecuteHint(toUsd(alt.def.price));
            throw bad(`No tool under this endpoint's $${cap} cap does that task; ${alt.def.slug} does, listed at $${toUsd(alt.def.price)} (judged, confidence ${alt.selection.confidence}).${up && up.tool !== tier.slug ? ` Use ${up.tool} (${up.price}) to run it through the router, or call` : " Call"} it directly: ${alt.def.route}${baseUrl ? ` on ${baseUrl}` : ""}. Nothing was run.${notChargedOn(req)}`, 409);
          }
          const hasExternal = externalEnabled() && !!resolveExternal;
          throw bad(
            `No tool in this catalog does that task (judged, confidence ${selection.confidence}). Nothing was run.${notChargedOn(req)} ${hasExternal ? 'Retry with include:"external" to route to an outside x402 seller, or try' : "Try"} /api/find?q=<task>.`,
            404
          );
        }
        def = decision.def;
        if (!def) {
          const hasExternal = externalEnabled() && !!resolveExternal;
          throw bad(
            results.length
              ? `No dispatchable match under $${cap} for that task (top hit: "${results[0].slug}" at ${results[0].price}).${hasExternal ? ' Retry with include:"external" to route to an outside x402 seller,' : ""} or call it directly / raise maxUsd.`
              : `No internal tool matched that task.${hasExternal ? ' Retry with include:"external" to route to the open x402 ecosystem, or' : ""} try /api/find?q=<task>.`,
            404
          );
        }
      } else {
        throw bad('Provide "task" (a description) or "slug" (exact tool)');
      }

      const underlying = toUsd(def.price);
      let result;
      try {
        result = await runAsCallerOf(req, () => runAsStep(() => innerTool(def)(params)));
        // Never relay an inner handler's meter sentinel (non-enumerable now,
        // but belt and braces: this object is nested into our own response).
        if (result && typeof result === "object") { try { delete result.__meterUpstreamUsd; } catch { /* frozen */ } }
        noteRouterRun(req, { kind: "own", tool: def.slug, ok: true });
      } catch (e) {
        noteRouterRun(req, { kind: "own", tool: def.slug, ok: false });
        // Surface the underlying tool's own error semantics — the buyer paid
        // for a routed execution, and the tool's 4xx is the honest answer.
        const rawSc = e?.statusCode && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 502;
        // Never a challenge-less 402 to a buyer who already paid this route.
        const sc = rawSc === 402 ? 502 : rawSc;
        throw bad(`Routed tool "${def.slug}" failed: ${String(e?.message || e).slice(0, 200)}`, sc);
      }
      const ts = new Date().toISOString();
      const callRef = callRefFrom(req, def.slug, ts);
      return {
        receipt: {
          slug: def.slug,
          route: def.route,
          underlyingPriceUsd: underlying,
          paidUsd: EXEC_PRICE_USD,
          ...resaleMarginFields(EXEC_PRICE_USD - underlying),
          seller: "internal",
          resolvedBy,
          ...(selection ? { selection } : {}),
          ts,
          ...(callRef ? { callRef } : {}),
        },
        result,
      };
    },
  };
}
