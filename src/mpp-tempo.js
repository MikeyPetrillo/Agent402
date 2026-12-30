// Tempo support for MPP — a SECOND, independent settlement path alongside
// mpp-shim.js's "evm" translation. Tempo (tempoxyz, Stripe+Paradigm-backed,
// EVM chain id 4217, live mainnet since 2026-03) is MPP's own native payment
// method, built on TIP-1034/TIP-20 primitives that are NOT EIP-3009 — so it
// cannot be translated into our existing x402 PAYMENT-SIGNATURE header the
// way "evm" (Base/Celo) is. No x402 facilitator anywhere supports Tempo
// (checked against docs.x402.org's own network-support page, 2026-08-17), so
// "add a RAILS chain + a facilitator client" — the pattern used for every
// other rail — is not available here.
//
// Instead this rides Tempo's own hosted MPP relay (api.tempo.xyz's
// /v1/mpp/validate + /v1/mpp/broadcast, exposed by mppx's `tempo.charge({
// relay })`), which splits cleanly into a non-mutating `validate` and a
// separate terminal `broadcast` — the same "check first, commit only after
// the handler succeeds" shape as @x402/express's own settlement-ordering
// invariant (see the "x402 settlement ordering" note in CLAUDE.md). We never
// hold a Tempo signing key: the relay broadcasts on our behalf, we only
// supply a receiving address.
//
// A buyer whose connection closes before the handler's answer could be sent
// is not broadcast while the run holds a hang-up forgiveness ticket
// (src/hangup-settlement.js): the gate checks for it after the handler and
// before the broadcast, answers 499, and keeps the credential spent so it
// cannot buy a second run. Without a ticket, and for a close that lands while
// the broadcast itself is in flight, the charge goes through and server.js
// books it as owed in the refund ledger.
//
// Two credential kinds pay (credential.payload.type): "transaction" (PULL, a
// signed transaction the relay broadcasts after the handler, as above) and
// "hash" (PUSH, a transfer the buyer already sent). A push transfer is on
// chain before the request arrives, so the gate finalizes it BEFORE the
// handler and every undelivered answer on it is booked as owed.
//
// Scope: the one-shot `tempo.charge()` method only. Tempo also has a
// stateful session/channel protocol (TIP-1034, for pay-per-token streaming)
// — deliberately out of scope here; see the approved plan.
import { pushAll } from "./spread-safe.js";
import { readJsonCapped } from "./capped-body.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { chargeWaived } from "./charge-waiver.js";
import { randomBytes } from "node:crypto";
import { mppProblem, markMppProblem, sendMppProblem } from "./mpp-problem.js";
import { installPushRefusalBody } from "./push-refusal-body.js";
import { Challenge, Errors, Method } from "mppx";
import { readCredential, canonicalCredential } from "./mpp-credential.js";
import { receiptHeader as tempoReceiptHeader, txFromReceiptHeader as tempoTxFromReceiptHeader } from "./mpp-receipt.js";
import { tempo } from "mppx/server";
import { mppxReplayStore } from "./mppx-store.js";
import { mppChallengesSuppressed, clientFingerprint } from "./mpp-fallback.js";
import { TxEnvelopeTempo, SignatureEnvelope, KeyAuthorization, AccountConfig } from "ox/tempo";
import { encodeFunctionData, decodeFunctionResult } from "viem";
import { Abis, Addresses } from "viem/tempo";
import { chargeCancelledForClientGone, markSettleSent, onResponseEnd, CLIENT_GONE_TEXT } from "./hangup-settlement.js";
import { tempoPushSender, tempoPushTransfer } from "./tempo-confirm.js";
import { syncWindowRefusalOf } from "./slow-sync-window.js";
import { sharedClaimRequired } from "./replay-topology.js";
import { usdToBaseUnits, usdToTokenDecimalString, baseUnitsToDecimalString } from "./base-units.js";
import { challengeKindOf, challengeKindRefusal } from "./challenge-kind.js";
import { drainSignal } from "./drain-abort.js";
import { screenAddresses, screenFunding, sanctionsScreenStatus, maskAddress as maskOne, TEMPO_SCREEN_REFUSED_DETAIL, TEMPO_SCREEN_REFUSED_HINT } from "./sanctions-screen.js";
import { recordSanctionsEvent, recordSanctionsAggregate } from "./sanctions-events.js";
import { relayPayerScreen } from "./payer-screen-rails.js";
import { blockedWalletAmong, WALLET_BLOCKED_DETAIL } from "./wallet-blocklist-extra.js";
import { Secp256k1 } from "ox";
import { lateWatchKey } from "./tempo-late-watches.js";
import { SETTLE_FAULT, tempoRefusalFault } from "./settle-fault.js";
import { markCoveredRunSettled } from "./inflight-cover.js";
import { noteTempoMultisigSettled, withdrawTempoMultisigProof, tempoMultisigProven } from "./rail-cover.js";
import { presentRunWindow } from "./evm-validity.js";
import { challengeLifeShortfall, challengeLifeReason, presentChallengeWindow, transactionLifeReason, tempoDefaultRunSeconds, CAPTURE_ALLOWANCE_SECONDS, TEMPO_BROADCAST_ALLOWANCE_SECONDS, TEMPO_SPONSORED_BROADCAST_ALLOWANCE_SECONDS } from "./challenge-life.js";
import { createCallerPlaces } from "./caller-places.js";
import { IN_PROCESS_CALLER, ANONYMOUS_CALLER } from "./dispatch-caller.js";
import { limiterKey } from "./rate-limit.js";
import { createCutRuns } from "./tempo-cut-runs.js";
import { chargeSponsorAccount, chargeSponsorPolicy, isSponsoredChallengeRequest, sponsorChargeFor, runWithSponsorContext, runSponsoredBroadcast, withholdSponsorshipForCurrentClient, withSponsorBooking, PATH_USD_ADDRESS as SPONSOR_FEE_TOKEN } from "./tempo-charge-sponsor.js";
import { signingHalted } from "./signing-halt.js";
import { TEMPO_USDC_E_ADDRESS, TEMPO_OUSD_ADDRESS, tempoCurrencyList, tempoTokenLabel } from "./tempo-currencies.js";
import { isChargeableAnswer } from "./chargeable-answer.js";

const DEFAULT_DECIMALS = 6; // the decimals() of USDC.e, pathUSD and OUSD on Tempo mainnet (read from each token contract 2026-12-25)

// Tempo mainnet (EVM chain id 4217) — mppx `defaults.chainId.mainnet`. Rides
// every challenge as `methodDetails.chainId` so a client with an
// `expectedChainId` pin can refuse a mismatch, and so the relay is never left
// to guess which network a credential targets.
const TEMPO_MAINNET_CHAIN_ID = 4217;

function envRecipient() {
  return process.env.TEMPO_RECIPIENT_ADDRESS || process.env.WALLET_ADDRESS || "";
}
// TEMPO_CURRENCY is a CSV of TIP-20 token addresses or names; ONE tempo/charge
// challenge is minted per entry, in order, and a stock mppx client pays the
// FIRST tempo challenge it can (it does not check balances across challenges,
// and auto-swap is off by default), so put the currency your buyers hold
// first. Measured 2026-08-18: 138 of 141 mpp.dev registry sellers quote
// USDC.e (0x20C0…8b50, mppx's own mainnet default) and PathUSD is mppx's
// TESTNET default - so the ecosystem's wallets hold USDC.e.
// The names `usdc`, `pathusd` and `ousd` stand for their addresses
// (src/tempo-currencies.js). Unset, the list is USDC.e then OUSD
// (TEMPO_DEFAULT_CURRENCY): OUSD after USDC.e, not first, since a stock
// client pays the first challenge and buyers that hold OUSD pick its
// challenge wherever it sits. Until 2.29.15 the unset value read as PathUSD
// alone; an operator who wants that writes TEMPO_CURRENCY=pathusd.
export { TEMPO_USDC_E_ADDRESS, TEMPO_OUSD_ADDRESS };
function envCurrencies() {
  return tempoCurrencyList(process.env);
}
/** The labels of the Tempo tokens this server's challenges name, in order
 *  (TEMPO_CURRENCY, or its default): what copy says a Tempo payment takes. */
export function tempoCurrencyLabels() { return envCurrencies().map((a) => tempoTokenLabel(a) || a); }
/** The same, as a phrase: "USDC.e or OUSD". */
export function tempoCurrencyPhrase(joiner = " or ") { return tempoCurrencyLabels().join(joiner); }
function envCurrency() {
  return envCurrencies()[0];
}
function envDecimals() {
  const n = Number(process.env.TEMPO_DECIMALS);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_DECIMALS;
}

/** Rollout switch — mirrors MPP_SECRET_KEY's own env-gated-no-op posture.
 *  Call-time read, never cached, like every other rollout knob in this repo.
 *  Currency has a default (USDC.e then OUSD) so only the key and a
 *  receiving address are required. */
export function tempoEnabled() {
  return tempoConfigured() && (tempoSettlementMode() === "relay" || sanctionsScreenStatus() !== "missing");
}
/** The configuration half of tempoEnabled: a relay key or direct mode, and a
 *  receiving address. Decides whether the gate and the challenge appender
 *  mount at boot. tempoEnabled adds the runtime half: in direct mode no tempo
 *  challenge is offered while the payment-party screen
 *  (src/sanctions-screen.js) has no list loaded, so the method comes and goes
 *  with the list while the gate stays mounted and refuses (screen-unavailable,
 *  503, nothing charged) anything presented meanwhile. */
export function tempoConfigured() {
  const set = !!((process.env.TEMPO_API_KEY || tempoSettlementMode() === "direct") && envRecipient());
  if (set && tempoWithheldOnTestnet()) { warnTestnetOnce(); return false; }
  return set;
}
// A tempo/charge challenge names Tempo MAINNET (chain 4217) and is settled in
// real dollar tokens. A server whose own NETWORK is a testnet takes test
// money on every other rail, so there the Tempo method stays off unless the
// operator opts in with TEMPO_ON_TESTNET=on: a buyer trying a test server is
// never asked for a mainnet payment by default.
const TESTNET_NETWORKS = new Set(["base-sepolia"]);
/** True when NETWORK is a testnet and TEMPO_ON_TESTNET is not `on`. */
export function tempoWithheldOnTestnet(env = process.env) {
  return TESTNET_NETWORKS.has(String(env.NETWORK || "base").trim().toLowerCase()) && String(env.TEMPO_ON_TESTNET || "").trim().toLowerCase() !== "on";
}
let testnetWarned = false;
function warnTestnetOnce() {
  if (testnetWarned) return;
  testnetWarned = true;
  console.warn(`[mpp-tempo] Tempo is configured but NOT offered: NETWORK=${process.env.NETWORK} is a testnet and a tempo/charge challenge is a Tempo mainnet (chain 4217) payment in real funds. Set TEMPO_ON_TESTNET=on to offer it anyway.`);
}
/** How a Tempo credential is checked and settled. "relay" (default): Tempo's
 *  hosted relay validates and broadcasts it (/v1/mpp/validate, /v1/mpp/broadcast).
 *  "direct" (TEMPO_RELAY=off): mppx verifies the signed transaction itself,
 *  simulates it against the chain and broadcasts it over the public Tempo RPC;
 *  the HMAC route binding, the amount and recipient checks and the chain-truth
 *  confirm are the same either way. Call-time read, like every rollout knob. */
export function tempoSettlementMode() {
  return String(process.env.TEMPO_RELAY || "").trim().toLowerCase() === "off" ? "direct" : "relay";
}
/** Our own Tempo payTo, or null when the tempo method is not enabled - the
 *  MPP leaderboard ranks it as "this server" (self-flagged) so we are held
 *  to the same on-chain measure as everyone else. */
export function tempoSelfRecipient() {
  return tempoEnabled() && /^0x[0-9a-fA-F]{40}$/.test(envRecipient()) ? envRecipient() : null;
}

/** Discovery-surface accessor: the currency/decimals a Tempo challenge would
 *  actually use, for machine-readable metadata (x-payment-info, etc.) that
 *  wants to advertise the tempo method without duplicating the currency
 *  default/env-override logic. Returns null when disabled — callers must
 *  never advertise a method nobody can settle. */
export function tempoDiscoveryInfo() {
  if (!tempoEnabled()) return null;
  return { currency: envCurrency(), currencies: envCurrencies(), decimals: envDecimals() };
}

// Relay error visibility. mppx's Relay.js (node_modules/mppx/dist/tempo/
// server/Relay.js) throws a bare, argument-less failure() whenever
// /v1/mpp/validate or /v1/mpp/broadcast answers non-2xx — the response body
// is discarded before we ever see it, and Tempo's relay puts its actual
// verdict THERE on non-2xx (`{"error":{"code":"api_key_invalid",...}}`,
// 401/403 for key/scope problems, 400 for a malformed credential; measured
// against the live relay 2026-08-18). `.details.code` only ever populates on
// a 2xx-with-success:false, so three straight live rejections logged
// "details=(none)" and nothing distinguished "our key lacks mpp:write" from
// "the credential is bad". Relay.configure accepts its own `fetch`, so we
// hand it one that records any non-2xx relay response — and any 2xx that
// carries success:false, whose `message` mppx also drops — into the CURRENT
// request's trace (AsyncLocalStorage — concurrent buyers never see each
// other's errors) and otherwise passes the response through untouched. It
// reads a CLONE, so the SDK's own body read is unaffected, and it never
// changes the accept/reject decision, which stays with Method.validate/
// broadcastCredential. This replaces an earlier temporary double-request
// probe (same information, one relay round trip instead of two).
const relayTrace = new AsyncLocalStorage();

