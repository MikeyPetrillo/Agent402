// agent402-client - a tiny buyer-side client for agent402.tools (or any Agent402
// instance). Resolve a task to a tool, then call it with payment handled for you:
//   - free pure-CPU tools settle with a built-in proof-of-work (no wallet, zero deps),
//   - wallet-only tools settle via an x402-wrapped fetch you provide (@x402/fetch),
// results are cached (tools are deterministic), and every send carries an
// Idempotency-Key that is stable per client instance and per operation while
// caching is on, so a retry of a lost response (inside call() or by the caller
// invoking call() again) replays the paid answer on the credits and PoW paths
// instead of paying twice. A wallet buyer's fresh call() signs a fresh
// authorization, which the server treats as a new payment by design - see
// README "Retries and double charges".
//
//   import { Agent402 } from "agent402-client";
//   const a = new Agent402();                       // free tier, proof-of-work
//   const [best] = await a.find("extract the article from a url");
//   const out = await a.call("extract", { url: "https://example.com/article" });
//
//   // paid tools: pass an x402-wrapped fetch and the x402Client it wraps (your wallet signs)
//   const a = new Agent402({ fetch: payFetch, x402Client });
import { createHash, randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { quoteOf, guardSigning, NETWORK_NAMES, networkIdsOf, acceptUsd, signedExpirySeconds, MAX_VALIDITY_SECONDS, knownAsset } from "./known-assets.js";
export { KNOWN_ASSETS, NETWORK_NAMES, knownAsset, acceptUsd, networkIdsOf, MAX_VALIDITY_SECONDS } from "./known-assets.js";
import { distrustFetch } from "./tls-distrust.js";
import { payMppChallenge, mppChallengesOf, mppOption, isMppClient, TEMPO_DOLLAR_TOKENS, mppChallengeUsd } from "./mpp-guard.js";
export { TEMPO_DOLLAR_TOKENS, mppChallengeUsd };
export { distrustFetch, distrustDispatcher, distrustCheckServerIdentity, DISTRUSTED_SPKI_SHA256 } from "./tls-distrust.js";
export { resetRetryFetch, isConnectionReset } from "./reset-retry.js";
import { resetRetryFetch, isConnectionReset, wasResent } from "./reset-retry.js";
import { wholeAnswer, OwedAnswers } from "./whole-answer.js";
import { awaitJob, shouldRequestAsync, AsyncJobPendingError, DEFAULT_ASYNC_TIMEOUT_MS } from "./async-job.js";
export { AsyncJobPendingError } from "./async-job.js";
import { Agent402Error, ERROR_CODES, WalletRequiredError, SpendingLimitError, UnknownToolError, InsufficientFundsError, PaymentRefusedError, BadInputError, FUNDING_REASONS, errorOfAnswer, errorClassFor, answerGoneWords, agent402ErrorOf, saysNotCharged, isNetworkFailure, noteHost, creditsRefusal, repeatNote } from "./errors.js";
export { Agent402Error, ERROR_CODES, PAYMENT_SETUP_REQUIRED, WALLET_REQUIRED, WalletRequiredError, PaymentSetupRequiredError, SpendingLimitError, UnknownToolError, RequestFailedError, InsufficientFundsError, PaymentRefusedError, BadInputError, RateLimitedError, ServerError, NetworkError, CallFailedError, FUNDING_REASONS, errorClassFor, errorOfAnswer, agent402ErrorOf, isNetworkFailure, saysNotCharged, noteHost, toolErrorResult } from "./errors.js";
// AsyncJobPendingError lives in async-job.js, a file kept identical to the
// MCP package's copy, so it joins the family here: its class and prototype
// are parented to Agent402Error (its constructor's super call then runs the
// base constructor) and its code rides the prototype.
Object.setPrototypeOf(AsyncJobPendingError, Agent402Error);
Object.setPrototypeOf(AsyncJobPendingError.prototype, Agent402Error.prototype);
Object.defineProperty(AsyncJobPendingError.prototype, "code", { value: ERROR_CODES.AsyncJobPendingError, writable: true, configurable: true, enumerable: false });
import { verifyReceipt, RECEIPT_HEADER, RECEIPT_KEYS_PATH } from "./receipt.js";
export { verifyReceipt, verifyReceiptInclusion, verifyStreamedReceipt, splitStreamedReceipt, receiptRequestDigest, RECEIPT_HEADER, RECEIPT_KEYS_PATH, RECEIPT_SSE_COMMENT, verifyOffer, offerAcceptDigest, OFFER_HEADER, OFFER_KEYS_PATH } from "./receipt.js";
import { normalizeCreditsKey, creditsKeySetting, baseUrlSetting, maxPerCallSetting, dailyLimitSetting, readCreditsBalance } from "./settings.js";
export { normalizeCreditsKey, creditsKeyText, creditsKeySetting, envKeyGoesTo, baseUrlSetting, maxPerCallSetting, dailyLimitSetting, SETTING_NAMES } from "./settings.js";
import { solvePowSync, solvePowAsync, checkPowChallenge } from "./pow-solver.js";
// An EVM private key read with or without its 0x prefix, surrounding
// whitespace or quotes: privateKeyToAccount(normalizeEvmKey(process.env.AGENT_KEY)).
import { normalizeEvmKey as evmKeyOf, EVM_KEY_FORM } from "./wallet-key.js";
export { evmKeyOrNull, EVM_KEY_FORM } from "./wallet-key.js";
/** The key as "0x" + 64 hex characters. A missing or empty value throws that
 *  the name is not set; any other value that is not a key throws the expected
 *  form, never the value. */
export function normalizeEvmKey(raw, name = "AGENT_KEY") {
  if (raw == null || String(raw).trim() === "") throw new Error(`${name} is not set; set it to ${EVM_KEY_FORM}`);
  return evmKeyOf(raw, name);
}
export { MAX_POW_DIFFICULTY, MAX_POW_TRIES_FACTOR, solvePowAsync } from "./pow-solver.js";

// Keep in lockstep with package.json. Every request the SDK issues carries
// `User-Agent: agent402-client/<version>` - a standard header, no extra
// network calls - so a seller can attribute traffic (and settled payments)
// to this SDK. Product token only; nothing about the caller rides along.
const VERSION = "1.0.0";
const USER_AGENT = `agent402-client/${VERSION}`;
// A package built on this SDK (an adapter) names itself first: its own
// product token, then this one. Anything that is not one well-formed token
// is ignored and the SDK's own token is sent alone.
const PRODUCT_TOKEN_RE = /^[A-Za-z0-9.-]{1,40}\/[A-Za-z0-9.-]{1,20}$/;
const userAgentOf = (product) => (typeof product === "string" && PRODUCT_TOKEN_RE.test(product) ? `${product} ${USER_AGENT}` : USER_AGENT);
// 96 MB: above the largest answer this catalog makes (a generated clip of
// up to 48 MB, or a picture upscaled to 4096 px a side, in base64: at most
// about 91 MB; src/job-result-ceiling.js, held by
// scripts/test-job-result-ceiling.js), so a paid answer is never refused
// after its payment, and no larger than what a paid call's replay keeps
// (src/idempotency-limits.js IDEM_MAX_BODY_BYTES, held by
// scripts/test-idempotency-large.js), while still stopping the class it exists for. A ceiling
// that is off by default protects nobody, so this one is on; pass null to
// disable it.
export const DEFAULT_MAX_RESPONSE_BYTES = 96 * 1024 * 1024;
// The per-call ceiling a client gets when the caller sets none: it covers
// every catalog price on the default host and stops a 402 that asks for far
// more. 0, "off" or null turns it off; a malformed value keeps it and warns.
export const DEFAULT_MAX_PER_CALL_USD = 5;
export function perCallCeilingOf(value, warn = (m) => console.warn(m)) {
  if (value === undefined) return DEFAULT_MAX_PER_CALL_USD;
  if (value === null) return null;
  const raw = typeof value === "string" ? value.trim().toLowerCase() : value;
  if (raw === "off" || raw === 0 || raw === "0") return null;
  const n = typeof raw === "number" ? raw : (typeof raw === "string" && raw !== "" ? Number(raw) : NaN);
  if (Number.isFinite(n) && n >= 0) return n === 0 ? null : n;
  const shown = typeof value === "string" && value.length <= 16 ? JSON.stringify(value) : typeof value;
  warn(`[agent402-client] maxPerCallUsd ${shown} is not a USD amount, 0 or "off"; keeping the default ($${DEFAULT_MAX_PER_CALL_USD} per call)`);
  return DEFAULT_MAX_PER_CALL_USD;
}

// Each request the SDK sends is given this long before it is abandoned: the
// published client timeout for metered calls on Agent402 (src/metered-lead.js
// meteredClientTimeoutMs), so the client never hangs up before the server's
// own deadline. null disables it.
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

// Discovery reads (catalog, find, route, skill packs, leaderboard, a
// proof-of-work challenge) settle nothing, so a 503 the server sheds under
// load is safe to repeat. It is retried only when it names its own delay
// (a Retry-After header or a retryAfterSeconds body field), at most
// DISCOVERY_ATTEMPTS tries in all, each wait capped at DISCOVERY_MAX_WAIT_MS.
// A paid or priced call never goes through here: a repeat of one could settle
// twice.
const DISCOVERY_ATTEMPTS = 3;
const DISCOVERY_MAX_WAIT_MS = 5000;

/** A failed answer's JSON body (a shed 503's retry hint, a refusal's reason,
 *  charged: true or false) read under the same ceiling as an answer: the
 *  client's maxResponseBytes, 96 MB by default (null reads it whole). The
 *  declared content-length is refused before a byte is read and the stream is
 *  counted as it arrives. A cancel is not awaited: on a clone (a tee) it
 *  settles only once the other branch is read or canceled too, and the
 *  refusal must not wait for that. */
async function boundedJsonOf(r, cap = DEFAULT_MAX_RESPONSE_BYTES) {
  if (cap == null) return r.json();
  const drop = (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* already gone */ } };
  const declared = Number(r?.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > cap) {
    try { drop(r.body?.cancel?.()); } catch { /* already gone */ }
    throw new ResponseTooLargeError(declared, cap, { slug: "response body", source: "content-length" });
  }
  // A stub with no stream and no text() is read with its own json(), as
  // _readJson reads one.
  if ((!r?.body || typeof r.body.getReader !== "function") && typeof r?.text !== "function") return r.json();
  if (!r.body || typeof r.body.getReader !== "function") {
    const text = String(await r.text());
    const size = Buffer.byteLength(text, "utf8");
    if (size > cap) throw new ResponseTooLargeError(size, cap, { slug: "response body", source: "body" });
    return JSON.parse(text);
  }
  const reader = r.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.length;
    if (received > cap) {
      try { drop(reader.cancel()); } catch { /* already gone */ }
      throw new ResponseTooLargeError(received, cap, { slug: "response body", source: "stream" });
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** The wait (ms) a shed 503 asks for, or null when `r` is not one. Its body
 *  is read under `maxBytes` (boundedJsonOf); one past it is not retried. */
async function shedRetryWaitMs(r, maxWaitMs = DISCOVERY_MAX_WAIT_MS, maxBytes = DEFAULT_MAX_RESPONSE_BYTES) {
  if (!r || r.status !== 503) return null;
  const header = r.headers && typeof r.headers.get === "function" ? r.headers.get("retry-after") : null;
  let seconds = header != null && String(header).trim() !== "" ? Number(header) : NaN;
  if (!Number.isFinite(seconds)) {
    try {
      const body = await boundedJsonOf(typeof r.clone === "function" ? r.clone() : r, maxBytes);
      seconds = Number(body && body.retryAfterSeconds);
    } catch { seconds = NaN; }
  }
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, maxWaitMs);
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The Circle Gateway batched option: a second `exact` accept a seller may
// offer on an EVM chain, named by `extra.name`, that a buyer pays from a USDC
// balance deposited into Circle Gateway once (an on-chain transfer the buyer
// pays gas for) by signing the same EIP-3009 TransferWithAuthorization under
// the GatewayWalletBatched EIP-712 domain the accept carries (its name,
// version and verifyingContract, with the chain's own id) instead of the
// asset's. Gateway verifies and settles it off chain, so no gas rides on a
// call. A stock x402 client signs under the asset's domain, so this is paid
// here, by the signer the `gateway` option names, and only when that option
// is set. A payment Gateway has not confirmed inside the seller's wait is
// answered 402 with reason settlement-pending: the SAME header is resent
// after the seller's Retry-After (never a new signature, which could be a
// second charge), at most GATEWAY_PENDING_RESENDS times, each wait capped at
// GATEWAY_PENDING_MAX_WAIT_MS; past that GatewayPendingError carries the
// header to resend later.
export const GATEWAY_KIND_NAME = "GatewayWalletBatched";
const GATEWAY_TYPES = Object.freeze({
  TransferWithAuthorization: [
    { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ],
});
const GATEWAY_PENDING_RESENDS = 3;
const GATEWAY_PENDING_MAX_WAIT_MS = 30_000;
// The longest validity window a batched accept may ask for. A seller's
// accept sets validBefore (now plus its maxTimeoutSeconds), and the signed
// authorization is a bearer claim on the deposit until then, so an accept
// asking for years is refused unsigned. Gateway's kinds publish a minimum
// validity of seven days, and a seller derives its window from that plus a
// small buffer, so seven days and an hour admits every honest accept.
// Agent402's own accept adds VALIDITY_BUFFER_SECONDS (src/gateway-nanopayments.js)
// to that minimum; scripts/test-gateway-nanopayments.js keeps it under this ceiling.
export const GATEWAY_MAX_TIMEOUT_SECONDS = 7 * 24 * 3600 + 3600;
const GATEWAY_DOCS_URL = "https://github.com/MikeyPetrillo/Agent402/wiki/Circle-Gateway";
const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
/** The request header a paid call names its wallet in. */
export const WALLET_HINT_HEADER = "X-Agent402-Wallet";
/** The request header that proves the named wallet: `<unix seconds>.<signature>`. */
export const WALLET_PROOF_HEADER = "X-Agent402-Wallet-Proof";
/** The request header a paid call names its wallet's network in (a chain name
 *  or a CAIP-2 id), so a server that tailors its 402 leads with that network's
 *  accepts. A preference only: it names no wallet and changes no price. */
export const NETWORK_HINT_HEADER = "X-Agent402-Network";
// Where withNetworkPreference records the preference on the client it wraps,
// so a client built over that x402Client sends the first one as the hint.
const NETWORK_PREFERENCE = Symbol.for("agent402.networkPreference");
/** The hint value for a chain name or CAIP-2 id: a known chain name as its
 *  lowercase name, anything else as given; null when it is empty, longer than
 *  80 characters or holds a character outside letters, digits, `:`, `-`, `_`. */
export function networkHintValue(network) {
  if (typeof network !== "string") return null;
  const t = network.trim();
  if (!t || t.length > 80 || !/^[A-Za-z0-9:_-]+$/.test(t)) return null;
  return Object.prototype.hasOwnProperty.call(NETWORK_CAIP2, t.toLowerCase()) ? t.toLowerCase() : t;
}
/**
 * The text the wallet signs (EIP-191 personal_sign) for a proof: the server's
 * host name, the route as METHOD and path, the wallet in lowercase and the
 * unix seconds the header carries, one per line.
 */
export function walletProofMessage({ host, route, wallet, time }) {
  return `Agent402 returning-wallet price\nhost: ${String(host).toLowerCase()}\nroute: ${route}\nwallet: ${String(wallet).toLowerCase()}\ntime: ${time}`;
}
// The GatewayWallet contract each chain's batched accept must name as its
// verifyingContract (Circle's published addresses: one address on every
// mainnet Gateway serves, another on every testnet). A batched accept naming
// any other contract, or on a chain this table does not list, is not signed:
// the seller chooses the accept, so a seller-chosen verifyingContract would
// let it name a contract of its own under the Gateway kind's name. A caller
// can add or replace entries with gateway.verifyingContracts.
const GATEWAY_WALLET_MAINNET = "0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE";
const GATEWAY_WALLET_TESTNET = "0x0077777d7EBA4688BDeF3E311b846F25870A19B9";
export const GATEWAY_VERIFYING_CONTRACTS = Object.freeze({
  // mainnets: Ethereum, OP, Polygon, Unichain, Sonic, World Chain, HyperEVM, Sei, Base, Arbitrum, Avalanche, Arc
  ...Object.fromEntries(["1", "10", "137", "130", "146", "480", "999", "1329", "8453", "42161", "43114", "5042"].map((id) => [`eip155:${id}`, GATEWAY_WALLET_MAINNET])),
  // testnets: Ethereum Sepolia, OP Sepolia, Polygon Amoy, Unichain Sepolia, Sei testnet, Base Sepolia, Arbitrum Sepolia, Avalanche Fuji, Arc testnet
  ...Object.fromEntries(["11155111", "11155420", "80002", "1301", "1328", "84532", "421614", "43113", "5042002"].map((id) => [`eip155:${id}`, GATEWAY_WALLET_TESTNET])),
});

// The rolling window the daily and per-host caps count over.
const SPEND_WINDOW_MS = 24 * 60 * 60 * 1000;
// Added to a held authorization's own expiry (validBefore, or a Permit2
// deadline) before the hold may end: the chain judges expiry by block time,
// which can trail this process's clock.
export const HOLD_SLACK_MS = 10 * 60 * 1000;

/** When a signed payment payload can no longer settle, in ms since the epoch
 *  plus HOLD_SLACK_MS: an EIP-3009 `authorization.validBefore` or a Permit2
 *  `deadline`, in seconds, never later than `maxSeconds` after `nowMs` (the
 *  longest window this client signs: MAX_VALIDITY_SECONDS, or
 *  GATEWAY_MAX_TIMEOUT_SECONDS for a batched payment), so no hold outlives
 *  the ceiling a payload must pass to be sent. null when the payload names no
 *  expiry this reads (a Solana transaction, an unknown scheme). */
export function signedValidUntilMs(paymentPayload, { maxSeconds = MAX_VALIDITY_SECONDS, nowMs = Date.now() } = {}) {
  const v = signedExpirySeconds(paymentPayload);
  if (v == null || !Number.isFinite(v)) return null;
  return Math.min(v * 1000, nowMs + maxSeconds * 1000) + HOLD_SLACK_MS;
}

/** A spend-log entry the caps still count at `now`: anything recorded inside
 *  the rolling window, and a held payment whose authorization can still
 *  settle, however long ago it was signed. */
const countsAt = (e, now) => e.state === "held" && e.ownHost
  ? e.until > now
  : e.ts >= now - SPEND_WINDOW_MS || (e.state === "held" && e.until != null && e.until > now);

// The client's built-in seller. It settles a payment only on an answer below
// 400 (the handler runs first), so a sent payment it answered with an error
// status was not settled and can be redeemed only until its authorization
// expires: such a hold ends at that expiry plus HOLD_SLACK_MS, with no 24 h
// floor, or DEFAULT_HOST_BLIND_HOLD_MS after the answer when the expiry is not
// readable (its challenges expire in about five minutes). Matched by exact
// origin; every other seller keeps the rolling-window rule.
export const DEFAULT_BASE_URL = "https://agent402.tools";
const DEFAULT_ORIGIN = new URL(DEFAULT_BASE_URL).origin;
export const DEFAULT_HOST_BLIND_HOLD_MS = 15 * 60 * 1000;
// How long a sent payment is kept to be sent again for the same call: the
// server keeps an answer for ten minutes under the payment that bought it.
const SAME_PAYMENT_WINDOW_MS = 10 * 60 * 1000;
const OPEN_PAYMENTS_MAX = 200;
// Whose word that a call was not charged gives a signed amount back to the
// caps: the built-in host, or a server on this computer. Any other seller
// holds an authorization it could still redeem, whatever it answers.
function isTrustedOrigin(url) {
  if (isDefaultOrigin(url)) return true;
  try { return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname); } catch { return false; }
}
function isDefaultOrigin(url) { try { return new URL(url).origin === DEFAULT_ORIGIN; } catch { return false; } }

/** Mark an error thrown after a payment header was sent: `paid: "unknown"`
 *  (the seller holds a signed authorization it may still redeem) and
 *  `heldUsd`, the amount held against the caps for it. An Agent402 refusal
 *  also says so in its message. */
function markOutcomeUnknown(e, slug, heldUsd, { seen = true, credits = false, until = null, opaque = false } = {}) {
  if (!e || typeof e !== "object") return e;
  try {
    const own = e.paid === false && e.slug === slug;
    e.paid = "unknown";
    e.heldUsd = heldUsd;
    // Kept to be sent again: the error says until when. A network failure
    // gets the sentence with its own message (./errors.js networkMessage).
    if (until != null) { e.repeatUntil = new Date(until).toISOString(); if (credits) e.repeatCredits = true; if (opaque) e.repeatOpaque = true; }
    if (own && typeof e.message === "string" && !/spending caps/.test(e.message)) {
      // A message that already ends its sentence is not given a second stop.
      if (e.message.endsWith(".")) e.message = e.message.slice(0, -1);
      e.message += credits
        ? `. The request carried the credits key, so its outcome is unknown: its amount stays held against this client's spending caps (spendingSummary().heldUsd).`
        : seen
        ? `. A payment was sent, so its outcome is unknown: its signed amount stays held against this client's spending caps (spendingSummary().heldUsd).`
        : `. This client cannot see whether its payment fetch sent a payment (pass x402Client to let it see), so the amount stays held against its spending caps (spendingSummary().heldUsd).`;
      if (until != null) e.message += ` ${repeatNote(e.repeatUntil, { credits, opaque })}`;
    }
  } catch { /* a frozen error keeps what it says */ }
  return e;
}

// A pre-wrapped payment fetch is never trusted with a capped payment: its own
// request draws its own 402, and an MPP push payment is broadcast before any
// header leaves. Under a cap this client pays itself, through the x402Client
// (x402) and the mppClient (MPP) it was given, over its own fetch; with neither,
// a capped call is sent once unpaid, an answer is delivered and a 402 is
// refused. Said once per process, on the first capped paid call with neither.
let advisoryCapsWarned = false;
function warnAdvisoryCaps() {
  if (advisoryCapsWarned) return;
  advisoryCapsWarned = true;
  console.warn("[agent402-client] spending caps are set with a pre-wrapped payment fetch and neither an x402Client nor an mppClient: this client cannot see what that fetch signs, so a paid call (x402 or MPP) is refused before any payment. Pass { x402Client } (the @x402/core client, for x402) and/or { mppClient } (an mppx client, for MPP) to enforce the caps on the amount signed, or turn the caps off (maxPerCallUsd: \"off\").");
}

/** What a capped paid call needs to be paid under its caps, named from the
 *  402 it drew: `x402Client` for x402 accepts, `mppClient` for MPP challenges,
 *  both when it names both (and when it names neither readably). */
function clientsNeeded(res, accepts) {
  const x = !!accepts, m = mppChallengesOf(res).length > 0;
  if (x && !m) return "{ x402Client } (the @x402/core client your fetch wraps, for its x402 offer)";
  if (m && !x) return "{ mppClient } (an mppx client, for its MPP offer)";
  return "{ x402Client } (for x402) and/or { mppClient } (for MPP)";
}

/** A capped call this client cannot pay under its caps: refused on its 402
 *  before any payment is sent, naming exactly what to pass. */
function noClientRefusal(slug, limits, need = "{ x402Client } (for x402) and/or { mppClient } (for MPP)") {
  const reason = /x402Client/.test(need) && !/mppClient/.test(need) ? "x402-client-required" : /mppClient/.test(need) && !/x402Client/.test(need) ? "mpp-client-required" : "payment-client-required";
  const limit = limits?.maxPerCall != null ? "maxPerCallUsd" : limits?.daily != null ? "dailyLimitUsd" : limits?.perHost != null ? "maxPerHostUsd" : "maxTotalUsd";
  return new SpendingLimitError(`refusing to pay for "${slug}" - a spending cap is set (${limit}) and this client was given no signer it can hold to the cap for this payment. Nothing was paid. Pass ${need} so the cap is enforced on the signed amount, or turn the caps off (maxPerCallUsd: "off").`,
    { limit, slug, priceUsd: null, reason });
}

const usdOf = (n) => Number(n.toFixed(6));

/**
 * Whether a credits key works and what is left on it, free: the `creditsKey`
 * option, else AGENT402_CREDITS_KEY. Resolves to { valid, reason, balanceUsd,
 * message, balancePage, details } (./settings.js readCreditsBalance); a host
 * that does not answer, or answers neither, throws in the Agent402Error family.
 */
export async function creditsBalance(opts = {}) {
  const fetchImpl = opts.fetchImpl ?? distrustFetch();
  const named = async (url, init) => {
    let r; try { r = await fetchImpl(url, init); } catch (e) { throw noteHost(e, url); }
    return { status: r.status, ok: r.ok, json: () => boundedJsonOf(r, DEFAULT_MAX_RESPONSE_BYTES) };
  };
  try { return await readCreditsBalance({ ...opts, fetchImpl: named, userAgent: userAgentOf(opts.userAgent) }); } catch (e) { throw agent402ErrorOf(e, { unpaid: true }); }
}

/** False for a catalog row a credits key does not pay for: a route bound to
 *  the paying wallet, or one that buys from an outside seller, as far as the
 *  row says so. */
export function creditsPayFor(row) {
  if (!row || typeof row !== "object") return true;
  if (row.computePayable === true) return true;
  if (row.creditsPay === false || row.identityBound === true || row.category === "memory" || row.slug === "decide-execute") return false;
  return !(Array.isArray(row.paymentMethods) && !row.paymentMethods.includes("credits"));
}

/** The input fields a 402 says a call needs and `params` leaves out, read from
 *  the input schema in its bazaar extension; [] when it names none. A call
 *  that carries a field the schema does not list is left to the server (it
 *  may be another name for a required one). */
function missingInputOf(env, params) {
  const input = env?.extensions?.bazaar?.schema?.properties?.input?.properties;
  const schema = input?.body ?? input?.queryParams;
  if (!schema || typeof schema !== "object" || !Array.isArray(schema.required)) return [];
  if (!schema.properties || typeof schema.properties !== "object") return [];
  const given = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  if (Object.keys(given).some((k) => given[k] !== undefined && !Object.prototype.hasOwnProperty.call(schema.properties, k))) return [];
  return schema.required.filter((k) => typeof k === "string" && k.length <= 100 && given[k] === undefined).slice(0, 20);
}
/** The refusal of such a call, before anything is signed. */
function missingInputError(slug, missing) {
  return new BadInputError(`call "${slug}" needs ${missing.map((k) => JSON.stringify(k)).join(", ")} in its input. Nothing was signed or paid`, { status: null, slug, paid: false, reason: "missing-input", missing });
}
// The statuses a server answers a refused input with (BadInputError).
const REFUSED_INPUT_STATUSES = new Set([400, 413, 414, 415, 422]);

/** A find() row with the free path named: `free` is true when call() runs the
 *  tool with no wallet and no charge, by solving a proof-of-work (the row's
 *  `computePayable`), and `freeVia` says how ("proof-of-work", else null).
 *  `price` stays what the same call costs when it is paid for instead. A row
 *  that already says, or carries no `computePayable`, is left as it is. */
export function withFreeField(row) {
  if (!row || typeof row !== "object" || typeof row.computePayable !== "boolean" || "free" in row) return row;
  return { ...row, free: row.computePayable, freeVia: row.computePayable ? "proof-of-work" : null };
}

/** The request a tool call makes: its URL, and a method with a JSON body or none. */
/** A PAYMENT-RESPONSE header (base64 JSON) as its object; null when it is
 *  absent or cannot be read. */
function decodedSettlement(header) {
  if (!header) return null;
  try { const v = JSON.parse(Buffer.from(header, "base64").toString("utf8")); return v && typeof v === "object" ? v : null; } catch { return null; }
}

function requestOf(baseUrl, tool, params) {
  const url = `${baseUrl}${tool.path}`;
  if (tool.method !== "GET") return { url, init: { method: tool.method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(params) } };
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, typeof v === "object" ? JSON.stringify(v) : String(v)])).toString();
  return { url: qs ? `${url}?${qs}` : url, init: { method: tool.method } };
}

