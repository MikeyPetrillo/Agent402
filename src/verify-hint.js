// A rejected payment answered in the buyer's language.
//
// Every verify failure in the logs this week read the same way to the buyer:
// "invalid_payload: contract call failed: unable to call contract: execution
// reverted". That is CDP simulating the USDC transferWithAuthorization and the
// transfer reverting - an empty wallet, or an authorization already spent or
// expired - and the buyers' clients answered it by retrying the same signed
// header ~400 times an hour (2026-08-26, 08-28). Nothing in that message tells
// an agent which of the two it is, so it cannot adapt. This module does the
// one thing the facilitator will not: read the payer's own USDC balance on
// Base (a public eth_call, cached a minute) and say plainly whether the wallet
// is short or the authorization is stale, on the 402 itself, with a
// machine-readable `retry` verb.
//
// Bounded: one balance read per payer per minute, 1.5 s wait, reads coalesced
// into at most MAX_BATCHES_INFLIGHT multicall requests at once (the hook is awaited inside the paywall, so a
// forged payer must never buy seconds of our latency - review 2026-08-28), hint
// memory 5 min, 2,000 entries. The hint is keyed by the CREDENTIAL that failed
// (sha256 of the authorization's from + nonce + signature), never by the
// address alone: the payer field is unverified client text at verify time,
// so an address-keyed hint let anyone read any wallet's balance through us
// and plant a misleading hint on a real buyer's next 402 (review
// 2026-08-28). Only the exact retried header sees its own hint; telemetry
// gets a BUCKET, never an address.
import { exactRequiredOf } from "./settle-first.js";
import { readJsonCapped } from "./capped-body.js";
import { createHash } from "node:crypto";
import { encodeFunctionData, decodeFunctionResult } from "viem";
import { classifyPaymentRejection, classifySettlementRefusal, complianceSettleRefusal, settledRefundOwedRefusal, unclassifiedPaymentShape, unclassifiedPaymentHint, notCheckedRefusal, RETRY_SAME_PAYMENT } from "./payment-reject.js";
import { classifySvmFundingRefusal, fundingHint, fundingPayerOf, POW_SENTENCE } from "./svm-funding-refusal.js";
import { classifySvmLayoutRefusal } from "./svm-layout-refusal.js";
import { classifySettlementPending, isGatewayBatchedPayment, isGatewayBatchedRequest, PENDING_RETRY_AFTER_SECONDS, SETTLEMENT_FAILED_DETAIL, SETTLEMENT_PENDING_DETAIL } from "./gateway-wire.js";
import { decodePaymentHeader } from "./payment-header.js";
import { nextStepForRefusal } from "./next-step.js";
import { buyUsdcOffer, onrampOffered, onrampNetworkOf } from "./onramp-offer.js";
import { RAILS, GATED_RAILS } from "./rails.js";
import { ALGORAND_MAINNET_LEGACY_CAIP2 } from "./avm-network.js";
import { isNonDollarAsset } from "./non-dollar-assets.js";
import { railDecimals, railUnitsToUsd } from "./rail-decimals.js";
import { SVM_FEE_PAYER_NOT_OFFERED, SVM_FEE_PAYER_NOT_OFFERED_MESSAGE } from "./svm-facilitator-split.js";
const decodeB64Json = (v) => { try { return JSON.parse(Buffer.from(String(v), "base64").toString("utf8")); } catch { return null; } };
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BALANCE_TTL_MS = 60_000;
const HINT_TTL_MS = 5 * 60_000;
const MAX_ENTRIES = 2_000;
const RPC_TIMEOUT_MS = 1_500;
const balances = new Map(); // payer -> { usd, at }
const hints = new Map();    // credential key -> { hint, retry, balanceUsd, priceUsd, network, reason, at }
let inflight = 0;

/** Stable key for one signed credential (the decoded x402 payment payload).
 *  EVM: from + nonce + signature (a replayed header hashes the same; a fresh
 *  authorization is a new key). Other schemes: the sorted payload JSON. */
export function credentialKeyOf(paymentPayload) {
  try {
    const inner = paymentPayload?.payload ?? paymentPayload;
    const a = inner?.authorization;
    const material = a && typeof a === "object"
      ? `${String(a.from || "").toLowerCase()}|${String(a.nonce || "")}|${String(inner.signature || "")}`
      : JSON.stringify(inner, Object.keys(inner || {}).sort());
    if (!material || material === "||") return null;
    return createHash("sha256").update(material).digest("hex").slice(0, 32);
  } catch { return null; }
}

/** The same key from the raw request header (payment-signature | x-payment). */
export function credentialKeyFromHeader(header) {
  if (!header) return null;
  const payload = decodePaymentHeader(header);
  return payload ? credentialKeyOf(payload) : null;
}

const bounded = (m) => { if (m.size > MAX_ENTRIES) { const first = m.keys().next().value; m.delete(first); } };

/** RPCs the balance read tries, in order. An explicit AGENT402_BASE_RPC is
 *  authoritative and used ALONE (an operator's choice, and the seam every test
 *  stub uses, so a stubbed boot can never fall through to a public node).
 *  Unset (production today): two public endpoints, then Alchemy when a key is
 *  configured. Any caller can trigger a read with a forged header naming any
 *  address, so the metered provider is the last resort, not the first. A read moves to the next only when the previous one failed
 *  (transport error, non-JSON, or a JSON-RPC error such as a rate limit),
 *  inside the same time budget. */
export function baseRpcUrls(env = process.env) {
  const override = String(env.AGENT402_BASE_RPC || "").trim();
  if (override) return [override];
  return [
    "https://mainnet.base.org",
    "https://base-rpc.publicnode.com",
    env.ALCHEMY_API_KEY ? `https://base-mainnet.g.alchemy.com/v2/${env.ALCHEMY_API_KEY}` : "",
  ].filter(Boolean);
}