// Bounded relay retry (2026-09-24). Relay calls have hit UND_ERR_CONNECT_TIMEOUT
// (undici's 10 s connect bound) and ended in a bare 402 after 10-22 s.
//   - VALIDATE is non-mutating, so ANY transport failure, a per-attempt
//     timeout, or a 502/503/504 is retried, up to TEMPO_RELAY_VALIDATE_ATTEMPTS
//     (default 2, max 3), each attempt bounded by TEMPO_RELAY_VALIDATE_TIMEOUT_MS.
//   - BROADCAST moves money, so it is retried ONCE and only for a failure that
//     provably happened before the request left this process: a connect-phase
//     error (the TCP/TLS connection was never established, so the relay never
//     saw the bytes). mppx also sends an idempotency-key on every broadcast. Any
//     other broadcast failure keeps today's path: chain-truth confirm, then 402.
const CONNECT_PHASE_CODES = new Set(["UND_ERR_CONNECT_TIMEOUT", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"]);
function transportCode(e) {
  return String(e?.cause?.code || e?.code || e?.cause?.cause?.code || e?.name || "");
}
// A failure of OUR request that carries no answer about the credential: a
// connection or DNS error, a reset, our own time limit, or an HTTP error from
// the node we read (viem's HttpRequestError). A JSON-RPC error the node sent
// back (RpcRequestError, a revert) is an answer and is not this.
const OWN_TRANSPORT_CODES = new Set([...CONNECT_PHASE_CODES, "ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CLOSED"]);
const OWN_TRANSPORT_NAMES = new Set(["TimeoutError", "AbortError", "HttpRequestError", "SocketClosedError", "WebSocketRequestError"]);
/** True when `e`, or an error on its cause chain, is our own transport
 *  failure (exported for tests). Reads at most eight links. */
export function isOwnTransportError(e) {
  const seen = new Set();
  const queue = [e];
  for (let i = 0; i < 8 && queue.length; i++) {
    const x = queue.shift();
    if (!x || typeof x !== "object" || seen.has(x)) continue;
    seen.add(x);
    if (OWN_TRANSPORT_NAMES.has(String(x.name || ""))) return true;
    if (OWN_TRANSPORT_CODES.has(String(x.code || ""))) return true;
    if (x instanceof TypeError && String(x.message || "") === "fetch failed") return true;
    if (Array.isArray(x.errors)) pushAll(queue, x.errors.slice(0, 3));
    queue.push(x.cause);
  }
  return false;
}
/** True when a fetch failure provably happened before any request bytes were
 *  sent (exported for tests). */
export function isConnectPhaseError(e) {
  return CONNECT_PHASE_CODES.has(String(e?.cause?.code || "")) || CONNECT_PHASE_CODES.has(String(e?.code || "")) || CONNECT_PHASE_CODES.has(String(e?.cause?.cause?.code || ""));
}
function validateAttempts() {
  const n = Number(process.env.TEMPO_RELAY_VALIDATE_ATTEMPTS);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 3) : 2;
}
function validateTimeoutMs() {
  const n = Number(process.env.TEMPO_RELAY_VALIDATE_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 6000;
}
function pathOf(input) {
  try { return new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname; } catch { return ""; }
}

const IDEMPOTENCY_POLICY_RE = /validBefore.*within one hour/i;
function headerEntries(headers) {
  if (!headers) return [];
  if (typeof headers.entries === "function") return [...headers.entries()];
  return Object.entries(headers);
}
function hasIdempotencyKey(headers) {
  return headerEntries(headers).some(([k]) => String(k).toLowerCase() === "idempotency-key");
}
function withoutIdempotencyKey(headers) {
  return Object.fromEntries(headerEntries(headers).filter(([k]) => String(k).toLowerCase() !== "idempotency-key"));
}
/** True when a 2xx broadcast answer is the relay refusing the idempotency key
 *  itself (policy_denied: validBefore more than one hour out). */
export async function isIdempotencyPolicyRefusal(res) {
  try {
    const j = JSON.parse(await res.clone().text());
    return j?.success === false && j?.error?.code === "policy_denied" && IDEMPOTENCY_POLICY_RE.test(String(j.error.message || ""));
  } catch { return false; }
}

async function relayFetch(input, init = {}) {
  const store = relayTrace.getStore();
  const path = pathOf(input);
  const isValidate = /\/v1\/mpp\/validate$/.test(path);
  const isBroadcast = /\/v1\/mpp\/broadcast$/.test(path);
  const maxAttempts = isValidate ? validateAttempts() : isBroadcast ? 2 : 1;
  const started = Date.now();
  let res;
  for (let attempt = 1; ; attempt++) {
    if (store) store.relayAttempts = attempt;
    try {
      const signals = [];
      if (init.signal) signals.push(init.signal);
      if (isValidate) signals.push(AbortSignal.timeout(validateTimeoutMs()));
      res = await globalThis.fetch(input, signals.length ? { ...init, signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals) } : init);
      if (isValidate && attempt < maxAttempts && (res.status === 502 || res.status === 503 || res.status === 504)) {
        try { await res.arrayBuffer(); } catch { /* drained */ }
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
      break;
    } catch (e) {
      const retryable = attempt < maxAttempts && (isValidate || (isBroadcast && isConnectPhaseError(e)));
      if (retryable) { await new Promise((r) => setTimeout(r, 200)); continue; }
      // The fetch itself failed — no HTTP verdict at all (socket closed by the
      // relay, reset, DNS, abort). mppx reports this as the same bare "Payment
      // verification failed" as a business rejection; the elapsed time is the
      // tell (a relay-side deadline closes the socket after a fixed wait).
      // Measured live 2026-08-18: broadcast=21816ms then this path.
      if (store) {
        store.networkError = true;
        store.connectPhase = isConnectPhaseError(e);
        store.relayError = `relay ${path || "?"} NETWORK ERROR after ${Date.now() - started}ms: ${String(transportCode(e) || e?.cause?.message || e?.message || e).slice(0, 160)} (attempts ${attempt})`;
      }
      throw e;
    }
  }
  // The relay refuses an idempotent broadcast whose transaction is valid for
  // longer than an hour (policy_denied, measured live 2026-10-09 on four outside
  // payments: the buyer's SDK signed a long validBefore, mppx always sends an
  // idempotency-key, the relay refused AFTER the handler ran). The refusal is
  // the key's, not the payment's: the same transaction is re-sent once without
  // the key. A retry is re-broadcasting bytes the chain dedupes by hash, so a
  // broadcast that in fact went through on the first call cannot be paid twice.
  if (isBroadcast && res.ok && hasIdempotencyKey(init.headers) && await isIdempotencyPolicyRefusal(res)) {
    const retried = await globalThis.fetch(input, { ...init, headers: withoutIdempotencyKey(init.headers) });
    if (store) store.policyRetried = true;
    console.log(`[mpp-tempo] broadcast refused for the idempotency key (validBefore over one hour); re-sent without it: HTTP ${retried.status}`);
    res = retried;
  }
  if (!store) return res;
  // The relay stamps every answer with a request id and asks for it when a
  // verdict needs their side's logs; keep it with the trace (the key rides
  // only in the request header, never here).
  try { store.requestId = res.headers.get("tempo-request-id") || null; } catch { store.requestId = null; }
  if (res.status >= 500 || res.status === 429 || res.status === 401 || res.status === 403) store.relayUnavailable = res.status;
  let body = "";
  try { body = (await res.clone().text()).replace(/\s+/g, " ").slice(0, 600); } catch { body = "(unreadable body)"; }
  // Non-2xx is always a verdict worth keeping. A 2xx is ALSO one when it says
  // success:false — mppx keeps only a fixed allowlist of `error.code` values
  // as `.details` and drops the message; a code outside it (the live relay
  // answers `code:"unknown"` with the real reason ONLY in `message`, e.g.
  // "Invalid transaction: no matching payment call found - amount: ...",
  // measured 2026-08-18) reaches us as a bare "Payment verification failed".
  let rejected2xx = false;
  if (res.ok) {
    try { const j = JSON.parse(body); rejected2xx = j && typeof j === "object" && (j.success === false || j.error != null); } catch { /* non-JSON 2xx: leave it */ }
  }
  if (!res.ok || rejected2xx) {
    let path = "";
    try { path = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname; } catch { /* unlabelled */ }
    store.relayError = `relay ${path || "?"} HTTP ${res.status} ${body}`;
  }
  return res;
}
/** Runs `fn` with a fresh relay trace and returns `[result, trace]` — the
 *  trace carries `.relayError` when the relay answered non-2xx inside `fn`. */
async function withRelayTrace(fn) {
  const trace = {};
  try {
    return [await relayTrace.run(trace, fn), trace];
  } catch (e) {
    if (e && typeof e === "object") e.__relayTrace = trace;
    throw e;
  }
}
function describeRelayFailure(e) {
  // A 2xx-with-success:false rejection rides `.details` (the relay's own
  // error code, e.g. insufficient_funds/invalid_payment/policy_denied); a
  // non-2xx answer rides the trace captured by relayFetch. Show whichever
  // exists; both missing means the failure happened before any relay call
  // (HMAC/expiry/shape) or the relay was unreachable.
  // The relay body leads: it is the part a truncated log line must keep.
  const detail = e?.details && typeof e.details === "object" && Object.keys(e.details).length ? JSON.stringify(e.details).slice(0, 200) : null;
  const raw = e?.__relayTrace?.relayError || null;
  const message = String(e?.message || e).slice(0, 200);
  return `${raw ? `${raw} ` : ""}${message}${detail ? ` details=${detail}` : ""}${!detail && !raw ? " (no relay verdict: failed before/without a relay round trip)" : ""}`;
}
/** The relay's own `error.message` from a 2xx success:false body kept on the
 *  trace, or null when the body is absent, non-JSON or carries none. */
function relayMessageOf(e) {
  const raw = String(e?.__relayTrace?.relayError || "");
  const at = raw.indexOf("{");
  if (at < 0) return null;
  try {
    const m = JSON.parse(raw.slice(at))?.error?.message;
    return typeof m === "string" && m.trim() ? m.replace(/\s+/g, " ").trim() : null;
  } catch { return null; }
}
/** The fields every relay refusal result carries besides error/reason/cls. */
function relayRefusalFields(e) {
  return { requestId: e?.__relayTrace?.requestId || null, relayMessage: relayMessageOf(e) };
}
/** The BUYER-facing reason: mppx's own message plus the relay's error CODE
 *  only. Never the raw relay body (`__relayTrace.relayError`) - that is an
 *  upstream response relayed verbatim into a public 402 problem document,
 *  and a relay that echoes our API key or account details in an error would
 *  hand it to every MPP buyer. describeRelayFailure (above) keeps the full
 *  trace for the operator log. (Leak audit 2026-08-19.) */
function buyerReason(e) {
  const code = e?.details && typeof e.details === "object" && typeof e.details.code === "string" ? e.details.code.slice(0, 60) : null;
  const message = String(e?.message || e || "Payment verification failed.").replace(/[\r\n]+/g, " ").slice(0, 120);
  return code ? `${message} (${code})` : message;
}

/** One reason class per relay / verify refusal, and the buyer-facing words for
 *  it. The raw relay body is READ here to pick the class (pattern match) and is
 *  never copied out: `detail` and `hint` are fixed strings from this table, so
 *  the buyerReason safety rule (no upstream body in a public 402) holds. The
 *  2026-09-20 first-session refusal said only "Payment verification failed"
 *  while the relay had said "memo is not bound to this challenge"; the buyer
 *  could not act on the first and could on the second. Exported for tests. */
export const TEMPO_REFUSAL_CLASSES = Object.freeze({
  // Our request to the relay did not complete: a connection or DNS error, or
  // our own time limit. Validation is non-mutating and claims nothing, so the
  // same credential can be presented again.
  "relay-unreachable": {
    kind: "internal-payment-error", status: 503, retryAfter: 5,
    detail: "This server's request to the Tempo payment relay did not complete (a connection error or this server's own time limit), so the credential was not checked and nothing was charged.",
    hint: "Retry the same request with the same credential in a few seconds. Nothing was broadcast.",
  },
  // Direct mode (no relay): our own read of the Tempo chain did not complete.
  "chain-unreachable": {
    kind: "internal-payment-error", status: 503, retryAfter: 5,
    detail: "This server's read of the Tempo chain did not complete (a connection error, an HTTP error from the node, or this server's own time limit), so the credential was not checked and nothing was charged.",
    hint: "Retry the same request with the same credential in a few seconds. Nothing was broadcast.",
  },
  // Transport-level only: the relay answered 5xx/429/401/403 or not at all.
  "relay-unavailable": {
    kind: "internal-payment-error", status: 503, retryAfter: 30,
    detail: "The Tempo payment relay did not accept this server's request (an HTTP error, not a verdict on the credential), so the credential was not checked and nothing was charged.",
    hint: "Retry shortly, or pay over another method offered in the WWW-Authenticate header (x402 USDC or MPP evm/charge).",
  },
  // The relay answered 2xx with its own `temporarily_unavailable` code: one of
  // its dependencies (address screening, for one) could not run. The relay
  // says the same credential may be re-presented. tempoRefusalProblem puts
  // the relay's own message, addresses masked, into `detail`.
  "relay-dependency-unavailable": {
    kind: "internal-payment-error", status: 503, retryAfter: 30,
    detail: "The Tempo payment relay reported one of its own dependencies temporarily unavailable, so the credential was not checked and nothing was charged.",
    hint: "Re-present the same credential shortly (the relay says it may be retried as is), or pay over x402 USDC or MPP evm on Base from the WWW-Authenticate header; both remain available.",
  },
  "memo-unbound": {
    kind: "verification-failed", status: 402,
    detail: "The transfer's memo is not bound to this challenge: it must carry this server's realm fingerprint and a value derived from the challenge id you are paying.",
    hint: "Sign against the tempo challenge in the 402 you were just issued (realm agent402.tools). A challenge fetched earlier, one from another origin, or a hand-built memo will not match. Request the resource again and pay the fresh challenge.",
  },
  "transfer-mismatch": {
    kind: "verification-failed", status: 402,
    detail: "The signed transaction does not contain a transfer of exactly the challenge amount, in the challenge currency, to the challenge recipient.",
    hint: "Pay request.amount (base units) of request.currency to request.recipient exactly as the challenge states; do not round the amount or pay in another token.",
  },
  "insufficient-funds": {
    kind: "verification-failed", status: 402,
    detail: "The paying wallet does not hold enough of the challenge currency on Tempo (chain 4217) to cover the amount and fee.",
    hint: "Fund the wallet with the challenge currency (USDC.e) on Tempo mainnet, or pay over another method in the WWW-Authenticate header.",
  },
  expired: {
    kind: "payment-expired", status: 402,
    detail: "The credential's validity window closed before it could be checked.",
    hint: "Request the resource again and send the signed credential promptly; do not reuse a credential signed earlier.",
  },
  replay: {
    kind: "invalid-challenge", status: 402,
    detail: "This credential or its transaction was already used.",
    hint: "Request the resource again for a fresh challenge and sign a new credential; a credential pays for one request only.",
  },
  "simulation-failed": {
    kind: "verification-failed", status: 402,
    detail: "The signed transaction failed simulation on Tempo, so it would not settle.",
    hint: "Check the wallet's balance and that the transaction pays the challenge exactly, then pay a fresh challenge.",
  },
  // Direct mode (src/sanctions-screen.js): an address party to this
  // payment (the source, the signer, the fee payer, the recipient, any
  // address the transaction's calls name) is on the OFAC SDN list, or a
  // recent sender of funds to the payer is (the one-hop funding check).
  // Checked before verification and the exact match again before the broadcast.
  // The same answer refuses a subscription's first payment when its paying
  // wallet is screened out (src/mpp-subscriptions.js, in either mode), and,
  // in relay mode, a credential whose payer address is listed
  // (src/payer-screen-rails.js).
  "screen-rejected": {
    kind: "verification-failed", status: 402,
    detail: TEMPO_SCREEN_REFUSED_DETAIL,
    hint: TEMPO_SCREEN_REFUSED_HINT,
  },
  // A wallet this server blocked (WALLET_BLOCKLIST, or at run time for a
  // reported child-safety event): refused on every rail that names a payer,
  // as the x402 settle hook refuses it. Nothing is charged.
  "wallet-blocked": {
    kind: "verification-failed", status: 403,
    detail: WALLET_BLOCKED_DETAIL,
    hint: "This server does not accept payments from this wallet.",
  },
  // Relay mode, a PUSH credential: the chain read of the transfer's sender
  // (the payer the screen reads) did not answer after the relay confirmed
  // the transfer. Retryable; the transfer is not claimed, and it is put on
  // the late-watch record so a transfer no retry claims before its challenge
  // expires is booked as owed then (unreadPushProblem, sweepLateWatches).
  "payer-unreadable": {
    kind: "internal-payment-error", status: 503, retryAfter: 5,
    detail: "This server reads the sender of a Tempo push transfer from the chain to screen it before accepting the payment, and that read did not answer.",
    hint: "Retry the same request with the same credential shortly; do not pay again.",
  },
  // Direct mode only: the screen has no list loaded, so no payment address
  // can be checked and none is accepted. Retryable; nothing charged.
  "screen-unavailable": {
    kind: "internal-payment-error", status: 503, retryAfter: 60,
    detail: "This server screens the addresses of a Tempo per-call payment against the OFAC SDN list before accepting it, and the list is not loaded right now, so the credential was not checked and nothing was charged.",
    hint: "Retry shortly, or pay over another method offered in the WWW-Authenticate header (x402 USDC or MPP evm/charge).",
  },
  // A fee-sponsored challenge's credential this server will not co-sign: a
  // sender the gate cannot prove (src/tempo-charge-sponsor.js), or outbound
  // signing halted. Before any claim or handler; the fresh challenge in the
  // same 402 has the buyer pay its own network fee.
  "fee-sponsor-declined": {
    kind: "verification-failed", status: 402,
    detail: "This server did not pay the Tempo network fee for this credential (the transaction's sender is not one its signature proves, or fee sponsorship is paused), so nothing was charged.",
    hint: "Pay the fresh tempo challenge in this 402: it has your wallet pay its own network fee.",
  },
  "policy-denied": {
    kind: "verification-failed", status: 402,
    detail: "The Tempo relay declined this payment under its own policy.",
    hint: "Pay over another method offered in the WWW-Authenticate header.",
  },
  unknown: {
    kind: "verification-failed", status: 402,
    detail: "Payment verification failed.",
    hint: "Request the resource again and pay the fresh challenge; if it keeps failing, pay over another method in the WWW-Authenticate header.",
  },
});

export function classifyTempoRefusal(e) {
  const trace = e?.__relayTrace || {};
  const code = e?.details && typeof e.details === "object" && typeof e.details.code === "string" ? e.details.code : "";
  const raw = String(trace.relayError || "");
  const text = `${String(e?.message || "")} ${code} ${raw}`.toLowerCase();
  // mppx (0.13.5+) names a spent payment itself: a hash or proof already
  // claimed, one a concurrent request holds, or a settled transfer whose memo
  // is bound to another challenge. Its HTTP transport answers that 403 with no
  // challenge; this gate keeps its own refusal classes: "replay" for a claimed
  // hash, and "memo-unbound" (as before the error existed) for a settled
  // transfer bound to another challenge, so the push path still books that
  // transfer as owed instead of treating it as one it already paid for.
  if (e?.name === "CredentialReplayedError" || e instanceof Errors.CredentialReplayedError) {
    return /memo is not bound/.test(text) ? "memo-unbound" : "replay";
  }
  // The library's own verdict that the transfer was already counted, in the
  // other forms it comes in: mppx 0.24.3 names a mined retry of this server's
  // own broadcast with VerificationFailedError (the same reason words), and
  // the relay names it by code (already_used, kept in `.details`). Read from
  // the library's error alone, never the relay trace's text, and before the
  // network-error branch: a request that also met a relay network error is
  // not answered "not checked, nothing was charged" for a transfer counted.
  if (code === "already_used" || ((e?.name === "VerificationFailedError" || e instanceof Errors.VerificationFailedError) && /has already been used/i.test(String(e?.message || "")))) return "replay";
  if (trace.networkError) return "relay-unreachable";
  if (trace.relayUnavailable) return "relay-unavailable";
  // Our own read failed with no answer in it (direct mode reads the chain
  // itself). Read before any word: viem's message carries the request body,
  // whose validBefore once read as an expired credential.
  if (isOwnTransportError(e)) return "chain-unreachable";
  // mppx keeps this code in `.details` (with retry: same_credential); the
  // text match covers a body whose code mppx dropped.
  if (code === "temporarily_unavailable" || /temporarily[ _]unavailable/.test(text)) return "relay-dependency-unavailable";
  if (/memo is not bound/.test(text)) return "memo-unbound";
  if (/already[ _]used|already been used|already been submitted|nonce too low/.test(text)) return "replay";
  if (/insufficient[ _]funds|insufficient balance|exceeds balance/.test(text)) return "insufficient-funds";
  if (/\bexpired\b|validbefore|valid before/.test(text)) return "expired";
  if (/no matching (payment call|transfer)/.test(text)) return "transfer-mismatch";
  if (/simulation[ _]failed|reverted/.test(text)) return "simulation-failed";
  if (/policy[ _]denied|screen[ _]rejected/.test(text)) return "policy-denied";
  return "unknown";
}

// The only relay text a buyer ever reads: a plain-prose sentence (letters,
// spaces, sentence punctuation), such as the relay naming which of its
// dependencies is down. A message carrying anything else (a digit, a bracket,
// a code, an identifier) is not quoted and the fixed detail stands.
const RELAY_PROSE = /^[A-Za-z][A-Za-z ,.'-]{0,159}$/;
export function quotableRelayMessage(message) {
  const s = String(message || "").trim();
  return RELAY_PROSE.test(s) ? s : null;
}

/** The problem document for a refusal class. The class also rides in
 *  `details.reason` so a client can switch on it without parsing prose.
 *  `relayMessage` (the relay's own `error.message`) is quoted inside the
 *  detail only for relay-dependency-unavailable and only when it is plain
 *  prose (quotableRelayMessage): it is the relay naming which of its
 *  dependencies is down, which the buyer can act on, and that class never
 *  carries a verdict on the credential. */
// A PUSH credential (payload type "hash") names a transfer the buyer already
// sent, so a 503 that checked nothing cannot say "nothing was charged" or
// "nothing was broadcast"; nor can it say the transfer is final, since the
// chain was not read. The transfer was not claimed, so once final it still
// pays for this request when the same credential is sent again. Exported for
// tests.
export const TEMPO_PUSH_NOT_CHECKED = Object.freeze({
  tail: ", so the transfer this credential names was not checked. It has not been claimed, so once final it still pays for this request.",
  hint: "Retry the same request with the same credential shortly; do not pay again.",
});
/** The 503 for a push whose sender could not be read (payer-unreadable):
 *  not claimed, still payable by the same credential until its challenge
 *  expires, and (`watched`: the late-watch record holds it) read again then
 *  and recorded as owed when nothing claimed it. Never "not charged". */
export function unreadPushProblem({ watched = false, expires = null } = {}) {
  const c = TEMPO_REFUSAL_CLASSES["payer-unreadable"];
  const until = `until the challenge expires${expires ? ` (${expires})` : ""}`;
  const next = watched
    ? ` If no request claims it by then, its sender is read from the chain again and the transfer is recorded as owed to the sending wallet and repaid after on-chain proof, unless that wallet is on the OFAC SDN list.`
    : " It is not yet on record here, so send the same request again with the same credential before then.";
  return mppProblem(c.kind, `${c.detail} The transfer this credential names has not been claimed; ${until} the same credential still pays for this request.${next}`, { status: c.status, hint: c.hint, details: { reason: "payer-unreadable", transferClaimed: false, ...(watched ? { owedIfUnclaimed: true } : {}) } });
}
export function tempoRefusalProblem(cls, fallbackReason, { relayMessage = null, push = false, watched = false, expires = null } = {}) {
  if (cls === "payer-unreadable" && push) return unreadPushProblem({ watched, expires });
  const c = TEMPO_REFUSAL_CLASSES[cls] || TEMPO_REFUSAL_CLASSES.unknown;
  let detail = c.detail;
  if (cls === "unknown" && fallbackReason) detail = `Payment verification failed: ${String(fallbackReason).slice(0, 160)}`;
  else if (cls === "relay-dependency-unavailable") {
    const said = quotableRelayMessage(relayMessage);
    if (said) detail = `The Tempo payment relay reported one of its own dependencies temporarily unavailable ("${said}"), so the credential was not checked and nothing was charged.`;
  }
  const reason = cls in TEMPO_REFUSAL_CLASSES ? cls : "unknown";
  if (push && c.status === 503) {
    const pushDetail = detail.replace(/, so the credential was not checked and nothing was charged\.$/, TEMPO_PUSH_NOT_CHECKED.tail);
    return mppProblem(c.kind, pushDetail === detail ? `${detail.replace(/\.$/, "")}${TEMPO_PUSH_NOT_CHECKED.tail}` : pushDetail, { status: c.status, hint: TEMPO_PUSH_NOT_CHECKED.hint, details: { reason, transferClaimed: false } });
  }
  return mppProblem(c.kind, detail, { status: c.status, hint: c.hint, details: { reason, charged: false } });
}

// Operator log line for EVERY refused Tempo credential: reason class, route,
// amount, timings and the relay's request id. Never the payer address, any
// credential material or the api key; the relay's own words
// (describeRelayFailure, relay body first) ride along with addresses masked.
function maskAddresses(s) {
  return String(s || "").replace(/did:pkh:[^\s"']+/gi, "did:pkh:<masked>").replace(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g, "0x<addr>");
}
function redactApiKey(s) {
  const key = String(process.env.TEMPO_API_KEY || "");
  return key.length >= 8 ? String(s || "").split(key).join("<api-key>") : String(s || "");
}
export function logTempoRefusal(req, { cls, amountAtomic = null, timings = {}, detail = "", requestId = null } = {}) {
  const t = Object.entries(timings).filter(([, v]) => Number.isFinite(v)).map(([k, v]) => `${k}=${v}ms`).join(" ");
  const rid = requestId ? ` relayRequestId=${String(requestId).replace(/[^\w.:-]/g, "").slice(0, 80)}` : "";
  const line = `[mpp-tempo] refused class=${cls} route="${req?.method || "?"} ${req?.path || "?"}" amount=${amountAtomic == null ? "?" : String(amountAtomic)}${t ? ` ${t}` : ""}${rid}${detail ? ` detail=${maskAddresses(redactApiKey(detail)).slice(0, 600)}` : ""}`;
  console.warn(line);
  return line;
}

// The configured Method.Server is cheap to hold but not free to rebuild per
// request; memoize it, keyed on the config values that actually shape it so
// an env change (redeploy-time only, never mid-process) rebuilds cleanly.
// Since mppx 0.12 `tempo.charge()` returns an ORDERED GROUP of methods, one
// per entry in `currencies` (all name "tempo", intent "charge"). Each mints its
// own currency's challenge; validate/broadcast dispatch to the first method of
// the group and read the currency from the credential's (HMAC-verified)
// challenge, so any member settles any of our currencies. Every member shares
// one replay store (src/mppx-store.js): redis-backed when REDIS_URL is set, so
// a hash one replica claimed is refused on every other.
let cachedMethod = null;
let cachedKey = "";

/** @internal test hook: whether the configured method routes through the relay. */
export function _tempoMethodUsesRelay() { tempoMethod(); return tempoSettlementMode() === "relay" && cachedMethodUsesRelay; }
let cachedMethodUsesRelay = false;
function tempoMethod() {
  const mode = tempoSettlementMode();
  const key = `${mode}|${process.env.TEMPO_API_KEY || ""}|${envRecipient()}|${envCurrencies().join(",")}|${envDecimals()}|${process.env.TEMPO_API_BASE_URL || ""}`;
  if (cachedMethod && cachedKey === key) return cachedMethod;
  cachedMethod = tempo.charge({
    currencies: envCurrencies(),
    decimals: envDecimals(),
    recipient: envRecipient(),
    store: mppxReplayStore(),
    ...(mode === "relay" ? { relay: {
      apiKey: process.env.TEMPO_API_KEY,
      fetch: relayFetch,
      ...(process.env.TEMPO_API_BASE_URL ? { apiBaseUrl: process.env.TEMPO_API_BASE_URL } : {}),
    } } : {}),
  });
  cachedKey = key;
  cachedMethodUsesRelay = mode === "relay";
  return cachedMethod;
}

// The fee-sponsored method group (src/tempo-charge-sponsor.js): the same
// currencies and recipient, settled by this server itself over TEMPO_RPC_URL
// whatever TEMPO_RELAY says (a relay cannot co-sign with our key), with the
// subscription gas sponsor as fee payer, fees in PathUSD, mppx's per-transaction
// fee-payer policy, and every raw send booked before it leaves. Null while no
// sponsor key parses. Memoized like tempoMethod.
let cachedSponsorMethod = null;
let cachedSponsorKey = "";
function sponsorMethod() {
  const acct = chargeSponsorAccount();
  if (!acct) return null;
  const policy = chargeSponsorPolicy();
  const rpcUrl = String(process.env.TEMPO_RPC_URL || "https://rpc.tempo.xyz").trim();
  const key = `${acct.address}|${envRecipient()}|${envCurrencies().join(",")}|${envDecimals()}|${rpcUrl}|${policy.maxTotalFee}`;
  if (cachedSponsorMethod && cachedSponsorKey === key) return cachedSponsorMethod;
  let client = null;
  cachedSponsorMethod = tempo.charge({
    currencies: envCurrencies(),
    decimals: envDecimals(),
    recipient: envRecipient(),
    store: mppxReplayStore(),
    feePayer: acct,
    feePayerPolicy: policy,
    feeToken: SPONSOR_FEE_TOKEN,
    sponsorBudget: false,
    getClient: async () => {
      if (client) return client;
      const { createClient, http } = await import("viem");
      const { tempo: tempoChain } = await import("viem/tempo/chains");
      client = createClient({ chain: { ...tempoChain, experimental_preconfirmationTime: 500 }, transport: withSponsorBooking(http(rpcUrl, { timeout: 30_000 })) });
      return client;
    },
  });
  cachedSponsorKey = key;
  return cachedSponsorMethod;
}
/** Is this credential for a fee-sponsored challenge? (The HMAC binding is checked by the gate.) */
export function isSponsoredTempoCredential(authorizationHeader) {
  try { return isSponsoredChallengeRequest(readCredential(authorizationHeader)?.challenge?.request); } catch { return false; }
}

/** Mint an HMAC-bound `method: "tempo"` MPP challenge for a route's USD
 *  price. Returns null when the feature is disabled or a route has no
 *  parseable price — callers must never advertise a challenge nobody can
 *  actually settle. `secretKey` is the same MPP_SECRET_KEY the "evm" side
 *  already uses (one HMAC secret, not a second one to provision). */
/** The challenge metadata key mppx reads as the per-issuance nonce. */
export const TEMPO_CHALLENGE_NONCE_KEY = "_mpp_nonce";

/**
 * `amountBaseUnits` (an integer, as a bigint or a digit string) is the amount
 * in the token's base units, for a caller whose price is a whole number of
 * cents: it takes the place of `priceUsd`, and no floating-point price is
 * read. `meta` is a flat string map bound by the challenge HMAC beside the
 * nonce. `currencies` narrows or reorders the tokens for this one mint (only
 * tokens TEMPO_CURRENCY names are kept). `credentialHeader` names the request
 * header the credential comes back in ("Payment-Authorization"), for a
 * request whose Authorization header carries something else. `pullOnly` asks
 * for a signed transaction this server broadcasts, never a transfer the
 * buyer already sent.
 */
export function mintTempoChallenge({ priceUsd, amountBaseUnits = null, description, realm, secretKey, timeoutSeconds = 300, sponsored = false, meta = null, currencies = null, credentialHeader = null, pullOnly = false }) {
  if (!tempoEnabled()) return null;
  // No secret, no challenge: an HMAC over an empty key is a challenge anyone
  // can mint, and the inbound gate (checkTempoCredentialBinding) would then
  // have nothing to verify against. Same rollout switch as the evm shim.
  if (!secretKey) return null;
  const decimals = envDecimals();
  let exact = null;
  if (amountBaseUnits != null) {
    if (typeof amountBaseUnits !== "bigint" && !(typeof amountBaseUnits === "string" && /^[1-9][0-9]{0,30}$/.test(amountBaseUnits))) return null;
    exact = BigInt(amountBaseUnits);
    if (!(exact > 0n)) return null;
  }
  const amount = exact == null ? Number(priceUsd) : null;
  if (exact == null && (!Number.isFinite(amount) || amount <= 0)) return null;
  const extraMeta = {};
  if (meta != null) {
    if (typeof meta !== "object" || Array.isArray(meta)) return null;
    for (const [k, v] of Object.entries(meta)) {
      if (k === TEMPO_CHALLENGE_NONCE_KEY || typeof v !== "string") return null;
      extraMeta[k] = v;
    }
  }
  const offered = envCurrencies();
  const tokens = Array.isArray(currencies) ? currencies.map((c) => offered.find((o) => o.toLowerCase() === String(c).toLowerCase())).filter(Boolean) : offered;
  if (!tokens.length) return null;
  // Built through mppx's OWN challenge builder for this method
  // (Challenge.fromMethod -> the tempo/charge request schema), not a
  // hand-assembled `request` object, so the wire shape is byte-for-byte what
  // an mppx-native server emits: the schema takes a DECIMAL amount and emits
  // the base-units integer string ("0.001" -> "1000" at 6 decimals — the
  // format a real client needs; a decimal string on the wire made the client
  // throw "Cannot convert 0.001000 to a BigInt", caught live 2026-08-17),
  // DROPS `decimals` (a server-side parsing input, not a wire field), and
  // moves `chainId` under `methodDetails`. The first version of this
  // function assembled the request by hand and shipped `decimals` on the
  // wire with no `methodDetails.chainId` at all — a shape the SDK's own
  // builder never produces. Only the fields the SDK's request() hook would
  // add are supplied here: chainId (fixed — Tempo mainnet 4217, mppx's
  // `defaults.chainId.mainnet`); there is no local feePayer, so none is set
  // and the buyer pays their own fee, exactly as the hook would resolve it.
  // A sponsored challenge (src/tempo-charge-sponsor.js decides, per request)
  // asks for a fee-sponsored transaction: this server co-signs as fee payer.
  const sponsorGroup = sponsored ? sponsorMethod() : null;
  const group = sponsorGroup || tempoMethod();
  const challenges = tokens.map((currency) => Challenge.fromMethod(group[offered.indexOf(currency)] || group[0], {
    realm,
    expires: new Date(Date.now() + timeoutSeconds * 1000),
    ...(credentialHeader ? { header: credentialHeader } : {}),
    // A per-issuance nonce, bound by the challenge HMAC, as an mppx server
    // issues one (mppx 0.22+ refuses a push or proof credential for a
    // challenge without it): each offer is its own challenge.
    meta: { ...extraMeta, [TEMPO_CHALLENGE_NONCE_KEY]: randomBytes(16).toString("base64url") },
    request: {
      amount: exact == null ? usdToTokenDecimalString(amount, decimals) : baseUnitsToDecimalString(exact, decimals),
      chainId: TEMPO_MAINNET_CHAIN_ID,
      currency,
      decimals,
      recipient: envRecipient(),
      ...(sponsorGroup ? { feePayer: true } : {}),
      ...(pullOnly ? { supportedModes: ["pull"] } : {}),
      ...(description ? { description: String(description).slice(0, 200) } : {}),
    },
    secretKey,
  }));
  return challenges.map((c) => Challenge.serialize(c)).join(", ");
}

// secp256k1's group order n, and n/2: a signature with s above n/2 is the
// malleated twin of the low-s one that every standard signer emits.
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_N = SECP256K1_N >> 1n;
export const TEMPO_HIGH_S_REASON = "transaction signature s is in the upper half of the secp256k1 curve order (not the canonical low-s form)";

/** True when a pull credential's serialized Tempo transaction carries a
 *  secp256k1 signature (the sender's own, an access key's inside a keychain
 *  envelope, a multisig owner approval, an inline key authorization or a
 *  fee-payer signature) whose s exceeds n/2. A p256 or webAuthn signature is
 *  not read (another curve). Anything that does not decode is left to the
 *  checks that follow, which refuse it. Pure; never throws. Exported for tests. */
export function tempoHighSSignature(rawTransaction) {
  if (typeof rawTransaction !== "string" || !/^0x7[68](?:[0-9a-fA-F]{2})+$/.test(rawTransaction)) return false;
  let tx;
  try { tx = TxEnvelopeTempo.deserialize(rawTransaction); } catch { return false; }
  const highS = (sig) => typeof sig?.s === "bigint" && sig.s > SECP256K1_HALF_N;
  // Bounded walk: envelopes nest a few levels (keychain -> inner, multisig ->
  // approvals, a key authorization -> its envelope), never more.
  const walk = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 8) return false;
    if (Array.isArray(node)) return node.some((x) => walk(x, depth + 1));
    if (node.type === "p256" || node.type === "webAuthn") return false;
    if (node.type === "secp256k1") return highS(node.signature) || highS(node);
    if (typeof node.r === "bigint" && typeof node.s === "bigint") return highS(node);
    for (const [k, v] of Object.entries(node)) {
      if (k === "calls") continue;
      if (v && typeof v === "object" && walk(v, depth + 1)) return true;
    }
    return false;
  };
  try { return walk({ signature: tx.signature, feePayerSignature: tx.feePayerSignature, keyAuthorization: tx.keyAuthorization }, 0); } catch { return false; }
}

/** A pull credential's transaction validBefore in ms, or null when it names
 *  none or does not decode. Pure; never throws. Exported for tests. */
export function tempoTransactionValidBeforeMs(rawTransaction) {
  if (typeof rawTransaction !== "string" || !/^0x7[68](?:[0-9a-fA-F]{2})+$/.test(rawTransaction)) return null;
  try {
    const v = TxEnvelopeTempo.deserialize(rawTransaction)?.validBefore;
    const n = typeof v === "bigint" ? Number(v) : Number(v);
    return Number.isFinite(n) && n > 0 ? n * 1000 : null;
  } catch { return null; }
}
/** Seconds a pull transaction keeps past the run for its broadcast. */
export function tempoBroadcastAllowanceSeconds(challengeRequest) {
  let sponsored = false;
  try { sponsored = isSponsoredChallengeRequest(challengeRequest); } catch { sponsored = false; }
  return sponsored ? TEMPO_SPONSORED_BROADCAST_ALLOWANCE_SECONDS : TEMPO_BROADCAST_ALLOWANCE_SECONDS;
}

/** Stable replay identity for a tempo credential — the challenge id it's
 *  bound to (HMAC-verified, single-purpose per 402). Mirrors
 *  replay-guard.js's paymentReplayKey() role for the x402 side. Returns
 *  null for anything unparseable (nothing to guard). */
export function tempoReplayKey(authorizationHeader) {
  try {
    const credential = readCredential(authorizationHeader);
    const id = credential?.challenge?.id;
    return typeof id === "string" && id ? `tempo:${id}` : null;
  } catch {
    return null;
  }
}

/** A failed run that ended with no more than this left of its payment's
 *  settleable window was ended by it (both cut-offs stop 4 to 5 s ahead). */
const CUT_AT_WINDOW_MS = 6_000;

/** How long a push credential's sender read may take before it names
 *  nobody (the same bound tempoPushSender applies to its RPC call). */
export const PUSH_SENDER_WAIT_MS = 3000;

/** The transaction hash a PUSH credential names (lowercased), else null.
 *  The evidence a refund-owed row for an unclaimed push transfer is keyed on. */
export function pushHashOf(authorizationHeader) {
  try {
    const p = readCredential(authorizationHeader)?.payload;
    const h = p?.type === "hash" ? String(p.hash || "").toLowerCase() : "";
    return /^0x[0-9a-f]{64}$/.test(h) ? h : null;
  } catch {
    return null;
  }
}

/** A push transfer's chain-read sender (lowercased), or null when the read
 *  fails or outlasts PUSH_SENDER_WAIT_MS. Bounded here as well as inside
 *  tempoPushSender: an injected reader gets the same ceiling, and a read past
 *  it names nobody. */
async function readPushSenderBounded(pushSender, authorizationHeader) {
  if (typeof pushSender !== "function") return null;
  let timer = null;
  try {
    const bound = new Promise((resolve) => { timer = setTimeout(() => resolve(null), PUSH_SENDER_WAIT_MS); timer.unref?.(); });
    return lcAddress(await Promise.race([Promise.resolve().then(() => pushSender(authorizationHeader)), bound]));
  } catch { return null; } finally { if (timer) clearTimeout(timer); }
}

/** True when the header is a Tempo credential naming a PUSH transfer (a hash
 *  payload): the one payment a refusal ahead of this gate cannot leave
 *  untaken, so the sync windows defer theirs to the gate for it
 *  (src/slow-sync-window.js). Shape only; nothing is verified. */
export function isTempoPushCredential(authorizationHeader) {
  return isTempoCredential(authorizationHeader) && pushHashOf(authorizationHeader) !== null;
}

/** True when `authorizationHeader` deserializes to a WELL-FORMED credential
 *  bound to a `method: "tempo"` challenge — used to decide whether a request
 *  belongs on the Tempo path at all before doing anything mutating. Never
 *  throws; an unparseable header is simply "not ours". */
export function isTempoCredential(authorizationHeader) {
  if (typeof authorizationHeader !== "string" || !/^payment\s/i.test(authorizationHeader)) return false;
  try {
    const credential = readCredential(authorizationHeader);
    return credential?.challenge?.method === "tempo";
  } catch {
    return false;
  }
}

/** Why a Tempo challenge is not one this server issued for its own payTo, or
 *  null when it is: a tempo/charge challenge whose id HMAC-verifies against
 *  MPP_SECRET_KEY, in our realm, unexpired, naming a currency we offer, our
 *  Tempo payTo as recipient, and Tempo mainnet. The gate's binding check and
 *  the region block's push reader share it. Pure, never throws. */
export function tempoChallengeNotOurs(ch, { secretKey, realm, now = Date.now() } = {}) {
  if (!ch || ch.method !== "tempo" || (ch.intent || "charge") !== "charge") return "not a tempo/charge challenge";
  if (!secretKey) return "this server has no MPP secret configured - cannot verify the challenge binding";
  let verified = false;
  try { verified = Challenge.verify(ch, { secretKey }); } catch { verified = false; }
  if (!verified) return "challenge id does not HMAC-verify - not minted by this server";
  if (realm && ch.realm !== realm) return `challenge realm ${JSON.stringify(ch.realm)} is not ours`;
  const exp = Date.parse(ch.expires);
  if (!Number.isFinite(exp) || exp <= now) return "challenge expired";
  const r = ch.request || {};
  const currencies = envCurrencies().map((c) => c.toLowerCase());
  if (!currencies.includes(String(r.currency || "").toLowerCase())) return "challenge currency is not one this server offers";
  if (!envRecipient() || String(r.recipient || "").toLowerCase() !== String(envRecipient()).toLowerCase()) return "challenge recipient is not this server's payTo";
  const chainId = Number(r.methodDetails?.chainId ?? r.chainId);
  if (chainId !== TEMPO_MAINNET_CHAIN_ID) return `challenge chainId ${chainId} is not Tempo mainnet`;
  return null;
}

/** The address a settled charge paid: the recipient of its own challenge,
 *  which the binding check held to our Tempo payTo and the settled transfer
 *  was matched against. Lowercased; null when absent. */
const paidToOfChallenge = (ch) => {
  const to = ch?.request?.recipient;
  return typeof to === "string" && to ? to.toLowerCase() : null;
};

/** The transfer a PUSH credential names, only when it paid THIS server: the
 *  challenge is one we issued (tempoChallengeNotOurs), and the chain shows a
 *  TransferWithMemo to our Tempo payTo, in a currency we offer, bound to that
 *  challenge. Returns { from, value, currency } with the on-chain value (base
 *  units, a string), or null on anything else. Never throws. */
export async function ourTempoPushTransfer(authorizationHeader, { secretKey, realm, now = Date.now(), read = tempoPushTransfer, ...readOpts } = {}) {
  try {
    const ch = readCredential(authorizationHeader)?.challenge;
    if (tempoChallengeNotOurs(ch, { secretKey, realm, now })) return null;
    const t = await read(authorizationHeader, { ...readOpts, recipient: envRecipient(), currencies: envCurrencies() });
    return t && typeof t.from === "string" ? t : null;
  } catch {
    return null;
  }
}

/** INBOUND BINDING - the check mppx's own docs say the host must perform
 *  ("validateCredential does not prove that the challenge was issued by a
 *  particular server; hosts that issue challenges must verify that binding
 *  separately") and that mppx's reference server performs before anything
 *  else. Before 2026-08-18 the Tempo gate did NOT: it handed the CLIENT-ECHOED
 *  challenge straight to Method.validateCredential / broadcastCredential, and
 *  with the relay configured those forward {challenge, payload} verbatim - the
 *  relay can only check that the signed transaction matches the challenge's
 *  OWN amount/recipient, never that WE minted it. So a buyer could forge a
 *  challenge for 1 base unit to any recipient (including themselves), sign a
 *  matching Tempo transaction, and be served any paid route for ~$0
 *  (found by the 2026-08-18 security review). Every one of these must hold:
 *    - Challenge.verify against MPP_SECRET_KEY (we minted this id),
 *    - realm is ours, expires is in the future,
 *    - request.currency is one we offer, request.recipient is our payTo,
 *      methodDetails.chainId is Tempo mainnet,
 *    - request.amount (base units) >= this ROUTE's price - a legitimately
 *      minted $0.001 challenge must not buy a $0.50 route (challenges are not
 *      path-bound on the wire, so the price is the binding),
 *    - the route HAS a price (a tempo credential buys nothing on a free route).
 *  Pure, synchronous, never throws. Exported for tests. */
export function checkTempoCredentialBinding(authorizationHeader, { secretKey, realm, priceFor, method, path, req = null, now = Date.now() } = {}) {
  const bad = (reason) => ({ ok: false, reason });
  // A refusal of a challenge this server verified as its own (minted here,
  // unexpired, our payTo, our currency, Tempo mainnet) by the ROUTE it was
  // presented at. The money a push credential names already paid that
  // challenge, so the gate books it as owed instead of answering "not charged".
  const badRoute = (reason, extra = {}) => ({ ok: false, reason, routeRefusal: true, ...extra });
  let credential;
  try { credential = readCredential(authorizationHeader); } catch { return bad("credential does not deserialize"); }
  const ch = credential?.challenge;
  const notOurs = tempoChallengeNotOurs(ch, { secretKey, realm, now });
  if (notOurs) return bad(notOurs);
  const exp = Date.parse(ch.expires);
  const r = ch.request || {};
  // A challenge minted for something other than a catalog call (a credits
  // purchase) buys no catalog call, whatever its amount: refused here, before
  // any relay call, nothing charged (src/challenge-kind.js). A transfer a push
  // credential names already paid it, so it is a route refusal: confirmed, it
  // is booked as owed like any other, unless that challenge was claimed where
  // it belongs (the claim is the challenge id, shared with that route).
  const kind = challengeKindOf(ch);
  if (kind) return badRoute(challengeKindRefusal(kind), { challengeKind: kind });
  const item = typeof priceFor === "function" ? priceFor(method, path, req) : null;
  const priceUsd = Number(item?.priceUsd);
  if (!(priceUsd > 0)) return badRoute("route has no price - a tempo credential buys nothing here");
  // Security review 2026-08-19: the memory family / my-usage derive the
  // caller's identity from the SIGNED x402 payer; Tempo settles through the
  // relay with no payer this server verifies, so a tempo credential must never
  // reach those handlers (it would be served under whatever payer header the
  // request also carried).
  if (item.identityBound) return badRoute("this route is wallet-identity bound (the payment IS the identity); Tempo credentials carry no payer this server verifies - pay it over an x402 rail");
  if (item.longRunning) return badRoute("this route runs longer than a Tempo credential stays valid (settlement happens after the handler); pay it over an EVM x402 rail or by card", { longRunning: true });
  const expected = usdToBaseUnits(priceUsd, envDecimals());
  let amount;
  try { amount = BigInt(String(r.amount)); } catch { return bad("challenge amount is not an integer base-units string"); }
  if (amount < expected) return badRoute(`challenge amount ${amount} is below this route's price ${expected}`);
  // Only the two credential kinds that pay: a signed transaction for the
  // relay to broadcast (pull), or the hash of a transfer the buyer already
  // sent (push). A "proof" credential moves no money and is valid only for a
  // zero-amount challenge, which this server never mints; refusing it here
  // costs the caller nothing.
  const payloadType = credential?.payload?.type;
  if (payloadType !== "transaction" && payloadType !== "hash") return bad(`credential payload type ${JSON.stringify(payloadType ?? null)} does not pay this challenge`);
  // A pull transaction carrying a secp256k1 signature whose s is in the upper
  // half of the curve order is refused before any claim or relay call. Its
  // low-s twin (s' = n - s, the parity flipped) verifies for the same sender
  // over the same transaction, yet hashes differently, so the high-s form
  // would read as a second, different credential to every check keyed on the
  // transaction hash. Every standard signer emits low-s.
  if (payloadType === "transaction" && tempoHighSSignature(credential?.payload?.signature)) return bad(TEMPO_HIGH_S_REASON);
  // CLASSIFICATION-GRADE payer only (sales ledger / telemetry / internal-vs-
  // external), never identity and never a per-buyer key: `source` is
  // client-supplied (did:pkh) and is not checked against the signer. Spoofing
  // it to a burner address only hides the spoofer's own purchases from OUR
  // revenue stats; identity-bound routes refuse tempo credentials outright,
  // so it can never touch memory/my-usage; and every per-buyer bound keys on
  // the verified sender (inspectTempoSender below) instead. Same trust tier as
  // the facilitator settle receipt fallback in payer.js. Added 2026-08-20 —
  // before this, tempo sales recorded payer null and a self-funded test wallet
  // classified as external.
  const src = String(credential?.source || "");
  const m = /^did:pkh:eip155:\d+:(0x[0-9a-fA-F]{40})$/.exec(src);
  const payerHint = m ? m[1].toLowerCase() : null;
  // A route whose handler spends before the buyer's payment settles (it pays
  // an outside seller from our own wallet, or runs long upstream work) takes a
  // pull credential only from a sender the gate can verify (see the gate).
  const verifiedSenderRequired = item.verifiedSenderRequired === true;
  // A pull credential is broadcast after the handler, through a call that
  // asserts the challenge's expiry again: one that would expire during the
  // run is refused before it (src/challenge-life.js). A push credential is
  // finalized before the handler and has no such wait.
  // The transaction itself carries a second, shorter expiry: its validBefore
  // (mppx signs it 25 s ahead), past which the chain refuses the broadcast.
  // It is read the same way, with the broadcast's own allowance (a sponsored
  // pull needs 15 s left for the sponsor to co-sign), and the earlier of the
  // two moments is the run's window. A transaction with no validBefore, or
  // one that does not decode here, is judged on the challenge alone, as before.
  let txValidBeforeMs = null;
  if (payloadType === "transaction") {
    const short = challengeLifeShortfall({ expiresAtMs: exp, runSeconds: item.runSeconds, nowMs: now });
    if (short) return badRoute(challengeLifeReason(short));
    txValidBeforeMs = tempoTransactionValidBeforeMs(credential?.payload?.signature);
    if (txValidBeforeMs != null) {
      const allowanceSeconds = tempoBroadcastAllowanceSeconds(ch?.request);
      // A route with no measured run whose handler pays upstream
      // (item.defaultRun) is budgeted a short default one, so a transaction
      // with only the allowance left is not run and then cut unpaid.
      const txShort = challengeLifeShortfall({ expiresAtMs: txValidBeforeMs, runSeconds: item.runSeconds, defaultRunSeconds: item.defaultRun === true ? tempoDefaultRunSeconds(allowanceSeconds) : 0, nowMs: now, allowanceSeconds });
      if (txShort) return badRoute(transactionLifeReason(txShort), { transactionLife: true });
    }
  }
  return { ok: true, challenge: ch, amountAtomic: amount, expectedAtomic: expected, payerHint, payloadType, verifiedSenderRequired, sharedClaim: item.sharedClaim === true, expiresAtMs: exp, txValidBeforeMs };
}

// ---------------------------------------------------------------------------
// The sender of a pull credential, and whether it is VERIFIED.
//
// A Tempo transaction names its sender in more than one way, and only some of
// them are proven by the signature. Decoding the transaction (ox
// TxEnvelopeTempo.deserialize) yields a `from` that is:
//   - for a secp256k1 envelope, the address recovered from the signature over
//     the sender's sign payload (proven);
//   - for a p256 / webAuthn envelope, the address of the public key the
//     envelope CARRIES (proven only once that signature is checked against
//     that key);
//   - for a keychain envelope, the account the envelope NAMES (the signature
//     is by an access key; the account is proven only if that key is active
//     for it on chain, or if the transaction itself carries the account's
//     own authorization of that key and the chain holds no record of the key:
//     the first use of a new access key, before any transaction installed it);
//   - for a multisig envelope, the account it names;
//   - and, whatever the envelope, an address placed in the fee-payer slot,
//     taken as written.
// A per-buyer bound keys on a sender only when it is VERIFIED here; otherwise
// it keys on the client IP (the callers' own fallback), never on an
// unverified sender.
//
// The in-flight coverage check (src/inflight-cover.js) still bounds such a
// pull's runs at once, on what this server does know:
//   - an address in the fee-payer slot that is not the signer: the SIGNER,
//     whose balance is the one a Tempo transaction draws on (the chain reads
//     the sender from the signature), in the signer's own ledger (only the
//     holder of that key can book there);
//   - every other sender that is not proven (a multisig envelope above all:
//     its owners' approvals can be checked here only against the config the
//     envelope itself carries, and whether that config is the named
//     account's is a chain read this gate has no means to make): the CLIENT
//     ADDRESS it came from, one ledger for everything that address sends
//     this way. Not the account it names (anyone can name an account, so
//     that account's ledger and balance are never touched by it), and not
//     the config or key it carries (a caller can make a new one per request).
//   - a multisig account PROVEN BY SETTLEMENT: once a pull whose approvals
//     verify against a config has settled through this gate, the chain has
//     said that config signs for that account, and the gate records the pair
//     (account, config commitment) from its settled path. A later pull naming
//     the account under the same commitment, with approvals that verify, is
//     booked as the account's own: its ledger, its balance, no fixed number
//     at once (src/rail-cover.js). Per-buyer bounds stay on the client IP.
//     A pull under a recorded pair that the chain does not take withdraws it.
// ---------------------------------------------------------------------------
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const lcAddress = (a) => (typeof a === "string" && ADDRESS_RE.test(a) ? a.toLowerCase() : null);
const PRIMITIVE_ENVELOPES = new Set(["secp256k1", "p256", "webAuthn"]);
// Tempo's multisig: a configurable account envelope (TIP-1107, wire type 0x05).
// The ox decoder names it "configurable"; "multisig" is the pre-rename name,
// kept so a decoder that still uses it is read the same way.
const MULTISIG_ENVELOPES = new Set(["configurable", "multisig"]);

/** Does a key authorization carried inline by a keychain transaction prove
 *  that `account` authorized `accessKey`? It must authorize exactly that key,
 *  for the key type that signed, on Tempo mainnet (or chain 0, which the
 *  protocol reads as every chain), unexpired at `now`, bound to no other
 *  account, and be signed by the account's OWN key (a primitive signature
 *  that recovers to the account and verifies). Offline; never throws. */
function inlineAuthorizationProves(ka, { account, accessKey, keyType, now }) {
  try {
    if (!ka || lcAddress(ka.address) !== accessKey || ka.type !== keyType) return false;
    const chainId = BigInt(ka.chainId);
    if (chainId !== BigInt(TEMPO_MAINNET_CHAIN_ID) && chainId !== 0n) return false;
    if (ka.expiry != null && !(Number(ka.expiry) > Math.floor(now / 1000))) return false;
    if (ka.account !== undefined && lcAddress(ka.account) !== account) return false;
    const s = ka.signature;
    if (!s || !PRIMITIVE_ENVELOPES.has(s.type)) return false;
    const payload = KeyAuthorization.getSignPayload(ka);
    if (lcAddress(SignatureEnvelope.extractAddress({ payload, signature: s })) !== account) return false;
    return SignatureEnvelope.verify(s, { address: account, payload }) === true;
  } catch {
    return false;
  }
}

/** Do the owner approvals of a configurable account envelope (Tempo's
 *  multisig, TIP-1107, wire type 0x05) verify against the config it carries?
 *  Each must be a primitive signature over the account's approval digest of
 *  `signPayload` (AccountConfig.getSignPayload, domain
 *  "tempo:configurable-account:signature", the one the Tempo node checks) by
 *  a distinct owner of that config, and their weights together must reach its
 *  threshold. An approval made under the pre-release "tempo:multisig:*"
 *  domain recovers to no owner here and is refused, as the node refuses it.
 *  Returns the config's commitment (lowercased) when they verify, else null.
 *  Offline; never throws. It does not prove the config is the account's own
 *  on chain. */
function multisigApprovalsCommitment(sig, signPayload) {
  try {
    const cfg = sig?.config;
    if (!cfg || !Array.isArray(cfg.owners) || !Array.isArray(sig.signatures) || !lcAddress(sig.account)) return null;
    const weightOf = new Map(cfg.owners.map((o) => [lcAddress(o.owner), Number(o.weight)]));
    const digest = AccountConfig.getSignPayload({ account: sig.account, config: cfg, payload: signPayload });
    const seen = new Set();
    let total = 0;
    for (const s of sig.signatures) {
      if (!s || !PRIMITIVE_ENVELOPES.has(s.type)) return null;
      const owner = lcAddress(SignatureEnvelope.extractAddress({ payload: digest, signature: s }));
      if (!owner || seen.has(owner) || !weightOf.has(owner)) return null;
      if (SignatureEnvelope.verify(s, { address: owner, payload: digest }) !== true) return null;
      seen.add(owner);
      total += weightOf.get(owner);
    }
    if (!(total >= Number(cfg.threshold)) || !(Number(cfg.threshold) >= 1)) return null;
    return String(AccountConfig.getCommitment(cfg)).toLowerCase();
  } catch {
    return null;
  }
}

/** Who a pull credential says paid, and what its signature proves.
 *  Returns { claimed, verified, envelope, keychain, booking, reason }:
 *    claimed  - the sender the transaction names (NEVER a key for a bound);
 *    verified - the same address once the signature proves it, else null;
 *    keychain - { account, accessKey, inlineAuthorization } for a keychain
 *               envelope whose access key signature verifies; whether that
 *               key is authorized for the account is an on-chain read
 *               (verifyTempoKeychainSender), so the account is not verified
 *               here. inlineAuthorization is true when the transaction also
 *               carries the account's own authorization of that key
 *               (inlineAuthorizationProves), which the read accepts only
 *               while the chain holds no record of the key. Else null.
 *    booking  - for a sender that is NOT verified, what the in-flight
 *               coverage check is told (see the note above): { account,
 *               ledger }. `ledger` null: `account` is a signer the signature
 *               proves, written into the fee-payer slot as someone else, and
 *               the pull is judged in that account's own ledger. `ledger`
 *               "unverified": a multisig envelope, whether or not its owner
 *               approvals verify against the config it carries; `account` is
 *               only the account it names, and the pull is booked on the
 *               client address, on no account, unless a settled payment has
 *               proven `commitment` for that account (src/rail-cover.js).
 *               `commitment` is the config's commitment when the owner
 *               approvals verify against it, else null. Never a key for a
 *               per-buyer bound. Else null (the gate books that on the
 *               client address too).
 *  Offline and synchronous; never throws. Exported for tests. */
export function inspectTempoSender(authorizationHeader, { now = Date.now() } = {}) {
  const out = { claimed: null, verified: null, envelope: null, keychain: null, booking: null, reason: "" };
  let payload;
  try { payload = readCredential(authorizationHeader)?.payload; } catch { return { ...out, reason: "credential does not decode" }; }
  if (payload?.type !== "transaction" || typeof payload.signature !== "string") return { ...out, reason: "not a pull credential" };
  const raw = payload.signature;
  if (!/^0x7[68](?:[0-9a-fA-F]{2})+$/.test(raw)) return { ...out, reason: "not a Tempo transaction" };
  let tx;
  try { tx = TxEnvelopeTempo.deserialize(raw); } catch { return { ...out, reason: "transaction does not decode" }; }
  const sig = tx?.signature;
  out.claimed = lcAddress(tx?.from);
  out.envelope = typeof sig?.type === "string" ? sig.type : null;
  if (!out.claimed || !sig) return { ...out, reason: "transaction names no sender" };
  try {
    const signPayload = TxEnvelopeTempo.getSignPayload(TxEnvelopeTempo.from(tx));
    if (PRIMITIVE_ENVELOPES.has(sig.type)) {
      // SignatureEnvelope.verify binds the address itself for all three types
      // (recovery for secp256k1, the carried key's address for p256/webAuthn);
      // the recovered-signer compare is kept beside it as a belt.
      const signer = lcAddress(SignatureEnvelope.extractAddress({ payload: signPayload, signature: sig }));
      if (signer === out.claimed && SignatureEnvelope.verify(sig, { address: out.claimed, payload: signPayload })) return { ...out, verified: out.claimed, reason: "signature" };
      // Another address in the fee-payer slot: the signature still proves who
      // signed, and that is the account the transaction draws on.
      if (signer && SignatureEnvelope.verify(sig, { address: signer, payload: signPayload })) return { ...out, booking: { account: signer, ledger: null }, reason: "the signature does not prove the named sender" };
      return { ...out, reason: "the signature does not prove the named sender" };
    }
    if (sig.type === "keychain") {
      const account = lcAddress(sig.userAddress);
      if (account !== out.claimed) return { ...out, reason: "the keychain account is not the named sender" };
      const inner = sig.inner;
      if (!inner || !PRIMITIVE_ENVELOPES.has(inner.type)) return { ...out, reason: "unsupported access key signature" };
      // Keychain V2 binds the account into what the access key signs; V1 does not.
      const keyPayload = sig.version === "v1" ? signPayload : TxEnvelopeTempo.getSignPayload(TxEnvelopeTempo.from(tx), { from: account });
      const accessKey = lcAddress(SignatureEnvelope.extractAddress({ payload: keyPayload, signature: inner }));
      if (!accessKey || !SignatureEnvelope.verify(inner, { address: accessKey, payload: keyPayload })) return { ...out, reason: "the access key signature does not verify" };
      // Signed by the account's own key: that proves the account outright.
      if (accessKey === account) return { ...out, verified: account, reason: "signature" };
      if (!tx.keyAuthorization) return { ...out, keychain: { account, accessKey, inlineAuthorization: false }, reason: "access key authorization not checked" };
      const inlineAuthorization = inlineAuthorizationProves(tx.keyAuthorization, { account, accessKey, keyType: inner.type, now });
      return { ...out, keychain: { account, accessKey, inlineAuthorization }, reason: inlineAuthorization ? "access key authorized in this transaction" : "the key authorization it carries does not prove the account" };
    }
    // A configurable account envelope (wire type 0x05).
    if (MULTISIG_ENVELOPES.has(sig.type)) {
      if (lcAddress(sig.account) !== out.claimed) return { ...out, reason: "the multisig account is not the named sender" };
      const commitment = multisigApprovalsCommitment(sig, signPayload);
      // Unproven whatever the approvals say: they are checked only against
      // the config the envelope carries, which anyone can write for any
      // account, new for each request. The account is named here, never
      // booked (the gate books the pull on the client address).
      return { ...out, booking: { account: out.claimed, ledger: "unverified", commitment }, reason: commitment ? "multisig envelope: the owner approvals verify; the account's config is not checked" : "multisig envelope: the owner approvals do not verify" };
    }
  } catch {
    return { ...out, reason: "the signature does not verify" };
  }
  return { ...out, reason: `${out.envelope || "unknown"} envelope` };
}

/** The VERIFIED sender of a pull credential when its signature alone proves
 *  it (lowercased address), else null: a push credential, anything that does
 *  not decode, a keychain or multisig envelope, or a sender the signature
 *  does not prove. A keychain sender is verified only through
 *  verifyTempoKeychainSender (an on-chain read). Never throws. Exported for
 *  tests. */
export function tempoSenderOf(authorizationHeader) {
  return inspectTempoSender(authorizationHeader).verified;
}

function accessKeyTimeoutMs() {
  const n = Number(process.env.TEMPO_ACCESS_KEY_CHECK_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 10_000) : 2500;
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** What the AccountKeychain precompile holds for `accessKey` on `account`:
 *  one eth_call (getKey), the read mppx's own isActiveAccessKey makes.
 *    "active"     - present, unrevoked, unexpired;
 *    "absent"     - no record at all (an empty key id, not revoked);
 *    "revoked", "expired", "mismatch" (a record for another key id);
 *    "unreadable" - a timeout, an RPC error, a malformed address or result.
 *  Never throws. Exported for tests. */
export async function tempoAccessKeyState({ account, accessKey } = {}, {
  rpcUrl = process.env.TEMPO_RPC_URL || "https://rpc.tempo.xyz",
  fetchImpl = globalThis.fetch,
  timeoutMs = accessKeyTimeoutMs(),
  now = Date.now(),
} = {}) {
  const acct = lcAddress(account);
  const key = lcAddress(accessKey);
  if (!acct || !key) return "unreadable";
  try {
    const data = encodeFunctionData({ abi: Abis.accountKeychain, functionName: "getKey", args: [acct, key] });
    const res = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: Addresses.accountKeychain, data }, "latest"] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return "unreadable";
    const body = await readJsonCapped(res);
    if (!body || body.error || typeof body.result !== "string") return "unreadable";
    const k = decodeFunctionResult({ abi: Abis.accountKeychain, functionName: "getKey", data: body.result });
    const keyId = lcAddress(k?.keyId);
    if (!keyId || typeof k.isRevoked !== "boolean") return "unreadable";
    if (k.isRevoked) return "revoked";
    if (keyId === key) return BigInt(k.expiry) > BigInt(Math.floor(now / 1000)) ? "active" : "expired";
    return keyId === ZERO_ADDRESS ? "absent" : "mismatch";
  } catch {
    return "unreadable";
  }
}

/** Is `accessKey` an active (present, unrevoked, unexpired) access key of
 *  `account` on Tempo? tempoAccessKeyState read as a yes/no; fails closed.
 *  Exported for tests. */
export async function tempoAccessKeyActive(keychain = {}, opts = {}) {
  return (await tempoAccessKeyState(keychain, opts)) === "active";
}

/** What a keychain check answers when the chain could not be asked (an RPC
 *  error, a timeout, no read slot within the wait): not a verdict on the key,
 *  so the caller asks the buyer to try again rather than refusing the key. */
export const KEYCHAIN_UNAVAILABLE = "unavailable";

/** A cached, deduplicated and concurrency-bounded keychain check. Resolves to
 *  the account (lowercased) when its access key is active on chain, or when
 *  the chain holds no record of the key and the credential carries the
 *  account's own authorization of it (keychain.inlineAuthorization, checked
 *  offline by inspectTempoSender); to null when the chain answered and the
 *  key is not that account's (revoked, expired, another key, or absent with
 *  no inline authorization); and to KEYCHAIN_UNAVAILABLE when the chain could
 *  not be read. Never rejects. `check` resolves to a tempoAccessKeyState word
 *  (true reads as "active"; a throw reads as "unreadable"). An active key is
 *  remembered for `ttlMs`, a definite answer for `negativeTtlMs`, a failed
 *  read not at all, so the next request reads again. A remembered "absent" is
 *  not reused for a credential WITHOUT an inline authorization (the key may
 *  have been installed since), which reads again. At most `maxInFlight` reads
 *  run at once. A new key past that joins a queue and waits for a slot up to
 *  `queueWaitMs` (default: the read timeout); a slot that frees is handed to
 *  one waiter alone (no other waiter wakes): the one whose client address
 *  holds the fewest reads and places, first come among equals, so a single
 *  address's keys are read in the order they came. Unavailable if none frees
 *  in time.
 *
 *  THE QUEUE IS SHARED FAIRLY BY CLIENT ADDRESS (`who`, the second argument:
 *  `{ who }`, the address key the gate passes, an IPv6 one folded to its /64;
 *  src/caller-places.js). Up to `maxWaiters` keys wait. Past that, a key from
 *  an address that already holds a read or a place is unavailable at once,
 *  with no wait (its own excess), and a key from an address holding nothing
 *  is queued over the bound, nobody giving way, up to `hardWaiters` (twice
 *  `maxWaiters` by default; a waiter holds a timer and a few small objects,
 *  so that bound is a few hundred kilobytes at most). Only there does a
 *  newcomer take a place: the newest of the address holding the most, while
 *  one holds more than one (that waiter's read is unavailable). So the queue
 *  is full of one address's keys only while nobody else waits, and a key from
 *  another address gets a place unless `hardWaiters` addresses each already
 *  hold one. A call that names no address (`who` absent: a direct call, not
 *  the gate) counts under one shared key, as one caller.
 *  Exported for tests. */
export function createKeychainSenderVerifier({ check = tempoAccessKeyState, ttlMs = 60_000, negativeTtlMs = 15_000, maxInFlight = 16, maxEntries = 5000, queueWaitMs = null, maxWaiters = 64, hardWaiters = 2 * maxWaiters } = {}) {
  const cache = new Map(); // "account:key" -> { state, until }
  const inFlight = new Map(); // "account:key" -> Promise<state>, queued or reading
  // THE READ SLOTS. `reading` counts reads under way; `queue` holds the keys
  // waiting for one, oldest first. A read that ends hands its slot straight
  // to a waiter (`reading` stays as it was), so a key that arrives meanwhile
  // finds the queue non-empty and queues. Each read and each waiting place is
  // counted under its client address (`places`), which decides who is
  // admitted past `maxWaiters` and who is handed a freed slot.
  let reading = 0;
  const queue = [];
  const places = createCallerPlaces();
  let waitsGivenUp = 0, placesGivenUp = 0;
  const acquireSlot = (who) => {
    if (reading < maxInFlight && queue.length === 0) { reading++; places.hold(who); return true; }
    const fitsWithin = (max) => (taken = []) => queue.length - taken.length < max;
    const fits = fitsWithin(maxWaiters);
    if (!fits()) {
      const admitted = places.admit(queue, who, { fits, fitsHard: fitsWithin(Math.max(hardWaiters, maxWaiters)) });
      if (admitted.refused) return false;
      for (const i of admitted.taken.sort((a, b) => b - a)) queue.splice(i, 1)[0].evict();
    }
    const waitMs = Number.isFinite(queueWaitMs) && queueWaitMs >= 0 ? queueWaitMs : accessKeyTimeoutMs();
    places.hold(who);
    return new Promise((resolve) => {
      const place = { who, done: false, timer: null };
      place.grant = () => { place.done = true; clearTimeout(place.timer); resolve(true); };
      // Its place went to a newcomer from another address: unavailable now.
      place.evict = () => { place.done = true; clearTimeout(place.timer); places.free(who); placesGivenUp++; resolve(false); };
      place.timer = setTimeout(() => {
        if (place.done) return;
        place.done = true;
        const at = queue.indexOf(place);
        if (at >= 0) queue.splice(at, 1);
        places.free(who);
        waitsGivenUp++;
        resolve(false);
      }, waitMs);
      queue.push(place);
    });
  };
  const releaseSlot = (who) => {
    places.free(who);
    let at = -1, least = Infinity;
    for (let i = 0; i < queue.length; i++) {
      const n = places.most(queue[i].who);
      if (n < least) { least = n; at = i; }
    }
    if (at >= 0) queue.splice(at, 1)[0].grant(); else reading--;
  };
  const stateOf = (v) => (v === true || v === "active" ? "active" : typeof v === "string" ? v : "inactive");
  const verify = async function verifyKeychainSender(keychain, opts = {}) {
    // The second argument: `{ who, now }` (a bare number is `now`, as before).
    const { who: whoIn = null, now = Date.now() } = typeof opts === "number" ? { now: opts } : (opts || {});
    const who = typeof whoIn === "string" && whoIn ? whoIn : IN_PROCESS_CALLER;
    const account = lcAddress(keychain?.account);
    const accessKey = lcAddress(keychain?.accessKey);
    if (!account || !accessKey) return null;
    const inline = keychain.inlineAuthorization === true;
    const decide = (state) => (state === "active" || (state === "absent" && inline) ? account : state === "unreadable" ? KEYCHAIN_UNAVAILABLE : null);
    const k = `${account}:${accessKey}`;
    const hit = cache.get(k);
    if (hit && hit.until > now && (hit.state !== "absent" || inline)) return decide(hit.state);
    // One read per account and key, whether it is queued or under way: a
    // request for a key already waiting shares that place in the queue.
    let p = inFlight.get(k);
    if (!p) {
      const slot = acquireSlot(who);
      // The queue is full for this caller: no wait, no read (a 503 with Retry-After at the gate).
      if (slot === false) return KEYCHAIN_UNAVAILABLE;
      p = (async () => {
        if (slot !== true && !(await slot)) return "unreadable"; // no slot within the wait, or its place given up: not remembered
        try { return stateOf(await check({ account, accessKey })); } catch { return "unreadable"; } finally { releaseSlot(who); }
      })();
      inFlight.set(k, p);
      p.then((state) => {
        inFlight.delete(k);
        cache.delete(k);
        if (state !== "unreadable") {
          if (cache.size >= maxEntries) cache.delete(cache.keys().next().value);
          cache.set(k, { state, until: Date.now() + (state === "active" ? ttlMs : negativeTtlMs) });
        }
      });
    }
    return decide(await p);
  };
  /** Reads under way now (one per account and key), for tests and status. */
  verify.readsInFlight = () => reading;
  /** Keys waiting for a read slot now, and how many waits ran out. */
  verify.readsQueued = () => queue.length;
  verify.waitsGivenUp = () => waitsGivenUp;
  /** Waiting places handed to a newcomer from another address. */
  verify.placesGivenUp = () => placesGivenUp;
  /** Addresses holding a read or a place now (0 when the queue is idle). */
  verify.callersHolding = () => places.callers();
  return verify;
}
const verifyTempoKeychainSenderDefault = createKeychainSenderVerifier();
/** The production keychain check (TEMPO_RPC_URL, cached). `opts.who`: the
 *  client address key the read's place in the queue is counted under. */
export function verifyTempoKeychainSender(keychain, opts) {
  return verifyTempoKeychainSenderDefault(keychain, opts);
}

// ---------------------------------------------------------------------------
// A RETIRED ORIGINAL KEY (Tempo T14, TIP-1113). An existing account can become
// a configurable account at the same address; from then on Tempo rejects its
// original key as the account's authority ("RootKeyRetired"), while a
// signature by that key still recovers to the account's address offline. So
// a pull credential whose sender rests on the account's OWN key (a primitive
// envelope that recovers to the sender, a keychain envelope signed by the
// account's own key, or an inline key authorization signed by it) proves the
// account only while that key is not retired. A migrated (or registered)
// configurable account carries exactly one byte of code, 0xef, the TIP-1113
// account code marker; an EIP-7702 delegation (0xef0100 + address) and an
// account with no code keep their original key.
// ---------------------------------------------------------------------------

/** The TIP-1113 account code marker: the whole code of a configurable account. */
export const TEMPO_CONFIGURABLE_ACCOUNT_CODE = "0xef";

/** Whether `account`'s original key still signs for it on Tempo: one
 *  eth_getCode read. "original" (its code is not the configurable-account
 *  marker), "retired" (it is), or "unreadable" (a timeout, an RPC error, a
 *  malformed address or answer). Never throws. Exported for tests. */
export async function tempoOriginalKeyState(account, {
  rpcUrl = process.env.TEMPO_RPC_URL || "https://rpc.tempo.xyz",
  fetchImpl = globalThis.fetch,
  timeoutMs = accessKeyTimeoutMs(),
} = {}) {
  const acct = lcAddress(account);
  if (!acct) return "unreadable";
  try {
    const res = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [acct, "latest"] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return "unreadable";
    const body = await readJsonCapped(res);
    if (!body || body.error || typeof body.result !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(body.result)) return "unreadable";
    return body.result.toLowerCase() === TEMPO_CONFIGURABLE_ACCOUNT_CODE ? "retired" : "original";
  } catch {
    return "unreadable";
  }
}

/** A cached, deduplicated and fairly queued original-key check, on the same
 *  read slots and caller places as the keychain check
 *  (createKeychainSenderVerifier, with the account in the key slot).
 *  Resolves to the account (lowercased) while its original key still signs,
 *  to null once it is retired, and to KEYCHAIN_UNAVAILABLE when the chain
 *  could not be read. `check` resolves to a tempoOriginalKeyState word.
 *  Exported for tests. */
export function createOriginalKeyVerifier({ check = tempoOriginalKeyState, ...opts } = {}) {
  const verify = createKeychainSenderVerifier({
    ...opts,
    check: async ({ account }) => {
      const state = await check(account);
      return state === "original" ? "active" : state === "retired" ? "revoked" : "unreadable";
    },
  });
  const out = (account, o) => verify({ account, accessKey: account, inlineAuthorization: false }, o);
  out.readsInFlight = verify.readsInFlight;
  out.readsQueued = verify.readsQueued;
  return out;
}
const verifyTempoOriginalKeyDefault = createOriginalKeyVerifier();
/** The production original-key check (TEMPO_RPC_URL, cached): server.js
 *  hands it to createTempoGate as `verifyOriginalKey`. */
export function verifyTempoOriginalKey(account, opts) {
  return verifyTempoOriginalKeyDefault(account, opts);
}

/**
 * WHO SIGNED A PULL CREDENTIAL: the reads that prove its sender, started
 * together. One implementation for the catalog gate (createTempoGate) and the
 * credits purchase route (proveTempoPullSender below), so neither can drift
 * from the other.
 *
 * Answers what the gate reads: `senderInfo` (inspectTempoSender), the sender
 * the signature alone proves (`signedSender`, null while it rests on the
 * account's own key and that key's read has not answered: `ownKeySigned`),
 * the two chain reads (`ownKeyRead`, `keychainRead`: a lowercased address,
 * null, or KEYCHAIN_UNAVAILABLE; each bounded by the access-key timeout), the
 * one a route that needs a proven sender waits for (`proofRead`), and a
 * multisig envelope's (account, commitment) pair. Never throws.
 */
export function startTempoSenderProof(auth, { isPull = true, verifyKeychainSender = verifyTempoKeychainSender, verifyOriginalKey = null, who = null } = {}) {
  const senderInfo = isPull ? inspectTempoSender(auth) : null;
  // A sender proven by the account's OWN key (a primitive envelope, or a
  // keychain envelope signed by that key) or a key authorization that key
  // signed proves the account only while Tempo has not retired that key
  // (T14, TIP-1113): with `verifyOriginalKey` configured, that is one chain
  // read (cached per account), made beside validation like the keychain read.
  const ownKeyAccount = isPull && typeof verifyOriginalKey === "function"
    ? (senderInfo?.verified || (senderInfo?.keychain?.inlineAuthorization ? lcAddress(senderInfo.keychain.account) : null))
    : null;
  let ownKeyRead = null;
  if (ownKeyAccount) {
    let timer = null;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(KEYCHAIN_UNAVAILABLE), accessKeyTimeoutMs()); timer.unref?.(); });
    ownKeyRead = Promise.race([Promise.resolve().then(() => verifyOriginalKey(ownKeyAccount, { who })).then((a) => (a === KEYCHAIN_UNAVAILABLE ? a : lcAddress(a)), () => KEYCHAIN_UNAVAILABLE), late]).finally(() => clearTimeout(timer));
  }
  // Until that read answers, a sender resting on its own key is not verified.
  const signedSender = ownKeyRead && senderInfo?.verified ? null : (senderInfo?.verified || null);
  const ownKeySigned = Boolean(ownKeyRead && senderInfo?.verified);
  // A multisig pull whose owner approvals verify against the config it
  // carries: the (account, commitment) pair its settlement would prove.
  const multisigPair = isPull && senderInfo?.booking?.commitment && lcAddress(senderInfo.booking.account) ? { account: senderInfo.booking.account, commitment: senderInfo.booking.commitment } : null;
  let keychainRead = null;
  if (isPull && !signedSender && senderInfo.keychain && typeof verifyKeychainSender === "function") {
    // Bounded here as well, whatever verifier is configured: no answer in
    // time, or a check that throws, reads as "the chain could not be read"
    // (KEYCHAIN_UNAVAILABLE), never as a verdict on the key.
    let timer = null;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(KEYCHAIN_UNAVAILABLE), accessKeyTimeoutMs()); timer.unref?.(); });
    keychainRead = Promise.race([Promise.resolve().then(() => verifyKeychainSender(senderInfo.keychain, { who })).then((a) => (a === KEYCHAIN_UNAVAILABLE ? a : lcAddress(a)), () => KEYCHAIN_UNAVAILABLE), late]).finally(() => clearTimeout(timer));
    // An inline key authorization proves the key only while the account's
    // own key, which signed it, is not retired: both reads must vouch.
    if (ownKeyRead) {
      const both = Promise.all([keychainRead, ownKeyRead]);
      keychainRead = both.then(([k, o]) => (k === KEYCHAIN_UNAVAILABLE || o === KEYCHAIN_UNAVAILABLE ? KEYCHAIN_UNAVAILABLE : lcAddress(k) && lcAddress(o) ? lcAddress(k) : null));
    }
  }
  // The read a route that spends before settlement waits for: the keychain
  // read, or the original-key read for a sender resting on its own key.
  const proofRead = keychainRead || (ownKeySigned ? ownKeyRead : null);
  return { senderInfo, ownKeyAccount, ownKeyRead, signedSender, ownKeySigned, multisigPair, keychainRead, proofRead };
}