export class Agent402 {
  /**
   * @param {object} [opts]
   * @param {string} [opts.baseUrl]          the service address (default AGENT402_URL, else https://agent402.tools)
   * @param {typeof fetch} [opts.fetch]      an x402-wrapped fetch for wallet-only tools (optional)
   * @param {boolean} [opts.cache=true]      cache results in memory (deterministic tools)
   * @param {typeof fetch} [opts.fetchImpl]  plain fetch (defaults to global fetch through distrustFetch)
   * @param {string} [opts.userAgent]        a calling package's own product token ("name/version"),
   *                                         sent before agent402-client's in the User-Agent
   * @param {boolean} [opts.tlsDistrust=true] send the default fetch through distrustFetch (refuses a TLS
   *                                         chain through a distrusted intermediate CA); false sends it as is
   * @param {boolean} [opts.retryResets=true] resend the SDK's own request once when its connection failed
   *                                         before any answer (see resetRetryFetch), and, with x402Client,
   *                                         a paid request with the payment already signed; false sends each once
   * @param {number|string|null} [opts.maxPerCallUsd=5]  ceiling on a single paid call (USD); over → SpendingLimitError
   *                                         before paying. Default $5; 0, "off" or null turns it off; a
   *                                         malformed value keeps the default and warns
   * @param {number|null} [opts.dailyLimitUsd]  opt-in ceiling on rolling-24h paid spend (USD). No cap unless set
   * @param {number} [opts.maxPerHostUsd]    hard ceiling on rolling-24h paid spend to one seller host (USD)
   * @param {number} [opts.maxTotalUsd]      hard ceiling on all paid spend by this client, for as long as it lives:
   *                                         one client per job is a budget per job (USD)
   * @param {object} [opts.x402Client]       the @x402/core x402Client your `fetch` wraps: the caps are then
   *                                         enforced on the payment that is signed (see guardX402Client)
   * @param {string[]} [opts.payNetworks]    accepted for compatibility and not read: under a cap, a paid call
   *                                         through a pre-wrapped `fetch` needs its x402Client
   * @param {string|null} [opts.creditsKey]  a prepaid credits key (a402_...) - pays for paid tools on
   *                                         Agent402's own services when no payFetch is given. Left out,
   *                                         AGENT402_CREDITS_KEY is read when no wallet option is passed
   *                                         (`fetch`, `x402Client`, `mppClient`, `gateway`); null reads neither
   * @param {{signer: {address: string, signTypedData: function}, networks?: string[]}} [opts.gateway]
   *        Pay the Circle Gateway batched accept where a 402 offers one: `signer` is an
   *        EIP-712 signer (a viem account: `address` and `signTypedData`) that holds a USDC
   *        deposit in Circle Gateway; `networks` (chain names, as withNetworkPreference takes)
   *        limits which chains' batched accepts it signs (default: any EVM chain offered). Off
   *        by default. A 402 with no batched accept falls back to `fetch` or `creditsKey`.
   * @param {number|null} [opts.maxResponseBytes=100663296]
   *        Hard ceiling on a response body, enforced BEFORE it is parsed. null disables it.
   * @param {{id: string, validate: function, timeoutMs?: number}|null} [opts.outputValidator=null]
   *        A delivery contract the buyer owns. `id` is a stable name for the
   *        contract, used to keep cached results under different contracts
   *        apart; `validate(body)` gets the parsed result, and a `false`
   *        return or a throw (sync or async) rejects the delivery.
   *        `timeoutMs` bounds the check (default 5000).
   * @param {"auto"|boolean} [opts.respondAsync="auto"]
   *        Slow paid routes (the catalog's `async.recommended`): "auto" sends the
   *        paid call with Prefer: respond-async and polls the job link until the
   *        answer is ready; true does it on every route that runs as a job; false
   *        never (wait on the connection).
   * @param {number} [opts.asyncTimeoutMs=900000] overall wait for a job; past it,
   *        AsyncJobPendingError carries the job link to collect later
   * @param {function} [opts.onProgress] called with each job document
   *        ({ status, stage, progress, etaSeconds, ... }) while a job runs
   * @param {number|null} [opts.timeoutMs=120000] how long each request may take before it is
   *        abandoned (RequestTimeoutError); null waits as long as the connection stays open
   */
  constructor({ baseUrl = undefined, fetch: payFetch, cache = true, fetchImpl = undefined, tlsDistrust = true,
    maxPerCallUsd = undefined, dailyLimitUsd = undefined, maxPerHostUsd = null, maxTotalUsd = null, creditsKey = undefined, x402Client = null, mppClient = null, payNetworks = null,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES, outputValidator = null,
    respondAsync = "auto", asyncTimeoutMs = DEFAULT_ASYNC_TIMEOUT_MS, onProgress = null, gateway = null, userAgent = null, retryResets = true,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, walletSigner = null, network = null } = {}) {
    this.userAgent = userAgentOf(userAgent);
    this.respondAsync = respondAsync;
    this.gateway = normalizeGateway(gateway);
    // The EVM wallet this client pays from, named on paid calls (the
    // X-Agent402-Wallet header) with a fresh proof that it holds that wallet
    // (X-Agent402-Wallet-Proof, signed for this host and route), so a seller
    // that prices a returning wallet lower can quote it on that call. A
    // caller's payFetch hides its signer, so the signer is given here (a viem
    // account: an address and signMessage); a Gateway signer is used when none
    // is and it can sign a message. Never sent on a free read; a signer
    // without an address or signMessage is ignored.
    const canProve = (s) => !!s && typeof s.signMessage === "function" && EVM_ADDR.test(String(s.address || ""));
    this.walletSigner = canProve(walletSigner) ? walletSigner : (canProve(this.gateway?.signer) ? this.gateway.signer : null);
    this.walletAddress = this.walletSigner ? String(this.walletSigner.address) : null;
    // The network the wallet pays on, named on paid calls (X-Agent402-Network):
    // `network`, else the first network withNetworkPreference set on the
    // x402Client. Never sent on a free read.
    this.networkHint = networkHintValue(network ?? (Array.isArray(x402Client?.[NETWORK_PREFERENCE]) ? x402Client[NETWORK_PREFERENCE][0] : null));
    this.asyncTimeoutMs = numOrNull(asyncTimeoutMs) ?? DEFAULT_ASYNC_TIMEOUT_MS;
    this.onProgress = typeof onProgress === "function" ? onProgress : null;
    this.creditsKey = creditsKeySetting(creditsKey, { wallet: Boolean(payFetch || x402Client || mppClient || gateway), baseUrl });
    if (fetchImpl === undefined) {
      fetchImpl = globalThis.fetch;
      if (typeof fetchImpl === "function" && tlsDistrust !== false) fetchImpl = distrustFetch(fetchImpl);
    }
    if (typeof fetchImpl !== "function") throw new Error("No fetch available - pass { fetchImpl } on Node < 18");
    // The SDK's own requests resend once when the connection failed before any
    // answer (a closed keep-alive socket). A caller's payFetch is not wrapped:
    // retrying over a payment wrapper would sign a fresh authorization.
    if (retryResets !== false) fetchImpl = resetRetryFetch(fetchImpl);
    this.retryResets = retryResets !== false;
    this.baseUrl = String(baseUrlSetting(baseUrl, { fallback: DEFAULT_BASE_URL })).replace(/\/$/, "");
    this.payFetch = payFetch || null;
    this.timeoutMs = timeoutMs === null ? null : (numOrNull(timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
    // Wrap the plain fetch so every request identifies the SDK (see USER_AGENT
    // above) and is abandoned after timeoutMs. Caller-supplied init.headers
    // still win on a key collision, and a caller's own signal wins over the
    // timeout.
    // What callWithReceipt keeps of the call running under it (none otherwise).
    this._receiptCtx = new AsyncLocalStorage();
    // A request that got no answer notes the host it was sent to (noteHost).
    this.f = timedFetch(async (url, init = {}) => {
      try { return await fetchImpl(url, { ...init, headers: { "User-Agent": this.userAgent, ...(init.headers || {}) } }); } catch (e) { throw noteHost(e, url); }
    }, () => this.timeoutMs);
    this._catalog = null;
    // The wait between shed-503 retries of a discovery read (tests replace it).
    this._sleep = sleepMs;
    this._cache = cache ? new Map() : null;
    // Paid runs still going when this client stopped waiting: the same call
    // made again collects its run, and is not paid for a second time.
    this._openJobs = new Map();
    // Payments sent whose answer never arrived, by idempotency key and call:
    // the same call made again sends the same payment, never a second one.
    this._openPayments = new Map();
    this._unanswered = new OwedAnswers(OPEN_PAYMENTS_MAX); // see _noteAnswer
    this._inflight = new Map(); // calls under way, by cache key: an identical one waits for the answer
    // Salt for the default Idempotency-Key: one per client instance, so the key
    // for (slug, params) is stable across call() invocations on THIS client
    // (an agent framework retrying a lost response gets the replay) and still
    // distinct between sessions (two processes buying the same thing are two
    // purchases). Issue #1126: the old default mixed Date.now() + Math.random()
    // per invocation, which protected retries inside one call() and nothing
    // the header promised beyond it.
    this._idemSalt = randomBytes(12).toString("hex");
    // Spending policy (defends the x402 "wallet drain via uncapped spending"
    // failure mode): hard ceilings enforced BEFORE any payment is signed. A
    // malicious or misconfigured 402 that quotes an inflated price is refused
    // instead of paid. The per-call ceiling defaults to
    // DEFAULT_MAX_PER_CALL_USD ($5, above every catalog price; 0, "off" or
    // null turns it off); the rolling caps are opt-in (null is no limit).
    // A call refused before any payment left this process never counts. Once
    // a payment header has been sent, its signed amount counts whatever the
    // seller answers: "settled" on a delivered answer, otherwise "held" (the
    // authorization can still be redeemed) until it can no longer settle and
    // the rolling window has passed it.
    this._spend = {
      maxPerCall: perCallCeilingOf(maxPerCallSetting(maxPerCallUsd)),
      daily: numOrNull(dailyLimitSetting(dailyLimitUsd)),
      perHost: numOrNull(maxPerHostUsd),
      total: numOrNull(maxTotalUsd),
      past: 0, // settled spend older than the rolling window, dropped from `log`
      log: [], // [{ ts, host, usd, state: "reserved"|"held"|"settled", until? }]
    };
    // The paid call being signed right now, so the signing guard can tell this
    // call's own reservation from every other one (see guardX402Client).
    this._signCtx = new AsyncLocalStorage();
    this._guarded = false;
    // Paid calls the server served free under its first-call allowance.
    this._freeCalls = 0;
    if (x402Client) this.guardX402Client(x402Client);
    // The signers this client pays with itself, over its own fetch: under a
    // cap every payment goes through one of them, so the amount it signs is
    // the amount the caps are checked against (x402 through the guarded
    // x402Client, MPP through mppClient, see ./mpp-guard.js).
    if (mppClient != null && !isMppClient(mppClient)) throw new TypeError("mppClient must be an mppx client (Mppx.create from mppx/client) or a signer with createCredential(response)");
    this.x402Client = x402Client && typeof x402Client.createPaymentPayload === "function" ? x402Client : null;
    this.mppClient = mppClient || null;
    // A response-size ceiling, enforced before parsing. See _readJson.
    this.maxResponseBytes = maxResponseBytes === null ? null : (numOrNull(maxResponseBytes) ?? DEFAULT_MAX_RESPONSE_BYTES);
    // The client-wide delivery contract (null = none). Checked here, so a
    // malformed one fails construction before any request.
    this.outputValidator = normalizeOutputValidator(outputValidator, "constructor");
  }

  /**
   * Enforce this client's spending caps on the payment that is signed.
   *
   * Register it on the x402Client your `fetch` wraps (or pass it as the
   * `x402Client` option): every accept that cannot be priced from a known
   * asset, or that asks more than the per-call cap or what is left of the
   * rolling caps, is dropped before the client selects one, and the selected
   * one is checked again just before its payload is built. The preflight read
   * of the 402 still runs for a readable refusal, but the challenge that is
   * signed is the one this guard sees, so the caps hold on the paid request's
   * own 402 whatever the preflight said. Returns the client.
   */
  guardX402Client(client) {
    // A call this client makes with a required input field left out is not
    // signed for (the payment fetch's own 402 names the fields).
    client.onBeforePaymentCreation?.(async ({ paymentRequired } = {}) => {
      const ctx = this._signCtx.getStore();
      const missing = ctx ? missingInputOf(paymentRequired, ctx.params) : [];
      if (!missing.length) return undefined;
      ctx.missing = missing;
      return { abort: true, reason: `the input leaves out ${missing.join(", ")}; nothing was signed` };
    });
    guardSigning(client, {
      allowance: () => this._signAllowance().cap,
      onSign: (usd) => {
        const ctx = this._signCtx.getStore();
        if (!ctx) return;
        ctx.signedUsd = usd;
        if (ctx.reservation) ctx.reservation.usd = usd;
      },
      onRefuse: (detail) => {
        const ctx = this._signCtx.getStore();
        if (ctx) ctx.refusal = { ...detail, limit: this._signAllowance().limit };
      },
    });
    // Registered after the guard's own check of the signed amount, so it runs
    // only for a payload that check let through: the payload the payment
    // fetch sends next. Each one is recorded with its amount and expiry (a
    // fetch that retries with a fresh payload sends two).
    client.onAfterPaymentCreation(async ({ paymentPayload }) => {
      const ctx = this._signCtx.getStore();
      if (!ctx || ctx.signedUsd == null) return;
      ctx.sent.push({ usd: ctx.signedUsd, until: signedValidUntilMs(paymentPayload) });
      // The payload the payment fetch sends next: a request whose connection
      // fails before any answer is resent with this same signed payment.
      ctx.lastPayload = paymentPayload;
    });
    this._guarded = true;
    return client;
  }

  /** The payment fetch this client makes itself for a capped call: the request
   *  goes out over its own fetch, and a 402 is paid by the x402Client (its
   *  x402 offer, the guard holding the signed amount to the caps) or by the
   *  mppClient (its MPP offer, priced and checked before the signer runs,
   *  ./mpp-guard.js), then sent once more with that one payment. A 402 neither
   *  can pay is refused before anything is signed. */
  _ownPayFetch(slug, limits) {
    return async (url, init = {}) => {
      const r = await this.f(url, init);
      if (r?.status !== 402) return r;
      const env = await challengeEnvelope(r.clone ? r.clone() : r).catch(() => null);
      const accepts = acceptsOf(env);
      const ctx = this._signCtx.getStore();
      const missing = missingInputOf(env, ctx?.params);
      if (missing.length) throw missingInputError(slug, missing);
      const mppOpts = mppChallengesOf(r).map(mppOption).filter(Boolean);
      const allow = this._signAllowance();
      const x402Fits = (() => { const q = accepts ? quoteOf(accepts) : null; return q && q.min != null && q.min <= allow.cap + 1e-9; })();
      const resend = (headers) => this.f(url, { ...init, headers: { ...(init.headers || {}), ...headers } });
      if (this.x402Client && accepts && (x402Fits || !this.mppClient || !mppOpts.length)) {
        const payload = await this.x402Client.createPaymentPayload(env.accepts ? env : { x402Version: env.x402Version, ...env, accepts });
        const header = paymentHeaderOf(payload);
        if (!header) throw new Error(`call "${slug}": the x402Client made a payment of an unknown x402 version; it was not sent`);
        return resend(header);
      }
      if (this.mppClient && mppChallengesOf(r).length) {
        let paid;
        try {
          paid = await payMppChallenge({
            res: r, mppClient: this.mppClient, allowance: () => this._signAllowance(),
            reserve: (usd) => { if (ctx) { ctx.signedUsd = usd; if (ctx.reservation) ctx.reservation.usd = usd; } },
          });
        } catch (e) {
          if (e?.mppRefusal && ctx) ctx.refusal = { ...e.mppRefusal, reason: e.mppRefusal.reason === "over-cap" ? "over-cap" : e.mppRefusal.reason };
          throw e;
        }
        if (ctx) { ctx.sent.push({ usd: paid.usd, until: paid.until }); ctx.mppSent = true; ctx.mppHeader = paid.headers; }
        return resend(paid.headers);
      }
      throw noClientRefusal(slug, limits, clientsNeeded(r, accepts));
    };
  }

  /** The most the payment being signed may ask for: the per-call cap and what
   *  is left of the rolling-24h caps, net of every other call's reservation
   *  (this call's own one is what is being replaced). */
  _signAllowance() {
    const ctx = this._signCtx.getStore();
    const s = ctx?.limits || this._spend;
    const log = this._spend.log;
    const own = ctx?.reservation || null;
    // A payload this call already sent (a fetch that retries with a fresh
    // one) is outstanding too, beside every other call's entry.
    const ownSent = (ctx?.sent || []).reduce((a, p) => a + p.usd, 0);
    const now = Date.now();
    const others = log.filter((e) => countsAt(e, now) && e !== own);
    const host = hostOf(this.baseUrl);
    let cap = Infinity, limit = null;
    const tighten = (value, name) => { if (value < cap) { cap = value; limit = name; } };
    if (s.maxPerCall != null) tighten(s.maxPerCall, "maxPerCallUsd");
    if (s.daily != null) tighten(s.daily - ownSent - others.reduce((a, e) => a + e.usd, 0), "dailyLimitUsd");
    if (s.perHost != null) tighten(s.perHost - ownSent - others.filter((e) => e.host === host).reduce((a, e) => a + e.usd, 0), "maxPerHostUsd");
    if (s.total != null) tighten(s.total - ownSent - this._totalUsd(own), "maxTotalUsd");
    // Rounded to a nano-dollar: a sum of cents in binary floating point is a
    // hair under the cent it should be, which would refuse an exact fit.
    return { cap: Math.max(0, Number.isFinite(cap) ? Number(cap.toFixed(9)) : cap), limit };
  }

  /**
   * Read a JSON body with a hard byte ceiling.
   *
   * WHY THIS LIVES IN THE SDK. Almost everything a buyer might want to check
   * about a response, they can check themselves in their own code once they
   * hold it. Not this one: by the time `r.json()` has resolved, a hostile or
   * broken seller's multi-gigabyte body is already in the agent's memory. The
   * SDK owns the fetch, so it is the only place the check can happen in time.
   *
   * That matters here more than in an ordinary HTTP client, because this SDK
   * calls STRANGERS and pays them. The seller chooses the response.
   *
   * Two gates: the declared content-length is refused before a byte is read,
   * and the actual stream is counted as it arrives, because content-length is
   * the seller's claim about their own body and a missing or lying header must
   * not be the thing standing between an agent and an OOM.
   */
  async _readJson(r, { maxBytes, slug, paid = false } = {}) {
    const cap = maxBytes === undefined ? this.maxResponseBytes : (maxBytes === null ? null : numOrNull(maxBytes));
    if (cap == null) return r.json();

    const declared = Number(r.headers?.get?.("content-length"));
    if (Number.isFinite(declared) && declared > cap) {
      throw new ResponseTooLargeError(declared, cap, { slug, paid, source: "content-length" });
    }
    // A response object we cannot measure at all - no stream and no text() -
    // is a caller-supplied stub or an exotic runtime, never a hostile seller
    // over a real fetch (a real Response has both). Degrade to an unbounded
    // read rather than turning "I could not measure this" into a failure of a
    // call the caller may have already paid for.
    if ((!r.body || typeof r.body.getReader !== "function") && typeof r.text !== "function") return r.json();
    // No readable stream but text() is available: bound the PARSE, even though
    // the bytes have already arrived.
    if (!r.body || typeof r.body.getReader !== "function") {
      const text = await r.text();
      const size = Buffer.byteLength(text, "utf8");
      if (size > cap) throw new ResponseTooLargeError(size, cap, { slug, paid, source: "body" });
      return JSON.parse(text);
    }
    const reader = r.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (received > cap) {
        // Stop pulling immediately. Reading the rest to "see how big it is" is
        // the failure this exists to prevent.
        try { await reader.cancel(); } catch { /* already gone */ }
        throw new ResponseTooLargeError(received, cap, { slug, paid, source: "stream" });
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  /**
   * Read a body's bytes under the same ceiling as _readJson: the declared
   * content-length first, then the stream as it arrives.
   */
  async _readBytes(r, { maxBytes, slug, paid = false } = {}) {
    const cap = maxBytes === undefined ? this.maxResponseBytes : (maxBytes === null ? null : numOrNull(maxBytes));
    const whole = async () => {
      if (typeof r.arrayBuffer === "function") return Buffer.from(await r.arrayBuffer());
      return Buffer.from(String(await r.text()), "utf8");
    };
    if (cap == null) return whole();
    const declared = Number(r.headers?.get?.("content-length"));
    if (Number.isFinite(declared) && declared > cap) {
      throw new ResponseTooLargeError(declared, cap, { slug, paid, source: "content-length" });
    }
    if (!r.body || typeof r.body.getReader !== "function") {
      const buf = await whole();
      if (buf.length > cap) throw new ResponseTooLargeError(buf.length, cap, { slug, paid, source: "body" });
      return buf;
    }
    const reader = r.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (received > cap) {
        try { await reader.cancel(); } catch { /* already gone */ }
        throw new ResponseTooLargeError(received, cap, { slug, paid, source: "stream" });
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }

  /**
   * Read a delivered answer: a JSON body (or one with no content type, as
   * before) is parsed and returned as it always was; any other body (an
   * image, audio, a zip, a CSV) is returned as a BinaryAnswer holding its
   * bytes and content type, so a paid binary answer is never lost to a
   * JSON parse after the payment settled.
   */
  async _readAnswer(r, { maxBytes, slug, paid = false } = {}) {
    const contentType = String(r?.headers?.get?.("content-type") || "");
    if (!isNonJsonContentType(contentType)) return this._readJson(r, { maxBytes, slug, paid });
    const bytes = await this._readBytes(r, { maxBytes, slug, paid });
    // A textual answer that is JSON (a server or a test double that labels
    // JSON as text/plain) is the parsed value, exactly as before bytes were
    // kept; only a body JSON cannot read becomes a BinaryAnswer.
    if (TEXTUAL_TYPE.test(contentType.split(";")[0].trim())) {
      try { return JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { /* not JSON: kept as text below */ }
    }
    return new BinaryAnswer({ contentType, bytes, headers: r.headers });
  }

  /**
   * GET a discovery surface, retrying a shed 503 (see DISCOVERY_ATTEMPTS).
   * Returns the response once it is 2xx; otherwise throws an Error naming the
   * operation, the surface and the last status, with `.status`, `.surface`
   * and `.attempts` set.
   */
  async _discoveryGet(label, path) {
    let r;
    let attempts = 0;
    let shedReadBody = false;
    for (;;) {
      attempts++;
      try { r = await this.f(`${this.baseUrl}${path}`); } catch (e) { throw agent402ErrorOf(e, { unpaid: true }); }
      if (r.ok) return r;
      if (attempts >= DISCOVERY_ATTEMPTS) break;
      // A 503 with no Retry-After header has its body read for the hint, up
      // to the ceiling: that read is the one read of it.
      shedReadBody = r.status === 503 && retryAfterOf(r) == null;
      const wait = await shedRetryWaitMs(r, DISCOVERY_MAX_WAIT_MS, this.maxResponseBytes);
      if (wait == null) break;
      shedReadBody = false;
      await this._sleep(wait);
    }
    const surface = path.split("?")[0];
    const body = shedReadBody ? null : await readJsonQuietly(r, Math.min(this.maxResponseBytes, ERROR_ANSWER_MAX_BYTES));
    throw errorOfAnswer(`${label} failed: HTTP ${r.status} from ${surface}${attempts > 1 ? ` after ${attempts} attempts` : ""}`,
      { status: r.status, body, surface, attempts, retryAfterSeconds: retryAfterOf(r) });
  }

  async _loadCatalog() {
    if (this._catalog) return this._catalog;
    const r = await this._discoveryGet("could not load catalog", "/api/pricing");
    const j = await boundedJsonOf(r, this.maxResponseBytes);
    const m = new Map();
    for (const e of j.endpoints || []) m.set(e.slug, { method: e.method, path: e.path, computePayable: e.computePayable, price: e.price, quoted: e.quoted === true || Boolean(e.pricedByModel), async: e.async && typeof e.async === "object" ? e.async : null, creditsPay: creditsPayFor(e) });
    this._catalog = m;
    return m;
  }

  /** Whether this client's credits key works and what is left on it. Free: nothing is paid. */
  async balance() {
    return creditsBalance({ creditsKey: this.creditsKey, baseUrl: this.baseUrl, fetchImpl: this.f, ...(this.timeoutMs ? { timeoutMs: this.timeoutMs } : {}) });
  }

  /** Resolve a task description to the best-matching tools (route, price, schema, example). */
  async find(task, { k = 5 } = {}) {
    const r = await this._discoveryGet("find", `/api/find?q=${encodeURIComponent(task)}&k=${k}`);
    return ((await boundedJsonOf(r, this.maxResponseBytes)).results || []).map(withFreeField);
  }

  /**
   * Ask the host's free router which tools fit a task written in plain words.
   * The ranking spans whatever the host has indexed at the moment of the
   * call: its own tools and the outside sellers it treats as routable, and
   * nothing beyond that. Nothing is paid or signed and no proof-of-work is
   * solved; it is one read.
   *
   * The answer is handed back untouched. When the server adds `executeVia`
   * to a row, that names the `route-execute*` tier whose cap is high enough
   * for the row's price. Buying through that tier looks for a match afresh
   * at run time: the row's url, route, seller and identity are not locked in.
   *
   * @param {string} task                 what the caller wants done
   * @param {object} [opts]
   * @param {number} [opts.k=5]           how many rows, clamped to 1..25
   * @param {"all"|"external"|"local"} [opts.include="all"] sellers to rank: all, outside only, or this host's only
   * @param {string} [opts.network]       keep one chain (a short name or a CAIP-2 id)
   * @returns {Promise<{query:string, include:string, count:number, sellers:number, results:Array<object>}>}
   */
  async route(task, { k = 5, include = "all", network } = {}) {
    const n = parseInt(k, 10);
    const kParam = Math.min(Math.max(Number.isFinite(n) && n !== 0 ? n : 5, 1), 25);
    const includeParam = include === "external" || include === "local" ? include : "all";
    const qs = new URLSearchParams({ q: task == null ? "" : String(task), k: String(kParam), include: includeParam });
    if (network) qs.set("network", String(network));
    const r = await this._discoveryGet("route", `/api/route?${qs.toString()}`);
    return boundedJsonOf(r, this.maxResponseBytes);
  }

  /**
   * Resolve a task to matching multi-tool workflow templates (skill packs).
   * Each pack composes 5-7 catalog tools into a Claude-ready task template
   * for jobs that no single tool covers (e.g. audit a domain). Returns
   * `[{slug, title, tagline, toolSlugs, score, url, promptName}]` (possibly
   * empty when the lexical signal is weak). Use `getWorkflowPrompt(slug, args)`
   * to fetch the rendered prompt messages, or hand the slug to an MCP client.
   */
  async findWorkflows(task, { k = 2 } = {}) {
    const r = await this._discoveryGet("findWorkflows", `/api/find?q=${encodeURIComponent(task)}&k=${k}`);
    return (await boundedJsonOf(r, this.maxResponseBytes)).packs || [];
  }

  /**
   * Fetch the rendered prompt messages for a skill pack with arguments
   * substituted in. Same output as MCP `prompts/get` - usable directly with
   * any LLM. `args` are passed by promptArg name (see /api/skill-packs.json).
   */
  async getWorkflowPrompt(slug, args = {}) {
    const qs = new URLSearchParams(Object.entries(args).map(([k, v]) => [k, String(v)])).toString();
    const r = await this._discoveryGet(`getWorkflowPrompt("${slug}")`, `/api/skill-packs/${encodeURIComponent(slug)}/prompt${qs ? `?${qs}` : ""}`);
    return boundedJsonOf(r, this.maxResponseBytes);
  }

  /**
   * Live x402 leaderboard - the sellers earning the most USDC (or serving the
   * most calls) on Base in the last ~24h, derived from on-chain USDC
   * transfers. Free; no payment, no wallet, no proof-of-work. Useful when
   * building agents that want to discover the live x402 economy beyond a
   * single service's catalog. Hourly snapshot - safe to call freely.
   *
   * @param {object} [opts]
   * @param {number} [opts.limit=10]                  max rows (1-50)
   * @param {"usd"|"calls"} [opts.sort="usd"]          rank by USDC settled or call count
   * @param {"external"|"all"} [opts.include="external"] hide this service's own wallet (default) or include it
   * @returns {Promise<{window:string, asOf:string, sort:string, include:string, totalSellers:number, results:Array<object>, source:string}>}
   */
  async topSellers({ limit = 10, sort = "usd", include = "external" } = {}) {
    const top = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 50);
    const sortParam = sort === "calls" ? "calls" : "usd";
    const includeParam = include === "all" ? "all" : "external";
    const r = await this._discoveryGet("topSellers", `/api/leaderboard?top=${top}&sort=${sortParam}&include=${includeParam}`);
    const snap = await boundedJsonOf(r, this.maxResponseBytes);
    return {
      window: snap.windowLabel || snap.windowServed || "24h",
      asOf: snap.asOf,
      sort: snap.sortServed || sortParam,
      include: snap.include || includeParam,
      totalSellers: snap.totalSellers ?? (snap.leaderboard || []).length,
      results: snap.leaderboard || [],
      ...(snap.warming || snap.scanSkipped ? { warming: true } : {}),
      source: `${this.baseUrl}/api/leaderboard`,
    };
  }

  /**
   * Register a wallet address for Base builder code attribution. Idempotent:
   * the same wallet always returns the same code. No authentication required.
   *
   * @param {string} walletAddress  the caller's wallet address (e.g. "0x...")
   * @param {object} [opts]
   * @param {typeof fetch} [opts.fetchImpl]  plain fetch (defaults to global fetch through distrustFetch)
   * @returns {Promise<{builderCode:string, walletAddress:string}>}
   */
  /** The wallet hint and its proof for one request to `tool` on this host ({} when it cannot sign). */
  async _walletProofHeaders(tool) {
    try {
      const time = String(Math.floor(Date.now() / 1000));
      const host = new URL(this.baseUrl).hostname;
      const route = `${String(tool.method || "POST").toUpperCase()} ${tool.path}`;
      const signature = await this.walletSigner.signMessage({ message: walletProofMessage({ host, route, wallet: this.walletAddress, time }) });
      if (!/^0x[0-9a-fA-F]{130}$/.test(String(signature))) return {};
      return { [WALLET_HINT_HEADER]: this.walletAddress, [WALLET_PROOF_HEADER]: `${time}.${signature}` };
    } catch { return {}; }
  }

  static async registerBuilderCode(walletAddress, { fetchImpl = distrustFetch() } = {}) {
    if (!walletAddress || typeof walletAddress !== "string") throw new Error("walletAddress is required");
    const r = await fetchImpl("https://api.base.dev/v1/agents/builder-codes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ walletAddress }),
    });
    if (!r.ok) throw new Error(`builder code registration failed: HTTP ${r.status}`);
    return boundedJsonOf(r, this.maxResponseBytes);
  }

  /** Solve a proof-of-work challenge object (from a 402 body) into an
   *  X-Pow-Solution value, on the calling thread. A difficulty above
   *  MAX_POW_DIFFICULTY is refused (see ./pow-solver.js). call() uses
   *  solvePowAsync, which keeps the event loop free. */
  static solvePow(pow) {
    checkPowChallenge(pow, { needToken: true });
    return `${pow.token}:${solvePowSync(pow)}`;
  }

  /** The same as solvePow, solved on a worker thread. */
  static async solvePowAsync(pow) {
    checkPowChallenge(pow, { needToken: true });
    return `${pow.token}:${await solvePowAsync(pow)}`;
  }

  /**
   * Call a tool by slug; pays automatically (PoW for free tools, x402 for
   * wallet-only) and returns the parsed JSON result; an answer that is not
   * JSON (an image, audio, a zip, a CSV) comes back as a BinaryAnswer
   * ({ binary: true, contentType, bytes, size, headers, text? }).
   *
   * `maxUsd` allows this one call to pay up to that amount: it replaces the
   * per-call cap for the call (a dailyLimitUsd or maxPerHostUsd you set
   * still holds).
   * `timeoutMs` replaces the client's per-request timeout for the call.
   */
  async call(slug, params = {}, options = {}) {
    if (typeof slug !== "string") throw new TypeError(`call takes the tool's slug as a string (got ${slug === null ? "null" : typeof slug})`);
    // Every failure leaves as a member of the Agent402Error family (a wrong
    // argument stays the TypeError it is): see ./errors.js agent402ErrorOf.
    // An error of a call whose payment left is marked paid: "unknown" before
    // it gets here (markOutcomeUnknown); one that could not be marked (frozen)
    // is never said to be unpaid.
    const own = {}; // set by a call whose key is remembered while its answer is out (_noteAnswer)
    try {
      const out = await this._call(slug, params, options, own);
      this._noteAnswer(own, false);
      return out;
    } catch (e) {
      const err = agent402ErrorOf(e, { slug, unpaid: !Object.isFrozen(e) });
      this._noteAnswer(own, err?.paid === "unknown" || own.unread === true || this._openPayments.has(`${own.idem}\n${own.cacheKey}`));
      throw err;
    } finally {
      own.finished?.();
    }
  }

  async _call(slug, params = {}, { idempotencyKey, cache = true, maxResponseBytes, outputValidator, respondAsync, asyncTimeoutMs, onProgress, maxUsd, timeoutMs } = {}, state = {}) {
    // The contract for this one call: a per-call validator replaces the
    // client's; null or absent keeps the client's. Refused before any work.
    const validator = outputValidator == null ? this.outputValidator : normalizeOutputValidator(outputValidator, "call");
    // The caps this call is held to (a malformed maxUsd is refused here,
    // before anything is read or sent).
    const limits = this._limitsFor(maxUsd);
    // This call's per-request timeout: absent keeps the client's, null is none.
    const requestTimeoutMs = timeoutMs === undefined ? this.timeoutMs
      : timeoutMs === null ? null : (numOrNull(timeoutMs) || this.timeoutMs);
    // Job polls for this call run under the same timeout. A signal is always
    // attached, so the client-wide one never replaces this call's choice.
    const pollFetch = async (url, init = {}) => {
      const i = { ...init };
      if (!i.signal) i.signal = requestTimeoutMs != null ? AbortSignal.timeout(requestTimeoutMs) : new AbortController().signal;
      try { return await this.f(url, i); } catch (e) { throw asTimeoutError(e, requestTimeoutMs, slug); }
    };
    const cat = await this._loadCatalog();
    const tool = cat.get(slug);
    if (!tool) throw new UnknownToolError(slug);

    // A key of the caller's own names one purchase: another key is another
    // answer, in the cache as on the server.
    const cacheKey = resultCacheKey(slug, params, validator, idempotencyKey);
    // Only an explicit truthy `cache` (or the option left out) reads and fills
    // the result cache; false or null, here or on the client, asks for a fresh
    // purchase.
    const caching = Boolean(cache) && this._cache !== null;
    // The same call already under way: its answer is this one's too. If it
    // fails, the next one waiting makes the call itself.
    while (caching && !this._cache.has(cacheKey) && this._inflight.has(cacheKey)) await this._inflight.get(cacheKey);
    if (caching && !this._cache.has(cacheKey)) {
      this._inflight.set(cacheKey, new Promise((done) => { state.finished = () => { this._inflight.delete(cacheKey); done(); }; }));
    }
    if (this._cache && caching && this._cache.has(cacheKey)) {
      const hit = this._cache.get(cacheKey);
      // A cached object is handed out by reference and may have been changed
      // since, so the contract is checked again on every hit.
      try {
        return await this._assertOutput(slug, hit, validator, { paid: false, cacheHit: true });
      } catch (e) {
        this._cache.delete(cacheKey);
        throw e;
      }
    }

    // Default key = stable per (client instance, slug, params, validator) while
    // caching is on: the SDK already treats that tuple as one operation (a
    // second identical call is served from cache without payment), so the
    // idempotency key agrees with the cache key instead of contradicting it.
    // With { cache: false } (or null) the caller has said identical calls are distinct
    // purchases, so the key is fresh per invocation, as before. An explicit
    // idempotencyKey always wins. With the cache off, an identical call that
    // may have been paid for and whose answer never came is still owed that
    // answer: the next one takes its key and collects it first.
    const unanswered = idempotencyKey ? null : caching ? this._unanswered.peek(cacheKey) : this._unanswered.take(cacheKey);
    if (unanswered) state.until = unanswered.until;
    const idem = idempotencyKey || unanswered?.idem || (caching
      ? `a402v2-${createHash("sha256").update(`${this._idemSalt}:${cacheKey}`).digest("hex").slice(0, 24)}`
      : `a402v2-${createHash("sha256").update(`${cacheKey}:${Date.now()}:${Math.random()}`).digest("hex").slice(0, 24)}`);
    if (!idempotencyKey) Object.assign(state, { cacheKey, idem });
    const send = async (extraHeaders = {}, useFetch = this.f, { paid = false } = {}) => {
      // UA set here too (not only in the this.f wrapper) so the x402 payFetch
      // path - the one that settles real payments - always carries it.
      const headers = { "User-Agent": this.userAgent, "Idempotency-Key": idem, ...extraHeaders };
      // The wallet hint and a fresh proof ride every request of a call that
      // can only be paid for (a wallet-only tool's first request, and the paid
      // send, whose signed retry resends them). A signer that cannot sign
      // sends neither.
      if (this.walletSigner && (paid || tool.computePayable === false)) Object.assign(headers, await this._walletProofHeaders(tool));
      if (this.networkHint && (paid || tool.computePayable === false)) headers[NETWORK_HINT_HEADER] = this.networkHint;
      const { url, init: request } = requestOf(this.baseUrl, tool, params);
      // callWithReceipt keeps what was sent, as the receipt's request digest
      // reads it: the body as the server parses it.
      const kept = this._receiptCtx.getStore();
      if (kept && !kept.request) {
        const at = url.indexOf("/", url.indexOf("://") + 3);
        kept.request = { method: request.method, path: at >= 0 ? url.slice(at) : "/", ...(typeof request.body === "string" ? { body: JSON.parse(request.body) } : {}) };
      }
      if (request.headers) Object.assign(headers, request.headers);
      // A request that can carry a payment never follows a redirect: followed,
      // it would answer a 402 from another origin with a signature to that
      // origin's payee, or forward a signature already made to another host,
      // and deliver that host's answer as this route's. The redirect is
      // refused with where it pointed, so an alias baseUrl is easy to fix.
      const init = { ...request, headers, ...(paid ? { redirect: "manual" } : {}) };
      // Each send gets its own timer, so one send's wait never shortens the next.
      init.signal = requestTimeoutMs != null ? AbortSignal.timeout(requestTimeoutMs) : new AbortController().signal;
      let r;
      try { r = await useFetch(url, init); } catch (e) { throw asTimeoutError(e, requestTimeoutMs, slug); }
      if (paid && (r?.type === "opaqueredirect" || (r?.status >= 300 && r?.status < 400))) throw new PaymentRedirectError(slug, url, r);
      // An answer has arrived once its last byte has: one cut off on the way
      // is a request that got no answer, whatever its status line said.
      const resent = wasResent(r);
      try { r = await wholeAnswer(r, { cap: maxResponseBytes === undefined ? this.maxResponseBytes : numOrNull(maxResponseBytes) }); } catch (e) { throw asTimeoutError(noteHost(e, url), requestTimeoutMs, slug); }
      state.resent = resent;
      return r;
    };
    const paidSend = (extraHeaders = {}, useFetch = this.f) => send(extraHeaders, useFetch, { paid: true });
    // A slow route runs as a job: the paid call carries Prefer: respond-async,
    // answers 202 with a job link, and the answer is collected from it (free)
    // when ready. Payment still settles only on the delivered answer.
    const asyncHeaders = shouldRequestAsync(tool.async, respondAsync ?? this.respondAsync) ? { Prefer: "respond-async" } : {};
    const collect = async (r) => {
      try {
        const done = await awaitJob(r, {
          baseUrl: this.baseUrl, fetchImpl: pollFetch, slug, sleep: this._sleep,
          timeoutMs: numOrNull(asyncTimeoutMs) ?? this.asyncTimeoutMs,
          onProgress: typeof onProgress === "function" ? onProgress : this.onProgress,
        });
        this._openJobs.delete(cacheKey);
        return done;
      } catch (e) {
        if (cache && e instanceof AsyncJobPendingError && e.jobUrl && !e.gone) this._openJobs.set(cacheKey, e.jobUrl);
        else this._openJobs.delete(cacheKey);
        throw e;
      }
    };
    // The same call made while its paid run is still going: that run is
    // collected (free). Its price is already counted against the caps.
    const openJob = cache ? this._openJobs.get(cacheKey) : null;
    if (openJob) {
      const r = await collect(new Response(JSON.stringify({ statusUrl: openJob, pollIntervalSeconds: 1 }), { status: 202, headers: { "content-type": "application/json" } }));
      if (!r.ok) throw await this._failure(slug, r);
      return this._deliverResponse(slug, r, cacheKey, caching, validator, { maxResponseBytes, paid: true });
    }

    // Wallet-only tool → settle in USDC via the provided x402 fetch.
    if (!tool.computePayable) {
      const openKey = `${idem}\n${cacheKey}`;
      // The ten minutes are counted from before the first send, never from the failure.
      const goodUntil = (state.until ??= Date.now() + SAME_PAYMENT_WINDOW_MS);
      const deliver = (r) => this._deliverResponse(slug, r, cacheKey, caching, validator, { maxResponseBytes, paid: true });
      // The same call, whose payment was sent and whose answer never came:
      // that payment is sent again before anything new is signed.
      if (this._openPayments.get(openKey)?.header) {
        const again = await this._resendOpenPayment(openKey, { slug, paidSend, asyncHeaders, collect, deliver });
        if (again) return again.body;
      }
      // The Circle Gateway batched accept, when this client signs for it and
      // the 402 offers one; otherwise the paths below, as without the option.
      if (this.gateway) {
        const paid = await this._gatewayCall(slug, tool, { params, paidSend, asyncHeaders, collect, openKey, deliver, limits, goodUntil });
        if (paid !== NO_GATEWAY_ACCEPT) return paid;
        if (!this.payFetch && !this.x402Client && !this.mppClient && !this.creditsKey) {
          throw new PaymentRefusedError(`call "${slug}" failed: HTTP 402 - the seller offers no Circle Gateway batched accept${this.gateway.networks ? ` on ${this.gateway.networks.join(", ")}` : ""} for this route, so the gateway signer cannot pay it; construct with { fetch: payFetch } to pay a plain accept`, { status: 402, slug, paid: false, reason: "no-gateway-accept" });
        }
      }
      if (this.payFetch || this.x402Client || this.mppClient) {
        // Spending policy: refuse to pay BEFORE signing if the price breaks a
        // configured ceiling (per-call / rolling-24h / per-host).
        const host = hostOf(this.baseUrl);
        const listUsd = parseUsd(tool.price);
        // The catalog price is the ROUTE's list price, and it is not the amount
        // the wallet will be asked to sign: a seller may quote per request from
        // the body (a token-metered route, or a chat route priced by the model
        // named in it), and a hostile one could understate the catalog outright.
        // When a cap is set, preflight the 402 and check the cap against the
        // amount THIS request is quoted. A non-402 answer (FREE_MODE) falls
        // back to the advertised price.
        // Under a cap (or with no payment fetch at all) this client pays
        // itself, through the x402Client and the mppClient it was given, over
        // its own fetch: the payment fetch is never handed a capped call, so
        // an x402 + MPP fetch cannot pay an MPP challenge outside the caps.
        const capped = this._spendCapsConfigured(limits);
        const own = (this.x402Client || this.mppClient) && (capped || !this.payFetch);
        const guarded = own || this._guarded;
        if (!own && capped) {
          // No x402Client: nothing here sees what the payment fetch signs. Its
          // own request draws its own 402 (any amount, x402 or MPP), and an MPP
          // push payment is broadcast before any header leaves, so no read of
          // a 402 or of the wire can hold a cap to it. The request goes out
          // once over the plain fetch: an answer is delivered unpaid, and a
          // 402 is refused before the payment fetch is ever called.
          warnAdvisoryCaps();
          const r0 = await collect(await paidSend(asyncHeaders));
          if (r0?.status === 402) throw noClientRefusal(slug, limits, clientsNeeded(r0, await challengeAccepts(r0).catch(() => null)));
          if (!r0.ok) throw await this._failure(slug, r0);
          return this._deliverResponse(slug, r0, cacheKey, caching, validator, { maxResponseBytes, paid: false });
        }
        const usd = await this._quotedUsd(paidSend, listUsd, { slug, params, mode: guarded ? "guarded" : "wallet", limits, mpp: own && !!this.mppClient });
        // Reserve the amount synchronously (before the await) so concurrent calls
        // can't each observe the pre-commit total and collectively blow a rolling
        // cap. With the signing guard on, the reservation is replaced by the
        // amount actually signed, and each payload the guard let through is
        // recorded as sent (ctx.sent). Without it the payment fetch is opaque:
        // any request it made may have carried a signature.
        const reservation = this._spendReserve(host, usd, slug, listUsd, { always: guarded, limits });
        const ctx = { slug, params, reservation, limits, signedUsd: null, refusal: null, sent: [], lastPayload: null };
        const sentPayment = () => !guarded || ctx.sent.length > 0;
        let settled = false, sentAgain = false, gone = false;
        try {
          let answered;
          try {
            answered = await this._signCtx.run(ctx, () => paidSend(asyncHeaders, own ? this._ownPayFetch(slug, limits) : this.payFetch));
          } catch (e) {
            // With the signing guard the client knows the payment it signed,
            // so a paid request whose connection failed before any answer is
            // resent ONCE with that same signed header over the client's own
            // fetch: one authorization settles at most once, and the server
            // answers a re-sent signed payment from its first answer. A retry
            // through the payment fetch would sign a fresh authorization.
            const header = guarded && this.retryResets && isConnectionReset(e) ? ctx.mppHeader || paymentHeaderOf(ctx.lastPayload) : null;
            if (!header) throw e;
            sentAgain = true;
            answered = await paidSend({ ...asyncHeaders, ...header });
          }
          sentAgain ||= state.resent;
          let r = await collect(answered);
          if (!r.ok) {
            // A payment the seller settled BEFORE the call ran, whose run then
            // failed: the body says charged: true and retry: "same-payment".
            // The same signed payment is sent ONCE more (the seller runs it at
            // no further charge); its amount counts once, as settled spend,
            // whether or not that resend is served.
            let charged = await settledFirstFailureOf(r, this.maxResponseBytes);
            if (charged) {
              const header = guarded ? paymentHeaderOf(ctx.lastPayload) : null;
              let resent = false;
              if (header) {
                resent = sentAgain = true;
                r = await collect(await paidSend({ ...asyncHeaders, ...header }));
                if (!r.ok) charged = (await settledFirstFailureOf(r, this.maxResponseBytes)) || charged;
              }
              this._spendHold(reservation, null, { settleLast: true });
              settled = true;
              if (!r.ok) throw chargedFailure(slug, r, charged, await this._failureDetail(slug, r), { resent });
              return await deliver(r);
            }
            const e = await this._failure(slug, r);
            // This payment bought the first copy, whose answer is gone.
            if (sentAgain && answerGone(e)) { this._spendHold(reservation, null, { settleLast: true }); settled = gone = true; e.paid = e.charged = true; }
            throw e;
          }
          // A call the built-in host served under its first-call allowance
          // was verified and not settled, so it is no settled spend; the
          // authorization that left the process stays held against the caps
          // until it can no longer settle. From any other host the header is
          // the seller's own word and the call is a paid one.
          if (!sentPayment()) this._spendRelease(reservation);
          // The server answered this key from an earlier run and did not take
          // the payment sent with it: held until it expires unused.
          else if (!sentAgain && this._replayedUnpaid(r)) this._spendHold(reservation, guarded ? ctx.sent : null, { ownHost: true });
          else if (firstCallGrantOf(r, this.baseUrl)) { this._spendHold(reservation, guarded ? ctx.sent : null, { ownHost: true }); this._freeCalls++; }
          else this._spendHold(reservation, guarded ? ctx.sent : null, { settleLast: true });
          settled = true;
          return await deliver(r);
        } catch (e) {
          // Once a 2xx answer has been accepted the money has moved: a body
          // refused after that (oversized, unparseable, or failing the buyer's
          // validator) is a failed delivery and its spend stays counted. Any
          // other failure after a payment header went out leaves an
          // authorization the seller may still redeem, so its amount is held.
          // Only a call that sent no payment gives its reservation back.
          const header = guarded && !ctx.mppSent && ctx.sent.length ? paymentHeaderOf(ctx.lastPayload) : null;
          // The server says this call was not charged, and this payment was
          // sent once: it is let go. A payment sent before may have been taken
          // by its first copy, so there the amount stays held.
          if (!settled && header && !sentAgain && ctx.sent.length === 1 && this._saidNotCharged(e)) {
            this._spendRelease(reservation);
            try { e.charged = false; } catch { /* a frozen error keeps what it says */ }
            throw e;
          }
          // Its outcome is not known, or its answer was lost on the way: kept,
          // so the same call sends this payment again and not another one.
          // An answer that came whole and could not be read keeps it too.
          let until = null;
          const keep = header || (guarded && ctx.mppHeader) || null;
          if (keep && !gone && (settled ? unreadAnswer(e) : answerMayExist(e, { settled, trusted: isTrustedOrigin(this.baseUrl) }))) { until = this._keepOpenPayment(openKey, { header: keep, slug, until: goodUntil, entry: ctx.sent.length === 1 ? reservation : null }); state.unread = settled; }
          if (!settled) {
            // A payment the built-in host refused for the wallet's balance was
            // checked and never settled: nothing was paid, so nothing is held.
            if (sentPayment() && !this._refusedUnfunded(e, ctx)) markOutcomeUnknown(e, slug, this._spendHold(reservation, guarded ? ctx.sent : null, { ownHost: this._unsettledAnswer(e) }), { seen: guarded, until: until ?? (!guarded && answerMayExist(e, { settled, trusted: isTrustedOrigin(this.baseUrl) }) ? goodUntil : null), opaque: !guarded && until == null });
            else this._spendRelease(reservation);
          }
          // A refusal recorded while signing explains a payment that did not
          // go through. Once the answer was accepted (settled), the error is
          // the delivery's own (an oversized or invalid body, or the buyer
          // validator's verdict) and is thrown as it is.
          if (ctx.missing && !settled && !ctx.sent.length) throw missingInputError(slug, ctx.missing);
          if (ctx.refusal && !settled) {
            const d = ctx.refusal;
            throw new SpendingLimitError(d.reason === "unknown-asset"
              ? `refusing to pay for "${slug}" - no payment option it asked to sign is in a known asset, so none can be priced`
              : d.reason === "mpp-client-required"
              ? `refusing to pay for "${slug}" - ${d.detail}; pass { mppClient } (an mppx client) so it is paid under the caps, or turn the caps off (maxPerCallUsd: "off")`
              : d.reason === "signed-amount" || d.reason === "signed-validity"
              ? `refusing to pay for "${slug}" - ${d.detail}, so the payment was not sent`
              : d.reason === "validity"
              ? `refusing to pay for "${slug}" - ${d.detail}, so nothing was signed`
              : `refusing to pay $${d.priceUsd} for "${slug}" - the payment it asked to sign is over ${d.limit || "the cap"} ($${d.allowanceUsd} left to sign)`,
            { limit: d.limit || "signing", slug, priceUsd: d.priceUsd, cap: d.allowanceUsd, atSigning: true, cause: e, ...(e?.paid === "unknown" ? { paid: "unknown", heldUsd: e.heldUsd } : {}) });
          }
          throw e;
        }
      }
      if (this.creditsKey) {
        // A prepaid credits key: the server authorizes against the key's balance
        // before the handler and debits only on a 200 (X-Credits-Balance tells
        // what is left). The same spend caps apply as on the wallet path, and
        // against the same number: a credits gate holds and debits the amount
        // the 402 quotes for THIS body, not the route's list price. The
        // preflight carries no Authorization, so it is an unpaid 402, never a
        // debit.
        const host = hostOf(this.baseUrl);
        const listUsd = parseUsd(tool.price);
        // The same call made again under the same key is one debit, so the
        // amount held for the one whose answer was lost is this one's amount.
        const lost = this._openPayments.get(openKey);
        this._openPayments.delete(openKey);
        const owed = lost && Date.now() < lost.until ? lost.entry : null;
        const reservation = owed?.state === "held" ? owed
          : this._spendReserve(host, await this._quotedUsd(paidSend, listUsd, { slug, mode: "credits", limits }), slug, listUsd, { limits });
        let settled = false, delivered = false, again = Boolean(owed);
        // The gate debits a key only on a final 200, but once the key left
        // this process an answer that never arrived (a dropped connection, a
        // timeout, a redirect), a job still running, or a 5xx that does not
        // say so may stand for a debit, so its amount is held.
        // Only a definite answer (a 4xx, or a 5xx that states nothing was
        // charged: saysNotCharged) gives the reservation back.
        let answered = false;
        try {
          const paidHeaders = { Authorization: `Bearer ${this.creditsKey}`, ...asyncHeaders };
          let sent;
          try { sent = await paidSend(paidHeaders); } catch (e) {
            // Sent once more with the same key: the server answers it from the
            // first run, or runs it now. One debit either way.
            if (!this.retryResets || !isConnectionReset(e)) throw e;
            again = true;
            sent = await paidSend(paidHeaders);
          }
          again ||= state.resent;
          const r = await collect(sent);
          if (r.status === 402) {
            answered = !again;
            const body = await boundedJsonOf(r, this.maxResponseBytes).catch(() => ({}));
            const { message, page } = creditsRefusal(slug, body, this.baseUrl);
            throw this._fail(slug, r, body, message, { credits: true, ...(page ? { balancePage: page } : {}) });
          }
          if (!r.ok) {
            const e = await this._failure(slug, r.clone());
            // Charged once and its answer gone. When this call sent it before, that charge is this call's.
            const gone = answerGone(e);
            answered = !again && (gone || (r.status < 500 && r.status !== 409) || (await notChargedOf(r, this.maxResponseBytes)));
            if (gone && again) { this._spendSettle(reservation); settled = delivered = true; e.paid = e.charged = true; }
            throw e;
          }
          this._spendSettle(reservation);
          settled = true;
          return await deliver(r);
        } catch (e) {
          if (!settled) {
            if (answered && !(e instanceof AsyncJobPendingError)) this._spendRelease(reservation);
            else {
              const until = answerMayExist(e, { settled, trusted: isTrustedOrigin(this.baseUrl) }) ? this._keepOpenPayment(openKey, { slug, until: owed ? lost.until : goodUntil, entry: reservation }) : null;
              markOutcomeUnknown(e, slug, this._spendHold(reservation), { credits: true, until });
            }
          } else if (!delivered && unreadAnswer(e)) state.unread = true;
          throw e;
        }
      }
      const r = await send(); // no wallet - succeeds only on a FREE_MODE instance
      if (r.ok) return this._deliverResponse(slug, r, cacheKey, caching, validator, { maxResponseBytes, paid: false });
      // The 402 of a wallet-only tool with no way to pay. Any other answer is
      // the server's own (a refused input is its 400, with its message).
      if (r.status === 402) throw new WalletRequiredError(slug, tool.creditsPay !== false ? WalletRequiredError.messageFor(slug, this.baseUrl) : `call "${slug}" needs payment: HTTP 402 - ${WalletRequiredError.WALLET_ONLY_HINT}`, { body: await readJsonQuietly(r, this.maxResponseBytes) });
      throw await this._failure(slug, r);
    }

    // Free (compute-payable) tool: succeeds plainly on a FREE_MODE instance,
    // otherwise pay with a proof-of-work (fetched from /api/pow/challenge - the
    // Agent402 server signals it via the X-Pow-Challenge header, not the 402 body).
    let r = await send();
    // An input the server refuses outright is its answer: no proof-of-work
    // would change it, so none is solved.
    if (REFUSED_INPUT_STATUSES.has(r.status)) throw await this._failure(slug, r);
    if (!r.ok) {
      const chal = await this._powChallenge(slug);
      r = await send({ "X-Pow-Solution": await Agent402.solvePowAsync(chal) });
    }
    if (!r.ok) throw await this._failure(slug, r, " after proof-of-work");
    return this._deliverResponse(slug, r, cacheKey, caching, validator, { maxResponseBytes, paid: false });
  }

  /**
   * Collect a job link (AsyncJobPendingError.jobUrl, or a 202's Location) until
   * it has the answer, and return the parsed answer. The link is free to poll
   * and must be on this client's baseUrl origin.
   */
  async collectJob(jobUrl, { timeoutMs, onProgress, maxResponseBytes } = {}) {
    const start = new Response(JSON.stringify({ statusUrl: String(jobUrl), pollIntervalSeconds: 1 }), { status: 202, headers: { "content-type": "application/json" } });
    const r = await awaitJob(start, {
      baseUrl: this.baseUrl, fetchImpl: this.f, slug: "job", sleep: this._sleep,
      timeoutMs: numOrNull(timeoutMs) ?? this.asyncTimeoutMs,
      onProgress: typeof onProgress === "function" ? onProgress : this.onProgress,
    });
    if (!r.ok) throw await this._failure("job", r);
    return this._readJson(r, { maxBytes: maxResponseBytes, slug: "job", paid: true });
  }

  /**
   * Pay a wallet-only route on the Circle Gateway batched accept its 402
   * offers. Reads the unpaid 402 (one round trip), picks the batched accept
   * (gatewayAcceptOf), holds its amount to the caps BEFORE anything is
   * signed, signs the authorization under the Gateway domain and sends it as
   * the payment header on the plain fetch (never the payment-wrapped one,
   * which would sign the plain accept). Returns NO_GATEWAY_ACCEPT, with
   * nothing reserved or signed, when the answer is not a 402 or offers no
   * batched accept this signer may pay, so the caller falls back. Once the
   * signed header has been sent its amount is held against the caps until a
   * delivered answer settles it, or until the authorization can no longer
   * settle and the rolling window has passed it; only a signer that throws
   * releases the reservation.
   */
  async _gatewayCall(slug, tool, { params, paidSend, asyncHeaders, collect, openKey, deliver, limits = this._spend, goodUntil }) {
    const pre = await paidSend();
    if (pre?.status !== 402) return NO_GATEWAY_ACCEPT;
    const env = await challengeEnvelope(pre);
    const accept = gatewayAcceptOf(acceptsOf(env), this.gateway.networks, this.gateway.verifyingContracts);
    if (!accept) return NO_GATEWAY_ACCEPT;
    const missing = missingInputOf(env, params);
    if (missing.length) throw missingInputError(slug, missing);
    const host = hostOf(this.baseUrl);
    const listUsd = parseUsd(tool.price);
    // The amount the accept asks for, read from the field the challenge's
    // version names and priced from the known-asset table; an accept that
    // version does not price is not paid here. The catalog's figure never
    // lowers what the caps are checked against.
    const acceptedUsd = acceptUsd(accept, Number(env?.x402Version));
    if (acceptedUsd == null) return NO_GATEWAY_ACCEPT;
    const usd = Math.max(listUsd, acceptedUsd);
    const reservation = this._spendReserve(host, usd, slug, listUsd, { limits });
    let header, payload;
    try {
      ({ header, payload } = await signGatewayPayment(accept, { signer: this.gateway.signer, resource: env?.resource, verifyingContracts: this.gateway.verifyingContracts }));
    } catch (e) {
      // Nothing signed: the reservation is the only thing to undo.
      this._spendRelease(reservation);
      throw e;
    }
    // From here the signed authorization leaves this process. It is a bearer
    // claim on the deposit until its validBefore whatever the seller answers
    // (a refusal, a failure, a redirect, a job still running), so its signed
    // amount is held against the caps from the first send.
    const sent = [{ usd: acceptedUsd, until: signedValidUntilMs(payload, { maxSeconds: GATEWAY_MAX_TIMEOUT_SECONDS }) }];
    const heldUsd = this._spendHold(reservation, sent);
    const paidHeaders = { "PAYMENT-SIGNATURE": header, ...asyncHeaders };
    const keep = () => this._keepOpenPayment(openKey, { header: { "PAYMENT-SIGNATURE": header }, slug, until: goodUntil, entry: reservation });
    let r, resent = false;
    try {
      let answered;
      try { answered = await paidSend(paidHeaders); } catch (e) {
        if (!this.retryResets || !isConnectionReset(e)) throw e;
        resent = true;
        answered = await paidSend(paidHeaders); // the same signed payment, once more
      }
      r = await collect(answered);
      let body = null;
      for (let resend = 0; ; resend++) {
        if (r.status !== 402) break;
        body = await readJsonQuietly(r);
        const pending = body && typeof body === "object" && (body.reason === "settlement-pending" || body.retry === "same-payment");
        if (!pending) break;
        // Gateway may yet settle it: the header is handed back so the same
        // payment can be resent later.
        if (resend >= GATEWAY_PENDING_RESENDS) throw new GatewayPendingError(slug, header, body);
        const retryAfterSec = Number(r.headers?.get?.("retry-after")) || Number(body.retryAfterSeconds) || 10;
        await this._sleep(Math.min(Math.max(0, retryAfterSec) * 1000, GATEWAY_PENDING_MAX_WAIT_MS));
        r = await collect(await paidSend(paidHeaders));
      }
      if (r.status === 402) throw this._fail(slug, r, body, gatewayRefusalMessage(slug, body, accept, this.gateway.signer.address));
      if (!r.ok) throw await this._failure(slug, r);
    } catch (e) {
      // The built-in host refused it for the deposit's balance: checked, not
      // settled, so nothing is held.
      if (this._refusedUnfunded(e)) { this._spendRelease(reservation); throw e; }
      if (resent && answerGone(e)) { this._spendSettle(reservation); e.paid = e.charged = true; throw e; }
      if (this._unsettledAnswer(e)) this._spendHold(reservation, sent, { ownHost: true });
      markOutcomeUnknown(e, slug, heldUsd, { until: isNetworkFailure(e) || e instanceof RequestTimeoutError ? keep() : null });
      throw e;
    }
    this._spendSettle(reservation);
    try { return await deliver(r); } catch (e) { if (unreadAnswer(e)) keep(); throw e; }
  }

  /** Check a body against a buyer validator, bounded in time. Resolves to the
   *  body, or throws OutputValidationError. */
  async _assertOutput(slug, body, validator, { paid = false, cacheHit = false } = {}) {
    if (validator == null) return body;
    const limit = Number.isFinite(Number(validator.timeoutMs)) && Number(validator.timeoutMs) > 0
      ? Number(validator.timeoutMs) : DEFAULT_VALIDATOR_TIMEOUT_MS;
    let cause = null;
    try {
      const verdict = await withinMs(() => validator.validate(body), limit, validator.id);
      if (verdict === false) cause = new Error(`buyer validator "${validator.id}" answered false`);
    } catch (e) {
      cause = e === undefined ? new Error(`buyer validator "${validator.id}" threw with no error value`) : e;
    }
    if (cause === null) return body;
    throw new OutputValidationError(
      `output for "${slug}" failed buyer validator "${validator.id}"${paid ? "; this call WAS paid" : ""}`,
      { slug, contractId: validator.id, paid, cacheHit, cause });
  }

  /** Read a delivered answer (bounded), check it against the contract, and
   *  only then admit it to the cache. */
  async _deliverResponse(slug, response, cacheKey, cache, validator, { maxResponseBytes, paid } = {}) {
    const kept = this._receiptCtx.getStore();
    if (kept) {
      // callWithReceipt: the answer's bytes are read once (under the same
      // ceiling) and kept beside the receipt and settlement headers, then
      // parsed from those bytes exactly as a plain call parses the stream.
      let bytes;
      try { bytes = await this._readBytes(response, { maxBytes: maxResponseBytes, slug, paid }); } catch (e) {
        if (paid && e && typeof e === "object" && !e.paid) try { e.paid = true; } catch { /* as below */ }
        throw e;
      }
      const get = (name) => { const v = response?.headers?.get?.(name); return typeof v === "string" && v.trim() ? v.trim() : null; };
      kept.delivered = { bytes, receipt: get(RECEIPT_HEADER), paymentResponse: decodedSettlement(get("payment-response") || get("x-payment-response")), paymentReceipt: get("payment-receipt") };
      const text = () => Buffer.from(bytes).toString("utf8");
      response = { headers: response.headers, status: response.status, ok: response.ok, body: null, text: async () => text(), json: async () => JSON.parse(text()), arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
    }
    let body;
    try { body = await this._readAnswer(response, { maxBytes: maxResponseBytes, slug, paid }); } catch (e) {
      // The answer of a paid call: whatever is wrong with it, it was paid for.
      if (paid && e && typeof e === "object" && !e.paid) try { e.paid = true; if (e instanceof SyntaxError) e.message = `call "${slug}" was paid and its answer is not readable JSON: ${e.message}`; } catch { /* a frozen error keeps what it says */ }
      throw e;
    }
    await this._assertOutput(slug, body, validator, { paid, cacheHit: false });
    return this._store(cacheKey, body, cache);
  }

  async _powChallenge(slug) {
    const r = await this._discoveryGet(`proof-of-work challenge for "${slug}"`, `/api/pow/challenge?slug=${encodeURIComponent(slug)}`);
    return boundedJsonOf(r, this.maxResponseBytes);
  }

  _store(key, val, cache) { if (this._cache && cache) this._cache.set(key, val); return val; }
  /** Forget every kept answer: the next identical call is a new purchase, under a new key.
   *  An answer paid for that never arrived is still owed, and comes first. */
  clearCache() { this._cache?.clear(); this._idemSalt = randomBytes(12).toString("hex"); }

  /** The price THIS request will be asked to pay, read from its own 402.
   *
   *  A cap enforced against the catalog price is not a cap: the seller decides
   *  the amount in the challenge, and a route may quote per request from the
   *  body. Only preflights when a ceiling is configured (it costs a round trip,
   *  and with no cap the number changes nothing). The preflight send carries no
   *  payment header and no credits key, so it can only ever draw a 402.
   *
   *  Each accept is priced from the table of known assets (./known-assets.js),
   *  never from a decimals value the seller sends. `mode` says who signs:
   *  "guarded" (the signing guard holds every signature to the caps, so the
   *  cheapest known accept is what can be paid, and unknown ones are dropped
   *  there) or "credits" (nothing is signed: the credits gate debits the
   *  route's own quote, and no accept is below it, since a chain premium or
   *  price floor only raises an accept, so the cheapest known accept counts).
   *  A capped call with a payment fetch and no x402Client never reaches here:
   *  it is refused on its 402 (see call()).
   *  @returns {Promise<number>} the quoted amount, or `listUsd` when there is no readable 402 */
  async _quotedUsd(send, listUsd, { slug = "", params = null, mode = "guarded", limits = this._spend, mpp = false } = {}) {
    if (!this._spendCapsConfigured(limits)) return listUsd;
    let q = null;
    try {
      const pre = await send();
      if (pre?.status !== 402) return listUsd;
      const env = await challengeEnvelope(pre);
      // A wallet signs for the input it sends: one with a required field left
      // out is refused here. A credits key is debited on a delivered answer
      // only, so the server's own answer is the one it gets.
      const missing = mode === "credits" ? [] : missingInputOf(env, params);
      if (missing.length) throw missingInputError(slug, missing);
      q = quoteOf(acceptsOf(env));
    } catch (e) {
      // A redirect is refused here, before anything is reserved or signed.
      if (e instanceof PaymentRedirectError || e instanceof SpendingLimitError || e instanceof BadInputError) throw e;
      return listUsd; /* no readable 402: the advertised price */
    }
    if (!q) return listUsd;
    // An option in an asset this client cannot price: the guard drops it
    // before signing, so beside a priced option it is skipped there; a credits
    // gate signs nothing, so it is ignored. An offer with nothing priceable is
    // refused under a cap when the guard signs.
    if (q.max == null) {
      // With an mppClient the MPP offer beside it is priced when it is signed.
      if (mode === "credits" || mpp) return listUsd;
      throw new SpendingLimitError(`refusing to pay for "${slug}" - no payment option it offers is in an asset this client can price, and a capped wallet signs only what it can price`,
        { limit: "knownAsset", slug, priceUsd: null, unknownOptions: q.unknown });
    }
    const quoted = q.min;
    // Larger of the two: an understated catalog must not lower the ceiling
    // the cap is checked against.
    return Math.max(listUsd, quoted);
  }

  /** The caps one call is held to: this client's, or, for a call the caller
   *  allowed by name (`maxUsd`), that amount as the per-call cap (the daily,
   *  per-host and total caps the caller set still hold). */
  _limitsFor(maxUsd) {
    const s = this._spend;
    const allow = maxUsd == null ? null : numOrNull(maxUsd);
    if (maxUsd != null && allow == null) throw new TypeError("maxUsd must be a non-negative number of USD");
    if (allow == null) return s;
    return { maxPerCall: allow, daily: s.daily, perHost: s.perHost, total: s.total, allowed: true };
  }

  /** Throw SpendingLimitError if paying `usd` to `host` now would break a cap.
   *  Prunes the rolling 24h window first; a null cap is unlimited.
   *  `listUsd` (when it differs) is the catalog price, named in the refusal so
   *  a caller can see the quote is not the number they budgeted from. */
  _spendCheck(host, usd, slug, listUsd = null, limits = this._spend) {
    const now = Date.now();
    this._spend.log = this._spend.log.filter((e) => {
      if (countsAt(e, now)) return true;
      // A hold to an outside seller whose charge was never confirmed may still
      // have been charged: it keeps counting toward maxTotalUsd for life. Only
      // a hold on this client's own host (unredeemed past its expiry) is dropped.
      if (e.state === "settled" || (e.state === "held" && !e.ownHost)) this._spend.past += e.usd;
      return false;
    });
    const s = { ...limits, log: this._spend.log };
    if (!this._spendCapsConfigured(s)) return;
    const quotedNote = listUsd != null && listUsd !== usd
      ? ` (this request is quoted $${usd}; the catalog lists $${listUsd})` : "";
    if (s.maxPerCall != null && usd > s.maxPerCall) {
      const name = limits.allowed ? "maxUsd" : "maxPerCallUsd";
      const raise = limits.allowed ? "" : `; pass { maxUsd } for this call, or raise maxPerCallUsd (0 or "off" turns it off)`;
      throw new SpendingLimitError(
        `refusing to pay $${usd} for "${slug}" - exceeds ${name} $${s.maxPerCall}${quotedNote}${raise}`,
        { limit: "maxPerCallUsd", slug, priceUsd: usd, cap: s.maxPerCall, ...(listUsd != null ? { listPriceUsd: listUsd } : {}) });
    }
    // Held payments count: each is a signed authorization that was sent and
    // may still be redeemed. The refusal says how much of the total they are.
    const heldOf = (entries) => entries.filter((e) => e.state === "held").reduce((a, e) => a + e.usd, 0);
    const heldNote = (held) => held > 0 ? ` (including $${Number(held.toFixed(6))} held for sent payments whose outcome is unknown)` : "";
    if (s.daily != null) {
      const spent = s.log.reduce((a, e) => a + e.usd, 0);
      if (spent + usd > s.daily) {
        const held = heldOf(s.log);
        throw new SpendingLimitError(
          `refusing to pay $${usd} for "${slug}" - would bring 24h spend to $${(spent + usd).toFixed(6)}${heldNote(held)}, over dailyLimitUsd $${s.daily}`,
          { limit: "dailyLimitUsd", slug, priceUsd: usd, spent, heldUsd: Number(held.toFixed(6)), cap: s.daily });
      }
    }
    if (s.perHost != null) {
      const onHost = s.log.filter((e) => e.host === host);
      const spentHost = onHost.reduce((a, e) => a + e.usd, 0);
      if (spentHost + usd > s.perHost) {
        const held = heldOf(onHost);
        throw new SpendingLimitError(
          `refusing to pay $${usd} for "${slug}" - would bring 24h spend to ${host} to $${(spentHost + usd).toFixed(6)}${heldNote(held)}, over maxPerHostUsd $${s.perHost}`,
          { limit: "maxPerHostUsd", slug, host, priceUsd: usd, spent: spentHost, heldUsd: Number(held.toFixed(6)), cap: s.perHost });
      }
    }
    if (s.total != null) {
      const spent = this._totalUsd();
      if (usdOf(spent + usd) > s.total) {
        const held = heldOf(s.log);
        throw new SpendingLimitError(
          `refusing to pay $${usd} for "${slug}" - would bring this client's total to $${usdOf(spent + usd)}${heldNote(held)}, over maxTotalUsd $${s.total}`,
          { limit: "maxTotalUsd", slug, priceUsd: usd, spent, heldUsd: usdOf(held), cap: s.total });
      }
    }
  }

  /** The message for a failed call CARRIES THE SELLER'S OWN DETAIL. Agent402's
   *  4xx bodies are self-explaining ({error, tool, expected}); a message that
   *  said only "HTTP 400" threw that away, and an agent reading it could not
   *  correct its input (elizaOS registry review, 2026-09-14). WHOLE: 0.8.4
   *  cut the detail at 2,000 characters and 0.8.5 said so when it cut, and
   *  the same review measured a 2,517-character seller error reaching the
   *  model without its end (2026-09-16). The body is already bounded before
   *  it is parsed (maxResponseBytes, 96 MB default), so a second cut here
   *  protected nothing and lost the part of the message an agent needs to
   *  act on. A body that is not JSON contributes nothing but its status. */
  /** A refusal a caller can branch on: `status` (the HTTP status), `slug` and
   *  `paid` ride on the Error, so a 402 is not something to regex out of the
   *  message. `paid: false` here; a failure after a payment header was sent
   *  is re-marked `paid: "unknown"` (markOutcomeUnknown) by the paid path. */
  _fail(slug, r, body, message, { said = null, ...fields } = {}) {
    const b = body && typeof body === "object" ? body : null;
    const Class = errorClassFor(r?.status, b, said);
    return new Class(message, { status: r?.status, slug, paid: false, body: b, retryAfterSeconds: retryAfterOf(r), ...fields });
  }

  /** The error for a failed answer, read once: the server's own words in the
   *  message, its parsed body on `body`. */
  async _failure(slug, r, when = "") {
    const out = { body: null };
    const message = await this._failureDetail(slug, r, when, out);
    return this._fail(slug, r, out.body, message, { said: out.said });
  }

  /** True when a sent payment was refused by the built-in host because the
   *  paying wallet cannot cover it (HTTP 402, reason "insufficient-funds" or
   *  "no-token-account"): the payment was checked, not settled, and the host
   *  says the attempt moved no money. An MPP payment, which may already be on
   *  chain, and any other seller's word are not read this way. */
  _refusedUnfunded(e, ctx) {
    return isDefaultOrigin(this.baseUrl) && e instanceof InsufficientFundsError && FUNDING_REASONS.includes(e.body?.reason) && e.status === 402 && e.paid === false && !ctx?.mppSent;
  }

  /** True when a trusted host's error answer says this call was not charged. */
  _saidNotCharged(e) {
    return isTrustedOrigin(this.baseUrl) && e instanceof Error && e.paid === false && Number.isInteger(e.status) && e.status >= 400 && e.body?.charged === false;
  }

  /** True when a trusted host answered from an earlier run of this key and
   *  names no settlement: the payment sent with the request was not taken. */
  _replayedUnpaid(r) {
    if (!isTrustedOrigin(this.baseUrl) || !r?.ok || typeof r?.headers?.get !== "function") return false;
    return String(r.headers.get("x-idempotent-replay") || "").toLowerCase() === "true" && !r.headers.get("payment-response") && !r.headers.get("x-payment-response");
  }

  // On a client whose cache is off each call has a key of its own, and on one
  // whose cache was cleared the next call has a new one. The key of each call
  // that may have been paid for and got no answer is remembered, so the same call
  // made again asks for that answer before it buys another. With the cache off
  // one owed answer is taken by one repeat; a repeat beside it takes the next,
  // or is a purchase of its own.
  _noteAnswer({ cacheKey, idem, until }, lost) {
    if (!idem) return;
    if (lost) this._unanswered.keep(cacheKey, { idem, until: until ?? Date.now() + SAME_PAYMENT_WINDOW_MS });
    else this._unanswered.end(cacheKey, idem);
  }
  _keepOpenPayment(key, p) {
    this._openPayments.delete(key);
    this._openPayments.set(key, { ...p });
    while (this._openPayments.size > OPEN_PAYMENTS_MAX) this._openPayments.delete(this._openPayments.keys().next().value);
    return this._openPayments.get(key).until;
  }

  /** Send the payment kept for this same call again (_keepOpenPayment). The
   *  delivered answer as { body }, or null when nothing is kept or that payment can no
   *  longer pay (then a new one may be signed). Throws while its outcome is
   *  still not known, and when it was taken and its answer is gone: this call
   *  never signs a second payment beside one that may have been taken. */
  async _resendOpenPayment(key, { slug, paidSend, asyncHeaders, collect, deliver }) {
    const open = this._openPayments.get(key);
    if (!open) return null;
    if (Date.now() >= open.until) { this._openPayments.delete(key); return null; }
    let r;
    try {
      r = await collect(await paidSend({ ...asyncHeaders, ...open.header }));
      if (r.ok) {
        this._spendSettle(open.entry);
        // Kept until the answer has been read.
        try { return { body: await deliver(r) }; } finally { this._openPayments.delete(key); }
      }
      const e = await this._failure(slug, r);
      const said = e.body && typeof e.body === "object" ? e.body : {};
      // Taken before the run, which failed: owed back, and this payment still
      // runs the call at no further charge.
      if (said.charged === true && said.reason !== "consumed") { this._spendSettle(open.entry); e.paid = true; e.charged = true; throw e; }
      if (e.status === 409 && said.reason === "consumed") {
        this._spendSettle(open.entry);
        this._openPayments.delete(key);
        e.paid = true;
        if (answerGone(e)) e.charged = true;
        else e.message = `${e.message.replace(/\.$/, "")}. This call was paid for by an earlier request whose answer did not arrive and can no longer be fetched; calling again pays again.`;
        throw e;
      }
      // Refused as a payment, with nothing pending: it buys nothing now.
      if (e.status === 402 && said.retry !== "same-payment" && !/^settlement-(?:unconfirmed|pending)$/.test(String(said.reason || ""))) { this._openPayments.delete(key); return null; }
      // Refused for the request itself: nothing is kept for it.
      if (e.status >= 400 && e.status < 500 && e.status !== 402 && e.status !== 409) this._openPayments.delete(key);
      throw e;
    } catch (e) {
      if (e?.paid !== true) markOutcomeUnknown(e, slug, open.entry?.state === "held" ? open.entry.usd : 0, { until: this._openPayments.has(key) ? open.until : null });
      throw e;
    }
  }

  /** The message for a failed answer; with \`out\`, its parsed body is left on \`out.body\`. */
  async _failureDetail(slug, r, when = "", out = null) {
    let detail = "";
    let body = null;
    try {
      body = await boundedJsonOf(r, this.maxResponseBytes);
      // A refused payment that says what went wrong carries that sentence in
      // `detail` (an RFC 9457 problem) or `hint` (an x402 refusal), with no
      // `error`; a seller's plain error keeps its place first.
      const msg = answerGoneWords(body) ?? body?.error ?? body?.message ?? body?.detail ?? body?.hint;
      if (msg != null) detail = ` - ${typeof msg === "string" ? msg : JSON.stringify(msg)}`;
      if (body?.expected != null) detail += ` (expected: ${JSON.stringify(body.expected)})`;
    } catch { /* not JSON: the status is the whole story */ }
    // A stock x402 seller leaves the body empty and names the refusal in its
    // PAYMENT-REQUIRED header.
    if (!detail && r?.status === 402) {
      const said = decodeChallengeHeader(r.headers?.get?.("payment-required"))?.error;
      if (typeof said === "string" && said) { detail = ` - ${said.slice(0, 500)}`; if (out) out.said = said; }
    }
    if (out) out.body = body && typeof body === "object" ? body : null;
    return `call "${slug}" failed${when}: HTTP ${r.status}${detail}`;
  }

  /** True if any spending ceiling is configured (worth preflighting the 402). */
  _spendCapsConfigured(s = this._spend) {
    return s.maxPerCall != null || s.daily != null || s.perHost != null || s.total != null;
  }

  /** Check caps AND reserve the amount atomically (no await in between), so
   *  concurrent calls account for each other's in-flight reservations instead of
   *  all passing against the same pre-commit total. Returns a reservation handle
   *  (or null for a $0 call). Throws SpendingLimitError before reserving if over. */
  _spendReserve(host, usd, slug, listUsd = null, { always = false, limits = this._spend } = {}) {
    this._spendCheck(host, usd, slug, listUsd, limits);
    if (!(usd > 0) && !always) return null;
    const entry = { ts: Date.now(), host, usd, state: "reserved" };
    this._spend.log.push(entry);
    return entry;
  }
  /** Confirm a reservation (or a hold) as settled spend. */
  _spendSettle(entry) { if (entry) { entry.state = "settled"; entry.until = null; entry.ownHost = false; } }
  /** True when a paid call failed on an answer the built-in seller does not
   *  settle: an error status (400 or above) from DEFAULT_BASE_URL's exact
   *  origin. A Gateway payment still pending, a job still running, a redirect
   *  or a dropped connection may have settled, so none of them counts. */
  _unsettledAnswer(e) {
    return isDefaultOrigin(this.baseUrl) && e instanceof Error && e.paid === false
      && Number.isInteger(e.status) && e.status >= 400 && !(e instanceof GatewayPendingError);
  }
  /** Hold a reservation whose payment header was sent: it counts against the
   *  caps until its authorization can no longer settle (`until`) and the
   *  rolling window has passed it. `sent` lists each payload that left the
   *  process ({ usd, until }); the reservation holds the first, and each
   *  further one gets its own entry. With `settleLast`, the last payload is
   *  the one a delivered answer settled, so it is booked settled instead.
   *  null `sent` holds the reservation at its own amount, expiry unknown.
   *  Returns the total now held. */
  _spendHold(entry, sent = null, { settleLast = false, ownHost = false } = {}) {
    if (!entry) return 0;
    const list = sent && sent.length ? sent : [{ usd: entry.usd, until: null }];
    const blindUntil = Date.now() + DEFAULT_HOST_BLIND_HOLD_MS;
    const book = (e, p, state) => {
      e.usd = p.usd; e.state = state;
      e.ownHost = state === "held" && ownHost;
      e.until = state !== "held" ? null : p.until ?? (e.ownHost ? blindUntil : null);
    };
    let held = 0;
    list.forEach((p, i) => {
      const state = settleLast && i === list.length - 1 ? "settled" : "held";
      if (state === "held") held += p.usd;
      if (i === 0) book(entry, p, state);
      else { const e = { ts: entry.ts, host: entry.host }; book(e, p, state); this._spend.log.push(e); }
    });
    return Number(held.toFixed(6));
  }
  /** Roll back a reservation whose call sent no payment. */
  _spendRelease(entry) {
    if (!entry) return;
    const i = this._spend.log.indexOf(entry);
    if (i >= 0) this._spend.log.splice(i, 1);
  }

  /** Everything this client has paid, holds or is paying now, whatever its age
   *  (`except`: the entry of the call being signed). */
  _totalUsd(except = null) {
    const now = Date.now();
    return usdOf(this._spend.log.reduce((a, e) => (e !== except && (e.state === "settled" || countsAt(e, now)) ? a + e.usd : a), this._spend.past));
  }

  /** This client's running total: `totalUsd` is settled spend since it was
   *  made, `heldUsd` payments sent without a delivered answer, `remainingUsd`
   *  what maxTotalUsd still allows (null with no cap). */
  runSpend() {
    const now = Date.now();
    const sum = (keep) => usdOf(this._spend.log.reduce((a, e) => (keep(e) ? a + e.usd : a), 0));
    const max = this._spend.total;
    return {
      totalUsd: usdOf(this._spend.past + sum((e) => e.state === "settled")),
      heldUsd: sum((e) => e.state === "held" && countsAt(e, now)),
      remainingUsd: max == null ? null : Math.max(0, usdOf(max - this._totalUsd())),
      maxTotalUsd: max,
    };
  }

  /** call(), with the running total beside the answer: `{ result, spend }`
   *  (`spend` is runSpend() once this call is booked). */
  async callWithSpend(slug, params = {}, options = {}) {
    const result = await this.call(slug, params, options);
    return { result, spend: this.runSpend() };
  }

  /**
   * call(), with the proof of what was paid for beside the answer:
   * `{ result, receipt, paymentResponse, paymentReceipt, request, cached, verify }`.
   * `receipt` is the Agent402-Receipt header of the delivered answer (a
   * compact JWS; null when the server signs none for it: an unpaid call, a
   * server without a receipt key), `paymentResponse` the decoded x402
   * settlement (PAYMENT-RESPONSE; null on another rail), `paymentReceipt` the
   * MPP Payment-Receipt header as sent (null on another rail), and `request`
   * the method, path and body sent. `verify(opts?)` checks the receipt
   * against the server's published keys, the bytes received and the request
   * sent (verifyReceipt; `opts.keys` skips the key fetch) and resolves to
   * `{ valid, reason, kid?, record? }`, `reason: "no_receipt"` without one,
   * with `serverSigns` (false when the server's published receipt keys say it
   * is not signing receipts, true when they say it is, null when that could
   * not be read) and a `detail` sentence that says so.
   * An answer served from this client's cache made no request, so it carries
   * no receipt (`cached: true`); pass `{ cache: false }` to buy afresh.
   */
  async callWithReceipt(slug, params = {}, options = {}) {
    const kept = { request: null, delivered: null };
    const result = await this._receiptCtx.run(kept, () => this.call(slug, params, options));
    const d = kept.delivered;
    const receipt = d?.receipt ?? null;
    const verify = async (opts = {}) => (receipt
      ? verifyReceipt(receipt, { baseUrl: this.baseUrl, fetchImpl: this.f, body: d.bytes, ...(kept.request ? { request: kept.request } : {}), ...opts })
      : { valid: false, reason: "no_receipt", ...(await this._receiptSigning(opts, !d)) });
    return { result, receipt, paymentResponse: d?.paymentResponse ?? null, paymentReceipt: d?.paymentReceipt ?? null, request: kept.request, cached: !d, verify };
  }

  /** Why an answer has no receipt, read from the server's published receipt
   *  keys: { serverSigns, detail }. */
  async _receiptSigning({ keys = null, baseUrl = this.baseUrl, fetchImpl = this.f } = {}, cached = false) {
    if (cached) return { serverSigns: null, detail: "The answer came from this client's cache, so no receipt came with it; pass { cache: false } to buy afresh." };
    let serverSigns = Array.isArray(keys) ? keys.length > 0 : null;
    if (serverSigns == null) {
      try {
        const r = await fetchImpl(`${String(baseUrl).replace(/\/$/, "")}${RECEIPT_KEYS_PATH}`);
        if (r.status === 404 || r.status === 410) serverSigns = false;
        else if (r.ok) { const doc = await boundedJsonOf(r, ERROR_ANSWER_MAX_BYTES); if (typeof doc?.signing === "boolean") serverSigns = doc.signing; else if (Array.isArray(doc?.keys)) serverSigns = doc.keys.length > 0; }
      } catch { /* not readable: null */ }
    }
    return { serverSigns, detail: serverSigns === false ? "This server is not signing receipts, so no answer of it carries one."
      : serverSigns ? "The server signs receipts and sent none with this answer (an unpaid call gets none)."
      : "No receipt came with this answer, and whether the server signs receipts could not be read." };
  }

  /**
   * Price a list of calls without paying for any: `[{ slug, params }]` in,
   * `{ totalUsd, calls: [{ slug, usd, basis }], withinTotal }` out. A
   * fixed-price tool is priced from the catalog (`basis: "list"`), a
   * proof-of-work tool is 0 (`"free"`), and a tool priced from its request is
   * asked for its 402, unpaid (`"quote"`; `"list"` when no 402 can be read).
   * `withinTotal` is false when the list costs more than maxTotalUsd has left.
   * A chain with a settlement premium adds it to each call paid there.
   */
  async estimate(calls) {
    if (!Array.isArray(calls)) throw new TypeError("estimate takes a list of { slug, params }");
    const cat = await this._loadCatalog();
    const rows = [];
    for (const { slug, params = {} } of calls) {
      const tool = cat.get(slug);
      if (!tool) throw new UnknownToolError(slug);
      const listUsd = parseUsd(tool.price);
      if (tool.computePayable) rows.push({ slug, usd: 0, basis: "free" });
      else if (!tool.quoted) rows.push({ slug, usd: listUsd, basis: "list" });
      else {
        const { url, init } = requestOf(this.baseUrl, tool, params);
        const r = await this.f(url, { ...init, redirect: "manual" });
        const usd = r.status === 402 ? quoteOf(await challengeAccepts(r).catch(() => null))?.min : null;
        rows.push(usd != null ? { slug, usd, basis: "quote" } : { slug, usd: listUsd, basis: "list" });
      }
    }
    const totalUsd = usdOf(rows.reduce((a, c) => a + c.usd, 0));
    const left = this.runSpend().remainingUsd;
    return { totalUsd, calls: rows, withinTotal: left == null || totalUsd <= left };
  }

  /** Rolling-24h spend summary, for observability. `dailyUsd`, `calls` and
   *  `byHost` are settled paid calls; `heldUsd`, `heldCalls` and `heldByHost`
   *  are payments that were sent without a delivered answer, still counted
   *  against the caps because their authorizations may yet be redeemed. */
  spendingSummary() {
    const now = Date.now();
    const live = this._spend.log.filter((e) => countsAt(e, now));
    const tally = (entries) => {
      const byHost = {};
      for (const e of entries) byHost[e.host] = Number(((byHost[e.host] || 0) + e.usd).toFixed(6));
      return { usd: Number(entries.reduce((a, e) => a + e.usd, 0).toFixed(6)), calls: entries.length, byHost };
    };
    const settled = tally(live.filter((e) => e.state === "settled"));
    const held = tally(live.filter((e) => e.state === "held"));
    return {
      dailyUsd: settled.usd,
      calls: settled.calls,
      byHost: settled.byHost,
      heldUsd: held.usd,
      heldCalls: held.calls,
      heldByHost: held.byHost,
      freeCalls: this._freeCalls,
      limits: { maxPerCallUsd: this._spend.maxPerCall, dailyLimitUsd: this._spend.daily, maxPerHostUsd: this._spend.perHost, maxTotalUsd: this._spend.total },
    };
  }
}

/** True for a delivered answer the built-in host (DEFAULT_BASE_URL's exact
 *  origin) served under its first-call allowance: the header
 *  X-Agent402-Allowance: first-call and no settlement receipt
 *  (PAYMENT-RESPONSE), so a settled call is always counted. Any other host's
 *  header is never read: the seller holding the payment cannot vouch for it. */
function firstCallGrantOf(r, baseUrl) {
  if (!isDefaultOrigin(baseUrl)) return false;
  const get = typeof r?.headers?.get === "function" ? (k) => r.headers.get(k) : () => null;
  return !!r?.ok && String(get("x-agent402-allowance") || "").trim().toLowerCase() === "first-call"
    && !get("payment-response") && !get("x-payment-response");
}

/** Thrown when a paid call would exceed a configured spending ceiling. The call
 *  is refused BEFORE any payment is signed, so no funds move. */
/** A response body over the ceiling, refused BEFORE it was parsed.
 *
 *  `paid` matters: on a wallet-only tool the money has already moved by the
 *  time the body arrives, so a caller must be able to tell "I was charged and
 *  the seller sent something unusable" from "nothing happened". Losing that
 *  distinction would turn a refused response into a silently forgotten spend. */
/** A request that could carry a payment was answered with a redirect, which
 *  is never followed. `location` is where it pointed (null when the runtime
 *  hides it, as a browser does for a manual redirect). */
export class PaymentRedirectError extends Agent402Error {
  constructor(slug, url, r) {
    const location = r?.headers?.get?.("location") || null;
    const to = location ? new URL(location, url).href : null;
    super(`refusing to follow a redirect on a paid call to "${slug}": ${url} answered HTTP ${r?.status || "redirect"}${to ? ` pointing to ${to}` : ""}. Paid requests never follow redirects${to ? `; if that is the address you meant, set baseUrl to ${new URL(to).origin}` : ""}.`);
    this.name = "PaymentRedirectError";
    this.code = ERROR_CODES.PaymentRedirectError;
    this.slug = slug;
    this.status = r?.status ?? null;
    this.location = to;
    this.paid = false;
  }
}

export class ResponseTooLargeError extends Agent402Error {
  constructor(size, cap, { slug, paid, source } = {}) {
    super(`response for "${slug}" is ${size} bytes, over the ${cap}-byte ceiling (${source}) - refused before parsing${paid ? "; this call WAS paid" : ""}`);
    this.name = "ResponseTooLargeError";
    Object.assign(this, { size, cap, slug, paid: Boolean(paid), source });
    this.code = ERROR_CODES.ResponseTooLargeError;
  }
}

/** A buyer-owned output validator refused a delivered body. `paid` says
 *  whether this invocation had already paid before the check ran. */
export class OutputValidationError extends Agent402Error {
  constructor(message, { slug, contractId, paid, cacheHit, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "OutputValidationError";
    this.code = ERROR_CODES.OutputValidationError;
    this.slug = slug;
    this.contractId = contractId;
    this.paid = Boolean(paid);
    this.cacheHit = Boolean(cacheHit);
  }
}

/** A Circle Gateway batched payment the seller had not confirmed after the
 *  resends. `paymentHeader` is the signed payment: resend the same request
 *  with it as PAYMENT-SIGNATURE to be served once Gateway confirms it, with
 *  no new charge. Never sign a new authorization for the same request. The
 *  amount counts against the caps (Gateway may settle it). */
export class GatewayPendingError extends Agent402Error {
  constructor(slug, paymentHeader, body = null) {
    super(`"${slug}" is paid on the Circle Gateway batched option and Gateway had not confirmed the payment after ${GATEWAY_PENDING_RESENDS} resends; resend the same request with the same PAYMENT-SIGNATURE header (paymentHeader) after a short wait, never a new signature${body?.hint ? ` - ${body.hint}` : ""}`);
    this.name = "GatewayPendingError";
    this.code = ERROR_CODES.GatewayPendingError;
    this.slug = slug;
    this.paymentHeader = paymentHeader;
    this.status = 402;
    this.paid = "unknown";
    this.retryAfterSeconds = Number(body?.retryAfterSeconds) || null;
  }
}

/** Sentinel: the 402 offered no batched accept this client signs for. */
const NO_GATEWAY_ACCEPT = Symbol("no-gateway-accept");

/** The body of a failed paid answer when it says the payment was settled
 *  before the call ran (charged: true, retry: "same-payment"), or null. Read
 *  from a copy, so the answer's own body is still there for its message. */
/** True when a failed answer says in its body that nothing was charged
 *  (saysNotCharged in ./errors.js). Read from a copy. */
async function notChargedOf(r, cap = DEFAULT_MAX_RESPONSE_BYTES) {
  try {
    const copy = typeof r?.clone === "function" ? r.clone() : null;
    if (!copy) return false;
    const body = await boundedJsonOf(copy, cap);
    return saysNotCharged(body);
  } catch { return false; }
}
async function settledFirstFailureOf(r, cap = DEFAULT_MAX_RESPONSE_BYTES) {
  try {
    const copy = typeof r?.clone === "function" ? r.clone() : null;
    if (!copy) return null;
    const body = await boundedJsonOf(copy, cap);
    return body && typeof body === "object" && body.charged === true && body.retry === "same-payment" ? body : null;
  } catch { return null; }
}
/** The error for a paid call whose payment was taken and whose run failed:
 *  `paid: true` (the amount counts as spent), `charged`, `refundOwed`, the
 *  settlement `transaction` and `refundStatusUrl` when the body names them,
 *  and whether the same payment was already sent again (`resent`). */
function chargedFailure(slug, r, body, detail, { resent = false } = {}) {
  const note = resent
    ? "The payment was taken before the call ran and the same payment, sent once more, failed too; it is recorded as owed and refunded after review, which happens within 7 days"
    : "The payment was taken before the call ran; send the same payment again to have it run at no further charge, or it is recorded as owed and refunded after review, which happens within 7 days";
  return errorOfAnswer(`${detail}. ${note}${body?.refundStatusUrl ? ` (refund status: ${body.refundStatusUrl})` : ""}.`, {
    status: r?.status, slug, body, paid: true, charged: true, refundOwed: body?.refundOwed !== false, retry: "same-payment", resent,
    ...(typeof body?.transaction === "string" ? { transaction: body.transaction } : {}),
    ...(typeof body?.refundStatusUrl === "string" ? { refundStatusUrl: body.refundStatusUrl } : {}),
  });
}

/** True for a content type that names a body other than JSON. No content
 *  type at all stays on the JSON path, as it always was. */
export function isNonJsonContentType(contentType) {
  const type = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (!type) return false;
  return !(type === "application/json" || type.endsWith("+json") || type === "text/json");
}

const TEXTUAL_TYPE = /^(text\/|application\/(xml|javascript|x-ndjson|yaml|x-yaml)\b|[^;]*\+xml\b)/i;

/**
 * An answer whose body is not JSON (an image, audio, a zip, a CSV), as
 * call() returns it: `contentType` (without parameters), `bytes` (a Buffer,
 * a Uint8Array), `size`, `headers` (lower-cased names) and, for a textual
 * type, `text` (the body decoded as UTF-8). `binary` is always true, so
 * `if (out.binary)` tells it from a parsed JSON answer.
 */
export class BinaryAnswer {
  constructor({ contentType, bytes, headers } = {}) {
    const full = String(contentType || "application/octet-stream");
    this.binary = true;
    this.contentType = full.split(";")[0].trim().toLowerCase() || "application/octet-stream";
    this.bytes = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
    this.size = this.bytes.length;
    const kept = {};
    if (headers && typeof headers.forEach === "function") headers.forEach((v, k) => { kept[String(k).toLowerCase()] = String(v); });
    else if (headers && typeof headers === "object") for (const [k, v] of Object.entries(headers)) kept[String(k).toLowerCase()] = String(v);
    this.headers = kept;
    if (TEXTUAL_TYPE.test(this.contentType)) this.text = this.bytes.toString("utf8");
  }

  /** The bytes as base64 (to embed in JSON or a data: URL). */
  toBase64() { return this.bytes.toString("base64"); }

  /** JSON.stringify gives the same envelope a job's binary answer carries:
   *  { contentType, encoding: "base64", data, size }, or { contentType, text }
   *  for a textual type, so a framework that stringifies a tool's output
   *  never prints a byte array. */
  toJSON() {
    return this.text !== undefined
      ? { contentType: this.contentType, text: this.text }
      : { contentType: this.contentType, encoding: "base64", data: this.toBase64(), size: this.size };
  }
}

/** The most of an error answer's body that is read for the error it becomes. */
const ERROR_ANSWER_MAX_BYTES = 1024 * 1024;
async function readJsonQuietly(r, cap = DEFAULT_MAX_RESPONSE_BYTES) {
  try { const v = await boundedJsonOf(typeof r?.clone === "function" ? r.clone() : r, cap); return v && typeof v === "object" ? v : null; } catch { return null; }
}
/** A Retry-After header given in seconds, or null. */
function retryAfterOf(r) {
  const h = r?.headers?.get?.("retry-after");
  const n = h != null && String(h).trim() !== "" ? Number(h) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeGateway(value) {
  if (value == null || value === false) return null;
  if (typeof value !== "object") throw new TypeError("gateway must be { signer, networks? }");
  const signer = value.signer;
  if (!signer || typeof signer.signTypedData !== "function" || !EVM_ADDR.test(String(signer.address || ""))) {
    throw new TypeError("gateway.signer must be an EIP-712 signer with an EVM address and signTypedData (a viem account)");
  }
  const networks = Array.isArray(value.networks) && value.networks.length ? value.networks.map(String) : null;
  return Object.freeze({ signer, networks, verifyingContracts: gatewayContractTable(value.verifyingContracts) });
}

/** The verifyingContract table a batched accept is checked against: the
 *  published one, with a caller's own entries ({ "eip155:<id>": "0x..." })
 *  added or replacing it. */
function gatewayContractTable(extra) {
  if (extra == null) return GATEWAY_VERIFYING_CONTRACTS;
  if (typeof extra !== "object" || Array.isArray(extra)) throw new TypeError("gateway.verifyingContracts must be an object of { \"eip155:<chainId>\": \"0x<address>\" }");
  const out = { ...GATEWAY_VERIFYING_CONTRACTS };
  for (const [network, addr] of Object.entries(extra)) {
    if (!/^eip155:[0-9]{1,12}$/.test(network) || !EVM_ADDR.test(String(addr))) throw new TypeError(`gateway.verifyingContracts entry ${JSON.stringify(network)} must map an eip155:<chainId> network to a 0x address`);
    out[network] = String(addr);
  }
  return Object.freeze(out);
}

/** The first Circle Gateway batched accept a buyer may pay: scheme exact,
 *  `extra.name` the Gateway kind, on an EVM chain (among `networks` when
 *  given) whose GatewayWallet contract `verifyingContracts` lists, naming
 *  that contract as its verifyingContract, with a payTo, a domain version, a validity
 *  window of at most GATEWAY_MAX_TIMEOUT_SECONDS and an amount in a known
 *  asset (so the caps can price it; a batched accept in an asset the table
 *  does not know is never signed). null when there is none. */
export function gatewayAcceptOf(accepts, networks = null, verifyingContracts = GATEWAY_VERIFYING_CONTRACTS) {
  const list = Array.isArray(accepts) ? accepts : [];
  const pinned = (a) => {
    const want = verifyingContracts?.[String(a.network).toLowerCase()];
    return typeof want === "string" && String(a.extra.verifyingContract).toLowerCase() === want.toLowerCase();
  };
  const wanted = networks ? new Set(networks.flatMap((n) => networkIdsOf(n)).map((id) => id.toLowerCase())) : null;
  return list.find((a) => a && typeof a === "object" && a.scheme === "exact"
    && a.extra && typeof a.extra === "object" && a.extra.name === GATEWAY_KIND_NAME
    && /^eip155:[0-9]{1,12}$/.test(String(a.network || "")) && (!wanted || wanted.has(String(a.network).toLowerCase()))
    && EVM_ADDR.test(String(a.payTo || "")) && EVM_ADDR.test(String(a.extra.verifyingContract || "")) && pinned(a)
    && typeof a.extra.version === "string" && /^[0-9]{1,4}$/.test(a.extra.version)
    && /^[0-9]{1,78}$/.test(String(a.amount ?? "")) && Number(a.maxTimeoutSeconds) > 0 && Number(a.maxTimeoutSeconds) <= GATEWAY_MAX_TIMEOUT_SECONDS
    && acceptUsd(a, 2) != null) || null;
}

/**
 * Sign a Circle Gateway batched payment for one accept: an EIP-3009
 * TransferWithAuthorization from the signer to the accept's payTo for exactly
 * its amount, valid from now (validAfter 0) for the accept's
 * maxTimeoutSeconds, under the Gateway EIP-712 domain the accept carries
 * (name, version, verifyingContract) with the accept's chain id. Returns the
 * x402 v2 payment payload and its base64 header value.
 */
export async function signGatewayPayment(accept, { signer, resource = undefined, now = Date.now, nonce = undefined, verifyingContracts = GATEWAY_VERIFYING_CONTRACTS } = {}) {
  if (!signer || typeof signer.signTypedData !== "function" || !EVM_ADDR.test(String(signer.address || ""))) throw new TypeError("signGatewayPayment needs a signer with an EVM address and signTypedData");
  if (!gatewayAcceptOf([accept], null, verifyingContracts)) throw new TypeError("signGatewayPayment needs a Circle Gateway batched accept (scheme exact, extra.name GatewayWalletBatched, an EVM network whose GatewayWallet contract is pinned, that contract as verifyingContract, payTo, version, amount, maxTimeoutSeconds)");
  const nowSec = Math.floor(now() / 1000);
  const authorization = {
    from: signer.address, to: accept.payTo, value: String(accept.amount),
    validAfter: "0", validBefore: String(nowSec + Math.floor(Number(accept.maxTimeoutSeconds))),
    nonce: nonce || `0x${randomBytes(32).toString("hex")}`,
  };
  const signature = await signer.signTypedData({
    domain: { name: accept.extra.name, version: accept.extra.version, chainId: Number(String(accept.network).split(":")[1]), verifyingContract: accept.extra.verifyingContract },
    types: GATEWAY_TYPES,
    primaryType: "TransferWithAuthorization",
    message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
  });
  const payload = { x402Version: 2, ...(resource && typeof resource === "object" ? { resource } : {}), accepted: accept, payload: { signature, authorization } };
  return { payload, header: Buffer.from(JSON.stringify(payload)).toString("base64") };
}

/** The message for a 402 that refused a batched payment: the seller's own
 *  explanation first, and when it says the Gateway balance came up short,
 *  what to do about it (deposit, never a resend of the same authorization).
 *  A short balance is read from the machine fields the seller sends (reason
 *  insufficient-funds, or retry fund-gateway-deposit); the prose is read only
 *  when a body carries neither field. */
function gatewayRefusalMessage(slug, body, accept, address) {
  const said = body && typeof body === "object" ? (body.hint ?? body.detail ?? body.error ?? body.message) : null;
  const reason = typeof body?.reason === "string" ? body.reason : null;
  const retry = typeof body?.retry === "string" ? body.retry : null;
  const short = reason != null || retry != null
    ? reason === "insufficient-funds" || retry === "fund-gateway-deposit"
    : /insufficient|balance|underflow|not enough/i.test(typeof said === "string" ? said : "");
  const chain = String(accept.network);
  return `call "${slug}" refused on the Circle Gateway batched option (${chain}): HTTP 402${said != null ? ` - ${typeof said === "string" ? said : JSON.stringify(said)}` : ""}${short
    ? ` The signer ${address} needs a USDC balance in Circle Gateway on that chain: deposit through Circle's GatewayWallet contract first (this client never deposits), then call again; see ${GATEWAY_DOCS_URL}.`
    : ""} The refused authorization was sent and stays valid until its validBefore, so it counts against this client's spending caps.`;
}

/** The dearest amount a 402 asks for, in USD, or null when it cannot be read.
 *
 *  Each accept is priced from the known-asset table (./known-assets.js): the
 *  base-unit amount over that asset's real decimals, never a decimals value
 *  the seller sends. One accept that is not a known asset makes the whole
 *  quote unreadable (null).
 *
 *  x402 v2 carries the challenge base64 in the `PAYMENT-REQUIRED` HEADER and
 *  leaves the body `{}`, so a body-only reader learns nothing from a stock v2
 *  seller and silently falls back to the catalog price. Header first, then the
 *  body (v1 sellers, and sellers that serve both). */
export async function quoted402Usd(res) {
  const q = quoteOf(await challengeAccepts(res));
  // Every accept must be priceable: the wallet picks which one to sign.
  return q && q.unknown === 0 ? q.max : null;
}

/** The accepts array of a 402, from the PAYMENT-REQUIRED header first, then the body. */
async function challengeAccepts(res) {
  return acceptsOf(await challengeEnvelope(res));
}

/** The decoded PaymentRequired object of a 402 (the header first, then the
 *  body), or null when neither carries accepts. */
async function challengeEnvelope(res) {
  const fromHeader = decodeChallengeHeader(res?.headers?.get?.("payment-required"));
  if (fromHeader) return fromHeader;
  let body = null;
  try { body = await boundedJsonOf(res); } catch { body = null; }
  return acceptsOf(body) ? body : null;
}

function decodeChallengeHeader(header) {
  if (typeof header !== "string" || !header.trim()) return null;
  try { const obj = JSON.parse(Buffer.from(header.trim(), "base64").toString("utf8")); return acceptsOf(obj) ? obj : null; } catch { return null; }
}

/** The accepts array, at the top level or under the envelope keys sellers wrap it in. */
function acceptsOf(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (Array.isArray(obj.accepts) && obj.accepts.length) return obj.accepts;
  for (const k of ["payment", "x402", "paymentRequired", "payment_required"]) {
    const nested = obj[k];
    if (nested && typeof nested === "object" && Array.isArray(nested.accepts) && nested.accepts.length) return nested.accepts;
  }
  return null;
}

/** A request the SDK abandoned after its timeout. `timeoutMs` is the wait it
 *  was given. On a paid call the paid path marks it `paid: "unknown"`: the
 *  payment may have been sent before the wait ran out. */
export class RequestTimeoutError extends Agent402Error {
  constructor(timeoutMs, slug = null, cause = undefined) {
    super(`${slug ? `call "${slug}"` : "request"} gave no answer within ${timeoutMs} ms and was abandoned (timeoutMs)`, cause === undefined ? undefined : { cause });
    this.name = "RequestTimeoutError";
    this.code = ERROR_CODES.RequestTimeoutError;
    this.timeoutMs = timeoutMs;
    this.slug = slug;
    this.paid = false;
  }
}

/** The x402 request header that carries `payload`, encoded as the x402 fetch
 *  wrapper encodes it (base64 of its JSON), or null for no payload or an
 *  unknown version. */
function paymentHeaderOf(payload) {
  if (!payload || typeof payload !== "object") return null;
  const name = payload.x402Version === 2 ? "PAYMENT-SIGNATURE" : payload.x402Version === 1 ? "X-PAYMENT" : null;
  if (!name) return null;
  return { [name]: Buffer.from(JSON.stringify(payload), "utf8").toString("base64") };
}

/** Whether a paid call that ended in `e` may have an answer waiting on the
 *  server: no answer arrived (a dropped connection, a timeout), or one that
 *  leaves the payment's outcome open (read from a trusted host only: any
 *  other seller's error answer ends the call, as it always did). */
function answerMayExist(e, { settled, trusted }) {
  if (isNetworkFailure(e) || e instanceof RequestTimeoutError) return true;
  if (settled || !trusted || !(e instanceof Error) || !Number.isInteger(e.status)) return false;
  const b = e.body && typeof e.body === "object" ? e.body : {};
  if (e.status === 402) return b.retry === "same-payment" || /^settlement-(?:unconfirmed|pending)$/.test(String(b.reason || ""));
  if (e.status === 409) return b.reason !== "consumed";
  return e.status >= 500;
}

/** True for the answer that says this call was charged once and what it
 *  bought is not held any more. */
const answerGone = (e) => e?.status === 409 && answerGoneWords(e.body) != null;

/** True for a delivered answer whose body could not be read (cut, larger than
 *  the caller's limit, not the JSON it says it is): nobody has it yet. An
 *  answer the buyer's own validator refused was read. */
function unreadAnswer(e) { return !(e instanceof OutputValidationError); }

/** An abort raised by a timeout signal, as RequestTimeoutError; anything else as it came. */
function asTimeoutError(e, timeoutMs, slug = null) {
  return e && (e.name === "TimeoutError" || (e.name === "AbortError" && e.cause?.name === "TimeoutError")) && timeoutMs != null
    ? new RequestTimeoutError(timeoutMs, slug, e) : e;
}

/** `fetchFn` with a timeout signal on every request that carries none of its own. */
function timedFetch(fetchFn, timeoutOf) {
  return async (url, init = {}) => {
    const ms = timeoutOf();
    if (ms == null || init.signal) return fetchFn(url, init);
    try { return await fetchFn(url, { ...init, signal: AbortSignal.timeout(ms) }); } catch (e) { throw asTimeoutError(e, ms); }
  };
}

function numOrNull(v) { if (v == null) return null; const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; }
function parseUsd(price) {
  if (typeof price === "number") return Number.isFinite(price) ? price : 0;
  const n = Number(String(price ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : 0;
}
function hostOf(url) { try { return new URL(url).host; } catch { return String(url); } }

const MAX_VALIDATOR_ID_LENGTH = 256;
const DEFAULT_VALIDATOR_TIMEOUT_MS = 5_000;
const CONTRACT_KEY_TAG = "|contract:v1:";

/** Check and freeze a buyer output validator; null when there is none. */
function normalizeOutputValidator(value, where) {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${where}: outputValidator must be null or { id, validate }`);
  }
  const { id, validate, timeoutMs } = value;
  if (typeof id !== "string" || id.length === 0 || id.length > MAX_VALIDATOR_ID_LENGTH || id.trim() !== id) {
    throw new TypeError(`${where}: outputValidator.id must be a non-empty string of at most ${MAX_VALIDATOR_ID_LENGTH} characters with no surrounding whitespace`);
  }
  if (typeof validate !== "function") {
    throw new TypeError(`${where}: outputValidator.validate must be a function`);
  }
  const t = Number(timeoutMs);
  return Object.freeze({ id, validate, timeoutMs: Number.isFinite(t) && t > 0 ? t : DEFAULT_VALIDATOR_TIMEOUT_MS });
}

/** Await fn() (sync or async) for at most `ms`; a timeout rejects. */
function withinMs(fn, ms, id) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`buyer validator "${id}" gave no verdict within ${ms} ms`)), ms);
    Promise.resolve().then(fn).then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); });
  });
}

/** The result-cache key: the plain request key, plus a namespace from the
 *  SHA-256 of the contract id when a validator governs the call. */
function resultCacheKey(slug, params, validator, idempotencyKey = null) {
  const base = `${slug}:${JSON.stringify(params)}${idempotencyKey ? `|key:${idempotencyKey}` : ""}`;
  if (!validator) return base;
  return `${base}${CONTRACT_KEY_TAG}${createHash("sha256").update(String(validator.id), "utf8").digest("hex")}`;
}

/**
 * Restrict + order which chains an @x402 client will pay on (duck-typed - any
 * client version with createPaymentPayload works, zero new dependencies).
 * Multi-chain sellers list Base first, so an unmodified client effectively
 * always settles there; this makes rails like USDG on Robinhood Chain
 * (eip155:4663) reachable:
 *
 *   import { withNetworkPreference } from "agent402-client";
 *   withNetworkPreference(x402client, ["robinhood"]);       // or ["eip155:4663"]
 *   const payFetch = wrapFetchWithPayment(fetch, x402client);
 *
 * A name resolves through the known-asset table to every id that chain is
 * spelled with on the wire (./known-assets.js NETWORK_NAMES), and an id to
 * the ids of its chain, so either spelling of a chain matches the other;
 * unknown entries pass through verbatim so future chains work without a
 * package update. Throws (before paying) when the preference matches none of
 * a seller's payment options.
 */
export const NETWORK_CAIP2 = {
  base: "eip155:8453",
  polygon: "eip155:137",
  arbitrum: "eip155:42161",
  "base-sepolia": "eip155:84532",
  robinhood: "eip155:4663",
  arc: "eip155:5042",
  ink: "eip155:57073",
  bnb: "eip155:56",
  monad: "eip155:143",
  celo: "eip155:42220",
  avalanche: "eip155:43114",
  sei: "eip155:1329",
  optimism: "eip155:10",
  solana: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  "solana-devnet": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  stellar: "stellar:pubnet",
  algorand: "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k",
};

// What a seller wrote in its 402, as this package's own errors may repeat it: a
// network only when it is in the table or is an EVM chain number, an address
// only when it decodes as one, once each, and the list is cut. Never for its
// shape: letters, hyphens and colons can spell a sentence.
const MAX_LISTED = 12;
const KNOWN_NETWORKS = new Set(Object.entries(NETWORK_NAMES).flatMap(([name, ids]) => [name, ...ids]));
const shownNetwork = (n) => (typeof n === "string" && (KNOWN_NETWORKS.has(n) || /^eip155:\d{1,12}$/.test(n)) ? n : "an unrecognized network");
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** A Solana address: base58 of 32 bytes. */
function isSolanaAddress(a) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) return false;
  const zeros = /^1*/.exec(a)[0].length;
  let n = 0n;
  for (const c of a) n = n * 58n + BigInt(BASE58.indexOf(c));
  return zeros + (n === 0n ? 0 : Math.ceil(n.toString(16).length / 2)) === 32;
}
function base32Bytes(text) {
  const out = [];
  let bits = 0, acc = 0;
  for (const c of text) {
    acc = (acc << 5) | BASE32.indexOf(c); bits += 5;
    if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); acc &= (1 << bits) - 1; }
  }
  return Buffer.from(out);
}
/** A Stellar account (G) or contract (C): its own CRC16 checksum holds. */
function isStellarAddress(a) {
  if (!/^[GC][A-Z2-7]{55}$/.test(a)) return false;
  const b = base32Bytes(a);
  let crc = 0;
  for (const x of b.subarray(0, 33)) { crc ^= x << 8; for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff; }
  return b.length === 35 && b[33] === (crc & 255) && b[34] === crc >> 8;
}
/** An Algorand address: its own SHA-512/256 checksum holds. */
function isAlgorandAddress(a) {
  if (!/^[A-Z2-7]{58}$/.test(a)) return false;
  const b = base32Bytes(a);
  try { return createHash("sha512-256").update(b.subarray(0, 32)).digest().subarray(28).equals(b.subarray(32, 36)); } catch { return false; }
}
const isAddress = (a) => typeof a === "string" && (/^0x[0-9a-fA-F]{40}$/.test(a) || isSolanaAddress(a) || isStellarAddress(a) || isAlgorandAddress(a));
const shownPayee = (a) => (isAddress(a) ? a : "an unrecognized address");
const listed = (values, shown) => [...new Set(values.filter(Boolean).map(shown))].slice(0, MAX_LISTED).join(", ");

export function withNetworkPreference(client, networks) {
  // Every id each preference names, in preference order, once each.
  const prefs = [...new Set((networks || []).flatMap((n) => networkIdsOf(n)))];
  if (!prefs.length) return client;
  try { client[NETWORK_PREFERENCE] = (networks || []).map(String); } catch { /* a frozen client sends no hint */ }
  const orig = client.createPaymentPayload.bind(client);
  client.createPaymentPayload = (paymentRequired) => {
    const list = Array.isArray(paymentRequired?.accepts) ? paymentRequired.accepts : [];
    const picked = prefs.flatMap((id) => list.filter((a) => String(a?.network || "").toLowerCase() === id.toLowerCase()));
    if (!picked.length) {
      throw new Error(`network preference [${prefs.join(", ")}] matched none of the seller's payment options [${listed(list.map((a) => a?.network), shownNetwork)}]`);
    }
    return orig({ ...paymentRequired, accepts: picked });
  };
  return client;
}

/**
 * Payee allowlist: refuse to pay ANY 402 whose accepts would send funds to an
 * address outside `payees` - the buyer-side mirror of a spend control (CDP's
 * CdpX402Client bounds amounts and networks; this bounds WHO gets paid). Same
 * wrapping style as withNetworkPreference: the payment-aware fetch sees a
 * filtered `accepts`, so a quote that names an unknown payTo is never paid -
 * it throws before any signature exists. Addresses compare case-insensitively
 * for 0x (EVM) and exactly otherwise (base58/Stellar are case-sensitive).
 * Works on any x402Client (createPaymentPayload) - register it before
 * wrapFetchWithPayment.
 */
export function withPayeeAllowlist(client, payees) {
  const norm = (a) => (typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) ? a.toLowerCase() : String(a || "").trim());
  const allowed = new Set((payees || []).map(norm).filter(Boolean));
  if (!allowed.size) throw new Error("withPayeeAllowlist: at least one payee address is required");
  const orig = client.createPaymentPayload.bind(client);
  client.createPaymentPayload = (paymentRequired) => {
    const list = Array.isArray(paymentRequired?.accepts) ? paymentRequired.accepts : [];
    const picked = list.filter((a) => allowed.has(norm(a?.payTo)));
    if (!picked.length) {
      throw new Error(`payee allowlist refused this quote: the seller asks to be paid at [${listed(list.map((a) => a?.payTo), shownPayee)}], none of which is allowlisted`);
    }
    return orig({ ...paymentRequired, accepts: picked });
  };
  return client;
}

export default Agent402;