// Burst-safe balance reads (2026-09-29). The earlier shape allowed four reads
// in flight and refused the fifth at once as "unknown"; measured on 2026-09-28,
// two bursts of ~30 distinct zero-balance wallets inside one minute each read
// about half their balances as unknown, so those buyers got the generic hint
// instead of "this wallet is empty". Now reads are COALESCED: every wallet
// asked for inside a short window rides one Multicall3 aggregate3 eth_call
// (up to BATCH_MAX balanceOf calls in one request). The bounds that stop this
// being an amplifier stay: at most MAX_BATCHES_INFLIGHT requests at once, at
// most MAX_QUEUED wallets waiting (past that a read answers unknown at once),
// and no caller waits past WAIT_MS whatever the RPC does.
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const BATCH_WINDOW_MS = 10;
const BATCH_MAX = 100;
const MAX_QUEUED = 256;
const MAX_BATCHES_INFLIGHT = 2;
const WAIT_MS = RPC_TIMEOUT_MS;
const queue = new Map();        // address -> resolve (queued, not yet sent)
const pendingByAddr = new Map(); // address -> promise (queued or in flight)
let flushTimer = null;
let batchCtx = null;

const AGG3_ABI = [{ type: "function", name: "aggregate3", stateMutability: "payable",
  inputs: [{ name: "calls", type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "allowFailure", type: "bool" }, { name: "callData", type: "bytes" }] }],
  outputs: [{ name: "returnData", type: "tuple[]", components: [{ name: "success", type: "bool" }, { name: "returnData", type: "bytes" }] }] }];

/** aggregate3 over balanceOf(addr) on Base USDC (allowFailure on each). */
export function encodeBalanceMulticall(addresses) {
  return encodeFunctionData({ abi: AGG3_ABI, functionName: "aggregate3",
    args: [addresses.map((a) => ({ target: USDC_BASE, allowFailure: true, callData: "0x70a08231" + a.slice(2).padStart(64, "0") }))] });
}

/** aggregate3's result as USD numbers (null for a failed inner call). Throws
 *  on a malformed whole or a length that does not match the batch. */
export function decodeBalanceMulticall(hex, count) {
  const rows = decodeFunctionResult({ abi: AGG3_ABI, functionName: "aggregate3", data: hex });
  if (!Array.isArray(rows) || rows.length !== count) throw new Error("multicall result length mismatch");
  return rows.map((r) => (r.success && typeof r.returnData === "string" && r.returnData.length >= 66
    ? Number(BigInt(r.returnData.slice(0, 66))) / 1e6 : null));
}

async function runBatch(entries, ctx) {
  const addrs = entries.map(([a]) => a);
  const settle = (vals) => entries.forEach(([a, resolve], i) => { pendingByAddr.delete(a); resolve(vals ? vals[i] : null); });
  const deadline = Date.now() + WAIT_MS;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: MULTICALL3, data: encodeBalanceMulticall(addrs) }, "latest"] });
  for (const url of ctx.urls) {
    const left = deadline - Date.now();
    if (left <= 50) break;
    try {
      const res = await ctx.fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(left) });
      const j = await readJsonCapped(res);
      if (typeof j?.result !== "string") continue; // a JSON-RPC error (rate limit) -> next RPC
      const vals = decodeBalanceMulticall(j.result, addrs.length);
      const at = ctx.now();
      addrs.forEach((a, i) => { if (vals[i] != null) { balances.set(a, { usd: vals[i], at }); bounded(balances); } });
      settle(vals);
      return;
    } catch { /* next RPC */ }
  }
  settle(null);
}

function flush() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  while (queue.size && inflight < MAX_BATCHES_INFLIGHT) {
    const entries = [...queue.entries()].slice(0, BATCH_MAX);
    for (const [a] of entries) queue.delete(a);
    inflight++;
    runBatch(entries, batchCtx).finally(() => { inflight--; if (queue.size) flush(); });
  }
}

/** USDC balance of `address` on Base, in USD (6 decimals). null when unreadable. */
export async function usdcBalanceOnBase(address, { fetchImpl = fetch, rpcUrl, rpcUrls, now = Date.now } = {}) {
  const key = String(address || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(key)) return null;
  const c = balances.get(key);
  if (c && now() - c.at < BALANCE_TTL_MS) return c.usd;
  let p = pendingByAddr.get(key);
  if (!p) {
    if (queue.size >= MAX_QUEUED) return null; // a flood of addresses reads as unknown, never an unbounded queue
    p = new Promise((resolve) => queue.set(key, resolve));
    pendingByAddr.set(key, p);
    batchCtx = { fetchImpl, now, urls: rpcUrls || (rpcUrl ? [rpcUrl] : baseRpcUrls()) };
    if (queue.size >= BATCH_MAX) flush();
    else if (!flushTimer) { flushTimer = setTimeout(flush, BATCH_WINDOW_MS); }
  }
  let t;
  const timeout = new Promise((r) => { t = setTimeout(() => r(null), WAIT_MS); });
  try { return await Promise.race([p, timeout]); } finally { clearTimeout(t); }
}

export const _inflightForTest = () => inflight;
export const _queuedForTest = () => queue.size;
export const _limitsForTest = { BATCH_MAX, MAX_QUEUED, MAX_BATCHES_INFLIGHT, WAIT_MS };

/** Bucket for telemetry (never the number, never the address). */
export function balanceBucket(balanceUsd, priceUsd) {
  if (balanceUsd == null) return "unknown";
  if (balanceUsd <= 0) return "zero";
  if (Number.isFinite(priceUsd) && balanceUsd < priceUsd) return "under-price";
  return "covers-price";
}

/** "stellar" | "algorand" when the words say the PAYING wallet has no
 *  account for the asset (no trustline; not opted in), else null. Pure. */