/**
 * The PROVEN sender of a pull credential, or why there is none. The strict
 * reading a route takes when it must know who paid before any money moves
 * (the catalog gate's verifiedSenderRequired routes, and the credits purchase
 * route, which stores this address as the only place a repayment may go):
 *   { status: "proven", address, addresses }  the account, and every
 *       payer-side address the credential yields (the account, a keychain
 *       envelope's account and access key, the did:pkh source, the
 *       transaction's sender and its recovered signer), lowercased;
 *   { status: "unavailable" }  a chain read could not be made (send again);
 *   { status: "retired" }      the account's original key is retired on Tempo;
 *   { status: "unproven", reason }  anything else: an envelope that proves
 *       nothing (a multisig one above all), a key the chain did not vouch for.
 * Never the credential's own `source`. Never throws.
 */
export async function proveTempoPullSender(auth, opts = {}) {
  let proof;
  try { proof = startTempoSenderProof(auth, { ...opts, isPull: true }); } catch { return { status: "unproven", reason: "the transaction does not decode" }; }
  const { senderInfo, ownKeyRead, ownKeySigned, keychainRead, proofRead } = proof;
  let address = proof.signedSender;
  try {
    if (!address) {
      if (ownKeySigned) {
        const own = await ownKeyRead;
        if (own === KEYCHAIN_UNAVAILABLE) return { status: "unavailable" };
        if (own === null) return { status: "retired" };
        address = lcAddress(own);
      } else if (senderInfo?.keychain && keychainRead) {
        const proven = await proofRead;
        if (proven === KEYCHAIN_UNAVAILABLE) return { status: "unavailable" };
        address = lcAddress(proven);
      }
    }
  } catch { return { status: "unavailable" }; }
  if (!address) return { status: "unproven", reason: senderInfo?.reason || "no sender this server can prove" };
  // tempoPayerAddresses adds what the envelope names beside it: the did:pkh
  // source, the transaction's sender, the keychain account and a primitive signer.
  const addresses = [...new Set([address, lcAddress(senderInfo?.keychain?.account), lcAddress(senderInfo?.keychain?.accessKey), ...tempoPayerAddresses(auth)].filter(Boolean))];
  return { status: "proven", address, addresses, envelope: senderInfo?.envelope || null };
}

/** The key a keychain read's place is counted under (createKeychainSenderVerifier):
 *  the request's client address, an IPv6 one folded to its /64 as every
 *  per-address bound folds it; a request whose address is the CDN edge's
 *  (no proof of its client) names no one and is always a newcomer. Only the
 *  address: no header a caller writes chooses it. */
export function keychainCallerOf(req) {
  if (req && typeof req === "object" && req.ip && req.cdnUnproven !== true) return `ip:${limiterKey(String(req.ip))}`;
  return ANONYMOUS_CALLER;
}

/** Reason class + buyer words for a binding refusal (checked before any relay
 *  call). The detail is the binding check's own sentence (our words, never an
 *  upstream body); the class and hint make it actionable. Exported for tests. */
export function bindingRefusal(reason) {
  const r = String(reason || "");
  const fresh = "Request the resource again for a fresh challenge from this server and pay that one.";
  if (/does not deserialize/.test(r)) return { cls: "malformed", kind: "malformed-credential", detail: "Credential is malformed: the Authorization: Payment value does not decode.", hint: undefined };
  if (/was issued for/.test(r)) return { cls: "wrong-route", kind: "invalid-challenge", detail: `Challenge is invalid: ${r}.`, hint: `A challenge pays only the route that issued it. ${fresh}` };
  if (/HMAC/.test(r)) return { cls: "not-minted-here", kind: "invalid-challenge", detail: `Challenge is invalid: ${r}.`, hint: `The challenge id is not one this server issued (a challenge copied from another server, or edited). ${fresh}` };
  if (/realm/.test(r)) return { cls: "wrong-realm", kind: "invalid-challenge", detail: `Challenge is invalid: ${r}.`, hint: fresh };
  if (/expires in about/.test(r)) return { cls: "expiring", kind: "payment-expired", detail: `Challenge is invalid: ${r}.`, hint: `A challenge must outlive the run it pays for. ${fresh}` };
  if (/expired/.test(r)) return { cls: "expired", kind: "payment-expired", detail: `Challenge is invalid: ${r}.`, hint: `Challenges are valid for a few minutes. ${fresh}` };
  if (/currency/.test(r)) return { cls: "wrong-currency", kind: "invalid-challenge", detail: `Challenge is invalid: ${r}.`, hint: `Pay one of the currencies named in this server's tempo challenges (USDC.e first). ${fresh}` };
  if (/recipient/.test(r)) return { cls: "wrong-recipient", kind: "invalid-challenge", detail: `Challenge is invalid: ${r}.`, hint: `The challenge must name this server's Tempo payTo as recipient. ${fresh}` };
  if (/chainId/.test(r)) return { cls: "wrong-chain", kind: "invalid-challenge", detail: `Challenge is invalid: ${r}.`, hint: `Tempo payments here are on Tempo mainnet (chain 4217). ${fresh}` };
  if (/amount .* below/.test(r)) return { cls: "amount-too-low", kind: "payment-insufficient", detail: `Challenge is invalid: ${r}.`, hint: `A challenge is priced for the route it was issued on; pay the challenge from this route's own 402. ${fresh}` };
  if (/not an integer/.test(r)) return { cls: "malformed-amount", kind: "invalid-challenge", detail: `Challenge is invalid: ${r}.`, hint: fresh };
  if (/identity bound|runs longer/.test(r)) return { cls: "method-unsupported", kind: "method-unsupported", detail: `Challenge is invalid: ${r}.`, hint: undefined };
  if (/upper half of the secp256k1/.test(r)) return { cls: "high-s-signature", kind: "malformed-credential", detail: `Credential is malformed: ${r}.`, hint: "Sign the transaction again with a standard signer, which emits the low-s form (s at most half the curve order). Nothing was claimed or charged." };
  if (/payload type/.test(r)) return { cls: "malformed", kind: "malformed-credential", detail: `Credential is malformed: ${r}.`, hint: "Pay the tempo challenge with a signed transaction or the hash of the transfer you sent." };
  if (/no price/.test(r)) return { cls: "no-price", kind: "invalid-challenge", detail: `Challenge is invalid: ${r}.`, hint: "This route is free; call it without a payment." };
  return { cls: "invalid-challenge", kind: "invalid-challenge", detail: `Challenge is invalid: ${r}. Request the resource again for a fresh challenge.`, hint: undefined };
}