function noAssetAccountOf(net, words, payTo) {
  if (/^stellar:/.test(net)) return /trustline[a-z ]{0,24}missing|missing trustline|no trustline|Error\(Contract, ?#13\)/i.test(words) ? "stellar" : null;
  if (/^algorand:/.test(net)) {
    const m = /asset \d{1,20} missing from ([A-Z2-7]{58})(?![A-Z2-7])/.exec(words);
    return m && typeof payTo === "string" && payTo && m[1] !== payTo ? "algorand" : null;
  }
  return null;
}

/** Decimals of the asset a network's accept is priced in (src/rail-decimals.js). */
export const assetDecimalsFor = railDecimals;
/** True for an accepted asset whose base units are not dollars (CASHCAT on
 *  Robinhood Chain, src/cashcat-accept.js): no dollar figure is derived from
 *  its amount. Pure. */
export { isNonDollarAsset } from "./non-dollar-assets.js";

const FUNDING_CLASSES = new Set(["insufficient-funds", "no-token-account"]);

// A facilitator's verdict in a code that means one thing: the words the buyer
// reads for it. Matched on the code the reason is or opens with ("code: words"),
// never on prose. `reason` is ours where a published class
// (src/payment-reject.js) says the same; without one the code is the reason.
const SIGN_AGAIN = "Nothing was charged. Sign a NEW payment against a fresh 402 from this route; re-sending this one will keep failing.";
// Both are also what a payment that was already taken gets when it is sent
// again, so neither says that nothing was charged.
const CHECK_FIRST = "If this payment was sent before, that attempt may have been charged: check the wallet's transfers first.";
const SENT_BEFORE = `${CHECK_FIRST} Then sign a NEW payment against a fresh 402 from this route; re-sending this one will keep failing.`;
const WINDOW_PASSED = { reason: "authorization-expired", retry: "fresh-authorization", hint: `The payment's validity window has passed (an EIP-3009 validBefore, or a Permit2 deadline), or too little of it was left to settle in. ${SENT_BEFORE}` };
const WINDOW_NOT_OPEN = { retry: "fresh-authorization", hint: `The payment is not valid yet: its validAfter is in the future. Check the signing machine's clock. ${SIGN_AGAIN}` };
const NONCE_USED = { retry: "fresh-authorization", hint: `The payment's nonce was already used or cancelled on chain. ${SENT_BEFORE}` };
const PERMIT2_SIGNATURE = { retry: "fresh-authorization", hint: `The Permit2 signature does not verify for the wallet the payment names. Sign the Permit2 typed data with that wallet, on the chain id of the accepts entry, with every signed field equal to the one sent. ${SIGN_AGAIN}` };
const PERMIT2_PAYEE = { reason: "wrong-recipient", retry: "rebuild-payment", hint: `The Permit2 witness pays an address other than the payTo of the accepts entry. ${SIGN_AGAIN}` };
const PERMIT2_SPENDER = { retry: "rebuild-payment", hint: `The Permit2 spender is not the x402 contract for this payment's scheme: upto and exact each have their own. ${SIGN_AGAIN}` };
const VERDICT_CODES = new Map(Object.entries({
  invalid_exact_evm_payload_authorization_valid_before: WINDOW_PASSED,
  permit2_deadline_expired: WINDOW_PASSED,
  invalid_exact_evm_payload_authorization_valid_after: WINDOW_NOT_OPEN,
  permit2_not_yet_valid: WINDOW_NOT_OPEN,
  permit2_payment_too_early: WINDOW_NOT_OPEN,
  invalid_exact_evm_nonce_already_used: NONCE_USED,
  permit2_invalid_nonce: NONCE_USED,
  duplicate_settlement: { retry: "fresh-authorization", hint: `This payment was already submitted for settlement. ${SENT_BEFORE}` },
  invalid_permit2_signature: PERMIT2_SIGNATURE,
  permit2_invalid_signature: PERMIT2_SIGNATURE,
  invalid_permit2_recipient_mismatch: PERMIT2_PAYEE,
  permit2_allowance_required: { retry: "fresh-authorization", hint: `The wallet has not approved the Permit2 contract for the asset, or approved less than this amount. ${CHECK_FIRST} Approve the Permit2 contract for at least this amount, then sign a NEW payment against a fresh 402 from this route.` },
  invalid_permit2_spender: PERMIT2_SPENDER,
  permit2_invalid_spender: PERMIT2_SPENDER,
  permit2_amount_mismatch: { retry: "match-quoted-amount", hint: `The Permit2 permitted amount is not the amount of the accepts entry. Permit exactly that amount; on an upto entry it is the most the call can cost. ${SIGN_AGAIN}` },
  permit2_token_mismatch: { retry: "rebuild-payment", hint: `The Permit2 permitted token is not the asset of the accepts entry. ${SIGN_AGAIN}` },
  upto_facilitator_mismatch: { retry: "rebuild-payment", hint: `The facilitator does not sign with the address the upto witness names. Copy extra.facilitatorAddress from a fresh 402's accepts entry. ${SIGN_AGAIN}` },
}));
const LEADING_CODE = /^[a-z][a-z0-9]{0,31}(?:_[a-z0-9]{1,32}){1,10}(?=$|:)/;
// The facilitator label this server puts before a thrown verify error ("[primary (base)] ").
const FACILITATOR_LABEL = /^\[[^\]]{1,80}\] /;
/** The facilitator's refusal code, when its reason is one or opens with one
 *  ("invalid_payload: ..."), after our own label; null for prose. At most 80
 *  characters. Pure. */
export function refusalCodeOf(reason) {
  const code = typeof reason === "string" ? LEADING_CODE.exec(reason.trim().slice(0, 400).replace(FACILITATOR_LABEL, ""))?.[0] : null;
  return code && code.length <= 80 ? code : null;
}
/**
 * What the refused call needs, from OUR requirements (never the facilitator's
 * text): { network, asset, amount (base units), usd }. Null unless every
 * field has the shape an accept carries. Pure, never throws.
 */