/** The refusal a pull credential meets on a route that requires a verified
 *  sender (checkTempoCredentialBinding's verifiedSenderRequired) when its
 *  signer is not proven. Answered before any relay call; nothing charged.
 *  Exported for tests. */
export const TEMPO_SENDER_UNVERIFIED = Object.freeze({
  cls: "sender-unverified",
  kind: "verification-failed",
  detail: "This route accepts a Tempo pull credential only when its signature proves the paying account: signed by the account's own key, or by an access key that is active for that account on Tempo or that the transaction authorizes with the account's own key. This credential's signer could not be verified, so it was not sent for validation and nothing was charged.",
  hint: "Pay with a credential signed by the account's key, or by an access key that is active on chain or carries the account's authorization for it, or pay this route over another method offered in the WWW-Authenticate header.",
});
/** A post-handler broadcast the chain refused for a cause in the wallet: the
 *  run is counted as unpaid (src/tempo-cut-runs.js). */
const UNPAID_BROADCAST_CLASSES = new Set(["insufficient-funds", "simulation-failed"]);
/** The same refusal on an ordinary route, where the credential WAS validated:
 *  a pull signed by an access key runs only once the chain confirms that key
 *  is the named account's, and it did not. Answered before any claim or
 *  broadcast; nothing charged. Exported for tests. */
export const TEMPO_KEYCHAIN_UNCONFIRMED = Object.freeze({
  cls: TEMPO_SENDER_UNVERIFIED.cls,
  kind: TEMPO_SENDER_UNVERIFIED.kind,
  detail: "This credential was validated, but it is signed by an access key, and a Tempo pull credential signed by an access key runs only once Tempo confirms that key is active for the account it names, or the transaction carries the account's own authorization of it. Tempo did not confirm this key for that account, so no run was started, the transaction was not broadcast and nothing was charged.",
  hint: "Pay with a credential signed by the account's own key, or by an access key that is active on chain or carries the account's authorization for it, or pay this route over another method offered in the WWW-Authenticate header.",
});

/** A pull credential whose sender rests on an original key Tempo has retired
 *  (T14, TIP-1113): refused before any claim, nothing charged. */
export const TEMPO_ORIGINAL_KEY_RETIRED = Object.freeze({
  cls: TEMPO_SENDER_UNVERIFIED.cls,
  kind: TEMPO_SENDER_UNVERIFIED.kind,
  detail: "This credential is signed by the original key of an account that has moved to configurable signers on Tempo, and Tempo no longer accepts that key for the account. No run was started, the transaction was not broadcast and nothing was charged.",
  hint: "Sign with the account's current signers, or pay this route over another method offered in the WWW-Authenticate header.",
});

/** The answer when the chain read of an access key could not be made: a
 *  503 with this Retry-After, nothing charged. Exported for tests. */
export const TEMPO_SENDER_CHECK_RETRY_AFTER_S = 3;
export const TEMPO_SENDER_CHECK_UNAVAILABLE_TEXT = "The access key that signed this credential could not be checked on Tempo just now, so no run was started and nothing was charged. Send the same request again in a few seconds.";

/** Best-effort amount (base units) from a credential, for the refusal log only. */
function amountOfCredential(authorizationHeader) {
  try { return String(readCredential(authorizationHeader)?.challenge?.request?.amount ?? "?"); } catch { return "?"; }
}

/** Every address that is party to a Tempo credential, read offline and
 *  lowercased: the credential's did:pkh source, the challenge recipient, and
 *  for a pull credential the transaction's sender, the keychain account and
 *  access key, the fee payer recovered from a fee payer signature, each
 *  call's target and every address-shaped word in each call's data (a
 *  transfer's recipient among them). A value that does not decode adds
 *  nothing. Never throws. Exported for tests. */
export function tempoPaymentParties(authorizationHeader) {
  const out = new Set();
  const add = (a) => { const v = lcAddress(a); if (v) out.add(v); };
  let credential;
  try { credential = readCredential(authorizationHeader); } catch { return []; }
  const m = /^did:pkh:eip155:\d+:(0x[0-9a-fA-F]{40})$/.exec(String(credential?.source || ""));
  if (m) add(m[1]);
  add(credential?.challenge?.request?.recipient);
  const p = credential?.payload;
  if (p?.type === "transaction" && typeof p.signature === "string" && /^0x7[68](?:[0-9a-fA-F]{2})+$/.test(p.signature)) {
    try {
      const tx = TxEnvelopeTempo.deserialize(p.signature);
      add(tx?.from);
      const sig = tx?.signature;
      if (sig?.type === "keychain") add(sig.userAddress);
      try {
        if (sig) {
          const signPayload = TxEnvelopeTempo.getSignPayload(TxEnvelopeTempo.from(tx));
          if (PRIMITIVE_ENVELOPES.has(sig.type)) add(SignatureEnvelope.extractAddress({ payload: signPayload, signature: sig }));
          // Every owner whose approval of a configurable account envelope
          // recovers under the account's digest of `payload` is screened.
          const owners = (env, payload) => {
            if (!MULTISIG_ENVELOPES.has(env?.type) || !env.config || !Array.isArray(env.signatures) || env.signatures.length > AccountConfig.maxSignatures) return 0;
            let digest;
            try { digest = AccountConfig.getSignPayload({ account: env.account, config: env.config, payload }); } catch { return 0; }
            let n = 0;
            for (const s of env.signatures) {
              if (!s || !PRIMITIVE_ENVELOPES.has(s.type)) continue;
              try { add(SignatureEnvelope.extractAddress({ payload: digest, signature: s })); n++; } catch { /* nothing to add */ }
            }
            return n;
          };
          if (sig.type === "keychain" && sig.inner) {
            const keyPayload = sig.version === "v1" ? signPayload : TxEnvelopeTempo.getSignPayload(TxEnvelopeTempo.from(tx), { from: lcAddress(sig.userAddress) });
            if (PRIMITIVE_ENVELOPES.has(sig.inner.type)) add(SignatureEnvelope.extractAddress({ payload: keyPayload, signature: sig.inner }));
            // A configurable account acting as an access key (TIP-1111) names
            // its own account inside the keychain envelope, and its owners'
            // approvals sign the access key's payload.
            if (MULTISIG_ENVELOPES.has(sig.inner.type)) { add(sig.inner.account); owners(sig.inner, keyPayload); }
          }
          // The account a configurable envelope acts for is screened once an
          // owner's approval recovers (as before the records redesign).
          if (owners(sig, signPayload) && sig.account) add(sig.account);
        }
      } catch { /* an unrecoverable signer adds nothing; verification refuses it */ }
      if (tx?.feePayerSignature && tx.from) {
        try { add(Secp256k1.recoverAddress({ payload: TxEnvelopeTempo.getFeePayerSignPayload(tx, { sender: tx.from }), signature: tx.feePayerSignature })); } catch { /* nothing to add */ }
      }
      for (const c of Array.isArray(tx?.calls) ? tx.calls : []) {
        add(c?.to);
        const data = typeof c?.data === "string" ? c.data.replace(/^0x/i, "") : "";
        for (let i = 8; i + 64 <= data.length; i += 64) {
          const word = data.slice(i, i + 64);
          if (/^0{24}/.test(word) && !/^0{64}$/.test(word)) add(`0x${word.slice(24)}`);
        }
      }
    } catch { /* a transaction that does not decode adds nothing; verification refuses it */ }
  }
  return [...out];
}

/** The addresses a credential names as the PAYER (the account whose funding
 *  the one-hop check reads): the did:pkh source, and for a pull credential the
 *  transaction's sender, the keychain account and the recovered primitive
 *  signer. Never the recipient, a call target or calldata. Never throws.
 *  Exported for tests. */
export function tempoPayerAddresses(authorizationHeader) {
  const out = new Set();
  const add = (a) => { const v = lcAddress(a); if (v) out.add(v); };
  let credential;
  try { credential = readCredential(authorizationHeader); } catch { return []; }
  const m = /^did:pkh:eip155:\d+:(0x[0-9a-fA-F]{40})$/.exec(String(credential?.source || ""));
  if (m) add(m[1]);
  const p = credential?.payload;
  if (p?.type === "transaction" && typeof p.signature === "string" && /^0x7[68](?:[0-9a-fA-F]{2})+$/.test(p.signature)) {
    try {
      const tx = TxEnvelopeTempo.deserialize(p.signature);
      add(tx?.from);
      const sig = tx?.signature;
      if (sig?.type === "keychain") add(sig.userAddress);
      else if (sig && PRIMITIVE_ENVELOPES.has(sig.type)) {
        try { add(SignatureEnvelope.extractAddress({ payload: TxEnvelopeTempo.getSignPayload(TxEnvelopeTempo.from(tx)), signature: sig })); } catch { /* nothing to add */ }
      }
    } catch { /* nothing to add */ }
  }
  return [...out];
}

/**
 * What a Tempo screen refusal records (src/sanctions-events.js). A row names
 * an address only once the payment is verified: the sender the relay or the
 * chain settled on (`settled`, read after mppx validated the credential), and
 * only when that sender is listed (for the funding check: when it is the
 * funded payer, `only`). Every refusal before validation, and one whose listed
 * address is not the settled sender (a source, keychain account, configurable
 * account, call target or calldata word the credential states), is counted in
 * the hour's address-free aggregate. Never throws; never changes the refusal.
 */
function recordTempoRefusal(settled, phase, detailOf, { only = null, funded = false } = {}) {
  try {
    const senders = [...new Set((Array.isArray(settled) ? settled : []).map(lcAddress).filter(Boolean))];
    let address = null;
    if (senders.length) {
      if (funded) address = only && senders.includes(only) ? only : null;
      else { const w = screenAddresses(senders); address = w && w.ok === false && w.reason === "listed" ? w.address : null; }
    }
    if (address) recordSanctionsEvent({ kind: "screen-hit", address, rail: "tempo", detail: detailOf(address) }).catch(() => {});
    else recordSanctionsAggregate({ kind: "unproven-refusal", reason: senders.length ? "not-the-payer" : "before-verify", rail: "tempo" }).catch(() => {});
  } catch { /* never changes the refusal */ }
}

/** Tests: the recorder itself (settled senders, phase, detail, options). */
export const __recordTempoRefusalForTests = (...a) => recordTempoRefusal(...a);

/** Direct mode's payment-party screen. null when every party passes, else the
 *  refusal result validate/broadcast return (screen-rejected or
 *  screen-unavailable). The address in `error` is masked. */
function screenTempoParties(authorizationHeader, phase, extra = []) {
  const parties = [...tempoPaymentParties(authorizationHeader), ...extra.map(lcAddress).filter(Boolean)];
  const blockedWallet = blockedWalletAmong(parties);
  if (blockedWallet) return { ok: false, cls: "wallet-blocked", error: `wallet ${phase}: party ${maskOne(blockedWallet)} is blocked`, reason: "wallet_blocked", requestId: null, relayMessage: null };
  const v = screenAddresses(parties);
  if (v.ok) return null;
  if (v.reason === "listed") {
    recordTempoRefusal(extra, phase, (w) => `Tempo payment party, ${phase}`);
    return { ok: false, cls: "screen-rejected", error: `screen ${phase}: party ${maskOne(v.address)} is on the OFAC SDN list (${parties.length} parties screened)`, reason: "a payment address is on the OFAC SDN list", requestId: null, relayMessage: null };
  }
  return { ok: false, cls: "screen-unavailable", error: `screen ${phase}: no list loaded (status ${sanctionsScreenStatus()})`, reason: "payment-party screening unavailable", requestId: null, relayMessage: null };
}
/** The one-hop funding check (src/sanctions-screen.js screenFunding) for the
 *  credential's payers plus `extra`. null when it passes, is only flagged, or
 *  could not run (the exact match above is then the only screen), else a
 *  screen-rejected refusal naming both addresses masked and the amount. */
async function screenTempoFunding(authorizationHeader, phase, extra = []) {
  const payers = [...new Set([...tempoPayerAddresses(authorizationHeader), ...extra.map(lcAddress).filter(Boolean)])];
  if (!payers.length) return null;
  let v;
  try { v = await screenFunding(payers); } catch { v = { ok: true }; }
  if (v.ok) return null;
  // Funded by a listed address: recorded only for the settled sender, when it is the payer read.
  recordTempoRefusal(extra, phase, () => `Tempo payer funded by a listed address${v.funder ? ` ${v.funder}` : ""}, ${phase}`, { only: lcAddress(v.payer), funded: true });
  const amount = Number.isFinite(v.listedUsd) ? ` $${v.listedUsd.toFixed(6)} in ${v.count} transfer(s), ${(v.share * 100).toFixed(2)}% of inflows read` : "";
  return { ok: false, cls: "screen-rejected", error: `screen ${phase}: funded by a listed address (payer ${maskOne(v.payer)}, funder ${v.funder ? maskOne(v.funder) : "cached verdict"}${amount})`, reason: "a payment address is on the OFAC SDN list", requestId: null, relayMessage: null };
}

/** Non-mutating check (credential shape, relay pre-validation). The HMAC /
 *  route binding is checkTempoCredentialBinding above - this only asks the
 *  relay whether the signed transaction is valid FOR THE CHALLENGE IT CARRIES,
 *  which is necessary but never sufficient. Never broadcasts, never moves money. */
// A sponsored pull is settled by this server (sponsorMethod), so it is screened
// as direct mode screens, and it runs only for a sender the gate can prove: a
// sender only the chain could vouch for after the fact (a multisig envelope,
// any shape inspectTempoSender cannot prove) is declined before anything is
// claimed, nothing charged, and that client's next challenges are not sponsored.
function sponsoredSenderProven(authorizationHeader) {
  const s = inspectTempoSender(authorizationHeader);
  return Boolean(s.verified || s.keychain || (s.booking && s.booking.ledger == null && s.booking.account));
}
const SPONSOR_DECLINED = (why) => ({ ok: false, cls: "fee-sponsor-declined", error: `fee sponsorship declined: ${why}`, reason: "fee sponsorship declined", requestId: null, relayMessage: null });
export async function validateTempoCredential(authorizationHeader, { pushSender = tempoPushSender } = {}) {
  const sponsored = isSponsoredTempoCredential(authorizationHeader);
  if (sponsored) {
    const pull = (() => { try { return readCredential(authorizationHeader)?.payload?.type === "transaction"; } catch { return false; } })();
    if (pull && !sponsoredSenderProven(authorizationHeader)) { withholdSponsorshipForCurrentClient(); return SPONSOR_DECLINED("sender not proven"); }
    if (pull && signingHalted()) return SPONSOR_DECLINED("outbound signing is halted");
    if (pull && !sponsorMethod()) return SPONSOR_DECLINED("no sponsor key");
  }
  const direct = sponsored || tempoSettlementMode() === "direct";
  if (direct) {
    const refused = screenTempoParties(authorizationHeader, "before validate") || await screenTempoFunding(authorizationHeader, "before validate");
    if (refused) return refused;
  } else {
    // Relay mode: the payer addresses only (src/payer-screen-rails.js); no list loaded serves unscreened.
    const refused = relayPayerScreen(tempoPayerAddresses(authorizationHeader), "before validate");
    if (refused) { recordTempoRefusal([], "before validate", () => ""); return refused; }
  }
  try {
    const [validation] = await withRelayTrace(() => Method.validateCredential((sponsored && sponsorMethod()) || tempoMethod(), canonicalCredential(authorizationHeader) || authorizationHeader));
    // The sender mppx itself settled on (a push transfer's on-chain sender,
    // a pull transaction's signer, and since mppx 0.13.5 the payer its
    // matched transfers debited): screened too, before anything is claimed
    // or broadcast.
    if (direct) {
      const settledSenders = [validation?.details?.sender, validation?.receipt?.from, validation?.payer];
      const refused = screenTempoParties(authorizationHeader, "after validate", settledSenders) || await screenTempoFunding(authorizationHeader, "after validate", settledSenders);
      if (refused) return refused;
    } else {
      // A PUSH credential names no signer this server can recover, and its
      // `source` is whatever the client wrote: the transfer's sender is read
      // from the chain once the relay has confirmed it, and screened with the
      // relay's settled sender before the hash is claimed. A push whose
      // sender the chain read does not name (a `source` is only the client's
      // claim) is refused, unclaimed, rather than served unscreened; the same
      // credential sent again pays once the sender can be read.
      const push = pushHashOf(authorizationHeader) !== null;
      const pushFrom = push ? await readPushSenderBounded(pushSender, authorizationHeader) : null;
      const settled = [validation?.details?.sender, validation?.receipt?.from, validation?.payer, pushFrom];
      if (push && !pushFrom) {
        return { ok: false, cls: "payer-unreadable", error: "after validate (relay mode): the push transfer's sender could not be read from the chain", reason: "payer-unreadable", requestId: null, relayMessage: null, pushSender: null };
      }
      const refused = relayPayerScreen(settled, "after validate");
      if (refused) { recordTempoRefusal(settled, "after validate", () => "Tempo payer (relay mode), after validate"); return push ? { ...refused, pushSender: pushFrom } : refused; }
      if (push) return { ok: true, validation, pushSender: pushFrom };
    }
    return { ok: true, validation };
  } catch (e) {
    // mppx's VerificationFailedError.message is ALWAYS the bare "Payment
    // verification failed." — the relay's verdict is elsewhere; see
    // describeRelayFailure for where.
    return { ok: false, error: describeRelayFailure(e), reason: buyerReason(e), cls: classifyTempoRefusal(e), ...relayRefusalFields(e) };
  }
}

/**
 * A push finalize failure whose answer cannot say whether the relay claimed
 * the hash. Only a failure before any request byte was sent (a connect-phase
 * error) or a refusal of our own credentials or rate (401, 403, 429) proves
 * the relay never acted on the broadcast; a connection lost after the request
 * was written, or a 5xx, may follow a claim the answer never reached us for.
 * A result that does not say which (connectPhase or relayStatus missing) is
 * read as ambiguous: booking a debt that a later served claim voids is the
 * safe side, a transfer charged and recorded nowhere is not.
 */
/**
 * The late-landing watch for a PULL credential answered 402 after its
 * broadcast failed and the chain check found nothing. The relay may still
 * submit the transaction (its own retry, a queue) inside the credential's
 * validity, after the check's last read: a charge with no record. So the
 * chain is read again on its own after the answer, once per delay in
 * TEMPO_LATE_CONFIRM_DELAYS_MS (default 15 s, 45 s, 2 min: past any pull
 * credential's validity, after which the transaction can no longer land),
 * and a transaction found is handed to `onLanded` (booked owed as a charged
 * failure). At most TEMPO_LATE_CONFIRM_MAX_WATCHES run at once per process.
 * With a durable ledger configured (configureTempoLateWatches; server.js) and
 * a `record` passed, every watch is written to it first: one past the bound,
 * one whose process stops mid-watch, one whose last read failed and one whose
 * booking did not land are each read and booked by the ledger's sweep
 * (src/tempo-late-watches.js) instead of being lost.
 */
export const LATE_LANDED_CLASS = "landed-after-402";
/** The late-watch entry kind for a push answered 503 payer-unreadable. */
export const PUSH_SENDER_UNREAD_KIND = "push-sender-unread";
function lateConfirmDelays(env = process.env) {
  const raw = String(env.TEMPO_LATE_CONFIRM_DELAYS_MS ?? "").trim();
  if (raw === "off") return [];
  const list = raw ? raw.split(",").map((x) => Number(x.trim())).filter((n) => Number.isFinite(n) && n >= 0 && n <= 30 * 60_000) : [];
  return list.length ? list.slice(0, 6) : [15_000, 45_000, 120_000];
}
function lateConfirmMaxWatches(env = process.env) {
  const n = Number(env.TEMPO_LATE_CONFIRM_MAX_WATCHES);
  return Number.isInteger(n) && n >= 0 ? n : 200;
}
let lateWatches = 0;
let lateLedger = null;
/** A late-watch entry for a pull taken before its run (recordTaken), and the longest such a run can take. */
const TAKEN_BEFORE_RUN_KIND = "taken-before-run", TAKEN_RUN_MAX_MS = 30 * 60_000;
/** The durable record of late-landing watches (src/tempo-late-watches.js); null for none. */
export function configureTempoLateWatches(ledger) { lateLedger = ledger || null; }
export function watchLateTempoLanding(auth, { confirm, onLanded, delays = lateConfirmDelays(), log = console.warn, record = null } = {}) {
  if (typeof confirm !== "function" || typeof onLanded !== "function" || !delays.length) return false;
  const sorted = [...delays].sort((a, b) => a - b);
  const started = Date.now();
  const durable = lateLedger && record ? lateLedger : null;
  const key = durable ? lateWatchKey(auth) : null;
  // Written before the watch can start, so a watch this process never runs
  // (past the bound) or does not finish is still on record.
  const stored = durable ? durable.record(key, { auth, startedAt: started, lastDelayMs: sorted[sorted.length - 1], ...record }) : null;
  if (lateWatches >= lateConfirmMaxWatches()) {
    log(durable ? "[mpp-tempo] late-landing watch past the per-process bound: left to the durable sweep" : "[mpp-tempo] late-landing watch skipped: the per-process bound is reached");
    return false;
  }
  lateWatches++;
  if (durable) durable.own(key);
  void (async () => {
    // Done means answered: a landing booked, or every read made and none
    // found with the last one read. Anything else stays on record for the sweep.
    let done = false;
    try {
      let lastFailed = false;
      for (const at of sorted) {
        const wait = Math.max(0, started + at - Date.now());
        await new Promise((r) => { const t = setTimeout(r, wait); if (typeof t.unref === "function") t.unref(); });
        let found = null;
        const trace = {};
        try { found = await confirm(auth, { attempts: 1, delayMs: 0, trace }); } catch { found = null; trace.error = trace.error || "threw"; }
        if (found?.txId) { done = (await onLanded(found)) !== false; return; }
        lastFailed = !!trace.error;
      }
      done = !lastFailed;
    } catch (e) {
      log(`[mpp-tempo] late-landing watch failed: ${String(e?.message || e).slice(0, 120)}`);
    } finally {
      lateWatches--;
      if (durable) {
        durable.release(key);
        try { await stored; if (done) await durable.remove(key); } catch { /* the sweep reads it again */ }
      }
    }
  })();
  return true;
}
/** Test seam: how many late-landing watches are running. */
export function _lateTempoWatchCount() { return lateWatches; }

export function pushFinalizeAmbiguous(f) {
  if (!f || f.ok) return false;
  if (f.cls === "relay-unreachable") return f.connectPhase !== true;
  if (f.cls === "relay-unavailable") return ![401, 403, 429].includes(Number(f.relayStatus));
  return false;
}

/** Terminal — actually settles via Tempo's relay. Callers MUST only invoke
 *  this after a successful (<400) handler response; see the server wiring
 *  in server.js for the buffer-then-decide discipline this depends on. */
export async function broadcastTempoCredential(authorizationHeader) {
  const sponsored = isSponsoredTempoCredential(authorizationHeader);
  // Again at the broadcast: the list may have refreshed since validation.
  if (sponsored || tempoSettlementMode() === "direct") {
    const refused = screenTempoParties(authorizationHeader, "before broadcast");
    if (refused) return refused;
  }
  const sponsor = sponsored ? sponsorMethod() : null;
  if (sponsored && (!sponsor || signingHalted())) return SPONSOR_DECLINED(sponsor ? "outbound signing is halted" : "no sponsor key");
  try {
    const challengeId = sponsor ? (() => { try { return readCredential(authorizationHeader)?.challenge?.id || null; } catch { return null; } })() : null;
    const [receipt] = await withRelayTrace(() => (sponsor
      ? runSponsoredBroadcast(challengeId, () => Method.broadcastCredential(sponsor, canonicalCredential(authorizationHeader) || authorizationHeader))
      : Method.broadcastCredential(tempoMethod(), canonicalCredential(authorizationHeader) || authorizationHeader)));
    return { ok: true, receipt };
  } catch (e) {
    const trace = e?.__relayTrace || {};
    return { ok: false, error: describeRelayFailure(e), reason: buyerReason(e), cls: classifyTempoRefusal(e), ...relayRefusalFields(e), connectPhase: trace.connectPhase === true, relayStatus: Number(trace.relayUnavailable) || null };
  }
}

/** mppx's broadcastCredential already returns a properly-shaped
 *  Receipt.Receipt ({method:"tempo", status:"success", reference, timestamp});
 *  the Payment-Receipt header and its reverse (the tx reference, for the
 *  sales-ledger tally in server.js) are the method-agnostic pair in
 *  mpp-receipt.js, the same role receiptFromPaymentResponse and
 *  txFromPaymentResponse play on the evm side. */
export { tempoReceiptHeader, tempoTxFromReceiptHeader };

// Test-only hook: force the memoized method to rebuild on the next call.
/** Test seam: the relay fetch wrapper under a fresh trace. */
export async function __testRelayFetch(url, init) {
  const trace = {};
  try { return { res: await relayTrace.run(trace, () => relayFetch(url, init)), trace }; }
  catch (error) { return { error, trace }; }
}
/** Test seam: `fn(relayFetch)` under a fresh relay trace, its failure read the
 *  way the gate reads one (the class and whether the trace met a network error). */
export async function __testGateRefusal(fn) {
  try { await withRelayTrace(() => fn(relayFetch)); return { ok: true }; }
  catch (e) { return { ok: false, cls: classifyTempoRefusal(e), networkError: e?.__relayTrace?.networkError === true, error: describeRelayFailure(e) }; }
}
export function __testResetMethodCache() {
  cachedSponsorMethod = null;
  cachedSponsorKey = "";
  cachedMethod = null;
  cachedKey = "";
}

// ---------------------------------------------------------------------------
// Express wiring — two SEPARATE middlewares, both no-ops unless tempoEnabled().
// Deliberately not folded into mpp-shim.js: that file is a pure evm↔x402
// translator, and Tempo settles through a wholly different path (Tempo's own
// relay, never @x402/express). See server.js for exact mount order.
// ---------------------------------------------------------------------------

/** OUTBOUND: append a `method: "tempo"` challenge to a 402's WWW-Authenticate
 *  header, alongside whatever mpp-shim.js already put there for "evm". Reads
 *  the route's price via `priceFor` (server.js supplies a CATALOG lookup) —
 *  never invents a price, and mints nothing for a route it can't price.
 *  Returns null (mount nothing) when tempoEnabled() is false. */
/** Whether a route is offered a tempo challenge at all. ONE predicate, read by
 *  the 402 appender below and by the /openapi.json discovery offers, so the
 *  document never promises a method the live 402 withholds. Identity-bound
 *  routes are paid with the payer AS the identity and a tempo credential
 *  carries no verified payer; long-running routes outlive a pull credential. */
export function tempoOfferedFor(item) {
  return !!item && !item.identityBound && !item.longRunning;
}

// Challenge ORDER. mppx picks the first challenge it has a method for (ties on
// its own preference weights break on header order) and never falls back to
// the next one when a credential is refused. So the tempo challenge leads the
// header - an agent holding Tempo funds and a Base wallet pays over Tempo -
// EXCEPT for a client whose tempo credential the relay just refused (an empty
// Tempo balance is the common case): that client would pick tempo again on
// every retry and never reach the Base challenge it can pay. For a while after
// such a refusal it gets the old order, evm first. Keyed like the wrong-domain
// steering (ip + User-Agent); an empty User-Agent is never keyed.
const TEMPO_DEMOTE_MS = Number(process.env.MPP_TEMPO_DEMOTE_MS || 30 * 60 * 1000);
const TEMPO_DEMOTE_MAX = 2000;
const tempoDemoted = new Map(); // fingerprint -> expiresAt
export function noteTempoRefusal(req, now = Date.now()) {
  const key = clientFingerprint(req);
  if (!key) return false;
  if (tempoDemoted.size >= TEMPO_DEMOTE_MAX) {
    for (const [k, exp] of tempoDemoted) if (exp <= now) tempoDemoted.delete(k);
    if (tempoDemoted.size >= TEMPO_DEMOTE_MAX) tempoDemoted.delete(tempoDemoted.keys().next().value);
  }
  tempoDemoted.set(key, now + TEMPO_DEMOTE_MS);
  return true;
}
export function tempoLeads(req, now = Date.now()) {
  const key = clientFingerprint(req);
  if (!key) return true;
  const exp = tempoDemoted.get(key);
  if (!exp) return true;
  if (exp <= now) { tempoDemoted.delete(key); return true; }
  return false;
}
/** Test seam only. */
export function _resetTempoDemotion() { tempoDemoted.clear(); }

export function createTempoChallengeAppender({ realm, secretKey, priceFor }) {
  if (!tempoConfigured()) return null;
  return function tempoChallengeAppender(req, res, next) {
    const origWriteHead = res.writeHead;
    res.writeHead = function tempoWriteHead(...args) {
      try {
        // A client that has proven it signs EIP-3009 under the wrong token
        // domain is being steered to our x402 path, and that only works if
        // the 402 carries NO Payment challenge at all - so the tempo half is
        // withheld too, not just the evm one. See src/mpp-fallback.js.
        if (res.statusCode === 402 && !mppChallengesSuppressed(req)) {
          const item = priceFor(req.method, req.path, req);
          // Identity-bound routes (wallet-keyed memory, my-usage) are paid
          // with the payer AS the identity; a tempo credential carries no
          // verified payer, so no tempo challenge is offered for them.
          if (tempoOfferedFor(item)) {
            const header = mintTempoChallenge({
              priceUsd: item.priceUsd,
              description: item.description,
              realm,
              secretKey,
              sponsored: sponsorChargeFor(req),
            });
            if (header) {
              const existing = res.getHeader("WWW-Authenticate");
              res.setHeader("WWW-Authenticate", !existing ? header : tempoLeads(req) ? `${header}, ${existing}` : `${existing}, ${header}`);
            }
          }
        }
      } catch {
        // Additive only — never let challenge-minting break the response.
      }
      return origWriteHead.apply(this, args);
    };
    // The rest of the request runs with its client in reach of a sponsored
    // send's booking (src/tempo-charge-sponsor.js).
    runWithSponsorContext(req, next);
  };
}

// The headers an input refusal names for its answer (a Retry-After), own
// string values only.
function setRefusalHeaders(res, headers) {
  if (!headers || typeof headers !== "object") return;
  for (const [k, v] of Object.entries(headers)) if (typeof v === "string" && /^[A-Za-z-]{1,40}$/.test(k)) res.setHeader(k, v);
}
/** INBOUND: the settlement gate itself. Buffers the real route handler's
 *  response (mirrors @x402/express's own writeHead/write/end/flushHeaders
 *  buffering, node_modules/@x402/express/dist/esm/index.mjs) so broadcast —
 *  the terminal, money-moving call — only ever happens AFTER a successful
 *  (<400) handler response. A non-tempo request is untouched: this is a
 *  no-op unless the Authorization header is a well-formed tempo credential.
 *  `validate`/`broadcast` are injectable (default to the real relay-backed
 *  functions above) so the ordering invariant — handler runs before
 *  broadcast, broadcast only on a successful handler — can be proven in a
 *  fast, deterministic offline test without needing Tempo's real relay wire
 *  format, same pattern mpp-index.js uses for its own injectable `verify`.
 *
 *  `replayGuard` (optional but always passed by server.js in production) is
 *  a src/replay-guard.js instance — dedicated to Tempo, never shared with
 *  the x402 one, since credential identity spaces never collide. THIS gate
 *  bypasses the whole PoW/replay-guard/x402mw dispatcher (that guard only
 *  understands EIP-3009 nonces), so without a Tempo-specific claim here, one
 *  signed credential fired concurrently at the same route could trigger N
 *  free handler executions before Tempo's relay rejects the (N-1) duplicate
 *  broadcasts at settlement time — the same "Five Attacks on x402" Attack II
 *  class replay-guard.js documents, just unguarded on this second path. */