export function needsOf(requirements) {
  try {
    const { network, asset, amount } = requirements || {};
    if (typeof network !== "string" || !/^[a-z0-9]{1,16}:[A-Za-z0-9_\-=+/]{1,64}$/.test(network)) return null;
    if (typeof asset !== "string" || !/^[A-Za-z0-9:_\-]{1,128}$/.test(asset)) return null;
    if (typeof amount !== "string" || !/^\d{1,30}$/.test(amount)) return null;
    if (isNonDollarAsset(network, asset)) return { network, asset, amount };
    const usd = railUnitsToUsd(amount, network);
    return { network, asset, amount, ...(Number.isFinite(usd) ? { usd: Number(usd.toFixed(7)) } : {}) };
  } catch { return null; }
}

/** The chain a refusal names, in words a buyer reads: the rail's own name
 *  for a network we list (RAILS, and Algorand's legacy id), else the CAIP-2
 *  id itself, bounded to 80 characters; "" when the network is unnamed. Pure. */
export function chainNameOf(network) {
  const net = typeof network === "string" ? network : "";
  if (!net) return "";
  const id = net === ALGORAND_MAINNET_LEGACY_CAIP2 ? RAILS.find((r) => r.name === "Algorand")?.caip2 : net;
  const rail = RAILS.find((r) => r.caip2 === id) || GATED_RAILS.find((r) => r.caip2 === id);
  return rail ? rail.name : net.slice(0, 80);
}

// A Solana transaction names a recent blockhash and lands only while the
// cluster still holds it (about 60 to 90 seconds). Checked or settled after
// that, the cluster refuses it in these words; a new signature over the same
// message cannot help, a transaction built on a fresh blockhash can.
const SVM_STALE_BLOCKHASH = /blockhash[ _-]?not[ _-]?found|block[ _-]?height[ _-]?exceeded|blockhash (?:has |is )?(?:expired|no longer valid)/i;
/** True when `text` is a Solana cluster (or its facilitator) saying the transaction's recent blockhash is no longer valid. Pure. */
export function isSvmStaleBlockhash(network, text) {
  return /^solana:/.test(typeof network === "string" ? network : "") && SVM_STALE_BLOCKHASH.test(String(text ?? "").slice(0, 2000));
}
/** The hint for it: the class, the retry and the sentence. Pure. */
export function svmStaleBlockhashHint() {
  return {
    reason: "blockhash-expired",
    retry: "fresh-authorization",
    hint: `The transaction's recent blockhash was no longer valid on Solana when the payment was checked or settled (a Solana transaction lands only for 150 blocks after its blockhash, about 30 seconds at the current block time). ${CHECK_FIRST} Then ask the route for a fresh 402, build the transaction on a fresh blockhash, sign it and send the request again; re-sending this one will keep failing.`,
  };
}

/** The readable hint. Pure; exported for tests. A hint with no class of ours
 *  carries the facilitator's own code as its reason, when it gave one: it was
 *  refused for something the facilitator named, so it is not "unclassified". */