export function createTempoGate({ validate = validateTempoCredential, broadcast = broadcastTempoCredential, confirmSettlement = null, earlyConfirm = null, replayGuard, secretKey, realm, priceFor, preValidate = null, verifyKeychainSender = verifyTempoKeychainSender, verifyOriginalKey = null, pushSender = tempoPushSender, onPushNotClaimed = null, onPushInputRefused = null, pushClaimAllowed = null, pushRowOf = null, pushSaleOf = null, syntheticOf = () => false, now = Date.now, heldCredit = null, cutRuns = createCutRuns(), onCutRun = () => {} } = {}) {
  if (!tempoConfigured()) return null;
  // Fail CLOSED on the binding inputs: a gate that cannot verify "we minted
  // this challenge for this price" must not exist, because its existence is
  // what lets a tempo credential bypass the whole x402/PoW dispatcher.
  if (!secretKey || typeof priceFor !== "function") {
    console.error("[mpp-tempo] REFUSING to mount the Tempo gate: secretKey (MPP_SECRET_KEY) and priceFor are required to bind credentials to minted challenges and route prices");
    return null;
  }
  // A landed transaction is on the books once its hash holds a refund row in
  // any state (owed, sending, paid, void): booking it again would change nothing.
  const lateRowExists = async (txId) => {
    if (typeof pushRowOf !== "function") return false;
    try { return !!(await pushRowOf(String(txId).toLowerCase())); } catch { return false; }
  };
  // A PUSH credential refused because its wallet is blocked
  // (wallet-blocked: WALLET_BLOCKLIST, or at run time). The transfer is final
  // before the request, so "nothing was charged" would be false once it has
  // landed. A blocked wallet is refused on terms, not on a sanctions list: its
  // money is not held as blocked property (screen-rejected is never booked)
  // but returned, so a transfer the chain shows paying our recipient is booked
  // as owed to its sender, keyed on the hash like every unclaimed push.
  // Only a transfer this server has not claimed: one that already paid a
  // request (a ledger row that is not owed, a sale booked on the hash, or the
  // credential consumed or in flight in the replay store) books nothing, so a
  // credential served before its wallet was blocked is never also refunded.
  // `claim` (the paid path, which has not claimed the credential yet): take
  // the replay claim first, consume it once a debt stands, release it
  // otherwise. Resolves whether a debt stands for it. Never throws.
  async function bookBlockedPush(req, auth, v, amountAtomic, { claim = null } = {}) {
    const hash = pushHashOf(auth);
    if (!hash || typeof onPushNotClaimed !== "function") return false;
    const replayKey = claim && replayGuard ? tempoReplayKey(auth) : null;
    let claimed = false;
    let owed = false;
    try {
      let row = null;
      if (typeof pushRowOf === "function") { try { row = (await pushRowOf(hash)) || null; } catch { return false; } }
      // Claimed and served (void), being refunded or refunded: nothing to book.
      if (row && row.status !== "owed") return false;
      if (typeof pushSaleOf === "function") {
        let sale = null;
        // Unreadable: not known to be unclaimed, so nothing is booked.
        try { sale = await pushSaleOf(hash); } catch { return false; }
        if (sale) return false;
      }
      if (replayKey) {
        const verdict = await replayGuard.begin(replayKey, undefined, { requireShared: claim.requireShared === true });
        // Consumed or in flight: the credential paid (or is paying) a request.
        // Unavailable: not checked, so nothing is booked now; the same
        // credential sent again once the store answers is booked then.
        if (verdict !== "ok") return row?.status === "owed";
        claimed = true;
      }
      const payer = lcAddress(v?.pushSender) || await readPushSenderBounded(pushSender, auth);
      // No transfer the chain shows: nothing landed to return.
      if (!payer) return false;
      const amountUsd = /^\d+$/.test(String(amountAtomic)) ? Number(amountAtomic) / 10 ** envDecimals() : NaN;
      owed = (await onPushNotClaimed(req, { hash, payer, amountAtomic: String(amountAtomic), amountUsd, cls: "wallet-blocked" })) === true;
      return owed;
    } catch { return false; } finally {
      // Booked: the credential is consumed, so the transfer is repaid and
      // never also served. Not booked: released, nothing was claimed.
      if (claimed) (owed ? replayGuard.settle(replayKey) : replayGuard.release(replayKey)).catch(() => {});
    }
  }
  const blockedPushProblem = (owed) => mppProblem(TEMPO_REFUSAL_CLASSES["wallet-blocked"].kind, `${WALLET_BLOCKED_DETAIL} The transfer this credential names was not claimed${owed ? " and is recorded as owed to the sender, repaid after on-chain proof." : "."}`, { status: TEMPO_REFUSAL_CLASSES["wallet-blocked"].status, hint: TEMPO_REFUSAL_CLASSES["wallet-blocked"].hint, details: { reason: "wallet-blocked", transferClaimed: false, ...(owed ? { refundOwed: true } : {}) } });
  /** One pass of the durable late-landing sweep (src/tempo-late-watches.js). */
  // A push answered 503 payer-unreadable (watchUnreadPush): once its
  // challenge has expired, the hash is done when a ledger row or a sale
  // already holds it (a retry claimed it); otherwise its sender is read again
  // (a failed read keeps the entry for the next tick).
  async function readUnreadPush(auth, trace) {
    const hash = pushHashOf(auth);
    if (!hash) return null;
    if (await lateRowExists(hash)) return { txId: hash, onBooks: true };
    if (typeof pushSaleOf === "function") {
      let sale = null;
      try { sale = await pushSaleOf(hash); } catch { trace.error = "sale unreadable"; return null; }
      if (sale) return { txId: hash, onBooks: true };
    }
    const from = await readPushSenderBounded(pushSender, auth);
    if (!from) { trace.error = "sender unreadable"; return null; }
    return { txId: hash, from };
  }
  // Book it: the credential's replay claim is taken first (consumed or in
  // flight: a retry paid or is paying with it, nothing booked), the sender is
  // screened (on the OFAC SDN list: never booked as owed, the entry is
  // cleared; a blocked wallet is booked as owed, as bookBlockedPush books
  // it), and the claim is consumed once a debt stands, released otherwise.
  async function bookUnreadPush(e, found) {
    if (found.onBooks) return true;
    const hash = String(found.txId).toLowerCase();
    const replayKey = replayGuard ? tempoReplayKey(e.auth) : null;
    let claimed = false;
    let owed = false;
    try {
      if (replayKey) {
        const verdict = await replayGuard.begin(replayKey, undefined, { requireShared: true });
        if (verdict === "consumed") return true;
        if (verdict !== "ok") return false;
        claimed = true;
      }
      const refused = relayPayerScreen([found.from], "late push sweep");
      if (refused && refused.cls !== "wallet-blocked") {
        console.warn(`[mpp-tempo] push transfer whose sender was unread at claim (${e.method} ${e.path} tx=${hash}): sender refused by the payment screen (${refused.cls}), not booked as owed`);
        return true;
      }
      const amountAtomic = String(e.amountAtomic ?? "");
      const amountUsd = /^\d+$/.test(amountAtomic) ? Number(amountAtomic) / 10 ** envDecimals() : NaN;
      const stub = { method: e.method, path: e.path, originalUrl: e.path, headers: {}, header: () => undefined, mppTempoLedgerPayer: found.from, __lateWatchSynthetic: !!e.synthetic };
      try { owed = (await onPushNotClaimed(stub, { hash, payer: found.from, amountAtomic, amountUsd, cls: refused ? "wallet-blocked" : "payer-unreadable" })) === true; } catch { owed = false; }
      console.warn(`[mpp-tempo] CHARGED-BUT-NOT-SERVED: a push transfer whose sender was unread at claim was not claimed before its challenge expired (${e.method} ${e.path} tx=${hash}) - ${owed ? "recorded as owed in the refund ledger" : "NOT recorded"}`);
      return owed || await lateRowExists(hash);
    } catch { return false; } finally {
      if (claimed) (owed ? replayGuard.settle(replayKey) : replayGuard.release(replayKey)).catch(() => {});
    }
  }
  async function sweepLateWatches() {
    if (!lateLedger || typeof onPushNotClaimed !== "function") return null;
    return lateLedger.sweep({
      confirm: async (auth, opts, e) => {
        if (e?.kind === PUSH_SENDER_UNREAD_KIND) return readUnreadPush(auth, opts?.trace || {});
        if (typeof confirmSettlement !== "function") { if (opts?.trace) opts.trace.error = "no chain reader"; return null; }
        return confirmSettlement(auth, opts);
      },
      book: async (e, found) => {
        if (e?.kind === PUSH_SENDER_UNREAD_KIND) return bookUnreadPush(e, found);
        if (e?.kind === TAKEN_BEFORE_RUN_KIND && typeof pushSaleOf === "function" && await pushSaleOf(String(found.txId).toLowerCase())) return true;
        // The stored request, as the booking reads it: the route (slug), the
        // ledger payer and whether it was our own synthetic traffic.
        const stub = { method: e.method, path: e.path, originalUrl: e.path, headers: {}, header: () => undefined, mppTempoLedgerPayer: e.payer || null, __lateWatchSynthetic: !!e.synthetic };
        const amountAtomic = String(found.amountAtomic ?? e.amountAtomic);
        let owed = false;
        try { owed = (await onPushNotClaimed(stub, { hash: String(found.txId).toLowerCase(), payer: e.payer || null, amountAtomic, amountUsd: Number(amountAtomic) / 10 ** envDecimals(), cls: LATE_LANDED_CLASS })) === true; } catch { owed = false; }
        console.warn(`[mpp-tempo] CHARGED-BUT-NOT-SERVED: ${e?.kind === TAKEN_BEFORE_RUN_KIND ? "a payment taken before a run that never ended" : "a pull transaction landed after its 402"} (${e.method} ${e.path} tx=${found.txId}, found by the late-watch sweep) - ${owed ? "recorded as owed in the refund ledger" : "NOT recorded"}`);
        return owed || await lateRowExists(found.txId);
      },
    });
  }
  tempoGate.sweepLateWatches = sweepLateWatches;
  // A pull taken BEFORE its run is on the durable record until the run ends: a
  // process killed in between leaves it to the sweep, which books it as owed
  // unless its sale or its debt is on the books.
  function recordTaken(req, res, auth, amountAtomic) {
    if (!lateLedger || typeof onPushNotClaimed !== "function") return;
    const ledger = lateLedger, key = lateWatchKey(auth);
    ledger.own(key);
    const stored = ledger.record(key, { auth, startedAt: Date.now(), lastDelayMs: TAKEN_RUN_MAX_MS, kind: TAKEN_BEFORE_RUN_KIND, method: req.method, path: req.path, payer: req.mppTempoLedgerPayer || null, amountAtomic: String(amountAtomic), synthetic: !!syntheticOf(req) });
    onResponseEnd(req, res, () => { void stored.then(() => ledger.remove(key)).catch(() => {}).finally(() => ledger.release(key)); });
  }
  // A push the relay confirmed whose sender read failed (payer-unreadable):
  // on record until its challenge expires, so a transfer no retry claims is
  // booked by the sweep. True when the record holds it.
  async function watchUnreadPush(req, auth, amountAtomic) {
    if (!lateLedger || typeof onPushNotClaimed !== "function" || !pushHashOf(auth)) return false;
    const startedAt = Date.now();
    const expiresAt = (() => { try { return Date.parse(readCredential(auth)?.challenge?.expires); } catch { return NaN; } })();
    let synthetic = false;
    try { synthetic = !!syntheticOf(req); } catch { synthetic = false; }
    let stored = false;
    try {
      stored = (await lateLedger.record(lateWatchKey(auth), { auth, startedAt, lastDelayMs: Number.isFinite(expiresAt) ? Math.max(0, expiresAt - startedAt) : 0, kind: PUSH_SENDER_UNREAD_KIND, method: req.method, path: req.path, payer: null, amountAtomic: String(amountAtomic), synthetic })) === true;
    } catch { stored = false; }
    if (!stored) console.error(`[mpp-tempo] ERROR push transfer whose sender was unread at claim is NOT on the late-watch record (${req.method} ${req.path} tx=${pushHashOf(auth)}); a retry still claims it, else the MPP reconcile finds it`);
    return stored;
  }
  function challengeExpiresOf(auth) { try { return readCredential(auth)?.challenge?.expires || null; } catch { return null; } }
  return tempoGate;
  function tempoGate(req, res, next) {
    const auth = req.headers.authorization;
    const tStart = Date.now();
    if (!isTempoCredential(auth)) {
      // A "Payment" credential that does not even deserialize belongs to no
      // gate (the evm shim cannot read it either) and used to leave no line at
      // all - the 2026-09-20 553 ms refusal. Log it; evm credentials, which
      // deserialize fine, are the shim's to judge and are not logged here.
      if (typeof auth === "string" && /^payment\s/i.test(auth)) {
        let undecodable = false;
        try { readCredential(auth); } catch { undecodable = true; }
        if (undecodable) logTempoRefusal(req, { cls: "malformed", timings: { total: Date.now() - tStart } });
      }
      return next();
    }

    // Binding FIRST, before any relay round trip: is this a challenge we
    // minted, unexpired, for our payTo, in a currency we offer, on Tempo
    // mainnet, for at least this route's price? Anything else falls through
    // to a fresh 402 exactly like an invalid evm credential.
    // `now` is the clock the binding reads (a test holding a signed
    // transaction from the chain reads it at that transaction's own time).
    const judge = () => judgeCredential(req, res, next, auth, tStart);
    // A pull already taken for an earlier run of this very request, which then
    // failed (src/idempotency.js, the settle-first credit): nothing to check or
    // settle here, and the credit runs it again further on.
    if (typeof heldCredit !== "function" || pushHashOf(auth)) return judge();
    return void Promise.resolve().then(() => heldCredit(req)).catch(() => false).then((held) => (held === true ? next() : judge())).catch(next);
  }
  function judgeCredential(req, res, next, auth, tStart) {
    const binding = checkTempoCredentialBinding(auth, { secretKey, realm, priceFor, method: req.method, path: req.path, req, now: now() });
    if (!binding.ok) {
      // Not a tempo credential at all -> not our verdict to give (the evm
      // shim ahead of us already judged it). Everything else is a rejection
      // of OUR challenge binding: say so in the 402's problem+json body, with
      // a reason class and a next step.
      if (binding.reason !== "not a tempo/charge challenge") {
        const b = bindingRefusal(binding.reason);
        // A PUSH credential the ROUTE refuses (identity-bound, long-running,
        // priced above the challenge, free) names a transfer that already
        // paid a challenge this server verified as its own: "not charged"
        // would be false. The relay is asked whether the transfer pays that
        // challenge; confirmed, it is booked as owed (src/tempo-push-debts.js)
        // and the credential is consumed, so the refund run repays it. The
        // relay saying no, nothing to confirm, a credential that already paid
        // a served call or is mid-claim elsewhere, or a transfer the ledger
        // already holds: the plain refusal, nothing booked.
        const pushHash = binding.routeRefusal === true ? pushHashOf(auth) : null;
        if (pushHash) return void refuseConfirmedPush(pushHash, b).catch(() => next());
        logTempoRefusal(req, { cls: b.cls, amountAtomic: amountOfCredential(auth), timings: { total: Date.now() - tStart }, detail: `before validate: ${binding.reason}` });
        markMppProblem(req, res, mppProblem(b.kind, b.detail, { hint: b.hint, details: { reason: b.cls, charged: false } }));
      }
      return next();
    }
    async function refuseConfirmedPush(pushHash, b) {
      const amount = amountOfCredential(auth);
      const replayKey = replayGuard ? tempoReplayKey(auth) : null;
      // Each outcome below ends the claim once; a throw before one does
      // releases it, so the credential is never left claimed.
      let ended = false;
      const releaseKey = () => { if (ended) return; ended = true; if (replayGuard && replayKey) replayGuard.release(replayKey).catch(() => {}); };
      const consumeKey = () => { if (ended) return; ended = true; if (replayGuard && replayKey) replayGuard.settle(replayKey).catch(() => {}); };
      const plain = (why, timings = {}, requestId = null) => {
        logTempoRefusal(req, { cls: b.cls, amountAtomic: amount, timings: { ...timings, total: Date.now() - tStart }, detail: `before validate: ${binding.reason}; push credential, ${why}, nothing booked`, requestId });
        markMppProblem(req, res, mppProblem(b.kind, b.detail, { hint: b.hint, details: { reason: b.cls, charged: false } }));
        return next();
      };
      // The credential's identity is claimed FIRST, as the paid path does:
      // one that paid a served call (consumed) or is mid-claim on another
      // request (in flight) is never booked as owed for a call it paid. The
      // shared claim is required when another container may serve (see the
      // paid path below); with the store out the answer is the paid path's
      // 503 with Retry-After: the transfer was not read on chain and nothing
      // was checked, claimed or booked, so the same credential sent again once
      // the store answers is confirmed and booked as owed then (a plain 402
      // here would read as a verdict on the credential, which none was
      // given).
      if (replayGuard && replayKey) {
        const verdict = await replayGuard.begin(replayKey, undefined, { requireShared: sharedClaimRequired({ longRunning: binding.longRunning === true, costly: binding.sharedClaim === true, draining: drainSignal().aborted }) });
        if (verdict === "unavailable") {
          logTempoRefusal(req, { cls: "replay-store", amountAtomic: amount, timings: { total: Date.now() - tStart }, detail: `before validate: ${binding.reason}; push credential, shared replay store did not answer; refused before the claim, nothing checked, claimed or booked` });
          res.setHeader("Retry-After", "5");
          res.setHeader("Cache-Control", "no-store");
          return res.status(503).json({ error: `This route is briefly unavailable: the shared payment store did not answer, so the transfer this credential names was not checked, claimed or recorded. Send the same request again with the same credential in about 5 seconds: this route does not accept it (${b.detail}), so it is then confirmed and recorded as owed to the sending wallet, to be refunded; before the challenge expires the same credential instead pays for a request on a route that offers Tempo.`, reason: "replay-store-unavailable", transferClaimed: false });
        }
        if (verdict !== "ok") return plain(`replay guard: ${verdict}`);
      }
      try {
        // A transfer the ledger already holds: an owed row stands as it is; a
        // void (claimed and served), sending or paid row leaves nothing to book.
        let existing = null;
        if (typeof pushRowOf === "function") { try { existing = (await pushRowOf(pushHash)) || null; } catch { existing = null; } }
        if (existing && existing.status !== "owed") { releaseKey(); return plain(`transfer ${existing.status === "void" ? "already claimed and served" : `already ${existing.status}`}`); }
        const t0 = Date.now();
        let v = null;
        try { v = await validate(auth, { pushSender }); } catch (e) { v = { ok: false, cls: "unknown", error: e?.message || String(e) }; }
        const tValidated = Date.now();
        if (v?.cls === "wallet-blocked") {
          const owed = await bookBlockedPush(req, auth, v, amount);
          if (owed) consumeKey(); else releaseKey();
          logTempoRefusal(req, { cls: "wallet-blocked", amountAtomic: amount, timings: { validate: tValidated - t0, total: Date.now() - tStart }, detail: `before validate: ${binding.reason}; push credential from a blocked wallet, not claimed (${owed ? "booked as owed, credential consumed" : "no transfer read, no debt booked"})`, requestId: v?.requestId });
          markMppProblem(req, res, blockedPushProblem(owed));
          return next();
        }
        if (v?.cls === "payer-unreadable") {
          // Confirmed by the relay, sender unread: not claimed, on record
          // until the challenge expires, booked as owed then if no request
          // on a route that offers Tempo claimed it.
          releaseKey();
          const watched = await watchUnreadPush(req, auth, amount);
          logTempoRefusal(req, { cls: b.cls, amountAtomic: amount, timings: { validate: tValidated - t0, total: Date.now() - tStart }, detail: `before validate: ${binding.reason}; push credential, transfer confirmed, sender unread, not claimed (${watched ? "on the late-watch record" : "NOT on record"})`, requestId: v?.requestId });
          const expires = challengeExpiresOf(auth);
          const tail = watched
            ? ` If no request claims it by then, its sender is read from the chain again and the transfer is recorded as owed to the sending wallet and repaid after on-chain proof, unless that wallet is on the OFAC SDN list.`
            : "";
          markMppProblem(req, res, mppProblem(b.kind, `${b.detail} The transfer you sent has not been claimed; until the challenge expires${expires ? ` (${expires})` : ""} the same credential pays for a request on a route that offers Tempo.${tail}`, { hint: b.hint, details: { reason: b.cls, transferClaimed: false, ...(watched ? { owedIfUnclaimed: true } : {}) } }));
          return next();
        }
        if (!v?.ok) { releaseKey(); return plain(`transfer not confirmed by the relay (${v?.cls || "unknown"})`, { validate: tValidated - t0 }, v?.requestId); }
        let owed = !!existing;
        if (!existing && typeof onPushInputRefused === "function") {
          const payer = await readPushSenderBounded(pushSender, auth);
          const amountUsd = /^\d+$/.test(amount) ? Number(amount) / 10 ** envDecimals() : NaN;
          try { owed = (await onPushInputRefused(req, { hash: pushHash, payer, amountAtomic: amount, amountUsd, status: 402 })) === true; } catch { owed = false; }
        }
        // Booked as owed: the credential is consumed, as a finalize refusal
        // consumes it, so the transfer is repaid and never also served. Not
        // booked: released, so it still pays on a route that offers Tempo.
        if (owed) consumeKey(); else releaseKey();
        logTempoRefusal(req, { cls: b.cls, amountAtomic: amount, timings: { validate: tValidated - t0, total: Date.now() - tStart }, detail: `before validate: ${binding.reason}; push credential, transfer confirmed and not claimed (${owed ? `booked as owed${existing ? " already" : ""}, credential consumed` : "no debt booked"})`, requestId: v?.requestId });
        const expires = (() => { try { return readCredential(auth)?.challenge?.expires || null; } catch { return null; } })();
        const detail = `${b.detail} The transfer you sent has not been claimed${owed
          ? " and is recorded as owed to the sender, to be refunded; it pays for no further request."
          : `; until the challenge expires${expires ? ` (${expires})` : ""} the same credential pays for a request on a route that offers Tempo.`}`;
        markMppProblem(req, res, mppProblem(b.kind, detail, { hint: b.hint, details: { reason: b.cls, charged: false, transferClaimed: false, ...(owed ? { refundOwed: true } : {}) } }));
        return next();
      } catch (e) {
        releaseKey();
        throw e;
      }
    }

    // The request's own input is checked BEFORE the relay round trip. A paid
    // call whose body the handler would refuse with a 400 used to spend ~1.2 s
    // on relay validation first (2026-09-23, a first paid call): nothing was
    // charged, but the buyer waited for a verdict the input had already
    // decided. Only a credential that has already passed the binding check
    // reaches this, so an unpaid request still gets its 402 first - the same
    // order as x402, where an unpaid bad body is a 402 and a paid one reaches
    // the handler's 400. Answered here: nothing validated, nothing broadcast.
    // Not for a PUSH credential: its transfer is already on chain, so "not
    // charged" would be false. It is input-checked below, after the relay has
    // confirmed the transfer and BEFORE the hash is claimed.
    if (typeof preValidate === "function" && binding.payloadType !== "hash") {
      let bad = null;
      try { bad = preValidate(req); } catch { bad = null; }
      if (bad && bad.status >= 400 && bad.status < 500) {
        logTempoRefusal(req, { cls: "input-invalid", amountAtomic: binding.amountAtomic, timings: { total: Date.now() - tStart }, detail: String(bad.body?.error || "").slice(0, 160) });
        res.setHeader("Cache-Control", "no-store");
        setRefusalHeaders(res, bad.headers);
        return res.status(bad.status).json({ ...bad.body, charged: false });
      }
    }

    // WHO PAID (pull credentials only; a push transfer is on chain before
    // this request and is finalized before the handler). The signature proves
    // a primitive-key sender outright. A keychain sender is proven by an
    // on-chain read of its access key (active, or absent with the account's
    // own authorization carried inline), started here beside relay validation.
    // A route that spends before the buyer's payment settles
    // (verifiedSenderRequired) waits for that proof and refuses a pull
    // credential without it, before any relay call. Every other route waits
    // for it after validation (the read runs beside validation, bounded by
    // TEMPO_ACCESS_KEY_CHECK_TIMEOUT_MS) and refuses a keychain credential the
    // read did not vouch for, before the handler and uncharged: the run is
    // booked against the named account's balance only once the chain has
    // confirmed the key is that account's, so a key that is not cannot hold
    // another account's calls back. Never an unverified sender.
    const isPull = binding.payloadType === "transaction";
    // The reads themselves are startTempoSenderProof's (shared with the
    // credits purchase route, which refuses anything it does not prove).
    const proof = startTempoSenderProof(auth, { isPull, verifyKeychainSender, verifyOriginalKey, who: keychainCallerOf(req) });
    const { senderInfo, ownKeyRead, ownKeySigned, multisigPair, keychainRead, proofRead } = proof;
    let signedSender = proof.signedSender;
    let keychainSender = null;
    if (keychainRead) keychainRead.then((a) => { if (lcAddress(a)) keychainSender = a; });
    const SENDER_REFUSED = Symbol("sender-refused");
    let t0 = Date.now();
    // The read could not be made (an RPC failure, its timeout, no read slot in
    // time): 503 with Retry-After, uncharged, so the buyer sends the same
    // request again; a definite "not this account's key" is the 402 below.
    const keychainUnavailable = () => {
      logTempoRefusal(req, { cls: "sender-check-unavailable", amountAtomic: binding.amountAtomic, timings: { total: Date.now() - tStart }, detail: "keychain envelope; the chain read of the access key could not be made" });
      res.setHeader("Retry-After", String(TEMPO_SENDER_CHECK_RETRY_AFTER_S));
      return sendMppProblem(res, mppProblem("verification-failed", TEMPO_SENDER_CHECK_UNAVAILABLE_TEXT, { status: 503, hint: `Send the same request again in about ${TEMPO_SENDER_CHECK_RETRY_AFTER_S} seconds.`, details: { reason: "sender-check-unavailable", charged: false, retryAfterSeconds: TEMPO_SENDER_CHECK_RETRY_AFTER_S } }));
    };
    const senderGate = isPull && binding.verifiedSenderRequired && !signedSender
      ? (proofRead || Promise.resolve(null)).then((a) => (a === KEYCHAIN_UNAVAILABLE ? KEYCHAIN_UNAVAILABLE : !!lcAddress(a)))
      : Promise.resolve(true);
    senderGate.then((allowed) => {
      if (allowed === KEYCHAIN_UNAVAILABLE) { keychainUnavailable(); return SENDER_REFUSED; }
      if (!allowed) {
        logTempoRefusal(req, { cls: TEMPO_SENDER_UNVERIFIED.cls, amountAtomic: binding.amountAtomic, timings: { total: Date.now() - tStart }, detail: `before validate: ${senderInfo?.envelope || "?"} envelope, ${senderInfo?.reason || "no sender"}${proofRead ? "; the chain read did not vouch for the key" : ""}` });
        noteTempoRefusal(req);
        markMppProblem(req, res, mppProblem(TEMPO_SENDER_UNVERIFIED.kind, TEMPO_SENDER_UNVERIFIED.detail, { hint: TEMPO_SENDER_UNVERIFIED.hint, details: { reason: TEMPO_SENDER_UNVERIFIED.cls, charged: false } }));
        next();
        return SENDER_REFUSED;
      }
      t0 = Date.now();
      return binding.payloadType === "hash" ? validate(auth, { pushSender }) : validate(auth);
    }).then(async (v) => {
      if (v === SENDER_REFUSED) return;
      const tValidated = Date.now();
      if (!v.ok) {
        // Loud on ambiguity, same doctrine as facilitator-diagnostics.js —
        // an unlogged rejection here is exactly what made the 2026-08-17
        // live-verify failure undiagnosable from Railway logs alone.
        const cls = v.cls || "unknown";
        logTempoRefusal(req, { cls, amountAtomic: binding.amountAtomic, timings: { validate: tValidated - t0, total: tValidated - tStart }, detail: v.error || "(no error detail)", requestId: v.requestId });
        const c = TEMPO_REFUSAL_CLASSES[cls] || TEMPO_REFUSAL_CLASSES.unknown;
        if (c.status === 503) {
          // The relay could not be reached, refused OUR key, or reported its
          // own dependency down before the credential was checked: not the
          // buyer's fault, nothing charged, retryable. A 503 with Retry-After
          // says that; a bare 402 after a 10-22 s wait said "your payment
          // failed". No demotion: the buyer's Tempo credential was never judged.
          res.setHeader("Retry-After", String(c.retryAfter || 5));
          const push = binding.payloadType === "hash";
          // The relay confirmed a push whose sender could not be read: the
          // money moved and nothing claimed it, so it goes on record first.
          const watched = push && cls === "payer-unreadable" ? await watchUnreadPush(req, auth, binding.amountAtomic) : false;
          return sendMppProblem(res, tempoRefusalProblem(cls, null, { relayMessage: v.relayMessage, push, watched, expires: push ? challengeExpiresOf(auth) : null }));
        }
        // This client's next 402 lists the evm challenge first (see tempoLeads).
        noteTempoRefusal(req);
        // A blocked wallet's push transfer: never "not charged"; booked as
        // owed when the chain shows it landed (bookBlockedPush).
        if (binding.payloadType === "hash" && cls === "wallet-blocked") {
          const owed = await bookBlockedPush(req, auth, v, binding.amountAtomic, { claim: { requireShared: sharedClaimRequired({ longRunning: binding.longRunning === true, costly: binding.sharedClaim === true, draining: drainSignal().aborted }) } });
          console.warn(`[mpp-tempo] push transfer not claimed: the wallet is blocked (${req.method} ${req.path} tx=${pushHashOf(auth) || "?"}) - ${owed ? "recorded as owed in the refund ledger" : "no transfer read, NOT recorded"}`);
          markMppProblem(req, res, blockedPushProblem(owed));
          return next();
        }
        // Fall through to a fresh 402 (same as an invalid evm credential) -
        // whose body now says verification-failed with the reason class.
        markMppProblem(req, res, tempoRefusalProblem(cls, v.reason));
        return next();
      }

      // A keychain credential (signed by an access key) runs only once the
      // chain has confirmed that key is the named account's: its account is
      // what the run is booked against below. No proof in time, or a key that
      // is not that account's: refused here, before any claim, nothing charged.
      if (isPull && !signedSender && senderInfo?.keychain) {
        const proven = keychainRead ? await keychainRead : null;
        if (proven === KEYCHAIN_UNAVAILABLE) return keychainUnavailable();
        if (!lcAddress(proven)) {
          logTempoRefusal(req, { cls: TEMPO_SENDER_UNVERIFIED.cls, amountAtomic: binding.amountAtomic, timings: { validate: tValidated - t0, total: Date.now() - tStart }, detail: `after validate: keychain envelope, ${senderInfo.reason || "no sender"}; the chain read did not vouch for the key` });
          noteTempoRefusal(req);
          markMppProblem(req, res, mppProblem(TEMPO_KEYCHAIN_UNCONFIRMED.kind, TEMPO_KEYCHAIN_UNCONFIRMED.detail, { hint: TEMPO_KEYCHAIN_UNCONFIRMED.hint, details: { reason: TEMPO_KEYCHAIN_UNCONFIRMED.cls, charged: false } }));
          return next();
        }
        keychainSender = proven;
      }
      // A sender resting on its own key: retired on Tempo, refused here
      // (that key can no longer move the account's funds), before any claim,
      // nothing charged. Unreadable (a slow or failed chain read, ours): the
      // signature is the account's own and only a retired key could make it
      // worth nothing, which the chain then refuses, so the run is booked on
      // that account like any other, never on the few at a time an envelope
      // that proves nothing gets (a route that spends first waited above).
      if (ownKeySigned) {
        const own = await ownKeyRead;
        if (own === null) {
          logTempoRefusal(req, { cls: TEMPO_ORIGINAL_KEY_RETIRED.cls, amountAtomic: binding.amountAtomic, timings: { validate: tValidated - t0, total: Date.now() - tStart }, detail: `after validate: ${senderInfo?.envelope || "?"} envelope; the account's original key is retired on Tempo` });
          noteTempoRefusal(req);
          markMppProblem(req, res, mppProblem(TEMPO_ORIGINAL_KEY_RETIRED.kind, TEMPO_ORIGINAL_KEY_RETIRED.detail, { hint: TEMPO_ORIGINAL_KEY_RETIRED.hint, details: { reason: "original-key-retired", charged: false } }));
          return next();
        }
        signedSender = lcAddress(own) || senderInfo.verified;
      }

      // Whose runs its payments' lives cut off unpaid (src/tempo-cut-runs.js):
      // past a few, its payments settle before the work. Keyed on the proven
      // account; a multisig account on the pair a settled payment proved; a
      // multisig pull nothing has proven yet on the client address, since
      // anyone can write an envelope naming any account.
      const runEndsAt = isPull ? Math.min(binding.expiresAtMs - CAPTURE_ALLOWANCE_SECONDS * 1000, binding.txValidBeforeMs != null ? binding.txValidBeforeMs - tempoBroadcastAllowanceSeconds(binding.challenge?.request) * 1000 : Infinity) : null;
      const cutKey = !isPull ? null : signedSender || keychainSender
        || (multisigPair && await tempoMultisigProven(multisigPair.account, multisigPair.commitment) ? `multisig:${multisigPair.account}:${multisigPair.commitment}`.toLowerCase() : `unproven:${keychainCallerOf(req)}`);
      const price = Number(binding.amountAtomic);

      // Claim the credential's identity BEFORE the handler runs — the whole
      // point is to close the concurrent-replay window, not just the
      // sequential one. Released only when the handler itself fails (>= 400,
      // nothing of value produced) so a legitimate retry of the still-valid
      // credential still works; once a handler has produced a <400 the
      // credential stays spent whatever happens next.
      // Mark the request as paid over MPP/tempo BEFORE the handler runs, so
      // handlers that route by the buyer's payment rail (route-execute's
      // chain-matched external leg) can see it - a tempo credential carries
      // no x402 payment header for buyerPaymentNetwork() to read.
      req.mppTempoCredential = true;
      // Classification-grade payer for the sales ledger (see the binding
      // check's payerHint comment) — read at the recordSale site in server.js.
      req.mppTempoPayer = binding.payerHint || null;
      // The VERIFIED sender (see inspectTempoSender; null for a push
      // credential and for any sender the signature or the chain did not
      // prove), which per-buyer bounds key on instead of the hint. With null,
      // every bound falls back to the client IP.
      req.mppTempoSender = signedSender || keychainSender || null;
      // The payer the sales ledger and a refund-owed row name: a sender the
      // signature, the keychain read or (push) the chain proved, never the
      // client-written `source` hint. Filled in once the payment settles;
      // null when nothing proved one (the row then names nobody, and a manual
      // refund reads the payer off the transaction the row records).
      req.mppTempoLedgerPayer = req.mppTempoSender;
      const replayKey = replayGuard ? tempoReplayKey(auth) : null;
      if (replayGuard && replayKey) {
        // The shared claim is required whenever another container may be
        // serving (src/replay-topology.js: more than one replica, a deploy's
        // overlap window, a drain), as the x402 dispatcher and the card gate
        // require it: with the shared store configured but unreachable the
        // call is refused here, before the handler runs or a transfer is
        // claimed. A per-process claim on two containers would let one
        // credential (a push transfer is already final) run the handler on
        // each. With one container, or no shared store, the per-process
        // claim is the guarantee and a store outage does not stop sales.
        const verdict = await replayGuard.begin(replayKey, undefined, { requireShared: sharedClaimRequired({ longRunning: binding.longRunning === true, costly: binding.sharedClaim === true, draining: drainSignal().aborted }) });
        if (verdict === "unavailable") {
          logTempoRefusal(req, { cls: "replay-store", amountAtomic: binding.amountAtomic, timings: { validate: tValidated - t0, total: Date.now() - tStart }, detail: "shared replay store did not answer; refused before the claim, nothing claimed or broadcast" });
          res.setHeader("Retry-After", "5");
          res.setHeader("Cache-Control", "no-store");
          // A PUSH credential names a transfer the buyer already sent, so its
          // body never says "not charged": it was not claimed, so once final
          // it still pays for this request when the same credential comes back.
          if (binding.payloadType === "hash") {
            return res.status(503).json({ error: `This route is briefly unavailable: the shared payment store did not answer and no run was started${TEMPO_PUSH_NOT_CHECKED.tail} Send the same request again with the same credential in about 5 seconds; do not pay again.`, hint: TEMPO_PUSH_NOT_CHECKED.hint, reason: "replay-store-unavailable", transferClaimed: false });
          }
          return res.status(503).json({ error: "This route is briefly unavailable: the shared payment store did not answer, so no run was started and this credential was not claimed or charged. Send the same request again in about 5 seconds.", reason: "replay-store-unavailable", charged: false, transferClaimed: false });
        }
        if (verdict !== "ok") {
          logTempoRefusal(req, { cls: "replay", amountAtomic: binding.amountAtomic, timings: { validate: tValidated - t0, total: Date.now() - tStart }, detail: `replay guard: ${verdict}` });
          // Spec shape for a spent/in-flight credential: 402 + fresh challenge
          // (the outbound tempo hook appends one at writeHead) + problem+json
          // invalid-challenge - not a bare 409 an MPP client cannot act on.
          return sendMppProblem(res, mppProblem("invalid-challenge", `Challenge is invalid: this credential was already used or is in flight (${verdict}).`, { hint: TEMPO_REFUSAL_CLASSES.replay.hint, details: { reason: "replay" } }));
        }
      }
      const releaseReplay = () => { if (replayGuard && replayKey) replayGuard.release(replayKey).catch(() => {}); };
      const settleReplay = () => { if (replayGuard && replayKey) replayGuard.settle(replayKey).catch(() => {}); };

      // From here on, money can move — buffer the handler's response and
      // decide after it completes. Bypass every x402-specific gate
      // downstream (PoW/replay-guard/x402mw): none of it applies to a
      // credential that was never an x402 payment header.
      req.tempoSettling = true;
      // A pull credential is settled AFTER the handler, from the sender's
      // balance: what it draws on, for the check that a wallet's runs in
      // flight are covered together (src/inflight-cover.js). The account it
      // draws on is the verified sender: for a transaction signed by an access
      // key, the account the chain confirmed that key belongs to (above), so a
      // burst through one key is judged on the account's balance together
      // with the account's own calls. A push credential is final already and
      // has none.
      if (binding.payloadType === "transaction") {
        presentChallengeWindow(req, binding.expiresAtMs);
        // The transaction's own validBefore, less the broadcast's allowance
        // (presentRunWindow keeps the earlier of the two moments).
        if (binding.txValidBeforeMs != null) presentRunWindow(req, binding.txValidBeforeMs - tempoBroadcastAllowanceSeconds(binding.challenge?.request) * 1000);
      }
      if (binding.payloadType === "transaction" && req.mppTempoSender) {
        req.mppTempoPull = { sender: req.mppTempoSender, currency: String(binding.challenge?.request?.currency || ""), amountAtomic: String(binding.amountAtomic) };
      } else if (binding.payloadType === "transaction") {
        // A sender that is not verified: its per-buyer bounds stay on the
        // client IP. Another address in the fee-payer slot is booked against
        // its signer, which the signature proves (that account's own ledger).
        // Everything else (a multisig envelope, any other shape this gate
        // could not prove) is marked unverified, and the coverage check books
        // it on the client address alone (see the note above
        // inspectTempoSender): the account it names is carried only so that
        // account's records learn of a payment the chain did take from it.
        const b = senderInfo?.booking;
        const proven = b && b.ledger == null ? lcAddress(b.account) : null;
        req.mppTempoPull = { sender: proven || lcAddress(b?.account) || senderInfo?.claimed || null, ledger: proven ? null : "unverified", commitment: proven ? null : b?.commitment || null, currency: String(binding.challenge?.request?.currency || ""), amountAtomic: String(binding.amountAtomic) };
      }
      // The tempo credential is the ONLY payment evidence on this request.
      // Drop any x402 payment header that rode alongside it: the dispatcher
      // skips x402 verification for a tempo-settling request, so such a
      // header is unverified, yet payerFromRequest() would read its
      // authorization.from as the payer (memory identity, my-usage,
      // idempotency seeding, telemetry). Security review 2026-08-19.
      for (const h of ["payment-signature", "x-payment", "payment-identifier", "x-pow-solution"]) delete req.headers[h];

      // PUSH credential: the buyer already SENT the transfer (mppx push mode,
      // chosen by a json-rpc account: sendTransaction first, then the hash as
      // the credential), and validate just confirmed it pays this challenge.
      // The money moved before this request arrived, so nothing is left to
      // decide after the handler: finalize now (the relay claims the hash, so
      // it can never pay for a second request), mark the request settled, and
      // let the handler answer directly. An answer that is not delivered - a
      // handler >= 400, or a buyer gone before the first byte - is then a
      // charge on a settled payment, and server.js books it as owed. Before
      // this, such a credential was never finalized and never booked: a real
      // transfer with no record, and a buyer told nothing was charged.
      if (binding.payloadType === "hash") {
        // The input check, now that the relay has confirmed the transfer and
        // BEFORE finalize claims it. A body the handler would refuse used to
        // be finalized first and then booked as a charged failure and an owed
        // refund. Nothing is claimed yet, so the same credential still pays
        // for this request once the body is corrected (until the challenge
        // expires): say so, and release the replay key so it can.
        // The sender validate already read from the chain (relay mode), else one read.
        const readPushSender = () => (lcAddress(v?.pushSender) ? Promise.resolve(lcAddress(v.pushSender)) : readPushSenderBounded(pushSender, auth));
        const pushHash = pushHashOf(auth);
        req.mppTempoPushHash = pushHash;
        const pushAmountUsd = Number(binding.amountAtomic) / 10 ** envDecimals();
        // A sync window's refusal (the call needs Prefer: respond-async) is
        // deferred to here for a push credential, ahead of the body check:
        // answered the same way, the transfer unclaimed and booked as owed
        // until the credential comes back with the header.
        let bad = syncWindowRefusalOf(req);
        if (!bad && typeof preValidate === "function") {
          try { bad = preValidate(req); } catch { bad = null; }
          if (!(bad && bad.status >= 400 && bad.status < 500)) bad = null;
        }
        if (bad) {
          // Until it is claimed we hold the buyer's money for nothing, and
          // they may never come back: book it as owed now. A later claim
          // that is served voids the row (see src/tempo-push-debts.js). The
          // key is released only once the row is booked: released first, a
          // retry could be served (its void finding no row) while the sender
          // is still being read, and the row booked after it would stand.
          let owed = false;
          try {
            if (typeof onPushInputRefused === "function") {
              const payer = await readPushSender();
              try { owed = (await onPushInputRefused(req, { hash: pushHash, payer, amountAtomic: String(binding.amountAtomic), amountUsd: pushAmountUsd, status: bad.status })) === true; } catch { owed = false; }
            }
          } finally { releaseReplay(); }
          logTempoRefusal(req, { cls: "input-invalid", amountAtomic: binding.amountAtomic, timings: { validate: tValidated - t0, total: Date.now() - tStart }, detail: `push credential, transfer not claimed (${owed ? "booked as owed until claimed" : "no debt booked"}): ${String(bad.body?.error || "").slice(0, 160)}` });
          res.setHeader("Cache-Control", "no-store");
          setRefusalHeaders(res, bad.headers);
          return res.status(bad.status).json({ ...bad.body, charged: false, transferClaimed: false, payment: `The transfer you sent has not been claimed. Send this request again ${bad.retry || "with a corrected body"} and the same credential before the challenge expires (${binding.challenge?.expires || "see the challenge"}) and it pays for that request.${owed ? " Until then it is recorded as owed to the sender, and repaid after on-chain proof if it is never claimed." : ""}` });
        }
        // A transfer whose debt is already being refunded (or was) no longer
        // pays for a request: claiming it now would serve AND refund it.
        if (typeof pushClaimAllowed === "function" && pushHash) {
          let allowed = true;
          try { allowed = (await pushClaimAllowed(pushHash)) !== false; } catch { allowed = true; }
          if (!allowed) {
            settleReplay();
            logTempoRefusal(req, { cls: "push-refunded", amountAtomic: binding.amountAtomic, timings: { validate: tValidated - t0, total: Date.now() - tStart }, detail: `push transfer ${pushHash} is refunded or being refunded` });
            return sendMppProblem(res, mppProblem("invalid-challenge", "The transfer this credential names has been refunded (or is being refunded), so it no longer pays for a request.", { status: 402, hint: "Request the resource again and pay the fresh challenge.", details: { reason: "refunded", transferClaimed: false } }));
          }
        }
        const tFinal0 = Date.now();
        const f = await broadcast(auth);
        if (!f.ok) {
          const fcls = f.cls || "unknown";
          logTempoRefusal(req, { cls: `finalize:${fcls}`, amountAtomic: binding.amountAtomic, timings: { validate: tValidated - t0, finalize: Date.now() - tFinal0, total: Date.now() - tStart }, detail: f.error || "", requestId: f.requestId });
          const fc = TEMPO_REFUSAL_CLASSES[fcls] || TEMPO_REFUSAL_CLASSES.unknown;
          if (fc.status === 503 && pushFinalizeAmbiguous(f)) {
            // The request may have reached the relay and the hash may be
            // claimed, with the answer lost on the way back. A retry of a
            // claimed hash is refused as a replay, so the transfer is booked
            // as owed now (a later claim that is served voids the row, as
            // after an input refusal) and the key is released so the same
            // credential can still pay if the hash was not claimed. The key
            // is released after the row is booked, as above, so a retry is
            // never served before the debt it must void exists.
            let owed = false;
            try {
              if (typeof onPushInputRefused === "function") {
                const payer = await readPushSender();
                try { owed = (await onPushInputRefused(req, { hash: pushHash, payer, amountAtomic: String(binding.amountAtomic), amountUsd: pushAmountUsd, status: 503, unanswered: true })) === true; } catch { owed = false; }
              }
            } finally { releaseReplay(); }
            console.warn(`[mpp-tempo] push finalize unanswered (${req.method} ${req.path} tx=${pushHash || "?"} reason=${fcls}${f.relayStatus ? ` status=${f.relayStatus}` : ""}): the relay may have claimed the transfer - ${owed ? "recorded as owed until a claim is served" : "NOT recorded"}`);
            res.setHeader("Retry-After", String(fc.retryAfter || 5));
            return sendMppProblem(res, mppProblem(fc.kind, `The Tempo payment relay did not answer whether it claimed the transfer you sent. Retry the same request with the same credential: if the transfer was not claimed it pays for that request${owed ? "; if it was, it is recorded as owed to the sender, to be refunded" : ""}.`, { status: 503, hint: "Retry the same request with the same credential in a few seconds.", details: { reason: fcls, transferClaimed: null, ...(owed ? { refundOwed: true } : {}) } }));
          }
          if (fc.status === 503) {
            // The relay was never reached (or refused our own credentials):
            // the hash is NOT claimed, so the same credential can be
            // presented again.
            releaseReplay();
            res.setHeader("Retry-After", String(fc.retryAfter || 5));
            return sendMppProblem(res, mppProblem(fc.kind, fcls === "relay-unavailable" ? "The Tempo payment relay did not accept this server's request to claim the transfer you sent. It has not been claimed, so it still pays for this request." : "This server's request to claim the transfer you sent did not complete. It has not been claimed, so it still pays for this request.", { status: 503, hint: "Retry the same request with the same credential in a few seconds.", details: { reason: fcls, transferClaimed: false } }));
          }
          settleReplay();
          // The relay confirmed a transfer paying this challenge to our
          // recipient, and it was not claimed for this request. Unless the
          // relay says the hash was already claimed (it paid for an earlier
          // request), that transfer is money we hold for nothing delivered:
          // book it as owed before answering, keyed on the hash.
          let owed = false;
          if (fcls === "screen-rejected") {
            console.warn(`[mpp-tempo] push transfer not claimed: a party is on the OFAC SDN list (${req.method} ${req.path} tx=${pushHash || "?"}); not booked as owed, held for operator review`);
          } else if (fcls !== "replay" && typeof onPushNotClaimed === "function") {
            const payer = await readPushSender();
            const hash = pushHash;
            try { owed = (await onPushNotClaimed(req, { hash, payer, amountAtomic: String(binding.amountAtomic), amountUsd: pushAmountUsd, cls: fcls })) === true; } catch { owed = false; }
            console.warn(`[mpp-tempo] CHARGED-BUT-NOT-SERVED: push transfer confirmed by the relay could not be claimed (${req.method} ${req.path} tx=${hash || "?"} reason=${fcls}) - ${owed ? "recorded as owed in the refund ledger" : "NOT recorded"}`);
          }
          // A replay refusal for a hash an earlier unanswered finalize booked
          // as owed: that debt stands (the claim the answer was lost for).
          if (fcls === "replay" && typeof pushRowOf === "function" && pushHash) {
            try { owed = (await pushRowOf(pushHash))?.status === "owed"; } catch { owed = false; }
          }
          return sendMppProblem(res, mppProblem(fc.kind, `The transfer this credential names could not be claimed for this request: ${fc.detail}${owed ? " The transfer was received and is recorded as owed to the sender, repaid after on-chain proof." : ""}`, { status: 402, hint: fc.hint, details: { reason: fcls, ...(owed ? { refundOwed: true } : {}) } }));
        }
        const receiptHeader = tempoReceiptHeader(f.receipt);
        if (receiptHeader) res.setHeader("Payment-Receipt", receiptHeader);
        // THE HANDLER NEVER WAITS ON THE SENDER READ (2026-09-28). It is one
        // Tempo RPC round trip (bounded at PUSH_SENDER_WAIT_MS) and was awaited
        // here, so an honest buyer waited on it whenever the RPC was slow. It
        // now runs beside the handler; only the bookings that name the payer
        // (the sale, a debt) wait for it, at finish (server.js
        // whenTempoLedgerPayerKnown). A read that fails or times out leaves
        // the payer null, as before.
        req.mppTempoLedgerPayerRead = readPushSender().then((p) => {
          if (p) req.mppTempoLedgerPayer = p;
          req.mppTempoLedgerPayerReadDone = true;
          return p;
        });
        settleReplay();
        req.tempoSettled = true;
        req.mppTempoPaidTo = paidToOfChallenge(binding.challenge);
        // A handler refusal from here on is a charge on a claimed transfer:
        // its "not charged" sentence is restated for this payer at send.
        installPushRefusalBody(req, res);
        console.log(`[mpp-tempo] settled push credential before the handler ${req.method} ${req.path} tx=${f.receipt?.reference || "?"} [validate=${tValidated - t0}ms finalize=${Date.now() - tFinal0}ms]`);
        return next();
      }

      // Buffering mechanics verified against node_modules/@x402/express's
      // own paymentVerified branch (dist/esm/index.mjs) rather than
      // reinvented: while res.end is overridden to only buffer, Node's real
      // 'finish' event NEVER fires (the underlying socket write never
      // happens) — so the synchronization primitive has to be an explicit
      // promise resolved INSIDE the buffered res.end, not res.on("finish").
      const originalWriteHead = res.writeHead.bind(res);
      const originalWrite = res.write.bind(res);
      const originalEnd = res.end.bind(res);
      // flushHeaders MUST be buffered too (as @x402/express does): Node's
      // flushHeaders() calls writeHead() internally, so an unwrapped
      // flushHeaders on a streaming handler (the LLM gateway's SSE writer)
      // committed the headers early and the later replay of the buffered
      // writeHead threw ERR_HTTP_HEADERS_SENT AFTER broadcast - buyer charged,
      // response never finished (found by the 2026-08-18 security review).
      const originalFlushHeaders = typeof res.flushHeaders === "function" ? res.flushHeaders.bind(res) : null;
      // A client that hangs up before the handler's answer could be sent is
      // NOT broadcast while the run holds a granted forgiveness ticket
      // (src/hangup-settlement.js): the buyer could not have received
      // anything, so nothing is charged, and the credential stays spent so it
      // cannot buy a second run. Without a ticket (the budget is spent) the
      // credential is broadcast as usual and the undelivered charge is booked
      // as owed in the refund ledger; so is a close that lands while the
      // broadcast itself is in flight. Same rule as every other rail.
      let bufferedCalls = [];
      let settled = false;
      let endCalled;
      const endPromise = new Promise((resolve) => { endCalled = resolve; });
      const restore = () => {
        settled = true;
        res.writeHead = originalWriteHead;
        res.write = originalWrite;
        res.end = originalEnd;
        if (originalFlushHeaders) res.flushHeaders = originalFlushHeaders;
      };
      res.writeHead = (...a) => { if (!settled) { bufferedCalls.push(["writeHead", a]); return res; } return originalWriteHead(...a); };
      res.write = (...a) => { if (!settled) { bufferedCalls.push(["write", a]); return true; } return originalWrite(...a); };
      res.end = (...a) => { if (!settled) { bufferedCalls.push(["end", a]); endCalled(); return res; } return originalEnd(...a); };
      if (originalFlushHeaders) res.flushHeaders = () => { if (!settled) { bufferedCalls.push(["flushHeaders", []]); return; } return originalFlushHeaders(); };
      const replay = () => {
        for (const [fn, a] of bufferedCalls) {
          if (fn === "writeHead") originalWriteHead(...a);
          else if (fn === "write") originalWrite(...a);
          else if (fn === "flushHeaders") { if (originalFlushHeaders) originalFlushHeaders(); }
          else originalEnd(...a);
        }
        bufferedCalls = [];
      };

      // THE SETTLEMENT of a pull: broadcast once, whoever asks first, and
      // everything that follows from its outcome but the answer. After the
      // handler in normal operation; at the run's settle point when the server
      // armed it (req.mppTempoSettleFirst, src/settle-first.js), and then never
      // again: `taken` is that outcome.
      let taken = null, taking = null;
      const settlePull = async ({ before = false } = {}) => {
        const tHandled = Date.now();
        // EARLY CONFIRM. The relay answers a broadcast ~2 s after the payment is
        // in a block (measured 2026-10-08: broadcast p50 ~4.1 s, inclusion ~1.5 s
        // after submit). The relay stays the only broadcaster; alongside it,
        // the chain is read for THIS credential's own transaction (the txid
        // commits to the signed bytes, the memo to this challenge, the log to
        // currency, recipient and amount, and its block must be finalized:
        // tempo-confirm.js), and whichever proves settlement first answers. Nothing is submitted, so
        // this can never charge twice; the watcher stops when the relay answers.
        let b;
        let early = false;
        const watch = {};
        // Direct mode screens the parties once more before anything can settle
        // or be read back from the chain: a list refreshed during the handler
        // that now names a party refuses here, and no chain read below may turn
        // that refusal into a sale.
        const screenedOut = tempoSettlementMode() === "direct" ? screenTempoParties(auth, "before broadcast") : null;
        if (screenedOut) {
          // Refused with nothing broadcast: no charge left, so the request is
          // not marked sent (a close here is a withheld charge, never an
          // unconfirmed settlement, and the refusal feeds the breaker nothing).
          b = screenedOut;
        } else {
          // The charge leaves from here, after every check that can still
          // withhold it: a close after this did not withhold it.
          markSettleSent(req);
          if (earlyConfirm) {
            let relayAnswered = false;
            const relayP = Promise.resolve(broadcast(auth)).then((r) => { relayAnswered = true; return r; }, (e) => { relayAnswered = true; throw e; });
            const chainP = Promise.resolve(earlyConfirm(auth, () => relayAnswered, watch)).catch((e) => { watch.error = watch.error || String(e?.message || e).slice(0, 60); return null; })
              .then((c) => (c ? c : new Promise(() => {})));
            const first = await Promise.race([relayP.then((r) => ({ relay: r })), chainP.then((c) => ({ chain: c }))]);
            if (first.chain) {
              early = true;
              b = { ok: true, receipt: { method: "tempo", status: "success", reference: first.chain.txId, timestamp: new Date().toISOString() } };
              // The relay finishes on its own; its verdict no longer decides
              // anything, but a disagreement is worth seeing.
              relayP.then((r) => { if (!r?.ok) console.warn(`[mpp-tempo] relay answered after the chain had confirmed ${req.method} ${req.path} tx=${first.chain.txId}: ${String(r?.error || "?").slice(0, 160)}`); }, () => {});
            } else b = first.relay;
          } else {
            b = await broadcast(auth);
          }
        }
        const tBroadcast = Date.now();
        const watched = earlyConfirm && !early ? ` watch=reads:${watch.reads || 0}${watch.seenAt ? ` seen:+${watch.seenAt - tHandled}ms` : ""}${watch.finalizedLag != null ? ` lag:${watch.finalizedLag}` : ""}${watch.error ? ` err:${watch.error}` : ""}` : "";
        const timing = `validate=${tValidated - t0}ms handler=${tHandled - tValidated}ms broadcast=${tBroadcast - tHandled}ms${early ? " (chain-confirmed)" : ""}${watched}`;
        if (!b.ok && confirmSettlement && b.cls !== "screen-rejected" && b.cls !== "screen-unavailable") {
          // The relay's verdict and the chain's truth can diverge: on
          // 2026-08-20 the relay reported "Broadcast transaction hash does not
          // match the signed transaction" for two payments that had SETTLED
          // (an AgentCore/Privy buyer whose signature carries a yParity-style
          // v byte the node normalizes — canonical txid != keccak(submitted)).
          // Answering 402 then is a charged-but-failed the buyer retries into
          // a double charge. So before discarding the response, ask the CHAIN
          // whether this credential's own transaction landed (the txid commits
          // to the signed bytes — exact binding, no window heuristics; see
          // tempo-confirm.js). Verification, never a re-broadcast: nothing is
          // submitted, so this can never double-charge — the stellar-confirm
          // doctrine on the MPP rail. Fails closed: null keeps the 402.
          const confirmed = await Promise.resolve(confirmSettlement(auth)).catch(() => null);
          if (confirmed) {
            console.warn(`[mpp-tempo] relay reported settlement failure but the credential's transaction SETTLED on-chain (${req.method} ${req.path} tx=${confirmed.txId}) — honouring the settlement that happened (verified from the chain, nothing re-broadcast). Relay said: ${b.error} [${timing} confirm=${Date.now() - tBroadcast}ms]`);
            b = { ok: true, receipt: { method: "tempo", status: "success", reference: confirmed.txId, timestamp: new Date().toISOString() } };
          }
        }
        if (!b.ok) {
          // Broadcast failed AFTER a successful handler — discard the
          // buffered body and answer 402, mirroring @x402/express's own
          // "settlement of a <400 response fails → discard, return 402".
          // LOUD, with per-phase timing: this path was silent through the
          // first live settlement on 2026-08-18, where the buyer's first
          // credential spent 23s here and got a bare 402 with nothing in our
          // logs (only the HTTP access log showed a 23,341ms 402), and the
          // client's retry then settled. Timing matters on this rail: mppx
          // clients sign pull credentials with validBefore = now + 25s, so a
          // slow relay broadcast races the credential's own expiry — a
          // "settlement failed" here is as likely to be OUR latency as the
          // relay's verdict, and only the numbers tell them apart.
          console.warn(`[mpp-tempo] broadcast failed ${before ? "before the run" : "AFTER a successful handler"} (${req.method} ${req.path}) — buyer answered 402, not charged by us: ${maskAddresses(b.error)} [${timing}]`);
          const bcls = b.cls || "unknown";
          // What this refusal proves, for the settle breaker (src/settle-fault.js).
          req[SETTLE_FAULT] = tempoRefusalFault(bcls);
          // The work was done and the chain would not take the payment for a
          // cause in the wallet (its balance, or a transaction that no longer
          // simulates): an unpaid run, counted like one its payment's life cut
          // off, so this account's next payments settle before the work on
          // every route with a settle point, whatever the breaker counts.
          if (!before && cutKey && UNPAID_BROADCAST_CLASSES.has(bcls)) await cutRuns.cut(cutKey, price).catch(() => {});
          // A multisig pull the chain did not take, for a cause that is not
          // ours: its config is no longer taken as proven for the account.
          if (multisigPair && req[SETTLE_FAULT] !== "not-buyer") withdrawTempoMultisigProof(multisigPair.account, multisigPair.commitment);
          logTempoRefusal(req, { cls: `broadcast:${bcls}`, amountAtomic: binding.amountAtomic, timings: { validate: tValidated - t0, handler: tHandled - tValidated, broadcast: tBroadcast - tHandled, total: Date.now() - tStart }, requestId: b.requestId });
          // Never a 503 here: after a failed broadcast whose outcome the chain
          // could not confirm, the spec answer is 402 + a fresh challenge. The
          // class still says why (e.g. relay-unreachable: retry, nothing landed
          // that the chain can see).
          const bc = TEMPO_REFUSAL_CLASSES[bcls] || TEMPO_REFUSAL_CLASSES.unknown;
          const bkind = bc.status === 503 ? "verification-failed" : bc.kind;
          const bdetail = bcls === "unknown" && b.reason ? `Tempo settlement was not accepted (${String(b.reason).slice(0, 160)}).` : `Tempo settlement was not accepted: ${bc.detail.replace(/,? so the credential was not checked and nothing was charged\./, ". Nothing settled that the chain can see.")}`;
          const problem = mppProblem(bkind, bdetail, { hint: bc.status === 503 ? "Request the resource again and pay a fresh challenge in a moment; this credential was not settled." : bc.hint, details: { reason: bcls } });
          // The credential stays spent: presenting it again must not run the
          // handler again.
          // The 402 above carries a fresh challenge to pay instead.
          settleReplay();
          // The transaction can still land after the chain check's last read:
          // watched on its own, and booked owed if it does (the credential is
          // spent, so it is never also served).
          if (confirmSettlement && typeof onPushNotClaimed === "function" && !["screen-rejected", "screen-unavailable", "replay"].includes(bcls)) {
            watchLateTempoLanding(auth, {
              confirm: confirmSettlement,
              onLanded: async (found) => {
                const amountUsd = Number(found.amountAtomic ?? binding.amountAtomic) / 10 ** envDecimals();
                let owed = false;
                try { owed = (await onPushNotClaimed(req, { hash: String(found.txId).toLowerCase(), payer: req.mppTempoLedgerPayer || null, amountAtomic: String(found.amountAtomic ?? binding.amountAtomic), amountUsd, cls: LATE_LANDED_CLASS })) === true; } catch { owed = false; }
                console.warn(`[mpp-tempo] CHARGED-BUT-NOT-SERVED: a pull transaction landed after its 402 (${req.method} ${req.path} tx=${found.txId}) - ${owed ? "recorded as owed in the refund ledger" : "NOT recorded"}`);
                return owed || await lateRowExists(found.txId);
              },
              record: { method: req.method, path: req.path, payer: req.mppTempoLedgerPayer || null, amountAtomic: String(binding.amountAtomic), synthetic: !!syntheticOf(req) },
            });
          }
          return { ok: false, problem };
        }
        if (!before && cutKey) void cutRuns.paid(cutKey, price);
        console.log(`[mpp-tempo] settled ${before ? "before the run " : ""}${req.method} ${req.path} tx=${b.receipt?.reference || "?"} [${timing}]`);
        // A keychain sender whose chain read had not answered when the bounds
        // were keyed has usually answered by now (the handler and the broadcast
        // took longer): the ledger takes it. Never waited for, so no added
        // latency; a read still pending leaves the row naming nobody.
        if (!req.mppTempoLedgerPayer && keychainSender) req.mppTempoLedgerPayer = keychainSender;
        const receiptHeader = tempoReceiptHeader(b.receipt);
        // The payment is off the sender's balance: its run leaves the in-flight
        // coverage ledger now, not when a slow body ends.
        try { markCoveredRunSettled(req); } catch { /* the response-end release still applies */ }
        // The chain took a multisig pull whose approvals verify against the
        // config it carries: that config signs for that account (the proof a
        // later pull under the same pair is booked on, src/rail-cover.js).
        if (multisigPair) noteTempoMultisigSettled(multisigPair.account, multisigPair.commitment);
        if (receiptHeader) res.setHeader("Payment-Receipt", receiptHeader);
        settleReplay();
        // Settlement-attribution flag for server.js's shared per-catalog-route
        // stats tally (mounted much later in the chain, after this gate) — a
        // Tempo settlement carries no PAYMENT-RESPONSE header (no @x402/express
        // involvement), so without this it would fall through that code's
        // default and get mislabeled as plain x402.
        req.tempoSettled = true;
        req.mppTempoPaidTo = paidToOfChallenge(binding.challenge);
        return { ok: true, transaction: b.receipt?.reference || null };
      };
      const settleFirst = { due: () => cutRuns.due(cutKey, price), settle: () => (taking ||= settlePull({ before: true }).catch((e) => {
        // Sent or not is unknown: never sent again, and the credential stays spent.
        console.error(`[mpp-tempo] settlement before the run threw (${req.method} ${req.path}): ${String(e?.message || e).slice(0, 200)}`);
        settleReplay();
        return req.tempoSettled === true ? { ok: true, transaction: null } : { ok: false, problem: mppProblem("verification-failed", TEMPO_REFUSAL_CLASSES.unknown.detail, { hint: TEMPO_REFUSAL_CLASSES.unknown.hint, details: { reason: "unknown" } }) };
      }).then((out) => {
        if (out.ok) recordTaken(req, res, auth, binding.amountAtomic);
        return (taken = out);
      })) };
      Object.defineProperty(req, "mppTempoSettleFirst", { value: settleFirst, enumerable: false, configurable: true });

      try {
        next(); // dispatch into the rest of the chain / the real route handler
      } catch (err) {
        restore();
        releaseReplay();
        return next(err);
      }

      await endPromise; // resolves once the (buffered) handler tries to end its response
      if (taking) await taking; // a run that answered while its payment was being taken

      if (!isChargeableAnswer(res.statusCode)) {
        // Handler failed — never broadcast, buyer was never going to be
        // charged, same invariant as every other rail. One that ended as its
        // payment's own life ran out was cut by it: the gateway stops
        // PAYMENT_WINDOW_TAIL_MS (5 s) before the window's end, the run's
        // ceiling SETTLE_MARGIN_SECONDS (4 s).
        // A run settled first is none of these: its answer goes out as it is,
        // the credential spent (its failure is booked as owed, server.js).
        if (cutKey && res.statusCode >= 500 && taken?.ok !== false) {
          if (!taken && runEndsAt - now() <= CUT_AT_WINDOW_MS) { await cutRuns.cut(cutKey, price); onCutRun(req); }
          else if (taken) await cutRuns.failed(cutKey, price);
        }
        restore();
        replay();
        if (!taken) releaseReplay();
        return;
      }
      // A gateway cache hit repeats an answer someone already paid for, and is
      // free on every rail: never broadcast, and release the credential unused.
      // A sponsored first call (src/charge-waiver.js) is free the same way.
      if (!taken && (req.gatewayCacheHit === true || chargeWaived(req))) {
        restore();
        replay();
        releaseReplay();
        return;
      }
      // The buyer left before anything could reach them and the run holds a
      // forgiveness ticket: do not broadcast. The credential stays spent (it
      // cannot buy a second run); the 499 goes through the hang-up hook's
      // res.end wrapper. Without a ticket, fall through to the broadcast.
      if (!taken && chargeCancelledForClientGone(req)) {
        bufferedCalls = [];
        restore();
        settleReplay();
        console.warn(`[mpp-tempo] client gone before the handler's answer could be sent (${req.method} ${req.path}) - not broadcast, not charged`);
        try { res.removeHeader("Content-Length"); res.statusCode = 499; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ error: CLIENT_GONE_TEXT, charged: false })); } catch { /* socket already gone */ }
        return;
      }
      // Taken at the run's settle point, or here.
      const out = taken || await settlePull();
      restore();
      if (!out.ok) { bufferedCalls = []; return void sendMppProblem(res, out.problem); }
      try {
        replay();
      } catch (err) {
        // A throw HERE is after the buyer was charged. Re-entering the chain
        // with next() would be wrong (headers may be committed) and would
        // leave the response hanging with the sale unrecorded; end it loudly
        // instead so the charged-failure detection can see a finished response.
        console.error(`[mpp-tempo] CHARGED-BUT-NOT-SERVED: replay of the buffered response threw after settlement (${req.method} ${req.path} tx=${out.transaction || "?"}): ${String(err?.message || err).slice(0, 300)}`);
        try { if (!res.writableEnded) { if (!res.headersSent) res.status(500); res.end(); } } catch { /* nothing left to do */ }
      }
    }).catch((err) => {
      console.warn(`[mpp-tempo] gate threw: ${String(err?.message || err).slice(0, 300)}`);
      // Only fall through when nothing has been committed or settled; after
      // settlement the response must be ended, never re-dispatched.
      if (req.tempoSettled || res.headersSent) { try { if (!res.writableEnded) res.end(); } catch { /* ignore */ } return; }
      next();
    });
  };
}