export function hintFor(args) {
  const h = wordedHint(args);
  const code = h.reason ? null : refusalCodeOf(args?.reason);
  return code ? { ...h, reason: code } : h;
}
function wordedHint({ reason, balanceUsd, priceUsd, network, payer, gateway = false, permit2 = false, detail = "", svmPayer = null, payTo = null, amount = null }) {
  const r = typeof reason === "string" ? reason : "";
  const net = typeof network === "string" ? network : "";
  // Stellar and Algorand facilitators answer a failed simulation with one
  // reason code and put the simulation's words in the message, so on those
  // two rails the message is read as well. Never on an EVM rail: there
  // "insufficient funds" in a message can be the submitter's gas.
  const wordsRail = /^(stellar|algorand):/.test(net);
  const words = wordsRail ? `${r} ${typeof detail === "string" ? detail : ""}`.slice(0, 2000) : r;
  // No verdict at all: our request did not complete, the facilitator
  // answered an HTTP error, or a check of ours could not finish. Read first,
  // so no word in an error body is taken as advice about the payment.
  const notChecked = notCheckedRefusal(r, { chain: chainNameOf(net) });
  if (notChecked) return { reason: notChecked.reason, retry: notChecked.retry, retryAfterSeconds: notChecked.retryAfterSeconds, hint: notChecked.detail };
  // A Solana payment whose transfer failed in the facilitator's simulation
  // because the paying wallet has no USDC account or too little USDC
  // (src/svm-funding-refusal.js): a new signature cannot fix that, funding can.
  const svmFunding = classifySvmFundingRefusal({ network: net, reason: `${r} ${typeof detail === "string" ? detail : ""}` });
  if (svmFunding) return { ...fundingHint({ kind: svmFunding, payer: svmPayer, priceUsd }), svmFunding };
  if (isSvmStaleBlockhash(net, `${r} ${typeof detail === "string" ? detail : ""}`)) return svmStaleBlockhashHint();
  // A Solana transaction refused for its layout (src/svm-layout-refusal.js):
  // which instruction to change, and the layout the scheme takes.
  const svmLayout = classifySvmLayoutRefusal({ network: net, text: `${r} ${typeof detail === "string" ? detail : ""}`, amount });
  if (svmLayout) return svmLayout;
  // A Circle Gateway batched payment resent while Gateway is still settling
  // it (src/gateway-nanopayments.js): the same payment, later; never a new
  // signature. Read before every other word.
  if (/^settlement_pending$/.test(r)) return { reason: "settlement-pending", retry: RETRY_SAME_PAYMENT, retryAfterSeconds: PENDING_RETRY_AFTER_SECONDS, hint: SETTLEMENT_PENDING_DETAIL };
  if (/^settlement_failed$/.test(r)) return { reason: "settlement-failed", retry: "fresh-authorization", hint: SETTLEMENT_FAILED_DETAIL };
  const verdict = gateway ? null : VERDICT_CODES.get(refusalCodeOf(r));
  if (verdict) return { ...verdict };
  const price = Number.isFinite(priceUsd) ? `$${priceUsd.toFixed(priceUsd < 0.01 ? 4 : 3)}` : "the listed price";
  // The wallet the hint is about: the payer the credential names, shortened,
  // or "the paying wallet" (capitalized where it opens a sentence).
  const short = typeof payer === "string" && payer ? `${payer.slice(0, 6)}...${payer.slice(-4)}` : "the paying wallet";
  const Short = short[0].toUpperCase() + short.slice(1);
  const chain = chainNameOf(net);
  const onChain = chain ? ` on ${chain}` : "";
  // The paying wallet cannot hold the asset at all: no trustline for it on
  // Stellar, not opted in to it on Algorand (the Solana case is worded
  // above). An Algorand refusal that names OUR receiving address is not the
  // buyer's and is not worded here.
  const noAccount = noAssetAccountOf(net, words, payTo);
  if (noAccount && !gateway) {
    const rail = noAccount === "stellar" ? "Stellar" : "Algorand";
    const what = noAccount === "stellar" ? "has no trustline for the asset on Stellar" : "has not opted in to the asset on Algorand";
    const todo = noAccount === "stellar" ? "Add the trustline and fund the wallet" : "Opt the wallet in to the asset and fund it";
    return {
      reason: "no-token-account",
      retry: "fund-wallet",
      hint: `The paying wallet ${what}, so it cannot pay the ${price} this call costs. Nothing was charged. ${todo} on ${rail}, or pay on another network listed in accepts, then sign a NEW payment; re-sending this one will keep failing.`,
    };
  }
  // A batched payment is paid from the signer's USDC balance inside Circle
  // Gateway, not from its wallet: a balance word from Gateway means that
  // deposit came up short, and funding the wallet changes nothing.
  if (gateway && /insufficient|balance|not enough/i.test(r)) {
    return {
      reason: "insufficient-funds",
      retry: "fund-gateway-deposit",
      hint: `${Short}'s Circle Gateway balance holds less than this call costs (${price})${onChain}. Deposit USDC into Circle Gateway for that address (an on-chain transfer, gas paid once) or pay the plain accept from the wallet, then sign a NEW authorization; re-sending this one will keep failing.`,
    };
  }
  const cameUpShort = /underflow on subtracting|overspend|insufficient[ _](funds|balance)|not enough (funds|balance)|balance is not sufficient|Error\(Contract, ?#10\)/i.test(words);
  const reverted = cameUpShort || /execution reverted|permit2_simulation_failed|contract call failed|insufficient|balance/i.test(r);
  // Named only when the text says the chain refused the transfer; which of the
  // causes below it was stays in the words.
  const transferReverted = /execution reverted|permit2_simulation_failed/i.test(r) ? { reason: "transfer-reverted" } : {};
  // The facilitator simulated the transfer and the wallet came up short, said
  // in the facilitator's own words: an AVM simulation reports "underflow on
  // subtracting <price> from sender amount <held>". On Base the balance read
  // below answers with the figure; on every other rail this text is the only
  // reading there is, and without this branch the refusal fell through to
  // "unclassified", which told the buyer the fault might be ours.
  if (cameUpShort && balanceUsd == null) {
    return {
      reason: "insufficient-funds",
      retry: "fund-wallet",
      hint: `${Short} holds less of the asset than this call costs (${price})${onChain}. ${CHECK_FIRST} Fund the wallet, or pay on another network listed in accepts, then sign a NEW authorization; re-sending this one will keep failing.`,
    };
  }
  if (reverted && balanceUsd != null && (balanceUsd <= 0 || (Number.isFinite(priceUsd) && balanceUsd < priceUsd))) {
    // MEASURED 2026-09-19: 6,473 of 6,582 Base verify failures in 30 days came
    // from 20 wallets in this exact state - holding USDC, just less than the
    // price - and each retried the same doomed authorization 300-plus times.
    // Only 10 attempts were an actually EMPTY wallet. So the common case is
    // not "fund me", it is a buyer who can afford something and is asking for
    // the wrong thing, and "fund the wallet" is a dead end for them. Naming
    // what their balance DOES cover turns the refusal into a route they can
    // take now. `affordable` is filled by the middleware, which is where the
    // catalog is reachable; the sentence degrades gracefully without it.
    const funded = balanceUsd > 0;
    return {
      reason: "insufficient-funds",
      retry: funded ? "lower-price-route" : "fund-wallet",
      wantsAffordable: funded,
      hint: `${Short} holds $${balanceUsd.toFixed(4)} USDC on Base and this call costs ${price}. ${CHECK_FIRST} ${funded
        ? "Either fund the wallet and sign a NEW authorization, or call something this balance already covers - GET /api/pricing lists every route and its price, and /api/find?q=<task> ranks them."
        : "Fund the wallet (or pay on another network listed in accepts), then sign a NEW authorization; re-sending this one will keep failing."}`,
    };
  }
  // A Permit2 payment also moves nothing while the wallet has not approved the
  // Permit2 contract for the asset, which neither sentence below would name.
  if (reverted && permit2) {
    return {
      ...transferReverted,
      retry: "fresh-authorization",
      hint: `The transfer of ${price} was refused in simulation${onChain}. For a Permit2 payment that is one of: the wallet has not approved the Permit2 contract for the asset, or approved less than this amount; it holds less of the asset than this; or the signed nonce was already used or its deadline has passed. If this payment was sent before, that attempt may have been charged. Check the approval, the balance and the wallet's transfers, then sign a NEW payment; re-sending this one will keep failing.`,
    };
  }
  if (reverted && balanceUsd == null) {
    // The balance was not read (only Base is, and a read can fail), so the
    // refusal is worded as the two things it can be, never as a wallet that
    // "covers" a price nobody checked.
    return {
      ...transferReverted,
      retry: "fresh-authorization",
      hint: `The transfer of ${price} was refused in simulation${onChain}: either ${short} holds less of the asset than this call costs there, or the authorization's nonce was already spent or its validity window has passed. If this payment was sent before, that attempt may have been charged. Check the wallet's transfers and its balance of the asset in accepts on that network, then sign a NEW authorization; re-sending this one will keep failing.`,
    };
  }
  if (reverted) {
    return {
      ...transferReverted,
      retry: "fresh-authorization",
      hint: `${Short} covers ${price}${onChain}, so the authorization itself was refused on-chain. The usual causes: its nonce was already spent or its validity window has passed. ${CHECK_FIRST} Never re-send a signed authorization; sign a fresh one for this request.`,
    };
  }
  if (/expired|validBefore|valid_before/i.test(r)) return { retry: "fresh-authorization", hint: `The authorization's validity window has passed. ${CHECK_FIRST} Then sign a fresh one.` };
  if (/nonce|already used|replay/i.test(r)) return { retry: "fresh-authorization", hint: `That authorization nonce was already used. ${CHECK_FIRST} Then sign a fresh one: a new signature is a new charge.` };
  // A word naming the network itself as wrong, never "network" alone: an
  // error body can say "network" about anything.
  if (/unsupported|scheme|invalid[ _-]?network|network[ _-]?mismatch|wrong[ _-]?network/i.test(r)) return { retry: "other-network", hint: `Pay on a network listed in accepts${net ? ` (the header named ${net.slice(0, 80)})` : ""}.` };
  return { retry: "fresh-authorization", hint: `The payment was refused before settlement. ${CHECK_FIRST} Then sign a fresh authorization exactly matching one entry in accepts.` };
}

/** Called from the x402 verify hooks (thrown failure AND graceful
 *  `isValid:false`). Reads the balance (bounded) and remembers the hint under
 *  the failed CREDENTIAL's key; `paymentPayload` is the decoded payload the
 *  paywall verified (`payer` alone is accepted for tests). */
export async function noteVerifyFailure({ paymentPayload, payer, network, reason, priceUsd, detail = "", feePayer, requirements = null, now = Date.now, balanceReader = usdcBalanceOnBase }) {
  const permit2 = paymentPayload?.payload?.permit2Authorization;
  const namedFrom = payer || (permit2 ?? paymentPayload?.payload?.authorization)?.from;
  const rawFrom = typeof namedFrom === "string" ? namedFrom.toLowerCase() : "";
  // An EVM credential names its payer (authorization.from, or
  // permit2Authorization.from on an upto or Permit2 payment); an AVM, SVM or
  // Stellar one does not, and until 2026-10-12 that ended the hint here, so a
  // refusal on those rails stayed unexplained. The hint is keyed by the
  // credential, which every scheme has; only the Base balance read needs the
  // address.
  const from = /^0x[0-9a-f]{40}$/.test(rawFrom) ? rawFrom : null;
  const key = paymentPayload ? credentialKeyOf(paymentPayload) : null;
  if (!from && !key) return null;
  // A Gateway settlement word is not about the wallet's balance: no read.
  // Nor is any refusal of a batched payment (paid from the Gateway deposit).
  const gateway = isGatewayBatchedPayment(paymentPayload);
  if (typeof network !== "string") network = "";
  if (typeof reason !== "string") reason = "";
  const isBase = !gateway && network === "eip155:8453" && !/^settlement_(pending|failed)$/.test(reason) && !notCheckedRefusal(reason);
  const balanceUsd = isBase && from ? await balanceReader(from) : null;
  const svmPayer = /^solana:/.test(network) ? fundingPayerOf(paymentPayload, { feePayer }) : null;
  const h = hintFor({ reason, balanceUsd, priceUsd, network, payer: from, gateway, permit2: permit2 != null, detail, svmPayer, payTo: requirements?.payTo, amount: requirements?.amount ?? null });
  // A funding refusal says what the call needs, in fields (a Gateway
  // batched payment is paid from a deposit, not from the wallet's asset).
  const needs = !gateway && FUNDING_CLASSES.has(h.reason) ? needsOf(requirements) : null;
  // `reason` on the entry is the facilitator's text (telemetry reads it);
  // the refusal class the hint names rides as `reasonClass`.
  const entry = { ...h, ...(needs ? { needs } : {}), balanceUsd, priceUsd, network, reasonClass: h.reason || null, reason: (typeof reason === "string" ? reason : "").slice(0, 200), at: now() };
  if (key) { hints.set(key, entry); bounded(hints); }
  return { ...entry, bucket: balanceBucket(balanceUsd, priceUsd), key };
}

/** Remember an already-worded hint for one payment's credential (the Solana
 *  funding hold answers without a verify, so nothing else would). */
export function rememberHint(paymentPayload, h, { now = Date.now } = {}) {
  const key = paymentPayload ? credentialKeyOf(paymentPayload) : null;
  if (!key || !h) return null;
  const entry = { ...h, balanceUsd: null, reasonClass: h.reason || null, reason: String(h.reason || "").slice(0, 200), at: now() };
  hints.set(key, entry); bounded(hints);
  return entry;
}

/** Add fields to the hint already remembered for one payment's credential,
 *  or remember them as its hint when it has none (a settle refusal noted no
 *  verify hint). `hint` is appended to the remembered words. */
export function extendHint(paymentPayload, fields, { now = Date.now } = {}) {
  const key = paymentPayload ? credentialKeyOf(paymentPayload) : null;
  if (!key || !fields) return null;
  const prev = hints.get(key);
  const live = prev && now() - prev.at <= HINT_TTL_MS ? prev : null;
  const hint = [live?.hint, fields.hint].filter(Boolean).join(" ");
  const entry = live
    ? { ...live, ...fields, hint }
    : { balanceUsd: null, reasonClass: null, reason: "", ...fields, hint, at: now() };
  hints.set(key, entry); bounded(hints);
  return entry;
}

/** The remembered hint for one credential key (null when none / expired). */
export function hintForCredential(key, { now = Date.now } = {}) {
  if (!key) return null;
  const h = hints.get(key);
  if (!h || now() - h.at > HINT_TTL_MS) return null;
  return h;
}

/** The `buyUsdc` block for one refused payment's wallet, or null: off, a
 *  Gateway deposit (funded by a deposit, not the wallet), a network the
 *  route does not serve, or no payer read from the credential. The payer is
 *  read from the request's own header at answer time; the hint store never
 *  holds the address. */
function buyUsdcFor(header, h, state, origin) {
  if (state === "gateway-deposit-short" || !onrampOffered()) return null;
  const p = decodePaymentHeader(typeof header === "string" ? header : "");
  const caip2 = (typeof h?.network === "string" && h.network) || p?.accepted?.network || p?.network || "";
  const network = onrampNetworkOf(caip2);
  if (!network || !p) return null;
  const address = network === "base"
    ? p?.payload?.authorization?.from
    : fundingPayerOf(p, { feePayer: p?.accepted?.extra?.feePayer });
  return buyUsdcOffer({ origin: origin || "", caip2, address });
}

// A beforeVerify hook of ours that refuses a payment before any facilitator
// is asked returns { abort, reason, message }; @x402/core answers it with the
// route's 402, `reason` as the PAYMENT-REQUIRED `error`, and drops the
// message. A named list of those reasons, each with the words the buyer
// reads and the retry verb, so the refusal says why instead of reading as an
// unclassified mismatch (a payment that matched every requirement). A reason
// not listed here is answered exactly as before.
export const BEFORE_VERIFY_ABORTS = Object.freeze({
  [SVM_FEE_PAYER_NOT_OFFERED]: Object.freeze({ detail: SVM_FEE_PAYER_NOT_OFFERED_MESSAGE, retry: "rebuild-payment" }),
});

/** The listed before-verify abort a refusal's PAYMENT-REQUIRED header names
 *  in its `error`: { reason, detail, retry }, or null. Pure. */
export function beforeVerifyAbortOf(paymentRequiredHeader) {
  const env = typeof paymentRequiredHeader === "string" ? decodeB64Json(paymentRequiredHeader) : null;
  const reason = typeof env?.error === "string" ? env.error : null;
  const known = reason && Object.hasOwn(BEFORE_VERIFY_ABORTS, reason) ? BEFORE_VERIFY_ABORTS[reason] : null;
  return known ? { reason, detail: known.detail, retry: known.retry } : null;
}

/** Express middleware: a 402 answered to a request that CARRIED the exact
 *  credential that failed gets its hint merged into the JSON body and a
 *  Retry-After that slows a loop. Requests with no payment header, a
 *  different credential, and every non-402 pass through byte-identical. The
 *  offer is never touched here: the 402 body mirror
 *  (src/payment-required-body.js) merges the PAYMENT-REQUIRED offer in after
 *  these fields, and because each of these bodies carries a hint it drops
 *  `error` (the "Payment rejected" fallback and the header's sentence alike),
 *  so a client that reads `error` first reads the hint instead. */
export function verifyHintMiddleware({ origin = process.env.BASE_URL || null } = {}) {
  return function verifyHint(req, res, next) {
    // A header that did not decode was removed at intake
    // (src/payment-header.js); the value as sent is still worded here.
    const header = req.headers["payment-signature"] || req.headers["x-payment"] || req.__paymentHeaderAsSent;
    if (!header) return next();
    const origJson = res.json.bind(res);
    res.json = function hintedJson(body) {
      // A payment that verified and was asked for an exact one instead (settle
      // first, option A: src/settle-first.js) is not a rejection: its own
      // body says what to send.
      if (exactRequiredOf(req)) return origJson(body);
      if (res.statusCode === 402 && body && typeof body === "object" && !Array.isArray(body)) {
        // SETTLEMENT refused on OUR billing quota: the payment verified, the
        // call ran, and the facilitator would not settle it. The buyer's
        // wallet is fine and another listed network will settle, so say
        // exactly that, read from the settle receipt @x402/express has
        // already set on this response. No Retry-After: retrying the same
        // rail is the one thing that will not help.
        const settled = typeof res.getHeader === "function"
          ? (res.getHeader("PAYMENT-RESPONSE") || res.getHeader("X-PAYMENT-RESPONSE"))
          : null;
        const refused = settled ? classifySettlementRefusal(settled) : null;
        if (refused) {
          req.__paymentRejectReason = refused.reason; // for the paywall rollup
          return origJson({ ...body, error: body.error || "Payment rail temporarily unavailable", reason: refused.reason, ...(refused.network ? { network: refused.network } : {}), hint: refused.detail, retry: refused.retry });
        }
        // Refused on compliance grounds (src/settle-compliance.js): final,
        // nothing charged, not sent to another settlement provider. No
        // Retry-After: the same payment is answered the same way.
        const compliance = settled ? complianceSettleRefusal(settled) : null;
        if (compliance) {
          req.__paymentRejectReason = compliance.reason;
          return origJson({ ...body, error: "Payment refused by the settlement provider's compliance check", reason: compliance.reason, charged: false, ...(compliance.network ? { network: compliance.network } : {}), hint: compliance.detail, retry: compliance.retry });
        }
        // The settle's transfer was already booked owed by the
        // late-settlement book (src/settlement-claims.js): charged, owed
        // back, not served. The transfer and its refund lookup, never "not
        // charged".
        const owed = settled ? settledRefundOwedRefusal(decodeB64Json(settled), { origin }) : null;
        if (owed) {
          req.__paymentRejectReason = owed.reason;
          const { detail, network, ...fields } = owed;
          const answer = { ...body, error: "Payment already booked as owed", ...fields, ...(network ? { network } : {}), hint: detail };
          // Kept for the same payment sent again (src/idempotency.js, as an
          // unconfirmed answer is): no handler run, no verify, no settle.
          req.__a402UnconfirmedAnswer = { body: answer, receipt: typeof settled === "string" ? settled : null, validBefore: decodeB64Json(header)?.payload?.authorization?.validBefore ?? null };
          return origJson(answer);
        }
        // A Circle Gateway batched settlement still settling after the wait:
        // nothing served, the payment booked by its authorization, and the
        // same payment resent later is resolved against Gateway first
        // (src/gateway-wire.js, src/gateway-nanopayments.js).
        const pending = settled && isGatewayBatchedRequest(req) ? classifySettlementPending(decodeB64Json(settled)) : null;
        if (pending) {
          req.__paymentRejectReason = pending.reason;
          if (!res.headersSent) res.setHeader("Retry-After", String(pending.retryAfterSeconds));
          return origJson({ ...body, reason: pending.reason, ...(pending.network ? { network: pending.network } : {}), hint: pending.detail, retry: pending.retry });
        }
        const h = hintForCredential(credentialKeyFromHeader(header));
        if (h) {
          if (!res.headersSent) res.setHeader("Retry-After", h.retryAfterSeconds ? String(h.retryAfterSeconds) : h.retry === "fund-wallet" || h.retry === "fund-gateway-deposit" ? "60" : "5");
          // A hint that names its class carries it as `reason`, the field
          // every refusal class is read from (and the paywall rollup).
          if (h.reasonClass) req.__paymentRejectReason = h.reasonClass;
          // A route that also takes proof-of-work says so in the funding hint.
          const hint = h.svmFunding && body.altPayment ? `${h.hint} ${POW_SENTENCE}` : h.hint;
          // A wallet that cannot cover the call: the same advice as fields (src/next-step.js).
          const nextStep = nextStepForRefusal(h);
          if (nextStep) req.__paymentNextStepState = nextStep.state; // for the funnel
          // While the Onramp link route is on, a wallet short on Base or
          // Solana is told how to ask for a one-time link to buy USDC for the
          // same wallet on the same network (src/onramp-offer.js): an
          // instruction, never a minted link.
          const buyUsdc = nextStep ? buyUsdcFor(header, h, nextStep.state, origin) : null;
          if (buyUsdc) nextStep.buyUsdc = buyUsdc;
          return origJson({ ...body, ...(h.reasonClass ? { reason: h.reasonClass } : {}), hint, retry: h.retry, ...(h.requote ? { requote: true } : {}), ...(h.needs ? { needs: h.needs } : {}), ...(h.balanceUsd != null ? { payerUsdcOnBase: Number(h.balanceUsd.toFixed(6)) } : {}), ...(nextStep ? { nextStep } : {}) });
        }
        // No facilitator hint means the payment never REACHED the facilitator:
        // @x402/express refused it first and threw the reason away. Read the
        // header ourselves and say what is wrong, so a looping client can
        // adapt instead of resending the same bytes forever.
        // getHeader is guarded: callers legitimately hand this middleware a
        // minimal `res` (the unit tests do), and a diagnostic must never be the
        // thing that breaks a 402.
        const advertised = typeof res.getHeader === "function"
          ? (res.getHeader("PAYMENT-REQUIRED") || res.getHeader("payment-required"))
          : null;
        const why = advertised ? classifyPaymentRejection({ paymentHeader: header, paymentRequiredHeader: advertised }) : null;
        if (why) {
          if (!res.headersSent) res.setHeader("Retry-After", "5");
          req.__paymentRejectReason = why.reason; // for the paywall rollup
          // WHICH field differs, for requirements-mismatch. Key NAMES only,
          // same rule as the unclassified shape: the reason alone told us the
          // class but not what the client is actually getting wrong, which is
          // the one thing needed to help them or to spot a fault of ours.
          if (Array.isArray(why.fields) && why.fields.length) {
            // diff AND the full echoed key list: which key is wrong, and
            // whether it replaced a field or sits beside it.
            const all = Array.isArray(why.acceptedKeys) ? `|a:${why.acceptedKeys.join(",")}` : "";
            req.__paymentRejectShape = `f:${why.fields.join(",")}${all}`.slice(0, 110);
          }
          return origJson({ ...body, error: body.error || "Payment rejected", reason: why.reason, hint: why.detail, retry: why.retry });
        }
        // Refused by a beforeVerify hook of ours that the listed reasons
        // name (the header's `error`): the payment matched the offer and no
        // facilitator was asked, so its own words are the answer.
        const aborted = advertised ? beforeVerifyAbortOf(String(advertised)) : null;
        if (aborted) {
          if (!res.headersSent) res.setHeader("Retry-After", "5");
          req.__paymentRejectReason = aborted.reason;
          return origJson({ ...body, error: body.error || "Payment rejected", reason: aborted.reason, hint: aborted.detail, retry: aborted.retry });
        }
        // Refused, and we could not say why. Record the payload's SHAPE (key
        // names only, never a value) so the next one of these answers itself
        // instead of costing another guess-and-deploy cycle.
        req.__paymentRejectReason = "unclassified";
        req.__paymentRejectShape = advertised ? unclassifiedPaymentShape(header) : null;
        // ...and tell the BUYER the same thing. This used to be telemetry only,
        // so a developer whose client failed in a way we had no name for got an
        // unadorned 402 - silence from the one system that could see exactly
        // what they had sent. An unclassified refusal is as likely to be our
        // defect as theirs, which is the other reason it should not be silent.
        const shapeHint = advertised ? unclassifiedPaymentHint({ paymentHeader: header, paymentRequiredHeader: advertised }) : null;
        if (shapeHint) {
          if (!res.headersSent) res.setHeader("Retry-After", "5");
          return origJson({ ...body, error: body.error || "Payment rejected", reason: shapeHint.reason, hint: shapeHint.detail, retry: shapeHint.retry });
        }
      }
      return origJson(body);
    };
    next();
  };
}

export const _testResetForTest = () => { balances.clear(); hints.clear(); queue.clear(); pendingByAddr.clear(); if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; } };
